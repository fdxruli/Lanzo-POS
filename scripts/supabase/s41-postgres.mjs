import { createHash } from 'node:crypto';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { spec, checkProbe } from './s41-overlay.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const { PSQL_BIN, PGHOST, PGDATABASE, PGPORT } = process.env;
assert.equal(PGHOST, '127.0.0.1');
assert.equal(PGDATABASE, 's41_fixture');
assert.ok(process.argv.includes('--isolated-fixture'));
const args = ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', PGHOST, '-p', PGPORT, '-d', PGDATABASE];
const run = async (...extra) =>
  (await promisify(execFile)(PSQL_BIN, [...args, ...extra], { timeout: 30000 })).stdout.trim();
const sql = (statement) => run('-c', statement);
assert.equal(await sql('show server_version_num').then((x) => x.slice(0, 2)), '17');
// S4.0 Shadow reconstruction. The historical migrations check their own exact definitions.
import { readFileSync, readdirSync } from 'node:fs';
const q = sql;
const read = (f) => readFileSync(f, 'utf8'),
  M = 'supabase/migrations/',
  migration = (n) => read(M + readdirSync(M).find((f) => f.startsWith(n)));
const extractFunction = (source, name) => {
  const start = source.toLowerCase().indexOf(`create or replace function ${name}(`);
  assert.ok(start >= 0, name);
  const body = source.slice(start);
  const delimiter = body.match(/\bas\s+(\$[a-z_]*\$)/i)[1];
  const closing = body.indexOf(delimiter, body.indexOf(delimiter) + delimiter.length);
  assert.ok(closing > 0, name);
  return body.slice(0, closing + delimiter.length) + ';';
};
// S4.0 inventory admission lineage from the canonical migrations.
await sql(migration('202611082014').split('\n').slice(447, 593).join('\n'));
await sql(migration('2026111015').split('\n').slice(22, 559).join('\n'));
await sql(extractFunction(migration('20261022135915'), 'public.pos_create_cloud_sale_credit_legacy_r2b'));
const sales = migration('20260625112333');
for (const name of [
  'private.normalize_pos_sale_status',
  'private.validate_pos_sale_shadow_payload',
  'public.pos_upsert_sale_shadow'
]) {
  await q(
    extractFunction(sales, name).replace(
      'function public.pos_upsert_sale_shadow(',
      'function public.pos_upsert_sale_shadow_unlimited('
    )
  );
}
const rateLimit = migration('20260706053527');
await q(extractFunction(rateLimit, 'public.build_pos_rpc_rate_limited_response'));
const wrapperTemplate = rateLimit.slice(
  rateLimit.indexOf('      DECLARE\n        v_rate_limit jsonb;'),
  rateLimit.indexOf('      END;', rateLimit.indexOf('      DECLARE\n        v_rate_limit jsonb;')) +
    '      END;'.length
);
assert.ok(wrapperTemplate.length > 300);
const legacy = extractFunction(sales, 'public.pos_upsert_sale_shadow');
const wrapperArguments = [
  null,
  null,
  'jsonb',
  '$1',
  '$2',
  '$4',
  "'pos_upsert_sale_shadow'",
  "'POS_WRITE'",
  '60',
  '600',
  '300',
  "'RPC_RATE_LIMITED'",
  "'{}'::jsonb",
  'pos_upsert_sale_shadow_unlimited',
  '$1, $2, $3, $4, $5, $6, $7, $8'
];
const wrapper = wrapperTemplate.replace(/%(\d+)\$[sLI]/g, (_, index) => wrapperArguments[Number(index) - 1]);
await q(legacy.slice(0, legacy.indexOf('as $$')) + 'as $function$\n' + wrapper + '\n      $function$;');
const signature = '(text,text,text,text,jsonb,jsonb,jsonb,text)';
await q(`revoke all on function public.pos_upsert_sale_shadow_unlimited${signature} from public,anon,authenticated;
  grant execute on function public.pos_upsert_sale_shadow_unlimited${signature} to service_role;
  revoke all on function public.pos_upsert_sale_shadow${signature} from public;
  grant execute on function public.pos_upsert_sale_shadow${signature} to anon,authenticated,service_role;`);
await q(extractFunction(migration('202611060251'), 'private.pos_sale_to_jsonb'));
for (const prefix of ['20261201145040', '20261202120000']) {
  await run('-f', M + readdirSync(M).find((name) => name.startsWith(prefix)));
}
// Rebuild the deployed financial dependency lineage in this disposable
// clone before the ecommerce candidate. The generic PR338 snapshot omits
// the two live report RPC definitions that FAR-001 fingerprints, so load
// the read-only production snapshot used by the existing FAR regression.
await run('-f', 'supabase/tests/fixtures/pharmacy-stage3-current-financial/far001-report-rpcs.sql');
await run('-f', 'supabase/migrations/20261119010000_far_001_pharmacy_financial_reports.sql');

// FAR-COST consumes the exact CAD calendar helpers deployed immediately
// before it. Load only that established dependency slice in this fixture.
const timezoneColumn = 'alter table public.business_profiles add column if not exists timezone text;';
const timezoneMigration = readFileSync(
  'supabase/migrations/20261112192000_apparel_layaway_timezone_and_payment_deadline.sql',
  'utf8'
);
assert.equal(timezoneMigration.split(timezoneColumn).length - 1, 1, 'CAD timezone migration anchor drift');
await sql(timezoneColumn);
const cadMigration = readFileSync(
  'supabase/migrations/20261207232757_20261207120000_cad_reliability_01.sql',
  'utf8'
);
const cadStart = 'create or replace function private.pos_cad_business_timezone(';
const cadEnd = 'do $verify_shelf_life_helpers$';
assert.equal(cadMigration.split(cadStart).length - 1, 1, 'CAD calendar helper source drift');
assert.equal(cadMigration.split(cadEnd).length - 1, 1, 'CAD helper verification boundary drift');
assert.ok(
  cadMigration.indexOf(cadStart) < cadMigration.indexOf(cadEnd),
  'CAD calendar helper source order drift'
);
await sql(cadMigration.slice(cadMigration.indexOf(cadStart), cadMigration.indexOf(cadEnd)));
await run('-f', 'supabase/migrations/20261208234500_far_cost_authority_01.sql');

// Apply the candidate file itself, not a test copy or reconstructed helper.

await run('-f', M + readdirSync(M).find((name) => name.startsWith('20261209220000')));
for (const [prefix, fn] of [
  ['20260910075733', 'public.ecommerce_admin_revalidate_order_stock'],
  ['20260910082620', 'public.ecommerce_admin_list_orders'],
  ['20260829024753', 'public.ecommerce_admin_update_order_fulfillment'],
  ['20260713000133', 'private.ecommerce_fulfillment_transition_allowed_v1']
])
  await sql(extractFunction(migration(prefix), fn));
await sql(
  'revoke all on function private.ecommerce_fulfillment_transition_allowed_v1(text,text,text) from public,anon,authenticated,service_role'
);
for (const prefix of ['20261212131414', '20261220065400', '20261222035017']) {
  await run('-f', M + readdirSync(M).find((name) => name.startsWith(prefix)));
}
for (const path of [
  'tests/fixtures/loy-foundation-01/00-schema-compat.sql',
  'migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql',
  'migrations/20261223050000_loy_checkout_eligibility_01.sql',
  'tests/fixtures/loy-foundation-01/01-seed.sql'
])
  await run('-f', 'supabase/' + path);
const tenant = '00000000-0000-0000-0000-000000000001';
const auth = "'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session'";
const body = {
  operation: 'sale.cashier_inventory',
  request: {
    cash_session_id: 'loy-cash-a',
    customer_id: 'loy-wallet-tenders',
    sale: {
      customer_id: 'loy-wallet-tenders',
      subtotal: 100,
      total: 100,
      payment_method: 'cash',
      amount_paid: 100,
      balance_due: 0,
      change_amount: 0,
      currency: 'MXN',
      metadata: { cloudInventoryEffects: true }
    },
    items: [
      {
        product_id: 'loy-tender-product',
        product_name: 'Synthetic loyalty product',
        category_id: 'loy-category',
        quantity: 1,
        unit_price: 100,
        line_subtotal: 100,
        line_total: 100
      }
    ],
    payments: [{ method: 'cash', amount: 100, received_amount: 100, change_amount: 0 }]
  }
};
const sqlAuth = (authValue, cmd, id, payload = {}) => {
  const nonce = id === null ? 'null' : "'" + id + "'";
  return 'select private.s41_command(' + authValue + ",'" + cmd + "'," + nonce + ",'" + JSON.stringify(payload) + "'::jsonb)";
};
const call = (cmd, id, payload = {}) => sqlAuth(auth, cmd, id, payload);
const invokeWith = async (authValue, cmd, id, payload = {}) => JSON.parse(await sql(sqlAuth(authValue, cmd, id, payload)));
const invoke = async (...params) => JSON.parse(await sql(call(...params)));
const identity = ({ attempt, nonce, root, order_id, generation, k, h }) =>
  ({ attempt, nonce, root, order_id, generation, k, h, confirmed: true });
const readableIdentity = ({ attempt, nonce, root, order_id, generation, k, h }) =>
  ({ attempt, nonce, root, order_id, generation, k, h });
const prepare = async (id = randomUUID(), data = body) => {
  const payload = { ...data, order_id: data.order_id || randomUUID() };
  const result = await invoke('prepare', id, payload);
  assert.equal(result.prepared, true);
  assert.deepEqual(await invoke('prepare', id, payload), result);
  return [id, identity(result)];
};
const tables = [
  'pos_sales',
  'pos_sale_items',
  'pos_sale_payments',
  'pos_financial_operations',
  'pos_folio_sequences',
  'pos_idempotency_keys',
  'pos_cash_sessions',
  'pos_cash_movements',
  'pos_products',
  'pos_product_batches',
  'pos_inventory_movements',
  'pos_customer_ledger',
  'pos_customers',
  'private.pos_loyalty_accounts',
  'private.pos_loyalty_entries',
  'private.pos_loyalty_period_budgets',
  'private.pos_loyalty_rights_lots'
];
const books = (query = sql) =>
  query(
    tables
      .map(
        (t) =>
          "select '" +
          t +
          "',md5(string_agg(to_jsonb(x)::text,'' order by to_jsonb(x)::text)) from " +
          t +
          ' x'
      )
      .join(' union all ')
  );
