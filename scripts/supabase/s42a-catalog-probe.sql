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
), roles(r) as (values ('anon'),('authenticated'),('service_role'))
select prior.baseline_ledger,
  prior.baseline_ok and prior.candidate_sql='c69547efb973b6f531489efcbe0fe7e921cee7b8a90b365e14637c27ef3bd246' as baseline_ok,
  prior.writers_ok,
  prior.authority_ok and
  (select count(*)=50 from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where p.pronamespace='private'::regnamespace and left(p.proname,4)='s41_' and t.tgenabled='O')
  and case when exists(select from candidate) then
    (select count(*)=4 from api)
    and not exists(select from interfaces i left join api p on p.oid=to_regprocedure(i.signature)
      where p.oid is null or p.proowner<>'postgres'::regrole or p.prosecdef<>i.exposed
        or p.prorettype<>case when p.proname='s42_cash' then 'boolean'::regtype
          when p.proname='s42_sku_digest' then 'text'::regtype else 'jsonb'::regtype end
        or p.proconfig is distinct from array['search_path=""']::text[]
        or encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')<>i.body_hash
        or exists(select from roles where has_function_privilege(r,p.oid,'EXECUTE')
          is distinct from (i.exposed and r in ('anon','authenticated')))
        or exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
          where x.grantee<>p.proowner and (not i.exposed or x.is_grantable
            or x.grantee not in ('anon'::regrole,'authenticated'::regrole))))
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
