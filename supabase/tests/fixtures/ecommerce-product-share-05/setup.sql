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
  public_description text not null default '',
  category_name text not null default 'General',
  price numeric(12, 2) not null default 0,
  currency text not null default 'MXN',
  image_url text,
  business_type text not null default 'retail',
  share_eligible boolean not null default true,
  manual_available boolean not null default true,
  source_available boolean not null default true,
  is_available boolean not null default true,
  availability_source text not null default 'manual',
  availability_reason_code text,
  stock_mode text not null default 'manual',
  stock_snapshot numeric,
  stock_updated_at timestamptz not null default '2024-01-01 00:00:00+00',
  source_state text not null default 'manual',
  sync_status text not null default 'synced',
  sync_error_code text,
  sync_config jsonb not null default '{}'::jsonb,
  has_recipe boolean not null default false,
  local_product_ref uuid,
  source_revision text,
  source_revision_kind text,
  source_revision_order bigint,
  source_payload_hash text,
  metadata jsonb not null default '{}'::jsonb,
  limiting_source_product_id uuid,
  limiting_source_name text,
  configuration_type text not null default 'simple',
  has_variants boolean not null default false,
  requires_configuration boolean not null default false,
  options jsonb not null default '[]'::jsonb,
  display_order integer not null default 0,
  updated_at timestamptz not null default '2024-01-01 00:00:00+00'
);

create table public.pos_products (
  id uuid not null,
  license_id uuid not null,
  recipe jsonb not null,
  deleted_at timestamptz,
  primary key (license_id, id)
);

create table public.ecommerce_published_product_variants (
  id uuid primary key,
  published_product_id uuid not null,
  manual_available boolean not null,
  source_available boolean not null,
  is_available boolean not null,
  stock_snapshot numeric,
  deleted_at timestamptz
);

create table private.fixture_license_entitlements (
  license_id uuid primary key,
  is_entitled boolean not null,
  plan_code text not null,
  sharing_feature boolean not null,
  catalog_limit integer not null default 100,
  stock_feature boolean not null default true
);

create table private.fixture_share05_trigger_events (
  event_id bigserial primary key,
  trigger_name text not null,
  operation text not null,
  product_id uuid
);

create table private.ecommerce_product_share_promotion_reviews (
  published_product_id uuid not null references public.ecommerce_published_products(id),
  is_approved boolean not null,
  updated_at timestamptz not null default now(),
  primary key (published_product_id)
);

create or replace function private.fixture_share05_log_trigger(
  p_trigger_name text,
  p_operation text,
  p_product_id uuid
)
returns void
language sql
as $function$
  insert into private.fixture_share05_trigger_events(trigger_name, operation, product_id)
  values (p_trigger_name, p_operation, p_product_id);
$function$;

-- These six row triggers faithfully model the production side effects relevant
-- to the SHARE-05 backfill and retain the production trigger names.
create or replace function private.ecommerce_published_product_guard()
returns trigger language plpgsql as $function$
declare
  v_catalog_limit integer;
  v_active_count integer;
  v_portal_valid boolean;
  v_stock_feature boolean;
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, new.id);
  select portal.status = 'published'
       and portal.deleted_at is null
       and portal.license_id = new.license_id,
         entitlement.catalog_limit,
         entitlement.stock_feature
  into v_portal_valid, v_catalog_limit, v_stock_feature
  from public.ecommerce_portals portal
  join private.fixture_license_entitlements entitlement
    on entitlement.license_id = new.license_id
  where portal.id = new.portal_id;
  if v_portal_valid is distinct from true then
    raise exception 'FIXTURE_PORTAL_OR_LICENSE_GUARD' using errcode = '23514';
  end if;
  if new.price < 0 then
    raise exception 'FIXTURE_NEGATIVE_PRICE_GUARD' using errcode = '23514';
  end if;
  if new.stock_mode = 'tracked' and v_stock_feature is not true then
    raise exception 'FIXTURE_STOCK_FEATURE_GUARD' using errcode = '23514';
  end if;
  select count(*) into v_active_count
  from public.ecommerce_published_products product
  where product.portal_id = new.portal_id
    and product.id is distinct from new.id
    and product.deleted_at is null;
  if v_active_count >= v_catalog_limit then
    raise exception 'FIXTURE_CATALOG_LIMIT_GUARD' using errcode = '23514';
  end if;
  return new;
end;
$function$;

