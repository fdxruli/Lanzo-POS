import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = (await read('supabase/migrations/20261220090000_fin01_existing_tenant_cutover_v1.sql')).toLowerCase();
const sql = (await read('supabase/tests/fin01_existing_tenant_cutover_v1.sql')).toLowerCase();
const runner = (await read('scripts/supabase/run-fin01-existing-cutover-postgres.mjs')).toLowerCase();
const r5 = (await read('supabase/tests/fin01_cloud_sync_v2_clean_qa_pilot_r5.sql')).toLowerCase();

test('cutover depends on PR #715 and stays private', () => {
  assert.match(migration, /fin01_existing_cutover_requires_pr_715_and_r5/u);
  assert.match(migration, /private\.pos_loyalty_fin01_compatibility_v1\(uuid\)/u);
  assert.match(migration, /revoke all on function private\.pos_fin01_existing_tenant_cutover_v2_v1/u);
  assert.match(migration, /before update on private\.pos_fin01_qa_pilots_v2/u);
  assert.match(migration, /pos_fin01_existing_cutover_witness_v1/u);
});

test('preflight separates PostgreSQL evidence from device-local evidence', () => {
  for (const marker of [
    'snapshot_sha256', 'request_contract_version', 'missing_recovery_identity', 'open_cash_sessions',
    'observable_from_postgres', 'frontend_and_backend_deployment_ids_and_commits',
    'every_device_build_or_server_revocation', 'every_open_session_actor_station_and_quiescence',
    'cloud_writer_and_reader_compatibility', 'receipt_recovery_test'
  ]) assert.ok(migration.includes(marker), `Missing preflight evidence ${marker}`);
  assert.match(migration, /loyalty_program_must_remain_suspended_during_cutover/u);
  assert.match(migration, /loyalty_activation_guard_missing/u);
});

test('transition is per-license, generation-checked, atomic, and does not rewrite financial rows', () => {
  assert.match(migration, /pg_advisory_xact_lock\(hashtextextended\('fin01_qa_protocol:'/u);
  assert.match(migration, /for update/u);
  assert.match(migration, /fin01_existing_cutover_preflight_stale/u);
  assert.match(migration, /already_applied/u);
  assert.match(migration, /pos_loyalty_fin01_compatibility_v1\(p_license_id\)/u);
  assert.doesNotMatch(migration, /\b(?:insert into|update|delete from) public\.(?:pos_sales|pos_sale_items|pos_sale_payments|pos_financial_operations|pos_cash_sessions|pos_customers|pos_customer_ledger)/u);
});

test('post-cutover v1/recovery writes fail while receipt identity remains original', () => {
  assert.match(migration, /pos_fin01_guard_qa_write_v2_z_existing_cutover_v1/u);
  assert.match(migration, /fin01_existing_cutover_recovery_only/u);
  assert.match(migration, /fin01_existing_cutover_v2_admission_required/u);
  assert.match(migration, /pos_fin01_existing_cutover_guard_v1/u);
  assert.match(migration, /pos_fin01_existing_cutover_device_guard_v1/u);
  assert.match(migration, /fin01_existing_cutover_device_identity_protected/u);
  assert.match(migration, /activated_at = clock_timestamp\(\)/u);
  assert.match(migration, /mode', 'recovery_only'/u);
  assert.match(sql, /legacy-v1-receipt/u);
  assert.match(sql, /financial_idempotency_conflict/u);
  assert.match(sql, /fin01_existing_cutover_recovery_only/u);
});

test('SQL regression covers blockers, success, replay, historical receipt, stop, and tenant isolation', () => {
  for (const marker of [
    'database_financial_operation_or_receipt_unresolved', 'cutover_accepted_stale_preflight',
    'cutover_accepted_local_pending_intent', 'already_applied', 'legacy-new-key',
    'pos_get_financial_operation_receipt_v2', 'already_stopped', 'cutover_recovery_accepted_v1_write',
    'other-tenant-v1', 'loyalty_fin01_v2_required'
  ]) assert.ok(sql.includes(marker), `Missing focused assertion ${marker}`);
  for (const marker of ['fin01_existing_cutover_concurrency_pass', 'wait_event', 'preflight_stale', 'concurrent-station-v1']) {
    assert.ok(runner.includes(marker), `Missing concurrent station assertion ${marker}`);
  }
  for (const marker of [
    'pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2',
    'r5-v1-key', 'r5-existing-v2-key', 'r5_existing_cutover_accepted_v1_write'
  ]) assert.ok(r5.includes(marker), `Missing actual R5 integration assertion ${marker}`);
});
