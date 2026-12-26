-- STATS-BUSINESS-ONLY-02: one scoped PostgreSQL aggregation for Cloud sales
-- evolution and compact product/customer rankings. It returns aggregates only;
-- it does not change any sale or financial authority.
begin;

create or replace function public.pos_get_sales_final_business_insights_unlimited(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text default null,
  p_staff_session_token text default null,
  p_date_from timestamp with time zone default null,
  p_date_to timestamp with time zone default null,
  p_scope text default 'mine',
  p_staff_user_id uuid default null,
  p_device_id uuid default null,
  p_cash_session_id text default null,
  p_customer_id text default null,
  p_product_id text default null,
  p_category_id text default null,
  p_previous_date_from timestamp with time zone default null,
  p_previous_date_to timestamp with time zone default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_range jsonb;
  v_previous_range jsonb;
  v_from timestamp with time zone;
  v_to timestamp with time zone;
  v_previous_from timestamp with time zone;
  v_previous_to timestamp with time zone;
  v_scope text := lower(coalesce(nullif(p_scope, ''), 'mine'));
  v_staff_filter uuid;
  v_own_staff uuid;
  v_context_device_id uuid;
  v_business_timezone text;
  v_current_days integer;
  v_previous_days integer;
  v_current_period jsonb;
  v_previous_period jsonb;
  v_daily jsonb;
  v_products_by_quantity jsonb;
  v_products_by_revenue jsonb;
  v_top_customers jsonb;
  v_product_coverage jsonb;
  v_customer_coverage jsonb;
begin
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token
  );
  perform private.assert_cloud_sales_reports_final_enabled(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_own_staff := nullif(v_context->>'staff_user_id', '')::uuid;
  v_context_device_id := nullif(v_context->>'device_id', '')::uuid;
  v_staff_filter := private.sales_final_scope_staff_filter(v_context, v_scope, p_staff_user_id);
  v_business_timezone := private.pos_cad_business_timezone(v_license_id);

  if p_date_from is null or p_date_to is null
     or p_previous_date_from is null or p_previous_date_to is null then
    raise exception 'REPORT_COMPARISON_RANGE_REQUIRED' using errcode = 'P0001';
  end if;
  v_range := private.reports_date_range(p_date_from, p_date_to);
  v_previous_range := private.reports_date_range(p_previous_date_from, p_previous_date_to);
  v_from := (v_range->>'date_from')::timestamp with time zone;
  v_to := (v_range->>'date_to')::timestamp with time zone;
  v_previous_from := (v_previous_range->>'date_from')::timestamp with time zone;
  v_previous_to := (v_previous_range->>'date_to')::timestamp with time zone;

  if (v_from at time zone v_business_timezone)::time <> time '00:00:00'
     or (v_to at time zone v_business_timezone)::time <> time '00:00:00'
     or (v_previous_from at time zone v_business_timezone)::time <> time '00:00:00'
     or (v_previous_to at time zone v_business_timezone)::time <> time '00:00:00' then
    raise exception 'REPORT_RANGE_NOT_ALIGNED_TO_BUSINESS_DAYS' using errcode = 'P0001';
  end if;

  v_current_days := (v_to at time zone v_business_timezone)::date
    - (v_from at time zone v_business_timezone)::date;
  v_previous_days := (v_previous_to at time zone v_business_timezone)::date
    - (v_previous_from at time zone v_business_timezone)::date;
  if v_current_days <= 0 or v_current_days <> v_previous_days or v_previous_to <> v_from then
    raise exception 'REPORT_COMPARISON_RANGE_MISMATCH' using errcode = 'P0001';
  end if;

  with scoped_sales as materialized (
    select s.*,
      case when s.sold_at >= v_from and s.sold_at < v_to then 'current' else 'previous' end as period_key
    from public.pos_sales s
    where s.license_id = v_license_id
      and s.deleted_at is null
      and s.source_mode = 'cloud_committed'
      and s.status = 'closed'
      and s.cancelled_at is null
      and ((s.sold_at >= v_from and s.sold_at < v_to)
        or (s.sold_at >= v_previous_from and s.sold_at < v_previous_to))
      and (v_staff_filter is null or s.staff_user_id = v_staff_filter)
      and (p_device_id is null or s.device_id = p_device_id)
      and (v_scope not in ('mine', 'self') or v_own_staff is not null or s.device_id = v_context_device_id)
      and (p_cash_session_id is null or s.cash_session_id = p_cash_session_id)
      and (p_customer_id is null or s.customer_id = p_customer_id)
      and (p_product_id is null or exists (
        select 1 from public.pos_sale_items i
        where i.license_id = s.license_id and i.sale_id = s.id and i.product_id = p_product_id
      ))
      and (p_category_id is null or exists (
        select 1 from public.pos_sale_items i
        where i.license_id = s.license_id and i.sale_id = s.id and i.category_id = p_category_id
      ))
  ), current_sales as materialized (
    select * from scoped_sales where period_key = 'current'
  ), previous_sales as materialized (
    select * from scoped_sales where period_key = 'previous'
  ), current_summary as (
    select coalesce(round(sum(s.total), 2), 0) as net_sales_total, count(*)::integer as sales_count,
      count(*) filter (where s.total is null or s.total < 0)::integer as unknown_amount_sales
    from current_sales s
  ), previous_summary as (
    select coalesce(round(sum(s.total), 2), 0) as net_sales_total, count(*)::integer as sales_count,
      count(*) filter (where s.total is null or s.total < 0)::integer as unknown_amount_sales
    from previous_sales s
  ), daily_summary as (
    select (d.day_start_local)::date as day,
      coalesce(round(sum(s.total), 2), 0) as net_sales_total,
      count(s.id)::integer as sales_count,
      count(s.id) filter (where s.total is null or s.total < 0)::integer as unknown_amount_sales
    from generate_series(
      (v_from at time zone v_business_timezone)::date::timestamp,
      (v_to at time zone v_business_timezone)::date::timestamp - interval '1 day',
      interval '1 day'
    ) d(day_start_local)
    left join current_sales s
      on (s.sold_at at time zone v_business_timezone) >= d.day_start_local
     and (s.sold_at at time zone v_business_timezone) < d.day_start_local + interval '1 day'
    group by d.day_start_local
  ), item_base as (
    select
      s.id as sale_id,
      s.sold_at,
      s.discount_total,
      round(s.total * 100) as historical_cents,
      i.id as sale_item_id,
      nullif(btrim(i.product_id), '') as product_id,
      nullif(btrim(coalesce(i.metadata->>'variant_id', i.metadata->>'variantId', i.metadata->'variant'->>'id')), '') as variant_id,
      nullif(btrim(i.product_name), '') as product_name,
      i.quantity,
      greatest(round(i.line_total * 100)::bigint, 0) as line_total_cents,
      round(i.discount_amount * 100)::bigint as line_discount_cents,
      sum(round(i.discount_amount * 100)::bigint) over (partition by s.id) as sale_line_discount_cents,
      sum(greatest(round(i.line_total * 100)::bigint, 0)) over (partition by s.id) as sale_line_total_cents,
      bool_and(i.line_total is not null and i.line_total >= 0 and i.discount_amount is not null and i.discount_amount >= 0) over (partition by s.id) as line_discount_evidence_complete
    from current_sales s
    join public.pos_sale_items i on i.license_id = s.license_id and i.sale_id = s.id
  ), sale_discount_pool as (
    select *,
      case
        when not line_discount_evidence_complete or discount_total is null or discount_total < 0 then null
        when round(discount_total * 100)::bigint < sale_line_discount_cents then null
        when round(discount_total * 100)::bigint - sale_line_discount_cents > sale_line_total_cents then null
        else round(discount_total * 100)::bigint - sale_line_discount_cents
      end as sale_discount_pool_cents
    from item_base
  ), sale_discount_shares as (
    select *,
      case
        when sale_discount_pool_cents = 0 then 0::numeric
        when sale_line_total_cents > 0 then sale_discount_pool_cents::numeric * line_total_cents / sale_line_total_cents
        else null
      end as exact_share_cents
    from sale_discount_pool
  ), sale_discount_floors as (
    select *, floor(exact_share_cents) as share_floor_cents,
      exact_share_cents - floor(exact_share_cents) as share_remainder
    from sale_discount_shares
  ), sale_discount_ranked as (
    select *,
      row_number() over (partition by sale_id order by share_remainder desc, sale_item_id asc) as residual_order,
      sale_discount_pool_cents - sum(share_floor_cents) over (partition by sale_id) as residual_cents
    from sale_discount_floors
  ), allocated_items as (
    select *,
      case when sale_discount_pool_cents is null or exact_share_cents is null then null
        else line_total_cents - share_floor_cents
          - case when residual_order <= residual_cents then 1 else 0 end
      end as allocated_cents
    from sale_discount_ranked
  ), attributed_items as (
    -- Never compensate a short receipt with another sale or an inferred fee.
    select *,
      case when bool_and(allocated_cents is not null) over receipt
             and sum(allocated_cents) over receipt = historical_cents
        then allocated_cents end as attributed_line_cents
    from allocated_items
    window receipt as (partition by sale_id)
  ), product_aggregates as (
    select product_id, variant_id,
      (array_agg(product_name order by sold_at desc, sale_item_id desc))[1] as product_name,
      sum(quantity) filter (where quantity > 0) as known_quantity,
      bool_and(quantity is not null and quantity > 0) as quantity_complete,
      bool_and(attributed_line_cents is not null) as revenue_complete,
      sum(attributed_line_cents) filter (where attributed_line_cents is not null) as known_revenue_cents
    from attributed_items
    group by product_id, variant_id
  ), product_sale_coverage as (
    select s.id as sale_id, count(i.sale_item_id) as item_count,
      bool_or(i.attributed_line_cents is null) as has_unknown_revenue
    from current_sales s
    left join attributed_items i on i.sale_id = s.id
    group by s.id
  ), product_coverage_summary as (
    select
      count(*) filter (where item_count = 0)::integer as sales_without_items,
      count(*) filter (where item_count = 0 or coalesce(has_unknown_revenue, false))::integer as unknown_revenue_sales,
      (select count(*)::integer from attributed_items where product_id is null) as unidentified_product_lines,
      (select count(*)::integer from attributed_items where product_name is null) as missing_product_name_lines,
      (select count(*)::integer from attributed_items where quantity is null or quantity <= 0) as unknown_quantity_lines
    from product_sale_coverage
  ), product_rows_by_quantity as (
    select product_id, variant_id, product_name, known_quantity as quantity,
      case when revenue_complete then known_revenue_cents::numeric / 100 else null end as net_sales_total
    from product_aggregates
    where product_id is not null and product_name is not null and quantity_complete and known_quantity is not null
  ), product_rows_by_revenue as (
    select product_id, variant_id, product_name,
      case when quantity_complete then known_quantity end as quantity,
      known_revenue_cents::numeric / 100 as net_sales_total
    from product_aggregates
    where product_id is not null and product_name is not null
      and revenue_complete and known_revenue_cents is not null
  ), customer_identities as (
    select c.id, count(*)::integer as identity_count,
      min(nullif(btrim(c.name), '')) as customer_name
    from public.pos_customers c
    where c.license_id = v_license_id and c.deleted_at is null
    group by c.id
  ), customer_sales as (
    select s.id as sale_id, s.customer_id, s.customer_name as sale_customer_name, s.total,
      c.identity_count, c.customer_name,
      (lower(coalesce(s.customer_id, '')) = 'general'
        or lower(btrim(coalesce(c.customer_name, s.customer_name, ''))) in
          ('cliente general', 'publico general', 'público general')) as is_walk_in
    from current_sales s
    left join customer_identities c on c.id = s.customer_id
  ), customer_aggregates as (
    select customer_id, customer_name,
      count(*)::integer as purchases,
      count(*) filter (where total is not null and total >= 0)::integer as known_amount_purchases,
      count(*) filter (where total is null or total < 0)::integer as unknown_amount_sales,
      case when count(*) filter (where total is not null and total >= 0) = 0 then null
        else round(sum(total) filter (where total is not null and total >= 0), 2)
      end as net_sales_total
    from customer_sales
    where identity_count = 1 and customer_name is not null and not is_walk_in
    group by customer_id, customer_name
  ), customer_coverage_summary as (
    select
      count(*) filter (where not is_walk_in and (customer_id is null or btrim(customer_id) = '' or identity_count is null))::integer as unknown_customer_sales,
      count(*) filter (where not is_walk_in and identity_count > 1)::integer as ambiguous_customer_sales,
      count(*) filter (where not is_walk_in and identity_count = 1 and customer_name is null)::integer as unnamed_customer_sales,
      count(*) filter (where not is_walk_in and identity_count = 1 and customer_name is not null
        and (total is null or total < 0))::integer as unknown_amount_sales
    from customer_sales
  )
  select
    (select jsonb_build_object(
      'net_sales_total', net_sales_total,
      'sales_count', sales_count,
      'unknown_amount_sales', unknown_amount_sales,
      'daily', coalesce((select jsonb_agg(jsonb_build_object(
        'period', day, 'net_sales_total', net_sales_total, 'sales_count', sales_count,
        'unknown_amount_sales', unknown_amount_sales
      ) order by day) from daily_summary), '[]'::jsonb)
    ) from current_summary),
    (select jsonb_build_object('net_sales_total', net_sales_total, 'sales_count', sales_count,
        'unknown_amount_sales', unknown_amount_sales)
      from previous_summary),
    coalesce((select jsonb_agg(to_jsonb(rows) order by rows.quantity desc, rows.product_id, rows.variant_id)
      from (select product_id, variant_id, product_name, quantity, net_sales_total
        from product_rows_by_quantity order by quantity desc, product_id, variant_id nulls first limit 5) rows), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(rows) order by rows.net_sales_total desc, rows.product_id, rows.variant_id)
      from (select product_id, variant_id, product_name, quantity, net_sales_total
        from product_rows_by_revenue order by net_sales_total desc, product_id, variant_id nulls first limit 5) rows), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(rows) order by rows.net_sales_total desc, rows.customer_id)
      from (select customer_id, customer_name, purchases, known_amount_purchases,
          unknown_amount_sales, net_sales_total
        from customer_aggregates where net_sales_total is not null
        order by net_sales_total desc, customer_id limit 5) rows), '[]'::jsonb),
    (select jsonb_build_object(
      'complete_for_quantity', sales_without_items = 0 and unidentified_product_lines = 0
        and missing_product_name_lines = 0 and unknown_quantity_lines = 0,
      'complete_for_revenue', sales_without_items = 0 and unknown_revenue_sales = 0
        and unidentified_product_lines = 0 and missing_product_name_lines = 0,
      'sales_without_items', sales_without_items,
      'unknown_revenue_sales', unknown_revenue_sales,
      'unidentified_product_lines', unidentified_product_lines,
      'missing_product_name_lines', missing_product_name_lines,
      'unknown_quantity_lines', unknown_quantity_lines
    ) from product_coverage_summary),
    (select jsonb_build_object(
      'complete', unknown_customer_sales = 0 and ambiguous_customer_sales = 0
        and unnamed_customer_sales = 0 and unknown_amount_sales = 0,
      'unknown_customer_sales', unknown_customer_sales + unnamed_customer_sales,
      'ambiguous_customer_sales', ambiguous_customer_sales,
      'unknown_amount_sales', unknown_amount_sales
    ) from customer_coverage_summary)
  into v_current_period, v_previous_period, v_products_by_quantity, v_products_by_revenue,
       v_top_customers, v_product_coverage, v_customer_coverage;

  return jsonb_build_object(
    'success', true,
    'generated_at', statement_timestamp(),
    'date_range', v_range,
    'previous_date_range', v_previous_range,
    'scope', v_scope,
    'current_period', v_current_period,
    'previous_period', v_previous_period,
    'rankings', jsonb_build_object(
      'products_by_quantity', v_products_by_quantity,
      'products_by_revenue', v_products_by_revenue,
      'product_coverage', v_product_coverage,
      'top_customers', v_top_customers,
      'customer_coverage', v_customer_coverage
    ),
    'source', private.sales_final_source_metadata(null, false)
  );
