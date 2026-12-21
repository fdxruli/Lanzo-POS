import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remoteVersionsFromList } from './verify-canonical-migration-ledger.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`ECOM_FREE_LOCAL_720_OVERLAY: ${message}`); };
const MIGRATION_FILE = /^(\d{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const CATALOG_COLUMNS = [
  'table_exists', 'enabled_function_exists', 'projection_function_exists', 'linked_function_exists',
  'public_rpc_exists', 'private_helper_name_exists', 'public_rpc_name_exists', 'begin_patch',
  'guard_projection_patch', 'guard_fulfillment_patch', 'snapshot_patch', 'table_rls_enabled',
  'table_is_ordinary', 'table_acl_closed', 'rpc_acl_matches', 'rpc_security_definer',
  'rpc_search_path_empty', 'private_helpers_acl_closed', 'private_helpers_security_match'
];

export const SPEC = Object.freeze({
  candidateCommit: '367357bbe7dde52705b50c132e75da3a9e3aa8ca',
  candidateRef: 'refs/remotes/origin/pr/720/head',
  candidatePath: 'supabase/migrations/20261221120000_ecommerce_free_local_confirmation.sql',
  candidateFile: '20261221120000_ecommerce_free_local_confirmation.sql',
  candidateVersion: '20261221120000',
  candidateSha256: '77be3fca1c40b839765068aeb2863392e72fa2217c18b59cfc0ec0cccfbd7855',
  expectedVersions: '20261221120000',
  previewOnlyVersion: '20261008180000'
});

const versionOf = filename => filename.match(MIGRATION_FILE)?.[1];

export function assertCandidatePin({ bytes, observedCommit, spec = SPEC }) {
  if (observedCommit !== spec.candidateCommit) {
    fail(`PR #720 candidate changed: expected ${spec.candidateCommit}, observed ${observedCommit || 'missing'}`);
  }
  if (!Buffer.isBuffer(bytes) || sha256(bytes) !== spec.candidateSha256) {
    fail(`pinned candidate SHA-256 mismatch: ${spec.candidateFile}`);
  }
  return bytes;
}

function pinnedCandidateFromGit(gitRoot, spec = SPEC) {
  let observedCommit;
  try {
    observedCommit = execFileSync('git', ['-C', gitRoot, 'rev-parse', '--verify', spec.candidateRef], { encoding: 'utf8' }).trim();
  } catch {
    fail('the pinned PR #720 head is unavailable');
  }
  let bytes;
  try {
    bytes = execFileSync('git', ['-C', gitRoot, 'show', `${spec.candidateCommit}:${spec.candidatePath}`]);
  } catch {
    fail('the pinned PR #720 commit or migration file is unavailable');
  }
  return assertCandidatePin({ bytes, observedCommit, spec });
}

function assertRunnerDirectory(directory, label, allowRunnerRoot = false) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} must be a real directory`);
  const real = fs.realpathSync(directory);
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) fail('RUNNER_TEMP is required for the private release overlay');
  const rootStat = fs.lstatSync(runnerTemp);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('RUNNER_TEMP must be a real directory');
  const runnerRoot = fs.realpathSync(runnerTemp);
  const relative = path.relative(runnerRoot, real);
  if ((!allowRunnerRoot && relative === '') || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail(`${label} must be inside RUNNER_TEMP`);
  }
  return real;
}

function assertSnapshotPath(snapshotPath, fetchedDirectory) {
  const parent = path.dirname(snapshotPath);
  const parentReal = assertRunnerDirectory(parent, 'snapshot parent', true);
  const snapshotReal = path.join(parentReal, path.basename(snapshotPath));
  const relative = path.relative(fetchedDirectory, snapshotReal);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    fail('snapshot must be outside the fetched migration directory');
  }
  if (fs.existsSync(snapshotPath)) {
    const stat = fs.lstatSync(snapshotPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('snapshot path must be a regular file');
  }
}

function inventory(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    if (!entry.isFile() || entry.isSymbolicLink() || !MIGRATION_FILE.test(entry.name)) {
      fail(`invalid fetched migration entry: ${entry.name}`);
    }
    const filename = entry.name;
    const bytes = fs.readFileSync(path.join(directory, filename));
    return { filename, version: versionOf(filename), sha256: sha256(bytes) };
  }).sort((left, right) => left.version.localeCompare(right.version));
}

function trimStatementBoundary(value) {
  return value.replace(/^[\t\n\v\f\r ]+/, '').replace(/[\t\n\v\f\r ]+$/, '');
}

function hasEscapeStringPrefix(source, quoteIndex) {
  const before = source[quoteIndex - 1];
  const isIdentifier = value => value !== undefined && /[A-Za-z0-9_$]/u.test(value);
  if ((before === 'e' || before === 'E') && !isIdentifier(source[quoteIndex - 2])) return true;
  return before === '&'
    && (source[quoteIndex - 2] === 'u' || source[quoteIndex - 2] === 'U')
    && !isIdentifier(source[quoteIndex - 3]);
}

/**
 * Split SQL at top-level semicolons. Quoted strings, identifiers, comments,
 * and dollar-quoted procedure bodies stay intact. Only whitespace surrounding
 * statement boundaries is trimmed; statement contents are returned verbatim.
 */
export function parseSqlStatements(source) {
  if (typeof source !== 'string') fail('SQL statement parser requires text');
  if (source.includes('\0')) fail('SQL statement parser does not accept NUL bytes');

  const statements = [];
  let start = 0;
  let index = 0;
  let mode = 'normal';
  let dollarTag = '';
  let blockDepth = 0;
  let escapeString = false;

  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];

    if (mode === 'single-quoted string') {
      if (current === "'" && next === "'") {
        index += 2;
        continue;
      }
      if (current === '\\' && escapeString) {
        index += Math.min(2, source.length - index);
        continue;
      }
      if (current === "'") mode = 'normal';
      index += 1;
      continue;
    }
    if (mode === 'double-quoted identifier') {
      if (current === '"' && next === '"') {
        index += 2;
        continue;
      }
      if (current === '"') mode = 'normal';
      index += 1;
      continue;
    }
    if (mode === 'line comment') {
      if (current === '\n') mode = 'normal';
      index += 1;
      continue;
    }
    if (mode === 'block comment') {
      if (current === '/' && next === '*') {
        blockDepth += 1;
        index += 2;
        continue;
      }
      if (current === '*' && next === '/') {
        blockDepth -= 1;
        index += 2;
        if (blockDepth === 0) mode = 'normal';
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === 'dollar-quoted string') {
      if (source.startsWith(dollarTag, index)) {
        index += dollarTag.length;
        mode = 'normal';
        continue;
      }
      index += 1;
      continue;
    }

    if (current === '-' && next === '-') {
      mode = 'line comment';
      index += 2;
      continue;
    }
    if (current === '/' && next === '*') {
      mode = 'block comment';
      blockDepth = 1;
      index += 2;
      continue;
    }
    if (current === "'") {
      mode = 'single-quoted string';
      escapeString = hasEscapeStringPrefix(source, index);
      index += 1;
      continue;
    }
    if (current === '"') {
      mode = 'double-quoted identifier';
      index += 1;
      continue;
    }
    if (current === '$') {
      const match = source.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u);
      if (match) {
        dollarTag = match[0];
        mode = 'dollar-quoted string';
        index += dollarTag.length;
        continue;
      }
    }
    if (current === ';') {
      const statement = trimStatementBoundary(source.slice(start, index));
      if (statement) statements.push(statement);
      start = index + 1;
    }
    index += 1;
  }

  if (mode !== 'normal' && mode !== 'line comment') {
    fail(`SQL statement parser found an unterminated ${mode}`);
  }
  const trailing = trimStatementBoundary(source.slice(start));
  if (trailing) statements.push(trailing);
  return statements;
}

function decodeSqlBytes(bytes, filename) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail(`recorded SQL is not valid UTF-8: ${filename}`);
  return text;
}

function compareSqlStatements(candidateBytes, fetchedBytes, filename) {
  const candidateStatements = parseSqlStatements(decodeSqlBytes(candidateBytes, filename));
  const fetchedStatements = parseSqlStatements(decodeSqlBytes(fetchedBytes, filename));
  if (candidateStatements.length !== fetchedStatements.length) {
    return { matches: false, reason: 'recorded candidate SQL statement count differs from the pinned file' };
  }
  const differentIndex = candidateStatements.findIndex((statement, index) => statement !== fetchedStatements[index]);
  if (differentIndex >= 0) {
    return { matches: false, reason: `recorded candidate SQL statement ${differentIndex + 1} differs from the pinned file` };
  }
  return { matches: true };
}

function readRemoteVersions(output) {
  try {
    return remoteVersionsFromList(output);
  } catch (error) {
    return { uncertain: error instanceof Error ? error.message : String(error) };
  }
}

export function parseCatalogProbeOutput(output) {
  const lines = String(output).replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
  const headers = lines.map(line => line.split(',').map(value => value.trim().replace(/^"|"$/g, '')));
  const indexes = headers.map((columns, index) => same(columns, CATALOG_COLUMNS) ? index : -1).filter(index => index >= 0);
  if (indexes.length !== 1) return { uncertain: 'catalog probe CSV header is missing or ambiguous' };
  const rows = lines.slice(indexes[0] + 1).filter(line => !/^\(\d+ rows?\)$/.test(line));
  if (rows.length !== 1) return { uncertain: 'catalog probe did not return exactly one row' };
  const values = rows[0].split(',').map(value => value.trim().replace(/^"|"$/g, '').toLowerCase());
  if (values.length !== CATALOG_COLUMNS.length || values.some(value => !['true', 'false', 't', 'f'].includes(value))) {
    return { uncertain: 'catalog probe row is not a complete set of booleans' };
  }
  return Object.fromEntries(CATALOG_COLUMNS.map((column, index) => [column, values[index] === 'true' || values[index] === 't']));
}

function catalogHasArtifacts(catalog) {
  if (catalog.uncertain) return true;
  return [
    'table_exists', 'enabled_function_exists', 'projection_function_exists', 'linked_function_exists',
    'public_rpc_exists', 'private_helper_name_exists', 'public_rpc_name_exists', 'begin_patch',
    'guard_projection_patch', 'guard_fulfillment_patch', 'snapshot_patch', 'table_rls_enabled', 'table_is_ordinary'
  ].some(key => catalog[key] === true);
}

function catalogIsComplete(catalog) {
  return !catalog.uncertain && CATALOG_COLUMNS.every(key => catalog[key] === true);
}

function classifyFetchedHistory({ directory, rows, remoteVersions, catalog, candidateBytes, spec }) {
  if (remoteVersions.uncertain) return { state: 'uncertain', reason: remoteVersions.uncertain };
  if (catalog.uncertain) return { state: 'uncertain', reason: catalog.uncertain };
  const fetchedVersions = rows.map(row => row.version);
  if (new Set(fetchedVersions).size !== fetchedVersions.length) {
    return { state: 'uncertain', reason: 'fetched migration history contains duplicate versions' };
  }
  if (!same(fetchedVersions, remoteVersions)) {
    return { state: 'uncertain', reason: 'migration fetch and migration list disagree' };
  }
  if (remoteVersions.includes(spec.previewOnlyVersion)) {
    return { state: 'uncertain', reason: `Preview-only migration ${spec.previewOnlyVersion} appeared in production history` };
  }
  const candidateRows = rows.filter(row => row.version === spec.candidateVersion);
  if (candidateRows.length === 0) {
    return catalogHasArtifacts(catalog)
      ? { state: 'uncertain', reason: 'candidate history is absent but catalog objects or function patches are present' }
      : { state: 'pending', reason: 'candidate version and all candidate catalog effects are absent' };
  }
  if (candidateRows.length !== 1) {
    return { state: 'uncertain', reason: 'candidate version is not recorded exactly once' };
  }
  const existing = candidateRows[0];
  if (existing.filename !== spec.candidateFile) {
    return { state: 'uncertain', reason: 'candidate version is recorded under a different migration name' };
  }
  try {
    const comparison = compareSqlStatements(candidateBytes, fs.readFileSync(path.join(directory, existing.filename)), existing.filename);
    if (!comparison.matches) return { state: 'uncertain', reason: comparison.reason };
    if (!catalogIsComplete(catalog)) {
      return { state: 'uncertain', reason: 'recorded candidate SQL statements match but catalog objects, function patches, or ACLs do not' };
    }
  } catch (error) {
    return { state: 'uncertain', reason: error instanceof Error ? error.message : String(error) };
  }
  return { state: 'already_applied_verified', reason: 'remote ledger and fetched SQL match the pinned candidate' };
}

function assertExpected(expectedVersions, spec = SPEC) {
  if (expectedVersions !== spec.expectedVersions || spec.expectedVersions !== spec.candidateVersion) {
    fail(`expected_versions must equal ${spec.candidateVersion}`);
  }
}

function publishState(result) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `release_state=${result.state}\n`, { mode: 0o600 });
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const reason = String(result.reason || '').replace(/[\r\n]+/g, ' ');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## Free Local release preflight\n\n- State: \`${result.state}\`\n- Version: \`${SPEC.candidateVersion}\`\n- Candidate SHA-256: \`${SPEC.candidateSha256}\`\n- Detail: ${reason}\n\n`);
  }
  return result;
}

