-- Require an effective FIN01 v2 wallet path before a loyalty program can enter
-- the active state. This guards the admin RPC independently of the browser UI.

begin;

create or replace function private.pos_loyalty_fin01_compatibility_v1(p_license_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_protocol integer;
  v_activated_at timestamptz;
  v_discovery regprocedure := to_regprocedure(
    'public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'
  );
  v_dispatch regprocedure := to_regprocedure(
    'public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)'
  );
  v_core regprocedure := to_regprocedure(
    'private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)'
  );
  v_discovery_definition text;
  v_dispatch_definition text;
  v_core_definition text;
begin
  select p.protocol, p.activated_at
  into v_protocol, v_activated_at
  from private.pos_fin01_qa_pilots_v2 p
  where p.license_id = p_license_id
  for share;

  if not found then return 'PILOT_NOT_CONFIGURED'; end if;
  if v_protocol is distinct from 2 or v_activated_at is null then
    return 'PROTOCOL_NOT_V2';
  end if;
  if v_discovery is null or v_dispatch is null or v_core is null
     or to_regprocedure('private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text)') is null
     or to_regprocedure('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)') is null then
    return 'FIN01_V2_FUNCTIONS_MISSING';
  end if;

  v_discovery_definition := pg_get_functiondef(v_discovery);
  if position('loyalty_wallet_v1' in v_discovery_definition) = 0 then
    return 'WALLET_CAPABILITY_NOT_ADVERTISED';
  end if;
  v_dispatch_definition := lower(pg_get_functiondef(v_dispatch));
  if position('pos_loyalty_authorize_fin01_request_v1' in v_dispatch_definition) = 0
     or position('delete from private.pos_loyalty_fin01_authorizations' in v_dispatch_definition) = 0 then
    return 'WALLET_AUTHORIZATION_HOOK_MISSING';
  end if;
  v_core_definition := lower(pg_get_functiondef(v_core));
  if position('pos_loyalty_process_financial_sale_v1' in v_core_definition) = 0
     or position('loyalty' in v_core_definition) = 0 then
    return 'WALLET_RESULT_HOOK_MISSING';
  end if;
  return 'READY';
end;
$function$;

create or replace function private.pos_loyalty_guard_active_fin01_v2_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_license_id uuid;
  v_next_status text;
  v_compatibility text;
begin
  if tg_op = 'INSERT' then
    v_license_id := new.license_id;
    v_next_status := new.status;
  else
    v_license_id := new.license_id;
    v_next_status := new.status;
    if old.status is not distinct from new.status then return new; end if;
  end if;

  if v_next_status = 'active' then
    perform pg_advisory_xact_lock_shared(
      hashtextextended('fin01_qa_protocol:' || v_license_id::text, 0)
    );
    v_compatibility := private.pos_loyalty_fin01_compatibility_v1(v_license_id);
    if v_compatibility <> 'READY' then
      raise exception using
        errcode = 'P0001',
        message = 'LOYALTY_FIN01_V2_REQUIRED',
        detail = v_compatibility;
    end if;
  end if;
  return new;
end;
$function$;

alter function private.pos_loyalty_fin01_compatibility_v1(uuid) owner to postgres;
alter function private.pos_loyalty_guard_active_fin01_v2_v1() owner to postgres;
revoke all on function private.pos_loyalty_fin01_compatibility_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_guard_active_fin01_v2_v1() from public, anon, authenticated, service_role;

drop trigger if exists pos_loyalty_guard_active_fin01_v2_v1 on private.pos_loyalty_programs;
create trigger pos_loyalty_guard_active_fin01_v2_v1
before insert or update of status on private.pos_loyalty_programs
for each row execute function private.pos_loyalty_guard_active_fin01_v2_v1();

comment on function private.pos_loyalty_fin01_compatibility_v1(uuid) is
  'Checks the license-specific FIN01 v2 protocol, advertised wallet capability, and installed authorization/result hooks.';

commit;
