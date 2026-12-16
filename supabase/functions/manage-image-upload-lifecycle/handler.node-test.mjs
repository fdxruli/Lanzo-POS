import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createManageImageUploadLifecycleHandler } from './handler.mjs';

const LICENSE_KEY = 'synthetic-license-key';
const LICENSE_ID = '0fefc2bb-89fa-48ea-8e66-a098281f2170';
const WORKER_TOKEN = 'a'.repeat(64);
const hash = createHash('sha256').update(LICENSE_KEY).digest('hex');
const request = (body, headers = {}) => new Request('https://edge.invalid/manage-image-upload-lifecycle', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
});
const baseBody = (action, extra = {}) => ({
  license_key: LICENSE_KEY,
  device_fingerprint: 'synthetic-device',
  security_token: 'synthetic-device-token',
  staff_session_token: 'synthetic-session',
  action,
  ...extra
});
const admin = (overrides = {}) => ({
  success: true,
  allowed: true,
  license_id: LICENSE_ID,
  actor_type: 'admin',
  actor_key: 'synthetic-admin',
  actor_permissions: {},
  device_mode: 'admin_only',
  features: { ecommerce_branding_customization: 'advanced' },
  ...overrides
});
const claim = (purpose = 'business-logo', overrides = {}) => ({
  object_path: `public_uploads/${hash}/${purpose}/12345678-1234-1234-1234-123456789abc.webp`,
  license_key_hash: hash,
  purpose,
  claim_token: '11111111-1111-4111-8111-111111111111',
  claim_generation: 1,
  ...overrides
});
const missingObject = { status: 404, statusCode: 'NoSuchKey', code: 'NoSuchKey' };

function makeHandler({
  actorContext = admin(),
  contextError = null,
  lookup = { data: { purpose: 'product-image', license_id: LICENSE_ID, status: 'retained' }, error: null },
  claimed = { data: [], error: null },
  workerLease = '22222222-2222-4222-8222-222222222222',
  objectExists = true,
  infoResults = [],
  removeResult = { error: null },
  removeEffect = 'none',
  finishResult = { data: true, error: null },
  reconciliationEnabled = true,
  rpcOverrides = {}
} = {}) {
  const state = {
    rpcCalls: [], storageRemovals: [], storageInfos: [], lookupFilters: [], auditRows: [], events: [],
    objects: new Set(), createdClients: 0
  };
  if (objectExists) {
    for (const row of claimed.data || []) if (row?.object_path) state.objects.add(row.object_path);
  }
  const supabase = {
    rpc: async (name, args) => {
      state.rpcCalls.push([name, args]);
      if (rpcOverrides[name]) return rpcOverrides[name](args, state);
      if (name === 'enforce_pos_rpc_rate_limit_v2') return { data: { allowed: true }, error: null };
      if (name === 'validate_pos_rpc_rate_limit_context') return { data: actorContext, error: contextError };
      if (name === 'claim_stale_storage_image_uploads') {
        // This models the canonical SQL claim gate. The handler never owns a
        // separate switch and cannot turn a disabled empty claim into Storage IO.
        return reconciliationEnabled ? claimed : { data: [], error: null };
      }
      if (name === 'finish_storage_image_upload_reconciliation') return finishResult;
      if (name === 'acquire_storage_image_reconciliation_worker') return { data: workerLease, error: null };
      if (name === 'release_storage_image_reconciliation_worker') return { data: true, error: null };
      if (name === 'begin_storage_image_reconciliation_run') return { data: '33333333-3333-4333-8333-333333333333', error: null };
      if (name === 'finish_storage_image_reconciliation_run') return { data: true, error: null };
      throw new Error(`Unexpected RPC ${name}`);
    },
    from: (table) => ({
      insert: async (row) => {
        if (table === 'storage_upload_audit') state.auditRows.push(row);
        return { error: null };
      },
      select: () => ({
        eq(column, value) {
          state.lookupFilters.push([table, column, value]);
          return this;
        },
        in(column, values) {
          state.lookupFilters.push([table, column, values]);
          return this;
        },
        maybeSingle: async () => lookup,
        then(resolve, reject) {
          return Promise.resolve({ data: lookup.rows || (lookup.data ? [lookup.data] : []), error: lookup.error }).then(resolve, reject);
        }
      })
    }),
    storage: {
      from: (bucket) => ({
        info: async (path) => {
          state.storageInfos.push([bucket, path]);
          const next = infoResults.shift();
          if (typeof next === 'function') return next({ state, path });
          if (next) return next;
          return state.objects.has(path)
            ? { data: { id: path, size: 189 }, error: null }
            : { data: null, error: missingObject };
        },
        remove: async (paths) => {
          state.storageRemovals.push([bucket, paths]);
          if (removeEffect === 'remove-before-error') paths.forEach((path) => state.objects.delete(path));
          if (removeEffect === 'throw-after-remove') {
            paths.forEach((path) => state.objects.delete(path));
            throw new Error('transport response lost');
          }
          if (removeEffect === 'remove') paths.forEach((path) => state.objects.delete(path));
          if (removeResult.rawResult) return removeResult.rawResult;
          return removeResult.error
            ? { error: removeResult.error, data: null }
            : { error: null, data: paths.map((name) => ({ name })) };
        }
      })
    }
  };
  const handler = createManageImageUploadLifecycleHandler({
    getEnv: (name) => ({
      SUPABASE_URL: 'https://supabase.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'test-only-key',
      IMAGE_LIFECYCLE_WORKER_TOKEN: WORKER_TOKEN
    })[name],
    createClient: () => { state.createdClients += 1; return supabase; },
    logger: { warn: (...args) => state.events.push(args) }
  });
  return { handler, state };
}

