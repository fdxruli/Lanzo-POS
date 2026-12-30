-- Read-only fixture snapshot of the deployed ecommerce F02 contract routines.
-- Captured from project odlrhijtfyavryeqivaa; production was not modified or used for test calls.
-- Function bodies are the deployed definitions, not simulated RPC responses.
-- The workflow applies the pending candidate migration after these source definitions.
-- Captured 2026-12-05. Body hashes/metadata follow.
-- private.ecommerce_product_public_jsonb(p_product ecommerce_published_products, p_allow_stock_visibility boolean) md5=d2e31d30fb77d54125d1851273e3f955 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_product_public_signature(p_product ecommerce_published_products) md5=33dc2dca789a07bfe6dd3523835d06a9 owner=postgres security_definer=true config=["search_path=\"\""]
-- public.ecommerce_admin_sync_published_catalog(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint) md5=0b8d5c2c2f60dee3cde4062c90dcfa16 owner=postgres security_definer=true config=["search_path=\"\""]
-- public.ecommerce_admin_sync_published_catalog_v2(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint) md5=76845d320cdc90ec2b6e1a84549061a6 owner=postgres security_definer=true config=["search_path=\"\""]
-- public.ecommerce_admin_sync_published_catalog_v3(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint) md5=de3a0e0aa162a77d2100175242fb1e97 owner=postgres security_definer=true config=["search_path=\"\""]

CREATE OR REPLACE FUNCTION private.ecommerce_product_public_jsonb(p_product ecommerce_published_products, p_allow_stock_visibility boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', p_product.id, 'name', p_product.public_name,
    'description', p_product.public_description, 'categoryName', p_product.category_name,
    'price', p_product.price, 'currency', p_product.currency, 'imageUrl', p_product.image_url,
    'isAvailable', private.ecommerce_product_publicly_available(p_product),
    'displayOrder', p_product.display_order,
    'configuration', jsonb_build_object(
      'type', p_product.configuration_type, 'version', p_product.configuration_version,
      'hasVariants', p_product.has_variants, 'hasOptionGroups', p_product.has_option_groups,
      'requiresConfiguration', p_product.requires_configuration
    ),
    'wholesaleEnabled', p_product.wholesale_enabled,
    'wholesaleRevision', p_product.wholesale_revision,
    'wholesaleTiers', case when p_product.wholesale_enabled then coalesce((
      select jsonb_agg(jsonb_build_object('sourceTierRef', t.source_tier_ref, 'minQuantity', t.min_quantity, 'unitPrice', t.unit_price) order by t.min_quantity)
      from public.ecommerce_published_wholesale_tiers t
      where t.published_product_id = p_product.id and t.portal_id = p_product.portal_id
        and t.license_id = p_product.license_id and t.deleted_at is null
        and t.manual_available and t.source_available and t.is_available
    ), '[]'::jsonb) else '[]'::jsonb end,
    'stock', case
      when p_allow_stock_visibility is not true then jsonb_build_object('mode', 'hidden', 'status', null, 'quantity', null)
      when p_product.stock_mode = 'status' then jsonb_build_object(
        'mode', 'status', 'status', case
          when not private.ecommerce_product_publicly_available(p_product) or coalesce(p_product.stock_snapshot, 0) <= 0 then 'out_of_stock'
          when p_product.stock_snapshot <= 3 then 'low_stock' else 'available' end, 'quantity', null)
      when p_product.stock_mode in ('exact', 'reserve_on_confirm') then jsonb_build_object(
        'mode', 'exact', 'status', case
          when not private.ecommerce_product_publicly_available(p_product) or coalesce(p_product.stock_snapshot, 0) <= 0 then 'out_of_stock'
          when p_product.stock_snapshot <= 3 then 'low_stock' else 'available' end,
        'quantity', greatest(floor(coalesce(p_product.stock_snapshot, 0)), 0))
      else jsonb_build_object('mode', 'hidden', 'status', case when private.ecommerce_product_publicly_available(p_product) then 'available' else 'out_of_stock' end, 'quantity', null)
    end,
    'pharmacy', p_product.pharmacy_details, 'options', p_product.options
  )
