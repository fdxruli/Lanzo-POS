begin;

-- POS-ECOM-RECOVERY-01: reconcile only an already completed Cloud sale and
-- fence incompatible order writers. This migration does not backfill orders,
-- allocate a financial key, assign a folio, or recreate a reservation.
set local lock_timeout = '5s';

-- A protection RPC needs to be able to set its hold even when the order is
-- otherwise fenced. This one-transaction authorization is inserted only by
-- the authenticated SECURITY DEFINER RPC and consumed by the row trigger.
create table private.pos_ecom_review_protection_tx_v1 (
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  generation uuid not null,
  actor_key text not null,
  device_id uuid not null,
  primary key (transaction_id, license_id, order_id)
);
alter table private.pos_ecom_review_protection_tx_v1 enable row level security;
revoke all on private.pos_ecom_review_protection_tx_v1 from public, anon, authenticated, service_role;

create table private.pos_ecom_sale_reconciliation_audit_v1 (
  id uuid primary key default extensions.gen_random_uuid(),
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  sale_id text not null,
  operation_id uuid not null,
  original_attempt_id text not null,
  original_actor_key text not null,
  original_device_id uuid not null,
  resolver_actor_key text not null,
  resolver_device_id uuid not null,
  resolver_kind text not null check (resolver_kind in ('original_actor','admin_cross_device')),
  review_generation uuid check (review_generation is null),
  proof_kind text not null check (proof_kind = 'legacy_generationless'),
  created_at timestamptz not null default now(),
  unique (license_id, order_id, sale_id, operation_id)
);
alter table private.pos_ecom_sale_reconciliation_audit_v1 enable row level security;
revoke all on private.pos_ecom_sale_reconciliation_audit_v1 from public, anon, authenticated, service_role;
create index pos_ecom_sale_reconciliation_audit_order_v1
  on private.pos_ecom_sale_reconciliation_audit_v1(license_id, order_id, created_at desc);

-- The established POS checkout may finish its original order only when its
-- exact original actor submits the already completed FIN01 sale while the
-- fulfillment reservation is still live. This short-lived marker lets the
-- row trigger distinguish that normal completion from later replay attempts.
create table private.pos_ecom_legacy_sale_completion_tx_v1 (
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  sale_id text not null,
  operation_id uuid not null,
  claim_token uuid not null,
  conversion_key text not null,
  attempt_id text not null,
  actor_key text not null,
  device_id uuid not null,
  primary key (transaction_id, license_id, order_id)
);
alter table private.pos_ecom_legacy_sale_completion_tx_v1 enable row level security;
revoke all on private.pos_ecom_legacy_sale_completion_tx_v1
  from public, anon, authenticated, service_role;

-- An ordinary, authorized pre-dispatch cancellation is still valid for an
-- unsold order. The row trigger only accepts this exact transaction-scoped
-- projection after the legacy cancel RPC has checked the claim and sale state.
create table private.pos_ecom_conversion_cancel_tx_v1 (
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  attempt_id text not null,
  sale_id text not null,
  conversion_key text not null,
  conversion_actor_ref text not null,
  claim_token uuid not null,
  actor_key text not null,
  device_id uuid not null,
  primary key (transaction_id, license_id, order_id)
);
alter table private.pos_ecom_conversion_cancel_tx_v1 enable row level security;
revoke all on private.pos_ecom_conversion_cancel_tx_v1
  from public, anon, authenticated, service_role;

create function private.pos_ecom_sale_reconciliation_audit_immutable_v1()
returns trigger language plpgsql set search_path = ''
as $function$
begin
  raise exception 'POS_ECOM_RECONCILIATION_AUDIT_IMMUTABLE' using errcode = 'P0001';
end;
$function$;
revoke all on function private.pos_ecom_sale_reconciliation_audit_immutable_v1()
  from public, anon, authenticated, service_role;
create trigger pos_ecom_sale_reconciliation_audit_immutable_v1
  before update or delete on private.pos_ecom_sale_reconciliation_audit_v1
  for each row execute function private.pos_ecom_sale_reconciliation_audit_immutable_v1();

create function private.pos_ecom_reconciliation_audit_valid_v1(
  p_order public.ecommerce_orders,
  p_sale_id text,
  p_operation_id uuid,
  p_require_current_transaction boolean default true
) returns boolean
language sql stable security definer set search_path = ''
as $function$
  select exists (
    select 1 from private.pos_ecom_sale_reconciliation_audit_v1 a
    where a.license_id = (p_order).license_id
      and a.order_id = (p_order).id
      and a.sale_id = p_sale_id
      and a.operation_id = p_operation_id
      and a.original_attempt_id = (p_order).pos_conversion_attempt_id
      and a.original_device_id::text = (p_order).pos_conversion_actor_ref
      and a.review_generation is not distinct from (p_order).pos_financial_review_generation
      and a.transaction_id = case when p_require_current_transaction then pg_current_xact_id() else a.transaction_id end
      and a.resolver_actor_key <> ''
      and a.resolver_device_id is not null
  );
$function$;
revoke all on function private.pos_ecom_reconciliation_audit_valid_v1(
  public.ecommerce_orders, text, uuid, boolean
) from public, anon, authenticated, service_role;

