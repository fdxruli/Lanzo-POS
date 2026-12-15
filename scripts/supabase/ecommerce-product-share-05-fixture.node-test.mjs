import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const docker = process.env.ECOM_SHARE05_FIXTURE_DOCKER || 'docker';
const container = 'ecom-share05-fixture-' + process.pid;
const psqlArgs = [
  'exec', '-i', container, 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
  '-U', 'postgres', '-d', 'postgres',
];

function dockerCall(args, options = {}) {
  return execFileSync(docker, args, {
    encoding: 'utf8',
    maxBuffer: 12 * 1024 * 1024,
    ...options,
  });
}

function applySql(path) {
  return dockerCall(psqlArgs, { input: readFileSync(resolve(root, path), 'utf8') });
}

let started = false;
try {
  dockerCall([
    'run', '--rm', '--detach', '--name', container,
    '--env', 'POSTGRES_HOST_AUTH_METHOD=trust',
    'postgres:17.6',
  ]);
  started = true;

  const deadline = Date.now() + 45_000;
  let ready = false;
  while (!ready && Date.now() < deadline) {
    try {
      const readyOutput = dockerCall([
        'exec', container, 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-Atqc', 'select 1',
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
      ready = readyOutput.trim() === '1';
    } catch {
      await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    }
  }
  assert.equal(ready, true, 'disposable PostgreSQL 17.6 did not become ready');

  const setup = applySql('supabase/tests/fixtures/ecommerce-product-share-05/setup.sql');
  assert.match(setup, /INSERT 0 3[\s\S]*INSERT 0 77/u, 'fixture did not create 80 prior publications');

  const migration = applySql('supabase/migrations/20261215080700_ecom_product_share_05.sql');
  assert.match(migration, /COMMIT/u, 'SHARE-05 migration did not finish in the fixture database');

  const assertions = applySql('supabase/tests/fixtures/ecommerce-product-share-05/assert.sql');
  assert.match(assertions, /"status"\s*:\s*"PASS"/u);
  assert.match(assertions, /"existing_publications_backfilled"\s*:\s*80/u);
  console.log(assertions.trim());
} finally {
  if (started) {
    try {
      dockerCall(['rm', '--force', container], { stdio: 'ignore' });
    } catch {
      // --rm may already have removed the stopped fixture.
    }
  }
}
