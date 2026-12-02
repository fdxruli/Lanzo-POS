do $migration$
declare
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

  execute replace(v_definition, v_legacy_fallback, v_line_aware_fallback);
end;
$migration$;
