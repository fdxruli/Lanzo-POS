import { onTestFinished, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import Dexie from 'dexie';

const dbState = vi.hoisted(() => ({
  sales: new Map(),
  logs: [],
  products: new Map(),
  batches: [],
  realDatabase: null
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ enableMultipleOrders: false }) }
}));

vi.mock('../../../services/ecommerce/ecommerceOrderService', () => ({
  releaseEcommerceOrderPosDraft: vi.fn(async () => ({ success: true }))
}));

const localStorageMock = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  key: vi.fn(() => null),
  get length() { return 0; }
};

vi.stubGlobal('window', { localStorage: localStorageMock });
vi.stubGlobal('localStorage', localStorageMock);

vi.mock('../../../services/utils', () => ({
  generateID: vi.fn(() => 'sal-generated'),
  safeLocalStorageSet: vi.fn(),
  showMessageModal: vi.fn(),
  roundCurrency: vi.fn((value) => Math.round(Number(value) * 100) / 100)
}));

vi.mock('../../../services/db/dexie', () => {
  const salesTable = {
    get: vi.fn(async (id) => dbState.sales.get(id) || null),
    put: vi.fn(async (value) => {
      dbState.sales.set(value.id, { ...value });
      return value.id;
    }),
    update: vi.fn(async (id, changes) => {
      const current = dbState.sales.get(id);
      if (!current) return 0;
      dbState.sales.set(id, { ...current, ...changes });
      return 1;
    }),
    where: vi.fn((field) => ({
      equals: vi.fn((value) => ({
        toArray: vi.fn(async () => Array.from(dbState.sales.values()).filter((sale) => sale?.[field] === value))
      })),
      anyOf: vi.fn((...values) => ({
        filter: vi.fn(predicate => ({
          toArray: vi.fn(async () => Array.from(dbState.sales.values()).filter(sale => values.includes(sale?.[field]) && predicate(sale)))
        }))
      }))
    }))
  };

  return {
    STORES: { SALES: 'sales', FINANCIAL_INTENTS: 'financial_intents', TRANSACTION_LOG: 'transaction_log', MENU: 'menu', PRODUCT_BATCHES: 'product_batches' },
    db: {
      transaction: vi.fn(async (...args) => dbState.realDatabase ? dbState.realDatabase.transaction(...args) : args.at(-1)()),
      table: vi.fn((storeName) => {
        if (dbState.realDatabase) return dbState.realDatabase.table(storeName);
        if (storeName === 'sales') return salesTable;
        if (storeName === 'transaction_log') return { filter: predicate => ({ toArray: async () => dbState.logs.filter(predicate) }) };
        if (storeName === 'menu') {
          return {
            toArray: vi.fn(async () => Array.from(dbState.products.values())),
            bulkPut: vi.fn(async (products) => products.map((product) => product.id))
          };
        }
        return {
          toArray: vi.fn(async () => dbState.batches),
          where: vi.fn(() => ({
            equals: vi.fn(() => ({
              filter: vi.fn(() => ({ toArray: vi.fn(async () => dbState.batches) }))
            }))
          }))
        };
      })
    }
  };
});

vi.mock('../../../services/sales/inventoryFlow', () => ({
  commitStock: vi.fn(async (items) => items),
  releaseCommittedStock: vi.fn(async () => ({ success: true })),
  getSortedBatchesForProduct: vi.fn((batches) => batches)
}));

import { useActiveOrders } from '../useActiveOrders';
import { db } from '../../../services/db/dexie';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { getAdminUpdateCartState } from '../../../pwa/adminUpdateSafety';

const grantCashier = (actorKey, tenant) => {
  vi.spyOn(actorRuntimeController, 'getState').mockReturnValue({ status: 'granted', actorKey, tenant });
  vi.spyOn(actorRuntimeController, 'capture').mockReturnValue({ actorKey, tenant, assertCurrent: vi.fn() });
  onTestFinished(() => vi.restoreAllMocks());
};

const makeOrder = (id) => ({
  id,
  items: [{ id: 'product-1', quantity: 1, price: 20 }],
  customer: null,
  tableData: null,
  createdAt: '2026-07-11T00:00:00.000Z',
  updatedAt: '2026-07-11T00:00:00.000Z',
  revision: 0,
  deviceId: 'device-test',
  total: 20,
  isSaved: true,
  isLockedForCheckout: false,
  lockedAt: null
});

beforeEach(() => {
  vi.clearAllMocks();
  dbState.sales.clear();
  dbState.logs = [];
  const orderA = makeOrder('order-a');
  const orderC = makeOrder('order-c');
  dbState.sales.set(orderA.id, { ...orderA, status: 'open' });
  dbState.sales.set(orderC.id, { ...orderC, status: 'open' });
  useActiveOrders.setState({
    activeOrders: new Map([[orderA.id, orderA], [orderC.id, orderC]]),
    currentOrderId: orderA.id,
    isLoading: false,
    isCurrentOrderLocked: false,
    pendingInventoryResolutions: new Map()
  });
});

