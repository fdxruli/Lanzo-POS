-- ECOM-POS-READY-CONVERSION-P1
-- A legitimate ready fulfillment state can complete the same already-paid
-- generationless POS conversion while its original fulfillment reservation is
-- still live. The shared FIN01 proof and legacy completion gate remain the
-- only authorization; expired holds continue through reconciliation only.
set local lock_timeout = '5s';

do $ready_proof_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$or p_order.fulfillment_status is distinct from 'preparing'$anchor$;
  v_patch constant text := $patch$or (p_order.fulfillment_status is distinct from 'preparing'
       and p_order.fulfillment_status is distinct from 'ready')$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_READY_PROOF_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$ready_proof_patch$;

do $ready_completion_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$and p_order.fulfillment_status='preparing'$anchor$;
  v_patch constant text := $patch$and p_order.fulfillment_status in ('preparing','ready')$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_READY_COMPLETION_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$ready_completion_patch$;

alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) owner to postgres;
alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) security definer;
alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) set search_path = '';
revoke all on function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)
  from public,anon,authenticated,service_role;

alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) owner to postgres;
alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) security definer;
alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) set search_path = '';
revoke all on function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) from public,anon,authenticated,service_role;

-- A hold can be overdue while its reservation row is still reserved. The
-- only permitted conversion in that state is the existing audited
-- generationless reconciliation after the exact completed-sale proof. The
-- AFTER lifecycle trigger consumes the reservation and decrements committed
-- stock once; it never applies another physical stock movement.
create function private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(
  p_old public.ecommerce_orders,
  p_new public.ecommerce_orders
) returns boolean language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_proof jsonb;
  v_sale_id text;
  v_operation_id uuid;
  v_reservation_count bigint;
  v_reserved_fulfillment_count bigint;
  v_consumed_count bigint;
  v_consumed_event_count bigint;
  v_consumed_event_reservation_count bigint;
begin
  if p_old.pos_financial_review_generation is not null
     or p_old.pos_financial_review is not null
     or p_old.pos_claim_actor_ref is distinct from p_old.pos_conversion_actor_ref
     or p_old.stock_reservation_status is distinct from 'reserved'
     or p_old.stock_reservation_phase is distinct from 'fulfillment'
     or p_old.fulfillment_hold_expires_at is null
     or p_old.fulfillment_hold_expires_at > now() then
    return false;
  end if;

  v_proof := private.pos_ecom_existing_sale_proof_v1(p_old);
  if v_proof is null
     or v_proof->>'saleId' is distinct from p_old.pos_conversion_sale_id
     or nullif(v_proof->>'operationId','') is null then
    return false;
  end if;
  v_sale_id := v_proof->>'saleId';
  v_operation_id := (v_proof->>'operationId')::uuid;
  if not private.pos_ecom_reconciliation_audit_valid_v1(
       p_old,v_sale_id,v_operation_id,true) then
    return false;
  end if;

  if not exists(select 1 from public.ecommerce_order_inventory_reservations r
     where r.license_id=p_old.license_id and r.order_id=p_old.id) then
    return false;
  end if;

  -- Original accepted -> converted projection. The audit row was inserted by
  -- ecommerce_reconcile_pos_financial_sale_v1 in this same transaction.
  if p_old.status='accepted'
     and p_old.pos_draft_status='prepared'
     and p_old.pos_conversion_status='reserved'
     and p_old.converted_sale_id is null
     and p_new.status='converted_to_sale'
     and p_new.converted_sale_id=v_sale_id
     and p_new.converted_at=now()
     and p_new.pos_conversion_status='completed'
     and p_new.pos_visibility_status='archived'
     and p_new.pos_financial_review_generation is null
     and p_new.pos_financial_review is null
     and (to_jsonb(p_new)-array['public_order_code','status','converted_sale_id','converted_at',
       'pos_conversion_status','pos_visibility_status','updated_at'])
       =(to_jsonb(p_old)-array['public_order_code','status','converted_sale_id','converted_at',
       'pos_conversion_status','pos_visibility_status','updated_at']) then
    select count(*),
           count(*) filter(where r.status='reserved' and r.reservation_phase='fulfillment')
      into v_reservation_count,v_reserved_fulfillment_count
      from public.ecommerce_order_inventory_reservations r
     where r.license_id=p_old.license_id and r.order_id=p_old.id;
    return v_reservation_count>0 and v_reservation_count=v_reserved_fulfillment_count;
  end if;

  -- Exact nested projection performed by the established reservation
  -- lifecycle trigger after that audited conversion. Require every original
  -- reservation and its server-created consume event before accepting it.
  if p_old.status='converted_to_sale'
     and p_old.pos_conversion_status='completed'
     and p_old.converted_sale_id=v_sale_id
     and p_new.status=p_old.status
     and p_new.pos_conversion_status=p_old.pos_conversion_status
     and p_new.converted_sale_id=p_old.converted_sale_id
     and p_new.stock_reservation_status='consumed'
     and p_new.stock_reservation_phase is null
     and p_new.stock_reservation_expires_at is null
     and p_new.fulfillment_hold_expires_at is null
     and p_new.updated_at=now()
     and (to_jsonb(p_new)-array['public_order_code','stock_reservation_status',
       'stock_reservation_expires_at','stock_reservation_phase','fulfillment_hold_expires_at','updated_at'])
       =(to_jsonb(p_old)-array['public_order_code','stock_reservation_status',
       'stock_reservation_expires_at','stock_reservation_phase','fulfillment_hold_expires_at','updated_at']) then
    select count(*),
           count(*) filter(where r.status='consumed'
             and r.reservation_phase='fulfillment'
             and r.consumed_at=now()
             and r.metadata->>'finalizationKey'='ecommerce:consume:'||v_sale_id||':'||r.id::text)
      into v_reservation_count,v_consumed_count
      from public.ecommerce_order_inventory_reservations r
     where r.license_id=p_old.license_id and r.order_id=p_old.id;
    if v_reservation_count=0 or v_reservation_count<>v_consumed_count then
      return false;
    end if;
    select count(*),count(distinct e.reservation_id)
      into v_consumed_event_count,v_consumed_event_reservation_count
      from public.ecommerce_order_inventory_reservations r
      join public.ecommerce_order_inventory_reservation_events e
        on e.license_id=r.license_id and e.order_id=r.order_id and e.reservation_id=r.id
       and e.transition='consumed'
       and e.idempotency_key='ecommerce:consume:'||v_sale_id||':'||r.id::text
     where r.license_id=p_old.license_id and r.order_id=p_old.id
       and r.status='consumed'
       and r.metadata->>'finalizationKey'='ecommerce:consume:'||v_sale_id||':'||r.id::text;
    return v_consumed_event_count=v_reservation_count
      and v_consumed_event_reservation_count=v_reservation_count
      and not exists(select 1 from public.ecommerce_order_inventory_reservations r
        where r.license_id=p_old.license_id and r.order_id=p_old.id
          and r.status is distinct from 'consumed');
  end if;

  return false;
