import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL('../../' + path, import.meta.url), 'utf8');
const candidateFile = 'supabase/migrations/20261230133000_loy_policy_closed_guard_01.sql';
const priorFile = 'supabase/migrations/20261230130000_loy_exclusions_catalog_01.sql';
const migration = (await read(candidateFile)).replace(/\r\n/gu, '\n');
const prior = (await read(priorFile)).replace(/\r\n/gu, '\n');
const sqlFixture = await read('supabase/tests/loy_policy_closed_guard_01_postgres.sql');
const raceFixture = await read('supabase/tests/loy_policy_closed_guard_01_concurrency.sql');
const runner = await read('scripts/supabase/run-loy-foundation-01-postgres.mjs');
const concurrencyRunner = await read('scripts/supabase/loy-policy-closed-guard-01-concurrency.mjs');
const workflow = await read('.github/workflows/supabase-production-migrations.yml');
const digest = source => createHash('md5').update(source).digest('hex');
const body = source => source.match(/create or replace function public\.pos_loyalty_save_program_policy_v1\([\s\S]*?as \$function\$([\s\S]*?)\$function\$;/u)?.[1];

test('migration pins the exact deployed save RPC identity, source, owner, security, search_path and ACL before replacement', () => {
  assert.match(migration, /^\s*begin;\s*set local search_path = '';/u);
  assert.match(migration, /to_regprocedure\('public\.pos_loyalty_save_program_policy_v1\(text,text,text,text,integer,jsonb\)'\)/u);
  assert.match(migration, /md5\(v_function\.prosrc\) is distinct from 'd4f56c33d07139c2e7197f68944706e6'/u);
  assert.match(migration, /v_function\.proowner <> 'postgres'::pg_catalog\.regrole/u);
  assert.match(migration, /v_function\.prosecdef is distinct from true/u);
  assert.match(migration, /v_function\.proconfig is distinct from array\['search_path=""'\]::text\[\]/u);
  assert.match(migration, /array\['anon:EXECUTE', 'authenticated:EXECUTE', 'postgres:EXECUTE'\]/u);
  assert.ok(migration.indexOf('$precondition$;') < migration.indexOf('create or replace function'));
  assert.match(migration, /alter function public\.pos_loyalty_save_program_policy_v1[\s\S]*owner to postgres/u);
  assert.match(migration, /revoke all on function public\.pos_loyalty_save_program_policy_v1[\s\S]*from public, anon, authenticated, service_role/u);
  assert.match(migration, /grant execute on function public\.pos_loyalty_save_program_policy_v1[\s\S]*to anon, authenticated/u);
});

test('PostgreSQL source hash matches the pinned baseline and only adds the terminal guard', () => {
  assert.equal(digest(body(prior)), 'd4f56c33d07139c2e7197f68944706e6');
  assert.equal(digest(body(migration)), '614d2148bde370a5ef00c101030f42c7');
  const withoutGuard = body(migration).replace(
    "  if v_program.status = 'closed' then\n    raise exception 'LOYALTY_PROGRAM_CLOSED' using errcode = 'P0001';\n  end if;\n",
    ''
  );
  assert.equal(withoutGuard, body(prior), 'the full existing RPC body changed outside the close guard');
  const lockedRead = migration.indexOf('for update;');
  const closedCheck = migration.indexOf("if v_program.status = 'closed' then");
  const occCheck = migration.indexOf('if v_program.current_policy_version <> coalesce(p_expected_version, 0) then');
  assert.ok(lockedRead >= 0 && lockedRead < closedCheck && closedCheck < occCheck);
  assert.match(migration, /raise exception 'LOYALTY_PROGRAM_CLOSED' using errcode = 'P0001'/u);
  assert.doesNotMatch(migration, /create (?:or replace )?function (?!public\.pos_loyalty_save_program_policy_v1)/iu);
});

test('permanent PostgreSQL fixture verifies close-v1 immutability, atomic rejection and draft/active/suspended saves', () => {
  for (const token of [
    'pos_loyalty_transition_program_v1', "'activate', 'draft', 1", "'suspend', 'active', 1",
    "'close', 'suspended', 1", "'LOYALTY_PROGRAM_CLOSED'", 'current_policy_version',
    'v_rows <> 1', 'v_stored_policy is distinct from v_policy',
    'LOY_CLOSED_GUARD_DRAFT_SAVE_FAILED', 'LOY_CLOSED_GUARD_ACTIVE_SAVE_FAILED',
    'LOY_CLOSED_GUARD_SUSPENDED_SAVE_FAILED'
  ]) assert.ok(sqlFixture.includes(token), 'missing permanent SQL case: ' + token);
  assert.match(sqlFixture, /rollback;\s*begin;/u);
  assert.match(runner, /20261230133000_loy_policy_closed_guard_01\.sql/u);
  assert.match(runner, /loy_policy_closed_guard_01_postgres\.sql/u);
});

test('two-session fixture synchronizes on observed PostgreSQL lock waits and covers both orders', () => {
  assert.match(raceFixture, /dblink_send_query/u);
  assert.match(raceFixture, /pg_stat_activity[\s\S]*wait_event_type='Lock'/u);
  assert.match(raceFixture, /LOY_CLOSED_GUARD_CONCURRENCY_A_PASS/u);
  assert.match(raceFixture, /LOY_CLOSED_GUARD_CONCURRENCY_B_PASS/u);
  assert.match(raceFixture, /LOYALTY_PROGRAM_CLOSED/u);
  assert.match(raceFixture, /LOYALTY_POLICY_VERSION_CONFLICT/u);
  assert.match(raceFixture, /'loy-closed-guard-current-close-v2','CLOSE PHARMACY WALLET'/u);
  assert.match(concurrencyRunner, /with template/u);
  assert.match(concurrencyRunner, /server_version_num/u);
  assert.match(runner, /loy-policy-closed-guard-01-concurrency\.mjs/u);
});

test('workflow selects its own isolated release package with an independent overlay', () => {
  assert.match(workflow, /loy_policy_closed_guard_01/u);
  assert.match(workflow, /loy-policy-closed-guard-01-overlay\.mjs/u);
  assert.match(workflow, /loy-policy-closed-guard-01-overlay\.node-test\.mjs/u);
});
