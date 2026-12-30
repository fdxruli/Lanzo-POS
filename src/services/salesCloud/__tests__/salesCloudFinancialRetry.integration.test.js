import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  database: null,
  recoveryScenario: null,
  failNextExecute: false,
  executeCalls: 0,
  receiptCalls: 0,
  snapshotCalls: 0,
  payloadCalls: 0,
  receiptResult: { status: 'NOT_FOUND' },
  projectionFailure: false,
  projectActual: false,
  actorListeners: new Set(),
  partialContractEnabled: false,
  layawayPayments: [],
  loseLayawayResponse: false,
  cashOpen: true,
  actorHandle: {
    actorKey: 'admin:actor-a',
    actorType: 'admin',
    actorId: 'actor-a',
    sessionId: 'session-a',
    generation: 1,
    deviceRef: 'device-a',
    tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
    assertCurrent: vi.fn()
  }
}));

vi.mock('../../db/dexie', () => ({
  STORES: {
    SALES: 'sales',
    MENU: 'menu',
    PRODUCT_BATCHES: 'product_batches',
    TRANSACTION_LOG: 'transaction_log',
    SYNC_CACHE: 'sync_cache',
    FINANCIAL_INTENTS: 'financial_intents',
    LAYAWAYS: 'layaways'
  },
  db: {
    table: (name) => runtime.database.table(name),
    transaction: (...args) => runtime.database.transaction(...args),
    isOpen: () => runtime.database.isOpen(),
    open: () => runtime.database.open()
  }
}));

vi.mock('../../supabase', () => ({
  getStableDeviceId: vi.fn(async () => 'device-a'),
  supabaseClient: {
    rpc: vi.fn(async (name, args) => {
      const envelope = payload => ({
        contract_version: 2, tenant_id: 'tenant-a', endpoint: name,
        family: 'financial_operations', customer_projection_scope: 'OPERATION_RESULT',
        payload, customer_projections: [],
        operation: {
          idempotency_key: args.p_idempotency_key, request_hash: args.p_request_hash,
          operation_type: args.p_operation_type || payload.operation_type
        }
      });
      if (runtime.recoveryScenario) {
        const scenario = runtime.recoveryScenario;
        if (name === 'pos_fin01_sync_contract_v1') return { data: { contract_version: 2, tenant_id: 'tenant-a', server_status: 'UPDATE_REQUIRED', active_protocol: 1, reason: 'QA_PILOT_NOT_ENABLED' }, error: null };
        if (name === 'pos_execute_financial_operation_v1') {
          const sale = args.p_request.sale;
          const id = sale.local_sale_id || sale.id;
          const result = { success: true, sale: {
            ...sale, id: 'remote-' + id, local_sale_id: id, status: 'closed', source_mode: 'cloud_committed',
            pos_folio: 'folio-' + id, effects_status: 'payment_recorded'
          }, items: [], payments: [] };
          scenario.dispatches.push({ id, key: args.p_idempotency_key, hash: args.p_request_hash, result });
          if (id === orderId) return { data: null, error: new TypeError('Failed to fetch') };
          return { data: result, error: null };
        }
        if (name === 'pos_get_financial_operation_receipt') {
          scenario.receipts.push(args.p_idempotency_key);
          const commit = scenario.receiptAvailable && scenario.dispatches.find(row => row.key === args.p_idempotency_key);
          return { data: commit && commit.hash === args.p_request_hash
            ? { status: 'COMPLETED', result: commit.result } : { status: 'NOT_FOUND' }, error: null };
        }
      }
      if (name === 'pos_fin01_sync_contract_v1') return { data: {
        contract_version: 2, tenant_id: 'tenant-a', server_status: 'SUPPORTED',
        endpoint_families: ['financial_operations'],
        endpoints: ['pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2'],
        capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'financial_operation_result_v1']
      }, error: null };
      if (name === 'pos_direct_partial_inventory_contract_v1') {
        return runtime.partialContractEnabled
          ? { data: { version: 'direct_recipe_v1', enabled: true }, error: null }
          : { data: null, error: { code: 'PGRST202', message: 'Function missing' } };
      }
      if (name === 'pos_get_cash_station_state') {
        return {
          data: {
            cash_station: { id: 'station-a' },
            station_open_cash_session: runtime.cashOpen ? { id: 'session-a' } : null
          },
          error: null
        };
      }
      if (name === 'pos_get_financial_operation_receipt_v2') {
        runtime.receiptCalls += 1;
        return { data: envelope(runtime.receiptResult), error: null };
      }
      if (name === 'pos_execute_financial_operation_v2') {
        runtime.executeCalls += 1;
        if (runtime.failNextExecute) {
          runtime.failNextExecute = false;
          return {
            data: null,
            error: Object.assign(new Error('BATCH_ALLOCATION_INVALID'), {
              code: 'BATCH_ALLOCATION_INVALID',
              isDeterministicServerResponse: true
            })
          };
        }
        if (args.p_operation_type === 'layaway.payment') {
          const { layaway_id: layawayId, payment } = args.p_request;
          const movement = {
            id: `movement-${payment.id}`, amount: payment.amount, type: 'ingreso',
            reference_type: 'layaway', reference_id: layawayId, created_at: stableCreatedAt
          };
          const paid = { id: payment.id, amount: payment.amount, cash_movement_id: movement.id };
          runtime.layawayPayments.push({ paid, movement, args });
          const total = runtime.layawayPayments.reduce((sum, entry) => sum + entry.paid.amount, 0);
          const result = {
            success: true,
            layaway: { id: layawayId, total_amount: 100, paid_amount: total, balance_due: 100 - total,
              customer_id: payment.customerId, server_version: runtime.layawayPayments.length },
            payment: paid,
            payments: runtime.layawayPayments.map((entry) => entry.paid),
            cash_movement: movement,
            cash_movements: runtime.layawayPayments.map((entry) => entry.movement)
          };
          if (runtime.loseLayawayResponse) return { data: null, error: new Error('Failed to fetch') };
          return { data: envelope(result), error: null };
        }
        if (args.p_operation_type === 'sale.split') {
          return { data: envelope({ success: true, children: args.p_request.children.map((child, index) => ({
            sale: { ...child.sale, id: `cloud-split-${index}`, status: 'closed', effects_status: 'payment_recorded' },
            items: [], payments: child.payments
          })) }), error: null };
        }
        return {
          data: envelope({
            success: true,
            sale: {
              id: 'cloud-sale-1',
              local_sale_id: 'order-X',
              effects_status: 'payment_recorded',
              inventory_effect_status: 'not_applied'
            },
            items: [],
            payments: []
          }),
          error: null
        };
      }
      throw new Error(`Unexpected RPC ${name}`);
    })
  }
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: vi.fn(async () => ({
    licenseKey: 'fixture-license',
    deviceFingerprint: 'device-a',
    securityToken: 'fixture-security-token',
    staffSessionToken: 'fixture-staff-session'
  }))
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({
    licenseDetails: {
      license_key: 'fixture-license',
      valid: true,
      plan_code: 'pro_monthly',
      features: {
        cloud_pos_sync: true,
        cloud_sales_sync_base: true,
        cloud_cash_sync: true,
        cloud_sales_cashier: true,
        cloud_customer_credit_sync: true,
        cloud_sales_credit: true,
        cloud_products_sync: true,
        cloud_sales_inventory: true
      }
    },
    appStatus: 'ready',
    enableMultipleOrders: !runtime.recoveryScenario
  }) }
}));

