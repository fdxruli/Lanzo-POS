-- LOY-EXCLUSIONS-CATALOG-01: bounded Cloud catalog reads and authoritative
-- validation of newly added loyalty exclusions. Existing policy references
-- remain immutable historical strings unless an administrator changes them.
begin;
set local search_path = '';
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create extension if not exists pg_trgm with schema extensions;

create or replace function private.pos_loyalty_exclusion_search_key_v1(p_value text)
returns text
language sql
immutable
set search_path = ''
as $function$
  select regexp_replace(
    translate(lower(btrim(coalesce(p_value, ''))),
      'áàäâãåéèëêíìïîóòöôõúùüûñç',
      'aaaaaaeeeeiiiiooooouuuunc'),
    '\s+', ' ', 'g');
$function$;
alter function private.pos_loyalty_exclusion_search_key_v1(text) owner to postgres;
revoke all on function private.pos_loyalty_exclusion_search_key_v1(text)
  from public, anon, authenticated, service_role;

create function private.pos_loyalty_exclusion_like_pattern_v1(p_value text)
returns text
language sql
immutable
set search_path = ''
as $function$
  select '%' || replace(replace(replace(coalesce(p_value, ''), chr(92), chr(92) || chr(92)),
    '%', chr(92) || '%'), '_', chr(92) || '_') || '%';
$function$;
alter function private.pos_loyalty_exclusion_like_pattern_v1(text) owner to postgres;
revoke all on function private.pos_loyalty_exclusion_like_pattern_v1(text)
  from public, anon, authenticated, service_role;

-- Trigrams bound infix searches on large catalogs; code fields retain indexed
-- prefix searches. These indexes do not expose catalog data to client roles.
create index if not exists pos_products_loyalty_exclusion_search_gin_idx
  on public.pos_products using gin (
    private.pos_loyalty_exclusion_search_key_v1(name) extensions.gin_trgm_ops,
    private.pos_loyalty_exclusion_search_key_v1(active_substance) extensions.gin_trgm_ops,
    private.pos_loyalty_exclusion_search_key_v1(presentation) extensions.gin_trgm_ops,
    private.pos_loyalty_exclusion_search_key_v1(laboratory) extensions.gin_trgm_ops,
    lower(coalesce(barcode_key, '')) extensions.gin_trgm_ops,
    lower(coalesce(sku_key, '')) extensions.gin_trgm_ops
  );
create index if not exists pos_products_loyalty_exclusion_barcode_idx
  on public.pos_products (license_id, lower(barcode_key) text_pattern_ops)
  where barcode_key is not null and barcode_key <> '';
create index if not exists pos_products_loyalty_exclusion_sku_idx
  on public.pos_products (license_id, lower(sku_key) text_pattern_ops)
  where sku_key is not null and sku_key <> '';
create index if not exists pos_products_loyalty_exclusion_order_idx
  on public.pos_products (license_id,
    (private.pos_loyalty_exclusion_search_key_v1(name) collate "C"), (id collate "C"));
create index if not exists pos_categories_loyalty_exclusion_search_gin_idx
  on public.pos_categories using gin (private.pos_loyalty_exclusion_search_key_v1(name) extensions.gin_trgm_ops);
create index if not exists pos_categories_loyalty_exclusion_order_idx
  on public.pos_categories (license_id,
    (private.pos_loyalty_exclusion_search_key_v1(name) collate "C"), (id collate "C"));
create index if not exists pos_laboratories_loyalty_exclusion_search_gin_idx
  on public.pos_laboratories using gin (private.pos_loyalty_exclusion_search_key_v1(name) extensions.gin_trgm_ops);
create index if not exists pos_laboratories_loyalty_exclusion_order_idx
  on public.pos_laboratories (license_id,
    (private.pos_loyalty_exclusion_search_key_v1(name) collate "C"), (id collate "C"));