describe('useActiveOrders checkout lock persistence', () => {
  it('blocks direct save and close writers when the durable ecommerce review fence is present', async () => {
    const activeOrder = { ...dbState.sales.get('order-a'), isSaved: true };
    const protectedRow = {
      ...dbState.sales.get('order-a'), origin: 'ecommerce', ecommerceOrderId: 'remote-order-a',
      ecommerceLicenseIdentity: 'license-a', isLockedForCheckout: true,
      ecommerceFinancialReviewPersistencePending: true,
      ecommerceFinancialReviewFence: {
        version: 1, kind: 'historical_review_protection_pending', state: 'server_protection_pending',
        orderId: 'order-a', ecommerceOrderId: 'remote-order-a', licenseIdentity: 'license-a',
        actorKey: 'admin:device-a', deviceRef: 'device-a', tenantOpaqueId: 'tenant-a',
        tenantDatabaseName: 'tenant-a-db', createdAt: '2026-12-10T12:00:00.000Z'
      }
    };
    dbState.sales.set(activeOrder.id, protectedRow);
    useActiveOrders.setState({ activeOrders: new Map([[activeOrder.id, activeOrder]]), currentOrderId: activeOrder.id });

    await expect(useActiveOrders.getState().saveOrderAsOpen(activeOrder.id, activeOrder)).resolves.toMatchObject({
      success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
    });
    await expect(useActiveOrders.getState().closeOrder(activeOrder.id, { paymentMethod: 'cash' }))
      .rejects.toThrow('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    expect(dbState.sales.get(activeOrder.id)).toEqual(protectedRow);
  });

  it('does not release a saved reservation when the durable ecommerce review fence races pause cleanup', async () => {
    const activeOrder = { ...dbState.sales.get('order-a'), origin: 'ecommerce', items: [] };
    const protectedRow = {
      ...dbState.sales.get('order-a'), origin: 'ecommerce', ecommerceOrderId: 'remote-order-a',
      ecommerceLicenseIdentity: 'license-a', isLockedForCheckout: true,
      items: [{ id: 'product-1', quantity: 1, inventoryReservation: { source: 'table' } }],
      ecommerceFinancialReviewPersistencePending: true,
      ecommerceFinancialReviewFence: {
        version: 1, kind: 'historical_review_protection_pending', state: 'server_protection_pending',
        orderId: 'order-a', ecommerceOrderId: 'remote-order-a', licenseIdentity: 'license-a',
        actorKey: 'admin:device-a', deviceRef: 'device-a', tenantOpaqueId: 'tenant-a',
        tenantDatabaseName: 'tenant-a-db', createdAt: '2026-12-10T12:00:00.000Z'
      }
    };
    dbState.sales.set(activeOrder.id, protectedRow);
    useActiveOrders.setState({ activeOrders: new Map([[activeOrder.id, activeOrder]]), currentOrderId: activeOrder.id });

    await expect(useActiveOrders.getState().pauseOrder(activeOrder.id)).resolves.toMatchObject({
      success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
    });

    expect(dbState.sales.get(activeOrder.id)).toEqual(protectedRow);
  });

  it.each(['loadOpenOrder', 'loadOrdersFromDB'])(
    '%s derives protection from the durable draft even when the lock flag is missing',
    async (load) => {
      grantCashier('actor-a', { opaqueId: 'tenant-a', databaseName: 'db-a' });
      const durable = {
        ...dbState.sales.get('order-a'),
        checkoutDraft: true,
        checkoutAttemptId: 'attempt-a',
        checkoutActorKey: 'actor-a',
        checkoutActorGeneration: 2,
        checkoutDeviceRef: 'device-a',
        checkoutTenantOpaqueId: 'tenant-a',
        checkoutTenantDatabaseName: 'db-a',
        checkoutFinancialIdempotencyKey: 'key-a',
        total: 17,
        saleDiscount: { amount: 3 }
      };
      dbState.sales.set('order-a', durable);

      await useActiveOrders.getState()[load]('order-a');

      expect(useActiveOrders.getState().activeOrders.get('order-a')).toMatchObject({
        ...durable, isSaved: false, isLockedForCheckout: true,
        items: [expect.objectContaining(durable.items[0])]
      });
      expect(useActiveOrders.getState().isCurrentOrderLocked).toBe(true);
    }
  );

  it('persists lock A in memory and Dexie', async () => {
    const result = await useActiveOrders.getState().lockOrderForCheckout('order-a');

    expect(result.success).toBe(true);
    expect(useActiveOrders.getState().activeOrders.get('order-a')).toMatchObject({
      isLockedForCheckout: true,
      lockedAt: expect.any(String)
    });
    expect(dbState.sales.get('order-a')).toMatchObject({
      isLockedForCheckout: true,
      lockedAt: expect.any(String)
    });
    expect(useActiveOrders.getState().isCurrentOrderLocked).toBe(true);
  });

  it('merges a committed lock from current Zustand state after selection changes during the Dexie write', async () => {
    const database = new Dexie('lanzo-checkout-lock-selection-' + crypto.randomUUID());
    database.version(1).stores({
      sales: 'id,status', financial_intents: 'id,idempotencyKey,operationType',
      transaction_log: '++id', menu: 'id', product_batches: 'id'
    });
    await database.open();
    dbState.realDatabase = database;
    const tenant = { opaqueId: 'tenant-lock-race', databaseName: 'db-lock-race', generation: 1 };
    const actorHandle = {
      actorKey: 'staff:lock-race', deviceRef: 'device-lock-race', generation: 2,
      tenant, assertCurrent: vi.fn()
    };
    const stateSpy = vi.spyOn(actorRuntimeController, 'getState').mockReturnValue({
      status: 'granted', actorKey: actorHandle.actorKey, tenant
    });
    const captureSpy = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
    const orderB = { ...makeOrder('order-b-race'), isSaved: false, checkoutDraft: true, status: 'open' };
    const orderC = makeOrder('order-c-race');
    await database.table('sales').bulkPut([orderB, { ...orderC, status: 'open' }]);
    useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
      currentOrderId: orderB.id, isCurrentOrderLocked: false });

    let releaseCommit;
    let markWritten;
    const written = new Promise(resolve => { markWritten = resolve; });
    const gate = new Promise(resolve => { releaseCommit = resolve; });
    const originalTransaction = db.transaction.getMockImplementation();
    const transactionSpy = vi.spyOn(db, 'transaction').mockImplementation((...args) => {
      const callback = args.at(-1);
      const scope = args.slice(1, -1).flat();
      if (scope.some(table => table?.name === 'sales') && typeof callback === 'function') {
        const wrapped = async (...callbackArgs) => {
          const result = await callback(...callbackArgs);
          const durable = await database.table('sales').get(orderB.id);
          if (durable?.isLockedForCheckout === true && durable.checkoutAttemptId) {
            markWritten();
            await Dexie.waitFor(gate);
          }
          return result;
        };
        return originalTransaction(...args.slice(0, -1), wrapped);
      }
      return originalTransaction(...args);
    });

    try {
      const lockPromise = useActiveOrders.getState().lockOrderForCheckout(orderB.id, {
        checkoutAttemptId: 'attempt-b-race', actorHandle
      });
      await written;
      useActiveOrders.setState({ currentOrderId: orderC.id, isCurrentOrderLocked: false });
      releaseCommit();
      await expect(lockPromise).resolves.toMatchObject({ success: true });

      const state = useActiveOrders.getState();
      expect(state.currentOrderId).toBe(orderC.id);
      expect(state.isCurrentOrderLocked).toBe(false);
      expect(state.activeOrders.get(orderB.id)).toMatchObject({
        isLockedForCheckout: true, checkoutAttemptId: 'attempt-b-race', items: orderB.items, total: orderB.total
      });
      expect(state.activeOrders.get(orderC.id)).toEqual(orderC);
      expect(await database.table('sales').get(orderB.id)).toMatchObject({
        isLockedForCheckout: true, checkoutAttemptId: 'attempt-b-race'
      });
    } finally {
      releaseCommit();
      transactionSpy.mockRestore();
      captureSpy.mockRestore();
      stateSpy.mockRestore();
      dbState.realDatabase = null;
      database.close();
      await database.delete();
    }
  });

  it('rejects item additions and edits on a protected order without changing another order', async () => {
    const lockedOrder = {
      ...useActiveOrders.getState().activeOrders.get('order-a'),
      isLockedForCheckout: true,
      checkoutAttemptId: 'attempt-a',
      checkoutFinancialIntentId: 'intent-a',
      checkoutFinancialIdempotencyKey: 'key-a'
    };
    useActiveOrders.setState({
      activeOrders: new Map([
        ['order-a', lockedOrder],
        ['order-c', useActiveOrders.getState().activeOrders.get('order-c')]
      ])
    });

    const addResult = await useActiveOrders.getState().addItemToOrder('order-a', {
      id: 'product-new', name: 'Nuevo producto', price: 10, quantity: 1
    });
    const editResult = useActiveOrders.getState().updateOrderItems('order-a', (items) => [
      ...items, { id: 'product-new', name: 'Nuevo producto', price: 10, quantity: 1 }
    ]);

    expect(addResult).toMatchObject({ success: false, code: 'ORDER_CHECKOUT_LOCKED' });
    expect(editResult).toMatchObject({ success: false, code: 'ORDER_CHECKOUT_LOCKED' });
    expect(useActiveOrders.getState().activeOrders.get('order-a')).toEqual(lockedOrder);
    expect(useActiveOrders.getState().activeOrders.get('order-c')).toEqual(makeOrder('order-c'));
  });

  it('unlocks A in memory and Dexie without changing currentOrderId C', async () => {
    await useActiveOrders.getState().lockOrderForCheckout('order-a');
    useActiveOrders.setState({ currentOrderId: 'order-c', isCurrentOrderLocked: false });

    const result = await useActiveOrders.getState().unlockOrder('order-a');

    expect(result.success).toBe(true);
    expect(useActiveOrders.getState().currentOrderId).toBe('order-c');
    expect(useActiveOrders.getState().isCurrentOrderLocked).toBe(false);
    expect(useActiveOrders.getState().activeOrders.get('order-a')).toMatchObject({
      isLockedForCheckout: false,
      lockedAt: null
    });
    expect(dbState.sales.get('order-a')).toMatchObject({
      isLockedForCheckout: false,
      lockedAt: null
    });
  });

  it('keeps isCurrentOrderLocked unchanged when unlocking a non-current order', async () => {
    await useActiveOrders.getState().lockOrderForCheckout('order-a');
    useActiveOrders.setState({ currentOrderId: 'order-c', isCurrentOrderLocked: true });

    await useActiveOrders.getState().unlockOrder('order-a');

    expect(useActiveOrders.getState().currentOrderId).toBe('order-c');
    expect(useActiveOrders.getState().isCurrentOrderLocked).toBe(true);
  });

  it('allows two consecutive unlock calls without affecting another order', async () => {
    await useActiveOrders.getState().lockOrderForCheckout('order-a');
    useActiveOrders.setState({ currentOrderId: 'order-c', isCurrentOrderLocked: false });

    const first = await useActiveOrders.getState().unlockOrder('order-a');
    const second = await useActiveOrders.getState().unlockOrder('order-a');

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(useActiveOrders.getState().activeOrders.get('order-c')).toEqual(makeOrder('order-c'));
    expect(dbState.sales.get('order-c')).toMatchObject({ isLockedForCheckout: false, lockedAt: null });
  });
});

