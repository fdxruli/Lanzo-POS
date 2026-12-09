-- Synthetic, disposable PostgreSQL fixture only.
begin;
do $test$
declare
  tenant uuid := '00000000-0000-0000-0000-000000000001';
  device text := '00000000-0000-0000-0000-000000000002';
  scenario text;
  cost numeric;
  expected numeric;
  request jsonb;
  receipt jsonb;
  m public.pos_inventory_movements;
  item public.pos_sale_items;
  actual numeric;
  src text;
  batch text;
  key text;
  sale text;
  resolved jsonb;
  applied jsonb;
  receipt_stock numeric;
  expected_unit numeric;
begin
  foreach scenario in array array['positive','zero_confirmed','unknown','legacy_zero'] loop
    key := 'far-cost-test-' || scenario;
    sale := key || '-sale';
    cost := case when scenario='positive' then 40 when scenario='unknown' then null else 0 end;
    expected := case when scenario='positive' then 80 when scenario='zero_confirmed' then 0 else null end;
    request := jsonb_build_object('pharmacyReceipt',jsonb_build_object(
      'version',1,'supplier','Supplier','documentType','factura','documentReference','QA-COST',
      'receivedAt','2026-11-18T00:00Z','manufacturerBatchId',key,'expiryDate','2099-01-01'));
    if scenario <> 'legacy_zero' then
      request := request || jsonb_build_object('farCostRequestV1',jsonb_build_object(
        'state',scenario,'reason','Documented donation'));
    end if;
    receipt := public.pos_receive_pharmacy_inventory_v1(tenant::text,device,'allowed',
      p_product_id=>'vi',p_quantity=>2,p_base_quantity=>2,p_unit_cost=>cost,
      p_supplier=>'Supplier',p_manufacturer_batch_id=>key,p_expiry_date=>'2099-01-01',
      p_occurred_at=>'2026-11-18T00:00Z',p_idempotency_key=>key,p_metadata=>request);
    if receipt->>'success' is distinct from 'true' then raise exception 'Receipt failed: %',receipt; end if;
    select b.id into strict batch from public.pos_product_batches b where b.license_id=tenant and b.manufacturer_batch_id=key;
    select * into strict m from public.pos_inventory_movements where license_id=tenant and idempotency_key=key;
    if m.total_cost is distinct from expected then raise exception 'Wrong receipt cost: %',scenario; end if;
    expected_unit := expected/2;
    -- Client-supplied cost and reserved metadata must not control the result.
    resolved := private.resolve_sale_inventory_allocations_direct_rest_inv5(tenant,jsonb_build_array(
      jsonb_build_object('id',key,'product_id','vi','batch_id',batch,'quantity',2,'unit_cost',999)),sale);
    if resolved->>'success' is distinct from 'true' or
       (resolved->'allocations'->0->>'unit_cost')::numeric is distinct from expected_unit then
      raise exception 'Wrong allocation: % %',scenario,resolved;
    end if;
    insert into public.pos_sales(id,license_id) values(sale,tenant);
    insert into public.pos_sale_items(id,license_id,sale_id,product_id,batch_id,quantity,unit_price,unit_cost,line_total,metadata,server_version,created_at)
    values(key,tenant,sale,'vi',batch,2,100,999,200,
      '{"farCostLineAuthorityV1":{"inventoryCostTotal":999},"inventoryComponentsUsed":[{"unit_cost":999}]}',1,transaction_timestamp());
    if (select metadata ? 'farCostLineAuthorityV1' from public.pos_sale_items where id=key) then
      raise exception 'Injected line marker accepted';
    end if;
    applied := private.apply_sale_inventory_effects(tenant,sale,resolved->'allocations',null,null,null,null,key||'-out');
    perform private.r2b_finalize_inventory_costs_v1(tenant,sale);
    select * into strict m from public.pos_inventory_movements where license_id=tenant and sale_id=sale and sale_item_id=key;
    if (m.metadata->'inventory_component'->>'unit_cost')::numeric is distinct from expected_unit
      or (applied->'restaurant_inventory_components'->0->>'unit_cost')::numeric is distinct from expected_unit then
      raise exception 'Component mismatch: %',scenario;
    end if;
    if m.total_cost is distinct from expected then raise exception 'Wrong movement cost: %',scenario; end if;
    select * into strict item from public.pos_sale_items where license_id=tenant and id=key;
    if item.unit_cost is distinct from expected_unit
       or (item.metadata->'farCostLineAuthorityV1'->>'inventoryCostTotal')::numeric is distinct from expected
       or jsonb_array_length(item.metadata->'inventoryComponentsUsed')<>1 then
      raise exception 'Finalized item mismatch: %',scenario;
    end if;
    select stock into receipt_stock from public.pos_product_batches where license_id=tenant and id=batch;
    if receipt_stock<>0 then raise exception 'Stock was not deducted'; end if;
    select cogs,cost_source into actual,src from private.far001_report_line_cost(item);
    if actual is distinct from expected then raise exception 'Wrong report cost: %',scenario; end if;
    if expected is null and src is distinct from 'missing' then raise exception 'Unknown classified as known'; end if;
    if expected is not null and (200-actual) is distinct from (200-expected) then raise exception 'Wrong profit'; end if;
    item.quantity := 3;
    select cogs into actual from private.far001_report_line_cost(item);
    if actual is not null then raise exception 'Quantity mismatch accepted'; end if;
    perform private.record_pos_inventory_movement(tenant,'vi',batch,sale,key,'sale_out',2,m.previous_stock,m.new_stock,2,0,
      999,null,'sale',null,null,null,null,m.idempotency_key,'{"farCostAuthorityV1":{"state":"positive","unitCost":999}}');
    if (select count(*) from public.pos_inventory_movements where license_id=tenant and sale_id=sale and sale_item_id=key) <> 1
    then raise exception 'Duplicate sale movement'; end if;
    -- Return the same physical quantity and preserve the original movement evidence.
    update public.pos_product_batches set stock=2,last_idempotency_key=key||'-return'
      where license_id=tenant and id=batch;
    perform private.recalculate_pos_product_projection(tenant,'vi');
    perform private.record_pos_inventory_movement(tenant,'vi',batch,sale,key,'return_in',2,
      m.new_stock,m.previous_stock,0,2,m.unit_cost,null,'sale_cancellation',null,null,null,null,key||'-return',
      jsonb_build_object('reversal_of',m.id,'farCostAuthorityV1',jsonb_build_object('state','positive','unitCost',999)));
    if (select total_cost from public.pos_inventory_movements where license_id=tenant and idempotency_key=key||'-return') is distinct from expected then
      raise exception 'Return cost mismatch: %',scenario;
    end if;
  end loop;
  if private.far_cost_receipt_evidence_v1(0,'{}','Supplier')->>'state' is distinct from 'unknown'
  then raise exception 'Legacy zero accepted'; end if;
  if has_function_privilege('anon','private.far_cost_receipt_evidence_v1(numeric,jsonb,text)','execute')
  then raise exception 'Private evidence helper exposed'; end if;
end;
$test$;
set constraints all immediate;
rollback;
