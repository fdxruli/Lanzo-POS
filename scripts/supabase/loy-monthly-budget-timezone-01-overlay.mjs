import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCanonicalLedger, assertCurrentMainSha, localMigrationVersions, remoteVersionsFromList } from './verify-canonical-migration-ledger.mjs';
import { assertCandidatePin, parseDryRunOutput } from './loy-reporting-01-overlay.mjs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';

export const spec = Object.freeze({
  package: 'loy_monthly_budget_timezone_01', project: 'odlrhijtfyavryeqivaa',
  candidateFile: '20261229120000_loy_monthly_budget_timezone_01.sql',
  candidateSha256: '31e93bf1e2cefbd315ba5b7fe8af0827605df1404cb791259cb21842f2033691',
  candidateVersion: '20261229120000', expectedVersions: '20261229120000'
});
const version = spec.candidateVersion;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// Reviewed main a77c38a6, excluding only the candidate. Bind names and blobs,
// including Git-only history. The remote digest includes names and SQL arrays.
const gitPin = '54d4611f02573bb4e82c8bc664caa3e8baba85c9818d33e63d498c3f05ab8e06';
const ledgerPin = '5d3a255b872e909d211e3e98008efa19593a24b59e3a448e4add88b5aa2c1dbc';
const versionsPin = 'e4db43f0dfe82b48e2ef3eeaee82aa20bcf43645ddf3d73cdd55615662429f69';
const probePin = '93021243e0cda74c244e449b59ef5e859d167f8994b37e50a1fdc5df89763a7f';

export function checkHistory(tree, remote, applied) {
  const rows = tree.trimEnd().split('\n');
  const history = rows.filter(row => !row.endsWith('\t' + spec.candidateFile));
  assert.equal(rows.length, history.length + 1, 'candidate missing or ambiguous');
  assert.equal(digest(history.join('\n') + '\n'), gitPin, 'Git migration history drift');

  assert.ok(!remote.includes('20261008180000'), 'Preview-only version in production');
  const previous = remote.filter(v => v !== version);
  assert.equal(remote.length - previous.length, Number(applied), 'unexpected candidate state');
  // Exact ordered set of all 412 production versions, including 25 remote-only rows.
  assert.equal(digest(previous.join(',')), versionsPin, 'unexpected production versions');
  return previous;
}

