-- Controlled FIN01 v1 -> v2 transition for licenses with financial history.
-- Depends on PR #715: its license-specific wallet compatibility check is the
-- final in-transaction gate after the protocol row is advanced.
begin;

do $dependency$
begin
  if to_regclass('private.pos_fin01_qa_pilots_v2') is null
     or to_regprocedure('private.pos_fin01_enter_pilot_v2(jsonb,text,text,text,text,boolean)') is null
     or to_regclass('private.pos_fin01_admissions_v2') is null
     or to_regprocedure('private.pos_loyalty_fin01_compatibility_v1(uuid)') is null then
    raise exception 'FIN01_EXISTING_CUTOVER_REQUIRES_PR_715_AND_R5';
  end if;
end;
$dependency$;

create table private.pos_fin01_existing_cutovers_v1 (
  license_id uuid primary key references public.licenses(id) on delete restrict,
  from_protocol integer not null check (from_protocol = 1),
  from_generation bigint not null,
  active_generation bigint not null,
  authorization_reference text not null unique,
  preflight_sha256 text not null check (preflight_sha256 ~ '^[0-9a-f]{64}$'),
  operational_evidence jsonb not null,
  evidence_sha256 text not null check (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('V2_ACTIVE', 'RECOVERY_ONLY')),
  cutover_at timestamptz not null default clock_timestamp(),
  stopped_at timestamptz,
  stop_reference text unique,
  stopped_generation bigint,
  check ((state = 'V2_ACTIVE' and stopped_at is null and stop_reference is null and stopped_generation is null)
      or (state = 'RECOVERY_ONLY' and stopped_at is not null and stop_reference is not null and stopped_generation is not null))
);
alter table private.pos_fin01_existing_cutovers_v1 owner to postgres;
alter table private.pos_fin01_existing_cutovers_v1 enable row level security;
revoke all on private.pos_fin01_existing_cutovers_v1 from public, anon, authenticated, service_role;

-- A transaction-local witness prevents direct protocol edits from bypassing
-- the two owner-only procedures below. It is private and cleared on success.
create table private.pos_fin01_existing_cutover_witness_v1 (
  transaction_id xid8 not null,
  license_id uuid not null references public.licenses(id) on delete cascade,
  action text not null check (action in ('CUTOVER', 'STOP')),
  primary key (transaction_id, license_id)
);
alter table private.pos_fin01_existing_cutover_witness_v1 owner to postgres;
alter table private.pos_fin01_existing_cutover_witness_v1 enable row level security;
revoke all on private.pos_fin01_existing_cutover_witness_v1 from public, anon, authenticated, service_role;

