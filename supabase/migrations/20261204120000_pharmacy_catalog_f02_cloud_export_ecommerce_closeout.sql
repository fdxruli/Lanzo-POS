-- F02 closeout: preserve the pharmacy field through the legacy sync RPC,
-- publish only accepted projections, and include pharmacy data in the public
-- catalog revision signature so cached pages are invalidated correctly.

do $f02_ecommerce_closeout$
declare
  v_definition text;
  v_anchor text;
  v_replacement text;
  v_anchor_count integer;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_product_public_signature(public.ecommerce_published_products)'::regprocedure
  );
  v_anchor := '''options'', p_product.options';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 or pg_catalog.strpos(v_definition, 'p_product.pharmacy_details') > 0 then
    raise exception 'PHARMACY_F02_PUBLIC_SIGNATURE_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '''pharmacy'', p_product.pharmacy_details, ' || v_anchor);
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure
  );
  v_anchor := '''wholesaleWarnings'']';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 3
     or pg_catalog.strpos(v_definition, '''pharmacyDetails'']') > 0
     or pg_catalog.strpos(v_definition, '''pharmacyDetailsOnly'']') > 0 then
    raise exception 'PHARMACY_F02_CATALOG_SYNC_PROJECTION_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '''wholesaleWarnings'',''pharmacyDetails'',''pharmacyDetailsOnly'']');

  v_anchor := '    v_product_id := (v_projection->>''publishedProductId'')::uuid;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_ONLY_SCOPE_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '    if jsonb_typeof(v_projection->''pharmacyDetailsOnly'') not in (''boolean'',''null'') then' || E'\n' ||
    '      raise exception ''PHARMACY_F02_PHARMACY_ONLY_FLAG_INVALID'';' || E'\n' ||
    '    end if;' || E'\n' || v_anchor || E'\n' ||
    '    if coalesce((v_projection->>''pharmacyDetailsOnly'')::boolean,false)' || E'\n' ||
    '       and (jsonb_typeof(v_projection->''pharmacyDetails'') is distinct from ''object''' || E'\n' ||
    '         or not exists (' || E'\n' ||
    '         select 1 from public.ecommerce_published_products pp' || E'\n' ||
    '         join public.business_profiles bp on bp.license_id = pp.license_id' || E'\n' ||
    '         where pp.id = v_product_id and pp.deleted_at is null' || E'\n' ||
    '           and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '       )) then' || E'\n' ||
    '      raise exception ''PHARMACY_F02_PHARMACY_ONLY_CONTEXT_INVALID'';' || E'\n' ||
    '    end if;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  v_anchor := 'where id=v_product_id and public_configuration_mode is distinct from' || E'\n' ||
    '      case when public_configuration_mode=''simple_override'' then ''simple_override'' else v_mode end;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_ONLY_MODE_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    'where id=v_product_id and public_configuration_mode is distinct from' || E'\n' ||
    '      case when public_configuration_mode=''simple_override'' then ''simple_override'' else v_mode end' || E'\n' ||
    '      and not coalesce((v_projection->>''pharmacyDetailsOnly'')::boolean,false);');

  v_anchor := '    perform private.ecommerce_apply_wholesale_tiers(v_product_id,';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_ONLY_COMMERCIAL_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '    if not coalesce((v_projection->>''pharmacyDetailsOnly'')::boolean,false) then' || E'\n' || v_anchor);

  v_anchor := '    perform private.ecommerce_reconcile_published_product_capability(v_product_id);';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_ONLY_CAPABILITY_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    v_anchor || E'\n    end if;');

  v_anchor := '    if v_projection ? ''pharmacyDetails'' then';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_ACCEPTED_PROJECTION_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '    if v_projection ? ''pharmacyDetails'' and exists (' || E'\n' ||
    '      select 1 from jsonb_array_elements(coalesce(v_result->''results'',''[]''::jsonb)) accepted_result' || E'\n' ||
    '      where accepted_result->>''publishedProductId'' = v_projection->>''publishedProductId''' || E'\n' ||
    '        and accepted_result->>''status'' in (''updated'',''idempotent'')' || E'\n' ||
    '        and not (accepted_result ? ''code'')' || E'\n' ||
    '    ) then';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  execute v_definition;
end;
$f02_ecommerce_closeout$;
