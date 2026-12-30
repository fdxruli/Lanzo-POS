import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { remoteVersionsFromList } from './verify-canonical-migration-ledger.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`LOY_REPORTING_01_OVERLAY: ${message}`); };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
// The sole historical row missing SQL in the verified production ledger.
// Do not reconstruct it from the repository or accept an arbitrary empty file.
const LEGACY_NULL_VERSION = '20261119010000';
const LEGACY_NULL_FILE = '20261119010000_far_001_pharmacy_financial_reports.sql';
// CLI v2.79.0 migration fetch writes strings.Join(statements, ";\n") + ";\n";
// for the verified NULL statement array, the exact placeholder is ";\n".
const LEGACY_NULL_BYTES = Buffer.from(';\n', 'utf8');
const MIGRATION_FILE = /^(\d{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;
// Exact definitions and ACLs observed in production, 2026-12-23. The
// after fingerprints are independently checked by the disposable PG probe.
const CATALOG_COLUMNS = ['summary_definition_md5', 'summary_acl_md5', 'process_definition_md5', 'process_acl_md5', 'security_verified'];
const BEFORE_MD5 = Object.freeze({ summary_definition_md5: '3b04db75f33e2fa2552c3bd95f11eec3', process_definition_md5: '3ee818f902b2cf7d4262e5bcfe6fe1cd' });
// Replaced only with an independently verified PG17 result from this candidate.
const AFTER_MD5 = Object.freeze({ summary_definition_md5: '1d8c5f8730db56be2ea65d63a3ff728c', process_definition_md5: '3ee818f902b2cf7d4262e5bcfe6fe1cd' });
const ACL_MD5 = Object.freeze({});

export const SPEC = Object.freeze({
  candidateFile: '20261226010000_loy_reporting_01_wallet_reconciliation.sql',
  candidateVersion: '20261226010000',
  candidateSha256: '8d4b148e5fb54d7a12c16bc78860b97489c4089964ecf5d258f79bef4f7ba005',
  expectedVersions: '20261226010000',
  previewOnlyVersion: '20261008180000',
  package: 'loy_reporting_01',
  projectRef: 'odlrhijtfyavryeqivaa'
});

const versionOf = filename => filename.match(MIGRATION_FILE)?.[1];

function assertExpected(expectedVersions, spec = SPEC) {
  if (expectedVersions !== spec.expectedVersions || spec.expectedVersions !== spec.candidateVersion) {
    fail(`expected_versions must equal ${spec.candidateVersion}`);
  }
}

export function assertCandidatePin(bytes, spec = SPEC) {
  if (!Buffer.isBuffer(bytes) || sha256(bytes) !== spec.candidateSha256) {
    fail(`pinned candidate SHA-256 mismatch: ${spec.candidateFile}`);
  }
  return bytes;
}

function assertRunnerDirectory(directory, label, allowRunnerRoot = false) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} must be a real directory`);
  const real = fs.realpathSync(directory);
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) fail('RUNNER_TEMP is required for the private release overlay');
  const tempStat = fs.lstatSync(runnerTemp);
  if (!tempStat.isDirectory() || tempStat.isSymbolicLink()) fail('RUNNER_TEMP must be a real directory');
  const relative = path.relative(fs.realpathSync(runnerTemp), real);
  if ((!allowRunnerRoot && relative === '') || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail(`${label} must be inside RUNNER_TEMP`);
  }
  return real;
}

function assertSnapshotPath(snapshotPath, fetchedDirectory) {
  const parent = assertRunnerDirectory(path.dirname(snapshotPath), 'snapshot parent', true);
  const snapshot = path.join(parent, path.basename(snapshotPath));
  const relative = path.relative(fetchedDirectory, snapshot);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    fail('snapshot must be outside the fetched migration directory');
  }
  if (fs.existsSync(snapshotPath)) {
    const stat = fs.lstatSync(snapshotPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('snapshot path must be a regular file');
  }
}

function inventory(directory) {
  const rows = fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    if (!entry.isFile() || entry.isSymbolicLink() || !MIGRATION_FILE.test(entry.name)) {
      fail('private fetched migration history contains an invalid entry');
    }
    const bytes = fs.readFileSync(path.join(directory, entry.name));
    const version = versionOf(entry.name);
    // Bind historical SQL to its exact ordered statements, while tolerating
    // the separator whitespace that migration fetch can add or remove.
    // The new candidate remains byte-pinned in the pending overlay.
    const sql = decodeSql(bytes, entry.name);
    if (version === LEGACY_NULL_VERSION) {
      // The linked catalog probe independently requires the exact NULL ledger
      // row. Bind the fetched placeholder byte-for-byte to the approval proof.
      if (entry.name !== LEGACY_NULL_FILE || !bytes.equals(LEGACY_NULL_BYTES)) {
        fail('verified legacy NULL migration placeholder differs from the reviewed identity');
      }
      return { filename: entry.name, version, sha256: sha256(bytes) };
    }
    const statements = parseSqlStatements(sql);
    if (statements.length === 0) fail('fetched history contains empty SQL evidence');
    const digest = version === SPEC.candidateVersion
      ? sha256(bytes)
      : sha256(JSON.stringify(statements));
    return { filename: entry.name, version, sha256: digest };
  }).sort((left, right) => left.version < right.version ? -1 : left.version > right.version ? 1 : 0);
  if (new Set(rows.map(row => row.version)).size !== rows.length) fail('fetched history contains duplicate versions');
  if (!rows.some(row => row.filename === LEGACY_NULL_FILE)) fail('verified legacy NULL migration placeholder is missing');
  return rows;
}

export function parseCatalogProbeOutput(output) {
  const lines = String(output).replace(/\r/g, '').split('\n').filter(line => line.trim());
  const parsed = lines.map(line => line.split(',').map(raw => {
    const cell = raw.trim();
    const quoted = cell.startsWith('"') && cell.endsWith('"');
    const text = quoted ? cell.slice(1, -1) : raw;
    return { raw: text, value: text.trim() };
  }));
  const matchingHeaders = parsed.map((row, index) => same(row.map(cell => cell.value), CATALOG_COLUMNS) ? index : -1).filter(index => index >= 0);
  if (matchingHeaders.length !== 1) return { uncertain: 'catalog probe header is missing or ambiguous' };
  const row = parsed.slice(matchingHeaders[0] + 1).filter(fields => !/^\(\d+ rows?\)$/u.test(fields[0]?.value || ''));
  if (row.length !== 1 || row[0].length !== CATALOG_COLUMNS.length) return { uncertain: 'catalog probe did not return exactly one row' };
  const [summary_definition_md5, summary_acl_md5, process_definition_md5, process_acl_md5, security] = row[0].map(cell => cell.value.toLowerCase());
  if (![summary_definition_md5, summary_acl_md5, process_definition_md5, process_acl_md5].every(hash => /^[0-9a-f]{32}$/u.test(hash))
      || !['true','false','t','f'].includes(security)) return { uncertain: 'catalog probe values are malformed' };
  return { summary_definition_md5, summary_acl_md5, process_definition_md5, process_acl_md5, security_verified: ['true','t'].includes(security) };
}

function readRemoteVersions(output) {
  try { return remoteVersionsFromList(output); }
  catch (error) { return { uncertain: error instanceof Error ? error.message : String(error) }; }
}

function decodeSql(bytes, filename) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail(`recorded SQL is not valid UTF-8: ${filename}`);
  return text;
}

function compareSqlStatements(candidateBytes, fetchedBytes, filename) {
  const candidate = parseSqlStatements(decodeSql(candidateBytes, filename));
  const fetched = parseSqlStatements(decodeSql(fetchedBytes, filename));
  if (candidate.length !== fetched.length) return { matches: false, reason: 'recorded candidate SQL statement count differs from the pinned file' };
  const mismatch = candidate.findIndex((statement, index) => statement !== fetched[index]);
  if (mismatch >= 0) return { matches: false, reason: `recorded candidate SQL statement ${mismatch + 1} differs from the pinned file` };
  return { matches: true };
}

function catalogMatches(catalog, definitionHashes) {
  return !catalog.uncertain && catalog.security_verified === true
    && Object.entries({ ...definitionHashes, ...ACL_MD5 }).every(([key, hash]) => catalog[key] === hash);
}

function classify({ directory, rows, remoteVersions, catalog, candidateBytes, spec }) {
  if (remoteVersions.uncertain) return { state: 'uncertain', reason: remoteVersions.uncertain };
  if (catalog.uncertain) return { state: 'uncertain', reason: catalog.uncertain };
  if (!same(rows.map(row => row.version), remoteVersions)) return { state: 'uncertain', reason: 'migration fetch and migration list disagree' };
  if (remoteVersions.includes(spec.previewOnlyVersion)) return { state: 'uncertain', reason: `Preview-only migration ${spec.previewOnlyVersion} appeared in production history` };
  const candidateRows = rows.filter(row => row.version === spec.candidateVersion);
  if (candidateRows.length === 0) {
    if (!catalogMatches(catalog, BEFORE_MD5)) return { state: 'uncertain', reason: 'wallet reporting function sources or security differs from the reviewed pre-apply definition' };
    return { state: 'pending', reason: 'only the pinned migration is pending; wallet reporting function sources and security match' };
  }
  if (candidateRows.length !== 1) return { state: 'uncertain', reason: 'candidate version is not recorded exactly once' };
  const row = candidateRows[0];
  if (row.filename !== spec.candidateFile) return { state: 'uncertain', reason: 'candidate version is recorded under a different filename' };
  const comparison = compareSqlStatements(candidateBytes, fs.readFileSync(path.join(directory, row.filename)), row.filename);
  if (!comparison.matches) return { state: 'uncertain', reason: comparison.reason };
  if (!catalogMatches(catalog, AFTER_MD5)) return { state: 'uncertain', reason: 'recorded SQL matches but wallet reporting function sources or security differs' };
  return { state: 'already_applied_verified', reason: 'ledger, exact SQL, patched wallet reporting function sources and unchanged security match' };
}

function baselineFields(catalog, remoteVersions, historicalFiles) {
  return { remoteVersions, historicalFiles, catalog };
}

function isCanonicalInventory(rows) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)
        || Object.keys(row).sort().join(',') !== 'filename,sha256,version'
        || typeof row.filename !== 'string' || typeof row.version !== 'string'
        || versionOf(row.filename) !== row.version || !/^[0-9a-f]{64}$/u.test(row.sha256)) return false;
    if (seen.has(row.version)) return false;
    seen.add(row.version);
  }
  const sorted = [...rows].sort((left, right) => left.version < right.version ? -1 : left.version > right.version ? 1 : 0);
  return same(rows, sorted);
}

function isValidPendingSnapshot(snapshot, spec = SPEC) {
  if (!snapshot || snapshot.schema !== 1 || snapshot.package !== spec.package || snapshot.state !== 'pending'
      || snapshot.expectedVersions !== spec.expectedVersions || snapshot.candidateFile !== spec.candidateFile
      || snapshot.candidateSha256 !== spec.candidateSha256 || !snapshot.baseline
      || !isCanonicalInventory(snapshot.baseline.historicalFiles) || !isCanonicalInventory(snapshot.files)
      || !Array.isArray(snapshot.baseline.remoteVersions)
      || !snapshot.baseline.catalog || !catalogMatches(snapshot.baseline.catalog, BEFORE_MD5)) return false;
  const historicalVersions = snapshot.baseline.historicalFiles.map(row => row.version);
  const candidateRows = snapshot.files.filter(row => row.version === spec.candidateVersion);
  const historicFiles = snapshot.files.filter(row => row.version !== spec.candidateVersion);
  return snapshot.baseline.historicalFiles.some(row => row.filename === LEGACY_NULL_FILE && row.sha256 === sha256(LEGACY_NULL_BYTES))
    && !historicalVersions.includes(spec.candidateVersion)
    && same(snapshot.baseline.remoteVersions, historicalVersions)
    && same(historicFiles, snapshot.baseline.historicalFiles)
    && candidateRows.length === 1 && candidateRows[0].filename === spec.candidateFile
    && candidateRows[0].sha256 === spec.candidateSha256;
}

function publish(result) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `release_state=${result.state}\n`, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## wallet reporting release preflight\n\n- State: \`${result.state}\`\n- Package: \`${SPEC.package}\`\n- Version: \`${SPEC.candidateVersion}\`\n- Candidate SHA-256: \`${SPEC.candidateSha256}\`\n- Detail: ${String(result.reason || '').replace(/[\r\n]+/g, ' ')}\n\n`);
  }
  return result;
}

