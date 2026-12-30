-- Exercise the production-named trigger models, then roll the control edits
-- back so the migration starts from the exact saved baseline.
begin;
update public.ecommerce_published_products
set public_name = public_name || ' control'
where id = '30000000-0000-4000-8000-000000000001';
update public.ecommerce_published_products
set source_state = 'in_stock',
    source_available = true,
    is_available = true,
    stock_snapshot = 9,
    source_revision = 'control-revision',
    source_revision_kind = 'sequence',
    source_revision_order = 100,
    source_payload_hash = 'control-hash',
    sync_status = 'synced',
    sync_error_code = null
where id = '30000000-0000-4000-8000-000000000010';
update public.ecommerce_published_products
set public_name = public_name || ' control'
where id = '30000000-0000-4000-8000-000000000004';

do $share05_trigger_controls$
declare
  v_trigger_count integer;
  v_initial_revision bigint;
begin
  select count(*) into v_trigger_count from private.fixture_share05_trigger_events;
  if v_trigger_count <> 18 then
    raise exception 'FIXTURE_TRIGGER_CONTROL_COUNT_INVALID:%', v_trigger_count;
  end if;
  if exists (
    select trigger_name
    from private.fixture_share05_trigger_events
    group by trigger_name
    having count(*) <> 3
  ) or (select count(distinct trigger_name) from private.fixture_share05_trigger_events) <> 6 then
    raise exception 'FIXTURE_TRIGGER_NAMES_OR_COUNTS_INVALID';
  end if;
  if (select updated_at <= '2024-01-01 00:00:00+00'
      from public.ecommerce_published_products
      where id = '30000000-0000-4000-8000-000000000001') then
    raise exception 'FIXTURE_UPDATED_AT_TRIGGER_DID_NOT_FIRE';
  end if;
  if (select source_state <> 'out_of_stock'
             or source_available
             or is_available
             or stock_snapshot <> 0
             or stock_updated_at <= '2024-01-01 00:00:00+00'
             or source_revision is not null
             or sync_status <> 'review'
             or sync_error_code <> 'ECOMMERCE_RECIPE_SOURCE_MISMATCH'
      from public.ecommerce_published_products
      where id = '30000000-0000-4000-8000-000000000010') then
    raise exception 'FIXTURE_RECIPE_PROJECTION_TRIGGER_DID_NOT_RECONCILE';
  end if;
  if (select not has_variants
             or not requires_configuration
             or availability_source <> 'variant_aggregate'
             or source_state <> 'in_stock'
             or stock_snapshot <> 5
             or is_available
             or stock_updated_at <= '2024-01-01 00:00:00+00'
      from public.ecommerce_published_products
      where id = '30000000-0000-4000-8000-000000000004') then
    raise exception 'FIXTURE_VARIANT_PARENT_TRIGGER_DID_NOT_RECONCILE';
  end if;
  select (row_snapshot ->> 'catalog_revision')::bigint
  into v_initial_revision
  from private.fixture_share05_portal_snapshot
  where id = '10000000-0000-4000-8000-000000000001';
  if (select catalog_revision <= v_initial_revision
      from public.ecommerce_portals
      where id = '10000000-0000-4000-8000-000000000001') then
    raise exception 'FIXTURE_CATALOG_REVISION_TRIGGER_DID_NOT_FIRE';
  end if;
  if (select is_approved from private.ecommerce_product_share_promotion_reviews
      where published_product_id = '30000000-0000-4000-8000-000000000002') then
    raise exception 'FIXTURE_PHARMACY_REVIEW_BASELINE_INVALID';
  end if;

  begin
    update public.ecommerce_published_products
    set price = -1
    where id = '30000000-0000-4000-8000-000000000002';
    raise exception 'FIXTURE_COMMERCIAL_GUARD_DID_NOT_REJECT_NEGATIVE_PRICE';
  exception
    when check_violation then null;
  end;
end;
$share05_trigger_controls$;
rollback;

select jsonb_build_object(
  'status', 'PASS',
  'production_named_triggers_exercised', 6,
  'control_updates_rolled_back', true,
  'commercial_guard_rejected_invalid_price', true,
  'recipe_variant_catalog_effects_observed', true
);
