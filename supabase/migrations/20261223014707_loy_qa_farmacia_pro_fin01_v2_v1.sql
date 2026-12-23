-- One-off, owner-authorized Farmacia Pro QA provisioning.
-- This migration installs the private procedure only. It does not provision a license.
begin;

do $guard$
begin
  if current_user <> 'postgres' then
    raise exception 'LOY_QA_PROVISIONING_REQUIRES_POSTGRES';
  end if;
  if to_regclass('supabase_migrations.schema_migrations') is null
     or not exists (
       select 1 from supabase_migrations.schema_migrations
        where version = '20261023033028'
          and name = 'fin01_cloud_sync_protocol_v2_r1'
     ) then
    raise exception 'LOY_QA_FIN01_V2_MIGRATION_REQUIRED';
  end if;
  if to_regclass('private.pos_fin01_qa_pilots_v2') is null
     or to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)') is null
     or to_regprocedure('private.license_entitlement_state_v1(uuid)') is null
     or to_regprocedure('private.pos_loyalty_license_eligible_v1(uuid)') is null
     or to_regprocedure('private.pos_loyalty_fin01_compatibility_v1(uuid)') is null
     or to_regprocedure('private.issue_license_onboarding_invitation(text)') is null
     or to_regprocedure('public.admin_enroll_owner_with_invitation(text,text,text,text,jsonb,text,text,text)') is null
     or to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])') is null then
    raise exception 'LOY_QA_REQUIRED_FIN01_LOYALTY_OR_ONBOARDING_DEPENDENCY_MISSING';
  end if;
  if exists (
    select 1
      from unnest(array[
        'public.licenses','public.plans','public.license_periods','public.business_profiles','public.license_events',
        'public.license_devices','public.license_admin_users','public.pos_customers','public.pos_customer_ledger',
        'public.pos_sales','public.pos_sale_payments','public.pos_cash_sessions','public.pos_cash_movements',
        'public.pos_inventory_movements','public.pos_financial_operations','public.pos_idempotency_keys','public.pos_sync_events',
        'private.pos_historical_credit_authorizations','private.pos_historical_credit_receipts',
        'private.license_onboarding_invitations','private.pos_loyalty_programs','private.pos_loyalty_accounts','private.pos_loyalty_entries'
      ]::text[]) as required_relation(name)
     where to_regclass(required_relation.name) is null
  ) then
    raise exception 'LOY_QA_REQUIRED_PROVISIONING_RELATION_MISSING';
  end if;
  if to_regprocedure('public.sync_license_plan_snapshot()') is null
     or not exists (
       select 1
         from pg_trigger t
        where t.tgrelid = 'public.licenses'::regclass
          and not t.tgisinternal
          and t.tgname = 'trg_sync_license_plan_snapshot_before_write'
          and t.tgfoid = 'public.sync_license_plan_snapshot()'::regprocedure
     ) then
    raise exception 'LOY_QA_LICENSE_PLAN_SNAPSHOT_TRIGGER_MISSING';
  end if;
  if not exists (
    select 1
      from pg_constraint c
     where c.conrelid = 'public.license_periods'::regclass
       and c.conname = 'license_periods_period_type_check'
       and position('admin_grant' in pg_get_constraintdef(c.oid)) > 0
  ) then
    raise exception 'LOY_QA_ADMIN_GRANT_PERIOD_TYPE_NOT_SUPPORTED';
  end if;
  if exists (
    select 1
      from pg_proc p
     where p.oid = to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)')
       and (p.prosecdef is distinct from false or pg_get_userbyid(p.proowner) <> 'postgres')
  ) then
    raise exception 'LOY_QA_FIN01_ACTIVATOR_SECURITY_DRIFT';
  end if;
  if position(
       'loyalty_wallet_v1' in pg_get_functiondef(
         to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])')
       )
     ) = 0 then
    raise exception 'LOY_QA_WALLET_CAPABILITY_NOT_INSTALLED';
  end if;
  if exists (
    select 1
      from pg_proc p
     where p.oid in (
       to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)'),
       to_regprocedure('private.issue_license_onboarding_invitation(text)')
     )
       and has_function_privilege('anon', p.oid, 'EXECUTE')
  ) or exists (
    select 1
      from pg_proc p
     where p.oid in (
       to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)'),
       to_regprocedure('private.issue_license_onboarding_invitation(text)')
     )
       and has_function_privilege('authenticated', p.oid, 'EXECUTE')
  ) or exists (
    select 1
      from pg_proc p
     where p.oid in (
       to_regprocedure('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)'),
       to_regprocedure('private.issue_license_onboarding_invitation(text)')
     )
       and has_function_privilege('service_role', p.oid, 'EXECUTE')
  ) then
    raise exception 'LOY_QA_ADMIN_DEPENDENCY_ACL_TOO_BROAD';
  end if;
  if not exists (
    select 1
      from pg_trigger t
     where t.tgrelid = 'public.licenses'::regclass
       and not t.tgisinternal
       and t.tgfoid = 'private.pos_fin01_register_new_tenant_v2()'::regprocedure
  ) then
    raise exception 'LOY_QA_FIN01_BIRTH_TRIGGER_MISSING';
  end if;
