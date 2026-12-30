begin;

-- Keep the shared sale-item serializer unchanged.  Only the keyset sales
-- snapshot projection needs these historical laboratory fields for exports.
do $pos_sales_snapshot_laboratory_serialization$
declare
  v_rpc regprocedure :=
    'public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz)'::regprocedure;
  v_serializer regprocedure :=
    'private.pos_sale_item_to_jsonb(public.pos_sale_items)'::regprocedure;
  v_definition text;
  v_anchor constant text :=
    'jsonb_agg(private.pos_sale_item_to_jsonb(i) order by i.sale_id, i.id)';
  v_replacement constant text :=
    'jsonb_agg((private.pos_sale_item_to_jsonb(i) || pg_catalog.jsonb_build_object(' ||
      '''laboratory_id_snapshot'', i.laboratory_id_snapshot, ' ||
      '''laboratory_name_snapshot'', i.laboratory_name_snapshot, ' ||
      '''laboratory_snapshot_source'', i.laboratory_snapshot_source)) order by i.sale_id, i.id)';
begin
  if to_regclass('public.pos_sale_items') is null
     or not exists (
       select 1
       from pg_catalog.pg_attribute a
       where a.attrelid = 'public.pos_sale_items'::regclass
         and a.attname = 'laboratory_id_snapshot'
         and a.atttypid = 'text'::regtype
         and not a.attnotnull
         and a.attnum > 0
         and not a.attisdropped
     )
     or not exists (
       select 1
       from pg_catalog.pg_attribute a
       where a.attrelid = 'public.pos_sale_items'::regclass
         and a.attname = 'laboratory_name_snapshot'
         and a.atttypid = 'text'::regtype
         and not a.attnotnull
         and a.attnum > 0
         and not a.attisdropped
     )
     or not exists (
       select 1
       from pg_catalog.pg_attribute a
       where a.attrelid = 'public.pos_sale_items'::regclass
         and a.attname = 'laboratory_snapshot_source'
         and a.atttypid = 'text'::regtype
         and not a.attnotnull
         and a.attnum > 0
         and not a.attisdropped
     ) then
    raise exception 'POS_SALES_SNAPSHOT_LABORATORY_COLUMNS_INVALID';
  end if;

  if md5(pg_catalog.replace(pg_catalog.pg_get_functiondef(v_rpc), chr(13), ''))
       <> '4855f79b28fbb117f633a6041b770764' then
    raise exception 'POS_SALES_SNAPSHOT_RPC_SOURCE_MISMATCH';
  end if;

  if md5(pg_catalog.replace(pg_catalog.pg_get_functiondef(v_serializer), chr(13), ''))
       <> '66f879712b8e8dbdd9fd600f9358eefd' then
    raise exception 'POS_SALE_ITEM_SERIALIZER_SOURCE_MISMATCH';
  end if;

  if not exists (
    select 1
    from pg_catalog.pg_proc p
    where p.oid = v_rpc
      and p.proowner = 'postgres'::regrole
      and p.prosecdef
      and p.proconfig @> array['search_path=""']::text[]
  ) then
    raise exception 'POS_SALES_SNAPSHOT_RPC_SECURITY_MISMATCH';
  end if;

  if not has_function_privilege('anon', v_rpc, 'EXECUTE')
     or not has_function_privilege('authenticated', v_rpc, 'EXECUTE')
     or not has_function_privilege('service_role', v_rpc, 'EXECUTE') then
    raise exception 'POS_SALES_SNAPSHOT_RPC_ACL_MISMATCH';
  end if;

  if exists (
    select 1
    from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) a
    where p.oid = v_rpc
      and a.grantee = 0
      and a.privilege_type = 'EXECUTE'
  ) then
    raise exception 'POS_SALES_SNAPSHOT_RPC_PUBLIC_ACL_MISMATCH';
  end if;

  v_definition := pg_catalog.pg_get_functiondef(v_rpc);
  if pg_catalog.strpos(v_definition, v_anchor) = 0
     or pg_catalog.length(v_definition) -
        pg_catalog.length(pg_catalog.replace(v_definition, v_anchor, '')) <>
        pg_catalog.length(v_anchor) then
    raise exception 'POS_SALES_SNAPSHOT_PROJECTION_ANCHOR_INVALID';
  end if;

  v_definition := pg_catalog.replace(v_definition, v_anchor, v_replacement);
  execute v_definition;
end;
$pos_sales_snapshot_laboratory_serialization$;

commit;
