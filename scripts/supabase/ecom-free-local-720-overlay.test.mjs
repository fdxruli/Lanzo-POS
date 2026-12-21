import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SPEC,
  assertCandidatePin,
  parseSqlStatements,
  parseDryRunOutput,
  prepare,
  verifyApplied,
  verifyPending
} from './ecom-free-local-720-overlay.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const candidateSql = Buffer.from('create table private.fixture_candidate (id integer primary key);\n');
const candidateSpec = { ...SPEC, candidateSha256: sha256(candidateSql) };
const baseFile = '20260101000000_base.sql';
const baseSql = Buffer.from('select 1;\n');
const cliFetched = bytes => Buffer.from(`${parseSqlStatements(bytes.toString('utf8')).join(';\n')};\n`);
const cliSerialized = statements => Buffer.from(`${statements.join(';\n')};\n`);
const catalogKeys = [
  'table_exists', 'enabled_function_exists', 'projection_function_exists', 'linked_function_exists',
  'public_rpc_exists', 'private_helper_name_exists', 'public_rpc_name_exists', 'begin_patch',
  'guard_projection_patch', 'guard_fulfillment_patch', 'snapshot_patch', 'table_rls_enabled',
  'table_is_ordinary', 'table_acl_closed', 'rpc_acl_matches', 'rpc_security_definer',
  'rpc_search_path_empty', 'private_helpers_acl_closed', 'private_helpers_security_match'
];
const catalogOutput = (values = {}) => `${catalogKeys.join(',')}\n${catalogKeys.map(key => values[key] ? 'true' : 'false').join(',')}\n`;
const completeCatalog = Object.fromEntries(catalogKeys.map(key => [key, true]));

function migrationList(versions) {
  return [
    'Local | Remote | Time',
    '------|--------|-----',
    ...versions.map(version => `${version} | ${version} | 2026-01-01 00:00:00`)
  ].join('\n');
}

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-free-local-720-'));
  const fetched = path.join(root, 'overlay', 'supabase', 'migrations');
  const snapshot = path.join(root, 'snapshot.private.json');
  fs.mkdirSync(fetched, { recursive: true });
  process.env.RUNNER_TEMP = root;
  fs.writeFileSync(path.join(fetched, baseFile), cliFetched(baseSql));
  return { root, fetched, fetchedDirectory: fetched, snapshotPath: snapshot, snapshot };
}

const pinned = () => ({ candidateBytes: candidateSql, spec: candidateSpec });

test('pins only the PR #720 commit, migration version, filename, and raw SHA-256', () => {
  assert.equal(SPEC.candidateCommit, '367357bbe7dde52705b50c132e75da3a9e3aa8ca');
  assert.equal(SPEC.candidateVersion, '20261221120000');
  assert.equal(SPEC.expectedVersions, '20261221120000');
  assert.equal(SPEC.candidateSha256, '77be3fca1c40b839765068aeb2863392e72fa2217c18b59cfc0ec0cccfbd7855');
  assert.equal(SPEC.previewOnlyVersion, '20261008180000');
  assert.throws(() => assertCandidatePin({ bytes: candidateSql, observedCommit: 'f'.repeat(40) }), /candidate changed/);
  assert.throws(() => assertCandidatePin({ bytes: Buffer.from('different'), observedCommit: SPEC.candidateCommit }), /SHA-256 mismatch/);
});

