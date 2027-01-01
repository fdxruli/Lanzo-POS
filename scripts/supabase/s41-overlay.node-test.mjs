import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remoteOnly, gitOnly } from './gen-batch-receipt-747-overlay.mjs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { spec, release, checkHistory, checkProbe, validateDispatch, proof, verifyProof } from './s41-overlay.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const candidate = fs.readFileSync(path.join(workspace, 'supabase/migrations', spec.candidateFile));
const digest = value => createHash('sha256').update(value).digest('hex');
const candidateSql = digest(JSON.stringify(parseSqlStatements(candidate.toString('utf8'))));
const sha = 'a'.repeat(40);
const version = spec.candidateVersion;
const baseRows = execFileSync('git', ['ls-tree', 'HEAD:supabase/migrations'], { cwd: workspace, encoding: 'utf8' })
  .trimEnd().split('\n').filter(row => {
    const rowVersion = row.split('\t')[1].slice(0, 14);
    return rowVersion <= version && rowVersion !== spec.candidateVersion;
  });
const tree = [...baseRows, '100644 blob ' + '1'.repeat(40) + '\t' + spec.candidateFile].join('\n');
const expected = baseRows.map(row => row.split('\t')[1].slice(0, 14))
  .filter(value => value !== spec.candidateVersion && value !== '20261230130000' && !gitOnly.includes(value))
  .concat(remoteOnly, '20261230130000').sort();
const csv = (recorded = 'pending', baseline = '31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d', verified = 'true') =>
  'baseline_ledger,baseline_ok,writers_ok,authority_ok,candidate_sql\n' + [baseline, verified, verified, verified, recorded].join(',');
const remoteOutput = versions => 'Local | Remote | Time\n' + versions.map(value => ' | ' + value + ' | ').join('\n');
const remote = expected;
const env = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKSPACE: workspace, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'fdxruli/Lanzo-POS',
  RELEASE_PACKAGE: spec.package, STANDARD_PACKAGE: 'canonical',
  EXPECTED_GIT_SHA: sha, EXPECTED_VERSIONS: version, SUPABASE_ACCESS_TOKEN: 'fixture',
  SUPABASE_DB_PASSWORD: 'fixture', MODE: 'DRY_RUN', GITHUB_RUN_ID: '101'
};
const apply = {
  ...env, MODE: 'APPLY', GITHUB_RUN_ID: '102',
  DRY_RUN_RUN_ID: '101', APPLY_CONFIRMATION: 'APPLY ' + version
};
const priorRun = {
  id: 101, status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
  repository: { full_name: env.GITHUB_REPOSITORY }, head_branch: 'main',
  head_sha: sha, path: '.github/workflows/supabase-production-migrations.yml'
};

test('baseline binds all 416 prior versions and the exact recorded #759 SQL', () => {
  assert.equal(remote.length, 416);
  assert.equal(checkHistory(tree, remote, false).length, 416);
  assert.throws(() => checkHistory(tree, [...remote.slice(1)], false));
  assert.throws(() => checkHistory(tree, [...remote, version], false));
  assert.throws(() => checkHistory(tree, [...remote, '20261008180000'], false));
  assert.equal(checkProbe(csv(), candidate, false), checkProbe(csv(), candidate, false));
  assert.equal(checkProbe(csv(candidateSql), candidate, true), checkProbe(csv(), candidate, false));
  for (const bad of [
    csv().replace('31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d', sha),
    csv().replace('true', 'false'),
    csv('deadbeef'),
    csv(candidateSql, undefined, 'false'),
    csv() + '\n' + csv()
  ]) assert.throws(() => checkProbe(bad, candidate, false));
  assert.throws(() => checkProbe(csv(candidateSql), candidate, false));
  assert.throws(() => checkProbe(csv(), candidate, true));
});

