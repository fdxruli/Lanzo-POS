
begin;
insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
 values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,now());
do $test$
declare
  row jsonb;
  request jsonb;
  receipt jsonb;
  response jsonb;
  digest text;
  ref text;
  detail text;
  expected numeric;
  expected_cash numeric;
  operation text;
  tenant constant uuid := '00000000-0000-0000-0000-000000000001';
  contract constant jsonb := '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
begin
  for row in select value from jsonb_array_elements($payload$@@MAPPED_CHECKOUTS@@$payload$::jsonb) loop
    request := row->'request';
    ref := request #>> '{sale,id}';
    expected := (row->>'total')::numeric;
    expected_cash := (row->>'cash')::numeric;
    operation := row->>'operation';
    insert into public.pos_products(id,license_id,name,name_key,price,cost,stock,track_stock)
      values(ref || '-product',tenant,'Synthetic product',ref,(row->>'price')::numeric,60,20,true);
    digest := private.financial_operation_hash(operation,
      private.canonical_financial_request_v1(operation,request),
      'admin:00000000-0000-0000-0000-0000000000aa','lab-cash-a','lab-station-a');
    begin
      response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
        'lab-admin-session',ref || '-key',digest,operation,request,contract)->'payload';
      if ref='loy-rejected' then raise exception 'Expected discount rejection'; end if;
    exception when sqlstate 'P0001' then
      get stacked diagnostics detail = pg_exception_detail;
      if ref <> 'loy-rejected' or sqlerrm <> 'DISCOUNT_REASON_REQUIRED'
        or detail is distinct from 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1' then raise; end if;
      if exists(select 1 from public.pos_financial_operations where idempotency_key=ref||'-key')
        or exists(select 1 from public.pos_sales where id=ref)
        or exists(select 1 from public.pos_cash_movements where sale_id=ref)
        or exists(select 1 from public.pos_inventory_movements where sale_id=ref)
        or (select stock from public.pos_products where id=ref||'-product') <> 20 then
        raise exception 'Rejected discount left sale effects';
      end if;
      raise notice 'PASS: rejected discount carries exact rollback evidence and leaves no effects';
      continue;
    end;
    if (response->>'success')::boolean is distinct from true then raise exception 'Unexpected response: %', response; end if;
    receipt := public.pos_get_financial_operation_receipt_v2('lab-license-a','lab-device-a','lab-device-token-a',
      'lab-admin-session', ref || '-key',digest,contract) #> '{payload,result}';
    if receipt is distinct from response then raise exception 'Receipt mismatch: %', ref; end if;
    if public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
        'lab-admin-session',ref || '-key',digest,operation,request,contract)->'payload' is distinct from response
      then raise exception 'Replay mismatch: %', ref; end if;
    if not exists(select 1 from public.pos_sales where id=ref and total=expected and balance_due=0
      and discount_total=(row->>'price')::numeric-expected)
      or (select stock from public.pos_products where id=ref||'-product') is distinct from (case when operation='sale.cashier' then 20 else 19 end)::numeric
      or (select count(*) from public.pos_cash_movements where sale_id=ref and amount=expected_cash) <> 1
      or (select count(*) from public.pos_inventory_movements where sale_id=ref) <> (case when operation='sale.cashier' then 0 else 1 end)
      or (select sum(amount) from public.pos_sale_payments where sale_id=ref) is distinct from expected
      or (select count(*) from public.pos_sale_payments where sale_id=ref) <> (case when ref='loy-mixed' then 2 else 1 end)
      then raise exception 'Financial effect mismatch: %',ref; end if;
    raise notice 'PASS: % total %, cash %, receipt and replay', ref,expected,expected_cash;
    if ref='loy-mixed' then
      request := jsonb_build_object('sale_id',ref,'reason','Synthetic mixed cancellation');
      digest := private.financial_operation_hash('sale.cancel',
        private.canonical_financial_request_v1('sale.cancel',request),
        'admin:00000000-0000-0000-0000-0000000000aa',null,null);
      response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
        'lab-admin-session',ref || '-cancel-key',digest,'sale.cancel',request,contract)->'payload';
      if (response->>'success')::boolean is distinct from true
        or (select status from public.pos_sales where id=ref) <> 'cancelled'
        or (select stock from public.pos_products where id=ref||'-product') <> 20
        or (select sum(case when metadata->>'reversal'='true' then -abs(amount) else amount end) from public.pos_cash_movements where sale_id=ref) <> 0 then
        raise exception 'Mixed cancellation mismatch: %',response;
      end if;
      raise notice 'PASS: mixed cancellation restores one inventory unit and reverses $50 cash';
    end if;
  end loop;
end;
$test$;
rollback;
