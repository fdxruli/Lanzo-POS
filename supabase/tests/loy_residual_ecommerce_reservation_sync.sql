-- Deliberately minimal schema. The two inventory writer bodies come from migrations.
create schema private;
create schema extensions;
create extension pgcrypto with schema extensions;
create table ecommerce_orders (
  id uuid primary key, license_id uuid, portal_id uuid,
  stock_reservation_status text, stock_reservation_phase text,
  stock_reservation_expires_at timestamptz, fulfillment_hold_expires_at timestamptz,
  updated_at timestamptz, status text, fulfillment_status text,
  converted_sale_id text, converted_at timestamptz, pos_conversion_status text,
  pos_conversion_key text, pos_draft_status text, pos_draft_id text,
  pos_conversion_actor_ref text, pos_conversion_attempt_id text,
  pos_conversion_sale_id text, pos_claim_token uuid, pos_visibility_status text,
  idempotency_key text, metadata jsonb, whatsapp_phone text, whatsapp_message text
);
create table ecommerce_order_events (
  order_id uuid, portal_id uuid, license_id uuid, event_type text, actor_type text,
  actor_ref text, message text, payload jsonb
);
create table ecommerce_order_items (
  id uuid primary key, order_id uuid, license_id uuid, portal_id uuid,
  published_product_id uuid, source_product_id text, options jsonb, quantity numeric
);
create table ecommerce_published_products (
  id uuid primary key, portal_id uuid, license_id uuid, deleted_at timestamptz, is_published boolean
);
create table pos_products (
  id text primary key, license_id uuid, is_active boolean, track_stock boolean,
  uses_batches boolean, stock numeric, committed_stock numeric, server_version integer,
  deleted_at timestamptz, updated_at timestamptz, last_idempotency_key text
);
create table pos_product_batches (
  id text primary key, product_id text, license_id uuid, is_active boolean, status text,
  track_stock boolean, stock numeric, committed_stock numeric, server_version integer,
  expiry_date date, created_at timestamptz default now(), deleted_at timestamptz,
  updated_at timestamptz, last_idempotency_key text
);
create table ecommerce_order_inventory_reservations (
  id uuid primary key default gen_random_uuid(), order_id uuid, order_item_id uuid,
  portal_id uuid, license_id uuid, published_product_id uuid, published_variant_id uuid,
  source_product_id text, batch_id text, quantity numeric, status text, reservation_phase text,
  stock_before numeric, stock_after numeric, committed_before numeric, committed_after numeric,
  idempotency_key text unique, expires_at timestamptz, released_at timestamptz,
  consumed_at timestamptz, updated_at timestamptz, metadata jsonb
);
create table catalog_events (
  event_seq bigint generated always as identity, entity_type text, entity_id text,
  server_version integer, transition text
);
create function private.ecommerce_reservation_feature_enabled(uuid) returns boolean
language sql as 'select true';
create function private.ecommerce_reservation_variant_id(jsonb) returns uuid
language sql as 'select null::uuid';
create function private.product_uses_batches(public.pos_products) returns boolean
language sql as 'select $1.uses_batches';
create function private.ecommerce_record_reservation_event(public.ecommerce_order_inventory_reservations, text, text)
returns void language plpgsql as 'begin return; end';
create function private.record_pos_sync_event(uuid, text, text, text, uuid, uuid, text, jsonb, integer)
returns void language sql as $$
  insert into public.catalog_events (entity_type, entity_id, server_version, transition)
  values ($2, $3, $9, $8->>'transition');
