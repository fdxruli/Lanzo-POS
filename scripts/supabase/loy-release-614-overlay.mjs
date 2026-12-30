import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`LOY_RELEASE_614_OVERLAY: ${message}`); };
const MIGRATION_FILE = /^(\d{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;
const CANDIDATE_NAMES = Object.freeze([
  '20261129143225_loy_00_2_cloud_cashier_customer_identity.sql',
  '20261201110000_loy_00_3_sale_discount_reporting_allocation.sql',
  '20261201145040_loy_00_4_shadow_replication.sql'
]);
const EXPECTED_VERSIONS = '20261129143225,20261201110000,20261201145040';
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

export const SPEC = deepFreeze({
  count: 372,
  last: '20261127054627',
  versionHash: '7f8df6861cabce3ab74538a5f40aa91590fe2199ed063533a301d119b05c72a4',
  remoteOnly: [
    { version: '20261006224032', name: 'restaurant_atomic_settlement_3d1' },
    { version: '20261008030859', name: 'restaurant_origin_cancel_contract_3d13' },
    { version: '20261021045416', name: 'qa_ecom_native_bridge_1a2_temporary' },
    { version: '20261021061233', name: 'qa_ecom_native_bridge_1a2_race_temporary' },
    { version: '20261021061734', name: 'qa_ecom_native_bridge_1a2_race_short_window' },
    { version: '20261021062854', name: 'qa_ecom_native_bridge_1a2_cleanup' },
    { version: '20261022062731', name: 'qa_ecom_native_bridge_1a3_temporary' },
    { version: '20261022063527', name: 'qa_ecom_native_bridge_1a3_hardening' },
    { version: '20261022070244', name: 'qa_ecom_native_bridge_1a3_race' },
    { version: '20261022135736', name: 'qa_ecom_native_bridge_1a3_cleanup' },
    { version: '20261022181812', name: 'qa_ecom_bridge_1a4_temporary' },
    { version: '20261022182500', name: 'qa_ecom_bridge_1a4_recovery_progress' },
    { version: '20261022183458', name: 'qa_ecom_bridge_1a4_live_session_collection' },
    { version: '20261022184218', name: 'qa_ecom_bridge_1a4_cleanup' }
  ],
  excluded: {
    '20261006181758_restaurant_atomic_settlement_3d1.sql': '16de1c605926cf858ca96f9c9b442b8998043053',
    '20261008013643_restaurant_origin_cancel_contract_3d13.sql': 'db9bb67b4e63baaf481adc7ef83415939dc4c57e',
    '20261008180000_create_legal_policy_previews.sql': 'a1c57273ec636582cde933ee9a519e4e539e4349'
  },
  candidates: {
    '20261129143225_loy_00_2_cloud_cashier_customer_identity.sql': 'd68786c26dbb20e418529bc88acef921c6102cf4e82aac36c284ac1a5627f7ea',
    '20261201110000_loy_00_3_sale_discount_reporting_allocation.sql': '53ef2e7893304f7e07262d0ea13dd623822ae7c4789a73dc55492de400780ffd',
    '20261201145040_loy_00_4_shadow_replication.sql': '2db2a0024d8356ead6eba2d0c026cf50946a72f32720e961d6845d8912959ae6'
  }
});

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const own = (object, key) => Object.hasOwn(object, key);
const versionFromName = name => name.match(MIGRATION_FILE)?.[1];
const sorted = rows => [...rows].sort((a, b) => a.version.localeCompare(b.version));
const versionSetHash = rows => sha256(`${sorted(rows).map(row => row.version).join('\n')}\n`);
const expectedCandidateNames = spec => Object.keys(spec.candidates).sort((a, b) => versionFromName(a).localeCompare(versionFromName(b)));
const expectedVersionString = spec => expectedCandidateNames(spec).map(versionFromName).join(',');

function inventory(directory) {
  const rows = fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    const filename = entry.name;
    if (!entry.isFile() || entry.isSymbolicLink()) fail(`invalid migration entry: ${filename}`);
    const match = filename.match(MIGRATION_FILE);
    if (!match) fail(`invalid migration filename: ${filename}`);
    const fullPath = path.join(directory, filename);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail(`invalid migration entry: ${filename}`);
    return {
      filename,
      version: match[1],
      name: match[2],
      sha256: sha256(fs.readFileSync(fullPath))
    };
  });
  rows.sort((a, b) => a.version.localeCompare(b.version));
  if (new Set(rows.map(row => row.version)).size !== rows.length) fail('duplicate migration version');
  return rows;
}