vi.mock('../../sync/syncConstants', () => ({
  getLicenseKeyFromDetails: vi.fn((details) => details?.license_key || null),
  getPlanFeaturesFromLicenseDetails: vi.fn((details) => details?.features || {}),
  isCloudSalesCashierEnabled: vi.fn(() => true),
  isCloudSalesCreditEnabled: vi.fn(() => true),
  isCloudSalesInventoryEnabled: vi.fn(() => false),
  isCloudSalesCancellationEnabled: () => false,
  ENABLE_CLOUD_SALE_CANCELLATIONS: false,
  isCloudLayawaysEnabled: vi.fn(() => false),
  SYNC_ENTITY_TYPES: {
    CUSTOMER: 'customer',
    CUSTOMER_LEDGER: 'customer_ledger',
    CUSTOMER_CREDIT: 'customer_credit',
    CUSTOMER_PAYMENT: 'customer_payment',
    CATEGORY: 'category',
    PRODUCT: 'product',
    PRODUCT_BATCH: 'product_batch',
    INVENTORY_ENTRY: 'inventory_entry',
    PREPARATION_STATION: 'preparation_station',
    RESTAURANT_ORDER: 'restaurant_order',
    RESTAURANT_ORDER_ITEM: 'restaurant_order_item',
    INVENTORY_MOVEMENT: 'inventory_movement',
    CASH: 'cash',
    CASH_SESSION: 'cash_session',
    CASH_MOVEMENT: 'cash_movement',
    SALE: 'sale',
    SALE_ITEM: 'sale_item',
    SALE_PAYMENT: 'sale_payment',
    SALE_CANCELLATION: 'sale_cancellation',
    REPORT: 'report',
    GENERIC: 'generic'
  },
  SYNC_OPERATIONS: {
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
    RESTORE: 'restore',
    UPSERT: 'upsert',
    UPSERT_SHADOW: 'upsert_shadow',
    CLOUD_COMMIT: 'cloud_commit',
    CANCEL: 'cancel',
    PULL_SNAPSHOT: 'pull_snapshot',
    PULL_CHANGES: 'pull_changes',
    TOGGLE_STATUS: 'toggle_status',
    STATUS_UPDATE: 'status_update',
    OPEN: 'open',
    CLOSE: 'close',
    MOVEMENT: 'movement',
    ADJUST: 'adjust',
    INVENTORY_ENTRY: 'inventory_entry',
    UNKNOWN: 'unknown'
  },
  SYNC_STATUS: {
    DISABLED: 'disabled',
    ONLINE: 'online',
    OFFLINE: 'offline',
    DEGRADED: 'degraded',
    ERROR: 'error'
  },
  SYNC_LIMITS: {
    DEFAULT_PULL_LIMIT: 500,
    MAX_PULL_LIMIT: 500,
    DEFAULT_OUTBOX_LIMIT: 50,
    STUCK_PROCESSING_MS: 120000
  },
  POS_SYNC_FOCUS_PULL_COOLDOWN_MS: 60000,
  POS_SYNC_REALTIME_PULL_DEBOUNCE_MS: 1000,
  shouldDeferPosBootstrapStartHook: vi.fn(() => false),
  isCloudPosSyncEnabled: vi.fn(() => true)
}));

vi.mock('../../products/productSyncHandler', () => ({ getCatalogPullSequence: () => 0, pullCatalogChanges: vi.fn() }));
vi.mock('../../cash/cashRepository', () => ({
  cashRepository: { getCurrentCashSession: async () => ({
    success: true,
    cashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
    cashSession: {
      id: 'session-a',
      estado: 'abierta',
      actor_key: 'admin:actor-a',
      cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000'
    }
  }) }
}));
vi.mock('../../ecommerce/ecommerceOrderService', () => ({ releaseEcommerceOrderPosDraft: vi.fn() }));
vi.mock('../../auth/actorRuntimeController', async importOriginal => ({
  ...await importOriginal(),
  actorRuntimeController: {
    capture: () => runtime.actorHandle,
    getState: () => ({ ...runtime.actorHandle, status: 'granted' }),
    subscribe: listener => {
      runtime.actorListeners.add(listener);
      return () => runtime.actorListeners.delete(listener);
    }
  }
}));
vi.mock('../salesCloudLocalRepository', async (importOriginal) => {
  const actual = (await importOriginal()).salesCloudLocalRepository;
  return {
    salesCloudLocalRepository: {
      ...actual,
      saveCloudCommittedSaleSnapshot: vi.fn(async ({ localSale, response, actorHandle }) => {
        runtime.snapshotCalls += 1;
        if (runtime.projectionFailure) throw Object.assign(new Error('LOCAL_PROJECTION_FAILED'), { code: 'LOCAL_PROJECTION_FAILED' });
        if (runtime.projectActual) return actual.saveCloudCommittedSaleSnapshot({ localSale, response, actorHandle });
        if (runtime.recoveryScenario || localSale.splitGroupId) return actual.saveCloudCommittedSaleSnapshot({ localSale, response });
        return { ...localSale, status: 'closed' };
      }),
      applyCloudSalesPayload: vi.fn(async (response) => {
        runtime.payloadCalls += 1;
        if (runtime.projectionFailure) throw Object.assign(new Error('LOCAL_PROJECTION_FAILED'), { code: 'LOCAL_PROJECTION_FAILED' });
        if (runtime.recoveryScenario || response.children) return actual.applyCloudSalesPayload(response);
        return { success: true };
      })
    }
  };
});

import { useActiveOrders } from '../../../hooks/pos/useActiveOrders';
import { acknowledgeLayawayPayment, getFinancialIntent, listLayawayPaymentIntents } from '../../financial/financialIntentLedger';
import { salesCloudCashierService } from '../salesCloudCashierService';
import { isCloudLayawaysEnabled, isCloudSalesInventoryEnabled } from '../../sync/syncConstants';

