begin;

-- The POS summary may disclose the current policy to an already authorized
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
  v_expected := $expected$'maximum_redemption_percent', coalesce((v_policy->>'maximum_redemption_percent')::numeric, 20),
    'entries', v_entries$expected$;
  v_replacement := $replacement$'maximum_redemption_percent', coalesce((v_policy->>'maximum_redemption_percent')::numeric, 20),
    'policy', coalesce(v_policy, private.pos_loyalty_default_pharmacy_policy_v1()),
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
  if length(v_definition) - length(replace(v_definition, v_expected, '')) <> length(v_expected) then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_ROLLBACK_DEFINITION_UNEXPECTED';
  end if;
  execute replace(v_definition, v_expected, v_replacement);
end;
$loy_checkout_eligibility_01$;

commit;