create function private.pos_ecom_order_blocks_reservation_v1(p_order public.ecommerce_orders)
returns boolean language sql stable security definer set search_path = ''
as $function$
  select coalesce((p_order).pos_financial_review_generation is not null
    or (p_order).pos_financial_review->>'state' in (
      'review_protected','cloud_preparing','cloud_active','cloud_closed_before_binding',
      'cloud_closed_without_dispatch','cloud_sale_confirmed'
    )
    or (p_order).pos_conversion_status in ('reserved','completed')
    or (p_order).converted_sale_id is not null
    or exists (
      select 1 from public.pos_sales s
      where s.license_id = (p_order).license_id
        and (s.ecommerce_order_id = (p_order).id
          or s.id = (p_order).pos_conversion_sale_id
          or s.local_sale_id = (p_order).pos_conversion_sale_id)
    )
    or exists (
      select 1 from public.pos_financial_operations f
      where f.license_id = (p_order).license_id
        and (f.idempotency_key = (p_order).pos_conversion_key
          or f.canonical_request #>> '{sale,id}' = (p_order).pos_conversion_sale_id)
        and f.status not in ('cancelled','failed','aborted')
    ), false);
$function$;
revoke all on function private.pos_ecom_order_blocks_reservation_v1(public.ecommerce_orders)
  from public, anon, authenticated, service_role;

create function private.pos_ecom_shadow_conversion_sale_v1(p_order public.ecommerce_orders)
returns boolean language sql stable security definer set search_path = ''
as $function$
  select exists (
    select 1 from public.pos_sales s
    where s.license_id=(p_order).license_id
      and s.id=(p_order).pos_conversion_sale_id
      and s.source_mode='shadow'
      and s.status='closed'
      and s.deleted_at is null
      and s.cancelled_at is null
      and (s.ecommerce_order_id=(p_order).id
        or s.local_sale_id=(p_order).pos_conversion_sale_id
        or s.metadata->>'ecommerceConversionKey'=(p_order).pos_conversion_key)
      and not exists (select 1 from public.pos_financial_operations f
        where f.license_id=(p_order).license_id
          and (f.idempotency_key=(p_order).pos_conversion_key
            or f.canonical_request #>> '{sale,id}'=(p_order).pos_conversion_sale_id)
          and f.status in ('completed','processing','blocked','conflict'))
  );
$function$;
revoke all on function private.pos_ecom_shadow_conversion_sale_v1(public.ecommerce_orders)
  from public, anon, authenticated, service_role;

-- Lifecycle RPCs use this narrower predicate before idempotent prepared,
-- claim, conversion, release or cancellation returns. A normal reserved order
-- without financial evidence remains eligible for its existing POS flow.
create function private.pos_ecom_order_has_financial_conflict_v1(p_order public.ecommerce_orders)
returns boolean language plpgsql volatile security definer set search_path = ''
as $function$
begin
  return coalesce(
    p_order.pos_financial_review_generation is not null
    or p_order.pos_financial_review is not null
    or ((p_order.pos_conversion_status = 'completed' or p_order.converted_sale_id is not null)
      and not private.pos_ecom_shadow_conversion_sale_v1(p_order))
    or exists (select 1 from public.pos_sales s
      where s.license_id=p_order.license_id
        and (s.ecommerce_order_id=p_order.id or s.id=p_order.pos_conversion_sale_id
          or s.local_sale_id=p_order.pos_conversion_sale_id)
        and not coalesce(private.pos_ecom_shadow_conversion_sale_v1(p_order),false))
    or exists (select 1 from public.pos_financial_operations f
      where f.license_id=p_order.license_id
        and (f.idempotency_key=p_order.pos_conversion_key
          or f.canonical_request #>> '{sale,id}'=p_order.pos_conversion_sale_id)
        and f.status not in ('cancelled','failed','aborted')),
    false);
end;
$function$;
revoke all on function private.pos_ecom_order_has_financial_conflict_v1(public.ecommerce_orders)
  from public, anon, authenticated, service_role;

create function private.pos_ecom_normal_cancel_projection_v1(
  p_old public.ecommerce_orders,
  p_new public.ecommerce_orders
) returns boolean
language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_marker private.pos_ecom_conversion_cancel_tx_v1%rowtype;
begin
  select m.* into v_marker
  from private.pos_ecom_conversion_cancel_tx_v1 m
  where m.transaction_id=pg_current_xact_id()
    and m.license_id=p_old.license_id and m.order_id=p_old.id
  for update;
  if not found then return false; end if;

  if p_old.pos_financial_review_generation is not null
     or p_old.pos_financial_review is not null
     or private.pos_ecom_order_has_financial_conflict_v1(p_old)
     or p_old.pos_conversion_status is distinct from 'reserved'
     or p_new.pos_conversion_status is distinct from 'idle'
     or p_old.pos_conversion_attempt_id is distinct from v_marker.attempt_id
     or p_old.pos_conversion_sale_id is distinct from v_marker.sale_id
     or p_old.pos_conversion_key is distinct from v_marker.conversion_key
     or p_old.pos_conversion_actor_ref is distinct from v_marker.conversion_actor_ref
     or p_old.pos_claim_token is distinct from v_marker.claim_token
     or v_marker.transaction_id is distinct from pg_current_xact_id()
     or v_marker.device_id::text is distinct from p_old.pos_conversion_actor_ref
     or v_marker.actor_key = ''
     or p_new.pos_conversion_attempt_id is not null
     or p_new.pos_conversion_sale_id is not null
     or p_new.pos_conversion_key is not null
     or p_new.pos_conversion_actor_ref is not null
     or p_new.pos_conversion_started_at is not null
     or p_new.updated_at is distinct from now()
     or (to_jsonb(p_new)-array['public_order_code','pos_conversion_status','pos_conversion_attempt_id',
       'pos_conversion_sale_id','pos_conversion_key','pos_conversion_actor_ref',
       'pos_conversion_started_at','updated_at'])
       is distinct from
       (to_jsonb(p_old)-array['public_order_code','pos_conversion_status','pos_conversion_attempt_id',
       'pos_conversion_sale_id','pos_conversion_key','pos_conversion_actor_ref',
       'pos_conversion_started_at','updated_at']) then
    return false;
  end if;

  delete from private.pos_ecom_conversion_cancel_tx_v1
   where transaction_id=v_marker.transaction_id
     and license_id=v_marker.license_id and order_id=v_marker.order_id;
  return true;
end;
$function$;
revoke all on function private.pos_ecom_normal_cancel_projection_v1(
  public.ecommerce_orders,public.ecommerce_orders
) from public, anon, authenticated, service_role;

-- Shadow-compatible fulfillment requires the installed canonical state
-- machine, and is limited to the row projection produced by its RPC.
do $fulfillment_transition_helper_fence$
declare
  v_oid regprocedure := 'private.ecommerce_fulfillment_transition_allowed_v1(text,text,text)'::regprocedure;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid=v_oid) is distinct from '574d287f60f8bfb98befe06cf17c9e73'
     or (select prosecdef is not true or not (proconfig @> array['search_path=""'])
         or has_function_privilege('anon',oid,'EXECUTE')
         or has_function_privilege('authenticated',oid,'EXECUTE')
         or has_function_privilege('service_role',oid,'EXECUTE')
         from pg_catalog.pg_proc where oid=v_oid) then
    raise exception 'POS_ECOM_FULFILLMENT_TRANSITION_HELPER_DRIFT';
  end if;
end;
$fulfillment_transition_helper_fence$;

create function private.pos_ecom_fulfillment_advance_projection_v1(
  p_old public.ecommerce_orders, p_new public.ecommerce_orders
) returns boolean language sql stable security definer set search_path = ''
as $function$
  select private.ecommerce_fulfillment_transition_allowed_v1(
      (p_old).fulfillment_status,(p_new).fulfillment_status,(p_old).fulfillment_method)
    and (p_new).fulfillment_version=(p_old).fulfillment_version+1
    and (p_new).fulfillment_updated_at=now()
    and (p_new).updated_at=now()
    and (((p_new).fulfillment_status in ('completed','cancelled') and (p_new).pos_visibility_status='archived')
      or ((p_new).fulfillment_status not in ('completed','cancelled')
        and (p_new).pos_visibility_status is not distinct from (p_old).pos_visibility_status))
    and (((p_new).fulfillment_status='cancelled'
        and (p_new).cancelled_at is not distinct from coalesce((p_old).cancelled_at,now()))
      or ((p_new).fulfillment_status<>'cancelled'
        and (p_new).cancelled_at is not distinct from (p_old).cancelled_at))
    and (to_jsonb(p_new)-array['public_order_code','fulfillment_status','fulfillment_version',
      'fulfillment_updated_at','public_status_message','cancelled_at','pos_visibility_status','updated_at'])
      =(to_jsonb(p_old)-array['public_order_code','fulfillment_status','fulfillment_version',
      'fulfillment_updated_at','public_status_message','cancelled_at','pos_visibility_status','updated_at']);
$function$;
revoke all on function private.pos_ecom_fulfillment_advance_projection_v1(
  public.ecommerce_orders,public.ecommerce_orders
) from public, anon, authenticated, service_role;

-- The installed Cloud protocol performs its authenticated claim, preparation
-- and conversion reservation while holding the order row, then binds its
-- first generation in a final UPDATE. Keep that one authorized projection
-- distinct from later attempts to re-reserve a financially fenced order.
create table private.pos_ecom_initial_cloud_authority_tx_v1 (
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  generation uuid not null,
  target_state text not null check (target_state in ('cloud_preparing','cloud_active')),
  actor_key text not null,
  device_id uuid not null,
  attempt_id text not null,
  sale_id text not null,
  conversion_key text not null,
  financial_key text,
  request_hash text,
  request_digest text,
  operation_type text,
  primary key (transaction_id,license_id,order_id),
  check ((target_state='cloud_preparing' and financial_key is null and request_hash is null
      and request_digest is null and operation_type is null)
    or (target_state='cloud_active' and financial_key is not null and request_hash is not null
      and request_digest is not null and operation_type is not null))
);
alter table private.pos_ecom_initial_cloud_authority_tx_v1 enable row level security;
revoke all on private.pos_ecom_initial_cloud_authority_tx_v1
  from public,anon,authenticated,service_role;

create function private.pos_ecom_initial_cloud_authority_write_v1(
  p_old public.ecommerce_orders,p_new public.ecommerce_orders
) returns boolean language plpgsql volatile security definer set search_path=''
as $function$
declare v_auth record; v_expected_review jsonb;
begin
  select * into v_auth from private.pos_ecom_initial_cloud_authority_tx_v1 a
   where a.transaction_id=pg_current_xact_id()
     and a.license_id=p_old.license_id and a.order_id=p_old.id;
  if not found then return false; end if;
  if p_old.pos_financial_review_generation is not null or p_old.pos_financial_review is not null
     or p_old.pos_cloud_pristine is not false
     or p_old.status is distinct from 'accepted'
     or p_old.fulfillment_status is distinct from 'preparing'
     or p_old.pos_draft_status is distinct from 'prepared'
     or p_old.pos_conversion_status is distinct from 'reserved'
     or p_new.pos_financial_review_generation is distinct from v_auth.generation
     or p_new.pos_cloud_pristine is not false
     or p_new.status is distinct from 'accepted'
     or p_new.fulfillment_status is distinct from p_old.fulfillment_status
     or p_new.pos_draft_status is distinct from 'prepared'
     or p_new.pos_draft_id is distinct from v_auth.sale_id
     or p_new.pos_claim_actor_ref is distinct from v_auth.device_id::text
     or p_new.pos_conversion_actor_ref is distinct from v_auth.device_id::text
     or p_new.pos_conversion_attempt_id is distinct from v_auth.attempt_id
     or p_new.pos_conversion_sale_id is distinct from v_auth.sale_id
     or p_new.pos_conversion_key is distinct from v_auth.conversion_key
     or p_new.pos_conversion_status is distinct from 'reserved'
     or p_new.converted_sale_id is not null
     or p_new.pos_financial_review->>'state' is distinct from v_auth.target_state
     or p_new.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or p_new.pos_financial_review->>'freshCloudProtocol' is distinct from 'true'
     or p_new.pos_financial_review->>'protectedByActorKey' is distinct from v_auth.actor_key
     or p_new.pos_financial_review->>'protectedByDeviceRef' is distinct from v_auth.device_id::text
     or p_new.pos_financial_review->>'originalConversionAttemptId' is distinct from v_auth.attempt_id
     or p_new.pos_financial_review->>'originalConversionSaleId' is distinct from v_auth.sale_id
     or p_new.pos_financial_review->>'originalConversionKey' is distinct from v_auth.conversion_key
     or (p_new.pos_financial_review->>'protectedAt')::timestamptz is distinct from now()
     or p_new.stock_reservation_status is distinct from 'reserved'
     or p_new.stock_reservation_phase is distinct from 'fulfillment'
     or p_new.stock_reservation_expires_at is distinct from p_old.stock_reservation_expires_at
     or p_new.fulfillment_hold_expires_at is distinct from p_old.fulfillment_hold_expires_at
     or p_new.fulfillment_hold_expires_at is null or p_new.fulfillment_hold_expires_at<=now()
     or p_new.pos_conversion_key is distinct from 'ecommerce:'||p_old.id::text
     or p_new.pos_conversion_sale_id is distinct from 'ecom-'||p_old.id::text
     or p_new.pos_financial_review_generation is null
     or (to_jsonb(p_new)-array['public_order_code','pos_financial_review_generation',
           'pos_financial_review','updated_at'])
       is distinct from (to_jsonb(p_old)-array['public_order_code','pos_financial_review_generation',
           'pos_financial_review','updated_at']) then
    return false;
  end if;
  if v_auth.target_state='cloud_preparing' then
    v_expected_review:=jsonb_build_object('state','cloud_preparing','financialMode','cloud',
      'freshCloudProtocol',true,'protectedAt',now(),'protectedByActorKey',v_auth.actor_key,
      'protectedByDeviceRef',v_auth.device_id,'originalConversionAttemptId',v_auth.attempt_id,
      'originalConversionSaleId',v_auth.sale_id,'originalConversionKey',v_auth.conversion_key,
      'financialKey',null,'requestHash',null,'requestDigest',null,'terminalResolution',null);
  else
    if nullif(v_auth.financial_key,'') is null
       or nullif(v_auth.request_hash,'') is null
       or nullif(v_auth.request_digest,'') is null
       or nullif(v_auth.operation_type,'') is null
       or v_auth.financial_key !~ ('^ecommerce:'||p_old.id::text||':[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       or v_auth.request_hash !~ '^sha256:[0-9a-f]{64}$'
       or v_auth.request_digest !~ '^[0-9a-f]{64}$'
       or v_auth.operation_type not in ('sale.cashier_inventory','sale.credit') then
      return false;
    end if;
    v_expected_review:=jsonb_build_object('state','cloud_active','financialMode','cloud',
      'freshCloudProtocol',true,'protectedAt',now(),'protectedByActorKey',v_auth.actor_key,
      'protectedByDeviceRef',v_auth.device_id,'originalConversionAttemptId',v_auth.attempt_id,
      'originalConversionSaleId',v_auth.sale_id,'originalConversionKey',v_auth.conversion_key,
      'financialKey',v_auth.financial_key,'requestHash',v_auth.request_hash,
      'requestDigest',v_auth.request_digest,'operationType',v_auth.operation_type,
      'terminalResolution',null);
  end if;
  if p_new.pos_financial_review is distinct from v_expected_review
     or not exists(select 1 from public.ecommerce_order_inventory_reservations r
       where r.license_id=p_old.license_id and r.order_id=p_old.id and r.status='reserved')
     or exists(select 1 from public.pos_sales s where s.license_id=p_old.license_id
       and (s.id=v_auth.sale_id or s.local_sale_id=v_auth.sale_id or s.ecommerce_order_id=p_old.id))
     or exists(select 1 from public.pos_financial_operations f where f.license_id=p_old.license_id
       and (f.idempotency_key=v_auth.financial_key
         or f.canonical_request #>> '{sale,id}'=v_auth.sale_id)) then
    return false;
  end if;
  if exists(select 1 from public.pos_idempotency_keys k where k.license_id=p_old.license_id
       and k.idempotency_key in (v_auth.financial_key,v_auth.conversion_key)) then
    return false;
  end if;
  return true;
end;
$function$;
revoke all on function private.pos_ecom_initial_cloud_authority_write_v1(
  public.ecommerce_orders,public.ecommerce_orders
) from public,anon,authenticated,service_role;



-- Fulfillment's legacy RPC catches all trigger exceptions. Preserve the
-- specific financial fence result so the inbox can explain the blocked
-- transition, while retaining its generic response for unrelated failures.
do $fulfillment_error_mapping_patch$
declare
  v_oid regprocedure := 'public.ecommerce_admin_update_order_fulfillment(text,text,text,text,uuid,text,bigint,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  when others then
    return private.ecommerce_orders_error_v1(
      'ECOMMERCE_ORDER_ACTION_FAILED',
      'No se pudo actualizar el estado operativo del pedido.'
    );$anchor$;
  v_patch constant text := $patch$  when others then
    if v_order.id is not null
       and private.pos_ecom_order_has_financial_conflict_v1(v_order) then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    return private.ecommerce_orders_error_v1(
      'ECOMMERCE_ORDER_ACTION_FAILED',
      'No se pudo actualizar el estado operativo del pedido.'
    );
$patch$;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid=v_oid) is distinct from '0cdf004598d2be174a6f014dfc1b230f'
     or pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_FULFILLMENT_ERROR_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,v_patch||v_anchor);
end;
$fulfillment_error_mapping_patch$;

-- Extend the existing proof predicate only for a generationless historical
-- order or its unchanged review_protected successor. Cloud-active orders keep
-- their exact generation, K/H and protected-actor checks. In the historical
-- cases, the proof remains tied to the original conversion key, operation,
-- actor/device, sale, receipt, payment, cash and inventory records.
do $proof_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_original text := $anchor$  if p_order.pos_financial_review_generation is null
     or p_order.pos_financial_review->>'state' not in ('review_protected','cloud_active')
     or (p_order.pos_financial_review->>'state'='cloud_active' and
       (p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
        or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash))$anchor$;
  v_replacement text := $replacement$  if (p_order.pos_financial_review_generation is null
       and p_order.pos_financial_review is not null)
     or (p_order.pos_financial_review_generation is not null
       and p_order.pos_financial_review->>'state' not in ('review_protected','cloud_active'))
     or (p_order.pos_financial_review->>'state'='cloud_active' and
       (p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
        or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash))$replacement$;
begin
  if (select md5(prosrc) from pg_proc where oid = v_oid) is distinct from 'ebc0f82f9831c6e14d43ed9f005c070c'
     or cardinality(string_to_array(v_definition, v_original)) <> 2 then
    raise exception 'POS_ECOM_CLOUD_PROOF_DEFINITION_DRIFT';
  end if;
  v_definition := replace(v_definition, v_original, v_replacement);

  v_original := $anchor$     or p_order.pos_financial_review->>'originalConversionAttemptId' is distinct from p_order.pos_conversion_attempt_id
     or p_order.pos_financial_review->>'originalConversionSaleId' is distinct from p_order.pos_conversion_sale_id
     or p_order.pos_financial_review->>'originalConversionKey' is distinct from p_order.pos_conversion_key
     or p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
     or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash
     or p_order.pos_conversion_actor_ref is distinct from p_order.pos_financial_review->>'protectedByDeviceRef'$anchor$;
  v_replacement := $replacement$     or (p_order.pos_financial_review is not null and (
       p_order.pos_financial_review->>'originalConversionAttemptId' is distinct from p_order.pos_conversion_attempt_id
       or p_order.pos_financial_review->>'originalConversionSaleId' is distinct from p_order.pos_conversion_sale_id
       or p_order.pos_financial_review->>'originalConversionKey' is distinct from p_order.pos_conversion_key
       or p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
       or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash
       or p_order.pos_conversion_actor_ref is distinct from p_order.pos_financial_review->>'protectedByDeviceRef'))$replacement$;
  if cardinality(string_to_array(v_definition, v_original)) <> 2 then
    raise exception 'POS_ECOM_CLOUD_PROOF_IDENTITY_PATCH_DRIFT';
  end if;
  v_definition := replace(v_definition, v_original, v_replacement);

  v_original := $anchor$     or p_order.pos_financial_review->>'operationType' is distinct from v_operation.operation_type$anchor$;
  v_replacement := $replacement$     or (p_order.pos_financial_review is not null
       and p_order.pos_financial_review->>'operationType' is distinct from v_operation.operation_type)$replacement$;
  if cardinality(string_to_array(v_definition, v_original)) <> 2 then
    raise exception 'POS_ECOM_CLOUD_PROOF_OPERATION_PATCH_DRIFT';
  end if;
  v_definition := replace(v_definition, v_original, v_replacement);

  v_original := $anchor$     or v_operation.verified_actor_key is distinct from p_order.pos_financial_review->>'protectedByActorKey'$anchor$;
  v_replacement := $replacement$     or (p_order.pos_financial_review is not null
       and v_operation.verified_actor_key is distinct from p_order.pos_financial_review->>'protectedByActorKey')$replacement$;
  if cardinality(string_to_array(v_definition, v_original)) <> 2 then
    raise exception 'POS_ECOM_CLOUD_PROOF_ACTOR_PATCH_DRIFT';
  end if;
  execute replace(v_definition, v_original, v_replacement);
end;
$proof_patch$;

-- Do not create a new review generation over a durable linked sale or FIN01
-- operation. Existing reviews remain idempotently readable above.
do $protection_rpc_patch$
declare
  v_oid regprocedure := 'public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  v_generation := extensions.gen_random_uuid();$anchor$;
  v_patch constant text := $patch$  if exists(select 1 from public.pos_sales s
       where s.license_id=v_order.license_id
         and (s.ecommerce_order_id=v_order.id or s.id=v_order.pos_conversion_sale_id
           or s.local_sale_id=v_order.pos_conversion_sale_id))
     or exists(select 1 from public.pos_financial_operations f
       where f.license_id=v_order.license_id
         and (f.idempotency_key=v_order.pos_conversion_key
           or f.canonical_request #>> '{sale,id}'=v_order.pos_conversion_sale_id)
         and f.status not in ('cancelled','failed','aborted')) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
$patch$;
  v_update_anchor constant text := $anchor$  update public.ecommerce_orders
    set pos_financial_review_generation = v_generation,$anchor$;
  v_update_patch constant text := $patch$  insert into private.pos_ecom_review_protection_tx_v1
    (transaction_id, license_id, order_id, generation, actor_key, device_id)
  values (pg_current_xact_id(), (v_auth->>'license_id')::uuid, v_order.id, v_generation, v_actor, v_device::uuid);
$patch$;
  v_return_anchor constant text := $anchor$  return jsonb_build_object('success', true, 'changed', true, 'idempotent', false,$anchor$;
  v_return_patch constant text := $patch$  delete from private.pos_ecom_review_protection_tx_v1
   where transaction_id=pg_current_xact_id() and license_id=v_order.license_id and order_id=v_order.id;$patch$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from '0266b9ed8d07a86677a9f331a7144da9'
     or cardinality(string_to_array(v_definition,v_anchor))<>2
     or cardinality(string_to_array(v_definition,v_update_anchor))<>2
     or cardinality(string_to_array(v_definition,v_return_anchor))<>2 then
    raise exception 'POS_ECOM_PROTECTION_RPC_DEFINITION_DRIFT';
  end if;
  v_definition := replace(v_definition,v_anchor,v_patch||v_anchor);
  v_definition := replace(v_definition,v_update_anchor,v_update_patch||v_update_anchor);
  execute replace(v_definition,v_return_anchor,v_return_patch||v_return_anchor);
end;
$protection_rpc_patch$;

create function private.pos_ecom_existing_sale_proof_v1(p_order public.ecommerce_orders)
returns jsonb language plpgsql stable security definer set search_path = ''
as $function$
declare
  v_key text;
  v_request_hash text;
  v_operation_type text;
  v_proof_order public.ecommerce_orders%rowtype;
begin
  if p_order.pos_financial_review->>'state' = 'cloud_active' then
    v_key := p_order.pos_financial_review->>'financialKey';
    v_request_hash := p_order.pos_financial_review->>'requestHash';
  elsif p_order.pos_financial_review->>'state' = 'cloud_sale_confirmed' then
    v_key := p_order.pos_financial_review #>> '{terminalResolution,financialKey}';
    v_request_hash := p_order.pos_financial_review #>> '{terminalResolution,requestHash}';
    v_operation_type := p_order.pos_financial_review #>> '{terminalResolution,operationType}';
  else
    v_key := p_order.pos_conversion_key;
    select f.request_hash, f.operation_type into v_request_hash, v_operation_type
      from public.pos_financial_operations f
     where f.license_id = p_order.license_id
       and f.idempotency_key = v_key
       and f.canonical_request #>> '{sale,id}' = p_order.pos_conversion_sale_id
       and f.status = 'completed';
  end if;
  if nullif(v_key, '') is null or nullif(v_request_hash, '') is null then return null; end if;
  if v_operation_type is null then
    select f.operation_type into v_operation_type from public.pos_financial_operations f
     where f.license_id=p_order.license_id and f.idempotency_key=v_key
       and f.canonical_request #>> '{sale,id}'=p_order.pos_conversion_sale_id
       and f.status='completed';
  end if;
  v_proof_order := p_order;
  if p_order.status='converted_to_sale' and p_order.pos_conversion_status='completed'
     and p_order.converted_sale_id=p_order.pos_conversion_sale_id then
    v_proof_order.status := 'accepted';
    v_proof_order.pos_conversion_status := 'reserved';
    v_proof_order.converted_sale_id := null;
  end if;
  if p_order.pos_financial_review->>'state' = 'cloud_sale_confirmed' then
    v_proof_order.pos_financial_review := p_order.pos_financial_review||jsonb_build_object(
      'state','review_protected','terminalResolution',null,
      'financialKey',v_key,'requestHash',v_request_hash,'operationType',v_operation_type);
  end if;
  return private.pos_ecom_review_cloud_proof_v1(v_proof_order, v_key, v_request_hash);
end;
$function$;
revoke all on function private.pos_ecom_existing_sale_proof_v1(public.ecommerce_orders)
  from public, anon, authenticated, service_role;

-- Legacy conversion completion is allowed only for the exact original POS
-- claim and its completed FIN01 proof while the fulfillment reservation is
-- live. Once completed, only an exact same-device retry with the original
-- consumed-reservation events may reach the RPC's existing idempotent return.
-- Expired reservations use the separately audited reconciliation RPC.
create function private.pos_ecom_legacy_sale_completion_allowed_v1(
  p_order public.ecommerce_orders,
  p_auth jsonb,
  p_claim_token uuid,
  p_draft_id text,
  p_attempt_id text,
  p_sale_id text,
  p_conversion_key text
) returns boolean language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_proof jsonb;
  v_reservation_count bigint;
  v_consumed_event_count bigint;
begin
  if coalesce((p_auth->>'success')::boolean, false) is not true
     or p_auth->>'license_id' is distinct from p_order.license_id::text
     or nullif(p_auth->>'actor_key','') is null
     or nullif(p_auth->>'device_id','') is null
     or p_order.pos_financial_review_generation is not null
     or p_order.pos_financial_review is not null
     or p_claim_token is null
     or p_order.pos_claim_token is distinct from p_claim_token
     or p_order.pos_claim_actor_ref is distinct from p_auth->>'device_id'
     or p_order.pos_conversion_actor_ref is distinct from p_auth->>'device_id'
     or p_order.pos_draft_id is distinct from p_draft_id
     or p_order.pos_conversion_attempt_id is distinct from p_attempt_id
     or p_order.pos_conversion_sale_id is distinct from p_sale_id
     or p_order.pos_conversion_key is distinct from p_conversion_key
     or p_order.pos_conversion_key is distinct from 'ecommerce:'||p_order.id::text
     or p_order.pos_conversion_sale_id is distinct from 'ecom-'||p_order.id::text then
    return false;
  end if;

  v_proof := private.pos_ecom_existing_sale_proof_v1(p_order);
  if v_proof is null
     or v_proof->>'saleId' is distinct from p_sale_id
     or v_proof->>'conversionKey' is distinct from p_conversion_key
     or v_proof->>'attemptId' is distinct from p_attempt_id
     or v_proof->>'actorKey' is distinct from p_auth->>'actor_key'
     or v_proof->>'deviceRef' is distinct from p_auth->>'device_id'
     or nullif(v_proof->>'operationId','') is null then
    return false;
  end if;

  if p_order.status='accepted'
     and p_order.fulfillment_status='preparing'
     and p_order.pos_draft_status='prepared'
     and p_order.pos_conversion_status='reserved'
     and p_order.converted_sale_id is null
     and p_order.stock_reservation_status='reserved'
     and p_order.stock_reservation_phase='fulfillment'
     and p_order.fulfillment_hold_expires_at>now()
     and exists (select 1 from public.ecommerce_order_inventory_reservations r
       where r.license_id=p_order.license_id and r.order_id=p_order.id and r.status='reserved') then
    return true;
  end if;

  -- This branch cannot authorize new work: the ordinary RPC immediately
  -- returns its immutable already-converted response for this exact sale/key.
  -- Require every original reservation's durable consumption event so a
  -- caller cannot turn an expired or partially finalized hold into success.
  if p_order.status='converted_to_sale'
     and p_order.pos_conversion_status='completed'
     and p_order.converted_sale_id=p_sale_id
     and p_order.stock_reservation_status='consumed'
     and p_order.stock_reservation_phase is null
     and p_order.stock_reservation_expires_at is null
     and p_order.fulfillment_hold_expires_at is null then
    select count(*) into v_reservation_count
      from public.ecommerce_order_inventory_reservations r
     where r.license_id=p_order.license_id and r.order_id=p_order.id;
    select count(*) into v_consumed_event_count
      from public.ecommerce_order_inventory_reservations r
      join public.ecommerce_order_inventory_reservation_events e
        on e.reservation_id=r.id and e.order_id=r.order_id and e.license_id=r.license_id
       and e.transition='consumed'
       and e.idempotency_key='ecommerce:consume:'||p_sale_id||':'||r.id::text
     where r.license_id=p_order.license_id and r.order_id=p_order.id
       and r.status='consumed'
       and r.metadata->>'finalizationKey'='ecommerce:consume:'||p_sale_id||':'||r.id::text;
    return v_reservation_count>0
      and v_reservation_count=v_consumed_event_count
      and not exists(select 1 from public.ecommerce_order_inventory_reservations r
        where r.license_id=p_order.license_id and r.order_id=p_order.id and r.status='reserved');
  end if;

  return false;
end;
$function$;
revoke all on function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) from public, anon, authenticated, service_role;

create function private.pos_ecom_legacy_completion_projection_valid_v1(
  p_old public.ecommerce_orders, p_new public.ecommerce_orders
) returns boolean language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_marker private.pos_ecom_legacy_sale_completion_tx_v1%rowtype;
  v_proof jsonb;
  v_reservation_count bigint;
  v_consumed_event_count bigint;
begin
  select * into v_marker from private.pos_ecom_legacy_sale_completion_tx_v1 m
   where m.transaction_id=pg_current_xact_id()
     and m.license_id=p_old.license_id and m.order_id=p_old.id;
  if not found then return false; end if;
  v_proof := private.pos_ecom_existing_sale_proof_v1(p_old);
  if v_proof is null
     or v_proof->>'saleId' is distinct from v_marker.sale_id
     or v_proof->>'operationId' is distinct from v_marker.operation_id::text
     or v_proof->>'actorKey' is distinct from v_marker.actor_key
     or v_proof->>'deviceRef' is distinct from v_marker.device_id::text
     or p_old.pos_claim_token is distinct from v_marker.claim_token
     or p_old.pos_claim_actor_ref is distinct from v_marker.device_id::text
     or p_old.pos_conversion_actor_ref is distinct from v_marker.device_id::text
     or p_old.pos_conversion_attempt_id is distinct from v_marker.attempt_id
     or p_old.pos_conversion_sale_id is distinct from v_marker.sale_id
     or p_old.pos_conversion_key is distinct from v_marker.conversion_key
     or p_old.pos_financial_review_generation is not null
     or p_old.pos_financial_review is not null then
    return false;
  end if;

  -- The established AFTER conversion trigger consumes the live fulfillment
  -- hold and updates the order's reservation summary in a nested UPDATE.
  -- Accept only that exact second projection after every original reservation
  -- has the corresponding server-created consumed event. Expired legacy holds
  -- never enter this path and remain expired during reconciliation.
  if p_old.status='converted_to_sale'
     and p_old.pos_conversion_status='completed'
     and p_old.converted_sale_id=v_marker.sale_id
     and p_old.stock_reservation_status='reserved'
     and p_new.status=p_old.status
     and p_new.pos_conversion_status=p_old.pos_conversion_status
     and p_new.converted_sale_id=p_old.converted_sale_id
     and p_new.converted_at is not distinct from p_old.converted_at
     and p_old.stock_reservation_phase='fulfillment'
     and p_old.fulfillment_hold_expires_at>now()
     and p_new.stock_reservation_status='consumed'
     and p_new.stock_reservation_expires_at is null
     and p_new.stock_reservation_phase is null
     and p_new.fulfillment_hold_expires_at is null
     and (to_jsonb(p_new)-array['public_order_code','stock_reservation_status',
       'stock_reservation_expires_at','stock_reservation_phase','fulfillment_hold_expires_at','updated_at'])
       =(to_jsonb(p_old)-array['public_order_code','stock_reservation_status',
       'stock_reservation_expires_at','stock_reservation_phase','fulfillment_hold_expires_at','updated_at']) then
    select count(*) into v_reservation_count
      from public.ecommerce_order_inventory_reservations r
     where r.license_id=p_old.license_id and r.order_id=p_old.id;
    select count(*) into v_consumed_event_count
      from public.ecommerce_order_inventory_reservations r
      join public.ecommerce_order_inventory_reservation_events e
        on e.reservation_id=r.id and e.order_id=r.order_id and e.license_id=r.license_id
       and e.transition='consumed'
       and e.idempotency_key='ecommerce:consume:'||v_marker.sale_id||':'||r.id::text
     where r.license_id=p_old.license_id and r.order_id=p_old.id
       and r.status='consumed' and r.consumed_at=now()
       and r.metadata->>'finalizationKey'='ecommerce:consume:'||v_marker.sale_id||':'||r.id::text;
    return v_reservation_count>0
      and v_reservation_count=v_consumed_event_count
      and not exists(select 1 from public.ecommerce_order_inventory_reservations r
        where r.license_id=p_old.license_id and r.order_id=p_old.id and r.status='reserved');
  end if;

  return p_old.status='accepted'
    and p_old.pos_draft_status='prepared'
    and p_old.pos_conversion_status='reserved'
    and p_new.status='converted_to_sale'
    and p_new.converted_sale_id=v_marker.sale_id
    and p_new.converted_at=now()
    and p_new.pos_conversion_status='completed'
    and p_new.pos_visibility_status='archived'
    and p_new.pos_financial_review_generation is null
    and p_new.pos_financial_review is null
    and (to_jsonb(p_new)-array['public_order_code','status','converted_sale_id','converted_at',
      'pos_conversion_status','pos_visibility_status','updated_at'])
      =(to_jsonb(p_old)-array['public_order_code','status','converted_sale_id','converted_at',
      'pos_conversion_status','pos_visibility_status','updated_at']);
end;
$function$;
revoke all on function private.pos_ecom_legacy_completion_projection_valid_v1(
  public.ecommerce_orders,public.ecommerce_orders
) from public, anon, authenticated, service_role;

-- Recheck durable financial evidence after the established tenant-scoped
-- order FOR UPDATE and before any idempotent success or new lifecycle write.
-- The helper is VOLATILE so a caller that waited on the row lock observes a
-- concurrently committed FIN01/sale at READ COMMITTED.
do $lifecycle_financial_guard_patch$
declare
  v_target record;
  v_oid regprocedure;
  v_definition text;
  v_anchor constant text := $anchor$  if v_order.id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND');
  end if;$anchor$;
  v_guard constant text := $guard$  if private.pos_ecom_order_has_financial_conflict_v1(v_order) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
$guard$;
  v_completion_guard constant text := $guard$  if private.pos_ecom_order_has_financial_conflict_v1(v_order)
     and not private.pos_ecom_legacy_sale_completion_allowed_v1(v_order,p_auth,p_claim_token,
       p_draft_id,p_attempt_id,p_sale_id,p_conversion_key) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
$guard$;
begin
  for v_target in select * from (values
    ('private.ecommerce_admin_claim_pos_draft_authorized_v1(jsonb,uuid,text)', 'e1e597132d90bebd3df4972014a1ec64'),
    ('private.ecommerce_admin_confirm_pos_draft_authorized_v1(jsonb,uuid,uuid,text)', '94b7aec41fcd18e6cf12170d9b4cafc1'),
    ('private.ecommerce_begin_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)', 'b58fdb72d8c6e448518770f403adb251'),
    ('private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)', '6373367f7039384e780804215abcd879'),
    ('public.ecommerce_admin_release_pos_draft(text,text,text,text,uuid,uuid,text)', '8775c45d1fef1ed1f7c58afb9a50727d'),
    ('public.ecommerce_cancel_pos_conversion(text,text,text,text,uuid,uuid,text,text,text,text)', '14b83c1046e16bb821871b6be7df24e2')
  ) as targets(signature, body_md5) loop
    v_oid := v_target.signature::regprocedure;
    v_definition := pg_catalog.pg_get_functiondef(v_oid);
    if (select md5(prosrc) from pg_catalog.pg_proc where oid=v_oid) is distinct from v_target.body_md5
       or pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2
       or pg_catalog.strpos(v_definition,'for update;')=0
       or pg_catalog.strpos(v_definition,'for update;')>pg_catalog.strpos(v_definition,v_anchor) then
      raise exception 'POS_ECOM_LIFECYCLE_FINANCIAL_DEFINITION_DRIFT: %',v_oid;
    end if;
    if v_oid='private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure then
      execute replace(v_definition,v_anchor,v_anchor||v_completion_guard);
    else
      execute replace(v_definition,v_anchor,v_anchor||v_guard);
    end if;
  end loop;
end;
$lifecycle_financial_guard_patch$;

-- Authorize the existing normal cancel only after its original claim and
-- positive sale lookup prove that no sale was committed. The row marker is
-- consumed by the trigger and cannot authorize direct updates or replay.
do $normal_cancel_projection_patch$
declare
  v_oid regprocedure := 'public.ecommerce_cancel_pos_conversion(text,text,text,text,uuid,uuid,text,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  update public.ecommerce_orders
  set pos_conversion_status = 'idle',$anchor$;
  v_patch constant text := $patch$  insert into private.pos_ecom_conversion_cancel_tx_v1(
    transaction_id,license_id,order_id,attempt_id,sale_id,conversion_key,
    conversion_actor_ref,claim_token,actor_key,device_id)
  values(pg_current_xact_id(),v_order.license_id,v_order.id,
    v_order.pos_conversion_attempt_id,v_order.pos_conversion_sale_id,v_order.pos_conversion_key,
    v_order.pos_conversion_actor_ref,p_claim_token,v_auth->>'actor_key',(v_auth->>'device_id')::uuid);
$patch$;
begin
  if cardinality(string_to_array(v_definition,v_anchor))<>2
     or strpos(v_definition,'private.pos_ecom_order_has_financial_conflict_v1(v_order)')=0
     or strpos(v_definition,'v_sale_check := private.ecommerce_pos_sale_lookup_v2(')=0
     or strpos(v_definition,'pos_conversion_status = ''idle''')=0 then
    raise exception 'POS_ECOM_NORMAL_CANCEL_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,v_patch||v_anchor);
end;
$normal_cancel_projection_patch$;

-- Mark only the exact original completion request after the existing RPC has
-- validated its locked claim and the FIN01 proof. The marker is consumed by
-- the ecommerce row guard in this transaction and cannot authorize replay.
do $legacy_completion_marker_patch$
declare
  v_oid regprocedure := 'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_update_anchor constant text := $anchor$  update public.ecommerce_orders$anchor$;
  v_update_patch constant text := $patch$  if private.pos_ecom_legacy_sale_completion_allowed_v1(v_order,p_auth,p_claim_token,
      p_draft_id,p_attempt_id,p_sale_id,p_conversion_key) then
    insert into private.pos_ecom_legacy_sale_completion_tx_v1(
      transaction_id,license_id,order_id,sale_id,operation_id,claim_token,conversion_key,
      attempt_id,actor_key,device_id)
    select pg_current_xact_id(),v_order.license_id,v_order.id,p_sale_id,
      (private.pos_ecom_existing_sale_proof_v1(v_order)->>'operationId')::uuid,
      p_claim_token,p_conversion_key,p_attempt_id,p_auth->>'actor_key',(p_auth->>'device_id')::uuid;
  end if;
$patch$;
  v_cleanup_anchor constant text := $anchor$  where id = v_order.id;$anchor$;
  v_cleanup_patch constant text := $patch$  where id = v_order.id;
  delete from private.pos_ecom_legacy_sale_completion_tx_v1
   where transaction_id=pg_current_xact_id() and license_id=v_order.license_id and order_id=v_order.id;
$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_update_anchor))<>2
     or pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_cleanup_anchor))<>2 then
    raise exception 'POS_ECOM_LEGACY_COMPLETION_MARKER_ANCHOR_DRIFT: update %, cleanup %',
      pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_update_anchor))-1,
      pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_cleanup_anchor))-1;
  end if;
  v_definition:=replace(v_definition,v_update_anchor,v_update_patch||v_update_anchor);
  execute replace(v_definition,v_cleanup_anchor,v_cleanup_patch);