const orderId = 'order-X';
const stableCreatedAt = '2026-08-30T10:00:00.000Z';

const makeActiveOrder = (changes = {}) => ({
  id: orderId,
  items: [{ id: 'product-1', name: 'Producto', price: 10, cost: 4, quantity: 1, trackStock: false }],
  customer: null,
  tableData: null,
  createdAt: stableCreatedAt,
  updatedAt: stableCreatedAt,
  revision: 0,
  total: 10,
  isSaved: false,
  ...changes
});

const checkoutTransport = () => {
  const activeOrderId = useActiveOrders.getState().currentOrderId;
  const stableSaleTimestamp = useActiveOrders.getState().ensureOrderCreationTimestamp(activeOrderId);
  const activeOrder = useActiveOrders.getState().activeOrders.get(activeOrderId);
  return {
    sale: { ...activeOrder, timestamp: stableSaleTimestamp, status: 'closed' },
    processedItems: activeOrder.items,
    paymentData: { paymentMethod: 'cash', amountPaid: 10, cashSessionId: 'session-a' },
    total: '10.00',
    stableSaleTimestamp
  };
};

beforeEach(async () => {
  const name = `lanzo-sales-retry-${crypto.randomUUID()}`;
  const database = new Dexie(name);
  database.version(1).stores({
    sales: 'id, timestamp, status, cloudSaleId',
    menu: 'id',
    product_batches: 'id,productId',
    transaction_log: 'id',
    sync_cache: 'key',
    financial_intents: 'id, &idempotencyKey, operationType, originActorKey',
    layaways: 'id'
  });
  await database.open();
  runtime.database = database;
  runtime.failNextExecute = true;
  runtime.executeCalls = 0;
  runtime.receiptCalls = 0;
  runtime.snapshotCalls = 0;
  runtime.payloadCalls = 0;
  runtime.receiptResult = { status: 'NOT_FOUND' };
  runtime.projectionFailure = false;
  runtime.projectActual = false;
  runtime.partialContractEnabled = false;
  runtime.layawayPayments = [];
  runtime.loseLayawayResponse = false;
  runtime.cashOpen = true;
  vi.mocked(isCloudSalesInventoryEnabled).mockReturnValue(false);
  runtime.actorHandle.assertCurrent.mockClear();
  useActiveOrders.setState({
    activeOrders: new Map([[orderId, makeActiveOrder()]]),
    currentOrderId: orderId,
    isCurrentOrderLocked: false,
    isLoading: false
  });
  vi.stubEnv('VITE_ENABLE_CLOUD_CASHIER_SALES', 'true');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true }
  });
});

