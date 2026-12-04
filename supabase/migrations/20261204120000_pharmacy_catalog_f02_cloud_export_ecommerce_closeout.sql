-- F02 ecommerce closeout: keep ordinary commercial projections live, give
-- pharmacy details their own current-source guard, and include them in the
-- public signature used by the catalog revision/cache trigger.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create or replace function private.ecommerce_f02_pharmacy_projection_is_current_v1(
  p_license_id uuid,
  p_published_product_id uuid,
  p_projection jsonb
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $function$
declare
  v_published public.ecommerce_published_products%rowtype;
  v_source public.pos_products%rowtype;
  v_laboratory public.pos_laboratories%rowtype;
  v_is_pharmacy boolean;
  v_expected_revision text;
  v_expected_pharmacy_revision jsonb;
  v_laboratory_revision text;
  v_details jsonb;
begin
  if jsonb_typeof(p_projection) is distinct from 'object' then return false; end if;

  select pp.* into v_published
  from public.ecommerce_published_products pp
  where pp.id = p_published_product_id
    and pp.license_id = p_license_id
    and pp.deleted_at is null
    and pp.is_published is true
  for update;
  if v_published.id is null or v_published.local_product_ref is null then return false; end if;
  if p_projection->>'publishedProductId' is distinct from v_published.id::text
     or p_projection->>'localProductRef' is distinct from v_published.local_product_ref::text then
    return false;
  end if;

  select 'farmacia'::public.business_category = any(bp.business_type)
  into v_is_pharmacy
  from public.business_profiles bp
  where bp.license_id = p_license_id
  for share;
  if coalesce(v_is_pharmacy, false) is false then return false; end if;

  select p.* into v_source
  from public.pos_products p
  where p.license_id = p_license_id
    and p.id = v_published.local_product_ref
    and p.deleted_at is null
  for share;
  if v_source.id is null then return false; end if;

  -- New clients carry an exact per-entity pharmacy vector. Keep the commercial
  -- sourceRevision independent: it may be ordered by current product, batch,
  -- and other commerce dependencies.
  if coalesce(v_source.server_version, 0) > 0 then
    v_expected_revision := 'version:' || v_source.server_version::text;
  elsif v_source.updated_at is not null then
    v_expected_revision := 'timestamp:' ||
      floor(extract(epoch from v_source.updated_at) * 1000)::bigint::text;
  else
    return false;
  end if;
  -- Pre-F02 clients without pharmacyDetails retain normal v2 commercial
  -- synchronization and cannot write pharmacy data through v3.
  if not (p_projection ? 'pharmacyDetails') then return true; end if;

  v_details := coalesce(p_projection->'pharmacyDetails', 'null'::jsonb);
  if jsonb_typeof(v_details) not in ('object', 'null') then return false; end if;

  if v_source.laboratory_id is null then
    v_laboratory_revision := null;
    if nullif(btrim(coalesce(v_details->>'laboratory', '')), '') is not null then
      return false;
    end if;
  else
    select l.* into v_laboratory
    from public.pos_laboratories l
    where l.license_id = p_license_id
      and l.id = v_source.laboratory_id
      and l.deleted_at is null
    for share;
    if v_laboratory.id is null then return false; end if;
    if coalesce(v_laboratory.server_version, 0) > 0 then
      v_laboratory_revision := 'version:' || v_laboratory.server_version::text;
    elsif v_laboratory.updated_at is not null then
      v_laboratory_revision := 'timestamp:' ||
        floor(extract(epoch from v_laboratory.updated_at) * 1000)::bigint::text;
    else
      return false;
    end if;
    if v_details->>'laboratory' is distinct from v_laboratory.name then
      return false;
    end if;
  end if;

  v_expected_pharmacy_revision := jsonb_build_object(
    'productRevision', v_expected_revision,
    'laboratoryId', v_source.laboratory_id,
    'laboratoryRevision', v_laboratory_revision
  );
  if p_projection ? 'pharmacySourceRevision' then
    if jsonb_typeof(p_projection->'pharmacySourceRevision') is distinct from 'object'
       or p_projection->'pharmacySourceRevision' is distinct from v_expected_pharmacy_revision then
      return false;
    end if;
  else
    -- Existing F02 clients omit the vector. Keep their commercial revision
    -- contract intact and still require the exact current canonical lab name.
    if nullif(btrim(coalesce(p_projection->>'sourceRevision', '')), '') is null then
      return false;
    end if;
  end if;

  return true;
end;
$function$;

alter function private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)
  owner to postgres;
revoke all on function private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)
  from public, anon, authenticated, service_role;

do $f02_ecommerce_contract_closeout$
declare
  v_definition text;
  v_anchor text;
  v_replacement text;
  v_anchor_count integer;
