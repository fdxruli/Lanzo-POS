\set ON_ERROR_STOP on
begin;
set local statement_timeout='30s';
insert into public.licenses(id,license_key) values
 ('10000000-0000-4000-8000-000000000001','used-tenant'),
 ('10000000-0000-4000-8000-000000000002','other-tenant');
insert into private.pos_fin01_qa_pilots_v2(license_id,protocol,generation) values
 ('10000000-0000-4000-8000-000000000001',1,1),
 ('10000000-0000-4000-8000-000000000002',1,1);
insert into private.pos_loyalty_programs values('10000000-0000-4000-8000-000000000001','pharmacy.wallet','suspended');
insert into public.license_devices(id,license_id,device_fingerprint,is_active,device_mode,device_role) values
 ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','fingerprint-a',true,'shared','admin'),
 ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','fingerprint-b',true,'shared','staff'),
 ('20000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001','fingerprint-old',false,'shared','admin');
insert into public.pos_cash_sessions(id,license_id,device_id,actor_key,cash_station_id,status) values
 ('session-a','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','admin:actor-a','station-a','open'),
 ('session-b','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','staff:actor-b','station-b','open');
insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,operation_type,
 verified_actor_key,verified_device_id,verified_cash_session_id,verified_cash_station_id,canonical_request,status,response_payload,completed_at)
values('10000000-0000-4000-8000-000000000001','legacy-v1-receipt','sha256:'||repeat('1',64),1,'sale.cashier_inventory',
 'admin:actor-a','20000000-0000-4000-8000-000000000001','session-a','station-a',
 '{"sale":{"id":"historical-sale-1"}}','completed','{"success":true,"sale":{"id":"historical-sale-1"}}',clock_timestamp());
insert into public.pos_idempotency_keys(license_id,idempotency_key,operation_type,request_hash,response_payload,status)
values('10000000-0000-4000-8000-000000000001','legacy-v1-receipt','sale.cashier_inventory','sha256:'||repeat('1',64),
 '{"success":true}', 'completed');

do $test$
declare
  lic constant uuid := '10000000-0000-4000-8000-000000000001';
  other constant uuid := '10000000-0000-4000-8000-000000000002';
  pre jsonb; stale jsonb; evidence jsonb; result jsonb; first_result jsonb; retry_result jsonb;
  before_operation jsonb; after_operation jsonb; op_count bigint; error_message text; error_detail text;
  contract jsonb := '{"contract_version":2,"capabilities":["financial_operation_result_v1","loyalty_wallet_v1"]}'::jsonb;
  sale_request jsonb := '{"sale":{"id":"synthetic-v2-sale","total":10.5},"items":[{"id":"synthetic-line"}],"payments":[]}'::jsonb;