describe('Cloud layaway payment recovery', () => {
  const list = (actorHandle = runtime.actorHandle) => listLayawayPaymentIntents({
    actorHandle, customerId: 'customer-a', layawayIds: ['layaway-a']
  });
  const submit = (id) => salesCloudCashierService.processCloudLayawayPayment({
    layawayId: 'layaway-a', cashSessionId: 'session-a',
    payment: { id, customerId: 'customer-a', amount: 30, type: 'installment', date: stableCreatedAt }
  });
  const verify = (intent, actorHandle = runtime.actorHandle) =>
    salesCloudCashierService.verifyCloudLayawayPayment({ intent, actorHandle, licenseKey: 'fixture-license' });
  const acknowledge = (intentId) => acknowledgeLayawayPayment({ intentId, actorHandle: runtime.actorHandle });

  beforeEach(() => {
    runtime.failNextExecute = false;
    vi.stubEnv('VITE_ENABLE_CLOUD_LAYAWAYS', 'true');
    vi.mocked(isCloudLayawaysEnabled).mockReturnValue(true);
  });

  it('recovers a committed payment after reopening Dexie and closing Caja, then allows a second $30 payment', async () => {
    runtime.loseLayawayResponse = true;
    await expect(submit('original')).rejects.toThrow();
    const [first] = await list();
    expect(first).toMatchObject({ status: 'PENDING_RECEIPT', idempotencyKey: 'layaway.payment:layaway-a:original',
      cashSessionId: 'session-a', requestPayload: { payment: { id: 'original', date: stableCreatedAt } } });
    await expect(verify(first)).resolves.toEqual({ status: 'pending' });
    runtime.receiptResult = { status: 'PROCESSING' };
    await expect(verify(first)).resolves.toEqual({ status: 'pending' });
    await expect(submit('accidental-duplicate')).rejects.toThrow();
    expect(runtime.executeCalls).toBe(1);
    runtime.database.close();
    await runtime.database.open();
    runtime.cashOpen = false;
    const { paid, movement, args } = runtime.layawayPayments[0];
    expect(first.requestHash).toBe(args.p_request_hash);
    runtime.receiptResult = { status: 'COMPLETED', operation_type: 'layaway.payment', result: {
      success: true, layaway: { id: 'layaway-a', total_amount: 100, paid_amount: 30, balance_due: 70, server_version: 1 },
      payment: paid, payments: [paid], cash_movement: movement, cash_movements: [movement]
    } };
    const [reloaded] = await list();
    expect(reloaded.id).toBe(first.id);
    const otherActor = { ...runtime.actorHandle, actorKey: 'staff:b', actorId: 'b', actorType: 'staff' };
    const otherTenant = { ...runtime.actorHandle, tenant: { opaqueId: 'tenant-b', databaseName: 'LanzoDB_t_tenant-b' } };
    expect(await list(otherActor)).toEqual([{ requestPayload: { layaway_id: 'layaway-a' } }]);
    expect(await list(otherTenant)).toEqual([]);
    await expect(verify(reloaded, otherActor)).rejects.toThrow('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
    await expect(verify(reloaded)).resolves.toEqual({ status: 'confirmed' });
    await expect(runtime.database.table('layaways').get('layaway-a')).resolves.toMatchObject({
      paidAmount: 30, balanceDue: 70, payments: [{ id: 'original', cashMovementId: movement.id }],
      cloudCashMovements: [movement]
    });
    expect(runtime.executeCalls).toBe(1);
    await acknowledge(reloaded.id);
    expect(await list()).toEqual([]);
    runtime.cashOpen = true;
    runtime.loseLayawayResponse = false;
    await expect(submit('legitimate-second')).resolves.toMatchObject({
      layaway: { balanceDue: 40, payments: [{ id: 'original' }, { id: 'legitimate-second' }] }
    });
    expect(runtime.layawayPayments.map((entry) => entry.movement.id)).toEqual(['movement-original', 'movement-legitimate-second']);
  });

  it('allocates one durable intent for two concurrent confirmations', async () => {
    const results = await Promise.allSettled([submit('one'), submit('two')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(runtime.layawayPayments).toHaveLength(1);
    expect(await list()).toHaveLength(1);
  });

  it('keeps a confirmed payment recoverable when only the local projection fails', async () => {
    const { layawayRepository } = await import('../../db/layaways');
    const projection = vi.spyOn(layawayRepository, 'upsertCloudSnapshot').mockRejectedValueOnce(new Error('IndexedDB write failed'));
    try {
      const result = await submit('projection-failure');
      expect(result.projection.outcome).toBe('projection_failed');
      const [intent] = await list();
      expect(intent.status).toBe('COMPLETED');
      await acknowledge(intent.id);
      expect(await list()).toHaveLength(1);
      await expect(verify(intent)).resolves.toEqual({ status: 'confirmed' });
      await expect(runtime.database.table('layaways').get('layaway-a')).resolves.toMatchObject({ balanceDue: 70 });
      expect(runtime.executeCalls).toBe(1);
      expect(runtime.receiptCalls).toBe(0);
    } finally {
      projection.mockRestore();
    }
  });

  it('allows a corrected attempt after an explicit rejection and does not send offline', async () => {
    navigator.onLine = false;
    await expect(submit('offline')).rejects.toThrow();
    expect(runtime.executeCalls).toBe(0);
    expect(await list()).toEqual([]);
    navigator.onLine = true;
    runtime.failNextExecute = true;
    await expect(submit('rejected')).rejects.toThrow();
    expect(runtime.layawayPayments).toHaveLength(0);
    expect(await list()).toEqual([]);
    await expect(submit('corrected')).resolves.toMatchObject({ layaway: { balanceDue: 70 } });
    expect(runtime.layawayPayments).toHaveLength(1);
  });
});

afterEach(async () => {
  runtime.recoveryScenario = null;
  const database = runtime.database;
  runtime.database = null;
  if (database?.isOpen()) database.close();
  if (database) await Dexie.delete(database.name);
  vi.unstubAllEnvs();
});

describe('active-order cloud retry transport', () => {
  it('rejects authorized partial checkout before dispatch if server contract is absent', async () => {
    vi.mocked(isCloudSalesInventoryEnabled).mockReturnValue(true);
    const request = checkoutTransport();
    request.sale.metadata = { directPartialInventoryAuthorization: {
      version: 1, mode: 'direct_recipe_v1', saleId: request.sale.id,
      actorKey: runtime.actorHandle.actorKey, attemptId: 'attempt-1', maxMissing: { flour: 2 }
    } };
    await expect(salesCloudCashierService.processCloudCashierSale(request))
      .rejects.toMatchObject({ code: 'DIRECT_PARTIAL_CLOUD_CONTRACT_UNAVAILABLE' });
    expect(runtime.executeCalls).toBe(0);
    expect(await runtime.database.table('financial_intents').count()).toBe(0);
  });

  it('dispatches authorized partial checkout once through the normal financial ledger when server contract is present', async () => {
    vi.mocked(isCloudSalesInventoryEnabled).mockReturnValue(true);
    runtime.partialContractEnabled = true;
    runtime.failNextExecute = false;
    const request = checkoutTransport();
    request.sale.metadata = { directPartialInventoryAuthorization: {
      version: 1, mode: 'direct_recipe_v1', saleId: request.sale.id,
      actorKey: runtime.actorHandle.actorKey, attemptId: 'attempt-1', maxMissing: { flour: 2 }
    } };
    await expect(salesCloudCashierService.processCloudCashierSale(request))
      .resolves.toMatchObject({ success: true });
    expect(runtime.executeCalls).toBe(1);
    expect(await runtime.database.table('financial_intents').count()).toBe(1);
  });

  it('repairs a committed split projection from durable evidence without charging again or releasing another table', async () => {
    runtime.failNextExecute = false;
    runtime.projectionFailure = true;
    const items = [{ id: 'burger', name: 'Hamburguesa QA', quantity: 1, price: 300,
      inventoryReservation: { source: 'table', committedQuantity: 1, committedBatches: [] } }];
    await runtime.database.table('menu').put({ id: 'burger', stock: 10, committedStock: 2 });
    await runtime.database.table('sales').put({ id: 'parent-A', status: 'open', items });
    await runtime.database.table('sales').put({ id: 'parent-B', status: 'open', items });
    const request = {
      parentOrderId: 'parent-A', parentExpectedVersion: '2026-09-29T10:00:00.000Z',
      splitGroupId: 'split-projection-repair', splitIntent: 'equal_payment', total: '300',
      cashSessionId: 'session-a',
      cashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      childDefinitions: [{ label: 'Cuenta', sale: { id: 'child-A', status: 'closed', total: '300' },
        processedItems: items, paymentData: { paymentMethod: 'mixed', amountPaid: '300',
          payments: [{ method: 'cash', amount: '150' }, { method: 'card', amount: '150' }],
          payers: [{ label: 'T1', amount: '150', method: 'cash' }, { label: 'T2', amount: '150', method: 'card' }] } }]
    };
    await expect(salesCloudCashierService.processCloudSplitTableSale(request))
      .rejects.toMatchObject({ code: 'LOCAL_PROJECTION_FAILED' });
    const intent = (await runtime.database.table('financial_intents').toArray())[0];
    expect(intent).toMatchObject({ status: 'COMPLETED', projectionStatus: 'FAILED', operationType: 'sale.split' });
    expect(intent.responsePayload.children).toHaveLength(1);
    expect(intent.requestPayload.parent_order_id).toBe('parent-A');
    expect(runtime.executeCalls).toBe(1);
    expect(await runtime.database.table('menu').get('burger')).toMatchObject({ stock: 10, committedStock: 2 });
    expect(await runtime.database.table('sales').get('parent-A')).toMatchObject({ status: 'open' });

    runtime.projectionFailure = false;
    const { recoverFinancialIntent } = await import('../../financial/financialIntentRecovery');
    await expect(recoverFinancialIntent({ intentId: intent.id, actorHandle: runtime.actorHandle }))
      .resolves.toMatchObject({ outcome: 'projection_applied' });
    expect(runtime.executeCalls).toBe(1);
    expect(await runtime.database.table('menu').get('burger')).toMatchObject({ stock: 10, committedStock: 1 });
    expect(await runtime.database.table('sales').get('parent-A')).toMatchObject({
      fulfillmentStatus: 'completed', splitSettlementSource: 'cloud_committed'
    });
    expect(await runtime.database.table('sales').get('parent-B')).toMatchObject({ status: 'open', items });
    expect(await getFinancialIntent(intent.id)).toMatchObject({ status: 'COMPLETED', projectionStatus: 'APPLIED' });
    const sale = await runtime.database.table('sales').get('child-A');
    expect(sale.payments).toMatchObject([{ method: 'cash', amount: '150' }, { method: 'card', amount: '150' }]);
    const { calculateSessionTotals, normalizeSaleMovements } = await import('../../cajaProjection');
    expect(calculateSessionTotals([sale])).toEqual({ ventasContado: '150', abonosFiado: '0' });
    expect(normalizeSaleMovements([sale]).map((movement) => movement.monto)).toEqual(['150', '150']);
    await recoverFinancialIntent({ intentId: intent.id, actorHandle: runtime.actorHandle });
    expect(runtime.executeCalls).toBe(1);
    expect(await runtime.database.table('menu').get('burger')).toMatchObject({ committedStock: 1 });
    expect((await runtime.database.table('sales').get('child-A')).payments).toEqual(sale.payments);
    expect(await runtime.database.table('transaction_log').count()).toBe(1);
  });
  it('projects a normal first financial success once under its execution lease', async () => {
    runtime.failNextExecute = false;
    await useActiveOrders.getState().loadOrdersFromDB();

    await expect(salesCloudCashierService.processCloudCashierSale(checkoutTransport()))
      .resolves.toMatchObject({ success: true });

    const intent = (await runtime.database.table('financial_intents').toArray())[0];
    expect(runtime.executeCalls).toBe(1);
    expect(runtime.receiptCalls).toBe(0);
    expect(runtime.snapshotCalls).toBe(1);
    expect(runtime.payloadCalls).toBe(1);
    expect(intent).toMatchObject({
      status: 'COMPLETED',
      projectionStatus: 'APPLIED',
      recoveryLeaseId: null
    });
  });

  it('keeps SALE_ID, timestamp, K and H stable across a blocked retry after clock advance', async () => {
    await useActiveOrders.getState().loadOrdersFromDB();
    const firstCheckout = checkoutTransport();
    expect(firstCheckout.stableSaleTimestamp).toBe(stableCreatedAt);

    await expect(salesCloudCashierService.processCloudCashierSale(firstCheckout))
      .rejects.toMatchObject({ code: 'BATCH_ALLOCATION_INVALID' });
    expect(runtime.executeCalls).toBe(1);
    expect(runtime.snapshotCalls).toBe(0);
    expect(runtime.payloadCalls).toBe(0);

    const firstIntent = (await runtime.database.table('financial_intents').toArray())[0];
    expect(firstIntent).toMatchObject({
      idempotencyKey: expect.any(String),
      requestPayload: { sale: { id: orderId, timestamp: stableCreatedAt } },
      status: 'BLOCKED'
    });

    const firstSaleId = firstIntent.requestPayload.sale.id;
    const firstTimestamp = firstIntent.requestPayload.sale.timestamp;
    const firstK = firstIntent.idempotencyKey;
    const firstH = firstIntent.requestHash;

    const laterOrder = {
      ...useActiveOrders.getState().activeOrders.get(orderId),
      updatedAt: '2026-08-30T10:10:00.000Z',
      revision: 1
    };
    useActiveOrders.setState({ activeOrders: new Map([[orderId, laterOrder]]) });
    await useActiveOrders.getState().loadOrdersFromDB();
    const secondCheckout = checkoutTransport();

    expect(secondCheckout.stableSaleTimestamp).toBe(stableCreatedAt);
    await expect(salesCloudCashierService.processCloudCashierSale(secondCheckout))
      .resolves.toMatchObject({ success: true });

    const secondIntent = await getFinancialIntent(firstIntent.id);
    expect(secondIntent).toMatchObject({
      id: firstIntent.id,
      idempotencyKey: firstK,
      requestHash: firstH,
      status: 'COMPLETED',
      projectionStatus: 'APPLIED',
      requestPayload: { sale: { id: firstSaleId, timestamp: firstTimestamp } }
    });
    expect(secondIntent.idempotencyKey).toBe(firstK);
    expect(secondIntent.requestHash).toBe(firstH);
    expect(secondIntent.requestPayload.sale.id).toBe(firstSaleId);
    expect(secondIntent.requestPayload.sale.timestamp).toBe(firstTimestamp);
    expect(runtime.executeCalls).toBe(2);
    expect(runtime.receiptCalls).toBe(1);
    expect(runtime.snapshotCalls).toBe(1);
    expect(runtime.payloadCalls).toBe(1);
  });

  it('maps a changed payment retry to a safe message without executing again', async () => {
    await useActiveOrders.getState().loadOrdersFromDB();
    const firstCheckout = checkoutTransport();

    await expect(salesCloudCashierService.processCloudCashierSale(firstCheckout))
      .rejects.toMatchObject({ code: 'BATCH_ALLOCATION_INVALID' });

    const changedCheckout = {
      ...firstCheckout,
      paymentData: {
        ...firstCheckout.paymentData,
        receivedAmount: 20,
        changeAmount: 10
      }
    };

    await expect(salesCloudCashierService.processCloudCashierSale(changedCheckout))
      .rejects.toMatchObject({
        code: 'FINANCIAL_REQUEST_HASH_INVALID',
        message: 'El intento anterior de esta venta tiene datos financieros distintos. No se repitió para evitar un cobro duplicado; verifica el estado antes de iniciar un cobro nuevo.'
      });

    expect(runtime.executeCalls).toBe(1);
    expect(runtime.receiptCalls).toBe(0);
  });

  it('projects a BLOCKED intent from a COMPLETED receipt without redispatch', async () => {
    await useActiveOrders.getState().loadOrdersFromDB();
    const checkout = checkoutTransport();
    await expect(salesCloudCashierService.processCloudCashierSale(checkout))
      .rejects.toMatchObject({ code: 'BATCH_ALLOCATION_INVALID' });

    const blockedIntent = (await runtime.database.table('financial_intents').toArray())[0];
    const completedResponse = {
      success: true,
      sale: {
        id: 'cloud-sale-receipt',
        local_sale_id: orderId,
        effects_status: 'payment_recorded',
        inventory_effect_status: 'not_applied'
      },
      items: [],
      payments: []
    };
    await runtime.database.table('financial_intents').update(blockedIntent.id, {
      status: 'BLOCKED',
      dispatchAttemptCount: 1,
      projectionStatus: 'PENDING',
      responsePayload: null
    });
    runtime.receiptResult = { status: 'COMPLETED', result: completedResponse };
    runtime.executeCalls = 0;
    runtime.receiptCalls = 0;
    runtime.snapshotCalls = 0;
    runtime.payloadCalls = 0;

    await expect(salesCloudCashierService.processCloudCashierSale(checkoutTransport()))
      .resolves.toMatchObject({ success: true });

    expect(runtime.executeCalls).toBe(0);
    expect(runtime.receiptCalls).toBe(1);
    expect(runtime.snapshotCalls).toBe(1);
    expect(runtime.payloadCalls).toBe(1);
    expect(await getFinancialIntent(blockedIntent.id)).toMatchObject({
      status: 'COMPLETED',
      projectionStatus: 'APPLIED',
      recoveryLeaseId: null
    });
  });

  it.each(['actor', 'tenant'])('retains the confirmed receipt across a %s handoff during the actual projection', async handoff => {
    const { retryFinancialIntentProjection } = await import('../../financial/financialProjectionRepair');
    runtime.failNextExecute = false;
    runtime.projectActual = true;
    const original = runtime.database;
    const origin = runtime.actorHandle;
    const replacement = handoff === 'tenant' ? new Dexie(`lanzo-handoff-${crypto.randomUUID()}`) : original;
    if (replacement !== original) {
      replacement.version(1).stores({ sales: 'id', financial_intents: 'id', transaction_log: 'id' });
      await replacement.open();
      await replacement.table('sales').put({ id: 'replacement-sentinel' });
    }
    let acting = origin;
    origin.assertCurrent.mockImplementation(() => {
      if (acting !== origin) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    });
    const other = {
      ...origin, actorKey: 'admin:actor-b', actorId: 'actor-b', generation: 2,
      tenant: handoff === 'tenant' ? { opaqueId: 'tenant-b', databaseName: replacement.name, generation: 2 } : origin.tenant,
      assertCurrent() {}
    };
    const switchContext = () => {
      acting = other;
      runtime.database = replacement;
      for (const listener of runtime.actorListeners) listener({ ...acting, status: 'granted' });
    };
    const table = original.table('sales');
    table.hook('creating').subscribe(switchContext);
    table.hook('updating').subscribe(switchContext);
    try {
      const transport = checkoutTransport();
      await salesCloudCashierService.processCloudCashierSale(transport).catch(() => null);
      expect(acting).toBe(other);
      const [intent] = await original.table('financial_intents').toArray();
      expect(intent).toMatchObject({
        status: 'COMPLETED', requestPayload: { sale: { id: orderId } },
        responsePayload: { success: true, sale: { id: 'cloud-sale-1' } }
      });
      expect(await original.table('transaction_log').count()).toBe(0);
      expect(await original.table('sales').where('cloudSaleId').equals('cloud-sale-1').count()).toBe(0);
      await expect(retryFinancialIntentProjection({ intentId: intent.id, actorHandle: other })).rejects.toThrow();
      if (replacement !== original) {
        expect(await replacement.table('sales').toArray()).toEqual([{ id: 'replacement-sentinel' }]);
        expect(await replacement.table('financial_intents').count()).toBe(0);
        expect(await replacement.table('transaction_log').count()).toBe(0);
      }
      table.hook('creating').unsubscribe(switchContext);
      table.hook('updating').unsubscribe(switchContext);
      runtime.database = original;
      acting = origin;
      vi.setSystemTime(new Date(Date.parse(intent.recoveryLeaseUntil) + 1));
      await expect(retryFinancialIntentProjection({ intentId: intent.id, actorHandle: origin }))
        .resolves.toMatchObject({ outcome: 'projection_applied' });
      expect(await original.table('transaction_log').count()).toBe(1);
      expect(await getFinancialIntent(intent.id)).toMatchObject({ projectionStatus: 'APPLIED' });
      expect(runtime.executeCalls).toBe(1);
    } finally {
      table.hook('creating').unsubscribe(switchContext);
      table.hook('updating').unsubscribe(switchContext);
      runtime.database = original;
      vi.useRealTimers();
      origin.assertCurrent.mockReset();
      if (replacement !== original) await replacement.delete();
    }
  });

  it('keeps financial completion when projection fails and lets background repair retry it', async () => {
    runtime.failNextExecute = false;
    runtime.projectionFailure = true;
    await useActiveOrders.getState().loadOrdersFromDB();

    const result = await salesCloudCashierService.processCloudCashierSale(checkoutTransport());

    const intent = (await runtime.database.table('financial_intents').toArray())[0];
    expect(result).toMatchObject({
      success: true,
      projectionDeferred: true,
      financialIntentId: intent.id,
      response: {
        success: true,
        sale: { id: 'cloud-sale-1', effects_status: 'payment_recorded' }
      }
    });
    expect(runtime.executeCalls).toBe(1);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: 'COMPLETED',
      projectionStatus: 'FAILED'
    });

    runtime.projectionFailure = false;
    runtime.snapshotCalls = 0;
    runtime.payloadCalls = 0;
    const { retryFinancialIntentProjection } = await import('../../financial/financialProjectionRepair');
    await expect(retryFinancialIntentProjection({ intentId: intent.id, actorHandle: runtime.actorHandle }))
      .resolves.toMatchObject({ outcome: 'projection_applied' });

    expect(runtime.executeCalls).toBe(1);
    expect(runtime.snapshotCalls).toBe(1);
    expect(runtime.payloadCalls).toBe(1);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: 'COMPLETED',
      projectionStatus: 'APPLIED'
    });
  });
});

