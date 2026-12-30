import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../db/dexie', async () => {
  const { default: Dexie } = await import('dexie');
  const STORES = { SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches',
    TRANSACTION_LOG: 'transaction_log', INVENTORY_EVENTS: 'inventory_events', SEQUENCES: 'sequences', COMPANY: 'company' };
  const db = new Dexie('local-commit-boundary');
  db.version(1).stores({ sales: 'id,status', menu: 'id', product_batches: 'id,productId',
    transaction_log: 'id', inventory_events: 'id,[saleId+productId]', sequences: 'id', company: 'id', sync_outbox: 'id' });
  return { db, STORES };
});
vi.mock('../../../store/useSalesStore', () => ({ useSalesStore: { getState: () => ({ loadRecentSales: async () => {} }) } }));
const splitAuthorityRuntime = vi.hoisted(() => ({
  dataAuthority: 'local',
  routeDecision: null
}));
vi.mock('../../salesCloud/salesCloudCashierService', () => ({ salesCloudCashierService: {
  shouldUseCloudCashierSale: async ({ expectedAuthoritySnapshot } = {}) => ({
    useCloud: false,
    authority: 'local',
    authoritySnapshot: expectedAuthoritySnapshot || { dataAuthority: splitAuthorityRuntime.dataAuthority }
  }),
  captureCashierAuthoritySnapshot: vi.fn(() => ({ dataAuthority: splitAuthorityRuntime.dataAuthority })),
  assertCashierAuthoritySnapshotCurrent: vi.fn(({ snapshot, actorContext } = {}) => {
    actorContext?.assertCurrent?.('pos');
    if (snapshot && snapshot.dataAuthority !== splitAuthorityRuntime.dataAuthority) {
      throw Object.assign(new Error('CHECKOUT_AUTHORITY_CONTEXT_STALE'), { code: 'CHECKOUT_AUTHORITY_CONTEXT_STALE' });
    }
    return true;
  }),
  resolveCloudSplitTableSaleRoute: vi.fn(async ({ authoritySnapshot } = {}) => splitAuthorityRuntime.routeDecision || ({
    allowed: authoritySnapshot?.dataAuthority === 'local' || authoritySnapshot?.dataAuthority === 'cloud',
    route: authoritySnapshot?.dataAuthority || 'unavailable',
    authority: authoritySnapshot?.dataAuthority || 'unavailable'
  })),
  processCloudSplitTableSale: vi.fn(async () => ({ success: true, childSales: [] }))
} }));
vi.mock('../../salesCloud/salesCloudShadowService', () => ({ salesCloudShadowService: { syncSaleShadowAfterLocalCommit: async () => {} } }));
vi.mock('../../sales/postSaleEffects', () => ({
  runPostSaleEffects: async () => undefined,
  runPostSaleEffectsForCloudCommittedSale: async () => undefined
}));

import { db, STORES } from '../../db/dexie';
import { executeSaleTransactionSafe, executeSplitOpenTableOrderTransactionSafe } from '../../db/index';
import { useAppStore } from '../../../store/useAppStore';
import { processSaleCore } from '../processSaleCore';
import { splitOpenTableOrderCore } from '../splitOrderService';
import { actorRuntimeController, createActorRuntimeController } from '../../auth/actorRuntimeController';
import { runCheckoutActorOperation } from '../../auth/actorOperationalHandoff';
import { calculatePricingDetails } from '../../pricingLogic';

let authority, handle, revoked, originalAppState;
const product = { id: 'p', name: 'Producto', price: 10, cost: 4, trackStock: true, stock: 10 };
const params = () => ({ activeOrderId: 'order-a', createdAt: '2026-08-29T12:00:00.000Z', saleTimestamp: '2026-08-30T00:00:00.000Z', order: [{ ...product, quantity: 1 }], total: 10,
  paymentData: { paymentMethod: 'tarjeta', amountPaid: 10 }, features: {}, actorContext: handle,
  allProducts: [product], companyName: 'Test' });
const deps = execute => ({ STORES,
  loadData: (table, id) => db.table(table).get(id),
  loadMultipleData: (table, ids) => db.table(table).bulkGet(ids),
  queryBatchesByProductIdAndActive: async () => [], queryByIndex: async () => [],
  saveData: (table, value) => db.table(table).put(value),
  executeSaleTransactionSafe: execute,
  useStatsStore: { getState: () => ({ updateStatsForNewSale: async () => {} }) },
  roundCurrency: value => Math.round(value * 100) / 100, calculatePricingDetails,
  Logger: { time() {}, timeEnd() {}, warn() {}, error() {}, info() {} }
});
const execute = executeSaleTransactionSafe;
const run = executeSale => runCheckoutActorOperation({ orderId: 'order-a', recognizeLocalCommit: true,
  operation: () => processSaleCore(params(), deps(executeSale)) });
