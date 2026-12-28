-- Two-session, deterministic row-lock regression. Run on a disposable clone
-- with psql variable scenario=A or scenario=B.
\set ON_ERROR_STOP on
create extension if not exists dblink with schema extensions;
select set_config('loy.closed_guard.scenario', :'scenario', false);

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

do $concurrency_seed$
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
  v_result jsonb;
begin
  v_result := public.pos_loyalty_save_program_policy_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 0, v_policy
  );
  if v_result->>'success' is distinct from 'true' or v_result->>'policy_version' is distinct from '1' then
    raise exception 'LOY_CLOSED_GUARD_CONCURRENCY_SEED_POLICY_FAILED: %', v_result;
  end if;
  v_result := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'activate', 'draft', 1,
    'loy-closed-guard-concurrency-activate-v1', 'ACTIVATE PHARMACY WALLET'
  );
  if v_result->>'success' is distinct from 'true' or v_result->>'program_status' is distinct from 'active' then
    raise exception 'LOY_CLOSED_GUARD_CONCURRENCY_SEED_ACTIVATE_FAILED: %', v_result;
  end if;
  v_result := public.pos_loyalty_transition_program_v1(
    'lab-license-b', 'loy-closed-guard-device-b', 'loy-closed-guard-device-token-b',
    'loy-closed-guard-admin-session', 'suspend', 'active', 1,
    'loy-closed-guard-concurrency-suspend-v1', null
  );
  if v_result->>'success' is distinct from 'true' or v_result->>'program_status' is distinct from 'suspended' then
    raise exception 'LOY_CLOSED_GUARD_CONCURRENCY_SEED_SUSPEND_FAILED: %', v_result;
  end if;
end;
$concurrency_seed$;

do $concurrent_policy_close$
declare
  v_conn text := format('host=127.0.0.1 port=%s dbname=%s user=%s',
    current_setting('port'), current_database(), current_user);
  v_writer jsonb;
  v_waiter jsonb;
  v_writer_pid integer;
  v_waiter_pid integer;
  v_policy jsonb;
  v_result_text text;
  v_error text;
  v_state text;
  v_version integer;
  v_rows integer;
  v_waiting boolean := false;
  v_turn integer;
