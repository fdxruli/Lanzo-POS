-- S4.2-A. No enrolment or provisioning here. Only trusted operators can
-- attest a profile and review a fixed catalogue of ordinary retail SKUs.
do $guard$
begin
  lock table private.s41_cohort in share mode;
  if exists(select from public.licenses l full join private.s41_cohort c on c.license_id=l.id
      where l.id is null or c.license_id is null or c.enrolled or c.enabled)
     or exists(select from private.s41_attempt)
     or exists(select from private.s41_witness) or exists(select from private.s41_settlement)
     then raise exception 'S42_DARK_INSTALL_REQUIRED'; end if;
end $guard$;

create table private.s42_business (
  license_id uuid primary key references private.s41_cohort(license_id),
  profile_id uuid unique not null,
  profile_digest bytea not null check (octet_length(profile_digest)=32),
  review_id uuid unique not null,
  reviewed_at timestamptz not null default clock_timestamp(),
  valid_until timestamptz not null,
  suspended boolean not null default true,
  approved_products jsonb not null check (jsonb_typeof(approved_products)='object')
);
create table private.s42_origin (
  attempt uuid primary key references private.s41_attempt(id),
  review_id uuid not null,
  profile_id uuid not null
);
alter table private.s42_business enable row level security;
alter table private.s42_origin enable row level security;
revoke all on private.s42_business,private.s42_origin from public,anon,authenticated,service_role;

create function private.s42_sku_digest(p public.pos_products) returns text
language sql stable set search_path='' as $$
  select encode(sha256(convert_to(((to_jsonb(p)#-'{metadata,lastInventorySaleId}'#-'{metadata,lastInventoryMovementAt}'#-'{metadata,lastInventoryCancellationId}'#-'{metadata,lastInventoryReturnAt}'#-'{metadata,source}'#-'{metadata,projection_recalculated_at}')-array['stock','committed_stock','updated_at',
    'created_at','server_version','low_stock_alert_status','active_stock_status','last_idempotency_key',
    'updated_by_device_id','updated_by_staff_user_id'])::text,'UTF8')),'hex')
$$;

