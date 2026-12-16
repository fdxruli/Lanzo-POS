import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthorizeImageUploadHandler } from './handler.mjs';

const validRequest = (overrides = {}) => ({
  license_key: 'synthetic-license-key',
  device_fingerprint: 'synthetic-device',
  security_token: 'synthetic-device-token',
  staff_session_token: 'synthetic-actor-session',
  purpose: 'product-image',
  filename: 'photo.webp',
  mime_type: 'image/webp',
  size_bytes: 1200,
  ...overrides
});

const adminContext = (overrides = {}) => ({
  success: true,
  allowed: true,
  license_id: '0fefc2bb-89fa-48ea-8e66-a098281f2170',
  actor_type: 'admin',
  actor_key: 'synthetic-admin',
  actor_permissions: {},
  device_mode: 'admin_only',
  features: { ecommerce_branding_customization: 'advanced' },
  ...overrides
});

function makeHandler({
  actorContext = adminContext(),
  contextError = null,
  rateLimit = { allowed: true },
  rateError = null,
  lifecycleError = null,
  signedError = null
} = {}) {
  const state = {
    signedUrlCalls: 0,
    lifecycleInsertCalls: 0,
    lifecycleStatuses: [],
    auditRows: [],
    rpcCalls: []
  };
  const supabase = {
    rpc: async (name) => {
      state.rpcCalls.push(name);
      if (name === 'enforce_pos_rpc_rate_limit_v2') return { data: rateLimit, error: rateError };
      if (name === 'validate_pos_rpc_rate_limit_context') return { data: actorContext, error: contextError };
      throw new Error(`Unexpected RPC ${name}`);
    },
    from: (table) => ({
      insert: async (row) => {
        if (table === 'storage_upload_audit') state.auditRows.push(row);
        if (table === 'storage_image_upload_lifecycle') {
          state.lifecycleInsertCalls += 1;
          if (!lifecycleError) state.lifecycleStatuses.push(row.status);
        }
        return { error: table === 'storage_image_upload_lifecycle' ? lifecycleError : null };
      }
    }),
    storage: {
      from: (bucket) => ({
        createSignedUploadUrl: async (path) => {
          assert.equal(bucket, 'images');
          assert.match(path, /^public_uploads\/[a-f0-9]{64}\//u);
          state.signedUrlCalls += 1;
          return signedError
            ? { error: signedError, data: null }
            : { error: null, data: { token: 'synthetic-upload-token', signedUrl: 'https://signed.invalid/synthetic' } };
        }
      })
    }
  };
  const handler = createAuthorizeImageUploadHandler({
    getEnv: (name) => ({ SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test-only-service-key' })[name],
    createClient: () => supabase,
    logger: { warn() {} }
  });
  return { handler, state };
}

const post = (body) => new Request('https://edge.invalid/authorize-image-upload', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});
const responseBody = async (response) => response.json();

test('handler returns a signed credential only after canonical Admin authority and lifecycle registration', async () => {
  const { handler, state } = makeHandler();
  const response = await handler(post(validRequest({ actor_type: 'admin', actor_permissions: { products: true } })));
  const body = await responseBody(response);

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.token, 'synthetic-upload-token');
  assert.equal(state.lifecycleInsertCalls, 1);
  assert.deepEqual(state.lifecycleStatuses, ['retained']);
  assert.equal(state.signedUrlCalls, 1);
  assert.deepEqual(state.rpcCalls, ['enforce_pos_rpc_rate_limit_v2', 'validate_pos_rpc_rate_limit_context']);
  assert.equal(state.auditRows.at(-1).status, 'authorized');
  assert.equal(JSON.stringify(state.auditRows).includes('synthetic-actor-session'), false);
});

test('upload signing does not depend on destructive reconciliation control', async () => {
  const { handler, state } = makeHandler();
  const response = await handler(post(validRequest({ purpose: 'business-logo', filename: 'logo.webp' })));
  const body = await responseBody(response);
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(state.signedUrlCalls, 1);
  assert.equal(state.lifecycleInsertCalls, 1);
  assert.deepEqual(state.rpcCalls, ['enforce_pos_rpc_rate_limit_v2', 'validate_pos_rpc_rate_limit_context']);
  assert.equal(state.rpcCalls.includes('claim_stale_storage_image_uploads'), false);
});

test('policy denials return 403 without a signed URL or lifecycle object', async () => {
  const { handler, state } = makeHandler({
    actorContext: adminContext({
      actor_type: 'staff',
      actor_key: 'synthetic-staff',
      actor_permissions: { products: false },
      device_mode: 'staff_only'
    })
  });
  const response = await handler(post(validRequest({ actor_type: 'admin', actor_permissions: { products: true } })));
  const body = await responseBody(response);

  assert.equal(response.status, 403);
  assert.equal(body.code, 'STORAGE_UPLOAD_NOT_ALLOWED');
  assert.equal('token' in body, false);
  assert.equal('signed_url' in body, false);
  assert.equal(state.lifecycleInsertCalls, 0);
  assert.equal(state.signedUrlCalls, 0);
  assert.equal(state.auditRows.at(-1).status, 'rejected');
});

test('the handler integration matrix covers Admin, Staff, entitlement and purpose contracts', async () => {
  const cases = [
    ['admin_business_logo', adminContext(), 'business-logo', true],
    ['admin_only', adminContext({ actor_type: 'admin', device_mode: 'admin_only' }), 'profile-image', true],
    ['admin_shared', adminContext({ actor_type: 'admin', device_mode: 'shared' }), 'misc', true],
    ['admin_staff_only_device_denied', adminContext({ actor_type: 'admin', device_mode: 'staff_only' }), 'product-image', false],
    ['admin_cover_basic_denied', adminContext({ actor_type: 'admin', features: { ecommerce_branding_customization: 'basic' } }), 'business-cover', false],
    ['admin_cover_advanced', adminContext({ actor_type: 'admin', features: { ecommerce_branding_customization: 'advanced' } }), 'business-cover', true],
    ['admin_cover_advanced_shared', adminContext({ actor_type: 'admin', device_mode: 'shared', features: { ecommerce_branding_customization: 'advanced' } }), 'business-cover', true],
    ['staff_product', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'staff_only' }), 'product-image', true],
    ['staff_category_shared', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'shared' }), 'category-image', true],
    ['staff_restaurant', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'staff_only' }), 'restaurant-item-image', true],
    ['staff_product_without_permission', adminContext({ actor_type: 'staff', actor_permissions: {}, device_mode: 'staff_only' }), 'product-image', false],
    ['staff_category_without_permission', adminContext({ actor_type: 'staff', actor_permissions: {}, device_mode: 'shared' }), 'category-image', false],
    ['staff_restaurant_without_permission', adminContext({ actor_type: 'staff', actor_permissions: {}, device_mode: 'staff_only' }), 'restaurant-item-image', false],
    ['staff_profile_denied', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'staff_only' }), 'profile-image', false],
    ['staff_misc_denied', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'shared' }), 'misc', false],
    ['staff_logo_settings_data', adminContext({ actor_type: 'staff', actor_permissions: { settings_data: true }, device_mode: 'staff_only' }), 'business-logo', true],
    ['staff_logo_basic_shared', adminContext({ actor_type: 'staff', actor_permissions: { settings_data: true }, device_mode: 'shared', features: { ecommerce_branding_customization: 'basic' } }), 'business-logo', true],
    ['staff_logo_ecom', adminContext({ actor_type: 'staff', actor_permissions: { settings: true, ecommerce: true }, device_mode: 'shared' }), 'business-logo', true],
    ['staff_logo_missing_ecom', adminContext({ actor_type: 'staff', actor_permissions: { settings: true }, device_mode: 'shared' }), 'business-logo', false],
    ['staff_cover_all_permissions', adminContext({ actor_type: 'staff', actor_permissions: { settings: true, ecommerce: true }, device_mode: 'staff_only' }), 'business-cover', true],
    ['staff_cover_missing_settings', adminContext({ actor_type: 'staff', actor_permissions: { ecommerce: true }, device_mode: 'staff_only' }), 'business-cover', false],
    ['staff_cover_missing_ecommerce', adminContext({ actor_type: 'staff', actor_permissions: { settings: true }, device_mode: 'staff_only' }), 'business-cover', false],
    ['staff_cover_basic_denied', adminContext({ actor_type: 'staff', actor_permissions: { settings: true, ecommerce: true }, device_mode: 'staff_only', features: { ecommerce_branding_customization: 'basic' } }), 'business-cover', false],
    ['staff_cover_advanced_shared', adminContext({ actor_type: 'staff', actor_permissions: { settings: true, ecommerce: true }, device_mode: 'shared', features: { ecommerce_branding_customization: 'advanced' } }), 'business-cover', true],
    ['wrong_device_mode', adminContext({ actor_type: 'staff', actor_permissions: { products: true }, device_mode: 'admin_only' }), 'product-image', false],
    ['manipulated_permission_type', adminContext({ actor_type: 'staff', actor_permissions: { products: 'true' }, device_mode: 'staff_only' }), 'product-image', false],
    ['unknown_purpose', adminContext(), 'unknown-purpose', false]
  ];

  for (const [name, actorContext, purpose, allowed] of cases) {
    const { handler, state } = makeHandler({ actorContext });
    const filename = purpose === 'business-cover' ? 'cover.webp' : 'photo.webp';
    const response = await handler(post(validRequest({ purpose, filename })));
    const body = await responseBody(response);
    assert.equal(response.status, allowed ? 200 : 403, name);
    assert.equal(state.signedUrlCalls, allowed ? 1 : 0, name);
    assert.equal(state.lifecycleInsertCalls, allowed ? 1 : 0, name);
    if (allowed) {
      assert.deepEqual(state.lifecycleStatuses, [purpose === 'product-image' ? 'retained' : 'pending'], name);
    }
    assert.equal('token' in body, allowed, name);
    assert.equal('signed_url' in body, allowed, name);
    if (!allowed) assert.equal(body.code, 'STORAGE_UPLOAD_NOT_ALLOWED', name);
  }
});

