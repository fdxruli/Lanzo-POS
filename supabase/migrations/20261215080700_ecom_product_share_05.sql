-- ECOM-PRODUCT-SHARE-05
-- Stable short product aliases and a dedicated vertical share-card read.
-- Existing UUID product routes remain valid and continue to use the same
-- server-side publication, PRO entitlement, and sanitary eligibility guards.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

alter table public.ecommerce_published_products
  add column if not exists share_code text;

update public.ecommerce_published_products
set share_code = rtrim(
  translate(encode(extensions.gen_random_bytes(10), 'base64'), '/+', '_-'),
  '='
)
where share_code is null;

alter table public.ecommerce_published_products
  alter column share_code set default rtrim(
    translate(encode(extensions.gen_random_bytes(10), 'base64'), '/+', '_-'),
    '='
  ),
  alter column share_code set not null;

alter table public.ecommerce_published_products
  add constraint ecommerce_published_products_share_code_valid
  check (share_code ~ '^[A-Za-z0-9_-]{14}$') not valid;

alter table public.ecommerce_published_products
  validate constraint ecommerce_published_products_share_code_valid;

create unique index if not exists ux_ecommerce_published_products_share_code
  on public.ecommerce_published_products (share_code);

comment on column public.ecommerce_published_products.share_code is
  'Persistent 80-bit public alias used only after the current product-sharing eligibility check succeeds.';

-- Add the stable alias to the existing UUID read so links already shared can
-- canonicalize to the short route after the browser opens them.
do $share_uuid_projection$
declare
  v_definition text;
  v_anchor text := $anchor$    'sharingAvailable', true,
    'shareRevision', private.ecommerce_product_share_revision(v_product)
  );$anchor$;
  v_replacement text := $replacement$    'sharingAvailable', true,
    'shareRevision', private.ecommerce_product_share_revision(v_product),
    'shareCode', v_product.share_code
  );$replacement$;
  v_function oid := 'public.ecommerce_get_public_product(text, uuid)'::regprocedure;
begin
  v_definition := pg_catalog.pg_get_functiondef(v_function);
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_anchor)) <> 2 then
    raise exception 'ECOMMERCE_PRODUCT_SHARE_UUID_PROJECTION_ANCHOR_INVALID';
  end if;
  execute pg_catalog.replace(v_definition, v_anchor, v_replacement);
end;
$share_uuid_projection$;

-- Public catalog pages expose aliases only for products that are currently
-- shareable under the same policy used by the individual product endpoint.
do $share_catalog_projection$
declare
  v_definition text;
  v_anchor text := $anchor$        'shareRevision', case
          when pp.id is not null then private.ecommerce_product_share_revision(pp)
          else null
        end$anchor$;
  v_replacement text := $replacement$        'shareRevision', case
          when pp.id is not null then private.ecommerce_product_share_revision(pp)
          else null
        end,
        'shareCode', case
          when v_sharing_enabled
            and pp.id is not null
            and private.ecommerce_product_share_eligible(pp) then pp.share_code
          else null
        end$replacement$;
  v_function oid := 'public.ecommerce_get_catalog_with_sharing(text, integer, integer, bigint)'::regprocedure;
begin
  v_definition := pg_catalog.pg_get_functiondef(v_function);
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_anchor)) <> 2 then
    raise exception 'ECOMMERCE_PRODUCT_SHARE_CATALOG_PROJECTION_ANCHOR_INVALID';
  end if;
  execute pg_catalog.replace(v_definition, v_anchor, v_replacement);
end;
$share_catalog_projection$;

-- The admin projection is already restricted to authenticated admin reads.
-- Keep its helper's owner, ACL, and security attributes intact while adding
-- the alias for the existing Share control.
do $share_admin_projection$
declare
  v_definition text;
  v_anchor text := $anchor$    'sharePromotionRevision',
      private.ecommerce_product_share_promotion_revision(p_product)
  );$anchor$;
  v_replacement text := $replacement$    'sharePromotionRevision',
      private.ecommerce_product_share_promotion_revision(p_product),
    'shareCode', p_product.share_code
  );$replacement$;
  v_function oid := 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure;
  v_before pg_catalog.pg_proc%rowtype;
  v_after pg_catalog.pg_proc%rowtype;
begin
  select proc.* into v_before from pg_catalog.pg_proc proc where proc.oid = v_function;
  v_definition := pg_catalog.pg_get_functiondef(v_function);
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition, v_anchor)) <> 2 then
    raise exception 'ECOMMERCE_PRODUCT_SHARE_ADMIN_ALIAS_ANCHOR_INVALID';
  end if;
  execute pg_catalog.replace(v_definition, v_anchor, v_replacement);
  select proc.* into v_after from pg_catalog.pg_proc proc where proc.oid = v_function;
  if v_after.proowner is distinct from v_before.proowner
     or v_after.proacl is distinct from v_before.proacl
     or v_after.provolatile is distinct from v_before.provolatile
     or v_after.prosecdef is distinct from v_before.prosecdef
     or v_after.proconfig is distinct from v_before.proconfig
     or v_after.proparallel is distinct from v_before.proparallel
     or v_after.proisstrict is distinct from v_before.proisstrict
     or v_after.proleakproof is distinct from v_before.proleakproof
     or v_after.proargtypes is distinct from v_before.proargtypes
     or v_after.proallargtypes is distinct from v_before.proallargtypes
     or v_after.proargmodes is distinct from v_before.proargmodes
     or v_after.proargnames is distinct from v_before.proargnames
     or v_after.proretset is distinct from v_before.proretset
     or v_after.prorettype is distinct from v_before.prorettype then
    raise exception 'ECOMMERCE_PRODUCT_SHARE_ADMIN_ALIAS_ATTRIBUTES_CHANGED';
  end if;
end;
$share_admin_projection$;

create or replace function public.ecommerce_get_public_product_by_share_code(
  p_slug text,
  p_share_code text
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
     or p_share_code is null
     or p_share_code !~ '^[A-Za-z0-9_-]{14}$'
     or private.ecommerce_product_sharing_enabled(v_portal.license_id) is not true then
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE');
  end if;

  select pp.* into v_product
  from public.ecommerce_published_products pp
  where pp.share_code = p_share_code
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
    'shareRevision', private.ecommerce_product_share_revision(v_product),
    'shareCode', v_product.share_code
  );

  return jsonb_build_object(
    'success', true,
    'catalogRevision', v_portal.catalog_revision,
    'product', v_product_json
  );
exception
  when others then
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_SHARE_TEMPORARILY_UNAVAILABLE');
end;
$function$;

revoke all on function public.ecommerce_get_public_product_by_share_code(text, text)
  from public, anon, authenticated;
grant execute on function public.ecommerce_get_public_product_by_share_code(text, text)
  to anon, authenticated, service_role;

comment on function public.ecommerce_get_public_product_by_share_code(text, text) is
  'Resolves a stable short product share alias after applying the same live PRO, publication, sanitary, catalog-limit, and administrator-approval checks as UUID product sharing.';

commit;
