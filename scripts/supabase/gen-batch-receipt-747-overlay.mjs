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
  package: 'gen_batch_receipt_747', project: 'odlrhijtfyavryeqivaa',
  candidateFile: '20261227120000_gen_batch_receipt_guards_01.sql',
  candidateSha256: 'fc7333f44030205fbdd918d2ef90be55d8ed60cc114e7519fe623d7dfd39f4d4',
  candidateVersion: '20261227120000', expectedVersions: '20261227120000'
});
const version = spec.candidateVersion;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// Reviewed main aeed9300, excluding only the candidate. Bind names and blobs,
// including Git-only history. The remote digest includes names and SQL arrays.
const gitPin = 'ea0d4758c1f9ebf6bacb31283bbd2750058b3306401932e6f29931b87b8a2d40';
const ledgerPin = 'f388de8e993061a8b6d474f3af4e5c567b2f040b007cc08055c9b1fb6e3f569f';
export const remoteOnly = '20261006224032,20261008030859,20261021045416,20261021061233,20261021061734,20261021062854,20261022062731,20261022063527,20261022070244,20261022135736,20261022181812,20261022182500,20261022183458,20261022184218,20261209062031,20261211133135,20261215030433,20261215055748,20261215155332,20261216070239,20261216223245,20261217070132,20261217070147,20261220140205,20261220140245'.split(',');
export const gitOnly = '20261006181758,20261008013643,20261008180000,20261208234500,20261209220000,20261214220000,20261215040000,20261215080700,20261216031734,20261216133500,20261216231530,20261216232000,20261220061144,20261220090000'.split(',');

export function checkHistory(tree, remote, applied) {
  const rows = tree.trimEnd().split('\n');
  const history = rows.filter(row => !row.endsWith('\t' + spec.candidateFile));
  assert.equal(rows.length, history.length + 1, 'candidate missing or ambiguous');
  assert.equal(digest(history.join('\n') + '\n'), gitPin, 'Git migration history drift');
  const local = history.map(row => row.split('\t')[1].slice(0, 14));
  const previous = remote.filter(v => v !== version);
  assert.equal(remote.length - previous.length, Number(applied), 'unexpected candidate state');
  assert.deepEqual(previous.filter(v => !local.includes(v)), remoteOnly, 'remote-only history drift');
  assert.deepEqual(local.filter(v => !previous.includes(v)), gitOnly, 'Git-only history drift');
  return previous;
}

export function checkProbe(csv, bytes, applied) {
  const lines = csv.trim().split(/\r?\n/).filter(line => line !== '(1 row)' && line !== 'Connecting to remote database...')
    .map(line => line.split(',').map(value => value.replace(/^"([^"]*)"$/, '$1')).join(','));
  assert.equal(lines.length, 2, 'ambiguous production probe');
  assert.equal(lines[0], 'ledger,groups_count,lots_hash,verified,candidate_sql');
  const [ledger, groups, lots, secure, recorded, ...extra] = lines[1].split(',');
  assert.ok(!extra.length && ledger === ledgerPin && groups === '2' && /^[a-f0-9]{64}$/.test(lots),
    'history or protected batches changed');
  assert.ok(['true', 't'].includes(secure), 'unexpected SQL signatures, definitions or permissions');
  if (applied) {
    assert.ok(/^(?:[a-f0-9]{2})+$/.test(recorded), 'missing candidate statements');
    const sql = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(recorded, 'hex'));
    assert.ok(JSON.stringify(parseSqlStatements(sql)) === JSON.stringify(parseSqlStatements(bytes.toString())),
      'recorded migration differs from pinned candidate');
  } else assert.ok(recorded === 'pending', 'candidate already present');
  return digest([ledger, groups, lots].join(':'));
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
  return 'GEN_BATCH_747_PROOF:' + digest(JSON.stringify([spec, 'DRY_RUN', sha, id, baseline]));
}

export function verifyProof(env, run, log, baseline) {
  assert.ok(run.status === 'completed' && run.conclusion === 'success' && run.event === 'workflow_dispatch'
    && run.repository.full_name === env.GITHUB_REPOSITORY && run.head_branch === 'main'
    && run.head_sha === env.EXPECTED_GIT_SHA && String(run.id) === env.DRY_RUN_RUN_ID
    && run.path === '.github/workflows/supabase-production-migrations.yml', 'invalid prior run');
  assert.deepEqual(log.match(/GEN_BATCH_747_PROOF:[a-f0-9]{64}\b/g),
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
  const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'gen-batch-747.'));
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
      return checkProbe(cli('db', 'query', '--linked', '--output', 'csv', '--file',
        path.join(workspace, 'scripts/supabase/gen-batch-receipt-747-catalog-probe.sql')), bytes, applied);
    };
    const baseline = inspect(false, true);
    parseDryRunOutput(exec(root, 'supabase', ['db', 'push', '--linked', '--dry-run'], true), version, spec);
    if (env.MODE === 'APPLY') {
      const id = env.DRY_RUN_RUN_ID;
      verifyProof(env, api('actions/runs/' + id), gh('run', 'view', id, '--repo', env.GITHUB_REPOSITORY, '--log'), baseline);
    }
    target();
    assert.equal(inspect(false), baseline, 'preflight drift');
    if (env.MODE === 'DRY_RUN') return proof(sha, env.GITHUB_RUN_ID, baseline);
    cli('db', 'push', '--linked', '--yes');
    assert.equal(inspect(true), baseline, 'post-apply integrity mismatch');
    return 'Verified ' + version + ' and unchanged historical ledger, permissions and protected batches';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(release(process.env));
