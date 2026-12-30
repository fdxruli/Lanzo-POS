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
  parseCatalogProbeOutput, parseDryRunOutput, verifyFreshRemoteInventory,
  writeProof, verifyProof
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

function prepareProofHistory(historyFiles, listedVersions = historyFiles.map(file => file.filename.slice(0, 14))) {
  const paths = tempDirs();
  for (const name of fs.readdirSync(paths.fetchedDirectory)) fs.rmSync(path.join(paths.fetchedDirectory, name));
  for (const item of historyFiles) fs.writeFileSync(path.join(paths.fetchedDirectory, item.filename), item.bytes);
  prepare({ ...paths, migrationListOutput: migrationList(listedVersions), catalogProbeOutput: catalogText(),
    expectedVersions: SPEC.expectedVersions, candidateBytes });
  const dryRunPath = path.join(paths.root, 'dry-run.private.txt');
  const proofPath = path.join(paths.root, 'proof.json');
  fs.writeFileSync(dryRunPath, dryRunOutput);
  const proof = writeProof({ snapshotPath: paths.snapshotPath, dryRunPath, outputPath: proofPath,
    expectedGitSha: 'a'.repeat(40), runId: '729001', candidateBytes });
  return { ...paths, proofPath, proof };
}

function controlledApplyHarness(historyFiles) {
  const paths = prepareProofHistory(historyFiles);
  verifyProof({ proofPath: paths.proofPath, snapshotPath: paths.snapshotPath,
    expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes });
  const releaseDirectory = path.dirname(path.dirname(paths.fetchedDirectory));
  const workspace = path.resolve(new URL('../../', import.meta.url).pathname);
  const remoteSource = path.join(paths.root, 'controlled-remote');
  const fakeBin = path.join(paths.root, 'fake-bin');
  const callsPath = path.join(paths.root, 'transport-calls.private.txt');
  const listPath = path.join(paths.root, 'remote-list.private.txt');
  const githubEnvPath = path.join(paths.root, 'github-env.private.txt');
  fs.mkdirSync(path.join(releaseDirectory, 'supabase', '.temp'), { recursive: true });
  fs.writeFileSync(path.join(releaseDirectory, 'supabase', '.temp', 'project-ref'), `${SPEC.projectRef}\n`);
  fs.mkdirSync(remoteSource);
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'supabase'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\t%s\\t%s\\n' "$1" "${'${2:-}'}" "$PWD" >> "$MOCK_CALLS"
if [[ "$1" = link && "$2" = --project-ref && "$3" = odlrhijtfyavryeqivaa && "$4" = --password ]]; then
  mkdir -p supabase/.temp
  printf '%s\\n' "${'${MOCK_LINKED_PROJECT_REF:-$SUPABASE_PROJECT_REF}'}" > supabase/.temp/project-ref
elif [[ "$1" = migration && "$2" = fetch && "$3" = --linked ]]; then
  if [[ "${'${MOCK_FETCH_FAIL:-0}'}" = 1 ]]; then exit 27; fi
  for item in "$MOCK_REMOTE_DIR"/*; do [[ -f "$item" ]] && cp "$item" supabase/migrations/; done
elif [[ "$1" = migration && "$2" = list && "$3" = --linked ]]; then
  if [[ "${'${MOCK_LIST_FAIL:-0}'}" = 1 ]]; then exit 28; fi
  cat "$MOCK_LIST_FILE"
elif [[ "$1" = db && "$2" = push && "${'${3:-}'}" = --linked && "${'${4:-}'}" = --yes ]]; then
  :
else
  exit 29
fi
`, { mode: 0o700 });
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/usr/bin/env bash
set -euo pipefail
printf 'git\\tls-remote\\t%s\\n' "$PWD" >> "$MOCK_CALLS"
if [[ "$*" = 'ls-remote origin refs/heads/main' ]]; then
  printf '%s\\trefs/heads/main\\n' "$MOCK_MAIN_SHA"
else
  exit 30
fi
`, { mode: 0o700 });
  const expectedGitSha = 'a'.repeat(40);

  return {
    ...paths,
    releaseDirectory,
    expectedGitSha,
    run({ remoteFiles = historyFiles, ledgerVersions = remoteFiles.map(file => file.filename.slice(0, 14)),
      fetchFail = false, listFail = false, malformedList = false, mainSha = expectedGitSha,
      snapshotTamper = false, overlayTamper = null, unexpectedFile = false,
      linkedProjectRef = SPEC.projectRef } = {}) {
      for (const name of fs.readdirSync(remoteSource)) fs.rmSync(path.join(remoteSource, name));
      for (const item of remoteFiles) fs.writeFileSync(path.join(remoteSource, item.filename), item.bytes);
      if (unexpectedFile) fs.writeFileSync(path.join(remoteSource, 'README.txt'), 'unexpected local evidence');
      fs.writeFileSync(listPath, malformedList ? 'unparseable migration evidence\n' : migrationList(ledgerVersions));
      fs.writeFileSync(callsPath, '');
      if (snapshotTamper) {
        const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
        fs.chmodSync(paths.snapshotPath, 0o600);
        snapshot.files[0].sha256 = 'e'.repeat(64);
        fs.writeFileSync(paths.snapshotPath, JSON.stringify(snapshot));
      }
      if (overlayTamper === 'history') fs.writeFileSync(path.join(paths.fetchedDirectory, historyFiles[0].filename), Buffer.from('select 7;\n'));
      if (overlayTamper === 'candidate') fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), Buffer.from('altered candidate'));
      const result = spawnSync(process.execPath, [
        new URL('./loy-qa-farmacia-pro-729-overlay.mjs', import.meta.url).pathname,
        'apply-guarded', releaseDirectory, paths.snapshotPath, SPEC.expectedVersions, expectedGitSha
      ], {
        cwd: workspace,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          RUNNER_TEMP: paths.root,
          GITHUB_WORKSPACE: workspace,
          GITHUB_ENV: githubEnvPath,
          SUPABASE_PROJECT_REF: SPEC.projectRef,
          SUPABASE_DB_PASSWORD: 'synthetic-lab-password',
          MOCK_CALLS: callsPath,
          MOCK_REMOTE_DIR: remoteSource,
          MOCK_LIST_FILE: listPath,
          MOCK_FETCH_FAIL: fetchFail ? '1' : '0',
          MOCK_LIST_FAIL: listFail ? '1' : '0',
          MOCK_MAIN_SHA: mainSha,
          MOCK_LINKED_PROJECT_REF: linkedProjectRef
        }
      });
      const calls = fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean) : [];
      const remoteRoot = fs.readFileSync(githubEnvPath, 'utf8').trim().split('FINAL_REMOTE_ROOT=').at(-1);
      return { result, calls, remoteRoot };
    },
    cleanup() { fs.rmSync(paths.root, { recursive: true, force: true }); }
  };
}

test('pins one release package, exact version, filename, and candidate bytes', () => {
  assert.deepEqual(SPEC, {
    candidateFile: '20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql',
    candidateVersion: '20261223014707',
    candidateSha256: '739caad6a6f325f42e5c861f5b383c0d60a3b7fb3e69730ca93ffcd44a059be5',
    expectedVersions: '20261223014707',
    previewOnlyVersion: '20261008180000',
    package: 'loy_qa_farmacia_pro_729',
    projectRef: 'odlrhijtfyavryeqivaa'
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
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    assert.deepEqual(snapshot.baseline.historicalFiles, [{ filename: baseFile, version: '20261201010000', sha256: hash(baseSql) }]);
    assert.deepEqual(snapshot.baseline.remoteVersions, ['20261201010000']);
    assert.equal(snapshot.baseline.historicalFiles.some(row => row.version === SPEC.candidateVersion), false,
      'candidate SQL must stay out of the historical approval fingerprint');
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
    const saved = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    assert.equal(saved.projectRef, SPEC.projectRef);
    fs.writeFileSync(proofPath, JSON.stringify({ ...saved, projectRef: 'different-project' }));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }), /proof mismatch: projectRef/);
    fs.writeFileSync(proofPath, JSON.stringify(saved));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729002', candidateBytes }), /proof mismatch/);
    fs.writeFileSync(proofPath, JSON.stringify({ ...saved, baselineFingerprint: 'b'.repeat(64) }));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }), /proof mismatch/);
  } finally { fs.rmSync(proofPaths.root, { recursive: true, force: true }); }
});

test('DRY_RUN approval binds historical SQL names and bytes, canonicalizes order, and rejects changed APPLY history', () => {
  const versionA = '20261201010000';
  const versionB = '20261202010000';
  const fileA = { filename: `${versionA}_history_a.sql`, bytes: Buffer.from('select 1;\n') };
  const fileB = { filename: `${versionB}_history_b.sql`, bytes: Buffer.from('select 2;\n') };
  const baseline = prepareProofHistory([fileA, fileB]);
  const reordered = prepareProofHistory([fileB, fileA], [versionB, versionA]);
  const changedSql = prepareProofHistory([{ ...fileA, bytes: Buffer.from('select 9;\n') }, fileB]);
  const changedName = prepareProofHistory([{ ...fileA, filename: `${versionA}_renamed_history.sql` }, fileB]);
  const extraVersion = prepareProofHistory([fileA, fileB,
    { filename: '20261203010000_history_c.sql', bytes: Buffer.from('select 3;\n') }]);
  const missingVersion = prepareProofHistory([fileA]);
  try {
    assert.equal(reordered.proof.baselineFingerprint, baseline.proof.baselineFingerprint,
      'presentation order must not change a canonical historical inventory fingerprint');
    for (const current of [baseline, reordered]) {
      assert.equal(verifyProof({ proofPath: baseline.proofPath, snapshotPath: current.snapshotPath,
        expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }).proofVerified, true);
    }
    for (const current of [changedSql, changedName, extraVersion, missingVersion]) {
      assert.throws(() => verifyProof({ proofPath: baseline.proofPath, snapshotPath: current.snapshotPath,
        expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }), /proof mismatch/);
    }
  } finally {
    for (const current of [baseline, reordered, changedSql, changedName, extraVersion, missingVersion]) {
      fs.rmSync(current.root, { recursive: true, force: true });
    }
  }
});

test('DRY_RUN proof rejects a snapshot manipulated after approval', () => {
  const paths = prepareProofHistory([{ filename: baseFile, bytes: baseSql }]);
  try {
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    fs.chmodSync(paths.snapshotPath, 0o600);
    snapshot.files[0].sha256 = 'f'.repeat(64);
    fs.writeFileSync(paths.snapshotPath, JSON.stringify(snapshot));
    assert.throws(() => verifyProof({ proofPath: paths.proofPath, snapshotPath: paths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '729001', candidateBytes }), /snapshot|proof mismatch/u);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('fresh remote verifier accepts only the authorized private historical inventory', () => {
  const history = [
    { filename: '20261201010000_history_a.sql', bytes: Buffer.from('select 1;\n') },
    { filename: '20261202010000_history_b.sql', bytes: Buffer.from('select 2;\n') }
  ];
  const paths = prepareProofHistory(history);
  const remoteFetchedDirectory = path.join(paths.root, 'final-independent-fetch', 'supabase', 'migrations');
  fs.mkdirSync(remoteFetchedDirectory, { recursive: true });
  try {
    for (const item of history) fs.writeFileSync(path.join(remoteFetchedDirectory, item.filename), item.bytes);
    const verified = verifyFreshRemoteInventory({ overlayDirectory: paths.fetchedDirectory, snapshotPath: paths.snapshotPath,
      remoteFetchedDirectory, migrationListOutput: migrationList(history.map(item => item.filename.slice(0, 14))),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(verified.remoteInventoryVerified, true);
    assert.equal(verified.remoteCount, 2);
    fs.writeFileSync(path.join(remoteFetchedDirectory, history[0].filename), Buffer.from('select 9;\n'));
    assert.throws(() => verifyFreshRemoteInventory({ overlayDirectory: paths.fetchedDirectory, snapshotPath: paths.snapshotPath,
      remoteFetchedDirectory, migrationListOutput: migrationList(history.map(item => item.filename.slice(0, 14))),
      expectedVersions: SPEC.expectedVersions, candidateBytes }), /differs from the authorized DRY_RUN inventory/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('apply-guarded consumes a fresh controlled remote fetch and never calls db push on mismatch or missing evidence', () => {
  const fileA = { filename: '20261201010000_history_a.sql', bytes: Buffer.from('select 1;\n') };
  const fileB = { filename: '20261202010000_history_b.sql', bytes: Buffer.from('select 2;\n') };
  const fileC = { filename: '20261203010000_history_c.sql', bytes: Buffer.from('select 3;\n') };
  const harness = controlledApplyHarness([fileA, fileB]);
  try {
    const accepted = harness.run();
    assert.equal(accepted.result.status, 0, accepted.result.stderr);
    const acceptedCalls = accepted.calls.map(line => line.split('\t'));
    const fetchIndex = acceptedCalls.findIndex(call => call[0] === 'migration' && call[1] === 'fetch');
    const pushIndex = acceptedCalls.findIndex(call => call[0] === 'db' && call[1] === 'push');
    assert.ok(fetchIndex >= 0 && pushIndex > fetchIndex, 'fresh fetch and comparison must precede the only write');
    assert.notEqual(acceptedCalls[fetchIndex][2], harness.releaseDirectory, 'remote fetch uses a separate private directory');
    assert.ok(acceptedCalls[fetchIndex][2].startsWith(`${harness.root}${path.sep}loy-qa-farmacia-pro-729-preapply.`));
    assert.equal(acceptedCalls.filter(call => call[0] === 'git' && call[1] === 'ls-remote').length, 1);
    assert.equal(acceptedCalls.filter(call => call[0] === 'db' && call[1] === 'push').length, 1);
    assert.equal(fs.existsSync(accepted.remoteRoot), false, 'successful final history directory is removed');

    const failures = [
      { label: 'historical SQL changed at same version', remoteFiles: [{ ...fileA, bytes: Buffer.from('select 8;\n') }, fileB] },
      { label: 'historical filename changed at same version', remoteFiles: [{ ...fileA, filename: '20261201010000_renamed_history.sql' }, fileB] },
      { label: 'additional version', remoteFiles: [fileA, fileB, fileC] },
      { label: 'missing version', remoteFiles: [fileA] },
      { label: 'duplicate version', remoteFiles: [fileA, { filename: '20261201010000_duplicate.sql', bytes: fileA.bytes }, fileB],
        ledgerVersions: ['20261201010000', '20261201010000', '20261202010000'] },
      { label: 'unexpected fetched file', unexpectedFile: true },
      { label: 'fetch failure', fetchFail: true },
      { label: 'migration list read failure', listFail: true },
      { label: 'incomplete ledger evidence', malformedList: true },
      { label: 'wrong linked project', linkedProjectRef: 'different-project' },
      { label: 'main SHA changed', mainSha: 'b'.repeat(40) },
      { label: 'snapshot changed after proof validation', snapshotTamper: true }
    ];
    for (const failure of failures) {
      const rejected = harness.run(failure);
      assert.notEqual(rejected.result.status, 0, `${failure.label} must stop APPLY`);
      assert.equal(rejected.calls.filter(line => line.startsWith('db\tpush\t')).length, 0,
        `${failure.label} must make zero db push calls`);
      assert.equal(fs.existsSync(rejected.remoteRoot), false, `${failure.label} cleans the final fetch directory`);
      assert.equal(rejected.result.stderr.includes(fileA.filename), false, 'private historical names stay out of logs');
      assert.equal(rejected.result.stderr.includes('select 1'), false, 'historical SQL stays out of logs');
    }
    for (const overlayTamper of ['history', 'candidate']) {
      const tamperedHarness = controlledApplyHarness([fileA, fileB]);
      try {
        const rejected = tamperedHarness.run({ overlayTamper });
        assert.notEqual(rejected.result.status, 0, `tampered overlay ${overlayTamper} must stop APPLY`);
        assert.equal(rejected.calls.filter(line => line.startsWith('db\tpush\t')).length, 0,
          `tampered overlay ${overlayTamper} must make zero db push calls`);
      } finally { tamperedHarness.cleanup(); }
    }
  } finally { harness.cleanup(); }
});

test('catalog probe counts accept only canonical safe nonnegative decimal integers', () => {
  const countColumns = ['provision_row_count', 'matching_period_count', 'matching_event_count'];
  const maxSafe = parseCatalogProbeOutput(catalogText({ ...pendingCatalog,
    provision_row_count: '9007199254740991' }));
  assert.equal(maxSafe.provision_row_count, Number.MAX_SAFE_INTEGER);
  assert.equal(parseCatalogProbeOutput(catalogText()).matching_event_count, 0);
  for (const column of countColumns) {
    for (const value of ['', '   ', 'NULL', 'undefined', '0x0', '1e0', '-1', '1.5', 'NaN', 'Infinity',
      '9007199254740992', '01']) {
      const result = parseCatalogProbeOutput(catalogText({ ...pendingCatalog, [column]: value }));
      assert.equal(result.uncertain && typeof result.uncertain, 'string', `${column} accepted ${JSON.stringify(value)}`);
    }
  }
  const headerMissingColumn = `${columns.slice(0, -1).join(',')}\n${columns.map(key => pendingCatalog[key]).join(',')}\n`;
  const rowMissingCell = `${columns.join(',')}\n${columns.slice(0, -1).map(key => pendingCatalog[key]).join(',')}\n`;
  for (const malformed of [headerMissingColumn, rowMissingCell]) {
    assert.match(parseCatalogProbeOutput(malformed).uncertain, /catalog probe/);
  }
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
  const guardIndex = workflow.lastIndexOf('apply-guarded');
  const guardedApply = workflow.slice(guardIndex - 180, guardIndex + 320);
  assert.ok(guardIndex >= 0);
  assert.match(guardedApply, /if \[ "\$\{RELEASE_PACKAGE\}" = loy_qa_farmacia_pro_729 \]; then/u);
  assert.match(guardedApply, /apply-guarded/u);
  assert.match(guardedApply, /else\s+supabase db push --linked --yes/u);
  assert.match(workflow, /FINAL_REMOTE_ROOT.*loy-qa-farmacia-pro-729-preapply/u);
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