create function private.pos_loyalty_validate_exclusion_additions_v1(
  p_license_id uuid,
  p_previous_policy jsonb,
  p_next_policy jsonb
)
returns void
language plpgsql
set search_path = ''
as $function$
declare
  v_field text;
  v_id text;
  v_previous_count integer;
  v_next_count integer;
  v_idx integer;
begin
  foreach v_idx in array array[1, 2, 3] loop
    v_field := case v_idx
      when 1 then 'excluded_product_ids'
      when 2 then 'excluded_category_ids'
      else 'excluded_laboratory_ids'
    end;
    for v_id in
      select distinct value #>> '{}'
      from jsonb_array_elements(p_next_policy->v_field) as entry(value)
      where jsonb_typeof(value) = 'string'
    loop
      select count(*) into v_previous_count
      from jsonb_array_elements_text(coalesce(p_previous_policy->v_field, '[]'::jsonb)) as entry(value)
      where value = v_id;
      select count(*) into v_next_count
      from jsonb_array_elements_text(p_next_policy->v_field) as entry(value)
      where value = v_id;

      -- Do not invalidate old duplicates. A duplicate occurrence added by this
      -- write is new input and is rejected, even if the identifier was present.
      if v_next_count > v_previous_count and v_next_count > 1 then
        raise exception 'LOYALTY_EXCLUSION_DUPLICATE' using errcode = 'P0001';
      end if;

      if v_previous_count = 0 then
        if v_field = 'excluded_product_ids' then
          perform 1 from public.pos_products p
          where p.license_id = p_license_id and p.id = v_id
            and p.is_active and p.deleted_at is null
          for share;
        elsif v_field = 'excluded_category_ids' then
          perform 1 from public.pos_categories c
          where c.license_id = p_license_id and c.id = v_id
            and c.is_active and c.deleted_at is null
          for share;
        else
          perform 1 from public.pos_laboratories l
          where l.license_id = p_license_id and l.id = v_id
            and l.is_active and l.deleted_at is null
          for share;
        end if;
        if not found then
          raise exception 'LOYALTY_EXCLUSION_REFERENCE_INVALID' using errcode = 'P0001';
        end if;
      end if;
    end loop;
  end loop;
end;
$function$;
alter function private.pos_loyalty_validate_exclusion_additions_v1(uuid,jsonb,jsonb) owner to postgres;
revoke all on function private.pos_loyalty_validate_exclusion_additions_v1(uuid,jsonb,jsonb)
  from public, anon, authenticated, service_role;

create function public.pos_loyalty_search_exclusion_catalog_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_entity_type text default null,
  p_query text default '',
  p_page_size integer default 25,
  p_cursor jsonb default null,
  p_category_id text default null,
  p_laboratory_id text default null,
  p_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_query text;
  v_code_query text;
  v_like_query text;
  v_cursor_name text;
  v_cursor_id text;
  v_cursor_scope jsonb;
  v_items jsonb := '[]'::jsonb;
  v_has_more boolean := false;
  v_next_name text;
  v_next_id text;