end;
$legacy_completion_marker_patch$;

-- The legacy completion helper catches trigger exceptions. Keep its normal
-- generic error for unrelated failures, while returning the durable financial
-- fence when a protected or sold order caused the rejection.
do $legacy_completion_error_mapping_patch$
declare
  v_oid regprocedure := 'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  when others then
    return private.ecommerce_orders_error_v1(
      'ECOMMERCE_POS_CONVERSION_FAILED',
      'La venta fue registrada, pero no se pudo confirmar el pedido online.'
    );$anchor$;
  v_patch constant text := $patch$  when others then
    if v_order.id is not null
       and private.pos_ecom_order_has_financial_conflict_v1(v_order) then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    return private.ecommerce_orders_error_v1(
      'ECOMMERCE_POS_CONVERSION_FAILED',
      'La venta fue registrada, pero no se pudo confirmar el pedido online.'
    );$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_LEGACY_COMPLETION_ERROR_MAPPING_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,v_patch);
end;
$legacy_completion_error_mapping_patch$;

-- Existing FIN01 writers already acquire the ecommerce row in the fixed
-- K/operation/order sequence. For generationless history, block new writers
-- once a linked sale or terminal/incompatible operation exists. The one
-- current processing operation is allowed only when its exact existing K,
-- sale identity, actor and device match this request.
do $legacy_sale_writer_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb,text,uuid,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$    if v_order.pos_financial_review_generation is not null then$anchor$;
  v_patch constant text := $patch$    if v_order.pos_financial_review_generation is null and (
       exists(select 1 from public.pos_sales s where s.license_id=v_order.license_id
         and (s.ecommerce_order_id=v_order.id or s.id in (p_sale_id,p_local_sale_id)
           or s.local_sale_id in (p_sale_id,p_local_sale_id)))
       or exists(select 1 from public.pos_financial_operations f where f.license_id=v_order.license_id
         and (f.idempotency_key=v_order.pos_conversion_key
           or f.canonical_request #>> '{sale,id}'=v_order.pos_conversion_sale_id)
         and (f.status in ('completed','blocked','conflict')
           or (f.status='processing' and not (p_financial_key in (f.idempotency_key,
             f.legacy_idempotency_key,f.legacy_idempotency_key||':cashier_core')
             and f.verified_actor_key=p_actor_key and f.verified_device_id=p_device_id
             and f.canonical_request #>> '{sale,id}'=p_sale_id))))) then
      raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
        using errcode='P0001',detail='POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1';
    end if;
$patch$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from '6fd2ca76529dd5e6ebc2877f931bee8d'
     or cardinality(string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_LEGACY_SALE_WRITER_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,v_patch||v_anchor);
end;
$legacy_sale_writer_patch$;

create function private.pos_ecom_order_financial_snapshot_v1(
  p_order_id uuid, p_license_id uuid, p_auth jsonb
) returns jsonb language plpgsql stable security definer set search_path = ''
as $function$
declare
  v_order public.ecommerce_orders%rowtype;
  v_proof_order public.ecommerce_orders%rowtype;
  v_operation public.pos_financial_operations%rowtype;
  v_proof jsonb;
  v_claim_state text;
  v_reservation_state text;
  v_financial_state text;
  v_can_pos boolean;
  v_can_reconcile boolean := false;
begin
  select o.* into v_order from public.ecommerce_orders o
   where o.id = p_order_id and o.license_id = p_license_id;
  if v_order.id is null then return null; end if;
  v_can_pos := p_auth->>'actor_type' = 'admin'
    or coalesce((p_auth->'staff_permissions'->>'pos')::boolean, false) is true;

  v_claim_state := case
    when v_order.pos_claim_token is null then 'none'
    when v_order.pos_claim_expires_at > now() then 'active'
    else 'expired' end;
  v_reservation_state := case
    when v_order.stock_reservation_status = 'reserved'
      and ((v_order.stock_reservation_phase = 'fulfillment' and v_order.fulfillment_hold_expires_at > now())
        or (coalesce(v_order.stock_reservation_phase, 'checkout') = 'checkout'
          and v_order.stock_reservation_expires_at > now())) then 'active'
    when v_order.stock_reservation_status = 'reserved' then 'expired'
    else coalesce(v_order.stock_reservation_status, 'not_applicable') end;

  v_proof_order := v_order;
  if v_order.status='converted_to_sale' and v_order.pos_conversion_status='completed'
     and v_order.converted_sale_id=v_order.pos_conversion_sale_id then
    v_proof_order.status := 'accepted';
    v_proof_order.pos_conversion_status := 'reserved';
    v_proof_order.converted_sale_id := null;
  end if;
  v_proof := private.pos_ecom_existing_sale_proof_v1(v_proof_order);
  select f.* into v_operation from public.pos_financial_operations f
   where f.license_id=p_license_id
     and ((v_proof is not null and f.id::text=v_proof->>'operationId')
       or (v_proof is null and (f.idempotency_key=v_order.pos_conversion_key
         or f.canonical_request #>> '{sale,id}'=v_order.pos_conversion_sale_id)))
   order by f.created_at desc limit 1;
  if v_proof is not null then
    v_financial_state := case when v_order.pos_conversion_status = 'completed'
      and v_order.converted_sale_id = v_order.pos_conversion_sale_id
      then 'converted_sale' else 'sale_confirmed_pending_reconciliation' end;
  elsif v_order.pos_financial_review->>'state' = 'review_protected' then
    v_financial_state := 'review_protected';
  elsif v_order.pos_financial_review_generation is not null
     or v_order.pos_financial_review->>'state' in ('cloud_preparing','cloud_active') then
    v_financial_state := 'financial_result_unknown';
  else
    v_financial_state := case
      when v_operation.id is not null and v_operation.status in ('cancelled','failed','aborted') then 'financial_operation_resolved'
      when v_operation.id is not null and v_operation.status in ('processing','blocked','conflict') then 'financial_result_unknown'
      when v_order.pos_conversion_status in ('reserved','completed') then 'financial_result_unknown'
      else 'not_started' end;
  end if;
  v_can_reconcile := v_order.pos_financial_review_generation is null
    and v_order.pos_financial_review is null
    and v_proof is not null
    and v_financial_state = 'sale_confirmed_pending_reconciliation'
    and v_can_pos
    and ((p_auth->>'actor_key'=v_operation.verified_actor_key
      and p_auth->>'device_id'=v_operation.verified_device_id::text)
      or (p_auth->>'actor_type'='admin' and p_auth->>'device_role'='admin'));

  return jsonb_strip_nulls(jsonb_build_object(
    'claimState', v_claim_state,
    'reservationState', v_reservation_state,
    'financialState', v_financial_state,
    'reconciliationAuthorized', v_can_reconcile,
    'reviewProtected', v_order.pos_financial_review->>'state' = 'review_protected',
    'reviewGeneration', v_order.pos_financial_review_generation,
    'reviewProtectedAt', v_order.pos_financial_review->>'protectedAt',
    'conversionState', v_order.pos_conversion_status,
    'operationState', v_operation.status,
    'operationResolved', v_operation.status in ('completed','cancelled','failed','aborted'),
    'saleId', case when v_can_pos and v_proof is not null then v_proof->>'saleId' end,
    'saleFolio', case when v_can_pos and v_proof is not null then v_proof->>'folio' end,
    'financialOperationId', case when v_can_pos and v_proof is not null then v_proof->>'operationId' end,
    'review', case when v_can_pos and v_order.pos_financial_review_generation is not null
      and v_order.pos_financial_review->>'state'='review_protected' then jsonb_build_object(
        'orderId',v_order.id,'ecommerceOrderId',v_order.id,
        'generation',v_order.pos_financial_review_generation,'state','review_protected',
        'financialMode','unknown','protectedAt',v_order.pos_financial_review->>'protectedAt',
        'protectedByActorKey',v_order.pos_financial_review->>'protectedByActorKey',
        'protectedByDeviceRef',v_order.pos_financial_review->>'protectedByDeviceRef',
        'originalConversionAttemptId',v_order.pos_financial_review->>'originalConversionAttemptId',
        'originalConversionSaleId',v_order.pos_financial_review->>'originalConversionSaleId',
        'originalDraftId',v_order.pos_draft_id,'dispatchAuthorized',false,
        'terminalResolutionAuthorized',false,'terminalResolution',null) end,
    'salePaymentStatus', case when v_can_pos and v_proof is not null then (
      select s.payment_status from public.pos_sales s
       where s.license_id = p_license_id and s.id = v_proof->>'saleId') end,
    'saleTotal', case when v_can_pos and v_proof is not null then v_proof->'total' end,
    'evidenceAt', case when v_proof is not null then (
      select f.completed_at from public.pos_financial_operations f
       where f.license_id = p_license_id and f.id::text = v_proof->>'operationId') end
  ));
end;
$function$;
revoke all on function private.pos_ecom_order_financial_snapshot_v1(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;

create function private.pos_ecom_legacy_reconciliation_guard_v1()
returns trigger language plpgsql security definer set search_path = ''
as $function$
declare
  v_proof jsonb;
begin
  if tg_op = 'DELETE' then
    if old.pos_financial_review_generation is null
       and private.pos_ecom_order_blocks_reservation_v1(old) then
      raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.pos_financial_review_generation is null
     and new.pos_financial_review_generation is not null
     and new.pos_financial_review->>'state'='review_protected'
     and new.pos_financial_review->>'financialMode'='unknown'
     and new.pos_financial_review->>'protectedByActorKey' is not null
     and exists (select 1 from private.pos_ecom_review_protection_tx_v1 a
       where a.transaction_id=pg_current_xact_id()
         and a.license_id=old.license_id and a.order_id=old.id
         and a.generation=new.pos_financial_review_generation
         and a.actor_key=new.pos_financial_review->>'protectedByActorKey'
         and a.device_id::text=new.pos_financial_review->>'protectedByDeviceRef')
     and new.pos_cloud_pristine is false
     and (to_jsonb(new)-array['public_order_code','pos_financial_review_generation','pos_financial_review','pos_cloud_pristine'])
       =(to_jsonb(old)-array['public_order_code','pos_financial_review_generation','pos_financial_review','pos_cloud_pristine']) then
    return new;
  end if;
  if old.pos_financial_review_generation is null
     and private.pos_ecom_initial_cloud_authority_write_v1(old,new) then
    return new;
  end if;
  if private.pos_ecom_legacy_completion_projection_valid_v1(old,new) then
    return new;
  end if;
  if private.pos_ecom_normal_cancel_projection_v1(old,new) then
    return new;
  end if;
  if old.pos_financial_review_generation is not null
     or not private.pos_ecom_order_blocks_reservation_v1(old) then
    return new;
  end if;

  -- Local and Shadow ecommerce checkouts still use their established order
  -- finalization. Permit only the existing shadow's accepted -> preparing
  -- projection; no Cloud FIN01 operation or new sale can use this exception.
  if private.pos_ecom_shadow_conversion_sale_v1(old)
     and private.pos_ecom_fulfillment_advance_projection_v1(old,new) then
    return new;
  end if;

  -- A previously reconciled sale may advance through its normal fulfillment
  -- state machine. This projection cannot change the sale, payment, stock
  -- reservation, POS claim or conversion identity.
  if old.status='converted_to_sale'
     and old.pos_conversion_status='completed'
     and old.converted_sale_id=old.pos_conversion_sale_id
     and private.pos_ecom_existing_sale_proof_v1(old) is not null
     and new.status=old.status
     and new.pos_conversion_status=old.pos_conversion_status
     and new.converted_sale_id=old.converted_sale_id
     and ((new.fulfillment_status in ('completed','cancelled')
         and new.pos_visibility_status='archived')
       or (new.fulfillment_status not in ('completed','cancelled')
         and new.pos_visibility_status is not distinct from old.pos_visibility_status))
     and new.fulfillment_status in ('preparing','ready','out_for_delivery','completed','cancelled')
     and new.fulfillment_version=old.fulfillment_version+1
     and new.fulfillment_updated_at=now()
     and ((new.fulfillment_status='cancelled'
         and new.cancelled_at is not distinct from coalesce(old.cancelled_at,now()))
       or (new.fulfillment_status<>'cancelled'
         and new.cancelled_at is not distinct from old.cancelled_at))
     and new.updated_at=now()
     and (to_jsonb(new)-array['public_order_code','fulfillment_status','fulfillment_version',
       'fulfillment_updated_at','public_status_message','cancelled_at','pos_visibility_status','updated_at'])
       =(to_jsonb(old)-array['public_order_code','fulfillment_status','fulfillment_version',
       'fulfillment_updated_at','public_status_message','cancelled_at','pos_visibility_status','updated_at']) then
    return new;
  end if;

  if new.status = 'converted_to_sale'
     and new.converted_sale_id = old.pos_conversion_sale_id
     and new.pos_conversion_status = 'completed'
     and new.pos_visibility_status = 'archived'
     and new.converted_at = now()
     and new.pos_financial_review_generation is null
     and new.pos_financial_review is null
     and private.pos_ecom_reconciliation_audit_valid_v1(old, old.pos_conversion_sale_id,
       (select a.operation_id from private.pos_ecom_sale_reconciliation_audit_v1 a
         where a.license_id=old.license_id and a.order_id=old.id
           and a.sale_id=old.pos_conversion_sale_id and a.transaction_id=pg_current_xact_id()
         limit 1), true) then
    v_proof := private.pos_ecom_existing_sale_proof_v1(old);
    if ((v_proof is not null
         and private.pos_ecom_reconciliation_audit_valid_v1(old, v_proof->>'saleId',
           (v_proof->>'operationId')::uuid, true))
       or private.pos_ecom_shadow_conversion_sale_v1(old))
       and (to_jsonb(new) - array['public_order_code','status','converted_sale_id','converted_at',
         'pos_conversion_status','pos_visibility_status','updated_at'])
         = (to_jsonb(old) - array['public_order_code','status','converted_sale_id','converted_at',
         'pos_conversion_status','pos_visibility_status','updated_at']) then
      return new;
    end if;
  end if;

  if row(new.status,new.fulfillment_status,new.fulfillment_version,new.fulfillment_updated_at,
      new.pos_visibility_status,new.payment_status,new.payment_method,new.total,new.currency,
      new.converted_sale_id,new.converted_at,new.pos_draft_status,new.pos_draft_id,
      new.pos_claim_token,new.pos_claim_request_key,new.pos_claimed_at,new.pos_claim_expires_at,
      new.pos_claim_actor_type,new.pos_claim_actor_ref,new.pos_draft_prepared_at,
      new.pos_conversion_status,new.pos_conversion_attempt_id,new.pos_conversion_sale_id,
      new.pos_conversion_key,new.pos_conversion_actor_ref,new.pos_conversion_started_at,
      new.pos_financial_review_generation,new.pos_financial_review,new.stock_reservation_status,
      new.stock_reservation_phase,new.stock_reservation_expires_at,new.fulfillment_hold_expires_at)
     is distinct from
     row(old.status,old.fulfillment_status,old.fulfillment_version,old.fulfillment_updated_at,
      old.pos_visibility_status,old.payment_status,old.payment_method,old.total,old.currency,
      old.converted_sale_id,old.converted_at,old.pos_draft_status,old.pos_draft_id,
      old.pos_claim_token,old.pos_claim_request_key,old.pos_claimed_at,old.pos_claim_expires_at,
      old.pos_claim_actor_type,old.pos_claim_actor_ref,old.pos_draft_prepared_at,
      old.pos_conversion_status,old.pos_conversion_attempt_id,old.pos_conversion_sale_id,
      old.pos_conversion_key,old.pos_conversion_actor_ref,old.pos_conversion_started_at,
      old.pos_financial_review_generation,old.pos_financial_review,old.stock_reservation_status,
      old.stock_reservation_phase,old.stock_reservation_expires_at,old.fulfillment_hold_expires_at) then
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;
revoke all on function private.pos_ecom_legacy_reconciliation_guard_v1()
  from public, anon, authenticated, service_role;
create trigger ac_pos_ecom_legacy_reconciliation_guard_v1
  before update or delete on public.ecommerce_orders
  for each row execute function private.pos_ecom_legacy_reconciliation_guard_v1();

-- Add a transaction-scoped marker only at the exact initial generation bind
-- in the installed Cloud RPCs. Their auth, K/H checks, live-reservation checks
-- and order-row locks remain the authority; this marker only lets the row
-- trigger recognize that exact already-authorized projection.
do $initial_cloud_authority_patch$
declare
  v_prepare_oid regprocedure:='public.ecommerce_prepare_pos_cloud_authority_v1(text,text,text,text,uuid)'::regprocedure;
  v_acquire_oid regprocedure:='public.ecommerce_acquire_pos_cloud_authority_v1(text,text,text,text,uuid,text,text,jsonb,text)'::regprocedure;
  v_prepare_definition text:=pg_get_functiondef(v_prepare_oid);
  v_acquire_definition text:=pg_get_functiondef(v_acquire_oid);
  v_prepare_before constant text:=$anchor$  update public.ecommerce_orders set pos_financial_review_generation=v_generation,
    pos_financial_review=jsonb_build_object('state','cloud_preparing',$anchor$;
  v_acquire_before constant text:=$anchor$  update public.ecommerce_orders set pos_financial_review_generation=v_generation,
    pos_financial_review=jsonb_build_object('state','cloud_active',$anchor$;
  v_prepare_after constant text:=$anchor$    where id=p_order_id and license_id=v_license;
  return jsonb_build_object('success',true,'idempotent',false,'state','cloud_preparing',$anchor$;
  v_acquire_after constant text:=$anchor$    where id=p_order_id and license_id=v_license;
  return jsonb_build_object('success',true,'idempotent',false,'generation',v_generation,$anchor$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_prepare_oid) is distinct from '8d29d7a66ca2f10312bf65454e6f0c0c'
     or cardinality(string_to_array(v_prepare_definition,v_prepare_before))<>2
     or cardinality(string_to_array(v_prepare_definition,v_prepare_after))<>2
     or (select md5(prosrc) from pg_proc where oid=v_acquire_oid) is distinct from '9b8088fbb06af57c1ded1dc34b4e0031'
     or cardinality(string_to_array(v_acquire_definition,v_acquire_before))<>2
     or cardinality(string_to_array(v_acquire_definition,v_acquire_after))<>2 then
    raise exception 'POS_ECOM_INITIAL_CLOUD_AUTHORITY_DEFINITION_DRIFT';
  end if;
  v_prepare_definition:=replace(v_prepare_definition,v_prepare_before,$patch$  insert into private.pos_ecom_initial_cloud_authority_tx_v1(
    transaction_id,license_id,order_id,generation,target_state,actor_key,device_id,attempt_id,sale_id,conversion_key)
  values(pg_current_xact_id(),v_license,p_order_id,v_generation,'cloud_preparing',v_actor,v_device,v_attempt,v_draft,v_key);
$patch$||v_prepare_before);
  v_prepare_definition:=replace(v_prepare_definition,v_prepare_after,$patch$    where id=p_order_id and license_id=v_license;
  delete from private.pos_ecom_initial_cloud_authority_tx_v1
   where transaction_id=pg_current_xact_id() and license_id=v_license and order_id=p_order_id;
  return jsonb_build_object('success',true,'idempotent',false,'state','cloud_preparing',$patch$);
  execute v_prepare_definition;

  v_acquire_definition:=replace(v_acquire_definition,v_acquire_before,$patch$  insert into private.pos_ecom_initial_cloud_authority_tx_v1(
    transaction_id,license_id,order_id,generation,target_state,actor_key,device_id,attempt_id,sale_id,conversion_key,
    financial_key,request_hash,request_digest,operation_type)
  values(pg_current_xact_id(),v_license,p_order_id,v_generation,'cloud_active',v_actor,v_device,v_attempt,v_draft,v_key,
    p_financial_key,p_request_hash,v_digest,p_operation_type);
$patch$||v_acquire_before);
  v_acquire_definition:=replace(v_acquire_definition,v_acquire_after,$patch$    where id=p_order_id and license_id=v_license;
  delete from private.pos_ecom_initial_cloud_authority_tx_v1
   where transaction_id=pg_current_xact_id() and license_id=v_license and order_id=p_order_id;
  return jsonb_build_object('success',true,'idempotent',false,'generation',v_generation,$patch$);
  execute v_acquire_definition;
end;
$initial_cloud_authority_patch$;

-- The reservation-expiry exception is still a positive-sale-only lifecycle
-- completion. It does not mark or recreate old reservation rows.
do $reservation_guard_patch$
declare
  v_oid regprocedure := 'private.ecommerce_require_fulfillment_reservation_trigger()'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$    if old.stock_reservation_status = 'expired'
       and not exists(select 1 from public.ecommerce_order_inventory_reservations r$anchor$;
  v_patch text := $patch$    if old.pos_financial_review_generation is null
       and old.pos_financial_review is null
       and old.stock_reservation_status = 'expired'
       and not exists(select 1 from public.ecommerce_order_inventory_reservations r
         where r.license_id=old.license_id and r.order_id=old.id and r.status='reserved')
       and new.pos_financial_review_generation is null and new.pos_financial_review is null
       and new.status='converted_to_sale' and new.pos_conversion_status='completed'
       and new.converted_sale_id=old.pos_conversion_sale_id
       and private.pos_ecom_order_blocks_reservation_v1(old)
       and private.pos_ecom_reconciliation_audit_valid_v1(old, old.pos_conversion_sale_id,
         (select a.operation_id from private.pos_ecom_sale_reconciliation_audit_v1 a
           where a.license_id=old.license_id and a.order_id=old.id and a.sale_id=old.pos_conversion_sale_id
             and a.transaction_id=pg_current_xact_id() limit 1), true) then
      v_cloud_sale_proof := private.pos_ecom_existing_sale_proof_v1(old);
      if v_cloud_sale_proof is not null
         and v_cloud_sale_proof->>'inventoryDisposition'='sale_effects_applied_reservation_expired'
         and private.pos_ecom_reconciliation_audit_valid_v1(old, v_cloud_sale_proof->>'saleId',
           (v_cloud_sale_proof->>'operationId')::uuid, true) then
        return new;
      end if;
    end if;
$patch$;
  v_post_sale_anchor constant text := $post_sale_anchor$  if not v_operational_transition then return new; end if;$post_sale_anchor$;
  v_post_sale_patch constant text := $post_sale_patch$  if private.pos_ecom_shadow_conversion_sale_v1(old)
     and private.pos_ecom_fulfillment_advance_projection_v1(old,new) then
    return new;
  end if;
  if old.status='converted_to_sale'
     and old.pos_conversion_status='completed'
     and old.converted_sale_id=old.pos_conversion_sale_id
     and new.status=old.status and new.pos_conversion_status=old.pos_conversion_status
     and new.converted_sale_id=old.converted_sale_id
     and new.fulfillment_status is distinct from old.fulfillment_status
     and private.pos_ecom_existing_sale_proof_v1(old) is not null then
    return new;
  end if;
$post_sale_patch$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from '9f42434c84dd6887c4758f7d1621dec2'
     or cardinality(string_to_array(v_definition, v_anchor)) <> 2 then
    raise exception 'POS_ECOM_RESERVATION_GUARD_DEFINITION_DRIFT';
  end if;
  v_definition := replace(v_definition, v_anchor, v_patch || v_anchor);
  if cardinality(string_to_array(v_definition,v_post_sale_anchor)) <> 2 then
    raise exception 'POS_ECOM_POST_SALE_FULFILLMENT_ANCHOR_DRIFT';
  end if;
  execute replace(v_definition,v_post_sale_anchor,v_post_sale_patch||v_post_sale_anchor);
end;
$reservation_guard_patch$;

create function public.ecommerce_reconcile_pos_financial_sale_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_order_id uuid
) returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare
  v_auth jsonb;
  v_license_id uuid;
  v_observed public.ecommerce_orders%rowtype;
  v_order public.ecommerce_orders%rowtype;
  v_proof_order public.ecommerce_orders%rowtype;
  v_operation public.pos_financial_operations%rowtype;
  v_proof jsonb;
  v_key text;
  v_expected_sale_id text;
  v_resolver_kind text;
  v_changed boolean := false;
begin
  v_auth := private.ecommerce_pos_draft_authorize_v1(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_reconcile_pos_financial_sale_v1');
  if coalesce((v_auth->>'success')::boolean, false) is false then return v_auth; end if;
  v_license_id := (v_auth->>'license_id')::uuid;

  -- This non-locking read only discovers the exact server-recorded key; all
  -- predicates are repeated after locks. Never take the order lock first.
  select o.* into v_observed from public.ecommerce_orders o
   where o.license_id=v_license_id and o.id=p_order_id;
  if v_observed.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_observed.pos_financial_review_generation is not null
     or v_observed.pos_financial_review is not null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  v_key := v_observed.pos_conversion_key;
  v_expected_sale_id := v_observed.pos_conversion_sale_id;
  if nullif(v_key,'') is null or nullif(v_expected_sale_id,'') is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  perform private.lock_financial_operation_v1(v_license_id,v_key);
  select * into v_operation from public.pos_financial_operations f
   where f.license_id=v_license_id and f.idempotency_key=v_key for update;
  select * into v_order from public.ecommerce_orders o
   where o.license_id=v_license_id and o.id=p_order_id for update;
  if v_order.id is null or v_operation.id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  -- Do not grant financial authority from a later review generation. The
  -- financial proof uses the original order identity and FIN01 receipt only.
  if v_order.pos_conversion_key is distinct from 'ecommerce:'||v_order.id::text
     or v_order.pos_conversion_sale_id is distinct from 'ecom-'||v_order.id::text
     or v_order.pos_draft_id is distinct from v_order.pos_conversion_sale_id
     or nullif(v_order.pos_conversion_attempt_id,'') is null
     or v_order.pos_conversion_actor_ref is null
     or v_order.pos_claim_actor_ref is distinct from v_order.pos_conversion_actor_ref
     or v_order.pos_conversion_status not in ('reserved','completed')
     or v_order.pos_financial_review_generation is not null
     or v_order.pos_financial_review is not null
     or v_operation.status is distinct from 'completed'
     or v_operation.operation_type not in ('sale.cashier_inventory','sale.credit')
     or v_operation.idempotency_key is distinct from v_key
     or v_operation.canonical_request #>> '{sale,id}' is distinct from v_expected_sale_id
     or v_operation.verified_device_id::text is distinct from v_order.pos_conversion_actor_ref then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  if v_auth->>'actor_key' = v_operation.verified_actor_key
     and v_auth->>'device_id' = v_operation.verified_device_id::text then
    v_resolver_kind := 'original_actor';
  elsif v_auth->>'actor_type' = 'admin' and v_auth->>'device_role' = 'admin' then
    v_resolver_kind := 'admin_cross_device';
  else
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_DRAFT_PERMISSION_DENIED');
  end if;

  perform 1 from public.pos_sales s where s.license_id=v_license_id
    and s.id=v_expected_sale_id for update;
  v_proof_order := v_order;
  if v_order.status='converted_to_sale' and v_order.pos_conversion_status='completed'
     and v_order.converted_sale_id=v_expected_sale_id then
    v_proof_order.status := 'accepted';
    v_proof_order.pos_conversion_status := 'reserved';
    v_proof_order.converted_sale_id := null;
    if v_order.pos_financial_review->>'state'='cloud_sale_confirmed' then
      v_proof_order.pos_financial_review := v_order.pos_financial_review||jsonb_build_object(
        'state','review_protected','terminalResolution',null);
    end if;
  end if;
  v_proof := private.pos_ecom_review_cloud_proof_v1(v_proof_order,v_key,v_operation.request_hash);
  if v_proof is null or v_proof->>'saleId' is distinct from v_expected_sale_id
     or v_proof->>'operationId' is distinct from v_operation.id::text then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  if v_order.pos_conversion_status='completed'
     and v_order.status='converted_to_sale'
     and v_order.converted_sale_id=v_expected_sale_id then
    return jsonb_build_object('success',true,'changed',false,'idempotent',true,
      'contractVersion',1,'orderId',v_order.id,'orderStatus',v_order.status,
      'conversionStatus','completed','convertedSaleId',v_expected_sale_id,
      'saleFolio',v_proof->>'folio','financialOperationId',v_operation.id,
      'reviewGeneration',v_order.pos_financial_review_generation,
      'inventoryDisposition',v_proof->>'inventoryDisposition');
  end if;
  if v_order.status is distinct from 'accepted'
     or v_order.pos_draft_status is distinct from 'prepared'
     or v_order.pos_conversion_status is distinct from 'reserved'
     or v_order.converted_sale_id is not null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  -- Insert before UPDATE so guards can require transaction-scoped audit.
  -- Any failed proof/update raises and rolls this row back with the statement.
  insert into private.pos_ecom_sale_reconciliation_audit_v1(
    transaction_id,license_id,order_id,sale_id,operation_id,original_attempt_id,
    original_actor_key,original_device_id,resolver_actor_key,resolver_device_id,
    resolver_kind,review_generation,proof_kind)
  values(pg_current_xact_id(),v_license_id,v_order.id,v_expected_sale_id,v_operation.id,
    v_order.pos_conversion_attempt_id,v_operation.verified_actor_key,v_operation.verified_device_id,
    v_auth->>'actor_key',(v_auth->>'device_id')::uuid,v_resolver_kind,
    null,'legacy_generationless');

  update public.ecommerce_orders
     set status='converted_to_sale',converted_sale_id=v_expected_sale_id,converted_at=now(),
         pos_conversion_status='completed',pos_visibility_status='archived',updated_at=now(),
         pos_financial_review=case when pos_financial_review_generation is null then null
           else pos_financial_review||jsonb_build_object('state','cloud_sale_confirmed','terminalResolution',v_proof) end
   where license_id=v_license_id and id=v_order.id;
  v_changed := true;

  insert into public.ecommerce_order_events(order_id,portal_id,license_id,event_type,
    actor_type,actor_ref,message,payload)
  values(v_order.id,v_order.portal_id,v_license_id,'order_converted_to_pos_sale',
    v_auth->>'actor_type',coalesce(nullif(v_auth->>'staff_user_id',''),v_auth->>'device_id'),
    'Venta existente conciliada con el pedido en línea.',
    jsonb_build_object('saleId',v_expected_sale_id,'saleFolio',v_proof->>'folio',
      'financialOperationId',v_operation.id,'resolutionKind',v_resolver_kind,
      'inventoryDisposition',v_proof->>'inventoryDisposition'));
  perform private.broadcast_ecommerce_order_change_v1(v_license_id,v_order.id,
    'converted_to_sale','order_converted_to_pos_sale');
  return jsonb_build_object('success',true,'changed',v_changed,'idempotent',false,
    'contractVersion',1,'orderId',v_order.id,'orderStatus','converted_to_sale',
    'conversionStatus','completed','convertedSaleId',v_expected_sale_id,
    'saleFolio',v_proof->>'folio','financialOperationId',v_operation.id,
    'reviewGeneration',v_order.pos_financial_review_generation,
    'inventoryDisposition',v_proof->>'inventoryDisposition');
exception when sqlstate 'P0001' then
  return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
when unique_violation then
  return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
when others then
  return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_ACTION_FAILED');
end;
$function$;
alter function public.ecommerce_reconcile_pos_financial_sale_v1(text,text,text,text,uuid) owner to postgres;
revoke all on function public.ecommerce_reconcile_pos_financial_sale_v1(text,text,text,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_reconcile_pos_financial_sale_v1(text,text,text,text,uuid)
  to anon, authenticated, service_role;

-- Refuse reservations while the serialized order row still carries any exact
-- financial, protection or conversion conflict. The private worker repeats
-- this check after obtaining the same row lock as the public RPC.
do $revalidation_patch$
declare
  v_private_oid regprocedure := 'private.ecommerce_revalidate_order_stock_for_fulfillment(uuid,uuid,timestamptz,text,text)'::regprocedure;
  v_public_oid regprocedure := 'public.ecommerce_admin_revalidate_order_stock(text,text,text,uuid,text)'::regprocedure;
  v_private_definition text := pg_get_functiondef(v_private_oid);
  v_public_definition text := pg_get_functiondef(v_public_oid);
  v_private_anchor constant text := $anchor$  if v_order.id is null or v_order.stock_reservation_status <> 'expired' then
    raise exception 'ECOMMERCE_RESERVATION_REVALIDATION_REQUIRED' using errcode = 'P0001';
  end if;$anchor$;
  v_private_insert constant text := E'\n  if private.pos_ecom_order_blocks_reservation_v1(v_order) then\n    raise exception ''ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'' using errcode = ''P0001'';\n  end if;';
  v_public_anchor constant text := $anchor$  if v_order.status not in ('accepted', 'preparing', 'ready') or v_order.stock_reservation_status <> 'expired' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_RESERVATION_REVALIDATION_REQUIRED');
  end if;$anchor$;
  v_public_insert constant text := E'\n  if private.pos_ecom_order_blocks_reservation_v1(v_order) then\n    return private.ecommerce_orders_error_v1(''ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'');\n  end if;';
begin
  if (select md5(prosrc) from pg_proc where oid=v_private_oid) is distinct from 'd95393b2af9ac72dd7b05c984d615f3c'
     or cardinality(string_to_array(v_private_definition,v_private_anchor))<>2
     or (select md5(prosrc) from pg_proc where oid=v_public_oid) is distinct from '6006a327a1d9abdc67388b1e4d208e8b'
     or cardinality(string_to_array(v_public_definition,v_public_anchor))<>2 then
    raise exception 'POS_ECOM_REVALIDATION_DEFINITION_DRIFT';
  end if;
  v_private_definition := replace(v_private_definition,v_private_anchor,v_private_anchor||v_private_insert);
  execute v_private_definition;

  v_public_definition := replace(v_public_definition,v_public_anchor,v_public_anchor||v_public_insert);
  if cardinality(string_to_array(v_public_definition,
       $anchor$  if SQLERRM = 'ECOMMERCE_INSUFFICIENT_STOCK' then$anchor$)) <> 2 then
    raise exception 'POS_ECOM_REVALIDATION_ERROR_MAPPING_DRIFT';
  end if;
  v_public_definition := replace(v_public_definition,
    $anchor$  if SQLERRM = 'ECOMMERCE_INSUFFICIENT_STOCK' then$anchor$,
    $patch$  if SQLERRM = 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if SQLERRM = 'ECOMMERCE_INSUFFICIENT_STOCK' then$patch$);
  execute v_public_definition;
end;
$revalidation_patch$;

-- Safe projection for inbox summary and detail. Only the existing private
-- snapshot and already authorized inbox RPC receive it; no K/H or token.
do $snapshot_patch$
declare
  v_oid regprocedure := 'private.ecommerce_order_pos_snapshot_v1(uuid,uuid,jsonb)'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$    'stockReservation', jsonb_strip_nulls(jsonb_build_object($anchor$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from 'b4bbacb3e899255fb8c2170a3dbf6fa4'
     or cardinality(string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_FINANCIAL_SNAPSHOT_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,$patch$    'financialStatus', private.pos_ecom_order_financial_snapshot_v1(v_order.id,v_order.license_id,p_auth),
    'stockReservation', jsonb_strip_nulls(jsonb_build_object($patch$);
end;
$snapshot_patch$;

do $inbox_list_patch$
declare
  v_oid regprocedure := 'public.ecommerce_admin_list_orders(text,text,text,text,text,integer,integer)'::regprocedure;
  v_definition text := pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$    'paymentStatus', payment_status, 'posConversionStatus', pos_conversion_status, 'posVisibilityStatus', pos_visibility_status$anchor$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from '4ad9f533fbb0f501d76786a3b3551582'
     or cardinality(string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_ADMIN_LIST_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,$patch$    'paymentStatus', payment_status, 'posConversionStatus', pos_conversion_status, 'posVisibilityStatus', pos_visibility_status,
    'financialStatus', private.pos_ecom_order_financial_snapshot_v1(id,v_license_id,v_auth)$patch$);
end;
$inbox_list_patch$;

commit;
