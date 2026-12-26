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
} from './stats-business-only-02-overlay.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const columns = ['wrapper_definition_md5', 'dependencies_md5', 'internal_definition_md5', 'previous_md5', 'security_verified'];
const pendingCatalog = {
  wrapper_definition_md5: '00000000000000000000000000000000',
  dependencies_md5: 'ac305dd90db09aa4156a72fa12cfde83',
  internal_definition_md5: '00000000000000000000000000000000',
  previous_md5: 'dfda960bf9e0be03ea7516906ee58e3b',
  security_verified: true
};
const appliedCatalog = { ...pendingCatalog, wrapper_definition_md5: 'cdd046373c806c5d6175f9b1262fcfb7',
  internal_definition_md5: 'f621e78c2ba74362855040ed5327b246' };
const catalogText = (values = pendingCatalog) => `${columns.join(',')}\n${columns.map(key => values[key]).join(',')}\n`;
const legacyVersion = '20261119010000';
const legacyFile = '20261119010000_far_001_pharmacy_financial_reports.sql';
const legacyEntry = { filename: legacyFile, bytes: Buffer.from(';\n') };
const withLegacy = files => files.some(file => file.filename.slice(0, 14) === legacyVersion)
  ? files : [legacyEntry, ...files];
const migrationList = (versions, includeLegacy = true) => [
  'Local | Remote | Time', '------|--------|-----',
  ...(includeLegacy && !versions.includes(legacyVersion) ? [legacyVersion, ...versions] : versions).map(version => `${version} | ${version} | 2026-01-01 00:00:00`)
].join('\n');
const candidateBytes = fs.readFileSync(new URL('../../supabase/migrations/20261226180000_stats_business_insights_02.sql', import.meta.url));
const baseFile = '20261201010000_production_historical_name_not_in_repository.sql';
const baseSql = Buffer.from('select 1;\n');

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-business-only-02-'));
  process.env.RUNNER_TEMP = root;
  const fetchedDirectory = path.join(root, 'release', 'supabase', 'migrations');
  fs.mkdirSync(fetchedDirectory, { recursive: true });
  fs.writeFileSync(path.join(fetchedDirectory, baseFile), baseSql);
  fs.writeFileSync(path.join(fetchedDirectory, legacyFile), legacyEntry.bytes);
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
  for (const item of withLegacy(historyFiles)) fs.writeFileSync(path.join(paths.fetchedDirectory, item.filename), item.bytes);
  prepare({ ...paths, migrationListOutput: migrationList(listedVersions), catalogProbeOutput: catalogText(),
    expectedVersions: SPEC.expectedVersions, candidateBytes });
  const dryRunPath = path.join(paths.root, 'dry-run.private.txt');
  const proofPath = path.join(paths.root, 'proof.json');
  fs.writeFileSync(dryRunPath, dryRunOutput);
  const proof = writeProof({ snapshotPath: paths.snapshotPath, dryRunPath, outputPath: proofPath,
    expectedGitSha: 'a'.repeat(40), runId: '731001', candidateBytes });
  return { ...paths, proofPath, proof };
}