create or replace function private.ecommerce_published_product_sync_guard()
returns trigger language plpgsql as $function$
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, new.id);
  if jsonb_typeof(new.sync_config) is distinct from 'object' then
    new.sync_config := '{}'::jsonb;
  end if;
  if tg_op = 'INSERT' then
    new.manual_available := coalesce(new.is_available, new.manual_available, true);
    new.source_available := coalesce(new.source_available, true);
  elsif new.manual_available is not distinct from old.manual_available
        and new.is_available is distinct from old.is_available then
    new.manual_available := coalesce(new.is_available, old.manual_available, true);
  end if;
  new.manual_available := coalesce(new.manual_available, true);
  new.source_available := coalesce(new.source_available, true);
  new.is_available := new.manual_available and new.source_available;
  if new.sync_status not in ('synced', 'pending', 'review', 'error', 'manual') then
    new.sync_status := 'error';
    new.sync_error_code := 'INVALID_SYNC_STATUS';
  end if;
  return new;
end;
$function$;

create or replace function private.ecommerce_touch_updated_at()
returns trigger language plpgsql as $function$
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, new.id);
  new.updated_at := clock_timestamp();
  return new;
end;
$function$;

create or replace function private.fixture_share05_public_signature(
  p_product public.ecommerce_published_products
)
returns jsonb language sql stable as $function$
  select case
    when p_product.id is null or p_product.deleted_at is not null or p_product.is_published is not true then null
    else jsonb_build_object(
      'id', p_product.id,
      'name', p_product.public_name,
      'description', p_product.public_description,
      'categoryName', p_product.category_name,
      'price', p_product.price,
      'currency', p_product.currency,
      'imageUrl', p_product.image_url,
      'isAvailable', p_product.is_available,
      'displayOrder', p_product.display_order,
      'stockMode', p_product.stock_mode,
      'stockSnapshot', p_product.stock_snapshot,
      'options', p_product.options
    )
  end;
$function$;

create or replace function private.ecommerce_bump_catalog_revision_on_product_change()
returns trigger language plpgsql as $function$
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, coalesce(new.id, old.id));
  if private.fixture_share05_public_signature(old)
       is distinct from private.fixture_share05_public_signature(new) then
    update public.ecommerce_portals
    set catalog_revision = catalog_revision + 1
    where id = coalesce(new.portal_id, old.portal_id);
  end if;
  return coalesce(new, old);
end;
$function$;

create or replace function private.fixture_share05_recipe_capacity(p_recipe jsonb)
returns jsonb language sql immutable as $function$
  select case
    when p_recipe -> 0 ->> 'fixture_status' = 'out_of_stock'
      then jsonb_build_object('status', 'out_of_stock', 'availableStock', 0, 'reasonCode', 'FIXTURE_RECIPE_EMPTY')
    else jsonb_build_object('status', 'in_stock', 'availableStock', 6, 'reasonCode', null)
  end;
$function$;

create or replace function private.ecommerce_reconcile_recipe_projection()
returns trigger language plpgsql as $function$
declare
  v_recipe jsonb;
  v_evaluation jsonb;
  v_status text;
  v_available boolean;
  v_stock numeric;
  v_mismatch boolean;
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, new.id);
  if new.deleted_at is not null
     or new.has_recipe is not true
     or new.availability_source is distinct from 'recipe' then
    return new;
  end if;
  select product.recipe into v_recipe
  from public.pos_products product
  where product.license_id = new.license_id
    and product.id = new.local_product_ref
    and product.deleted_at is null
  limit 1;
  if jsonb_typeof(v_recipe) <> 'array' or jsonb_array_length(v_recipe) = 0 then
    return new;
  end if;
  v_evaluation := private.fixture_share05_recipe_capacity(v_recipe);
  v_status := coalesce(v_evaluation ->> 'status', 'unverified');
  if v_status = 'in_stock' then
    v_available := true;
    v_stock := greatest(coalesce((v_evaluation ->> 'availableStock')::numeric, 0), 0);
  elsif v_status = 'out_of_stock' then
    v_available := false;
    v_stock := 0;
  else
    v_status := 'unverified';
    v_available := old.source_available;
    v_stock := old.stock_snapshot;
  end if;
  v_mismatch := new.source_state is distinct from v_status
    or new.source_available is distinct from v_available
    or (v_status in ('in_stock', 'out_of_stock') and new.stock_snapshot is distinct from v_stock);
  new.source_state := v_status;
  new.source_available := v_available;
  new.stock_snapshot := v_stock;
  new.is_available := new.manual_available and coalesce(v_available, old.source_available, false);
  new.availability_reason_code := nullif(v_evaluation ->> 'reasonCode', '');
  if v_status in ('in_stock', 'out_of_stock') then
    new.stock_updated_at := clock_timestamp();
  end if;
  if v_mismatch then
    new.source_revision := null;
    new.source_revision_kind := null;
    new.source_revision_order := null;
    new.source_payload_hash := null;
    new.sync_status := 'review';
    new.sync_error_code := 'ECOMMERCE_RECIPE_SOURCE_MISMATCH';
    new.metadata := coalesce(new.metadata, '{}'::jsonb) || jsonb_build_object(
      'recipe_projection_corrected_at', clock_timestamp(),
      'recipe_projection_incoming_state', old.source_state,
      'recipe_projection_canonical_state', v_status
    );
  end if;
  return new;
