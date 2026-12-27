-- Approved history through #747 plus the exact #748 and #751 SQL records.
with candidate as (
  select name, statements from supabase_migrations.schema_migrations where version='20261230120000'
), expected(signature, prior, patched) as (values
    ('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)',
     'efc42d098dfbc414bca547a9b0076f32','efc42d098dfbc414bca547a9b0076f32'),
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
     '7f83642a49c4beb000451528dafca6e9','67f4612e1ac3697b2604add3dbef9ab6'),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
     'd7ff7a33ba1aea6e08d8bbaded9bbcea','61832a2bc909573951aa02c571cb4e72'),
    ('public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)',
     'eb6b7919e134bb323a727cdd52794af1','eb6b7919e134bb323a727cdd52794af1'),
    ('private.pos_cad_business_timezone(uuid)',
     '41493cda318d62fdf989182da5a96171','41493cda318d62fdf989182da5a96171'),
    ('private.pos_loyalty_guard_active_fin01_v2_v1()',
     '4c364c882a29a0521b5a2fdd47e8b3f2','4c364c882a29a0521b5a2fdd47e8b3f2'),
    ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)',
     '34a1376aaff8a104d17aaf990fb4be8c','1ce0c6bbbcc728d7935a5a4ee57923e1'),
    ('private.pos_loyalty_pin_budget_timezone_v1()',
     null,'efc12d2d64d1499db69bca9acbebf58b')
), checked as (
  select e.*, p.*, split_part(signature,'.',1)='public' as rpc,
    case when exists(select from candidate) then patched else prior end as wanted
  from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,chr(10)
    order by version),'UTF8')),'hex') from supabase_migrations.schema_migrations
    where version not in ('20261228120000','20261229120000','20261230120000')) as ledger,
  (exists(select from supabase_migrations.schema_migrations where version='20261228120000'
    and name='sales_history_receipt_loyalty' and encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex')
      ='a37027c9b778380ac02354e405455cc43ca10a2968fbd054e9af29ca0cfffda5')
  and exists(select from supabase_migrations.schema_migrations where version='20261229120000'
    and name='loy_monthly_budget_timezone_01' and encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex')
      ='36ec1c32e3178d19c3d4e2569c933ae10177e2253b43fd2a9757f1ae53f35026')
  and (exists(select from candidate) = exists(select from pg_attribute
    where attrelid='private.pos_loyalty_programs'::regclass and attname='budget_timezone' and not attisdropped))
  and (not exists(select from candidate) or (
    exists(select from pg_constraint where conrelid='private.pos_loyalty_programs'::regclass and convalidated
      and md5(pg_get_constraintdef(oid))='2f55f4b0dc4c317cb5ec797b87ad8887')
    and exists(select from pg_trigger where tgrelid='private.pos_loyalty_programs'::regclass
      and tgenabled='O' and md5(pg_get_triggerdef(oid))='88f63425cf8debb26a92f2c10b1cab7d')))
  and exists(select from pg_constraint where conrelid='private.pos_loyalty_programs'::regclass
    and pg_get_constraintdef(oid)='UNIQUE (license_id, program_key)')
  and exists(select from pg_trigger where tgrelid='private.pos_loyalty_programs'::regclass
    and tgenabled='O' and md5(pg_get_triggerdef(oid))='77596080406f457c2a115c0d0d2b6b97')
  and exists(select from pg_constraint where conrelid='private.pos_loyalty_period_budgets'::regclass
    and contype='p' and pg_get_constraintdef(oid)='PRIMARY KEY (license_id, program_id, period_start)')
  and exists(select from pg_attribute where attrelid='public.business_profiles'::regclass
    and attname='timezone' and not attisdropped)
  and (select bool_and((case when wanted is null then oid is null else
    md5(pg_get_functiondef(oid))=wanted and proowner='postgres'::regrole
    and proconfig=array['search_path=""'] and prosecdef=(proname<>'pos_loyalty_budget_month_v1')
    and proacl is not null and not exists(select from aclexplode(proacl) where is_grantable or
      (grantee<>proowner and (not rpc or grantee not in ('anon'::regrole,'authenticated'::regrole))))
    and has_function_privilege('anon',oid,'EXECUTE')=rpc
    and has_function_privilege('authenticated',oid,'EXECUTE')=rpc
    and not has_function_privilege('service_role',oid,'EXECUTE') end) is true) from checked)) as verified,
  case when not exists(select from candidate) then 'pending'
       when (select name from candidate)='loy_budget_timezone_pin_01'
       then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
       else 'invalid' end as candidate_sql;
