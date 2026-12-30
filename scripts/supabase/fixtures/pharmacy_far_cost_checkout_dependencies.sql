-- Disposable fixture: actual checkout functions are installed by the candidate migration.
-- Auth, calendar, sync/audit side effects are fixture boundaries.
create table public.pos_sales (id text, license_id uuid, inventory_effect_status text, updated_at timestamptz, server_version bigint default 1, metadata jsonb default '{}', primary key(license_id,id));
create function private.record_pos_sale_audit_event(uuid,text,text,uuid,uuid,text,jsonb) returns void language plpgsql as $$ begin return; end $$;
create function private.pos_cad6_shelf_life_expired_for_sale(public.pos_products) returns boolean language sql as $$ select false $$;
create function private.pos_cad6_product_shelf_life_target_date(public.pos_products) returns date language sql as $$ select null::date $$;
create function private.is_pos_batch_expired_for_sale(timestamptz,uuid) returns boolean language sql as $$ select $1::date < current_date $$;
create function private.audit_pos_inventory_block(uuid,text,text,jsonb) returns jsonb language sql as $$ select $4 $$;
create table public.pos_layaway_inventory_reservations (id text,license_id uuid,layaway_id text,product_id text,batch_id text,item_index integer,status text,quantity numeric,unit_cost numeric,consumed_at timestamptz,server_version integer,idempotency_key text,metadata jsonb);
CREATE OR REPLACE FUNCTION private.pos_sale_jsonb_text(p_payload jsonb, p_keys text[], p_default text DEFAULT NULL::text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_key text;
  v_value text;
begin
  foreach v_key in array p_keys loop
    v_value := nullif(btrim(coalesce(p_payload->>v_key, '')), '');
    if v_value is not null then
      return v_value;
    end if;
  end loop;

  return p_default;
end;
$function$;

CREATE OR REPLACE FUNCTION private.pos_sale_jsonb_numeric(p_payload jsonb, p_keys text[], p_default numeric DEFAULT 0)
 RETURNS numeric
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_key text;
  v_value text;
begin
  foreach v_key in array p_keys loop
    v_value := nullif(btrim(coalesce(p_payload->>v_key, '')), '');
    if v_value is not null then
      if v_value !~ '^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$' then
        raise exception 'SALE_NUMERIC_FIELD_INVALID:%', v_key using errcode = 'P0001';
      end if;
      return v_value::numeric;
    end if;
  end loop;

  return coalesce(p_default, 0);
end;
$function$;

CREATE OR REPLACE FUNCTION private.normalize_sale_inventory_item(p_payload jsonb, p_ordinality bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
AS $function$
declare
  v_product_id text;
  v_batch_id text;
  v_quantity numeric;
  v_unit_cost numeric;
  v_stock_source text;
  v_batches jsonb;
  v_selected_modifiers jsonb;
begin
  if jsonb_typeof(coalesce(p_payload, '{}'::jsonb)) <> 'object' then
    raise exception 'SALE_ITEM_PAYLOAD_INVALID' using errcode = 'P0001';
  end if;

  v_product_id := private.pos_sale_jsonb_text(p_payload, array['product_id','productId','parentId']);
  v_batch_id := private.pos_sale_jsonb_text(p_payload, array['batch_id','batchId']);
  v_quantity := private.pos_sale_jsonb_numeric(p_payload, array['quantity','qty'], 0);
  v_unit_cost := private.pos_sale_jsonb_numeric(p_payload, array['unit_cost','unitCost','cost'], null);
  v_stock_source := lower(coalesce(private.pos_sale_jsonb_text(p_payload, array['stock_source','stockSource'], null), ''));
  v_batches := coalesce(p_payload->'batches_used', p_payload->'batchesUsed', p_payload->'metadata'->'batches_used', p_payload->'metadata'->'batchesUsed', '[]'::jsonb);
  v_selected_modifiers := coalesce(p_payload->'selected_modifiers', p_payload->'selectedModifiers', p_payload->'metadata'->'selected_modifiers', p_payload->'metadata'->'selectedModifiers', '[]'::jsonb);

  if v_quantity <= 0 then
    raise exception 'SALE_ITEM_QUANTITY_INVALID' using errcode = 'P0001';
  end if;

  if v_unit_cost is not null and v_unit_cost < 0 then
    raise exception 'SALE_ITEM_AMOUNT_INVALID' using errcode = 'P0001';
  end if;

  if jsonb_typeof(v_batches) <> 'array' then
    v_batches := '[]'::jsonb;
  end if;

  if jsonb_typeof(v_selected_modifiers) <> 'array' then
    v_selected_modifiers := '[]'::jsonb;
  end if;

  return jsonb_build_object(
    'item_id', coalesce(private.pos_sale_jsonb_text(p_payload, array['id','lineId','cartLineId']), 'item:' || p_ordinality::text),
    'product_id', v_product_id,
    'product_name', coalesce(private.pos_sale_jsonb_text(p_payload, array['product_name','productName','name']), 'Producto'),
    'batch_id', v_batch_id,
    'quantity', v_quantity,
    'unit_cost', v_unit_cost,
    'stock_source', nullif(v_stock_source, ''),
    'batches_used', v_batches,
    'selected_modifiers', v_selected_modifiers
  );
end;
$function$;

CREATE OR REPLACE FUNCTION private.apply_sale_inventory_effects_direct_rest_inv5(p_license_id uuid, p_sale_id text, p_allocations jsonb, p_actor_device_id uuid DEFAULT NULL::uuid, p_actor_staff_user_id uuid DEFAULT NULL::uuid, p_actor_key text DEFAULT NULL::text, p_actor_name text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_allocation record;
  v_product public.pos_products;
  v_batch public.pos_product_batches;
  v_movement public.pos_inventory_movements;
  v_movements jsonb := '[]'::jsonb;
  v_product_id text;
  v_batch_id text;
  v_sale_item_id text;
  v_quantity numeric;
  v_unit_cost numeric;
  v_previous_stock numeric;
  v_new_stock numeric;
  v_previous_batch_stock numeric;
  v_new_batch_stock numeric;
  v_new_product_version integer;
  v_new_batch_version integer;
  v_sale_item_version bigint;
  v_movement_idem text;
  v_applied_count integer := 0;
  v_first_movement_id text;
  v_stock_source text;
begin
  if p_license_id is null or nullif(btrim(coalesce(p_sale_id, '')), '') is null then
    raise exception 'INVENTORY_EFFECT_CONTEXT_REQUIRED' using errcode = 'P0001';
  end if;

  if jsonb_typeof(coalesce(p_allocations, '[]'::jsonb)) <> 'array' then
    raise exception 'INVENTORY_ALLOCATIONS_INVALID' using errcode = 'P0001';
  end if;

  for v_allocation in
    select value as payload, ordinality
    from jsonb_array_elements(coalesce(p_allocations, '[]'::jsonb)) with ordinality
  loop
    v_product_id := nullif(v_allocation.payload->>'product_id', '');
    v_batch_id := nullif(v_allocation.payload->>'batch_id', '');
    v_sale_item_id := nullif(v_allocation.payload->>'sale_item_id', '');
    v_quantity := coalesce(nullif(v_allocation.payload->>'quantity', '')::numeric, 0);
    v_unit_cost := nullif(v_allocation.payload->>'unit_cost', '')::numeric;
    v_stock_source := coalesce(v_allocation.payload->>'stock_source', case when v_batch_id is null then 'product' else 'batch' end);

    if v_product_id is null or v_sale_item_id is null or v_quantity <= 0 then
      raise exception 'INVENTORY_ALLOCATION_INVALID' using errcode = 'P0001';
    end if;

    v_movement_idem := coalesce(p_idempotency_key, p_sale_id) || ':inventory:' || v_sale_item_id || ':' || v_product_id || ':' || coalesce(v_batch_id, 'product') || ':' || v_allocation.ordinality::text;

    if v_batch_id is null then
      select * into v_product
      from public.pos_products p
      where p.license_id = p_license_id
        and p.id = v_product_id
        and p.deleted_at is null
      for update;

      if v_product.id is null then
        raise exception 'PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE:%', v_product_id using errcode = 'P0001';
      end if;

      v_previous_stock := coalesce(v_product.stock, 0);

      if greatest(v_previous_stock - coalesce(v_product.committed_stock, 0), 0) < v_quantity then
        raise exception 'INSUFFICIENT_CLOUD_STOCK:%', v_product_id using errcode = 'P0001';
      end if;

      update public.pos_products
      set stock = stock - v_quantity,
          updated_at = now(),
          server_version = server_version + 1,
          updated_by_device_id = p_actor_device_id,
          updated_by_staff_user_id = p_actor_staff_user_id,
          last_idempotency_key = v_movement_idem,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventorySaleId', p_sale_id, 'lastInventoryMovementAt', now())
      where license_id = p_license_id
        and id = v_product_id
      returning stock, server_version into v_new_stock, v_new_product_version;

      v_movement := private.record_pos_inventory_movement(
        p_license_id, v_product_id, null, p_sale_id, v_sale_item_id,
        'sale_out', v_quantity, v_previous_stock, v_new_stock, null, null,
        v_unit_cost, 'Venta cloud confirmada', 'sale',
        p_actor_device_id, p_actor_staff_user_id, p_actor_key, p_actor_name,
        v_movement_idem,
        jsonb_build_object('stock_source', 'product', 'phase', 'fase6c_cloud_sales_inventory') || jsonb_strip_nulls(jsonb_build_object('cost_source', v_allocation.payload->>'cost_source'))
      );

      perform private.record_pos_sync_event(p_license_id, 'product', v_product_id, 'update', p_actor_device_id, p_actor_staff_user_id, v_movement_idem, jsonb_build_object('reason', 'sale_inventory_out', 'sale_id', p_sale_id, 'movement_id', v_movement.id), v_new_product_version);
      perform private.record_pos_sale_audit_event(p_license_id, p_sale_id, 'sale.product_stock_updated', p_actor_device_id, p_actor_staff_user_id, p_actor_name, jsonb_build_object('sale_id', p_sale_id, 'sale_item_id', v_sale_item_id, 'product_id', v_product_id, 'quantity', v_quantity, 'stock_before', v_previous_stock, 'stock_after', v_new_stock, 'idempotency_key', v_movement_idem));
    else
      select * into v_batch
      from public.pos_product_batches b
      where b.license_id = p_license_id
        and b.product_id = v_product_id
        and b.id = v_batch_id
        and b.deleted_at is null
      for update;

      if v_batch.id is null then
        raise exception 'CLOUD_BATCH_NOT_AVAILABLE:%', v_batch_id using errcode = 'P0001';
      end if;

      select * into v_product
      from public.pos_products p
      where p.license_id = p_license_id
        and p.id = v_product_id
        and p.deleted_at is null
      for update;

      if v_product.id is null then
        raise exception 'PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE:%', v_product_id using errcode = 'P0001';
      end if;

      v_previous_stock := coalesce(v_product.stock, 0);
      v_previous_batch_stock := coalesce(v_batch.stock, 0);

      if greatest(v_previous_batch_stock - coalesce(v_batch.committed_stock, 0), 0) < v_quantity then
        raise exception 'INSUFFICIENT_CLOUD_STOCK:%', v_product_id using errcode = 'P0001';
      end if;

      update public.pos_product_batches
      set stock = stock - v_quantity,
          updated_at = now(),
          server_version = server_version + 1,
          updated_by_device_id = p_actor_device_id,
          updated_by_staff_user_id = p_actor_staff_user_id,
          last_idempotency_key = v_movement_idem,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventorySaleId', p_sale_id, 'lastInventoryMovementAt', now())
      where license_id = p_license_id
        and id = v_batch_id
      returning stock, server_version into v_new_batch_stock, v_new_batch_version;

      select coalesce(sum(coalesce(b.stock, 0)) filter (where b.deleted_at is null and b.is_active is true), 0)
      into v_new_stock
      from public.pos_product_batches b
      where b.license_id = p_license_id
        and b.product_id = v_product_id;

      update public.pos_products
      set stock = coalesce(v_new_stock, 0),
          updated_at = now(),
          server_version = server_version + 1,
          updated_by_device_id = p_actor_device_id,
          updated_by_staff_user_id = p_actor_staff_user_id,
          last_idempotency_key = v_movement_idem,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventorySaleId', p_sale_id, 'lastInventoryMovementAt', now())
      where license_id = p_license_id
        and id = v_product_id
      returning stock, server_version into v_new_stock, v_new_product_version;

      v_movement := private.record_pos_inventory_movement(
        p_license_id, v_product_id, v_batch_id, p_sale_id, v_sale_item_id,
        'sale_out', v_quantity, v_previous_stock, v_new_stock, v_previous_batch_stock, v_new_batch_stock,
        v_unit_cost, 'Venta cloud confirmada', 'sale',
        p_actor_device_id, p_actor_staff_user_id, p_actor_key, p_actor_name,
        v_movement_idem,
        jsonb_build_object('stock_source', 'batch', 'phase', 'fase6c_cloud_sales_inventory', 'fefo', coalesce((v_allocation.payload->>'fefo')::boolean, false)) || jsonb_strip_nulls(jsonb_build_object('cost_source', v_allocation.payload->>'cost_source'))
      );

      perform private.record_pos_sync_event(p_license_id, 'product_batch', v_batch_id, 'update', p_actor_device_id, p_actor_staff_user_id, v_movement_idem, jsonb_build_object('reason', 'sale_inventory_out', 'sale_id', p_sale_id, 'product_id', v_product_id, 'movement_id', v_movement.id), v_new_batch_version);
      perform private.record_pos_sync_event(p_license_id, 'product', v_product_id, 'update', p_actor_device_id, p_actor_staff_user_id, v_movement_idem, jsonb_build_object('reason', 'sale_inventory_out', 'sale_id', p_sale_id, 'batch_id', v_batch_id, 'movement_id', v_movement.id), v_new_product_version);
      perform private.record_pos_sale_audit_event(p_license_id, p_sale_id, 'sale.batch_stock_updated', p_actor_device_id, p_actor_staff_user_id, p_actor_name, jsonb_build_object('sale_id', p_sale_id, 'sale_item_id', v_sale_item_id, 'product_id', v_product_id, 'batch_id', v_batch_id, 'quantity', v_quantity, 'stock_before', v_previous_stock, 'stock_after', v_new_stock, 'batch_stock_before', v_previous_batch_stock, 'batch_stock_after', v_new_batch_stock, 'idempotency_key', v_movement_idem));
    end if;

    v_first_movement_id := coalesce(v_first_movement_id, v_movement.id);
    v_movements := v_movements || jsonb_build_array(private.pos_inventory_movement_to_jsonb(v_movement));

    update public.pos_sale_items
    set inventory_effect_status = 'applied',
        inventory_movement_id = coalesce(inventory_movement_id, v_movement.id),
        stock_source = v_stock_source,
        stock_before = coalesce(stock_before, v_previous_stock),
        stock_after = v_new_stock,
        batch_stock_before = coalesce(batch_stock_before, v_previous_batch_stock),
        batch_stock_after = coalesce(v_new_batch_stock, batch_stock_after),
        batch_id = coalesce(batch_id, v_batch_id),
        metadata = coalesce(metadata, '{}'::jsonb)
          || jsonb_build_object(
            'inventoryEffectStatus', 'applied',
            'stockSource', v_stock_source,
            'inventoryMovementIds', coalesce(metadata->'inventoryMovementIds', '[]'::jsonb) || jsonb_build_array(v_movement.id)
          ),
        server_version = server_version + 1
    where license_id = p_license_id
      and sale_id = p_sale_id
      and id = v_sale_item_id
    returning server_version into v_sale_item_version;

    perform private.record_pos_sync_event(
      p_license_id,
      'sale_item',
      v_sale_item_id,
      'update',
      p_actor_device_id,
      p_actor_staff_user_id,
      v_movement_idem,
      jsonb_build_object('sale_id', p_sale_id, 'reason', 'inventory_effect_applied', 'movement_id', v_movement.id, 'product_id', v_product_id, 'batch_id', v_batch_id),
      coalesce(v_sale_item_version, 1)::integer
    );

    perform private.record_pos_sync_event(
      p_license_id,
      'inventory_movement',
      v_movement.id,
      'create',
      p_actor_device_id,
      p_actor_staff_user_id,
      v_movement_idem,
      jsonb_build_object('sale_id', p_sale_id, 'sale_item_id', v_sale_item_id, 'product_id', v_product_id, 'batch_id', v_batch_id),
      v_movement.server_version::integer
    );

    perform private.record_pos_sale_audit_event(
      p_license_id,
      p_sale_id,
      'sale.inventory_movement_created',
      p_actor_device_id,
      p_actor_staff_user_id,
      p_actor_name,
      jsonb_build_object('sale_id', p_sale_id, 'sale_item_id', v_sale_item_id, 'product_id', v_product_id, 'batch_id', v_batch_id, 'quantity', v_quantity, 'movement_id', v_movement.id, 'idempotency_key', v_movement_idem)
    );
  end loop;

  v_applied_count := jsonb_array_length(v_movements);

  update public.pos_sales
  set inventory_effect_status = case when v_applied_count > 0 then 'applied' else 'not_required' end,
      updated_at = now(),
      server_version = server_version + 1,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'inventoryEffectStatus', case when v_applied_count > 0 then 'applied' else 'not_required' end,
        'inventoryMovementCount', v_applied_count
      )
  where license_id = p_license_id
    and id = p_sale_id;

  perform private.record_pos_sale_audit_event(
    p_license_id,
    p_sale_id,
    'sale.inventory_applied',
    p_actor_device_id,
    p_actor_staff_user_id,
    p_actor_name,
    jsonb_build_object('sale_id', p_sale_id, 'inventory_effect_status', case when v_applied_count > 0 then 'applied' else 'not_required' end, 'movement_count', v_applied_count, 'idempotency_key', p_idempotency_key)
  );

  return jsonb_build_object(
    'success', true,
    'inventory_effect_status', case when v_applied_count > 0 then 'applied' else 'not_required' end,
    'inventory_movements', v_movements
  );
end;
$function$;
