\set ON_ERROR_STOP on
begin;
\set delivery_fixture_method pickup

update public.licenses
   set features = features || '{"ecommerce_order_inbox":true,"ecommerce_stock_reservation":true,"ecommerce_max_published_products":20}'::jsonb
 where id = '00000000-0000-0000-0000-000000000001';

\if :{?free_local_cash}
\set delivery_fixture_method delivery
update public.plans set code='free_trial' where code='qa_real_lab';
update public.licenses set features=features || '{
  "cloud_pos_sync":false,"cloud_products_sync":false,"cloud_sales_sync_base":false,
  "cloud_sales_cashier":false,"cloud_sales_credit":false,"cloud_sales_inventory":false,
  "cloud_customer_credit_sync":false,"cloud_sales_cancellations":false,"cloud_cash_sync":false,
  "ecommerce_stock_reservation":false
}'::jsonb where id='00000000-0000-0000-0000-000000000001';
\endif

insert into public.business_profiles (license_id, business_name, business_type)
values ('00000000-0000-0000-0000-000000000001', 'FARMACIA MUSE QA — synthetic LOY R3', array['farmacia']::business_category[])
on conflict (license_id) do update
  set business_name = excluded.business_name,
      business_type = excluded.business_type;

update private.pos_fin01_qa_pilots_v2
   set protocol = 1, activated_at = null
 where license_id = '00000000-0000-0000-0000-000000000001';

-- The older PR338 fixture station uses a human-readable test ID. The real POS
-- client accepts only RFC4122 canonical cloud station IDs, so rebind device A
-- to a synthetic canonical station for this integrated browser journey.
insert into public.pos_cash_stations (id, license_id, station_key, status, binding_mode)
values (
  'cash_station_device_00000000-0000-4000-8000-0000000000a1',
  '00000000-0000-0000-0000-000000000001',
  'loy-r3-device-a', 'active', 'device_default'
);

update public.pos_cash_station_bindings
   set status = 'retired'
 where license_id = '00000000-0000-0000-0000-000000000001'
   and device_id = '00000000-0000-0000-0000-00000000000a'
   and status = 'active';

insert into public.pos_cash_station_bindings (
  id, license_id, cash_station_id, device_id, binding_mode, status
) values (
  '00000000-0000-0000-0000-0000000000e1',
  '00000000-0000-0000-0000-000000000001',
  'cash_station_device_00000000-0000-4000-8000-0000000000a1',
  '00000000-0000-0000-0000-00000000000a', 'device_default', 'active'
);

-- A real POS cash closeout requires an open session owned by the synthetic
-- admin actor. Keep this isolated lab prerequisite separate from sale effects.
insert into public.pos_cash_sessions (
  id, license_id, device_id, actor_key, status, cash_station_id,
  responsible_name, device_role, opening_amount, expected_cash_total
) values (
  'loy-r3-ecommerce-pos-cash', '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-00000000000a',
  'admin:00000000-0000-0000-0000-0000000000aa', 'open', 'cash_station_device_00000000-0000-4000-8000-0000000000a1',
  'Synthetic Farmacia MUSE QA admin', 'admin', 0, 0
);

insert into public.ecommerce_portals (id, license_id, slug, name, status)
values ('ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-pos', 'LOY R3 POS fixture', 'draft');

insert into public.pos_products (id, license_id, name, name_key, price, cost, stock, track_stock, batch_management)
values
  ('loy-r3-product-cancel', '00000000-0000-0000-0000-000000000001', 'LOY R3 cancel product', 'loy r3 cancel product', 10, 2, 17, true, 'false'::jsonb),
  ('loy-r3-product-escape', '00000000-0000-0000-0000-000000000001', 'LOY R3 escape product', 'loy r3 escape product', 10, 2, 17, true, 'false'::jsonb),
  ('loy-r3-product-reload', '00000000-0000-0000-0000-000000000001', 'LOY R3 reload product', 'loy r3 reload product', 10, 2, 17, true, 'false'::jsonb),
  ('loy-r3-product-sale', '00000000-0000-0000-0000-000000000001', 'LOY R3 sale product', 'loy r3 sale product', 10, 2, 17, true, 'false'::jsonb),
  ('loy-r3-product-pending', '00000000-0000-0000-0000-000000000001', 'LOY R3 pending product', 'loy r3 pending product', 10, 2, 17, true, 'false'::jsonb),
  ('loy-r3-product-finalize', '00000000-0000-0000-0000-000000000001', 'LOY R3 finalize product', 'loy r3 finalize product', 10, 2, 17, true, 'false'::jsonb);