$$;
-- Dependencies outside the finalization path are synthetic. The conversion
-- completion writer and inventory lifecycle triggers are installed from migrations.
create function private.ecommerce_order_fulfillment_terminal_v1(text) returns boolean
language sql as $$select $1 in ('completed','cancelled')$$;
create function private.ecommerce_orders_error_v1(text, text default null, jsonb default '{}') returns jsonb
language sql as $$select jsonb_build_object('success', false, 'code', $1, 'message', $2) || $3$$;
create function private.ecommerce_ensure_pos_preparing_fulfillment_v1(public.ecommerce_orders, text, text, text) returns jsonb
language sql as $$select '{}'::jsonb$$;
create function private.broadcast_ecommerce_order_change_v1(uuid, uuid, text, text) returns void
language plpgsql as $$begin return; end;$$;
-- The public create-order replay branch uses a seeded portal and order.
-- The unexecuted creation branch requires row types for configuration records.
create table ecommerce_portals (id uuid primary key, license_id uuid, slug text);
create table ecommerce_published_product_variants (id uuid primary key);
create table ecommerce_published_option_groups (id uuid primary key);
create table ecommerce_published_options (id uuid primary key);
create function private.ecommerce_get_public_portal_by_slug(text) returns public.ecommerce_portals
language sql as $$select p from public.ecommerce_portals p where p.slug = $1$$;
create function private.ecommerce_public_error(text) returns jsonb
language sql as $$select jsonb_build_object('success', false, 'errorCode', $1)$$;
create function private.ecommerce_order_public_jsonb(public.ecommerce_orders) returns jsonb
language sql as $$select jsonb_build_object('id', $1.id)$$;
create function private.ecommerce_build_whatsapp_url(text, text) returns text
language sql as $$select null::text$$;
-- INSTALL WRITERS HERE
do $test$
declare
  tenant uuid := gen_random_uuid();
  portal uuid := gen_random_uuid();
  publication uuid := gen_random_uuid();
  order_id uuid := gen_random_uuid();
  item_id uuid := gen_random_uuid();
  second_order uuid := gen_random_uuid();
  second_item uuid := gen_random_uuid();
  consume_order uuid := gen_random_uuid();
  consume_item uuid := gen_random_uuid();
  unlimited_order uuid := gen_random_uuid();
  unlimited_item uuid := gen_random_uuid();
  claim_token uuid := gen_random_uuid();
  device_id uuid := gen_random_uuid();
  actor_context jsonb;
  result jsonb;
  customer_payload jsonb := '{"name":"Reserva QA","phone":"9610000000","fulfillmentMethod":"pickup"}';
  items_payload jsonb;
  request_hash text;
