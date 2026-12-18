import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SPEC, parseDryRunOutput, prepare, validate, verify } from './loy-foundation-01-overlay.mjs';
import { SPEC as LOY_614_SPEC } from './loy-release-614-overlay.mjs';
import { SPEC as LOY_R2_SPEC } from './loy-fix-r2-overlay.mjs';
import { SPEC as POS_SYNC_SPEC } from './pos-sync-593-overlay.mjs';
import { assertCanonicalLedger } from './verify-canonical-migration-ledger.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const cliFetchBytes = sql => Buffer.concat([Buffer.from(sql), Buffer.from(';\n')]);
const expected = '20261218010000';
const candidateName = `${expected}_candidate.sql`;
const approvedCandidateName = `${expected}_loy_foundation_01_wallet_core_v1.sql`;
const baseName = '20260101000000_base.sql';
const remoteName = '20260102000000_remote.sql';
const excludedName = '20251231000000_excluded.sql';
const baseSql = 'select 1;';
const remoteSql = 'select 2;';
const excludedSql = 'select 0;';
const candidateSql = 'select 3;';
const rowsForIdentity = rows => [...rows].sort((a, b) => a.version.localeCompare(b.version));
const identityHash = rows => sha256(`${rowsForIdentity(rows).map(row => `${row.version}|${row.name}`).join('\n')}\n`);

function fixtureSpec(overrides = {}) {
  const historical = [
    { filename: baseName, version: '20260101000000', name: 'base', sha256: sha256(cliFetchBytes(baseSql)), storedSqlSha256: sha256(baseSql) },
    { filename: remoteName, version: '20260102000000', name: 'remote', sha256: sha256(cliFetchBytes(remoteSql)), storedSqlSha256: sha256(remoteSql) }
  ];
  return {
    count: 2,
    last: '20260102000000',
    versionHash: sha256('20260101000000\n20260102000000\n'),
    identityHash: identityHash(historical),
    remoteOnly: [{ version: '20260102000000', name: 'remote', sha256: sha256(remoteSql) }],
    excluded: { [excludedName]: 'git-blob-pinned' },
    candidates: { [candidateName]: sha256(candidateSql) },
    ...overrides
  };
}

function fixtureData(spec = fixtureSpec()) {
  const historical = [
    { filename: baseName, version: '20260101000000', name: 'base', sha256: sha256(cliFetchBytes(baseSql)), storedSqlSha256: sha256(baseSql) },
    { filename: remoteName, version: '20260102000000', name: 'remote', sha256: sha256(cliFetchBytes(remoteSql)), storedSqlSha256: sha256(remoteSql) }
  ];
  const canonical = [
    { filename: baseName, version: '20260101000000', name: 'base', sha256: sha256(baseSql) },
    { filename: excludedName, version: '20251231000000', name: 'excluded', sha256: sha256(excludedSql) },
    { filename: candidateName, version: expected, name: 'candidate', sha256: sha256(candidateSql) }
  ];
  return { historical, canonical, expected, spec, gitBlob: () => 'git-blob-pinned' };
}

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loy-foundation-01-overlay-'));
  const fetched = path.join(root, 'runner-temp', 'supabase', 'migrations');
  const canonical = path.join(root, 'repo', 'supabase', 'migrations');
  const snapshot = path.join(root, 'runner-temp', 'snapshot.private.json');
  fs.mkdirSync(fetched, { recursive: true });
  fs.mkdirSync(canonical, { recursive: true });
  process.env.RUNNER_TEMP = root;
  return { root, fetched, canonical, snapshot };
}

function writeFixtureFiles(paths) {
  fs.writeFileSync(path.join(paths.fetched, baseName), cliFetchBytes(baseSql));
  fs.writeFileSync(path.join(paths.fetched, remoteName), cliFetchBytes(remoteSql));
  fs.writeFileSync(path.join(paths.canonical, baseName), baseSql);
  fs.writeFileSync(path.join(paths.canonical, excludedName), excludedSql);
  fs.writeFileSync(path.join(paths.canonical, candidateName), candidateSql);
}