begin
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001';
  end if;
  if p_entity_type is null or p_entity_type not in ('product', 'category', 'laboratory')
     or p_query is null or char_length(p_query) > 120
     or p_page_size is null or p_page_size < 1 or p_page_size > 50 then
    raise exception 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' using errcode = 'P0001';
  end if;
  if p_status is not null and p_status not in ('active', 'inactive', 'archived') then
    raise exception 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' using errcode = 'P0001';
  end if;
  if p_entity_type <> 'product' and (p_category_id is not null or p_laboratory_id is not null) then
    raise exception 'LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID' using errcode = 'P0001';
  end if;
  if p_category_id is not null then
    if p_category_id = '' or btrim(p_category_id) <> p_category_id or char_length(p_category_id) > 256 then
      raise exception 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' using errcode = 'P0001';
    end if;
    perform 1 from public.pos_categories c where c.license_id = v_license_id and c.id = p_category_id;
    if not found then raise exception 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' using errcode = 'P0001'; end if;
  end if;
  if p_laboratory_id is not null then
    if p_laboratory_id = '' or btrim(p_laboratory_id) <> p_laboratory_id or char_length(p_laboratory_id) > 256 then
      raise exception 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' using errcode = 'P0001';
    end if;
    perform 1 from public.pos_laboratories l where l.license_id = v_license_id and l.id = p_laboratory_id;
    if not found then raise exception 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID' using errcode = 'P0001'; end if;
  end if;
  v_cursor_scope := jsonb_build_object(
    'entity_type', p_entity_type,
    'query', p_query,
    'category_id', p_category_id,
    'laboratory_id', p_laboratory_id,
    'status', p_status
  );
  if p_cursor is not null then
    if jsonb_typeof(p_cursor) <> 'object'
       or jsonb_typeof(p_cursor->'sort_name') <> 'string'
       or jsonb_typeof(p_cursor->'id') <> 'string'
       or (p_cursor ? 'scope' and jsonb_typeof(p_cursor->'scope') <> 'object')
       or char_length(p_cursor->>'sort_name') not between 1 and 256
       or char_length(p_cursor->>'id') not between 1 and 256 then
      raise exception 'LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID' using errcode = 'P0001';
    end if;
    if (p_cursor ? 'scope' and p_cursor->'scope' is distinct from v_cursor_scope)
       or (not (p_cursor ? 'scope') and (p_category_id is not null or p_laboratory_id is not null or p_status is not null)) then
      raise exception 'LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE' using errcode = 'P0001';
    end if;
    v_cursor_name := p_cursor->>'sort_name';
    v_cursor_id := p_cursor->>'id';
  end if;
  v_query := private.pos_loyalty_exclusion_search_key_v1(p_query);
  if v_query <> '' and char_length(v_query) < 3 then
    raise exception 'LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT' using errcode = 'P0001';
  end if;
  v_code_query := regexp_replace(lower(btrim(p_query)), '\s+', '', 'g');
  v_like_query := private.pos_loyalty_exclusion_like_pattern_v1(v_query);
  v_code_query := private.pos_loyalty_exclusion_like_pattern_v1(v_code_query);

  if p_entity_type = 'product' then
    with candidates as (
      select p.id, private.pos_loyalty_exclusion_search_key_v1(p.name) as sort_name,
        jsonb_build_object(
          'id', p.id,
          'name', p.name,
          'barcode', nullif(p.barcode, ''),
          'sku', nullif(p.sku, ''),
          'active_substance', nullif(p.active_substance, ''),
          'presentation', nullif(p.presentation, ''),
          'status', case when p.deleted_at is not null then 'archived'
            when not p.is_active then 'inactive' else 'active' end,
          'selectable', p.is_active and p.deleted_at is null,
          'category', case when c.id is null then null else jsonb_build_object(
            'id', c.id, 'name', c.name,
            'status', case when c.deleted_at is not null then 'archived'
              when not c.is_active then 'inactive' else 'active' end) end,
          'laboratory', case when l.id is null then null else jsonb_build_object(
            'id', l.id, 'name', l.name,
            'status', case when l.deleted_at is not null then 'archived'
              when not l.is_active then 'inactive' else 'active' end) end
        ) as item
      from public.pos_products p
      left join public.pos_categories c on c.license_id = p.license_id and c.id = p.category_id
      left join public.pos_laboratories l on l.license_id = p.license_id and l.id = p.laboratory_id
      where p.license_id = v_license_id
        and (p_category_id is null or p.category_id = p_category_id)
        and (p_laboratory_id is null or p.laboratory_id = p_laboratory_id)
        and (p_status is null or
          (case when p.deleted_at is not null then 'archived'
            when not p.is_active then 'inactive' else 'active' end) = p_status)
        and (v_query = ''
          or private.pos_loyalty_exclusion_search_key_v1(p.name) like v_like_query escape E'\\'
          or lower(coalesce(p.barcode_key, '')) like v_code_query escape E'\\'
          or lower(coalesce(p.sku_key, '')) like v_code_query escape E'\\'
          or private.pos_loyalty_exclusion_search_key_v1(p.active_substance) like v_like_query escape E'\\'
          or private.pos_loyalty_exclusion_search_key_v1(p.presentation) like v_like_query escape E'\\'
          or private.pos_loyalty_exclusion_search_key_v1(p.laboratory) like v_like_query escape E'\\')
        and (v_cursor_name is null or
          (private.pos_loyalty_exclusion_search_key_v1(p.name) collate "C", p.id collate "C")
          > (v_cursor_name collate "C", v_cursor_id collate "C"))
    ), page as (
      select *, row_number() over (order by sort_name collate "C", id collate "C") as row_number
      from candidates
      order by sort_name collate "C", id collate "C"
      limit p_page_size + 1
    )
    select count(*) > p_page_size,
      coalesce(jsonb_agg(item order by sort_name collate "C", id collate "C")
        filter (where row_number <= p_page_size), '[]'::jsonb),
      max(sort_name) filter (where row_number = p_page_size),
      max(id) filter (where row_number = p_page_size)
    into v_has_more, v_items, v_next_name, v_next_id
    from page;
  elsif p_entity_type = 'category' then
    with candidates as (
      select c.id, private.pos_loyalty_exclusion_search_key_v1(c.name) as sort_name,
        jsonb_build_object(
          'id', c.id, 'name', c.name,
          'status', case when c.deleted_at is not null then 'archived'
            when not c.is_active then 'inactive' else 'active' end,
          'selectable', c.is_active and c.deleted_at is null
        ) as item
      from public.pos_categories c
      where c.license_id = v_license_id
        and (p_status is null or
          (case when c.deleted_at is not null then 'archived'
            when not c.is_active then 'inactive' else 'active' end) = p_status)
        and (v_query = '' or private.pos_loyalty_exclusion_search_key_v1(c.name) like v_like_query escape E'\\')
        and (v_cursor_name is null or
          (private.pos_loyalty_exclusion_search_key_v1(c.name) collate "C", c.id collate "C")
          > (v_cursor_name collate "C", v_cursor_id collate "C"))
    ), page as (
      select *, row_number() over (order by sort_name collate "C", id collate "C") as row_number
      from candidates
      order by sort_name collate "C", id collate "C"
      limit p_page_size + 1
    )
    select count(*) > p_page_size,
      coalesce(jsonb_agg(item order by sort_name collate "C", id collate "C")
        filter (where row_number <= p_page_size), '[]'::jsonb),
      max(sort_name) filter (where row_number = p_page_size),
      max(id) filter (where row_number = p_page_size)
    into v_has_more, v_items, v_next_name, v_next_id
    from page;
  else
    with candidates as (
      select l.id, private.pos_loyalty_exclusion_search_key_v1(l.name) as sort_name,
        jsonb_build_object(
          'id', l.id, 'name', l.name,
          'status', case when l.deleted_at is not null then 'archived'
            when not l.is_active then 'inactive' else 'active' end,
          'selectable', l.is_active and l.deleted_at is null,
          'matched_alias', case
            when v_query <> '' and private.pos_loyalty_exclusion_search_key_v1(l.name) not like v_like_query escape E'\\'
              then (select min(p.laboratory) from public.pos_products p
                where p.license_id = v_license_id and p.laboratory_id = l.id
                  and private.pos_loyalty_exclusion_search_key_v1(p.laboratory) like v_like_query escape E'\\')
            else null end
        ) as item
      from public.pos_laboratories l
      where l.license_id = v_license_id
        and (p_status is null or
          (case when l.deleted_at is not null then 'archived'
            when not l.is_active then 'inactive' else 'active' end) = p_status)
        and (v_query = ''
          or private.pos_loyalty_exclusion_search_key_v1(l.name) like v_like_query escape E'\\'
          or exists (select 1 from public.pos_products p
            where p.license_id = v_license_id and p.laboratory_id = l.id
              and private.pos_loyalty_exclusion_search_key_v1(p.laboratory) like v_like_query escape E'\\'))
        and (v_cursor_name is null or
          (private.pos_loyalty_exclusion_search_key_v1(l.name) collate "C", l.id collate "C")
          > (v_cursor_name collate "C", v_cursor_id collate "C"))
    ), page as (
      select *, row_number() over (order by sort_name collate "C", id collate "C") as row_number
      from candidates
      order by sort_name collate "C", id collate "C"
      limit p_page_size + 1
    )
    select count(*) > p_page_size,
      coalesce(jsonb_agg(item order by sort_name collate "C", id collate "C")
        filter (where row_number <= p_page_size), '[]'::jsonb),
      max(sort_name) filter (where row_number = p_page_size),
      max(id) filter (where row_number = p_page_size)
    into v_has_more, v_items, v_next_name, v_next_id
    from page;
  end if;

  return jsonb_build_object(
    'success', true,
    'entity_type', p_entity_type,
    'items', v_items,
    'has_more', v_has_more,
    'page_size', p_page_size,
    'next_cursor', case when v_has_more then jsonb_build_object(
      'sort_name', v_next_name, 'id', v_next_id, 'scope', v_cursor_scope) else null end
  );
