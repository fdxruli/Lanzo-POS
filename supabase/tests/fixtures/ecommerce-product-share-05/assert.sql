do $share05_backfill_invariants$
declare
  v_changed integer;
  v_before_count integer;
  v_after_count integer;
  v_code_count integer;
  v_admin_before jsonb;
  v_admin_after jsonb;
  v_admin_attributes jsonb;
  v_admin_before_count integer;
  v_admin_after_count integer;
begin
  select count(*) into v_before_count
  from private.fixture_share05_product_snapshot;
  select count(*) into v_after_count
  from public.ecommerce_published_products;
  if v_before_count <> 80 or v_after_count <> v_before_count then
    raise exception 'FIXTURE_PUBLICATION_SNAPSHOT_COUNT_INVALID:%:%', v_before_count, v_after_count;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_product_snapshot before_row
  full join public.ecommerce_published_products current_row using (id)
  where before_row.id is null
     or current_row.id is null
     or (to_jsonb(current_row) - 'share_code') is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'PRODUCT_BACKFILL_CHANGED_PREEXISTING_FIELDS:%', v_changed;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_portal_snapshot before_row
  full join public.ecommerce_portals current_row using (id)
  where before_row.id is null or current_row.id is null
     or to_jsonb(current_row) is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'PORTAL_CATALOG_REVISION_CHANGED_DURING_BACKFILL:%', v_changed;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_recipe_snapshot before_row
  full join public.pos_products current_row
    on current_row.id = before_row.id and current_row.license_id = before_row.license_id
  where before_row.id is null or current_row.id is null
     or to_jsonb(current_row) is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'RECIPE_SOURCE_CHANGED_DURING_BACKFILL:%', v_changed;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_variant_snapshot before_row
  full join public.ecommerce_published_product_variants current_row using (id)
  where before_row.id is null or current_row.id is null
     or to_jsonb(current_row) is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'VARIANT_STOCK_CHANGED_DURING_BACKFILL:%', v_changed;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_approval_snapshot before_row
  full join private.ecommerce_product_share_promotion_reviews current_row using (published_product_id)
  where before_row.published_product_id is null or current_row.published_product_id is null
     or to_jsonb(current_row) is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'PHARMACY_APPROVAL_CHANGED_DURING_BACKFILL:%', v_changed;
  end if;

  select count(*) into v_changed
  from private.fixture_share05_entitlement_snapshot before_row
  full join private.fixture_license_entitlements current_row using (license_id)
  where before_row.license_id is null or current_row.license_id is null
     or to_jsonb(current_row) is distinct from before_row.row_snapshot;
  if v_changed <> 0 then
    raise exception 'COMMERCIAL_CONFIGURATION_CHANGED_DURING_BACKFILL:%', v_changed;
  end if;

  select projection_snapshot into v_admin_before
  from private.fixture_share05_admin_projection_snapshot
  where id = '30000000-0000-4000-8000-000000000001';
  v_admin_after := private.ecommerce_admin_product_jsonb(
    (select product from public.ecommerce_published_products product
     where product.id = '30000000-0000-4000-8000-000000000001')
  );
  select count(*) into v_admin_before_count
  from pg_catalog.jsonb_object_keys(v_admin_before);
  select count(*) into v_admin_after_count
  from pg_catalog.jsonb_object_keys(v_admin_after);
  if v_admin_before_count <> 50 or v_admin_after_count <> 51 then
    raise exception 'ADMIN_PROJECTION_PROPERTY_COUNT_INVALID:%:%',
      v_admin_before_count, v_admin_after_count;
  end if;
  if (v_admin_after - 'shareCode') is distinct from v_admin_before
     or v_admin_after ->> 'shareCode' is distinct from (
       select product.share_code from public.ecommerce_published_products product
       where product.id = '30000000-0000-4000-8000-000000000001'
     ) then
    raise exception 'ADMIN_PROJECTION_CHANGED_BEYOND_SHARE_CODE';
  end if;

  select pg_catalog.to_jsonb(proc) - 'prosrc'
  into v_admin_attributes
  from pg_catalog.pg_proc proc
  where proc.oid = (select function_oid from private.fixture_share05_admin_function_snapshot);
  if v_admin_attributes is distinct from (
    select attribute_snapshot from private.fixture_share05_admin_function_snapshot
  ) then
    raise exception 'ADMIN_FUNCTION_ATTRIBUTES_CHANGED';
  end if;
  if v_admin_attributes -> 'prosecdef' is distinct from 'true'::jsonb
     or v_admin_attributes -> 'proconfig' is distinct from (
       select attribute_snapshot -> 'proconfig'
       from private.fixture_share05_admin_function_snapshot
     ) then
    raise exception 'ADMIN_FUNCTION_SECURITY_DEFINER_OR_SEARCH_PATH_CHANGED';
  end if;

  if (select count(*) from private.fixture_share05_trigger_events) <> 0 then
    raise exception 'ROW_TRIGGERS_EXECUTED_DURING_DDL_BACKFILL:%',
      (select count(*) from private.fixture_share05_trigger_events);
  end if;

  select count(*), count(distinct share_code)
  into v_after_count, v_code_count
  from public.ecommerce_published_products
  where share_code ~ '^[A-Za-z0-9_-]{14}$';
  if v_after_count <> 80 or v_code_count <> 80 then
    raise exception 'SHARE_CODE_BACKFILL_INVALID:%:%', v_after_count, v_code_count;
  end if;

  if (select provolatile
      from pg_catalog.pg_proc
      where oid = 'extensions.gen_random_bytes(integer)'::regprocedure) <> 'v' then
    raise exception 'SHARE_CODE_DEFAULT_IS_NOT_VOLATILE';
  end if;
  if not exists (
    select 1
    from pg_catalog.pg_attribute attribute
    join pg_catalog.pg_class relation on relation.oid = attribute.attrelid
    join pg_catalog.pg_namespace namespace on namespace.oid = relation.relnamespace
    where namespace.nspname = 'public'
      and relation.relname = 'ecommerce_published_products'
      and attribute.attname = 'share_code'
      and attribute.attnotnull
      and pg_catalog.pg_get_expr(
        (select default_row.adbin from pg_catalog.pg_attrdef default_row
         where default_row.adrelid = relation.oid and default_row.adnum = attribute.attnum),
        relation.oid
      ) like '%gen_random_bytes%'
  ) then
    raise exception 'SHARE_CODE_DEFAULT_OR_NOT_NULL_INVALID';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_index index_row
    join pg_catalog.pg_class relation on relation.oid = index_row.indexrelid
    where relation.relname = 'ux_ecommerce_published_products_share_code'
      and index_row.indisunique and index_row.indisvalid
  ) then
    raise exception 'SHARE_CODE_UNIQUE_INDEX_INVALID';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_constraint constraint_row
    where constraint_row.conrelid = 'public.ecommerce_published_products'::regclass
      and constraint_row.conname = 'ecommerce_published_products_share_code_valid'
      and constraint_row.convalidated
  ) then
    raise exception 'SHARE_CODE_FORMAT_CONSTRAINT_NOT_VALIDATED';
  end if;