const validDryRun = () => [
  'DRY RUN: migrations will *not* be pushed to the database.',
  'Connecting to remote database...',
  'Would push these migrations:',
  'Finished supabase db push.',
  ` • ${candidateName}`,
  'A new version of Supabase CLI is available: v3.7.0 (currently installed v2.79.0)',
  'We recommend updating regularly for new features and bug fixes: https://supabase.com/docs/guides/cli/getting-started#updating-the-supabase-cli'
].join('\n');

test('pins current production ledger identity, remote-only SQL and exact LOY candidate', () => {
  assert.equal(SPEC.count, 395);
  assert.equal(SPEC.last, '20261217070147');
  assert.equal(SPEC.versionHash, 'abc41632b928af51c4213646414f8183004be951d6cdee2bf80806106f9096bc');
  assert.equal(SPEC.identityHash, 'e1a63bb780cd391b50cef35a3b2bb4beff583abad1c2f24c7d8ec09bb82ea0a1');
  assert.equal(SPEC.remoteOnly.length, 23);
  assert.equal(Object.keys(SPEC.excluded).length, 12);
  assert.equal(Object.keys(SPEC.candidates).join(','), '20261218010000_loy_foundation_01_wallet_core_v1.sql');

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  assert.equal(sha256(fs.readFileSync(path.join(root, 'supabase/migrations', approvedCandidateName))), SPEC.candidates[approvedCandidateName]);
  for (const [filename, expectedBlob] of Object.entries(SPEC.excluded)) {
    const actualBlob = execFileSync('git', ['-C', root, 'rev-parse', `HEAD:supabase/migrations/${filename}`], { encoding: 'utf8' }).trim();
    assert.equal(actualBlob, expectedBlob, `excluded Git blob changed: ${filename}`);
  }
  for (const row of SPEC.remoteOnly) assert.match(row.sha256, /^[0-9a-f]{64}$/);
});

test('accepts only the pinned remote baseline and one candidate', () => {
  const args = fixtureData();
  assert.deepEqual(validate(args), [candidateName]);
  assert.throws(() => validate({ ...args, expected: 'NONE' }), /expected_versions/);
  assert.throws(() => validate({ ...args, expected: `${expected},20261219000000` }), /expected_versions/);
});

test('rejects a remote version added or missing, including same-count substitution', () => {
  const args = fixtureData();
  const extra = { filename: '20260103000000_extra.sql', version: '20260103000000', name: 'extra', sha256: sha256('select 4;') };
  assert.throws(() => validate({ ...args, historical: [...args.historical, extra] }), /remote ledger version\/name identity changed/);
  assert.throws(() => validate({ ...args, historical: args.historical.slice(0, 1) }), /remote ledger version\/name identity changed/);
  const changed = args.historical.map(row => ({ ...row }));
  changed[1] = { ...changed[1], version: '20260103000000' };
  assert.throws(() => validate({ ...args, historical: changed }), /remote ledger version\/name identity changed/);
});

test('rejects changed names and altered recovered SQL even with stable version numbers', () => {
  const args = fixtureData();
  const wrongName = args.historical.map(row => ({ ...row }));
  wrongName[1].name = 'different';
  assert.throws(() => validate({ ...args, historical: wrongName }), /remote ledger version\/name identity changed/);
  const changedSql = args.historical.map(row => ({ ...row }));
  changedSql[1].storedSqlSha256 = sha256('altered remote SQL');
  assert.throws(() => validate({ ...args, historical: changedSql }), /remote-only version\/name\/SQL identity changed/);
});