const buildSplitParent = () => ({
  id: 'split-parent-a', status: 'open', orderType: 'table', tableData: 'Mesa 5',
  timestamp: '2026-08-29T12:00:00.000Z', updatedAt: '2026-08-29T12:00:00.000Z',
  total: '20', subtotal: '20', discountTotal: '0', currency: 'MXN',
  items: [{ id: 'p', name: 'Producto', quantity: 2, price: 10, unitPrice: 10,
    lineId: 'split-line-1', lineTotal: 20, selectedModifiers: [],
    inventoryReservation: { source: 'table', committedQuantity: 2, committedBatches: [] } }]
});
const splitParams = (parent, overrides = {}) => ({
  parentOrderId: parent.id, orderSnapshot: structuredClone(parent.items), splitIntent: 'by_items',
  tickets: [
    { label: 'A', paymentData: { paymentMethod: 'tarjeta', amountPaid: '10', sendReceipt: false }, lines: [{ lineIndex: 0, quantity: 1 }] },
    { label: 'B', paymentData: { paymentMethod: 'tarjeta', amountPaid: '10', sendReceipt: false }, lines: [{ lineIndex: 0, quantity: 1 }] }
  ],
  features: { hasKDS: false }, companyName: 'Test', licenseDetails: useAppStore.getState().licenseDetails,
  actorContext: handle, ...overrides
});
const splitDeps = (executeSplit = executeSplitOpenTableOrderTransactionSafe) => ({
  loadData: (table, id) => db.table(table).get(id),
  loadMultipleData: (table, ids) => db.table(table).bulkGet(ids),
  STORES, executeSplitOpenTableOrderTransactionSafe: executeSplit,
  useStatsStore: { getState: () => ({ updateStatsForNewSale: async () => {} }) },
  roundCurrency: value => Math.round(value * 100) / 100,
  sendReceiptWhatsApp: async () => true,
  Logger: { time() {}, timeEnd() {}, warn() {}, error() {} },
  restaurantOrdersRepository: { getRestaurantOrderByLocalOrder: async () => ({ success: true, found: false, order: null }) }
});
afterEach(() => {
  vi.restoreAllMocks();
  if (originalAppState) useAppStore.setState(originalAppState);
});
beforeEach(async () => {
  splitAuthorityRuntime.dataAuthority = 'local';
  splitAuthorityRuntime.routeDecision = null;
  originalAppState = useAppStore.getState();
  useAppStore.setState({
    appStatus: 'ready',
    licenseDetails: {
      license_key: 'local-commit-boundary-license',
      valid: true,
      plan_code: 'free_trial',
      features: {
        cloud_pos_sync: false,
        cloud_sales_cashier: false,
        cloud_sales_credit: false,
        cloud_cash_sync: false
      }
    }
  });
  await Promise.all(db.tables.map(table => table.clear()));
  await db.table('menu').put(product);
  authority = createActorRuntimeController({ getTenantAuthority: () => ({ opaqueId: 't', databaseName: db.name, generation: 1 }) });
  authority.beginAuthentication({ actorType: 'staff' });
  authority.grant({ actorType: 'staff', actorId: 'a', sessionId: 's', permissions: ['pos'], deviceRef: 'd' });
  const captured = authority.capture();
  revoked = false;
  handle = { ...captured, assertCurrent(permission) {
    const current = captured.assertCurrent(permission);
    if (permission === 'pos' && revoked) throw Object.assign(new Error('POS revoked'), { code: 'ACTOR_PERMISSION_DENIED' });
    return current;
  } };
  vi.spyOn(actorRuntimeController, 'capture').mockImplementation(() => handle);
  vi.spyOn(actorRuntimeController, 'getState').mockImplementation(() => authority.getState());
  await db.table('sales').put({ id: 'order-a', status: 'open', isLockedForCheckout: true,
    checkoutAttemptId: 'attempt-a', checkoutActorKey: handle.actorKey, items: params().order });
});
afterAll(async () => { await db.delete(); });

