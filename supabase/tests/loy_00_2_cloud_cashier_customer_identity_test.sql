-- Run after the pr338-real-financial schema, actor seed and candidate migration.
begin;
insert into public.pos_products (id,license_id,name,name_key,price,cost,stock,track_stock)
values ('loy-identity-product','00000000-0000-0000-0000-000000000001','Synthetic product','synthetic product',10,4,20,true);

insert into public.pos_customers (id,license_id,name,deleted_at)
values
  ('loy-customer-active','00000000-0000-0000-0000-000000000001','Homónimo',null),
  ('loy-customer-archived','00000000-0000-0000-0000-000000000001','Homónimo',now()),
  ('loy-customer-other-tenant','00000000-0000-0000-0000-000000000002','Homónimo',null);

-- This seed belongs only to the disposable test database.
insert into private.pos_fin01_qa_pilots_v2(license_id, creation_xid, protocol, activated_at)
values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,now());

create temporary table loy_v2_rejection(evidence jsonb);
do $test$
declare
  v_request jsonb;
  v_hash text;
  v_response jsonb;
  v_original jsonb;
  v_customer text;
  v_customer_label text;
  v_detail text;
  v_contract constant jsonb := '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
begin
  foreach v_customer_label in array array['guest','loy-customer-missing','loy-customer-other-tenant','loy-customer-archived','loy-customer-active'] loop
    v_customer := nullif(v_customer_label, 'guest');
    v_request := jsonb_build_object(
      'cash_session_id','lab-cash-a',
      'sale',jsonb_build_object('id',v_customer_label || '-sale','customer_id',v_customer,'subtotal',20,'total',20,
        'payment_method','cash','amount_paid',20,'balance_due',0,'change_amount',0),
      'items',jsonb_build_array(jsonb_build_object('id',v_customer_label || '-item','product_id','loy-identity-product',
        'quantity',2,'unit_price',10,'line_subtotal',20,'line_total',20)),
      'payments',jsonb_build_array(jsonb_build_object('id',v_customer_label || '-payment','method','cash',
        'amount',20,'received_amount',20,'change_amount',0))
    );
    v_hash := private.financial_operation_hash('sale.cashier_inventory',
      private.canonical_financial_request_v1('sale.cashier_inventory',v_request),
      'admin:00000000-0000-0000-0000-0000000000aa','lab-cash-a','lab-station-a');
    begin
      v_response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
        'lab-admin-session',v_customer_label || '-key',v_hash,'sale.cashier_inventory',v_request,v_contract)->'payload';
      if v_customer is null then
        if (v_response->>'success')::boolean is distinct from true or v_response #>> '{sale,customer_id}' is not null then
          raise exception 'GUEST_CHECKOUT_REGRESSION';
        end if;
      elsif v_customer <> 'loy-customer-active' then
        raise exception 'INVALID_CUSTOMER_ACCEPTED: %', v_customer;
      end if;
    exception when sqlstate 'P0001' then
      get stacked diagnostics v_detail = pg_exception_detail;
      if sqlerrm <> 'CASHIER_CUSTOMER_UNAVAILABLE' or v_detail <> 'LOY_CASHIER_CUSTOMER_PRE_EFFECT_ROLLBACK_V1'
        or v_customer is null or v_customer = 'loy-customer-active' then
        raise;
      end if;
      if exists(select 1 from public.pos_financial_operations where idempotency_key = v_customer_label || '-key')
        or exists(select 1 from public.pos_sales where id = v_customer_label || '-sale')
        or (select stock from public.pos_products where id = 'loy-identity-product') is distinct from 18
        or exists(select 1 from public.pos_sale_payments where sale_id = v_customer_label || '-sale')
        or exists(select 1 from public.pos_cash_movements where sale_id = v_customer_label || '-sale')
        or exists(select 1 from public.pos_inventory_movements where sale_id = v_customer_label || '-sale')
        or exists(select 1 from private.pos_fin01_admissions_v2) then
        raise exception 'INVALID_CUSTOMER_LEFT_EFFECTS';
      end if;
      if v_customer = 'loy-customer-missing' then
        insert into loy_v2_rejection values (jsonb_build_object('code',sqlstate,'message',sqlerrm,'details',v_detail));
      end if;
    end;
  end loop;

  v_original := v_response;
  perform private.pos_fin01_enter_pilot_v2(v_contract,'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session');
  update public.pos_customers set deleted_at = now()
    where license_id = '00000000-0000-0000-0000-000000000001' and id = v_customer;
  perform private.pos_fin01_leave_pilot_v2('00000000-0000-0000-0000-000000000001');
  v_response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session',v_customer_label || '-key',v_hash,'sale.cashier_inventory',v_request,v_contract)->'payload';

  if public.pos_get_financial_operation_receipt_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session',v_customer_label || '-key',v_hash,v_contract) #> '{payload,result}' is distinct from v_original then
    raise exception 'FIN01_V2_ORIGINAL_RECEIPT_REGRESSION';
  end if;

  if (v_original->>'success')::boolean is distinct from true or v_original is distinct from v_response
    or (select customer_id from public.pos_sales where id = v_customer_label || '-sale') is distinct from v_customer
    or (select stock from public.pos_products where id = 'loy-identity-product') is distinct from 16
    or (select count(*) from public.pos_sale_payments where sale_id = v_customer_label || '-sale') <> 1
    or (select count(*) from public.pos_cash_movements where sale_id = v_customer_label || '-sale') <> 1
    or (select count(*) from public.pos_inventory_movements where sale_id = v_customer_label || '-sale') <> 1 then
    raise exception 'CASHIER_CUSTOMER_RECEIPT_OR_EFFECTS_REGRESSION';
  end if;
end;
$test$;
select evidence from loy_v2_rejection;
rollback;
