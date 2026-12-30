-- D04. Keep the reviewed D01 contract in one place for receipt and projection.
do $migration$
declare
  receipt text;
  start_at integer;
  end_at integer;
begin
  if (select md5(prosrc) from pg_proc where oid =
      'private.recalculate_pos_product_projection(uuid,text)'::regprocedure)
      is distinct from '98f6a595cab21ee208ce33c061cfbdab'
     or (select md5(prosrc) from pg_proc where oid =
      'private.far_cost_lot_evidence_v1(uuid,text,text,numeric,numeric)'::regprocedure)
      is distinct from 'b084bbc194fc2d9e2331dc088edf1d2e' then
    raise exception 'Review projection or FAR evidence drift before applying D04';
  end if;
  select pg_get_functiondef(oid) into strict receipt from pg_proc
    where pronamespace='private'::regnamespace and proname='far_001_add_inventory_entry'
      and md5(prosrc)='fdb1841e72f53b7ea2f6b99b8d1fdfce';

  start_at := strpos(receipt, '    v_has_variants :=');
  end_at := strpos(receipt, '    if v_has_variants and nullif');
  if start_at = 0 or end_at <= start_at then raise exception 'D01 predicate missing'; end if;
  receipt := overlay(receipt placing
    E'    v_has_variants := private.pos_requires_commercial_variant(v_product,p_pharmacy_receipt);\n'
    from start_at for end_at-start_at);

  -- FAR needs the current movement in the ledger before evaluating lot evidence.
  -- Use the same locked physical sum for the movement and project only once.
  receipt := replace(receipt, $old$    v_saved_product := private.recalculate_pos_product_projection(v_license_id, v_product.id);
    v_new_stock := v_saved_product.stock;$old$,
    $new$    if v_receipt_cost is not null then
      select greatest(coalesce(sum(b.stock),0),0) into v_new_stock
      from public.pos_product_batches b
      where b.license_id=v_license_id and b.product_id=v_product.id
        and b.is_active and b.status='active' and b.deleted_at is null;
    else
      v_saved_product := private.recalculate_pos_product_projection(v_license_id, v_product.id);
      v_new_stock := v_saved_product.stock;
    end if;$new$);
  receipt := replace(receipt, '  v_event := private.record_pos_sync_event(',
    $new$  if v_receipt_cost is not null then
    v_saved_product := private.recalculate_pos_product_projection(v_license_id, v_product.id);
    if v_saved_product.stock is distinct from v_new_stock then
      raise exception 'INVENTORY_RECEIPT_PROJECTION_MISMATCH';
    end if;
  end if;
  v_event := private.record_pos_sync_event($new$);
  execute receipt;
end;
$migration$;

create function private.pos_requires_commercial_variant(p public.pos_products, medicine boolean)
returns boolean language sql stable set search_path = '' as $$
  select coalesce(
    p.metadata @> '{"hasVariants":true}'
    or p.metadata @> '{"configuration":{"hasVariants":true}}'
    or p.metadata #>> '{configuration,type}' = 'variant_parent'
    or p.metadata->>'configuration_type' = 'variant_parent'
    or p.metadata->>'configurationType' = 'variant_parent', false)
    or (coalesce(p.metadata->>'rubro_context', p.metadata->>'rubroContext',
                 case when medicine then 'farmacia' else 'apparel' end) = 'apparel'
        and exists (
          select 1 from public.pos_product_batches b
          where b.license_id=p.license_id and b.product_id=p.id and b.deleted_at is null
            and jsonb_typeof(b.attributes)='object' and exists (
              select 1 from unnest(array['talla','color','modelo','marca']) dim(k)
              where jsonb_typeof(b.attributes->k) in ('string','number')
                and nullif(btrim(b.attributes->>k),'') is not null
            )
        ));
$$;
revoke all on function private.pos_requires_commercial_variant(public.pos_products,boolean)
  from public, anon, authenticated, service_role;

create or replace function private.recalculate_pos_product_projection(p_license_id uuid, p_product_id text)
returns public.pos_products
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_product public.pos_products;
  v_total_stock numeric := 0;
  v_total_committed numeric := 0;
  v_total_value numeric := 0;
  v_pharmacy boolean;
  v_incomplete boolean;
  v_new_cost numeric;
begin
  select * into v_product
  from public.pos_products
  where license_id = p_license_id
    and id = p_product_id
  for update;

  if v_product.id is null then
    raise exception 'PRODUCT_NOT_FOUND' using errcode = 'P0001';
  end if;

  v_pharmacy := private.far001_financial_pharmacy(p_license_id);
  select
    coalesce(sum(case when b.is_active and b.status = 'active' and b.deleted_at is null then b.stock else 0 end), 0),
    coalesce(sum(case when b.deleted_at is null then b.committed_stock else 0 end), 0),
    coalesce(sum(case when b.is_active and b.status = 'active' and b.deleted_at is null then b.stock * b.cost else 0 end), 0),
    -- Operational fallback costs cannot certify unknown or heterogeneous lots.
    bool_or(case
      when not b.is_active or b.status <> 'active' or b.deleted_at is not null or b.stock <= 0 then false
      when v_pharmacy then coalesce(private.far_cost_lot_evidence_v1(
        b.license_id,b.product_id,b.id,b.stock,b.cost)->>'state','unknown') not in ('positive','zero_confirmed')
      else b.cost is null
    end)
  into v_total_stock, v_total_committed, v_total_value, v_incomplete
  from public.pos_product_batches b
  where b.license_id = p_license_id
    and b.product_id = p_product_id;

  v_new_cost := case
    when v_incomplete or private.pos_requires_commercial_variant(v_product,
      private.pharmacy_stage2_protected_product(p_license_id,p_product_id)) then v_product.cost
    when v_total_stock > 0 then round((v_total_value / v_total_stock)::numeric, 4)
    else v_product.cost
  end;

  update public.pos_products
  set stock = greatest(v_total_stock, 0),
      committed_stock = greatest(v_total_committed, 0),
      cost = greatest(coalesce(v_new_cost, cost), 0),
      active_stock_status = case when is_active and v_total_stock > 0 and deleted_at is null then 1 else 0 end,
      updated_at = now(),
      server_version = server_version + 1,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('projection_recalculated_at', now())
  where license_id = p_license_id
    and id = p_product_id
  returning * into v_product;

  return v_product;
end;
$$;
