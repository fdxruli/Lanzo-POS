\set ON_ERROR_STOP on

do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then alter role service_role bypassrls; end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists dblink;
create schema if not exists private;
create schema if not exists vault;
create table vault.decrypted_secrets(name text primary key, decrypted_secret text not null);
create schema if not exists net;
create sequence public.lifecycle_test_net_request_id;
create table public.lifecycle_test_net_calls (
  request_id bigint primary key,
  url text not null,
  headers jsonb not null,
  body jsonb not null,
  timeout_milliseconds integer not null
);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
returns bigint language plpgsql set search_path = '' as $mock$
declare v_request_id bigint;
begin
  v_request_id := nextval('public.lifecycle_test_net_request_id');
  insert into public.lifecycle_test_net_calls(request_id, url, headers, body, timeout_milliseconds)
  values (v_request_id, $1, $2, $3, $4);
  return v_request_id;
end;
$mock$;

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
  v_claim_a record;
  v_claim_b record;
  v_worker_a uuid;
  v_worker_b uuid;
  v_enabled boolean;
  v_request_id bigint;
begin
  -- Destructive reconciliation is opt-in and disabled immediately after the
  -- migration. Missing and invalid control state must also fail closed.
  select enabled into v_enabled from private.storage_image_reconciliation_control where singleton = true;
  if v_enabled is distinct from false then raise exception 'Reconciliation control did not default to disabled.'; end if;
  v_path := 'public_uploads/' || v_hash || '/business-logo/00000000-0000-4000-8000-000000000001.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'business-logo', now() - interval '8 days');
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim.object_path is not null then raise exception 'Disabled reconciliation issued a destructive claim.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'pending'
     or (select claim_generation from public.storage_image_upload_lifecycle where object_path = v_path) <> 0 then
    raise exception 'Disabled reconciliation changed the eligible upload.';
  end if;

  delete from private.storage_image_reconciliation_control where singleton = true;
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim.object_path is not null then raise exception 'Missing reconciliation control did not fail closed.'; end if;
  insert into private.storage_image_reconciliation_control(singleton, enabled) values (true, false);
  alter table private.storage_image_reconciliation_control alter column enabled drop not null;
  update private.storage_image_reconciliation_control set enabled = null where singleton = true;
  select * into v_claim from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim.object_path is not null then raise exception 'Invalid reconciliation control did not fail closed.'; end if;
  update private.storage_image_reconciliation_control set enabled = false where singleton = true;
  alter table private.storage_image_reconciliation_control alter column enabled set not null;
  delete from public.storage_image_upload_lifecycle where object_path = v_path;
  update private.storage_image_reconciliation_control set enabled = true where singleton = true;

  -- A canonical persisted reference commits an upload and permanently keeps it.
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
  if exists (select 1 from public.claim_stale_storage_image_uploads(null, array['business-logo'], 5)) then
    raise exception 'A referenced image was claimed for deletion.';
  end if;

  -- An uploaded object cannot be attached by another license, despite its public URL.
  v_path := 'public_uploads/' || v_hash || '/product-image/22222222-2222-4222-8222-222222222222.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, status)
  values (v_path, v_license_id, v_hash, 'product-image', 'retained');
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

  -- Product images remain protected for offline catalogs on other devices and
  -- cannot be swept from Storage based only on age or server-side references.
  v_path := 'public_uploads/' || v_hash || '/product-image/33333333-3333-4333-8333-333333333333.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, status, created_at)
  values (v_path, v_license_id, v_hash, 'product-image', 'retained', now() - interval '8 days');
  if public.retain_storage_image_upload(v_path, v_hash) is not true then
    raise exception 'Legacy retention acknowledgement rejected a product already protected before signing.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'retained' then
    raise exception 'Retention acknowledgement unexpectedly mutated product status.';
  end if;
  if public.retain_storage_image_uploads(array[v_path], v_hash) <> 1 then
    raise exception 'Legacy batch acknowledgement did not report a protected product image.';
  end if;
  if exists (select 1 from public.claim_stale_storage_image_uploads(null, array['product-image'], 5)) then
    raise exception 'An offline product image was claimed without global offline reference knowledge.';
  end if;

  -- A generic retention request cannot pin branding indefinitely.
  v_path := 'public_uploads/' || v_hash || '/business-logo/33333333-3333-4333-8333-333333333333.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'business-logo', now() - interval '8 days');
  if public.retain_storage_image_upload(v_path, v_hash) is true then
    raise exception 'Generic retention accepted an abandoned branding upload.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'pending' then
    raise exception 'Rejected branding retention changed the lifecycle state.';
  end if;
  begin
    insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, status)
    values (
      'public_uploads/' || v_hash || '/business-cover/33333333-3333-4333-8333-333333333334.webp',
      v_license_id, v_hash, 'business-cover', 'retained'
    );
    raise exception 'Expected the product-only retention constraint to reject branding.';
  exception when check_violation then null;
  end;

  -- Claim uses row locks and SKIP LOCKED. Once claimed, new references fail.
  select * into v_claim_a
  from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim_a.object_path is distinct from v_path or v_claim_a.claim_generation <> 1 or v_claim_a.claim_token is null then
    raise exception 'An old abandoned branding upload was not claimed with a fencing token.';
  end if;
  if exists (select 1 from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5)) then
    raise exception 'A live deletion lease was claimed concurrently.';
  end if;
  begin
    insert into public.business_profiles(license_id, logo_url)
    values (v_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected a deleting image reference to be rejected.';
  exception when sqlstate '55000' then
    if sqlerrm <> 'IMAGE_UPLOAD_NOT_AVAILABLE' then raise; end if;
  end;

  -- Once disabled, no new claim is issued. A previously issued fencing claim
  -- remains non-referencable and may only be recovered after normal re-enable.
  update private.storage_image_reconciliation_control set enabled = false where singleton = true;
  select * into v_claim_b from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim_b.object_path is not null then raise exception 'Disabled control issued another claim during recovery.'; end if;

  -- A lost Storage response must leave the row in a fenced, non-referencable
  -- state. Recovery claims a new token/generation after backoff.
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_a.claim_token, v_claim_a.claim_generation, 'ambiguous'
  ) is not true then raise exception 'Ambiguous outcome was not recorded.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'delete_uncertain' then
    raise exception 'Ambiguous Storage outcome made the image pending or referencable.';
  end if;
  begin
    insert into public.business_profiles(license_id, logo_url)
    values (v_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected an uncertain deletion reference to be rejected.';
  exception when sqlstate '55000' then
    if sqlerrm <> 'IMAGE_UPLOAD_NOT_AVAILABLE' then raise; end if;
  end;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_a.claim_token, v_claim_a.claim_generation, 'ambiguous'
  ) is not true then raise exception 'Repeated ambiguous completion was not idempotent.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'delete_uncertain' then
    raise exception 'Deactivation reopened an uncertain image reference.';
  end if;
  update private.storage_image_reconciliation_control set enabled = true where singleton = true;
  update public.storage_image_upload_lifecycle set next_reconcile_at = now() - interval '1 second'
  where object_path = v_path;
  select * into v_claim_b
  from public.claim_stale_storage_image_uploads(v_hash, array['business-logo'], 5);
  if v_claim_b.object_path is distinct from v_path
     or v_claim_b.claim_generation <> v_claim_a.claim_generation + 1
     or v_claim_b.claim_token = v_claim_a.claim_token then
    raise exception 'Retry did not issue a new fencing token and generation.';
  end if;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_a.claim_token, v_claim_a.claim_generation, 'removed'
  ) is not false then raise exception 'An obsolete worker finalized a newer claim.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'deleting' then
    raise exception 'An obsolete completion changed the current deletion lease.';
  end if;
  begin
    insert into public.business_profiles(license_id, logo_url)
    values (v_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected a retrying deletion reference to be rejected.';
  exception when sqlstate '55000' then
    if sqlerrm <> 'IMAGE_UPLOAD_NOT_AVAILABLE' then raise; end if;
  end;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_b.claim_token, v_claim_b.claim_generation, 'absent'
  ) is not true then raise exception 'Confirmed absence did not finalize deletion.'; end if;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_b.claim_token, v_claim_b.claim_generation, 'absent'
  ) is not true then raise exception 'Repeated finalization was not idempotent.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'deleted' then
    raise exception 'Confirmed missing Storage object was not finalized.';
  end if;
  begin
    insert into public.business_profiles(license_id, logo_url)
    values (v_license_id, 'https://synthetic.invalid/images/' || v_path);
    raise exception 'Expected a deleted image reference to be rejected.';
  exception when sqlstate '55000' then
    if sqlerrm <> 'IMAGE_UPLOAD_NOT_AVAILABLE' then raise; end if;
  end;

  -- A known transient failure uses the same non-referencable retry state and
  -- bounded exponential backoff instead of reopening the object.
  v_path := 'public_uploads/' || v_hash || '/business-cover/77777777-7777-4777-8777-777777777777.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, v_license_id, v_hash, 'business-cover', now() - interval '8 days');
  select * into v_claim_a
  from public.claim_stale_storage_image_uploads(v_hash, array['business-cover'], 5);
  if v_claim_a.object_path is distinct from v_path then raise exception 'Transient failure fixture was not claimed.'; end if;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_a.claim_token, v_claim_a.claim_generation, 'transient'
  ) is not true then raise exception 'Transient Storage failure did not enter retry state.'; end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'delete_uncertain'
     or (select reconcile_attempts from public.storage_image_upload_lifecycle where object_path = v_path) <> 1
     or (select next_reconcile_at from public.storage_image_upload_lifecycle where object_path = v_path) <= now() then
    raise exception 'Transient Storage failure did not preserve the safe backoff state.';
  end if;

  -- An expired worker claim may be recovered, but the old worker is fenced.
  v_path := 'public_uploads/' || v_hash || '/business-cover/44444444-4444-4444-8444-444444444444.webp';
  insert into public.storage_image_upload_lifecycle(
    object_path, license_id, license_key_hash, purpose, status, created_at, changed_at,
    claim_token, claim_generation, lease_expires_at
  ) values (
    v_path, v_license_id, v_hash, 'business-cover', 'deleting', now() - interval '8 days',
    now() - interval '26 minutes', '44444444-4444-4444-8444-444444444445', 1, now() - interval '1 minute'
  );
  select * into v_claim_b from public.claim_stale_storage_image_uploads(null, array['business-cover'], 5);
  if v_claim_b.object_path is distinct from v_path or v_claim_b.claim_generation <> 2 then
    raise exception 'An expired claim was not recoverable with a higher fencing generation.';
  end if;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, '44444444-4444-4444-8444-444444444445', 1, 'removed'
  ) is not false then raise exception 'A stale worker finalized an expired lease.'; end if;
  if public.finish_storage_image_upload_reconciliation(
    v_path, v_hash, v_claim_b.claim_token, v_claim_b.claim_generation, 'removed'
  ) is not true then raise exception 'The current recovery claim could not finalize.'; end if;

  -- Reconciler global leasing serializes scheduled invocations and fences a
  -- late release after lease expiry/recovery.
  select public.acquire_storage_image_reconciliation_worker() into v_worker_a;
  select public.acquire_storage_image_reconciliation_worker() into v_worker_b;
  if v_worker_a is null or v_worker_b is not null then
    raise exception 'A second scheduled worker acquired an active global lease.';
  end if;
  update private.storage_image_reconciliation_worker_lease
    set lease_expires_at = now() - interval '1 second' where singleton = true;
  select public.acquire_storage_image_reconciliation_worker() into v_worker_b;
  if v_worker_b is null or v_worker_b = v_worker_a then
    raise exception 'An expired worker lease was not recovered with a new token.';
  end if;
  if public.release_storage_image_reconciliation_worker(v_worker_a) is not false then
    raise exception 'A stale worker released a newer global lease.';
  end if;
  if public.release_storage_image_reconciliation_worker(v_worker_b) is not true
     or public.release_storage_image_reconciliation_worker(v_worker_b) is not false then
    raise exception 'Current worker release was not idempotent.';
  end if;

  -- A persisted version is a reference even after the current portal unlinks it.
  v_path := 'public_uploads/' || v_other_hash || '/business-cover/66666666-6666-4666-8666-666666666666.webp';
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose)
  values (v_path, v_other_license_id, v_other_hash, 'business-cover');
  insert into public.ecommerce_portals(id, license_id) values ('20000000-0000-4000-8000-000000000002', v_other_license_id);
  insert into public.ecommerce_site_versions(id, portal_id, document)
  values ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002',
    jsonb_build_object('cover', 'https://synthetic.invalid/images/' || v_path));
  if not private.storage_image_upload_is_referenced(v_path) then
    raise exception 'A historical ecommerce site version reference was missed.';
  end if;
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'committed' then
    raise exception 'A historical site version did not commit the image.';
  end if;

  update private.storage_image_reconciliation_control set enabled = false where singleton = true;
  select enabled into v_enabled from private.storage_image_reconciliation_control where singleton = true;
  if v_enabled is distinct from false then raise exception 'The maintenance scheduler must remain dormant after migration.'; end if;
  if private.dispatch_storage_image_reconciliation() is not null
     or exists (select 1 from public.lifecycle_test_net_calls) then
    raise exception 'The disabled scheduler sent a maintenance request.';
  end if;
  insert into vault.decrypted_secrets(name, decrypted_secret) values
    ('image_lifecycle_project_url', 'https://synthetic-project-ref.supabase.co'),
    ('image_lifecycle_edge_jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiIsImV4cCI6MjAwMDAwMDAwMH0.signature'),
    ('image_lifecycle_publishable_key', 'sb_publishable_synthetic_key_123456'),
    ('image_lifecycle_worker_token', repeat('a', 64));
  update private.storage_image_reconciliation_control set enabled = true where singleton = true;
  update vault.decrypted_secrets
    set decrypted_secret = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiZXhwIjoyMDAwMDAwMDAwfQ.signature'
    where name = 'image_lifecycle_edge_jwt';
  begin
    perform private.dispatch_storage_image_reconciliation();
    raise exception 'Expected scheduler to reject a privileged gateway JWT.';
  exception when raise_exception then
    if sqlerrm <> 'IMAGE_LIFECYCLE_SCHEDULER_SECRETS_INVALID' then raise; end if;
  end;
  if exists (select 1 from public.lifecycle_test_net_calls) then
    raise exception 'Invalid gateway identity reached pg_net.';
  end if;
  update vault.decrypted_secrets
    set decrypted_secret = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiIsImV4cCI6MjAwMDAwMDAwMH0.signature'
    where name = 'image_lifecycle_edge_jwt';
  select private.dispatch_storage_image_reconciliation() into v_request_id;
  if v_request_id is null or not exists (
    select 1 from public.lifecycle_test_net_calls c
    where c.request_id = v_request_id
      and c.url = 'https://synthetic-project-ref.supabase.co/functions/v1/manage-image-upload-lifecycle'
      and c.body = '{}'::jsonb and c.timeout_milliseconds = 180000
      and c.headers->>'Authorization' = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiIsImV4cCI6MjAwMDAwMDAwMH0.signature'
      and c.headers->>'apikey' = 'sb_publishable_synthetic_key_123456'
      and c.headers->>'x-image-lifecycle-worker-token' = repeat('a', 64)
  ) then raise exception 'The Vault-backed scheduler did not enqueue the Edge request.'; end if;
  if not exists (select 1 from private.storage_image_reconciliation_dispatches where request_id = v_request_id) then
    raise exception 'The async request id was not retained for operational correlation.';
  end if;
  update private.storage_image_reconciliation_control set enabled = false where singleton = true;
  if has_function_privilege('anon', 'private.activate_storage_image_reconciliation()', 'EXECUTE')
     or has_function_privilege('authenticated', 'private.activate_storage_image_reconciliation()', 'EXECUTE')
     or has_function_privilege('service_role', 'private.activate_storage_image_reconciliation()', 'EXECUTE') then
    raise exception 'The private scheduler activation function is callable through the API.';
  end if;

  if has_table_privilege('anon', 'public.storage_image_upload_lifecycle', 'SELECT')
     or has_table_privilege('authenticated', 'public.storage_image_upload_lifecycle', 'SELECT')
     or not has_table_privilege('service_role', 'public.storage_image_upload_lifecycle', 'SELECT') then
    raise exception 'Lifecycle table grants are wider or narrower than expected.';
  end if;
  if has_table_privilege('service_role', 'private.storage_image_reconciliation_runs', 'SELECT')
     or has_table_privilege('authenticated', 'private.storage_image_reconciliation_runs', 'SELECT') then
    raise exception 'Run telemetry is directly exposed outside the function owner.';
  end if;
