import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remoteOnly, gitOnly } from './gen-batch-receipt-747-overlay.mjs';
import { spec, release, checkHistory, checkProbe, validateDispatch, verifyProof, proof } from './sales-history-receipt-748-overlay.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const candidate = fs.readFileSync(path.join(workspace, 'supabase/migrations', spec.candidateFile));
const sha = 'a'.repeat(40);
const version = spec.candidateVersion;
const env = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_WORKSPACE: workspace, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'fdxruli/Lanzo-POS',
  RELEASE_PACKAGE: spec.package, STANDARD_PACKAGE: 'canonical', EXPECTED_GIT_SHA: sha, EXPECTED_VERSIONS: version,
  SUPABASE_ACCESS_TOKEN: 'fixture', SUPABASE_DB_PASSWORD: 'fixture', MODE: 'DRY_RUN', GITHUB_RUN_ID: '101'
};
const apply = { ...env, MODE: 'APPLY', GITHUB_RUN_ID: '102', DRY_RUN_RUN_ID: '101', APPLY_CONFIRMATION: 'APPLY ' + version };
const run = { id: 101, status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
  repository: { full_name: env.GITHUB_REPOSITORY }, head_branch: 'main', head_sha: sha,
  path: '.github/workflows/supabase-production-migrations.yml' };
// Use the real reviewed tree and the unchanged remote-only/Git-only sets from #747.
const rows = execFileSync('git', ['ls-tree', 'HEAD:supabase/migrations'], { cwd: workspace, encoding: 'utf8' })
  .trimEnd().split('\n').filter(row => row.split('\t')[1].slice(0, 14) <= version);
const tree = rows.join('\n');
const remote = rows.map(row => row.split('\t')[1].slice(0, 14)).filter(v => v !== version && !gitOnly.includes(v)).concat(remoteOnly).sort();
const pin = '5d3a255b872e909d211e3e98008efa19593a24b59e3a448e4add88b5aa2c1dbc';
const statements = 'a37027c9b778380ac02354e405455cc43ca10a2968fbd054e9af29ca0cfffda5';
const csv = (recorded = 'pending', ledger = pin) => 'ledger,verified,candidate_sql\n'
  + [ledger, 'true', recorded].join(',');
const dry = 'DRY RUN: migrations will *not* be pushed to the database.\nWould push these migrations:\n • '
  + spec.candidateFile + '\nFinished supabase db push.\n';

test('only 25 exact remote-only and 14 Git-only versions are admitted', () => {
  assert.deepEqual([remote.length, remoteOnly.length, gitOnly.length], [411, 25, 14]);
  assert.deepEqual(checkHistory(tree, remote, false), remote);
  for (const changed of [[...remote, '20261008180000'], remote.slice(1), [...remote, version], [...remote, gitOnly[0]],
    remote.map(v => v === remoteOnly[0] ? '20261006224033' : v)]) {
    assert.throws(() => checkHistory(tree, changed, false));
  }
  assert.throws(() => checkHistory(tree.replace('100644', '100755'), remote, false));
  assert.throws(() => checkHistory(tree, remote, true));
});

test('malformed probe, altered history, permissions or applied SQL fail closed', () => {
  for (const bad of [csv().replace(pin, sha), csv().replace('pending', statements), csv().replace('true', 'false'), csv() + '\n' + csv()]) {
    assert.throws(() => checkProbe(bad, candidate, false));
  }
  assert.throws(() => checkProbe(csv('deadbeef'), candidate, true));
  assert.throws(() => checkProbe(csv(), candidate, true));
  assert.throws(() => checkProbe(csv(statements), Buffer.concat([candidate, Buffer.from('select 1;')]), true));
  assert.throws(() => checkProbe(csv(statements).replace('true', 'false'), candidate, true));
  assert.equal(checkProbe(csv(statements), candidate, true), checkProbe(csv(), candidate, false));
});

