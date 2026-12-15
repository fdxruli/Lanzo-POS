-- ECOM-PRODUCT-SHARE-02
-- Re-enable individual sharing for eligible pharmacy items. Eligibility is
-- resolved from the current, same-license POS product and requires a private,
-- administrator-authored public-promotion review for pharmacy businesses.
-- No product classification or public pharmacy projection is changed here.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create table if not exists private.ecommerce_product_share_promotion_approvals (
  published_product_id uuid primary key
    references public.ecommerce_published_products(id) on delete cascade,
  license_id uuid not null references public.licenses(id) on delete cascade,
  promotion_fingerprint text not null
    check (promotion_fingerprint ~ '^[0-9a-f]{64}$'),
  reviewed_by_device_id uuid not null,
  reviewed_at timestamptz not null default now()
);

alter table private.ecommerce_product_share_promotion_approvals enable row level security;
revoke all on table private.ecommerce_product_share_promotion_approvals
  from public, anon, authenticated, service_role;

comment on table private.ecommerce_product_share_promotion_approvals is
  'Private administrator attestation for public individual-product promotion. Stores only the current publication fingerprint and review audit fields, never sanitary classification or product metadata.';

create or replace function private.ecommerce_product_share_pharmacy_classification_state(
  p_source public.pos_products
)
returns text
language plpgsql
immutable
security definer
set search_path = ''
as $function$
declare
  v_pharmacy jsonb;
  v_kind text;
  v_status text;
  v_fraction text;
  v_antibiotic text;
begin
  v_pharmacy := p_source.metadata -> 'pharmacy';
  if pg_catalog.jsonb_typeof(v_pharmacy) is distinct from 'object' then
    return 'classification_unknown';
  end if;

  v_kind := v_pharmacy ->> 'kind';
  v_status := v_pharmacy ->> 'status';
  v_fraction := v_pharmacy ->> 'fraction';
  v_antibiotic := v_pharmacy ->> 'antibiotic';

  if v_kind not in ('medicine', 'other') or v_kind is null then
    return 'classification_unknown';
  end if;
  if v_status is distinct from 'confirmed' then
    return 'classification_pending';
  end if;
  if v_antibiotic is not null and v_antibiotic not in ('true', 'false') then
    return 'classification_contradictory';
  end if;

  if v_kind = 'other' then
    if v_fraction is not null or v_antibiotic = 'true' then
      return 'classification_contradictory';
    end if;
    if p_source.requires_prescription is true
       or p_source.prescription_type in ('controlled', 'antibiotic', 'prescription') then
      return 'prescription_restricted';
    end if;
    if p_source.prescription_type is not null
       and p_source.prescription_type <> 'otc' then
      return 'classification_contradictory';
    end if;
    if p_source.requires_prescription is distinct from false then
      return 'classification_contradictory';
    end if;
    return 'candidate';
  end if;

  if v_fraction in ('I', 'II', 'III', 'IV') then
    return 'prescription_restricted';
  end if;
  if v_fraction not in ('V', 'VI') or v_fraction is null then
    return 'classification_unknown';
  end if;
  if v_antibiotic = 'true'
     or p_source.requires_prescription is distinct from false
     or p_source.prescription_type is distinct from 'otc' then
    return 'prescription_restricted';
  end if;

  return 'candidate';
end;
$function$;

revoke all on function private.ecommerce_product_share_pharmacy_classification_state(public.pos_products)
  from public, anon, authenticated, service_role;
grant execute on function private.ecommerce_product_share_pharmacy_classification_state(public.pos_products)
  to service_role;

create or replace function private.ecommerce_product_share_promotion_fingerprint(
  p_product public.ecommerce_published_products,
  p_source public.pos_products
)
returns text
language sql
stable
security definer
set search_path = ''
as $function$
  select pg_catalog.encode(extensions.digest(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(
      'ecom_product_share_public_promotion_v1',
      p_product.id,
      p_product.portal_id,
      p_product.license_id,
      p_product.source_type,
      p_product.local_product_ref,
      p_product.public_name,
      p_product.public_description,
      p_product.category_name,
      p_product.price,
      p_product.currency,
      p_product.image_url,
      p_source.id,
      p_source.license_id,
      p_source.is_active,
      p_source.deleted_at,
      p_source.metadata -> 'pharmacy',
      p_source.prescription_type,
      p_source.requires_prescription
    )::text,
    'UTF8'
  ), 'sha256'), 'hex');
