\set ON_ERROR_STOP on
begin;
set local plpgsql.check_asserts=on;
do $$
declare
  tenant uuid:='00000000-0000-0000-0000-000000000001';
  actor text:='admin:00000000-0000-0000-0000-0000000000aa';
  a jsonb:='[{"id":"lay-line","product_id":"loy-tender-product","product_name":"Synthetic loyalty product","quantity":1,"unit_price":100,"line_total":100}]';
  op text:='sale.layaway_complete';
  c jsonb:='{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1","loyalty_wallet_v1"]}';
  j jsonb;h text;r jsonb;i int;
begin
  update licenses set features=features||'{"cloud_layaways":true}' where id=tenant;
  perform private.pos_fin01_enter_pilot_v2(c,'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',false);
  a:=private.normalize_layaway_items_v1(a,100)->'items';
  insert into pos_layaways(id,license_id,total_amount,paid_amount,deadline,actor_key,actor_name,status,items)
   values('test-lay',tenant,100,100,now()+interval '1 day',actor,'synthetic','ready',a);
  insert into pos_layaway_payments(id,license_id,layaway_id,amount,actor_key,actor_name)
   values('test-lay-pay',tenant,'test-lay',100,actor,'synthetic');
  perform private.pos_fin01_leave_pilot_v2(tenant);
  j:=jsonb_build_object('layaway_id','test-lay','sale',jsonb_build_object('id','test-delivered','total',100,'payment_method','layaway_completed'),'items',a,'payments','[{"id":"delivery","method":"layaway_completed","amount":100}]'::jsonb);
  h:=private.financial_operation_hash(op,private.canonical_financial_request_v1(op,j),actor,null,'lab-station-a');
  for i in 1..2 loop
    r:=public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','delivery-key',h,op,j,c)->'payload';
    assert r->>'success'='true', left(r::text,160);
  end loop;
  assert (select count(*) from pos_sales where id='test-delivered')=1;
  assert (select count(*) from pos_sale_payments where sale_id='test-delivered')=1;
  assert (select count(*) from pos_financial_operations where idempotency_key='delivery-key' and status='completed')=1;
  raise notice 'layaway delivery replay: one sale/payment/receipt';
end $$;
rollback;
