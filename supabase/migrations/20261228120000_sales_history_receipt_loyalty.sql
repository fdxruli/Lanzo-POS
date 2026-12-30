-- Preserve the deployed v2 signature, ACL, security settings and authorized page.
-- FIN01 records processed zeroes without creating an earn entry.
begin;
do $migration$
declare
  definition text := pg_catalog.pg_get_functiondef(
    'public.pos_get_sales_final_history_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text)'::regprocedure);
  projection text := 'end
      order by ordinal';
  sale_join text := 'and s.id = history_row.row_data->>''id''';
  anchor text;
begin
  definition := replace(definition, E'\r\n', E'\n');
  foreach anchor in array array[projection, sale_join, 'public.pos_get_sales_final_history_unlimited_v2(']
  loop
    if length(definition) - length(replace(definition, anchor, '')) <> length(anchor) then
      raise exception 'SALES_HISTORY_RECEIPT_V2_ANCHOR_CHANGED';
    end if;
  end loop;
  if strpos(definition, sale_join || ';') = 0 then
    raise exception 'SALES_HISTORY_RECEIPT_V2_ANCHOR_CHANGED';
  end if;
  definition := replace(definition, projection, $fields$end || case
        when reward.state is null then '{}'::jsonb
        when reward.state = 'conflict' then jsonb_build_object('loyalty_reward_status', 'conflict')
        else jsonb_build_object('loyalty_reward_status', reward.state,
          'loyalty_earned_amount', coalesce(entries.amount, 0)::text)
      end
      order by ordinal$fields$);
  execute replace(definition, sale_join, sale_join || $joins$
  -- Unique (license_id, legacy_idempotency_key), including on FIN01 replay.
  left join public.pos_financial_operations o
    on o.license_id = s.license_id and o.legacy_idempotency_key = s.idempotency_key
   and o.operation_type in ('sale.cashier', 'sale.cashier_inventory')
   and o.status = 'completed' and o.response_payload->>'success' = 'true'
   and o.response_payload #>> '{loyalty,status}' = 'processed'
  cross join lateral (
    select count(*) filter (where e.event_type = 'earn') as earns,
      max(e.amount) filter (where e.event_type = 'earn') as amount,
      bool_and(e.operation_key = o.idempotency_key and e.request_hash = o.request_hash
        and e.idempotency_key = 'fin01:' || o.idempotency_key || ':earn'
        and a.customer_id = s.customer_id) filter (where e.event_type = 'earn') as verified,
      count(*) filter (where e.event_type = 'issuance_reversal') as reversals,
      max(e.id::text) filter (where e.event_type = 'earn') as earn_id,
      max(e.reference_entry_id::text) filter (where e.event_type = 'issuance_reversal') as reversed_id,
      max(e.amount) filter (where e.event_type = 'issuance_reversal') as reversed_amount
    from private.pos_loyalty_entries e
    join private.pos_loyalty_accounts a on a.license_id = e.license_id and a.id = e.account_id
    where e.license_id = s.license_id and e.source_sale_id = s.id
      and e.event_type in ('earn', 'issuance_reversal')
  ) entries
  cross join lateral (
    select case
      when o.id is null and entries.earns = 0 and entries.reversals = 0 then null
      when o.id is null or o.canonical_request #>> '{sale,id}' is distinct from s.id
        or o.canonical_request #>> '{sale,customer_id}' is distinct from s.customer_id
        or s.customer_id is null
        or coalesce(o.response_payload #>> '{sale,id}', o.response_payload #>> '{sale,local_sale_id}',
                    o.response_payload->>'sale_id') is distinct from s.id
        or o.response_payload #> '{loyalty,earned_amount}' is distinct from to_jsonb(coalesce(entries.amount, 0))
        then 'conflict'
      when entries.earns = 0 and entries.reversals = 0 then 'zero'
      when entries.earns <> 1 or entries.verified is not true then 'conflict'
      when entries.reversals = 0 then 'credited'
      when entries.reversals = 1 and entries.reversed_id = entries.earn_id
        and entries.reversed_amount = entries.amount then 'reversed'
      else 'conflict'
    end as state
  ) reward$joins$);
end;
$migration$;
commit;