end;
$function$;
alter function public.pos_loyalty_search_exclusion_catalog_v1(text,text,text,text,text,text,integer,jsonb,text,text,text) owner to postgres;
revoke all on function public.pos_loyalty_search_exclusion_catalog_v1(text,text,text,text,text,text,integer,jsonb,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_search_exclusion_catalog_v1(text,text,text,text,text,text,integer,jsonb,text,text,text)
  to anon, authenticated;

create function public.pos_loyalty_resolve_exclusions_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_exclusions jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_field text;
  v_idx integer;
  v_items jsonb;
  v_items_by_type jsonb := '{}'::jsonb;
begin
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_exclusions) <> 'object'
     or exists (select 1 from jsonb_object_keys(p_exclusions) as key(name)
       where name not in ('excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids')) then
    raise exception 'LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID' using errcode = 'P0001';
  end if;
  foreach v_idx in array array[1, 2, 3] loop
    v_field := case v_idx
      when 1 then 'excluded_product_ids'
      when 2 then 'excluded_category_ids'
      else 'excluded_laboratory_ids'
    end;
    if jsonb_typeof(coalesce(p_exclusions->v_field, '[]'::jsonb)) <> 'array'
       or jsonb_array_length(coalesce(p_exclusions->v_field, '[]'::jsonb)) > 500
       or exists (select 1 from jsonb_array_elements(coalesce(p_exclusions->v_field, '[]'::jsonb)) as entry(value)
         where jsonb_typeof(value) <> 'string' or nullif(btrim(value #>> '{}'), '') is null) then
      raise exception 'LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID' using errcode = 'P0001';
    end if;
    if v_field = 'excluded_product_ids' then
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', entry.value #>> '{}',
        'canonical_id', case when p.id is null then null else p.id end,
        'name', case when p.id is null then null else p.name end,
        'status', case when p.id is null then 'unknown'
          when p.deleted_at is not null then 'archived'
          when not p.is_active then 'inactive' else 'active' end,
        'selectable', coalesce(p.is_active and p.deleted_at is null, false),
        'reason', case when p.id is null then 'cloud_identity_not_found' else null end
      ) order by entry.ordinality), '[]'::jsonb) into v_items
      from jsonb_array_elements(coalesce(p_exclusions->v_field, '[]'::jsonb)) with ordinality as entry(value, ordinality)
      left join public.pos_products p on p.license_id = v_license_id and p.id = entry.value #>> '{}'
        and char_length(entry.value #>> '{}') <= 256;
    elsif v_field = 'excluded_category_ids' then
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', entry.value #>> '{}',
        'canonical_id', case when c.id is null then null else c.id end,
        'name', case when c.id is null then null else c.name end,
        'status', case when c.id is null then 'unknown'
          when c.deleted_at is not null then 'archived'
          when not c.is_active then 'inactive' else 'active' end,
        'selectable', coalesce(c.is_active and c.deleted_at is null, false),
        'reason', case when c.id is null then 'cloud_identity_not_found' else null end
      ) order by entry.ordinality), '[]'::jsonb) into v_items
      from jsonb_array_elements(coalesce(p_exclusions->v_field, '[]'::jsonb)) with ordinality as entry(value, ordinality)
      left join public.pos_categories c on c.license_id = v_license_id and c.id = entry.value #>> '{}'
        and char_length(entry.value #>> '{}') <= 256;
    else
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', entry.value #>> '{}',
        'canonical_id', case when l.id is null then null else l.id end,
        'name', case when l.id is null then null else l.name end,
        'status', case when l.id is null then 'unknown'
          when l.deleted_at is not null then 'archived'
          when not l.is_active then 'inactive' else 'active' end,
        'selectable', coalesce(l.is_active and l.deleted_at is null, false),
        'reason', case when l.id is null then 'cloud_identity_not_found' else null end
      ) order by entry.ordinality), '[]'::jsonb) into v_items
      from jsonb_array_elements(coalesce(p_exclusions->v_field, '[]'::jsonb)) with ordinality as entry(value, ordinality)
      left join public.pos_laboratories l on l.license_id = v_license_id and l.id = entry.value #>> '{}'
        and char_length(entry.value #>> '{}') <= 256;
    end if;
    v_items_by_type := v_items_by_type || jsonb_build_object(v_field, v_items);
  end loop;
  return jsonb_build_object('success', true, 'items_by_type', v_items_by_type);
end;
$function$;
alter function public.pos_loyalty_resolve_exclusions_v1(text,text,text,text,jsonb) owner to postgres;
revoke all on function public.pos_loyalty_resolve_exclusions_v1(text,text,text,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_resolve_exclusions_v1(text,text,text,text,jsonb)
  to anon, authenticated;

-- The version lock supplies a serialized, persisted baseline. References that
-- were already in that baseline remain readable/saveable even if archived or
-- no longer resolvable; only new IDs must name active rows in this license.
create or replace function public.pos_loyalty_save_program_policy_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_expected_version integer default 0,
  p_policy jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_program private.pos_loyalty_programs;
  v_input jsonb;
  v_previous_policy jsonb;
  v_policy jsonb;
  v_version integer;
  v_tier jsonb;
  v_margin numeric;
  v_rate numeric;
  v_last_margin numeric := -1;
  v_idx integer;
  v_monthly_budget numeric;
  v_maximum_reward numeric;
  v_minimum_available_balance numeric;
  v_maximum_redemption numeric;
  v_reference_rate numeric;
  v_expiry_days integer;
  v_actor_key text;
  v_device_id uuid;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_policy) <> 'object' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_input := private.pos_loyalty_default_pharmacy_policy_v1() || p_policy;
  if exists (
    select 1 from jsonb_object_keys(p_policy) as keys(key)
    where key not in (
      'reference_reward_rate_percent', 'margin_tiers', 'expiry_days',
      'minimum_available_balance', 'maximum_redemption_percent', 'monthly_budget',
      'maximum_reward_per_sale', 'issuance_enabled', 'redemption_enabled',
      'excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids'
    )
  ) then
    raise exception 'LOYALTY_POLICY_FIELD_NOT_ALLOWED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(v_input->'margin_tiers') <> 'array'
     or jsonb_array_length(v_input->'margin_tiers') <> 3
     or jsonb_typeof(v_input->'issuance_enabled') <> 'boolean'
     or jsonb_typeof(v_input->'redemption_enabled') <> 'boolean' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;
  if not coalesce((v_input->>'expiry_days') ~ '^([1-9][0-9]{0,3})$', false)
     or not coalesce((v_input->>'monthly_budget') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_reward_per_sale') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'minimum_available_balance') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_redemption_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
     or not coalesce((v_input->>'reference_reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
    raise exception 'LOYALTY_POLICY_NUMBER_INVALID' using errcode = 'P0001';
  end if;
  v_expiry_days := (v_input->>'expiry_days')::integer;
  v_monthly_budget := (v_input->>'monthly_budget')::numeric;
  v_maximum_reward := (v_input->>'maximum_reward_per_sale')::numeric;
  v_minimum_available_balance := (v_input->>'minimum_available_balance')::numeric;
  v_maximum_redemption := (v_input->>'maximum_redemption_percent')::numeric;
  v_reference_rate := (v_input->>'reference_reward_rate_percent')::numeric;
  if v_expiry_days > 3650 or v_monthly_budget > 999999999999
     or v_maximum_reward > 999999999999 or v_minimum_available_balance > 999999999999
     or v_maximum_redemption > 100 or v_reference_rate > 100 then
    raise exception 'LOYALTY_POLICY_VALUE_OUT_OF_RANGE' using errcode = 'P0001';
  end if;
  for v_idx in 0..2 loop
    v_tier := v_input->'margin_tiers'->v_idx;
    if jsonb_typeof(v_tier) <> 'object'
       or not coalesce((v_tier->>'minimum_margin_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
       or not coalesce((v_tier->>'reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_margin := (v_tier->>'minimum_margin_percent')::numeric;
    v_rate := (v_tier->>'reward_rate_percent')::numeric;
    if v_margin <= v_last_margin or v_margin > 100 or v_rate > 100 then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_last_margin := v_margin;
  end loop;
  foreach v_idx in array array[1, 2, 3] loop
    if jsonb_typeof(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) <> 'array'
       or jsonb_array_length(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) > 500 then
      raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
    end if;
  end loop;
  if exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_product_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_category_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_laboratory_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) then
    raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
  end if;

  insert into private.pos_loyalty_programs (license_id, program_key, adapter_key, unit_code, status)
  values (v_license_id, 'pharmacy.wallet', 'pharmacy.margin_v1', 'MXN', 'draft')
  on conflict (license_id, program_key) do nothing;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for update;
  if v_program.current_policy_version <> coalesce(p_expected_version, 0) then
    raise exception 'LOYALTY_POLICY_VERSION_CONFLICT' using errcode = 'P0001';
  end if;
  select p.policy into v_previous_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = v_license_id and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  v_previous_policy := coalesce(v_previous_policy, private.pos_loyalty_default_pharmacy_policy_v1());
  perform private.pos_loyalty_validate_exclusion_additions_v1(v_license_id, v_previous_policy, v_input);

  v_policy := jsonb_build_object(
    'reference_reward_rate_percent', v_reference_rate,
    'margin_tiers', v_input->'margin_tiers',
    'expiry_days', v_expiry_days,
    'minimum_available_balance', v_minimum_available_balance,
    'maximum_redemption_percent', v_maximum_redemption,
    'monthly_budget', v_monthly_budget,
    'maximum_reward_per_sale', v_maximum_reward,
    'issuance_enabled', (v_input->>'issuance_enabled')::boolean,
    'redemption_enabled', (v_input->>'redemption_enabled')::boolean,
    'excluded_product_ids', v_input->'excluded_product_ids',
    'excluded_category_ids', v_input->'excluded_category_ids',
    'excluded_laboratory_ids', v_input->'excluded_laboratory_ids'
  );
  v_version := v_program.current_policy_version + 1;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_device_id := nullif(v_context->>'device_id', '')::uuid;
  insert into private.pos_loyalty_program_policies (
    license_id, program_id, version, policy, created_by_actor_key, created_by_device_id
  ) values (
    v_license_id, v_program.id, v_version, v_policy, v_actor_key, v_device_id
  );
  update private.pos_loyalty_programs
  set current_policy_version = v_version, updated_at = clock_timestamp()
  where license_id = v_license_id and id = v_program.id;
  return jsonb_build_object(
    'success', true, 'program_status', v_program.status, 'policy_version', v_version,
    'program_id', v_program.id, 'unit_code', v_program.unit_code, 'policy', v_policy
  );
end;
$function$;
alter function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) owner to postgres;
revoke all on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)
  to anon, authenticated;

notify pgrst, 'reload schema';
commit;
