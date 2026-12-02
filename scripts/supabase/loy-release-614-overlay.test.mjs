import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  parseDryRunOutput,
  prepare,
  SPEC,
  validate,
  verify
} from './loy-release-614-overlay.mjs';
import { SPEC as POS_SYNC_SPEC } from './pos-sync-593-overlay.mjs';
import { assertCanonicalLedger } from './verify-canonical-migration-ledger.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const oldVersion = '20260101000000';
const remoteOnlyVersion = '20260102000000';
const candidateVersion = '20260103000000';
const oldName = `${oldVersion}_old.sql`;
const remoteOnlyName = `${remoteOnlyVersion}_remote.sql`;
const excludedName = '20251231000000_excluded.sql';
const candidateName = `${candidateVersion}_candidate.sql`;
const candidateSql = 'select 3;';
const excludedSql = 'select 0;';
const expected = candidateVersion;

function fixtureSpec(overrides = {}) {
  const base = {
    count: 2,
    last: remoteOnlyVersion,
    versionHash: sha256(`${oldVersion}\n${remoteOnlyVersion}\n`),
    remoteOnly: [{ version: remoteOnlyVersion, name: 'remote' }],
    excluded: { [excludedName]: 'git-blob-pinned' },
    candidates: { [candidateName]: sha256(candidateSql) }
  };
  return { ...base, ...overrides };
}

function fixtureData(spec = fixtureSpec()) {
  const historical = [
    { filename: oldName, name: 'old', version: oldVersion, sha256: sha256('select 1;') },
    { filename: remoteOnlyName, name: 'remote', version: remoteOnlyVersion, sha256: sha256('select 2;') }
  ];
  const canonical = [
    { filename: oldName, name: 'old', version: oldVersion, sha256: sha256('select 1;') },
    { filename: excludedName, name: 'excluded', version: excludedName.slice(0, 14), sha256: sha256(excludedSql) },
    { filename: candidateName, name: 'candidate', version: candidateVersion, sha256: sha256(candidateSql) }
  ];
  return { spec, historical, canonical, expected, gitBlob: () => 'git-blob-pinned' };
}

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loy614-overlay-test-'));
  const fetched = path.join(root, 'runner-temp', 'supabase', 'migrations');
  const canonical = path.join(root, 'repo', 'supabase', 'migrations');
  const snapshot = path.join(root, 'runner-temp', 'snapshot.private.json');
  fs.mkdirSync(fetched, { recursive: true });
  fs.mkdirSync(canonical, { recursive: true });
  return { root, fetched, canonical, snapshot };
}

function writeFixtureFiles(paths) {
  fs.writeFileSync(path.join(paths.fetched, oldName), 'select 1;');
  fs.writeFileSync(path.join(paths.fetched, remoteOnlyName), 'select 2;');
  fs.writeFileSync(path.join(paths.canonical, oldName), 'select 1;');
  fs.writeFileSync(path.join(paths.canonical, excludedName), excludedSql);
  fs.writeFileSync(path.join(paths.canonical, candidateName), candidateSql);
}

// Merged stdout/stderr fixture captured from the failed production DRY_RUN
// (CLI 2.79.0); Finished precedes the migration rows in the observed output.
const validDryRun = spec => {
  const filenames = Object.keys(spec.candidates).sort((a, b) => a.localeCompare(b));
  return [
    'DRY RUN: migrations will *not* be pushed to the database.',
    'Connecting to remote database...',
    'Would push these migrations:',
    'Finished supabase db push.',
    ...filenames.map(filename => ` • ${filename}`),
    'A new version of Supabase CLI is available: v3.5.0 (currently installed v2.79.0)',
    'We recommend updating regularly for new features and bug fixes: https://supabase.com/docs/guides/cli/getting-started#updating-the-supabase-cli'
  ].join('\n');
};

test('pins the live version baseline and compares the complete remote-only set with pos_sync_593', () => {
  assert.equal(SPEC.count, 372);
  assert.equal(SPEC.last, '20261127054627');
  assert.equal(SPEC.versionHash, '7f8df6861cabce3ab74538a5f40aa91590fe2199ed063533a301d119b05c72a4');
  assert.deepEqual(SPEC.remoteOnly.map(row => row.version), POS_SYNC_SPEC.remoteOnly);
  assert.deepEqual(Object.keys(SPEC.excluded).sort(), Object.keys(POS_SYNC_SPEC.excluded).sort());
  for (const [name, hash] of Object.entries(SPEC.excluded)) assert.equal(hash, POS_SYNC_SPEC.excluded[name]);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  for (const [name, expectedHash] of Object.entries(SPEC.candidates)) {
    assert.equal(sha256(fs.readFileSync(path.join(repoRoot, 'supabase/migrations', name))), expectedHash);
  }
});

