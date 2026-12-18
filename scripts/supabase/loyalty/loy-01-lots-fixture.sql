-- Disposable, EMPTY PostgreSQL database ONLY. Execute with psql -X -v ON_ERROR_STOP=1.
-- This is a real database fixture for the private primitive, not a FIN01 test.
-- The transaction rolls back all fixture tables, migration DDL and data.
\set ON_ERROR_STOP on
begin;
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'private')
     or to_regclass('public.licenses') is not null then
    raise exception 'fixture requires an empty disposable database';
  end if;
  if (select count(*) from pg_roles where rolname in ('anon','authenticated','service_role')) <> 3 then
    raise exception 'fixture requires pre-existing Supabase roles';
  end if;
end;
$$;
create schema private;
create table public.licenses (id uuid primary key);
create table public.pos_customers (id text primary key, license_id uuid not null, deleted_at timestamptz);
create table public.pos_financial_operations (
  id uuid primary key, license_id uuid not null, operation_type text not null, status text not null
);
\ir ../../../supabase/migrations/20261217235945_loy_01_wallet_foundation.sql
insert into public.licenses values ('00000000-0000-0000-0000-000000000001');
insert into public.pos_customers values ('fixture-customer','00000000-0000-0000-0000-000000000001',null);
insert into public.pos_financial_operations values
 ('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000001','sale.cashier','completed'),
 ('00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000001','sale.cashier','completed'),
 ('00000000-0000-0000-0000-000000000013','00000000-0000-0000-0000-000000000001','sale.cashier','completed'),
 ('00000000-0000-0000-0000-000000000014','00000000-0000-0000-0000-000000000001','sale.cashier','processing'),
 ('00000000-0000-0000-0000-000000000015','00000000-0000-0000-0000-000000000001','sale.cashier','processing');
insert into private.loyalty_wallets (id,license_id,customer_id) values
 ('00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000001','fixture-customer');
insert into private.loyalty_events (id,license_id,wallet_id,operation_id,event_key,event_type,amount_cents,expires_at,rule_snapshot) values
 ('00000000-0000-0000-0000-000000000031','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000011','issue-early','issue',500,now()+interval '1 day','{}'),
 ('00000000-0000-0000-0000-000000000032','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000012','issue-late','issue',700,now()+interval '2 days','{}'),
 ('00000000-0000-0000-0000-000000000033','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000013','issue-expired','issue',900,now()-interval '1 day','{}');
do $$
declare
  v_first uuid;
  v_retry uuid;
  v_count bigint;
begin
  v_first := private.loyalty_consume_lots_v1('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000014','redeem-1',800);
  v_retry := private.loyalty_consume_lots_v1('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000014','redeem-1',800);
  if v_first <> v_retry then raise exception 'replay changed event'; end if;
  if (select amount_cents from private.loyalty_lot_consumptions where redemption_event_id=v_first and issue_event_id='00000000-0000-0000-0000-000000000031') is distinct from 500
    or (select amount_cents from private.loyalty_lot_consumptions where redemption_event_id=v_first and issue_event_id='00000000-0000-0000-0000-000000000032') is distinct from 300
    or exists (select 1 from private.loyalty_lot_consumptions where issue_event_id='00000000-0000-0000-0000-000000000033') then
    raise exception 'FEFO or expiration failed';
  end if;
  begin
    perform private.loyalty_consume_lots_v1('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000015','redeem-insufficient',401);
    raise exception 'expected insufficient balance';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_INSUFFICIENT_BALANCE' then raise; end if;
  end;
  select count(*) into v_count from private.loyalty_events where event_key='redeem-insufficient';
  if v_count <> 0 then raise exception 'failed redemption did not roll back'; end if;
  begin
    perform private.loyalty_consume_lots_v1('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000014','redeem-1',799);
    raise exception 'expected replay conflict';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_IDEMPOTENCY_CONFLICT' then raise; end if;
  end;
end;
$$;
rollback;
