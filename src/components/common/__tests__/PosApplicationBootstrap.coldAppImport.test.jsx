// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';

const oauthModule = vi.hoisted(() => ({ loads: 0 }));

vi.mock('@react-oauth/google', () => {
  oauthModule.loads += 1;
  return {
    GoogleOAuthProvider: ({ children }) => children,
    useGoogleLogin: () => vi.fn()
  };
});

describe('PosApplicationBootstrap cold administrative import', () => {
  afterEach(async () => {
    const { closeTenantRuntime } = await import('../../../services/db/tenantRuntimeRouter');
    closeTenantRuntime();
    const { clearDatabaseRecoveryState } = await import('../../../services/db/databaseRecoveryState');
    clearDatabaseRecoveryState();
    const { resetLocalTenantGuardForTests } = await import('../../../services/tenant/localTenantGuard');
    resetLocalTenantGuardForTests();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('loads the production App path while READY is locked before tenant identity, without opening a database', async () => {
    vi.resetModules();
    const open = vi.spyOn(Dexie.prototype, 'open');
    const nativeOpen = vi.spyOn(indexedDB, 'open');
    const { initializeLocalTenantGuard, getLocalTenantGuardState } = await import('../../../services/tenant/localTenantGuard');
    const { DATABASE_RECOVERY_STATUS, setDatabaseRecoveryState } = await import('../../../services/db/databaseRecoveryState');
    const router = await import('../../../services/db/tenantRuntimeRouter');

    initializeLocalTenantGuard('ready_runtime_loading');
    setDatabaseRecoveryState({ status: DATABASE_RECOVERY_STATUS.READY });

    const { loadPosReadyRuntime } = await import('../PosApplicationBootstrap');
    await expect(loadPosReadyRuntime()).resolves.toMatchObject({
      ReadyApplication: expect.any(Function)
    });

    expect(oauthModule.loads).toBe(0);
    expect(router.getActiveTenantRuntime()).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(nativeOpen).not.toHaveBeenCalled();
    expect(() => router.db.table('sales')).toThrow('TENANT_RUNTIME_NOT_READY');
    expect(getLocalTenantGuardState()).toMatchObject({ status: 'locked' });
  }, 90_000);

  it('installs ecommerce checkout guards after tenant grant when the runtime imports while locked', async () => {
    vi.resetModules();
    oauthModule.loads = 0;
    const { initializeLocalTenantGuard, getLocalTenantGuardState } = await import('../../../services/tenant/localTenantGuard');
    const { localTenantAccessController } = await import('../../../services/tenant/localTenantPolicy');
    initializeLocalTenantGuard('ready_runtime_loading');

    const { useActiveOrders } = await import('../../../hooks/pos/useActiveOrders');
    const originalCheckoutLock = useActiveOrders.getState().lockOrderForCheckout;
    const { preparePosReadyRuntime } = await import('../PosApplicationBootstrap');
    const { ecommercePosActiveOrderGuardsInternals } = await import('../../../services/ecommerce/installEcommercePosActiveOrderGuards');

    try {
      await preparePosReadyRuntime(async () => {
        await import('../../ecommerce/orders/EcommerceOrdersRuntime');
        return { ReadyApplication: () => null };
      });

      expect(getLocalTenantGuardState()).toMatchObject({ status: 'locked' });
      useActiveOrders.setState({ __qaEcommerceBootstrapProbe: true });
      expect(useActiveOrders.getState().__qaEcommerceBootstrapProbe).toBeUndefined();
      expect(useActiveOrders.getState().lockOrderForCheckout).toBe(originalCheckoutLock);

      localTenantAccessController.grant({ aliases: ['license-id:loy-fix-r6-test'] }, 'test_authorized');
      const grantedCheckoutLock = useActiveOrders.getState().lockOrderForCheckout;
      expect(grantedCheckoutLock).not.toBe(originalCheckoutLock);

      localTenantAccessController.lock('session_closed');
      localTenantAccessController.grant({ aliases: ['license-id:loy-fix-r6-test'] }, 'session_restored');
      await useActiveOrders.persist.rehydrate();
      expect(useActiveOrders.getState().lockOrderForCheckout).toBe(grantedCheckoutLock);
    } finally {
      ecommercePosActiveOrderGuardsInternals.resetForTests();
      localTenantAccessController.reset();
    }
  });

  it('keeps the debug-console route classifier aligned with the admin router paths', async () => {
    vi.resetModules();
    const [{ ADMIN_VALID_ROUTE_PATHS, isAdminNotFoundPath }, { isAdminNotFoundPathForDebugConsole }] = await Promise.all([
      import('../../../router/adminRoutePaths'),
      import('../PosApplicationBootstrap')
    ]);

    ADMIN_VALID_ROUTE_PATHS.forEach((path) => {
      expect(isAdminNotFoundPath(path)).toBe(false);
      expect(isAdminNotFoundPathForDebugConsole(path)).toBe(false);
    });
    expect(isAdminNotFoundPath('/ruta-que-no-existe')).toBe(true);
    expect(isAdminNotFoundPathForDebugConsole('/ruta-que-no-existe')).toBe(true);
  });

  it('keeps direct tenant database access fail-closed before TenantRuntime activation', async () => {
    vi.resetModules();
    const { initializeLocalTenantGuard } = await import('../../../services/tenant/localTenantGuard');
    const { db } = await import('../../../services/db/tenantRuntimeRouter');

    initializeLocalTenantGuard('ready_runtime_loading');

    expect(() => db.table('sales')).toThrow('TENANT_RUNTIME_NOT_READY');
  });
});
