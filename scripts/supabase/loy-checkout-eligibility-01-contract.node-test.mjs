import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = await read('supabase/migrations/20261223050000_loy_checkout_eligibility_01.sql');

test('LOY-CHECKOUT-ELIGIBILITY-01 adds only an authorized policy read and exact rollback evidence', () => {
  assert.match(migration, /^begin;[\s\S]*commit;\s*$/iu);
  assert.match(migration, /pg_get_functiondef\([\s\S]*pos_loyalty_customer_summary_v1/u);
  assert.match(migration, /'policy', case when jsonb_typeof\(v_policy\) = 'object' then jsonb_build_object/u);
  assert.doesNotMatch(migration, /'policy', coalesce\(v_policy/u);
  assert.match(migration, /59ca2b7da13fc0ec05e91cae2ff5c00a/u);
  assert.match(migration, /eba3f89a1ef07356c899839f7030b4b7/u);
  assert.match(migration, /LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1/u);
  assert.match(migration, /execute replace\(v_definition, v_expected, v_replacement\)/gu);
  assert.doesNotMatch(migration, /\b(?:drop|truncate)\s+table\b|\bupdate\s+public\.(?:pos_sales|pos_sale_items|pos_sale_payments)\b/iu);
});

test('the wallet UI and FIN01 recovery use the shared eligibility and exact marker contracts', async () => {
  const eligibility = await read('src/services/salesCloud/loyaltyWalletEligibility.js');
  const modal = await read('src/components/common/PaymentModal.jsx');
  const tender = await read('src/components/common/LoyaltyWalletTender.jsx');
  const rollback = await read('src/services/financial/checkoutRollbackEvidence.js');
  const ledger = await read('src/services/financial/financialIntentLedger.js');
  const checkout = await read('src/hooks/pos/usePosCheckout.js');

  for (const contractField of [
    'excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids',
    'requiresPrescription', 'prescriptionType', 'historical_cost_unverified', 'globalDiscountCents'
  ]) assert.ok(eligibility.includes(contractField), `missing eligibility contract field: ${contractField}`);
  assert.match(eligibility, /private\.pos_loyalty_sale_lines_v1/u);
  assert.match(modal, /calculateLoyaltyWalletEligibility/u);
  assert.match(modal, /getLoyaltyCustomerSummary\(\{[\s\S]*actorHandle: walletActorHandle/u);
  assert.match(modal, /getLoyaltyCartFingerprint\(orderAfterSummary\)/u);
  assert.match(tender, /eligibility\?\.maximumCents/u);
  assert.doesNotMatch(tender, /maximum_redemption_percent|Money\.toCents\(Money\.init\(total\)\)/u);
  assert.match(rollback, /LOYALTY_REDEMPTION_LIMIT_EXCEEDED.*LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1/u);
  assert.match(ledger, /intent\.dispatchAttemptCount === 1/u);
  assert.match(ledger, /'loyalty_eligibility_rollback'/u);
  assert.match(checkout, /CHECKOUT_RECOVERED_LOYALTY_REJECTED/u);
});

test('focused browser and disposable PostgreSQL regressions cover pre-dispatch, rollback, and no-duplicate tender', async () => {
  const uiTest = await read('src/components/common/__tests__/PaymentModal.test.jsx');
  const eligibilityTest = await read('src/services/salesCloud/__tests__/loyaltyWalletEligibility.test.js');
  const fin01Test = await read('src/services/financial/__tests__/financialIntentDexieConcurrency.test.js');
  const pgRunner = await read('scripts/supabase/run-loy-foundation-01-postgres.mjs');

  assert.match(uiTest, /uncategorized line and keeps external tenders usable/u);
  assert.match(uiTest, /rechecks the current policy/u);
  assert.match(uiTest, /rechecks the cart after the policy request settles/u);
  assert.match(eligibilityTest, /mixed cart using only eligible net lines/u);
  assert.match(fin01Test, /eligibility rejection lacks its exact PostgreSQL detail/u);
  assert.match(pgRunner, /LOYALTY_REDEMPTION_LIMIT_EXCEEDED/u);
  assert.match(pgRunner, /loy-eligibility-mixed-valid/u);
  assert.match(pgRunner, /LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1/u);
});