$function$;


CREATE OR REPLACE FUNCTION private.ecommerce_product_public_signature(p_product ecommerce_published_products)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case
    when p_product.id is null
      or p_product.deleted_at is not null
      or p_product.is_published is not true then null
    else private.ecommerce_product_public_jsonb(
      p_product,
      private.ecommerce_license_feature_bool(
        p_product.license_id,
        'ecommerce_stock_visibility',
        false
      )
    )
  end;
$function$;


CREATE OR REPLACE FUNCTION public.ecommerce_admin_sync_published_catalog(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_auth jsonb;
  v_license_id uuid;
  v_portal public.ecommerce_portals%rowtype;
  v_batch_size integer;
  v_request_hash text;
  v_existing_request private.ecommerce_catalog_sync_requests%rowtype;
  v_item jsonb;
  v_fields jsonb;
  v_product public.ecommerce_published_products%rowtype;
  v_saved public.ecommerce_published_products%rowtype;
  v_source_state text;
  v_source_available boolean;
  v_stock_snapshot numeric(12,3);
  v_revision jsonb;
  v_revision_normalized text;
  v_revision_kind text;
  v_revision_order numeric;
  v_payload_hash text;
  v_decision text;
  v_public_before jsonb;
  v_public_after jsonb;
  v_updated_count integer := 0;
  v_skipped_count integer := 0;
  v_review_count integer := 0;
  v_stale_count integer := 0;
  v_conflict_count integer := 0;
  v_results jsonb := '[]'::jsonb;
  v_response jsonb;
begin
  v_auth := private.ecommerce_admin_authorize_v2(
    p_license_key := p_license_key,
    p_device_fingerprint := p_device_fingerprint,
    p_security_token := p_security_token,
    p_staff_session_token := p_staff_session_token,
    p_rpc_name := 'ecommerce_admin_sync_published_catalog'
  );
  if coalesce((v_auth->>'success')::boolean, false) is false then return v_auth; end if;

  v_license_id := (v_auth->>'license_id')::uuid;
  if coalesce((v_auth#>>'{features,ecommerce_cloud_catalog_source}')::boolean, false) is false then
    return private.ecommerce_admin_error('ECOMMERCE_CLOUD_CATALOG_REQUIRES_PRO');
  end if;

  if jsonb_typeof(p_projections) <> 'array' then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD',
      'La proyeccion del catalogo no es valida.'
    );
  end if;
  v_batch_size := jsonb_array_length(p_projections);
  if v_batch_size < 1 then
    return private.ecommerce_admin_error('ECOMMERCE_CATALOG_SYNC_EMPTY', 'No hay productos para sincronizar.');
  end if;
  if v_batch_size > 200 then
    return private.ecommerce_admin_error('ECOMMERCE_CATALOG_SYNC_BATCH_TOO_LARGE', 'El lote supera 200 productos.');
  end if;
  if nullif(btrim(coalesce(p_idempotency_key, '')), '') is null
     or length(p_idempotency_key) > 240 then
    return private.ecommerce_admin_error('ECOMMERCE_IDEMPOTENCY_KEY_REQUIRED');
  end if;

  select p.* into v_portal
  from public.ecommerce_portals p
  where p.license_id = v_license_id and p.deleted_at is null
  limit 1 for update;
  if v_portal.id is null then return private.ecommerce_admin_error('ECOMMERCE_PORTAL_NOT_FOUND'); end if;

  -- jsonb::text ofrece orden estable de propiedades; el orden del array ya es estable en el cliente.
  v_request_hash := encode(extensions.digest(p_projections::text, 'sha256'), 'hex');
  select r.* into v_existing_request
  from private.ecommerce_catalog_sync_requests r
  where r.license_id = v_license_id
    and r.portal_id = v_portal.id
    and r.idempotency_key = p_idempotency_key
  limit 1;

  if v_existing_request.idempotency_key is not null then
    if v_existing_request.request_hash <> v_request_hash then
      return private.ecommerce_admin_error(
        'ECOMMERCE_IDEMPOTENCY_CONFLICT',
        'La llave idempotente ya fue utilizada con otro lote.'
      );
    end if;
    return v_existing_request.response || jsonb_build_object(
      'idempotent', true,
      'catalogRevision', v_portal.catalog_revision
    );
  end if;

  if p_expected_catalog_revision is not null
     and p_expected_catalog_revision <> v_portal.catalog_revision then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_REVISION_CHANGED',
      'El catalogo cambio durante la sincronizacion.',
      jsonb_build_object('catalogRevision', v_portal.catalog_revision)
    );
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_projections) item
    where jsonb_typeof(item) <> 'object'
       or not (item ?& array[
         'publishedProductId', 'localProductRef', 'sourceRevision',
         'sourceState', 'sourceAvailable', 'stockSnapshot', 'fields'
       ])
       or (item - array[
         'publishedProductId', 'localProductRef', 'sourceRevision',
         'sourceState', 'sourceAvailable', 'stockSnapshot', 'fields'
       ]) <> '{}'::jsonb
       or coalesce(jsonb_typeof(item->'fields'), '') <> 'object'
       or ((item->'fields') - array['name', 'description', 'category', 'price', 'image']) <> '{}'::jsonb
  ) then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD',
      'La proyeccion contiene campos no permitidos.'
    );
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_projections) item
    where nullif(btrim(item->>'publishedProductId'), '') is null
       or nullif(btrim(item->>'localProductRef'), '') is null
       or item->>'sourceState' not in (
         'source_missing', 'inactive_source', 'unverified',
         'not_tracked', 'in_stock', 'out_of_stock'
       )
       or (item ? 'sourceRevision' and jsonb_typeof(item->'sourceRevision') not in ('string', 'null'))
       or jsonb_typeof(item->'sourceAvailable') not in ('boolean', 'null')
       or jsonb_typeof(item->'stockSnapshot') not in ('number', 'null')
       or (item->'fields' ? 'name' and jsonb_typeof(item#>'{fields,name}') not in ('string', 'null'))
       or (item->'fields' ? 'description' and jsonb_typeof(item#>'{fields,description}') not in ('string', 'null'))
       or (item->'fields' ? 'category' and jsonb_typeof(item#>'{fields,category}') not in ('string', 'null'))
       or (item->'fields' ? 'price' and jsonb_typeof(item#>'{fields,price}') not in ('number', 'null'))
       or (item->'fields' ? 'image' and jsonb_typeof(item#>'{fields,image}') not in ('string', 'null'))
       or (
         item->>'sourceState' = 'unverified'
         and (
           jsonb_typeof(item->'sourceAvailable') <> 'null'
           or jsonb_typeof(item->'stockSnapshot') <> 'null'
         )
       )
       or (
         item->>'sourceState' in ('source_missing', 'inactive_source')
         and (
           item->'sourceAvailable' <> 'false'::jsonb
           or jsonb_typeof(item->'stockSnapshot') <> 'null'
         )
       )
       or (
         item->>'sourceState' = 'not_tracked'
         and (
           item->'sourceAvailable' <> 'true'::jsonb
           or jsonb_typeof(item->'stockSnapshot') <> 'null'
         )
       )
       or (
         item->>'sourceState' = 'in_stock'
         and (
           item->'sourceAvailable' <> 'true'::jsonb
           or jsonb_typeof(item->'stockSnapshot') <> 'number'
           or (item->>'stockSnapshot')::numeric <= 0
         )
       )
       or (
         item->>'sourceState' = 'out_of_stock'
         and (
           item->'sourceAvailable' <> 'false'::jsonb
           or jsonb_typeof(item->'stockSnapshot') <> 'number'
           or (item->>'stockSnapshot')::numeric <> 0
         )
       )
  ) then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD',
      'La proyeccion contiene valores no validos.'
    );
  end if;

  if (
    select count(*) <> count(distinct item->>'publishedProductId')
      or count(*) <> count(distinct item->>'localProductRef')
    from jsonb_array_elements(p_projections) item
  ) then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_SYNC_DUPLICATE_REF',
      'El lote contiene referencias duplicadas.'
    );
  end if;

  if (
    select count(*)
    from jsonb_array_elements(p_projections) item
    join public.ecommerce_published_products pp
      on pp.id::text = item->>'publishedProductId'
     and pp.local_product_ref = item->>'localProductRef'
     and pp.portal_id = v_portal.id
     and pp.license_id = v_license_id
     and pp.deleted_at is null
  ) <> v_batch_size then
    return private.ecommerce_admin_error(
      'ECOMMERCE_PRODUCT_NOT_FOUND',
      'Una referencia no pertenece al portal autorizado.'
    );
  end if;

  for v_item in
    select value
    from jsonb_array_elements(p_projections)
    order by value->>'publishedProductId', value->>'localProductRef'
  loop
    v_fields := v_item->'fields';
    select pp.* into v_product
    from public.ecommerce_published_products pp
    where pp.id::text = v_item->>'publishedProductId'
      and pp.portal_id = v_portal.id
      and pp.license_id = v_license_id
      and pp.local_product_ref = v_item->>'localProductRef'
      and pp.deleted_at is null
    limit 1 for update;

    v_source_state := v_item->>'sourceState';
    v_source_available := case
      when jsonb_typeof(v_item->'sourceAvailable') = 'boolean'
        then (v_item->>'sourceAvailable')::boolean
      else null
    end;
    v_stock_snapshot := case
      when jsonb_typeof(v_item->'stockSnapshot') = 'number'
        then greatest((v_item->>'stockSnapshot')::numeric, 0)
      else null
    end;
    v_revision := private.ecommerce_parse_source_revision(v_item->>'sourceRevision');
    v_revision_normalized := nullif(v_revision->>'normalized', '');
    v_revision_kind := nullif(v_revision->>'kind', '');
    v_revision_order := nullif(v_revision->>'order', '')::numeric;
    v_payload_hash := private.ecommerce_projection_payload_hash(v_item);
    v_decision := private.ecommerce_source_revision_decision(
      v_product.source_revision_kind,
      v_product.source_revision_order,
      v_product.source_revision,
      v_product.source_payload_hash,
      v_revision_kind,
      v_revision_order,
      v_revision_normalized,
      v_payload_hash
    );

    if v_decision = 'stale' then
      update public.ecommerce_published_products pp
      set sync_status = 'review',
          sync_error_code = 'ECOMMERCE_CATALOG_SOURCE_STALE',
          last_sync_attempt_at = now()
      where pp.id = v_product.id;
      v_stale_count := v_stale_count + 1;
      v_review_count := v_review_count + 1;
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'status', 'stale',
        'publishedProductId', v_product.id,
        'code', 'ECOMMERCE_CATALOG_SOURCE_STALE'
      ));
      continue;
    end if;

    if v_decision = 'conflict' then
      update public.ecommerce_published_products pp
      set sync_status = 'review',
          sync_error_code = 'ECOMMERCE_CATALOG_SOURCE_CONFLICT',
          last_sync_attempt_at = now()
      where pp.id = v_product.id;
      v_conflict_count := v_conflict_count + 1;
      v_review_count := v_review_count + 1;
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'status', 'review',
        'publishedProductId', v_product.id,
        'code', 'ECOMMERCE_CATALOG_SOURCE_CONFLICT'
      ));
      continue;
    end if;

    if v_decision = 'idempotent' then
      update public.ecommerce_published_products pp
      set last_sync_attempt_at = now()
      where pp.id = v_product.id;
      v_skipped_count := v_skipped_count + 1;
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'status', 'idempotent',
        'publishedProductId', v_product.id
      ));
      continue;
    end if;

    v_public_before := private.ecommerce_product_public_signature(v_product);

    update public.ecommerce_published_products pp
    set public_name = case
          when pp.sync_config->>'name' = 'source' and v_fields ? 'name'
            then coalesce(nullif(btrim(v_fields->>'name'), ''), pp.public_name)
          else pp.public_name
        end,
        public_description = case
          when pp.sync_config->>'description' = 'source' and v_fields ? 'description'
            then nullif(btrim(v_fields->>'description'), '')
          else pp.public_description
        end,
        category_name = case
          when pp.sync_config->>'category' = 'source' and v_fields ? 'category'
            then nullif(btrim(v_fields->>'category'), '')
          else pp.category_name
        end,
        price = case
          when pp.sync_config->>'price' = 'source'
               and jsonb_typeof(v_fields->'price') = 'number'
            then greatest((v_fields->>'price')::numeric, 0)
          else pp.price
        end,
        image_url = case
          when pp.sync_config->>'image' = 'source' and v_fields ? 'image'
            then nullif(btrim(v_fields->>'image'), '')
          else pp.image_url
        end,
        source_available = case
          when v_source_state = 'unverified' or v_source_available is null
            then pp.source_available
          else v_source_available
        end,
        stock_snapshot = case
          when v_source_state = 'unverified' or v_stock_snapshot is null
            then pp.stock_snapshot
          else v_stock_snapshot
        end,
        stock_updated_at = case
          when v_source_state in ('in_stock', 'out_of_stock') and v_stock_snapshot is not null
            then now()
          else pp.stock_updated_at
        end,
        source_state = v_source_state,
        source_revision = case
          when v_source_state = 'unverified' then pp.source_revision
          else v_revision_normalized
        end,
        source_revision_kind = case
          when v_source_state = 'unverified' then pp.source_revision_kind
          else v_revision_kind
        end,
        source_revision_order = case
          when v_source_state = 'unverified' then pp.source_revision_order
          else v_revision_order
        end,
        source_payload_hash = case
          when v_source_state = 'unverified' then pp.source_payload_hash
          else v_payload_hash
        end,
        sync_status = case
          when v_source_state in ('source_missing', 'inactive_source', 'unverified') then 'review'
          else 'synced'
        end,
        sync_error_code = case v_source_state
          when 'source_missing' then 'SOURCE_MISSING'
          when 'inactive_source' then 'INACTIVE_SOURCE'
          when 'unverified' then 'SOURCE_UNVERIFIED'
          else null
        end,
        last_sync_attempt_at = now(),
        last_synced_at = case
          when v_source_state in ('source_missing', 'inactive_source', 'unverified') then pp.last_synced_at
          else now()
        end,
        is_available = pp.manual_available and case
          when v_source_state = 'unverified' or v_source_available is null
            then pp.source_available
          else v_source_available
        end
    where pp.id = v_product.id
    returning * into v_saved;

    v_public_after := private.ecommerce_product_public_signature(v_saved);
    if v_public_before is distinct from v_public_after
       or v_product.source_revision is distinct from v_saved.source_revision
       or v_product.source_state is distinct from v_saved.source_state then
      v_updated_count := v_updated_count + 1;
    else
      v_skipped_count := v_skipped_count + 1;
    end if;
    if v_saved.sync_status = 'review' then
      v_review_count := v_review_count + 1;
    end if;
    v_results := v_results || jsonb_build_array(jsonb_build_object(
      'status', case when v_saved.sync_status = 'review' then 'review' else 'updated' end,
      'publishedProductId', v_saved.id
    ));
  end loop;

  select p.* into v_portal
  from public.ecommerce_portals p
  where p.id = v_portal.id;

  v_response := jsonb_build_object(
    'success', true,
    'idempotent', false,
    'updatedCount', v_updated_count,
    'skippedCount', v_skipped_count,
    'reviewCount', v_review_count,
    'staleCount', v_stale_count,
    'conflictCount', v_conflict_count,
    'results', v_results,
    'catalogRevision', v_portal.catalog_revision
  );

  insert into private.ecommerce_catalog_sync_requests (
    license_id, portal_id, idempotency_key, request_hash, response
  ) values (
    v_license_id, v_portal.id, p_idempotency_key, v_request_hash, v_response
  );

  delete from private.ecommerce_catalog_sync_requests
  where created_at < now() - interval '7 days';

  return v_response;
exception
  when unique_violation then
    select r.* into v_existing_request
    from private.ecommerce_catalog_sync_requests r
    where r.license_id = v_license_id
      and r.portal_id = v_portal.id
      and r.idempotency_key = p_idempotency_key;
    if v_existing_request.request_hash = v_request_hash then
      return v_existing_request.response || jsonb_build_object(
        'idempotent', true,
        'catalogRevision', coalesce(
          (select p.catalog_revision from public.ecommerce_portals p where p.id = v_portal.id),
          v_portal.catalog_revision
        )
      );
    end if;
    return private.ecommerce_admin_error('ECOMMERCE_IDEMPOTENCY_CONFLICT');
  when others then
    return private.ecommerce_admin_error(
      'ECOMMERCE_CATALOG_SYNC_FAILED',
      'No se pudo sincronizar el catalogo publicado.'
    );
end;
$function$;


CREATE OR REPLACE FUNCTION public.ecommerce_admin_sync_published_catalog_v2(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_legacy_projections jsonb;
  v_full_hash text;
  v_key_hash text;
  v_internal_key text;
  v_envelope_key text;
  v_result jsonb;
  v_final_result jsonb;
  v_result_item jsonb;
  v_projection jsonb;
  v_product public.ecommerce_published_products%rowtype;
  v_configuration_result jsonb;
  v_configuration_count integer := 0;
  v_catalog_revision bigint;
  v_license_id uuid;
  v_portal_id uuid;
  v_existing private.ecommerce_catalog_sync_requests%rowtype;
begin
  if jsonb_typeof(p_projections) <> 'array'
     or jsonb_array_length(p_projections)<1
     or jsonb_array_length(p_projections)>200
     or nullif(btrim(coalesce(p_idempotency_key,'')),'') is null
     or length(p_idempotency_key)>240 then
    return private.ecommerce_admin_error('ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD');
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_projections) item
    where jsonb_typeof(item)<>'object'
       or not (item ?& array[
         'publishedProductId','localProductRef','sourceRevision','sourceState',
         'sourceAvailable','stockSnapshot','fields','configuration','configurationSourceRevision'
       ])
       or (item-array[
         'publishedProductId','localProductRef','sourceRevision','sourceState',
         'sourceAvailable','stockSnapshot','fields','configuration','configurationSourceRevision'
       ])<>'{}'::jsonb
       or jsonb_typeof(item->'configuration') not in ('object','null')
       or jsonb_typeof(item->'configurationSourceRevision') not in ('string','null')
  ) then
    return private.ecommerce_admin_error('ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD','La proyeccion contiene campos no permitidos.');
  end if;

  select jsonb_agg(value-array['configuration','configurationSourceRevision'] order by ordinality)
  into v_legacy_projections
  from jsonb_array_elements(p_projections) with ordinality;

  v_full_hash := encode(extensions.digest(p_projections::text,'sha256'),'hex');
  v_key_hash := encode(extensions.digest(p_idempotency_key,'sha256'),'hex');
  v_internal_key := 'cfgv2-inner:'||v_key_hash;
  v_envelope_key := 'cfgv2:'||v_key_hash;

  v_result := public.ecommerce_admin_sync_published_catalog(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    v_legacy_projections,v_internal_key,p_expected_catalog_revision
  );
  if coalesce((v_result->>'success')::boolean,false) is false then return v_result; end if;

  select p.license_id,p.portal_id into v_license_id,v_portal_id
  from public.ecommerce_published_products p
  where p.id::text=p_projections->0->>'publishedProductId'
    and p.deleted_at is null;
  if v_license_id is null or v_portal_id is null then raise exception 'ECOMMERCE_PRODUCT_NOT_FOUND'; end if;

  select r.* into v_existing
  from private.ecommerce_catalog_sync_requests r
  where r.license_id=v_license_id and r.portal_id=v_portal_id and r.idempotency_key=v_envelope_key
  limit 1;
  if v_existing.idempotency_key is not null then
    if v_existing.request_hash<>v_full_hash then raise exception 'ECOMMERCE_IDEMPOTENCY_CONFLICT'; end if;
    return v_existing.response||jsonb_build_object('idempotent',true);
  end if;

  for v_result_item in select value from jsonb_array_elements(coalesce(v_result->'results','[]'::jsonb))
  loop
    if not (
      v_result_item->>'status' in ('updated','idempotent')
      or (v_result_item->>'status'='review' and not (v_result_item?'code'))
    ) then continue; end if;

    select value into v_projection
    from jsonb_array_elements(p_projections)
    where value->>'publishedProductId'=v_result_item->>'publishedProductId'
    limit 1;
    if jsonb_typeof(v_projection->'configuration')<>'object' then continue; end if;

    select p.* into v_product
    from public.ecommerce_published_products p
    where p.id::text=v_result_item->>'publishedProductId'
      and p.license_id=v_license_id
      and p.portal_id=v_portal_id
      and p.deleted_at is null
    for update;
    if v_product.id is null then raise exception 'ECOMMERCE_PRODUCT_NOT_FOUND'; end if;

    v_configuration_result := private.ecommerce_apply_product_configuration_checked(
      v_product.license_id,
      v_product.id,
      v_projection->'configuration',
      v_projection->>'configurationSourceRevision',
      v_result_item->>'status' in ('updated','review')
    );
    if coalesce((v_configuration_result->>'success')::boolean,false) is false then
      raise exception 'ECOMMERCE_CONFIGURATION_SYNC_FAILED';
    end if;
    v_configuration_count := v_configuration_count+1;
  end loop;

  select p.catalog_revision into v_catalog_revision
  from public.ecommerce_portals p where p.id=v_portal_id;

  v_final_result := v_result||jsonb_build_object(
    'configurationUpdatedCount',v_configuration_count,
    'catalogRevision',coalesce(v_catalog_revision,(v_result->>'catalogRevision')::bigint)
  );

  insert into private.ecommerce_catalog_sync_requests(
    license_id,portal_id,idempotency_key,request_hash,response
  ) values (v_license_id,v_portal_id,v_envelope_key,v_full_hash,v_final_result);

  return v_final_result;
