-- GEN-BATCH-RECEIPT-GUARDS-01. Both writers hold the same parent row
-- before checking identity. Never merge or rewrite historical duplicates.
begin;

create function private.batch_manufacturer_key_v1(code text)
returns text language sql immutable set search_path = '' as $$
  select nullif(lower(btrim(regexp_replace(code,'[[:space:]]+',' ','g'))),'')
$$;
revoke all on function private.batch_manufacturer_key_v1(text) from public,anon,authenticated,service_role;

create function private.check_physical_batch_v1(
  parent public.pos_products, prior public.pos_product_batches,
  manufacturer text, expiry timestamptz, receiving boolean, commercial boolean
) returns void language plpgsql set search_path = '' as $$
declare
  code text := private.batch_manufacturer_key_v1(manufacturer);
  original text := private.batch_manufacturer_key_v1(prior.manufacturer_batch_id);
  matched public.pos_product_batches;
begin
  if (receiving or code is not null) and (prior.deleted_at is not null
      or prior.status in ('archived','deleted','removed','expired')) then
    raise exception 'PHARMACY_ARCHIVED_BATCH_EXISTS';
  end if;
  if not commercial then
    if original is not null and code is distinct from original then
      raise exception 'PHARMACY_BATCH_IDENTITY_IMMUTABLE';
    end if;
    if code is not null and original is null then
      select * into matched from public.pos_product_batches b
      where b.license_id=parent.license_id and b.product_id=parent.id
        and b.id is distinct from prior.id
        and private.batch_manufacturer_key_v1(b.manufacturer_batch_id)=code
      order by b.id limit 1;
      if found then
        if matched.deleted_at is not null or matched.status in ('archived','deleted','removed','expired') then
          raise exception 'PHARMACY_ARCHIVED_BATCH_EXISTS';
        elsif (matched.expiry_date at time zone 'UTC')::date is distinct from (expiry at time zone 'UTC')::date then
          raise exception 'BATCH_EXPIRY_CONFLICT';
        end if;
        raise exception 'PHARMACY_EXISTING_BATCH_REQUIRED';
      end if;
    end if;
  end if;
  if receiving and parent.expiration_mode='STRICT' and parent.track_stock is not false then
    if code is null then raise exception 'STRICT_MANUFACTURER_BATCH_REQUIRED'; end if;
    if expiry is null then raise exception 'STRICT_EXPIRY_REQUIRED'; end if;
    if not isfinite(expiry) or private.is_pos_batch_expired_for_sale(expiry,parent.license_id)
       or private.is_pos_batch_expired_for_sale(prior.expiry_date,parent.license_id) then
      raise exception 'PHARMACY_EXPIRED_BATCH';
    end if;
  end if;
end;
$$;
revoke all on function private.check_physical_batch_v1(public.pos_products,public.pos_product_batches,text,timestamptz,boolean,boolean)
  from public,anon,authenticated,service_role;

-- Preserve SECURITY DEFINER, ACLs, signatures, actor checks and idempotency.
do $migration$
declare
  f regprocedure;
  definition text;
  patched text;