end;
$function$;

create or replace function public.pos_get_sales_final_business_insights(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text default null,
  p_staff_session_token text default null,
  p_date_from timestamp with time zone default null,
  p_date_to timestamp with time zone default null,
  p_scope text default 'mine',
  p_staff_user_id uuid default null,
  p_device_id uuid default null,
  p_cash_session_id text default null,
  p_customer_id text default null,
  p_product_id text default null,
  p_category_id text default null,
  p_previous_date_from timestamp with time zone default null,
  p_previous_date_to timestamp with time zone default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_rate_limit jsonb;
begin
  v_rate_limit := public.enforce_pos_rpc_rate_limit_v2(
    p_license_key := p_license_key,
    p_device_fingerprint := p_device_fingerprint,
    p_staff_session_token := p_staff_session_token,
    p_rpc_name := 'pos_get_sales_final_business_insights',
    p_scope := 'POS_READ_HEAVY',
    p_max_attempts := 60,
    p_window_seconds := 600,
    p_block_seconds := 300,
    p_code := 'REPORT_RATE_LIMITED',
    p_metadata := '{}'::jsonb
  );

  if coalesce((v_rate_limit->>'allowed')::boolean, false) is false then
    return public.build_pos_rpc_rate_limited_response(v_rate_limit)::jsonb;
  end if;

  return public.pos_get_sales_final_business_insights_unlimited(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    p_date_from, p_date_to, p_scope, p_staff_user_id, p_device_id, p_cash_session_id,
    p_customer_id, p_product_id, p_category_id, p_previous_date_from, p_previous_date_to
  )::jsonb;
end;
$function$;

revoke all on function public.pos_get_sales_final_business_insights_unlimited(
  text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz
) from public, anon, authenticated, service_role;
revoke all on function public.pos_get_sales_final_business_insights(
  text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz
) from public, anon, authenticated, service_role;
grant execute on function public.pos_get_sales_final_business_insights(
  text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,timestamptz,timestamptz
) to anon, authenticated, service_role;

commit;