end;
$function$;

create or replace function private.ecommerce_variant_parent_guard()
returns trigger language plpgsql as $function$
declare
  v_active_count integer := 0;
  v_source_available boolean := false;
  v_stock_snapshot numeric := 0;
begin
  perform private.fixture_share05_log_trigger(tg_name, tg_op, new.id);
  if new.deleted_at is not null or new.configuration_type <> 'variant_parent' then
    return new;
  end if;
  select count(*)::integer,
         coalesce(bool_or(variant.manual_available and variant.source_available and variant.is_available), false),
         coalesce(sum(case
           when variant.manual_available and variant.source_available and variant.is_available
             then greatest(coalesce(variant.stock_snapshot, 0), 0)
           else 0
         end), 0)
  into v_active_count, v_source_available, v_stock_snapshot
  from public.ecommerce_published_product_variants variant
  where variant.published_product_id = new.id
    and variant.deleted_at is null;
  new.has_variants := v_active_count > 0;
  new.requires_configuration := true;
  new.availability_source := 'variant_aggregate';
  new.availability_reason_code := case when v_active_count = 0
    then 'APPAREL_VARIANTS_UNAVAILABLE' else 'CONFIGURATION_REQUIRED' end;
  new.source_available := v_source_available;
  new.source_state := case when v_source_available then 'in_stock' else 'out_of_stock' end;
  new.stock_snapshot := greatest(v_stock_snapshot, 0);
  new.stock_updated_at := clock_timestamp();
  new.is_available := false;
  return new;
end;
$function$;

create trigger trg_ecommerce_published_products_guard
before insert or update on public.ecommerce_published_products
for each row execute function private.ecommerce_published_product_guard();
create trigger trg_ecommerce_published_products_sync_guard
before insert or update on public.ecommerce_published_products
for each row execute function private.ecommerce_published_product_sync_guard();
create trigger trg_ecommerce_published_products_touch_updated_at
before update on public.ecommerce_published_products
for each row execute function private.ecommerce_touch_updated_at();
create trigger trg_ecommerce_published_products_catalog_revision
after insert or update or delete on public.ecommerce_published_products
for each row execute function private.ecommerce_bump_catalog_revision_on_product_change();
create trigger zz_ecommerce_recipe_projection_guard
before insert or update on public.ecommerce_published_products
for each row execute function private.ecommerce_reconcile_recipe_projection();
create trigger zzz_ecommerce_variant_parent_guard
before insert or update on public.ecommerce_published_products
for each row execute function private.ecommerce_variant_parent_guard();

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
-- Mirror the production argument ceiling: 50 outer properties use 100 args.
  select pg_catalog.jsonb_build_object(
    'id', p_product.id,
    'publicName', p_product.public_name,
    'price', p_product.price,
    'sharingAvailable', p_product.is_published and private.ecommerce_product_share_eligible(p_product),
    'fixtureField01', p_product.id,
    'fixtureField02', p_product.public_name,
    'fixtureField03', p_product.price,
    'fixtureField04', p_product.currency,
    'fixtureField05', p_product.image_url,
    'fixtureField06', p_product.business_type,
    'fixtureField07', p_product.share_eligible,
    'fixtureField08', p_product.manual_available,
    'fixtureField09', p_product.source_available,
    'fixtureField10', p_product.is_available,
    'fixtureField11', p_product.availability_source,
    'fixtureField12', p_product.availability_reason_code,
    'fixtureField13', p_product.stock_mode,
    'fixtureField14', p_product.stock_snapshot,
    'fixtureField15', p_product.stock_updated_at,
    'fixtureField16', p_product.source_state,
    'fixtureField17', p_product.sync_status,
    'fixtureField18', p_product.sync_error_code,
    'fixtureField19', p_product.sync_config,
    'fixtureField20', p_product.has_recipe,
    'fixtureField21', p_product.local_product_ref,
    'fixtureField22', p_product.source_revision,
    'fixtureField23', p_product.source_revision_kind,
    'fixtureField24', p_product.source_revision_order,
    'fixtureField25', p_product.source_payload_hash,
    'fixtureField26', p_product.metadata,
    'fixtureField27', p_product.configuration_type,
    'fixtureField28', p_product.has_variants,
    'fixtureField29', p_product.requires_configuration,
    'fixtureField30', p_product.options,
    'fixtureField31', p_product.display_order,
    'fixtureField32', p_product.deleted_at,
    'fixtureField33', p_product.is_published,
    'fixtureField34', p_product.business_capability_status,
    'fixtureField35', p_product.public_configuration_mode,
    'fixtureField36', p_product.public_description,
    'fixtureField37', p_product.category_name,
    'fixtureField38', p_product.limiting_source_product_id,
    'fixtureField39', p_product.limiting_source_name,
    'fixtureField40', p_product.updated_at,
    'fixtureField41', p_product.portal_id,
    'fixtureField42', p_product.license_id,
    'fixtureField43', p_product.id::text,
    'fixtureField44', p_product.public_name || ' copy',
    'fixtureField45', p_product.price::text,
    'sharePromotionRevision',
      private.ecommerce_product_share_promotion_revision(p_product)
  );