it.each(['event', 'hydration'])('recovers a lost V1 Cloud response and finalizes the next cart (%s)', async recoveryPath => {
  const scenario = runtime.recoveryScenario = { dispatches: [], receipts: [] };
  const { recoverFinancialIntent } = await import('../../financial/financialIntentRecovery');
  const { countCommercialOrders } = await import('../../financial/checkoutAttemptRecovery');
  const state = () => useActiveOrders.getState();
  const attempt = 'attempt-lost-v1';
  await runtime.database.table('sales').put({
    ...makeActiveOrder(), status: 'open', checkoutDraft: true,
    isLockedForCheckout: true, checkoutRecoveryVersion: 1, checkoutAttemptId: attempt,
    checkoutActorKey: runtime.actorHandle.actorKey, checkoutDeviceRef: runtime.actorHandle.deviceRef,
    checkoutActorGeneration: runtime.actorHandle.generation,
    checkoutTenantOpaqueId: runtime.actorHandle.tenant.opaqueId,
    checkoutTenantDatabaseName: runtime.actorHandle.tenant.databaseName
  });
  await state().loadOrdersFromDB();
  const request = checkoutTransport();
  await expect(salesCloudCashierService.processCloudCashierSale({
    ...request, checkoutBinding: { orderId, attemptId: attempt }
  })).rejects.toMatchObject({ isFinancialOperationAmbiguous: true });

  const [intent] = await runtime.database.table('financial_intents').toArray();
  const protectedOrder = await runtime.database.table('sales').get(orderId);
  expect(protectedOrder).toMatchObject({
    checkoutAttemptId: attempt, checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey, isLockedForCheckout: true
  });

  // The hook normally persists this marker after validating the uncertain result.
  await runtime.database.table('sales').update(orderId, { checkoutParkedAttemptId: attempt });
  await state().loadOrdersFromDB();
  // Hydration opens a reusable empty cart beside the parked checkout. It does
  // not consume commercial capacity until it contains a saleable order.
  const orderB = state().currentOrderId;
  expect(state().activeOrders.get(orderId)?.checkoutParkedAttemptId).toBe(attempt);
  expect(orderB).toBeTruthy();
  expect(countCommercialOrders(state().activeOrders)).toBe(0);
  state().updateOrder(orderB, {
    items: request.processedItems, total: 10
  });
  expect(countCommercialOrders(state().activeOrders)).toBe(1);
  expect(state().createOrder()).toBeNull();
  const cartB = state().activeOrders.get(orderB);
  scenario.receiptAvailable = true;
  const recover = () => recoverFinancialIntent({
    intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.actorHandle
  });
  await expect(recover()).resolves.toMatchObject({ outcome: 'projection_applied' });
  const reconcile = () => state().reconcileParkedCloudCheckout({
    orderId, intentId: intent.id, actorHandle: runtime.actorHandle
  });
  expect(await state().reconcileParkedCloudCheckout({
    orderId, intentId: 'different-intent', actorHandle: runtime.actorHandle
  })).toBe(false);
  if (recoveryPath === 'event') {
    expect(await reconcile()).toBe(true);
    expect(state().activeOrders.get(orderB)).toBe(cartB);
  } else {
    await state().loadOrdersFromDB();
  }
  expect(state().currentOrderId).toBe(orderB);
  expect(state().activeOrders.get(orderB)).toMatchObject({ id: cartB.id, items: cartB.items, total: cartB.total });
  expect(state().activeOrders.has(orderId)).toBe(false);

  const completed = await salesCloudCashierService.processCloudCashierSale(checkoutTransport());
  expect(completed).toMatchObject({ success: true, projectionDeferred: false });
  await recover();
  expect(await reconcile()).toBe(false);
  expect(scenario.dispatches.map(row => row.id)).toEqual([orderId, orderB]);
  expect(scenario.receipts).toEqual([intent.idempotencyKey, intent.idempotencyKey]);
  const sales = await runtime.database.table('sales').toArray();
  expect(sales).toHaveLength(2);
  for (const id of [orderId, orderB]) {
    expect(sales.find(sale => sale.id === id)).toMatchObject({
      status: 'closed', cloudSaleId: 'remote-' + id, posFolio: 'folio-' + id
    });
  }
  expect(await runtime.database.table('transaction_log').count()).toBe(2);
});

