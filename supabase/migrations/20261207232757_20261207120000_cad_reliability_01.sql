-- CAD-RELIABILITY-01: use the business calendar for expiry reporting and sale guards.
-- Additive only: preserve RPC signatures, grants, inventory rows and movement history.
begin;

create or replace function private.pos_cad_business_timezone(p_license_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $timezone$
  select coalesce((
    select nullif(btrim(bp.timezone), '')
    from public.business_profiles bp
    join pg_catalog.pg_timezone_names zone
      on zone.name = nullif(btrim(bp.timezone), '')
    where bp.license_id = p_license_id
    order by bp.updated_at desc nulls last
    limit 1
  ), 'America/Mexico_City')
$timezone$;

revoke all on function private.pos_cad_business_timezone(uuid)
  from public, anon, authenticated, service_role;

create or replace function private.pos_cad_business_date(p_license_id uuid)
returns date
language sql
stable
security definer
set search_path = ''
as $business_date$
  select (statement_timestamp() at time zone private.pos_cad_business_timezone(p_license_id))::date
$business_date$;

revoke all on function private.pos_cad_business_date(uuid)
  from public, anon, authenticated, service_role;

create or replace function private.is_pos_batch_expired_for_sale(
  p_expiry_date timestamptz,
  p_license_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $business_expiry$
  select p_expiry_date is not null
    and (p_expiry_date at time zone 'UTC')::date < private.pos_cad_business_date(p_license_id)
$business_expiry$;

revoke all on function private.is_pos_batch_expired_for_sale(timestamptz, uuid)
  from public, anon, authenticated, service_role;

do $verify_shelf_life_helpers$
begin
  if md5(pg_get_functiondef(to_regprocedure('private.pos_cad6_product_shelf_life_target_date(public.pos_products)')))
    is distinct from '7a66b522949088be5739145e46aa2edf' then
    raise exception 'CAD_RELIABILITY_DEFINITION_DRIFT: pos_cad6_product_shelf_life_target_date';
  end if;
  if md5(pg_get_functiondef(to_regprocedure('private.pos_cad6_shelf_life_expired_for_sale(public.pos_products)')))
    is distinct from '90e71eb6131b9e2e7c5d2abd60c983a0' then
    raise exception 'CAD_RELIABILITY_DEFINITION_DRIFT: pos_cad6_shelf_life_expired_for_sale';
  end if;
end;
$verify_shelf_life_helpers$;

create or replace function private.pos_cad6_product_shelf_life_target_date(p_product public.pos_products)
returns date
language plpgsql
stable
set search_path = ''
as $shelf_life_target$
declare
  v_raw text;
  v_unit text;
  v_value numeric;
  v_base timestamptz;
  v_timezone text;
begin
  v_timezone := private.pos_cad_business_timezone(p_product.license_id);
  v_raw := coalesce(
    nullif(p_product.metadata->>'shelfLifeTargetDate', ''),
    nullif(p_product.metadata->>'shelf_life_target_date', ''),
    nullif(p_product.metadata->>'alertTargetDate', ''),
    nullif(p_product.metadata->>'alert_target_date', ''),
    nullif(p_product.metadata->>'expiryDate', ''),
    nullif(p_product.metadata->>'expiry_date', '')
  );

  if v_raw is not null and v_raw ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' then
    begin
      return substring(v_raw from 1 for 10)::date;
    exception when others then
      return null;
    end;
  end if;

  v_value := coalesce(p_product.shelf_life_value, 0);
  if v_value <= 0 then
    return null;
  end if;

  v_unit := private.pos_cad6_normalize_text(coalesce(p_product.shelf_life_unit, 'days'));
  v_base := coalesce(p_product.created_at, statement_timestamp());

  if v_unit in ('hour','hours','hora','horas') then
    return ((v_base + make_interval(hours => ceil(v_value)::integer)) at time zone v_timezone)::date;
  elsif v_unit in ('month','months','mes','meses') then
    return ((v_base + make_interval(months => ceil(v_value)::integer)) at time zone v_timezone)::date;
  else
    return ((v_base + make_interval(days => ceil(v_value)::integer)) at time zone v_timezone)::date;
  end if;
end;
$shelf_life_target$;

create or replace function private.pos_cad6_shelf_life_expired_for_sale(p_product public.pos_products)
returns boolean
language sql
stable
set search_path = ''
as $shelf_life_guard$
  select private.pos_cad6_product_is_perishable_blocking(p_product)
     and private.pos_cad6_product_shelf_life_target_date(p_product) is not null
     and private.pos_cad6_product_shelf_life_target_date(p_product)
         < private.pos_cad_business_date(p_product.license_id)
$shelf_life_guard$;

do $patch_expiring_report$
declare
  definition text;
begin
  select replace(pg_get_functiondef(to_regprocedure(
    'public.pos_get_expiring_batches_report_unlimited(text,text,text,text,integer,boolean)'
  )), chr(13), '') into definition;
  if md5(definition) is distinct from '52ef949af02a6e5c26b09dbe049f407c' then
    raise exception 'CAD_RELIABILITY_DEFINITION_DRIFT: pos_get_expiring_batches_report_unlimited';
  end if;

  definition := replace(definition, $before$  v_license_id uuid;$before$, $after$  v_license_id uuid;
  v_timezone text;
  v_today date;$after$);
  definition := replace(definition, $before$  v_license_id := (v_context->>'license_id')::uuid;$before$, $after$  v_license_id := (v_context->>'license_id')::uuid;
  v_timezone := private.pos_cad_business_timezone(v_license_id);
  v_today := private.pos_cad_business_date(v_license_id);$after$);
  definition := replace(definition, 'current_date', 'v_today');
  definition := replace(definition,
    'private.is_pos_batch_expired_for_sale(b.expiry_date)',
    'private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id)');
  definition := replace(definition,
    $before$when b.expiry_date is null and coalesce(b.alert_target_date, b.expiry_date) is null then 'missing'$before$,
    $after$when b.expiry_date is null and p.expiration_mode = 'STRICT' then 'missing'$after$);

  definition := replace(definition,
    $before$      case
        when private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) then 'vencido'$before$,
    $after$      case
        when b.expiry_date is null and p.expiration_mode = 'STRICT' then 'fecha_pendiente'
        when private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) then 'vencido'$after$);
  definition := replace(definition,
    $before$      case
        when private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) then 'Lote vencido'$before$,
    $after$      case
        when b.expiry_date is null and p.expiration_mode = 'STRICT' then 'Fecha de caducidad pendiente'
        when private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) then 'Lote vencido'$after$);
  definition := replace(definition,
    $before$      (greatest(coalesce(b.stock, 0) - coalesce(b.committed_stock, 0), 0) > 0 and (private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) or (b.alert_target_date is not null and b.alert_target_date::date < v_today))) as can_move_to_waste,$before$,
    $after$      (greatest(coalesce(b.stock, 0) - coalesce(b.committed_stock, 0), 0) > 0 and (private.is_pos_batch_expired_for_sale(b.expiry_date, v_license_id) or (p.expiration_mode <> 'STRICT' and b.alert_target_date is not null and b.alert_target_date::date < v_today))) as can_move_to_waste,$after$);

  definition := replace(definition,
    $before$      null::text as product_regularization_reason
    from public.pos_product_batches b$before$,
    $after$      null::text as product_regularization_reason,
      case when b.expiry_date is null and p.expiration_mode = 'STRICT' then null
        else coalesce(b.alert_target_date, b.expiry_date)::date - v_today end as days_remaining,
      b.server_version::integer as server_version
    from public.pos_product_batches b$after$);
  definition := replace(definition,
    $before$      case when (p.shelf_life_target_date is not null and p.shelf_life_target_date < v_today) then 'shelf_life_expired' when p.expiration_mode = 'STRICT' and p.has_current_active_batch is not true then 'strict_without_current_batch' else 'stock_without_batch' end as product_regularization_reason
    from product_stock_health p$before$,
    $after$      case when (p.shelf_life_target_date is not null and p.shelf_life_target_date < v_today) then 'shelf_life_expired' when p.expiration_mode = 'STRICT' and p.has_current_active_batch is not true then 'strict_without_current_batch' else 'stock_without_batch' end as product_regularization_reason,
      case when p.shelf_life_target_date is null then null else p.shelf_life_target_date - v_today end as days_remaining,
      null::integer as server_version
    from product_stock_health p$after$);
  definition := replace(definition,
    $before$    order by case operational_category when 'vencido' then 1 when 'vida_util_vencida' then 2 when 'sin_lote_vigente' then 3 when 'requiere_regularizacion' then 4 when 'proximo_vencer' then 5 else 9 end,$before$,
    $after$    order by case operational_category when 'vencido' then 1 when 'vida_util_vencida' then 2 when 'sin_lote_vigente' then 3 when 'requiere_regularizacion' then 4 when 'fecha_pendiente' then 5 when 'proximo_vencer' then 6 else 9 end,$after$);
  definition := replace(definition,
    $before$      'id', id, 'record_type', record_type, 'type', type,$before$,
    $after$      'id', id, 'alert_id', id, 'record_type', record_type, 'type', type,$after$);
  definition := replace(definition,
    $before$      'location', location, 'product_regularization_reason', product_regularization_reason$before$,
    $after$      'location', location, 'product_regularization_reason', product_regularization_reason,
      'days_remaining', days_remaining, 'server_version', server_version$after$);
  definition := replace(definition,
    $before$return jsonb_build_object('success', true, 'summary', coalesce(v_summary, '{}'::jsonb), 'batches', coalesce(v_items, '[]'::jsonb), 'items', coalesce(v_items, '[]'::jsonb));$before$,
    $after$return jsonb_build_object('success', true, 'summary', coalesce(v_summary, '{}'::jsonb), 'batches', coalesce(v_items, '[]'::jsonb), 'items', coalesce(v_items, '[]'::jsonb), 'business_date', v_today, 'business_timezone', v_timezone);$after$);

  if position('current_date' in definition) > 0
    or position('private.is_pos_batch_expired_for_sale(b.expiry_date)' in definition) > 0
    or position('null::integer as server_version' in definition) = 0
    or position('b.server_version::integer as server_version' in definition) = 0
    or position('''alert_id'', id' in definition) = 0
    or position('''fecha_pendiente''' in definition) = 0
    or position('v_timezone text' in definition) = 0
    or position('''business_timezone'', v_timezone' in definition) = 0 then
    raise exception 'CAD_RELIABILITY_REPORT_PATCH_INCOMPLETE';
  end if;
  execute definition;
end;
$patch_expiring_report$;

do $patch_sale_guards$
declare
  definition text;
begin
  select replace(pg_get_functiondef(to_regprocedure(
    'private.resolve_direct_partial_inventory_v1(uuid,jsonb,text)'
  )), chr(13), '') into definition;
  if md5(definition) is distinct from '1a728f4a00a1cbefa826ba8a455f72a9' then
    raise exception 'CAD_RELIABILITY_DEFINITION_DRIFT: resolve_direct_partial_inventory_v1';
  end if;
  definition := replace(definition,
    'private.is_pos_batch_expired_for_sale(v_batch.expiry_date)',
    'private.is_pos_batch_expired_for_sale(v_batch.expiry_date, p_license_id)');
  definition := replace(definition,
    'private.is_pos_batch_expired_for_sale(b.expiry_date)',
    'private.is_pos_batch_expired_for_sale(b.expiry_date, p_license_id)');
  if position('private.is_pos_batch_expired_for_sale(v_batch.expiry_date)' in definition) > 0
    or position('private.is_pos_batch_expired_for_sale(b.expiry_date)' in definition) > 0 then
    raise exception 'CAD_RELIABILITY_DIRECT_SALE_PATCH_INCOMPLETE';
  end if;
  execute definition;

  select replace(pg_get_functiondef(to_regprocedure(
    'private.resolve_sale_inventory_allocations_direct_rest_inv5(uuid,jsonb,text)'
  )), chr(13), '') into definition;
  if md5(definition) is distinct from 'd6129cfaa646c696e4eb534998db143a' then
    raise exception 'CAD_RELIABILITY_DEFINITION_DRIFT: resolve_sale_inventory_allocations_direct_rest_inv5';
  end if;
  definition := replace(definition,
    'private.is_pos_batch_expired_for_sale(v_batch.expiry_date)',
    'private.is_pos_batch_expired_for_sale(v_batch.expiry_date, p_license_id)');
  definition := replace(definition,
    'private.is_pos_batch_expired_for_sale(b.expiry_date)',
    'private.is_pos_batch_expired_for_sale(b.expiry_date, p_license_id)');
  if position('private.is_pos_batch_expired_for_sale(v_batch.expiry_date)' in definition) > 0
    or position('private.is_pos_batch_expired_for_sale(b.expiry_date)' in definition) > 0 then
    raise exception 'CAD_RELIABILITY_ALLOCATOR_PATCH_INCOMPLETE';
  end if;
  execute definition;
end;
$patch_sale_guards$;

commit;