it('retains a pending direct checkout while allowing only one commercial cart across hydration', async () => {
  grantCashier('actor-a');
  const pending = {
    ...dbState.sales.get('order-a'),
    checkoutDraft: true,
    checkoutAttemptId: 'attempt-a',
    checkoutParkedAttemptId: 'attempt-a',
    checkoutFinancialIntentId: 'intent-a',
    checkoutFinancialIdempotencyKey: 'key-a',
    checkoutActorKey: 'actor-a',
    isLockedForCheckout: true
  };
  dbState.sales.set(pending.id, pending);
  dbState.sales.delete('order-c');
  useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null });
  await useActiveOrders.getState().loadOrdersFromDB();
  const orderB = useActiveOrders.getState().currentOrderId;
  expect(orderB).toBe('sal-generated');
  expect(useActiveOrders.getState().activeOrders.get(orderB)).toMatchObject({ isSaved: false, items: [] });
  expect(useActiveOrders.getState().createOrder()).toBeNull();

  const draftB = { ...useActiveOrders.getState().activeOrders.get(orderB), customer: { id: 'buyer-b' }, saleDiscount: { amount: 2 } };
  useActiveOrders.setState({ activeOrders: new Map([[orderB, draftB]]), currentOrderId: 'order-a' });
  await useActiveOrders.getState().loadOrdersFromDB();
  expect(useActiveOrders.getState().currentOrderId).toBe(orderB);
  expect(useActiveOrders.getState().activeOrders.get('order-a')).toMatchObject({ ...pending, isSaved: false });
  expect(useActiveOrders.getState().createOrder()).toBeNull();

  const restoredB = useActiveOrders.getState().activeOrders.get(orderB);
  dbState.sales.set('order-a', { ...pending, status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-a', cloudSalesSyncStatus: 'synced' });
  dbState.logs = [{ saleId: 'order-a', status: 'COMPLETED', type: 'CLOUD_SALE', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-a' }];
  const reconcile = () => useActiveOrders.getState().reconcileParkedCloudCheckout({
    orderId: 'order-a', intentId: 'intent-a', actorHandle: { actorKey: 'actor-a', assertCurrent: vi.fn() }
  });
  // A log alone cannot authorize removal without the original FIN01 identity.
  expect(await reconcile()).toBe(false);
  expect(useActiveOrders.getState().activeOrders.get('order-a')).toMatchObject({ ...pending, isSaved: false });
  expect(useActiveOrders.getState().currentOrderId).toBe(orderB);
  expect(useActiveOrders.getState().activeOrders.get(orderB)).toBe(restoredB);
  expect(dbState.sales.get('order-a').cloudSaleId).toBe('cloud-a');
});


it('persists and recovers the protected Cloud preparation in real IndexedDB and refuses generic checkout and cleanup', async () => {
  const database = new Dexie('lanzo-cloud-preparation-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const handle = { actorKey: 'admin:cloud-test', deviceRef: 'local-device', tenant: { opaqueId: 'tenant-test', databaseName: 'db-test' }, assertCurrent: vi.fn() };
  const actor = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(handle);
  try {
    useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null });
    const draft = {
      id: 'ecom-order-a', origin: 'ecommerce', ecommerceOrderId: 'order-a',
      ecommerceLicenseIdentity: 'context-a', ecommerceDraftStatus: 'prepared',
      ecommerceClaimToken: 'token-a', ecommerceCloudAuthorityGeneration: 'generation-a',
      ecommerceCloudAuthorityState: 'cloud_preparing', ecommerceCloudAuthorityDeviceRef: 'server-device',
      ecommerceConversionAttemptId: 'attempt-a', ecommerceConversionActorIdentity: handle.actorKey,
      ecommerceRemoteConversionStatus: 'reserved', ecommerceCheckoutGateStatus: 'blocked',
      ecommerceCheckoutGateCode: 'ECOMMERCE_CLOUD_CHECKOUT_INTEGRATION_PENDING',
      expectedTotal: 10, items: [{ id: 'product-1', quantity: 1, price: 10 }]
    };
    const first = await useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle);
    expect(first).toMatchObject({ success: true, created: true });
    const saved = await database.table('sales').get(draft.id);
    expect(saved).toMatchObject({ origin: 'ecommerce', status: 'open', checkoutDraft: true,
      ecommerceCloudAuthorityGeneration: 'generation-a',
      ecommerceCloudAuthorityDeviceRef: 'server-device', ecommerceCloudLocalDeviceRef: handle.deviceRef,
      ecommerceConversionAttemptId: 'attempt-a', ecommerceClaimToken: 'token-a', total: 10 });
    expect(await database.table('sales').count()).toBe(1);
    useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null });
    await useActiveOrders.getState().loadOpenOrder(draft.id);
    expect(useActiveOrders.getState().activeOrders.get(draft.id)).toMatchObject({
      ecommerceCloudAuthorityGeneration: 'generation-a', ecommerceCheckoutGateStatus: 'blocked'
    });
    expect(await useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle))
      .toMatchObject({ success: true, created: false });
    expect(await useActiveOrders.getState().persistEcommerceCloudPreparation({
      ...draft, ecommerceCloudAuthorityGeneration: 'incompatible'
    }, handle)).toMatchObject({ success: false });
    expect(await useActiveOrders.getState().lockOrderForCheckout(draft.id)).toMatchObject({ success: false });
    expect(await useActiveOrders.getState().unlockOrder(draft.id)).toMatchObject({ success: false });
    expect(await useActiveOrders.getState().removeOrder(draft.id)).toMatchObject({ success: false });
    expect(await useActiveOrders.getState().releaseEcommerceDraft(draft.id)).toMatchObject({ success: false });
    await expect(useActiveOrders.getState().cancelOrder(draft.id)).rejects.toThrow('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    expect(await database.table('sales').get(draft.id)).toEqual(saved);
  } finally {
    actor.mockRestore();
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it('rehydrates a parked Cloud review intact and lets PWA continue with an independent cart', async () => {
  const database = new Dexie('lanzo-cloud-review-rehydrate-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  try {
    const generation = 'cloud-generation-a';
    const attemptId = 'checkout-attempt-a';
    const intent = {
      id: 'intent-a', operationType: 'sale.cashier_inventory', status: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1, idempotencyKey: `ecommerce:order-a:${generation}`, requestHash: 'hash-a'
    };
    const order = {
      id: 'ecom-order-a', origin: 'ecommerce', ecommerceOrderId: 'order-a',
      ecommerceLicenseIdentity: 'context-a', ecommerceDraftStatus: 'prepared',
      ecommerceCloudAuthorityState: 'cloud_active', ecommerceCloudAuthorityGeneration: generation,
      ecommerceConversionAttemptId: 'conversion-attempt-a', ecommerceConversionActorIdentity: 'admin:cloud-test',
      ecommerceCloudLocalDeviceRef: 'local-device', ecommerceCloudTenantOpaqueId: 'tenant-test',
      ecommerceCloudTenantDatabaseName: 'db-test', ecommerceCheckoutSnapshot: {
        ecommerceOrderId: 'order-a', ecommerceConversionKey: 'ecommerce:order-a'
      },
      status: 'open', checkoutDraft: true, isLockedForCheckout: true,
      checkoutAttemptId: attemptId, ecommerceCanonicalCheckoutAttemptId: attemptId,
      checkoutActorKey: 'admin:cloud-test', checkoutDeviceRef: 'local-device',
      checkoutTenantOpaqueId: 'tenant-test', checkoutTenantDatabaseName: 'db-test',
      checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: intent.idempotencyKey,
      ecommerceCloudBoundRequestHash: intent.requestHash,
      checkoutEcommerceReview: {
        version: 1, orderId: 'ecom-order-a', checkoutAttemptId: attemptId, generation,
        conversionAttemptId: 'conversion-attempt-a', actorKey: 'admin:cloud-test',
        deviceRef: 'local-device', tenantOpaqueId: 'tenant-test', tenantDatabaseName: 'db-test',
        intentId: intent.id, financialKey: intent.idempotencyKey, requestHash: intent.requestHash,
        parkedAt: '2026-12-20T14:00:00.000Z'
      },
      items: [{ id: 'product-1', quantity: 1, price: 10 }], total: 10,
      timestamp: '2026-12-20T14:00:00.000Z', updatedAt: '2026-12-20T14:00:00.000Z'
    };
    await database.table('sales').put(order);
    await database.table('financial_intents').put(intent);
    useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null });

    await useActiveOrders.getState().loadOrdersFromDB();

    const restored = useActiveOrders.getState().activeOrders.get(order.id);
    expect(restored).toMatchObject({
      isLockedForCheckout: true, checkoutAttemptId: attemptId,
      checkoutEcommerceReview: order.checkoutEcommerceReview,
      checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: intent.idempotencyKey
    });
    expect(await database.table('financial_intents').get(intent.id)).toEqual(intent);
    expect(useActiveOrders.getState().currentOrderId).not.toBe(order.id);
    expect(useActiveOrders.getState().activeOrders.get(useActiveOrders.getState().currentOrderId))
      .toMatchObject({ isSaved: false, items: [] });
    expect(getAdminUpdateCartState()).toEqual({ checkoutLocked: false, hasOpenCart: false });
    expect(await database.table('sales').get(order.id)).toMatchObject({
      isLockedForCheckout: true, checkoutAttemptId: attemptId,
      checkoutEcommerceReview: order.checkoutEcommerceReview
    });
  } finally {
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it('archives an exact unbound predecessor before persisting a successor generation', async () => {
  const database = new Dexie('lanzo-cloud-successor-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const handle = { actorKey: 'admin:cloud-test', deviceRef: 'local-device', tenant: { opaqueId: 'tenant-test', databaseName: 'db-test' }, assertCurrent: vi.fn() };
  const actor = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(handle);
  const draft = {
    id: 'ecom-order-a', origin: 'ecommerce', ecommerceOrderId: 'order-a',
    ecommerceLicenseIdentity: 'context-a', ecommerceDraftStatus: 'prepared',
    ecommerceClaimToken: 'token-a', ecommerceCloudAuthorityGeneration: 'generation-b',
    ecommerceCloudAuthorityState: 'cloud_preparing', ecommerceCloudAuthorityDeviceRef: 'server-device',
    ecommerceConversionAttemptId: 'attempt-b', ecommerceConversionActorIdentity: handle.actorKey,
    ecommerceRemoteConversionStatus: 'reserved', ecommerceCheckoutGateStatus: 'blocked',
    expectedTotal: 10, items: [{ id: 'product-1', quantity: 1, price: 10 }]
  };
  const predecessor = {
    generation: 'generation-a', attemptId: 'attempt-a', financialKey: null,
    requestHash: null, requestDigest: null,
    terminalResolution: { kind: 'cloud_closed_before_binding', generation: 'generation-a',
      attemptId: 'attempt-a', closedAt: '2026-12-11T10:00:00.000Z' }
  };
  const old = {
    ...draft, ecommerceCloudAuthorityGeneration: predecessor.generation,
    ecommerceCloudAuthorityState: 'cloud_closed_before_binding',
    ecommerceConversionAttemptId: predecessor.attemptId,
    ecommerceCloudTerminalResolution: predecessor.terminalResolution,
    ecommerceConversionStatus: 'error', ecommerceCloudLocalDeviceRef: handle.deviceRef,
    ecommerceCloudTenantOpaqueId: handle.tenant.opaqueId,
    ecommerceCloudTenantDatabaseName: handle.tenant.databaseName,
    ecommerceCloudAuthorityHistory: [], status: 'open', checkoutDraft: true,
    isLockedForCheckout: false, total: 10
  };
  try {
    await database.table('sales').put(old);
    useActiveOrders.setState({ activeOrders: new Map([[old.id, old]]), currentOrderId: old.id });
    const result = await useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle, predecessor);
    expect(result).toMatchObject({ success: true, order: {
      ecommerceCloudAuthorityGeneration: 'generation-b',
      ecommerceConversionAttemptId: 'attempt-b',
      ecommerceCloudAuthorityHistory: [expect.objectContaining({
        generation: 'generation-a', state: 'cloud_closed_before_binding',
        attemptId: 'attempt-a', financialKey: null, requestHash: null,
        terminalResolution: predecessor.terminalResolution
      })]
    } });
    expect(await database.table('sales').get(old.id)).toMatchObject({
      ecommerceCloudAuthorityGeneration: 'generation-b',
      ecommerceConversionAttemptId: 'attempt-b',
      ecommerceCloudAuthorityHistory: [expect.objectContaining({ generation: 'generation-a' })]
    });
  } finally {
    actor.mockRestore();
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it('archives a prepared credit intent only when its customer, inventory and balance identity match', async () => {
  const database = new Dexie('lanzo-cloud-credit-successor-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const handle = { actorKey: 'admin:cloud-credit-test', deviceRef: 'local-device', tenant: { opaqueId: 'tenant-credit', databaseName: 'db-credit' }, assertCurrent: vi.fn() };
  const actor = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(handle);
  const orderUuid = 'order-credit-a';
  const orderId = `ecom-${orderUuid}`;
  const conversionKey = `ecommerce:${orderUuid}`;
  const oldGeneration = 'generation-credit-a';
  const oldAttempt = 'attempt-credit-a';
  const financialKey = `${conversionKey}:${oldGeneration}`;
  const requestHash = `sha256:${'a'.repeat(64)}`;
  const terminalResolution = {
    kind: 'cloud_closed_without_dispatch', generation: oldGeneration, attemptId: oldAttempt,
    closedAt: '2026-12-11T10:00:00.000Z', saleId: orderId, financialKey, requestHash,
    operationType: 'sale.credit'
  };
  const draft = {
    id: orderId, origin: 'ecommerce', ecommerceOrderId: orderUuid,
    ecommerceLicenseIdentity: 'context-credit', ecommerceClaimToken: 'token-credit',
    ecommerceCloudAuthorityGeneration: 'generation-credit-b', ecommerceCloudAuthorityState: 'cloud_preparing',
    ecommerceCloudAuthorityDeviceRef: 'server-device', ecommerceConversionAttemptId: 'attempt-credit-b',
    ecommerceConversionActorIdentity: handle.actorKey, ecommerceRemoteConversionStatus: 'reserved',
    ecommerceCheckoutGateStatus: 'blocked', expectedTotal: 10,
    items: [{ id: 'product-credit', quantity: 1, price: 10 }]
  };
  const old = {
    ...draft, ecommerceCloudAuthorityGeneration: oldGeneration,
    ecommerceCloudAuthorityState: terminalResolution.kind, ecommerceConversionAttemptId: oldAttempt,
    ecommerceCloudTerminalResolution: terminalResolution, ecommerceCloudLocalDeviceRef: handle.deviceRef,
    ecommerceCloudTenantOpaqueId: handle.tenant.opaqueId, ecommerceCloudTenantDatabaseName: handle.tenant.databaseName,
    ecommerceCloudAuthorityHistory: [], ecommerceConversionStatus: 'error', ecommerceCloudBoundRequestHash: requestHash,
    checkoutFinancialIntentId: 'intent-credit-a', checkoutFinancialIdempotencyKey: financialKey,
    checkoutAttemptId: 'checkout-credit-a', status: 'open', checkoutDraft: true,
    isLockedForCheckout: true, total: 10
  };
  const requestPayload = {
    customer_id: 'customer-credit-a',
    sale: {
      id: orderId, local_sale_id: orderId, sales_channel: 'ecommerce', ecommerce_order_id: orderUuid,
      total: 10, amount_paid: 3, balance_due: 7, payment_method: 'mixed_credit', customer_id: 'wrong-customer',
      metadata: { ecommerceConversionKey: conversionKey, cloudInventoryEffects: true, cloudCreditEffects: true }
    }
  };
  const intent = {
    id: 'intent-credit-a', idempotencyKey: financialKey, requestHash, operationType: 'sale.credit',
    requestPayload, status: 'PREPARED', dispatchAttemptCount: 0,
    firstDispatchAt: null, lastDispatchAt: null, recoveryLeaseId: null, recoveryLeaseUntil: null,
    originActorKey: handle.actorKey, originDeviceRef: handle.deviceRef,
    originTenantOpaqueId: handle.tenant.opaqueId, originTenantDatabaseName: handle.tenant.databaseName
  };
  try {
    await database.table('sales').put(old);
    await database.table('financial_intents').put(intent);
    useActiveOrders.setState({ activeOrders: new Map([[old.id, old]]), currentOrderId: old.id });

    await expect(useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle, {
      generation: oldGeneration, attemptId: oldAttempt, financialKey, requestHash, requestDigest: 'b'.repeat(64), terminalResolution
    })).resolves.toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' });
    expect((await database.table('sales').get(orderId)).ecommerceCloudAuthorityGeneration).toBe(oldGeneration);

    requestPayload.sale.customer_id = requestPayload.customer_id;
    await database.table('financial_intents').update(intent.id, { requestPayload });
    const result = await useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle, {
      generation: oldGeneration, attemptId: oldAttempt, financialKey, requestHash, requestDigest: 'b'.repeat(64), terminalResolution
    });
    expect(result).toMatchObject({ success: true, order: {
      ecommerceCloudAuthorityGeneration: 'generation-credit-b',
      ecommerceCloudAuthorityHistory: [expect.objectContaining({
        generation: oldGeneration, financialKey, requestHash, terminalResolution,
        intentId: intent.id
      })]
    } });
  } finally {
    actor.mockRestore();
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it('does not manufacture a local successor draft when the predecessor SALES evidence is missing', async () => {
  const database = new Dexie('lanzo-cloud-successor-missing-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const handle = { actorKey: 'admin:cloud-test', deviceRef: 'local-device', tenant: { opaqueId: 'tenant-test', databaseName: 'db-test' }, assertCurrent: vi.fn() };
  const actor = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(handle);
  const draft = {
    id: 'ecom-order-missing', origin: 'ecommerce', ecommerceOrderId: 'order-missing',
    ecommerceLicenseIdentity: 'context-a', ecommerceClaimToken: 'token-a',
    ecommerceCloudAuthorityGeneration: 'generation-b', ecommerceCloudAuthorityState: 'cloud_preparing',
    ecommerceCloudAuthorityDeviceRef: 'server-device', ecommerceConversionAttemptId: 'attempt-b',
    ecommerceConversionActorIdentity: handle.actorKey, expectedTotal: 10,
    items: [{ id: 'product-1', quantity: 1, price: 10 }]
  };
  const predecessor = { generation: 'generation-a', attemptId: 'attempt-a', financialKey: null,
    requestHash: null, requestDigest: null,
    terminalResolution: { kind: 'cloud_closed_before_binding', generation: 'generation-a',
      attemptId: 'attempt-a', closedAt: '2026-12-11T10:00:00.000Z' } };
  const old = { ...draft, ecommerceCloudAuthorityGeneration: predecessor.generation,
    ecommerceConversionAttemptId: predecessor.attemptId, ecommerceCloudAuthorityState: 'cloud_preparing',
    ecommerceCloudLocalDeviceRef: handle.deviceRef, ecommerceCloudTenantOpaqueId: handle.tenant.opaqueId,
    ecommerceCloudTenantDatabaseName: handle.tenant.databaseName, status: 'open', checkoutDraft: true,
    isLockedForCheckout: false };
  try {
    useActiveOrders.setState({ activeOrders: new Map([[old.id, old]]), currentOrderId: old.id });
    await expect(useActiveOrders.getState().persistEcommerceCloudPreparation(draft, handle, predecessor))
      .resolves.toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' });
    expect(await database.table('sales').count()).toBe(0);
  } finally {
    actor.mockRestore();
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it('rehydrates an isolated direct BLOCKED review without spending the single commercial slot or erasing evidence', async () => {
  grantCashier('actor-qa');
  const {countCommercialOrders} = await import('../../../services/financial/checkoutAttemptRecovery');
  const {generateID} = await import('../../../services/utils');
  const database = new Dexie('lanzo-direct-blocked-review-'+crypto.randomUUID());
  database.version(1).stores({sales:'id,status',financial_intents:'id,idempotencyKey',transaction_log:'++id',menu:'id',product_batches:'id'});
  await database.open();
  dbState.realDatabase=database;
  try {
    const row = {...makeOrder('sal_historical'),status:'open',isSaved:false,checkoutDraft:true,
      isLockedForCheckout:true,checkoutRecoveryVersion:1,checkoutAttemptId:'attempt-blocked',
      checkoutFinancialIntentId:'intent-blocked',checkoutFinancialIdempotencyKey:'key-blocked',
      checkoutParkedAttemptId:'attempt-blocked',checkoutActorKey:'actor-qa'};
    const intent={id:'intent-blocked',idempotencyKey:'key-blocked',operationType:'sale.cashier',
      status:'BLOCKED',dispatchAttemptCount:1,lastReceiptStatus:'BLOCKED'};
    await database.table('sales').put(row);
    await database.table('financial_intents').put(intent);
    vi.mocked(generateID).mockReturnValueOnce('sal_next');
    useActiveOrders.setState({activeOrders:new Map(),currentOrderId:null});
    await useActiveOrders.getState().loadOrdersFromDB();
    const state=useActiveOrders.getState();
    expect(state.currentOrderId).toBe('sal_next');
    expect(countCommercialOrders(state.activeOrders)).toBe(0);
    expect(state.activeOrders.get(row.id)).toMatchObject({isLockedForCheckout:true,checkoutParkedAttemptId:'attempt-blocked'});
    expect(getAdminUpdateCartState()).toEqual({checkoutLocked:false,hasOpenCart:false});
    const orders=new Map(state.activeOrders);
    orders.set('sal_next',{...orders.get('sal_next'),items:[{id:'product-2',quantity:1,price:10}],total:10});
    useActiveOrders.setState({activeOrders:orders});
    expect(countCommercialOrders(orders)).toBe(1);
    expect(useActiveOrders.getState().createOrder()).toBeNull();
    expect(await database.table('sales').get(row.id)).toEqual(row);
    expect(await database.table('financial_intents').get(intent.id)).toEqual(intent);
  } finally {dbState.realDatabase=null;database.close();await database.delete();}
});

// Diagnostic fixture reproduces the reload following a conflict at the hook boundary.
it.each([['CONFLICT',false],['PENDING_RECEIPT',false],['BLOCKED',true]])('R0 durable reload %s marked=%s',async(status,marked)=>{
  grantCashier('actor-qa');
  const {countCommercialOrders}=await import('../../../services/financial/checkoutAttemptRecovery');
  const {generateID}=await import('../../../services/utils');
  const database=new Dexie('lanzo-r0-'+crypto.randomUUID());
  database.version(1).stores({sales:'id,status',financial_intents:'id,idempotencyKey',transaction_log:'++id',menu:'id',product_batches:'id'});
  await database.open();dbState.realDatabase=database;
  try {
    const row={...makeOrder('sal_r0_a'),status:'open',isSaved:false,checkoutDraft:true,isLockedForCheckout:true,checkoutRecoveryVersion:1,checkoutAttemptId:'attempt-a',checkoutActorKey:'actor-qa',checkoutFinancialIntentId:'intent-a',checkoutFinancialIdempotencyKey:'key-a',checkoutParkedAttemptId:marked?'attempt-a':null};
    const intent={id:'intent-a',idempotencyKey:'key-a',operationType:'sale.cashier_inventory',status,dispatchAttemptCount:1,lastReceiptStatus:status};
    await database.table('sales').put(row);await database.table('financial_intents').put(intent);
    vi.mocked(generateID).mockReturnValueOnce('sal_r0_b');
    useActiveOrders.setState({activeOrders:new Map(),currentOrderId:null});
    await useActiveOrders.getState().loadOrdersFromDB();
    const state=useActiveOrders.getState();
    const count=countCommercialOrders(state.activeOrders);
    console.info('R0 STORE OBSERVED',JSON.stringify({status,marked,count,selected:state.currentOrderId,updateState:getAdminUpdateCartState()}));
    await expect(state.cancelOrder(row.id)).rejects.toThrow(/proceso de pago/);
    expect(await database.table('sales').get(row.id)).toEqual(row);
    expect(await database.table('financial_intents').get(intent.id)).toEqual(intent);
    // Not a claim that a partial row suffices for an automatic park:
    // verify the persisted marker is what drives the commercial slot.
    expect(count).toBe(marked?0:1);
    expect(state.currentOrderId).toBe(marked?'sal_r0_b':row.id);
  }finally{dbState.realDatabase=null;database.close();await database.delete();}
});

// R1: the authenticated startup barrier reads the same durable review,
// not the persisted session cart, before permitting a different cashier.
it.each(['valid','legacy','wrong-hash','wrong-device','lease','duplicate','writer-active'])('R1 parked review actor handoff %s',async scenario=>{
  const {
    configureActorOperationalPersistence, refreshPersistedActorCheckoutOwnership,
    getActorCheckoutOwnerships, assertActorOperationalHandoffClear, assertActorSessionCanClose,
    runTrackedActorOperationWithHandle
  }=await import('../../../services/auth/actorOperationalHandoff');
  const {financialRequestHashV1}=await import('../../../services/financial/financialCanonicalV1');
  const tenant={opaqueId:'r1-tenant',databaseName:'LanzoDB_t_r1',generation:1};
  const actorKey='staff:qa-r1';
  const orderId='sal_r1_handoff';
  const requestPayload={sale:{local_sale_id:orderId},items:[],payments:[]};
  const operationType='sale.cashier_inventory';
  const cashSessionId='cash-r1',cashStationId='station-r1';
  // The same original hash and identity that parking stores after dispatch.
  const {canonicalRequest,requestHash}=await financialRequestHashV1({operationType,request:requestPayload,actorKey,cashSessionId,cashStationId});
  const database=new Dexie('lanzo-r1-handoff-'+crypto.randomUUID());
  database.version(1).stores({sales:'id,status',financial_intents:'id,idempotencyKey,operationType',transaction_log:'++id',menu:'id',product_batches:'id'});
  await database.open();dbState.realDatabase=database;
  const row={...makeOrder(orderId),status:'open',isSaved:false,checkoutDraft:true,isLockedForCheckout:true,
    checkoutRecoveryVersion:1,checkoutContinuityVersion:scenario==='legacy'?null:1,checkoutAttemptId:'attempt-r1',
    checkoutParkedAttemptId:'attempt-r1',checkoutActorKey:actorKey,checkoutActorGeneration:3,checkoutDeviceRef:'device-r1',
    checkoutTenantOpaqueId:tenant.opaqueId,checkoutTenantDatabaseName:tenant.databaseName,
    checkoutFinancialIntentId:'intent-r1',checkoutFinancialIdempotencyKey:'key-r1',checkoutDirectReviewHashV1:scenario==='legacy'?null:requestHash};
  const intent={id:'intent-r1',idempotencyKey:'key-r1',ledgerVersion:1,requestContractVersion:1,operationType,cashSessionId,cashStationId,requestPayload,canonicalRequest,
    requestHash:scenario==='wrong-hash'?'sha256:'+'0'.repeat(64):requestHash,status:'CONFLICT',lastReceiptStatus:'CONFLICT',dispatchAttemptCount:1,
    firstDispatchAt:'2026-12-23T13:40:00Z',lastDispatchAt:'2026-12-23T13:40:01Z',
    originActorKey:actorKey,originActorSessionId:'session-r1',originActorGeneration:3,
    originDeviceRef:scenario==='wrong-device'?'other':'device-r1',originTenantOpaqueId:tenant.opaqueId,originTenantDatabaseName:tenant.databaseName,
    ...(scenario==='lease'?{recoveryLeaseId:'lease-r1',recoveryLeaseUntil:new Date(Date.now()+60000).toISOString()}:{})};
  let settle,pending;
  try {
    await database.table('sales').put(row);await database.table('financial_intents').put(intent);
    if(scenario==='duplicate')await database.table('financial_intents').put({...intent,id:'other-intent',idempotencyKey:'other-key'});
    configureActorOperationalPersistence({db:database,stores:{SALES:'sales',FINANCIAL_INTENTS:'financial_intents'}});
    if(scenario==='writer-active'){
      const deferred=new Promise(resolve=>{settle=resolve;});
      pending=runTrackedActorOperationWithHandle({actorKey,generation:3,tenant,assertCurrent:vi.fn()},'sales.processSale',()=>deferred);
    }
    await refreshPersistedActorCheckoutOwnership({tenant});
    const owns=getActorCheckoutOwnerships().some(entry=>entry.orderId===orderId);
    if(scenario==='valid'){
      expect(owns).toBe(false);
      expect(assertActorSessionCanClose({tenant,actorKey})).toBe(true);
      expect(assertActorOperationalHandoffClear({tenant,actorKey:'staff:next'})).toBe(true);
    }else{
      expect(owns).toBe(true);
      expect(()=>assertActorSessionCanClose({tenant,actorKey})).toThrow();
      expect(()=>assertActorOperationalHandoffClear({tenant,actorKey:'staff:next'})).toThrow();
    }
    expect(await database.table('sales').get(orderId)).toEqual(row);
    expect(await database.table('financial_intents').get(intent.id)).toEqual(intent);
  }finally{
    settle?.();await pending;
    await database.table('sales').clear();
    await refreshPersistedActorCheckoutOwnership({tenant});
    dbState.realDatabase=null;database.close();await database.delete();
  }
});

it('R1 the next cashier cannot select another actor’s parked direct review',async()=>{
  const actor=vi.spyOn(actorRuntimeController,'getState').mockReturnValue({status:'granted',actorKey:'staff:next'});
  const capture=vi.spyOn(actorRuntimeController,'capture').mockReturnValue({actorKey:'staff:next',assertCurrent:vi.fn()});
  const row={...makeOrder('sal_foreign_review'),status:'open',isSaved:false,checkoutDraft:true,isLockedForCheckout:true,
    checkoutContinuityVersion:1,checkoutAttemptId:'a',checkoutParkedAttemptId:'a',checkoutActorKey:'staff:old',
    checkoutFinancialIntentId:'intent-a',checkoutFinancialIdempotencyKey:'key-a'};
  try{
    dbState.sales.set(row.id,row);
    useActiveOrders.setState({activeOrders:new Map([[row.id,row],['order-c',makeOrder('order-c')]]),currentOrderId:'order-c'});
    useActiveOrders.getState().switchOrder(row.id);
    expect(useActiveOrders.getState().currentOrderId).toBe('order-c');
    await expect(useActiveOrders.getState().loadOpenOrder(row.id)).resolves.toMatchObject({success:false,code:'CHECKOUT_OWNER_MISMATCH'});
    expect(useActiveOrders.getState().currentOrderId).toBe('order-c');
    expect(dbState.sales.get(row.id)).toEqual(row);
  }finally{capture.mockRestore();actor.mockRestore();}
});

it.each([
  ['lost-marker', 1, false, false, false, 'sal_review'],
  ['still-parked', 1, true, false, false, 'sal_placeholder'],
  ['cart-with-items', 1, false, true, false, 'sal_placeholder'],
  ['multiple-orders', 1, false, false, true, 'sal_placeholder'],
  ['legacy', null, false, false, false, 'sal_placeholder']
])('R1 recarga con carrito seleccionado y revisión durable: %s', async (_case, version, parked, filled, multiple, expectedId) => {
  grantCashier('staff:qa');
  const { useAppStore } = await import('../../../store/useAppStore');
  const { countCommercialOrders, isEmptyUncommittedCommercialCart } = await import('../../../services/financial/checkoutAttemptRecovery');
  const appState = vi.spyOn(useAppStore, 'getState').mockReturnValue({ enableMultipleOrders: multiple });
  const database = new Dexie('lanzo-r1-selection-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id,idempotencyKey,operationType', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const row = {
    ...makeOrder('sal_review'), status: 'open', isSaved: false, checkoutDraft: true,
    isLockedForCheckout: true, checkoutRecoveryVersion: 1, checkoutContinuityVersion: version,
    checkoutAttemptId: 'attempt-r1', checkoutParkedAttemptId: parked ? 'attempt-r1' : null,
    checkoutFinancialIntentId: 'intent-r1', checkoutFinancialIdempotencyKey: 'key-r1',
    checkoutActorKey: 'staff:qa', checkoutDirectReviewHashV1: parked ? 'sha256:' + 'a'.repeat(64) : null
  };
  const intent = {
    id: 'intent-r1', idempotencyKey: 'key-r1', operationType: 'sale.cashier_inventory',
    status: 'CONFLICT', lastReceiptStatus: 'CONFLICT', dispatchAttemptCount: 1,
    requestPayload: { sale: { local_sale_id: row.id }, items: [], payments: [] }
  };
  const selected = {
    ...makeOrder('sal_placeholder'), isSaved: false,
    items: filled ? [{ id: 'product-2', quantity: 1, price: 10 }] : [],
    total: filled ? 10 : 0
  };
  try {
    await database.table('sales').put(row);
    await database.table('financial_intents').put(intent);
    useActiveOrders.setState({ activeOrders: new Map([[selected.id, selected]]), currentOrderId: selected.id });
    await useActiveOrders.getState().loadOrdersFromDB();
    const state = useActiveOrders.getState();
    expect(countCommercialOrders(state.activeOrders)).toBe((parked ? 0 : 1) + (filled ? 1 : 0));
    expect(state.activeOrders.get(row.id)).toMatchObject({ isLockedForCheckout: true, checkoutAttemptId: row.checkoutAttemptId });
    expect(isEmptyUncommittedCommercialCart(state.activeOrders.get(selected.id))).toBe(!filled);
    expect(state.currentOrderId).toBe(expectedId);
    expect(state.isCurrentOrderLocked).toBe(expectedId === row.id);
    expect(await database.table('sales').get(row.id)).toEqual(row);
    expect(await database.table('financial_intents').get(intent.id)).toEqual(intent);
    if (expectedId === row.id) expect(state.createOrder()).toBeNull();
  } finally {
    appState.mockRestore();
    dbState.realDatabase = null;
    database.close();
    await database.delete();
  }
});

it.each([undefined, 1])('keeps protected SALES out of another session across both hydration paths (version %s)', async version => {
  const { resetAndHydrateActiveOrdersForTenant, selectCurrentOrder } = await import('../useActiveOrders');
  const database = new Dexie('review-session-' + crypto.randomUUID());
  database.version(1).stores({ sales: 'id,status', financial_intents: 'id', transaction_log: '++id', menu: 'id', product_batches: 'id' });
  await database.open();
  dbState.realDatabase = database;
  const router = await import('../../../services/db/tenantRuntimeRouter');
  const tenant = { opaqueId: 'tenant', databaseName: database.name, generation: 1 };
  const readiness = vi.spyOn(router, 'getTenantRuntimeReadiness').mockReturnValue({ ready: true, runtime: tenant });
  const signIn = async actorId => {
    actorRuntimeController.lock();
    expect(useActiveOrders.getState().activeOrders.has('private')).toBe(false);
    actorRuntimeController.beginAuthentication({ actorType: 'staff' });
    actorRuntimeController.beginHandoffCheck();
    await resetAndHydrateActiveOrdersForTenant();
    expect(useActiveOrders.getState().activeOrders.has('private')).toBe(false);
    actorRuntimeController.grant({ actorType: 'staff', actorId, sessionId: actorId, deviceRef: 'device', permissions: ['pos'] });
  };
  const sale = { ...makeOrder('private'), status: 'open', isSaved: false, checkoutDraft: true,
    isLockedForCheckout: true, checkoutActorKey: 'staff:original', checkoutContinuityVersion: version,
    checkoutTenantOpaqueId: tenant.opaqueId, checkoutTenantDatabaseName: tenant.databaseName,
    checkoutAttemptId: 'held', checkoutParkedAttemptId: 'held', checkoutFinancialIntentId: 'intent',
    checkoutFinancialIdempotencyKey: 'key', customerId: 'private-customer',
    items: [{ id: 'product-1', trackStock: true, quantity: 1, price: 20 }] };
  const intent = { id: 'intent', status: 'BLOCKED', dispatchAttemptCount: 1 };
  try {
    await database.sales.put({ ...sale, checkoutParkedAttemptId: null });
    await database.financial_intents.put(intent);
    await signIn('original');
    expect(useActiveOrders.getState()).toMatchObject({ currentOrderId: sale.id, isCurrentOrderLocked: true });
    await database.sales.put(sale);
    await signIn('original');
    expect(useActiveOrders.getState().activeOrders.has(sale.id)).toBe(true);
    useActiveOrders.getState().switchOrder(sale.id);
    expect(selectCurrentOrder(useActiveOrders.getState())?.id).toBe(sale.id);
    const { partialize, merge } = useActiveOrders.persist.getOptions();
    const snapshot = partialize(useActiveOrders.getState());
    expect(snapshot.activeOrders.find(([id]) => id === sale.id)[1].checkoutParkedAttemptId).toBeNull();
    const { generateID } = await import('../../../services/utils');
    vi.mocked(generateID).mockReturnValueOnce('sal_next');
    await signIn('next');
    const redacted = merge(snapshot, useActiveOrders.getState());
    expect(redacted.activeOrders.has(sale.id)).toBe(false);
    expect(redacted.currentOrderId).not.toBe(sale.id);
    expect(useActiveOrders.getState().activeOrders.has(sale.id)).toBe(false);
    await useActiveOrders.getState().loadOrdersFromDB();
    const state = useActiveOrders.getState();
    expect(state.activeOrders.has(sale.id)).toBe(false);
    expect(JSON.stringify(partialize(state))).not.toContain('private-customer');
    const { countCommercialOrders } = await import('../../../services/financial/checkoutAttemptRecovery');
    expect(countCommercialOrders(state.activeOrders)).toBe(0);
    const { getSessionAvailableStock } = await import('../../../store/orderActions');
    const { evaluateProvisionalCartChange, validateCartCheckoutPriority } = await import('../../../services/sales/localCartPriority');
    const item = { ...sale.items[0], stock: 1, committedStock: 0 };
    const orderId = state.currentOrderId;
    expect(getSessionAvailableStock(state, item, orderId)).toBe(0);
    expect(evaluateProvisionalCartChange({ state, orderId, nextItems: [item] })).toMatchObject({ code: 'LOCAL_SOURCE_CHECKOUT_LOCKED' });
    const cart = { ...state, activeOrders: new Map([[orderId, { items: [item] }]]) };
    expect(validateCartCheckoutPriority({ state: cart, orderId })).toMatchObject({ origin: 'Cobro protegido' });
    state.switchOrder(sale.id);
    expect(selectCurrentOrder(useActiveOrders.getState())?.id).not.toBe(sale.id);
    await expect(state.loadOpenOrder(sale.id)).resolves.toMatchObject({ code: 'CHECKOUT_OWNER_MISMATCH' });
    await expect(state.cancelOrder(sale.id)).rejects.toThrow();
    await expect(state.cancelOpenSaleByIdFromPos(sale.id)).resolves.toMatchObject({ success: false });
    readiness.mockReturnValue({ ready: true, runtime: { ...tenant, opaqueId: 'other' } });
    await signIn('original');
    expect(useActiveOrders.getState().activeOrders.has(sale.id)).toBe(false);
    expect(await database.sales.get(sale.id)).toEqual(sale);
    expect(await database.financial_intents.get(intent.id)).toEqual(intent);
  } finally {
    actorRuntimeController.lock(); readiness.mockRestore(); dbState.realDatabase = null;
    await database.delete();
  }
});
