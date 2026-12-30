-- The cashier effect engine is shared by legacy Cloud and FIN01. Its
-- idempotency branch precedes this guard so archived historical customers
-- remain attached to the original result. Shadow uses a separate writer.
do $migration$
declare
  v_target regprocedure := 'public.pos_create_cloud_sale_cashier_legacy_r2b(text,text,text,text,jsonb,jsonb,jsonb,text,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text := '  if p_cash_session_id is not null and btrim(p_cash_session_id) <> '''' then';
  v_guard text := $guard$  -- LOY-00.2: lock the directory row through financial commit so archive
  -- and checkout cannot both proceed against different customer states.
  if private.pos_sale_jsonb_text(p_sale, array['customer_id','customerId']) is not null then
    perform 1
    from public.pos_customers c
    where c.license_id = v_license_id
      and c.id = private.pos_sale_jsonb_text(p_sale, array['customer_id','customerId'])
      and c.deleted_at is null
    for share;
    if not found then
      raise exception 'CASHIER_CUSTOMER_UNAVAILABLE' using errcode = 'P0001', detail = 'LOY_CASHIER_CUSTOMER_PRE_EFFECT_ROLLBACK_V1';
    end if;
  end if;

$guard$;
begin
  if md5(replace(v_definition, chr(13), '')) <> 'cfe622050f457697e93f1dbb3c415360'
    or cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2
    or strpos(v_definition, 'return v_idem.response_payload;') = 0
    or strpos(v_definition, 'return v_idem.response_payload;') >= strpos(v_definition, v_anchor)
    or strpos(v_definition, 'insert into public.pos_sales') <= strpos(v_definition, v_anchor)
    or strpos(v_definition, 'LOY-00.2:') <> 0 then
    raise exception 'LOY_00_2_CASHIER_DEFINITION_CHANGED';
  end if;

  -- Replace in place to preserve the function OID, ownership and grants.
  perform set_config('lock_timeout', '5s', true);
  execute replace(v_definition, v_anchor, v_guard || v_anchor);
end;
$migration$;