test('accepts only the exact expected versions and exact local-only set', () => {
  const args = fixtureData();
  assert.deepEqual(validate(args), [candidateName]);
  assert.throws(() => validate({ ...args, expected: 'NONE' }), /expected_versions/);
  assert.throws(() => validate({ ...args, expected: `${expected},20260104000000` }), /expected_versions/);
  assert.throws(() => validate({ ...args, canonical: [...args.canonical, {
    filename: '20260104000000_unrelated.sql', name: 'unrelated', version: '20260104000000', sha256: sha256('select 4;')
  }] }), /canonical pending\/excluded set changed/);
});

test('rejects a missing remote baseline version or a changed version with the same count', () => {
  const args = fixtureData();
  assert.throws(() => validate({ ...args, historical: args.historical.slice(0, 1) }), /remote ledger version baseline changed/);
  const changed = args.historical.map(row => ({ ...row }));
  changed[0].version = '20260101000001';
  assert.throws(() => validate({ ...args, historical: changed }), /remote ledger version baseline changed/);
});

test('rejects an unexpected remote-only member even when the remote count is unchanged', () => {
  const args = fixtureData();
  const canonical = [...args.canonical, args.historical[1]];
  assert.throws(() => validate({ ...args, canonical }), /remote-only version\/name set changed/);
});

test('rejects a changed historical exclusion Git identity', () => {
  const args = fixtureData();
  assert.throws(() => validate({ ...args, gitBlob: () => 'different-git-blob' }), /excluded migration Git identity changed/);
});

test('rejects candidate SQL whose bytes differ from the approved hash', () => {
  const args = fixtureData();
  const canonical = args.canonical.map(row => row.filename === candidateName ? { ...row, sha256: sha256('select changed;') } : row);
  assert.throws(() => validate({ ...args, canonical }), /candidate SQL hash mismatch/);
});

test('rejects changed remote-only names, not just matching version counts', () => {
  const args = fixtureData();
  const historical = args.historical.map(row => row.filename === remoteOnlyName ? { ...row, name: 'other' } : row);
  assert.throws(() => validate({ ...args, historical }), /remote ledger version baseline changed|remote-only version\/name set changed/);
});

test('rejects duplicate remote and canonical migration versions', () => {
  const args = fixtureData();
  assert.throws(() => validate({ ...args, historical: [...args.historical, { ...args.historical[0], filename: '20260101000000_duplicate.sql', name: 'duplicate' }] }), /duplicate remote migration version/);
  assert.throws(() => validate({ ...args, canonical: [...args.canonical, { ...args.canonical[1], filename: '20260103000000_duplicate.sql', name: 'duplicate' }] }), /duplicate canonical migration version/);
});