end;
$test$;

-- Commit the abandoned row before opening the competing transaction so both
-- sessions observe the same candidate in the real PostgreSQL lock test.
insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
select
  'public_uploads/' || encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex') ||
    '/business-logo/55555555-5555-4555-8555-555555555555.webp',
  '10000000-0000-4000-8000-000000000001',
  encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex'),
  'business-logo', now() - interval '8 days';

do $reference_race$
declare
  v_path text := 'public_uploads/' || encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex') ||
    '/business-logo/55555555-5555-4555-8555-555555555555.webp';
  v_license_id uuid := '10000000-0000-4000-8000-000000000001';
  v_remote_status text;
  v_claim record;
begin
  -- A reference racing from another transaction locks and commits the ledger
  -- row. FOR UPDATE SKIP LOCKED must keep the competing worker from claiming it.
  perform dblink_connect('reference_race', 'dbname=' || current_database());
  perform dblink_exec('reference_race', 'begin');
  perform dblink_exec('reference_race', format(
    'insert into public.business_profiles(license_id, logo_url) values (%L::uuid, %L)',
    v_license_id, 'https://synthetic.invalid/images/' || v_path
  ));
  select remote.status into v_remote_status
  from dblink('reference_race', format(
    'select status from public.storage_image_upload_lifecycle where object_path = %L', v_path
  )) as remote(status text);
  if v_remote_status is distinct from 'committed' then
    raise exception 'Competing transaction did not stage its committed reference state.';
  end if;
  select * into v_claim from public.claim_stale_storage_image_uploads(null, array['business-logo'], 5);
  if v_claim.object_path is not null then
    raise exception 'Concurrent reference did not fence claimant with SKIP LOCKED.';
  end if;
  perform dblink_exec('reference_race', 'commit');
  perform dblink_disconnect('reference_race');
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'committed' then
    raise exception 'Concurrent reference was not committed before cleanup.';
  end if;
