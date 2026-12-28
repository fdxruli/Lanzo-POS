begin;

insert into public.pos_categories (id, license_id, name, name_key)
values
  ('loy-excl-cat-active', '00000000-0000-0000-0000-000000000001', 'Exclusiones categoria activa', 'exclusiones categoria activa'),
  ('loy-excl-cat-archived', '00000000-0000-0000-0000-000000000001', 'Exclusiones categoria archivada', 'exclusiones categoria archivada'),
  ('loy-excl-cat-other', '00000000-0000-0000-0000-000000000002', 'Categoría de otra licencia', 'categoria de otra licencia'),
  (repeat('c', 257), '00000000-0000-0000-0000-000000000001', 'Categoría LOY filtro largo 759', 'categoria loy filtro largo 759')
on conflict (id) do nothing;
update public.pos_categories set is_active = false, deleted_at = clock_timestamp()
where id = 'loy-excl-cat-archived' and license_id = '00000000-0000-0000-0000-000000000001';

insert into public.pos_laboratories (id, license_id, name, name_key)
values
  ('loy-excl-lab-active', '00000000-0000-0000-0000-000000000001', 'Laboratorios Prismex', 'prismex'),
  ('loy-excl-lab-archived', '00000000-0000-0000-0000-000000000001', 'Laboratorios Archivados', 'archivados'),
  ('loy-excl-lab-other', '00000000-0000-0000-0000-000000000002', 'Laboratorio de otra licencia', 'de otra licencia'),
  (repeat('l', 257), '00000000-0000-0000-0000-000000000001',
    'Laboratorios LOY Filtro Largo 759 Reaudit', 'loy filtro largo 759 reaudit')
on conflict (id) do nothing;
update public.pos_laboratories set is_active = false, deleted_at = clock_timestamp()
where id = 'loy-excl-lab-archived' and license_id = '00000000-0000-0000-0000-000000000001';

insert into public.pos_products (
  id, license_id, category_id, name, name_key, barcode, barcode_key, sku, sku_key,
  active_substance, presentation, laboratory, laboratory_id, requires_prescription, prescription_type
)
values
  ('loy-excl-product-active', '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-active',
    'Ácido acetilsalicílico de prueba', 'acido acetilsalicilico de prueba', '7501234567890', '7501234567890',
    'SKU-ACIDO-01', 'sku-acido-01', 'Ácido acetilsalicílico', 'Tabletas 500 mg', 'LAB. Nombre histórico',
    'loy-excl-lab-active', false, 'otc'),
  ('loy-excl-product-archived', '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-active',
    'Producto archivado LOY', 'producto archivado loy', null, null, null, null,
    null, null, null, null, false, 'otc'),
  ('loy-excl-product-other', '00000000-0000-0000-0000-000000000002', null,
    'Producto de otra licencia LOY', 'producto de otra licencia loy', null, null, null, null,
    null, null, null, null, false, 'otc')
on conflict (id) do nothing;
update public.pos_products set is_active = false, deleted_at = clock_timestamp()
where id = 'loy-excl-product-archived' and license_id = '00000000-0000-0000-0000-000000000001';

insert into public.pos_products (id, license_id, name, name_key, requires_prescription, prescription_type)
values
  ('loy-excl-product-long-' || repeat('a', 300), '00000000-0000-0000-0000-000000000001',
    left('LOY-LONG-CURSOR-' || repeat('x', 300), 257), lower(left('LOY-LONG-CURSOR-' || repeat('x', 300), 257)), false, 'otc'),
  ('loy-excl-product-long-' || repeat('b', 300), '00000000-0000-0000-0000-000000000001',
    left('LOY-LONG-CURSOR-' || repeat('x', 300), 257), lower(left('LOY-LONG-CURSOR-' || repeat('x', 300), 257)), false, 'otc')
on conflict (id) do nothing;

