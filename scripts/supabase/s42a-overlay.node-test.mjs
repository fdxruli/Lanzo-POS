import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { remoteOnly, gitOnly } from './gen-batch-receipt-747-overlay.mjs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { proof as priorProof } from './s41-overlay.mjs';
import {
  release,
  checkHistory,
  checkProbe,
  compileProbe,
  proof,
  spec,
  verifyProof,
  validateDispatch
} from './s42a-overlay.mjs';

const sql = readFileSync('supabase/migrations/' + spec.candidateFile);
const prior = readFileSync('scripts/supabase/s41-catalog-probe.sql', 'utf8');
const hash = createHash('sha256')
  .update(JSON.stringify(parseSqlStatements(sql.toString())))
  .digest('hex');
const csv = (recorded) =>
  'baseline_ledger,baseline_ok,writers_ok,authority_ok,candidate_sql\n' +
  '31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d,t,t,t,' +
  recorded;

test('exact 417 versions and one isolated SQL with closed pre/post probes', () => {
  const files = readdirSync('supabase/migrations').filter((name) => name.slice(0, 14) <= spec.candidateVersion);
  const tree = files.map((name) => 'blob\t' + name).join('\n');
  const versions = files
    .map((name) => name.slice(0, 14))
    .filter(
      (version) => !gitOnly.includes(version) && version !== spec.candidateVersion && version !== '20261230130000'
    )
    .concat(remoteOnly, '20261230130000')
    .sort();
  assert.equal(checkHistory(tree, versions, false).length, 417);
  assert.deepEqual(checkHistory(tree, [...versions, spec.candidateVersion], true), versions);
  assert.throws(() => checkHistory(tree, versions.slice(1), false));
  assert.throws(() => checkHistory(tree, [...versions, spec.candidateVersion], false));
  assert.equal(checkProbe(csv('pending'), sql, false), checkProbe(csv(hash), sql, true));
  for (const bad of [csv('pending'), csv(hash).replace(',t,t,t,', ',t,t,f,'), csv(hash + '0')]) {
    assert.throws(() => checkProbe(bad, sql, true));
  }
  assert.throws(() => compileProbe(prior + ' '));
  assert.match(compileProbe(prior), /private\.s42_business/u);
  for (const marker of [
    'pg_get_constraintdef',
    'pg_attribute',
    'convalidated',
    'confrelid',
    'indisvalid',
    'pg_attrdef'
  ])
    assert.ok(compileProbe(prior).includes(marker));
});

test('new workflow route and independent proof bind the new release and main', () => {
  const workflow = readFileSync('.github/workflows/supabase-production-migrations.yml', 'utf8');
  const job = workflow.split('  s42a:')[1].split('  s41:')[0];
  assert.ok(job.includes("if: inputs.isolated_release == 'pos_direct_gateway_s42a'"));
  assert.ok(job.includes('environment: production'));
  assert.ok(job.includes('run: node scripts/supabase/s42a-overlay.mjs'));
  assert.ok(workflow.includes('*,20270101023000,*'));
  const sha = 'b'.repeat(40);
  const env = {
    EXPECTED_GIT_SHA: sha,
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: '12',
    DRY_RUN_RUN_ID: '11',
    MODE: 'APPLY',
    APPLY_CONFIRMATION: 'APPLY ' + spec.candidateVersion,
    GITHUB_REF: 'refs/heads/main',
    EXPECTED_VERSIONS: spec.candidateVersion,
    RELEASE_PACKAGE: spec.package,
    STANDARD_PACKAGE: 'canonical',
    GITHUB_REPOSITORY: 'fdxruli/Lanzo-POS',
    GITHUB_EVENT_NAME: 'workflow_dispatch'
  };
  const run = {
    id: 11,
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
    repository: { full_name: env.GITHUB_REPOSITORY },
    head_branch: 'main',
    head_sha: sha,
    path: '.github/workflows/supabase-production-migrations.yml'
  };
  validateDispatch(env);
  const baseline = checkProbe(csv('pending'), sql, false);
  const marker = proof(sha, '11', baseline);
  verifyProof(env, run, marker, baseline);
  for (const bad of ['', priorProof(sha, '11', baseline), marker + ' ' + marker]) {
    assert.throws(() => verifyProof(env, run, bad, baseline));
  }
  assert.throws(() => validateDispatch({ ...env, APPLY_CONFIRMATION: 'APPLY 20270101013000' }));
});