create or replace function private.pos_fin01_existing_tenant_preflight_v1(p_license_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_license public.licenses;
  v_policy private.pos_fin01_qa_pilots_v2;
  v_devices jsonb;
  v_sessions jsonb;
  v_operations jsonb;
  v_idempotency jsonb;
  v_wallet_programs jsonb;
  v_missing_functions text[] := array[]::text[];
  v_blockers text[] := array[]::text[];
  v_snapshot jsonb;
  v_compatibility text;
  v_guard_count integer;
  v_wallet_guard_ready boolean := false;
  v_rpc_security_ready boolean := false;
begin
  select l.* into v_license from public.licenses l where l.id = p_license_id;
  if not found then
    return jsonb_build_object('ready', false, 'license_id', p_license_id,
      'blockers', jsonb_build_array('LICENSE_ID_NOT_FOUND'));
  end if;
  select p.* into v_policy from private.pos_fin01_qa_pilots_v2 p where p.license_id = p_license_id;
  if not found then
    return jsonb_build_object('ready', false, 'license_id', p_license_id,
      'blockers', jsonb_build_array('FIN01_PROTOCOL_REGISTRY_MISSING'));
  end if;

  if v_policy.protocol is distinct from 1 or v_policy.activated_at is not null then
    v_blockers := array_append(v_blockers, 'SOURCE_MUST_BE_UNACTIVATED_FIN01_V1');
  end if;
  if v_license.status is distinct from 'active' then
    v_blockers := array_append(v_blockers, 'LICENSE_NOT_ACTIVE');
  end if;
  if exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = p_license_id) then
    v_blockers := array_append(v_blockers, 'EXISTING_CUTOVER_RECORD_PRESENT');
  end if;

  foreach v_compatibility in array array[
    'public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])',
    'public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)',
    'public.pos_get_financial_operation_receipt_v2(text,text,text,text,text,text,jsonb)',
    'private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)',
    'private.pos_fin01_create_credit_rate_limited_v2(text,text,text,text,jsonb,jsonb,jsonb,text,text,text)',
    'private.pos_fin01_cancel_sale_rate_limited_v2(text,text,text,text,text,text,text)',
    'private.pos_fin01_enter_pilot_v2(jsonb,text,text,text,text,boolean)',
    'private.pos_loyalty_fin01_compatibility_v1(uuid)',
    'private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text)',
    'private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)'
  ] loop
    if to_regprocedure(v_compatibility) is null then
      v_missing_functions := array_append(v_missing_functions, v_compatibility);
    end if;
  end loop;
  if cardinality(v_missing_functions) > 0 then
    v_blockers := array_append(v_blockers, 'REQUIRED_FIN01_V2_OR_WALLET_FUNCTION_MISSING');
  end if;

  select count(*) into v_guard_count
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_proc f on f.oid = t.tgfoid
   where n.nspname = 'public'
     and c.relname = any(array['pos_customers','pos_customer_ledger','pos_sales','pos_sale_items',
       'pos_sale_payments','pos_cash_sessions','pos_cash_movements','pos_financial_operations'])
     and t.tgname = 'pos_fin01_guard_qa_write_v2'
     and t.tgenabled <> 'D'
     and pg_get_userbyid(f.proowner) = 'postgres'
     and f.prosecdef
     and coalesce(f.proconfig @> array['search_path=""']::text[], false)
     and not t.tgisinternal;
  if v_guard_count <> 8 then v_blockers := array_append(v_blockers, 'R5_WRITE_GUARDS_INCOMPLETE'); end if;
  select count(*) = 3 into v_rpc_security_ready
    from pg_proc p
   where p.oid = any(array[
      to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'),
      to_regprocedure('public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)'),
      to_regprocedure('public.pos_get_financial_operation_receipt_v2(text,text,text,text,text,text,jsonb)')
    ])
     and pg_get_userbyid(p.proowner) = 'postgres'
     and p.prosecdef
     and coalesce(p.proconfig @> array['search_path=""']::text[], false)
     and has_function_privilege('anon', p.oid, 'EXECUTE')
     and has_function_privilege('authenticated', p.oid, 'EXECUTE');
  if not coalesce(v_rpc_security_ready, false) then
    v_blockers := array_append(v_blockers, 'FIN01_V2_RPC_SECURITY_NOT_READY');
  end if;
  select exists (
    select 1
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_proc f on f.oid = t.tgfoid
     where n.nspname = 'private' and c.relname = 'pos_loyalty_programs'
       and t.tgname = 'pos_loyalty_guard_active_fin01_v2_v1'
       and t.tgenabled <> 'D' and not t.tgisinternal
       and pg_get_userbyid(f.proowner) = 'postgres' and f.prosecdef
       and coalesce(f.proconfig @> array['search_path=""']::text[], false)
  ) into v_wallet_guard_ready;
  if not v_wallet_guard_ready then
    v_blockers := array_append(v_blockers, 'LOYALTY_ACTIVATION_GUARD_MISSING');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'device_id', d.id,
    'fingerprint_sha256', encode(extensions.digest(convert_to(coalesce(d.device_fingerprint, ''), 'UTF8'), 'sha256'), 'hex'),
    'is_active', d.is_active,
    'last_used_at', d.last_used_at,
    'device_mode', d.device_mode,
    'device_role', d.device_role,
    'staff_user_id', d.staff_user_id
  ) order by d.id), '[]'::jsonb)
    into v_devices from public.license_devices d where d.license_id = p_license_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'session_id', s.id, 'device_id', s.device_id, 'actor_key', s.actor_key,
    'station_id', s.cash_station_id, 'status', s.status, 'opened_at', s.opened_at
  ) order by s.id), '[]'::jsonb)
    into v_sessions
    from public.pos_cash_sessions s
   where s.license_id = p_license_id and s.status = 'open' and s.deleted_at is null;

  select jsonb_build_object(
    'count', count(*),
    'completed_v1', count(*) filter (where o.request_contract_version = 1 and o.status = 'completed'),
    'completed_v2', count(*) filter (where o.request_contract_version = 2 and o.status = 'completed'),
    'processing', count(*) filter (where o.status = 'processing'),
    'unresolved_receipts', count(*) filter (where o.status <> 'completed'
      or o.response_payload is null or o.completed_at is null),
    'missing_recovery_identity', count(*) filter (where nullif(btrim(o.idempotency_key), '') is null
      or nullif(btrim(o.request_hash), '') is null or nullif(btrim(o.verified_actor_key), '') is null
      or o.verified_device_id is null
      or not exists (select 1 from public.license_devices d where d.license_id = o.license_id and d.id = o.verified_device_id)),
    'manifest_sha256', encode(extensions.digest(convert_to(coalesce(jsonb_agg(jsonb_build_object(
      'operation_id', o.id,
      'idempotency_key_sha256', encode(extensions.digest(convert_to(coalesce(o.idempotency_key, ''), 'UTF8'), 'sha256'), 'hex'),
      'request_hash', o.request_hash,
      'request_contract_version', o.request_contract_version,
      'status', o.status,
      'actor_key', o.verified_actor_key,
      'device_id', o.verified_device_id,
      'cash_session_id', o.verified_cash_session_id,
      'cash_station_id', o.verified_cash_station_id,
      'receipt_present', o.response_payload is not null,
      'response_sha256', encode(extensions.digest(convert_to(coalesce(o.response_payload, 'null'::jsonb)::text, 'UTF8'), 'sha256'), 'hex'),
      'completed_at', o.completed_at
    ) order by o.id)::text, '[]'), 'UTF8'), 'sha256'), 'hex')
  ) into v_operations
    from public.pos_financial_operations o where o.license_id = p_license_id;

  select jsonb_build_object(
    'processing', count(*) filter (where i.status = 'processing'),
    'failed', count(*) filter (where i.status = 'failed'),
    'unresolved', count(*) filter (where i.status = 'processing' or i.response_payload is null),
    'manifest_sha256', encode(extensions.digest(convert_to(coalesce(jsonb_agg(jsonb_build_object(
      'key_sha256', encode(extensions.digest(convert_to(i.idempotency_key, 'UTF8'), 'sha256'), 'hex'),
      'operation_type', i.operation_type, 'entity_type', i.entity_type, 'entity_id', i.entity_id,
      'request_hash', i.request_hash, 'response_sha256', encode(extensions.digest(convert_to(coalesce(i.response_payload, 'null'::jsonb)::text, 'UTF8'), 'sha256'), 'hex'),
      'status', i.status
    ) order by i.idempotency_key)::text, '[]'), 'UTF8'), 'sha256'), 'hex')
  ) into v_idempotency
    from public.pos_idempotency_keys i where i.license_id = p_license_id;

  if coalesce((v_operations->>'processing')::bigint, 0) <> 0
     or coalesce((v_operations->>'unresolved_receipts')::bigint, 0) <> 0
     or coalesce((v_idempotency->>'unresolved')::bigint, 0) <> 0 then
    v_blockers := array_append(v_blockers, 'DATABASE_FINANCIAL_OPERATION_OR_RECEIPT_UNRESOLVED');
  end if;
  if coalesce((v_operations->>'missing_recovery_identity')::bigint, 0) <> 0 then
    v_blockers := array_append(v_blockers, 'HISTORICAL_RECEIPT_IDENTITY_INCOMPLETE');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'program_key', p.program_key, 'status', p.status,
    'current_policy_version', p.current_policy_version
  ) order by p.program_key), '[]'::jsonb)
    into v_wallet_programs
    from private.pos_loyalty_programs p where p.license_id = p_license_id;
  if exists (select 1 from private.pos_loyalty_programs p
    where p.license_id = p_license_id and p.status = 'active') then
    v_blockers := array_append(v_blockers, 'LOYALTY_PROGRAM_MUST_REMAIN_SUSPENDED_DURING_CUTOVER');
  end if;

  v_snapshot := jsonb_build_object(
    'license_id', p_license_id,
    'license_status', v_license.status,
    'license_type', v_license.license_type,
    'protocol', v_policy.protocol,
    'generation', v_policy.generation,
    'activated_at', v_policy.activated_at,
    'devices', v_devices,
    'open_sessions', v_sessions,
    'financial_operations', v_operations,
    'idempotency', v_idempotency,
    'wallet_programs', v_wallet_programs,
    'r5_guard_count', v_guard_count,
    'wallet_activation_guard_installed', v_wallet_guard_ready,
    'required_function_missing', to_jsonb(v_missing_functions)
  );

  return jsonb_build_object(
    'ready', cardinality(v_blockers) = 0,
    'license_id', p_license_id,
    'license', jsonb_build_object('status', v_license.status, 'type', v_license.license_type),
    'protocol', jsonb_build_object('current', v_policy.protocol, 'generation', v_policy.generation,
      'activated_at', v_policy.activated_at),
    'devices', v_devices,
    'open_cash_sessions', v_sessions,
    'financial_operations', v_operations,
    'server', jsonb_build_object(
      'v2_writer', to_regprocedure('public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)') is not null,
      'v2_receipt', to_regprocedure('public.pos_get_financial_operation_receipt_v2(text,text,text,text,text,text,jsonb)') is not null,
      'v2_discovery', to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])') is not null,
      'v2_rpc_security_ready', v_rpc_security_ready,
      'wallet_activation_guard_installed', v_wallet_guard_ready,
      'loyalty_authorizer_installed', to_regprocedure('private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text)') is not null,
      'loyalty_result_hook_installed', to_regprocedure('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)') is not null,
      'license_effective_wallet_compatibility', private.pos_loyalty_fin01_compatibility_v1(p_license_id)),
    'database_idempotency', v_idempotency,
    'wallet_programs', v_wallet_programs,
    'local_device_outbox', jsonb_build_object('observable_from_postgres', false,
      'required_evidence', jsonb_build_array('one attestation for every registered device',
        'zero local pending operations and unresolved financial intents',
        'receipt attempts reconciled using their original idempotency key and request hash')),
    'manual_preflight_required', jsonb_build_object(
      'frontend_and_backend_deployment_ids_and_commits', true,
      'every_device_build_or_server_revocation', true,
      'every_open_session_actor_station_and_quiescence', true,
      'cloud_writer_and_reader_compatibility', true,
      'receipt_recovery_test', true),
    'r5_write_guards', jsonb_build_object('installed_count', v_guard_count, 'expected_count', 8),
    'snapshot_sha256', encode(extensions.digest(convert_to(v_snapshot::text, 'UTF8'), 'sha256'), 'hex'),
    'snapshot', v_snapshot,
    'blockers', to_jsonb(v_blockers)
  );
