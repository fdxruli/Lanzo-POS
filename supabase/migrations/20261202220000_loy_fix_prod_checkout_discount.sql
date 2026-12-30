do $migration$
declare
  v_normalizer text := pg_get_functiondef('private.r2b_normalize_discount_v1(jsonb,numeric,text)'::regprocedure);
  v_missing_reason text := $old$raise exception 'DISCOUNT_REASON_REQUIRED' using errcode = 'P0001';$old$;
  v_reason_rollback text := $new$raise exception 'DISCOUNT_REASON_REQUIRED'
      using errcode = 'P0001', detail = 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1';$new$;
  v_definition text := pg_get_functiondef(
    'private.r2b_authorize_sale_financial_request_v1(text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text)'::regprocedure
  );
  v_legacy_fallback text := $old$    if v_raw_sale_discount is null or jsonb_typeof(v_raw_sale_discount) = 'null' then
      v_incoming_sale_value := private.pos_sale_jsonb_numeric(v_sale, array['discount_total','discountTotal'], null);$old$;
  v_line_aware_fallback text := $new$    -- Legacy payloads can use the aggregate as a sale discount when no line
    -- discount was applied. Otherwise the aggregate is checked below against
    -- the sum of the authoritative line and explicit sale discounts.
    if (v_raw_sale_discount is null or jsonb_typeof(v_raw_sale_discount) = 'null')
       and v_line_discount_total = 0 then
      v_incoming_sale_value := private.pos_sale_jsonb_numeric(v_sale, array['discount_total','discountTotal'], null);$new$;
begin
  if md5(v_definition) <> 'ea4613c3468a7b879da8ae3fef8cf71c'
     or strpos(v_definition, v_legacy_fallback) = 0 then
    raise exception 'LOY_FIX_PROD_CHECKOUT_DISCOUNT_DEFINITION_DRIFT';
  end if;

  if md5(v_normalizer) <> 'a9f1b18031e1c44efa86271834ac0a3c'
     or cardinality(string_to_array(v_normalizer, v_missing_reason)) is distinct from 2 then
    raise exception 'LOY_FIX_PROD_DISCOUNT_NORMALIZER_DEFINITION_DRIFT';
  end if;

  -- The normalization rejection aborts the FIN01 RPC transaction, including
  -- its reservation. Completed attempts return their receipt before entering
  -- this writer. The client may accept this only for the first dispatch.
  perform set_config('lock_timeout', '5s', true);
  execute replace(v_normalizer, v_missing_reason, v_reason_rollback);
  execute replace(v_definition, v_legacy_fallback, v_line_aware_fallback);
end;
$migration$;

do $history$
declare
  v_definition text := pg_get_functiondef(
    'public.pos_get_sales_final_history_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer)'::regprocedure
  );
  v_item_counts text := $old$            count(*)::integer as items_count,
            coalesce(sum(i.quantity), 0) as items_quantity$old$;
  v_item_snapshot text := $new$            count(*)::integer as items_count,
            coalesce(sum(i.quantity), 0) as items_quantity,
            jsonb_agg(jsonb_build_object(
              'id', i.id,
              'product_name', i.product_name,
              'quantity', i.quantity,
              'line_total', i.line_total,
              'discount_amount', i.discount_amount
            ) order by i.id) as items$new$;
  v_items_field text := $old$            'items_count', coalesce(it.items_count, 0),$old$;
  v_items_output text := $new$            'items_count', coalesce(it.items_count, 0),
            'items', coalesce(it.items, '[]'::jsonb),$new$;
  v_payment_amount text := $old$                'amount', p.amount,$old$;
  v_payment_snapshot text := $new$                'amount', p.amount,
                'received_amount', p.received_amount,
                'change_amount', p.change_amount,$new$;
begin
  if md5(v_definition) <> '7d523fe112923a1f9ef90b07d630cceb'
     or cardinality(string_to_array(v_definition, v_item_counts)) is distinct from 2
     or cardinality(string_to_array(v_definition, v_items_field)) is distinct from 2
     or cardinality(string_to_array(v_definition, v_payment_amount)) is distinct from 2 then
    raise exception 'LOY_FIX_PROD_SALE_HISTORY_DEFINITION_DRIFT';
  end if;

  perform set_config('lock_timeout', '5s', true);
  v_definition := replace(v_definition, v_item_counts, v_item_snapshot);
  v_definition := replace(v_definition, v_items_field, v_items_output);
  execute replace(v_definition, v_payment_amount, v_payment_snapshot);
end;
$history$;

-- Null means the publication does not use the strict pharmacy lot contract.
create function private.loy_store_pharmacy_sellable_stock(
  p_product public.ecommerce_published_products
) returns numeric
language sql stable set search_path = ''
as $stock$
  select case when p.deleted_at is not null or p.is_active is not true then 0 else (
    select coalesce(sum(b.stock - b.committed_stock), 0)
    from public.pos_product_batches b
    where b.license_id = p.license_id and b.product_id = p.id
      and b.deleted_at is null and b.is_active is true
      and b.status = 'active' and b.track_stock is true
      and b.stock > b.committed_stock
      -- Match Farmacia sale authority; an alert target is not an expiry date.
      and isfinite(b.expiry_date)
      and (b.expiry_date at time zone 'UTC')::date >= current_date
  ) end
  from public.pos_products p
  where p.license_id = p_product.license_id
    and p.id = coalesce(p_product.product_id, p_product.local_product_ref)
    and p.track_stock is true and private.product_uses_batches(p)
    and p.expiration_mode in ('STRICT', 'SHELF_LIFE')
    and exists (
      select 1 from public.business_profiles bp
      where bp.license_id = p.license_id and 'farmacia' = any(bp.business_type)
    );
$stock$;

revoke all on function private.loy_store_pharmacy_sellable_stock(public.ecommerce_published_products)
  from public, anon, authenticated, service_role;

do $store$
declare
  v_public text := pg_get_functiondef(
    'private.ecommerce_product_publicly_available(public.ecommerce_published_products)'::regprocedure
  );
  v_order text := pg_get_functiondef('public.ecommerce_create_order(text,jsonb,jsonb,text)'::regprocedure);
  v_public_anchor text := '  if p_product.requires_configuration is not true then';
  v_public_check text := $check$  if private.loy_store_pharmacy_sellable_stock(p_product) <= 0 then return false; end if;
$check$;
  v_order_anchor text := '  v_base_unit_price:=round(v_product.price::numeric,2);';
  v_order_check text := $check$  if private.loy_store_pharmacy_sellable_stock(v_product) < v_quantity + (
    select coalesce(sum((line->>'quantity')::numeric), 0)
    from jsonb_array_elements(v_public_items) as line
    where line->>'productId' = v_product.id::text
  ) then
    return private.ecommerce_public_error('ECOMMERCE_PRODUCT_UNAVAILABLE');
  end if;
$check$;
begin
  if md5(v_public) <> '89c9e03a45a76134edf16dda89c59e86'
     or md5(v_order) <> 'f77a9d6df1bbd88a2d421d1d9c81e869'
     or cardinality(string_to_array(v_public, v_public_anchor)) is distinct from 2
     or cardinality(string_to_array(v_order, v_order_anchor)) is distinct from 2 then
    raise exception 'LOY_FIX_PROD_STORE_AVAILABILITY_DEFINITION_DRIFT';
  end if;

  perform set_config('lock_timeout', '5s', true);
  execute replace(v_public, v_public_anchor, v_public_check || v_public_anchor);
  execute replace(v_order, v_order_anchor, v_order_check || v_order_anchor);
end;
$store$;
