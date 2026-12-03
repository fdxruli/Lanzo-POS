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

-- The credit-sale writer summarizes card/transfer tender as "non_cash" on the
-- aggregate ledger row. Accept that value only when the linked sale-payment
-- rows prove the exact amount and all tenders are explicitly electronic.
do $legacy_credit_cancel$
declare
  target regprocedure := 'public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text,text,text,text,text,text,text)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(target);
  anchor text := $anchor$    select l.payment_method into v_initial_method from public.pos_customer_ledger l
      where l.license_id = v_license_id and l.id = v_sale.credit_ledger_payment_id;$anchor$;
  replacement text := $replacement$    select l.payment_method into v_initial_method from public.pos_customer_ledger l
      where l.license_id = v_license_id and l.id = v_sale.credit_ledger_payment_id;
    if v_initial_method = 'non_cash' and v_refund_cash_total = 0 and v_sale.amount_paid > 0
      and (
        select count(*) > 0
          and coalesce(sum(p.amount), 0) = v_sale.amount_paid
          and coalesce(bool_and(p.amount > 0 and lower(btrim(p.method)) in ('card', 'tarjeta', 'transfer', 'transferencia')), false)
        from public.pos_sale_payments p
        where p.license_id = v_license_id and p.sale_id = v_sale_id
          and p.customer_ledger_id = v_sale.credit_ledger_payment_id
      ) then
      v_initial_method := 'card';
    end if;$replacement$;
begin
  if (select md5(prosrc) from pg_catalog.pg_proc where oid = target)
      is distinct from 'd6b6bc000a5d0972974a572f2bd120b0' then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_TENDER_DEFINITION_DRIFT: %', target;
  end if;
  if pg_catalog.cardinality(pg_catalog.string_to_array(definition, anchor)) <> 2 then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_TENDER_ANCHOR_DRIFT: %', target;
  end if;
  definition := pg_catalog.replace(definition, anchor, replacement);
  if pg_catalog.strpos(definition, 'v_initial_method := ''card'';') = 0
     or pg_catalog.strpos(definition, 'p.customer_ledger_id = v_sale.credit_ledger_payment_id') = 0 then
    raise exception 'LOY_FIX_R2_FIN01_CANCEL_TENDER_PATCH_FAILED: %', target;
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