end;
$function$;

create or replace function private.pos_fin01_existing_tenant_cutover_v2_v1(
  p_license_id uuid,
  p_expected_generation bigint,
  p_authorization_reference text,
  p_expected_snapshot_sha256 text,
  p_operational_evidence jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '20s'
as $function$
declare
  v_policy private.pos_fin01_qa_pilots_v2;
  v_existing private.pos_fin01_existing_cutovers_v1;
  v_preflight jsonb;
  v_evidence_sha256 text;
  v_expected_devices bigint;
  v_evidenced_devices bigint;
  v_expected_sessions bigint;
  v_evidenced_sessions bigint;
  v_compatibility text;
begin
  if nullif(btrim(p_authorization_reference), '') is null
     or p_expected_snapshot_sha256 !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_operational_evidence) is distinct from 'object' then
    raise exception 'FIN01_EXISTING_CUTOVER_INPUT_INVALID';
  end if;
  if p_operational_evidence->>'license_id' is distinct from p_license_id::text then
    raise exception 'FIN01_EXISTING_CUTOVER_LICENSE_IDENTITY_MISMATCH';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('fin01_qa_protocol:' || p_license_id::text, 0));
  perform 1 from public.licenses l where l.id = p_license_id for share;
  if not found then raise exception 'FIN01_EXISTING_CUTOVER_LICENSE_NOT_FOUND'; end if;
  select p.* into v_policy from private.pos_fin01_qa_pilots_v2 p
   where p.license_id = p_license_id for update;
  if not found then raise exception 'FIN01_EXISTING_CUTOVER_PROTOCOL_NOT_CONFIGURED'; end if;
  perform 1 from private.pos_loyalty_programs p
   where p.license_id = p_license_id for update;
  if exists (select 1 from private.pos_loyalty_programs p
    where p.license_id = p_license_id and p.status = 'active') then
    raise exception 'FIN01_EXISTING_CUTOVER_WALLET_MUST_REMAIN_SUSPENDED';
  end if;

  select c.* into v_existing from private.pos_fin01_existing_cutovers_v1 c
   where c.license_id = p_license_id for update;
  if found then
    v_evidence_sha256 := encode(extensions.digest(convert_to(p_operational_evidence::text, 'UTF8'), 'sha256'), 'hex');
    if v_existing.state = 'V2_ACTIVE'
       and v_existing.from_generation = p_expected_generation
       and v_existing.authorization_reference = p_authorization_reference
       and v_existing.preflight_sha256 = p_expected_snapshot_sha256
       and v_existing.evidence_sha256 = v_evidence_sha256
       and v_policy.protocol = 2 and v_policy.generation = v_existing.active_generation then
      return jsonb_build_object('result', 'ALREADY_APPLIED', 'license_id', p_license_id,
        'protocol', v_policy.protocol, 'generation', v_policy.generation,
        'authorization_reference', v_existing.authorization_reference,
        'preflight_sha256', v_existing.preflight_sha256);
    end if;
    raise exception 'FIN01_EXISTING_CUTOVER_ALREADY_RECORDED';
  end if;
  if v_policy.protocol is distinct from 1 or v_policy.activated_at is not null then
    raise exception 'FIN01_EXISTING_CUTOVER_SOURCE_NOT_V1';
  end if;
  if v_policy.generation is distinct from p_expected_generation then
    raise exception 'CLOUD_SYNC_QA_GENERATION_CONFLICT';
  end if;

  v_preflight := private.pos_fin01_existing_tenant_preflight_v1(p_license_id);
  if coalesce((v_preflight->>'ready')::boolean, false) is not true then
    raise exception 'FIN01_EXISTING_CUTOVER_PREFLIGHT_BLOCKED'
      using detail = coalesce(v_preflight->'blockers', '[]'::jsonb)::text;
  end if;
  if v_preflight->>'snapshot_sha256' is distinct from p_expected_snapshot_sha256 then
    raise exception 'FIN01_EXISTING_CUTOVER_PREFLIGHT_STALE';
  end if;

  if nullif(p_operational_evidence->>'verified_at', '') is null
     or nullif(p_operational_evidence->>'verified_at', '')::timestamptz < clock_timestamp() - interval '15 minutes'
     or nullif(p_operational_evidence->>'verified_at', '')::timestamptz > clock_timestamp() + interval '30 seconds' then
    raise exception 'FIN01_EXISTING_CUTOVER_EVIDENCE_STALE';
  end if;
  if nullif(btrim(p_operational_evidence #>> '{deployments,frontend_commit}'), '') is null
     or p_operational_evidence #>> '{deployments,frontend_commit}' !~ '^[0-9a-f]{40}$'
     or nullif(btrim(p_operational_evidence #>> '{deployments,frontend_deployment_id}'), '') is null
     or nullif(btrim(p_operational_evidence #>> '{deployments,backend_commit}'), '') is null
     or p_operational_evidence #>> '{deployments,backend_commit}' !~ '^[0-9a-f]{40}$'
     or nullif(btrim(p_operational_evidence #>> '{deployments,backend_deployment_id}'), '') is null
     or coalesce((p_operational_evidence #>> '{deployments,fin01_contract_version}')::integer, 0) <> 2
     or coalesce((p_operational_evidence->>'cloud_writers_readers_compatible')::boolean, false) is not true
     or coalesce((p_operational_evidence->>'historical_receipt_recovery_tested')::boolean, false) is not true
     or coalesce((p_operational_evidence->>'all_devices_accounted_for')::boolean, false) is not true then
    raise exception 'FIN01_EXISTING_CUTOVER_DEPLOYMENT_EVIDENCE_REQUIRED';
  end if;

  select count(*) into v_expected_devices from public.license_devices d where d.license_id = p_license_id;
  if jsonb_typeof(p_operational_evidence->'devices') is distinct from 'array' then
    raise exception 'FIN01_EXISTING_CUTOVER_DEVICE_EVIDENCE_REQUIRED';
  end if;
  select count(*) into v_evidenced_devices
    from jsonb_to_recordset(p_operational_evidence->'devices') as e(
      device_id uuid, fingerprint_sha256 text, status text, client_commit text,
      fin01_contract_version integer, local_outbox_pending integer,
      unresolved_financial_intents integer, outbox_manifest_sha256 text)
   where nullif(btrim(e.client_commit), '') is not null
     and e.client_commit ~ '^[0-9a-f]{40}$'
     and e.fingerprint_sha256 ~ '^[0-9a-f]{64}$'
     and e.local_outbox_pending = 0 and e.unresolved_financial_intents = 0
     and e.outbox_manifest_sha256 ~ '^[0-9a-f]{64}$'
     and e.status in ('V2_COMPATIBLE', 'REVOKED');
  if v_evidenced_devices <> v_expected_devices
     or exists (
       select 1 from public.license_devices d
       where d.license_id = p_license_id and not exists (
         select 1 from jsonb_to_recordset(p_operational_evidence->'devices') as e(
           device_id uuid, fingerprint_sha256 text, status text, client_commit text,
           fin01_contract_version integer, local_outbox_pending integer,
           unresolved_financial_intents integer, outbox_manifest_sha256 text)
          where e.device_id = d.id
            and e.fingerprint_sha256 = encode(extensions.digest(convert_to(coalesce(d.device_fingerprint, ''), 'UTF8'), 'sha256'), 'hex')
            and e.local_outbox_pending = 0 and e.unresolved_financial_intents = 0
            and e.outbox_manifest_sha256 ~ '^[0-9a-f]{64}$'
            and ((e.status = 'V2_COMPATIBLE' and e.fin01_contract_version = 2 and e.client_commit ~ '^[0-9a-f]{40}$')
              or (e.status = 'REVOKED' and d.is_active is false))
       )
     )
     or exists (
       select 1 from jsonb_to_recordset(p_operational_evidence->'devices') as e(
         device_id uuid, fingerprint_sha256 text, status text, client_commit text,
         fin01_contract_version integer, local_outbox_pending integer,
         unresolved_financial_intents integer, outbox_manifest_sha256 text)
       where not exists (select 1 from public.license_devices d where d.license_id = p_license_id and d.id = e.device_id)
     ) then
    raise exception 'FIN01_EXISTING_CUTOVER_DEVICE_EVIDENCE_MISMATCH';
  end if;

  select count(*) into v_expected_sessions
    from public.pos_cash_sessions s where s.license_id = p_license_id and s.status = 'open' and s.deleted_at is null;
  if jsonb_typeof(p_operational_evidence->'open_sessions') is distinct from 'array' then
    raise exception 'FIN01_EXISTING_CUTOVER_SESSION_EVIDENCE_REQUIRED';
  end if;
  select count(*) into v_evidenced_sessions
    from jsonb_to_recordset(p_operational_evidence->'open_sessions') as e(
      session_id text, device_id uuid, actor_key text, station_id text,
      quiesced boolean, local_financial_intents integer)
   where e.quiesced is true and e.local_financial_intents = 0;
  if v_evidenced_sessions <> v_expected_sessions
     or exists (
       select 1 from public.pos_cash_sessions s
       where s.license_id = p_license_id and s.status = 'open' and s.deleted_at is null
         and not exists (
           select 1 from jsonb_to_recordset(p_operational_evidence->'open_sessions') as e(
             session_id text, device_id uuid, actor_key text, station_id text,
             quiesced boolean, local_financial_intents integer)
            where e.session_id = s.id and e.device_id is not distinct from s.device_id
              and e.actor_key is not distinct from s.actor_key
              and e.station_id is not distinct from s.cash_station_id
              and e.quiesced is true and e.local_financial_intents = 0)
     ) then
    raise exception 'FIN01_EXISTING_CUTOVER_SESSION_EVIDENCE_MISMATCH';
  end if;

  if jsonb_typeof(p_operational_evidence->'devices') is distinct from 'array'
     or jsonb_typeof(p_operational_evidence->'open_sessions') is distinct from 'array' then
    raise exception 'FIN01_EXISTING_CUTOVER_LOCAL_OUTBOX_EVIDENCE_REQUIRED';
  end if;

  v_evidence_sha256 := encode(extensions.digest(convert_to(p_operational_evidence::text, 'UTF8'), 'sha256'), 'hex');
  insert into private.pos_fin01_existing_cutover_witness_v1(transaction_id, license_id, action)
    values (pg_current_xact_id(), p_license_id, 'CUTOVER');
  insert into private.pos_fin01_existing_cutovers_v1(
    license_id, from_protocol, from_generation, active_generation,
    authorization_reference, preflight_sha256, operational_evidence,
    evidence_sha256, state)
  values (p_license_id, 1, v_policy.generation, v_policy.generation + 1,
    p_authorization_reference, p_expected_snapshot_sha256, p_operational_evidence,
    v_evidence_sha256, 'V2_ACTIVE');
  update private.pos_fin01_qa_pilots_v2
     set protocol = 2, generation = generation + 1,
         approval_reference = p_authorization_reference,
         change_reference = p_authorization_reference,
         activated_at = clock_timestamp(), changed_at = clock_timestamp()
   where license_id = p_license_id;
  v_compatibility := private.pos_loyalty_fin01_compatibility_v1(p_license_id);
  if v_compatibility is distinct from 'READY' then
    raise exception 'FIN01_EXISTING_CUTOVER_EFFECTIVE_V2_COMPATIBILITY_FAILED'
      using detail = v_compatibility;
  end if;
  delete from private.pos_fin01_existing_cutover_witness_v1
   where transaction_id = pg_current_xact_id() and license_id = p_license_id;
  return jsonb_build_object('result', 'APPLIED', 'license_id', p_license_id,
    'protocol', 2, 'generation', v_policy.generation + 1,
    'authorization_reference', p_authorization_reference,
    'preflight_sha256', p_expected_snapshot_sha256,
    'wallet_compatibility', v_compatibility);
end;
$function$;

create or replace function private.pos_fin01_stop_existing_tenant_v2_v1(
  p_license_id uuid, p_expected_generation bigint, p_stop_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '20s'
as $function$
declare
  v_policy private.pos_fin01_qa_pilots_v2;
  v_cutover private.pos_fin01_existing_cutovers_v1;
begin
  if nullif(btrim(p_stop_reference), '') is null then raise exception 'FIN01_EXISTING_CUTOVER_STOP_REFERENCE_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fin01_qa_protocol:' || p_license_id::text, 0));
  select p.* into v_policy from private.pos_fin01_qa_pilots_v2 p where p.license_id = p_license_id for update;
  select c.* into v_cutover from private.pos_fin01_existing_cutovers_v1 c where c.license_id = p_license_id for update;
  if not found then raise exception 'FIN01_EXISTING_CUTOVER_NOT_FOUND'; end if;
  if v_cutover.state = 'RECOVERY_ONLY' then
    if v_cutover.stop_reference = p_stop_reference
       and v_policy.protocol = 1 and v_policy.generation = v_cutover.stopped_generation then
      return jsonb_build_object('result', 'ALREADY_STOPPED', 'license_id', p_license_id,
        'protocol', 1, 'generation', v_policy.generation,
        'mode', 'RECOVERY_ONLY', 'stop_reference', p_stop_reference);
    end if;
    raise exception 'FIN01_EXISTING_CUTOVER_STOP_ALREADY_RECORDED';
  end if;
  if v_policy.protocol is distinct from 2 or v_policy.generation is distinct from p_expected_generation
     or v_cutover.active_generation is distinct from p_expected_generation then
    raise exception 'CLOUD_SYNC_QA_GENERATION_CONFLICT';
  end if;
  insert into private.pos_fin01_existing_cutover_witness_v1(transaction_id, license_id, action)
    values (pg_current_xact_id(), p_license_id, 'STOP');
  update private.pos_fin01_existing_cutovers_v1
     set state = 'RECOVERY_ONLY', stopped_at = clock_timestamp(),
         stop_reference = p_stop_reference, stopped_generation = p_expected_generation + 1
   where license_id = p_license_id;
  update private.pos_fin01_qa_pilots_v2
     set protocol = 1, generation = generation + 1,
         change_reference = p_stop_reference, changed_at = clock_timestamp()
   where license_id = p_license_id;
  delete from private.pos_fin01_existing_cutover_witness_v1
   where transaction_id = pg_current_xact_id() and license_id = p_license_id;
  return jsonb_build_object('result', 'STOPPED', 'license_id', p_license_id,
    'protocol', 1, 'generation', p_expected_generation + 1,
    'mode', 'RECOVERY_ONLY', 'receipt_endpoint', 'pos_get_financial_operation_receipt_v2',
    'stop_reference', p_stop_reference);
end;
$function$;

create or replace function private.pos_fin01_existing_cutover_guard_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_ids uuid[];
  v_license_id uuid;
  v_cutover_state text;
  v_protocol integer;
begin
  v_ids := case tg_op when 'INSERT' then array[new.license_id]
    when 'DELETE' then array[old.license_id] else array[old.license_id, new.license_id] end;
  for v_license_id in select distinct x from unnest(v_ids) x where x is not null order by x loop
    -- R5's same-named trigger sorts first and holds the shared license lock.
    -- The preflight requires all eight R5 guards before this can be used.
    select c.state into v_cutover_state from private.pos_fin01_existing_cutovers_v1 c where c.license_id = v_license_id;
    if found then
      select p.protocol into v_protocol from private.pos_fin01_qa_pilots_v2 p
       where p.license_id = v_license_id for share;
      if v_cutover_state = 'RECOVERY_ONLY' then
        raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_RECOVERY_ONLY';
      end if;
      if v_protocol is distinct from 2
         or not exists (select 1 from private.pos_fin01_admissions_v2 a
           where a.transaction_id = pg_current_xact_id() and a.license_id = v_license_id and a.depth > 0) then
        raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_V2_ADMISSION_REQUIRED';
      end if;
    end if;
  end loop;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$function$;

create or replace function private.pos_fin01_existing_cutover_protocol_guard_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = old.license_id)
     and (old.protocol is distinct from new.protocol
       or old.generation is distinct from new.generation
       or old.activated_at is distinct from new.activated_at
       or old.approval_reference is distinct from new.approval_reference
       or old.change_reference is distinct from new.change_reference)
     and not exists (select 1 from private.pos_fin01_existing_cutover_witness_v1 w
       where w.transaction_id = pg_current_xact_id() and w.license_id = old.license_id
         and w.action in ('CUTOVER','STOP')) then
    raise exception 'FIN01_EXISTING_CUTOVER_PROTOCOL_EDIT_REQUIRES_PRIVATE_PROCEDURE';
  end if;
  return new;
end;
$function$;

create or replace function private.pos_fin01_existing_cutover_device_guard_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_license_id uuid;
  v_license_ids uuid[];
  v_attested boolean;
begin
  if tg_op = 'INSERT' then
    v_license_ids := array[new.license_id];
  elsif tg_op = 'DELETE' then
    v_license_ids := array[old.license_id];
  else
    v_license_ids := array[old.license_id, new.license_id];
  end if;
  for v_license_id in
    select distinct x from unnest(v_license_ids) x where x is not null order by x
  loop
    perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:' || v_license_id::text, 0));
  end loop;
  if tg_op = 'DELETE'
     and exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = old.license_id) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_IDENTITY_PROTECTED';
  end if;
  if tg_op = 'UPDATE' and old.license_id is distinct from new.license_id
     and (exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = old.license_id)
       or exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = new.license_id)) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_IDENTITY_PROTECTED';
  end if;
  if tg_op = 'INSERT'
     and exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = new.license_id) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_REVIEW_REQUIRED';
  end if;
  if tg_op = 'UPDATE' and old.license_id is distinct from new.license_id
     and exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = new.license_id) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_REVIEW_REQUIRED';
  end if;
  if tg_op = 'UPDATE' and (
       old.device_fingerprint is distinct from new.device_fingerprint
       or old.device_mode is distinct from new.device_mode
       or old.device_role is distinct from new.device_role
       or old.staff_user_id is distinct from new.staff_user_id)
     and exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = new.license_id) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_REVIEW_REQUIRED';
  end if;
  if tg_op = 'UPDATE' and not old.is_active and new.is_active
     and exists (select 1 from private.pos_fin01_existing_cutovers_v1 c where c.license_id = new.license_id) then
    select exists (
      select 1 from private.pos_fin01_existing_cutovers_v1 c,
        jsonb_to_recordset(c.operational_evidence->'devices') as e(
          device_id uuid, fingerprint_sha256 text, status text,
          fin01_contract_version integer, local_outbox_pending integer,
          unresolved_financial_intents integer)
       where c.license_id = new.license_id and e.device_id = new.id
         and e.fingerprint_sha256 = encode(extensions.digest(convert_to(coalesce(new.device_fingerprint, ''), 'UTF8'), 'sha256'), 'hex')
         and e.status = 'V2_COMPATIBLE' and e.fin01_contract_version = 2
         and e.local_outbox_pending = 0 and e.unresolved_financial_intents = 0
    ) into v_attested;
    if not coalesce(v_attested, false) then
      raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'FIN01_EXISTING_CUTOVER_DEVICE_REVIEW_REQUIRED';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$function$;

do $triggers$
declare v_table text;
begin
  foreach v_table in array array['pos_customers','pos_customer_ledger','pos_sales','pos_sale_items',
    'pos_sale_payments','pos_cash_sessions','pos_cash_movements','pos_financial_operations'] loop
    execute format('drop trigger if exists pos_fin01_existing_cutover_guard_v1 on public.%I', v_table);
    execute format('drop trigger if exists pos_fin01_guard_qa_write_v2_z_existing_cutover_v1 on public.%I', v_table);
    execute format('create trigger pos_fin01_guard_qa_write_v2_z_existing_cutover_v1 before insert or update or delete on public.%I for each row execute function private.pos_fin01_existing_cutover_guard_v1()', v_table);
  end loop;
end;
$triggers$;

drop trigger if exists pos_fin01_existing_cutover_protocol_guard_v1 on private.pos_fin01_qa_pilots_v2;
create trigger pos_fin01_existing_cutover_protocol_guard_v1
before update on private.pos_fin01_qa_pilots_v2
for each row execute function private.pos_fin01_existing_cutover_protocol_guard_v1();

drop trigger if exists pos_fin01_existing_cutover_device_guard_v1 on public.license_devices;
create trigger pos_fin01_existing_cutover_device_guard_v1
before insert or update or delete on public.license_devices
for each row execute function private.pos_fin01_existing_cutover_device_guard_v1();

alter function private.pos_fin01_existing_tenant_preflight_v1(uuid) owner to postgres;
alter function private.pos_fin01_existing_tenant_cutover_v2_v1(uuid,bigint,text,text,jsonb) owner to postgres;
alter function private.pos_fin01_stop_existing_tenant_v2_v1(uuid,bigint,text) owner to postgres;
alter function private.pos_fin01_existing_cutover_guard_v1() owner to postgres;
alter function private.pos_fin01_existing_cutover_protocol_guard_v1() owner to postgres;
alter function private.pos_fin01_existing_cutover_device_guard_v1() owner to postgres;
revoke all on function private.pos_fin01_existing_tenant_preflight_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function private.pos_fin01_existing_tenant_cutover_v2_v1(uuid,bigint,text,text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.pos_fin01_stop_existing_tenant_v2_v1(uuid,bigint,text) from public, anon, authenticated, service_role;
revoke all on function private.pos_fin01_existing_cutover_guard_v1() from public, anon, authenticated, service_role;
revoke all on function private.pos_fin01_existing_cutover_protocol_guard_v1() from public, anon, authenticated, service_role;
revoke all on function private.pos_fin01_existing_cutover_device_guard_v1() from public, anon, authenticated, service_role;

comment on function private.pos_fin01_existing_tenant_preflight_v1(uuid) is
  'Read-only server-side FIN01 preflight for an existing tenant; reports the server-observable snapshot and explicit operational evidence gaps.';
comment on function private.pos_fin01_existing_tenant_cutover_v2_v1(uuid,bigint,text,text,jsonb) is
  'Owner-only, atomic existing-tenant FIN01 v1 to v2 cutover; requires generation, fresh snapshot, and per-device/session operational evidence.';
comment on function private.pos_fin01_stop_existing_tenant_v2_v1(uuid,bigint,text) is
  'Owner-only one-way stop from FIN01 v2 to receipt-recovery-only mode; it does not restore FIN01 v1 writes.';

commit;
