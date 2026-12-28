import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit disposable PostgreSQL fixture acknowledgement required');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only the loopback PostgreSQL fixture is permitted');
assert.match(process.env.PGPORT || '', /^\d+$/u);
assert.equal(process.env.PGDATABASE, 'loy_foundation_01_fixture');
assert.ok(process.env.PSQL_BIN && process.env.LOY_FOUNDATION_01_EVIDENCE_DIR);

const env = process.env;
const psql = env.PSQL_BIN;
const sourceDb = env.PGDATABASE;
const root = process.cwd();
const sqlFile = resolve(root, 'supabase/tests/loy_policy_closed_guard_01_concurrency.sql');
const evidence = resolve(env.LOY_FOUNDATION_01_EVIDENCE_DIR);
const dbFor = scenario => 'loy_close_guard_' + scenario.toLowerCase() + '_' + process.pid;
const args = (database, extra = []) => [
  '-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', env.PGPORT,
  '-d', database, ...extra
];
const run = (database, extra, { allowFailure = false } = {}) => {
  try {
    return execFileSync(psql, args(database, extra), {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 5_000_000
    });
  } catch (error) {
    const output = String(error.stdout || '') + '\n' + String(error.stderr || error.message);
    if (allowFailure) return output;
    throw new Error('PostgreSQL 17 concurrency fixture failed: ' + output);
  }
};
const sourceInfo = run(sourceDb, ['-A', '-t', '-c',
  "select host(inet_server_addr()) || '|' || current_setting('server_version_num')"]);
assert.match(sourceInfo.trim(), /^127\.0\.0\.1\|17\d{4}$/u, 'Unexpected fixture endpoint: ' + sourceInfo);

const results = [];
await mkdir(evidence, { recursive: true });
for (const scenario of ['A', 'B']) {
  const database = dbFor(scenario);
  assert.match(database, /^[a-z0-9_]+$/u);
  try {
    run(sourceDb, ['-c', 'drop database if exists ' + database + ' with (force)']);
    run(sourceDb, ['-c', 'create database ' + database + ' with template ' + sourceDb]);
    const output = run(database, ['-v', 'scenario=' + scenario, '-f', sqlFile]);
    assert.match(output, new RegExp('LOY_CLOSED_GUARD_CONCURRENCY_' + scenario + '_PASS', 'u'), output);
    results.push({ scenario, database, status: 'PASS' });
    await writeFile(resolve(evidence, 'loy-closed-guard-concurrency-' + scenario + '.log'), output, 'utf8');
  } finally {
    run(sourceDb, ['-c', 'drop database if exists ' + database + ' with (force)']);
  }
}
await writeFile(resolve(evidence, 'loy-closed-guard-concurrency.json'),
  JSON.stringify({ postgres: sourceInfo.trim(), results }, null, 2) + '\n', 'utf8');
console.log('PASS PostgreSQL 17: deterministic close/save row-lock scenarios A and B');
