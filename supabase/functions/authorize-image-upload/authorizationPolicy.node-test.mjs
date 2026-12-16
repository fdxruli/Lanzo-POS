import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { authorizeImageUploadPurpose } from './authorizationPolicy.mjs';

const indexSource = await readFile(new URL('./index.ts', import.meta.url), 'utf8');

test('Admin owner can upload each supported image purpose on a compatible device', () => {
  for (const purpose of [
    'business-logo',
    'product-image',
    'category-image',
    'restaurant-item-image',
    'profile-image',
    'misc'
  ]) {
    assert.equal(
      authorizeImageUploadPurpose({ actorType: 'admin', deviceMode: 'admin_only', purpose }).allowed,
      true,
      purpose
    );
    assert.equal(
      authorizeImageUploadPurpose({ actorType: 'admin', deviceMode: 'shared', purpose }).allowed,
      true,
      purpose
    );
  }
  assert.equal(
    authorizeImageUploadPurpose({
      actorType: 'admin',
      deviceMode: 'admin_only',
      effectiveFeatures: { ecommerce_branding_customization: 'advanced' },
      purpose: 'business-cover'
    }).allowed,
    true
  );
});

test('Staff with the exact products permission may upload product domain images', () => {
  for (const purpose of ['product-image', 'category-image', 'restaurant-item-image']) {
    assert.deepEqual(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions: { products: true },
        purpose
      }),
      { allowed: true, reason: 'STAFF_PERMISSION' }
    );
  }
});

test('Staff without an exact products permission is denied product domain images', () => {
  for (const actorPermissions of [
    {},
    { products: false },
    { products: 'true' },
    null
  ]) {
    assert.equal(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'staff_only',
        actorPermissions,
        purpose: 'product-image'
      }).allowed,
      false
    );
  }
});

test('Staff ecommerce logo and cover uploads require both settings and ecommerce permissions', () => {
  for (const purpose of ['business-logo']) {
    assert.equal(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions: { settings: true, ecommerce: true },
        purpose
      }).allowed,
      true
    );
    for (const actorPermissions of [
      { settings: true },
      { ecommerce: true },
      { settings: true, ecommerce: false },
      { settings: 'true', ecommerce: true }
    ]) {
      assert.equal(
        authorizeImageUploadPurpose({
          actorType: 'staff',
          deviceMode: 'shared',
          actorPermissions,
          purpose
        }).allowed,
        false
      );
    }
  }
  assert.equal(
    authorizeImageUploadPurpose({
      actorType: 'staff',
      deviceMode: 'shared',
      actorPermissions: { settings: true, ecommerce: true },
      effectiveFeatures: { ecommerce_branding_customization: 'advanced' },
      purpose: 'business-cover'
    }).allowed,
    true
  );
  for (const actorPermissions of [{ settings: true }, { ecommerce: true }, {}]) {
    assert.equal(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions,
        effectiveFeatures: { ecommerce_branding_customization: 'advanced' },
        purpose: 'business-cover'
      }).allowed,
      false
    );
  }
});

test('Staff business-profile logo matches profile and ecommerce server permission contracts', () => {
  for (const [actorPermissions, allowed] of [
    [{ settings_data: true }, true],
    [{ settings: true }, false],
    [{ settings: true, settings_data: false }, false],
    [{ settings: true, settings_data: false, ecommerce: true }, true]
  ]) {
    assert.equal(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions,
        purpose: 'business-logo'
      }).allowed,
      allowed
    );
  }
});

test('business-cover requires the canonical advanced branding capability', () => {
  for (const effectiveFeatures of [
    undefined,
    {},
    { ecommerce_branding_customization: null },
    { ecommerce_branding_customization: 'basic' },
    { ecommerce_branding_customization: true },
    { ecommerce_branding_customization: 'true' }
  ]) {
    assert.deepEqual(
      authorizeImageUploadPurpose({
        actorType: 'admin',
        deviceMode: 'admin_only',
        effectiveFeatures,
        purpose: 'business-cover'
      }),
      { allowed: false, reason: 'IMAGE_PURPOSE_CAPABILITY_DISABLED' }
    );
    assert.deepEqual(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions: { settings: true, ecommerce: true },
        effectiveFeatures,
        purpose: 'business-cover'
      }),
      { allowed: false, reason: 'IMAGE_PURPOSE_CAPABILITY_DISABLED' }
    );
  }
});

test('Staff generic/profile uploads and incompatible actor-device pairs fail closed', () => {
  for (const purpose of ['profile-image', 'misc']) {
    assert.equal(
      authorizeImageUploadPurpose({
        actorType: 'staff',
        deviceMode: 'shared',
        actorPermissions: { products: true, settings: true, ecommerce: true },
        purpose
      }).allowed,
      false
    );
  }
  assert.equal(
    authorizeImageUploadPurpose({ actorType: 'staff', deviceMode: 'admin_only', purpose: 'product-image' }).allowed,
    false
  );
  assert.equal(
    authorizeImageUploadPurpose({ actorType: 'admin', deviceMode: 'staff_only', purpose: 'product-image' }).allowed,
    false
  );
  assert.equal(
    authorizeImageUploadPurpose({ actorType: 'admin', deviceMode: 'shared', purpose: 'unknown' }).allowed,
    false
  );
});

test('the upload endpoint uses trusted actor permissions and rejects before requesting a signed URL', () => {
  const authorizationCall = indexSource.indexOf('authorizeImageUploadPurpose({');
  const permissionSource = indexSource.indexOf('actorPermissions: actorContext.actor_permissions');
  const signedUrlCall = indexSource.indexOf('createSignedUploadUrl(objectPath)');

  assert.notEqual(authorizationCall, -1);
  assert.notEqual(permissionSource, -1);
  assert.ok(authorizationCall < signedUrlCall);
  assert.ok(permissionSource < signedUrlCall);
  assert.match(indexSource.slice(authorizationCall, signedUrlCall), /if \(!uploadAuthorization\.allowed\)/);
  assert.match(indexSource.slice(authorizationCall, signedUrlCall), /return fail\('STORAGE_UPLOAD_NOT_ALLOWED', 403\)/);
});
