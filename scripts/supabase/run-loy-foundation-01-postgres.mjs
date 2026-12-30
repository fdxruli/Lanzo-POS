import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';

assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit disposable PostgreSQL fixture acknowledgement required');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only the loopback fixture is permitted');
const lifecycleRestitutionOnly = process.env.LOY_INT_01_RESTITUTION_ONLY === 'true';
assert.equal(
  process.env.PGDATABASE,
  lifecycleRestitutionOnly ? 'loy_int_01_restitution_fixture' : 'loy_foundation_01_fixture',
  'Use the dedicated disposable database clone for the selected contract'
);
assert.ok(process.env.PGPORT && process.env.PSQL_BIN && process.env.LOY_FOUNDATION_01_EVIDENCE_DIR,
  'PGPORT, PSQL_BIN and LOY_FOUNDATION_01_EVIDENCE_DIR are required');

const root = process.cwd();
const fixture = resolve(root, 'supabase/tests/fixtures/loy-foundation-01');
const evidence = resolve(process.env.LOY_FOUNDATION_01_EVIDENCE_DIR);
const psql = process.env.PSQL_BIN;
const env = process.env;
const exec = promisify(execFile);
const baseArgs = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT,
  '-d', process.env.PGDATABASE];
const tenantKey = 'lab-license-a';
const actor = 'admin:00000000-0000-0000-0000-0000000000aa';
const contract = {
  contract_version: 2,
  capabilities: [
    'historical_credit_preservation_v1',
    'customer_projection_safe_apply_v1',
    'financial_operation_result_v1',
    'loyalty_wallet_v1'
  ]
};
const contractSql = sqlLiteral(JSON.stringify(contract)) + '::jsonb';
const pilotUpsertSql = `insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,clock_timestamp())
on conflict (license_id) do update set protocol=2,activated_at=now();`;

await mkdir(evidence, { recursive: true });

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function transactionBody(sql) {
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/iu, 'Expected a single-transaction fixture operation');
  return sql.replace(/^\s*begin;\s*/iu, '').replace(/\s*commit;\s*$/iu, '');
}

async function query(sql) {
  const result = await exec(psql, [...baseArgs, '-A', '-t', '-c', sql], {
    env, windowsHide: true, maxBuffer: 5_000_000
  });
  return result.stdout.trim();
}

async function writeSql(label, sql) {
  const file = join(evidence, `${label}.sql`);
  await writeFile(file, `\\set ON_ERROR_STOP on\n${sql}\n`, 'utf8');
  return file;
}

async function runFile(path, label) {
  try {
    const result = await exec(psql, [...baseArgs, '-f', path], {
      env, windowsHide: true, maxBuffer: 10_000_000
    });
    await writeFile(join(evidence, `${label}.log`), `${result.stdout}\n${result.stderr}`, 'utf8');
    return result.stdout;
  } catch (error) {
    await writeFile(join(evidence, `${label}.log`), `${error.stdout || ''}\n${error.stderr || error.message}`, 'utf8');
    throw new Error(`${label} failed: ${error.stderr || error.message}`);
  }
}

async function runSql(sql, label) {
  return runFile(await writeSql(label, sql), label);
}

async function sqlOutcome(sql, label) {
  const file = await writeSql(label, sql);
  try {
    const result = await exec(psql, [...baseArgs, '-f', file], {
      env, windowsHide: true, maxBuffer: 10_000_000
    });
    await writeFile(join(evidence, `${label}.log`), `${result.stdout}\n${result.stderr}`, 'utf8');
    return { ok: true, output: `${result.stdout}\n${result.stderr}` };
  } catch (error) {
    const output = `${error.stdout || ''}\n${error.stderr || error.message}`;
    await writeFile(join(evidence, `${label}.log`), output, 'utf8');
    return { ok: false, output };
  }
}

function makeSale({ saleId, customerId, productId, total, walletAmount = 0, externalMethod = 'cash', extraSale = {}, extraRequest = {} }) {
  const externalAmount = Number((total - walletAmount).toFixed(2));
  const payments = [];
  if (walletAmount > 0) {
    payments.push({
      id: `${saleId}-wallet`, method: 'loyalty_wallet', amount: walletAmount,
      received_amount: walletAmount, change_amount: 0
    });
  }
  if (externalAmount > 0) {
    payments.push({
      id: `${saleId}-${externalMethod}`, method: externalMethod, amount: externalAmount,
      received_amount: externalAmount, change_amount: 0
    });
  }
  return {
    cash_session_id: 'loy-cash-a',
    customer_id: customerId,
    sale: {
      id: saleId, customer_id: customerId, subtotal: total, total,
      payment_method: walletAmount > 0 ? 'mixed' : externalMethod,
      amount_paid: total, balance_due: 0, change_amount: 0, currency: 'MXN',
      metadata: { cloudInventoryEffects: true },
      ...extraSale
    },
    items: [{
      id: `${saleId}-line`, product_id: productId, product_name: 'Synthetic loyalty product',
      category_id: 'loy-category', quantity: 1, unit_price: total,
      line_subtotal: total, line_total: total
    }],
    payments,
    ...extraRequest
  };
}

function saleOperationSql(request, operationKey, operationType = 'sale.cashier_inventory', mode = 'success') {
  const isSuccess = mode === 'success' || !mode.expectedCode;
  const expectedCode = mode.expectedCode;
  const expectedDetailsCheck = mode.expectedDetails
    ? `
        get stacked diagnostics v_error_detail = pg_exception_detail,
          v_error_code = returned_sqlstate, v_error_message = message_text;
        if v_error_code is distinct from 'P0001' or v_error_detail is distinct from ${sqlLiteral(mode.expectedDetails)} then
          raise exception 'LOY_EXPECTED_REJECTION_DETAIL_%: %', ${sqlLiteral(expectedCode)}, v_error_detail;
        end if;
        raise notice 'LOY_SQL_REJECTION_EVIDENCE: %', jsonb_build_object('code', v_error_code,
          'message', v_error_message, 'details', v_error_detail);`
    : '';
  const requestSql = `${sqlLiteral(JSON.stringify(request))}::jsonb`;
  const opSql = sqlLiteral(operationType);
  const keySql = sqlLiteral(operationKey);
  const digest = `private.financial_operation_hash(${opSql},private.canonical_financial_request_v1(${opSql},v_request),${sqlLiteral(actor)},v_request->>'cash_session_id','lab-station-a')`;
  const execute = `public.pos_execute_financial_operation_v2(${sqlLiteral(tenantKey)},'lab-device-a','lab-device-token-a','lab-admin-session',${keySql},v_hash,${opSql},v_request,${contractSql})->'payload'`;
  const check = isSuccess
    ? `
      if v_response->>'success' is distinct from 'true' then
        raise exception 'LOY_EXPECTED_SUCCESS: %', v_response;
      end if;
      v_receipt := public.pos_get_financial_operation_receipt_v2(${sqlLiteral(tenantKey)},'lab-device-a','lab-device-token-a','lab-admin-session',${keySql},v_hash,${contractSql}) #> '{payload,result}';
      if v_receipt is distinct from v_response then raise exception 'LOY_FIN01_RECEIPT_MISMATCH'; end if;
      v_replay := ${execute};
      if v_replay is distinct from v_response then raise exception 'LOY_FIN01_REPLAY_MISMATCH'; end if;`
    : `
      if v_response->>'success' is distinct from 'false'
         and v_response->>'code' is distinct from ${sqlLiteral(expectedCode)} then
        raise exception 'LOY_EXPECTED_REJECTION_%: %', ${sqlLiteral(expectedCode)}, v_response;
      end if;`;
  const barrier = mode.barrier ? 'select pg_advisory_xact_lock_shared(907001); select pg_sleep(0.75);' : '';
  return `
begin;
${pilotUpsertSql}
${barrier}
do $sale$
declare
  v_request jsonb := ${requestSql};
  v_hash text;
  v_response jsonb;
  v_receipt jsonb;
  v_replay jsonb;
  v_error_detail text;
  v_error_code text;
  v_error_message text;
begin
  v_hash := ${digest};
  ${isSuccess
    ? `v_response := ${execute};${check}`
    : `
      begin
        v_response := ${execute};
      exception when others then
        if sqlerrm <> ${sqlLiteral(expectedCode)} then raise; end if;
        ${expectedDetailsCheck}
        v_response := jsonb_build_object('success', false, 'code', ${sqlLiteral(expectedCode)});
      end;
      ${mode.expectedDetails ? "if v_error_detail is null then raise exception 'LOY_EXPECTED_SQL_EXCEPTION_MISSING'; end if;" : ''}
      if v_response->>'success' = 'true' then raise exception 'LOY_UNEXPECTED_SUCCESS'; end if;
      if v_response->>'code' is not null and v_response->>'code' <> ${sqlLiteral(expectedCode)} then
        raise exception 'LOY_WRONG_REJECTION_CODE: %', v_response;
      end if;`}
end;
$sale$;
commit;`;
}

