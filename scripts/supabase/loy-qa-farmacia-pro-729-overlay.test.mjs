import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import {
  SPEC, assertCandidatePin, prepare, verifyPending, verifyApplied,
  parseDryRunOutput, writeProof, verifyProof
} from './loy-qa-farmacia-pro-729-overlay.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const columns = [
  'provision_table_exists', 'provision_table_owner_postgres', 'provision_table_rls_enabled',
  'provision_table_acl_closed', 'provision_function_exists', 'provision_function_owner_postgres',
  'provision_function_security_invoker', 'provision_function_search_path_empty',
  'provision_function_acl_postgres_only', 'dependencies_present', 'provision_row_count',
  'matching_period_count', 'matching_event_count'
];
const pendingCatalog = Object.fromEntries(columns.map(column => [column,
  ['provision_row_count', 'matching_period_count', 'matching_event_count'].includes(column) ? 0 :
    column === 'dependencies_present' ? true : false
]));
const appliedCatalog = {
  ...pendingCatalog,
  provision_table_exists: true,
  provision_table_owner_postgres: true,
  provision_table_rls_enabled: true,
  provision_table_acl_closed: true,
  provision_function_exists: true,
  provision_function_owner_postgres: true,
  provision_function_security_invoker: true,
  provision_function_search_path_empty: true,
  provision_function_acl_postgres_only: true
};
const catalogText = (values = pendingCatalog) => `${columns.join(',')}\n${columns.map(key => values[key]).join(',')}\n`;
const migrationList = versions => [
  'Local | Remote | Time', '------|--------|-----',
  ...versions.map(version => `${version} | ${version} | 2026-01-01 00:00:00`)
].join('\n');
const candidateBytes = fs.readFileSync(new URL('../../supabase/migrations/20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql', import.meta.url));
const baseFile = '20261201010000_production_historical_name_not_in_repository.sql';
const baseSql = Buffer.from('select 1;\n');

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loy-qa-farmacia-pro-729-'));
  process.env.RUNNER_TEMP = root;
  const fetchedDirectory = path.join(root, 'release', 'supabase', 'migrations');
  fs.mkdirSync(fetchedDirectory, { recursive: true });
  fs.writeFileSync(path.join(fetchedDirectory, baseFile), baseSql);
  return { root, fetchedDirectory, snapshotPath: path.join(root, 'snapshot.private.json') };
}

const dryRunOutput = [
  'DRY RUN: migrations will *not* be pushed to the database.',
  'Would push these migrations:',
  ` • ${SPEC.candidateFile}`,
  'Finished supabase db push.'
].join('\n');
const fetchedSerialization = bytes => Buffer.from(`${parseSqlStatements(bytes.toString('utf8')).join(';\n')};\n`);

test('pins one release package, exact version, filename, and candidate bytes', () => {
  assert.deepEqual(SPEC, {
    candidateFile: '20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql',
    candidateVersion: '20261223014707',
    candidateSha256: '739caad6a6f325f42e5c861f5b383c0d60a3b7fb3e69730ca93ffcd44a059be5',
    expectedVersions: '20261223014707',
    previewOnlyVersion: '20261008180000',
    package: 'loy_qa_farmacia_pro_729'
  });
  assert.equal(hash(candidateBytes), SPEC.candidateSha256);
  assertCandidatePin(candidateBytes);
  assert.throws(() => assertCandidatePin(Buffer.from('changed')), /SHA-256 mismatch/);
});