begin
  if not exists (select 1 from pg_proc where oid='private.is_pos_batch_expired_for_sale(timestamptz,uuid)'::regprocedure
                 and md5(prosrc)='e00682c114b8aa5ca1550b19820b388f')
     or not exists (select 1 from pg_proc where oid='private.pos_requires_commercial_variant(public.pos_products,boolean)'::regprocedure
                    and md5(prosrc)='a395a3aa4ddfd33ba0882dd432bf90ec') then
    raise exception 'Unexpected expiry or variant policy';
  end if;
  f := 'private.pharmacy_stage2_guard_batch_upsert(jsonb,jsonb)'::regprocedure;
  select pg_get_functiondef(oid) into strict definition from pg_proc
    where oid=f and md5(prosrc)='92fe58ff99030f3c934ae38a454d4186' and prosecdef;
  -- Match the lock order used by inventory entry and the inner upsert.
  patched := replace(definition,' select b.stock,b.product_id', $body$
 perform 1 from public.pos_products where license_id=v_license_id and id=btrim(v_parent_id) for update;
 select b.stock,b.product_id$body$);
  if patched=definition then raise exception 'Unexpected stage2 guard'; end if;
  execute patched;

  f := 'public.pos_upsert_product_batch_unlimited(text,text,text,text,jsonb,integer,text)'::regprocedure;
  select pg_get_functiondef(oid) into strict definition from pg_proc
    where oid=f and md5(prosrc)='000666c95cc8ca06697dd2ac1a3d1b85' and prosecdef;
  -- Check the locked balance before the normal version conflict. A stale
  -- expected version must not hide the reason or lose the original request.
  -- Keep the existing idempotency claim/replay ahead of both checks.
  patched := replace(definition,
    $stock$  v_stock := greatest(coalesce(nullif(p_batch->>'stock', '')::numeric, v_existing.stock, 0), 0);$stock$,
    '');
  if patched=definition then raise exception 'Unexpected batch balance'; end if;
  definition := replace(patched, '  if not v_is_create and p_expected_version', $body$
  v_stock := greatest(coalesce(nullif(p_batch->>'stock', '')::numeric, v_existing.stock, 0), 0);
  if v_stock>coalesce(v_existing.stock,0) and v_parent.expiration_mode='STRICT'
     and v_parent.track_stock is not false and v_parent.metadata#>>'{pharmacy,kind}'='other'
     and private.product_uses_batches(v_parent) then
    -- VERSION_CONFLICT is terminal even in the previous PWA. Do not send
    -- the submitted financial payload or a synthetic batch back as an ACK.
    v_response := jsonb_build_object(
      'success',false,'code','VERSION_CONFLICT',
      'reason','PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT',
      'message','Aumento retenido sin aplicar. Revisa recepción y caja antes de conciliar. No repitas la compra.',
      'idempotency_key',p_idempotency_key,'server_version',v_existing.server_version,
      'batch_id',v_batch_id,'product_id',v_product_id);
    insert into public.pos_sync_conflicts
      (license_id,entity_type,entity_id,conflict_type,local_payload,server_payload,actor_device_id,actor_staff_user_id)
    values (v_license_id,'product_batch',v_batch_id,v_response->>'reason',
      jsonb_build_object('batch',p_batch,'expectedVersion',p_expected_version,'idempotencyKey',p_idempotency_key),
      v_response || jsonb_build_object('stock',coalesce(v_existing.stock,0)),v_device_id,v_staff_user_id);
    perform private.complete_pos_idempotency(v_license_id,p_idempotency_key,v_response);
    return v_response;
  end if;
  if not v_is_create and p_expected_version$body$);
  if patched=definition then raise exception 'Unexpected batch version guard'; end if;
  patched := replace(definition, '  if v_parent.expiration_mode', $body$
  if private.product_uses_batches(v_parent) then
    perform private.check_physical_batch_v1(v_parent,v_existing,
      coalesce(p_batch->>'manufacturer_batch_id',p_batch->>'manufacturerBatchId',v_existing.manufacturer_batch_id),
      coalesce(nullif(p_batch->>'expiry_date','')::timestamptz,nullif(p_batch->>'expiryDate','')::timestamptz,v_existing.expiry_date),
      v_stock>coalesce(v_existing.stock,0),private.pos_requires_commercial_variant(v_parent,false));
  end if;
  if v_parent.expiration_mode$body$);
  if patched=definition then raise exception 'Unexpected batch upsert'; end if;
  execute patched;

  f := 'private.far_001_add_inventory_entry(boolean,boolean,text,text,text,text,text,text,numeric,text,numeric,text,numeric,text,text,timestamptz,timestamptz,text,jsonb,text)'::regprocedure;
  select pg_get_functiondef(oid) into strict definition from pg_proc
    where oid=f and md5(prosrc)='3e1a7ba4192a119433ac3f6e8b432f25' and prosecdef;
  patched := replace(definition,'    perform private.pharmacy_stage2_validate_receipt(', $body$
    if not p_pharmacy_receipt then
      if v_product.expiration_mode='STRICT' and (p_quantity::text in ('NaN','Infinity','-Infinity')
        or p_base_quantity::text in ('NaN','Infinity','-Infinity')
        or p_unit_cost::text in ('NaN','Infinity','-Infinity')) then
        raise exception 'INVALID_QUANTITY';
      end if;
      if (nullif(btrim(p_batch_id),'') is null and v_batch.id is not null)
         or (v_product.metadata#>>'{pharmacy,kind}'='other' and v_product.expiration_mode='STRICT'
             and nullif(btrim(p_batch_id),'') is not null and v_batch.id is null)
         or exists (select 1 from public.pos_product_batches b where b.license_id=v_license_id
                    and b.id=v_batch_id and b.deleted_at is not null) then
        raise exception 'BATCH_NOT_FOUND';
      end if;
      perform private.check_physical_batch_v1(v_product,v_batch,
        case when v_batch.id is null then p_manufacturer_batch_id else v_batch.manufacturer_batch_id end,
        case when v_batch.id is null then p_expiry_date else v_batch.expiry_date end,true,v_has_variants);
    end if;
    perform private.pharmacy_stage2_validate_receipt($body$);
  if patched=definition then raise exception 'Unexpected inventory entry'; end if;
  definition := replace(patched,'track_stock = case when p_pharmacy_receipt then',
    'track_stock = case when p_pharmacy_receipt or v_product.expiration_mode = ''STRICT'' then');
  if patched=definition then raise exception 'Unexpected receipt activation'; end if;
  execute definition;
end;
$migration$;
commit;