test('the handler re-evaluates changed canonical actor permissions and entitlements on each request', async () => {
  const canonical = adminContext({
    actor_type: 'staff',
    actor_key: 'synthetic-staff',
    actor_permissions: { settings: true, ecommerce: true },
    device_mode: 'shared',
    features: { ecommerce_branding_customization: 'advanced' }
  });
  const { handler, state } = makeHandler({ actorContext: canonical });
  const coverRequest = () => post(validRequest({ purpose: 'business-cover', filename: 'cover.webp' }));

  assert.equal((await handler(coverRequest())).status, 200);
  canonical.features.ecommerce_branding_customization = 'basic';
  assert.equal((await handler(coverRequest())).status, 403);
  canonical.features.ecommerce_branding_customization = 'advanced';
  canonical.actor_permissions.ecommerce = false;
  assert.equal((await handler(coverRequest())).status, 403);
  assert.equal(state.signedUrlCalls, 1);
  assert.equal(state.lifecycleInsertCalls, 1);
});

test('malformed JSON shapes and MIME-extension mismatches fail before authority or storage', async () => {
  for (const input of ['null', '[]', '"text"', '{']) {
    const { handler, state } = makeHandler();
    const response = await handler(new Request('https://edge.invalid/authorize-image-upload', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: input
    }));
    assert.equal(response.status, 400);
    assert.equal(state.signedUrlCalls, 0);
    assert.equal(state.lifecycleInsertCalls, 0);
  }
  const { handler, state } = makeHandler();
  const response = await handler(post(validRequest({ filename: 'image.png', mime_type: 'image/jpeg' })));
  assert.equal(response.status, 400);
  assert.equal((await responseBody(response)).code, 'INVALID_IMAGE_TYPE');
  assert.equal(state.rpcCalls.length, 0);
  assert.equal(state.signedUrlCalls, 0);
});

