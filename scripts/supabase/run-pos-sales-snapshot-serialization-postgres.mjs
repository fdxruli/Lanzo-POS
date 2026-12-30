import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const migration = '20261205130000_pos_sales_snapshot_laboratory_serialization.sql';
const fixtureRoot = resolve('supabase/tests/fixtures/pos-sales-snapshot-serialization');
const evidenceDir = process.env.POS_SNAPSHOT_EVIDENCE_DIR;

const routineSources = [
  ['supabase/migrations/20260625112333_fase6a_ventas_cloud_base.sql', [
    'private.pos_sale_to_jsonb',
    'private.pos_sale_payment_to_jsonb',
  ]],
  ['supabase/migrations/20260626043014_fase6c_cloud_sales_inventory_batches.sql', [
    'private.pos_sale_item_to_jsonb',
  ]],
  ['supabase/migrations/20261124220046_pos_consistent_snapshots_v1.sql', [
    'public.pos_pull_sales_snapshot_v2',
  ]],
];

function writeEvidence(value) {
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(resolve(evidenceDir, 'postgres-validation.json'), JSON.stringify(value, null, 2) + '\n');
  }
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function extractRoutine(source, routineName, filePath) {
  const escapedName = routineName.replace(/\./gu, '\\.');
  const start = source.search(new RegExp(
    'create\\s+or\\s+replace\\s+function\\s+' + escapedName + '\\s*\\(',
    'iu'
  ));
  if (start < 0) throw new Error('Routine ' + routineName + ' not found in ' + filePath);

  const suffix = source.slice(start);
  const ends = ['$function$;', '$$;']
    .map((marker) => suffix.indexOf(marker))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  if (!ends.length) throw new Error('Routine terminator not found for ' + routineName + ' in ' + filePath);
  const end = ends[0];
  const marker = suffix.slice(end).startsWith('$function$;') ? '$function$;' : '$$;';
  return suffix.slice(0, end + marker.length);
}

const evidence = {
  status: 'FAIL',
  candidate: process.env.CANDIDATE ?? null,
  base: process.env.BASE_SHA ?? null,
  postgres_image: 'postgres:17.6',
  migration,
  source_files: [
    ...routineSources.map(([file]) => file),
    'supabase/tests/fixtures/pos-sales-snapshot-serialization/00-contract-schema.sql',
    'supabase/tests/fixtures/pos-sales-snapshot-serialization/01-contract-preflight.sql',
    'supabase/migrations/' + migration,
    'supabase/tests/fixtures/pos-sales-snapshot-serialization/02-functional-cases.sql',
  ],
  production_contracts_executed: [
    'private.pos_sale_to_jsonb',
    'private.pos_sale_item_to_jsonb',
    'private.pos_sale_payment_to_jsonb',
    'public.pos_pull_sales_snapshot_v2',
  ],
  production_rpc_source_md5_before_migration: '4855f79b28fbb117f633a6041b770764',
  production_serializer_source_md5_before_migration: '66f879712b8e8dbdd9fd600f9358eefd',
  cases: [],
};