test('prepares exactly one candidate over fetched Production names without changing historical files', () => {
  const paths = tempDirs();
  try {
    const before = fs.readFileSync(path.join(paths.fetchedDirectory, baseFile));
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'pending');
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [baseFile, SPEC.candidateFile].sort());
    assert.deepEqual(fs.readFileSync(path.join(paths.fetchedDirectory, baseFile)), before);
    assert.equal(hash(fs.readFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile))), SPEC.candidateSha256);
    assert.equal(verifyPending({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'pending');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('recognizes already-applied only when exact ledger SQL and private objects are verified; never rewrites it', () => {
  const paths = tempDirs();
  try {
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    const filesBefore = fs.readdirSync(paths.fetchedDirectory).sort();
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20261201010000', SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'already_applied_verified', JSON.stringify(result));
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), filesBefore);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('post-APPLY verification accepts only the exact new ledger row and unchanged inert baseline', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261201010000'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    const result = verifyApplied({ ...paths,
      migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'already_applied_verified');
    assert.equal(result.dependenciesAndInertnessUnchanged, true);
    fs.writeFileSync(path.join(paths.fetchedDirectory, baseFile), Buffer.from('select 2;\n'));
    assert.equal(verifyApplied({ ...paths,
      migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state,
    'uncertain', 'post-apply verification rejects changed historical bytes');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('stops without adding SQL for wrong package, preview history, extra version, unexpected objects, or provision effects', () => {
  const cases = [
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, provision_function_exists: true } },
    { versions: ['20261201010000', SPEC.previewOnlyVersion], catalog: pendingCatalog },
    { versions: ['20261201010000', '20261223014708'], catalog: pendingCatalog },
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, dependencies_present: false } },
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, matching_event_count: 1 } }
  ];
  for (const item of cases) {
    const paths = tempDirs();
    try {
      const result = prepare({ ...paths, migrationListOutput: migrationList(item.versions),
        catalogProbeOutput: catalogText(item.catalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
      assert.equal(result.state, 'uncertain');
      assert.deepEqual(fs.readdirSync(paths.fetchedDirectory), [baseFile], 'uncertain must not add candidate SQL');
      assert.equal(fs.existsSync(paths.snapshotPath), false);
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }
  const paths = tempDirs();
  try {
    assert.throws(() => prepare({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: '20261223014708', candidateBytes }), /expected_versions/);
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory), [baseFile]);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('rejects changed ledger, catalog baseline, wrong package, extra version, and stale DRY_RUN proof before APPLY', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261201010000'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList([...remote, '20261223014708']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }), /history changed/);
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList(remote),
      catalogProbeOutput: catalogText({ ...pendingCatalog, dependencies_present: false }),
      expectedVersions: SPEC.expectedVersions, candidateBytes }), /catalog or provisioning state changed/);
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    fs.chmodSync(paths.snapshotPath, 0o600);
    fs.writeFileSync(paths.snapshotPath, JSON.stringify({ ...snapshot, package: 'wrong_package' }));
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList(remote),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }), /changed after preparation/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }

  const proofPaths = tempDirs();
  try {
    prepare({ ...proofPaths, migrationListOutput: migrationList(['20261201010000']), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    const dryRunPath = path.join(proofPaths.root, 'dry-run.private.txt');
    const proofPath = path.join(proofPaths.root, 'proof.json');
    fs.writeFileSync(dryRunPath, dryRunOutput);
    const proof = writeProof({ snapshotPath: proofPaths.snapshotPath, dryRunPath, outputPath: proofPath,
      expectedGitSha: 'a'.repeat(40), runId: '729001', candidateBytes });
    assert.equal(proof.proofWritten, true);
    assert.equal(verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }).proofVerified, true);
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729002', candidateBytes }), /proof mismatch/);
    const saved = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    fs.writeFileSync(proofPath, JSON.stringify({ ...saved, baselineFingerprint: 'b'.repeat(64) }));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }), /proof mismatch/);
  } finally { fs.rmSync(proofPaths.root, { recursive: true, force: true }); }
});

test('DRY_RUN parser rejects additional migrations and workflow pins Supabase target/version/package', () => {
  assert.deepEqual(parseDryRunOutput(dryRunOutput), { dryRunConfirmed: true,
    migrations: [SPEC.candidateFile], versions: [SPEC.candidateVersion] });
  assert.throws(() => parseDryRunOutput(dryRunOutput.replace(
    ` • ${SPEC.candidateFile}`, ` • ${SPEC.candidateFile}\n • 20261223014708_unexpected.sql`
  )), /migration set differs/);
  const workflow = fs.readFileSync(new URL('../../.github/workflows/supabase-production-migrations.yml', import.meta.url), 'utf8');
  assert.match(workflow, /SUPABASE_PROJECT_REF: odlrhijtfyavryeqivaa/u);
  assert.match(workflow, /loy_qa_farmacia_pro_729/u);
  assert.match(workflow, /EXPECTED_VERSIONS\}" = 20261223014707/u);
  assert.match(workflow, /LOY_QA_FARMACIA_PRO_729_PROOF/u);
  assert.equal(spawnSync('node', ['--check', new URL('./loy-qa-farmacia-pro-729-overlay.mjs', import.meta.url).pathname]).status, 0);
});

test('post-apply needs only the exact extra version and unchanged empty-provision baseline', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261201010000'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    assert.equal(verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state,
    'already_applied_verified');
    const extra = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion, '20261223014708']),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(extra.state, 'uncertain');
    const effect = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText({ ...appliedCatalog, matching_event_count: 2 }),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(effect.state, 'uncertain');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});
