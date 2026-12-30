import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.argv.includes('--isolated-fixture'), 'Use an isolated PostgreSQL fixture');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only loopback PostgreSQL is permitted');
assert.equal(process.env.PGDATABASE, 'fin01_existing_cutover_isolated', 'Use the dedicated disposable database');
assert.ok(process.env.PGPORT && process.env.PSQL_BIN, 'PGPORT and PSQL_BIN are required');

const root = process.cwd();
const psql = process.env.PSQL_BIN;
const base = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT,
  '-U', process.env.PGUSER || 'postgres', '-d', process.env.PGDATABASE];
const q = (sql) => execFileSync(psql, [...base, '-A', '-t', '-c', sql], { encoding: 'utf8', maxBuffer: 5_000_000 }).trim();
const run = (file) => execFileSync(psql, [...base, '-f', resolve(root, file)], {
  encoding: 'utf8', maxBuffer: 10_000_000
});
const sqlLiteral = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const startSql = (sql, applicationName) => {
  const child = spawn(psql, [...base, '-A', '-t', '-c', sql], {
    env: { ...process.env, PGAPPNAME: applicationName }, windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const result = new Promise(resolveResult => child.on('close', code => resolveResult({ code, stdout, stderr })));
  return { child, result };
};
const waitFor = async (sql, expected) => {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (q(sql) === expected) return true;
    await delay(100);
  }
  return false;
};

assert.match(q('show server_version;'), /^17\./, 'Use PostgreSQL 17');
assert.equal(q("select coalesce(host(inet_server_addr()),'local') || '|' || current_database()"),
  '127.0.0.1|fin01_existing_cutover_isolated');
assert.equal(q("select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private') and c.relkind in ('r','p')"),
  '0', 'Fixture database must be empty');

run('supabase/tests/fixtures/fin01-existing-cutover/00-schema.sql');
run('supabase/migrations/20261220061144_loyalty_fin01_v2_activation_gate.sql');
run('supabase/migrations/20261220090000_fin01_existing_tenant_cutover_v1.sql');
run('supabase/tests/fin01_existing_tenant_cutover_v1.sql');

run('supabase/tests/fixtures/fin01-existing-cutover/01-concurrency-seed.sql');
const concurrentLicense = '10000000-0000-4000-8000-000000000010';
const evidenceSql = `select jsonb_build_object(
  'license_id','${concurrentLicense}'::uuid,'verified_at',clock_timestamp(),
  'deployments',jsonb_build_object('frontend_commit','${'a'.repeat(40)}','frontend_deployment_id','fixture-frontend',
    'backend_commit','${'b'.repeat(40)}','backend_deployment_id','fixture-backend','fin01_contract_version',2),
  'cloud_writers_readers_compatible',true,'historical_receipt_recovery_tested',true,'all_devices_accounted_for',true,
  'devices',(select jsonb_agg(jsonb_build_object('device_id',d.id,
    'fingerprint_sha256',encode(extensions.digest(convert_to(d.device_fingerprint,'UTF8'),'sha256'),'hex'),
    'status','V2_COMPATIBLE','client_commit','${'c'.repeat(40)}','fin01_contract_version',2,
    'local_outbox_pending',0,'unresolved_financial_intents',0,'outbox_manifest_sha256','${'d'.repeat(64)}') order by d.id)
    from public.license_devices d where d.license_id='${concurrentLicense}'),
  'open_sessions',(select jsonb_agg(jsonb_build_object('session_id',s.id,'device_id',s.device_id,
    'actor_key',s.actor_key,'station_id',s.cash_station_id,'quiesced',true,'local_financial_intents',0) order by s.id)
    from public.pos_cash_sessions s where s.license_id='${concurrentLicense}' and s.status='open' and s.deleted_at is null)
)::text`;
const getEvidence = () => q(evidenceSql);
const getSnapshot = () => q(`select private.pos_fin01_existing_tenant_preflight_v1('${concurrentLicense}') ->> 'snapshot_sha256'`);
const stationSql = `begin;
select pg_advisory_xact_lock_shared(hashtextextended('fin01_qa_protocol:${concurrentLicense}',0));
insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,operation_type,
  verified_actor_key,verified_device_id,verified_cash_session_id,verified_cash_station_id,canonical_request,status,response_payload,completed_at)
values('${concurrentLicense}','concurrent-station-v1','sha256:'||repeat('e',64),1,'sale.cashier_inventory',
  'admin:concurrent-a','20000000-0000-4000-8000-000000000010','concurrent-session-a','concurrent-station-a',
  '{"sale":{"id":"concurrent-station-sale"}}','completed','{"success":true}',clock_timestamp());
select pg_sleep(2);
commit;`;
const staleSnapshot = getSnapshot();
const staleEvidence = getEvidence();
const station = startSql(stationSql, 'existing_cutover_station_a');
assert.ok(await waitFor("select count(*) from pg_stat_activity where application_name='existing_cutover_station_a' and wait_event='PgSleep'", '1'),
  'Station A did not hold the shared protocol lock');
const concurrentCutover = startSql(`select private.pos_fin01_existing_tenant_cutover_v2_v1('${concurrentLicense}',1,
  'AUTH-CONCURRENT-CUTOVER',${sqlLiteral(staleSnapshot)},${sqlLiteral(staleEvidence)}::jsonb);`, 'existing_cutover_admin');
const cutoverWaitObserved = await waitFor("select count(*) from pg_stat_activity where application_name='existing_cutover_admin' and wait_event_type='Lock' and wait_event='advisory'", '1');
if (!cutoverWaitObserved) {
  const earlyResult = await concurrentCutover.result;
  throw new Error('Cutover did not wait on Station A protocol lock: ' + earlyResult.stderr + earlyResult.stdout);
}
const [stationResult, staleCutoverResult] = await Promise.all([station.result, concurrentCutover.result]);
assert.equal(stationResult.code, 0, stationResult.stderr);
assert.notEqual(staleCutoverResult.code, 0, 'Cutover must reject the stale preflight after the competing v1 write commits');
assert.match(staleCutoverResult.stderr, /FIN01_EXISTING_CUTOVER_PREFLIGHT_STALE/u);
assert.equal(q(`select protocol||'|'||generation||'|'||(select count(*) from public.pos_financial_operations
  where license_id='${concurrentLicense}' and idempotency_key='concurrent-station-v1')||'|'||
  exists(select 1 from private.pos_fin01_existing_cutovers_v1 where license_id='${concurrentLicense}')
  from private.pos_fin01_qa_pilots_v2 where license_id='${concurrentLicense}'`), '1|1|1|false');
const freshSnapshot = getSnapshot();
const freshEvidence = getEvidence();
const applied = q(`select private.pos_fin01_existing_tenant_cutover_v2_v1('${concurrentLicense}',1,'AUTH-CONCURRENT-CUTOVER',
  ${sqlLiteral(freshSnapshot)},${sqlLiteral(freshEvidence)}::jsonb)`);
assert.match(applied, /"result": "APPLIED"/u);
assert.equal(q(`select protocol||'|'||generation from private.pos_fin01_qa_pilots_v2 where license_id='${concurrentLicense}'`), '2|2');
console.log('FIN01_EXISTING_CUTOVER_CONCURRENCY_PASS');
console.log('FIN01_EXISTING_CUTOVER_POSTGRES_PASS');
