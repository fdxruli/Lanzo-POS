do $sales_snapshot_contract_preflight$
declare
  v_rpc regprocedure :=
    'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure;
  v_serializer regprocedure :=
    'private.pos_sale_item_to_jsonb(public.pos_sale_items)'::regprocedure;
  v_public_execute boolean;
begin
  if md5(replace(pg_get_functiondef(v_rpc), chr(13), ''))
       <> '4855f79b28fbb117f633a6041b770764' then
    raise exception 'POS_SALES_SNAPSHOT_RPC_FIXTURE_HASH_MISMATCH';
  end if;
  if md5(replace(pg_get_functiondef(v_serializer), chr(13), ''))
       <> '66f879712b8e8dbdd9fd600f9358eefd' then
    raise exception 'POS_SALE_ITEM_SERIALIZER_FIXTURE_HASH_MISMATCH';
  end if;

  if not exists (
    select 1 from pg_proc p
    where p.oid = v_rpc
      and p.proowner = 'postgres'::regrole
      and p.prosecdef
      and p.proconfig @> array['search_path=""']::text[]
  ) then
    raise exception 'POS_SALES_SNAPSHOT_RPC_FIXTURE_SECURITY_MISMATCH';
  end if;

  if not has_function_privilege('anon', v_rpc, 'EXECUTE')
     or not has_function_privilege('authenticated', v_rpc, 'EXECUTE')
     or not has_function_privilege('service_role', v_rpc, 'EXECUTE') then
    raise exception 'POS_SALES_SNAPSHOT_RPC_FIXTURE_ACL_MISMATCH';
  end if;

  if has_function_privilege('anon', v_serializer, 'EXECUTE')
     or has_function_privilege('authenticated', v_serializer, 'EXECUTE')
     or has_function_privilege('service_role', v_serializer, 'EXECUTE') then
    raise exception 'POS_SALE_ITEM_SERIALIZER_FIXTURE_ACL_MISMATCH';
  end if;

  select exists (
    select 1
    from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) a
    where p.oid = v_rpc
      and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  ) into v_public_execute;
  if v_public_execute then
    raise exception 'POS_SALES_SNAPSHOT_RPC_FIXTURE_PUBLIC_ACL_MISMATCH';
  end if;
end;
$sales_snapshot_contract_preflight$;

select 'POS_SNAPSHOT_CONTRACT_PREFLIGHT=PASS';