export function validate({ historical, canonical, expected, spec = SPEC, gitBlob }) {
  const candidateNames = expectedCandidateNames(spec);
  const exactExpected = expectedVersionString(spec);
  if (expected !== exactExpected || (spec === SPEC && exactExpected !== EXPECTED_VERSIONS)) {
    fail(`expected_versions must equal ${EXPECTED_VERSIONS}`);
  }

  const remote = sorted(historical);
  const local = sorted(canonical);
  const remoteVersions = remote.map(row => row.version);
  if (new Set(remoteVersions).size !== remoteVersions.length) fail('duplicate remote migration version');
  if (new Set(local.map(row => row.version)).size !== local.length) fail('duplicate canonical migration version');
  if (remote.length !== spec.count || remote.at(-1)?.version !== spec.last
      || versionSetHash(remote) !== spec.versionHash) {
    fail('remote ledger version baseline changed');
  }

  const remoteSet = new Set(remoteVersions);
  const localSet = new Set(local.map(row => row.version));
  const remoteOnly = remote.filter(row => !localSet.has(row.version))
    .map(({ version, name }) => ({ version, name }));
  if (!same(remoteOnly, spec.remoteOnly)) fail('remote-only version/name set changed');

  const expectedLocalOnly = [...Object.keys(spec.excluded), ...candidateNames].sort();
  const localOnly = local.filter(row => !remoteSet.has(row.version)).map(row => row.filename).sort();
  if (!same(localOnly, expectedLocalOnly)) fail('canonical pending/excluded set changed');

  for (const filename of localOnly) {
    const row = local.find(item => item.filename === filename);
    if (own(spec.candidates, filename)) {
      if (row.sha256 !== spec.candidates[filename]) fail(`candidate SQL hash mismatch: ${filename}`);
      continue;
    }
    if (!own(spec.excluded, filename)) fail(`unapproved local-only migration: ${filename}`);
    if (typeof gitBlob !== 'function' || gitBlob(filename) !== spec.excluded[filename]) {
      fail(`excluded migration Git identity changed: ${filename}`);
    }
  }

  return candidateNames;
}

function assertOutsideCanonical(canonical, fetched) {
  const relative = path.relative(canonical, fetched);
  if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    fail('private overlay must be outside the canonical migration directory');
  }
}

function gitBlobFor(canonical, filename) {
  const repoRoot = path.resolve(canonical, '../..');
  return execFileSync('git', ['-C', repoRoot, 'hash-object', '--stdin', `--path=supabase/migrations/${filename}`], {
    input: fs.readFileSync(path.join(canonical, filename)),
    encoding: 'utf8'
  }).trim();
}

export function prepare(fetchedDirectory, canonicalDirectory, snapshotPath, expected, spec = SPEC, gitBlob = name => gitBlobFor(canonicalDirectory, name)) {
  const fetchedStat = fs.lstatSync(fetchedDirectory);
  if (!fetchedStat.isDirectory() || fetchedStat.isSymbolicLink()) fail('private overlay directory must be a real directory');
  const canonicalStat = fs.lstatSync(canonicalDirectory);
  if (!canonicalStat.isDirectory() || canonicalStat.isSymbolicLink()) fail('canonical migration directory must be a real directory');
  const fetched = fs.realpathSync(fetchedDirectory);
  const canonical = fs.realpathSync(canonicalDirectory);
  assertOutsideCanonical(canonical, fetched);

  const historical = inventory(fetched);
  const canonicalRows = inventory(canonical);
  const candidates = validate({ historical, canonical: canonicalRows, expected, spec, gitBlob });

  for (const filename of candidates) {
    const source = path.join(canonical, filename);
    const target = path.join(fetched, filename);
    if (fs.existsSync(target)) fail(`candidate already present in remote history: ${filename}`);
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }

  const overlay = inventory(fetched);
  const remoteRows = overlay.filter(row => !own(spec.candidates, row.filename));
  if (!same(remoteRows, historical) || overlay.length !== historical.length + candidates.length) {
    fail('private overlay contains unexpected files');
  }

  const snapshot = {
    schema: 1,
    expectedVersions: expected,
    fetchedDirectory: fetched,
    canonicalDirectory: canonical,
    baselineVersionHash: versionSetHash(historical),
    files: overlay
  };
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o600 });
  return {
    historicalCount: historical.length,
    overlayCount: overlay.length,
    baselineVersionHash: snapshot.baselineVersionHash,
    pending: candidates
  };
}

