-- Disposable PostgreSQL fixture for the deployed sales snapshot contract.
-- Routine bodies are extracted verbatim from the checked-in production
-- migrations and are hash-checked before the candidate migration is applied.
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

create table public.pos_sales (
  id text primary key,
  license_id uuid not null,
  local_sale_id text,
  device_id uuid,
  staff_user_id uuid,
  device_role text,
  actor_key text,
  actor_name text,
  origin text not null default 'local_device',
  source_mode text not null default 'shadow',
  effects_status text not null default 'local_applied',
  status text not null default 'closed',
  fulfillment_status text,
  payment_method text,
  payment_status text,
  folio text,
  local_folio text,
  sale_number bigint,
  customer_id text,
  customer_name text,
  customer_phone text,
  subtotal numeric not null default 0,
  discount_total numeric not null default 0,
  tax_total numeric not null default 0,
  total numeric not null default 0,
  amount_paid numeric not null default 0,
  change_amount numeric not null default 0,
  balance_due numeric not null default 0,
  currency text not null default 'MXN',
  sold_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  cash_session_id text,
  cash_movement_id text,
  customer_ledger_id text,
  local_payload jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  idempotency_key text,
  server_version bigint not null default 1
);

create table public.pos_sale_items (
  id text primary key,
  license_id uuid not null,
  sale_id text not null,
  product_id text,
  product_name text not null,
  product_sku text,
  barcode text,
  category_id text,
  category_name text,
  quantity numeric not null,
  unit_price numeric not null,
  unit_cost numeric,
  discount_amount numeric not null default 0,
  tax_amount numeric not null default 0,
  line_total numeric not null,
  batch_id text,
  batch_sku text,
  batch_expiry_date date,
  rubro text,
  inventory_effect_status text,
  inventory_movement_id text,
  stock_source text,
  stock_before numeric,
  stock_after numeric,
  batch_stock_before numeric,
  batch_stock_after numeric,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  server_version bigint not null default 1,
  laboratory_id_snapshot text,
  laboratory_name_snapshot text,
  laboratory_snapshot_source text
);

create table public.pos_sale_payments (
  id text primary key,
  license_id uuid not null,
  sale_id text not null,
  method text not null,
  amount numeric not null,
  received_amount numeric,
  change_amount numeric,
  reference text,
  cash_session_id text,
  cash_movement_id text,
  customer_ledger_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  server_version bigint not null default 1
);

-- Current catalog values are intentionally available to catch accidental
-- reconstruction of a sale item's absent historical snapshot.
create table public.pos_laboratories (
  id text primary key,
  license_id uuid not null,
  name text not null
);

create table public.pos_products (
  id text primary key,
  license_id uuid not null,
  laboratory_id text,
  name text not null
);

create function public.enforce_pos_rpc_rate_limit_v2(
  text, text, text, text, text, integer, integer, integer, text, jsonb
) returns jsonb
language sql stable set search_path = ''
as $function$ select jsonb_build_object('allowed', true) $function$;

create function public.build_pos_rpc_rate_limited_response(jsonb) returns jsonb
language sql stable set search_path = ''
as $function$ select jsonb_build_object('success', false, 'code', 'RPC_RATE_LIMITED') $function$;

create function private.validate_pos_sync_context(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $function$
begin
  if p_license_key = 'tenant-a-key'
     and p_device_fingerprint = 'device-a'
     and p_security_token = 'token-a' then
    return jsonb_build_object(
      'license_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'device_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
      'staff_user_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02',
      'device_role', 'admin',
      'features', jsonb_build_object('cloud_sales_sync_base', true)
    );
  end if;
  if p_license_key = 'tenant-b-key'
     and p_device_fingerprint = 'device-b'
     and p_security_token = 'token-b' then
    return jsonb_build_object(
      'license_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'device_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
      'staff_user_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02',
      'device_role', 'admin',
      'features', jsonb_build_object('cloud_sales_sync_base', true)
    );
  end if;
  raise exception 'TEST_AUTH_REJECTED' using errcode = '28000';
end;
$function$;

create function private.assert_cloud_sales_sync_base_enabled(p_context jsonb)
returns void language plpgsql stable set search_path = ''
as $function$
begin
  if coalesce((p_context->'features'->>'cloud_sales_sync_base')::boolean, false) is not true then
    raise exception 'CLOUD_SALES_SYNC_BASE_DISABLED' using errcode = 'P0001';
  end if;
end;
$function$;

create function private.has_pos_permission(p_context jsonb, p_permission text)
returns boolean language sql stable set search_path = ''
as $function$ select p_permission = 'reports' and p_context->>'device_role' = 'admin' $function$;

create function private.pos_snapshot_scope_hash_v1(p_context jsonb, p_scope_key text)
returns text language sql stable set search_path = ''
as $function$ select md5(p_context->>'license_id' || '|' || p_scope_key) $function$;

create function private.pos_snapshot_reference_v1(p_license_id uuid, p_requested_reference bigint)
returns table(snapshot_reference_change_seq bigint, safe_change_seq bigint, sync_deferred boolean)
language sql stable set search_path = ''
as $function$
  select coalesce(p_requested_reference, 700), coalesce(p_requested_reference, 700), false
$function$;

create function private.pos_snapshot_decode_cursor_v1(
  p_cursor jsonb,
  p_license_id uuid,
  p_reference bigint,
  p_scope_hash text,
  p_rank_min integer,
  p_rank_max integer
) returns table(position_rank integer, position_id text)
language plpgsql stable set search_path = ''
as $function$
begin
  if p_cursor is null or p_cursor = 'null'::jsonb then
    return query select 0, null::text;
    return;
  end if;
  if p_cursor->>'license_id' is distinct from p_license_id::text
     or (p_cursor->>'reference')::bigint is distinct from p_reference
     or p_cursor->>'scope_hash' is distinct from p_scope_hash
     or (p_cursor->>'position_rank')::integer < p_rank_min
     or (p_cursor->>'position_rank')::integer > p_rank_max then
    raise exception 'TEST_CURSOR_SCOPE_MISMATCH' using errcode = '22023';
  end if;
  return query select (p_cursor->>'position_rank')::integer, p_cursor->>'position_id';
end;
$function$;

create function private.pos_snapshot_build_cursor_v1(
  p_license_id uuid,
  p_reference bigint,
  p_scope_hash text,
  p_position_rank integer,
  p_position_id text
) returns jsonb
language sql stable set search_path = ''
as $function$
  select jsonb_build_object(
    'license_id', p_license_id,
    'reference', p_reference,
    'scope_hash', p_scope_hash,
    'position_rank', p_position_rank,
    'position_id', p_position_id
  )
$function$;

create function private.pos_snapshot_member_at_reference_v1(
  p_license_id uuid, p_entity_type text, p_entity_id text, p_reference bigint
) returns boolean
language sql stable set search_path = ''
as $function$ select true $function$;

grant usage on schema public to anon, authenticated, service_role;
