-- Run after the pr338-real-financial schema, actor seed and candidate migration.
begin;
insert into public.pos_products (id,license_id,name,name_key,price,cost,stock,track_stock)
values ('loy-identity-product','00000000-0000-0000-0000-000000000001','Synthetic product','synthetic product',10,4,20,true);

insert into public.pos_customers (id,license_id,name,deleted_at)
values
  ('loy-customer-active','00000000-0000-0000-0000-000000000001','Homónimo',null),
  ('loy-customer-archived','00000000-0000-0000-0000-000000000001','Homónimo',now()),
  ('loy-customer-other-tenant','00000000-0000-0000-0000-000000000002','Homónimo',null);

do $test$
declare
  v_request jsonb;
  v_hash text;
  v_response jsonb;
  v_original jsonb;
  v_customer text;
begin
  foreach v_customer in array array['loy-customer-missing','loy-customer-other-tenant','loy-customer-archived','loy-customer-active'] loop
    v_request := jsonb_build_object(
      'cash_session_id','lab-cash-a',
      'sale',jsonb_build_object('id',v_customer || '-sale','customer_id',v_customer,'subtotal',20,'total',20,
        'payment_method','cash','amount_paid',20,'balance_due',0,'change_amount',0),
      'items',jsonb_build_array(jsonb_build_object('id',v_customer || '-item','product_id','loy-identity-product',
        'quantity',2,'unit_price',10,'line_subtotal',20,'line_total',20)),
      'payments',jsonb_build_array(jsonb_build_object('id',v_customer || '-payment','method','cash',
        'amount',20,'received_amount',20,'change_amount',0))
    );
    v_hash := private.financial_operation_hash('sale.cashier_inventory',
      private.canonical_financial_request_v1('sale.cashier_inventory',v_request),
      'admin:00000000-0000-0000-0000-0000000000aa','lab-cash-a','lab-station-a');
    begin
      v_response := public.pos_execute_financial_operation_v1('lab-license-a','lab-device-a','lab-device-token-a',
        'lab-admin-session',v_customer || '-key',v_hash,'sale.cashier_inventory',v_request);
      if v_customer <> 'loy-customer-active' then
        raise exception 'INVALID_CUSTOMER_ACCEPTED: %', v_customer;
      end if;
    exception when sqlstate 'P0001' then
      if sqlerrm <> 'CASHIER_CUSTOMER_UNAVAILABLE' or v_customer = 'loy-customer-active' then
        raise;
      end if;
      if exists(select 1 from public.pos_financial_operations where idempotency_key = v_customer || '-key')
        or exists(select 1 from public.pos_sales where id = v_customer || '-sale')
        or (select stock from public.pos_products where id = 'loy-identity-product') is distinct from 20 then
        raise exception 'INVALID_CUSTOMER_LEFT_EFFECTS';
      end if;
    end;
  end loop;

  v_original := v_response;
  update public.pos_customers set deleted_at = now() where id = v_customer;
  v_response := public.pos_execute_financial_operation_v1('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session',v_customer || '-key',v_hash,'sale.cashier_inventory',v_request);

  if (v_original->>'success')::boolean is distinct from true or v_original is distinct from v_response
    or (select customer_id from public.pos_sales where id = v_customer || '-sale') is distinct from v_customer
    or (select stock from public.pos_products where id = 'loy-identity-product') is distinct from 18
    or (select count(*) from public.pos_sale_payments where sale_id = v_customer || '-sale') <> 1
    or (select count(*) from public.pos_cash_movements where sale_id = v_customer || '-sale') <> 1
    or (select count(*) from public.pos_inventory_movements where sale_id = v_customer || '-sale') <> 1 then
    raise exception 'CASHIER_CUSTOMER_RECEIPT_OR_EFFECTS_REGRESSION';
  end if;
end;
$test$;
rollback;
