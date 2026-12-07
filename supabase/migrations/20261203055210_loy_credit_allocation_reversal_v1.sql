-- New effects are reached only from the authenticated FIN01 v2 dispatcher.
create function private.credit_allocation_refunded_v1(p_license uuid, p_sale text, p_payment text)
returns numeric language sql stable set search_path = '' as $fn$
  select coalesce(sum(amount), 0)
  from public.pos_customer_ledger
  where license_id = p_license and sale_id = p_sale and reference_id = p_payment
    and reference_type = 'credit_allocation_refund_v1' and type = 'CANCEL_PAYMENT'
    and deleted_at is null
$fn$;

create function private.credit_refund_sale_v1(p_context jsonb, p_sale text)
returns public.pos_sales language plpgsql set search_path = '' as $fn$
declare
  tenant uuid := (p_context->>'license_id')::uuid;
  sale public.pos_sales;
begin
  perform private.assert_cloud_sales_credit_enabled(p_context);
  perform private.assert_cloud_sales_cancellations_enabled(p_context);
  perform private.assert_pos_permission(p_context, 'pos');
  perform private.assert_pos_permission(p_context, 'refunds');
  if not exists (select 1 from public.business_profiles b where b.license_id = tenant
    and 'farmacia'::public.business_category = any(b.business_type)) then
    raise exception 'CREDIT_REFUND_SCOPE_UNSUPPORTED';
  end if;
  -- Abonos and cancellation acquire the customer lock before any later effect.
  perform c.id from public.pos_customers c join public.pos_sales s
    on s.license_id = c.license_id and s.customer_id = c.id
    where s.license_id = tenant and s.id = p_sale and c.deleted_at is null for update of c;
  if not found then raise exception 'CREDIT_REFUND_SALE_INVALID'; end if;
  select * into sale from public.pos_sales s
    where s.license_id = tenant and s.id = p_sale and s.deleted_at is null for update;
  if sale.id is null or sale.status <> 'closed' or sale.cancelled_at is not null
    or sale.source_mode is distinct from 'cloud_committed'
    or sale.credit_effect_status is distinct from 'applied'
    or coalesce(sale.sales_channel, 'local') = 'ecommerce'
    or sale.ecommerce_order_id is not null
    or coalesce(to_jsonb(sale)->>'restaurant_order_id', sale.metadata->>'restaurantOrderId',
      sale.metadata->>'splitGroupId', sale.metadata->>'restaurantSettlement',
      to_jsonb(sale)->>'table_id', sale.metadata->>'tableData') is not null
    or private.pos_sale_to_jsonb(sale)->>'credit_allocation_status' is distinct from 'reconciled' then
    raise exception 'CREDIT_REFUND_SALE_INVALID';
  end if;
  return sale;
end;
$fn$;

create function private.credit_refund_cash_session_v1(p_context jsonb, p_session text, p_amount numeric)
returns public.pos_cash_sessions language plpgsql set search_path = '' as $fn$
declare
  tenant uuid := (p_context->>'license_id')::uuid;
  station text;
  cash public.pos_cash_sessions;
begin
  perform private.assert_cloud_cash_sync_enabled(p_context);
  station := private.resolve_financial_cash_station_v1(tenant, (p_context->>'device_id')::uuid);
  select * into cash from public.pos_cash_sessions s
    where s.license_id = tenant and s.id = p_session and s.deleted_at is null for update;
  if cash.id is null or cash.status is distinct from 'open'
    or cash.actor_key is distinct from private.resolve_cash_actor_key(p_context)
    or cash.cash_station_id is distinct from station then
    raise exception 'CREDIT_REFUND_CASH_NOT_AUTHORIZED' using errcode = 'P0001', detail = 'LOY_CREDIT_REFUND_PRE_EFFECT_ROLLBACK_V1';
  end if;
  if cash.expected_cash_total is null or cash.expected_cash_total < p_amount then
    raise exception 'CREDIT_REFUND_CASH_INSUFFICIENT' using errcode = 'P0001', detail = 'LOY_CREDIT_REFUND_PRE_EFFECT_ROLLBACK_V1';
  end if;
  return cash;
