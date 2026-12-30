import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`LOY_FOUNDATION_01_OVERLAY: ${message}`); };
const MIGRATION_FILE = /^(\d{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/;
const EXPECTED_VERSIONS = '20261218010000';
const CANDIDATE = '20261218010000_loy_foundation_01_wallet_core_v1.sql';

const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

// Captured read-only from production supabase_migrations.schema_migrations at
// 2026-12-18: 395 rows, latest 20261217070147. This pins both ordered versions
// and the complete ordered version/name identity. Remote-only SQL hashes are
// SHA-256 of the stored statement bytes (all 23 rows have one statement).
export const SPEC = deepFreeze({
  count: 395,
  last: '20261217070147',
  versionHash: 'abc41632b928af51c4213646414f8183004be951d6cdee2bf80806106f9096bc',
  identityHash: 'e1a63bb780cd391b50cef35a3b2bb4beff583abad1c2f24c7d8ec09bb82ea0a1',
  remoteOnly: [
    { version: '20261006224032', name: 'restaurant_atomic_settlement_3d1', sha256: '31eff5aef17dfd7132e4611900b0bb27f01a86c513d8f57e82d996bdb55f0e4c' },
    { version: '20261008030859', name: 'restaurant_origin_cancel_contract_3d13', sha256: '2aa61d146cdfd5b637d2acd6d2b9d155b0c21274146b975e7e587a198d7e2819' },
    { version: '20261021045416', name: 'qa_ecom_native_bridge_1a2_temporary', sha256: '4614672698b39ea6d47bf5c355cd4742bfda4b4fd2a7c360d16806df85b110cc' },
    { version: '20261021061233', name: 'qa_ecom_native_bridge_1a2_race_temporary', sha256: '2136e0cc969f98f06989435548ec3427fee7cb10afc379a9179a824a0e4dd1a9' },
    { version: '20261021061734', name: 'qa_ecom_native_bridge_1a2_race_short_window', sha256: '1ebf072eef8c04f543bce3187dacf40d49266db544d13404f47bd4c58dd6a5d2' },
    { version: '20261021062854', name: 'qa_ecom_native_bridge_1a2_cleanup', sha256: '5222c8698d85075e6aab6a7e8dac924fea9b73a588eca1a8184fe02f5216b07a' },
    { version: '20261022062731', name: 'qa_ecom_native_bridge_1a3_temporary', sha256: 'd57661ed14835008f7572c290bff9375fe0f5c47ff70c88ba998bb510e041094' },
    { version: '20261022063527', name: 'qa_ecom_native_bridge_1a3_hardening', sha256: 'b88ed8aa57347dc725e1b0957a2e15c24a38d3b16ab205c20ff6fe2b664cffe4' },
    { version: '20261022070244', name: 'qa_ecom_native_bridge_1a3_race', sha256: 'f7973a9f94fc1963256464921fcb5c6c94110e7804913d7ccc9b2fb00b6fa198' },
    { version: '20261022135736', name: 'qa_ecom_native_bridge_1a3_cleanup', sha256: '33959443ec5469c96b4b7f51b2e67b707ad8585606285811a4a750106bbd99ed' },
    { version: '20261022181812', name: 'qa_ecom_bridge_1a4_temporary', sha256: '8aa6d07ce7e860e72284b6f3d9ce39899846b4f9a7c16213c01188b3c390392b' },
    { version: '20261022182500', name: 'qa_ecom_bridge_1a4_recovery_progress', sha256: '203d158b1bebdbca2e1a9bb8d61cc1d3e10d9b46043bcf864e12976f9a911e76' },
    { version: '20261022183458', name: 'qa_ecom_bridge_1a4_live_session_collection', sha256: '4c779b393562e9448ccb194f3adc29a15dc604c703b36267a4400c2b534a3c36' },
    { version: '20261022184218', name: 'qa_ecom_bridge_1a4_cleanup', sha256: '188071bd81572d25b676ee07655c7f710cdc906f4be73784ef3e065b6e14a4fc' },
    { version: '20261209062031', name: '20261208234500_far_cost_authority_01', sha256: 'c107c1e0160ce0046a3f340cf38d3a0b04517a8746ce39d38b00b6c942183b4b' },
    { version: '20261211133135', name: '20261209220000_pos_ecom_financial_review_fencing_v1', sha256: '07c2f98915980cea7c58c5d9e99985ac2e6a2180a73875062c221799e950e081' },
    { version: '20261215030433', name: '20261214220000_ecom_product_share_01', sha256: 'cd78b306803720315fc360f56d92ca6c03bb38cd3dbdde0d2ce10c2168ad71e8' },
    { version: '20261215055748', name: '20261215040000_ecom_product_share_02', sha256: 'e06bae3cc509d7d1ec1ab0ab4474fed796cbaac49c3b23c1c25479275fa8a91b' },
    { version: '20261215155332', name: '20261215080700_ecom_product_share_05', sha256: 'f5aafc88fa0adca0c061893597c2db11e7c7c9063790b3ed24ae00fa38fbb5f2' },
    { version: '20261216070239', name: '20261216031734_backend_authority_safe_defaults_v1', sha256: '6816ab478d0108cf49303a1b21edc39ccc32e15d2fa966cb0336bca01299c4ae' },
    { version: '20261216223245', name: '20261216133500_arch_backend_authority_02_image_lifecycle', sha256: '9973a784a47a40e83ed2cd7da9f7289a4dc411f4b6e8936e0073e5a1ccf7ddbb' },
    { version: '20261217070132', name: '20261216231530_ecommerce_site_publish_expected_revision', sha256: 'a56ae0c4e7f047adbb08deae88897397cd6aff2adc2d51db336df221a097f929' },
    { version: '20261217070147', name: '20261216232000_ecommerce_site_builder_portal_context', sha256: 'e0f51392b838084e055701d42507c670bc7cbe77531c97a46567a3c312d025b9' }
  ],
  excluded: {
    '20261006181758_restaurant_atomic_settlement_3d1.sql': '16de1c605926cf858ca96f9c9b442b8998043053',
    '20261008013643_restaurant_origin_cancel_contract_3d13.sql': 'db9bb67b4e63baaf481adc7ef83415939dc4c57e',
    '20261008180000_create_legal_policy_previews.sql': 'a1c57273ec636582cde933ee9a519e4e539e4349',
    '20261208234500_far_cost_authority_01.sql': '9e387848d7ddc96c1bf28015ffe7573d12f42eaa',
    '20261209220000_pos_ecom_financial_review_fencing_v1.sql': '4075c1b2a8580ee9177146011f03f7881ac8fa7a',
    '20261214220000_ecom_product_share_01.sql': '94bd6f022dd4990d84b11feffaa51b300fc1b74a',
    '20261215040000_ecom_product_share_02.sql': 'd7a47c6b79beed088afd464fcd8c226f9ba3ce76',
    '20261215080700_ecom_product_share_05.sql': '4c86d80df03fedd259b604162648d85aa5cb58c0',
    '20261216031734_backend_authority_safe_defaults_v1.sql': '231e4176bf5f45246c037cc5390e9a19de5c8964',
    '20261216133500_arch_backend_authority_02_image_lifecycle.sql': '6d7cd0141a1cb3d348fc30a92e70bc48a0bd7322',
    '20261216231530_ecommerce_site_publish_expected_revision.sql': '82d7092784fde4df4fb5fe78c4742b2a4d39ddb1',
    '20261216232000_ecommerce_site_builder_portal_context.sql': '6f81f5876a1a7c5d742c5133cc3b3513cf058244'
  },
  candidates: {
    [CANDIDATE]: '3be15dab34ed7a2b8acd8c4977de5d6fce71aa233603ee973e1c234fa717097d'
  }
});

const own = (object, key) => Object.hasOwn(object, key);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const versionOf = filename => filename.match(MIGRATION_FILE)?.[1];
const nameOf = filename => filename.match(MIGRATION_FILE)?.[2];
const byVersion = rows => [...rows].sort((left, right) => left.version.localeCompare(right.version));
const versionHash = rows => sha256(`${byVersion(rows).map(row => row.version).join('\n')}\n`);
const identityHash = rows => sha256(`${byVersion(rows).map(row => `${row.version}|${row.name}`).join('\n')}\n`);
const expectedCandidateNames = spec => Object.keys(spec.candidates).sort((a, b) => versionOf(a).localeCompare(versionOf(b)));
const expectedCandidateVersions = spec => expectedCandidateNames(spec).map(versionOf).join(',');

function assertDirectory(directory, label) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} must be a real directory`);
  return fs.realpathSync(directory);
}

function assertUnderRunnerTemp(directory) {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) fail('RUNNER_TEMP is required for a private overlay');
  const runnerRoot = assertDirectory(runnerTemp, 'runner temporary root');
  const relative = path.relative(runnerRoot, directory);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('private overlay path is outside RUNNER_TEMP');
  }
}

function assertSnapshotPath(snapshotPath, fetchedDirectory) {
  const parent = path.dirname(snapshotPath);
  const parentReal = assertDirectory(parent, 'snapshot parent');
  const relative = path.relative(fetchedDirectory, path.join(parentReal, path.basename(snapshotPath)));
  if (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) {
    fail('private snapshot must be outside the fetched migration directory');
  }
  if (fs.existsSync(snapshotPath)) {
    const stat = fs.lstatSync(snapshotPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('private snapshot path must be a regular file');
  }
}

function fetchedSqlHash(bytes, filename) {
  const suffix = Buffer.from(';\n', 'utf8');
  if (bytes.length < suffix.length || !bytes.subarray(-suffix.length).equals(suffix)) {
    fail(`invalid Supabase CLI fetch terminator: ${filename}`);
  }
  return sha256(bytes.subarray(0, bytes.length - suffix.length));
}

function inventory(directory, { fromCliFetch = false } = {}) {
  const rows = fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    if (!entry.isFile() || entry.isSymbolicLink()) fail(`invalid migration entry: ${entry.name}`);
    const match = entry.name.match(MIGRATION_FILE);
    if (!match) fail(`invalid migration filename: ${entry.name}`);
    const fullPath = path.join(directory, entry.name);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail(`invalid migration entry: ${entry.name}`);
    const bytes = fs.readFileSync(fullPath);
    const row = {
      filename: entry.name,
      version: match[1],
      name: match[2],
      sha256: sha256(bytes)
    };
    if (fromCliFetch) row.storedSqlSha256 = fetchedSqlHash(bytes, entry.name);
    return row;
  }).sort((left, right) => left.version.localeCompare(right.version));
  if (new Set(rows.map(row => row.version)).size !== rows.length) fail('duplicate migration version');
  return rows;
}

function gitBlobFor(canonicalDirectory, filename) {
  const root = path.resolve(canonicalDirectory, '../..');
  return execFileSync('git', ['-C', root, 'hash-object', '--stdin', `--path=supabase/migrations/${filename}`], {
    input: fs.readFileSync(path.join(canonicalDirectory, filename)),
    encoding: 'utf8'
  }).trim();
}

export function validate({ historical, canonical, expected, spec = SPEC, gitBlob }) {
  if (expected !== EXPECTED_VERSIONS || expectedCandidateVersions(spec) !== EXPECTED_VERSIONS) {
    fail(`expected_versions must equal ${EXPECTED_VERSIONS}`);
  }
  const remote = byVersion(historical);
  const local = byVersion(canonical);
  const remoteVersions = remote.map(row => row.version);
  if (new Set(remoteVersions).size !== remoteVersions.length) fail('duplicate remote migration version');
  if (new Set(local.map(row => row.version)).size !== local.length) fail('duplicate canonical migration version');
  if (remote.length !== spec.count || remote.at(-1)?.version !== spec.last
      || versionHash(remote) !== spec.versionHash || identityHash(remote) !== spec.identityHash) {
    fail('remote ledger version/name identity changed');
  }

  const remoteSet = new Set(remoteVersions);
  const localSet = new Set(local.map(row => row.version));
  const remoteOnly = remote.filter(row => !localSet.has(row.version))
    .map(({ version, name, storedSqlSha256 }) => ({ version, name, sha256: storedSqlSha256 }));
  if (!same(remoteOnly, spec.remoteOnly)) fail('remote-only version/name/SQL identity changed');

  const candidateNames = expectedCandidateNames(spec);
  const expectedLocalOnly = [...Object.keys(spec.excluded), ...candidateNames].sort();
  const localOnly = local.filter(row => !remoteSet.has(row.version)).map(row => row.filename).sort();
  if (!same(localOnly, expectedLocalOnly)) fail('canonical pending/excluded migration set changed');

  for (const filename of localOnly) {
    const row = local.find(item => item.filename === filename);
    if (own(spec.candidates, filename)) {
      if (row.sha256 !== spec.candidates[filename]) fail(`candidate SQL hash mismatch: ${filename}`);
    } else if (typeof gitBlob !== 'function' || gitBlob(filename) !== spec.excluded[filename]) {
      fail(`excluded migration Git identity changed: ${filename}`);
    }
  }
  return candidateNames;
}

function assertOutside(canonicalDirectory, fetchedDirectory) {
  const isWithin = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  if (isWithin(canonicalDirectory, fetchedDirectory) || isWithin(fetchedDirectory, canonicalDirectory)) {
    fail('private overlay must be outside the canonical migration directory');
  }
}

export function prepare(fetchedDirectory, canonicalDirectory, snapshotPath, expected, spec = SPEC,
  gitBlob = filename => gitBlobFor(canonicalDirectory, filename)) {
  const fetched = assertDirectory(fetchedDirectory, 'private overlay directory');
  const canonical = assertDirectory(canonicalDirectory, 'canonical migration directory');
  assertUnderRunnerTemp(fetched);
  assertOutside(canonical, fetched);
  assertSnapshotPath(snapshotPath, fetched);
  const historical = inventory(fetched, { fromCliFetch: true });
  const canonicalRows = inventory(canonical);
  const candidates = validate({ historical, canonical: canonicalRows, expected, spec, gitBlob });

  for (const filename of candidates) {
    const source = path.join(canonical, filename);
    const target = path.join(fetched, filename);
    if (fs.existsSync(target)) fail(`candidate already exists in fetched history: ${filename}`);
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }
  const overlay = inventory(fetched);
  const remoteRows = overlay.filter(row => !own(spec.candidates, row.filename));
  const historicalFiles = historical.map(({ storedSqlSha256, ...row }) => row);
  if (!same(remoteRows, historicalFiles) || overlay.length !== historical.length + candidates.length) {
    fail('private overlay contains unexpected files');
  }

  const snapshot = {
    schema: 1,
    expectedVersions: expected,
    fetchedDirectory: fetched,
    canonicalDirectory: canonical,
    remoteCount: historical.length,
    remoteVersionHash: versionHash(historical),
    remoteIdentityHash: identityHash(historical),
    files: overlay
  };
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o400 });
  return {
    remoteCount: historical.length,
    overlayCount: overlay.length,
    remoteVersionHash: snapshot.remoteVersionHash,
    remoteIdentityHash: snapshot.remoteIdentityHash,
    remoteOnlyCount: spec.remoteOnly.length,
    pending: candidates
  };
}

export function verify(fetchedDirectory, canonicalDirectory, snapshotPath, expected, spec = SPEC,
  gitBlob = filename => gitBlobFor(canonicalDirectory, filename)) {
  const fetched = assertDirectory(fetchedDirectory, 'private overlay directory');
  const canonical = assertDirectory(canonicalDirectory, 'canonical migration directory');
  assertUnderRunnerTemp(fetched);
  assertOutside(canonical, fetched);
  assertSnapshotPath(snapshotPath, fetched);
  const stat = fs.lstatSync(snapshotPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('private snapshot must be a regular file');
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  if (snapshot.schema !== 1 || snapshot.expectedVersions !== expected
      || snapshot.fetchedDirectory !== fetched || snapshot.canonicalDirectory !== canonical) {
    fail('private snapshot identity changed');
  }
  const overlay = inventory(fetched);
  if (!same(snapshot.files, overlay)) fail('private overlay changed after prepare');
  const historical = overlay.filter(row => !own(spec.candidates, row.filename)).map(row => ({
    ...row,
    storedSqlSha256: fetchedSqlHash(fs.readFileSync(path.join(fetched, row.filename)), row.filename)
  }));
  const candidates = validate({ historical, canonical: inventory(canonical), expected, spec, gitBlob });
  if (overlay.length !== spec.count + candidates.length) fail('private overlay version count changed');
  return {
    snapshotUnchanged: true,
    overlayCount: overlay.length,
    remoteVersionHash: snapshot.remoteVersionHash,
    remoteIdentityHash: snapshot.remoteIdentityHash,
    pending: candidates
  };
}

export function parseDryRunOutput(output, expected = EXPECTED_VERSIONS, spec = SPEC) {
  if (expected !== EXPECTED_VERSIONS || expectedCandidateVersions(spec) !== EXPECTED_VERSIONS) {
    fail(`expected_versions must equal ${EXPECTED_VERSIONS}`);
  }
  const lines = String(output).replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '').split('\n').map(line => line.trim());
  const marker = 'DRY RUN: migrations will *not* be pushed to the database.';
  const heading = 'Would push these migrations:';
  const markerIndexes = lines.map((line, index) => line === marker ? index : -1).filter(index => index >= 0);
  const headingIndexes = lines.map((line, index) => line === heading ? index : -1).filter(index => index >= 0);
  const finishIndexes = lines.map((line, index) => line === 'Finished supabase db push.' ? index : -1).filter(index => index >= 0);
  if (markerIndexes.length !== 1) fail('CLI dry-run marker is missing or ambiguous');
  if (headingIndexes.length !== 1) fail('CLI migration list heading is missing or ambiguous');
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
    if (line === 'Finished supabase db push.'
        || line.startsWith('A new version of Supabase CLI is available:')
        || line.startsWith('We recommend updating regularly for new features and bug fixes:')) continue;
    fail(`unexpected CLI output around migration rows: ${line}`);
  }
  const expectedNames = expectedCandidateNames(spec);
  if (!same(actual, expectedNames)) fail(`CLI dry-run migration set differs: ${actual.join(',')}`);
  const sqlBullets = lines.filter(line => line.startsWith('•') && /\.sql(?:\s|$)/.test(line));
  if (!same(sqlBullets, expectedNames.map(filename => `• ${filename}`))) fail('CLI dry-run contains migration rows outside the reviewed section');
  return { dryRunConfirmed: true, versions: actual.map(versionOf), migrations: actual };
}

export function verifyDryRunFile(outputPath, expected = EXPECTED_VERSIONS, spec = SPEC) {
  const stat = fs.lstatSync(outputPath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('CLI dry-run output must be a regular file');
  return parseDryRunOutput(fs.readFileSync(outputPath, 'utf8'), expected, spec);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'prepare' && args.length === 4) result = prepare(args[0], args[1], args[2], args[3]);
  else if (command === 'verify' && args.length === 4) result = verify(args[0], args[1], args[2], args[3]);
  else if (command === 'verify-dry-run' && args.length === 2) result = verifyDryRunFile(args[0], args[1]);
  else if (command !== undefined) fail('usage: <prepare|verify|verify-dry-run> <arguments>');
  if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
}
