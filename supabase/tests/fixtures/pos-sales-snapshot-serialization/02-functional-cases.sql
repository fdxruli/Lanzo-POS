insert into public.pos_laboratories(id, license_id, name) values
  ('lab_muse', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Laboratorio MUSE QA F02 Biomep');
insert into public.pos_products(id, license_id, laboratory_id, name) values
  ('product-current', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'lab_muse', 'MUSE-POSTFAR MED IV A');

insert into public.pos_sales (
  id, license_id, local_sale_id, device_id, staff_user_id, device_role, actor_key, actor_name,
  origin, source_mode, effects_status, status, payment_method, payment_status, folio,
  subtotal, discount_total, tax_total, total, amount_paid, change_amount, balance_due,
  sold_at, created_at, updated_at, metadata, server_version
) values
  ('sale-a-01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'local-a-01',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02',
   'admin', 'admin:qa-a', 'QA Admin', 'cloud', 'cloud_committed', 'cloud_applied',
   'closed', 'cash', 'paid', 'FM-01-000057',
   10.00, 0.50, 0.80, 10.30, 10.30, 0.00, 0.00,
   '2026-11-20 12:00:00+00', '2026-11-20 12:00:00+00', '2026-11-20 12:00:00+00',
   '{"source":"f02-snapshot-fixture"}', 4),
  ('sale-a-02', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'local-a-02',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02',
   'admin', 'admin:qa-a', 'QA Admin', 'cloud', 'cloud_committed', 'cloud_applied',
   'closed', 'cash', 'paid', 'FM-01-000058',
   20.00, 0.00, 0.00, 20.00, 20.00, 0.00, 0.00,
   '2026-11-20 12:01:00+00', '2026-11-20 12:01:00+00', '2026-11-20 12:01:00+00',
   '{"source":"f02-snapshot-fixture"}', 2),
  ('sale-b-01', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'local-b-01',
   'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02',
   'admin', 'admin:qa-b', 'QA Admin B', 'cloud', 'cloud_committed', 'cloud_applied',
   'closed', 'cash', 'paid', 'FM-02-000001',
   7.00, 0.00, 0.00, 7.00, 7.00, 0.00, 0.00,
   '2026-11-20 12:02:00+00', '2026-11-20 12:02:00+00', '2026-11-20 12:02:00+00',
   '{"source":"f02-snapshot-fixture"}', 1);

insert into public.pos_sale_items (
  id, license_id, sale_id, product_id, product_name, product_sku, barcode,
  category_id, category_name, quantity, unit_price, unit_cost, discount_amount,
  tax_amount, line_total, batch_id, batch_sku, batch_expiry_date, rubro,
  inventory_effect_status, inventory_movement_id, stock_source, stock_before,
  stock_after, batch_stock_before, batch_stock_after, metadata, created_at,
  server_version, laboratory_id_snapshot, laboratory_name_snapshot, laboratory_snapshot_source
) values
  ('item-a-explicit', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-01',
   'product-current', 'MUSE-POSTFAR MED IV A', 'SKU-MUSE-01', '750000000001',
   'cat-medicine', 'Medicamentos', 1, 10.00, 3.25, 0.50, 0.80, 10.30,
   'batch-1', 'BATCH-1', '2027-12-31', 'farmacia',
   'applied', 'movement-1', 'batch', 12, 11, 5, 4,
   '{"keep":"existing-item-fields"}', '2026-11-20 12:00:00+00', 4,
   'lab_muse', 'Laboratorio MUSE QA F02 Biomep', 'canonical_catalog'),
  ('item-a-legacy', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-01',
   'product-current', 'Producto histórico sin identidad', null, null,
   'cat-medicine', 'Medicamentos', 1, 1.00, null, 0, 0, 1.00,
   null, null, null, 'farmacia',
   null, null, null, null, null, null, null,
   '{"keep":"historical-null"}', '2026-11-20 12:00:01+00', 1,
   null, null, null),
  ('item-a-unknown', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-01',
   'product-current', 'Producto con fuente unknown', null, null,
   'cat-medicine', 'Medicamentos', 1, 1.00, null, 0, 0, 1.00,
   null, null, null, 'farmacia',
   null, null, null, null, null, null, null,
   '{"keep":"unknown-source"}', '2026-11-20 12:00:02+00', 1,
   null, null, 'unknown'),
  ('item-a-page-2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-02',
   'product-current', 'Producto de venta posterior', null, null,
   'cat-medicine', 'Medicamentos', 1, 20.00, null, 0, 0, 20.00,
   null, null, null, 'farmacia',
   null, null, null, null, null, null, null,
   '{"keep":"page-two"}', '2026-11-20 12:01:00+00', 1,
   null, null, null);

insert into public.pos_sale_payments (
  id, license_id, sale_id, method, amount, received_amount, change_amount,
  reference, cash_session_id, cash_movement_id, customer_ledger_id, metadata,
  created_at, server_version
) values
  ('payment-a-01', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-01',
   'cash', 10.30, 10.30, 0.00, 'receipt-a-01', 'cash-a', null, null,
   '{"keep":"payment-a-01"}', '2026-11-20 12:00:03+00', 3),
  ('payment-a-02', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sale-a-02',
   'cash', 20.00, 20.00, 0.00, 'receipt-a-02', 'cash-a', null, null,
   '{"keep":"payment-a-02"}', '2026-11-20 12:01:03+00', 2),
  ('payment-b-01', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'sale-b-01',
   'cash', 7.00, 7.00, 0.00, 'receipt-b-01', 'cash-b', null, null,
   '{"keep":"payment-b-01"}', '2026-11-20 12:02:03+00', 1);

-- Change the live catalog after the historical row was written. The RPC must
-- return the stored name on item-a-explicit and no catalog values on item-a-legacy.
update public.pos_laboratories
set name = 'Laboratorio MUSE QA F02 Biomep RENOMBRADO'
where id = 'lab_muse';

create temp table pos_sales_snapshot_rpc_evidence (
  response_name text primary key,
  response jsonb not null
);

do $pos_sales_snapshot_serialization_cases$
declare
  v_page_one jsonb;
  v_page_two jsonb;
  v_tenant_b jsonb;
  v_item_explicit jsonb;
  v_item_legacy jsonb;
  v_item_unknown jsonb;
  v_expected jsonb;
  v_expected_sales jsonb;
  v_expected_payments jsonb;
  v_items_before jsonb;
  v_sales_before jsonb;
  v_payments_before jsonb;
  v_cursor jsonb;
  v_reference bigint;
begin
  if current_setting('server_version') not like '17.6%' then
    raise exception 'POS_SNAPSHOT_EXPECTED_POSTGRES_17_6_GOT_%', current_setting('server_version');
  end if;

  select jsonb_agg(to_jsonb(i) order by i.id) into v_items_before
  from public.pos_sale_items i;
  select jsonb_agg(to_jsonb(s) order by s.id) into v_sales_before
  from public.pos_sales s;
  select jsonb_agg(to_jsonb(p) order by p.id) into v_payments_before
  from public.pos_sale_payments p;

  v_page_one := public.pos_pull_sales_snapshot_v2(
    'tenant-a-key', 'device-a', 'token-a', null, 1, null, null, null, null
  );
  if coalesce((v_page_one->>'success')::boolean, false) is not true
     or jsonb_array_length(v_page_one->'sales') <> 1
     or jsonb_array_length(v_page_one->'items') <> 3
     or jsonb_array_length(v_page_one->'payments') <> 1
     or v_page_one->'sales'->0->>'id' is distinct from 'sale-a-01'
     or v_page_one->'sales'->0->>'folio' is distinct from 'FM-01-000057'
     or v_page_one->'sales'->0->>'total' is distinct from '10.30'
     or v_page_one->'sales'->0->>'amount_paid' is distinct from '10.30'
     or v_page_one->'sales'->0->>'balance_due' is distinct from '0.00'
     or coalesce((v_page_one->>'has_more')::boolean, false) is not true
     or coalesce((v_page_one->>'snapshot_complete')::boolean, true) is not false then
    raise exception 'POS_SNAPSHOT_PAGE_ONE_SALES_OR_PAGINATION_MISMATCH';
  end if;

  v_cursor := v_page_one->'next_page_cursor';
  v_reference := (v_page_one->>'snapshot_reference_change_seq')::bigint;
  if v_cursor is null or v_cursor = 'null'::jsonb or v_reference <> 700 then
    raise exception 'POS_SNAPSHOT_REFERENCE_OR_CURSOR_MISSING';
  end if;

  select e into v_item_explicit
  from jsonb_array_elements(v_page_one->'items') as e
  where e->>'id' = 'item-a-explicit';
  select e into v_item_legacy
  from jsonb_array_elements(v_page_one->'items') as e
  where e->>'id' = 'item-a-legacy';
  select e into v_item_unknown
  from jsonb_array_elements(v_page_one->'items') as e
  where e->>'id' = 'item-a-unknown';

  if v_item_explicit is null or v_item_legacy is null or v_item_unknown is null then
    raise exception 'POS_SNAPSHOT_EXPECTED_ITEM_ROWS_MISSING';
  end if;

  if v_item_explicit->>'laboratory_id_snapshot' is distinct from 'lab_muse'
     or v_item_explicit->>'laboratory_name_snapshot' is distinct from 'Laboratorio MUSE QA F02 Biomep'
     or v_item_explicit->>'laboratory_snapshot_source' is distinct from 'canonical_catalog' then
    raise exception 'POS_SNAPSHOT_EXPLICIT_HISTORICAL_FIELDS_MISSING';
  end if;

  if not (v_item_legacy ? 'laboratory_id_snapshot')
     or v_item_legacy->'laboratory_id_snapshot' <> 'null'::jsonb
     or not (v_item_legacy ? 'laboratory_name_snapshot')
     or v_item_legacy->'laboratory_name_snapshot' <> 'null'::jsonb
     or not (v_item_legacy ? 'laboratory_snapshot_source')
     or v_item_legacy->'laboratory_snapshot_source' <> 'null'::jsonb then
    raise exception 'POS_SNAPSHOT_LEGACY_NULLS_WERE_RECONSTRUCTED';
  end if;

  if not exists (
    select 1
    from public.pos_products p
    join public.pos_laboratories l on l.id = p.laboratory_id and l.license_id = p.license_id
    where p.id = 'product-current'
      and p.laboratory_id = 'lab_muse'
      and l.name = 'Laboratorio MUSE QA F02 Biomep RENOMBRADO'
  ) then
    raise exception 'POS_SNAPSHOT_CURRENT_CATALOG_RENAME_FIXTURE_MISSING';
  end if;

  if v_item_unknown->>'laboratory_id_snapshot' is not null
     or v_item_unknown->>'laboratory_name_snapshot' is not null
     or v_item_unknown->>'laboratory_snapshot_source' is distinct from 'unknown' then
    raise exception 'POS_SNAPSHOT_UNKNOWN_SOURCE_SEMANTICS_CHANGED';
  end if;

  select private.pos_sale_item_to_jsonb(i) into v_expected
  from public.pos_sale_items i where i.id = 'item-a-explicit';
  if (v_item_explicit - array[
        'laboratory_id_snapshot', 'laboratory_name_snapshot', 'laboratory_snapshot_source'
      ]) <> v_expected
     or v_item_explicit->>'product_name' <> 'MUSE-POSTFAR MED IV A'
     or v_item_explicit->>'unit_price' <> '10.00'
     or v_item_explicit->>'line_total' <> '10.30'
     or v_item_explicit->>'inventory_effect_status' <> 'applied'
     or v_item_explicit->'metadata' <> '{"keep":"existing-item-fields"}'::jsonb then
    raise exception 'POS_SNAPSHOT_PREEXISTING_ITEM_PROJECTION_CHANGED';
  end if;

  select coalesce(jsonb_agg(private.pos_sale_to_jsonb(s) order by s.id), '[]'::jsonb)
    into v_expected_sales
  from public.pos_sales s
  where s.license_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    and s.id = 'sale-a-01';
  if v_page_one->'sales' <> v_expected_sales then
    raise exception 'POS_SNAPSHOT_SALES_PROJECTION_CHANGED';
  end if;

  select coalesce(jsonb_agg(private.pos_sale_payment_to_jsonb(p) order by p.sale_id, p.id), '[]'::jsonb)
    into v_expected_payments
  from public.pos_sale_payments p
  where p.license_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    and p.sale_id = 'sale-a-01';
  if v_page_one->'payments' <> v_expected_payments
     or v_page_one->'payments'->0->>'amount' <> '10.30'
     or v_page_one->'payments'->0->>'method' <> 'cash' then
    raise exception 'POS_SNAPSHOT_PAYMENTS_PROJECTION_CHANGED';
  end if;

  v_page_two := public.pos_pull_sales_snapshot_v2(
    'tenant-a-key', 'device-a', 'token-a', null, 1, v_reference, v_cursor, null, null
  );
  if v_page_two->>'snapshot_reference_change_seq' is distinct from v_page_one->>'snapshot_reference_change_seq'
     or jsonb_array_length(v_page_two->'sales') <> 1
     or jsonb_array_length(v_page_two->'items') <> 1
     or jsonb_array_length(v_page_two->'payments') <> 1
     or v_page_two->'sales'->0->>'id' is distinct from 'sale-a-02'
     or coalesce((v_page_two->>'has_more')::boolean, true)
     or coalesce((v_page_two->>'snapshot_complete')::boolean, false) is not true
     or not (v_page_two->'items'->0 ? 'laboratory_id_snapshot')
     or not (v_page_two->'items'->0 ? 'laboratory_name_snapshot')
     or not (v_page_two->'items'->0 ? 'laboratory_snapshot_source')
     or v_page_two->'items'->0->'laboratory_id_snapshot' <> 'null'::jsonb
     or v_page_two->'items'->0->'laboratory_name_snapshot' <> 'null'::jsonb
     or v_page_two->'items'->0->'laboratory_snapshot_source' <> 'null'::jsonb then
    raise exception 'POS_SNAPSHOT_PAGE_TWO_OR_HISTORICAL_NULL_MISMATCH';
  end if;

  v_tenant_b := public.pos_pull_sales_snapshot_v2(
    'tenant-b-key', 'device-b', 'token-b', null, 10, null, null, null, null
  );
  if jsonb_array_length(v_tenant_b->'sales') <> 1
     or v_tenant_b->'sales'->0->>'id' is distinct from 'sale-b-01'
     or exists (
       select 1 from jsonb_array_elements(v_tenant_b->'sales') s
       where s->>'id' like 'sale-a-%'
     ) then
    raise exception 'POS_SNAPSHOT_TENANT_SCOPE_MISMATCH';
  end if;

  begin
    perform public.pos_pull_sales_snapshot_v2(
      'tenant-b-key', 'device-b', 'token-b', null, 1, v_reference, v_cursor, null, null
    );
    raise exception 'TEST_CROSS_TENANT_CURSOR_ACCEPTED' using errcode = 'P0001';
  exception when sqlstate '22023' then
    if sqlerrm <> 'TEST_CURSOR_SCOPE_MISMATCH' then raise; end if;
  end;

  begin
    perform public.pos_pull_sales_snapshot_v2(
      'tenant-a-key', 'device-a', 'bad-token', null, 1, null, null, null, null
    );
    raise exception 'TEST_INVALID_AUTH_ACCEPTED' using errcode = 'P0001';
  exception when sqlstate '28000' then
    if sqlerrm <> 'TEST_AUTH_REJECTED' then raise; end if;
  end;

  if (select jsonb_agg(to_jsonb(i) order by i.id) from public.pos_sale_items i) <> v_items_before
     or (select jsonb_agg(to_jsonb(s) order by s.id) from public.pos_sales s) <> v_sales_before
     or (select jsonb_agg(to_jsonb(p) order by p.id) from public.pos_sale_payments p) <> v_payments_before then
    raise exception 'POS_SNAPSHOT_RPC_MODIFIED_COMMERCIAL_ROWS';
  end if;

  insert into pg_temp.pos_sales_snapshot_rpc_evidence(response_name, response) values
    ('tenant-a-page-1', v_page_one),
    ('tenant-a-page-2', v_page_two),
    ('tenant-b-authorized', v_tenant_b);

  if has_function_privilege('anon', 'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure, 'EXECUTE') is not true
     or has_function_privilege('authenticated', 'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure, 'EXECUTE') is not true
     or has_function_privilege('service_role', 'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure, 'EXECUTE') is not true
     or not exists (
       select 1 from pg_proc p
       where p.oid = 'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure
         and p.proowner = 'postgres'::regrole and p.prosecdef
         and p.proconfig @> array['search_path=""']::text[]
     ) then
    raise exception 'POS_SNAPSHOT_RPC_METADATA_CHANGED';
  end if;
end;
$pos_sales_snapshot_serialization_cases$;

select 'POS_SNAPSHOT_RPC_EVIDENCE=' || jsonb_agg(
  jsonb_build_object('response_name', response_name, 'response', response)
  order by response_name
)::text
from pg_temp.pos_sales_snapshot_rpc_evidence;

select 'POS_SNAPSHOT_SQL_CASE_RESULTS=' || jsonb_build_object(
  'postgres_version', current_setting('server_version'),
  'production_rpc_source_md5', md5(replace(pg_get_functiondef(
    'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure
  ), chr(13), '')),
  'production_serializer_source_md5', md5(replace(pg_get_functiondef(
    'private.pos_sale_item_to_jsonb(public.pos_sale_items)'::regprocedure
  ), chr(13), '')),
  'cases', jsonb_build_array(
    'explicit snapshots returned by real RPC',
    'historical nulls do not read the current catalog',
    'post-sale laboratory rename preserves the stored name',
    'pre-existing item fields are unchanged',
    'sales and payments are unchanged',
    'tenant scope and keyset pagination are preserved',
    'RPC owner, SECURITY DEFINER, search_path, and grants are preserved',
    'invalid credentials and cross-tenant cursors are rejected',
    'sale, item, and payment rows remain unchanged'
  ),
  'case_count', 9
)::text;
