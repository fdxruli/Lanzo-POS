-- Disposable PostgreSQL baseline for the real SHARE-05 migration.
-- It models the production read signatures and includes pre-migration rows.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists private;

do $roles$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end;
$roles$;

create table public.ecommerce_portals (
  id uuid primary key,
  license_id uuid not null,
  slug text not null unique,
  name text not null,
  status text not null,
  catalog_revision bigint not null default 1,
  deleted_at timestamptz
);

create table public.ecommerce_published_products (
  id uuid primary key,
  portal_id uuid not null references public.ecommerce_portals(id),
  license_id uuid not null,
  deleted_at timestamptz,
  is_published boolean not null default true,
  business_capability_status text not null default 'compatible',
  public_configuration_mode text not null default 'simple',
  public_name text not null,
  price numeric(12, 2) not null default 0,
  currency text not null default 'MXN',
  image_url text,
  business_type text not null default 'retail',
  share_eligible boolean not null default true,
  manual_available boolean not null default true,
  is_available boolean not null default true,
  display_order integer not null default 0,
  updated_at timestamptz not null default now()
);

create table private.fixture_license_entitlements (
  license_id uuid primary key,
  is_entitled boolean not null,
  plan_code text not null,
  sharing_feature boolean not null
);

create table private.ecommerce_product_share_promotion_reviews (
  published_product_id uuid not null references public.ecommerce_published_products(id),
  is_approved boolean not null,
  updated_at timestamptz not null default now(),
  primary key (published_product_id)
);

create or replace function private.ecommerce_get_public_portal_by_slug(p_slug text)
returns public.ecommerce_portals
language sql
stable
security definer
set search_path = ''
as $function$
  select portal.*
  from public.ecommerce_portals portal
  where portal.slug = p_slug
    and portal.status = 'published'
    and portal.deleted_at is null
  limit 1;
$function$;

create or replace function private.ecommerce_product_sharing_enabled(p_license_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(
    entitlement.is_entitled
      and entitlement.plan_code = 'pro_monthly'
      and entitlement.sharing_feature,
    false
  )
  from private.fixture_license_entitlements entitlement
  where entitlement.license_id = p_license_id;
$function$;

create or replace function private.ecommerce_product_share_revision(
  p_product public.ecommerce_published_products
)
returns text
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.substr(pg_catalog.md5(
    p_product.id::text || '|' || p_product.public_name || '|' || p_product.price::text
  ), 1, 24);
$function$;

create or replace function private.ecommerce_product_share_eligible(
  p_product public.ecommerce_published_products
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if p_product.is_published is not true
     or p_product.deleted_at is not null
     or p_product.business_capability_status not in ('compatible', 'simple_override')
     or p_product.public_configuration_mode in ('requires_review', 'hidden_incompatible') then
    return false;
  end if;

  if p_product.business_type = 'farmacia' then
    return exists (
      select 1
      from private.ecommerce_product_share_promotion_reviews review
      where review.published_product_id = p_product.id
        and review.is_approved is true
    );
  end if;

  return p_product.share_eligible is true;
end;
$function$;

create or replace function private.ecommerce_product_share_promotion_revision(
  p_product public.ecommerce_published_products
)
returns text
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.substr(pg_catalog.md5(p_product.id::text), 1, 24);
$function$;

create or replace function private.ecommerce_product_public_jsonb(
  p_product public.ecommerce_published_products,
  p_show_stock boolean
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.jsonb_build_object(
    'id', p_product.id,
    'name', p_product.public_name,
    'publicName', p_product.public_name,
    'price', p_product.price,
    'currency', p_product.currency,
    'imageUrl', p_product.image_url,
    'isPublished', p_product.is_published,
    'isAvailable', p_product.is_available,
    'sharingAvailable', true,
    'shareRevision', private.ecommerce_product_share_revision(p_product),
    'stockVisible', p_show_stock
  );
$function$;

create or replace function private.ecommerce_license_feature_bool(
  p_license_id uuid,
  p_feature_key text,
  p_default boolean
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(p_default, false);
$function$;

create or replace function private.ecommerce_public_error(p_code text)
returns jsonb
language sql
immutable
security definer
set search_path = ''
as $function$
  select pg_catalog.jsonb_build_object('success', false, 'error', p_code);
$function$;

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

  v_product_json := private.ecommerce_product_public_jsonb(v_product, false) || pg_catalog.jsonb_build_object(
    'sharingAvailable', true,
    'shareRevision', private.ecommerce_product_share_revision(v_product)
  );

  return pg_catalog.jsonb_build_object(
    'success', true,
    'catalogRevision', v_portal.catalog_revision,
    'product', v_product_json
  );
end;
$function$;

create or replace function public.ecommerce_get_catalog(
  p_slug text,
  p_limit integer default 100,
  p_offset integer default 0,
  p_catalog_revision bigint default null
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.jsonb_build_object(
    'success', true,
    'items', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', pp.id::text,
        'name', pp.public_name,
        'price', pp.price,
        'isPublished', pp.is_published
      ) order by pp.display_order, pp.id)
      from public.ecommerce_published_products pp
      join public.ecommerce_portals portal
        on portal.id = pp.portal_id
       and portal.license_id = pp.license_id
      where portal.slug = p_slug
        and pp.deleted_at is null
        and pp.is_published is true
      limit p_limit offset p_offset
    ), '[]'::jsonb)
  );
$function$;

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
end;
$function$;

create or replace function private.ecommerce_admin_product_jsonb(
  p_product public.ecommerce_published_products
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.jsonb_build_object(
    'id', p_product.id,
    'publicName', p_product.public_name,
    'price', p_product.price,
    'sharingAvailable', p_product.is_published and private.ecommerce_product_share_eligible(p_product),
    'sharePromotionRevision',
      private.ecommerce_product_share_promotion_revision(p_product)
  );
$function$;

insert into public.ecommerce_portals(id, license_id, slug, name, status, catalog_revision)
values
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'tienda-a', 'Tienda A', 'published', 7),
  ('10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'tienda-b', 'Tienda B', 'published', 9);

insert into private.fixture_license_entitlements(license_id, is_entitled, plan_code, sharing_feature)
values
  ('20000000-0000-4000-8000-000000000001', true, 'pro_monthly', true),
  ('20000000-0000-4000-8000-000000000002', true, 'pro_monthly', true);

insert into public.ecommerce_published_products(
  id, portal_id, license_id, public_name, price, business_type, display_order
)
values
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Producto anterior', 25, 'retail', 1),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Producto farmacéutico', 50, 'farmacia', 2),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'Producto otra tienda', 70, 'retail', 1);

insert into public.ecommerce_published_products(
  id, portal_id, license_id, public_name, price, display_order
)
select
  ('30000000-0000-4000-8000-' || pg_catalog.lpad(product_number::text, 12, '0'))::uuid,
  '10000000-0000-4000-8000-000000000001'::uuid,
  '20000000-0000-4000-8000-000000000001'::uuid,
  'Producto existente ' || product_number::text,
  product_number::numeric,
  product_number
from pg_catalog.generate_series(4, 80) product_number;
