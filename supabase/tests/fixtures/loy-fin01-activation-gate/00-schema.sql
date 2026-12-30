do $roles$
begin
  if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
  if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role; end if;
end;
$roles$;

create schema private;
create table private.pos_fin01_qa_pilots_v2 (
  license_id uuid primary key,
  protocol integer not null,
  activated_at timestamptz
);
create table private.pos_loyalty_programs (
  license_id uuid not null,
  program_key text not null,
  status text not null,
  primary key (license_id, program_key)
);

create or replace function private.pos_loyalty_authorize_fin01_request_v1(
  jsonb, jsonb, jsonb, text, text, text
) returns boolean language sql as $$ select false $$;
create or replace function private.pos_loyalty_process_financial_sale_v1(
  uuid, text, text, text, text
) returns jsonb language sql as $$ select '{}'::jsonb $$;
create or replace function private.pos_execute_financial_operation_core_v2(
  text, text, text, text, text, text, text, jsonb
) returns jsonb language plpgsql as $$
begin
  perform private.pos_loyalty_process_financial_sale_v1(null, null, null, null, null);
  return jsonb_build_object('loyalty', true);
end;
$$;
create or replace function public.pos_fin01_sync_contract_v1(
  text, text, text, text, integer, text[]
) returns jsonb language plpgsql as $$
begin
  return jsonb_build_object('loyalty_wallet_v1', true);
end;
$$;
create or replace function public.pos_execute_financial_operation_v2(
  text, text, text, text, text, text, text, jsonb, jsonb
) returns jsonb language plpgsql as $$
begin
  perform private.pos_loyalty_authorize_fin01_request_v1(null, null, null, null, null, null);
  return jsonb_build_object('authorization', 'pos_loyalty_authorize_fin01_request_v1',
    'cleanup', 'delete from private.pos_loyalty_fin01_authorizations');
end;
$$;
