-- Read-only snapshot of production helper definitions used by the deployed catalog RPCs.
-- Captured from odlrhijtfyavryeqivaa on 2026-12-05.
-- These bodies are real deployed helpers; authorization fixture is isolated in 00-authorization-fixture.sql.
-- private.ecommerce_admin_error(p_code text, p_message text, p_details jsonb) md5=9c3f15a32f62507e81059bc530a9962c owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_apply_product_configuration_checked(p_license_id uuid, p_published_product_id uuid, p_configuration jsonb, p_source_revision text, p_revision_already_applied boolean) md5=9494710df5cfe83db484a4acc230092f owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_apply_wholesale_tiers(p_product_id uuid, p_enabled boolean, p_tiers jsonb) md5=b6ef3c6430ff2eb4ae6ccccea8f719fe owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_bump_catalog_revision_on_product_change() md5=afc15728187f4dfa76a93ba5bb703384 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_configuration_error_from_message(p_message text) md5=4ad7c8b96cbac906d5514f4c369435e5 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_license_feature_bool(p_license_id uuid, p_feature_key text, p_default boolean) md5=7f2f4209812244602700acb6af10ae3b owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_parse_source_revision(p_revision text) md5=d695d65c2a570af94b7c747370973bec owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_product_publicly_available(p_product ecommerce_published_products) md5=260368905b1bf7e92b65f5f350fc9384 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_projection_payload_hash(p_projection jsonb) md5=0dea2ca62d8997bf64a655ff6c55c421 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_reconcile_published_product_capability(p_product_id uuid) md5=fe06235728cc6ea566036f85828d8196 owner=postgres security_definer=true config=["search_path=\"\""]
-- private.ecommerce_sanitize_pharmacy_details_v1(p_details jsonb) md5=73f0b939a443840675543312becd2b12 owner=postgres security_definer=false config=["search_path=\"\""]
-- private.ecommerce_source_revision_decision(p_existing_kind text, p_existing_order numeric, p_existing_revision text, p_existing_hash text, p_incoming_kind text, p_incoming_order numeric, p_incoming_revision text, p_incoming_hash text) md5=c0edfb7af5087488d419b746eaf48185 owner=postgres security_definer=true config=["search_path=\"\""]

