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
  v_expected_laboratory text;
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

  -- The product revision is authoritative for ordinary commerce. Pharmacy
  -- freshness is checked separately against the product/laboratory vector.
  if coalesce(v_source.server_version, 0) > 0 then
    v_expected_revision := 'version:' || v_source.server_version::text;
  elsif v_source.updated_at is not null then
    v_expected_revision := 'timestamp:' ||
      floor(extract(epoch from v_source.updated_at) * 1000)::bigint::text;
  else
    return false;
  end if;
  if not (p_projection ? 'pharmacyDetails') then return false; end if;

  v_details := coalesce(p_projection->'pharmacyDetails', 'null'::jsonb);
  if jsonb_typeof(v_details) not in ('object', 'null') then return false; end if;

  if v_source.laboratory_id is null then
    v_laboratory_revision := null;
    v_expected_laboratory := nullif(btrim(coalesce(v_source.laboratory, '')), '');
    if nullif(btrim(coalesce(v_details->>'laboratory', '')), '')
       is distinct from v_expected_laboratory then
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
  -- Older clients still reconcile through v2, but without the exact vector
  -- they cannot authorize a pharmacy-details write.
  if jsonb_typeof(p_projection->'pharmacySourceRevision') is distinct from 'object'
     or p_projection->'pharmacySourceRevision' is distinct from v_expected_pharmacy_revision then
    return false;
  end if;

  return true;
end;
$function$;

alter function private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)
  owner to postgres;
revoke all on function private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)
  from public, anon, authenticated, service_role;

