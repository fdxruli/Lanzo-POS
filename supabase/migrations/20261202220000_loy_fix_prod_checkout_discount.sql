do $migration$
declare
  v_normalizer text := pg_get_functiondef('private.r2b_normalize_discount_v1(jsonb,numeric,text)'::regprocedure);
  v_missing_reason text := $old$raise exception 'DISCOUNT_REASON_REQUIRED' using errcode = 'P0001';$old$;
  v_reason_rollback text := $new$raise exception 'DISCOUNT_REASON_REQUIRED'
      using errcode = 'P0001', detail = 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1';$new$;
  v_definition text := pg_get_functiondef(
    'private.r2b_authorize_sale_financial_request_v1(text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text)'::regprocedure
  );
  v_legacy_fallback text := $old$    if v_raw_sale_discount is null or jsonb_typeof(v_raw_sale_discount) = 'null' then
      v_incoming_sale_value := private.pos_sale_jsonb_numeric(v_sale, array['discount_total','discountTotal'], null);$old$;
  v_line_aware_fallback text := $new$    -- Legacy payloads can use the aggregate as a sale discount when no line
    -- discount was applied. Otherwise the aggregate is checked below against
    -- the sum of the authoritative line and explicit sale discounts.
    if (v_raw_sale_discount is null or jsonb_typeof(v_raw_sale_discount) = 'null')
       and v_line_discount_total = 0 then
      v_incoming_sale_value := private.pos_sale_jsonb_numeric(v_sale, array['discount_total','discountTotal'], null);$new$;
begin
  if md5(v_definition) <> 'ea4613c3468a7b879da8ae3fef8cf71c'
     or strpos(v_definition, v_legacy_fallback) = 0 then
    raise exception 'LOY_FIX_PROD_CHECKOUT_DISCOUNT_DEFINITION_DRIFT';
  end if;

  if md5(v_normalizer) <> 'a9f1b18031e1c44efa86271834ac0a3c'
     or cardinality(string_to_array(v_normalizer, v_missing_reason)) is distinct from 2 then
    raise exception 'LOY_FIX_PROD_DISCOUNT_NORMALIZER_DEFINITION_DRIFT';
  end if;

  -- The normalization rejection aborts the FIN01 RPC transaction, including
  -- its reservation. Completed attempts return their receipt before entering
  -- this writer. The client may accept this only for the first dispatch.
  perform set_config('lock_timeout', '5s', true);
  execute replace(v_normalizer, v_missing_reason, v_reason_rollback);
  execute replace(v_definition, v_legacy_fallback, v_line_aware_fallback);
end;
$migration$;
