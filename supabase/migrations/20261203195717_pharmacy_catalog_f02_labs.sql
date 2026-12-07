-- PHARMACY-CATALOG-F02: additive laboratory catalog foundation.
-- Draft until product/snapshot/delta clients, reports and portability are integrated.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create function private.normalize_pos_laboratory_name_key_v1(p_name text)
returns text language sql immutable strict set search_path = ''
as $function$
  select regexp_replace(
    lower(btrim(regexp_replace(translate(p_name,
      U&'\0009\000A\000B\000C\000D\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF',
      repeat(' ', 24)), ' +', ' ', 'g'))),
    '^(laboratorios|laboratorio|lab[.]?) (.+)$', '\2');
$function$;
revoke all on function private.normalize_pos_laboratory_name_key_v1(text)
  from public, anon, authenticated, service_role;

create table public.pos_laboratories (
  id text primary key,
  license_id uuid not null references public.licenses(id) on delete cascade,
  name text not null,
  name_key text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  server_version integer not null default 1 check (server_version >= 1),
  created_by_device_id uuid references public.license_devices(id),
  updated_by_device_id uuid references public.license_devices(id),
  created_by_staff_user_id uuid references public.license_staff_users(id),
  updated_by_staff_user_id uuid references public.license_staff_users(id),
  last_idempotency_key text,
  metadata jsonb not null default '{}'::jsonb,
  constraint pos_laboratories_name_key_valid check (
    name_key <> '' and name_key = private.normalize_pos_laboratory_name_key_v1(name)
  ),
  constraint pos_laboratories_license_id_id_unique unique (license_id, id),
  constraint pos_laboratories_license_name_key_unique unique (license_id, name_key)
);
create index pos_laboratories_license_updated_idx
  on public.pos_laboratories (license_id, updated_at, id);
alter table public.pos_laboratories enable row level security;
revoke all on public.pos_laboratories from public, anon, authenticated, service_role;

-- Keep the original laboratory text, including its casing and prefix.
-- Lock writers during the small deterministic backfill; fail rather than bypass
-- existing pharmacy guards or change any unrelated product attributes.
lock table public.pos_products in share row exclusive mode;
alter table public.pos_products add column laboratory_id text;
alter table public.pos_products add constraint pos_products_laboratory_license_fkey
  foreign key (license_id, laboratory_id)
  references public.pos_laboratories (license_id, id);
create index pos_products_license_laboratory_idx
  on public.pos_products (license_id, laboratory_id);

create temporary table pharmacy_f02_products_before on commit drop as
  select id, license_id, laboratory, to_jsonb(p) - 'laboratory_id' as original,
         private.normalize_pos_laboratory_name_key_v1(laboratory) as name_key,
         created_at
  from public.pos_products p
  where coalesce(private.normalize_pos_laboratory_name_key_v1(laboratory), '') <> '';

insert into public.pos_laboratories (id, license_id, name, name_key, created_at, metadata)
select 'lab_' || md5(license_id::text || ':' || name_key), license_id,
       laboratory, name_key, created_at, jsonb_build_object('source','legacy_backfill')
from (
  select distinct on (license_id, name_key) *
  from pg_temp.pharmacy_f02_products_before
  order by license_id, name_key, created_at, id
) canonical
on conflict (license_id, name_key) do nothing;

update public.pos_products p
set laboratory_id = l.id
from pg_temp.pharmacy_f02_products_before b
join public.pos_laboratories l
  on l.license_id = b.license_id and l.name_key = b.name_key
where p.id = b.id and p.license_id = b.license_id
  and p.laboratory_id is distinct from l.id;

do $verify$
begin
  if exists (
    select 1 from pg_temp.pharmacy_f02_products_before b
    left join public.pos_products p on p.id = b.id and p.license_id = b.license_id
    left join public.pos_laboratories l on l.id = p.laboratory_id and l.license_id = p.license_id
    where p.id is null or l.id is null or l.name_key is distinct from b.name_key
      or (to_jsonb(p) - 'laboratory_id') is distinct from b.original
  ) then
    raise exception 'PHARMACY_F02_BACKFILL_CONCILIATION_FAILED';
  end if;
end;
$verify$;

-- Resolve legacy text at the same database write boundary used by old clients.
-- An explicit ID is accepted only in its own license; archived references are
-- retained on existing products but cannot be newly assigned.
create function private.pharmacy_laboratory_write_guard_v1()
returns trigger language plpgsql security definer set search_path = ''
as $function$
declare
  v_key text;
  v_lab public.pos_laboratories;
  v_old_id text;
  v_new_identity boolean;
  v_created boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_old_id := old.laboratory_id;
    if new.license_id = old.license_id
       and new.laboratory_id is not distinct from old.laboratory_id
       and new.laboratory is not distinct from old.laboratory then
      return new;
    end if;
  end if;
  v_key := coalesce(private.normalize_pos_laboratory_name_key_v1(new.laboratory), '');
  -- Old clients can trim/case-normalize the original text on unrelated edits.
  -- Keep its existing identity even if the catalog has since been renamed.
  if tg_op = 'UPDATE' and new.license_id = old.license_id
      and old.laboratory_id is not null
      and new.laboratory_id is not distinct from old.laboratory_id
      and v_key = private.normalize_pos_laboratory_name_key_v1(old.laboratory) then
    return new;
  end if;
  v_new_identity := new.laboratory_id is not null and
    (tg_op = 'INSERT' or new.laboratory_id is distinct from v_old_id);

  if v_new_identity then
    select * into v_lab from public.pos_laboratories
      where license_id = new.license_id and id = new.laboratory_id for share;
    if not found then raise exception 'PHARMACY_LABORATORY_REFERENCE_INVALID' using errcode = 'P0001'; end if;
    if not v_lab.is_active or v_lab.deleted_at is not null then
      raise exception 'PHARMACY_LABORATORY_ARCHIVED' using errcode = 'P0001';
    end if;
    if v_key <> '' and v_key <> v_lab.name_key then
      raise exception 'PHARMACY_LABORATORY_NAME_MISMATCH' using errcode = 'P0001';
    end if;
    return new;
  end if;

  if v_key = '' then
    new.laboratory_id := null;
    return new;
  end if;
  -- A legacy spelling change may refer to the same identity; keep raw text.
  select * into v_lab from public.pos_laboratories
    where license_id = new.license_id and name_key = v_key for share;
  if not found then
    insert into public.pos_laboratories (id, license_id, name, name_key, metadata)
    values ('lab_' || md5(new.license_id::text || ':' || v_key),
      new.license_id, new.laboratory, v_key, jsonb_build_object('source','legacy_product_write'))
    on conflict (license_id, name_key) do nothing returning * into v_lab;
    v_created := found;
    if not v_created then
      select * into strict v_lab from public.pos_laboratories
        where license_id = new.license_id and name_key = v_key for share;
    end if;
  end if;
  if (not v_lab.is_active or v_lab.deleted_at is not null)
      and v_lab.id is distinct from v_old_id then
    raise exception 'PHARMACY_LABORATORY_ARCHIVED' using errcode = 'P0001';
  end if;
  new.laboratory_id := v_lab.id;
  -- A newly resolved identity is included in future negotiated delta pulls.
  if v_created then
    perform private.record_pos_sync_event(new.license_id, 'laboratory', v_lab.id,
      'create', null, null, null, jsonb_build_object('source','legacy_product_write'), 1);
  end if;
  return new;
end;
$function$;
revoke all on function private.pharmacy_laboratory_write_guard_v1()
  from public, anon, authenticated, service_role;
create trigger pos_products_pharmacy_laboratory_write_guard_v1
  before insert or update of laboratory, laboratory_id, license_id on public.pos_products
  for each row execute function private.pharmacy_laboratory_write_guard_v1();

-- Authorized catalog mutations and additive negotiation. Existing v2/v3 snapshot and
-- v1 delta endpoints keep their previous scopes; only the new client sees lab events.
create or replace function private.pos_laboratory_to_jsonb(p_row public.pos_laboratories)
returns jsonb
language sql stable set search_path = ''
as $function$
  select jsonb_build_object(
    'id', p_row.id,
    'license_id', p_row.license_id,
    'name', p_row.name,
    'name_key', p_row.name_key,
    'is_active', p_row.is_active,
    'created_at', p_row.created_at,
    'updated_at', p_row.updated_at,
    'deleted_at', p_row.deleted_at,
    'server_version', p_row.server_version,
    'metadata', p_row.metadata
  );
$function$;

create function public.pos_upsert_laboratory_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_laboratory jsonb default '{}'::jsonb,
  p_expected_version integer default null,
  p_idempotency_key text default null
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_context jsonb;
  v_rate jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_id uuid;
  v_id text;
  v_name text;
  v_key text;
  v_active boolean;
  v_existing public.pos_laboratories;
  v_saved public.pos_laboratories;
  v_event public.pos_sync_events;
  v_idem public.pos_idempotency_keys;
  v_hash text;
  v_response jsonb;
  v_changed boolean := false;
