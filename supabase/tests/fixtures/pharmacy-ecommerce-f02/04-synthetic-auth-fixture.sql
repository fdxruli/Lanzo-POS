-- Synthetic only: PostgreSQL CI has no Supabase Auth/entitlement service.
-- These fixtures authorize two fixed QA tenants and expose catalog feature flags.
-- No ecommerce sync RPC, revision decision, pharmacy guard, or public cache function is replaced.
do $roles$
begin
  begin create role anon nologin; exception when duplicate_object then null; end;
  begin create role authenticated nologin; exception when duplicate_object then null; end;
  begin create role service_role nologin; exception when duplicate_object then null; end;
end;
$roles$;

create table private.ecommerce_f02_fixture_entitlements (
  license_id uuid primary key,
  effective_features jsonb not null
);

create table private.ecommerce_f02_fixture_auth (
  license_key text primary key,
  license_id uuid not null,
  device_fingerprint text not null,
  security_token text not null,
  staff_session_token text not null
);

-- Synthetic input adapter with the production entitlement-state return shape.
create or replace function private.license_entitlement_state_v1(p_license_id uuid)
returns table (
  license_id uuid,
  plan_code text,
  plan_name text,
  expires_at timestamptz,
  grace_period_ends timestamptz,
  lifecycle_state text,
  is_entitled boolean,
  is_in_grace boolean,
  effective_features jsonb
)
language sql stable security definer set search_path = ''
as $fixture$
  select e.license_id, 'qa'::text, 'QA fixture'::text, null::timestamptz,
         null::timestamptz, 'active'::text, true, false, e.effective_features
  from private.ecommerce_f02_fixture_entitlements e
  where e.license_id = p_license_id
$fixture$;

-- Synthetic credentials map only the fixed fixture keys to two test tenants.
create or replace function private.ecommerce_admin_authorize_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_rpc_name text
)
returns jsonb
language sql stable security definer set search_path = ''
as $fixture$
  select case when p_rpc_name = 'ecommerce_admin_sync_published_catalog' then
    jsonb_build_object(
      'success', true,
      'license_id', a.license_id,
      'features', e.effective_features
    )
  else jsonb_build_object('success', false, 'code', 'QA_RPC_NOT_ALLOWED') end
  from private.ecommerce_f02_fixture_auth a
  join private.ecommerce_f02_fixture_entitlements e using (license_id)
  where a.license_key = p_license_key
    and a.device_fingerprint = p_device_fingerprint
    and a.security_token = p_security_token
    and a.staff_session_token = p_staff_session_token
  union all
  select jsonb_build_object('success', false, 'code', 'QA_AUTH_DENIED')
  where not exists (
    select 1 from private.ecommerce_f02_fixture_auth a
    where a.license_key = p_license_key
      and a.device_fingerprint = p_device_fingerprint
      and a.security_token = p_security_token
      and a.staff_session_token = p_staff_session_token
  )
  limit 1
$fixture$;
