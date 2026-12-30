do $r$ begin
if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role; end if;
end $r$;
create schema if not exists private; create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create table public.licenses(id uuid primary key,license_key text unique not null,status text not null default 'active',license_type text not null default 'pro');
create table public.license_devices(id uuid primary key,license_id uuid not null references public.licenses,device_fingerprint text not null,is_active boolean not null default true,last_used_at timestamptz,device_mode text,device_role text,staff_user_id uuid);
create table public.pos_customers(id text,license_id uuid not null references public.licenses);
create table public.pos_customer_ledger(id text,license_id uuid not null references public.licenses);
create table public.pos_sales(id text,license_id uuid not null references public.licenses);
create table public.pos_sale_items(id text,license_id uuid not null references public.licenses);
create table public.pos_sale_payments(id text,license_id uuid not null references public.licenses);
create table public.pos_cash_movements(id text,license_id uuid not null references public.licenses);
create table public.pos_cash_sessions(id text,license_id uuid not null references public.licenses,device_id uuid,actor_key text,cash_station_id text,status text not null default 'open',opened_at timestamptz not null default clock_timestamp(),deleted_at timestamptz);
create table public.pos_financial_operations(
id uuid primary key default extensions.gen_random_uuid(),license_id uuid not null references public.licenses,
idempotency_key text not null,legacy_idempotency_key text,request_hash text not null,request_contract_version integer not null,
operation_type text not null,verified_actor_key text not null,verified_device_id uuid not null,verified_cash_session_id text,
verified_cash_station_id text,canonical_request jsonb not null,status text not null check(status in('processing','completed')),
response_payload jsonb,created_at timestamptz not null default clock_timestamp(),completed_at timestamptz,unique(license_id,idempotency_key));
create table public.pos_idempotency_keys(id uuid primary key default extensions.gen_random_uuid(),license_id uuid not null references public.licenses,
idempotency_key text not null,operation_type text not null,entity_type text,entity_id text,request_hash text,response_payload jsonb,
status text not null check(status in('processing','completed','failed')),created_at timestamptz not null default clock_timestamp(),unique(license_id,idempotency_key));
create table private.pos_fin01_qa_pilots_v2(license_id uuid primary key references public.licenses,creation_xid xid8 not null default pg_current_xact_id(),
protocol integer not null default 1 check(protocol in(1,2)),generation bigint not null default 1,approval_reference text,change_reference text,
activated_at timestamptz,changed_at timestamptz not null default clock_timestamp());
create table private.pos_fin01_admissions_v2(transaction_id xid8 not null,license_id uuid not null references public.licenses,depth integer not null,primary key(transaction_id,license_id));
create table private.pos_loyalty_programs(license_id uuid not null references public.licenses,program_key text not null,status text not null,current_policy_version integer not null default 1,primary key(license_id,program_key));
create table private.pos_loyalty_fin01_authorizations(transaction_id xid8,license_id uuid,operation_key text,request_hash text);
create or replace function private.pos_fin01_enter_pilot_v2(jsonb,text,text,text,text,boolean default false)
returns void language plpgsql security definer set search_path='' as $f$
declare c uuid; p private.pos_fin01_qa_pilots_v2;
begin
select id into c from public.licenses where license_key=$2;
perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||c::text,0));
select * into p from private.pos_fin01_qa_pilots_v2 where license_id=c for share;
if p.protocol<>2 then if $6 and p.activated_at is not null then return; end if; raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using detail='QA_PILOT_NOT_ENABLED'; end if;
if not coalesce($1->'capabilities' @> '["financial_operation_result_v1","loyalty_wallet_v1"]'::jsonb,false) then raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED'; end if;
insert into private.pos_fin01_admissions_v2 values(pg_current_xact_id(),c,1) on conflict(transaction_id,license_id) do update set depth=private.pos_fin01_admissions_v2.depth+1;
end $f$;
create or replace function private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text) returns boolean language sql security definer set search_path='' as $f$ select true $f$;
create or replace function private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text) returns jsonb language sql security definer set search_path='' as $f$ select jsonb_build_object('reward_amount',10.50,'wallet','fixture') $f$;
create or replace function private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)
returns jsonb language plpgsql security definer set search_path='' as $f$
declare loyalty jsonb; begin loyalty:=private.pos_loyalty_process_financial_sale_v1(null,null,null,null,null);
return jsonb_build_object('success',true,'sale',jsonb_build_object('id','fixture-sale'),'loyalty',loyalty); end $f$;
create or replace function private.pos_fin01_create_credit_rate_limited_v2(text,text,text,text,jsonb,jsonb,jsonb,text,text,text)
returns jsonb language sql security definer set search_path='' as $f$ select '{}'::jsonb $f$;
create or replace function private.pos_fin01_cancel_sale_rate_limited_v2(text,text,text,text,text,text,text)
returns jsonb language sql security definer set search_path='' as $f$ select '{}'::jsonb $f$;
create or replace function public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[]) returns jsonb language plpgsql security definer set search_path='' as $f$
begin return jsonb_build_object('contract_version',2,'server_status','SUPPORTED','capabilities',jsonb_build_array('financial_operation_result_v1','loyalty_wallet_v1')); end $f$;
create or replace function public.pos_execute_financial_operation_v2(
p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text default null,p_idempotency_key text default null,
p_request_hash text default null,p_operation_type text default null,p_request jsonb default '{}'::jsonb,p_sync_contract jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $f$
declare lic uuid; dev uuid; oldop public.pos_financial_operations; payload jsonb;
begin
perform private.pos_fin01_enter_pilot_v2(p_sync_contract,p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,false);
perform private.pos_loyalty_authorize_fin01_request_v1('{}',coalesce(p_request,'{}'),p_sync_contract,p_idempotency_key,p_request_hash,p_operation_type);
select id into lic from public.licenses where license_key=p_license_key;
select id into dev from public.license_devices where license_id=lic and device_fingerprint=p_device_fingerprint;
select * into oldop from public.pos_financial_operations where license_id=lic and idempotency_key=p_idempotency_key for update;
if found then if oldop.request_hash<>p_request_hash then raise exception 'FINANCIAL_IDEMPOTENCY_CONFLICT'; end if;
delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=lic; return jsonb_build_object('payload',oldop.response_payload); end if;
payload:=private.pos_execute_financial_operation_core_v2(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,p_idempotency_key,p_request_hash,p_operation_type,p_request);
insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,operation_type,verified_actor_key,verified_device_id,canonical_request,status,response_payload,completed_at)
values(lic,p_idempotency_key,p_request_hash,2,p_operation_type,p_staff_session_token,dev,p_request,'completed',payload,clock_timestamp());
delete from private.pos_loyalty_fin01_authorizations where transaction_id=pg_current_xact_id() and license_id=lic and operation_key=p_idempotency_key and request_hash=p_request_hash;
delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=lic;
return jsonb_build_object('payload',payload);
end $f$;
create or replace function public.pos_get_financial_operation_receipt_v2(
p_license_key text,p_device_fingerprint text,p_security_token text,p_staff_session_token text default null,p_idempotency_key text default null,p_request_hash text default null,p_sync_contract jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $f$
declare lic uuid; dev uuid; op public.pos_financial_operations;
begin perform private.pos_fin01_enter_pilot_v2(p_sync_contract,p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,true);
select id into lic from public.licenses where license_key=p_license_key;
select id into dev from public.license_devices where license_id=lic and device_fingerprint=p_device_fingerprint;
select * into op from public.pos_financial_operations where license_id=lic and idempotency_key=p_idempotency_key;
if not found or op.verified_device_id is distinct from dev or op.verified_actor_key is distinct from p_staff_session_token then
 delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=lic;
 return jsonb_build_object('payload',jsonb_build_object('status','NOT_FOUND'));
end if;
if op.request_hash is distinct from p_request_hash then
 delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=lic;
 return jsonb_build_object('payload',jsonb_build_object('status','CONFLICT'));
end if;
delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=lic;
return jsonb_build_object('payload',jsonb_build_object('status','COMPLETED','result',op.response_payload));
end $f$;
create or replace function private.pos_fin01_guard_qa_write_v2() returns trigger language plpgsql security definer set search_path='' as $f$
declare ids uuid[]; tenant uuid;
begin
ids:=case when tg_op='INSERT' then array[new.license_id] when tg_op='DELETE' then array[old.license_id] else array[old.license_id,new.license_id] end;
for tenant in select distinct x from unnest(ids) x where x is not null order by x loop
 perform pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:'||tenant::text,0));
 if exists(select 1 from private.pos_fin01_qa_pilots_v2 where license_id=tenant and protocol=2)
 and not exists(select 1 from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id=tenant and depth>0)
 then raise exception 'CLOUD_CLIENT_UPDATE_REQUIRED' using errcode='P0001',detail='QA_PILOT_REQUIRES_V2'; end if;
end loop;
if tg_op='DELETE' then return old; end if;
return new; end $f$;
do $g$ declare t text; begin foreach t in array array['pos_customers','pos_customer_ledger','pos_sales','pos_sale_items','pos_sale_payments','pos_cash_sessions','pos_cash_movements','pos_financial_operations'] loop
execute format('create trigger pos_fin01_guard_qa_write_v2 before insert or update or delete on public.%I for each row execute function private.pos_fin01_guard_qa_write_v2()',t); end loop; end $g$;
