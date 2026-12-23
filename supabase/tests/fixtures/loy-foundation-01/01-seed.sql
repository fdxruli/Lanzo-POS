\set ON_ERROR_STOP on
begin;

insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,clock_timestamp())
on conflict (license_id) do update set protocol=2,activated_at=now();

select private.pos_fin01_enter_pilot_v2(
  '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1","loyalty_wallet_v1"]}'::jsonb,
  'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',false
);

-- The preceding financial acceptance suite closes lab-cash-a to test the
-- close-vs-refund race. Give LOY its own open session on the same bound station.
insert into public.pos_cash_sessions (
  id,license_id,device_id,actor_key,status,cash_station_id,responsible_name,device_role
) values (
  'loy-cash-a','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000000a',
  'admin:00000000-0000-0000-0000-0000000000aa','open','lab-station-a','Synthetic LOY Admin','admin'
);

update public.plans
set code = 'pro_monthly',
    features = coalesce(features, '{}'::jsonb) || '{"cloud_pos_sync":true,"cloud_sales_sync_base":true,"cloud_sales_cashier":true,"cloud_cash_sync":true}'::jsonb
where id = '00000000-0000-0000-0000-0000000000f0';
update public.licenses
set license_type = 'subscription'
where id in ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002');
insert into public.business_profiles (license_id, business_name, business_type)
values
  ('00000000-0000-0000-0000-000000000001','Synthetic Pharmacy A',array['farmacia'::public.business_category]),
  ('00000000-0000-0000-0000-000000000002','Synthetic Pharmacy B',array['farmacia'::public.business_category])
on conflict do nothing;
update public.business_profiles
set business_type = array['farmacia'::public.business_category]
where license_id in ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002');

insert into public.pos_categories (id,license_id,name,name_key)
values ('loy-category','00000000-0000-0000-0000-000000000001','Synthetic LOY category','synthetic loy category')
on conflict (id) do nothing;

insert into public.pos_customers (id, license_id, name)
values
  ('loy-eligibility-customer','00000000-0000-0000-0000-000000000001','Synthetic eligibility customer'),
  ('loy-wallet-customer','00000000-0000-0000-0000-000000000001','Synthetic wallet customer'),
  ('loy-wallet-tenders','00000000-0000-0000-0000-000000000001','Synthetic tender customer'),
  ('loy-budget-customer-1','00000000-0000-0000-0000-000000000001','Synthetic budget customer 1'),
  ('loy-budget-customer-2','00000000-0000-0000-0000-000000000001','Synthetic budget customer 2'),
  ('loy-expiry-customer','00000000-0000-0000-0000-000000000001','Synthetic expiry customer'),
  ('loy-restitution-customer','00000000-0000-0000-0000-000000000001','Synthetic restitution customer'),
  ('loy-close-restoration-customer','00000000-0000-0000-0000-000000000001','Synthetic close restoration customer'),
  ('loy-fk-customer-a','00000000-0000-0000-0000-000000000001','Synthetic FK customer A'),
  ('loy-fk-customer-b','00000000-0000-0000-0000-000000000002','Synthetic FK customer B')
on conflict (id) do nothing;

insert into public.pos_products (
  id, license_id, category_id, name, name_key, price, cost, stock, track_stock,
  laboratory_id, requires_prescription, prescription_type
)
values
  ('loy-budget-product-1','00000000-0000-0000-0000-000000000001','loy-category','Synthetic budget product 1','loy budget product 1',100,20,10000,true,null,false,'otc'),
  ('loy-budget-product-2','00000000-0000-0000-0000-000000000001','loy-category','Synthetic budget product 2','loy budget product 2',100,20,10000,true,null,false,'otc'),
  ('loy-eligibility-valid-product','00000000-0000-0000-0000-000000000001','loy-category','Synthetic eligibility product','synthetic eligibility product',15,1,10000,true,null,false,'otc'),
  ('loy-eligibility-uncategorized-product','00000000-0000-0000-0000-000000000001',null,'Synthetic uncategorized product','synthetic uncategorized product',100,1,10000,true,null,false,'otc'),
  ('loy-eligibility-uncategorized-mixed','00000000-0000-0000-0000-000000000001',null,'Synthetic mixed uncategorized','synthetic mixed uncategorized',85,1,10000,true,null,false,'otc'),
  ('loy-wallet-product','00000000-0000-0000-0000-000000000001','loy-category','Synthetic wallet product','loy wallet product',1000,20,10000,true,null,false,'otc'),
  ('loy-tender-product','00000000-0000-0000-0000-000000000001','loy-category','Synthetic tender product','loy tender product',100,20,10000,true,null,false,'otc'),
  ('loy-expiry-product','00000000-0000-0000-0000-000000000001','loy-category','Synthetic expiry product','loy expiry product',100,20,10000,true,null,false,'otc'),
  ('loy-restitution-product','00000000-0000-0000-0000-000000000001','loy-category','Synthetic restitution product','loy restitution product',1000,20,10000,true,null,false,'otc'),
  ('loy-wallet-race-product-1','00000000-0000-0000-0000-000000000001','loy-category','Synthetic wallet race product 1','loy wallet race product 1',1000,20,10000,true,null,false,'otc'),
  ('loy-wallet-race-product-2','00000000-0000-0000-0000-000000000001','loy-category','Synthetic wallet race product 2','loy wallet race product 2',1000,20,10000,true,null,false,'otc')
on conflict (id) do nothing;

do $setup$
declare
  v_policy jsonb;
begin
  v_policy := public.pos_loyalty_save_program_policy_v1(
    'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',0,
    '{"monthly_budget":5,"minimum_available_balance":10,"maximum_redemption_percent":20,"maximum_reward_per_sale":500,"issuance_enabled":true,"redemption_enabled":true}'::jsonb
  );
  if v_policy->>'success' is distinct from 'true' or v_policy->>'policy_version' is distinct from '1' then
    raise exception 'LOY_FOUNDATION_POLICY_SETUP_FAILED: %', v_policy;
  end if;
  update private.pos_loyalty_programs
  set status = 'active'
  where license_id = '00000000-0000-0000-0000-000000000001'
    and program_key = 'pharmacy.wallet';
end;
$setup$;

select private.pos_fin01_leave_pilot_v2('00000000-0000-0000-0000-000000000001');

commit;