it('rolls back sale, inventory and lock when POS is revoked inside the transaction', async () => {
  const hook = function () { revoked = true; };
  db.table('sales').hook('updating', hook);
  try {
    expect((await run(execute)).success).toBe(false);
    expect((await db.table('sales').get('order-a')).status).toBe('open');
    expect((await db.table('sales').get('order-a')).isLockedForCheckout).toBe(true);
    expect((await db.table('menu').get('p')).stock).toBe(10);
    expect(await db.table('transaction_log').count()).toBe(0);
  } finally { db.table('sales').hook('updating').unsubscribe(hook); }
});

it.each(['confirmed', 'confirmed-binding-change', 'lost-response'])('recognizes exactly one committed sale after revocation: %s', async mode => {
  const result = await run(async (...args) => {
    const committed = await execute(...args);
    revoked = true;
    if (mode === 'confirmed-binding-change') authority.lock('session_changed_after_commit');
    if (mode === 'lost-response') throw new Error('Response lost after commit');
    return committed;
  });
  expect(result).toMatchObject({ success: true, saleId: 'order-a' });
  expect((await db.table('menu').get('p')).stock).toBe(9);
  expect(await db.table('transaction_log').count()).toBe(1);
  expect((await db.table('sales').get('order-a')).status).toBe('closed');
  expect((await db.table('sales').get('order-a')).isLockedForCheckout).toBe(false);
  const retry = await processSaleCore(params(), deps(execute));
  expect(retry).toMatchObject({ success: true, saleId: 'order-a' });
  expect((await db.table('menu').get('p')).stock).toBe(9);
  expect(await db.table('transaction_log').count()).toBe(1);
});


it('rejects a new operation without POS before invoking the transaction', async () => {
  revoked = true;
  const commit = vi.fn(execute);
  await expect(run(commit)).rejects.toMatchObject({ code: 'ACTOR_PERMISSION_DENIED' });
  expect(commit).not.toHaveBeenCalled();
  expect((await db.table('sales').get('order-a')).status).toBe('open');
});

it('does not accept another actor as owner of a confirmed receipt', async () => {
  expect((await run(execute)).success).toBe(true);
  authority.lock();
  authority.beginAuthentication({ actorType: 'staff' });
  authority.grant({ actorType: 'staff', actorId: 'b', sessionId: 'other', permissions: ['pos'], deviceRef: 'd' });
  handle = authority.capture();
  expect((await run(execute)).success).toBe(false);
  expect((await db.table('menu').get('p')).stock).toBe(9);
  expect(await db.table('transaction_log').count()).toBe(1);
});

it('keeps an unreadable outcome uncertain and reconciles it without another commit', async () => {
  const inputs = deps(async (...args) => { await execute(...args); throw new Error('lost-response'); });
  const read = inputs.loadData;
  let reads = 0;
  inputs.loadData = (table, id) => {
    if (table === 'sales' && ++reads > 1) throw new Error('receipt unavailable');
    return read(table, id);
  };
  const commit = vi.spyOn(inputs, 'executeSaleTransactionSafe');
  expect(await processSaleCore(params(), inputs)).toMatchObject({ code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false });
  expect(commit).toHaveBeenCalledTimes(1);
  expect(await processSaleCore(params(), deps(execute))).toMatchObject({ success: true, saleId: 'order-a' });
  expect(await db.table('transaction_log').count()).toBe(1);
  expect((await db.table('menu').get('p')).stock).toBe(9);
});


