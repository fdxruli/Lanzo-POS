import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseCatalogProbeOutput } from './loy-checkout-eligibility-731-overlay.mjs';

assert.ok(process.argv.includes('--isolated-fixture'));
assert.equal(process.env.PGHOST, '127.0.0.1');
assert.equal(process.env.PGDATABASE, 'loy_checkout_eligibility_731_fixture');
assert.ok(process.env.PGPORT && process.env.PSQL_BIN);
const root = fileURLToPath(new URL('../../', import.meta.url));
const prefix = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT, '-d', process.env.PGDATABASE];
const psql = args => execFileSync(process.env.PSQL_BIN, [...prefix, ...args], { encoding: 'utf8', maxBuffer: 4_000_000 });
const query = sql => psql(['-A', '-t', '-c', sql]).trim();
const run = file => psql(['-f', path.join(root, file)]);
assert.match(query("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')"),
  /^127\.0\.0\.1\|loy_checkout_eligibility_731_fixture\|17[0-9]{4}$/u);
const probe = () => parseCatalogProbeOutput(psql(['--csv', '-f', path.join(root, 'scripts/supabase/loy-checkout-eligibility-731-catalog-probe.sql')]));
run('supabase/tests/fixtures/loy-foundation-01/00-schema-compat.sql');
run('supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql');
run('supabase/tests/fixtures/loy-foundation-01/01-seed.sql');

const beforeCatalog = probe();
assert.deepEqual(beforeCatalog, {
  summary_definition_md5: '59ca2b7da13fc0ec05e91cae2ff5c00a',
  summary_acl_md5: 'ac305dd90db09aa4156a72fa12cfde83',
  process_definition_md5: 'eba3f89a1ef07356c899839f7030b4b7',
  process_acl_md5: 'dfda960bf9e0be03ea7516906ee58e3b', security_verified: true
});
// Fund the test account on the old backend using the same authorized FIN01 path.
const sqlLiteral = value => "'" + String(value).replaceAll("'", "''") + "'";
const auth = "'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session'";
const tenant = "'00000000-0000-0000-0000-000000000001'";
const customer = 'loy-wallet-customer';
const contract = sqlLiteral(JSON.stringify({ contract_version: 2, capabilities: [
  'historical_credit_preservation_v1', 'customer_projection_safe_apply_v1',
  'financial_operation_result_v1', 'loyalty_wallet_v1'
] })) + '::jsonb';
const policy = JSON.parse(query("select public.pos_loyalty_save_program_policy_v1(" + auth + ",1,'{\"monthly_budget\":50,\"minimum_available_balance\":1,\"issuance_enabled\":true,\"redemption_enabled\":true}'::jsonb)::text"));
assert.equal(policy.success, true);

function makeSale(id, productId, total, walletAmount = 0) {
  const external = total - walletAmount;
  const request = {
    cash_session_id: 'loy-cash-a', customer_id: customer,
    sale: { id, customer_id: customer, subtotal: total, total, payment_method: walletAmount ? 'mixed' : 'cash',
      amount_paid: total, balance_due: 0, change_amount: 0, currency: 'MXN', metadata: { cloudInventoryEffects: true } },
    items: [{ id: id + '-line', product_id: productId, product_name: 'Synthetic eligibility item',
      category_id: 'loy-category', quantity: 1, unit_price: total, line_subtotal: total, line_total: total }],
    payments: [
      ...(walletAmount ? [{ id: id + '-wallet', method: 'loyalty_wallet', amount: walletAmount, received_amount: walletAmount, change_amount: 0 }] : []),
      { id: id + '-cash', method: 'cash', amount: external, received_amount: external, change_amount: 0 }
    ]
  };
  const key = sqlLiteral(id + '-key');
  const op = "'sale.cashier_inventory'";
  const execute = `public.pos_execute_financial_operation_v2(${auth},${key},v_hash,${op},v_request,${contract})->'payload'`;
  query(`begin;
    insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
      values (${tenant},pg_current_xact_id(),2,clock_timestamp())
      on conflict (license_id) do update set protocol=2,activated_at=now();
    do $qa$
    declare
      v_request jsonb := ${sqlLiteral(JSON.stringify(request))}::jsonb;
      v_hash text;
      v_result jsonb;
      v_replay jsonb;
    begin
      v_hash := private.financial_operation_hash(${op},private.canonical_financial_request_v1(${op},v_request),
        'admin:00000000-0000-0000-0000-0000000000aa',v_request->>'cash_session_id','lab-station-a');
      v_result := ${execute};
      if v_result->>'success' is distinct from 'true' then raise exception 'EXPECTED_SUCCESS: %', v_result; end if;
      v_replay := ${execute};
      if v_replay is distinct from v_result then raise exception 'REPLAY_CHANGED'; end if;
    end;
    $qa$;
    commit;`);
}
makeSale('loy-731-old-client-funding', 'loy-wallet-product', 1000);
const summary = () => JSON.parse(query(`set role anon; select public.pos_loyalty_customer_summary_v1(${auth},${sqlLiteral(customer)})::text; reset role;`));
const oldSummary = summary();
assert.equal(oldSummary.success, true);
assert.equal(oldSummary.can_redeem, true);
assert.equal(Number(oldSummary.spendable_balance), 30);
const counts = () => query(`select (select count(*) from public.pos_sales) || '|' ||
  (select count(*) from public.pos_inventory_movements) || '|' ||
  (select count(*) from public.pos_cash_movements) || '|' ||
  (select count(*) from private.pos_loyalty_entries)`);
const beforeCounts = counts();
run('supabase/migrations/20261223050000_loy_checkout_eligibility_01.sql');
assert.deepEqual(probe(), {
  ...beforeCatalog, summary_definition_md5: '3da66884652ef7c0bf75f3e795741fdd',
  process_definition_md5: 'd7213e1e0586abac5cde00559017e8fd'
});
const { policy: walletPolicy, ...oldClientProjection } = summary();
assert.deepEqual(oldClientProjection, oldSummary, 'All existing fields must retain the old client contract');
assert.deepEqual(Object.keys(walletPolicy).sort(), [
  'excluded_category_ids', 'excluded_laboratory_ids', 'excluded_product_ids', 'maximum_redemption_percent', 'redemption_enabled'
]);
assert.equal(walletPolicy.redemption_enabled, true);
assert.equal(counts(), beforeCounts, 'The SQL and summary must not create economic effects');
// Same existing client request remains valid after the backend-only release.
makeSale('loy-731-old-client-mixed', 'loy-tender-product', 100, 3);
const effects = query(`select
  (select count(*) from public.pos_sales where id='loy-731-old-client-mixed') || '|' ||
  (select count(*) from public.pos_sale_payments where sale_id='loy-731-old-client-mixed' and method='loyalty_wallet' and amount=3) || '|' ||
  (select count(*) from public.pos_sale_payments where sale_id='loy-731-old-client-mixed' and method='cash' and amount=97)`);
assert.equal(effects, '1|1|1', 'Old client mixed sale must remain single and reconciled');
process.stdout.write('LOY checkout eligibility #731: exact before/after source, unchanged ACLs, old summary and old FIN01 mixed tender PASS.\n');