test('simulated release stages only S42A, verifies APPLY and never pushes an installed version', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 's42a-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  const env = {
    EXPECTED_GIT_SHA: sha,
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: '11',
    MODE: 'DRY_RUN',
    GITHUB_WORKSPACE: process.cwd(),
    RUNNER_TEMP: temp,
    SUPABASE_ACCESS_TOKEN: 'fixture',
    SUPABASE_DB_PASSWORD: 'fixture',
    GITHUB_REF: 'refs/heads/main',
    EXPECTED_VERSIONS: spec.candidateVersion,
    RELEASE_PACKAGE: spec.package,
    STANDARD_PACKAGE: 'canonical',
    GITHUB_REPOSITORY: 'fdxruli/Lanzo-POS',
    GITHUB_EVENT_NAME: 'workflow_dispatch'
  };
  const files = readdirSync('supabase/migrations').filter((name) => name.slice(0, 14) <= spec.candidateVersion);
  const versions = files
    .map((name) => name.slice(0, 14))
    .filter(
      (version) => !gitOnly.includes(version) && version !== spec.candidateVersion && version !== '20261230130000'
    )
    .concat(remoteOnly, '20261230130000')
    .sort();
  let marker = '';
  let pushes = 0;
  let plans = 0;
  const exec = (cwd, program, args) => {
    if (program === 'git') return args[0] === 'ls-tree' ? files.map((name) => 'blob\t' + name).join('\n') : sha;
    if (program === 'gh') {
      if (args[0] === 'run') return marker;
      if (args[1].includes('/actions/runs/'))
        return JSON.stringify({
          id: 11,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          repository: { full_name: env.GITHUB_REPOSITORY },
          head_branch: 'main',
          head_sha: sha,
          path: '.github/workflows/supabase-production-migrations.yml'
        });
      if (args[1].endsWith('/statuses')) return '[{"state":"success"}]';
      return JSON.stringify([{ sha, environment: 'Production – lanzo-pos', creator: { login: 'vercel[bot]' }, id: 1 }]);
    }
    assert.equal(program, 'supabase');
    if (args[0] === '--version') return '2.79.0';
    if (args[0] === 'link') {
      mkdirSync(join(cwd, 'supabase/.temp'));
      writeFileSync(join(cwd, 'supabase/.temp/project-ref'), spec.project);
      return '';
    }
    if (args[0] === 'migration') return 'Local | Remote | Time\n' + versions.map((v) => ' | ' + v + ' | ').join('\n');
    if (args[1] === 'query') {
      assert.equal(readFileSync(args.at(-1), 'utf8'), compileProbe(prior));
      return csv(pushes ? hash : 'pending');
    }
    if (args.at(-1) === '--dry-run') {
      plans++;
      assert.equal(readdirSync(join(cwd, 'supabase/migrations')).length, 418);
      return (
        'DRY RUN: migrations will *not* be pushed to the database.\nWould push these migrations:\n • ' +
        spec.candidateFile +
        '\nFinished supabase db push.\n'
      );
    }
    assert.deepEqual(args, ['db', 'push', '--linked', '--yes']);
    pushes++;
    versions.push(spec.candidateVersion);
    return '';
  };
  marker = release(env, exec);
  assert.match(marker, /^POS_DIRECT_GATEWAY_S42A_PROOF:/u);
  const apply = {
    ...env,
    MODE: 'APPLY',
    GITHUB_RUN_ID: '12',
    DRY_RUN_RUN_ID: '11',
    APPLY_CONFIRMATION: 'APPLY ' + spec.candidateVersion
  };
  assert.match(release(apply, exec), /^Verified/u);
  assert.match(release(apply, exec), /^Already installed/u);
  assert.deepEqual([plans, pushes], [2, 1]);
});