async function runSale(request, operationKey, options = {}) {
  return runSql(saleOperationSql(request, operationKey, 'sale.cashier_inventory', {
    barrier: options.barrier === true
  }), `sale-${request.sale.id}`);
}

async function runRejectedSale(request, operationKey, expectedCode, operationType = 'sale.cashier_inventory', expectedDetails = null) {
  const sql = saleOperationSql(request, operationKey, operationType, { expectedCode, expectedDetails });
  await runSql(sql, `rejected-${request.sale.id}`);
  const effects = await query(`select
    (select count(*) from public.pos_sales where id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_sale_payments where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_cash_movements where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_inventory_movements where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from private.pos_loyalty_entries where source_sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_financial_operations where idempotency_key=${sqlLiteral(operationKey)})`);
  assert.equal(effects, '0|0|0|0|0|0', `Rejected sale left economic effects: ${request.sale.id}: ${effects}`);
  if (expectedDetails) {
    const log = await readFile(join(evidence, `rejected-${request.sale.id}.log`), 'utf8');
    const matches = [...log.matchAll(/LOY_SQL_REJECTION_EVIDENCE: (\{[^\n]+\})/gu)];
    assert.equal(matches.length, 1, 'Expected exact SQL exception evidence');
    const rejection = JSON.parse(matches[0][1]);
    assert.deepEqual(rejection, { code: 'P0001', message: expectedCode, details: expectedDetails });
    await writeFile(join(evidence, `rejection-${request.sale.id}.json`), JSON.stringify(rejection) + '\n');
  }
}

function cancelSaleSql(saleId, { barrier = false } = {}) {
  const operationType = 'sale.cancel';
  const operationKey = `${saleId}-cancel-key`;
  const request = { sale_id: saleId, reason: `Synthetic LOY test cancellation ${saleId}` };
  const requestSql = `${sqlLiteral(JSON.stringify(request))}::jsonb`;
  const operationSql = sqlLiteral(operationType);
  const keySql = sqlLiteral(operationKey);
  return `
begin;
${pilotUpsertSql}
${barrier ? 'select pg_advisory_xact_lock_shared(907002); select pg_sleep(0.75);' : ''}
do $cancel$
declare
  v_request jsonb := ${requestSql};
  v_hash text;
  v_response jsonb;
begin
  v_hash := private.financial_operation_hash(${operationSql},private.canonical_financial_request_v1(${operationSql},v_request),${sqlLiteral(actor)},null,null);
  v_response := public.pos_execute_financial_operation_v2(${sqlLiteral(tenantKey)},'lab-device-a','lab-device-token-a','lab-admin-session',${keySql},v_hash,${operationSql},v_request,${contractSql})->'payload';
  if v_response->>'success' is distinct from 'true' then raise exception 'LOY_CANCEL_FAILED: %',v_response; end if;
end;
$cancel$;
commit;`;
}

async function runCancelSale(saleId, options = {}) {
  const sql = cancelSaleSql(saleId, options);
  await runSql(sql, `cancel-${saleId}`);
  assert.equal(await query(`select status from public.pos_sales where id=${sqlLiteral(saleId)}`), 'cancelled');
}

function savePolicySql(expectedVersion, policy) {
  const json = `${sqlLiteral(JSON.stringify(policy))}::jsonb`;
  return `
begin;
do $policy$
declare v_result jsonb;
begin
  v_result := public.pos_loyalty_save_program_policy_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',${expectedVersion},${json});
  if v_result->>'success' is distinct from 'true' then raise exception 'LOY_POLICY_SAVE_FAILED: %',v_result; end if;
end;
$policy$;
commit;`;
}

async function savePolicy(expectedVersion, policy, label) {
  const sql = savePolicySql(expectedVersion, policy);
  await runSql(sql, label);
}

async function summary(customerId, label = customerId) {
  const json = await query(`select public.pos_loyalty_customer_summary_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',${sqlLiteral(customerId)})::text`);
  await writeFile(join(evidence, `summary-${label}.json`), `${json}\n`, 'utf8');
  return JSON.parse(json);
}

async function expectedFailure(sql, label, pattern) {
  const result = await sqlOutcome(sql, label);
  assert.equal(result.ok, false, `${label} unexpectedly succeeded`);
  assert.match(result.output, pattern, `${label} failed for an unexpected reason: ${result.output}`);
}

function lifecycleTransitionExpression({ transition, expectedStatus, expectedPolicyVersion, idempotencyKey, confirmation = null }) {
  const confirmationSql = confirmation === null ? 'null' : sqlLiteral(confirmation);
  return `public.pos_loyalty_transition_program_v1(
    ${sqlLiteral(tenantKey)}, 'lab-device-a', 'lab-device-token-a', 'lab-admin-session',
    ${sqlLiteral(transition)}, ${sqlLiteral(expectedStatus)}, ${expectedPolicyVersion},
    ${sqlLiteral(idempotencyKey)}, ${confirmationSql}
  )`;
}