test('matches CLI v2.79 serialization by removing only the required final semicolon and newline', () => {
  const paths = tempDirs();
  try {
    writeFixtureFiles(paths);
    const fetchedBytes = fs.readFileSync(path.join(paths.fetched, remoteName));
    assert.equal(fetchedBytes.toString(), 'select 2;;\n');
    assert.equal(sha256(fetchedBytes.subarray(0, -2)), sha256(remoteSql));
    assert.deepEqual(prepare(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned').pending, [candidateName]);
    const snapshot = JSON.parse(fs.readFileSync(paths.snapshot, 'utf8'));
    assert.equal(snapshot.files.find(row => row.filename === remoteName).sha256, sha256(fetchedBytes));
    assert.equal(Object.hasOwn(snapshot.files.find(row => row.filename === remoteName), 'storedSqlSha256'), false);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('rejects missing or altered CLI suffixes, extra bytes, and changed original SQL bytes', () => {
  const invalidFetches = [
    { label: 'missing CLI suffix', bytes: Buffer.from(remoteSql), error: /CLI fetch terminator/ },
    { label: 'altered CLI suffix', bytes: Buffer.from(`${remoteSql};\r\n`), error: /CLI fetch terminator/ },
    { label: 'extra trailing bytes', bytes: Buffer.from(`${remoteSql};\n `), error: /CLI fetch terminator/ },
    { label: 'extra serialized content', bytes: Buffer.from(`${remoteSql} extra;\n`), error: /remote-only version\/name\/SQL identity changed/ },
    { label: 'changed original SQL byte', bytes: cliFetchBytes(remoteSql.replace('2', '9')), error: /remote-only version\/name\/SQL identity changed/ },
    { label: 'additional terminator', bytes: Buffer.from(`${remoteSql};;\n`), error: /remote-only version\/name\/SQL identity changed/ }
  ];
  for (const item of invalidFetches) {
    const paths = tempDirs();
    try {
      writeFixtureFiles(paths);
      fs.writeFileSync(path.join(paths.fetched, remoteName), item.bytes);
      assert.throws(
        () => prepare(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'),
        item.error,
        item.label
      );
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }
});

test('rejects a modified candidate and any additional local pending migration', () => {
  const args = fixtureData();
  const changedCandidate = args.canonical.map(row => row.filename === candidateName ? { ...row, sha256: sha256('select changed;') } : row);
  assert.throws(() => validate({ ...args, canonical: changedCandidate }), /candidate SQL hash mismatch/);
  const extra = { filename: '20261219000000_unrelated.sql', version: '20261219000000', name: 'unrelated', sha256: sha256('select 9;') };
  assert.throws(() => validate({ ...args, canonical: [...args.canonical, extra] }), /canonical pending\/excluded migration set changed/);
});

test('rejects local historical exclusions whose Git blob identity changed', () => {
  const args = fixtureData();
  assert.throws(() => validate({ ...args, gitBlob: () => 'different-git-blob' }), /excluded migration Git identity changed/);
});

test('rejects duplicate migration versions in either inventory', () => {
  const args = fixtureData();
  assert.throws(() => validate({ ...args, historical: [...args.historical, { ...args.historical[0] }] }), /duplicate remote migration version/);
  assert.throws(() => validate({ ...args, canonical: [...args.canonical, { ...args.canonical[1], filename: '20251231000000_duplicate.sql' }] }), /duplicate canonical migration version/);
});

test('rejects unexpected files, directories, and symlinked migrations', () => {
  const invalid = tempDirs();
  try {
    writeFixtureFiles(invalid);
    fs.writeFileSync(path.join(invalid.fetched, 'not-a-migration.sql'), 'select 5;');
    assert.throws(() => prepare(invalid.fetched, invalid.canonical, invalid.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /invalid migration filename/);
  } finally { fs.rmSync(invalid.root, { recursive: true, force: true }); }

  const nonRegular = tempDirs();
  try {
    writeFixtureFiles(nonRegular);
    fs.mkdirSync(path.join(nonRegular.fetched, '20260103000000_folder.sql'));
    assert.throws(() => prepare(nonRegular.fetched, nonRegular.canonical, nonRegular.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /invalid migration entry/);
  } finally { fs.rmSync(nonRegular.root, { recursive: true, force: true }); }

  const linked = tempDirs();
  try {
    writeFixtureFiles(linked);
    fs.symlinkSync(path.join(linked.fetched, baseName), path.join(linked.fetched, '20260103000000_link.sql'));
    assert.throws(() => prepare(linked.fetched, linked.canonical, linked.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /invalid migration entry/);
  } finally { fs.rmSync(linked.root, { recursive: true, force: true }); }
});

test('rejects fetched paths outside the private runner and a symlinked directory', () => {
  const paths = tempDirs();
  try {
    writeFixtureFiles(paths);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'loy-foundation-01-outside-'));
    assert.throws(() => prepare(outside, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /outside RUNNER_TEMP/);
    fs.rmSync(outside, { recursive: true, force: true });
    const symlink = path.join(paths.root, 'linked-migrations');
    fs.symlinkSync(paths.fetched, symlink, 'dir');
    assert.throws(() => prepare(symlink, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /real directory/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('prepares an isolated overlay and detects any snapshot or candidate change before APPLY', () => {
  const paths = tempDirs();
  try {
    writeFixtureFiles(paths);
    const canonicalBefore = fs.readdirSync(paths.canonical).sort();
    assert.deepEqual(prepare(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), {
      remoteCount: 2,
      overlayCount: 3,
      remoteVersionHash: fixtureSpec().versionHash,
      remoteIdentityHash: fixtureSpec().identityHash,
      remoteOnlyCount: 1,
      pending: [candidateName]
    });
    assert.deepEqual(fs.readdirSync(paths.canonical).sort(), canonicalBefore);
    assert.equal(fs.statSync(paths.snapshot).mode & 0o777, 0o400);
    assert.equal(verify(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned').snapshotUnchanged, true);
    fs.writeFileSync(path.join(paths.fetched, candidateName), 'select tampered;');
    assert.throws(() => verify(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /private overlay changed after prepare/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('requires the CLI dry-run to list exactly the approved migration', () => {
  const spec = fixtureSpec();
  assert.deepEqual(parseDryRunOutput(validDryRun(), expected, spec), {
    dryRunConfirmed: true,
    versions: [expected],
    migrations: [candidateName]
  });
  assert.throws(() => parseDryRunOutput(validDryRun().replace(` • ${candidateName}\n`, ''), expected, spec), /migration set differs/);
  assert.throws(() => parseDryRunOutput(validDryRun().replace(` • ${candidateName}`, ` • ${candidateName}\n • 20261219000000_extra.sql`), expected, spec), /migration set differs/);
  assert.throws(() => parseDryRunOutput(validDryRun().replace('Finished supabase db push.', ''), expected, spec), /did not finish cleanly/);
  assert.throws(() => parseDryRunOutput(validDryRun(), '20261218000000', spec), /expected_versions/);
});

test('preserves the pinned specifications and pending sets of previous overlays', () => {
  assert.equal(POS_SYNC_SPEC.count, 366);
  assert.equal(LOY_614_SPEC.count, 372);
  assert.equal(LOY_R2_SPEC.count, 380);
  assert.equal(Object.keys(LOY_R2_SPEC.candidates).join(','), '20261203213000_loy_fix_r2_financial_legacy_compat.sql');
  const local = ['20260101000000', expected].sort();
  assert.deepEqual(assertCanonicalLedger({ local, remote: ['20260101000000'], expected: [expected] }), {
    pending: [expected], remoteOnly: []
  });
});

test('the canonical workflow exposes only the fixed production package controls and cleans its private tree', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/supabase-production-migrations.yml'), 'utf8');
  assert.match(workflow, /loy_foundation_01/);
  assert.match(workflow, /loy-foundation-01-overlay\.mjs[\s\S]*?prepare/);
  assert.equal((workflow.match(/verify-dry-run/g) || []).length, 2);
  assert.ok(workflow.includes('supabase migration fetch --linked > "${release_root}/fetch.private.log" 2>&1'));
  assert.match(workflow, /loy-foundation-01\."\* \]\]; then[\s\S]*?rm -rf/);
  assert.match(workflow, /group: supabase-production-migrations/);
  assert.match(workflow, /environment: production/);
});