test('legacy retain is a read-only acknowledgement limited to protected product images', async () => {
  const productPath = `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abc.webp`;
  const product = makeHandler({ lookup: { data: {
    purpose: 'product-image', license_id: LICENSE_ID, status: 'retained'
  }, error: null } });
  const response = await product.handler(request(baseBody('retain', { object_path: productPath })));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, retained: true });
  assert.equal(product.state.rpcCalls.some(([name]) => name.startsWith('retain_storage_image_upload')), false);

  const brandPath = `public_uploads/${hash}/business-logo/12345678-1234-1234-1234-123456789abc.webp`;
  const brand = makeHandler({ lookup: { data: {
    purpose: 'business-logo', license_id: LICENSE_ID, status: 'pending'
  }, error: null } });
  assert.equal((await brand.handler(request(baseBody('retain', { object_path: brandPath })))).status, 403);
  assert.equal(brand.state.rpcCalls.some(([name]) => name.startsWith('retain_storage_image_upload')), false);
});

test('legacy offline protection acknowledges rows already protected before signing without writing', async () => {
  const productPath = `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abc.webp`;
  const harness = makeHandler({ lookup: { data: null, rows: [{
    object_path: productPath, purpose: 'product-image', license_id: LICENSE_ID, status: 'retained'
  }], error: null } });
  const response = await harness.handler(request(baseBody('protect', { object_paths: [productPath, productPath] })));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, protected: 1 });
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'retain_storage_image_uploads'), false);
});

test('actor reconciliation uses Storage info/remove and finalizes a confirmed removal with fencing', async () => {
  const logo = claim();
  const harness = makeHandler({ claimed: { data: [logo], error: null }, removeEffect: 'remove' });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 1, absent: 0, uncertain: 0 });
  assert.deepEqual(harness.state.storageInfos, [['images', logo.object_path]]);
  assert.deepEqual(harness.state.storageRemovals, [['images', [logo.object_path]]]);
  const finish = harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation');
  assert.equal(finish[1].p_outcome, 'removed');
  assert.equal(finish[1].p_claim_token, logo.claim_token);
  assert.equal(finish[1].p_claim_generation, logo.claim_generation);
  assert.equal(JSON.stringify(harness.state.events).includes(logo.object_path), false);
});

test('an authorized Admin opportunistic reconciliation cannot claim or delete while the global switch is off', async () => {
  const harness = makeHandler({ claimed: { data: [claim()], error: null }, reconciliationEnabled: false });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 0, removed: 0, absent: 0, uncertain: 0 });
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'claim_stale_storage_image_uploads'), true);
  assert.equal(harness.state.storageInfos.length, 0);
  assert.equal(harness.state.storageRemovals.length, 0);
});

test('an authenticated scheduled worker cannot claim or delete while the global switch is off', async () => {
  const harness = makeHandler({ claimed: { data: [claim()], error: null }, reconciliationEnabled: false });
  const response = await harness.handler(request({}, { 'x-image-lifecycle-worker-token': WORKER_TOKEN }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 0, removed: 0, absent: 0, uncertain: 0 });
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'claim_stale_storage_image_uploads'), true);
  assert.equal(harness.state.storageInfos.length, 0);
  assert.equal(harness.state.storageRemovals.length, 0);
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'finish_storage_image_reconciliation_run'), true);
});

test('a missing or unreadable global switch fails closed when the canonical claim RPC errors', async () => {
  for (const error of [
    { code: 'PGRST202' },
    { code: 'XX000', message: 'control unavailable' }
  ]) {
    const harness = makeHandler({
      rpcOverrides: {
        claim_stale_storage_image_uploads: async () => ({ data: null, error })
      }
    });
    const response = await harness.handler(request(baseBody('reconcile')));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'STORAGE_UPLOAD_FAILED');
    assert.equal(harness.state.storageInfos.length, 0);
    assert.equal(harness.state.storageRemovals.length, 0);
  }
});

test('physical deletion followed by a lost response is verified absent, never returned to pending', async () => {
  const logo = claim();
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    removeResult: { error: { status: 503, code: 'ServiceUnavailable' } },
    removeEffect: 'remove-before-error'
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 1, uncertain: 0 });
  assert.equal(harness.state.objects.has(logo.object_path), false);
  assert.equal(harness.state.storageInfos.length, 2);
  const finish = harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation');
  assert.equal(finish[1].p_outcome, 'absent');
});