begin
  if current_setting('loy.closed_guard.scenario') not in ('A', 'B') then
    raise exception 'LOY_CLOSED_GUARD_SCENARIO_INVALID';
  end if;
  select p.policy into v_policy
  from private.pos_loyalty_program_policies p
  join private.pos_loyalty_programs g on g.license_id=p.license_id and g.id=p.program_id
  where p.license_id='00000000-0000-0000-0000-000000000002'
    and g.program_key='pharmacy.wallet' and p.version=1;
  if v_policy is null then raise exception 'LOY_CLOSED_GUARD_CONCURRENCY_POLICY_MISSING'; end if;

  perform extensions.dblink_connect('writer', v_conn);
  perform extensions.dblink_connect('waiter', v_conn);
  select pid into v_writer_pid
  from extensions.dblink('writer', 'select pg_backend_pid()') as remote(pid integer);
  select pid into v_waiter_pid
  from extensions.dblink('waiter', 'select pg_backend_pid()') as remote(pid integer);

  if current_setting('loy.closed_guard.scenario') = 'A' then
    -- Session A closes while its transaction keeps the program row lock.
    perform extensions.dblink_exec('writer', 'begin');
    select response::jsonb into v_writer
    from extensions.dblink('writer', $$select public.pos_loyalty_transition_program_v1(
      'lab-license-b','loy-closed-guard-device-b','loy-closed-guard-device-token-b',
      'loy-closed-guard-admin-session','close','suspended',1,
      'loy-closed-guard-concurrent-close-first','CLOSE PHARMACY WALLET')::text$$) as remote(response text);
    if v_writer->>'success' is distinct from 'true' or v_writer->>'program_status' is distinct from 'closed' then
      raise exception 'LOY_CLOSED_GUARD_CONCURRENT_CLOSE_FAILED: %', v_writer;
    end if;
    if extensions.dblink_send_query('waiter', format($query$
      select public.pos_loyalty_save_program_policy_v1(
        'lab-license-b','loy-closed-guard-device-b','loy-closed-guard-device-token-b',
        'loy-closed-guard-admin-session',1,%L::jsonb)::text$query$, v_policy::text)) <> 1 then
      raise exception 'LOY_CLOSED_GUARD_SAVE_QUERY_NOT_STARTED';
    end if;
    for v_turn in 1..10000 loop
      select exists (
        select 1 from pg_catalog.pg_stat_activity a
        where a.pid=v_waiter_pid and a.state='active' and a.wait_event_type='Lock'
          and a.query ilike '%pos_loyalty_save_program_policy_v1%'
      ) into v_waiting;
      exit when v_waiting;
      perform pg_catalog.pg_sleep(0.001);
    end loop;
    if not v_waiting then raise exception 'LOY_CLOSED_GUARD_SAVE_DID_NOT_WAIT_FOR_CLOSE_LOCK'; end if;
    perform extensions.dblink_exec('writer', 'commit');
    select result into v_result_text
    from extensions.dblink_get_result('waiter', false) as remote(result text);
    v_error := extensions.dblink_error_message('waiter');
    if v_result_text is not null or position('LOYALTY_PROGRAM_CLOSED' in v_error)=0 then
      raise exception 'LOY_CLOSED_GUARD_CLOSE_FIRST_WRONG_SAVE_RESULT: result %, error %',
        v_result_text, v_error;
    end if;
    select status, current_policy_version into v_state, v_version
    from private.pos_loyalty_programs
    where license_id='00000000-0000-0000-0000-000000000002' and program_key='pharmacy.wallet';
    select count(*) into v_rows from private.pos_loyalty_program_policies
    where license_id='00000000-0000-0000-0000-000000000002';
    if v_state is distinct from 'closed' or v_version <> 1 or v_rows <> 1 then
      raise exception 'LOY_CLOSED_GUARD_CLOSE_FIRST_NOT_ATOMIC: status %, version %, rows %',
        v_state, v_version, v_rows;
    end if;
    raise notice 'LOY_CLOSED_GUARD_CONCURRENCY_A_PASS';
  else
    -- Session A saves v2 but holds the row lock until Session B tests stale OCC.
    perform extensions.dblink_exec('writer', 'begin');
    select response::jsonb into v_writer
    from extensions.dblink('writer', format($query$
      select public.pos_loyalty_save_program_policy_v1(
        'lab-license-b','loy-closed-guard-device-b','loy-closed-guard-device-token-b',
        'loy-closed-guard-admin-session',1,%L::jsonb)::text$query$, v_policy::text)) as remote(response text);
    if v_writer->>'success' is distinct from 'true' or v_writer->>'policy_version' is distinct from '2' then
      raise exception 'LOY_CLOSED_GUARD_CONCURRENT_SAVE_FAILED: %', v_writer;
    end if;
    if extensions.dblink_send_query('waiter', $$
      select public.pos_loyalty_transition_program_v1(
        'lab-license-b','loy-closed-guard-device-b','loy-closed-guard-device-token-b',
        'loy-closed-guard-admin-session','close','suspended',1,
        'loy-closed-guard-stale-close-v1','CLOSE PHARMACY WALLET')::text$$) <> 1 then
      raise exception 'LOY_CLOSED_GUARD_CLOSE_QUERY_NOT_STARTED';
    end if;
    for v_turn in 1..10000 loop
      select exists (
        select 1 from pg_catalog.pg_stat_activity a
        where a.pid=v_waiter_pid and a.state='active' and a.wait_event_type='Lock'
          and a.query ilike '%pos_loyalty_transition_program_v1%'
      ) into v_waiting;
      exit when v_waiting;
      perform pg_catalog.pg_sleep(0.001);
    end loop;
    if not v_waiting then raise exception 'LOY_CLOSED_GUARD_CLOSE_DID_NOT_WAIT_FOR_SAVE_LOCK'; end if;
    perform extensions.dblink_exec('writer', 'commit');
    select result::jsonb into v_waiter
    from extensions.dblink_get_result('waiter', false) as remote(result text);
    if v_waiter->>'success' is distinct from 'false'
       or v_waiter->>'code' is distinct from 'LOYALTY_POLICY_VERSION_CONFLICT' then
      raise exception 'LOY_CLOSED_GUARD_STALE_CLOSE_NOT_REJECTED: %', v_waiter;
    end if;
    -- dblink requires a final empty get_result call before the connection can
    -- issue another query after an asynchronous result has been consumed.
    perform result from extensions.dblink_get_result('waiter', false) as remote(result text);
    select response::jsonb into v_waiter
    from extensions.dblink('waiter', $$select public.pos_loyalty_transition_program_v1(
      'lab-license-b','loy-closed-guard-device-b','loy-closed-guard-device-token-b',
      'loy-closed-guard-admin-session','close','suspended',2,
      'loy-closed-guard-current-close-v2','CLOSE PHARMACY WALLET')::text$$) as remote(response text);
    if v_waiter->>'success' is distinct from 'true'
       or v_waiter->>'program_status' is distinct from 'closed'
       or v_waiter->>'policy_version' is distinct from '2' then
      raise exception 'LOY_CLOSED_GUARD_CURRENT_CLOSE_RETRY_FAILED: %', v_waiter;
    end if;
    select status, current_policy_version into v_state, v_version
    from private.pos_loyalty_programs
    where license_id='00000000-0000-0000-0000-000000000002' and program_key='pharmacy.wallet';
    select count(*) into v_rows from private.pos_loyalty_program_policies
    where license_id='00000000-0000-0000-0000-000000000002';
    if v_state is distinct from 'closed' or v_version <> 2 or v_rows <> 2 then
      raise exception 'LOY_CLOSED_GUARD_SAVE_FIRST_FINAL_STATE_INVALID: status %, version %, rows %',
        v_state, v_version, v_rows;
    end if;
    raise notice 'LOY_CLOSED_GUARD_CONCURRENCY_B_PASS';
  end if;

  perform extensions.dblink_disconnect('waiter');
  perform extensions.dblink_disconnect('writer');
end;
$concurrent_policy_close$;
select 'LOY_CLOSED_GUARD_CONCURRENCY_' || current_setting('loy.closed_guard.scenario') || '_PASS';