-- Long filter IDs are valid PostgreSQL text keys. Distractors prove both IDs
-- and status are applied before keyset LIMIT; the two Z rows exercise continuation.
insert into public.pos_products (
  id, license_id, category_id, name, name_key, laboratory, laboratory_id,
  requires_prescription, prescription_type
)
values
  ('loy-long-filter-category-mismatch', '00000000-0000-0000-0000-000000000001',
    'loy-excl-cat-active', 'LOY-LONG-FILTER-A-CATEGORY', 'loy-long-filter-a-category',
    'Laboratorios LOY Filtro Largo 759 Reaudit', repeat('l', 257), false, 'otc'),
  ('loy-long-filter-laboratory-mismatch', '00000000-0000-0000-0000-000000000001',
    repeat('c', 257), 'LOY-LONG-FILTER-A-LABORATORY', 'loy-long-filter-a-laboratory',
    'Laboratorios Prismex', 'loy-excl-lab-active', false, 'otc'),
  ('loy-long-filter-archived', '00000000-0000-0000-0000-000000000001',
    repeat('c', 257), 'LOY-LONG-FILTER-A-ARCHIVED', 'loy-long-filter-a-archived',
    'Laboratorios LOY Filtro Largo 759 Reaudit', repeat('l', 257), false, 'otc'),
  ('loy-long-filter-z-001', '00000000-0000-0000-0000-000000000001',
    repeat('c', 257), 'LOY-LONG-FILTER-Z-001', 'loy-long-filter-z-001',
    'Laboratorios LOY Filtro Largo 759 Reaudit', repeat('l', 257), false, 'otc'),
  ('loy-long-filter-z-002', '00000000-0000-0000-0000-000000000001',
    repeat('c', 257), 'LOY-LONG-FILTER-Z-002', 'loy-long-filter-z-002',
    'Laboratorios LOY Filtro Largo 759 Reaudit', repeat('l', 257), false, 'otc')
on conflict (id) do nothing;
update public.pos_products set is_active = false, deleted_at = clock_timestamp()
where license_id = '00000000-0000-0000-0000-000000000001'
  and id = 'loy-long-filter-archived';

insert into public.pos_products (id, license_id, category_id, name, name_key)
select 'loy-bulk-' || lpad(n::text, 4, '0'), '00000000-0000-0000-0000-000000000001',
  'loy-excl-cat-active', 'LOY-BULK-' || lpad(n::text, 4, '0') || ' producto de prueba',
  'loy-bulk-' || lpad(n::text, 4, '0') || ' producto de prueba'
from generate_series(1, 525) n
on conflict (id) do nothing;

-- A-filter rows sort before Z-filter rows. A correct SQL filter must remove
-- the first group before LIMIT, otherwise the first filtered page is empty.
insert into public.pos_products (
  id, license_id, category_id, name, name_key, laboratory, laboratory_id,
  requires_prescription, prescription_type
)
select 'loy-filter-category-a-' || lpad(n::text, 3, '0'),
  '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-archived',
  'LOY-FILTER-CATEGORY-A-' || lpad(n::text, 3, '0'),
  lower('LOY-FILTER-CATEGORY-A-' || lpad(n::text, 3, '0')),
  'Laboratorios Prismex', 'loy-excl-lab-active', false, 'otc'
from generate_series(1, 30) n
on conflict (id) do nothing;
update public.pos_products set is_active = false, deleted_at = clock_timestamp()
where license_id = '00000000-0000-0000-0000-000000000001'
  and id like 'loy-filter-category-a-%';
insert into public.pos_products (
  id, license_id, category_id, name, name_key, laboratory, laboratory_id,
  requires_prescription, prescription_type
)
select 'loy-filter-category-z-' || lpad(n::text, 3, '0'),
  '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-active',
  'LOY-FILTER-CATEGORY-Z-' || lpad(n::text, 3, '0'),
  lower('LOY-FILTER-CATEGORY-Z-' || lpad(n::text, 3, '0')),
  'Laboratorios Prismex', 'loy-excl-lab-active', false, 'otc'
