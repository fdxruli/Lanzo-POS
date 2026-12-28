import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCanonicalLedger, assertCurrentMainSha, localMigrationVersions, remoteVersionsFromList } from './verify-canonical-migration-ledger.mjs';
import { remoteOnly, gitOnly } from './gen-batch-receipt-747-overlay.mjs';
import { assertCandidatePin, parseDryRunOutput } from './loy-reporting-01-overlay.mjs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';

export const spec = Object.freeze({
  package: 'loy_policy_closed_guard_01',
  project: 'odlrhijtfyavryeqivaa',
  candidateFile: '20261230133000_loy_policy_closed_guard_01.sql',
  candidateSha256: '2a379d0857aa1d5478c28258353894f06c2b2e500a359af31e2a13e6fd65f558',
  candidateVersion: '20261230133000',
  expectedVersions: '20261230133000'
});
const version = spec.candidateVersion;
const catalogVersion = '20261230130000';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const baselineLedgerPin = '31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d';
const baselineVersionsPin = 'a768cfb7059b7aef9ab85541f99ffaa38239d28019abf0a8b857dcc34937e311';
const catalogStatementsPin = '09c0312308d672bdc77d36d68605e6cd758ecb70e12d8dae8373ec995684f774';
const probePin = '389f82839148dc4b457d5c6784c98b9cd0abb54d2c63968d8ed828c926c9bec1';

export function checkHistory(tree, remote, applied) {
  const rows = tree.trimEnd().split('\n').filter(Boolean);
  const candidateRows = rows.filter(row => row.endsWith('\t' + spec.candidateFile));
  assert.equal(candidateRows.length, 1, 'candidate missing or ambiguous');
  const localVersions = rows.map(row => row.split('\t')[1].slice(0, 14));
  assert.ok(localVersions.every(value => /^\d{14}$/.test(value)), 'invalid Git migration identity');
  const expectedPrior = localVersions
    .filter(value => value !== version && value !== catalogVersion && !gitOnly.includes(value))
    .concat(remoteOnly, catalogVersion)
    .sort();
  assert.equal(expectedPrior.length, 415, 'unexpected pinned Git and remote baseline size');
  assert.equal(digest(expectedPrior.join(',')), baselineVersionsPin, 'migration baseline version set drift');
  const previous = remote.filter(value => value !== version);
  assert.equal(remote.length - previous.length, Number(applied), 'unexpected candidate migration state');
  assert.equal(previous.length, expectedPrior.length, 'unexpected remote baseline size');
  assert.equal(digest(previous.join(',')), baselineVersionsPin, 'remote production migration version drift');
  assert.deepEqual(previous, expectedPrior, 'remote version set differs from reviewed baseline');
  return previous;
}

export function checkProbe(csv, bytes, applied) {
  const lines = csv.trim().split(/\r?\n/)
    .filter(line => line !== '(1 row)' && line !== 'Connecting to remote database...')
    .map(line => line.split(',').map(value => value.replace(/^"([^"]*)"$/, '$1')).join(','));
  assert.equal(lines.length, 2, 'ambiguous read-only production probe');
  assert.equal(lines[0], 'baseline_ledger,baseline_ok,save_rpc_ok,candidate_sql');
  const [ledger, baselineOk, rpcOk, recorded, ...extra] = lines[1].split(',');
  assert.ok(!extra.length && ledger === baselineLedgerPin, 'historical ledger drift');
  assert.ok(['true', 't'].includes(baselineOk), 'PR #759 history row or migration identity is not verified');
  assert.ok(['true', 't'].includes(rpcOk), 'save RPC definition, owner, ACL or security changed');
  const expected = applied ? digest(JSON.stringify(parseSqlStatements(bytes.toString('utf8')))) : 'pending';
  assert.equal(recorded, expected, 'recorded candidate SQL differs from pinned bytes');
  return [ledger, baselineOk, rpcOk].join(':');
}

const marker = "do $$ begin raise exception 'Historical ledger drift'; end $$;\n";
export function stage(directory, previous, bytes) {
  assertCandidatePin(bytes, spec);
  const write = (filename, content) => fs.writeFileSync(path.join(directory, filename), content, {
    mode: 0o600, flag: 'wx'
  });
  for (const historicalVersion of previous) write(historicalVersion + '_historical_guard.sql', marker);
  write(spec.candidateFile, bytes);
}

export function verifyStage(directory, remote, applied) {
  const local = localMigrationVersions(directory);
  assertCanonicalLedger({ local, remote, expected: [version], afterApply: applied });
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    assert.ok(entry.isFile(), 'non-regular overlay entry');
    const bytes = fs.readFileSync(path.join(directory, entry.name));
    if (entry.name === spec.candidateFile) assertCandidatePin(bytes, spec);
    else assert.ok(/^\d{14}_historical_guard\.sql$/u.test(entry.name)
      && bytes.equals(Buffer.from(marker)), 'unexpected historical SQL');
  }
  assert.ok(fs.existsSync(path.join(directory, spec.candidateFile)), 'missing pinned migration');
}

export function validateDispatch(env) {
  assert.equal(env.GITHUB_REPOSITORY, 'fdxruli/Lanzo-POS');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.RELEASE_PACKAGE, spec.package);
  assert.equal(env.STANDARD_PACKAGE, 'canonical');
  assert.equal(env.EXPECTED_VERSIONS, version);
  assert.match(env.GITHUB_RUN_ID || '', /^\d+$/u);
  assert.match(env.EXPECTED_GIT_SHA || '', /^[0-9a-f]{40}$/u);
  assert.equal(env.GITHUB_SHA, env.EXPECTED_GIT_SHA);
  if (env.MODE === 'APPLY') {
    assert.match(env.DRY_RUN_RUN_ID || '', /^\d+$/u);
    assert.notEqual(env.DRY_RUN_RUN_ID, env.GITHUB_RUN_ID);
    assert.equal(env.APPLY_CONFIRMATION, 'APPLY ' + version);
  } else {
    assert.equal(env.MODE, 'DRY_RUN');
    assert.ok(!env.DRY_RUN_RUN_ID && !env.APPLY_CONFIRMATION);
  }
}

