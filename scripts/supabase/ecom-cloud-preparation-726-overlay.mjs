import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { remoteVersionsFromList } from './verify-canonical-migration-ledger.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`ECOM_CLOUD_PREPARATION_726_OVERLAY: ${message}`); };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const MIGRATION_FILE = /^(\d{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;
const CATALOG_COLUMNS = [
  'v1_get_exists', 'v1_prepare_exists', 'v1_get_source_hash', 'v1_prepare_source_hash',
  'v2_get_exists', 'v2_prepare_exists', 'v2_get_signature', 'v2_prepare_signature',
  'v2_get_security_definer', 'v2_prepare_security_definer',
  'v2_get_search_path_empty', 'v2_prepare_search_path_empty',
  'v2_get_acl_exact', 'v2_prepare_acl_exact', 'dependencies_present',
  'enrollment_table_exists', 'enrollment_rls_enabled', 'enrollment_acl_closed',
  'enrollment_row_count', 'enrollment_digest'
];

export const SPEC = Object.freeze({
  candidateFile: '20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql',
  candidateVersion: '20261222035017',
  candidateSha256: '581484ed8d82a2b68d0087d855d69eb816c8b725515c41145998c433fea7c69a',
  expectedVersions: '20261222035017',
  previewOnlyVersion: '20261008180000',
  package: 'ecom_cloud_preparation_726'
});

const versionOf = filename => filename.match(MIGRATION_FILE)?.[1];
const hashValue = value => /^[0-9a-f]{32}$/u.test(String(value || ''));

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
      fail(`invalid fetched migration entry: ${entry.name}`);
    }
    const bytes = fs.readFileSync(path.join(directory, entry.name));
    return { filename: entry.name, version: versionOf(entry.name), sha256: sha256(bytes) };
  }).sort((left, right) => left.version.localeCompare(right.version));
  if (new Set(rows.map(row => row.version)).size !== rows.length) fail('fetched history contains duplicate versions');
  return rows;
}