begin
  v_rate := public.enforce_pos_rpc_rate_limit_v2(
    p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_upsert_laboratory_v1','POS_WRITE',120,600,300,'RPC_RATE_LIMITED','{}'::jsonb
  );
  if coalesce((v_rate->>'allowed')::boolean,false) is false then
    return public.build_pos_rpc_rate_limited_response(v_rate)::jsonb;
  end if;
  v_context := private.validate_product_inventory_actor(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token);
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_product_actor_authority(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_id := nullif(v_context->>'staff_user_id','')::uuid;
  if not exists (select 1 from public.business_profiles bp where bp.license_id = v_license_id
    and 'farmacia'::public.business_category = any(bp.business_type)) then
    raise exception 'PHARMACY_LABORATORY_RUBRO_REQUIRED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_laboratory) is distinct from 'object' then
    raise exception 'PHARMACY_LABORATORY_OBJECT_REQUIRED' using errcode = 'P0001';
  end if;
  v_id := nullif(btrim(p_laboratory->>'id'),'');
  v_name := p_laboratory->>'name';
  v_key := coalesce(private.normalize_pos_laboratory_name_key_v1(v_name),'');
  v_active := coalesce((p_laboratory->>'is_active')::boolean,(p_laboratory->>'isActive')::boolean,true);
  if v_id is null or length(v_id)>160 then raise exception 'PHARMACY_LABORATORY_ID_INVALID' using errcode = 'P0001'; end if;
  if v_key='' or length(v_name)>160 then raise exception 'PHARMACY_LABORATORY_NAME_INVALID' using errcode = 'P0001'; end if;
  if coalesce(p_laboratory->>'name_key',p_laboratory->>'nameKey',v_key) is distinct from v_key then
    raise exception 'PHARMACY_LABORATORY_NAME_KEY_MISMATCH' using errcode = 'P0001';
  end if;
  v_hash := md5(jsonb_build_object('entity','laboratory','id',v_id,'name',v_name,'active',v_active,
    'version',p_expected_version,'device',v_device_id,'staff',v_staff_id)::text);
  if not private.insert_pos_idempotency_processing(v_license_id,p_idempotency_key,
    'laboratory.upsert.v1','laboratory',v_id,v_hash) then
    select * into strict v_idem from public.pos_idempotency_keys
      where license_id=v_license_id and idempotency_key=p_idempotency_key;
    if v_idem.operation_type <> 'laboratory.upsert.v1' or v_idem.entity_type <> 'laboratory'
      or v_idem.entity_id is distinct from v_id or v_idem.request_hash is distinct from v_hash then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
    end if;
    if v_idem.status='completed' and v_idem.response_payload is not null then return v_idem.response_payload; end if;
    return jsonb_build_object('success',false,'code','IDEMPOTENCY_PROCESSING','idempotency_key',p_idempotency_key);
  end if;

  select * into v_existing from public.pos_laboratories where id=v_id for update;
  if found and v_existing.license_id<>v_license_id then
    v_response := jsonb_build_object('success',false,'code','PHARMACY_LABORATORY_ID_COLLISION');
  elsif v_existing.id is not null then
    if (p_expected_version is null and v_existing.name_key = v_key)
      or (v_existing.name is not distinct from v_name and v_existing.is_active is not distinct from v_active) then
      v_saved := v_existing;
    elsif p_expected_version is null or p_expected_version<>v_existing.server_version then
      v_response := jsonb_build_object('success',false,
        'code',case when p_expected_version is null then 'EXPECTED_VERSION_REQUIRED' else 'VERSION_CONFLICT' end,
        'laboratory',private.pos_laboratory_to_jsonb(v_existing),'server_version',v_existing.server_version);
    else
      begin
        update public.pos_laboratories set name=v_name,name_key=v_key,is_active=v_active,deleted_at=null,
          updated_at=now(),server_version=server_version+1,updated_by_device_id=v_device_id,
          updated_by_staff_user_id=v_staff_id,last_idempotency_key=p_idempotency_key
          where license_id=v_license_id and id=v_id returning * into strict v_saved;
        v_changed := true;
      exception when unique_violation then
        v_response := jsonb_build_object('success',false,'code','PHARMACY_LABORATORY_NAME_CONFLICT');
      end;
    end if;
  else
    if p_expected_version is not null then
      v_response := jsonb_build_object('success',false,'code','PHARMACY_LABORATORY_REFERENCE_MISSING');
    else
      insert into public.pos_laboratories(id,license_id,name,name_key,is_active,created_by_device_id,
        updated_by_device_id,created_by_staff_user_id,updated_by_staff_user_id,last_idempotency_key)
      values(v_id,v_license_id,v_name,v_key,v_active,v_device_id,v_device_id,v_staff_id,v_staff_id,p_idempotency_key)
      on conflict do nothing returning * into v_saved;
      v_changed := found;
      if not v_changed then
        select * into v_saved from public.pos_laboratories
          where license_id=v_license_id and name_key=v_key for share;
        if not found then
          v_response := jsonb_build_object('success',false,'code','PHARMACY_LABORATORY_ID_COLLISION');
        end if;
      end if;
    end if;
  end if;

  if v_response is null then
    if v_saved.id is null then raise exception 'PHARMACY_LABORATORY_CANONICAL_RESOLUTION_FAILED'; end if;
    if v_changed then
      v_event := private.record_pos_sync_event(v_license_id,'laboratory',v_saved.id,
        case when v_saved.server_version=1 then 'create' else 'update' end,
        v_device_id,v_staff_id,p_idempotency_key,jsonb_build_object('source','pos_upsert_laboratory_v1'),v_saved.server_version);
    end if;
    v_response := jsonb_build_object('success',true,
      'laboratory',private.pos_laboratory_to_jsonb(v_saved)||jsonb_build_object('client_id',v_id),
      'server_version',v_saved.server_version,'event',case when v_event.id is not null then to_jsonb(v_event) else null end);
  end if;
  v_response := v_response||jsonb_build_object('idempotency_key',p_idempotency_key);
  perform private.complete_pos_idempotency(v_license_id,p_idempotency_key,v_response);
  return v_response;
end;
$function$;

CREATE OR REPLACE FUNCTION private.pos_product_to_jsonb(p_row public.pos_products)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', p_row.id,
    'license_id', p_row.license_id,
    'category_id', p_row.category_id,
    'name', p_row.name,
    'name_key', p_row.name_key,
    'description', p_row.description,
    'barcode', p_row.barcode,
    'barcode_key', p_row.barcode_key,
    'sku', p_row.sku,
    'sku_key', p_row.sku_key,
    'image_ref', p_row.image_ref,
    'image_url', p_row.image_url,
    'location', p_row.location,
    'price', p_row.price,
    'cost', p_row.cost,
    'stock', p_row.stock,
    'committed_stock', p_row.committed_stock,
    'min_stock', p_row.min_stock,
    'max_stock', p_row.max_stock,
    'track_stock', p_row.track_stock,
    'is_active', p_row.is_active,
    'product_type', p_row.product_type,
    'sale_type', p_row.sale_type,
    'bulk_data', p_row.bulk_data,
    'conversion_factor', p_row.conversion_factor,
    'batch_management', p_row.batch_management,
    'recipe', p_row.recipe,
    'modifiers', p_row.modifiers,
    'wholesale_tiers', p_row.wholesale_tiers,
    'prescription_type', p_row.prescription_type,
    'active_substance', p_row.active_substance,
    'laboratory', p_row.laboratory,
    'laboratory_id', p_row.laboratory_id,
    'requires_prescription', p_row.requires_prescription,
    'presentation', p_row.presentation,
    'expiration_mode', p_row.expiration_mode,
    'shelf_life_value', p_row.shelf_life_value,
    'shelf_life_unit', p_row.shelf_life_unit,
    'search_tokens', p_row.search_tokens,
    'search_ngrams', p_row.search_ngrams,
    'low_stock_alert_status', p_row.low_stock_alert_status,
    'active_stock_status', p_row.active_stock_status,
    'created_at', p_row.created_at,
    'updated_at', p_row.updated_at,
    'deleted_at', p_row.deleted_at,
    'server_version', p_row.server_version,
    'metadata', p_row.metadata
  );
$function$;