test('APPLY requires a separate exact DRY_RUN proof and closed dispatch inputs', () => {
  for (const bad of [
    { MODE: 'other' }, { GITHUB_REF: 'refs/heads/feature' },
    { EXPECTED_VERSIONS: version + ',20261230130000' },
    { STANDARD_PACKAGE: 'loy_exclusions_catalog_01' },
    { APPLY_CONFIRMATION: 'APPLY ' + version + ' ' },
    { DRY_RUN_RUN_ID: '102' }, { DRY_RUN_RUN_ID: '' }
  ]) assert.throws(() => validateDispatch({ ...apply, ...bad }));
  const baseline = checkProbe(csv(), candidate, false);
  const marker = proof(sha, '101', baseline);
  verifyProof(apply, priorRun, marker, baseline);
  for (const bad of [{ conclusion: 'failure' }, { head_sha: 'b'.repeat(40) }, { id: 102 }, { event: 'push' }]) {
    assert.throws(() => verifyProof(apply, { ...priorRun, ...bad }, marker, baseline));
  }
  assert.throws(() => verifyProof(apply, priorRun, marker + '\n' + marker, baseline));
});

function simulate(t, { prior = '', ready = true, changedLedger = false, tamper = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loy-closed-overlay-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  let pushed = false;
  let pushes = 0;
  let probes = 0;
  const run = { ...priorRun };
  const exec = (cwd, program, args) => {
    const command = args.join(' ');
    if (program === 'git') {
      if (args[0] === 'ls-tree') return tree;
      if (args[0] === 'ls-remote') return sha + '\trefs/heads/main\n';
      return sha;
    }
    if (program === 'gh') {
      if (args[0] === 'run') return prior;
      if (command.includes('/actions/runs/')) return JSON.stringify(run);
      if (command.endsWith('/statuses')) return JSON.stringify([{ state: ready ? 'success' : 'pending' }]);
      return JSON.stringify([{
        sha, environment: 'Production – lanzo-pos',
        creator: { login: 'vercel[bot]' }, id: 1
      }]);
    }
    assert.equal(program, 'supabase');
    const directory = path.join(cwd, 'supabase/migrations');
    if (command === '--version') return '2.79.0';
    if (command === 'link --project-ref ' + spec.project) {
      fs.mkdirSync(path.join(cwd, 'supabase/.temp'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'supabase/.temp/project-ref'), spec.project);
      return '';
    }
    if (command === 'migration list --linked') return remoteOutput([...remote, ...(pushed ? [version] : [])]);
    if (command.startsWith('db query --linked')) {
      probes++;
      const ledger = changedLedger && probes === 2 ? 'c'.repeat(64) : '31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d';
      return csv(pushed ? candidateSql : 'pending', ledger);
    }
    if (command === 'db push --linked --dry-run') {
      assert.equal(fs.readdirSync(directory).filter(name => name.endsWith('.sql') && !name.endsWith('_historical_guard.sql')).length, 1);
      assert.equal(fs.readdirSync(directory).length, 417);
      if (tamper) fs.appendFileSync(path.join(directory, spec.candidateFile), ' ');
      return 'DRY RUN: migrations will *not* be pushed to the database.\nWould push these migrations:\n • '
        + spec.candidateFile + '\nFinished supabase db push.\n';
    }
    assert.equal(command, 'db push --linked --yes');
    pushes += 1;
    pushed = true;
    return '';
  };
  return { exec, temp, start: inputs => release({ ...inputs, RUNNER_TEMP: temp }, exec), pushes: () => pushes };
}

test('READY plus independent DRY_RUN then APPLY pushes exactly one pinned migration', t => {
  const rehearsal = simulate(t);
  const marker = rehearsal.start(env);
  assert.equal(rehearsal.pushes(), 0);
  const deployment = simulate(t, { prior: marker });
  assert.match(deployment.start(apply), /Verified 20270101013000/u);
  assert.equal(deployment.pushes(), 1);
});

test('no remote write follows missing proof, non-READY deployment, changed ledger or candidate bytes', t => {
  const marker = simulate(t).start(env);
  for (const options of [{ ready: false }, { prior: '' }, { changedLedger: true }, { tamper: true }]) {
    const trial = simulate(t, { prior: marker, ...options });
    assert.throws(() => trial.start(apply));
    assert.equal(trial.pushes(), 0);
  }
});

test('canonical workflow route excludes the new version and release has isolated permissions', () => {
  const workflow = fs.readFileSync(path.join(workspace, '.github/workflows/supabase-production-migrations.yml'), 'utf8');
  const job = workflow.split('  s41:')[1].split('  canonical-migration-deploy:')[0];
  assert.ok(job.includes("if: inputs.isolated_release == 'pos_direct_authority_s41'"));
  assert.ok(job.includes('environment: production'));
  assert.ok(job.includes('s41-overlay.node-test.mjs'));
  assert.ok(job.includes('s41-overlay.mjs'));
  assert.ok(workflow.includes("canonical-migration-deploy:\n    if: inputs.isolated_release == 'none'"));
  assert.ok(workflow.includes('*,20270101013000,*'));
});

// Exercise the real command wrapper while keeping every external call local.
function failedCommand(t, failure, inputs = env, stopAt = 'link') {
  const { exec, temp } = simulate(t);
  const calls = [];
  const mock = t.mock.method(childProcess, 'execFileSync', (program, args, { cwd }) => {
    if (program === 'supabase') {
      calls.push(args[0]);
      if (args[0] === stopAt) throw Object.assign(new Error('private fixture'), failure);
    }
    return exec(cwd, program, args);
  });
  syncBuiltinESMExports();
  try {
    let message;
    assert.throws(() => release({ ...inputs, RUNNER_TEMP: temp }), error => {
      assert.deepEqual(Object.keys(error), []);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack, /private fixture|fakePass|fakeToken|::warning::/u);
      message = error.message;
      return true;
    });
    assert.deepEqual(calls, stopAt === 'link' ? ['--version', 'link'] : ['--version']);
    assert.deepEqual(fs.readdirSync(temp), []);
    return message;
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

const diagnostic = (category, phase = 'unknown') =>
  'supabase link failed phase=' + phase + ' category=' + category;

test('link failure aborts both modes before list, probe or push and discards private output', t => {
  for (const inputs of [env, apply]) {
    assert.equal(failedCommand(t, {
      status: 1, stdout: 'postgres://user:fakePass@host/db\n::warning::fakeToken',
      stderr: 'Unexpected error retrieving remote project status: {"message":"Unauthorized","token":"fakeToken"}'
    }, inputs), diagnostic('authentication_rejected', 'project_status'));
  }
});

test('link reports only closed categories from CLI and child process evidence', t => {
  for (const [failure, category, phase] of [
    [{ stdout: Buffer.from('HTTP/2 403 Forbidden') }, 'authorization_denied'],
    [{ stderr: 'HTTP status 429' }, 'rate_limited'],
    [{ stderr: 'HTTP/1.1 502 Bad Gateway' }, 'http_error'],
    [{ stderr: 'Authorization failed for the access token and project ref pair: fakeToken' }, 'unknown', 'api_keys'],
    [{ stderr: 'failed to get api keys: fakeToken' }, 'unknown', 'api_keys'],
    [{ stderr: 'Invalid access token' }, 'authentication_rejected'],
    [{ stderr: 'failed to get api keys: dial tcp: lookup private: no such host' }, 'dns_error', 'api_keys'],
    [{ stderr: 'failed to retrieve remote project status: i/o timeout' }, 'network_timeout', 'project_status'],
    [{ stderr: 'dial tcp: connection refused' }, 'network_error'],
    [{ stderr: 'tls: failed to verify certificate: x509: certificate expired' }, 'tls_error'],
    [{ stderr: 'failed to parse config: fakePass' }, 'configuration_error', 'configuration'],
    [{ stderr: 'open supabase/.temp/project-ref: permission denied' }, 'filesystem_error'],
    [{ code: 'ENOENT' }, 'process_error', 'process'],
    [{ signal: 'SIGKILL', status: null }, 'process_error', 'process']
  ]) assert.equal(failedCommand(t, failure), diagnostic(category, phase));
});

test('ambiguous or conflicting link evidence stays unknown and other commands are unchanged', t => {
  for (const failure of [
    { stdout: 'postgres://forbidden:unauthorized@host/db' },
    { status: 0, stderr: 'HTTP 401' },
    { status: 1 }, { status: 403, stdout: 'password=401' },
    { signal: 'fakePass', code: 'fakeToken', stderr: '::warning::category=authorization_denied' },
    { stderr: 'HTTP 401', stdout: 'HTTP 403' },
    { stderr: 'HTTP 502\nHTTP 503' },
    { stderr: 'failed to get api keys: i/o timeout', stdout: 'HTTP 403' },
    { stderr: 'failed to retrieve remote project status: no such host', stdout: 'failed to get api keys: no such host' }
  ]) assert.equal(failedCommand(t, failure), diagnostic('unknown'));
  assert.equal(failedCommand(t, { stderr: 'HTTP 403' }, env, '--version'), 'supabase --version failed');
});