begin
  insert into ecommerce_orders (id, license_id, portal_id)
    values (order_id, tenant, portal), (second_order, tenant, portal);
  insert into ecommerce_published_products values (publication, portal, tenant, null, true);
  insert into pos_products (id, license_id, is_active, track_stock, uses_batches, stock, committed_stock, server_version)
    values ('fixture', tenant, true, true, true, 1, 0, 1);
  insert into pos_product_batches (id, product_id, license_id, is_active, status, track_stock, stock, committed_stock, server_version, expiry_date)
    values ('eligible', 'fixture', tenant, true, 'active', true, 1, 0, 1, current_date + 1),
           ('expired', 'fixture', tenant, true, 'active', true, 1, 0, 1, current_date - 1);
  insert into ecommerce_order_items values
    (item_id, order_id, tenant, portal, publication, 'fixture', '{}', 1),
    (second_item, second_order, tenant, portal, publication, 'fixture', '{}', 1);

  perform private.ecommerce_reserve_order_item_stock(item_id);
  assert (select stock = 1 and committed_stock = 1 and server_version = 2 from pos_products where id = 'fixture');
  assert (select stock = 1 and committed_stock = 1 and server_version = 2 from pos_product_batches where id = 'eligible');
  assert (select committed_stock = 0 from pos_product_batches where id = 'expired');
  assert (select count(*) = 2 from catalog_events where server_version = 2 and transition = 'reserved');

  insert into ecommerce_portals values (portal, tenant, 'reserva-fixture');
  items_payload := jsonb_build_array(jsonb_build_object('productId', publication, 'quantity', 1));
  request_hash := encode(extensions.digest(
    jsonb_build_object('customer', customer_payload, 'items', items_payload)::text, 'sha256'
  ), 'hex');
  update ecommerce_orders
  set idempotency_key = 'public-replay', metadata = jsonb_build_object('priceAcceptanceHash', request_hash)
  where id = order_id;
  result := public.ecommerce_create_order('reserva-fixture', customer_payload, items_payload, 'public-replay');
  assert result @> '{"success":true,"idempotent":true}' and result #>> '{order,id}' = order_id::text, result::text;
  result := public.ecommerce_create_order('reserva-fixture', customer_payload || '{"name":"Different"}', items_payload, 'public-replay');
  assert result @> '{"success":false,"errorCode":"ECOMMERCE_IDEMPOTENCY_CONFLICT"}', result::text;
  assert (select count(*) = 1 from ecommerce_order_inventory_reservations where order_item_id = item_id);
  assert (select count(*) = 2 from catalog_events);

  begin
    perform private.ecommerce_reserve_order_item_stock(second_item);
    raise exception 'overcommit accepted';
  exception when raise_exception then
    if sqlerrm <> 'ECOMMERCE_INSUFFICIENT_STOCK' then raise; end if;
  end;
  assert (select count(*) = 2 from catalog_events);

  perform private.ecommerce_finalize_order_stock_reservations(order_id, tenant, 'expired', 'fixture-expiry');
  perform private.ecommerce_finalize_order_stock_reservations(order_id, tenant, 'expired', 'fixture-expiry');
  assert (select stock = 1 and committed_stock = 0 and server_version = 3 from pos_products where id = 'fixture');
  assert (select stock = 1 and committed_stock = 0 and server_version = 3 from pos_product_batches where id = 'eligible');
  assert (select count(*) = 2 from catalog_events where server_version = 3 and transition = 'expired');
  assert (select count(*) = 4 from catalog_events);

  -- Non-batch reserve and release publish only the product, with no physical delta.
  update pos_products set uses_batches = false where id = 'fixture';
  perform private.ecommerce_reserve_order_item_stock(second_item);
  assert (select stock = 1 and committed_stock = 1 and server_version = 4 from pos_products where id = 'fixture');
  perform private.ecommerce_finalize_order_stock_reservations(second_order, tenant, 'released', 'fixture-release');
  assert (select stock = 1 and committed_stock = 0 and server_version = 5 from pos_products where id = 'fixture');
  assert (select array_agg(server_version order by event_seq) = array[2,3,4,5] from catalog_events where entity_type = 'product');
  assert (select count(*) = 6 from catalog_events);

  insert into ecommerce_orders (id, license_id, portal_id)
    values (consume_order, tenant, portal), (unlimited_order, tenant, portal);
  insert into pos_products (id, license_id, is_active, track_stock, uses_batches, stock, committed_stock, server_version)
    values ('unlimited', tenant, true, false, false, 0, 0, 1);
  insert into ecommerce_order_items values
    (consume_item, consume_order, tenant, portal, publication, 'fixture', '{}', 1),
    (unlimited_item, unlimited_order, tenant, portal, publication, 'unlimited', '{}', 1);
  perform private.ecommerce_reserve_order_item_stock(unlimited_item);
  assert (select count(*) = 6 from catalog_events);
  assert not exists (select 1 from ecommerce_order_inventory_reservations where order_item_id = unlimited_item);

  perform private.ecommerce_reserve_order_item_stock(consume_item);
  -- The separate conversion writer owns the physical decrement. Exercise only
  -- the reservation finalizer here, preserving that decrement exactly once.
  update ecommerce_order_inventory_reservations set reservation_phase = 'fulfillment' where order_item_id = consume_item;
  update ecommerce_orders set status = 'accepted', stock_reservation_phase = 'fulfillment',
    fulfillment_hold_expires_at = now() + interval '1 hour', pos_draft_status = 'prepared',
    pos_draft_id = 'fixture-draft', pos_conversion_status = 'reserved',
    pos_conversion_actor_ref = device_id::text, pos_conversion_attempt_id = 'fixture-attempt',
    pos_conversion_sale_id = 'fixture-sale', pos_conversion_key = 'fixture-conversion',
    pos_claim_token = claim_token
  where id = consume_order;
  update pos_products set stock = stock - 1, server_version = server_version + 1 where id = 'fixture';
  actor_context := jsonb_build_object('success', true, 'license_id', tenant, 'device_id', device_id, 'actor_type', 'admin');
  result := private.ecommerce_complete_pos_conversion_authorized_v1(
    actor_context, consume_order, claim_token, 'fixture-draft', 'fixture-attempt', 'fixture-sale', 'fixture-conversion');
  assert result @> '{"success": true, "changed": true, "idempotent": false}', result::text;
  result := private.ecommerce_complete_pos_conversion_authorized_v1(
    actor_context, consume_order, claim_token, 'fixture-draft', 'fixture-attempt', 'fixture-sale', 'fixture-conversion');
  assert result @> '{"success": true, "changed": false, "idempotent": true}', result::text;
  assert (select count(*) = 1 from ecommerce_order_events where event_type = 'order_converted_to_pos_sale');
  assert (select status = 'consumed' from ecommerce_order_inventory_reservations where order_item_id = consume_item);
  assert (select stock = 0 and committed_stock = 0 and server_version = 8 from pos_products where id = 'fixture');
  assert (select count(*) = 1 from catalog_events where transition = 'consumed' and server_version = 8);
  assert (select count(*) = 8 from catalog_events);
end;
$test$;
