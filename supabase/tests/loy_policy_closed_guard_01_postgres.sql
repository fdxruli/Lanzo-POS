-- LOY-POLICY-CLOSED-GUARD-01. Disposable PostgreSQL fixture only.
-- Each transaction rolls back the synthetic tenant and its policy writes.

begin;

insert into public.license_devices (
  id, license_id, device_fingerprint, security_token, is_active, device_mode, device_role
) values (
  '00000000-0000-4000-8000-0000000002b1', '00000000-0000-0000-0000-000000000002',
  'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b', true, 'admin_only', 'admin'
);
insert into public.license_admin_users (
  id, license_id, username, display_name, password_hash, is_owner, is_active
) values (
  '00000000-0000-4000-8000-0000000002b2', '00000000-0000-0000-0000-000000000002',
  'loy-closed-guard-admin', 'LOY Closed Guard Synthetic Admin',
  extensions.crypt('loy-closed-guard-lab-only', extensions.gen_salt('bf')), true, true
);
insert into public.license_admin_sessions (
  id, license_id, admin_user_id, device_id, session_token_hash, expires_at
) values (
  '00000000-0000-4000-8000-0000000002b3', '00000000-0000-0000-0000-000000000002',
  '00000000-0000-4000-8000-0000000002b2', '00000000-0000-4000-8000-0000000002b1',
  extensions.crypt('loy-closed-guard-admin-session', extensions.gen_salt('bf')), now() + interval '1 day'
);

do $closed_policy_guard$
declare
  v_policy jsonb := '{
    "issuance_enabled": true,
    "redemption_enabled": false,
    "monthly_budget": 100,
    "maximum_reward_per_sale": 50,
    "expiry_days": 30,
    "reference_reward_rate_percent": 1,
    "margin_tiers": [
      {"minimum_margin_percent": 10, "reward_rate_percent": 1},
      {"minimum_margin_percent": 20, "reward_rate_percent": 2},
      {"minimum_margin_percent": 30, "reward_rate_percent": 3}
    ]
  }'::jsonb;
  v_saved jsonb;
  v_transition jsonb;
  v_program_id uuid;
  v_version integer;
  v_rows integer;
  v_stored_policy jsonb;
  v_message text;
  v_state text;
begin
  v_saved := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 0, v_policy
  );
  if v_saved->>'success' is distinct from 'true'
     or v_saved->>'program_status' is distinct from 'draft'
     or v_saved->>'policy_version' is distinct from '1' then
    raise exception 'LOY_CLOSED_GUARD_INITIAL_V1_FAILED: %', v_saved;
  end if;
  v_policy := v_saved->'policy';

  v_transition := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'activate', 'draft', 1,
    'loy-closed-guard-activate-v1', 'ACTIVATE PHARMACY WALLET'
  );
  if v_transition->>'success' is distinct from 'true'
     or v_transition->>'program_status' is distinct from 'active'
     or v_transition->>'policy_version' is distinct from '1' then
    raise exception 'LOY_CLOSED_GUARD_ACTIVATE_V1_FAILED: %', v_transition;
  end if;

  v_transition := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'suspend', 'active', 1,
    'loy-closed-guard-suspend-v1', null
  );
  if v_transition->>'success' is distinct from 'true'
     or v_transition->>'program_status' is distinct from 'suspended' then
    raise exception 'LOY_CLOSED_GUARD_SUSPEND_V1_FAILED: %', v_transition;
  end if;

  v_transition := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'close', 'suspended', 1,
    'loy-closed-guard-close-v1', 'CLOSE PHARMACY WALLET'
  );
  if v_transition->>'success' is distinct from 'true'
     or v_transition->>'program_status' is distinct from 'closed'
     or v_transition->>'policy_version' is distinct from '1' then
    raise exception 'LOY_CLOSED_GUARD_CLOSE_V1_FAILED: %', v_transition;
  end if;

  select p.id, p.current_policy_version, p.status
    into v_program_id, v_version, v_state
  from private.pos_loyalty_programs p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_key = 'pharmacy.wallet';
  select p.policy into v_stored_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_id = v_program_id and p.version = 1;
  select count(*) into v_rows
  from private.pos_loyalty_program_policies p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_id = v_program_id;
  if v_state is distinct from 'closed' or v_version <> 1
     or v_rows <> 1 or v_stored_policy is distinct from v_policy then
    raise exception 'LOY_CLOSED_GUARD_PRE_SAVE_SNAPSHOT_FAILED: status %, version %, rows %',
      v_state, v_version, v_rows;
  end if;

  begin
    perform public.pos_loyalty_save_program_policy_v1(
      'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
      'loy-closed-guard-admin-session', 1,
      jsonb_set(v_policy, '{monthly_budget}', '101'::jsonb)
    );
    raise exception 'LOY_CLOSED_GUARD_CLOSED_SAVE_UNEXPECTEDLY_SUCCEEDED';
  exception when sqlstate 'P0001' then
    get stacked diagnostics v_message = message_text;
    if v_message <> 'LOYALTY_PROGRAM_CLOSED' then raise; end if;
  end;

  select p.current_policy_version, p.status
    into v_version, v_state
  from private.pos_loyalty_programs p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_key = 'pharmacy.wallet';
  select count(*) into v_rows
  from private.pos_loyalty_program_policies p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_id = v_program_id;
  select p.policy into v_stored_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = '00000000-0000-0000-0000-000000000002'
    and p.program_id = v_program_id and p.version = 1;
  if v_state is distinct from 'closed' or v_version <> 1
     or v_rows <> 1 or v_stored_policy is distinct from v_policy then
    raise exception 'LOY_CLOSED_GUARD_REJECTED_WRITE_NOT_ATOMIC: status %, version %, rows %',
      v_state, v_version, v_rows;
  end if;
