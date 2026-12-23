begin;

-- The POS summary exposes only redemption fields to an already authorized
-- cashier so its pre-dispatch estimate uses the same exclusions as the sale.
-- Keep the existing authenticated context and grants on the function.
do $loy_checkout_eligibility_01$
declare
  v_definition text;
  v_expected text;
  v_replacement text;
begin
  if to_regprocedure('public.pos_loyalty_customer_summary_v1(text,text,text,text,text)') is null then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_SUMMARY_FUNCTION_MISSING';
  end if;

  select pg_get_functiondef(
    'public.pos_loyalty_customer_summary_v1(text,text,text,text,text)'::regprocedure
  ) into v_definition;
  if md5(replace(v_definition, chr(13), '')) is distinct from '59ca2b7da13fc0ec05e91cae2ff5c00a' then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_SUMMARY_DEFINITION_DRIFT';
  end if;
  perform set_config('lock_timeout', '5s', true);
  v_expected := $expected$'maximum_redemption_percent', coalesce((v_policy->>'maximum_redemption_percent')::numeric, 20),
    'entries', v_entries$expected$;
  v_replacement := $replacement$'maximum_redemption_percent', coalesce((v_policy->>'maximum_redemption_percent')::numeric, 20),
    'policy', case when jsonb_typeof(v_policy) = 'object' then jsonb_build_object(
      'redemption_enabled', v_policy->'redemption_enabled',
      'maximum_redemption_percent', v_policy->'maximum_redemption_percent',
      'excluded_product_ids', v_policy->'excluded_product_ids',
      'excluded_category_ids', v_policy->'excluded_category_ids',
      'excluded_laboratory_ids', v_policy->'excluded_laboratory_ids'
    ) else null end,
    'entries', v_entries$replacement$;
  if length(v_definition) - length(replace(v_definition, v_expected, '')) <> length(v_expected) then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_SUMMARY_DEFINITION_UNEXPECTED';
  end if;
  execute replace(v_definition, v_expected, v_replacement);

  -- This exception is raised inside the same PostgreSQL transaction as sale,
  -- payment, cash, inventory and wallet writes. FIN01 accepts only this exact
  -- SQLSTATE/message/detail tuple as proof of the rollback.
  v_expected := $expected$raise exception 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED' using errcode = 'P0001';$expected$;
  v_replacement := $replacement$raise exception 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED'
      using errcode = 'P0001', detail = 'LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1';$replacement$;
  select pg_get_functiondef(
    'private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)'::regprocedure
  ) into v_definition;
  if md5(replace(v_definition, chr(13), '')) is distinct from 'eba3f89a1ef07356c899839f7030b4b7' then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_ROLLBACK_DEFINITION_DRIFT';
  end if;
  if length(v_definition) - length(replace(v_definition, v_expected, '')) <> length(v_expected) then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_ROLLBACK_DEFINITION_UNEXPECTED';
  end if;
  execute replace(v_definition, v_expected, v_replacement);
end;
$loy_checkout_eligibility_01$;

commit;