it('recovers a dispatched cancellation from history without preview, redispatch or adopting another actor', async () => {
  const { salesCloudCancellationService } = await import('../salesCloudCancellationService');
  const { buildCancellationIdempotencyKey } = await import('../salesCloudCancellationMapper');
  const { createFinancialIntent } = await import('../../financial/financialIntentLedger');
  const { supabaseClient } = await import('../../supabase');
  const start = supabaseClient.rpc.mock.calls.length;
  const cloudSaleId = 'cloud-cancel-test';
  const sale = { id: 'local-cancel-test', cloudSaleId, sourceMode: 'cloud_committed', status: 'cancelled' };
  await runtime.database.table('sales').put({ ...sale, status: 'closed' });
  const key = buildCancellationIdempotencyKey({ saleId: cloudSaleId, deviceId: 'device-a' });
  const intent = await createFinancialIntent({
    operationType: 'sale.cancel', licenseKey: 'fixture-license', idempotencyKey: key,
    request: { sale_id: cloudSaleId, reason: 'Original' }, actorHandle: runtime.actorHandle
  });
  const dispatchedAt = '2026-12-01T00:00:00Z';
  await runtime.database.table('financial_intents').update(intent.id, {
    status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, firstDispatchAt: dispatchedAt, lastDispatchAt: dispatchedAt
  });
  runtime.database.close();
  await runtime.database.open();

  const other = { ...runtime.actorHandle, actorKey: 'admin:actor-b', actorId: 'actor-b', generation: 2 };
  await expect(salesCloudCancellationService.cancelCloudSale({ sale, reason: 'Otro', actorHandle: other }))
    .rejects.toMatchObject({ code: 'ALREADY_CANCELLED' });
  await expect(salesCloudCancellationService.cancelCloudSale({ sale, actorHandle: other, recoveryOnly: true }))
    .resolves.toMatchObject({ success: false, code: 'SALE_CANCEL_RECOVERY_NOT_FOUND' });
  runtime.receiptResult = { status: 'COMPLETED', operation_type: 'sale.cancel', result: {
    success: true, sale: { id: cloudSaleId, local_sale_id: sale.id, status: 'cancelled',
      source_mode: 'cloud_committed', server_version: 2, cancellation_id: 'cancel-original', cancel_reason: 'Original' }
  } };
  await expect(salesCloudCancellationService.cancelCloudSale({ sale, reason: 'Editado', actorHandle: runtime.actorHandle, recoveryOnly: true }))
    .resolves.toMatchObject({ success: true, recovery: { outcome: 'projection_applied' } });
  expect(await getFinancialIntent(intent.id)).toMatchObject({
    requestPayload: { sale_id: cloudSaleId, reason: 'Original' }, status: 'COMPLETED', projectionStatus: 'APPLIED'
  });
  expect(await runtime.database.table('sales').get(sale.id)).toMatchObject({
    status: 'cancelled', cancellationId: 'cancel-original', cancelReason: 'Original'
  });
  expect(await runtime.database.table('transaction_log').count()).toBe(1);
  expect(supabaseClient.rpc.mock.calls.slice(start).map(([name]) => name)).not.toContain('pos_preview_cloud_sale_cancellation');
  expect(runtime.executeCalls).toBe(0);
});

