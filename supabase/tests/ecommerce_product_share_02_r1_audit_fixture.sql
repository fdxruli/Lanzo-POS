-- Executable, rollback-only fixture for ECOM-PRODUCT-SHARE-02-R1.
-- Run only after applying the candidate migration to an isolated PostgreSQL 17
-- database. All tenant, device, portal, POS and publication rows are synthetic.
-- Two admin devices replay one stale promotion revision to exercise the
-- optimistic concurrency boundary; this is a deterministic two-device race.

begin;

do $test$
declare
  v_license_id uuid := extensions.gen_random_uuid();
  v_device_a uuid := extensions.gen_random_uuid();
  v_device_b uuid := extensions.gen_random_uuid();
  v_portal_id uuid := extensions.gen_random_uuid();
  v_product_id uuid := extensions.gen_random_uuid();
  v_restricted_product_id uuid := extensions.gen_random_uuid();
  v_unknown_product_id uuid := extensions.gen_random_uuid();
  v_source_id text := 'ecom-share-r1-' || extensions.gen_random_uuid()::text;
  v_restricted_source_id text := 'ecom-share-r1-restricted-' || extensions.gen_random_uuid()::text;
  v_unknown_source_id text := 'ecom-share-r1-unknown-' || extensions.gen_random_uuid()::text;
  v_license_key text := 'ECOM-SHARE-R1-' || extensions.gen_random_uuid()::text;
  v_device_a_fingerprint text := 'share-r1-device-a-' || extensions.gen_random_uuid()::text;
  v_device_b_fingerprint text := 'share-r1-device-b-' || extensions.gen_random_uuid()::text;
  v_device_a_token text := pg_catalog.encode(extensions.gen_random_bytes(32), 'hex');
  v_device_b_token text := pg_catalog.encode(extensions.gen_random_bytes(32), 'hex');
  v_admin_username text := 'share-r1-' || extensions.gen_random_uuid()::text;
  v_admin_password text := 'ShareR1-' || extensions.gen_random_uuid()::text;
  v_admin_session_a text;
  v_admin_session_b text;
  v_portal_slug text := 'ecom-share-r1-' || extensions.gen_random_uuid()::text;
  v_plan_id uuid;
  v_product public.ecommerce_published_products%rowtype;
  v_restricted_product public.ecommerce_published_products%rowtype;
  v_unknown_product public.ecommerce_published_products%rowtype;
  v_admin_projection jsonb;
  v_public_result jsonb;
  v_result jsonb;
  v_initial_revision text;
  v_current_revision text;
  v_after_b_revision text;
  v_revision_before_edit bigint;
  v_revision_after_edit bigint;
  v_revision_before_stock bigint;
  v_revision_after_stock bigint;
  v_definition text;
  v_restricted_initial_revision text;
  v_restricted_review_revision text;
  v_unknown_initial_revision text;
  v_unknown_review_revision text;
  v_review_approved_after_change boolean;
  v_post_migration_anchor text := $anchor$    'sharingAvailable',
      p_product.is_published is true
      and private.ecommerce_product_share_eligible(p_product)
      and exists (
        select 1
        from public.ecommerce_portals portal
        where portal.id = p_product.portal_id
          and portal.license_id = p_product.license_id
          and portal.deleted_at is null
          and portal.status = 'published'
      ),
    'sharePromotionState',
      private.ecommerce_product_share_promotion_state(p_product),
    'sharePromotionRevision',
      private.ecommerce_product_share_promotion_revision(p_product)
  );$anchor$;
  v_proc record;
