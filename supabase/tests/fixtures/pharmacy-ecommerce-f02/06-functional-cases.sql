create temp table f02_case_results (
  case_id text primary key,
  title text not null,
  details jsonb not null default '{}'::jsonb
);

create function pg_temp.f02_assert(
  p_case_id text,
  p_title text,
  p_condition boolean,
  p_details jsonb default '{}'::jsonb
)
returns void
language plpgsql
as $assert$
begin
  if p_condition is distinct from true then
    raise exception 'PHARMACY_F02_CASE_FAIL [%] % details=%', p_case_id, p_title, p_details;
  end if;
  insert into pg_temp.f02_case_results(case_id,title,details)
  values (p_case_id,p_title,coalesce(p_details,'{}'::jsonb));
  raise notice 'PHARMACY_F02_CASE_PASS [%] %',p_case_id,p_title;
end;
$assert$;

create function pg_temp.f02_projection(
  p_published_id uuid,
  p_local_ref text,
  p_source_revision text,
  p_source_state text,
  p_source_available boolean,
  p_stock_snapshot numeric,
  p_name text,
  p_price numeric,
  p_pharmacy_details jsonb,
  p_pharmacy_revision jsonb,
  p_include_pharmacy_details boolean,
  p_include_pharmacy_revision boolean
)
returns jsonb
language sql
immutable
as $projection$
  select jsonb_build_object(
    'publishedProductId',p_published_id,
    'localProductRef',p_local_ref,
    'sourceRevision',p_source_revision,
    'sourceState',p_source_state,
    'sourceAvailable',p_source_available,
    'stockSnapshot',p_stock_snapshot,
    'fields',jsonb_build_object('name',p_name,'price',p_price),
    'configuration',null,
    'configurationSourceRevision',null,
    'publicConfigurationMode','compatible',
    'wholesaleEnabled',false,
    'wholesaleTiers','[]'::jsonb
  )
  || case when p_include_pharmacy_details
       then jsonb_build_object('pharmacyDetails',p_pharmacy_details) else '{}'::jsonb end
  || case when p_include_pharmacy_revision
       then jsonb_build_object('pharmacySourceRevision',p_pharmacy_revision) else '{}'::jsonb end
$projection$;

-- The only synthetic records are QA tenants, credentials, entitlement rows and catalog data.
insert into private.ecommerce_f02_fixture_entitlements(license_id,effective_features) values
  ('00000000-0000-0000-0000-000000000001','{"ecommerce_cloud_catalog_source":true,"ecommerce_stock_visibility":true}'),
  ('00000000-0000-0000-0000-000000000002','{"ecommerce_cloud_catalog_source":true,"ecommerce_stock_visibility":true}');
insert into private.ecommerce_f02_fixture_auth(license_key,license_id,device_fingerprint,security_token,staff_session_token) values
  ('qa-license-a','00000000-0000-0000-0000-000000000001','qa-device-a','qa-security-a','qa-staff-a'),
  ('qa-license-b','00000000-0000-0000-0000-000000000002','qa-device-b','qa-security-b','qa-staff-b');
insert into public.business_profiles(license_id,business_name,business_type) values
  ('00000000-0000-0000-0000-000000000001','QA Pharmacy',array['farmacia'::public.business_category]),
  ('00000000-0000-0000-0000-000000000002','QA Grocery',array['abarrotes'::public.business_category]);
insert into public.ecommerce_portals(id,license_id,slug,name,status,catalog_revision) values
  ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','qa-pharmacy','QA Pharmacy','published',1),
  ('10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000002','qa-grocery','QA Grocery','published',1);

insert into public.pos_laboratories(id,license_id,name,name_key,server_version) values
  ('lab-alpha','00000000-0000-0000-0000-000000000001','Lab Alpha','lab alpha',2),
  ('lab-manual','00000000-0000-0000-0000-000000000001','Lab Manual','lab manual',1),
  ('lab-rename','00000000-0000-0000-0000-000000000001','Lab Before','lab before',2),
  ('lab-low','00000000-0000-0000-0000-000000000001','Lab Low','lab low',2),
  ('lab-old','00000000-0000-0000-0000-000000000001','Lab Old','lab old',1),
  ('lab-new','00000000-0000-0000-0000-000000000001','Lab New','lab new',2),
  ('lab-stale','00000000-0000-0000-0000-000000000001','Lab Stale','lab stale',1),
  ('lab-conflict','00000000-0000-0000-0000-000000000001','Lab Conflict','lab conflict',1),
  ('lab-rejected','00000000-0000-0000-0000-000000000001','Lab Rejected','lab rejected',1),
  ('lab-inactive','00000000-0000-0000-0000-000000000001','Lab Inactive','lab inactive',1),
  ('lab-old-v2','00000000-0000-0000-0000-000000000001','Lab Old V2','lab old v2',1),
  ('lab-old-v3','00000000-0000-0000-0000-000000000001','Lab Old V3','lab old v3',1),
  ('lab-session','00000000-0000-0000-0000-000000000001','Lab Session','lab session',1),
  ('lab-idem','00000000-0000-0000-0000-000000000001','Lab Idem','lab idem',4);

