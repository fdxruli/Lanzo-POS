import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createManageImageUploadLifecycleHandler } from './handler.mjs';

const LICENSE_KEY = 'synthetic-license-key';
const LICENSE_ID = '0fefc2bb-89fa-48ea-8e66-a098281f2170';
const hash = createHash('sha256').update(LICENSE_KEY).digest('hex');
const request = (body) => new Request('https://edge.invalid/manage-image-upload-lifecycle', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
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

function makeHandler({
  actorContext = admin(),
  contextError = null,
  lookup = { data: { purpose: 'product-image', license_id: LICENSE_ID, status: 'pending' }, error: null },
  retained = true,
  claimed = { data: [], error: null },
  removeError = null,
  finish = { data: true, error: null }
} = {}) {
  const state = { rpcCalls: [], storageRemovals: [], lookupFilters: [], auditRows: [], events: [] };
  const supabase = {
    rpc: async (name, args) => {
      state.rpcCalls.push([name, args]);
      if (name === 'enforce_pos_rpc_rate_limit_v2') return { data: { allowed: true }, error: null };
      if (name === 'validate_pos_rpc_rate_limit_context') return { data: actorContext, error: contextError };
      if (name === 'retain_storage_image_upload') return { data: retained, error: null };
      if (name === 'retain_storage_image_uploads') return { data: args.p_object_paths.length, error: null };
      if (name === 'claim_stale_storage_image_uploads') return claimed;
      if (name === 'finish_storage_image_upload_reconciliation') return finish;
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
        remove: async (paths) => {
          state.storageRemovals.push([bucket, paths]);
          return { error: removeError, data: removeError ? null : paths.map((name) => ({ name })) };
        }
      })
    }
  };
  const handler = createManageImageUploadLifecycleHandler({
    getEnv: (name) => ({ SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test-only-key' })[name],
    createClient: () => supabase,
    logger: { warn: (...args) => state.events.push(args) }
  });
  return { handler, state };
}

test('retain requires same-tenant ledger ownership and canonical purpose authorization', async () => {
  const objectPath = `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abc.webp`;
  const positive = makeHandler();
  const response = await positive.handler(request(baseBody('retain', { object_path: objectPath })));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, retained: true });
  assert.equal(positive.state.rpcCalls.at(-1)[0], 'retain_storage_image_upload');
  assert.equal(positive.state.storageRemovals.length, 0);
  assert.equal(positive.state.auditRows[0].status, 'authorized');
  assert.equal(positive.state.auditRows[0].metadata.lifecycle_action, 'retain');
  assert.equal(JSON.stringify(positive.state.events).includes(objectPath), false);

  const otherTenant = makeHandler({ lookup: { data: { purpose: 'product-image', license_id: 'another-tenant', status: 'pending' }, error: null } });
  const denied = await otherTenant.handler(request(baseBody('retain', { object_path: objectPath })));
  assert.equal(denied.status, 403);
  assert.equal(otherTenant.state.rpcCalls.some(([name]) => name === 'retain_storage_image_upload'), false);
});

test('retention rejects arbitrary paths, profile and misc permission gaps, expired sessions and dependency failures', async () => {
  const arbitrary = makeHandler();
  const badPath = await arbitrary.handler(request(baseBody('retain', { object_path: 'https://someone-else/image.png' })));
  assert.equal(badPath.status, 400);
  assert.equal(arbitrary.state.lookupFilters.length, 0);

  const staffNoProducts = makeHandler({ actorContext: admin({ actor_type: 'staff', actor_key: 'synthetic-staff', actor_permissions: {}, device_mode: 'staff_only' }) });
  const objectPath = `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abc.webp`;
  const permissionDenied = await staffNoProducts.handler(request(baseBody('retain', { object_path: objectPath })));
  assert.equal(permissionDenied.status, 403);
  assert.equal(staffNoProducts.state.rpcCalls.some(([name]) => name === 'retain_storage_image_upload'), false);

  const expired = makeHandler({ actorContext: { success: false, allowed: false, code: 'ACTOR_SESSION_EXPIRED' } });
  assert.equal((await expired.handler(request(baseBody('reconcile')))).status, 401);
  const incompleteAuthority = makeHandler({ actorContext: admin({ license_id: null }) });
  assert.equal((await incompleteAuthority.handler(request(baseBody('reconcile')))).status, 403);
  assert.equal(incompleteAuthority.state.rpcCalls.some(([name]) => name === 'claim_stale_storage_image_uploads'), false);
  const unavailable = makeHandler({ contextError: { code: 'PGRST000' } });
  assert.equal((await unavailable.handler(request(baseBody('reconcile')))).status, 503);
});

