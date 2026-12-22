import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SPEC,
  assertCandidatePin,
  parseDryRunOutput,
  prepare,
  verifyApplied,
  verifyPending,
  verifyProof,
  writeProof
} from './ecom-cloud-preparation-726-overlay.mjs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';

const candidateBytes = fs.readFileSync(new URL('../../supabase/migrations/20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const emptyEnrollmentDigest = createHash('md5').update('').digest('hex');
const columns = [
  'v1_get_exists', 'v1_prepare_exists', 'v1_get_source_hash', 'v1_prepare_source_hash',
  'v2_get_exists', 'v2_prepare_exists', 'v2_get_signature', 'v2_prepare_signature',
  'v2_get_security_definer', 'v2_prepare_security_definer',
  'v2_get_search_path_empty', 'v2_prepare_search_path_empty',
  'v2_get_acl_exact', 'v2_prepare_acl_exact', 'dependencies_present',
  'enrollment_table_exists', 'enrollment_rls_enabled', 'enrollment_acl_closed',
  'enrollment_row_count', 'enrollment_digest'
];
const beforeCatalog = {
  v1_get_exists: true, v1_prepare_exists: true, v1_get_source_hash: '1'.repeat(32), v1_prepare_source_hash: '2'.repeat(32),
  v2_get_exists: false, v2_prepare_exists: false, v2_get_signature: '', v2_prepare_signature: '',
  v2_get_security_definer: false, v2_prepare_security_definer: false,
  v2_get_search_path_empty: false, v2_prepare_search_path_empty: false,
  v2_get_acl_exact: false, v2_prepare_acl_exact: false, dependencies_present: true,
  enrollment_table_exists: true, enrollment_rls_enabled: true, enrollment_acl_closed: true,
  enrollment_row_count: 0, enrollment_digest: emptyEnrollmentDigest
};
const afterCatalog = {
  ...beforeCatalog, v2_get_exists: true, v2_prepare_exists: true,
  v2_get_signature: 'p_license_keytext|p_device_fingerprinttext|p_security_tokentext|p_staff_session_tokentext|p_order_iduuid',
  v2_prepare_signature: 'p_license_keytext|p_device_fingerprinttext|p_security_tokentext|p_staff_session_tokentext|p_order_iduuid|p_modetext|p_expected_generationuuid',
  v2_get_security_definer: true, v2_prepare_security_definer: true,
  v2_get_search_path_empty: true, v2_prepare_search_path_empty: true,
  v2_get_acl_exact: true, v2_prepare_acl_exact: true
};
const catalogText = (values = beforeCatalog) => `${columns.join(',')}\n${columns.map(key => values[key] ?? '').join(',')}\n`;
const migrationList = versions => [
  'Local | Remote | Time', '------|--------|-----',
  ...versions.map(version => `${version} | ${version} | 2026-01-01 00:00:00`)
].join('\n');
const baseFile = '20261220140205_reconciled_existing_history.sql';
const baseSql = Buffer.from('select 1;\n');

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-cloud-preparation-726-'));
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

test('pins the exact migration filename, version, and supplied SHA-256', () => {
  assert.equal(SPEC.package, 'ecom_cloud_preparation_726');
  assert.equal(SPEC.candidateFile, '20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql');
  assert.equal(SPEC.candidateVersion, '20261222035017');
  assert.equal(SPEC.expectedVersions, '20261222035017');
  assert.equal(SPEC.candidateSha256, '581484ed8d82a2b68d0087d855d69eb816c8b725515c41145998c433fea7c69a');
  assert.equal(hash(candidateBytes), SPEC.candidateSha256);
  assertCandidatePin(candidateBytes);
  assert.throws(() => assertCandidatePin(Buffer.from('changed')), /SHA-256 mismatch/);
});

test('adds only the pinned migration to a private fetched overlay and preserves the remote historical SQL', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261220140205'];
    const result = prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'pending');
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [baseFile, SPEC.candidateFile].sort());
    assert.deepEqual(parseSqlStatements(fs.readFileSync(path.join(paths.fetchedDirectory, baseFile), 'utf8')), ['select 1']);
    assert.equal(hash(fs.readFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile))), SPEC.candidateSha256);
    assert.equal(verifyPending({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'pending');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('verifies one already-applied row, the ordered SQL, both v2 RPCs, and unchanged v1/enrollment state', () => {
  const paths = tempDirs();
  try {
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20261220140205', SPEC.candidateVersion]), catalogProbeOutput: catalogText(afterCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'already_applied_verified');
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [baseFile, SPEC.candidateFile].sort());
    assert.equal(verifyApplied({ ...paths, migrationListOutput: migrationList(['20261220140205', SPEC.candidateVersion]), catalogProbeOutput: catalogText(afterCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'uncertain', 'verification after APPLY requires the pre-apply pending snapshot');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('accepts only inter-statement whitespace serialization and rejects changed or reordered SQL statements', () => {
  const paths = tempDirs();
  const source = parseSqlStatements(candidateBytes.toString('utf8'));
  try {
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), Buffer.from(`${source.join(';\n\n')};\n`));
    const changedCatalog = catalogText(afterCatalog);
    const pending = prepare({ ...paths, migrationListOutput: migrationList(['20261220140205', SPEC.candidateVersion]), catalogProbeOutput: changedCatalog, expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(pending.state, 'already_applied_verified');
    const sql = fs.readFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), 'utf8');
    assert.notEqual(Buffer.byteLength(sql), candidateBytes.length);
    assert.equal(parseSqlStatements(sql).length, source.length);
    const lines = source.slice();
    [lines[1], lines[2]] = [lines[2], lines[1]];
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), Buffer.from(`${lines.join(';\n')};\n`));
    assert.equal(prepare({ ...paths, migrationListOutput: migrationList(['20261220140205', SPEC.candidateVersion]), catalogProbeOutput: changedCatalog, expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'uncertain');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('fails closed for Preview-only history, mismatched inventories, partial catalog, missing dependencies, and enrollment grants', () => {
  const preview = tempDirs();
  try {
    assert.equal(prepare({ ...preview, migrationListOutput: migrationList(['20261220140205', SPEC.previewOnlyVersion]), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'uncertain');
  } finally { fs.rmSync(preview.root, { recursive: true, force: true }); }
  const mismatch = tempDirs();
  try {
    assert.equal(prepare({ ...mismatch, migrationListOutput: migrationList(['20261220140205', '20261221120000']), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'uncertain');
    assert.deepEqual(fs.readdirSync(mismatch.fetchedDirectory), [baseFile]);
  } finally { fs.rmSync(mismatch.root, { recursive: true, force: true }); }
  for (const mutation of [
    { dependencies_present: false }, { enrollment_acl_closed: false }, { enrollment_rls_enabled: false },
    { v1_prepare_exists: false, v1_prepare_source_hash: '' }, { v2_get_exists: true }
  ]) {
    const paths = tempDirs();
    try {
      const values = { ...beforeCatalog, ...mutation };
      const result = prepare({ ...paths, migrationListOutput: migrationList(['20261220140205']), catalogProbeOutput: catalogText(values), expectedVersions: SPEC.expectedVersions, candidateBytes });
      assert.equal(result.state, 'uncertain');
      assert.deepEqual(fs.readdirSync(paths.fetchedDirectory), [baseFile]);
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }
});

test('requires only the exact expected version and refuses changed history or catalog before APPLY', () => {
  const paths = tempDirs();
  const remote = ['20261220140205'];
  try {
    assert.throws(() => prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: '20261222035018', candidateBytes }), /expected_versions/);
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList([...remote, '20261221120000']), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }), /history changed/);
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText({ ...beforeCatalog, enrollment_row_count: 1, enrollment_digest: 'a'.repeat(32) }), expectedVersions: SPEC.expectedVersions, candidateBytes }), /catalog or enrollment state changed/);
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText({ ...beforeCatalog, v1_get_source_hash: 'b'.repeat(32) }), expectedVersions: SPEC.expectedVersions, candidateBytes }), /catalog or enrollment state changed/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('accepts a dry-run only for the one pinned filename and writes a minimal proof for a separate APPLY', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261220140205'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.deepEqual(parseDryRunOutput(dryRunOutput), { dryRunConfirmed: true, migrations: [SPEC.candidateFile], versions: [SPEC.candidateVersion] });
    assert.throws(() => parseDryRunOutput(dryRunOutput.replace(` • ${SPEC.candidateFile}`, ` • ${SPEC.candidateFile}\n • 20261221120000_unexpected.sql`)), /migration set differs/);
    const dryRunPath = path.join(paths.root, 'dry-run.private.txt');
    const proofPath = path.join(paths.root, 'proof.json');
    fs.writeFileSync(dryRunPath, dryRunOutput);
    const proof = writeProof({ snapshotPath: paths.snapshotPath, dryRunPath, outputPath: proofPath, expectedGitSha: 'a'.repeat(40), runId: '725123', candidateBytes });
    assert.equal(proof.proofWritten, true);
    const safeProof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    assert.equal(safeProof.mode, 'DRY_RUN');
    assert.equal(safeProof.expectedVersions, SPEC.expectedVersions);
    assert.equal(Object.hasOwn(safeProof, 'remoteVersions'), false);
    assert.equal(verifyProof({ proofPath, snapshotPath: paths.snapshotPath, expectedGitSha: 'a'.repeat(40), expectedRunId: '725123', candidateBytes }).proofVerified, true);
    assert.throws(() => verifyProof({ proofPath, snapshotPath: paths.snapshotPath, expectedGitSha: 'b'.repeat(40), expectedRunId: '725123', candidateBytes }), /proof mismatch/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('post-apply verification requires exactly the pinned new ledger row and preserves the pre-apply enrollment and v1 fingerprints', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261220140205'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    const exact = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]), catalogProbeOutput: catalogText(afterCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(exact.state, 'already_applied_verified');
    assert.equal(exact.v1AndEnrollmentUnchanged, true);
    assert.equal(verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion, '20261223000000']), catalogProbeOutput: catalogText(afterCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'uncertain');
    const changedEnrollment = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]), catalogProbeOutput: catalogText({ ...afterCatalog, enrollment_row_count: 1, enrollment_digest: 'c'.repeat(32) }), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(changedEnrollment.state, 'uncertain');
    assert.match(changedEnrollment.reason, /enrollment state differs from the pre-apply snapshot/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});
