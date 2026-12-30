-- Date correction for an existing product batch. This path deliberately never
-- routes through the full upsert because the editor must not write inventory,
-- pricing or batch identity fields from a stale client snapshot.
create or replace function public.pos_update_product_batch_expiration(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text,
  p_batch_id text,
  p_product_id text,
  p_expiry_date date,
  p_alert_target_date date,
  p_expected_version integer,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_user_id uuid;
  v_parent public.pos_products;
  v_existing public.pos_product_batches;
  v_saved public.pos_product_batches;
  v_event public.pos_sync_events;
  v_idem public.pos_idempotency_keys;
  v_response jsonb;
  v_inserted_idem boolean;
  v_request_hash text;
begin
  v_context := private.validate_product_inventory_actor(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token
  );
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_inventory_actor_authority(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_user_id := nullif(v_context->>'staff_user_id', '')::uuid;

  if nullif(btrim(coalesce(p_batch_id, '')), '') is null
     or nullif(btrim(coalesce(p_product_id, '')), '') is null then
    raise exception 'BATCH_IDENTITY_REQUIRED' using errcode = 'P0001';
  end if;
  if p_expected_version is null or p_expected_version <= 0 then
    raise exception 'BATCH_VERSION_REQUIRED' using errcode = 'P0001';
  end if;
  if p_expiry_date is null and p_alert_target_date is null then
    raise exception 'EXPIRATION_DATE_REQUIRED' using errcode = 'P0001';
  end if;

  select * into v_parent
  from public.pos_products
  where license_id = v_license_id and id = p_product_id
  for update;
  if v_parent.id is null or v_parent.deleted_at is not null or v_parent.is_active is false then
    return jsonb_build_object(
      'success', false, 'code', 'PRODUCT_NOT_FOUND',
      'message', 'El producto ya no está disponible.',
      'idempotency_key', p_idempotency_key
    );
  end if;

  select * into v_existing
  from public.pos_product_batches
  where license_id = v_license_id and id = p_batch_id
  for update;
  if v_existing.id is null then
    return jsonb_build_object(
      'success', false, 'code', 'BATCH_NOT_FOUND',
      'message', 'El lote ya no existe en este negocio. Actualiza el catálogo.',
      'idempotency_key', p_idempotency_key
    );
  end if;
  if v_existing.product_id <> p_product_id then
    return jsonb_build_object(
      'success', false, 'code', 'BATCH_PRODUCT_MISMATCH',
      'message', 'El lote ya no pertenece a este producto.',
      'batch', private.pos_product_batch_to_jsonb(v_existing),
      'idempotency_key', p_idempotency_key
    );
  end if;
  if v_existing.deleted_at is not null or v_existing.status = 'archived' or v_existing.is_active is false then
    return jsonb_build_object(
      'success', false, 'code', 'BATCH_ARCHIVED',
      'message', 'El lote está archivado y no se puede reactivar desde esta corrección.',
      'batch', private.pos_product_batch_to_jsonb(v_existing),
      'server_version', v_existing.server_version,
      'idempotency_key', p_idempotency_key
    );
  end if;

  v_request_hash := pg_catalog.md5(pg_catalog.jsonb_build_object(
    'batch_id', p_batch_id,
    'product_id', p_product_id,
    'expiry_date', p_expiry_date,
    'alert_target_date', p_alert_target_date,
    'expected_version', p_expected_version
  )::text);
  v_inserted_idem := private.insert_pos_idempotency_processing(
    v_license_id, p_idempotency_key, 'product_batch.expiration_date',
    'product_batch', p_batch_id, v_request_hash
  );
  if not v_inserted_idem then
    select * into v_idem
    from public.pos_idempotency_keys
    where license_id = v_license_id and idempotency_key = p_idempotency_key
    for update;
    if v_idem.status = 'completed' and v_idem.response_payload is not null then
      if (v_idem.response_payload->'batch'->>'server_version')::integer = v_existing.server_version
         and (p_expiry_date is null or v_existing.expiry_date = p_expiry_date::timestamp without time zone at time zone 'UTC')
         and (p_alert_target_date is null or v_existing.alert_target_date = p_alert_target_date::timestamp without time zone at time zone 'UTC') then
        return v_idem.response_payload;
      end if;
      return jsonb_build_object(
        'success', false, 'code', 'VERSION_CONFLICT',
        'message', 'El lote cambió después de la corrección. Actualiza el inventario antes de continuar.',
        'batch', private.pos_product_batch_to_jsonb(v_existing),
        'server_version', v_existing.server_version,
        'idempotency_key', p_idempotency_key
      );
    end if;
    return jsonb_build_object(
      'success', false, 'code', 'IDEMPOTENCY_PROCESSING',
      'message', 'La operación ya está en proceso.',
      'idempotency_key', p_idempotency_key
    );
  end if;

  if v_existing.server_version <> p_expected_version then
    insert into public.pos_sync_conflicts (
      license_id, entity_type, entity_id, conflict_type,
      local_payload, server_payload, actor_device_id, actor_staff_user_id
    ) values (
      v_license_id, 'product_batch', p_batch_id, 'VERSION_CONFLICT',
      pg_catalog.jsonb_build_object(
        'product_id', p_product_id,
        'expiry_date', p_expiry_date,
        'alert_target_date', p_alert_target_date,
        'expected_version', p_expected_version
      ),
      private.pos_product_batch_to_jsonb(v_existing), v_device_id, v_staff_user_id
    );
    v_response := pg_catalog.jsonb_build_object(
      'success', false, 'code', 'VERSION_CONFLICT',
      'message', 'Otro dispositivo modificó este lote. Actualiza el inventario y revisa la fecha.',
      'batch', private.pos_product_batch_to_jsonb(v_existing),
      'server_version', v_existing.server_version,
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  perform private.pharmacy_stage2_guard_batch_upsert(
    v_context,
    pg_catalog.jsonb_build_object('id', p_batch_id, 'product_id', p_product_id, 'stock', v_existing.stock)
  );
  if upper(coalesce(v_parent.expiration_mode, '')) = 'STRICT'
     and v_existing.stock > 0
     and coalesce(
       case when p_expiry_date is null then v_existing.expiry_date
         else p_expiry_date::timestamp without time zone at time zone 'UTC' end,
       v_existing.expiry_date
     ) is null then
    v_response := pg_catalog.jsonb_build_object(
      'success', false, 'code', 'STRICT_EXPIRY_REQUIRED',
      'message', 'El lote estricto con existencias requiere una fecha de caducidad.',
      'batch', private.pos_product_batch_to_jsonb(v_existing),
      'server_version', v_existing.server_version,
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  update public.pos_product_batches
  set expiry_date = case when p_expiry_date is null then expiry_date
        else p_expiry_date::timestamp without time zone at time zone 'UTC' end,
      alert_target_date = case when p_alert_target_date is null then alert_target_date
        else p_alert_target_date::timestamp without time zone at time zone 'UTC' end,
      updated_at = pg_catalog.now(),
      server_version = server_version + 1,
      updated_by_device_id = v_device_id,
      updated_by_staff_user_id = v_staff_user_id,
      last_idempotency_key = p_idempotency_key
  where license_id = v_license_id
    and id = p_batch_id
    and product_id = p_product_id
    and server_version = p_expected_version
    and deleted_at is null
    and status <> 'archived'
    and is_active is true
  returning * into v_saved;

  if v_saved.id is null then
    v_response := pg_catalog.jsonb_build_object(
      'success', false, 'code', 'VERSION_CONFLICT',
      'message', 'El lote cambió durante la corrección. Actualiza el inventario antes de continuar.',
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  v_event := private.record_pos_sync_event(
    v_license_id, 'product_batch', v_saved.id, 'update', v_device_id, v_staff_user_id,
    p_idempotency_key,
    pg_catalog.jsonb_build_object('source', 'pos_update_product_batch_expiration', 'product_id', p_product_id),
    v_saved.server_version
  );
  v_response := pg_catalog.jsonb_build_object(
    'success', true,
    'batch', private.pos_product_batch_to_jsonb(v_saved),
    'event', pg_catalog.to_jsonb(v_event),
    'server_version', v_saved.server_version,
    'change_seq', v_event.change_seq,
    'idempotency_key', p_idempotency_key
  );
  perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
  return v_response;
end;
$function$;

revoke all on function public.pos_update_product_batch_expiration(
  text, text, text, text, text, text, date, date, integer, text
) from public;
grant execute on function public.pos_update_product_batch_expiration(
  text, text, text, text, text, text, date, date, integer, text
) to anon, authenticated, service_role;

comment on function public.pos_update_product_batch_expiration(
  text, text, text, text, text, text, date, date, integer, text
) is 'Atomic, version-checked date-only update for an existing active product batch.';
