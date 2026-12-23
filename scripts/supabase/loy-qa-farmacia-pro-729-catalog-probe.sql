with objects as (
  select
    to_regclass('private.loy_qa_farmacia_provision_v1') as provision_table,
    to_regprocedure('private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)') as provision_function
), dependencies as (
  select
    to_regclass('supabase_migrations.schema_migrations') is not null
    and exists (
      select 1 from supabase_migrations.schema_migrations
       where version = '20261023033028'
         and name = 'fin01_cloud_sync_protocol_v2_r1'
    )
    and to_regclass('private.pos_fin01_qa_pilots_v2') is not null
    and to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)') is not null
    and to_regprocedure('private.license_entitlement_state_v1(uuid)') is not null
    and to_regprocedure('private.pos_loyalty_license_eligible_v1(uuid)') is not null
    and to_regprocedure('private.pos_loyalty_fin01_compatibility_v1(uuid)') is not null
    and to_regprocedure('private.issue_license_onboarding_invitation(text)') is not null
    and to_regprocedure('public.admin_enroll_owner_with_invitation(text,text,text,text,jsonb,text,text,text)') is not null
    and to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])') is not null
    and to_regprocedure('public.sync_license_plan_snapshot()') is not null
    and exists (
      select 1 from pg_trigger t
       where t.tgrelid = 'public.licenses'::regclass
         and not t.tgisinternal
         and t.tgname = 'trg_sync_license_plan_snapshot_before_write'
         and t.tgfoid = 'public.sync_license_plan_snapshot()'::regprocedure
    )
    and exists (
      select 1 from pg_constraint c
       where c.conrelid = 'public.license_periods'::regclass
         and c.conname = 'license_periods_period_type_check'
         and position('admin_grant' in pg_get_constraintdef(c.oid)) > 0
    )
    and position(
      'loyalty_wallet_v1' in pg_get_functiondef(
        to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])')
      )
    ) > 0
    and not exists (
      select 1 from pg_proc p
       where p.oid = to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)')
         and (p.prosecdef is distinct from false or pg_get_userbyid(p.proowner) <> 'postgres'
           or has_function_privilege('anon',p.oid,'execute')
           or has_function_privilege('authenticated',p.oid,'execute')
           or has_function_privilege('service_role',p.oid,'execute'))
    )
    and not exists (
      select 1 from unnest(array[
        'public.licenses','public.plans','public.license_periods','public.business_profiles','public.license_events',
        'public.license_devices','public.license_admin_users','public.pos_customers','public.pos_customer_ledger',
        'public.pos_sales','public.pos_sale_payments','public.pos_cash_sessions','public.pos_cash_movements',
        'public.pos_inventory_movements','public.pos_financial_operations','public.pos_idempotency_keys','public.pos_sync_events',
        'private.pos_historical_credit_authorizations','private.pos_historical_credit_receipts',
        'private.license_onboarding_invitations','private.pos_loyalty_programs','private.pos_loyalty_accounts','private.pos_loyalty_entries'
      ]::text[]) as required_relation(name)
       where to_regclass(required_relation.name) is null
    ) as dependencies_present
), candidate_table as (
  select c.oid, c.relowner, c.relrowsecurity, c.relacl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'private' and c.relname = 'loy_qa_farmacia_provision_v1'
), candidate_function as (
  select p.oid, p.proowner, p.prosecdef, p.proconfig, p.proacl
    from pg_proc p
   where p.oid = to_regprocedure('private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)')
), side_effects as (
  select
    case when (select provision_table from objects) is null then 0::bigint
      else coalesce((xpath('//row/n/text()', query_to_xml(
        'select count(*) as n from private.loy_qa_farmacia_provision_v1 where request_folio = ''LOY-PILOT-BOOTSTRAP-01''', false, true, ''
      )))[1]::text::bigint, -1) end as provision_row_count,
    (select count(*)::bigint from public.license_periods where metadata->>'request_folio' = 'LOY-PILOT-BOOTSTRAP-01') as matching_period_count,
    (select count(*)::bigint from public.license_events where metadata->>'request_folio' = 'LOY-PILOT-BOOTSTRAP-01') as matching_event_count
)
select
  (select provision_table is not null from objects) as provision_table_exists,
  coalesce((select pg_get_userbyid(relowner) = 'postgres' from candidate_table), false) as provision_table_owner_postgres,
  coalesce((select relrowsecurity from candidate_table), false) as provision_table_rls_enabled,
  coalesce((select not exists (
    select 1 from aclexplode(coalesce(relacl, acldefault('r', relowner))) a
     where a.grantee <> relowner
  ) from candidate_table), false) as provision_table_acl_closed,
  (select provision_function is not null from objects) as provision_function_exists,
  coalesce((select pg_get_userbyid(proowner) = 'postgres' from candidate_function), false) as provision_function_owner_postgres,
  coalesce((select not prosecdef from candidate_function), false) as provision_function_security_invoker,
  coalesce((select proconfig @> array['search_path=""'] from candidate_function), false) as provision_function_search_path_empty,
  coalesce((select has_function_privilege('postgres', oid, 'execute')
    and not has_function_privilege('anon', oid, 'execute')
    and not has_function_privilege('authenticated', oid, 'execute')
    and not has_function_privilege('service_role', oid, 'execute')
    and not exists (select 1 from aclexplode(proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')
    and not exists (select 1 from aclexplode(proacl) a where a.grantee <> proowner)
    from candidate_function), false) as provision_function_acl_postgres_only,
  dependencies.dependencies_present,
  side_effects.provision_row_count,
  side_effects.matching_period_count,
  side_effects.matching_event_count
from dependencies cross join side_effects;