end;
$function$;
alter function private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(
  public.ecommerce_orders,public.ecommerce_orders
) owner to postgres;
alter function private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(
  public.ecommerce_orders,public.ecommerce_orders
) security definer;
alter function private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(
  public.ecommerce_orders,public.ecommerce_orders
) set search_path = '';
revoke all on function private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(
  public.ecommerce_orders,public.ecommerce_orders
) from public,anon,authenticated,service_role;

-- A terminal Cloud close has a durable no-dispatch proof, so expiry may
-- release its hold. Keep every active, historical-unknown, or sale-linked
-- conversion blocked. Revalidate the closed state, original identity,
-- reservation ownership, and absence of financial/idempotency evidence.
create function private.pos_ecom_closed_no_dispatch_expiry_valid_v1(
  p_order public.ecommerce_orders
) returns boolean language sql stable security definer set search_path = ''
as $function$
  select coalesce(
    (p_order).pos_financial_review_generation is not null
    and (p_order).pos_financial_review->>'state' in (
      'cloud_closed_before_binding','cloud_closed_without_dispatch')
    and (p_order).pos_financial_review->>'financialMode'='cloud'
    and (p_order).pos_financial_review->>'freshCloudProtocol'='true'
    and (p_order).pos_financial_review #>> '{terminalResolution,kind}'=
      (p_order).pos_financial_review->>'state'
    and (p_order).pos_financial_review #>> '{terminalResolution,generation}'=
      (p_order).pos_financial_review_generation::text
    and (p_order).pos_financial_review #>> '{terminalResolution,attemptId}'=
      (p_order).pos_conversion_attempt_id
    and nullif((p_order).pos_financial_review #>> '{terminalResolution,closedAt}','') is not null
    and (p_order).pos_financial_review->>'originalConversionAttemptId'=
      (p_order).pos_conversion_attempt_id
    and (p_order).pos_financial_review->>'originalConversionSaleId'=
      (p_order).pos_conversion_sale_id
    and (p_order).pos_financial_review->>'originalConversionKey'=
      (p_order).pos_conversion_key
    and (p_order).pos_conversion_key='ecommerce:'||(p_order).id::text
    and (p_order).pos_conversion_sale_id='ecom-'||(p_order).id::text
    and (p_order).pos_draft_id=(p_order).pos_conversion_sale_id
    and (p_order).status='accepted'
    and (p_order).pos_draft_status='prepared'
    and (p_order).pos_conversion_status='reserved'
    and (p_order).converted_sale_id is null
    and (p_order).pos_claim_actor_ref=(p_order).pos_conversion_actor_ref
    and nullif((p_order).pos_financial_review->>'protectedByActorKey','') is not null
    and (p_order).pos_financial_review->>'protectedByDeviceRef'=(p_order).pos_conversion_actor_ref
    and (p_order).stock_reservation_status='reserved'
    and (p_order).stock_reservation_phase='fulfillment'
    and (p_order).fulfillment_hold_expires_at<=now()
    and case (p_order).pos_financial_review->>'state'
      when 'cloud_closed_before_binding' then
        (p_order).pos_financial_review->>'financialKey' is null
        and (p_order).pos_financial_review->>'requestHash' is null
        and (p_order).pos_financial_review->>'requestDigest' is null
        and (p_order).pos_financial_review->>'operationType' is null
        and (p_order).pos_financial_review #>> '{terminalResolution,saleId}' is null
      when 'cloud_closed_without_dispatch' then
        (p_order).pos_financial_review #>> '{terminalResolution,financialKey}'=
          (p_order).pos_financial_review->>'financialKey'
        and (p_order).pos_financial_review #>> '{terminalResolution,requestHash}'=
          (p_order).pos_financial_review->>'requestHash'
        and (p_order).pos_financial_review #>> '{terminalResolution,requestDigest}'=
          (p_order).pos_financial_review->>'requestDigest'
        and (p_order).pos_financial_review #>> '{terminalResolution,operationType}'=
          (p_order).pos_financial_review->>'operationType'
        and (p_order).pos_financial_review->>'operationType' in ('sale.cashier_inventory','sale.credit')
        and (p_order).pos_financial_review #>> '{terminalResolution,saleId}'=
          (p_order).pos_conversion_sale_id
      else false
    end
    and exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=(p_order).license_id and r.order_id=(p_order).id)
    and not exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=(p_order).license_id and r.order_id=(p_order).id
        and (r.status is distinct from 'reserved' or r.reservation_phase is distinct from 'fulfillment'))
    and not exists(select 1 from public.pos_sales s
      where s.license_id=(p_order).license_id
        and (s.ecommerce_order_id=(p_order).id or s.id=(p_order).pos_conversion_sale_id
          or s.local_sale_id=(p_order).pos_conversion_sale_id))
    and not exists(select 1 from public.pos_financial_operations f
      where f.license_id=(p_order).license_id
        and (f.idempotency_key in ((p_order).pos_conversion_key,
              (p_order).pos_financial_review->>'financialKey')
          or f.canonical_request #>> '{sale,id}'=(p_order).pos_conversion_sale_id))
    and not exists(select 1 from public.pos_idempotency_keys k
      where k.license_id=(p_order).license_id
        and k.idempotency_key in ((p_order).pos_conversion_key,
              (p_order).pos_financial_review->>'financialKey')),
    false);
$function$;
alter function private.pos_ecom_closed_no_dispatch_expiry_valid_v1(public.ecommerce_orders)
  owner to postgres;
alter function private.pos_ecom_closed_no_dispatch_expiry_valid_v1(public.ecommerce_orders)
  security definer;
alter function private.pos_ecom_closed_no_dispatch_expiry_valid_v1(public.ecommerce_orders)
  set search_path = '';
revoke all on function private.pos_ecom_closed_no_dispatch_expiry_valid_v1(public.ecommerce_orders)
  from public,anon,authenticated,service_role;

-- Skip orders already blocked by durable conversion/financial evidence before
-- and after taking the order lock, except a terminal Cloud no-dispatch proof
-- may release its expired hold. Financially uncertain holds remain reserved;
-- unrelated expired reservations continue in this invocation. Unexpected
-- errors still abort visibly.
do $protected_expiration_patch$
declare
  v_oid regprocedure := 'private.ecommerce_expire_abandoned_stock_reservations()'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_query_anchor constant text := $anchor$    select * from public.ecommerce_orders
     where stock_reservation_status = 'reserved'
       and status not in ('rejected', 'cancelled', 'converted_to_sale', 'completed')
       and case coalesce(stock_reservation_phase, 'checkout')
         when 'fulfillment' then fulfillment_hold_expires_at <= now()
         else stock_reservation_expires_at <= now()
       end
     order by coalesce(fulfillment_hold_expires_at, stock_reservation_expires_at), id
     for update skip locked$anchor$;
  v_query_patch constant text := $patch$    select o.* from public.ecommerce_orders o
     where o.stock_reservation_status = 'reserved'
       and o.status not in ('rejected', 'cancelled', 'converted_to_sale', 'completed')
       and (not private.pos_ecom_order_blocks_reservation_v1(o)
         or private.pos_ecom_closed_no_dispatch_expiry_valid_v1(o))
       and case coalesce(o.stock_reservation_phase, 'checkout')
         when 'fulfillment' then o.fulfillment_hold_expires_at <= now()
         else o.stock_reservation_expires_at <= now()
       end
     order by coalesce(o.fulfillment_hold_expires_at, o.stock_reservation_expires_at), o.id
     for update skip locked$patch$;
  v_loop_anchor constant text := $anchor$    v_phase := coalesce(v_order.stock_reservation_phase, 'checkout');$anchor$;
  v_loop_patch constant text := $patch$    if private.pos_ecom_order_blocks_reservation_v1(v_order)
       and not private.pos_ecom_closed_no_dispatch_expiry_valid_v1(v_order) then
      continue;
    end if;
    v_phase := coalesce(v_order.stock_reservation_phase, 'checkout');$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_query_anchor))<>2 then
    raise exception 'POS_ECOM_EXPIRY_QUERY_DEFINITION_DRIFT';
  end if;
  v_definition := pg_catalog.replace(v_definition,v_query_anchor,v_query_patch);
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_loop_anchor))<>2 then
    raise exception 'POS_ECOM_EXPIRY_LOOP_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_loop_anchor,v_loop_patch);
