-- Read-only post-apply contract assertions for LOY-FOUNDATION-01.
-- Run only against an isolated PostgreSQL database after the migration.
-- This fixture creates no tenants, customers, sales, payments, or wallet events.
begin;

do $test$
declare
  v_table text;
  v_relation regclass;
  v_rls boolean;
  v_definition text;
  v_trigger boolean;
  v_private_function regprocedure;
  v_public_function regprocedure;
begin
  foreach v_table in array array[
    'pos_loyalty_programs', 'pos_loyalty_program_policies', 'pos_loyalty_accounts',
    'pos_loyalty_entries', 'pos_loyalty_rights_lots', 'pos_loyalty_redemption_allocations',
    'pos_loyalty_period_budgets', 'pos_loyalty_fin01_authorizations'
  ] loop
    v_relation := to_regclass('private.' || v_table);
    if v_relation is null then raise exception 'LOYALTY_TABLE_MISSING:%', v_table; end if;
    select c.relrowsecurity into v_rls from pg_catalog.pg_class c where c.oid = v_relation;
    if v_rls is distinct from true then raise exception 'LOYALTY_RLS_DISABLED:%', v_table; end if;
    if has_table_privilege('anon', v_relation, 'SELECT,INSERT,UPDATE,DELETE')
       or has_table_privilege('authenticated', v_relation, 'SELECT,INSERT,UPDATE,DELETE')
       or has_table_privilege('service_role', v_relation, 'SELECT,INSERT,UPDATE,DELETE') then
      raise exception 'LOYALTY_DIRECT_TABLE_ACCESS_GRANTED:%', v_table;
    end if;
  end loop;

  if not exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = 'public.pos_cash_sessions'::regclass
      and a.attname = 'loyalty_wallet_sales_total' and a.attnotnull
  ) then raise exception 'LOYALTY_CASH_TOTAL_COLUMN_MISSING'; end if;

  v_private_function := to_regprocedure('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)');
  if v_private_function is null
     or has_function_privilege('anon', v_private_function, 'EXECUTE')
     or has_function_privilege('authenticated', v_private_function, 'EXECUTE')
     or has_function_privilege('service_role', v_private_function, 'EXECUTE') then
    raise exception 'LOYALTY_INTERNAL_PROCESSOR_ACCESS_INVALID';
  end if;

  foreach v_public_function in array array[
    to_regprocedure('public.pos_loyalty_get_program_policy_v1(text,text,text,text)'),
    to_regprocedure('public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)'),
    to_regprocedure('public.pos_loyalty_customer_summary_v1(text,text,text,text,text)')
  ] loop
    if v_public_function is null
       or not has_function_privilege('anon', v_public_function, 'EXECUTE')
       or not has_function_privilege('authenticated', v_public_function, 'EXECUTE')
       or has_function_privilege('service_role', v_public_function, 'EXECUTE') then
      raise exception 'LOYALTY_PUBLIC_RPC_GRANT_INVALID:%', v_public_function;
    end if;
  end loop;

  v_definition := pg_get_functiondef('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'::regprocedure);
  if position('loyalty_wallet_v1' in v_definition) = 0 then
    raise exception 'LOYALTY_FIN01_CAPABILITY_NOT_ADVERTISED';
  end if;

  v_definition := pg_get_functiondef('public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)'::regprocedure);
  if position('pos_loyalty_authorize_fin01_request_v1' in v_definition) = 0
     or position('delete from private.pos_loyalty_fin01_authorizations' in lower(v_definition)) = 0 then
    raise exception 'LOYALTY_FIN01_DISPATCH_GUARD_MISSING';
  end if;

  v_definition := pg_get_functiondef('private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)'::regprocedure);
  if position('pos_loyalty_process_financial_sale_v1' in v_definition) = 0
     or position('loyalty' in v_definition) = 0 then
    raise exception 'LOYALTY_FIN01_RESULT_HOOK_MISSING';
  end if;

  v_definition := pg_get_functiondef('private.r2b_authorize_sale_financial_request_v1(text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text)'::regprocedure);
  if position('loyalty_wallet' in v_definition) = 0
     or position('loyalty_payment_not_authorized' in lower(v_definition)) = 0 then
    raise exception 'LOYALTY_SALE_AUTHORIZER_PATCH_MISSING';
  end if;

  v_definition := pg_get_functiondef('public.pos_create_cloud_sale_cashier_legacy_r2b(text,text,text,text,jsonb,jsonb,jsonb,text,text)'::regprocedure);
  if position('loyalty_wallet_component' in v_definition) = 0
     or position('loyalty_wallet_sales_total' in v_definition) = 0 then
    raise exception 'LOYALTY_CASHIER_WRITER_PATCH_MISSING';
  end if;

  v_definition := pg_get_functiondef('public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text,text,text,text,text,text,text)'::regprocedure);
  if position('loyalty_wallet_sales_total' in v_definition) = 0 then
    raise exception 'LOYALTY_CANCELLATION_CASH_TOTAL_PATCH_MISSING';
  end if;

  select exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.pos_sales'::regclass
      and t.tgname = 'pos_loyalty_reverse_cancelled_cloud_sale_v1'
      and not t.tgisinternal
  ) into v_trigger;
  if not v_trigger then raise exception 'LOYALTY_CANCELLATION_TRIGGER_MISSING'; end if;
end;
$test$;

rollback;