test('APPLY requires an explicit confirmation and a unique prior dispatch for this SHA and baseline', () => {
  for (const bad of [{ APPLY_CONFIRMATION: 'APPLY 20261228120000 ' }, { MODE: 'other' }, { GITHUB_EVENT_NAME: 'push' }, { EXPECTED_VERSIONS: version + ',20261226180000' }, { GITHUB_REF: 'refs/heads/test' },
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
function simulate(t, { prior = '', ready = true, plan = dry, change = 0, tamper = false, stale = false, preview = false, wrongProject = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-748-test-'));
  t.after(() => {
    assert.deepEqual(fs.readdirSync(temp), []);
    fs.rmSync(temp, { recursive: true, force: true });
  });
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
      return JSON.stringify([{ sha, environment: preview ? 'Preview – lanzo-pos' : 'Production – lanzo-pos', creator: { login: 'vercel[bot]' }, id: 1 }]);
    }
    assert.equal(program, 'supabase');
    const dir = path.join(cwd, 'supabase/migrations');
    if (cmd === '--version') return '2.79.0';
    if (cmd === 'link --project-ref ' + spec.project) {
      fs.mkdirSync(path.join(cwd, 'supabase/.temp'));
      fs.writeFileSync(path.join(cwd, 'supabase/.temp/project-ref'), wrongProject ? 'preview' : spec.project);
      return '';
    }
    if (cmd === 'migration list --linked') return [...remote, ...(pushed ? [version] : [])].map(v => ' | ' + v + ' | ').join('\n');
    if (cmd.startsWith('db query --linked')) return csv(pushed ? statements : 'pending', ++probes === change ? 'c'.repeat(64) : pin);
    if (cmd === 'db push --linked --dry-run') {
      assert.deepEqual(fs.readdirSync(dir).filter(name => !name.endsWith('_historical_guard.sql')), [spec.candidateFile]);
      assert.equal(fs.readdirSync(dir).length, 412);
      assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('20261008180000')));
      assert.equal(fs.statSync(cwd).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(dir, spec.candidateFile)).mode & 0o077, 0);
      if (tamper) fs.appendFileSync(path.join(dir, spec.candidateFile), ' ');
      return plan;
    }
    assert.equal(cmd, 'db push --linked --yes');
    pushed++;
  };
  return { start: inputs => release({ ...inputs, RUNNER_TEMP: temp }, exec), pushes: () => pushed };
}

test('READY → independent DRY_RUN → exactly one push → verified unchanged history and exact SQL', t => {
  const rehearsal = simulate(t);
  const prior = rehearsal.start(env);
  assert.equal(rehearsal.pushes(), 0);
  const deployment = simulate(t, { prior });
  assert.match(deployment.start(apply), /Verified 20261228120000/);
  assert.equal(deployment.pushes(), 1);
});

test('no push without proof or READY, or after plan, branch, ledger or candidate drift', t => {
  const prior = simulate(t).start(env);
  for (const options of [{ preview: true }, { wrongProject: true }, { prior: '' }, { ready: false }, { change: 2 }, { tamper: true }, { stale: true },
    { plan: dry.replace('Finished', ' • 20261226180000_extra.sql\nFinished') }]) {
    const trial = simulate(t, { prior, ...options });
    assert.throws(() => trial.start(apply));
    assert.equal(trial.pushes(), 0);
  }
  const changed = simulate(t, { prior, change: 3 });
  assert.throws(() => changed.start(apply), /production history changed/);
  assert.equal(changed.pushes(), 1);
});

test('catalog pins match the CRLF wrapper and the exact approved replacements', () => {
  const probe = fs.readFileSync(path.join(workspace, 'scripts/supabase/sales-history-receipt-748-catalog-probe.sql'), 'utf8');
  const sql = candidate.toString('utf8');
  const hash = source => createHash('sha256').update(source).digest('hex');
  assert.equal(hash(candidate), spec.candidateSha256);
  // F02 created the v2 wrapper from the folio wrapper with one additional parameter.
  const wrapper = fs.readFileSync(path.join(workspace,
    'supabase/migrations/20260906000110_cloud_layaways_completed_history_sale_folio_r1.sql'), 'utf8')
    .split('$function$')[1].replaceAll('\r\n', '\n')
    .replace('pos_get_sales_final_history_unlimited(', 'pos_get_sales_final_history_unlimited_v2(')
    .replace('$17, $18', '$17, $18, $19');
  const join = "and s.id = history_row.row_data->>'id'";
  const after = wrapper.replace('end\n      order by ordinal', sql.split('$fields$')[1])
    .replace(join, join + sql.split('$joins$')[1]);
  assert.notEqual(wrapper, after);
  assert.ok(probe.includes(hash(wrapper.replaceAll('\n', '\r\n'))));
  assert.ok(probe.includes(hash(after)));
});

test('canonical route excludes the isolated version and the release uses only production', () => {
  const workflow = fs.readFileSync(path.join(workspace, '.github/workflows/supabase-production-migrations.yml'), 'utf8');
  const job = workflow.split('  sales-history-receipt-748:')[1].split('  canonical-migration-deploy:')[0];
  assert.ok(job.includes("if: inputs.isolated_release == 'sales_history_receipt_748'"));
  assert.ok(job.includes('environment: production'));
  assert.ok(workflow.includes("canonical-migration-deploy:\n    if: inputs.isolated_release == 'none'"));
  assert.ok(workflow.includes('*,20261228120000,*'));
});