from generate_series(1, 30) n
on conflict (id) do nothing;
insert into public.pos_products (
  id, license_id, category_id, name, name_key, laboratory, laboratory_id,
  requires_prescription, prescription_type
)
select 'loy-filter-lab-a-' || lpad(n::text, 3, '0'),
  '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-active',
  'LOY-FILTER-LAB-A-' || lpad(n::text, 3, '0'),
  lower('LOY-FILTER-LAB-A-' || lpad(n::text, 3, '0')),
  'Laboratorios Archivados', 'loy-excl-lab-archived', false, 'otc'
from generate_series(1, 30) n
on conflict (id) do nothing;
insert into public.pos_products (
  id, license_id, category_id, name, name_key, laboratory, laboratory_id,
  requires_prescription, prescription_type
)
select 'loy-filter-lab-z-' || lpad(n::text, 3, '0'),
  '00000000-0000-0000-0000-000000000001', 'loy-excl-cat-active',
  'LOY-FILTER-LAB-Z-' || lpad(n::text, 3, '0'),
  lower('LOY-FILTER-LAB-Z-' || lpad(n::text, 3, '0')),
  'Laboratorios Prismex', 'loy-excl-lab-active', false, 'otc'
from generate_series(1, 30) n
on conflict (id) do nothing;

do $catalog$
declare
  v_response jsonb;
  v_page jsonb;
  v_cursor jsonb := null;
  v_seen text[] := array[]::text[];
  v_count integer := 0;
  v_turn integer := 0;
  v_item jsonb;
  v_long_id text := 'loy-unknown-historical-' || repeat('x', 300);
  v_long_category_id text := repeat('c', 257);
  v_long_laboratory_id text := repeat('l', 257);
  v_cursor_scope jsonb;
  v_bad_cursor jsonb;
