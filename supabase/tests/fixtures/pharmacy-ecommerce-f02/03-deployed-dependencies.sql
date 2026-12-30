-- Exact deployed dependencies of the public signature, pharmacy stock gate and business-capability postprocess.
-- Read-only capture from odlrhijtfyavryeqivaa on 2026-12-05; only license entitlement/auth data are synthetic.

-- private.ecommerce_license_feature_text(p_license_id uuid, p_feature_key text) md5=9c873f2a20a74a911955ae8eb22a8124 owner=postgres security_definer=true config=["search_path=\"\""]
CREATE OR REPLACE FUNCTION private.ecommerce_license_feature_text(p_license_id uuid, p_feature_key text)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select entitlement.effective_features ->> p_feature_key
  from private.license_entitlement_state_v1(p_license_id) entitlement
  where entitlement.is_entitled
  limit 1;
$function$
;

-- private.product_uses_batches(p_product pos_products) md5=1aa1e4f7213a2772a823c8fae62755cd owner=postgres security_definer=false config=["search_path=\"\""]
CREATE OR REPLACE FUNCTION private.product_uses_batches(p_product pos_products)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  v_cfg jsonb := p_product.batch_management;
begin
  if v_cfg is null then
    return false;
  end if;

  if jsonb_typeof(v_cfg) = 'boolean' then
    return v_cfg = 'true'::jsonb;
  end if;

  if jsonb_typeof(v_cfg) = 'object' then
    return lower(coalesce(v_cfg->>'enabled', '')) in ('true','1','yes','si','sí','enabled','active')
      or lower(coalesce(v_cfg->>'batchManagement', '')) in ('true','1','yes','si','sí','enabled','active')
      or lower(coalesce(v_cfg->>'manageBatches', '')) in ('true','1','yes','si','sí','enabled','active')
      or lower(coalesce(v_cfg->>'useBatches', '')) in ('true','1','yes','si','sí','enabled','active')
      or lower(coalesce(v_cfg->>'mode', '')) in ('batch','batches','lote','lotes','fefo');
  end if;

  return false;
end;
$function$
;

-- private.loy_store_pharmacy_sellable_stock(p_product ecommerce_published_products) md5=4c34b77293804c3f6b41c5c411d2b93b owner=postgres security_definer=false config=["search_path=\"\""]
CREATE OR REPLACE FUNCTION private.loy_store_pharmacy_sellable_stock(p_product ecommerce_published_products)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select case when p.deleted_at is not null or p.is_active is not true then 0 else (
    select coalesce(sum(b.stock - b.committed_stock), 0)
    from public.pos_product_batches b
    where b.license_id = p.license_id and b.product_id = p.id
      and b.deleted_at is null and b.is_active is true
      and b.status = 'active' and b.track_stock is true
      and b.stock > b.committed_stock
      -- Match Farmacia sale authority; an alert target is not an expiry date.
      and isfinite(b.expiry_date)
      and (b.expiry_date at time zone 'UTC')::date >= current_date
  ) end
  from public.pos_products p
  where p.license_id = p_product.license_id
    and p.id = coalesce(p_product.product_id, p_product.local_product_ref)
    and p.track_stock is true and private.product_uses_batches(p)
    and p.expiration_mode in ('STRICT', 'SHELF_LIFE')
    and exists (
      select 1 from public.business_profiles bp
      where bp.license_id = p.license_id and 'farmacia' = any(bp.business_type)
    );
$function$
;

-- private.ecommerce_normalized_business_types(p_license_id uuid) md5=26ae5351ea313c81bfb23ed17949e865 owner=postgres security_definer=true config=["search_path=\"\""]
CREATE OR REPLACE FUNCTION private.ecommerce_normalized_business_types(p_license_id uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce(array_agg(distinct normalized order by normalized), '{}'::text[])
  from (
    select case lower(btrim(raw_type::text))
      when 'restaurante' then 'food_service'
      when 'darkitchen' then 'food_service'
      when 'antojitos' then 'food_service'
      when 'food_service' then 'food_service'
      when 'abarrotes' then 'abarrotes'
      when 'hardware' then 'hardware'
      when 'apparel' then 'apparel'
      when 'farmacia' then 'farmacia'
      when 'verduleria/fruteria' then 'verduleria/fruteria'
      else null
    end normalized
    from public.business_profiles bp,
         unnest(coalesce(bp.business_type, '{}'::public.business_category[])) raw_type
    where bp.license_id = p_license_id
  ) values_normalized
  where normalized is not null;
$function$
;

-- private.ecommerce_business_supports_capability(p_license_id uuid, p_capability text) md5=1b49f89e06464817c8a8fd13cfb38481 owner=postgres security_definer=true config=["search_path=\"\""]
CREATE OR REPLACE FUNCTION private.ecommerce_business_supports_capability(p_license_id uuid, p_capability text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with types as (
    select unnest(private.ecommerce_normalized_business_types(p_license_id)) value
  )
  select case p_capability
    when 'restaurant_modifiers' then exists (
      select 1 from types where value = 'food_service'
    )
    when 'wholesale_pricing' then exists (
      select 1 from types
      where value in ('abarrotes','hardware','apparel','verduleria/fruteria')
    )
    when 'variants' then exists (
      select 1 from types
      where value in ('abarrotes','hardware','apparel','farmacia')
    )
    when 'bulk_sales' then exists (
      select 1 from types
      where value in ('abarrotes','hardware','verduleria/fruteria')
    )
    when 'prescription_fields' then exists (
      select 1 from types where value = 'farmacia'
    )
    when 'recipes' then exists (
      select 1 from types where value = 'food_service'
    )
    else false
  end;
$function$
;