const gate = (enabled) => sql("select private.s41_switch('" + tenant + "'," + enabled + ')');
const initialBypass = await sql("select rolbypassrls from pg_roles where rolname='service_role'");
assert.ok(['t', 'f'].includes(initialBypass));
try {
  if (initialBypass === 'f') await sql('alter role service_role bypassrls');
  await exerciseAuthority();
} finally {
  if (initialBypass === 'f') await sql('alter role service_role nobypassrls');
}

async function exerciseAuthority() {
  await sql('grant insert,update,delete,truncate,trigger on all tables in schema public to service_role');
  const zeroCohortRequest = {
    cash_session_id: 'loy-cash-a',
    sale: { id: 'r1-zero-cash', subtotal: 100, total: 100, payment_method: 'cash', amount_paid: 100,
      balance_due: 0, change_amount: 0, metadata: { cloudInventoryEffects: true } },
    items: [{ id: 'r1-zero-cash-i1', product_id: 'loy-tender-product', product_name: 'Restaurant ecommerce retail',
      quantity: 1, unit_price: 100, line_total: 100, line_subtotal: 100 }],
    payments: [{ id: 'r1-zero-cash-p1', method: 'cash', amount: 100, received_amount: 100, change_amount: 0 }]
  };
  const zeroJson = JSON.stringify(zeroCohortRequest).replaceAll("'", "''");
  const zeroContract = JSON.stringify({ contract_version: 2, capabilities: [
    'historical_credit_preservation_v1','customer_projection_safe_apply_v1','financial_operation_result_v1','loyalty_wallet_v1'
  ] }).replaceAll("'", "''");
  const baseDatabase = 's41_zero_cohort_base';
  const sqlIn = async (database, statement) => {
    const databaseArgs = [...args];
    databaseArgs[databaseArgs.indexOf('-d') + 1] = database;
    return (await promisify(execFile)(PSQL_BIN, [...databaseArgs, '-c', statement], { timeout: 30000 })).stdout.trim();
  };
  await sqlIn('postgres', `drop database if exists ${baseDatabase} with (force)`);
  await sqlIn('postgres', `create database ${baseDatabase} template ${PGDATABASE}`);
  const errorCodeIn = async (database, statement) => {
    try {
      await sqlIn(database, statement);
      return 'OK';
    } catch (error) {
      return error.stderr?.match(/ERROR:\s+([A-Z0-9_]+)/)?.[1] || error.message;
    }
  };
  const compatibilitySnapshot = (database, saleId = 'r1-zero-cash') => sqlIn(database, `select jsonb_build_object(
    'sale',(select jsonb_build_object('id',id,'total',total,'amount_paid',amount_paid,'balance_due',balance_due,
      'folio',folio,'folio_sequence',folio_sequence,'payment_status',payment_status,
      'cash_effect_status',cash_effect_status,'inventory_effect_status',inventory_effect_status)
      from pos_sales where id='${saleId}'),
    'items',(select coalesce(jsonb_agg(jsonb_build_object('sale_id',sale_id,'product_id',product_id,
      'quantity',quantity,'unit_price',unit_price,'line_total',line_total) order by product_id),'[]'::jsonb)
      from pos_sale_items where sale_id='${saleId}'),
    'payments',(select coalesce(jsonb_agg(jsonb_build_object('sale_id',sale_id,'method',method,'amount',amount,
      'received_amount',received_amount,'change_amount',change_amount) order by method),'[]'::jsonb)
      from pos_sale_payments where sale_id='${saleId}'),
    'cash',(select jsonb_build_object('count',count(*),'amount',coalesce(sum(amount),0))
      from pos_cash_movements where sale_id='${saleId}'),
    'inventory',(select coalesce(jsonb_agg(jsonb_build_object('product_id',product_id,'batch_id',batch_id,
      'movement_type',movement_type,'quantity',quantity,'previous_stock',previous_stock,'new_stock',new_stock)
      order by product_id),'[]'::jsonb) from pos_inventory_movements where sale_id='${saleId}'),
    'credit',(select jsonb_build_object('count',count(*),'amount',coalesce(sum(amount),0))
      from pos_customer_ledger where sale_id='${saleId}'),
    'wallet',(select jsonb_build_object('count',count(*),'amount',coalesce(sum(amount),0))
      from private.pos_loyalty_entries where source_sale_id='${saleId}'),
    'idempotency',(select count(*) from pos_idempotency_keys where entity_id='${saleId}'),
    'stock',(select stock from pos_products where id='loy-tender-product'),
    'folios',(select coalesce(jsonb_agg(jsonb_build_object('sequence_name',sequence_name,'current_value',current_value)
      order by sequence_name),'[]'::jsonb) from pos_folio_sequences where license_id='${tenant}')
  )::text`);
  const zeroHash = await sql(`select private.financial_operation_hash('sale.cashier_inventory',
    private.canonical_financial_request_v1('sale.cashier_inventory','${zeroJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
  const rrRequest = structuredClone(zeroCohortRequest);
  rrRequest.sale.id = 'r1-zero-rr';
  rrRequest.items[0].id = 'r1-zero-rr-i1';
  rrRequest.payments[0].id = 'r1-zero-rr-p1';
  const rrJson = JSON.stringify(rrRequest).replaceAll("'", "''");
  const rrHash = await sql(`select private.financial_operation_hash('sale.cashier_inventory',
    private.canonical_financial_request_v1('sale.cashier_inventory','${rrJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
  const zeroCohortSale = `select public.pos_execute_financial_operation_v2(${auth},'r1-zero-cash-k',
    '${zeroHash}','sale.cashier_inventory','${zeroJson}'::jsonb,'${zeroContract}'::jsonb)#>>'{payload,success}'`;
  const repeatableReadSale = `select public.pos_execute_financial_operation_v2(${auth},'r1-zero-rr-k',
    '${rrHash}','sale.cashier_inventory','${rrJson}'::jsonb,'${zeroContract}'::jsonb)#>>'{payload,success}'`;
  const baseZeroStart = process.hrtime.bigint();
  const baseZeroOutcome = await sqlIn(baseDatabase, 'set role service_role; ' + zeroCohortSale);
  const baseZeroElapsedMs = Number(process.hrtime.bigint() - baseZeroStart) / 1e6;
  assert.equal(baseZeroOutcome, 'true');
  const baseCompatibility = await compatibilitySnapshot(baseDatabase);
  assert.equal(await sqlIn(baseDatabase,
    'begin isolation level repeatable read; set role service_role; ' + repeatableReadSale + '; commit'), 'true');
  const baseRepeatableRead = await compatibilitySnapshot(baseDatabase, 'r1-zero-rr');
  assert.equal(await sqlIn(baseDatabase,
    "select has_table_privilege('service_role','public.pos_sales','INSERT,UPDATE,DELETE')"), 't');
  const zeroLegacySale = structuredClone(zeroCohortRequest);
  zeroLegacySale.sale.id = 'r1-zero-legacy';
  zeroLegacySale.items[0].id = 'r1-zero-legacy-i1';
  zeroLegacySale.items[0].product_name = 'Ecommerce restaurant reference';
  zeroLegacySale.payments[0].id = 'r1-zero-legacy-p1';
  const zeroLegacySql = `set role service_role; select public.pos_create_cloud_sale_cashier_inventory(
    ${auth},'${JSON.stringify(zeroLegacySale.sale).replaceAll("'", "''")}'::jsonb,
    '${JSON.stringify(zeroLegacySale.items).replaceAll("'", "''")}'::jsonb,
    '${JSON.stringify(zeroLegacySale.payments).replaceAll("'", "''")}'::jsonb,
    'loy-cash-a','r1-zero-legacy-k')->>'success'`;
  const baseLegacyOutcome = await errorCodeIn(baseDatabase, zeroLegacySql);
  assert.equal(baseLegacyOutcome, 'CLOUD_CLIENT_UPDATE_REQUIRED');
  const candidatePath = 'supabase/migrations/' + spec.candidateFile;
  const bytes = readFileSync(candidatePath);
  const statements = JSON.stringify(parseSqlStatements(bytes.toString()));
  const shaCandidate = value => createHash('sha256').update(value).digest('hex');
  assert.equal(shaCandidate(bytes), spec.candidateSha256);
  await sql('create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations(version text primary key,name text,statements text[])');
  // PR338 lacks the Nexo ledger and full graph. Require the independent authority
  // column and recorded SQL to match, and the production verifier to reject this clone.
  async function inspectAuthority(recorded, expected, before = '') {
    const output = await run('-F', ',', '-c', 'begin;' + before, '-f', 'scripts/supabase/s41-catalog-probe.sql');
    const fields = output.split(',');
    assert.equal(fields.length, 5, output);
    assert.equal(fields[3], expected, output);
    assert.equal(fields[4], recorded, output);
    assert.equal(fields[1], 'f');
    assert.throws(() => checkProbe('baseline_ledger,baseline_ok,writers_ok,authority_ok,candidate_sql\n' + output,
      bytes, recorded !== 'pending'), expected === 't' ? /historical ledger drift/ : /dark installation drift/);
  }
  await inspectAuthority('pending', 't');
  await run('-1', '-f', candidatePath);
  await inspectAuthority('pending', 'f');
  await sql(`insert into supabase_migrations.schema_migrations(version,name,statements)
    select '20270101013000','pos_direct_authority_s41',array(select jsonb_array_elements_text('${statements.replaceAll("'", "''")}'::jsonb))`);
  await inspectAuthority(shaCandidate(statements), 't');
  await inspectAuthority(shaCandidate(statements), 'f', 'alter table private.s41_attempt disable trigger s41_terminal');
  await inspectAuthority(shaCandidate(statements), 'f', 'grant select on private.s41_attempt to service_role');
  await inspectAuthority(shaCandidate(statements), 'f',
    'alter table private.s41_cohort disable trigger s41_sticky; delete from private.s41_cohort; alter table private.s41_cohort enable trigger s41_sticky');
  if (process.argv.includes('--s42a')) {
    const database = 's42a_fixture';
    await sqlIn('postgres', 'create database ' + database + ' template ' + PGDATABASE);
    const query = statement => sqlIn(database, statement);
    const { testGateway } = await import('./s42a-postgres.mjs');
    await testGateway({ query, queryDatabase: sqlIn, auth, tenant, books: () => books(query),
      race: (first, second) => race(first, second, 'commit', async () => {}, database) });
    // Exercise all existing compatibility assertions with the gateway installed dark.
    await run('-1', '-f', M + '20270101023000_pos_direct_gateway_s42a.sql');
  }
  console.log('real probe before/after, incomplete history, trigger and ACL drift passed');
  assert.deepEqual(await invoke('prepare', randomUUID(), { ...body, order_id: randomUUID() }), { outcome: 'UNRESOLVED' });
  assert.equal(await sql("select enrolled || ':' || enabled from private.s41_cohort where license_id='" + tenant + "'"), 'false:false');
  const candidateZeroStart = process.hrtime.bigint();
  const candidateZeroOutcome = await sql('set role service_role; ' + zeroCohortSale);
  const candidateZeroElapsedMs = Number(process.hrtime.bigint() - candidateZeroStart) / 1e6;
  assert.equal(candidateZeroOutcome, 'true');
  assert.equal(await compatibilitySnapshot(PGDATABASE), baseCompatibility);
  assert.equal(await sql("select count(*) from pos_sales where id='r1-zero-cash'"), '1');
  assert.equal(await sql("select count(*) from private.s41_attempt where order_id='00000000-0000-0000-0000-000000000099'"), '0');
  assert.equal(await errorCodeIn(PGDATABASE, zeroLegacySql), baseLegacyOutcome);
  assert.equal(await sql('begin isolation level repeatable read; set role service_role; ' + repeatableReadSale + '; commit'), 'true');
  assert.equal(await compatibilitySnapshot(PGDATABASE, 'r1-zero-rr'), baseRepeatableRead);
  const enrollmentDatabases = ['s41_enroll_before', 's41_enroll_rc_stale', 's41_enroll_rr_stale'];
  for (const database of enrollmentDatabases) {
    await sqlIn('postgres', `drop database if exists ${database} with (force)`);
    await sqlIn('postgres', `create database ${database} template ${PGDATABASE}`);
  }
  const zeroOperationCall = async (operation, saleId, request) => {
    const requestJson = JSON.stringify(request).replaceAll("'", "''");
    const requestHash = await sql(`select private.financial_operation_hash('${operation}',
      private.canonical_financial_request_v1('${operation}','${requestJson}'::jsonb),
      'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
    return `select public.pos_execute_financial_operation_v2(${auth},'${saleId}-k','${requestHash}',
      '${operation}','${requestJson}'::jsonb,'${zeroContract}'::jsonb)#>>'{payload,success}'`;
  };
  const zeroCredit = {
    cash_session_id: 'loy-cash-a',
    customer_id: 'refund-customer',
    sale: { id: 'r1-zero-credit', customer_id: 'refund-customer', subtotal: 100, total: 100,
      payment_method: 'credit', amount_paid: 0, balance_due: 100, change_amount: 0, currency: 'MXN' },
    items: [{ id: 'r1-zero-credit-i1', product_id: 'loy-tender-product', product_name: 'Synthetic credit item',
      quantity: 1, unit_price: 100, line_total: 100, line_subtotal: 100 }],
    payments: []
  };
  const zeroFund = {
    cash_session_id: 'loy-cash-a',
    customer_id: 'loy-wallet-tenders',
    sale: { id: 'r1-zero-fund', customer_id: 'loy-wallet-tenders', subtotal: 1000, total: 1000,
      payment_method: 'cash', amount_paid: 1000, balance_due: 0, change_amount: 0, currency: 'MXN',
      metadata: { cloudInventoryEffects: true } },
    items: [{ id: 'r1-zero-fund-i1', product_id: 'loy-wallet-product', product_name: 'Synthetic wallet fund',
      quantity: 1, unit_price: 1000, line_total: 1000, line_subtotal: 1000 }],
    payments: [{ id: 'r1-zero-fund-p1', method: 'cash', amount: 1000, received_amount: 1000, change_amount: 0 }]
  };
  const zeroCreditCall = await zeroOperationCall('sale.credit', 'r1-zero-credit', zeroCredit);
  const zeroFundCall = await zeroOperationCall('sale.cashier_inventory', 'r1-zero-fund', zeroFund);
  const zeroSequenceSnapshot = `select jsonb_build_object(
    'credit_sale',(select jsonb_build_object('id',id,'total',total,'folio',folio,'payment_status',payment_status)
      from pos_sales where id='r1-zero-credit'),
    'credit_ledger',(select jsonb_build_object('count',count(*),'amount',coalesce(sum(amount),0))
      from pos_customer_ledger where sale_id='r1-zero-credit'),
    'fund_sale',(select jsonb_build_object('id',id,'total',total,'folio',folio,'payment_status',payment_status)
      from pos_sales where id='r1-zero-fund'),
    'fund_cash',(select jsonb_build_object('count',count(*),'amount',coalesce(sum(amount),0))
      from pos_cash_movements where sale_id='r1-zero-fund'),
    'fund_inventory',(select jsonb_build_object('count',count(*),'quantity',coalesce(sum(quantity),0))
      from pos_inventory_movements where sale_id='r1-zero-fund'),
    'wallet_entries',(select jsonb_agg(jsonb_build_array(event_type,amount,source_sale_id,operation_key)
      order by operation_key) from private.pos_loyalty_entries
      where source_sale_id='r1-zero-fund'),
    'stocks',(select jsonb_agg(jsonb_build_array(id,stock) order by id) from pos_products
      where id in ('loy-tender-product','loy-wallet-product')),
    'folios',(select jsonb_agg(jsonb_build_array(sequence_name,current_value) order by sequence_name)
      from pos_folio_sequences where license_id='${tenant}')
  )::text`;
  const zeroSequence = `begin; set role service_role; ${zeroCreditCall}; ${zeroFundCall};
    reset role; ${zeroSequenceSnapshot}; rollback`;
  const baseZeroSequence = await sqlIn(baseDatabase, zeroSequence);
  const candidateZeroSequence = await sqlIn(PGDATABASE, zeroSequence);
  assert.deepEqual(baseZeroSequence.split('\n').slice(0, 2), ['true', 'true']);
  assert.equal(candidateZeroSequence, baseZeroSequence);
  console.log('BASE/CANDIDATE zero-cohort credit and wallet funding, Caja, inventory, folio and ledger deltas match');
  await assert.rejects(sql("set role service_role; delete from pos_sales where id='r1-zero-cash'"), /permission denied/);
  assert.equal(await sql("select has_table_privilege('service_role','public.pos_sales','INSERT,UPDATE,DELETE')"), 'f');
  console.log(`BASE/CANDIDATE zero-cohort sale elapsed ${baseZeroElapsedMs.toFixed(2)}ms / ${candidateZeroElapsedMs.toFixed(2)}ms`);
  console.log('BASE/CANDIDATE zero-cohort v2 books match under READ COMMITTED and REPEATABLE READ; legacy error unchanged; service DML revoked');
  const aActor = 'admin:00000000-0000-0000-0000-0000000000aa';
  const saleEvent = (id, device = 'device-a', actor = aActor) => ({
    version: 2,
    kind: 'sale',
    sale_id: id,
    event_key: `sales.shadow_upsert:${id}:${device}`,
    sale: {
      id,
      local_sale_id: id,
      status: 'closed',
      origin_actor_key: actor,
      source_mode: 'shadow',
      effects_status: 'local_applied',
      total: 150,
      amount_paid: 150,
      payment_method: 'cash',
      metadata: {
        origin: 'local_device',
        originDeviceRef: device,
        localReceiptId: `synthetic-${id}`,
        replicationContractVersion: 2
      }
    },
    items: [{ id: `${id}:item:1`, product_id: 'product', quantity: 1, unit_price: 150, line_total: 150 }],
    payments: [{ id: `${id}:payment:1`, method: 'cash', amount: 150 }]
  });
  const shadow = saleEvent('local-before-cutover', 'lab-device-a');
  shadow.items[0].product_id = 'loy-tender-product';
  const syncContract = {
    contract_version: 2,
    capabilities: [
      'historical_credit_preservation_v1',
      'customer_projection_safe_apply_v1',
      'financial_operation_result_v1',
      'loyalty_wallet_v1'
    ]
  };
  const replicate = (event) =>
    sql(
      `set role authenticated;select public.pos_replicate_local_sale_v2(${auth},'${JSON.stringify(syncContract)}','${JSON.stringify(event)}')->>'success'`
    );
  const zeroShadow = saleEvent('r1-zero-shadow', 'lab-device-a');
  zeroShadow.items[0].product_id = 'loy-tender-product';
  const zeroShadowSql = `set role authenticated; select public.pos_replicate_local_sale_v2(${auth},
    '${JSON.stringify(syncContract)}','${JSON.stringify(zeroShadow)}')->>'success'`;
  assert.equal(await sqlIn(baseDatabase, zeroShadowSql), 'true');
  const baseShadowBooks = await compatibilitySnapshot(baseDatabase, zeroShadow.sale_id);
  assert.equal(await sql(zeroShadowSql), 'true');
  assert.equal(await compatibilitySnapshot(PGDATABASE, zeroShadow.sale_id), baseShadowBooks);
  console.log('BASE/CANDIDATE zero-cohort Shadow result and books match');
  assert.equal(await replicate(shadow), 'true');
  const synced = await books();
  await gate(true);
  const malformedIdentities = [
    (value) => { value.request.sale.id = 's41:client-owned-sale'; },
    (value) => { value.request.items[0].id = 's41:client-owned-item'; },
    (value) => { value.request.payments[0].id = 's41:client-owned-payment'; },
    (value) => { value.request.local_sale_id = 's41:client-owned-alias'; },
    (value) => { value.request.sale.cloud_sale_id = 's41:client-owned-cloud-alias'; }
  ];
  for (const mutate of malformedIdentities) {
    const request = structuredClone(body);
    request.order_id = randomUUID();
    mutate(request);
    assert.equal((await invoke('prepare', randomUUID(), request)).outcome, 'UNRESOLVED');
  }
  const forgedWrite = structuredClone(zeroCohortRequest);
  forgedWrite.sale.id = 's41:client-owned-sale';
  const forgedWriteJson = JSON.stringify(forgedWrite).replaceAll("'", "''");
  const forgedWriteHash = await sql(`select private.financial_operation_hash('sale.cashier_inventory',
    private.canonical_financial_request_v1('sale.cashier_inventory','${forgedWriteJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
  await assert.rejects(sql(`select public.pos_execute_financial_operation_v2(${auth},'r1-forged-alias',
    '${forgedWriteHash}','sale.cashier_inventory','${forgedWriteJson}'::jsonb,'${zeroContract}'::jsonb)`),
    /S41_PROVENANCE_REQUIRED/);
  const descriptivePayload = structuredClone(body);
  descriptivePayload.request.items[0].product_name = 'restaurant ecommerce layaway s41: order_id sale_id';
  descriptivePayload.request.payments[0].reference = 'restaurant ecommerce order_id sale_id';
  const [descriptiveNonce, descriptiveIdentity] = await prepare(randomUUID(), descriptivePayload);
  assert.equal((await invoke('execute', descriptiveNonce, descriptiveIdentity)).outcome, 'EXECUTED');
  const afterDescriptiveSale = await books();
  assert.equal(await replicate(shadow), 'true');
  assert.equal(await books(), afterDescriptiveSale);
  await assert.rejects(
    replicate(saleEvent('unbound-after-cutover', 'lab-device-a')),
    /S41_PROVENANCE_REQUIRED/
  );
  console.log('pre-cutover Shadow and verified replay; structured aliases rejected and prose preserved');
  await run('-f', 'supabase/tests/s41-layaway.sql');
  console.log('independent layaway completion and replay');

  // Real PR338 normal and split dispatchers on independent server orders.
  await sql(
    "update business_profiles set business_type=array_append(business_type,'food_service') where license_id='" +
      tenant +
      "'"
  );
  function request(n, mode) {
    const id = 'lab-race-' + n,
      product = id + '-product';
    if (mode === 'normal')
      return {
        cash_session_id: 'lab-cash-a',
        sale: {
          id,
          subtotal: 20,
          total: 20,
          payment_method: 'cash',
          amount_paid: 20,
          balance_due: 0,
          change_amount: 0
        },
        items: [
          {
            id: id + '-line',
            product_id: product,
            product_name: 'Synthetic race ' + n,
            quantity: 2,
            unit_price: 10,
            line_subtotal: 20,
            line_total: 20
          }
        ],
        payments: [
          { id: id + '-payment', method: 'cash', amount: 20, received_amount: 20, change_amount: 0 }
        ],
        restaurant_settlement: { parent_order_id: id, parent_order_version: '2026-10-01T00:00:00Z' }
      };
    return {
      parent_order_id: id,
      parent_order_version: '2026-10-01T00:00:00Z',
      split_group_id: id + '-group',
      cash_session_id: 'lab-cash-b',
      children: [1, 2].map((i) => ({
        label: 'person-' + i,
        sale: {
          id: id + '-child-' + i,
          subtotal: 10,
          total: 10,
          payment_method: 'cash',
          amount_paid: 10,
          balance_due: 0,
          change_amount: 0,
          metadata: { cloudInventoryEffects: true }
        },
        items: [
          {
            id: id + '-item-' + i,
            product_id: product,
            product_name: 'Synthetic race ' + n,
            quantity: 1,
            unit_price: 10,
            line_subtotal: 10,
            line_total: 10
          }
        ],
        payments: [
          { id: id + '-pay-' + i, method: 'cash', amount: 10, received_amount: 10, change_amount: 0 }
        ]
      }))
    };
  }
  for (const mode of ['normal', 'split']) {
    const n = 's41-' + mode;
    const ref = 'lab-race-' + n;
    await sql(`insert into pos_products(id,license_id,name,name_key,price,cost,stock,track_stock)
    values ('${ref}-product','${tenant}','Synthetic race ${n}','synthetic race ${n}',10,4,20,true);
    insert into pos_restaurant_orders(id,license_id,local_order_id,table_label,status,fulfillment_status,subtotal,total,updated_at)
    values ('${ref}-row','${tenant}','${ref}','table','ready','ready',20,20,'2026-10-01T00:00:00Z');
    insert into pos_restaurant_order_items(id,license_id,restaurant_order_id,local_line_id,product_id,product_name,quantity,unit_price,line_total)
    values ('${ref}-orderitem','${tenant}','${ref}-row','${ref}-line','${ref}-product','Synthetic race ${n}',2,10,20)`);
    const req = request(n, mode);
    req.cash_session_id = 'loy-cash-a';
    const op = mode === 'normal' ? 'sale.cashier_inventory' : 'sale.split';
    const payload = JSON.stringify(req);
    const sync = JSON.stringify({
      contract_version: 2,
      capabilities: [
        'historical_credit_preservation_v1',
        'customer_projection_safe_apply_v1',
        'financial_operation_result_v1',
        'loyalty_wallet_v1'
      ]
    });
    const stmt = `select public.pos_execute_financial_operation_v2(${auth},'${ref}-key',
      private.financial_operation_hash('${op}',private.canonical_financial_request_v1('${op}','${payload}'),
      'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a'),'${op}','${payload}','${sync}')#>>'{payload,success}'`;
    assert.equal(await sql(stmt), 'true');
    assert.equal(
      await sql("select payment_status from pos_restaurant_orders where local_order_id='" + ref + "'"),
      'paid'
    );
    console.log('restaurant', mode);
  }
  // Distinct sales must continue to settle. Exercise the real policy and stock writer.
  for (const method of ['card', 'mixed', 'credit', 'fund', 'wallet']) {
    if (method === 'fund') {
      assert.equal(
        await sql("select sum(amount) from private.pos_loyalty_entries where event_type='earn'"),
        '5.000000'
      );
      assert.equal(
        await sql(
          `select public.pos_loyalty_save_program_policy_v1(${auth},${await sql(`select current_policy_version from private.pos_loyalty_programs
              where license_id='${tenant}' and program_key='pharmacy.wallet'`)},
            '{"monthly_budget":1000,"minimum_available_balance":10,"issuance_enabled":true,"redemption_enabled":true}'::jsonb)->>'success'`
        ),
        'true'
      );
    }
    const data = structuredClone(body);
    const { sale, items, payments } = data.request;
    const pay = (method, amount) => ({ method, amount, received_amount: amount, change_amount: 0 });
    if (method === 'card') {
      sale.payment_method = 'card';
      payments[0] = pay('card', 100);
    }
    if (method === 'mixed' || method === 'wallet') {
      sale.payment_method = 'mixed';
      payments[0] = pay(method === 'mixed' ? 'card' : 'loyalty_wallet', 1);
      payments.push(pay('cash', 99));
    }
    if (method === 'fund') {
      items[0].product_id = 'loy-wallet-product';
      sale.total =
        sale.subtotal =
        sale.amount_paid =
        items[0].unit_price =
        items[0].line_total =
        items[0].line_subtotal =
          1000;
      payments[0] = pay('cash', 1000);
    }
    if (method === 'credit') {
      data.operation = 'sale.credit';
      sale.payment_method = 'credit';
      sale.amount_paid = 0;
      sale.balance_due = 100;
      payments.length = 0;
      data.request.customer_id = sale.customer_id = 'refund-customer';
    }
    const [n, proof] = await prepare(randomUUID(), data);
    const result = await invoke('execute', n, proof);
    assert.equal(result.outcome, 'EXECUTED');
    assert.equal(result.receipt.sale.id, 's41:' + proof.attempt);
    const snapshot = await books();
    assert.deepEqual(await invoke('execute', n, proof), result);
    assert.equal(await books(), snapshot);
    console.log('settled', method);
    if (method === 'wallet') {
      const saleId = result.receipt.sale.id;
      const req = JSON.stringify({ sale_id: saleId, reason: 'synthetic reversal' });
      const sync = JSON.stringify({
        contract_version: 2,
        capabilities: [
          'historical_credit_preservation_v1',
          'customer_projection_safe_apply_v1',
          'financial_operation_result_v1',
          'loyalty_wallet_v1'
        ]
      });
      const cancel = `select public.pos_execute_financial_operation_v2(${auth},'${saleId}-cancel',
      private.financial_operation_hash('sale.cancel',private.canonical_financial_request_v1('sale.cancel','${req}'),
      'admin:00000000-0000-0000-0000-0000000000aa',null,null),'sale.cancel','${req}','${sync}')#>>'{payload,success}'`;
      assert.equal(await sql(cancel), 'true');
      assert.deepEqual(await invoke('read', n), result);
      const reversed = await books();
      assert.equal(await sql(cancel), 'true');
      assert.equal(await books(), reversed);
      console.log('cancelled wallet, original receipt preserved');
    }
  }

  // Hold the actual writer open after its final statement. Observe the waiter
  // through pg_blocking_pids before allowing COMMIT or ROLLBACK.
  async function race(first, second, end = 'commit', blocked = async () => {}, database = PGDATABASE) {
    const raceArgs = [...args];
    raceArgs[raceArgs.indexOf('-d') + 1] = database;
    const sqlRace = (statement) =>
      promisify(execFile)(PSQL_BIN, [...raceArgs, '-c', statement], { timeout: 30000 }).then((x) => x.stdout.trim());
    const owner = spawn(PSQL_BIN, raceArgs, { timeout: 30000 });
    let output = '';
    owner.stdout.on('data', (chunk) => {
      output += chunk;
    });
    owner.stderr.pipe(process.stderr);
    const done = new Promise((resolve) => owner.on('close', resolve));
    try {
      owner.stdin.write("begin; set application_name='s41_owner'; " + first + "; select 'barrier';\n");
      for (let i = 0; i < 150 && !output.includes('barrier'); i++) await wait(40);
      assert.match(output, /barrier/);
      const waiter = sqlRace("set application_name='s41_waiter'; " + second);
      waiter.catch(() => {});
      let lock;
      for (let i = 0; i < 100 && !lock; i++) {
        lock = await sqlRace(
          "select a.pid,b.pid,a.wait_event from pg_stat_activity a join pg_stat_activity b on b.pid=any(pg_blocking_pids(a.pid)) where a.application_name='s41_waiter' and b.application_name='s41_owner'"
        );
        if (!lock) await wait(25);
      }
      assert.ok(lock, 'missing PostgreSQL blocker');
      console.log(end, lock);
      await blocked();
      owner.stdin.end(end + ';\n');
      assert.equal(await done, 0);
      return JSON.parse(await waiter);
    } finally {
      if (!owner.stdin.writableEnded) owner.stdin.end('rollback;\n');
    }
  }
  const enrollmentSale = async (database, suffix) => {
    const request = structuredClone(zeroCohortRequest);
    request.sale.id = 'r1-enroll-' + suffix;
    request.items[0].id = request.sale.id + '-i1';
    request.payments[0].id = request.sale.id + '-p1';
    const requestJson = JSON.stringify(request).replaceAll("'", "''");
    const hash = await sqlIn(database, `select private.financial_operation_hash('sale.cashier_inventory',
      private.canonical_financial_request_v1('sale.cashier_inventory','${requestJson}'::jsonb),
      'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
    return `set role service_role; select public.pos_execute_financial_operation_v2(${auth},'${request.sale.id}-k',
      '${hash}','sale.cashier_inventory','${requestJson}'::jsonb,'${zeroContract}'::jsonb)#>>'{payload,success}'`;
  };
  const enrollCommand = `select private.s41_switch('${tenant}',true); select '{"enrolled":true}'::jsonb`;
  const preCutoverSale = await enrollmentSale('s41_enroll_before', 'before');
  const enrollmentWonAfterDrain = await race(
    preCutoverSale,
    enrollCommand,
    'commit',
    async () => {},
    's41_enroll_before'
  );
  assert.deepEqual(enrollmentWonAfterDrain, { enrolled: true });
  assert.equal(
    await sqlIn('s41_enroll_before', "select count(*) from pos_sales where id='r1-enroll-before'"),
    '1'
  );
  assert.equal(
    await sqlIn('s41_enroll_before', `select enrolled from private.s41_cohort where license_id='${tenant}'`),
    't'
  );
  console.log('enrollment waits for pre-cutover financial writer; writer commits before boundary');

  async function staleSnapshotCutover(database, isolation, suffix, expectedError) {
    const sale = await enrollmentSale(database, suffix);
    const txArgs = [...args];
    txArgs[txArgs.indexOf('-d') + 1] = database;
    const owner = spawn(PSQL_BIN, txArgs, { timeout: 30000 });
    let output = '';
    let error = '';
    owner.stdout.on('data', chunk => { output += chunk; });
    owner.stderr.on('data', chunk => { error += chunk; });
    const done = new Promise(resolve => owner.on('close', resolve));
    owner.stdin.write(`begin isolation level ${isolation};
      select enrolled from private.s41_cohort where license_id='${tenant}';
      select 'snapshot-ready';\n`);
    for (let i = 0; i < 150 && !output.includes('snapshot-ready'); i++) await wait(40);
    assert.match(output, /snapshot-ready/, `${isolation} snapshot barrier missing`);
    assert.equal(await sqlIn(database, enrollCommand), '{"enrolled": true}');
    owner.stdin.end(sale + '; commit;\n');
    const exitCode = await done;
    assert.notEqual(exitCode, 0, `${isolation} stale writer unexpectedly committed`);
    assert.match(error, expectedError, `${isolation} did not fail at the enrollment fence: ${error}`);
    assert.equal(await sqlIn(database, `select count(*) from pos_sales where id='r1-enroll-${suffix}'`), '0');
    assert.equal(
      await sqlIn(database, `select count(*) from pos_financial_operations where idempotency_key='r1-enroll-${suffix}-k'`),
      '0'
    );
    assert.equal(
      await sqlIn(database, `select enrolled from private.s41_cohort where license_id='${tenant}'`),
      't'
    );
    console.log(`${isolation} stale pre-enrollment snapshot rejected after enrollment wins`);
  }
  await staleSnapshotCutover('s41_enroll_rc_stale', 'read committed', 'rc-stale', /S41_PROVENANCE_REQUIRED/);
  await staleSnapshotCutover(
    's41_enroll_rr_stale',
    'repeatable read',
    'rr-stale',
    /could not serialize access due to concurrent update|S41_UNSAFE_SNAPSHOT/
  );

  const negative = 'DEFINITIVELY_NOT_EXECUTED';
  for (const [first, second, end, expected] of [
    ['execute', 'close', 'commit', 'EXECUTED'],
    ['close', 'execute', 'commit', negative],
    ['execute', 'close', 'rollback', negative],
    ['close', 'close', 'commit', negative]
  ]) {
    const [id, key] = await prepare();
    const before = await books();
    assert.equal((await invoke('read', id)).outcome, 'UNRESOLVED');
    assert.equal((await invoke('close', id, { ...key, h: 'bad' })).outcome, 'UNRESOLVED');
    const result = await race(call(first, id, key), call(second, id, key), end);
    assert.equal(result.outcome, expected);
    assert.deepEqual(await invoke('read', id), result);
    const after = await books();
    for (const cmd of ['close', 'execute']) assert.deepEqual(await invoke(cmd, id, key), result);
    assert.equal(await books(), after);
    if (expected === negative) assert.equal(before, after);
    else {
      assert.deepEqual(
        result.receipt,
        JSON.parse(
          await sql(
            "select response_payload from pos_financial_operations where idempotency_key='" + key.k + "'"
          )
        )
      );
      assert.equal(
        await sql(
          "select count(*) from pos_sale_payments where sale_id='s41:" + key.attempt + "' and amount=100"
        ),
        '1'
      );
    }
    console.log(first, second, end, expected);
  }
  const [id, key] = await prepare();
  await invoke('close', id, key);
  const next = { ...body, order_id: key.order_id, predecessor: key.attempt, confirmed: true };
  const successorRace = await race(
    call('prepare', randomUUID(), next),
    call('prepare', randomUUID(), next)
  );
  assert.equal(successorRace.outcome, 'UNRESOLVED');
  assert.equal(successorRace.prepared, true);
  assert.equal(successorRace.generation, 2);
  assert.equal(
    await sql("select count(*) from private.s41_attempt where predecessor='" + key.attempt + "'"),
    '1'
  );
  await assert.rejects(
    sql('begin isolation level repeatable read; ' + call('execute', id, key)),
    /S41_INVALID_COMMAND/
  );

  // A durable order id recovers the same root after the nonce response is lost.
  const lostNonceOrder = randomUUID();
  const [lostNonce, lostIdentity] = await prepare(randomUUID(), { ...body, order_id: lostNonceOrder });
  const sameRoot = await invoke('prepare', randomUUID(), { ...body, order_id: lostNonceOrder });
  assert.equal(sameRoot.attempt, lostIdentity.attempt);
  assert.equal(sameRoot.root, lostIdentity.attempt);
  assert.deepEqual(await invokeWith(auth, 'read', null, { order_id: lostNonceOrder }),
    await invoke('read', lostNonce));
  assert.equal((await invoke('prepare', randomUUID(), {
    ...body, order_id: lostNonceOrder, request: { ...body.request, sale: { ...body.request.sale, total: 101 } }
  })).outcome, 'UNRESOLVED');

  // Every selector supplied to READ/EXECUTE/CLOSE must identify one durable row.
  const initialBooks = await books();
  const attempts = () => sql('select md5(jsonb_agg(t order by id)::text) from private.s41_attempt t');
  const prepareOrder = randomUUID();
  let previous;
  for (const generation of [1, 2]) {
    const nonce = randomUUID();
    const input = { ...body, order_id: prepareOrder, generation,
      ...(previous ? { predecessor: previous.attempt, confirmed: true } : {}) };
    const snapshot = await attempts();
    for (const invalid of [null, String(generation), true, false, 1.5, 2147483648, 0, -1, generation + 1]) {
      assert.deepEqual(await invoke('prepare', nonce, { ...input, generation: invalid }), { outcome: 'UNRESOLVED' });
    }
    for (const invalid of [{ predecessor: null }, { predecessor: randomUUID() }, { order_id: null }]) {
      assert.deepEqual(await invoke('prepare', nonce, { ...input, ...invalid }), { outcome: 'UNRESOLVED' });
    }
    assert.equal(await attempts(), snapshot);
    const result = await invoke('prepare', nonce, input);
    assert.equal(result.generation, generation);
    const after = await attempts();
    assert.deepEqual(await invoke('prepare', nonce, input), result);
    assert.deepEqual(await invoke('prepare', randomUUID(), input), result);
    assert.deepEqual(await invoke('read', null, { order_id: prepareOrder, generation }), result);
    assert.deepEqual(await invoke('prepare', nonce, { ...input, generation: null }), { outcome: 'UNRESOLVED' });
    assert.equal(await attempts(), after);
    if (!previous) previous = await invoke('close', nonce, identity(result));
    assert.equal(previous.outcome, negative);
    assert.deepEqual(await invoke('read', previous.nonce), previous);
    assert.equal(await books(), initialBooks);
  }
  console.log('PREPARE generation grammar and canonical retries passed');
  const [strictNonce, strictProof] = await prepare();
  const strictBooks = await books();
  const strictState = await sql(`select jsonb_build_object('attempts',count(*),
    'decisions',jsonb_agg(jsonb_build_array(id,decision,receipt) order by generation))::text
    from private.s41_attempt where order_id='${strictProof.order_id}'`);
  const badGeneration = { ...strictProof, generation: strictProof.generation + 1 };
  assert.equal((await invoke('read', strictNonce, badGeneration)).outcome, 'UNRESOLVED');
  assert.equal((await invoke('close', strictNonce, badGeneration)).outcome, 'UNRESOLVED');
  assert.equal((await invoke('execute', strictNonce, badGeneration)).outcome, 'UNRESOLVED');
  assert.equal((await invoke('close', strictNonce, { ...strictProof, k: 's41:k:conflict' })).outcome, 'UNRESOLVED');
  assert.equal((await invoke('close', strictNonce, { ...strictProof, h: 'conflicting-hash' })).outcome, 'UNRESOLVED');
  assert.equal((await invoke('execute', strictNonce, { ...strictProof, k: 's41:k:conflict' })).outcome, 'UNRESOLVED');
  for (const field of ['nonce', 'root', 'order_id', 'generation', 'attempt', 'k', 'h']) {
    assert.equal((await invoke('read', strictNonce, { ...strictProof, [field]: null })).outcome, 'UNRESOLVED',
      `READ accepted explicit null ${field}`);
    assert.equal((await invoke('close', strictNonce, { ...identity(strictProof), [field]: null })).outcome,
      'UNRESOLVED', `CLOSE accepted explicit null ${field}`);
    assert.equal((await invoke('execute', strictNonce, { ...identity(strictProof), [field]: null })).outcome,
      'UNRESOLVED', `EXECUTE accepted explicit null ${field}`);
  }
  assert.equal((await invoke('read', strictNonce, { order_id: randomUUID() })).outcome, 'UNRESOLVED');
  assert.equal((await invoke('close', null, {
    order_id: strictProof.order_id, generation: strictProof.generation,
    k: 'contradictory-k', h: 'contradictory-h', confirmed: true
  })).outcome, 'UNRESOLVED');
  assert.equal(await books(), strictBooks);
  assert.equal(await sql(`select jsonb_build_object('attempts',count(*),
    'decisions',jsonb_agg(jsonb_build_array(id,decision,receipt) order by generation))::text
    from private.s41_attempt where order_id='${strictProof.order_id}'`), strictState);
  assert.deepEqual(await invoke('read', strictNonce), {
    ...readableIdentity(strictProof), outcome: 'UNRESOLVED', prepared: true
  });
  console.log('identity conflicts rejected without decisions or financial changes');

  // Lost preparation acknowledgements discover one exact identity. An order
  // with multiple generations is deliberately ambiguous unless generation is supplied.
  const discoveryOrder = randomUUID();
  const [discoveryNonce, discoveryProof] = await prepare(randomUUID(), { ...body, order_id: discoveryOrder });
  const discovery = await invokeWith(auth, 'read', null, { order_id: discoveryOrder });
  assert.deepEqual(discovery, await invoke('read', discoveryNonce));
  assert.equal(discovery.nonce, discoveryNonce);
  assert.equal(
    (await invokeWith(auth, 'close', null, identity(discovery))).outcome,
    negative
  );
  assert.deepEqual(await invokeWith(auth, 'close', null, identity(discovery)), await invoke('close', discoveryNonce, discoveryProof));
  const discoveryChild = await invoke('prepare', randomUUID(), {
    ...body, order_id: discoveryOrder, predecessor: discovery.attempt, confirmed: true
  });
  assert.equal(discoveryChild.generation, 2);
  assert.equal((await invokeWith(auth, 'read', null, { order_id: discoveryOrder })).outcome, 'UNRESOLVED');
  assert.equal((await invokeWith(auth, 'close', null, identity(discovery))).outcome, negative);
  assert.equal((await invoke('close', discoveryNonce, { ...discoveryProof, generation: 2 })).outcome, 'UNRESOLVED');
  assert.equal(
    (await invokeWith(auth, 'read', null, { order_id: discoveryOrder, generation: 2 })).attempt,
    discoveryChild.attempt
  );
  console.log('lost nonce discovery is exact; stale generation proof cannot select successor');

  const [linearNonce, linearProof] = await prepare();
  const linearSuccessorBody = { ...body, order_id: linearProof.order_id, predecessor: linearProof.attempt, confirmed: true };
  const linearSuccessor = await race(
    call('close', linearNonce, linearProof),
    call('prepare', randomUUID(), linearSuccessorBody)
  );
  assert.equal(linearSuccessor.prepared, true);
  assert.equal(linearSuccessor.generation, 2);
  assert.equal((await invoke('execute', linearNonce, linearProof)).outcome, negative);
  assert.equal((await invokeWith(auth, 'read', null, { order_id: linearProof.order_id })).outcome, 'UNRESOLVED');
  assert.equal(
    await sql(`select count(*) from private.s41_attempt where order_id='${linearProof.order_id}' and generation=2`),
    '1'
  );
  console.log('generation transition serializes with exact close confirmation');

  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const attack of [
      'delete from private.s41_attempt',
      'truncate private.s41_cohort',
      'insert into private.s41_witness default values',
      call('execute', id, key)
    ]) {
      await assert.rejects(sql('set role ' + role + '; ' + attack), /permission denied/);
    }
  }
  await gate(false);
  assert.equal((await invoke('execute', id, key)).outcome, negative);
  // Re-submit the exact server-issued payload through old APIs, including
  // aliases, stripped identifiers and a fake session witness.
  const saved = JSON.parse(await sql("select request from private.s41_attempt where nonce='" + id + "'"));
  const json = (value) => "'" + JSON.stringify(value) + "'::jsonb";
  const original = [saved.sale, saved.items, saved.payments].map(json).join(',');
  const contract = {
    contract_version: 2,
    capabilities: [
      'historical_credit_preservation_v1',
      'customer_projection_safe_apply_v1',
      'financial_operation_result_v1',
      'loyalty_wallet_v1'
    ]
  };
  const frozen = await books();
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const reject = async (fn, params) => {
      const statement =
        'set role ' +
        role +
        "; set s41.witness='true'; select public." +
        fn +
        '(' +
        auth +
        ',' +
        params +
        ')';
      await assert.rejects(sql(statement), /S41_(?:PROVENANCE_REQUIRED|TERMINAL_VETO)/);
    };
    for (const suffix of role === 'service_role' ? ['', '_legacy_r2b', '_unlimited'] : ['']) {
      for (const mode of ['cashier', 'cashier_inventory', 'credit']) {
        await reject(
          'pos_create_cloud_sale_' + mode + suffix,
          original + ",'loy-cash-a'," + (mode === 'credit' ? "'refund-customer'," : '') + "'alternate'"
        );
      }
      if (suffix !== '_legacy_r2b') await reject('pos_upsert_sale_shadow' + suffix, original + ",'shadow'");
    }
    if (role !== 'service_role')
      await reject(
        'pos_replicate_local_sale_v2',
        json(contract) + ',' + json(saleEvent('s41:' + key.attempt, 'lab-device-a'))
      );
    const external = "'" + key.k + "','" + key.h + "','sale.cashier_inventory'," + json(saved);
    await reject('pos_execute_financial_operation_v1', external);
    await reject('pos_execute_financial_operation_v2', external + ',' + json(contract));
    await reject('pos_create_cloud_sale_cashier_inventory', "'{}','[]','[]','loy-cash-a','unrelated-k'");
    for (const attack of [
      'insert into pos_sales default values',
      'delete from pos_financial_operations',
      "update pos_sales set local_sale_id='stripped'",
      'truncate pos_sale_items cascade',
      'update pos_products set stock=0',
      'delete from pos_folio_sequences'
    ]) {
      await assert.rejects(sql('set role ' + role + '; ' + attack), /permission denied/);
    }
  }
  assert.equal(await books(), frozen);
  console.log('legacy / Shadow / FIN and service DML blocked');
  // Real batch inventory and origin-bound receipt.
  await gate(true);
  const batch = structuredClone(body);
  Object.assign(batch.request.items[0], {
    product_id: 'lab-batch-product',
    product_name: 'Synthetic batch product',
    batch_id: 'lab-batch-real',
    unit_price: 10,
    quantity: 2,
    line_total: 20,
    line_subtotal: 20
  });
  Object.assign(batch.request.sale, { subtotal: 20, total: 20, amount_paid: 20 });
  Object.assign(batch.request.payments[0], { received_amount: 20, amount: 20 });
  const stock = async () =>
    Number(await sql("select stock from pos_product_batches where id='lab-batch-real'"));
  const priorStock = await stock();
  const [batchId, batchKey] = await prepare(randomUUID(), batch);
  const batchResult = await invoke('execute', batchId, batchKey);
  assert.equal(batchResult.outcome, 'EXECUTED');
  assert.equal(await stock(), priorStock - 2);
  assert.deepEqual(await invoke('read', batchId), batchResult);
  assert.equal(await stock(), priorStock - 2);
  const legacyReceipt = JSON.parse(
    await sql(
      `set role authenticated;select public.pos_get_financial_operation_receipt_v2(${auth},'${batchKey.k}','${batchKey.h}',${json(contract)})#>'{payload,result}'`
    )
  );
  assert.deepEqual(legacyReceipt, batchResult.receipt);
  console.log('batch and original V2 receipt');
  const service = structuredClone(body);
  service.operation = 'sale.cashier';
  delete service.request.sale.metadata;
  service.request.items[0] = {
    product_id: 'lab-service-product',
    product_name: 'Synthetic service',
    quantity: 1,
    unit_price: 10,
    line_subtotal: 10,
    line_total: 10
  };
  Object.assign(service.request.sale, { subtotal: 10, total: 10, amount_paid: 10 });
  Object.assign(service.request.payments[0], { amount: 10, received_amount: 10 });
  const [serviceId, serviceProof] = await prepare(randomUUID(), service);
  const serviceReceipt = await invoke('execute', serviceId, serviceProof);
  assert.equal(serviceReceipt.outcome, 'EXECUTED');
  assert.deepEqual(await invoke('close', serviceId, serviceProof), serviceReceipt);
  console.log('non-stock sale.cashier');
  const baseSeed = read('supabase/tests/loy_residual_reservation_sale_test.sql');
  const setupEcom = async (suffix) => {
    const seed = baseSeed.slice(
      0,
      baseSeed.indexOf('  claim_result := public.ecommerce_admin_claim_pos_draft(')
    );
    assert.ok(seed.includes('private.ecommerce_reserve_order_item_stock'));
    await sql(
      seed
        .replaceAll('ef000000', 'ef00000' + suffix)
        .replace('ef000002-0000-4000-8000-000000000001', 'ef000001-0000-4000-8000-000000000001')
        .replace("'Synthetic','draft');", "'Synthetic','draft') on conflict(id) do nothing;")
        .replaceAll('reserved-financial-', 'ecom-test-' + suffix + '-')
        .replaceAll('fixture-reserved-sale', 'fixture-reserved-sale-' + suffix) + 'end;\n$test$;\ncommit;'
    );
    return 'ef00000' + suffix + '-0000-4000-8000-000000000003';
  };
  await sql(
    "insert into private.pos_ecom_cloud_authority_enrollment_v1(license_id) values ('" + tenant + "')"
  );
  const order = await setupEcom('1');
  const prepared = JSON.parse(
    await sql(`select public.ecommerce_prepare_pos_cloud_authority_v1(${auth},'${order}')`)
  );
  assert.equal(prepared.success, true, JSON.stringify(prepared));
  const draft = 'ecom-' + order;
  const ecomKey = 'ecommerce:' + order;
  const raw = {
    cash_session_id: 'loy-cash-a',
    sale: {
      id: draft,
      local_sale_id: draft,
      sales_channel: 'ecommerce',
      ecommerce_order_id: order,
      metadata: { ecommerceOrderId: order, ecommerceConversionKey: ecomKey },
      subtotal: 10,
      total: 10,
      payment_method: 'cash',
      amount_paid: 10,
      balance_due: 0,
      change_amount: 0
    },
    items: [
      {
        id: draft + '-line',
        product_id: 'ecom-test-1-product',
        batch_id: 'ecom-test-1-lot',
        ecommerce_order_item_id: order.slice(0, -1) + '4',
        product_name: 'Synthetic product',
        quantity: 1,
        unit_price: 10,
        line_subtotal: 10,
        line_total: 10
      }
    ],
    payments: [{ id: draft + '-payment', method: 'cash', amount: 10, received_amount: 10, change_amount: 0 }]
  };
  const payload = json(raw);
  const digest = `private.financial_operation_hash('sale.cashier_inventory',private.canonical_financial_request_v1('sale.cashier_inventory',${payload}),'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`;
  const ecomArgs = `'${ecomKey}:${prepared.generation}',${digest},${payload}`;
  const bound = JSON.parse(
    await sql(
      `select public.ecommerce_acquire_pos_cloud_authority_v1(${auth},'${order}',${ecomArgs},'sale.cashier_inventory')`
    )
  );
  assert.equal(bound.success, true, JSON.stringify(bound));
  const ecomExecute = `select public.ecommerce_execute_pos_cloud_authority_v1(${auth},'${order}','${prepared.generation}',${ecomArgs},${json(contract)},'sale.cashier_inventory')#>>'{payload,success}'`;
  assert.equal(await sql(ecomExecute), 'true');
  assert.equal(await sql("select count(*) from pos_sales where id='" + draft + "'"), '1');
  console.log('independent Cloud ecommerce');
  const expiring = await setupEcom('2');
  await sql(
    "update ecommerce_orders set fulfillment_hold_expires_at=clock_timestamp()-interval '1 second' where id='" +
      expiring +
      "'"
  );
  const [jobId, jobProof] = await prepare();
  const expireJob = 'select private.ecommerce_expire_abandoned_stock_reservations()';
  const jobClose = await race(
    "select id from ecommerce_orders where id='" +
      expiring +
      "' for update; " +
      call('close', jobId, jobProof),
    call('execute', jobId, jobProof),
    'commit',
    async () => assert.equal(await sql(expireJob), '0')
  );
  assert.equal(jobClose.outcome, negative);
  assert.equal(await sql(expireJob), '1');
  assert.equal(
    await sql("select stock||':'||committed_stock from pos_products where id='ecom-test-2-product'").then(
      (x) => x.split(':').map(Number).join(':')
    ),
    '17:0'
  );
  console.log('ecommerce SKIP LOCKED and expired reservation');

  const [pending, pendingKey] = await prepare();
  const unchanged = await books();
  // PR338 closes its synthetic staff device during entitlement tests.
  // Reactivate that test identity in this disposable clone only.
  await sql(`update license_devices set is_active=true,security_token='lab-device-token-b'
   where device_fingerprint='lab-device-b';
 update license_staff_sessions set revoked_at=null where id='00000000-0000-0000-0000-0000000000c1'`);
  const foreignActor = "'lab-license-a','lab-device-b','lab-device-token-b','lab-staff-session'";
  assert.equal(
    await sql('select private.validate_pos_sync_context(' + foreignActor + ")->>'actor_type'"),
    'staff'
  );
  for (const cmd of ['close', 'execute', 'read']) {
    const other = await sql(call(cmd, pending, pendingKey).replace(auth, foreignActor));
    assert.deepEqual(JSON.parse(other), { outcome: 'UNRESOLVED' });
  }
  assert.deepEqual(
    JSON.parse(await sql(call('close', pending, pendingKey).replace('lab-license-a', 'lab-license-b'))),
    { outcome: 'UNRESOLVED' }
  );
  assert.equal((await invoke('read', pending)).prepared, true);
  console.log('authenticated foreign actor, station, device and non-enrolled license');
  await assert.rejects(
    sql(
      "begin; update license_devices set is_active=false where device_fingerprint='lab-device-a'; " +
        call('execute', pending, pendingKey)
    ),
    /DEVICE_NOT_ACTIVE/
  );
  assert.deepEqual(await invoke('close', pending, { ...pendingKey, confirmed: false }), {
    outcome: 'UNRESOLVED'
  });
  assert.deepEqual(await invoke('prepare', pending, { ...body, operation: 'sale.credit' }), {
    outcome: 'UNRESOLVED'
  });
  assert.deepEqual(await invoke('prepare', randomUUID(), { ...body, request: saved }), {
    outcome: 'UNRESOLVED'
  });
  await assert.rejects(
    sql("update private.s41_attempt set decision='PREPARED' where nonce='" + id + "'"),
    /S41_TERMINAL_CONFLICT|S41_IMMUTABLE/
  );
  await assert.rejects(sql('truncate private.s41_cohort cascade'), /S41_IMMUTABLE/);

  const lock = "select private.lock_financial_operation_v1('" + tenant + "','" + pendingKey.k + "')";
  await assert.rejects(
    sql('begin isolation level serializable; ' + call('execute', pending, pendingKey)),
    /S41_INVALID_COMMAND/
  );
  await assert.rejects(
    race(lock, "set lock_timeout='1200ms'; " + call('execute', pending, pendingKey), 'commit', async () =>
      wait(1400)
    ),
    /lock timeout/
  );
  assert.equal((await invoke('read', pending)).outcome, 'UNRESOLVED');
  const revoked = await race(
    "select private.s41_switch('" + tenant + "',false)",
    call('execute', pending, pendingKey)
  );
  assert.deepEqual(revoked, { outcome: 'UNRESOLVED' });
  await gate(true);
  await sql("update private.pos_fin01_qa_pilots_v2 set protocol=1 where license_id='" + tenant + "'");
  assert.equal((await invoke('close', pending, pendingKey)).outcome, negative);
  assert.equal((await invoke('execute', pending, pendingKey)).outcome, negative);
  assert.deepEqual(await invoke('read', batchId), batchResult);
  await sql(
    "update private.pos_fin01_qa_pilots_v2 set protocol=2,generation=generation+1 where license_id='" +
      tenant +
      "'"
  );
  assert.equal((await invoke('execute', pending, pendingKey)).outcome, negative);
  const [expired, expiryKey] = await prepare();
  const [transition, transitionKey] = await prepare();
  const shorten = `update license_admin_sessions set expires_at=clock_timestamp()+interval '3 seconds',last_used_at=clock_timestamp()`;
  await sql(shorten);
  await assert.rejects(
    race(
      "select private.lock_financial_operation_v1('" + tenant + "','" + expiryKey.k + "')",
      call('execute', expired, expiryKey),
      'commit',
      async () =>
        sql(
          'select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp())+0.2)) from license_admin_sessions'
        )
    ),
    /S41_EXPIRED/
  );
  assert.equal(await books(), unchanged);
  console.log('timeout, disabled cohort, recovery only, protocol epoch, expired session');
  assert.equal(await sql('select count(*) from private.s41_witness'), '0');
  await sql("update license_admin_sessions set expires_at=clock_timestamp()+interval '1 day'");
  // Use the materialization primitive invoked by the real scheduler. The
  // PR338 snapshot does not include scheduled notification infrastructure.
  await sql(
    read('supabase/bootstrap/oss_bootstrap_license_period_schema.sql').split('\n').slice(0, 25).join('\n')
  );
  await sql(extractFunction(migration('20260916083608'), 'private.materialize_expired_license_to_free_v1'));
  await sql(
    "insert into plans(id,code,name,max_devices,price,features,is_active) values (gen_random_uuid(),'free_trial','synthetic free',1,0,'{}',true);update plans set price=100 where code='pro_monthly'"
  );
  assert.equal(
    await sql(`select private.materialize_expired_license_to_free_v1('${tenant}')->>'changed'`),
    'false'
  );

  const demote = `update licenses set expires_at=clock_timestamp()-interval '60 days',is_lifetime=false where id='${tenant}';
  select private.materialize_expired_license_to_free_v1('${tenant}')`;
  const denied = await race(demote, call('execute', transition, transitionKey), 'commit');
  assert.deepEqual(denied, { outcome: 'UNRESOLVED' });
  assert.equal(
    await sql("select p.code from licenses l join plans p on p.id=l.plan_id where l.id='" + tenant + "'"),
    'free_trial'
  );
  assert.equal(await books(), unchanged);
  console.log('license materialization fenced');
  // Restore only this disposable tenant after proving the demotion race so the
  // final Caja recovery case can prepare an authenticated Cloud attempt.
  await sql(`update licenses set plan_id=(select id from plans where code='pro_monthly'),
    is_lifetime=true,expires_at=clock_timestamp()+interval '30 days' where id='${tenant}'`);

  // Recovery is authorized by the current same-actor/device/license session,
  // even after the original session expires and Caja closes. No recovery call
  // dispatches or projects a sale.
  const recoveryOrder = randomUUID();
  const [preparedNonce, preparedIdentity] = await prepare(randomUUID(), { ...body, order_id: recoveryOrder });
  const [positiveNonce, positiveIdentity] = await prepare();
  const positiveReceipt = await invoke('execute', positiveNonce, positiveIdentity);
  assert.equal(positiveReceipt.outcome, 'EXECUTED');
  const cashState = JSON.parse(await sql(`select jsonb_build_object(
    'cash_session_id',id,'closing_counted_amount',expected_cash_total,'next_shift_fund',0,
    'expected_version',server_version) from pos_cash_sessions where id='loy-cash-a'`));
  const cashCloseJson = JSON.stringify(cashState).replaceAll("'", "''");
  const cashCloseContract = JSON.stringify(contract).replaceAll("'", "''");
  const cashCloseHash = `private.financial_operation_hash('cash.close',
    private.canonical_financial_request_v1('cash.close','${cashCloseJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`;
  assert.equal(await sql(`select public.pos_execute_financial_operation_v2(${auth},'r1-recovery-cash-close',
    ${cashCloseHash},'cash.close','${cashCloseJson}'::jsonb,'${cashCloseContract}'::jsonb)#>>'{payload,success}'`), 'true');
  assert.equal(await sql("select status from pos_cash_sessions where id='loy-cash-a'"), 'closed');

  const renewToken = 'lab-admin-session-r1';
  const renewedAuth = "'lab-license-a','lab-device-a','lab-device-token-a','" + renewToken + "'";
  await sql(`insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
    select '00000000-0000-0000-0000-0000000000c2',license_id,admin_user_id,device_id,
      extensions.crypt('${renewToken}',extensions.gen_salt('bf')),clock_timestamp()+interval '1 day',clock_timestamp()
    from license_admin_sessions where extensions.crypt('lab-admin-session',session_token_hash)=session_token_hash limit 1`);
  await sql("update license_admin_sessions set expires_at=clock_timestamp()-interval '1 second' where extensions.crypt('lab-admin-session',session_token_hash)=session_token_hash");
  const renewedRead = await invokeWith(renewedAuth, 'read', preparedNonce);
  assert.equal(renewedRead.outcome, 'UNRESOLVED');
  const recoveryBooksBeforeClose = await books();
  const recoveryNegative = await invokeWith(renewedAuth, 'close', null, identity(renewedRead));
  assert.equal(recoveryNegative.outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.equal(await books(), recoveryBooksBeforeClose);
  assert.equal((await invokeWith(renewedAuth, 'close', null, { order_id: recoveryOrder, confirmed: true })).outcome,
    'UNRESOLVED');
  assert.equal((await invokeWith(renewedAuth, 'execute', preparedNonce, preparedIdentity)).outcome,
    'DEFINITIVELY_NOT_EXECUTED');
  assert.deepEqual(await invokeWith(renewedAuth, 'read', positiveNonce), positiveReceipt);
  assert.equal((await invokeWith(renewedAuth, 'execute', positiveNonce, positiveIdentity)).outcome, 'UNRESOLVED');
  await assert.rejects(invoke('execute', preparedNonce, preparedIdentity), /ACTOR_SESSION_INVALID|S41_EXPIRED/);
  const closedTurnOrder = randomUUID();
  assert.equal((await invokeWith(renewedAuth, 'prepare', randomUUID(), {
    ...body, order_id: closedTurnOrder,
    request: { ...body.request, cash_session_id: 'loy-cash-a' }
  })).outcome, 'UNRESOLVED');
  await assert.rejects(invokeWith(
    "'lab-license-a','lab-device-a','lab-device-token-a','invalid-r1-session'",
    'prepare', randomUUID(), { ...body, order_id: randomUUID() }
  ), /ACTOR_SESSION_INVALID/);
  console.log('renewed session READ/CLOSE and closed-turn / invalid-session rejection');

  // Open a real new turn through FIN01 after the original Caja has closed.
  const opening = { opening: { opening_amount: 0, opening_origin: 'manual' } };
  const openingJson = JSON.stringify(opening).replaceAll("'", "''");
  const openingHash = await sql(`select private.financial_operation_hash('cash.open',
    private.canonical_financial_request_v1('cash.open','${openingJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa',null,'lab-station-a')`);
  const openingReceipt = JSON.parse(await sql(`select public.pos_execute_financial_operation_v2(${renewedAuth},
    'r11-recovery-open-new-turn','${openingHash}','cash.open','${openingJson}'::jsonb,'${cashCloseContract}'::jsonb)`));
  assert.equal(openingReceipt.payload.success, true, JSON.stringify(openingReceipt));
  const successorShift = openingReceipt.payload.cash_session.id;

  // A new generation is admitted only with the same actor/device lineage and
  // its own current session, station and FIN01-opened turn. The predecessor stays immutable.
  const unresolvedOrder = randomUUID();
  const unresolvedRoot = await invokeWith(renewedAuth, 'prepare', randomUUID(), {
    ...body, order_id: unresolvedOrder,
    request: { ...body.request, cash_session_id: successorShift }
  });
  assert.equal(unresolvedRoot.prepared, true);
  assert.equal((await invokeWith(renewedAuth, 'prepare', randomUUID(), {
    ...body, order_id: unresolvedOrder, predecessor: unresolvedRoot.attempt, confirmed: true,
    request: { ...body.request, cash_session_id: successorShift }
  })).outcome, 'UNRESOLVED');
  assert.equal(await sql(`select count(*) from private.s41_attempt
    where order_id='${unresolvedOrder}' and generation=2`), '0');

  await sql(`update license_devices set is_active=true,security_token='r11-device-b-admin',
      device_mode='admin_only',device_role='admin' where device_fingerprint='lab-device-b';
    insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
    values('00000000-0000-0000-0000-0000000000c3','${tenant}',
      '00000000-0000-0000-0000-0000000000aa','00000000-0000-0000-0000-00000000000b',
      extensions.crypt('r11-admin-device-b',extensions.gen_salt('bf')),
      clock_timestamp()+interval '1 day',clock_timestamp());`);
  const otherDeviceAdminAuth = "'lab-license-a','lab-device-b','r11-device-b-admin','r11-admin-device-b'";
  assert.equal(await sql(`select private.validate_pos_sync_context(${otherDeviceAdminAuth})->>'actor_key'`),
    'admin:00000000-0000-0000-0000-0000000000aa');
  assert.deepEqual(await invokeWith(otherDeviceAdminAuth, 'read', preparedNonce), { outcome: 'UNRESOLVED' });
  assert.deepEqual(await invokeWith(otherDeviceAdminAuth, 'close', null, identity(renewedRead)), { outcome: 'UNRESOLVED' });
  await sql(`update license_devices set is_active=true,security_token='lab-device-token-b',
      device_mode='staff_only',device_role='staff' where device_fingerprint='lab-device-b';
    update license_staff_sessions set revoked_at=null
    where id='00000000-0000-0000-0000-0000000000c1'`);
  const foreignSuccessor = await invokeWith(foreignActor, 'prepare', randomUUID(), {
    ...body, order_id: recoveryOrder, predecessor: preparedIdentity.attempt, confirmed: true,
    request: { ...body.request, cash_session_id: successorShift }
  });
  assert.deepEqual(foreignSuccessor, { outcome: 'UNRESOLVED' });
  assert.equal(await sql(`select count(*) from private.s41_attempt
    where order_id='${recoveryOrder}' and generation=2`), '0');

  const successorBody = {
    ...body, order_id: recoveryOrder, predecessor: preparedIdentity.attempt, confirmed: true,
    request: { ...body.request, cash_session_id: successorShift }
  };
  const parentBooksAfterClose = await books();
  const stockBeforeSuccessor = Number(await sql("select stock from pos_products where id='loy-tender-product'"));
  const successorOne = randomUUID();
  const successorTwo = randomUUID();
  const concurrentSuccessor = await race(
    sqlAuth(renewedAuth, 'prepare', successorOne, successorBody),
    sqlAuth(renewedAuth, 'prepare', successorTwo, successorBody)
  );
  assert.equal(concurrentSuccessor.prepared, true);
  assert.equal(concurrentSuccessor.generation, 2);
  assert.equal(concurrentSuccessor.root, preparedIdentity.root);
  assert.equal(await sql(`select count(*) from private.s41_attempt
    where predecessor='${preparedIdentity.attempt}' and order_id='${recoveryOrder}' and generation=2`), '1');
  const successorRead = await invokeWith(renewedAuth, 'read', null,
    { order_id: recoveryOrder, generation: 2 });
  assert.equal(successorRead.attempt, concurrentSuccessor.attempt);
  assert.notEqual(successorRead.k, preparedIdentity.k);
  assert.notEqual(successorRead.nonce, preparedNonce);
  assert.equal(await sql(`select actor_session='00000000-0000-0000-0000-0000000000c2'
    from private.s41_attempt where id='${successorRead.attempt}'`), 't');
  assert.equal(await sql(`select shift from private.s41_attempt where id='${successorRead.attempt}'`), successorShift);
  assert.equal(await sql(`select actor_session='00000000-0000-0000-0000-0000000000c2'
    from private.s41_attempt where id='${preparedIdentity.attempt}'`), 'f');
  assert.equal(await books(), parentBooksAfterClose);

  const successorReceipt = await invokeWith(renewedAuth, 'execute', successorRead.nonce, identity(successorRead));
  assert.equal(successorReceipt.outcome, 'EXECUTED');
  assert.equal(successorReceipt.receipt.sale.id, 's41:' + successorRead.attempt);
  assert.deepEqual(await invokeWith(renewedAuth, 'read', successorRead.nonce), successorReceipt);
  assert.equal((await invokeWith(renewedAuth, 'execute', preparedNonce, preparedIdentity)).outcome,
    'DEFINITIVELY_NOT_EXECUTED');
  assert.equal(await sql(`select count(*) from pos_sales where id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from pos_financial_operations where idempotency_key='${preparedIdentity.k}'`), '0');
  assert.equal(await sql(`select count(*) from pos_sale_items where sale_id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from pos_sale_payments where sale_id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from pos_cash_movements where sale_id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from pos_inventory_movements where sale_id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from pos_sale_cancellations where sale_id='s41:${preparedIdentity.attempt}'`), '0');
  assert.equal(await sql(`select count(*) from private.pos_loyalty_entries
    where source_sale_id='s41:${preparedIdentity.attempt}' or idempotency_key='${preparedIdentity.k}'`), '0');
  assert.equal(await sql(`select count(*) from pos_sales where id='s41:${successorRead.attempt}' and folio is not null`), '1');
  assert.equal(await sql(`select count(*) from pos_financial_operations
    where license_id='${tenant}' and idempotency_key='${successorRead.k}' and status='completed'`), '1');
  assert.equal(await sql(`select count(*) from pos_sale_items where sale_id='s41:${successorRead.attempt}'`), '1');
  assert.equal(await sql(`select count(*) from pos_sale_payments
    where sale_id='s41:${successorRead.attempt}' and amount=100`), '1');
  assert.equal(await sql(`select count(*) from pos_cash_movements where sale_id='s41:${successorRead.attempt}'`), '1');
  assert.equal(await sql(`select count(*) from pos_inventory_movements where sale_id='s41:${successorRead.attempt}'`), '1');
  assert.equal(await sql(`select count(*) from pos_customer_ledger where sale_id='s41:${successorRead.attempt}'`), '0');
  assert.equal(await sql(`select count(*)||':'||sum(amount) from private.pos_loyalty_entries
    where source_sale_id='s41:${successorRead.attempt}' and event_type='earn'`), '1:3.000000');
  assert.equal(Number(await sql("select stock from pos_products where id='loy-tender-product'")), stockBeforeSuccessor - 1);
  console.log('renewed session and new turn: one authorized successor executed; predecessor remains vetoed');
  for (const database of enrollmentDatabases) {
    await sqlIn('postgres', `drop database if exists ${database} with (force)`);
  }
  await sqlIn('postgres', `drop database if exists ${baseDatabase} with (force)`);
  console.log('S41 isolated assertions passed');
}