end;
$fn$;

create function private.execute_credit_allocation_refund_v1(p_context jsonb, p_request jsonb, p_key text)
returns jsonb language plpgsql set search_path = '' as $fn$
declare
  tenant uuid := (p_context->>'license_id')::uuid;
  device uuid := (p_context->>'device_id')::uuid;
  staff uuid := nullif(p_context->>'staff_user_id', '')::uuid;
  reason text := nullif(btrim(p_request->>'reason'), '');
  sale public.pos_sales;
  payment public.pos_customer_ledger;
  refund public.pos_customer_ledger;
  customer public.pos_customers;
  original_cash public.pos_cash_movements;
  outgoing public.pos_cash_movements;
  cash public.pos_cash_sessions;
  amount_due numeric;
  allocation_count integer;
  balance numeric;
  session_id text := nullif(p_request->>'cash_session_id', '');
begin
  if reason is null or length(reason) > 500 then raise exception 'CREDIT_REFUND_REASON_REQUIRED'; end if;
  sale := private.credit_refund_sale_v1(p_context, p_request->>'sale_id');
  select * into payment from public.pos_customer_ledger l
    where l.license_id = tenant and l.id = p_request->>'payment_id' and l.customer_id = sale.customer_id
      and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
      and l.metadata->>'sale_allocation_version' = '1'
      and l.metadata->>'sale_allocation_status' = 'applied'
      and l.reference_type = 'customer' for update;
  if payment.id is null or payment.id = sale.credit_ledger_payment_id then
    raise exception 'CREDIT_REFUND_ALLOCATION_INVALID';
  end if;
  select count(*), sum((a->>'amount_applied')::numeric) into allocation_count, amount_due
    from jsonb_array_elements(payment.allocation_payload) a where a->>'sale_id' = sale.id;
  if allocation_count <> 1 or amount_due is null or amount_due <= 0 or amount_due > abs(payment.amount)
    or amount_due::text in ('NaN', 'Infinity', '-Infinity') or round(amount_due, 2) <> amount_due then
    raise exception 'CREDIT_REFUND_ALLOCATION_INVALID';
  end if;
  amount_due := amount_due - private.credit_allocation_refunded_v1(tenant, sale.id, payment.id);
  if amount_due <= 0 then raise exception 'CREDIT_REFUND_ALREADY_REVERSED'; end if;
  if payment.payment_method in ('efectivo', 'cash') then
    select * into original_cash from public.pos_cash_movements m where m.license_id = tenant
      and m.id = payment.cash_movement_id and m.cash_session_id = payment.cash_session_id
      and m.deleted_at is null and m.type = 'abono_cliente' and m.amount = abs(payment.amount)
      and m.reference_type = 'customer_ledger' and m.reference_id = payment.id;
    if original_cash.id is null then raise exception 'CREDIT_REFUND_ORIGINAL_CASH_UNVERIFIED'; end if;
    cash := private.credit_refund_cash_session_v1(p_context, session_id, amount_due);
  elsif payment.payment_method not in ('tarjeta', 'card', 'transferencia', 'transfer')
    or payment.payment_method is null or session_id is not null then
    raise exception 'CREDIT_REFUND_PAYMENT_METHOD_INVALID';
  end if;

  select coalesce(sum(l.amount), 0) + amount_due into balance from public.pos_customer_ledger l
    where l.license_id = tenant and l.customer_id = sale.customer_id and l.deleted_at is null;
  insert into public.pos_customer_ledger (
    id, license_id, customer_id, type, amount, balance_after, debt_cents_after, payment_method,
    note, cash_session_id, reference_type, reference_id, sale_id,
    actor_device_id, actor_staff_user_id, actor_key, actor_name, idempotency_key, metadata
  ) values (
    'ldg_' || replace(gen_random_uuid()::text, '-', ''), tenant, sale.customer_id,
    'CANCEL_PAYMENT', amount_due, balance, round(balance * 100)::integer, payment.payment_method,
    reason, cash.id, 'credit_allocation_refund_v1', payment.id, sale.id,
    device, staff, private.resolve_cash_actor_key(p_context), private.resolve_cash_actor_name(p_context), p_key,
    jsonb_build_object('reversal', true, 'original_cash_session_id', payment.cash_session_id,
      'original_cash_movement_id', payment.cash_movement_id, 'cash_station_id', cash.cash_station_id)
  ) returning * into refund;

  if cash.id is not null then
    insert into public.pos_cash_movements (
      id, license_id, cash_session_id, device_id, staff_user_id, actor_key, type, amount,
      concept, source, reference_type, reference_id, customer_ledger_id, cash_station_id,
      created_by_device_id, created_by_staff_user_id, actor_name, idempotency_key, metadata
    ) values (
      'mov_' || replace(gen_random_uuid()::text, '-', ''), tenant, cash.id, cash.device_id, cash.staff_user_id,
      cash.actor_key, 'salida', amount_due, reason, 'credit_allocation_refund',
      'customer_ledger', refund.id, refund.id, cash.cash_station_id, device, staff,
      refund.actor_name, p_key, jsonb_build_object('original_sale_id', sale.id, 'reversal_of', original_cash.id)
    ) returning * into outgoing;
    update public.pos_customer_ledger set cash_movement_id = outgoing.id
      where license_id = tenant and id = refund.id returning * into refund;
    cash := private.recalculate_pos_cash_session_totals(tenant, cash.id, true);
    perform private.record_pos_sync_event(tenant, 'cash_movement', outgoing.id, 'movement', device, staff, p_key,
      jsonb_build_object('cash_session_id', cash.id), outgoing.server_version);
    perform private.record_pos_sync_event(tenant, 'cash_session', cash.id, 'update', device, staff, p_key, '{}'::jsonb, cash.server_version);
  end if;
  customer := private.recalculate_pos_customer_debt(tenant, sale.customer_id);
  update public.pos_sales set server_version = server_version + 1, updated_at = now()
    where license_id = tenant and id = sale.id returning * into sale;
  perform private.record_pos_customer_credit_event(tenant, 'customer_ledger', refund.id, 'payment',
    device, staff, p_key, jsonb_build_object('customer_id', customer.id), refund.server_version);
  perform private.record_pos_sync_event(tenant, 'customer', customer.id, 'update', device, staff, p_key, '{}'::jsonb, customer.server_version);
  perform private.record_pos_sync_event(tenant, 'sale', sale.id, 'update', device, staff, p_key, '{}'::jsonb, sale.server_version::integer);
  return jsonb_build_object('success', true, 'sale', private.pos_sale_to_jsonb(sale), 'customer', private.pos_customer_to_jsonb(customer),
    'refund', private.pos_customer_ledger_to_jsonb(refund), 'cash_session', private.pos_cash_session_to_jsonb(cash));
