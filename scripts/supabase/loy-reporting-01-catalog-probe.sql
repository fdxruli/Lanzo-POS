-- Read-only catalog evidence for the exact report and dependencies. No business data.
select
  md5(replace(pg_get_functiondef(s.oid), chr(13), '')) as summary_definition_md5,
  md5(coalesce(s.proacl::text, 'NULL')) as summary_acl_md5,
  md5(replace(pg_get_functiondef(h.oid), chr(13), '')) as process_definition_md5,
  md5(coalesce(h.proacl::text, 'NULL')) as process_acl_md5,
  coalesce(
    pg_get_userbyid(s.proowner) = 'postgres' and s.prosecdef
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
from pg_proc s cross join pg_proc h
where s.oid = to_regprocedure('public.pos_get_sales_final_overview_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text)')
  and h.oid = to_regprocedure('private.pos_loyalty_license_eligible_v1(uuid)');