export function prepare({ fetchedDirectory, snapshotPath, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin(candidateBytes, spec);
  const fetched = assertRunnerDirectory(fetchedDirectory, 'private overlay directory');
  assertSnapshotPath(snapshotPath, fetched);
  const rows = inventory(fetched);
  const remoteVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  const result = classify({ directory: fetched, rows, remoteVersions, catalog, candidateBytes, spec });
  if (result.state === 'uncertain') return publish(result);
  const historicalFiles = rows.filter(row => row.version !== spec.candidateVersion);
  const historicalVersions = remoteVersions.filter(version => version !== spec.candidateVersion);
  const baseline = baselineFields(catalog, historicalVersions, historicalFiles);
  if (result.state === 'pending') {
    const target = path.join(fetched, spec.candidateFile);
    if (fs.existsSync(target)) return publish({ state: 'uncertain', reason: 'candidate file exists without a matching remote history row' });
    fs.writeFileSync(target, candidateBytes, { flag: 'wx', mode: 0o600 });
  }
  const overlayRows = inventory(fetched);
  if (result.state === 'pending') {
    const candidate = overlayRows.filter(row => row.version === spec.candidateVersion);
    if (candidate.length !== 1 || candidate[0].filename !== spec.candidateFile || candidate[0].sha256 !== spec.candidateSha256
        || overlayRows.length !== rows.length + 1) return publish({ state: 'uncertain', reason: 'overlay did not add exactly the pinned candidate' });
  } else if (!same(overlayRows, rows)) return publish({ state: 'uncertain', reason: 'already-applied verification altered fetched history' });
  const snapshot = { schema: 1, package: spec.package, state: result.state, expectedVersions,
    fetchedDirectory: fetched, candidateFile: spec.candidateFile, candidateSha256: spec.candidateSha256,
    baseline, files: overlayRows };
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o400 });
  return publish({ ...result, remoteCount: rows.length, overlayCount: overlayRows.length });
}

