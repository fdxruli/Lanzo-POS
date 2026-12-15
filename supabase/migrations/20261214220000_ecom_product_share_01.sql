-- ECOM-PRODUCT-SHARE-01
-- Individual public product links and server-authoritative PRO entitlement.
-- This migration is additive and deliberately does not alter checkout, sales,
-- reservations, inventory authority, cash, or financial reconciliation.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create table if not exists private.ecommerce_feature_controls (
  feature_key text primary key,
  enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  constraint ecommerce_feature_controls_feature_key_nonempty
    check (length(btrim(feature_key)) between 1 and 100)
);

insert into private.ecommerce_feature_controls(feature_key, enabled)
values ('ecommerce_product_sharing', true)
on conflict (feature_key) do nothing;

alter table private.ecommerce_feature_controls enable row level security;
revoke all on table private.ecommerce_feature_controls from public, anon, authenticated, service_role;

comment on table private.ecommerce_feature_controls is
  'Private server-side feature kill switches. Product sharing is disabled by setting ecommerce_product_sharing.enabled=false; license feature overrides cannot bypass this control.';

update public.plans
set features = coalesce(features, '{}'::jsonb)
  || jsonb_build_object('ecommerce_product_sharing', code = 'pro_monthly')
where code in ('free_trial', 'pro_monthly');

