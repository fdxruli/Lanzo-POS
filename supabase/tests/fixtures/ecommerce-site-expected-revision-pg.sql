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
    'portal_id', '10000000-0000-4000-8000-000000000001'
  );
end;
$$;

create function private.ecommerce_site_document_for_auth(p_auth jsonb, p_lock boolean default false)
returns public.ecommerce_site_documents language plpgsql security definer set search_path to '' as $$
declare
  v_document public.ecommerce_site_documents%rowtype;
begin
  if p_lock then
    select * into v_document
    from public.ecommerce_site_documents
    where portal_id = (p_auth->>'portal_id')::uuid
    for update;
  else
    select * into v_document
    from public.ecommerce_site_documents
    where portal_id = (p_auth->>'portal_id')::uuid;
  end if;
  return v_document;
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
end;
$test$;

rollback;
