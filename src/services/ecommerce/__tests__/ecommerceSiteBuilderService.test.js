import { describe, expect, it, vi } from 'vitest';
import { createEcommerceSiteBuilderService } from '../ecommerceSiteBuilderService';
import { createDefaultEcommerceSiteDocument } from '../../../utils/ecommerceSiteDocument';

const contextFor = (license = 'license-a', actor = 'session-a') => ({
  p_license_key: license,
  p_device_fingerprint: `device-${license}`,
  p_security_token: `security-${license}`,
  p_staff_session_token: actor
});
const makeActorHandle = (sessionId = 'session-a', assert = vi.fn()) => ({
  actorKey: 'admin:owner-a',
  sessionId,
  generation: 3,
  deviceRef: 'device-license-a',
  tenant: { opaqueId: 'tenant-a', generation: 7 },
  assertCurrent: assert
});
const deferred = () => {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
};

const createService = ({
  rpc = vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
  getContext = vi.fn(async () => contextFor()),
  actorHandle = makeActorHandle(),
  assertAuthorityCurrent = vi.fn(),
  uploadFile = vi.fn(async () => ({ purpose: 'business-logo', publicUrl: 'https://cdn.example/logo.webp' })),
  getAuthorityFingerprint = vi.fn(async () => 'authority-scope-a')
} = {}) => ({
  service: createEcommerceSiteBuilderService({
    rpc,
    getContext,
    getActorHandle: () => actorHandle,
    assertAuthorityCurrent,
    uploadFile,
    getAuthorityFingerprint
  }),
  rpc,
  getContext,
  actorHandle,
  assertAuthorityCurrent,
  uploadFile,
  getAuthorityFingerprint
});