begin
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'ACIDO acetilsalicilico', 25, null);
  if v_response->>'success' <> 'true' or jsonb_array_length(v_response->'items') <> 1
     or v_response #>> '{items,0,id}' <> 'loy-excl-product-active'
     or v_response #>> '{items,0,status}' <> 'active'
     or v_response #>> '{items,0,category,id}' <> 'loy-excl-cat-active'
     or v_response #>> '{items,0,laboratory,id}' <> 'loy-excl-lab-active'
     or v_response #>> '{items,0,laboratory,name}' <> 'Laboratorios Prismex'
     or (v_response->'items'->0) ?| array['price','cost','stock','committed_stock'] then
    raise exception 'LOY_EXCLUSION_NAME_SEARCH_CONTRACT_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', '7501234567890', 25, null);
  if jsonb_array_length(v_response->'items') <> 1 or v_response #>> '{items,0,id}' <> 'loy-excl-product-active' then
    raise exception 'LOY_EXCLUSION_BARCODE_SEARCH_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'SKU-ACIDO', 25, null);
  if jsonb_array_length(v_response->'items') <> 1 or v_response #>> '{items,0,id}' <> 'loy-excl-product-active' then
    raise exception 'LOY_EXCLUSION_SKU_SEARCH_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'category', 'CATEGORIA ACTIVA', 25, null);
  if jsonb_array_length(v_response->'items') <> 1 or v_response #>> '{items,0,id}' <> 'loy-excl-cat-active' then
    raise exception 'LOY_EXCLUSION_CATEGORY_SEARCH_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'laboratory', 'nombre historico', 25, null);
  if jsonb_array_length(v_response->'items') <> 1
     or v_response #>> '{items,0,id}' <> 'loy-excl-lab-active'
     or v_response #>> '{items,0,matched_alias}' <> 'LAB. Nombre histórico' then
    raise exception 'LOY_EXCLUSION_VERIFIED_LEGACY_LAB_ALIAS_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'no existe', 25, null);
  if jsonb_array_length(v_response->'items') <> 0 or v_response->>'has_more' <> 'false' then
    raise exception 'LOY_EXCLUSION_EMPTY_SEARCH_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'Producto de otra licencia LOY', 25, null);
  if jsonb_array_length(v_response->'items') <> 0 then
    raise exception 'LOY_EXCLUSION_SEARCH_CROSSED_TENANT: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'category', 'otra licencia', 25, null);
  if jsonb_array_length(v_response->'items') <> 0 then
    raise exception 'LOY_EXCLUSION_CATEGORY_SEARCH_CROSSED_TENANT: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'laboratory', 'otra licencia', 25, null);
  if jsonb_array_length(v_response->'items') <> 0 then
    raise exception 'LOY_EXCLUSION_LAB_SEARCH_CROSSED_TENANT: %', v_response;
  end if;

  -- Individual category filter runs in SQL before page size is applied.
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-CATEGORY-', 10, null, 'loy-excl-cat-active', null, null);
  if jsonb_array_length(v_response->'items') <> 10 or v_response->>'has_more' <> 'true'
     or v_response #>> '{items,0,id}' <> 'loy-filter-category-z-001' then
    raise exception 'LOY_EXCLUSION_CATEGORY_FILTER_NOT_APPLIED_BEFORE_LIMIT: %', v_response;
  end if;
  -- Individual laboratory and combined category/laboratory/status filters.
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-LAB-', 10, null, null, 'loy-excl-lab-active', null);
  if jsonb_array_length(v_response->'items') <> 10 or v_response->>'has_more' <> 'true'
     or v_response #>> '{items,0,id}' <> 'loy-filter-lab-z-001' then
    raise exception 'LOY_EXCLUSION_LAB_FILTER_NOT_APPLIED_BEFORE_LIMIT: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-CATEGORY-', 10, null,
    'loy-excl-cat-active', 'loy-excl-lab-active', 'active');
  if jsonb_array_length(v_response->'items') <> 10 or v_response->>'has_more' <> 'true'
     or v_response #>> '{items,0,id}' <> 'loy-filter-category-z-001' then
    raise exception 'LOY_EXCLUSION_COMBINED_FILTER_FAILED: %', v_response;
  end if;
  v_cursor := v_response->'next_cursor';
  v_page := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-CATEGORY-', 10, v_cursor,
    'loy-excl-cat-active', 'loy-excl-lab-active', 'active');
  if jsonb_array_length(v_page->'items') <> 10
     or v_page #>> '{items,0,id}' <> 'loy-filter-category-z-011' then
    raise exception 'LOY_EXCLUSION_FILTERED_CURSOR_CONTINUATION_FAILED: %', v_page;
  end if;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-FILTER-CATEGORY-', 10, v_cursor,
      'loy-excl-cat-archived', 'loy-excl-lab-active', 'active');
    raise exception 'LOY_EXCLUSION_CHANGED_FILTER_REUSED_CURSOR';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-FILTER-CATEGORY-', 10,
      '{"sort_name":"legacy","id":"legacy-id"}'::jsonb);
    raise exception 'LOY_EXCLUSION_UNSCOPED_CURSOR_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID' then raise; end if;
  end;
  -- Every cursor position property is required even when its scope is valid.
  v_cursor_scope := jsonb_build_object(
    'entity_type', 'product', 'query', 'LOY-FILTER-CATEGORY-',
    'category_id', null, 'laboratory_id', null, 'status', null);
  for v_bad_cursor in
    select value from jsonb_array_elements(jsonb_build_array(
      jsonb_build_object('sort_name', 'legacy', 'scope', v_cursor_scope),
      jsonb_build_object('id', 'legacy-id', 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', null, 'id', 'legacy-id', 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', 'legacy', 'id', null, 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', '', 'id', 'legacy-id', 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', 'legacy', 'id', '', 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', 7, 'id', 'legacy-id', 'scope', v_cursor_scope),
      jsonb_build_object('sort_name', 'legacy', 'id', 7, 'scope', v_cursor_scope)
    )) as invalid_cursors(value)
  loop
    begin
      perform public.pos_loyalty_search_exclusion_catalog_v1(
        'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
        'product', 'LOY-FILTER-CATEGORY-', 10, v_bad_cursor);
      raise exception 'LOY_EXCLUSION_INCOMPLETE_CURSOR_ACCEPTED: %', v_bad_cursor;
    exception when raise_exception then
      if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID' then raise; end if;
    end;
  end loop;

  -- 257-byte category and laboratory IDs remain intact through a filtered
  -- keyset page. Distractors also prove both filters and status run before LIMIT.
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-LONG-FILTER-', 1, null,
    v_long_category_id, v_long_laboratory_id, 'active');
  if jsonb_array_length(v_response->'items') <> 1 or v_response->>'has_more' is distinct from 'true'
     or v_response #>> '{items,0,id}' is distinct from 'loy-long-filter-z-001'
     or v_response #>> '{items,0,category,id}' is distinct from v_long_category_id
     or v_response #>> '{items,0,laboratory,id}' is distinct from v_long_laboratory_id
     or v_response #>> '{next_cursor,scope,category_id}' is distinct from v_long_category_id
     or v_response #>> '{next_cursor,scope,laboratory_id}' is distinct from v_long_laboratory_id then
    raise exception 'LOY_EXCLUSION_LONG_FILTER_FIRST_PAGE_FAILED: %', v_response;
  end if;
  v_cursor := v_response->'next_cursor';
  v_page := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-LONG-FILTER-', 1, v_cursor,
    v_long_category_id, v_long_laboratory_id, 'active');
  if jsonb_array_length(v_page->'items') <> 1 or v_page->>'has_more' is distinct from 'false'
     or v_page #>> '{items,0,id}' is distinct from 'loy-long-filter-z-002'
     or v_page #>> '{items,0,id}' = v_response #>> '{items,0,id}' then
    raise exception 'LOY_EXCLUSION_LONG_FILTER_CURSOR_CONTINUATION_FAILED: %', v_page;
  end if;

  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, repeat('n', 257), null, null);
    raise exception 'LOY_EXCLUSION_UNKNOWN_LONG_CATEGORY_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, null, repeat('n', 257), null);
    raise exception 'LOY_EXCLUSION_UNKNOWN_LONG_LAB_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, repeat('x', 2049), null, null);
    raise exception 'LOY_EXCLUSION_OVERSIZED_CATEGORY_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, null, repeat('x', 2049), null);
    raise exception 'LOY_EXCLUSION_OVERSIZED_LAB_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, '', null, null);
    raise exception 'LOY_EXCLUSION_EMPTY_CATEGORY_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-LONG-FILTER-', 1, null, null, ' ', null);
    raise exception 'LOY_EXCLUSION_WHITESPACE_LAB_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' then raise; end if;
  end;

  -- Names and IDs are PostgreSQL text. A full 257-character sort key and a
  -- 300-character catalog ID must survive keyset continuation unchanged.
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-LONG-CURSOR-', 1, null);
  if jsonb_array_length(v_response->'items') <> 1 or v_response->>'has_more' <> 'true'
     or char_length(v_response #>> '{next_cursor,sort_name}') is distinct from 257
     or v_response #>> '{next_cursor,id}' is null
     or char_length(v_response #>> '{next_cursor,id}') <= 256 then
    raise exception 'LOY_EXCLUSION_LONG_CURSOR_EMISSION_FAILED: %', v_response;
  end if;
  v_cursor := v_response->'next_cursor';
  v_page := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-LONG-CURSOR-', 1, v_cursor);
  if jsonb_array_length(v_page->'items') <> 1
     or v_page #>> '{items,0,id}' is not distinct from v_response #>> '{items,0,id}' then
    raise exception 'LOY_EXCLUSION_LONG_CURSOR_CONTINUATION_FAILED: %', v_page;
  end if;

  -- State filters work for each entity type and preserve the legacy no-filter call.
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'Producto archivado LOY', 25, null, null, null, 'archived');
  if jsonb_array_length(v_response->'items') <> 1
     or v_response #>> '{items,0,id}' <> 'loy-excl-product-archived' then
    raise exception 'LOY_EXCLUSION_PRODUCT_STATUS_FILTER_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-CATEGORY-', 10, null, null, null, 'active');
  if jsonb_array_length(v_response->'items') <> 10 or v_response->>'has_more' <> 'true'
     or v_response #>> '{items,0,id}' <> 'loy-filter-category-z-001' then
    raise exception 'LOY_EXCLUSION_STATUS_FILTER_NOT_APPLIED_BEFORE_LIMIT: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'category', 'CATEGORIA ARCHIVADA', 25, null, null, null, 'archived');
  if jsonb_array_length(v_response->'items') <> 1
     or v_response #>> '{items,0,id}' <> 'loy-excl-cat-archived' then
    raise exception 'LOY_EXCLUSION_CATEGORY_STATUS_FILTER_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'laboratory', 'LABORATORIOS ARCHIVADOS', 25, null, null, null, 'archived');
  if jsonb_array_length(v_response->'items') <> 1
     or v_response #>> '{items,0,id}' <> 'loy-excl-lab-archived' then
    raise exception 'LOY_EXCLUSION_LAB_STATUS_FILTER_FAILED: %', v_response;
  end if;
  v_response := public.pos_loyalty_search_exclusion_catalog_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    'product', 'LOY-FILTER-CATEGORY-', 10, null);
  if jsonb_array_length(v_response->'items') <> 10
     or v_response #>> '{items,0,id}' <> 'loy-filter-category-a-001' then
    raise exception 'LOY_EXCLUSION_NO_FILTER_COMPATIBILITY_FAILED: %', v_response;
  end if;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-FILTER-CATEGORY-', 10, null, 'loy-excl-cat-other', null, null);
    raise exception 'LOY_EXCLUSION_CROSS_TENANT_CATEGORY_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-FILTER-LAB-', 10, null, null, 'loy-excl-lab-other', null);
    raise exception 'LOY_EXCLUSION_CROSS_TENANT_LAB_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'category', 'CATEGORIA ACTIVA', 10, null, 'loy-excl-cat-active', null, null);
    raise exception 'LOY_EXCLUSION_INCOMPATIBLE_FILTER_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID' then raise; end if;
  end;

  -- The filtered cursor above belongs to a different query and must not leak
  -- into the independent unfiltered large-catalog pagination check.
  v_cursor := null;
  while true loop
    v_turn := v_turn + 1;
    if v_turn > 20 then raise exception 'LOY_EXCLUSION_CURSOR_DID_NOT_TERMINATE'; end if;
    v_page := public.pos_loyalty_search_exclusion_catalog_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
      'product', 'LOY-BULK-', 50, v_cursor);
    if jsonb_array_length(v_page->'items') > 50 then raise exception 'LOY_EXCLUSION_PAGE_LIMIT_EXCEEDED'; end if;
    for v_item in select value from jsonb_array_elements(v_page->'items') loop
      if v_item->>'id' = any(v_seen) then raise exception 'LOY_EXCLUSION_CURSOR_DUPLICATED_ID'; end if;
      v_seen := array_append(v_seen, v_item->>'id');
      v_count := v_count + 1;
    end loop;
    exit when v_page->>'has_more' = 'false';
    v_cursor := v_page->'next_cursor';
    if v_cursor is null or jsonb_typeof(v_cursor) <> 'object' then raise exception 'LOY_EXCLUSION_CURSOR_MISSING'; end if;
  end loop;
  if v_count <> 525 or cardinality(v_seen) <> 525 then
    raise exception 'LOY_EXCLUSION_LARGE_CATALOG_PAGINATION_FAILED: % rows', v_count;
  end if;

  v_response := public.pos_loyalty_resolve_exclusions_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    jsonb_build_object(
      'excluded_product_ids', jsonb_build_array(
        'loy-excl-product-archived', 'loy-excl-product-other', 'loy-unknown-historical',
        v_long_id, 'loy-unknown-normal'),
      'excluded_category_ids', jsonb_build_array('loy-excl-cat-archived'),
      'excluded_laboratory_ids', jsonb_build_array('loy-excl-lab-archived')));
  if v_response #>> '{items_by_type,excluded_product_ids,0,status}' <> 'archived'
     or v_response #>> '{items_by_type,excluded_product_ids,1,status}' <> 'unknown'
     or v_response #>> '{items_by_type,excluded_product_ids,1,name}' is not null
     or v_response #>> '{items_by_type,excluded_product_ids,2,status}' <> 'unknown'
     or v_response #>> '{items_by_type,excluded_product_ids,3,id}' <> v_long_id
     or v_response #>> '{items_by_type,excluded_product_ids,3,status}' <> 'unknown'
     or v_response #>> '{items_by_type,excluded_product_ids,3,name}' is not null
     or v_response #>> '{items_by_type,excluded_product_ids,4,id}' <> 'loy-unknown-normal'
     or v_response #>> '{items_by_type,excluded_category_ids,0,status}' <> 'archived'
     or v_response #>> '{items_by_type,excluded_laboratory_ids,0,status}' <> 'archived' then
    raise exception 'LOY_EXCLUSION_HISTORICAL_RESOLUTION_FAILED: %', v_response;
  end if;
