begin;

do $test$
declare
  v_license_id constant uuid := '51000000-0000-4000-8000-000000000001';
  v_error text;
  v_detail text;
  v_state text;
begin
  insert into private.pos_fin01_qa_pilots_v2(license_id, protocol, activated_at)
  values (v_license_id, 1, null);
  insert into private.pos_loyalty_programs(license_id, program_key, status)
  values (v_license_id, 'pharmacy.wallet', 'draft');

  if private.pos_loyalty_fin01_compatibility_v1(v_license_id) <> 'PROTOCOL_NOT_V2' then
    raise exception 'LOY_FIN01_GATE_PROTOCOL_1_NOT_DISTINGUISHED';
  end if;
  begin
    update private.pos_loyalty_programs set status='active'
    where license_id=v_license_id and program_key='pharmacy.wallet';
    raise exception 'LOY_FIN01_GATE_PROTOCOL_1_ACTIVATION_ALLOWED';
  exception when others then
    get stacked diagnostics v_error = message_text, v_detail = pg_exception_detail, v_state = returned_sqlstate;
    if v_error <> 'LOYALTY_FIN01_V2_REQUIRED' or v_detail <> 'PROTOCOL_NOT_V2' or v_state <> 'P0001' then raise; end if;
  end;
  if (select status from private.pos_loyalty_programs where license_id=v_license_id and program_key='pharmacy.wallet') <> 'draft' then
    raise exception 'LOY_FIN01_GATE_REJECTION_CHANGED_PROGRAM_STATE';
  end if;

  update private.pos_fin01_qa_pilots_v2 set protocol=2, activated_at=clock_timestamp()
  where license_id=v_license_id;
  execute $ddl$create or replace function public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])
  returns jsonb language sql as $fn$ select '{"contract_version":2,"server_status":"SUPPORTED"}'::jsonb $fn$$ddl$;
  if private.pos_loyalty_fin01_compatibility_v1(v_license_id) <> 'WALLET_CAPABILITY_NOT_ADVERTISED' then
    raise exception 'LOY_FIN01_GATE_MISSING_SERVER_CAPABILITY_NOT_DISTINGUISHED';
  end if;
  begin
    update private.pos_loyalty_programs set status='active'
    where license_id=v_license_id and program_key='pharmacy.wallet';
    raise exception 'LOY_FIN01_GATE_MISSING_CAPABILITY_ACTIVATION_ALLOWED';
  exception when others then
    get stacked diagnostics v_error = message_text, v_detail = pg_exception_detail, v_state = returned_sqlstate;
    if v_error <> 'LOYALTY_FIN01_V2_REQUIRED' or v_detail <> 'WALLET_CAPABILITY_NOT_ADVERTISED' or v_state <> 'P0001' then raise; end if;
  end;

  execute $ddl$create or replace function public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])
  returns jsonb language plpgsql as $fn$ begin return jsonb_build_object('loyalty_wallet_v1', true); end $fn$$ddl$;
  execute $ddl$create or replace function public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)
  returns jsonb language sql as $fn$ select '{}'::jsonb $fn$$ddl$;
  if private.pos_loyalty_fin01_compatibility_v1(v_license_id) <> 'WALLET_AUTHORIZATION_HOOK_MISSING' then
    raise exception 'LOY_FIN01_GATE_MISSING_AUTHORIZATION_HOOK_NOT_DISTINGUISHED';
  end if;
  begin
    update private.pos_loyalty_programs set status='active'
    where license_id=v_license_id and program_key='pharmacy.wallet';
    raise exception 'LOY_FIN01_GATE_MISSING_HOOK_ACTIVATION_ALLOWED';
  exception when others then
    get stacked diagnostics v_error = message_text, v_detail = pg_exception_detail, v_state = returned_sqlstate;
    if v_error <> 'LOYALTY_FIN01_V2_REQUIRED' or v_detail <> 'WALLET_AUTHORIZATION_HOOK_MISSING' or v_state <> 'P0001' then raise; end if;
  end;

  execute $ddl$create or replace function public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)
  returns jsonb language plpgsql as $fn$ begin
    return jsonb_build_object('authorization', 'pos_loyalty_authorize_fin01_request_v1',
      'cleanup', 'delete from private.pos_loyalty_fin01_authorizations');
  end $fn$$ddl$;
  if private.pos_loyalty_fin01_compatibility_v1(v_license_id) <> 'READY' then
    raise exception 'LOY_FIN01_GATE_COMPLETE_V2_CONTRACT_REJECTED';
  end if;
  update private.pos_loyalty_programs set status='active'
  where license_id=v_license_id and program_key='pharmacy.wallet';

  update private.pos_fin01_qa_pilots_v2 set protocol=1 where license_id=v_license_id;
  update private.pos_loyalty_programs set status='suspended'
  where license_id=v_license_id and program_key='pharmacy.wallet';
  if (select status from private.pos_loyalty_programs where license_id=v_license_id and program_key='pharmacy.wallet') <> 'suspended' then
    raise exception 'LOY_FIN01_GATE_SUSPENSION_BLOCKED';
  end if;
end;
$test$;

rollback;
