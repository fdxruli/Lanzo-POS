begin;

-- POS-ECOM-RECOVERY-PR-A / Cloud review, terminal proof and successor authority history.
-- Historical holds remain protected; enrollment stays disabled by default.
-- No historical backfill and no claim of exclusion for disconnected legacy Local writers.
set local lock_timeout = '5s';

alter table public.ecommerce_orders
  add column pos_financial_review_generation uuid,
  add column pos_financial_review jsonb,
  add column pos_cloud_pristine boolean not null default false,
  add constraint ecommerce_orders_financial_review_v1_check check (
    (pos_financial_review_generation is null and pos_financial_review is null)
    or (pos_financial_review_generation is not null and (
      jsonb_typeof(pos_financial_review) = 'object'
      and pos_financial_review->>'financialMode' in ('unknown','cloud')
      and nullif(pos_financial_review->>'protectedByActorKey', '') is not null
      and nullif(pos_financial_review->>'protectedByDeviceRef', '') is not null
      and nullif(pos_financial_review->>'protectedAt', '') is not null
      and (
        (pos_financial_review->>'state' = 'review_protected'
          and pos_financial_review->>'financialMode' = 'unknown'
          and pos_financial_review->'terminalResolution' = 'null'::jsonb)
        or (pos_financial_review->>'state' in ('cloud_preparing','cloud_closed_before_binding')
          and pos_financial_review->>'financialMode' = 'cloud'
          and pos_financial_review->>'freshCloudProtocol' = 'true'
          and pos_draft_status='prepared' and pos_conversion_status='reserved'
          and status='accepted' and converted_sale_id is null
          and pos_financial_review->>'originalConversionAttemptId'=pos_conversion_attempt_id
          and pos_financial_review->>'originalConversionSaleId'=pos_conversion_sale_id
          and pos_financial_review->>'originalConversionKey'=pos_conversion_key
          and pos_financial_review->>'financialKey' is null
          and pos_financial_review->>'requestHash' is null
          and pos_financial_review->>'requestDigest' is null
          and ((pos_financial_review->>'state'='cloud_preparing' and pos_financial_review->'terminalResolution'='null'::jsonb)
            or (pos_financial_review->>'state'='cloud_closed_before_binding'
              and pos_financial_review #>> '{terminalResolution,kind}'='cloud_closed_before_binding')))
        or (pos_financial_review->>'state' in ('cloud_active','cloud_closed_without_dispatch')
          and pos_financial_review->>'financialMode' = 'cloud'
          and pos_draft_status = 'prepared' and pos_conversion_status = 'reserved'
          and status = 'accepted' and converted_sale_id is null
          and nullif(pos_financial_review->>'financialKey','') is not null
          and pos_financial_review->>'requestHash' ~ '^sha256:[0-9a-f]{64}$'
          and pos_financial_review->>'requestDigest' ~ '^[0-9a-f]{64}$'
          and pos_financial_review->>'originalConversionAttemptId' = pos_conversion_attempt_id
          and pos_financial_review->>'originalConversionSaleId' = pos_conversion_sale_id
          and pos_financial_review->>'originalConversionKey' = pos_conversion_key
          and ((pos_financial_review->>'state' = 'cloud_active'
            and pos_financial_review->'terminalResolution' = 'null'::jsonb)
            or (pos_financial_review->>'state' = 'cloud_closed_without_dispatch'
              and pos_financial_review #>> '{terminalResolution,kind}' = 'cloud_closed_without_dispatch')))
        or (pos_financial_review->>'state' = 'cloud_sale_confirmed'
          and jsonb_typeof(pos_financial_review->'terminalResolution') = 'object'
          and pos_financial_review #>> '{terminalResolution,kind}' = 'cloud_sale_confirmed'
          and pos_conversion_status = 'completed' and status = 'converted_to_sale'
          and converted_sale_id = pos_conversion_sale_id
          and converted_sale_id = pos_financial_review #>> '{terminalResolution,saleId}')
      )
    ) is true)
  );

-- The existing (license_id,id) and conversion-key indexes cover deterministic
-- identities. Index the two historical sale aliases so ordinary POS recovery
-- does not have to scan all ecommerce orders for the license.
create index ix_ecommerce_orders_license_pos_draft_id_review_v1
  on public.ecommerce_orders(license_id, pos_draft_id) where pos_draft_id is not null;
create index ix_ecommerce_orders_license_pos_conversion_sale_id_review_v1
  on public.ecommerce_orders(license_id, pos_conversion_sale_id) where pos_conversion_sale_id is not null;

create unique index ix_ecommerce_orders_license_review_generation_v1
  on public.ecommerce_orders(license_id,pos_financial_review_generation)
  where pos_financial_review_generation is not null;

-- No license is enrolled by this migration. This private admission switch
-- is not a client feature flag; an explicit future rollout must establish
-- Local/legacy compatibility before enrolling any production license.
create table private.pos_ecom_cloud_authority_enrollment_v1 (
  license_id uuid primary key references public.licenses(id),
  enrolled_at timestamptz not null default now()
);
alter table private.pos_ecom_cloud_authority_enrollment_v1 enable row level security;
revoke all on private.pos_ecom_cloud_authority_enrollment_v1 from public,anon,authenticated,service_role;

-- Ephemeral server-owned authorization, analogous to the FIN01 v2
-- admission context. No financial outcomes, no second ledger. No order FK:
-- inserting the context must not acquire an order lock before FIN01/cash.
create table private.pos_ecom_cloud_dispatch_context_v1 (
  transaction_id xid8 not null,
  license_id uuid not null,
  order_id uuid not null,
  generation uuid not null,
  actor_key text not null,
  device_id uuid not null,
  financial_key text not null,
  request_hash text not null,
  operation_type text not null check (operation_type in ('sale.cashier_inventory','sale.credit')),
  primary key (transaction_id,license_id,order_id)
);
alter table private.pos_ecom_cloud_dispatch_context_v1 enable row level security;
revoke all on private.pos_ecom_cloud_dispatch_context_v1 from public,anon,authenticated,service_role;

-- A successor may replace the current order pointer only after a terminal
-- no-dispatch proof. Keep the completed authority identity outside the live
-- row so callbacks from an older generation remain auditable. This records
-- authority metadata only; FIN01 remains the sole financial ledger.
create table private.pos_ecom_cloud_authority_history_v1 (
  license_id uuid not null,
  order_id uuid not null,
  generation uuid not null,
  state text not null check (state in ('cloud_closed_before_binding','cloud_closed_without_dispatch')),
  actor_key text not null,
  device_id uuid not null,
  attempt_id text not null,
  sale_id text not null,
  conversion_key text not null,
  financial_key text,
  request_hash text,
  request_digest text,
  operation_type text,
  terminal_resolution jsonb not null check ((jsonb_typeof(terminal_resolution)='object') is true),
  protected_at timestamptz not null,
  closed_at timestamptz not null,
  archived_at timestamptz not null default now(),
  primary key (license_id,order_id,generation),
  unique (license_id,generation),
  check (((state='cloud_closed_before_binding' and financial_key is null and request_hash is null and request_digest is null and operation_type is null)
    or (state='cloud_closed_without_dispatch' and nullif(financial_key,'') is not null
      and request_hash is not null and request_hash ~ '^sha256:[0-9a-f]{64}$'
      and request_digest is not null and request_digest ~ '^[0-9a-f]{64}$'
      and operation_type in ('sale.cashier_inventory','sale.credit')
      and terminal_resolution->>'operationType'=operation_type
      and terminal_resolution->>'financialKey'=financial_key
      and terminal_resolution->>'requestHash'=request_hash
      and terminal_resolution->>'requestDigest'=request_digest
      and terminal_resolution->>'saleId'=sale_id)) is true),
  check ((terminal_resolution->>'kind'=state and terminal_resolution->>'generation'=generation::text
    and terminal_resolution->>'attemptId'=attempt_id) is true)
);
alter table private.pos_ecom_cloud_authority_history_v1 enable row level security;
revoke all on private.pos_ecom_cloud_authority_history_v1 from public,anon,authenticated,service_role;
create index ix_pos_ecom_cloud_authority_history_order_v1
  on private.pos_ecom_cloud_authority_history_v1(license_id,order_id,archived_at,generation);

create function private.pos_ecom_cloud_authority_history_immutable_v1()
returns trigger language plpgsql set search_path=''
as $function$
begin
  raise exception 'POS_ECOM_CLOUD_AUTHORITY_HISTORY_IMMUTABLE' using errcode='P0001';
end;
$function$;
revoke all on function private.pos_ecom_cloud_authority_history_immutable_v1() from public,anon,authenticated,service_role;
create trigger pos_ecom_cloud_authority_history_immutable_v1
before update or delete on private.pos_ecom_cloud_authority_history_v1
for each row execute function private.pos_ecom_cloud_authority_history_immutable_v1();

-- Sticky provenance: only orders inserted after installation and never
-- previously acquired by POS are eligible. A released legacy claim cannot
-- turn an order pristine again. Existing rows default false; no backfill.
create function private.pos_ecom_cloud_pristine_guard_v1() returns trigger
language plpgsql set search_path = ''
as $function$
begin
  new.pos_cloud_pristine :=
    (case when tg_op='INSERT' then true else old.pos_cloud_pristine end)
    and new.pos_draft_status='none'
    and coalesce(new.pos_conversion_status,'idle')='idle'
    and new.pos_claim_token is null and new.pos_claimed_at is null
    and new.pos_draft_id is null and new.pos_conversion_attempt_id is null
    and new.pos_conversion_sale_id is null and new.pos_conversion_key is null
    and new.converted_sale_id is null and new.pos_financial_review_generation is null;
  return new;
end;
$function$;
revoke all on function private.pos_ecom_cloud_pristine_guard_v1() from public,anon,authenticated,service_role;
create trigger ab_pos_ecom_cloud_pristine_guard_v1 before insert or update
  on public.ecommerce_orders for each row execute function private.pos_ecom_cloud_pristine_guard_v1();

-- Positive evidence and negative closure use separate predicates.
-- The latter is valid ONLY for this exclusively enrolled fresh protocol.
-- Holding the same order row excludes even a not-yet-inserted FIN01 writer.
create function private.pos_ecom_cloud_negative_proof_v1(p_order public.ecommerce_orders)
returns jsonb language plpgsql stable set search_path = ''
as $function$
begin
  if p_order.pos_financial_review_generation is null
     or p_order.pos_financial_review->>'state' is distinct from 'cloud_active'
     or p_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or p_order.pos_financial_review->>'freshCloudProtocol' is distinct from 'true'
     or exists(select 1 from public.pos_financial_operations f
       where f.license_id=p_order.license_id and (
         f.idempotency_key=p_order.pos_financial_review->>'financialKey'
         or (f.operation_type in ('sale.cashier','sale.cashier_inventory','sale.credit')
           and f.canonical_request #>> '{sale,id}'=p_order.pos_conversion_sale_id)))
     or exists(select 1 from public.pos_sales s where s.license_id=p_order.license_id
       and (s.id=p_order.pos_conversion_sale_id or s.local_sale_id=p_order.pos_conversion_sale_id
         or s.ecommerce_order_id=p_order.id))
     or exists(select 1 from public.pos_idempotency_keys k where k.license_id=p_order.license_id
       and k.idempotency_key in (p_order.pos_conversion_key,p_order.pos_financial_review->>'financialKey')) then
    return null;
  end if;
  return jsonb_build_object('kind','cloud_closed_without_dispatch',
    'generation',p_order.pos_financial_review_generation,
    'financialKey',p_order.pos_financial_review->>'financialKey',
    'requestHash',p_order.pos_financial_review->>'requestHash',
    'requestDigest',p_order.pos_financial_review->>'requestDigest',
    'operationType',p_order.pos_financial_review->>'operationType',
    'saleId',p_order.pos_conversion_sale_id,'attemptId',p_order.pos_conversion_attempt_id,
    'closedAt',now());
end;
$function$;
revoke all on function private.pos_ecom_cloud_negative_proof_v1(public.ecommerce_orders) from public,anon,authenticated,service_role;

-- Recompute a closed no-dispatch state before a successor is admitted. A
-- terminal JSON marker alone cannot erase a later FIN01 write, Shadow row,
-- expired claim, or expired/released inventory reservation.
create function private.pos_ecom_cloud_successor_eligible_v1(p_order public.ecommerce_orders)
returns boolean language sql stable set search_path=''
as $function$
  select p_order.pos_financial_review_generation is not null
    and p_order.pos_financial_review->>'state' in ('cloud_closed_before_binding','cloud_closed_without_dispatch')
    and p_order.pos_financial_review->>'financialMode'='cloud'
    and p_order.pos_financial_review->>'freshCloudProtocol'='true'
    and p_order.pos_financial_review #>> '{terminalResolution,kind}'=p_order.pos_financial_review->>'state'
    and p_order.pos_financial_review #>> '{terminalResolution,generation}'=p_order.pos_financial_review_generation::text
    and p_order.pos_financial_review #>> '{terminalResolution,attemptId}'=p_order.pos_conversion_attempt_id
    and ((p_order.pos_financial_review->>'state'='cloud_closed_before_binding'
        and p_order.pos_financial_review->>'financialKey' is null
        and p_order.pos_financial_review->>'requestHash' is null
        and p_order.pos_financial_review->>'requestDigest' is null
        and p_order.pos_financial_review #>> '{terminalResolution,saleId}' is null)
      or (p_order.pos_financial_review->>'state'='cloud_closed_without_dispatch'
        and p_order.pos_financial_review #>> '{terminalResolution,financialKey}'=p_order.pos_financial_review->>'financialKey'
        and p_order.pos_financial_review #>> '{terminalResolution,requestHash}'=p_order.pos_financial_review->>'requestHash'
        and p_order.pos_financial_review #>> '{terminalResolution,requestDigest}'=p_order.pos_financial_review->>'requestDigest'
        and p_order.pos_financial_review #>> '{terminalResolution,operationType}'=p_order.pos_financial_review->>'operationType'
        and p_order.pos_financial_review->>'operationType' in ('sale.cashier_inventory','sale.credit')
        and p_order.pos_financial_review #>> '{terminalResolution,saleId}'=p_order.pos_conversion_sale_id
        and p_order.pos_financial_review #>> '{terminalResolution,closedAt}' is not null
        and p_order.pos_financial_review->>'financialKey'='ecommerce:'||p_order.id::text||':'||p_order.pos_financial_review_generation::text
        and p_order.pos_financial_review->>'financialKey' is not null
        and p_order.pos_financial_review->>'requestHash' ~ '^sha256:[0-9a-f]{64}$'
        and p_order.pos_financial_review->>'requestDigest' ~ '^[0-9a-f]{64}$'))
    and p_order.pos_financial_review->>'originalConversionAttemptId'=p_order.pos_conversion_attempt_id
    and p_order.pos_financial_review->>'originalConversionSaleId'=p_order.pos_conversion_sale_id
    and p_order.pos_financial_review->>'originalConversionKey'=p_order.pos_conversion_key
    and p_order.pos_conversion_sale_id=p_order.pos_draft_id
    and p_order.pos_conversion_key='ecommerce:'||p_order.id::text
    and p_order.status='accepted' and p_order.fulfillment_status='preparing'
    and p_order.pos_draft_status='prepared' and p_order.pos_conversion_status='reserved'
    and p_order.converted_sale_id is null
    and p_order.pos_claim_token is not null and p_order.pos_claim_expires_at>now()
    and p_order.pos_claim_actor_ref=p_order.pos_financial_review->>'protectedByDeviceRef'
    and p_order.pos_conversion_actor_ref=p_order.pos_claim_actor_ref
    and p_order.stock_reservation_status='reserved' and p_order.stock_reservation_phase='fulfillment'
    and p_order.fulfillment_hold_expires_at>now()
    and exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=p_order.license_id and r.order_id=p_order.id and r.status='reserved')
    and not exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=p_order.license_id and r.order_id=p_order.id and r.status is distinct from 'reserved')
    and not exists(select 1 from public.pos_financial_operations f where f.license_id=p_order.license_id
      and (f.idempotency_key=p_order.pos_financial_review->>'financialKey'
        or f.canonical_request #>> '{sale,id}'=p_order.pos_conversion_sale_id))
    and not exists(select 1 from public.pos_idempotency_keys k where k.license_id=p_order.license_id
      and k.idempotency_key in (p_order.pos_conversion_key,p_order.pos_financial_review->>'financialKey'))
    and not exists(select 1 from public.pos_sales s where s.license_id=p_order.license_id
      and (s.id=p_order.pos_conversion_sale_id or s.local_sale_id=p_order.pos_conversion_sale_id
        or s.ecommerce_order_id=p_order.id));
$function$;
revoke all on function private.pos_ecom_cloud_successor_eligible_v1(public.ecommerce_orders)
  from public,anon,authenticated,service_role;

-- Only positive proof, never infer non-dispatch from a missing row.
-- The caller locks K/FIN01, then order, then the already committed sale.
-- The defensive trigger repeats the same proof against the persisted rows;
-- no client-controlled flag, session GUC or generic trigger bypass.
create function private.pos_ecom_review_cloud_proof_v1(
  p_order public.ecommerce_orders, p_financial_key text, p_request_hash text
) returns jsonb
language plpgsql stable set search_path = ''
as $function$
declare
  v_operation public.pos_financial_operations%rowtype;
  v_sale public.pos_sales%rowtype;
  v_charge public.pos_customer_ledger%rowtype;
  v_payment public.pos_customer_ledger%rowtype;
  v_customer_id text;
  v_amount_paid numeric;
  v_cash_paid numeric;
  v_expected_payment_method text;
  v_expected_payment_status text;
  v_expected_cash_movement_count integer;
begin
  if p_order.pos_financial_review_generation is null
     or p_order.pos_financial_review->>'state' not in ('review_protected','cloud_active')
     or (p_order.pos_financial_review->>'state'='cloud_active' and
       (p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
        or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash))
     or p_order.status is distinct from 'accepted'
     or p_order.pos_conversion_status is distinct from 'reserved'
     or p_order.pos_draft_status is distinct from 'prepared'
     or p_order.fulfillment_status is distinct from 'preparing'
     or p_order.converted_sale_id is not null
     or nullif(p_order.pos_conversion_attempt_id, '') is null
     or nullif(p_order.pos_conversion_sale_id, '') is null
     or p_order.pos_draft_id is distinct from p_order.pos_conversion_sale_id
     or p_order.pos_conversion_key is distinct from 'ecommerce:' || p_order.id::text
     or p_order.pos_financial_review->>'originalConversionAttemptId' is distinct from p_order.pos_conversion_attempt_id
     or p_order.pos_financial_review->>'originalConversionSaleId' is distinct from p_order.pos_conversion_sale_id
     or p_order.pos_financial_review->>'originalConversionKey' is distinct from p_order.pos_conversion_key
     or p_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
     or p_order.pos_financial_review->>'requestHash' is distinct from p_request_hash
     or p_order.pos_conversion_actor_ref is distinct from p_order.pos_financial_review->>'protectedByDeviceRef'
     or p_order.pos_claim_actor_ref is distinct from p_order.pos_conversion_actor_ref
     or nullif(p_financial_key, '') is null or p_request_hash is null then
    return null;
  end if;
  select * into v_operation from public.pos_financial_operations f
   where f.license_id = p_order.license_id and f.idempotency_key = p_financial_key;
  if v_operation.id is null or v_operation.status is distinct from 'completed'
     or v_operation.completed_at is null
     or v_operation.operation_type not in ('sale.cashier_inventory','sale.credit')
     or p_order.pos_financial_review->>'operationType' is distinct from v_operation.operation_type
     or v_operation.request_hash is distinct from p_request_hash
     or v_operation.verified_actor_key is distinct from p_order.pos_financial_review->>'protectedByActorKey'
     or v_operation.verified_device_id::text is distinct from p_order.pos_conversion_actor_ref
     or v_operation.canonical_request #>> '{sale,id}' is distinct from p_order.pos_conversion_sale_id
     or (v_operation.canonical_request #>> '{sale,total}')::numeric is distinct from p_order.total
     or v_operation.response_payload->>'success' is distinct from 'true'
     or v_operation.response_payload->>'idempotency_key' is distinct from p_financial_key
     or v_operation.response_payload #>> '{sale,id}' is distinct from p_order.pos_conversion_sale_id
     or v_operation.response_payload #>> '{sale,ecommerce_order_id}' is distinct from p_order.id::text
     or v_operation.response_payload #>> '{sale,source_mode}' is distinct from 'cloud_committed'
     or (v_operation.response_payload #>> '{sale,total}')::numeric is distinct from p_order.total then
    return null;
  end if;
  if v_operation.operation_type='sale.credit' then
    v_customer_id:=nullif(btrim(v_operation.canonical_request->>'customer_id'),'');
    v_amount_paid:=nullif(v_operation.canonical_request #>> '{sale,amount_paid}','')::numeric;
    v_expected_payment_method := case when v_amount_paid=0 then 'credit' else 'mixed_credit' end;
    if v_customer_id is null
       or v_operation.canonical_request #>> '{sale,customer_id}' is distinct from v_customer_id
       or v_amount_paid is null or v_amount_paid<0 or v_amount_paid>=p_order.total
       or (v_operation.canonical_request #>> '{sale,balance_due}')::numeric + v_amount_paid is distinct from p_order.total
       or v_operation.canonical_request #>> '{sale,payment_method}' is distinct from v_expected_payment_method
       or v_operation.response_payload #>> '{sale,customer_id}' is distinct from v_customer_id
       or v_operation.response_payload #>> '{sale,credit_effect_status}' is distinct from 'applied'
       or v_operation.response_payload #>> '{sale,credit_ledger_charge_id}' is null then
      return null;
    end if;
  end if;
  select * into v_sale from public.pos_sales s
   where s.license_id = p_order.license_id and s.id = p_order.pos_conversion_sale_id;
  if v_sale.id is null or v_sale.ecommerce_order_id is distinct from p_order.id
     or v_sale.local_sale_id is distinct from p_order.pos_conversion_sale_id
     or v_sale.actor_key is distinct from v_operation.verified_actor_key
     or v_sale.device_id is distinct from v_operation.verified_device_id
     or v_sale.idempotency_key is distinct from v_operation.legacy_idempotency_key
     or v_sale.source_mode is distinct from 'cloud_committed'
     or v_sale.sales_channel is distinct from 'ecommerce'
     or v_sale.metadata->>'ecommerceConversionKey' is distinct from p_order.pos_conversion_key
     or v_sale.metadata->>'r2bPriceAuthority' is distinct from 'ecommerce_order_items'
     or (p_order.pos_financial_review->>'state'='cloud_active' and
       (v_sale.metadata->>'cloudAuthorityGeneration' is distinct from p_order.pos_financial_review_generation::text
        or v_operation.response_payload #>> '{sale,metadata,cloudAuthorityGeneration}' is distinct from p_order.pos_financial_review_generation::text))
     or v_sale.status is distinct from 'closed' or v_sale.deleted_at is not null
     or v_sale.cancelled_at is not null or v_sale.total is distinct from p_order.total
     or v_sale.inventory_effect_status is distinct from 'applied'
     or nullif(v_sale.folio, '') is null
     or exists (select 1 from public.pos_sales s where s.license_id = p_order.license_id
          and s.ecommerce_order_id = p_order.id and s.id <> v_sale.id)
     or exists (select 1 from public.pos_financial_operations f where f.license_id = p_order.license_id
          and f.id <> v_operation.id and f.status = 'completed'
          and f.operation_type in ('sale.cashier','sale.cashier_inventory','sale.credit')
          and f.canonical_request #>> '{sale,id}' = v_sale.id) then
    return null;
  end if;
  if v_operation.operation_type='sale.cashier_inventory' then
    if v_sale.payment_status is distinct from 'paid'
       or v_sale.amount_paid is distinct from v_sale.total or v_sale.balance_due is distinct from 0::numeric
       or (select coalesce(sum(p.amount),0) from public.pos_sale_payments p
             where p.license_id=v_sale.license_id and p.sale_id=v_sale.id) is distinct from v_sale.total then
      return null;
    end if;
  else
    select * into v_charge from public.pos_customer_ledger l
     where l.license_id=v_sale.license_id and l.id=v_sale.credit_ledger_charge_id;
    select * into v_payment from public.pos_customer_ledger l
     where l.license_id=v_sale.license_id and l.id=v_sale.credit_ledger_payment_id;
    select coalesce(sum(p.amount),0),coalesce(sum(p.amount) filter(where p.method='cash'),0)
      into v_amount_paid,v_cash_paid
      from public.pos_sale_payments p where p.license_id=v_sale.license_id and p.sale_id=v_sale.id;
    v_expected_payment_method := case when v_amount_paid>0 then 'mixed_credit' else 'credit' end;
    v_expected_payment_status := case when v_amount_paid>0 then 'partial' else 'credit_pending' end;
    v_expected_cash_movement_count := case when v_cash_paid>0 then 1 else 0 end;
    if v_sale.customer_id is distinct from v_customer_id
       or v_sale.credit_effect_status is distinct from 'applied'
       or v_sale.payment_status is distinct from v_expected_payment_status
       or v_sale.payment_method is distinct from v_expected_payment_method
       or v_sale.amount_paid is distinct from v_amount_paid
       or v_sale.balance_due is distinct from (v_sale.total-v_amount_paid)
       or v_amount_paid is distinct from (v_operation.canonical_request #>> '{sale,amount_paid}')::numeric
       or v_sale.credit_ledger_charge_id is null
       or v_charge.id is null or v_charge.type is distinct from 'CHARGE'
       or v_charge.customer_id is distinct from v_customer_id or v_charge.sale_id is distinct from v_sale.id
       or v_charge.amount is distinct from v_sale.total or v_charge.deleted_at is not null
       or v_charge.idempotency_key is distinct from v_operation.legacy_idempotency_key||':ledger_charge'
       or v_sale.customer_ledger_id is distinct from v_charge.id
       or v_operation.response_payload #>> '{sale,credit_ledger_charge_id}' is distinct from v_charge.id
       or v_operation.response_payload #>> '{ledger_charge,id}' is distinct from v_charge.id
       or (select count(*) from public.pos_customer_ledger l where l.license_id=v_sale.license_id
            and l.sale_id=v_sale.id and l.customer_id=v_customer_id and l.type='CHARGE' and l.deleted_at is null)<>1
       or (v_amount_paid>0 and (v_sale.credit_ledger_payment_id is null
         or v_payment.id is null or v_payment.type is distinct from 'PAYMENT'
         or v_payment.customer_id is distinct from v_customer_id or v_payment.sale_id is distinct from v_sale.id
         or v_payment.amount is distinct from -v_amount_paid or v_payment.deleted_at is not null
         or v_payment.idempotency_key is distinct from v_operation.legacy_idempotency_key||':ledger_payment'
         or not (v_payment.allocation_payload @> jsonb_build_array(jsonb_build_object(
           'sale_id',v_sale.id,'charge_ledger_id',v_charge.id,'amount',v_amount_paid)))
         or v_operation.response_payload #>> '{sale,credit_ledger_payment_id}' is distinct from v_payment.id
         or v_operation.response_payload #>> '{ledger_payment,id}' is distinct from v_payment.id
         or (select count(*) from public.pos_customer_ledger l where l.license_id=v_sale.license_id
              and l.sale_id=v_sale.id and l.customer_id=v_customer_id and l.type='PAYMENT' and l.deleted_at is null)<>1))
       or (v_amount_paid=0 and (v_sale.credit_ledger_payment_id is not null or v_payment.id is not null
         or exists(select 1 from public.pos_customer_ledger l where l.license_id=v_sale.license_id
           and l.sale_id=v_sale.id and l.customer_id=v_customer_id and l.type='PAYMENT' and l.deleted_at is null)
         or exists(select 1 from public.pos_sale_payments p where p.license_id=v_sale.license_id and p.sale_id=v_sale.id)))
       or (v_amount_paid>0 and exists(select 1 from public.pos_sale_payments p where p.license_id=v_sale.license_id
         and p.sale_id=v_sale.id and (p.amount<=0 or p.customer_ledger_id is distinct from v_payment.id)))
       or (v_amount_paid>0 and v_operation.response_payload #>> '{sale,credit_ledger_payment_id}' is distinct from v_payment.id)
       or (select count(*) from public.pos_cash_movements m where m.license_id=v_sale.license_id
         and m.sale_id=v_sale.id and m.source='sale_credit_payment') is distinct from v_expected_cash_movement_count
       or (v_cash_paid>0 and (v_sale.cash_effect_status is distinct from 'applied'
         or not exists(select 1 from public.pos_cash_movements m where m.license_id=v_sale.license_id
           and m.id=v_sale.cash_movement_id and m.sale_id=v_sale.id and m.customer_ledger_id=v_payment.id
           and m.type='abono_cliente' and m.source='sale_credit_payment' and m.amount=v_cash_paid)))
       or (v_cash_paid=0 and (v_sale.cash_effect_status is distinct from 'not_required'
         or v_sale.cash_movement_id is not null)) then
      return null;
    end if;
  end if;
  return jsonb_build_object('kind','cloud_sale_confirmed',
    'operationId',v_operation.id,'financialKey',v_operation.idempotency_key,
    'requestHash',v_operation.request_hash,'saleId',v_sale.id,
    'requestDigest',p_order.pos_financial_review->>'requestDigest',
    'attemptId',p_order.pos_conversion_attempt_id,'conversionKey',p_order.pos_conversion_key,
    'actorKey',v_operation.verified_actor_key,'deviceRef',v_operation.verified_device_id,
    'financialMode','cloud','operationType',v_operation.operation_type,'total',v_sale.total,'folio',v_sale.folio,
    'customerId',v_sale.customer_id,'creditLedgerChargeId',v_sale.credit_ledger_charge_id,
    'creditLedgerPaymentId',v_sale.credit_ledger_payment_id,
    'inventoryDisposition',case
      when p_order.stock_reservation_status='expired'
        and not exists(select 1 from public.ecommerce_order_inventory_reservations r
          where r.license_id=p_order.license_id and r.order_id=p_order.id and r.status='reserved')
        then 'sale_effects_applied_reservation_expired'
      when p_order.stock_reservation_status='released' then 'sale_effects_applied_reservation_released'
      else 'reservation_consumed_by_conversion' end);
end;
$function$;
revoke all on function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)
  from public, anon, authenticated, service_role;

-- A verified Cloud sale can finish its order lifecycle after the real
-- reservation expiry job has released the hold. The sale and FIN01 proof are
-- already durable; conversion must not recreate or consume that reservation.
-- Keep the standard reservation guard for every other transition.
create or replace function private.ecommerce_require_fulfillment_reservation_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_requires_reservation boolean;
  v_operational_transition boolean;
  v_cloud_sale_proof jsonb;
  v_proof_order public.ecommerce_orders%rowtype;
begin
  v_operational_transition := (
    new.status = 'converted_to_sale'
    or (new.fulfillment_status is distinct from old.fulfillment_status
      and new.fulfillment_status is not null
      and new.fulfillment_status <> 'cancelled')
  );
  if not v_operational_transition then return new; end if;
  v_requires_reservation := private.ecommerce_reservation_feature_enabled(new.license_id)
    and exists (
      select 1 from public.ecommerce_order_inventory_reservations r
       where r.order_id = new.id and r.license_id = new.license_id
    );
  if v_requires_reservation
     and (old.stock_reservation_status <> 'reserved'
       or coalesce(old.stock_reservation_phase, 'checkout') <> 'fulfillment'
       or old.fulfillment_hold_expires_at is null
       or old.fulfillment_hold_expires_at <= now()) then
    if old.stock_reservation_status = 'expired'
       and not exists(select 1 from public.ecommerce_order_inventory_reservations r
         where r.license_id=old.license_id and r.order_id=old.id and r.status='reserved')
       and old.pos_financial_review->>'state' in ('review_protected','cloud_active')
       and new.pos_financial_review->>'state' = 'cloud_sale_confirmed'
       and new.status = 'converted_to_sale'
       and new.pos_conversion_status = 'completed'
       and new.converted_sale_id = old.pos_conversion_sale_id then
      v_proof_order := old;
      if old.pos_financial_review->>'state'='review_protected' then
        -- Positive historical resolution binds the exact K/H only inside
        -- this lifecycle proof; the durable hold stays unknown until then.
        v_proof_order.pos_financial_review := old.pos_financial_review || jsonb_build_object(
          'financialKey',new.pos_financial_review #>> '{terminalResolution,financialKey}',
          'requestHash',new.pos_financial_review #>> '{terminalResolution,requestHash}',
          'operationType',new.pos_financial_review #>> '{terminalResolution,operationType}');
      end if;
      v_cloud_sale_proof := private.pos_ecom_review_cloud_proof_v1(v_proof_order,
        new.pos_financial_review #>> '{terminalResolution,financialKey}',
        new.pos_financial_review #>> '{terminalResolution,requestHash}');
      if v_cloud_sale_proof is not null
         and v_cloud_sale_proof->>'inventoryDisposition'='sale_effects_applied_reservation_expired'
         and new.pos_financial_review = old.pos_financial_review ||
           jsonb_build_object('state','cloud_sale_confirmed','terminalResolution',v_cloud_sale_proof) then
        return new;
      end if;
    end if;
    raise exception 'ECOMMERCE_FULFILLMENT_RESERVATION_REQUIRED' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;

-- The order row is the serialization point. This marker is intentionally
-- stored on that row: a stale MVCC snapshot cannot miss an independently
-- inserted protection record. Existing claim/reservation identities stay put.
-- A positive terminal transition must match independent FIN01/sale proof.
-- The generation and original identities are never cleared or reused.
create function private.pos_ecom_financial_review_guard_v1()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  v_proof jsonb;
  v_proof_order public.ecommerce_orders%rowtype;
begin
  if tg_op = 'DELETE' then
    if old.pos_financial_review_generation is not null then
      raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.pos_financial_review_generation is not null
     and old.pos_financial_review->>'state' in ('cloud_closed_before_binding','cloud_closed_without_dispatch')
     and new.pos_financial_review->>'state'='cloud_preparing' then
    -- Rollover is allowed only after the previous generation has a recomputed
    -- terminal no-dispatch proof and was archived in the append-only history.
    -- The order, claim, attempt sale id and inventory reservation remain the
    -- same; only generation/attempt identity advances.
    if private.pos_ecom_cloud_successor_eligible_v1(old)
       and new.pos_financial_review_generation is not null
       and new.pos_financial_review_generation is distinct from old.pos_financial_review_generation
       and new.pos_conversion_attempt_id is distinct from old.pos_conversion_attempt_id
       and new.pos_conversion_attempt_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       and new.pos_conversion_started_at=now()
       and (new.pos_financial_review->>'protectedAt')::timestamptz between (old.pos_financial_review->>'protectedAt')::timestamptz and now()
       and new.pos_financial_review=jsonb_build_object(
         'state','cloud_preparing','financialMode','cloud','freshCloudProtocol',true,
         'successorOfGeneration',old.pos_financial_review_generation,
         'predecessorTerminalResolution',old.pos_financial_review->'terminalResolution',
         'predecessorAttemptId',old.pos_conversion_attempt_id,
         'predecessorFinancialKey',old.pos_financial_review->>'financialKey',
         'predecessorRequestHash',old.pos_financial_review->>'requestHash',
         'predecessorRequestDigest',old.pos_financial_review->>'requestDigest',
         'predecessorOperationType',old.pos_financial_review->>'operationType',
         'protectedAt',new.pos_financial_review->'protectedAt',
         'protectedByActorKey',old.pos_financial_review->>'protectedByActorKey',
         'protectedByDeviceRef',old.pos_financial_review->>'protectedByDeviceRef',
         'originalConversionAttemptId',new.pos_conversion_attempt_id,
         'originalConversionSaleId',old.pos_conversion_sale_id,
         'originalConversionKey',old.pos_conversion_key,
         'financialKey',null,'requestHash',null,'requestDigest',null,'terminalResolution',null)
       and (to_jsonb(new)-array['public_order_code','pos_financial_review','updated_at',
           'pos_financial_review_generation','pos_conversion_attempt_id','pos_conversion_started_at'])
         =(to_jsonb(old)-array['public_order_code','pos_financial_review','updated_at',
           'pos_financial_review_generation','pos_conversion_attempt_id','pos_conversion_started_at'])
       and exists(select 1 from private.pos_ecom_cloud_authority_history_v1 h
         where h.license_id=old.license_id and h.order_id=old.id
           and h.generation=old.pos_financial_review_generation
           and h.state=old.pos_financial_review->>'state'
           and h.actor_key=old.pos_financial_review->>'protectedByActorKey'
           and h.device_id=(old.pos_financial_review->>'protectedByDeviceRef')::uuid
           and h.attempt_id=old.pos_conversion_attempt_id and h.sale_id=old.pos_conversion_sale_id
           and h.conversion_key=old.pos_conversion_key
           and h.financial_key is not distinct from old.pos_financial_review->>'financialKey'
           and h.request_hash is not distinct from old.pos_financial_review->>'requestHash'
           and h.request_digest is not distinct from old.pos_financial_review->>'requestDigest'
           and h.operation_type is not distinct from old.pos_financial_review->>'operationType'
           and h.terminal_resolution=old.pos_financial_review->'terminalResolution') then
      return new;
    end if;
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode='P0001';
  end if;
  if old.pos_financial_review_generation is not null
     and old.pos_financial_review->>'state' in ('review_protected','cloud_active')
     and new.pos_financial_review->>'state' = 'cloud_sale_confirmed' then
    v_proof_order := old;
    if old.pos_financial_review->>'state'='review_protected' then
      -- A historical hold does not invent K/H. At resolution time, bind the
      -- caller's original receipt identity only for the trigger's independent
      -- recomputation of the durable FIN01 and sale proof.
      v_proof_order.pos_financial_review := old.pos_financial_review || jsonb_build_object(
        'financialKey',new.pos_financial_review #>> '{terminalResolution,financialKey}',
        'requestHash',new.pos_financial_review #>> '{terminalResolution,requestHash}',
        'operationType',new.pos_financial_review #>> '{terminalResolution,operationType}');
    end if;
    v_proof := private.pos_ecom_review_cloud_proof_v1(v_proof_order,
      new.pos_financial_review #>> '{terminalResolution,financialKey}',
      new.pos_financial_review #>> '{terminalResolution,requestHash}');
    if v_proof is not null
       and new.pos_financial_review = old.pos_financial_review ||
         jsonb_build_object('state','cloud_sale_confirmed','terminalResolution',v_proof)
       and new.status = 'converted_to_sale'
       and new.converted_sale_id = old.pos_conversion_sale_id
       and new.converted_at = now()
       and new.pos_conversion_status = 'completed'
       and new.pos_visibility_status = 'archived'
       -- public_order_code is GENERATED ALWAYS AS STORED from the order
       -- number. NEW has no computed value until after BEFORE triggers;
       -- order_number itself remains protected by the exact row comparison.
       and (to_jsonb(new) - array['public_order_code','status','converted_sale_id','converted_at',
         'pos_conversion_status','pos_visibility_status','pos_financial_review','updated_at'])
           = (to_jsonb(old) - array['public_order_code','status','converted_sale_id','converted_at',
         'pos_conversion_status','pos_visibility_status','pos_financial_review','updated_at']) then
      return new;
    end if;
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode = 'P0001';
  end if;
  if old.pos_financial_review_generation is not null
     and old.pos_financial_review->>'state'='cloud_preparing'
     and new.pos_financial_review->>'state' in ('cloud_active','cloud_closed_before_binding') then
    -- Only the dedicated owner-authenticated SQL entry points below can
    -- write these fields (no client UPDATE grants). Require an exact
    -- monotone transition, preserving all order and generation identity.
    if (to_jsonb(new)-array['public_order_code','pos_financial_review','updated_at'])
       =(to_jsonb(old)-array['public_order_code','pos_financial_review','updated_at'])
       and (
         (new.pos_financial_review->>'state'='cloud_active'
          and new.pos_financial_review = old.pos_financial_review||jsonb_build_object(
            'state','cloud_active','financialKey',new.pos_financial_review->>'financialKey',
            'requestHash',new.pos_financial_review->>'requestHash','requestDigest',new.pos_financial_review->>'requestDigest',
            'operationType',new.pos_financial_review->>'operationType')
          and new.pos_financial_review->>'financialKey'='ecommerce:'||old.id::text||':'||old.pos_financial_review_generation::text
          and new.pos_financial_review->>'requestHash' ~ '^sha256:[0-9a-f]{64}$'
          and new.pos_financial_review->>'requestDigest' ~ '^[0-9a-f]{64}$'
          and new.pos_financial_review->>'operationType' in ('sale.cashier_inventory','sale.credit'))
         or (new.pos_financial_review->>'state'='cloud_closed_before_binding'
          and new.pos_financial_review=old.pos_financial_review||jsonb_build_object(
            'state','cloud_closed_before_binding','terminalResolution',jsonb_build_object(
              'kind','cloud_closed_before_binding','generation',old.pos_financial_review_generation,
              'attemptId',old.pos_conversion_attempt_id,'closedAt',now()))
          and not exists(select 1 from public.pos_sales s where s.license_id=old.license_id
            and (s.id=old.pos_conversion_sale_id or s.local_sale_id=old.pos_conversion_sale_id or s.ecommerce_order_id=old.id))
          and not exists(select 1 from public.pos_financial_operations f where f.license_id=old.license_id
            and f.canonical_request #>> '{sale,id}'=old.pos_conversion_sale_id))
       ) then return new; end if;
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode='P0001';
  end if;
  if old.pos_financial_review_generation is not null
     and old.pos_financial_review->>'state'='cloud_active'
     and new.pos_financial_review->>'state'='cloud_closed_without_dispatch' then
    v_proof:=private.pos_ecom_cloud_negative_proof_v1(old);
    if v_proof is not null
       and new.pos_financial_review=old.pos_financial_review||
         jsonb_build_object('state','cloud_closed_without_dispatch','terminalResolution',v_proof)
       and (to_jsonb(new)-array['public_order_code','pos_financial_review','updated_at'])
         =(to_jsonb(old)-array['public_order_code','pos_financial_review','updated_at']) then
      return new;
    end if;
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode='P0001';
  end if;
  if old.pos_financial_review_generation is not null and
    row(
      old.id, old.license_id, old.portal_id, old.status,
      case when old.pos_financial_review->>'state' <> 'cloud_sale_confirmed' then old.fulfillment_status end,
      old.pos_visibility_status, old.converted_sale_id, old.converted_at,
      old.pos_draft_status, old.pos_draft_id, old.pos_claim_token,
      old.pos_claim_request_key, old.pos_claimed_at, old.pos_claim_expires_at,
      old.pos_claim_actor_type, old.pos_claim_actor_ref, old.pos_draft_prepared_at,
      old.pos_conversion_status, old.pos_conversion_attempt_id,
      old.pos_conversion_sale_id, old.pos_conversion_key,
      old.pos_conversion_actor_ref, old.pos_conversion_started_at,
      old.pos_financial_review_generation, old.pos_financial_review
    ) is distinct from row(
      new.id, new.license_id, new.portal_id, new.status,
      case when old.pos_financial_review->>'state' <> 'cloud_sale_confirmed' then new.fulfillment_status end,
      new.pos_visibility_status, new.converted_sale_id, new.converted_at,
      new.pos_draft_status, new.pos_draft_id, new.pos_claim_token,
      new.pos_claim_request_key, new.pos_claimed_at, new.pos_claim_expires_at,
      new.pos_claim_actor_type, new.pos_claim_actor_ref, new.pos_draft_prepared_at,
      new.pos_conversion_status, new.pos_conversion_attempt_id,
      new.pos_conversion_sale_id, new.pos_conversion_key,
      new.pos_conversion_actor_ref, new.pos_conversion_started_at,
      new.pos_financial_review_generation, new.pos_financial_review
    ) then
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;

revoke all on function private.pos_ecom_financial_review_guard_v1()
  from public, anon, authenticated, service_role;
create trigger aa_pos_ecom_financial_review_guard_v1
  before update or delete on public.ecommerce_orders
  for each row execute function private.pos_ecom_financial_review_guard_v1();

-- Use the established Lanzo license/device/session authorization, not a
-- client-supplied actor, mode, generation or assertion of no payment.
create function public.ecommerce_protect_pos_financial_review_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text,
  p_staff_session_token text, p_order_id uuid, p_claim_token uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  v_auth jsonb;
  v_order public.ecommerce_orders%rowtype;
  v_actor text;
  v_device text;
  v_generation uuid;
begin
  v_auth := private.ecommerce_pos_draft_authorize_v1(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_protect_pos_financial_review_v1'
  );
  if coalesce((v_auth->>'success')::boolean, false) is false then return v_auth; end if;
  v_actor := nullif(v_auth->>'actor_key', '');
  v_device := nullif(v_auth->>'device_id', '');
  if v_actor is null or v_device is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_DRAFT_PERMISSION_DENIED');
  end if;

  select o.* into v_order from public.ecommerce_orders o
    where o.id = p_order_id and o.license_id = (v_auth->>'license_id')::uuid
    for update;
  if v_order.id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND');
  end if;

  -- Existing protection is read-only and may be rediscovered by another
  -- authorized admin/device. It never transfers financial authority.
  if v_order.pos_financial_review_generation is not null then
    if v_order.pos_financial_review->>'financialMode' is distinct from 'unknown'
       or v_order.pos_financial_review->>'state' is distinct from 'review_protected' then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    return jsonb_build_object('success', true, 'changed', false, 'idempotent', true,
      'orderId', v_order.id, 'generation', v_order.pos_financial_review_generation,
      'state', v_order.pos_financial_review->>'state', 'financialMode', 'unknown',
      'protectedAt', v_order.pos_financial_review->>'protectedAt',
      'protectedByActorKey', v_order.pos_financial_review->>'protectedByActorKey',
      'protectedByDeviceRef', v_order.pos_financial_review->>'protectedByDeviceRef',
      'originalConversionAttemptId', v_order.pos_financial_review->>'originalConversionAttemptId',
      'originalConversionSaleId', v_order.pos_financial_review->>'originalConversionSaleId',
      'originalConversionKey', v_order.pos_financial_review->>'originalConversionKey',
      'originalDraftId', v_order.pos_financial_review->>'originalDraftId',
      'dispatchAuthorized', false, 'terminalResolutionAuthorized', false,
      'commercialContinuationEnabled', false);
  end if;

  -- A live claim can only be protected by its bound device/actor. An admin
  -- may place an unknown hold on a never-claimed, explicitly released, or
  -- demonstrably expired claim. Expiry authorizes a hold only; it is never
  -- evidence of a rollback or of a new claim being safe.
  if p_claim_token is not null
     and v_order.pos_claim_token is not distinct from p_claim_token
     and v_order.pos_claim_actor_ref is not distinct from v_device
     and (v_order.pos_conversion_actor_ref is null or v_order.pos_conversion_actor_ref = v_device)
     and v_order.pos_claim_actor_type is not distinct from v_auth->>'actor_type' then
    null;
  elsif v_auth->>'actor_type' = 'admin'
     and p_claim_token is null
     and (v_order.pos_claim_token is null
       or (v_order.pos_claim_expires_at is not null and v_order.pos_claim_expires_at <= now())) then
    null;
  else
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_DRAFT_TOKEN_INVALID');
  end if;

  if v_order.status is distinct from 'accepted'
     or v_order.converted_sale_id is not null
     or coalesce(v_order.pos_conversion_status, 'idle') not in ('idle', 'reserved')
     or (coalesce(v_order.pos_draft_status, '') not in ('none', 'claimed', 'prepared', 'released')
       and v_order.pos_conversion_status is distinct from 'reserved')
     or private.ecommerce_order_fulfillment_terminal_v1(v_order.fulfillment_status) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_INVALID_TRANSITION');
  end if;

  v_generation := extensions.gen_random_uuid();
  update public.ecommerce_orders
    set pos_financial_review_generation = v_generation,
        pos_financial_review = jsonb_build_object(
          'state', 'review_protected', 'financialMode', 'unknown',
          'protectedAt', now(), 'protectedByActorKey', v_actor,
          'protectedByDeviceRef', v_device,
          'originalClaimActorType', v_order.pos_claim_actor_type,
          'originalClaimDeviceRef', v_order.pos_claim_actor_ref,
          'originalConversionDeviceRef', v_order.pos_conversion_actor_ref,
          'originalConversionAttemptId', v_order.pos_conversion_attempt_id,
          'originalConversionSaleId', v_order.pos_conversion_sale_id,
          'originalConversionKey', v_order.pos_conversion_key,
          'originalDraftId', v_order.pos_draft_id,
          'originalConversionStatus', v_order.pos_conversion_status,
          'originalActorIdentityVerified', false,
          'financialIdentityVerified', false,
          'terminalResolution', null
        )
    where id = v_order.id and license_id = v_order.license_id;

  return jsonb_build_object('success', true, 'changed', true, 'idempotent', false,
    'orderId', v_order.id, 'generation', v_generation,
    'state', 'review_protected', 'financialMode', 'unknown',
    'protectedAt', now(),
    'protectedByActorKey', v_actor, 'protectedByDeviceRef', v_device,
    'originalConversionAttemptId', v_order.pos_conversion_attempt_id,
    'originalConversionSaleId', v_order.pos_conversion_sale_id,
    'originalConversionKey', v_order.pos_conversion_key,
    'originalDraftId', v_order.pos_draft_id,
    'dispatchAuthorized', false, 'terminalResolutionAuthorized', false,
    'commercialContinuationEnabled', false);
end;
$function$;

revoke all on function public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)
  to anon, authenticated, service_role;

-- Authenticated, tenant-scoped read for a protected historical review. It
-- exposes only the existing hold and original references; it cannot protect,
-- dispatch, resolve, release a claim, or alter inventory.
create function public.ecommerce_get_pos_financial_review_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text,
  p_staff_session_token text, p_order_id uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_auth jsonb; v_order public.ecommerce_orders%rowtype;
begin
  v_auth := private.ecommerce_pos_draft_authorize_v1(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_get_pos_financial_review_v1'
  );
  if coalesce((v_auth->>'success')::boolean, false) is false then return v_auth; end if;
  select o.* into v_order from public.ecommerce_orders o
    where o.license_id = (v_auth->>'license_id')::uuid and o.id = p_order_id;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review_generation is null
     or v_order.pos_financial_review->>'state' is distinct from 'review_protected'
     or v_order.pos_financial_review->>'financialMode' is distinct from 'unknown' then
    return jsonb_build_object('success', true, 'orderId', v_order.id, 'protected', false,
      'dispatchAuthorized', false, 'terminalResolutionAuthorized', false,
      'commercialContinuationEnabled', false);
  end if;
  return jsonb_build_object('success', true, 'orderId', v_order.id, 'protected', true,
    'generation', v_order.pos_financial_review_generation,
    'state', v_order.pos_financial_review->>'state', 'financialMode', 'unknown',
    'protectedAt', v_order.pos_financial_review->>'protectedAt',
    'protectedByActorKey', v_order.pos_financial_review->>'protectedByActorKey',
    'protectedByDeviceRef', v_order.pos_financial_review->>'protectedByDeviceRef',
    'originalConversionAttemptId', v_order.pos_financial_review->>'originalConversionAttemptId',
    'originalConversionSaleId', v_order.pos_financial_review->>'originalConversionSaleId',
    'originalConversionKey', v_order.pos_financial_review->>'originalConversionKey',
    'originalDraftId', v_order.pos_financial_review->>'originalDraftId',
    'dispatchAuthorized', false, 'terminalResolutionAuthorized', false,
    'commercialContinuationEnabled', false);
end;
$function$;
revoke all on function public.ecommerce_get_pos_financial_review_v1(text,text,text,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_get_pos_financial_review_v1(text,text,text,text,uuid)
  to anon, authenticated, service_role;

create function public.ecommerce_pos_financial_review_capabilities_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_auth jsonb;
begin
  v_auth := private.ecommerce_pos_draft_authorize_v1(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_pos_financial_review_capabilities_v1'
  );
  if coalesce((v_auth->>'success')::boolean, false) is false then return v_auth; end if;
  return jsonb_build_object('success', true, 'contractVersion', 1,
    'historicalReviewProtection', true, 'protectedCloudR2bDispatchDenied', true,
    'cloudNewDispatchAuthorized', false, 'localWriterExclusion', false,
    'terminalResolution', true, 'cloudPositiveResolution', true,
    'cloudPositiveResolutionOperations', jsonb_build_array('sale.cashier_inventory','sale.credit'),
    'cloudPositiveResolutionRequiresReservedPreparing', true,
    'cloudActiveProtocolInstalled', true,
    'cloudPreparationProtocolInstalled', true,
    'cloudActiveProtocolEnrolled', exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=(v_auth->>'license_id')::uuid),
    'cloudSuccessorGeneration', true,
    'cloudSuccessorRequiresTerminalNoDispatchProof', true,
    'cloudSuccessorRequiresSameActorAndDevice', true,
    'cloudSuccessorRequiresLiveClaimAndReservation', true,
    'commercialContinuationEnabled', false);
end;
$function$;

revoke all on function public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)
  to anon, authenticated, service_role;

-- Patch the effective installed lifecycle bodies, not old copies. Exact
-- source hashes are from the read-only production catalog (2026-12-09).
-- Each guard is placed AFTER the existing tenant-scoped FOR UPDATE and
-- BEFORE any idempotent success/claim/expiry check. Preserve signatures/ACLs.
do $lifecycle$
declare
  v_target record;
  v_oid regprocedure;
  v_definition text;
  v_anchor constant text := $anchor$  if v_order.id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND');
  end if;$anchor$;
  v_guard constant text := $guard$

  if v_order.pos_financial_review_generation is not null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;$guard$;
begin
  for v_target in select * from (values
    ('private.ecommerce_admin_claim_pos_draft_authorized_v1(jsonb,uuid,text)', 'b980bf7d90995d35227ad25640eb6740'),
    ('private.ecommerce_admin_confirm_pos_draft_authorized_v1(jsonb,uuid,uuid,text)', 'ddad5bdac04cdbd1848fc2b21b2e872d'),
    ('private.ecommerce_begin_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)', '5c2f5ceae7acadb3fa1a42bc94c0e0cc'),
    ('private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)', '438cad2d865f27aefa075be004de592e'),
    ('public.ecommerce_admin_release_pos_draft(text,text,text,text,uuid,uuid,text)', '59700eaf6491204c8acb5702eb99f9ca'),
    ('public.ecommerce_cancel_pos_conversion(text,text,text,text,uuid,uuid,text,text,text,text)', '8cd773724f34a2067e0ab844b092ef01')
  ) as targets(signature, body_md5) loop
    v_oid := v_target.signature::regprocedure;
    v_definition := pg_catalog.pg_get_functiondef(v_oid);
    if (select md5(prosrc) from pg_catalog.pg_proc where oid = v_oid)
         is distinct from v_target.body_md5
       or pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_anchor)) <> 2
       or strpos(v_definition, 'for update;') = 0
       or strpos(v_definition, 'for update;') > strpos(v_definition, v_anchor) then
      raise exception 'POS_ECOM_REVIEW_LIFECYCLE_DEFINITION_DRIFT: %', v_oid;
    end if;
    execute replace(v_definition, v_anchor, v_anchor || v_guard);
  end loop;
end;
$lifecycle$;

-- Existing FIN01 writers lock cash/K/FIN01 before R2B; R2B acquires the
-- ecommerce row before product/batch locks. Match deterministic identity
-- even if the old caller labels the payload as local. Lock matching rows
-- even before they are protected, so a racing protection cannot be missed.
-- This guard denies new R2B effects; it never queries/locks FIN01 from an
-- order-locked lifecycle path and never changes the receipt APIs.
create function private.pos_ecom_assert_no_protected_sale_v1(
  p_license_id uuid, p_sale_id text, p_local_sale_id text,
  p_financial_key text, p_ecommerce_order_id text, p_sale jsonb,
  p_actor_key text, p_device_id uuid, p_operation_type text
) returns void
language plpgsql set search_path = ''
as $function$
declare
  v_order record;
  v_uuid_pattern constant text := '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
  v_order_ids uuid[];
  v_generation uuid;
  v_seen_generation boolean:=false;
begin
  if p_sale->'metadata' ? 'cloudAuthorityGeneration' then
    v_generation:=substring(lower(p_sale->'metadata'->>'cloudAuthorityGeneration') from '^'||v_uuid_pattern||'$')::uuid;
    if v_generation is null then
      raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
        using errcode='P0001', detail='POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1';
    end if;
  end if;
  -- Cast only syntactically validated captures. The indexed UUID lookup is
  -- also performed for legacy payloads with a contradictory local channel.
  v_order_ids := array[
    substring(lower(p_ecommerce_order_id) from '^' || v_uuid_pattern || '$')::uuid,
    substring(lower(p_sale_id) from '^ecom-' || v_uuid_pattern || '$')::uuid,
    substring(lower(p_local_sale_id) from '^ecom-' || v_uuid_pattern || '$')::uuid,
    substring(lower(p_financial_key) from '^ecommerce:' || v_uuid_pattern || '$')::uuid,
    substring(lower(p_sale->'metadata'->>'ecommerceConversionKey') from '^ecommerce:' || v_uuid_pattern || '$')::uuid,
    substring(lower(p_sale->'metadata'->>'idempotencyKey') from '^ecommerce:' || v_uuid_pattern || '$')::uuid
  ];
  for v_order in
    select o.*
      from public.ecommerce_orders o
     where o.license_id = p_license_id and (
       o.id = any(v_order_ids)
       or o.pos_financial_review_generation=v_generation
       or o.pos_draft_id in (p_sale_id, p_local_sale_id)
       or o.pos_conversion_sale_id in (p_sale_id, p_local_sale_id)
       or o.pos_conversion_key in (
         p_financial_key, p_sale->'metadata'->>'ecommerceConversionKey',
         p_sale->'metadata'->>'idempotencyKey')
     )
     order by o.id
     for update
  loop
    if v_generation is not null and v_generation=v_order.pos_financial_review_generation then v_seen_generation:=true; end if;
    if v_order.pos_financial_review_generation is not null then
      -- Only the dedicated server wrapper can establish an admission in
      -- this transaction. FIN01 has already reserved its real internal key.
      -- 6C re-enters 6B with the exact derived cashier_core suffix.
      if v_order.pos_financial_review->>'state'='cloud_active'
         and v_order.pos_financial_review->>'financialMode'='cloud'
        and p_operation_type in ('sale.cashier_inventory','sale.credit')
         and p_sale_id=v_order.pos_conversion_sale_id
         and p_local_sale_id=v_order.pos_conversion_sale_id
         and p_ecommerce_order_id=v_order.id::text
         and p_sale->>'sales_channel'='ecommerce'
         and p_sale->'metadata'->>'ecommerceConversionKey'=v_order.pos_conversion_key
         and p_sale->'metadata'->>'cloudAuthorityGeneration'=v_order.pos_financial_review_generation::text
         and p_actor_key=v_order.pos_financial_review->>'protectedByActorKey'
         and p_device_id::text=v_order.pos_financial_review->>'protectedByDeviceRef'
         and exists(select 1 from private.pos_ecom_cloud_dispatch_context_v1 c
           join public.pos_financial_operations f on f.license_id=c.license_id
             and f.idempotency_key=c.financial_key and f.request_hash=c.request_hash
           where c.transaction_id=pg_current_xact_id()
             and c.license_id=p_license_id and c.order_id=v_order.id
             and c.generation=v_order.pos_financial_review_generation
             and c.actor_key=p_actor_key and c.device_id=p_device_id
             and c.financial_key=v_order.pos_financial_review->>'financialKey'
             and c.request_hash=v_order.pos_financial_review->>'requestHash'
             and f.status='processing' and f.operation_type=c.operation_type
             and c.operation_type=p_operation_type
             and f.verified_actor_key=p_actor_key and f.verified_device_id=p_device_id
             and f.canonical_request #>> '{sale,id}'=p_sale_id
             and ((p_operation_type='sale.cashier_inventory'
                 and p_financial_key in (f.legacy_idempotency_key,f.legacy_idempotency_key||':cashier_core'))
               or (p_operation_type='sale.credit' and p_financial_key=f.legacy_idempotency_key)))
         then continue;
      end if;
      raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
        using errcode = 'P0001', detail = 'POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1';
    end if;
  end loop;
  if v_generation is not null and not v_seen_generation then
    raise exception 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
      using errcode='P0001',detail='POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1';
  end if;
end;
$function$;

revoke all on function private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb,text,uuid,text)
  from public, anon, authenticated, service_role;

-- Shadow is evidence of a Local sale, never Cloud financial authority. Keep
-- its immutable outbox/Local receipt intact when its linked order is held,
-- while preventing the remote shadow projection from mutating that order's
-- sale history. This also catches old writers that omit ecommerce metadata
-- but reuse the protected sale, draft, conversion key, or generation.
create function private.pos_ecom_shadow_sale_guard_v1()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if tg_op = 'DELETE' then
    if old.source_mode = 'shadow' then
      perform private.pos_ecom_assert_no_protected_sale_v1(
        old.license_id, old.id, old.local_sale_id, old.idempotency_key,
        old.ecommerce_order_id::text, to_jsonb(old), old.actor_key,
        old.device_id, 'shadow'
      );
    end if;
    return old;
  end if;

  if tg_op = 'UPDATE' then
    if old.source_mode = 'shadow' then
      perform private.pos_ecom_assert_no_protected_sale_v1(
        old.license_id, old.id, old.local_sale_id, old.idempotency_key,
        old.ecommerce_order_id::text, to_jsonb(old), old.actor_key,
        old.device_id, 'shadow'
      );
    end if;
  end if;

  if new.source_mode = 'shadow' then
    perform private.pos_ecom_assert_no_protected_sale_v1(
      new.license_id, new.id, new.local_sale_id, new.idempotency_key,
      new.ecommerce_order_id::text, to_jsonb(new), new.actor_key,
      new.device_id, 'shadow'
    );
  end if;
  return new;
end;
$function$;
revoke all on function private.pos_ecom_shadow_sale_guard_v1()
  from public, anon, authenticated, service_role;
create trigger zz_pos_ecom_shadow_sale_guard_v1
before insert or update or delete on public.pos_sales
for each row execute function private.pos_ecom_shadow_sale_guard_v1();

do $financial$
declare
  v_oid regprocedure := 'private.r2b_authorize_sale_financial_request_v1(text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  if lower(coalesce(private.pos_sale_jsonb_text(v_sale, array['sales_channel','salesChannel']), '' )) = 'ecommerce'$anchor$;
  v_guard constant text := $guard$  perform private.pos_ecom_assert_no_protected_sale_v1(
    v_license_id, v_sale_id, v_local_sale_id, v_idempotency_key, v_ecom_order_id, v_sale,
    private.resolve_cash_actor_key(v_context), v_device_id, p_operation_type
  );
$guard$;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid = v_oid)
       is distinct from 'f68c8143145bab2438f5ab95438ff4f7'
     or pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_anchor)) <> 2
     or strpos(v_definition, 'v_ecom_order_id := coalesce(') = 0
     or strpos(v_definition, 'v_ecom_order_id := coalesce(') > strpos(v_definition, v_anchor) then
    raise exception 'POS_ECOM_REVIEW_R2B_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition, v_anchor, v_guard || v_anchor);
end;
$financial$;

-- Explicit positive resolution. Existing FIN01 receipt authority is retained;
-- additionally require the original protected device, actor, claim and
-- generation. Never ask an order-locked path to acquire a FIN01 lock.
create function public.ecommerce_resolve_pos_cloud_sale_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text,
  p_staff_session_token text, p_order_id uuid, p_claim_token uuid,
  p_generation uuid, p_financial_key text, p_request_hash text
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare
  v_auth jsonb;
  v_order public.ecommerce_orders%rowtype;
  v_license_id uuid;
  v_actor text;
  v_device text;
  v_operation public.pos_financial_operations%rowtype;
  v_proof jsonb;
  v_proof_order public.ecommerce_orders%rowtype;
  v_expired_reservation boolean := false;
begin
  v_auth := private.ecommerce_pos_draft_authorize_v1(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    'ecommerce_resolve_pos_cloud_sale_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_license_id := (v_auth->>'license_id')::uuid;
  v_actor := nullif(v_auth->>'actor_key','');
  v_device := nullif(v_auth->>'device_id','');
  if v_actor is null or v_device is null or p_generation is null
     or p_claim_token is null or nullif(btrim(p_financial_key),'') is null
     or length(p_financial_key)>240 or p_request_hash is null
     or p_request_hash !~ '^sha256:[0-9a-f]{64}$' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_INVALID_ARGUMENT');
  end if;
  -- Authorize the target before contending on an arbitrary key. This read
  -- is not an authority decision: repeat every predicate under the row lock.
  select * into v_order from public.ecommerce_orders o
    where o.license_id=v_license_id and o.id=p_order_id;
  if v_order.id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND');
  end if;
  if v_order.pos_financial_review_generation is distinct from p_generation
     or v_order.pos_claim_token is distinct from p_claim_token
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_actor
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_device then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  -- No cash effects or cash-session writes in this RPC. Order: FIN01 K,
  -- existing FIN01 record, ecommerce order, existing sale, reservation and
  -- product/batch locks through the established lifecycle trigger.
  perform private.lock_financial_operation_v1(v_license_id,p_financial_key);
  select * into v_operation from public.pos_financial_operations f
    where f.license_id=v_license_id and f.idempotency_key=p_financial_key
    for update;
  select * into v_order from public.ecommerce_orders o
    where o.license_id=v_license_id and o.id=p_order_id for update;
  if v_order.id is null
     or v_order.pos_financial_review_generation is distinct from p_generation
     or v_order.pos_claim_token is distinct from p_claim_token
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_actor
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_device then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if v_order.pos_financial_review->>'state' = 'cloud_sale_confirmed' then
    if v_order.pos_financial_review #>> '{terminalResolution,financialKey}' is distinct from p_financial_key
       or v_order.pos_financial_review #>> '{terminalResolution,requestHash}' is distinct from p_request_hash
       or v_operation.id::text is distinct from v_order.pos_financial_review #>> '{terminalResolution,operationId}'
       or v_operation.status is distinct from 'completed'
       or v_operation.verified_actor_key is distinct from v_actor
       or v_operation.verified_device_id::text is distinct from v_device then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    return jsonb_build_object('success',true,'changed',false,'idempotent',true,
      'contractVersion',2,'orderId',v_order.id,'orderStatus',v_order.status,
      'conversionStatus','completed','convertedSaleId',v_order.converted_sale_id,
      'convertedAt',v_order.converted_at,'conversionKey',v_order.pos_conversion_key,
      'generation',p_generation,'state','cloud_sale_confirmed',
      'inventoryDisposition',v_order.pos_financial_review #>> '{terminalResolution,inventoryDisposition}');
  end if;
  -- Serialize with cancellation/update of the existing sale before testing
  -- the current positive proof; an absent or conflicting sale cannot close.
  perform 1 from public.pos_sales s where s.license_id=v_license_id
    and s.id=v_order.pos_conversion_sale_id for update;
  v_proof_order := v_order;
  if v_order.pos_financial_review->>'state'='review_protected' then
    if v_order.pos_financial_review->>'financialMode' is distinct from 'unknown'
       or v_order.pos_conversion_key is distinct from p_financial_key
       or v_operation.operation_type not in ('sale.cashier_inventory','sale.credit') then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    v_proof_order.pos_financial_review := v_order.pos_financial_review || jsonb_build_object(
      'financialKey',v_operation.idempotency_key,'requestHash',v_operation.request_hash,
      'operationType',v_operation.operation_type);
  end if;
  v_proof := private.pos_ecom_review_cloud_proof_v1(v_proof_order,p_financial_key,p_request_hash);
  if v_proof is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  -- Expiry is inventory lifecycle evidence, not financial rollback. Finish
  -- the already-paid sale without rebuilding or consuming the old reservation.
  v_expired_reservation := v_order.stock_reservation_status='expired'
    and not exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=v_license_id and r.order_id=v_order.id and r.status='reserved');
  if not v_expired_reservation
     and exists (select 1 from public.ecommerce_order_inventory_reservations r
       where r.license_id=v_license_id and r.order_id=v_order.id)
     and (v_order.stock_reservation_status is distinct from 'reserved'
       or v_order.stock_reservation_phase is distinct from 'fulfillment'
       or v_order.fulfillment_hold_expires_at is null
       or v_order.fulfillment_hold_expires_at <= now()
       or exists (select 1 from public.ecommerce_order_inventory_reservations r
         where r.license_id=v_license_id and r.order_id=v_order.id
           and (r.status is distinct from 'reserved'
             or r.reservation_phase is distinct from 'fulfillment'))) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_SALE_RECONCILIATION_REQUIRED',
      'La venta Cloud está confirmada; la reserva requiere conciliación.',
      jsonb_build_object('saleConfirmed',true,'generation',p_generation));
  end if;

  -- The proof requires preparing; the established helper is consequently
  -- a no-op here, preserving its contract without a trigger bypass.
  if not v_expired_reservation then
    perform private.ecommerce_ensure_pos_preparing_fulfillment_v1(v_order,
      v_auth->>'actor_type',coalesce(nullif(v_auth->>'staff_user_id',''),v_device),
      v_auth->>'actor_label');
  end if;
  update public.ecommerce_orders
    set status='converted_to_sale', converted_sale_id=v_order.pos_conversion_sale_id,
        converted_at=now(), pos_conversion_status='completed',
        pos_visibility_status='archived', updated_at=now(),
        pos_financial_review=v_order.pos_financial_review ||
          jsonb_build_object('state','cloud_sale_confirmed','terminalResolution',v_proof)
    where license_id=v_license_id and id=v_order.id;

  insert into public.ecommerce_order_events(order_id,portal_id,license_id,event_type,
    actor_type,actor_ref,message,payload)
  values(v_order.id,v_order.portal_id,v_license_id,'order_converted_to_pos_sale',
    v_auth->>'actor_type',coalesce(nullif(v_auth->>'staff_user_id',''),v_device),
    'Pedido convertido en venta de Punto de Venta',
    jsonb_build_object('saleId',v_order.pos_conversion_sale_id,
      'conversionKey',v_order.pos_conversion_key,'deviceRole',v_auth->>'device_role',
      'actorLabel',v_auth->>'actor_label',
      'inventoryDisposition',v_proof->>'inventoryDisposition'));
  perform private.broadcast_ecommerce_order_change_v1(v_license_id,v_order.id,
    'converted_to_sale','order_converted_to_pos_sale');
  return jsonb_build_object('success',true,'changed',true,'idempotent',false,
    'contractVersion',2,'orderId',v_order.id,'orderStatus','converted_to_sale',
    'conversionStatus','completed','convertedSaleId',v_order.pos_conversion_sale_id,
    'convertedAt',now(),'conversionKey',v_order.pos_conversion_key,
    'generation',p_generation,'state','cloud_sale_confirmed',
    'inventoryDisposition',v_proof->>'inventoryDisposition');
end;
$function$;
revoke all on function public.ecommerce_resolve_pos_cloud_sale_v1(text,text,text,text,uuid,uuid,uuid,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_resolve_pos_cloud_sale_v1(text,text,text,text,uuid,uuid,uuid,text,text)
  to anon, authenticated, service_role;

-- Old POS snapshots must never hand an active-protocol claim token to a
-- legacy PWA on the same device. Existing historical reads stay unchanged.
do $legacy_read$
declare
  v_oid regprocedure := 'private.ecommerce_order_pos_snapshot_v1(uuid,uuid,jsonb)'::regprocedure;
  v_definition text:=pg_get_functiondef(v_oid);
  v_anchor constant text:=$anchor$  v_is_owner := v_can_pos and v_order.pos_claim_token is not null and v_order.pos_claim_actor_ref = nullif(p_auth->>'device_id', '');$anchor$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from '8f550206a52ad3a47f9da7dc510fe706'
     or cardinality(string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_CLOUD_SNAPSHOT_DEFINITION_DRIFT';
  end if;
  v_definition:=replace(v_definition,v_anchor,v_anchor||$patch$
  if v_order.pos_financial_review->>'financialMode'='cloud' then v_is_owner:=false; end if;$patch$);
  if cardinality(string_to_array(v_definition,$anchor$    'posDraft', jsonb_strip_nulls($anchor$))<>2 then
    raise exception 'POS_ECOM_CLOUD_SNAPSHOT_PROJECTION_DRIFT';
  end if;
  execute replace(v_definition,$anchor$    'posDraft', jsonb_strip_nulls($anchor$,$patch$
    'cloudPreparationRequired', (
      v_order.pos_financial_review->>'financialMode'='cloud'
      or (v_order.pos_cloud_pristine and exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_order.license_id))
    ) is true,
    'posDraft', jsonb_strip_nulls($patch$);
end;
$legacy_read$;

create function private.pos_ecom_cloud_request_digest_v1(p_request jsonb)
returns text language sql immutable set search_path=''
as $function$
  select encode(extensions.digest(convert_to(p_request::text,'UTF8'),'sha256'),'hex');
$function$;
revoke all on function private.pos_ecom_cloud_request_digest_v1(jsonb) from public,anon,authenticated,service_role;

-- Legacy public claim must not win against a fresh enrolled order.
-- Use the very same order row lock as the new preparation RPC. The
-- internal authorized helper remains private for the atomic Cloud path.
do $legacy_admission$
declare
  v_oid regprocedure:='public.ecommerce_admin_claim_pos_draft(text,text,text,text,uuid,text)'::regprocedure;
  v_definition text:=pg_get_functiondef(v_oid);
  v_anchor constant text:=$anchor$  return private.ecommerce_admin_claim_pos_draft_authorized_v1(v_auth, p_order_id, p_request_key);$anchor$;
begin
  if (select md5(prosrc) from pg_proc where oid=v_oid) is distinct from 'bfb50a0baf6bce628f070b97e30b6140'
    or cardinality(string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_CLOUD_LEGACY_CLAIM_DEFINITION_DRIFT';
  end if;
  execute replace(v_definition,v_anchor,$patch$
  perform 1 from public.ecommerce_orders o
    where o.id=p_order_id and o.license_id=(v_auth->>'license_id')::uuid for update;
  if exists(select 1 from public.ecommerce_orders o
    join private.pos_ecom_cloud_authority_enrollment_v1 e on e.license_id=o.license_id
    where o.id=p_order_id and o.license_id=(v_auth->>'license_id')::uuid and o.pos_cloud_pristine) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_PREPARATION_REQUIRED');
  end if;
$patch$||v_anchor);
end;
$legacy_admission$;

-- Acquire early with no cash/FIN01 locks: there is no financial identity
-- yet. A lost response can repeat the exact order+authenticated origin
-- and recover the existing generation. No token exposure in legacy reads.
create function public.ecommerce_prepare_pos_cloud_authority_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth jsonb; v_context jsonb; v_order public.ecommerce_orders%rowtype;
  v_observed public.ecommerce_orders%rowtype;
  v_license uuid; v_device uuid; v_actor text; v_generation uuid;
  v_attempt text; v_draft text:='ecom-'||p_order_id::text;
  v_key text:='ecommerce:'||p_order_id::text; v_token uuid; v_result jsonb;
  v_locked_previous_key text; v_previous_state text;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_prepare_pos_cloud_authority_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_context:=private.validate_pos_sync_context(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token);
  v_license:=(v_context->>'license_id')::uuid; v_device:=(v_context->>'device_id')::uuid;
  v_actor:=private.resolve_cash_actor_key(v_context);
  if v_actor is null or v_device is null or v_actor is distinct from v_auth->>'actor_key'
     or not exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_license) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_AUTHORITY_DISABLED');
  end if;
  perform private.assert_cloud_sales_inventory_enabled(v_context);
  perform private.assert_pos_permission(v_context,'pos');
  -- A bound terminal generation must be fenced on its original K before the
  -- order lock. If another writer closes it concurrently, this request can
  -- safely observe and archive that exact terminal generation.
  select * into v_observed from public.ecommerce_orders o
    where o.license_id=v_license and o.id=p_order_id;
  v_previous_state:=v_observed.pos_financial_review->>'state';
  if v_previous_state in ('cloud_active','cloud_closed_without_dispatch') then
    v_locked_previous_key:=v_observed.pos_financial_review->>'financialKey';
    if nullif(v_locked_previous_key,'') is null then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
    end if;
    perform private.lock_financial_operation_v1(v_license,v_locked_previous_key);
    perform 1 from public.pos_financial_operations f
      where f.license_id=v_license and f.idempotency_key=v_locked_previous_key for update;
  end if;
  select * into v_order from public.ecommerce_orders o where o.license_id=v_license and o.id=p_order_id for update;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review_generation is not null then
    if v_order.pos_financial_review->>'state'='cloud_preparing'
       and v_order.pos_financial_review->>'protectedByActorKey'=v_actor
       and v_order.pos_financial_review->>'protectedByDeviceRef'=v_device::text then
      return jsonb_build_object('success',true,'idempotent',true,'state','cloud_preparing',
        'generation',v_order.pos_financial_review_generation,'attemptId',v_order.pos_conversion_attempt_id,
        'claimToken',v_order.pos_claim_token,'orderId',v_order.id,'draftId',v_order.pos_draft_id,
        'actorKey',v_actor,'deviceRef',v_device,
        'predecessorGeneration',v_order.pos_financial_review->>'successorOfGeneration',
        'predecessorAttemptId',v_order.pos_financial_review->>'predecessorAttemptId',
        'predecessorFinancialKey',v_order.pos_financial_review->>'predecessorFinancialKey',
        'predecessorRequestHash',v_order.pos_financial_review->>'predecessorRequestHash',
        'predecessorRequestDigest',v_order.pos_financial_review->>'predecessorRequestDigest',
        'predecessorTerminalResolution',v_order.pos_financial_review->'predecessorTerminalResolution');
    end if;
    if v_order.pos_financial_review->>'state' in ('cloud_closed_before_binding','cloud_closed_without_dispatch')
       and v_order.pos_financial_review->>'protectedByActorKey'=v_actor
       and v_order.pos_financial_review->>'protectedByDeviceRef'=v_device::text then
      if v_order.pos_financial_review->>'state'='cloud_closed_without_dispatch'
         and (v_locked_previous_key is distinct from v_order.pos_financial_review->>'financialKey'
           or v_observed.pos_financial_review_generation is distinct from v_order.pos_financial_review_generation) then
        return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
      end if;
      if not private.pos_ecom_cloud_successor_eligible_v1(v_order) then
        return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
      end if;
      v_generation:=extensions.gen_random_uuid();
      v_attempt:=extensions.gen_random_uuid()::text;
      insert into private.pos_ecom_cloud_authority_history_v1(
        license_id,order_id,generation,state,actor_key,device_id,attempt_id,sale_id,conversion_key,
        financial_key,request_hash,request_digest,operation_type,terminal_resolution,protected_at,closed_at)
      values(v_license,v_order.id,v_order.pos_financial_review_generation,
        v_order.pos_financial_review->>'state',v_actor,v_device,v_order.pos_conversion_attempt_id,
        v_order.pos_conversion_sale_id,v_order.pos_conversion_key,
        nullif(v_order.pos_financial_review->>'financialKey',''),
        nullif(v_order.pos_financial_review->>'requestHash',''),
        nullif(v_order.pos_financial_review->>'requestDigest',''),
        nullif(v_order.pos_financial_review->>'operationType',''),
        v_order.pos_financial_review->'terminalResolution',
        (v_order.pos_financial_review->>'protectedAt')::timestamptz,
        (v_order.pos_financial_review #>> '{terminalResolution,closedAt}')::timestamptz);
      update public.ecommerce_orders set
        pos_conversion_attempt_id=v_attempt,
        pos_conversion_started_at=now(),
        pos_financial_review_generation=v_generation,
        pos_financial_review=jsonb_build_object('state','cloud_preparing','financialMode','cloud',
          'freshCloudProtocol',true,'successorOfGeneration',v_order.pos_financial_review_generation,
          'predecessorTerminalResolution',v_order.pos_financial_review->'terminalResolution',
          'predecessorAttemptId',v_order.pos_conversion_attempt_id,
          'predecessorFinancialKey',v_order.pos_financial_review->>'financialKey',
          'predecessorRequestHash',v_order.pos_financial_review->>'requestHash',
          'predecessorRequestDigest',v_order.pos_financial_review->>'requestDigest',
          'predecessorOperationType',v_order.pos_financial_review->>'operationType',
          'protectedAt',now(),'protectedByActorKey',v_actor,'protectedByDeviceRef',v_device,
          'originalConversionAttemptId',v_attempt,'originalConversionSaleId',v_order.pos_conversion_sale_id,
          'originalConversionKey',v_order.pos_conversion_key,
          'financialKey',null,'requestHash',null,'requestDigest',null,'terminalResolution',null)
        where license_id=v_license and id=p_order_id;
      return jsonb_build_object('success',true,'idempotent',false,'state','cloud_preparing',
        'generation',v_generation,'attemptId',v_attempt,'claimToken',v_order.pos_claim_token,
        'orderId',v_order.id,'draftId',v_order.pos_draft_id,'actorKey',v_actor,'deviceRef',v_device,
        'predecessorGeneration',v_order.pos_financial_review_generation,
        'predecessorAttemptId',v_order.pos_conversion_attempt_id,
        'predecessorFinancialKey',v_order.pos_financial_review->>'financialKey',
        'predecessorRequestHash',v_order.pos_financial_review->>'requestHash',
        'predecessorRequestDigest',v_order.pos_financial_review->>'requestDigest',
        'predecessorOperationType',v_order.pos_financial_review->>'operationType',
        'predecessorTerminalResolution',v_order.pos_financial_review->'terminalResolution');
    end if;
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if not v_order.pos_cloud_pristine or v_order.status is distinct from 'accepted'
     or v_order.fulfillment_status is distinct from 'accepted'
     or v_order.pos_draft_status is distinct from 'none'
     or v_order.stock_reservation_status is distinct from 'reserved'
     or v_order.stock_reservation_phase is distinct from 'fulfillment'
     or v_order.fulfillment_hold_expires_at is null or v_order.fulfillment_hold_expires_at<=now()
     or exists(select 1 from public.pos_financial_operations f where f.license_id=v_license
       and f.canonical_request #>> '{sale,id}'=v_draft)
     or exists(select 1 from public.pos_idempotency_keys k where k.license_id=v_license and k.idempotency_key=v_key)
     or exists(select 1 from public.pos_sales s where s.license_id=v_license
       and (s.id=v_draft or s.local_sale_id=v_draft or s.ecommerce_order_id=p_order_id)) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  v_generation:=extensions.gen_random_uuid(); v_attempt:=extensions.gen_random_uuid()::text;
  v_result:=private.ecommerce_admin_claim_pos_draft_authorized_v1(v_auth,p_order_id,'cloud-authority:'||v_generation::text);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_CLAIM_FAILED' using errcode='P0001'; end if;
  select pos_claim_token into v_token from public.ecommerce_orders where id=p_order_id and license_id=v_license;
  v_result:=private.ecommerce_admin_confirm_pos_draft_authorized_v1(v_auth,p_order_id,v_token,v_draft);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_PREPARE_FAILED' using errcode='P0001'; end if;
  v_result:=private.ecommerce_begin_pos_conversion_authorized_v1(v_auth,p_order_id,v_token,v_draft,v_attempt,v_draft,v_key);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_BEGIN_FAILED' using errcode='P0001'; end if;
  update public.ecommerce_orders set pos_financial_review_generation=v_generation,
    pos_financial_review=jsonb_build_object('state','cloud_preparing','financialMode','cloud',
      'freshCloudProtocol',true,'protectedAt',now(),'protectedByActorKey',v_actor,'protectedByDeviceRef',v_device,
      'originalConversionAttemptId',v_attempt,'originalConversionSaleId',v_draft,'originalConversionKey',v_key,
      'financialKey',null,'requestHash',null,'requestDigest',null,'terminalResolution',null)
    where id=p_order_id and license_id=v_license;
  return jsonb_build_object('success',true,'idempotent',false,'state','cloud_preparing',
    'generation',v_generation,'attemptId',v_attempt,'claimToken',v_token,
    'orderId',p_order_id,'draftId',v_draft,'actorKey',v_actor,'deviceRef',v_device);
end;
$function$;
revoke all on function public.ecommerce_prepare_pos_cloud_authority_v1(text,text,text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_prepare_pos_cloud_authority_v1(text,text,text,text,uuid) to anon,authenticated,service_role;

-- No K exists yet. The row lock is enough because the R2B guard denies
-- every financial writer before binding and after this terminal state.
create function public.ecommerce_close_pos_cloud_preparation_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_generation uuid
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_auth jsonb; v_order public.ecommerce_orders%rowtype;
  v_terminal jsonb;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_close_pos_cloud_preparation_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  select * into v_order from public.ecommerce_orders o where o.license_id=(v_auth->>'license_id')::uuid and o.id=p_order_id for update;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review_generation is distinct from p_generation
     or p_generation is null
     or v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_auth->>'actor_key'
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_auth->>'device_id' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if v_order.pos_financial_review->>'state'='cloud_closed_before_binding' then
    return jsonb_build_object('success',true,'idempotent',true,'generation',p_generation,
      'attemptId',v_order.pos_conversion_attempt_id,'state','cloud_closed_before_binding',
      'terminalResolution',v_order.pos_financial_review->'terminalResolution');
  end if;
  if v_order.pos_financial_review->>'state' is distinct from 'cloud_preparing' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  v_terminal:=jsonb_build_object('kind','cloud_closed_before_binding','generation',p_generation,
      'attemptId',v_order.pos_conversion_attempt_id,'closedAt',now());
  update public.ecommerce_orders set pos_financial_review=v_order.pos_financial_review||jsonb_build_object(
    'state','cloud_closed_before_binding','terminalResolution',v_terminal)
    where id=p_order_id and license_id=v_order.license_id;
  return jsonb_build_object('success',true,'idempotent',false,'generation',p_generation,
    'attemptId',v_order.pos_conversion_attempt_id,'state','cloud_closed_before_binding',
    'terminalResolution',v_terminal);
end;
$function$;
revoke all on function public.ecommerce_close_pos_cloud_preparation_v1(text,text,text,text,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_close_pos_cloud_preparation_v1(text,text,text,text,uuid,uuid) to anon,authenticated,service_role;

-- Owner-scoped read. Unlike preparation this cannot allocate an authority.
create function public.ecommerce_get_pos_cloud_authority_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_generation uuid,p_claim_token uuid
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_auth jsonb; v_order public.ecommerce_orders%rowtype; v_license uuid;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_get_pos_cloud_authority_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_license:=(v_auth->>'license_id')::uuid;
  select * into v_order from public.ecommerce_orders o where o.license_id=v_license and o.id=p_order_id;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if p_generation is null or p_claim_token is null
     or v_order.pos_financial_review_generation is distinct from p_generation
     or v_order.pos_claim_token is distinct from p_claim_token
     or v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_auth->>'actor_key'
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_auth->>'device_id' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  return jsonb_build_object('success',true,'contractVersion',2,'orderId',v_order.id,
    'generation',p_generation,'state',v_order.pos_financial_review->>'state',
    'actorKey',v_auth->>'actor_key','deviceRef',v_auth->>'device_id',
    'orderStatus',v_order.status,'draftStatus',v_order.pos_draft_status,'draftId',v_order.pos_draft_id,
    'conversionStatus',v_order.pos_conversion_status,'attemptId',v_order.pos_conversion_attempt_id,
    'reservedSaleId',v_order.pos_conversion_sale_id,'conversionKey',v_order.pos_conversion_key,
    'conversionStartedAt',v_order.pos_conversion_started_at,
    'convertedSaleId',v_order.converted_sale_id,'convertedAt',v_order.converted_at,
    'financialKey',v_order.pos_financial_review->>'financialKey','requestHash',v_order.pos_financial_review->>'requestHash',
    'operationType',v_order.pos_financial_review->>'operationType',
    'previousGenerations',coalesce((select jsonb_agg(jsonb_build_object(
      'generation',h.generation,'state',h.state,'actorKey',h.actor_key,'deviceRef',h.device_id,
      'attemptId',h.attempt_id,'saleId',h.sale_id,'conversionKey',h.conversion_key,
      'financialKey',h.financial_key,'requestHash',h.request_hash,'requestDigest',h.request_digest,
      'operationType',h.operation_type,
      'terminalResolution',h.terminal_resolution,'protectedAt',h.protected_at,'closedAt',h.closed_at,
      'archivedAt',h.archived_at) order by h.archived_at,h.generation)
      from private.pos_ecom_cloud_authority_history_v1 h
      where h.license_id=v_license and h.order_id=v_order.id),'[]'::jsonb),
    'successorOfGeneration',v_order.pos_financial_review->>'successorOfGeneration',
    'preparationEligible',(
      v_order.pos_financial_review->>'state'='cloud_preparing'
      and v_order.status='accepted' and v_order.fulfillment_status='preparing'
      and v_order.pos_draft_status='prepared' and v_order.pos_conversion_status='reserved'
      and v_order.stock_reservation_status='reserved' and v_order.stock_reservation_phase='fulfillment'
      and v_order.fulfillment_hold_expires_at>now()
      and exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_license)
    ) is true);
end;
$function$;
revoke all on function public.ecommerce_get_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_get_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,uuid) to anon,authenticated,service_role;

-- Explicit confirmation entry for a never-claimed fresh order. K/H are
-- bound before any dispatch; H remains the existing FIN01 canonical hash.
-- A separate raw request digest binds noncanonical execution metadata too.
create function public.ecommerce_acquire_pos_cloud_authority_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_financial_key text,p_request_hash text,p_request jsonb,
  p_operation_type text default 'sale.cashier_inventory'
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth jsonb; v_context jsonb; v_order public.ecommerce_orders%rowtype;
  v_cash public.pos_cash_sessions%rowtype;
  v_license uuid; v_device uuid; v_actor text; v_station text;
  v_generation uuid; v_attempt text; v_draft text:='ecom-'||p_order_id::text;
  v_key text:='ecommerce:'||p_order_id::text; v_token uuid; v_result jsonb;
  v_canonical jsonb; v_digest text;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_acquire_pos_cloud_authority_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_context:=private.validate_pos_sync_context(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token);
  v_license:=(v_context->>'license_id')::uuid;
  v_device:=(v_context->>'device_id')::uuid;
  v_actor:=private.resolve_cash_actor_key(v_context);
  if v_actor is null or v_device is null or v_actor is distinct from v_auth->>'actor_key'
     or not exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_license) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_AUTHORITY_DISABLED');
  end if;
  perform private.assert_cloud_sales_inventory_enabled(v_context);
  if p_operation_type='sale.credit' then
    perform private.assert_cloud_sales_credit_enabled(v_context);
    perform private.assert_pos_permission(v_context,'customers');
  elsif p_operation_type is distinct from 'sale.cashier_inventory' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_INVALID_ARGUMENT');
  end if;
  perform private.assert_pos_permission(v_context,'pos');
  if p_order_id is null or p_financial_key is null
     or p_financial_key !~ ('^ecommerce:'||p_order_id::text||':[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     or p_request_hash is null or p_request_hash !~ '^sha256:[0-9a-f]{64}$'
     or p_request #>> '{sale,id}' is distinct from v_draft
     or p_request #>> '{sale,local_sale_id}' is distinct from v_draft
     or p_request #>> '{sale,sales_channel}' is distinct from 'ecommerce'
     or p_request #>> '{sale,ecommerce_order_id}' is distinct from p_order_id::text
     or p_request #>> '{sale,metadata,ecommerceConversionKey}' is distinct from v_key
     or p_request #> '{sale,metadata,cloudAuthorityGeneration}' is not null
     or p_request #> '{sale,metadata,directPartialInventoryAuthorization}' is not null
     or p_request ? 'restaurant_settlement' then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_INVALID_ARGUMENT');
  end if;
  v_canonical:=private.canonical_financial_request_v1(p_operation_type,p_request);
  if p_operation_type='sale.credit' and (
       nullif(v_canonical->>'customer_id','') is null
       or v_canonical #>> '{sale,customer_id}' is distinct from v_canonical->>'customer_id'
       or v_canonical #>> '{sale,payment_method}' not in ('credit','mixed_credit')
       or coalesce((v_canonical #>> '{sale,amount_paid}')::numeric,0)<0
       or coalesce((v_canonical #>> '{sale,balance_due}')::numeric,0)<=0
       or (coalesce((v_canonical #>> '{sale,amount_paid}')::numeric,0)
         + coalesce((v_canonical #>> '{sale,balance_due}')::numeric,0)) is distinct from (v_canonical #>> '{sale,total}')::numeric
     ) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_INVALID_ARGUMENT');
  end if;
  v_digest:=private.pos_ecom_cloud_request_digest_v1(p_request);
  v_station:=private.resolve_financial_cash_station_v1(v_license,v_device);
  select * into v_cash from public.pos_cash_sessions c
    where c.license_id=v_license and c.id=v_canonical->>'cash_session_id' and c.deleted_at is null for update;
  if v_cash.id is null or v_cash.status is distinct from 'open' or v_station is null
     or v_cash.cash_station_id is distinct from v_station
     or v_cash.actor_key is distinct from v_actor
     or p_request_hash is distinct from private.financial_operation_hash(p_operation_type,v_canonical,v_actor,v_cash.id,v_station) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_AUTHORITY_INVALID_FINANCIAL_IDENTITY');
  end if;
  perform private.lock_financial_operation_v1(v_license,p_financial_key);
  -- Never adopt a preexisting financial key. Replays of acquisition are
  -- handled below using the exact persisted generation, not a new key.
  select * into v_order from public.ecommerce_orders o
    where o.license_id=v_license and o.id=p_order_id for update;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review_generation is not null then
    if v_order.pos_financial_review->>'state'='cloud_preparing'
       and p_financial_key=v_key||':'||v_order.pos_financial_review_generation::text
       and v_order.pos_financial_review->>'protectedByActorKey'=v_actor
       and v_order.pos_financial_review->>'protectedByDeviceRef'=v_device::text
       and v_order.stock_reservation_status='reserved'
       and v_order.stock_reservation_phase='fulfillment'
       and v_order.fulfillment_hold_expires_at>now()
       and p_operation_type in ('sale.cashier_inventory','sale.credit')
       and (v_canonical #>> '{sale,total}')::numeric=v_order.total
       and not exists(select 1 from public.pos_financial_operations f where f.license_id=v_license
         and (f.idempotency_key=p_financial_key or f.canonical_request #>> '{sale,id}'=v_draft))
       and not exists(select 1 from public.pos_idempotency_keys k where k.license_id=v_license and k.idempotency_key in (p_financial_key,v_key))
       and not exists(select 1 from public.pos_sales s where s.license_id=v_license and
         (s.id=v_draft or s.local_sale_id=v_draft or s.ecommerce_order_id=p_order_id)) then
      update public.ecommerce_orders set pos_financial_review=v_order.pos_financial_review||jsonb_build_object(
        'state','cloud_active','financialKey',p_financial_key,'requestHash',p_request_hash,
        'requestDigest',v_digest,'operationType',p_operation_type)
        where id=p_order_id and license_id=v_license;
      return jsonb_build_object('success',true,'idempotent',false,'generation',v_order.pos_financial_review_generation,
        'attemptId',v_order.pos_conversion_attempt_id,'claimToken',v_order.pos_claim_token,'financialKey',p_financial_key);
    end if;
    if v_order.pos_financial_review->>'state'='cloud_active'
       and v_order.pos_financial_review->>'financialKey'=p_financial_key
       and v_order.pos_financial_review->>'requestHash'=p_request_hash
       and v_order.pos_financial_review->>'requestDigest'=v_digest
       and v_order.pos_financial_review->>'operationType'=p_operation_type
       and v_order.pos_financial_review->>'protectedByActorKey'=v_actor
       and v_order.pos_financial_review->>'protectedByDeviceRef'=v_device::text then
      return jsonb_build_object('success',true,'idempotent',true,'generation',v_order.pos_financial_review_generation,
        'attemptId',v_order.pos_conversion_attempt_id,'claimToken',v_order.pos_claim_token,'financialKey',p_financial_key);
    end if;
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if not v_order.pos_cloud_pristine or v_order.status is distinct from 'accepted'
     or v_order.fulfillment_status is distinct from 'accepted'
     or v_order.pos_draft_status is distinct from 'none'
     or v_order.stock_reservation_status is distinct from 'reserved'
     or v_order.stock_reservation_phase is distinct from 'fulfillment'
     or v_order.fulfillment_hold_expires_at is null or v_order.fulfillment_hold_expires_at<=now()
     or (v_canonical #>> '{sale,total}')::numeric is distinct from v_order.total
     or exists(select 1 from public.pos_financial_operations f where f.license_id=v_license
       and (f.idempotency_key=p_financial_key or f.canonical_request #>> '{sale,id}'=v_draft))
     or exists(select 1 from public.pos_idempotency_keys k where k.license_id=v_license and k.idempotency_key in (p_financial_key,v_key))
     or exists(select 1 from public.pos_sales s where s.license_id=v_license
       and (s.id=v_draft or s.local_sale_id=v_draft or s.ecommerce_order_id=p_order_id)) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  v_generation:=extensions.gen_random_uuid();
  v_attempt:=extensions.gen_random_uuid()::text;
  -- The row lock spans all three existing lifecycle operations. Legacy
  -- clients cannot observe an intermediate unprotected claim.
  v_result:=private.ecommerce_admin_claim_pos_draft_authorized_v1(v_auth,p_order_id,'cloud-authority:'||v_generation::text);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_CLAIM_FAILED' using errcode='P0001'; end if;
  select pos_claim_token into v_token from public.ecommerce_orders where id=p_order_id and license_id=v_license;
  v_result:=private.ecommerce_admin_confirm_pos_draft_authorized_v1(v_auth,p_order_id,v_token,v_draft);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_PREPARE_FAILED' using errcode='P0001'; end if;
  v_result:=private.ecommerce_begin_pos_conversion_authorized_v1(v_auth,p_order_id,v_token,v_draft,v_attempt,v_draft,v_key);
  if v_result->>'success' is distinct from 'true' then raise exception 'ECOMMERCE_POS_CLOUD_BEGIN_FAILED' using errcode='P0001'; end if;
  update public.ecommerce_orders set pos_financial_review_generation=v_generation,
    pos_financial_review=jsonb_build_object('state','cloud_active','financialMode','cloud',
      'freshCloudProtocol',true,'protectedAt',now(),'protectedByActorKey',v_actor,'protectedByDeviceRef',v_device,
      'originalConversionAttemptId',v_attempt,'originalConversionSaleId',v_draft,'originalConversionKey',v_key,
      'financialKey',p_financial_key,'requestHash',p_request_hash,'requestDigest',v_digest,
      'operationType',p_operation_type,'terminalResolution',null)
    where id=p_order_id and license_id=v_license;
  return jsonb_build_object('success',true,'idempotent',false,'generation',v_generation,
    'attemptId',v_attempt,'claimToken',v_token,'financialKey',p_financial_key);
end;
$function$;
revoke all on function public.ecommerce_acquire_pos_cloud_authority_v1(text,text,text,text,uuid,text,text,jsonb,text) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_acquire_pos_cloud_authority_v1(text,text,text,text,uuid,text,text,jsonb,text) to anon,authenticated,service_role;

-- The admission context is inserted before FIN01 without any order lock;
-- the effective R2B writer validates it under the order lock against the
-- real processing FIN01 record. A late request cannot race past closure.
create function public.ecommerce_execute_pos_cloud_authority_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_generation uuid,p_financial_key text,p_request_hash text,p_request jsonb,p_sync_contract jsonb,
  p_operation_type text default 'sale.cashier_inventory'
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_auth jsonb; v_order public.ecommerce_orders%rowtype; v_license uuid; v_device uuid; v_actor text;
  v_request jsonb; v_result jsonb; v_tx xid8:=pg_current_xact_id();
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_execute_pos_cloud_authority_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_license:=(v_auth->>'license_id')::uuid; v_device:=(v_auth->>'device_id')::uuid; v_actor:=v_auth->>'actor_key';
  select * into v_order from public.ecommerce_orders o where o.license_id=v_license and o.id=p_order_id;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or v_order.pos_financial_review_generation is distinct from p_generation
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_actor
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_device::text
     or v_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
     or v_order.pos_financial_review->>'requestHash' is distinct from p_request_hash
     or v_order.pos_financial_review->>'operationType' is distinct from p_operation_type
     or p_operation_type not in ('sale.cashier_inventory','sale.credit')
     or v_order.pos_financial_review->>'requestDigest' is distinct from private.pos_ecom_cloud_request_digest_v1(p_request)
     or not exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_license) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  insert into private.pos_ecom_cloud_dispatch_context_v1(
    transaction_id,license_id,order_id,generation,actor_key,device_id,financial_key,request_hash,operation_type)
  values(v_tx,v_license,p_order_id,p_generation,v_actor,v_device,p_financial_key,p_request_hash,p_operation_type);
  v_request:=jsonb_set(p_request,'{sale,metadata,cloudAuthorityGeneration}',to_jsonb(p_generation::text),true);
  v_result:=public.pos_execute_financial_operation_v2(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    p_financial_key,p_request_hash,p_operation_type,v_request,p_sync_contract);
  delete from private.pos_ecom_cloud_dispatch_context_v1 where transaction_id=v_tx and license_id=v_license and order_id=p_order_id;
  return v_result;
end;
$function$;
revoke all on function public.ecommerce_execute_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,text,text,jsonb,jsonb,text) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_execute_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,text,text,jsonb,jsonb,text) to anon,authenticated,service_role;

create function public.ecommerce_close_pos_cloud_authority_v1(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_generation uuid,p_financial_key text,p_request_hash text
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare v_auth jsonb; v_order public.ecommerce_orders%rowtype; v_license uuid; v_proof jsonb;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,'ecommerce_close_pos_cloud_authority_v1');
  if coalesce((v_auth->>'success')::boolean,false) is false then return v_auth; end if;
  v_license:=(v_auth->>'license_id')::uuid;
  -- K lock is stable even when no FIN01 record exists. No cash or inventory
  -- effects; no cash lock required. Then lock the FIN01 row, then the order.
  perform private.lock_financial_operation_v1(v_license,p_financial_key);
  perform 1 from public.pos_financial_operations f where f.license_id=v_license and f.idempotency_key=p_financial_key for update;
  select * into v_order from public.ecommerce_orders o where o.license_id=v_license and o.id=p_order_id for update;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
     or v_order.pos_financial_review_generation is distinct from p_generation
     or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_auth->>'actor_key'
     or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_auth->>'device_id'
     or v_order.pos_financial_review->>'financialKey' is distinct from p_financial_key
     or v_order.pos_financial_review->>'requestHash' is distinct from p_request_hash then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  if v_order.pos_financial_review->>'state'='cloud_closed_without_dispatch' then
    return jsonb_build_object('success',true,'idempotent',true,'generation',p_generation,
      'attemptId',v_order.pos_conversion_attempt_id,'state','cloud_closed_without_dispatch',
      'financialKey',p_financial_key,'requestHash',p_request_hash,
      'terminalResolution',v_order.pos_financial_review->'terminalResolution');
  end if;
  v_proof:=private.pos_ecom_cloud_negative_proof_v1(v_order);
  if v_proof is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
  end if;
  update public.ecommerce_orders set pos_financial_review=v_order.pos_financial_review||
    jsonb_build_object('state','cloud_closed_without_dispatch','terminalResolution',v_proof)
    where id=p_order_id and license_id=v_license;
  return jsonb_build_object('success',true,'idempotent',false,'generation',p_generation,
    'attemptId',v_order.pos_conversion_attempt_id,'state','cloud_closed_without_dispatch',
    'financialKey',p_financial_key,'requestHash',p_request_hash,'terminalResolution',v_proof);
end;
$function$;
revoke all on function public.ecommerce_close_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_close_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,text,text) to anon,authenticated,service_role;

-- Negative closure retains its generation in immutable history before a safe
-- successor can be admitted. No Local exclusion, Shadow effects or enrollment
-- for disconnected legacy clients are claimed by this migration.
-- Legacy unprotected orders retain their existing behavior. A protected
-- Local sale may still exist on a disconnected old PWA; the server never
-- treats a missing sale as proof that such a writer has been excluded.
commit;
