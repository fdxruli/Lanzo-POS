-- Read-only. Bind dependency definitions and ACLs to the separate dry run.
with dependencies(signature, result) as (values
  ('private.validate_pos_sync_context(text,text,text,text)', 'jsonb'),
  ('private.assert_cloud_sales_reports_final_enabled(jsonb)', 'void'),
  ('private.sales_final_scope_staff_filter(jsonb,text,uuid)', 'uuid'),
  ('private.sales_final_source_metadata(text,boolean)', 'jsonb'),
  ('private.reports_date_range(timestamptz,timestamptz)', 'jsonb'),
  ('private.pos_cad_business_timezone(uuid)', 'text'),
  ('public.enforce_pos_rpc_rate_limit_v2(text,text,text,text,text,integer,integer,integer,text,jsonb)', 'jsonb'),
  ('public.build_pos_rpc_rate_limited_response(jsonb)', 'jsonb')
), evidence as (
  select md5(string_agg(pg_get_functiondef(p.oid) || coalesce(p.proacl::text,'DEFAULT'), '|' order by signature)) as fingerprint,
    bool_and(coalesce(p.prorettype = result::regtype and pg_get_userbyid(p.proowner) = 'postgres'
      and not (has_schema_privilege('anon',p.pronamespace,'USAGE') and has_function_privilege('anon',p.oid,'EXECUTE'))
      and not (has_schema_privilege('authenticated',p.pronamespace,'USAGE') and has_function_privilege('authenticated',p.oid,'EXECUTE')),false)) as verified
  from dependencies left join pg_proc p on p.oid = to_regprocedure(signature)
), targets as (
  select count(*) as installed,
    bool_and(coalesce(p.prosecdef and p.prorettype = 'jsonb'::regtype
      and pg_get_userbyid(p.proowner) = 'postgres' and p.proconfig = array['search_path=""']
      and p.proacl @> expected.acl and p.proacl <@ expected.acl,false)) as verified
  from pg_proc p join (values
    ('pos_get_sales_final_business_insights', array['postgres=X/postgres','service_role=X/postgres','anon=X/postgres','authenticated=X/postgres']::aclitem[]),
    ('pos_get_sales_final_business_insights_unlimited', array['postgres=X/postgres']::aclitem[])
  ) expected(name,acl) on expected.name = p.proname
  where p.pronamespace = 'public'::regnamespace
)
select
  coalesce(md5(replace(pg_get_functiondef(w.oid), chr(13), '')), repeat('0',32)) as wrapper_definition_md5,
  e.fingerprint as dependencies_md5,
  coalesce(md5(replace(pg_get_functiondef(u.oid), chr(13), '')), repeat('0',32)) as internal_definition_md5,
  md5(s.proacl::text || h.proacl::text) as previous_md5,
  coalesce(
    e.verified and (t.installed = 0 or (t.installed = 2 and t.verified and w.oid is not null and u.oid is not null))
    and md5(replace(pg_get_functiondef(s.oid), chr(13), '')) = '1d8c5f8730db56be2ea65d63a3ff728c'
    and md5(replace(pg_get_functiondef(h.oid), chr(13), '')) = '3ee818f902b2cf7d4262e5bcfe6fe1cd'
    and (select count(*) = 1 from supabase_migrations.schema_migrations
      where version = '20261226010000' and name = 'loy_reporting_01_wallet_reconciliation' and cardinality(statements) > 0)
    and (select count(*) = 2
      and count(*) filter (where version = '20261226164442' and name = 'pharmacy_batch_receipt_01' and cardinality(statements) > 0) = 1
      and count(*) filter (where version = '20261226170721' and name = 'pharmacy_parent_cost_projection' and cardinality(statements) > 0) = 1
      from supabase_migrations.schema_migrations
      where version in ('20261226164442','20261226170721'))
    and not exists (select from supabase_migrations.schema_migrations
      where version > '20261226010000'
        and version not in ('20261226164442','20261226170721','20261226180000'))
    and not exists (select from supabase_migrations.schema_migrations
      where version = '20261226180000' and name <> 'stats_business_insights_02')
    and pg_get_userbyid(s.proowner) = 'postgres' and s.prosecdef
    and s.prorettype = 'jsonb'::regtype and s.proconfig @> array['search_path=""']
    and s.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[]
    and s.proacl <@ array['postgres=X/postgres','service_role=X/postgres']::aclitem[]
    and pg_get_userbyid(h.proowner) = 'postgres' and h.prosecdef
    and h.proconfig @> array['search_path=""']
    and h.proacl @> array['postgres=X/postgres']::aclitem[]
    and h.proacl <@ array['postgres=X/postgres']::aclitem[]
    and strpos(pg_get_functiondef(s.oid), 'pharmacy_initial as (') > 0
    and strpos(pg_get_functiondef(s.oid), $$'financial_coverage_version', 1$$) > 0
    and strpos(pg_get_functiondef(s.oid), $$'initial_collected_total'$$) > 0
    and strpos(pg_get_functiondef(s.oid), $$'originated_credit_total'$$) > 0
    and strpos(pg_get_functiondef(s.oid), $$'later_collected_total'$$) > 0
    and strpos(pg_get_functiondef(s.oid), $$'current_debt_total'$$) > 0
    -- The FAR-001 RPC is already installed (definition pinned separately).
    -- Supabase's historical row has no recorded statements. Its exact identity
    -- must be independently re-accredited at each read-only catalog check.
    and (select count(*) = 1
      and count(*) filter (where name = 'far_001_pharmacy_financial_reports' and statements is null) = 1
      from supabase_migrations.schema_migrations where version = '20261119010000')
    and to_regprocedure('private.sales_final_payment_family(text)') is not null
    and to_regprocedure('private.far001_financial_pharmacy(uuid)') is not null
    and to_regclass('private.pos_loyalty_programs') is not null
    and to_regclass('private.pos_loyalty_accounts') is not null
    and to_regclass('private.pos_loyalty_entries') is not null
    and exists (select 1 from pg_index i where i.indexrelid = to_regclass('private.idx_pos_loyalty_entries_sale')
      and i.indrelid = to_regclass('private.pos_loyalty_entries') and i.indisvalid and i.indisready
      and pg_get_indexdef(i.indexrelid) like '%(license_id, source_sale_id, event_type)%'
      and pg_get_expr(i.indpred, i.indrelid) = '(source_sale_id IS NOT NULL)')
    , false) as security_verified
from pg_proc s cross join pg_proc h cross join evidence e cross join targets t
left join pg_proc w on w.oid = to_regprocedure('public.pos_get_sales_final_business_insights(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz)')
left join pg_proc u on u.oid = to_regprocedure('public.pos_get_sales_final_business_insights_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz)')
where s.oid = to_regprocedure('public.pos_get_sales_final_overview_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text)')
  and h.oid = to_regprocedure('private.pos_loyalty_license_eligible_v1(uuid)');