end;
$closed_policy_guard$;
select 'LOY_CLOSED_GUARD_SEQUENTIAL_TERMINAL_PASS';

rollback;

begin;

insert into public.license_devices (
  id, license_id, device_fingerprint, security_token, is_active, device_mode, device_role
) values (
  '00000000-0000-4000-8000-0000000002b1', '00000000-0000-0000-0000-000000000002',
  'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b', true, 'admin_only', 'admin'
);
insert into public.license_admin_users (
  id, license_id, username, display_name, password_hash, is_owner, is_active
) values (
  '00000000-0000-4000-8000-0000000002b2', '00000000-0000-0000-0000-000000000002',
  'loy-closed-guard-admin', 'LOY Closed Guard Synthetic Admin',
  extensions.crypt('loy-closed-guard-lab-only', extensions.gen_salt('bf')), true, true
);
insert into public.license_admin_sessions (
  id, license_id, admin_user_id, device_id, session_token_hash, expires_at
) values (
  '00000000-0000-4000-8000-0000000002b3', '00000000-0000-0000-0000-000000000002',
  '00000000-0000-4000-8000-0000000002b2', '00000000-0000-4000-8000-0000000002b1',
  extensions.crypt('loy-closed-guard-admin-session', extensions.gen_salt('bf')), now() + interval '1 day'
);

do $nonterminal_policy_saves$
declare
  v_policy jsonb := '{
    "issuance_enabled": true,
    "redemption_enabled": false,
    "monthly_budget": 100,
    "maximum_reward_per_sale": 50,
    "expiry_days": 30,
    "reference_reward_rate_percent": 1,
    "margin_tiers": [
      {"minimum_margin_percent": 10, "reward_rate_percent": 1},
      {"minimum_margin_percent": 20, "reward_rate_percent": 2},
      {"minimum_margin_percent": 30, "reward_rate_percent": 3}
    ]
  }'::jsonb;
  v_saved jsonb;
  v_transition jsonb;
begin
  v_saved := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 0, v_policy
  );
  if v_saved->>'program_status' is distinct from 'draft' or v_saved->>'policy_version' is distinct from '1' then
    raise exception 'LOY_CLOSED_GUARD_DRAFT_V1_FAILED: %', v_saved;
  end if;
  v_policy := jsonb_set(v_saved->'policy', '{monthly_budget}', '101'::jsonb);
  v_saved := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 1, v_policy
  );
  if v_saved->>'program_status' is distinct from 'draft' or v_saved->>'policy_version' is distinct from '2' then
    raise exception 'LOY_CLOSED_GUARD_DRAFT_SAVE_FAILED: %', v_saved;
  end if;

  v_transition := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'activate', 'draft', 2,
    'loy-closed-guard-nonterminal-activate-v2', 'ACTIVATE PHARMACY WALLET'
  );
  if v_transition->>'program_status' is distinct from 'active' then
    raise exception 'LOY_CLOSED_GUARD_ACTIVE_SETUP_FAILED: %', v_transition;
  end if;
  v_policy := jsonb_set(v_saved->'policy', '{monthly_budget}', '102'::jsonb);
  v_saved := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 2, v_policy
  );
  if v_saved->>'program_status' is distinct from 'active' or v_saved->>'policy_version' is distinct from '3' then
    raise exception 'LOY_CLOSED_GUARD_ACTIVE_SAVE_FAILED: %', v_saved;
  end if;

  v_transition := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'suspend', 'active', 3,
    'loy-closed-guard-nonterminal-suspend-v3', null
  );
  if v_transition->>'program_status' is distinct from 'suspended' then
    raise exception 'LOY_CLOSED_GUARD_SUSPENDED_SETUP_FAILED: %', v_transition;
  end if;
  v_policy := jsonb_set(v_saved->'policy', '{monthly_budget}', '103'::jsonb);
  v_saved := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 3, v_policy
  );
  if v_saved->>'program_status' is distinct from 'suspended' or v_saved->>'policy_version' is distinct from '4' then
    raise exception 'LOY_CLOSED_GUARD_SUSPENDED_SAVE_FAILED: %', v_saved;
  end if;
end;
$nonterminal_policy_saves$;
select 'LOY_CLOSED_GUARD_NONTERMINAL_STATES_PASS';

rollback;