end;
$share05_backfill_invariants$;

do $share05_fixture$
declare
  v_before_count integer;
  v_after_count integer;
  v_code_count integer;
  v_initial_code text;
  v_pharmacy_code text;
  v_result jsonb;
  v_catalog jsonb;
  v_catalog_item jsonb;
  v_admin jsonb;
begin
  select count(*) into v_before_count from public.ecommerce_published_products;
  if v_before_count <> 80 then
    raise exception 'FIXTURE_EXISTING_PUBLICATION_COUNT_INVALID:%', v_before_count;
  end if;

  select count(*), count(distinct share_code)
  into v_after_count, v_code_count
  from public.ecommerce_published_products
  where share_code ~ '^[A-Za-z0-9_-]{14}$';
  if v_after_count <> v_before_count or v_code_count <> v_before_count then
    raise exception 'SHARE_CODE_BACKFILL_INVALID:%:%', v_after_count, v_code_count;
  end if;

  select share_code into v_initial_code
  from public.ecommerce_published_products
  where id = '30000000-0000-4000-8000-000000000001';
  update public.ecommerce_published_products
  set public_name = 'Producto editado',
      price = 31.50,
      image_url = 'https://assets.example.test/product.png',
      updated_at = now()
  where id = '30000000-0000-4000-8000-000000000001';
  if (select share_code from public.ecommerce_published_products
      where id = '30000000-0000-4000-8000-000000000001') is distinct from v_initial_code then
    raise exception 'SHARE_CODE_CHANGED_AFTER_ORDINARY_EDIT';
  end if;

  v_result := public.ecommerce_get_public_product(
    'tienda-a',
    '30000000-0000-4000-8000-000000000001'
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true
     or v_result -> 'product' ->> 'shareCode' is distinct from v_initial_code
     or not (v_result -> 'product' ?& array['id', 'name', 'publicName', 'price', 'isPublished', 'sharingAvailable', 'shareRevision'])
     or v_result -> 'product' ->> 'name' is distinct from 'Producto editado' then
    raise exception 'UUID_READ_OR_OLD_FRONTEND_CONTRACT_INVALID:%', v_result;
  end if;

  v_admin := private.ecommerce_admin_product_jsonb(
    (select pp from public.ecommerce_published_products pp
     where pp.id = '30000000-0000-4000-8000-000000000001')
  );
  if v_admin ->> 'shareCode' is distinct from v_initial_code
     or not (v_admin ?& array['id', 'publicName', 'price', 'sharingAvailable', 'sharePromotionRevision']) then
    raise exception 'ADMIN_PROJECTION_COMPATIBILITY_INVALID:%', v_admin;
  end if;

  v_catalog := public.ecommerce_get_catalog_with_sharing('tienda-a', 100, 0, null);
  select item.value into v_catalog_item
  from jsonb_array_elements(v_catalog -> 'items') as item(value)
  where item.value ->> 'id' = '30000000-0000-4000-8000-000000000001';
  if v_catalog_item is null
     or v_catalog_item ->> 'shareCode' is distinct from v_initial_code
     or (v_catalog_item ->> 'sharingAvailable')::boolean is not true
     or not (v_catalog_item ?& array['id', 'name', 'price', 'isPublished']) then
    raise exception 'CATALOG_ALIAS_OR_OLD_FRONTEND_CONTRACT_INVALID:%', v_catalog_item;
  end if;

  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_initial_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not true
     or v_result -> 'product' ->> 'shareCode' is distinct from v_initial_code then
    raise exception 'SHORT_ALIAS_RESOLUTION_INVALID:%', v_result;
  end if;

  v_result := public.ecommerce_get_public_product_by_share_code('tienda-b', v_initial_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false
     or v_result ->> 'error' is distinct from 'ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE' then
    raise exception 'CROSS_PORTAL_ALIAS_WAS_ACCEPTED:%', v_result;
  end if;

  update private.fixture_license_entitlements
  set is_entitled = false
  where license_id = '20000000-0000-4000-8000-000000000001';
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_initial_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false then
    raise exception 'PRO_REVOCATION_WAS_NOT_REVALIDATED:%', v_result;
  end if;
  update private.fixture_license_entitlements
  set is_entitled = true
  where license_id = '20000000-0000-4000-8000-000000000001';

  select share_code into v_pharmacy_code
  from public.ecommerce_published_products
  where id = '30000000-0000-4000-8000-000000000002';
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_pharmacy_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false then
    raise exception 'UNAPPROVED_PHARMACY_PRODUCT_WAS_ACCEPTED:%', v_result;
  end if;

  update private.ecommerce_product_share_promotion_reviews
  set is_approved = true, updated_at = now()
  where published_product_id = '30000000-0000-4000-8000-000000000002';
  if not found then
    raise exception 'PHARMACY_APPROVAL_FIXTURE_ROW_MISSING';
  end if;
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_pharmacy_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'APPROVED_PHARMACY_PRODUCT_DID_NOT_RESOLVE:%', v_result;
  end if;

  update private.ecommerce_product_share_promotion_reviews
  set is_approved = false, updated_at = now()
  where published_product_id = '30000000-0000-4000-8000-000000000002';
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_pharmacy_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false then
    raise exception 'PHARMACY_APPROVAL_REVOCATION_WAS_NOT_REVALIDATED:%', v_result;
  end if;

  update public.ecommerce_published_products
  set share_eligible = false
  where id = '30000000-0000-4000-8000-000000000001';
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_initial_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false then
    raise exception 'ELIGIBILITY_REVOCATION_WAS_NOT_REVALIDATED:%', v_result;
  end if;
  update public.ecommerce_published_products
  set share_eligible = true, is_published = false
  where id = '30000000-0000-4000-8000-000000000001';
  v_result := public.ecommerce_get_public_product_by_share_code('tienda-a', v_initial_code);
  if coalesce((v_result ->> 'success')::boolean, false) is not false then
    raise exception 'PUBLICATION_REVOCATION_WAS_NOT_REVALIDATED:%', v_result;
  end if;

  select count(*) into v_after_count from public.ecommerce_published_products;
  if v_after_count <> v_before_count then
    raise exception 'EXISTING_PUBLICATION_COUNT_CHANGED:%:%', v_before_count, v_after_count;
  end if;

  insert into public.ecommerce_published_products(
    id, portal_id, license_id, public_name, price
  )
  values (
    '30000000-0000-4000-8000-000000000081',
    '10000000-0000-4000-8000-000000000001',
    '20000000-0000-4000-8000-000000000001',
    'Producto nuevo', 12.00
  );
  if (select share_code from public.ecommerce_published_products
      where id = '30000000-0000-4000-8000-000000000081') !~ '^[A-Za-z0-9_-]{14}$' then
    raise exception 'NEW_PRODUCT_DEFAULT_ALIAS_INVALID';
  end if;
  if (select count(distinct share_code) from public.ecommerce_published_products) <> 81 then
    raise exception 'NEW_PRODUCT_ALIAS_COLLISION';
  end if;
end;
$share05_fixture$;

select jsonb_build_object(
  'status', 'PASS',
  'existing_publications_backfilled', 80,
  'admin_projection_before_properties', 50,
  'admin_projection_after_properties', 51,
  'admin_projection_preserved_except_share_code', true,
  'admin_function_attributes_preserved', true,
  'publication_fields_changed_except_share_code', 0,
  'row_update_triggers_during_backfill', 0,
  'portal_revision_source_variant_approval_and_entitlement_snapshots_unchanged', true,
  'stable_codes', true,
  'uuid_and_old_frontend', true,
  'cross_portal_denied', true,
  'pro_and_pharmacy_revalidated', true,
  'eligibility_revocation', true,
  'new_code_unique', true
);
