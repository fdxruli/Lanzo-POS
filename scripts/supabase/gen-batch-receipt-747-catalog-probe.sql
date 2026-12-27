-- One private CSV row. Never export business data or historical SQL.
with expected(signature, result_type, definer, acl, before_hash, after_hash) as (values
  ('private.far_001_add_inventory_entry(boolean, boolean, text, text, text, text, text, text, numeric, text, numeric, text, numeric, text, text, timestamptz, timestamptz, text, jsonb, text)', 'jsonb', true, '{postgres=X/postgres}',
   '3e1a7ba4192a119433ac3f6e8b432f25', '9df71da0a7d79f12bb409c0a58468eb9'),
  ('private.is_pos_batch_expired_for_sale(timestamptz)', 'boolean', false, '{postgres=X/postgres}',
   '7b78a1362dff84c02fd086749b22c695', '7b78a1362dff84c02fd086749b22c695'),
  ('private.is_pos_batch_expired_for_sale(timestamptz, uuid)', 'boolean', true, '{postgres=X/postgres}',
   'e00682c114b8aa5ca1550b19820b388f', 'e00682c114b8aa5ca1550b19820b388f'),
  ('private.pharmacy_stage2_guard_batch_upsert(jsonb, jsonb)', 'void', true, '{postgres=X/postgres}',
   '92fe58ff99030f3c934ae38a454d4186', '02a76c97ea8af6f3cf19dc167d5a5cad'),
  ('public.pos_add_inventory_entry(text, text, text, text, text, text, numeric, text, numeric, text, numeric, text, text, timestamptz, timestamptz, text, jsonb, text)', 'jsonb', true, '{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}',
   'e070f3d791494dd416f7aa8c767b8884', 'e070f3d791494dd416f7aa8c767b8884'),
  ('private.pos_cad_business_date(uuid)', 'date', true, '{postgres=X/postgres}',
   'bf411e22b2f7babca5d719114e9d93dd', 'bf411e22b2f7babca5d719114e9d93dd'),
  ('private.pos_requires_commercial_variant(public.pos_products, boolean)', 'boolean', false, '{postgres=X/postgres}',
   'a395a3aa4ddfd33ba0882dd432bf90ec', 'a395a3aa4ddfd33ba0882dd432bf90ec'),
  ('public.pos_upsert_product_batch(text, text, text, text, jsonb, integer, text)', 'jsonb', true, '{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}',
   '689498e2fbe90493fa37faf7fa4f0b93', '689498e2fbe90493fa37faf7fa4f0b93'),
  ('public.pos_upsert_product_batch_legacy_r2d(text, text, text, text, jsonb, integer, text)', 'jsonb', true, '{postgres=X/postgres}',
   '2688fc43c148ee41f3a5195f3dbd279b', '2688fc43c148ee41f3a5195f3dbd279b'),
  ('public.pos_upsert_product_batch_unlimited(text, text, text, text, jsonb, integer, text)', 'jsonb', true, '{postgres=X/postgres,service_role=X/postgres}',
   '000666c95cc8ca06697dd2ac1a3d1b85', '62b0e25674517ab8f0d1e48ae6d3b506'),
  ('private.batch_manufacturer_key_v1(text)', 'text', false, '{postgres=X/postgres}', null, '232aeeabb9ef7ef492f554c7e5434863'),
  ('private.check_physical_batch_v1(public.pos_products,public.pos_product_batches,text,timestamptz,boolean,boolean)',
   'void', false, '{postgres=X/postgres}', null, '1df5fc9805d9a1b9d4521603bd1c92d2')
), candidate as (
  select name, statements from supabase_migrations.schema_migrations where version='20261227120000'
), checked as (
  select p.oid, case when exists(select from candidate) then after_hash else before_hash end wanted,
    p.proowner='postgres'::regrole and p.prorettype=result_type::regtype and p.prokind='f'
    and p.prosecdef=definer and p.proconfig=array['search_path=""']
    and p.proacl::text=acl as secure, md5(p.prosrc) as actual
  from expected e left join pg_proc p on p.oid=to_regprocedure(signature)
), lots as (
  select b.*, lower(btrim(regexp_replace(b.manufacturer_batch_id,'[[:space:]]+',' ','g'))) as normalized_code
  from public.pos_product_batches b
), duplicated as (
  select license_id, product_id, normalized_code from lots where normalized_code<>''
  group by 1,2,3 having count(*)>1
), protected as (
  select b.* from lots b left join duplicated d using(license_id,product_id,normalized_code)
  left join public.pos_products p on p.license_id=b.license_id and p.id=b.product_id
  where d.normalized_code is not null or p.name ilike 'QA746%' or p.name ilike 'QA MONEDERO Margen10%'
)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,chr(10)
    order by version),'UTF8')),'hex') from supabase_migrations.schema_migrations where version<>'20261227120000') as ledger,
  (select count(*) from duplicated) as groups_count,
  (select encode(sha256(convert_to(string_agg(to_jsonb(b)::text,chr(10) order by license_id,id),'UTF8')),'hex') from protected b) as lots_hash,
  (select bool_and(case when wanted is null then oid is null else (secure and actual=wanted) is true end) from checked)
    and (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
         where n.nspname in ('private','public') and p.proname in
           (select split_part(split_part(signature,'(',1),'.',2) from expected))
        = (select count(wanted) from checked) as verified,
  case when not exists(select from candidate) then 'pending'
       when (select name from candidate)='gen_batch_receipt_guards_01'
       then (select encode(convert_to(array_to_string(statements,E';\n'),'UTF8'),'hex') from candidate)
       else 'invalid' end as candidate_sql;
