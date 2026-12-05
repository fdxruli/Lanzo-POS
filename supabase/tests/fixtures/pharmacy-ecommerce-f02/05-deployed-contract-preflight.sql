-- Reproduce production execution grants before applying the migration to the fixture.
alter function private.ecommerce_product_public_jsonb(public.ecommerce_published_products, boolean) owner to postgres;
alter function private.ecommerce_product_public_signature(public.ecommerce_published_products) owner to postgres;
alter function public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint) owner to postgres;
alter function public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint) owner to postgres;
alter function public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint) owner to postgres;

revoke all on function private.ecommerce_product_public_jsonb(public.ecommerce_published_products, boolean) from public, anon, authenticated, service_role;
revoke all on function private.ecommerce_product_public_signature(public.ecommerce_published_products) from public, anon, authenticated, service_role;
revoke all on function public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint) from public, anon, authenticated, service_role;
revoke all on function public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint) from public, anon, authenticated, service_role;
revoke all on function public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint) from public, anon, authenticated, service_role;

grant execute on function private.ecommerce_product_public_jsonb(public.ecommerce_published_products, boolean) to service_role;
grant execute on function private.ecommerce_product_public_signature(public.ecommerce_published_products) to service_role;
grant execute on function public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint) to anon, authenticated, service_role;
grant execute on function public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint) to service_role;
grant execute on function public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint) to anon, authenticated, service_role;

create temp table f02_contract_source_hashes (
  routine text primary key,
  source_md5 text not null
);

do $deployed_contract_preflight$
declare
  v_identity regprocedure;
begin
  if to_regprocedure('private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)') is null
     or to_regprocedure('private.ecommerce_product_public_signature(public.ecommerce_published_products)') is null
     or to_regprocedure('public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)') is null
     or to_regprocedure('public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)') is null
     or to_regprocedure('public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)') is null then
    raise exception 'PHARMACY_F02_DEPLOYED_ROUTINE_SIGNATURE_MISSING';
  end if;

  if md5(replace(pg_get_functiondef('private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure), chr(13), '')) <> 'd2e31d30fb77d54125d1851273e3f955'
     or md5(replace(pg_get_functiondef('private.ecommerce_product_public_signature(public.ecommerce_published_products)'::regprocedure), chr(13), '')) <> '33dc2dca789a07bfe6dd3523835d06a9'
     or md5(replace(pg_get_functiondef('public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)'::regprocedure), chr(13), '')) <> '0b8d5c2c2f60dee3cde4062c90dcfa16'
     or md5(replace(pg_get_functiondef('public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)'::regprocedure), chr(13), '')) <> '76845d320cdc90ec2b6e1a84549061a6'
     or md5(replace(pg_get_functiondef('public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure), chr(13), '')) <> 'de3a0e0aa162a77d2100175242fb1e97' then
    raise exception 'PHARMACY_F02_DEPLOYED_ROUTINE_SNAPSHOT_MISMATCH';
  end if;

  for v_identity in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='public' and p.proname in (
      'ecommerce_admin_sync_published_catalog',
      'ecommerce_admin_sync_published_catalog_v2',
      'ecommerce_admin_sync_published_catalog_v3'))
      or (n.nspname='private' and p.proname in (
        'ecommerce_product_public_jsonb','ecommerce_product_public_signature'))
  loop
    if not (select p.prosecdef and p.proowner='postgres'::regrole
            and p.proconfig @> array['search_path=""']::text[]
            from pg_proc p where p.oid=v_identity::oid) then
      raise exception 'PHARMACY_F02_DEPLOYED_ROUTINE_SECURITY_MISMATCH: %',v_identity;
    end if;
  end loop;

  if has_function_privilege('anon','private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure,'EXECUTE')
     or has_function_privilege('authenticated','private.ecommerce_product_public_signature(public.ecommerce_published_products)'::regprocedure,'EXECUTE')
     or not has_function_privilege('service_role','private.ecommerce_product_public_jsonb(public.ecommerce_published_products,boolean)'::regprocedure,'EXECUTE')
     or not has_function_privilege('anon','public.ecommerce_admin_sync_published_catalog(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE')
     or not has_function_privilege('authenticated','public.ecommerce_admin_sync_published_catalog_v3(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE')
     or has_function_privilege('anon','public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE')
     or not has_function_privilege('service_role','public.ecommerce_admin_sync_published_catalog_v2(text,text,text,text,jsonb,text,bigint)'::regprocedure,'EXECUTE') then
    raise exception 'PHARMACY_F02_DEPLOYED_ROUTINE_ACL_MISMATCH';
  end if;

  insert into pg_temp.f02_contract_source_hashes(routine,source_md5) values
    ('private.ecommerce_product_public_jsonb','d2e31d30fb77d54125d1851273e3f955'),
    ('private.ecommerce_product_public_signature','33dc2dca789a07bfe6dd3523835d06a9'),
    ('public.ecommerce_admin_sync_published_catalog','0b8d5c2c2f60dee3cde4062c90dcfa16'),
    ('public.ecommerce_admin_sync_published_catalog_v2','76845d320cdc90ec2b6e1a84549061a6'),
    ('public.ecommerce_admin_sync_published_catalog_v3','de3a0e0aa162a77d2100175242fb1e97');
end;
$deployed_contract_preflight$;
