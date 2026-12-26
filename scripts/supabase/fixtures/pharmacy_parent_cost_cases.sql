-- Disposable FAR-001 database. Use the actual receipt, movement and projection functions.
begin;
insert into public.pos_products(id,license_id,is_active,track_stock,metadata,batch_management,expiration_mode,stock,cost,server_version)
select 'd04',license_id,true,true,metadata,batch_management,expiration_mode,0,80,1
from public.pos_products where id='vi';
insert into public.pos_product_batches
  (license_id,product_id,id,manufacturer_batch_id,expiry_date,stock,committed_stock,
   is_active,status,active_stock_status,track_stock,attributes,server_version)
select license_id,id,'d04-a','A','2099-01-01',0,0,false,'inactive',0,false,'null',1
from public.pos_products where id='d04';

create function pg_temp.receive_d04(key text, lot text, amount numeric, cost numeric, state text, target text default null)
returns jsonb language sql as $$
  select public.pos_receive_pharmacy_inventory_v1(
    '00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','allowed',
    p_product_id=>'d04',p_batch_id=>target,p_quantity=>amount,p_base_quantity=>amount,p_unit_cost=>cost,
    p_supplier=>'Supplier',p_manufacturer_batch_id=>case when target is null then lot end,
    p_expiry_date=>case when target is null then '2099-01-01'::timestamptz end,
    p_occurred_at=>'2026-11-18T00:00Z',p_idempotency_key=>key,
    p_metadata=>jsonb_build_object('pharmacyReceipt',jsonb_build_object(
      'version',1,'supplier','Supplier','documentType','factura','documentReference',key,
      'receivedAt','2026-11-18T00:00Z','manufacturerBatchId',lot,'expiryDate','2099-01-01'),
      'farCostRequestV1',jsonb_build_object('state',state,'reason','Documented donation')));
$$;

do $$
declare
  tenant uuid := '00000000-0000-0000-0000-000000000001';
  r jsonb;
  p public.pos_products;
  attr jsonb;
begin
  for i in 1..2 loop
    r := pg_temp.receive_d04('d04-first','A',3,90,'positive','d04-a');
    if (r#>>'{product,cost}')::numeric is distinct from 90 or r#>>'{batch,id}' is distinct from 'd04-a'
       or (r#>>'{product,stock}')::numeric is distinct from 3 then raise exception '0 to 3 %',r; end if;
  end loop;
  update public.pos_product_batches set attributes='null',committed_stock=1 where id='d04-a';
  update public.pos_products set cost=80 where id='d04';
  for i in 1..2 loop
    r := pg_temp.receive_d04('d04-second','B',2,70,'positive');
    if (r#>>'{product,cost}')::numeric is distinct from 82 or (r#>>'{product,stock}')::numeric is distinct from 5
       then raise exception 'Multilot receipt %',r; end if;
  end loop;
  if (select count(*) from public.pos_inventory_movements where product_id='d04') <> 2
    or not exists (select from public.pos_inventory_movements where idempotency_key='d04-second'
      and previous_stock=3 and new_stock=5 and total_cost=140) then raise exception 'Movement mismatch'; end if;

  foreach attr in array array[null,'null','{}','{"pao":"12M"}']::jsonb[] loop
    update public.pos_products set cost=80 where id='d04';
    update public.pos_product_batches set attributes=attr where id='d04-a';
    p := private.recalculate_pos_product_projection(tenant,'d04');
    if (p.stock,p.committed_stock,p.cost) is distinct from (5::numeric,1::numeric,82::numeric)
       then raise exception 'Wrong projection for %',attr; end if;
  end loop;
end $$;
set constraints all immediate;

savepoint complete;
update public.pos_products set cost=80,metadata='{"rubro_context":"apparel"}' where id='d04';
update public.pos_product_batches set attributes='{"talla":"M","color":"Azul"}' where id='d04-a';
do $$
declare p public.pos_products;
begin
  p := private.recalculate_pos_product_projection('00000000-0000-0000-0000-000000000001','d04');
  if p.cost is distinct from 80 then raise exception 'Apparel parent cost changed'; end if;
  update public.pos_products set metadata='{"configuration":{"type":"variant_parent"}}' where id='d04';
  update public.pos_product_batches set attributes='{}' where id='d04-a';
  p := private.recalculate_pos_product_projection(p.license_id,p.id);
  if p.cost is distinct from 80 then raise exception 'Explicit variant cost changed'; end if;
end $$;
rollback to complete;
set constraints all deferred;
do $$
declare r jsonb;
begin
  r := pg_temp.receive_d04('d04-zero','C',5,0,'zero_confirmed');
  if (r#>>'{product,cost}')::numeric is distinct from 41 then raise exception 'Confirmed zero %',r; end if;
  r := pg_temp.receive_d04('d04-unknown','A',1,null,'unknown','d04-a');
  if (r#>>'{product,cost}')::numeric is distinct from 41 or (r#>>'{product,stock}')::numeric is distinct from 11
    then raise exception 'Unknown must preserve parent %',r; end if;
end $$;
set constraints all immediate;
rollback to complete;
-- A positive operational value without matching ledger coverage is insufficient.
update public.pos_inventory_movements set total_cost=null where idempotency_key='d04-first';
update public.pos_products set cost=80 where id='d04';
do $$
declare p public.pos_products;
begin
  p := private.recalculate_pos_product_projection('00000000-0000-0000-0000-000000000001','d04');
  if p.cost is distinct from 80 then raise exception 'Incomplete evidence accepted'; end if;
end $$;
rollback;
