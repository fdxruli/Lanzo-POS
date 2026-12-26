begin;
insert into public.pos_product_batches
  (license_id, product_id, id, manufacturer_batch_id, expiry_date, stock, committed_stock,
   is_active, status, active_stock_status, track_stock, attributes, server_version)
values ('00000000-0000-0000-0000-000000000001','vi','empty','M10','2099-01-01',
        0,0,false,'inactive',0,false,'null',1);

select private.far001_expect_error(
  $q$update public.pos_product_batches set is_active=true,status='active' where id='empty'$q$,
  'PHARMACY_ARCHIVED_BATCH_EXISTS');
update public.pos_product_batches set status='archived' where id='empty';
select private.far001_expect_error(
  $q$select public.far001_test_receipt('archived-empty','empty',3,lot=>'M10')$q$, 'BATCH_NOT_FOUND');
update public.pos_product_batches set status='inactive',committed_stock=1 where id='empty';
select private.far001_expect_error(
  $q$select public.far001_test_receipt('blocked','empty',3,lot=>'M10')$q$, 'BATCH_NOT_FOUND');
update public.pos_product_batches set committed_stock=0,expiry_date='2000-01-01' where id='empty';
select private.far001_expect_error(
  $q$select public.far001_test_receipt('expired','empty',3,lot=>'M10')$q$, 'BATCH_NOT_FOUND');
update public.pos_product_batches set expiry_date='2099-01-01' where id='empty';
select private.far001_expect_error(
  $q$select public.far001_test_receipt('missing','empty',3,lot=>'M10',document=>'')$q$,
  'PHARMACY_PROVENANCE_REQUIRED');

do $$
declare
  result jsonb;
  attr jsonb;
  n integer := 0;
  initial numeric;
begin
  foreach attr in array array[null,'{}','{"pao":"12M"}','null']::jsonb[] loop
    n := n+1;
    update public.pos_product_batches set attributes=attr where id='empty';
    result := public.far001_test_receipt('direct-'||n,lot=>'DIRECT-'||n);
    if result->>'success' is distinct from 'true' then raise exception 'Direct %',result; end if;
  end loop;
  select stock into strict initial from public.pos_products where id='vi';
  for n in 1..2 loop
    result := public.far001_test_receipt('first-empty','empty',3,lot=>'M10');
    if result->>'success' is distinct from 'true'
       or (result#>>'{product,stock}')::numeric is distinct from initial+3
       or not exists (select from public.pos_product_batches where id='empty' and stock=3
         and manufacturer_batch_id='M10' and expiry_date='2099-01-01' and is_active
         and status='active' and track_stock and committed_stock=0 and attributes is null)
    then raise exception 'Activation/replay %',result; end if;
  end loop;
  if (select count(*) from public.pos_inventory_movements where batch_id='empty') <> 1
    or not exists (select from public.pos_inventory_movements where batch_id='empty'
      and previous_batch_stock=0 and new_batch_stock=3 and metadata#>>'{pharmacyReceipt,documentReference}'='QA-001')
  then raise exception 'Incorrect movement'; end if;
  result := public.far001_test_receipt('second-empty','empty',2,lot=>'M10');
  if (result#>>'{batch,stock}')::numeric is distinct from 5 then raise exception 'Restock %',result; end if;
end $$;
-- Exercise the non-pharmacy entry point with a persisted Apparel parent.
update public.pos_products set batch_management='{"enabled":true}',metadata='{"rubro_context":"apparel"}'
where id='general';
insert into public.pos_product_batches
  (license_id,product_id,id,attributes,stock,committed_stock,is_active,status,track_stock,server_version)
select license_id,id,'shirt','{"talla":"M","color":"Azul"}',0,0,true,'active',true,1
from public.pos_products where id='general';
insert into public.pos_product_batches (license_id,product_id,id,attributes)
select license_id,id,'pao','{"pao":"12M"}' from public.pos_products where id='general';
do $$
declare
  result jsonb;
  target text;
begin
  foreach target in array array[null,'empty','pao','shirt'] loop
    result := public.pos_add_inventory_entry(
      '00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','allowed',
      p_product_id=>'general',p_batch_id=>target,p_quantity=>1,p_base_quantity=>1,
      p_idempotency_key=>'apparel-'||coalesce(target,'none'));
    if (target is null and result->>'code' is distinct from 'VARIANT_REQUIRED')
       or (target='empty' and result->>'code' is distinct from 'BATCH_PRODUCT_MISMATCH')
       or (target='pao' and result->>'code' is distinct from 'VARIANT_NOT_FOUND')
       or (target='shirt' and result->>'success' is distinct from 'true')
    then raise exception 'Apparel %',result; end if;
  end loop;
end $$;
set constraints all immediate;
rollback;
