begin;
set local lock_timeout = '3s';

-- Track only newly authorized paths. Historical objects remain outside this
-- ledger because their ownership and external references cannot be inferred.
create table public.storage_image_upload_lifecycle (
  object_path text primary key,
  license_id uuid not null references public.licenses(id) on delete restrict,
  license_key_hash text not null check (license_key_hash ~ '^[a-f0-9]{64}$'),
  purpose text not null check (purpose in (
    'business-logo', 'business-cover', 'product-image', 'category-image',
    'restaurant-item-image', 'profile-image', 'misc'
  )),
  status text not null default 'pending' check (status in (
    'pending', 'retained', 'committed', 'deleting', 'delete_uncertain', 'deleted'
  )),
  created_at timestamptz not null default now(),
  changed_at timestamptz not null default now(),
  reconcile_attempts integer not null default 0 check (reconcile_attempts >= 0),
  next_reconcile_at timestamptz not null default now(),
  claim_token uuid,
  claim_generation bigint not null default 0 check (claim_generation >= 0),
  lease_expires_at timestamptz,
  last_finished_claim_generation bigint,
  constraint storage_image_upload_retention_is_product_only check (
    status <> 'retained' or purpose = 'product-image'
  ),
  constraint storage_image_upload_deleting_lease check (
    (status = 'deleting' and claim_token is not null and lease_expires_at is not null)
    or (status <> 'deleting' and lease_expires_at is null)
  ),
  constraint storage_image_upload_lifecycle_path_contract check (
    object_path ~ (
      '^public_uploads/' || license_key_hash ||
      '/(business-logo|business-cover|product-image|category-image|restaurant-item-image|profile-image|misc)/' ||
      '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|gif)$'
    )
  )
);

create index storage_image_upload_lifecycle_pending_idx
  on public.storage_image_upload_lifecycle (purpose, next_reconcile_at, created_at)
  where status in ('pending', 'delete_uncertain') and purpose in ('business-logo', 'business-cover');
create index storage_image_upload_lifecycle_deleting_idx
  on public.storage_image_upload_lifecycle (lease_expires_at, created_at)
  where status = 'deleting';
alter table public.storage_image_upload_lifecycle enable row level security;
alter table public.storage_image_upload_lifecycle force row level security;
revoke all on table public.storage_image_upload_lifecycle from public, anon, authenticated;
grant select, insert, update on table public.storage_image_upload_lifecycle to service_role;