export function prepare({ fetchedDirectory, snapshotPath, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin({ bytes: candidateBytes, observedCommit: spec.candidateCommit, spec });
  const fetched = assertRunnerDirectory(fetchedDirectory, 'private overlay directory');
  assertSnapshotPath(snapshotPath, fetched);
  const rows = inventory(fetched);
  const remoteVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  const result = classifyFetchedHistory({ directory: fetched, rows, remoteVersions, catalog, candidateBytes, spec });
  if (result.state === 'uncertain') return publishState(result);

  const baselineVersions = remoteVersions;
  if (result.state === 'pending') {
    const target = path.join(fetched, spec.candidateFile);
    if (fs.existsSync(target)) return publishState({ state: 'uncertain', reason: 'candidate file already exists without a matching remote history row' });
    fs.writeFileSync(target, candidateBytes, { flag: 'wx', mode: 0o600 });
  }
  const overlayRows = inventory(fetched);
  if (result.state === 'pending') {
    const candidate = overlayRows.find(row => row.filename === spec.candidateFile);
    if (!candidate || candidate.sha256 !== spec.candidateSha256 || overlayRows.length !== rows.length + 1) {
      return publishState({ state: 'uncertain', reason: 'private overlay did not contain exactly the pinned candidate' });
    }
  } else if (!same(overlayRows, rows)) {
    return publishState({ state: 'uncertain', reason: 'already-applied preflight altered fetched history' });
  }

  const snapshot = {
    schema: 1,
    state: result.state,
    expectedVersions,
    fetchedDirectory: fetched,
    candidateCommit: spec.candidateCommit,
    candidateSha256: spec.candidateSha256,
    remoteVersions: baselineVersions,
    files: overlayRows
  };
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o400 });
  return publishState({ ...result, remoteCount: rows.length, overlayCount: overlayRows.length });
}