end;
$catalog$;

do $policy$
declare
  v_policy jsonb;
  v_result jsonb;
  v_version integer;
  v_policy_count integer;
  v_bulk_ids jsonb;
begin
  v_policy := (public.pos_loyalty_get_program_policy_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session')->'policy');
  v_policy := jsonb_set(v_policy, '{excluded_product_ids}', '["loy-excl-product-active"]'::jsonb);
  v_policy := jsonb_set(v_policy, '{excluded_category_ids}', '["loy-excl-cat-active"]'::jsonb);
  v_policy := jsonb_set(v_policy, '{excluded_laboratory_ids}', '["loy-excl-lab-active"]'::jsonb);
  v_result := public.pos_loyalty_save_program_policy_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', 1, v_policy);
  if v_result->>'success' <> 'true' or v_result->>'policy_version' <> '2' then
    raise exception 'LOY_EXCLUSION_VALID_ADD_SAVE_FAILED: %', v_result;
  end if;

  update public.pos_products set is_active = false, deleted_at = clock_timestamp()
  where id = 'loy-excl-product-active' and license_id = '00000000-0000-0000-0000-000000000001';
  update public.pos_categories set is_active = false, deleted_at = clock_timestamp()
  where id = 'loy-excl-cat-active' and license_id = '00000000-0000-0000-0000-000000000001';
  update public.pos_laboratories set is_active = false, deleted_at = clock_timestamp()
  where id = 'loy-excl-lab-active' and license_id = '00000000-0000-0000-0000-000000000001';
  -- Simulate an already persisted legacy string: save must retain it without
  -- pretending that a currently unknown identity was newly verified.
  update private.pos_loyalty_program_policies
  set policy = jsonb_set(policy, '{excluded_product_ids}',
    (policy->'excluded_product_ids') || jsonb_build_array(
      'loy-unknown-historical', 'loy-unknown-historical-long-' || repeat('x', 300)))
  where license_id = '00000000-0000-0000-0000-000000000001'
    and version = 2 and program_id = (select id from private.pos_loyalty_programs
      where license_id = '00000000-0000-0000-0000-000000000001' and program_key = 'pharmacy.wallet');
  v_policy := (public.pos_loyalty_get_program_policy_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session')->'policy');
  v_policy := jsonb_set(v_policy, '{monthly_budget}', '10'::jsonb);
  v_result := public.pos_loyalty_save_program_policy_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', 2, v_policy);
  if v_result->>'success' <> 'true'
     or v_result #>> '{policy,excluded_product_ids,1}' <> 'loy-unknown-historical'
     or v_result #>> '{policy,excluded_product_ids,2}' <> ('loy-unknown-historical-long-' || repeat('x', 300)) then
    raise exception 'LOY_EXCLUSION_LEGACY_SAVE_COMPATIBILITY_FAILED: %', v_result;
  end if;

  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_product_ids}',
    (v_policy->'excluded_product_ids') || '["loy-does-not-exist"]'::jsonb);
  select current_policy_version into v_version from private.pos_loyalty_programs
  where license_id = '00000000-0000-0000-0000-000000000001' and program_key = 'pharmacy.wallet';
  select count(*) into v_policy_count from private.pos_loyalty_program_policies
  where license_id = '00000000-0000-0000-0000-000000000001';
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_UNKNOWN_ID_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_REFERENCE_INVALID' then raise; end if;
  end;
  if (select current_policy_version from private.pos_loyalty_programs
      where license_id = '00000000-0000-0000-0000-000000000001' and program_key = 'pharmacy.wallet') <> v_version
     or (select count(*) from private.pos_loyalty_program_policies
      where license_id = '00000000-0000-0000-0000-000000000001') <> v_policy_count then
    raise exception 'LOY_EXCLUSION_REJECTED_SAVE_WROTE_PARTIAL_POLICY';
  end if;

  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_product_ids}',
    (v_policy->'excluded_product_ids') || '["loy-excl-product-other"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_CROSS_TENANT_ID_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_REFERENCE_INVALID' then raise; end if;
  end;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_category_ids}',
    (v_policy->'excluded_category_ids') || '["loy-excl-cat-archived"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_ARCHIVED_ID_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_REFERENCE_INVALID' then raise; end if;
  end;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_category_ids}',
    (v_policy->'excluded_category_ids') || '["loy-excl-cat-other"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_CROSS_TENANT_CATEGORY_ID_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_REFERENCE_INVALID' then raise; end if;
  end;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_laboratory_ids}',
    (v_policy->'excluded_laboratory_ids') || '["loy-excl-lab-other"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_CROSS_TENANT_LAB_ID_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_REFERENCE_INVALID' then raise; end if;
  end;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_laboratory_ids}',
    (v_policy->'excluded_laboratory_ids') || '["loy-excl-lab-active","loy-excl-lab-active"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
    raise exception 'LOY_EXCLUSION_DUPLICATE_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_EXCLUSION_DUPLICATE' then raise; end if;
  end;
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version - 1, v_result->'policy');
    raise exception 'LOY_EXCLUSION_STALE_VERSION_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_POLICY_VERSION_CONFLICT' then raise; end if;
  end;

  select jsonb_agg('loy-bulk-' || lpad(n::text, 4, '0') order by n) into v_bulk_ids from generate_series(1, 500) n;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_product_ids}', v_bulk_ids);
  v_result := public.pos_loyalty_save_program_policy_v1(
    'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', v_version, v_policy);
  if v_result->>'success' <> 'true' or jsonb_array_length(v_result #> '{policy,excluded_product_ids}') <> 500 then
    raise exception 'LOY_EXCLUSION_500_BOUNDARY_FAILED: %', v_result;
  end if;
  v_policy := v_result->'policy';
  v_policy := jsonb_set(v_policy, '{excluded_product_ids}',
    (v_policy->'excluded_product_ids') || '["loy-bulk-0501"]'::jsonb);
  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-a', 'lab-device-a', 'lab-device-token-a', 'lab-admin-session', (v_result->>'policy_version')::integer, v_policy);
    raise exception 'LOY_EXCLUSION_501_BOUNDARY_WAS_ACCEPTED';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_POLICY_EXCLUSIONS_INVALID' then raise; end if;
  end;
end;
$policy$;

rollback;