$function$;

insert into public.ecommerce_portals(id, license_id, slug, name, status, catalog_revision)
values
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'tienda-a', 'Tienda A', 'published', 7),
  ('10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'tienda-b', 'Tienda B', 'published', 9);

insert into private.fixture_license_entitlements(
  license_id, is_entitled, plan_code, sharing_feature, catalog_limit, stock_feature
)
values
  ('20000000-0000-4000-8000-000000000001', true, 'pro_monthly', true, 100, true),
  ('20000000-0000-4000-8000-000000000002', true, 'pro_monthly', true, 100, true);

insert into public.ecommerce_published_product_variants(
  id, published_product_id, manual_available, source_available, is_available, stock_snapshot
)
values
  ('50000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000004', true, true, true, 2),
  ('50000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000004', true, true, true, 3);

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

insert into private.ecommerce_product_share_promotion_reviews(published_product_id, is_approved)
values ('30000000-0000-4000-8000-000000000002', false);

insert into public.pos_products(id, license_id, recipe)
select
  ('40000000-0000-4000-8000-' || pg_catalog.lpad(product_number::text, 12, '0'))::uuid,
  '20000000-0000-4000-8000-000000000001'::uuid,
  jsonb_build_array(jsonb_build_object('fixture_status', 'out_of_stock'))
from pg_catalog.generate_series(10, 14) product_number;

update public.ecommerce_published_products product
set configuration_type = 'variant_parent'
where product.id = '30000000-0000-4000-8000-000000000004';

update public.ecommerce_published_products product
set has_recipe = true,
    local_product_ref = ('40000000-0000-4000-8000-' || pg_catalog.lpad(product_number::text, 12, '0'))::uuid,
    availability_source = 'recipe',
    source_state = 'in_stock',
    source_available = true,
    is_available = true,
    stock_mode = 'tracked',
    stock_snapshot = 9,
    source_revision = 'fixture-revision-' || product_number::text,
    source_revision_kind = 'sequence',
    source_revision_order = product_number,
    source_payload_hash = 'fixture-hash-' || product_number::text
from pg_catalog.generate_series(10, 14) product_number
where product.id = ('30000000-0000-4000-8000-' || pg_catalog.lpad(product_number::text, 12, '0'))::uuid;

-- Seed a true pre-migration baseline after setup-side trigger effects. The
-- migration must add only share_code and leave every captured value intact.
truncate private.fixture_share05_trigger_events restart identity;
create table private.fixture_share05_product_snapshot as
select product.id, to_jsonb(product) as row_snapshot
from public.ecommerce_published_products product;
create table private.fixture_share05_portal_snapshot as
select portal.id, to_jsonb(portal) as row_snapshot
from public.ecommerce_portals portal;
create table private.fixture_share05_recipe_snapshot as
select source_row.id, source_row.license_id, to_jsonb(source_row) as row_snapshot
from public.pos_products source_row;
create table private.fixture_share05_variant_snapshot as
select variant.id, to_jsonb(variant) as row_snapshot
from public.ecommerce_published_product_variants variant;
create table private.fixture_share05_approval_snapshot as
select review.published_product_id, to_jsonb(review) as row_snapshot
from private.ecommerce_product_share_promotion_reviews review;
create table private.fixture_share05_entitlement_snapshot as
select entitlement.license_id, to_jsonb(entitlement) as row_snapshot
from private.fixture_license_entitlements entitlement;
create table private.fixture_share05_admin_function_snapshot as
select proc.oid as function_oid, to_jsonb(proc) - 'prosrc' as attribute_snapshot
from pg_catalog.pg_proc proc
where proc.oid = 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure;
create table private.fixture_share05_admin_projection_snapshot as
select product.id, private.ecommerce_admin_product_jsonb(product) as projection_snapshot
from public.ecommerce_published_products product
where product.id = '30000000-0000-4000-8000-000000000001';
