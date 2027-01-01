-- Dark installation. A cohort is sticky even when its command gate is disabled.
create table private.s41_cohort (
  license_id uuid primary key references public.licenses(id) on delete restrict,
  enabled boolean not null default false
);
create table private.s41_attempt (
  id uuid primary key,
  license_id uuid not null references private.s41_cohort,
  root uuid not null,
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
  unique (license_id,nonce), unique(root,generation),
  check ((generation=1 and predecessor is null and root=id) or
         (generation>1 and predecessor is not null and root<>id)),
  check ((decision='PREPARED')=(decided_xid is null)),
  check ((decision='PREPARED' and decided_at is null and receipt is null) or
         (decision='EXECUTED' and decided_at is not null and receipt is not null) or
         (decision='DEFINITIVELY_NOT_EXECUTED' and decided_at is not null and receipt is null))
);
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
           and p.generation+1=new.generation and p.license_id=new.license_id
           and p.actor=new.actor and p.actor_session=new.actor_session and p.device=new.device
           and p.shift=new.shift and p.station=new.station and p.operation=new.operation
           and p.decision='DEFINITIVELY_NOT_EXECUTED' and p.decided_xid<>pg_current_xact_id()
       )) then raise exception 'S41_INVALID_LINEAGE'; end if;
    return new;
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
create trigger s41_sticky before delete or update of license_id on private.s41_cohort
for each row execute function private.s41_preserve();

-- Every participating leaf checks the transaction itself. No GUC, JWT or
-- RPC argument can open the witness. Never wait in reverse order at cutover.
create function private.s41_leaf() returns trigger language plpgsql security definer set search_path='' as $$
declare
  prior jsonb; incoming jsonb; tenant uuid; a private.s41_attempt; deadline timestamptz;
  sale_id text; internal_k text; reversal uuid; parent_id text;
begin
  if tg_op<>'INSERT' then prior:=to_jsonb(old); end if;
  if tg_op<>'DELETE' then incoming:=to_jsonb(new); end if;
  tenant:=coalesce(incoming->>'license_id',prior->>'license_id')::uuid;
  if tg_op='INSERT' and (tg_table_name in ('pos_sales','pos_financial_operations')
     or (tg_table_name='pos_idempotency_keys' and incoming->>'operation_type' in
       ('sales.cloud_commit','sales.cloud_commit.inventory','sales.cloud_credit'))) then
    if current_setting('transaction_isolation')<>'read committed' or
       not pg_try_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41)) then
      raise exception 'S41_UNSAFE_SNAPSHOT';
    end if;
  end if;
  -- An inactive tenant must not be affected by arbitrary historical free text.
  if not exists(select from private.s41_cohort c where c.license_id in
    ((prior->>'license_id')::uuid,(incoming->>'license_id')::uuid)) then
    if tg_op='DELETE' then return old; end if;
    return new;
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
     and position('s41:' in incoming::text)=0 then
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
  if coalesce(position('s41:' in prior::text),0)+coalesce(position('s41:' in incoming::text),0)>0 then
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
         strpos(replace(incoming::text,sale_id,''),'s41:')>0 or
         strpos(replace(coalesce(prior::text,''),sale_id,''),'s41:')>0 or
         (tg_op='UPDATE' and (incoming->'id',incoming->'license_id',incoming->'sale_id',incoming->'local_sale_id',
          incoming->'cloud_folio',incoming->'folio',incoming->'idempotency_key') is distinct from
          (prior->'id',prior->'license_id',prior->'sale_id',prior->'local_sale_id',
          prior->'cloud_folio',prior->'folio',prior->'idempotency_key')) or
         (tg_table_name in ('pos_sales','pos_sale_items','pos_sale_payments') and
          (tg_op<>'UPDATE' or coalesce(incoming->>'sale_id',incoming->>'id')<>sale_id)) then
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
    if tg_op='DELETE' or position(sale_id in replace(incoming::text,'s41:k:','s41:'))=0
       or position('s41:' in replace(replace(incoming::text,a.k,''),sale_id,''))>0 then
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
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'S41_UNSAFE_SNAPSHOT'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fin01_qa_protocol:'||p_license::text,0));
  perform pg_advisory_xact_lock(hashtextextended('s41:'||p_license::text,41));
  if not exists(select from private.s41_cohort where license_id=p_license) then
    if not p_enabled then return; end if;
    -- One enrollment scan under the exclusive fence. Never adopt an older namespace.
    if exists(select from public.pos_sales s where license_id=p_license and strpos(to_jsonb(s)::text,'s41:')>0)
      or exists(select from public.pos_financial_operations f where license_id=p_license and strpos(to_jsonb(f)::text,'s41:')>0)
      or exists(select from public.pos_idempotency_keys k where license_id=p_license and strpos(to_jsonb(k)::text,'s41:')>0)
      then raise exception 'S41_NAMESPACE_COLLISION'; end if;
  end if;
  insert into private.s41_cohort values(p_license,p_enabled)
    on conflict(license_id) do update set enabled=excluded.enabled;