function lifecycleCloseRestitutionScenarioSql({ guarded }) {
  const funding = makeSale({
    saleId: 'loy-close-restitution-funding',
    customerId: 'loy-close-restoration-customer',
    productId: 'loy-wallet-product',
    total: 1000
  });
  const redemption = makeSale({
    saleId: 'loy-close-restitution-redemption',
    customerId: 'loy-close-restoration-customer',
    productId: 'loy-wallet-product',
    total: 1000,
    walletAmount: 30,
    externalMethod: 'cash'
  });
  const suspend = lifecycleTransitionExpression({
    transition: 'suspend', expectedStatus: 'active', expectedPolicyVersion: 3,
    idempotencyKey: `loy-close-restitution-${guarded ? 'fixed' : 'baseline'}-suspend`
  });
  const close = lifecycleTransitionExpression({
    transition: 'close', expectedStatus: 'suspended', expectedPolicyVersion: 3,
    idempotencyKey: `loy-close-restitution-${guarded ? 'fixed' : 'baseline'}-close`,
    confirmation: 'CLOSE PHARMACY WALLET'
  });
  const cancel = transactionBody(cancelSaleSql(redemption.sale.id));
  const closeCheck = guarded
    ? `
      v_close := ${close};
      if v_close->>'success' is distinct from 'false'
         or v_close->>'code' is distinct from 'LOYALTY_RESTORABLE_REDEMPTIONS_OUTSTANDING' then
        raise exception 'LOY_RESTORABLE_REDEMPTION_CLOSE_WAS_NOT_BLOCKED: %', v_close;
      end if;
      v_replay := ${close};
      if v_replay->>'success' is distinct from 'false'
         or v_replay->>'idempotent_replay' is distinct from 'true'
         or v_replay->>'code' is distinct from 'LOYALTY_RESTORABLE_REDEMPTIONS_OUTSTANDING' then
        raise exception 'LOY_RESTORABLE_REDEMPTION_CLOSE_REPLAY_MISMATCH: %', v_replay;
      end if;`
    : `
      v_close := ${close};
      if v_close->>'success' is distinct from 'true' or v_close->>'program_status' is distinct from 'closed' then
        raise exception 'LOY_BASELINE_CLOSE_DID_NOT_REPRODUCE_DEFECT: %', v_close;
      end if;
      v_replay := ${close};
      if v_replay->>'success' is distinct from 'true'
         or v_replay->>'idempotent_replay' is distinct from 'true' then
        raise exception 'LOY_BASELINE_CLOSE_REPLAY_MISMATCH: %', v_replay;
      end if;`;
  const afterCancel = guarded
    ? `
      if (select status from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet') is distinct from 'suspended'
         or (select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-close-restoration-customer') <> 30 then
        raise exception 'LOY_GUARDED_CANCEL_DID_NOT_PRESERVE_RESTITUTED_RIGHTS';
      end if;
      v_summary := public.pos_loyalty_customer_summary_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','loy-close-restoration-customer');
      if v_summary->>'can_redeem' is distinct from 'true' or v_summary->>'program_status' is distinct from 'suspended' then
        raise exception 'LOY_RESTITUTION_NOT_USABLE_WHILE_SUSPENDED: %', v_summary;
      end if;
      v_close := ${lifecycleTransitionExpression({
        transition: 'close', expectedStatus: 'suspended', expectedPolicyVersion: 3,
        idempotencyKey: 'loy-close-restitution-fixed-close-after-restore',
        confirmation: 'CLOSE PHARMACY WALLET'
      })};
      if v_close->>'success' is distinct from 'false'
         or v_close->>'code' is distinct from 'LOYALTY_CUSTOMER_BALANCES_OUTSTANDING' then
        raise exception 'LOY_RESTORED_BALANCE_CLOSE_WAS_NOT_BLOCKED: %', v_close;
      end if;`
    : `
      if (select status from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet') is distinct from 'closed'
         or (select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-close-restoration-customer') <> 30 then
        raise exception 'LOY_BASELINE_CANCEL_DID_NOT_REPRODUCE_UNUSABLE_RESTITUTION';
      end if;
      v_summary := public.pos_loyalty_customer_summary_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','loy-close-restoration-customer');
      if v_summary->>'can_redeem' is distinct from 'false' then
        raise exception 'LOY_BASELINE_CLOSED_PROGRAM_STILL_REDEEMABLE: %', v_summary;
      end if;`;

  return `begin;
${transactionBody(savePolicySql(1, { monthly_budget: 1000, issuance_enabled: true, redemption_enabled: true }))}
${transactionBody(saleOperationSql(funding, 'loy-close-restitution-funding-key'))}
${transactionBody(savePolicySql(2, { monthly_budget: 1000, issuance_enabled: false, redemption_enabled: true }))}
${transactionBody(saleOperationSql(redemption, 'loy-close-restitution-redemption-key'))}
do $precondition$
begin
  if (select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-close-restoration-customer') <> 0
     or (select deficit_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-close-restoration-customer') <> 0
     or not exists (
       select 1 from private.pos_loyalty_redemption_allocations a
       join private.pos_loyalty_entries e on e.license_id=a.license_id and e.program_id=a.program_id and e.account_id=a.account_id and e.id=a.redemption_entry_id
       join public.pos_sales s on s.license_id=e.license_id and s.id=e.source_sale_id
       where a.license_id='00000000-0000-0000-0000-000000000001'
         and a.program_id=(select id from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet')
         and e.source_sale_id=${sqlLiteral(redemption.sale.id)}
         and a.amount=30 and a.restored_amount=0 and s.cancelled_at is null
     ) then
    raise exception 'LOY_CLOSE_RESTITUTION_PRECONDITION_FAILED';
  end if;
end;
$precondition$;
do $suspend$
declare v_result jsonb;
begin
  v_result := ${suspend};
  if v_result->>'success' is distinct from 'true' or v_result->>'program_status' is distinct from 'suspended' then
    raise exception 'LOY_CLOSE_RESTITUTION_SUSPEND_FAILED: %', v_result;
  end if;
end;
$suspend$;
do $close$
declare v_close jsonb; v_replay jsonb; v_summary jsonb;
begin
  ${closeCheck}
end;
$close$;
${cancel}
do $post_cancel$
declare v_summary jsonb; v_close jsonb;
begin
  if not exists (
    select 1 from private.pos_loyalty_entries e
    join private.pos_loyalty_redemption_allocations a on a.license_id=e.license_id and a.program_id=e.program_id and a.account_id=e.account_id and a.redemption_entry_id=e.id
    where e.license_id='00000000-0000-0000-0000-000000000001'
      and e.source_sale_id=${sqlLiteral(redemption.sale.id)} and e.event_type='redeem'
      and a.restored_amount=a.amount
      and exists (select 1 from private.pos_loyalty_entries r where r.license_id=e.license_id and r.account_id=e.account_id and r.event_type='redemption_restitution' and r.reference_entry_id=e.id and r.amount=a.amount)
  ) then raise exception 'LOY_REDEMPTION_RESTITUTION_LEDGER_MISMATCH'; end if;
  ${afterCancel}
end;
$post_cancel$;
rollback;`;
}

async function runLifecycleCloseRestitutionRegression() {
  await runSql(lifecycleCloseRestitutionScenarioSql({ guarded: false }), 'loy-int-01-close-restitution-before-fix');
  await runFile(resolve(root, 'supabase/migrations/20261220003000_loy_int_01_pending_restitution_close_guard.sql'), 'loy-int-01-close-restitution-guard');
  await runSql(lifecycleCloseRestitutionScenarioSql({ guarded: true }), 'loy-int-01-close-restitution-after-fix');
}

