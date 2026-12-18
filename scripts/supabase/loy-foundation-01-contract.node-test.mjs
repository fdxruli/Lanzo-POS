import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = await read('supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql');
const normalizedMigration = migration.replace(/\r\n/gu, '\n');

test('LOY-FOUNDATION-01 is one atomic, additive, dormant migration', () => {
  const transaction = normalizedMigration.replace(/^(?:--[^\n]*\n|\s)*/u, '');
  assert.match(transaction, /^begin;[\s\S]*commit;\s*$/iu);
  assert.match(normalizedMigration, /add column if not exists loyalty_wallet_sales_total numeric not null default 0/u);
  for (const table of [
    'pos_loyalty_programs', 'pos_loyalty_program_policies', 'pos_loyalty_accounts',
    'pos_loyalty_entries', 'pos_loyalty_rights_lots', 'pos_loyalty_redemption_allocations',
    'pos_loyalty_period_budgets', 'pos_loyalty_fin01_authorizations'
  ]) assert.match(normalizedMigration, new RegExp(`create table if not exists private\\.${table}\\b`, 'u'));
  assert.match(normalizedMigration, /status text not null default 'draft'[\s\S]*'active', 'suspended', 'closed'/u);
  assert.match(normalizedMigration, /values \(v_license_id, 'pharmacy\.wallet', 'pharmacy\.margin_v1', 'MXN', 'draft'\)/u);
  assert.doesNotMatch(normalizedMigration, /\b(?:drop|truncate)\s+table\b/iu);
  assert.doesNotMatch(normalizedMigration, /\bupdate\s+public\.(?:licenses|plans|pos_customers|pos_sales|pos_sale_items|pos_sale_payments)\b/iu);
  assert.equal(/\binsert\s+into\s+private\.pos_loyalty_entries\s*\([^;]*\)\s*select\b[^;]*\bfrom\s+public\.pos_sales\b/iu.test(normalizedMigration), false);
  assert.match(normalizedMigration, /notify pgrst, 'reload schema'/u);
});

test('private ledger tables are closed and loyalty RPCs use the existing POS authorization chain', () => {
  for (const table of [
    'pos_loyalty_programs', 'pos_loyalty_program_policies', 'pos_loyalty_accounts',
    'pos_loyalty_entries', 'pos_loyalty_rights_lots', 'pos_loyalty_redemption_allocations',
    'pos_loyalty_period_budgets', 'pos_loyalty_fin01_authorizations'
  ]) {
    assert.match(normalizedMigration, new RegExp(`alter table private\\.${table} enable row level security`, 'u'));
  }
  assert.match(normalizedMigration, /private\.pos_loyalty_fin01_authorizations from public, anon, authenticated, service_role/u);
  assert.match(normalizedMigration, /private\.validate_pos_sync_context\(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token\)/u);
  assert.match(normalizedMigration, /private\.assert_pos_permission\(v_context, 'settings_controls'\)/u);
  assert.match(normalizedMigration, /private\.has_pos_permission\(v_context, 'pos'\)[\s\S]*private\.has_pos_permission\(v_context, 'reports'\)/u);
  assert.match(normalizedMigration, /private\.pos_loyalty_license_eligible_v1\(v_license_id\)/u);
  assert.match(normalizedMigration, /revoke all on function private\.pos_loyalty_process_financial_sale_v1[\s\S]*from public, anon, authenticated, service_role/u);
});

