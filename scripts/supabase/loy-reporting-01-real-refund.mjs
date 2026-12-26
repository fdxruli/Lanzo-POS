// Runs only on a disposable clone of the existing real credit-refund fixture.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
const exec = promisify(execFile);
assert.ok(process.argv.includes('--isolated-fixture'));
assert.equal(process.env.PGHOST, '127.0.0.1');
assert.equal(process.env.PGDATABASE, 'loy_reporting_refund_fixture');
assert.ok(process.env.PSQL_BIN && process.env.LOY_REPORTING_EVIDENCE_DIR);
const evidence = resolve(process.env.LOY_REPORTING_EVIDENCE_DIR);
await mkdir(evidence, { recursive: true });
const args = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT || '5432', '-d', process.env.PGDATABASE];
const psql = (...extra) => exec(process.env.PSQL_BIN, [...args, ...extra], { maxBuffer: 16 * 1024 * 1024 });
const sql = async text => (await psql('-Atqc', text)).stdout.trim();
const runFile = async file => psql('-f', file);
assert.match(await sql("select host(inet_server_addr())||'|'||current_database()||'|'||current_setting('server_version_num')"), /^127\.0\.0\.1\|loy_reporting_refund_fixture\|17[0-9]{4}$/);
await runFile('supabase/tests/fixtures/pharmacy-stage3-current-financial/far001-report-rpcs.sql');
await runFile('supabase/migrations/20261119010000_far_001_pharmacy_financial_reports.sql');
const signature = 'public.pos_get_sales_final_overview_unlimited(text,text,text,text,timestamptz,timestamptz,text,uuid,uuid,text,text,text,text)';
assert.equal(await sql(`select md5(replace(pg_get_functiondef('${signature}'::regprocedure),chr(13),''))`), '3b04db75f33e2fa2552c3bd95f11eec3');
const loyalty = await readFile('supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql', 'utf8');
function statement(start, end) {
  const from = loyalty.indexOf(start); const to = loyalty.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return loyalty.slice(from, to + end.length);
}
let setup = "create unique index if not exists loy_reporting_test_customers on public.pos_customers(license_id,id);\n" +
  "create unique index if not exists loy_reporting_test_sales on public.pos_sales(license_id,id);\n";
setup += statement('create or replace function private.pos_loyalty_license_eligible_v1(', '$function$;') + '\n';
for (const table of ['pos_loyalty_programs','pos_loyalty_accounts','pos_loyalty_entries']) {
  setup += statement(`create table if not exists private.${table} (`, '\n);') + '\n';
}
setup += "create index if not exists idx_pos_loyalty_entries_sale on private.pos_loyalty_entries(license_id,source_sale_id,event_type) where source_sale_id is not null;\n";
setup += "revoke all on function private.pos_loyalty_license_eligible_v1(uuid) from public,anon,authenticated,service_role;\n";
setup += "update public.plans set features=features || '{\"cloud_reports_sync\":true,\"cloud_sales_reports_final\":true}'::jsonb;\n";
const setupPath = join(evidence, 'loy-reporting-real-refund-setup.sql');
await writeFile(setupPath, setup);
await runFile(setupPath);
// The isolated clone reproduces the known historical ledger shape; no remote
// project is linked or queried by this runner.
await sql(`create schema if not exists supabase_migrations;
  create table if not exists supabase_migrations.schema_migrations (
    version text primary key, name text, statements text[]
  );
  insert into supabase_migrations.schema_migrations(version,name,statements)
  values ('20261119010000','far_001_pharmacy_financial_reports',null)
  on conflict (version) do nothing;`);

