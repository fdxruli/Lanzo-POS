-- The outer query also requires the pinned S4.1 installed graph on both sides.
with prior as (
  /*S41*/
), candidate as (
  select name,statements from supabase_migrations.schema_migrations where version='20270101023000'
), interfaces(signature,body_hash,exposed) as (values
  /*BODIES*/
), api as (
  select p.* from pg_proc p where
    (p.pronamespace='private'::regnamespace and left(p.proname,4)='s42_')
    or (p.pronamespace='public'::regnamespace and p.proname='pos_direct_v1')
), storage as (
  select * from pg_class where relnamespace='private'::regnamespace and relkind in ('r','p','v','m','f')
    and left(relname,4)='s42_'
), expected_columns(tbl,col,typ,def) as (values
  ('s42_business','license_id','uuid',null),
  ('s42_business','profile_id','uuid',null),
  ('s42_business','profile_digest','bytea',null),
  ('s42_business','review_id','uuid',null),
  ('s42_business','reviewed_at','timestamp with time zone','clock_timestamp()'),
  ('s42_business','valid_until','timestamp with time zone',null),
  ('s42_business','suspended','boolean','true'),
  ('s42_business','approved_products','jsonb',null),
  ('s42_origin','attempt','uuid',null),
  ('s42_origin','review_id','uuid',null),
  ('s42_origin','profile_id','uuid',null)
), columns_found as (
  select s.relname::text tbl,a.attname::text col,format_type(a.atttypid,a.atttypmod) typ,
    pg_get_expr(d.adbin,d.adrelid) def,a.attnotnull and a.attgenerated='' and a.attidentity='' ok
  from storage s join pg_attribute a on a.attrelid=s.oid
  left join pg_attrdef d on d.adrelid=s.oid and d.adnum=a.attnum
  where a.attnum>0 and not a.attisdropped
), expected_keys(tbl,definition,target) as (values
  ('s42_business','PRIMARY KEY (license_id)',null),
  ('s42_business','UNIQUE (profile_id)',null),
  ('s42_business','UNIQUE (review_id)',null),
  ('s42_business','CHECK ((octet_length(profile_digest) = 32))',null),
  ('s42_business','CHECK ((jsonb_typeof(approved_products) = ''object''::text))',null),
  ('s42_business','FOREIGN KEY (license_id) REFERENCES s41_cohort(license_id)','private.s41_cohort'),
  ('s42_origin','PRIMARY KEY (attempt)',null),
  ('s42_origin','FOREIGN KEY (attempt) REFERENCES s41_attempt(id)','private.s41_attempt')
), keys_found as (
  select s.relname::text tbl,replace(pg_get_constraintdef(c.oid),'private.','') definition,c.confrelid,
    c.convalidated and not c.condeferrable and
      (c.contype='c' or (i.indisvalid and i.indisunique and i.indisready)) and
      (c.contype<>'f' or (select count(*)=4 and bool_and(t.tgenabled='O')
        from pg_trigger t where t.tgconstraint=c.oid and t.tgisinternal)) ok
  from storage s join pg_constraint c on c.conrelid=s.oid left join pg_index i on i.indexrelid=c.conindid
), roles(r) as (values ('anon'),('authenticated'),('service_role'))
select prior.baseline_ledger,
  prior.baseline_ok and prior.candidate_sql='c69547efb973b6f531489efcbe0fe7e921cee7b8a90b365e14637c27ef3bd246' as baseline_ok,
  prior.writers_ok,
  prior.authority_ok and
  exists(select from pg_proc p where p.oid=to_regprocedure(
      'private.apply_sale_inventory_effects(uuid,text,jsonb,uuid,uuid,text,text,text)')
    and p.proowner='postgres'::regrole and p.prosecdef and p.proacl='{postgres=X/postgres}'::aclitem[]
    and p.proconfig=array['search_path=pg_catalog, public, private, pg_temp']
    and encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=case when exists(select from candidate)
      then '4fcba044df578967b46200f348caefdbcd2691fa855ec760b9c792bcf193f237'
      else '0585bffa8ccc23fe2033c746a5e78c97e3ff3b512af9afe7ab8d2370ec6035e8' end) and
  (select count(*)=50 from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where p.pronamespace='private'::regnamespace and left(p.proname,4)='s41_' and t.tgenabled='O')
  and case when exists(select from candidate) then
    (select count(*)=5 from api)
    and not exists(select from interfaces i left join api p on p.oid=to_regprocedure(i.signature)
      where p.oid is null or p.proowner<>'postgres'::regrole or p.prosecdef<>i.exposed
        or p.prorettype<>case when p.proname in ('s42_cash','s42_batch_stock_evidence') then 'boolean'::regtype
          when p.proname='s42_sku_digest' then 'text'::regtype else 'jsonb'::regtype end
        or p.proconfig is distinct from array['search_path=""']::text[]
        or encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')<>i.body_hash
        or exists(select from roles where has_function_privilege(r,p.oid,'EXECUTE')
          is distinct from (i.exposed and r in ('anon','authenticated')))
        or exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
          where x.grantee<>p.proowner and (not i.exposed or x.is_grantable
            or x.grantee not in ('anon'::regrole,'authenticated'::regrole))))
    and (select count(*)=2 from storage)
    and not exists(select from expected_columns e full join columns_found f using(tbl,col)
      where f.ok is not true or e.typ is distinct from f.typ or e.def is distinct from f.def)
    and (select count(*) from keys_found)=(select count(*) from expected_keys)
    and not exists(select from expected_keys e full join keys_found f using(tbl,definition)
      where f.ok is not true or e.tbl is null or (e.target is not null and f.confrelid is distinct from to_regclass(e.target)))
    and (select count(*)=2 from storage where relname in ('s42_business','s42_origin')
      and relowner='postgres'::regrole and relkind='r' and relrowsecurity)
    and not exists(select from storage c cross join roles where
      has_table_privilege(r,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_any_column_privilege(r,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
    and not exists(select from storage c join pg_trigger t on t.tgrelid=c.oid where not t.tgisinternal)
    and case when to_regclass('private.s42_business') is not null and to_regclass('private.s42_origin') is not null
      then xmlexists('/table/row/ok[text()="1"]' passing by value query_to_xml(
        'select 1 as ok where not exists(select from private.s42_business) and not exists(select from private.s42_origin)',
        false,false,'')) else false end
  else not exists(select from api) and not exists(select from storage) end as authority_ok,
  case when not exists(select from candidate) then 'pending'
    when (select name from candidate)='pos_direct_gateway_s42a'
      then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
    else 'invalid' end as candidate_sql from prior;