test('prepares a private overlay with only the pinned candidate and verifies the unchanged remote inventory', () => {
  const paths = tempDirs();
  try {
    const list = migrationList(['20260101000000']);
    const result = prepare({ ...paths, migrationListOutput: list, catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(result.state, 'pending');
    assert.deepEqual(fs.readdirSync(paths.fetched).sort(), [baseFile, SPEC.candidateFile].sort());
    assert.equal(sha256(fs.readFileSync(path.join(paths.fetched, SPEC.candidateFile))), candidateSpec.candidateSha256);
    assert.equal(verifyPending({ ...paths, migrationListOutput: list, catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() }).state, 'pending');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('classifies an exact fetched candidate as already applied and verified without changing history', () => {
  const paths = tempDirs();
  try {
    const candidateFetched = cliFetched(candidateSql);
    fs.writeFileSync(path.join(paths.fetched, SPEC.candidateFile), candidateFetched);
    const before = fs.readdirSync(paths.fetched).sort();
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]), catalogProbeOutput: catalogOutput(completeCatalog), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(result.state, 'already_applied_verified');
    assert.deepEqual(fs.readdirSync(paths.fetched).sort(), before);
    assert.equal(verifyApplied({ fetchedDirectory: paths.fetched, migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]), catalogProbeOutput: catalogOutput(completeCatalog), expectedVersions: SPEC.expectedVersions, ...pinned() }).state, 'already_applied_verified');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('accepts the observed eight-byte inter-statement serialization difference without changing the SQL pin', () => {
  const statements = [
    'begin',
    "create function private.fixture() returns void language plpgsql as $body$ begin perform 'semi;colon'; end; $body$",
    `select 'single;quoted', "double;quoted"`,
    'select 1',
    'select 2',
    'select 3',
    'select 4',
    'select 5',
    'commit'
  ];
  const candidateBytes = Buffer.from(`${statements.join(';\n\n')};\n`);
  const fetchedBytes = cliSerialized(statements);
  const spec = { ...SPEC, candidateSha256: sha256(candidateBytes) };
  const paths = tempDirs();
  try {
    assert.equal(candidateBytes.length - fetchedBytes.length, 8);
    assert.deepEqual(parseSqlStatements(candidateBytes.toString('utf8')), statements);
    assert.deepEqual(parseSqlStatements(fetchedBytes.toString('utf8')), statements);
    fs.writeFileSync(path.join(paths.fetched, SPEC.candidateFile), fetchedBytes);
    assert.equal(verifyApplied({
      fetchedDirectory: paths.fetched,
      migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]),
      catalogProbeOutput: catalogOutput(completeCatalog),
      expectedVersions: SPEC.expectedVersions,
      candidateBytes,
      spec
    }).state, 'already_applied_verified');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
});

test('requires exactly one candidate history row, every recorded statement, and a complete catalog', () => {
  const statements = [
    'begin',
    "create function private.fixture() returns void language plpgsql as $body$ begin perform 'semi;colon'; end; $body$",
    `select 'single;quoted', "double;quoted"`,
    'commit'
  ];
  const candidateBytes = Buffer.from(`${statements.join(';\n\n')};\n`);
  const spec = { ...SPEC, candidateSha256: sha256(candidateBytes) };
  const recordedVariants = [
    { name: 'modified statement', statements: [statements[0], statements[1].replace('semi;colon', 'changed;colon'), ...statements.slice(2)] },
    { name: 'omitted statement', statements: [statements[0], statements[1], statements[3]] },
    { name: 'added statement', statements: [...statements.slice(0, 2), 'select 9', ...statements.slice(2)] },
    { name: 'reordered statements', statements: [statements[0], statements[2], statements[1], statements[3]] }
  ];
  for (const variant of recordedVariants) {
    const paths = tempDirs();
    try {
      fs.writeFileSync(path.join(paths.fetched, SPEC.candidateFile), cliSerialized(variant.statements));
      const result = verifyApplied({
        fetchedDirectory: paths.fetched,
        migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]),
        catalogProbeOutput: catalogOutput(completeCatalog),
        expectedVersions: SPEC.expectedVersions,
        candidateBytes,
        spec
      });
      assert.equal(result.state, 'uncertain', variant.name);
    } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }
  }

  const duplicate = tempDirs();
  try {
    fs.writeFileSync(path.join(duplicate.fetched, SPEC.candidateFile), cliSerialized(statements));
    fs.writeFileSync(path.join(duplicate.fetched, `${SPEC.candidateVersion}_duplicate.sql`), cliSerialized(['select 2']));
    const result = verifyApplied({
      fetchedDirectory: duplicate.fetched,
      migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion, SPEC.candidateVersion]),
      catalogProbeOutput: catalogOutput(completeCatalog),
      expectedVersions: SPEC.expectedVersions,
      candidateBytes,
      spec
    });
    assert.equal(result.state, 'uncertain');
  } finally { fs.rmSync(duplicate.root, { recursive: true, force: true }); }

  const incompleteCatalog = tempDirs();
  try {
    fs.writeFileSync(path.join(incompleteCatalog.fetched, SPEC.candidateFile), cliSerialized(statements));
    const result = verifyApplied({
      fetchedDirectory: incompleteCatalog.fetched,
      migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]),
      catalogProbeOutput: catalogOutput({ ...completeCatalog, rpc_acl_matches: false }),
      expectedVersions: SPEC.expectedVersions,
      candidateBytes,
      spec
    });
    assert.equal(result.state, 'uncertain');
  } finally { fs.rmSync(incompleteCatalog.root, { recursive: true, force: true }); }
});

