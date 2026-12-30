-- Read only. The release binds all 414 historical rows and the approved #759 SQL.
with candidate as (
  select name, statements from supabase_migrations.schema_migrations where version = '20261230130000'
), expected(signature, prior_source, patched_source, rpc, security_definer) as (values
  ('private.pos_loyalty_exclusion_search_key_v1(text)', null, 'f95e9035de31ccce02b401a19b7f7811', false, false),
  ('private.pos_loyalty_exclusion_like_pattern_v1(text)', null, '8ec8c42784c0f125eda2c4285450974c', false, false),
  ('private.pos_loyalty_validate_exclusion_additions_v1(uuid,jsonb,jsonb)', null, 'a067031214eee9644866369e12427e9a', false, false),
  ('public.pos_loyalty_search_exclusion_catalog_v1(text,text,text,text,text,text,integer,jsonb,text,text,text)', null, '4d36d42095f3d9e282ba28bd3a562288', true, true),
  ('public.pos_loyalty_resolve_exclusions_v1(text,text,text,text,jsonb)', null, '50056c3519801c5fecee5d2b54ce939d', true, true),
  ('public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)', 'ba2765f1340d0f64732d46235744c92a', 'd4f56c33d07139c2e7197f68944706e6', true, true),
  ('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)', '58f3a9c262927a49f5b8d89ae228b6e3', '58f3a9c262927a49f5b8d89ae228b6e3', false, true),
  ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)', 'b3b7beae031a642175e2624e520acf74', 'b3b7beae031a642175e2624e520acf74', true, true),
  ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)', '8414ae6972ef6b4193b149e3d08b3a54', '8414ae6972ef6b4193b149e3d08b3a54', true, true),
  ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)', 'fb79027c182e05d005896888997f1110', 'fb79027c182e05d005896888997f1110', false, false),
  ('private.pos_loyalty_pin_budget_timezone_v1()', '52f7de88b1b4148bbd95b5463ff0fc0d', '52f7de88b1b4148bbd95b5463ff0fc0d', false, true),
  ('private.validate_pos_sync_context(text,text,text,text)', '0a8257295ac19803bbdfa3f2ddf83db4', '0a8257295ac19803bbdfa3f2ddf83db4', false, true),
  ('private.assert_pos_permission(jsonb,text)', 'e96a84485e9a80f55158fc1636b2e2f4', 'e96a84485e9a80f55158fc1636b2e2f4', false, false),
  ('private.pos_loyalty_license_eligible_v1(uuid)', '61557429d3168f25c017d04c9a49aa1e', '61557429d3168f25c017d04c9a49aa1e', false, true)
), checked as (
  select e.*, p.*, case when exists(select from candidate) then patched_source else prior_source end as wanted
  from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
), expected_index(name, table_name, method, keys) as (values
  ('pos_products_loyalty_exclusion_search_gin_idx','pos_products','gin',6),
  ('pos_products_loyalty_exclusion_barcode_idx','pos_products','btree',2),
  ('pos_products_loyalty_exclusion_sku_idx','pos_products','btree',2),
  ('pos_products_loyalty_exclusion_order_idx','pos_products','btree',3),
  ('pos_categories_loyalty_exclusion_search_gin_idx','pos_categories','gin',1),
  ('pos_categories_loyalty_exclusion_order_idx','pos_categories','btree',3),
  ('pos_laboratories_loyalty_exclusion_search_gin_idx','pos_laboratories','gin',1),
  ('pos_laboratories_loyalty_exclusion_order_idx','pos_laboratories','btree',3)
), checked_index as (
  select e.*, c.oid, i.indisvalid, i.indisready, i.indnkeyatts, t.relname as actual_table,
    n.nspname as table_schema, am.amname as actual_method
  from expected_index e
  left join pg_class c on c.oid = to_regclass('public.' || e.name)
  left join pg_index i on i.indexrelid=c.oid
  left join pg_class t on t.oid=i.indrelid
  left join pg_namespace n on n.oid=t.relnamespace
  left join pg_am am on am.oid=c.relam
)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,chr(10)
    order by version),'UTF8')),'hex') from supabase_migrations.schema_migrations
    where version <> '20261230130000') as ledger,
  (
    (select count(*) from supabase_migrations.schema_migrations where version <> '20261230130000')=414
    and not exists(select from supabase_migrations.schema_migrations where version='20261008180000')
    and exists(select from pg_available_extensions where name='pg_trgm')
    and (case when exists(select from candidate) then
       exists(select from pg_extension e join pg_namespace n on e.extnamespace=n.oid
              where e.extname='pg_trgm' and n.nspname='extensions')
      else not exists(select from pg_extension where extname='pg_trgm') end)
    and (select bool_and((case when wanted is null then oid is null else
      md5(prosrc)=wanted and proowner='postgres'::regrole
      and proconfig=array['search_path=""'] and prosecdef=security_definer
      and (proname not in ('pos_loyalty_exclusion_search_key_v1','pos_loyalty_exclusion_like_pattern_v1') or provolatile='i')
      and proacl is not null and not exists(select from aclexplode(proacl) where is_grantable or
        (grantee<>proowner and (not rpc or grantee not in ('anon'::regrole,'authenticated'::regrole))))
      and has_function_privilege('anon',oid,'EXECUTE')=rpc
      and has_function_privilege('authenticated',oid,'EXECUTE')=rpc
      and not has_function_privilege('service_role',oid,'EXECUTE') end) is true) from checked)
    and (select bool_and((case when exists(select from candidate) then
      oid is not null and indisvalid and indisready and indnkeyatts=keys and actual_table=table_name
      and table_schema='public' and actual_method=method else oid is null end) is true) from checked_index)
    and (select count(*)=3 and bool_and(c.relrowsecurity
      and not has_table_privilege('anon',c.oid,'SELECT') and not has_table_privilege('authenticated',c.oid,'SELECT')
      and has_table_privilege('service_role',c.oid,'SELECT')=(c.relname<>'pos_laboratories'))
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname in ('pos_products','pos_categories','pos_laboratories'))
    and exists(select from pg_attribute where attrelid='private.pos_loyalty_programs'::regclass
      and attname='budget_timezone' and not attisdropped)
    and exists(select from pg_trigger where tgrelid='private.pos_loyalty_programs'::regclass
      and tgenabled='O' and md5(pg_get_triggerdef(oid))='88f63425cf8debb26a92f2c10b1cab7d')
  ) as verified,
  case when not exists(select from candidate) then 'pending'
       when (select name from candidate)='loy_exclusions_catalog_01'
       then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
       else 'invalid' end as candidate_sql;