async function runLifecycleCloseRestitutionRace() {
  const funding = makeSale({
    saleId: 'loy-close-race-funding',
    customerId: 'loy-close-restoration-customer',
    productId: 'loy-wallet-product',
    total: 1000
  });
  const redemption = makeSale({
    saleId: 'loy-close-race-redemption',
    customerId: 'loy-close-restoration-customer',
    productId: 'loy-wallet-product',
    total: 1000,
    walletAmount: 30,
    externalMethod: 'cash'
  });
  await savePolicy(1, { monthly_budget: 1000, issuance_enabled: true, redemption_enabled: true }, 'loy-close-race-policy-issuance');
  await runSale(funding, 'loy-close-race-funding-key');
  await savePolicy(2, { monthly_budget: 1000, issuance_enabled: false, redemption_enabled: true }, 'loy-close-race-policy-redemption');
  await runSale(redemption, 'loy-close-race-redemption-key');
  const emptyBalance = await query("select spendable_balance || '|' || deficit_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-close-restoration-customer'");
  assert.equal(emptyBalance, '0.000000|0.000000', `Race precondition did not empty wallet: ${emptyBalance}`);
  const suspended = JSON.parse(await query(`select ${lifecycleTransitionExpression({
    transition: 'suspend', expectedStatus: 'active', expectedPolicyVersion: 3,
    idempotencyKey: 'loy-close-race-suspend'
  })}::text`));
  assert.equal(suspended.success, true);

  const closeExpression = lifecycleTransitionExpression({
    transition: 'close', expectedStatus: 'suspended', expectedPolicyVersion: 3,
    idempotencyKey: 'loy-close-race-close', confirmation: 'CLOSE PHARMACY WALLET'
  });
  const closeSql = `begin;
select pg_advisory_xact_lock_shared(907002); select pg_sleep(0.75);
do $close_race$ begin perform ${closeExpression}; end; $close_race$;
commit;`;
  const race = await Promise.allSettled([
    runSql(closeSql, 'loy-close-restoration-close-cancel-race'),
    runCancelSale(redemption.sale.id, { barrier: true })
  ]);
  for (const result of race) if (result.status === 'rejected') throw result.reason;

  const closeCode = await query("select result->>'code' from private.pos_loyalty_program_lifecycle_events where license_id='00000000-0000-0000-0000-000000000001' and idempotency_key='loy-close-race-close'");
  assert.ok(
    ['LOYALTY_RESTORABLE_REDEMPTIONS_OUTSTANDING', 'LOYALTY_CUSTOMER_BALANCES_OUTSTANDING'].includes(closeCode),
    `Concurrent close was not rejected safely: ${closeCode}`
  );
  const finalState = await query("select p.status || '|' || a.spendable_balance || '|' || a.deficit_balance || '|' || s.status from private.pos_loyalty_programs p join private.pos_loyalty_accounts a on a.license_id=p.license_id and a.program_id=p.id join public.pos_sales s on s.license_id=p.license_id and s.id='loy-close-race-redemption' where p.license_id='00000000-0000-0000-0000-000000000001' and p.program_key='pharmacy.wallet' and a.customer_id='loy-close-restoration-customer'");
  assert.equal(finalState, 'suspended|30.000000|0.000000|cancelled', `Close/cancel race lost restitution or closed the program: ${finalState}`);
  const finalSummary = await summary('loy-close-restoration-customer', 'loy-close-race-restored');
  assert.equal(finalSummary.can_redeem, true);
  assert.equal(finalSummary.program_status, 'suspended');
  assert.equal(await query("select count(*) from private.pos_loyalty_entries where source_sale_id='loy-close-race-redemption' and event_type='redemption_restitution'"), '1');
  assert.equal(await query("select count(*) from private.pos_loyalty_redemption_allocations where restored_amount=amount and redemption_entry_id=(select id from private.pos_loyalty_entries where source_sale_id='loy-close-race-redemption' and event_type='redeem')"), '1');
}

