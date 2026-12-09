-- FAR-COST-AUTHORITY-01. Forward-only contract; no changes to existing rows,
-- FEFO, lot valuation, sale totals, privileges, or RPC signatures.
-- The reserved movement metadata key is generated only inside private server
-- functions. Abort rather than give meaning to an existing untrusted key.
do $preflight$
begin
  if exists (select 1 from public.pos_inventory_movements where metadata ? 'farCostAuthorityV1') then
    raise exception 'FAR_COST_AUTHORITY_METADATA_COLLISION';
  end if;
end;
$preflight$;

create function private.far_cost_receipt_evidence_v1(
  p_cost numeric, p_metadata jsonb, p_supplier text
) returns jsonb
language plpgsql immutable set search_path = '' as $evidence$
declare
  r jsonb := p_metadata->'farCostRequestV1';
  reason text;
  reference text;
begin
  if jsonb_typeof(coalesce(p_metadata,'{}'::jsonb)) <> 'object' then
    raise exception 'PHARMACY_COST_EVIDENCE_INVALID' using errcode = 'P0001';
  end if;
  if p_cost is not null and (p_cost < 0 or p_cost::text in ('NaN', 'Infinity', '-Infinity')) then
    raise exception 'PHARMACY_COST_EVIDENCE_INVALID' using errcode = 'P0001';
  end if;
  if r is null then
    -- An older client cannot explicitly certify zero. Positive receipt
    -- values are still accepted; missing/zero values are not acquisition evidence.
    if p_cost > 0 then return jsonb_build_object('state','positive','unitCost',p_cost); end if;
    return jsonb_build_object('state','unknown','unitCost',null);
  end if;
  if jsonb_typeof(r) = 'object' then
    if r->>'state' = 'unknown' and p_cost is null then
      return jsonb_build_object('state','unknown','unitCost',null);
    elsif r->>'state' = 'positive' and p_cost > 0 then
      return jsonb_build_object('state','positive','unitCost',p_cost);
    elsif r->>'state' = 'zero_confirmed' and p_cost = 0 then
      reason := btrim(r->>'reason');
      reference := btrim(coalesce(p_metadata->'pharmacyReceipt'->>'documentReference',r->>'documentReference'));
      if jsonb_typeof(r->'reason') = 'string' and length(reason) between 1 and 500
         and length(reference) > 0 and length(btrim(p_supplier)) > 0
         and (jsonb_typeof(p_metadata->'pharmacyReceipt'->'documentReference') = 'string'
              or (p_metadata->'pharmacyReceipt' is null and jsonb_typeof(r->'documentReference') = 'string')) then
        return jsonb_build_object('state','zero_confirmed','unitCost',0,'reason',reason,'documentReference',reference);
      end if;
    end if;
  end if;
  raise exception 'PHARMACY_COST_EVIDENCE_INVALID' using errcode = 'P0001';
end;
$evidence$;
revoke all on function private.far_cost_receipt_evidence_v1(numeric,jsonb,text) from public,anon,authenticated,service_role;

-- NULL means the lot has never used the new protocol (legacy behavior).
-- A marked lot is known only if its complete physical history is covered,
-- all incoming quantities have consistent evidence, and the sale-time lot
-- valuation does not contradict it. We deliberately do not assign costs
-- to individual units within a heterogeneous physical lot.
create function private.far_cost_lot_evidence_v1(
  p_license_id uuid, p_product_id text, p_batch_id text,
  p_stock numeric, p_candidate_cost numeric
) returns jsonb
language plpgsql stable set search_path = '' as $evidence$
declare
  v_unknown jsonb := jsonb_build_object('state','unknown','unitCost',null);
  v_marked boolean;
  v_valid boolean;
  v_net numeric;
  v_cost numeric;
  v_distinct bigint;
  v_receipts bigint;
  v_starts bigint;