describe('ecommerceSiteBuilderService', () => {
  it('uses one captured authorization context for every RPC in an operation', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { success: true }, error: null });
    const contextA = contextFor('license-a', 'session-a');
    const contextB = contextFor('license-b', 'session-b');
    const getContext = vi.fn().mockResolvedValueOnce(contextA).mockResolvedValue(contextB);
    const { service } = createService({ rpc, getContext });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });

    await operation.getSiteBuilderState();
    await operation.saveSiteDraft({ expectedRevision: 7, document: createDefaultEcommerceSiteDocument() });
    await operation.publishSiteDraft({ expectedRevision: 7 });
    await operation.restoreSiteVersion('version-a');
    await operation.deleteSiteVersion('version-a');
    await operation.listSiteVersions();

    expect(getContext).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.map(([, payload]) => payload.p_license_key)).toEqual(Array(6).fill('license-a'));
    expect(rpc.mock.calls.map(([, payload]) => payload.p_staff_session_token)).toEqual(Array(6).fill('session-a'));
    expect(rpc).toHaveBeenCalledWith('ecommerce_admin_save_site_draft_for_portal_v2', expect.objectContaining({
      p_expected_revision: 7,
      p_expected_portal_id: 'portal-a',
      p_license_key: 'license-a'
    }));
    expect(rpc).toHaveBeenCalledWith('ecommerce_admin_publish_site_expected_revision_for_portal_v2', expect.objectContaining({
      p_expected_revision: 7,
      p_expected_portal_id: 'portal-a',
      p_license_key: 'license-a'
    }));
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      'ecommerce_admin_get_site_builder_for_portal_v2',
      'ecommerce_admin_save_site_draft_for_portal_v2',
      'ecommerce_admin_publish_site_expected_revision_for_portal_v2',
      'ecommerce_admin_restore_site_version_for_portal_v2',
      'ecommerce_admin_delete_site_version_for_portal_v2',
      'ecommerce_admin_list_site_versions_for_portal_v2'
    ]);
    expect(rpc.mock.calls.every(([, payload]) => payload.p_expected_portal_id === 'portal-a')).toBe(true);
    expect(operation).not.toHaveProperty('requestContext');
    expect(operation).not.toHaveProperty('actorHandle');
  });

  it('uses the operation authority for branding transfer without returning credentials', async () => {
    const { service, uploadFile } = createService();
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    const file = new File(['logo'], 'logo.png', { type: 'image/png' });

    await expect(operation.uploadImageFile({ file, purpose: 'business-logo' })).resolves.toMatchObject({
      purpose: 'business-logo',
      authorityFingerprint: 'authority-scope-a'
    });
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({
      file,
      licenseKey: 'license-a',
      purpose: 'business-logo',
      securityContext: {
        deviceFingerprint: 'device-license-a',
        securityToken: 'security-license-a',
        actorSessionToken: 'session-a'
      },
      assertCurrent: expect.any(Function)
    }));
    expect(operation).not.toHaveProperty('securityContext');
  });

  it('blocks requests when the captured actor session changes during authorization preparation', async () => {
    const preparation = deferred();
    let currentSessionId = 'session-a';
    const actorHandle = makeActorHandle('session-a', () => {
      if (currentSessionId !== 'session-a') throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    });
    const getContext = vi.fn(() => preparation.promise);
    const rpc = vi.fn();
    const { service } = createService({ rpc, getContext, actorHandle });
    const pendingOperation = service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    currentSessionId = 'session-b';
    preparation.resolve(contextFor('license-a', 'session-a'));

    await expect(pendingOperation).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('blocks requests when the active license changes during authority preparation', async () => {
    const preparation = deferred();
    let activeLicense = 'license-a';
    const rpc = vi.fn();
    const assertAuthorityCurrent = vi.fn(({ licenseKey }) => {
      if (activeLicense !== licenseKey) {
        throw Object.assign(new Error('ECOMMERCE_ADMIN_CONTEXT_STALE'), { code: 'ECOMMERCE_ADMIN_CONTEXT_STALE' });
      }
    });
    const getContext = vi.fn(() => preparation.promise);
    const { service } = createService({ rpc, getContext, assertAuthorityCurrent });
    const pendingOperation = service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });

    activeLicense = 'license-b';
    preparation.resolve(contextFor('license-a', 'session-a'));

    await expect(pendingOperation).rejects.toMatchObject({ code: 'ECOMMERCE_ADMIN_CONTEXT_STALE' });
    expect(getContext).toHaveBeenCalledWith(expect.objectContaining({ expectedLicenseKey: 'license-a' }));
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not send an operation after its UI portal/license context becomes stale', async () => {
    let current = true;
    const rpc = vi.fn();
    const { service } = createService({ rpc });
    const operation = await service.createOperation({
      licenseKey: 'license-a',
      portalId: 'portal-a',
      assertCurrent: () => {
        if (!current) throw Object.assign(new Error('ECOMMERCE_ADMIN_CONTEXT_STALE'), { code: 'ECOMMERCE_ADMIN_CONTEXT_STALE' });
      }
    });

    current = false;
    await expect(operation.saveSiteDraft({
      expectedRevision: 4,
      document: createDefaultEcommerceSiteDocument()
    })).resolves.toMatchObject({ success: false, code: 'ECOMMERCE_ADMIN_CONTEXT_STALE' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('blocks a later operation after authorization is revoked for an existing scope', async () => {
    let authorized = true;
    const rpc = vi.fn().mockResolvedValue({ data: { success: true }, error: null });
    const assertAuthorityCurrent = vi.fn(() => {
      if (!authorized) throw Object.assign(new Error('ACTOR_CONTEXT_LOCKED'), { code: 'ACTOR_CONTEXT_LOCKED' });
    });
    const { service } = createService({ rpc, assertAuthorityCurrent });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    await operation.getSiteBuilderState();
    expect(rpc).toHaveBeenCalledTimes(1);

    authorized = false;
    await expect(operation.publishSiteDraft({ expectedRevision: 4 })).resolves.toMatchObject({
      success: false,
      code: 'ACTOR_CONTEXT_LOCKED'
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('keeps a late response bound to its original portal authority', async () => {
    const response = deferred();
    let currentSessionId = 'session-a';
    const actorHandle = makeActorHandle('session-a', () => {
      if (currentSessionId !== 'session-a') throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    });
    const rpc = vi.fn().mockReturnValue(response.promise);
    const { service } = createService({ rpc, actorHandle });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    const pendingState = operation.getSiteBuilderState();
    currentSessionId = 'session-b';
    response.resolve({ data: { success: true, portal: { id: 'portal-a' }, draft: { revision: 4 } }, error: null });

    await expect(pendingState).resolves.toMatchObject({ success: false, code: 'ACTOR_CONTEXT_STALE' });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_license_key: 'license-a',
      p_staff_session_token: 'session-a'
    });
  });

  it('keeps coincident revisions isolated between portals and license authorities', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { success: true }, error: null });
    const getContext = vi.fn(({ expectedLicenseKey }) => Promise.resolve(contextFor(expectedLicenseKey, `session-${expectedLicenseKey}`)));
    const getActorHandle = vi.fn()
      .mockReturnValueOnce(makeActorHandle('session-license-a'))
      .mockReturnValueOnce({
        ...makeActorHandle('session-license-b'),
        deviceRef: 'device-license-b',
        actorKey: 'admin:owner-b',
        tenant: { opaqueId: 'tenant-b', generation: 8 }
      });
    const service = createEcommerceSiteBuilderService({
      rpc,
      getContext,
      getActorHandle,
      assertAuthorityCurrent: vi.fn(),
      getAuthorityFingerprint: vi.fn(async ({ portalId }) => `scope-${portalId}`)
    });
    const operationA = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    const operationB = await service.createOperation({ licenseKey: 'license-b', portalId: 'portal-b' });

    await operationA.publishSiteDraft({ expectedRevision: 4 });
    await operationB.publishSiteDraft({ expectedRevision: 4 });

    expect(rpc.mock.calls.map(([, payload]) => [payload.p_license_key, payload.p_staff_session_token, payload.p_expected_revision]))
      .toEqual([['license-a', 'session-license-a', 4], ['license-b', 'session-license-b', 4]]);
    expect(operationA.authorityFingerprint).toBe('scope-portal-a');
    expect(operationB.authorityFingerprint).toBe('scope-portal-b');
  });

  it('blocks a second image transfer after the first operation loses its actor context', async () => {
    let current = true;
    const uploadFile = vi.fn(async ({ assertCurrent }) => {
      assertCurrent();
      current = false;
      return { purpose: 'business-logo', publicUrl: 'https://cdn.example/logo.webp' };
    });
    const actorHandle = makeActorHandle('session-a', () => {
      if (!current) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    });
    const { service } = createService({ actorHandle, uploadFile });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });

    await expect(operation.uploadImageFile({ file: new File(['x'], 'x.png'), purpose: 'business-logo' }))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    await expect(operation.uploadImageFile({ file: new File(['y'], 'y.png'), purpose: 'business-cover' }))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it('paginates version metadata and refuses invalid drafts before the RPC transport', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { success: true, limit: 99, offset: -5, versions: [{ id: 'v1', document: { secret: true } }] },
      error: null
    });
    const { service } = createService({ rpc });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    await operation.listSiteVersions({ limit: 99, offset: -1 });
    expect(rpc).toHaveBeenCalledWith('ecommerce_admin_list_site_versions_for_portal_v2', expect.objectContaining({
      p_expected_portal_id: 'portal-a',
      p_limit: 50,
      p_offset: 0
    }));
    await expect(operation.listSiteVersions()).resolves.toMatchObject({
      limit: 50,
      offset: 0,
      versions: [{ id: 'v1' }]
    });
    await expect(operation.listSiteVersions()).resolves.not.toMatchObject({ versions: [{ document: expect.anything() }] });
    await expect(operation.saveSiteDraft({ expectedRevision: 1, document: {} })).resolves.toMatchObject({
      success: false,
      code: 'ECOMMERCE_SITE_SCHEMA_UNSUPPORTED'
    });
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it('requires a confirmed revision before publication and never falls back to an unguarded RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { success: true }, error: null });
    const { service } = createService({ rpc });
    const operation = await service.createOperation({ licenseKey: 'license-a', portalId: 'portal-a' });
    await expect(operation.publishSiteDraft()).resolves.toMatchObject({
      success: false,
      code: 'ECOMMERCE_SITE_DRAFT_CONFLICT'
    });
    expect(rpc).not.toHaveBeenCalled();
  });
});
