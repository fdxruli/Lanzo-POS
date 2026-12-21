select
  to_regclass('private.ecommerce_free_local_confirmations') is not null as table_exists,
  to_regprocedure('private.ecommerce_free_local_enabled(uuid)') is not null as enabled_function_exists,
  to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)') is not null as projection_function_exists,
  to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)') is not null as linked_function_exists,
  to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)') is not null as public_rpc_exists,
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private' and p.proname in ('ecommerce_free_local_enabled','ecommerce_free_local_projection_allowed','ecommerce_free_local_linked_v1')) as private_helper_name_exists,
  exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'ecommerce_confirm_free_local_sale_v1') as public_rpc_name_exists,
  coalesce(position('insert into private.ecommerce_free_local_confirmations' in lower(pg_get_functiondef(to_regprocedure('private.ecommerce_begin_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)')))) > 0, false) as begin_patch,
  coalesce(position('private.ecommerce_free_local_projection_allowed(old,new)' in lower(pg_get_functiondef(to_regprocedure('private.pos_ecom_legacy_reconciliation_guard_v1()')))) > 0, false) as guard_projection_patch,
  coalesce(position('private.ecommerce_free_local_linked_v1(old)' in lower(pg_get_functiondef(to_regprocedure('private.pos_ecom_legacy_reconciliation_guard_v1()')))) > 0 and position('private.pos_ecom_fulfillment_advance_projection_v1(old,new)' in lower(pg_get_functiondef(to_regprocedure('private.pos_ecom_legacy_reconciliation_guard_v1()')))) > 0, false) as guard_fulfillment_patch,
  coalesce(position('private.ecommerce_free_local_linked_v1(v_order)' in lower(pg_get_functiondef(to_regprocedure('private.pos_ecom_order_financial_snapshot_v1(uuid,uuid,jsonb)')))) > 0, false) as snapshot_patch,
  coalesce((select c.relrowsecurity from pg_class c where c.oid = to_regclass('private.ecommerce_free_local_confirmations')), false) as table_rls_enabled,
  coalesce((select c.relkind = 'r' from pg_class c where c.oid = to_regclass('private.ecommerce_free_local_confirmations')), false) as table_is_ordinary,
  case when to_regclass('private.ecommerce_free_local_confirmations') is null then false else
    not exists (
      select 1
      from unnest(array['anon','authenticated','service_role']) as roles(role_name)
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as privileges(privilege_name)
      where has_table_privilege(roles.role_name, to_regclass('private.ecommerce_free_local_confirmations'), privileges.privilege_name)
    )
    and not exists (
      select 1 from pg_class c
      cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      where c.oid = to_regclass('private.ecommerce_free_local_confirmations')
        and a.grantee = 0 and a.privilege_type in ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
    )
  end as table_acl_closed,
  coalesce(has_function_privilege('anon', to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')::oid, 'EXECUTE'), false)
    and coalesce(has_function_privilege('authenticated', to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')::oid, 'EXECUTE'), false)
    and coalesce(has_function_privilege('service_role', to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')::oid, 'EXECUTE'), false)
    and not exists (
      select 1 from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')
        and a.grantee = 0 and a.privilege_type = 'EXECUTE'
    ) as rpc_acl_matches,
  coalesce((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')), false) as rpc_security_definer,
  coalesce((select 'search_path=""' = any(p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)')), false) as rpc_search_path_empty,
  not exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where p.oid in (
      to_regprocedure('private.ecommerce_free_local_enabled(uuid)'),
      to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)'),
      to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)')
    ) and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  )
    and not coalesce(has_function_privilege('anon', to_regprocedure('private.ecommerce_free_local_enabled(uuid)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('authenticated', to_regprocedure('private.ecommerce_free_local_enabled(uuid)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('service_role', to_regprocedure('private.ecommerce_free_local_enabled(uuid)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('anon', to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('authenticated', to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('service_role', to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('anon', to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('authenticated', to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    and not coalesce(has_function_privilege('service_role', to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)')::oid, 'EXECUTE'), false)
    as private_helpers_acl_closed,
  not exists (
    select 1 from pg_proc p
    where p.oid in (
      to_regprocedure('private.ecommerce_free_local_enabled(uuid)'),
      to_regprocedure('private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)'),
      to_regprocedure('private.ecommerce_free_local_linked_v1(public.ecommerce_orders)')
    ) and (not p.prosecdef or not coalesce('search_path=""' = any(p.proconfig), false))
  ) as private_helpers_security_match;