end $$;

create function private.s41_command(
  p_license text,p_device text,p_security text,p_session text,
  p_command text,p_nonce uuid,p_body jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  plan uuid; scope_hash bytea; tenant uuid; ctx jsonb; dev uuid; sid uuid; actor text; station text;
  deadline timestamptz; enabled boolean; epoch bigint; shift_id text;
  a private.s41_attempt; parent private.s41_attempt; f public.pos_financial_operations;
  op text; req jsonb; sale_id text; result jsonb; fingerprint bytea;
  uncertain constant jsonb:='{"outcome":"UNRESOLVED"}';
  contract constant jsonb:='{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1","loyalty_wallet_v1"]}';
begin
  if current_setting('transaction_isolation')<>'read committed' or p_nonce is null
     or p_command is null or p_command not in ('prepare','execute','read','close') then
    raise exception 'S41_INVALID_COMMAND';
  end if;
  select id into strict tenant from public.licenses where license_key=p_license;
  perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0));
  perform pg_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41));
  select c.enabled into enabled from private.s41_cohort c where license_id=tenant;
  if not found then return uncertain; end if;
  select l.plan_id into plan from public.licenses l where l.id=tenant and l.license_key=p_license for share;
  perform 1 from public.plans where id=plan for share;
  if not found then return uncertain; end if;
  select id into strict dev from public.license_devices where license_id=tenant and device_fingerprint=p_device for share;
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  if not private.cloud_pos_sync_enabled(ctx->'features','{}') or ctx->>'plan_code'='free_trial' then return uncertain; end if;
  scope_hash:=sha256(convert_to(jsonb_build_array(ctx->'features',ctx->'actor_permissions')::text,'UTF8'));
  actor:=ctx->>'actor_key'; sid:=(ctx->>'actor_session_id')::uuid;
  if ctx->>'actor_type'='admin' then
    perform 1 from public.license_admin_users where id=(ctx->>'actor_id')::uuid for share;
    select expires_at into strict deadline from public.license_admin_sessions where id=sid for update;
  else
    perform 1 from public.license_staff_users where id=(ctx->>'actor_id')::uuid for share;
    select expires_at into strict deadline from public.license_staff_sessions where id=sid for update;
  end if;
  deadline:=least(deadline,(ctx->>'license_expires_at')::timestamptz);
  perform 1 from public.pos_cash_station_bindings where license_id=tenant and device_id=dev and status='active' for share;
  station:=private.resolve_financial_cash_station_v1(tenant,dev);
  perform 1 from public.pos_cash_stations where license_id=tenant and id=station for share;
  select generation into epoch from private.pos_fin01_qa_pilots_v2
    where license_id=tenant and protocol=2 for share;
  select * into a from private.s41_attempt where license_id=tenant and nonce=p_nonce;
  if a.id is null and p_command<>'prepare' then return uncertain; end if;
  shift_id:=coalesce(a.shift,p_body#>>'{request,cash_session_id}');
  if a.id is null or a.decision='PREPARED' then
    if not enabled or epoch is null then return uncertain; end if;
    perform 1 from public.pos_cash_sessions where license_id=tenant and id=shift_id
      and cash_station_id=station and status='open' and deleted_at is null for update;
    if not found then return uncertain; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(tenant::text||p_nonce::text,41));
  select * into a from private.s41_attempt where license_id=tenant and nonce=p_nonce for update;
  if a.id is not null then
    if (a.actor,a.device,a.actor_session,a.station,a.shift) is distinct from (actor,dev,sid,station,shift_id)
       or (a.decision='PREPARED' and (a.protocol_generation,a.plan_id,a.scope_hash) is distinct from (epoch,plan,scope_hash)) then return uncertain; end if;
    perform private.lock_financial_operation_v1(tenant,a.k);
  end if;
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id',ctx->>'actor_session_id')
     is distinct from (actor,dev::text,tenant::text,sid::text) or
     scope_hash is distinct from sha256(convert_to(jsonb_build_array(ctx->'features',ctx->'actor_permissions')::text,'UTF8')) or
     deadline is null or deadline<=clock_timestamp() then raise exception 'S41_EXPIRED'; end if;
  perform private.assert_pos_permission(ctx,'pos');
  if p_command='prepare' then
    fingerprint:=sha256(convert_to(p_body::text,'UTF8'));
    if a.id is not null and a.fingerprint is distinct from fingerprint then return uncertain; end if;
    if a.id is null then
      if p_body - array['request','operation','predecessor','confirmed'] <> '{}'::jsonb then return uncertain; end if;
      op:=p_body->>'operation'; req:=p_body->'request';
      if op is null or op not in ('sale.cashier','sale.cashier_inventory','sale.credit')
        or jsonb_typeof(req->'sale') is distinct from 'object'
        or jsonb_typeof(req->'items') is distinct from 'array'
        or jsonb_typeof(req->'payments') is distinct from 'array'
        or req - array['sale','customer_id','cash_session_id','items','payments'] <> '{}'::jsonb
        or (req->'sale') - array['customer_id','subtotal','total','payment_method','amount_paid','balance_due','change_amount','currency','metadata','tax_total','discount_total'] <> '{}'::jsonb
        or coalesce(req#>'{sale,metadata}','{}') not in ('{}'::jsonb,'{"cloudInventoryEffects":true}'::jsonb)
        or req::text ~* 's41:|restaurant|ecommerce|layaway|order_id|local_sale|sale_id|idempotency'
        or exists(select from jsonb_array_elements(req->'items') x where jsonb_typeof(x)<>'object' or
          x-array['product_id','product_name','category_id','batch_id','variant_id','quantity','unit_price',
                  'line_total','line_subtotal','discount_total','tax_total']<>'{}'::jsonb)
        or exists(select from jsonb_array_elements(req->'payments') x where jsonb_typeof(x)<>'object' or
          x-array['method','amount','received_amount','change_amount','reference']<>'{}'::jsonb)
        then return uncertain; end if;
      a.id:=gen_random_uuid(); a.root:=a.id; a.generation:=1;
      if p_body ? 'predecessor' then
        select * into parent from private.s41_attempt where id=(p_body->>'predecessor')::uuid
          and license_id=tenant and decision='DEFINITIVELY_NOT_EXECUTED' for update;
        if parent.id is null or (parent.protocol_generation,parent.plan_id,parent.scope_hash) is distinct from (epoch,plan,scope_hash) or (parent.actor,parent.device,parent.station,parent.actor_session,parent.shift,parent.operation)
          is distinct from (actor,dev,station,sid,shift_id,op) or p_body->'confirmed' is distinct from 'true'::jsonb
          or exists(select from private.s41_attempt where predecessor=parent.id) then return uncertain; end if;
        a.root:=parent.root; a.generation:=parent.generation+1;
      end if;
      sale_id:='s41:'||a.id::text;
      req:=jsonb_set(req,'{sale,id}',to_jsonb(sale_id));
      req:=jsonb_set(req,'{items}',coalesce((select jsonb_agg(x||jsonb_build_object('id',sale_id||'-i'||n) order by n)
        from jsonb_array_elements(req->'items') with ordinality t(x,n)),'[]'));
      req:=jsonb_set(req,'{payments}',coalesce((select jsonb_agg(x||jsonb_build_object('id',sale_id||'-p'||n) order by n)
        from jsonb_array_elements(req->'payments') with ordinality t(x,n)),'[]'));
      if op='sale.credit' then perform private.assert_pos_permission(ctx,'customers'); end if;
      insert into private.s41_attempt(id,license_id,root,generation,predecessor,nonce,actor,device,actor_session,
        station,shift,protocol_generation,plan_id,scope_hash,operation,k,h,fingerprint,request)
      values(a.id,tenant,a.root,a.generation,parent.id,p_nonce,actor,dev,sid,station,shift_id,epoch,plan,scope_hash,op,'s41:k:'||a.id,
        private.financial_operation_hash(op,private.canonical_financial_request_v1(op,req),actor,shift_id,station),
        fingerprint,req) returning * into a;
    end if;
  elsif p_command<>'read' and p_body is distinct from jsonb_build_object('attempt',a.id,'k',a.k,'h',a.h,'confirmed',true) then
    return uncertain;
  end if;
  if a.decision='PREPARED' and p_command in ('execute','close') then
    if a.prepared_xid=pg_current_xact_id() then raise exception 'S41_PREPARATION_NOT_DURABLE'; end if;
    if exists(select from public.pos_financial_operations where license_id=tenant and idempotency_key=a.k)
      or exists(select from public.pos_sales where license_id=tenant and (id='s41:'||a.id or local_sale_id='s41:'||a.id))
      or exists(select from public.pos_idempotency_keys where license_id=tenant and idempotency_key=a.k)
      then return uncertain; end if;
    if a.operation='sale.credit' then perform private.assert_pos_permission(ctx,'customers'); end if;
    if p_command='execute' then
      insert into private.s41_witness(attempt,deadline) values(a.id,deadline);
      result:=public.pos_execute_financial_operation_v2(p_license,p_device,p_security,p_session,a.k,a.h,a.operation,a.request,contract)->'payload';
      delete from private.s41_witness where xid=pg_current_xact_id();
      select * into strict f from public.pos_financial_operations where license_id=tenant and idempotency_key=a.k
        and request_hash=a.h and status='completed';
      if result->>'success' is distinct from 'true' or f.response_payload is distinct from result or
         result#>>'{sale,id}' is distinct from 's41:'||a.id then raise exception 'S41_RECEIPT_CONFLICT'; end if;
    end if;
    update private.s41_attempt set decision=case when p_command='execute' then 'EXECUTED' else 'DEFINITIVELY_NOT_EXECUTED' end,
      decided_at=clock_timestamp(),decided_xid=pg_current_xact_id(),receipt=f.id where id=a.id and decision='PREPARED' returning * into strict a;
  end if;
  if a.decision='EXECUTED' then
    select response_payload into strict result from public.pos_financial_operations where id=a.receipt
      and license_id=tenant and idempotency_key=a.k and request_hash=a.h and status='completed';
  end if;
  if deadline<=clock_timestamp() then raise exception 'S41_EXPIRED'; end if;
  return jsonb_strip_nulls(jsonb_build_object('attempt',a.id,'root',a.root,'generation',a.generation,
    'k',a.k,'h',a.h,'outcome',case when a.decision='PREPARED' then 'UNRESOLVED' else a.decision end,
    'prepared',a.decision='PREPARED')) || case when result is null then '{}'::jsonb else jsonb_build_object('receipt',result) end;
end $$;
revoke all on function private.s41_preserve(),private.s41_leaf(),private.s41_switch(uuid,boolean),
 private.s41_command(text,text,text,text,text,uuid,jsonb) from public,anon,authenticated,service_role;

-- Reuse installed functions verbatim except for the first executable statement.
-- No trust in a caller-supplied protocol admission or legacy payload.
create function private.s41_admit(p_license text,p_tenant uuid,p_kind text,p_k text,p_h text,p_sale text)
returns void language plpgsql security definer set search_path='' as $$
declare
  tenant uuid:=p_tenant; a private.s41_attempt; internal_k text;
begin
  if tenant is null then
    select id into tenant from public.licenses where license_key=p_license;
  end if;
  if tenant is null then return; end if;
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'S41_UNSAFE_SNAPSHOT'; end if;
  -- Nonblocking shared fence: a pending cutover must never wait on our Caja row.
  if not pg_try_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0))
     or not pg_try_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41)) then
    raise exception 'S41_CUTOVER';
  end if;
  if not exists(select from private.s41_cohort where license_id=tenant) then return; end if;
  if exists(select from private.pos_ecom_cloud_dispatch_context_v1 d
      where d.transaction_id=pg_current_xact_id() and d.license_id=tenant and d.operation_type=p_kind
        and d.financial_key=p_k and d.request_hash=p_h and p_sale='ecom-'||d.order_id) then return; end if;
  if p_kind in ('sale.cashier','sale.cashier_inventory','sale.credit') and
    exists(select from public.pos_restaurant_orders where license_id=tenant and local_order_id=p_sale
      and deleted_at is null and checkout_closed_at is null) then return; end if;
  if p_kind='legacy' and exists(select from private.s41_settlement d where d.xid=pg_current_xact_id()
      and d.license_id=tenant and d.sale_ref=p_sale and p_k in (d.internal_k,d.internal_k||':cashier_core')) then return; end if;
  if p_kind='shadow' then
    if exists(select from public.pos_idempotency_keys k
      join public.pos_sales s on s.license_id=k.license_id and s.id=k.entity_id
      where k.license_id=tenant and k.idempotency_key=p_k and k.entity_id=p_sale
        and k.operation_type='upsert_sale_shadow' and k.status='completed'
        and s.source_mode='shadow' and s.effects_status='local_applied') then return; end if;
    raise exception 'S41_PROVENANCE_REQUIRED';
  end if;
  if p_kind='complete' then
    if left(p_k,4)<>'s41:' or exists(select from private.s41_witness w
      join public.pos_financial_operations f on f.id=w.reversal
      where w.xid=pg_current_xact_id() and f.license_id=tenant and f.idempotency_key=p_k) then return; end if;
  end if;
  if p_kind not in ('complete','legacy','sale.cashier','sale.cashier_inventory','sale.credit') then return; end if;
  if p_kind in ('sale.cashier','sale.cashier_inventory','sale.credit') and exists(
    select from public.pos_financial_operations where license_id=tenant and idempotency_key=p_k
    and request_hash=p_h and status='completed' and operation_type=p_kind
  ) then return; end if; -- FIN01 still authenticates and validates the canonical replay.
  select t.* into a from private.s41_attempt t join private.s41_witness w on w.attempt=t.id
    where w.xid=pg_current_xact_id() and t.license_id=tenant and t.decision='PREPARED'
      and w.deadline>clock_timestamp();
  if a.id is null then raise exception 'S41_PROVENANCE_REQUIRED'; end if;
  if p_kind='legacy' then
    select legacy_idempotency_key into internal_k from public.pos_financial_operations
      where license_id=tenant and idempotency_key=a.k and request_hash=a.h and status='processing';
    if internal_k is null or p_sale is distinct from 's41:'||a.id
      or (p_k is distinct from internal_k and p_k is distinct from internal_k||':cashier_core') then
      raise exception 'S41_INTERNAL_KEY_CONFLICT';
    end if;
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
  if exists(select from private.s41_cohort) or exists(select from private.s41_attempt)
     or exists(select from private.s41_settlement) or exists(select from private.s41_witness) or exists(
       select from pg_catalog.pg_proc p cross join (values('anon'),('authenticated'),('service_role')) a(role_name)
       where pronamespace='private'::regnamespace and left(proname,4)='s41_'
         and (proowner<>'postgres'::regrole or has_function_privilege(role_name,p.oid,'EXECUTE'))
     ) then raise exception 'S41_INSTALLATION_UNSAFE'; end if;
end $post$;