function parseCatalogProbeOutput(output) {
  const lines = String(output).replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
  const parsed = lines.map(line => line.split(',').map(value => value.trim().replace(/^"|"$/g, '')));
  const matchingHeaders = parsed.map((row, index) => same(row, CATALOG_COLUMNS) ? index : -1).filter(index => index >= 0);
  if (matchingHeaders.length !== 1) return { uncertain: 'catalog probe header is missing or ambiguous' };
  const row = parsed.slice(matchingHeaders[0] + 1).filter(fields => !/^\(\d+ rows?\)$/u.test(fields[0] || ''));
  if (row.length !== 1 || row[0].length !== CATALOG_COLUMNS.length) return { uncertain: 'catalog probe did not return exactly one row' };
  const values = row[0].map(value => value.toLowerCase());
  const booleanColumns = CATALOG_COLUMNS.filter(column => !['v1_get_source_hash', 'v1_prepare_source_hash', 'v2_get_signature', 'v2_prepare_signature', 'enrollment_row_count', 'enrollment_digest'].includes(column));
  if (booleanColumns.some(column => !['true', 'false', 't', 'f'].includes(values[CATALOG_COLUMNS.indexOf(column)]))) {
    return { uncertain: 'catalog probe boolean values are malformed' };
  }
  const result = Object.fromEntries(CATALOG_COLUMNS.map((column, index) => [column, values[index]]));
  for (const column of booleanColumns) result[column] = ['true', 't'].includes(result[column]);
  result.enrollment_row_count = Number(result.enrollment_row_count);
  if (!Number.isSafeInteger(result.enrollment_row_count) || result.enrollment_row_count < 0
      || !hashValue(result.v1_get_source_hash) || !hashValue(result.v1_prepare_source_hash)
      || !hashValue(result.enrollment_digest)) return { uncertain: 'catalog probe returned incomplete fingerprints' };
  return result;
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

function v1IsPresent(catalog) {
  return catalog.v1_get_exists === true && catalog.v1_prepare_exists === true
    && hashValue(catalog.v1_get_source_hash) && hashValue(catalog.v1_prepare_source_hash);
}

function v2HasArtifacts(catalog) {
  return catalog.v2_get_exists === true || catalog.v2_prepare_exists === true;
}

function enrollmentIsSafe(catalog) {
  return catalog.enrollment_table_exists === true && catalog.enrollment_rls_enabled === true
    && catalog.enrollment_acl_closed === true;
}

function catalogIsComplete(catalog) {
  return !catalog.uncertain && v1IsPresent(catalog)
    && catalog.v2_get_exists && catalog.v2_prepare_exists
    && catalog.v2_get_signature === 'p_license_keytext|p_device_fingerprinttext|p_security_tokentext|p_staff_session_tokentext|p_order_iduuid'
    && catalog.v2_prepare_signature === 'p_license_keytext|p_device_fingerprinttext|p_security_tokentext|p_staff_session_tokentext|p_order_iduuid|p_modetext|p_expected_generationuuid'
    && catalog.v2_get_security_definer && catalog.v2_prepare_security_definer
    && catalog.v2_get_search_path_empty && catalog.v2_prepare_search_path_empty
    && catalog.v2_get_acl_exact && catalog.v2_prepare_acl_exact
    && catalog.dependencies_present && enrollmentIsSafe(catalog);
}

function classify({ directory, rows, remoteVersions, catalog, candidateBytes, spec }) {
  if (remoteVersions.uncertain) return { state: 'uncertain', reason: remoteVersions.uncertain };
  if (catalog.uncertain) return { state: 'uncertain', reason: catalog.uncertain };
  if (!same(rows.map(row => row.version), remoteVersions)) return { state: 'uncertain', reason: 'migration fetch and migration list disagree' };
  if (remoteVersions.includes(spec.previewOnlyVersion)) return { state: 'uncertain', reason: `Preview-only migration ${spec.previewOnlyVersion} appeared in production history` };
  if (!v1IsPresent(catalog) || !catalog.dependencies_present || !enrollmentIsSafe(catalog)) {
    return { state: 'uncertain', reason: 'required v1 compatibility, dependencies, or closed enrollment protections are missing' };
  }
  const candidateRows = rows.filter(row => row.version === spec.candidateVersion);
  if (candidateRows.length === 0) {
    if (v2HasArtifacts(catalog)) return { state: 'uncertain', reason: 'v2 catalog objects exist while migration is absent from the ledger' };
    return { state: 'pending', reason: 'only the pinned migration is pending; v1 and enrollment state are intact' };
  }
  if (candidateRows.length !== 1) return { state: 'uncertain', reason: 'candidate version is not recorded exactly once' };
  const row = candidateRows[0];
  if (row.filename !== spec.candidateFile) return { state: 'uncertain', reason: 'candidate version is recorded under a different filename' };
  const comparison = compareSqlStatements(candidateBytes, fs.readFileSync(path.join(directory, row.filename)), row.filename);
  if (!comparison.matches) return { state: 'uncertain', reason: comparison.reason };
  if (!catalogIsComplete(catalog)) return { state: 'uncertain', reason: 'recorded candidate SQL matches but v2 signatures, ACLs, dependencies, or enrollment protections differ' };
  return { state: 'already_applied_verified', reason: 'candidate history, ordered SQL statements, RPC catalog, and compatibility checks match' };
}

function baselineFields(catalog, remoteVersions) {
  return {
    remoteVersions,
    v1GetSourceHash: catalog.v1_get_source_hash,
    v1PrepareSourceHash: catalog.v1_prepare_source_hash,
    enrollmentRowCount: catalog.enrollment_row_count,
    enrollmentDigest: catalog.enrollment_digest,
    v2GetExists: catalog.v2_get_exists,
    v2PrepareExists: catalog.v2_prepare_exists
  };
}

function publish(result) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `release_state=${result.state}\n`, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## Cloud preparation release preflight\n\n- State: \`${result.state}\`\n- Package: \`${SPEC.package}\`\n- Version: \`${SPEC.candidateVersion}\`\n- Candidate SHA-256: \`${SPEC.candidateSha256}\`\n- Detail: ${String(result.reason || '').replace(/[\r\n]+/g, ' ')}\n\n`);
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
  const baseline = baselineFields(catalog, remoteVersions);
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
      || !same(snapshot.files, rows)) fail('private overlay or candidate changed after preparation');
  const currentVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  if (currentVersions.uncertain || !same(currentVersions, snapshot.baseline.remoteVersions)
      || currentVersions.includes(spec.candidateVersion) || currentVersions.includes(spec.previewOnlyVersion)) {
    fail(`production history changed or became uncertain before APPLY${currentVersions.uncertain ? `: ${currentVersions.uncertain}` : ''}`);
  }
  if (catalog.uncertain || v2HasArtifacts(catalog) || !v1IsPresent(catalog) || !catalog.dependencies_present || !enrollmentIsSafe(catalog)
      || !same(baselineFields(catalog, currentVersions), snapshot.baseline)) {
    fail(`catalog or enrollment state changed or became uncertain before APPLY${catalog.uncertain ? `: ${catalog.uncertain}` : ''}`);
  }
  return { state: 'pending', snapshotUnchanged: true, pending: [spec.candidateFile], baselineUnchanged: true };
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
  if (snapshot.schema !== 1 || snapshot.package !== spec.package || snapshot.state !== 'pending'
      || snapshot.expectedVersions !== expectedVersions || !snapshot.baseline || !Array.isArray(snapshot.baseline.remoteVersions)) {
    return publish({ state: 'uncertain', reason: 'pre-apply snapshot is invalid' });
  }
  const expectedRemoteVersions = [...snapshot.baseline.remoteVersions, spec.candidateVersion].sort();
  const compatibilityAfter = {
    v1GetSourceHash: catalog.v1_get_source_hash,
    v1PrepareSourceHash: catalog.v1_prepare_source_hash,
    enrollmentRowCount: catalog.enrollment_row_count,
    enrollmentDigest: catalog.enrollment_digest
  };
  const compatibilityBefore = {
    v1GetSourceHash: snapshot.baseline.v1GetSourceHash,
    v1PrepareSourceHash: snapshot.baseline.v1PrepareSourceHash,
    enrollmentRowCount: snapshot.baseline.enrollmentRowCount,
    enrollmentDigest: snapshot.baseline.enrollmentDigest
  };
  if (result.state !== 'already_applied_verified') return publish(result);
  if (!same(remoteVersions, expectedRemoteVersions)) {
    return publish({ state: 'uncertain', reason: 'post-apply remote migration set differs from the pre-apply snapshot' });
  }
  if (!same(compatibilityAfter, compatibilityBefore)) {
    return publish({ state: 'uncertain', reason: 'post-apply v1 compatibility or enrollment state differs from the pre-apply snapshot' });
  }
  return publish({ ...result, remoteCount: rows.length, candidate: spec.candidateFile, v1AndEnrollmentUnchanged: true });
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
  if (!same(migrations, [spec.candidateFile])) fail(`CLI dry-run migration set differs: ${migrations.join(',')}`);
  return { dryRunConfirmed: true, migrations, versions: [spec.candidateVersion] };
}