begin
  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  assert (pre->>'ready')::boolean;
  assert pre#>>'{protocol,current}'='1' and pre#>>'{protocol,generation}'='1';
  assert jsonb_array_length(pre->'devices')=3 and jsonb_array_length(pre->'open_cash_sessions')=2;
  assert pre#>>'{financial_operations,completed_v1}'='1';
  assert pre#>>'{local_device_outbox,observable_from_postgres}'='false';
  assert pre#>>'{server,license_effective_wallet_compatibility}'='PROTOCOL_NOT_V2';

  begin
    update private.pos_loyalty_programs set status='active' where license_id=lic;
    raise exception 'CUTOVER_FIXTURE_V1_WALLET_ACTIVATED';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'LOYALTY_FIN01_V2_REQUIRED' or error_detail<>'PROTOCOL_NOT_V2' then raise; end if;
  end;
  assert (select status from private.pos_loyalty_programs where license_id=lic)='suspended';

  alter table private.pos_loyalty_programs disable trigger pos_loyalty_guard_active_fin01_v2_v1;
  update private.pos_loyalty_programs set status='active' where license_id=lic;
  alter table private.pos_loyalty_programs enable trigger pos_loyalty_guard_active_fin01_v2_v1;
  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  assert not (pre->>'ready')::boolean and pre->'blockers' @> '["LOYALTY_PROGRAM_MUST_REMAIN_SUSPENDED_DURING_CUTOVER"]'::jsonb;
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
      pre->>'snapshot_sha256',jsonb_build_object('license_id',lic));
    raise exception 'CUTOVER_ACCEPTED_ACTIVE_WALLET';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_WALLET_MUST_REMAIN_SUSPENDED' then raise; end if;
  end;
  assert (select protocol=1 and generation=1 from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  assert not exists(select 1 from private.pos_fin01_existing_cutovers_v1 where license_id=lic);
  update private.pos_loyalty_programs set status='suspended' where license_id=lic;

  insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,operation_type,
    verified_actor_key,verified_device_id,canonical_request,status)
  values(lic,'unresolved-local-server-record','sha256:'||repeat('2',64),1,'sale.cashier_inventory','admin:actor-a',
    '20000000-0000-4000-8000-000000000001','{}','processing');
  insert into public.pos_idempotency_keys(license_id,idempotency_key,operation_type,status)
  values(lic,'unresolved-local-idempotency','sale.cashier_inventory','failed');
  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  assert not (pre->>'ready')::boolean and pre->'blockers' @> '["DATABASE_FINANCIAL_OPERATION_OR_RECEIPT_UNRESOLVED"]'::jsonb;
  assert pre#>>'{database_idempotency,unresolved}'='1';
  select * into evidence from (select '{}'::jsonb as value) s;
  evidence := jsonb_build_object('license_id',lic,'verified_at',clock_timestamp(),
    'deployments',jsonb_build_object('frontend_commit',repeat('a',40),'frontend_deployment_id','fixture-frontend',
      'backend_commit',repeat('b',40),'backend_deployment_id','fixture-backend','fin01_contract_version',2),
    'cloud_writers_readers_compatible',true,'historical_receipt_recovery_tested',true,'all_devices_accounted_for',true,
    'devices',(select jsonb_agg(jsonb_build_object('device_id',d.id,
      'fingerprint_sha256',encode(extensions.digest(convert_to(d.device_fingerprint,'UTF8'),'sha256'),'hex'),
      'status',case when d.is_active then 'V2_COMPATIBLE' else 'REVOKED' end,
      'client_commit',repeat('c',40),'fin01_contract_version',case when d.is_active then 2 else 0 end,
      'local_outbox_pending',0,'unresolved_financial_intents',0,'outbox_manifest_sha256',repeat('d',64)) order by d.id)
      from public.license_devices d where d.license_id=lic),
    'open_sessions',(select coalesce(jsonb_agg(jsonb_build_object('session_id',s.id,'device_id',s.device_id,
      'actor_key',s.actor_key,'station_id',s.cash_station_id,'quiesced',true,'local_financial_intents',0) order by s.id),'[]'::jsonb)
      from public.pos_cash_sessions s where s.license_id=lic and s.status='open' and s.deleted_at is null));
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
      pre->>'snapshot_sha256',evidence);
    raise exception 'CUTOVER_ACCEPTED_UNRESOLVED_OPERATION';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_PREFLIGHT_BLOCKED' then raise; end if;
  end;
  assert (select protocol=1 and generation=1 from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  assert not exists(select 1 from private.pos_fin01_existing_cutovers_v1 where license_id=lic);
  delete from public.pos_financial_operations where license_id=lic and idempotency_key='unresolved-local-server-record';
  delete from public.pos_idempotency_keys where license_id=lic and idempotency_key='unresolved-local-idempotency';

  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  stale := pre;
  insert into public.license_devices(id,license_id,device_fingerprint,is_active,device_mode,device_role)
    values('20000000-0000-4000-8000-000000000004',lic,'late-device',false,'shared','staff');
  evidence := jsonb_set(evidence,'{devices}',(select jsonb_agg(jsonb_build_object('device_id',d.id,
      'fingerprint_sha256',encode(extensions.digest(convert_to(d.device_fingerprint,'UTF8'),'sha256'),'hex'),
      'status',case when d.is_active then 'V2_COMPATIBLE' else 'REVOKED' end,'client_commit',repeat('c',40),
      'fin01_contract_version',case when d.is_active then 2 else 0 end,'local_outbox_pending',0,
      'unresolved_financial_intents',0,'outbox_manifest_sha256',repeat('d',64)) order by d.id)
      from public.license_devices d where d.license_id=lic),true);
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
      stale->>'snapshot_sha256',evidence);
    raise exception 'CUTOVER_ACCEPTED_STALE_PREFLIGHT';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_PREFLIGHT_STALE' then raise; end if;
  end;
  assert (select protocol=1 and generation=1 from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  assert not exists(select 1 from private.pos_fin01_existing_cutovers_v1 where license_id=lic);

  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  evidence := jsonb_set(evidence,'{devices,0,local_outbox_pending}','1'::jsonb);
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
      pre->>'snapshot_sha256',evidence);
    raise exception 'CUTOVER_ACCEPTED_LOCAL_PENDING_INTENT';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_DEVICE_EVIDENCE_MISMATCH' then raise; end if;
  end;
  assert (select protocol=1 and generation=1 from private.pos_fin01_qa_pilots_v2 where license_id=lic);

  evidence := jsonb_set(evidence,'{devices,0,local_outbox_pending}','0'::jsonb);
  pre := private.pos_fin01_existing_tenant_preflight_v1(lic);
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(other,99,'AUTH-WRONG-GENERATION',
      repeat('0',64),jsonb_build_object('license_id',other));
    raise exception 'CUTOVER_ACCEPTED_WRONG_GENERATION';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'CLOUD_SYNC_QA_GENERATION_CONFLICT' then raise; end if;
  end;

  select to_jsonb(o) into before_operation from public.pos_financial_operations o
   where o.license_id=lic and o.idempotency_key='legacy-v1-receipt';
  select count(*) into op_count from public.pos_financial_operations where license_id=lic;
  result := private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
    pre->>'snapshot_sha256',evidence);
  assert result->>'result'='APPLIED' and result->>'protocol'='2' and result->>'generation'='2';
  assert result->>'wallet_compatibility'='READY';
  assert (select protocol=2 and generation=2 and activated_at is not null
    from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  begin
    update private.pos_fin01_qa_pilots_v2 set generation=99 where license_id=lic;
    raise exception 'CUTOVER_DIRECT_GENERATION_EDIT_ACCEPTED';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_PROTOCOL_EDIT_REQUIRES_PRIVATE_PROCEDURE' then raise; end if;
  end;
  assert (select generation=2 from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  select to_jsonb(o) into after_operation from public.pos_financial_operations o
   where o.license_id=lic and o.idempotency_key='legacy-v1-receipt';
  assert after_operation=before_operation;
  assert (select count(*)=op_count from public.pos_financial_operations where license_id=lic);

  retry_result := private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'AUTH-FIN01-EXISTING-001',
    pre->>'snapshot_sha256',evidence);
  assert retry_result->>'result'='ALREADY_APPLIED';
  assert (select generation=2 from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  begin
    perform private.pos_fin01_existing_tenant_cutover_v2_v1(lic,1,'OTHER-AUTHORIZATION',
      pre->>'snapshot_sha256',evidence);
    raise exception 'CUTOVER_ACCEPTED_CHANGED_RETRY';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FIN01_EXISTING_CUTOVER_ALREADY_RECORDED' then raise; end if;
  end;

  update private.pos_loyalty_programs set status='active' where license_id=lic;
  assert (select status='active' from private.pos_loyalty_programs where license_id=lic);
  first_result := public.pos_execute_financial_operation_v2('used-tenant','fingerprint-a','token','admin:actor-a',
    'v2-sale-key','sha256:'||repeat('3',64),'sale.cashier_inventory',sale_request,contract);
  assert first_result#>>'{payload,success}'='true';
  assert first_result#>>'{payload,loyalty,reward_amount}'='10.50';
  retry_result := public.pos_execute_financial_operation_v2('used-tenant','fingerprint-a','token','admin:actor-a',
    'v2-sale-key','sha256:'||repeat('3',64),'sale.cashier_inventory',sale_request,contract);
  assert retry_result=first_result;
  assert (select count(*)=op_count+1 from public.pos_financial_operations where license_id=lic);
  begin
    perform public.pos_execute_financial_operation_v2('used-tenant','fingerprint-a','token','admin:actor-a',
      'v2-sale-key','sha256:'||repeat('4',64),'sale.cashier_inventory',sale_request,contract);
    raise exception 'CUTOVER_V2_CHANGED_HASH_ACCEPTED';
  exception when others then
    get stacked diagnostics error_message=message_text;
    if error_message<>'FINANCIAL_IDEMPOTENCY_CONFLICT' then raise; end if;
  end;

  retry_result := public.pos_get_financial_operation_receipt_v2('used-tenant','fingerprint-a','token','admin:actor-a',
    'legacy-v1-receipt','sha256:'||repeat('1',64),contract);
  assert retry_result#>>'{payload,status}'='COMPLETED';
  assert retry_result#>>'{payload,result,sale,id}'='historical-sale-1';
  assert retry_result#>>'{payload,result,sale,id}'='historical-sale-1';

  begin
    insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,
      operation_type,verified_actor_key,verified_device_id,canonical_request,status)
    values(lic,'legacy-new-key','sha256:'||repeat('5',64),1,'sale.cashier_inventory','admin:actor-a',
      '20000000-0000-4000-8000-000000000001','{}','processing');
    raise exception 'CUTOVER_ACCEPTED_FIN01_V1_WRITE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'QA_PILOT_REQUIRES_V2' then raise; end if;
  end;
  begin
    insert into public.license_devices(id,license_id,device_fingerprint,is_active) values
      ('20000000-0000-4000-8000-000000000005',lic,'unreviewed-device',true);
    raise exception 'CUTOVER_ACCEPTED_UNREVIEWED_DEVICE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'FIN01_EXISTING_CUTOVER_DEVICE_REVIEW_REQUIRED' then raise; end if;
  end;
  begin
    delete from public.license_devices where id='20000000-0000-4000-8000-000000000001';
    raise exception 'CUTOVER_DELETED_ORIGINAL_DEVICE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'FIN01_EXISTING_CUTOVER_DEVICE_IDENTITY_PROTECTED' then raise; end if;
  end;
  begin
    update public.license_devices set license_id=other where id='20000000-0000-4000-8000-000000000001';
    raise exception 'CUTOVER_MOVED_ORIGINAL_DEVICE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'FIN01_EXISTING_CUTOVER_DEVICE_IDENTITY_PROTECTED' then raise; end if;
  end;

  update private.pos_loyalty_programs set status='suspended' where license_id=lic;
  result := private.pos_fin01_stop_existing_tenant_v2_v1(lic,2,'STOP-FIN01-EXISTING-001');
  assert result->>'result'='STOPPED' and result->>'mode'='RECOVERY_ONLY' and result->>'generation'='3';
  assert (select protocol=1 and generation=3 and activated_at is not null from private.pos_fin01_qa_pilots_v2 where license_id=lic);
  assert (select state='RECOVERY_ONLY' and active_generation=2 and stopped_generation=3
    from private.pos_fin01_existing_cutovers_v1 where license_id=lic);
  retry_result := private.pos_fin01_stop_existing_tenant_v2_v1(lic,2,'STOP-FIN01-EXISTING-001');
  assert retry_result->>'result'='ALREADY_STOPPED';
  begin
    update private.pos_loyalty_programs set status='active' where license_id=lic;
    raise exception 'CUTOVER_RECOVERY_WALLET_ACTIVATED';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'LOYALTY_FIN01_V2_REQUIRED' or error_detail<>'PROTOCOL_NOT_V2' then raise; end if;
  end;
  begin
    perform public.pos_execute_financial_operation_v2('used-tenant','fingerprint-a','token','admin:actor-a',
      'after-stop','sha256:'||repeat('6',64),'sale.cashier_inventory',sale_request,contract);
    raise exception 'CUTOVER_RECOVERY_ACCEPTED_V2_WRITE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'QA_PILOT_NOT_ENABLED' then raise; end if;
  end;
  retry_result := public.pos_get_financial_operation_receipt_v2('used-tenant','fingerprint-a','token','admin:actor-a',
    'legacy-v1-receipt','sha256:'||repeat('1',64),contract);
  assert retry_result#>>'{payload,status}'='COMPLETED';
  begin
    insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,
      operation_type,verified_actor_key,verified_device_id,canonical_request,status)
    values(lic,'legacy-after-stop','sha256:'||repeat('7',64),1,'sale.cashier_inventory','admin:actor-a',
      '20000000-0000-4000-8000-000000000001','{}','processing');
    raise exception 'CUTOVER_RECOVERY_ACCEPTED_V1_WRITE';
  exception when others then
    get stacked diagnostics error_message=message_text,error_detail=pg_exception_detail;
    if error_message<>'CLOUD_CLIENT_UPDATE_REQUIRED' or error_detail<>'FIN01_EXISTING_CUTOVER_RECOVERY_ONLY' then raise; end if;
  end;
  assert exists(select 1 from public.pos_financial_operations where license_id=lic and idempotency_key='legacy-v1-receipt');
  assert (select protocol=1 and generation=1 from private.pos_fin01_qa_pilots_v2 where license_id=other);
  insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,
    operation_type,verified_actor_key,verified_device_id,canonical_request,status)
  values(other,'other-tenant-v1','sha256:'||repeat('8',64),1,'sale.cashier_inventory','admin:other',
    '20000000-0000-4000-8000-000000000001','{}','processing');
  assert exists(select 1 from public.pos_financial_operations where license_id=other and idempotency_key='other-tenant-v1');

  assert not has_function_privilege('anon','private.pos_fin01_existing_tenant_cutover_v2_v1(uuid,bigint,text,text,jsonb)','execute');
  assert not has_function_privilege('authenticated','private.pos_fin01_existing_tenant_cutover_v2_v1(uuid,bigint,text,text,jsonb)','execute');
end;
$test$;
rollback;