export function verifyPending({ fetchedDirectory, snapshotPath, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin({ bytes: candidateBytes, observedCommit: spec.candidateCommit, spec });
  const fetched = assertRunnerDirectory(fetchedDirectory, 'private overlay directory');
  assertSnapshotPath(snapshotPath, fetched);
  const stat = fs.lstatSync(snapshotPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('snapshot must be a regular file');
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const overlayRows = inventory(fetched);
  if (snapshot.schema !== 1 || snapshot.state !== 'pending' || snapshot.expectedVersions !== expectedVersions
      || snapshot.fetchedDirectory !== fetched || snapshot.candidateCommit !== spec.candidateCommit
      || snapshot.candidateSha256 !== spec.candidateSha256 || !same(snapshot.files, overlayRows)) {
    fail('private overlay or pinned candidate changed after preparation');
  }
  const candidate = overlayRows.find(row => row.filename === spec.candidateFile);
  if (!candidate || candidate.sha256 !== spec.candidateSha256) fail('private candidate hash mismatch');
  const current = readRemoteVersions(migrationListOutput);
  if (current.uncertain || !same(current, snapshot.remoteVersions)
      || current.includes(spec.candidateVersion) || current.includes(spec.previewOnlyVersion)) {
    fail(`production history changed or became uncertain before APPLY${current.uncertain ? `: ${current.uncertain}` : ''}`);
  }
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  if (catalog.uncertain || catalogHasArtifacts(catalog)) {
    fail(`candidate catalog state changed or became uncertain before APPLY${catalog.uncertain ? `: ${catalog.uncertain}` : ''}`);
  }
  return { state: 'pending', snapshotUnchanged: true, remoteCount: current.length, pending: [spec.candidateFile] };
}

export function verifyApplied({ fetchedDirectory, migrationListOutput, catalogProbeOutput, expectedVersions, candidateBytes, spec = SPEC }) {
  assertExpected(expectedVersions, spec);
  assertCandidatePin({ bytes: candidateBytes, observedCommit: spec.candidateCommit, spec });
  const fetched = assertRunnerDirectory(fetchedDirectory, 'verification migration directory');
  const rows = inventory(fetched);
  const remoteVersions = readRemoteVersions(migrationListOutput);
  const catalog = parseCatalogProbeOutput(catalogProbeOutput);
  const result = classifyFetchedHistory({ directory: fetched, rows, remoteVersions, catalog, candidateBytes, spec });
  if (result.state !== 'already_applied_verified') {
    return publishState({ state: 'uncertain', reason: result.reason || 'candidate is not present and verified after APPLY' });
  }
  return publishState({ ...result, remoteCount: rows.length, candidate: spec.candidateFile });
}

export function parseDryRunOutput(output, expectedVersions = SPEC.expectedVersions, spec = SPEC) {
  assertExpected(expectedVersions, spec);
  const lines = String(output).replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '').split('\n').map(line => line.trim());
  const marker = 'DRY RUN: migrations will *not* be pushed to the database.';
  const heading = 'Would push these migrations:';
  const markerIndexes = lines.map((line, index) => line === marker ? index : -1).filter(index => index >= 0);
  const headingIndexes = lines.map((line, index) => line === heading ? index : -1).filter(index => index >= 0);
  const finishIndexes = lines.map((line, index) => line === 'Finished supabase db push.' ? index : -1).filter(index => index >= 0);
  if (markerIndexes.length !== 1 || headingIndexes.length !== 1 || finishIndexes.length !== 1
      || markerIndexes[0] >= headingIndexes[0] || finishIndexes[0] <= headingIndexes[0]) {
    fail('CLI dry-run did not finish with one unambiguous migration section');
  }
  const migrations = [];
  for (const line of lines.slice(headingIndexes[0] + 1)) {
    if (!line || line === 'Finished supabase db push.'
        || line.startsWith('A new version of Supabase CLI is available:')
        || line.startsWith('We recommend updating regularly for new features and bug fixes:')) continue;
    if (!line.startsWith('•')) fail(`unexpected CLI output around migration rows: ${line}`);
    const match = line.match(/^•\s+(\d{14}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql)$/);
    if (!match) fail(`unparseable CLI migration row: ${line}`);
    migrations.push(match[1]);
  }
  const exact = [spec.candidateFile];
  const allBullets = lines.filter(line => line.startsWith('•') && /\.sql(?:\s|$)/.test(line));
  if (!same(migrations, exact) || !same(allBullets, [`• ${spec.candidateFile}`])) {
    fail(`CLI dry-run migration set differs: ${migrations.join(',')}`);
  }
  return { dryRunConfirmed: true, versions: [spec.candidateVersion], migrations };
}

export function verifyDryRunFile(outputPath, expectedVersions = SPEC.expectedVersions, spec = SPEC) {
  const stat = fs.lstatSync(outputPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('CLI dry-run output must be a regular file');
  return parseDryRunOutput(fs.readFileSync(outputPath, 'utf8'), expectedVersions, spec);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  const bytes = () => pinnedCandidateFromGit(process.env.GITHUB_WORKSPACE || process.cwd());
  let result;
  if (command === 'prepare' && args.length === 5) {
    result = prepare({ fetchedDirectory: args[0], snapshotPath: args[1], migrationListOutput: fs.readFileSync(args[2], 'utf8'), catalogProbeOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: bytes() });
  } else if (command === 'verify' && args.length === 5) {
    result = verifyPending({ fetchedDirectory: args[0], snapshotPath: args[1], migrationListOutput: fs.readFileSync(args[2], 'utf8'), catalogProbeOutput: fs.readFileSync(args[3], 'utf8'), expectedVersions: args[4], candidateBytes: bytes() });
  } else if (command === 'verify-applied' && args.length === 4) {
    result = verifyApplied({ fetchedDirectory: args[0], migrationListOutput: fs.readFileSync(args[1], 'utf8'), catalogProbeOutput: fs.readFileSync(args[2], 'utf8'), expectedVersions: args[3], candidateBytes: bytes() });
    if (result.state !== 'already_applied_verified') process.exitCode = 2;
  } else if (command === 'verify-dry-run' && args.length === 2) {
    result = verifyDryRunFile(args[0], args[1]);
  } else {
    fail('usage: prepare|verify <fetched-dir> <snapshot> <migration-list> <catalog-csv> <expected-version>; verify-applied <fetched-dir> <migration-list> <catalog-csv> <expected-version>; verify-dry-run <output> <expected-version>');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