test('rate limits and authority failures preserve their response classes', async () => {
  const limited = makeHandler({ rateLimit: { allowed: false, code: 'STORAGE_UPLOAD_RATE_LIMITED', retry_after_seconds: 60 } });
  const limitedResponse = await limited.handler(post(validRequest()));
  assert.equal(limitedResponse.status, 429);
  assert.equal((await responseBody(limitedResponse)).code, 'STORAGE_UPLOAD_RATE_LIMITED');
  assert.equal(limited.state.signedUrlCalls, 0);

  const absentSession = makeHandler({ actorContext: { success: false, allowed: false, code: 'ACTOR_SESSION_REQUIRED' } });
  const sessionResponse = await absentSession.handler(post(validRequest()));
  assert.equal(sessionResponse.status, 401);
  assert.equal((await responseBody(sessionResponse)).code, 'ACTOR_SESSION_REQUIRED');
  assert.equal(absentSession.state.signedUrlCalls, 0);

  for (const [code, status] of [['STAFF_SESSION_EXPIRED', 401], ['ACTOR_SESSION_AMBIGUOUS', 401], ['STAFF_USER_INACTIVE', 403]]) {
    const denied = makeHandler({ actorContext: { success: false, allowed: false, code } });
    const response = await denied.handler(post(validRequest()));
    assert.equal(response.status, status, code);
    assert.equal((await responseBody(response)).code, code);
    assert.equal(denied.state.signedUrlCalls, 0);
    assert.equal(denied.state.lifecycleInsertCalls, 0);
  }

  const tenantMismatch = makeHandler({ actorContext: { success: false, allowed: false, code: 'DEVICE_NOT_ALLOWED' } });
  const tenantResponse = await tenantMismatch.handler(post(validRequest()));
  assert.equal(tenantResponse.status, 403);
  assert.equal((await responseBody(tenantResponse)).code, 'DEVICE_NOT_ALLOWED');
  assert.equal(tenantMismatch.state.signedUrlCalls, 0);

  for (const [code, status] of [
    ['LICENSE_NOT_FOUND', 403],
    ['LICENSE_NOT_ACTIVE', 403],
    ['LICENSE_EXPIRED', 403],
    ['DEVICE_NOT_ACTIVE', 403],
    ['DEVICE_TOKEN_INVALID', 403],
    ['STAFF_SESSION_INVALID', 401]
  ]) {
    const denied = makeHandler({ actorContext: { success: false, allowed: false, code } });
    const response = await denied.handler(post(validRequest()));
    assert.equal(response.status, status, code);
    assert.equal((await responseBody(response)).code, code);
    assert.equal(denied.state.signedUrlCalls, 0);
    assert.equal(denied.state.lifecycleInsertCalls, 0);
  }

  const dependencyFailure = makeHandler({ contextError: { code: 'PGRST000' } });
  const dependencyResponse = await dependencyFailure.handler(post(validRequest()));
  assert.equal(dependencyResponse.status, 503);
  assert.equal((await responseBody(dependencyResponse)).code, 'AUTHORITY_CHECK_UNAVAILABLE');
  assert.equal(dependencyFailure.state.signedUrlCalls, 0);
});

