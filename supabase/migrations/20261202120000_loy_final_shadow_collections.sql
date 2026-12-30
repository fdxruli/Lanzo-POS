-- Evidence from an authorized Local writer, used exclusively for Shadow projection.
begin;
set local lock_timeout = '5s';

create table private.pos_shadow_collection_allocations (
  license_id uuid not null,
  payment_id text not null,
  sale_id text not null,
  customer_id text not null,
  method text not null check (method in ('cash', 'card', 'transfer')),
  amount numeric(18,2) not null check (amount > 0),
  payment_total numeric(18,2) not null check (payment_total >= amount),
  cash_session_id text,
  cash_movement_id text,
  primary key (license_id, payment_id, sale_id),
  check ((method = 'cash' and cash_session_id is not null and cash_movement_id is not null)
    or (method <> 'cash' and cash_session_id is null and cash_movement_id is null))
);
alter table private.pos_shadow_collection_allocations enable row level security;
revoke all on private.pos_shadow_collection_allocations from public, anon, authenticated, service_role;

create function private.pos_record_shadow_collection_evidence(
  p_sale public.pos_sales, p_receipt jsonb
) returns void language plpgsql set search_path = ''
as $evidence$
declare
  collections jsonb := p_receipt->'collections';
  allocation jsonb;
  payment text;
  allocation_total numeric;
  initial_tender numeric;
  subsequent numeric;
begin
  if p_sale.customer_id is null or jsonb_typeof(collections) is distinct from 'array' then
    raise exception 'SHADOW_COLLECTION_INVALID' using errcode = 'P0001';
  end if;
  if jsonb_array_length(collections) not between 1 and 500 then
    raise exception 'SHADOW_COLLECTION_INVALID' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from jsonb_array_elements(collections) a
    where jsonb_typeof(a) <> 'object'
      or length(coalesce(a->>'payment_id', '')) not between 1 and 256
      or (a->>'sale_id') is distinct from p_sale.id
      or (a->>'customer_id') is distinct from p_sale.customer_id
      or (a->>'assignment_id') is distinct from (a->>'payment_id') || ':' || p_sale.id
      or coalesce(a->>'method', '') not in ('cash','card','transfer')
      or coalesce(a->>'amount', '') !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$'
      or coalesce(a->>'payment_total', '') !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$'
      or (a->>'method' = 'cash' and (
        length(coalesce(a->>'cash_session_id', '')) not between 1 and 256
        or length(coalesce(a->>'cash_movement_id', '')) not between 1 and 256))
      or (a->>'method' <> 'cash' and (a->>'cash_session_id' is not null or a->>'cash_movement_id' is not null))
  ) or (select count(distinct a->>'payment_id') from jsonb_array_elements(collections) a)
     <> jsonb_array_length(collections) then
    raise exception 'SHADOW_COLLECTION_INVALID' using errcode = 'P0001';
  end if;

  select sum((a->>'amount')::numeric) into subsequent from jsonb_array_elements(collections) a;
  select coalesce(sum(p.amount), 0) into initial_tender from public.pos_sale_payments p
    where p.license_id = p_sale.license_id and p.sale_id = p_sale.id
      and p.method in ('cash','card','transfer');
  if initial_tender > p_sale.amount_paid or subsequent + p_sale.amount_paid > p_sale.total
    or exists (
      select 1 from (
        select r->>'method' as method, sum((r->>'amount')::numeric) as amount
        from jsonb_array_elements(p_receipt->'refunds') r group by r->>'method'
      ) refund
      where refund.amount >
        (select coalesce(sum(p.amount),0) from public.pos_sale_payments p
           where p.license_id = p_sale.license_id and p.sale_id = p_sale.id and p.method = refund.method)
        + (select coalesce(sum((a->>'amount')::numeric),0) from jsonb_array_elements(collections) a
           where a->>'method' = refund.method)
    ) then
    raise exception 'SHADOW_REFUND_INVALID' using errcode = 'P0001';
  end if;

  -- Lock payments in a stable order across sales. Replays return before this
  -- helper, and an error rolls back both the evidence and the projection.
  for allocation in select a from jsonb_array_elements(collections) a order by a->>'payment_id' collate "C"
  loop
    payment := allocation->>'payment_id';
    perform pg_advisory_xact_lock(hashtextextended('shadow_collection:' || p_sale.license_id::text || ':' || payment, 0));
    if exists (
      select 1 from private.pos_shadow_collection_allocations a
      where a.license_id = p_sale.license_id and a.payment_id = payment
        and (a.customer_id is distinct from p_sale.customer_id or a.method is distinct from allocation->>'method'
          or a.payment_total is distinct from (allocation->>'payment_total')::numeric
          or a.cash_session_id is distinct from allocation->>'cash_session_id'
          or a.cash_movement_id is distinct from allocation->>'cash_movement_id')
    ) then
      raise exception 'SHADOW_COLLECTION_CONFLICT' using errcode = 'P0001';
    end if;
    select coalesce(sum(a.amount),0) + (allocation->>'amount')::numeric into allocation_total
      from private.pos_shadow_collection_allocations a
      where a.license_id = p_sale.license_id and a.payment_id = payment;
    if (allocation->>'amount')::numeric <= 0 or allocation_total > (allocation->>'payment_total')::numeric then
      raise exception 'SHADOW_COLLECTION_INVALID' using errcode = 'P0001';
    end if;
    insert into private.pos_shadow_collection_allocations (
      license_id, payment_id, sale_id, customer_id, method, amount, payment_total, cash_session_id, cash_movement_id
    ) values (
      p_sale.license_id, payment, p_sale.id, p_sale.customer_id, allocation->>'method',
      (allocation->>'amount')::numeric, (allocation->>'payment_total')::numeric,
      allocation->>'cash_session_id', allocation->>'cash_movement_id'
    );
  end loop;
end;
$evidence$;

revoke all on function private.pos_record_shadow_collection_evidence(public.pos_sales,jsonb)
  from public, anon, authenticated, service_role;

do $migration$
declare
  target regprocedure := 'public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb)'::regprocedure;
  definition text := pg_get_functiondef(target);
begin
  if md5(definition) is distinct from '1eb3c4aa9a1b353da79517e1ea16769b'
    or (select pg_get_userbyid(proowner) from pg_proc where oid = target) is distinct from 'postgres'
    or not has_function_privilege('anon', target, 'EXECUTE')
    or not has_function_privilege('authenticated', target, 'EXECUTE')
    or has_function_privilege('service_role', target, 'EXECUTE') then
    raise exception 'LOY_FINAL_SHADOW_DEFINITION_DRIFT';
  end if;

  definition := replace(definition,
    $old$or p_event->>'version' is distinct from '2'$old$,
    $new$or (p_event->>'version' is distinct from '2'
       and (p_event->>'version' is distinct from '3' or kind is distinct from 'cancel'))$new$);
  definition := replace(definition,
    $old$'original_key', original_key, 'original_hash', original.request_hash);$old$,
    $new$'original_key', original_key, 'original_hash', original.request_hash, 'collection_evidence_version', 1);$new$);
  definition := replace(definition,
    $old$  if (select coalesce(sum((refund->>'amount')::numeric),0)$old$,
    $new$  if p_event->>'version' = '3' then
    perform private.pos_record_shadow_collection_evidence(saved, receipt);
  elsif (select coalesce(sum((refund->>'amount')::numeric),0)$new$);
  execute definition;
end;
$migration$;

commit;
