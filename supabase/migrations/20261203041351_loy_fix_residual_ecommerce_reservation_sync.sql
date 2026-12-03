-- Publish the committed-stock changes through the existing transactional catalog frontier.
-- Function signatures, privileges, inventory arithmetic and reservation locks are unchanged.
do $guard$
begin
  if (select md5(prosrc) from pg_catalog.pg_proc
      where oid = 'private.ecommerce_reserve_order_item_stock(uuid)'::regprocedure)
      is distinct from 'a980866e72f849b1e11ea51b0b035aa8'
     or (select md5(prosrc) from pg_catalog.pg_proc
         where oid = 'private.ecommerce_finalize_order_stock_reservations(uuid,uuid,text,text)'::regprocedure)
      is distinct from 'a4a593e6be85ec1f0b96775b7f498e3b' then
    raise exception 'LOY_RESIDUAL_ECOMMERCE_RESERVATION_DEFINITION_DRIFT';
  end if;
end;
$guard$;

create or replace function private.ecommerce_reserve_order_item_stock(p_order_item_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_order public.ecommerce_orders%rowtype;
  v_item public.ecommerce_order_items%rowtype;
  v_publication public.ecommerce_published_products%rowtype;
  v_product public.pos_products%rowtype;
  v_batch public.pos_product_batches%rowtype;
  v_reservation public.ecommerce_order_inventory_reservations%rowtype;
  v_variant_id uuid;
  v_remaining numeric(12,3);
  v_allocate numeric(12,3);
  v_expires_at timestamptz;
  v_product_committed numeric(12,3);
  v_key text;
begin
  if p_order_item_id is null then
    raise exception 'ECOMMERCE_PRODUCT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select o.* into v_order
    from public.ecommerce_orders o
    join public.ecommerce_order_items i on i.order_id = o.id
   where i.id = p_order_item_id
   for update of o;
  if v_order.id is null then
    raise exception 'ECOMMERCE_PRODUCT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_item
    from public.ecommerce_order_items
   where id = p_order_item_id
     and order_id = v_order.id
     and portal_id = v_order.portal_id
     and license_id = v_order.license_id
   for update;
  if v_item.id is null or v_item.quantity <= 0 then
    raise exception 'ECOMMERCE_PRODUCT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if private.ecommerce_reservation_feature_enabled(v_order.license_id) is not true then
    return;
  end if;

  select pp.* into v_publication
    from public.ecommerce_published_products pp
   where pp.id = v_item.published_product_id
     and pp.portal_id = v_order.portal_id
     and pp.license_id = v_order.license_id
     and pp.deleted_at is null
     and pp.is_published is true
   for share;
  if v_publication.id is null or v_item.source_product_id is null then
    raise exception 'ECOMMERCE_PRODUCT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_product
    from public.pos_products p
   where p.id = v_item.source_product_id
     and p.license_id = v_order.license_id
     and p.deleted_at is null
     and p.is_active is true
   for update;
  if v_product.id is null then
    raise exception 'ECOMMERCE_PRODUCT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_product.track_stock is not true then return; end if;

  v_variant_id := private.ecommerce_reservation_variant_id(v_item.options);
  v_expires_at := now() + interval '15 minutes';
  v_key := 'ecommerce:' || v_order.id::text || ':' || v_item.id::text;
  v_remaining := v_item.quantity;

  if private.product_uses_batches(v_product) then
    for v_batch in
      select b.*
        from public.pos_product_batches b
       where b.license_id = v_order.license_id
         and b.product_id = v_product.id
         and b.deleted_at is null
         and b.is_active is true
         and b.status = 'active'
         and b.track_stock is true
         and b.stock > b.committed_stock
         and (b.expiry_date is null or b.expiry_date::date >= current_date)
       order by b.expiry_date nulls last, b.created_at, b.id
       for update
    loop
      exit when v_remaining <= 0;
      v_allocate := least(v_remaining, v_batch.stock - v_batch.committed_stock);
      if v_allocate <= 0 then continue; end if;

      update public.pos_product_batches
         set committed_stock = committed_stock + v_allocate,
             updated_at = now(), server_version = server_version + 1,
             last_idempotency_key = v_key || ':batch:' || v_batch.id
       where id = v_batch.id and license_id = v_order.license_id
       returning * into v_batch;
      perform private.record_pos_sync_event(
        v_order.license_id, 'product_batch', v_batch.id, 'update', null, null, v_batch.last_idempotency_key,
        jsonb_build_object('source', 'ecommerce_reservation', 'transition', 'reserved'), v_batch.server_version::integer
      );

      insert into public.ecommerce_order_inventory_reservations (
        order_id, order_item_id, portal_id, license_id, published_product_id, published_variant_id,
        source_product_id, batch_id, quantity, status, reservation_phase, stock_before, stock_after,
        committed_before, committed_after, idempotency_key, expires_at, metadata
      ) values (
        v_order.id, v_item.id, v_order.portal_id, v_order.license_id, v_publication.id, v_variant_id,
        v_product.id, v_batch.id, v_allocate, 'reserved', 'checkout', v_batch.stock, v_batch.stock,
        v_batch.committed_stock - v_allocate, v_batch.committed_stock, v_key || ':batch:' || v_batch.id,
        v_expires_at, jsonb_build_object('source', 'ecommerce_phase3', 'stockSource', 'batch', 'reservationPhase', 'checkout')
      ) returning * into v_reservation;
      perform private.ecommerce_record_reservation_event(v_reservation, 'reserved', v_reservation.idempotency_key);
      v_remaining := v_remaining - v_allocate;
    end loop;
    if v_remaining > 0 then
      raise exception 'ECOMMERCE_INSUFFICIENT_STOCK' using errcode = 'P0001';
    end if;

    select coalesce(sum(b.committed_stock), 0) into v_product_committed
      from public.pos_product_batches b
     where b.license_id = v_order.license_id
       and b.product_id = v_product.id
       and b.deleted_at is null;
    update public.pos_products
       set committed_stock = v_product_committed, updated_at = now(),
           server_version = server_version + 1, last_idempotency_key = v_key
     where id = v_product.id and license_id = v_order.license_id
     returning * into v_product;
  else
    if v_product.stock - v_product.committed_stock < v_remaining then
      raise exception 'ECOMMERCE_INSUFFICIENT_STOCK' using errcode = 'P0001';
    end if;
    update public.pos_products
       set committed_stock = committed_stock + v_remaining, updated_at = now(),
           server_version = server_version + 1, last_idempotency_key = v_key
     where id = v_product.id
       and license_id = v_order.license_id
       and stock - committed_stock >= v_remaining
     returning * into v_product;
    if v_product.id is null then
      raise exception 'ECOMMERCE_INSUFFICIENT_STOCK' using errcode = 'P0001';
    end if;
    insert into public.ecommerce_order_inventory_reservations (
      order_id, order_item_id, portal_id, license_id, published_product_id, published_variant_id,
      source_product_id, batch_id, quantity, status, reservation_phase, stock_before, stock_after,
      committed_before, committed_after, idempotency_key, expires_at, metadata
    ) values (
      v_order.id, v_item.id, v_order.portal_id, v_order.license_id, v_publication.id, v_variant_id,
      v_product.id, null, v_remaining, 'reserved', 'checkout', v_product.stock, v_product.stock,
      v_product.committed_stock - v_remaining, v_product.committed_stock, v_key, v_expires_at,
      jsonb_build_object('source', 'ecommerce_phase3', 'stockSource', 'product', 'reservationPhase', 'checkout')
    ) returning * into v_reservation;
    perform private.ecommerce_record_reservation_event(v_reservation, 'reserved', v_reservation.idempotency_key);
  end if;

  perform private.record_pos_sync_event(
    v_order.license_id, 'product', v_product.id, 'update', null, null, v_key,
    jsonb_build_object('source', 'ecommerce_reservation', 'transition', 'reserved'), v_product.server_version::integer
  );

  update public.ecommerce_orders
     set stock_reservation_status = 'reserved',
         stock_reservation_phase = 'checkout',
         fulfillment_hold_expires_at = null,
         stock_reservation_expires_at = greatest(coalesce(stock_reservation_expires_at, v_expires_at), v_expires_at),
         updated_at = now()
   where id = v_order.id and license_id = v_order.license_id;
end;
$function$;

create or replace function private.ecommerce_finalize_order_stock_reservations(
  p_order_id uuid,
  p_license_id uuid,
  p_transition text,
  p_idempotency_key text
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_reservation public.ecommerce_order_inventory_reservations%rowtype;
  v_product public.pos_products%rowtype;
  v_batch public.pos_product_batches%rowtype;
  v_product_committed numeric(12,3);
  v_order public.ecommerce_orders%rowtype;
  v_key text;
begin
  if p_transition not in ('released', 'expired', 'consumed') then
    raise exception 'ECOMMERCE_RESERVATION_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  select * into v_order from public.ecommerce_orders
   where id = p_order_id and license_id = p_license_id for update;
  if v_order.id is null then return; end if;

  if p_transition = 'consumed' and exists (
    select 1 from public.ecommerce_order_inventory_reservations r
     where r.order_id = p_order_id and r.license_id = p_license_id
       and r.status = 'reserved'
       and coalesce(r.reservation_phase, 'checkout') <> 'fulfillment'
  ) then
    raise exception 'ECOMMERCE_FULFILLMENT_RESERVATION_REQUIRED' using errcode = 'P0001';
  end if;

  for v_reservation in
    select * from public.ecommerce_order_inventory_reservations
     where order_id = p_order_id and license_id = p_license_id and status = 'reserved'
     order by source_product_id, coalesce(batch_id, ''), id
     for update
  loop
    v_key := p_idempotency_key || ':' || v_reservation.id::text;
    select * into v_product from public.pos_products
     where id = v_reservation.source_product_id and license_id = p_license_id for update;
    if v_product.id is null then raise exception 'ECOMMERCE_RESERVATION_SOURCE_MISSING' using errcode = 'P0001'; end if;
    if v_reservation.batch_id is not null then
      select * into v_batch from public.pos_product_batches
       where id = v_reservation.batch_id and product_id = v_product.id and license_id = p_license_id for update;
      if v_batch.id is null then raise exception 'ECOMMERCE_RESERVATION_SOURCE_MISSING' using errcode = 'P0001'; end if;
      update public.pos_product_batches
         set committed_stock = greatest(committed_stock - v_reservation.quantity, 0),
             updated_at = now(), server_version = server_version + 1, last_idempotency_key = v_key
       where id = v_batch.id and license_id = p_license_id
       returning * into v_batch;
      perform private.record_pos_sync_event(
        p_license_id, 'product_batch', v_batch.id, 'update', null, null, v_key,
        jsonb_build_object('source', 'ecommerce_reservation', 'transition', p_transition), v_batch.server_version::integer
      );
      select coalesce(sum(committed_stock), 0) into v_product_committed
        from public.pos_product_batches
       where product_id = v_product.id and license_id = p_license_id and deleted_at is null;
      update public.pos_products
         set committed_stock = v_product_committed, updated_at = now(),
             server_version = server_version + 1, last_idempotency_key = v_key
       where id = v_product.id and license_id = p_license_id
       returning * into v_product;
    else
      update public.pos_products
         set committed_stock = greatest(committed_stock - v_reservation.quantity, 0),
             updated_at = now(), server_version = server_version + 1, last_idempotency_key = v_key
       where id = v_product.id and license_id = p_license_id
       returning * into v_product;
    end if;
    perform private.record_pos_sync_event(
      p_license_id, 'product', v_product.id, 'update', null, null, v_key,
      jsonb_build_object('source', 'ecommerce_reservation', 'transition', p_transition), v_product.server_version::integer
    );
    update public.ecommerce_order_inventory_reservations
       set status = p_transition,
           released_at = case when p_transition in ('released', 'expired') then now() else released_at end,
           consumed_at = case when p_transition = 'consumed' then now() else consumed_at end,
           updated_at = now(),
           metadata = metadata || jsonb_build_object('finalizationKey', v_key, 'finalizationPhase', coalesce(v_reservation.reservation_phase, 'checkout'))
     where id = v_reservation.id;
    select * into v_reservation from public.ecommerce_order_inventory_reservations where id = v_reservation.id;
    perform private.ecommerce_record_reservation_event(v_reservation, p_transition, v_key);
  end loop;
  update public.ecommerce_orders
     set stock_reservation_status = p_transition, stock_reservation_phase = null,
         stock_reservation_expires_at = null, fulfillment_hold_expires_at = null, updated_at = now()
   where id = p_order_id and license_id = p_license_id and stock_reservation_status = 'reserved';
end;
$function$;