create or replace function private.ecommerce_product_sharing_enabled(p_license_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(
    controls.enabled is true
      and entitlement.is_entitled is true
      and entitlement.plan_code = 'pro_monthly'
      and entitlement.effective_features ->> 'ecommerce_product_sharing' = 'true',
    false
  )
  from private.license_entitlement_state_v1(p_license_id) entitlement
  left join private.ecommerce_feature_controls controls
    on controls.feature_key = 'ecommerce_product_sharing';
$function$;

revoke all on function private.ecommerce_product_sharing_enabled(uuid)
  from public, anon, authenticated;
grant execute on function private.ecommerce_product_sharing_enabled(uuid)
  to service_role;

create or replace function public.ecommerce_get_portal_by_slug_v2(p_slug text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_result jsonb;
  v_portal public.ecommerce_portals%rowtype;
begin
  v_result := private.ecommerce_site_public_payload(p_slug, false);
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    return v_result;
  end if;

  v_portal := private.ecommerce_get_public_portal_by_slug(p_slug);
  if v_portal.id is null then
    return v_result;
  end if;

  return v_result || jsonb_build_object(
    'features', coalesce(v_result -> 'features', '{}'::jsonb)
      || jsonb_build_object(
        'productSharing', private.ecommerce_product_sharing_enabled(v_portal.license_id)
      )
  );
exception
  when others then
    return private.ecommerce_public_error('ECOMMERCE_PORTAL_NOT_FOUND');
end;
$function$;

revoke all on function public.ecommerce_get_portal_by_slug_v2(text)
  from public, anon, authenticated;
grant execute on function public.ecommerce_get_portal_by_slug_v2(text)
  to anon, authenticated, service_role;

create or replace function private.ecommerce_product_share_within_catalog_limit(
  p_product public.ecommerce_published_products
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_product_limit integer;
  v_public_rank bigint;
begin
  if p_product.id is null
     or p_product.portal_id is null
     or p_product.license_id is null
     or p_product.deleted_at is not null
     or p_product.is_published is not true
     or p_product.business_capability_status not in ('compatible', 'simple_override')
     or p_product.public_configuration_mode in ('requires_review', 'hidden_incompatible') then
    return false;
  end if;

  v_product_limit := coalesce(private.ecommerce_license_feature_int(
    p_product.license_id,
    'ecommerce_max_published_products',
    0
  ), 0);

  select count(*) into v_public_rank
  from public.ecommerce_published_products pp
  where pp.portal_id = p_product.portal_id
    and pp.license_id = p_product.license_id
    and pp.deleted_at is null
    and pp.is_published is true
    and pp.business_capability_status in ('compatible', 'simple_override')
    and pp.public_configuration_mode not in ('requires_review', 'hidden_incompatible')
    and (pp.display_order, pp.public_name, pp.id)
      <= (p_product.display_order, p_product.public_name, p_product.id);

  return v_public_rank > 0 and (v_product_limit < 0 or v_public_rank <= v_product_limit);
end;
$function$;

revoke all on function private.ecommerce_product_share_within_catalog_limit(public.ecommerce_published_products)
  from public, anon, authenticated;
grant execute on function private.ecommerce_product_share_within_catalog_limit(public.ecommerce_published_products)
  to service_role;

create or replace function private.ecommerce_product_share_revision(
  p_product public.ecommerce_published_products
)
returns text
language sql
stable
security definer
set search_path = ''
as $function$
  select substr(encode(extensions.digest(convert_to(jsonb_build_array(
    p_product.id,
    p_product.public_name,
    p_product.public_description,
    p_product.price,
    p_product.currency,
    p_product.image_url,
    p_product.is_available,
    p_product.stock_mode,
    p_product.configuration_type,
    p_product.configuration_version,
    p_product.has_variants,
    p_product.has_option_groups,
    p_product.requires_configuration,
    coalesce((
      select jsonb_build_array(
        portal.name,
        portal.logo_url,
        portal.theme ->> 'primaryColor',
        portal.theme ->> 'secondaryColor',
        portal.theme ->> 'cornerStyle'
      )
      from public.ecommerce_portals portal
      where portal.id = p_product.portal_id
        and portal.license_id = p_product.license_id
        and portal.deleted_at is null
    ), jsonb_build_array('', '', '', '', ''))
  )::text, 'UTF8'), 'sha256'), 'hex'), 1, 24);
$function$;

revoke all on function private.ecommerce_product_share_revision(public.ecommerce_published_products)
  from public, anon, authenticated;
grant execute on function private.ecommerce_product_share_revision(public.ecommerce_published_products)
  to service_role;

create or replace function private.ecommerce_product_share_eligible(
  p_product public.ecommerce_published_products
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_business_types text[];
begin
  if p_product.id is null
     or p_product.deleted_at is not null
     or p_product.is_published is not true
     or p_product.manual_available is not true
     or coalesce(p_product.business_capability_status, '') not in ('compatible', 'simple_override')
     or p_product.public_configuration_mode in ('requires_review', 'hidden_incompatible')
     or (p_product.requires_configuration is true
         and p_product.availability_source = 'unverified')
     or private.ecommerce_product_share_within_catalog_limit(p_product) is not true then
    return false;
  end if;

  if private.ecommerce_product_sharing_enabled(p_product.license_id) is not true then
    return false;
  end if;

  v_business_types := private.ecommerce_normalized_business_types(p_product.license_id);
  if coalesce(cardinality(v_business_types), 0) = 0
     or 'farmacia' = any(v_business_types) then
    -- The published pharmacy projection does not include an authoritative
    -- public-promotion classification. Keep all pharmacy products blocked.
    return false;
  end if;

  return true;
end;
$function$;

revoke all on function private.ecommerce_product_share_eligible(public.ecommerce_published_products)
  from public, anon, authenticated;
grant execute on function private.ecommerce_product_share_eligible(public.ecommerce_published_products)
  to service_role;

create or replace function public.ecommerce_get_public_product(
  p_slug text,
  p_product_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_portal public.ecommerce_portals%rowtype;
  v_product public.ecommerce_published_products%rowtype;
  v_product_json jsonb;
begin
  v_portal := private.ecommerce_get_public_portal_by_slug(p_slug);
  if v_portal.id is null
     or p_product_id is null
     or private.ecommerce_product_sharing_enabled(v_portal.license_id) is not true then
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE');
  end if;

  select pp.* into v_product
  from public.ecommerce_published_products pp
  where pp.id = p_product_id
    and pp.portal_id = v_portal.id
    and pp.license_id = v_portal.license_id
    and pp.deleted_at is null
    and pp.is_published is true
    and pp.business_capability_status in ('compatible', 'simple_override')
    and pp.public_configuration_mode not in ('requires_review', 'hidden_incompatible')
  limit 1;

  if v_product.id is null
     or private.ecommerce_product_share_eligible(v_product) is not true then
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE');
  end if;

  v_product_json := private.ecommerce_product_public_jsonb(
    v_product,
    private.ecommerce_license_feature_bool(v_portal.license_id, 'ecommerce_stock_visibility', false)
  ) || jsonb_build_object(
    'sharingAvailable', true,
    'shareRevision', private.ecommerce_product_share_revision(v_product)
  );

  return jsonb_build_object(
    'success', true,
    'catalogRevision', v_portal.catalog_revision,
    'product', v_product_json
  );
exception
  when others then
    -- Keep SQL and tenant details private. Callers treat this code as
    -- temporary and can safely retry it.
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_SHARE_TEMPORARILY_UNAVAILABLE');
end;
$function$;

revoke all on function public.ecommerce_get_public_product(text, uuid)
  from public, anon, authenticated;
grant execute on function public.ecommerce_get_public_product(text, uuid)
  to anon, authenticated, service_role;

create or replace function public.ecommerce_get_catalog_with_sharing(
  p_slug text,
  p_limit integer default 100,
  p_offset integer default 0,
  p_catalog_revision bigint default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_catalog jsonb;
  v_portal public.ecommerce_portals%rowtype;
  v_items jsonb;
  v_sharing_enabled boolean := false;
begin
  v_catalog := public.ecommerce_get_catalog(p_slug, p_limit, p_offset, p_catalog_revision);
  if coalesce((v_catalog ->> 'success')::boolean, false) is not true then
    return v_catalog;
  end if;

  v_portal := private.ecommerce_get_public_portal_by_slug(p_slug);
  if v_portal.id is null then
    return private.ecommerce_public_error('ECOMMERCE_PORTAL_NOT_FOUND');
  end if;
  v_sharing_enabled := private.ecommerce_product_sharing_enabled(v_portal.license_id);

  select coalesce(
    jsonb_agg(
      item.value || jsonb_build_object(
        'sharingAvailable',
        v_sharing_enabled
          and pp.id is not null
          and private.ecommerce_product_share_eligible(pp),
        'shareRevision', case
          when pp.id is not null then private.ecommerce_product_share_revision(pp)
          else null
        end
      )
      order by item.ordinality
    ),
    '[]'::jsonb
  )
  into v_items
  from jsonb_array_elements(coalesce(v_catalog -> 'items', '[]'::jsonb)) with ordinality item(value, ordinality)
  left join public.ecommerce_published_products pp
    on pp.id::text = item.value ->> 'id'
   and pp.portal_id = v_portal.id
   and pp.license_id = v_portal.license_id;

  return v_catalog || jsonb_build_object('items', v_items);
exception
  when others then
    return private.ecommerce_public_error('ECOMMERCE_PUBLIC_TEMPORARY_FAILURE');
end;
$function$;

revoke all on function public.ecommerce_get_catalog_with_sharing(text, integer, integer, bigint)
  from public, anon, authenticated;
grant execute on function public.ecommerce_get_catalog_with_sharing(text, integer, integer, bigint)
  to anon, authenticated, service_role;

create or replace function private.ecommerce_admin_product_jsonb(
  p_product public.ecommerce_published_products
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
  select jsonb_build_object(
    'id', p_product.id,
    'sourceType', p_product.source_type,
    'productId', p_product.product_id,
    'localProductRef', p_product.local_product_ref,
    'publicName', p_product.public_name,
    'publicDescription', p_product.public_description,
    'categoryName', p_product.category_name,
    'price', p_product.price,
    'currency', p_product.currency,
    'imageUrl', p_product.image_url,
    'isPublished', p_product.is_published,
    'isAvailable', p_product.is_available,
    'manualAvailable', p_product.manual_available,
    'sourceAvailable', p_product.source_available,
    'displayOrder', p_product.display_order,
    'stockMode', p_product.stock_mode,
    'stockSnapshot', p_product.stock_snapshot,
    'syncConfig', p_product.sync_config,
    'syncStatus', p_product.sync_status,
    'syncErrorCode', p_product.sync_error_code,
    'sourceState', p_product.source_state,
    'sourceRevision', p_product.source_revision,
    'lastSyncAttemptAt', p_product.last_sync_attempt_at,
    'lastSyncedAt', p_product.last_synced_at,
    'configurationType', p_product.configuration_type,
    'configurationVersion', p_product.configuration_version,
    'hasRecipe', p_product.has_recipe,
    'hasVariants', p_product.has_variants,
    'hasOptionGroups', p_product.has_option_groups,
    'requiresConfiguration', p_product.requires_configuration,
    'availabilitySource', p_product.availability_source,
    'availabilityReasonCode', p_product.availability_reason_code,
    'businessCapabilityStatus', p_product.business_capability_status,
    'businessCapabilityReason', p_product.business_capability_reason,
    'publicConfigurationMode', p_product.public_configuration_mode,
    'wholesaleEnabled', p_product.wholesale_enabled,
    'wholesaleRevision', p_product.wholesale_revision,
    'wholesaleTiers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sourceTierRef', t.source_tier_ref,
        'minQuantity', t.min_quantity,
        'unitPrice', t.unit_price,
        'displayOrder', t.display_order,
        'sourceAvailable', t.source_available,
        'isAvailable', t.is_available
      ) order by t.min_quantity)
      from public.ecommerce_published_wholesale_tiers t
      where t.published_product_id = p_product.id and t.deleted_at is null
    ), '[]'::jsonb),
    'limitingSource', jsonb_strip_nulls(jsonb_build_object(
      'productId', p_product.limiting_source_product_id,
      'name', p_product.limiting_source_name
    )),
    'variantCount', (
      select count(*) from public.ecommerce_published_product_variants v
      where v.published_product_id = p_product.id and v.deleted_at is null
    ),
    'optionGroupCount', (
      select count(*) from public.ecommerce_published_option_groups g
      where g.published_product_id = p_product.id and g.deleted_at is null
    ),
    'optionCount', (
      select count(*) from public.ecommerce_published_options o
      where o.published_product_id = p_product.id and o.deleted_at is null
    ),
    'hasManualFields', exists (
      select 1
      from jsonb_each_text(p_product.sync_config) field
      where field.value = 'manual'
    ),
    'metadata', p_product.metadata,
    'createdAt', p_product.created_at,
    'updatedAt', p_product.updated_at,
    'shareRevision', private.ecommerce_product_share_revision(p_product),
    'sharingAvailable',
      p_product.is_published is true
      and private.ecommerce_product_share_eligible(p_product)
      and exists (
        select 1
        from public.ecommerce_portals portal
        where portal.id = p_product.portal_id
          and portal.license_id = p_product.license_id
          and portal.deleted_at is null
          and portal.status = 'published'
      )
  );
$function$;

revoke all on function private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)
  from public, anon, authenticated;
grant execute on function private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)
  to service_role;

create or replace function public.ecommerce_admin_get_portal(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_auth jsonb;
  v_license_id uuid;
  v_features jsonb;
  v_portal public.ecommerce_portals%rowtype;
  v_count integer := 0;
begin
  v_auth := private.ecommerce_admin_authorize_v2(
    p_license_key := p_license_key,
    p_device_fingerprint := p_device_fingerprint,
    p_security_token := p_security_token,
    p_staff_session_token := p_staff_session_token,
    p_rpc_name := 'ecommerce_admin_get_portal'
  );
  if coalesce((v_auth ->> 'success')::boolean, false) is false then
    return v_auth;
  end if;

  v_license_id := (v_auth ->> 'license_id')::uuid;
  v_features := coalesce(v_auth -> 'features', '{}'::jsonb);

  select p.* into v_portal
  from public.ecommerce_portals p
  where p.license_id = v_license_id and p.deleted_at is null
  limit 1;

  if v_portal.id is not null then
    select count(*) into v_count
    from public.ecommerce_published_products pp
    where pp.portal_id = v_portal.id
      and pp.deleted_at is null
      and pp.is_published is true;
  end if;

  return jsonb_build_object(
    'success', true,
    'plan', jsonb_build_object(
      'code', v_auth ->> 'plan_code',
      'name', v_auth ->> 'plan_name',
      'isPro', (v_auth ->> 'plan_code') = 'pro_monthly'
    ),
    'features', jsonb_build_object(
      'portalEnabled', coalesce((v_features ->> 'ecommerce_portal_enabled')::boolean, false),
      'maxPublishedProducts', coalesce((v_features ->> 'ecommerce_max_published_products')::integer, 0),
      'customSlug', coalesce((v_features ->> 'ecommerce_custom_slug')::boolean, false),
      'brandingCustomization', coalesce(v_features ->> 'ecommerce_branding_customization', 'basic'),
      'layoutCustomization', coalesce(v_features ->> 'ecommerce_layout_customization', 'template_only'),
      'stockVisibility', coalesce((v_features ->> 'ecommerce_stock_visibility')::boolean, false),
      'realtimeOrders', coalesce((v_features ->> 'ecommerce_realtime_orders')::boolean, false),
      'cloudCatalogSource', coalesce((v_features ->> 'ecommerce_cloud_catalog_source')::boolean, false),
      'businessHours', coalesce((v_features ->> 'ecommerce_business_hours')::boolean, true),
      'deliveryPickupSettings', coalesce(
        v_features ->> 'ecommerce_delivery_pickup_settings',
        'basic'
      ),
      'productSharing', private.ecommerce_product_sharing_enabled(v_license_id)
    ),
    'portal', case
      when v_portal.id is null then null
      else private.ecommerce_admin_portal_jsonb(v_portal)
    end,
    'timezone', case
      when v_portal.id is null then 'America/Mexico_City'
      else v_portal.timezone
    end,
    'businessHoursEnabled', coalesce(v_portal.business_hours_enabled, false),
    'ordersPaused', coalesce(v_portal.orders_paused, false),
    'ordersPausedUntil', v_portal.orders_paused_until,
    'ordersPauseReason', v_portal.orders_pause_reason,
    'hours', case
      when v_portal.id is null then jsonb_build_object('weekly', '[]'::jsonb, 'exceptions', '[]'::jsonb)
      else private.ecommerce_portal_hours_jsonb(v_portal.id)
    end,
    'availability', case
      when v_portal.id is null then null
      else private.ecommerce_evaluate_portal_availability(v_portal, clock_timestamp())
    end,
    'publishedProductCount', v_count
  );
end;
$function$;

revoke all on function public.ecommerce_admin_get_portal(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.ecommerce_admin_get_portal(text, text, text, text)
  to anon, authenticated, service_role;

comment on function public.ecommerce_get_public_product(text, uuid) is
  'Resolves one currently published product for an authorized Lanzo Nube PRO share URL; returns only the canonical public product projection and current catalog revision.';
comment on function public.ecommerce_get_catalog_with_sharing(text, integer, integer, bigint) is
  'Compatibility wrapper around ecommerce_get_catalog that annotates each returned item with current server-authoritative sharing eligibility.';

commit;
