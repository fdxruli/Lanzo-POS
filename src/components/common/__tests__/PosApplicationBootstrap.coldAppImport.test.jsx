// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel } from 'node:worker_threads';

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

  it('runs the installed bootstrap guard against FIN01 before SKIP_WAITING and controllerchange reload', async () => {
    const { loadPosReadyRuntime } = await import('../PosApplicationBootstrap');
    const sw = await import('../../../pwa/adminServiceWorker');
    const safety = await import('../../../pwa/adminUpdateSafety');
    const handoff = await import('../../../services/auth/actorOperationalHandoff');
    const { actorRuntimeController, createActorRuntimeController } = await import('../../../services/auth/actorRuntimeController');
    const { financialRequestHashV1 } = await import('../../../services/financial/financialCanonicalV1');
    const database = new Dexie('bootstrap-guard-' + crypto.randomUUID());
    database.version(1).stores({ sales: 'id,status', financial_intents: 'id,operationType' });
    await database.open();
    const tenant = { opaqueId: 'qa', databaseName: database.name, generation: 1 };
    const authority = createActorRuntimeController({ getTenantAuthority: () => tenant });
    authority.beginAuthentication({ actorType: 'staff' });
    authority.grant({ actorType: 'staff', actorId: 'next', sessionId: 'new', deviceRef: 'device', permissions: ['pos'] });
    const handle = authority.capture();
    const actorKey = 'staff:original';
    const operationType = 'sale.cashier_inventory';
    const request = { sale: { local_sale_id: 'held' }, items: [], payments: [] };
    const sale = {
      id: 'held', status: 'open', checkoutDraft: true, isLockedForCheckout: true, checkoutRecoveryVersion: 1,
      checkoutAttemptId: 'a', checkoutParkedAttemptId: 'a', checkoutFinancialIntentId: 'i',
      checkoutFinancialIdempotencyKey: 'k', checkoutActorKey: actorKey, checkoutActorGeneration: 1,
      checkoutDeviceRef: 'device', checkoutTenantOpaqueId: tenant.opaqueId, checkoutTenantDatabaseName: tenant.databaseName
    };
    const intent = {
      id: 'i', idempotencyKey: 'k', ledgerVersion: 1, requestContractVersion: 1, operationType,
      requestPayload: request, ...await financialRequestHashV1({ operationType, request, actorKey }),
      originActorKey: actorKey, originActorGeneration: 1, originActorSessionId: 'original', originDeviceRef: 'device',
      originTenantOpaqueId: tenant.opaqueId, originTenantDatabaseName: tenant.databaseName,
      status: 'BLOCKED', lastReceiptStatus: 'BLOCKED', dispatchAttemptCount: 1,
      firstDispatchAt: '2026-01-01T00:00:00Z', lastDispatchAt: '2026-01-01T00:00:00Z'
    };
    const targetBuildId = 'b'.repeat(40) + ':2026-12-29T06:00:00.000Z';
    const waiting = {
      state: 'installed',
      postMessage: vi.fn((message, ports) => {
        if (message.type === 'ADMIN_BUILD_INFO') ports?.[0]?.postMessage({ buildId: targetBuildId });
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const worker = Object.assign(new EventTarget(), {
      controller: {}, register: async () => Object.assign(new EventTarget(), { waiting, active: {}, installing: null })
    });
    const reload = vi.fn();
    try {
      const sync = await import('../../../services/sync/posSyncBootstrapAutoCoordinator');
      vi.spyOn(sync, 'startPosSyncAutoBootstrap').mockImplementation(() => {});
      const runtime = await loadPosReadyRuntime();
      runtime.activate();
      vi.spyOn(actorRuntimeController, 'getState').mockImplementation(authority.getState);
      vi.spyOn(actorRuntimeController, 'capture').mockImplementation(authority.capture);
      handoff.configureActorOperationalPersistence({ db: database, salesStore: 'sales' });
      await sw.startAdminServiceWorker({ navigatorTarget: { serviceWorker: worker },
        windowTarget: { location: { reload }, setTimeout, clearTimeout, MessageChannel } });
      await database.sales.put(sale);
      await database.financial_intents.put(intent);
      // The signed-in cashier cannot see the original review in the cart.
      expect(safety.getAdminParkedCheckouts()).toEqual([]);
      const blocked = async () => {
        await expect(sw.activateAdminServiceWorkerUpdate(targetBuildId)).rejects.toMatchObject({ code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
        expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      };
      for (const change of [
        { requestHash: 'sha256:' + '0'.repeat(64) }, { originDeviceRef: 'different' }, { status: 'PREPARED' },
        { recoveryLeaseId: 'live', recoveryLeaseUntil: new Date(Date.now() + 60000).toISOString() }
      ]) {
        await database.financial_intents.put({ ...intent, ...change });
        await blocked();
      }
      await database.financial_intents.put(intent);
      await database.financial_intents.add({ ...intent, id: 'second', idempotencyKey: 'second' });
      await blocked();
      await database.financial_intents.delete('second');
      await database.sales.update(sale.id, { checkoutAttemptId: 'different' });
      await blocked();
      await database.sales.update(sale.id, { isLockedForCheckout: false });
      await blocked();
      await database.sales.put(sale);
      vi.spyOn(database.table('sales'), 'filter').mockImplementationOnce(() => { throw new Error('storage offline'); });
      await blocked();
      safety.setAdminUpdateCartStateReader(() => ({ parkedCheckouts: [{ id: 'held', attempt: 'stale', intent: 'i' }] }));
      await blocked();
      safety.setAdminUpdateCartStateReader(null);
      await handoff.runTrackedActorOperationWithHandle(handle, 'sales.processSale', blocked);
      let finish, writing;
      const pending = new Promise(resolve => { finish = resolve; });
      const get = database.financial_intents.get.bind(database.financial_intents);
      vi.spyOn(database.table('financial_intents'), 'get').mockImplementationOnce(key => {
        writing = handoff.runTrackedActorOperationWithHandle(handle, 'sales.processSale', () => pending);
        return get(key);
      });
      try { await blocked(); expect(writing).toBeDefined(); } finally { finish(); await writing; }
      const activating = sw.activateAdminServiceWorkerUpdate(targetBuildId);
      await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
      await database.financial_intents.update('i', { recoveryLeaseId: 'partial' });
      waiting.state = 'activated';
      worker.controller = waiting;
      worker.dispatchEvent(new Event('controllerchange'));
      await expect(activating).resolves.toBe(false);
      expect(sw.getAdminServiceWorkerState().reloadDeferred).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      await database.financial_intents.put(intent);
      waiting.state = 'activated';
      await expect(sw.activateAdminServiceWorkerUpdate(targetBuildId)).resolves.toBe(true);
      expect(reload).toHaveBeenCalledOnce();
      expect(await database.sales.toArray()).toEqual([sale]);
      expect(await database.financial_intents.toArray()).toEqual([intent]);
    } finally {
      sw.resetAdminServiceWorkerForTests();
      await database.delete();
    }
  }, 90000);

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