-- Stock is admissible only when its current batch balance is the sum of
-- movements written by the authenticated receipt, sale, or full-cancellation
-- paths. The product/batch projection and a surviving receipt marker alone
-- cannot authorize stock edited later through the catalogue RPC.
create function private.s42_batch_stock_evidence(
  p_license_id uuid,p_product_id text,p_batch_id text,p_stock numeric,p_batch_cost numeric
) returns boolean language sql stable set search_path='' as $$
  select coalesce(
    count(*)>0
    and count(*) filter(where m.movement_type='manual_in' and m.source='inventory_entry')>0
    and sum(m.new_batch_stock-m.previous_batch_stock) is not distinct from p_stock
    and bool_and((
      -- Every acquisition must support the same positive cost. A later
      -- fallback receipt cannot overwrite contrary history. Check both
      -- directions too, including the original cost returned on cancellation.
      m.unit_cost>0 and m.unit_cost<'Infinity'::numeric and m.unit_cost=p_batch_cost
      and m.total_cost>0 and m.total_cost<'Infinity'::numeric
      and m.total_cost=m.quantity*m.unit_cost
      and m.quantity>0 and m.previous_batch_stock is not null and m.new_batch_stock is not null
      and m.previous_batch_stock>=0 and m.new_batch_stock>=0
      and abs(m.new_batch_stock-m.previous_batch_stock)=m.quantity
      and case
        when m.movement_type='manual_in' and m.source='inventory_entry' then
          m.new_batch_stock>m.previous_batch_stock and m.sale_id is null and m.sale_item_id is null
        when m.movement_type='sale_out' and m.source='sale' then
          m.previous_batch_stock>m.new_batch_stock and m.sale_id is not null and m.sale_item_id is not null
          and exists(
            select from public.pos_sales s join public.pos_sale_items i
              on i.license_id=s.license_id and i.sale_id=s.id
            where s.license_id=m.license_id and s.id=m.sale_id
              and s.inventory_effect_status='applied'
              and i.id=m.sale_item_id and i.product_id=m.product_id
              and i.inventory_effect_status='applied'
              and (i.inventory_movement_id=m.id
                or coalesce(i.metadata->'inventoryMovementIds','[]'::jsonb) @> jsonb_build_array(m.id))
          )
        when m.movement_type='return_in' and m.source='sale_cancellation' then
          m.new_batch_stock>m.previous_batch_stock and m.sale_id is not null and m.sale_item_id is not null
          and m.metadata->>'reversal'='true'
          and m.metadata->>'phase'='fase6e_cloud_sale_cancellations'
          and exists(
            select from public.pos_inventory_movements o
              join public.pos_sale_items i on i.license_id=o.license_id
                and i.sale_id=o.sale_id and i.id=o.sale_item_id
              join public.pos_sale_cancellations c on c.license_id=o.license_id
                and c.sale_id=o.sale_id and c.id=m.metadata->>'sale_cancellation_id'
            where o.license_id=m.license_id and o.product_id=m.product_id and o.batch_id=m.batch_id
              and o.id=m.metadata->>'reversal_of' and o.sale_id=m.sale_id
              and o.sale_item_id=m.sale_item_id and o.movement_type='sale_out' and o.source='sale'
              and o.quantity=m.quantity and i.product_id=o.product_id
              and i.inventory_effect_status='applied'
              and (i.inventory_movement_id=o.id
                or coalesce(i.metadata->'inventoryMovementIds','[]'::jsonb) @> jsonb_build_array(o.id))
              and i.inventory_reversal_status='applied'
              and coalesce(i.metadata->'inventoryReversalMovementIds','[]'::jsonb) @> jsonb_build_array(m.id)
              and i.metadata->>'saleCancellationId'=c.id
              and c.status='completed' and c.inventory_reversal_status='applied'
              and c.inventory_reversal_quantity=(select coalesce(sum(r.quantity),0)
                from public.pos_inventory_movements r where r.license_id=c.license_id
                  and r.sale_id=c.sale_id and r.source='sale_cancellation' and r.movement_type='return_in'
                  and r.metadata->>'sale_cancellation_id'=c.id)
              and (select count(*) from public.pos_inventory_movements r
                where r.license_id=o.license_id and r.movement_type='return_in'
                  and r.source='sale_cancellation' and r.metadata->>'reversal_of'=o.id)=1
          )
        else false
      end) is true
    ),false)
  from public.pos_inventory_movements m
  where m.license_id=p_license_id and m.product_id=p_product_id and m.batch_id=p_batch_id
$$;

-- Validate by reconstructing the ONLY accepted input from locked catalogue
-- rows. Equality also rejects extra fields, client aliases and JSON nulls.
create function private.s42_cash(tenant uuid, approved jsonb, req jsonb)
returns boolean language plpgsql set search_path='' as $$
declare
  item jsonb; product public.pos_products; qty numeric; line numeric;
  total numeric:=0; tender numeric; seen text[]:='{}';
