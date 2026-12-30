begin;

-- Additive Cloud preparation recovery contract. Legacy v1 RPCs stay available
-- for older clients; the new client uses the owner-scoped read and a CAS mode
-- on preparation so an old terminal generation cannot become a successor.

create function public.ecommerce_get_pos_cloud_preparation_v2(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth jsonb; v_context jsonb; v_order public.ecommerce_orders%rowtype;
  v_license uuid; v_device uuid; v_actor text; v_state text;
  v_same_attempt boolean:=false; v_initial boolean:=false; v_successor boolean:=false;
begin
  v_auth:=private.ecommerce_pos_draft_authorize_v1(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    'ecommerce_get_pos_cloud_preparation_v2');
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
  perform private.assert_pos_permission(v_context,'pos');
  select * into v_order from public.ecommerce_orders o
    where o.license_id=v_license and o.id=p_order_id;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  if v_order.pos_financial_review_generation is not null
     and (v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
       or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_actor
       or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_device::text) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;

  v_state:=coalesce(v_order.pos_financial_review->>'state','none');
  v_same_attempt:=v_state='cloud_preparing'
    and v_order.pos_claim_token is not null
    and v_order.pos_claim_expires_at>now()
    and v_order.pos_claim_actor_ref=v_device::text
    and v_order.pos_conversion_actor_ref=v_order.pos_claim_actor_ref
    and v_order.status='accepted' and v_order.fulfillment_status='preparing'
    and v_order.pos_draft_status='prepared'
    and v_order.pos_conversion_status='reserved'
    and v_order.stock_reservation_status='reserved' and v_order.stock_reservation_phase='fulfillment'
    and v_order.fulfillment_hold_expires_at>now()
    and v_order.pos_conversion_sale_id=v_order.pos_draft_id
    and v_order.pos_conversion_key='ecommerce:'||p_order_id::text
    and v_order.pos_financial_review->>'originalConversionAttemptId'=v_order.pos_conversion_attempt_id
    and v_order.pos_financial_review->>'originalConversionSaleId'=v_order.pos_conversion_sale_id
    and v_order.pos_financial_review->>'originalConversionKey'=v_order.pos_conversion_key
    and v_order.converted_sale_id is null
    and exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=v_license and r.order_id=v_order.id and r.status='reserved')
    and not exists(select 1 from public.ecommerce_order_inventory_reservations r
      where r.license_id=v_license and r.order_id=v_order.id and r.status is distinct from 'reserved')
    and exists(select 1 from private.pos_ecom_cloud_authority_enrollment_v1 e where e.license_id=v_license);

  v_initial:=v_order.pos_financial_review_generation is null
    and v_order.pos_financial_review is null and v_order.pos_cloud_pristine
    and v_order.status='accepted' and v_order.fulfillment_status='accepted'
    and v_order.pos_draft_status='none'
    and v_order.stock_reservation_status='reserved' and v_order.stock_reservation_phase='fulfillment'
    and v_order.fulfillment_hold_expires_at is not null and v_order.fulfillment_hold_expires_at>now()
    and not exists(select 1 from public.pos_financial_operations f where f.license_id=v_license
      and f.canonical_request #>> '{sale,id}'='ecom-'||p_order_id::text)
    and not exists(select 1 from public.pos_idempotency_keys k where k.license_id=v_license
      and k.idempotency_key='ecommerce:'||p_order_id::text)
    and not exists(select 1 from public.pos_sales s where s.license_id=v_license
      and (s.id='ecom-'||p_order_id::text or s.local_sale_id='ecom-'||p_order_id::text or s.ecommerce_order_id=p_order_id));

  v_successor:=v_state in ('cloud_closed_before_binding','cloud_closed_without_dispatch')
    and private.pos_ecom_cloud_successor_eligible_v1(v_order);

  if v_same_attempt then
    return jsonb_build_object('success',true,'contractVersion',3,'decision','recover_same_attempt',
      'orderId',v_order.id,'state',v_state,'generation',v_order.pos_financial_review_generation,
      'attemptId',v_order.pos_conversion_attempt_id,'claimToken',v_order.pos_claim_token,
      'actorKey',v_actor,'deviceRef',v_device,'draftId',v_order.pos_draft_id,
      'orderStatus',v_order.status,'draftStatus',v_order.pos_draft_status,
      'conversionStatus',v_order.pos_conversion_status,'reservedSaleId',v_order.pos_conversion_sale_id,
      'conversionKey',v_order.pos_conversion_key,'preparationEligible',true,
      'predecessorGeneration',v_order.pos_financial_review->>'successorOfGeneration',
      'predecessorAttemptId',v_order.pos_financial_review->>'predecessorAttemptId',
      'predecessorFinancialKey',v_order.pos_financial_review->>'predecessorFinancialKey',
      'predecessorRequestHash',v_order.pos_financial_review->>'predecessorRequestHash',
      'predecessorRequestDigest',v_order.pos_financial_review->>'predecessorRequestDigest',
      'predecessorTerminalResolution',v_order.pos_financial_review->'predecessorTerminalResolution');
  end if;
  if v_initial then
    return jsonb_build_object('success',true,'contractVersion',3,'decision','initial',
      'orderId',v_order.id,'state','none','initialEligible',true);
  end if;
  if v_successor then
    return jsonb_build_object('success',true,'contractVersion',3,'decision','successor',
      'orderId',v_order.id,'state',v_state,'generation',v_order.pos_financial_review_generation,
      'attemptId',v_order.pos_conversion_attempt_id,'actorKey',v_actor,'deviceRef',v_device,
      'orderStatus',v_order.status,'draftStatus',v_order.pos_draft_status,'draftId',v_order.pos_draft_id,
      'conversionStatus',v_order.pos_conversion_status,'reservedSaleId',v_order.pos_conversion_sale_id,
      'conversionKey',v_order.pos_conversion_key,'convertedSaleId',v_order.converted_sale_id,
      'terminalResolution',v_order.pos_financial_review->'terminalResolution','successorEligible',true);
  end if;
  return jsonb_build_object('success',true,'contractVersion',3,'decision','blocked',
    'orderId',v_order.id,'state',v_state,'initialEligible',false,'successorEligible',false);
end;
$function$;
revoke all on function public.ecommerce_get_pos_cloud_preparation_v2(text,text,text,text,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_get_pos_cloud_preparation_v2(text,text,text,text,uuid)
  to anon,authenticated,service_role;

create function public.ecommerce_prepare_pos_cloud_authority_v2(
  p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text,
  p_order_id uuid,p_mode text,p_expected_generation uuid
) returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_auth jsonb; v_context jsonb; v_observed public.ecommerce_orders%rowtype;
  v_order public.ecommerce_orders%rowtype; v_license uuid; v_device uuid; v_actor text;
  v_state text; v_locked_previous_key text; v_station text; v_cash_session_id text;
begin
  if p_mode not in ('initial','successor')
     or (p_mode='initial' and p_expected_generation is not null)
     or (p_mode='successor' and p_expected_generation is null) then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  end if;
  v_auth:=private.ecommerce_pos_draft_authorize_v1(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    'ecommerce_prepare_pos_cloud_authority_v2');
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
  perform private.assert_pos_permission(v_context,'pos');
  v_station:=private.resolve_financial_cash_station_v1(v_license,v_device);
  select c.id into v_cash_session_id from public.pos_cash_sessions c
    where c.license_id=v_license and c.status='open' and c.deleted_at is null
      and c.cash_station_id=v_station and c.actor_key=v_actor
    order by c.opened_at desc,c.id desc limit 1 for update;
  if v_cash_session_id is null then
    return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CASH_REQUIRED');
  end if;

  -- Preserve the v1 financial-key-before-order lock order. The order row lock
  -- below makes the expected generation/state check atomic with the delegated
  -- v1 preparation that can create the authority or its successor.
  select * into v_observed from public.ecommerce_orders o
    where o.license_id=v_license and o.id=p_order_id;
  if v_observed.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;
  v_state:=v_observed.pos_financial_review->>'state';
  if v_state in ('cloud_active','cloud_closed_without_dispatch') then
    v_locked_previous_key:=v_observed.pos_financial_review->>'financialKey';
    if nullif(v_locked_previous_key,'') is null then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
    end if;
    perform private.lock_financial_operation_v1(v_license,v_locked_previous_key);
    perform 1 from public.pos_financial_operations f
      where f.license_id=v_license and f.idempotency_key=v_locked_previous_key for update;
  end if;
  select * into v_order from public.ecommerce_orders o
    where o.license_id=v_license and o.id=p_order_id for update;
  if v_order.id is null then return private.ecommerce_orders_error_v1('ECOMMERCE_ORDER_NOT_FOUND'); end if;

  if p_mode='initial' then
    if v_order.pos_financial_review_generation is not null or v_order.pos_financial_review is not null
       or v_order.pos_cloud_pristine is not true then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
  else
    if v_order.pos_financial_review_generation is distinct from p_expected_generation
       or v_order.pos_financial_review->>'state' not in ('cloud_closed_before_binding','cloud_closed_without_dispatch')
       or v_order.pos_financial_review->>'financialMode' is distinct from 'cloud'
       or v_order.pos_financial_review->>'protectedByActorKey' is distinct from v_actor
       or v_order.pos_financial_review->>'protectedByDeviceRef' is distinct from v_device::text
       or not private.pos_ecom_cloud_successor_eligible_v1(v_order) then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    if v_order.pos_financial_review->>'state'='cloud_closed_without_dispatch'
       and (v_locked_previous_key is distinct from v_order.pos_financial_review->>'financialKey'
         or v_observed.pos_financial_review_generation is distinct from v_order.pos_financial_review_generation) then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
    end if;
  end if;

  return public.ecommerce_prepare_pos_cloud_authority_v1(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,p_order_id);
end;
$function$;
revoke all on function public.ecommerce_prepare_pos_cloud_authority_v2(text,text,text,text,uuid,text,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.ecommerce_prepare_pos_cloud_authority_v2(text,text,text,text,uuid,text,uuid)
  to anon,authenticated,service_role;

commit;