test('classifies mismatched or inconsistent production history as uncertain without creating a candidate overlay', () => {
  const paths = tempDirs();
  try {
    fs.writeFileSync(path.join(paths.fetched, SPEC.candidateFile), cliFetched(Buffer.from('create table private.wrong (id int);\n')));
    const before = fs.readdirSync(paths.fetched).sort();
    const wrongSql = prepare({ ...paths, migrationListOutput: migrationList(['20260101000000', SPEC.candidateVersion]), catalogProbeOutput: catalogOutput(completeCatalog), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(wrongSql.state, 'uncertain');
    assert.deepEqual(fs.readdirSync(paths.fetched).sort(), before);
    assert.equal(fs.existsSync(paths.snapshot), false);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }

  const mismatch = tempDirs();
  try {
    const result = prepare({ ...mismatch, migrationListOutput: migrationList(['20260101000000', '20260102000000']), catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(result.state, 'uncertain');
    assert.deepEqual(fs.readdirSync(mismatch.fetched), [baseFile]);
  } finally { fs.rmSync(mismatch.root, { recursive: true, force: true }); }
});

test('fails closed for Preview history, changed history before APPLY, changed candidates, and other versions', () => {
  const paths = tempDirs();
  try {
    const preview = prepare({ ...paths, migrationListOutput: migrationList(['20260101000000', SPEC.previewOnlyVersion]), catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(preview.state, 'uncertain');
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }

  const changed = tempDirs();
  try {
    const baseline = migrationList(['20260101000000']);
    prepare({ ...changed, migrationListOutput: baseline, catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.throws(() => verifyPending({ ...changed, migrationListOutput: migrationList(['20260101000000', '20260102000000']), catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, ...pinned() }), /history changed or became uncertain/);
    assert.throws(() => prepare({ ...changed, migrationListOutput: baseline, catalogProbeOutput: catalogOutput(), expectedVersions: '20261221120001', candidateBytes: candidateSql, spec: candidateSpec }), /expected_versions/);
    assert.throws(() => prepare({ ...changed, migrationListOutput: baseline, catalogProbeOutput: catalogOutput(), expectedVersions: SPEC.expectedVersions, candidateBytes: Buffer.from('changed'), spec: candidateSpec }), /SHA-256 mismatch/);
  } finally { fs.rmSync(changed.root, { recursive: true, force: true }); }
});

test('treats unrecorded catalog effects and malformed catalog probes as uncertain', () => {
  const paths = tempDirs();
  try {
    const partial = catalogOutput({ table_exists: true });
    const result = prepare({ ...paths, migrationListOutput: migrationList(['20260101000000']), catalogProbeOutput: partial, expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(result.state, 'uncertain');
    assert.deepEqual(fs.readdirSync(paths.fetched), [baseFile]);
  } finally { fs.rmSync(paths.root, { recursive: true, force: true }); }

  const malformed = tempDirs();
  try {
    const result = prepare({ ...malformed, migrationListOutput: migrationList(['20260101000000']), catalogProbeOutput: 'not csv', expectedVersions: SPEC.expectedVersions, ...pinned() });
    assert.equal(result.state, 'uncertain');
  } finally { fs.rmSync(malformed.root, { recursive: true, force: true }); }
});

test('accepts a dry-run only when its complete SQL migration list is the one pinned filename', () => {
  const output = [
    'DRY RUN: migrations will *not* be pushed to the database.',
    'Would push these migrations:',
    ` • ${SPEC.candidateFile}`,
    'Finished supabase db push.'
  ].join('\n');
  assert.deepEqual(parseDryRunOutput(output), { dryRunConfirmed: true, versions: [SPEC.candidateVersion], migrations: [SPEC.candidateFile] });
  assert.throws(() => parseDryRunOutput(output.replace(` • ${SPEC.candidateFile}`, ` • ${SPEC.candidateFile}\n • 20261221120001_other.sql`)), /migration set differs/);
  assert.throws(() => parseDryRunOutput(output.replace(` • ${SPEC.candidateFile}\n`, '')), /migration set differs/);
  assert.throws(() => parseDryRunOutput(output, '20261221120001'), /expected_versions/);
});