describe('R2 D02 direct successor allocation', () => {
  it.each(['valid', 'hash', 'canonical', 'key', 'actor', 'device', 'tenant', 'lease', 'dispatch', 'late'])('checks historical abort %s', async kind => {
    const { createFinancialIntent, releaseUnsentCheckoutFinancialIntent } = await import('../../financial/financialIntentLedger');
    const { checkoutAttemptFields } = await import('../../financial/checkoutAttemptRecovery');
    const actorHandle = runtime.actorHandle;
    const db = runtime.database;
    const key = 'sales.cloud_commit:' + orderId + ':device-a';
    const prior = await createFinancialIntent({
      operationType: 'sale.cashier', licenseKey: 'fixture-license', actorHandle, idempotencyKey: key,
      request: { sale: { id: orderId, local_sale_id: orderId, sales_channel: 'local', total: '10' },
        items: [], payments: [], cash_session_id: 'session-a' }, cashSessionId: 'session-a'
    });
    const locked = attempt => ({ ...makeActiveOrder(), status: 'open', checkoutDraft: true, isLockedForCheckout: true,
      ...checkoutAttemptFields(makeActiveOrder(), attempt, actorHandle, stableCreatedAt) });
    await db.sales.put({ ...locked('original'), checkoutFinancialIntentId: prior.id, checkoutFinancialIdempotencyKey: key });
    expect((await releaseUnsentCheckoutFinancialIntent({ intentId: prior.id, orderId, attemptId: 'original', actorHandle })).outcome).toBe('released');
    await db.sales.put(locked('next'));
    const damage = {
      hash: { requestHash: 'sha256:' + '0'.repeat(64) }, canonical: { canonicalRequest: {} },
      key: { idempotencyKey: 'sales.cloud_commit:other:device-a' },
      actor: { originActorKey: 'admin:other' }, device: { originDeviceRef: 'device-b' },
      tenant: { originTenantOpaqueId: 'tenant-b' }, lease: { recoveryLeaseId: 'broken' }, dispatch: { firstDispatchAt: stableCreatedAt }
    };
    if (damage[kind]) await db.financial_intents.update(prior.id, damage[kind]);
    const original = await db.financial_intents.get(prior.id);
    if (kind === 'valid') runtime.actorHandle.sessionId = 'session-successor';
    let lateCheck;
    if (kind === 'late') {
      let checks = 0;
      const check = salesCloudCashierService.assertCashierOperationContextCurrent.bind(salesCloudCashierService);
      lateCheck = vi.spyOn(salesCloudCashierService, 'assertCashierOperationContextCurrent').mockImplementation(async args => {
        const result = await check(args);
        if (++checks === 2) await db.financial_intents.update(prior.id, damage.hash);
        return result;
      });
    }
    runtime.failNextExecute = false;
    const submit = salesCloudCashierService.processCloudCashierSale({
      ...checkoutTransport(), checkoutBinding: { orderId, attemptId: 'next' }
    }).finally(() => lateCheck?.mockRestore());
    if (kind === 'valid') {
      await submit;
      expect(runtime.executeCalls).toBe(1);
      expect(await db.financial_intents.where('idempotencyKey').equals(key + ':attempt:next').first())
        .toMatchObject({ status: 'COMPLETED', dispatchAttemptCount: 1 });
    } else {
      await expect(submit).rejects.toBeTruthy();
      expect(runtime.executeCalls).toBe(0);
      expect(await db.financial_intents.count()).toBe(1);
      expect(await db.sales.get(orderId)).toMatchObject({ checkoutAttemptId: 'next', isLockedForCheckout: true, checkoutFinancialIntentId: null });
    }
    expect(await db.financial_intents.get(prior.id)).toEqual(kind === 'late' ? { ...original, ...damage.hash } : original);
  });
});