const endpoint = await query("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(endpoint, new RegExp(`^127\\.0\\.0\\.1\\|${process.env.PGDATABASE}\\|17[0-9]{4}$`, 'u'));
await writeFile(join(evidence, 'endpoint.txt'), `${endpoint}\n`, 'utf8');

await runFile(join(fixture, '00-schema-compat.sql'), '00-schema-compat');
await runFile(resolve(root, 'supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql'), 'candidate-migration');
await runFile(resolve(root, 'supabase/migrations/20261223050000_loy_checkout_eligibility_01.sql'), 'loy-checkout-eligibility-01-migration');
if (lifecycleRestitutionOnly) {
  await runFile(resolve(root, 'supabase/migrations/20261220001155_loy_int_01_program_lifecycle.sql'), 'loy-int-01-lifecycle-baseline');
}
await runFile(resolve(root, 'supabase/tests/loy_foundation_01_schema_contract.sql'), 'schema-contract');
await runFile(resolve(root, 'supabase/tests/loy_checkout_eligibility_01_schema_contract.sql'), 'loy-checkout-eligibility-01-schema-contract');
await runFile(join(fixture, '01-seed.sql'), '01-seed');

if (lifecycleRestitutionOnly) {
  await runLifecycleCloseRestitutionRegression();
  await runLifecycleCloseRestitutionRace();
  await writeFile(join(evidence, 'result.json'), JSON.stringify({
    status: 'PASS',
    database: endpoint,
    assertions: [
      'baseline reproduces close success at zero balance before a redemption sale is canceled',
      'baseline cancellation restores rights that a closed program cannot redeem',
      'fixed close rejects a pending, un-restored redemption allocation and idempotently replays the rejection',
      'cancellation after rejection restores spendable rights while the suspended program remains redeemable',
      'fixed close also rejects the restored positive customer balance',
      'concurrent close and cancellation cannot close the program or strand the restored rights'
    ]
  }, null, 2) + '\n', 'utf8');
  await new Promise((resolveOutput) => process.stdout.write(
    '[LOY-INT-01 close/restitution] PASS: disposable PostgreSQL 17 regression and race fixture completed.\n',
    resolveOutput
  ));
  process.exit(0);
}

// Only after the loopback, database and PG17 checks above. Replace just the
// budget clock in this disposable clone. Expirations keep their real clock.
{
  await runFile(resolve(root, 'supabase/migrations/20261220001155_loy_int_01_program_lifecycle.sql'), 'lifecycle');
  await runFile(resolve(root, 'supabase/migrations/20261220003000_loy_int_01_pending_restitution_close_guard.sql'), 'guard');
  const cad = await readFile(resolve(root, 'supabase/migrations/20261207232757_20261207120000_cad_reliability_01.sql'), 'utf8');
  await runSql(`alter table public.business_profiles add column if not exists timezone text;
    insert into public.business_profiles(license_id,business_name,timezone)
    values ('00000000-0000-0000-0000-000000000001','Calendar A','America/Merida'),
           ('00000000-0000-0000-0000-000000000002','Calendar B','Asia/Tokyo') on conflict (license_id) do update set timezone=excluded.timezone;
    ${cad.slice(cad.indexOf('create or replace function'), cad.indexOf('service_role;') + 'service_role;'.length)}`, 'cad');
  const clock = (green, instant, from = 'clock_timestamp()') => `do $clock$
    declare f record; anchor text;
    begin
      for f in select proname, pg_get_functiondef(oid) as body from pg_proc
        where proname in ('pos_loyalty_process_financial_sale_v1','pos_loyalty_get_program_policy_v1','pos_loyalty_transition_program_v1')
      loop
        anchor := ${green ? `'private.pos_loyalty_budget_month_v1(' ||
          case when f.proname like '%process%' then 'p' else 'v' end || '_license_id, clock_timestamp())'` :
          `$a$date_trunc('month', clock_timestamp())::date$a$`};
        anchor := replace(anchor, 'clock_timestamp()', $old$${from}$old$);
        if position(anchor in f.body)=0 then raise exception 'clock anchor missing'; end if;
        execute replace(f.body, anchor, replace(anchor, $old$${from}$old$, $t$'${instant}'::timestamptz$t$));
      end loop;
    end $clock$;`;
  const policy = "public.pos_loyalty_get_program_policy_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session')";
  const usage = `select (${policy}->>'monthly_budget_used')::numeric::int`;
  const before = '2027-01-01 05:59:59+00';
  const sale = makeSale({ saleId: 'loy-calendar-red', customerId: 'loy-budget-customer-1', productId: 'loy-budget-product-1', total: 100 });
  const red = await query(`begin; set local timezone='UTC'; ${clock(false, before)}
    ${transactionBody(saleOperationSql(sale, 'loy-calendar-red-key'))}
    select period_start from private.pos_loyalty_period_budgets; rollback;`);
  assert.match(red, /2027-01-01/);
  console.log('RED FIN01 at 23:59:59 Merida', red);
  // Simulate only the two recorded CLI arrays. The older inventory digest is
  // checked by the overlay tests, never fabricated in the database.
  const { parseSqlStatements } = await import('./ecom-free-local-720-overlay.mjs');
  const probe = await readFile(resolve(root, 'scripts/supabase/loy-monthly-budget-timezone-01-catalog-probe.sql'), 'utf8');
  const record = async (file) => {
    const statements = parseSqlStatements(await readFile(resolve(root, 'supabase/migrations', file), 'utf8'));
    return `insert into supabase_migrations.schema_migrations values
      ('${file.slice(0,14)}','${file.slice(15,-4)}',array[${statements.map(sqlLiteral).join(',')}]);`;
  };
  const candidate = '20261229120000_loy_monthly_budget_timezone_01.sql';
  const checkCatalog = async (applied) => {
    const result = await query(`begin;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations(version text, name text, statements text[]);
      ${await record('20261228120000_sales_history_receipt_loyalty.sql')}
      ${applied ? await record(candidate) : ''}
      ${probe}
      rollback;`);
    assert.match(result, applied ? /\|t\|[a-f0-9]{64}/ : /\|t\|pending/);
  };
  await checkCatalog(false);
  await runFile(resolve(root, 'supabase/migrations', candidate), 'budget-migration');
  await checkCatalog(true);
  await runFile(join(fixture, '02-budget-calendar.sql'), 'calendar-matrix');
  await runFile(resolve(root, 'supabase/migrations/20261220061144_loyalty_fin01_v2_activation_gate.sql'), 'fin01-gate');
  // Reconstruct the actor-bound settings_data RPC and its legacy delegate.
  const migration = (file) => readFile(resolve(root, 'supabase/migrations', file), 'utf8');
  const legacy = await migration('20260615223751_harden_license_storage_and_trials.sql');
  const profile = await migration('20261112192000_apparel_layaway_timezone_and_payment_deadline.sql');
  const writer = 'function public.save_business_profile_secure(';
  await runSql(legacy.slice(legacy.indexOf('create or replace ' + writer), legacy.indexOf('$$;', legacy.indexOf(writer)) + 3)
    .replace(writer, 'function public.save_business_profile_secure_unlimited(') + '\n' +
    profile.slice(profile.indexOf('CREATE OR REPLACE FUNCTION public.save_business_profile_secure('),
      profile.indexOf('$function$;', profile.indexOf('CREATE OR REPLACE FUNCTION public.save_business_profile_secure(')) + 11),
  'settings-writer');
  const changeZone = (tz, staff = false) => `public.save_business_profile_secure('lab-license-a',
    ${staff ? "'lab-device-b','lab-device-token-b','lab-staff-session'" : "'lab-device-a','lab-device-token-a','lab-admin-session'"},
    '{"name":"Calendar A","business_type":["farmacia"],"timezone":"${tz}"}'::jsonb)`;
  const draft = "update private.pos_loyalty_programs set status='draft' where program_key='pharmacy.wallet'";
  const activate = lifecycleTransitionExpression({ transition: 'activate', expectedStatus: 'draft', expectedPolicyVersion: 1,
    idempotencyKey: 'calendar-activate-first', confirmation: 'ACTIVATE PHARMACY WALLET' });
  const attackTime = '2026-12-31 15:00:00+00';
  const contenders = (month) => [1, 2].map(i => makeSale({
    saleId: `loy-budget-${month}-${i}`, customerId: `loy-budget-customer-${i}`,
    productId: `loy-budget-product-${i}`, total: 100
  }));
  const race = contenders('sale');
  const legacySales = (instrument) => `${draft}; select ${activate};
    ${instrument ? clock(true, attackTime) : ''}
    ${race.map(r => transactionBody(saleOperationSql(r, r.sale.id + '-key'))).join('\n')}`;
  const early = await query(`begin; ${legacySales(true)}
    ${usage}; select ${changeZone('Asia/Tokyo')};
    select private.pos_loyalty_budget_month_v1('00000000-0000-0000-0000-000000000001','${attackTime}');
    ${usage}; rollback;`);
  assert.match(early, /\n5\n.*Asia\/Tokyo.*\n2027-01-01\n0\n/);
  console.log('RED #751: settings moved December usage 5 to January usage 0');
  const pinFile = '20261230120000_loy_budget_timezone_pin_01.sql';
  const pinSql = await migration(pinFile);
  const pinProbe = await readFile(resolve(root, 'scripts/supabase/loy-budget-timezone-pin-01-catalog-probe.sql'), 'utf8');
  const licenseB = '00000000-0000-0000-0000-000000000002';
  const second = `insert into private.pos_loyalty_programs(license_id,program_key,adapter_key,unit_code,status)
    values ('${licenseB}','pharmacy.wallet','pharmacy.margin_v1','MXN',`;
  // Apply inside a rollback against real historical consumption. Do not
  // instrument the clock until after the definition guards have run.
  const fingerprint = `select md5(concat_ws('|',${['entries', 'accounts', 'rights_lots', 'period_budgets', 'program_policies']
    .map(table => `(select jsonb_agg(to_jsonb(t) order by to_jsonb(t)) from private.pos_loyalty_${table} t)`).join(',')}))`;
  const migrated = await query(`begin;
    ${legacySales(false)}
    ${second}'closed');
    ${fingerprint};
    ${pinSql.slice(pinSql.indexOf('set local'), pinSql.lastIndexOf('commit;'))}
    ${fingerprint};
    select status,budget_timezone from private.pos_loyalty_programs order by status;
    rollback;`);
  const hashes = migrated.match(/^[a-f0-9]{32}$/gm);
  assert.equal(hashes?.length, 2);
  assert.equal(hashes[0], hashes[1]);
  assert.match(migrated, /active\|America\/Merida\nclosed\|Asia\/Tokyo/);

  const verifyPin = async (applied) => {
    const result = await query(`begin;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations(version text, name text, statements text[]);
      ${await record('20261228120000_sales_history_receipt_loyalty.sql')}
      ${await record(candidate)}
      ${applied ? await record(pinFile) : ''}
      ${pinProbe}
      rollback;`);
    assert.match(result, applied ? /\|t\|[a-f0-9]{64}/ : /\|t\|pending/);
  };
  // Seed the pre-pilot historical sale before enrolling B for both activation tests.
  await runSql("insert into public.pos_sales (id,license_id,subtotal,total,amount_paid,balance_due) values ('loy-fk-sale-b','00000000-0000-0000-0000-000000000002',1,1,1,0);", 'seed-cross-tenant-sale');
  await runSql(`${draft}; ${pilotUpsertSql.replace('000000000001', '000000000002')}`, 'pre-pin');
  await verifyPin(false);
  await runFile(resolve(root, 'supabase/migrations', pinFile), 'pin-migration');
  await verifyPin(true);
  await runFile(resolve(root, 'supabase/migrations/20261230130000_loy_exclusions_catalog_01.sql'), 'loy-exclusions-catalog-01-migration');
  await runFile(resolve(root, 'supabase/tests/loy_exclusions_catalog_01_postgres.sql'), 'loy-exclusions-catalog-01-postgres-contract');
  await runFile(resolve(root, 'supabase/migrations/20261230133000_loy_policy_closed_guard_01.sql'), 'loy-policy-closed-guard-01-migration');
  await runFile(resolve(root, 'supabase/tests/loy_policy_closed_guard_01_postgres.sql'), 'loy-policy-closed-guard-01-postgres-contract');
  const concurrency = await exec(process.execPath, [
    resolve(root, 'scripts/supabase/loy-policy-closed-guard-01-concurrency.mjs'), '--isolated-fixture'
  ], { env, windowsHide: true, maxBuffer: 10_000_000 });
  await writeFile(join(evidence, 'loy-policy-closed-guard-01-concurrency-runner.log'),
    `${concurrency.stdout || ''}\n${concurrency.stderr || ''}`, 'utf8');
  assert.equal(await query("select budget_timezone is null from private.pos_loyalty_programs where status='draft'"), 't');
  const profileChange = async (tz) => {
    const result = JSON.parse(await query('select ' + changeZone(tz)));
    assert.equal(result.timezone, tz);
  };
  await profileChange('Asia/Tokyo');
  assert.equal(await query(`select ${policy}->>'budget_timezone'`), 'Asia/Tokyo');
  await profileChange('America/Merida');
  assert.equal(await query(`select ${activate}->>'budget_timezone'`), 'America/Merida');
  assert.match(await query(`begin;
    update public.license_devices set is_active=true,security_token='lab-device-token-b' where device_fingerprint='lab-device-b';
    update public.license_staff_sessions set revoked_at=null where staff_user_id='00000000-0000-0000-0000-0000000000ab';
    select ${changeZone('Asia/Tokyo', true)}->>'code'; rollback;`), /SETTINGS_PERMISSION_DENIED/);
  await expectedFailure("update private.pos_loyalty_programs set budget_timezone='Europe/Paris';",
    'immutable-calendar', /LOYALTY_BUDGET_CALENDAR_IMMUTABLE/);
  await expectedFailure("select private.pos_loyalty_budget_month_v1(gen_random_uuid(),now());",
    'missing-calendar', /query returned no rows/);
  await runSql(clock(true, attackTime), 'clock-december');
  assert.equal(await query(usage), '0');
  // The pilot is already seeded. Avoid serializing contenders on its upsert.
  const compete = (requests) => Promise.all(requests.map(request => runSql(saleOperationSql(request, request.sale.id + '-key',
    'sale.cashier_inventory', { barrier: true }).replace(pilotUpsertSql, ''), request.sale.id)));
  await compete(race);
  assert.equal(await query(usage), '5');
  await profileChange('Asia/Tokyo');
  const calendarPolicy = JSON.parse(await query('select ' + policy));
  assert.equal(calendarPolicy.business_timezone, 'Asia/Tokyo');
  assert.equal(calendarPolicy.budget_timezone, 'America/Merida');
  assert.equal(calendarPolicy.monthly_budget_used, 5);
  // Exercise a second, newly created draft under the real activation trigger.
  const isolated = await query(`begin;
    ${second}'draft');
    update private.pos_loyalty_programs set status='active' where license_id='${licenseB}';
    select budget_timezone,private.pos_loyalty_budget_month_v1(license_id,'${attackTime}')
      from private.pos_loyalty_programs order by license_id;
    rollback;`);
  assert.match(isolated, /America\/Merida\|2026-12-01\nAsia\/Tokyo\|2027-01-01/);
  await runSale(sale, 'loy-calendar-red-key');
  const reconcile = `select
    (select count(*) from public.pos_sales where id like 'loy-budget-%' or id='loy-calendar-red'),
    (select sum(amount)::int from public.pos_sale_payments where sale_id like 'loy-budget-%' or sale_id='loy-calendar-red'),
    (select sum(amount)::int from public.pos_cash_movements where sale_id like 'loy-budget-%' or sale_id='loy-calendar-red'),
    (select sum(stock)::int from public.pos_products where id like 'loy-budget-%'),
    (select array_agg(amount::int order by amount) from private.pos_loyalty_entries where event_type='earn'),
    (select sum(available_amount)::int from private.pos_loyalty_rights_lots where expires_at>clock_timestamp()),
    (select sum(deficit_balance)::int from private.pos_loyalty_accounts),
    (select string_agg(period_start||'='||used_amount::int,',' order by period_start) from private.pos_loyalty_period_budgets)`;
  const december = await query(reconcile);
  assert.equal(december, '3|300|300|19997|{2,3}|5|0|2026-12-01=5');
  const transition = async (action, key, version) => JSON.parse(await query('select ' + lifecycleTransitionExpression({
    transition: action, expectedStatus: action === 'suspend' ? 'active' : 'suspended',
    expectedPolicyVersion: version, idempotencyKey: 'calendar-transition-' + key,
    confirmation: action === 'resume' ? 'ACTIVATE PHARMACY WALLET' : null
  })));
  await profileChange('America/Merida');
  assert.equal(await query(reconcile), december);
  await profileChange('Asia/Tokyo');
  assert.equal((await transition('suspend', 'pause', 1)).budget_timezone, 'America/Merida');
  await savePolicy(1, { monthly_budget: 2, issuance_enabled: true, redemption_enabled: true }, 'lower-budget');
  assert.equal((await transition('resume', 'december', 2)).code, 'LOYALTY_MONTHLY_BUDGET_BELOW_USAGE');
  await runSql(clock(true, before, `'${attackTime}'::timestamptz`), 'clock-last-second');
  assert.equal(await query(usage), '5');
  await runSql(clock(true, '2027-01-01 06:00:00+00', `'${before}'::timestamptz`), 'clock-january');
  assert.equal(await query(usage), '0');
  assert.equal((await transition('resume', 'january', 2)).budget_timezone, 'America/Merida');
  await runSale(race[0], 'loy-budget-sale-1-key');
  assert.equal(await query(reconcile), december);
  await compete(contenders('january'));
  assert.equal(await query(usage), '2');
  assert.equal(await query(reconcile), '5|500|500|19995|{2,2,3}|7|0|2026-12-01=5,2027-01-01=2');
  const winner = await query(`select source_sale_id from private.pos_loyalty_entries
    where source_sale_id like 'loy-budget-january-%' and event_type='earn'`);
  assert.match(winner, /^loy-budget-january-[12]$/);
  await runCancelSale(winner);
  assert.equal(await query(usage), '2');
  console.log('GREEN FIN01', december, 'January cap 2, unchanged after cancellation');
}

let policyVersion = Number(await query("select current_policy_version from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet'"));
await savePolicy(policyVersion, { monthly_budget: 1000, minimum_available_balance: 10, issuance_enabled: true, redemption_enabled: true }, 'policy-budget-open');
policyVersion += 1;

const mainFunding = makeSale({ saleId: 'loy-wallet-funding-main', customerId: 'loy-wallet-customer', productId: 'loy-wallet-product', total: 1000 });
await runSale(mainFunding, 'loy-wallet-funding-main-key');
const mainSummary = await summary('loy-wallet-customer', 'main-funded');
assert.equal(mainSummary.can_redeem, true);
assert.equal(Number(mainSummary.spendable_balance), 30);
assert.equal(mainSummary.policy.redemption_enabled, true, 'POS summary omitted the active policy');
assert.deepEqual(mainSummary.policy.excluded_product_ids, []);
assert.deepEqual(Object.keys(mainSummary.policy).sort(), [
  'excluded_category_ids', 'excluded_laboratory_ids', 'excluded_product_ids',
  'maximum_redemption_percent', 'redemption_enabled'
]);

const eligibilityFunding = makeSale({
  saleId: 'loy-eligibility-funding', customerId: 'loy-eligibility-customer',
  productId: 'loy-wallet-product', total: 1000
});
await runSale(eligibilityFunding, 'loy-eligibility-funding-key');
const uncategorizedEligibilityRejection = makeSale({
  saleId: 'loy-eligibility-uncategorized', customerId: 'loy-eligibility-customer',
  productId: 'loy-eligibility-uncategorized-product', total: 100, walletAmount: 3, externalMethod: 'cash',
  extraRequest: {
    items: [{
      id: 'loy-eligibility-uncategorized-line', product_id: 'loy-eligibility-uncategorized-product',
      product_name: 'Uncategorized OTC product', category_id: null,
      quantity: 1, unit_price: 100, unit_cost: 1, line_subtotal: 100, line_total: 100
    }]
  }
});
const uncategorizedStock = await query("select stock from public.pos_products where id='loy-eligibility-uncategorized-product'");
await runRejectedSale(
  uncategorizedEligibilityRejection,
  'loy-eligibility-uncategorized-key',
  'LOYALTY_REDEMPTION_LIMIT_EXCEEDED',
  'sale.cashier_inventory',
  'LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1'
);
assert.equal(await query("select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-eligibility-customer'"), '30.000000');
assert.equal(await query("select stock from public.pos_products where id='loy-eligibility-uncategorized-product'"), uncategorizedStock);

const mixedEligibleCart = makeSale({
  saleId: 'loy-eligibility-mixed-valid', customerId: 'loy-eligibility-customer',
  productId: 'loy-eligibility-valid-product', total: 100, walletAmount: 3, externalMethod: 'cash',
  extraRequest: {
    items: [
      {
        id: 'loy-eligibility-mixed-eligible-line', product_id: 'loy-eligibility-valid-product',
        category_id: 'loy-category', quantity: 1, unit_price: 15, unit_cost: 1,
        line_subtotal: 15, line_total: 15
      },
      {
        id: 'loy-eligibility-mixed-uncategorized-line', product_id: 'loy-eligibility-uncategorized-mixed',
        category_id: null, quantity: 1, unit_price: 85, unit_cost: 1,
        line_subtotal: 85, line_total: 85
      }
    ]
  }
});
await runSale(mixedEligibleCart, 'loy-eligibility-mixed-valid-key');
assert.equal(await query("select count(*) from public.pos_sales where id='loy-eligibility-mixed-valid'"), '1');
assert.equal(await query("select count(*) from public.pos_sale_payments where sale_id='loy-eligibility-mixed-valid' and method='loyalty_wallet' and amount=3"), '1');
assert.equal(await query("select count(*) from public.pos_sale_payments where sale_id='loy-eligibility-mixed-valid' and method='cash' and amount=97"), '1');

const belowTen = makeSale({
  saleId: 'loy-wallet-under-ten', customerId: 'loy-wallet-customer', productId: 'loy-tender-product',
  total: 100, walletAmount: 5, externalMethod: 'cash'
});
await runSale(belowTen, 'loy-wallet-under-ten-key');
assert.ok(Number((await summary('loy-wallet-customer', 'below-ten-redemption')).spendable_balance) > 10);
await runCancelSale(belowTen.sale.id);
assert.equal(await query(`select count(*) from private.pos_loyalty_entries where source_sale_id='loy-wallet-under-ten' and event_type in ('issuance_reversal','redemption_restitution')`), '2');
assert.equal(Number(await query("select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-customer'")), 30);

const deficitRedemption = makeSale({
  saleId: 'loy-wallet-deficit-redemption', customerId: 'loy-wallet-customer', productId: 'loy-tender-product',
  total: 100, walletAmount: 5, externalMethod: 'card'
});
await runSale(deficitRedemption, 'loy-wallet-deficit-redemption-key');
await runCancelSale(mainFunding.sale.id);
assert.equal(Number(await query("select deficit_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-customer'")), 5);
await runCancelSale(deficitRedemption.sale.id);
assert.equal(await query("select spendable_balance || '|' || deficit_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-customer'"), '0.000000|0.000000');
assert.ok(Number(await query("select count(*) from private.pos_loyalty_entries where account_id=(select id from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-customer') and event_type in ('deficit','deficit_recovery')")) >= 2);

const underThreshold = makeSale({
  saleId: 'loy-wallet-below-available-threshold', customerId: 'loy-wallet-customer', productId: 'loy-tender-product',
  total: 100, walletAmount: 1, externalMethod: 'cash'
});
await runRejectedSale(underThreshold, 'loy-wallet-below-available-threshold-key', 'LOYALTY_BALANCE_BELOW_MINIMUM_AVAILABLE');

const tenderFunding = makeSale({ saleId: 'loy-wallet-funding-tenders', customerId: 'loy-wallet-tenders', productId: 'loy-wallet-product', total: 1000 });
await runSale(tenderFunding, 'loy-wallet-funding-tenders-key');
for (const [label, method] of [['cash', 'cash'], ['card', 'card'], ['transfer', 'transfer']]) {
  const request = makeSale({
    saleId: `loy-wallet-tender-${label}`, customerId: 'loy-wallet-tenders', productId: 'loy-tender-product',
    total: 100, walletAmount: 1, externalMethod: method
  });
  await runSale(request, `loy-wallet-tender-${label}-key`);
  assert.equal(await query(`select count(*) from public.pos_sale_payments where sale_id=${sqlLiteral(request.sale.id)} and method='loyalty_wallet' and amount=1`), '1');
  assert.equal(await query(`select count(*) from public.pos_sale_payments where sale_id=${sqlLiteral(request.sale.id)} and method=${sqlLiteral(method)} and amount=99`), '1');
}

const tenderBalance = Number(await query("select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-tenders'"));
const insufficientAmount = Number((tenderBalance + 0.01).toFixed(2));
const insufficient = makeSale({
  saleId: 'loy-wallet-insufficient', customerId: 'loy-wallet-tenders', productId: 'loy-wallet-product',
  total: 1000, walletAmount: insufficientAmount, externalMethod: 'card'
});
const insufficientStock = await query("select stock from public.pos_products where id='loy-wallet-product'");
await runRejectedSale(insufficient, 'loy-wallet-insufficient-key', 'LOYALTY_BALANCE_INSUFFICIENT');
assert.equal(await query("select stock from public.pos_products where id='loy-wallet-product'"), insufficientStock, 'Rejected redemption changed product inventory');

policyVersion = Number(await query("select current_policy_version from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet'"));
await savePolicy(policyVersion, { monthly_budget: 1000, issuance_enabled: false, redemption_enabled: true }, 'policy-issuance-paused');
policyVersion += 1;
const raceBalance = Number(await query("select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-wallet-tenders'"));
const raceWalletAmount = Number(((Math.floor(raceBalance * 100 / 2) + 1) / 100).toFixed(2));
const walletRace1 = makeSale({ saleId: 'loy-wallet-race-1', customerId: 'loy-wallet-tenders', productId: 'loy-wallet-race-product-1', total: 1000, walletAmount: raceWalletAmount, externalMethod: 'card' });
const walletRace2 = makeSale({ saleId: 'loy-wallet-race-2', customerId: 'loy-wallet-tenders', productId: 'loy-wallet-race-product-2', total: 1000, walletAmount: raceWalletAmount, externalMethod: 'transfer' });
const walletRace = await Promise.allSettled([
  runSale(walletRace1, 'loy-wallet-race-1-key', { barrier: true }),
  runSale(walletRace2, 'loy-wallet-race-2-key', { barrier: true })
]);
const walletRaceSuccesses = walletRace.filter((result) => result.status === 'fulfilled');
const walletRaceFailures = walletRace.filter((result) => result.status === 'rejected');
assert.equal(walletRaceSuccesses.length, 1, `Wallet race committed ${walletRaceSuccesses.length} sales`);
assert.equal(walletRaceFailures.length, 1, 'Wallet race should reject exactly one competing redemption');
assert.match(String(walletRaceFailures[0].reason), /LOYALTY_BALANCE_INSUFFICIENT/);
const walletRaceEffects = await query("select count(*) from public.pos_sales where id in ('loy-wallet-race-1','loy-wallet-race-2')");
assert.equal(walletRaceEffects, '1', 'Wallet race left more or fewer than one committed sale');

policyVersion = Number(await query("select current_policy_version from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet'"));
await savePolicy(policyVersion, { monthly_budget: 1000, issuance_enabled: true, redemption_enabled: true }, 'policy-issuance-resumed');

const expirySale = makeSale({ saleId: 'loy-expiry-sale', customerId: 'loy-expiry-customer', productId: 'loy-expiry-product', total: 100 });
await runSale(expirySale, 'loy-expiry-sale-key');
await runSql(`update private.pos_loyalty_rights_lots
set expires_at = clock_timestamp() - interval '1 second'
where license_id='00000000-0000-0000-0000-000000000001'
  and source_entry_id=(select id from private.pos_loyalty_entries where source_sale_id='loy-expiry-sale' and event_type='earn');`, 'expire-unvisited-account');
assert.equal(await query("select spendable_balance from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id='loy-expiry-customer'"), '3.000000');
assert.equal(await query("select count(*) from private.pos_loyalty_entries where source_sale_id='loy-expiry-sale' and event_type='expiry'"), '0');
const aggregate = JSON.parse(await query("select public.pos_loyalty_get_program_policy_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session')::text"));
const authoritativeTotal = Number(await query("select coalesce(sum(available_amount),0) from private.pos_loyalty_rights_lots where license_id='00000000-0000-0000-0000-000000000001' and program_id=(select id from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet') and available_amount>0 and (expires_at is null or expires_at>clock_timestamp())"));
assert.equal(Number(aggregate.spendable_balance_total), authoritativeTotal, 'Program aggregate included expired, unvisited rights');
assert.equal(Number(aggregate.spendable_balance_total), Number(await query("select coalesce(sum(spendable_balance),0) from private.pos_loyalty_accounts where license_id='00000000-0000-0000-0000-000000000001' and customer_id<>'loy-expiry-customer'")));
const expirySummary = await summary('loy-expiry-customer', 'expired-account');
assert.equal(Number(expirySummary.spendable_balance), 0);
assert.equal(await query("select count(*) from private.pos_loyalty_entries where source_sale_id='loy-expiry-sale' and event_type='expiry'"), '1');

const restitutionFunding = makeSale({ saleId: 'loy-restitution-funding', customerId: 'loy-restitution-customer', productId: 'loy-restitution-product', total: 1000 });
await runSale(restitutionFunding, 'loy-restitution-funding-key');
const expiredRestitution = makeSale({
  saleId: 'loy-restitution-expired', customerId: 'loy-restitution-customer', productId: 'loy-tender-product',
  total: 100, walletAmount: 1, externalMethod: 'card'
});
await runSale(expiredRestitution, 'loy-restitution-expired-key');
await runSql(`update private.pos_loyalty_rights_lots
set expires_at = clock_timestamp() - interval '1 second'
where license_id='00000000-0000-0000-0000-000000000001'
  and source_entry_id=(select id from private.pos_loyalty_entries where source_sale_id='loy-restitution-funding' and event_type='earn');`, 'expire-source-before-restitution');
await runCancelSale(expiredRestitution.sale.id);
assert.equal(await query("select count(*) from private.pos_loyalty_entries where source_sale_id='loy-restitution-expired' and event_type='restitution_expired'"), '1');

for (const [suffix, fields] of [
  ['ecommerce', { sales_channel: 'ecommerce', ecommerce_order_id: 'synthetic-order' }],
  ['restaurant', { order_type: 'restaurant', table_data: { tableId: 'synthetic-table' } }],
  ['layaway', { layaway_id: 'synthetic-layaway' }],
  ['partial-inventory', { directPartialInventoryAuthorization: true }]
]) {
  const request = makeSale({
    saleId: `loy-wallet-excluded-${suffix}`, customerId: 'loy-wallet-tenders', productId: 'loy-tender-product',
    total: 100, walletAmount: 1, externalMethod: 'cash', extraSale: fields
  });
  await runRejectedSale(request, `${request.sale.id}-key`, 'LOYALTY_OPERATION_UNSUPPORTED');
}
const creditSale = makeSale({
  saleId: 'loy-wallet-excluded-credit', customerId: 'loy-wallet-tenders', productId: 'loy-tender-product',
  total: 100, walletAmount: 1, externalMethod: 'cash'
});
await runRejectedSale(creditSale, 'loy-wallet-excluded-credit-key', 'LOYALTY_OPERATION_UNSUPPORTED', 'sale.credit');

await runFile(resolve(root, 'supabase/tests/loy_foundation_01_composite_fk_test.sql'), 'composite-foreign-keys');
const crossTenantSummary = `
begin;
do $tenant$
begin
  begin
    perform public.pos_loyalty_customer_summary_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','loy-fk-customer-b');
    raise exception 'CROSS_TENANT_CUSTOMER_SUMMARY_WAS_VISIBLE';
  exception when raise_exception then
    if sqlerrm <> 'LOYALTY_CUSTOMER_UNAVAILABLE' then raise; end if;
  end;
end;
$tenant$;
commit;`;
await runSql(crossTenantSummary, 'tenant-summary-isolation');

const deferredMarker = `
begin;
insert into private.pos_loyalty_fin01_authorizations (
  transaction_id,license_id,operation_key,request_hash,operation_type,sale_id,customer_id,wallet_amount
) values (
  txid_current(),'00000000-0000-0000-0000-000000000001','loy-cross-tenant-marker','synthetic-hash',
  'sale.cashier_inventory','loy-fk-sale-b','loy-fk-customer-a',1
);
commit;`;
await expectedFailure(deferredMarker, 'deferred-authorization-tenant-fk', /foreign key constraint|pos_loyalty_fin01_authorizations/i);

const replayRequest = belowTen;
await runSql("update private.pos_loyalty_programs set status='closed' where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet';", 'close-program-for-replay');
const receiptRecovery = `
begin;
${pilotUpsertSql}
do $replay$
declare
  v_request jsonb := ${sqlLiteral(JSON.stringify(replayRequest))}::jsonb;
  v_hash text;
  v_receipt jsonb;
  v_replay jsonb;
begin
  v_hash := private.financial_operation_hash('sale.cashier_inventory',private.canonical_financial_request_v1('sale.cashier_inventory',v_request),${sqlLiteral(actor)},v_request->>'cash_session_id','lab-station-a');
  v_receipt := public.pos_get_financial_operation_receipt_v2(${sqlLiteral(tenantKey)},'lab-device-a','lab-device-token-a','lab-admin-session','loy-wallet-under-ten-key',v_hash,${contractSql}) #> '{payload,result}';
  v_replay := public.pos_execute_financial_operation_v2(${sqlLiteral(tenantKey)},'lab-device-a','lab-device-token-a','lab-admin-session','loy-wallet-under-ten-key',v_hash,'sale.cashier_inventory',v_request,${contractSql})->'payload';
  if v_receipt is null or v_replay is distinct from v_receipt then raise exception 'LOY_FIN01_RECOVERY_REPLAY_MISMATCH'; end if;
end;
$replay$;
commit;`;
await runSql(receiptRecovery, 'fin01-replay-after-program-close');
assert.equal(await query("select count(*) from public.pos_sales where id='loy-wallet-under-ten'"), '1');
assert.equal(await query("select count(*) from private.pos_loyalty_entries where source_sale_id='loy-wallet-under-ten' and event_type='redeem'"), '1');

await writeFile(join(evidence, 'result.json'), JSON.stringify({
  status: 'PASS',
  base: '77fe3096dd2e203afd77dbe24934ec264b36c3e8',
  candidate: process.env.CANDIDATE,
  database: endpoint,
  assertions: [
    'Local December cap, resume, replay into January and cancellation',
    'FIN01 sale earn and replay', 'cash/card/transfer wallet redemption', 'minimum available balance vs transaction amount',
    'uncategorized wallet rejection rolls back sale, payments, cash, inventory and loyalty while preserving balance and stock',
    'mixed $3 wallet plus $97 cash replay creates one sale and each tender once',
    'atomic insufficient-balance rejection', 'concurrent budget cap', 'concurrent wallet overdraft rejection',
    'cancel earn and redemption', 'deficit and recovery', 'expired unvisited aggregate', 'expiry event',
    'expired restitution', 'tenant and program composite foreign keys', 'cross-tenant RPC isolation',
    'deferred authorization sale tenant foreign key', 'ecommerce/restaurant/layaway/partial-inventory/credit exclusions',
    'FIN01 replay after program closure',
    'closed Pharmacy Wallet rejects expectedVersion 1 without changing status, policy rows or v1 contents',
    'draft, active and suspended policy saves remain accepted',
    'deterministic PostgreSQL 17 two-session close-first and save-first OCC races'
  ]
}, null, 2) + '\n', 'utf8');
process.stdout.write('[LOY-FOUNDATION-01 PostgreSQL] PASS: isolated PostgreSQL 17 economic integration fixture completed.\n');