insert into public.ecommerce_published_products (id, portal_id, license_id, product_id, local_product_ref, public_name, price)
values
  ('ef000000-0000-4000-8000-000000000111', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-cancel', 'loy-r3-product-cancel', 'LOY R3 cancel product', 10),
  ('ef000000-0000-4000-8000-000000000112', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-escape', 'loy-r3-product-escape', 'LOY R3 escape product', 10),
  ('ef000000-0000-4000-8000-000000000113', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-reload', 'loy-r3-product-reload', 'LOY R3 reload product', 10),
  ('ef000000-0000-4000-8000-000000000114', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-sale', 'loy-r3-product-sale', 'LOY R3 sale product', 10),
  ('ef000000-0000-4000-8000-000000000115', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-pending', 'loy-r3-product-pending', 'LOY R3 pending product', 10),
  ('ef000000-0000-4000-8000-000000000116', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'loy-r3-product-finalize', 'loy-r3-product-finalize', 'LOY R3 finalize product', 10);

insert into public.ecommerce_orders (id, portal_id, license_id, customer_name, customer_phone, subtotal, total, fulfillment_method)
values
  ('ef000000-0000-4000-8000-000000000121', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 cancel', '9610000101', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000122', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 escape', '9610000102', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000123', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 reload', '9610000103', 10, 10, :'delivery_fixture_method'),
  ('ef000000-0000-4000-8000-000000000124', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 sale', '9610000104', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000125', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 pending', '9610000105', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000126', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R3 finalize', '9610000106', 10, 10, :'delivery_fixture_method'),
  ('ef000000-0000-4000-8000-000000000127', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R4 foreign claim', '9610000107', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000128', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R4 identity claim', '9610000108', 10, 10, DEFAULT),
  ('ef000000-0000-4000-8000-000000000129', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'LOY R4 expired claim', '9610000109', 10, 10, DEFAULT);

insert into public.ecommerce_order_items (id, order_id, portal_id, license_id, published_product_id, source_product_id, product_name, unit_price, quantity, line_total)
values
  ('ef000000-0000-4000-8000-000000000131', 'ef000000-0000-4000-8000-000000000121', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000111', 'loy-r3-product-cancel', 'LOY R3 cancel product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000132', 'ef000000-0000-4000-8000-000000000122', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000112', 'loy-r3-product-escape', 'LOY R3 escape product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000133', 'ef000000-0000-4000-8000-000000000123', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000113', 'loy-r3-product-reload', 'LOY R3 reload product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000134', 'ef000000-0000-4000-8000-000000000124', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000114', 'loy-r3-product-sale', 'LOY R3 sale product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000135', 'ef000000-0000-4000-8000-000000000125', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000115', 'loy-r3-product-pending', 'LOY R3 pending product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000136', 'ef000000-0000-4000-8000-000000000126', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000116', 'loy-r3-product-finalize', 'LOY R3 finalize product', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000137', 'ef000000-0000-4000-8000-000000000127', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000114', 'loy-r3-product-sale', 'LOY R4 foreign claim', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000138', 'ef000000-0000-4000-8000-000000000128', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000114', 'loy-r3-product-sale', 'LOY R4 identity claim', 10, 1, 10),
  ('ef000000-0000-4000-8000-000000000139', 'ef000000-0000-4000-8000-000000000129', 'ef000000-0000-4000-8000-000000000101', '00000000-0000-0000-0000-000000000001', 'ef000000-0000-4000-8000-000000000114', 'loy-r3-product-sale', 'LOY R4 expired claim', 10, 1, 10);

commit;