end;
$protected_expiration_patch$;
alter function private.ecommerce_expire_abandoned_stock_reservations() owner to postgres;
alter function private.ecommerce_expire_abandoned_stock_reservations() security definer;
alter function private.ecommerce_expire_abandoned_stock_reservations() set search_path = '';
revoke all on function private.ecommerce_expire_abandoned_stock_reservations()
  from public,anon,authenticated;

-- The BEFORE reservation trigger admits only the exact old-reserved,
-- fulfillment-phase, overdue hold whose sale proof and reconciliation audit
-- pass the helper above. Both the initial conversion and its nested consumed
-- reservation projection use the same narrow proof.
do $late_reserved_fulfillment_trigger_patch$
declare
  v_oid regprocedure := 'private.ecommerce_require_fulfillment_reservation_trigger()'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  if v_requires_reservation
     and (old.stock_reservation_status <> 'reserved'
       or coalesce(old.stock_reservation_phase, 'checkout') <> 'fulfillment'
       or old.fulfillment_hold_expires_at is null
       or old.fulfillment_hold_expires_at <= now()) then
    if old.pos_financial_review_generation is null$anchor$;
  v_patch constant text := $patch$  if v_requires_reservation
     and (old.stock_reservation_status <> 'reserved'
       or coalesce(old.stock_reservation_phase, 'checkout') <> 'fulfillment'
       or old.fulfillment_hold_expires_at is null
       or old.fulfillment_hold_expires_at <= now()) then
    if private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(old,new) then
      return new;
    end if;
    if old.pos_financial_review_generation is null$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_LATE_RESERVED_FULFILLMENT_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$late_reserved_fulfillment_trigger_patch$;