end;
$guard$;

create table private.loy_qa_farmacia_provision_v1 (
  request_folio text primary key
    check (request_folio = 'LOY-PILOT-BOOTSTRAP-01'),
  authorization_reference text not null unique
    check (length(btrim(authorization_reference)) between 1 and 200),
  business_name text not null
    check (length(btrim(business_name)) between 3 and 200),
  license_id uuid not null unique
    references public.licenses(id) on delete restrict,
  period_starts_at timestamptz not null,
  period_ends_at timestamptz not null,
  provisioned_at timestamptz not null default transaction_timestamp(),
  provisioned_by text not null default session_user,
  constraint loy_qa_farmacia_provision_v1_period_range
    check (period_ends_at > period_starts_at)
);

alter table private.loy_qa_farmacia_provision_v1 owner to postgres;
alter table private.loy_qa_farmacia_provision_v1 enable row level security;
revoke all on table private.loy_qa_farmacia_provision_v1
  from public, anon, authenticated, service_role;

create or replace function private.pos_loy_qa_provision_farmacia_pro_v1(
  p_request_folio text,
  p_business_name text,
  p_authorization_reference text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_existing private.loy_qa_farmacia_provision_v1%rowtype;
  v_existing_state record;
  v_plan public.plans%rowtype;
  v_entitlement record;
  v_fin01 private.pos_fin01_qa_pilots_v2%rowtype;
  v_license_id uuid;
  v_license_key text;
  v_license_payload text;
  v_period_id uuid;
  v_period_start timestamptz;
  v_period_end timestamptz;
  v_activation jsonb;
  v_business_name text := nullif(btrim(coalesce(p_business_name, '')), '');
  v_authorization_reference text := nullif(btrim(coalesce(p_authorization_reference, '')), '');
begin
  if current_user <> 'postgres' then
    raise exception 'LOY_QA_PROVISIONING_REQUIRES_POSTGRES';
  end if;
  if p_request_folio is distinct from 'LOY-PILOT-BOOTSTRAP-01' then
    raise exception 'LOY_QA_PROVISIONING_ONLY_ACCEPTS_THE_PILOT_FOLIO';
  end if;
  if v_business_name is null or length(v_business_name) < 3 or length(v_business_name) > 200
     or v_authorization_reference is null or length(v_authorization_reference) > 200 then
    raise exception 'LOY_QA_PROVISIONING_INPUT_INVALID';
  end if;

  -- Serialize concurrent calls. A committed replay returns the same identity;
  -- a rolled-back call leaves no reservation and can safely be retried.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('loy-qa-farmacia-pro:' || p_request_folio, 0)
  );

  select * into v_existing
    from private.loy_qa_farmacia_provision_v1 q
   where q.request_folio = p_request_folio
   for update;
  if found then
    if v_existing.authorization_reference is distinct from v_authorization_reference
       or v_existing.business_name is distinct from v_business_name then
      raise exception 'LOY_QA_PROVISIONING_FOLIO_ALREADY_BOUND';
    end if;
    select l.license_key, l.status, l.license_type, p.code as plan_code,
           l.expires_at, f.protocol, f.generation
      into v_existing_state
      from public.licenses l
      left join public.plans p on p.id = l.plan_id
      left join private.pos_fin01_qa_pilots_v2 f on f.license_id = l.id
     where l.id = v_existing.license_id;
    if not found then
      raise exception 'LOY_QA_PROVISIONING_LEDGER_LICENSE_MISSING';
    end if;
    return jsonb_build_object(
      'status', 'ALREADY_PROVISIONED',
      'request_folio', p_request_folio,
      'license_id', v_existing.license_id,
      'license_key', v_existing_state.license_key,
      'license_status', v_existing_state.status,
      'license_type', v_existing_state.license_type,
      'plan_code', v_existing_state.plan_code,
      'expires_at', v_existing_state.expires_at,
      'fin01_protocol', v_existing_state.protocol,
      'fin01_generation', v_existing_state.generation,
      'replayed', true
    );
  end if;

  -- A matching legacy/manual record is a conflict, never a candidate to convert.
  if exists (
    select 1 from public.license_periods lp
     where lp.metadata->>'request_folio' = p_request_folio
        or lp.metadata->>'manual_issue_ref' = p_request_folio
  ) or exists (
    select 1 from public.license_events e
     where e.metadata->>'request_folio' = p_request_folio
        or e.metadata->>'manual_issue_ref' = p_request_folio
  ) then
    raise exception 'LOY_QA_PROVISIONING_FOLIO_EXISTS_OUTSIDE_THIS_PROCEDURE';
  end if;

  select * into v_plan
    from public.plans p
   where p.code = 'pro_monthly'
     and p.is_active is true
   for share;
  if not found
     or v_plan.name is distinct from 'Lanzo Nube'
     or v_plan.max_devices is distinct from 5
     or not (coalesce(v_plan.features, '{}'::jsonb) @> '{
       "cloud_pos_sync": true,
       "cloud_sales_sync_base": true,
       "cloud_sales_cashier": true,
       "cloud_cash_sync": true
     }'::jsonb) then
    raise exception 'LOY_QA_PRO_MONTHLY_CONTRACT_CHANGED_OR_INELIGIBLE';
  end if;

  v_period_start := transaction_timestamp();
  v_period_end := v_period_start + interval '1 month';
  v_license_id := extensions.gen_random_uuid();
  v_license_payload := upper(encode(extensions.gen_random_bytes(8), 'hex'));
  v_license_key := 'LANZO-' || substr(v_license_payload, 1, 4) || '-'
    || substr(v_license_payload, 5, 4) || '-'
    || substr(v_license_payload, 9, 4) || '-'
    || substr(v_license_payload, 13, 4);

  insert into public.licenses (
    id, license_key, plan_id, license_type, max_devices, duration_months,
    price, status, expires_at, is_lifetime, product_name,
    organization_name, owner_email, features
  ) values (
    v_license_id, v_license_key, v_plan.id, 'subscription', v_plan.max_devices, 1,
    null, 'active', v_period_end, false, 'Lanzo POS Pro',
    v_business_name, null, null
  );

  -- The license AFTER INSERT trigger recorded generation 1 in this same xid.
  -- Activation immediately follows the birth INSERT and precedes every other
  -- business, device, customer, loyalty, or financial row write.
  v_activation := private.pos_fin01_set_clean_qa_protocol_v2(
    v_license_id, 2, 1, v_authorization_reference
  );
  if (v_activation->>'protocol')::integer is distinct from 2
     or (v_activation->>'generation')::bigint is distinct from 2 then
    raise exception 'LOY_QA_FIN01_V2_ACTIVATION_INVARIANT';
  end if;

  insert into public.license_periods (
    license_id, plan_id, plan_code_snapshot, plan_name_snapshot,
    period_type, status, starts_at, ends_at, ai_agent_limit, metadata
  ) values (
    v_license_id, v_plan.id, v_plan.code, v_plan.name,
    'admin_grant', 'active', v_period_start, v_period_end,
    greatest(coalesce((v_plan.features->>'ai_agent_total_limit')::integer, 0), 0),
    jsonb_build_object(
      'source', 'loy_qa_farmacia_pro_fin01_v2_v1',
      'request_folio', p_request_folio,
      'authorization_reference', v_authorization_reference,
      'grant_reason', 'authorized_one_month_qa',
      'charged', false,
      'revenue_recorded', false,
      'duration_months', 1
    )
  ) returning id into v_period_id;

  -- The plan snapshot trigger copies the public catalog price on INSERT.
  -- This no-charge grant keeps no paid amount on the license row.
  update public.licenses
     set price = null
   where id = v_license_id;

  insert into public.business_profiles (
    license_id, business_name, business_type
  ) values (
    v_license_id, v_business_name, array['farmacia'::public.business_category]
  );

  insert into public.license_events (license_key, event_type, metadata)
  values
    (v_license_key, 'ADMIN_QA_LICENSE_CREATED', jsonb_build_object(
      'source', 'loy_qa_farmacia_pro_fin01_v2_v1',
      'request_folio', p_request_folio,
      'authorization_reference', v_authorization_reference,
      'plan_code', v_plan.code,
      'license_type', 'subscription',
      'charged', false,
      'created_at', v_period_start
    )),
    (v_license_key, 'ADMIN_QA_PERIOD_CREATED', jsonb_build_object(
      'source', 'loy_qa_farmacia_pro_fin01_v2_v1',
      'request_folio', p_request_folio,
      'authorization_reference', v_authorization_reference,
      'period_id', v_period_id,
      'period_type', 'admin_grant',
      'starts_at', v_period_start,
      'ends_at', v_period_end,
      'charged', false
    ));

  select * into v_entitlement
    from private.license_entitlement_state_v1(v_license_id)
   limit 1;
  if not found
     or v_entitlement.is_entitled is not true
     or v_entitlement.plan_code is distinct from 'pro_monthly'
     or v_entitlement.expires_at is distinct from v_period_end
     or not (coalesce(v_entitlement.effective_features, '{}'::jsonb) @> '{
       "cloud_pos_sync": true,
       "cloud_sales_sync_base": true,
       "cloud_sales_cashier": true,
       "cloud_cash_sync": true
     }'::jsonb) then
    raise exception 'LOY_QA_ENTITLEMENT_INVARIANT';
  end if;
  if not exists (
    select 1 from public.licenses l
     where l.id = v_license_id
       and l.plan_id = v_plan.id
       and l.status = 'active'
       and l.license_type = 'subscription'
       and l.max_devices = v_plan.max_devices
       and l.is_lifetime is false
       and l.price is null
       and l.expires_at = v_period_end
  ) or (select count(*) from public.license_periods lp
         where lp.license_id = v_license_id and lp.status = 'active') <> 1
    or not exists (
      select 1 from public.license_periods lp
       where lp.license_id = v_license_id
         and lp.plan_id = v_plan.id
         and lp.plan_code_snapshot = v_plan.code
         and lp.period_type = 'admin_grant'
         and lp.status = 'active'
         and lp.starts_at = v_period_start
         and lp.ends_at = v_period_end
    )
    or (select count(*) from public.business_profiles bp where bp.license_id = v_license_id) <> 1
    or not exists (
      select 1 from public.business_profiles bp
       where bp.license_id = v_license_id
         and coalesce(bp.business_type @> array['farmacia'::public.business_category], false)
    ) then
    raise exception 'LOY_QA_LICENSE_PERIOD_OR_PROFILE_INVARIANT';
  end if;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOY_QA_FARMACIA_PRO_NOT_ELIGIBLE';
  end if;
  if private.pos_loyalty_fin01_compatibility_v1(v_license_id) is distinct from 'READY' then
    raise exception 'LOY_QA_FIN01_WALLET_COMPATIBILITY_NOT_READY';
  end if;

  select * into v_fin01
    from private.pos_fin01_qa_pilots_v2 f
   where f.license_id = v_license_id;
  if not found
     or v_fin01.protocol is distinct from 2
     or v_fin01.generation is distinct from 2
     or v_fin01.creation_xid is distinct from pg_catalog.pg_current_xact_id()
     or v_fin01.approval_reference is distinct from v_authorization_reference then
    raise exception 'LOY_QA_FIN01_BIRTH_TRANSACTION_INVARIANT';
  end if;

  if exists (select 1 from public.license_devices d where d.license_id = v_license_id)
     or exists (select 1 from public.license_admin_users u where u.license_id = v_license_id and u.is_owner is true)
     or exists (select 1 from public.pos_customers c where c.license_id = v_license_id)
     or exists (select 1 from public.pos_customer_ledger c where c.license_id = v_license_id)
     or exists (select 1 from public.pos_sales s where s.license_id = v_license_id)
     or exists (select 1 from public.pos_sale_payments p where p.license_id = v_license_id)
     or exists (select 1 from public.pos_cash_sessions c where c.license_id = v_license_id)
     or exists (select 1 from public.pos_cash_movements c where c.license_id = v_license_id)
     or exists (select 1 from public.pos_inventory_movements i where i.license_id = v_license_id)
     or exists (select 1 from public.pos_financial_operations f where f.license_id = v_license_id)
     or exists (select 1 from public.pos_idempotency_keys i where i.license_id = v_license_id)
     or exists (select 1 from public.pos_sync_events s where s.license_id = v_license_id)
     or exists (select 1 from private.pos_historical_credit_authorizations a where a.license_id = v_license_id)
     or exists (select 1 from private.pos_historical_credit_receipts r where r.license_id = v_license_id)
     or exists (select 1 from private.license_onboarding_invitations i where i.license_id = v_license_id)
     or exists (select 1 from private.pos_loyalty_programs p where p.license_id = v_license_id)
     or exists (select 1 from private.pos_loyalty_accounts a where a.license_id = v_license_id)
     or exists (select 1 from private.pos_loyalty_entries e where e.license_id = v_license_id) then
    raise exception 'LOY_QA_INITIAL_EMPTY_STATE_INVARIANT';
  end if;

  insert into private.loy_qa_farmacia_provision_v1 (
    request_folio, authorization_reference, business_name,
    license_id, period_starts_at, period_ends_at
  ) values (
    p_request_folio, v_authorization_reference, v_business_name,
    v_license_id, v_period_start, v_period_end
  );

  return jsonb_build_object(
    'status', 'CREATED',
    'request_folio', p_request_folio,
    'license_id', v_license_id,
    'license_key', v_license_key,
    'business_name', v_business_name,
    'license_type', 'subscription',
    'license_status', 'active',
    'plan_code', v_plan.code,
    'plan_name', v_plan.name,
    'period_type', 'admin_grant',
    'period_starts_at', v_period_start,
    'period_ends_at', v_period_end,
    'charged', false,
    'max_devices', v_plan.max_devices,
    'fin01_protocol', v_fin01.protocol,
    'fin01_generation', v_fin01.generation,
    'loyalty_license_eligible', true,
    'fin01_wallet_compatibility', 'READY',
    'owner_count', 0,
    'device_count', 0,
    'customer_count', 0,
    'sale_count', 0,
    'financial_operation_count', 0,
    'idempotency_key_count', 0,
    'loyalty_program_count', 0,
    'loyalty_account_count', 0,
    'loyalty_entry_count', 0,
    'replayed', false
  );
end;
$function$;

alter function private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text) owner to postgres;
revoke all on function private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)
  to postgres;

comment on table private.loy_qa_farmacia_provision_v1 is
  'Idempotency and audit record for the single owner-authorized LOY-PILOT-BOOTSTRAP-01 Farmacia Pro QA grant.';
comment on function private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text) is
  'Creates one new, clean Farmacia Pro QA license and activates FIN01 v2 in its birth transaction. Private postgres-only operation; no invitation or Loyalty program is created.';

commit;
