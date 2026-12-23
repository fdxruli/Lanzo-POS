-- Read-only exact signatures, source fingerprints, and effective ACLs.
-- Neither RPC is invoked; no business rows are inspected.
select
  md5(replace(pg_get_functiondef(s.oid), chr(13), '')) as summary_definition_md5,
  md5(coalesce(s.proacl::text, 'NULL')) as summary_acl_md5,
  md5(replace(pg_get_functiondef(f.oid), chr(13), '')) as process_definition_md5,
  md5(coalesce(f.proacl::text, 'NULL')) as process_acl_md5,
  coalesce(pg_get_userbyid(s.proowner) = 'postgres'
    and pg_get_userbyid(f.proowner) = 'postgres'
    and s.prosecdef and f.prosecdef
    and s.proconfig @> array['search_path=""']
    and f.proconfig @> array['search_path=""']
    and has_function_privilege('anon', s.oid, 'EXECUTE')
    and has_function_privilege('authenticated', s.oid, 'EXECUTE')
    and not has_function_privilege('anon', f.oid, 'EXECUTE')
    and not has_function_privilege('authenticated', f.oid, 'EXECUTE'), false) as security_verified
from pg_proc s cross join pg_proc f
where s.oid = to_regprocedure('public.pos_loyalty_customer_summary_v1(text,text,text,text,text)')
  and f.oid = to_regprocedure('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)');