CREATE OR REPLACE FUNCTION public.pos_upsert_product_unlimited(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_product jsonb DEFAULT '{}'::jsonb, p_initial_batches jsonb DEFAULT '[]'::jsonb, p_expected_version integer DEFAULT NULL::integer, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_user_id uuid;
  v_product_id text;
  v_category_id text;
  v_name text;
  v_name_key text;
  v_barcode text;
  v_barcode_key text;
  v_sku text;
  v_sku_key text;
  v_product_type text;
  v_sale_type text;
  v_expiration_mode text;
  v_shelf_life_value numeric;
  v_shelf_life_unit text;
  v_price numeric;
  v_cost numeric;
  v_stock numeric;
  v_committed_stock numeric;
  v_existing public.pos_products;
  v_saved public.pos_products;
  v_saved_batch public.pos_product_batches;
  v_batch_item jsonb;
  v_batch_id text;
  v_batch_sku text;
  v_batch_sku_key text;
  v_batch_stock numeric;
  v_batch_cost numeric;
  v_batch_price numeric;
  v_batch_status text;
  v_batch_created_at timestamptz;
  v_batch_expiry_date timestamptz;
  v_batch_alert_target_date timestamptz;
  v_batch_alert_type text;
  v_event public.pos_sync_events;
  v_events jsonb := '[]'::jsonb;
  v_batches jsonb := '[]'::jsonb;
  v_response jsonb;
  v_idem public.pos_idempotency_keys;
  v_inserted_idem boolean;
  v_is_create boolean;
  v_has_initial_batches boolean := false;
  v_search_tokens text[];
  v_search_ngrams text[];
  v_laboratory public.pos_laboratories;
  v_laboratory_id text;
  v_laboratory_name text;
begin
  v_context := private.validate_product_inventory_actor(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_product_actor_authority(v_context);
  if jsonb_typeof(coalesce(p_initial_batches, '[]'::jsonb)) = 'array'
    and jsonb_array_length(coalesce(p_initial_batches, '[]'::jsonb)) > 0 then
    perform private.assert_inventory_actor_authority(v_context);
  end if;
  if not exists (
    select 1 from public.pos_products existing
    where existing.license_id = (v_context->>'license_id')::uuid
      and existing.id = nullif(p_product->>'id', '')
      and existing.deleted_at is null
  ) and greatest(
    coalesce(nullif(p_product->>'stock', '')::numeric, 0),
    coalesce(nullif(p_product->>'committed_stock', '')::numeric, 0),
    coalesce(nullif(p_product->>'committedStock', '')::numeric, 0)
  ) > 0 then
    perform private.assert_inventory_actor_authority(v_context);
  end if;

  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_user_id := nullif(v_context->>'staff_user_id', '')::uuid;

  if coalesce(jsonb_typeof(p_initial_batches), 'array') <> 'array' then
    raise exception 'INITIAL_BATCHES_ARRAY_REQUIRED' using errcode = 'P0001';
  end if;
  v_has_initial_batches := jsonb_array_length(coalesce(p_initial_batches, '[]'::jsonb)) > 0;

  v_product_id := nullif(btrim(coalesce(p_product->>'id', '')), '');
  if v_product_id is null then raise exception 'PRODUCT_ID_REQUIRED' using errcode = 'P0001'; end if;

  v_name := nullif(btrim(coalesce(p_product->>'name', '')), '');
  if v_name is null then raise exception 'PRODUCT_NAME_REQUIRED' using errcode = 'P0001'; end if;
  v_name_key := private.normalize_pos_product_name_key(v_name);

  v_category_id := nullif(btrim(coalesce(p_product->>'category_id', p_product->>'categoryId', '')), '');
  if v_category_id is not null and not exists (
    select 1 from public.pos_categories c where c.license_id = v_license_id and c.id = v_category_id and c.deleted_at is null
  ) then
    v_category_id := null;
  end if;

  v_barcode := nullif(btrim(coalesce(p_product->>'barcode', '')), '');
  v_barcode_key := private.normalize_pos_barcode_key(coalesce(p_product->>'barcode_key', p_product->>'barcodeKey', v_barcode));
  v_sku := nullif(btrim(coalesce(p_product->>'sku', '')), '');
  v_sku_key := private.normalize_pos_sku_key(coalesce(p_product->>'sku_key', p_product->>'skuKey', v_sku));
  v_product_type := lower(coalesce(nullif(p_product->>'product_type', ''), nullif(p_product->>'productType', ''), 'sellable'));
  v_sale_type := lower(coalesce(nullif(p_product->>'sale_type', ''), nullif(p_product->>'saleType', ''), 'unit'));
  v_expiration_mode := upper(coalesce(nullif(p_product->>'expiration_mode', ''), nullif(p_product->>'expirationMode', ''), 'NONE'));
  if v_product_type not in ('sellable','ingredient') then raise exception 'INVALID_PRODUCT_TYPE' using errcode = 'P0001'; end if;
  if v_sale_type not in ('unit','bulk') then raise exception 'INVALID_SALE_TYPE' using errcode = 'P0001'; end if;
  if v_expiration_mode not in ('STRICT','SHELF_LIFE','NONE') then raise exception 'INVALID_EXPIRATION_MODE' using errcode = 'P0001'; end if;

  v_shelf_life_value := nullif(coalesce(p_product->>'shelf_life_value', p_product->>'shelfLifeValue', ''), '')::numeric;
  v_shelf_life_unit := nullif(btrim(coalesce(p_product->>'shelf_life_unit', p_product->>'shelfLifeUnit', '')), '');
  v_price := greatest(coalesce(nullif(p_product->>'price', '')::numeric, 0), 0);
  v_cost := greatest(coalesce(nullif(p_product->>'cost', '')::numeric, 0), 0);
  v_stock := greatest(coalesce(nullif(p_product->>'stock', '')::numeric, 0), 0);
  v_committed_stock := greatest(coalesce(nullif(p_product->>'committed_stock', '')::numeric, nullif(p_product->>'committedStock', '')::numeric, 0), 0);

  if jsonb_typeof(p_product->'search_tokens') = 'array' then
    select array(select jsonb_array_elements_text(p_product->'search_tokens')) into v_search_tokens;
  else
    v_search_tokens := null;
  end if;
  if jsonb_typeof(p_product->'search_ngrams') = 'array' then
    select array(select jsonb_array_elements_text(p_product->'search_ngrams')) into v_search_ngrams;
  else
    v_search_ngrams := null;
  end if;

  v_inserted_idem := private.insert_pos_idempotency_processing(v_license_id, p_idempotency_key, 'product.upsert', 'product', v_product_id, null);
  if not v_inserted_idem then
    select * into v_idem from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = p_idempotency_key limit 1;
    if v_idem.status = 'completed' and v_idem.response_payload is not null then return v_idem.response_payload; end if;
    return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PROCESSING', 'message', 'La operacion ya esta en proceso.', 'idempotency_key', p_idempotency_key);
  end if;

  select * into v_existing from public.pos_products where license_id = v_license_id and id = v_product_id for update;
  v_is_create := v_existing.id is null;

  if not v_is_create and v_has_initial_batches then
    v_response := jsonb_build_object(
      'success', false,
      'code', 'INITIAL_BATCHES_CREATE_ONLY',
      'message', 'Los lotes iniciales solo se permiten al crear un producto. Edita las variantes mediante el catálogo de lotes.',
      'field', 'initialBatches',
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;


  if v_is_create
    and v_stock > 0
    and v_has_initial_batches is not true
    and (
      v_expiration_mode in ('STRICT','SHELF_LIFE')
      or (
        jsonb_typeof(coalesce(p_product->'batch_management', p_product->'batchManagement')) = 'boolean'
        and coalesce(p_product->'batch_management', p_product->'batchManagement') = 'true'::jsonb
      )
      or (
        jsonb_typeof(coalesce(p_product->'batch_management', p_product->'batchManagement')) = 'object'
        and (
          lower(coalesce(coalesce(p_product->'batch_management', p_product->'batchManagement')->>'enabled', '')) in ('true','1','yes','si','sí','enabled','active')
          or lower(coalesce(coalesce(p_product->'batch_management', p_product->'batchManagement')->>'batchManagement', '')) in ('true','1','yes','si','sí','enabled','active')
          or lower(coalesce(coalesce(p_product->'batch_management', p_product->'batchManagement')->>'manageBatches', '')) in ('true','1','yes','si','sí','enabled','active')
          or lower(coalesce(coalesce(p_product->'batch_management', p_product->'batchManagement')->>'useBatches', '')) in ('true','1','yes','si','sí','enabled','active')
          or lower(coalesce(coalesce(p_product->'batch_management', p_product->'batchManagement')->>'mode', '')) in ('batch','batches','lote','lotes','fefo')
        )
      )
    )
  then
    v_response := jsonb_build_object(
      'success', false,
      'code', 'INITIAL_BATCH_REQUIRED_FOR_EXPIRING_PRODUCT',
      'message', 'No se puede guardar stock inicial sin lote para productos con caducidad. Crea un lote inicial o guarda el producto sin stock.',
      'field', 'initialBatches',
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  if not v_is_create then
    if v_existing.deleted_at is not null then
      v_response := jsonb_build_object('success', false, 'code', 'PRODUCT_DELETED', 'message', 'El producto ya fue eliminado.', 'product', private.pos_product_to_jsonb(v_existing), 'server_version', v_existing.server_version, 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;
    if p_expected_version is not null and p_expected_version <> v_existing.server_version then
      insert into public.pos_sync_conflicts (license_id, entity_type, entity_id, conflict_type, local_payload, server_payload, actor_device_id, actor_staff_user_id)
      values (v_license_id, 'product', v_product_id, 'VERSION_CONFLICT', p_product, private.pos_product_to_jsonb(v_existing), v_device_id, v_staff_user_id);
      v_response := jsonb_build_object('success', false, 'code', 'VERSION_CONFLICT', 'message', 'El producto fue modificado en otro dispositivo.', 'product', private.pos_product_to_jsonb(v_existing), 'server_version', v_existing.server_version, 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;
  end if;

  if v_expiration_mode = 'SHELF_LIFE'
    and v_has_initial_batches
    and coalesce(v_shelf_life_value, v_existing.shelf_life_value, 0) <= 0
    and exists (
      select 1
      from jsonb_array_elements(coalesce(p_initial_batches, '[]'::jsonb)) as pre_batch(value)
      where greatest(coalesce(nullif(pre_batch.value->>'stock', '')::numeric, 0), 0) > 0
        and nullif(pre_batch.value->>'expiry_date', '') is null
        and nullif(pre_batch.value->>'expiryDate', '') is null
        and nullif(pre_batch.value->>'alert_target_date', '') is null
        and nullif(pre_batch.value->>'alertTargetDate', '') is null
    )
  then
    v_response := jsonb_build_object(
      'success', false,
      'code', 'SHELF_LIFE_VALUE_REQUIRED',
      'message', 'Indica una vida util valida para crear inventario con caducidad estimada.',
      'field', 'shelfLifeValue',
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  if v_barcode_key is not null and exists (select 1 from public.pos_products p where p.license_id = v_license_id and p.barcode_key = v_barcode_key and p.deleted_at is null and p.id <> v_product_id) then
    v_response := jsonb_build_object('success', false, 'code', 'DUPLICATE_BARCODE', 'message', 'El codigo de barras ya esta registrado en otro producto.', 'field', 'barcode', 'idempotency_key', p_idempotency_key);
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  if v_sku_key is not null and exists (select 1 from public.pos_products p where p.license_id = v_license_id and p.sku_key = v_sku_key and p.deleted_at is null and p.id <> v_product_id) then
    v_response := jsonb_build_object('success', false, 'code', 'DUPLICATE_SKU', 'message', 'El SKU ya esta registrado en otro producto.', 'field', 'sku', 'idempotency_key', p_idempotency_key);
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  -- The negotiated F02 client sends the canonical ID; omitted ID preserves the legacy contract.
  if p_product ? 'laboratory_id' then
    v_laboratory_id := nullif(btrim(p_product->>'laboratory_id'),'');
    if v_laboratory_id is not null then
      select * into v_laboratory from public.pos_laboratories
        where license_id=v_license_id and id=v_laboratory_id for share;
      if not found then
        raise exception 'PHARMACY_LABORATORY_REFERENCE_INVALID' using errcode = 'P0001';
      end if;
      if (not v_laboratory.is_active or v_laboratory.deleted_at is not null)
          and (v_is_create or v_existing.laboratory_id is distinct from v_laboratory_id) then
        raise exception 'PHARMACY_LABORATORY_ARCHIVED' using errcode = 'P0001';
      end if;
      -- Preserve an existing raw text snapshot on unrelated edits, including after renames.
      v_laboratory_name := case when not v_is_create and v_existing.laboratory_id=v_laboratory_id
        then v_existing.laboratory else v_laboratory.name end;
    end if;
  end if;
  if v_is_create then
    insert into public.pos_products (
      id, license_id, category_id, name, name_key, description, barcode, barcode_key, sku, sku_key,
      image_ref, image_url, location, price, cost, stock, committed_stock, min_stock, max_stock,
      track_stock, is_active, product_type, sale_type, bulk_data, conversion_factor, batch_management,
      recipe, modifiers, wholesale_tiers, prescription_type, active_substance, laboratory, laboratory_id,
      requires_prescription, presentation, expiration_mode, shelf_life_value, shelf_life_unit,
      search_tokens, search_ngrams, low_stock_alert_status, active_stock_status,
      created_at, updated_at, server_version, created_by_device_id, updated_by_device_id,
      created_by_staff_user_id, updated_by_staff_user_id, last_idempotency_key, metadata
    ) values (
      v_product_id, v_license_id, v_category_id, v_name, v_name_key,
      nullif(btrim(coalesce(p_product->>'description', '')), ''), v_barcode, v_barcode_key, v_sku, v_sku_key,
      nullif(btrim(coalesce(p_product->>'image_ref', p_product->>'imageRef', p_product->>'image', '')), ''),
      nullif(btrim(coalesce(p_product->>'image_url', p_product->>'imageUrl', '')), ''),
      nullif(btrim(coalesce(p_product->>'location', '')), ''),
      v_price, v_cost,
      case when v_has_initial_batches then 0 else v_stock end,
      case when v_has_initial_batches then 0 else v_committed_stock end,
      nullif(p_product->>'min_stock', '')::numeric,
      nullif(p_product->>'max_stock', '')::numeric,
      coalesce(nullif(p_product->>'track_stock', '')::boolean, nullif(p_product->>'trackStock', '')::boolean, true),
      coalesce(nullif(p_product->>'is_active', '')::boolean, nullif(p_product->>'isActive', '')::boolean, true),
      v_product_type, v_sale_type, p_product->'bulk_data', p_product->'conversion_factor', p_product->'batch_management',
      p_product->'recipe', p_product->'modifiers', p_product->'wholesale_tiers',
      nullif(btrim(coalesce(p_product->>'prescription_type', p_product->>'prescriptionType', '')), ''),
      nullif(btrim(coalesce(p_product->>'active_substance', p_product->>'activeSubstance', '')), ''),
      case when p_product ? 'laboratory_id' then v_laboratory_name else nullif(btrim(coalesce(p_product->>'laboratory', '')), '') end,
      v_laboratory_id,
      coalesce(nullif(p_product->>'requires_prescription', '')::boolean, nullif(p_product->>'requiresPrescription', '')::boolean, null),
      nullif(btrim(coalesce(p_product->>'presentation', '')), ''),
      v_expiration_mode,
      v_shelf_life_value,
      v_shelf_life_unit,
      v_search_tokens, v_search_ngrams,
      nullif(btrim(coalesce(p_product->>'low_stock_alert_status', p_product->>'lowStockAlertStatus', '')), ''),
      case when coalesce(nullif(p_product->>'is_active', '')::boolean, nullif(p_product->>'isActive', '')::boolean, true) and (case when v_has_initial_batches then 0 else v_stock end) > 0 then 1 else 0 end,
      coalesce(nullif(p_product->>'created_at', '')::timestamptz, nullif(p_product->>'createdAt', '')::timestamptz, now()),
      now(), 1, v_device_id, v_device_id, v_staff_user_id, v_staff_user_id, p_idempotency_key,
      coalesce(p_product->'metadata', '{}'::jsonb) || jsonb_build_object('phase', 'fase2_products_catalog', 'images_cloud', false)
    ) returning * into v_saved;
  else
    update public.pos_products
    set category_id = v_category_id,
        name = v_name,
        name_key = v_name_key,
        description = nullif(btrim(coalesce(p_product->>'description', description, '')), ''),
        barcode = v_barcode,
        barcode_key = v_barcode_key,
        sku = v_sku,
        sku_key = v_sku_key,
        image_ref = nullif(btrim(coalesce(p_product->>'image_ref', p_product->>'imageRef', p_product->>'image', image_ref, '')), ''),
        image_url = nullif(btrim(coalesce(p_product->>'image_url', p_product->>'imageUrl', image_url, '')), ''),
        location = nullif(btrim(coalesce(p_product->>'location', location, '')), ''),
        price = v_price,
        cost = v_cost,
        min_stock = coalesce(nullif(p_product->>'min_stock', '')::numeric, nullif(p_product->>'minStock', '')::numeric, min_stock),
        max_stock = coalesce(nullif(p_product->>'max_stock', '')::numeric, nullif(p_product->>'maxStock', '')::numeric, max_stock),
        track_stock = coalesce(nullif(p_product->>'track_stock', '')::boolean, nullif(p_product->>'trackStock', '')::boolean, track_stock),
        is_active = coalesce(nullif(p_product->>'is_active', '')::boolean, nullif(p_product->>'isActive', '')::boolean, is_active),
        product_type = v_product_type,
        sale_type = v_sale_type,
        bulk_data = coalesce(p_product->'bulk_data', bulk_data),
        conversion_factor = coalesce(p_product->'conversion_factor', conversion_factor),
        batch_management = coalesce(p_product->'batch_management', batch_management),
        recipe = coalesce(p_product->'recipe', recipe),
        modifiers = coalesce(p_product->'modifiers', modifiers),
        wholesale_tiers = coalesce(p_product->'wholesale_tiers', wholesale_tiers),
        prescription_type = nullif(btrim(coalesce(p_product->>'prescription_type', p_product->>'prescriptionType', prescription_type, '')), ''),
        active_substance = nullif(btrim(coalesce(p_product->>'active_substance', p_product->>'activeSubstance', active_substance, '')), ''),
        laboratory = case when p_product ? 'laboratory_id' then v_laboratory_name else nullif(btrim(coalesce(p_product->>'laboratory', laboratory, '')), '') end,
        laboratory_id = case when p_product ? 'laboratory_id' then v_laboratory_id else laboratory_id end,
        requires_prescription = coalesce(nullif(p_product->>'requires_prescription', '')::boolean, nullif(p_product->>'requiresPrescription', '')::boolean, requires_prescription),
        presentation = nullif(btrim(coalesce(p_product->>'presentation', presentation, '')), ''),
        expiration_mode = v_expiration_mode,
        shelf_life_value = coalesce(v_shelf_life_value, shelf_life_value),
        shelf_life_unit = nullif(btrim(coalesce(p_product->>'shelf_life_unit', p_product->>'shelfLifeUnit', shelf_life_unit, '')), ''),
        search_tokens = coalesce(v_search_tokens, search_tokens),
        search_ngrams = coalesce(v_search_ngrams, search_ngrams),
        low_stock_alert_status = nullif(btrim(coalesce(p_product->>'low_stock_alert_status', p_product->>'lowStockAlertStatus', low_stock_alert_status, '')), ''),
        active_stock_status = case when coalesce(nullif(p_product->>'is_active', '')::boolean, nullif(p_product->>'isActive', '')::boolean, is_active) and stock > 0 and deleted_at is null then 1 else 0 end,
        updated_at = now(),
        server_version = server_version + 1,
        updated_by_device_id = v_device_id,
        updated_by_staff_user_id = v_staff_user_id,
        last_idempotency_key = p_idempotency_key,
        metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_product->'metadata', '{}'::jsonb) || jsonb_build_object('phase', 'fase2_products_catalog', 'stock_not_mutated_by_catalog_edit', true)
    where license_id = v_license_id and id = v_product_id
    returning * into v_saved;
  end if;

  for v_batch_item in select value from jsonb_array_elements(coalesce(p_initial_batches, '[]'::jsonb)) loop
    v_batch_id := nullif(btrim(coalesce(v_batch_item->>'id', '')), '');
    if v_batch_id is null then
      v_batch_id := 'batch-' || gen_random_uuid()::text;
    end if;

    if exists (select 1 from public.pos_product_batches b where b.license_id = v_license_id and b.id = v_batch_id) then
      v_response := jsonb_build_object('success', false, 'code', 'DUPLICATE_BATCH_ID', 'message', 'El lote inicial ya existe y no se sobreescribira desde catalogo.', 'field', 'batch.id', 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;

    if nullif(btrim(coalesce(v_batch_item->>'product_id', v_batch_item->>'productId', v_product_id)), '') <> v_product_id then
      v_response := jsonb_build_object('success', false, 'code', 'BATCH_PRODUCT_MISMATCH', 'message', 'Un lote inicial no pertenece al producto.', 'field', 'productId', 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;

    v_batch_stock := greatest(coalesce(nullif(v_batch_item->>'stock', '')::numeric, 0), 0);
    v_batch_created_at := coalesce(nullif(v_batch_item->>'created_at', '')::timestamptz, nullif(v_batch_item->>'createdAt', '')::timestamptz, now());
    v_batch_expiry_date := coalesce(nullif(v_batch_item->>'expiry_date', '')::timestamptz, nullif(v_batch_item->>'expiryDate', '')::timestamptz, null);
    v_batch_alert_target_date := coalesce(nullif(v_batch_item->>'alert_target_date', '')::timestamptz, nullif(v_batch_item->>'alertTargetDate', '')::timestamptz, v_batch_expiry_date);
    v_batch_alert_type := nullif(btrim(coalesce(v_batch_item->>'alert_type', v_batch_item->>'alertType', '')), '');

    if v_expiration_mode = 'STRICT' and v_batch_stock > 0 and v_batch_expiry_date is null then
      v_response := jsonb_build_object('success', false, 'code', 'STRICT_EXPIRY_REQUIRED', 'message', 'El modo estricto requiere caducidad para lotes con stock.', 'field', 'expiryDate', 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;

    if v_expiration_mode = 'SHELF_LIFE' and v_batch_stock > 0 then
      if v_batch_expiry_date is null and v_batch_alert_target_date is null then
        v_batch_expiry_date := private.calculate_pos_shelf_life_target(v_batch_created_at, v_saved.shelf_life_value, v_saved.shelf_life_unit);
        if v_batch_expiry_date is null then
          v_response := jsonb_build_object('success', false, 'code', 'SHELF_LIFE_VALUE_REQUIRED', 'message', 'Indica una vida util valida para crear inventario con caducidad estimada.', 'field', 'shelfLifeValue', 'idempotency_key', p_idempotency_key);
          perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
          return v_response;
        end if;
        v_batch_alert_target_date := v_batch_expiry_date;
        v_batch_alert_type := 'VIDA_UTIL_ESTIMADA';
      else
        v_batch_expiry_date := coalesce(v_batch_expiry_date, v_batch_alert_target_date);
        v_batch_alert_target_date := coalesce(v_batch_alert_target_date, v_batch_expiry_date);
      end if;
    end if;

    v_batch_cost := greatest(coalesce(nullif(v_batch_item->>'cost', '')::numeric, v_cost, 0), 0);
    v_batch_price := greatest(coalesce(nullif(v_batch_item->>'price', '')::numeric, v_price, 0), 0);
    v_batch_sku := nullif(btrim(coalesce(v_batch_item->>'sku', '')), '');
    v_batch_sku_key := private.normalize_pos_sku_key(coalesce(v_batch_item->>'sku_key', v_batch_item->>'skuKey', v_batch_sku));
    v_batch_status := lower(coalesce(nullif(v_batch_item->>'status', ''), 'active'));
    if v_batch_status not in ('active','inactive','archived') then v_batch_status := 'active'; end if;

    insert into public.pos_product_batches (
      id, license_id, product_id, sku, sku_key, stock, committed_stock, cost, price, track_stock,
      is_active, status, active_stock_status, expiry_date, alert_target_date, alert_type,
      manufacturer_batch_id, supplier, attributes, location, notes, update_global_price,
      created_at, updated_at, server_version, created_by_device_id, updated_by_device_id,
      created_by_staff_user_id, updated_by_staff_user_id, last_idempotency_key, metadata
    ) values (
      v_batch_id, v_license_id, v_product_id, v_batch_sku, v_batch_sku_key, v_batch_stock,
      greatest(coalesce(nullif(v_batch_item->>'committed_stock', '')::numeric, nullif(v_batch_item->>'committedStock', '')::numeric, 0), 0),
      v_batch_cost, v_batch_price,
      coalesce(nullif(v_batch_item->>'track_stock', '')::boolean, nullif(v_batch_item->>'trackStock', '')::boolean, true),
      coalesce(nullif(v_batch_item->>'is_active', '')::boolean, nullif(v_batch_item->>'isActive', '')::boolean, true),
      v_batch_status,
      case when coalesce(nullif(v_batch_item->>'is_active', '')::boolean, nullif(v_batch_item->>'isActive', '')::boolean, true) and v_batch_status = 'active' and v_batch_stock > 0 then 1 else 0 end,
      v_batch_expiry_date,
      v_batch_alert_target_date,
      v_batch_alert_type,
      nullif(btrim(coalesce(v_batch_item->>'manufacturer_batch_id', v_batch_item->>'manufacturerBatchId', '')), ''),
      nullif(btrim(coalesce(v_batch_item->>'supplier', '')), ''),
      v_batch_item->'attributes',
      nullif(btrim(coalesce(v_batch_item->>'location', p_product->>'location', '')), ''),
      nullif(btrim(coalesce(v_batch_item->>'notes', 'Stock inicial')), ''),
      coalesce(nullif(v_batch_item->>'update_global_price', '')::boolean, nullif(v_batch_item->>'updateGlobalPrice', '')::boolean, false),
      v_batch_created_at,
      now(), 1, v_device_id, v_device_id, v_staff_user_id, v_staff_user_id, p_idempotency_key,
      coalesce(v_batch_item->'metadata', '{}'::jsonb) || jsonb_build_object('phase', 'fase2_products_catalog', 'source', 'initial_batch')
    ) returning * into v_saved_batch;

    v_event := private.record_pos_sync_event(v_license_id, 'product_batch', v_saved_batch.id, 'create', v_device_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'pos_upsert_product.initial_batches', 'product_id', v_product_id), v_saved_batch.server_version);
    v_events := v_events || jsonb_build_array(to_jsonb(v_event));
    v_batches := v_batches || jsonb_build_array(private.pos_product_batch_to_jsonb(v_saved_batch));
  end loop;

  if v_has_initial_batches then
    v_saved := private.recalculate_pos_product_projection(v_license_id, v_product_id);
  end if;

  v_event := private.record_pos_sync_event(v_license_id, 'product', v_saved.id, case when v_is_create then 'create' else 'update' end, v_device_id, v_staff_user_id, p_idempotency_key, jsonb_build_object('source', 'pos_upsert_product', 'initial_batches_count', jsonb_array_length(coalesce(p_initial_batches, '[]'::jsonb))), v_saved.server_version);
  v_response := jsonb_build_object('success', true, 'product', private.pos_product_to_jsonb(v_saved), 'batches', v_batches, 'events', v_events || jsonb_build_array(to_jsonb(v_event)), 'server_version', v_saved.server_version, 'change_seq', v_event.change_seq, 'idempotency_key', p_idempotency_key);
  perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
  return v_response;
exception
  when unique_violation then
    v_response := jsonb_build_object('success', false, 'code', 'DUPLICATE_PRODUCT_KEY', 'message', 'Codigo de barras o SKU duplicado.', 'idempotency_key', p_idempotency_key);
    if v_license_id is not null and p_idempotency_key is not null then perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response); end if;
    return v_response;
end;
$function$;

create or replace function public.pos_pull_product_catalog_snapshot_v4(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_limit integer default 500,
  p_snapshot_reference_change_seq bigint default null,
  p_page_cursor jsonb default null
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_rate jsonb;
  v_limit integer := coalesce(p_limit, 500);
  v_reference bigint;
  v_safe bigint;
  v_deferred boolean;
  v_scope_hash text;
  v_position_rank integer := 0;
  v_position_id text;
  v_categories jsonb := '[]'::jsonb;
  v_active_ingredients jsonb := '[]'::jsonb;
  v_laboratories jsonb := '[]'::jsonb;
  v_products jsonb := '[]'::jsonb;
  v_batches jsonb := '[]'::jsonb;
  v_has_more boolean := false;
  v_cursor jsonb;
begin
  if v_limit < 1 or v_limit > 500 then raise exception 'POS_SNAPSHOT_LIMIT_INVALID' using errcode = '22023'; end if;
  v_rate := public.enforce_pos_rpc_rate_limit_v2(
    p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_pull_product_catalog_snapshot_v4', 'SYNC_PULL', 30, 600, 300,
    'RPC_RATE_LIMITED', '{}'::jsonb
  );
  if coalesce((v_rate->>'allowed')::boolean, false) is false then
    return public.build_pos_rpc_rate_limited_response(v_rate)::jsonb
      || jsonb_build_object('snapshot_contract_version', 1, 'snapshot_complete', false,
                            'has_more', false, 'sync_deferred', false);
  end if;
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_pos_products_read_permission(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_scope_hash := private.pos_snapshot_scope_hash_v1(v_context, 'catalog-pharmacy-laboratory:keyset-reference:v1');
  select r.snapshot_reference_change_seq, r.safe_change_seq, r.sync_deferred
    into v_reference, v_safe, v_deferred
    from private.pos_snapshot_reference_v1(v_license_id, p_snapshot_reference_change_seq) r;
  select c.position_rank, c.position_id into v_position_rank, v_position_id
    from private.pos_snapshot_decode_cursor_v1(p_page_cursor, v_license_id, v_reference, v_scope_hash, 1, 5) c;

  with candidates as (
    select 1 as rank, c.id as id, private.pos_category_to_jsonb(c) as payload
      from public.pos_categories c
     where c.license_id = v_license_id
       and (v_position_rank < 1 or (v_position_rank = 1 and c.id > v_position_id))
       and private.pos_snapshot_member_at_reference_v1(v_license_id, 'category', c.id, v_reference)
    union all
    select 2, ai.id, private.pos_active_ingredient_to_jsonb(ai)
      from public.pos_active_ingredients ai
     where ai.license_id = v_license_id
       and (v_position_rank < 2 or (v_position_rank = 2 and ai.id > v_position_id))
       and private.pos_snapshot_member_at_reference_v1(v_license_id, 'active_ingredient', ai.id, v_reference)
    union all
    select 3, l.id, private.pos_laboratory_to_jsonb(l)
      from public.pos_laboratories l
     where l.license_id = v_license_id
       and (v_position_rank < 3 or (v_position_rank = 3 and l.id > v_position_id))
       and (
         not exists (select 1 from public.pos_sync_events e where e.license_id=v_license_id
           and e.entity_type='laboratory' and e.entity_id=l.id)
         or exists (select 1 from public.pos_sync_events e where e.license_id=v_license_id
           and e.entity_type='laboratory' and e.entity_id=l.id and e.change_seq<=v_reference)
       )
    union all
    select 4, p.id, private.pos_product_to_jsonb(p)
      from public.pos_products p
     where p.license_id = v_license_id
       and (v_position_rank < 4 or (v_position_rank = 4 and p.id > v_position_id))
       and private.pos_snapshot_member_at_reference_v1(v_license_id, 'product', p.id, v_reference)
    union all
    select 5, b.id, private.pos_product_batch_to_jsonb(b)
      from public.pos_product_batches b
     where b.license_id = v_license_id
       and (v_position_rank < 5 or (v_position_rank = 5 and b.id > v_position_id))
       and private.pos_snapshot_member_at_reference_v1(v_license_id, 'product_batch', b.id, v_reference)
  ), lookahead as materialized (
    select * from candidates order by rank, id limit v_limit + 1
  ), delivered as materialized (
    select * from lookahead order by rank, id limit v_limit
  ), last_delivered as (
    select rank, id from delivered order by rank desc, id desc limit 1
  )
  select
    coalesce((select jsonb_agg(d.payload order by d.id) from delivered d where d.rank = 1), '[]'::jsonb),
    coalesce((select jsonb_agg(d.payload order by d.id) from delivered d where d.rank = 2), '[]'::jsonb),
    coalesce((select jsonb_agg(d.payload order by d.id) from delivered d where d.rank = 3), '[]'::jsonb),
    coalesce((select jsonb_agg(d.payload order by d.id) from delivered d where d.rank = 4), '[]'::jsonb),
    coalesce((select jsonb_agg(d.payload order by d.id) from delivered d where d.rank = 5), '[]'::jsonb),
    (select count(*) > v_limit from lookahead),
    (select private.pos_snapshot_build_cursor_v1(v_license_id, v_reference, v_scope_hash, l.rank, l.id) from last_delivered l)
  into v_categories, v_active_ingredients, v_laboratories, v_products, v_batches, v_has_more, v_cursor;

  return jsonb_build_object(
    'success', true,
    'snapshot_contract', 'keyset_reference_v1',
    'snapshot_contract_version', 1,
    'snapshot_reference_change_seq', v_reference,
    'safe_change_seq', v_safe,
    'sync_deferred', v_deferred,
    'categories', v_categories,
    'active_ingredients', v_active_ingredients,
    'laboratories', v_laboratories,
    'products', v_products,
    'batches', v_batches,
    'limit', v_limit,
    'has_more', v_has_more,
    'snapshot_complete', not v_has_more,
    'next_page_cursor', case when v_has_more then v_cursor else null end
  );
end;
$function$;

create or replace function public.pos_pull_product_catalog_changes_v2(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_since_change_seq bigint default 0,
  p_limit integer default 500
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_rate jsonb;
  v_limit integer;
  v_since bigint := greatest(coalesce(p_since_change_seq, 0), 0);
  v_safe bigint;
  v_sync_deferred boolean;
  v_events jsonb;
  v_categories jsonb;
  v_active_ingredients jsonb;
  v_laboratories jsonb;
  v_products jsonb;
  v_batches jsonb;
  v_deleted_categories jsonb;
  v_deleted_active_ingredients jsonb;
  v_deleted_laboratories jsonb;
  v_deleted_products jsonb;
  v_deleted_batches jsonb;
  v_latest_returned bigint;
  v_server_latest bigint;
begin
  v_rate := public.enforce_pos_rpc_rate_limit_v2(
    p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_pull_product_catalog_changes_v2', 'SYNC_PULL', 60, 600, 300,
    'RPC_RATE_LIMITED', '{}'::jsonb
  );
  if coalesce((v_rate->>'allowed')::boolean, false) is false then
    return public.build_pos_rpc_rate_limited_response(v_rate)::jsonb
      || jsonb_build_object('active_ingredients', '[]'::jsonb, 'laboratories', '[]'::jsonb);
  end if;
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_pos_products_read_permission(v_context);
  v_license_id := (v_context->>'license_id')::uuid;
  v_limit := least(greatest(coalesce(p_limit, 500), 1), 1000);
  select f.safe_change_seq, f.sync_deferred into v_safe, v_sync_deferred
    from private.pos_sync_safe_frontier_v1(v_license_id) f;
  if v_safe is null then raise exception 'POS_SYNC_SAFE_FRONTIER_UNAVAILABLE' using errcode = '55000'; end if;
  if v_since > v_safe then
    return private.pos_sync_empty_safe_pull_v1('product', v_since, v_safe, v_sync_deferred)
      || jsonb_build_object('active_ingredients', '[]'::jsonb, 'laboratories', '[]'::jsonb,
        'deleted_ids', jsonb_build_object('categories', '[]'::jsonb, 'active_ingredients', '[]'::jsonb, 'laboratories', '[]'::jsonb,
          'products', '[]'::jsonb, 'batches', '[]'::jsonb));
  end if;

  with pulled as (
    select e.* from public.pos_sync_events e
     where e.license_id = v_license_id
       and e.entity_type in ('category','active_ingredient','laboratory','product','product_batch')
       and e.change_seq > v_since
       and e.change_seq <= v_safe
     order by e.change_seq asc limit v_limit
  ), category_ids as (select distinct entity_id from pulled where entity_type = 'category'),
  active_ingredient_ids as (select distinct entity_id from pulled where entity_type = 'active_ingredient'),
  laboratory_ids as (select distinct entity_id from pulled where entity_type = 'laboratory'),
  product_ids as (select distinct entity_id from pulled where entity_type = 'product'),
  batch_ids as (select distinct entity_id from pulled where entity_type = 'product_batch')
  select
    coalesce((select jsonb_agg(to_jsonb(pulled) order by pulled.change_seq asc) from pulled), '[]'::jsonb),
    coalesce((select max(pulled.change_seq) from pulled), v_since),
    coalesce((select jsonb_agg(private.pos_category_to_jsonb(c) order by c.updated_at, c.id)
      from public.pos_categories c join category_ids on category_ids.entity_id = c.id
      where c.license_id = v_license_id), '[]'::jsonb),
    coalesce((select jsonb_agg(private.pos_active_ingredient_to_jsonb(ai) order by ai.updated_at, ai.id)
      from public.pos_active_ingredients ai join active_ingredient_ids on active_ingredient_ids.entity_id = ai.id
      where ai.license_id = v_license_id), '[]'::jsonb),
    coalesce((select jsonb_agg(private.pos_laboratory_to_jsonb(l) order by l.updated_at, l.id)
      from public.pos_laboratories l join laboratory_ids on laboratory_ids.entity_id = l.id
      where l.license_id = v_license_id), '[]'::jsonb),
    coalesce((select jsonb_agg(private.pos_product_to_jsonb(p) order by p.updated_at, p.id)
      from public.pos_products p join product_ids on product_ids.entity_id = p.id
      where p.license_id = v_license_id), '[]'::jsonb),
    coalesce((select jsonb_agg(private.pos_product_batch_to_jsonb(b) order by b.updated_at, b.id)
      from public.pos_product_batches b join batch_ids on batch_ids.entity_id = b.id
      where b.license_id = v_license_id), '[]'::jsonb),
    coalesce((select jsonb_agg(c.id) from public.pos_categories c join category_ids on category_ids.entity_id = c.id where c.license_id = v_license_id and c.deleted_at is not null), '[]'::jsonb),
    coalesce((select jsonb_agg(ai.id) from public.pos_active_ingredients ai join active_ingredient_ids on active_ingredient_ids.entity_id = ai.id where ai.license_id = v_license_id and ai.deleted_at is not null), '[]'::jsonb),
    coalesce((select jsonb_agg(l.id) from public.pos_laboratories l join laboratory_ids on laboratory_ids.entity_id = l.id where l.license_id = v_license_id and l.deleted_at is not null), '[]'::jsonb),
    coalesce((select jsonb_agg(p.id) from public.pos_products p join product_ids on product_ids.entity_id = p.id where p.license_id = v_license_id and p.deleted_at is not null), '[]'::jsonb),
    coalesce((select jsonb_agg(b.id) from public.pos_product_batches b join batch_ids on batch_ids.entity_id = b.id where b.license_id = v_license_id and b.deleted_at is not null), '[]'::jsonb)
  into v_events, v_latest_returned, v_categories, v_active_ingredients, v_laboratories, v_products, v_batches,
       v_deleted_categories, v_deleted_active_ingredients, v_deleted_laboratories, v_deleted_products, v_deleted_batches;

  select coalesce(max(e.change_seq), v_since) into v_server_latest
    from public.pos_sync_events e
   where e.license_id = v_license_id
     and e.entity_type in ('category','active_ingredient','laboratory','product','product_batch')
     and e.change_seq <= v_safe;
  return jsonb_build_object(
    'success', true,
    'events', v_events,
    'categories', v_categories,
    'active_ingredients', v_active_ingredients,
    'laboratories', v_laboratories,
    'products', v_products,
    'batches', v_batches,
    'deleted_ids', jsonb_build_object('categories', v_deleted_categories,
      'active_ingredients', v_deleted_active_ingredients, 'laboratories', v_deleted_laboratories, 'products', v_deleted_products, 'batches', v_deleted_batches),
    'latest_change_seq', v_latest_returned,
    'server_latest_change_seq', v_server_latest,
    'has_more', v_server_latest > v_latest_returned,
    'safe_change_seq', v_safe,
    'sync_deferred', coalesce(v_sync_deferred, false)
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.pos_snapshot_sync_contract_v1(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_requested_contract integer DEFAULT 1)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_rate jsonb;
  v_snapshots_installed boolean;
  v_active_ingredient_installed boolean;
  v_capabilities jsonb := jsonb_build_array(
    'historical_credit_preservation_v1',
    'customer_projection_safe_apply_v1',
    'snapshot_keyset_reference_v1'
  );
  v_endpoints jsonb := jsonb_build_array(
    'pos_pull_product_catalog_snapshot_v2',
    'pos_pull_customers_snapshot_v3',
    'pos_pull_customer_credit_snapshot_v3',
    'pos_pull_sales_snapshot_v2',
    'pos_pull_cash_snapshot_v2'
  );
begin
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token
  );
  v_license_id := (v_context->>'license_id')::uuid;
  v_rate := private.pos_fin01_rate_limit_v2(
    p_license_key, p_device_fingerprint, p_staff_session_token,
    'pos_snapshot_sync_contract_v1', 'SYNC_PULL', 60, 600, 300,
    'RPC_RATE_LIMITED', '{}'::jsonb
  );
  if coalesce((v_rate->>'allowed')::boolean, false) is false then
    raise exception 'RPC_RATE_LIMITED' using errcode = 'P0001';
  end if;
  if p_requested_contract is distinct from 1 then
    return jsonb_build_object('contract_version', 1, 'contract_kind', 'SNAPSHOT_READ_ONLY',
      'server_status', 'UPDATE_REQUIRED', 'tenant_id', v_license_id, 'required_contract', 1);
  end if;
  v_snapshots_installed :=
    to_regprocedure('public.pos_pull_product_catalog_snapshot_v2(text,text,text,text,integer,bigint,jsonb)') is not null
    and to_regprocedure('public.pos_pull_customers_snapshot_v3(text,text,text,text,integer,bigint,jsonb,jsonb)') is not null
    and to_regprocedure('public.pos_pull_customer_credit_snapshot_v3(text,text,text,text,integer,bigint,jsonb,text,jsonb)') is not null
    and to_regprocedure('public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)') is not null
    and to_regprocedure('public.pos_pull_cash_snapshot_v2(text,text,text,text,text,integer,bigint,jsonb)') is not null;
  if not v_snapshots_installed then
    return jsonb_build_object('contract_version', 1, 'contract_kind', 'SNAPSHOT_READ_ONLY',
      'server_status', 'UPDATE_REQUIRED', 'tenant_id', v_license_id,
      'reason', 'SNAPSHOT_ENDPOINT_SET_INCOMPLETE');
  end if;
  v_active_ingredient_installed :=
    to_regclass('public.pos_active_ingredients') is not null
    and to_regprocedure('public.pos_upsert_active_ingredient_v1(text,text,text,text,jsonb,integer,text)') is not null
    and to_regprocedure('public.pos_pull_product_catalog_snapshot_v3(text,text,text,text,integer,bigint,jsonb)') is not null;
  if v_active_ingredient_installed then
    v_capabilities := v_capabilities || jsonb_build_array('pharmacy_active_ingredient_catalog_v1');
    v_endpoints := v_endpoints || jsonb_build_array('pos_pull_product_catalog_snapshot_v3');
  end if;
  if to_regclass('public.pos_laboratories') is not null
    and to_regprocedure('public.pos_upsert_laboratory_v1(text,text,text,text,jsonb,integer,text)') is not null
    and to_regprocedure('public.pos_pull_product_catalog_snapshot_v4(text,text,text,text,integer,bigint,jsonb)') is not null
    and to_regprocedure('public.pos_pull_product_catalog_changes_v2(text,text,text,text,bigint,integer)') is not null then
    v_capabilities := v_capabilities || jsonb_build_array('pharmacy_laboratory_catalog_v1');
    v_endpoints := v_endpoints || jsonb_build_array('pos_pull_product_catalog_snapshot_v4','pos_pull_product_catalog_changes_v2');
  end if;
  return jsonb_build_object(
    'contract_version', 1,
    'contract_kind', 'SNAPSHOT_READ_ONLY',
    'server_status', 'SUPPORTED',
    'tenant_id', v_license_id,
    'capabilities', v_capabilities,
    'endpoint_families', jsonb_build_array('customer_directory', 'customer_credit', 'product_catalog', 'sales', 'cash_register'),
    'endpoints', v_endpoints
  );
end;
$function$;


alter function private.pos_laboratory_to_jsonb(public.pos_laboratories) owner to postgres;
revoke all on function private.pos_laboratory_to_jsonb(public.pos_laboratories) from public, anon, authenticated, service_role;
alter function public.pos_upsert_laboratory_v1(text,text,text,text,jsonb,integer,text) owner to postgres;
revoke all on function public.pos_upsert_laboratory_v1(text,text,text,text,jsonb,integer,text) from public;
grant execute on function public.pos_upsert_laboratory_v1(text,text,text,text,jsonb,integer,text) to anon, authenticated, service_role;
alter function public.pos_pull_product_catalog_snapshot_v4(text,text,text,text,integer,bigint,jsonb) owner to postgres;
revoke all on function public.pos_pull_product_catalog_snapshot_v4(text,text,text,text,integer,bigint,jsonb) from public;
grant execute on function public.pos_pull_product_catalog_snapshot_v4(text,text,text,text,integer,bigint,jsonb) to anon, authenticated, service_role;
alter function public.pos_pull_product_catalog_changes_v2(text,text,text,text,bigint,integer) owner to postgres;
revoke all on function public.pos_pull_product_catalog_changes_v2(text,text,text,text,bigint,integer) from public;
grant execute on function public.pos_pull_product_catalog_changes_v2(text,text,text,text,bigint,integer) to anon, authenticated, service_role;

-- Preserve historical snapshots only for operations written after F02.  No
-- existing sale or inventory row is backfilled from today's product catalog.
alter table public.pos_sale_items
  add column laboratory_id_snapshot text,
  add column laboratory_name_snapshot text,
  add column laboratory_snapshot_source text;
alter table public.pos_inventory_movements
  add column laboratory_id_snapshot text,
  add column laboratory_name_snapshot text,
  add column laboratory_snapshot_source text;

create function private.capture_pos_laboratory_snapshot_v1()
returns trigger language plpgsql security definer set search_path = ''
as $function$
declare
  v_row jsonb := to_jsonb(new);
  v_license_id uuid;
  v_product_id text;
  v_sale_item_id text;
  v_lab_id text;
  v_lab_name text;
  v_legacy_name text;
  v_item record;
  v_lab record;
begin
  v_license_id := nullif(v_row->>'license_id', '')::uuid;
  v_product_id := nullif(v_row->>'product_id', '');
  v_sale_item_id := nullif(v_row->>'sale_item_id', '');

  if tg_table_name = 'pos_inventory_movements' and v_sale_item_id is not null then
    select i.laboratory_id_snapshot, i.laboratory_name_snapshot,
           i.laboratory_snapshot_source
      into v_item
    from public.pos_sale_items i
    where i.license_id = v_license_id and i.id = v_sale_item_id;
    if found and v_item.laboratory_snapshot_source is not null then
      new.laboratory_id_snapshot := v_item.laboratory_id_snapshot;
      new.laboratory_name_snapshot := v_item.laboratory_name_snapshot;
      new.laboratory_snapshot_source := v_item.laboratory_snapshot_source;
      return new;
    end if;
  end if;

  select p.laboratory_id, p.laboratory
    into v_lab_id, v_legacy_name
  from public.pos_products p
  where p.license_id = v_license_id and p.id = v_product_id;
  if v_lab_id is not null then
    select l.name into v_lab_name
    from public.pos_laboratories l
    where l.license_id = v_license_id and l.id = v_lab_id;
  end if;
  new.laboratory_id_snapshot := v_lab_id;
  new.laboratory_name_snapshot := coalesce(v_lab_name, case when v_lab_id is null then nullif(btrim(v_legacy_name),'') end);
  new.laboratory_snapshot_source := case
    when v_lab_name is not null then 'canonical_catalog'
    when v_lab_id is not null then 'catalog_identity_name_unresolved'
    when nullif(btrim(v_legacy_name),'') is not null then 'legacy_text'
    else 'unknown'
  end;
  return new;
end;
$function$;
revoke all on function private.capture_pos_laboratory_snapshot_v1()
  from public, anon, authenticated, service_role;
create trigger pos_sale_items_laboratory_snapshot_v1
  before insert on public.pos_sale_items
  for each row execute function private.capture_pos_laboratory_snapshot_v1();
create trigger pos_inventory_movements_laboratory_snapshot_v1
  before insert on public.pos_inventory_movements
  for each row execute function private.capture_pos_laboratory_snapshot_v1();

-- Exact, bounded allowlist for the consumer-facing pharmacy projection.
alter table public.ecommerce_published_products
  add column pharmacy_details jsonb;
create function private.ecommerce_sanitize_pharmacy_details_v1(p_details jsonb)
returns jsonb language sql immutable set search_path = ''
as $function$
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
$function$;
revoke all on function private.ecommerce_sanitize_pharmacy_details_v1(jsonb)
  from public, anon, authenticated, service_role;

do $ecommerce_public_projection$
declare
  v_definition text;
  v_anchor text;
  v_replacement text;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure
  );
  v_anchor := '''options'', p_product.options';
  if pg_catalog.length(v_definition) - pg_catalog.length(pg_catalog.replace(v_definition,v_anchor,''))
      <> pg_catalog.length(v_anchor) then
    raise exception 'PHARMACY_F02_ECOMMERCE_PUBLIC_JSON_ANCHOR_INVALID';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    '''pharmacy'', p_product.pharmacy_details, ' || v_anchor);
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.ecommerce_admin_upsert_published_product_v3(text,text,text,text,jsonb)'::regprocedure
  );
  v_anchor := '  v_product_id := (v_result#>>''{product,id}'')::uuid;';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_ECOMMERCE_ADMIN_UPSERT_ANCHOR_MISSING';
  end if;
  v_replacement := v_anchor || E'\n' ||
    '  if p_payload ? ''pharmacyDetails'' then' || E'\n' ||
    '    update public.ecommerce_published_products pp' || E'\n' ||
    '    set pharmacy_details = case when exists (' || E'\n' ||
    '      select 1 from public.business_profiles bp where bp.license_id = pp.license_id' || E'\n' ||
    '        and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '    ) then private.ecommerce_sanitize_pharmacy_details_v1(p_payload->''pharmacyDetails'') else null end' || E'\n' ||
    '    where pp.id = v_product_id and pp.license_id = v_license_id;' || E'\n' ||
    '  end if;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure
  );
  v_anchor := '    perform private.ecommerce_reconcile_published_product_capability(v_product_id);';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_ECOMMERCE_CATALOG_SYNC_ANCHOR_MISSING';
  end if;
  v_replacement := v_anchor || E'\n' ||
    '    if v_projection ? ''pharmacyDetails'' then' || E'\n' ||
    '      update public.ecommerce_published_products pp' || E'\n' ||
    '      set pharmacy_details = case when exists (' || E'\n' ||
    '        select 1 from public.business_profiles bp where bp.license_id = pp.license_id' || E'\n' ||
    '          and ''farmacia''::public.business_category = any(bp.business_type)' || E'\n' ||
    '      ) then private.ecommerce_sanitize_pharmacy_details_v1(v_projection->''pharmacyDetails'') else null end' || E'\n' ||
    '      where pp.id = v_product_id;' || E'\n' ||
    '    end if;';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  execute v_definition;
end;
$ecommerce_public_projection$;

-- Reuse the installed, permission-checked report implementations, adding only
-- the laboratory predicate before pagination and historical snapshot fields.
do $report_v2$
declare
  v_definition text;
  v_header text;
  v_anchor text;
  v_replacement text;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'public.pos_get_sales_final_history_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer)'::regprocedure
  );
  v_definition := pg_catalog.replace(v_definition,
    'public.pos_get_sales_final_history_unlimited(', 'public.pos_get_sales_final_history_unlimited_v2(');
  v_definition := pg_catalog.replace(v_definition,
    'p_offset integer DEFAULT 0)',
    'p_offset integer DEFAULT 0, p_laboratory_id text DEFAULT NULL::text)');
  v_anchor := E'      and (\n        p_product_id is null';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SALES_FILTER_ANCHOR_MISSING';
  end if;
  v_replacement := E'      and (p_laboratory_id is null or exists (\n' ||
    '        select 1 from public.pos_sale_items i' || E'\n' ||
    '        where i.license_id = s.license_id and i.sale_id = s.id' || E'\n' ||
    '          and ((p_laboratory_id = ''__unknown__'' and i.laboratory_id_snapshot is null)' || E'\n' ||
    '            or (p_laboratory_id <> ''__unknown__'' and i.laboratory_id_snapshot = p_laboratory_id))' || E'\n' ||
    '      ))' || E'\n' || v_anchor;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  v_anchor := '''discount_amount'', i.discount_amount';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SALES_ITEM_SNAPSHOT_ANCHOR_MISSING';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    v_anchor || E',\n              ''laboratory_id_snapshot'', i.laboratory_id_snapshot,' || E'\n' ||
    '              ''laboratory_name_snapshot'', i.laboratory_name_snapshot,' || E'\n' ||
    '              ''laboratory_snapshot_source'', i.laboratory_snapshot_source');
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.pos_get_sales_final_history(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer)'::regprocedure
  );
  v_definition := pg_catalog.replace(v_definition,
    'public.pos_get_sales_final_history(', 'public.pos_get_sales_final_history_v2(');
  v_definition := pg_catalog.replace(v_definition,
    'p_offset integer DEFAULT 0)',
    'p_offset integer DEFAULT 0, p_laboratory_id text DEFAULT NULL::text)');
  v_anchor := '    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SALES_HISTORY_WRAPPER_ANCHOR_MISSING';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_anchor || ', $19');
  v_definition := pg_catalog.replace(v_definition,
    'public.pos_get_sales_final_history_unlimited(',
    'public.pos_get_sales_final_history_unlimited_v2(');
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.pos_get_pharmacy_sanitary_register_v1(text,text,text,text,timestamptz,timestamptz,text,text,text,text,integer,timestamptz,text)'::regprocedure
  );
  v_definition := pg_catalog.replace(v_definition,
    'public.pos_get_pharmacy_sanitary_register_v1(', 'public.pos_get_pharmacy_sanitary_register_v2(');
  v_definition := pg_catalog.replace(v_definition,
    'p_before_id text DEFAULT NULL::text)',
    'p_before_id text DEFAULT NULL::text, p_laboratory_id text DEFAULT NULL::text)');
  v_anchor := '''productName'', p.name,';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SANITARY_INVENTORY_SNAPSHOT_ANCHOR_MISSING';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    v_anchor || E'\n        ''laboratoryId'', m.laboratory_id_snapshot,' || E'\n' ||
    '        ''laboratoryName'', m.laboratory_name_snapshot,' || E'\n' ||
    '        ''laboratorySnapshotSource'', m.laboratory_snapshot_source,');
  v_anchor := '''productName'', si.product_name,';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SANITARY_DISPENSATION_SNAPSHOT_ANCHOR_MISSING';
  end if;
  v_definition := pg_catalog.replace(v_definition, v_anchor,
    v_anchor || E'\n        ''laboratoryId'', si.laboratory_id_snapshot,' || E'\n' ||
    '        ''laboratoryName'', si.laboratory_name_snapshot,' || E'\n' ||
    '        ''laboratorySnapshotSource'', si.laboratory_snapshot_source,');
  v_anchor := '      and (p_trace_status is null or row_data->>''traceStatus'' = p_trace_status)';
  if pg_catalog.strpos(v_definition, v_anchor) = 0 then
    raise exception 'PHARMACY_F02_SANITARY_FILTER_ANCHOR_MISSING';
  end if;
  v_replacement := v_anchor || E'\n' ||
    '      and (p_laboratory_id is null' || E'\n' ||
    '        or (p_laboratory_id = ''__unknown__'' and row_data->>''laboratoryId'' is null)' || E'\n' ||
    '        or (p_laboratory_id <> ''__unknown__'' and row_data->>''laboratoryId'' = p_laboratory_id))';
  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  v_definition := pg_catalog.replace(v_definition, '''contractVersion'', 2', '''contractVersion'', 3');
  execute v_definition;
end;
$report_v2$;

alter function public.pos_get_sales_final_history_unlimited_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) owner to postgres;
revoke all on function public.pos_get_sales_final_history_unlimited_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) from public;
grant execute on function public.pos_get_sales_final_history_unlimited_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) to anon, authenticated, service_role;
alter function public.pos_get_sales_final_history_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) owner to postgres;
revoke all on function public.pos_get_sales_final_history_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) from public;
grant execute on function public.pos_get_sales_final_history_v2(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text,text,text,text,integer,integer,text) to anon, authenticated, service_role;
alter function public.pos_get_pharmacy_sanitary_register_v2(text,text,text,text,timestamptz,timestamptz,text,text,text,text,integer,timestamptz,text,text) owner to postgres;
revoke all on function public.pos_get_pharmacy_sanitary_register_v2(text,text,text,text,timestamptz,timestamptz,text,text,text,text,integer,timestamptz,text,text) from public;
grant execute on function public.pos_get_pharmacy_sanitary_register_v2(text,text,text,text,timestamptz,timestamptz,text,text,text,text,integer,timestamptz,text,text) to anon, authenticated, service_role;

