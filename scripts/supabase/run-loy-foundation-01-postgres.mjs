import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';

assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit disposable PostgreSQL fixture acknowledgement required');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only the loopback fixture is permitted');
assert.equal(process.env.PGDATABASE, 'loy_foundation_01_fixture', 'Use the dedicated disposable database clone');
assert.ok(process.env.PGPORT && process.env.PSQL_BIN && process.env.LOY_FOUNDATION_01_EVIDENCE_DIR,
  'PGPORT, PSQL_BIN and LOY_FOUNDATION_01_EVIDENCE_DIR are required');

const root = process.cwd();
const fixture = resolve(root, 'supabase/tests/fixtures/loy-foundation-01');
const evidence = resolve(process.env.LOY_FOUNDATION_01_EVIDENCE_DIR);
const psql = process.env.PSQL_BIN;
const env = process.env;
const exec = promisify(execFile);
const baseArgs = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT,
  '-d', 'loy_foundation_01_fixture'];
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
begin
  v_hash := ${digest};
  ${isSuccess
    ? `v_response := ${execute};${check}`
    : `
      begin
        v_response := ${execute};
      exception when others then
        if sqlerrm <> ${sqlLiteral(expectedCode)} then raise; end if;
        v_response := jsonb_build_object('success', false, 'code', ${sqlLiteral(expectedCode)});
      end;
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

async function runRejectedSale(request, operationKey, expectedCode, operationType = 'sale.cashier_inventory') {
  const sql = saleOperationSql(request, operationKey, operationType, { expectedCode });
  await runSql(sql, `rejected-${request.sale.id}`);
  const effects = await query(`select
    (select count(*) from public.pos_sales where id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_sale_payments where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_cash_movements where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_inventory_movements where sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from private.pos_loyalty_entries where source_sale_id=${sqlLiteral(request.sale.id)}) || '|' ||
    (select count(*) from public.pos_financial_operations where idempotency_key=${sqlLiteral(operationKey)})`);
  assert.equal(effects, '0|0|0|0|0|0', `Rejected sale left economic effects: ${request.sale.id}: ${effects}`);
}

async function runCancelSale(saleId) {
  const operationType = 'sale.cancel';
  const operationKey = `${saleId}-cancel-key`;
  const request = { sale_id: saleId, reason: `Synthetic LOY test cancellation ${saleId}` };
  const requestSql = `${sqlLiteral(JSON.stringify(request))}::jsonb`;
  const operationSql = sqlLiteral(operationType);
  const keySql = sqlLiteral(operationKey);
  const sql = `
begin;
${pilotUpsertSql}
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
  await runSql(sql, `cancel-${saleId}`);
  assert.equal(await query(`select status from public.pos_sales where id=${sqlLiteral(saleId)}`), 'cancelled');
}

async function savePolicy(expectedVersion, policy, label) {
  const json = `${sqlLiteral(JSON.stringify(policy))}::jsonb`;
  const sql = `
begin;
do $policy$
declare v_result jsonb;
begin
  v_result := public.pos_loyalty_save_program_policy_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',${expectedVersion},${json});
  if v_result->>'success' is distinct from 'true' then raise exception 'LOY_POLICY_SAVE_FAILED: %',v_result; end if;
end;
$policy$;
commit;`;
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

const endpoint = await query("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(endpoint, /^127\.0\.0\.1\|loy_foundation_01_fixture\|17[0-9]{4}$/);
await writeFile(join(evidence, 'endpoint.txt'), `${endpoint}\n`, 'utf8');

await runFile(join(fixture, '00-schema-compat.sql'), '00-schema-compat');
await runFile(resolve(root, 'supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql'), 'candidate-migration');
await runFile(resolve(root, 'supabase/tests/loy_foundation_01_schema_contract.sql'), 'schema-contract');
await runFile(join(fixture, '01-seed.sql'), '01-seed');

const budgetSale1 = makeSale({ saleId: 'loy-budget-sale-1', customerId: 'loy-budget-customer-1', productId: 'loy-budget-product-1', total: 100 });
const budgetSale2 = makeSale({ saleId: 'loy-budget-sale-2', customerId: 'loy-budget-customer-2', productId: 'loy-budget-product-2', total: 100 });
const budgetRace = await Promise.allSettled([
  runSale(budgetSale1, 'loy-budget-sale-1-key', { barrier: true }),
  runSale(budgetSale2, 'loy-budget-sale-2-key', { barrier: true })
]);
for (const result of budgetRace) if (result.status === 'rejected') throw result.reason;
const budgetRaceResult = await query(`select
  (select coalesce(sum(amount),0) from private.pos_loyalty_entries where event_type='earn' and source_sale_id in ('loy-budget-sale-1','loy-budget-sale-2')) || '|' ||
  (select used_amount from private.pos_loyalty_period_budgets where license_id='00000000-0000-0000-0000-000000000001' and period_start=date_trunc('month',clock_timestamp())::date)`);
assert.equal(budgetRaceResult, '5.000000|5.000000', `Concurrent budget cap was not atomic: ${budgetRaceResult}`);

let policyVersion = Number(await query("select current_policy_version from private.pos_loyalty_programs where license_id='00000000-0000-0000-0000-000000000001' and program_key='pharmacy.wallet'"));
await savePolicy(policyVersion, { monthly_budget: 1000, minimum_available_balance: 10 }, 'policy-budget-open');
policyVersion += 1;

const mainFunding = makeSale({ saleId: 'loy-wallet-funding-main', customerId: 'loy-wallet-customer', productId: 'loy-wallet-product', total: 1000 });
await runSale(mainFunding, 'loy-wallet-funding-main-key');
const mainSummary = await summary('loy-wallet-customer', 'main-funded');
assert.equal(mainSummary.can_redeem, true);
assert.equal(Number(mainSummary.spendable_balance), 30);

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
await savePolicy(policyVersion, { monthly_budget: 1000, issuance_enabled: false }, 'policy-issuance-paused');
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
await savePolicy(policyVersion, { monthly_budget: 1000, issuance_enabled: true }, 'policy-issuance-resumed');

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

await runSql("insert into public.pos_sales (id,license_id,subtotal,total,amount_paid,balance_due) values ('loy-fk-sale-b','00000000-0000-0000-0000-000000000002',1,1,1,0);", 'seed-cross-tenant-sale');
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
  database: endpoint,
  assertions: [
    'FIN01 sale earn and replay', 'cash/card/transfer wallet redemption', 'minimum available balance vs transaction amount',
    'atomic insufficient-balance rejection', 'concurrent budget cap', 'concurrent wallet overdraft rejection',
    'cancel earn and redemption', 'deficit and recovery', 'expired unvisited aggregate', 'expiry event',
    'expired restitution', 'tenant and program composite foreign keys', 'cross-tenant RPC isolation',
    'deferred authorization sale tenant foreign key', 'ecommerce/restaurant/layaway/partial-inventory/credit exclusions',
    'FIN01 replay after program closure'
  ]
}, null, 2) + '\n', 'utf8');
process.stdout.write('[LOY-FOUNDATION-01 PostgreSQL] PASS: isolated PostgreSQL 17 economic integration fixture completed.\n');