$function$;

revoke all on function private.ecommerce_product_share_promotion_fingerprint(
  public.ecommerce_published_products, public.pos_products
) from public, anon, authenticated, service_role;
grant execute on function private.ecommerce_product_share_promotion_fingerprint(
  public.ecommerce_published_products, public.pos_products
) to service_role;

create or replace function private.ecommerce_product_share_promotion_state(
  p_product public.ecommerce_published_products
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_business_types text[];
  v_source_count bigint;
  v_source public.pos_products%rowtype;
  v_classification_state text;
  v_saved_fingerprint text;
begin
  if p_product.id is null or p_product.license_id is null then
    return 'source_unverified';
  end if;

  v_business_types := private.ecommerce_normalized_business_types(p_product.license_id);
  if coalesce(pg_catalog.cardinality(v_business_types), 0) = 0 then
    return 'business_unclassified';
  end if;
  if not ('farmacia' = any(v_business_types)) then
    return 'not_required';
  end if;

  if p_product.source_type is distinct from 'local_snapshot'
     or nullif(pg_catalog.btrim(coalesce(p_product.local_product_ref, '')), '') is null
     or not exists (
       select 1
       from public.ecommerce_portals portal
       where portal.id = p_product.portal_id
         and portal.license_id = p_product.license_id
         and portal.deleted_at is null
     ) then
    return 'source_unverified';
  end if;

  select pg_catalog.count(*) into v_source_count
  from public.pos_products source
  where source.id = p_product.local_product_ref
    and source.license_id = p_product.license_id;
  if v_source_count <> 1 then
    return 'source_unverified';
  end if;

  select source.* into v_source
  from public.pos_products source
  where source.id = p_product.local_product_ref
    and source.license_id = p_product.license_id
  limit 1;
  if not found then
    return 'source_unverified';
  end if;
  if v_source.deleted_at is not null or v_source.is_active is not true then
    return 'source_inactive';
  end if;

  v_classification_state := private.ecommerce_product_share_pharmacy_classification_state(v_source);
  if v_classification_state is distinct from 'candidate' then
    return v_classification_state;
  end if;

  select approval.promotion_fingerprint into v_saved_fingerprint
  from private.ecommerce_product_share_promotion_approvals approval
  where approval.published_product_id = p_product.id
    and approval.license_id = p_product.license_id
  limit 1;
  if not found then
    return 'approval_required';
  end if;

  if v_saved_fingerprint is distinct from
     private.ecommerce_product_share_promotion_fingerprint(p_product, v_source) then
    return 'approval_stale';
  end if;

  return 'approved';
exception
  when others then
    return 'source_unverified';
end;
$function$;

revoke all on function private.ecommerce_product_share_promotion_state(public.ecommerce_published_products)
  from public, anon, authenticated, service_role;
grant execute on function private.ecommerce_product_share_promotion_state(public.ecommerce_published_products)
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
  if coalesce(pg_catalog.cardinality(v_business_types), 0) = 0 then
    return false;
  end if;

  if 'farmacia' = any(v_business_types) then
    return private.ecommerce_product_share_promotion_state(p_product) = 'approved';
  end if;

  return true;
end;
$function$;

revoke all on function private.ecommerce_product_share_eligible(public.ecommerce_published_products)
  from public, anon, authenticated;
grant execute on function private.ecommerce_product_share_eligible(public.ecommerce_published_products)
  to service_role;

-- Keep any previously cached public catalog page from retaining a now-revoked
-- or newly approved sharing flag after a source classification/lifecycle edit.
create or replace function private.ecommerce_product_share_source_change_revision()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_old_license_id uuid;
  v_old_product_id text;
  v_new_license_id uuid;
  v_new_product_id text;
begin
  if tg_op = 'UPDATE' then
    if old.license_id is not distinct from new.license_id
       and old.id is not distinct from new.id
       and old.is_active is not distinct from new.is_active
       and old.deleted_at is not distinct from new.deleted_at
       and old.requires_prescription is not distinct from new.requires_prescription
       and old.prescription_type is not distinct from new.prescription_type
       and old.metadata -> 'pharmacy' is not distinct from new.metadata -> 'pharmacy' then
      return new;
    end if;
    v_old_license_id := old.license_id;
    v_old_product_id := old.id;
    v_new_license_id := new.license_id;
    v_new_product_id := new.id;
  else
    v_old_license_id := old.license_id;
    v_old_product_id := old.id;
  end if;

  delete from private.ecommerce_product_share_promotion_approvals approval
  using public.ecommerce_published_products published
  where approval.published_product_id = published.id
    and approval.license_id = published.license_id
    and published.source_type = 'local_snapshot'
    and (
      (published.license_id = v_old_license_id
       and published.local_product_ref = v_old_product_id)
      or (v_new_license_id is not null
          and published.license_id = v_new_license_id
          and published.local_product_ref = v_new_product_id)
    );

  update public.ecommerce_portals portal
  set catalog_revision = portal.catalog_revision + 1,
      updated_at = pg_catalog.now()
  where portal.deleted_at is null
    and (
      exists (
        select 1
        from public.ecommerce_published_products published
        where published.portal_id = portal.id
          and published.license_id = portal.license_id
          and published.source_type = 'local_snapshot'
          and published.local_product_ref = v_old_product_id
          and published.license_id = v_old_license_id
          and published.deleted_at is null
          and published.is_published is true
      )
      or (v_new_license_id is not null and exists (
        select 1
        from public.ecommerce_published_products published
        where published.portal_id = portal.id
          and published.license_id = portal.license_id
          and published.source_type = 'local_snapshot'
          and published.local_product_ref = v_new_product_id
          and published.license_id = v_new_license_id
          and published.deleted_at is null
          and published.is_published is true
      ))
    );

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$function$;

revoke all on function private.ecommerce_product_share_source_change_revision()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_ecommerce_product_share_source_change_revision on public.pos_products;
create trigger trg_ecommerce_product_share_source_change_revision
after update of id, license_id, is_active, deleted_at, metadata, prescription_type, requires_prescription
or delete on public.pos_products
for each row execute function private.ecommerce_product_share_source_change_revision();

create or replace function public.ecommerce_admin_set_product_share_promotion_eligibility(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_published_product_id uuid,
  p_eligible boolean,
  p_confirm_public_advertising boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_auth jsonb;
  v_license_id uuid;
  v_product public.ecommerce_published_products%rowtype;
  v_source public.pos_products%rowtype;
  v_state text;
  v_fingerprint text;
  v_portal_revision bigint;
  v_deleted_count integer := 0;
begin
  v_auth := private.ecommerce_admin_authorize_v2(
    p_license_key := p_license_key,
    p_device_fingerprint := p_device_fingerprint,
    p_security_token := p_security_token,
    p_staff_session_token := p_staff_session_token,
    p_rpc_name := 'ecommerce_admin_set_product_share_promotion_eligibility'
  );
  if coalesce((v_auth ->> 'success')::boolean, false) is not true then
    return v_auth;
  end if;
  if v_auth ->> 'device_role' is distinct from 'admin' then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_ADMIN_REQUIRED');
  end if;
  if p_published_product_id is null or p_eligible is null then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_INVALID');
  end if;

  v_license_id := (v_auth ->> 'license_id')::uuid;
  select published.* into v_product
  from public.ecommerce_published_products published
  where published.id = p_published_product_id
    and published.license_id = v_license_id
  limit 1
  for update;
  if v_product.id is null then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_NOT_FOUND');
  end if;

  if p_eligible is false then
    delete from private.ecommerce_product_share_promotion_approvals approval
    where approval.published_product_id = v_product.id
      and approval.license_id = v_license_id;
    get diagnostics v_deleted_count = row_count;
    if v_deleted_count > 0 then
      update public.ecommerce_portals portal
      set catalog_revision = portal.catalog_revision + 1,
          updated_at = pg_catalog.now()
      where portal.id = v_product.portal_id
        and portal.license_id = v_license_id
        and portal.deleted_at is null
      returning portal.catalog_revision into v_portal_revision;
    end if;
    return jsonb_build_object(
      'success', true,
      'status', 'revoked',
      'catalogRevision', v_portal_revision
    );
  end if;

  if p_confirm_public_advertising is not true then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_CONFIRMATION_REQUIRED');
  end if;
  if private.ecommerce_product_sharing_enabled(v_license_id) is not true then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REQUIRES_PRO');
  end if;
  if v_product.deleted_at is not null
     or v_product.is_published is not true
     or v_product.manual_available is not true then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE');
  end if;

  v_state := private.ecommerce_product_share_promotion_state(v_product);
  if v_state not in ('approval_required', 'approval_stale', 'approved') then
    return private.ecommerce_admin_error(
      'ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE',
      null,
      jsonb_build_object('status', v_state)
    );
  end if;

  select source.* into v_source
  from public.pos_products source
  where source.id = v_product.local_product_ref
    and source.license_id = v_license_id
    and source.deleted_at is null
    and source.is_active is true
  limit 1
  for share;
  if not found then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE');
  end if;

  -- Recheck after locking the source row so a concurrent classification change
  -- cannot turn an approved candidate into a restricted product mid-review.
  v_state := private.ecommerce_product_share_pharmacy_classification_state(v_source);
  if v_state is distinct from 'candidate' then
    return private.ecommerce_admin_error(
      'ECOMMERCE_PRODUCT_SHARE_REVIEW_INELIGIBLE',
      null,
      jsonb_build_object('status', v_state)
    );
  end if;

  v_fingerprint := private.ecommerce_product_share_promotion_fingerprint(v_product, v_source);
  insert into private.ecommerce_product_share_promotion_approvals (
    published_product_id,
    license_id,
    promotion_fingerprint,
    reviewed_by_device_id,
    reviewed_at
  ) values (
    v_product.id,
    v_license_id,
    v_fingerprint,
    (v_auth ->> 'device_id')::uuid,
    pg_catalog.now()
  )
  on conflict (published_product_id) do update
  set license_id = excluded.license_id,
      promotion_fingerprint = excluded.promotion_fingerprint,
      reviewed_by_device_id = excluded.reviewed_by_device_id,
      reviewed_at = excluded.reviewed_at;

  if v_state is distinct from 'approved' then
    update public.ecommerce_portals portal
    set catalog_revision = portal.catalog_revision + 1,
        updated_at = pg_catalog.now()
    where portal.id = v_product.portal_id
      and portal.license_id = v_license_id
      and portal.deleted_at is null
    returning portal.catalog_revision into v_portal_revision;
  end if;

  return jsonb_build_object(
    'success', true,
    'status', 'approved',
    'catalogRevision', v_portal_revision
  );
exception
  when others then
    return private.ecommerce_admin_error('ECOMMERCE_PRODUCT_SHARE_REVIEW_FAILED');
end;
$function$;

revoke all on function public.ecommerce_admin_set_product_share_promotion_eligibility(
  text, text, text, text, uuid, boolean, boolean
) from public, anon, authenticated;
grant execute on function public.ecommerce_admin_set_product_share_promotion_eligibility(
  text, text, text, text, uuid, boolean, boolean
) to anon, authenticated, service_role;

comment on function public.ecommerce_admin_set_product_share_promotion_eligibility(
  text, text, text, text, uuid, boolean, boolean
) is
  'Records or revokes an administrator attestation that the current pharmacy product publication may be shared publicly. Never permits prescription, controlled, antibiotic, unknown, contradictory, inactive, or unlinked products.';

do $ecommerce_share_admin_projection$
declare
  v_definition text;
  v_anchor text := $anchor$    'sharingAvailable',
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
  );$anchor$;
  v_replacement text := $replacement$    'sharingAvailable',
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
      private.ecommerce_product_share_promotion_state(p_product)
  );$replacement$;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure
  );
  if pg_catalog.strpos(v_definition, v_anchor) = 0
     or pg_catalog.strpos(v_definition, v_anchor) <> pg_catalog.strrpos(v_definition, v_anchor) then
    raise exception 'ECOMMERCE_PRODUCT_SHARE_ADMIN_PROJECTION_ANCHOR_INVALID';
  end if;
  execute pg_catalog.replace(v_definition, v_anchor, v_replacement);
end;
$ecommerce_share_admin_projection$;

commit;