-- Read only receipt inspection for the rare remap race in a product outbox.
-- The function never returns request/response payloads or crosses a tenant.
create function public.pos_inspect_product_idempotency_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_product_id text default null,
  p_idempotency_key text default null
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_receipt public.pos_idempotency_keys;
  v_product public.pos_products;
begin
  v_context := private.validate_product_inventory_actor(
    p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token
  );
  perform private.assert_cloud_products_sync_enabled(v_context);
  perform private.assert_product_actor_authority(v_context);
  perform private.assert_pos_permission(v_context, 'products');
  v_license_id := (v_context->>'license_id')::uuid;
  if nullif(p_product_id,'') is null or nullif(p_idempotency_key,'') is null
     or pg_catalog.length(p_product_id) > 160 or pg_catalog.length(p_idempotency_key) > 200 then
    raise exception 'PRODUCT_IDEMPOTENCY_INSPECTION_INVALID' using errcode = 'P0001';
  end if;
  select * into v_receipt from public.pos_idempotency_keys
    where license_id = v_license_id and idempotency_key = p_idempotency_key;
  select * into v_product from public.pos_products
    where license_id = v_license_id and id = p_product_id;
  return jsonb_build_object(
    'success', true,
    'operation', case when v_receipt.id is null then null else jsonb_build_object(
      'found', true, 'status', v_receipt.status, 'operation_type', v_receipt.operation_type,
      'entity_type', v_receipt.entity_type, 'entity_id', v_receipt.entity_id,
      'idempotency_key', v_receipt.idempotency_key,
      'response_success', coalesce((v_receipt.response_payload->>'success')::boolean,false),
      'response_code', v_receipt.response_payload->>'code'
    ) end,
    'product', case when v_product.id is null then null else private.pos_product_to_jsonb(v_product) end
  );
end;
$function$;
alter function public.pos_inspect_product_idempotency_v1(text,text,text,text,text,text) owner to postgres;
revoke all on function public.pos_inspect_product_idempotency_v1(text,text,text,text,text,text) from public;
grant execute on function public.pos_inspect_product_idempotency_v1(text,text,text,text,text,text) to anon, authenticated, service_role;

commit;