test('FIN01 evolution is pinned to inspected live definitions and leaves old contracts optional', async () => {
  const hashes = [
    'a4f36fd0bc1e6cdb1baa134a4782127e',
    '2a82b211dcc758b892a48b6a0627ecaa',
    '4fbafa5c44faa5544e316abe3362e23d',
    'ac04a6da6ce3cca64eedb5fa8522a190',
    '2214cc204c85294d8e256d2560fdb456',
    'd13e2d848e7deb2fad1050867c5395a6',
    'e758a784bce48c81e6d6d6dc3020b60f'
  ];
  for (const hash of hashes) assert.ok(normalizedMigration.includes(hash), `missing inspected definition hash ${hash}`);
  assert.match(normalizedMigration, /pos_fin01_sync_contract_v1[\s\S]*'loyalty_wallet_v1'/u);
  assert.match(normalizedMigration, /private\.pos_loyalty_authorize_fin01_request_v1\([\s\S]*p_sync_contract/u);
  assert.match(normalizedMigration, /private\.pos_loyalty_process_financial_sale_v1\([\s\S]*'loyalty', v_loyalty_result/u);
  assert.match(normalizedMigration, /status = 'completed'[\s\S]*return false;/u);
  assert.match(normalizedMigration, /directPartialInventoryAuthorization/u);

  const protocol = await read('src/services/sync/cloudSyncProtocolV2.js');
  const ledger = await read('src/services/financial/financialIntentLedger.js');
  assert.match(protocol, /CLOUD_LOYALTY_WALLET_CAPABILITY = 'loyalty_wallet_v1'/u);
  assert.match(protocol, /optionalCapabilityList\.filter\(\(capability\) => serverCapabilities\.includes\(capability\)\)/u);
  assert.match(ledger, /optionalCapabilities: \[CLOUD_LOYALTY_WALLET_CAPABILITY\]/u);
  assert.match(ledger, /requireOptionalCapabilities: \[CLOUD_LOYALTY_WALLET_CAPABILITY\]/u);
});

test('sale economics remain separate from cash and excluded authorities', async () => {
  assert.match(normalizedMigration, /loyalty_wallet_sales_total = coalesce\(loyalty_wallet_sales_total, 0\) \+ v_wallet_component/u);
  assert.match(normalizedMigration, /external_money_component', v_cash_component \+ v_non_cash_component/u);
  assert.match(normalizedMigration, /v_anchor := \$anchor\$        'payment_sum', v_payment_sum,\n        'cash_received', v_cash_received,\$anchor\$/u);
  assert.match(normalizedMigration, /if v_wallet_sum > 0[\s\S]*LOYALTY_PAYMENT_NOT_AUTHORIZED/u);
  assert.match(normalizedMigration, /when d\.requires_prescription is distinct from false/u);
  assert.match(normalizedMigration, /movement_type = 'sale_out'/u);
  assert.match(normalizedMigration, /budget_limit = greatest\(excluded\.budget_limit, private\.pos_loyalty_period_budgets\.used_amount\)/u);
  assert.match(normalizedMigration, /trunc\(least\(v_expected_reward, coalesce\(v_budget_remaining, 0\)\), 2\)/u);
  assert.match(normalizedMigration, /after update of cancelled_at on public\.pos_sales/u);

  const paymentContract = await read('src/services/sales/paymentMethodContract.js');
  const mapper = await read('src/services/salesCloud/salesCloudCashierMapper.js');
  const checkout = await read('src/services/sales/processSaleCore.js');
  assert.match(paymentContract, /allowLoyaltyWallet && rawMethod === 'loyalty_wallet'/u);
  assert.match(mapper, /allowLoyaltyWallet: true/u);
  assert.match(mapper, /payments: extractPayments\(localSale\)\.filter\(\(payment\) => payment\.method !== 'loyalty_wallet'\)/u);
  assert.match(checkout, /LOYALTY_WALLET_CLOUD_CASHIER_REQUIRED/u);
  assert.match(checkout, /LOYALTY_WALLET_PARTIAL_INVENTORY_UNSUPPORTED/u);
});

test('expiry reporting and the wallet availability threshold use authoritative rights', () => {
  assert.match(normalizedMigration, /'minimum_available_balance', 10/u);
  assert.match(normalizedMigration, /'minimum_available_balance', v_minimum_available_balance/u);
  assert.match(normalizedMigration, /coalesce\(v_account\.spendable_balance, 0\)\s*>=\s*coalesce\(\(v_policy->>'minimum_available_balance'\)::numeric, 10\)/u);
  assert.match(normalizedMigration, /v_account\.spendable_balance < coalesce\(\(v_policy->>'minimum_available_balance'\)::numeric, 10\)/u);
  assert.doesNotMatch(normalizedMigration, /minimum_redemption_amount/u);
  assert.doesNotMatch(normalizedMigration, /v_marker\.wallet_amount\s*</u);
  assert.match(normalizedMigration, /sum\(r\.available_amount\)[\s\S]*r\.expires_at is null or r\.expires_at > clock_timestamp\(\)/u);
  assert.match(normalizedMigration, /idx_pos_loyalty_rights_program_expiry/u);
});

test('tenant and program identities are enforced by composite foreign keys', () => {
  for (const fragment of [
    'foreign key (license_id, customer_id)',
    'foreign key (license_id, program_id, account_id)',
    'foreign key (license_id, source_sale_id)',
    'foreign key (license_id, program_id, account_id, reference_entry_id)',
    'foreign key (license_id, program_id, account_id, source_entry_id)',
    'foreign key (license_id, program_id, account_id, redemption_entry_id)',
    'foreign key (license_id, program_id, account_id, rights_lot_id)',
    'foreign key (license_id, program_id, policy_version)',
    'foreign key (license_id, sale_id)'
  ]) assert.ok(normalizedMigration.includes(fragment), `missing composite relation ${fragment}`);
  assert.match(normalizedMigration, /idx_pos_customers_license_id_id/u);
  assert.match(normalizedMigration, /idx_pos_sales_license_id_id/u);
  assert.match(normalizedMigration, /deferrable initially deferred/u);
});

test('disposable PostgreSQL seed opts into the v2 financial test fixture before customer writes', async () => {
  const seed = await read('supabase/tests/fixtures/loy-foundation-01/01-seed.sql');
  const pilotMarker = seed.indexOf('insert into private.pos_fin01_qa_pilots_v2');
  const enterPilot = seed.indexOf('private.pos_fin01_enter_pilot_v2');
  const customerSeed = seed.indexOf('insert into public.pos_customers');
  const categorySeed = seed.indexOf('insert into public.pos_categories');
  const productSeed = seed.indexOf('insert into public.pos_products');
  const leavePilot = seed.indexOf('private.pos_fin01_leave_pilot_v2');
  assert.ok(pilotMarker >= 0 && enterPilot > pilotMarker && customerSeed > enterPilot && categorySeed > enterPilot && productSeed > categorySeed && leavePilot > productSeed);
  assert.match(seed, /pg_current_xact_id\(\),2,clock_timestamp\(\)/u);
  assert.match(seed, /on conflict \(license_id\) do update set protocol=2,activated_at=now\(\)/u);
  assert.match(seed, /'loy-cash-a',[\s\S]*?'open','lab-station-a'/u);

  const runner = await read('scripts/supabase/run-loy-foundation-01-postgres.mjs');
  assert.match(runner, /cash_session_id: 'loy-cash-a'/u);
  assert.equal((runner.match(/insert into private\.pos_fin01_qa_pilots_v2/gu) || []).length, 1);
  assert.match(runner, /const pilotUpsertSql = `insert into private\.pos_fin01_qa_pilots_v2[\s\S]*?on conflict \(license_id\) do update set protocol=2,activated_at=now\(\);`/u);
  const issuancePause = runner.indexOf("'policy-issuance-paused'");
  const walletRace = runner.indexOf('assert.equal(walletRaceSuccesses.length, 1,');
  const issuanceResume = runner.indexOf("'policy-issuance-resumed'");
  const expirySale = runner.indexOf('const expirySale');
  assert.ok(issuancePause >= 0 && walletRace > issuancePause && issuanceResume > walletRace && expirySale > issuanceResume,
    'Expiry case must re-enable issuance after the wallet race');
  assert.match(runner, /runFile\(resolve\(root, 'supabase\/tests\/loy_foundation_01_composite_fk_test\.sql'\), 'composite-foreign-keys'\)/u);
});
