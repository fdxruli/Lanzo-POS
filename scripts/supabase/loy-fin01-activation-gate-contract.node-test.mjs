import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(`${root}/${path}`, 'utf8');
const migration = (await read('supabase/migrations/20261220061144_loyalty_fin01_v2_activation_gate.sql')).toLowerCase();
const sqlTest = (await read('supabase/tests/loy_fin01_activation_gate_test.sql')).toLowerCase();

test('activation gate is additive and scoped to the wallet program status', () => {
  assert.match(migration.replace(/^(?:--[^\n]*\n|\s)*/u, ''), /^begin;[\s\S]*commit;\s*$/u);
  assert.match(migration, /create or replace function private\.pos_loyalty_fin01_compatibility_v1/u);
  assert.match(migration, /v_protocol is distinct from 2 or v_activated_at is null/u);
  assert.match(migration, /position\('loyalty_wallet_v1' in v_discovery_definition\)/u);
  assert.match(migration, /pos_loyalty_authorize_fin01_request_v1/u);
  assert.match(migration, /pos_loyalty_process_financial_sale_v1/u);
  assert.match(migration, /before insert or update of status on private\.pos_loyalty_programs/u);
  assert.match(migration, /message = 'loyalty_fin01_v2_required'/u);
  assert.doesNotMatch(migration, /\b(?:insert|update|delete)\s+(?:into\s+)?public\.(?:pos_sales|pos_sale_items|pos_sale_payments|pos_financial_operations|pos_customers|pos_customer_ledger)/u);
  assert.doesNotMatch(migration, /create or replace function public\.pos_execute_financial_operation_v1/u);
  assert.match(migration, /revoke all on function private\.pos_loyalty_fin01_compatibility_v1\(uuid\) from public, anon, authenticated, service_role/u);
});

test('isolated SQL regression separates license protocol from installed/advertised wallet capability', () => {
  for (const code of [
    'protocol_not_v2', 'wallet_capability_not_advertised', 'wallet_authorization_hook_missing', 'ready',
    'loyalty_fin01_v2_required', 'loy_fin01_gate_rejection_changed_program_state'
  ]) assert.ok(sqlTest.includes(code), `missing focused SQL assertion ${code}`);
  assert.match(sqlTest, /update private\.pos_fin01_qa_pilots_v2 set protocol=1/u);
  assert.match(sqlTest, /set status='suspended'/u);
  assert.match(sqlTest, /rollback;/u);
});

test('admin UI requires fresh license-specific FIN01 contract evidence before activation', async () => {
  const repository = await read('src/services/salesCloud/loyaltyWalletRepository.js');
  const settings = await read('src/components/settings/PharmacyWalletSettings.jsx');
  const settingsTests = (await read('src/components/settings/__tests__/PharmacyWalletSettings.test.jsx')).toLowerCase();
  const serviceTests = (await read('src/services/salesCloud/__tests__/salesCloudRepository.test.js')).toLowerCase();

  assert.match(repository, /rpcName: 'pos_fin01_sync_contract_v1'/u);
  assert.match(repository, /p_requested_contract: 2/u);
  assert.match(repository, /capabilities\.includes\('loyalty_wallet_v1'\)/u);
  assert.match(repository, /active_protocol === 2/u);
  assert.match(settings, /getLoyaltyFin01Compatibility/u);
  assert.match(settings, /fin01Compatibility\?\.effective !== true/u);
  assert.match(settings, /disabled=\{!canActivate/u);
  assert.match(settings, /LOYALTY_FIN01_V2_REQUIRED/u);
  assert.match(settingsTests, /license still selects fin01 v1/u);
  assert.match(settingsTests, /compatibility could not be verified/u);
  assert.match(serviceTests, /loyalty fin01 compatibility discovery/u);
});