begin
  -- D01: direct executable proof for the PostgreSQL 17-safe function check.
  if current_setting('server_version_num')::integer not between 170000 and 179999 then
    raise exception 'ECOM_SHARE_R1_EXPECTED_POSTGRES_17_GOT_%', current_setting('server_version');
  end if;
  if pg_catalog.to_regprocedure('pg_catalog.strrpos(text,text)') is not null
     or pg_catalog.to_regprocedure('pg_catalog.strpos(text,text)') is null then
    raise exception 'ECOM_SHARE_R1_POSTGRES_STRING_FUNCTION_CONTRACT_FAILED';
  end if;
  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure
  );
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_post_migration_anchor)) <> 2 then
    raise exception 'ECOM_SHARE_R1_ADMIN_PROJECTION_ANCHOR_NOT_EXACTLY_ONCE';
  end if;
  select proc.provolatile, proc.prosecdef, proc.proconfig, proc.proacl, proc.proowner
    into v_proc
  from pg_catalog.pg_proc proc
  where proc.oid = 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure;
  if v_proc.provolatile is distinct from 's'
     or v_proc.prosecdef is not true
     or not (v_proc.proconfig @> array['search_path=""']::text[])
     or has_function_privilege('anon', 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure, 'EXECUTE')
     or has_function_privilege('authenticated', 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('service_role', 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure, 'EXECUTE') then
    raise exception 'ECOM_SHARE_R1_ADMIN_PROJECTION_ATTRIBUTES_OR_ACL_INVALID';
  end if;

  select plan.id into v_plan_id
  from public.plans plan
  where plan.code = 'pro_monthly'
    and plan.is_active is true
  limit 1;
  if v_plan_id is null then
    raise exception 'ECOM_SHARE_R1_PRO_PLAN_UNAVAILABLE';
  end if;

  insert into public.licenses(
    id, license_key, plan_id, license_type, status, expires_at,
    is_lifetime, max_devices, features, product_name
  ) values (
    v_license_id, v_license_key, v_plan_id, 'subscription', 'active',
    now() + interval '1 day', false, 2,
    '{"ecommerce_portal_enabled":true,"ecommerce_max_published_products":-1,"ecommerce_stock_visibility":false}'::jsonb,
    'Product share R1 rollback fixture'
  );

  insert into public.business_profiles(license_id, business_name, business_type)
  values (v_license_id, 'Product share R1 rollback fixture', array['farmacia']::public.business_category[]);

  insert into public.license_devices(
    id, license_id, device_fingerprint, device_name, security_token,
    is_active, device_role, device_mode
  ) values
    (v_device_a, v_license_id, v_device_a_fingerprint, 'Share R1 device A', v_device_a_token, true, 'admin', 'admin_only'),
    (v_device_b, v_license_id, v_device_b_fingerprint, 'Share R1 device B', v_device_b_token, true, 'admin', 'admin_only');

  -- ActorRuntime requires an owner session bound to each admin-only device.
  v_result := public.admin_enroll_owner_on_device(
    v_license_key, v_device_a_fingerprint, v_device_a_token,
    v_admin_username, v_admin_password, 'Share R1 fixture owner'
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true
     or nullif(v_result ->> 'admin_session_token', '') is null then
    raise exception 'ECOM_SHARE_R1_ADMIN_DEVICE_A_SESSION_SETUP_FAILED: %', v_result;
  end if;
  v_admin_session_a := v_result ->> 'admin_session_token';

  v_result := public.admin_login_on_device(
    v_license_key, v_admin_username, v_admin_password,
    v_device_b_fingerprint, 'Share R1 device B'
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true
     or nullif(v_result ->> 'device_security_token', '') is null
     or nullif(v_result ->> 'admin_session_token', '') is null then
    raise exception 'ECOM_SHARE_R1_ADMIN_DEVICE_B_SESSION_SETUP_FAILED: %', v_result;
  end if;
  v_device_b_token := v_result ->> 'device_security_token';
  v_admin_session_b := v_result ->> 'admin_session_token';

  insert into public.ecommerce_portals(
    id, license_id, slug, status, name, catalog_revision, whatsapp_phone,
    address_street, address_neighborhood, address_municipality, address_state,
    address_postal_code
  ) values (
    v_portal_id, v_license_id, v_portal_slug, 'published',
    'Share R1 rollback fixture', 1, '5555555555', 'Calle 1', 'Centro',
    'Merida', 'Yucatan', '97000'
  );

  insert into public.pos_products(
    id, license_id, name, name_key, price, stock, committed_stock,
    track_stock, is_active, product_type, sale_type, expiration_mode,
    server_version, prescription_type, requires_prescription, metadata
  ) values
    (
      v_source_id, v_license_id, 'Fixture commercial item', 'fixture commercial item',
      100, 5, 0, false, true, 'sellable', 'unit', 'NONE', 1, 'otc', false,
      '{"pharmacy":{"kind":"other","status":"confirmed"}}'::jsonb
    ),
    (
      v_restricted_source_id, v_license_id, 'Fixture restricted item', 'fixture restricted item',
      100, 5, 0, false, true, 'sellable', 'unit', 'NONE', 1, 'otc', false,
      '{"pharmacy":{"kind":"other","status":"confirmed"}}'::jsonb
    ),
    (
      v_unknown_source_id, v_license_id, 'Fixture unknown item', 'fixture unknown item',
      100, 5, 0, false, true, 'sellable', 'unit', 'NONE', 1, 'otc', false,
      '{"pharmacy":{"kind":"other","status":"confirmed"}}'::jsonb
    );

  insert into public.ecommerce_published_products(
    id, portal_id, license_id, source_type, local_product_ref,
    public_name, public_description, category_name, price, currency,
    is_published, is_available, manual_available, source_available,
    source_state, source_revision, source_revision_kind, source_revision_order,
    source_payload_hash, business_capability_status, public_configuration_mode
  ) values
    (
      v_product_id, v_portal_id, v_license_id, 'local_snapshot', v_source_id,
      'Fixture commercial item', 'Description A', 'General', 100, 'MXN',
      true, true, true, true, 'in_stock', 'version:1', 'version', 1,
      'share-r1-source-v1', 'compatible', 'compatible'
    ),
    (
      v_restricted_product_id, v_portal_id, v_license_id, 'local_snapshot', v_restricted_source_id,
      'Fixture restricted item', 'Description A', 'General', 100, 'MXN',
      true, true, true, true, 'in_stock', 'version:1', 'version', 1,
      'share-r1-restricted-source-v1', 'compatible', 'compatible'
    ),
    (
      v_unknown_product_id, v_portal_id, v_license_id, 'local_snapshot', v_unknown_source_id,
      'Fixture unknown item', 'Description A', 'General', 100, 'MXN',
      true, true, true, true, 'in_stock', 'version:1', 'version', 1,
      'share-r1-unknown-source-v1', 'compatible', 'compatible'
    );

  select * into v_product
  from public.ecommerce_published_products published
  where published.id = v_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_product);
  v_initial_revision := v_admin_projection ->> 'sharePromotionRevision';
  if v_initial_revision is null
     or v_admin_projection ->> 'sharePromotionState' <> 'approval_required'
     or v_admin_projection ? 'pharmacy'
     or v_admin_projection ? 'prescription_type' then
    raise exception 'ECOM_SHARE_R1_ADMIN_REVIEW_PROJECTION_INVALID: %', v_admin_projection;
  end if;

  -- Seed a valid approval using device A and the version it reviewed.
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_product_id, true, true, v_initial_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true
     or private.ecommerce_product_share_promotion_state(v_product) <> 'approved' then
    raise exception 'ECOM_SHARE_R1_INITIAL_APPROVAL_FAILED: %', v_result;
  end if;

  -- D02: A -> B -> A stays blocked; content rollback cannot restore the
  -- original attestation. Device B tries to confirm the revision loaded before
  -- device A edited the public description.
  select catalog_revision into v_revision_before_edit
  from public.ecommerce_portals where id = v_portal_id;
  update public.ecommerce_published_products
  set public_description = 'Description B'
  where id = v_product_id and license_id = v_license_id;
  select catalog_revision into v_revision_after_edit
  from public.ecommerce_portals where id = v_portal_id;
  if v_revision_after_edit <> v_revision_before_edit + 1 then
    raise exception 'ECOM_SHARE_R1_DESCRIPTION_EDIT_BUMPED_CATALOG_MORE_THAN_ONCE';
  end if;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  if private.ecommerce_product_share_promotion_state(v_product) <> 'approval_required'
     or private.ecommerce_product_share_eligible(v_product) is true then
    raise exception 'ECOM_SHARE_R1_EDIT_DID_NOT_REVOKE_APPROVAL';
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_b_fingerprint, v_device_b_token, v_admin_session_b,
    v_product_id, true, true, v_initial_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE'
     or private.ecommerce_product_share_eligible(v_product) is true then
    raise exception 'ECOM_SHARE_R1_CONCURRENT_DEVICE_CONFIRMATION_NOT_REJECTED: %', v_result;
  end if;
  update public.ecommerce_published_products
  set public_description = 'Description A'
  where id = v_product_id and license_id = v_license_id;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_product);
  v_after_b_revision := v_admin_projection ->> 'sharePromotionRevision';
  if private.ecommerce_product_share_promotion_state(v_product) <> 'approval_required'
     or private.ecommerce_product_share_eligible(v_product) is true
     or v_after_b_revision is null
     or v_after_b_revision = v_initial_revision then
    raise exception 'ECOM_SHARE_R1_A_B_A_REACTIVATED_OLD_APPROVAL';
  end if;

  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_b_fingerprint, v_device_b_token, v_admin_session_b,
    v_product_id, true, true, v_initial_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE'
     or private.ecommerce_product_share_eligible(v_product) is true then
    raise exception 'ECOM_SHARE_R1_STALE_TWO_DEVICE_CONFIRMATION_NOT_REJECTED: %', v_result;
  end if;

  -- A fresh explicit confirmation for the current revision is accepted.
  v_current_revision := v_admin_projection ->> 'sharePromotionRevision';
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_product_id, true, true, v_current_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_CURRENT_REVISION_APPROVAL_FAILED: %', v_result;
  end if;

  -- Public product JSON must never expose the admin revision or sanitary state.
  v_public_result := public.ecommerce_get_public_product(v_portal_slug, v_product_id);
  if coalesce((v_public_result ->> 'success')::boolean, false) is not true
     or (v_public_result -> 'product') ? 'sharePromotionRevision'
     or (v_public_result -> 'product') ? 'sharePromotionState'
     or (v_public_result -> 'product') ? 'pharmacy'
     or (v_public_result -> 'product') ? 'prescription_type' then
    raise exception 'ECOM_SHARE_R1_PUBLIC_PROJECTION_EXPOSED_REVIEW_DATA: %', v_public_result;
  end if;

  -- Stock and updated_at are not promotion content; they preserve approval
  -- and do not incur a catalog revision when stock visibility is disabled.
  select catalog_revision into v_revision_before_stock
  from public.ecommerce_portals where id = v_portal_id;
  update public.ecommerce_published_products
  set stock_snapshot = 6, updated_at = pg_catalog.now()
  where id = v_product_id;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  select catalog_revision into v_revision_after_stock
  from public.ecommerce_portals where id = v_portal_id;
  if private.ecommerce_product_share_promotion_state(v_product) <> 'approved'
     or v_revision_after_stock <> v_revision_before_stock then
    raise exception 'ECOM_SHARE_R1_STOCK_CHANGE_INVALIDATED_REVIEW_OR_BUMPED_CATALOG';
  end if;

  -- Separate sources exercise distinct sanitary classifications. The stage 1
  -- guard makes a confirmed medicine classification immutable, so the
  -- restricted and unknown cases must not be chained through one product.
  select * into v_restricted_product
  from public.ecommerce_published_products where id = v_restricted_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_restricted_product);
  v_restricted_initial_revision := v_admin_projection ->> 'sharePromotionRevision';
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_restricted_product_id, true, true, v_restricted_initial_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_RESTRICTED_FIXTURE_APPROVAL_FAILED: %', v_result;
  end if;
  select review_revision into v_restricted_review_revision
  from private.ecommerce_product_share_promotion_reviews
  where published_product_id = v_restricted_product_id;
  update public.pos_products
  set metadata = '{"pharmacy":{"kind":"medicine","status":"confirmed","fraction":"IV","antibiotic":false}}'::jsonb,
      prescription_type = null, requires_prescription = true
  where id = v_restricted_source_id and license_id = v_license_id;
  select * into v_restricted_product
  from public.ecommerce_published_products where id = v_restricted_product_id;
  select review_revision, is_approved
    into v_current_revision, v_review_approved_after_change
  from private.ecommerce_product_share_promotion_reviews
  where published_product_id = v_restricted_product_id;
  if private.ecommerce_product_share_promotion_state(v_restricted_product) <> 'prescription_restricted'
     or private.ecommerce_product_share_eligible(v_restricted_product) is true
     or v_review_approved_after_change is not false
     or v_current_revision is null
     or v_current_revision = v_restricted_review_revision then
    raise exception 'ECOM_SHARE_R1_RESTRICTED_CLASSIFICATION_DID_NOT_REVOKE: %', v_restricted_product;
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_restricted_product_id, true, true, v_restricted_initial_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE' then
    raise exception 'ECOM_SHARE_R1_RESTRICTED_CLASSIFICATION_APPROVAL_NOT_REJECTED: %', v_result;
  end if;

  select * into v_unknown_product
  from public.ecommerce_published_products where id = v_unknown_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_unknown_product);
  v_unknown_initial_revision := v_admin_projection ->> 'sharePromotionRevision';
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_unknown_product_id, true, true, v_unknown_initial_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_UNKNOWN_FIXTURE_APPROVAL_FAILED: %', v_result;
  end if;
  select review_revision into v_unknown_review_revision
  from private.ecommerce_product_share_promotion_reviews
  where published_product_id = v_unknown_product_id;
  update public.pos_products
  set metadata = '{}'::jsonb
  where id = v_unknown_source_id and license_id = v_license_id;
  select * into v_unknown_product
  from public.ecommerce_published_products where id = v_unknown_product_id;
  select review_revision, is_approved
    into v_current_revision, v_review_approved_after_change
  from private.ecommerce_product_share_promotion_reviews
  where published_product_id = v_unknown_product_id;
  if private.ecommerce_product_share_promotion_state(v_unknown_product) <> 'classification_unknown'
     or private.ecommerce_product_share_eligible(v_unknown_product) is true
     or v_review_approved_after_change is not false
     or v_current_revision is null
     or v_current_revision = v_unknown_review_revision then
    raise exception 'ECOM_SHARE_R1_UNKNOWN_CLASSIFICATION_DID_NOT_REVOKE: %', v_unknown_product;
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_unknown_product_id, true, true, v_unknown_initial_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE' then
    raise exception 'ECOM_SHARE_R1_UNKNOWN_CLASSIFICATION_APPROVAL_NOT_REJECTED: %', v_result;
  end if;

  -- Restoring a safe classification does not resurrect the previous approval.
  update public.pos_products
  set metadata = '{"pharmacy":{"kind":"other","status":"confirmed"}}'::jsonb,
      prescription_type = 'otc', requires_prescription = false
  where id = v_unknown_source_id and license_id = v_license_id;
  select * into v_unknown_product
  from public.ecommerce_published_products where id = v_unknown_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_unknown_product);
  v_current_revision := v_admin_projection ->> 'sharePromotionRevision';
  if private.ecommerce_product_share_promotion_state(v_unknown_product) <> 'approval_required'
     or private.ecommerce_product_share_eligible(v_unknown_product) is true
     or v_current_revision is null
     or v_current_revision = v_unknown_initial_revision then
    raise exception 'ECOM_SHARE_R1_RESTORED_SOURCE_BYPASSED_REVIEW';
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_unknown_product_id, true, true, v_unknown_initial_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE' then
    raise exception 'ECOM_SHARE_R1_RESTORED_SOURCE_ACCEPTED_STALE_CONFIRMATION: %', v_result;
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_unknown_product_id, true, true, v_current_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_RESTORED_SOURCE_REVIEW_FAILED: %', v_result;
  end if;

  update public.pos_products set is_active = false where id = v_source_id and license_id = v_license_id;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  if private.ecommerce_product_share_promotion_state(v_product) <> 'source_inactive'
     or private.ecommerce_product_share_eligible(v_product) is true then
    raise exception 'ECOM_SHARE_R1_SOURCE_INACTIVATION_DID_NOT_REVOKE';
  end if;
  update public.pos_products set is_active = true where id = v_source_id and license_id = v_license_id;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_product);
  v_current_revision := v_admin_projection ->> 'sharePromotionRevision';
  if private.ecommerce_product_share_promotion_state(v_product) <> 'approval_required'
     or v_current_revision is null then
    raise exception 'ECOM_SHARE_R1_REACTIVATED_SOURCE_DID_NOT_REQUIRE_REVIEW';
  end if;

  -- Manual revoke needs no expected revision and rotates it to invalidate any
  -- stale confirmation from another device.
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_product_id, false, false, null
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_MANUAL_REVOCATION_FAILED: %', v_result;
  end if;
  select * into v_product from public.ecommerce_published_products where id = v_product_id;
  v_admin_projection := private.ecommerce_admin_product_jsonb(v_product);
  if private.ecommerce_product_share_promotion_state(v_product) <> 'approval_required'
     or private.ecommerce_product_share_eligible(v_product) is true
     or v_admin_projection ->> 'sharePromotionRevision' = v_current_revision then
    raise exception 'ECOM_SHARE_R1_MANUAL_REVOCATION_DID_NOT_PERSIST';
  end if;
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_b_fingerprint, v_device_b_token, v_admin_session_b,
    v_product_id, true, true, v_current_revision
  );
  if v_result ->> 'code' <> 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE'
     or private.ecommerce_product_share_eligible(v_product) is true then
    raise exception 'ECOM_SHARE_R1_REVOKED_REVIEW_ACCEPTED_STALE_CONFIRMATION: %', v_result;
  end if;

  v_current_revision := v_admin_projection ->> 'sharePromotionRevision';
  v_result := public.ecommerce_admin_set_product_share_promotion_eligibility(
    v_license_key, v_device_a_fingerprint, v_device_a_token, v_admin_session_a,
    v_product_id, true, true, v_current_revision
  );
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    raise exception 'ECOM_SHARE_R1_REVIEW_AFTER_REVOCATION_FAILED: %', v_result;
  end if;
end;
$test$;

rollback;