create or replace function private.ecommerce_f02_product_revision_is_current_v1(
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
  v_is_pharmacy boolean;
  v_expected_revision text;
begin
  if jsonb_typeof(p_projection) is distinct from 'object'
     or jsonb_typeof(p_projection->'pharmacySourceRevision') is distinct from 'object' then
    return false;
  end if;

  select pp.* into v_published
  from public.ecommerce_published_products pp
  where pp.id = p_published_product_id
    and pp.license_id = p_license_id
    and pp.deleted_at is null
    and pp.is_published is true;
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

  if coalesce(v_source.server_version, 0) > 0 then
    v_expected_revision := 'version:' || v_source.server_version::text;
  elsif v_source.updated_at is not null then
    v_expected_revision := 'timestamp:' ||
      floor(extract(epoch from v_source.updated_at) * 1000)::bigint::text;
  else
    return false;
  end if;

  return p_projection->'pharmacySourceRevision'->>'productRevision'
    is not distinct from v_expected_revision;
end;
$function$;

alter function private.ecommerce_f02_product_revision_is_current_v1(uuid,uuid,jsonb)
  owner to postgres;
revoke all on function private.ecommerce_f02_product_revision_is_current_v1(uuid,uuid,jsonb)
  from public, anon, authenticated, service_role;

create or replace function private.ecommerce_f02_set_pharmacy_sync_result_v1(
  p_result jsonb,
  p_published_product_id uuid,
  p_synchronized boolean,
  p_status text
)
returns jsonb
language sql
immutable
security definer
set search_path = ''
as $function$
  select pg_catalog.jsonb_set(
    coalesce(p_result, '{}'::jsonb),
    '{results}',
    coalesce((
      select jsonb_agg(
        case when item.value->>'publishedProductId' = p_published_product_id::text then
          item.value || jsonb_build_object(
            'pharmacyDetailsSynchronized', p_synchronized,
            'pharmacyDetailsStatus', p_status
          )
        else item.value end
        order by item.ordinality
      )
      from jsonb_array_elements(coalesce(p_result->'results', '[]'::jsonb))
        with ordinality item(value, ordinality)
    ), '[]'::jsonb),
    true
  );
$function$;

alter function private.ecommerce_f02_set_pharmacy_sync_result_v1(jsonb,uuid,boolean,text)
  owner to postgres;
revoke all on function private.ecommerce_f02_set_pharmacy_sync_result_v1(jsonb,uuid,boolean,text)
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

  -- The v1 decision remains authoritative for ordinary commerce. Only a
  -- current pharmacy product vector may reconcile a legacy epoch order whose
  -- old dependency-derived revision is no longer comparable to the product
  -- counter. The v3 wrapper sets this transaction-local list after checking
  -- the live product row; direct v1/v2 clients keep their existing contract.
  v_definition := pg_catalog.pg_get_functiondef(
    'public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)'::regprocedure
  );
  v_anchor := '    if v_decision = ''stale'' then';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_V1_REVISION_DECISION_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '    if v_decision in (''stale'', ''conflict'')' || E'\n' ||
    '       and v_product.source_revision_kind in (''version'',''timestamp'')' || E'\n' ||
    '       and v_product.source_revision_order between 946684800000 and 4102444800000' || E'\n' ||
    '       and (coalesce(pg_catalog.current_setting(''lanzo.ecommerce_f02_current_product_revisions'', true), ''{}'')::jsonb->>v_product.id::text) is not distinct from v_revision_normalized then' || E'\n' ||
    '      v_decision := ''apply'';' || E'\n' ||
    '    end if;' || E'\n' || v_anchor;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  execute v_definition;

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

  -- Mark pharmacy products whose submitted product revision matches the live
  -- source row. This product-only check remains valid across independent lab
  -- renames, allowing the v1 commercial decision to reconcile a legacy epoch
  -- order without treating the lab counter as a commerce revision.
  v_anchor := '  v_result := public.ecommerce_admin_sync_published_catalog_v2(';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_LEGACY_REVISION_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '  select coalesce(jsonb_object_agg(pp.id::text, original.value->''pharmacySourceRevision''->>''productRevision''), ''{}''::jsonb)' || E'\n' ||
    '    into v_current_product_revisions' || E'\n' ||
    '  from jsonb_array_elements(p_projections) original(value)' || E'\n' ||
    '  join public.ecommerce_published_products pp' || E'\n' ||
    '    on pp.id::text = original.value->>''publishedProductId''' || E'\n' ||
    '   and pp.license_id = v_license_id' || E'\n' ||
    '  where pp.source_revision_kind in (''version'',''timestamp'')' || E'\n' ||
    '    and pp.source_revision_order between 946684800000 and 4102444800000' || E'\n' ||
    '    and private.ecommerce_f02_product_revision_is_current_v1(' || E'\n' ||
    '      v_license_id, pp.id, original.value' || E'\n' ||
    '    );' || E'\n' ||
    '  perform pg_catalog.set_config(''lanzo.ecommerce_f02_current_product_revisions'', coalesce(v_current_product_revisions, ''{}''::jsonb)::text, true);' || E'\n' || v_anchor;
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
    '  v_result_item jsonb;' || E'\n' ||
    '  v_current_product_revisions jsonb;');

  -- Match the v2 row-lock order before applying v3-only configuration fields.
  v_anchor := '  for v_projection in select value from jsonb_array_elements(p_projections)' || E'\n' || '  loop';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_POSTPROCESS_ORDER_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '  for v_projection in select value from jsonb_array_elements(p_projections)' || E'\n' ||
    '  order by value->>''publishedProductId''' || E'\n' ||
    '  loop');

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
    '    limit 1;' || E'\n' ||
    '    if coalesce(v_result_item->>''status'','''') not in (''updated'',''idempotent'')' || E'\n' ||
    '       or v_result_item ? ''code'' then continue; end if;' || E'\n' ||
    '    perform pp.id from public.ecommerce_published_products pp' || E'\n' ||
    '    where pp.id = v_product_id and pp.license_id = v_license_id' || E'\n' ||
    '      and pp.deleted_at is null and pp.is_published is true for update;' || E'\n' ||
    '    if not found then continue; end if;' || E'\n' ||
    '    if v_projection ? ''pharmacySourceRevision'' then' || E'\n' ||
    '      if exists (' || E'\n' ||
    '        select 1 from public.ecommerce_published_products pp' || E'\n' ||
    '        join public.business_profiles bp on bp.license_id = pp.license_id' || E'\n' ||
    '        where pp.id = v_product_id and pp.license_id = v_license_id' || E'\n' ||
    '          and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '      ) then' || E'\n' ||
    '        if not private.ecommerce_f02_product_revision_is_current_v1(' || E'\n' ||
    '          v_license_id, v_product_id, v_projection' || E'\n' ||
    '        ) then' || E'\n' ||
    '          if v_projection ? ''pharmacyDetails'' then' || E'\n' ||
    '            v_result := private.ecommerce_f02_set_pharmacy_sync_result_v1(v_result, v_product_id, false, ''not_current'');' || E'\n' ||
    '          end if;' || E'\n' ||
    '          continue;' || E'\n' ||
    '        end if;' || E'\n' ||
    '      end if;' || E'\n' ||
    '    end if;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  -- Anchor the actual writer branch with its first update statement. The
  -- product-revision guard above contains a pharmacyDetails subcheck too.
  v_anchor := '    if v_projection ? ''pharmacyDetails'' then' || E'\n' ||
    '      update public.ecommerce_published_products pp';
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
    '      if private.ecommerce_f02_pharmacy_projection_is_current_v1(' || E'\n' ||
    '        v_license_id, v_product_id, v_projection' || E'\n' ||
    '      ) then' || E'\n' ||
    '      update public.ecommerce_published_products pp');

  -- Report separately when commerce was accepted but the pharmaceutical
  -- source vector was no longer current. An old v2 idempotent response must
  -- not imply its pharmacy details are still the active projection.
  v_anchor := '      where pp.id = v_product_id and pp.license_id = v_license_id;' || E'\n' ||
    '    end if;';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_RESULT_STATUS_ANCHOR_INVALID';
  end if;
  v_replacement :=
    '      where pp.id = v_product_id and pp.license_id = v_license_id;' || E'\n' ||
    '      v_result := private.ecommerce_f02_set_pharmacy_sync_result_v1(v_result, v_product_id, true, ''synced'');' || E'\n' ||
    '    else' || E'\n' ||
    '      v_result := private.ecommerce_f02_set_pharmacy_sync_result_v1(v_result, v_product_id, false, ''not_current'');' || E'\n' ||
    '    end if;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);

  -- The existing end-if closes the new freshness check; close the enclosing
  -- accepted-pharmacy branch before v3 continues with its portal bookkeeping.
  v_anchor := '    if v_portal_id is null then';
  v_anchor_count := (
    pg_catalog.length(v_definition)
    - pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, ''))
  ) / pg_catalog.length(v_anchor);
  if v_anchor_count <> 1 then
    raise exception 'PHARMACY_F02_PHARMACY_POSTPROCESS_CLOSE_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '    end if;' || E'\n' || v_anchor);
  execute v_definition;
end;
$f02_ecommerce_contract_closeout$;

commit;