it.each([false, true])('keeps the final authority guard for nonlocal or unopted operations (%s)', async enabled => {
  await expect(runCheckoutActorOperation({ orderId: 'order-a', recognizeLocalCommit: enabled,
    operation: async () => {
      authority.lock('session_changed');
      return { success: true, saleId: 'order-a', financialResult: {
        status: 'success', sourceMode: enabled ? 'cloud_committed' : 'local_committed'
      } };
    }
  })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
});


it('rejects another owner of an open checkout before any financial write', async () => {
  await db.table('sales').update('order-a', { checkoutActorKey: 'staff:other' });
  expect((await run(execute)).success).toBe(false);
  expect((await db.table('sales').get('order-a')).isLockedForCheckout).toBe(true);
  expect((await db.table('menu').get('p')).stock).toBe(10);
  expect(await db.table('transaction_log').count()).toBe(0);
});

it('rejects a historically protected ecommerce review before any financial write', async () => {
  await db.table('sales').update('order-a', {
    origin: 'ecommerce', ecommerceOrderId: 'remote-order-a',
    ecommerceFinancialReviewGeneration: 'review-generation-a',
    ecommerceFinancialReviewState: 'review_protected',
    ecommerceFinancialReview: { state: 'review_protected', financialMode: 'unknown' }
  });

  const result = await run(execute);

  expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
  expect((await db.table('sales').get('order-a')).status).toBe('open');
  expect((await db.table('menu').get('p')).stock).toBe(10);
  expect(await db.table('transaction_log').count()).toBe(0);
});

it('rejects a pending historical review fence before any Local financial write', async () => {
  await db.table('sales').update('order-a', {
    origin: 'ecommerce', ecommerceOrderId: 'remote-order-a',
    ecommerceLicenseIdentity: 'license:test',
    isLockedForCheckout: true,
    ecommerceFinancialReviewPersistencePending: true,
    ecommerceFinancialReviewFence: {
      version: 1, kind: 'historical_review_protection_pending',
      state: 'server_protection_pending', orderId: 'order-a',
      ecommerceOrderId: 'remote-order-a', licenseIdentity: 'license:test',
      actorKey: handle.actorKey, deviceRef: handle.deviceRef,
      tenantOpaqueId: handle.tenant.opaqueId, tenantDatabaseName: handle.tenant.databaseName,
      createdAt: new Date().toISOString()
    }
  });

  const result = await run(execute);

  expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
  expect((await db.table('sales').get('order-a')).status).toBe('open');
  expect((await db.table('menu').get('p')).stock).toBe(10);
  expect(await db.table('transaction_log').count()).toBe(0);
});


it.each(['before', 'after'])('preserves the local boundary with a real same-session permission refresh: %s', async moment => {
  const binding = authority.getState();
  const revoke = () => authority.refreshStaffPermissions({ captured: handle, actorId: handle.actorId, permissions: [] });
  const hook = () => { if (moment === 'before') revoke(); };
  db.table('sales').hook('updating', hook);
  try {
    const result = await run(async (...args) => {
      const committed = await execute(...args);
      if (moment === 'after') revoke();
      return committed;
    });
    expect(result.success).toBe(moment === 'after');
    expect((await db.table('menu').get('p')).stock).toBe(moment === 'after' ? 9 : 10);
    expect(await db.table('transaction_log').count()).toBe(moment === 'after' ? 1 : 0);
    expect(authority.getState()).toMatchObject({ generation: binding.generation, sessionId: binding.sessionId, permissions: [] });
    expect(() => authority.capture('pos')).toThrow();
  } finally { db.table('sales').hook('updating').unsubscribe(hook); }
});

it('preserves both local sale identities and deducts stock once when A loses its response', async () => {
  const saleA = {
    ...params(),
    order: [{ ...product, quantity: 2 }],
    total: 20,
    paymentData: { paymentMethod: 'tarjeta', amountPaid: 20 }
  };
  const saleB = {
    ...params(),
    activeOrderId: 'order-b',
    order: [{ ...product, quantity: 3 }],
    total: 30,
    paymentData: { paymentMethod: 'tarjeta', amountPaid: 30 }
  };
  await db.table('sales').put({
    id: 'order-b', status: 'open', isLockedForCheckout: true,
    checkoutAttemptId: 'attempt-b', checkoutActorKey: handle.actorKey, items: saleB.order
  });

  const recoveredA = await processSaleCore(saleA, deps(async (...args) => {
    await execute(...args);
    throw new Error('Response lost after commit');
  }));
  const completedB = await processSaleCore(saleB, deps(execute));
  expect(recoveredA).toMatchObject({ success: true, saleId: 'order-a' });
  expect(completedB).toMatchObject({ success: true, saleId: 'order-b' });

  for (const [request, result] of [[saleA, recoveredA], [saleB, completedB]]) {
    const repeat = await processSaleCore(request, deps(execute));
    expect(repeat).toMatchObject({ success: true, saleId: result.saleId, folio: result.folio });
  }

  const sales = await db.table('sales').toArray();
  expect(sales.map(sale => sale.id).sort()).toEqual(['order-a', 'order-b']);
  expect(sales.every(sale => sale.status === 'closed')).toBe(true);
  expect(sales.reduce((sum, sale) => sum + Number(sale.total), 0)).toBe(50);
  expect((await db.table('menu').get('p')).stock).toBe(5);
  expect(await db.table('transaction_log').count()).toBe(2);
});


it.each([false, true])('commits the Shadow event in the receipt transaction (outbox fails: %s)', async fail => {
  const originalState = useAppStore.getState;
  vi.spyOn(useAppStore, 'getState').mockImplementation(() => ({
    ...originalState(),
    licenseDetails: { license_key: 'synthetic-tenant', features: { cloud_pos_sync: true, cloud_sales_sync_base: true } }
  }));
  if (fail) await db.table('sync_outbox').add({ id: 'sales.shadow_upsert:order-a:d' });
  const result = await run(execute);
  expect(result.success).toBe(!fail);
  const receipt = await db.table('transaction_log').toCollection().first();
  const sale = await db.table('sales').get('order-a');
  if (fail) {
    expect(receipt).toBeUndefined();
    expect((await db.table('menu').get('p')).stock).toBe(10);
    expect(sale.status).toBe('open');
  } else {
    expect(sale).toMatchObject({ sourceMode: 'shadow', localReceiptId: receipt.id });
    const message = await db.table('sync_outbox').get(sale.cloudShadowIdempotencyKey);
    expect(message).toMatchObject({
      status: 'pending', originActorKey: handle.actorKey,
      payload: { sale: { metadata: { localReceiptId: receipt.id, originDeviceRef: 'd' } } }
    });
  }
});


it('preserves a pending Cloud checkout after the mode switches to Local', async () => {
  await db.table('sales').update('order-a', {
    checkoutFinancialIntentId: 'cloud-intent-pending', checkoutFinancialIdempotencyKey: 'cloud-original'
  });
  expect(await run(execute)).toMatchObject({ success: false, code: 'CHECKOUT_FINANCIAL_PENDING' });
  expect((await db.table('sales').get('order-a')).checkoutFinancialIntentId).toBe('cloud-intent-pending');
  expect(await db.table('transaction_log').count()).toBe(0);
  expect((await db.table('menu').get('p')).stock).toBe(10);
});

it('requires an explicit Local authority and ignores the legacy Cloud flow boolean at the real split transaction', async () => {
  const parent = buildSplitParent();
  await db.table('menu').put({ ...product, trackStock: false });
  await db.table('sales').put(parent);

  const result = await splitOpenTableOrderCore(splitParams(parent, { cloudSpecialFlows: true }), splitDeps());

  expect(result.success, result.message).toBe(true);
  expect(result).toMatchObject({ parentOrderId: parent.id });
  expect((await db.table('sales').get(parent.id)).status).toBe('cancelled');
  expect((await db.table('sales').toArray()).filter(sale => sale.splitParentId === parent.id)).toHaveLength(2);
  expect(await db.table('transaction_log').count()).toBeGreaterThan(0);
});

it.each([
  ['unavailable authority', 'unavailable', { allowed: false, route: 'unavailable', reason: 'authority_unavailable' }],
  ['Cloud required but disabled', 'cloud', { allowed: false, route: 'cloud', authority: 'cloud', reason: 'cloud_split_offline' }]
])('does not fall back to a local split for %s', async (_label, dataAuthority, routeDecision) => {
  const parent = buildSplitParent();
  await db.table('sales').put(parent);
  splitAuthorityRuntime.dataAuthority = dataAuthority;
  splitAuthorityRuntime.routeDecision = routeDecision;
  const transaction = vi.fn(executeSplitOpenTableOrderTransactionSafe);

  const result = await splitOpenTableOrderCore(splitParams(parent, { cloudSpecialFlows: false }), splitDeps(transaction));

  expect(result.success).toBe(false);
  expect(transaction).not.toHaveBeenCalled();
  expect((await db.table('sales').get(parent.id)).status).toBe('open');
  expect((await db.table('sales').toArray()).filter(sale => sale.splitParentId === parent.id)).toHaveLength(0);
  expect(await db.table('transaction_log').count()).toBe(0);
});

it('rolls back split child and parent writes when financial authority changes inside the real transaction', async () => {
  const parent = buildSplitParent();
  await db.table('menu').put({ ...product, trackStock: false });
  await db.table('sales').put(parent);
  const hook = () => { splitAuthorityRuntime.dataAuthority = 'cloud'; };
  db.table('sales').hook('updating', hook);
  try {
    const result = await splitOpenTableOrderCore(splitParams(parent), splitDeps());
    expect(result.success).toBe(false);
    expect((await db.table('sales').get(parent.id)).status).toBe('open');
    expect((await db.table('sales').toArray()).filter(sale => sale.splitParentId === parent.id)).toHaveLength(0);
    expect(await db.table('transaction_log').count()).toBe(0);
  } finally {
    db.table('sales').hook('updating').unsubscribe(hook);
  }
});