alter function private.ecommerce_require_fulfillment_reservation_trigger() owner to postgres;
alter function private.ecommerce_require_fulfillment_reservation_trigger() security definer;
alter function private.ecommerce_require_fulfillment_reservation_trigger() set search_path = '';
revoke all on function private.ecommerce_require_fulfillment_reservation_trigger()
  from public,anon,authenticated,service_role;

-- Permit only the trigger-generated nested status projection after the exact
-- audited reconciliation consumed every reserved fulfillment row. The public
-- reconciliation RPC remains the only writer for the initial conversion.
do $late_reserved_legacy_guard_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_legacy_reconciliation_guard_v1()'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$  if row(new.status,new.fulfillment_status,new.fulfillment_version,new.fulfillment_updated_at,$anchor$;
  v_patch constant text := $patch$  if private.pos_ecom_reserved_expired_reconciliation_projection_valid_v1(old,new) then
    return new;
  end if;
  if row(new.status,new.fulfillment_status,new.fulfillment_version,new.fulfillment_updated_at,$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_LATE_RESERVED_LEGACY_GUARD_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$late_reserved_legacy_guard_patch$;
alter function private.pos_ecom_legacy_reconciliation_guard_v1() owner to postgres;
alter function private.pos_ecom_legacy_reconciliation_guard_v1() security definer;
alter function private.pos_ecom_legacy_reconciliation_guard_v1() set search_path = '';
revoke all on function private.pos_ecom_legacy_reconciliation_guard_v1()
  from public,anon,authenticated,service_role;
