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
    'pending', 'retained', 'committed', 'deleting', 'deleted'
  )),
  created_at timestamptz not null default now(),
  changed_at timestamptz not null default now(),
  reconcile_attempts integer not null default 0 check (reconcile_attempts >= 0),
  next_reconcile_at timestamptz not null default now(),
  constraint storage_image_upload_lifecycle_path_contract check (
    object_path ~ (
      '^public_uploads/' || license_key_hash ||
      '/(business-logo|business-cover|product-image|category-image|restaurant-item-image|profile-image|misc)/' ||
      '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|gif)$'
    )
  )
);

create index storage_image_upload_lifecycle_pending_idx
  on public.storage_image_upload_lifecycle (license_key_hash, next_reconcile_at, created_at)
  where status = 'pending';
create index storage_image_upload_lifecycle_deleting_idx
  on public.storage_image_upload_lifecycle (license_key_hash, changed_at, created_at)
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
    if v_lifecycle.status in ('deleting', 'deleted') then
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

create or replace function public.retain_storage_image_upload(p_object_path text, p_license_key_hash text)
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_status text;
begin
  update public.storage_image_upload_lifecycle l
    set status = 'retained', changed_at = now()
    where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash and l.status in ('pending', 'retained')
    returning l.status into v_status;
  if v_status is not null then return true; end if;
  return exists (
    select 1 from public.storage_image_upload_lifecycle l
    where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash
      and l.status in ('retained', 'committed')
  );
end;
$function$;

create or replace function public.retain_storage_image_uploads(p_object_paths text[], p_license_key_hash text)
returns integer language plpgsql security definer set search_path = ''
as $function$
declare v_changed integer;
begin
  if p_license_key_hash is null or p_license_key_hash !~ '^[a-f0-9]{64}$'
     or p_object_paths is null or cardinality(p_object_paths) > 100 then
    raise exception 'IMAGE_UPLOAD_RETENTION_INPUT_INVALID' using errcode = '22023';
  end if;
  update public.storage_image_upload_lifecycle l
    set status = 'retained', changed_at = now()
    where l.license_key_hash = p_license_key_hash
      and l.object_path = any(p_object_paths)
      and l.status in ('pending', 'retained');
  get diagnostics v_changed = row_count;
  return v_changed;
end;
$function$;

create or replace function public.claim_stale_storage_image_uploads(
  p_license_key_hash text, p_allowed_purposes text[], p_limit integer default 10
)
returns table(object_path text, purpose text)
language plpgsql security definer set search_path = ''
as $function$
declare v_row record;
begin
  if p_license_key_hash is null or p_license_key_hash !~ '^[a-f0-9]{64}$'
     or p_allowed_purposes is null or p_limit is null or p_limit < 1 or p_limit > 25 then
    raise exception 'IMAGE_UPLOAD_RECONCILIATION_INPUT_INVALID' using errcode = '22023';
  end if;
  for v_row in
    select l.object_path, l.purpose
    from public.storage_image_upload_lifecycle l
    where l.license_key_hash = p_license_key_hash
      and l.purpose = any(p_allowed_purposes)
      and l.purpose in ('business-logo', 'business-cover')
      and (
        (l.status = 'pending' and l.created_at < now() - interval '7 days' and l.next_reconcile_at <= now())
        or (l.status = 'deleting' and l.changed_at < now() - interval '15 minutes')
      )
      and not private.storage_image_upload_is_referenced(l.object_path)
    order by l.created_at, l.object_path
    limit p_limit
    for update skip locked
  loop
    update public.storage_image_upload_lifecycle l set status = 'deleting', changed_at = now()
      where l.object_path = v_row.object_path and l.status in ('pending', 'retained', 'deleting');
    if found then object_path := v_row.object_path; purpose := v_row.purpose; return next; end if;
  end loop;
end;
$function$;

create or replace function public.finish_storage_image_upload_reconciliation(
  p_object_path text, p_license_key_hash text, p_removed boolean
)
returns boolean language plpgsql security definer set search_path = ''
as $function$
declare v_changed integer;
begin
  if p_removed is true then
    update public.storage_image_upload_lifecycle l set status = 'deleted', changed_at = now()
      where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash and l.status = 'deleting';
  else
    update public.storage_image_upload_lifecycle l
      set status = 'pending', changed_at = now(), reconcile_attempts = reconcile_attempts + 1,
          next_reconcile_at = now() + make_interval(secs => least(86400, 60 * (2 ^ least(reconcile_attempts, 10))::integer))
      where l.object_path = p_object_path and l.license_key_hash = p_license_key_hash and l.status = 'deleting';
  end if;
  get diagnostics v_changed = row_count;
  return v_changed = 1;
end;
$function$;

revoke all on function public.retain_storage_image_upload(text, text) from public, anon, authenticated;
revoke all on function public.retain_storage_image_uploads(text[], text) from public, anon, authenticated;
revoke all on function public.claim_stale_storage_image_uploads(text, text[], integer) from public, anon, authenticated;
revoke all on function public.finish_storage_image_upload_reconciliation(text, text, boolean) from public, anon, authenticated;
grant execute on function public.retain_storage_image_upload(text, text) to service_role;
grant execute on function public.retain_storage_image_uploads(text[], text) to service_role;
grant execute on function public.claim_stale_storage_image_uploads(text, text[], integer) to service_role;
grant execute on function public.finish_storage_image_upload_reconciliation(text, text, boolean) to service_role;

commit;
