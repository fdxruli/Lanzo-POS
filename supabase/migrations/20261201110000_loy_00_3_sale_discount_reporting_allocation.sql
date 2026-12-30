-- LOY-00.3: attribute a sale-wide discount to item-level profit rows without
-- rewriting sale or receipt snapshots. The existing line_total remains the
-- stored post-line-discount amount; attributed_line_total is additive.
-- CREATE OR REPLACE retains the inspected function's owner and grants.
begin;

do $migration$
declare
  definition text;
begin
  select replace(pg_get_functiondef(to_regprocedure('public.pos_get_sales_profit_report_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,text,text,integer,integer)')), chr(13), '')
    into definition;

  if md5(definition) is distinct from '3e290fc83b732eb81ce6ed0d406a5f32' then
    raise exception 'LOY003_DEFINITION_DRIFT: %', 'public.pos_get_sales_profit_report_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,text,text,integer,integer)';
  end if;

  definition := replace(definition,
    $before$  ), item_costs as ($before$,
    $after$  ), sale_discount_base as (
    select
      i.license_id,
      i.sale_id,
      i.id as sale_item_id,
      greatest(round(coalesce(i.line_total, 0) * 100)::bigint, 0) as line_total_cents,
      round(coalesce(i.discount_amount, 0) * 100)::bigint as line_discount_cents,
      s.discount_total,
      sum(round(coalesce(i.discount_amount, 0) * 100)::bigint)
        over (partition by i.license_id, i.sale_id) as sale_line_discount_cents,
      sum(greatest(round(coalesce(i.line_total, 0) * 100)::bigint, 0))
        over (partition by i.license_id, i.sale_id) as sale_line_total_cents,
      bool_and(i.line_total is not null and i.discount_amount is not null)
        over (partition by i.license_id, i.sale_id) as line_discount_evidence_complete
    from public.pos_sale_items i
    join net_sales s on s.license_id = i.license_id and s.id = i.sale_id
  ), sale_discount_pool as (
    select *,
      case
        when not line_discount_evidence_complete or discount_total is null or discount_total < 0 then null
        when round(discount_total * 100)::bigint < sale_line_discount_cents then null
        when round(discount_total * 100)::bigint - sale_line_discount_cents > sale_line_total_cents then null
        else round(discount_total * 100)::bigint - sale_line_discount_cents
      end as sale_discount_pool_cents
    from sale_discount_base
  ), sale_discount_raw_shares as (
    select *,
      case
        when sale_discount_pool_cents = 0 then 0::numeric
        when sale_line_total_cents > 0 then
          sale_discount_pool_cents::numeric * line_total_cents / sale_line_total_cents
        else null
      end as exact_share_cents
    from sale_discount_pool
  ), sale_discount_floors as (
    select *,
      floor(exact_share_cents) as share_floor_cents,
      exact_share_cents - floor(exact_share_cents) as share_remainder
    from sale_discount_raw_shares
  ), sale_discount_ranked as (
    select *,
      row_number() over (
        partition by license_id, sale_id
        order by share_remainder desc, sale_item_id asc
      ) as residual_order,
      sale_discount_pool_cents - sum(share_floor_cents) over (partition by license_id, sale_id) as residual_cents
    from sale_discount_floors
  ), sale_discount_attributed as (
    select
      license_id,
      sale_id,
      sale_item_id,
      case
        when sale_discount_pool_cents is null or exact_share_cents is null then null
        else share_floor_cents + case when residual_order <= residual_cents then 1 else 0 end
      end as allocated_discount_cents,
      case
        when sale_discount_pool_cents is null or exact_share_cents is null then null
        else (line_total_cents - share_floor_cents
          - case when residual_order <= residual_cents then 1 else 0 end)::numeric / 100
      end as attributed_line_total,
      case
        when sale_discount_pool_cents is null or exact_share_cents is null then 'unknown'
        when sale_discount_pool_cents = 0 then 'none'
        else 'allocated'
      end as discount_allocation_status
    from sale_discount_ranked
  ), item_costs as ($after$);

  definition := replace(definition,
    $before$           i.line_total,
           i.unit_cost,$before$,
    $after$           i.line_total,
           da.allocated_discount_cents::numeric / 100 as sale_discount_allocated,
           da.attributed_line_total,
           da.discount_allocation_status,
           i.unit_cost,$after$);

  definition := replace(definition,
    $before$    left join public.pos_products pr on pr.license_id = i.license_id and pr.id = i.product_id$before$,
    $after$    left join public.pos_products pr on pr.license_id = i.license_id and pr.id = i.product_id
    left join sale_discount_attributed da
      on da.license_id = i.license_id and da.sale_id = i.sale_id and da.sale_item_id = i.id$after$);

  definition := replace(definition,
    $before$count(*) filter (where cost_source = 'missing') > 0 then 'incomplete'$before$,
    $after$count(*) filter (where cost_source = 'missing' or discount_allocation_status = 'unknown') > 0 then 'incomplete'$after$);

  definition := replace(definition,
    $before$        'line_total', line_total,$before$,
    $after$        'line_total', line_total,
        'sale_discount_allocated', sale_discount_allocated,
        'attributed_line_total', attributed_line_total,
        'discount_allocation_status', discount_allocation_status,$after$);

  definition := replace(definition,
    $before$        'gross_profit', line_total - case when v_pharmacy then cogs else coalesce(cogs, 0) end,$before$,
    $after$        'gross_profit', case when discount_allocation_status = 'unknown' then null
          else attributed_line_total - case when v_pharmacy then cogs else coalesce(cogs, 0) end end,$after$);

  definition := replace(definition,
    $before$        'gross_margin_percent', case when v_pharmacy and cogs is null then null when line_total > 0 then round(((line_total - coalesce(cogs, 0)) / line_total) * 100, 2) else 0 end,$before$,
    $after$        'gross_margin_percent', case when discount_allocation_status = 'unknown' then null
          when v_pharmacy and cogs is null then null
          when attributed_line_total > 0 then round(((attributed_line_total - coalesce(cogs, 0)) / attributed_line_total) * 100, 2) else 0 end,$after$);

  definition := replace(definition,
    $before$        'profit_status', case when cost_source = 'inventory_movement' then 'definitive' when cost_source in ('sale_item_snapshot','inventory_receipt') then 'estimated' else 'incomplete' end$before$,
    $after$        'profit_status', case when discount_allocation_status = 'unknown' or cost_source = 'missing' then 'incomplete'
          when cost_source = 'inventory_movement' then 'definitive'
          when cost_source in ('sale_item_snapshot','inventory_receipt') then 'estimated' else 'incomplete' end$after$);

  if position('sale_discount_attributed as (' in definition) = 0
    or position('da.attributed_line_total' in definition) = 0
    or position('da.discount_allocation_status' in definition) = 0
    or position('sale_discount_allocated' in definition) = 0 then
    raise exception 'LOY003_PATCH_ANCHOR_MISSING: %', 'public.pos_get_sales_profit_report_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,text,text,integer,integer)';
  end if;

  if definition = pg_get_functiondef(to_regprocedure('public.pos_get_sales_profit_report_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,text,text,integer,integer)')) then
    raise exception 'LOY003_PATCH_NOOP: %', 'public.pos_get_sales_profit_report_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,text,text,integer,integer)';
  end if;

  execute definition;
end;
$migration$;

commit;
