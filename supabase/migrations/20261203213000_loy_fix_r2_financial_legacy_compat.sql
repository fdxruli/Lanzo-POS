begin;

-- Preserve the existing FIN01 admission contract for the historical v1
-- dispatcher. New credit-refund writes are accepted only while discovery
-- would return protocol 1 / QA_PILOT_NOT_ENABLED. The shared advisory lock
-- serializes this check with pilot activation for the whole transaction.
create function private.assert_legacy_credit_refund_admission_v1(p_license_id uuid)
returns void
language plpgsql
set search_path = ''
as $function$
declare
  v_policy private.pos_fin01_qa_pilots_v2;
begin
  if p_license_id is null then
    raise exception 'FINANCIAL_TENANT_REQUIRED' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('fin01_qa_protocol:' || p_license_id::text, 0)
  );
  select * into v_policy
    from private.pos_fin01_qa_pilots_v2
   where license_id = p_license_id
   for share;

  if coalesce(v_policy.protocol, 1) <> 1 or v_policy.activated_at is not null then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED'
      using errcode = 'P0001', detail = 'FIN01_V2_PILOT_ACTIVE';
  end if;
end;
$function$;

alter function private.assert_legacy_credit_refund_admission_v1(uuid) owner to postgres;
revoke all on function private.assert_legacy_credit_refund_admission_v1(uuid)
  from public, anon, authenticated, service_role;

-- A cash allocation can be split across sales. Cancellation's legacy cash
-- guard must remove the original movement from this sale's cash exposure only
-- after that sale's allocation has an authoritatively linked cash reversal.
create function private.credit_refund_reversed_allocation_cash_v1(p_license_id uuid, p_sale_id text)
returns numeric
language sql
stable
set search_path = ''
as $function$
  with verified_reversals as (
    select original_cash.id as original_cash_id, abs(original_cash.amount) as original_cash_amount
    from public.pos_customer_ledger payment
    cross join lateral (
      select count(*)::integer as allocation_count,
        sum((allocation.value->>'amount_applied')::numeric) as allocation_amount
      from pg_catalog.jsonb_array_elements(payment.allocation_payload) allocation(value)
      where allocation.value->>'sale_id' = p_sale_id
    ) allocation
    join public.pos_cash_movements original_cash
      on original_cash.license_id = payment.license_id
      and original_cash.id = payment.cash_movement_id
      and original_cash.cash_session_id = payment.cash_session_id
      and original_cash.sale_id = p_sale_id
      and original_cash.deleted_at is null
      and original_cash.type = 'abono_cliente'
      and original_cash.source not in ('sale_cancellation', 'sale_credit_cancellation')
      and original_cash.amount = abs(payment.amount)
      and original_cash.reference_type = 'customer_ledger'
      and original_cash.reference_id = payment.id
      and original_cash.customer_ledger_id = payment.id
    join public.pos_customer_ledger refund
      on refund.license_id = payment.license_id
      and refund.customer_id = payment.customer_id
      and refund.sale_id = p_sale_id
      and refund.reference_type = 'credit_allocation_refund_v1'
      and refund.reference_id = payment.id
      and refund.type = 'CANCEL_PAYMENT'
      and refund.deleted_at is null
    join public.pos_cash_movements refund_cash
      on refund_cash.license_id = refund.license_id
      and refund_cash.id = refund.cash_movement_id
      and refund_cash.cash_session_id = refund.cash_session_id
      and refund_cash.deleted_at is null
      and refund_cash.type = 'salida'
      and refund_cash.source = 'credit_allocation_refund'
      and refund_cash.amount = refund.amount
      and refund_cash.reference_type = 'customer_ledger'
      and refund_cash.reference_id = refund.id
      and refund_cash.customer_ledger_id = refund.id
      and refund_cash.idempotency_key = refund.idempotency_key
      and refund_cash.metadata->>'original_sale_id' = p_sale_id
      and refund_cash.metadata->>'reversal_of' = original_cash.id
    where payment.license_id = p_license_id
      and payment.type = 'PAYMENT'
      and payment.reference_type = 'customer'
      and payment.amount < 0
      and payment.payment_method in ('cash', 'efectivo')
      and payment.metadata->>'sale_allocation_version' = '1'
      and payment.metadata->>'sale_allocation_status' = 'applied'
      and allocation.allocation_count = 1
    group by payment.id, original_cash.id, abs(original_cash.amount), allocation.allocation_amount
    having sum(refund.amount) = allocation.allocation_amount
  )
  select coalesce(sum(original_cash_amount), 0)
  from (select distinct original_cash_id, original_cash_amount from verified_reversals) reversed;
$function$;

alter function private.credit_refund_reversed_allocation_cash_v1(uuid, text) owner to postgres;
revoke all on function private.credit_refund_reversed_allocation_cash_v1(uuid, text)
  from public, anon, authenticated, service_role;