exception
  when unique_violation then
    select r.* into v_existing
    from private.ecommerce_catalog_sync_requests r
    where r.license_id=v_license_id and r.portal_id=v_portal_id and r.idempotency_key=v_envelope_key;
    if v_existing.request_hash=v_full_hash then return v_existing.response||jsonb_build_object('idempotent',true); end if;
    return private.ecommerce_admin_error('ECOMMERCE_IDEMPOTENCY_CONFLICT','La llave idempotente ya fue utilizada con otro contenido.');
  when others then return private.ecommerce_configuration_error_from_message(sqlerrm);
end;
$function$;


CREATE OR REPLACE FUNCTION public.ecommerce_admin_sync_published_catalog_v3(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_projections jsonb, p_idempotency_key text, p_expected_catalog_revision bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_result jsonb;
  v_legacy jsonb;
  v_projection jsonb;
  v_product_id uuid;
  v_portal_id uuid;
  v_revision bigint;
  v_mode text;
begin
  if jsonb_typeof(p_projections) <> 'array'
     or jsonb_array_length(p_projections) < 1
     or jsonb_array_length(p_projections) > 200
     or exists (select 1 from jsonb_array_elements(p_projections) p
       where jsonb_typeof(p) <> 'object'
          or jsonb_typeof(coalesce(p->'wholesaleTiers','[]'::jsonb)) <> 'array'
          or jsonb_array_length(coalesce(p->'wholesaleTiers','[]'::jsonb)) > 50) then
    return private.ecommerce_admin_error('ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD');
  end if;
  -- This is only a transaction-local request marker. The private writer
  -- re-checks that each target row was already saved as simple_override,
  -- still matches its canonical parent revision, and contains no option groups.
  perform set_config('app.ecommerce_persisted_simple_override_sync', 'true', true);

  -- Persisted publication policy is authoritative during the automatic writer.
  -- Keep variants, but never re-send restaurant option groups for a saved
  -- simple override. Review-only publications do not send hidden configuration.
  select jsonb_agg(
    case
      when current_product.public_configuration_mode = 'simple_override'
        and jsonb_typeof(value->'configuration') = 'object'
        then jsonb_set(
          value - array['businessCapabilityStatus','businessCapabilityReason',
            'publicConfigurationMode','wholesaleEnabled','wholesaleTiers','wholesaleWarnings'],
          '{configuration}',
          jsonb_set(
            jsonb_set(value->'configuration','{optionGroups}','[]'::jsonb,true),
            '{type}',
            to_jsonb(case
              when jsonb_array_length(coalesce(value->'configuration'->'variants','[]'::jsonb)) > 0
                then 'variant_parent'
              else 'simple'
            end),
            true
          ),
          true
        )
      when current_product.public_configuration_mode in ('requires_review','hidden_incompatible')
        or current_product.business_capability_status in ('requires_review','hidden_incompatible')
        then jsonb_set(
          jsonb_set(
            value - array['businessCapabilityStatus','businessCapabilityReason',
              'publicConfigurationMode','wholesaleEnabled','wholesaleTiers','wholesaleWarnings'],
            '{configuration}','null'::jsonb,true
          ),
          '{configurationSourceRevision}','null'::jsonb,true
        )
      else value - array['businessCapabilityStatus','businessCapabilityReason',
        'publicConfigurationMode','wholesaleEnabled','wholesaleTiers','wholesaleWarnings']
    end
    order by ordinality
  ) into v_legacy
  from jsonb_array_elements(p_projections) with ordinality
  left join public.ecommerce_published_products current_product
    on current_product.id = (value->>'publishedProductId')::uuid
   and current_product.deleted_at is null;
  v_result := public.ecommerce_admin_sync_published_catalog_v2(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,
    v_legacy,p_idempotency_key,p_expected_catalog_revision);
  if coalesce((v_result->>'success')::boolean,false) is not true then return v_result; end if;
  for v_projection in select value from jsonb_array_elements(p_projections)
  loop
    v_product_id := (v_projection->>'publishedProductId')::uuid;
    v_mode := coalesce(nullif(v_projection->>'publicConfigurationMode',''),'compatible');
    if v_mode not in ('compatible','requires_review','simple_override','hidden_incompatible') then
      raise exception 'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD';
    end if;
    update public.ecommerce_published_products
    set public_configuration_mode = case when public_configuration_mode='simple_override'
      then 'simple_override' else v_mode end
    where id=v_product_id and public_configuration_mode is distinct from
      case when public_configuration_mode='simple_override' then 'simple_override' else v_mode end;
    perform private.ecommerce_apply_wholesale_tiers(v_product_id,
      coalesce((v_projection->>'wholesaleEnabled')::boolean,false),
      coalesce(v_projection->'wholesaleTiers','[]'::jsonb));
    perform private.ecommerce_reconcile_published_product_capability(v_product_id);
    if v_projection ? 'pharmacyDetails' then
      update public.ecommerce_published_products pp
      set pharmacy_details = case when exists (
        select 1 from public.business_profiles bp where bp.license_id = pp.license_id
          and 'farmacia'::public.business_category = any(bp.business_type)
      ) then private.ecommerce_sanitize_pharmacy_details_v1(v_projection->'pharmacyDetails') else null end
      where pp.id = v_product_id;
    end if;
    if v_portal_id is null then
      select portal_id into v_portal_id from public.ecommerce_published_products where id=v_product_id;
    end if;
  end loop;
  select catalog_revision into v_revision from public.ecommerce_portals where id=v_portal_id;
  return jsonb_set(v_result, '{catalogRevision}', to_jsonb(v_revision), true);
exception when others then
  return private.ecommerce_admin_error(case when sqlerrm like '%WHOLESALE%'
    then 'ECOMMERCE_WHOLESALE_INVALID_PAYLOAD'
    else 'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD' end);
end;
$function$;