export function proof(sha, id, baseline) {
  return 'LOY_POLICY_CLOSED_GUARD_01_PROOF:' + digest(JSON.stringify([spec, 'DRY_RUN', sha, id, baseline]));
}

export function verifyProof(env, run, log, baseline) {
  assert.ok(run.status === 'completed' && run.conclusion === 'success'
    && run.event === 'workflow_dispatch' && run.repository.full_name === env.GITHUB_REPOSITORY
    && run.head_branch === 'main' && run.head_sha === env.EXPECTED_GIT_SHA
    && String(run.id) === env.DRY_RUN_RUN_ID
    && run.path === '.github/workflows/supabase-production-migrations.yml', 'invalid prior DRY_RUN');
  assert.deepEqual(log.match(/LOY_POLICY_CLOSED_GUARD_01_PROOF:[a-f0-9]{64}\b/gu),
    [proof(env.EXPECTED_GIT_SHA, env.DRY_RUN_RUN_ID, baseline)],
    'missing or mismatched independent DRY_RUN proof');
}

function command(cwd, program, args, combined = false) {
  try {
    return execFileSync(combined ? 'bash' : program,
      combined ? ['-c', 'exec "$@" 2>&1', '--', program, ...args] : args,
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    throw new Error(program + ' ' + args[0] + ' failed');
  }
}

export function release(env, exec = command) {
  validateDispatch(env);
  const workspace = env.GITHUB_WORKSPACE;
  const git = (...args) => exec(workspace, 'git', args);
  const gh = (...args) => exec(workspace, 'gh', args);
  const api = suffix => JSON.parse(gh('api', 'repos/' + env.GITHUB_REPOSITORY + '/' + suffix));
  const sha = env.EXPECTED_GIT_SHA;
  const target = () => {
    assertCurrentMainSha({
      expectedGitSha: sha,
      checkedOutSha: git('rev-parse', 'HEAD').trim(),
      currentRemoteMainSha: git('ls-remote', 'origin', 'refs/heads/main').split(/\s/u)[0]
    });
    const deployment = api('deployments?sha=' + sha).find(item => item.sha === sha
      && item.environment === 'Production – lanzo-pos' && item.creator.login === 'vercel[bot]');
    assert.ok(deployment && api('deployments/' + deployment.id + '/statuses')[0]?.state === 'success',
      'Vercel production is not READY for this main SHA');
  };
  target();
  const tree = git('ls-tree', 'HEAD:supabase/migrations');
  const workspaceMigrations = path.join(workspace, 'supabase/migrations');
  const bytes = assertCandidatePin(fs.readFileSync(path.join(workspaceMigrations, spec.candidateFile)), spec);
  const probe = path.join(workspace, 'scripts/supabase/loy-policy-closed-guard-01-catalog-probe.sql');
  assert.equal(digest(fs.readFileSync(probe)), probePin, 'release probe drift');
  const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'loy-policy-closed-guard-01.'));
  const directory = path.join(root, 'supabase/migrations');
  const cli = (...args) => exec(root, 'supabase', args);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(root, 'supabase'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(workspace, 'supabase/config.toml'), path.join(root, 'supabase/config.toml'));
    assert.equal(cli('--version').trim(), '2.79.0');
    assert.ok(env.SUPABASE_DB_PASSWORD && env.SUPABASE_ACCESS_TOKEN, 'release credentials unavailable');
    cli('link', '--project-ref', spec.project);
    const inspect = (applied, initial = false) => {
      assert.equal(fs.readFileSync(path.join(root, 'supabase/.temp/project-ref'), 'utf8').trim(), spec.project);
      const remote = remoteVersionsFromList(cli('migration', 'list', '--linked'));
      const previous = checkHistory(tree, remote, applied);
      if (initial) stage(directory, previous, bytes);
      verifyStage(directory, remote, applied);
      return checkProbe(cli('db', 'query', '--linked', '--output', 'csv', '--file', probe), bytes, applied);
    };
    const baseline = inspect(false, true);
    parseDryRunOutput(exec(root, 'supabase', ['db', 'push', '--linked', '--dry-run'], true),
      version, spec);
    if (env.MODE === 'APPLY') {
      const priorRunId = env.DRY_RUN_RUN_ID;
      verifyProof(env, api('actions/runs/' + priorRunId),
        gh('run', 'view', priorRunId, '--repo', env.GITHUB_REPOSITORY, '--log'), baseline);
    }
    assert.equal(inspect(false), baseline, 'read-only preflight drift');
    target();
    if (env.MODE === 'DRY_RUN') return proof(sha, env.GITHUB_RUN_ID, baseline);
    cli('db', 'push', '--linked', '--yes');
    assert.equal(inspect(true), baseline, 'post-apply integrity mismatch');
    return 'Verified ' + version + ', exact SQL, historical ledger and closed save RPC';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = release(process.env);
  if (process.env.MODE === 'DRY_RUN') {
    console.log('Verified 415 historical versions, #759 migration identity and save RPC catalog. Only pending migration:',
      spec.candidateFile, spec.candidateSha256);
  }
  console.log(result);
}