function readSnapshot(snapshotPath) {
  const stat = fs.lstatSync(snapshotPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('snapshot must be a regular file');
  return JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
}

export function verifyPending({ fetchedDirectory, snapshotPath, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin(candidateBytes, spec);
  const fetched = assertRunnerDirectory(fetchedDirectory, 'private overlay directory');
  assertSnapshotPath(snapshotPath, fetched);
  const snapshot = readSnapshot(snapshotPath);
  const rows = inventory(fetched);
  if (snapshot.schema !== 1 || snapshot.package !== spec.package || snapshot.state !== 'pending'
      || snapshot.expectedVersions !== expectedVersions || snapshot.fetchedDirectory !== fetched
      || snapshot.candidateFile !== spec.candidateFile || snapshot.candidateSha256 !== spec.candidateSha256
      || !same(snapshot.files, rows) || !isValidPendingSnapshot(snapshot, spec)) {
    fail('private overlay or candidate changed after preparation');
  }
  const historicalFiles = rows.filter(row => row.version !== spec.candidateVersion);
  const currentVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  if (currentVersions.uncertain || !same(currentVersions, snapshot.baseline.remoteVersions)
      || !same(historicalFiles, snapshot.baseline.historicalFiles)
      || currentVersions.includes(spec.candidateVersion) || currentVersions.includes(spec.previewOnlyVersion)) {
    fail(`production history changed or became uncertain before APPLY${currentVersions.uncertain ? `: ${currentVersions.uncertain}` : ''}`);
  }
  if (!catalogMatches(catalog, BEFORE_MD5)
      || !same(baselineFields(catalog, currentVersions, historicalFiles), snapshot.baseline)) {
    fail(`catalog state changed or became uncertain before APPLY${catalog.uncertain ? `: ${catalog.uncertain}` : ''}`);
  }
  return { state: 'pending', snapshotUnchanged: true, pending: [spec.candidateFile], baselineUnchanged: true };
}

export function verifyFreshRemoteInventory({ overlayDirectory, remoteFetchedDirectory, snapshotPath,
  migrationListOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin(candidateBytes, spec);
  const overlay = assertRunnerDirectory(overlayDirectory, 'private release overlay');
  const remoteFetched = assertRunnerDirectory(remoteFetchedDirectory, 'fresh private remote history');
  if (overlay === remoteFetched) fail('fresh remote history must use an independent private directory');
  assertSnapshotPath(snapshotPath, overlay);
  const snapshot = readSnapshot(snapshotPath);
  if (snapshot.fetchedDirectory !== overlay || snapshot.expectedVersions !== expectedVersions
      || !isValidPendingSnapshot(snapshot, spec)) {
    fail('reviewed private overlay snapshot is incomplete or changed');
  }
  const overlayRows = inventory(overlay);
  if (!same(overlayRows, snapshot.files)) fail('reviewed private overlay differs from its DRY_RUN snapshot');
  const remoteRows = inventory(remoteFetched);
  const remoteVersions = readRemoteVersions(migrationListOutput);
  if (remoteVersions.uncertain || remoteVersions.includes(spec.candidateVersion)
      || remoteVersions.includes(spec.previewOnlyVersion)
      || !same(remoteVersions, snapshot.baseline.remoteVersions)
      || !same(remoteRows, snapshot.baseline.historicalFiles)
      || !same(remoteRows.map(row => row.version), remoteVersions)) {
    fail('fresh remote migration history differs from the authorized DRY_RUN inventory');
  }
  return { state: 'pending', remoteInventoryVerified: true, remoteCount: remoteRows.length,
    overlayCandidateVerified: true };
}

function runPrivateCommand(command, args, cwd, { captureStdout = false } = {}) {
  try {
    return execFileSync(command, args, {
      cwd,
      env: process.env,
      encoding: captureStdout ? 'utf8' : undefined,
      stdio: captureStdout ? ['ignore', 'pipe', 'ignore'] : 'ignore',
      maxBuffer: 64 * 1024 * 1024
    });
  } catch {
    fail('required final APPLY evidence or command failed; refusing to continue');
  }
}

function currentMainSha(workspace) {
  const output = runPrivateCommand('git', ['ls-remote', 'origin', 'refs/heads/main'], workspace, { captureStdout: true });
  const rows = String(output).trim().split('\n').filter(Boolean);
  const matching = rows.filter(row => /^[0-9a-f]{40}\s+refs\/heads\/main$/u.test(row));
  if (matching.length !== 1) fail('current main SHA evidence is missing or ambiguous; refusing to apply');
  return matching[0].split(/\s+/u)[0];
}

function linkedProjectRef(directory, label) {
  try {
    return fs.readFileSync(path.join(directory, 'supabase', '.temp', 'project-ref'), 'utf8').trim();
  } catch {
    fail(`${label} project link evidence is missing; refusing to apply`);
  }
}

export function applyGuarded({ releaseDirectory, snapshotPath, expectedVersions, expectedGitSha, proofPath, expectedRunId, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  if (!/^[0-9a-f]{40}$/u.test(expectedGitSha || '')) fail('APPLY requires the full reviewed main SHA');
  const candidateBytes = readPinnedCandidate(process.env.GITHUB_WORKSPACE || process.cwd());
  const workspace = fs.realpathSync(process.env.GITHUB_WORKSPACE || process.cwd());
  const release = assertRunnerDirectory(releaseDirectory, 'private release overlay');
  const runnerTemp = assertRunnerDirectory(process.env.RUNNER_TEMP, 'RUNNER_TEMP', true);
  if (process.env.SUPABASE_PROJECT_REF !== spec.projectRef
      || linkedProjectRef(release, 'reviewed release') !== spec.projectRef) {
    fail('reviewed release is not linked to the fixed Supabase project; refusing to apply');
  }
  if (!process.env.SUPABASE_DB_PASSWORD) fail('production database password is unavailable; refusing to apply');

  const remoteRoot = fs.mkdtempSync(path.join(runnerTemp, 'loy-reporting-01-preapply.'));
  try {
    if (process.env.GITHUB_ENV) {
      fs.appendFileSync(process.env.GITHUB_ENV, `FINAL_REMOTE_ROOT=${remoteRoot}\n`, { mode: 0o600 });
    }
    fs.mkdirSync(path.join(remoteRoot, 'supabase', 'migrations'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(workspace, 'supabase', 'config.toml'), path.join(remoteRoot, 'supabase', 'config.toml'), fs.constants.COPYFILE_EXCL);
    runPrivateCommand('supabase', ['link', '--project-ref', spec.projectRef, '--password', process.env.SUPABASE_DB_PASSWORD], remoteRoot);
    if (linkedProjectRef(remoteRoot, 'fresh remote history') !== spec.projectRef) {
      fail('fresh remote history is linked to a different Supabase project; refusing to apply');
    }
    runPrivateCommand('supabase', ['migration', 'fetch', '--linked'], remoteRoot);
    const migrationListOutput = runPrivateCommand('supabase', ['migration', 'list', '--linked'], remoteRoot, { captureStdout: true });
    verifyFreshRemoteInventory({ overlayDirectory: path.join(release, 'supabase', 'migrations'),
      remoteFetchedDirectory: path.join(remoteRoot, 'supabase', 'migrations'), snapshotPath,
      migrationListOutput, expectedVersions, candidateBytes, spec });
    const freshCatalog = runPrivateCommand('supabase', ['db', 'query', '--linked', '--output', 'csv',
      '--file', path.join(workspace, 'scripts/supabase/loy-reporting-01-catalog-probe.sql')],
      remoteRoot, { captureStdout: true });
    verifyPending({ fetchedDirectory: path.join(release, 'supabase', 'migrations'), snapshotPath,
      migrationListOutput, catalogProbeOutput: freshCatalog, expectedVersions, candidateBytes, spec });
    if (linkedProjectRef(release, 'reviewed release') !== spec.projectRef
        || linkedProjectRef(remoteRoot, 'fresh remote history') !== spec.projectRef
        || currentMainSha(workspace) !== expectedGitSha) {
      fail('project or main changed after final remote verification; refusing to apply');
    }
    // Bind the final remote/catalog comparison to the separately authorized proof again.
    verifyProof({ proofPath, snapshotPath, expectedGitSha, expectedRunId, candidateBytes, spec });
    runPrivateCommand('supabase', ['db', 'push', '--linked', '--yes'], release);
    return { state: 'applied', version: spec.candidateVersion, remoteInventoryVerified: true };
  } finally {
    fs.rmSync(remoteRoot, { recursive: true, force: true });
  }
}

export function verifyApplied({ fetchedDirectory, snapshotPath, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin(candidateBytes, spec);
  const fetched = assertRunnerDirectory(fetchedDirectory, 'verification migration directory');
  const snapshot = readSnapshot(snapshotPath);
  const rows = inventory(fetched);
  const remoteVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  const result = classify({ directory: fetched, rows, remoteVersions, catalog, candidateBytes, spec });
  if (snapshot.expectedVersions !== expectedVersions || !isValidPendingSnapshot(snapshot, spec)) {
    return publish({ state: 'uncertain', reason: 'pre-apply snapshot is invalid' });
  }
  const expectedRemoteVersions = [...snapshot.baseline.remoteVersions, spec.candidateVersion].sort();
  if (result.state !== 'already_applied_verified') return publish(result);
  const historicSnapshot = snapshot.baseline.historicalFiles;
  const historicAfter = rows.filter(row => row.version !== spec.candidateVersion);
  if (!same(historicAfter, historicSnapshot)) {
    return publish({ state: 'uncertain', reason: 'post-apply historical SQL names or bytes differ from the reviewed overlay snapshot' });
  }
  if (!same(remoteVersions, expectedRemoteVersions)) {
    return publish({ state: 'uncertain', reason: 'post-apply remote migration set differs from the pre-apply snapshot' });
  }
  if (!same({ ...catalog, ...BEFORE_MD5 }, snapshot.baseline.catalog)) {
    return publish({ state: 'uncertain', reason: 'post-apply security differs from the reviewed pre-apply catalog' });
  }
  return publish({ ...result, remoteCount: rows.length, candidate: spec.candidateFile, securityUnchanged: true });
}

export function parseDryRunOutput(output, expectedVersions = SPEC.expectedVersions, spec = SPEC) {
  assertExpected(expectedVersions, spec);
  const lines = String(output).replace(/\u001b\[[0-9;]*m/gu, '').replace(/\r/g, '').split('\n').map(line => line.trim());
  const marker = 'DRY RUN: migrations will *not* be pushed to the database.';
  const heading = 'Would push these migrations:';
  const markerIndexes = lines.map((line, index) => line === marker ? index : -1).filter(index => index >= 0);
  const headingIndexes = lines.map((line, index) => line === heading ? index : -1).filter(index => index >= 0);
  const finishIndexes = lines.map((line, index) => line === 'Finished supabase db push.' ? index : -1).filter(index => index >= 0);
  if (markerIndexes.length !== 1 || headingIndexes.length !== 1 || finishIndexes.length !== 1
      || markerIndexes[0] >= headingIndexes[0] || finishIndexes[0] <= headingIndexes[0]) fail('CLI dry-run did not finish with one unambiguous migration section');
  const migrations = [];
  for (const line of lines.slice(headingIndexes[0] + 1)) {
    if (!line || line === 'Finished supabase db push.' || line.startsWith('A new version of Supabase CLI is available:')
        || line.startsWith('We recommend updating regularly for new features and bug fixes:')) continue;
    const match = line.match(/^•\s+(\d{14}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql)$/u);
    if (!match) fail(`unexpected CLI output around migration rows: ${line}`);
    migrations.push(match[1]);
  }
  if (!same(migrations, [spec.candidateFile])) fail('CLI dry-run migration set differs from the pinned candidate');
  return { dryRunConfirmed: true, migrations, versions: [spec.candidateVersion] };
}

export function writeProof({ snapshotPath, dryRunPath, outputPath, expectedGitSha, runId, candidateBytes, spec = SPEC }) {
  assertCandidatePin(candidateBytes, spec);
  if (!/^[0-9a-f]{40}$/u.test(expectedGitSha || '') || !/^\d+$/u.test(String(runId || ''))) fail('proof requires the immutable main SHA and workflow run id');
  const snapshot = readSnapshot(snapshotPath);
  if (!isValidPendingSnapshot(snapshot, spec)) fail('proof can only be written for an intact pending DRY_RUN snapshot');
  const dryRunBytes = fs.readFileSync(dryRunPath);
  parseDryRunOutput(dryRunBytes.toString('utf8'), spec.expectedVersions, spec);
  const fingerprint = sha256(JSON.stringify(snapshot.baseline));
  const proof = { schema: 1, package: spec.package, mode: 'DRY_RUN', state: 'pending', expectedGitSha,
    runId: String(runId), projectRef: spec.projectRef, expectedVersions: spec.expectedVersions, candidateFile: spec.candidateFile,
    candidateSha256: spec.candidateSha256, baselineFingerprint: fingerprint, dryRunSha256: sha256(dryRunBytes) };
  fs.writeFileSync(outputPath, `${JSON.stringify(proof)}\n`, { flag: 'wx', mode: 0o600 });
  return { proofWritten: true, package: spec.package, runId: String(runId), baselineFingerprint: fingerprint };
}

export function verifyProof({ proofPath, snapshotPath, expectedGitSha, expectedRunId, candidateBytes, spec = SPEC }) {
  assertCandidatePin(candidateBytes, spec);
  const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
  const snapshot = readSnapshot(snapshotPath);
  if (!isValidPendingSnapshot(snapshot, spec)) fail('prior DRY_RUN proof mismatch: snapshot is invalid or changed');
  const expected = { schema: 1, package: spec.package, mode: 'DRY_RUN', state: 'pending', expectedGitSha,
    runId: String(expectedRunId), projectRef: spec.projectRef, expectedVersions: spec.expectedVersions, candidateFile: spec.candidateFile,
    candidateSha256: spec.candidateSha256, baselineFingerprint: sha256(JSON.stringify(snapshot.baseline)) };
  for (const [key, value] of Object.entries(expected)) if (proof[key] !== value) fail(`prior DRY_RUN proof mismatch: ${key}`);
  if (!/^[0-9a-f]{64}$/u.test(proof.dryRunSha256 || '')) fail('prior DRY_RUN proof does not contain a valid output fingerprint');
  return { proofVerified: true, package: spec.package, priorRunId: proof.runId, baselineUnchanged: true };
}

function readPinnedCandidate(workspace) {
  const candidatePath = path.join(workspace, 'supabase', 'migrations', SPEC.candidateFile);
  try { return assertCandidatePin(fs.readFileSync(candidatePath)); }
  catch (error) { fail(error instanceof Error ? error.message : String(error)); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  const candidateBytes = () => readPinnedCandidate(process.env.GITHUB_WORKSPACE || process.cwd());
  let result;
  if (command === 'prepare' && args.length === 5) {
    result = prepare({ fetchedDirectory: args[0], snapshotPath: args[1], migrationListOutput: fs.readFileSync(args[2], 'utf8'), catalogProbeOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: candidateBytes() });
  } else if (command === 'verify' && args.length === 5) {
    result = verifyPending({ fetchedDirectory: args[0], snapshotPath: args[1], migrationListOutput: fs.readFileSync(args[2], 'utf8'), catalogProbeOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: candidateBytes() });
  } else if (command === 'verify-fresh-remote' && args.length === 5) {
    result = verifyFreshRemoteInventory({ overlayDirectory: args[0], snapshotPath: args[1], remoteFetchedDirectory: args[2],
      migrationListOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: candidateBytes() });
  } else if (command === 'apply-guarded' && args.length === 6) {
    result = applyGuarded({ releaseDirectory: args[0], snapshotPath: args[1], expectedVersions: args[2], expectedGitSha: args[3], proofPath: args[4], expectedRunId: args[5] });
  } else if (command === 'verify-applied' && args.length === 5) {
    result = verifyApplied({ fetchedDirectory: args[0], snapshotPath: args[1], migrationListOutput: fs.readFileSync(args[2], 'utf8'), catalogProbeOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: candidateBytes() });
    if (result.state !== 'already_applied_verified') process.exitCode = 2;
  } else if (command === 'verify-dry-run' && args.length === 2) {
    result = parseDryRunOutput(fs.readFileSync(args[0], 'utf8'), args[1]);
  } else if (command === 'write-proof' && args.length === 4) {
    result = writeProof({ snapshotPath: args[0], dryRunPath: args[1], outputPath: args[2], expectedGitSha: args[3], runId: process.env.GITHUB_RUN_ID, candidateBytes: candidateBytes() });
  } else if (command === 'verify-proof' && args.length === 4) {
    result = verifyProof({ proofPath: args[0], snapshotPath: args[1], expectedGitSha: args[2], expectedRunId: args[3], candidateBytes: candidateBytes() });
  } else {
    fail('usage: prepare|verify <fetched-dir> <snapshot> <migration-list> <catalog-csv> <expected-version>; verify-fresh-remote <overlay-dir> <snapshot> <remote-fetch-dir> <migration-list> <expected-version>; apply-guarded <release-root> <snapshot> <expected-version> <main-sha> <proof> <dry-run-id>; verify-applied <fetched-dir> <snapshot> <migration-list> <catalog-csv> <expected-version>; verify-dry-run <output> <expected-version>; write-proof <snapshot> <dry-run-output> <proof-out> <main-sha>; verify-proof <proof> <snapshot> <main-sha> <prior-run-id>');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
