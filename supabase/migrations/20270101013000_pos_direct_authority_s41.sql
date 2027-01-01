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
  operation text not null check (operation in ('sale.cashier','sale.cashier_inventory','sale.credit')),
  k text unique not null check (k = 's41:k:' || id::text),
  h text not null, fingerprint bytea not null, request jsonb not null,
  decision text not null default 'PREPARED',
  created_at timestamptz not null default clock_timestamp(),
  decided_at timestamptz, receipt uuid unique references public.pos_financial_operations(id) on delete restrict,
  unique (license_id,nonce), unique(root,generation),
  check ((generation=1 and predecessor is null and root=id) or
         (generation>1 and predecessor is not null and root<>id)),
  check ((decision='PREPARED' and decided_at is null and receipt is null) or
         (decision='EXECUTED' and decided_at is not null and receipt is not null) or
         (decision='DEFINITIVELY_NOT_EXECUTED' and decided_at is not null and receipt is null))
);
create table private.s41_witness (
  xid xid8 primary key default pg_current_xact_id(),
  attempt uuid unique not null references private.s41_attempt,
  deadline timestamptz not null
);
revoke all on private.s41_attempt,private.s41_witness,private.s41_cohort from public,anon,authenticated,service_role;

create function private.s41_preserve() returns trigger language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' and tg_table_name='s41_attempt' then
    if old.decision='PREPARED' and new.decision<>'PREPARED'
       and to_jsonb(old)-array['decision','decided_at','receipt'] =
           to_jsonb(new)-array['decision','decided_at','receipt'] then return new; end if;
  end if;
  raise exception 'S41_IMMUTABLE';
end $$;
create trigger s41_terminal before update or delete on private.s41_attempt
for each row execute function private.s41_preserve();
create trigger s41_sticky before delete or update of license_id on private.s41_cohort
for each row execute function private.s41_preserve();

-- Every participating leaf checks the transaction itself. No GUC, JWT or
-- RPC argument can open the witness. Never wait in reverse order at cutover.
create function private.s41_leaf() returns trigger language plpgsql security definer set search_path='' as $$
declare
  prior jsonb; incoming jsonb; tenant uuid; a private.s41_attempt; deadline timestamptz;
  sale_id text; internal_k text;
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
    if exists(select from private.s41_cohort where license_id=tenant) and
       (tg_table_name in ('pos_sales','pos_idempotency_keys') or incoming->>'operation_type' in ('sale.cashier','sale.cashier_inventory','sale.credit'))
       and position('s41:' in incoming::text)=0 then raise exception 'S41_PROVENANCE_REQUIRED'; end if;
  end if;
  -- An inactive tenant must not be affected by arbitrary historical free text.
  if not exists(select from private.s41_cohort c where c.license_id in
    ((prior->>'license_id')::uuid,(incoming->>'license_id')::uuid)) then
    if tg_op='DELETE' then return old; end if;
    return new;
  end if;
  if coalesce(position('s41:' in prior::text),0)+coalesce(position('s41:' in incoming::text),0)>0 then
    select t.* into a from private.s41_witness w
      join private.s41_attempt t on t.id=w.attempt
      where w.xid=pg_current_xact_id() and t.license_id=tenant and t.decision='PREPARED';
    select w.deadline into deadline from private.s41_witness w where xid=pg_current_xact_id();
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
  end loop;
end $install$;
-- Only for an isolated, drained cohort. No discovery grant or public switch.
create function private.s41_switch(p_license uuid,p_enabled boolean)
returns void language plpgsql security definer set search_path='' as $$
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'S41_UNSAFE_SNAPSHOT'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fin01_qa_protocol:'||p_license::text,0));
  perform pg_advisory_xact_lock(hashtextextended('s41:'||p_license::text,41));
  insert into private.s41_cohort values(p_license,p_enabled)
    on conflict(license_id) do update set enabled=excluded.enabled;
end $$;