begin
  if p_batch_id is null then return null; end if;
  select exists (
    select 1 from public.pos_inventory_movements m
    where m.license_id=p_license_id and m.product_id=p_product_id and m.batch_id=p_batch_id
      and m.movement_type='manual_in' and m.source='inventory_entry'
      and m.metadata ? 'farCostAuthorityV1'
  ) into v_marked;
  if not v_marked then return null; end if;
  if p_stock is null or p_stock <= 0 then return v_unknown; end if;
  select sum(m.new_batch_stock-m.previous_batch_stock),
    count(distinct m.unit_cost) filter (where m.new_batch_stock>m.previous_batch_stock),
    min(m.unit_cost) filter (where m.new_batch_stock>m.previous_batch_stock),
    count(*) filter (where m.movement_type='manual_in' and m.source='inventory_entry'),
    count(*) filter (where m.previous_batch_stock=0 and m.new_batch_stock>0),
    bool_and(coalesce(
      m.quantity>0 and m.previous_batch_stock>=0 and m.new_batch_stock>=0
      and abs(m.new_batch_stock-m.previous_batch_stock)=m.quantity
      and case when m.new_batch_stock>m.previous_batch_stock then
        ((m.movement_type='manual_in' and m.source='inventory_entry')
          or (m.movement_type='return_in' and m.source='sale_cancellation'))
        and m.total_cost=m.quantity*m.unit_cost
        and m.metadata->'farCostAuthorityV1'->'unitCost'=to_jsonb(m.unit_cost)
        and ((m.unit_cost>0 and m.metadata->'farCostAuthorityV1'->>'state'='positive')
          or (m.unit_cost=0 and m.metadata->'farCostAuthorityV1'->>'state'='zero_confirmed'))
      else m.new_batch_stock<m.previous_batch_stock end, false))
  into v_net,v_distinct,v_cost,v_receipts,v_starts,v_valid
  from public.pos_inventory_movements m
  where m.license_id=p_license_id and m.product_id=p_product_id and m.batch_id=p_batch_id;
  if not coalesce(v_valid,false) or v_net is distinct from p_stock or v_distinct<>1
     or v_receipts<1 or v_starts<1 or v_cost is null
     or (v_cost>0 and p_candidate_cost is distinct from v_cost)
     or (v_cost=0 and p_candidate_cost is not null and p_candidate_cost<>0) then
    return v_unknown;
  end if;
  return jsonb_build_object('state',case when v_cost=0 then 'zero_confirmed' else 'positive' end,'unitCost',v_cost);