export function checkProbe(csv, bytes, applied) {
  const lines = csv.trim().split(/\r?\n/).filter(line => line !== '(1 row)' && line !== 'Connecting to remote database...')
    .map(line => line.split(',').map(value => value.replace(/^"([^"]*)"$/, '$1')).join(','));
  assert.equal(lines.length, 2, 'ambiguous production probe');
  assert.equal(lines[0], 'ledger,verified,candidate_sql');
  const [ledger, verified, recorded, ...extra] = lines[1].split(',');
  assert.ok(!extra.length && ledger === ledgerPin, 'production history changed');
  assert.ok(['true', 't'].includes(verified), 'unexpected RPC signature, body or permissions');
  // PostgreSQL array_to_json preserves the exact ordered CLI statement boundaries.
  const expected = applied ? digest(JSON.stringify(parseSqlStatements(bytes.toString('utf8')))) : 'pending';
  assert.equal(recorded, expected, 'unexpected migration record');
  return ledger;
}

// The CLI compares versions. No remote SQL or Git-only migration is staged.
// If a historical version disappears during push, even its marker must abort.
const marker = "do $$ begin raise exception 'Historical ledger drift'; end $$;\n";
export function stage(directory, previous, bytes) {
  assertCandidatePin(bytes, spec);
  const write = (file, data) => fs.writeFileSync(path.join(directory, file), data, { mode: 0o600, flag: 'wx' });
  for (const v of previous) write(v + '_historical_guard.sql', marker);
  write(spec.candidateFile, bytes);
}

export function verifyStage(directory, remote, applied) {
  const local = localMigrationVersions(directory);
  assertCanonicalLedger({ local, remote, expected: [version], afterApply: applied });
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    assert.ok(entry.isFile(), 'non-regular overlay entry');
    const bytes = fs.readFileSync(path.join(directory, entry.name));
    if (entry.name === spec.candidateFile) assertCandidatePin(bytes, spec);
    else assert.ok(/^\d{14}_historical_guard\.sql$/.test(entry.name) && bytes.equals(Buffer.from(marker)),
      'unexpected historical SQL');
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
  assert.match(env.GITHUB_RUN_ID, /^\d+$/);
  assert.match(env.EXPECTED_GIT_SHA, /^[0-9a-f]{40}$/);
  assert.equal(env.GITHUB_SHA, env.EXPECTED_GIT_SHA);
  if (env.MODE === 'APPLY') {
    assert.match(env.DRY_RUN_RUN_ID, /^\d+$/);
    assert.notEqual(env.DRY_RUN_RUN_ID, env.GITHUB_RUN_ID);
    assert.equal(env.APPLY_CONFIRMATION, 'APPLY ' + version);
  } else {
    assert.equal(env.MODE, 'DRY_RUN');
    assert.ok(!env.DRY_RUN_RUN_ID && !env.APPLY_CONFIRMATION);
  }
}

export function proof(sha, id, baseline) {
  return 'LOY_MONTHLY_BUDGET_TIMEZONE_01_PROOF:' + digest(JSON.stringify([spec, 'DRY_RUN', sha, id, baseline]));
}

export function verifyProof(env, run, log, baseline) {
  assert.ok(run.status === 'completed' && run.conclusion === 'success' && run.event === 'workflow_dispatch'
    && run.repository.full_name === env.GITHUB_REPOSITORY && run.head_branch === 'main'
    && run.head_sha === env.EXPECTED_GIT_SHA && String(run.id) === env.DRY_RUN_RUN_ID
    && run.path === '.github/workflows/supabase-production-migrations.yml', 'invalid prior run');
  assert.deepEqual(log.match(/LOY_MONTHLY_BUDGET_TIMEZONE_01_PROOF:[a-f0-9]{64}\b/g),
    [proof(env.EXPECTED_GIT_SHA, env.DRY_RUN_RUN_ID, baseline)], 'missing or mismatched independent DRY_RUN');
}

function command(cwd, program, args, combined = false) {
  // Keep all CLI output private, including stderr. The dry-run uses both streams.
  try {
    return execFileSync(combined ? 'bash' : program, combined ? ['-c', 'exec "$@" 2>&1', '--', program, ...args] : args,
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  } catch { throw new Error(program + ' ' + args[0] + ' failed'); }
}

export function release(env, exec = command) {
  validateDispatch(env);
  const workspace = env.GITHUB_WORKSPACE;
  const git = (...args) => exec(workspace, 'git', args);
  const gh = (...args) => exec(workspace, 'gh', args);
  const api = suffix => JSON.parse(gh('api', 'repos/' + env.GITHUB_REPOSITORY + '/' + suffix));
  const sha = env.EXPECTED_GIT_SHA;
  const target = () => {
    assertCurrentMainSha({ expectedGitSha: sha, checkedOutSha: git('rev-parse', 'HEAD').trim(),
      currentRemoteMainSha: git('ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] });
    const deployment = api('deployments?sha=' + sha).find(d => d.sha === sha
      && d.environment === 'Production – lanzo-pos' && d.creator.login === 'vercel[bot]');
    assert.ok(deployment && api('deployments/' + deployment.id + '/statuses')[0]?.state === 'success',
      'Vercel production is not READY for this main SHA');
  };
  target();
  const tree = git('ls-tree', 'HEAD:supabase/migrations');
  const bytes = assertCandidatePin(fs.readFileSync(path.join(workspace, 'supabase/migrations', spec.candidateFile)), spec);
  const probe = path.join(workspace, 'scripts/supabase/loy-monthly-budget-timezone-01-catalog-probe.sql');
  const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'loy-monthly-budget-timezone-01.'));
  const directory = path.join(root, 'supabase/migrations');
  const cli = (...args) => exec(root, 'supabase', args);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(workspace, 'supabase/config.toml'), path.join(root, 'supabase/config.toml'));
    assert.equal(cli('--version').trim(), '2.79.0');
    assert.ok(env.SUPABASE_DB_PASSWORD && env.SUPABASE_ACCESS_TOKEN);
    cli('link', '--project-ref', spec.project);
    const inspect = (applied, initial = false) => {
      assert.equal(fs.readFileSync(path.join(root, 'supabase/.temp/project-ref'), 'utf8').trim(), spec.project);
      const remote = remoteVersionsFromList(cli('migration', 'list', '--linked'));
      const previous = checkHistory(tree, remote, applied);
      if (initial) stage(directory, previous, bytes);
      verifyStage(directory, remote, applied);
      assert.equal(digest(fs.readFileSync(probe)), probePin, 'catalog probe drift');
      return checkProbe(cli('db', 'query', '--linked', '--output', 'csv', '--file', probe), bytes, applied);
    };
    const baseline = inspect(false, true);
    parseDryRunOutput(exec(root, 'supabase', ['db', 'push', '--linked', '--dry-run'], true), version, spec);
    if (env.MODE === 'APPLY') {
      const id = env.DRY_RUN_RUN_ID;
      verifyProof(env, api('actions/runs/' + id), gh('run', 'view', id, '--repo', env.GITHUB_REPOSITORY, '--log'), baseline);
    }
    assert.equal(inspect(false), baseline, 'preflight drift');
    target();
    if (env.MODE === 'DRY_RUN') return proof(sha, env.GITHUB_RUN_ID, baseline);
    cli('db', 'push', '--linked', '--yes');
    assert.equal(inspect(true), baseline, 'post-apply integrity mismatch');
    return 'Verified ' + version + ' and exact SQL, historical ledger, wallet functions';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = release(process.env);
  if (process.env.MODE === 'DRY_RUN') {
    console.log('Verified 412 historical versions and RPC catalog. Only pending migration:', spec.candidateFile, spec.candidateSha256);
  }
  console.log(result);
}
