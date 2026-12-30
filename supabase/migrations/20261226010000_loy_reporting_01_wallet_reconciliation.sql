-- LOY-REPORTING-01: reconcile monetary tenders separately from wallet redemption.
-- Refuse to replace an unrecognised report. CREATE OR REPLACE retains its ACL.
begin;
do $migration$
declare
  definition text;
  revised text;
  signature constant text := 'public.pos_get_sales_final_overview_unlimited(text,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid,uuid,text,text,text,text)';
begin
  select replace(pg_get_functiondef(to_regprocedure(signature)), chr(13), '') into definition;
  if md5(definition) is distinct from '3b04db75f33e2fa2552c3bd95f11eec3' then
    raise exception 'LOY_REPORTING_01_DEFINITION_DRIFT: %', signature;
  end if;
  revised := replace(definition, $before$  ), pharmacy_initial as (
    select
      sum(s.amount_paid) as paid,
      sum(s.total - s.amount_paid) as originated,
      count(*) filter (where s.amount_paid is null or s.amount_paid < 0 or s.amount_paid > s.total
        or s.amount_paid <> coalesce(t.paid, 0)
        or coalesce(t.unknown, false)) as missing_paid,
      count(*) filter (where s.amount_paid is null or s.amount_paid < 0 or s.amount_paid > s.total
        or (s.amount_paid < s.total and s.credit_effect_status is distinct from 'applied')
        or (s.amount_paid = s.total and s.credit_effect_status is distinct from 'not_applied'
            and s.credit_effect_status is distinct from 'not_required')) as missing_credit
    from net_sales s
    left join lateral (
      select sum(p.amount) filter (where p.family in ('cash','card','transfer')) as paid,
             bool_or(p.family not in ('cash','card','transfer','credit') or p.amount < 0) as unknown
      from payment_rows p where p.sale_id = s.id
    ) t on true
    where v_pharmacy
$before$, $after$  ), pharmacy_initial as (
    select
      sum(coalesce(t.money, 0)) as paid,
      sum(coalesce(t.wallet, 0)) as wallet,
      sum(s.total - s.amount_paid) as originated,
      count(*) filter (where s.total is null or s.total < 0 or s.amount_paid is null or s.amount_paid < 0 or s.amount_paid > s.total
        or s.amount_paid <> coalesce(t.money, 0) + coalesce(t.wallet, 0)
        or coalesce(t.unknown, false)
        or (coalesce(t.wallet_count, 0) > 0 and (t.wallet_count <> 1 or t.wallet <= 0 or s.amount_paid <> s.total
          or s.customer_id is null or coalesce(w.redemptions, 0) <> 1
          or w.redeemed is distinct from t.wallet or not coalesce(w.customer_matches, false)))
        or (coalesce(t.wallet_count, 0) = 0 and coalesce(w.redemptions, 0) <> 0)
        or coalesce(w.restitutions, 0) <> 0) as missing_paid,
      count(*) filter (where s.amount_paid is null or s.amount_paid < 0 or s.amount_paid > s.total
        or (s.amount_paid < s.total and s.credit_effect_status is distinct from 'applied')
        or (s.amount_paid = s.total and s.credit_effect_status is distinct from 'not_applied'
            and s.credit_effect_status is distinct from 'not_required')) as missing_credit
    from net_sales s
    left join lateral (
      select sum(p.amount) filter (where p.family in ('cash','card','transfer')) as money,
             sum(p.amount) filter (where p.family = 'loyalty_wallet') as wallet,
             count(*) filter (where p.family = 'loyalty_wallet') as wallet_count,
             bool_or(p.family not in ('cash','card','transfer','credit','loyalty_wallet') or p.amount is null or p.amount < 0) as unknown
      from payment_rows p where p.sale_id = s.id
    ) t on true
    left join lateral (
      select count(*) filter (where e.event_type = 'redeem') as redemptions,
             sum(e.amount) filter (where e.event_type = 'redeem') as redeemed,
             bool_and(a.customer_id = s.customer_id and pr.program_key = 'pharmacy.wallet'
               and pr.adapter_key = 'pharmacy.margin_v1' and pr.unit_code = 'MXN'
               and a.unit_code = 'MXN' and e.unit_code = 'MXN') filter (where e.event_type = 'redeem') as customer_matches,
             count(*) filter (where e.event_type = 'redemption_restitution') as restitutions
      from private.pos_loyalty_entries e
      join private.pos_loyalty_accounts a on a.license_id = e.license_id and a.program_id = e.program_id and a.id = e.account_id
      join private.pos_loyalty_programs pr on pr.license_id = e.license_id and pr.id = e.program_id
      where e.license_id = s.license_id and e.source_sale_id = s.id
        and e.event_type in ('redeem','redemption_restitution')
    ) w on true
    where v_pharmacy
$after$);
  if revised = definition then raise exception 'LOY_REPORTING_01_ANCHOR_MISSING: pharmacy_initial'; end if;
  definition := revised;
  revised := replace(definition, $before$    'far_initial_paid', case when v_pharmacy and fi.missing_paid = 0 then coalesce(fi.paid, 0) end,$before$, $after$    'far_initial_paid', case when v_pharmacy then jsonb_build_object(
      'money', case when fi.missing_paid = 0 then coalesce(fi.paid, 0) end,
      'wallet', case when fi.missing_paid = 0 then coalesce(fi.wallet, 0) end) else null::jsonb end,$after$);
  if revised = definition then raise exception 'LOY_REPORTING_01_ANCHOR_MISSING: far_initial_paid'; end if;
  definition := revised;
  revised := replace(definition, $before$      'initial_collected_total', v_overview->'far_initial_paid',$before$, $after$      'initial_collected_total', v_overview->'far_initial_paid'->'money',
      'wallet_applied_total', v_overview->'far_initial_paid'->'wallet',
      'wallet_reporting_available', private.pos_loyalty_license_eligible_v1(v_license_id) and exists (
        select 1 from private.pos_loyalty_programs lp
        where lp.license_id = v_license_id and lp.program_key = 'pharmacy.wallet'
          and lp.adapter_key = 'pharmacy.margin_v1' and lp.unit_code = 'MXN'
          and lp.status in ('active','suspended')
      ),$after$);
  if revised = definition then raise exception 'LOY_REPORTING_01_ANCHOR_MISSING: initial_collected_total'; end if;
  definition := revised;
  -- The real allocation-refund writer attaches the later-payment reversal to
  -- the refunded sale. Include only this explicit reversal family, once, in
  -- period collections; ordinary sale-linked credit reversals remain excluded.
  if (length(definition) - length(replace(definition,
        $before$where l.sale_id is null and l.type in ('PAYMENT','CANCEL_PAYMENT')$before$, '')))
       / length($before$where l.sale_id is null and l.type in ('PAYMENT','CANCEL_PAYMENT')$before$) <> 2 then
    raise exception 'LOY_REPORTING_01_ANCHOR_MISSING: later_payment_reversals';
  end if;
  revised := replace(definition,
    $before$where l.sale_id is null and l.type in ('PAYMENT','CANCEL_PAYMENT')$before$,
    $after$where (l.sale_id is null and l.type in ('PAYMENT','CANCEL_PAYMENT')
      or l.type = 'CANCEL_PAYMENT' and l.reference_type = 'credit_allocation_refund_v1')$after$);
  execute revised;
end;
$migration$;
commit;
