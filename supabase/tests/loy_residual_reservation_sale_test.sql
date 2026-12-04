begin;
do $test$
declare
  tenant constant uuid := '00000000-0000-0000-0000-000000000001';
  device constant uuid := '00000000-0000-0000-0000-00000000000a';
  portal constant uuid := 'ef000000-0000-4000-8000-000000000001';
  publication constant uuid := 'ef000000-0000-4000-8000-000000000002';
  order_ref constant uuid := 'ef000000-0000-4000-8000-000000000003';
  order_item constant uuid := 'ef000000-0000-4000-8000-000000000004';
  claim uuid;
  actor constant text := 'admin:00000000-0000-0000-0000-0000000000aa';
  contract constant jsonb := '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
  request jsonb;
  digest text;
  response jsonb;
  retry_response jsonb;
  result jsonb;
  claim_result jsonb;
  conversion_key text := 'ecommerce:' || order_ref::text;
begin
  update licenses set features=features || '{"ecommerce_order_inbox":true,"ecommerce_stock_reservation":true,"ecommerce_max_published_products":10}' where id=tenant;
  insert into ecommerce_portals (id,license_id,slug,name,status) values (portal,tenant,'fixture-reserved-sale','Synthetic','draft');
  insert into pos_products(id,license_id,name,name_key,price,cost,stock,track_stock,batch_management)
    values ('reserved-financial-product',tenant,'Synthetic product','reserved financial product',10,2,17,true,'true'::jsonb);
  insert into pos_product_batches(id,license_id,product_id,stock,price,cost,expiry_date)
    values ('reserved-financial-lot',tenant,'reserved-financial-product',17,10,2,now()+interval '30 days');
  insert into ecommerce_published_products(id,portal_id,license_id,product_id,local_product_ref,public_name,price)
    values (publication,portal,tenant,'reserved-financial-product','reserved-financial-product','Synthetic product',10);
  insert into ecommerce_orders(id,portal_id,license_id,customer_name,customer_phone,subtotal,total)
    values (order_ref,portal,tenant,'Synthetic customer','9610000000',10,10);
  insert into ecommerce_order_items(id,order_id,portal_id,license_id,published_product_id,source_product_id,product_name,unit_price,quantity,line_total)
    values (order_item,order_ref,portal,tenant,publication,'reserved-financial-product','Synthetic product',10,1,10);
  if not exists (select 1 from ecommerce_order_inventory_reservations where order_id=order_ref) then
    perform private.ecommerce_reserve_order_item_stock(order_item);
  end if;
  result := public.ecommerce_admin_accept_order(
    'lab-license-a','lab-device-a','lab-device-token-a',order_ref,'lab-admin-session'
  );
  assert result->>'success'='true', result::text;
  assert (select status='accepted' and pos_visibility_status='visible'
    and stock_reservation_status='reserved' and stock_reservation_phase='fulfillment'
    and fulfillment_status='accepted' from ecommerce_orders where id=order_ref);
  assert (select stock=17 and committed_stock=1 from pos_products where id='reserved-financial-product');
  claim_result := public.ecommerce_admin_claim_pos_draft(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,'reserved-claim'
  );
  assert claim_result->>'success'='true', claim_result::text;
  claim := nullif(claim_result #>> '{order,posDraft,claimToken}','')::uuid;
  assert claim is not null, 'The real Store claim must return an owned token';
  assert claim_result #>> '{order,items,0,sourceProductId}'='reserved-financial-product';
  assert claim_result #>> '{order,items,0,publishedProductId}'=publication::text;
  result := public.ecommerce_admin_confirm_pos_draft(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,claim,'reserved-fixture-draft'
  );
  assert result->>'success'='true', result::text;
  result := public.ecommerce_begin_pos_conversion(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,claim,
    'reserved-fixture-draft','reserved-fixture-attempt','reserved-fixture-sale',conversion_key
  );
  assert result->>'success'='true', result::text;
  assert (select pos_draft_status='prepared' and pos_conversion_status='reserved'
    and pos_conversion_key=conversion_key from ecommerce_orders where id=order_ref);
  insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
    values (tenant,pg_current_xact_id(),2,now());
  request := jsonb_build_object('cash_session_id','lab-cash-a','sale',
    jsonb_build_object('id','reserved-fixture-sale','sales_channel','ecommerce','ecommerce_order_id',order_ref,
      'metadata',jsonb_build_object('ecommerceOrderId',order_ref,'ecommerceConversionKey',conversion_key),
      'subtotal',10,'total',10,'payment_method','cash','amount_paid',10,'balance_due',0,'change_amount',0),
    'items',jsonb_build_array(jsonb_build_object('id','reserved-fixture-line','product_id','reserved-financial-product',
      'batch_id','reserved-financial-lot','ecommerce_order_item_id',order_item,'product_name','Synthetic product','quantity',1,'unit_price',10,'line_subtotal',10,'line_total',10)),
    'payments','[{"id":"reserved-fixture-payment","method":"cash","amount":10,"received_amount":10,"change_amount":0}]'::jsonb);
  digest := private.financial_operation_hash('sale.cashier_inventory', private.canonical_financial_request_v1('sale.cashier_inventory',request),
    actor,'lab-cash-a','lab-station-a');

  -- Reject a failed composition inside a subtransaction before acknowledging the sale.
  begin
    perform public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
      'reserved-fixture-key',digest,'sale.cashier_inventory',request,contract);
    result := public.ecommerce_complete_pos_conversion(
      'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,
      gen_random_uuid(),'reserved-fixture-draft','reserved-fixture-attempt','reserved-fixture-sale',conversion_key
    );
    assert result->>'code' = 'ECOMMERCE_POS_CONVERSION_RESERVATION_LOST', result::text;
    raise exception 'FIXTURE_ROLLBACK_AFTER_FAILED_FINALIZATION';
  exception when raise_exception then
    if sqlerrm <> 'FIXTURE_ROLLBACK_AFTER_FAILED_FINALIZATION' then raise; end if;
  end;
  assert not exists (select 1 from pos_sales where id='reserved-fixture-sale');
  assert (select stock=17 and committed_stock=1 from pos_products where id='reserved-financial-product');

  response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
    'reserved-fixture-key',digest,'sale.cashier_inventory',request,contract)->'payload';
  assert response->>'success' = 'true', response::text;
  result := public.ecommerce_complete_pos_conversion(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,
    claim,'reserved-fixture-draft','reserved-fixture-attempt','reserved-fixture-sale',conversion_key
  );
  assert result @> '{"success":true,"changed":true}', result::text;
  retry_response := public.pos_execute_financial_operation_v2('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
    'reserved-fixture-key',digest,'sale.cashier_inventory',request,contract)->'payload';
  assert retry_response=response, 'Retrying the same financial identity must return the original receipt without another sale effect';
  result := public.ecommerce_complete_pos_conversion(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',order_ref,
    claim,'reserved-fixture-draft','reserved-fixture-attempt','reserved-fixture-sale',conversion_key
  );
  assert result @> '{"success":true,"idempotent":true}', result::text;
  assert (public.pos_get_financial_operation_receipt_v2('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
    'reserved-fixture-key',digest,contract) #> '{payload,result}') = response;
  assert (select status='converted_to_sale' and converted_sale_id='reserved-fixture-sale'
    and pos_conversion_status='completed' and pos_conversion_key=conversion_key
    from ecommerce_orders where id=order_ref);
  assert (select count(*)=1 from public.pos_sales where id='reserved-fixture-sale'
    and to_jsonb(pos_sales)->>'ecommerce_order_id'=order_ref::text);
  assert (select count(*)=1 from public.pos_financial_operations
    where idempotency_key='reserved-fixture-key' and operation_type='sale.cashier_inventory' and status='completed');
  assert (select stock=16 and committed_stock=0 from pos_products where id='reserved-financial-product');
  assert (select stock=16 and committed_stock=0 from pos_product_batches where id='reserved-financial-lot');
  assert (select count(*)=1 from pos_sync_events where entity_id='reserved-financial-lot' and metadata->>'transition'='consumed');
  assert (select count(*)=1 from pos_inventory_movements where sale_id='reserved-fixture-sale');
  assert (select count(*)=1 from ecommerce_order_inventory_reservations where order_id=order_ref and status='consumed');
  assert (select count(*)=1 from pos_sync_events where entity_id='reserved-financial-product'
    and metadata->>'transition'='consumed');
  raise notice 'PASS: authoritative checkout + reservation finalization, rollback and receipt';
end;
$test$;
rollback;
