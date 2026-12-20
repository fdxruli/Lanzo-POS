import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = await read('supabase/migrations/20261220001155_loy_int_01_program_lifecycle.sql');
const normalizedMigration = migration.replace(/\r\n/gu, '\n').toLowerCase();
const restitutionGuard = await read('supabase/migrations/20261220003000_loy_int_01_pending_restitution_close_guard.sql');
const normalizedRestitutionGuard = restitutionGuard.replace(/\r\n/gu, '\n').toLowerCase();

test('LOY-INT-01 migration is additive and leaves every wallet inactive', () => {
  const transaction = migration.replace(/^(?:--[^\n]*\n|\s)*/u, '');
  assert.match(transaction, /^begin;[\s\S]*commit;\s*$/iu);
  assert.match(normalizedMigration, /create table if not exists private\.pos_loyalty_program_lifecycle_events/u);
  assert.match(normalizedMigration, /alter table private\.pos_loyalty_program_lifecycle_events enable row level security/u);
  assert.match(normalizedMigration, /revoke all on private\.pos_loyalty_program_lifecycle_events\s+from public, anon, authenticated, service_role/u);
  assert.match(normalizedMigration, /unique \(license_id, idempotency_key\)/u);
  assert.match(normalizedMigration, /issuance_enabled', false/u);
  assert.match(normalizedMigration, /redemption_enabled', false/u);
  assert.doesNotMatch(normalizedMigration, /\b(?:drop|truncate)\s+table\b/u);

  const beforeLifecycleRpc = normalizedMigration.split('create or replace function public.pos_loyalty_transition_program_v1')[0];
  assert.doesNotMatch(beforeLifecycleRpc, /\binsert into private\.pos_loyalty_(?:programs|program_policies|accounts|entries|rights_lots|period_budgets)\b/u);
  assert.doesNotMatch(beforeLifecycleRpc, /\bupdate private\.pos_loyalty_programs\b/u);
});

test('lifecycle changes require an eligible license, settings actor, locked status and exact policy version', () => {
  assert.match(normalizedMigration, /private\.validate_pos_sync_context\(\s*p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token\s*\)/u);
  assert.match(normalizedMigration, /private\.assert_pos_permission\(v_context, 'settings_controls'\)/u);
  assert.match(normalizedMigration, /private\.pos_loyalty_license_eligible_v1\(v_license_id\)/u);
  assert.match(normalizedMigration, /private\.resolve_cash_actor_key\(v_context\)/u);
  assert.match(normalizedMigration, /device_id is distinct from v_device_id/u);
  assert.match(normalizedMigration, /request_hash is distinct from v_request_hash/u);
  assert.match(normalizedMigration, /pg_catalog\.pg_advisory_xact_lock/u);
  assert.match(normalizedMigration, /from private\.pos_loyalty_programs p[\s\S]*for update/u);
  assert.match(normalizedMigration, /p_expected_policy_version is distinct from v_policy_version/u);
  assert.match(normalizedMigration, /p\.version = v_policy_version/u);
  assert.match(normalizedMigration, /v_monthly_budget_used > v_monthly_budget/u);
  assert.match(normalizedMigration, /from private\.pos_loyalty_accounts a[\s\S]*order by a\.id for update/u);
  assert.match(normalizedMigration, /insert into private\.pos_loyalty_program_lifecycle_events/u);
});

test('only explicit transitions are supported and activation has commercial guards', () => {
  for (const fragment of [
    /p_transition = 'activate' and v_from_status = 'draft' then\s+v_next_status := 'active'/u,
    /p_transition = 'resume' and v_from_status = 'suspended' then\s+v_next_status := 'active'/u,
    /p_transition = 'suspend' and v_from_status = 'active' then\s+v_next_status := 'suspended'/u,
    /p_transition = 'close' and v_from_status in \('draft', 'suspended'\) then\s+v_next_status := 'closed'/u,
    "p_confirmation is distinct from 'activate pharmacy wallet'",
    "p_confirmation is distinct from 'close pharmacy wallet'",
    /loyalty_customer_balances_outstanding/u,
    "v_monthly_budget <= 0",
    "not v_issuance_enabled and not v_redemption_enabled",
    "'loyalty_monthly_budget_below_usage'",
    "'loyalty_lifecycle_transition_invalid'"
  ]) {
    if (fragment instanceof RegExp) assert.match(normalizedMigration, fragment, `missing lifecycle guard: ${fragment}`);
    else assert.ok(normalizedMigration.includes(fragment), `missing lifecycle guard: ${fragment}`);
  }

  assert.match(normalizedMigration, /set search_path = ''/u);
  assert.match(normalizedMigration, /revoke all on function public\.pos_loyalty_transition_program_v1[\s\S]*from public, anon, authenticated, service_role/u);
  assert.match(normalizedMigration, /grant execute on function public\.pos_loyalty_transition_program_v1[\s\S]*to anon, authenticated/u);
});

test('closure preserves future causal restitution and keeps the existing cancellation writer intact', async () => {
  const foundation = await read('supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql');
  const runner = await read('scripts/supabase/run-loy-foundation-01-postgres.mjs');
  const workflow = await read('.github/workflows/financial-checkout-recovery-acceptance.yml');

  assert.match(normalizedRestitutionGuard, /^--[\s\S]*begin;[\s\S]*commit;\s*$/u);
  assert.match(normalizedRestitutionGuard, /create or replace function public\.pos_loyalty_transition_program_v1/u);
  assert.match(normalizedRestitutionGuard, /a\.restored_amount < a\.amount/u);
  assert.match(normalizedRestitutionGuard, /e\.event_type = 'redeem'/u);
  assert.match(normalizedRestitutionGuard, /s\.cancelled_at is null/u);
  assert.match(normalizedRestitutionGuard, /loyalty_restorable_redemptions_outstanding/u);
  assert.match(normalizedRestitutionGuard, /revoke all on function public\.pos_loyalty_transition_program_v1[\s\S]*from public, anon, authenticated, service_role/u);
  assert.match(normalizedRestitutionGuard, /grant execute on function public\.pos_loyalty_transition_program_v1[\s\S]*to anon, authenticated/u);
  assert.doesNotMatch(normalizedRestitutionGuard, /create or replace function private\.pos_loyalty_reverse_cancelled_sale_v1/u);
  assert.match(foundation, /'redemption_restitution'[\s\S]*update private\.pos_loyalty_redemption_allocations[\s\S]*set restored_amount = amount/u);
  assert.match(runner, /loy-int-01-close-restitution-before-fix/u);
  assert.match(runner, /loy-int-01-close-restitution-after-fix/u);
  assert.match(runner, /runLifecycleCloseRestitutionRace/u);
  assert.match(runner, /20261220003000_loy_int_01_pending_restitution_close_guard\.sql/u);
  assert.match(runner, /loy_int_01_restitution_fixture/u);
  assert.match(workflow, /loy_int_01_restitution_fixture/u);
});

test('admin UI uses persisted policy defaults and the old-terminal capability gate stays before writes', async () => {
  const repository = await read('src/services/salesCloud/loyaltyWalletRepository.js');
  const settings = await read('src/components/settings/PharmacyWalletSettings.jsx');
  const protocol = await read('src/services/sync/cloudSyncProtocolV2.js');
  const ledger = await read('src/services/financial/financialIntentLedger.js');
  const protocolTest = await read('src/services/sync/__tests__/cloudSyncProtocolV2.test.js');
  const contracts = await read('docs/loyalty/TRANSACTIONAL-CONTRACTS.md');

  assert.match(repository, /rpcName: 'pos_loyalty_transition_program_v1'/u);
  assert.match(repository, /permission: 'settings_controls'/u);
  assert.match(repository, /p_expected_status: expectedStatus/u);
  assert.match(repository, /p_expected_policy_version: expectedPolicyVersion/u);
  assert.match(repository, /p_idempotency_key: idempotencyKey/u);
  assert.match(repository, /p_confirmation: confirmation/u);
  assert.match(settings, /issuance_enabled: false/u);
  assert.match(settings, /redemption_enabled: false/u);
  assert.match(settings, /disabled=\{!canActivate/u);
  assert.match(settings, /setPendingTransition\(transition\)/u);
  assert.match(settings, /ACTIVATE PHARMACY WALLET/u);
  assert.match(settings, /RESTORABLE_REDEMPTIONS_OUTSTANDING/u);

  const capabilityGate = protocol.indexOf('requiredOptionalCapabilityList.some');
  const financialWrite = protocol.indexOf('client.rpc(rpcName, rpcArgs)');
  assert.ok(capabilityGate >= 0 && financialWrite > capabilityGate, 'the wallet capability must be checked before the financial RPC');
  assert.match(ledger, /requireOptionalCapabilities: \[CLOUD_LOYALTY_WALLET_CAPABILITY\]/u);
  assert.match(protocolTest, /CLOUD_SYNC_OPTIONAL_CAPABILITY_REQUIRED/u);
  assert.match(protocolTest, /keeps legacy-server compatibility only when the dedicated discovery RPC is absent/u);
  assert.match(contracts, /build de todas las terminales históricas no pudo acreditarse/u);
  assert.match(contracts, /no cambia a un escritor legado ni descarta un recibo confirmado/u);
});
