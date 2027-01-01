-- Dark installation. A cohort is sticky even when its command gate is disabled.
create table private.s41_cohort (
  license_id uuid primary key references public.licenses(id) on delete cascade,
  enrolled boolean not null default false,
  enabled boolean not null default false,
  changed_at timestamptz not null default clock_timestamp(),
  check (enrolled or not enabled)
);
create table private.s41_attempt (
  id uuid primary key,
  license_id uuid not null references private.s41_cohort,
  root uuid not null,
  order_id uuid not null,
  generation integer not null check (generation > 0),
  predecessor uuid unique references private.s41_attempt on delete restrict,
  nonce uuid not null,
  prepared_xid xid8 not null default pg_current_xact_id(),
  actor text not null, device uuid not null, actor_session uuid not null,
  station text not null, shift text not null, protocol_generation bigint not null,
  plan_id uuid not null, scope_hash bytea not null,
  operation text not null check (operation in ('sale.cashier','sale.cashier_inventory','sale.credit')),
  k text unique not null check (k = 's41:k:' || id::text),
  h text not null, fingerprint bytea not null, request jsonb not null,
  decision text not null default 'PREPARED',
  created_at timestamptz not null default clock_timestamp(),
  decided_at timestamptz, decided_xid xid8, receipt uuid unique references public.pos_financial_operations(id) on delete restrict,
  unique (license_id,nonce), unique(root,generation), unique(license_id,order_id,generation),
  check ((generation=1 and predecessor is null and root=id) or
         (generation>1 and predecessor is not null and root<>id)),
  check ((decision='PREPARED')=(decided_xid is null)),
  check ((decision='PREPARED' and decided_at is null and receipt is null) or
         (decision='EXECUTED' and decided_at is not null and receipt is not null) or
         (decision='DEFINITIVELY_NOT_EXECUTED' and decided_at is not null and receipt is null))
);
create function private.s41_license_gate() returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into private.s41_cohort(license_id,enrolled,enabled)
  values(new.id,false,false) on conflict(license_id) do nothing;
  return new;
end $$;
revoke all on function private.s41_license_gate() from public,anon,authenticated,service_role;
create trigger s41_license_gate after insert on public.licenses
for each row execute function private.s41_license_gate();

-- A row exists for every Cloud license. FOR SHARE conflicts with enrollment's
-- UPDATE and makes an old REPEATABLE READ snapshot abort after the cutover.
insert into private.s41_cohort(license_id,enrolled,enabled)
select id,false,false from public.licenses on conflict(license_id) do nothing;

create table private.s41_settlement (
  xid xid8 not null default pg_current_xact_id(), operation_id uuid not null,
  license_id uuid not null, sale_ref text not null, internal_k text not null,
  primary key (xid,license_id,sale_ref), unique(xid,internal_k)
);
revoke all on private.s41_settlement from public,anon,authenticated,service_role;
create table private.s41_witness (
  xid xid8 primary key default pg_current_xact_id(),
  attempt uuid unique not null references private.s41_attempt,
  reversal uuid unique,
  deadline timestamptz not null
);
revoke all on private.s41_attempt,private.s41_witness,private.s41_cohort from public,anon,authenticated,service_role;

