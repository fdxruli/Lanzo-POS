with signatures as (
  select
    to_regprocedure('public.ecommerce_get_pos_cloud_authority_v1(text,text,text,text,uuid,uuid,uuid)') as v1_get,
    to_regprocedure('public.ecommerce_prepare_pos_cloud_authority_v1(text,text,text,text,uuid)') as v1_prepare,
    to_regprocedure('public.ecommerce_get_pos_cloud_preparation_v2(text,text,text,text,uuid)') as v2_get,
    to_regprocedure('public.ecommerce_prepare_pos_cloud_authority_v2(text,text,text,text,uuid,text,uuid)') as v2_prepare
), deps as (
  select
    to_regclass('public.ecommerce_orders') is not null
    and to_regclass('public.ecommerce_order_inventory_reservations') is not null
    and to_regclass('public.pos_financial_operations') is not null
    and to_regclass('public.pos_idempotency_keys') is not null
    and to_regclass('public.pos_sales') is not null
    and to_regclass('public.pos_cash_sessions') is not null
    and to_regclass('public.pos_cash_station_bindings') is not null
    and to_regclass('public.pos_cash_stations') is not null
    and to_regclass('public.licenses') is not null
    and to_regprocedure('private.ecommerce_pos_draft_authorize_v1(text,text,text,text,text)') is not null
    and to_regprocedure('private.validate_pos_sync_context(text,text,text,text)') is not null
    and to_regprocedure('private.resolve_cash_actor_key(jsonb)') is not null
    and to_regprocedure('private.assert_cloud_sales_inventory_enabled(jsonb)') is not null
    and to_regprocedure('private.assert_pos_permission(jsonb,text)') is not null
    and to_regprocedure('private.ecommerce_orders_error_v1(text,text,jsonb)') is not null
    and to_regprocedure('private.resolve_financial_cash_station_v1(uuid,uuid)') is not null
    and to_regprocedure('private.pos_ecom_cloud_successor_eligible_v1(public.ecommerce_orders)') is not null
    and to_regprocedure('private.lock_financial_operation_v1(uuid,text)') is not null
    as dependencies_present
), v1 as (
  select
    s.v1_get is not null as v1_get_exists,
    s.v1_prepare is not null as v1_prepare_exists,
    md5(pg_get_functiondef(s.v1_get)) as v1_get_source_hash,
    md5(pg_get_functiondef(s.v1_prepare)) as v1_prepare_source_hash
  from signatures s
), v2 as (
  select
    s.v2_get is not null as v2_get_exists,
    s.v2_prepare is not null as v2_prepare_exists,
    coalesce(replace(regexp_replace(pg_get_function_identity_arguments(s.v2_get), '\s', '', 'g'), ',', '|'), '') as v2_get_signature,
    coalesce(replace(regexp_replace(pg_get_function_identity_arguments(s.v2_prepare), '\s', '', 'g'), ',', '|'), '') as v2_prepare_signature,
    coalesce((select p.prosecdef from pg_catalog.pg_proc p where p.oid=s.v2_get), false) as v2_get_security_definer,
    coalesce((select p.prosecdef from pg_catalog.pg_proc p where p.oid=s.v2_prepare), false) as v2_prepare_security_definer,
    coalesce((select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=s.v2_get), false) as v2_get_search_path_empty,
    coalesce((select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=s.v2_prepare), false) as v2_prepare_search_path_empty,
    coalesce((select count(*) filter (where a.grantee<>p.proowner)=3
        and bool_and(a.privilege_type='EXECUTE'
          and a.grantee in ('anon'::regrole::oid, 'authenticated'::regrole::oid, 'service_role'::regrole::oid)) filter (where a.grantee<>p.proowner)
      from pg_catalog.pg_proc p cross join lateral aclexplode(p.proacl) a
      where p.oid=s.v2_get)
      and not exists(select 1 from pg_catalog.pg_proc p cross join lateral aclexplode(p.proacl) a
        where p.oid=s.v2_get and a.grantee=0), false) as v2_get_acl_exact,
    coalesce((select count(*) filter (where a.grantee<>p.proowner)=3
        and bool_and(a.privilege_type='EXECUTE'
          and a.grantee in ('anon'::regrole::oid, 'authenticated'::regrole::oid, 'service_role'::regrole::oid)) filter (where a.grantee<>p.proowner)
      from pg_catalog.pg_proc p cross join lateral aclexplode(p.proacl) a
      where p.oid=s.v2_prepare)
      and not exists(select 1 from pg_catalog.pg_proc p cross join lateral aclexplode(p.proacl) a
        where p.oid=s.v2_prepare and a.grantee=0), false) as v2_prepare_acl_exact
  from signatures s
), enrollment as (
  select c.relrowsecurity as enrollment_rls_enabled,
    not exists(
      select 1 from aclexplode(coalesce(c.relacl, acldefault('r',c.relowner))) a
      where a.grantee in (0,'anon'::regrole::oid,'authenticated'::regrole::oid,'service_role'::regrole::oid)
    ) as enrollment_acl_closed,
    (select count(*)::bigint from private.pos_ecom_cloud_authority_enrollment_v1) as enrollment_row_count,
    (select md5(coalesce(string_agg(e.license_id::text||':'||coalesce(e.enrolled_at::text,''), ',' order by e.license_id::text),''))
      from private.pos_ecom_cloud_authority_enrollment_v1 e) as enrollment_digest
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where n.nspname='private' and c.relname='pos_ecom_cloud_authority_enrollment_v1'
)
select
  v1.v1_get_exists,v1.v1_prepare_exists,v1.v1_get_source_hash,v1.v1_prepare_source_hash,
  v2.v2_get_exists,v2.v2_prepare_exists,v2.v2_get_signature,v2.v2_prepare_signature,
  v2.v2_get_security_definer,v2.v2_prepare_security_definer,
  v2.v2_get_search_path_empty,v2.v2_prepare_search_path_empty,
  v2.v2_get_acl_exact,v2.v2_prepare_acl_exact,deps.dependencies_present,
  exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='private' and c.relname='pos_ecom_cloud_authority_enrollment_v1') as enrollment_table_exists,
  coalesce(enrollment.enrollment_rls_enabled,false) as enrollment_rls_enabled,
  coalesce(enrollment.enrollment_acl_closed,false) as enrollment_acl_closed,
  coalesce(enrollment.enrollment_row_count,-1) as enrollment_row_count,
  coalesce(enrollment.enrollment_digest,md5('missing')) as enrollment_digest
from v1 cross join v2 cross join deps left join enrollment on true;