create function private.s41_command(
  p_license text,p_device text,p_security text,p_session text,
  p_command text,p_nonce uuid,p_body jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  tenant uuid; ctx jsonb; dev uuid; sid uuid; actor text; station text;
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
  perform 1 from public.licenses where id=tenant and license_key=p_license for share;
  if not found then return uncertain; end if;
  select id into strict dev from public.license_devices where license_id=tenant and device_fingerprint=p_device for share;
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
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
       or (a.decision='PREPARED' and a.protocol_generation is distinct from epoch) then return uncertain; end if;
    perform private.lock_financial_operation_v1(tenant,a.k);
  end if;
  ctx:=private.validate_pos_sync_context(p_license,p_device,p_security,p_session);
  if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id',ctx->>'actor_session_id')
     is distinct from (actor,dev::text,tenant::text,sid::text) or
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
        or exists(select from jsonb_array_elements((req->'items')||(req->'payments')) x where x ? 'id')
        then return uncertain; end if;
      a.id:=gen_random_uuid(); a.root:=a.id; a.generation:=1;
      if p_body ? 'predecessor' then
        select * into parent from private.s41_attempt where id=(p_body->>'predecessor')::uuid
          and license_id=tenant and decision='DEFINITIVELY_NOT_EXECUTED' for update;
        if parent.id is null or parent.protocol_generation is distinct from epoch or (parent.actor,parent.device,parent.station,parent.actor_session,parent.shift,parent.operation)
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
        station,shift,protocol_generation,operation,k,h,fingerprint,request)
      values(a.id,tenant,a.root,a.generation,parent.id,p_nonce,actor,dev,sid,station,shift_id,epoch,op,'s41:k:'||a.id,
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
      decided_at=clock_timestamp(),receipt=f.id where id=a.id and decision='PREPARED' returning * into strict a;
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
  if p_kind='shadow' then raise exception 'S41_PROVENANCE_REQUIRED'; end if;
  if p_kind='complete' and left(p_k,4)<>'s41:' then return; end if;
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
  r record; source text; guard text;
begin
  for r in select p.oid,p.prosrc,p.prosecdef,p.proowner,p.proname,v.args
    from (values
      ('public.pos_upsert_sale_shadow_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text)','p_license_key,null,''shadow'',null,null,null'),
      ('public.pos_create_cloud_sale_cashier_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_upsert_sale_shadow(text, text, text, text, jsonb, jsonb, jsonb, text)','p_license_key,null,''shadow'',null,null,null'),
      ('public.pos_create_cloud_sale_cashier(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.reserve_financial_operation_v1(uuid, text, text, text, jsonb, text, uuid, text, text)','null,p_license_id,p_operation_type,p_idempotency_key,p_request_hash,p_canonical_request#>>''{sale,id}'''),
      ('private.complete_financial_operation_v1(uuid, text, jsonb)','null,p_license_id,''complete'',p_idempotency_key,null,null'),
      ('public.pos_execute_financial_operation_v1(text, text, text, text, text, text, text, jsonb)','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('private.r2b_authorize_sale_financial_request_v1(text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_cashier_inventory_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('public.pos_create_cloud_sale_credit_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.pos_fin01_create_credit_rate_limited_v2(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'''),
      ('private.pos_execute_financial_operation_core_v2(text, text, text, text, text, text, text, jsonb)','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('public.pos_execute_financial_operation_v2(text, text, text, text, text, text, text, jsonb, jsonb)','p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'''),
      ('public.pos_replicate_local_sale_v2(text, text, text, text, jsonb, jsonb)','p_license_key,null,''shadow'',null,null,null')
    ) v(signature,args)
    left join pg_catalog.pg_proc p on p.oid=to_regprocedure(v.signature)
  loop
    if r.oid is null or not r.prosecdef or r.proowner<>'postgres'::regrole
       or strpos(r.prosrc,'private.s41_admit(')>0 then raise exception 'S41_ENTRY_DRIFT'; end if;
    guard:=' perform private.s41_admit('||r.args||');';
    source:=regexp_replace(r.prosrc,'(?in)^([[:blank:]]*begin)\y',E'\\1'||guard);
    if source=r.prosrc or replace(source,guard,'')<>r.prosrc then raise exception 'S41_BODY_DRIFT %',r.proname; end if;
    execute replace(pg_get_functiondef(r.oid),r.prosrc,source);
    if (select prosrc from pg_proc where oid=r.oid) is distinct from source then raise exception 'S41_PATCH_FAILED'; end if;
  end loop;
end $patch$;

-- No enrollment, public RPC or capability announcement at install time.
do $post$
begin
  if exists(select from private.s41_cohort) or exists(select from private.s41_attempt)
     or exists(select from private.s41_witness) or exists(
       select from pg_catalog.pg_proc p cross join (values('anon'),('authenticated'),('service_role')) a(role_name)
       where pronamespace='private'::regnamespace and left(proname,4)='s41_'
         and (proowner<>'postgres'::regrole or has_function_privilege(role_name,p.oid,'EXECUTE'))
     ) then raise exception 'S41_INSTALLATION_UNSAFE'; end if;
end $post$;