function controlledApplyHarness(historyFiles) {
  const paths = prepareProofHistory(historyFiles);
  verifyProof({ proofPath: paths.proofPath, snapshotPath: paths.snapshotPath,
    expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes });
  const releaseDirectory = path.dirname(path.dirname(paths.fetchedDirectory));
  const workspace = path.resolve(new URL('../../', import.meta.url).pathname);
  const remoteSource = path.join(paths.root, 'controlled-remote');
  const fakeBin = path.join(paths.root, 'fake-bin');
  const callsPath = path.join(paths.root, 'transport-calls.private.txt');
  const catalogPath = path.join(paths.root, 'remote-catalog.private.csv');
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
elif [[ "$1" = db && "$2" = query && "$3" = --linked ]]; then
  cat "$MOCK_CATALOG_FILE"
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
      linkedProjectRef = SPEC.projectRef, freshCatalog = pendingCatalog, proofTamper = false, omitLegacy = false } = {}) {
      for (const name of fs.readdirSync(remoteSource)) fs.rmSync(path.join(remoteSource, name));
      for (const item of (omitLegacy ? remoteFiles : withLegacy(remoteFiles))) fs.writeFileSync(path.join(remoteSource, item.filename), item.bytes);
      if (unexpectedFile) fs.writeFileSync(path.join(remoteSource, 'README.txt'), 'unexpected local evidence');
      fs.writeFileSync(listPath, malformedList ? 'unparseable migration evidence\n' : migrationList(ledgerVersions, !omitLegacy));
      fs.writeFileSync(callsPath, '');
      fs.writeFileSync(catalogPath, catalogText(freshCatalog));
      if (proofTamper) {
        const proof = JSON.parse(fs.readFileSync(paths.proofPath, "utf8"));
        fs.writeFileSync(paths.proofPath, JSON.stringify({ ...proof, baselineFingerprint: "a".repeat(64) }));
      }
      if (snapshotTamper) {
        const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
        fs.chmodSync(paths.snapshotPath, 0o600);
        snapshot.files[0].sha256 = 'e'.repeat(64);
        fs.writeFileSync(paths.snapshotPath, JSON.stringify(snapshot));
      }
      if (overlayTamper === 'history') fs.writeFileSync(path.join(paths.fetchedDirectory, historyFiles[0].filename), Buffer.from('select 7;\n'));
      if (overlayTamper === 'candidate') fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), Buffer.from('altered candidate'));
      const result = spawnSync(process.execPath, [
        new URL('./stats-business-only-02-overlay.mjs', import.meta.url).pathname,
        'apply-guarded', releaseDirectory, paths.snapshotPath, SPEC.expectedVersions, expectedGitSha, paths.proofPath, '731001'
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
          MOCK_CATALOG_FILE: catalogPath,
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
    candidateFile: '20261226180000_stats_business_insights_02.sql',
    candidateVersion: '20261226180000',
    candidateSha256: '462155b0559ba5296cbb3f77dba3848a8ddc182e9c07fc8a4566fb79bb724ada',
    expectedVersions: '20261226180000',
    previewOnlyVersion: '20261008180000',
    package: 'stats_business_only_02',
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
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [legacyFile, baseFile, SPEC.candidateFile].sort());
    assert.deepEqual(fs.readFileSync(path.join(paths.fetchedDirectory, baseFile)), before);
    assert.equal(hash(fs.readFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile))), SPEC.candidateSha256);
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    assert.deepEqual(snapshot.baseline.historicalFiles, [{ filename: legacyFile, version: legacyVersion, sha256: hash(legacyEntry.bytes) }, { filename: baseFile, version: '20261201010000', sha256: hash(JSON.stringify(parseSqlStatements(baseSql.toString('utf8')))) }]);
    assert.deepEqual(snapshot.baseline.remoteVersions, [legacyVersion, '20261201010000']);
    assert.equal(snapshot.baseline.historicalFiles.some(row => row.version === SPEC.candidateVersion), false,
      'candidate SQL must stay out of the historical approval fingerprint');
    assert.equal(verifyPending({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'pending');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('the main-updated pharmacy ledger leaves only the renamed statistics migration pending', () => {
  const paths = tempDirs();
  const pharmacyEntries = [
    { filename: '20261226164442_pharmacy_batch_receipt_01.sql', bytes: Buffer.from('select 2;\n') },
    { filename: '20261226170721_pharmacy_parent_cost_projection.sql', bytes: Buffer.from('select 3;\n') }
  ];
  const remote = ['20261201010000', ...pharmacyEntries.map(entry => entry.filename.slice(0, 14))];
  try {
    for (const entry of pharmacyEntries) fs.writeFileSync(path.join(paths.fetchedDirectory, entry.filename), entry.bytes);
    const prepared = prepare({ ...paths, migrationListOutput: migrationList(remote),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(prepared.state, 'pending');
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    assert.deepEqual(snapshot.baseline.remoteVersions, [legacyVersion, ...remote]);
    assert.deepEqual(snapshot.baseline.historicalFiles.map(row => row.version), [
      legacyVersion, '20261201010000', '20261226164442', '20261226170721'
    ]);
    assert.deepEqual(snapshot.files.filter(row => !snapshot.baseline.remoteVersions.includes(row.version))
      .map(row => [row.version, row.filename]), [[SPEC.candidateVersion, SPEC.candidateFile]]);
    assert.equal(verifyPending({ ...paths, migrationListOutput: migrationList(remote),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }).state, 'pending');
    const probe = fs.readFileSync(new URL('./stats-business-only-02-catalog-probe.sql', import.meta.url), 'utf8');
    for (const [version, name] of [
      ['20261226164442', 'pharmacy_batch_receipt_01'],
      ['20261226170721', 'pharmacy_parent_cost_projection'],
      [SPEC.candidateVersion, 'stats_business_insights_02']
    ]) {
      assert.ok(probe.includes(version) && probe.includes(name), `catalog guard must pin ${version} ${name}`);
    }
    assert.match(probe, /version not in \('20261226164442','20261226170721','20261226180000'\)/u);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('recognizes already-applied only when exact ledger SQL and business insights definition and security are verified; never rewrites it', () => {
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

test('post-APPLY verification accepts only the exact new ledger row and unchanged security baseline', () => {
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
    assert.equal(result.securityUnchanged, true);
    fs.writeFileSync(path.join(paths.fetchedDirectory, baseFile), Buffer.from('select 2;\n'));
    assert.equal(verifyApplied({ ...paths,
      migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state,
    'uncertain', 'post-apply verification rejects changed historical bytes');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('stops without adding SQL for wrong package, preview history, extra version, unexpected definition or ACL changes', () => {
  const cases = [
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, wrapper_definition_md5: appliedCatalog.wrapper_definition_md5 } },
    { versions: ['20261201010000', SPEC.previewOnlyVersion], catalog: pendingCatalog },
    { versions: ['20261201010000', '20261226010001'], catalog: pendingCatalog },
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, security_verified: false } },
    { versions: ['20261201010000'], catalog: { ...pendingCatalog, security_verified: false, dependencies_md5: 'a'.repeat(32) } }
  ];
  for (const item of cases) {
    const paths = tempDirs();
    try {
      const result = prepare({ ...paths, migrationListOutput: migrationList(item.versions),
        catalogProbeOutput: catalogText(item.catalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
      assert.equal(result.state, 'uncertain');
      assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [legacyFile, baseFile].sort(), 'uncertain must not add candidate SQL');
      assert.equal(fs.existsSync(paths.snapshotPath), false);
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }
  const paths = tempDirs();
  try {
    assert.throws(() => prepare({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: '20261226010001', candidateBytes }), /expected_versions/);
    assert.deepEqual(fs.readdirSync(paths.fetchedDirectory).sort(), [legacyFile, baseFile].sort());
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('rejects changed ledger, catalog baseline, wrong package, extra version, and stale DRY_RUN proof before APPLY', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261201010000'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList([...remote, '20261226010001']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }), /history changed/);
    assert.throws(() => verifyPending({ ...paths, migrationListOutput: migrationList(remote),
      catalogProbeOutput: catalogText({ ...pendingCatalog, security_verified: false }),
      expectedVersions: SPEC.expectedVersions, candidateBytes }), /catalog state changed/);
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
      expectedGitSha: 'a'.repeat(40), runId: '731001', candidateBytes });
    assert.equal(proof.proofWritten, true);
    assert.equal(verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }).proofVerified, true);
    const saved = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    assert.equal(saved.projectRef, SPEC.projectRef);
    fs.writeFileSync(proofPath, JSON.stringify({ ...saved, projectRef: 'different-project' }));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }), /proof mismatch: projectRef/);
    fs.writeFileSync(proofPath, JSON.stringify(saved));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '731002', candidateBytes }), /proof mismatch/);
    fs.writeFileSync(proofPath, JSON.stringify({ ...saved, baselineFingerprint: 'b'.repeat(64) }));
    assert.throws(() => verifyProof({ proofPath, snapshotPath: proofPaths.snapshotPath,
      expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }), /proof mismatch/);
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
        expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }).proofVerified, true);
    }
    for (const current of [changedSql, changedName, extraVersion, missingVersion]) {
      assert.throws(() => verifyProof({ proofPath: baseline.proofPath, snapshotPath: current.snapshotPath,
        expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }), /proof mismatch/);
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
      expectedGitSha: 'a'.repeat(40), expectedRunId: '731001', candidateBytes }), /snapshot|proof mismatch/u);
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
    for (const item of withLegacy(history)) fs.writeFileSync(path.join(remoteFetchedDirectory, item.filename), item.bytes);
    const verified = verifyFreshRemoteInventory({ overlayDirectory: paths.fetchedDirectory, snapshotPath: paths.snapshotPath,
      remoteFetchedDirectory, migrationListOutput: migrationList(history.map(item => item.filename.slice(0, 14))),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(verified.remoteInventoryVerified, true);
    assert.equal(verified.remoteCount, 3);
    // Fresh fetch may reserialize only separators; the SQL statements must
    // remain identical and ordered, while genuinely changed SQL is rejected.
    fs.writeFileSync(path.join(remoteFetchedDirectory, history[0].filename), Buffer.from('  \nselect 1;\n\n'));
    assert.equal(verifyFreshRemoteInventory({ overlayDirectory: paths.fetchedDirectory, snapshotPath: paths.snapshotPath,
      remoteFetchedDirectory, migrationListOutput: migrationList(history.map(item => item.filename.slice(0, 14))),
      expectedVersions: SPEC.expectedVersions, candidateBytes }).remoteInventoryVerified, true);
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
    const catalogIndex = acceptedCalls.findIndex(call => call[0] === 'db' && call[1] === 'query');
    assert.ok(fetchIndex >= 0 && catalogIndex > fetchIndex && pushIndex > catalogIndex, 'fresh fetch and catalog comparison must precede the only write');
    assert.notEqual(acceptedCalls[fetchIndex][2], harness.releaseDirectory, 'remote fetch uses a separate private directory');
    assert.ok(acceptedCalls[fetchIndex][2].startsWith(`${harness.root}${path.sep}stats-business-only-02-preapply.`));
    assert.equal(acceptedCalls.filter(call => call[0] === 'git' && call[1] === 'ls-remote').length, 1);
    assert.equal(acceptedCalls.filter(call => call[0] === 'db' && call[1] === 'push').length, 1);
    assert.equal(fs.existsSync(accepted.remoteRoot), false, 'successful final history directory is removed');

    const failures = [
      { label: 'historical SQL changed at same version', remoteFiles: [{ ...fileA, bytes: Buffer.from('select 8;\n') }, fileB] },
      { label: 'historical SQL missing', remoteFiles: [{ ...fileA, bytes: Buffer.from('') }, fileB] },
      { label: 'legacy placeholder missing', omitLegacy: true },
      { label: 'legacy filename changed', remoteFiles: [{ ...legacyEntry, filename: `${legacyVersion}_renamed.sql` }, fileA, fileB] },
      { label: 'legacy placeholder changed bytes', remoteFiles: [{ ...legacyEntry, bytes: Buffer.from(';\r\n') }, fileA, fileB] },
      { label: 'legacy placeholder blank', remoteFiles: [{ ...legacyEntry, bytes: Buffer.alloc(0) }, fileA, fileB] },
      { label: 'legacy placeholder contains SQL', remoteFiles: [{ ...legacyEntry, bytes: Buffer.from('select 1;') }, fileA, fileB] },
      { label: 'legacy catalog evidence revoked', freshCatalog: { ...pendingCatalog, security_verified: false } },
      { label: 'historical filename changed at same version', remoteFiles: [{ ...fileA, filename: '20261201010000_renamed_history.sql' }, fileB] },
      { label: 'additional version', remoteFiles: [fileA, fileB, fileC] },
      { label: 'missing version', remoteFiles: [fileA] },
      { label: 'duplicate version', remoteFiles: [fileA, { filename: '20261201010000_duplicate.sql', bytes: fileA.bytes }, fileB],
        ledgerVersions: ['20261201010000', '20261201010000', '20261202010000'] },
      { label: 'unexpected fetched file', unexpectedFile: true },
      { label: 'fetch failure', fetchFail: true },
      { label: 'migration list read failure', listFail: true },
      { label: 'incomplete ledger evidence', malformedList: true },
      { label: 'changed business insights definition', freshCatalog: { ...pendingCatalog, wrapper_definition_md5: 'a'.repeat(32) } },
      { label: 'changed process definition', freshCatalog: { ...pendingCatalog, internal_definition_md5: 'a'.repeat(32) } },
      { label: 'changed process ACL', freshCatalog: { ...pendingCatalog, previous_md5: 'a'.repeat(32) } },
      { label: 'changed business insights ACL', freshCatalog: { ...pendingCatalog, dependencies_md5: 'a'.repeat(32) } },
      { label: 'malformed business insights catalog', freshCatalog: { ...pendingCatalog, wrapper_definition_md5: '' } },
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
    const proofHarness = controlledApplyHarness([fileA, fileB]);
    try {
      const rejected = proofHarness.run({ proofTamper: true });
      assert.notEqual(rejected.result.status, 0);
      assert.equal(rejected.calls.filter(line => line.startsWith('db\tpush\t')).length, 0);
    } finally { proofHarness.cleanup(); }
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

test('catalog probe accepts only valid fingerprints and unambiguous security evidence', () => {
  assert.deepEqual(parseCatalogProbeOutput(catalogText()), pendingCatalog);
  for (const column of columns.slice(0,-1)) {
    for (const value of ['', 'NULL', 'not-a-hash', 'a'.repeat(31), 'a'.repeat(33)]) {
      assert.equal(typeof parseCatalogProbeOutput(catalogText({ ...pendingCatalog, [column]: value })).uncertain, 'string');
    }
  }
  for (const value of ['', 'NULL', 'yes', '0']) {
    assert.equal(typeof parseCatalogProbeOutput(catalogText({ ...pendingCatalog, security_verified: value })).uncertain, 'string');
  }
  assert.ok(parseCatalogProbeOutput(columns.join(',') + '\n').uncertain);
});
test('DRY_RUN parser rejects additional migrations and workflow pins Supabase target/version/package', () => {
  assert.deepEqual(parseDryRunOutput(dryRunOutput), { dryRunConfirmed: true,
    migrations: [SPEC.candidateFile], versions: [SPEC.candidateVersion] });
  assert.throws(() => parseDryRunOutput(dryRunOutput.replace(
    ` • ${SPEC.candidateFile}`, ` • ${SPEC.candidateFile}\n • 20261226010001_unexpected.sql`
  )), /migration set differs/);
  const workflow = fs.readFileSync(new URL('../../.github/workflows/supabase-production-migrations.yml', import.meta.url), 'utf8');
  assert.match(workflow, /SUPABASE_PROJECT_REF: odlrhijtfyavryeqivaa/u);
  assert.match(workflow, /stats_business_only_02/u);
  assert.match(workflow, /EXPECTED_VERSIONS\}" = 20261226180000/u);
  assert.match(workflow, /STATS_BUSINESS_ONLY_02_PROOF/u);
  const applyStep = workflow.slice(workflow.indexOf('- name: Apply exactly the reviewed set'), workflow.indexOf('- name: Verify final canonical ledger'));
  const guardIndex = applyStep.indexOf('stats-business-only-02-overlay.mjs" apply-guarded');
  assert.ok(guardIndex >= 0);
  const guardedApply = applyStep.slice(guardIndex - 180, guardIndex + 320);
  assert.match(guardedApply, /if \[ "\$\{RELEASE_PACKAGE\}" = stats_business_only_02 \]; then/u);
  assert.match(guardedApply, /apply-guarded[\s\S]*exit 0/u);
  assert.match(workflow, /FINAL_REMOTE_ROOT.*stats-business-only-02-preapply/u);
  assert.equal(spawnSync('node', ['--check', new URL('./stats-business-only-02-overlay.mjs', import.meta.url).pathname]).status, 0);
});

test('post-apply needs only the exact extra version and unchanged security baseline', () => {
  const paths = tempDirs();
  try {
    const remote = ['20261201010000'];
    prepare({ ...paths, migrationListOutput: migrationList(remote), catalogProbeOutput: catalogText(),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    fs.writeFileSync(path.join(paths.fetchedDirectory, SPEC.candidateFile), fetchedSerialization(candidateBytes));
    assert.equal(verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes }).state,
    'already_applied_verified');
    const extra = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion, '20261226010001']),
      catalogProbeOutput: catalogText(appliedCatalog), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(extra.state, 'uncertain');
    for (const drift of [
      { internal_definition_md5: 'f'.repeat(32) },
      { wrapper_definition_md5: pendingCatalog.wrapper_definition_md5 },
      { previous_md5: 'b'.repeat(32) }, { security_verified: false }
    ]) {
      const partial = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
        catalogProbeOutput: catalogText({ ...appliedCatalog, ...drift }), expectedVersions: SPEC.expectedVersions, candidateBytes });
      assert.equal(partial.state, 'uncertain');
    }
    const effect = verifyApplied({ ...paths, migrationListOutput: migrationList([...remote, SPEC.candidateVersion]),
      catalogProbeOutput: catalogText({ ...appliedCatalog, dependencies_md5: 'b'.repeat(32) }),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(effect.state, 'uncertain');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('workflow validates the actual dispatch metadata before consuming a prior proof', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/supabase-production-migrations.yml', import.meta.url), 'utf8');
  const begin = workflow.indexOf('- name: Require separate successful DRY_RUN proof for business insights APPLY');
  const end = workflow.indexOf('- name: Validate exact pending set and dry-run', begin);
  assert.ok(begin >= 0 && end > begin);
  const guard = workflow.slice(begin, end);
  for (const required of [
    '.status == "completed"', '.conclusion == "success"', '.event == "workflow_dispatch"',
    '.head_branch == "main"', '.head_sha == $sha',
    '.path == ".github/workflows/supabase-production-migrations.yml"', '.repository.full_name == $repo'
  ]) assert.ok(guard.includes(required), `missing workflow metadata guard: ${required}`);
});

test('the disposable reporting regression runs on the exact HEAD even after an unrelated failure', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/financial-checkout-recovery-acceptance.yml', import.meta.url), 'utf8');
  const begin = workflow.indexOf('- name: Verify wallet reporting reconciliation in isolated PostgreSQL 17');
  const end = workflow.indexOf('- name:', begin + 8);
  assert.ok(begin >= 0 && end > begin);
  const step = workflow.slice(begin, end);
  assert.match(step, /if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}/u);
  assert.match(step, /git rev-parse HEAD/u);
  assert.match(step, /--isolated-fixture --current-financial --far-001-reports --loy-reporting-01 --stats-business-only-02/u);
  assert.doesNotMatch(step, /continue-on-error/u);
  assert.ok(workflow.includes('--far-001-reports --loy-00-3-only'));
});

test('reproduces the verified FAR-001 historical NULL ledger entry without reconstructing its SQL', () => {
  const paths = tempDirs();
  const legacy = '20261119010000_far_001_pharmacy_financial_reports.sql';
  try {
    fs.writeFileSync(path.join(paths.fetchedDirectory, legacy), legacyEntry.bytes);
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20261119010000', '20261201010000']),
      catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'pending');
    assert.deepEqual(fs.readFileSync(path.join(paths.fetchedDirectory, legacy)), legacyEntry.bytes);
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshotPath, 'utf8'));
    assert.deepEqual(snapshot.baseline.historicalFiles.find(row => row.filename === legacy),
      { filename: legacy, version: '20261119010000', sha256: hash(legacyEntry.bytes) });
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('legacy exception is restricted to one exact historical placeholder and verified catalog', () => {
  for (const scenario of [
    { label: 'unknown empty SQL', edit: dir => fs.writeFileSync(path.join(dir, baseFile), '') },
    { label: 'candidate empty SQL', edit: dir => fs.writeFileSync(path.join(dir, SPEC.candidateFile), '') },
    { label: 'legacy name drift', edit: dir => fs.renameSync(path.join(dir, legacyFile), path.join(dir, `${legacyVersion}_renamed.sql`)) },
    { label: 'legacy SQL invented', edit: dir => fs.writeFileSync(path.join(dir, legacyFile), 'select 1;') },
    { label: 'legacy missing', edit: dir => fs.unlinkSync(path.join(dir, legacyFile)) }
  ]) {
    const paths = tempDirs();
    try {
      scenario.edit(paths.fetchedDirectory);
      assert.throws(() => prepare({ ...paths, migrationListOutput: migrationList(['20261201010000']),
        catalogProbeOutput: catalogText(), expectedVersions: SPEC.expectedVersions, candidateBytes }),
      /empty SQL|legacy NULL migration placeholder/, scenario.label);
      assert.equal(fs.existsSync(paths.snapshotPath), false);
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }
  const paths = tempDirs();
  try {
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20261201010000']),
      catalogProbeOutput: catalogText({ ...pendingCatalog, security_verified: false }),
      expectedVersions: SPEC.expectedVersions, candidateBytes });
    assert.equal(result.state, 'uncertain');
    assert.equal(fs.existsSync(path.join(paths.fetchedDirectory, SPEC.candidateFile)), false);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});