insert into public.pos_products(
  id,license_id,name,name_key,price,stock,track_stock,is_active,server_version,
  laboratory,laboratory_id,expiration_mode,batch_management,modifiers
) values
  ('med-stock','00000000-0000-0000-0000-000000000001','Stock Medicine','stock medicine',100,10,false,true,20,'Lab Alpha','lab-alpha','NONE',null,'[]'),
  ('med-manual','00000000-0000-0000-0000-000000000001','Manual Medicine','manual medicine',80,7,false,true,15,'Lab Manual','lab-manual','NONE',null,'[]'),
  ('med-legacy','00000000-0000-0000-0000-000000000001','Legacy Medicine','legacy medicine',95,6,false,true,7,'Lab Alpha','lab-alpha','NONE',null,'[]'),
  ('med-rename','00000000-0000-0000-0000-000000000001','Rename Medicine','rename medicine',200,3,false,true,40,'Lab Before','lab-rename','NONE',null,'[]'),
  ('med-lab-order','00000000-0000-0000-0000-000000000001','Lab Order Medicine','lab order medicine',125,5,true,true,50,'Lab Low','lab-low','STRICT','{"enabled":true}','[]'),
  ('med-replace','00000000-0000-0000-0000-000000000001','Replace Medicine','replace medicine',175,5,true,true,30,'Lab Old','lab-old','STRICT','{"enabled":true}','[]'),
  ('med-stale','00000000-0000-0000-0000-000000000001','Stale Medicine','stale medicine',70,4,false,true,26,'Lab Stale','lab-stale','NONE',null,'[]'),
  ('med-conflict','00000000-0000-0000-0000-000000000001','Conflict Medicine','conflict medicine',71,4,false,true,30,'Lab Conflict','lab-conflict','NONE',null,'[]'),
  ('med-rejected','00000000-0000-0000-0000-000000000001','Rejected Medicine','rejected medicine',72,4,false,true,41,'Lab Rejected','lab-rejected','NONE',null,'[]'),
  ('med-inactive','00000000-0000-0000-0000-000000000001','Inactive Medicine','inactive medicine',73,5,false,false,60,'Lab Inactive','lab-inactive','NONE',null,'[]'),
  ('med-old-v2','00000000-0000-0000-0000-000000000001','Old V2 Medicine','old v2 medicine',74,4,false,true,70,'Lab Old V2','lab-old-v2','NONE',null,'[]'),
  ('med-old-v3','00000000-0000-0000-0000-000000000001','Old V3 Medicine','old v3 medicine',75,4,false,true,71,'Lab Old V3','lab-old-v3','NONE',null,'[]'),
  ('med-session','00000000-0000-0000-0000-000000000001','Session Medicine','session medicine',76,4,false,true,90,'Lab Session','lab-session','NONE',null,'[]'),
  ('med-idem','00000000-0000-0000-0000-000000000001','Idempotency Medicine','idempotency medicine',77,4,false,true,80,'Lab Idem','lab-idem','NONE',null,'[]'),
  ('grocery-source','00000000-0000-0000-0000-000000000002','Grocery Source','grocery source',40,4,false,true,9,null,null,'NONE',null,'[]'),
  ('tenant-b-source','00000000-0000-0000-0000-000000000002','Tenant B Source','tenant b source',55,5,false,true,10,null,null,'NONE',null,'[]');

insert into public.pos_product_batches(id,license_id,product_id,stock,committed_stock,track_stock,is_active,status,expiry_date,server_version) values
  ('batch-low-revision','00000000-0000-0000-0000-000000000001','med-lab-order',20,0,true,true,'active','2030-01-01T00:00:00Z',100),
  ('batch-replace-revision','00000000-0000-0000-0000-000000000001','med-replace',20,0,true,true,'active','2030-01-01T00:00:00Z',100);