export function verify(fetchedDirectory, canonicalDirectory, snapshotPath, expected, spec = SPEC, gitBlob = name => gitBlobFor(canonicalDirectory, name)) {
  const snapshotStat = fs.lstatSync(snapshotPath);
  if (!snapshotStat.isFile() || snapshotStat.isSymbolicLink()) fail('private snapshot must be a regular file');
  const fetched = fs.realpathSync(fetchedDirectory);
  const canonical = fs.realpathSync(canonicalDirectory);
  assertOutsideCanonical(canonical, fetched);
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  if (snapshot.schema !== 1 || snapshot.expectedVersions !== expected
      || snapshot.fetchedDirectory !== fetched || snapshot.canonicalDirectory !== canonical) {
    fail('private snapshot identity changed');
  }

  const overlay = inventory(fetched);
  if (!same(snapshot.files, overlay)) fail('private overlay changed after prepare');
  const historical = overlay.filter(row => !own(spec.candidates, row.filename));
  const candidates = validate({ historical, canonical: inventory(canonical), expected, spec, gitBlob });
  if (overlay.length !== spec.count + candidates.length) fail('private overlay version count changed');
  return {
    snapshotUnchanged: true,
    overlayCount: overlay.length,
    baselineVersionHash: snapshot.baselineVersionHash,
    pending: candidates
  };
}

export function parseDryRunOutput(output, expected = EXPECTED_VERSIONS, spec = SPEC) {
  if (expected !== expectedVersionString(spec) || (spec === SPEC && expected !== EXPECTED_VERSIONS)) {
    fail(`expected_versions must equal ${EXPECTED_VERSIONS}`);
  }
  const clean = String(output).replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '');
  const lines = clean.split('\n').map(line => line.trim());
  const marker = 'DRY RUN: migrations will *not* be pushed to the database.';
  const heading = 'Would push these migrations:';
  const markerIndexes = lines.map((line, index) => line === marker ? index : -1).filter(index => index >= 0);
  if (markerIndexes.length !== 1) fail('CLI dry-run marker is missing or ambiguous');
  const headingIndexes = lines.map((line, index) => line === heading ? index : -1).filter(index => index >= 0);
  if (headingIndexes.length !== 1) fail('CLI migration list heading is missing or ambiguous');
  const finishIndexes = lines.map((line, index) => line === 'Finished supabase db push.' ? index : -1).filter(index => index >= 0);
  if (finishIndexes.length !== 1 || finishIndexes[0] <= headingIndexes[0]) fail('CLI dry-run did not finish cleanly');
  if (markerIndexes[0] >= headingIndexes[0]) fail('CLI dry-run output order is ambiguous');

  const actual = [];
  for (const line of lines.slice(headingIndexes[0] + 1)) {
    if (!line) continue;
    if (line.startsWith('•')) {
      const match = line.match(/^•\s+(\d{14}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql)$/);
      if (!match) fail(`unparseable CLI migration row: ${line}`);
      actual.push(match[1]);
      continue;
    }
    // CLI 2.79.0 writes some progress lines on stderr and the migration rows
    // on stdout. After merging both streams, `Finished` can precede the rows.
    if (line === 'Finished supabase db push.'
        || line.startsWith('A new version of Supabase CLI is available:')
        || line.startsWith('We recommend updating regularly for new features and bug fixes:')) continue;
    fail(`unexpected CLI output around migration rows: ${line}`);
  }

  const candidates = expectedCandidateNames(spec);
  if (!same(actual, candidates)) fail(`CLI dry-run migration set differs: ${actual.join(',')}`);
  const allSqlBullets = lines.filter(line => line.startsWith('•') && /\.sql(?:\s|$)/.test(line));
  if (!same(allSqlBullets, actual.map(filename => `• ${filename}`))) fail('CLI dry-run contains migration rows outside the reviewed section');
  return { dryRunConfirmed: true, versions: actual.map(versionFromName), migrations: actual };
}

export function verifyDryRunFile(outputPath, expected = EXPECTED_VERSIONS, spec = SPEC) {
  const stat = fs.lstatSync(outputPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('CLI dry-run output must be a regular file');
  return parseDryRunOutput(fs.readFileSync(outputPath, 'utf8'), expected, spec);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'prepare' && args.length === 4) {
    result = prepare(args[0], args[1], args[2], args[3]);
  } else if (command === 'verify' && args.length === 4) {
    result = verify(args[0], args[1], args[2], args[3]);
  } else if (command === 'verify-dry-run' && args.length === 2) {
    result = verifyDryRunFile(args[0], args[1]);
  } else {
    fail('usage: <prepare|verify|verify-dry-run> <arguments>');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