end;
$reference_race$;

update private.storage_image_reconciliation_control set enabled = true where singleton = true;

do $reconciliation_switch_race$
declare
  v_path text := 'public_uploads/' || encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex') ||
    '/business-logo/55555555-5555-4555-8555-555555555556.webp';
  v_hash text := encode(extensions.digest(convert_to('synthetic-owner-one', 'UTF8'), 'sha256'), 'hex');
  v_count integer;
  v_remote_busy integer;
begin
  insert into public.storage_image_upload_lifecycle(object_path, license_id, license_key_hash, purpose, created_at)
  values (v_path, '10000000-0000-4000-8000-000000000001', v_hash, 'business-logo', now() - interval '8 days');

  -- Hold the disable transaction open while a claim observes its prior MVCC
  -- version. The FOR SHARE lock in the claim RPC must wait, then recheck false.
  perform dblink_connect('reconciliation_switch', 'dbname=' || current_database());
  perform dblink_connect('reconciliation_claim', 'dbname=' || current_database());
  perform dblink_exec('reconciliation_switch', 'begin');
  perform dblink_exec('reconciliation_switch',
    'update private.storage_image_reconciliation_control set enabled = false where singleton = true');
  perform dblink_send_query('reconciliation_claim', format(
    'select object_path, license_key_hash, purpose, claim_token, claim_generation ' ||
    'from public.claim_stale_storage_image_uploads(%L, array[''business-logo''], 5)', v_hash
  ));
  select dblink_is_busy('reconciliation_claim') into v_remote_busy;
  if v_remote_busy <> 1 then
    raise exception 'Claim did not serialize behind the in-progress deactivation.';
  end if;
  perform dblink_exec('reconciliation_switch', 'commit');
  select count(*) into v_count
  from dblink_get_result('reconciliation_claim') as claim(
    object_path text, license_key_hash text, purpose text, claim_token uuid, claim_generation bigint
  );
  if v_count <> 0 then raise exception 'A claim crossed the committed disabled control boundary.'; end if;
  perform dblink_disconnect('reconciliation_claim');
  perform dblink_disconnect('reconciliation_switch');
  if (select status from public.storage_image_upload_lifecycle where object_path = v_path) <> 'pending'
     or (select claim_generation from public.storage_image_upload_lifecycle where object_path = v_path) <> 0 then
    raise exception 'A claim blocked by deactivation changed lifecycle state.';
  end if;
  update private.storage_image_reconciliation_control set enabled = true where singleton = true;
end;
$reconciliation_switch_race$;

select 'storage image lifecycle fixture passed' as result;
