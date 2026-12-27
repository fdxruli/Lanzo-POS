-- Keep the approved 411-row digest intact. Verify #748 independently.
with candidate as (
  select name, statements from supabase_migrations.schema_migrations where version='20261229120000'
), expected(signature, prior, patched) as (values
    ('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)',
     'd7213e1e0586abac5cde00559017e8fd','efc42d098dfbc414bca547a9b0076f32'),
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
     'f44757ce088753f1f3663a61648f0cd3','7f83642a49c4beb000451528dafca6e9'),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
     '30979fe23e387c3f36b9696aa4b5e63d','d7ff7a33ba1aea6e08d8bbaded9bbcea'),
    ('private.pos_cad_business_timezone(uuid)',
     '41493cda318d62fdf989182da5a96171','41493cda318d62fdf989182da5a96171'),
    ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)',
     null,'34a1376aaff8a104d17aaf990fb4be8c')
), checked as (
  select e.*, p.*, split_part(signature,'.',1)='public' as rpc,
    case when exists(select from candidate) then patched else prior end as wanted
  from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,chr(10)
    order by version),'UTF8')),'hex') from supabase_migrations.schema_migrations
    where version not in ('20261228120000','20261229120000')) as ledger,
  (exists(select from supabase_migrations.schema_migrations where version='20261228120000'
    and name='sales_history_receipt_loyalty' and encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex')
      ='a37027c9b778380ac02354e405455cc43ca10a2968fbd054e9af29ca0cfffda5')
  and exists(select from pg_constraint where conrelid='private.pos_loyalty_period_budgets'::regclass
    and contype='p' and pg_get_constraintdef(oid)='PRIMARY KEY (license_id, program_id, period_start)')
  and exists(select from pg_attribute where attrelid='public.business_profiles'::regclass
    and attname='timezone' and not attisdropped)
  and (select bool_and((case when wanted is null then oid is null else
    md5(pg_get_functiondef(oid))=wanted and proowner='postgres'::regrole
    and proconfig=array['search_path=""'] and prosecdef=(prior is not null)
    and proacl is not null and not exists(select from aclexplode(proacl) where is_grantable or
      (grantee<>proowner and (not rpc or grantee not in ('anon'::regrole,'authenticated'::regrole))))
    and has_function_privilege('anon',oid,'EXECUTE')=rpc
    and has_function_privilege('authenticated',oid,'EXECUTE')=rpc
    and not has_function_privilege('service_role',oid,'EXECUTE') end) is true) from checked)) as verified,
  case when not exists(select from candidate) then 'pending'
       when (select name from candidate)='loy_monthly_budget_timezone_01'
       then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
       else 'invalid' end as candidate_sql;
