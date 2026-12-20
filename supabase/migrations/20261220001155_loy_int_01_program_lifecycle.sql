-- LOY-INT-01
-- Add an audited, tenant-scoped program lifecycle without activating a wallet.
-- No program, policy, budget, account, ledger entry, or sale is inserted here.

begin;

create table if not exists private.pos_loyalty_program_lifecycle_events (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null references public.licenses(id) on delete cascade,
  program_id uuid,
  idempotency_key text not null
    check (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  request_hash text not null
    check (request_hash ~ '^sha256:[0-9a-f]{64}$'),
  transition text not null
    check (transition in ('activate', 'resume', 'suspend', 'close')),
  expected_status text not null
    check (expected_status in ('draft', 'active', 'suspended', 'closed')),
  from_status text
    check (from_status is null or from_status in ('draft', 'active', 'suspended', 'closed')),
  to_status text
    check (to_status is null or to_status in ('draft', 'active', 'suspended', 'closed')),
  expected_policy_version integer not null check (expected_policy_version >= 0),
  policy_version integer check (policy_version is null or policy_version >= 0),
  actor_key text not null check (nullif(btrim(actor_key), '') is not null),
  device_id uuid not null,
  outcome text not null check (outcome in ('applied', 'rejected')),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  created_at timestamptz not null default clock_timestamp(),
  unique (license_id, idempotency_key),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict,
  check ((outcome = 'applied' and from_status is not null and to_status is not null)
    or (outcome = 'rejected' and to_status is null))
);

create index if not exists idx_pos_loyalty_lifecycle_program_created
  on private.pos_loyalty_program_lifecycle_events (license_id, program_id, created_at desc);

alter table private.pos_loyalty_program_lifecycle_events enable row level security;
revoke all on private.pos_loyalty_program_lifecycle_events
  from public, anon, authenticated, service_role;
alter table private.pos_loyalty_program_lifecycle_events owner to postgres;

comment on table private.pos_loyalty_program_lifecycle_events is
  'Append-only, tenant-scoped audit and idempotency record for authorized loyalty program lifecycle requests.';

-- Require an explicit operator choice before either rewards or redemption can
-- be enabled. Existing versioned policies are not rewritten.
create or replace function private.pos_loyalty_default_pharmacy_policy_v1()
returns jsonb
language sql
immutable
set search_path = ''
as $function$
  select jsonb_build_object(
    'reference_reward_rate_percent', 2,
    'margin_tiers', jsonb_build_array(
      jsonb_build_object('minimum_margin_percent', 15, 'reward_rate_percent', 1),
      jsonb_build_object('minimum_margin_percent', 25, 'reward_rate_percent', 2),
      jsonb_build_object('minimum_margin_percent', 40, 'reward_rate_percent', 3)
    ),
    'expiry_days', 180,
    'minimum_available_balance', 10,
    'maximum_redemption_percent', 20,
    'monthly_budget', 0,
    'maximum_reward_per_sale', 500,
    'issuance_enabled', false,
    'redemption_enabled', false,
    'excluded_product_ids', '[]'::jsonb,
    'excluded_category_ids', '[]'::jsonb,
    'excluded_laboratory_ids', '[]'::jsonb
  );
$function$;

create or replace function public.pos_loyalty_transition_program_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_transition text default null,
  p_expected_status text default null,
  p_expected_policy_version integer default null,
  p_idempotency_key text default null,
  p_confirmation text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_actor_key text;
  v_device_id uuid;
  v_request jsonb;
  v_request_hash text;
  v_existing private.pos_loyalty_program_lifecycle_events;
  v_program private.pos_loyalty_programs;
  v_policy jsonb;
  v_program_id uuid;
  v_from_status text;
  v_next_status text;
  v_policy_version integer;
  v_error_code text;
  v_result jsonb;
  v_issuance_enabled boolean;
  v_redemption_enabled boolean;
  v_monthly_budget numeric;
  v_monthly_budget_used numeric := 0;
  v_maximum_reward numeric;
  v_maximum_redemption numeric;
  v_expiry_days integer;
  v_has_reward_rate boolean := false;
begin
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token
  );
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_device_id := nullif(v_context->>'device_id', '')::uuid;
  if nullif(btrim(v_actor_key), '') is null or v_device_id is null then
    raise exception 'LOYALTY_ADMIN_ACTOR_REQUIRED' using errcode = 'P0001';
  end if;

  if p_transition is null
     or p_transition not in ('activate', 'resume', 'suspend', 'close')
     or p_expected_status is null
     or p_expected_status not in ('draft', 'active', 'suspended', 'closed')
     or p_expected_policy_version is null
     or p_expected_policy_version < 0
     or p_idempotency_key is null
     or p_idempotency_key !~ '^[A-Za-z0-9._:-]{1,128}$' then
    return jsonb_build_object('success', false, 'code', 'LOYALTY_LIFECYCLE_REQUEST_INVALID');
  end if;

  v_request := jsonb_build_object(
    'transition', p_transition,
    'expected_status', p_expected_status,
    'expected_policy_version', p_expected_policy_version,
    'confirmation', p_confirmation
  );
  v_request_hash := 'sha256:' || pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(v_request::text, 'UTF8'), 'sha256'), 'hex'
  );

  -- Serialize retries by tenant and idempotency key before checking the journal.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_license_id::text || ':' || p_idempotency_key, 0)
  );
  select * into v_existing
  from private.pos_loyalty_program_lifecycle_events e
  where e.license_id = v_license_id and e.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.request_hash is distinct from v_request_hash
       or v_existing.actor_key is distinct from v_actor_key
       or v_existing.device_id is distinct from v_device_id then
      return jsonb_build_object('success', false, 'code', 'LOYALTY_LIFECYCLE_IDEMPOTENCY_CONFLICT');
    end if;
    return v_existing.result || jsonb_build_object('idempotent_replay', true);
  end if;

  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    v_error_code := 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED';
  else
    select * into v_program
    from private.pos_loyalty_programs p
    where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
    for update;
    if not found then
      v_error_code := 'LOYALTY_PROGRAM_NOT_FOUND';
    else
      v_program_id := v_program.id;
      v_from_status := v_program.status;
      v_policy_version := v_program.current_policy_version;

      if p_expected_status is distinct from v_from_status then
        v_error_code := 'LOYALTY_PROGRAM_STATUS_CONFLICT';
      elsif p_expected_policy_version is distinct from v_policy_version then
        v_error_code := 'LOYALTY_POLICY_VERSION_CONFLICT';
      elsif v_policy_version <= 0 then
        v_error_code := 'LOYALTY_POLICY_NOT_PERSISTED';
      else
        select p.policy into v_policy
        from private.pos_loyalty_program_policies p
        where p.license_id = v_license_id
          and p.program_id = v_program.id
          and p.version = v_policy_version;
        if not found or v_policy is null then
          v_error_code := 'LOYALTY_POLICY_UNAVAILABLE';
        end if;
      end if;

      if v_error_code is null then
        if p_transition = 'activate' and v_from_status = 'draft' then
          v_next_status := 'active';
        elsif p_transition = 'resume' and v_from_status = 'suspended' then
          v_next_status := 'active';
        elsif p_transition = 'suspend' and v_from_status = 'active' then
          v_next_status := 'suspended';
        elsif p_transition = 'close' and v_from_status in ('draft', 'suspended') then
          v_next_status := 'closed';
        else
          v_error_code := 'LOYALTY_LIFECYCLE_TRANSITION_INVALID';
        end if;
      end if;

      if v_error_code is null and p_transition in ('activate', 'resume')
         and p_confirmation is distinct from 'ACTIVATE PHARMACY WALLET' then
        v_error_code := 'LOYALTY_ACTIVATION_CONFIRMATION_REQUIRED';
      end if;
      if v_error_code is null and p_transition = 'close'
         and p_confirmation is distinct from 'CLOSE PHARMACY WALLET' then
        v_error_code := 'LOYALTY_CLOSURE_CONFIRMATION_REQUIRED';
      end if;

      -- A terminal state must not strand customer balances or a pending
      -- deficit recovery. Let expiry/restitution and customer redemption
      -- finish before closing the program.
      if v_error_code is null and p_transition = 'close' then
        -- Cancellation can restore rights without locking the program row;
        -- lock every account in a stable order before checking close safety.
        perform 1 from private.pos_loyalty_accounts a
        where a.license_id = v_license_id and a.program_id = v_program.id
        order by a.id for update;
        if exists (
          select 1 from private.pos_loyalty_accounts a
          where a.license_id = v_license_id
            and a.program_id = v_program.id
            and (a.spendable_balance > 0 or a.deficit_balance > 0)
        ) then
          v_error_code := 'LOYALTY_CUSTOMER_BALANCES_OUTSTANDING';
        end if;
      end if;

      if v_error_code is null and p_transition in ('activate', 'resume') then
        if jsonb_typeof(v_policy->'issuance_enabled') is distinct from 'boolean'
           or jsonb_typeof(v_policy->'redemption_enabled') is distinct from 'boolean' then
          v_error_code := 'LOYALTY_POLICY_INVALID';
        else
          v_issuance_enabled := (v_policy->>'issuance_enabled')::boolean;
          v_redemption_enabled := (v_policy->>'redemption_enabled')::boolean;
          if not v_issuance_enabled and not v_redemption_enabled then
            v_error_code := 'LOYALTY_POLICY_FEATURES_DISABLED';
          elsif v_issuance_enabled then
            if jsonb_typeof(v_policy->'monthly_budget') is distinct from 'number'
               or jsonb_typeof(v_policy->'maximum_reward_per_sale') is distinct from 'number'
               or jsonb_typeof(v_policy->'expiry_days') is distinct from 'number'
               or (v_policy->>'expiry_days') !~ '^[1-9][0-9]{0,3}$'
               or jsonb_typeof(v_policy->'margin_tiers') is distinct from 'array' then
              v_error_code := 'LOYALTY_POLICY_INVALID';
            elsif jsonb_array_length(v_policy->'margin_tiers') <> 3 then
              v_error_code := 'LOYALTY_POLICY_INVALID';
            else
              v_monthly_budget := (v_policy->>'monthly_budget')::numeric;
              v_maximum_reward := (v_policy->>'maximum_reward_per_sale')::numeric;
              v_expiry_days := (v_policy->>'expiry_days')::integer;
              select exists (
                select 1 from jsonb_array_elements(v_policy->'margin_tiers') as tier(value)
                where jsonb_typeof(value->'reward_rate_percent') = 'number'
                  and case when jsonb_typeof(value->'reward_rate_percent') = 'number'
                    then (value->>'reward_rate_percent')::numeric > 0 else false end
              ) into v_has_reward_rate;

              if v_monthly_budget <= 0 or v_maximum_reward <= 0
                 or v_expiry_days < 1 or v_expiry_days > 3650 or not v_has_reward_rate then
                v_error_code := 'LOYALTY_POLICY_COMMERCIAL_LIMITS_INVALID';
              else
                select b.used_amount into v_monthly_budget_used
                from private.pos_loyalty_period_budgets b
                where b.license_id = v_license_id
                  and b.program_id = v_program.id
                  and b.period_start = date_trunc('month', clock_timestamp())::date;
                if not found then v_monthly_budget_used := 0; end if;
                if v_monthly_budget_used > v_monthly_budget then
                  v_error_code := 'LOYALTY_MONTHLY_BUDGET_BELOW_USAGE';
                end if;
              end if;
            end if;
          end if;

          if v_error_code is null and v_redemption_enabled then
            if jsonb_typeof(v_policy->'maximum_redemption_percent') is distinct from 'number' then
              v_error_code := 'LOYALTY_POLICY_INVALID';
            else
              v_maximum_redemption := (v_policy->>'maximum_redemption_percent')::numeric;
              if v_maximum_redemption <= 0 or v_maximum_redemption > 100 then
                v_error_code := 'LOYALTY_POLICY_COMMERCIAL_LIMITS_INVALID';
              end if;
            end if;
          end if;
        end if;
      end if;

      if v_error_code is null then
        update private.pos_loyalty_programs p
        set status = v_next_status, updated_at = clock_timestamp()
        where p.license_id = v_license_id
          and p.id = v_program.id
          and p.status = v_from_status
          and p.current_policy_version = p_expected_policy_version;
        if not found then v_error_code := 'LOYALTY_PROGRAM_STATUS_CONFLICT'; end if;
      end if;
    end if;
  end if;

  if v_error_code is null then
    v_result := jsonb_build_object(
      'success', true, 'transition', p_transition,
      'program_status', v_next_status, 'policy_version', v_policy_version,
      'program_id', v_program_id, 'idempotent_replay', false
    );
  else
    v_result := jsonb_build_object(
      'success', false, 'code', v_error_code,
      'program_status', v_from_status, 'policy_version', v_policy_version,
      'program_id', v_program_id, 'idempotent_replay', false
    );
  end if;

  insert into private.pos_loyalty_program_lifecycle_events (
    license_id, program_id, idempotency_key, request_hash, transition,
    expected_status, from_status, to_status, expected_policy_version,
    policy_version, actor_key, device_id, outcome, result
  ) values (
    v_license_id, v_program_id, p_idempotency_key, v_request_hash, p_transition,
    p_expected_status, v_from_status,
    case when v_error_code is null then v_next_status else null end,
    p_expected_policy_version, v_policy_version, v_actor_key, v_device_id,
    case when v_error_code is null then 'applied' else 'rejected' end,
    v_result
  );

  return v_result;
end;
$function$;

alter function private.pos_loyalty_default_pharmacy_policy_v1() owner to postgres;
revoke all on function private.pos_loyalty_default_pharmacy_policy_v1()
  from public, anon, authenticated, service_role;

alter function public.pos_loyalty_transition_program_v1(
  text, text, text, text, text, text, integer, text, text
) owner to postgres;
revoke all on function public.pos_loyalty_transition_program_v1(
  text, text, text, text, text, text, integer, text, text
) from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_transition_program_v1(
  text, text, text, text, text, text, integer, text, text
) to anon, authenticated;

comment on function public.pos_loyalty_transition_program_v1(
  text, text, text, text, text, text, integer, text, text
) is
  'Apply an explicitly authorized, expected-state Pharmacy Pro wallet lifecycle transition; activation and closure require a persisted policy, eligible license, commercial guards where applicable, an idempotency key, and explicit confirmation.';

notify pgrst, 'reload schema';

commit;
