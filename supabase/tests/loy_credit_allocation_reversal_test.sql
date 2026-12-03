begin;
insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,now());

create function pg_temp.loy_fin01(op text, k text, request jsonb) returns jsonb language plpgsql as $$
declare
  digest text;
  result jsonb;
  contract constant jsonb := '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
begin
  digest := private.financial_operation_hash(op,private.canonical_financial_request_v1(op,request),
    'admin:00000000-0000-0000-0000-0000000000aa',request->>'cash_session_id','lab-station-a');
  result := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session',k,digest,op,request,contract)->'payload';
  assert result->>'success' = 'true', result::text;
  assert (public.pos_get_financial_operation_receipt_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session',k,digest,contract) #> '{payload,result}') = result;
  return result;
end $$;

do $test$
declare
  tenant constant uuid := '00000000-0000-0000-0000-000000000001';
  device constant uuid := '00000000-0000-0000-0000-00000000000a';
  actor constant text := 'admin:00000000-0000-0000-0000-0000000000aa';
  payment_id text;
  request jsonb;
  refunded jsonb;
  cancelled jsonb;
  old_cash jsonb;
  response jsonb;
  bad_digest text;
  rejection_detail text;
  contract constant jsonb := '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
begin
  insert into business_profiles(license_id,business_name,business_type) values (tenant,'Synthetic Pharmacy',array['farmacia']::business_category[])
    on conflict do nothing;
  update business_profiles set business_type=array['farmacia']::business_category[] where license_id=tenant;
  insert into private.pos_fin01_admissions_v2 values (pg_current_xact_id(),tenant,1);
  insert into pos_customers(id,license_id,name,credit_limit) values ('refund-customer',tenant,'Synthetic refund',500);
  insert into pos_products(id,license_id,name,name_key,price,cost,stock,track_stock)
    values ('refund-product',tenant,'Synthetic product','refund product',100,20,10,true);
  delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=tenant;
  request := '{"cash_session_id":"lab-cash-a","customer_id":"refund-customer",
    "sale":{"id":"refund-sale","subtotal":100,"total":100,"payment_method":"mixed_credit","amount_paid":20,"balance_due":80,"change_amount":0,"customer_id":"refund-customer","metadata":{"cloudInventoryEffects":true}},
    "items":[{"id":"refund-line","product_id":"refund-product","product_name":"Synthetic product","quantity":1,"unit_price":100,"line_subtotal":100,"line_total":100}],
    "payments":[{"id":"refund-initial","method":"cash","amount":20,"received_amount":20,"change_amount":0}]}'::jsonb;
  perform pg_temp.loy_fin01('sale.credit','refund-test-sale',request);
  perform pg_temp.loy_fin01('sale.credit','refund-test-sister-sale',
    jsonb_set(jsonb_set(jsonb_set(request,'{sale,id}','"refund-sister"'),
      '{items,0,id}','"refund-sister-line"'),'{payments,0,id}','"refund-sister-initial"'));
  response := public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','refund-customer',50,'efectivo','lab-cash-a','Synthetic payment',
    '[{"sale_id":"refund-sale","amount_applied":30},{"sale_id":"refund-sister","amount_applied":20}]','refund-test-payment',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}')->'payload';
  assert response->>'success' = 'true', response::text;
  select id into strict payment_id from pos_customer_ledger where license_id=tenant and customer_id='refund-customer'
    and idempotency_key='refund-test-payment';
  assert (select debt = 110 from pos_customers where id='refund-customer');
  begin
    -- The explicitly selected original session is valid while still open.
    response := pg_temp.loy_fin01('customer.allocation_refund','refund-test-original-open',
      jsonb_build_object('sale_id','refund-sale','payment_id',payment_id,'cash_session_id','lab-cash-a','reason','Fixture original till'));
    assert response #>> '{refund,cash_session_id}' = 'lab-cash-a';
    raise exception 'FIXTURE_ROLLBACK_ORIGINAL_TILL';
  exception when raise_exception then
    if sqlerrm <> 'FIXTURE_ROLLBACK_ORIGINAL_TILL' then raise; end if;
  end;
  begin
    insert into private.pos_fin01_admissions_v2 values (pg_current_xact_id(),tenant,1);
    update pos_customer_ledger set metadata = '{}'::jsonb where id=payment_id;
    delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=tenant;
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-uncertain',
      jsonb_build_object('sale_id','refund-sale','payment_id',payment_id,'cash_session_id','lab-cash-a','reason','Historical fixture'));
    raise exception 'Unverified historical credit accepted';
  exception when raise_exception then
    if sqlerrm not in ('CREDIT_REFUND_SALE_INVALID','CREDIT_REFUND_ALLOCATION_INVALID') then raise; end if;
  end;
  insert into private.pos_fin01_admissions_v2 values (pg_current_xact_id(),tenant,1);
  update pos_cash_sessions set status='closed',closed_at=now() where id='lab-cash-a';
  select to_jsonb(s) into old_cash from pos_cash_sessions s where id='lab-cash-a';
  insert into pos_cash_sessions(id,license_id,device_id,actor_key,status,cash_station_id,responsible_name,device_role,opening_amount,expected_cash_total)
    values ('refund-cash',tenant,device,actor,'open','lab-station-a','Synthetic admin','admin',100,100);
  delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=tenant;
  request := jsonb_build_object('sale_id','refund-sale','payment_id',payment_id,'cash_session_id','refund-cash','reason','Fixture return');
  begin
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-closed',
      request || '{"cash_session_id":"lab-cash-a"}');
    raise exception 'Refund from closed till accepted';
  exception when raise_exception then
    if sqlerrm <> 'CREDIT_REFUND_CASH_NOT_AUTHORIZED' then raise; end if;
  end;
  begin
    insert into private.pos_fin01_admissions_v2 values (pg_current_xact_id(),tenant,1);
    update pos_cash_sessions set expected_cash_total=1 where id='refund-cash';
    delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=tenant;
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-low-cash',request);
    raise exception 'Refund without funds accepted';
  exception when raise_exception then
    get stacked diagnostics rejection_detail = pg_exception_detail;
    if sqlstate <> 'P0001' or sqlerrm <> 'CREDIT_REFUND_CASH_INSUFFICIENT'
      or rejection_detail is distinct from 'LOY_CREDIT_REFUND_PRE_EFFECT_ROLLBACK_V1' then raise; end if;
  end;
  begin
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-no-till',request || '{"cash_session_id":null}');
    raise exception 'Cash refund without session accepted';
  exception when raise_exception then
    if sqlerrm <> 'CREDIT_REFUND_CASH_NOT_AUTHORIZED' then raise; end if;
  end;
  begin
    bad_digest := private.financial_operation_hash('customer.allocation_refund',
      private.canonical_financial_request_v1('customer.allocation_refund',request || '{"cash_session_id":"lab-cash-b"}'),
      actor,'lab-cash-b','lab-station-b');
    perform public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
      'lab-admin-session','refund-test-wrong-cash',bad_digest,'customer.allocation_refund',
      request || '{"cash_session_id":"lab-cash-b"}',contract);
    raise exception 'Cash session from another actor accepted';
  exception when raise_exception then
    if sqlerrm <> 'CREDIT_REFUND_CASH_NOT_AUTHORIZED' then raise; end if;
  end;
  begin
    bad_digest := private.financial_operation_hash('customer.allocation_refund',
      private.canonical_financial_request_v1('customer.allocation_refund',request),
      'staff:00000000-0000-0000-0000-0000000000ab','refund-cash','lab-station-a');
    perform public.pos_execute_financial_operation_v2('lab-license-a','lab-device-b','lab-device-token-b',
      'lab-staff-session','refund-test-unprivileged',bad_digest,'customer.allocation_refund',request,contract);
    raise exception 'Staff without refunds accepted';
  exception when raise_exception then
    if sqlerrm <> 'POS_PERMISSION_DENIED:refunds' then raise; end if;
  end;
  assert (select expected_cash_total=100 from pos_cash_sessions where id='refund-cash');
  refunded := pg_temp.loy_fin01('customer.allocation_refund','refund-test-allocation',request);
  assert (refunded #>> '{sale,current_balance_due}')::numeric = 80, refunded::text;
  assert (refunded #>> '{refund,amount}')::numeric = 30;
  assert (select stock=8 from pos_products where id='refund-product');
  assert (select expected_cash_total=70 from pos_cash_sessions where id='refund-cash');
  assert pg_temp.loy_fin01('customer.allocation_refund','refund-test-allocation',request) = refunded;

  begin
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-allocation',request || '{"reason":"Different"}');
    raise exception 'Changed payload accepted';
  exception when raise_exception then
    if sqlerrm <> 'IDEMPOTENCY_CONFLICT' then raise; end if;
  end;
  begin
    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-repeat',request);
    raise exception 'Second allocation refund accepted';
  exception when raise_exception then
    if sqlerrm <> 'CREDIT_REFUND_ALREADY_REVERSED' then raise; end if;
  end;
  assert (select (private.pos_sale_to_jsonb(s)->>'current_balance_due')::numeric=60
    from pos_sales s where id='refund-sister');
  begin
    perform public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1('lab-license-a','lab-device-a','lab-device-token-a',
      'lab-admin-session','refund-sale','Unsafe old client','refund-test-old-client');
    raise exception 'Legacy cancellation unexpectedly accepted';
  exception when raise_exception then
    if sqlerrm <> 'CREDIT_CANCEL_VERSION_REQUIRED' then raise; end if;
  end;

  cancelled := pg_temp.loy_fin01('sale.credit_cancel_refunded','refund-test-cancel',
    jsonb_build_object('sale_id','refund-sale','cash_session_id','refund-cash','reason','Fixture cancel'));
  assert cancelled #>> '{sale,status}' = 'cancelled', cancelled::text;
  assert (cancelled #>> '{sale,current_balance_due}')::numeric = 0;
  assert (select debt=60 from pos_customers where id='refund-customer');
  response := public.pos_get_customer_credit_summary_unlimited(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','refund-customer');
  assert (response->>'total_paid')::numeric = 40, response::text;
  assert (response->>'total_charged')::numeric = 100, response::text;
  assert (select stock=9 from pos_products where id='refund-product');
  assert (select expected_cash_total=50 from pos_cash_sessions where id='refund-cash');
  assert (select to_jsonb(s)=old_cash from pos_cash_sessions s where id='lab-cash-a');
  assert (select amount=-50 from pos_customer_ledger where id=payment_id);
  assert (select count(*)=2 from pos_financial_operations where idempotency_key in ('refund-test-allocation','refund-test-cancel') and status='completed');
  response := public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','refund-customer',60,'tarjeta',null,'Synthetic electronic payment',
    '[{"sale_id":"refund-sister","amount_applied":60}]','refund-test-electronic',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}')->'payload';
  assert response->>'success' = 'true', response::text;
  select id into strict payment_id from pos_customer_ledger where license_id=tenant and idempotency_key='refund-test-electronic';
  assert (select debt=0 from pos_customers where id='refund-customer');
  refunded := pg_temp.loy_fin01('customer.allocation_refund','refund-test-electronic-return',
    jsonb_build_object('sale_id','refund-sister','payment_id',payment_id,'cash_session_id',null,'reason','Fixture return'));
  assert (refunded #>> '{sale,current_balance_due}')::numeric = 60;
  assert refunded #>> '{refund,payment_method}' = 'tarjeta';
  assert (select expected_cash_total=50 from pos_cash_sessions where id='refund-cash');
  assert not exists (select 1 from pos_cash_movements where customer_ledger_id=refunded #>> '{refund,id}');
  raise notice 'PASS: refund and versioned cancellation, durable receipts, old till unchanged';
end;
$test$;
rollback;