test('local pending product protection is tenant-scoped, bounded and audit-visible', async () => {
  const objectPath = `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abc.webp`;
  const harness = makeHandler({ lookup: { data: null, rows: [{
    object_path: objectPath, purpose: 'product-image', license_id: LICENSE_ID, status: 'pending'
  }], error: null } });
  const response = await harness.handler(request(baseBody('protect', { object_paths: [objectPath, objectPath] })));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, protected: 1 });
  const retain = harness.state.rpcCalls.find(([name]) => name === 'retain_storage_image_uploads');
  assert.deepEqual(retain[1].p_object_paths, [objectPath]);
  assert.equal(harness.state.storageRemovals.length, 0);
  assert.equal(harness.state.auditRows[0].metadata.lifecycle_action, 'protect_local_pending_products');

  const crossTenant = makeHandler();
  const denied = await crossTenant.handler(request(baseBody('protect', {
    object_paths: [`public_uploads/${'b'.repeat(64)}/product-image/12345678-1234-1234-1234-123456789abc.webp`]
  })));
  assert.equal(denied.status, 403);
  assert.equal(crossTenant.state.rpcCalls.some(([name]) => name === 'retain_storage_image_uploads'), false);

  const arbitrary = makeHandler();
  const invalid = await arbitrary.handler(request(baseBody('protect', { object_paths: ['https://other-tenant.invalid/image.webp'] })));
  assert.equal(invalid.status, 400);
  assert.equal(arbitrary.state.rpcCalls.some(([name]) => name === 'retain_storage_image_uploads'), false);
});

test('reconcile removes only server-persisted branding purposes through Storage API', async () => {
  const logoPath = `public_uploads/${hash}/business-logo/12345678-1234-1234-1234-123456789abc.webp`;
  const invalidPath = `public_uploads/${'b'.repeat(64)}/business-logo/12345678-1234-1234-1234-123456789abc.webp`;
  const harness = makeHandler({ claimed: { data: [
    { object_path: logoPath, purpose: 'business-logo' },
    { object_path: invalidPath, purpose: 'business-logo' },
    { object_path: `public_uploads/${hash}/product-image/12345678-1234-1234-1234-123456789abd.webp`, purpose: 'product-image' },
    { object_path: `public_uploads/${hash}/misc/12345678-1234-1234-1234-123456789abc.webp`, purpose: 'misc' }
  ], error: null } });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 4, removed: 1 });
  assert.deepEqual(harness.state.storageRemovals, [['images', [logoPath]]]);
  assert.equal(harness.state.auditRows[0].metadata.storage_removed, true);
  assert.equal(harness.state.auditRows[0].object_path, logoPath);
  const claim = harness.state.rpcCalls.find(([name]) => name === 'claim_stale_storage_image_uploads');
  assert.deepEqual(claim[1].p_allowed_purposes, ['business-logo', 'business-cover']);
  assert.equal(JSON.stringify(harness.state.events).includes(logoPath), false);
});

test('failed Storage removal returns a deleting claim to bounded retry state', async () => {
  const logoPath = `public_uploads/${hash}/business-logo/12345678-1234-1234-1234-123456789abc.webp`;
  const harness = makeHandler({
    claimed: { data: [{ object_path: logoPath, purpose: 'business-logo' }], error: null },
    removeError: { code: 'storage_unavailable' },
    finish: { data: true, error: null }
  });
  const response = await harness.handler(request(baseBody('reconcile')));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, reconciled: 1, removed: 0 });
  const finish = harness.state.rpcCalls.find(([name]) => name === 'finish_storage_image_upload_reconciliation');
  assert.equal(finish[1].p_removed, false);
});