-- Versioned credit cancellation uses the existing writer and cash ledger. Its
-- original cash probe also sees later customer allocations; subtract only
-- original movements whose full sale allocation has a verified reversal.
do $legacy_credit_cancel$
declare
  target regprocedure := 'public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text,text,text,text,text,text,text)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(target);
  anchor text := $anchor$  select coalesce(sum(abs(m.amount)),0) into v_refund_cash_total from public.pos_cash_movements m
      where m.license_id = v_license_id and m.sale_id = v_sale_id and m.deleted_at is null
        and m.type in ('venta', 'venta_efectivo', 'abono_cliente')
        and m.source not in ('sale_cancellation', 'sale_credit_cancellation');$anchor$;
  replacement text := $replacement$  select coalesce(sum(abs(m.amount)),0)
      - private.credit_refund_reversed_allocation_cash_v1(v_license_id, v_sale_id)
    into v_refund_cash_total from public.pos_cash_movements m
      where m.license_id = v_license_id and m.sale_id = v_sale_id and m.deleted_at is null
        and m.type in ('venta', 'venta_efectivo', 'abono_cliente')
        and m.source not in ('sale_cancellation', 'sale_credit_cancellation');$replacement$;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid = target)
      is distinct from 'd6b6bc000a5d0972974a572f2bd120b0' then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_CASH_DEFINITION_DRIFT: %', target;
  end if;
  if pg_catalog.cardinality(pg_catalog.string_to_array(definition, anchor)) <> 2 then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_CASH_ANCHOR_DRIFT: %', target;
  end if;
  definition := pg_catalog.replace(definition, anchor, replacement);
  if pg_catalog.strpos(definition, 'credit_refund_reversed_allocation_cash_v1(v_license_id, v_sale_id)') = 0 then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_CASH_PATCH_FAILED: %', target;
  end if;
  execute definition;
end;
$legacy_credit_cancel$;

-- The v2 pilot core already contains these same two credit-refund writers.
-- Extend only the historical dispatcher, retaining its original reservation,
-- locks, canonical request, hash verification, receipt, and projection records.
do $legacy_dispatcher$
declare
  target regprocedure := 'public.pos_execute_financial_operation_v1(text,text,text,text,text,text,text,jsonb)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(target);
  anchor text;
  replacement text;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid = target)
      is distinct from '946f6ae11ce9f60f5b5a93129445e4a9' then
    raise exception 'LOY_FIX_R2_FIN01_V1_DEFINITION_DRIFT: %', target;
  end if;

  anchor := '  if p_operation_type in (''cash.open'', ''sale.layaway_complete'') then';
  if pg_catalog.cardinality(pg_catalog.string_to_array(definition, anchor)) <> 2 then
    raise exception 'LOY_FIX_R2_FIN01_V1_ADMISSION_ANCHOR_DRIFT: %', target;
  end if;
  replacement := E'  if p_operation_type in (''customer.allocation_refund'', ''sale.credit_cancel_refunded'') then\n'
    || '    perform private.assert_legacy_credit_refund_admission_v1(v_license_id);' || E'\n'
    || '  end if;' || E'\n\n' || anchor;
  definition := pg_catalog.replace(definition, anchor, replacement);

  replacement := '  if p_operation_type in (''cash.open'', ''sale.layaway_complete'', ''customer.allocation_refund'', ''sale.credit_cancel_refunded'') then';
  definition := pg_catalog.replace(definition, anchor, replacement);
  if pg_catalog.strpos(definition, 'private.resolve_financial_cash_station_v1(v_license_id, v_device_id)') = 0
     or pg_catalog.strpos(definition, 'assert_legacy_credit_refund_admission_v1(v_license_id)') = 0 then
    raise exception 'LOY_FIX_R2_FIN01_V1_STATION_OR_ADMISSION_PATCH_FAILED: %', target;
  end if;

  anchor := '    when ''sale.cancel'' then';
  if pg_catalog.cardinality(pg_catalog.string_to_array(definition, anchor)) <> 2 then
    raise exception 'LOY_FIX_R2_FIN01_V1_DISPATCH_ANCHOR_DRIFT: %', target;
  end if;
  replacement := $branch$    when 'customer.allocation_refund' then
      v_response := private.execute_credit_allocation_refund_v1(
        v_context, v_canonical, v_internal_idempotency_key
      );
    when 'sale.credit_cancel_refunded' then
      v_response := public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_canonical->>'sale_id', v_canonical->>'reason', v_internal_idempotency_key
      );
    when 'sale.cancel' then$branch$;
  definition := pg_catalog.replace(definition, anchor, replacement);

  if pg_catalog.strpos(definition, 'when ''customer.allocation_refund'' then') = 0
     or pg_catalog.strpos(definition, 'when ''sale.credit_cancel_refunded'' then') = 0 then
    raise exception 'LOY_FIX_R2_FIN01_V1_DISPATCH_PATCH_FAILED: %', target;
  end if;
  execute definition;
end;
$legacy_dispatcher$;

commit;