end;
$evidence$;
revoke all on function private.far_cost_lot_evidence_v1(uuid,text,text,numeric,numeric) from public,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.far_001_add_inventory_entry(p_pharmacy_receipt boolean, p_legacy_status boolean, p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_product_id text DEFAULT NULL::text, p_batch_id text DEFAULT NULL::text, p_quantity numeric DEFAULT NULL::numeric, p_input_unit text DEFAULT NULL::text, p_base_quantity numeric DEFAULT NULL::numeric, p_base_unit text DEFAULT NULL::text, p_unit_cost numeric DEFAULT NULL::numeric, p_supplier text DEFAULT NULL::text, p_manufacturer_batch_id text DEFAULT NULL::text, p_expiry_date timestamp with time zone DEFAULT NULL::timestamp with time zone, p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_entry_kind text DEFAULT 'restock'::text, p_metadata jsonb DEFAULT '{}'::jsonb, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_rate_limit jsonb;
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_user_id uuid;
  v_product public.pos_products;
  v_batch public.pos_product_batches;
  v_saved_batch public.pos_product_batches;
  v_saved_product public.pos_products;
  v_movement public.pos_inventory_movements;
  v_event public.pos_sync_events;
  v_batch_event public.pos_sync_events;
  v_idem public.pos_idempotency_keys;
  v_receipt_cost jsonb;
  v_inserted_idem boolean;
  v_request jsonb;
  v_request_hash text;
  v_batch_id text;
  v_previous_stock numeric;
  v_new_stock numeric;
  v_previous_batch_stock numeric;
  v_new_batch_stock numeric;
  v_uses_batches boolean;
  v_is_variant boolean;
  v_has_variants boolean;
  v_response jsonb;
  v_status_projection jsonb;
begin
  v_rate_limit := public.enforce_pos_rpc_rate_limit_v2(
    p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_add_inventory_entry', 'POS_WRITE', 60, 60, 60,
    'RPC_RATE_LIMITED', jsonb_build_object('operation', 'inventory_entry')
  );
  if coalesce((v_rate_limit->>'allowed')::boolean, false) is false then
    return public.build_pos_rpc_rate_limited_response(v_rate_limit);
  end if;

  v_context := private.validate_product_inventory_actor(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_inventory_actor_authority(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_user_id := nullif(v_context->>'staff_user_id', '')::uuid;

  if nullif(btrim(coalesce(p_idempotency_key, '')), '') is null then
    return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'message', 'operationId es obligatorio.');
  end if;
  if nullif(btrim(coalesce(p_product_id, '')), '') is null then
    return jsonb_build_object('success', false, 'code', 'PRODUCT_NOT_FOUND', 'message', 'El producto es obligatorio.');
  end if;
  if coalesce(p_quantity, 0) <= 0 or coalesce(p_base_quantity, 0) <= 0
     or (p_pharmacy_receipt and (
       p_quantity::text in ('NaN', 'Infinity', '-Infinity')
       or p_base_quantity::text in ('NaN', 'Infinity', '-Infinity')
       or p_unit_cost::text in ('NaN', 'Infinity', '-Infinity')
     )) then
    return jsonb_build_object('success', false, 'code', 'INVALID_QUANTITY', 'message', 'La cantidad debe ser mayor a cero.');
  end if;
  if abs(p_quantity - p_base_quantity) > 0.000001 then
    return jsonb_build_object('success', false, 'code', 'INVALID_UNIT_PRECISION', 'message', 'La conversión de unidades aún no está disponible.');
  end if;
  if p_unit_cost is not null and p_unit_cost < 0 then
    return jsonb_build_object('success', false, 'code', 'INVALID_UNIT_PRECISION', 'message', 'El costo no puede ser negativo.');
  end if;

  v_request := jsonb_build_object(
    'product_id', p_product_id, 'batch_id', p_batch_id, 'quantity', p_quantity,
    'input_unit', p_input_unit, 'base_quantity', p_base_quantity, 'base_unit', p_base_unit,
    'unit_cost', p_unit_cost, 'supplier', p_supplier, 'manufacturer_batch_id', p_manufacturer_batch_id,
    'expiry_date', p_expiry_date, 'occurred_at', p_occurred_at, 'entry_kind', p_entry_kind,
    'metadata', coalesce(p_metadata, '{}'::jsonb)
  );
  if p_pharmacy_receipt then
    v_request := v_request || jsonb_build_object('pharmacy_receipt_protocol', 1);
    v_request_hash := encode(sha256(convert_to(v_request::text, 'UTF8')), 'hex');
  else
    -- Historical operation keys retain the exact digest of the installed RPC.
    v_request_hash := md5(v_request::text);
  end if;
  if p_legacy_status then
    if not private.pharmacy_stage2_protected_product(v_license_id, p_product_id) then
      raise exception 'PHARMACY_CLASSIFICATION_REQUIRED' using errcode = 'P0001';
    end if;
    select * into v_idem from public.pos_idempotency_keys
    where license_id = v_license_id and idempotency_key = p_idempotency_key;
    if found then
      if v_idem.request_hash is distinct from v_request_hash then
        return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PAYLOAD_MISMATCH');
      end if;
      if v_idem.status is distinct from 'completed' or v_idem.response_payload is null then
        return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PROCESSING');
      end if;
    elsif exists (
      select 1 from public.pos_inventory_movements m
      where m.license_id = v_license_id and m.idempotency_key = p_idempotency_key
    ) then
      return jsonb_build_object('success', false, 'code', 'PHARMACY_RECEIPT_PROOF_UNAVAILABLE');
    end if;

    v_status_projection := private.far_001_inventory_projection(v_license_id, p_product_id);
    if v_status_projection is null then
      return jsonb_build_object('success', false, 'code', 'PHARMACY_INVENTORY_REVIEW_REQUIRED');
    end if;
    return v_status_projection || jsonb_build_object(
      'success', true, 'idempotency_key', p_idempotency_key,
      'receipt_outcome', case
        when v_idem.response_payload->>'success' = 'true'
          and v_idem.response_payload->'inventory_movement'->>'id' is not null then 'confirmed'
        when v_idem.response_payload is null or v_idem.response_payload->>'success' = 'false' then 'rejected'
        else 'uncertain' end,
      'inventory_movement', v_idem.response_payload->'inventory_movement'
    );
  end if;

  v_inserted_idem := private.insert_pos_idempotency_processing(v_license_id, p_idempotency_key, 'inventory.entry', 'inventory_entry', p_product_id, v_request_hash);
  if not v_inserted_idem then
    select * into v_idem from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = p_idempotency_key for update;
    if coalesce(v_idem.request_hash, '') <> v_request_hash then
      return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'message', 'operationId ya fue usado con otro payload.');
    end if;
    if v_idem.status = 'completed' and v_idem.response_payload is not null then
      if p_pharmacy_receipt and v_idem.response_payload->>'success' = 'true' then
        v_status_projection := private.far_001_inventory_projection(v_license_id, p_product_id);
        if v_status_projection is null then
          return jsonb_build_object('success', false, 'code', 'INVENTORY_RECEIPT_PROJECTION_PENDING');
        end if;
        select b into v_response from jsonb_array_elements(v_status_projection->'batches') b
        where b->>'id' = v_idem.response_payload->'batch'->>'id';
        return v_idem.response_payload || v_status_projection || jsonb_build_object('batch', v_response);
      end if;
      return v_idem.response_payload;
    end if;
    return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PROCESSING', 'message', 'La operación ya está en proceso.');
  end if;

  select * into v_product from public.pos_products where license_id = v_license_id and id = p_product_id and deleted_at is null for update;
  if v_product.id is null then
    v_response := jsonb_build_object('success', false, 'code', 'PRODUCT_NOT_FOUND', 'message', 'El producto no existe o fue eliminado.');
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
  end if;
  if private.pharmacy_stage2_protected_product(v_license_id, v_product.id) then
    if not p_pharmacy_receipt then
      raise exception 'PHARMACY_RECEIPT_CLIENT_UPDATE_REQUIRED' using errcode = 'P0001';
    end if;
    if v_product.is_active is distinct from true then
      raise exception 'PRODUCT_NOT_FOUND' using errcode = 'P0001';
    end if;
  elsif p_pharmacy_receipt then
    raise exception 'PHARMACY_CLASSIFICATION_REQUIRED' using errcode = 'P0001';
  end if;
  if v_product.track_stock is false then
    v_response := jsonb_build_object('success', false, 'code', 'STOCK_TRACKING_DISABLED', 'message', 'El producto no administra existencias.');
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
  end if;
  if jsonb_typeof(coalesce(v_product.recipe, '[]'::jsonb)) = 'array' and jsonb_array_length(coalesce(v_product.recipe, '[]'::jsonb)) > 0 then
    v_response := jsonb_build_object('success', false, 'code', 'RECIPE_INVENTORY_ENTRY_NOT_ALLOWED', 'message', 'Los platillos con receta no admiten entradas directas.');
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
  end if;

  v_uses_batches := private.product_uses_batches(v_product);
  if v_uses_batches and private.far001_financial_pharmacy(v_license_id) then
    v_receipt_cost := private.far_cost_receipt_evidence_v1(p_unit_cost,coalesce(p_metadata,'{}'::jsonb),p_supplier);
  end if;
  v_previous_stock := greatest(coalesce(v_product.stock, 0), 0);
  if v_uses_batches then
    select exists (
      select 1 from public.pos_product_batches b where b.license_id = v_license_id and b.product_id = v_product.id
        and b.deleted_at is null and b.attributes is not null and b.attributes <> '{}'::jsonb
    ) into v_has_variants;
    if v_has_variants and nullif(btrim(coalesce(p_batch_id, '')), '') is null then
      v_response := jsonb_build_object('success', false, 'code', 'VARIANT_REQUIRED', 'message', 'Este producto requiere seleccionar una variante.');
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
    end if;
    v_batch_id := nullif(btrim(coalesce(p_batch_id, '')), '');
    if v_batch_id is null then v_batch_id := 'batch-entry-' || regexp_replace(p_idempotency_key, '[^a-zA-Z0-9_-]', '-', 'g'); end if;
    select * into v_batch from public.pos_product_batches where license_id = v_license_id and id = v_batch_id and deleted_at is null for update;
    if p_pharmacy_receipt then
      if (p_batch_id is not null and v_batch.id is null)
         or (p_batch_id is null and v_batch.id is not null)
         or (v_batch.id is not null and (v_batch.is_active is distinct from true or v_batch.status is distinct from 'active'))
         or exists (
           select 1 from public.pos_product_batches b
           where b.license_id = v_license_id and b.id = v_batch_id and b.deleted_at is not null
         ) then
        raise exception 'BATCH_NOT_FOUND' using errcode = 'P0001';
      end if;
      if exists (
        select 1 from public.pos_product_batches b
        where b.license_id = v_license_id and b.product_id = v_product.id
          and b.id is distinct from v_batch.id
          and lower(btrim(b.manufacturer_batch_id)) =
              lower(btrim(coalesce(v_batch.manufacturer_batch_id, p_manufacturer_batch_id)))
      ) then
        raise exception 'PHARMACY_EXISTING_BATCH_REQUIRED' using errcode = 'P0001';
      end if;
      if not isfinite(coalesce(v_batch.expiry_date, p_expiry_date)) then
        raise exception 'PHARMACY_BATCH_IDENTITY_REQUIRED' using errcode = 'P0001';
      end if;
    end if;
    if v_batch.id is not null and v_batch.product_id <> v_product.id then
      v_response := jsonb_build_object('success', false, 'code', 'BATCH_PRODUCT_MISMATCH', 'message', 'El lote no pertenece al producto.');
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
    end if;
    if v_has_variants and (v_batch.id is null or v_batch.attributes is null or v_batch.attributes = '{}'::jsonb) then
      v_response := jsonb_build_object('success', false, 'code', 'VARIANT_NOT_FOUND', 'message', 'La variante seleccionada ya no existe.');
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
    end if;
    if v_product.expiration_mode = 'STRICT' and v_batch.id is null and nullif(btrim(coalesce(p_manufacturer_batch_id, '')), '') is null then
      v_response := jsonb_build_object('success', false, 'code', 'STRICT_MANUFACTURER_BATCH_REQUIRED', 'message', 'Se requiere lote del fabricante.');
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
    end if;
    if v_product.expiration_mode = 'STRICT' and v_batch.id is null and p_expiry_date is null then
      v_response := jsonb_build_object('success', false, 'code', 'STRICT_EXPIRY_REQUIRED', 'message', 'Se requiere fecha de caducidad.');
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); return v_response;
    end if;
    perform private.pharmacy_stage2_validate_receipt(
      v_license_id,v_product,v_batch,coalesce(p_metadata,'{}'::jsonb),
      p_supplier,p_manufacturer_batch_id,p_expiry_date,p_occurred_at);
    v_previous_batch_stock := greatest(coalesce(v_batch.stock, 0), 0);
    v_new_batch_stock := v_previous_batch_stock + p_base_quantity;
    if v_batch.id is null then
      insert into public.pos_product_batches (id, license_id, product_id, stock, committed_stock, cost, price, track_stock, is_active, status, active_stock_status, expiry_date, alert_target_date, alert_type, manufacturer_batch_id, supplier, attributes, notes, created_at, updated_at, server_version, created_by_device_id, updated_by_device_id, created_by_staff_user_id, updated_by_staff_user_id, last_idempotency_key, metadata)
      values (v_batch_id, v_license_id, v_product.id, v_new_batch_stock, 0, greatest(coalesce(p_unit_cost, v_product.cost, 0), 0), greatest(coalesce(v_product.price, 0), 0), true, true, 'active', 1, p_expiry_date, p_expiry_date, case when p_expiry_date is null then null else 'CADUCIDAD_LEGAL' end, nullif(btrim(coalesce(p_manufacturer_batch_id, '')), ''), nullif(btrim(coalesce(p_supplier, '')), ''), null, 'Entrada de inventario', coalesce(p_occurred_at, now()), now(), 1, v_device_id, v_device_id, v_staff_user_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'inventory_entry')) returning * into v_saved_batch;
    else
      update public.pos_product_batches set stock = v_new_batch_stock, cost = greatest(coalesce(p_unit_cost, cost, 0), 0), supplier = coalesce(nullif(btrim(coalesce(p_supplier, '')), ''), supplier), is_active = true, status = 'active', active_stock_status = 1, updated_at = now(), server_version = server_version + 1, updated_by_device_id = v_device_id, updated_by_staff_user_id = v_staff_user_id, last_idempotency_key = p_idempotency_key, metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('source', 'inventory_entry') where license_id = v_license_id and id = v_batch.id returning * into v_saved_batch;
    end if;
    v_saved_product := private.recalculate_pos_product_projection(v_license_id, v_product.id);
    v_new_stock := v_saved_product.stock;
    v_batch_event := private.record_pos_sync_event(v_license_id, 'product_batch', v_saved_batch.id, case when v_batch.id is null then 'create' else 'update' end, v_device_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'inventory_entry', 'product_id', v_product.id), v_saved_batch.server_version);
  else
    perform private.pharmacy_stage2_validate_receipt(
      v_license_id,v_product,v_batch,coalesce(p_metadata,'{}'::jsonb),
      p_supplier,p_manufacturer_batch_id,p_expiry_date,p_occurred_at);
    v_new_stock := v_previous_stock + p_base_quantity;
    update public.pos_products set stock = v_new_stock, active_stock_status = case when is_active then 1 else 0 end, updated_at = now(), server_version = server_version + 1, updated_by_device_id = v_device_id, updated_by_staff_user_id = v_staff_user_id, last_idempotency_key = p_idempotency_key, metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('source', 'inventory_entry') where license_id = v_license_id and id = v_product.id returning * into v_saved_product;
  end if;

  v_movement := private.record_pos_inventory_movement(v_license_id, v_product.id, case when v_uses_batches then v_saved_batch.id else null end, null, null, 'manual_in', p_base_quantity, v_previous_stock, v_new_stock, case when v_uses_batches then v_previous_batch_stock else null end, case when v_uses_batches then v_new_batch_stock else null end, case when v_receipt_cost is not null then (v_receipt_cost->>'unitCost')::numeric else coalesce(p_unit_cost, v_saved_batch.cost, v_product.cost) end, coalesce(nullif(btrim(p_entry_kind), ''), 'restock'), 'inventory_entry', v_device_id, v_staff_user_id, private.resolve_cash_actor_key(v_context), private.resolve_cash_actor_name(v_context), p_idempotency_key, jsonb_build_object('entryKind', coalesce(nullif(btrim(p_entry_kind), ''), 'restock'), 'inputQuantity', p_quantity, 'inputUnit', p_input_unit, 'baseQuantity', p_base_quantity, 'baseUnit', p_base_unit) || (coalesce(p_metadata, '{}'::jsonb) - 'farCostAuthorityV1')
    || case when v_receipt_cost is not null then jsonb_build_object('farCostAuthorityV1',v_receipt_cost) else '{}'::jsonb end
    || case when p_pharmacy_receipt then jsonb_build_object('far001ReceiptProtocol', 1) else '{}'::jsonb end);
  v_event := private.record_pos_sync_event(v_license_id, 'product', v_saved_product.id, 'update', v_device_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'inventory_entry', 'batch_id', case when v_uses_batches then v_saved_batch.id else null end), v_saved_product.server_version);
  perform private.record_pos_sync_event(v_license_id, 'inventory_movement', v_movement.id, 'create', v_device_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'inventory_entry', 'product_id', v_product.id), v_movement.server_version::integer);
  v_response := jsonb_build_object('success', true, 'product', private.pos_product_to_jsonb(v_saved_product), 'batch', case when v_uses_batches then private.pos_product_batch_to_jsonb(v_saved_batch) else null end, 'inventory_movement', private.pos_inventory_movement_to_jsonb(v_movement), 'event', to_jsonb(v_event), 'batch_event', case when v_uses_batches then to_jsonb(v_batch_event) else null end, 'idempotency_key', p_idempotency_key);
  perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
  return v_response;
