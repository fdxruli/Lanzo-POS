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
  package: 'pos_direct_authority_s41',
  project: 'odlrhijtfyavryeqivaa',
  candidateFile: '20270101013000_pos_direct_authority_s41.sql',
  candidateSha256: '2040bf997705bb0e691dcc6374b1e929d7f4d6f057cdd057042729af70f4b8cc',
  candidateVersion: '20270101013000',
  expectedVersions: '20270101013000'
});

const catalogVersion = '20261230130000';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const baselineLedgerPin = '31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d';
const originalVersionsPin = '2c94e88c01956d6323e95e62351dbc304247c1453156a0c079999e8ccb402db3';
const probePin = '84868a486fc9ab39a68a8fc075e5a8ebe03d174e4916d0f37f444798f10fe481';

// Both pinned releases use the same CLI, staging, proof and deployment guards.
export function directRelease({ spec, baselineVersionsPin, historySize, proofPrefix, compileProbe, verifyInstalled = false }) {
  const version = spec.candidateVersion;
  function checkHistory(tree, remote, applied) {
    const rows = tree.trimEnd().split('\n').filter(Boolean);
    const candidateRows = rows.filter(row => row.endsWith('\t' + spec.candidateFile));
    assert.equal(candidateRows.length, 1, 'candidate missing or ambiguous');
    const localVersions = rows.map(row => row.split('\t')[1].slice(0, 14));
    assert.ok(localVersions.every(value => /^\d{14}$/.test(value)), 'invalid Git migration identity');
    const expectedPrior = localVersions
      .filter(value => value !== version && value !== catalogVersion && !gitOnly.includes(value))
      .concat(remoteOnly, catalogVersion)
      .sort();
    assert.equal(expectedPrior.length, historySize, 'unexpected pinned Git and remote baseline size');
    assert.equal(digest(expectedPrior.join(',')), baselineVersionsPin, 'migration baseline version set drift');
    const previous = remote.filter(value => value !== version);
    assert.equal(remote.length - previous.length, Number(applied), 'unexpected candidate migration state');
    assert.equal(previous.length, expectedPrior.length, 'unexpected remote baseline size');
    assert.equal(digest(previous.join(',')), baselineVersionsPin, 'remote production migration version drift');
    assert.deepEqual(previous, expectedPrior, 'remote version set differs from reviewed baseline');
    return previous;
  }

  function checkProbe(csv, bytes, applied) {
    const lines = csv.trim().split(/\r?\n/)
      .filter(line => line !== '(1 row)' && line !== 'Connecting to remote database...')
      .map(line => line.split(',').map(value => value.replace(/^"([^"]*)"$/, '$1')).join(','));
    assert.equal(lines.length, 2, 'ambiguous read-only production probe');
    assert.equal(lines[0], 'baseline_ledger,baseline_ok,writers_ok,authority_ok,candidate_sql');
    const [ledger, baselineOk, rpcOk, authorityOk, recorded, ...extra] = lines[1].split(',');
    assert.ok(['true','t'].includes(authorityOk), 'S41 dark installation drift');
    const expected = applied ? digest(JSON.stringify(parseSqlStatements(bytes.toString('utf8')))) : 'pending';
    assert.equal(recorded, expected, 'recorded candidate SQL differs from pinned bytes');
    assert.ok(!extra.length && ledger === baselineLedgerPin, 'historical ledger drift');
    assert.ok(['true', 't'].includes(baselineOk), 'PR #759 history row or migration identity is not verified');
    assert.ok(['true', 't'].includes(rpcOk), 'financial graph definition, owner, ACL or security changed');
    return [ledger, baselineOk, rpcOk].join(':');
  }

  const marker = "do $$ begin raise exception 'Historical ledger drift'; end $$;\n";
  function stage(directory, previous, bytes) {
    assertCandidatePin(bytes, spec);
    const write = (filename, content) => fs.writeFileSync(path.join(directory, filename), content, {
      mode: 0o600, flag: 'wx'
    });
    for (const historicalVersion of previous) write(historicalVersion + '_historical_guard.sql', marker);
    write(spec.candidateFile, bytes);
  }

  function verifyStage(directory, remote, applied) {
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

  function validateDispatch(env) {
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

  function proof(sha, id, baseline) {
    return proofPrefix + digest(JSON.stringify([spec, 'DRY_RUN', sha, id, baseline]));
  }

  function verifyProof(env, run, log, baseline) {
    assert.ok(run.status === 'completed' && run.conclusion === 'success'
      && run.event === 'workflow_dispatch' && run.repository.full_name === env.GITHUB_REPOSITORY
      && run.head_branch === 'main' && run.head_sha === env.EXPECTED_GIT_SHA
      && String(run.id) === env.DRY_RUN_RUN_ID
      && run.path === '.github/workflows/supabase-production-migrations.yml', 'invalid prior DRY_RUN');
    assert.deepEqual(log.match(new RegExp(proofPrefix + '[a-f0-9]{64}\\b', 'gu')),
      [proof(env.EXPECTED_GIT_SHA, env.DRY_RUN_RUN_ID, baseline)],
      'missing or mismatched independent DRY_RUN proof');
  }

  // CLI failures can contain response bodies and connection strings. Only
  // return literals, never matching substrings or the original exception.
  function linkDiagnostic({ stdout, stderr, status, signal, code }) {
    const output = [stdout, stderr].filter(value => typeof value === 'string' || Buffer.isBuffer(value))
      .join('\n').replace(/\x1b\[[0-9;]*m/gu, '')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/giu, '');
    const phases = new Set();
    const categories = new Set();
    if (/retriev(?:e|ing) remote project status/iu.test(output)) phases.add('project_status');
    if (/failed to get api keys|authorization failed for the access token and project ref pair|anon key not found/iu.test(output)) {
      phases.add('api_keys');
    }
    if (/failed to (?:parse|load|read|decode) config\b|error parsing config\b/iu.test(output)) {
      phases.add('configuration');
    }

    const http = new Set(Array.from(output.matchAll(/\bHTTP(?:\/\d(?:\.\d)?)?(?: status(?: code)?)?[: ]+([45]\d\d)\b/giu),
      match => match[1]));
    for (const value of http) {
      categories.add(({ 401: 'authentication_rejected', 403: 'authorization_denied', 429: 'rate_limited' })[value] ?? 'http_error');
    }
    for (const [pattern, category] of [
      [/\b(?:failed to (?:parse|decode) config|error parsing config)\b/iu, 'configuration_error'],
      [/\b(?:unauthorized|invalid access token|access token expired|authentication failed|invalid jwt)\b/iu, 'authentication_rejected'],
      [/\b(?:forbidden|insufficient privileges)\b/iu, 'authorization_denied'],
      [/\b(?:no such host|ENOTFOUND|EAI_AGAIN|temporary failure in name resolution)\b/iu, 'dns_error'],
      [/\b(?:i\/o timeout|context deadline exceeded|ETIMEDOUT|connection timed out)\b/iu, 'network_timeout'],
      [/\b(?:connection refused|connection reset by peer|network is unreachable|ECONNREFUSED)\b/iu, 'network_error'],
      [/\b(?:tls:|x509:|TLS handshake failure|certificate verify failed)/iu, 'tls_error'],
      [/\b(?:open|mkdir|write|rename) [^\n]{1,1024}: (?:permission denied|read-only file system|no space left on device|no such file or directory)\b/iu, 'filesystem_error']
    ]) {
      if (pattern.test(output)) categories.add(category);
    }
    if (['ENOENT', 'EACCES', 'ENOBUFS', 'ENOMEM', 'EAGAIN', 'ETIMEDOUT'].includes(code)
      || ['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGABRT', 'SIGSEGV'].includes(signal)) {
      phases.add('process');
      categories.add('process_error');
    }
    if (http.size > 1 || phases.size > 1 || categories.size > 1 || status === 0) {
      return 'phase=unknown category=unknown';
    }
    const [phase = 'unknown'] = phases;
    const [category = 'unknown'] = categories;
    return 'phase=' + phase + ' category=' + category;
  }

  function command(cwd, program, args, combined = false) {
    try {
      return execFileSync(combined ? 'bash' : program,
        combined ? ['-c', 'exec "$@" 2>&1', '--', program, ...args] : args,
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
    } catch (error) {
      if (program === 'supabase' && args[0] === 'link') {
        throw new Error('supabase link failed ' + linkDiagnostic(error));
      }
      throw new Error(program + ' ' + args[0] + ' failed');
    }
  }

  function release(env, exec = command) {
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
    const probe = path.join(workspace, 'scripts/supabase/s41-catalog-probe.sql');
    assert.equal(digest(fs.readFileSync(probe)), probePin, 'release probe drift');
    const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 's41.'));
    const directory = path.join(root, 'supabase/migrations');
    const cli = (...args) => exec(root, 'supabase', args);
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(root, 'supabase'), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(workspace, 'supabase/config.toml'), path.join(root, 'supabase/config.toml'));
      assert.equal(cli('--version').trim(), '2.79.0');
      assert.ok(env.SUPABASE_DB_PASSWORD && env.SUPABASE_ACCESS_TOKEN, 'release credentials unavailable');
      cli('link', '--project-ref', spec.project);
      const audit = path.join(root, 'catalog.sql');
      fs.writeFileSync(audit, compileProbe(fs.readFileSync(probe, 'utf8')));
      let alreadyInstalled = false;
      const inspect = (applied, initial = false) => {
        assert.equal(fs.readFileSync(path.join(root, 'supabase/.temp/project-ref'), 'utf8').trim(), spec.project);
        const remote = remoteVersionsFromList(cli('migration', 'list', '--linked'));
        if (initial && verifyInstalled && remote.includes(version)) {
          alreadyInstalled = true;
          applied = true;
        }
        const previous = checkHistory(tree, remote, applied);
        if (initial) stage(directory, previous, bytes);
        verifyStage(directory, remote, applied);
        return checkProbe(cli('db', 'query', '--linked', '--output', 'csv', '--file', audit), bytes, applied);
      };
      const baseline = inspect(false, true);
      if (alreadyInstalled) {
        assert.equal(inspect(true), baseline, 'installed release drift');
        target();
        return 'Already installed and verified ' + version + '. No push or new proof.';
      }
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
      return 'Verified ' + version + ', exact SQL, historical ledger and financial graph';
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  return { checkHistory, checkProbe, stage, verifyStage, validateDispatch, proof, verifyProof, release };
}

export const { checkHistory, checkProbe, stage, verifyStage, validateDispatch, proof, verifyProof, release } = directRelease({
  spec, baselineVersionsPin: originalVersionsPin, historySize: 416,
  proofPrefix: 'POS_DIRECT_AUTHORITY_S41_PROOF:', compileProbe: sql => sql
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = release(process.env);
  if (process.env.MODE === 'DRY_RUN') {
    console.log('Verified 416 historical versions, #759 migration identity and financial graph catalog. Only pending migration:',
      spec.candidateFile, spec.candidateSha256);
  }
  console.log(result);
}