try {
  const { CANDIDATE, POSTGRES_SERVICE, PSQL_BIN } = process.env;
  if (!CANDIDATE || !POSTGRES_SERVICE || !PSQL_BIN || !evidenceDir) {
    throw new Error('CANDIDATE, POSTGRES_SERVICE, PSQL_BIN, and POS_SNAPSHOT_EVIDENCE_DIR are required');
  }

  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status !== 0 || head.stdout.trim() !== CANDIDATE) {
    throw new Error('Candidate mismatch: expected ' + CANDIDATE + ', checked out ' + head.stdout.trim());
  }

  const routines = [];
  for (const [file, names] of routineSources) {
    const source = readFileSync(resolve(file), 'utf8');
    for (const name of names) routines.push(extractRoutine(source, name, file));
  }

  const sql = [
    readFileSync(resolve(fixtureRoot, '00-contract-schema.sql'), 'utf8'),
    ...routines,
    [
      'alter function private.pos_sale_to_jsonb(public.pos_sales) owner to postgres;',
      'alter function private.pos_sale_item_to_jsonb(public.pos_sale_items) owner to postgres;',
      'alter function private.pos_sale_payment_to_jsonb(public.pos_sale_payments) owner to postgres;',
      'alter function public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz) owner to postgres;',
      'revoke all on function private.pos_sale_to_jsonb(public.pos_sales) from public, anon, authenticated, service_role;',
      'revoke all on function private.pos_sale_item_to_jsonb(public.pos_sale_items) from public, anon, authenticated, service_role;',
      'revoke all on function private.pos_sale_payment_to_jsonb(public.pos_sale_payments) from public, anon, authenticated, service_role;',
      'revoke all on function public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz) from public;',
      'grant execute on function public.pos_pull_sales_snapshot_v2(text,text,text,text,integer,bigint,jsonb,timestamptz,timestamptz) to anon, authenticated, service_role;',
    ].join('\n'),
    readFileSync(resolve(fixtureRoot, '01-contract-preflight.sql'), 'utf8'),
    '\\echo POS_SNAPSHOT_MIGRATION_APPLY=BEGIN\n',
    readFileSync(resolve('supabase/migrations', migration), 'utf8'),
    '\\echo POS_SNAPSHOT_MIGRATION_APPLY=PASS\n',
    readFileSync(resolve(fixtureRoot, '02-functional-cases.sql'), 'utf8'),
  ].join('\n');

  const result = spawnSync(PSQL_BIN, [
    '-X',
    '-v', 'ON_ERROR_STOP=1',
    '-A',
    '-t',
    '-d', 'pos_sales_snapshot_serialization',
  ], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(resolve(evidenceDir, 'postgres-validation.log'), stdout + (stderr ? '\nSTDERR:\n' + stderr : ''));
  }

  const resultsLine = stdout.split(/\r?\n/u).findLast((line) => line.startsWith('POS_SNAPSHOT_SQL_CASE_RESULTS='));
  if (resultsLine) {
    const parsed = JSON.parse(resultsLine.slice('POS_SNAPSHOT_SQL_CASE_RESULTS='.length));
    evidence.postgres_version = parsed.postgres_version;
    evidence.production_rpc_source_md5_after_migration = parsed.production_rpc_source_md5;
    evidence.production_serializer_source_md5 = parsed.production_serializer_source_md5;
    evidence.case_count = parsed.case_count;
    evidence.cases = parsed.cases;
  }
  const rpcEvidenceLine = stdout.split(/\r?\n/u).findLast((line) => line.startsWith('POS_SNAPSHOT_RPC_EVIDENCE='));
  if (rpcEvidenceLine) {
    evidence.rpc_response_evidence = JSON.parse(rpcEvidenceLine.slice('POS_SNAPSHOT_RPC_EVIDENCE='.length));
  }
  evidence.exit_code = result.status;
  evidence.signal = result.signal ?? null;
  evidence.error = result.error?.message ?? null;
  evidence.contract_preflight_marker = stdout.includes('POS_SNAPSHOT_CONTRACT_PREFLIGHT=PASS') ? 'PASS' : 'NOT CONFIRMED';
  evidence.migration_apply_marker = stdout.includes('POS_SNAPSHOT_MIGRATION_APPLY=PASS') ? 'PASS' : 'NOT CONFIRMED';
  evidence.status = result.status === 0
    && evidence.contract_preflight_marker === 'PASS'
    && evidence.migration_apply_marker === 'PASS'
    && evidence.postgres_version?.split(' ')[0] === '17.6'
    && evidence.case_count === 9
    && evidence.cases.length === 9
    && Array.isArray(evidence.rpc_response_evidence)
    && evidence.rpc_response_evidence.length === 3
    ? 'PASS'
    : 'FAIL';

  if (evidence.status !== 'PASS') {
    evidence.output_tail = (stdout + '\nSTDERR:\n' + stderr).slice(-20000);
  }
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
}

writeEvidence(evidence);
if (evidence.status !== 'PASS') process.exitCode = 1;
