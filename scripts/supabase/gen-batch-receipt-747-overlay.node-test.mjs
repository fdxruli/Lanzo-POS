import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spec, release, remoteOnly, gitOnly, checkHistory, checkProbe, validateDispatch, verifyProof, proof } from './gen-batch-receipt-747-overlay.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const candidate = fs.readFileSync(path.join(workspace, 'supabase/migrations', spec.candidateFile));
const sha = 'a'.repeat(40);
const version = spec.candidateVersion;
const env = {
  GITHUB_REF: 'refs/heads/main', GITHUB_WORKSPACE: workspace, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'fdxruli/Lanzo-POS',
  RELEASE_PACKAGE: spec.package, STANDARD_PACKAGE: 'canonical', EXPECTED_GIT_SHA: sha, EXPECTED_VERSIONS: version,
  SUPABASE_ACCESS_TOKEN: 'fixture', SUPABASE_DB_PASSWORD: 'fixture', MODE: 'DRY_RUN', GITHUB_RUN_ID: '101'
};
const apply = { ...env, MODE: 'APPLY', GITHUB_RUN_ID: '102', DRY_RUN_RUN_ID: '101', APPLY_CONFIRMATION: 'APPLY ' + version };
const run = { id: 101, status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
  repository: { full_name: env.GITHUB_REPOSITORY }, head_branch: 'main', head_sha: sha,
  path: '.github/workflows/supabase-production-migrations.yml' };
// The PR forked before #745. Only the test models the reviewed main tree.
const rows = execFileSync('git', ['ls-tree', 'HEAD:supabase/migrations'], { cwd: workspace, encoding: 'utf8' }).trimEnd().split('\n')
  .filter(row => row.split('\t')[1].slice(0, 14) <= version);
if (!rows.some(line => line.includes('20261226180000_'))) {
  rows.push('100644 blob a165f2829f606dc3b7338422db7231ed117048dd\t20261226180000_stats_business_insights_02.sql');
}
const tree = rows.sort((a, b) => a.split('\t')[1].localeCompare(b.split('\t')[1])).join('\n');
const remote = rows.map(row => row.split('\t')[1].slice(0, 14)).filter(v => v !== version && !gitOnly.includes(v)).concat(remoteOnly).sort();
const pin = 'f388de8e993061a8b6d474f3af4e5c567b2f040b007cc08055c9b1fb6e3f569f';
const csv = (recorded = 'pending', hash = 'b') => 'ledger,groups_count,lots_hash,verified,candidate_sql\n'
  + [pin, 2, hash.repeat(64), 'true', recorded].join(',');
const dry = 'DRY RUN: migrations will *not* be pushed to the database.\nWould push these migrations:\n • '
  + spec.candidateFile + '\nFinished supabase db push.\n';

test('only 25 exact remote-only and 14 Git-only versions are admitted', () => {
  assert.deepEqual([remote.length, remoteOnly.length, gitOnly.length], [410, 25, 14]);
  assert.deepEqual(checkHistory(tree, remote, false), remote);
  for (const changed of [remote.slice(1), [...remote, version], [...remote, gitOnly[0]],
    remote.map(v => v === remoteOnly[0] ? '20261006224033' : v)]) {
    assert.throws(() => checkHistory(tree, changed, false));
  }
  assert.throws(() => checkHistory(tree.replace('100644', '100755'), remote, false));
  assert.throws(() => checkHistory(tree, remote, true));
});

test('malformed probe, altered history, permissions or applied SQL fail closed', () => {
  for (const bad of [csv().replace(pin, sha), csv().replace(',2,', ',3,'), csv().replace('true', 'false'), csv() + '\n' + csv()]) {
    assert.throws(() => checkProbe(bad, candidate, false));
  }
  assert.throws(() => checkProbe(csv('deadbeef'), candidate, true));
  assert.equal(checkProbe(csv(candidate.toString('hex')), candidate, true), checkProbe(csv(), candidate, false));
});

