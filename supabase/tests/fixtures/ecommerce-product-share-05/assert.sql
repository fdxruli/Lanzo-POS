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

  insert into private.ecommerce_product_share_promotion_reviews(published_product_id, is_approved)
  values ('30000000-0000-4000-8000-000000000002', true);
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
  'stable_codes', true,
  'uuid_and_old_frontend', true,
  'cross_portal_denied', true,
  'pro_and_pharmacy_revalidated', true,
  'eligibility_revocation', true,
  'new_code_unique', true
);
