\set ON_ERROR_STOP on
begin;

do $test$
declare
  v_license_a constant uuid := '00000000-0000-0000-0000-000000000001';
  v_license_b constant uuid := '00000000-0000-0000-0000-000000000002';
  v_program_a uuid;
  v_program_b uuid;
  v_account_a uuid := gen_random_uuid();
  v_account_b uuid := gen_random_uuid();
  v_entry_a uuid := gen_random_uuid();
  v_entry_b uuid := gen_random_uuid();
  v_redeem_a uuid := gen_random_uuid();
  v_lot_a uuid := gen_random_uuid();
  v_lot_b uuid := gen_random_uuid();
begin
  select id into strict v_program_a
  from private.pos_loyalty_programs
  where license_id = v_license_a and program_key = 'pharmacy.wallet';

  insert into private.pos_loyalty_programs (license_id,program_key,adapter_key,unit_code,status,current_policy_version)
  values (v_license_b,'pharmacy.wallet','pharmacy.margin_v1','MXN','active',1)
  returning id into v_program_b;
  insert into private.pos_loyalty_program_policies (license_id,program_id,version,policy)
  values (v_license_b,v_program_b,1,private.pos_loyalty_default_pharmacy_policy_v1());

  insert into private.pos_loyalty_accounts (id,license_id,program_id,customer_id,unit_code)
  values (v_account_a,v_license_a,v_program_a,'loy-fk-customer-a','MXN');
  insert into private.pos_loyalty_accounts (id,license_id,program_id,customer_id,unit_code)
  values (v_account_b,v_license_b,v_program_b,'loy-fk-customer-b','MXN');

  begin
    insert into private.pos_loyalty_accounts (license_id,program_id,customer_id,unit_code)
    values (v_license_a,v_program_a,'loy-fk-customer-b','MXN');
    raise exception 'CROSS_TENANT_CUSTOMER_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;

  insert into private.pos_loyalty_entries (
    id,license_id,program_id,account_id,policy_version,event_type,unit_code,amount,idempotency_key
  ) values
    (v_entry_a,v_license_a,v_program_a,v_account_a,1,'earn','MXN',1,'loy-fk-entry-a'),
    (v_entry_b,v_license_b,v_program_b,v_account_b,1,'earn','MXN',1,'loy-fk-entry-b');

  begin
    insert into private.pos_loyalty_entries (
      license_id,program_id,account_id,policy_version,event_type,unit_code,amount,idempotency_key
    ) values (v_license_a,v_program_a,v_account_b,1,'earn','MXN',1,'loy-fk-wrong-account');
    raise exception 'CROSS_PROGRAM_ACCOUNT_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into private.pos_loyalty_entries (
      license_id,program_id,account_id,policy_version,event_type,unit_code,amount,idempotency_key,source_sale_id
    ) values (v_license_a,v_program_a,v_account_a,1,'earn','MXN',1,'loy-fk-wrong-sale','loy-fk-sale-b');
    raise exception 'CROSS_TENANT_SALE_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into private.pos_loyalty_entries (
      license_id,program_id,account_id,policy_version,event_type,unit_code,amount,idempotency_key,reference_entry_id
    ) values (v_license_a,v_program_a,v_account_a,1,'earn','MXN',1,'loy-fk-wrong-reference',v_entry_b);
    raise exception 'CROSS_ACCOUNT_REFERENCE_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;

  insert into private.pos_loyalty_rights_lots (
    id,license_id,program_id,account_id,source_entry_id,unit_code,granted_amount,available_amount
  ) values
    (v_lot_a,v_license_a,v_program_a,v_account_a,v_entry_a,'MXN',1,1),
    (v_lot_b,v_license_b,v_program_b,v_account_b,v_entry_b,'MXN',1,1);
  begin
    insert into private.pos_loyalty_rights_lots (
      license_id,program_id,account_id,source_entry_id,unit_code,granted_amount,available_amount
    ) values (v_license_a,v_program_a,v_account_a,v_entry_b,'MXN',1,1);
    raise exception 'CROSS_ACCOUNT_LOT_SOURCE_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;

  insert into private.pos_loyalty_entries (
    id,license_id,program_id,account_id,policy_version,event_type,unit_code,amount,idempotency_key
  ) values (v_redeem_a,v_license_a,v_program_a,v_account_a,1,'redeem','MXN',1,'loy-fk-redeem-a');
  insert into private.pos_loyalty_redemption_allocations (
    license_id,program_id,account_id,redemption_entry_id,rights_lot_id,amount
  ) values (v_license_a,v_program_a,v_account_a,v_redeem_a,v_lot_a,1);
  begin
    insert into private.pos_loyalty_redemption_allocations (
      license_id,program_id,account_id,redemption_entry_id,rights_lot_id,amount
    ) values (v_license_a,v_program_a,v_account_a,v_redeem_a,v_lot_b,1);
    raise exception 'CROSS_ACCOUNT_ALLOCATION_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;

  begin
    insert into private.pos_loyalty_period_budgets (
      license_id,program_id,period_start,policy_version,budget_limit
    ) values (v_license_a,v_program_a,date '2099-01-01',999,1);
    raise exception 'BUDGET_POLICY_VERSION_FK_NOT_ENFORCED';
  exception when foreign_key_violation then null;
  end;
end;
$test$;

rollback;