insert into public.ecommerce_published_products(
  id,portal_id,license_id,local_product_ref,public_name,public_description,category_name,price,
  is_published,is_available,manual_available,source_available,source_state,sync_status,
  stock_snapshot,track_stock,stock_mode,pharmacy_details,sync_config,
  source_revision,source_revision_kind,source_revision_order,source_payload_hash
) values
  ('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-stock','Stock Medicine','desc','Medicines',100,true,true,true,true,'manual','manual',10,false,'hidden','{"laboratory":"Lab Alpha","activeSubstance":"A"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-manual','Manual Display Name','desc','Medicines',75,true,true,true,true,'manual','manual',7,false,'hidden','{"laboratory":"Lab Manual","activeSubstance":"M"}','{"name":"manual","description":"manual","category":"manual","price":"manual","image":"manual"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000003','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-legacy','Legacy Display','desc','Medicines',95,true,true,true,true,'manual','manual',6,false,'hidden','{"laboratory":"Lab Alpha","activeSubstance":"L"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}','timestamp:1893456000000','timestamp',1893456000000,'legacy-timestamp-hash'),
  ('20000000-0000-0000-0000-000000000004','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-rename','Rename Display','desc','Medicines',200,true,true,true,true,'manual','manual',3,false,'hidden','{"laboratory":"Lab Before","activeSubstance":"R"}','{"name":"manual","description":"manual","category":"manual","price":"manual","image":"manual"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000005','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-lab-order','Lab Order Display','desc','Medicines',125,true,true,true,true,'manual','manual',5,true,'status','{"laboratory":"Lab Low","activeSubstance":"O"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000006','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-replace','Replace Display','desc','Medicines',175,true,true,true,true,'manual','manual',5,true,'status','{"laboratory":"Lab Old","activeSubstance":"P"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000007','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-stale','Stale Display','desc','Medicines',70,true,true,true,true,'in_stock','synced',4,false,'hidden','{"laboratory":"Lab Stale","activeSubstance":"S"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}','version:25','version',25,'stale-baseline'),
  ('20000000-0000-0000-0000-000000000008','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-conflict','Conflict Display','desc','Medicines',71,true,true,true,true,'in_stock','synced',4,false,'hidden','{"laboratory":"Lab Conflict","activeSubstance":"C"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}','version:30','version',30,'conflict-baseline'),
  ('20000000-0000-0000-0000-000000000009','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-rejected','Rejected Display','desc','Medicines',72,true,true,true,true,'in_stock','synced',4,false,'hidden','{"laboratory":"Lab Rejected","activeSubstance":"J"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000010','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-inactive','Inactive Display','desc','Medicines',73,true,true,true,true,'in_stock','synced',5,false,'hidden','{"laboratory":"Lab Inactive","activeSubstance":"I"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000011','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-missing','Missing Display','desc','Medicines',78,true,true,true,true,'manual','manual',5,false,'hidden','{"laboratory":"Lab Alpha","activeSubstance":"X"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000012','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-old-v2','Old V2 Display','desc','Medicines',74,true,true,true,true,'manual','manual',4,false,'hidden','{"laboratory":"Lab Old V2","activeSubstance":"V2"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000013','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-old-v3','Old V3 Display','desc','Medicines',75,true,true,true,true,'manual','manual',4,false,'hidden','{"laboratory":"Lab Old V3","activeSubstance":"V3"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000014','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-session','Session Display','desc','Medicines',76,true,true,true,true,'manual','manual',4,false,'hidden','{"laboratory":"Lab Session","activeSubstance":"Q"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}','timestamp:1893456000000','timestamp',1893456000000,'session-legacy-hash'),
  ('20000000-0000-0000-0000-000000000015','10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','med-idem','Idempotency Display','desc','Medicines',77,true,true,true,true,'manual','manual',4,false,'hidden','{"laboratory":"Lab Idem","activeSubstance":"A0"}','{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000016','10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000002','grocery-source','Grocery Display','desc','Groceries',40,true,true,true,true,'manual','manual',4,false,'hidden',null,'{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null),
  ('20000000-0000-0000-0000-000000000017','10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000002','tenant-b-source','Tenant B Display','desc','Groceries',55,true,true,true,true,'manual','manual',5,false,'hidden',null,'{"name":"source","description":"source","category":"source","price":"source","image":"source"}',null,null,null,null);

update public.ecommerce_portals set catalog_revision=1;
-- Match the deployed trigger name/events; its function body is the captured
-- production ecommerce_bump_catalog_revision_on_product_change helper.
create trigger trg_ecommerce_published_products_catalog_revision
after insert or update or delete on public.ecommerce_published_products
for each row execute function private.ecommerce_bump_catalog_revision_on_product_change();

do $case01$
declare
  v_definition text;
begin
  if split_part(current_setting('server_version'), ' ', 1) <> '17.6' then
    raise exception 'PHARMACY_F02_EXPECTED_POSTGRES_17_6_GOT_%',current_setting('server_version');
  end if;
  if to_regprocedure('public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)') is null
     or to_regprocedure('public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)') is null
     or to_regprocedure('public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)') is null
     or has_function_privilege('anon','public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE')
     or not has_function_privilege('anon','public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE')
     or not has_function_privilege('service_role','public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE') then
    raise exception 'PHARMACY_F02_POST_MIGRATION_SIGNATURE_OR_ACL_MISMATCH';
  end if;
  if has_function_privilege('anon','private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)'::regprocedure,'EXECUTE')
     or has_function_privilege('service_role','private.ecommerce_f02_product_revision_is_current_v1(uuid,uuid,jsonb)'::regprocedure,'EXECUTE')
     or has_function_privilege('anon','private.ecommerce_f02_set_pharmacy_sync_result_v1(jsonb,uuid,boolean,text)'::regprocedure,'EXECUTE') then
    raise exception 'PHARMACY_F02_INTERNAL_HELPER_ACL_EXPOSED';
  end if;
  v_definition := pg_get_functiondef('private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure);
  if strpos(v_definition, '''pharmacy'', p_product.pharmacy_details') = 0 then
    raise exception 'PHARMACY_F02_PUBLIC_SIGNATURE_OMITS_DETAILS';
  end if;
end;
$case01$;
select pg_temp.f02_assert('01','Candidate migration applied on PostgreSQL 17.6; signatures and production grants preserved',true,
  jsonb_build_object('server_version',current_setting('server_version')));

do $case02$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000003','med-legacy','version:7','in_stock',true,4,'Legacy Current',96,
    '{"laboratory":"Lab Alpha","activeSubstance":"L"}'::jsonb,
    '{"productRevision":"version:7","laboratoryId":"lab-alpha","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-legacy-timestamp',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000003';
  perform pg_temp.f02_assert('02','Legacy timestamp order reconciles to current product revision and preserves authorized commerce',
    coalesce((v_result->>'success')::boolean,false)
    and v_product.source_revision='version:7' and v_product.price=96 and v_product.stock_snapshot=4
    and v_product.pharmacy_details->>'laboratory'='Lab Alpha'
    and v_result#>>'{results,0,pharmacyDetailsSynchronized}'='true'
    and v_result#>>'{results,0,pharmacyDetailsStatus}'='synced',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case02$;

do $case03$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000001','med-stock','version:20','in_stock',true,7,'Stock Medicine Updated',120,
    '{"laboratory":"Lab Alpha","activeSubstance":"A updated"}'::jsonb,
    '{"productRevision":"version:20","laboratoryId":"lab-alpha","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-stock-price-source',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000001';
  perform pg_temp.f02_assert('03','Ordinary pharmacy stock, availability, source price and name are projected from the current authorized source',
    coalesce((v_result->>'success')::boolean,false) and v_product.price=120 and v_product.stock_snapshot=7
      and v_product.source_available and v_product.public_name='Stock Medicine Updated'
      and v_product.pharmacy_details->>'activeSubstance'='A updated',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case03$;

do $case04$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000002','med-manual','version:15','in_stock',true,4,'Source Name Must Not Replace Manual',90,
    '{"laboratory":"Lab Manual","activeSubstance":"M updated"}'::jsonb,
    '{"productRevision":"version:15","laboratoryId":"lab-manual","laboratoryRevision":"version:1"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-price-manual',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000002';
  perform pg_temp.f02_assert('04','Manual price and name policies survive ordinary pharmacy synchronization',
    coalesce((v_result->>'success')::boolean,false) and v_product.price=75
      and v_product.public_name='Manual Display Name' and v_product.stock_snapshot=4
      and v_product.pharmacy_details->>'activeSubstance'='M updated',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case04$;

do $case05$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  update public.pos_laboratories set name='Lab After',name_key='lab after',server_version=3,updated_at=now()
  where license_id='00000000-0000-0000-0000-000000000001' and id='lab-rename';
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000004','med-rename','version:40','in_stock',true,3,'Unrequested Commercial Name',999,
    '{"laboratory":"Lab After","activeSubstance":"R updated"}'::jsonb,
    '{"productRevision":"version:40","laboratoryId":"lab-rename","laboratoryRevision":"version:3"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-lab-rename-only',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000004';
  perform pg_temp.f02_assert('05','Laboratory rename updates pharmacy details without replacing manual commercial fields',
    coalesce((v_result->>'success')::boolean,false) and v_product.price=200
      and v_product.public_name='Rename Display' and v_product.stock_snapshot=3
      and v_product.pharmacy_details->>'laboratory'='Lab After',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case05$;

do $case06$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb; v_batch_version integer;
begin
  select server_version into v_batch_version from public.pos_product_batches where id='batch-low-revision';
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000005','med-lab-order','version:50','in_stock',true,6,'Lab Order Current',135,
    '{"laboratory":"Lab Low","activeSubstance":"O updated"}'::jsonb,
    '{"productRevision":"version:50","laboratoryId":"lab-low","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-lab-lower-version',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000005';
  perform pg_temp.f02_assert('06','Lower laboratory revision is independent of product and lot revisions',
    v_batch_version=100 and coalesce((v_result->>'success')::boolean,false)
      and v_product.source_revision='version:50' and v_product.price=135 and v_product.stock_snapshot=6
      and v_product.pharmacy_details->>'laboratory'='Lab Low'
      and v_result#>>'{results,0,pharmacyDetailsSynchronized}'='true',
    jsonb_build_object('batchVersion',v_batch_version,'response',v_result,'persisted',to_jsonb(v_product)));
end;
$case06$;

do $case07$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  update public.pos_products set laboratory_id='lab-new',laboratory='Lab New',server_version=31,updated_at=now()
  where license_id='00000000-0000-0000-0000-000000000001' and id='med-replace';
  update public.pos_laboratories set deleted_at=now(),is_active=false
  where license_id='00000000-0000-0000-0000-000000000001' and id='lab-old';
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000006','med-replace','version:31','in_stock',true,8,'Replace Medicine Updated',185,
    '{"laboratory":"Lab New","activeSubstance":"P updated"}'::jsonb,
    '{"productRevision":"version:31","laboratoryId":"lab-new","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-lab-replaced-and-deleted',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000006';
  perform pg_temp.f02_assert('07','Laboratory association replacement and old dependency deletion reconcile the current lab vector',
    coalesce((v_result->>'success')::boolean,false) and v_product.price=185 and v_product.stock_snapshot=8
      and v_product.pharmacy_details->>'laboratory'='Lab New'
      and exists(select 1 from public.pos_products where id='med-replace' and laboratory_id='lab-new')
      and exists(select 1 from public.pos_laboratories where id='lab-old' and deleted_at is not null),
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case07$;

do $case08$
declare v_a jsonb; v_b jsonb; v_replay jsonb; v_projection_a jsonb; v_projection_b jsonb; v_product public.ecommerce_published_products%rowtype;
begin
  update public.pos_products set server_version=81,price=111,stock=4,updated_at=now()
  where license_id='00000000-0000-0000-0000-000000000001' and id='med-idem';
  v_projection_a:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000015','med-idem','version:81','in_stock',true,4,'Idempotency A',111,
    '{"laboratory":"Lab Idem","activeSubstance":"A"}'::jsonb,
    '{"productRevision":"version:81","laboratoryId":"lab-idem","laboratoryRevision":"version:4"}'::jsonb,true,true);
  v_a:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection_a),'f02-idempotency-A-original',null);
  update public.pos_products set server_version=82,price=222,stock=8,updated_at=now()
  where license_id='00000000-0000-0000-0000-000000000001' and id='med-idem';
  v_projection_b:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000015','med-idem','version:82','in_stock',true,8,'Idempotency B',222,
    '{"laboratory":"Lab Idem","activeSubstance":"B"}'::jsonb,
    '{"productRevision":"version:82","laboratoryId":"lab-idem","laboratoryRevision":"version:4"}'::jsonb,true,true);
  v_b:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection_b),'f02-idempotency-B',null);
  v_replay:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection_a),'f02-idempotency-A-original',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000015';
  perform pg_temp.f02_assert('08','A then B then replay A preserves B in commerce and pharmacy while keeping v2 idempotency',
    coalesce((v_a->>'success')::boolean,false) and coalesce((v_b->>'success')::boolean,false)
      and coalesce((v_replay->>'success')::boolean,false) and coalesce((v_replay->>'idempotent')::boolean,false)
      and v_product.price=222 and v_product.stock_snapshot=8 and v_product.pharmacy_details->>'activeSubstance'='B'
      and v_replay#>>'{results,0,pharmacyDetailsSynchronized}'='false'
      and v_replay#>>'{results,0,pharmacyDetailsStatus}'='not_current',
    jsonb_build_object('A',v_a,'B',v_b,'replayA',v_replay,'persisted',to_jsonb(v_product)));
end;
$case08$;

do $case09$
declare v_stale jsonb; v_conflict jsonb; v_rejected jsonb; v_projection jsonb; v_product public.ecommerce_published_products%rowtype;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000007','med-stale','version:24','in_stock',true,1,'Stale Must Not Apply',1,
    '{"laboratory":"Lab Stale","activeSubstance":"stale"}'::jsonb,
    '{"productRevision":"version:26","laboratoryId":"lab-stale","laboratoryRevision":"version:1"}'::jsonb,true,true);
  v_stale:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-stale-product',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000007';
  if not (v_stale#>>'{results,0,status}'='stale' and v_product.price=70 and v_product.stock_snapshot=4
      and v_product.pharmacy_details->>'activeSubstance'='S') then
    raise exception 'PHARMACY_F02_CASE_FAIL [09] stale projection persisted changes response=% persisted=%',v_stale,to_jsonb(v_product);
  end if;

  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000008','med-conflict','version:30','in_stock',true,1,'Conflict Must Not Apply',1,
    '{"laboratory":"Lab Conflict","activeSubstance":"conflict"}'::jsonb,
    '{"productRevision":"version:30","laboratoryId":"lab-conflict","laboratoryRevision":"version:1"}'::jsonb,true,true);
  v_conflict:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-conflicting-projection',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000008';
  if not (v_conflict#>>'{results,0,code}'='ECOMMERCE_CATALOG_SOURCE_CONFLICT' and v_product.price=71
      and v_product.stock_snapshot=4 and v_product.pharmacy_details->>'activeSubstance'='C') then
    raise exception 'PHARMACY_F02_CASE_FAIL [09] conflicting projection persisted changes response=% persisted=%',v_conflict,to_jsonb(v_product);
  end if;

  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000009','med-rejected','not-a-revision','invalid_state',true,1,'Rejected Must Not Apply',1,
    '{"laboratory":"Lab Rejected","activeSubstance":"rejected"}'::jsonb,
    '{"productRevision":"version:41","laboratoryId":"lab-rejected","laboratoryRevision":"version:1"}'::jsonb,true,true);
  v_rejected:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-rejected-projection',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000009';
  perform pg_temp.f02_assert('09','Stale, conflicting and rejected projections leave persisted commercial and pharmacy values unchanged',
    coalesce((v_rejected->>'success')::boolean,false)=false and v_product.price=72 and v_product.stock_snapshot=4
      and v_product.pharmacy_details->>'activeSubstance'='J'
      and v_stale#>>'{results,0,status}'='stale'
      and v_conflict#>>'{results,0,code}'='ECOMMERCE_CATALOG_SOURCE_CONFLICT',
    jsonb_build_object('stale',v_stale,'conflict',v_conflict,'rejected',v_rejected,'persistedRejected',to_jsonb(v_product)));
end;
$case09$;

do $case10$
declare v_result jsonb; v_projection jsonb; v_product public.ecommerce_published_products%rowtype;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000017','tenant-b-source','version:10','in_stock',true,0,'Cross Tenant Overwrite',999,
    '{"laboratory":"forbidden","activeSubstance":"forbidden"}'::jsonb,
    '{"productRevision":"version:10","laboratoryId":null,"laboratoryRevision":null}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-cross-tenant',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000017';
  perform pg_temp.f02_assert('10','Caller tenant cannot reconcile another tenant publication or pharmacy details',
    coalesce((v_result->>'success')::boolean,false)=false and v_product.price=55 and v_product.stock_snapshot=5
      and v_product.pharmacy_details is null,
    jsonb_build_object('response',v_result,'persistedTenantB',to_jsonb(v_product)));
end;
$case10$;

do $case11$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000016','grocery-source','version:9','in_stock',true,2,'Grocery Updated',45,
    null,null,false,false);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-b','qa-device-b','qa-security-b','qa-staff-b',jsonb_build_array(v_projection),'f02-non-pharmacy',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000016';
  perform pg_temp.f02_assert('11','Non-pharmacy ordinary catalog synchronization updates commerce and remains outside pharmacy projection',
    coalesce((v_result->>'success')::boolean,false) and v_product.price=45 and v_product.stock_snapshot=2
      and v_product.pharmacy_details is null and v_product.source_revision='version:9',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case11$;

do $case12$
declare v_inactive jsonb; v_missing jsonb; v_projection jsonb; v_product public.ecommerce_published_products%rowtype;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000010','med-inactive','version:60','inactive_source',false,null,'Inactive Medicine',73,
    '{"laboratory":"Lab Inactive","activeSubstance":"must remain"}'::jsonb,
    '{"productRevision":"version:60","laboratoryId":"lab-inactive","laboratoryRevision":"version:1"}'::jsonb,true,true);
  v_inactive:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-inactive-source',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000010';
  if not (coalesce((v_inactive->>'success')::boolean,false) and v_product.source_state='inactive_source'
      and v_product.sync_status='review' and not v_product.is_available and v_product.stock_snapshot=5
      and v_product.pharmacy_details->>'activeSubstance'='I') then
    raise exception 'PHARMACY_F02_CASE_FAIL [12] inactive source rules changed response=% persisted=%',v_inactive,to_jsonb(v_product);
  end if;

  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000011','med-missing','version:1','source_missing',false,null,'Missing Display',78,
    '{"laboratory":"Lab Alpha","activeSubstance":"must remain"}'::jsonb,
    '{"productRevision":"version:1","laboratoryId":"lab-alpha","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_missing:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-missing-source',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000011';
  perform pg_temp.f02_assert('12','Inactive and missing POS sources keep existing review and no-pharmacy-write rules',
    coalesce((v_missing->>'success')::boolean,false) and v_product.source_state='source_missing'
      and v_product.sync_status='review' and v_product.sync_error_code='SOURCE_MISSING'
      and v_product.stock_snapshot=5 and v_product.pharmacy_details->>'activeSubstance'='X'
      and v_inactive#>>'{results,0,status}'='review',
    jsonb_build_object('inactive',v_inactive,'missing',v_missing,'persistedMissing',to_jsonb(v_product)));
end;
$case12$;

do $case13$
declare v_before bigint; v_after bigint; v_signature jsonb;
begin
  select catalog_revision into v_before from public.ecommerce_portals where id='10000000-0000-0000-0000-000000000001';
  update public.ecommerce_published_products
  set pharmacy_details='{"laboratory":"Lab Alpha","activeSubstance":"Public Cache Updated"}'::jsonb
  where id='20000000-0000-0000-0000-000000000001';
  select catalog_revision into v_after from public.ecommerce_portals where id='10000000-0000-0000-0000-000000000001';
  select private.ecommerce_product_public_signature(p) into v_signature
  from public.ecommerce_published_products p where p.id='20000000-0000-0000-0000-000000000001';
  perform pg_temp.f02_assert('13','Pharmacy detail changes enter public JSON signature and increment public catalog revision',
    v_after=v_before+1 and v_signature->'pharmacy'->>'activeSubstance'='Public Cache Updated',
    jsonb_build_object('revisionBefore',v_before,'revisionAfter',v_after,'publicSignature',v_signature));
end;
$case13$;

do $case14$
declare v_v2 jsonb; v_v3 jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000012','med-old-v2','version:70','in_stock',true,6,'Old V2 Current',84,
    null,null,false,false)
    - array['publicConfigurationMode','wholesaleEnabled','wholesaleTiers'];
  v_v2:=public.ecommerce_admin_sync_published_catalog_v2('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-old-v2-no-pharmacy-vector',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000012';
  if not (coalesce((v_v2->>'success')::boolean,false) and v_product.price=84 and v_product.stock_snapshot=6) then
    raise exception 'PHARMACY_F02_CASE_FAIL [14] deployed v2 client compatibility response=% persisted=%',v_v2,to_jsonb(v_product);
  end if;

  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000013','med-old-v3','version:71','in_stock',true,6,'Old V3 Current',85,
    '{"laboratory":"Lab Old V3","activeSubstance":"old client"}'::jsonb,null,true,false);
  v_v3:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-old-v3-no-pharmacy-vector',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000013';
  perform pg_temp.f02_assert('14','Old v2/v3 clients without pharmacySourceRevision still reconcile commerce but cannot write unverified details',
    coalesce((v_v3->>'success')::boolean,false) and v_product.price=85 and v_product.stock_snapshot=6
      and v_product.pharmacy_details->>'activeSubstance'='V3'
      and v_v3#>>'{results,0,pharmacyDetailsSynchronized}'='false'
      and v_v3#>>'{results,0,pharmacyDetailsStatus}'='not_current',
    jsonb_build_object('v2',v_v2,'v3',v_v3,'persistedOldV3',to_jsonb(v_product)));
end;
$case14$;

create temp table f02_session_response(response jsonb);
begin;
insert into pg_temp.f02_session_response(response)
select public.ecommerce_admin_sync_published_catalog_v3(
  'qa-license-a','qa-device-a','qa-security-a','qa-staff-a',
  jsonb_build_array(pg_temp.f02_projection(
    '20000000-0000-0000-0000-000000000014','med-session','version:90','in_stock',true,6,'Session Current',86,
    '{"laboratory":"Lab Session","activeSubstance":"session current"}'::jsonb,
    '{"productRevision":"version:90","laboratoryId":"lab-session","laboratoryRevision":"version:1"}'::jsonb,true,true
  )),
  'f02-session-context-v3',null
);
commit;

do $case15$
declare v_result jsonb; v_direct_v1 jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  select response into v_result from pg_temp.f02_session_response;
  if nullif(current_setting('lanzo.ecommerce_f02_current_product_revisions',true),'') is not null
     or nullif(current_setting('app.ecommerce_persisted_simple_override_sync',true),'') is not null then
    raise exception 'PHARMACY_F02_CASE_FAIL [15] transaction-local context leaked after COMMIT result=%',v_result;
  end if;
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000014','med-session','version:90','in_stock',true,7,'Changed After Commit',87,
    null,null,false,false)
    - array['configuration','configurationSourceRevision','publicConfigurationMode','wholesaleEnabled','wholesaleTiers'];
  v_direct_v1:=public.ecommerce_admin_sync_published_catalog('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',
    jsonb_build_array(v_projection),'f02-session-reuse-v1',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000014';
  perform pg_temp.f02_assert('15','Same PostgreSQL session reads cleared transaction-local revision context and direct v1 does not error or apply conflict',
    coalesce((v_result->>'success')::boolean,false)
      and v_direct_v1#>>'{results,0,code}'='ECOMMERCE_CATALOG_SOURCE_CONFLICT'
      and v_product.price=86 and v_product.stock_snapshot=6,
    jsonb_build_object('v3BeforeCommit',v_result,'v1AfterCommit',v_direct_v1,'persisted',to_jsonb(v_product),
      'revisionContext',current_setting('lanzo.ecommerce_f02_current_product_revisions',true)));
end;
$case15$;

do $case16$
declare v_result jsonb; v_product public.ecommerce_published_products%rowtype; v_projection jsonb;
begin
  update public.pos_laboratories set name='Lab Low Renamed',name_key='lab low renamed',server_version=3,updated_at=now()
  where license_id='00000000-0000-0000-0000-000000000001' and id='lab-low';
  v_projection:=pg_temp.f02_projection('20000000-0000-0000-0000-000000000005','med-lab-order','version:50','in_stock',true,6,'Lab Order Current',135,
    '{"laboratory":"Lab Low","activeSubstance":"O updated"}'::jsonb,
    '{"productRevision":"version:50","laboratoryId":"lab-low","laboratoryRevision":"version:2"}'::jsonb,true,true);
  v_result:=public.ecommerce_admin_sync_published_catalog_v3('qa-license-a','qa-device-a','qa-security-a','qa-staff-a',jsonb_build_array(v_projection),'f02-stale-pharmacy-vector',null);
  select * into v_product from public.ecommerce_published_products where id='20000000-0000-0000-0000-000000000005';
  perform pg_temp.f02_assert('16','A stale laboratory vector reports pharmacy details unsynchronized while preserving accepted commerce and persisted details',
    coalesce((v_result->>'success')::boolean,false) and v_result#>>'{results,0,status}'='idempotent'
      and v_result#>>'{results,0,pharmacyDetailsSynchronized}'='false'
      and v_result#>>'{results,0,pharmacyDetailsStatus}'='not_current'
      and v_product.price=135 and v_product.stock_snapshot=6
      and v_product.pharmacy_details->>'laboratory'='Lab Low',
    jsonb_build_object('response',v_result,'persisted',to_jsonb(v_product)));
end;
$case16$;

-- Compare the migrated laboratory with the current post-F02 Production contract.
-- The v1/v3 functions intentionally differ from their pre-migration snapshots;
-- the migration rewrites them before these effective hashes are checked.
create temp table f02_effective_source_hashes (
  routine text primary key,
  expected_source_md5 text not null,
  actual_source_md5 text,
  metadata_match boolean not null
);

with expected(signature, source_md5, security_definer) as (values
  ('private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)','d2e31d30fb77d54125d1851273e3f955',true),
  ('private.ecommerce_product_public_signature(public.ecommerce_published_products)','33dc2dca789a07bfe6dd3523835d06a9',true),
  ('public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)','692460871f281b6237d7565d061dedf9',true),
  ('public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)','76845d320cdc90ec2b6e1a84549061a6',true),
  ('public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)','c40243653e6caf48d7b39c0f7cc9ed89',true),
  ('private.ecommerce_admin_error(text,text,jsonb)','9c3f15a32f62507e81059bc530a9962c',true),
  ('private.ecommerce_apply_product_configuration_checked(uuid,uuid,jsonb,text,boolean)','9494710df5cfe83db484a4acc230092f',true),
  ('private.ecommerce_apply_wholesale_tiers(uuid,boolean,jsonb)','b6ef3c6430ff2eb4ae6ccccea8f719fe',true),
  ('private.ecommerce_bump_catalog_revision_on_product_change()','afc15728187f4dfa76a93ba5bb703384',true),
  ('private.ecommerce_configuration_error_from_message(text)','4ad7c8b96cbac906d5514f4c369435e5',true),
  ('private.ecommerce_license_feature_bool(uuid,text,boolean)','7f2f4209812244602700acb6af10ae3b',true),
  ('private.ecommerce_parse_source_revision(text)','d695d65c2a570af94b7c747370973bec',true),
  ('private.ecommerce_product_publicly_available(public.ecommerce_published_products)','260368905b1bf7e92b65f5f350fc9384',true),
  ('private.ecommerce_projection_payload_hash(jsonb)','0dea2ca62d8997bf64a655ff6c55c421',true),
  ('private.ecommerce_reconcile_published_product_capability(uuid)','fe06235728cc6ea566036f85828d8196',true),
  ('private.ecommerce_sanitize_pharmacy_details_v1(jsonb)','73f0b939a443840675543312becd2b12',false),
  ('private.ecommerce_source_revision_decision(text,numeric,text,text,text,numeric,text,text)','c0edfb7af5087488d419b746eaf48185',true),
  ('private.ecommerce_license_feature_text(uuid,text)','9c873f2a20a74a911955ae8eb22a8124',true),
  ('private.product_uses_batches(public.pos_products)','1aa1e4f7213a2772a823c8fae62755cd',false),
  ('private.loy_store_pharmacy_sellable_stock(public.ecommerce_published_products)','4c34b77293804c3f6b41c5c411d2b93b',false),
  ('private.ecommerce_normalized_business_types(uuid)','26ae5351ea313c81bfb23ed17949e865',true),
  ('private.ecommerce_business_supports_capability(uuid,text)','1b49f89e06464817c8a8fd13cfb38481',true),
  ('private.ecommerce_f02_pharmacy_projection_is_current_v1(uuid,uuid,jsonb)','81eaf14e627cee0f706016c52a725f41',true),
  ('private.ecommerce_f02_product_revision_is_current_v1(uuid,uuid,jsonb)','a80a2a3c9dc8e5c0dc62d03050bc571e',true),
  ('private.ecommerce_f02_set_pharmacy_sync_result_v1(jsonb,uuid,boolean,text)','4c13a04dc01bb6dfcd61da29b71b947c',true)
), actual as (
  select e.signature, e.source_md5, p.oid,
    case when p.oid is not null then md5(replace(pg_get_functiondef(p.oid),chr(13),'')) end actual_md5,
    p.oid is not null and p.proowner='postgres'::regrole
      and p.prosecdef=e.security_definer
      and p.proconfig @> array['search_path=""']::text[] metadata_match
  from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
)
insert into pg_temp.f02_effective_source_hashes(routine,expected_source_md5,actual_source_md5,metadata_match)
select signature,source_md5,actual_md5,coalesce(metadata_match,false) from actual;

do $effective_production_contract$
declare v_mismatches integer;
begin
  select count(*) into v_mismatches
  from pg_temp.f02_effective_source_hashes
  where actual_source_md5 is distinct from expected_source_md5 or metadata_match is not true;
  if v_mismatches <> 0 or (select count(*) from pg_temp.f02_effective_source_hashes) <> 25 then
    raise exception 'PHARMACY_F02_EFFECTIVE_PRODUCTION_CONTRACT_MISMATCH: mismatches=%',v_mismatches;
  end if;
end;
$effective_production_contract$;

select 'F02_SQL_CASE_RESULTS=' || jsonb_build_object(
  'postgres_version',current_setting('server_version'),
  'migration','20261204120000_pharmacy_catalog_f02_cloud_export_ecommerce_closeout.sql',
  'production_source_hashes',(select jsonb_object_agg(routine,source_md5) from pg_temp.f02_contract_source_hashes),
  'production_effective_source_hashes',(select jsonb_object_agg(routine,actual_source_md5) from pg_temp.f02_effective_source_hashes),
  'production_effective_source_count',(select count(*) from pg_temp.f02_effective_source_hashes),
  'production_effective_source_mismatches',(select count(*) from pg_temp.f02_effective_source_hashes where actual_source_md5 is distinct from expected_source_md5 or metadata_match is not true),
  'case_count',(select count(*) from pg_temp.f02_case_results),
  'cases',(select jsonb_agg(jsonb_build_object('id',case_id,'title',title,'details',details) order by case_id) from pg_temp.f02_case_results)
)::text;