test('rejects invalid migration filenames and symlinked files', () => {
  const invalid = tempDirs();
  try {
    writeFixtureFiles(invalid);
    fs.writeFileSync(path.join(invalid.fetched, 'unversioned.sql'), 'select 9;');
    assert.throws(() => prepare(invalid.fetched, invalid.canonical, invalid.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /invalid migration filename/);
  } finally { fs.rmSync(invalid.root, { recursive: true, force: true }); }

  const symlinked = tempDirs();
  try {
    writeFixtureFiles(symlinked);
    fs.symlinkSync(path.join(symlinked.fetched, oldName), path.join(symlinked.fetched, '20260104000000_link.sql'));
    assert.throws(() => prepare(symlinked.fetched, symlinked.canonical, symlinked.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /invalid migration entry/);
  } finally { fs.rmSync(symlinked.root, { recursive: true, force: true }); }
});

test('prepares a private overlay with only approved candidates and leaves canonical files unchanged', () => {
  const paths = tempDirs();
  try {
    writeFixtureFiles(paths);
    const before = fs.readdirSync(paths.canonical).sort();
    const result = prepare(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned');
    assert.deepEqual(result, {
      historicalCount: 2,
      overlayCount: 3,
      baselineVersionHash: fixtureSpec().versionHash,
      pending: [candidateName]
    });
    assert.deepEqual(fs.readdirSync(paths.canonical).sort(), before);
    assert.deepEqual(fs.readdirSync(paths.fetched).sort(), [oldName, remoteOnlyName, candidateName].sort());
    assert.equal(fs.statSync(paths.snapshot).mode & 0o777, 0o600);
    assert.equal(verify(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned').snapshotUnchanged, true);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('rejects any overlay mutation after the private snapshot is prepared', () => {
  const paths = tempDirs();
  try {
    writeFixtureFiles(paths);
    prepare(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned');
    fs.writeFileSync(path.join(paths.fetched, candidateName), 'select tampered;');
    assert.throws(() => verify(paths.fetched, paths.canonical, paths.snapshot, expected, fixtureSpec(), () => 'git-blob-pinned'), /private overlay changed after prepare/);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('parses the real CLI 2.79.0 dry-run format and confirms exactly three migrations', () => {
  const result = parseDryRunOutput(validDryRun(SPEC));
  assert.deepEqual(result.versions, ['20261129143225', '20261201110000', '20261201145040']);
  assert.equal(result.dryRunConfirmed, true);
});

test('rejects ambiguous, missing, duplicated, extra, or incorrectly ordered dry-run migrations', () => {
  const good = validDryRun(SPEC);
  assert.throws(() => parseDryRunOutput(good.replace('DRY RUN: migrations will *not* be pushed to the database.\n', '')), /dry-run marker/);
  assert.throws(() => parseDryRunOutput(good.replace('Would push these migrations:', 'Would push unknown migrations:')), /list heading/);
  assert.throws(() => parseDryRunOutput(good.replace(' • 20261201145040_loy_00_4_shadow_replication.sql\n', '')), /migration set differs/);
  assert.throws(() => parseDryRunOutput(good.replace(' • 20261201145040_loy_00_4_shadow_replication.sql\n', ' • 20261201145040_loy_00_4_shadow_replication.sql\n • 20261201145040_loy_00_4_shadow_replication.sql\n')), /migration set differs/);
  assert.throws(() => parseDryRunOutput(good.replace(' • 20261201145040_loy_00_4_shadow_replication.sql\n', ' • 20261202145040_unrelated.sql\n')), /migration set differs/);
  assert.throws(() => parseDryRunOutput(good.replace(
    ' • 20261129143225_loy_00_2_cloud_cashier_customer_identity.sql\n • 20261201110000_loy_00_3_sale_discount_reporting_allocation.sql',
    ' • 20261201110000_loy_00_3_sale_discount_reporting_allocation.sql\n • 20261129143225_loy_00_2_cloud_cashier_customer_identity.sql'
  )), /migration set differs/);
  assert.throws(() => parseDryRunOutput(good.replace('Finished supabase db push.', '')), /did not finish cleanly/);
  assert.throws(() => parseDryRunOutput(good.replace('Finished supabase db push.', 'Finished supabase db push.\nWould push these migrations:')), /heading/);
});

test('requires the exact three-version list for production dry-run parsing', () => {
  assert.throws(() => parseDryRunOutput(validDryRun(SPEC), '20261129143225,20261201110000'), /expected_versions/);
});

test('confirms the post-apply ledger has only the three new versions and no pending rows', () => {
  const args = fixtureData();
  const local = [...args.historical.map(row => row.version), candidateVersion].sort();
  const remote = [...local];
  assert.deepEqual(assertCanonicalLedger({ local, remote, expected: [candidateVersion], afterApply: true }), { pending: [], remoteOnly: [] });
  assert.throws(() => assertCanonicalLedger({ local, remote: local.slice(0, -1), expected: [candidateVersion], afterApply: true }), /applied version missing/);
});

test('workflow keeps the LOY overlay private and runs dry-run verification in both modes', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const workflowPath = path.join(repoRoot, '.github/workflows/supabase-production-migrations.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /loy_stabilization_614/);
  assert.match(workflow, /loy-release-614-overlay\.mjs[\s\S]*?prepare/);
  assert.match(workflow, /loy-release-614-overlay\.mjs[\s\S]*?verify/);
  assert.equal((workflow.match(/verify-dry-run/g) || []).length, 2);
  assert.equal((workflow.match(/supabase db push --dry-run --linked 2>&1 \| tee/g) || []).length, 2);
  assert.match(workflow, /node --test [^\n]*loy-release-614-overlay\.test\.mjs/);
  assert.match(workflow, /overlay_script=loy-release-614-overlay\.mjs/);
  assert.match(workflow, /loy_final_shadow.*overlay_script=loy-final-shadow-overlay\.mjs/);
  assert.match(workflow, /node "\$\{GITHUB_WORKSPACE\}\/scripts\/supabase\/\$\{LOY_OVERLAY_SCRIPT\}" verify-dry-run/);
  assert.match(workflow, /if:\s*always\(\)/);
  assert.match(workflow, /loy-stabilization-614\./);
  assert.match(workflow, /rm -rf -- "\$\{RELEASE_ROOT\}"/);
});