test('APPLY requires an explicit confirmation and a unique prior dispatch for this SHA and baseline', () => {
  for (const bad of [{ MODE: 'other' }, { EXPECTED_VERSIONS: version + ',20261226180000' }, { GITHUB_REF: 'refs/heads/test' },
    { STANDARD_PACKAGE: 'stats_business_only_02' }, { APPLY_CONFIRMATION: '' }, { DRY_RUN_RUN_ID: '102' }, { DRY_RUN_RUN_ID: '' }]) {
    assert.throws(() => validateDispatch({ ...apply, ...bad }));
  }
  const marker = proof(sha, '101', 'baseline');
  for (const bad of [{ conclusion: 'failure' }, { event: 'push' }, { head_sha: 'b'.repeat(40) }, { id: 102 }, { path: 'other' }]) {
    assert.throws(() => verifyProof(apply, { ...run, ...bad }, marker, 'baseline'));
  }
  for (const log of ['', marker + '\n' + marker, proof(sha, '101', 'changed')]) {
    assert.throws(() => verifyProof(apply, run, log, 'baseline'));
  }
});

// No network, CLI or SQL execution. Exercise the exact dispatch orchestration.
function simulate(t, { prior = '', ready = true, plan = dry, change = 0, tamper = false, stale = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-747-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  let pushed = 0, probes = 0, checks = 0;
  const exec = (cwd, program, args) => {
    const cmd = args.join(' ');
    if (program === 'git') {
      if (args[0] === 'ls-tree') return tree;
      if (args[0] === 'ls-remote' && ++checks === 2 && stale) return 'c'.repeat(40);
      return sha;
    }
    if (program === 'gh') {
      if (args[0] === 'run') return prior;
      if (cmd.includes('actions/runs/')) return JSON.stringify(run);
      if (cmd.endsWith('/statuses')) return JSON.stringify([{ state: ready ? 'success' : 'pending' }]);
      return JSON.stringify([{ sha, environment: 'Production – lanzo-pos', creator: { login: 'vercel[bot]' }, id: 1 }]);
    }
    assert.equal(program, 'supabase');
    const dir = path.join(cwd, 'supabase/migrations');
    if (cmd === '--version') return '2.79.0';
    if (cmd === 'link --project-ref ' + spec.project) {
      fs.mkdirSync(path.join(cwd, 'supabase/.temp'));
      fs.writeFileSync(path.join(cwd, 'supabase/.temp/project-ref'), spec.project);
      return '';
    }
    if (cmd === 'migration list --linked') return [...remote, ...(pushed ? [version] : [])].map(v => ' | ' + v + ' | ').join('\n');
    if (cmd.startsWith('db query --linked')) return csv(pushed ? candidate.toString('hex') : 'pending', ++probes === change ? 'c' : 'b');
    if (cmd === 'db push --linked --dry-run') {
      assert.deepEqual(fs.readdirSync(dir).filter(name => !name.endsWith('_historical_guard.sql')), [spec.candidateFile]);
      if (tamper) fs.appendFileSync(path.join(dir, spec.candidateFile), ' ');
      return plan;
    }
    assert.equal(cmd, 'db push --linked --yes');
    pushed++;
  };
  return { start: inputs => release({ ...inputs, RUNNER_TEMP: temp }, exec), pushes: () => pushed };
}

test('READY → independent DRY_RUN → exactly one push → verified unchanged history and lots', t => {
  const preview = simulate(t);
  const prior = preview.start(env);
  assert.equal(preview.pushes(), 0);
  const deployment = simulate(t, { prior });
  assert.match(deployment.start(apply), /Verified 20261227120000/);
  assert.equal(deployment.pushes(), 1);
});

test('no push without proof or READY, or after plan, branch, lot or candidate drift', t => {
  const prior = simulate(t).start(env);
  for (const options of [{ prior: '' }, { ready: false }, { change: 2 }, { tamper: true }, { stale: true },
    { plan: dry.replace('Finished', ' • 20261226180000_extra.sql\nFinished') }]) {
    const trial = simulate(t, { prior, ...options });
    assert.throws(() => trial.start(apply));
    assert.equal(trial.pushes(), 0);
  }
  const changed = simulate(t, { prior, change: 3 });
  assert.throws(() => changed.start(apply), /post-apply integrity/);
  assert.equal(changed.pushes(), 1);
});