begin
  if jsonb_typeof(req->'items') is distinct from 'array'
     or jsonb_array_length(req->'items') not between 1 and 100
     or jsonb_typeof(req->'cash_session_id') is distinct from 'string'
     or length(req->>'cash_session_id') not between 1 and 160 then return false; end if;
  for item in select value from jsonb_array_elements(req->'items') order by value->>'product_id' loop
    -- Cancellation may already own the product and need our shift.
    select * into product from public.pos_products p
      where p.license_id=tenant and p.id=item->>'product_id' for update nowait;
    if not found then return false; end if;
    -- Archive and cancellation can already hold a batch and need this product.
    -- Never queue behind them while holding the product. The RPC exception
    -- boundary rolls back all locks and writes on lock_not_available.
    perform 1 from public.pos_product_batches b
      where b.license_id=tenant and b.product_id=product.id order by b.id for update nowait;
    if product.id=any(seen) or product.deleted_at is not null
       or product.track_stock is not true or product.is_active is not true
       or product.product_type is distinct from 'sellable' or product.sale_type is distinct from 'unit'
       or product.requires_prescription is not null or product.prescription_type is not null
       or product.expiration_mode is distinct from 'NONE'
       or product.batch_management is distinct from '{"enabled":true,"selectionStrategy":"fifo"}'::jsonb
       or product.conversion_factor is distinct from '{"enabled":false,"purchaseUnit":"","factor":""}'::jsonb
       or product.bulk_data is distinct from '{"sale":{"unit":"pza"}}'::jsonb
       or product.recipe is not null and product.recipe<>'[]'::jsonb
       or product.modifiers is not null and product.modifiers<>'[]'::jsonb
       or product.wholesale_tiers is not null and product.wholesale_tiers<>'[]'::jsonb
       or product.metadata ? 'pharmacy'
       or lower(btrim(coalesce(product.metadata->>'rubro_context',product.metadata->>'rubroContext',''))) in ('farmacia','pharmacy')
       or private.pharmacy_stage2_protected_product(tenant,product.id)
       or product.active_substance is not null or product.laboratory is not null or product.laboratory_id is not null
       or not exists(select from public.pos_product_batches b where b.license_id=tenant and b.product_id=product.id)
       or exists(select from public.pos_product_batches b where b.license_id=tenant and b.product_id=product.id
         and (b.deleted_at is not null or b.is_active is not true or b.status is distinct from 'active'
           or b.track_stock is not true or b.expiry_date is not null or b.alert_target_date is not null
           or b.alert_type is not null or b.manufacturer_batch_id is not null
           or b.attributes is not null and b.attributes<>'{}'::jsonb
           or b.committed_stock is distinct from 0
           or b.metadata->>'source' is distinct from 'inventory_entry'
           or private.s42_batch_stock_evidence(tenant,product.id,b.id,b.stock,b.cost) is not true))
       or product.stock is distinct from (select coalesce(sum(b.stock),0) from public.pos_product_batches b
         where b.license_id=tenant and b.product_id=product.id and b.deleted_at is null)
       or product.committed_stock is distinct from (select coalesce(sum(b.committed_stock),0)
         from public.pos_product_batches b where b.license_id=tenant and b.product_id=product.id and b.deleted_at is null)
       or product.price<=0 or product.price<>round(product.price,2)
       or (approved->>product.id) is distinct from private.s42_sku_digest(product)
       then return false; end if;
    seen:=array_append(seen,product.id);
    qty:=(item->>'quantity')::numeric;
    if qty is null or qty<>trunc(qty) or qty not between 1 and 9999 then return false; end if;
    line:=qty*product.price;
    if item is distinct from jsonb_build_object('product_id',product.id,'product_name',product.name,
       'quantity',qty,'unit_price',product.price,'line_total',line,'line_subtotal',line)
       then return false; end if;
    total:=total+line;
  end loop;
  tender:=(req#>>'{payments,0,received_amount}')::numeric;
  if tender is null or tender<total or tender>99999999.99 or tender<>round(tender,2) then return false; end if;
  return req=jsonb_build_object('cash_session_id',req->>'cash_session_id','items',req->'items',
    'sale',jsonb_build_object('subtotal',total,'total',total,'amount_paid',total,'balance_due',0,
      'change_amount',tender-total,'payment_method','cash','currency','MXN',
      'metadata',jsonb_build_object('cloudInventoryEffects',true)),
    'payments',jsonb_build_array(jsonb_build_object('method','cash','amount',total,
      'received_amount',tender,'change_amount',tender-total)));
end $$;

revoke all on function private.s42_cash(uuid,jsonb,jsonb),private.s42_sku_digest(public.pos_products),
  private.s42_batch_stock_evidence(uuid,text,text,numeric,numeric)
  from public,anon,authenticated,service_role;

create function private.s42_identity(a private.s41_attempt) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('order_id',a.order_id,'nonce',a.nonce,'attempt',a.id,'root',a.root,
    'generation',a.generation,'predecessor',a.predecessor,'k',a.k,'h',a.h,'alias','s41:'||a.id)
$$;
revoke all on function private.s42_identity(private.s41_attempt) from public,anon,authenticated,service_role;

create function public.pos_direct_v1(p_license_key text,p_device_fingerprint text,p_security_token text,
  p_staff_session_token text,p_version integer,p_action text,p_body jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  unavailable constant jsonb:='{"mode":"UNAVAILABLE","outcome":"UNRESOLVED"}';
  mode text; ctx jsonb; tenant uuid; dev uuid; v_actor text; station text; shift_id text;
  cohort private.s41_cohort; review private.s42_business; profile public.business_profiles;
  current_attempt private.s41_attempt; parent private.s41_attempt;
  command text; v_nonce uuid; req jsonb; payload jsonb; answer jsonb; page jsonb;
  cursor_id uuid; tx_identity jsonb; eligible boolean;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_action is null or p_action not in ('capability','prepare','read','execute','close','prepare_successor','pending','discover')
    or jsonb_typeof(p_body) is distinct from 'object' or octet_length(p_body::text)>65536
    or nullif(btrim(p_staff_session_token),'') is null then return unavailable; end if;
  select id into tenant from public.licenses where license_key=p_license_key;
  if tenant is null then return unavailable; end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0));
  perform pg_advisory_xact_lock_shared(hashtextextended('s41:'||tenant::text,41));
  select * into strict cohort from private.s41_cohort where license_id=tenant for share;
  perform 1 from public.licenses l join public.plans p on p.id=l.plan_id
    where l.id=tenant and l.license_key=p_license_key for share;
  if not found then return unavailable; end if;
  select id into strict dev from public.license_devices where license_id=tenant
    and device_fingerprint=p_device_fingerprint for share;
  ctx:=private.validate_pos_sync_context(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token);
  v_actor:=ctx->>'actor_key';
  if v_actor is null or ctx->>'actor_session_id' is null or ctx->>'actor_type' not in ('admin','staff')
     or ctx->>'device_id' is distinct from dev::text or ctx->>'license_id' is distinct from tenant::text
     then return unavailable; end if;
  perform private.assert_pos_permission(ctx,'pos');
  if p_version is distinct from 1 then return '{"mode":"UPDATE_REQUIRED"}'; end if;
  if p_action='capability' and p_body<>'{}'::jsonb then return unavailable; end if;
  if not cohort.enrolled then
    if p_action='capability' then return '{"version":1,"mode":"NOT_ENROLLED"}'; end if;
    return unavailable;
  end if;

  if ctx->>'actor_type'='admin' then
    perform 1 from public.license_admin_users where id=(ctx->>'actor_id')::uuid for share;
  else
    perform 1 from public.license_staff_users where id=(ctx->>'actor_id')::uuid for share;
  end if;
  if not found then return unavailable; end if;
  select * into strict review from private.s42_business where license_id=tenant for share;
  select * into strict profile from public.business_profiles where license_id=tenant for share;
  if profile.id is distinct from review.profile_id or review.profile_digest is distinct from
     sha256(convert_to(jsonb_build_array(profile.id,profile.license_id,profile.business_name,
       profile.business_type,profile.user_id)::text,'UTF8')) then return unavailable; end if;

  -- Recovery must not depend on the old shift or a live issuance pilot.
  eligible:=cohort.enabled and not review.suspended and review.reviewed_at<=clock_timestamp()
    and review.valid_until>clock_timestamp() and review.approved_products<>'{}'::jsonb
    and ctx->>'plan_code'<>'free_trial' and private.cloud_pos_sync_enabled(ctx->'features','{}');
  if eligible and p_action in ('capability','prepare','prepare_successor','execute') then
    perform 1 from private.pos_fin01_qa_pilots_v2 where license_id=tenant and protocol=2 for share;
    eligible:=found;
    if eligible then
      perform 1 from public.pos_cash_station_bindings where license_id=tenant and device_id=dev and status='active' for share;
      eligible:=found;
    end if;
    if eligible then
      station:=private.resolve_financial_cash_station_v1(tenant,dev);
      perform 1 from public.pos_cash_stations where license_id=tenant and id=station for share;
      if not found then return unavailable; end if;
      select case when count(*)=1 then min(q.id) end into shift_id from (
        select s.id from public.pos_cash_sessions s where s.license_id=tenant
        and s.cash_station_id=station and s.status='open' and s.deleted_at is null
        order by s.id limit 2 for update
      ) q;
      eligible:=shift_id is not null;
    end if;
  end if;
  ctx:=private.validate_pos_sync_context(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token);
  perform private.assert_pos_permission(ctx,'pos');
  if (ctx->>'actor_key',ctx->>'device_id',ctx->>'license_id') is distinct from
     (v_actor,dev::text,tenant::text) then return unavailable; end if;
  mode:=case when eligible and review.valid_until>clock_timestamp() then 'ENABLED' else 'RECOVERY_ONLY' end;
  if p_action='capability' then
    return jsonb_build_object('mode',mode,'version',1,'cash_inventory_only',true);
  end if;
  if p_action in ('pending','discover') then
    if p_body ? 'after' then
      cursor_id:=(p_body->>'after')::uuid;
      if cursor_id is null or p_body<>jsonb_build_object('after',cursor_id) then return unavailable; end if;
    elsif p_body<>'{}'::jsonb then return unavailable; end if;
    select coalesce(jsonb_agg(x.identity order by x.id),'[]') into page from (
      select a.id,private.s42_identity(a) as identity from private.s41_attempt a
        join private.s42_origin o on o.attempt=a.id and o.profile_id=profile.id
        where a.license_id=tenant and a.actor=v_actor and a.device=dev and (p_action='discover' or a.decision='PREPARED')
          and (cursor_id is null or a.id>cursor_id) order by a.id limit 20
    ) x;
    return jsonb_build_object(case when p_action='discover' then 'attempts' else 'pending' end,page,'after',case when jsonb_array_length(page)=20
      then page#>>'{19,attempt}' end);
  end if;
  if p_action not in ('read','close') and mode<>'ENABLED' then return unavailable; end if;
  command:=p_action;
  if p_action in ('prepare','prepare_successor') then
    v_nonce:=(p_body->>'nonce')::uuid;
    req:=p_body->'request';
    if v_nonce is null or p_body->>'order_id' is null or (p_body->>'order_id')::uuid::text<>p_body->>'order_id'
       or req->>'cash_session_id' is distinct from shift_id
       or private.s42_cash(tenant,review.approved_products,req) is not true then return unavailable; end if;
    payload:=jsonb_build_object('order_id',p_body->>'order_id','operation','sale.cashier_inventory','request',req);
    if p_action='prepare_successor' then
      select a.* into strict parent from private.s41_attempt a join private.s42_origin o on o.attempt=a.id
        where a.id=(p_body#>>'{previous,attempt}')::uuid and a.license_id=tenant and a.actor=v_actor
        and a.device=dev and o.profile_id=profile.id and a.decision='DEFINITIVELY_NOT_EXECUTED';
      -- The first pilot may change shift, never the goods or amounts.
      if (parent.request#-'{sale,id}'#-'{payments,0,id}')-array['cash_session_id','items']
           is distinct from req-array['cash_session_id','items']
         or (select jsonb_agg(x-'id' order by n) from jsonb_array_elements(parent.request->'items')
             with ordinality t(x,n)) is distinct from req->'items'
         or p_body is distinct from jsonb_build_object('nonce',v_nonce,'order_id',parent.order_id,
         'request',req,'previous',private.s42_identity(parent),'confirm','prepare_successor')
         then return unavailable; end if;
      payload:=payload||jsonb_build_object('predecessor',parent.id,'generation',parent.generation+1,'confirmed',true);
      command:='prepare';
    elsif p_body is distinct from jsonb_build_object('nonce',v_nonce,'order_id',p_body->>'order_id','request',req)
      then return unavailable; end if;
  else
    if p_action='read' and p_body ? 'nonce' then
      v_nonce:=(p_body->>'nonce')::uuid;
      if v_nonce is null or p_body<>jsonb_build_object('nonce',v_nonce) then return unavailable; end if;
    else
      v_nonce:=(p_body#>>'{identity,nonce}')::uuid;
    end if;
    select a.* into strict current_attempt from private.s41_attempt a join private.s42_origin o on o.attempt=a.id
      where a.license_id=tenant and a.actor=v_actor and a.device=dev and a.nonce=v_nonce and o.profile_id=profile.id
      and (p_action<>'execute' or o.review_id=review.review_id);
    tx_identity:=private.s42_identity(current_attempt);
    payload:=tx_identity-array['alias','predecessor'];
    if p_action='read' then
      if not (p_body ? 'nonce') and p_body<>jsonb_build_object('identity',tx_identity) then return unavailable; end if;
    else
      if p_body is distinct from jsonb_build_object('identity',tx_identity,'confirm',p_action) then return unavailable; end if;
      payload:=payload||'{"confirmed":true}'::jsonb;
    end if;
    if p_action='execute' then
      if current_attempt.shift is distinct from shift_id or current_attempt.station is distinct from station
        or current_attempt.actor_session::text is distinct from ctx->>'actor_session_id' then return unavailable; end if;
      req:=current_attempt.request#-'{sale,id}';
      req:=jsonb_set(req,'{items}',(select jsonb_agg(x-'id' order by n)
        from jsonb_array_elements(req->'items') with ordinality t(x,n)))#-'{payments,0,id}';
      if private.s42_cash(tenant,review.approved_products,req) is not true then return unavailable; end if;
    end if;
  end if;

  answer:=private.s41_command(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    command,v_nonce,payload);
  if answer->>'attempt' is null then return unavailable; end if;
  select * into strict current_attempt from private.s41_attempt a where a.id=(answer->>'attempt')::uuid
    and a.license_id=tenant and a.actor=v_actor and a.device=dev and a.operation='sale.cashier_inventory';
  -- FIN01 can normalize an absent cost to zero. Reject the whole transaction
  -- if the applied allocations or the final weighted sale line disagree.
  if command='execute' and answer->>'outcome'='EXECUTED' and not (
    select count(*)=jsonb_array_length(current_attempt.request->'items')
      and bool_and((c.valid and c.units=i.quantity and i.unit_cost=c.cost) is true)
    from public.pos_sale_items i cross join lateral (
      select sum(m.quantity) units,round(sum(m.total_cost)/nullif(sum(m.quantity),0),4) cost,
        bool_and((m.unit_cost=b.cost and m.total_cost=m.quantity*b.cost
          and m.quantity>0 and b.cost>0 and b.cost<'Infinity'::numeric) is true) valid
      from public.pos_inventory_movements m left join public.pos_product_batches b
        on b.license_id=m.license_id and b.product_id=m.product_id and b.id=m.batch_id
      where m.license_id=i.license_id and m.sale_id=i.sale_id and m.sale_item_id=i.id
        and m.product_id=i.product_id and m.movement_type='sale_out' and m.source='sale'
    ) c where i.license_id=tenant and i.sale_id='s41:'||current_attempt.id
  ) then raise exception 'S42_COST_MISMATCH'; end if;
  if command='prepare' and current_attempt.prepared_xid=pg_current_xact_id() then
    insert into private.s42_origin values(current_attempt.id,review.review_id,profile.id)
      on conflict(attempt) do nothing;
  end if;
  if not exists(select from private.s42_origin where attempt=current_attempt.id and profile_id=profile.id)
    or (command in ('execute','prepare') and review.valid_until<=clock_timestamp())
    then raise exception 'S42_STALE'; end if;
  return jsonb_build_object('identity',private.s42_identity(current_attempt),'outcome',answer->'outcome',
    'items',current_attempt.request->'items','station',current_attempt.station,
    'prepared',answer->'prepared','total',current_attempt.request#>'{sale,total}',
    'received',current_attempt.request#>'{payments,0,received_amount}','shift',current_attempt.shift)
    ||case when answer ? 'receipt' then jsonb_build_object('receipt',answer->'receipt') else '{}'::jsonb end;
exception when others then
  -- Roll back the entire invocation, including any delegated writes.
  return unavailable;
end $$;
revoke all on function public.pos_direct_v1(text,text,text,text,integer,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.pos_direct_v1(text,text,text,text,integer,text,jsonb) to anon,authenticated;


-- Patch only the installed allocation consumer. Retain its owner, ACL,
-- search path, financial guards and pharmacy behavior.
do $fifo$
declare
  target regprocedure := 'private.apply_sale_inventory_effects(uuid,text,jsonb,uuid,uuid,text,text,text)'::regprocedure;
  body text;
  patched text;
begin
  select prosrc into strict body from pg_proc where oid=target and prosecdef
    and proowner='postgres'::regrole and proconfig=array['search_path=pg_catalog, public, private, pg_temp']
    and proacl='{postgres=X/postgres}'::aclitem[]
    and encode(sha256(convert_to(prosrc,'UTF8')),'hex')='0585bffa8ccc23fe2033c746a5e78c97e3ff3b512af9afe7ab8d2370ec6035e8';
  patched := replace(body,$old$  v_response jsonb;$old$,$new$  v_response jsonb;
  v_gateway_fifo boolean := false;
  v_priced jsonb;$new$);
  patched := replace(patched,$old$  v_response := private.apply_sale_inventory_effects_direct_rest_inv5($old$,$new$  -- Only the current authorized S42 dispatch has both witness and origin.
  -- D06 already locked and reconciled all batches. Preserve the resolver's
  -- quantities, identities and order, replacing only its normalized cost.
  if left(p_sale_id,4)='s41:' and not private.far001_financial_pharmacy(p_license_id) then
    select exists(
      select from private.s41_witness w
      join private.s41_attempt a on a.id=w.attempt
      join private.s42_origin o on o.attempt=a.id
      where w.xid=pg_current_xact_id_if_assigned() and w.reversal is null
        and a.license_id=p_license_id and 's41:'||a.id=p_sale_id
        and a.operation='sale.cashier_inventory'
    ) into v_gateway_fifo;
  end if;
  if v_gateway_fifo then
    select jsonb_agg(jsonb_set(x.item,'{unit_cost}',to_jsonb(b.cost)) order by x.n)
    into v_priced
    from jsonb_array_elements(p_allocations) with ordinality x(item,n)
    join public.pos_product_batches b on b.license_id=p_license_id
      and b.product_id=x.item->>'product_id' and b.id=x.item->>'batch_id'
    where b.cost>0 and b.cost<'Infinity'::numeric and x.item->>'stock_source'='batch';
    if v_priced is null or jsonb_array_length(v_priced)<>jsonb_array_length(p_allocations)
      then raise exception 'S42_FIFO_ALLOCATION_INVALID'; end if;
    p_allocations := v_priced;
  end if;
  v_response := private.apply_sale_inventory_effects_direct_rest_inv5($new$);
  patched := replace(patched,$old$  if private.far001_financial_pharmacy(p_license_id) then
    perform private.r2b_finalize_inventory_costs_v1$old$,$new$  if v_gateway_fifo or private.far001_financial_pharmacy(p_license_id) then
    perform private.r2b_finalize_inventory_costs_v1$new$);
  execute replace(pg_get_functiondef(target),body,patched);
  if not exists(select from pg_proc where oid=target and
    encode(sha256(convert_to(prosrc,'UTF8')),'hex')='4fcba044df578967b46200f348caefdbcd2691fa855ec760b9c792bcf193f237')
    then raise exception 'S42_FIFO_DRIFT'; end if;
end $fifo$;
