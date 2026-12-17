-- Bind each site-builder RPC to the portal visible when its editor operation began.
-- Canonical license/device/actor authorization still runs first in the backend.

create or replace function private.ecommerce_site_expected_portal_context_matches(
  p_auth jsonb,
  p_expected_portal_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_portal_id uuid;
begin
  if p_expected_portal_id is null
     or coalesce((p_auth->>'success')::boolean, false) is not true
     or nullif(p_auth->>'license_id', '') is null then
    return false;
  end if;

  -- Hold the canonical portal row until this RPC finishes. A concurrent portal
  -- replacement cannot pass the comparison and redirect the subsequent write.
  select p.id into v_portal_id
  from public.ecommerce_portals p
  where p.id = p_expected_portal_id
    and p.license_id = (p_auth->>'license_id')::uuid
    and p.deleted_at is null
  for share;

  return v_portal_id is not null;
end;
$$;

create or replace function public.ecommerce_admin_get_site_builder_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_auth jsonb;
  v_result jsonb;
  v_document public.ecommerce_site_documents%rowtype;
  v_portal public.ecommerce_portals%rowtype;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_get_site_builder_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;

  v_document := private.ecommerce_site_document_for_auth(v_auth);
  if v_document.portal_id is null then return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED'); end if;
  v_result := private.ecommerce_site_builder_payload(v_document, false);
  if coalesce((v_result->>'success')::boolean, false) is not true then return v_result; end if;
  select * into v_portal from public.ecommerce_portals
  where id = p_expected_portal_id and deleted_at is null;
  if v_portal.id is null then return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE'); end if;
  return v_result || jsonb_build_object('portal', private.ecommerce_admin_portal_jsonb(v_portal));
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED');
end;
$$;

create or replace function public.ecommerce_admin_save_site_draft_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid,
  p_expected_revision bigint,
  p_document jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare v_auth jsonb;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_save_site_draft_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;
  return private.ecommerce_site_save_draft_v2(v_auth, p_expected_revision, p_document);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_SAVE_FAILED');
end;
$$;

create or replace function public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_auth jsonb;
  v_document public.ecommerce_site_documents%rowtype;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_publish_site_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;
  v_document := private.ecommerce_site_document_for_auth(v_auth, true);
  if v_document.portal_id is null then return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED'); end if;
  if p_expected_revision is null or v_document.draft_revision is distinct from p_expected_revision then
    return private.ecommerce_admin_error('ECOMMERCE_SITE_DRAFT_CONFLICT');
  end if;
  return private.ecommerce_site_publish_v2(v_auth);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_PUBLISH_FAILED');
end;
$$;

create or replace function public.ecommerce_admin_list_site_versions_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid,
  p_limit integer default 20,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_auth jsonb;
  v_document public.ecommerce_site_documents%rowtype;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_list_site_versions_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;
  v_document := private.ecommerce_site_document_for_auth(v_auth);
  if v_document.portal_id is null then return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED'); end if;
  return private.ecommerce_site_versions_payload(v_document, p_limit, p_offset);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED');
end;
$$;

create or replace function public.ecommerce_admin_restore_site_version_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid,
  p_version_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare v_auth jsonb;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_restore_site_version_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;
  return private.ecommerce_site_restore_v2(v_auth, p_version_id);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_SAVE_FAILED');
end;
$$;

create or replace function public.ecommerce_admin_delete_site_version_for_portal_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_portal_id uuid,
  p_version_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare v_auth jsonb;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    'ecommerce_admin_delete_site_version_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then return v_auth; end if;
  if not private.ecommerce_site_expected_portal_context_matches(v_auth, p_expected_portal_id) then
    return private.ecommerce_admin_error('ECOMMERCE_ADMIN_CONTEXT_STALE');
  end if;
  return private.ecommerce_site_delete_version_v2(v_auth, p_version_id);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_SAVE_FAILED');
end;
$$;

revoke all on function private.ecommerce_site_expected_portal_context_matches(jsonb, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.ecommerce_admin_get_site_builder_for_portal_v2(text, text, text, text, uuid)
  from public, anon, authenticated;
revoke all on function public.ecommerce_admin_save_site_draft_for_portal_v2(text, text, text, text, uuid, bigint, jsonb)
  from public, anon, authenticated;
revoke all on function public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(text, text, text, text, uuid, bigint)
  from public, anon, authenticated;
revoke all on function public.ecommerce_admin_list_site_versions_for_portal_v2(text, text, text, text, uuid, integer, integer)
  from public, anon, authenticated;
revoke all on function public.ecommerce_admin_restore_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.ecommerce_admin_delete_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  from public, anon, authenticated;

grant execute on function public.ecommerce_admin_get_site_builder_for_portal_v2(text, text, text, text, uuid)
  to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_save_site_draft_for_portal_v2(text, text, text, text, uuid, bigint, jsonb)
  to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(text, text, text, text, uuid, bigint)
  to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_list_site_versions_for_portal_v2(text, text, text, text, uuid, integer, integer)
  to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_restore_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_delete_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  to anon, authenticated, service_role;

comment on function public.ecommerce_admin_get_site_builder_for_portal_v2(text, text, text, text, uuid)
  is 'Canonical ecommerce site authorization plus a portal identity precondition bound to the same editor operation.';
comment on function public.ecommerce_admin_save_site_draft_for_portal_v2(text, text, text, text, uuid, bigint, jsonb)
  is 'Saves the expected site draft revision only for the portal bound to the editor operation.';
comment on function public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(text, text, text, text, uuid, bigint)
  is 'Publishes the expected draft revision only for the portal bound to the editor operation.';
comment on function public.ecommerce_admin_list_site_versions_for_portal_v2(text, text, text, text, uuid, integer, integer)
  is 'Lists versions only for the portal bound to the editor operation.';
comment on function public.ecommerce_admin_restore_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  is 'Restores a version only for the portal bound to the editor operation.';
comment on function public.ecommerce_admin_delete_site_version_for_portal_v2(text, text, text, text, uuid, uuid)
  is 'Deletes a version only for the portal bound to the editor operation.';
