import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const migration = '20261204120000_pharmacy_catalog_f02_cloud_export_ecommerce_closeout.sql';
const fixtureRoot = resolve('supabase/tests/fixtures/pharmacy-ecommerce-f02');
const evidenceDir = process.env.PHARMACY_F02_EVIDENCE_DIR;
const sources = [
  '00-production-compatible-schema.sql',
  '04-synthetic-auth-fixture.sql',
  '03-deployed-dependencies.sql',
  '02-deployed-helpers.sql',
  '01-deployed-routines.sql',
  '05-deployed-contract-preflight.sql',
];

function writeEvidence(value) {
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(resolve(evidenceDir, 'postgres-validation.json'), `${JSON.stringify(value, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const evidence = {
  status: 'FAIL',
  candidate: process.env.CANDIDATE ?? null,
  base: process.env.BASE_SHA ?? null,
  postgres_image: 'postgres:17.6',
  migration,
  source_files: [...sources, migration, '06-functional-cases.sql'],
  synthetic_fixture_scope: [
    'PostgreSQL roles anon, authenticated, and service_role (cluster-level test roles)',
    'private.license_entitlement_state_v1 and private.ecommerce_admin_authorize_v2 adapters for fixed QA tenant credentials',
    'two QA licenses, entitlement rows, business profiles, portals, products, laboratories, batches, and publications',
    'the table fixture copies production columns, types, defaults, primary keys, and unique constraints; foreign keys, RLS policies, and unrelated triggers are omitted',
    'the deployed public-catalog trigger name and events are attached to the captured production revision helper because the minimal schema omits all trigger wiring',
  ],
  production_contracts_executed: [
    'private.ecommerce_product_public_jsonb',
    'private.ecommerce_product_public_signature',
    'public.ecommerce_admin_sync_published_catalog (v1)',
    'public.ecommerce_admin_sync_published_catalog_v2',
    'public.ecommerce_admin_sync_published_catalog_v3',
  ],
  production_helpers_executed: [
    'private.ecommerce_admin_error',
    'private.ecommerce_apply_product_configuration_checked',
    'private.ecommerce_apply_wholesale_tiers',
    'private.ecommerce_bump_catalog_revision_on_product_change',
    'private.ecommerce_configuration_error_from_message',
    'private.ecommerce_license_feature_bool',
    'private.ecommerce_parse_source_revision',
    'private.ecommerce_product_publicly_available',
    'private.ecommerce_projection_payload_hash',
    'private.ecommerce_reconcile_published_product_capability',
    'private.ecommerce_sanitize_pharmacy_details_v1',
    'private.ecommerce_source_revision_decision',
    'private.ecommerce_license_feature_text',
    'private.product_uses_batches',
    'private.loy_store_pharmacy_sellable_stock',
    'private.ecommerce_normalized_business_types',
    'private.ecommerce_business_supports_capability',
  ],
  case_count: 0,
  cases: [],
};

try {
  const { CANDIDATE, POSTGRES_SERVICE, PSQL_BIN } = process.env;
  if (!CANDIDATE || !POSTGRES_SERVICE || !PSQL_BIN || !evidenceDir) {
    throw new Error('CANDIDATE, POSTGRES_SERVICE, PSQL_BIN, and PHARMACY_F02_EVIDENCE_DIR are required');
  }

  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status !== 0 || head.stdout.trim() !== CANDIDATE) {
    throw new Error(`Candidate mismatch: expected ${CANDIDATE}, checked out ${head.stdout.trim()}`);
  }

  const migrationPath = resolve('supabase/migrations', migration);
  const sql = [
    ...sources.map((file) => readFileSync(resolve(fixtureRoot, file), 'utf8')),
    '\\echo PHARMACY_F02_MIGRATION_APPLY=BEGIN\n',
    readFileSync(migrationPath, 'utf8'),
    '\\echo PHARMACY_F02_MIGRATION_APPLY=PASS\n',
    readFileSync(resolve(fixtureRoot, '06-functional-cases.sql'), 'utf8'),
  ].join('\n');

  const result = spawnSync(PSQL_BIN, [
    '-X',
    '-v', 'ON_ERROR_STOP=1',
    '-A',
    '-t',
    '-d', 'pharmacy_ecommerce_f02',
  ], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(resolve(evidenceDir, 'postgres-validation.log'), `${stdout}${stderr ? `\nSTDERR:\n${stderr}` : ''}`);
  }

  const resultsLine = stdout.split(/\r?\n/u).findLast((line) => line.startsWith('F02_SQL_CASE_RESULTS='));
  if (resultsLine) {
    const parsed = JSON.parse(resultsLine.slice('F02_SQL_CASE_RESULTS='.length));
    evidence.postgres_version = parsed.postgres_version;
    evidence.production_source_hashes = parsed.production_source_hashes;
    evidence.production_effective_source_hashes = parsed.production_effective_source_hashes;
    evidence.production_effective_source_count = parsed.production_effective_source_count;
    evidence.production_effective_source_mismatches = parsed.production_effective_source_mismatches;
    evidence.case_count = parsed.case_count;
    evidence.cases = parsed.cases;
  }
  evidence.exit_code = result.status;
  evidence.signal = result.signal ?? null;
  evidence.error = result.error?.message ?? null;
  evidence.migration_apply_marker = stdout.includes('PHARMACY_F02_MIGRATION_APPLY=PASS') ? 'PASS' : 'NOT CONFIRMED';
  evidence.status = result.status === 0
    && evidence.migration_apply_marker === 'PASS'
    && evidence.postgres_version?.split(' ')[0] === '17.6'
    && evidence.production_effective_source_count === 25
    && evidence.production_effective_source_mismatches === 0
    && evidence.case_count === 16
    && evidence.cases.length === 16
    ? 'PASS'
    : 'FAIL';

  if (evidence.status !== 'PASS') {
    evidence.output_tail = `${stdout}\nSTDERR:\n${stderr}`.slice(-20000);
  }
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
}

writeEvidence(evidence);
if (evidence.status !== 'PASS') process.exitCode = 1;
