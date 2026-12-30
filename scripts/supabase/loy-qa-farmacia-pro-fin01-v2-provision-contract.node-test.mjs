import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = (await read('supabase/migrations/20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql')).toLowerCase();
const report = (await read('docs/reports/LOY-PILOT-BOOTSTRAP-01.md')).toLowerCase();
const functionStart = migration.indexOf('create or replace function private.pos_loy_qa_provision_farmacia_pro_v1');
const functionEnd = migration.indexOf('$function$;', functionStart);
assert.ok(functionStart >= 0 && functionEnd > functionStart, 'missing focused provision function');
const provisionFunction = migration.slice(functionStart, functionEnd);

test('the migration installs one private postgres-only provisioner without provisioning during migration', () => {
  assert.match(migration.replace(/^(?:--[^\n]*\n|\s)*/u, ''), /^begin;[\s\S]*commit;\s*$/u);
  assert.match(migration, /create table private\.loy_qa_farmacia_provision_v1/u);
  assert.match(migration, /request_folio = 'loy-pilot-bootstrap-01'/u);
  assert.match(migration, /security invoker\s+set search_path = ''/u);
  assert.match(migration, /alter function private\.pos_loy_qa_provision_farmacia_pro_v1\(text,text,text\) owner to postgres/u);
  assert.match(migration, /revoke all on function private\.pos_loy_qa_provision_farmacia_pro_v1\(text,text,text\)\s+from public, anon, authenticated, service_role/u);
  assert.match(migration, /grant execute on function private\.pos_loy_qa_provision_farmacia_pro_v1\(text,text,text\)\s+to postgres/u);
  assert.match(migration, /loy_qa_required_provisioning_relation_missing/u);
  assert.match(migration, /loy_qa_license_plan_snapshot_trigger_missing/u);
  assert.match(migration, /loy_qa_admin_grant_period_type_not_supported/u);
  assert.match(migration, /loy_qa_fin01_activator_security_drift/u);
  assert.doesNotMatch(migration, /create (?:or replace )?function public\./u);
  assert.doesNotMatch(migration, /select\s+private\.pos_loy_qa_provision_farmacia_pro_v1\s*\(/u);
  assert.doesNotMatch(migration, /admin_create_license/u);
});

test('activation is called immediately after the new license insert and before business or financial state', () => {
  const licenseInsert = provisionFunction.indexOf('insert into public.licenses');
  const activation = provisionFunction.indexOf('private.pos_fin01_set_clean_qa_protocol_v2(');
  const periodInsert = provisionFunction.indexOf('insert into public.license_periods');
  const profileInsert = provisionFunction.indexOf('insert into public.business_profiles');
  const ownerDeviceChecks = provisionFunction.indexOf('if exists (select 1 from public.license_devices');
  assert.ok(licenseInsert >= 0 && activation > licenseInsert);
  assert.ok(periodInsert > activation && profileInsert > activation && ownerDeviceChecks > activation);
  assert.match(provisionFunction, /v_license_id, 2, 1, v_authorization_reference/u);
  assert.match(provisionFunction, /v_fin01\.creation_xid is distinct from pg_catalog\.pg_current_xact_id\(\)/u);
  assert.match(provisionFunction, /v_fin01\.protocol is distinct from 2/u);
  assert.match(provisionFunction, /v_fin01\.generation is distinct from 2/u);
  assert.doesNotMatch(provisionFunction, /exception\s+when/u);
});

test('folio retries return the bound license and conflicting or historical folios fail closed', () => {
  const lock = provisionFunction.indexOf('pg_advisory_xact_lock');
  const replay = provisionFunction.indexOf("'already_provisioned'");
  const historicCheck = provisionFunction.indexOf('folio_exists_outside_this_procedure');
  const createLicense = provisionFunction.indexOf('insert into public.licenses');
  assert.ok(lock >= 0 && replay > lock && historicCheck > replay && createLicense > historicCheck);
  assert.match(provisionFunction, /authorization_reference is distinct from v_authorization_reference/u);
  assert.match(provisionFunction, /business_name is distinct from v_business_name/u);
  assert.match(provisionFunction, /loy_qa_farmacia_provision_v1\s*\(/u);
});

test('the one-month no-charge grant verifies PRO cloud, pharmacy eligibility, FIN01 wallet compatibility, and empty state', () => {
  for (const token of [
    "'pro_monthly'", "'admin_grant'", "'charged', false", "'revenue_recorded', false",
    'array[\'farmacia\'::public.business_category]',
    'private.license_entitlement_state_v1(v_license_id)',
    'private.pos_loyalty_license_eligible_v1(v_license_id)',
    'private.pos_loyalty_fin01_compatibility_v1(v_license_id)',
    'loy_qa_license_period_or_profile_invariant',
    'private.pos_loyalty_programs', 'private.pos_loyalty_accounts', 'private.pos_loyalty_entries',
    'public.license_devices', 'public.license_admin_users', 'public.pos_customers',
    'public.pos_sales', 'public.pos_financial_operations', 'public.pos_idempotency_keys',
    'private.license_onboarding_invitations'
  ]) assert.ok(provisionFunction.includes(token), `missing provision contract assertion: ${token}`);
  assert.doesNotMatch(provisionFunction, /insert into private\.pos_loyalty_(?:programs|accounts|entries)/u);
  assert.doesNotMatch(provisionFunction, /private\.issue_license_onboarding_invitation\s*\(/u);
});

test('the consolidated report keeps provisioning and first access behind explicit authorization', () => {
  for (const token of [
    'ready_for_authorized_qa_provisioning', 'admin_grant', 'no se ejecutó',
    'issue_license_onboarding_invitation', '24 horas', 'loy-qa-fin01-v2-pilot-01'
  ]) assert.ok(report.includes(token), `missing report item ${token}`);
});
