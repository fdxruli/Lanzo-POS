begin;

do $loy_checkout_eligibility_01_contract$
declare
  v_definition text;
begin
  v_definition := pg_get_functiondef(
    'public.pos_loyalty_customer_summary_v1(text,text,text,text,text)'::regprocedure
  );
  if position($needle$'policy', coalesce(v_policy, private.pos_loyalty_default_pharmacy_policy_v1())$needle$ in v_definition) = 0
     or not has_function_privilege('anon', 'public.pos_loyalty_customer_summary_v1(text,text,text,text,text)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.pos_loyalty_customer_summary_v1(text,text,text,text,text)', 'EXECUTE') then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_AUTHORIZED_POLICY_SUMMARY_MISSING';
  end if;

  v_definition := pg_get_functiondef(
    'private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)'::regprocedure
  );
  if position($needle$LOYALTY_REDEMPTION_LIMIT_EXCEEDED$needle$ in v_definition) = 0
     or position($needle$detail = 'LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1'$needle$ in v_definition) = 0
     or has_function_privilege('anon', 'private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)', 'EXECUTE') then
    raise exception 'LOY_CHECKOUT_ELIGIBILITY_ROLLBACK_MARKER_MISSING';
  end if;
end;
$loy_checkout_eligibility_01_contract$;

rollback;
