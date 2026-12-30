\set ON_ERROR_STOP on
begin;

do $roles$
begin
  create role anon;
exception when duplicate_object then null;
end;
$roles$;
do $roles$
begin
  create role authenticated;
exception when duplicate_object then null;
end;
$roles$;
do $roles$
begin
  create role service_role;
exception when duplicate_object then null;
end;
$roles$;

create schema private;
create table public.ecommerce_site_documents (
  portal_id uuid primary key,
  draft_revision bigint not null,
  published_revision bigint
);
create table public.ecommerce_site_publish_test_calls (
  operation text primary key,
  call_count integer not null default 0
);
create table public.ecommerce_site_authorize_test_calls (
  operation text not null
);
create table public.ecommerce_site_context_test_calls (
  operation text not null
);
create table public.ecommerce_portals (
  id uuid primary key,
  license_id uuid not null,
  deleted_at timestamptz
);
insert into public.ecommerce_portals(id, license_id)
values
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001'),
  ('10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002');

create function private.ecommerce_admin_error(p_code text)
returns jsonb language sql immutable set search_path to '' as $$
  select jsonb_build_object('success', false, 'code', p_code)
$$;

create function private.ecommerce_site_authorize(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_operation text
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_authorize_test_calls(operation) values (p_operation);
  if p_license_key is distinct from 'fixture-license'
     or p_device_fingerprint is distinct from 'fixture-device'
     or p_security_token is distinct from 'fixture-security'
     or p_staff_session_token is distinct from 'fixture-staff' then
    return jsonb_build_object('success', false, 'code', 'ECOMMERCE_SITE_ACCESS_DENIED');
  end if;
  return jsonb_build_object(
    'success', true,
    'license_id', '20000000-0000-4000-8000-000000000001',
    'portal_id', '10000000-0000-4000-8000-000000000001'
  );
end;
$$;

create function private.ecommerce_admin_portal_jsonb(p_portal public.ecommerce_portals)
returns jsonb language sql stable set search_path to '' as $$
  select jsonb_build_object('id', p_portal.id)
$$;

create function public.ecommerce_admin_get_site_builder_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('get');
  return jsonb_build_object('success', true, 'draft', jsonb_build_object('revision', 8));
end;
$$;
create function public.ecommerce_admin_save_site_draft_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_expected_revision bigint, p_document jsonb
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('save');
  return jsonb_build_object('success', true);
end;
$$;
create function public.ecommerce_admin_list_site_versions_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_limit integer default 20, p_offset integer default 0
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('list');
  return jsonb_build_object('success', true, 'limit', p_limit, 'offset', p_offset, 'versions', '[]'::jsonb);
end;
$$;
create function public.ecommerce_admin_restore_site_version_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_version_id uuid
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('restore');
  return jsonb_build_object('success', true);
end;
$$;
create function public.ecommerce_admin_delete_site_version_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_version_id uuid
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('delete');
  return jsonb_build_object('success', true);
end;
$$;

create function private.ecommerce_site_document_for_auth(p_auth jsonb, p_lock boolean default false)
returns public.ecommerce_site_documents language plpgsql security definer set search_path to '' as $$
declare
  v_document public.ecommerce_site_documents%rowtype;
begin
  if p_lock then
    select * into v_document
    from public.ecommerce_site_documents d
    join public.ecommerce_portals p on p.id = d.portal_id
    where p.license_id = (p_auth->>'license_id')::uuid and p.deleted_at is null
    for update of d;
  else
    select d.* into v_document
    from public.ecommerce_site_documents d
    join public.ecommerce_portals p on p.id = d.portal_id
    where p.license_id = (p_auth->>'license_id')::uuid and p.deleted_at is null;
  end if;
  return v_document;
end;
$$;

create function private.ecommerce_site_builder_payload(
  p_document public.ecommerce_site_documents,
  p_legacy boolean
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('get');
  return jsonb_build_object('success', true, 'draft', jsonb_build_object('revision', p_document.draft_revision));
end;
$$;

create function private.ecommerce_site_save_draft_v2(
  p_auth jsonb,
  p_expected_revision bigint,
  p_document jsonb
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('save');
  return jsonb_build_object('success', true, 'revision', p_expected_revision);
end;
$$;

create function private.ecommerce_site_versions_payload(
  p_document public.ecommerce_site_documents,
  p_limit integer,
  p_offset integer
)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('list');
  return jsonb_build_object('success', true, 'limit', p_limit, 'offset', p_offset, 'versions', '[]'::jsonb);
end;
$$;

create function private.ecommerce_site_restore_v2(p_auth jsonb, p_version_id uuid)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('restore');
  return jsonb_build_object('success', true);
end;
$$;

create function private.ecommerce_site_delete_version_v2(p_auth jsonb, p_version_id uuid)
returns jsonb language plpgsql security definer set search_path to '' as $$
begin
  insert into public.ecommerce_site_context_test_calls(operation) values ('delete');
  return jsonb_build_object('success', true);
end;
$$;

create function private.ecommerce_site_publish_v2(p_auth jsonb)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  v_document public.ecommerce_site_documents%rowtype;
begin
  v_document := private.ecommerce_site_document_for_auth(p_auth, true);
  update public.ecommerce_site_documents
  set published_revision = draft_revision
  where portal_id = v_document.portal_id;
  insert into public.ecommerce_site_publish_test_calls(operation, call_count)
  values ('publish', 1)
  on conflict (operation) do update
    set call_count = public.ecommerce_site_publish_test_calls.call_count + 1;
  return jsonb_build_object(
    'success', true,
    'idempotent', false,
    'publishedRevision', v_document.draft_revision
  );
end;
$$;

insert into public.ecommerce_site_documents(portal_id, draft_revision, published_revision)
values ('10000000-0000-4000-8000-000000000001', 8, 5);

\ir ../../migrations/20261216231530_ecommerce_site_publish_expected_revision.sql
\ir ../../migrations/20261216232000_ecommerce_site_builder_portal_context.sql

do $test$
declare
  v_result jsonb;
  v_published_revision bigint;
  v_publish_calls integer;
begin
  v_result := public.ecommerce_admin_publish_site_expected_revision_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff', 7
  );
  if v_result->>'success' is distinct from 'false'
     or v_result->>'code' is distinct from 'ECOMMERCE_SITE_DRAFT_CONFLICT' then
    raise exception 'stale publication revision was not rejected: %', v_result;
  end if;
  select published_revision into v_published_revision
  from public.ecommerce_site_documents
  where portal_id = '10000000-0000-4000-8000-000000000001';
  select coalesce((select call_count from public.ecommerce_site_publish_test_calls where operation = 'publish'), 0)
  into v_publish_calls;
  if v_published_revision is distinct from 5 or v_publish_calls <> 0 then
    raise exception 'stale revision changed publication state (revision %, calls %)', v_published_revision, v_publish_calls;
  end if;

  v_result := public.ecommerce_admin_publish_site_expected_revision_v2(
    'invalid-license', 'fixture-device', 'fixture-security', 'fixture-staff', 8
  );
  if v_result->>'success' is distinct from 'false'
     or v_result->>'code' is distinct from 'ECOMMERCE_SITE_ACCESS_DENIED' then
    raise exception 'canonical authorization result was not preserved: %', v_result;
  end if;

  v_result := public.ecommerce_admin_publish_site_expected_revision_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff', 8
  );
  if v_result->>'success' is distinct from 'true'
     or (v_result->>'publishedRevision')::bigint <> 8 then
    raise exception 'current revision was not published: %', v_result;
  end if;
  select published_revision into v_published_revision
  from public.ecommerce_site_documents
  where portal_id = '10000000-0000-4000-8000-000000000001';
  select call_count into v_publish_calls
  from public.ecommerce_site_publish_test_calls
  where operation = 'publish';
  if v_published_revision is distinct from 8 or v_publish_calls <> 1 then
    raise exception 'confirmed revision was not published exactly once (revision %, calls %)', v_published_revision, v_publish_calls;
  end if;
  if exists (
    select 1 from public.ecommerce_site_authorize_test_calls
    where operation is distinct from 'ecommerce_admin_publish_site_v2'
  ) or (select count(*) from public.ecommerce_site_authorize_test_calls) <> 3 then
    raise exception 'the canonical publish authorization operation changed';
  end if;
  if not has_function_privilege('anon', 'public.ecommerce_admin_publish_site_expected_revision_v2(text,text,text,text,bigint)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.ecommerce_admin_publish_site_expected_revision_v2(text,text,text,text,bigint)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.ecommerce_admin_publish_site_expected_revision_v2(text,text,text,text,bigint)', 'EXECUTE') then
    raise exception 'expected-revision RPC execute grants are incomplete';
  end if;
  if exists (
    select 1
    from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) privilege
    where p.oid = 'public.ecommerce_admin_publish_site_expected_revision_v2(text,text,text,text,bigint)'::regprocedure
      and privilege.grantee = 0
      and privilege.privilege_type = 'EXECUTE'
  ) then
    raise exception 'PUBLIC retains execute privilege on the expected-revision RPC';
  end if;

  v_result := public.ecommerce_admin_get_site_builder_for_portal_v2(
    'invalid-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001'
  );
  if v_result->>'success' is distinct from 'false'
     or v_result->>'code' is distinct from 'ECOMMERCE_SITE_ACCESS_DENIED' then
    raise exception 'portal-bound RPC replaced the canonical authorization failure: %', v_result;
  end if;
  if (select count(*) from public.ecommerce_site_context_test_calls) <> 0 then
    raise exception 'an unauthorized portal load reached its read helper';
  end if;

  v_result := public.ecommerce_admin_get_site_builder_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001'
  );
  if v_result->>'success' is distinct from 'true'
     or v_result#>>'{portal,id}' is distinct from '10000000-0000-4000-8000-000000000001' then
    raise exception 'builder response did not return the canonical portal identity: %', v_result;
  end if;

  v_result := public.ecommerce_admin_get_site_builder_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002'
  );
  if v_result->>'success' is distinct from 'false'
     or v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'a coincident revision from another portal was not rejected: %', v_result;
  end if;

  v_result := public.ecommerce_admin_save_site_draft_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002', 8, '{}'::jsonb
  );
  if v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'a draft write for another portal was not rejected: %', v_result;
  end if;
  v_result := public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002', 8
  );
  if v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'publication for another portal was not rejected: %', v_result;
  end if;
  v_result := public.ecommerce_admin_restore_site_version_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001'
  );
  if v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'restore for another portal was not rejected: %', v_result;
  end if;
  v_result := public.ecommerce_admin_delete_site_version_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001'
  );
  if v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'delete for another portal was not rejected: %', v_result;
  end if;
  v_result := public.ecommerce_admin_list_site_versions_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000002', 20, 0
  );
  if v_result->>'code' is distinct from 'ECOMMERCE_ADMIN_CONTEXT_STALE' then
    raise exception 'history for another portal was not rejected: %', v_result;
  end if;
  if (select count(*) from public.ecommerce_site_context_test_calls) <> 1 then
    raise exception 'a mismatched portal operation reached its mutation/read RPC';
  end if;

  v_result := public.ecommerce_admin_save_site_draft_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', 8, '{}'::jsonb
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'a legitimate portal-bound draft save failed: %', v_result;
  end if;
  v_result := public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', 7
  );
  if v_result->>'success' is distinct from 'false'
     or v_result->>'code' is distinct from 'ECOMMERCE_SITE_DRAFT_CONFLICT' then
    raise exception 'portal-bound publication did not preserve its expected revision: %', v_result;
  end if;
  select call_count into v_publish_calls
  from public.ecommerce_site_publish_test_calls
  where operation = 'publish';
  if v_publish_calls <> 1 then
    raise exception 'stale portal-bound revision reached the publisher (calls %)', v_publish_calls;
  end if;
  v_result := public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', 8
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'a legitimate portal-bound publish failed: %', v_result;
  end if;
  v_result := public.ecommerce_admin_list_site_versions_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', 20, 0
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'legitimate portal-bound history failed: %', v_result;
  end if;
  v_result := public.ecommerce_admin_restore_site_version_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'legitimate portal-bound restore failed: %', v_result;
  end if;
  v_result := public.ecommerce_admin_delete_site_version_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'legitimate portal-bound delete failed: %', v_result;
  end if;
  v_result := public.ecommerce_admin_list_site_versions_for_portal_v2(
    'fixture-license', 'fixture-device', 'fixture-security', 'fixture-staff',
    '10000000-0000-4000-8000-000000000001', 20, 0
  );
  if v_result->>'success' is distinct from 'true' then
    raise exception 'legitimate portal-bound history page failed: %', v_result;
  end if;
  if (select count(*) from public.ecommerce_site_context_test_calls) <> 6 then
    raise exception 'legitimate portal operations did not reach their RPC exactly once each';
  end if;
  select call_count into v_publish_calls
  from public.ecommerce_site_publish_test_calls
  where operation = 'publish';
  if v_publish_calls <> 2 then
    raise exception 'legitimate portal-bound publish did not execute exactly once (calls %)', v_publish_calls;
  end if;
  if (select count(*) from public.ecommerce_site_authorize_test_calls) <> 18
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_get_site_builder_v2') <> 3
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_save_site_draft_v2') <> 2
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_publish_site_v2') <> 6
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_list_site_versions_v2') <> 3
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_restore_site_version_v2') <> 2
     or (select count(*) from public.ecommerce_site_authorize_test_calls where operation = 'ecommerce_admin_delete_site_version_v2') <> 2 then
    raise exception 'portal-bound RPCs did not retain one canonical authorization per request';
  end if;

  if not has_function_privilege('anon', 'public.ecommerce_admin_get_site_builder_for_portal_v2(text,text,text,text,uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.ecommerce_admin_save_site_draft_for_portal_v2(text,text,text,text,uuid,bigint,jsonb)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.ecommerce_admin_publish_site_expected_revision_for_portal_v2(text,text,text,text,uuid,bigint)', 'EXECUTE')
     or not has_function_privilege('anon', 'public.ecommerce_admin_list_site_versions_for_portal_v2(text,text,text,text,uuid,integer,integer)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.ecommerce_admin_restore_site_version_for_portal_v2(text,text,text,text,uuid,uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.ecommerce_admin_delete_site_version_for_portal_v2(text,text,text,text,uuid,uuid)', 'EXECUTE') then
    raise exception 'portal-bound RPC execute grants are incomplete';
  end if;
  if exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) privilege
    where p.oid in (
      'public.ecommerce_admin_get_site_builder_for_portal_v2(text,text,text,text,uuid)'::regprocedure,
      'private.ecommerce_site_expected_portal_context_matches(jsonb,uuid)'::regprocedure
    ) and privilege.grantee = 0 and privilege.privilege_type = 'EXECUTE'
  ) then
    raise exception 'PUBLIC can execute a portal-bound RPC or its private context helper';
  end if;
end;
$test$;

rollback;