export function writeProof({ snapshotPath, dryRunPath, outputPath, expectedGitSha, runId, candidateBytes, spec = SPEC }) {
  assertCandidatePin(candidateBytes, spec);
  if (!/^[0-9a-f]{40}$/u.test(expectedGitSha || '') || !/^\d+$/u.test(String(runId || ''))) fail('proof requires the immutable main SHA and workflow run id');
  const snapshot = readSnapshot(snapshotPath);
  if (snapshot.package !== spec.package || snapshot.state !== 'pending' || snapshot.expectedVersions !== spec.expectedVersions) fail('proof can only be written for a pending DRY_RUN');
  const dryRunBytes = fs.readFileSync(dryRunPath);
  parseDryRunOutput(dryRunBytes.toString('utf8'), spec.expectedVersions, spec);
  const fingerprint = sha256(JSON.stringify(snapshot.baseline));
  const proof = { schema: 1, package: spec.package, mode: 'DRY_RUN', state: 'pending', expectedGitSha,
    runId: String(runId), expectedVersions: spec.expectedVersions, candidateFile: spec.candidateFile,
    candidateSha256: spec.candidateSha256, baselineFingerprint: fingerprint, dryRunSha256: sha256(dryRunBytes) };
  fs.writeFileSync(outputPath, `${JSON.stringify(proof)}\n`, { flag: 'wx', mode: 0o600 });
  return { proofWritten: true, package: spec.package, runId: String(runId), baselineFingerprint: fingerprint };
}

export function verifyProof({ proofPath, snapshotPath, expectedGitSha, expectedRunId, candidateBytes, spec = SPEC }) {
  assertCandidatePin(candidateBytes, spec);
  const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
  const snapshot = readSnapshot(snapshotPath);
  const expected = { schema: 1, package: spec.package, mode: 'DRY_RUN', state: 'pending', expectedGitSha,
    runId: String(expectedRunId), expectedVersions: spec.expectedVersions, candidateFile: spec.candidateFile,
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
    fail('usage: prepare|verify <fetched-dir> <snapshot> <migration-list> <catalog-csv> <expected-version>; verify-applied <fetched-dir> <snapshot> <migration-list> <catalog-csv> <expected-version>; verify-dry-run <output> <expected-version>; write-proof <snapshot> <dry-run-output> <proof-out> <main-sha>; verify-proof <proof> <snapshot> <main-sha> <prior-run-id>');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