test('a transport rejection after the Storage side effect is recovered by an independent info check', async () => {
  const logo = claim('business-cover');
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    removeEffect: 'throw-after-remove'
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 1, uncertain: 0 });
  assert.equal(harness.state.objects.has(logo.object_path), false);
  assert.equal(harness.state.storageInfos.length, 2);
  assert.equal(harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation')[1].p_outcome, 'absent');
});

test('an incomplete successful remove response is verified before finalization', async () => {
  const logo = claim();
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    removeEffect: 'remove-before-error',
    removeResult: { rawResult: { data: null, error: null } }
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 1, uncertain: 0 });
  assert.equal(harness.state.storageInfos.length, 2);
  assert.equal(harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation')[1].p_outcome, 'absent');
});

test('ambiguous removal stays non-referencable and can be retried after backoff', async () => {
  const logo = claim();
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    infoResults: [
      { data: { id: logo.object_path }, error: null },
      { data: null, error: { status: 503, statusCode: '503', code: 'NetworkError' } }
    ],
    removeResult: { error: { status: 503, code: 'ServiceUnavailable' } }
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 0, uncertain: 1 });
  const finish = harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation');
  assert.equal(finish[1].p_outcome, 'ambiguous');
  assert.equal(harness.state.storageRemovals.length, 1);
});

test('a retry whose first Storage check confirms NoSuchKey finalizes absence without remove', async () => {
  const logo = claim('business-cover', { claim_generation: 2 });
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    objectExists: false
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 1, uncertain: 0 });
  assert.equal(harness.state.storageInfos.length, 1);
  assert.equal(harness.state.storageRemovals.length, 0);
  const finish = harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation');
  assert.equal(finish[1].p_outcome, 'absent');
});

test('an unrelated Storage 404 does not masquerade as a missing object', async () => {
  const logo = claim();
  const harness = makeHandler({
    claimed: { data: [logo], error: null },
    infoResults: [{ data: null, error: { status: 404, statusCode: 'NoSuchBucket', code: 'NoSuchBucket' } }]
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0, absent: 0, uncertain: 1 });
  assert.equal(harness.state.storageRemovals.length, 0);
  assert.equal(harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation')[1].p_outcome, 'ambiguous');
});

test('worker mode requires the separate secret and rejects arbitrary request data', async () => {
  const denied = makeHandler();
  const noToken = await denied.handler(request({}));
  assert.equal(noToken.status, 400);
  assert.equal(denied.state.createdClients, 1);
  assert.equal(denied.state.rpcCalls.some(([name]) => name === 'validate_pos_rpc_rate_limit_context'), false);

  const badToken = makeHandler();
  assert.equal((await badToken.handler(request({}, { 'x-image-lifecycle-worker-token': 'wrong' }))).status, 403);
  assert.equal(badToken.state.createdClients, 0);

  const extraInput = makeHandler();
  assert.equal((await extraInput.handler(request({ license_key: LICENSE_KEY }, {
    'x-image-lifecycle-worker-token': WORKER_TOKEN
  }))).status, 400);
  assert.equal(extraInput.state.rpcCalls.length, 0);
});

test('scheduled reconciliation uses no commercial session and sweeps global branding after downgrade', async () => {
  const logo = claim();
  const cover = claim('business-cover', { object_path: `public_uploads/${hash}/business-cover/12345678-1234-1234-1234-123456789abd.webp` });
  const harness = makeHandler({
    claimed: { data: [logo, cover], error: null },
    removeEffect: 'remove'
  });
  const response = await harness.handler(request({}, { 'x-image-lifecycle-worker-token': WORKER_TOKEN }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 2, removed: 2, absent: 0, uncertain: 0 });
  const rpcNames = harness.state.rpcCalls.map(([name]) => name);
  assert.equal(rpcNames.includes('validate_pos_rpc_rate_limit_context'), false);
  assert.equal(rpcNames.includes('enforce_pos_rpc_rate_limit_v2'), false);
  const claimCall = harness.state.rpcCalls.find(([name]) => name === 'claim_stale_storage_image_uploads');
  assert.equal(claimCall[1].p_license_key_hash, null);
  assert.deepEqual(claimCall[1].p_allowed_purposes, ['business-logo', 'business-cover']);
  assert.equal(rpcNames.includes('finish_storage_image_reconciliation_run'), true);
  assert.equal(rpcNames.includes('release_storage_image_reconciliation_worker'), true);
  assert.equal(harness.state.auditRows.length, 0);
});

test('a concurrent scheduled invocation is skipped under the global worker lease', async () => {
  const harness = makeHandler({ workerLease: null });
  const response = await harness.handler(request({}, { 'x-image-lifecycle-worker-token': WORKER_TOKEN }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, skipped: 'already_running' });
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'claim_stale_storage_image_uploads'), false);
  assert.equal(harness.state.rpcCalls.some(([name]) => name === 'release_storage_image_reconciliation_worker'), false);
});
