import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { buildApplicationPair } from '../../pwa-updates/build-pair.mjs';
import { canonicalJsonV1 } from '../../../../src/services/financial/financialCanonicalV1.js';

const root = process.cwd();
const fixtureRoot = resolve(root, 'scripts/qa/financial-checkout/ecommerce-pos');
const output = resolve(process.env.LOY_R4_INTEGRATION_EVIDENCE || '/tmp/lanzo-loy-r4-ecommerce-pos');
let dist = join(output, 'site');
const database = process.env.PGDATABASE || 'pr338_integrated_fixture';
const psqlBin = process.env.PSQL_BIN;
const causalReproOnly = process.env.LOY_R6_CAUSAL_ONLY === 'true';
const acquisitionReproOnly = process.env.LOY_R7_CAUSAL_ONLY === 'true';
const cloudAuthorityOnly = process.env.LOY_CLOUD_AUTHORITY_ONLY === 'true';
const freeLocalCashOnly = process.env.ECOM_FREE_LOCAL_CASH_ONLY === 'true';
const zombie = process.env.ZOMBIE_R21 === 'true';
const lost = process.env.ZOMBIE_LOST_REPLY === 'true';
const financialLost = process.env.Z737_FIN_LOST === 'true';
const financialVerify = process.env.Z737_FIN_VERIFY === 'true';
const pwaRecovery = process.env.Z737_PWA_RECOVERY === 'true';
const project = process.env.ZOMBIE_PROJECTION === 'true';
const holdOps = process.env.Z737_HOLD_OPERATIONS === 'true';
const replaceLease = process.env.Z737_REPLACE_LEASE === 'true';
const replaceAttempt = process.env.Z737_REPLACE_ATTEMPT === 'true';
const loseAuthority = process.env.Z737_LOSE_AUTHORITY === 'true';
const expiredProjection = process.env.Z737_PROJECTION_EXPIRED === 'true';
const pendingProjection = process.env.Z737_PROJECTION_PENDING === 'true';
const leaseProbe = process.env.Z737_LEASE_CLASS || (process.env.Z737_EXPIRED_LEASE === 'true' ? 'expired' : '');
assert.ok(['', 'expired', 'active', 'invalid'].includes(leaseProbe));
const ordinary = process.env.ZOMBIE_ORDINARY;
const variant = pwaRecovery ? 'finpwa' : financialVerify ? 'finverify' : financialLost ? 'finlost' : lost && leaseProbe
  ? `lost_${leaseProbe}` : lost ? 'lost' : project && replaceLease ? 'projection_replace' : project && replaceAttempt ? 'projection_attempt' : project && loseAuthority ? 'projection_authority' : project && holdOps ? 'projection_hold' : project && pendingProjection ? 'projection_pending' : project && expiredProjection ? 'projection_expired' : project ? 'projection' : ordinary || 'inbox';
const zombieClone = zombie && (database === 'pos_ecom_r21_' + variant
  || (financialVerify && database.startsWith('pos_ecom_r21_finverify_'))
  || (pwaRecovery && database.startsWith('pos_ecom_r21_finpwa_')));
if (zombie || lost || project || ordinary) {
  assert.ok(zombie && cloudAuthorityOnly && !freeLocalCashOnly);
  assert.ok(['inbox', 'lost', 'projection', 'normal', 'retry', 'finlost', 'finverify', 'finpwa', 'lost_expired', 'lost_active', 'lost_invalid', 'projection_hold', 'projection_replace', 'projection_attempt', 'projection_authority', 'projection_expired', 'projection_pending'].includes(variant));
  if (replaceLease || replaceAttempt || loseAuthority) assert.ok(project && holdOps);
  assert.ok([lost, project, ordinary].filter(Boolean).length <= 1);
}
const dynamicChunkFailureOnly = process.env.ECOM_DYNAMIC_CHUNK_FAILURE_ONLY === 'true';
assert.ok([causalReproOnly, acquisitionReproOnly, cloudAuthorityOnly, freeLocalCashOnly].filter(Boolean).length <= 1, 'Only one integration mode may run at a time');
if (dynamicChunkFailureOnly) assert.equal(cloudAuthorityOnly || freeLocalCashOnly, true,
  'Dynamic chunk failure probe requires either the Pro Cloud or Free Local disposable fixture');
if (cloudAuthorityOnly) assert.ok(zombieClone || ['pos_ecom_cloud_browser', ...(dynamicChunkFailureOnly ? ['ecom_chunk_cloud_725qa'] : [])].includes(database));
if (freeLocalCashOnly) assert.ok(['pos_ecom_free_cash_browser', ...(dynamicChunkFailureOnly ? ['ecom_chunk_free_725qa'] : [])].includes(database));
assert.ok(psqlBin, 'PSQL_BIN must point to the disposable PostgreSQL wrapper');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only loopback PostgreSQL is permitted');
assert.ok(
  (['pr338_integrated_fixture', 'loy_r6_causal_base', 'loy_r7_causal_base'].includes(database) && !cloudAuthorityOnly)
    || (cloudAuthorityOnly && (database === 'pos_ecom_cloud_browser' || zombieClone))
    || (freeLocalCashOnly && database === 'pos_ecom_free_cash_browser')
    || (dynamicChunkFailureOnly && cloudAuthorityOnly && database === 'ecom_chunk_cloud_725qa')
    || (dynamicChunkFailureOnly && freeLocalCashOnly && database === 'ecom_chunk_free_725qa'),
  'Only the candidate or BASE disposable financial fixture is permitted'
);
if (process.env.DIRECT_TERMINAL === 'true') {
  assert.ok(cloudAuthorityOnly && !dynamicChunkFailureOnly && database === 'pos_ecom_cloud_browser');
  assert.equal(process.env.DIRECT_QA_ISOLATED, 'true', 'Requires a fresh disposable browser clone');
}
await mkdir(output, { recursive: true });
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.CANDIDATE) assert.equal(sha, process.env.CANDIDATE);

const psql = (args) => execFileSync(psqlBin, ['-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1', ...args], {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
}).trim();
const psqlConcurrent = async statement => {
  const { stdout } = await promisify(execFile)(psqlBin, ['-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
  return stdout.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))[0];
};
const sqlQuote = (value) => value == null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const uuid = (value) => `${sqlQuote(value)}::uuid`;
const jsonb = (value) => `${sqlQuote(JSON.stringify(value))}::jsonb`;
const textArray = (value = []) => `ARRAY[${value.map(sqlQuote).join(',')}]::text[]`;
const fixtureSql = resolve(root, 'supabase/tests/fixtures/loy-r3/ecommerce-pos-orders.sql');
let candidateFenceInstalled = false;
if (cloudAuthorityOnly || freeLocalCashOnly) {
  // Run against the exact candidate migration when CI built this fixture after
  // the PostgreSQL acceptance. Standalone historical reproductions still apply
  // the installed fencing migration before seeding synthetic orders.
  assert.equal(psql(['-c', 'select current_database()']), database);
  candidateFenceInstalled = psql(['-c',
    "select to_regclass('private.pos_ecom_conversion_cancel_tx_v1') is not null"]) === 't';
  if (!candidateFenceInstalled) {
    execFileSync(psqlBin, ['-d', database, '-X', '-v', 'ON_ERROR_STOP=1', '-f',
      resolve(root, 'supabase/migrations/20261209220000_pos_ecom_financial_review_fencing_v1.sql')], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
    });
  }
}
if (!dynamicChunkFailureOnly) {
  execFileSync(psqlBin, ['-d', database, '-X', '-v', 'ON_ERROR_STOP=1',
    ...(freeLocalCashOnly ? ['-v', 'free_local_cash=true'] : []), '-f', fixtureSql], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  });
}
const storeInboxFunctionMigration = resolve(root,
  'supabase/migrations/20260910082620_ecommerce_phase3_reservation_admin_summary_r1.sql');
const storeInboxGrantMigration = resolve(root,
  'supabase/migrations/20260910212349_ecommerce_phase3_admin_inbox_anon_rpc_grants_r1.sql');
const storeInboxMigrations = candidateFenceInstalled
  ? [storeInboxGrantMigration]
  : [storeInboxFunctionMigration, storeInboxGrantMigration];
for (const migration of storeInboxMigrations) {
  execFileSync(psqlBin, ['-d', database, '-X', '-v', 'ON_ERROR_STOP=1', '-f', migration], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  });
}
const ecommerceOrderManagementMigration = await readFile(resolve(root,
  'supabase/migrations/20260710174725_ecom_rpc_2_order_management.sql'), 'utf8');
const markOrderSeenStart = ecommerceOrderManagementMigration.indexOf(
  'create or replace function public.ecommerce_admin_mark_order_seen(');
assert.ok(markOrderSeenStart >= 0, 'Canonical ecommerce mark-seen RPC definition must exist');
const markOrderSeenSource = ecommerceOrderManagementMigration.slice(markOrderSeenStart);
const markOrderSeenDelimiter = markOrderSeenSource.match(/\bas (\$\w*\$)/i)?.[1];
assert.ok(markOrderSeenDelimiter, 'Canonical ecommerce mark-seen RPC delimiter must exist');
const markOrderSeenDefinitionEnd = markOrderSeenSource.indexOf(markOrderSeenDelimiter + ';');
assert.ok(markOrderSeenDefinitionEnd >= 0, 'Canonical ecommerce mark-seen RPC definition must be complete');
const markOrderSeenDefinition = markOrderSeenSource.slice(0, markOrderSeenDefinitionEnd + markOrderSeenDelimiter.length + 1);
execFileSync(psqlBin, ['-d', database, '-X', '-v', 'ON_ERROR_STOP=1', '-c', `${markOrderSeenDefinition}
alter function public.ecommerce_admin_mark_order_seen(text,text,text,uuid,text) owner to postgres;
revoke all on function public.ecommerce_admin_mark_order_seen(text,text,text,uuid,text) from public;
grant execute on function public.ecommerce_admin_mark_order_seen(text,text,text,uuid,text) to anon, authenticated;`], {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
});
const storeInboxSqlContract = JSON.parse(psql(['-c', `select jsonb_build_object(
  'adminListOrders', (select jsonb_build_object(
    'sourceHash', md5(p.prosrc), 'owner', pg_get_userbyid(p.proowner),
    'securityDefiner', p.prosecdef,
    'emptySearchPath', coalesce(p.proconfig @> array['search_path=""'], false),
    'anonExecute', has_function_privilege('anon', p.oid, 'EXECUTE'),
    'authenticatedExecute', has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    from pg_catalog.pg_proc p
    where p.oid = 'public.ecommerce_admin_list_orders(text,text,text,text,text,integer,integer)'::regprocedure),
  'authorizationSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.ecommerce_orders_authorize_v1(text,text,text,text,text)'::regprocedure),
  'fulfillmentSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.ecommerce_order_fulfillment_terminal_v1(text)'::regprocedure),
  'errorSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.ecommerce_orders_error_v1(text,text,jsonb)'::regprocedure),
  'markOrderSeen', (select jsonb_build_object(
    'sourceHash', md5(p.prosrc), 'owner', pg_get_userbyid(p.proowner),
    'securityDefiner', p.prosecdef,
    'emptySearchPath', coalesce(p.proconfig @> array['search_path=""'], false),
    'anonExecute', has_function_privilege('anon', p.oid, 'EXECUTE'),
    'authenticatedExecute', has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    from pg_catalog.pg_proc p
    where p.oid = 'public.ecommerce_admin_mark_order_seen(text,text,text,uuid,text)'::regprocedure),
  'markOrderSeenAuthorizationSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.ecommerce_orders_authorize_v1(text,text,text,text,text)'::regprocedure),
  'markOrderSeenBroadcastSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.broadcast_ecommerce_order_change_v1(uuid,uuid,text,text)'::regprocedure),
  'markOrderSeenErrorSourceHash', (select md5(p.prosrc) from pg_catalog.pg_proc p
    where p.oid = 'private.ecommerce_orders_error_v1(text,text,jsonb)'::regprocedure))::text` ]));
assert.deepEqual(storeInboxSqlContract, {
  adminListOrders: {
    sourceHash: candidateFenceInstalled ? '0d53d41a0545d3f4ef68c21acc5e6b7f' : '4ad9f533fbb0f501d76786a3b3551582',
    owner: 'postgres',
    securityDefiner: true,
    emptySearchPath: true,
    anonExecute: true,
    authenticatedExecute: true
  },
  authorizationSourceHash: 'c4523685ca44ee2e0e7279e947e4e272',
  fulfillmentSourceHash: 'c881ec6f63caa3507970ad9c98fd3ebf',
  errorSourceHash: 'e2db799600a4941dc6b0aee8316ebd3c',
  markOrderSeen: {
    sourceHash: '238204bcc711dfb3f6af15162ff56604',
    owner: 'postgres',
    securityDefiner: true,
    emptySearchPath: true,
    anonExecute: true,
    authenticatedExecute: true
  },
  markOrderSeenAuthorizationSourceHash: 'c4523685ca44ee2e0e7279e947e4e272',
  markOrderSeenBroadcastSourceHash: 'd8a47b0b4f22f0667dc55719580f8570',
  markOrderSeenErrorSourceHash: 'e2db799600a4941dc6b0aee8316ebd3c'
}, 'Store inbox implementation and authorization metadata must match the effective fixture revision');
if (candidateFenceInstalled) {
  assert.equal(psql(['-c', `select position('private.pos_ecom_order_financial_snapshot_v1' in prosrc)>0
    from pg_proc where oid='public.ecommerce_admin_list_orders(text,text,text,text,text,integer,integer)'::regprocedure`]),
  't', 'Candidate inbox must project the durable financial snapshot');
}

if (process.env.DIRECT_TERMINAL === 'true') {
  const { prepareTerminal } = await import('../../direct-continuity/terminal.mjs');
  prepareTerminal(psql);
}
if (cloudAuthorityOnly) {
  psql(['-c', `begin;
    update public.pos_cash_sessions set status='closed', closed_at=now()
    where id in ('lab-cash-a','loy-r3-ecommerce-pos-cash') and status='open';
    insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at)
    values ('00000000-0000-0000-0000-000000000001',pg_current_xact_id(),2,now())
    on conflict (license_id) do update set protocol=2,activated_at=now();
    insert into private.pos_ecom_cloud_authority_enrollment_v1(license_id)
    values ('00000000-0000-0000-0000-000000000001') on conflict (license_id) do nothing;
    commit;`]);
}
const policy = JSON.parse(psql(['-c', `select jsonb_build_object(
  'business',(select business_name from public.business_profiles where license_id='00000000-0000-0000-0000-000000000001'),
  'protocol',(select protocol from private.pos_fin01_qa_pilots_v2 where license_id='00000000-0000-0000-0000-000000000001'),
  'activatedAt',(select activated_at from private.pos_fin01_qa_pilots_v2 where license_id='00000000-0000-0000-0000-000000000001'))::text` ]));
assert.equal(policy.business, 'FARMACIA MUSE QA — synthetic LOY R3');
assert.equal(policy.protocol, freeLocalCashOnly ? null : cloudAuthorityOnly ? 2 : 1);
if (cloudAuthorityOnly) assert.ok(policy.activatedAt);
else assert.equal(policy.activatedAt, null);

const quoteAuth = (args) => [
  sqlQuote(args.p_license_key), sqlQuote(args.p_device_fingerprint), sqlQuote(args.p_security_token), sqlQuote(args.p_staff_session_token)
];
const rpcSql = (name, args) => {
  const auth = quoteAuth(args);
  switch (name) {
    case 'ecommerce_admin_list_orders':
      return `select public.${name}(${auth[0]},${auth[1]},${auth[2]},${auth[3]},${sqlQuote(args.p_status)},${Number(args.p_limit || 50)},${Number(args.p_offset || 0)})::text`;
    case 'ecommerce_admin_mark_order_seen':
      return `select public.${name}(${auth[0]},${auth[1]},${auth[2]},${uuid(args.p_order_id)},${auth[3]})::text`;
    case 'ecommerce_admin_accept_order':
      return `select public.${name}(${auth[0]},${auth[1]},${auth[2]},${uuid(args.p_order_id)},${auth[3]})::text`;
    case 'ecommerce_admin_get_order':
      return `select public.${name}(${auth[0]},${auth[1]},${auth[2]},${uuid(args.p_order_id)},${auth[3]})::text`;
    case 'ecommerce_admin_update_order_fulfillment':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${sqlQuote(args.p_transition)},${Number(args.p_expected_version)},${sqlQuote(args.p_idempotency_key)},${sqlQuote(args.p_public_message)})::text`;
    case 'ecommerce_prepare_pos_cloud_authority_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)})::text`;
    case 'ecommerce_get_pos_cloud_preparation_v2':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)})::text`;
    case 'ecommerce_prepare_pos_cloud_authority_v2':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${sqlQuote(args.p_mode)},${args.p_expected_generation ? uuid(args.p_expected_generation) : 'NULL'})::text`;
    case 'ecommerce_get_pos_cloud_authority_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_generation)},${uuid(args.p_claim_token)})::text`;
    case 'ecommerce_acquire_pos_cloud_authority_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${sqlQuote(args.p_financial_key)},${sqlQuote(args.p_request_hash)},${jsonb(args.p_request)})::text`;
    case 'ecommerce_execute_pos_cloud_authority_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_generation)},${sqlQuote(args.p_financial_key)},${sqlQuote(args.p_request_hash)},${jsonb(args.p_request)},${jsonb(args.p_sync_contract)})::text`;
    case 'ecommerce_resolve_pos_cloud_sale_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${uuid(args.p_generation)},${sqlQuote(args.p_financial_key)},${sqlQuote(args.p_request_hash)})::text`;
    case 'ecommerce_reconcile_pos_financial_sale_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)})::text`;
    case 'ecommerce_admin_claim_pos_draft':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${sqlQuote(args.p_request_key)})::text`;
    case 'ecommerce_admin_confirm_pos_draft':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${sqlQuote(args.p_draft_id)})::text`;
    case 'ecommerce_admin_release_pos_draft':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${sqlQuote(args.p_reason)})::text`;
    case 'ecommerce_get_pos_conversion_state':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)})::text`;
    case 'ecommerce_get_pos_financial_review_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)})::text`;
    case 'ecommerce_protect_pos_financial_review_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)})::text`;
    case 'ecommerce_confirm_free_local_sale_v1':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${sqlQuote(args.p_draft_id)},${sqlQuote(args.p_attempt_id)},${sqlQuote(args.p_sale_id)},${sqlQuote(args.p_conversion_key)},${sqlQuote(args.p_local_receipt_id)})::text`;
    case 'ecommerce_begin_pos_conversion':
    case 'ecommerce_complete_pos_conversion':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${sqlQuote(args.p_draft_id)},${sqlQuote(args.p_attempt_id)},${sqlQuote(args.p_sale_id)},${sqlQuote(args.p_conversion_key)})::text`;
    case 'ecommerce_cancel_pos_conversion':
      return `select public.${name}(${auth.join(',')},${uuid(args.p_order_id)},${uuid(args.p_claim_token)},${sqlQuote(args.p_attempt_id)},${sqlQuote(args.p_sale_id)},${sqlQuote(args.p_conversion_key)},${sqlQuote(args.p_reason)})::text`;
    case 'pos_fin01_sync_contract_v1':
      return `select public.${name}(${auth.join(',')},${Number(args.p_requested_contract || 2)},${textArray(args.p_capabilities)})::text`;
    case 'pos_get_current_cash_session':
      return `select public.${name}(${auth.join(',')})::text`;
    case 'pos_get_sale':
      return `select public.${name}(${auth.join(',')},${sqlQuote(args.p_sale_id)})::text`;
    case 'pos_snapshot_sync_contract_v1':
      return `select public.${name}(${auth.join(',')},${Number(args.p_requested_contract || 1)})::text`;
    case 'pos_get_cash_station_state':
      return `select public.${name}(${auth.join(',')})::text`;
    case 'pos_execute_financial_operation_v1':
      return `select public.${name}(${auth.join(',')},${sqlQuote(args.p_idempotency_key)},${sqlQuote(args.p_request_hash)},${sqlQuote(args.p_operation_type)},${jsonb(args.p_request)})::text`;
    case 'pos_execute_financial_operation_v2':
      return `select public.${name}(${auth.join(',')},${sqlQuote(args.p_idempotency_key)},${sqlQuote(args.p_request_hash)},${sqlQuote(args.p_operation_type)},${jsonb(args.p_request)},${jsonb(args.p_sync_contract)})::text`;
    case 'pos_get_financial_operation_receipt':
      return `select public.${name}(${auth.join(',')},${sqlQuote(args.p_idempotency_key)},${sqlQuote(args.p_request_hash)})::text`;
    case 'pos_get_financial_operation_receipt_v2':
      return `select public.${name}(${auth.join(',')},${sqlQuote(args.p_idempotency_key)},${sqlQuote(args.p_request_hash)},${jsonb(args.p_sync_contract)})::text`;
    default:
      throw Object.assign(new Error(`LOY_R3_RPC_NOT_ALLOWLISTED:${name}`), { code: 'LOY_R3_RPC_NOT_ALLOWLISTED' });
  }
};

if (process.env.DIRECT_TERMINAL === 'true') {
  assert.ok(cloudAuthorityOnly);
  const { run } = await import('../../direct-continuity/terminal.mjs');
  await run({ psql, rpcSql, sqlQuote, output });
  process.exit(0);
}

const safeRpcCall = (name, args) => ({
  name,
  orderId: args.p_order_id || null,
  requestKey: args.p_request_key || null,
  draftId: args.p_draft_id || null,
  claimIdentity: args.p_claim_token && args.p_order_id
    ? `claim-${createHash('sha256').update(`${args.p_order_id}:${args.p_claim_token}`).digest('hex').slice(0, 16)}`
    : null,
  tenantIdentity: args.p_license_key
    ? `tenant-${createHash('sha256').update(args.p_license_key).digest('hex').slice(0, 16)}`
    : null,
  deviceIdentity: args.p_device_fingerprint
    ? `device-${createHash('sha256').update(args.p_device_fingerprint).digest('hex').slice(0, 16)}`
    : null,
  securityTokenProvided: Boolean(args.p_security_token),
  staffSessionTokenProvided: Boolean(args.p_staff_session_token),
  idempotencyKey: args.p_idempotency_key || args.p_financial_key || null,
  generation: args.p_generation || null,
  requestHash: args.p_request_hash || null,
  operationType: args.p_operation_type || null,
  requestContract: args.p_requested_contract ?? null,
  capabilities: args.p_capabilities || null,
  saleId: args.p_request?.sale?.id || args.p_sale_id || null,
  ecommerceOrderId: args.p_request?.sale?.ecommerce_order_id || args.p_request?.sale?.metadata?.ecommerceOrderId || null
});
const sensitiveEvidenceKeys = /(?:token|secret|password|credential|authorization|fingerprint|cookie|license(?:key|id|identity)?|session(?:id|token)?|financialkey|requesthash|requestdigest|idempotencykey|conversionkey|claim(?:token|identity)|generation|device(?:identity|id|ref)|actor(?:key|id)|proof)/i;
const fixtureCredentials = ['lab-admin-session', 'lab-device-token-a', 'lab-license-a'];
const sanitizeEvidenceValue = (value) => {
  if (Array.isArray(value)) return value.map(sanitizeEvidenceValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !sensitiveEvidenceKeys.test(key.replace(/[^a-z0-9]/gi, '')))
      .map(([key, nested]) => [key, sanitizeEvidenceValue(nested)]));
  }
  if (typeof value !== 'string') return value;
  return fixtureCredentials.reduce((safe, credential) => safe.replaceAll(credential, '[REDACTED]'), value)
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
};
const serializeSafeEvidence = (value) => JSON.stringify(sanitizeEvidenceValue(value), null, 2);
const rpcCalls = [];
let armedTransportFailure = null;
let receiptBlocked = false;
let receiptContradictory = false;
let armedRpcBarrier = null;
let server;
let deployedBuild = 'A';
const writeJson = (response, value, status = 200) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
};

const exposeFinancialIntentPreparation = {
  name: 'loy-r3-expose-financial-intent-ledger-readonly',
  enforce: 'post',
  transform(source, id) {
    const file = id.split('?')[0];
    if ((cloudAuthorityOnly || freeLocalCashOnly)
      && file.endsWith('/src/services/ecommerce/ecommerceOrderServiceBase.js')) {
      const authArgsSignature = 'const buildAuthArgs = async (licenseDetails = {}) => {';
      const authContextRead = '  const authContext = await buildPosSyncAuthContext({ licenseKey });';
      assert.equal(source.split(authArgsSignature).length - 1, 1,
        'Credential race must observe the real auth-context resolver');
      assert.equal(source.split(authContextRead).length - 1, 1,
        'Credential race must pause only after the real credential context resolves');
      source = source.replace(authArgsSignature,
        'const buildAuthArgs = async (licenseDetails = {}, operation = null, orderId = null) => {')
        .replace(authContextRead,
          `${authContextRead}\n  await globalThis.__loyR4WaitDuringCredentialResolution?.(operation, orderId);`);
      const localStart = source.indexOf('const mutatePosDraft = async');
      const localEnd = source.indexOf('\nexport const claimEcommerceOrderPosDraft', localStart);
      assert.ok(localStart >= 0 && localEnd > localStart,
        'Credential dispatch race must instrument the real Local POS draft service');
      let localMutation = source.slice(localStart, localEnd);
      const localAuthCall = '    const authArgs = await buildAuthArgs(licenseDetails);';
      assert.equal(localMutation.split(localAuthCall).length - 1, 1,
        'Local claim/confirm must carry its exact folio into the credential wait');
      localMutation = localMutation.replace(localAuthCall,
        '    const authArgs = await buildAuthArgs(licenseDetails, rpcName, orderId);');
      source = `${source.slice(0, localStart)}${localMutation}${source.slice(localEnd)}`;

      const cloudStart = source.indexOf('export async function prepareEcommerceCloudAuthority');
      const cloudEnd = source.indexOf('\nexport async function getEcommerceCloudPreparationState', cloudStart);
      assert.ok(cloudStart >= 0 && cloudEnd > cloudStart, 'Cloud preparation service must remain present');
      const cloudAuthCall = '    const authArgs = await buildAuthArgs(licenseDetails);';
      let cloudMutation = source.slice(cloudStart, cloudEnd);
      assert.equal(cloudMutation.split(cloudAuthCall).length - 1, 1,
        'Cloud v2 preparation must carry its exact folio into the credential wait');
      if (cloudAuthorityOnly) {
        cloudMutation = cloudMutation.replace(cloudAuthCall,
          "    const authArgs = await buildAuthArgs(licenseDetails, 'ecommerce_prepare_pos_cloud_authority_v2', orderId);");
        source = `${source.slice(0, cloudStart)}${cloudMutation}${source.slice(cloudEnd)}`;
      }
      return source;
    }
    if (file.endsWith('/src/services/ecommerce/ecommercePosDraftPreparation.js')
      && !causalReproOnly && !acquisitionReproOnly) {
      const cartClassifierImport = '  countCommercialOrders,\n  isCommerciallyParkedCheckout,';
      assert.equal(source.split(cartClassifierImport).length - 1, 1,
        'Preparation trace must import the production empty-cart classifier');
      source = source.replace(cartClassifierImport,
        '  countCommercialOrders,\n  isEmptyUncommittedCommercialCart,\n  isCommerciallyParkedCheckout,');
      const detailRead = '  const detailResult = await getEcommerceOrder({ licenseDetails, orderId: order.id });';
      const activeOrderRead = '  let activeOrders = useActiveOrders.getState();\n  let existing = activeOrders.activeOrders.get(draftId);';
      const claimRead = '    const claimResult = await claimEcommerceOrderPosDraft({\n      licenseDetails,\n      orderId: remoteOrder.id,\n      requestKey: createRequestKey(remoteOrder.id),\n      isRequestCurrent: isPreparationCurrent\n    });';
      for (const anchor of [detailRead, activeOrderRead, claimRead]) {
        assert.equal(source.split(anchor).length - 1, 1, `Preparation trace anchor must be unique: ${anchor.split('\n')[0]}`);
      }
      source = source.replace(detailRead, `${detailRead}
  if (globalThis.__loyR4PreparationTrace?.targetOrderId === order.id) {
    const readOrder = detailResult?.order;
    globalThis.__loyR4PreparationTrace.events.push({ stage: 'read', requested: true,
      success: detailResult?.success === true, code: detailResult?.code || null,
      orderStatus: readOrder?.status || null, draftStatus: readOrder?.posDraft?.status || null,
      reservationStatus: readOrder?.stockReservation?.status || null });
  }`);
      source = source.replace(activeOrderRead, `${activeOrderRead}
  if (globalThis.__loyR4PreparationTrace?.targetOrderId === order.id) {
    const entries = Array.from(activeOrders.activeOrders.values());
    const commercialCount = countCommercialOrders(activeOrders.activeOrders);
    globalThis.__loyR4PreparationTrace.events.push({ stage: 'count', commercialCount,
      limit: startState.enableMultipleOrders === true ? 10 : 1,
      enableMultipleOrders: startState.enableMultipleOrders === true,
      classification: entries.map(candidate => {
        const parked = isCommerciallyParkedCheckout(candidate);
        const empty = isEmptyUncommittedCommercialCart(candidate);
        const included = !parked && !empty;
        return { slot: candidate.id === draftId ? 'target_draft'
          : candidate.ecommerceFinancialReviewState === 'review_protected' ? 'historical_review'
            : empty ? 'empty_cart' : 'other',
          reviewProtected: candidate.ecommerceFinancialReviewState === 'review_protected',
          isParked: parked, isEmptyPlaceholder: empty,
          includedInCommercialCount: included, isSelected: candidate.id === activeOrders.currentOrderId,
          itemCount: Array.isArray(candidate.items) ? candidate.items.length : null };
      }) });
  }`);
      source = source.replace(claimRead, `${claimRead}
    if (globalThis.__loyR4PreparationTrace?.targetOrderId === order.id) {
      globalThis.__loyR4PreparationTrace.events.push({ stage: 'claim', requested: true,
        success: claimResult?.success === true, code: claimResult?.code || null });
    }`);
      return source;
    }
    if (file.endsWith('/src/hooks/pos/useActiveOrders.js')
      && freeLocalCashOnly && !causalReproOnly && !acquisitionReproOnly) {
      const persistedMerge = '      const currentOrderId = persistedState?.currentOrderId ?? currentState.currentOrderId;';
      const databaseMerge = '        const selected = ordersMap.get(get().currentOrderId);';
      assert.equal(source.split(persistedMerge).length - 1, 1, 'Rehydration trace merge anchor must be unique');
      assert.equal(source.split(databaseMerge).length - 1, 1, 'Database order load trace anchor must be unique');
      source = source.replace(persistedMerge, `${persistedMerge}
      const __qaHistoricalId = globalThis.__loyR4PreparationTrace?.historicalOrderId
        ? 'ecom-' + globalThis.__loyR4PreparationTrace.historicalOrderId : null;
      if (__qaHistoricalId) {
        const incoming = Array.isArray(persistedState?.activeOrders)
          ? new Map(persistedState.activeOrders).get(__qaHistoricalId) : null;
        const current = currentState.activeOrders?.get?.(__qaHistoricalId) || null;
        globalThis.__loyR4PreparationTrace.events.push({ stage: 'active_order_persist_merge',
          incomingPresent: Boolean(incoming), incomingProtected: incoming?.ecommerceFinancialReviewState === 'review_protected',
          currentPresent: Boolean(current), currentProtected: current?.ecommerceFinancialReviewState === 'review_protected' });
      }`);
      source = source.replace(databaseMerge, `        const __qaHistoryId = globalThis.__loyR4PreparationTrace?.historicalOrderId
          ? 'ecom-' + globalThis.__loyR4PreparationTrace.historicalOrderId : null;
        if (__qaHistoryId) {
          const loaded = ordersMap.get(__qaHistoryId) || null;
          const durable = allOpenSales.find(sale => sale.id === __qaHistoryId) || null;
          globalThis.__loyR4PreparationTrace.events.push({ stage: 'active_order_database_merge',
            durablePresent: Boolean(durable), durableStatus: durable?.status || null,
            durableProtected: isParkedEcommerceFinancialReview(durable),
            loadedPresent: Boolean(loaded), loadedProtected: loaded?.ecommerceFinancialReviewState === 'review_protected' });
        }
${databaseMerge}`);
      return source;
    }
    if (file.endsWith('/src/pages/EcommerceOrdersPage.jsx')
      && !causalReproOnly && !acquisitionReproOnly) {
      const prepareResult = '        result = await prepareEcommerceOrderPosDraft({ order, expectedCashContext, isRequestCurrent });';
      assert.equal(source.split(prepareResult).length - 1, 1,
        'Preparation trace must observe the real tray handler result');
      return source.replace(prepareResult, `${prepareResult}
      if (globalThis.__loyR4PreparationTrace?.targetOrderId === scope.orderId) {
        globalThis.__loyR4PreparationTrace.events.push({ stage: 'prepare_result',
          success: result?.success === true, code: result?.code || null, message: result?.message || null });
      }`);
    }
    if (dynamicChunkFailureOnly && file.endsWith('/src/services/utils.js')) {
      const messageModalAnchor = 'export function showMessageModal(message, onConfirm = null, options = {}) {';
      assert.equal(source.split(messageModalAnchor).length - 1, 1,
        'Dynamic chunk probe must observe the production user-message function');
      return source.replace(messageModalAnchor, `${messageModalAnchor}
  if (globalThis.__loyR4ShownMessages) globalThis.__loyR4ShownMessages.push({
    message: String(message), type: options?.type || null, hasConfirm: typeof onConfirm === 'function'
  });`);
    }
    if (file.endsWith('/src/services/financial/financialIntentLedger.js')) {
      if (project) {
        const projection = '        project: projectionArgs => {';
        assert.ok(source.includes(projection), 'Recovery harness must hold the actual projection callback');
        source = source.replace(projection, `        project: async projectionArgs => {
          if (globalThis.__holdLegacyProjection && intent.operationType === 'sale.cashier_inventory') {
            throw new Error('QA_INTERRUPT_BEFORE_LOCAL_PROJECTION');
          }
          if (globalThis.__z737HoldProjection && intent.operationType === 'sale.cashier_inventory') {
            globalThis.__z737ProjectionHeld = true;
            await new Promise(resolve => { globalThis.__z737ReleaseProjection = resolve; });
          }
`);
      }
      assert.match(source, /const persistPreparedFinancialIntent = async/);
      return `${source}\nexport { persistPreparedFinancialIntent as __qaPersistPreparedFinancialIntent };\n`;
    }
    if (file.endsWith('/src/services/ecommerce/installEcommercePosActiveOrderGuards.js')) {
      assert.match(source, /let installed = false;/, 'The causal probe must inspect the real installer lifecycle');
      return `${source}\nglobalThis.__loyR6GuardInstallerInstalled = () => installed;\n`;
    }
    if (file.endsWith('/src/hooks/pos/useEcommercePosCheckoutGateRuntime.js')) {
      const saleResultPattern = /const saleResult = await checkout\.handleProcessOrder\([^;\n]*\);/g;
      const saleResultMatches = source.match(saleResultPattern) || [];
      assert.equal(saleResultMatches.length, 1, 'The integrated probe must observe the real checkout callback result');
      return source.replace(saleResultPattern, (saleResultLine) => (
        `${saleResultLine}\n    globalThis.__loyR3RawSaleResult = saleResult;\n    globalThis.__loyR3SaleExecutionMode = saleExecutionMode;`
      ));
    }
    if (file.endsWith('/src/hooks/pos/usePosCheckout.js')) {
      const cashResultPattern = /const ensuredCashSession = await asegurarCajaAbierta\?\.\((?:\{\s*requireExplicitOpening:\s*snapshot\.origin === 'ecommerce'\s*\})?\);/g;
      assert.ok(cashResultPattern.test(source), 'The integrated probe must observe live cash preflight');
      cashResultPattern.lastIndex = 0;
      return source.replace(cashResultPattern, cashResultLine => `${cashResultLine}\n                globalThis.__loyR3CashChecks = [...(globalThis.__loyR3CashChecks || []), ensuredCashSession];`)
        .replaceAll('catch (cashError) {', `catch (cashError) {\n                globalThis.__loyR3CashErrors = [...(globalThis.__loyR3CashErrors || []), { code: cashError?.code || null, message: cashError?.message || String(cashError) }];`);
    }
    if (file.endsWith('/src/hooks/useCaja.js')) {
      const cashReadPattern = /const result = await cashRepository\.getCurrentCashSession\(\{ force \}\);/g;
      const cashReadMatches = source.match(cashReadPattern) || [];
      assert.equal(cashReadMatches.length, 1, 'The integrated probe must capture the real authoritative cash read');
      return source.replace(cashReadPattern, (currentRead) => (
        '        const cashModeForProbe = cashRepository.getMode();\n' +
        '        globalThis.__loyR3CashMode = cashModeForProbe\n' +
        '          ? { online: cashModeForProbe.online, cloudEnabled: cashModeForProbe.cloudEnabled }\n' +
        '          : null;\n' +
        `${currentRead}\n` +
        '        globalThis.__loyR3CashCurrentPreflight = result;'
      ));
    }
    if (file.endsWith('/src/services/cash/cashRepository.js')) {
      const failureLine = 'const networkUnavailable = isCashNetworkUnavailableError(error);';
      assert.equal(source.split(failureLine).length - 1, 1, 'The integrated probe must capture the underlying cash preflight failure');
      return source.replace(failureLine, `${failureLine}\n      globalThis.__loyR3CashRepositoryFailure = { code: error?.code || null, message: error?.message || String(error), details: error?.details || null };`);
    }
    if (!file.endsWith('/src/hooks/pos/usePos.js')) return;
    const checkoutAction = 'handleInitiateCheckout: checkout.handleInitiateCheckout,';
    const processAction = `handleProcessOrder: (paymentData, paymentModalOwner = null) => canonicalCheckout.isCurrentPaymentAttempt(paymentModalOwner)
                ? checkout.handleProcessOrder(paymentData, paymentModalOwner)
                : buildStaleCheckoutAttemptResult(),`;
    assert.equal(source.split(checkoutAction).length - 1, 2, 'The real checkout initiation callback must remain wired through usePos and table actions');
    assert.equal(source.split(processAction).length - 1, 1, 'The real payment callback must remain wired through usePos');
    return source.replaceAll(checkoutAction, `handleInitiateCheckout: (...args) => {
                globalThis.__loyR3CheckoutInitiationCalls = (globalThis.__loyR3CheckoutInitiationCalls || 0) + 1;
                globalThis.__loyR3CheckoutInitiationResult = { pending: true };
                const result = checkout.handleInitiateCheckout(...args);
                Promise.resolve(result).then(
                    value => { globalThis.__loyR3CheckoutInitiationResult = value ?? { returnedUndefined: true }; },
                    error => { globalThis.__loyR3CheckoutInitiationResult = { error: String(error?.message || error) }; }
                );
                return result;
            },`).replace(processAction, `handleProcessOrder: (paymentData, paymentModalOwner = null) => {
                globalThis.__loyR3PaymentProcessCalls = (globalThis.__loyR3PaymentProcessCalls || 0) + 1;
                globalThis.__loyR3PaymentProcessOwner = {
                    ...paymentModalOwner,
                    currentOrderId: globalThis.loyR3POS?.getCurrentOrder()?.id || null
                };
                const result = canonicalCheckout.isCurrentPaymentAttempt(paymentModalOwner)
                    ? checkout.handleProcessOrder(paymentData, paymentModalOwner)
                    : buildStaleCheckoutAttemptResult();
                Promise.resolve(result).then(
                    value => { globalThis.__loyR3PaymentProcessResult = value ?? { returnedUndefined: true }; },
                    error => { globalThis.__loyR3PaymentProcessResult = { error: String(error?.message || error) }; }
                );
                return result;
            },`);
  }
};

const buildOptionsFor = (buildRoot, outDir, includePwa) => ({
  configFile: includePwa ? resolve(buildRoot, 'vite.config.js') : false,
  plugins: [
    ...(!includePwa ? [react()] : []),
    exposeFinancialIntentPreparation,
    ...(includePwa ? [{ name: 'financial-fixture-entry', enforce: 'pre',
      transformIndexHtml: { order: 'pre', handler: html => {
        const productionMount = '<div id="root"></div>';
        assert.ok(html.includes(productionMount), 'Production PWA HTML must retain the root mount before fixture injection');
        return html.replace(productionMount,
          '<main><h1>LOY R3 Store to POS checkout</h1><p>Actor: <output id="qa-actor"></output></p>'
            + '<div id="qa-pos"></div><pre id="qa-evidence">Loading</pre></main>')
          .replace('/src/main.jsx', '/scripts/qa/financial-checkout/ecommerce-pos/fixture.jsx');
      } }
    }] : [])
  ],
  root: includePwa ? buildRoot : fixtureRoot,
  envFile: false,
  define: {
    'import.meta.env.VITE_QA_ECOMMERCE_FREE_LOCAL': JSON.stringify(String(freeLocalCashOnly)),
    'import.meta.env.VITE_QA_Z737_HOLD': JSON.stringify(String(holdOps || pwaRecovery)),
    'import.meta.env.VITE_QA_PWA_PAIR': JSON.stringify(String(pwaRecovery)),
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:9'),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('synthetic-loopback-key'),
    'import.meta.env.VITE_ENABLE_CLOUD_CASHIER_SALES': JSON.stringify('true'),
    'import.meta.env.VITE_ENABLE_CLOUD_CASHIER_INVENTORY': JSON.stringify('true')
  },
  resolve: {
    alias: [
      { find: '@', replacement: resolve(buildRoot, 'src') },
      ...(includePwa ? [{ find: /^.*App\.jsx$/,
        replacement: resolve(fixtureRoot, 'pwaAppStub.jsx') }] : []),
      ...(includePwa ? [{ find: /^(?:.*\/)?useStatsStore(?:\.js)?$/,
        replacement: resolve(fixtureRoot, 'pwaStatsStub.js') }] : []),
      { find: resolve(buildRoot, 'src/hooks/useInventoryMovement.js'), replacement: resolve(fixtureRoot, 'inventoryMovementHook.js') }
    ]
  },
  worker: { format: 'es' },
  build: { outDir, emptyOutDir: true },
  logLevel: 'error'
});

let buildDirectories = { A: dist, B: dist };
let pwaBuildInfo = null;
if (pwaRecovery) {
  const baselineRef = process.env.UPDATE_QA_BASELINE_REF || 'origin/main';
  const historicalRef = process.env.UPDATE_QA_HISTORICAL_REF;
  const z737FixRef = process.env.UPDATE_QA_Z737_FIX_REF;
  assert.ok(historicalRef, 'UPDATE_QA_HISTORICAL_REF must pin the isolated pre-Z737 RED build');
  assert.ok(z737FixRef, 'UPDATE_QA_Z737_FIX_REF must identify the receipt-recovery fix');
  const baselineCommit = execFileSync('git', ['rev-parse', `${baselineRef}^{commit}`], { encoding: 'utf8' }).trim();
  const historicalCommit = execFileSync('git', ['rev-parse', `${historicalRef}^{commit}`], { encoding: 'utf8' }).trim();
  const z737FixCommit = execFileSync('git', ['rev-parse', `${z737FixRef}^{commit}`], { encoding: 'utf8' }).trim();
  const z737FixParents = execFileSync('git', ['show', '-s', '--format=%P', z737FixCommit], { encoding: 'utf8' }).trim().split(/\s+/u);
  assert.ok(z737FixParents.includes(historicalCommit),
    'The pinned historical RED commit must be a direct parent of the Z737 receipt-recovery fix');
  execFileSync('git', ['merge-base', '--is-ancestor', historicalCommit, baselineCommit], { stdio: 'ignore' });
  execFileSync('git', ['merge-base', '--is-ancestor', z737FixCommit, baselineCommit], { stdio: 'ignore' });
  assert.notEqual(historicalCommit, baselineCommit, 'The historical RED build must stay separate from current main');
  assert.notEqual(historicalCommit, sha, 'The historical RED build must stay separate from the candidate');
  const baselineRoot = resolve(output, 'pwa-main-worktree');
  try { execFileSync('git', ['worktree', 'remove', '--force', baselineRoot], { stdio: 'ignore' }); } catch { /* no previous worktree */ }
  execFileSync('git', ['worktree', 'add', '--detach', baselineRoot, baselineCommit], { stdio: 'ignore' });
  await mkdir(resolve(baselineRoot, 'scripts/qa/financial-checkout/ecommerce-pos'), { recursive: true });
  for (const filename of ['fixture.jsx', 'inventoryMovementHook.js']) {
    await readFile(resolve(fixtureRoot, filename)).then(contents => writeFile(
      resolve(baselineRoot, 'scripts/qa/financial-checkout/ecommerce-pos', filename), contents));
  }
  await symlink(resolve(root, 'node_modules'), resolve(baselineRoot, 'node_modules'), 'dir');
  const pairOutput = resolve(output, 'pwa-builds');
  const pair = await buildApplicationPair({
    output: pairOutput,
    baselineRoot,
    candidateRoot: root,
    baselineCommit,
    candidateCommit: sha,
    configureBuild: ({ label, root: buildRoot }) => buildOptionsFor(
      buildRoot, resolve(pairOutput, label), true
    )
  });
  const historicalRoot = resolve(output, 'pwa-pre-z737-historical-worktree');
  try { execFileSync('git', ['worktree', 'remove', '--force', historicalRoot], { stdio: 'ignore' }); } catch { /* no previous worktree */ }
  execFileSync('git', ['worktree', 'add', '--detach', historicalRoot, historicalCommit], { stdio: 'ignore' });
  await mkdir(resolve(historicalRoot, 'scripts/qa/financial-checkout/ecommerce-pos'), { recursive: true });
  for (const filename of ['fixture.jsx', 'inventoryMovementHook.js']) {
    await readFile(resolve(fixtureRoot, filename)).then(contents => writeFile(
      resolve(historicalRoot, 'scripts/qa/financial-checkout/ecommerce-pos', filename), contents));
  }
  await symlink(resolve(root, 'node_modules'), resolve(historicalRoot, 'node_modules'), 'dir');
  const historicalOutput = resolve(pairOutput, 'HISTORICAL');
  const priorBuildCommit = process.env.VERCEL_GIT_COMMIT_SHA;
  const priorDirectory = process.cwd();
  let historicalBuildInfo;
  try {
    process.env.VERCEL_GIT_COMMIT_SHA = historicalCommit;
    process.chdir(historicalRoot);
    await build(buildOptionsFor(historicalRoot, historicalOutput, true));
    historicalBuildInfo = JSON.parse(await readFile(resolve(historicalOutput, 'build-info.json'), 'utf8'));
  } finally {
    process.chdir(priorDirectory);
    if (priorBuildCommit === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = priorBuildCommit;
    execFileSync('git', ['worktree', 'remove', '--force', historicalRoot], { stdio: 'ignore' });
  }
  const aInfo = JSON.parse(await readFile(resolve(pair.A.output, 'build-info.json'), 'utf8'));
  const bInfo = JSON.parse(await readFile(resolve(pair.B.output, 'build-info.json'), 'utf8'));
  assert.equal(aInfo.commit, baselineCommit);
  assert.equal(bInfo.commit, sha);
  assert.equal(historicalBuildInfo.commit, historicalCommit);
  buildDirectories = { A: pair.A.output, B: pair.B.output, HISTORICAL: historicalOutput };
  pwaBuildInfo = { A: aInfo, B: bInfo, HISTORICAL: historicalBuildInfo,
    historicalContract: { z737FixCommit, preZ737Commit: historicalCommit, verifiedDirectParent: true } };
  await execFileSync('git', ['worktree', 'remove', '--force', baselineRoot], { stdio: 'ignore' });
} else {
  await build(buildOptionsFor(root, dist, false));
}

const assetsByBuild = {};
for (const [label, directory] of Object.entries(buildDirectories)) {
  assetsByBuild[label] = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => '/' + join(entry.parentPath, entry.name).slice(directory.length + 1));
}
const assets = [...new Set(Object.values(assetsByBuild).flat())];
dist = buildDirectories.A;
const preparationChunkPath = assets.find(asset => /ecommercePosDraftPreparation(?:-[A-Za-z0-9_-]+)?\.js$/u.test(asset)) || null;
if (dynamicChunkFailureOnly) assert.ok(preparationChunkPath,
  'The ecommerce POS preparation module must remain a separate dynamic build chunk');
let preparationChunkFailureRemaining = dynamicChunkFailureOnly ? 1 : 0;
const preparationChunkResponses = [];
const dynamicChunkBrowserLogs = [];
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.ico': 'image/x-icon' };
server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === '/qa-control') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body || '{}');
      if (payload.action === 'armTransportFailure') {
        armedTransportFailure = { name: payload.name, phase: payload.phase };
        return writeJson(response, { armed: true });
      }
      if (payload.action === 'blockFinancialReceipts') {
        receiptBlocked = payload.blocked === true;
        return writeJson(response, { blocked: receiptBlocked });
      }
      if (payload.action === 'contradictFinancialReceipt') {
        receiptContradictory = payload.enabled === true;
        return writeJson(response, { enabled: receiptContradictory });
      }
      if (payload.action === 'deployBuild' && pwaRecovery) {
        if (!['A', 'B', 'HISTORICAL'].includes(payload.build)) return writeJson(response, { error: 'LOY_R3_BUILD_INVALID' }, 400);
        deployedBuild = payload.build;
        return writeJson(response, { deployedBuild });
      }
      if (payload.action === 'armRpcBarrier') {
        if (armedRpcBarrier) return writeJson(response, { error: 'LOY_R3_RPC_BARRIER_ALREADY_ARMED' }, 409);
        let release;
        const released = new Promise((resolveRelease) => { release = resolveRelease; });
        armedRpcBarrier = { name: payload.name, phase: payload.phase || 'before', held: false, call: null, release, released };
        return writeJson(response, { armed: true });
      }
      if (payload.action === 'rpcBarrierState') {
        return writeJson(response, {
          armed: Boolean(armedRpcBarrier),
          name: armedRpcBarrier?.name || null,
          phase: armedRpcBarrier?.phase || null,
          held: armedRpcBarrier?.held === true,
          call: armedRpcBarrier?.call || null
        });
      }
      if (payload.action === 'releaseRpcBarrier') {
        if (!armedRpcBarrier) return writeJson(response, { released: false, reason: 'not_armed' });
        const barrier = armedRpcBarrier;
        armedRpcBarrier = null;
        barrier.release();
        return writeJson(response, { released: true, call: barrier.call });
      }
      if (payload.action === 'calls') return writeJson(response, { calls: rpcCalls });
      return writeJson(response, { error: 'LOY_R3_CONTROL_ACTION_INVALID' }, 400);
    }
    if (request.method === 'POST' && url.pathname === '/qa-rpc') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { name, args = {}, actorKey } = JSON.parse(body || '{}');
      const call = { ...safeRpcCall(name, args), actorKey };
      if (name === 'ecommerce_complete_pos_conversion') {
        call.requestMatches = JSON.parse(psql(['-c', `select jsonb_build_object(
          'claimMatch',o.pos_claim_token=${uuid(args.p_claim_token)},
          'draftMatch',o.pos_draft_id=${sqlQuote(args.p_draft_id)},
          'attemptMatch',o.pos_conversion_attempt_id=${sqlQuote(args.p_attempt_id)},
          'saleMatch',o.pos_conversion_sale_id=${sqlQuote(args.p_sale_id)},
          'keyMatch',o.pos_conversion_key=${sqlQuote(args.p_conversion_key)})::text
          from public.ecommerce_orders o where o.id=${uuid(args.p_order_id)}` ]));
      }
      rpcCalls.push(call);
      if (receiptBlocked && name.startsWith('pos_get_financial_operation_receipt')) {
        call.sqlDispatched = false;
        return writeJson(response, { transportFailure: true, error: { code: 'ECONNRESET', message: 'Failed to fetch' } }, 502);
      }
      if (actorKey !== 'admin:00000000-0000-0000-0000-0000000000aa') {
        return writeJson(response, { error: { code: 'QA_ACTOR_CREDENTIAL_MISMATCH', message: 'Synthetic fixture actor mismatch.' } });
      }
      if (armedTransportFailure?.name === name && armedTransportFailure.phase === 'before') {
        armedTransportFailure = null;
        call.sqlDispatched = false;
        return writeJson(response, { transportFailure: true, error: { code: 'ECONNRESET', message: 'Synthetic pre-dispatch transport loss.' } }, 502);
      }
      if (armedRpcBarrier?.name === name && armedRpcBarrier.phase === 'before') {
        const barrier = armedRpcBarrier;
        call.sqlDispatched = false;
        barrier.held = true;
        barrier.call = call;
        await barrier.released;
      }
      let value;
      try {
        value = psql(['-c', rpcSql(name, args)]);
        if (!value) throw new Error(`QA_RPC_EMPTY_RESULT:${name}`);
        call.sqlDispatched = true;
        call.response = JSON.parse(value);
      } catch (error) {
        const message = String(error?.stderr || error?.message || error);
        const detail = message.match(/DETAIL:\s*(.+)/)?.[1]?.trim() || null;
        const sqlMessage = message.match(/ERROR:\s*(.+)/)?.[1]?.trim() || message;
        call.sqlDispatched = true;
        call.error = { code: error?.code || 'P0001', message: sqlMessage, details: detail };
        return writeJson(response, { data: null, error: call.error });
      }
      if (armedTransportFailure?.name === name && armedTransportFailure.phase === 'after') {
        armedTransportFailure = null;
        call.transportResponseLost = true;
        return writeJson(response, { transportFailure: true, error: { code: 'ECONNRESET', message: 'Failed to fetch' } }, 502);
      }
      if (receiptContradictory && name === 'pos_get_financial_operation_receipt_v2' && call.response?.payload?.result?.sale) {
        call.response.payload.result.sale.id = 'z737-contradictory-sale';
      }
      return writeJson(response, { data: call.response, error: null });
    }
    if (dynamicChunkFailureOnly && url.pathname === preparationChunkPath) {
      if (preparationChunkFailureRemaining > 0) {
        preparationChunkFailureRemaining -= 1;
        preparationChunkResponses.push({ status: 503, injectedFailure: true });
        return response.writeHead(503, { 'cache-control': 'no-store' }).end('Synthetic first-request module download failure.');
      }
      preparationChunkResponses.push({ status: 200, injectedFailure: false });
    }
    const file = assets.includes(url.pathname) ? url.pathname : '/index.html';
    if (!assets.includes(file)) return response.writeHead(404).end();
    const activeDist = pwaRecovery ? buildDirectories[deployedBuild] : dist;
    let contents;
    try { contents = await readFile(join(activeDist, file)); }
    catch (error) {
      const fallbackLabel = deployedBuild === 'A' ? 'B' : deployedBuild === 'B' ? 'A' : null;
      const fallback = fallbackLabel ? buildDirectories[fallbackLabel] : null;
      if (!fallback) throw error;
      contents = await readFile(join(fallback, file));
    }
    response.writeHead(200, { 'content-type': contentTypes[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(contents);
  } catch (error) {
    writeJson(response, { error: { code: error?.code || 'LOY_R3_RPC_BRIDGE_ERROR', message: String(error?.stderr || error?.message || error) } }, 500);
  }
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const origin = `http://127.0.0.1:${server.address().port}`;
const control = async (payload) => {
  const response = await fetch(`${origin}/qa-control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  assert.ok(response.ok);
  return response.json();
};
const waitFor = async (predicate, label, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
  }
  throw new Error(`LOY_R3_BROWSER_TIMEOUT:${label}`);
};
const callsFor = (name) => rpcCalls.filter((call) => call.name === name);
const armCredentialDispatchBarrier = async (probePage, rpcName) => {
  await probePage.evaluate((operation) => {
    const barrier = { rpcName: operation, held: false, used: false, released: false, call: null, release: null };
    globalThis.__loyR4CredentialBarrier = barrier;
    globalThis.__loyR4WaitDuringCredentialResolution = async (name, orderId) => {
      const pending = globalThis.__loyR4CredentialBarrier;
      if (!pending || pending.rpcName !== name || pending.used) return;
      pending.used = true;
      pending.held = true;
      pending.call = { rpcName: name, orderId };
      await new Promise((resolve) => { pending.release = resolve; });
      pending.released = true;
    };
  }, rpcName);
};
const credentialDispatchBarrierState = (probePage) => probePage.evaluate(() => ({
  rpcName: globalThis.__loyR4CredentialBarrier?.rpcName || null,
  held: globalThis.__loyR4CredentialBarrier?.held === true,
  used: globalThis.__loyR4CredentialBarrier?.used === true,
  released: globalThis.__loyR4CredentialBarrier?.released === true,
  call: globalThis.__loyR4CredentialBarrier?.call || null
}));
const releaseCredentialDispatchBarrier = (probePage) => probePage.evaluate(() => {
  const barrier = globalThis.__loyR4CredentialBarrier;
  if (!barrier?.held || typeof barrier.release !== 'function') return false;
  barrier.release();
  barrier.release = null;
  return true;
});
const diagnosticNoPiiOrderIds = new Set();
const rpcEvidenceCall = ({ actorKey: _actorKey, ...call }) => {
  if (!diagnosticNoPiiOrderIds.has(call.orderId)) return call;
  const response = call.response;
  return {
    name: call.name,
    transport: call.transport || 'browser RPC',
    sqlDispatched: call.sqlDispatched ?? null,
    response: response ? {
      success: response.success === true,
      code: response.code || null,
      orderStatus: response.order?.status || null,
      draftStatus: response.order?.posDraft?.status || null,
      reservationStatus: response.order?.stockReservation?.status || null
    } : null,
    errorCode: call.error?.code || null
  };
};
const labAdminAuth = {
  p_license_key: 'lab-license-a',
  p_device_fingerprint: 'lab-device-a',
  p_security_token: 'lab-device-token-a',
  p_staff_session_token: 'lab-admin-session'
};
const callFixtureRpcDirectly = (name, args) => {
  const call = { ...safeRpcCall(name, args), transport: 'PostgreSQL direct public RPC', sqlDispatched: true };
  const response = JSON.parse(psql(['-c', rpcSql(name, args)]));
  call.response = response;
  rpcCalls.push(call);
  return response;
};
const readPreparationEffects = (orderId) => JSON.parse(psql(['-c', `select jsonb_build_object(
  'order',jsonb_build_object(
    'status',o.status,
    'draftStatus',to_jsonb(o)->>'pos_draft_status',
    'conversionStatus',to_jsonb(o)->>'pos_conversion_status',
    'draftId',to_jsonb(o)->>'pos_draft_id',
    'hasClaim',nullif(to_jsonb(o)->>'pos_claim_token','') is not null,
    'generation',to_jsonb(o)->>'pos_financial_review_generation',
    'attemptId',to_jsonb(o)->>'pos_conversion_attempt_id'),
  'reservationRows',(select count(*) from public.ecommerce_order_inventory_reservations r where r.order_id=o.id),
  'reservedReservations',(select count(*) from public.ecommerce_order_inventory_reservations r where r.order_id=o.id and r.status='reserved'),
  'reservationEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events r where r.order_id=o.id),
  'sales',(select count(*) from public.pos_sales s where s.id=${sqlQuote(`ecom-${orderId}`)} or to_jsonb(s)->>'ecommerce_order_id'=${sqlQuote(orderId)}),
  'payments',(select count(*) from public.pos_sale_payments p where p.sale_id in (
    select s.id from public.pos_sales s where s.id=${sqlQuote(`ecom-${orderId}`)} or to_jsonb(s)->>'ecommerce_order_id'=${sqlQuote(orderId)})),
  'income',(select count(*) from public.pos_cash_movements c where c.sale_id in (
    select s.id from public.pos_sales s where s.id=${sqlQuote(`ecom-${orderId}`)} or to_jsonb(s)->>'ecommerce_order_id'=${sqlQuote(orderId)})),
  'discounts',(select coalesce(sum(coalesce(nullif(to_jsonb(s)->>'discount_total','')::numeric,0)),0) from public.pos_sales s
    where s.id=${sqlQuote(`ecom-${orderId}`)} or to_jsonb(s)->>'ecommerce_order_id'=${sqlQuote(orderId)}),
  'inventoryMovements',(select count(*) from public.pos_inventory_movements i where i.sale_id in (
    select s.id from public.pos_sales s where s.id=${sqlQuote(`ecom-${orderId}`)} or to_jsonb(s)->>'ecommerce_order_id'=${sqlQuote(orderId)})),
  'financialOperations',(select count(*) from public.pos_financial_operations f
    where to_jsonb(f)->>'idempotency_key' like ${sqlQuote(`ecommerce:${orderId}:%`)}
      or to_jsonb(f)->'canonical_request' #>> '{sale,id}'=${sqlQuote(`ecom-${orderId}`)}),
  'stock',(select to_jsonb(p)->>'stock' from public.pos_products p where p.id='loy-r3-product-sale'),
  'committedStock',(select to_jsonb(p)->>'committed_stock' from public.pos_products p where p.id='loy-r3-product-sale'))::text
  from public.ecommerce_orders o where o.id=${uuid(orderId)}`]));
const exerciseFreeLocalConfirmationEvidence = (orderId, localReceiptId) => {
  const name = 'ecommerce_confirm_free_local_sale_v1';
  const tenant = '00000000-0000-0000-0000-000000000001';
  const foreignTenant = '00000000-0000-0000-0000-000000000002';
  const admin = '00000000-0000-0000-0000-0000000000aa';
  const otherAdmin = 'ef000000-0000-4000-8000-000000000901';
  const foreignAdmin = 'ef000000-0000-4000-8000-000000000902';
  const otherDevice = 'ef000000-0000-4000-8000-000000000903';
  const foreignDevice = 'ef000000-0000-4000-8000-000000000904';
  const originalDevice = '00000000-0000-0000-0000-00000000000a';
  const fixtureHash = (secret) => `extensions.crypt(${sqlQuote(secret)},extensions.gen_salt('bf'))`;
  const authorized = (auth) => JSON.parse(psql(['-c', `select jsonb_build_object('actor',a->>'actor_key',
    'device',a->>'device_id','license',a->>'license_id')::text
    from private.validate_pos_sync_context(${quoteAuth(auth).join(',')}) a`]));
  const deviceAuth = { ...labAdminAuth, p_device_fingerprint: 'local-other-terminal',
    p_security_token: 'local-other-token', p_staff_session_token: 'local-other-terminal-session' };
  const actorAuth = { ...labAdminAuth, p_staff_session_token: 'local-other-admin-session' };
  const foreignAuth = { p_license_key: 'lab-license-b', p_device_fingerprint: 'local-foreign-terminal',
    p_security_token: 'local-foreign-token', p_staff_session_token: 'local-foreign-session' };
  psql(['-c', `begin;
    update public.licenses set features=(select features from public.licenses where id=${uuid(tenant)})
      where id=${uuid(foreignTenant)};
    insert into public.license_devices(id,license_id,device_fingerprint,security_token,is_active,device_mode,device_role)
      values (${uuid(otherDevice)},${uuid(tenant)},'local-other-terminal','local-other-token',true,'admin_only','admin'),
        (${uuid(foreignDevice)},${uuid(foreignTenant)},'local-foreign-terminal','local-foreign-token',true,'admin_only','admin');
    insert into public.license_admin_users(id,license_id,username,display_name,password_hash,is_owner,is_active)
      values (${uuid(otherAdmin)},${uuid(tenant)},'local-other-admin','Synthetic alternate admin',${fixtureHash('fixture-only')},false,true),
        (${uuid(foreignAdmin)},${uuid(foreignTenant)},'local-foreign-admin','Synthetic foreign admin',${fixtureHash('fixture-only')},true,true);
    insert into public.license_admin_sessions(license_id,admin_user_id,device_id,session_token_hash,expires_at)
      values (${uuid(tenant)},${uuid(admin)},${uuid(otherDevice)},${fixtureHash('local-other-terminal-session')},now()+interval '1 hour'),
        (${uuid(tenant)},${uuid(otherAdmin)},${uuid(originalDevice)},${fixtureHash('local-other-admin-session')},now()+interval '1 hour'),
        (${uuid(foreignTenant)},${uuid(foreignAdmin)},${uuid(foreignDevice)},${fixtureHash('local-foreign-session')},now()+interval '1 hour');
    commit;`]);
  const request = JSON.parse(psql(['-c', `select jsonb_build_object('p_order_id',order_id,
    'p_claim_token',claim_token,'p_draft_id',draft_id,'p_attempt_id',attempt_id,
    'p_sale_id',sale_id,'p_conversion_key',conversion_key)::text
    from private.ecommerce_free_local_confirmations where order_id=${uuid(orderId)}`]));
  const confirm = (auth, alterations) => JSON.parse(psql(['-c', rpcSql(name, {
    ...auth, ...request, p_local_receipt_id: localReceiptId, ...alterations
  })]));
  const verify = (test, auth, alterations) => {
    const response = confirm(auth, alterations);
    assert.equal(response.code, 'ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED', test);
    assert.equal(response.success, false, test);
    assert.equal(psql(['-c', `select status||':'||pos_conversion_status from public.ecommerce_orders
      where id=${uuid(orderId)}`]), 'accepted:reserved');
    return [test, response.code];
  };
  assert.deepEqual(authorized(deviceAuth), { actor: 'admin:' + admin, device: otherDevice, license: tenant });
  assert.deepEqual(authorized(foreignAuth), { actor: 'admin:' + foreignAdmin, device: foreignDevice, license: foreignTenant });
  const rejections = Object.fromEntries([
    verify('otro pedido', labAdminAuth, { p_order_id: orderIdFor('5') }),
    verify('otro intento', labAdminAuth, { p_attempt_id: 'different-attempt' }),
    verify('otro dispositivo', deviceAuth),
    verify('otro negocio', foreignAuth),
    verify('sin asiento', labAdminAuth, { p_local_receipt_id: null }),
    verify('otro claim', labAdminAuth, { p_claim_token: otherDevice })
  ]);
  // Admin authentication requires the active owner. Switch only the owner,
  // keeping the original license, device and reserved order.
  psql(['-c', `begin; update public.license_admin_users set is_owner=false where id=${uuid(admin)};
    update public.license_admin_users set is_owner=true where id=${uuid(otherAdmin)}; commit;`]);
  try {
    assert.deepEqual(authorized(actorAuth), { actor: 'admin:' + otherAdmin, device: originalDevice, license: tenant });
    const [test, code] = verify('otro actor', actorAuth);
    rejections[test] = code;
  } finally {
    psql(['-c', `begin; update public.license_admin_users set is_owner=false where id=${uuid(otherAdmin)};
      update public.license_admin_users set is_owner=true where id=${uuid(admin)}; commit;`]);
  }
  evidence.steps.push({ name: 'Free Local mismatched and missing evidence leave the order reserved',
    status: 'PASS', rejections });
  return () => confirm(labAdminAuth);
};

const exerciseAdministrativeReleaseRace = async () => {
  const call = (name, args) => JSON.parse(psql(['-c', rpcSql(name, args)]));
  const staff = { ...labAdminAuth, p_device_fingerprint: 'lab-device-b',
    p_security_token: 'lab-device-token-b', p_staff_session_token: 'lab-staff-session' };
  psql(['-c', "update public.license_staff_users set permissions=permissions||'{\"ecommerce\":true,\"pos\":true}'::jsonb where id='00000000-0000-0000-0000-0000000000ab'"]);
  psql(['-c', "update public.license_devices set is_active=true, security_token='lab-device-token-b' where id='00000000-0000-0000-0000-00000000000b'"]);
  psql(['-c', "update public.license_staff_sessions set revoked_at=null, expires_at=now()+interval '1 hour' where id='00000000-0000-0000-0000-0000000000c1'"]);
  for (const [suffix, releaseFirst] of [['2', true], ['3', false]]) {
    const orderId = orderIdFor(suffix);
    const draft = 'ecom-' + orderId;
    // These are legacy-assigned Pro drafts, before financial admission.
    psql(['-c', `update public.ecommerce_orders set pos_draft_status='released' where id=${uuid(orderId)}`]);
    assert.equal(call('ecommerce_admin_accept_order', { ...labAdminAuth, p_order_id: orderId }).success, true);
    const claim = call('ecommerce_admin_claim_pos_draft', {
      ...staff, p_order_id: orderId, p_request_key: 'release-race-' + suffix
    });
    assert.equal(claim.success, true, JSON.stringify(claim));
    const token = claim.order.posDraft.claimToken;
    assert.equal(call('ecommerce_admin_confirm_pos_draft', {
      ...staff, p_order_id: orderId, p_claim_token: token, p_draft_id: draft
    }).success, true);
    const release = rpcSql('ecommerce_admin_release_pos_draft', {
      ...labAdminAuth, p_order_id: orderId, p_claim_token: null, p_reason: 'administrative_release_other_device'
    });
    const reserve = rpcSql('ecommerce_begin_pos_conversion', {
      ...staff, p_order_id: orderId, p_claim_token: token, p_draft_id: draft,
      p_attempt_id: 'release-race-' + suffix, p_sale_id: draft, p_conversion_key: 'ecommerce:' + orderId
    });
    const winner = psqlConcurrent(`begin; set local application_name='lanzo_release_winner'; ${releaseFirst ? release : reserve}; select pg_sleep(2); commit;`);
    await waitFor(() => psql(['-c', "select count(*) from pg_stat_activity where application_name='lanzo_release_winner' and wait_event='PgSleep'"]) === '1',
      'winner holds the order row lock');
    const loser = psqlConcurrent(`set application_name='lanzo_release_loser'; ${releaseFirst ? reserve : release}`);
    await waitFor(() => psql(['-c', "select count(*) from pg_stat_activity where application_name='lanzo_release_loser' and wait_event_type='Lock'"]) === '1',
      'independent contender is waiting on the order row');
    const [won, lost] = await Promise.all([winner, loser]);
    assert.equal(won.success, true, JSON.stringify(won));
    assert.equal(lost.success, false, JSON.stringify(lost));
    assert.equal(psql(['-c', `select pos_draft_status||':'||pos_conversion_status from public.ecommerce_orders where id=${uuid(orderId)}`]),
      releaseFirst ? 'released:idle' : 'prepared:reserved');
    if (!releaseFirst) assert.equal(lost.code, 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    else {
      const retake = call('ecommerce_admin_claim_pos_draft', {
        ...labAdminAuth, p_order_id: orderId, p_request_key: 'admin-retakes-' + suffix
      });
      assert.equal(retake.success, true, JSON.stringify(retake));
      assert.notEqual(retake.order.posDraft.claimToken, token);
      assert.equal((await psqlConcurrent(reserve)).success, false);
    }
    assert.equal(psql(['-c', `select count(*) from public.pos_sales where id=${sqlQuote(draft)}`]), '0');
    evidence.steps.push({ name: releaseFirst ? 'Admin release wins the original staff reservation race'
      : 'Staff conversion reservation wins against administrative release', status: 'PASS', rejectedCode: lost.code });
  }
};

const prepareFixtureClaim = (orderId, requestKey) => {
  const accepted = callFixtureRpcDirectly('ecommerce_admin_accept_order', { ...labAdminAuth, p_order_id: orderId });
  assert.equal(accepted.success, true, 'synthetic security order must be accepted by the deployed accept RPC');
  const claim = callFixtureRpcDirectly('ecommerce_admin_claim_pos_draft', {
    ...labAdminAuth, p_order_id: orderId, p_request_key: requestKey
  });
  assert.equal(claim.success, true, 'synthetic security order must be claimed by the deployed claim RPC');
  const claimToken = claim.order?.posDraft?.claimToken;
  assert.ok(claimToken, 'deployed claim RPC must return its owned token to the authorized synthetic actor');
  const draftId = `ecom-${orderId}`;
  const prepared = callFixtureRpcDirectly('ecommerce_admin_confirm_pos_draft', {
    ...labAdminAuth, p_order_id: orderId, p_claim_token: claimToken, p_draft_id: draftId
  });
  assert.equal(prepared.success, true, 'synthetic security order must be prepared by the deployed confirm RPC');
  return { claimToken, draftId };
};
const prepareExpiredHistoricalFixture = (orderId, { keepReservationCapabilityForProtection = false } = {}) => {
  const itemId = 'ef000000-0000-4000-8000-000000000140';
  if (freeLocalCashOnly) {
    // This legacy review was prepared before the tenant moved to Free Local.
    // Give only its synthetic seed the prior reservation capability, expire it
    // through the real lifecycle, then restore the disposable tenant policy.
    psql(['-c', `update public.licenses set features=features||'{"ecommerce_stock_reservation":true}'::jsonb
      where id='00000000-0000-0000-0000-000000000001'`]);
  }
  psql(['-c', `insert into public.ecommerce_orders
    (id,portal_id,license_id,customer_name,customer_phone,subtotal,total)
    values (${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001','LOY R3 historical review','9610000120',10,10);
    insert into public.ecommerce_order_items
      (id,order_id,portal_id,license_id,published_product_id,source_product_id,product_name,unit_price,quantity,line_total)
    values (${uuid(itemId)},${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001','ef000000-0000-4000-8000-000000000111',
      'loy-r3-product-cancel','LOY R3 cancel product',10,1,10);`]);
  const accepted = callFixtureRpcDirectly('ecommerce_admin_accept_order', {
    ...labAdminAuth, p_order_id: orderId
  });
  assert.equal(accepted.success, true, 'synthetic historical review order must be accepted');
  psql(['-c', `update public.ecommerce_orders set pos_draft_status='released'
    where id=${uuid(orderId)} and license_id='00000000-0000-0000-0000-000000000001'
      and status='accepted' and pos_draft_status='none'`]);
  assert.equal(psql(['-c', `select pos_cloud_pristine::text from public.ecommerce_orders where id=${uuid(orderId)}`]), 'false',
    'the legacy claim fixture must be permanently outside fresh Cloud admission');
  const claim = callFixtureRpcDirectly('ecommerce_admin_claim_pos_draft', {
    ...labAdminAuth, p_order_id: orderId, p_request_key: 'loy-r4-expired-historical-claim'
  });
  assert.equal(claim.success, true, 'legacy claim must remain available to this synthetic historical row');
  const claimToken = claim.order?.posDraft?.claimToken;
  assert.ok(claimToken);
  const draftId = `ecom-${orderId}`;
  const prepared = callFixtureRpcDirectly('ecommerce_admin_confirm_pos_draft', {
    ...labAdminAuth, p_order_id: orderId, p_claim_token: claimToken, p_draft_id: draftId
  });
  assert.equal(prepared.success, true, 'historical fixture must be prepared before expiring its claim');
  psql(['-c', `update public.ecommerce_orders set pos_claimed_at=now()-interval '2 minutes',
    pos_claim_expires_at=now()-interval '1 minute',
    fulfillment_hold_expires_at=now()-interval '1 second'
    where id=${uuid(orderId)} and pos_draft_status='prepared'`]);
  psql(['-c', 'select private.ecommerce_expire_abandoned_stock_reservations()']);
  const expiredReservation = JSON.parse(psql(['-c', `select jsonb_build_object(
    'stockReservationStatus',stock_reservation_status,
    'reservationCount',(select count(*) from public.ecommerce_order_inventory_reservations r where r.order_id=o.id),
    'expiredReservationCount',(select count(*) from public.ecommerce_order_inventory_reservations r where r.order_id=o.id and r.status='expired'),
    'reservedReservationCount',(select count(*) from public.ecommerce_order_inventory_reservations r where r.order_id=o.id and r.status='reserved'))::text
    from public.ecommerce_orders o where id=${uuid(orderId)}`]));
  assert.equal(expiredReservation.stockReservationStatus, 'expired',
    'real reservation expiry lifecycle must transition the prepared ecommerce hold');
  assert.ok(expiredReservation.reservationCount > 0);
  assert.equal(expiredReservation.expiredReservationCount, expiredReservation.reservationCount);
  assert.equal(expiredReservation.reservedReservationCount, 0);
  if (freeLocalCashOnly && !keepReservationCapabilityForProtection) {
    psql(['-c', `update public.licenses set features=features||'{"ecommerce_stock_reservation":false}'::jsonb
      where id='00000000-0000-0000-0000-000000000001'`]);
  }
  return {
    orderId,
    draftId,
    restoreFreeLocalFeature: freeLocalCashOnly && keepReservationCapabilityForProtection
      ? () => psql(['-c', `update public.licenses set features=features||'{"ecommerce_stock_reservation":false}'::jsonb
          where id='00000000-0000-0000-0000-000000000001'`])
      : null
  };
};
const orderIdFor = (suffix) => `ef000000-0000-4000-8000-00000000012${suffix}`;
const orderCustomerFor = (suffix) => ({
  '0': 'historical review', '1': 'cancel', '2': 'escape', '3': 'reload', '4': 'sale', '5': 'pending', '6': 'finalize'
})[suffix.slice(-1)];
const clickPrepare = async (page, suffix, { allowProtectedReview = false, collectionStage = null } = {}) => {
  const targetOrderId = orderIdFor(suffix.slice(-1));
  if (new URL(page.url()).pathname !== '/pedidos-online') {
    await page.goto(`${origin}/pedidos-online`);
  }
  await page.getByRole('button', { name: new RegExp(`Abrir .* de LOY R3 ${orderCustomerFor(suffix)}`) }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  const acceptOrder = page.getByRole('button', { name: 'Aceptar pedido' });
  const prepareOrder = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
  const reopenPrepared = page.getByRole('button', { name: 'Abrir en Punto de Venta' });
  const storeActionAvailable = async () =>
    (await acceptOrder.count()) > 0 || (await prepareOrder.count()) > 0 || (await reopenPrepared.count()) > 0;
  await waitFor(storeActionAvailable, `Store action loaded for ${suffix}`);
  if (await acceptOrder.count()) {
    await acceptOrder.click();
    const confirmAcceptance = page.getByRole('button', { name: 'Confirmar aceptación' });
    await confirmAcceptance.waitFor({ state: 'visible' });
    await confirmAcceptance.click();
    await waitFor(storeActionAvailable, `post-acceptance Store action loaded for ${suffix}`);
  }
  if (collectionStage) {
    assert.ok(freeLocalCashOnly, 'Collection stage seeding is limited to the disposable Free Local fixture');
    const { method, stage, action } = collectionStage;
    // Seed the fulfillment precondition, not the payment/confirmation path.
    // The actual POS still has to reserve, charge and convert this order.
    const steps = ['accepted', 'preparing', 'ready', ...(stage === 'out_for_delivery' ? [stage] : [])];
    for (let i = 1; i < steps.length; i += 1) {
      const advanced = psql(['-c', `update public.ecommerce_orders set fulfillment_status=${sqlQuote(steps[i])},
         fulfillment_version=fulfillment_version+1, fulfillment_updated_at=now(), updated_at=now()
         where id=${uuid(targetOrderId)} and status='accepted' and fulfillment_method=${sqlQuote(method)}
           and fulfillment_status=${sqlQuote(steps[i - 1])} and pos_conversion_status='idle' and converted_sale_id is null
         returning fulfillment_status`]);
      assert.equal(advanced, steps[i]);
    }
    await page.reload();
    await page.getByRole('button', { name: new RegExp(`Abrir .* de LOY R3 ${orderCustomerFor(suffix)}`) }).click();
    await page.getByRole('button', { name: action, exact: true }).waitFor();
  }
  if (await prepareOrder.count()) await prepareOrder.click();
  else await reopenPrepared.click();
  await waitFor(() => new URL(page.url()).pathname === '/', 'Store order opened in POS');
  await waitFor(async () => page.evaluate((expectedId) => {
    const active = globalThis.loyR3POS?.getCurrentOrder();
    return active?.ecommerceOrderId === expectedId && active?.ecommerceDraftStatus === 'prepared';
  }, targetOrderId), `prepared active order ${suffix}`);
  await page.getByRole('button', { name: 'Resolver inventario' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Resolver inventario' }).click();
  const checkout = page.getByRole('button', { name: 'Cobrar pedido' });
  if (allowProtectedReview) {
    const pendingReview = page.getByRole('button', { name: 'Dejar pendiente y continuar vendiendo' });
    const checkoutAvailable = async () => await checkout.count() === 1 && await checkout.isEnabled();
    const protectedReviewVisible = async () => await pendingReview.count() === 1;
    await waitFor(async () => await checkoutAvailable() || await protectedReviewVisible(),
      `protected review or checkout state loaded for ${suffix}`);
    if (await protectedReviewVisible()) return null;
  }
  await waitFor(async () => await checkout.isEnabled(), `checkout enabled for ${suffix}`);
  return checkout;
};
const protectExpiredHistoricalReviewFromInbox = async (page, suffix, {
  targetOrderId = orderIdFor(suffix.slice(-1)),
  customerName = `LOY R3 ${orderCustomerFor(suffix)}`
} = {}) => {
  if (new URL(page.url()).pathname !== '/pedidos-online') {
    await page.goto(`${origin}/pedidos-online`);
  }
  await page.getByRole('button', {
    name: new RegExp(`Abrir .* de ${customerName}`)
  }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Proteger revisión y continuar vendiendo' })
    .waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Proteger revisión y continuar vendiendo' }).click();
  await page.getByRole('button', { name: 'Proteger y continuar' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Proteger y continuar' }).click();
  await waitFor(() => new URL(page.url()).pathname === '/', 'historical review protected from the ecommerce inbox');
  await waitFor(async () => page.evaluate((expectedId) => {
    const local = globalThis.loyR3POS.readOrderEvidence(`ecom-${expectedId}`);
    return Promise.resolve(local).then(value => value.active?.ecommerceFinancialReviewState === 'review_protected'
      && value.durable?.ecommerceFinancialReviewState === 'review_protected');
  }, targetOrderId), 'remote-only expired review durably fenced before commercial continuation');
};
const createFreeLocalPreparationProbeOrder = (orderId, customerName, itemId) => {
  diagnosticNoPiiOrderIds.add(orderId);
  psql(['-c', `insert into public.ecommerce_orders
    (id,portal_id,license_id,customer_name,customer_phone,subtotal,total,fulfillment_method)
    values (${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001',${sqlQuote(customerName)},'9610000599',10,10,'delivery');
    insert into public.ecommerce_order_items
      (id,order_id,portal_id,license_id,published_product_id,source_product_id,product_name,unit_price,quantity,line_total)
    values (${uuid(itemId)},${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001','ef000000-0000-4000-8000-000000000114',
      'loy-r3-product-sale',${sqlQuote(customerName)},10,1,10);`]);
  const accepted = callFixtureRpcDirectly('ecommerce_admin_accept_order', {
    ...labAdminAuth, p_order_id: orderId
  });
  assert.equal(accepted.success, true, 'synthetic diagnostic order must start accepted before the real inbox prepare action');
};
const createCloudPreparationProbeOrder = (orderId, customerName, itemId) => {
  diagnosticNoPiiOrderIds.add(orderId);
  psql(['-c', `insert into public.ecommerce_orders
    (id,portal_id,license_id,customer_name,customer_phone,subtotal,total,fulfillment_method)
    values (${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001',${sqlQuote(customerName)},'9610000599',10,10,'delivery');
    insert into public.ecommerce_order_items
      (id,order_id,portal_id,license_id,published_product_id,source_product_id,product_name,unit_price,quantity,line_total)
    values (${uuid(itemId)},${uuid(orderId)},'ef000000-0000-4000-8000-000000000101',
      '00000000-0000-0000-0000-000000000001','ef000000-0000-4000-8000-000000000114',
      'loy-r3-product-sale',${sqlQuote(customerName)},10,1,10);`]);
  const accepted = callFixtureRpcDirectly('ecommerce_admin_accept_order', {
    ...labAdminAuth, p_order_id: orderId
  });
  assert.equal(accepted.success, true, 'synthetic Cloud preparation order must meet the real accepted-order and reservation contract');
};
const waitForFixtureBoot = async (probePage, label) => {
  await waitFor(() => probePage.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)), label);
  assert.equal(await probePage.evaluate(() => globalThis.loyR3POSError), undefined);
};
const openAcceptedDiagnosticOrder = async (probePage, customerName) => {
  if (new URL(probePage.url()).pathname !== '/pedidos-online') {
    const trayLink = probePage.getByRole('link', { name: /Pedidos online/i }).first();
    if (await trayLink.count()) await trayLink.click();
    else await probePage.goto(`${origin}/pedidos-online`);
  }
  await probePage.getByRole('button', { name: new RegExp(`Abrir .* de ${customerName}`) }).click();
  await probePage.getByRole('dialog').waitFor({ state: 'visible' });
  const prepare = probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
  const reopen = probePage.getByRole('button', { name: 'Abrir en Punto de Venta' });
  await waitFor(async () => await prepare.count() > 0 || await reopen.count() > 0,
    `accepted diagnostic order action: ${customerName}`);
};
const runDynamicChunkFailureProbe = async () => {
  assert.equal(dynamicChunkFailureOnly, true);
  const orderId = 'ef000000-0000-4000-8000-000000000190';
  const itemId = 'ef000000-0000-4000-8000-000000000191';
  const customerName = 'LOY R4 dynamic chunk target';
  diagnosticNoPiiOrderIds.add(orderId);
  if (freeLocalCashOnly) createFreeLocalPreparationProbeOrder(orderId, customerName, itemId);
  else createCloudPreparationProbeOrder(orderId, customerName, itemId);
  assert.equal(await page.evaluate(() => globalThis.loyR3POS.openCajaForProbe()), true,
    'the chunk test starts with a valid Caja in the synthetic fixture');

  const offlineContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await offlineContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }));
  await offlineContext.route((url) => url.origin !== origin, (route) => route.abort());
  try {
    const offlinePage = await offlineContext.newPage();
    await offlinePage.goto(`${origin}/pedidos-online`);
    await waitForFixtureBoot(offlinePage, 'offline tray and POS browser boot');
    assert.equal(preparationChunkResponses.length, 0,
      'opening the online order tray must not request the preparation module');
    const offlineCartId = await offlinePage.evaluate(() => globalThis.loyR3POS.seedOfflineExistingCartForProbe());
    await offlinePage.goto(`${origin}/`);
    await waitForFixtureBoot(offlinePage, 'offline POS cart boot');
    const offlineCart = await offlinePage.evaluate(() => globalThis.loyR3POS.getCurrentOrder());
    assert.equal(offlineCart?.id, offlineCartId);
    assert.equal(offlineCart?.items?.[0]?.name, 'LOY R3 sale product');
    assert.match(await offlinePage.locator('body').innerText(), /LOY R3 sale product/,
      'the existing local cart remains viewable in POS while offline');
    assert.equal(preparationChunkResponses.length, 0,
      'opening and consulting a local POS cart offline must not request the preparation module');

    if (cloudAuthorityOnly) {
      const reviewId = 'ef000000-0000-4000-8000-000000000192';
      prepareExpiredHistoricalFixture(reviewId);
      await offlinePage.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
      await protectExpiredHistoricalReviewFromInbox(offlinePage, '0', {
        targetOrderId: reviewId,
        customerName: 'LOY R3 historical review'
      });
      await offlinePage.goto(`${origin}/pedidos-online`);
      await offlinePage.getByRole('button', { name: /Abrir .* de LOY R3 historical review/ }).click();
      const reviewDetail = offlinePage.getByRole('dialog');
      await reviewDetail.waitFor({ state: 'visible' });
      await reviewDetail.getByRole('button', { name: 'Consultar intento local' }).click();
      await waitFor(async () => (await reviewDetail.locator('[role="status"]').count()) > 0,
        'protected financial review consultation completes');
      assert.equal(preparationChunkResponses.length, 0,
        'consulting an existing protected financial review must not request the preparation module');
    }
  } finally {
    await offlineContext.close();
  }

  await page.goto(`${origin}/pedidos-online`);
  await openAcceptedDiagnosticOrder(page, customerName);
  await waitFor(async () => page.evaluate(id => globalThis.loyR3POS.readEvidence()
    .then(state => state.selectedEcommerceOrderId === id), orderId), 'selected target order is bound to the preparation action');
  assert.equal(preparationChunkResponses.length, 0,
    'opening the target order detail must not request the preparation module');
  const prepare = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
  const before = readPreparationEffects(orderId);
  const mutationNames = ['ecommerce_admin_claim_pos_draft', 'ecommerce_admin_confirm_pos_draft',
    'ecommerce_prepare_pos_cloud_authority_v1', 'ecommerce_prepare_pos_cloud_authority_v2'];
  const countMutations = () => mutationNames.reduce((sum, name) => sum
    + callsFor(name).filter(call => call.orderId === orderId && call.transport !== 'PostgreSQL direct public RPC').length, 0);
  const mutationCountBefore = countMutations();
  const chunkResponsesAtStart = preparationChunkResponses.length;
  await installPreparationTrace(page, orderId);
  await page.evaluate(() => {
    globalThis.__loyR4ChunkFailureToastTexts = [];
    globalThis.__loyR4ShownMessages = [];
    const observer = new MutationObserver(() => {
      const text = document.body?.innerText || '';
      if (text.includes('No se pudo cargar la preparación del pedido en Punto de Venta. Recarga la página y vuelve a intentarlo.')) {
        globalThis.__loyR4ChunkFailureToastTexts.push(text.slice(-600));
        observer.disconnect();
      }
    });
    observer.observe(document.documentElement, { childList: true, characterData: true, subtree: true });
  });
  await prepare.click();
  await waitFor(() => preparationChunkResponses.length > chunkResponsesAtStart
    || readPreparationTrace(page).then(trace => trace.events.some(event => event.stage === 'prepare_result')),
  'controlled lazy preparation module request or returned attempt', 7000);
  await waitFor(() => page.evaluate(() => globalThis.__loyR4ShownMessages?.some(item =>
    item.message === 'No se pudo cargar la preparación del pedido en Punto de Venta. Recarga la página y vuelve a intentarlo.')),
  'operator message utility receives a comprehensible preparation error', 6000);
  const failureMessage = await page.evaluate(() => globalThis.__loyR4ShownMessages.at(-1)?.message || null);
  const toastDomText = await page.evaluate(() => Array.from(document.querySelectorAll('[role="status"], [aria-live]'))
    .map(node => node.innerText || node.textContent || '').filter(Boolean).join(' | '));
  assert.match(failureMessage, /No se pudo cargar la preparación del pedido en Punto de Venta/i,
    'the raw chunk error must be replaced with the safe fallback');
  assert.match(toastDomText, /No se pudo cargar la preparación del pedido en Punto de Venta/i,
    'the actual toaster must expose the message in the rendered UI');
  assert.doesNotMatch(failureMessage, /https?:\/\/|ecommercePosDraftPreparation/i,
    'the user-facing message must not expose the chunk URL or module name');
  assert.equal(preparationChunkResponses.length, chunkResponsesAtStart + 1,
    'the first lazy module request must be the one controlled failure');
  assert.equal(preparationChunkResponses.at(-1).status, 503);
  assert.equal(countMutations(), mutationCountBefore,
    'failed chunk delivery must not dispatch claims or Cloud preparation');
  assert.deepEqual(readPreparationEffects(orderId), before,
    'failed chunk delivery must leave the synthetic order, reservation and financial state untouched');
  const buttonAfterFailure = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
  await buttonAfterFailure.waitFor({ state: 'visible' });
  assert.equal(await buttonAfterFailure.isEnabled(), true,
    'the preparation loading state must clear after a failed module download');

  const retryMutationStart = countMutations();
  await page.reload();
  await waitForFixtureBoot(page, 'safe reload after a dynamic module download failure');
  await openAcceptedDiagnosticOrder(page, customerName);
  await waitFor(async () => page.evaluate(id => globalThis.loyR3POS.readEvidence()
    .then(state => state.selectedEcommerceOrderId === id), orderId),
  'same synthetic folio is selected after safe reload');
  await installPreparationTrace(page, orderId);
  await page.evaluate(() => {
    globalThis.__loyR4ShownMessages = [];
    globalThis.__loyR4ChunkFailureToastTexts = [];
  });
  const prepareAfterReload = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
  assert.equal(await prepareAfterReload.isEnabled(), true,
    'the same folio remains actionable after a safe reload');
  await prepareAfterReload.click();
  await waitFor(async () => new URL(page.url()).pathname === '/'
    || (await readPreparationTrace(page)).events.some(event => event.stage === 'prepare_result')
    || await page.evaluate(() => globalThis.__loyR4ShownMessages?.length > 0),
  'same folio retry resolves after the module becomes available');
  assert.equal(new URL(page.url()).pathname, '/',
    `same folio retry should prepare after reload; trace=${JSON.stringify(await readPreparationTrace(page))}; messages=${JSON.stringify(await page.evaluate(() => globalThis.__loyR4ShownMessages))}`);
  assert.deepEqual(preparationChunkResponses.slice(chunkResponsesAtStart).map(item => item.status), [503, 200],
    'the restored dynamic resource must load successfully on retry');
  const afterRetry = readPreparationEffects(orderId);
  assert.equal(afterRetry.order.status, 'accepted');
  assert.equal(afterRetry.order.draftStatus, 'prepared');
  assert.equal(afterRetry.sales, 0);
  assert.equal(afterRetry.payments, 0);
  assert.equal(afterRetry.income, 0);
  assert.equal(afterRetry.discounts, 0);
  assert.equal(afterRetry.inventoryMovements, 0);
  assert.equal(afterRetry.financialOperations, 0);
  if (freeLocalCashOnly) {
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').filter(call => call.orderId === orderId).length, 1);
    assert.equal(callsFor('ecommerce_admin_confirm_pos_draft').filter(call => call.orderId === orderId).length, 1);
  } else {
    assert.equal(callsFor('ecommerce_prepare_pos_cloud_authority_v2').filter(call => call.orderId === orderId).length, 1);
  }
  assert.equal(countMutations(), retryMutationStart + (freeLocalCashOnly ? 2 : 1),
    'one successful retry must create one preparation only');
  evidence.dynamicChunkFailure = {
    status: 'PASS', plan: freeLocalCashOnly ? 'Free Local' : 'Pro Cloud',
    chunkPath: preparationChunkPath, responseStatuses: preparationChunkResponses.slice(chunkResponsesAtStart).map(item => item.status),
    firstFailureMessage: failureMessage, toastDomText, failedAttemptMutations: 0,
    recoveryPath: 'reload then retry the same folio',
    orderUnchangedOnFailure: true, loadingReleased: true,
    safeRetryPreparations: freeLocalCashOnly ? { claims: 1, draftConfirmations: 1 } : { cloudPreparationCalls: 1 },
    payments: 0, income: 0, discounts: 0, inventoryMovements: 0, financialOperations: 0,
    offlineCartAvailable: true,
    protectedReviewConsultationDidNotFetchChunk: cloudAuthorityOnly
  };
  evidence.steps.push({ name: 'first preparation chunk failure is clear, has zero writes, and retries once', status: 'PASS' });
};
const installPreparationTrace = async (probePage, targetOrderId, historicalOrderId = null) => {
  await probePage.evaluate(({ id, historicalId }) => {
    const current = globalThis.__loyR4PreparationTrace;
    if (current?.targetOrderId !== id || current?.historicalOrderId !== historicalId) {
      globalThis.__loyR4PreparationTrace = { targetOrderId: id, historicalOrderId: historicalId, events: [], exceptions: [] };
    }
    window.addEventListener('unhandledrejection', (event) => {
      globalThis.__loyR4PreparationTrace?.exceptions.push({
        kind: 'unhandledrejection', name: event.reason?.name || 'Error', code: event.reason?.code || null
      });
      event.preventDefault();
    });
  }, { id: targetOrderId, historicalId: historicalOrderId });
};
const readPreparationTrace = (probePage) => probePage.evaluate(() => ({
  events: globalThis.__loyR4PreparationTrace?.events || [],
  exceptions: globalThis.__loyR4PreparationTrace?.exceptions || []
}));
const summaryRpcResult = (call) => call ? {
  requested: true,
  success: call.response?.success === true,
  code: call.response?.code || call.error?.code || null
} : { requested: false, success: null, code: null };
const runFreeLocalPreparationCase = async ({ probePage, targetOrderId, historicalOrderId = null, label,
  requireEmptyCart = true, expectedFirstStop = null }) => {
  await openAcceptedDiagnosticOrder(probePage, label);
  await installPreparationTrace(probePage, targetOrderId, historicalOrderId);
  const before = await probePage.evaluate(([target, historical]) =>
    globalThis.loyR3POS.readPrepareProbeState(target, historical), [targetOrderId, historicalOrderId]);
  if (historicalOrderId) {
    const trace = await readPreparationTrace(probePage);
    process.stdout.write(`FREE_LOCAL_REHYDRATION_TRACE:${JSON.stringify({
      historicalStorage: before.historicalStorage, events: trace.events, exceptions: trace.exceptions
    })}\n`);
  }
  assert.equal(before.cashClosed, true, `${label}: Free Local cash must be closed for the preparation probe`);
  assert.equal(before.enableMultipleOrders, false, `${label}: Free Local must keep multiple orders disabled`);
  if (requireEmptyCart) {
    assert.equal(before.selectedOrder?.isEmptyPlaceholder, true,
      `${label}: the actual POS empty cart must be selected before opening the ecommerce order`);
  } else {
    assert.ok(before.selectedOrder && before.selectedOrder.isEmptyPlaceholder === false
      && before.selectedOrder.isParked === false && before.selectedOrder.itemCount > 0,
    `${label}: an ordinary commercial order with items must occupy the active slot`);
  }
  if (historicalOrderId) {
    assert.equal(before.historicalStorage?.activePresent, true,
      `${label}: historical draft must be present in the rehydrated active state`);
    assert.equal(before.historicalStorage?.activeReviewProtected, true,
      `${label}: refresh must retain the active historical review protection`);
    assert.equal(before.historicalStorage?.durablePresent, true,
      `${label}: historical draft must remain in IndexedDB`);
    assert.equal(before.historicalStorage?.durableReviewProtected, true,
      `${label}: IndexedDB must retain the durable historical protection`);
  } else {
    assert.equal(before.classification.some(entry => entry.slot === 'historical_review'), false);
  }
  const readStart = callsFor('ecommerce_admin_get_order').length;
  const claimStart = callsFor('ecommerce_admin_claim_pos_draft').length;
  const pageExceptions = [];
  probePage.on('pageerror', (error) => {
    pageExceptions.push({ kind: 'pageerror', name: error?.name || 'Error', code: error?.code || null });
  });
  await probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ }).click();
  try {
    await waitFor(async () => (new URL(probePage.url()).pathname === '/' && await probePage.evaluate((id) => {
      const active = globalThis.loyR3POS?.getCurrentOrder();
      return active?.ecommerceOrderId === id && active?.ecommerceDraftStatus === 'prepared';
    }, targetOrderId))
      || (await readPreparationTrace(probePage)).events.some(event => event.stage === 'prepare_result' && event.success === false)
      || await probePage.locator('#message-modal').isVisible().catch(() => false)
      || pageExceptions.length > 0 || (await readPreparationTrace(probePage)).exceptions.length > 0
      || await probePage.evaluate((id) => globalThis.loyR3POS
        .readPrepareProbeState(id).then(state => state.selectedEcommerceOrderMatchesTarget === false), targetOrderId),
    `${label}: prepare result`, 20000);
  } catch (error) {
    const afterTimeout = await probePage.evaluate(([target, historical]) =>
      globalThis.loyR3POS.readPrepareProbeState(target, historical), [targetOrderId, historicalOrderId]);
    const traceAtTimeout = await readPreparationTrace(probePage);
    traceAtTimeout.exceptions.push(...pageExceptions);
    const targetReadAtTimeout = callsFor('ecommerce_admin_get_order').slice(readStart)
      .find(call => call.orderId === targetOrderId);
    const targetClaimAtTimeout = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
      .find(call => call.orderId === targetOrderId);
    const targetReadCount = callsFor('ecommerce_admin_get_order').slice(readStart)
      .filter(call => call.orderId === targetOrderId).length;
    const targetClaimCount = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
      .filter(call => call.orderId === targetOrderId).length;
    const modalVisibleAtTimeout = await probePage.locator('#message-modal').isVisible().catch(() => false);
    const timeoutEvidence = {
      label: historicalOrderId ? 'historical_rehydrated' : 'control_no_history',
      route: new URL(probePage.url()).pathname,
      cashClosed: before.cashClosed,
      enableMultipleOrders: before.enableMultipleOrders,
      selectedEmptyCartBeforeClick: before.selectedOrder?.isEmptyPlaceholder === true,
      rehydratedHistoricalReview: before.historicalStorage,
      read: traceAtTimeout.events.find(event => event.stage === 'read') || summaryRpcResult(targetReadAtTimeout),
      readCount: targetReadCount,
      count: traceAtTimeout.events.find(event => event.stage === 'count') || {
        commercialCount: before.commercialOrderCount,
        limit: before.enableMultipleOrders ? 10 : 1,
        enableMultipleOrders: before.enableMultipleOrders,
        classification: before.classification
      },
      claim: traceAtTimeout.events.find(event => event.stage === 'claim') || summaryRpcResult(targetClaimAtTimeout),
      claimCount: targetClaimCount,
      prepareResult: traceAtTimeout.events.find(event => event.stage === 'prepare_result') || null,
      selectedEcommerceOrderMatchesTargetBefore: before.selectedEcommerceOrderMatchesTarget,
      selectedEcommerceOrderMatchesTargetAfter: afterTimeout.selectedEcommerceOrderMatchesTarget,
      selectionChangedBeforeNavigation: before.selectedEcommerceOrderMatchesTarget
        !== afterTimeout.selectedEcommerceOrderMatchesTarget,
      exception: traceAtTimeout.exceptions[0] || null,
      warningVisible: modalVisibleAtTimeout,
      targetLoadedInPos: new URL(probePage.url()).pathname === '/' && await probePage.evaluate((id) => {
        const active = globalThis.loyR3POS?.getCurrentOrder();
        return active?.ecommerceOrderId === id && active?.ecommerceDraftStatus === 'prepared';
      }, targetOrderId),
      harnessWaitTimedOut: true
    };
    const countGate = timeoutEvidence.count?.commercialCount >= timeoutEvidence.count?.limit;
    timeoutEvidence.firstStop = !timeoutEvidence.read?.success ? 'ecommerce_admin_get_order read failed'
      : countGate && timeoutEvidence.claim?.requested !== true ? 'commercial-order limit rejected before claim'
        : timeoutEvidence.claim?.requested && timeoutEvidence.claim?.success !== true ? 'claim RPC rejected the preparation'
          : timeoutEvidence.exception ? 'unexpected exception during preparation'
            : timeoutEvidence.selectionChangedBeforeNavigation ? 'selected ecommerce order changed before navigation'
              : 'prepare returned without loading the new draft in POS';
    evidence.freeLocalPreparationDiagnostic ||= {};
    evidence.freeLocalPreparationDiagnostic[label] = timeoutEvidence;
    evidence.steps.push({ name: `Free Local prepare from inbox (${timeoutEvidence.label})`, status: 'FAIL', result: timeoutEvidence });
    process.stdout.write(`FREE_LOCAL_PREPARATION_TRACE:${JSON.stringify(timeoutEvidence)}\n`);
    return timeoutEvidence;
  }
  const after = await probePage.evaluate(([target, historical]) =>
    globalThis.loyR3POS.readPrepareProbeState(target, historical), [targetOrderId, historicalOrderId]);
  const trace = await readPreparationTrace(probePage);
  trace.exceptions.push(...pageExceptions);
  const targetRead = callsFor('ecommerce_admin_get_order').slice(readStart)
    .find(call => call.orderId === targetOrderId);
  const targetClaim = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
    .find(call => call.orderId === targetOrderId);
  const targetReadCount = callsFor('ecommerce_admin_get_order').slice(readStart)
    .filter(call => call.orderId === targetOrderId).length;
  const targetClaimCount = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
    .filter(call => call.orderId === targetOrderId).length;
  const posLoaded = new URL(probePage.url()).pathname === '/' && await probePage.evaluate((id) => {
    const active = globalThis.loyR3POS?.getCurrentOrder();
    return active?.ecommerceOrderId === id && active?.ecommerceDraftStatus === 'prepared';
  }, targetOrderId);
  const warningVisible = await probePage.locator('#message-modal').isVisible().catch(() => false);
  const noticeClass = await probePage.locator('#message-modal-title').getAttribute('class').catch(() => null);
  const result = {
    label: historicalOrderId ? 'historical_rehydrated' : 'control_no_history',
    cash: { closed: before.cashClosed, openSessions: before.openCashSessions },
    multipleOrdersEnabled: before.enableMultipleOrders,
    selectedEmptyCartBeforeClick: before.selectedOrder?.isEmptyPlaceholder === true,
    historicalSetup: historicalOrderId ? 'protected_in_other_tab_then_rehydrated_after_reload' : null,
    rehydratedHistoricalReview: before.historicalStorage,
    selectedCommercialCart: before.selectedOrder,
    read: trace.events.find(event => event.stage === 'read') || summaryRpcResult(targetRead),
    readCount: targetReadCount,
    count: trace.events.find(event => event.stage === 'count') || {
      commercialCount: before.commercialOrderCount,
      limit: before.enableMultipleOrders ? 10 : 1,
      enableMultipleOrders: before.enableMultipleOrders,
      classification: before.classification
    },
    claim: trace.events.find(event => event.stage === 'claim') || summaryRpcResult(targetClaim),
    claimCount: targetClaimCount,
    prepareResult: trace.events.find(event => event.stage === 'prepare_result') || null,
    selectionChangedBeforeNavigation: before.selectedEcommerceOrderMatchesTarget !== after.selectedEcommerceOrderMatchesTarget,
    exception: trace.exceptions[0] || null,
    warningVisible: warningVisible && /\bwarning\b/.test(noticeClass || ''),
    noticeType: /\bwarning\b/.test(noticeClass || '') ? 'warning'
      : /\bsuccess\b/.test(noticeClass || '') ? 'success'
        : /\berror\b/.test(noticeClass || '') ? 'error' : null,
    posLoaded
  };
  if (!posLoaded) {
    const countGate = result.count?.commercialCount >= result.count?.limit;
    result.firstStop = !result.read?.success ? 'ecommerce_admin_get_order read failed'
      : countGate && result.claim?.requested !== true ? 'commercial-order limit rejected before claim'
        : result.claim?.requested && result.claim?.success !== true ? 'claim RPC rejected the preparation'
          : result.exception ? 'unexpected exception during preparation'
            : result.selectionChangedBeforeNavigation ? 'selected ecommerce order changed before navigation'
              : 'prepare returned without loading the new draft in POS';
  }
  const passed = expectedFirstStop ? result.firstStop === expectedFirstStop : posLoaded;
  evidence.freeLocalPreparationDiagnostic ||= {};
  evidence.freeLocalPreparationDiagnostic[label] = result;
  evidence.steps.push({ name: `Free Local prepare from inbox (${result.label})`, status: passed ? 'PASS' : 'FAIL', result });
  return result;
};
const runFreeLocalSelectionChangeProbe = async (probePage, targetOrderId, alternateCustomerName) => {
  await openAcceptedDiagnosticOrder(probePage, 'LOY R4 diagnostic selection target');
  const initialState = await probePage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), targetOrderId);
  assert.equal(initialState.cashClosed, true);
  assert.equal(initialState.enableMultipleOrders, false);
  assert.equal(initialState.selectedOrder?.isEmptyPlaceholder, true);
  await installPreparationTrace(probePage, targetOrderId);
  const readStart = callsFor('ecommerce_admin_get_order').length;
  const claimStart = callsFor('ecommerce_admin_claim_pos_draft').length;
  const pageExceptions = [];
  probePage.on('pageerror', (error) => {
    pageExceptions.push({ kind: 'pageerror', name: error?.name || 'Error', code: error?.code || null });
  });
  await control({ action: 'armRpcBarrier', name: 'ecommerce_admin_get_order', phase: 'before' });
  await probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ }).click();
  await waitFor(async () => (await control({ action: 'rpcBarrierState' })).held,
    'diagnostic order read is held before PostgreSQL');
  const selectedBefore = await probePage.evaluate((id) =>
    globalThis.loyR3POS.readPrepareProbeState(id).then(state => state.selectedEcommerceOrderMatchesTarget), targetOrderId);
  const detail = probePage.getByRole('dialog');
  await detail.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' }).click();
  await probePage.getByRole('button', { name: new RegExp(`Abrir .* de ${alternateCustomerName}`) }).click();
  await probePage.getByRole('dialog').waitFor({ state: 'visible' });
  const selectedAfter = await probePage.evaluate((id) =>
    globalThis.loyR3POS.readPrepareProbeState(id).then(state => state.selectedEcommerceOrderMatchesTarget), targetOrderId);
  await control({ action: 'releaseRpcBarrier' });
  await waitFor(async () => {
    const active = await probePage.evaluate(() => globalThis.loyR3POS?.getCurrentOrder());
    return (active?.ecommerceOrderId === targetOrderId && active?.ecommerceDraftStatus === 'prepared')
      || (await readPreparationTrace(probePage)).events.some(event => event.stage === 'prepare_result')
      || pageExceptions.length > 0
      || (await readPreparationTrace(probePage)).exceptions.length > 0
      || await probePage.locator('#message-modal').isVisible().catch(() => false);
  }, 'selection change probe resolves or reports an error', 20000);
  const trace = await readPreparationTrace(probePage);
  trace.exceptions.push(...pageExceptions);
  const targetRead = callsFor('ecommerce_admin_get_order').slice(readStart)
    .find(call => call.orderId === targetOrderId);
  const targetClaim = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
    .find(call => call.orderId === targetOrderId);
  const targetReadCount = callsFor('ecommerce_admin_get_order').slice(readStart)
    .filter(call => call.orderId === targetOrderId).length;
  const targetClaimCount = callsFor('ecommerce_admin_claim_pos_draft').slice(claimStart)
    .filter(call => call.orderId === targetOrderId).length;
  const route = new URL(probePage.url()).pathname;
  const modalVisible = await probePage.locator('#message-modal').isVisible().catch(() => false);
  const noticeClass = await probePage.locator('#message-modal-title').getAttribute('class').catch(() => null);
  const active = await probePage.evaluate(() => globalThis.loyR3POS?.getCurrentOrder());
  const result = {
    cash: { closed: initialState.cashClosed, openSessions: initialState.openCashSessions },
    read: trace.events.find(event => event.stage === 'read') || summaryRpcResult(targetRead),
    readCount: targetReadCount,
    count: trace.events.find(event => event.stage === 'count') || null,
    claim: trace.events.find(event => event.stage === 'claim') || summaryRpcResult(targetClaim),
    claimCount: targetClaimCount,
    prepareResult: trace.events.find(event => event.stage === 'prepare_result') || null,
    selectedOrderChangedDuringRead: selectedBefore === true && selectedAfter === false,
    returnedToInboxWithoutNotice: route === '/pedidos-online' && !modalVisible,
    exception: trace.exceptions[0] || null,
    noticeType: /\bwarning\b/.test(noticeClass || '') ? 'warning'
      : /\bsuccess\b/.test(noticeClass || '') ? 'success'
        : /\berror\b/.test(noticeClass || '') ? 'error' : null,
    posDraftPreparedInState: active?.ecommerceOrderId === targetOrderId
      && active?.ecommerceDraftStatus === 'prepared'
  };
  evidence.freeLocalPreparationDiagnostic.selection_change_control = result;
  evidence.steps.push({ name: 'Selection change returns silently without being an exception',
    status: result.selectedOrderChangedDuringRead && result.returnedToInboxWithoutNotice && !result.exception ? 'PASS' : 'FAIL', result });
  return result;
};
const runFreeLocalCashBeforeCapacityProbe = async () => {
  assert.ok(freeLocalCashOnly, 'The closed-Caja capacity probe belongs to the Free Local disposable workflow');
  const orderId = 'ef000000-0000-4000-8000-000000000156';
  const itemId = 'ef000000-0000-4000-8000-000000000166';
  const customerName = 'LOY R4 Caja cupo';
  createFreeLocalPreparationProbeOrder(orderId, customerName, itemId);
  const probeContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await probeContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
  await probeContext.route((url) => url.origin !== origin, (route) => route.abort());
  try {
    const probePage = await probeContext.newPage();
    await probePage.goto(`${origin}/`);
    await waitForFixtureBoot(probePage, 'Free Local closed-Caja capacity probe boot');
    await waitFor(async () => probePage.evaluate((id) => globalThis.loyR3POS
      .readPrepareProbeState(id).then(state => state.selectedOrder?.isEmptyPlaceholder === true), orderId),
    'Free Local probe starts with an empty POS cart');
    await probePage.locator('#pos-product-search').fill('LOY R3 sale product');
    const product = probePage.getByRole('button', { name: /LOY R3 sale product precio 10/i });
    await waitFor(async () => await product.count() === 1, 'Free Local POS product is available');
    await product.click();
    await waitFor(async () => probePage.evaluate(() => {
      const active = globalThis.loyR3POS.getCurrentOrder();
      return active?.origin !== 'ecommerce' && active?.items?.length === 1;
    }), 'Free Local active cart occupies the one-order limit');
    await probePage.goto(`${origin}/pedidos-online`);
    await openAcceptedDiagnosticOrder(probePage, customerName);
    await installPreparationTrace(probePage, orderId);
    const prepare = probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
    const claimStart = callsFor('ecommerce_admin_claim_pos_draft').length;
    const readServer = () => JSON.parse(psql(['-c', `select jsonb_build_object(
      'draftStatus',pos_draft_status,'conversionStatus',pos_conversion_status,
      'claimToken',pos_claim_token,'attemptId',pos_conversion_attempt_id,
      'draftId',pos_draft_id,'saleId',pos_conversion_sale_id,'conversionKey',pos_conversion_key,
      'reservationStatus',stock_reservation_status,
      'reservationRows',(select count(*) from public.ecommerce_order_inventory_reservations where order_id=${uuid(orderId)}),
      'reservationEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id=${uuid(orderId)}),
      'sales',(select count(*) from public.pos_sales where id=${sqlQuote(`ecom-${orderId}`)}),
      'payments',(select count(*) from public.pos_sale_payments where sale_id=${sqlQuote(`ecom-${orderId}`)}),
      'cash',(select count(*) from public.pos_cash_movements where sale_id=${sqlQuote(`ecom-${orderId}`)}),
      'inventory',(select count(*) from public.pos_inventory_movements where sale_id=${sqlQuote(`ecom-${orderId}`)})
    )::text from public.ecommerce_orders where id=${uuid(orderId)}`]));
    const before = readServer();
    const beforePreparationState = await probePage.evaluate(id => globalThis.loyR3POS.readPrepareProbeState(id), orderId);
    evidence.freeLocalCapacityPreflight = beforePreparationState;
    await prepare.click();
    const prompt = probePage.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await prompt.waitFor({ state: 'visible' });
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimStart);
    assert.deepEqual(readServer(), before, 'Free Local closed-Caja prompt must make zero order, reservation or financial writes');
    await prompt.getByRole('button', { name: 'Ahora no' }).click();
    await prompt.waitFor({ state: 'detached' });
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimStart);
    assert.deepEqual(readServer(), before, 'Free Local cancellation must leave the accepted order untouched');

    await prepare.click();
    const reopenPrompt = probePage.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await reopenPrompt.waitFor({ state: 'visible' });
    await reopenPrompt.getByRole('button', { name: 'Abrir Caja' }).click();
    const opening = probePage.getByRole('dialog', { name: 'Apertura de Caja' });
    await opening.waitFor({ state: 'visible' });
    const responsible = opening.getByLabel('Empleado responsable');
    if (!(await responsible.inputValue())) await responsible.fill('QA Free Local');
    const amounts = await opening.getByRole('spinbutton').all();
    assert.equal(amounts.length, 2);
    await amounts[0].fill('0');
    await amounts[1].fill('0');
    await opening.getByRole('button', { name: 'Abrir Caja y continuar' }).click();
    const limitMessage = probePage.getByText('Termina la orden activa antes de preparar un pedido ecommerce.', { exact: true });
    const limitVisible = await limitMessage.waitFor({ state: 'visible', timeout: 5000 })
      .then(() => true, () => false);
    if (!limitVisible) {
      evidence.freeLocalCapacityDiagnostic = {
        beforePreparationState,
        state: await probePage.evaluate(id => globalThis.loyR3POS.readPrepareProbeState(id), orderId),
        trace: await readPreparationTrace(probePage),
        bodyText: (await probePage.locator('body').innerText()).slice(0, 6000),
        recentRpcCalls: rpcCalls.slice(-15).map(call => ({
          name: call.name, success: call.response?.success === true,
          code: call.response?.code || call.error?.code || null
        }))
      };
    }
    assert.equal(limitVisible, true, 'After Caja opens, the occupied Free Local cupo message must be visible');
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimStart,
      'Free Local limit must be checked before a claim after Caja opens');
    assert.deepEqual(readServer(), before, 'Free Local cupo rejection must create no draft, reservation or financial effect');
    const cashState = await probePage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), orderId);
    evidence.freeLocalCapacityAfterOpen = cashState;
    assert.equal(cashState.cashClosed, false, 'the operator-opened Caja stays open after the capacity rejection');
    assert.ok(cashState.classification.some((row) => row.id === beforePreparationState.selectedOrder?.id
      && row.itemCount === 1 && row.includedInCommercialCount),
    'the original commercial cart remains available after the cupo message');
    assert.equal(await probePage.evaluate(id => globalThis.loyR3POS.getOrder(`ecom-${id}`), orderId), null);
    evidence.steps.push({ name: 'Free Local: closed Caja prompt and cancel precede occupied-cupo rejection', status: 'PASS',
      cancelledWithoutWrites: true, openedCajaRemainsOpen: true, claims: 0, drafts: 0, reservationsCreated: 0,
      sales: 0, payments: 0, income: 0, discounts: 0, inventoryMovements: 0 });
  } finally {
    await probeContext.close();
  }
};
const runFreeLocalCredentialDispatchRaceProbe = async () => {
  assert.ok(freeLocalCashOnly, 'The Local credential dispatch probe belongs to the disposable Free Local workflow');
  const targetOrderId = 'ef000000-0000-4000-8000-000000000157';
  const alternateOrderId = 'ef000000-0000-4000-8000-000000000158';
  createFreeLocalPreparationProbeOrder(targetOrderId, 'LOY R4 credencial objetivo', 'ef000000-0000-4000-8000-000000000167');
  createFreeLocalPreparationProbeOrder(alternateOrderId, 'LOY R4 credencial alterno', 'ef000000-0000-4000-8000-000000000168');
  const probeContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await probeContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
  await probeContext.route((url) => url.origin !== origin, (route) => route.abort());
  try {
    const probePage = await probeContext.newPage();
    await probePage.goto(`${origin}/pedidos-online`);
    await waitForFixtureBoot(probePage, 'Free Local credential dispatch browser boot');
    assert.equal(await probePage.evaluate(() => globalThis.loyR3POS.openCajaForProbe()), true,
      'Free Local race starts with Caja opened through the existing cash repository');
    await openAcceptedDiagnosticOrder(probePage, 'LOY R4 credencial objetivo');
    assert.equal((await probePage.evaluate(id => globalThis.loyR3POS.readPrepareProbeState(id), targetOrderId)).cashClosed, false);
    await installPreparationTrace(probePage, targetOrderId);
    const targetPrepare = probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
    const before = readPreparationEffects(targetOrderId);
    const claimStart = callsFor('ecommerce_admin_claim_pos_draft').length;
    const confirmStart = callsFor('ecommerce_admin_confirm_pos_draft').length;
    const prepareStart = rpcCalls.length;
    await armCredentialDispatchBarrier(probePage, 'ecommerce_admin_claim_pos_draft');
    await targetPrepare.click();
    await waitFor(async () => (await credentialDispatchBarrierState(probePage)).held,
      'Free Local credentials resolved and held before the claim dispatch');
    const held = await credentialDispatchBarrierState(probePage);
    assert.deepEqual(held.call, { rpcName: 'ecommerce_admin_claim_pos_draft', orderId: targetOrderId });
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimStart,
      'the claim has not entered the network while the credential continuation is held');

    const closeTarget = probePage.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' });
    if (await closeTarget.count()) await closeTarget.click();
    await openAcceptedDiagnosticOrder(probePage, 'LOY R4 credencial alterno');
    const alternateSelected = await probePage.evaluate((id) =>
      globalThis.loyR3POS.readPrepareProbeState(id).then(state => state.selectedEcommerceOrderMatchesTarget), alternateOrderId);
    assert.equal(alternateSelected, true, 'the tray selection must be the alternate synthetic folio before releasing credentials');
    const cajaAfterOpen = await probePage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), targetOrderId);
    assert.equal(cajaAfterOpen.cashClosed, false, 'the Local Caja remains open while the dispatch waits');
    assert.equal(await releaseCredentialDispatchBarrier(probePage), true);
    await waitFor(async () => (await readPreparationTrace(probePage)).events.some(event => event.stage === 'prepare_result'),
      'stale Free Local prepare continuation resolves after selection change');
    const afterStale = readPreparationEffects(targetOrderId);
    assert.deepEqual(afterStale, before, 'stale Local continuation must leave the original order and effects untouched');
    assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimStart);
    assert.equal(callsFor('ecommerce_admin_confirm_pos_draft').length, confirmStart);
    assert.equal(rpcCalls.slice(prepareStart).filter(call => ['ecommerce_admin_claim_pos_draft',
      'ecommerce_admin_confirm_pos_draft'].includes(call.name)
      && [targetOrderId, alternateOrderId].includes(call.orderId)).length, 0,
    'the network must receive no Local preparation mutation for either folio');

    const closeAlternate = probePage.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' });
    if (await closeAlternate.count()) await closeAlternate.click();
    await openAcceptedDiagnosticOrder(probePage, 'LOY R4 credencial objetivo');
    const controlPrepare = probePage.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
    const controlStart = rpcCalls.length;
    await controlPrepare.click();
    await waitFor(() => callsFor('ecommerce_admin_claim_pos_draft').filter(call => call.orderId === targetOrderId).length === claimStart + 1,
      'same-folio Free Local control claim', 20000);
    await waitFor(() => callsFor('ecommerce_admin_confirm_pos_draft').filter(call => call.orderId === targetOrderId).length === confirmStart + 1,
      'same-folio Free Local control confirmation', 20000);
    await waitFor(() => new URL(probePage.url()).pathname === '/', 'same-folio Local draft appears in POS');
    await waitFor(async () => probePage.evaluate((id) => {
      const active = globalThis.loyR3POS.getCurrentOrder();
      return active?.ecommerceOrderId === id && active?.ecommerceDraftStatus === 'prepared';
    }, targetOrderId), 'the current Local folio is prepared once');
    const controlCalls = rpcCalls.slice(controlStart).filter(call => call.orderId === targetOrderId
      && ['ecommerce_admin_claim_pos_draft', 'ecommerce_admin_confirm_pos_draft'].includes(call.name));
    assert.equal(controlCalls.length, 2);
    assert.ok(controlCalls.every(call => call.sqlDispatched === true && call.response?.success === true));
    const afterControl = readPreparationEffects(targetOrderId);
    assert.equal(afterControl.order.draftStatus, 'prepared');
    assert.equal(afterControl.reservationRows, before.reservationRows);
    for (const field of ['sales', 'payments', 'income', 'discounts', 'inventoryMovements', 'financialOperations']) {
      assert.equal(Number(afterControl[field]), Number(before[field]), `Local preparation must not create ${field}`);
    }
    assert.equal(afterControl.stock, before.stock);
    assert.equal(afterControl.committedStock, before.committedStock);
    evidence.steps.push({
      name: 'Free Local real Chromium credential delay blocks both stale folios before network dispatch',
      status: 'PASS',
      credentialBarrier: held,
      alternateSelectedBeforeRelease: alternateSelected,
      staleMutationRpcCount: 0,
      staleOrderStateUnchanged: true,
      sameFolioControl: { claimRpcCount: 1, confirmRpcCount: 1, draftPrepared: true },
      financialEffects: { sales: afterControl.sales, payments: afterControl.payments, income: afterControl.income,
        discounts: afterControl.discounts, inventoryMovements: afterControl.inventoryMovements,
        financialOperations: afterControl.financialOperations, stockUnchanged: true,
        reservationRowsUnchanged: true }
    });
  } finally {
    await probeContext.close();
  }
};
const runFreeLocalPreparationDiagnostic = async () => {
  assert.ok(freeLocalCashOnly, 'The inbox-to-POS probe belongs to the Free Local disposable workflow');
  const historicalOrderId = 'ef000000-0000-4000-8000-000000000150';
  const controlOrderId = 'ef000000-0000-4000-8000-000000000151';
  const historicalTargetId = 'ef000000-0000-4000-8000-000000000152';
  const selectionTargetId = 'ef000000-0000-4000-8000-000000000153';
  const selectionAlternateId = 'ef000000-0000-4000-8000-000000000154';
  const ordinaryCartTargetId = 'ef000000-0000-4000-8000-000000000155';
  createFreeLocalPreparationProbeOrder(controlOrderId, 'LOY R4 diagnostic control', 'ef000000-0000-4000-8000-000000000161');
  diagnosticNoPiiOrderIds.add(historicalOrderId);
  createFreeLocalPreparationProbeOrder(historicalTargetId, 'LOY R4 diagnostic historical target', 'ef000000-0000-4000-8000-000000000162');
  createFreeLocalPreparationProbeOrder(selectionTargetId, 'LOY R4 diagnostic selection target', 'ef000000-0000-4000-8000-000000000163');
  createFreeLocalPreparationProbeOrder(selectionAlternateId, 'LOY R4 diagnostic alternate selection', 'ef000000-0000-4000-8000-000000000164');
  createFreeLocalPreparationProbeOrder(ordinaryCartTargetId, 'LOY R4 diagnostic ordinary commercial cart', 'ef000000-0000-4000-8000-000000000165');
  const historicalFixture = prepareExpiredHistoricalFixture(historicalOrderId, {
    keepReservationCapabilityForProtection: true
  });
  const newContext = async () => {
    const probeContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await probeContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
    await probeContext.route((url) => url.origin !== origin, (route) => route.abort());
    return probeContext;
  };
  const contexts = [];
  try {
    const historyContext = await newContext();
    contexts.push(historyContext);
    const historyPage = await historyContext.newPage();
    await historyPage.goto(`${origin}/pedidos-online`);
    await waitForFixtureBoot(historyPage, 'historical source tab boot');
    await protectExpiredHistoricalReviewFromInbox(historyPage, '0', {
      targetOrderId: historicalOrderId, customerName: 'LOY R3 historical review'
    });
    historicalFixture.restoreFreeLocalFeature?.();
    await waitFor(async () => {
      const state = await historyPage.evaluate(([target, old]) =>
        globalThis.loyR3POS.readPrepareProbeState(target, old), [historicalTargetId, historicalOrderId]);
      return state?.historicalStorage?.activeReviewProtected === true
        && state?.historicalStorage?.durableReviewProtected === true
        && state?.selectedOrder?.isEmptyPlaceholder === true;
    }, 'protected historical draft and independent empty cart persist in the source tab');
    const historicalPage = await historyContext.newPage();
    await historicalPage.goto(`${origin}/`);
    await waitForFixtureBoot(historicalPage, 'historical review storage rehydration tab boot');
    await waitFor(async () => {
      const state = await historicalPage.evaluate(([target, old]) =>
        globalThis.loyR3POS.readPrepareProbeState(target, old), [historicalTargetId, historicalOrderId]);
      return state?.historicalStorage?.activePresent === true
        && state?.historicalStorage?.durablePresent === true
        && state?.selectedOrder?.isEmptyPlaceholder === true;
    }, 'historical review is rehydrated into another tab from IndexedDB');
    await historicalPage.addInitScript(({ targetOrderId, historicalOrderId: reviewOrderId }) => {
      globalThis.__loyR4PreparationTrace = {
        targetOrderId,
        historicalOrderId: reviewOrderId,
        events: [],
        exceptions: []
      };
    }, { targetOrderId: historicalTargetId, historicalOrderId });
    await historicalPage.reload();
    await waitForFixtureBoot(historicalPage, 'historical review reload from storage');
    await waitFor(async () => {
      const state = await historicalPage.evaluate(([target, old]) =>
        globalThis.loyR3POS.readPrepareProbeState(target, old), [historicalTargetId, historicalOrderId]);
      return state?.historicalStorage?.activeReviewProtected === true
        && state?.historicalStorage?.durableReviewProtected === true
        && state?.selectedOrder?.isEmptyPlaceholder === true;
    }, 'historical review remains protected after real page reload');
    const controlContext = await newContext();
    contexts.push(controlContext);
    const controlPage = await controlContext.newPage();
    await controlPage.goto(`${origin}/`);
    await waitForFixtureBoot(controlPage, 'Free Local no-history control boot');
    await waitFor(async () => (await controlPage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), controlOrderId))
      ?.selectedOrder?.isEmptyPlaceholder === true, 'no-history control empty cart selected');
    const controlResult = await runFreeLocalPreparationCase({ probePage: controlPage, targetOrderId: controlOrderId,
      label: 'LOY R4 diagnostic control' });
    const selectionContext = await newContext();
    contexts.push(selectionContext);
    const selectionPage = await selectionContext.newPage();
    await selectionPage.goto(`${origin}/`);
    await waitForFixtureBoot(selectionPage, 'selection-change probe boot');
    await waitFor(async () => (await selectionPage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), selectionTargetId))
      ?.selectedOrder?.isEmptyPlaceholder === true, 'selection-change probe empty cart selected');
    const selectionChangeResult = await runFreeLocalSelectionChangeProbe(selectionPage, selectionTargetId,
      'LOY R4 diagnostic alternate selection');
    const historicalResult = await runFreeLocalPreparationCase({ probePage: historicalPage,
      targetOrderId: historicalTargetId, historicalOrderId, label: 'LOY R4 diagnostic historical target' });
    const assertPreparedWithoutExtraClaims = (result, label) => {
      assert.equal(result.cash.closed, true, `${label}: Cash must remain closed`);
      assert.equal(result.multipleOrdersEnabled, false, `${label}: multiple orders must remain disabled`);
      assert.equal(result.read.success, true, `${label}: order detail read must succeed`);
      assert.equal(result.count.commercialCount, 0, `${label}: only the protected review and empty cart are present`);
      assert.equal(result.count.limit, 1, `${label}: Free Local limit remains one`);
      assert.equal(result.claim.requested, true, `${label}: one claim must be requested`);
      assert.equal(result.claimCount, 1, `${label}: exactly one claim must be requested`);
      assert.equal(result.claim.success, true, `${label}: the one claim must succeed`);
      assert.equal(result.posLoaded, true, `${label}: new ecommerce order must appear in POS`);
    };
    assertPreparedWithoutExtraClaims(controlResult, 'control without historical review');
    assertPreparedWithoutExtraClaims(historicalResult, 'rehydrated historical review');
    assert.deepEqual(historicalResult.rehydratedHistoricalReview, {
      activePresent: true,
      activeReviewProtected: true,
      durablePresent: true,
      durableReviewProtected: true
    }, 'the protected review must remain intact in active state and IndexedDB');
    assert.equal(historicalResult.count.classification.find(entry => entry.slot === 'historical_review')?.isParked, true);
    assert.equal(historicalResult.count.classification.find(entry => entry.slot === 'historical_review')?.includedInCommercialCount, false);

    const ordinaryContext = await newContext();
    contexts.push(ordinaryContext);
    const ordinaryPage = await ordinaryContext.newPage();
    await ordinaryPage.goto(`${origin}/`);
    await waitForFixtureBoot(ordinaryPage, 'ordinary commercial cart capacity control boot');
    await waitFor(async () => (await ordinaryPage.evaluate((id) => globalThis.loyR3POS.readPrepareProbeState(id), ordinaryCartTargetId))
      ?.selectedOrder?.isEmptyPlaceholder === true, 'ordinary capacity control starts with an empty POS cart');
    await ordinaryPage.locator('#pos-product-search').fill('LOY R3 sale product');
    const ordinaryProduct = ordinaryPage.getByRole('button', { name: /LOY R3 sale product precio 10/i });
    await waitFor(async () => await ordinaryProduct.count() === 1, 'ordinary POS product is available');
    await ordinaryProduct.click();
    await waitFor(async () => ordinaryPage.evaluate(() => {
      const active = globalThis.loyR3POS.getCurrentOrder();
      return active?.origin !== 'ecommerce' && active?.items?.length === 1 && active?.total === 10;
    }), 'ordinary commercial order is created through the mounted POS catalog');
    const ordinaryResult = await runFreeLocalPreparationCase({ probePage: ordinaryPage,
      targetOrderId: ordinaryCartTargetId, label: 'LOY R4 diagnostic ordinary commercial cart',
      requireEmptyCart: false, expectedFirstStop: 'commercial-order limit rejected before claim' });
    assert.equal(ordinaryResult.count.commercialCount, 1, 'ordinary commercial order must occupy the Free Local slot');
    assert.equal(ordinaryResult.count.classification.find(entry => entry.isSelected)?.includedInCommercialCount, true);
    assert.equal(ordinaryResult.claim.requested, false, 'ordinary order capacity rejection must happen before the claim');
    assert.equal(ordinaryResult.claimCount, 0, 'ordinary order capacity rejection must not issue a claim');
    assert.equal(ordinaryResult.prepareResult?.success, false, 'ordinary order capacity rejection must return success:false');
    assert.equal(ordinaryResult.posLoaded, false, 'capacity control must leave the new ecommerce order in the tray');
    const outcomes = [controlResult, historicalResult];
    const failed = outcomes.find(result => !result.posLoaded);
    if (failed) {
      const countGate = failed.count?.commercialCount >= failed.count?.limit;
      failed.firstStop = !failed.read?.success ? 'ecommerce_admin_get_order read failed'
        : countGate && failed.claim?.requested !== true ? 'commercial-order limit rejected before claim'
          : failed.claim?.requested && failed.claim?.success !== true ? 'claim RPC rejected the preparation'
            : failed.exception ? 'unexpected exception during preparation'
              : failed.selectionChangedBeforeNavigation ? 'selected ecommerce order changed before navigation'
                : 'prepare returned without loading the new draft in POS';
      throw new Error(`FREE_LOCAL_DIAGNOSTIC_STOP:${failed.firstStop}`);
    }
    assert.equal(selectionChangeResult.selectedOrderChangedDuringRead, true);
    assert.equal(selectionChangeResult.returnedToInboxWithoutNotice, true);
    assert.equal(selectionChangeResult.exception, null);
    evidence.freeLocalPreparationDiagnostic.status = 'PASS';
    evidence.freeLocalPreparationDiagnostic.note = 'The rehydrated review remained parked; both empty-cart cases requested exactly one successful claim and loaded in POS; the ordinary active order still occupied the one-order slot.';
  } finally {
    historicalFixture.restoreFreeLocalFeature?.();
    await Promise.all(contexts.map(probeContext => probeContext.close().catch(() => {})));
  }
};
const releasePreparedDraft = async (page, suffix) => {
  const orderId = orderIdFor(suffix.slice(-1));
  if (new URL(page.url()).pathname !== '/pedidos-online') await page.goto(`${origin}/pedidos-online`);
  await page.getByRole('button', {
    name: new RegExp(`Abrir .* de LOY R3 ${orderCustomerFor(suffix)}`)
  }).click();
  const detail = page.getByRole('dialog');
  await detail.waitFor({ state: 'visible' });
  await detail.getByRole('button', { name: 'Liberar borrador' }).click();
  const confirmRelease = page.locator('#message-modal .btn-confirm');
  await confirmRelease.waitFor({ state: 'visible' });
  const priorCalls = callsFor('ecommerce_admin_release_pos_draft').length;
  await confirmRelease.click();
  await waitFor(() => callsFor('ecommerce_admin_release_pos_draft').slice(priorCalls).some((call) => (
    call.orderId === orderId && call.response?.success === true
  )), `remote prepared draft ${suffix} released`);
  await waitFor(() => psql(['-c', `select pos_draft_status from public.ecommerce_orders where id='${orderId}'`]) === 'released',
    `prepared draft ${suffix} released in PostgreSQL`);
  await waitFor(() => page.evaluate((draftId) => !globalThis.loyR3POS.getOrder(draftId), `ecom-${orderId}`),
    `released draft ${suffix} removed locally`);
  await detail.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' }).click();
  await detail.waitFor({ state: 'detached' });
};
const openPayment = async (page, suffix, options) => {
  const checkout = await clickPrepare(page, suffix, options);
  await checkout.click();
  try {
    await page.locator('#payment-modal').waitFor({ state: 'visible', timeout: 12000 });
  } catch (error) {
    const ui = await page.locator('body').innerText().catch(() => '');
    const state = await page.evaluate(() => globalThis.loyR3POS?.readEvidence()).catch(() => null);
    throw new Error(`${error.message}\nUI: ${ui.slice(-5000)}\nSTATE: ${JSON.stringify(state)}`);
  }
  assert.equal((await page.locator('#payment-total').innerText()).replace(/[^0-9.]/g, ''), '10');
};
const confirmExactCash = async (page) => {
  await page.getByRole('button', { name: /^Exacto/ }).click();
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
};

const openZeroCashAndReturn = async (page) => {
  const opening = page.getByRole('dialog', { name: 'Abrir caja antes de cobrar' });
  await opening.waitFor({ state: 'visible' });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  for (const field of await opening.getByRole('spinbutton').all()) {
    assert.equal(Number(await field.inputValue()), 0);
  }
  await opening.getByRole('button', { name: 'Abrir caja y continuar' }).evaluate(button => {
    button.click();
    button.click();
  });
  await page.locator('#payment-modal').waitFor({ state: 'visible' });
  await opening.waitFor({ state: 'detached' });
};

// Run after the existing Cloud preparation acceptance, in a fresh browser
// context. A deterministic PostgreSQL fault recreates the old rejection
// envelope (P0001 without a rollback detail); actual FIN01 dispatch, POS,
// ledger persistence, verification and the next sale remain unmocked.
const runDirectBlockedContinuityProbe = async (browser, conflict = false) => {
  const rejectionMessage = conflict ? 'IDEMPOTENCY_CONFLICT' : 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED';
  const expectedStatus = conflict ? 'CONFLICT' : 'BLOCKED';
  const tag = conflict ? 'direct-conflict-r1' : 'direct-blocked-733';
  assert.equal(database, 'pos_ecom_cloud_browser');
  assert.equal(psql(['-c', 'select current_database()']), database);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
  await context.route(url => url.origin !== origin, route => route.abort());
  const directPage = await context.newPage();
  const tenant = "'00000000-0000-0000-0000-000000000001'";
  const product = "'loy-r3-product-cancel'";
  const effects = (saleId, key) => JSON.parse(psql(['-c', `select jsonb_build_object(
    'sales',(select count(*) from public.pos_sales where license_id=${tenant} and id=${sqlQuote(saleId)}),
    'payments',(select count(*) from public.pos_sale_payments where license_id=${tenant} and sale_id=${sqlQuote(saleId)}),
    'cash',(select count(*) from public.pos_cash_movements where license_id=${tenant} and sale_id=${sqlQuote(saleId)}),
    'cashAmount',(select coalesce(sum(amount),0) from public.pos_cash_movements where license_id=${tenant} and sale_id=${sqlQuote(saleId)}),
    'inventory',(select count(*) from public.pos_inventory_movements where license_id=${tenant} and sale_id=${sqlQuote(saleId)}),
    'receipts',(select count(*) from public.pos_financial_operations where license_id=${tenant}
      and (idempotency_key=${sqlQuote(key)} or canonical_request #>> '{sale,id}'=${sqlQuote(saleId)})),
    'folio',(select folio from public.pos_sales where license_id=${tenant} and id=${sqlQuote(saleId)}),
    'stock',(select stock from public.pos_products where license_id=${tenant} and id=${product}),
    'committed',(select committed_stock from public.pos_products where license_id=${tenant} and id=${product}))::text`]));
  const financialCalls = () => rpcCalls.filter(call => ['pos_execute_financial_operation_v1','pos_execute_financial_operation_v2'].includes(call.name));
  const readLocal = id => directPage.evaluate(id => globalThis.loyR3POS.readDirectBlockedProbe(id), id);
  const fillCart = async () => {
    await directPage.locator('#pos-product-search').fill('LOY R3 cancel product');
    const card = directPage.getByRole('button', { name: /LOY R3 cancel product precio 10/i });
    await card.waitFor({state:'visible'});
    await card.click();
    await waitFor(() => directPage.evaluate(() => {
      const order = globalThis.loyR3POS.getCurrentOrder();
      return order?.origin !== 'ecommerce' && order?.items?.length === 1 && order?.total === 10;
    }), 'independent direct product selected');
    const order = await directPage.evaluate(() => globalThis.loyR3POS.getCurrentOrder());
    assert.ok(order.id.startsWith('sal_'));
    return order.id;
  };
  const confirmCart = async () => {
    await directPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await directPage.locator('#payment-modal').waitFor({ state:'visible', timeout:12000 });
    assert.equal((await directPage.locator('#payment-total').innerText()).replace(/[^0-9.]/g,''), '10');
    await confirmExactCash(directPage);
    await directPage.locator('#payment-modal').waitFor({state:'detached',timeout:30000});
  };
  let triggerInstalled=false;
  try {
    await directPage.goto(`${origin}/`);
    await waitForFixtureBoot(directPage, 'direct BLOCKED fixture boot');
    await directPage.evaluate(() => globalThis.loyR3POS.openCajaForProbe());
    assert.equal(await directPage.evaluate(() => globalThis.loyR3POS.setSingleCommercialOrderMode()),0);
    const rejectedId = await fillCart();
    const before = effects(rejectedId,null);
    for (const field of ['sales','payments','cash','inventory','receipts']) assert.equal(before[field],0,field);
    assert.equal(Number(before.cashAmount),0);
    const writersBefore = financialCalls().length;
    // Scoped, disposable fault injection. It fails inside the real writer's
    // transaction, with the exact legacy message and no proof detail.
    psql(['-c', `create function private.qa_direct_blocked_733() returns trigger language plpgsql as $qa$
      begin raise exception '${rejectionMessage}' using errcode='P0001'; end; $qa$;
      create trigger qa_direct_blocked_733 before insert on public.pos_sales for each row
      when (new.license_id=${tenant} and (new.id=${sqlQuote(rejectedId)} or new.local_sale_id=${sqlQuote(rejectedId)}))
      execute function private.qa_direct_blocked_733();`]);
    triggerInstalled=true;
    await confirmCart();
    await waitFor(async () => {
      const state=await readLocal(rejectedId);
      return state.durableParked && state.activeParked
        && await directPage.evaluate(() => globalThis.__loyR3PaymentProcessResult?.commerciallyParked === true);
    }, 'new direct deterministic rejection parked');
    const parked = await readLocal(rejectedId);
    const rejection = financialCalls().slice(writersBefore).filter(call => call.saleId === rejectedId);
    assert.equal(rejection.length,1);
    assert.equal(rejection[0].sqlDispatched,true);
    assert.equal(rejection[0].error?.code,'P0001');
    assert.equal(rejection[0].error?.message,rejectionMessage);
    assert.equal(rejection[0].error?.details,null);
    assert.equal(parked.intentStatus,expectedStatus);
    assert.equal(parked.receiptStatus,expectedStatus);
    assert.equal(parked.dispatchCount,1);
    assert.equal(parked.receiptPresent,false);
    assert.equal(parked.durableLocked,true);
    assert.equal(parked.activeParked,true);
    assert.equal(parked.commercialCount,0);
    assert.deepEqual(effects(rejectedId,parked.idempotencyKey),before,'rejection must roll back every economic effect');
    // Validate both independent barriers before and after actual browser reload.
    // This exercises the real runtime guards, not a service-worker activation or
    // an actual staff login (those remain distinct acceptance checks).
    if (conflict) {
      const safe = state => !state.updateCheckoutLocked && !state.actorOwnershipPresent
        && state.sessionCloseAllowed && state.nextActorAllowed;
      await waitFor(async () => safe(await readLocal(rejectedId)), 'direct review leaves the runtime safe for restart and cashier handoff');
      await directPage.reload();
      await waitForFixtureBoot(directPage, 'R1 conflict marker reload');
      await waitFor(async () => {
        const reloaded=await readLocal(rejectedId);
        return reloaded.activeParked && reloaded.durableLocked && reloaded.commercialCount===0 && safe(reloaded);
      },'R1 parked review preserves separate restart and cashier guards');
      assert.equal((await readLocal(rejectedId)).intentFingerprint,parked.intentFingerprint);
    }
    // Keep the genuine ledger and lock. Simulate the missing commercial marker
    // after a storage failure; the R1 conflict retains the prospective version.
    const writersBeforePassiveRecovery=financialCalls().length;
    await directPage.evaluate(([id,future]) => globalThis.loyR3POS.simulatePrePatchDirectBlockedMarker(id,future),[rejectedId,conflict]);
    await directPage.reload();
    await waitForFixtureBoot(directPage,'direct historical reload');
    await waitFor(async () => {
      const history=await readLocal(rejectedId);
      return history.durableLocked && history.durableParked && history.activeParked && history.commercialCount===0;
    }, 'passive recovery parks the old protected draft and frees the commercial slot');
    const legacy=await readLocal(rejectedId);
    assert.equal(legacy.durableParked,true);
    assert.equal(legacy.activeParked,true);
    assert.equal(legacy.intentFingerprint,parked.intentFingerprint);
    assert.equal(legacy.orderFingerprint,parked.orderFingerprint);
    assert.equal(legacy.multipleOrdersEnabled,false);
    const recovered=await readLocal(rejectedId);
    assert.equal(recovered.commercialCount,0);
    assert.equal(recovered.durableLocked,true);
    assert.equal(recovered.durableParked,true);
    assert.equal(recovered.intentFingerprint,legacy.intentFingerprint);
    assert.equal(recovered.orderFingerprint,legacy.orderFingerprint);
    assert.equal(financialCalls().length,writersBeforePassiveRecovery,'passive recovery must never dispatch a payment');
    assert.deepEqual(effects(rejectedId,parked.idempotencyKey),before);
    await directPage.screenshot({path:join(output,tag+'-recovered.png'),fullPage:true});
    await directPage.getByRole('button',{name:'Crear nueva orden'}).click();
    await directPage.locator('.order-tab-form button[type=submit]').click();
    await waitFor(() => directPage.evaluate(id => globalThis.loyR3POS.getCurrentOrder()?.id !== id,rejectedId),
      'one independent commercial order available');
    const nextId=await fillCart();
    assert.notEqual(nextId,rejectedId);
    assert.equal((await readLocal(rejectedId)).commercialCount,1);
    const beforeNext=effects(nextId,null);
    const writersBeforeNext=financialCalls().length;
    await confirmCart();
    await waitFor(() => effects(nextId,null).sales===1,'independent sale committed in PostgreSQL',30000);
    await waitFor(() => directPage.evaluate(id => {
      const result=globalThis.__loyR3PaymentProcessResult;
      return result?.success===true && result.saleId===id;
    }, nextId),'independent sale confirmed and projected',30000);
    const sold=effects(nextId,null);
    for(const field of ['sales','payments','cash','inventory','receipts']) assert.equal(sold[field],1,field);
    assert.equal(Number(sold.cashAmount),10);
    assert.ok(sold.folio);
    assert.equal(sold.stock,beforeNext.stock-1);
    assert.equal(sold.committed,beforeNext.committed);
    assert.equal(financialCalls().slice(writersBeforeNext).filter(call=>call.saleId===nextId).length,1);
    const rejectedAfter=effects(rejectedId,parked.idempotencyKey);
    assert.deepEqual({...rejectedAfter,stock:before.stock},before,'only the separate sale may change stock');
    const dismiss=directPage.getByRole('button',{name:'Ahora no',exact:true});
    await dismiss.waitFor({state:'visible',timeout:12000});
    await dismiss.click();
    await dismiss.waitFor({state:'detached',timeout:12000});
    await directPage.reload();
    await waitForFixtureBoot(directPage,'reload after independent sale');
    await waitFor(async () => (await readLocal(rejectedId)).activeParked,'historical review rehydrated intact');
    const final=await readLocal(rejectedId);
    assert.equal(final.durableLocked,true);
    assert.equal(final.commercialCount,0);
    assert.equal(final.multipleOrdersEnabled,false);
    assert.equal(final.intentFingerprint,legacy.intentFingerprint);
    assert.equal(final.orderFingerprint,legacy.orderFingerprint);
    assert.deepEqual(effects(nextId,null),sold);
    assert.deepEqual(effects(rejectedId,parked.idempotencyKey),rejectedAfter);
    assert.equal(financialCalls().slice(writersBefore).filter(call=>call.saleId===rejectedId).length,1);
    await directPage.screenshot({path:join(output,tag+'-reloaded.png'),fullPage:true});
    evidence.steps.push({
      name:conflict?'Direct prospective CONFLICT FIN01: genuine SQL rejection, passive recovery, independent sale and reload':'Direct historical BLOCKED FIN01: genuine SQL rejection, passive recovery, independent sale and reload',
      status:'PASS',fault:'P0001 '+rejectionMessage+' without rollback detail; disposable scoped trigger',
      ...(conflict?{actorHandoffGuardVerified:true,pwaCartAndOwnershipGuardsVerified:true}:{}),
      recoveredSlot:recovered.commercialCount,reloadedSlot:final.commercialCount,
      historicalLedgerAndOrderUnchanged:true,rejectedSaleEffects:rejectedAfter,independentSale:sold
    });
  } catch (error) {
    await directPage.screenshot({path:join(output,tag+'-failure.png'),fullPage:true}).catch(()=>{});
    evidence.directBlockedFailure = { error:String(error.message), ui:(await directPage.locator('body').innerText().catch(()=>'')), state:await directPage.evaluate(()=>globalThis.loyR3POS?.readEvidence()).catch(()=>null) };
    throw error;
  } finally {
    if(triggerInstalled) psql(['-c','drop trigger qa_direct_blocked_733 on public.pos_sales; drop function private.qa_direct_blocked_733();']);
    await context.close();
  }
};
const readUiEvidence = () => page.evaluate(() => globalThis.loyR3POS.readEvidence());

const evidence = {
  ...(acquisitionReproOnly
    ? { revision: { role: 'HISTORICAL_BASE', sha } }
    : { candidate: sha }),
  ...(process.env.LOY_CLOUD_FRONTEND_SHA ? { frontendSha: process.env.LOY_CLOUD_FRONTEND_SHA } : {}),
  ...(process.env.LOY_CLOUD_BACKEND_CONTRACT_SHA
    ? { backendContractSha: process.env.LOY_CLOUD_BACKEND_CONTRACT_SHA } : {}),
  business: policy.business,
  fin01ActiveProtocol: policy.protocol,
  storeInboxSqlContract,
  server: cloudAuthorityOnly ? 'PostgreSQL 17 dedicated clone; candidate Cloud authority, FIN01 v2 and receipt are real SQL RPCs.'
    : 'PostgreSQL 17 disposable loopback; Store RPC, financial negotiation, legacy FIN01 writer and receipt served by the actual SQL functions.',
  ...(pwaRecovery ? { pwa: { builds: pwaBuildInfo, browser: 'Chromium', sameOrigin: true,
    sameContext: true, sameIndexedDb: true, updater: 'production Workbox service worker and admin update monitor' } } : {}),
  ui: 'Actual EcommerceOrdersPage and EcommerceOrdersRuntime for Store acceptance and preparation; then PosPage, usePos, PosPageContent, EcommercePosConversionPanel and PaymentModal. Confirmation, ownership, receipt, finalization and sales/FIN01 services are unmocked.',
  status: 'NOT RUN',
  steps: []
};
if (dynamicChunkFailureOnly) evidence.dynamicChunkBuildAsset = preparationChunkPath;
let browser;
let page;
let pwaFinancialControl = null;
let pwaOriginalIdentity = null;
const browserDiagnostics = { pageErrors: [], consoleErrors: [], failedRequests: [], badResponses: [] };
try {
  const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
  browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
  await context.route((url) => url.origin !== origin, (route) => route.abort());
  page = await context.newPage();
  page.on('pageerror', error => browserDiagnostics.pageErrors.push(String(error?.stack || error?.message || error).slice(0, 2000)));
  page.on('console', message => {
    if (message.type() === 'error') browserDiagnostics.consoleErrors.push(message.text().slice(0, 2000));
  });
  page.on('requestfailed', request => browserDiagnostics.failedRequests.push({
    method: request.method(), path: new URL(request.url()).pathname, failure: request.failure()?.errorText || null
  }));
  page.on('response', response => {
    if (response.status() >= 400) browserDiagnostics.badResponses.push({
      status: response.status(), path: new URL(response.url()).pathname
    });
  });
  if (dynamicChunkFailureOnly) {
    page.on('pageerror', error => dynamicChunkBrowserLogs.push({ kind: 'pageerror', message: error.message }));
    page.on('console', message => {
      if (message.type() === 'error') dynamicChunkBrowserLogs.push({ kind: 'console', message: message.text() });
    });
  }
  await page.goto(`${origin}/pedidos-online`);
  await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)), 'fixture boot');
  assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
  const bootstrapEvidence = await page.evaluate(() => globalThis.loyR3POS.getBootstrapEvidence());
  evidence.bootstrap = bootstrapEvidence;
  if (pwaRecovery) {
    const buildAId = pwaBuildInfo.A.buildId;
    await waitFor(async () => {
      const state = await page.evaluate(() => globalThis.loyR3POS.readAdminUpdateState());
      return state.runningBuildId === buildAId && state.controllerBuildId === buildAId
        && state.activeBuildId === buildAId && state.waitingBuildId === null;
    }, 'Build A is controlled by its own active service worker');
    evidence.steps.push({ name: 'PWA Build A baseline: active controller verified', status: 'PASS', buildId: buildAId });
  }

  causalScenario: {
    if (process.env.ZOMBIE_FREE === 'true') {
      const retry = process.env.ZOMBIE_FREE_RETRY === 'true';
      const completion = 'ecommerce_confirm_free_local_sale_v1';
      assert.ok(freeLocalCashOnly);
      const id = 'ecom-' + orderIdFor('4');
      await page.evaluate(() => globalThis.loyR3POS.openCajaForProbe());
      await page.reload();
      const checkout = await clickPrepare(page, '124');
      await checkout.click();
      await page.locator('#payment-modal').waitFor();
      const local = () => page.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
      await page.getByLabel('Ofrecer comprobante como imagen al terminar').uncheck();
      if (retry) await control({ action: 'armTransportFailure', name: completion, phase: 'before' });
      await confirmExactCash(page);
      let pending;
      if (retry) {
        const button = page.getByRole('button', { name: 'Reintentar confirmación' });
        await button.waitFor();
        pending = await local();
        assert.ok(pending.receipt && pending.active && pending.saleStatus === 'closed');
        await page.keyboard.press('Escape');
        await button.click();
      }
      await waitFor(() => callsFor(completion).at(-1)?.response?.success, 'free sale confirmed');
      await waitFor(async () => !(await local()).active, 'Free Local tab removed');
      const after = await local();
      assert.ok(after.receipt && after.folio && !after.operationId);
      if (retry) assert.equal(after.receipt, pending.receipt);
      assert.ok(after.saleStatus === 'closed' && after.durable === 'completed' && !after.actorOwnershipPresent && !after.commercialCount);
      await page.reload();
      await page.waitForFunction(() => Boolean(globalThis.loyR3POS));
      assert.deepEqual(await local(), after);
      evidence.steps.push({ name: 'Free Local original receipt and presentation', status: 'PASS', retry, pending, after });
      break causalScenario;
    }
    if (zombie) {
      assert.ok(cloudAuthorityOnly && candidateFenceInstalled && !dynamicChunkFailureOnly);
      const oid = orderIdFor('6');
      const id = 'ecom-' + oid;
      const rpc = 'ecommerce_reconcile_pos_financial_sale_v1';
      const local = () => page.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
      const effects = () => JSON.parse(psql(['-c', `select jsonb_build_object(
        'sales',(select count(*) from pos_sales where id='${id}'),
        'folio',(select folio from pos_sales where id='${id}'),
        'payments',(select count(*) from pos_sale_payments where sale_id='${id}' and method='cash' and amount=10),
        'cash',(select count(*) from pos_cash_movements where sale_id='${id}' and amount=10),
        'inventory',(select count(*) from pos_inventory_movements where sale_id='${id}'),
        'stock',(select stock from pos_products where id='loy-r3-product-finalize'),
        'operation',(select id from pos_financial_operations where idempotency_key='ecommerce:${oid}' and status='completed'))`]));
      // A released synthetic draft is outside fresh generational admission.
      psql(['-c', `update ecommerce_orders set pos_draft_status='released' where id=${uuid(oid)}`]);
      await page.evaluate(() => globalThis.loyR3POS.openCajaForProbe());
      await page.reload();
      const checkout = await clickPrepare(page, '126');
      const stock = effects().stock;
      // Let the original hold expire naturally after FIN01, without releasing it.
      if (!ordinary) psql(['-c', `update ecommerce_orders set fulfillment_hold_expires_at=now()+interval '10 seconds' where id=${uuid(oid)}`]);
      await checkout.click();
      await page.locator('#payment-modal').waitFor();
      if (financialLost || financialVerify || pwaRecovery) {
        await control({ action: 'blockFinancialReceipts', blocked: true });
        await control({ action: 'armTransportFailure', name: 'pos_execute_financial_operation_v2', phase: 'after' });
      } else if (project) await page.evaluate(() => { globalThis.__holdLegacyProjection = true; });
      else if (ordinary !== 'normal') await control({ action: 'armTransportFailure', name: 'ecommerce_complete_pos_conversion', phase: 'before' });
      await page.getByRole('button', { name: 'Confirmar Pago' }).click();
      if (financialLost || financialVerify || pwaRecovery) {
        await waitFor(() => callsFor('pos_execute_financial_operation_v2').some(call => call.transportResponseLost), 'FIN01 response lost after commit');
        await waitFor(async () => (await local()).intentStatus === 'PENDING_RECEIPT', 'receipt pending locally');
        const pending = await local();
        assert.equal(Boolean(pending.receipt), false);
        const before = effects();
        assert.deepEqual({ sales: before.sales, payments: before.payments, cash: before.cash, inventory: before.inventory },
          { sales: 1, payments: 1, cash: 1, inventory: 1 });
        const readOriginalIdentity = () => JSON.parse(psql(['-c', `select jsonb_build_object(
          'orderUuid',(select id from public.ecommerce_orders where id=${uuid(oid)}),
          'remoteSaleUuid',(select converted_sale_id from public.ecommerce_orders where id=${uuid(oid)}),
          'posSaleUuid',(select id from public.pos_sales where id=${sqlQuote(id)}),
          'folio',(select folio from public.pos_sales where id=${sqlQuote(id)}),
          'requestHash',(select request_hash from public.pos_financial_operations where idempotency_key='ecommerce:${oid}' and status='completed'),
          'idempotencyKey',(select idempotency_key from public.pos_financial_operations where idempotency_key='ecommerce:${oid}' and status='completed'),
          'operationId',(select id from public.pos_financial_operations where idempotency_key='ecommerce:${oid}' and status='completed'),
          'operationStatus',(select status from public.pos_financial_operations where idempotency_key='ecommerce:${oid}'))` ]));
          const identityCorrelation = identity => createHash('sha256').update(canonicalJsonV1({
            operationId: identity.operationId, requestHash: identity.requestHash,
            idempotencyKey: identity.idempotencyKey, posSaleUuid: identity.posSaleUuid, folio: identity.folio
          })).digest('hex');
        const bDevice = 'ef030000-0000-4000-8000-000000000811';
        const bSession = 'ef030000-0000-4000-8000-000000000812';
        psql(['-c', `insert into public.license_devices(id,license_id,device_fingerprint,security_token,is_active,device_mode,device_role)
          values ('${bDevice}','00000000-0000-0000-0000-000000000001','z737-terminal-b','z737-token-b',true,'admin_only','admin');
          insert into public.license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at)
          values ('${bSession}','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-0000000000aa','${bDevice}',extensions.crypt('z737-session-b',extensions.gen_salt('bf')),now()+interval '1 hour');`]);
        await waitFor(() => psql(['-c', `select fulfillment_hold_expires_at<=now() and pos_conversion_status='reserved' from ecommerce_orders where id=${uuid(oid)}`]) === 't', 'expired reserved hold', 20000);
        const reconciled = callFixtureRpcDirectly(rpc, { ...labAdminAuth, p_device_fingerprint: 'z737-terminal-b',
          p_security_token: 'z737-token-b', p_staff_session_token: 'z737-session-b', p_order_id: oid });
        assert.equal(reconciled.success, true, JSON.stringify(reconciled));
        assert.equal(reconciled.financialOperationId, before.operation);
        let pwaProjectionEvidence = null;
        let pwaIdentityCorrelation = null;
        let unavailable = null;
        let contradictory = null;
        if (financialVerify || pwaRecovery) {
          // The dedicated differential only exercises positive receipt recovery.
          // Receipt unavailability and contradictory-receipt guards remain in
          // the existing Z737 acceptance above and are not part of this RED case.
          await control({ action: 'blockFinancialReceipts', blocked: false });
        } else {
          unavailable = await page.evaluate(orderId => globalThis.loyR3POS.recoverLegacyOrder(orderId), id);
          assert.equal(unavailable.success, false);
          assert.ok((await local()).active);
          assert.deepEqual(effects(), before);
          await control({ action: 'blockFinancialReceipts', blocked: false });
          await control({ action: 'contradictFinancialReceipt', enabled: true });
          contradictory = await page.evaluate(orderId => globalThis.loyR3POS.recoverLegacyOrder(orderId), id);
          assert.equal(contradictory.success, false);
          assert.ok((await local()).active);
          assert.deepEqual(effects(), before);
          await control({ action: 'contradictFinancialReceipt', enabled: false });
        }
        if (pwaRecovery) {
          // Keep the POS conversion panel unmounted while creating this exact
          // persisted split state; its mount recovery is exercised in Build B.
          await page.goto(origin + '/pedidos-online');
          await page.waitForFunction(() => Boolean(globalThis.loyR3POS));
          pwaProjectionEvidence = await page.evaluate(id =>
            globalThis.loyR3POS.prepareProjectedPendingReceiptPwaScenario(id), id);
          assert.deepEqual(pwaProjectionEvidence, {
            receiptStatus: 'COMPLETED', receiptOperationId: before.operation,
            saleId: id, saleStatus: 'closed', conversionStatus: 'completed',
            activeStatus: 'confirmation_pending', intentStatus: 'PENDING_RECEIPT',
            financialDispatchCount: 1, operationProjectedThroughProductionProjector: true
          });
          assert.deepEqual(effects(), before, 'receipt projection must not add a financial dispatch or duplicate effects');
          pwaOriginalIdentity = readOriginalIdentity();
          assert.equal(pwaOriginalIdentity.remoteSaleUuid, id);
          assert.match(pwaOriginalIdentity.requestHash, /^sha256:[a-f0-9]{64}$/i);
          assert.equal(pwaOriginalIdentity.idempotencyKey, `ecommerce:${oid}`);
          assert.equal(pwaOriginalIdentity.operationStatus, 'completed');
          pwaIdentityCorrelation = identityCorrelation(pwaOriginalIdentity);
          const projectedPending = await local();
          assert.ok(projectedPending.active && projectedPending.locked && projectedPending.actorOwnershipPresent);
          assert.equal(projectedPending.saleStatus, 'closed');
          assert.equal(projectedPending.intentStatus, 'PENDING_RECEIPT');
          const baselineSnapshot = await page.evaluate(id =>
            globalThis.loyR3POS.exportProjectedPendingReceiptPwaScenario(id), id);
          const exerciseIsolatedReceiptRetry = async ({ buildLabel, expectsHistoricalRed }) => {
            await control({ action: 'deployBuild', build: buildLabel });
            const sourceStorageState = await context.storageState({ indexedDB: true });
            const sourceStorageStateDatabases = sourceStorageState.origins.flatMap(({ origin: stateOrigin, indexedDB = [] }) =>
              indexedDB.map(({ name, version, stores = [] }) => ({
                origin: stateOrigin,
                name,
                nativeVersion: version,
                stores: stores.map(store => store.name).sort()
              })));
            assert.ok(sourceStorageStateDatabases.length > 0,
              `${buildLabel} storageState must include IndexedDB.`);
            const sourceTenantDatabase = sourceStorageStateDatabases.find(({ name }) => name.startsWith('LanzoDB_t_'));
            assert.ok(sourceTenantDatabase, `${buildLabel} storageState must include the tenant database.`);
            const sourceTenantOpaqueId = sourceTenantDatabase.name.slice('LanzoDB_t_'.length);
            assert.match(sourceTenantOpaqueId, /^t_[a-f0-9]{32}$/i);
            const historicalTenantUuid = sourceTenantOpaqueId.slice(2);
            const legacyBusinessStorageKeys = new Set([
              'lanzo-active-orders-storage', 'lanzo-cart-storage', 'lanzo-inventory-storage',
              'lanzo:restaurant-order-close-pending:v1', 'ignored_expirations_ttl', 'lanzo_cash_opening_policy'
            ]);
            const historicalSeedStorageState = expectsHistoricalRed ? {
              ...sourceStorageState,
              origins: sourceStorageState.origins.map(({ indexedDB: _indexedDB, localStorage = [], ...stateOrigin }) => ({
                ...stateOrigin,
                localStorage: localStorage.filter(({ name }) => (
                  name !== 'lanzo:tenant-runtime-context:v1'
                  && !name.startsWith(`lanzo:t:${sourceTenantOpaqueId}:`)
                  && !name.startsWith('lanzo-cart-storage-corrupted-')
                  && !legacyBusinessStorageKeys.has(name)
                ))
              }))
            } : sourceStorageState;
            const isolatedContext = await browser.newContext({
              viewport: { width: 1440, height: 1100 },
              storageState: historicalSeedStorageState
            });
            await isolatedContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
            if (expectsHistoricalRed) {
              const tenantUuid = `${historicalTenantUuid.slice(0, 8)}-${historicalTenantUuid.slice(8, 12)}-${historicalTenantUuid.slice(12, 16)}-${historicalTenantUuid.slice(16, 20)}-${historicalTenantUuid.slice(20)}`;
              await isolatedContext.addInitScript(({ tenantUuid: deterministicTenantUuid }) => {
                const cryptoObject = globalThis.crypto;
                const nativeRandomUUID = cryptoObject.randomUUID.bind(cryptoObject);
                let assignedTenantIdentity = false;
                Object.defineProperty(cryptoObject, 'randomUUID', {
                  configurable: true,
                  value: () => {
                    if (!assignedTenantIdentity) {
                      assignedTenantIdentity = true;
                      return deterministicTenantUuid;
                    }
                    return nativeRandomUUID();
                  }
                });
              }, { tenantUuid });
            }
            let mountPreflightHeld = false;
            let allowPositiveRemoteState = false;
            let isolatedPage = null;
            let receiptPendingAtRead = null;
            await isolatedContext.route(`${origin}/qa-rpc`, async route => {
              let name = null;
              try { name = JSON.parse(route.request().postData() || '{}').name; } catch { /* keep the request unchanged */ }
              if (!allowPositiveRemoteState && name === 'ecommerce_get_pos_conversion_state') {
                mountPreflightHeld = true;
                await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({
                  transportFailure: true,
                  error: { code: `QA_${buildLabel}_MOUNT_PREFLIGHT_HELD`, message: `Isolated ${buildLabel} mount preflight held until manual Retry.` }
                }) });
                return;
              }
              if (allowPositiveRemoteState && name === 'pos_get_financial_operation_receipt_v2') {
                receiptPendingAtRead = await isolatedPage.evaluate(async id => {
                  const state = await globalThis.loyR3POS.readLegacyReview(id);
                  return { active: state.active, intentStatus: state.intentStatus, receiptPayloadPresent: state.receiptPayloadPresent };
                }, id);
              }
              await route.continue();
            });
            await isolatedContext.route((url) => url.origin !== origin, route => route.abort());
            isolatedPage = await isolatedContext.newPage();
            await control({ action: 'blockFinancialReceipts', blocked: true });
            await isolatedPage.goto(origin + '/');
            await waitFor(() => isolatedPage.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
              `${buildLabel} isolated UI boot`);
            assert.equal(await isolatedPage.evaluate(() => globalThis.loyR3POSError), undefined);
            const storageStateDatabases = expectsHistoricalRed
              ? (await isolatedContext.storageState({ indexedDB: true })).origins.flatMap(({ origin: stateOrigin, indexedDB = [] }) =>
                indexedDB.map(({ name, version, stores = [] }) => ({
                  origin: stateOrigin,
                  name,
                  nativeVersion: version,
                  stores: stores.map(store => store.name).sort()
                })))
              : sourceStorageStateDatabases;
            const isolatedTenantDatabase = storageStateDatabases.find(({ name }) => name === sourceTenantDatabase.name);
            assert.ok(isolatedTenantDatabase,
              `${buildLabel} isolated storage must retain the original tenant database identity.`);
            if (expectsHistoricalRed) {
              assert.equal(isolatedTenantDatabase.nativeVersion, 350,
                'The pinned historical build must initialize its native schema version before importing the same pending receipt snapshot.');
            } else {
              assert.equal(isolatedTenantDatabase.nativeVersion, sourceTenantDatabase.nativeVersion,
                `${buildLabel} isolated storage must preserve the exported native version.`);
            }
            await isolatedPage.evaluate(snapshot => globalThis.loyR3POS.importProjectedPendingReceiptPwaScenario(snapshot), baselineSnapshot);
            await waitFor(() => isolatedPage.getByRole('button', { name: 'Reintentar confirmación' }).isVisible(),
              `${buildLabel} retry button from isolated pending-receipt snapshot`);
            await waitFor(() => mountPreflightHeld,
              `${buildLabel} mount preflight held before manual Retry`);
            const beforeRetry = await isolatedPage.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
            assert.ok(beforeRetry.active && beforeRetry.locked,
              `${buildLabel} must retain the protected checkout before Retry: ${JSON.stringify(beforeRetry)}`);
            assert.equal(beforeRetry.intentStatus, 'PENDING_RECEIPT');
            assert.equal(beforeRetry.saleStatus, 'closed');
            await control({ action: 'blockFinancialReceipts', blocked: false });
            const receiptReadsBeforeRetry = callsFor('pos_get_financial_operation_receipt_v2').length;
            const remoteStateCallsBeforeRetry = callsFor('ecommerce_get_pos_conversion_state').length;
            const financialDispatchesBeforeRetry = callsFor('pos_execute_financial_operation_v2')
              .filter(call => call.ecommerceOrderId === oid).length;
            allowPositiveRemoteState = true;
            await isolatedPage.getByRole('button', { name: 'Reintentar confirmación' }).click();
            try {
              await waitFor(async () => !(await isolatedPage.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id)).active,
                `${buildLabel} manual Retry finalization`);
            } catch (error) {
              const stalledState = await isolatedPage.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
              throw new Error(`${error.message}: ${JSON.stringify(stalledState)}`);
            }
            const retryRemoteState = callsFor('ecommerce_get_pos_conversion_state').slice(remoteStateCallsBeforeRetry)
              .findLast(call => call.sqlDispatched === true && call.response?.conversionStatus === 'completed');
            assert.ok(retryRemoteState, `${buildLabel} Retry must observe positive completed conversion state`);
            const receiptReadsAfterRetry = callsFor('pos_get_financial_operation_receipt_v2').length;
            const afterRetry = await isolatedPage.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
            const retryDispatchCount = callsFor('pos_execute_financial_operation_v2')
              .filter(call => call.ecommerceOrderId === oid).length;
            assert.equal(retryDispatchCount, financialDispatchesBeforeRetry,
              `${buildLabel} Retry must not issue a second financial dispatch`);
            assert.deepEqual(effects(), before, `${buildLabel} local recovery must not mutate SQL financial effects`);
            const originalIdentityAfterRetry = readOriginalIdentity();
            assert.deepEqual(originalIdentityAfterRetry, pwaOriginalIdentity,
              `${buildLabel} recovery must preserve the original attempt, folio, request hash and operation ID`);

            let originalReceipt = null;
            let receiptHash = null;
            let receiptOperationId = null;
            if (expectsHistoricalRed) {
              assert.equal(receiptReadsAfterRetry, receiptReadsBeforeRetry,
                'The pinned pre-Z737 build must reproduce the historical receipt bypass');
              assert.equal(receiptPendingAtRead, null,
                'The historical build must not query the completed receipt before removing the tab');
              assert.equal(afterRetry.active, false);
              assert.equal(afterRetry.intentStatus, 'PENDING_RECEIPT');
              assert.equal(afterRetry.receiptPayloadPresent, false);
              assert.equal(afterRetry.actorOwnershipPresent, false);
              assert.equal(afterRetry.commercialCount, 0);
            } else {
              assert.ok(receiptReadsAfterRetry > receiptReadsBeforeRetry,
                `${buildLabel} Retry must query the original positive FIN01 receipt before closing`);
              assert.deepEqual(receiptPendingAtRead,
                { active: true, intentStatus: 'PENDING_RECEIPT', receiptPayloadPresent: false },
                `${buildLabel} must query the receipt while the original tab is still protected and pending`);
              originalReceipt = callsFor('pos_get_financial_operation_receipt_v2')
                .slice(receiptReadsBeforeRetry)
                .findLast(call => call.sqlDispatched === true
                  && call.response?.payload?.status === 'COMPLETED'
                  && call.response.payload.result?.sale?.id === pwaOriginalIdentity.posSaleUuid
                  && call.response.payload.result?.sale?.folio === pwaOriginalIdentity.folio);
              assert.ok(originalReceipt, `${buildLabel} Retry must read the exact original FIN01 receipt`);
              receiptOperationId = originalReceipt.response.operation?.operation_id
                || originalReceipt.response.payload.cloudSyncEnvelope?.operation?.operation_id
                || originalReceipt.response.payload.result?.cloudSyncEnvelope?.operation?.operation_id || null;
              assert.equal(receiptOperationId, pwaOriginalIdentity.operationId);
              assert.equal(originalReceipt.response.operation?.operation_type
                || originalReceipt.response.payload.operation_type, 'sale.cashier_inventory');
              assert.deepEqual(readOriginalIdentity(), pwaOriginalIdentity,
                `${buildLabel} Retry must retain the original SQL attempt, request hash and idempotency key`);
              receiptHash = createHash('sha256').update(canonicalJsonV1(originalReceipt.response.payload.result)).digest('hex');
              assert.equal(afterRetry.active, false);
              assert.equal(afterRetry.durable, 'completed');
              assert.equal(afterRetry.intentStatus, 'COMPLETED');
              assert.equal(afterRetry.saleStatus, 'closed');
              assert.equal(afterRetry.actorOwnershipPresent, false);
              assert.equal(afterRetry.commercialCount, 0);
              assert.equal(afterRetry.operationId, pwaOriginalIdentity.operationId);
              assert.equal(afterRetry.folio, pwaOriginalIdentity.folio);
              assert.equal(afterRetry.receiptContent, receiptHash);
              assert.ok(afterRetry.receipt);
            }

            await isolatedPage.reload();
            await waitFor(() => isolatedPage.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
              `${buildLabel} durable Retry reload`);
            assert.equal(await isolatedPage.evaluate(() => globalThis.loyR3POSError), undefined);
            const afterReload = await isolatedPage.evaluate(id => globalThis.loyR3POS.readLegacyReview(id), id);
            assert.equal(afterReload.active, false);
            assert.equal(afterReload.actorOwnershipPresent, false);
            assert.equal(afterReload.commercialCount, 0);
            const originalIdentityAfterReload = readOriginalIdentity();
            assert.deepEqual(originalIdentityAfterReload, pwaOriginalIdentity);
            assert.deepEqual(effects(), before);
            assert.equal(callsFor('pos_execute_financial_operation_v2')
              .filter(call => call.ecommerceOrderId === oid).length, financialDispatchesBeforeRetry);
            if (expectsHistoricalRed) {
              assert.equal(afterReload.intentStatus, 'PENDING_RECEIPT');
              assert.equal(afterReload.receiptPayloadPresent, false);
              assert.equal(Boolean(afterReload.receipt), false);
            } else {
              assert.equal(afterReload.durable, 'completed');
              assert.equal(afterReload.intentStatus, 'COMPLETED');
              assert.equal(afterReload.saleStatus, 'closed');
              assert.equal(afterReload.operationId, pwaOriginalIdentity.operationId);
              assert.equal(afterReload.folio, pwaOriginalIdentity.folio);
              assert.equal(afterReload.receiptContent, receiptHash);
              assert.ok(afterReload.receipt);
            }
            const visible = (await isolatedPage.locator('body').innerText()).slice(-1800);
            const screenshotName = expectsHistoricalRed ? 'r21-finpwa-historical-red.png'
              : 'r21-finpwa-build-a-green.png';
            await isolatedPage.screenshot({ path: join(output, screenshotName) });
            await isolatedContext.close();
            return {
              role: expectsHistoricalRed ? 'HISTORICAL_RED' : 'GREEN_MAIN', buildLabel,
              buildId: pwaBuildInfo[buildLabel].buildId, commit: pwaBuildInfo[buildLabel].commit,
              projectedLocalSale: true, receiptLocallyPendingBeforeRetry: true,
              mountPreflightIsolated: mountPreflightHeld, retryRemoteCompleted: true,
              receiptReadsBeforeRetry, receiptReadsAfterRetry,
              receiptReadsAdded: receiptReadsAfterRetry - receiptReadsBeforeRetry,
              receiptPendingAtRead,
              receiptBypassed: expectsHistoricalRed, tabRemovedAfterRetry: !afterRetry.active,
              ...(expectsHistoricalRed
                ? { historicalPendingPersistsAfterReload: afterReload.intentStatus === 'PENDING_RECEIPT'
                  && !afterReload.receiptPayloadPresent && !afterReload.receipt }
                : { receiptRecoveryDurableAfterReload: afterReload.intentStatus === 'COMPLETED'
                  && Boolean(afterReload.receipt) }),
              actorOwnershipReleasedAfterReload: !afterReload.actorOwnershipPresent,
              commercialCountAfterReload: afterReload.commercialCount,
              financialDispatches: financialDispatchesBeforeRetry,
              originalIdentityRetained: true, effectsIntact: true, originalIdentity: pwaOriginalIdentity,
              requestIdentityValidBeforeRetry: true, sameRequestIdentityAfterRetry: true,
              sameRequestIdentityAfterReload: true, identityCorrelation: pwaIdentityCorrelation,
              sourceStorageStateDatabases, tenantDatabaseSameIdentity: true, storageStateDatabases,
              ...(originalReceipt ? { receiptOperationId,
                saleId: originalReceipt.response.payload.result.sale.id,
                folio: originalReceipt.response.payload.result.sale.folio, receiptHash } : {}),
              visible, screenshot: screenshotName
            };
          };
          const mainBuildAGreen = await exerciseIsolatedReceiptRetry({ buildLabel: 'A', expectsHistoricalRed: false });
          evidence.steps.push({ name: 'Main Build A GREEN: Retry queries and durably applies original FIN01 receipt',
            status: 'PASS', ...mainBuildAGreen });
          const mainBuildAState = await local();
          assert.ok(mainBuildAState.active && mainBuildAState.locked && mainBuildAState.actorOwnershipPresent);
          assert.equal(mainBuildAState.intentStatus, 'PENDING_RECEIPT');
          assert.equal(callsFor('pos_execute_financial_operation_v2').filter(call => call.ecommerceOrderId === oid).length, 1);

          const historicalRed = await exerciseIsolatedReceiptRetry({ buildLabel: 'HISTORICAL', expectsHistoricalRed: true });
          const historicalRedEvidence = {
            revision: { role: 'PRE_Z737_HISTORICAL', sha: pwaBuildInfo.HISTORICAL.commit,
              z737FixCommit: pwaBuildInfo.historicalContract.z737FixCommit,
              verifiedDirectParentOfZ737Fix: pwaBuildInfo.historicalContract.verifiedDirectParent },
            contract: 'Historical Retry observes completed conversion, bypasses the completed FIN01 receipt, then removes its local tab with the original receipt still pending.',
            status: 'PASS', scenario: historicalRed
          };
          await writeFile(join(output, 'r21-finpwa-historical-red.json'), serializeSafeEvidence(historicalRedEvidence));
          evidence.steps.push({ name: 'Historical pre-Z737 RED: exact pinned build bypasses completed FIN01 receipt',
            status: 'PASS', ...historicalRed });
          await control({ action: 'deployBuild', build: 'A' });

          const financialControlContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
          await financialControlContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
          await financialControlContext.route((url) => url.origin !== origin, (route) => route.abort());
          const financialControlPage = await financialControlContext.newPage();
          await financialControlPage.goto(origin + '/');
          await waitFor(() => financialControlPage.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
            'second tab fixture boot for active financial negative control');
          assert.equal(await financialControlPage.evaluate(() => globalThis.loyR3POSError), undefined);
          await financialControlPage.evaluate(() => globalThis.loyR3POS.openCajaForProbe());
          const financialControlSaleId = await financialControlPage.evaluate(() => globalThis.loyR3POS.seedOfflineExistingCartForProbe());
          await financialControlPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
          await financialControlPage.locator('#payment-modal').waitFor({ state: 'visible' });
          await control({ action: 'armRpcBarrier', name: 'pos_execute_financial_operation_v2', phase: 'before' });
          await confirmExactCash(financialControlPage);
          await waitFor(async () => (await control({ action: 'rpcBarrierState' })).held,
            'real FIN01 dispatch held at the disposable PostgreSQL bridge');
          const activeDispatch = await control({ action: 'rpcBarrierState' });
          assert.equal(activeDispatch.name, 'pos_execute_financial_operation_v2');
          assert.equal(activeDispatch.call.sqlDispatched, false);
          assert.equal(activeDispatch.call.saleId, financialControlSaleId);
          assert.equal(activeDispatch.call.operationType, 'sale.cashier_inventory');

          await control({ action: 'deployBuild', build: 'B' });
          const updateCheck = await page.evaluate(() => globalThis.loyR3POS.checkAdminUpdate());
          const controlUpdateCheck = await financialControlPage.evaluate(() => globalThis.loyR3POS.checkAdminUpdate());
          const buildBId = pwaBuildInfo.B.buildId;
          const assertWaitingBuildIdentity = (result, label) => {
            assert.equal(result.status, 'waiting', `${label} must report the installed candidate as waiting`);
            assert.equal(result.workerStatus, 'waiting', `${label} must identify the waiting worker state`);
            assert.equal(result.waitingBuildId, buildBId, `${label} must identify candidate B exactly`);
            assert.equal(result.publishedBuild?.buildId, buildBId, `${label} must verify published candidate B`);
            assert.equal(result.workerIdentityVerified, true, `${label} must verify the waiting worker identity`);
          };
          assertWaitingBuildIdentity(updateCheck, 'Caja tab update check');
          assertWaitingBuildIdentity(controlUpdateCheck, 'financial control tab update check');
          await waitFor(async () => (await financialControlPage.evaluate(() => globalThis.loyR3POS.readAdminUpdateState())).waitingBuildId === buildBId,
            'candidate B is waiting while actual FIN01 dispatch is active');
          const activeUpdate = await financialControlPage.evaluate(() => globalThis.loyR3POS.attemptPwaUpdateDuringRecovery());
          assert.deepEqual(activeUpdate, { blocked: true, code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
          const blockedState = await financialControlPage.evaluate(() => globalThis.loyR3POS.readAdminUpdateState());
          assert.equal(blockedState.runningBuildId, pwaBuildInfo.A.buildId);
          assert.equal(blockedState.waitingBuildId, buildBId);
          evidence.steps.push({ name: 'PWA negative control: active FIN01 dispatch blocks worker activation', status: 'PASS',
            activeRpc: activeDispatch.name, heldBeforeSql: activeDispatch.held && activeDispatch.call.sqlDispatched === false,
            runningBuildId: blockedState.runningBuildId, waitingBuildId: blockedState.waitingBuildId,
            blockedCode: activeUpdate.code, saleId: financialControlSaleId });

          await control({ action: 'releaseRpcBarrier' });
          await waitFor(() => callsFor('pos_execute_financial_operation_v2').some(call => call.sqlDispatched
            && (call.response?.success === true || call.response?.payload?.success === true)
            && call.saleId === financialControlSaleId),
          'active FIN01 negative-control dispatch completed');
          const financialControlEffects = JSON.parse(psql(['-c', `select jsonb_build_object(
            'sales',(select count(*) from pos_sales where id=${sqlQuote(financialControlSaleId)} and status='closed'),
            'payments',(select count(*) from pos_sale_payments where sale_id=${sqlQuote(financialControlSaleId)}),
            'cash',(select count(*) from pos_cash_movements where sale_id=${sqlQuote(financialControlSaleId)}),
            'inventory',(select count(*) from pos_inventory_movements where sale_id=${sqlQuote(financialControlSaleId)}))` ]));
          assert.deepEqual(financialControlEffects, { sales: 1, payments: 1, cash: 1, inventory: 1 });
          pwaFinancialControl = { saleId: financialControlSaleId, activeDispatch: true,
            updateBlocked: true, financialEffects: financialControlEffects };
          await financialControlContext.close();
          await page.close();
          page = await context.newPage();
          await page.goto(origin + '/pedidos-online');
          await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
            'same-context reopening on candidate B');
          assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
          await waitFor(async () => {
            const state = await page.evaluate(() => globalThis.loyR3POS.readAdminUpdateState());
            return state.runningBuildId === buildBId && state.controllerBuildId === buildBId
              && state.activeBuildId === buildBId && state.waitingBuildId === null;
          }, 'B controls the reopened application after normal worker activation');
          const reopened = await page.evaluate(() => globalThis.loyR3POS.readAdminUpdateState());
          const recoveredPending = await local();
          assert.ok(recoveredPending.active && recoveredPending.locked,
            `Build B must reopen with the blocked pending-receipt tab: ${JSON.stringify({
              active: recoveredPending.active,
              locked: recoveredPending.locked,
              actorOwnershipPresent: recoveredPending.actorOwnershipPresent
            })}`);
          assert.equal(recoveredPending.intentStatus, 'PENDING_RECEIPT');
          assert.equal(Boolean(recoveredPending.receipt), false);
          assert.deepEqual(readOriginalIdentity(), pwaOriginalIdentity);
          assert.deepEqual(effects(), before);
          await page.screenshot({ path: join(output, 'r21-finpwa-build-b-pending.png') });
          evidence.steps.push({ name: 'PWA A→B safe reopen: same Chromium context and durable pending FIN01', status: 'PASS',
            activeBuildId: reopened.activeBuildId, runningBuildId: reopened.runningBuildId,
            waitingBuildId: reopened.waitingBuildId, localDbRetained: true, originalIdentityRetained: true,
            sameRequestIdentityAfterUpgrade: true, identityCorrelation: pwaIdentityCorrelation,
            financialControl: pwaFinancialControl });

          // Exercise Build B's explicit Retry in the same Chromium context and
          // IndexedDB that safely reopened from A. Hold the POS mount preflight
          // so the button click is the first positive recovery read.
          let candidateMountPreflightHeld = false;
          let candidateAllowPositiveRemoteState = false;
          let candidateReceiptPendingAtRead = null;
          const candidateRetryRoute = async route => {
            let name = null;
            try { name = JSON.parse(route.request().postData() || '{}').name; } catch { /* leave request unchanged */ }
            if (!candidateAllowPositiveRemoteState && name === 'ecommerce_get_pos_conversion_state') {
              candidateMountPreflightHeld = true;
              await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({
                transportFailure: true,
                error: { code: 'QA_BUILD_B_MOUNT_PREFLIGHT_HELD', message: 'Candidate mount preflight held until the manual retry.' }
              }) });
              return;
            }
            if (candidateAllowPositiveRemoteState && name === 'pos_get_financial_operation_receipt_v2') {
              candidateReceiptPendingAtRead = await page.evaluate(async orderId => {
                const state = await globalThis.loyR3POS.readLegacyReview(orderId);
                return { active: state.active, intentStatus: state.intentStatus, receiptPayloadPresent: state.receiptPayloadPresent };
              }, id);
            }
            await route.continue();
          };
          await context.route(`${origin}/qa-rpc`, candidateRetryRoute);
          await page.goto(origin + '/');
          await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
            'candidate Build B same-profile retry boot');
          assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
          await waitFor(async () => {
            const state = await page.evaluate(() => globalThis.loyR3POS.readAdminUpdateState());
            return state.runningBuildId === pwaBuildInfo.B.buildId
              && state.controllerBuildId === pwaBuildInfo.B.buildId
              && state.activeBuildId === pwaBuildInfo.B.buildId;
          }, 'same Chromium profile is executing candidate Build B');
          await waitFor(() => page.getByRole('button', { name: 'Reintentar confirmación' }).isVisible(),
            'candidate Build B retry confirmation button');
          await waitFor(() => candidateMountPreflightHeld,
            'candidate Build B automatic mount preflight is held before manual retry');
          const candidatePending = await local();
          assert.ok(candidatePending.active && candidatePending.locked,
            `candidate pending retry state: ${JSON.stringify({
              active: candidatePending.active,
              locked: candidatePending.locked,
              actorOwnershipPresent: candidatePending.actorOwnershipPresent,
              intentStatus: candidatePending.intentStatus,
              saleStatus: candidatePending.saleStatus,
              projection: candidatePending.projection,
              receiptPayloadPresent: candidatePending.receiptPayloadPresent
            })}`);
          assert.equal(candidatePending.intentStatus, 'PENDING_RECEIPT');
          assert.equal(candidatePending.receiptPayloadPresent, false);
          assert.equal(candidatePending.saleStatus, 'closed');
          const candidateIdentityBefore = readOriginalIdentity();
          assert.deepEqual(candidateIdentityBefore, pwaOriginalIdentity,
            'candidate Build B must retain the exact SQL operation, request hash and idempotency key from A');
          const candidateReceiptReadsBefore = callsFor('pos_get_financial_operation_receipt_v2').length;
          const candidateRemoteStateCallsBefore = callsFor('ecommerce_get_pos_conversion_state').length;
          const candidateDispatchesBefore = callsFor('pos_execute_financial_operation_v2')
            .filter(call => call.ecommerceOrderId === oid).length;
          assert.equal(candidateDispatchesBefore, 1,
            'candidate Retry starts from the original single completed FIN01 dispatch');
          candidateAllowPositiveRemoteState = true;
          await page.getByRole('button', { name: 'Reintentar confirmación' }).click();
          try {
            await waitFor(async () => !(await local()).active,
              'candidate Build B Retry closes the original projected ecommerce tab');
          } catch (error) {
            const summarizeCall = call => ({
              sqlDispatched: call.sqlDispatched === true,
              transportResponseLost: call.transportResponseLost === true,
              success: call.response?.success ?? call.response?.payload?.success ?? null,
              status: call.response?.status ?? call.response?.payload?.status ?? null,
              conversionStatus: call.response?.conversionStatus ?? null,
              convertedSaleId: call.response?.convertedSaleId ?? null,
              code: call.response?.code ?? call.response?.error?.code ?? null,
              operationId: call.response?.operation?.operation_id
                ?? call.response?.payload?.cloudSyncEnvelope?.operation?.operation_id ?? null
            });
            const diagnosticState = await page.evaluate(async id => ({
              recovery: await globalThis.loyR3POS.readLegacyReview(id),
              pendingOperations: globalThis.loyR3POS.recoveryPendingLabels(),
              appError: globalThis.loyR3POSError?.message || null
            }), id);
            const bodyTail = (await page.locator('body').innerText().catch(() => '')).slice(-1200);
            await page.screenshot({ path: join(output, 'r21-finpwa-build-b-retry-timeout.png') });
            error.message += `; candidate diagnostic ${JSON.stringify({
              state: diagnosticState,
              remoteStateCalls: callsFor('ecommerce_get_pos_conversion_state')
                .slice(candidateRemoteStateCallsBefore).map(summarizeCall),
              receiptCalls: callsFor('pos_get_financial_operation_receipt_v2')
                .slice(candidateReceiptReadsBefore).map(summarizeCall),
              financialDispatches: callsFor('pos_execute_financial_operation_v2')
                .filter(call => call.ecommerceOrderId === oid).length,
              bodyTail
            })}`;
            throw error;
          }
          const candidateRemoteState = callsFor('ecommerce_get_pos_conversion_state').slice(candidateRemoteStateCallsBefore)
            .findLast(call => call.sqlDispatched === true && call.response?.conversionStatus === 'completed');
          assert.ok(candidateRemoteState, 'candidate Retry must observe the completed remote conversion');
          const candidateReceiptReadsAfter = callsFor('pos_get_financial_operation_receipt_v2').length;
          assert.ok(candidateReceiptReadsAfter > candidateReceiptReadsBefore,
            'candidate Retry must query the original FIN01 receipt');
          const candidateOriginalReceipt = callsFor('pos_get_financial_operation_receipt_v2')
            .slice(candidateReceiptReadsBefore)
            .findLast(call => call.sqlDispatched === true
              && call.response?.payload?.status === 'COMPLETED'
              && call.response.payload.result?.sale?.id === id
              && call.response.payload.result?.sale?.folio === pwaOriginalIdentity.folio);
          assert.ok(candidateOriginalReceipt, 'candidate Retry must read the original positive FIN01 receipt');
          assert.deepEqual(candidateReceiptPendingAtRead,
            { active: true, intentStatus: 'PENDING_RECEIPT', receiptPayloadPresent: false },
            'candidate Build B must query the receipt while the original tab is still protected and pending');
          const candidateReceiptOperationId = candidateOriginalReceipt.response.operation?.operation_id
            || candidateOriginalReceipt.response.payload.cloudSyncEnvelope?.operation?.operation_id
            || candidateOriginalReceipt.response.payload.result?.cloudSyncEnvelope?.operation?.operation_id || null;
          assert.equal(candidateReceiptOperationId, pwaOriginalIdentity.operationId,
            'candidate Retry must retain the original receipt operation identity');
          assert.equal(candidateOriginalReceipt.response.operation?.operation_type
            || candidateOriginalReceipt.response.payload.operation_type, 'sale.cashier_inventory');
          const candidateIdentityAfterRetry = readOriginalIdentity();
          assert.deepEqual(candidateIdentityAfterRetry, candidateIdentityBefore,
            'candidate Retry must retain the original SQL attempt, request hash and idempotency key');
          const candidateRecovered = await local();
          assert.equal(candidateRecovered.active, false);
          assert.equal(candidateRecovered.actorOwnershipPresent, false);
          assert.equal(candidateRecovered.commercialCount, 0);
          assert.equal(candidateRecovered.intentStatus, 'COMPLETED');
          assert.equal(candidateRecovered.saleStatus, 'closed');
          assert.ok(candidateRecovered.receipt);
          assert.equal(candidateRecovered.operationId, pwaOriginalIdentity.operationId);
          assert.equal(candidateRecovered.folio, pwaOriginalIdentity.folio);
          assert.equal(candidateRecovered.receiptContent,
            createHash('sha256').update(canonicalJsonV1(candidateOriginalReceipt.response.payload.result)).digest('hex'));
          assert.equal(callsFor('pos_execute_financial_operation_v2')
            .filter(call => call.ecommerceOrderId === oid).length, candidateDispatchesBefore);
          const candidateIdentityAfterProjection = readOriginalIdentity();
          assert.deepEqual(candidateIdentityAfterProjection, candidateIdentityBefore);
          assert.deepEqual(effects(), before);
          await context.unroute(`${origin}/qa-rpc`, candidateRetryRoute);
          await page.reload();
          await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
            'candidate Build B Retry durable reload');
          assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
          const candidateRetryAfterReload = await local();
          assert.equal(candidateRetryAfterReload.active, false);
          assert.equal(candidateRetryAfterReload.actorOwnershipPresent, false);
          assert.equal(candidateRetryAfterReload.commercialCount, 0);
          assert.equal(candidateRetryAfterReload.intentStatus, 'COMPLETED');
          assert.equal(candidateRetryAfterReload.folio, candidateRecovered.folio);
          assert.equal(candidateRetryAfterReload.operationId, candidateRecovered.operationId);
          const candidateIdentityAfterReload = readOriginalIdentity();
          assert.deepEqual(candidateIdentityAfterReload, candidateIdentityBefore);
          assert.deepEqual(effects(), before);
          assert.equal(callsFor('pos_execute_financial_operation_v2')
            .filter(call => call.ecommerceOrderId === oid).length, candidateDispatchesBefore);
          await page.screenshot({ path: join(output, 'r21-finpwa-build-b-retry-green.png') });
          evidence.retryConfirmationRecovery = {
            route: 'Reintentar confirmación', buildId: pwaBuildInfo.B.buildId,
            remoteCompleted: true, projectedLocalSale: true, receiptLocallyPending: true,
            mountPreflightIsolated: candidateMountPreflightHeld,
            receiptReadsBeforeRecovery: candidateReceiptReadsBefore,
            receiptReadsAfterRecovery: candidateReceiptReadsAfter,
            receiptPendingAtRead: candidateReceiptPendingAtRead,
            financialDispatches: candidateDispatchesBefore,
            receiptOperationId: candidateReceiptOperationId,
            requestIdentityValidBeforeRetry: true,
            sameRequestIdentityAfterRetry: true,
            sameRequestIdentityAfterReload: true,
            identityCorrelation: identityCorrelation(candidateIdentityBefore),
            saleId: candidateOriginalReceipt.response.payload.result.sale.id,
            receiptHash: candidateRetryAfterReload.receiptContent,
            durableAfterReload: candidateRetryAfterReload.intentStatus === 'COMPLETED',
            tabActiveAfterReload: candidateRetryAfterReload.active,
            actorOwnershipPresentAfterReload: candidateRetryAfterReload.actorOwnershipPresent,
            commercialCountAfterReload: candidateRetryAfterReload.commercialCount,
            folio: candidateRetryAfterReload.folio,
            operationId: candidateRetryAfterReload.operationId,
            originalIdentityRetained: true,
            originalIdentity: pwaOriginalIdentity,
            effectsIntact: true
          };
          evidence.steps.push({
            name: 'Candidate Build B Reintentar confirmación uses positive FIN01 receipt-only recovery',
            status: 'PASS', ...evidence.retryConfirmationRecovery
          });
          const receiptReadsBeforeBRecovery = candidateReceiptReadsBefore;
          const receiptReadsAfterBRecovery = candidateReceiptReadsAfter;
          assert.ok(receiptReadsAfterBRecovery > receiptReadsBeforeBRecovery,
            'Build B must read the original positive FIN01 receipt during UI recovery without another dispatch');
          const buildBRecovered = await local();
          assert.equal(buildBRecovered.active, false, 'Build B must remove the recovered local ecommerce tab');
          assert.equal(buildBRecovered.actorOwnershipPresent, false,
            'Build B must leave no operational ownership after receipt recovery');
          assert.equal(buildBRecovered.commercialCount, 0, 'Build B must leave zero local commercial checkout slots');
          assert.equal(buildBRecovered.intentStatus, 'COMPLETED');
          assert.equal(buildBRecovered.saleStatus, 'closed');
          assert.ok(buildBRecovered.receipt, 'Build B must durably retain the original FIN01 receipt');
          assert.equal(callsFor('pos_execute_financial_operation_v2')
            .filter(call => call.ecommerceOrderId === oid).length, 1,
          'Build B receipt recovery must not add another financial dispatch');
          pwaFinancialControl.receiptReadsBeforeBRecovery = receiptReadsBeforeBRecovery;
          pwaFinancialControl.receiptReadsAfterBRecovery = receiptReadsAfterBRecovery;
          await page.screenshot({ path: join(output, 'r21-finpwa-build-b-green.png') });
          await page.reload();
          await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
            'Build B full reload after receipt recovery');
          assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
          await waitFor(async () => !(await local()).active,
            'Build B reload preserves durable receipt closure and zero checkout slots');
          const afterRecoveryReload = await local();
          assert.equal(afterRecoveryReload.actorOwnershipPresent, false);
          assert.equal(afterRecoveryReload.commercialCount, 0);
          assert.equal(afterRecoveryReload.intentStatus, 'COMPLETED');
          assert.equal(afterRecoveryReload.saleStatus, 'closed');
          assert.ok(afterRecoveryReload.receipt);
          assert.deepEqual(readOriginalIdentity(), pwaOriginalIdentity);
          assert.deepEqual(effects(), before);
          assert.equal(callsFor('pos_execute_financial_operation_v2')
            .filter(call => call.ecommerceOrderId === oid).length, 1);
          await page.screenshot({ path: join(output, 'r21-finpwa-build-b-after-reload.png') });
          evidence.receiptRecovery = { route: 'Reintentar confirmación after safe reopen',
            receiptReadsBeforeRecovery: receiptReadsBeforeBRecovery, receiptReadsAfterRecovery: receiptReadsAfterBRecovery,
            financialDispatches: 1, remoteCompleted: true, durableAfterReload: true,
            activeAfterReload: afterRecoveryReload.active,
            actorOwnershipReleased: !afterRecoveryReload.actorOwnershipPresent,
            commercialCountAfterReload: afterRecoveryReload.commercialCount,
            intentStatusAfterReload: afterRecoveryReload.intentStatus,
            saleStatusAfterReload: afterRecoveryReload.saleStatus,
            receiptRetainedAfterReload: Boolean(afterRecoveryReload.receipt) };
        } else if (financialVerify) {
          await page.getByRole('button', { name: 'Verificar o recuperar FIN01' }).click();
          const receiptReadsBeforeVerify = callsFor('pos_get_financial_operation_receipt_v2').length;
          await page.getByRole('button', { name: 'Verificar intento original' }).click();
          await waitFor(async () => !(await local()).active, 'Verify FIN01 uses receipt-only recovery');
          const receiptReadsAfterVerify = callsFor('pos_get_financial_operation_receipt_v2').length;
          assert.ok(receiptReadsAfterVerify > receiptReadsBeforeVerify,
            'the candidate Verify FIN01 route must read the original FIN01 receipt');
          assert.equal(callsFor('pos_execute_financial_operation_v2').filter(call => call.ecommerceOrderId === oid).length, 1,
            'Verify FIN01 must recover the original receipt without another financial dispatch');
          assert.deepEqual(effects(), before);
          evidence.receiptRecovery = { route: 'Verificar FIN01', receiptReadsBeforeRecovery: receiptReadsBeforeVerify,
            receiptReadsAfterRecovery: receiptReadsAfterVerify, financialDispatches: 1, remoteCompleted: true };
          await page.screenshot({ path: join(output, 'r21-finverify-green.png') });
        } else {
          await page.getByRole('button', { name: 'Verificar o recuperar FIN01' }).click();
          await page.getByRole('button', { name: 'Verificar intento original' }).click();
          await waitFor(async () => !(await local()).active, 'receipt-only recovery completed');
        }
        const after = await local();
        assert.equal(after.operationId, before.operation);
        assert.equal(after.folio, before.folio);
        assert.ok(after.receipt);
        if (pwaRecovery) {
          assert.equal(after.durable, 'completed');
          assert.equal(after.saleStatus, 'closed');
          assert.equal(after.commercialCount, 0);
          assert.equal(after.actorOwnershipPresent, false);
        }
        const originalReceipt = callsFor('pos_get_financial_operation_receipt_v2').findLast(call =>
          call.response?.payload?.status === 'COMPLETED' && call.response.payload.result?.sale?.id === id);
        assert.ok(originalReceipt, 'the original completed FIN01 receipt was read');
        assert.equal(after.receiptContent, createHash('sha256').update(canonicalJsonV1(originalReceipt.response.payload.result)).digest('hex'));
        assert.deepEqual(effects(), before);
        assert.equal(rpcCalls.filter(call => call.name.startsWith('pos_execute_financial_operation') && call.ecommerceOrderId === oid).length, 1);
        await page.reload();
        await page.waitForFunction(() => Boolean(globalThis.loyR3POS));
        const reload = await local();
        assert.equal(reload.commercialCount, 0);
        assert.equal(reload.active, false);
        assert.equal(reload.actorOwnershipPresent, false);
        assert.equal(reload.operationId, before.operation);
        assert.equal(reload.folio, before.folio);
        assert.equal(reload.receipt, after.receipt);
        assert.equal(reload.receiptContent, after.receiptContent);
        if (pwaRecovery) {
          assert.equal(reload.durable, 'completed');
          assert.equal(reload.saleStatus, 'closed');
          assert.equal(reload.commercialCount, 0);
          assert.equal(reload.actorOwnershipPresent, false);
        }
        const replay = callFixtureRpcDirectly(rpc, { ...labAdminAuth, p_device_fingerprint: 'z737-terminal-b',
          p_security_token: 'z737-token-b', p_staff_session_token: 'z737-session-b', p_order_id: oid });
        assert.ok(replay.success && replay.idempotent && replay.financialOperationId === before.operation && replay.saleFolio === before.folio);
        if (pwaRecovery) assert.deepEqual(readOriginalIdentity(), pwaOriginalIdentity);
        let independent;
        if (pwaRecovery) {
          independent = pwaFinancialControl.financialEffects;
        } else {
          const independentId = await page.evaluate(() => globalThis.loyR3POS.seedOfflineExistingCartForProbe());
          assert.notEqual(independentId, id);
          await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
          await page.locator('#payment-modal').waitFor({ state: 'visible' });
          await page.getByRole('button', { name: 'Confirmar Pago' }).click();
          await waitFor(() => psql(['-c', `select count(*) from pos_sales where id=${sqlQuote(independentId)}`]) === '1', 'independent sale committed', 30000);
          independent = JSON.parse(psql(['-c', `select jsonb_build_object(
            'sales',(select count(*) from pos_sales where id=${sqlQuote(independentId)}),
            'payments',(select count(*) from pos_sale_payments where sale_id=${sqlQuote(independentId)}),
            'cash',(select count(*) from pos_cash_movements where sale_id=${sqlQuote(independentId)}),
            'inventory',(select count(*) from pos_inventory_movements where sale_id=${sqlQuote(independentId)}))`]));
        }
        assert.deepEqual(independent, { sales: 1, payments: 1, cash: 1, inventory: 1 });
        assert.deepEqual(effects(), before);
        assert.equal(rpcCalls.filter(call => call.name.startsWith('pos_execute_financial_operation') && call.ecommerceOrderId === oid).length, 1);
        evidence.steps.push({
          name: pwaRecovery ? 'FIN01 pending receipt recovery from Build B after safe reopen'
            : financialVerify ? 'FIN01 pending receipt recovery from Verificar FIN01'
              : 'FIN01 response lost before reconciliation by another terminal',
          status: 'PASS', route: pwaRecovery ? 'Build B POS UI recovery after safe reopen' : financialVerify ? 'verify FIN01' : 'verify FIN01',
          pending, before, after, reload, unavailable, contradictory, independent,
          ...(pwaRecovery ? { pwa: { builds: pwaBuildInfo, financialControl: pwaFinancialControl,
            originalIdentityBeforeAndAfter: pwaOriginalIdentity, projection: pwaProjectionEvidence,
            sameRequestIdentityAfterUpgrade: true, identityCorrelation: pwaIdentityCorrelation,
            recoveredOriginalOrderAfterSafeReopen: true } } : {})
        });
        break causalScenario;
      }
      if (project) await waitFor(async () => (await local()).projection === 'FAILED', 'projection interrupted');
      else if (ordinary === 'normal') await waitFor(async () => !(await local()).active, 'checkout removed');
      else await waitFor(async () => (await local()).status === 'confirmation_pending', 'legacy confirmation pending');
      const pending = await local();
      if (ordinary !== 'normal') assert.ok(pending.locked && pending.actorOwnershipPresent && pending.commercialCount === 1);
      assert.ok(pending.receipt);
      if (project) assert.equal(pending.saleStatus, 'open');
      if (expiredProjection || pendingProjection) await page.evaluate(({ id, kind }) => globalThis.loyR3POS.setRecoveryLeaseForProbe(id, kind), { id, kind: pendingProjection ? 'pending' : 'expired' });
      const before = effects();
      assert.ok(before.operation && before.folio);
      assert.equal(pending.operationId, before.operation);
      assert.deepEqual(before, { sales: 1, payments: 1, cash: 1, inventory: 1, stock: stock - 1,
        operation: before.operation, folio: before.folio });
      if (ordinary === 'retry') {
        await page.getByRole('button', { name: 'Ahora no', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        const receipt = page.getByRole('button', { name: 'Ahora no', exact: true });
        if (await receipt.isVisible()) await receipt.click();
        await page.getByRole('button', { name: 'Reintentar confirmación' }).click();
        await waitFor(async () => !(await local()).active, 'retry removed the presentation');
      } else if (!ordinary) {
        await waitFor(() => psql(['-c', `select fulfillment_hold_expires_at<=now() and pos_conversion_status='reserved'
          from ecommerce_orders where id=${uuid(oid)}`]) === 't', 'expired reserved hold', 20000);
        await page.goto(origin + '/pedidos-online');
        await page.waitForFunction(() => Boolean(globalThis.loyR3POS));
        assert.equal((await local()).commercialCount, 1);
        await page.getByRole('button', { name: new RegExp(`Abrir .* de LOY R3 ${orderCustomerFor('126')}`) }).click();
        await page.getByRole('button', { name: 'Conciliar venta existente' }).click();
        if (project) assert.equal((await local()).projection, pendingProjection ? 'PENDING' : 'FAILED', 'no background projection before reconciliation');
        if (lost) await control({ action: 'armTransportFailure', name: rpc, phase: 'after' });
        if (holdOps) await page.evaluate(() => { globalThis.__holdLegacyProjection = false; globalThis.__z737HoldProjection = true; });
        await page.getByRole('button', { name: 'Conciliar sin volver a cobrar' }).click();
        if (holdOps) {
          await page.waitForFunction(() => globalThis.__z737ProjectionHeld === true);
          const protection = await page.evaluate(() => globalThis.loyR3POS.readRecoveryOperationalProtection());
          let verifiedTransitions;
          try {
            assert.ok(protection.pendingLabels.includes('ecommerce.reconcile.finalize'), JSON.stringify(protection));
            assert.equal(protection.sessionCloseAllowed, false);
            assert.equal(protection.nextActorAllowed, false);
            assert.ok(protection.updateBlockReason);
            const logout = await page.evaluate(() => globalThis.loyR3POS.attemptAdminLogoutDuringRecovery());
            assert.equal(logout?.code, 'ACTOR_HANDOFF_PENDING_OPERATIONS');
            assert.equal((await page.evaluate(() => globalThis.loyR3POS.getActor())).status, 'granted');
            const switchOperator = await page.evaluate(() => globalThis.loyR3POS.attemptOperatorSwitchDuringRecovery());
            assert.deepEqual(switchOperator, { blocked: true, sameActor: true });
            const business = await page.evaluate(() => globalThis.loyR3POS.attemptBusinessSwitchDuringRecovery());
            assert.deepEqual(business, { blocked: true, sameDatabase: true });
            const update = await page.evaluate(() => globalThis.loyR3POS.attemptPwaUpdateDuringRecovery());
            assert.deepEqual(update, { blocked: true, code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
            verifiedTransitions = { logoutBlocked: logout?.code === 'ACTOR_HANDOFF_PENDING_OPERATIONS',
              operatorBlocked: switchOperator.blocked, businessBlocked: business.blocked, pwaBlocked: update.blocked };
            if (replaceLease) {
              const replacement = await page.evaluate(orderId => globalThis.loyR3POS.replaceRecoveryLeaseDuringProjection(orderId), id);
              assert.deepEqual(replacement, { rejected: true, leaseId: 'z737-replacement' });
            }
            if (replaceAttempt) await page.evaluate(orderId => globalThis.loyR3POS.replaceAttemptDuringProjection(orderId), id);
            if (loseAuthority) assert.equal(await page.evaluate(() => globalThis.loyR3POS.loseActorAuthorityDuringRecovery()), 'locked');
          } finally {
            await page.evaluate(() => { globalThis.__z737HoldProjection = false; globalThis.__z737ReleaseProjection(); });
          }
          evidence.steps.push({ name: 'operational protection during held projection', status: 'PASS', protection, verifiedTransitions });
        }
        if (replaceLease || replaceAttempt || loseAuthority) {
          await waitFor(async () => !(await page.evaluate(() => globalThis.loyR3POS.recoveryPendingLabels())).includes('ecommerce.reconcile.finalize'), 'stale projection owner released');
          const retained = await local();
          if (replaceLease) assert.equal(retained.leaseId, 'z737-replacement');
          if (replaceAttempt) assert.equal(retained.checkoutAttempt, 'z737-replacement-attempt');
          assert.ok(retained.active && retained.locked);
          assert.equal(retained.saleStatus, 'open');
          assert.deepEqual(effects(), before);
          assert.equal(rpcCalls.filter(call => call.name.startsWith('pos_execute_financial_operation') && call.ecommerceOrderId === oid).length, 1);
          evidence.steps.push({ name: replaceLease ? 'replaced lease survives stale projection owner'
            : replaceAttempt ? 'replaced attempt rejects stale projection owner' : 'lost authority rejects stale projection owner', status: 'PASS', retained, before });
          break causalScenario;
        }
        await waitFor(() => callsFor(rpc).at(-1)?.response?.success, 'positive reconciliation');
        assert.equal(Boolean(callsFor(rpc).at(-1).transportResponseLost), lost);
        assert.equal(callsFor(rpc).at(-1).response.financialOperationId, pending.operationId);
        await page.getByRole('button', { name: 'Conciliar venta existente' }).waitFor({ state: 'detached' });
        if (!lost) await waitFor(async () => !(await local()).active, 'inbox removed the local review');
        if (holdOps) {
          const released = await page.evaluate(() => globalThis.loyR3POS.readRecoveryOperationalProtection());
          assert.ok(!released.pendingLabels.includes('ecommerce.reconcile.finalize'));
          assert.equal(released.updateBlockReason, null);
          evidence.steps.push({ name: 'operational protection released after recovery', status: 'PASS', released });
        }
      }
      const after = await local();
      if (lost) assert.ok(after.active && after.locked && after.commercialCount === 1);
      if (leaseProbe) {
        assert.ok(lost);
        await page.evaluate(({ id, kind }) => globalThis.loyR3POS.setRecoveryLeaseForProbe(id, kind), { id, kind: leaseProbe });
      }
      assert.equal(psql(['-c', `select pos_conversion_status,stock_reservation_status from ecommerce_orders where id=${uuid(oid)}`]), 'completed|consumed');
      assert.deepEqual(effects(), before);
      await page.goto(origin + '/');
      await page.waitForFunction(() => Boolean(globalThis.loyR3POS));
      if (['active', 'invalid'].includes(leaseProbe)) {
        const retained = await local();
        assert.ok(retained.active && retained.locked && retained.commercialCount === 1);
        assert.equal(retained.leaseId, 'z737-owner');
        if (leaseProbe === 'invalid') assert.equal(retained.leaseUntil, 'invalid');
        assert.deepEqual(effects(), before);
        assert.equal(rpcCalls.filter(call => call.name.startsWith('pos_execute_financial_operation') && call.ecommerceOrderId === oid).length, 1);
        evidence.steps.push({ name: 'active or malformed lease remains protected', status: 'PASS', leaseProbe, before, retained });
        break causalScenario;
      }
      await waitFor(async () => !(await local()).active, 'reconciled presentation removed on reload');
      const reload = await local();
      for (const state of lost ? [reload] : [after, reload]) {
        assert.equal(state.active, false);
        assert.equal(state.actorOwnershipPresent, false);
        assert.equal(state.commercialCount, 0);
        assert.equal(state.durable, 'completed');
        assert.equal(state.projection, 'APPLIED');
        assert.equal(state.saleStatus, 'closed');
        assert.equal(state.folio, before.folio);
        assert.equal(state.operationId, before.operation);
        assert.equal(state.receipt, pending.receipt);
      }
      if (!ordinary) {
        const replay = callFixtureRpcDirectly(rpc, { ...labAdminAuth, p_order_id: oid });
        assert.ok(replay.success && replay.idempotent && replay.saleFolio === before.folio && replay.financialOperationId === before.operation);
      }
      assert.equal(rpcCalls.filter(call => call.name.startsWith('pos_execute_financial_operation') && call.ecommerceOrderId === oid).length, 1);
      assert.notEqual(await page.evaluate(() => globalThis.loyR3POS.seedOfflineExistingCartForProbe()), id);
      assert.deepEqual(effects(), before);
      evidence.steps.push({ name: 'R2.1 legacy completion', status: 'PASS', variant, before, pending, after, reload });
      break causalScenario;
    }
    if (dynamicChunkFailureOnly) {
      await runDynamicChunkFailureProbe();
      break causalScenario;
    }
    if (freeLocalCashOnly) {
      await runFreeLocalCashBeforeCapacityProbe();
      await runFreeLocalCredentialDispatchRaceProbe();
      // This dedicated probe uses its own browser context and ends after the
      // closed-Caja/cupo path. The legacy full checkout workflow is opt-in.
      if (process.env.ECOM_FREE_LOCAL_FULL_CHECKOUT !== 'true') break causalScenario;
      const orderId = orderIdFor('4');
      const saleId = 'ecom-' + orderId;
      const readLocal = () => page.evaluate(([id, product]) => globalThis.loyR3POS.readLocalSaleEffects(id, product),
        [saleId, 'loy-r3-product-sale']);
      const remoteSaleId = () => psql(['-c', `select coalesce(converted_sale_id,'') from public.ecommerce_orders where id=${uuid(orderId)}`]);

      const beforeExpiry = await readLocal();
      const expiredId = orderIdFor('1');
      const checkout = await clickPrepare(page, '121');
      const expiry = psql(['-c', `update public.ecommerce_orders set pos_claim_expires_at=now()+interval '12 seconds'
        where id=${uuid(expiredId)} and pos_conversion_status='idle' returning pos_claim_expires_at`]);
      assert.ok(expiry);
      await checkout.click();
      await page.locator('#payment-modal').waitFor({ state: 'visible' });
      await waitFor(() => psql(['-c', `select (pos_claim_expires_at <= now())::text
        from public.ecommerce_orders where id=${uuid(expiredId)}`]) === 'true', 'original claim expires');
      await page.reload();
      await page.getByRole('button', { name: 'Cancelar intento vencido' }).click();
      await page.getByRole('button', { name: 'Cancelar intento', exact: true }).click();
      await waitFor(() => psql(['-c', `select pos_conversion_status || ':' || pos_draft_status
        from public.ecommerce_orders where id=${uuid(expiredId)}`]) === 'idle:released',
        'expired reservation cancelled and the draft released through the original attempt');
      assert.deepEqual(await readLocal(), beforeExpiry);
      evidence.steps.push({ name: 'Free Local expired original claim can be cancelled without financial effects', status: 'PASS' });

      await openPayment(page, '124');
      const before = await readLocal();
      const original = (await readUiEvidence()).activeOrder;
      assert.deepEqual(before, { sales: [], cash: [], cashSales: [], inventoryEvents: 0, stock: 17, intents: 0 });
      assert.equal(remoteSaleId(), '');
      await confirmExactCash(page);
      await page.getByRole('dialog', { name: 'Abrir caja antes de cobrar' }).waitFor({ state: 'visible' });
      await page.reload();
      const resume = page.getByRole('button', { name: 'Reanudar cobro' });
      await resume.click();
      await page.locator('#payment-modal').waitFor({ state: 'visible' });
      assert.equal((await readUiEvidence()).activeOrder.checkoutAttemptId, original.checkoutAttemptId);
      assert.deepEqual(await readLocal(), before);

      await confirmExactCash(page);
      await openZeroCashAndReturn(page);
      const resumed = (await readUiEvidence()).activeOrder;
      assert.equal(resumed.checkoutAttemptId, original.checkoutAttemptId);
      assert.equal(resumed.ecommerceOrderId, orderId);
      const opened = await readLocal();
      assert.equal(opened.cash.length, 1);
      assert.equal(opened.cash[0].opening, 0);
      assert.deepEqual({ ...opened, cash: [] }, before);
      assert.equal(remoteSaleId(), '');
      await page.getByLabel('Ofrecer comprobante como imagen al terminar').uncheck();
      const completionRpc = 'ecommerce_confirm_free_local_sale_v1';
      const firstCompletionIndex = callsFor(completionRpc).length;
      // The completed local sale must survive a failed request to the Store.
      // Stop this request before SQL so recovery must perform the first link,
      // not merely observe a link that the original request already created.
      await control({ action: 'armTransportFailure', name: completionRpc, phase: 'before' });
      await confirmExactCash(page);
      await waitFor(async () => (await readLocal()).sales.length === 1, 'one completed local sale');
      const sold = await readLocal();
      assert.equal(sold.sales[0].id, saleId);
      assert.equal(sold.sales[0].ecommerceOrderId, orderId);
      assert.equal(Number(sold.sales[0].total), 10);
      assert.deepEqual(sold.cashSales, [{ amount: 10, saleId }]);
      assert.equal(sold.inventoryEvents, 1);
      assert.equal(sold.stock, before.stock - 1);
      assert.equal(sold.intents, 0);
      assert.equal(sold.cash.length, 1);
      await waitFor(() => callsFor(completionRpc)[firstCompletionIndex]?.sqlDispatched === false,
        'Store completion request lost after the local sale');
      const retry = page.getByRole('button', { name: 'Reintentar confirmación' });
      await retry.waitFor({ state: 'visible' });
      assert.equal(remoteSaleId(), '');
      const receiptId = await page.evaluate((id) => globalThis.loyR3POS.getLocalSaleReceiptId(id), saleId);
      assert.ok(receiptId);
      const replayConfirmation = exerciseFreeLocalConfirmationEvidence(orderId, receiptId);
      evidence.steps.push({ name: 'Free Local opens with zero after reload, returns to the same attempt and charges exactly once',
        status: 'PASS', before, opened, sold });
      evidence.steps.push({ name: 'Free Local sale is durable before Store reconciliation', status: 'PASS', sold });

      const retryIndex = callsFor(completionRpc).length;
      await page.reload();
      await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)), 'fixture reboot');
      assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
      assert.deepEqual(await readLocal(), sold, 'reload must preserve the original sale, cash and inventory effects');
      await page.goto(`${origin}/pedidos-online?order=${orderId}`);
      await page.getByRole('button', { name: 'Recuperar confirmación local' }).click();
      await waitFor(() => new URL(page.url()).pathname === '/', 'original Local sale reopened for confirmation from Store');
      assert.equal(await page.locator('#payment-modal').count(), 0);

      await waitFor(async () => callsFor(completionRpc).length > retryIndex
        || (await retry.isVisible() && await retry.isEnabled()), 'recovery available after reload');
      if (callsFor(completionRpc).length === retryIndex) await retry.click();
      await waitFor(() => {
        const call = callsFor(completionRpc)[retryIndex];
        return call?.response || call?.error;
      }, 'Store confirmation reply after reload');
      const completion = callsFor(completionRpc)[retryIndex];
      assert.deepEqual(await readLocal(), sold, 'retry must not charge or apply stock again');
      evidence.steps.push({ name: 'Free Local retry after reload preserves the only sale and its effects', status: 'PASS' });

      assert.equal(remoteSaleId(), saleId,
        `Free Local Store must link the committed sale; completion returned ${completion.response?.code || completion.error?.message || 'success'}`);
      await waitFor(async () => await page.evaluate((id) => !globalThis.loyR3POS.getOrder(id), saleId),
        'completed Free Local draft removed locally');
      assert.deepEqual(await readLocal(), sold);
      assert.deepEqual(replayConfirmation(), { ...completion.response, changed: false, idempotent: true });
      evidence.steps.push({ name: 'Free Local links the original sale after transport loss and reload', status: 'PASS' });
      await page.goto(`${origin}/pedidos-online?order=${orderId}`);
      await page.getByText('Venta convertida', { exact: true }).first().waitFor();
      const secondContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      await secondContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
      await secondContext.route((url) => url.origin !== origin, (route) => route.abort());
      page = await secondContext.newPage();
      const secondOrderId = orderIdFor('5');
      const secondSaleId = 'ecom-' + secondOrderId;
      const readSecond = () => page.evaluate(([id, product]) => globalThis.loyR3POS.readLocalSaleEffects(id, product),
        [secondSaleId, 'loy-r3-product-pending']);
      await openPayment(page, '125');
      await confirmExactCash(page);
      await openZeroCashAndReturn(page);
      const beforeSecond = await readSecond();
      await page.getByLabel('Ofrecer comprobante como imagen al terminar').uncheck();
      const secondIndex = callsFor(completionRpc).length;
      await control({ action: 'armTransportFailure', name: completionRpc, phase: 'after' });
      await confirmExactCash(page);
      await waitFor(() => callsFor(completionRpc)[secondIndex]?.response?.convertedSaleId === secondSaleId,
        'second link committed before response loss');
      await page.getByRole('button', { name: 'Reintentar confirmación' }).waitFor();
      const second = await readSecond();
      assert.equal(second.cashSales.filter(row => row.saleId === secondSaleId && row.amount === 10).length, 1);
      assert.deepEqual(second.sales.map(sale => ({ ...sale, total: Number(sale.total) })),
        [{ id: secondSaleId, total: 10, ecommerceOrderId: secondOrderId }]);
      assert.equal(second.inventoryEvents, 1);
      assert.equal(second.stock, beforeSecond.stock - 1);
      assert.equal(second.intents, 0);
      await page.goto(`${origin}/pedidos-online?order=${secondOrderId}`);
      const recovery = page.getByRole('button', { name: 'Recuperar confirmación local' });
      await recovery.click();
      await waitFor(async () => recovery.isEnabled(), 'linked sale acknowledged after reload');
      await page.getByText('Venta convertida', { exact: true }).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Reintentar confirmación' }).count(), 0);
      assert.equal(await page.locator('#payment-modal').count(), 0);
      assert.equal(callsFor(completionRpc).length, secondIndex + 1);
      assert.deepEqual(await readSecond(), second);
      assert.equal(psql(['-c', `select status from public.ecommerce_orders where id=${uuid(secondOrderId)}`]), 'converted_to_sale');
      const collectionOrders = [];
      for (const { suffix, method, stage, action, product } of [
        { suffix: '2', method: 'pickup', stage: 'ready', action: 'Cobrar en Punto de Venta', product: 'loy-r3-product-escape' },
        { suffix: '3', method: 'delivery', stage: 'ready', action: 'Preparar en Punto de Venta', product: 'loy-r3-product-reload' },
        { suffix: '6', method: 'delivery', stage: 'out_for_delivery', action: 'Cobrar en Punto de Venta', product: 'loy-r3-product-finalize' }
      ]) {
        const collectionContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
        await collectionContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }));
        await collectionContext.route((url) => url.origin !== origin, (route) => route.abort());
        try {
          const collectionPage = await collectionContext.newPage();
          const id = orderIdFor(suffix);
          const localSaleId = 'ecom-' + id;
          const readCollection = () => collectionPage.evaluate(([sale, item]) =>
            globalThis.loyR3POS.readLocalSaleEffects(sale, item), [localSaleId, product]);
          await collectionPage.goto(`${origin}/pedidos-online`);
          await openPayment(collectionPage, `12${suffix}`, { collectionStage: { method, stage, action } });
          await confirmExactCash(collectionPage);
          await openZeroCashAndReturn(collectionPage);
          const initial = await readCollection();
          assert.equal(initial.sales.length, 0);
          assert.equal(initial.cashSales.length, 0);
          assert.equal(initial.inventoryEvents, 0);
          const index = callsFor(completionRpc).length;
          await collectionPage.getByLabel('Ofrecer comprobante como imagen al terminar').uncheck();
          await confirmExactCash(collectionPage);
          await waitFor(() => callsFor(completionRpc)[index]?.response || callsFor(completionRpc)[index]?.error,
            `Free Local ${method}/${stage} confirmation response`);
          const completion = callsFor(completionRpc)[index];
          assert.equal(completion.response?.convertedSaleId, localSaleId,
            `Free Local ${method}/${stage} must link the same sale, got ${completion.response?.code || completion.error?.message}`);
          const local = await readCollection();
          assert.deepEqual(local.sales.map(sale => ({ ...sale, total: Number(sale.total) })),
            [{ id: localSaleId, total: 10, ecommerceOrderId: id }]);
          assert.deepEqual(local.cashSales, [{ amount: 10, saleId: localSaleId }]);
          assert.equal(local.inventoryEvents, 1);
          assert.equal(local.stock, initial.stock - 1);
          assert.equal(local.intents, 0);
          assert.equal(psql(['-c', `select status || ':' || fulfillment_status from public.ecommerce_orders where id=${uuid(id)}`]),
            `converted_to_sale:${stage}`, 'payment must not advance fulfillment automatically');
          const retryPayload = JSON.parse(psql(['-c', `select jsonb_build_object('p_order_id',order_id,
            'p_claim_token',claim_token,'p_draft_id',draft_id,'p_attempt_id',attempt_id,'p_sale_id',sale_id,
            'p_conversion_key',conversion_key,'p_local_receipt_id',local_receipt_id)::text
            from private.ecommerce_free_local_confirmations where order_id=${uuid(id)}`]));
          assert.deepEqual(callFixtureRpcDirectly(completionRpc, { ...labAdminAuth, ...retryPayload }), {
            ...completion.response, changed: false, idempotent: true
          });
          assert.deepEqual(await readCollection(), local);
          await collectionPage.goto(`${origin}/pedidos-online?order=${id}`);
          await collectionPage.getByText('Venta convertida', { exact: true }).first().waitFor();
          assert.equal(await collectionPage.locator('#payment-modal').count(), 0);
          // Complete fulfillment through the authorized Store RPC, without another POS charge.
          const finish = stage === 'ready' && method === 'delivery' ? ['out_for_delivery', 'completed'] : ['completed'];
          for (const transition of finish) {
            const version = Number(psql(['-c', `select fulfillment_version from public.ecommerce_orders where id=${uuid(id)}`]));
            const result = callFixtureRpcDirectly('ecommerce_admin_update_order_fulfillment', {
              ...labAdminAuth, p_order_id: id, p_transition: transition, p_expected_version: version,
              p_idempotency_key: `free-local-collection-${suffix}-${transition}`, p_public_message: null
            });
            assert.equal(result.success, true, `Free Local ${method}/${stage} must permit ${transition} after linkage, got ${result.code}`);
          }
          assert.equal(psql(['-c', `select fulfillment_status from public.ecommerce_orders where id=${uuid(id)}`]), 'completed');
          assert.deepEqual(callFixtureRpcDirectly(completionRpc, { ...labAdminAuth, ...retryPayload }), {
            ...completion.response, changed: false, idempotent: true
          });
          assert.deepEqual(await readCollection(), local);
          collectionOrders.push(id);
          evidence.steps.push({ name: `Free Local ${method}/${stage}: one sale, one cash income, one stock deduction and one commercial link`,
            status: 'PASS', before: initial, sold: local });
        } finally {
          await collectionContext.close();
        }
      }
      for (const id of [orderId, secondOrderId, ...collectionOrders]) {
        const linkedSale = sqlQuote('ecom-' + id);
        assert.deepEqual(JSON.parse(psql(['-c', `select jsonb_build_object(
          'confirmations',(select count(*) from private.ecommerce_free_local_confirmations where order_id=${uuid(id)} and confirmed_at is not null),
          'events',(select count(*) from public.ecommerce_order_events where order_id=${uuid(id)} and event_type='order_converted_to_pos_sale'),
          'sales',(select count(*) from public.pos_sales where id=${linkedSale}),
          'cash',(select count(*) from public.pos_cash_movements where sale_id=${linkedSale}),
          'inventory',(select count(*) from public.pos_inventory_movements where sale_id=${linkedSale}),
          'fin01',(select count(*) from public.pos_financial_operations where canonical_request #>> '{sale,id}'=${linkedSale}))::text`])),
        { confirmations: 1, events: 1, sales: 0, cash: 0, inventory: 0, fin01: 0 });
      }
      evidence.steps.push({ name: 'Free Local acknowledges the committed link after response loss', status: 'PASS', before: beforeSecond, sold: second });

      break causalScenario;
    }
    if (cloudAuthorityOnly) {
      await exerciseAdministrativeReleaseRace();
      const initialCommercialCount = await page.evaluate(() => globalThis.loyR3POS.setSingleCommercialOrderMode());
      assert.equal(initialCommercialCount, 0,
        'the synthetic Cloud checkout starts without a commercial cart consuming the single-order allowance');
      const readTurn = () => JSON.parse(psql(['-c', `select jsonb_build_object(
        'count', count(*),'openingAmount', sum(opening_amount))::text
        from public.pos_cash_sessions where device_id='00000000-0000-0000-0000-00000000000a' and status='open'`]));
      assert.equal(readTurn().count, 0);
      const orderId = orderIdFor('4'), saleId = 'ecom-' + orderId;
      const alternateOrderId = 'ef000000-0000-4000-8000-000000000159';
      createCloudPreparationProbeOrder(alternateOrderId, 'LOY R4 credencial alterno',
        'ef000000-0000-4000-8000-000000000169');
      const readEffects = () => JSON.parse(psql(['-c', `select jsonb_build_object(
        'order',(select jsonb_build_object('generation',pos_financial_review_generation,'state',pos_financial_review->>'state',
          'financialKey',pos_financial_review->>'financialKey','requestHash',pos_financial_review->>'requestHash',
          'convertedSaleId',converted_sale_id,'conversionStatus',pos_conversion_status) from public.ecommerce_orders where id=${uuid(orderId)}),
        'sales',(select count(*) from public.pos_sales where id=${sqlQuote(saleId)}),
        'payments',(select count(*) from public.pos_sale_payments where sale_id=${sqlQuote(saleId)}),
        'cash',(select count(*) from public.pos_cash_movements where sale_id=${sqlQuote(saleId)}),
        'cashAmount',(select sum(amount) from public.pos_cash_movements where sale_id=${sqlQuote(saleId)}),
        'discountTotal',(select coalesce(sum(discount_total),0) from public.pos_sales where id=${sqlQuote(saleId)}),
        'stock',(select stock from public.pos_products where id='loy-r3-product-sale'),
        'committed',(select committed_stock from public.pos_products where id='loy-r3-product-sale'),
        'otherReservations',(select coalesce(jsonb_agg(to_jsonb(r) order by r.order_id),'[]'::jsonb)
          from public.ecommerce_order_inventory_reservations r
          where r.order_id in (${uuid(orderIdFor('7'))},${uuid(orderIdFor('8'))},${uuid(orderIdFor('9'))})),
        'inventory',(select count(*) from public.pos_inventory_movements where sale_id=${sqlQuote(saleId)}),
        'fin01',(select count(*) from public.pos_financial_operations where idempotency_key like ${sqlQuote('ecommerce:'+orderId+':%')}),
        'folio',(select folio from public.pos_sales where id=${sqlQuote(saleId)}),
        'reservation',(select status from public.ecommerce_order_inventory_reservations where order_id=${uuid(orderId)}),
        'consumed',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id=${uuid(orderId)} and transition='consumed'))::text`]));
      const readPreparationIdentity = () => JSON.parse(psql(['-c', `select jsonb_build_object(
        'generation',o.pos_financial_review_generation,'attemptId',o.pos_conversion_attempt_id,
        'claimToken',o.pos_claim_token,'draftId',o.pos_draft_id,
        'reservedSaleId',o.pos_conversion_sale_id,'conversionKey',o.pos_conversion_key,
        'reservations',(select jsonb_agg(jsonb_build_object('id',r.id,'status',r.status,'quantity',r.quantity) order by r.id)
          from public.ecommerce_order_inventory_reservations r where r.order_id=o.id))::text
        from public.ecommerce_orders o where o.id=${uuid(orderId)}`]));
      const localDeviceRef = await page.evaluate(() => localStorage.getItem('lanzo_device_id'));
      const remoteDeviceRef = psql(['-c', `select a->>'device_id'
        from private.validate_pos_sync_context(${quoteAuth(labAdminAuth).join(',')}) a`]);
      assert.equal(localDeviceRef, labAdminAuth.p_device_fingerprint,
        'the browser ActorRuntime must use the durable synthetic fingerprint');
      assert.match(remoteDeviceRef, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      assert.notEqual(localDeviceRef, remoteDeviceRef,
        'the backend UUID must be distinct from the fingerprint and resolved by real SQL credentials');
      const pseudonym = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
      evidence.deviceBinding = {
        localRefHash: pseudonym(localDeviceRef),
        authorityRefHash: pseudonym(remoteDeviceRef),
        distinct: true,
        sameDeviceValidatedBy: 'private.validate_pos_sync_context'
      };

      const onlineOrderAction = page.getByRole('button', { name: /Abrir .* de LOY R3 sale/ });
      await onlineOrderAction.click();
      await page.getByRole('dialog').waitFor({ state: 'visible' });
      const acceptOnlineOrder = page.getByRole('button', { name: 'Aceptar pedido' });
      const prepareOnlineOrder = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
      await waitFor(async () => await acceptOnlineOrder.count() > 0 || await prepareOnlineOrder.count() > 0,
        'Cloud order action becomes available');
      if (await acceptOnlineOrder.count()) {
        await acceptOnlineOrder.click();
        await page.getByRole('button', { name: 'Confirmar aceptación' }).click();
        await prepareOnlineOrder.waitFor({ state: 'visible' });
      }

      const beforeCajaGate = readEffects();
      const beforeCajaIdentity = readPreparationIdentity();
      const beforeCredentialDelay = readPreparationEffects(orderId);
      const prepareRpcName = 'ecommerce_prepare_pos_cloud_authority_v2';
      const prepareCountBefore = callsFor(prepareRpcName).length;
      const claimCountBefore = callsFor('ecommerce_admin_claim_pos_draft').length;
      await installPreparationTrace(page, orderId);
      await prepareOnlineOrder.click();
      const cajaPrompt = page.getByRole('dialog', { name: 'Abre Caja para continuar' });
      await cajaPrompt.waitFor({ state: 'visible' });
      assert.equal(await cajaPrompt.getByText(
        'Necesitas una Caja abierta en esta terminal para pasar este pedido al Punto de Venta. El pedido seguirá en la bandeja si decides no abrirla ahora.'
      ).count(), 1);
      assert.equal(callsFor(prepareRpcName).length, prepareCountBefore,
        'closed Caja must be checked before any Cloud preparation mutation');
      assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimCountBefore,
        'closed Caja must not dispatch a Local claim');
      await cajaPrompt.getByRole('button', { name: 'Ahora no' }).click();
      await cajaPrompt.waitFor({ state: 'detached' });
      assert.deepEqual(readPreparationIdentity(), beforeCajaIdentity);
      assert.deepEqual(readEffects(), beforeCajaGate);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()),
        'Preparar en Punto de Venta', 'focus returns to the preparation button after cancel');

      await prepareOnlineOrder.click();
      const escapePrompt = page.getByRole('dialog', { name: 'Abre Caja para continuar' });
      await escapePrompt.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await escapePrompt.waitFor({ state: 'detached' });
      assert.equal(callsFor(prepareRpcName).length, prepareCountBefore,
        'Escape must cancel without creating a Cloud attempt');
      assert.deepEqual(readPreparationIdentity(), beforeCajaIdentity);

      assert.equal(await page.evaluate(() => globalThis.loyR3POS.openCajaForProbe()), true,
        'Cloud race opens Caja through the existing cash repository before pressing Prepare');
      assert.equal(readTurn().count, 1, 'the Cloud race begins with a verified open Caja in this station');
      await armCredentialDispatchBarrier(page, prepareRpcName);
      await prepareOnlineOrder.click();
      await waitFor(async () => (await credentialDispatchBarrierState(page)).held,
        'Cloud credentials resolved and held immediately before preparation dispatch');
      const heldCloudDispatch = await credentialDispatchBarrierState(page);
      assert.deepEqual(heldCloudDispatch.call, { rpcName: prepareRpcName, orderId });
      assert.equal(callsFor(prepareRpcName).length, prepareCountBefore,
        'the Cloud mutation is not on the network while credential resolution is held');
      const closeCloudTarget = page.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' });
      if (await closeCloudTarget.count()) await closeCloudTarget.click();
      await openAcceptedDiagnosticOrder(page, 'LOY R4 credencial alterno');
      const alternateSelected = await page.evaluate((id) =>
        globalThis.loyR3POS.readPrepareProbeState(id).then(state => state.selectedEcommerceOrderMatchesTarget), alternateOrderId);
      assert.equal(alternateSelected, true, 'Cloud inbox selection must change before delayed credentials are released');
      assert.equal(readTurn().count, 1, 'the Caja remains open while the dispatch waits');
      assert.equal(await releaseCredentialDispatchBarrier(page), true);
      await waitFor(async () => (await readPreparationTrace(page)).events.some(event => event.stage === 'prepare_result'),
        'stale Cloud prepare continuation resolves after selection change');
      assert.equal(callsFor(prepareRpcName).length, prepareCountBefore,
        'the stale Cloud continuation must not reach the v2 preparation RPC');
      assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, claimCountBefore,
        'Cloud preparation must not fall back to a Local claim');
      assert.deepEqual(readPreparationIdentity(), beforeCajaIdentity,
        'stale Cloud continuation must preserve the pre-preparation identity');
      assert.deepEqual(readEffects(), beforeCajaGate,
        'stale Cloud continuation must preserve the server order and financial state');
      assert.deepEqual(readPreparationEffects(orderId), beforeCredentialDelay,
        'stale Cloud continuation must not add a generation, reservation or other order effects');
      const prepareReadCountBeforeCommit = callsFor('ecommerce_get_pos_cloud_preparation_v2').length;
      const closeCloudAlternate = page.locator('.ecommerce-order-detail__header').getByRole('button', { name: 'Cerrar detalle' });
      if (await closeCloudAlternate.count()) await closeCloudAlternate.click();
      await openAcceptedDiagnosticOrder(page, 'LOY R3 sale');
      const currentCloudPrepare = page.getByRole('button', { name: /^(Cobrar en Punto de Venta|Preparar en Punto de Venta|Continuar preparación)$/ });
      await control({ action: 'armTransportFailure', name: prepareRpcName, phase: 'after' });
      await currentCloudPrepare.click();
      await waitFor(() => callsFor(prepareRpcName).length === prepareCountBefore + 1
        && callsFor(prepareRpcName).at(-1)?.response?.success === true
        && callsFor(prepareRpcName).at(-1)?.transportResponseLost === true,
      'Cloud preparation committed before the browser lost its reply', 30000);
      const lostPreparationCall = callsFor(prepareRpcName).at(-1);
      assert.equal(lostPreparationCall.sqlDispatched, true);
      const committedIdentity = readPreparationIdentity();
      assert.ok(committedIdentity.generation);
      assert.ok(committedIdentity.attemptId);
      assert.ok(committedIdentity.claimToken);
      const committedEffects = readEffects();
      assert.equal(committedEffects.order.state, 'cloud_preparing');
      assert.equal(committedEffects.reservation, 'reserved');
      assert.equal(callsFor('ecommerce_get_pos_cloud_preparation_v2').length, prepareReadCountBeforeCommit + 1);
      for (const field of ['sales', 'payments', 'cash', 'inventory', 'fin01', 'consumed']) {
        assert.equal(Number(committedEffects[field]), 0, field);
      }
      assert.equal(Number(committedEffects.discountTotal), 0);
      assert.equal(committedEffects.stock, beforeCajaGate.stock);
      assert.equal(committedEffects.committed, beforeCajaGate.committed);
      assert.equal(committedIdentity.reservations.length, beforeCajaIdentity.reservations.length);
      assert.equal(await page.evaluate(id => globalThis.loyR3POS.readOrderEvidence(`ecom-${id}`)
        .then(e => Boolean(e.active || e.durable)), orderId), false,
      'the client must not have stored an identity before the response was lost');

      await page.reload();
      await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
        'fixture reload after lost Cloud preparation response');
      assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
      assert.equal(await page.evaluate(id => globalThis.loyR3POS.readOrderEvidence(`ecom-${id}`)
        .then(e => Boolean(e.active || e.durable)), orderId), false,
      'reload must begin without a client-side claim token or generation');
      const readCountBeforeRecovery = callsFor('ecommerce_get_pos_cloud_preparation_v2').length;
      await clickPrepare(page, '124');
      const recoveryRead = callsFor('ecommerce_get_pos_cloud_preparation_v2').at(-1);
      assert.equal(callsFor('ecommerce_get_pos_cloud_preparation_v2').length, readCountBeforeRecovery + 1);
      assert.equal(recoveryRead?.response?.decision, 'recover_same_attempt');
      assert.equal(callsFor(prepareRpcName).length, prepareCountBefore + 1,
        'same-attempt recovery must not call the preparation mutator again');
      const recoveredIdentity = readPreparationIdentity();
      assert.deepEqual(recoveredIdentity, committedIdentity,
        'reload must restore the exact original generation, attempt, claim and reservation rows');
      const recoveredLocalOrder = await page.evaluate(id => globalThis.loyR3POS.readOrderEvidence(`ecom-${id}`), orderId);
      assert.equal(recoveredLocalOrder.active?.ecommerceCloudAuthorityDeviceRef, remoteDeviceRef);
      assert.equal(recoveredLocalOrder.active?.ecommerceCloudLocalDeviceRef, localDeviceRef);
      const recoveredEffects = readEffects();
      for (const field of ['sales', 'payments', 'cash', 'inventory', 'fin01', 'consumed']) {
        assert.equal(Number(recoveredEffects[field]), 0, field);
      }
      assert.equal(Number(recoveredEffects.discountTotal), 0);
      assert.equal(recoveredEffects.stock, committedEffects.stock);
      assert.equal(recoveredEffects.committed, committedEffects.committed);
      evidence.steps.push({
        name: 'Pro real Chromium credential race, Caja gate, lost reply and same-attempt reload recovery',
        status: 'PASS',
        cajaClosed: { promptShown: true, cancelAndEscapeMadeNoWrites: true, preparationMutations: 0 },
        delayedCredentialDispatch: { changedToAlternateFolio: alternateSelected,
          stalePreparationRpcCount: 0, staleOrderStateUnchanged: true, cajaRemainsOpen: true },
        cajaOpened: { onePreparationMutation: true, responseLostAfterCommit: true },
        reloadRecovery: { sameGenerationAttemptAndReservation: true, secondPreparationMutation: false,
          separateLocalAndAuthorityDeviceRefs: true },
        financialEffectsDuringPreparation: { sales: 0, payments: 0, income: 0, discounts: 0, inventoryMovements: 0 },
        paymentUiExecuted: false
      });
      assert.deepEqual(readTurn(), { count: 1, openingAmount: 0 }, 'the Caja stays open during preparation recovery');
      // Keep payment and historical checkout probes opt-in so this preparation
      // recovery run itself cannot create sales, cash, inventory or FIN01 rows.
      if (process.env.LOY_CLOUD_AUTHORITY_FULL_CHECKOUT === 'true') {

      await openPayment(page, '124');
      const before = readEffects(), prepayment = await readUiEvidence();
      assert.equal(before.order.state, 'cloud_preparing');
      assert.ok(before.order.generation);
      assert.equal(prepayment.durableOrder.ecommerceCloudAuthorityGeneration, before.order.generation);
      assert.equal(before.order.financialKey, null);
      assert.equal(before.reservation, 'reserved');
      // The three additional LOY R4 orders reserve the same product.
      assert.equal(Number(before.committed), 4);
      assert.equal(before.otherReservations.length, 3);
      assert.ok(before.otherReservations.every(row => row.status === 'reserved'));
      assert.equal(prepayment.intents.filter(x=>x.ecommerceOrderId===orderId).length,0);
      for (const field of ['sales','payments','cash','inventory','fin01']) assert.equal(Number(before[field]),0,field);
      assert.equal(callsFor('ecommerce_acquire_pos_cloud_authority_v1').length,0);
      assert.equal(callsFor('ecommerce_execute_pos_cloud_authority_v1').length,0);
      await confirmExactCash(page);
      if (await page.getByRole('dialog', { name: 'Abrir caja antes de cobrar' }).count()) {
        await openZeroCashAndReturn(page);
      }
      const openedWithoutSale = readEffects();
      assert.deepEqual(readTurn(), { count: 1, openingAmount: 0 });
      assert.equal(callsFor('pos_execute_financial_operation_v2').filter(call => call.operationType === 'cash.open').length, 1);
      assert.deepEqual(openedWithoutSale, before);
      const resumed = await readUiEvidence();
      assert.equal(resumed.activeOrder.checkoutAttemptId, prepayment.activeOrder.checkoutAttemptId);
      assert.equal(resumed.activeOrder.ecommerceOrderId, orderId);
      assert.equal(callsFor('ecommerce_execute_pos_cloud_authority_v1').length, 0);

      // A real user confirmation drives the normal POS writer. The bridge
      // deliberately loses the resolver response after the SQL commit.
      await control({ action: 'armTransportFailure', name: 'ecommerce_resolve_pos_cloud_sale_v1', phase: 'after' });
      await confirmExactCash(page);
      await waitFor(() => readEffects().order.state==='cloud_sale_confirmed', 'Cloud financial sale and positive resolution',30000);
      const confirmed = readEffects();
      for (const field of ['sales','payments','cash','inventory','fin01','consumed']) assert.equal(Number(confirmed[field]),1,field);
      assert.equal(confirmed.cashAmount, 10);
      assert.equal(confirmed.stock, before.stock - 1);
      assert.equal(Number(confirmed.committed), Number(before.committed) - 1);
      assert.equal(Number(confirmed.committed), 3);
      assert.deepEqual(confirmed.otherReservations, before.otherReservations,
        'Cloud payment must not modify reservations of other orders for the same product');
      assert.ok(confirmed.folio);
      assert.equal(confirmed.reservation,'consumed');
      assert.equal(confirmed.order.convertedSaleId,saleId);
      assert.equal(confirmed.order.generation,before.order.generation);
      const binds=callsFor('ecommerce_acquire_pos_cloud_authority_v1'), writes=callsFor('ecommerce_execute_pos_cloud_authority_v1');
      assert.equal(binds.length,1); assert.equal(writes.length,1);
      assert.equal(writes[0].generation,before.order.generation);
      assert.equal(writes[0].idempotencyKey,confirmed.order.financialKey);
      assert.equal(writes[0].requestHash,confirmed.order.requestHash);
      assert.equal(binds[0].requestHash,writes[0].requestHash);
      for (const forbidden of ['ecommerce_admin_claim_pos_draft','ecommerce_begin_pos_conversion',
        'ecommerce_complete_pos_conversion','pos_execute_financial_operation_v1']) {
        assert.equal(callsFor(forbidden).length,0,forbidden);
      }
      await page.locator('#payment-modal').waitFor({ state: 'detached', timeout: 20000 });
      const dismissReceipt = page.getByRole('button', { name: 'Ahora no', exact: true });
      if (await dismissReceipt.isVisible().catch(() => false)) {
        await dismissReceipt.click();
        await dismissReceipt.waitFor({ state: 'detached', timeout: 12000 });
      }
      const retry = page.getByRole('button', { name: 'Reintentar confirmación' });
      if (await retry.isVisible()) await retry.click();
      await waitFor(async () => await page.evaluate(id => !globalThis.loyR3POS.getOrder(id),saleId),
        'receipt-only recovery and local finalization',20000);
      assert.deepEqual(readEffects(),confirmed);
      assert.equal(callsFor('ecommerce_execute_pos_cloud_authority_v1').length,1);
      const after = await readUiEvidence(), intent = after.intents.find(x=>x.ecommerceOrderId===orderId);
      assert.equal(intent?.status,'COMPLETED');
      assert.equal(intent?.projectionStatus,'APPLIED');
      assert.equal(intent?.dispatchAttemptCount,1);
      assert.equal(intent?.idempotencyKey,confirmed.order.financialKey);
      assert.equal(intent?.requestHash,confirmed.order.requestHash);
      evidence.steps.push({ name:'Protected Cloud checkout, FIN01 v2 and recovery after resolver response loss',
        status:'PASS', before, prepayment, openedWithoutSale, resumed, confirmed, intent, after });

      // The historical scenario uses a separate accepted order whose claim is
      // expired before the browser opens it. The POS must protect that review,
      // keep its reservation and evidence unchanged, and sell from a single
      // independent commercial cart twice through the real UI.
      const historicalOrderId = orderIdFor('0');
      const historicalDraftId = `ecom-${historicalOrderId}`;
      prepareExpiredHistoricalFixture(historicalOrderId);
      await page.goto(`${origin}/pedidos-online`);
      await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
        'historical Store fixture boot');
      assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
      const commercialCountBefore = await page.evaluate(() => globalThis.loyR3POS.setSingleCommercialOrderMode());
      assert.equal(commercialCountBefore, 0,
        'the fixture must remove only its seeded stale cart after the Store page rehydrates');
      await protectExpiredHistoricalReviewFromInbox(page, '0');
      const expiredClaimRead = callsFor('ecommerce_get_pos_conversion_state')
        .filter((call) => call.orderId === historicalOrderId).at(-1);
      assert.equal(expiredClaimRead?.response?.success, true);
      assert.equal(expiredClaimRead?.response?.claimOwned, false,
        'remote-only historical protection must not reuse the expired claim token');
      assert.equal(expiredClaimRead?.response?.claimValid, false);
      assert.equal(expiredClaimRead?.response?.draftStatus, 'prepared');
      const historicalIdentity = () => JSON.parse(psql(['-c', `select
        (to_jsonb(o)-'pos_financial_review_generation'-'pos_financial_review'-'updated_at')::text
        from public.ecommerce_orders o where o.id=${uuid(historicalOrderId)}`]));
      const historicalEffects = () => JSON.parse(psql(['-c', `select jsonb_build_object(
        'sales',(select count(*) from public.pos_sales where ecommerce_order_id=${uuid(historicalOrderId)}),
        'payments',(select count(*) from public.pos_sale_payments p join public.pos_sales s
          on s.license_id=p.license_id and s.id=p.sale_id where s.ecommerce_order_id=${uuid(historicalOrderId)}),
        'cash',(select count(*) from public.pos_cash_movements m join public.pos_sales s
          on s.license_id=m.license_id and s.id=m.sale_id where s.ecommerce_order_id=${uuid(historicalOrderId)}),
        'inventory',(select count(*) from public.pos_inventory_movements m join public.pos_sales s
          on s.license_id=m.license_id and s.id=m.sale_id where s.ecommerce_order_id=${uuid(historicalOrderId)}),
        'fin01',(select count(*) from public.pos_financial_operations f where f.license_id='00000000-0000-0000-0000-000000000001'
          and (f.idempotency_key like ${sqlQuote(`ecommerce:${historicalOrderId}:%`)}
            or f.canonical_request #>> '{sale,ecommerce_order_id}'=${sqlQuote(historicalOrderId)})),
        'reservations',(select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb)
          from public.ecommerce_order_inventory_reservations r where r.order_id=${uuid(historicalOrderId)}),
        'reservationEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events
          where order_id=${uuid(historicalOrderId)}),
        'events',(select count(*) from public.ecommerce_order_events where order_id=${uuid(historicalOrderId)}))::text` ]));
      const historicalBeforeIdentity = historicalIdentity();
      const historicalBeforeEffects = historicalEffects();
      assert.equal(historicalBeforeEffects.sales, 0);
      assert.equal(historicalBeforeEffects.payments, 0);
      assert.equal(historicalBeforeEffects.cash, 0);
      assert.equal(historicalBeforeEffects.inventory, 0);
      assert.equal(historicalBeforeEffects.fin01, 0);
      assert.ok(historicalBeforeEffects.reservations.length > 0,
        'accepted historical order keeps its original fulfillment reservation');
      assert.ok(historicalBeforeEffects.reservations.every(reservation => reservation.status === 'expired'),
        'the historical fixture must use the real lifecycle to expire every original fulfillment reservation');

      const historicalProtectionCall = callsFor('ecommerce_protect_pos_financial_review_v1')
        .filter((call) => call.orderId === historicalOrderId).at(-1);
      assert.equal(historicalProtectionCall?.response?.success, true);
      const historicalAfterProtection = JSON.parse(psql(['-c', `select jsonb_build_object(
        'generation',pos_financial_review_generation,'state',pos_financial_review->>'state',
        'financialMode',pos_financial_review->>'financialMode','dispatchAuthorized',false,
        'claimExpired',pos_claim_expires_at<=now(),'draftStatus',pos_draft_status,
        'conversionStatus',pos_conversion_status,'stockReservationStatus',stock_reservation_status,
        'convertedSaleId',converted_sale_id)::text
        from public.ecommerce_orders where id=${uuid(historicalOrderId)}`]));
      const historicalAfterEffects = historicalEffects();
      const historicalAfterIdentity = historicalIdentity();
      const historicalLocal = await page.evaluate((draftId) => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
      assert.equal(historicalAfterProtection.state, 'review_protected');
      assert.equal(historicalAfterProtection.financialMode, 'unknown');
      assert.equal(historicalAfterProtection.dispatchAuthorized, false);
      assert.equal(historicalAfterProtection.claimExpired, true);
      assert.equal(historicalAfterProtection.draftStatus, 'prepared');
      assert.equal(historicalAfterProtection.conversionStatus, 'idle');
      assert.equal(historicalAfterProtection.stockReservationStatus, 'expired');
      assert.equal(historicalAfterProtection.convertedSaleId, null);
      assert.deepEqual(historicalAfterEffects, historicalBeforeEffects);
      assert.deepEqual(historicalAfterIdentity, historicalBeforeIdentity,
        'historical order, ownership, conversion and fulfillment reservation remain unchanged');
      for (const persisted of [historicalLocal.active, historicalLocal.durable]) {
        assert.equal(persisted.isLockedForCheckout, true);
        assert.equal(persisted.ecommerceFinancialReviewGeneration, historicalAfterProtection.generation);
        assert.equal(persisted.ecommerceFinancialReview.state, 'review_protected');
        assert.equal(persisted.ecommerceFinancialReview.financialMode, 'unknown');
      }

      const priorFinancialReviewReads = callsFor('ecommerce_get_pos_financial_review_v1')
        .filter(call => call.orderId === historicalOrderId).length;
      await page.reload();
      await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
        'historical review application reopened');
      assert.equal(await page.evaluate(() => globalThis.loyR3POSError), undefined);
      await waitFor(async () => {
        const restored = await page.evaluate(draftId => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
        return restored?.active?.ecommerceFinancialReviewGeneration === historicalAfterProtection.generation
          && restored?.durable?.ecommerceFinancialReviewGeneration === historicalAfterProtection.generation;
      }, 'protected historical review restored from Dexie after application reload');
      const historicalReloaded = await page.evaluate(draftId => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
      for (const persisted of [historicalReloaded.active, historicalReloaded.durable]) {
        assert.equal(persisted.isLockedForCheckout, true);
        assert.equal(persisted.ecommerceFinancialReviewState, 'review_protected');
        assert.equal(persisted.ecommerceFinancialReviewGeneration, historicalAfterProtection.generation);
        assert.equal(persisted.ecommerceFinancialReviewFence, null);
      }
      await page.evaluate(draftId => globalThis.loyR3POS.switchOrder(draftId), historicalDraftId);
      await waitFor(async () => (await readUiEvidence()).activeOrder?.id === historicalDraftId,
        'parked historical review reopened in the POS');
      const inspectReview = page.getByRole('button', { name: 'Consultar estado financiero' });
      await inspectReview.waitFor({ state: 'visible' });
      assert.equal(await page.getByRole('button', { name: 'Cobrar pedido' }).count(), 0,
        'the re-opened historical review cannot be checked out as a Local sale');
      await inspectReview.click();
      await waitFor(() => callsFor('ecommerce_get_pos_financial_review_v1')
        .filter(call => call.orderId === historicalOrderId).length > priorFinancialReviewReads,
      'reopened review queried from the tenant-scoped server RPC');
      const restoredReviewRead = callsFor('ecommerce_get_pos_financial_review_v1')
        .filter(call => call.orderId === historicalOrderId).at(-1);
      assert.equal(restoredReviewRead.response?.success, true);
      assert.equal(restoredReviewRead.response?.protected, true);
      assert.equal(restoredReviewRead.response?.generation, historicalAfterProtection.generation);

      await page.setViewportSize({ width: 905, height: 428 });
      const protectedReviewViewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth
      }));
      assert.deepEqual([protectedReviewViewport.width, protectedReviewViewport.height], [905, 428]);
      assert.ok(protectedReviewViewport.documentWidth <= protectedReviewViewport.width,
        `protected POS review overflows the 905x428 viewport: ${JSON.stringify(protectedReviewViewport)}`);
      evidence.steps.push({ name: 'Protected review at 905x428 desktop viewport',
        status: 'PASS', viewport: protectedReviewViewport });

      const reviewedOrders = await readUiEvidence();
      const independentPlaceholders = reviewedOrders.activeOrders.filter(order => (
        order.isEmptyPlaceholder && order.ecommerceOrderId == null
      ));
      assert.equal(independentPlaceholders.length, 1,
        'reviewing the parked order leaves exactly one independent commercial cart available');
      const independentPlaceholder = independentPlaceholders[0];
      const navigationEffectsBefore = historicalEffects();
      const navigationWriterCallsBefore = ['pos_execute_financial_operation_v1', 'pos_execute_financial_operation_v2']
        .map(name => callsFor(name).length);
      const navigationBeginCallsBefore = callsFor('ecommerce_begin_pos_conversion').length;
      const navigationReviewBefore = await page.evaluate(draftId => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
      await page.locator('.floating-pos-bar .cart-btn').click();
      const continueCommercial = page.getByRole('button', { name: 'Continuar en carrito comercial', exact: true });
      await continueCommercial.waitFor({ state: 'visible' });
      assert.equal(await continueCommercial.isEnabled(), true);
      await continueCommercial.click();
      await waitFor(async () => (await readUiEvidence()).activeOrder?.id === independentPlaceholder.id,
        'operator returns from the historical review to the independent commercial cart');
      assert.equal(new URL(page.url()).pathname, '/', 'commercial cart uses canonical POS route');
      assert.equal(await page.getByText('404', { exact: true }).count(), 0);
      await page.locator('.mobile-pos-cart-modal .summary-close-btn').click();
      await page.locator('.mobile-pos-cart-modal').waitFor({ state: 'detached' });
      await page.locator('#pos-product-search').waitFor({ state: 'visible' });
      await page.locator('#pos-product-search').fill('LOY R3 cancel product');
      await page.getByRole('button', { name: /LOY R3 cancel product precio 10/i }).waitFor({ state: 'visible' });
      await page.locator('#pos-product-search').fill('');
      const navigationReviewAfter = await page.evaluate(draftId => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
      assert.deepEqual(navigationReviewAfter.durable, navigationReviewBefore.durable,
        'navigation preserves the durable protected review');
      assert.deepEqual(historicalEffects(), navigationEffectsBefore,
        'navigation creates no sale, payment, cash, inventory, FIN01 or reservation effects');
      assert.deepEqual(['pos_execute_financial_operation_v1', 'pos_execute_financial_operation_v2']
        .map(name => callsFor(name).length), navigationWriterCallsBefore);
      assert.equal(callsFor('ecommerce_begin_pos_conversion').length, navigationBeginCallsBefore);
      evidence.steps.push({ name: 'Continue to commercial cart by button', status: 'PASS',
        route: new URL(page.url()).pathname, commercialOrderId: independentPlaceholder.id,
        reviewGeneration: navigationReviewAfter.durable.ecommerceFinancialReviewGeneration,
        financialEffects: navigationEffectsBefore });
      const cartAfterProtection = await readUiEvidence();
      assert.equal(cartAfterProtection.activeOrder.id, independentPlaceholder.id);
      assert.notEqual(cartAfterProtection.activeOrder.origin, 'ecommerce');
      assert.equal(cartAfterProtection.activeOrder.ecommerceOrderId ?? null, null);
      assert.equal(cartAfterProtection.activeOrder.items.length, 0);
      assert.equal(cartAfterProtection.commercialOrderCount, 0,
        'an empty generated placeholder stays available without consuming the commercial-order limit');
      assert.ok(cartAfterProtection.activeOrders.some(order => (
        order.id === cartAfterProtection.activeOrder.id && order.isEmptyPlaceholder
      )));
      const commercialCartViewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth
      }));
      assert.ok(commercialCartViewport.documentWidth <= commercialCartViewport.width,
        `commercial POS cart overflows the 905x428 viewport: ${JSON.stringify(commercialCartViewport)}`);
      evidence.steps.push({ name: 'Commercial POS cart at 905x428 desktop viewport',
        status: 'PASS', viewport: commercialCartViewport });
      await page.setViewportSize({ width: 1440, height: 1100 });
      const startingProduct = JSON.parse(psql(['-c', `select jsonb_build_object(
        'stock',stock,'committed',committed_stock)
        from public.pos_products where license_id='00000000-0000-0000-0000-000000000001'
          and id='loy-r3-product-cancel'` ]));
      const independentSaleIds = [];
      for (let saleIndex = 0; saleIndex < 2; saleIndex += 1) {
        await page.locator('#pos-product-search').fill('LOY R3 cancel product');
        const productCard = page.getByRole('button', { name: /LOY R3 cancel product precio 10/i });
        await waitFor(async () => await productCard.count() === 1, 'independent product available in the POS catalog');
        await productCard.click();
        await waitFor(async () => page.evaluate(() => {
          const order = globalThis.loyR3POS.getCurrentOrder();
          return order?.origin !== 'ecommerce' && order?.items?.length === 1 && order?.total === 10;
        }), `independent cart ${saleIndex + 1} prepared through the POS catalog`);
        const commercialCart = await page.evaluate(() => globalThis.loyR3POS.getCurrentOrder());
        assert.ok(commercialCart.id.startsWith('sal_'));
        assert.notEqual(commercialCart.origin, 'ecommerce');
        assert.equal(commercialCart.ecommerceOrderId ?? null, null);
        assert.equal(await page.evaluate(() => globalThis.loyR3POS.readEvidence().then(x => x.commercialOrderCount)), 1);
        await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
        await page.locator('#payment-modal').waitFor({ state: 'visible', timeout: 12000 });
        assert.equal((await page.locator('#payment-total').innerText()).replace(/[^0-9.]/g, ''), '10');
        const saleId = commercialCart.id;
        independentSaleIds.push(saleId);
        await page.getByRole('button', { name: 'Confirmar Pago' }).click();
        await page.locator('#payment-modal').waitFor({ state: 'detached', timeout: 30000 });
        await waitFor(async () => page.evaluate(expectedSaleId => {
          const result = globalThis.__loyR3PaymentProcessResult;
          return result?.success === true && result.saleId === expectedSaleId;
        }, saleId), `independent sale ${saleIndex + 1} committed for its checkout attempt`);
        const dismissReceipt = page.getByRole('button', { name: 'Ahora no', exact: true });
        await dismissReceipt.waitFor({ state: 'visible', timeout: 12000 });
        await dismissReceipt.click();
        await dismissReceipt.waitFor({ state: 'detached', timeout: 12000 });
        if (saleIndex === 0) {
          await waitFor(async () => page.evaluate(() => {
            const evidence = globalThis.loyR3POS.readEvidence();
            return Promise.resolve(evidence).then(value => value.commercialOrderCount === 0
              && value.activeOrder?.origin !== 'ecommerce'
              && (value.activeOrder?.items || []).length === 0
              && value.activeOrders.some(order => order.id === value.activeOrder?.id && order.isEmptyPlaceholder));
          }), 'first sale completes and leaves an empty placeholder outside the commercial limit');
        }
      }
      const independentIdsSql = independentSaleIds.map(sqlQuote).join(',');
      const independentSales = JSON.parse(psql(['-c', `select jsonb_build_object(
        'saleCount',(select count(*) from public.pos_sales where license_id='00000000-0000-0000-0000-000000000001'
          and id in (${independentIdsSql}) and ecommerce_order_id is null and status='closed'
          and source_mode='cloud_committed'),
        'payments',(select count(*) from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001'
          and sale_id in (${independentIdsSql})),
        'cash',(select count(*) from public.pos_cash_movements where license_id='00000000-0000-0000-0000-000000000001'
          and sale_id in (${independentIdsSql})),
        'inventory',(select count(*) from public.pos_inventory_movements where license_id='00000000-0000-0000-0000-000000000001'
          and sale_id in (${independentIdsSql})),
        'fin01',(select count(*) from public.pos_financial_operations f where f.license_id='00000000-0000-0000-0000-000000000001'
          and f.status='completed' and f.canonical_request #>> '{sale,id}' in (${independentIdsSql})),
        'uniqueFolios',(select count(distinct folio) from public.pos_sales where license_id='00000000-0000-0000-0000-000000000001'
          and id in (${independentIdsSql}) and nullif(folio,'') is not null),
        'stock',(select stock from public.pos_products where license_id='00000000-0000-0000-0000-000000000001'
          and id='loy-r3-product-cancel'),
        'committed',(select committed_stock from public.pos_products where license_id='00000000-0000-0000-0000-000000000001'
          and id='loy-r3-product-cancel'))::text` ]));
      assert.equal(independentSales.saleCount, 2);
      assert.equal(independentSales.payments, 2);
      assert.equal(independentSales.cash, 2);
      assert.equal(independentSales.inventory, 2);
      assert.equal(independentSales.fin01, 2);
      assert.equal(independentSales.uniqueFolios, 2);
      assert.equal(independentSales.stock, startingProduct.stock - 2);
      assert.equal(independentSales.committed, startingProduct.committed,
        'the independent sales must not consume the parked order reservation');
      assert.deepEqual(historicalEffects(), historicalBeforeEffects);
      assert.deepEqual(historicalIdentity(), historicalBeforeIdentity);
      const parkedAfterSales = await page.evaluate((draftId) => globalThis.loyR3POS.readOrderEvidence(draftId), historicalDraftId);
      assert.equal(parkedAfterSales.durable.ecommerceFinancialReviewGeneration, historicalAfterProtection.generation);
      assert.equal(parkedAfterSales.durable.ecommerceFinancialReviewState, 'review_protected');
      const afterIndependentSales = await readUiEvidence();
      assert.equal(afterIndependentSales.commercialOrderCount, 0,
        'completed independent sales leave only an empty placeholder and the separately parked review');
      assert.ok(afterIndependentSales.activeOrder?.id.startsWith('sal_'));
      assert.ok(afterIndependentSales.activeOrders.some(order => (
        order.id === afterIndependentSales.activeOrder.id && order.isEmptyPlaceholder
      )));
      await page.screenshot({ path: join(output, 'loy-r4-historical-review-and-independent-sales.png'), fullPage: true });
      evidence.steps.push({ name: 'Historical review stays parked while two independent UI sales persist',
        status: 'PASS', claimExpired: true, reservationExpiredByLifecycle: true, multipleSalesEnabled: false, historicalOrderId,
        historicalAfterProtection, historicalLocal, historicalReloaded, restoredReviewRead,
        historicalEffects: historicalAfterEffects,
        independentSaleIds, independentSales, parkedAfterSales });
      }
      await runDirectBlockedContinuityProbe(browser);
      await runDirectBlockedContinuityProbe(browser,true);
      break causalScenario;
    }
    if (causalReproOnly) {
      assert.equal(bootstrapEvidence.tenantStatusBeforeRuntimeImport, 'locked');
      assert.equal(bootstrapEvidence.guardInstalledBeforeGrant, false);
      assert.equal(bootstrapEvidence.guardSetterRejectedBeforeGrant, true);
      assert.equal(bootstrapEvidence.installerMarkedInstalledBeforeGrant, true);
      assert.equal(bootstrapEvidence.installerMarkedInstalledAfterGrant, true);
      assert.equal(bootstrapEvidence.tenantStatusAfterGrant, 'granted');
      assert.equal(bootstrapEvidence.guardInstalledAfterGrant, false);
      assert.equal(bootstrapEvidence.guardInstallAttempts.some(({ tenantStatus }) => tenantStatus === 'granted'), false);

      const baselineOrderId = orderIdFor('1');
      const beginCountBefore = callsFor('ecommerce_begin_pos_conversion').length;
      const financialWriterCountBefore = callsFor('pos_execute_financial_operation_v1').length;
      await openPayment(page, '121');
      const baselineAfter = await readUiEvidence();
      const remoteState = JSON.parse(psql(['-c', `select jsonb_build_object(
        'conversionStatus',(select pos_conversion_status from public.ecommerce_orders where id='${baselineOrderId}'),
        'sales',(select count(*) from public.pos_sales where ecommerce_order_id='${baselineOrderId}'),
        'payments',(select count(*) from public.pos_sale_payments payment join public.pos_sales sale on sale.id=payment.sale_id where sale.ecommerce_order_id='${baselineOrderId}'),
        'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${baselineOrderId}'))::text` ]));
      const beginCalls = callsFor('ecommerce_begin_pos_conversion').length - beginCountBefore;
      const financialWriterCalls = callsFor('pos_execute_financial_operation_v1').length - financialWriterCountBefore;

      assert.equal(await page.locator('#payment-modal').isVisible(), true);
      assert.equal(beginCalls, 0);
      assert.equal(financialWriterCalls, 0);
      assert.equal(remoteState.conversionStatus, 'idle');
      assert.equal(Number(remoteState.sales), 0);
      assert.equal(Number(remoteState.payments), 0);
      assert.equal(Number(remoteState.financialOperations), 0);
      evidence.steps.push({
        name: 'BASE reproduces checkout modal opening without an ecommerce reservation',
        status: 'PASS',
        bootstrap: bootstrapEvidence,
        modalVisible: true,
        localConversionStatus: baselineAfter.activeOrder?.ecommerceRemoteConversionStatus,
        beginCalls,
        financialWriterCalls,
        remoteState
      });
      break causalScenario;
    }

    if (acquisitionReproOnly) {
      assert.equal(bootstrapEvidence.tenantStatusBeforeRuntimeImport, 'locked');
      assert.equal(bootstrapEvidence.guardInstalledBeforeGrant, false);
      assert.equal(bootstrapEvidence.guardSetterRejectedBeforeGrant, false);
      assert.equal(bootstrapEvidence.installerMarkedInstalledBeforeGrant, false);
      assert.equal(bootstrapEvidence.installerMarkedInstalledAfterGrant, true);
      assert.equal(bootstrapEvidence.tenantStatusAfterGrant, 'granted');
      assert.equal(bootstrapEvidence.guardInstalledAfterGrant, true);
      assert.equal(bootstrapEvidence.guardInstallAttempts.some(({ tenantStatus, wrappersEffective }) => (
        tenantStatus === 'granted' && wrappersEffective
      )), true);

      const checkout = await clickPrepare(page, '121');
      const prepared = await readUiEvidence();
      assert.ok([null, 'idle'].includes(prepared.activeOrder.ecommerceConversionStatus));
      assert.equal(prepared.activeOrder.ecommerceRemoteConversionStatus, 'idle');
      assert.equal(prepared.activeOrder.ecommerceRemoteClaimOwned, true);
      assert.equal(prepared.activeOrder.ecommerceRemoteClaimValid, true);
      assert.equal(prepared.activeOrder.ecommerceRemoteDraftStatus, 'prepared');
      const initialOwnershipRead = callsFor('ecommerce_get_pos_conversion_state')
        .filter((call) => call.orderId === orderIdFor('1')).at(-1);
      assert.equal(initialOwnershipRead?.response?.success, true);
      assert.equal(initialOwnershipRead?.response?.claimOwned, true);
      assert.equal(initialOwnershipRead?.response?.claimValid, true);
      assert.equal(initialOwnershipRead?.response?.draftStatus, 'prepared');
      assert.equal(initialOwnershipRead?.response?.conversionStatus, 'idle');

      const beginCount = callsFor('ecommerce_begin_pos_conversion').length;
      const writerCount = callsFor('pos_execute_financial_operation_v1').length;
      await control({ action: 'armRpcBarrier', name: 'ecommerce_begin_pos_conversion' });
      await checkout.click();
      await waitFor(async () => (await control({ action: 'rpcBarrierState' })).held,
        'initial reservation acquisition held before SQL dispatch');

      const pendingPanelText = await page.locator('.ecommerce-conversion-panel').innerText();
      const pendingEvidence = await readUiEvidence();
      const remoteBeforeAcquisition = JSON.parse(psql(['-c', `select jsonb_build_object(
        'conversionStatus',pos_conversion_status,
        'sales',(select count(*) from public.pos_sales where ecommerce_order_id='${orderIdFor('1')}'),
        'payments',(select count(*) from public.pos_sale_payments payment join public.pos_sales sale on sale.id=payment.sale_id where sale.ecommerce_order_id='${orderIdFor('1')}'),
        'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${orderIdFor('1')}'))::text
        from public.ecommerce_orders where id='${orderIdFor('1')}'` ]));
      await page.screenshot({ path: join(output, 'loy-r7-historical-base-acquisition-pending.png'), fullPage: true });

      assert.equal(pendingEvidence.activeOrder.ecommerceConversionStatus, 'validating');
      assert.equal(pendingEvidence.activeOrder.ecommerceRemoteClaimOwned, true);
      assert.equal(pendingEvidence.activeOrder.ecommerceRemoteClaimValid, true);
      assert.equal(pendingEvidence.activeOrder.ecommerceRemoteConversionStatus, 'reserving');
      assert.match(pendingPanelText, /Iniciando cobro…/);
      assert.match(pendingPanelText, /Revisión necesaria/);
      for (const field of ['conversionStatus', 'conversionOwned', 'conversionAttemptId', 'reservedSaleId', 'conversionKey']) {
        assert.ok(pendingPanelText.includes(field), `BASE warning must show the failed ${field} ownership field`);
      }
      assert.equal(await page.locator('#payment-modal').isVisible().catch(() => false), false);
      assert.equal(remoteBeforeAcquisition.conversionStatus, 'idle');
      assert.equal(Number(remoteBeforeAcquisition.sales), 0);
      assert.equal(Number(remoteBeforeAcquisition.payments), 0);
      assert.equal(Number(remoteBeforeAcquisition.financialOperations), 0);
      assert.equal(callsFor('ecommerce_begin_pos_conversion').length, beginCount + 1);
      assert.equal(callsFor('ecommerce_begin_pos_conversion').at(-1)?.sqlDispatched, false);
      assert.equal(callsFor('pos_execute_financial_operation_v1').length, writerCount);

      await control({ action: 'releaseRpcBarrier' });
      await page.locator('#payment-modal').waitFor({ state: 'visible', timeout: 20000 });
      const afterReservation = await readUiEvidence();
      const afterPanelText = await page.locator('.ecommerce-conversion-panel').innerText();
      const reservationCall = callsFor('ecommerce_begin_pos_conversion').at(-1);
      const reservedSql = JSON.parse(psql(['-c', `select jsonb_build_object(
        'status',pos_conversion_status,
        'attemptId',pos_conversion_attempt_id,
        'saleId',pos_conversion_sale_id,
        'conversionKey',pos_conversion_key,
        'sales',(select count(*) from public.pos_sales where ecommerce_order_id='${orderIdFor('1')}'),
        'payments',(select count(*) from public.pos_sale_payments payment join public.pos_sales sale on sale.id=payment.sale_id where sale.ecommerce_order_id='${orderIdFor('1')}'),
        'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${orderIdFor('1')}'))::text
        from public.ecommerce_orders where id='${orderIdFor('1')}'` ]));
      await page.screenshot({ path: join(output, 'loy-r7-historical-base-modal-after-reservation.png'), fullPage: true });
      assert.equal(reservationCall?.sqlDispatched, true);
      assert.equal(reservationCall?.response?.success, true);
      assert.equal(reservationCall?.response?.conversionStatus, 'reserved');
      assert.equal(reservedSql.status, 'reserved');
      assert.equal(reservedSql.attemptId, afterReservation.activeOrder.ecommerceConversionAttemptId);
      assert.equal(reservedSql.saleId, afterReservation.activeOrder.id);
      assert.equal(reservedSql.conversionKey, `ecommerce:${orderIdFor('1')}`);
      assert.equal(afterReservation.activeOrder.ecommerceRemoteConversionStatus, 'reserved');
      assert.equal(afterReservation.activeOrder.ecommerceRemoteConversionOwned, true);
      assert.equal(afterReservation.activeOrder.ecommerceRemoteConversionAttemptId, reservedSql.attemptId);
      assert.equal(afterReservation.activeOrder.ecommerceRemoteReservedSaleId, reservedSql.saleId);
      assert.equal(afterReservation.activeOrder.ecommerceRemoteConversionKey, reservedSql.conversionKey);
      assert.match(afterPanelText, /Revisión necesaria/);
      assert.match(afterPanelText, /reserva de conversión pendiente de recuperación/i);
      assert.equal(Number(reservedSql.sales), 0);
      assert.equal(Number(reservedSql.payments), 0);
      assert.equal(Number(reservedSql.financialOperations), 0);
      assert.equal(callsFor('pos_execute_financial_operation_v1').length, writerCount);
      evidence.steps.push({
        name: 'HISTORICAL BASE reproduces the false ownership warning during valid initial acquisition',
        status: 'PASS',
        bootstrap: bootstrapEvidence,
        initialOwnershipRead: initialOwnershipRead.response,
        acquisitionPending: {
          visiblePanel: pendingPanelText,
          localOrder: pendingEvidence.activeOrder,
          remoteBeforeDispatch: remoteBeforeAcquisition,
          screenshot: 'loy-r7-historical-base-acquisition-pending.png',
          beginCalls: callsFor('ecommerce_begin_pos_conversion').length - beginCount,
          financialWriterCalls: 0
        },
        afterReservation: {
          visiblePanel: afterPanelText,
          modalVisible: true,
          remoteReservation: reservationCall.response,
          sql: reservedSql,
          localOrder: afterReservation.activeOrder,
          screenshot: 'loy-r7-historical-base-modal-after-reservation.png'
        }
      });
      break causalScenario;
    }

    assert.equal(bootstrapEvidence.tenantStatusBeforeRuntimeImport, 'locked');
    assert.equal(bootstrapEvidence.guardInstalledBeforeGrant, false);
    assert.equal(bootstrapEvidence.guardSetterRejectedBeforeGrant, false);
    assert.equal(bootstrapEvidence.installerMarkedInstalledBeforeGrant, false);
    assert.equal(bootstrapEvidence.installerMarkedInstalledAfterGrant, true);
    assert.equal(bootstrapEvidence.tenantStatusAfterGrant, 'granted');
    assert.equal(bootstrapEvidence.guardInstalledAfterGrant, true);
    assert.equal(bootstrapEvidence.guardInstallAttempts.some(({ tenantStatus, wrappersEffective }) => (
      tenantStatus === 'granted' && wrappersEffective
    )), true);

  const foreignOrderId = orderIdFor('7');
  const identityOrderId = orderIdFor('8');
  const expiredOrderId = orderIdFor('9');
  const protectedOrderIds = [foreignOrderId, identityOrderId, expiredOrderId].map(sqlQuote).join(',');
  const readProtectedEffects = () => JSON.parse(psql(['-c', `select jsonb_build_object(
    'sales',(select count(*) from public.pos_sales where ecommerce_order_id in (${protectedOrderIds})),
    'payments',(select count(*) from public.pos_sale_payments payment join public.pos_sales sale on sale.id=payment.sale_id where sale.ecommerce_order_id in (${protectedOrderIds})),
    'movements',(select count(*) from public.pos_inventory_movements where sale_id in (select id from public.pos_sales where ecommerce_order_id in (${protectedOrderIds}))),
    'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key in ('ecommerce:${foreignOrderId}','ecommerce:${identityOrderId}','ecommerce:${expiredOrderId}')),
    'conversionReservations',(select count(*) from public.ecommerce_order_inventory_reservations where order_id in (${protectedOrderIds})))::text` ]));
  const foreignClaim = prepareFixtureClaim(foreignOrderId, 'loy-r4-foreign-claim');
  const identityClaim = prepareFixtureClaim(identityOrderId, 'loy-r4-identity-claim');
  const expiredClaim = prepareFixtureClaim(expiredOrderId, 'loy-r4-expired-claim');
  const preparedEffects = readProtectedEffects();
  assert.deepEqual(preparedEffects, {
    sales: 0, payments: 0, movements: 0, financialOperations: 0, conversionReservations: 3
  }, 'Only the three intentionally prepared synthetic claims may own conversion reservations');
  const foreignResponse = callFixtureRpcDirectly('ecommerce_get_pos_conversion_state', {
    ...labAdminAuth, p_order_id: foreignOrderId, p_claim_token: identityClaim.claimToken
  });
  assert.equal(foreignResponse.success, true);
  assert.equal(foreignResponse.claimOwned, false);
  assert.equal(foreignResponse.claimValid, false);
  psql(['-c', `update public.ecommerce_orders set pos_claim_actor_ref='loy-r4-other-terminal'
    where id='${identityOrderId}' and pos_draft_status='prepared'`]);
  const identityResponse = callFixtureRpcDirectly('ecommerce_get_pos_conversion_state', {
    ...labAdminAuth, p_order_id: identityOrderId, p_claim_token: identityClaim.claimToken
  });
  assert.equal(identityResponse.success, true);
  assert.equal(identityResponse.claimOwned, false);
  assert.equal(identityResponse.claimValid, false);
  const incompatibleAuthResponse = callFixtureRpcDirectly('ecommerce_get_pos_conversion_state', {
    ...labAdminAuth, p_device_fingerprint: 'lab-device-unrecognized',
    p_order_id: identityOrderId, p_claim_token: identityClaim.claimToken
  });
  assert.equal(incompatibleAuthResponse.success, false);
  psql(['-c', `update public.ecommerce_orders
    set pos_claimed_at=now()-interval '2 minutes', pos_claim_expires_at=now()-interval '1 minute'
    where id='${expiredOrderId}' and pos_draft_status='prepared'`]);
  const expiredResponse = callFixtureRpcDirectly('ecommerce_get_pos_conversion_state', {
    ...labAdminAuth, p_order_id: expiredOrderId, p_claim_token: expiredClaim.claimToken
  });
  assert.equal(expiredResponse.success, true);
  assert.equal(expiredResponse.claimOwned, true);
  assert.equal(expiredResponse.claimValid, false);
  const protectedEffects = readProtectedEffects();
  assert.deepEqual(protectedEffects, preparedEffects,
    'Foreign, incompatible, and expired ownership reads must not add economic effects or reservations');
  evidence.steps.push({ name: 'real SQL rejects foreign, incompatible, and expired claims without financial effects', status: 'PASS',
    foreignClaim: { response: foreignResponse, claimIdentity: safeRpcCall('claim', { p_order_id: foreignOrderId, p_claim_token: identityClaim.claimToken }).claimIdentity },
    incompatibleIdentity: { response: identityResponse, claimIdentity: safeRpcCall('claim', { p_order_id: identityOrderId, p_claim_token: identityClaim.claimToken }).claimIdentity },
    incompatibleAuthorization: { response: incompatibleAuthResponse, deviceIdentity: safeRpcCall('claim', { ...labAdminAuth, p_device_fingerprint: 'lab-device-unrecognized' }).deviceIdentity },
    expiredClaim: { response: expiredResponse, claimIdentity: safeRpcCall('claim', { p_order_id: expiredOrderId, p_claim_token: expiredClaim.claimToken }).claimIdentity },
    preparedEffects, protectedEffects });

  const divergentOrderId = orderIdFor('4');
  const beginBeforeDivergence = callsFor('ecommerce_begin_pos_conversion').length;
  const financialWritesBeforeDivergence = callsFor('pos_execute_financial_operation_v1').length;
  const isolatedDivergenceContext = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  let divergencePage;
  try {
    await isolatedDivergenceContext.addInitScript(() => Object.defineProperty(navigator, 'onLine', {
      configurable: true, value: true
    }));
    await isolatedDivergenceContext.route((url) => url.origin !== origin, (route) => route.abort());
    divergencePage = await isolatedDivergenceContext.newPage();
    await divergencePage.goto(`${origin}/pedidos-online`);
    await waitFor(() => divergencePage.evaluate(() => Boolean(globalThis.loyR3POS || globalThis.loyR3POSError)),
      'isolated prepayment divergence fixture boot');
    assert.equal(await divergencePage.evaluate(() => globalThis.loyR3POSError), undefined);
    await clickPrepare(divergencePage, '124');
    const divergenceFixture = await divergencePage.evaluate((draftId) => (
      globalThis.loyR3POS.createLocalPrepaymentWithRemoteIdle(draftId)
    ), `ecom-${divergentOrderId}`);
    await divergencePage.getByRole('button', { name: 'Pago pendiente' }).waitFor({ state: 'visible' });
    const divergenceText = await divergencePage.locator('.ecommerce-conversion-panel').innerText();
    const divergentEvidence = await divergencePage.evaluate(() => globalThis.loyR3POS.readEvidence());
    assert.equal(divergenceFixture.remoteStatus, 'idle');
    assert.match(divergenceText, /conversionStatus/);
    assert.doesNotMatch(divergenceText, /Reanudar cobro|procesado por otro dispositivo o intento/i);
    assert.equal(await divergencePage.locator('#payment-modal').isVisible().catch(() => false), false);
    assert.equal(divergentEvidence.activeOrder.ecommerceConversionStatus, 'payment_pending');
    assert.equal(divergentEvidence.activeOrder.ecommerceRemoteConversionStatus, 'idle');
    assert.equal(divergentEvidence.activeOrder.isLockedForCheckout, true);
    assert.equal(divergentEvidence.activeOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey,
      `ecommerce:${divergentOrderId}`);
    assert.equal(divergentEvidence.durableOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey,
      divergentEvidence.activeOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey);
    assert.equal(callsFor('ecommerce_begin_pos_conversion').length, beginBeforeDivergence);
    assert.equal(callsFor('pos_execute_financial_operation_v1').length, financialWritesBeforeDivergence);
    assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${divergentOrderId}'`]), 'idle');
    evidence.steps.push({ name: 'local prepayment with remote idle stays locked and cannot resume', status: 'PASS',
      local: divergentEvidence.activeOrder, durable: divergentEvidence.durableOrder,
      remoteStatus: divergenceFixture.remoteStatus, visibleDiagnostic: divergenceText,
      conversionBegins: 0, financialWrites: 0 });
  } finally {
    await isolatedDivergenceContext.close();
  }

  const firstWriterCount = callsFor('pos_execute_financial_operation_v1').length;
  const firstConversionBeginCount = callsFor('ecommerce_begin_pos_conversion').length;
  const firstConversionCancelCount = callsFor('ecommerce_cancel_pos_conversion').length;
  const firstCheckout = await clickPrepare(page, '121');
  const checkoutBeforeAcquisition = await readUiEvidence();
  assert.equal(checkoutBeforeAcquisition.activeOrder.ecommerceRemoteClaimOwned, true);
  assert.equal(checkoutBeforeAcquisition.activeOrder.ecommerceRemoteClaimValid, true);
  assert.equal(checkoutBeforeAcquisition.activeOrder.ecommerceRemoteConversionStatus, 'idle');
  await control({ action: 'armRpcBarrier', name: 'ecommerce_begin_pos_conversion' });
  await firstCheckout.click();
  await waitFor(async () => (await control({ action: 'rpcBarrierState' })).held,
    'candidate initial reservation acquisition held before SQL dispatch');
  const acquisitionPendingPanel = await page.locator('.ecommerce-conversion-panel').innerText();
  const acquisitionPendingEvidence = await readUiEvidence();
  const acquisitionPendingRemote = JSON.parse(psql(['-c', `select jsonb_build_object(
    'conversionStatus',pos_conversion_status,
    'sales',(select count(*) from public.pos_sales where ecommerce_order_id='${orderIdFor('1')}'),
    'payments',(select count(*) from public.pos_sale_payments payment join public.pos_sales sale on sale.id=payment.sale_id where sale.ecommerce_order_id='${orderIdFor('1')}'),
    'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${orderIdFor('1')}'))::text
    from public.ecommerce_orders where id='${orderIdFor('1')}'` ]));
  await page.screenshot({ path: join(output, 'loy-r7-candidate-acquisition-pending.png'), fullPage: true });
  assert.equal(acquisitionPendingEvidence.activeOrder.ecommerceConversionStatus, 'validating');
  assert.equal(acquisitionPendingEvidence.activeOrder.ecommerceRemoteConversionStatus, 'reserving');
  assert.match(acquisitionPendingPanel, /Iniciando cobro…/);
  assert.doesNotMatch(acquisitionPendingPanel,
    /Revisión necesaria|conversionStatus|conversionOwned|conversionAttemptId|reservedSaleId|conversionKey|pendiente de recuperación/i);
  assert.equal(await page.locator('#payment-modal').isVisible().catch(() => false), false);
  assert.equal(acquisitionPendingRemote.conversionStatus, 'idle');
  assert.equal(Number(acquisitionPendingRemote.sales), 0);
  assert.equal(Number(acquisitionPendingRemote.payments), 0);
  assert.equal(Number(acquisitionPendingRemote.financialOperations), 0);
  assert.equal(callsFor('ecommerce_begin_pos_conversion').at(-1)?.sqlDispatched, false);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, firstWriterCount);

  await control({ action: 'releaseRpcBarrier' });
  await page.locator('#payment-modal').waitFor({ state: 'visible', timeout: 20000 });
  const afterAcquisitionPanel = await page.locator('.ecommerce-conversion-panel').innerText();
  await page.screenshot({ path: join(output, 'loy-r7-candidate-modal-after-reservation.png'), fullPage: true });
  const firstOwnedConversionBeginCount = callsFor('ecommerce_begin_pos_conversion').length;
  assert.equal(firstOwnedConversionBeginCount, firstConversionBeginCount + 1);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('1')}'`]), 'reserved');
  assert.match(afterAcquisitionPanel, /Cobro en curso/);
  assert.doesNotMatch(afterAcquisitionPanel, /Revisión necesaria|Reanudar cobro|pendiente de recuperación/i);
  assert.equal((await page.locator('#payment-amount').inputValue()), '10.00');
  const beforeCancel = await readUiEvidence();
  assert.equal(beforeCancel.activeOrder.ecommerceRemoteClaimOwned, true);
  assert.equal(beforeCancel.activeOrder.ecommerceRemoteClaimValid, true);
  assert.equal(beforeCancel.activeOrder.ecommerceRemoteConversionOwned, true);
  assert.equal(beforeCancel.durableOrder.ecommerceRemoteConversionOwned, true);
  const acquiredReservation = callsFor('ecommerce_begin_pos_conversion')
    .filter((call) => call.orderId === orderIdFor('1')).at(-1);
  assert.equal(acquiredReservation?.response?.success, true);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('1')}'`]), 'reserved');
  assert.equal(beforeCancel.activeOrder.ecommerceRemoteConversionStatus, 'reserved');
  assert.equal(beforeCancel.activeOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey,
    `ecommerce:${orderIdFor('1')}`);
  assert.equal(beforeCancel.durableOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey,
    beforeCancel.activeOrder.ecommerceCheckoutSnapshot.ecommerceConversionKey);
  assert.equal(beforeCancel.durableOrder.ecommerceConversionAttemptId,
    beforeCancel.activeOrder.ecommerceConversionAttemptId);
  evidence.steps.push({ name: 'installed checkout guard reserves and persists identity before modal', status: 'PASS',
    owner: beforeCancel.activeOrder, durable: beforeCancel.durableOrder,
    reservation: acquiredReservation.response, modalVisibleAfterReservation: true, bootstrap: bootstrapEvidence,
    acquisitionTransition: {
      before: { visiblePanel: acquisitionPendingPanel, localOrder: acquisitionPendingEvidence.activeOrder,
        remoteBeforeDispatch: acquisitionPendingRemote, screenshot: 'loy-r7-candidate-acquisition-pending.png' },
      after: { visiblePanel: afterAcquisitionPanel, localOrder: beforeCancel.activeOrder,
        modalVisible: true, screenshot: 'loy-r7-candidate-modal-after-reservation.png' }
    } });
  assert.equal(await page.evaluate(() => globalThis.loyR3POS.seedStaleTarget()), 'loy-r3-stale-target');
  await page.evaluate(() => globalThis.loyR3POS.switchOrder(globalThis.loyR3POS.staleTargetId));
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
  await waitFor(async () => (await page.locator('.payment-inline-message').innerText()).includes('otro intento'), 'stale confirm result visible');
  const staleVisibleMessage = await page.locator('.payment-inline-message').innerText();
  await page.keyboard.press('Escape');
  await waitFor(async () => (await page.locator('.payment-inline-message').innerText()).includes('otro intento'), 'stale cancel result visible');
  assert.equal(await page.locator('#payment-modal').isVisible(), true);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, firstWriterCount);
  const protectedAfterStaleDismiss = await page.evaluate((orderId) => globalThis.loyR3POS.getOrder(orderId), `ecom-${orderIdFor('1')}`);
  assert.equal(protectedAfterStaleDismiss.isLockedForCheckout, true);
  assert.equal(protectedAfterStaleDismiss.checkoutAttemptId, beforeCancel.activeOrder.checkoutAttemptId);
  assert.equal(callsFor('ecommerce_begin_pos_conversion').length, firstOwnedConversionBeginCount);
  assert.equal(callsFor('ecommerce_cancel_pos_conversion').length, firstConversionCancelCount);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('1')}'`]), 'reserved');
  await page.evaluate(() => globalThis.loyR3POS.switchOrder('ecom-ef000000-0000-4000-8000-000000000121'));
  await page.getByRole('button', { name: 'Cancelar' }).click();
  await page.locator('#payment-modal').waitFor({ state: 'detached' }).catch(async error => {
    const message = await page.locator('.payment-inline-message').allTextContents();
    const active = await page.evaluate(() => globalThis.loyR3POS.getCurrentOrder());
    throw new Error(`${error.message}\nCancel response: ${message.join(' ')}\nCheckout state: ${active?.ecommerceConversionStatus || 'unavailable'}`);
  });
  const cancelled = await readUiEvidence();
  assert.equal(cancelled.activeOrder.isLockedForCheckout, false);
  assert.equal(cancelled.activeOrder.expectedTotal, 10);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, firstWriterCount);
  assert.equal(callsFor('ecommerce_cancel_pos_conversion').length, firstConversionCancelCount + 1);
  assert.equal(callsFor('ecommerce_cancel_pos_conversion').at(-1)?.response?.success, true,
    JSON.stringify(callsFor('ecommerce_cancel_pos_conversion').at(-1)?.response));
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('1')}'`]), 'idle');
  evidence.steps.push({ name: 'stale modal owner is visible and does not confirm or cancel', status: 'PASS', owner: beforeCancel.activeOrder,
    staleTarget: 'loy-r3-stale-target', staleMessage: staleVisibleMessage,
    afterStaleDismiss: protectedAfterStaleDismiss, after: cancelled.activeOrder });
  evidence.steps.push({ name: 'UI cancel before dispatch', status: 'PASS', after: cancelled.activeOrder });
  await releasePreparedDraft(page, '121');
  assert.equal(await page.evaluate(() => globalThis.loyR3POS.setSingleCommercialOrderMode()), 0,
    'releasing the cancelled prepared draft and synthetic stale target restores the single-cart allowance');

  await openPayment(page, '122');
  const writerCountBeforeEscape = callsFor('pos_execute_financial_operation_v1').length;
  await page.keyboard.press('Escape');
  await page.locator('#payment-modal').waitFor({ state: 'detached' });
  const escaped = await readUiEvidence();
  assert.equal(escaped.activeOrder.isLockedForCheckout, false);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, writerCountBeforeEscape);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('2')}'`]), 'idle');
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${orderIdFor('2')}'`]), 'idle');
  evidence.steps.push({ name: 'Escape before dispatch', status: 'PASS', after: escaped.activeOrder });
  await releasePreparedDraft(page, '122');

  await openPayment(page, '123');
  const beforeReload = await readUiEvidence();
  assert.equal(beforeReload.activeOrder.id, `ecom-${orderIdFor('3')}`);
  assert.equal(beforeReload.activeOrder.expectedSubtotal, 10);
  assert.equal(beforeReload.activeOrder.expectedTotal, 10);
  assert.equal(beforeReload.activeOrder.ecommerceCheckoutLifecycleVersion, 1);
  assert.equal(beforeReload.activeOrder.ecommerceConversionStatus, 'payment_pending');
  assert.equal(beforeReload.activeOrder.ecommerceConversionActorIdentity, 'admin:00000000-0000-0000-0000-0000000000aa');
  assert.ok(beforeReload.activeOrder.ecommerceClaimIdentity);
  assert.ok(beforeReload.activeOrder.ecommerceCanonicalCheckoutAttemptId);
  await page.reload();
  await waitFor(() => page.evaluate(() => Boolean(globalThis.loyR3POS)), 'reload recovery boot');
  await waitFor(async () => (await page.locator('.ecommerce-conversion-panel').count()) > 0, 'ecommerce panel restored');
  await waitFor(async () => page.evaluate(async () => {
    const recovered = await globalThis.loyR3POS.readEvidence();
    return recovered.activeOrder?.ecommerceCheckoutDiagnostic?.phase === 'panel_prepayment_verification'
      && recovered.activeOrder.ecommerceRemoteClaimOwned === true
      && recovered.activeOrder.ecommerceRemoteClaimValid === true
      && recovered.activeOrder.ecommerceRemoteConversionOwned === true
      && recovered.activeOrder.ecommerceRemoteConversionStatus === 'reserved';
  }), 'same remote reservation revalidated after reload');
  const resumedOrder = await readUiEvidence();
  assert.equal(resumedOrder.activeOrder.id, beforeReload.activeOrder.id);
  assert.equal(resumedOrder.activeOrder.ecommerceOrderId, beforeReload.activeOrder.ecommerceOrderId);
  assert.equal(resumedOrder.activeOrder.ecommerceLicenseIdentity, beforeReload.activeOrder.ecommerceLicenseIdentity);
  assert.equal(resumedOrder.activeOrder.ecommerceClaimIdentity, beforeReload.activeOrder.ecommerceClaimIdentity);
  assert.equal(resumedOrder.activeOrder.ecommerceConversionAttemptId, beforeReload.activeOrder.ecommerceConversionAttemptId);
  assert.equal(resumedOrder.activeOrder.ecommerceConversionActorIdentity, beforeReload.activeOrder.ecommerceConversionActorIdentity);
  assert.equal(resumedOrder.activeOrder.ecommerceConversionStatus, 'payment_pending');
  assert.equal(resumedOrder.activeOrder.ecommerceCanonicalCheckoutAttemptId,
    beforeReload.activeOrder.ecommerceCanonicalCheckoutAttemptId);
  assert.equal(resumedOrder.activeOrder.ecommerceCheckoutSnapshot?.ecommerceConversionKey,
    beforeReload.activeOrder.ecommerceCheckoutSnapshot?.ecommerceConversionKey);
  assert.equal(resumedOrder.activeOrder.ecommerceRemoteClaimOwned, true);
  assert.equal(resumedOrder.activeOrder.ecommerceRemoteClaimValid, true);
  assert.equal(resumedOrder.activeOrder.ecommerceRemoteConversionOwned, true);
  assert.equal(resumedOrder.activeOrder.ecommerceRemoteConversionStatus, 'reserved');
  assert.equal(resumedOrder.activeOrder.ecommerceCheckoutDiagnostic.phase, 'panel_prepayment_verification');
  assert.equal(resumedOrder.activeOrder.ecommercePaymentConfirmedAt, null);
  assert.equal(resumedOrder.activeOrder.expectedSubtotal, beforeReload.activeOrder.expectedSubtotal);
  assert.equal(resumedOrder.activeOrder.expectedTotal, beforeReload.activeOrder.expectedTotal);
  assert.equal(resumedOrder.activeOrder.checkoutAttemptId, beforeReload.activeOrder.checkoutAttemptId);
  assert.equal(Number(resumedOrder.activeOrder.items?.[0]?.price), 10);
  assert.equal(Number(resumedOrder.activeOrder.items?.[0]?.quantity), 1);
  const resumeCheckout = page.getByRole('button', { name: 'Reanudar cobro' });
  await resumeCheckout.waitFor({ state: 'visible' });
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, firstWriterCount);
  const conversionsBeforeResume = callsFor('ecommerce_begin_pos_conversion').length;
  await resumeCheckout.click();
  await page.locator('#payment-modal').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal((await page.locator('#payment-total').innerText()).replace(/[^0-9.]/g, ''), '10');
  const reopenedOrder = await readUiEvidence();
  assert.equal(reopenedOrder.activeOrder.id, beforeReload.activeOrder.id);
  assert.equal(reopenedOrder.activeOrder.ecommerceOrderId, beforeReload.activeOrder.ecommerceOrderId);
  assert.equal(reopenedOrder.activeOrder.ecommerceClaimIdentity, beforeReload.activeOrder.ecommerceClaimIdentity);
  assert.equal(reopenedOrder.activeOrder.ecommerceConversionAttemptId, beforeReload.activeOrder.ecommerceConversionAttemptId);
  assert.equal(reopenedOrder.activeOrder.ecommerceCanonicalCheckoutAttemptId, beforeReload.activeOrder.ecommerceCanonicalCheckoutAttemptId);
  assert.equal(reopenedOrder.activeOrder.ecommerceConversionStatus, 'payment_pending');
  assert.equal(reopenedOrder.activeOrder.checkoutAttemptId, beforeReload.activeOrder.checkoutAttemptId);
  assert.equal(reopenedOrder.activeOrder.ecommerceCheckoutSnapshot?.ecommerceConversionKey,
    beforeReload.activeOrder.ecommerceCheckoutSnapshot?.ecommerceConversionKey);
  assert.equal(callsFor('ecommerce_begin_pos_conversion').length, conversionsBeforeResume);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, firstWriterCount);
  evidence.steps.push({ name: 'same prepayment checkout resumed after reload', status: 'PASS', beforeReload: beforeReload.activeOrder,
    afterReload: resumedOrder.activeOrder, reopened: reopenedOrder.activeOrder });

  const saleOrderId = orderIdFor('3');
  const productBefore = JSON.parse(psql(['-c', "select jsonb_build_object('stock',stock,'committed',committed_stock)::text from public.pos_products where id='loy-r3-product-reload'"]));
  const preSaleWriterCount = callsFor('pos_execute_financial_operation_v1').length;
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
  await page.locator('#payment-modal').waitFor({ state: 'detached', timeout: 20000 });
  await waitFor(() => Promise.resolve(callsFor('pos_execute_financial_operation_v1').length === preSaleWriterCount + 1), 'one FIN01 legacy dispatch');
  try {
    await waitFor(() => psql(['-c', `select (
    (select status = 'consumed' from public.ecommerce_order_inventory_reservations where order_id='${saleOrderId}')
    and (select status = 'converted_to_sale' and pos_conversion_status = 'completed' from public.ecommerce_orders where id='${saleOrderId}')
    and (select committed_stock = 0 from public.pos_products where id='loy-r3-product-reload')
  )`]) === 't', 'durable conversion finalization');
  } catch (error) {
    const diagnostics = JSON.parse(psql(['-c', `with auth_context as (
      select private.ecommerce_pos_draft_authorize_v1(
        'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
        'ecommerce_complete_pos_conversion'
      ) as auth
    ) select jsonb_build_object(
      'auth', jsonb_build_object('success',auth_context.auth->>'success',
        'actorAuthenticated',nullif(auth_context.auth->>'actor_key','') is not null,
        'deviceAuthenticated',nullif(auth_context.auth->>'device_id','') is not null,
        'tenantBound',auth_context.auth->>'license_id'='00000000-0000-0000-0000-000000000001'),
      'order', jsonb_build_object('status',o.status,'fulfillmentStatus',o.fulfillment_status,
        'draftStatus',o.pos_draft_status,'draftMatches',o.pos_draft_id='ecom-'||o.id::text,
        'conversionStatus',o.pos_conversion_status,'conversionActorMatches',o.pos_conversion_actor_ref=auth_context.auth->>'device_id',
        'claimActorMatches',o.pos_claim_actor_ref=auth_context.auth->>'device_id','attemptPresent',o.pos_conversion_attempt_id is not null,
        'saleMatches',o.pos_conversion_sale_id='ecom-'||o.id::text,'conversionKeyMatches',o.pos_conversion_key='ecommerce:'||o.id::text,
        'reviewGenerationPresent',o.pos_financial_review_generation is not null,
        'reviewPresent',o.pos_financial_review is not null,
        'convertedSaleId',o.converted_sale_id,'reservationStatus',o.stock_reservation_status,
        'reservationPhase',o.stock_reservation_phase,
        'holdUnexpired',o.fulfillment_hold_expires_at>now()),
      'reservationRows',(select count(*) from public.ecommerce_order_inventory_reservations r
        where r.license_id=o.license_id and r.order_id=o.id and r.status='reserved'),
      'existingSaleProof',jsonb_build_object(
        'present',private.pos_ecom_existing_sale_proof_v1(o) is not null,
        'kind',private.pos_ecom_existing_sale_proof_v1(o)->>'kind',
        'saleIdentityMatches',private.pos_ecom_existing_sale_proof_v1(o)->>'saleId'=o.pos_conversion_sale_id,
        'operationIdPresent',nullif(private.pos_ecom_existing_sale_proof_v1(o)->>'operationId','') is not null,
        'originalFolioPresent',nullif(private.pos_ecom_existing_sale_proof_v1(o)->>'folio','') is not null),
      'completionAllowed',private.pos_ecom_legacy_sale_completion_allowed_v1(o,auth_context.auth,
        o.pos_claim_token,o.pos_draft_id,o.pos_conversion_attempt_id,o.pos_conversion_sale_id,o.pos_conversion_key),
      'completionFunctionMarkerPresent',strpos(pg_get_functiondef(
        'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure),
        'insert into private.pos_ecom_legacy_sale_completion_tx_v1')>0,
      'completionMarkerBeforeOrderUpdate',strpos(pg_get_functiondef(
        'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure),
        'insert into private.pos_ecom_legacy_sale_completion_tx_v1')<strpos(pg_get_functiondef(
        'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure),
        'update public.ecommerce_orders'),
      'completionMarkerCleanupPresent',strpos(pg_get_functiondef(
        'private.ecommerce_complete_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure),
        'delete from private.pos_ecom_legacy_sale_completion_tx_v1')>0
    )::text from public.ecommerce_orders o cross join auth_context where o.id='${saleOrderId}'` ]));
    const projectionDiagnostics = JSON.parse(psql(['-c', `begin;
      create temporary table pos_ecom_completion_projection_probe(
        initial_projection_valid boolean,nested_projection_valid boolean);
      with auth_context as (
        select private.ecommerce_pos_draft_authorize_v1(
          'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
          'ecommerce_complete_pos_conversion') as auth
      ), order_context as (
        select o,auth_context.auth as auth,private.pos_ecom_existing_sale_proof_v1(o) as proof
          from public.ecommerce_orders o cross join auth_context where o.id='${saleOrderId}'
      )
      insert into private.pos_ecom_legacy_sale_completion_tx_v1(
        transaction_id,license_id,order_id,sale_id,operation_id,claim_token,conversion_key,
        attempt_id,actor_key,device_id)
        select pg_current_xact_id(),(o).license_id,(o).id,(o).pos_conversion_sale_id,
          (proof->>'operationId')::uuid,(o).pos_claim_token,(o).pos_conversion_key,
          (o).pos_conversion_attempt_id,auth->>'actor_key',(auth->>'device_id')::uuid
          from order_context;
      with order_context as (
        select o from public.ecommerce_orders o where o.id='${saleOrderId}'
      )
      insert into pg_temp.pos_ecom_completion_projection_probe(initial_projection_valid)
      select private.pos_ecom_legacy_completion_projection_valid_v1(
        oc.o,jsonb_populate_record(oc.o,to_jsonb(oc.o)||jsonb_build_object(
          'status','converted_to_sale','converted_sale_id',(oc.o).pos_conversion_sale_id,
          'converted_at',now(),'pos_conversion_status','completed',
          'pos_visibility_status','archived','updated_at',now())))
        from order_context oc;
      update public.ecommerce_order_inventory_reservations r
         set status='consumed',consumed_at=now(),updated_at=now(),
             metadata=r.metadata||jsonb_build_object('finalizationKey',
               'ecommerce:consume:'||(select o.pos_conversion_sale_id from public.ecommerce_orders o where o.id='${saleOrderId}')||':'||r.id::text)
       where r.order_id='${saleOrderId}' and r.status='reserved';
      insert into public.ecommerce_order_inventory_reservation_events(
        reservation_id,order_id,portal_id,license_id,transition,idempotency_key,payload)
      select r.id,r.order_id,r.portal_id,r.license_id,'consumed',
        'ecommerce:consume:'||o.pos_conversion_sale_id||':'||r.id::text,'{}'::jsonb
        from public.ecommerce_order_inventory_reservations r
        join public.ecommerce_orders o on o.id=r.order_id and o.license_id=r.license_id
       where r.order_id='${saleOrderId}' and r.status='consumed'
         and r.metadata->>'finalizationKey'='ecommerce:consume:'||o.pos_conversion_sale_id||':'||r.id::text;
      with order_context as (
        select o,jsonb_populate_record(o,to_jsonb(o)||jsonb_build_object(
          'status','converted_to_sale','converted_sale_id',o.pos_conversion_sale_id,
          'converted_at',now(),'pos_conversion_status','completed',
          'pos_visibility_status','archived','updated_at',now())) as converted
          from public.ecommerce_orders o where o.id='${saleOrderId}'
      )
      update pg_temp.pos_ecom_completion_projection_probe p
         set nested_projection_valid=private.pos_ecom_legacy_completion_projection_valid_v1(
           oc.converted,jsonb_populate_record(oc.converted,to_jsonb(oc.converted)||jsonb_build_object(
             'stock_reservation_status','consumed','stock_reservation_expires_at',null,
             'stock_reservation_phase',null,'fulfillment_hold_expires_at',null,'updated_at',now())))
        from order_context oc;
      select jsonb_build_object(
        'initialProjectionValid',initial_projection_valid,
        'reservationProjectionValid',nested_projection_valid,
        'consumedReservations',(select count(*) from public.ecommerce_order_inventory_reservations r
          where r.order_id='${saleOrderId}' and r.status='consumed'),
        'consumedEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events e
          where e.order_id='${saleOrderId}' and e.transition='consumed'))::text
        from pg_temp.pos_ecom_completion_projection_probe;
      rollback;` ]));
    diagnostics.projectionDiagnostics = projectionDiagnostics;
    const transactionDiagnostics = JSON.parse(psql(['-c', `begin;
      create temporary table pos_ecom_completion_update_probe(
        succeeded boolean,sqlstate text,context text);
      with auth_context as (
        select private.ecommerce_pos_draft_authorize_v1(
          'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
          'ecommerce_complete_pos_conversion') as auth
      ), order_context as (
        select o,auth_context.auth as auth,private.pos_ecom_existing_sale_proof_v1(o) as proof
          from public.ecommerce_orders o cross join auth_context where o.id='${saleOrderId}'
      )
      insert into private.pos_ecom_legacy_sale_completion_tx_v1(
        transaction_id,license_id,order_id,sale_id,operation_id,claim_token,conversion_key,
        attempt_id,actor_key,device_id)
      select pg_current_xact_id(),(o).license_id,(o).id,(o).pos_conversion_sale_id,
        (proof->>'operationId')::uuid,(o).pos_claim_token,(o).pos_conversion_key,
        (o).pos_conversion_attempt_id,auth->>'actor_key',(auth->>'device_id')::uuid
        from order_context;
      do $probe$
      declare
        v_order public.ecommerce_orders%rowtype;
        v_auth jsonb;
        v_sqlstate text;
        v_context text;
      begin
        v_auth:=private.ecommerce_pos_draft_authorize_v1(
          'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
          'ecommerce_complete_pos_conversion');
        select o.* into v_order from public.ecommerce_orders o
         where o.id='${saleOrderId}' for update;
        begin
          update public.ecommerce_orders
             set status='converted_to_sale',converted_sale_id=v_order.pos_conversion_sale_id,
                 converted_at=now(),pos_conversion_status='completed',
                 pos_visibility_status='archived',updated_at=now()
           where id=v_order.id;
          insert into public.ecommerce_order_events(
            order_id,portal_id,license_id,event_type,actor_type,actor_ref,message,payload)
          values(v_order.id,v_order.portal_id,v_order.license_id,'order_converted_to_pos_sale',
            v_auth->>'actor_type',coalesce(nullif(v_auth->>'staff_user_id',''),v_auth->>'device_id'),
            'Venta existente convertida desde el fixture de diagnóstico.',
            jsonb_build_object('saleId',v_order.pos_conversion_sale_id,
              'conversionKey',v_order.pos_conversion_key,'deviceRole',v_auth->>'device_role',
              'actorLabel',v_auth->>'actor_label'));
          perform private.broadcast_ecommerce_order_change_v1(
            v_order.license_id,v_order.id,'converted_to_sale','order_converted_to_pos_sale');
          insert into pg_temp.pos_ecom_completion_update_probe(succeeded) values(true);
        exception when others then
          get stacked diagnostics v_sqlstate=returned_sqlstate,v_context=pg_exception_context;
          insert into pg_temp.pos_ecom_completion_update_probe(succeeded,sqlstate,context)
          values(false,v_sqlstate,left(split_part(v_context,E'\\nSQL statement:',1),800));
        end;
      end
      $probe$;
      select jsonb_build_object('directProjectionEffectsSucceeded',succeeded,
        'sqlstate',sqlstate,'context',context)::text
        from pg_temp.pos_ecom_completion_update_probe;
      rollback;` ]));
    diagnostics.transactionDiagnostics = transactionDiagnostics;
    const completionRpc = callsFor('ecommerce_complete_pos_conversion').at(-1);
    diagnostics.completionRpc = {
      responseCode: completionRpc?.response?.code || null,
      sqlDispatched: completionRpc?.sqlDispatched === true,
      requestMatches: completionRpc?.requestMatches || null
    };
    evidence.steps.push({ name: 'legacy live conversion guard diagnostics', status: 'FAIL', diagnostics });
    throw new Error(`${error.message}; diagnostics=${JSON.stringify(diagnostics)}`);
  }
  const saleEvidence = JSON.parse(psql(['-c', `select jsonb_build_object(
    'sales',(select count(*) from public.pos_sales where license_id='00000000-0000-0000-0000-000000000001' and id='ecom-${saleOrderId}'),
    'payments',(select count(*) from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'paymentMethod',(select method from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'paymentAmount',(select amount from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'receivedAmount',(select received_amount from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'changeAmount',(select change_amount from public.pos_sale_payments where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'cashMovements',(select count(*) from public.pos_cash_movements where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'cashAmount',(select sum(amount) from public.pos_cash_movements where license_id='00000000-0000-0000-0000-000000000001' and sale_id='ecom-${saleOrderId}'),
    'stock',(select stock from public.pos_products where id='loy-r3-product-reload'),
    'committed',(select committed_stock from public.pos_products where id='loy-r3-product-reload'),
    'reservation',(select status from public.ecommerce_order_inventory_reservations where order_id='${saleOrderId}'),
    'reservationCreatedEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id='${saleOrderId}' and transition='reserved'),
    'reservationConsumedEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id='${saleOrderId}' and transition='consumed'),
    'movements',(select count(*) from public.pos_inventory_movements where sale_id='ecom-${saleOrderId}'),
    'saleEvents',(select count(*) from public.pos_sync_events where entity_id='loy-r3-product-reload' and metadata->>'transition'='consumed'),
    'orderStatus',(select status from public.ecommerce_orders where id='${saleOrderId}'),
    'conversionStatus',(select pos_conversion_status from public.ecommerce_orders where id='${saleOrderId}'),
    'operationCount',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${saleOrderId}' and operation_type='sale.cashier_inventory'))::text` ]));
  const successfulWriter = callsFor('pos_execute_financial_operation_v1').find((call) => call.ecommerceOrderId === saleOrderId);
  assert.ok(successfulWriter, 'the live POS must reach the protocol-1 FIN01 writer');
  const financialReceipt = JSON.parse(psql(['-c', rpcSql('pos_get_financial_operation_receipt', {
    p_license_key: 'lab-license-a',
    p_device_fingerprint: 'lab-device-a',
    p_security_token: 'lab-device-token-a',
    p_staff_session_token: 'lab-admin-session',
    p_idempotency_key: successfulWriter.idempotencyKey,
    p_request_hash: successfulWriter.requestHash
  })]));
  assert.equal(financialReceipt.status, 'COMPLETED');
  assert.equal(financialReceipt.result?.success, true);
  assert.equal(Number(saleEvidence.sales), 1);
  assert.equal(Number(saleEvidence.payments), 1);
  assert.equal(saleEvidence.paymentMethod, 'cash');
  assert.equal(Number(saleEvidence.paymentAmount), 10);
  assert.equal(Number(saleEvidence.receivedAmount), 10);
  assert.equal(Number(saleEvidence.changeAmount), 0);
  assert.equal(Number(saleEvidence.cashMovements), 1);
  assert.equal(Number(saleEvidence.cashAmount), 10);
  assert.equal(Number(saleEvidence.stock), Number(productBefore.stock) - 1);
  assert.equal(Number(saleEvidence.committed), 0);
  assert.equal(saleEvidence.reservation, 'consumed');
  assert.equal(Number(saleEvidence.reservationCreatedEvents), 1);
  assert.equal(Number(saleEvidence.reservationConsumedEvents), 1);
  assert.equal(Number(saleEvidence.movements), 1);
  assert.ok(Number(saleEvidence.saleEvents) >= 1);
  assert.equal(saleEvidence.orderStatus, 'converted_to_sale');
  assert.equal(saleEvidence.conversionStatus, 'completed');
  assert.equal(Number(saleEvidence.operationCount), 1);
  const negotiated = callsFor('pos_fin01_sync_contract_v1').find((call) => call.requestContract === 2 && call.capabilities?.includes('financial_operation_result_v1'));
  assert.ok(negotiated, 'the live POS must negotiate FIN01 with the synthetic protocol-1 business');
  assert.equal(callsFor('pos_execute_financial_operation_v1').filter((call) => call.ecommerceOrderId === saleOrderId).length, 1);
  evidence.steps.push({ name: 'Store to one FIN01 sale and converted order', status: 'PASS', saleEvidence, fin01Protocol: policy.protocol,
    financialReceipt, writerCalls: callsFor('pos_execute_financial_operation_v1').filter((call) => call.ecommerceOrderId === saleOrderId) });

  const finalizeOrderId = orderIdFor('6');
  await clickPrepare(page, '126');
  await page.getByRole('button', { name: 'Resolver inventario' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Resolver inventario' }).click();
  const finalizeCheckout = page.getByRole('button', { name: 'Cobrar pedido' });
  await waitFor(async () => await finalizeCheckout.isEnabled(), 'finalization checkout enabled');
  await finalizeCheckout.click();
  await page.locator('#payment-modal').waitFor({ state: 'visible' });
  await control({ action: 'armTransportFailure', name: 'ecommerce_complete_pos_conversion', phase: 'before' });
  const finalizeWriterBefore = callsFor('pos_execute_financial_operation_v1').length;
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
  await page.locator('#payment-modal').waitFor({ state: 'detached', timeout: 20000 });
  await page.getByRole('button', { name: 'Reintentar confirmación' }).waitFor({ state: 'visible' });
  const pendingState = JSON.parse(psql(['-c', `select jsonb_build_object(
    'sale',(select count(*) from public.pos_sales where id='ecom-${finalizeOrderId}'),
    'status',(select status from public.ecommerce_orders where id='${finalizeOrderId}'),
    'conversion',(select pos_conversion_status from public.ecommerce_orders where id='${finalizeOrderId}'),
    'reservation',(select status from public.ecommerce_order_inventory_reservations where order_id='${finalizeOrderId}'))::text` ]));
  assert.equal(Number(pendingState.sale), 1);
  assert.equal(pendingState.conversion, 'reserved');
  const dismissReceipt = page.getByRole('button', { name: 'Ahora no', exact: true });
  if (await dismissReceipt.isVisible().catch(() => false)) {
    await dismissReceipt.click();
    await dismissReceipt.waitFor({ state: 'detached', timeout: 12000 });
  }
  await page.getByRole('button', { name: 'Reintentar confirmación' }).click();
  await waitFor(async () => psql(['-c', `select (
    (select status = 'consumed' from public.ecommerce_order_inventory_reservations where order_id='${finalizeOrderId}')
    and (select status = 'converted_to_sale' and pos_conversion_status = 'completed' from public.ecommerce_orders where id='${finalizeOrderId}')
  )`]) === 't', 'sale finalization recovery', 15000);
  await waitFor(async () => await page.evaluate((id) => !globalThis.loyR3POS.getOrder(id), `ecom-${finalizeOrderId}`),
    'completed ecommerce draft removed locally');
  const finalized = JSON.parse(psql(['-c', `select jsonb_build_object(
    'sale',(select count(*) from public.pos_sales where id='ecom-${finalizeOrderId}'),
    'payments',(select count(*) from public.pos_sale_payments where sale_id='ecom-${finalizeOrderId}'),
    'status',(select status from public.ecommerce_orders where id='${finalizeOrderId}'),
    'conversion',(select pos_conversion_status from public.ecommerce_orders where id='${finalizeOrderId}'),
    'reservation',(select status from public.ecommerce_order_inventory_reservations where order_id='${finalizeOrderId}'),
    'operationCount',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${finalizeOrderId}' and operation_type='sale.cashier_inventory'))::text` ]));
  assert.equal(Number(finalized.sale), 1);
  assert.equal(Number(finalized.payments), 1);
  assert.equal(finalized.status, 'converted_to_sale');
  assert.equal(finalized.conversion, 'completed');
  assert.equal(finalized.reservation, 'consumed');
  assert.equal(Number(finalized.operationCount), 1);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, finalizeWriterBefore + 1);
  evidence.steps.push({ name: 'confirmed sale finalization recovered without resend', status: 'PASS', pendingState, finalized,
    writerCountBefore: finalizeWriterBefore, writerCountAfter: callsFor('pos_execute_financial_operation_v1').length });

  const pendingOrderId = orderIdFor('5');
  await clickPrepare(page, '125');
  await page.getByRole('button', { name: 'Resolver inventario' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Resolver inventario' }).click();
  const pendingCheckout = page.getByRole('button', { name: 'Cobrar pedido' });
  await waitFor(async () => await pendingCheckout.isEnabled(), 'uncertain attempt checkout enabled');
  await pendingCheckout.click();
  await page.locator('#payment-modal').waitFor({ state: 'visible' });
  const pendingCheckoutEvidence = await readUiEvidence();
  const protectedCheckoutAttemptId = pendingCheckoutEvidence.activeOrder.checkoutAttemptId;
  assert.ok(protectedCheckoutAttemptId);
  assert.equal(pendingCheckoutEvidence.durableOrder.checkoutAttemptId, protectedCheckoutAttemptId);
  await control({ action: 'armTransportFailure', name: 'pos_execute_financial_operation_v1', phase: 'before' });
  const pendingWriterCount = callsFor('pos_execute_financial_operation_v1').length;
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
  await page.locator('#payment-modal').waitFor({ state: 'detached', timeout: 20000 });
  const recoverFinancialAttempt = page.getByRole('button', { name: 'Verificar o recuperar FIN01' });
  await recoverFinancialAttempt.waitFor({ state: 'visible', timeout: 20000 });
  assert.match(await page.locator('body').innerText(), /Se conservará protegido mientras FIN01 verifica su recibo; no se iniciará otra venta/);
  await waitFor(async () => page.evaluate(() => globalThis.loyR3POS?.getCurrentOrder()?.ecommerceConversionStatus === 'error'),
    'indeterminate attempt reaches protected review state', 20000);
  let protectedIntent = null;
  await waitFor(async () => {
    const evidence = await readUiEvidence();
    const active = evidence.activeOrder;
    const durable = evidence.durableOrder;
    const intent = evidence.intents.find((candidate) => candidate.id === durable?.checkoutFinancialIntentId);
    const linkedToOriginalAttempt = Boolean(
      active?.ecommerceConversionStatus === 'error'
      && active.isLockedForCheckout === true
      && durable?.isLockedForCheckout === true
      && active.checkoutAttemptId === durable.checkoutAttemptId
      && active.checkoutAttemptId === protectedCheckoutAttemptId
      && active.checkoutFinancialIntentId === durable.checkoutFinancialIntentId
      && active.checkoutFinancialIdempotencyKey === durable.checkoutFinancialIdempotencyKey
      && active.checkoutParkedAttemptId === protectedCheckoutAttemptId
      && durable.checkoutParkedAttemptId === protectedCheckoutAttemptId
      && intent
      && intent.idempotencyKey === durable.checkoutFinancialIdempotencyKey
      && intent.idempotencyKey === active.ecommerceCheckoutSnapshot?.ecommerceConversionKey
      && intent.saleId === active.id
      && intent.ecommerceOrderId === active.ecommerceOrderId
      && intent.operationType === 'sale.cashier_inventory'
      && intent.status === 'BLOCKED'
      && intent.dispatchAttemptCount === 1
    );
    if (!linkedToOriginalAttempt) return false;
    protectedIntent = evidence;
    return true;
  }, 'original FIN01 intent durably linked to the protected checkout attempt', 20000);
  assert.equal(protectedIntent.activeOrder.ecommerceConversionStatus, 'error');
  assert.equal(protectedIntent.activeOrder.ecommerceRemoteConversionStatus, 'reserved');
  assert.equal(protectedIntent.activeOrder.isLockedForCheckout, true);
  assert.equal(protectedIntent.durableOrder.isLockedForCheckout, true);
  assert.equal(protectedIntent.durableOrder.checkoutAttemptId, protectedIntent.activeOrder.checkoutAttemptId);
  assert.equal(protectedIntent.activeOrder.checkoutFinancialIntentId,
    protectedIntent.durableOrder.checkoutFinancialIntentId);
  assert.equal(protectedIntent.activeOrder.checkoutFinancialIdempotencyKey,
    protectedIntent.durableOrder.checkoutFinancialIdempotencyKey);
  assert.equal(protectedIntent.activeOrder.checkoutParkedAttemptId, protectedCheckoutAttemptId);
  assert.equal(protectedIntent.durableOrder.checkoutParkedAttemptId, protectedCheckoutAttemptId);
  const linkedFinancialIntent = protectedIntent.intents.find((intent) => (
    intent.id === protectedIntent.durableOrder.checkoutFinancialIntentId
  ));
  assert.ok(linkedFinancialIntent);
  assert.equal(protectedIntent.durableOrder.checkoutFinancialIntentId, linkedFinancialIntent.id);
  assert.equal(protectedIntent.durableOrder.checkoutFinancialIdempotencyKey,
    linkedFinancialIntent.idempotencyKey);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, pendingWriterCount + 1);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${pendingOrderId}'`]), 'reserved');
  assert.equal(psql(['-c', `select status from public.ecommerce_order_inventory_reservations where order_id='${pendingOrderId}'`]), 'reserved');
  assert.equal(psql(['-c', `select count(*) from public.pos_sales where ecommerce_order_id='${pendingOrderId}'`]), '0');
  assert.equal(psql(['-c', `select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:${pendingOrderId}'`]), '0');
  await recoverFinancialAttempt.click();
  await waitFor(async () => (await page.locator('body').innerText()).includes('El pedido permanece protegido; no se iniciará otro cobro.'),
    'indeterminate financial recovery remains protected', 20000);
  const stillProtected = await readUiEvidence();
  assert.equal(stillProtected.activeOrder.ecommerceConversionStatus, 'error');
  assert.equal(stillProtected.activeOrder.ecommerceRemoteConversionStatus, 'reserved');
  assert.equal(stillProtected.activeOrder.isLockedForCheckout, true);
  assert.equal(stillProtected.durableOrder.isLockedForCheckout, true);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, pendingWriterCount + 1);
  assert.equal(psql(['-c', `select pos_conversion_status from public.ecommerce_orders where id='${pendingOrderId}'`]), 'reserved');
  assert.equal(psql(['-c', `select status from public.ecommerce_order_inventory_reservations where order_id='${pendingOrderId}'`]), 'reserved');
  const pendingRpc = callsFor('pos_execute_financial_operation_v1').filter((call) => call.ecommerceOrderId === pendingOrderId);
  assert.equal(pendingRpc.length, 1);
  assert.equal(pendingRpc[0].sqlDispatched, false);
  const inspectProtectedOrder = () => JSON.parse(psql(['-c', `select jsonb_build_object(
    'draftStatus',o.pos_draft_status,
    'draftId',o.pos_draft_id,
    'claimIdentity',md5(o.id::text||':'||coalesce(o.pos_claim_token::text,'')),
    'claimActorIdentity',md5(coalesce(o.pos_claim_actor_ref,'')),
    'claimExpiresAt',o.pos_claim_expires_at,
    'conversionStatus',o.pos_conversion_status,
    'conversionAttemptId',o.pos_conversion_attempt_id,
    'conversionSaleId',o.pos_conversion_sale_id,
    'conversionKey',o.pos_conversion_key,
    'reservation',(select status from public.ecommerce_order_inventory_reservations where order_id=o.id),
    'sales',(select count(*) from public.pos_sales where ecommerce_order_id=o.id),
    'payments',(select count(*) from public.pos_sale_payments p join public.pos_sales s on s.id=p.sale_id where s.ecommerce_order_id=o.id),
    'financialOperations',(select count(*) from public.pos_financial_operations where idempotency_key='ecommerce:'||o.id::text))::text
    from public.ecommerce_orders o where o.id='${pendingOrderId}'` ]));
  const beforeDetailVerification = inspectProtectedOrder();
  await page.goto(`${origin}/pedidos-online`);
  await page.getByRole('button', { name: /Abrir .* de LOY R3 pending/ }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  const verifyFinancialState = page.getByRole('button', { name: 'Consultar intento local' });
  await verifyFinancialState.waitFor({ state: 'visible' });
  const detailWriterCount = callsFor('pos_execute_financial_operation_v1').length;
  const detailConversionBeginCount = callsFor('ecommerce_begin_pos_conversion').length;
  const detailClaimCount = callsFor('ecommerce_admin_claim_pos_draft').length;
  const detailReleaseCount = callsFor('ecommerce_admin_release_pos_draft').length;
  const detailOwnershipReadCount = callsFor('ecommerce_get_pos_conversion_state').length;
  await verifyFinancialState.click();
  await waitFor(async () => /No se enviará otro cobro|no se iniciará otro cobro|No hubo despacho|no la despachó|permanece protegido/i.test(await page.locator('body').innerText()),
    'read-only Store detail financial state is visible');
  const detailVerificationText = await page.locator('body').innerText();
  const afterDetailVerification = inspectProtectedOrder();
  const intentEvidenceAfterQuery = await page.evaluate(() => globalThis.loyR3POS.readEvidence());
  const originalFinancialIntent = stillProtected.intents.filter((intent) => intent.ecommerceOrderId === pendingOrderId);
  const financialIntentAfterQuery = intentEvidenceAfterQuery.intents.filter((intent) => intent.ecommerceOrderId === pendingOrderId);
  assert.equal(originalFinancialIntent.length, 1);
  assert.deepEqual(financialIntentAfterQuery, originalFinancialIntent);
  assert.deepEqual(afterDetailVerification, beforeDetailVerification);
  assert.equal(callsFor('pos_execute_financial_operation_v1').length, detailWriterCount);
  assert.equal(callsFor('ecommerce_begin_pos_conversion').length, detailConversionBeginCount);
  assert.equal(callsFor('ecommerce_admin_claim_pos_draft').length, detailClaimCount);
  assert.equal(callsFor('ecommerce_admin_release_pos_draft').length, detailReleaseCount);
  assert.equal(callsFor('ecommerce_get_pos_conversion_state').length, detailOwnershipReadCount + 1);
  evidence.steps.push({ name: 'Store detail verifies original FIN01 state without dispatch or claim/reservation mutation', status: 'PASS',
    visibleResult: detailVerificationText.slice(-2200), before: beforeDetailVerification, after: afterDetailVerification,
    intentBefore: originalFinancialIntent, intentAfter: financialIntentAfterQuery,
    rpcCounts: { ownershipReads: 1, financialWrites: 0, conversionBegins: 0, claims: 0, releases: 0 },
    previousUndispatchedWriter: pendingRpc });
  evidence.steps.push({ name: 'indeterminate FIN01 remains protected', status: 'PASS', activeOrder: stillProtected.activeOrder, writerCalls: pendingRpc });
  }

  evidence.rpcCalls = rpcCalls.map(rpcEvidenceCall);
  evidence.status = 'PASS';
  const evidenceFilename = zombie ? `r21-${variant}.json` : dynamicChunkFailureOnly ? 'dynamic-chunk-failure-browser.json'
    : freeLocalCashOnly ? 'free-local-cash-browser.json' : cloudAuthorityOnly ? 'cloud-authority-browser.json' : causalReproOnly
    ? 'loy-r6-bootstrap-base-reproduction.json'
    : (acquisitionReproOnly ? 'loy-r7-historical-base-reproduction.json' : 'loy-r4-ecommerce-pos.json');
  await writeFile(join(output, evidenceFilename), serializeSafeEvidence(evidence));
  process.stdout.write(`LOY-FIX integrated Store POS acceptance PASS: ${join(output, evidenceFilename)}\n`);
} catch (error) {
  evidence.status = 'FAIL';
  evidence.error = { name: error?.name, message: String(error?.message || error), stack: error?.stack || null };
  evidence.browserDiagnostics = {
    pageErrors: browserDiagnostics.pageErrors.slice(-20),
    consoleErrors: browserDiagnostics.consoleErrors.slice(-30),
    failedRequests: browserDiagnostics.failedRequests.slice(-30),
    badResponses: browserDiagnostics.badResponses.slice(-30),
    page: page ? await page.evaluate(() => ({ url: location.pathname,
      bodyText: document.body?.innerText?.slice(0, 2000) || '',
      scripts: [...document.scripts].map(script => new URL(script.src, location.href).pathname) })).catch(() => null) : null
  };
  if (dynamicChunkFailureOnly) {
    evidence.dynamicChunkFailure = {
      status: 'FAIL', chunkPath: preparationChunkPath,
      responseStatuses: preparationChunkResponses.map(item => item.status),
      responses: preparationChunkResponses,
      browserLogs: dynamicChunkBrowserLogs,
      preparationTrace: page ? await readPreparationTrace(page).catch(() => null) : null,
      shownMessages: page ? await page.evaluate(() => globalThis.__loyR4ShownMessages || null).catch(() => null) : null,
      toastNodes: page ? await page.evaluate(() => Array.from(document.querySelectorAll('[role="status"], [aria-live]'))
        .map(node => ({ role: node.getAttribute('role'), live: node.getAttribute('aria-live'), text: node.innerText || node.textContent || '' }))).catch(() => null) : null,
      userMessage: page ? await page.locator('#message-modal').innerText().catch(() => null) : null
    };
  }
  if (page) {
    evidence.ui = await page.locator('body').innerText().catch(() => null);
    evidence.uiEvidence = await page.evaluate(() => globalThis.loyR3POS?.readEvidence()).catch(() => null);
    const screenshotFilename = acquisitionReproOnly
      ? 'loy-r7-historical-base-failure.png'
      : (causalReproOnly ? 'loy-r6-bootstrap-base-failure.png' : 'loy-r4-ecommerce-pos-failure.png');
    await page.screenshot({ path: join(output, screenshotFilename), fullPage: true }).catch(() => {});
  }
  evidence.rpcCalls = rpcCalls.map(rpcEvidenceCall);
  const evidenceFilename = zombie ? `r21-${variant}.json` : dynamicChunkFailureOnly ? 'dynamic-chunk-failure-browser.json'
    : freeLocalCashOnly ? 'free-local-cash-browser.json' : cloudAuthorityOnly ? 'cloud-authority-browser.json' : causalReproOnly
    ? 'loy-r6-bootstrap-base-reproduction.json'
    : (acquisitionReproOnly ? 'loy-r7-historical-base-reproduction.json' : 'loy-r4-ecommerce-pos.json');
  await writeFile(join(output, evidenceFilename), serializeSafeEvidence(evidence));
  throw error;
} finally {
  if (armedRpcBarrier) {
    const barrier = armedRpcBarrier;
    armedRpcBarrier = null;
    barrier.release();
  }
  await browser?.close();
  server?.close();
}
