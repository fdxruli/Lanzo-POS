\set ON_ERROR_STOP on

do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then alter role service_role bypassrls; end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists private;

create table public.licenses (
  id uuid primary key,
  license_key text not null unique
);
create table public.business_profiles (id uuid primary key default gen_random_uuid(), license_id uuid not null, logo_url text);
create table public.pos_products (id text primary key, license_id uuid not null, image_url text, image_ref text, metadata jsonb);
create table public.ecommerce_portals (id uuid primary key, license_id uuid not null, logo_url text, cover_image_url text, metadata jsonb);
create table public.ecommerce_site_documents (portal_id uuid primary key, draft_document jsonb);
create table public.ecommerce_site_versions (id uuid primary key, portal_id uuid not null, document jsonb);
create table public.ecommerce_published_products (id uuid primary key, license_id uuid not null, portal_id uuid, image_url text, image_ref text, metadata jsonb);
create table public.ecommerce_published_product_variants (id uuid primary key, license_id uuid not null, portal_id uuid, image_url text, image_ref text, metadata jsonb);
create table public.customer_message_outbox (id uuid primary key, license_id uuid not null, image_storage_path text);

\ir ../../migrations/20261216133500_arch_backend_authority_02_image_lifecycle.sql

insert into public.licenses (id, license_key) values
  ('10000000-0000-4000-8000-000000000001', 'synthetic-owner-one'),
  ('10000000-0000-4000-8000-000000000002', 'synthetic-owner-two');

do $test$
declare
  v_license_id uuid := '10000000-0000-4000-8000-000000000001';
  v_other_license_id uuid := '10000000-0000-4000-8000-000000000002';
  v_hash text := encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex');
  v_other_hash text := encode(extensions.digest(convert_to('synthetic-owner-two', 'UTF8'), 'sha256'), 'hex');
  v_path text;
  v_claim record;