describe('R3 D01 successor identity proof', () => {
  it.each(['originActorId', 'originActorType', 'invalidActorType', 'identityDuringAllocation'])(
    'keeps a conflicting historical abort protected for %s', async kind => {
      const { createFinancialIntent, releaseUnsentCheckoutFinancialIntent } = await import('../../financial/financialIntentLedger');
      const { checkoutAttemptFields } = await import('../../financial/checkoutAttemptRecovery');
      const actorHandle = runtime.actorHandle;
      const db = runtime.database;
      const key = 'sales.cloud_commit:' + orderId + ':device-a';
      const prior = await createFinancialIntent({
        operationType: 'sale.cashier', licenseKey: 'fixture-license', actorHandle, idempotencyKey: key,
        request: { sale: { id: orderId, local_sale_id: orderId, sales_channel: 'local', total: '10' },
          items: [], payments: [], cash_session_id: 'session-a' }, cashSessionId: 'session-a'
      });
      const attemptId = `r3-${kind}`;
      await db.sales.put({ ...makeActiveOrder(), status: 'open', checkoutDraft: true, isLockedForCheckout: true,
        ...checkoutAttemptFields(makeActiveOrder(), attemptId, actorHandle, stableCreatedAt),
        checkoutFinancialIntentId: prior.id, checkoutFinancialIdempotencyKey: key });
      expect((await releaseUnsentCheckoutFinancialIntent({
        intentId: prior.id, orderId, attemptId, actorHandle
      })).outcome).toBe('released');
      await db.sales.put({ ...makeActiveOrder(), status: 'open', checkoutDraft: true, isLockedForCheckout: true,
        ...checkoutAttemptFields(makeActiveOrder(), `${attemptId}-successor`, actorHandle, stableCreatedAt) });

      const damage = {
        originActorId: { originActorId: 'different-actor' },
        originActorType: { originActorType: 'staff' },
        invalidActorType: { originActorType: 'service' },
        identityDuringAllocation: { originActorId: 'different-actor' }
      }[kind];
      if (kind !== 'identityDuringAllocation') await db.financial_intents.update(prior.id, damage);
      let race;
      if (kind === 'identityDuringAllocation') {
        let checks = 0;
        const check = salesCloudCashierService.assertCashierOperationContextCurrent.bind(salesCloudCashierService);
        race = vi.spyOn(salesCloudCashierService, 'assertCashierOperationContextCurrent').mockImplementation(async args => {
          const result = await check(args);
          if (++checks === 2) await db.financial_intents.update(prior.id, damage);
          return result;
        });
      }
      runtime.failNextExecute = false;
      try {
        await expect(salesCloudCashierService.processCloudCashierSale({
          ...checkoutTransport(), checkoutBinding: { orderId, attemptId: `${attemptId}-successor` }
        })).rejects.toBeTruthy();
      } finally {
        race?.mockRestore();
      }
      expect(runtime.executeCalls).toBe(0);
      expect(await db.financial_intents.get(prior.id)).toMatchObject(damage);
      expect(await db.financial_intents.count()).toBe(1);
    }
  );
});