create function private.s41_preserve() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='TRUNCATE' then raise exception 'S41_IMMUTABLE'; end if;
  if tg_table_name='s41_settlement' then
    if exists(select from private.s41_settlement where xid=pg_current_xact_id()) then raise exception 'S41_OPEN_SCOPE'; end if;
    return null;
  end if;
  if tg_table_name='s41_witness' then
    if new.deadline<=clock_timestamp() then raise exception 'S41_EXPIRED'; end if;
    if exists(select from private.s41_witness where xid=pg_current_xact_id()) then raise exception 'S41_OPEN_SCOPE'; end if;
    return null;
  end if;
  if tg_op='INSERT' and tg_table_name='s41_attempt' then
    if new.decision<>'PREPARED' or new.prepared_xid<>pg_current_xact_id() or
       new.request#>>'{sale,id}' is distinct from 's41:'||new.id or
       (new.predecessor is not null and not exists(
         select from private.s41_attempt p where p.id=new.predecessor and p.root=new.root
           and p.order_id=new.order_id and p.generation+1=new.generation
           and p.license_id=new.license_id and p.actor=new.actor and p.device=new.device
           and p.operation=new.operation
           and p.decision='DEFINITIVELY_NOT_EXECUTED' and p.decided_xid<>pg_current_xact_id()
       )) then raise exception 'S41_INVALID_LINEAGE'; end if;
    return new;
  end if;
  if tg_table_name='s41_cohort' then
    if tg_op='DELETE' then
      if old.enrolled or exists(select from private.s41_attempt where license_id=old.license_id) then
        raise exception 'S41_COHORT_IMMUTABLE';
      end if;
      return old;
    end if;
    if tg_op='UPDATE' and old.license_id=new.license_id
       and (old.enrolled or new.enrolled or not new.enabled)
       and (not old.enrolled or new.enrolled)
       and new.changed_at>=old.changed_at then return new; end if;
    raise exception 'S41_COHORT_IMMUTABLE';
  end if;
  if tg_op='UPDATE' and tg_table_name='s41_attempt' then
    if new.decided_xid is distinct from pg_current_xact_id() or new.prepared_xid=pg_current_xact_id()
      or (new.decision='EXECUTED' and not exists(select from public.pos_financial_operations f
        where f.id=new.receipt and f.license_id=new.license_id and f.idempotency_key=new.k
          and f.request_hash=new.h and f.status='completed' and f.response_payload#>>'{sale,id}'='s41:'||new.id))
      or (new.decision='DEFINITIVELY_NOT_EXECUTED' and exists(select from public.pos_financial_operations f
        where f.license_id=new.license_id and f.idempotency_key=new.k))
      then raise exception 'S41_TERMINAL_CONFLICT'; end if;
    if old.decision='PREPARED' and new.decision<>'PREPARED'
       and to_jsonb(old)-array['decision','decided_at','decided_xid','receipt'] =
           to_jsonb(new)-array['decision','decided_at','decided_xid','receipt'] then return new; end if;
  end if;
  raise exception 'S41_IMMUTABLE';
end $$;
create constraint trigger s41_domain_end after insert on private.s41_settlement
deferrable initially deferred for each row execute function private.s41_preserve();
create constraint trigger s41_scope_end after insert on private.s41_witness
deferrable initially deferred for each row execute function private.s41_preserve();
create trigger s41_no_truncate before truncate on private.s41_attempt
for each statement execute function private.s41_preserve();
create trigger s41_no_truncate before truncate on private.s41_cohort
for each statement execute function private.s41_preserve();
create trigger s41_terminal before insert or update or delete on private.s41_attempt
for each row execute function private.s41_preserve();
create trigger s41_sticky before delete or update on private.s41_cohort
for each row execute function private.s41_preserve();

create function private.s41_reserved_identity(p_table text,p_row jsonb)
returns boolean language sql immutable set search_path='' as $$
select case
  when p_row is null then false
  when p_table='pos_financial_operations' then
    coalesce(p_row->>'idempotency_key' like 's41:k:%',false)
    or coalesce(p_row->>'legacy_idempotency_key' like 's41:k:%',false)
    or coalesce(p_row#>>'{canonical_request,sale,id}' like 's41:%',false)
    or coalesce(p_row#>>'{canonical_request,sale_id}' like 's41:%',false)
    or exists(select from jsonb_array_elements(case
      when jsonb_typeof(p_row#>'{canonical_request,children}')='array'
        then p_row#>'{canonical_request,children}' else '[]'::jsonb end) c
      where c#>>'{sale,id}' like 's41:%')
  when p_table='pos_sales' then
    coalesce(p_row->>'id' like 's41:%',false)
    or coalesce(p_row->>'local_sale_id' like 's41:%',false)
    or coalesce(p_row->>'cloud_sale_id' like 's41:%',false)
    or coalesce(p_row->>'idempotency_key' like 's41:k:%',false)
  when p_table='pos_idempotency_keys' then
    coalesce(p_row->>'idempotency_key' like 's41:k:%',false)
    or coalesce(p_row->>'entity_id' like 's41:%',false)
  when p_table in ('pos_sale_items','pos_sale_payments','pos_cash_movements',
                   'pos_inventory_movements','pos_customer_ledger','pos_sale_audit_events',
                   'pos_sale_cancellations','pos_loyalty_entries') then
    coalesce(p_row->>'sale_id' like 's41:%',false)
    or coalesce(p_row->>'source_sale_id' like 's41:%',false)
    or coalesce(p_row->>'sale_item_id' like 's41:%',false)
    or coalesce(p_row->>'reference_id' like 's41:%',false)
    or coalesce(p_row->>'id' like 's41:%',false)
    or coalesce(p_row->>'idempotency_key' like 's41:k:%',false)
    or coalesce(p_row->>'operation_key' like 's41:k:%',false)
  else false
end
$$;
revoke all on function private.s41_reserved_identity(text,jsonb) from public,anon,authenticated,service_role;

-- Every participating leaf checks the transaction itself. No GUC, JWT or
-- RPC argument can open the witness. Never wait in reverse order at cutover.
create function private.s41_leaf() returns trigger language plpgsql security definer set search_path='' as $$
declare
  prior jsonb; incoming jsonb; tenant uuid; enrolled boolean; a private.s41_attempt; deadline timestamptz;
  sale_id text; internal_k text; reversal uuid; parent_id text;
begin
  if tg_op<>'INSERT' then prior:=to_jsonb(old); end if;
  if tg_op<>'DELETE' then incoming:=to_jsonb(new); end if;
  tenant:=coalesce(incoming->>'license_id',prior->>'license_id')::uuid;
  if tg_op='INSERT' and tg_table_name in ('pos_sales','pos_financial_operations','pos_idempotency_keys') then
    perform private.s41_admit(null,tenant,
      case when tg_table_name='pos_financial_operations' then incoming->>'operation_type'
           when tg_table_name='pos_idempotency_keys' and incoming->>'operation_type'='upsert_sale_shadow' then 'shadow'
           when tg_table_name='pos_idempotency_keys' and incoming->>'entity_type'='sale' then 'legacy'
           when tg_table_name='pos_idempotency_keys' then 'independent' else 'legacy' end,
      case when tg_table_name in ('pos_financial_operations','pos_idempotency_keys','pos_sales') then incoming->>'idempotency_key' else null end,
      case when tg_table_name='pos_financial_operations' then incoming->>'request_hash' else null end,
      case when tg_table_name='pos_financial_operations' then incoming#>>'{canonical_request,sale,id}'
           when tg_table_name='pos_idempotency_keys' then incoming->>'entity_id' else incoming->>'id' end);
  end if;
  if tg_table_name in ('pos_sales','pos_financial_operations','pos_idempotency_keys') then
    -- Root writers take the gate even when their payload contains no S4 alias.
    perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0));
    select c.enrolled into enrolled from private.s41_cohort c where c.license_id=tenant for share;
    if not found or not enrolled then
      if tg_op='DELETE' then return old; else return new; end if;
    end if;
  elsif tenant is null or not (private.s41_reserved_identity(tg_table_name,prior)
     or private.s41_reserved_identity(tg_table_name,incoming)) then
    if tg_op='DELETE' then return old; else return new; end if;
  else
    if not pg_try_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0))
       or not pg_try_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41)) then
      raise exception 'S41_CUTOVER';
    end if;
    select c.enrolled into enrolled from private.s41_cohort c where c.license_id=tenant for share;
    if not found or not enrolled then
      if tg_op='DELETE' then return old; else return new; end if;
    end if;
  end if;
  -- Independent settlement can only use IDs derived from the FIN reservation.
  -- Every branch below still goes through the original order locks / totals.
  if tg_table_name='pos_financial_operations' and tg_when='AFTER' and tg_op='UPDATE'
     and incoming->>'status'='completed' then
    delete from private.s41_settlement where xid=pg_current_xact_id() and operation_id=(incoming->>'id')::uuid;
  end if;
  if tg_op='INSERT' and (tg_table_name in ('pos_sales','pos_financial_operations') or
       (tg_table_name='pos_idempotency_keys' and incoming->>'operation_type' in
         ('sales.cloud_commit','sales.cloud_commit.inventory','sales.cloud_credit')))
     and not private.s41_reserved_identity(tg_table_name,incoming) then
    if tg_table_name='pos_financial_operations' then
      if new.operation_type not in ('sale.cashier','sale.cashier_inventory','sale.credit','sale.split','sale.layaway_complete') then
        return new;
      end if;
      if tg_when='BEFORE' then return new; end if;
      if exists(select from private.pos_ecom_cloud_dispatch_context_v1 d
          where d.transaction_id=pg_current_xact_id() and d.license_id=tenant
          and d.operation_type=new.operation_type and d.actor_key=new.verified_actor_key
          and d.device_id=new.verified_device_id and d.financial_key=new.idempotency_key
          and d.request_hash=new.request_hash and new.canonical_request#>>'{sale,id}'='ecom-'||d.order_id) then
        null; -- existing, order-bound ecommerce authority already validated the digest
      elsif new.operation_type='sale.layaway_complete' then
        if not exists(select from public.pos_layaways l where l.license_id=tenant
          and l.id=new.canonical_request->>'layaway_id') then raise exception 'S41_LAYAWAY_MISSING'; end if;
      else
        parent_id:=case when new.operation_type='sale.split' then new.canonical_request->>'parent_order_id'
          else new.canonical_request#>>'{restaurant_settlement,parent_order_id}' end;
        if not exists(select from public.pos_restaurant_orders o where o.license_id=tenant
           and o.local_order_id=parent_id and o.deleted_at is null and o.checkout_closed_at is null)
           or (new.operation_type<>'sale.split' and parent_id is distinct from new.canonical_request#>>'{sale,id}')
        then raise exception 'S41_PROVENANCE_REQUIRED'; end if;
      end if;
      insert into private.s41_settlement(operation_id,license_id,sale_ref,internal_k)
        select new.id,tenant,x#>>'{sale,id}',
          case when new.operation_type='sale.layaway_complete' then new.idempotency_key else new.legacy_idempotency_key end||
          case when new.operation_type='sale.split' then ':child:'||n else '' end
        from jsonb_array_elements(case when new.operation_type='sale.split' then new.canonical_request->'children'
          else jsonb_build_array(new.canonical_request) end) with ordinality t(x,n);
    elsif not exists(select from private.s41_settlement d where d.xid=pg_current_xact_id()
        and d.license_id=tenant and d.sale_ref=case when tg_table_name='pos_sales' then incoming->>'id'
          else incoming->>'entity_id' end
        and incoming->>'idempotency_key' in (d.internal_k,d.internal_k||':cashier_core')) then
      raise exception 'S41_PROVENANCE_REQUIRED';
    end if;
  end if;
  if private.s41_reserved_identity(tg_table_name,prior) or private.s41_reserved_identity(tg_table_name,incoming) then
    -- A reversal is a different FIN01 operation. Mint its witness only for
    -- an existing positive decision, never for an alleged sale in JSON.
    if tg_table_name='pos_financial_operations' and tg_op='INSERT' and tg_when='BEFORE'
       and incoming->>'operation_type'='sale.cancel' and incoming->>'status'='processing' then
      select t.* into strict a from private.s41_attempt t
        where t.license_id=tenant and t.decision='EXECUTED'
        and t.k='s41:k:'||substr(incoming#>>'{canonical_request,sale_id}',5)
        and incoming#>>'{canonical_request,sale_id}'='s41:'||t.id;
      insert into private.s41_witness(attempt,deadline,reversal)
        values(a.id,clock_timestamp()+interval '45 seconds',(incoming->>'id')::uuid);
    end if;
    select w.reversal,w.deadline into reversal,deadline from private.s41_witness w where xid=pg_current_xact_id();
    if reversal is not null then
      select t.* into strict a from private.s41_witness w join private.s41_attempt t on t.id=w.attempt
        where w.xid=pg_current_xact_id() and t.license_id=tenant and t.decision='EXECUTED';
      sale_id:='s41:'||a.id;
      if deadline<=clock_timestamp() or tg_op='DELETE' or
         (tg_op='UPDATE' and (incoming->'id',incoming->'license_id',incoming->'sale_id',incoming->'local_sale_id',
          incoming->'cloud_folio',incoming->'folio',incoming->'idempotency_key') is distinct from
          (prior->'id',prior->'license_id',prior->'sale_id',prior->'local_sale_id',
          prior->'cloud_folio',prior->'folio',prior->'idempotency_key')) or
         (tg_table_name='pos_sales' and (incoming->>'id'<>sale_id or incoming->>'local_sale_id'<>sale_id)) or
         (tg_table_name in ('pos_sale_items','pos_sale_payments') and
          (tg_op<>'UPDATE' or incoming->>'sale_id'<>sale_id)) or
         (tg_table_name in ('pos_cash_movements','pos_inventory_movements','pos_customer_ledger',
          'pos_sale_audit_events','pos_sale_cancellations','pos_loyalty_entries') and
          coalesce(incoming->>'sale_id',incoming->>'source_sale_id',incoming->>'sale_item_id')<>sale_id) then
        raise exception 'S41_REVERSAL_CONFLICT';
      end if;
      if tg_table_name='pos_financial_operations' then
        if (incoming->>'id')::uuid<>reversal or incoming->>'operation_type'<>'sale.cancel' then
          raise exception 'S41_REVERSAL_OWNER'; end if;
        if tg_when='AFTER' and tg_op='UPDATE' and incoming->>'status'='completed' then
          delete from private.s41_witness where xid=pg_current_xact_id();
        end if;
      end if;
      return new;
    end if;
    select t.* into a from private.s41_witness w
      join private.s41_attempt t on t.id=w.attempt
      where w.xid=pg_current_xact_id() and t.license_id=tenant and t.decision='PREPARED';
    if a.id is null or deadline is null or deadline<=clock_timestamp() then raise exception 'S41_WITNESS_REQUIRED'; end if;
    sale_id:='s41:'||a.id::text;
    if tg_op='DELETE' or not private.s41_reserved_identity(tg_table_name,incoming) then
      raise exception 'S41_ALIAS_CONFLICT';
    end if;
    if tg_table_name='pos_financial_operations' and
       (incoming->>'idempotency_key'<>a.k or incoming#>>'{canonical_request,sale,id}'<>sale_id) then
      raise exception 'S41_ALIAS_CONFLICT';
    elsif tg_table_name='pos_sales' and
       (incoming->>'id'<>sale_id or incoming->>'local_sale_id'<>sale_id) then
      raise exception 'S41_ALIAS_CONFLICT';
    elsif tg_table_name='pos_idempotency_keys' and incoming->>'entity_id'<>sale_id then
      raise exception 'S41_ALIAS_ENTITY';
    elsif tg_table_name='pos_idempotency_keys' and not exists(select from public.pos_financial_operations f
          where f.license_id=tenant and f.idempotency_key=a.k and f.request_hash=a.h
            and f.operation_type=a.operation and f.status='processing'
            and f.canonical_request#>>'{sale,id}'=sale_id
            and (incoming->>'idempotency_key' in (f.legacy_idempotency_key,f.legacy_idempotency_key||':cashier_core')
              or incoming->>'idempotency_key'=a.k)) then
      raise exception 'S41_ALIAS_KEY %',incoming->>'idempotency_key';
    elsif tg_table_name in ('pos_sale_items','pos_sale_payments') and incoming->>'sale_id'<>sale_id then
      raise exception 'S41_ALIAS_CONFLICT';
    elsif tg_table_name in ('pos_cash_movements','pos_inventory_movements','pos_customer_ledger',
      'pos_sale_audit_events','pos_sale_cancellations','pos_loyalty_entries') and
      coalesce(incoming->>'sale_id',incoming->>'source_sale_id',incoming->>'sale_item_id')<>sale_id then
      raise exception 'S41_ALIAS_CONFLICT';
    end if;
    if tg_table_name='pos_financial_operations' then
      if new.idempotency_key<>a.k or new.request_hash<>a.h or new.operation_type<>a.operation
         or new.verified_actor_key<>a.actor or new.verified_device_id<>a.device
         or new.verified_cash_session_id is distinct from a.shift
         or new.verified_cash_station_id is distinct from a.station then raise exception 'S41_FIN_CONFLICT'; end if;
    elsif tg_table_name='pos_sales' then
      select legacy_idempotency_key into internal_k from public.pos_financial_operations
        where license_id=tenant and idempotency_key=a.k and status='processing';
      if internal_k is null or (new.idempotency_key is distinct from internal_k and (a.operation='sale.cashier' or new.idempotency_key is distinct from internal_k||':cashier_core')) or
         new.id<>sale_id or new.local_sale_id is distinct from sale_id then raise exception 'S41_SALE_CONFLICT'; end if;
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;

do $install$
declare rel regclass;
begin
  foreach rel in array array[
    'public.pos_financial_operations'::regclass,'public.pos_sales','public.pos_sale_items',
    'public.pos_sale_payments','public.pos_cash_movements','public.pos_inventory_movements',
    'public.pos_customer_ledger','public.pos_idempotency_keys','public.pos_sale_audit_events',
    'private.pos_loyalty_entries'
    ,'public.pos_folio_sequences','public.pos_cash_sessions','public.pos_product_batches',
    'public.pos_products','public.pos_customers','private.pos_loyalty_accounts',
    'private.pos_loyalty_period_budgets','private.pos_loyalty_rights_lots',
    'private.pos_loyalty_redemption_allocations','public.pos_sale_cancellations'
  ]::regclass[] loop
    if rel in ('public.pos_sales'::regclass,'public.pos_financial_operations'::regclass,
               'public.pos_idempotency_keys'::regclass) then
      execute format('create trigger aa_s41_admit before insert or update or delete on %s for each row execute function private.s41_leaf()',rel);
    end if;
    execute format('create trigger zz_s41_leaf after insert or update or delete on %s for each row execute function private.s41_leaf()',rel);
    execute format('create trigger s41_truncate before truncate on %s for each statement execute function private.s41_preserve()',rel);
    execute format('revoke insert,update,delete,trigger,truncate on %s from service_role',rel);
    if exists(select from (values('anon'),('authenticated'),('service_role')) a(role_name)
      where has_table_privilege(role_name,rel,'INSERT,UPDATE,DELETE,TRIGGER,TRUNCATE') or
            has_any_column_privilege(role_name,rel,'INSERT,UPDATE')) then
      raise exception 'S41_INHERITED_WRITE_PRIVILEGE %',rel;
    end if;
  end loop;
end $install$;
-- Only for an isolated, drained cohort. No discovery grant or public switch.
create function private.s41_switch(p_license uuid,p_enabled boolean)
returns void language plpgsql security definer set search_path='' as $$
declare was_enrolled boolean; was_enabled boolean;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'S41_UNSAFE_SNAPSHOT'; end if;
  -- Cutover is a per-license drain: protocol -> S4 -> gate row.
  perform pg_advisory_xact_lock(hashtextextended('fin01_qa_protocol:'||p_license::text,0));
  perform pg_advisory_xact_lock(hashtextextended('s41:'||p_license::text,41));
  select enrolled,enabled into was_enrolled,was_enabled from private.s41_cohort
    where license_id=p_license for update;
  if not found then raise exception 'S41_LICENSE_GATE_MISSING'; end if;
  if p_enabled and not was_enrolled then
    if exists(select from public.pos_sales s where s.license_id=p_license
       and private.s41_reserved_identity('pos_sales',to_jsonb(s)))
      or exists(select from public.pos_financial_operations f where f.license_id=p_license
       and private.s41_reserved_identity('pos_financial_operations',to_jsonb(f)))
      or exists(select from public.pos_idempotency_keys k where k.license_id=p_license
       and private.s41_reserved_identity('pos_idempotency_keys',to_jsonb(k)))
      then raise exception 'S41_NAMESPACE_COLLISION'; end if;
    update private.s41_cohort set enrolled=true,enabled=true,changed_at=clock_timestamp()
      where license_id=p_license;
  elsif was_enrolled and was_enabled is distinct from p_enabled then
    update private.s41_cohort set enabled=p_enabled,changed_at=clock_timestamp()
      where license_id=p_license;
  end if;
end $$;

-- A command may discover a row through one selector, but every identity field
-- supplied by the caller must still describe that same durable generation.
create function private.s41_identity_matches(p_attempt private.s41_attempt,p_nonce uuid,p_body jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare v_nonce uuid; v_order uuid; v_root uuid; v_attempt uuid; v_generation integer;
begin
  if p_attempt.id is null or jsonb_typeof(p_body) is distinct from 'object' then return false; end if;
  if p_nonce is not null and p_nonce<>p_attempt.nonce then return false; end if;
  if p_body ? 'nonce' then
    if jsonb_typeof(p_body->'nonce') is distinct from 'string' then return false; end if;
    v_nonce:=(p_body->>'nonce')::uuid;
    if v_nonce<>p_attempt.nonce or (p_nonce is not null and v_nonce<>p_nonce) then return false; end if;
  end if;
  if p_body ? 'order_id' then
    if jsonb_typeof(p_body->'order_id') is distinct from 'string' then return false; end if;
    v_order:=(p_body->>'order_id')::uuid;
    if v_order<>p_attempt.order_id then return false; end if;
  end if;
  if p_body ? 'root' then
    if jsonb_typeof(p_body->'root') is distinct from 'string' then return false; end if;
    v_root:=(p_body->>'root')::uuid;
    if v_root<>p_attempt.root then return false; end if;
  end if;
  if p_body ? 'attempt' then
    if jsonb_typeof(p_body->'attempt') is distinct from 'string' then return false; end if;
    v_attempt:=(p_body->>'attempt')::uuid;
    if v_attempt<>p_attempt.id then return false; end if;
  end if;
  if p_body ? 'generation' then
    if jsonb_typeof(p_body->'generation') is distinct from 'number' then return false; end if;
    v_generation:=(p_body->>'generation')::integer;
    if v_generation<>p_attempt.generation then return false; end if;
  end if;
  if p_body ? 'k' and (jsonb_typeof(p_body->'k') is distinct from 'string'
      or p_body->>'k' is distinct from p_attempt.k) then return false; end if;
  if p_body ? 'h' and (jsonb_typeof(p_body->'h') is distinct from 'string'
      or p_body->>'h' is distinct from p_attempt.h) then return false; end if;
  return true;
exception when others then return false;
end $$;
revoke all on function private.s41_identity_matches(private.s41_attempt,uuid,jsonb) from public,anon,authenticated,service_role;

create function private.s41_command(
  p_license text,p_device text,p_security text,p_session text,
  p_command text,p_nonce uuid,p_body jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  plan uuid; scope_hash bytea; tenant uuid; ctx jsonb; dev uuid; sid uuid; actor text; station text;
  deadline timestamptz; enabled boolean; enrolled boolean; epoch bigint; shift_id text;
  requested_order uuid; requested_root uuid; requested_attempt uuid; requested_nonce uuid;
  requested_generation integer; candidate_count integer; lock_order uuid; order_lock text; nonce_lock text;
  a private.s41_attempt; pre_a private.s41_attempt; parent private.s41_attempt; f public.pos_financial_operations;
  op text; req jsonb; sale_id text; result jsonb; fingerprint bytea; session_expiry timestamptz;
  uncertain constant jsonb:='{"outcome":"UNRESOLVED"}';
  contract constant jsonb:='{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1","loyalty_wallet_v1"]}';
begin
  if current_setting('transaction_isolation')<>'read committed' or p_command is null
     or p_command not in ('prepare','execute','read','close')
     or (p_command='prepare' and p_nonce is null) then
    raise exception 'S41_INVALID_COMMAND';
  end if;
  if jsonb_typeof(p_body) is distinct from 'object' then return uncertain; end if;
  if (p_command='prepare' and p_body-array['order_id','generation','request','operation','predecessor','confirmed']<>'{}'::jsonb)
     or (p_command='read' and p_body-array['order_id','root','generation','attempt','k','h','nonce']<>'{}'::jsonb)
     or (p_command in ('execute','close') and
       p_body-array['order_id','root','generation','attempt','k','h','nonce','confirmed']<>'{}'::jsonb) then
    return uncertain;
  end if;
  if p_command in ('execute','close') and
     (not (p_body ? 'attempt') or not (p_body ? 'generation') or not (p_body ? 'k') or not (p_body ? 'h')
       or p_body->'confirmed' is distinct from 'true'::jsonb) then return uncertain; end if;
  -- Only omitted selectors may be inferred. Match the replay grammar before allocation.
  if (p_body ? 'generation' and (jsonb_typeof(p_body->'generation') is distinct from 'number'
      or (p_body->>'generation') !~ '^[1-9][0-9]{0,9}$'))
     or (p_body ? 'order_id' and jsonb_typeof(p_body->'order_id') is distinct from 'string')
     or (p_body ? 'predecessor' and jsonb_typeof(p_body->'predecessor') is distinct from 'string')
    then return uncertain; end if;
  requested_nonce:=p_nonce;
  if p_body ? 'nonce' then
    begin
      if requested_nonce is not null and requested_nonce<>(p_body->>'nonce')::uuid then return uncertain; end if;
      requested_nonce:=(p_body->>'nonce')::uuid;
    exception when others then return uncertain;
    end;
  end if;
  select id into tenant from public.licenses where license_key=p_license;
  if tenant is null then return uncertain; end if;
  -- The protocol fence is held for every S4 command; disabled mode still serves durable recovery.
  perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0));
  perform pg_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41));
  select c.enrolled,c.enabled into enrolled,enabled from private.s41_cohort c
    where c.license_id=tenant for share;
  if not found or not enrolled then return uncertain; end if;
  select l.plan_id into plan from public.licenses l
    where l.id=tenant and l.license_key=p_license for share;
  if not found then return uncertain; end if;
  perform 1 from public.plans where id=plan for share;
  if not found then return uncertain; end if;
  select id into dev from public.license_devices
    where license_id=tenant and device_fingerprint=p_device for share;
  if not found then return uncertain; end if;
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  scope_hash:=sha256(convert_to(jsonb_build_array(ctx->'features',ctx->'actor_permissions')::text,'UTF8'));
  actor:=ctx->>'actor_key'; sid:=(ctx->>'actor_session_id')::uuid;
  if actor is null or dev::text is distinct from ctx->>'device_id'
     or tenant::text is distinct from ctx->>'license_id' then return uncertain; end if;
  -- Lock the active identity, then revalidate after waiting. READ/CLOSE do not lock an old Caja turn.
  if ctx->>'actor_type'='admin' then
    perform 1 from public.license_admin_users where id=(ctx->>'actor_id')::uuid for share;
    if p_command='execute' then
      select expires_at into session_expiry from public.license_admin_sessions where id=sid for update;
    else
      select expires_at into session_expiry from public.license_admin_sessions where id=sid for share;
    end if;
  elsif ctx->>'actor_type'='staff' then
    perform 1 from public.license_staff_users where id=(ctx->>'actor_id')::uuid for share;
    if p_command='execute' then
      select expires_at into session_expiry from public.license_staff_sessions where id=sid for update;
    else
      select expires_at into session_expiry from public.license_staff_sessions where id=sid for share;
    end if;
  else
    return uncertain;
  end if;
  if session_expiry is null then return uncertain; end if;
  deadline:=least(session_expiry,(ctx->>'license_expires_at')::timestamptz);
  if deadline<=clock_timestamp() then return uncertain; end if;

  if p_body ? 'order_id' then
    begin requested_order:=(p_body->>'order_id')::uuid; exception when others then return uncertain; end;
  end if;
  if p_body ? 'root' then
    begin requested_root:=(p_body->>'root')::uuid; exception when others then return uncertain; end;
  end if;
  if p_body ? 'attempt' then
    begin requested_attempt:=(p_body->>'attempt')::uuid; exception when others then return uncertain; end;
  end if;
  if p_body ? 'generation' then
    begin requested_generation:=(p_body->>'generation')::integer; exception when others then return uncertain; end;
  end if;
  if p_command='prepare' and requested_order is null then return uncertain; end if;
  if p_command in ('execute','close') and (requested_attempt is null or requested_generation is null) then
    return uncertain;
  end if;
  if p_command<>'prepare' and requested_nonce is null and requested_attempt is null
     and requested_order is null and requested_root is null then return uncertain; end if;

  -- Discover one lock owner without treating selectors as alternatives. Every
  -- supplied selector is checked again against the locked row below.
  lock_order:=requested_order;
  if requested_nonce is not null then
    select * into pre_a from private.s41_attempt where license_id=tenant and nonce=requested_nonce;
    if pre_a.id is not null then lock_order:=pre_a.order_id;
    elsif p_command<>'prepare' then return uncertain; end if;
  elsif requested_attempt is not null then
    select * into pre_a from private.s41_attempt where license_id=tenant and id=requested_attempt;
    if pre_a.id is null then return uncertain; end if;
    lock_order:=pre_a.order_id;
  elsif p_command='read' then
    select count(*) into candidate_count from private.s41_attempt t
      where t.license_id=tenant and (requested_order is null or t.order_id=requested_order)
        and (requested_root is null or t.root=requested_root)
        and (requested_generation is null or t.generation=requested_generation);
    if candidate_count<>1 then return uncertain; end if;
    select * into pre_a from private.s41_attempt t
      where t.license_id=tenant and (requested_order is null or t.order_id=requested_order)
        and (requested_root is null or t.root=requested_root)
        and (requested_generation is null or t.generation=requested_generation);
    lock_order:=pre_a.order_id;
  end if;
  if lock_order is null then return uncertain; end if;
  if p_command='prepare' and requested_generation is null then
    if p_body ? 'predecessor' then
      begin
        select generation+1 into requested_generation from private.s41_attempt
          where id=(p_body->>'predecessor')::uuid and license_id=tenant;
      exception when others then return uncertain;
      end;
      if requested_generation is null then return uncertain; end if;
    elsif pre_a.id is not null then requested_generation:=pre_a.generation;
    else requested_generation:=1;
    end if;
  end if;
  order_lock:='s41:order:'||tenant::text||':'||lock_order::text;
  nonce_lock:=case when requested_nonce is null then order_lock else 's41:nonce:'||tenant::text||':'||requested_nonce::text end;
  if order_lock<=nonce_lock then
    perform pg_advisory_xact_lock(hashtextextended(order_lock,41));
    if nonce_lock<>order_lock then perform pg_advisory_xact_lock(hashtextextended(nonce_lock,41)); end if;
  else
    perform pg_advisory_xact_lock(hashtextextended(nonce_lock,41));
    perform pg_advisory_xact_lock(hashtextextended(order_lock,41));
  end if;
  a:=null;
  if requested_nonce is not null then
    select * into a from private.s41_attempt where license_id=tenant and nonce=requested_nonce for update;
  elsif requested_attempt is not null then
    select * into a from private.s41_attempt where license_id=tenant and id=requested_attempt for update;
  elsif p_command='read' then
    select count(*) into candidate_count from private.s41_attempt t
      where t.license_id=tenant and (requested_order is null or t.order_id=requested_order)
        and (requested_root is null or t.root=requested_root)
        and (requested_generation is null or t.generation=requested_generation);
    if candidate_count<>1 then return uncertain; end if;
    select * into a from private.s41_attempt t
      where t.license_id=tenant and (requested_order is null or t.order_id=requested_order)
        and (requested_root is null or t.root=requested_root)
        and (requested_generation is null or t.generation=requested_generation) for update;
  elsif p_command='prepare' then
    select * into a from private.s41_attempt where license_id=tenant and order_id=requested_order
      and generation=requested_generation for update;
  end if;
  if a.id is null and p_command='prepare' then
    select * into a from private.s41_attempt where license_id=tenant and order_id=requested_order
      and generation=requested_generation for update;
  end if;
  if a.id is not null and not private.s41_identity_matches(
       a,case when p_command='prepare' then null else requested_nonce end,p_body) then return uncertain; end if;
  if a.id is null and p_command<>'prepare' then return uncertain; end if;

  -- Current authorization is revalidated after all identity waits. Session renewal is allowed only
  -- for READ/CLOSE/prepare replay by the original actor on the original device and license.
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id') is distinct from (actor,dev::text,tenant::text)
     or scope_hash is distinct from sha256(convert_to(jsonb_build_array(ctx->'features',ctx->'actor_permissions')::text,'UTF8'))
     or deadline<=clock_timestamp() then return uncertain; end if;
  perform private.assert_pos_permission(ctx,'pos');
  if a.id is not null and ((a.actor,a.device) is distinct from (actor,dev)
       or not private.s41_identity_matches(
         a,case when p_command='prepare' then null else requested_nonce end,p_body)) then return uncertain; end if;

  if p_command in ('prepare','execute') and (a.id is null or a.decision='PREPARED') then
    if not enabled or not private.cloud_pos_sync_enabled(ctx->'features','{}') or ctx->>'plan_code'='free_trial' then
      return uncertain;
    end if;
    select generation into epoch from private.pos_fin01_qa_pilots_v2
      where license_id=tenant and protocol=2 for share;
    if epoch is null then return uncertain; end if;
    perform 1 from public.pos_cash_station_bindings
      where license_id=tenant and device_id=dev and status='active' for share;
    if not found then return uncertain; end if;
    station:=private.resolve_financial_cash_station_v1(tenant,dev);
    perform 1 from public.pos_cash_stations where license_id=tenant and id=station for share;
    if not found then return uncertain; end if;
    if p_command='prepare' and a.id is null then
      shift_id:=p_body#>>'{request,cash_session_id}';
      perform 1 from public.pos_cash_sessions where license_id=tenant and id=shift_id
        and cash_station_id=station and status='open' and deleted_at is null for update;
      if not found then return uncertain; end if;
    elsif p_command='execute' then
      shift_id:=a.shift;
      if (a.actor_session,a.station,a.shift,a.protocol_generation,a.plan_id,a.scope_hash)
         is distinct from (sid,station,shift_id,epoch,plan,scope_hash) then return uncertain; end if;
      perform 1 from public.pos_cash_sessions where license_id=tenant and id=shift_id
        and cash_station_id=station and status='open' and deleted_at is null for update;
      if not found then return uncertain; end if;
    end if;
  elsif p_command='execute' and a.decision='EXECUTED' then
    -- EXECUTE keeps the origin-session and open-shift contract even for a
    -- completed operation. Recovery after renewal or close is READ only.
    if not enabled or not private.cloud_pos_sync_enabled(ctx->'features','{}') or ctx->>'plan_code'='free_trial' then
      return uncertain;
    end if;
    select generation into epoch from private.pos_fin01_qa_pilots_v2
      where license_id=tenant and protocol=2 for share;
    station:=private.resolve_financial_cash_station_v1(tenant,dev);
    shift_id:=a.shift;
    if epoch is null or (a.actor_session,a.station,a.shift,a.protocol_generation,a.plan_id,a.scope_hash)
         is distinct from (sid,station,shift_id,epoch,plan,scope_hash) then return uncertain; end if;
    perform 1 from public.pos_cash_sessions where license_id=tenant and id=shift_id
      and cash_station_id=station and status='open' and deleted_at is null for update;
    if not found then return uncertain; end if;
  end if;

  -- No more waits precede these fresh authorization/session checks.
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id',ctx->>'actor_session_id')
       is distinct from (actor,dev::text,tenant::text,sid::text)
     or deadline<=clock_timestamp() then return uncertain; end if;
  perform private.assert_pos_permission(ctx,'pos');
  if a.id is not null then
    perform private.lock_financial_operation_v1(tenant,a.k);
    -- FIN01's key lock can wait. Revalidate the live principal and session
    -- after that wait, in READ COMMITTED's fresh statement snapshot, before
    -- dispatch or terminal resolution. Never reuse the pre-wait deadline.
    ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
    if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id',ctx->>'actor_session_id')
         is distinct from (actor,dev::text,tenant::text,sid::text)
       or scope_hash is distinct from sha256(convert_to(jsonb_build_array(ctx->'features',ctx->'actor_permissions')::text,'UTF8')) then
      return uncertain;
    end if;
    if ctx->>'actor_type'='admin' then
      select expires_at into session_expiry from public.license_admin_sessions
        where id=sid and license_id=tenant for share;
    else
      select expires_at into session_expiry from public.license_staff_sessions
        where id=sid and license_id=tenant for share;
    end if;
    deadline:=least(session_expiry,(ctx->>'license_expires_at')::timestamptz);
    if deadline is null or deadline<=clock_timestamp() then raise exception 'S41_EXPIRED'; end if;
    perform private.assert_pos_permission(ctx,'pos');
    if not private.s41_identity_matches(
         a,case when p_command='prepare' then null else requested_nonce end,p_body) then return uncertain; end if;
  end if;

  if p_command='prepare' then
    fingerprint:=sha256(convert_to(p_body::text,'UTF8'));
    if p_body-array['order_id','generation','request','operation','predecessor','confirmed']<>'{}'::jsonb then
      return uncertain;
    end if;
    op:=p_body->>'operation'; req:=p_body->'request';
    if op is null or op not in ('sale.cashier','sale.cashier_inventory','sale.credit')
      or jsonb_typeof(req->'sale') is distinct from 'object'
      or jsonb_typeof(req->'items') is distinct from 'array'
      or jsonb_typeof(req->'payments') is distinct from 'array'
      or req-array['sale','customer_id','cash_session_id','items','payments']<>'{}'::jsonb
      or (req->'sale')-array['customer_id','subtotal','total','payment_method','amount_paid','balance_due','change_amount','currency','metadata','tax_total','discount_total']<>'{}'::jsonb
      or coalesce(req#>'{sale,metadata}','{}') not in ('{}'::jsonb,'{"cloudInventoryEffects":true}'::jsonb)
      or exists(select from jsonb_array_elements(req->'items') x where jsonb_typeof(x)<>'object' or
        x-array['product_id','product_name','category_id','batch_id','variant_id','quantity','unit_price',
          'line_total','line_subtotal','discount_total','tax_total']<>'{}'::jsonb)
      or exists(select from jsonb_array_elements(req->'payments') x where jsonb_typeof(x)<>'object' or
        x-array['method','amount','received_amount','change_amount','reference']<>'{}'::jsonb)
      then return uncertain; end if;
    -- Only identity fields can carry a reserved S4 alias; descriptions and payment references are free text.
    if coalesce(req#>>'{sale,id}','') like 's41:%' or coalesce(req#>>'{sale,local_sale_id}','') like 's41:%'
       or coalesce(req->>'local_sale_id','') like 's41:%' then return uncertain; end if;
    if a.id is not null then
      if a.fingerprint is distinct from fingerprint or a.order_id<>requested_order then return uncertain; end if;
    else
      if not enabled or not private.cloud_pos_sync_enabled(ctx->'features','{}') or ctx->>'plan_code'='free_trial'
        or epoch is null or shift_id is null then return uncertain; end if;
      if p_body ? 'predecessor' then
        begin select * into parent from private.s41_attempt where id=(p_body->>'predecessor')::uuid
          and license_id=tenant and generation<2147483647 and decision='DEFINITIVELY_NOT_EXECUTED' for update;
        exception when invalid_text_representation then return uncertain; end;
        if parent.id is null or parent.order_id<>requested_order or parent.operation<>op
          or (parent.actor,parent.device) is distinct from (actor,dev)
          or p_body->'confirmed' is distinct from 'true'::jsonb or parent.generation+1<>requested_generation
          or exists(select from private.s41_attempt where predecessor=parent.id) then return uncertain; end if;
      elsif requested_generation<>1 or p_body ? 'confirmed' then return uncertain;
      end if;
      a.id:=gen_random_uuid(); a.root:=coalesce(parent.root,a.id); a.generation:=requested_generation;
      sale_id:='s41:'||a.id::text;
      req:=jsonb_set(req,'{sale,id}',to_jsonb(sale_id));
      req:=jsonb_set(req,'{items}',coalesce((select jsonb_agg(x||jsonb_build_object('id',sale_id||'-i'||n) order by n)
        from jsonb_array_elements(req->'items') with ordinality t(x,n)),'[]'));
      req:=jsonb_set(req,'{payments}',coalesce((select jsonb_agg(x||jsonb_build_object('id',sale_id||'-p'||n) order by n)
        from jsonb_array_elements(req->'payments') with ordinality t(x,n)),'[]'));
      if op='sale.credit' then perform private.assert_pos_permission(ctx,'customers'); end if;
      insert into private.s41_attempt(id,license_id,root,order_id,generation,predecessor,nonce,actor,device,actor_session,
        station,shift,protocol_generation,plan_id,scope_hash,operation,k,h,fingerprint,request)
      values(a.id,tenant,a.root,requested_order,a.generation,parent.id,p_nonce,actor,dev,sid,station,shift_id,epoch,plan,
        scope_hash,op,'s41:k:'||a.id,
        private.financial_operation_hash(op,private.canonical_financial_request_v1(op,req),actor,shift_id,station),
        fingerprint,req) returning * into a;
    end if;
  elsif a.id is null then
    return uncertain;
  end if;

  if a.decision='PREPARED' then
    select * into f from public.pos_financial_operations where license_id=tenant and idempotency_key=a.k;
    if f.id is not null then
      if f.request_hash=a.h and f.operation_type=a.operation and f.status='completed'
         and f.response_payload#>>'{sale,id}'='s41:'||a.id then
        update private.s41_attempt set decision='EXECUTED',decided_at=clock_timestamp(),
          decided_xid=pg_current_xact_id(),receipt=f.id where id=a.id and decision='PREPARED' returning * into a;
      else
        return uncertain;
      end if;
    elsif p_command='close' then
      if exists(select from public.pos_sales s where s.license_id=tenant
          and (s.id='s41:'||a.id or s.local_sale_id='s41:'||a.id or to_jsonb(s)->>'cloud_sale_id'='s41:'||a.id))
        or exists(select from public.pos_idempotency_keys k where k.license_id=tenant
          and (k.idempotency_key=a.k or k.entity_id='s41:'||a.id))
        or exists(select from public.pos_sale_items i where i.license_id=tenant and i.sale_id='s41:'||a.id)
        or exists(select from public.pos_sale_payments p where p.license_id=tenant and p.sale_id='s41:'||a.id)
        or exists(select from public.pos_cash_movements c where c.license_id=tenant and c.sale_id='s41:'||a.id)
        or exists(select from public.pos_inventory_movements i where i.license_id=tenant and i.sale_id='s41:'||a.id)
        or exists(select from public.pos_customer_ledger l where l.license_id=tenant and l.sale_id='s41:'||a.id)
        or exists(select from public.pos_sale_audit_events e where e.license_id=tenant and e.sale_id='s41:'||a.id)
        or exists(select from public.pos_sale_cancellations c where c.license_id=tenant and c.sale_id='s41:'||a.id)
        or exists(select from private.pos_loyalty_entries l where l.license_id=tenant and
          (l.source_sale_id='s41:'||a.id or l.idempotency_key=a.k or l.operation_key=a.k))
        then return uncertain; end if;
      update private.s41_attempt set decision='DEFINITIVELY_NOT_EXECUTED',decided_at=clock_timestamp(),
        decided_xid=pg_current_xact_id() where id=a.id and decision='PREPARED' returning * into a;
    elsif p_command='execute' then
      if a.prepared_xid=pg_current_xact_id() then raise exception 'S41_PREPARATION_NOT_DURABLE'; end if;
      if exists(select from public.pos_sales s where s.license_id=tenant
          and (s.id='s41:'||a.id or s.local_sale_id='s41:'||a.id))
        or exists(select from public.pos_idempotency_keys k where k.license_id=tenant and k.idempotency_key=a.k)
        then return uncertain; end if;
      if a.operation='sale.credit' then perform private.assert_pos_permission(ctx,'customers'); end if;
      insert into private.s41_witness(attempt,deadline) values(a.id,deadline);
      result:=public.pos_execute_financial_operation_v2(p_license,p_device,p_security,p_session,a.k,a.h,a.operation,a.request,contract)->'payload';
      delete from private.s41_witness where xid=pg_current_xact_id();
      select * into strict f from public.pos_financial_operations where license_id=tenant and idempotency_key=a.k
        and request_hash=a.h and status='completed';
      if result->>'success' is distinct from 'true' or f.response_payload is distinct from result
         or result#>>'{sale,id}' is distinct from 's41:'||a.id then raise exception 'S41_RECEIPT_CONFLICT'; end if;
      update private.s41_attempt set decision='EXECUTED',decided_at=clock_timestamp(),
        decided_xid=pg_current_xact_id(),receipt=f.id where id=a.id and decision='PREPARED' returning * into a;
    end if;
  end if;
  if a.decision='EXECUTED' then
    select response_payload into strict result from public.pos_financial_operations where id=a.receipt
      and license_id=tenant and idempotency_key=a.k and request_hash=a.h and status='completed';
  end if;
  return jsonb_strip_nulls(jsonb_build_object('attempt',a.id,'nonce',a.nonce,'root',a.root,'order_id',a.order_id,
    'generation',a.generation,'k',a.k,'h',a.h,
    'outcome',case when a.decision='PREPARED' then 'UNRESOLVED' else a.decision end,
    'prepared',a.decision='PREPARED')) || case when result is null then '{}'::jsonb else jsonb_build_object('receipt',result) end;
end $$;

revoke all on function private.s41_preserve(),private.s41_leaf(),private.s41_switch(uuid,boolean),
 private.s41_identity_matches(private.s41_attempt,uuid,jsonb),
 private.s41_command(text,text,text,text,text,uuid,jsonb) from public,anon,authenticated,service_role;

-- Reuse installed functions verbatim except for the first executable statement.
-- No trust in a caller-supplied protocol admission or legacy payload.
create function private.s41_admit(p_license text,p_tenant uuid,p_kind text,p_k text,p_h text,p_sale text)
returns void language plpgsql security definer set search_path='' as $$
declare
  tenant uuid:=p_tenant; is_enrolled boolean; a private.s41_attempt; internal_k text;
begin
  if tenant is null then select id into tenant from public.licenses where license_key=p_license; end if;
  if tenant is null then return; end if;
  -- This fence is global per tenant but only serializes the activation boundary.
  if not pg_try_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0)) then
    raise exception 'S41_CUTOVER';
  end if;
  select enrolled into is_enrolled from private.s41_cohort where license_id=tenant for share;
  if not found or not is_enrolled then return; end if;
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'S41_UNSAFE_SNAPSHOT'; end if;
  if not pg_try_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41)) then
    raise exception 'S41_CUTOVER';
  end if;

  -- A protected order/key has priority over every otherwise independent domain exemption.
  select t.* into a from private.s41_attempt t where t.license_id=tenant and
    (t.k=p_k or p_sale='s41:'||t.id::text or p_sale=t.order_id::text)
    order by t.generation desc limit 1 for share;
  if a.id is not null then
    if a.decision='DEFINITIVELY_NOT_EXECUTED' then raise exception 'S41_TERMINAL_VETO'; end if;
    if a.decision='EXECUTED' then
      -- A separately admitted FIN01 cancellation may touch the original sale's
      -- legacy rows only while this transaction carries the private reversal
      -- witness minted from that exact completed S4 receipt. The key and sale
      -- reference must come from the currently processing cancellation row.
      if p_kind='legacy' and p_sale='s41:'||a.id::text and exists(
        select from private.s41_witness w
        join public.pos_financial_operations f on f.id=w.reversal
        where w.xid=pg_current_xact_id() and w.attempt=a.id and w.deadline>clock_timestamp()
          and f.license_id=tenant and f.operation_type='sale.cancel' and f.status='processing'
          and f.canonical_request->>'sale_id'='s41:'||a.id::text
          and p_k=f.legacy_idempotency_key
      ) then return; end if;
      if p_k=a.k and p_h=a.h and (p_sale='s41:'||a.id::text or p_kind='complete') then return; end if;
      raise exception 'S41_IDENTITY_CONFLICT';
    end if;
    -- An in-flight execution may proceed only under the unforgeable transaction witness.
    if exists(select from private.s41_witness w where w.xid=pg_current_xact_id()
        and w.attempt=a.id and w.deadline>clock_timestamp()) then
      if p_k=a.k and (p_kind='complete' or
          (p_h=a.h and p_kind=a.operation and p_sale='s41:'||a.id::text)) then return; end if;
      if p_kind='legacy' and exists(select from private.s41_settlement d
          where d.xid=pg_current_xact_id() and d.license_id=tenant and d.sale_ref=p_sale
            and p_k in (d.internal_k,d.internal_k||':cashier_core')) then return; end if;
      if p_kind='legacy' and exists(select from public.pos_financial_operations f
          where f.license_id=tenant and f.idempotency_key=a.k and f.request_hash=a.h
            and f.operation_type=a.operation and f.status='processing'
            and f.canonical_request#>>'{sale,id}'=p_sale
            and (p_k is null or p_k in (a.k,f.legacy_idempotency_key,f.legacy_idempotency_key||':cashier_core'))) then return; end if;
    end if;
    raise exception 'S41_PROVENANCE_REQUIRED';
  end if;

  if exists(select from private.pos_ecom_cloud_dispatch_context_v1 d
      where d.transaction_id=pg_current_xact_id() and d.license_id=tenant and d.operation_type=p_kind
        and d.financial_key=p_k and d.request_hash=p_h and p_sale='ecom-'||d.order_id) then return; end if;
  if p_kind in ('sale.cashier','sale.cashier_inventory','sale.credit') and
    exists(select from public.pos_restaurant_orders where license_id=tenant and local_order_id=p_sale
      and deleted_at is null and checkout_closed_at is null) then return; end if;
  if p_kind='legacy' and exists(select from private.s41_settlement d where d.xid=pg_current_xact_id()
      and d.license_id=tenant and d.sale_ref=p_sale
      and (p_k=d.internal_k or left(p_k,length(d.internal_k)+1)=d.internal_k||':')) then return; end if;
  if p_kind='legacy' and exists(select from private.s41_settlement d
      join public.pos_financial_operations f on f.id=d.operation_id
      where d.xid=pg_current_xact_id() and d.license_id=tenant and f.license_id=tenant
        and f.operation_type='sale.split' and f.canonical_request->>'parent_order_id'=p_sale
        and p_k=f.legacy_idempotency_key||':restaurant-close') then return; end if;
  if p_kind='shadow' then
    if exists(select from public.pos_idempotency_keys k join public.pos_sales s
      on s.license_id=k.license_id and s.id=k.entity_id
      where k.license_id=tenant and k.idempotency_key=p_k and k.entity_id=p_sale
        and k.operation_type='upsert_sale_shadow' and k.status='completed'
        and s.source_mode='shadow' and s.effects_status='local_applied') then return; end if;
    -- Independent Shadow identities remain valid; only a collision with an enrolled S4 order is barred.
    return;
  end if;
  if p_kind='complete' then
    if left(coalesce(p_k,''),4)<>'s41:' or exists(select from private.s41_witness w
      join public.pos_financial_operations f on f.id=w.reversal
      where w.xid=pg_current_xact_id() and f.license_id=tenant and f.idempotency_key=p_k) then return; end if;
  end if;
  if p_kind not in ('complete','legacy','sale.cashier','sale.cashier_inventory','sale.credit') then return; end if;
  if p_kind in ('sale.cashier','sale.cashier_inventory','sale.credit') and exists(
    select from public.pos_financial_operations where license_id=tenant and idempotency_key=p_k
      and request_hash=p_h and status='completed' and operation_type=p_kind) then return; end if;
  select t.* into a from private.s41_attempt t join private.s41_witness w on w.attempt=t.id
    where w.xid=pg_current_xact_id() and t.license_id=tenant and t.decision='PREPARED'
      and w.deadline>clock_timestamp();
  if a.id is null then raise exception 'S41_PROVENANCE_REQUIRED'; end if;
  if p_kind='legacy' then
    select legacy_idempotency_key into internal_k from public.pos_financial_operations
      where license_id=tenant and idempotency_key=a.k and request_hash=a.h and status='processing';
    if internal_k is null or p_sale is distinct from 's41:'||a.id
      or (p_k is distinct from internal_k and p_k is distinct from internal_k||':cashier_core') then
      raise exception 'S41_INTERNAL_KEY_CONFLICT'; end if;
  elsif a.k is distinct from p_k or (p_kind<>'complete' and
    (a.h is distinct from p_h or a.operation is distinct from p_kind or p_sale is distinct from 's41:'||a.id)) then
    raise exception 'S41_FIN_CONFLICT';
  end if;
end $$;
revoke all on function private.s41_admit(text,uuid,text,text,text,text) from public,anon,authenticated,service_role;

do $patch$
declare
  r record; source text; guard text; original_path text:=current_setting('search_path');
  definition text; access_roles text;
begin
  perform set_config('search_path','pg_catalog',true);
  for r in select p.oid,p.prosrc,p.prosecdef,p.proowner,p.proname,p.pronamespace,v.*
    from (values
      ('public.pos_upsert_sale_shadow_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text)','ef66d4cb3f90d74948367c67692cac98af94d646be0874525d6fb1608cb30774','S','p_license_key,null,''shadow'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','a1cf6be6d5a230bc533ccfb5cc13f1f4987e062ea141a308d72b9d21fcb4badb','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','559cdc80897195df15ddc052d273e3fde00ecc57212f199ee9f798008e33d5c1','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','bb71985a95d4e728ad1b24d5a3d824fd1fe1c5e70fc27fbdd9e25c4a3977975f','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_upsert_sale_shadow(text, text, text, text, jsonb, jsonb, jsonb, text)','b237095755cae60148750207e3ed37d4be9a3ecf9083eb8ba4d79195a5ae6579','AUS','p_license_key,null,''shadow'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier(text, text, text, text, jsonb, jsonb, jsonb, text, text)','cb86a9ad38b7f21f67ac326fdc6c6fb4cc848ff006ce0ed64cd5e56b3d769abe','AUS','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory(text, text, text, text, jsonb, jsonb, jsonb, text, text)','16b0e2dcd2736a7564fa945f652d5a8eb0f7736fd38ffd7dff7c50e5139c0688','AUS','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','31391f86d9be0d2fd274bc5dc5bdc163e8f1620ab7ec8c27a40c23e77399274b','AUS','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.reserve_financial_operation_v1(uuid, text, text, text, jsonb, text, uuid, text, text)','0986275a09bdbf1999368b59154f8c6f3f11c55e9be58fada736108040ff93a5','-','null,p_license_id,p_operation_type,p_idempotency_key,p_request_hash,p_canonical_request#>>''{sale,id}'''),
      ('private.complete_financial_operation_v1(uuid, text, jsonb)','1fd1299ea393f0f35aaf01190850c321060b9426b2c176a07557376aff20aab4','-','null,p_license_id,''complete'',p_idempotency_key,null,null'),
      ('public.pos_execute_financial_operation_v1(text, text, text, text, text, text, text, jsonb)','efb6e4c3075aceffc3bb7257674e7e2f5a9d20643cb1e3942d645c9117141112','AUS','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('private.r2b_authorize_sale_financial_request_v1(text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','e2792e1ac54f5fcc1b00d28878bcfd9f45e4c0b662790d4962e4ffc7758a5902','-','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','04eb440ceab8bebb800211b5b2642287343092d99a6683225660b16630c3f2a7','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','e638163ddf377b45e7cd63ad54364acdf85fe672213f44a6aa7bebbb86cb42fe','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','6ebe2263356474db1f1601ed9bc6e5bee96be76850aa22a344baf04f70fbdd3c','S','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.pos_fin01_create_credit_rate_limited_v2(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','cb4304dd63e23c12ce8fd894a58be3e8db71af15365aefd1d6cfcbc5505ecf3e','-','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.pos_execute_financial_operation_core_v2(text, text, text, text, text, text, text, jsonb)','f2d2174a75a5a393b916d3a814b743b65652dd396177eed9a49ed84cf12ff3c1','-','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('public.pos_execute_financial_operation_v2(text, text, text, text, text, text, text, jsonb, jsonb)','6bc46a41bfc9a5d3255bf9cc3cd28d477775f459ef1d1bf5860170a64ba84523','AUS','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('public.pos_replicate_local_sale_v2(text, text, text, text, jsonb, jsonb)','b4ef720bd86456613669c66bafbea194c2cef18ea4557827074f89868324c374','AU','p_license_key,null,case when p_event->>''kind'' in (''inspect'',''cancel'') then ''shadow_existing'' else ''shadow'' end,p_event->>''event_key'',null,p_event->>''sale_id''')
    ) v(signature,expected_sha,roles,args)
    left join pg_catalog.pg_proc p on p.oid=to_regprocedure(v.signature)
  loop
    if r.oid is null or not r.prosecdef or r.proowner<>'postgres'::regrole
       or strpos(r.prosrc,'private.s41_admit(')>0 then raise exception 'S41_ENTRY_DRIFT'; end if;
    definition:=pg_get_functiondef(r.oid);
    select coalesce(string_agg(mark,'' order by strpos('AUS',mark)),'-') into access_roles
    from (values ('anon','A'),('authenticated','U'),('service_role','S')) a(role_name,mark)
    where has_schema_privilege(role_name,r.pronamespace,'USAGE') and has_function_privilege(role_name,r.oid,'EXECUTE');
    if access_roles<>r.roles or encode(sha256(convert_to(replace(definition,chr(13),''),'UTF8')),'hex')<>r.expected_sha
      then raise exception 'S41_CATALOG_DRIFT %',r.signature; end if;
    guard:=' perform private.s41_admit('||r.args||');';
    source:=regexp_replace(r.prosrc,'(?in)^([[:blank:]]*begin)\y',E'\\1'||guard);
    if source=r.prosrc or replace(source,guard,'')<>r.prosrc then raise exception 'S41_BODY_DRIFT %',r.proname; end if;
    execute replace(definition,r.prosrc,source);
    if replace(pg_get_functiondef(r.oid),guard,'') is distinct from definition or
       (select prosrc from pg_proc where oid=r.oid) is distinct from source then raise exception 'S41_PATCH_FAILED'; end if;
  end loop;
  perform set_config('search_path',original_path,true);
end $patch$;

-- No enrollment, public RPC or capability announcement at install time.
do $post$
begin
  if exists(select from public.licenses l where not exists(
       select from private.s41_cohort c where c.license_id=l.id))
     or exists(select from private.s41_cohort where enrolled or enabled) or exists(select from private.s41_attempt)
     or exists(select from private.s41_settlement) or exists(select from private.s41_witness) or exists(
       select from pg_catalog.pg_proc p cross join (values('anon'),('authenticated'),('service_role')) a(role_name)
       where pronamespace='private'::regnamespace and left(proname,4)='s41_'
         and (proowner<>'postgres'::regrole or has_function_privilege(role_name,p.oid,'EXECUTE'))
     ) then raise exception 'S41_INSTALLATION_UNSAFE'; end if;
end $post$;
