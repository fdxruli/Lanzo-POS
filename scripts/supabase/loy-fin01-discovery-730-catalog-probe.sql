-- Read-only, exact signature and reviewed function/ACL fingerprints.
-- No invocation of the RPC and no business records inspected.
select
  md5(replace(pg_get_functiondef(p.oid), chr(13), '')) as definition_md5,
  md5(coalesce(p.proacl::text, 'NULL')) as acl_md5,
  coalesce(pg_get_userbyid(p.proowner) = 'postgres'
    and p.prosecdef
    and p.proconfig @> array['search_path=""'], false) as security_verified
from pg_proc p
where p.oid = to_regprocedure('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])');
