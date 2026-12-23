import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { parseCatalogProbeOutput } from './loy-qa-farmacia-pro-729-overlay.mjs';

assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit disposable PostgreSQL fixture acknowledgement required');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only the loopback PostgreSQL fixture is permitted');
assert.equal(process.env.PGDATABASE, 'loy_qa_bootstrap_729_fixture', 'Use the dedicated disposable database clone');
assert.ok(process.env.PGPORT && process.env.PSQL_BIN && process.env.LOY_QA_BOOTSTRAP_729_EVIDENCE_DIR,
  'PGPORT, PSQL_BIN and LOY_QA_BOOTSTRAP_729_EVIDENCE_DIR are required');

const root = process.cwd();
const migrationDirectory = resolve(root, 'supabase/migrations');
const evidence = resolve(process.env.LOY_QA_BOOTSTRAP_729_EVIDENCE_DIR);
const psql = process.env.PSQL_BIN;
const env = process.env;
const exec = promisify(execFile);
const baseArgs = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT,
  '-d', process.env.PGDATABASE];
const folio = 'LOY-PILOT-BOOTSTRAP-01';
const businessName = 'Synthetic Loyalty QA Pharmacy 729';
const authorizationReference = 'LAB-EXTERNAL-APPROVAL-729';
const procedure = 'private.pos_loy_qa_provision_farmacia_pro_v1';
const migrationPath = resolve(migrationDirectory, '20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql');
const fin01DiscoveryHotfixPath = resolve(migrationDirectory, '20261223030000_loy_fin01_discovery_active_protocol_hotfix_01.sql');
const migrationSql = await readFile(migrationPath, 'utf8');
assert.equal(createHash('sha256').update(migrationSql).digest('hex'),
  '739caad6a6f325f42e5c861f5b383c0d60a3b7fb3e69730ca93ffcd44a059be5', 'Pinned candidate migration hash changed');
const sourceFiles = (await readdir(migrationDirectory)).filter(name => name.endsWith('.sql')).sort()
  .map(async name => ({ name, sql: await readFile(join(migrationDirectory, name), 'utf8') }));
const sources = await Promise.all(sourceFiles);

await mkdir(evidence, { recursive: true });

const sqlLiteral = value => `'${String(value).replaceAll("'", "''")}'`;
const sleep = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

