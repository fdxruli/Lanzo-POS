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
    m := private.record_pos_inventory_movement(tenant,'vi',batch,sale,key,'sale_out',2,2,0,2,0,
      nullif(cost,0),null,'sale',null,null,null,null,key||'-out','{}');
    if m.total_cost is distinct from expected then raise exception 'Wrong movement cost: %',scenario; end if;
    item := jsonb_populate_record(null::public.pos_sale_items,jsonb_build_object(
      'license_id',tenant,'product_id','vi','sale_id',sale,'id',key,'quantity',2,'unit_cost',m.unit_cost));
    select cogs,cost_source into actual,src from private.far001_report_line_cost(item);
    if actual is distinct from expected then raise exception 'Wrong report cost: %',scenario; end if;
    if expected is null and src is distinct from 'missing' then raise exception 'Unknown classified as known'; end if;
    if expected is not null and (200-actual) is distinct from (200-expected) then raise exception 'Wrong profit'; end if;
    item.quantity := 3;
    select cogs into actual from private.far001_report_line_cost(item);
    if actual is not null then raise exception 'Quantity mismatch accepted'; end if;
    perform private.record_pos_inventory_movement(tenant,'vi',batch,sale,key,'sale_out',2,2,0,2,0,
      nullif(cost,0),null,'sale',null,null,null,null,key||'-out','{}');
    if (select count(*) from public.pos_inventory_movements where license_id=tenant and idempotency_key=key||'-out') <> 1
    then raise exception 'Duplicate sale movement'; end if;
  end loop;
  if private.far_cost_receipt_evidence_v1(0,'{}','Supplier')->>'state' is distinct from 'unknown'
  then raise exception 'Legacy zero accepted'; end if;
  if has_function_privilege('anon','private.far_cost_receipt_evidence_v1(numeric,jsonb,text)','execute')
  then raise exception 'Private evidence helper exposed'; end if;
end;
$test$;
rollback;
