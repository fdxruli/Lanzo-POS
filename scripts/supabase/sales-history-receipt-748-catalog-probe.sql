-- SELECT only. Return hashes, never function bodies or historical SQL.
with candidate as (
  select name, statements from supabase_migrations.schema_migrations where version='20261228120000'
), expected(proname, source_hash) as (values
  ('pos_get_sales_final_history_unlimited_v2', 'e605f7c8c2a0dfd75bb44faeec52fc0349259d624a89eda2b076654b67d7b508'),
  ('pos_get_sales_final_history_v2', case when exists(select from candidate)
    then 'a245a84f9e2ede1beb87246831e38c5c875d61c762b04544d97dda73dc715f75'
    else 'fab3ca76f6b18b6eaff1ca7973e14aef6430dfdb3553cb3df20a51b3af45f588' end)
), checked as (
  select e.proname, p.oid=to_regprocedure('public.' || e.proname ||
    '(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text)')
    and p.prokind='f' and p.prorettype='jsonb'::regtype and not p.proretset
    and p.proowner='postgres'::regrole and p.prosecdef and p.proconfig=array['search_path=""']
    and p.proacl::text='{postgres=X/postgres,service_role=X/postgres,anon=X/postgres,authenticated=X/postgres}'
    and encode(sha256(convert_to(pg_get_function_arguments(p.oid),'UTF8')),'hex') =
      '8b504d042613b8ac926afff14f3f350ffdedc48cba7c6b953bf39e3f047bcf75'
    and encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=e.source_hash as secure
  from expected e left join pg_proc p on p.pronamespace='public'::regnamespace and p.proname=e.proname
)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,chr(10)
    order by version),'UTF8')),'hex') from supabase_migrations.schema_migrations where version<>'20261228120000') as ledger,
  (select count(*)=2 and bool_and(secure is true) from checked) as verified,
  case when not exists(select from candidate) then 'pending'
       when (select name from candidate)='sales_history_receipt_loyalty'
       then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
       else 'invalid' end as candidate_sql;
