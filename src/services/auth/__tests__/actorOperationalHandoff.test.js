import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => {
  const activeState = { activeOrders: new Map(), currentOrderId: null };
  const orderState = {};
  const state = { sales: [], intents: [] };
  return {
    state,
    useActiveOrders: {
      getState: () => activeState,
      setState: (patch) => Object.assign(activeState, patch)
    },
    useOrderStore: {
      getState: () => orderState,
      setState: (patch) => Object.assign(orderState, patch)
    },
    db: {
      table: (name) => {
        if (name === 'sales') {
          return {
            get: async (id) => state.sales.find((item) => item.id === id) || null,
            filter: (predicate) => ({
              toArray: async () => state.sales.filter(predicate)
            }),
            update: async (id, patch) => {
              const sale = state.sales.find((item) => item.id === id);
              if (sale) Object.assign(sale, patch);
              return sale ? 1 : 0;
            }
          };
        }
        if (name === 'financial_intents') {
          return {
            get: async (id) => state.intents.find((item) => item.id === id) || null,
            toArray: async () => structuredClone(state.intents),
            where: () => ({ anyOf: (...values) => ({
              filter: predicate => ({ toArray: async () => structuredClone(state.intents.filter(item => values.includes(item.operationType) && predicate(item))) })
            }) })
          };
        }
        return {
          where: () => ({
            equals: () => ({
              filter: () => ({ toArray: async () => [] })
            })
          })
        };
      },
      transaction: async (...args) => args[args.length - 1]()
    }
  };
});

vi.mock('../../../store/useOrderStore.jsx', () => ({ useOrderStore: fixtures.useOrderStore }));
vi.mock('../../../hooks/pos/useActiveOrders.js', () => ({ useActiveOrders: fixtures.useActiveOrders }));
vi.mock('../../db/dexie.js', () => ({
  db: fixtures.db,
  STORES: { SALES: 'sales', PRODUCT_BATCHES: 'product_batches' }
}));
vi.mock('../../db/utils.js', () => ({ getAvailableStock: (batch) => Number(batch?.stock || 0) }));
vi.mock('../../sales/inventoryFlow.js', () => ({ getSortedBatchesForProduct: (batches) => batches }));
vi.mock('../../products/commercialVariants.js', () => ({ isCommercialVariantProduct: () => false }));
vi.mock('../../db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: () => ({ ready: true, runtime: {
    opaqueId: 't_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    databaseName: 'LanzoDB_t_t_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', generation: 10
  } })
}));

import {
  ACTOR_HANDOFF_CHECKOUT_OWNED,
  ACTOR_HANDOFF_PENDING_OPERATIONS,
  assertActorOperationalHandoffClear,
  assertActorSessionCanClose,
  configureActorOperationalPersistence,
  detachProtectedEcommerceReviewCheckoutOwnership,
  getActorCheckoutOwnerships,
  getPendingActorOperations,
  installActorOperationalHandoffGuards,
  rebindActorOperationalOwnership,
  registerActorOperationalActiveOrders,
  refreshPersistedActorCheckoutOwnership,
  subscribeActorOperationalActivity,
  runCheckoutActorOperation,
  runTrackedActorOperationWithHandle
} from '../actorOperationalHandoff';
import { actorRuntimeController } from '../actorRuntimeController';
import { checkoutIntentsForOrder, matchesParkedDirectEvidence } from '../../financial/checkoutAttemptRecovery';
import { financialRequestHashV1 } from '../../financial/financialCanonicalV1';

const TENANT = Object.freeze({
  opaqueId: 't_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  databaseName: 'LanzoDB_t_t_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  generation: 10
});