end;
$function$;

CREATE OR REPLACE FUNCTION private.record_pos_inventory_movement(p_license_id uuid, p_product_id text, p_batch_id text DEFAULT NULL::text, p_sale_id text DEFAULT NULL::text, p_sale_item_id text DEFAULT NULL::text, p_movement_type text DEFAULT 'sale_out'::text, p_quantity numeric DEFAULT 0, p_previous_stock numeric DEFAULT NULL::numeric, p_new_stock numeric DEFAULT NULL::numeric, p_previous_batch_stock numeric DEFAULT NULL::numeric, p_new_batch_stock numeric DEFAULT NULL::numeric, p_unit_cost numeric DEFAULT NULL::numeric, p_reason text DEFAULT NULL::text, p_source text DEFAULT 'sale'::text, p_actor_device_id uuid DEFAULT NULL::uuid, p_actor_staff_user_id uuid DEFAULT NULL::uuid, p_actor_key text DEFAULT NULL::text, p_actor_name text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS public.pos_inventory_movements
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_existing public.pos_inventory_movements;
  v_movement public.pos_inventory_movements;
  v_id text;
  v_authority jsonb;
  v_metadata jsonb := case when jsonb_typeof(p_metadata)='object' then p_metadata - 'farCostAuthorityV1' else coalesce(p_metadata,'{}'::jsonb) end;
  v_original public.pos_inventory_movements;
  v_unit_cost numeric := case when p_unit_cost is null then null else greatest(p_unit_cost, 0) end;
begin
  if p_license_id is null then
    raise exception 'INVENTORY_MOVEMENT_LICENSE_REQUIRED' using errcode = 'P0001';
  end if;
  if nullif(btrim(coalesce(p_product_id, '')), '') is null then
    raise exception 'INVENTORY_MOVEMENT_PRODUCT_REQUIRED' using errcode = 'P0001';
  end if;
  if coalesce(p_quantity, 0) <= 0 then
    raise exception 'INVENTORY_MOVEMENT_QUANTITY_INVALID' using errcode = 'P0001';
  end if;

  if p_idempotency_key is not null and btrim(p_idempotency_key) <> '' then
    select * into v_existing
    from public.pos_inventory_movements
    where license_id = p_license_id
      and idempotency_key = p_idempotency_key
    limit 1;

    if v_existing.id is not null then
      return v_existing;
    end if;
  end if;

  -- Only the authenticated private receipt path supplies receipt evidence.
  -- Sale evidence is derived from the locked lot's movement ledger; never
  -- use the client item or batch metadata as financial authority.
  if p_batch_id is not null and private.far001_financial_pharmacy(p_license_id) then
    if p_movement_type='manual_in' and p_source='inventory_entry' then
      v_authority := p_metadata->'farCostAuthorityV1';
    elsif p_movement_type='sale_out' and p_source='sale' then
      v_authority := private.far_cost_lot_evidence_v1(p_license_id,p_product_id,p_batch_id,p_previous_batch_stock,p_unit_cost);
    elsif p_movement_type='return_in' and p_source='sale_cancellation' then
      select * into v_original from public.pos_inventory_movements m
      where m.license_id=p_license_id and m.product_id=p_product_id and m.batch_id=p_batch_id
        and m.sale_id=p_sale_id and m.sale_item_id=p_sale_item_id
        and m.id=p_metadata->>'reversal_of' and m.movement_type='sale_out'
        and m.quantity=p_quantity and m.unit_cost is not distinct from p_unit_cost;
      if found then v_authority := v_original.metadata->'farCostAuthorityV1'; end if;
    end if;
    if v_authority is not null then
      v_unit_cost := (v_authority->>'unitCost')::numeric;
      v_metadata := v_metadata || jsonb_build_object('farCostAuthorityV1',v_authority);
    end if;
  end if;

  v_id := 'inv_mov_' || replace(gen_random_uuid()::text, '-', '');

  insert into public.pos_inventory_movements (
    id, license_id, product_id, batch_id, sale_id, sale_item_id,
    movement_type, quantity, previous_stock, new_stock,
    previous_batch_stock, new_batch_stock, unit_cost, total_cost,
    reason, source, actor_device_id, actor_staff_user_id, actor_key, actor_name,
    idempotency_key, metadata, server_version
  ) values (
    v_id, p_license_id, p_product_id, p_batch_id, p_sale_id, p_sale_item_id,
    coalesce(p_movement_type, 'sale_out'), p_quantity, p_previous_stock, p_new_stock,
    p_previous_batch_stock, p_new_batch_stock, v_unit_cost,
    case when v_unit_cost is null then null else p_quantity * v_unit_cost end,
    p_reason, coalesce(p_source, 'sale'), p_actor_device_id, p_actor_staff_user_id, p_actor_key, p_actor_name,
    nullif(btrim(coalesce(p_idempotency_key, '')), ''),
    v_metadata,
    1
  )
  returning * into v_movement;

  return v_movement;
end;
$function$;

CREATE OR REPLACE FUNCTION private.far001_report_line_cost(p_item public.pos_sale_items)
 RETURNS TABLE(cogs numeric, cost_source text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with physical as (
    select m.quantity,
           case when m.metadata ? 'farCostAuthorityV1' then
                  case when m.source='sale' and m.unit_cost>=0
                    and m.total_cost=m.quantity*m.unit_cost
                    and m.metadata->'farCostAuthorityV1'->'unitCost'=to_jsonb(m.unit_cost)
                    and ((m.unit_cost>0 and m.metadata->'farCostAuthorityV1'->>'state'='positive')
                      or (m.unit_cost=0 and m.metadata->'farCostAuthorityV1'->>'state'='zero_confirmed'))
                  then m.total_cost end
                when m.total_cost > 0 then m.total_cost
                when m.total_cost = 0 and receipt.unit_cost > 0 then m.quantity * receipt.unit_cost
           end as cost,
           coalesce(not (m.metadata ? 'farCostAuthorityV1') and m.total_cost = 0 and receipt.unit_cost > 0, false) as derived
    from public.pos_inventory_movements m
    left join lateral (
      -- The original positive-cost receipt is evidence for a legacy zero
      -- only while it is the sole stock-in event for this same physical lot.
      select min(r.unit_cost) as unit_cost
      from public.pos_inventory_movements r
      where not (m.metadata ? 'farCostAuthorityV1') and m.total_cost = 0
        and p_item.unit_cost = 0
        and p_item.metadata->>'r2bCostAuthority' = 'pos_inventory_movements'
        and p_item.metadata->'r2bClientUnitCostIgnored' = 'true'::jsonb
        and m.source = 'sale'
        and m.previous_batch_stock >= m.quantity
        and r.license_id = m.license_id and r.product_id = m.product_id and r.batch_id = m.batch_id
        and r.created_at < m.created_at
        and r.new_batch_stock > r.previous_batch_stock
        and r.movement_type <> 'return_in'
      having count(*) = 1
         and bool_and(r.movement_type = 'manual_in' and r.source = 'inventory_entry'
                     and r.previous_batch_stock = 0 and r.new_batch_stock >= m.previous_batch_stock)
    ) receipt on true
    where m.license_id = p_item.license_id and m.sale_id = p_item.sale_id
      and m.sale_item_id = p_item.id and m.product_id = p_item.product_id
      and m.movement_type = 'sale_out'
  ), coverage as (
    select count(*) as movements, sum(quantity) as units, sum(cost) as total,
           bool_and(quantity > 0 and cost is not null) as complete,
           bool_or(derived) as derived
    from physical
  )
  select
    case when complete and units = p_item.quantity then total
         when movements = 0 and p_item.quantity > 0 and p_item.unit_cost > 0
              and p_item.inventory_effect_status in ('not_required','not_applied')
         then p_item.unit_cost * p_item.quantity end,
    case when complete and units = p_item.quantity then
           case when derived then 'inventory_receipt' else 'inventory_movement' end
         when movements = 0 and p_item.quantity > 0 and p_item.unit_cost > 0
              and p_item.inventory_effect_status in ('not_required','not_applied')
         then 'sale_item_snapshot'
         else 'missing' end
  from coverage
$function$;

CREATE OR REPLACE FUNCTION private.pos_product_batch_to_jsonb(p_row public.pos_product_batches)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', p_row.id,
    'license_id', p_row.license_id,
    'product_id', p_row.product_id,
    'sku', p_row.sku,
    'sku_key', p_row.sku_key,
    'stock', p_row.stock,
    'committed_stock', p_row.committed_stock,
    'cost', p_row.cost,
    'price', p_row.price,
    'track_stock', p_row.track_stock,
    'is_active', p_row.is_active,
    'status', p_row.status,
    'active_stock_status', p_row.active_stock_status,
    'expiry_date', p_row.expiry_date,
    'alert_target_date', p_row.alert_target_date,
    'alert_type', p_row.alert_type,
    'manufacturer_batch_id', p_row.manufacturer_batch_id,
    'supplier', p_row.supplier,
    'attributes', p_row.attributes,
    'location', p_row.location,
    'notes', p_row.notes,
    'update_global_price', p_row.update_global_price,
    'created_at', p_row.created_at,
    'updated_at', p_row.updated_at,
    'deleted_at', p_row.deleted_at,
    'server_version', p_row.server_version,
    'metadata', case when private.far001_financial_pharmacy(p_row.license_id) then
      (coalesce(p_row.metadata,'{}'::jsonb)-'farCostAuthorityV1') ||
      coalesce((select jsonb_build_object('farCostAuthorityV1',evidence) from (
        select private.far_cost_lot_evidence_v1(p_row.license_id,p_row.product_id,p_row.id,p_row.stock,p_row.cost) as evidence
      ) e where evidence is not null),'{}'::jsonb)
      else p_row.metadata end
  );
$function$;

-- Explicitly maintain the existing private execution boundary.
revoke all on function private.record_pos_inventory_movement(uuid,text,text,text,text,text,numeric,numeric,numeric,numeric,numeric,numeric,text,text,uuid,uuid,text,text,text,jsonb) from public,anon,authenticated,service_role;
revoke all on function private.far001_report_line_cost(public.pos_sale_items) from public,anon,authenticated,service_role;
