-- Patch only the reviewed FAR-COST-AUTHORITY-01 body. Keep owner, ACL and signature.
do $patch$
declare
  definition text;
  body_hash text;
  dimensions text := $predicate$
    jsonb_typeof(b.attributes) = 'object' and exists (
      select 1 from unnest(array['talla','color','modelo','marca']) as dim(k)
      where jsonb_typeof(b.attributes->k) in ('string','number')
        and nullif(btrim(b.attributes->>k), '') is not null
    )$predicate$;
begin
  select pg_get_functiondef(oid), md5(prosrc) into strict definition, body_hash
  from pg_proc where pronamespace = 'private'::regnamespace
    and proname = 'far_001_add_inventory_entry';
  if body_hash <> '18e2506129e269b58806b64b380a37ef' then
    raise exception 'Unexpected FAR receipt implementation, review before patching';
  end if;

  -- Older Apparel rows can predate rubro_context. PAO alone is never a dimension.
  definition := replace(definition, $old$    select exists (
      select 1 from public.pos_product_batches b where b.license_id = v_license_id and b.product_id = v_product.id
        and b.deleted_at is null and b.attributes is not null and b.attributes <> '{}'::jsonb
    ) into v_has_variants;$old$, $new$    v_has_variants := coalesce(
      v_product.metadata @> '{"hasVariants":true}'
      or v_product.metadata @> '{"configuration":{"hasVariants":true}}'
      or v_product.metadata #>> '{configuration,type}' = 'variant_parent'
      or v_product.metadata->>'configuration_type' = 'variant_parent'
      or v_product.metadata->>'configurationType' = 'variant_parent', false)
      or (coalesce(v_product.metadata->>'rubro_context', v_product.metadata->>'rubroContext',
                   case when p_pharmacy_receipt then 'farmacia' else 'apparel' end) = 'apparel'
          and exists (
            select 1 from public.pos_product_batches b
            where b.license_id = v_license_id and b.product_id = v_product.id
              and b.deleted_at is null and $new$ || dimensions || $new$
          ));$new$);
  definition := replace(definition,
    'v_batch.attributes is null or v_batch.attributes = ''{}''::jsonb',
    '(' || replace(dimensions, 'b.attributes', 'v_batch.attributes') || ') is not true');

  definition := replace(definition,
    $old$(v_batch.is_active is distinct from true or v_batch.status is distinct from 'active')$old$,
    $new$(
           nullif(btrim(v_batch.manufacturer_batch_id), '') is null
           or v_batch.expiry_date is null
           or (v_batch.expiry_date at time zone 'UTC')::date < current_date
           or ((
             v_batch.is_active and v_batch.status = 'active' and v_batch.track_stock
             and v_batch.stock >= 0 and v_batch.committed_stock between 0 and v_batch.stock
           ) or (
             not v_batch.is_active and v_batch.status = 'inactive'
             and v_batch.stock = 0 and v_batch.committed_stock = 0
             and v_batch.active_stock_status = 0
           )) is not true
         )$new$);
  -- The manager disables tracking at zero. Normalize JSON null before parent projection.
  definition := replace(definition,
    'set stock = v_new_batch_stock, cost =',
    $new$set stock = v_new_batch_stock,
        track_stock = case when p_pharmacy_receipt then true else track_stock end,
        attributes = case when p_pharmacy_receipt then nullif(attributes, 'null'::jsonb) else attributes end,
        cost =$new$);
  execute definition;

  -- The deferred FAR-001 increase trigger still requires a matching documented movement.
  select pg_get_functiondef(oid), md5(prosrc) into strict definition, body_hash
  from pg_proc where pronamespace = 'private'::regnamespace
    and proname = 'far_001_guard_pharmacy_batch_identity';
  if body_hash <> '1d7f2db090c853bdcf953a2f9a6f450a' then
    raise exception 'Unexpected FAR identity guard, review before patching';
  end if;
  execute replace(definition,
    $old$and new.is_active is true and new.status = 'active')$old$,
    $new$and new.is_active is true and new.status = 'active'
          and (
            old.is_active is false and old.status = 'inactive' and old.deleted_at is null
            and old.stock = 0 and old.committed_stock = 0 and old.active_stock_status = 0
            and new.stock > 0 and new.committed_stock = 0 and new.track_stock
            and new.expiry_date = old.expiry_date and isfinite(old.expiry_date)
            and (old.expiry_date at time zone 'UTC')::date >= current_date
            and v_manufacturer is not null and new.manufacturer_batch_id = old.manufacturer_batch_id
            and exists (
              select 1 from public.pos_idempotency_keys k
              where k.license_id = new.license_id and k.idempotency_key = new.last_idempotency_key
                and k.operation_type = 'inventory.entry' and k.entity_id = new.product_id
                and k.status = 'processing'
            )
          ) is not true)$new$);

  -- Fail atomically if a replacement did not produce the tested bodies.
  if (select md5(prosrc) from pg_proc where pronamespace = 'private'::regnamespace
      and proname = 'far_001_add_inventory_entry') is distinct from 'fdb1841e72f53b7ea2f6b99b8d1fdfce'
    or (select md5(prosrc) from pg_proc where pronamespace = 'private'::regnamespace
      and proname = 'far_001_guard_pharmacy_batch_identity') is distinct from '597f8fc24973891524c49685bde59879' then
    raise exception 'Unexpected patched FAR definitions';
  end if;
end
$patch$;