async function probe(expectedDefinition) {
  const { stdout } = await psql('--csv', '-f', 'scripts/supabase/loy-reporting-01-catalog-probe.sql');
  const rows = stdout.trim().split(/\r?\n/);
  assert.equal(rows.length, 2, stdout);
  const values = rows[1].split(',');
  assert.equal(values[0], expectedDefinition);
  assert.equal(values[2], '3ee818f902b2cf7d4262e5bcfe6fe1cd');
  assert.ok(['t','true'].includes(values[4]), stdout);
  return values;
}
const beforeCatalog = await probe('3b04db75f33e2fa2552c3bd95f11eec3');
// Actual PostgreSQL catalog must reject an empty array (not the observed NULL)
// and an incorrect historical name; restore the synthetic row afterward.
for (const change of ["statements = array[]::text[]", "name = 'incorrect_name'"]) {
  await sql(`update supabase_migrations.schema_migrations set ${change} where version='20261119010000'`);
  const drift = (await psql('--csv', '-f', 'scripts/supabase/loy-reporting-01-catalog-probe.sql')).stdout.trim().split(/\r?\n/).at(-1);
  assert.match(drift, /,(?:f|false)$/);
  await sql("update supabase_migrations.schema_migrations set name='far_001_pharmacy_financial_reports', statements=null where version='20261119010000'");
  assert.deepEqual(await probe('3b04db75f33e2fa2552c3bd95f11eec3'), beforeCatalog);
}

const base = await readFile('supabase/tests/loy_credit_allocation_reversal_test.sql', 'utf8');
const anchor = "  refunded := pg_temp.loy_fin01('customer.allocation_refund','refund-test-allocation',request);";
assert.equal(base.split(anchor).length, 2);
const report = "public.pos_get_sales_final_overview('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',p_date_from=>now()-interval '1 day',p_date_to=>now()+interval '1 day',p_scope=>'license',p_customer_id=>'refund-customer')";
async function exercise(expected, phase) {
  const inserted = `  response := ${report};\n  assert (response #>> '{overview,later_collected_total}')::numeric = 50, response::text;\n${anchor}\n  response := ${report};\n  assert (response #>> '{overview,later_collected_total}')::numeric = ${expected}, response::text;\n`;
  const file = join(evidence, `loy-reporting-real-refund-${phase}.sql`);
  const cancelAnchor = "  assert cancelled #>> '{sale,status}' = 'cancelled', cancelled::text;";
  assert.equal(base.split(cancelAnchor).length, 2);
  const cancellationCheck = `${cancelAnchor}\n  response := ${report};\n  assert (response #>> '{overview,later_collected_total}')::numeric = ${expected}, response::text;`;
  await writeFile(file, base.replace(anchor, inserted).replace(cancelAnchor, cancellationCheck));
  await runFile(file);
  console.log(`${phase}: later collections before 50, after ${expected}; real FIN01 allocation-refund writer`);
}
await exercise(50, 'RED');
await runFile('supabase/migrations/20261226010000_loy_reporting_01_wallet_reconciliation.sql');
const afterCatalog = await probe('1d8c5f8730db56be2ea65d63a3ff728c');
assert.deepEqual(afterCatalog.slice(1, 4), beforeCatalog.slice(1, 4), 'ACL and dependency definition must remain unchanged');
// Deliberate security drift only in this disposable clone must fail the probe.
await sql(`revoke execute on function ${signature} from service_role`);
let badProbe = (await psql('--csv', '-f', 'scripts/supabase/loy-reporting-01-catalog-probe.sql')).stdout.trim().split(/\r?\n/).at(-1);
assert.match(badProbe, /,(?:f|false)$/);
await sql(`grant execute on function ${signature} to service_role`);
assert.deepEqual(await probe('1d8c5f8730db56be2ea65d63a3ff728c'), afterCatalog);
await sql('drop index private.idx_pos_loyalty_entries_sale');
badProbe = (await psql('--csv', '-f', 'scripts/supabase/loy-reporting-01-catalog-probe.sql')).stdout.trim().split(/\r?\n/).at(-1);
assert.match(badProbe, /,(?:f|false)$/);
await sql('create index idx_pos_loyalty_entries_sale on private.pos_loyalty_entries(license_id,source_sale_id,event_type) where source_sale_id is not null');
assert.deepEqual(await probe('1d8c5f8730db56be2ea65d63a3ff728c'), afterCatalog);
await exercise(20, 'GREEN');