begin
  -- Public cache signatures are derived from the public projection itself.
  -- F02 already adds pharmacy_details to the public JSON builder in production;
  -- retain that contract and only patch the actual builder if an older deployed
  -- definition is encountered. The signature function is a wrapper around it.
  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure
  );
  if pg_catalog.strpos(v_definition, '''pharmacy'', p_product.pharmacy_details') = 0 then
    v_anchor := '''options'', p_product.options';
    v_anchor_count := (
      pg_catalog.length(v_definition)
      - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
    ) / pg_catalog.length(v_anchor);
    if v_anchor_count <> 1 then
      raise exception 'PHARMACY_F02_PUBLIC_PROJECTION_ANCHOR_INVALID';
    end if;
    v_definition := pg_catalog.replace(v_definition, v_anchor,
      '''pharmacy'', p_product.pharmacy_details, ' || v_anchor);
    execute v_definition;
  end if;

  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_product_public_signature(public.ecommerce_published_products)'::regprocedure
  );
  if pg_catalog.strpos(v_definition, 'private.ecommerce_product_public_jsonb(') = 0 then
    raise exception 'PHARMACY_F02_PUBLIC_SIGNATURE_CONTRACT_INVALID';
  end if;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure
  );

  -- The old pharmacyDetailsOnly mode sent copied public commerce values and
  -- could freeze later stock/price/configuration changes. Clients using it
  -- must refresh before retrying; ordinary complete projections stay on v2.
  v_anchor := '  if jsonb_typeof(p_projections) <> ''array''';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_CATALOG_SYNC_VALIDATION_ANCHOR_INVALID';
  end if;
  v_replacement := v_anchor;
  -- Add rejection only after v3 has established its array/size bounds.
  v_anchor := '  -- This is only a transaction-local request marker.';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_CATALOG_SYNC_MODE_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '  v_auth := private.ecommerce_admin_authorize_v2(' || E'\n' ||
    '    p_license_key := p_license_key,' || E'\n' ||
    '    p_device_fingerprint := p_device_fingerprint,' || E'\n' ||
    '    p_security_token := p_security_token,' || E'\n' ||
    '    p_staff_session_token := p_staff_session_token,' || E'\n' ||
    '    p_rpc_name := ''ecommerce_admin_sync_published_catalog''' || E'\n' ||
    '  );' || E'\n' ||
    '  if coalesce((v_auth->>''success'')::boolean,false) is false then return v_auth; end if;' || E'\n' ||
    '  v_license_id := (v_auth->>''license_id'')::uuid;' || E'\n' ||
    '  select p.id into v_portal_id' || E'\n' ||
    '  from public.ecommerce_portals p' || E'\n' ||
    '  where p.license_id = v_license_id and p.deleted_at is null' || E'\n' ||
    '  limit 1 for update;' || E'\n' ||
    '  if v_portal_id is null then return private.ecommerce_admin_error(''ECOMMERCE_PORTAL_NOT_FOUND''); end if;' || E'\n' ||
    '  if exists (' || E'\n' ||
    '    select 1 from jsonb_array_elements(p_projections) item' || E'\n' ||
    '    where lower(coalesce(item->>''pharmacyDetailsOnly'',''false'')) = ''true''' || E'\n' ||
    '  ) then return private.ecommerce_admin_error(''ECOMMERCE_PHARMACY_LEGACY_PROJECTION_REQUIRES_REFRESH''); end if;' || E'\n' || v_anchor;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  -- Keep the already-authorized tenant scope on every subsequent catalog read
  -- and mutation in the v3 wrapper, including legacy public configuration
  -- normalization and pharmaceutical detail writes.
  v_anchor := '   and current_product.deleted_at is null;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_TENANT_SCOPE_JOIN_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '   and current_product.license_id = v_license_id' || E'\n' || v_anchor);

  v_anchor := 'where id=v_product_id and public_configuration_mode is distinct from';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_TENANT_SCOPE_MODE_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    'where id=v_product_id and license_id=v_license_id and public_configuration_mode is distinct from');

  v_anchor := '      where pp.id = v_product_id;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_TENANT_SCOPE_PHARMACY_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '      where pp.id = v_product_id and pp.license_id = v_license_id;');

  -- Fail closed before v2 can update commercial fields from a stale pharmacy
  -- snapshot. Current source rows and the linked lab are locked by the helper
  -- through the v2 write boundary. An inactive source may still be current;
  -- v2 preserves its established review/inactive outcome and v3 will not write
  -- pharmacy details unless that row was accepted as updated/idempotent.
  v_anchor := '  select jsonb_agg(';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_SOURCE_PREFLIGHT_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '  if exists (' || E'\n' ||
    '    select 1' || E'\n' ||
    '    from jsonb_array_elements(p_projections) incoming(value)' || E'\n' ||
    '    join public.ecommerce_published_products pp' || E'\n' ||
    '      on pp.id::text = incoming.value->>''publishedProductId''' || E'\n' ||
    '     and pp.license_id = v_license_id and pp.deleted_at is null' || E'\n' ||
    '    join public.business_profiles bp on bp.license_id = pp.license_id' || E'\n' ||
    '    where incoming.value ? ''pharmacyDetails''' || E'\n' ||
    '      and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '      and exists (' || E'\n' ||
    '        select 1 from public.pos_products source' || E'\n' ||
    '        where source.license_id = pp.license_id' || E'\n' ||
    '          and source.id = pp.local_product_ref' || E'\n' ||
    '          and source.deleted_at is null' || E'\n' ||
    '      )' || E'\n' ||
    '      and not private.ecommerce_f02_pharmacy_projection_is_current_v1(' || E'\n' ||
    '        v_license_id, pp.id, incoming.value' || E'\n' ||
    '      )' || E'\n' ||
    '  ) then return private.ecommerce_admin_error(''ECOMMERCE_PHARMACY_PROJECTION_STALE''); end if;' || E'\n' ||
    v_anchor;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  -- The strict v2 validator intentionally knows no pharmacy fields. Remove
  -- them from all three legacy projections before the v2 call.
  v_anchor := '''wholesaleWarnings'']';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 3
     or pg_catalog.strpos(v_definition, '''pharmacyDetails'']') > 0
     or pg_catalog.strpos(v_definition, '''pharmacyDetailsOnly'']') > 0
     or pg_catalog.strpos(v_definition, '''pharmacySourceRevision'']') > 0 then
    raise exception 'PHARMACY_F02_V2_COMPATIBILITY_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '''wholesaleWarnings'',''pharmacyDetails'',''pharmacyDetailsOnly'',''pharmacySourceRevision'']');

  -- Historical pharmacy rows may contain version:<epoch-ms> from the former
  -- dependency maximum. Reuse that exact accepted legacy order only when the
  -- submitted product revision and pharmacy dependency still match Cloud.
  v_anchor := '  v_result := public.ecommerce_admin_sync_published_catalog_v2(';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_LEGACY_REVISION_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '  select jsonb_agg(' || E'\n' ||
    '    case when pp.license_id = v_license_id' || E'\n' ||
    '      and pp.source_revision_kind = ''version''' || E'\n' ||
    '      and pp.source_revision_order between 946684800000 and 4102444800000' || E'\n' ||
    '      and private.ecommerce_f02_pharmacy_projection_is_current_v1(' || E'\n' ||
    '        v_license_id, pp.id, original.value' || E'\n' ||
    '      ) then jsonb_set(legacy.value, ''{sourceRevision}'', to_jsonb(pp.source_revision), true)' || E'\n' ||
    '      else legacy.value end' || E'\n' ||
    '    order by legacy.ordinality' || E'\n' ||
    '  ) into v_legacy' || E'\n' ||
    '  from jsonb_array_elements(v_legacy) with ordinality legacy(value, ordinality)' || E'\n' ||
    '  join jsonb_array_elements(p_projections) with ordinality original(value, ordinality)' || E'\n' ||
    '    on original.ordinality = legacy.ordinality' || E'\n' ||
    '  left join public.ecommerce_published_products pp' || E'\n' ||
    '    on pp.id::text = original.value->>''publishedProductId''' || E'\n' ||
    '   and pp.license_id = v_license_id;' || E'\n' || v_anchor;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  -- Declare the authorization result and component status used by the
  -- revision bridge and pharmacy acceptance gate.
  v_anchor := '  v_mode text;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_SYNC_DECLARATION_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    v_anchor || E'\n' ||
    '  v_auth jsonb;' || E'\n' ||
    '  v_license_id uuid;' || E'\n' ||
    '  v_result_item jsonb;');

  -- Keep the row result beside each projection so the pharmacy write is
  -- gated by the actual v2 decision, not by a cached batch-level success.
  v_anchor := '    v_product_id := (v_projection->>''publishedProductId'')::uuid;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_ACCEPTANCE_GATE_ANCHOR_INVALID';
  end if;
  v_replacement :=
    v_anchor || E'\n' ||
    '    select value into v_result_item' || E'\n' ||
    '    from jsonb_array_elements(coalesce(v_result->''results'',''[]''::jsonb))' || E'\n' ||
    '    where value->>''publishedProductId'' = v_projection->>''publishedProductId''' || E'\n' ||
    '    limit 1;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  v_anchor := '    if v_projection ? ''pharmacyDetails'' then';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_ACCEPTANCE_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '    if v_projection ? ''pharmacyDetails''' || E'\n' ||
    '       and v_result_item->>''status'' in (''updated'',''idempotent'')' || E'\n' ||
    '       and not (v_result_item ? ''code'')' || E'\n' ||
    '       and exists (' || E'\n' ||
    '         select 1 from public.ecommerce_published_products pp' || E'\n' ||
    '         join public.business_profiles bp on bp.license_id = pp.license_id' || E'\n' ||
    '         where pp.id = v_product_id and pp.license_id = v_license_id' || E'\n' ||
    '           and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '       ) then' || E'\n' ||
    '      if not private.ecommerce_f02_pharmacy_projection_is_current_v1(' || E'\n' ||
    '        v_license_id, v_product_id, v_projection' || E'\n' ||
    '      ) then raise exception ''ECOMMERCE_PHARMACY_PROJECTION_STALE''; end if;');
  execute v_definition;
end;
$f02_ecommerce_contract_closeout$;

commit;
