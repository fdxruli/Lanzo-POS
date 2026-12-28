-- Read-only production probe for the independent LOY policy closed-guard release.
with history as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version not in ('20261230130000', '20261230133000')
), catalog_release as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version='20261230130000'
), candidate as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version='20261230133000'
), save_rpc as (
  select p.*
  from pg_catalog.pg_proc p
  where p.oid=pg_catalog.to_regprocedure(
    'public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)')
), acl as (
  select p.oid,
    pg_catalog.array_agg(
      coalesce(r.rolname, 'PUBLIC') || ':' || a.privilege_type
      order by coalesce(r.rolname, 'PUBLIC'), a.privilege_type
    ) as entries
  from save_rpc p
  cross join lateral pg_catalog.aclexplode(p.proacl) a
  left join pg_catalog.pg_roles r on r.oid=a.grantee
  group by p.oid
)
select
  (select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.string_agg(pg_catalog.jsonb_build_array(version,name,statements)::text, chr(10)
      order by version), 'UTF8')), 'hex') from history) as baseline_ledger,
  (
    (select count(*)=414 from history)
    and not exists(select from history where version='20261008180000')
    and exists(select from catalog_release where name='loy_exclusions_catalog_01'
      and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.array_to_json(statements)::text, 'UTF8')), 'hex')
        ='09c0312308d672bdc77d36d68605e6cd758ecb70e12d8dae8373ec995684f774')
    and (select count(*)=1 from catalog_release)
    and (select count(*)<=1 from candidate)
  ) as baseline_ok,
  (
    exists(
      select from save_rpc p join acl a on a.oid=p.oid
      where pg_catalog.md5(p.prosrc)=case when exists(select from candidate)
        then '614d2148bde370a5ef00c101030f42c7'
        else 'd4f56c33d07139c2e7197f68944706e6' end
        and p.proowner='postgres'::pg_catalog.regrole
        and p.prosecdef
        and p.proconfig=array['search_path=""']::text[]
        and p.proacl is not null
        and a.entries=array['anon:EXECUTE','authenticated:EXECUTE','postgres:EXECUTE']::text[]
        and pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
        and pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
        and not pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE')
    )
  ) as save_rpc_ok,
  case
    when not exists(select from candidate) then 'pending'
    when (select name from candidate)='loy_policy_closed_guard_01'
      then (select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.array_to_json(statements)::text, 'UTF8')), 'hex') from candidate)
    else 'invalid'
  end as candidate_sql;
