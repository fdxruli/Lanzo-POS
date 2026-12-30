-- Publish only the draft revision the editor last confirmed.
-- The existing v2 RPC remains available for older clients.
create or replace function public.ecommerce_admin_publish_site_expected_revision_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_auth jsonb;
  v_doc public.ecommerce_site_documents%rowtype;
begin
  v_auth := private.ecommerce_site_authorize(
    p_license_key,
    p_device_fingerprint,
    p_security_token,
    p_staff_session_token,
    'ecommerce_admin_publish_site_v2'
  );
  if coalesce((v_auth->>'success')::boolean, false) is not true then
    return v_auth;
  end if;

  -- Keep the row lock through the publication call. A concurrent draft save
  -- cannot change the document between this revision check and publication.
  v_doc := private.ecommerce_site_document_for_auth(v_auth, true);
  if v_doc.portal_id is null then
    return private.ecommerce_admin_error('ECOMMERCE_SITE_ACCESS_DENIED');
  end if;
  if p_expected_revision is null or v_doc.draft_revision is distinct from p_expected_revision then
    return private.ecommerce_admin_error('ECOMMERCE_SITE_DRAFT_CONFLICT');
  end if;

  return private.ecommerce_site_publish_v2(v_auth);
exception when others then
  return private.ecommerce_admin_error('ECOMMERCE_SITE_PUBLISH_FAILED');
end;
$$;

revoke all on function public.ecommerce_admin_publish_site_expected_revision_v2(text, text, text, text, bigint)
  from public, anon, authenticated;
grant execute on function public.ecommerce_admin_publish_site_expected_revision_v2(text, text, text, text, bigint)
  to anon, authenticated, service_role;
