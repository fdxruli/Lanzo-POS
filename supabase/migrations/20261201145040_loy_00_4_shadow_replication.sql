-- Shadow replicates Local receipts. Neither entry point invokes a Cloud
-- financial writer. The FIN01 trigger and authoritative RPCs stay in place.
begin;
set local lock_timeout = '5s';

do $migration$
declare
  target regprocedure := 'public.pos_upsert_sale_shadow_unlimited(text,text,text,text,jsonb,jsonb,jsonb,text)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if md5(definition) is distinct from '508a39cfe5dbcb802330d281d0875156'
     or md5(pg_get_functiondef('public.pos_upsert_sale_shadow(text,text,text,text,jsonb,jsonb,jsonb,text)'::regprocedure))
       is distinct from '6c0d14f19a670e70c276aaa423eb2c3e'
     or md5(pg_get_functiondef('private.pos_fin01_enter_pilot_v2(jsonb,text,text,text,text,boolean)'::regprocedure))
       is distinct from 'ca863448670af0397aa4df19f0e9a3f2'
     or md5(pg_get_functiondef('private.pos_fin01_guard_qa_write_v2()'::regprocedure))
       is distinct from '0d979716beaa7ddc827e017890a14b05'
     or md5(pg_get_functiondef('private.insert_pos_idempotency_processing(uuid,text,text,text,text,text)'::regprocedure))
       is distinct from 'c808d93f60a8048f51417f689faee098'
     or md5(pg_get_functiondef('private.pos_sale_to_jsonb(public.pos_sales)'::regprocedure))
       is distinct from '68e0510e75f02d1d77e927f8a3b6ec74'
     or (select pg_get_userbyid(proowner) from pg_proc where oid = target) is distinct from 'postgres'
     or has_function_privilege('anon', target, 'EXECUTE')
     or has_function_privilege('authenticated', target, 'EXECUTE')
     or not has_function_privilege('service_role', target, 'EXECUTE') then
    raise exception 'LOY_00_4_SHADOW_DEFINITION_DRIFT';
  end if;

  definition := replace(definition, '  v_inserted_idem boolean;', '  v_inserted_idem boolean; v_shadow_hash text;');
  definition := replace(definition, $before$  v_inserted_idem := private.insert_pos_idempotency_processing($before$, $after$  -- A legacy replay must also respect the active protocol.
  perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:' || v_license_id::text, 0));
  if exists (select 1 from private.pos_fin01_qa_pilots_v2 where license_id = v_license_id and protocol = 2)
     and not exists (select 1 from private.pos_fin01_admissions_v2
       where transaction_id = pg_current_xact_id() and license_id = v_license_id and depth > 0) then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'QA_PILOT_REQUIRES_V2';
  end if;

  if coalesce(p_sale->>'source_mode', 'shadow') <> 'shadow'
     or coalesce(p_sale->>'effects_status', 'local_applied') <> 'local_applied'
     or (p_sale->>'origin_actor_key' is not null and p_sale->>'origin_actor_key' is distinct from v_context->>'actor_key')
     or (p_sale #>> '{metadata,originDeviceRef}' is not null
       and p_sale #>> '{metadata,originDeviceRef}' is distinct from p_device_fingerprint) then
    raise exception 'SHADOW_AUTHORITY_INVALID' using errcode = 'P0001';
  end if;
  v_shadow_hash := case when p_sale #>> '{metadata,replicationContractVersion}' = '2'
    then encode(extensions.digest(jsonb_build_array(p_sale,p_items,p_payments)::text,'sha256'),'hex')
    else md5(coalesce(p_sale::text, '') || coalesce(p_items::text, '') || coalesce(p_payments::text, '')) end;
  v_inserted_idem := private.insert_pos_idempotency_processing($after$);
  definition := replace(definition,
    $before$    md5(coalesce(p_sale::text, '') || coalesce(p_items::text, '') || coalesce(p_payments::text, ''))
  );$before$,
    $after$    v_shadow_hash
  );$after$);

  definition := replace(definition, $before$    if v_idem.status = 'completed' and v_idem.response_payload is not null then$before$, $after$    if v_idem.operation_type is distinct from 'upsert_sale_shadow'
       or v_idem.entity_type is distinct from 'sale' or v_idem.entity_id is distinct from v_sale_id
       or v_idem.request_hash is distinct from v_shadow_hash
       or (v_idem.status = 'completed' and (
         v_idem.response_payload #>> '{sale,device_id}' is distinct from v_device_id::text
         or v_idem.response_payload #>> '{sale,actor_key}' is distinct from v_actor_key
       )) then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
    end if;
    if v_idem.status = 'completed' and v_idem.response_payload is not null then$after$);

  -- The same sale ID can only be inserted once. Only its original receipt is
  -- replayable, including after a cancellation. No writer can reopen it here.
  definition := regexp_replace(definition,
    '  on conflict \(id\) do update(.|\n)*?  where public.pos_sales.license_id = excluded.license_id',
    '  on conflict (id) do nothing');
  definition := replace(definition, 'SALE_ID_CONFLICT_OTHER_LICENSE', 'SHADOW_SALE_IDENTITY_CONFLICT');
  definition := replace(definition, '  delete from public.pos_sale_items where license_id = v_license_id and sale_id = v_sale_id;', '');
  definition := replace(definition, '  delete from public.pos_sale_payments where license_id = v_license_id and sale_id = v_sale_id;', '');
  execute definition;
end;
$migration$;

create function public.pos_replicate_local_sale_v2(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_sync_contract jsonb, p_event jsonb
)
returns jsonb language plpgsql security definer set search_path = ''
as $function$
declare
  context jsonb;
  rate jsonb;
  tenant_id uuid;
  origin_device_id uuid;
  origin_staff_id uuid;
  actor_key text;
  kind text := p_event->>'kind';
  sale_id text := p_event->>'sale_id';
  event_key text := p_event->>'event_key';
  original_key text := p_event->>'original_key';
  sale_payload jsonb := p_event->'sale';
  items jsonb := p_event->'items';
  payments jsonb := p_event->'payments';
  receipt jsonb := p_event->'receipt';
  original public.pos_idempotency_keys;
  prior public.pos_idempotency_keys;
  saved public.pos_sales;
  result jsonb;
  request_hash text;
  protocol integer;
  recovery_only boolean;
  sync_event public.pos_sync_events;
begin
  perform private.pos_fin01_validate_sync_contract_v2(p_sync_contract);
  if jsonb_typeof(p_event) is distinct from 'object'
     or p_event->>'version' is distinct from '2'
     or kind is null or kind not in ('sale', 'inspect', 'cancel')
     or nullif(btrim(sale_id), '') is null or length(sale_id) > 256
     or length(p_event::text) > 2000000 then
    raise exception 'SHADOW_EVENT_INVALID' using errcode = 'P0001';
  end if;

  context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_sales_sync_base_enabled(context);
  perform private.assert_pos_permission(context, case when kind = 'sale' then 'pos' else 'refunds' end);
  tenant_id := (context->>'license_id')::uuid;
  origin_device_id := (context->>'device_id')::uuid;
  origin_staff_id := nullif(context->>'staff_user_id', '')::uuid;
  actor_key := context->>'actor_key';

  rate := private.pos_fin01_rate_limit_v2(p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_replicate_local_sale_v2', case when kind = 'inspect' then 'SYNC_PULL' else 'POS_WRITE' end,
    60, 600, 300, 'RPC_RATE_LIMITED', '{}'::jsonb);
  if coalesce((rate->>'allowed')::boolean, false) is false then
    return public.build_pos_rpc_rate_limited_response(rate);
  end if;

  perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:' || tenant_id::text, 0));
  select p.protocol, p.protocol = 1 and p.activated_at is not null
    into protocol, recovery_only from private.pos_fin01_qa_pilots_v2 p where p.license_id = tenant_id;
  protocol := coalesce(protocol, 1);

  if kind = 'sale' then
    if p_event - array['version','kind','sale_id','event_key','sale','items','payments'] <> '{}'::jsonb
       or event_key is distinct from 'sales.shadow_upsert:' || sale_id || ':' || p_device_fingerprint
       or sale_payload->>'id' is distinct from sale_id
       or sale_payload->>'local_sale_id' is distinct from sale_id
       or sale_payload->>'status' is distinct from 'closed'
       or sale_payload->>'source_mode' is distinct from 'shadow'
       or sale_payload->>'effects_status' is distinct from 'local_applied'
       or sale_payload->>'origin_actor_key' is distinct from actor_key or actor_key is null
       or sale_payload #>> '{metadata,originDeviceRef}' is distinct from p_device_fingerprint
       or sale_payload #>> '{metadata,origin}' is distinct from 'local_device'
       or sale_payload #>> '{metadata,replicationContractVersion}' is distinct from '2'
       or nullif(btrim(sale_payload #>> '{metadata,localReceiptId}'), '') is null
       or jsonb_typeof(items) is distinct from 'array'
       or jsonb_typeof(payments) is distinct from 'array'
       or exists (select 1 from jsonb_array_elements(items) with ordinality item(row, position)
         where row->>'id' is distinct from sale_id || ':item:' || position)
       or exists (select 1 from jsonb_array_elements(payments) with ordinality payment(row, position)
         where row->>'id' is distinct from sale_id || ':payment:' || position) then
      raise exception 'SHADOW_SALE_PAYLOAD_INVALID' using errcode = 'P0001';
    end if;
    if recovery_only then
      perform 1 from public.pos_idempotency_keys k
        where k.license_id = tenant_id and k.idempotency_key = event_key
          and k.operation_type = 'upsert_sale_shadow' and k.entity_id = sale_id and k.status = 'completed'
        for update;
      if not found then
        raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'SHADOW_RECOVERY_ONLY';
      end if;
    end if;
    if protocol = 2 then
      perform private.pos_fin01_enter_pilot_v2(p_sync_contract, p_license_key, p_device_fingerprint,
        p_security_token, p_staff_session_token, false);
    end if;
    result := public.pos_upsert_sale_shadow_unlimited(p_license_key, p_device_fingerprint,
      p_security_token, p_staff_session_token, sale_payload, items, payments, event_key);
    if protocol = 2 then perform private.pos_fin01_leave_pilot_v2(tenant_id); end if;
    return result;
  end if;

  if nullif(btrim(original_key), '') is null then
    raise exception 'SHADOW_DEPENDENCY_INVALID' using errcode = 'P0001';
  end if;
  select * into saved from public.pos_sales s where s.license_id = tenant_id and s.id = sale_id for update;
  select * into original from public.pos_idempotency_keys k
    where k.license_id = tenant_id and k.idempotency_key = original_key;

  if kind = 'cancel' then
    if p_event - array['version','kind','sale_id','event_key','original_key','original_hash','receipt','actor_key','device_ref'] <> '{}'::jsonb
       or event_key is distinct from 'sales.shadow_cancel:' || sale_id
       or p_event->>'actor_key' is distinct from actor_key or actor_key is null
       or p_event->>'device_ref' is distinct from p_device_fingerprint
       or jsonb_typeof(receipt) is distinct from 'object'
       or receipt->>'id' is distinct from 'cancel:' || sale_id
       or nullif(btrim(receipt->>'reason'), '') is null
       or nullif(receipt->>'cancelled_at', '') is null
       or jsonb_typeof(receipt->'refunds') is distinct from 'array'
       or jsonb_typeof(receipt->'disposition') is distinct from 'array' then
      raise exception 'SHADOW_CANCELLATION_INVALID' using errcode = 'P0001';
    end if;

    request_hash := encode(extensions.digest(p_event::text, 'sha256'), 'hex');
    select * into prior from public.pos_idempotency_keys k
      where k.license_id = tenant_id and k.idempotency_key = event_key;
    if prior.idempotency_key is not null then
      if prior.operation_type is distinct from 'cancel_sale_shadow'
         or prior.entity_id is distinct from sale_id or prior.request_hash is distinct from request_hash
         or prior.status is distinct from 'completed' then
        raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
      end if;
      return prior.response_payload;
    end if;
  end if;

  if saved.id is null or original.idempotency_key is null then
    return jsonb_build_object('success', false, 'code', 'SHADOW_DEPENDENCY_PENDING', 'retryable', true);
  end if;
  if saved.source_mode is distinct from 'shadow' or saved.effects_status is distinct from 'local_applied'
     or saved.local_sale_id is distinct from sale_id or saved.idempotency_key is distinct from original_key
     or saved.status is distinct from 'closed' or saved.deleted_at is not null
     or original.operation_type is distinct from 'upsert_sale_shadow' or original.entity_id is distinct from sale_id
     or original.status is distinct from 'completed' or original.request_hash is null
     or original.response_payload #>> '{sale,id}' is distinct from sale_id then
    raise exception 'SHADOW_DEPENDENCY_CONFLICT' using errcode = 'P0001';
  end if;

  if kind = 'inspect' then
    if p_event - array['version','kind','sale_id','original_key','sale','items','payments'] <> '{}'::jsonb
       or original.request_hash is distinct from (case when length(original.request_hash) = 64
         then encode(extensions.digest(jsonb_build_array(sale_payload,items,payments)::text,'sha256'),'hex')
         else md5(coalesce(sale_payload::text,'') || coalesce(items::text,'') || coalesce(payments::text,'')) end) then
      raise exception 'SHADOW_DEPENDENCY_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('success', true, 'sale_id', sale_id,
      'original_key', original_key, 'original_hash', original.request_hash);
  end if;

  if recovery_only then
    raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001', detail = 'SHADOW_RECOVERY_ONLY';
  end if;
  if original.request_hash is distinct from p_event->>'original_hash' then
    raise exception 'SHADOW_DEPENDENCY_CONFLICT' using errcode = 'P0001';
  end if;
  if exists (select 1 from jsonb_array_elements(receipt->'refunds') refund
    where refund->>'method' is null or refund->>'method' not in ('cash','card','transfer')
      or coalesce(refund->>'amount','') !~ '^[0-9]+(\.[0-9]{1,2})?$') then
    raise exception 'SHADOW_REFUND_INVALID' using errcode = 'P0001';
  end if;
  if (select coalesce(sum((refund->>'amount')::numeric),0)
    from jsonb_array_elements(receipt->'refunds') refund) > saved.amount_paid then
    raise exception 'SHADOW_REFUND_INVALID' using errcode = 'P0001';
  end if;
  if not private.insert_pos_idempotency_processing(tenant_id, event_key, 'cancel_sale_shadow', 'sale', sale_id, request_hash) then
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
  end if;
  if protocol = 2 then
    perform private.pos_fin01_enter_pilot_v2(p_sync_contract, p_license_key, p_device_fingerprint,
      p_security_token, p_staff_session_token, false);
  end if;
  -- Keep all financial amounts, line snapshots and tender rows as originally
  -- recorded. Net sales use the terminal status. Only the audit records the
  -- Local receipt; Cloud reversal totals remain sourced from Cloud writers.
  update public.pos_sales s set
    status = 'cancelled', fulfillment_status = 'cancelled',
    cancelled_at = (receipt->>'cancelled_at')::timestamptz, cancel_reason = receipt->>'reason',
    cancelled_by_device_id = origin_device_id, cancelled_by_staff_user_id = origin_staff_id,
    cancellation_id = receipt->>'id', cancellation_status = 'completed',
    updated_at = now(), server_version = s.server_version + 1,
    metadata = s.metadata || jsonb_build_object('shadow_cancellation_event', event_key)
  where s.id = sale_id and s.license_id = tenant_id returning s.* into saved;

  sync_event := private.record_pos_sync_event(tenant_id, 'sale', sale_id, 'cancel',
    origin_device_id, origin_staff_id, event_key,
    jsonb_build_object('sale_id', sale_id, 'status', 'cancelled', 'source_mode', 'shadow',
      'server_version', saved.server_version, 'device_id', saved.device_id, 'staff_user_id', saved.staff_user_id),
    saved.server_version::integer);
  perform private.record_pos_sale_audit_event(tenant_id, sale_id, 'sale.shadow_cancelled',
    origin_device_id, origin_staff_id, context #>> '{staff_user,display_name}',
    jsonb_build_object('event_key', event_key, 'original_key', original_key, 'actor_key', actor_key,
      'receipt', receipt, 'server_version', saved.server_version));

  result := jsonb_build_object('success', true, 'sale', private.pos_sale_to_jsonb(saved),
    'event_key', event_key, 'latest_change_seq', sync_event.change_seq);
  perform private.complete_pos_idempotency(tenant_id, event_key, result);
  if protocol = 2 then perform private.pos_fin01_leave_pilot_v2(tenant_id); end if;
  return result;
end;
$function$;

alter function public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb) owner to postgres;
revoke all on function public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb) to anon, authenticated;

commit;
