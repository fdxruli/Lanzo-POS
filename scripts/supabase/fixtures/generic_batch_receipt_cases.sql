alter table public.pos_sync_events add column change_seq bigint;
-- Only rate limiting is stubbed between the real public guard and inner writer.
create function public.pos_upsert_product_batch_legacy_r2d(text,text,text,text,jsonb,integer,text)
returns jsonb language sql as $$
  select public.pos_upsert_product_batch_unlimited($1,$2,$3,$4,$5,$6,$7)
$$;
create table public.pos_sync_conflicts (
  license_id uuid, entity_type text, entity_id text, conflict_type text,
  local_payload jsonb, server_payload jsonb, actor_device_id uuid, actor_staff_user_id uuid,
  resolution_status text default 'pending'
);

insert into public.pos_products(id,license_id,is_active,track_stock,metadata,batch_management,expiration_mode,stock,cost,server_version,price)
select 'generic',license_id,true,true,'{"pharmacy":{"kind":"other"}}',batch_management,'STRICT',0,80,1,125
from public.pos_products where id='vi';

create function public.generic_receive(key text,target text,amount numeric,cost numeric,lot text,expiry timestamptz default '2099-01-01')
returns jsonb language sql as $$
 select public.pos_add_inventory_entry('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','allowed',
   p_product_id=>'generic',p_batch_id=>target,p_quantity=>amount,p_base_quantity=>amount,p_unit_cost=>cost,
   p_manufacturer_batch_id=>lot,p_expiry_date=>expiry,p_idempotency_key=>key,
   p_metadata=>'{"farCostRequestV1":{"state":"positive"}}');
$$;

do $$
declare
  identity_payload jsonb := '{"id":"generic-a","productId":"generic","manufacturerBatchId":"A","expiryDate":"2099-01-01","isActive":false,"status":"inactive","trackStock":false,"stock":0}';
  r jsonb;
  replay jsonb;
  legacy jsonb;
  tenant constant text := '00000000-0000-0000-0000-000000000001';
  device constant text := '00000000-0000-0000-0000-000000000002';
begin
  r := public.pos_upsert_product_batch(tenant,device,'allowed',p_batch=>identity_payload,p_idempotency_key=>'generic-edit-0');
  if r->>'success' is distinct from 'true' then raise exception 'identity %',r; end if;

  -- A disconnected device can send either an old creation or a stale edit.
  for i in 1..2 loop
    legacy := identity_payload || jsonb_build_object('stock',3,'cost',90,
      'id',case when i=1 then 'generic-a' else 'legacy-new' end,
      'metadata',jsonb_build_object('cashMovementId','existing-cash-reference'));
    r := public.pos_upsert_product_batch(tenant,device,'allowed',null,legacy,99,'legacy-'||i);
    replay := public.pos_upsert_product_batch(tenant,device,'allowed',null,legacy,99,'legacy-'||i);
    if replay is distinct from r or r->>'success' is distinct from 'false'
       or r->>'code' is distinct from 'VERSION_CONFLICT'
       or r->>'reason' is distinct from 'PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT'
       or r->>'idempotency_key' is distinct from ('legacy-'||i)
       or (select count(*) from public.pos_sync_conflicts where license_id=tenant::uuid
         and actor_device_id=device::uuid and entity_id=legacy->>'id' and resolution_status='pending'
         and conflict_type=r->>'reason' and local_payload->'batch'=legacy
         and local_payload->>'expectedVersion'='99' and local_payload->>'idempotencyKey'='legacy-'||i
         and server_payload->>'stock'='0')<>1 then raise exception 'lost legacy request %',r; end if;
  end loop;
  if (select count(*) from public.pos_sync_conflicts)<>2
     or exists(select from public.pos_inventory_movements where product_id='generic')
     or exists(select from public.pos_product_batches where product_id='generic' and (stock<>0 or id='legacy-new'))
     or (select stock from public.pos_products where id='generic') is distinct from 0 then
    raise exception 'legacy upsert changed inventory or duplicated conflict';
  end if;
  begin
    perform public.generic_receive('expired',null,1,90,'X','2000-01-01');
    raise exception 'expired accepted';
  exception when raise_exception then if sqlerrm<>'PHARMACY_EXPIRED_BATCH' then raise; end if; end;
  begin
    perform public.generic_receive('conflict',null,1,90,' a ','2098-01-01');
    raise exception 'contradiction accepted';
  exception when raise_exception then if sqlerrm<>'BATCH_EXPIRY_CONFLICT' then raise; end if; end;
  for i in 1..2 loop
    r := public.generic_receive('gen-first','generic-a',3,90,null,null);
    if r#>>'{batch,id}' is distinct from 'generic-a' or r#>>'{batch,stock}' is distinct from '3'
      or r#>>'{batch,track_stock}' is distinct from 'true' then raise exception 'first %',r; end if;
  end loop;
  r := public.generic_receive('gen-second','generic-a',2,90,null,null);
  if r#>>'{batch,stock}' is distinct from '5' then raise exception 'second %',r; end if;
  -- Even when stock has since risen above the proposed balance, the old
  -- idempotency key cannot become a decrement or a second purchase.
  select local_payload->'batch' into legacy from public.pos_sync_conflicts where entity_id='generic-a';
  replay := public.pos_upsert_product_batch(tenant,device,'allowed',null,legacy,99,'legacy-1');
  if replay->>'reason' is distinct from 'PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT'
     or (select count(*) from public.pos_sync_conflicts)<>2 then raise exception 'late retry %',replay; end if;
  r := public.generic_receive('gen-third',null,2,70,'B');
  if (r#>>'{product,cost}')::numeric is distinct from 84.2857 or (r#>>'{product,stock}')::numeric is distinct from 7
    or (select count(*) from public.pos_inventory_movements where product_id='generic') <> 3
    then raise exception 'projection %',r; end if;
end;
$$;

do $$
declare
  tenant uuid := '00000000-0000-0000-0000-000000000001';
  today date := private.pos_cad_business_date(tenant);
  r jsonb;
begin
  r := public.generic_receive('today',null,1,90,'TODAY',today::timestamp at time zone 'UTC');
  if r->>'success' is distinct from 'true' then raise exception 'today %',r; end if;
  update public.pos_product_batches set expiry_date=(today-1)::timestamp at time zone 'UTC' where id='generic-a';
  begin
    perform public.generic_receive('stale','generic-a',1,90,null,'2099-01-01');
    raise exception 'expired selected identity accepted';
  exception when raise_exception then if sqlerrm<>'PHARMACY_EXPIRED_BATCH' then raise; end if; end;
  update public.pos_product_batches set status='archived',is_active=false where id='generic-a';
  begin
    perform public.generic_receive('archived',null,1,90,'a');
    raise exception 'recreated archived identity';
  exception when raise_exception then if sqlerrm<>'PHARMACY_ARCHIVED_BATCH_EXISTS' then raise; end if; end;
end;
$$;
