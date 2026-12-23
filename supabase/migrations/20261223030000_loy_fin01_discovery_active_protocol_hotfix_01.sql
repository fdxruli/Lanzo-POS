begin;

do $patch_fin01_discovery_active_protocol$
declare
  v_target regprocedure := 'public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text := $anchor$    'contract_version', 2,
    'server_status', 'SUPPORTED',
    'tenant_id', v_license_id,
    'capabilities', v_capabilities,$anchor$;
  v_replacement text := $replacement$    'contract_version', 2,
    'server_status', 'SUPPORTED',
    'active_protocol', 2,
    'tenant_id', v_license_id,
    'capabilities', v_capabilities,$replacement$;
  v_expected_wallet_capability text := $wallet$  v_capabilities jsonb := jsonb_build_array(
    'historical_credit_preservation_v1',
    'customer_projection_safe_apply_v1',
    'financial_operation_result_v1',
    'loyalty_wallet_v1'
  );$wallet$;
begin
  if md5(replace(v_definition, chr(13), '')) is distinct from '9898f0437a645e756425037bc8d34209'
     or cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2
     or cardinality(string_to_array(v_definition, v_expected_wallet_capability)) is distinct from 2 then
    raise exception 'LOY_FIN01_DISCOVERY_DEFINITION_CHANGED';
  end if;

  perform set_config('lock_timeout', '5s', true);
  execute replace(v_definition, v_anchor, v_replacement);
end;
$patch_fin01_discovery_active_protocol$;

commit;