end;
$fn$;

revoke all on function private.credit_allocation_refunded_v1(uuid,text,text),
  private.credit_refund_sale_v1(jsonb,text),
  private.credit_refund_cash_session_v1(jsonb,text,numeric),
  private.execute_credit_allocation_refund_v1(jsonb,jsonb,text) from public, anon, authenticated, service_role;

do $patch$
declare
  target regprocedure := 'private.canonical_financial_request_v1(text,jsonb)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if (select md5(prosrc) from pg_proc where oid = target) is distinct from 'e422bab51315f7218550e1e3fffed173' then
    raise exception 'LOY_CREDIT_REFUND_DEFINITION_DRIFT: %', target;
  end if;
  if cardinality(string_to_array(definition, $before$    when 'sale.cancel' then$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$    when 'sale.cancel' then$before$, $after$    when 'customer.allocation_refund', 'sale.credit_cancel_refunded' then
      return jsonb_build_object('sale_id', v_request->>'sale_id', 'payment_id', v_request->>'payment_id', 'cash_session_id', v_request->>'cash_session_id', 'reason', v_request->>'reason');
    when 'sale.cancel' then$after$);
  execute definition;
end;
$patch$;

do $patch$
declare
  target regprocedure := 'private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if (select md5(prosrc) from pg_proc where oid = target) is distinct from 'fec035502a6caf20b4254d6028d1501d' then
    raise exception 'LOY_CREDIT_REFUND_DEFINITION_DRIFT: %', target;
  end if;
  if cardinality(string_to_array(definition, $before$  if p_operation_type in ('cash.open', 'sale.layaway_complete') then$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$  if p_operation_type in ('cash.open', 'sale.layaway_complete') then$before$, $after$  if p_operation_type in ('cash.open', 'sale.layaway_complete', 'customer.allocation_refund', 'sale.credit_cancel_refunded') then$after$);
  if cardinality(string_to_array(definition, $before$    when 'sale.cancel' then$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$    when 'sale.cancel' then$before$, $after$    when 'customer.allocation_refund' then
      v_response := private.execute_credit_allocation_refund_v1(v_context, v_canonical, v_internal_idempotency_key);
    when 'sale.credit_cancel_refunded' then
      v_response := public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_canonical->>'sale_id', v_canonical->>'reason', v_internal_idempotency_key
      );
    when 'sale.cancel' then$after$);
  execute definition;
end;
$patch$;

do $patch$
declare
  target regprocedure := 'private.pos_sale_to_jsonb(public.pos_sales)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if (select md5(prosrc) from pg_proc where oid = target) is distinct from 'b6cc13539ed21324e1745467f864e082' then
    raise exception 'LOY_CREDIT_REFUND_DEFINITION_DRIFT: %', target;
  end if;
  if cardinality(string_to_array(definition, $before$and a->>'sale_id' = p_sale.id
        ), 0)$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$and a->>'sale_id' = p_sale.id
        ), 0)$before$, $after$and a->>'sale_id' = p_sale.id
        ), 0) - coalesce((select sum(r.amount) from public.pos_customer_ledger r where r.license_id = p_sale.license_id and r.sale_id = p_sale.id and r.reference_type = 'credit_allocation_refund_v1' and r.type = 'CANCEL_PAYMENT' and r.deleted_at is null),0)$after$);
  if cardinality(string_to_array(definition, $before$and a->>'sale_id' = p_sale.id
          ), 0)$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$and a->>'sale_id' = p_sale.id
          ), 0)$before$, $after$and a->>'sale_id' = p_sale.id
          ), 0) + coalesce((select sum(r.amount) from public.pos_customer_ledger r where r.license_id = p_sale.license_id and r.sale_id = p_sale.id and r.reference_type = 'credit_allocation_refund_v1' and r.type = 'CANCEL_PAYMENT' and r.deleted_at is null),0)$after$);
  execute definition;