test('missing authority inputs retain validation and authentication error classes', async () => {
  const { handler } = makeHandler();
  for (const [overrides, status, code] of [
    [{ license_key: '' }, 400, 'LICENSE_KEY_REQUIRED'],
    [{ device_fingerprint: '' }, 400, 'DEVICE_FINGERPRINT_REQUIRED'],
    [{ security_token: '' }, 403, 'DEVICE_TOKEN_REQUIRED'],
    [{ staff_session_token: '' }, 401, 'ACTOR_SESSION_REQUIRED']
  ]) {
    const response = await handler(post(validRequest(overrides)));
    assert.equal(response.status, status, code);
    assert.equal((await responseBody(response)).code, code);
  }
});

test('lifecycle registry failure and Storage signer failure never return credentials', async () => {
  const registryFailure = makeHandler({ lifecycleError: { code: '42501' } });
  const registryResponse = await registryFailure.handler(post(validRequest()));
  assert.equal(registryResponse.status, 503);
  assert.equal(registryFailure.state.signedUrlCalls, 0);

  const signedFailure = makeHandler({ signedError: { code: 'storage_unavailable' } });
  const signedResponse = await signedFailure.handler(post(validRequest()));
  assert.equal(signedResponse.status, 500);
  assert.equal('token' in await responseBody(signedResponse), false);
  assert.equal(signedFailure.state.lifecycleInsertCalls, 1);
});