create or replace function private.storage_image_upload_paths(p_value jsonb)
returns setof text
language sql immutable security definer set search_path = ''
as $function$
  with recursive nodes(value) as (
    select p_value
    union all
    select nested.value
    from nodes n
    cross join lateral (
      select e.value from jsonb_each(case when jsonb_typeof(n.value) = 'object' then n.value else '{}'::jsonb end) e
      union all
      select a.value from jsonb_array_elements(case when jsonb_typeof(n.value) = 'array' then n.value else '[]'::jsonb end) a
    ) nested
  ),
  matches(path) as (
    select matched[1]
    from nodes n
    cross join lateral regexp_matches(
      case when jsonb_typeof(n.value) = 'string' then n.value #>> '{}' else '' end,
      '(public_uploads/[a-f0-9]{64}/(business-logo|business-cover|product-image|category-image|restaurant-item-image|profile-image|misc)/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|gif))',
      'g'
    ) as matched
    where jsonb_typeof(n.value) = 'string' and position('public_uploads/' in n.value #>> '{}') > 0
  )
  select distinct path from matches;
$function$;

create or replace function private.storage_image_upload_is_referenced(p_object_path text)
returns boolean
language sql stable security definer set search_path = ''
as $function$
  select
    exists (select 1 from public.business_profiles r where position(p_object_path in coalesce(r.logo_url, '')) > 0)
    or exists (select 1 from public.pos_products r where position(p_object_path in coalesce(r.image_url, '')) > 0 or r.image_ref = p_object_path or position(p_object_path in coalesce(r.metadata::text, '')) > 0)
    or exists (select 1 from public.ecommerce_portals r where position(p_object_path in coalesce(r.logo_url, '')) > 0 or position(p_object_path in coalesce(r.cover_image_url, '')) > 0 or position(p_object_path in coalesce(r.metadata::text, '')) > 0)
    or exists (select 1 from public.ecommerce_site_documents r where position(p_object_path in coalesce(r.draft_document::text, '')) > 0)
    or exists (select 1 from public.ecommerce_site_versions r where position(p_object_path in coalesce(r.document::text, '')) > 0)
    or exists (select 1 from public.ecommerce_published_products r where position(p_object_path in coalesce(r.image_url, '')) > 0 or r.image_ref = p_object_path or position(p_object_path in coalesce(r.metadata::text, '')) > 0)
    or exists (select 1 from public.ecommerce_published_product_variants r where position(p_object_path in coalesce(r.image_url, '')) > 0 or r.image_ref = p_object_path or position(p_object_path in coalesce(r.metadata::text, '')) > 0)
    or exists (select 1 from public.customer_message_outbox r where r.image_storage_path = p_object_path);
$function$;

create or replace function private.guard_storage_image_upload_reference()
returns trigger
language plpgsql security definer set search_path = ''
as $function$
declare
  v_row jsonb;
  v_path text;
  v_license_id uuid;
  v_license_key text;
  v_license_hash text;
  v_lifecycle public.storage_image_upload_lifecycle%rowtype;
begin
  if tg_op = 'DELETE' then return old; end if;
  v_row := to_jsonb(new);
  v_license_id := nullif(v_row->>'license_id', '')::uuid;
  if v_license_id is null and nullif(v_row->>'portal_id', '') is not null then
    select p.license_id into v_license_id from public.ecommerce_portals p where p.id = (v_row->>'portal_id')::uuid;
  end if;

  -- Scan only columns that can contain a durable image reference. Product and
  -- branding rows may keep provenance in metadata; no unrelated row data is
  -- serialized by this trigger.
  v_row := case tg_table_name
    when 'business_profiles' then jsonb_build_object('logo_url', v_row->'logo_url')
    when 'pos_products' then jsonb_build_object('image_url', v_row->'image_url', 'image_ref', v_row->'image_ref', 'metadata', v_row->'metadata')
    when 'ecommerce_portals' then jsonb_build_object('logo_url', v_row->'logo_url', 'cover_image_url', v_row->'cover_image_url', 'metadata', v_row->'metadata')
    when 'ecommerce_site_documents' then jsonb_build_object('draft_document', v_row->'draft_document')
    when 'ecommerce_site_versions' then jsonb_build_object('document', v_row->'document')
    when 'ecommerce_published_products' then jsonb_build_object('image_url', v_row->'image_url', 'image_ref', v_row->'image_ref', 'metadata', v_row->'metadata')
    when 'ecommerce_published_product_variants' then jsonb_build_object('image_url', v_row->'image_url', 'image_ref', v_row->'image_ref', 'metadata', v_row->'metadata')
    when 'customer_message_outbox' then jsonb_build_object('image_storage_path', v_row->'image_storage_path')
    else '{}'::jsonb
  end;

  for v_path in select private.storage_image_upload_paths(v_row)
  loop
    select * into v_lifecycle from public.storage_image_upload_lifecycle l
    where l.object_path = v_path for update;
    -- Unregistered historic and external URLs remain compatible.
    if not found then continue; end if;
    if v_license_id is null then raise exception 'IMAGE_UPLOAD_OWNER_UNVERIFIED' using errcode = '55000'; end if;

    select l.license_key into v_license_key from public.licenses l where l.id = v_license_id;
    if v_license_key is null then raise exception 'IMAGE_UPLOAD_OWNER_UNVERIFIED' using errcode = '55000'; end if;
    v_license_hash := encode(extensions.digest(convert_to(v_license_key, 'UTF8'), 'sha256'), 'hex');
    if v_lifecycle.license_id <> v_license_id
       or v_lifecycle.license_key_hash <> v_license_hash
       or position('/' || v_license_hash || '/' in '/' || v_path || '/') = 0 then
      raise exception 'IMAGE_UPLOAD_TENANT_MISMATCH' using errcode = '42501';
    end if;
    if v_lifecycle.status in ('deleting', 'delete_uncertain', 'deleted') then
      raise exception 'IMAGE_UPLOAD_NOT_AVAILABLE' using errcode = '55000';
    end if;
    if v_lifecycle.status in ('pending', 'retained') then
      update public.storage_image_upload_lifecycle
        set status = 'committed', changed_at = now()
        where object_path = v_path and status = v_lifecycle.status;
    end if;
  end loop;
  return new;
end;
$function$;

revoke all on function private.storage_image_upload_paths(jsonb) from public, anon, authenticated;
revoke all on function private.storage_image_upload_is_referenced(text) from public, anon, authenticated;
revoke all on function private.guard_storage_image_upload_reference() from public, anon, authenticated;
grant execute on function private.storage_image_upload_paths(jsonb) to service_role;
grant execute on function private.storage_image_upload_is_referenced(text) to service_role;

create trigger storage_image_upload_reference_guard before insert or update of logo_url on public.business_profiles for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of image_url, image_ref, metadata on public.pos_products for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of logo_url, cover_image_url, metadata on public.ecommerce_portals for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of draft_document on public.ecommerce_site_documents for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of document on public.ecommerce_site_versions for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of image_url, image_ref, metadata on public.ecommerce_published_products for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of image_url, image_ref, metadata on public.ecommerce_published_product_variants for each row execute function private.guard_storage_image_upload_reference();
create trigger storage_image_upload_reference_guard before insert or update of image_storage_path on public.customer_message_outbox for each row execute function private.guard_storage_image_upload_reference();

-- Retention remains callable for clients that already know this RPC, but it
-- is now a read-only acknowledgement. Product uploads are protected before
-- signed credentials are issued; generic retention can never pin branding.
create or replace function public.retain_storage_image_upload(p_object_path text, p_license_key_hash text)
returns boolean language sql security definer set search_path = ''
as $function$
  select exists (
    select 1 from public.storage_image_upload_lifecycle l
    where l.object_path = p_object_path
      and l.license_key_hash = p_license_key_hash
      and l.purpose = 'product-image'
      and l.status in ('retained', 'committed')
  );
$function$;

create or replace function public.retain_storage_image_uploads(p_object_paths text[], p_license_key_hash text)
returns integer language plpgsql security definer set search_path = ''
as $function$
declare v_count integer;
begin
  if p_license_key_hash is null or p_license_key_hash !~ '^[a-f0-9]{64}$'
     or p_object_paths is null or cardinality(p_object_paths) > 100 then
    raise exception 'IMAGE_UPLOAD_RETENTION_INPUT_INVALID' using errcode = '22023';
  end if;
  select count(*)::integer into v_count
  from public.storage_image_upload_lifecycle l
  where l.license_key_hash = p_license_key_hash
    and l.object_path = any(p_object_paths)
    and l.purpose = 'product-image'
    and l.status in ('retained', 'committed');
  return v_count;
end;
$function$;

create or replace function public.claim_stale_storage_image_uploads(
  p_license_key_hash text, p_allowed_purposes text[], p_limit integer default 5
)
returns table(
  object_path text,
  license_key_hash text,
  purpose text,
  claim_token uuid,
  claim_generation bigint
)
language plpgsql security definer set search_path = ''
as $function$
declare v_row record;
begin
  if (p_license_key_hash is not null and p_license_key_hash !~ '^[a-f0-9]{64}$')
     or p_allowed_purposes is null or p_limit is null or p_limit < 1 or p_limit > 5 then
    raise exception 'IMAGE_UPLOAD_RECONCILIATION_INPUT_INVALID' using errcode = '22023';
  end if;

  -- This is the canonical destructive-operation switch. Lock the enabled row
  -- until this RPC transaction commits so deactivation serializes with claims:
  -- once deactivation returns, no later claim can have observed enabled=true.
  -- A missing row, NULL/false value, or query error fails closed. The latter
  -- propagates to callers, which must not continue to Storage on RPC failure.
  perform 1
  from private.storage_image_reconciliation_control c
  where c.singleton = true and c.enabled is true
  for share;
  if not found then return; end if;

  for v_row in
    select l.object_path, l.license_key_hash, l.purpose
    from public.storage_image_upload_lifecycle l
    where (p_license_key_hash is null or l.license_key_hash = p_license_key_hash)
      and l.purpose = any(p_allowed_purposes)
      and l.purpose in ('business-logo', 'business-cover')
      and (
        (l.status = 'pending' and l.created_at < now() - interval '7 days' and l.next_reconcile_at <= now())
        or (l.status = 'delete_uncertain' and l.next_reconcile_at <= now())
        or (l.status = 'deleting' and l.lease_expires_at <= now())
      )
      and not private.storage_image_upload_is_referenced(l.object_path)
    order by l.next_reconcile_at, l.created_at, l.object_path
    limit p_limit
    for update skip locked
  loop
    update public.storage_image_upload_lifecycle l
      set status = 'deleting', changed_at = now(), claim_token = pg_catalog.gen_random_uuid(),
          claim_generation = l.claim_generation + 1, lease_expires_at = now() + interval '25 minutes'
      where l.object_path = v_row.object_path
        and l.status in ('pending', 'delete_uncertain', 'deleting')
      returning l.claim_token, l.claim_generation into claim_token, claim_generation;
    if found then
      object_path := v_row.object_path;
      license_key_hash := v_row.license_key_hash;
      purpose := v_row.purpose;
      return next;
    end if;
  end loop;
end;
$function$;

create or replace function public.finish_storage_image_upload_reconciliation(
  p_object_path text,
  p_license_key_hash text,
  p_claim_token uuid,
  p_claim_generation bigint,
  p_outcome text
)
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_changed integer;
begin
  if p_object_path is null or p_license_key_hash is null or p_license_key_hash !~ '^[a-f0-9]{64}$'
     or p_claim_token is null or p_claim_generation is null or p_claim_generation < 1
     or p_outcome is null or p_outcome not in ('removed', 'absent', 'transient', 'ambiguous') then
    raise exception 'IMAGE_UPLOAD_RECONCILIATION_INPUT_INVALID' using errcode = '22023';
  end if;

  -- Repeating the same completion is an idempotent success. A later, newer
  -- generation replaces the claim token and fences every older completion.
  if exists (
    select 1 from public.storage_image_upload_lifecycle l
    where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash
      and l.claim_token = p_claim_token and l.claim_generation = p_claim_generation
      and ((l.status = 'deleted') or
           (l.status = 'delete_uncertain' and l.last_finished_claim_generation = p_claim_generation
            and p_outcome in ('transient', 'ambiguous')))
  ) then return true; end if;

  if p_outcome in ('removed', 'absent') then
    update public.storage_image_upload_lifecycle l
      set status = 'deleted', changed_at = now(), lease_expires_at = null,
          next_reconcile_at = now(), last_finished_claim_generation = p_claim_generation
      where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash
        and l.claim_token = p_claim_token and l.claim_generation = p_claim_generation
        and l.status in ('deleting', 'delete_uncertain');
  else
    update public.storage_image_upload_lifecycle l
      set status = 'delete_uncertain', changed_at = now(), lease_expires_at = null,
          reconcile_attempts = reconcile_attempts + 1,
          next_reconcile_at = now() + make_interval(secs => least(86400, (60 * power(2, least(reconcile_attempts, 10)))::integer)),
          last_finished_claim_generation = p_claim_generation
      where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash
        and l.claim_token = p_claim_token and l.claim_generation = p_claim_generation
        and l.status in ('deleting', 'delete_uncertain')
        and l.last_finished_claim_generation is distinct from p_claim_generation;
  end if;
  get diagnostics v_changed = row_count;
  return v_changed = 1;
end;
$function$;

create schema if not exists private;
create table private.storage_image_reconciliation_control (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  changed_at timestamptz not null default now()
);
insert into private.storage_image_reconciliation_control(singleton, enabled)
values (true, false)
on conflict (singleton) do nothing;

create table private.storage_image_reconciliation_worker_lease (
  singleton boolean primary key default true check (singleton),
  lease_token uuid,
  lease_expires_at timestamptz
);
insert into private.storage_image_reconciliation_worker_lease(singleton)
values (true)
on conflict (singleton) do nothing;

create table private.storage_image_reconciliation_runs (
  run_id uuid primary key default pg_catalog.gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text not null default 'running' check (outcome in ('running', 'completed', 'partial', 'failed')),
  claimed_count integer not null default 0 check (claimed_count between 0 and 5),
  removed_count integer not null default 0 check (removed_count >= 0),
  absent_count integer not null default 0 check (absent_count >= 0),
  uncertain_count integer not null default 0 check (uncertain_count >= 0),
  failure_code text check (failure_code is null or failure_code ~ '^[A-Z0-9_]{1,64}$')
);
create index storage_image_reconciliation_runs_started_idx
  on private.storage_image_reconciliation_runs (started_at desc);

create table private.storage_image_reconciliation_dispatches (
  request_id bigint primary key,
  enqueued_at timestamptz not null default now()
);
create index storage_image_reconciliation_dispatches_enqueued_idx
  on private.storage_image_reconciliation_dispatches (enqueued_at);
revoke all on private.storage_image_reconciliation_control,
  private.storage_image_reconciliation_worker_lease,
  private.storage_image_reconciliation_runs,
  private.storage_image_reconciliation_dispatches from public, anon, authenticated, service_role;

create or replace function public.acquire_storage_image_reconciliation_worker()
returns uuid language plpgsql security definer set search_path = ''
as $function$
declare v_token uuid;
begin
  update private.storage_image_reconciliation_worker_lease l
    set lease_token = pg_catalog.gen_random_uuid(), lease_expires_at = now() + interval '20 minutes'
    where l.singleton = true and (l.lease_expires_at is null or l.lease_expires_at <= now())
    returning l.lease_token into v_token;
  return v_token;
end;
$function$;

create or replace function public.release_storage_image_reconciliation_worker(p_lease_token uuid)
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_changed integer;
begin
  update private.storage_image_reconciliation_worker_lease l
    set lease_token = null, lease_expires_at = null
    where l.singleton = true and l.lease_token = p_lease_token;
  get diagnostics v_changed = row_count;
  return v_changed = 1;
end;
$function$;

create or replace function public.begin_storage_image_reconciliation_run()
returns uuid language plpgsql security definer set search_path = ''
as $function$
declare v_run_id uuid;
begin
  update private.storage_image_reconciliation_runs
    set outcome = 'failed', finished_at = now(), failure_code = 'WORKER_ABANDONED'
    where outcome = 'running' and started_at < now() - interval '1 hour';
  delete from private.storage_image_reconciliation_runs
  where started_at < now() - interval '90 days' and outcome <> 'running';
  insert into private.storage_image_reconciliation_runs default values returning run_id into v_run_id;
  return v_run_id;
end;
$function$;

create or replace function private.storage_image_worker_jwt_is_anon(p_jwt text)
returns boolean language plpgsql stable security definer set search_path = ''
as $function$
declare
  v_payload text;
  v_claims jsonb;
begin
  if p_jwt is null or p_jwt !~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' then return false; end if;
  v_payload := translate(split_part(p_jwt, '.', 2), '-_', '+/');
  v_payload := rpad(v_payload, ((length(v_payload) + 3) / 4)::integer * 4, '=');
  v_claims := convert_from(decode(v_payload, 'base64'), 'UTF8')::jsonb;
  return v_claims->>'role' = 'anon'
    and (v_claims->>'exp')::bigint > floor(extract(epoch from now()))::bigint;
exception when others then
  return false;
end;
$function$;

create or replace function public.finish_storage_image_reconciliation_run(
  p_run_id uuid, p_outcome text, p_claimed integer, p_removed integer,
  p_absent integer, p_uncertain integer, p_failure_code text default null
)
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_changed integer;
begin
  if p_run_id is null or p_outcome is null or p_outcome not in ('completed', 'partial', 'failed')
     or p_claimed is null or p_claimed < 0 or p_claimed > 5
     or p_removed is null or p_removed < 0 or p_absent is null or p_absent < 0
     or p_uncertain is null or p_uncertain < 0
     or p_removed + p_absent + p_uncertain > p_claimed
     or (p_failure_code is not null and p_failure_code !~ '^[A-Z0-9_]{1,64}$') then
    raise exception 'IMAGE_UPLOAD_RECONCILIATION_RUN_INPUT_INVALID' using errcode = '22023';
  end if;
  update private.storage_image_reconciliation_runs r
    set outcome = p_outcome, claimed_count = p_claimed, removed_count = p_removed,
        absent_count = p_absent, uncertain_count = p_uncertain,
        failure_code = p_failure_code, finished_at = now()
    where r.run_id = p_run_id and r.outcome = 'running';
  get diagnostics v_changed = row_count;
  return v_changed = 1;
end;
$function$;

-- pg_net is available on the production project but remains optional in the
-- stock PostgreSQL fixture. It is installed only alongside the existing cron.
do $pg_net_install$
begin
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron')
     and not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_net') then
      execute 'create extension pg_net';
    else
      raise exception 'IMAGE_LIFECYCLE_SCHEDULER_PG_NET_UNAVAILABLE';
    end if;
  end if;
end;
$pg_net_install$;

create or replace function private.dispatch_storage_image_reconciliation()
returns bigint language plpgsql security definer set search_path = ''
as $function$
declare
  v_enabled boolean;
  v_project_url text;
  v_edge_jwt text;
  v_publishable_key text;
  v_worker_token text;
  v_request_id bigint;
begin
  select c.enabled into v_enabled
  from private.storage_image_reconciliation_control c where c.singleton = true;
  if v_enabled is distinct from true then return null; end if;
  if to_regnamespace('net') is null then
    raise exception 'IMAGE_LIFECYCLE_SCHEDULER_PG_NET_MISSING';
  end if;

  select
    max(s.decrypted_secret) filter (where s.name = 'image_lifecycle_project_url'),
    max(s.decrypted_secret) filter (where s.name = 'image_lifecycle_edge_jwt'),
    max(s.decrypted_secret) filter (where s.name = 'image_lifecycle_publishable_key'),
    max(s.decrypted_secret) filter (where s.name = 'image_lifecycle_worker_token')
  into v_project_url, v_edge_jwt, v_publishable_key, v_worker_token
  from vault.decrypted_secrets s
  where s.name = any(array[
    'image_lifecycle_project_url', 'image_lifecycle_edge_jwt',
    'image_lifecycle_publishable_key', 'image_lifecycle_worker_token'
  ]);

  if v_project_url is null or v_project_url !~ '^https://[a-z0-9-]{8,64}\.supabase\.co$'
     or not private.storage_image_worker_jwt_is_anon(v_edge_jwt)
     or v_publishable_key is null or v_publishable_key !~ '^sb_publishable_[A-Za-z0-9_-]{10,}$'
     or v_worker_token is null or v_worker_token !~ '^[a-f0-9]{64}$' then
    raise exception 'IMAGE_LIFECYCLE_SCHEDULER_SECRETS_INVALID';
  end if;

  execute $request$
    select net.http_post(
      url := $1,
      headers := $2,
      body := '{}'::jsonb,
      timeout_milliseconds := 180000
    )
  $request$
  into v_request_id
  using v_project_url || '/functions/v1/manage-image-upload-lifecycle',
    jsonb_build_object(
      'Authorization', 'Bearer ' || v_edge_jwt,
      'apikey', v_publishable_key,
      'Content-Type', 'application/json',
      'x-image-lifecycle-worker-token', v_worker_token
    );

  insert into private.storage_image_reconciliation_dispatches(request_id) values (v_request_id);
  delete from private.storage_image_reconciliation_dispatches
  where enqueued_at < now() - interval '7 days';
  return v_request_id;
end;
$function$;

create or replace function private.activate_storage_image_reconciliation()
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_job_id bigint;
begin
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron')
     or not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    raise exception 'IMAGE_LIFECYCLE_SCHEDULER_EXTENSIONS_MISSING';
  end if;
  if not exists (
    select 1 from vault.decrypted_secrets s
    where s.name = 'image_lifecycle_project_url' and s.decrypted_secret ~ '^https://[a-z0-9-]{8,64}\.supabase\.co$'
  ) or not exists (
    select 1 from vault.decrypted_secrets s
    where s.name = 'image_lifecycle_edge_jwt'
      and private.storage_image_worker_jwt_is_anon(s.decrypted_secret)
  ) or not exists (
    select 1 from vault.decrypted_secrets s
    where s.name = 'image_lifecycle_publishable_key' and s.decrypted_secret ~ '^sb_publishable_[A-Za-z0-9_-]{10,}$'
  ) or not exists (
    select 1 from vault.decrypted_secrets s
    where s.name = 'image_lifecycle_worker_token' and s.decrypted_secret ~ '^[a-f0-9]{64}$'
  ) then
    raise exception 'IMAGE_LIFECYCLE_SCHEDULER_SECRETS_MISSING_OR_INVALID';
  end if;

  update private.storage_image_reconciliation_control
    set enabled = true, changed_at = now() where singleton = true;
  select j.jobid into v_job_id from cron.job j
  where j.jobname = 'storage-image-upload-reconciliation'
  order by j.jobid limit 1;
  if v_job_id is null then
    perform cron.schedule(
      'storage-image-upload-reconciliation', '*/15 * * * *',
      'select private.dispatch_storage_image_reconciliation();'
    );
  end if;
  return true;
end;
$function$;

create or replace function private.deactivate_storage_image_reconciliation()
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_job record;
begin
  update private.storage_image_reconciliation_control
    set enabled = false, changed_at = now() where singleton = true;
  if to_regclass('cron.job') is not null then
    for v_job in select j.jobid from cron.job j where j.jobname = 'storage-image-upload-reconciliation'
    loop
      perform cron.unschedule(v_job.jobid);
    end loop;
  end if;
  return true;
end;
$function$;

revoke all on function public.retain_storage_image_upload(text, text) from public, anon, authenticated;
revoke all on function public.retain_storage_image_uploads(text[], text) from public, anon, authenticated;
revoke all on function public.claim_stale_storage_image_uploads(text, text[], integer) from public, anon, authenticated;
revoke all on function public.finish_storage_image_upload_reconciliation(text, text, uuid, bigint, text) from public, anon, authenticated;
revoke all on function public.acquire_storage_image_reconciliation_worker() from public, anon, authenticated;
revoke all on function public.release_storage_image_reconciliation_worker(uuid) from public, anon, authenticated;
revoke all on function public.begin_storage_image_reconciliation_run() from public, anon, authenticated;
revoke all on function public.finish_storage_image_reconciliation_run(uuid, text, integer, integer, integer, integer, text) from public, anon, authenticated;
revoke all on function private.dispatch_storage_image_reconciliation() from public, anon, authenticated, service_role;
revoke all on function private.storage_image_worker_jwt_is_anon(text) from public, anon, authenticated, service_role;
revoke all on function private.activate_storage_image_reconciliation() from public, anon, authenticated, service_role;
revoke all on function private.deactivate_storage_image_reconciliation() from public, anon, authenticated, service_role;
grant execute on function public.retain_storage_image_upload(text, text) to service_role;
grant execute on function public.retain_storage_image_uploads(text[], text) to service_role;
grant execute on function public.claim_stale_storage_image_uploads(text, text[], integer) to service_role;
grant execute on function public.finish_storage_image_upload_reconciliation(text, text, uuid, bigint, text) to service_role;
grant execute on function public.acquire_storage_image_reconciliation_worker() to service_role;
grant execute on function public.release_storage_image_reconciliation_worker(uuid) to service_role;
grant execute on function public.begin_storage_image_reconciliation_run() to service_role;
grant execute on function public.finish_storage_image_reconciliation_run(uuid, text, integer, integer, integer, integer, text) to service_role;

commit;
