import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

function querySql(sql) {
  return dockerCall([
    'exec', container, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres',
    '-Atqc', sql,
  ]).trim();
}

async function verifyVolatileDefaultRewriteAndLock(migrationSql) {
  const version = querySql('show server_version');
  assert.match(version, /^17\.6(?:\s|$)/u, `fixture is running PostgreSQL ${version}, expected 17.6`);

  const volatility = querySql(
    "select provolatile from pg_catalog.pg_proc where oid = 'extensions.gen_random_bytes(integer)'::regprocedure",
  );
  assert.equal(volatility, 'v', 'gen_random_bytes(int) must be volatile for a per-row DDL default');

  const relationOid = querySql(
    "select 'public.ecommerce_published_products'::regclass::oid",
  );
  const oldFileNode = querySql(
    "select pg_catalog.pg_relation_filenode('public.ecommerce_published_products'::regclass)",
  );
  assert.match(oldFileNode, /^\d+$/u, 'could not inspect the pre-migration table file node');

  const replaced = migrationSql.replace(
    /commit;\s*$/iu,
    () => `do $share05_ddl_probe$\ndeclare\n  v_code_count integer;\n  v_distinct_count integer;\nbegin\n  if pg_catalog.pg_relation_filenode('public.ecommerce_published_products'::regclass)::text = '${oldFileNode}' then\n    raise exception 'VOLATILE_ADD_COLUMN_DID_NOT_REWRITE_TABLE';\n  end if;\n  select count(*) filter (where share_code ~ '^[A-Za-z0-9_-]{14}$'), count(distinct share_code)\n  into v_code_count, v_distinct_count\n  from public.ecommerce_published_products;\n  if v_code_count <> 80 or v_distinct_count <> 80 then\n    raise exception 'DDL_DEFAULT_DID_NOT_GENERATE_DISTINCT_CODES_PER_ROW';\n  end if;\nend;\n$share05_ddl_probe$;\nselect 'SHARE05_DDL_LOCK_TEST_READY';\nselect pg_catalog.pg_sleep(5);\nrollback;\n`,
  );
  assert.notEqual(replaced, migrationSql, 'could not instrument migration transaction for rollback-only lock probe');
  const instrumented = `set application_name = 'ecom-share05-ddl-probe';\n${replaced}`;

  const child = spawn(docker, [
    ...psqlArgs,
    '-At',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });
  const done = new Promise((resolveDone) => {
    child.once('close', (code) => resolveDone(code));
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.includes('SHARE05_DDL_LOCK_TEST_READY')) readyResolve();
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.once('error', readyReject);
  child.stdin.end(instrumented);

  const markerTimeout = setTimeout(
    () => readyReject(new Error(`DDL rewrite probe did not reach its lock marker: ${stderr}`)),
    20_000,
  );
  try {
    await ready;
  } catch (error) {
    child.kill();
    await done;
    throw error;
  } finally {
    clearTimeout(markerTimeout);
  }

  const heldLockCount = querySql(
    `select count(*) from pg_catalog.pg_locks lock_row\n` +
      `join pg_catalog.pg_stat_activity activity on activity.pid = lock_row.pid\n` +
      `where lock_row.relation = ${relationOid}::oid\n` +
      `  and lock_row.mode = 'AccessExclusiveLock'\n` +
      `  and lock_row.granted\n` +
      `  and activity.application_name = 'ecom-share05-ddl-probe'`,
  );
  assert.equal(heldLockCount, '1', 'volatile ADD COLUMN did not hold ACCESS EXCLUSIVE through the transaction');

  const blockedRead = dockerCall([
    'exec', container, 'sh', '-c',
    "psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \"set lock_timeout = '100ms'; select count(*) from public.ecommerce_published_products\" > /tmp/ecom-share05-lock-reader.out 2>&1; status=$?; if [ \"$status\" -ne 0 ] && grep -qi 'lock timeout' /tmp/ecom-share05-lock-reader.out; then echo BLOCKED_BY_ACCESS_EXCLUSIVE_LOCK; else cat /tmp/ecom-share05-lock-reader.out; exit 1; fi",
  ]).trim();
  assert.equal(blockedRead, 'BLOCKED_BY_ACCESS_EXCLUSIVE_LOCK', 'a concurrent table read was not blocked by the DDL lock');

  const exitCode = await done;
  assert.equal(exitCode, 0, `rollback-only DDL lock probe failed: ${stderr}`);
  assert.match(stdout, /ROLLBACK/u, 'instrumented DDL probe did not roll back');
  return {
    postgres: version,
    gen_random_bytes_volatility: volatility,
    table_rewritten: true,
    access_exclusive_lock_held: true,
    concurrent_read_blocked: true,
    probe_rolled_back: true,
  };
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

  const migrationSql = readFileSync(
    resolve(root, 'supabase/migrations/20261215080700_ecom_product_share_05.sql'),
    'utf8',
  );
  const ddlBehavior = await verifyVolatileDefaultRewriteAndLock(migrationSql);

  const triggerControls = applySql('supabase/tests/fixtures/ecommerce-product-share-05/trigger-control.sql');
  assert.match(triggerControls, /"status"\s*:\s*"PASS"/u, 'production-named trigger controls failed');

  const migration = applySql('supabase/migrations/20261215080700_ecom_product_share_05.sql');
  assert.match(migration, /COMMIT/u, 'SHARE-05 migration did not finish in the fixture database');

  const assertions = applySql('supabase/tests/fixtures/ecommerce-product-share-05/assert.sql');
  assert.match(assertions, /"status"\s*:\s*"PASS"/u);
  assert.match(assertions, /"existing_publications_backfilled"\s*:\s*80/u);
  assert.match(assertions, /"admin_projection_before_properties"\s*:\s*50/u);
  assert.match(assertions, /"admin_projection_after_properties"\s*:\s*51/u);
  assert.match(assertions, /"admin_projection_preserved_except_share_code"\s*:\s*true/u);
  assert.match(assertions, /"admin_function_attributes_preserved"\s*:\s*true/u);
  assert.match(assertions, /"publication_fields_changed_except_share_code"\s*:\s*0/u);
  assert.match(assertions, /"row_update_triggers_during_backfill"\s*:\s*0/u);
  assert.match(assertions, /"portal_revision_source_variant_approval_and_entitlement_snapshots_unchanged"\s*:\s*true/u);
  console.log(JSON.stringify({ ddl_behavior: ddlBehavior, fixture_assertions: assertions.trim() }));
} finally {
  if (started) {
    try {
      dockerCall(['rm', '--force', container], { stdio: 'ignore' });
    } catch {
      // --rm may already have removed the stopped fixture.
    }
  }
}