CREATE OR REPLACE FUNCTION private.ecommerce_admin_error(p_code text, p_message text DEFAULT NULL::text, p_details jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_strip_nulls(jsonb_build_object(
    'success', false,
    'code', coalesce(nullif(btrim(p_code), ''), 'ECOMMERCE_ADMIN_ERROR'),
    'message', coalesce(p_message, case coalesce(nullif(btrim(p_code), ''), 'ECOMMERCE_ADMIN_ERROR')
      when 'LICENSE_NOT_ACTIVE' then 'La licencia no esta activa.'
      when 'ADMIN_DEVICE_REQUIRED' then 'Solo el dispositivo administrador puede configurar el portal online.'
      when 'ECOMMERCE_PORTAL_DISABLED' then 'El portal online no esta disponible para esta licencia.'
      when 'ECOMMERCE_PORTAL_NOT_FOUND' then 'Primero crea el portal online.'
      when 'ECOMMERCE_NAME_REQUIRED' then 'El nombre publico del negocio es obligatorio.'
      when 'ECOMMERCE_STATUS_INVALID' then 'El estado del portal no es valido.'
      when 'ECOMMERCE_SLUG_INVALID' then 'El enlace debe tener entre 3 y 64 caracteres y usar solo minusculas, numeros y guiones.'
      when 'ECOMMERCE_SLUG_TAKEN' then 'Ese enlace ya esta reservado. Elige otro.'
      when 'ECOMMERCE_CUSTOM_SLUG_REQUIRES_PRO' then 'En Plan Free el enlace se genera automaticamente.'
      when 'ECOMMERCE_WHATSAPP_INVALID' then 'Escribe un WhatsApp valido de al menos 8 digitos.'
      when 'ECOMMERCE_DELIVERY_METHOD_REQUIRED' then 'Activa al menos un metodo de entrega.'
      when 'ECOMMERCE_MIN_ORDER_INVALID' then 'El pedido minimo no puede ser negativo.'
      when 'ECOMMERCE_PRODUCT_NOT_FOUND' then 'El producto publicado no existe.'
      when 'ECOMMERCE_PRODUCT_NAME_REQUIRED' then 'El nombre publico del producto es obligatorio.'
      when 'ECOMMERCE_PRODUCT_PRICE_INVALID' then 'El precio publico debe ser igual o mayor que cero.'
      when 'ECOMMERCE_LOCAL_PRODUCT_REF_REQUIRED' then 'Selecciona un producto del catalogo local.'
      when 'ECOMMERCE_CLOUD_CATALOG_REQUIRES_PRO' then 'El catalogo cloud requiere Lanzo Nube.'
      when 'ECOMMERCE_PRODUCT_LIMIT_REACHED' then 'Plan Free permite publicar hasta 10 productos. Actualiza a Lanzo Nube para productos ilimitados.'
      when 'ECOMMERCE_STOCK_VISIBILITY_REQUIRES_PRO' then 'La visibilidad de stock requiere Lanzo Nube.'
      when 'ECOMMERCE_RATE_LIMITED' then 'Demasiadas solicitudes. Espera unos minutos e intenta de nuevo.'
      else 'No se pudo completar la configuracion del portal.'
    end),
    'details', p_details
  ));
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_apply_product_configuration_checked(p_license_id uuid, p_published_product_id uuid, p_configuration jsonb, p_source_revision text DEFAULT NULL::text, p_revision_already_applied boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_product public.ecommerce_published_products%rowtype;
  v_source_product public.pos_products%rowtype;
  v_result jsonb;
  v_incoming_revision jsonb;
  v_current_revision jsonb;
  v_canonical_revision jsonb;
  v_incoming_hash text;
  v_current_hash text;
  v_incoming_normalized text;
  v_current_normalized text;
  v_canonical_normalized text;
  v_canonical_source text;
  v_decision text;
  v_incoming_is_content_revision boolean := false;
  v_allow_same_revision_reconciliation boolean := false;
  v_allow_persisted_simple_override_reconciliation boolean := false;
begin
  if private.ecommerce_lock_configuration_writer(
    p_license_id,
    p_published_product_id
  ) is null then
    raise exception 'ECOMMERCE_PRODUCT_NOT_FOUND';
  end if;

  select p.* into v_product
  from public.ecommerce_published_products p
  where p.id = p_published_product_id
    and p.license_id = p_license_id
    and p.deleted_at is null
  for update;
  if v_product.id is null then
    raise exception 'ECOMMERCE_PRODUCT_NOT_FOUND';
  end if;

  select p.* into v_source_product
  from public.pos_products p
  where p.license_id = p_license_id
    and p.id = v_product.local_product_ref
    and p.deleted_at is null
  limit 1;

  if v_source_product.id is not null then
    v_canonical_source := case
      when coalesce(v_source_product.server_version, 0) > 0
        then 'version:' || v_source_product.server_version::text
      when v_source_product.updated_at is not null
        then 'timestamp:' || floor(extract(epoch from v_source_product.updated_at) * 1000)::bigint::text
      else null
    end;
  end if;

  v_incoming_hash := encode(extensions.digest(p_configuration::text, 'sha256'), 'hex');
  v_current_hash := nullif(v_product.metadata->>'ecommerce_configuration_payload_hash', '');
  v_incoming_revision := private.ecommerce_parse_source_revision(p_source_revision);
  v_current_revision := private.ecommerce_parse_source_revision(
    v_product.metadata->>'ecommerce_configuration_source_revision'
  );
  v_canonical_revision := private.ecommerce_parse_source_revision(v_canonical_source);
  v_incoming_normalized := nullif(v_incoming_revision->>'normalized', '');
  v_current_normalized := nullif(v_current_revision->>'normalized', '');
  v_canonical_normalized := nullif(v_canonical_revision->>'normalized', '');
  v_incoming_is_content_revision := (
    nullif(v_incoming_revision->>'kind', '') = 'opaque'
    and v_incoming_normalized like 'opaque:configuration:%'
  );

  -- Only the v3 explicit "publish without extras" path may reconcile a
  -- configuration whose payload changed at the exact canonical parent revision.
  -- Automatic/background writers never set this transaction-local intent.
  v_allow_same_revision_reconciliation := (
    coalesce(current_setting('app.ecommerce_simple_override_reconcile', true), '') = 'true'
    and v_canonical_normalized is not null
    and v_current_normalized is not null
    and v_incoming_normalized = v_canonical_normalized
    and v_current_normalized = v_incoming_normalized
  );

  -- The background v3 path can reconcile a changed, group-free configuration
  -- only for a product that is already persisted as an explicit simple override.
  -- It remains bound to the current canonical parent revision.
  v_allow_persisted_simple_override_reconciliation := (
    coalesce(current_setting('app.ecommerce_persisted_simple_override_sync', true), '') = 'true'
    and v_product.public_configuration_mode = 'simple_override'
    and v_canonical_normalized is not null
    and v_current_normalized = v_canonical_normalized
    and jsonb_typeof(coalesce(p_configuration->'optionGroups', 'null'::jsonb)) = 'array'
    and jsonb_array_length(coalesce(p_configuration->'optionGroups', '[]'::jsonb)) = 0
  );

  -- Content-addressed revisions are derived from the exact public
  -- configuration payload. They may advance when variants, modifier
  -- availability, or aggregate stock changes without changing the parent
  -- product's canonical revision.
  --
  -- Accept them only when the base catalog projection was already accepted
  -- in this same transaction, or when the payload hash is exactly the one
  -- already stored. A different payload on an idempotent base revision remains
  -- a conflict.
  if v_incoming_is_content_revision then
    if p_revision_already_applied is not true
       and (
         v_current_hash is null
         or v_current_hash <> v_incoming_hash
       )
       and not v_allow_persisted_simple_override_reconciliation then
      raise exception 'ECOMMERCE_CATALOG_SOURCE_CONFLICT';
    end if;
  else
    if v_canonical_normalized is not null
       and v_incoming_normalized is distinct from v_canonical_normalized then
      if p_revision_already_applied is true then
        update public.ecommerce_published_products p
        set sync_status = 'review',
            sync_error_code = 'ECOMMERCE_CONFIGURATION_SOURCE_REVISION_MISMATCH',
            last_sync_attempt_at = now(),
            metadata = coalesce(p.metadata, '{}'::jsonb) || jsonb_build_object(
              'ecommerce_configuration_rejected_revision', v_incoming_normalized,
              'ecommerce_configuration_canonical_revision', v_canonical_normalized
            )
        where p.id = p_published_product_id;

        select p.* into v_product
        from public.ecommerce_published_products p
        where p.id = p_published_product_id;

        return jsonb_build_object(
          'success', true,
          'skipped', true,
          'code', 'ECOMMERCE_CONFIGURATION_SOURCE_REVISION_MISMATCH',
          'product', private.ecommerce_admin_product_jsonb(v_product)
        );
      end if;
      raise exception 'ECOMMERCE_CATALOG_SOURCE_STALE';
    end if;

    -- Dependency-inflated catalog revisions are technical projection state,
    -- not the canonical revision of the parent product configuration.
    if v_canonical_normalized is not null
       and v_current_normalized is distinct from v_canonical_normalized then
      v_current_normalized := null;
      v_current_hash := null;
    end if;

    if v_incoming_normalized is null then
      if v_current_hash is not null and v_current_hash <> v_incoming_hash then
        raise exception 'ECOMMERCE_CATALOG_SOURCE_CONFLICT';
      end if;
    elsif v_current_normalized is not null then
      v_decision := private.ecommerce_source_revision_decision(
        nullif(v_current_revision->>'kind', ''),
        nullif(v_current_revision->>'order', '')::numeric,
        v_current_normalized,
        v_current_hash,
        nullif(v_incoming_revision->>'kind', ''),
        nullif(v_incoming_revision->>'order', '')::numeric,
        v_incoming_normalized,
        v_incoming_hash
      );
      if v_decision = 'stale' then raise exception 'ECOMMERCE_CATALOG_SOURCE_STALE'; end if;
      if v_decision = 'conflict'
         and not v_allow_same_revision_reconciliation
         and not v_allow_persisted_simple_override_reconciliation then
        raise exception 'ECOMMERCE_CATALOG_SOURCE_CONFLICT';
      end if;
    end if;
  end if;

  v_result := private.ecommerce_apply_product_configuration(
    p_license_id,
    p_published_product_id,
    p_configuration,
    null
  );

  update public.ecommerce_published_products p
  set metadata = (
        coalesce(p.metadata, '{}'::jsonb)
        - 'ecommerce_configuration_rejected_revision'
        - 'ecommerce_configuration_canonical_revision'
      ) || jsonb_strip_nulls(jsonb_build_object(
        'ecommerce_configuration_payload_hash', v_incoming_hash,
        'ecommerce_configuration_source_revision', coalesce(
          v_canonical_normalized,
          v_incoming_normalized
        )
      )),
      sync_error_code = case
        when p.sync_error_code = 'ECOMMERCE_CONFIGURATION_SOURCE_REVISION_MISMATCH' then null
        else p.sync_error_code
      end,
      sync_status = case
        when p.sync_error_code = 'ECOMMERCE_CONFIGURATION_SOURCE_REVISION_MISMATCH' then 'synced'
        else p.sync_status
      end
  where p.id = p_published_product_id;

  select p.* into v_product
  from public.ecommerce_published_products p
  where p.id = p_published_product_id;

  return v_result || jsonb_build_object(
    'product', private.ecommerce_admin_product_jsonb(v_product)
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_apply_wholesale_tiers(p_product_id uuid, p_enabled boolean, p_tiers jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_product public.ecommerce_published_products%rowtype;
  v_tier jsonb;
  v_refs text[] := '{}'::text[];
  v_quantities integer[] := '{}'::integer[];
  v_ref text;
  v_min integer;
  v_price numeric;
  v_cost numeric := 0;
  v_row_id uuid;
  v_changed boolean := false;
  v_effective_enabled boolean := false;
  v_count integer;
begin
  select * into v_product
  from public.ecommerce_published_products
  where id = p_product_id and deleted_at is null
  for update;
  if v_product.id is null then raise exception 'ECOMMERCE_PRODUCT_NOT_FOUND'; end if;
  if jsonb_typeof(coalesce(p_tiers, '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(p_tiers, '[]'::jsonb)) > 50 then
    raise exception 'ECOMMERCE_WHOLESALE_INVALID_PAYLOAD';
  end if;

  v_effective_enabled := coalesce(p_enabled, false)
    and private.ecommerce_business_supports_capability(
      v_product.license_id, 'wholesale_pricing'
    );

  -- Disabled or unsupported wholesale is warning-only at the product-policy
  -- layer. Do not materialize payload tiers as already-deleted rows.
  if not v_effective_enabled then
    update public.ecommerce_published_wholesale_tiers
    set deleted_at = now(), updated_at = now()
    where published_product_id = v_product.id and deleted_at is null;
    get diagnostics v_count = row_count;
    v_changed := v_count > 0;

    update public.ecommerce_published_products
    set wholesale_enabled = false,
        wholesale_revision = wholesale_revision + 1
    where id = v_product.id and wholesale_enabled is distinct from false;
    get diagnostics v_count = row_count;
    return jsonb_build_object(
      'success', true,
      'changed', v_changed or v_count > 0,
      'warningCode', case when p_enabled then 'WHOLESALE_NOT_SUPPORTED' end
    );
  end if;

  select coalesce(p.cost, 0) into v_cost
  from public.pos_products p
  where p.license_id = v_product.license_id
    and p.id = v_product.local_product_ref
    and p.deleted_at is null;

  for v_tier in select value
    from jsonb_array_elements(coalesce(p_tiers, '[]'::jsonb))
  loop
    if jsonb_typeof(v_tier) <> 'object'
       or not (v_tier ?& array['minQuantity','unitPrice'])
       or (v_tier - array[
         'sourceTierRef','minQuantity','unitPrice','displayOrder',
         'sourceAvailable','warningCode'
       ]) <> '{}'::jsonb then
      raise exception 'ECOMMERCE_WHOLESALE_INVALID_PAYLOAD';
    end if;
    begin
      v_min := (v_tier->>'minQuantity')::integer;
      v_ref := coalesce(
        nullif(btrim(v_tier->>'sourceTierRef'), ''),
        'min:' || v_min::text
      );
      v_price := round((v_tier->>'unitPrice')::numeric, 2);
    exception when others then
      raise exception 'ECOMMERCE_WHOLESALE_INVALID_PAYLOAD';
    end;
    if length(v_ref) > 160 or v_min < 1 or v_min > 1000000
       or v_price < 0 or v_min = any(v_quantities) or v_ref = any(v_refs) then
      raise exception 'ECOMMERCE_WHOLESALE_INVALID_PAYLOAD';
    end if;
    v_refs := array_append(v_refs, v_ref);
    v_quantities := array_append(v_quantities, v_min);

    -- The locked parent serializes writers. Reuse active or soft-deleted
    -- logical identities instead of growing tombstone chains.
    select id into v_row_id
    from public.ecommerce_published_wholesale_tiers
    where published_product_id = v_product.id
      and (source_tier_ref = v_ref or min_quantity = v_min)
    order by (deleted_at is null) desc, created_at, id
    limit 1
    for update;

    if v_row_id is null then
      insert into public.ecommerce_published_wholesale_tiers (
        published_product_id, portal_id, license_id, source_tier_ref,
        min_quantity, unit_price, display_order, source_available,
        is_available, metadata
      ) values (
        v_product.id, v_product.portal_id, v_product.license_id, v_ref,
        v_min, v_price, coalesce((v_tier->>'displayOrder')::integer, 0),
        coalesce((v_tier->>'sourceAvailable')::boolean, true)
          and not (v_cost > 0 and v_price < v_cost),
        not (v_cost > 0 and v_price < v_cost),
        jsonb_strip_nulls(jsonb_build_object(
          'warningCode', case when v_cost > 0 and v_price < v_cost
            then 'WHOLESALE_TIER_BELOW_COST' end
        ))
      ) returning id into v_row_id;
      v_changed := true;
    else
      update public.ecommerce_published_wholesale_tiers
      set source_tier_ref = v_ref,
          min_quantity = v_min,
          unit_price = v_price,
          display_order = coalesce((v_tier->>'displayOrder')::integer, 0),
          source_available = coalesce((v_tier->>'sourceAvailable')::boolean, true)
            and not (v_cost > 0 and v_price < v_cost),
          is_available = not (v_cost > 0 and v_price < v_cost),
          metadata = jsonb_strip_nulls(jsonb_build_object(
            'warningCode', case when v_cost > 0 and v_price < v_cost
              then 'WHOLESALE_TIER_BELOW_COST' end
          )),
          deleted_at = null,
          updated_at = now()
      where id = v_row_id
        and (source_tier_ref, min_quantity, unit_price, display_order,
             source_available, is_available, metadata, deleted_at)
          is distinct from
            (v_ref, v_min, v_price,
             coalesce((v_tier->>'displayOrder')::integer, 0),
             coalesce((v_tier->>'sourceAvailable')::boolean, true)
               and not (v_cost > 0 and v_price < v_cost),
             not (v_cost > 0 and v_price < v_cost),
             jsonb_strip_nulls(jsonb_build_object(
               'warningCode', case when v_cost > 0 and v_price < v_cost
                 then 'WHOLESALE_TIER_BELOW_COST' end
             )), null::timestamptz);
      get diagnostics v_count = row_count;
      v_changed := v_changed or v_count > 0;
    end if;
  end loop;

  update public.ecommerce_published_wholesale_tiers
  set deleted_at = now(), updated_at = now()
  where published_product_id = v_product.id
    and deleted_at is null
    and not (source_tier_ref = any(v_refs));
  get diagnostics v_count = row_count;
  v_changed := v_changed or v_count > 0;

  update public.ecommerce_published_products
  set wholesale_enabled = exists (
        select 1 from public.ecommerce_published_wholesale_tiers t
        where t.published_product_id = v_product.id and t.deleted_at is null
          and t.source_available and t.is_available
      ),
      wholesale_revision = wholesale_revision + 1
  where id = v_product.id
    and (
      wholesale_enabled is distinct from exists (
        select 1 from public.ecommerce_published_wholesale_tiers t
        where t.published_product_id = v_product.id and t.deleted_at is null
          and t.source_available and t.is_available
      )
      or v_changed
    );
  get diagnostics v_count = row_count;
  return jsonb_build_object('success', true, 'changed', v_changed or v_count > 0);
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_bump_catalog_revision_on_product_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_old_signature jsonb;
  v_new_signature jsonb;
  v_portal_id uuid;
begin
  if tg_op = 'INSERT' then
    v_old_signature := null;
    v_new_signature := private.ecommerce_product_public_signature(new);
    v_portal_id := new.portal_id;
  elsif tg_op = 'DELETE' then
    v_old_signature := private.ecommerce_product_public_signature(old);
    v_new_signature := null;
    v_portal_id := old.portal_id;
  else
    v_old_signature := private.ecommerce_product_public_signature(old);
    v_new_signature := private.ecommerce_product_public_signature(new);
    v_portal_id := new.portal_id;
  end if;

  if v_old_signature is distinct from v_new_signature then
    update public.ecommerce_portals
    set catalog_revision = catalog_revision + 1
    where id = v_portal_id;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_configuration_error_from_message(p_message text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select private.ecommerce_admin_error(
    case
      when p_message like 'ECOMMERCE_CONFIGURATION_OPTION_LIMIT_EXCEEDED%' then 'ECOMMERCE_CONFIGURATION_OPTION_LIMIT_EXCEEDED'
      when p_message like 'ECOMMERCE_CONFIGURATION_CROSS_LICENSE_REFERENCE%' then 'ECOMMERCE_CONFIGURATION_CROSS_LICENSE_REFERENCE'
      when p_message like 'ECOMMERCE_VARIANT_SOURCE_NOT_FOUND%' then 'ECOMMERCE_VARIANT_SOURCE_NOT_FOUND'
      when p_message like 'ECOMMERCE_OPTION_INGREDIENT_NOT_FOUND%' then 'ECOMMERCE_OPTION_INGREDIENT_NOT_FOUND'
      when p_message like 'ECOMMERCE_OPTION_GROUP_SELECTION_INVALID%' then 'ECOMMERCE_OPTION_GROUP_SELECTION_INVALID'
      when p_message like 'ECOMMERCE_VARIANT_OPTION_VALUES_REQUIRED%' then 'ECOMMERCE_VARIANT_OPTION_VALUES_REQUIRED'
      when p_message like 'ECOMMERCE_VARIANT_OPTION_VALUE_INVALID%' then 'ECOMMERCE_VARIANT_OPTION_VALUE_INVALID'
      when p_message like 'ECOMMERCE_PRODUCT_NOT_FOUND%' then 'ECOMMERCE_PRODUCT_NOT_FOUND'
      when p_message like 'ECOMMERCE_CATALOG_SOURCE_STALE%' then 'ECOMMERCE_CATALOG_SOURCE_STALE'
      when p_message like 'ECOMMERCE_CATALOG_SOURCE_CONFLICT%' then 'ECOMMERCE_CATALOG_SOURCE_CONFLICT'
      when p_message like 'ECOMMERCE_CATALOG_REVISION_CHANGED%' then 'ECOMMERCE_CATALOG_REVISION_CHANGED'
      when p_message like 'ECOMMERCE_IDEMPOTENCY_CONFLICT%' then 'ECOMMERCE_IDEMPOTENCY_CONFLICT'
      when p_message like 'ECOMMERCE_CONFIGURATION_INVALID%' then 'ECOMMERCE_CONFIGURATION_INVALID'
      else 'ECOMMERCE_CONFIGURATION_SYNC_FAILED'
    end,
    case
      when p_message like 'ECOMMERCE_CONFIGURATION_OPTION_LIMIT_EXCEEDED%' then 'La configuracion supera el limite de opciones permitido.'
      when p_message like 'ECOMMERCE_CONFIGURATION_CROSS_LICENSE_REFERENCE%' then 'La configuracion contiene una referencia que no pertenece a esta licencia.'
      when p_message like 'ECOMMERCE_VARIANT_SOURCE_NOT_FOUND%' then 'Una variante ya no existe en el catalogo autorizado.'
      when p_message like 'ECOMMERCE_OPTION_INGREDIENT_NOT_FOUND%' then 'Un ingrediente de una opcion ya no existe en el catalogo autorizado.'
      when p_message like 'ECOMMERCE_OPTION_GROUP_SELECTION_INVALID%' then 'Los limites de seleccion del grupo no son validos.'
      when p_message like 'ECOMMERCE_VARIANT_OPTION_VALUES_REQUIRED%' then 'Cada variante debe indicar su combinacion de atributos.'
      when p_message like 'ECOMMERCE_VARIANT_OPTION_VALUE_INVALID%' then 'Una variante contiene un atributo invalido.'
      when p_message like 'ECOMMERCE_PRODUCT_NOT_FOUND%' then 'El producto publicado no existe.'
      when p_message like 'ECOMMERCE_CATALOG_SOURCE_STALE%' then 'Un dispositivo tiene una version anterior del producto.'
      when p_message like 'ECOMMERCE_CATALOG_SOURCE_CONFLICT%' then 'La revision del producto requiere reconciliacion.'
      when p_message like 'ECOMMERCE_CATALOG_REVISION_CHANGED%' then 'El catalogo cambio durante la sincronizacion.'
      when p_message like 'ECOMMERCE_IDEMPOTENCY_CONFLICT%' then 'La llave idempotente ya fue utilizada con otro contenido.'
      when p_message like 'ECOMMERCE_CONFIGURATION_INVALID%' then 'La configuracion contiene referencias o valores invalidos.'
      else 'No se pudo sincronizar la configuracion del producto.'
    end
  );
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_license_feature_bool(p_license_id uuid, p_feature_key text, p_default boolean DEFAULT false)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_value text;
begin
  v_value := private.ecommerce_license_feature_text(p_license_id, p_feature_key);

  if v_value is null then
    return p_default;
  end if;

  return v_value::boolean;
exception
  when others then
    return p_default;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_parse_source_revision(p_revision text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_revision text;
  v_value text;
begin
  v_revision := left(nullif(btrim(coalesce(p_revision, '')), ''), 160);
  if v_revision is null then
    return jsonb_build_object(
      'normalized', null,
      'kind', null,
      'order', null,
      'comparable', false
    );
  end if;

  if v_revision ~ '^version:[0-9]+([.][0-9]+)?$' then
    v_value := substring(v_revision from length('version:') + 1);
    return jsonb_build_object(
      'normalized', v_revision,
      'kind', 'version',
      'order', v_value::numeric,
      'comparable', true
    );
  end if;

  if v_revision ~ '^timestamp:[0-9]+$' then
    v_value := substring(v_revision from length('timestamp:') + 1);
    return jsonb_build_object(
      'normalized', v_revision,
      'kind', 'timestamp',
      'order', v_value::numeric,
      'comparable', true
    );
  end if;

  if v_revision like 'opaque:%' then
    return jsonb_build_object(
      'normalized', v_revision,
      'kind', 'opaque',
      'order', null,
      'comparable', false
    );
  end if;

  return jsonb_build_object(
    'normalized', 'opaque:' || left(v_revision, 153),
    'kind', 'opaque',
    'order', null,
    'comparable', false
  );
exception
  when others then
    return jsonb_build_object(
      'normalized', null,
      'kind', null,
      'order', null,
      'comparable', false
    );
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_product_publicly_available(p_product ecommerce_published_products)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_product.id is null or p_product.deleted_at is not null
     or p_product.is_published is not true
     or p_product.manual_available is not true then return false; end if;
  if p_product.business_capability_status not in ('compatible','simple_override')
     or p_product.public_configuration_mode in ('requires_review','hidden_incompatible')
     then return false; end if;
  if private.loy_store_pharmacy_sellable_stock(p_product) <= 0 then return false; end if;
  if p_product.requires_configuration is not true then
    return p_product.is_available is true;
  end if;
  if p_product.availability_source = 'unverified' then return false; end if;
  if p_product.has_variants is true then
    return exists(
      select 1 from public.ecommerce_published_product_variants v
      where v.published_product_id = p_product.id
        and v.portal_id = p_product.portal_id
        and v.license_id = p_product.license_id
        and v.deleted_at is null and v.manual_available
        and v.source_available and v.is_available
    );
  end if;
  if p_product.availability_source = 'not_tracked' then return true; end if;
  if p_product.source_available is not true then return false; end if;
  if p_product.stock_mode in ('status','exact','reserve_on_confirm')
     and p_product.stock_snapshot is not null
     and p_product.stock_snapshot <= 0 then return false; end if;
  return true;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_projection_payload_hash(p_projection jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case coalesce(p_projection->>'sourceState', '')
    when 'unverified' then
      'unverified:' || encode(
        extensions.digest(coalesce(p_projection, '{}'::jsonb)::text, 'sha256'),
        'hex'
      )
    when 'source_missing' then
      'source-missing:' || encode(
        extensions.digest(coalesce(p_projection, '{}'::jsonb)::text, 'sha256'),
        'hex'
      )
    else encode(
      extensions.digest(coalesce(p_projection, '{}'::jsonb)::text, 'sha256'),
      'hex'
    )
  end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_reconcile_published_product_capability(p_product_id uuid)
 RETURNS ecommerce_published_products
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_product public.ecommerce_published_products%rowtype;
  v_types text[];
  v_has_source_modifiers boolean := false;
  v_supports_modifiers boolean := false;
  v_supports_wholesale boolean := false;
  v_status text;
  v_reason text;
  v_mode text;
  v_wholesale boolean;
  v_is_published boolean;
begin
  select * into v_product
  from public.ecommerce_published_products
  where id = p_product_id and deleted_at is null
  for update;
  if v_product.id is null then return v_product; end if;

  v_types := private.ecommerce_normalized_business_types(v_product.license_id);
  v_supports_modifiers := private.ecommerce_business_supports_capability(
    v_product.license_id, 'restaurant_modifiers');
  v_supports_wholesale := private.ecommerce_business_supports_capability(
    v_product.license_id, 'wholesale_pricing');
  select coalesce(jsonb_typeof(p.modifiers) = 'array'
    and jsonb_array_length(p.modifiers) > 0, false)
  into v_has_source_modifiers
  from public.pos_products p
  where p.license_id = v_product.license_id
    and p.id = v_product.local_product_ref and p.deleted_at is null;

  v_wholesale := v_product.wholesale_enabled and v_supports_wholesale;
  if coalesce(array_length(v_types, 1), 0) = 0 then
    v_status := 'requires_review';
    v_reason := 'BUSINESS_TYPE_UNKNOWN';
    v_mode := case when v_product.public_configuration_mode = 'simple_override'
      then 'simple_override' else 'requires_review' end;
    v_wholesale := false;
  elsif v_has_source_modifiers and not v_supports_modifiers
        and v_product.public_configuration_mode <> 'simple_override' then
    v_status := 'requires_review';
    v_reason := 'RESTAURANT_MODIFIERS_NOT_SUPPORTED';
    v_mode := 'requires_review';
  elsif v_product.public_configuration_mode = 'simple_override' then
    v_status := 'simple_override';
    v_reason := case when v_has_source_modifiers and not v_supports_modifiers
      then 'RESTAURANT_MODIFIERS_NOT_SUPPORTED' end;
    v_mode := 'simple_override';
  else
    v_status := 'compatible';
    v_reason := null;
    v_mode := 'compatible';
  end if;

  v_is_published := v_product.is_published
    and v_status in ('compatible', 'simple_override')
    and v_mode in ('compatible', 'simple_override');

  update public.ecommerce_published_products
  set business_capability_status = v_status,
      business_capability_reason = v_reason,
      public_configuration_mode = v_mode,
      wholesale_enabled = v_wholesale,
      is_published = v_is_published,
      configuration_type = case when v_mode = 'simple_override'
        and not has_variants then 'simple' else configuration_type end,
      has_option_groups = case when v_mode = 'simple_override'
        then false else has_option_groups end,
      requires_configuration = case when v_mode = 'simple_override'
        then has_variants else requires_configuration end
  where id = v_product.id
    and (business_capability_status, business_capability_reason,
         public_configuration_mode, wholesale_enabled, is_published,
         configuration_type, has_option_groups, requires_configuration)
      is distinct from
        (v_status, v_reason, v_mode, v_wholesale, v_is_published,
         case when v_mode = 'simple_override' and not has_variants
           then 'simple' else configuration_type end,
         case when v_mode = 'simple_override' then false else has_option_groups end,
         case when v_mode = 'simple_override' then has_variants
           else requires_configuration end);

  if v_mode in ('simple_override','requires_review','hidden_incompatible') then
    update public.ecommerce_published_option_groups
    set deleted_at = now(), updated_at = now()
    where published_product_id = v_product.id and deleted_at is null;
    update public.ecommerce_published_options
    set deleted_at = now(), updated_at = now()
    where published_product_id = v_product.id and deleted_at is null;
  end if;
  if not v_wholesale then
    update public.ecommerce_published_wholesale_tiers
    set deleted_at = now(), updated_at = now()
    where published_product_id = v_product.id and deleted_at is null;
  end if;
  select * into v_product from public.ecommerce_published_products
  where id = p_product_id;
  return v_product;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_sanitize_pharmacy_details_v1(p_details jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case when jsonb_typeof(p_details) <> 'object' then null else
    nullif(jsonb_strip_nulls(jsonb_build_object(
      'laboratory', case when jsonb_typeof(p_details->'laboratory') = 'string'
        then nullif(left(btrim(p_details->>'laboratory'),160),'') end,
      'activeSubstance', case when jsonb_typeof(p_details->'activeSubstance') = 'string'
        then nullif(left(btrim(p_details->>'activeSubstance'),500),'') end,
      'concentration', case when jsonb_typeof(p_details->'concentration') = 'string'
        then nullif(left(btrim(p_details->>'concentration'),160),'') end,
      'dosageForm', case when jsonb_typeof(p_details->'dosageForm') = 'string'
        then nullif(left(btrim(p_details->>'dosageForm'),120),'') end,
      'presentation', case when jsonb_typeof(p_details->'presentation') = 'string'
        then nullif(left(btrim(p_details->>'presentation'),160),'') end
    )), '{}'::jsonb)
  end;
$function$
;

CREATE OR REPLACE FUNCTION private.ecommerce_source_revision_decision(p_existing_kind text, p_existing_order numeric, p_existing_revision text, p_existing_hash text, p_incoming_kind text, p_incoming_order numeric, p_incoming_revision text, p_incoming_hash text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_incoming_hash like 'unverified:%' then
    if p_existing_kind in ('version', 'timestamp')
       and p_incoming_kind = p_existing_kind
       and p_existing_order is not null
       and p_incoming_order is not null then
      if p_incoming_order < p_existing_order then return 'stale'; end if;
      return 'apply';
    end if;
    if p_existing_revision is not distinct from p_incoming_revision then return 'apply'; end if;
    if p_existing_revision is null and p_existing_hash is null then return 'apply'; end if;
    return 'conflict';
  end if;

  if p_incoming_hash like 'source-missing:%' then
    if p_existing_hash is null and p_existing_revision is null then return 'apply'; end if;
    if p_existing_kind in ('version', 'timestamp')
       and p_incoming_kind = p_existing_kind
       and p_existing_order is not null
       and p_incoming_order is not null then
      if p_incoming_order < p_existing_order then return 'stale'; end if;
      if p_incoming_order = p_existing_order and p_existing_hash = p_incoming_hash then return 'idempotent'; end if;
      return 'apply';
    end if;
    if p_incoming_kind is null and p_incoming_revision is null then
      if p_existing_hash = p_incoming_hash then return 'idempotent'; end if;
      if p_existing_kind in ('version', 'timestamp') then return 'apply'; end if;
      if p_existing_kind is null and p_existing_revision is null then return 'apply'; end if;
      return 'conflict';
    end if;
    if p_existing_kind = 'opaque' and p_incoming_kind = 'opaque' then
      if p_existing_revision is distinct from p_incoming_revision then return 'conflict'; end if;
      if p_existing_hash = p_incoming_hash then return 'idempotent'; end if;
      return 'apply';
    end if;
    return 'conflict';
  end if;

  if p_existing_hash like 'source-missing:%' then
    if p_incoming_kind in ('version', 'timestamp') and p_incoming_order is not null then
      if p_existing_kind = p_incoming_kind
         and p_existing_order is not null
         and p_incoming_order < p_existing_order then
        return 'stale';
      end if;
      return 'apply';
    end if;
    if p_existing_kind = 'opaque' and p_incoming_kind = 'opaque' then
      if p_existing_revision is not distinct from p_incoming_revision then return 'apply'; end if;
      return 'conflict';
    end if;
    if p_existing_kind is null and p_incoming_kind is null
       and p_existing_revision is null and p_incoming_revision is null then
      return 'apply';
    end if;
    return 'conflict';
  end if;

  if p_existing_hash is null then
    if p_existing_revision is null then return 'apply'; end if;
    return 'conflict';
  end if;

  if p_existing_kind in ('version', 'timestamp')
     and p_incoming_kind = p_existing_kind
     and p_existing_order is not null
     and p_incoming_order is not null then
    if p_incoming_order < p_existing_order then return 'stale'; end if;
    if p_incoming_order > p_existing_order then return 'apply'; end if;
    if p_existing_hash = p_incoming_hash then return 'idempotent'; end if;

    if p_existing_kind = 'version'
       and p_existing_order between 946684800000 and 4102444800000 then
      return 'apply';
    end if;

    return 'conflict';
  end if;

  if p_existing_kind = 'opaque' and p_incoming_kind = 'opaque'
     and p_existing_revision = p_incoming_revision
     and p_existing_hash = p_incoming_hash then return 'idempotent'; end if;
  if p_existing_kind is null and p_incoming_kind is null
     and p_existing_hash = p_incoming_hash then return 'idempotent'; end if;
  return 'conflict';
end;
$function$
;
