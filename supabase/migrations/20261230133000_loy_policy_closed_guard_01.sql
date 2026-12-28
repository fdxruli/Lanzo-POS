begin;
set local search_path = '';

do $precondition$
declare
  v_function pg_catalog.pg_proc;
  v_acl text[];
begin
  select p.* into v_function
  from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)');
  if not found then
    raise exception 'LOY_POLICY_CLOSED_GUARD_FUNCTION_MISSING';
  end if;

  select pg_catalog.array_agg(
    coalesce(r.rolname, 'PUBLIC') || ':' || a.privilege_type
    order by coalesce(r.rolname, 'PUBLIC'), a.privilege_type
  ) into v_acl
  from pg_catalog.aclexplode(v_function.proacl) a
  left join pg_catalog.pg_roles r on r.oid = a.grantee;

  if pg_catalog.md5(v_function.prosrc) is distinct from 'd4f56c33d07139c2e7197f68944706e6'
     or v_function.proowner <> 'postgres'::pg_catalog.regrole
     or v_function.prosecdef is distinct from true
     or v_function.proconfig is distinct from array['search_path=""']::text[]
     or v_function.proacl is null
     or v_acl is distinct from array['anon:EXECUTE', 'authenticated:EXECUTE', 'postgres:EXECUTE']::text[] then
    raise exception 'LOY_POLICY_CLOSED_GUARD_DEPENDENCY_DRIFT';
  end if;
end;
$precondition$;

create or replace function public.pos_loyalty_save_program_policy_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_expected_version integer default 0,
  p_policy jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_program private.pos_loyalty_programs;
  v_input jsonb;
  v_previous_policy jsonb;
  v_policy jsonb;
  v_version integer;
  v_tier jsonb;
  v_margin numeric;
  v_rate numeric;
  v_last_margin numeric := -1;
  v_idx integer;
  v_monthly_budget numeric;
  v_maximum_reward numeric;
  v_minimum_available_balance numeric;
  v_maximum_redemption numeric;
  v_reference_rate numeric;
  v_expiry_days integer;
  v_actor_key text;
  v_device_id uuid;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_policy) <> 'object' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_input := private.pos_loyalty_default_pharmacy_policy_v1() || p_policy;
  if exists (
    select 1 from jsonb_object_keys(p_policy) as keys(key)
    where key not in (
      'reference_reward_rate_percent', 'margin_tiers', 'expiry_days',
      'minimum_available_balance', 'maximum_redemption_percent', 'monthly_budget',
      'maximum_reward_per_sale', 'issuance_enabled', 'redemption_enabled',
      'excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids'
    )
  ) then
    raise exception 'LOYALTY_POLICY_FIELD_NOT_ALLOWED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(v_input->'margin_tiers') <> 'array'
     or jsonb_array_length(v_input->'margin_tiers') <> 3
     or jsonb_typeof(v_input->'issuance_enabled') <> 'boolean'
     or jsonb_typeof(v_input->'redemption_enabled') <> 'boolean' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;
  if not coalesce((v_input->>'expiry_days') ~ '^([1-9][0-9]{0,3})$', false)
     or not coalesce((v_input->>'monthly_budget') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_reward_per_sale') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'minimum_available_balance') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_redemption_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
     or not coalesce((v_input->>'reference_reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
    raise exception 'LOYALTY_POLICY_NUMBER_INVALID' using errcode = 'P0001';
  end if;
  v_expiry_days := (v_input->>'expiry_days')::integer;
  v_monthly_budget := (v_input->>'monthly_budget')::numeric;
  v_maximum_reward := (v_input->>'maximum_reward_per_sale')::numeric;
  v_minimum_available_balance := (v_input->>'minimum_available_balance')::numeric;
  v_maximum_redemption := (v_input->>'maximum_redemption_percent')::numeric;
  v_reference_rate := (v_input->>'reference_reward_rate_percent')::numeric;
  if v_expiry_days > 3650 or v_monthly_budget > 999999999999
     or v_maximum_reward > 999999999999 or v_minimum_available_balance > 999999999999
     or v_maximum_redemption > 100 or v_reference_rate > 100 then
    raise exception 'LOYALTY_POLICY_VALUE_OUT_OF_RANGE' using errcode = 'P0001';
  end if;
  for v_idx in 0..2 loop
    v_tier := v_input->'margin_tiers'->v_idx;
    if jsonb_typeof(v_tier) <> 'object'
       or not coalesce((v_tier->>'minimum_margin_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
       or not coalesce((v_tier->>'reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_margin := (v_tier->>'minimum_margin_percent')::numeric;
    v_rate := (v_tier->>'reward_rate_percent')::numeric;
    if v_margin <= v_last_margin or v_margin > 100 or v_rate > 100 then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_last_margin := v_margin;
  end loop;
  foreach v_idx in array array[1, 2, 3] loop
    if jsonb_typeof(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) <> 'array'
       or jsonb_array_length(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) > 500 then
      raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
    end if;
  end loop;
  if exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_product_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_category_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_laboratory_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) then
    raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
  end if;

  insert into private.pos_loyalty_programs (license_id, program_key, adapter_key, unit_code, status)
  values (v_license_id, 'pharmacy.wallet', 'pharmacy.margin_v1', 'MXN', 'draft')
  on conflict (license_id, program_key) do nothing;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for update;
  if v_program.status = 'closed' then
    raise exception 'LOYALTY_PROGRAM_CLOSED' using errcode = 'P0001';
  end if;
  if v_program.current_policy_version <> coalesce(p_expected_version, 0) then
    raise exception 'LOYALTY_POLICY_VERSION_CONFLICT' using errcode = 'P0001';
  end if;
  select p.policy into v_previous_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = v_license_id and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  v_previous_policy := coalesce(v_previous_policy, private.pos_loyalty_default_pharmacy_policy_v1());
  perform private.pos_loyalty_validate_exclusion_additions_v1(v_license_id, v_previous_policy, v_input);

  v_policy := jsonb_build_object(
    'reference_reward_rate_percent', v_reference_rate,
    'margin_tiers', v_input->'margin_tiers',
    'expiry_days', v_expiry_days,
    'minimum_available_balance', v_minimum_available_balance,
    'maximum_redemption_percent', v_maximum_redemption,
    'monthly_budget', v_monthly_budget,
    'maximum_reward_per_sale', v_maximum_reward,
    'issuance_enabled', (v_input->>'issuance_enabled')::boolean,
    'redemption_enabled', (v_input->>'redemption_enabled')::boolean,
    'excluded_product_ids', v_input->'excluded_product_ids',
    'excluded_category_ids', v_input->'excluded_category_ids',
    'excluded_laboratory_ids', v_input->'excluded_laboratory_ids'
  );
  v_version := v_program.current_policy_version + 1;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_device_id := nullif(v_context->>'device_id', '')::uuid;
  insert into private.pos_loyalty_program_policies (
    license_id, program_id, version, policy, created_by_actor_key, created_by_device_id
  ) values (
    v_license_id, v_program.id, v_version, v_policy, v_actor_key, v_device_id
  );
  update private.pos_loyalty_programs
  set current_policy_version = v_version, updated_at = clock_timestamp()
  where license_id = v_license_id and id = v_program.id;
  return jsonb_build_object(
    'success', true, 'program_status', v_program.status, 'policy_version', v_version,
    'program_id', v_program.id, 'unit_code', v_program.unit_code, 'policy', v_policy
  );
end;
$function$;
alter function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) owner to postgres;
revoke all on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)
  to anon, authenticated;

notify pgrst, 'reload schema';
commit;