function latestFunction(name) {
  const functionName = name.slice(0, name.indexOf('(') === -1 ? undefined : name.indexOf('('));
  const escaped = functionName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+${escaped}\\s*\\([\\s\\S]*?\\bas\\s+(\\$\\w*\\$)[\\s\\S]*?\\1\\s*;`, 'gi');
  const definitions = sources.flatMap(({ sql }) => [...sql.matchAll(pattern)].map(match => match[0]));
  assert.ok(definitions.length, `Missing canonical onboarding dependency ${name}`);
  return definitions.at(-1);
}

async function query(sql) {
  return runInline(sql, { capture: true });
}

async function runInline(sql, { capture = false, quietFailure = false } = {}) {
  const temporary = await mkdtemp(join(process.env.RUNNER_TEMP || '/tmp', 'loy-qa-729-sql-'));
  const file = join(temporary, 'request.sql');
  try {
    await writeFile(file, `\\set ON_ERROR_STOP on\nset log_min_error_statement = 'panic';\n${sql}\n`, { encoding: 'utf8', mode: 0o600 });
    const result = await exec(psql, [...baseArgs, ...(capture ? ['-A', '-t'] : []), '-f', file], {
      env, windowsHide: true, maxBuffer: 10_000_000
    });
    return capture ? result.stdout.trim() : '';
  } catch (error) {
    if (quietFailure) return { ok: false };
    const rawStderr = typeof error?.stderr === 'string' ? error.stderr
      : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : '';
    const safeStderr = rawStderr.replace(/LANZO-[A-Z0-9-]+/gu, '[redacted-license-key]')
      .replace(/\bQx[0-9a-f]{36}9a\b/giu, '[redacted-password]')
      .replace(/\b[0-9a-f]{64}\b/giu, '[redacted-token]');
    throw new Error(`Disposable PostgreSQL statement failed${safeStderr ? `: ${safeStderr}` : ''}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function expectSqlFailure(sql) {
  const outcome = await runInline(sql, { capture: true, quietFailure: true });
  assert.deepEqual(outcome, { ok: false }, 'Expected PostgreSQL to reject this request');
}

async function runFile(file, label) {
  const result = await exec(psql, [...baseArgs, '-f', file], {
    env, windowsHide: true, maxBuffer: 10_000_000
  });
  await writeFile(join(evidence, `${label}.log`), `${result.stdout}\n${result.stderr}`, 'utf8');
  return result.stdout.trim();
}

async function runCatalogProbe() {
  const file = resolve(root, 'scripts/supabase/loy-qa-farmacia-pro-729-catalog-probe.sql');
  const result = await exec(psql, [...baseArgs, '-A', '-F', ',', '-f', file], {
    env, windowsHide: true, maxBuffer: 5_000_000
  });
  return parseCatalogProbeOutput(result.stdout);
}

function startPsql(file) {
  const child = spawn(psql, [...baseArgs, '-A', '-t', '-f', file], { env, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolveClose => child.on('close', code => resolveClose({ code, stdout, stderr })));
  return { child, closed };
}

async function waitFor(sql, expected, message, limit = 40) {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    if (await query(sql) === expected) return;
    await sleep(250);
  }
  assert.fail(message);
}

function procedureCall(name = businessName, reference = authorizationReference, requestFolio = folio) {
  return `select ${procedure}(${sqlLiteral(requestFolio)},${sqlLiteral(name)},${sqlLiteral(reference)})::text;`;
}

async function json(sql) {
  return JSON.parse(await query(sql));
}

async function expectRaised(sql, errorMessage) {
  const guarded = `do $expected$
declare v_message text;
begin
  begin
    ${sql}
    raise exception 'LAB_EXPECTED_FAILURE_NOT_RAISED';
  exception when others then
    get stacked diagnostics v_message = message_text;
    if v_message <> ${sqlLiteral(errorMessage)} then raise; end if;
  end;
end;
$expected$;`;
  await runInline(guarded);
}

function objectCountSql() {
  return `select jsonb_build_object(
    'license', (select count(*) from public.licenses where organization_name=${sqlLiteral(businessName)}),
    'fin01', (select count(*) from private.pos_fin01_qa_pilots_v2 where approval_reference=${sqlLiteral(authorizationReference)}),
    'period', (select count(*) from public.license_periods where metadata->>'request_folio'=${sqlLiteral(folio)}),
    'profile', (select count(*) from public.business_profiles where business_name=${sqlLiteral(businessName)}),
    'events', (select count(*) from public.license_events where metadata->>'request_folio'=${sqlLiteral(folio)}),
    'provision', (select count(*) from private.loy_qa_farmacia_provision_v1 where request_folio=${sqlLiteral(folio)})
  )::text;`;
}

async function assertNoProvisionEffects(label) {
  const counts = JSON.parse(await query(objectCountSql()));
  assert.deepEqual(counts, { license: 0, fin01: 0, period: 0, profile: 0, events: 0, provision: 0 }, label);
}

const endpoint = await query("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(endpoint, /^127\.0\.0\.1\|loy_qa_bootstrap_729_fixture\|17[0-9]{4}$/u);
assert.equal(await query("select count(*) from public.licenses where license_key='lab-license-a'"), '1',
  'Expected the synthetic owner license from the reusable financial fixture');

await runFile(resolve(root, 'supabase/tests/fixtures/loy-foundation-01/00-schema-compat.sql'), 'period-column-compat');
const periodSchema = await readFile(resolve(root, 'supabase/bootstrap/oss_bootstrap_license_period_schema.sql'), 'utf8');
const periodSchemaEnd = periodSchema.indexOf('alter table public.ai_agent_usage');
assert.ok(periodSchemaEnd > 0, 'Expected the canonical period schema boundary');
await runInline(periodSchema.slice(0, periodSchemaEnd));
await runInline(`create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations(version text primary key, name text not null);
insert into supabase_migrations.schema_migrations(version,name)
values ('20261023033028','fin01_cloud_sync_protocol_v2_r1')
on conflict (version) do update set name=excluded.name;`);

await runInline(latestFunction('public.sync_license_plan_snapshot()') + `
drop trigger if exists trg_sync_license_plan_snapshot_before_write on public.licenses;
create trigger trg_sync_license_plan_snapshot_before_write before insert or update on public.licenses
for each row execute function public.sync_license_plan_snapshot();`);
await runInline(latestFunction('private.license_entitlement_state_v1(uuid)'));
await runInline(latestFunction('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'));
await runFile(resolve(migrationDirectory, '20261218010000_loy_foundation_01_wallet_core_v1.sql'), 'loyalty-wallet-core');
await runFile(resolve(migrationDirectory, '20261220061144_loyalty_fin01_v2_activation_gate.sql'), 'loyalty-fin01-activation-gate');

for (const name of [
  'private.generate_license_realtime_topic',
  'private.create_admin_session',
  'public.build_pos_rpc_rate_limited_response',
  'public.enforce_pos_rpc_rate_limit_v2',
  'public.activate_license_on_device_unlimited',
  'public.admin_login_on_device'
]) await runInline(latestFunction(name));
await runFile(resolve(migrationDirectory, '20261107152500_license_admin_initial_owner_onboarding_v1.sql'), 'license-admin-onboarding-contract');

const r5Function = await query("select pg_get_functiondef('private.pos_fin01_set_clean_qa_protocol_v2(uuid,integer,bigint,text)'::regprocedure)");
assert.match(r5Function, /CLOUD_SYNC_QA_FRESH_TENANT_REQUIRED/u);
assert.match(r5Function, /creation_xid/u);
assert.match(r5Function, /pg_current_xact_id/u);
assert.match(await query("select pg_get_functiondef('public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'::regprocedure)"),
  /loyalty_wallet_v1/u);

const planId = 'aaaaaaaa-7290-4000-8000-000000000001';
await runInline(`update public.plans set code='lab_replaced_plan' where code='pro_monthly' and id<>'${planId}';
insert into public.plans(id,code,name,max_devices,features,price,is_active)
values ('${planId}','pro_monthly','Lanzo Nube',5,
  '{"cloud_pos_sync":true,"cloud_sales_sync_base":true,"cloud_sales_cashier":true,"cloud_cash_sync":true}'::jsonb,999.00,true)
on conflict (id) do update set code=excluded.code,name=excluded.name,max_devices=excluded.max_devices,
  features=excluded.features,price=excluded.price,is_active=excluded.is_active;
update public.plans set is_active=false where code='pro_monthly' and id<>'${planId}';`);

const catalogBeforeInstall = await runCatalogProbe();
assert.equal(catalogBeforeInstall.dependencies_present, true);
assert.equal(catalogBeforeInstall.provision_table_exists, false);
assert.equal(catalogBeforeInstall.provision_function_exists, false);
assert.equal(catalogBeforeInstall.provision_row_count, 0);
assert.equal(catalogBeforeInstall.matching_period_count, 0);
assert.equal(catalogBeforeInstall.matching_event_count, 0);

const missingDependencyAttempt = await runInline(`begin;
drop function private.issue_license_onboarding_invitation(text);
${migrationSql}`, { quietFailure: true });
assert.deepEqual(missingDependencyAttempt, { ok: false }, 'real migration guard rejects missing onboarding dependency');
assert.equal(await query("select to_regprocedure('private.issue_license_onboarding_invitation(text)') is not null"), 't');
assert.equal(await query("select to_regclass('private.loy_qa_farmacia_provision_v1') is null"), 't');

const licenseCountBeforeInstall = await query('select count(*) from public.licenses');
const periodCountBeforeInstall = await query('select count(*) from public.license_periods');
const invitationCountBeforeInstall = await query('select count(*) from private.license_onboarding_invitations');
await runInline(migrationSql);
assert.equal(await query('select count(*) from public.licenses'), licenseCountBeforeInstall, 'migration installation created no license');
assert.equal(await query('select count(*) from public.license_periods'), periodCountBeforeInstall, 'migration installation created no period');
assert.equal(await query('select count(*) from private.license_onboarding_invitations'), invitationCountBeforeInstall, 'migration installation created no invitation');
assert.deepEqual(JSON.parse(await query(`select jsonb_build_object(
  'table',to_regclass('private.loy_qa_farmacia_provision_v1') is not null,
  'function',to_regprocedure('private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)') is not null,
  'owner',pg_get_userbyid((select relowner from pg_class where oid='private.loy_qa_farmacia_provision_v1'::regclass)),
  'rls',(select relrowsecurity from pg_class where oid='private.loy_qa_farmacia_provision_v1'::regclass),
  'closed',not has_table_privilege('anon','private.loy_qa_farmacia_provision_v1','select')
    and not has_table_privilege('authenticated','private.loy_qa_farmacia_provision_v1','select')
    and not has_table_privilege('service_role','private.loy_qa_farmacia_provision_v1','select')
    and not exists (select 1 from aclexplode(coalesce((select relacl from pg_class where oid='private.loy_qa_farmacia_provision_v1'::regclass),
      acldefault('r',(select relowner from pg_class where oid='private.loy_qa_farmacia_provision_v1'::regclass)))) a
      where a.grantee<>(select relowner from pg_class where oid='private.loy_qa_farmacia_provision_v1'::regclass)),
  'function_owner',pg_get_userbyid((select proowner from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure)),
  'invoker',not (select prosecdef from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure),
  'search_path_empty',(select proconfig @> array['search_path=""'] from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure),
  'no_public_execute',not exists(select 1 from aclexplode((select proacl from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure)) a where a.grantee=0 and a.privilege_type='EXECUTE'),
  'function_acl',has_function_privilege('postgres','private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)','execute')
    and not has_function_privilege('anon','private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)','execute')
    and not has_function_privilege('authenticated','private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)','execute')
    and not has_function_privilege('service_role','private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)','execute')
    and not exists (select 1 from aclexplode((select proacl from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure)) a
      where a.grantee<>(select proowner from pg_proc where oid='private.pos_loy_qa_provision_farmacia_pro_v1(text,text,text)'::regprocedure)),
  'rows',(select count(*) from private.loy_qa_farmacia_provision_v1)
)::text`)), {
  table: true, function: true, owner: 'postgres', rls: true, closed: true,
  function_owner: 'postgres', invoker: true, search_path_empty: true, no_public_execute: true,
  function_acl: true, rows: 0
});
const catalogAfterInstall = await runCatalogProbe();
assert.equal(catalogAfterInstall.provision_table_exists, true);
assert.equal(catalogAfterInstall.provision_table_owner_postgres, true);
assert.equal(catalogAfterInstall.provision_table_rls_enabled, true);
assert.equal(catalogAfterInstall.provision_table_acl_closed, true);
assert.equal(catalogAfterInstall.provision_function_exists, true);
assert.equal(catalogAfterInstall.provision_function_owner_postgres, true);
assert.equal(catalogAfterInstall.provision_function_security_invoker, true);
assert.equal(catalogAfterInstall.provision_function_search_path_empty, true);
assert.equal(catalogAfterInstall.provision_function_acl_postgres_only, true);
assert.equal(catalogAfterInstall.dependencies_present, true);
assert.equal(catalogAfterInstall.provision_row_count, 0);
assert.equal(catalogAfterInstall.matching_period_count, 0);
assert.equal(catalogAfterInstall.matching_event_count, 0);

await expectRaised(procedureCall(businessName, authorizationReference, 'WRONG-FOLIO'),
  'LOY_QA_PROVISIONING_ONLY_ACCEPTS_THE_PILOT_FOLIO');
for (const role of ['anon', 'authenticated', 'service_role']) {
  await expectSqlFailure(`set role ${role};
${procedureCall()}
reset role;`);
}
await expectRaised(`update public.plans set max_devices=4 where id='${planId}';
${procedureCall()}`, 'LOY_QA_PRO_MONTHLY_CONTRACT_CHANGED_OR_INELIGIBLE');
await runInline(`update public.plans set max_devices=5 where id='${planId}';`);
const historicalLicenseId = await query("select id::text from public.licenses where license_key='lab-license-a'");
assert.match(historicalLicenseId, /^[0-9a-f-]{36}$/u);
await expectRaised(`perform private.pos_fin01_set_clean_qa_protocol_v2('${historicalLicenseId}'::uuid,2,1,'LAB-HISTORICAL-REJECT');`,
  'CLOUD_SYNC_QA_FRESH_TENANT_REQUIRED');
await runInline(`do $dirty$
declare v_id uuid:='aaaaaaaa-7290-4000-8000-000000000099';
begin
  insert into public.licenses(id,license_key,plan_id,license_type,organization_name)
  values(v_id,'LAB-DIRTY-FIN01-729','${planId}','subscription','lab-dirty-fin01-729');
  insert into public.pos_customers(id,license_id,name) values('lab-dirty-customer-729',v_id,'Dirty customer');
  begin
    perform private.pos_fin01_set_clean_qa_protocol_v2(v_id,2,1,'LAB-DIRTY-REJECT');
    raise exception 'LAB_DIRTY_LICENSE_WAS_ACCEPTED';
  exception when others then
    if sqlerrm <> 'CLOUD_SYNC_QA_TENANT_NOT_EMPTY' then raise; end if;
  end;
end;
$dirty$;`);
assert.equal(await query("select count(*) from public.licenses where license_key='LAB-DIRTY-FIN01-729'"), '1');
await runInline("delete from public.pos_customers where id='lab-dirty-customer-729'; delete from public.licenses where license_key='LAB-DIRTY-FIN01-729';");

const failpoints = [
  {
    label: 'after-fin01-activation',
    ddl: `create function private.loy_qa_lab_fail_after_fin01() returns trigger language plpgsql as $$begin raise exception 'LOY_QA_LAB_FAIL_AFTER_FIN01'; end$$;
      create trigger loy_qa_lab_fail_after_fin01 after update of protocol on private.pos_fin01_qa_pilots_v2 for each row execute function private.loy_qa_lab_fail_after_fin01();`,
    drop: 'drop trigger loy_qa_lab_fail_after_fin01 on private.pos_fin01_qa_pilots_v2; drop function private.loy_qa_lab_fail_after_fin01();',
    error: 'LOY_QA_LAB_FAIL_AFTER_FIN01'
  },
  {
    label: 'after-events',
    ddl: `create function private.loy_qa_lab_fail_after_events() returns trigger language plpgsql as $$begin if new.metadata->>'request_folio'='${folio}' then raise exception 'LOY_QA_LAB_FAIL_AFTER_EVENTS'; end if; return new; end$$;
      create trigger loy_qa_lab_fail_after_events before insert on public.license_events for each row execute function private.loy_qa_lab_fail_after_events();`,
    drop: 'drop trigger loy_qa_lab_fail_after_events on public.license_events; drop function private.loy_qa_lab_fail_after_events();',
    error: 'LOY_QA_LAB_FAIL_AFTER_EVENTS'
  },
  {
    label: 'at-provision-record',
    ddl: `create function private.loy_qa_lab_fail_at_provision() returns trigger language plpgsql as $$begin raise exception 'LOY_QA_LAB_FAIL_AT_PROVISION'; end$$;
      create trigger loy_qa_lab_fail_at_provision before insert on private.loy_qa_farmacia_provision_v1 for each row execute function private.loy_qa_lab_fail_at_provision();`,
    drop: 'drop trigger loy_qa_lab_fail_at_provision on private.loy_qa_farmacia_provision_v1; drop function private.loy_qa_lab_fail_at_provision();',
    error: 'LOY_QA_LAB_FAIL_AT_PROVISION'
  }
];
for (const failpoint of failpoints) {
  await runInline(`begin;
${failpoint.ddl}
do $fail$
declare v_message text;
begin
  begin
    perform ${procedure}(${sqlLiteral(folio)},${sqlLiteral(businessName)},${sqlLiteral(authorizationReference)});
    raise exception 'LAB_EXPECTED_FAILURE_NOT_RAISED';
  exception when others then
    get stacked diagnostics v_message = message_text;
    if v_message <> ${sqlLiteral(failpoint.error)} then raise; end if;
  end;
end;
$fail$;
${failpoint.drop}
commit;`);
  await assertNoProvisionEffects(`atomic rollback at ${failpoint.label}`);
}

await runInline(`create function private.loy_qa_lab_concurrency_hold() returns trigger language plpgsql as $$
begin
  if current_setting('application_name') = 'loy-qa-729-first' then perform pg_sleep(3); end if;
  return new;
end$$;
create trigger loy_qa_lab_concurrency_hold before insert on public.licenses
for each row execute function private.loy_qa_lab_concurrency_hold();`);
const firstFile = join(evidence, 'concurrency-first.private.sql');
const secondFile = join(evidence, 'concurrency-second.private.sql');
await writeFile(firstFile, `\\set ON_ERROR_STOP on
set application_name='loy-qa-729-first';
${procedureCall()}
`, { mode: 0o600 });
await writeFile(secondFile, `\\set ON_ERROR_STOP on
set application_name='loy-qa-729-second';
${procedureCall()}
`, { mode: 0o600 });
const first = startPsql(firstFile);
await waitFor("select count(*)::text from pg_stat_activity where application_name='loy-qa-729-first' and wait_event='PgSleep'", '1',
  'First concurrent request did not enter the controlled insert trigger');
const second = startPsql(secondFile);
await waitFor("select count(*)::text from pg_stat_activity where application_name='loy-qa-729-second' and wait_event_type='Lock' and wait_event='advisory'", '1',
  'Second independent request did not overlap on the procedure advisory lock');
const [firstResult, secondResult] = await Promise.all([first.closed, second.closed]);
assert.equal(firstResult.code, 0, 'First concurrent PostgreSQL session failed');
assert.equal(secondResult.code, 0, 'Second concurrent PostgreSQL session failed');
const firstJson = JSON.parse(firstResult.stdout.split('\n').map(line => line.trim()).filter(Boolean).at(-1));
const secondJson = JSON.parse(secondResult.stdout.split('\n').map(line => line.trim()).filter(Boolean).at(-1));
assert.equal(firstJson.status, 'CREATED');
assert.equal(secondJson.status, 'ALREADY_PROVISIONED');
assert.equal(firstJson.license_id, secondJson.license_id);
await runInline('drop trigger loy_qa_lab_concurrency_hold on public.licenses; drop function private.loy_qa_lab_concurrency_hold();');

assert.equal(firstJson.plan_code, 'pro_monthly');
assert.equal(firstJson.license_type, 'subscription');
assert.equal(firstJson.license_status, 'active');
assert.equal(Number(firstJson.max_devices), 5);
assert.equal(firstJson.period_type, 'admin_grant');
assert.equal(firstJson.charged, false);
assert.equal(firstJson.fin01_protocol, 2);
assert.equal(Number(firstJson.fin01_generation), 2);
assert.equal(firstJson.fin01_wallet_compatibility, 'READY');
assert.equal(firstJson.loyalty_license_eligible, true);
assert.equal(firstJson.owner_count, 0);
assert.equal(firstJson.device_count, 0);
assert.equal(firstJson.customer_count, 0);
assert.equal(firstJson.sale_count, 0);
assert.equal(firstJson.financial_operation_count, 0);
assert.equal(firstJson.idempotency_key_count, 0);
assert.equal(firstJson.loyalty_program_count, 0);
assert.equal(firstJson.loyalty_account_count, 0);
assert.equal(firstJson.loyalty_entry_count, 0);
const licenseId = firstJson.license_id;
const licenseKey = firstJson.license_key;
assert.equal(await query(`select count(*) from public.licenses l join public.plans p on p.id=l.plan_id
  where l.id=${sqlLiteral(licenseId)}::uuid and p.code='pro_monthly' and l.license_type='subscription'
    and l.status='active' and l.max_devices=5 and l.price is null and l.expires_at is not null`), '1');
assert.equal(await query(`select count(*) from public.license_periods where license_id=${sqlLiteral(licenseId)}::uuid
  and period_type='admin_grant' and status='active'
  and starts_at=${sqlLiteral(firstJson.period_starts_at)}::timestamptz
  and ends_at=${sqlLiteral(firstJson.period_ends_at)}::timestamptz
  and ends_at=starts_at + interval '1 month'
  and metadata->>'charged'='false' and metadata->>'revenue_recorded'='false'`), '1');
assert.equal(await query(`select count(*) from public.business_profiles
  where license_id=${sqlLiteral(licenseId)}::uuid
    and business_type @> array['farmacia'::public.business_category]`), '1');
assert.equal(await query(`select count(*) from public.license_events
  where license_key=${sqlLiteral(licenseKey)} and metadata->>'request_folio'=${sqlLiteral(folio)}
    and metadata->>'charged'='false'`), '2');
assert.deepEqual(JSON.parse(await query(`select jsonb_build_object(
  'owners',(select count(*) from public.license_admin_users where license_id=${sqlLiteral(licenseId)}::uuid and is_owner),
  'devices',(select count(*) from public.license_devices where license_id=${sqlLiteral(licenseId)}::uuid),
  'customers',(select count(*) from public.pos_customers where license_id=${sqlLiteral(licenseId)}::uuid),
  'customer_ledger',(select count(*) from public.pos_customer_ledger where license_id=${sqlLiteral(licenseId)}::uuid),
  'sales',(select count(*) from public.pos_sales where license_id=${sqlLiteral(licenseId)}::uuid),
  'payments',(select count(*) from public.pos_sale_payments where license_id=${sqlLiteral(licenseId)}::uuid),
  'cash_sessions',(select count(*) from public.pos_cash_sessions where license_id=${sqlLiteral(licenseId)}::uuid),
  'cash_movements',(select count(*) from public.pos_cash_movements where license_id=${sqlLiteral(licenseId)}::uuid),
  'inventory_movements',(select count(*) from public.pos_inventory_movements where license_id=${sqlLiteral(licenseId)}::uuid),
  'financial_operations',(select count(*) from public.pos_financial_operations where license_id=${sqlLiteral(licenseId)}::uuid),
  'idempotencies',(select count(*) from public.pos_idempotency_keys where license_id=${sqlLiteral(licenseId)}::uuid),
  'invitations',(select count(*) from private.license_onboarding_invitations where license_id=${sqlLiteral(licenseId)}::uuid),
  'sync_events',(select count(*) from public.pos_sync_events where license_id=${sqlLiteral(licenseId)}::uuid),
  'historical_authorizations',(select count(*) from private.pos_historical_credit_authorizations where license_id=${sqlLiteral(licenseId)}::uuid),
  'historical_receipts',(select count(*) from private.pos_historical_credit_receipts where license_id=${sqlLiteral(licenseId)}::uuid),
  'loyalty_programs',(select count(*) from private.pos_loyalty_programs where license_id=${sqlLiteral(licenseId)}::uuid),
  'loyalty_accounts',(select count(*) from private.pos_loyalty_accounts where license_id=${sqlLiteral(licenseId)}::uuid),
  'loyalty_entries',(select count(*) from private.pos_loyalty_entries where license_id=${sqlLiteral(licenseId)}::uuid)
)::text`)), {
  owners: 0, devices: 0, customers: 0, customer_ledger: 0, sales: 0, payments: 0,
  cash_sessions: 0, cash_movements: 0, inventory_movements: 0, financial_operations: 0,
  idempotencies: 0, invitations: 0, sync_events: 0, historical_authorizations: 0,
  historical_receipts: 0, loyalty_programs: 0, loyalty_accounts: 0, loyalty_entries: 0
});
const replay = await json(procedureCall());
assert.equal(replay.status, 'ALREADY_PROVISIONED');
assert.equal(replay.license_id, licenseId);
assert.equal(replay.replayed, true);
await expectRaised(procedureCall('Synthetic Renamed Pharmacy', authorizationReference), 'LOY_QA_PROVISIONING_FOLIO_ALREADY_BOUND');
await expectRaised(procedureCall(businessName, 'LAB-CHANGED-APPROVAL-729'), 'LOY_QA_PROVISIONING_FOLIO_ALREADY_BOUND');

const grantCheck = await query(`select (l.expires_at = lp.ends_at)::text || '|' ||
  (lp.ends_at = lp.starts_at + interval '1 month')::text || '|' ||
  (lp.period_type='admin_grant')::text || '|' || (lp.status='active')::text
  from public.licenses l join public.license_periods lp on lp.license_id=l.id where l.id=${sqlLiteral(licenseId)}::uuid`);
assert.equal(grantCheck, 'true|true|true|true');
assert.equal(await query(`select (is_entitled and lifecycle_state='active' and not is_in_grace)::text
  from private.license_entitlement_state_v1(${sqlLiteral(licenseId)}::uuid)`), 'true');
assert.equal(await query(`select private.pos_loyalty_license_eligible_v1(${sqlLiteral(licenseId)}::uuid)::text`), 'true');
assert.equal(await query(`select private.pos_loyalty_fin01_compatibility_v1(${sqlLiteral(licenseId)}::uuid)`), 'READY');

const password = `Qx${randomBytes(18).toString('hex')}9a`;
const invitation = JSON.parse(await runInline(`select private.issue_license_onboarding_invitation(${sqlLiteral(licenseKey)})::text;`, { capture: true }));
assert.equal(invitation.success, true);
assert.equal(await query(`select (expires_at-issued_at=interval '24 hours')::text
  from private.license_onboarding_invitations where id=${sqlLiteral(invitation.invitation_id)}::uuid`), 'true');
const fingerprint = 'loy-qa-729-device-one';
const enrollSql = `select public.admin_enroll_owner_with_invitation(
  ${sqlLiteral(licenseKey)},${sqlLiteral(invitation.invitation_code)},${sqlLiteral(fingerprint)},
  'Synthetic QA Device','{}'::jsonb,'loy_owner_729',${sqlLiteral(password)},'Synthetic QA Owner'
)::text;`;
const enrolled = JSON.parse(await runInline(enrollSql, { capture: true }));
assert.equal(enrolled.success, true);
assert.equal(enrolled.code, 'ADMIN_OWNER_ENROLLED');
assert.equal(enrolled.admin_user.is_owner, true);
assert.equal(enrolled.details.plan_code, 'pro_monthly');
assert.equal(Number(enrolled.details.max_devices), 5);
assert.equal(enrolled.device_mode, 'admin_only');
assert.equal(await query(`select (consumed_at is not null and consumed_device_id is not null)::text
  from private.license_onboarding_invitations where id=${sqlLiteral(invitation.invitation_id)}::uuid`), 'true');
assert.equal(await query(`select count(*) from public.license_admin_users
  where license_id=${sqlLiteral(licenseId)}::uuid and is_owner=true and is_active=true`), '1');
assert.equal(await query(`select count(*) from public.license_devices
  where license_id=${sqlLiteral(licenseId)}::uuid and device_fingerprint=${sqlLiteral(fingerprint)}
    and is_active and device_mode='admin_only' and device_role='admin'`), '1');
assert.equal(await query(`select count(*) from public.license_admin_sessions
  where license_id=${sqlLiteral(licenseId)}::uuid and revoked_at is null`), '1');

const login = JSON.parse(await runInline(`select public.admin_login_on_device(
  ${sqlLiteral(licenseKey)},'loy_owner_729',${sqlLiteral(password)},${sqlLiteral(fingerprint)},
  'Synthetic QA Device','{}'::jsonb
)::text;`, { capture: true }));
assert.equal(login.success, true);
assert.equal(login.details.plan_code, 'pro_monthly');
const discoverySql = (requestedContract = 2) => `select public.pos_fin01_sync_contract_v1(
  ${sqlLiteral(licenseKey)},${sqlLiteral(fingerprint)},${sqlLiteral(login.device_security_token)},
  ${sqlLiteral(login.admin_session_token)},${requestedContract},array['loyalty_wallet_v1']::text[]
)::text;`;
const discoveryBeforeHotfix = await json(discoverySql());
assert.equal(discoveryBeforeHotfix.server_status, 'SUPPORTED');
assert.ok(discoveryBeforeHotfix.capabilities.includes('loyalty_wallet_v1'));
assert.throws(() => assert.equal(discoveryBeforeHotfix.active_protocol, 2), { code: 'ERR_ASSERTION' },
  'real FIN01 v2 discovery must reproduce the missing active_protocol assertion before the hotfix');
assert.equal(Object.hasOwn(discoveryBeforeHotfix, 'active_protocol'), false);

await runFile(fin01DiscoveryHotfixPath, 'fin01-discovery-active-protocol-hotfix');

const v1ClientDiscovery = await json(discoverySql(1));
assert.deepEqual(v1ClientDiscovery, {
  contract_version: 2,
  server_status: 'UPDATE_REQUIRED',
  tenant_id: licenseId,
  requested_contract: 1,
  required_contract: 2
});

const originalActivatedAt = await query(`select activated_at::text from private.pos_fin01_qa_pilots_v2
  where license_id=${sqlLiteral(licenseId)}::uuid`);
assert.notEqual(originalActivatedAt, '');
await runInline(`update private.pos_fin01_qa_pilots_v2 set protocol=1, activated_at=null
  where license_id=${sqlLiteral(licenseId)}::uuid`);
const v1Discovery = await json(discoverySql());
assert.deepEqual(v1Discovery, {
  contract_version: 2,
  server_status: 'UPDATE_REQUIRED',
  tenant_id: licenseId,
  active_protocol: 1,
  reason: 'QA_PILOT_NOT_ENABLED'
});

await runInline(`update private.pos_fin01_qa_pilots_v2 set activated_at=${sqlLiteral(originalActivatedAt)}::timestamptz
  where license_id=${sqlLiteral(licenseId)}::uuid`);
const recoveryDiscovery = await json(discoverySql());
assert.deepEqual(recoveryDiscovery, {
  contract_version: 2,
  server_status: 'SUPPORTED',
  tenant_id: licenseId,
  active_protocol: 1,
  mode: 'RECOVERY_ONLY',
  capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'financial_operation_result_v1', 'loyalty_wallet_v1'],
  endpoint_families: ['financial_operations'],
  endpoints: ['pos_get_financial_operation_receipt_v2']
});

await runInline(`update private.pos_fin01_qa_pilots_v2 set protocol=2, activated_at=${sqlLiteral(originalActivatedAt)}::timestamptz
  where license_id=${sqlLiteral(licenseId)}::uuid`);
const discovery = await json(discoverySql());
assert.equal(discovery.server_status, 'SUPPORTED');
assert.equal(discovery.active_protocol, 2);
assert.ok(discovery.capabilities.includes('loyalty_wallet_v1'));
assert.equal(await query(`select count(*) from private.pos_loyalty_programs
  where license_id=${sqlLiteral(licenseId)}::uuid and status='active'`), '0');
assert.equal(await query(`select (protocol=2 and generation=2 and approval_reference=${sqlLiteral(authorizationReference)})::text
  from private.pos_fin01_qa_pilots_v2 where license_id=${sqlLiteral(licenseId)}::uuid`), 'true');

await writeFile(join(evidence, 'result.json'), JSON.stringify({
  status: 'PASS',
  database: endpoint,
  assertions: [
    'real candidate migration installs inert private table and postgres-only invoker procedure',
    'migration dependency guard rejects missing onboarding dependency transactionally',
    'creation binds PRO subscription, Pharmacy, five devices, one-month admin_grant and null license price',
    'real FIN01 birth trigger and activation produce protocol 2 generation 2 in the same transaction',
    'entitlement, Pharmacy eligibility and wallet compatibility return valid READY state',
    'initial owner, device, customer, sale, payment, cash, financial and Loyalty state is empty',
    'identical replay returns the same license; changed name/reference and wrong folio are rejected',
    'two independent PostgreSQL sessions overlap on the advisory lock and yield one license',
    'three injected transactional failures roll back license, FIN01, period, profile, events and provision record',
    'real authenticated v2 discovery reproduces the missing active_protocol assertion before the hotfix and returns active_protocol=2 after it',
    'real authenticated contract-v1, unactivated protocol-1 and RECOVERY_ONLY discovery responses retain their previous payloads',
    'real one-use invitation, owner enrollment, device registration, login and v2 discovery advertise loyalty_wallet_v1',
    'Loyalty program remains inactive after onboarding'
  ]
}, null, 2) + '\n', 'utf8');
process.stdout.write('[LOY-PILOT-BOOTSTRAP-02 PostgreSQL] PASS: disposable PostgreSQL 17 installation, atomic provisioning, concurrency, onboarding and FIN01 discovery hotfix completed.\n');