end;
$patch$;

do $patch$
declare
  target regprocedure := 'public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text,text,text,text,text,text,text)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if (select md5(prosrc) from pg_proc where oid = target) is distinct from '269260d0247b8a6a7cdc7df4754034a2' then
    raise exception 'LOY_CREDIT_REFUND_DEFINITION_DRIFT: %', target;
  end if;
  if cardinality(string_to_array(definition, $before$  v_cash_session public.pos_cash_sessions;$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$  v_cash_session public.pos_cash_sessions;$before$, $after$  v_cash_session public.pos_cash_sessions;
  v_refund_operation public.pos_financial_operations;
  v_refund_preview jsonb;
  v_refund_session_id text;
  v_refund_cash_total numeric;
  v_initial_method text;
  v_versioned_credit_cancel boolean := false;$after$);
  if cardinality(string_to_array(definition, $before$  select * into v_idem
$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$  select * into v_idem
$before$, $after$  select * into v_refund_operation from public.pos_financial_operations o
    where o.license_id = v_license_id and o.legacy_idempotency_key = v_idempotency_key
      and o.operation_type = 'sale.credit_cancel_refunded' and o.status = 'processing'
      and o.verified_actor_key = v_actor_key and o.verified_device_id = v_device_id
      and o.canonical_request->>'sale_id' = v_sale_id
      and o.canonical_request->>'reason' = p_reason;
  v_versioned_credit_cancel := v_refund_operation.id is not null;
  if v_versioned_credit_cancel then
    v_sale := private.credit_refund_sale_v1(v_context, v_sale_id);
    v_refund_preview := public.pos_preview_cloud_sale_cancellation(
      p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token, v_sale_id, p_reason
    );
    if coalesce(v_refund_preview->>'success','false') <> 'true' or exists (
      select 1 from jsonb_array_elements(coalesce(v_refund_preview->'block_reasons','[]'::jsonb)) b
        where b->>'code' is distinct from 'SALE_HAS_SUBSEQUENT_CUSTOMER_PAYMENTS'
    ) then raise exception 'CREDIT_CANCEL_PREVIEW_BLOCKED'; end if;
    if not exists (select 1 from public.pos_customer_ledger r where r.license_id = v_license_id
      and r.sale_id = v_sale_id and r.reference_type = 'credit_allocation_refund_v1'
      and r.type = 'CANCEL_PAYMENT' and r.deleted_at is null) then
      raise exception 'CREDIT_CANCEL_REVERSED_ALLOCATION_REQUIRED';
    end if;
    if exists (
      select 1 from public.pos_customer_ledger l
      where l.license_id = v_license_id and l.customer_id = v_sale.customer_id
        and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
        and l.id is distinct from v_sale.credit_ledger_payment_id
        and (
          exists (select 1 from jsonb_array_elements(l.allocation_payload) a
            where a->>'sale_id' = v_sale_id and (a->>'amount_applied')::numeric >
              private.credit_allocation_refunded_v1(v_license_id, v_sale_id, l.id))
          or (l.created_at > v_sale.sold_at and (
            l.metadata->>'sale_allocation_status' is distinct from 'applied'
            or l.metadata->>'sale_allocation_version' is distinct from '1'
          ))
        )
    ) then raise exception 'SALE_HAS_SUBSEQUENT_CUSTOMER_PAYMENTS'; end if;
    select coalesce(sum(abs(m.amount)),0) into v_refund_cash_total from public.pos_cash_movements m
      where m.license_id = v_license_id and m.sale_id = v_sale_id and m.deleted_at is null
        and m.type in ('venta', 'venta_efectivo', 'abono_cliente')
        and m.source not in ('sale_cancellation', 'sale_credit_cancellation');
    select l.payment_method into v_initial_method from public.pos_customer_ledger l
      where l.license_id = v_license_id and l.id = v_sale.credit_ledger_payment_id;
    if (v_initial_method in ('cash', 'efectivo') and v_refund_cash_total <> v_sale.amount_paid)
      or (v_refund_cash_total > 0 and coalesce(v_initial_method, '') not in ('cash', 'efectivo'))
      or (v_sale.amount_paid > 0 and coalesce(v_initial_method, '') not in ('cash','efectivo','card','tarjeta','transfer','transferencia')) then
      raise exception 'CREDIT_REFUND_ORIGINAL_CASH_UNVERIFIED';
    end if;
    v_refund_session_id := v_refund_operation.verified_cash_session_id;
    if v_refund_cash_total > 0 then
      v_cash_session := private.credit_refund_cash_session_v1(v_context, v_refund_session_id, v_refund_cash_total);
    elsif v_refund_session_id is not null then
      raise exception 'CREDIT_REFUND_PAYMENT_METHOD_INVALID';
    end if;
  end if;

  select * into v_idem
$after$);
  if cardinality(string_to_array(definition, $before$  if v_sale.status = 'cancelled'$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$  if v_sale.status = 'cancelled'$before$, $after$  if not v_versioned_credit_cancel and exists (
    select 1 from public.pos_customer_ledger r where r.license_id = v_license_id
      and r.sale_id = v_sale_id and r.reference_type = 'credit_allocation_refund_v1'
      and r.type = 'CANCEL_PAYMENT' and r.deleted_at is null
  ) then raise exception 'CREDIT_CANCEL_VERSION_REQUIRED'; end if;

  if v_sale.status = 'cancelled'$after$);
  if cardinality(string_to_array(definition, $before$        v_payment.cash_session_id,$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$        v_payment.cash_session_id,$before$, $after$        case when v_versioned_credit_cancel then v_refund_session_id else v_payment.cash_session_id end,$after$);
  if cardinality(string_to_array(definition, $before$        and s.id = v_cash_original.cash_session_id$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$        and s.id = v_cash_original.cash_session_id$before$, $after$        and s.id = case when v_versioned_credit_cancel then v_refund_session_id else v_cash_original.cash_session_id end$after$);
  if cardinality(string_to_array(definition, $before$        case when v_cash_original.type = 'abono_cliente' then 'cancelacion_abono_inicial' else 'cancelacion_venta' end,$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$        case when v_cash_original.type = 'abono_cliente' then 'cancelacion_abono_inicial' else 'cancelacion_venta' end,$before$, $after$        case when v_versioned_credit_cancel then 'salida' when v_cash_original.type = 'abono_cliente' then 'cancelacion_abono_inicial' else 'cancelacion_venta' end,$after$);
  if cardinality(string_to_array(definition, $before$          'reversal_of', v_cash_original.id,$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$          'reversal_of', v_cash_original.id,$before$, $after$          'reversal_of', v_cash_original.id,
          'original_cash_session_id', v_cash_original.cash_session_id,$after$);
  if cardinality(string_to_array(definition, $before$      if v_cash_original.type = 'abono_cliente' then$before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition, $before$      if v_cash_original.type = 'abono_cliente' then$before$, $after$      if v_versioned_credit_cancel then
        v_cash_session := private.recalculate_pos_cash_session_totals(v_license_id, v_cash_session.id, true);
      elsif v_cash_original.type = 'abono_cliente' then$after$);
  if cardinality(string_to_array(definition, $before$coalesce(v_payment.metadata, '{}'::jsonb) || jsonb_build_object($before$)) <> 2
    or cardinality(string_to_array(definition, $before$coalesce(v_charge.metadata, '{}'::jsonb) || jsonb_build_object($before$)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_ANCHOR_DRIFT: %', target;
  end if;
  definition := replace(definition,
    $before$coalesce(v_payment.metadata, '{}'::jsonb) || jsonb_build_object($before$,
    $after$coalesce(v_payment.metadata, '{}'::jsonb)
      || case when v_versioned_credit_cancel then '{"credit_cancel_refund_version":1}'::jsonb else '{}'::jsonb end
      || jsonb_build_object($after$);
  definition := replace(definition,
    $before$coalesce(v_charge.metadata, '{}'::jsonb) || jsonb_build_object($before$,
    $after$coalesce(v_charge.metadata, '{}'::jsonb)
      || case when v_versioned_credit_cancel then '{"credit_cancel_refund_version":1}'::jsonb else '{}'::jsonb end
      || jsonb_build_object($after$);
  execute definition;
end;
$patch$;

-- Capability discovery and authorization are coupled to a read of the sale.
create function public.pos_preview_credit_allocation_refund_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text,
  p_staff_session_token text, p_sale_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare
  context jsonb;
  sale public.pos_sales;
  tenant uuid;
  station text;
  cash public.pos_cash_sessions;
  allocations jsonb;
  receipts jsonb;
  refunded numeric;
  initial_payment public.pos_customer_ledger;
begin
  context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  sale := private.credit_refund_sale_v1(context, p_sale_id);
  tenant := sale.license_id;
  station := private.resolve_financial_cash_station_v1(tenant, (context->>'device_id')::uuid);
  select * into cash from public.pos_cash_sessions s where s.license_id = tenant
    and s.cash_station_id = station and s.actor_key = private.resolve_cash_actor_key(context)
    and s.status = 'open' and s.deleted_at is null;
  select coalesce(jsonb_agg(row order by row->>'payment_id'), '[]'::jsonb) into allocations
  from (
    select jsonb_build_object('payment_id', l.id, 'payment_method', l.payment_method, 'credited', (a->>'amount_applied')::numeric,
      'refundable', (a->>'amount_applied')::numeric - private.credit_allocation_refunded_v1(tenant, sale.id, l.id),
      'original_cash_session_id', l.cash_session_id) as row
    from public.pos_customer_ledger l cross join lateral jsonb_array_elements(l.allocation_payload) a
    where l.license_id = tenant and l.customer_id = sale.customer_id and l.deleted_at is null
      and l.type = 'PAYMENT' and l.reference_type = 'customer' and l.amount < 0
      and l.metadata->>'sale_allocation_version' = '1' and l.metadata->>'sale_allocation_status' = 'applied'
      and a->>'sale_id' = sale.id
  ) rows;
  select coalesce(sum(r.amount),0),
    coalesce(jsonb_agg(jsonb_build_object('id',r.id,'payment_id',r.reference_id,'amount',r.amount)
      order by r.created_at, r.id), '[]'::jsonb)
    into refunded, receipts from public.pos_customer_ledger r
    where r.license_id = tenant and r.sale_id = sale.id and r.reference_type = 'credit_allocation_refund_v1'
      and r.type = 'CANCEL_PAYMENT' and r.deleted_at is null;
  select * into initial_payment from public.pos_customer_ledger l where l.license_id = tenant and l.id = sale.credit_ledger_payment_id;
  return jsonb_build_object('version', 1, 'allocations', allocations, 'refunded', refunded, 'receipts', receipts,
    'initial_payment', sale.amount_paid, 'initial_method', initial_payment.payment_method,
    'cash_session_id', cash.id, 'cash_available', cash.expected_cash_total, 'cash_station_id', cash.cash_station_id,
    'current_balance_due', private.pos_sale_to_jsonb(sale)->'current_balance_due');
end;
$fn$;

revoke all on function public.pos_preview_credit_allocation_refund_v1(text,text,text,text,text) from public;
grant execute on function public.pos_preview_credit_allocation_refund_v1(text,text,text,text,text) to anon, authenticated;

-- Keep allocation returns out of commercial charges, and deduct them from receipts.
do $patch$
declare
  target regprocedure := 'public.pos_get_customer_credit_summary_unlimited(text,text,text,text,text)'::regprocedure;
  definition text := pg_get_functiondef(target);
  old_totals text := $before$select coalesce(sum(case when amount < 0 then abs(amount) else 0 end), 0),
         coalesce(sum(case when amount > 0 then amount else 0 end), 0)$before$;
  new_totals text := $after$select coalesce(sum(case
           when type = 'CANCEL_CHARGE' and metadata->>'credit_cancel_refund_version' = '1' then 0
           when type = 'CANCEL_PAYMENT' and (reference_type = 'credit_allocation_refund_v1'
             or metadata->>'credit_cancel_refund_version' = '1') then -amount
           when amount < 0 then abs(amount) else 0 end), 0),
         coalesce(sum(case
           when type = 'CANCEL_CHARGE' and metadata->>'credit_cancel_refund_version' = '1' then amount
           when type = 'CANCEL_PAYMENT' and (reference_type = 'credit_allocation_refund_v1'
             or metadata->>'credit_cancel_refund_version' = '1') then 0
           when amount > 0 then amount else 0 end), 0)$after$;
begin
  if (select md5(prosrc) from pg_proc where oid = target) is distinct from 'a0cecd39275c5bb3ef993bfae5c6c6f5'
    or cardinality(string_to_array(definition, old_totals)) <> 2 then
    raise exception 'LOY_CREDIT_REFUND_DEFINITION_DRIFT: %', target;
  end if;
  execute replace(definition, old_totals, new_totals);
end;
$patch$;