const createHandle = ({
  actorKey = 'admin:admin-a',
  generation = 5,
  deviceRef = 'device-a'
} = {}) => {
  let stale = false;
  const [actorType, actorId] = actorKey.split(':');
  return {
    actorKey,
    actorType,
    actorId,
    generation,
    deviceRef,
    tenant: TENANT,
    makeStale() { stale = true; },
    assertCurrent() {
      if (stale) {
        const error = new Error('ACTOR_CONTEXT_STALE');
        error.code = 'ACTOR_CONTEXT_STALE';
        throw error;
      }
      return { actorKey, generation, tenant: TENANT };
    }
  };
};

describe('actor operational handoff barrier', () => {
  beforeEach(async () => {
    actorRuntimeController.lock('test_reset');
    fixtures.state.sales = [];
    fixtures.state.intents = [];
    configureActorOperationalPersistence({ db: fixtures.db, salesStore: 'sales' });
    await installActorOperationalHandoffGuards();
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });
  });

  it('notifies restart safety subscribers while a tracked actor operation starts and settles', async () => {
    let finishOperation;
    const pendingOperation = new Promise((resolve) => { finishOperation = resolve; });
    const listener = vi.fn();
    const unsubscribe = subscribeActorOperationalActivity(listener);

    const operation = runTrackedActorOperationWithHandle(
      createHandle(),
      'qa.active_operation',
      () => pendingOperation
    );

    expect(getPendingActorOperations()).toHaveLength(1);
    expect(listener).toHaveBeenCalledTimes(1);
    finishOperation({ success: true });
    await expect(operation).resolves.toEqual({ success: true });
    expect(getPendingActorOperations()).toHaveLength(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('does not count a durably protected historical review as an active checkout for PWA restart', async () => {
    fixtures.state.sales = [{
      id: 'ecom-order-1', origin: 'ecommerce', ecommerceOrderId: 'order-1',
      ecommerceLicenseIdentity: 'ecom-context-a', status: 'open', isLockedForCheckout: true,
      ecommerceFinancialReviewGeneration: 'review-generation-a',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1, kind: 'historical_protection', orderId: 'ecom-order-1',
        ecommerceOrderId: 'order-1', licenseIdentity: 'ecom-context-a',
        generation: 'review-generation-a', state: 'review_protected', financialMode: 'unknown',
        terminalResolution: null, protectedAt: '2026-12-10T10:00:00.000Z',
        protectedByActorKey: 'admin:admin-a', protectedByDeviceRef: 'device-a'
      }
    }];

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(getActorCheckoutOwnerships()).toEqual([]);
    expect(fixtures.state.sales[0].isLockedForCheckout).toBe(true);
  });

  it('drops only the runtime ownership after the exact committed sale row is durably unlocked', async () => {
    const row = {
      id: 'ecom-order-committed', origin: 'ecommerce', ecommerceOrderId: 'order-committed',
      status: 'closed', sourceMode: 'cloud_committed', isLockedForCheckout: true,
      checkoutActorKey: 'admin:admin-a', checkoutActorGeneration: 5
    };
    fixtures.state.sales = [row];
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });
    expect(getActorCheckoutOwnerships()).toHaveLength(1);

    Object.assign(row, { isLockedForCheckout: false, ecommerceCloudAuthorityState: 'cloud_sale_confirmed' });
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(getActorCheckoutOwnerships()).toEqual([]);
    expect(fixtures.state.sales).toEqual([expect.objectContaining({
      id: 'ecom-order-committed', status: 'closed', sourceMode: 'cloud_committed',
      isLockedForCheckout: false, ecommerceCloudAuthorityState: 'cloud_sale_confirmed'
    })]);
  });

  it('detaches only the runtime checkout owner after verifying the durable review marker', async () => {
    const row = {
      id: 'ecom-order-2', origin: 'ecommerce', ecommerceOrderId: 'order-2',
      ecommerceLicenseIdentity: 'ecom-context-a', status: 'open', isLockedForCheckout: true,
      checkoutActorKey: 'admin:admin-a', checkoutActorGeneration: 5
    };
    fixtures.state.sales = [row];
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });
    expect(getActorCheckoutOwnerships()).toHaveLength(1);
    Object.assign(row, {
      ecommerceFinancialReviewGeneration: 'review-generation-b',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1, kind: 'historical_protection', orderId: 'ecom-order-2',
        ecommerceOrderId: 'order-2', licenseIdentity: 'ecom-context-a',
        generation: 'review-generation-b', state: 'review_protected', financialMode: 'unknown',
        terminalResolution: null, protectedAt: '2026-12-10T10:00:00.000Z',
        protectedByActorKey: 'admin:admin-a', protectedByDeviceRef: 'server-device-a'
      }
    });

    const detached = await detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation: 'review-generation-b', licenseIdentity: 'ecom-context-a',
      serverDeviceId: 'server-device-a', actorHandle: createHandle()
    });

    expect(detached).toBe(true);
    expect(getActorCheckoutOwnerships()).toEqual([]);
    expect(row.isLockedForCheckout).toBe(true);
  });

  it('detaches and does not rehydrate runtime ownership for a durably parked Cloud review', async () => {
    const generation = 'cloud-generation-a';
    const attemptId = 'checkout-attempt-a';
    const row = {
      id: 'ecom-order-cloud', origin: 'ecommerce', ecommerceOrderId: 'order-cloud',
      ecommerceLicenseIdentity: 'ecom-context-a', status: 'open', isLockedForCheckout: true,
      ecommerceCloudAuthorityState: 'cloud_active', ecommerceCloudAuthorityGeneration: generation,
      ecommerceConversionAttemptId: 'conversion-attempt-a', ecommerceConversionActorIdentity: 'admin:admin-a',
      ecommerceCloudLocalDeviceRef: 'device-a', ecommerceCloudTenantOpaqueId: TENANT.opaqueId,
      ecommerceCloudTenantDatabaseName: TENANT.databaseName, checkoutAttemptId: attemptId,
      ecommerceCanonicalCheckoutAttemptId: attemptId, checkoutActorKey: 'admin:admin-a',
      checkoutDeviceRef: 'device-a', checkoutTenantOpaqueId: TENANT.opaqueId,
      checkoutTenantDatabaseName: TENANT.databaseName, checkoutFinancialIntentId: 'intent-a',
      checkoutFinancialIdempotencyKey: `ecommerce:order-cloud:${generation}`,
      ecommerceCloudBoundRequestHash: 'hash-a'
    };
    fixtures.state.sales = [row];

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(getActorCheckoutOwnerships()).toHaveLength(1);
    row.checkoutEcommerceReview = {
      version: 1, orderId: row.id, checkoutAttemptId: attemptId, generation,
      conversionAttemptId: row.ecommerceConversionAttemptId, actorKey: 'admin:admin-a',
      deviceRef: 'device-a', tenantOpaqueId: TENANT.opaqueId,
      tenantDatabaseName: TENANT.databaseName, intentId: row.checkoutFinancialIntentId,
      financialKey: row.checkoutFinancialIdempotencyKey, requestHash: row.ecommerceCloudBoundRequestHash,
      parkedAt: '2026-12-20T14:00:00.000Z'
    };
    expect(await detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation, checkoutAttemptId: attemptId,
      licenseIdentity: 'ecom-context-a', actorHandle: createHandle()
    })).toBe(true);
    expect(row.isLockedForCheckout).toBe(true);

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });
    expect(getActorCheckoutOwnerships()).toEqual([]);
  });

  it('does not detach a parked review for another actor or device', async () => {
    const row = {
      id: 'ecom-order-2', origin: 'ecommerce', ecommerceOrderId: 'order-2',
      ecommerceLicenseIdentity: 'ecom-context-a', status: 'open', isLockedForCheckout: true,
      checkoutActorKey: 'admin:admin-a', checkoutActorGeneration: 5,
      checkoutDeviceRef: 'device-a', checkoutTenantOpaqueId: TENANT.opaqueId,
      checkoutTenantDatabaseName: TENANT.databaseName,
      checkoutAttemptId: 'attempt-ecom-order-2'
    };
    fixtures.state.sales = [row];
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });
    Object.assign(row, {
      ecommerceFinancialReviewGeneration: 'review-generation-b',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1, kind: 'historical_protection', orderId: 'ecom-order-2',
        ecommerceOrderId: 'order-2', licenseIdentity: 'ecom-context-a',
        generation: 'review-generation-b', state: 'review_protected', financialMode: 'unknown',
        terminalResolution: null, protectedAt: '2026-12-10T10:00:00.000Z',
        protectedByActorKey: 'admin:admin-a', protectedByDeviceRef: 'server-device-a'
      }
    });

    await expect(detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation: 'review-generation-b', licenseIdentity: 'ecom-context-a',
      serverDeviceId: 'server-device-a',
      actorHandle: createHandle({ actorKey: 'admin:other' })
    })).resolves.toBe(false);
    await expect(detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation: 'review-generation-b', licenseIdentity: 'ecom-context-a',
      serverDeviceId: 'server-device-b', actorHandle: createHandle({ deviceRef: 'device-b' })
    })).resolves.toBe(false);
    await expect(detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation: 'review-generation-b', licenseIdentity: 'ecom-other-license',
      serverDeviceId: 'server-device-a',
      actorHandle: createHandle()
    })).resolves.toBe(false);
    await expect(detachProtectedEcommerceReviewCheckoutOwnership({
      orderId: row.id, generation: 'review-generation-b', licenseIdentity: 'ecom-context-a',
      serverDeviceId: 'server-device-other', actorHandle: createHandle()
    })).resolves.toBe(false);
    expect(getActorCheckoutOwnerships()).toHaveLength(1);
  });

  it('guards ActiveOrders table saving before any durable write while the actor is locked', async () => {
    const save = vi.fn(async () => ({ id: 'saved-table' }));
    fixtures.useActiveOrders.setState({ saveOrderAsOpen: save });
    registerActorOperationalActiveOrders({
      useActiveOrders: fixtures.useActiveOrders,
      db: fixtures.db,
      STORES: { SALES: 'sales', PRODUCT_BATCHES: 'product_batches' }
    });
    await expect(fixtures.useActiveOrders.getState().saveOrderAsOpen('table-qa'))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_LOCKED' });
    expect(save).not.toHaveBeenCalled();
    expect(fixtures.state.sales).toEqual([]);
  });

  it('does not multiply wrappers or pending tracking when ActiveOrders is registered again', async () => {
    actorRuntimeController.beginAuthentication({ actorType: 'admin' });
    actorRuntimeController.beginHandoffCheck();
    actorRuntimeController.grant({
      actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a',
      tenantOpaqueId: TENANT.opaqueId, deviceRef: 'device-a',
      authorizationExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
    });
    let resolveSave;
    const pendingSave = new Promise((resolve) => { resolveSave = resolve; });
    const original = vi.fn(() => pendingSave);
    fixtures.useActiveOrders.setState({ saveOrderAsOpen: original });
    const registration = { useActiveOrders: fixtures.useActiveOrders, db: fixtures.db,
      STORES: { SALES: 'sales', PRODUCT_BATCHES: 'product_batches' } };
    registerActorOperationalActiveOrders(registration);
    const guarded = fixtures.useActiveOrders.getState().saveOrderAsOpen;
    registerActorOperationalActiveOrders(registration);
    expect(fixtures.useActiveOrders.getState().saveOrderAsOpen).toBe(guarded);
    const saving = guarded('table-qa');
    expect(getPendingActorOperations()).toHaveLength(1);
    expect(original).toHaveBeenCalledTimes(1);
    resolveSave({ success: true });
    await expect(saving).resolves.toEqual({ success: true });
    expect(getPendingActorOperations()).toHaveLength(0);
  });

  it('blocks a new actor while an actor-sensitive async operation is pending', async () => {
    const handle = createHandle();
    let release;
    const wait = new Promise((resolve) => { release = resolve; });

    const pending = runTrackedActorOperationWithHandle(
      handle,
      'activeOrders.pauseOrder',
      async () => {
        await wait;
        return 'done';
      }
    );

    expect(getPendingActorOperations()).toEqual([
      expect.objectContaining({
        label: 'activeOrders.pauseOrder',
        actorKey: 'admin:admin-a',
        actorGeneration: 5,
        tenantOpaqueId: TENANT.opaqueId
      })
    ]);
    expect(() => assertActorOperationalHandoffClear({ tenant: TENANT })).toThrowError(
      expect.objectContaining({ code: ACTOR_HANDOFF_PENDING_OPERATIONS })
    );

    release();
    await expect(pending).resolves.toBe('done');
    expect(getPendingActorOperations()).toHaveLength(0);
    expect(assertActorOperationalHandoffClear({ tenant: TENANT })).toBe(true);
  });

  it('never runs a guarded write after the captured actor becomes stale', async () => {
    const handle = createHandle();
    let release;
    const wait = new Promise((resolve) => { release = resolve; });
    const write = vi.fn();

    const pending = runTrackedActorOperationWithHandle(
      handle,
      'orderStore.addSmartItem.batchResolution',
      async ({ guardedWrite }) => {
        await wait;
        return guardedWrite(write);
      }
    );

    handle.makeStale();
    release();

    await expect(pending).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(write).not.toHaveBeenCalled();
    expect(getPendingActorOperations()).toHaveLength(0);
  });

  it('restores persisted Admin checkout ownership and blocks Staff handoff after restart', async () => {
    fixtures.state.sales = [{
      id: 'sale-admin',
      isLockedForCheckout: true,
      checkoutActorKey: 'admin:admin-a',
      checkoutActorGeneration: 5,
      checkoutLockedAt: '2026-08-18T20:00:00.000Z'
    }];

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(getActorCheckoutOwnerships()).toEqual([
      expect.objectContaining({
        orderId: 'sale-admin',
        actorKey: 'admin:admin-a',
        actorGeneration: 5,
        persisted: true
      })
    ]);
    expect(() => assertActorOperationalHandoffClear({
      tenant: TENANT,
      actorKey: 'staff:staff-b'
    })).toThrowError(expect.objectContaining({ code: ACTOR_HANDOFF_CHECKOUT_OWNED }));
    expect(assertActorOperationalHandoffClear({
      tenant: TENANT,
      actorKey: 'admin:admin-a'
    })).toBe(true);
    expect(() => assertActorSessionCanClose({
      tenant: TENANT,
      actorKey: 'admin:admin-a'
    })).toThrowError(expect.objectContaining({ code: ACTOR_HANDOFF_CHECKOUT_OWNED }));
  });

  it('fails closed for a legacy locked checkout with no actor proof', async () => {
    fixtures.state.sales = [{
      id: 'legacy-lock',
      isLockedForCheckout: true,
      checkoutActorKey: null
    }];

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(() => assertActorOperationalHandoffClear({
      tenant: TENANT,
      actorKey: 'admin:admin-a'
    })).toThrowError(expect.objectContaining({ code: ACTOR_HANDOFF_CHECKOUT_OWNED }));
    expect(() => assertActorOperationalHandoffClear({
      tenant: TENANT,
      actorKey: 'staff:staff-b'
    })).toThrowError(expect.objectContaining({ code: ACTOR_HANDOFF_CHECKOUT_OWNED }));
  });

  it('keeps operational ownership when an incomplete second receipt references a parked direct review', async () => {
    const handle = createHandle();
    const order = {
      id: 'direct-parked-r3', status: 'open', checkoutDraft: true, isSaved: false,
      isLockedForCheckout: true, checkoutAttemptId: 'attempt-r3', checkoutParkedAttemptId: 'attempt-r3',
      checkoutActorKey: handle.actorKey, checkoutActorGeneration: handle.generation,
      checkoutLockedAt: '2026-08-18T20:00:00.000Z', checkoutDeviceRef: handle.deviceRef,
      checkoutTenantOpaqueId: TENANT.opaqueId, checkoutTenantDatabaseName: TENANT.databaseName,
      checkoutRecoveryVersion: 1, checkoutContinuityVersion: 1,
      checkoutFinancialIntentId: 'intent-r3', checkoutFinancialIdempotencyKey: 'sales.cloud_commit:direct-parked-r3:device-a'
    };
    const request = { sale: { id: order.id, local_sale_id: order.id, sales_channel: 'local', total: '10' }, items: [], payments: [] };
    const proof = await financialRequestHashV1({
      operationType: 'sale.cashier', request, actorKey: handle.actorKey, cashSessionId: null, cashStationId: null
    });
    order.checkoutDirectReviewHashV1 = proof.requestHash;
    fixtures.state.sales = [order];
    fixtures.state.intents = [
      {
        id: 'intent-r3', operationType: 'sale.cashier', status: 'PENDING_RECEIPT',
        ledgerVersion: 1, requestContractVersion: 1, requestPayload: request,
        canonicalRequest: proof.canonicalRequest, requestHash: proof.requestHash,
        idempotencyKey: order.checkoutFinancialIdempotencyKey,
        originActorKey: handle.actorKey, originActorType: handle.actorType, originActorId: handle.actorId,
        originActorGeneration: handle.generation, originActorSessionId: 'old-session',
        originDeviceRef: handle.deviceRef, originTenantOpaqueId: TENANT.opaqueId,
        originTenantDatabaseName: TENANT.databaseName, cashSessionId: null, cashStationId: null,
        dispatchAttemptCount: 1,
        firstDispatchAt: '2026-08-18T20:00:00.000Z', lastDispatchAt: '2026-08-18T20:00:00.000Z',
        projectionStatus: 'PENDING', responsePayload: null
      },
      { id: 'orphan-receipt', status: 'PENDING_RECEIPT', checkoutBinding: { orderId: order.id } },
      { id: 'root-alias-receipt', saleId: order.id }
    ];
    expect(matchesParkedDirectEvidence(order, fixtures.state.intents[0], TENANT)).toBe(true);
    expect(await checkoutIntentsForOrder(fixtures.db.table('financial_intents'), order.id, order, handle)).toHaveLength(3);

    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    expect(getActorCheckoutOwnerships()).toEqual([expect.objectContaining({
      orderId: order.id, actorKey: handle.actorKey, persisted: true
    })]);
    expect(order.isLockedForCheckout).toBe(true);
  });

  it('rebinds a persisted checkout only to the same reauthenticated actor generation', async () => {
    fixtures.state.sales = [{
      id: 'sale-admin-restart',
      isLockedForCheckout: true,
      checkoutActorKey: 'admin:admin-a',
      checkoutActorGeneration: 5
    }];
    await refreshPersistedActorCheckoutOwnership({ tenant: TENANT });

    const newHandle = createHandle({ actorKey: 'admin:admin-a', generation: 7 });
    expect(rebindActorOperationalOwnership({
      actorKey: 'admin:admin-a',
      tenant: TENANT,
      handle: newHandle
    })).toBe(1);

    const write = vi.fn(() => 'written');
    await expect(runCheckoutActorOperation({
      orderId: 'sale-admin-restart',
      label: 'sales.processSale',
      operation: async ({ guardedWrite }) => guardedWrite(write)
    })).resolves.toBe('written');
    expect(write).toHaveBeenCalledTimes(1);
  });
});