begin
  v_path := 'public_uploads/' || v_hash || '/business-logo/11111111-1111-4111-8111-111111111111.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose)
  values (v_path, v_license_id, v_hash, 'business-logo');
  if private.storage_image_upload_is_referenced(v_path) then
    raise exception 'An unreferenced pending upload was treated as committed.';
  end if;
  insert into public.business_profiles(license_id, logo_url)
  values (v_license_id, 'https://synthetic.invalid/storage/v1/object/public/images/' || v_path);
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'committed' then
    raise exception 'A canonical business profile reference did not commit its image.';
  end if;
  if not private.storage_image_upload_is_referenced(v_path) then
    raise exception 'Lifecycle reference query missed a persisted logo.';
  end if;
  if exists (select 1 from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 10)) then
    raise exception 'A referenced image was claimed for deletion.';
  end if;

  -- An uploaded object cannot be attached by another license, even though the
  -- URL itself is public. A SQL error is expected and the row remains absent.
  v_path := 'public_uploads/' || v_hash || '/product-image/22222222-2222-4222-8222-222222222222.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose)
  values (v_path, v_license_id, v_hash, 'product-image');
  begin
    insert into public.pos_products(id, license_id, image_url)
    values ('cross-tenant-fixture', v_other_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected cross-tenant image reference to be rejected.';
  exception when sqlstate '42501' then
    if sqlerrm <> 'IMAGE_UPLOAD_TENANT_MISMATCH' then raise; end if;
  end;
  if exists (select 1 from public.pos_products where id = 'cross-tenant-fixture') then
    raise exception 'Cross-tenant reference was persisted.';
  end if;

  -- Product routes may still be referenced by offline local catalogs on other
  -- devices. Staleness alone is not authority to delete them.
  v_path := 'public_uploads/' || v_hash || '/product-image/33333333-3333-4333-8333-333333333333.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'product-image', now() - interval '8 days');
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['product-image'], 10);
  if v_claim.object_path is not null then raise exception 'An offline product image was claimed without a server reference.'; end if;

  -- An old unreferenced branding upload can be claimed after the signed URL
  -- lifetime plus the seven-day grace. A reference racing after claim fails.
  v_path := 'public_uploads/' || v_hash || '/business-logo/33333333-3333-4333-8333-333333333333.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'business-logo', now() - interval '8 days');
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 10);
  if v_claim.object_path is distinct from v_path then raise exception 'Stale branding upload was not claimed.'; end if;
  begin
    insert into public.business_profiles(license_id, logo_url)
    values (v_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected a deleting image reference to be rejected.';
  exception when sqlstate '55000' then
    if sqlerrm <> 'IMAGE_UPLOAD_NOT_AVAILABLE' then raise; end if;
  end;
  if public.finish_storage_image_upload_reconciliation(v_path, v_hash, false) is not true then
    raise exception 'Failed to release a failed Storage deletion for retry.';
  end if;
  update public.storage_image_upload_lifecycle set next_reconcile_at = now() - interval '1 second'
  where object_path = v_path;
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 10);
  if v_claim.object_path is distinct from v_path then raise exception 'Released retry was not claimable.'; end if;
  if public.finish_storage_image_upload_reconciliation(v_path, v_hash, true) is not true then
    raise exception 'Failed to finalize a removed Storage object.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'deleted' then
    raise exception 'Storage removal state was not finalized.';
  end if;

  -- An offline-saved local product is retained until a server reference
  -- commits. A stale lease is not proof that every device discarded its copy.
  v_path := 'public_uploads/' || v_hash || '/product-image/66666666-6666-4666-8666-666666666666.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'product-image', now() - interval '8 days');
  if public.retain_storage_image_upload(v_path, v_hash) is not true then
    raise exception 'Single-image retention did not accept its ledger object.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'retained' then
    raise exception 'Single-image retention did not change pending to retained.';
  end if;
  update public.storage_image_upload_lifecycle
    set next_reconcile_at = now() - interval '1 second', changed_at = now() - interval '31 days'
    where object_path = v_path;
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['product-image'], 10);
  if v_claim.object_path is not null then raise exception 'An expired product-image lease was deleted without global reference knowledge.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'retained' then
    raise exception 'An expired product-image lease lost its protective state.';
  end if;

  v_path := 'public_uploads/' || v_hash || '/product-image/77777777-7777-4777-8777-777777777777.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'product-image', now() - interval '8 days');
  if public.retain_storage_image_uploads(array[v_path], v_hash) <> 1 then
    raise exception 'Batched local product retention did not match its ledger object.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'retained' then
    raise exception 'Batched local product retention did not update its image.';
  end if;

  -- A crashed Edge invocation can leave a claim in deleting. After the lease
  -- expires, a later authorized reconciler may retry the exact path.
  v_path := 'public_uploads/' || v_hash || '/business-logo/55555555-5555-4555-8555-555555555555.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, status, created_at, changed_at)
  values (v_path, v_license_id, v_hash, 'business-logo', 'deleting', now() - interval '8 days', now() - interval '16 minutes');
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 10);
  if v_claim.object_path is distinct from v_path then raise exception 'Expired deleting lease was not recoverable.'; end if;
  if public.finish_storage_image_upload_reconciliation(v_path, v_hash, true) is not true then
    raise exception 'Recovered Storage deletion was not finalized.';
  end if;

  -- JSON design snapshots and exact storage paths are included in the reference
  -- scan, preserving versions and message attachments after unlinking.
  v_path := 'public_uploads/' || v_other_hash || '/business-cover/44444444-4444-4444-8444-444444444444.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose)
  values (v_path, v_other_license_id, v_other_hash, 'business-cover');
  insert into public.ecommerce_portals(id, license_id) values ('20000000-0000-4000-8000-000000000002', v_other_license_id);
  insert into public.ecommerce_site_versions(id, portal_id, document)
  values ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', jsonb_build_object('cover', 'https://synthetic.invalid/images/' || v_path));
  if not private.storage_image_upload_is_referenced(v_path) then
    raise exception 'A historical ecommerce site version reference was missed.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'committed' then
    raise exception 'A historical site version did not commit the image.';
  end if;

  if has_table_privilege('anon', 'public.storage_image_upload_lifecycle', 'SELECT')
     or has_table_privilege('authenticated', 'public.storage_image_upload_lifecycle', 'SELECT')
     or not has_table_privilege('service_role', 'public.storage_image_upload_lifecycle', 'SELECT') then
    raise exception 'Lifecycle table grants are wider or narrower than expected.';
  end if;
end;
$test$;

select 'storage image lifecycle fixture passed' as result;
