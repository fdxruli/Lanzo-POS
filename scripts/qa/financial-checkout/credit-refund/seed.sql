\set ON_ERROR_STOP on
begin;

-- The shared real financial lab already creates and activates this synthetic
-- tenant's FIN01 pilot. Keep that effective protocol row; do not rewrite its
-- activation evidence here.
do $$ begin
  if not exists (select 1 from private.pos_fin01_qa_pilots_v2
    where license_id='00000000-0000-0000-0000-000000000001' and protocol=2 and activated_at is not null) then
    raise exception 'BROWSER_QA_FIN01_PILOT_NOT_ACTIVE';
  end if;
end $$;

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

insert into private.pos_fin01_admissions_v2 values
  (pg_current_xact_id(),'00000000-0000-0000-0000-000000000001',1);
insert into business_profiles(license_id,business_name,business_type)
values ('00000000-0000-0000-0000-000000000001','Synthetic Browser QA',array['farmacia']::business_category[])
on conflict (license_id) do update set business_type=excluded.business_type;
insert into pos_customers(id,license_id,name,credit_limit) values
  ('browser-refund-customer','00000000-0000-0000-0000-000000000001','Browser refund',500),
  ('browser-handoff-customer','00000000-0000-0000-0000-000000000001','Browser handoff',500),
  ('browser-prepared-customer','00000000-0000-0000-0000-000000000001','Browser prepared',500);
insert into pos_products(id,license_id,name,name_key,price,cost,stock,track_stock) values
  ('browser-refund-product','00000000-0000-0000-0000-000000000001','Browser refund product','browser refund product',100,20,20,true),
  ('browser-handoff-product','00000000-0000-0000-0000-000000000001','Browser handoff product','browser handoff product',20,5,10,true),
  ('browser-prepared-product','00000000-0000-0000-0000-000000000001','Browser prepared product','browser prepared product',20,5,10,true);

do $seed$
declare
  request jsonb;
  payment jsonb;
begin
  if exists (select 1 from public.pos_cash_sessions where id='browser-refund-cash') then
    raise exception 'BROWSER_QA_SEED_ALREADY_PRESENT';
  end if;
  insert into public.pos_cash_sessions(id,license_id,device_id,actor_key,status,cash_station_id,responsible_name,device_role,opening_amount,expected_cash_total)
  values
    ('browser-refund-cash','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000000a',
      'admin:00000000-0000-0000-0000-0000000000aa','open','lab-station-a','Synthetic admin','admin',100,100),
    ('browser-refund-cash-next','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000000a',
      'admin:00000000-0000-0000-0000-0000000000aa','closed','lab-station-a','Synthetic admin','admin',100,100);

  request := '{"cash_session_id":"browser-refund-cash","customer_id":"browser-refund-customer",
    "sale":{"id":"browser-refund-sale","subtotal":100,"total":100,"payment_method":"mixed_credit","amount_paid":20,"balance_due":80,"change_amount":0,"customer_id":"browser-refund-customer","metadata":{"cloudInventoryEffects":true}},
    "items":[{"id":"browser-refund-line","product_id":"browser-refund-product","product_name":"Browser refund product","quantity":1,"unit_price":100,"line_subtotal":100,"line_total":100}],
    "payments":[{"id":"browser-refund-initial","method":"cash","amount":20,"received_amount":20,"change_amount":0}]}'::jsonb;
  perform pg_temp.loy_fin01('sale.credit','browser-refund-sale-key',request);
  perform pg_temp.loy_fin01('sale.credit','browser-refund-sister-key',
    jsonb_set(jsonb_set(jsonb_set(request,'{sale,id}','"browser-refund-sister"'),
      '{items,0,id}','"browser-refund-sister-line"'),'{payments,0,id}','"browser-refund-sister-initial"'));
  payment := public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','browser-refund-customer',50,'efectivo','browser-refund-cash','Synthetic allocation',
    '[{"sale_id":"browser-refund-sale","amount_applied":30},{"sale_id":"browser-refund-sister","amount_applied":20}]','browser-refund-payment',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}')->'payload';
  assert payment->>'success' = 'true', payment::text;

  request := '{"cash_session_id":"browser-refund-cash","customer_id":"browser-handoff-customer",
    "sale":{"id":"browser-handoff-sale","subtotal":20,"total":20,"payment_method":"mixed_credit","amount_paid":5,"balance_due":15,"change_amount":0,"customer_id":"browser-handoff-customer","metadata":{"cloudInventoryEffects":true}},
    "items":[{"id":"browser-handoff-line","product_id":"browser-handoff-product","product_name":"Browser handoff product","quantity":1,"unit_price":20,"line_subtotal":20,"line_total":20}],
    "payments":[{"id":"browser-handoff-initial","method":"cash","amount":5,"received_amount":5,"change_amount":0}]}'::jsonb;
  perform pg_temp.loy_fin01('sale.credit','browser-handoff-sale-key',request);
  payment := public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','browser-handoff-customer',5,'efectivo','browser-refund-cash','Synthetic handoff allocation',
    '[{"sale_id":"browser-handoff-sale","amount_applied":5}]','browser-handoff-payment',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}')->'payload';
  assert payment->>'success' = 'true', payment::text;

  request := '{"cash_session_id":"browser-refund-cash","customer_id":"browser-prepared-customer",
    "sale":{"id":"browser-prepared-sale","subtotal":20,"total":20,"payment_method":"mixed_credit","amount_paid":5,"balance_due":15,"change_amount":0,"customer_id":"browser-prepared-customer","metadata":{"cloudInventoryEffects":true}},
    "items":[{"id":"browser-prepared-line","product_id":"browser-prepared-product","product_name":"Browser prepared product","quantity":1,"unit_price":20,"line_subtotal":20,"line_total":20}],
    "payments":[{"id":"browser-prepared-initial","method":"cash","amount":5,"received_amount":5,"change_amount":0}]}'::jsonb;
  perform pg_temp.loy_fin01('sale.credit','browser-prepared-sale-key',request);
  payment := public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','browser-prepared-customer',5,'efectivo','browser-refund-cash','Synthetic prepared allocation',
    '[{"sale_id":"browser-prepared-sale","amount_applied":5}]','browser-prepared-payment',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}')->'payload';
  assert payment->>'success' = 'true', payment::text;
end
$seed$;

delete from private.pos_fin01_admissions_v2
where transaction_id=pg_current_xact_id() and license_id='00000000-0000-0000-0000-000000000001';

commit;
