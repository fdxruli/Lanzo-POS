import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ database: null, open: null, actorListeners: new Set() }));
vi.mock('../../db/dexie', () => ({
  STORES: {
    SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches',
    TRANSACTION_LOG: 'transaction_log', SYNC_CACHE: 'sync_cache',
    MOVIMIENTOS_CAJA: 'movimientos_caja', DELETED_SALES: 'deleted_sales',
    WASTE: 'waste_logs', LAYAWAYS: 'layaways'
  },
  db: {
    table: (name) => runtime.database.table(name),
    transaction: (...args) => runtime.database.transaction(...args),
    isOpen: () => runtime.database.isOpen(),
    open: () => runtime.open ? runtime.open() : runtime.database.open()
  }
}));
vi.mock('../../supabase', () => ({ getStableDeviceId: vi.fn() }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({}) } }));
vi.mock('../../products/productSyncHandler', () => ({ getCatalogPullSequence: () => 0, pullCatalogChanges: vi.fn() }));
vi.mock('../salesCloudRepository', () => ({ salesCloudRepository: {} }));
vi.mock('../../auth/actorRuntimeController', () => ({ actorRuntimeController: {
  getState: () => ({ status: 'locked', reason: 'test' }),
  subscribe: (listener) => {
    runtime.actorListeners.add(listener);
    return () => runtime.actorListeners.delete(listener);
  }
} }));
vi.mock('../../cash/cashRepository', () => ({ cashRepository: {} }));
vi.mock('../../db/layaways', () => ({ layawayRepository: {} }));

import { STORES } from '../../db/dexie';
import { applySplitSalesFinancialResponseProjection } from '../salesCloudCashierService';
import { salesCloudLocalRepository } from '../salesCloudLocalRepository';
import { loadCashSessionProjection } from '../../cajaProjection';
import { getExplicitSalePaymentRows } from '../../sales/paymentMethodContract';
import { Money } from '../../../utils/moneyMath';
import { reconcileActiveTableReservations } from '../../sales/tableReservationReconciliation';

const cashSession = {
  id: 'session-3b', monto_inicial: '50',
  fecha_apertura: '2026-10-02T10:00:00.000Z',
  fecha_cierre: '2026-10-02T18:00:00.000Z'
};
const sumAmounts = (rows) => Money.toExactString(rows.reduce(
  (sum, row) => Money.add(sum, row.amount ?? row.monto), Money.init(0)
));
const makeFixture = ({ total = '100', payments, method = 'mixed', balance = '0', splitIntent = 'equal_payment' }) => {
  const cloudSale = {
    id: 'cloud-sale-qa10', local_sale_id: 'local-sale-3b', total,
    payment_method: method, amount_paid: Money.toExactString(Money.subtract(total, balance)),
    balance_due: balance, status: 'closed', source_mode: 'cloud_committed',
    sold_at: '2026-10-02T12:00:00.000Z', folio: 'FG-01-NEW-QA',
    cash_session_id: cashSession.id, customer_id: balance === '0' ? null : 'customer-3b',
    credit_effect_status: balance === '0' ? 'not_applied' : 'applied',
    credit_ledger_charge_id: balance === '0' ? null : 'charge-3b',
    credit_ledger_payment_id: balance === '0' ? null : 'payment-3b'
  };
  const rows = payments.map((payment, index) => ({
    id: `payment-${index}`, sale_id: cloudSale.id, ...payment
  }));
  const items = [{ id: 'pizza', name: 'Pizza QA', quantity: 1, price: total }];
  return {
    requestPayload: {
      parent_order_id: 'parent-3b', split_group_id: 'group-3b', split_intent: splitIntent,
      children: [{ sale: { id: cloudSale.local_sale_id }, local_items: items }]
    },
    responsePayload: { success: true, children: [{
      sale: cloudSale,
      items: [{ id: 'pizza', sale_id: cloudSale.id, product_name: 'Pizza QA', quantity: 1, unit_price: total }],
      payments: rows
    }] }
  };
};
const qa10Payments = [
  { method: 'cash', amount: '33.34', received_amount: '33.34', change_amount: '0' },
  { method: 'card', amount: '33.33' },
  { method: 'transfer', amount: '33.33' }
];

beforeEach(async () => {
  runtime.database = new Dexie(`sales-cloud-3b-${crypto.randomUUID()}`);
  runtime.database.version(1).stores({
    sales: 'id, status, timestamp, cash_session_id, cloudSaleId, customerId', menu: 'id', product_batches: 'id, productId',
    transaction_log: 'id', sync_cache: 'key', movimientos_caja: 'id, cash_session_id',
    deleted_sales: 'id, deletedAt', waste_logs: 'id, timestamp', layaways: 'id', customer_ledger: 'id',
    sync_outbox: 'id, entityType', inventory_events: 'id', customers: 'id', cajas: 'id'
  });
  await runtime.database.open();
  await runtime.database.table(STORES.SALES).put({ id: 'parent-3b', status: 'open', items: [] });
});
afterEach(async () => {
  await runtime.database.delete();
  runtime.database = null;
});

describe('Confirmed Cloud checkout projection', () => {
  it.each([40, 0, null])('recovers pharmacy cost %s from an authorized pull after a limited Store receipt', async (cost) => {
    const { responsePayload } = makeFixture({ payments: qa10Payments });
    const { sale } = responsePayload.children[0];
    const storeSale = { ...sale, sales_channel: 'ecommerce', ecommerce_order_id: 'order-qa', server_version: 1 };
    const line = { id: 'far-line', sale_id: sale.id, product_id: 'med-qa', quantity: 2, unit_price: 100, line_total: 200, batch_id: 'lot-qa' };
    const draft = { id: sale.local_sale_id, items: [{ lineId: line.id, productId: line.product_id, quantity: 2, automaticPharmacyBatch: true, inventoryCostTotal: 999, cost: 999 }] };
    const limited = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ localSale: draft, response: { sale: storeSale, items: [line] } });
    expect(limited.items[0]).toMatchObject({ cost: null, inventoryCostTotal: null, costCapturedAtSale: false });
    const total = cost === null ? null : 2 * cost;
    const evidence = { inventoryCostTotal: total, batchesUsed: [{ batchId: 'lot-qa', quantity: 2, cost,
      costSource: cost === 0 ? 'far_cost_zero_confirmed' : cost === null ? null : 'lot_at_sale' }] };
    const authorizedLine = { ...line, unit_cost: cost, metadata: { farCostLineAuthorityV1: evidence } };
    const payload = { sales: [{ ...storeSale, server_version: 2 }], items: [authorizedLine] };
    await salesCloudLocalRepository.applyCloudSalesPayload(payload);
    const restored = await runtime.database.table('sales').get(sale.local_sale_id);
    expect(restored.items[0]).toMatchObject({ cost, inventoryCostTotal: total, costCapturedAtSale: cost !== null,
      batchesUsed: evidence.batchesUsed, price: 100, quantity: 2 });
    const cache = await runtime.database.table('sync_cache').get('cloud_sale:'+sale.id);
    expect(cache.value.items[0].metadata.farCostLineAuthorityV1).toEqual(evidence);
    // Reconstruct on a fresh device without the original draft.
    await runtime.database.table('sales').delete(sale.local_sale_id);
    const fresh = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ response: { sale: payload.sales[0], items: [authorizedLine] } });
    expect(fresh.items[0]).toMatchObject({ cost, inventoryCostTotal: total, batchesUsed: evidence.batchesUsed });
  });

  it('abandona una apertura tardía sin escribir en el negocio sustituto', async () => {
    const original = runtime.database;
    const replacement = new Dexie(`sales-cloud-replacement-${crypto.randomUUID()}`);
    replacement.version(1).stores({ sales: 'id', transaction_log: 'id' });
    await replacement.open();
    await replacement.table('sales').put({ id: 'sentinel' });
    original.close();
    let releaseOpen;
    runtime.open = () => new Promise(resolve => { releaseOpen = resolve; });
    const actorHandle = { assertCurrent: () => {
      if (runtime.database !== original) throw new Error('ACTOR_CONTEXT_STALE');
    } };
    try {
      const { responsePayload } = makeFixture({ payments: qa10Payments });
      const projection = salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
        response: responsePayload.children[0], actorHandle
      });
      runtime.database = replacement;
      releaseOpen();
      await expect(projection).rejects.toThrow('ACTOR_CONTEXT_STALE');
      expect(await replacement.table('sales').toArray()).toEqual([{ id: 'sentinel' }]);
      expect(await replacement.table('transaction_log').count()).toBe(0);
    } finally {
      runtime.open = null;
      runtime.database = original;
      await replacement.delete();
    }
  });

  it('aborta la escritura Dexie al invalidarse el actor durante la transacción', async () => {
    const initialListenerCount = runtime.actorListeners.size;
    let sameActor = true;
    const actorHandle = { assertCurrent: () => {
      if (!sameActor) throw new Error('ACTOR_CONTEXT_STALE');
    } };
    runtime.database.table('sales').hook('creating', () => {
      sameActor = false;
      for (const listener of runtime.actorListeners) listener();
    });
    const { responsePayload } = makeFixture({ payments: qa10Payments });
    await expect(salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      response: responsePayload.children[0], actorHandle
    })).rejects.toThrow();
    expect(await runtime.database.table('sales').get('local-sale-3b')).toBeUndefined();
    expect(await runtime.database.table('transaction_log').count()).toBe(0);
    expect(runtime.actorListeners.size).toBe(initialListenerCount);
  });

  it('proyecta el cliente y la partida confirmados, incluido el índice local', async () => {
    const { responsePayload } = makeFixture({ payments: qa10Payments, balance: '10' });
    const response = {
      ...responsePayload.children[0],
      items: [{ id: 'line-confirmed', product_id: 'confirmed', quantity: 2, unit_price: '35', unit_cost: '7', batch_id: null }]
    };
    const saved = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: { customerId: 'draft-customer', customerName: 'Otro cliente', items: [{ id: 'draft-product' }] },
      response
    });
    expect(saved).toMatchObject({
      customerId: 'customer-3b', customerName: null,
      items: [{ productId: 'confirmed', quantity: 2, price: '35', cost: '7', batchId: null }]
    });
    expect(await runtime.database.table('sales').where('customerId').equals('customer-3b').primaryKeys())
      .toEqual(['local-sale-3b']);
  });

  it('preserva líneas confirmadas en una respuesta parcial y difiere cuando solo tiene borrador', async () => {
    const { responsePayload } = makeFixture({ payments: qa10Payments });
    const response = { ...responsePayload.children[0], items: [
      { id: 'line-1', product_id: 'confirmed', quantity: 2, unit_cost: null }
    ] };
    const draft = [{ lineId: 'line-1', note: 'Conservar' }, { lineId: 'line-2', productId: 'another' }];
    await expect(salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: { items: draft }, response
    })).rejects.toThrow('CLOUD_SALE_PROJECTION_PARTIAL_ITEMS');
    expect(await runtime.database.table('transaction_log').count()).toBe(0);
    const initial = {
      ...response,
      sale: { ...response.sale, server_version: 1 },
      items: [
        { ...response.items[0], unit_cost: '4' },
        { id: 'line-2', product_id: 'another', quantity: 1, unit_cost: '8' }
      ]
    };
    await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ localSale: { items: draft }, response: initial });
    const projected = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      response: { ...response, sale: { ...response.sale, server_version: 2 } }
    });
    expect(projected.items).toMatchObject([
      { lineId: 'line-1', note: 'Conservar', cost: null },
      { lineId: 'line-2', cost: '8' }
    ]);
    const tagged = (payload, version) => ({
      ...payload, sale: { ...payload.sale, server_version: version },
      items: payload.items.map(item => ({ ...item, sale_id: payload.sale.id }))
    });
    await salesCloudLocalRepository.applyCloudSalesPayload(tagged(initial, 1));
    await salesCloudLocalRepository.applyCloudSalesPayload(tagged(response, 2));
    const cache = await runtime.database.table('sync_cache').get(`cloud_sale:${response.sale.id}`);
    expect(cache.value.items).toMatchObject([
      { id: 'line-1', unit_cost: null }, { id: 'line-2', unit_cost: '8' }
    ]);
  });

  it('projects a legacy receipt without certifying draft lines and keeps a later terminal revision', async () => {
    const { responsePayload } = makeFixture({ payments: qa10Payments });
    const [{ sale, payments }] = responsePayload.children;
    const draft = { customerId: 'draft-customer', items: [{ lineId: 'pizza', cost: '99', note: 'Local' }] };
    const legacy = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: draft, response: { sale: { ...sale, server_version: 1 }, payments }
    });
    expect(legacy).toMatchObject({ customerId: null, items: [] });
    const confirmed = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: draft,
      response: { sale: { ...sale, server_version: 2 }, items: [{ id: 'pizza' }] }
    });
    expect(confirmed.items).toMatchObject([{ lineId: 'pizza', note: 'Local', cost: null }]);
    const terminal = {
      ...confirmed, status: 'cancelled', cloudServerVersion: 3, cancellationId: 'cancelled-original'
    };
    await runtime.database.table(STORES.SALES).put(terminal);
    expect(await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      response: { sale: { ...sale, server_version: 2 }, payments }
    })).toEqual(terminal);
    expect(await runtime.database.table(STORES.SALES).get(terminal.id)).toEqual(terminal);
  });

  it('recovery of a committed sale twice stores one transaction and never changes stock, lots or cash', async () => {
    const inventory = { id: 'pizza', stock: 7 };
    const batch = { id: 'b1', productId: 'pizza', quantity: 7 };
    const cash = { id: 'cash-original', monto: '10', cash_session_id: 'session-3b' };
    await runtime.database.table(STORES.MENU).put(inventory);
    await runtime.database.table(STORES.PRODUCT_BATCHES).put(batch);
    await runtime.database.table(STORES.MOVIMIENTOS_CAJA).put(cash);
    const { responsePayload } = makeFixture({ payments: qa10Payments });
    const response = { ...responsePayload.children[0], items: [{ id: 'i1', sale_id: 'cloud-sale-qa10', product_name: 'Pizza', quantity: 1, unit_price: 100, line_total: 100, batch_id: 'b1' }] };
    const actorHandle = { assertCurrent: vi.fn() };
    const args = { localSale: { id: 'local-sale-3b' }, response, actorHandle, recoveryRead: true };
    await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot(args);
    const recovered = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot(args);
    expect(recovered.items).toEqual([expect.objectContaining({ ...response.items[0], name: 'Pizza', price: 100, batchId: 'b1' })]);
    expect(recovered.payments).toHaveLength(3);
    expect(await runtime.database.table(STORES.TRANSACTION_LOG).count()).toBe(1);
    expect(await runtime.database.table(STORES.MENU).get('pizza')).toEqual(inventory);
    expect(await runtime.database.table(STORES.PRODUCT_BATCHES).get('b1')).toEqual(batch);
    expect(await runtime.database.table(STORES.MOVIMIENTOS_CAJA).toArray()).toEqual([cash]);
    await expect(salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ ...args, localSale: { id: 'different-local-id' } })).rejects.toThrow('CLOUD_SALE_RECOVERY_IDENTITY_CONFLICT');
    expect(await runtime.database.table(STORES.SALES).get('different-local-id')).toBeUndefined();
    expect(await runtime.database.table(STORES.TRANSACTION_LOG).count()).toBe(1);
  });


  it('atomically clears an old Staff checkout lock only for a server-confirmed closed receipt', async () => {
    const previous = {
      id: 'staff-checkout', status: 'open', isLockedForCheckout: true,
      checkoutActorKey: 'staff:original', checkoutAttemptId: 'attempt-original',
      checkoutLockedAt: '2026-11-08T10:00:00.000Z', lockedAt: '2026-11-08T10:00:00.000Z',
      total: '20', items: []
    };
    await runtime.database.table(STORES.SALES).put(previous);
    const saved = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: { id: previous.id },
      response: { sale: {
        id: 'server-staff-checkout', local_sale_id: previous.id,
        status: 'closed', source_mode: 'cloud_committed', total: '20'
      } }
    });
    expect(saved).toMatchObject({
      status: 'closed', sourceMode: 'cloud_committed', isLockedForCheckout: false,
      checkoutActorKey: 'staff:original', checkoutAttemptId: 'attempt-original',
      lockedAt: null
    });
    expect((await runtime.database.table(STORES.SALES).get(previous.id)))
      .toMatchObject({ isLockedForCheckout: false, checkoutActorKey: 'staff:original' });
    expect((await runtime.database.table(STORES.TRANSACTION_LOG).get('txn_cloud_sale_staff-checkout')))
      .toMatchObject({ type: 'CLOUD_SALE', status: 'COMPLETED',
        saleId: previous.id, cloudSaleId: 'server-staff-checkout' });
  });

  it('does not clear a checkout lock when the Cloud response is not closed/confirmed', async () => {
    await runtime.database.table(STORES.SALES).put({
      id: 'pending-cloud', status: 'open', isLockedForCheckout: true,
      checkoutActorKey: 'staff:original', checkoutAttemptId: 'pending-attempt'
    });
    const sale = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: { id: 'pending-cloud' },
      response: { sale: {
        id: 'server-pending', local_sale_id: 'pending-cloud',
        status: 'open', source_mode: 'cloud_committed', total: '20'
      } }
    });
    expect(sale.isLockedForCheckout).toBe(true);
    expect((await runtime.database.table(STORES.SALES).get('pending-cloud')).isLockedForCheckout).toBe(true);
  });
});

describe('Cloud split payments persisted through Dexie into Caja', () => {
  it('ignores foreign reservation snapshots during hold repair and successful split cleanup', async () => {
    const inventory = { id: 'pizza', stock: 12, committedStock: 2, trackStock: true };
    const item = { id: 'pizza', quantity: 9, inventoryReservation: { source: 'table', committedQuantity: 9, committedBatches: [{ batchId: 'foreign-batch', quantity: 9 }] } };
    await runtime.database.table(STORES.MENU).put(inventory);
    await runtime.database.table(STORES.SALES).put({ id: 'parent-3b', status: 'open', items: [item], restaurantCloudHydrated: true, reservationAuthority: 'cloud' });
    await runtime.database.transaction('rw', [runtime.database.table(STORES.SALES), runtime.database.table(STORES.MENU), runtime.database.table(STORES.PRODUCT_BATCHES)], () => reconcileActiveTableReservations({ db: runtime.database, STORES }));
    expect(await runtime.database.table(STORES.MENU).get('pizza')).toEqual(inventory);
    await salesCloudLocalRepository.markLocalSplitParentSettled({ parentOrderId: 'parent-3b', splitGroupId: 'remote-split' });
    await salesCloudLocalRepository.markLocalSplitParentSettled({ parentOrderId: 'parent-3b', splitGroupId: 'remote-split' });
    expect(await runtime.database.table(STORES.MENU).get('pizza')).toEqual(inventory);
    expect(await runtime.database.table(STORES.SALES).get('parent-3b')).toMatchObject({ status: 'cancelled', splitReservationReconcileStatus: 'not_owned', restaurantCloudHydrated: true });
  });

  it('QA-10 persists three payments and reconstructs only 33.34 cash plus 66.66 noncash after reload', async () => {
    await applySplitSalesFinancialResponseProjection(makeFixture({ payments: qa10Payments }));
    const sale = await runtime.database.table(STORES.SALES).get('local-sale-3b');
    // Assert the final consumer first: before the fix this is a fictitious $100 noncash row.
    runtime.database.close();
    await runtime.database.open();
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements.map(({ tipo, monto }) => ({ tipo, monto }))).toEqual([
      { tipo: 'venta', monto: '33.34' }, { tipo: 'venta_tarjeta', monto: '66.66' }
    ]);
    expect(sale.payments).toHaveLength(3);
    expect(sumAmounts(sale.payments)).toBe('100');
    expect(projection.sales.filter((row) => row.status === 'closed')).toHaveLength(1);
    expect(projection.reconciliation.directCashSales).toBe(33.34);
    expect(projection.reconciliation.theoreticalCash).toBe(83.34);
    expect(projection.movements[1].secondaryReference).toContain('Tarjeta $33.33 · Transferencia $33.33');
    const cached = await runtime.database.table(STORES.SYNC_CACHE).get('cloud_sale:cloud-sale-qa10');
    expect(cached.value.payments).toEqual(sale.payments);
    await runtime.database.table(STORES.MOVIMIENTOS_CAJA).put({
      id: 'official-qa10', sale_id: 'cloud-sale-qa10', tipo: 'venta_efectivo', monto: '33.34',
      cash_session_id: cashSession.id, fecha: '2026-10-02T12:00:00.000Z'
    });
    const withOfficial = await loadCashSessionProjection(runtime.database, cashSession);
    expect(withOfficial.movements.map(({ id, monto }) => ({ id, monto }))).toEqual([
      { id: 'official-qa10', monto: '33.34' }, { id: 'local-sale-3b:noncash', monto: '66.66' }
    ]);
    expect(sumAmounts(withOfficial.movements)).toBe('100');
    expect(withOfficial.reconciliation.theoreticalCash).toBe(83.34);
  });

  it.each([
    ['QA-11', '450', '150', '150', '150', 'equal_payment'],
    ['QA-12', '1000', '300', '350', '350', 'custom_payment'],
    ['QA-13', '300', '150', '150', '0', 'equal_payment']
  ])('%s keeps one commercial sale and the real applied amounts', async (_qa, total, cash, card, transfer, splitIntent) => {
    await applySplitSalesFinancialResponseProjection(makeFixture({ total, splitIntent, payments: [
      { method: 'cash', amount: cash }, { method: 'card', amount: card }, { method: 'transfer', amount: transfer }
    ] }));
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    const sale = projection.sales.find((row) => row.status === 'closed');
    expect(sale.items).toHaveLength(1);
    expect(sale.items[0].quantity).toBe(1);
    expect(sale.payments).toHaveLength(3);
    expect(sumAmounts(sale.payments)).toBe(total);
    expect(projection.movements.map((row) => row.monto)).toEqual([cash, Money.toExactString(Money.add(card, transfer))]);
    expect(projection.reconciliation.directCashSales).toBe(Number(cash));
    expect(projection.reconciliation.recognizedSales).toBe(Number(total));
    expect(projection.sales.filter((row) => row.status === 'closed')).toHaveLength(1);
  });

  it.each([
    ['QA-15', [{ method: 'card', amount: '150' }, { method: 'transfer', amount: '100' }, { method: 'credit', amount: '150' }], '0', '250'],
    ['QA-18', [{ method: 'card', amount: '150' }, { method: 'cash', amount: '100', received_amount: '120', change_amount: '20' }], '100', '150']
  ])('%s preserves paid components, debt, received cash and change without changing ledger', async (_qa, payments, cash, noncash) => {
    const ledger = [{ id: 'charge-3b', type: 'CHARGE', amount: '400' }, { id: 'payment-3b', type: 'PAYMENT', amount: '250' }];
    await runtime.database.table('customer_ledger').bulkPut(ledger);
    await applySplitSalesFinancialResponseProjection(makeFixture({ total: '400', method: 'mixed_credit', balance: '150', payments }));
    const sale = await runtime.database.table(STORES.SALES).get('local-sale-3b');
    expect(sale).toMatchObject({ total: '400', abono: '250', saldoPendiente: '150',
      creditLedgerChargeId: 'charge-3b', creditLedgerPaymentId: 'payment-3b' });
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.totals).toEqual({ ventasContado: '0', abonosFiado: cash });
    expect(projection.reconciliation.theoreticalCash).toBe(Money.toNumber(Money.add('50', cash)));
    expect(sumAmounts(projection.movements.filter((row) => row.tipo === 'venta_tarjeta'))).toBe(noncash);
    expect(sumAmounts(projection.movements.filter((row) => row.tipo === 'venta_credito'))).toBe('150');
    const receivedMovementTotal = sumAmounts(projection.movements.filter((row) => row.tipo !== 'venta_credito'));
    expect(Money.toExactString(Money.add(receivedMovementTotal, sale.saldoPendiente))).toBe('400');
    const cashRow = sale.payments.find((row) => row.method === 'cash');
    if (cashRow) expect(cashRow).toMatchObject({ amount: '100', received_amount: '120', change_amount: '20' });
    expect(await runtime.database.table('customer_ledger').toArray()).toEqual(ledger);
  });

  it.each([
    [{ method: 'cash', amount: 0 }], [{ method: 'unknown', amount: 100 }],
    [{ method: 'cash', amount: -10 }], [{ method: 'cash', amount: 'invalid' }], [null]
  ])('retains an authoritative invalid/zero source through persistence: %o', async (payment) => {
    await applySplitSalesFinancialResponseProjection(makeFixture({ method: 'cash', payments: [payment] }));
    const sale = await runtime.database.table(STORES.SALES).get('local-sale-3b');
    expect(sale.payments).toHaveLength(1);
    expect(getExplicitSalePaymentRows(sale)).toEqual([]);
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements).toEqual([]);
    expect(projection.totals).toEqual({ ventasContado: '0', abonosFiado: '0' });
    expect(projection.reconciliation.theoreticalCash).toBe(50);
  });

  it.each(['cash', 'card', 'transfer', 'fiado'])('preserves legacy %s sales with no non-empty explicit source', async (method) => {
    const fixture = makeFixture({ method, payments: [], balance: method === 'fiado' ? '75' : '0' });
    await applySplitSalesFinancialResponseProjection(fixture);
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    if (method === 'fiado') {
      expect(projection.movements).toHaveLength(2);
      expect(projection.movements).toEqual(expect.arrayContaining([
        expect.objectContaining({ tipo: 'abono', monto: '25' }),
        expect.objectContaining({ tipo: 'venta_credito', monto: '75' })
      ]));
    } else {
      expect(projection.movements).toHaveLength(1);
      expect(projection.movements[0]).toMatchObject({
        tipo: method === 'cash' ? 'venta' : 'venta_tarjeta',
        monto: '100'
      });
    }
  });

  it('BY_ITEMS associates top-level payments only with their matching child sale', async () => {
    const fixture = makeFixture({ payments: qa10Payments, splitIntent: 'by_items' });
    const children = [
      ['A', '100', 'cash'], ['B', '300', 'card'], ['C', '150', 'transfer']
    ];
    fixture.requestPayload.children = children.map(([label]) => ({ label, sale: { id: `local-${label}` } }));
    fixture.responsePayload.children = children.map(([label, total, method]) => ({
      sale: { ...fixture.responsePayload.children[0].sale, id: `cloud-${label}`, local_sale_id: `local-${label}`, total, payment_method: method }
    }));
    fixture.responsePayload.payments = children.map(([label, amount, method]) => ({ sale_id: `cloud-${label}`, amount, method }));
    await applySplitSalesFinancialResponseProjection(fixture);
    for (const [label, amount, method] of children) {
      const sale = await runtime.database.table(STORES.SALES).get(`local-${label}`);
      expect(sale.payments).toEqual([{ sale_id: `cloud-${label}`, amount, method }]);
      const cache = await runtime.database.table(STORES.SYNC_CACHE).get(`cloud_sale:cloud-${label}`);
      expect(cache.value.payments).toEqual(sale.payments);
    }
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements.map((row) => row.monto)).toEqual(['100', '300', '150']);
    expect(projection.reconciliation.directCashSales).toBe(100);
  });

  it('scopes untagged child rows and rejects rows belonging to a different child', async () => {
    const fixture = makeFixture({ payments: qa10Payments });
    fixture.responsePayload.children[0].payments = [
      { method: 'cash', amount: '100' }, { sale_id: 'another-sale', method: 'card', amount: '900' }
    ];
    await applySplitSalesFinancialResponseProjection(fixture);
    const sale = await runtime.database.table(STORES.SALES).get('local-sale-3b');
    expect(sale.payments).toEqual([{ method: 'cash', amount: '100', sale_id: 'cloud-sale-qa10' }]);
    const cache = await runtime.database.table(STORES.SYNC_CACHE).get('cloud_sale:cloud-sale-qa10');
    expect(cache.value.payments).toEqual(sale.payments);
  });

  it('deduplicates official cash without hiding an equal noncash amount on the same sale', async () => {
    await applySplitSalesFinancialResponseProjection(makeFixture({ total: '300', payments: [
      { method: 'cash', amount: '150' }, { method: 'transfer', amount: '150' }
    ] }));
    await runtime.database.table(STORES.MOVIMIENTOS_CAJA).put({
      id: 'official-cash', sale_id: 'cloud-sale-qa10', tipo: 'venta_efectivo', monto: '150',
      cash_session_id: cashSession.id, fecha: '2026-10-02T12:00:00.000Z'
    });
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements).toHaveLength(2);
    expect(projection.movements[0].id).toBe('official-cash');
    expect(projection.movements[1]).toMatchObject({ tipo: 'venta_tarjeta', monto: '150' });
    expect(new Set(projection.movements.map((row) => row.id)).size).toBe(2);
    expect(projection.reconciliation.theoreticalCash).toBe(200);
  });

  it('QA-18 deduplicates the official initial Fiado cash movement by payment link and counts cash once', async () => {
    await applySplitSalesFinancialResponseProjection(makeFixture({ total: '400', method: 'mixed_credit', balance: '150', payments: [
      { method: 'card', amount: '150' },
      { method: 'cash', amount: '100', received_amount: '120', change_amount: '20', cash_movement_id: 'official-initial' }
    ] }));
    await runtime.database.table(STORES.MOVIMIENTOS_CAJA).put({
      id: 'official-initial', tipo: 'abono_cliente', origen: 'sale_credit_payment', monto: '100',
      reference_type: 'customer_ledger', reference_id: 'payment-3b',
      cash_session_id: cashSession.id, fecha: '2026-10-02T12:00:00.000Z'
    });
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements).toHaveLength(3);
    expect(projection.movements.map((row) => row.monto)).toEqual(['100', '150', '150']);
    expect(projection.movements[0].id).toBe('official-initial');
    expect(projection.movements).toEqual(expect.arrayContaining([
      expect.objectContaining({ tipo: 'venta_tarjeta', monto: '150' }),
      expect.objectContaining({ tipo: 'venta_credito', monto: '150' })
    ]));
    expect(projection.reconciliation.theoreticalCash).toBe(150);
  });

  it('reapplying the same response leaves one sale, one log and the same payments and movements', async () => {
    const fixture = makeFixture({ payments: qa10Payments });
    await applySplitSalesFinancialResponseProjection(fixture);
    const first = await loadCashSessionProjection(runtime.database, cashSession);
    await applySplitSalesFinancialResponseProjection(structuredClone(fixture));
    const second = await loadCashSessionProjection(runtime.database, cashSession);
    expect(second.movements.map(({ id, tipo, monto }) => ({ id, tipo, monto }))).toEqual(
      first.movements.map(({ id, tipo, monto }) => ({ id, tipo, monto }))
    );
    expect(second.sales.find((sale) => sale.status === 'closed').payments).toEqual(
      first.sales.find((sale) => sale.status === 'closed').payments
    );
    expect(second.reconciliation.theoreticalCash).toBe(83.34);
    expect(await runtime.database.table(STORES.TRANSACTION_LOG).count()).toBe(1);
    expect(await runtime.database.table(STORES.SALES).count()).toBe(2); // settled noncommercial parent + one sale
  });

  it('normal Cloud pull repairs an existing snapshot and keeps incomplete later payloads from erasing payments', async () => {
    const fixture = makeFixture({ payments: qa10Payments });
    const { sale, payments } = fixture.responsePayload.children[0];
    await runtime.database.table(STORES.SALES).put({ id: sale.local_sale_id, sourceMode: 'cloud_committed',
      status: 'closed', total: '100', paymentMethod: 'mixed', timestamp: sale.sold_at, items: [{ id: 'pizza' }] });
    const payload = { sales: [sale], items: [], payments };
    expect(await salesCloudLocalRepository.applyCloudSalesPayload(payload)).toEqual({ cached: 1, patchedLocal: 1 });
    const repaired = await runtime.database.table(STORES.SALES).get(sale.local_sale_id);
    expect(repaired.payments).toHaveLength(3);
    expect(repaired.items).toEqual([{ id: 'pizza' }]);
    await salesCloudLocalRepository.applyCloudSalesPayload({ sales: [sale] });
    expect((await runtime.database.table(STORES.SYNC_CACHE).get(`cloud_sale:${sale.id}`)).value.payments).toEqual(repaired.payments);
    await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ localSale: { id: sale.local_sale_id }, response: { sale } });
    expect((await runtime.database.table(STORES.SALES).get(sale.local_sale_id)).payments).toEqual(repaired.payments);
    const projection = await loadCashSessionProjection(runtime.database, cashSession);
    expect(projection.movements.map((row) => row.monto)).toEqual(['33.34', '66.66']);
  });

  it('normalizes aliases, preserves safe financial links and discards card secrets and arbitrary metadata', async () => {
    const fixture = makeFixture({ method: 'cash', payments: [{
      payment_method: 'efectivo', total: '100.00', receivedAmount: '150.00', changeAmount: '50.00',
      reference: 'bank-ref', cashMovementId: 'movement-safe', customerLedgerId: 'ledger-safe',
      card_number: 'sensitive-fixture', cvv: 'sensitive-fixture',
      metadata: { splitPayerId: 'payer-safe', source: 'cloud', card_number: 'sensitive-fixture', nested: { secret: true } }
    }] });
    await applySplitSalesFinancialResponseProjection(fixture);
    const sale = await runtime.database.table(STORES.SALES).get('local-sale-3b');
    expect(sale.payments[0]).toEqual({ id: 'payment-0', sale_id: 'cloud-sale-qa10',
      method: 'cash', amount: '100', received_amount: '150', change_amount: '50', reference: 'bank-ref',
      cash_movement_id: 'movement-safe', customer_ledger_id: 'ledger-safe', metadata: { splitPayerId: 'payer-safe', source: 'cloud' } });
    const cache = await runtime.database.table(STORES.SYNC_CACHE).get('cloud_sale:cloud-sale-qa10');
    expect(cache.value.payments).toEqual(sale.payments);
  });

  it.each(['paymentMethod', 'payment_method'])('normalizes the %s alias in a single-sale snapshot and cache', async (methodKey) => {
    const fixture = makeFixture({ method: 'cash', payments: [{ [methodKey]: 'efectivo', total: '100', receivedAmount: '150', changeAmount: '50' }] });
    const { sale, payments } = fixture.responsePayload.children[0];
    const response = { sale, payments: payments.map(({ sale_id: _saleId, ...payment }) => payment) };
    await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ localSale: { id: sale.local_sale_id }, response });
    await salesCloudLocalRepository.applyCloudSalesPayload(response);
    const stored = await runtime.database.table(STORES.SALES).get(sale.local_sale_id);
    const cached = await runtime.database.table(STORES.SYNC_CACHE).get(`cloud_sale:${sale.id}`);
    expect(stored.payments).toEqual(cached.value.payments);
    expect(stored.payments[0]).toMatchObject({ method: 'cash', amount: '100', received_amount: '150', change_amount: '50', sale_id: sale.id });
  });
});

describe('Cloud allocated credit balance projection', () => {
  it('refreshes a committed sale on another device and ignores an older response', async () => {
    const original = { id: 'credit-local', total:'20',abono:'0',saldoPendiente:'20',
      sourceMode:'cloud_committed',cloudServerVersion:1,items:[{id:'original-item'}] };
    await runtime.database.table(STORES.SALES).put(original);
    const sale={id:'credit-cloud',local_sale_id:'credit-local',source_mode:'cloud_committed',status:'closed',
      credit_effect_status:'applied',total:20,amount_paid:0,balance_due:20,
      original_balance_due:20,current_balance_due:15,assigned_payments_total:5,
      credit_allocation_status:'reconciled',server_version:2};
    await salesCloudLocalRepository.applyCloudSalesPayload({sales:[sale]});
    expect(await runtime.database.table(STORES.SALES).get(original.id)).toMatchObject({
      total:'20',abono:'0',saldoPendiente:'15',originalBalanceDue:20,assignedPaymentsTotal:'5',
      items:original.items,cloudServerVersion:2
    });
    await salesCloudLocalRepository.applyCloudSalesPayload({sales:[{...sale,current_balance_due:20,server_version:1}]});
    await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({localSale:original,response:{sale:{...sale,server_version:1,current_balance_due:20}}});
    expect((await runtime.database.table(STORES.SALES).get(original.id)).saldoPendiente).toBe('15');
    expect((await runtime.database.table(STORES.SYNC_CACHE).get('cloud_sale:credit-cloud')).value.sale.current_balance_due).toBe(15);
  });
  it('retains an explicit unknown balance instead of substituting the original amount', async () => {
    await runtime.database.table(STORES.SALES).put({id:'unknown-local',total:'20',saldoPendiente:'20',sourceMode:'cloud_committed'});
    await salesCloudLocalRepository.applyCloudSalesPayload({sales:[{id:'unknown-cloud',local_sale_id:'unknown-local',
      source_mode:'cloud_committed',credit_effect_status:'applied',balance_due:20,
      current_balance_due:null,credit_allocation_status:'historical_unallocated',server_version:2}]});
    expect(await runtime.database.table(STORES.SALES).get('unknown-local')).toMatchObject({total:'20',saldoPendiente:null,creditAllocationStatus:'historical_unallocated'});
  });
});

it('keeps a historical Local sale under its original authority when Cloud projects the same ID', async () => {
  const local = { id: 'legacy-local', status: 'closed', total: '15.00' };
  const remote = { id: local.id, local_sale_id: local.id, status: 'cancelled',
    source_mode: 'cloud_committed', server_version: 9 };
  await runtime.database.table('sales').add(local);
  await salesCloudLocalRepository.applyCloudSalesPayload({ sale: remote });
  await expect(salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({ response: { sale: remote } }))
    .rejects.toThrow('CLOUD_SALE_LOCAL_AUTHORITY_CONFLICT');
  expect(await runtime.database.table('sales').get(local.id)).toEqual(local);
});

describe('Shadow compensation and claim boundary', () => {
  const licenseKey = 'synthetic-tenant';
  const saleId = 'shadow-local-sale';
  const originalKey = 'sales.shadow_upsert:shadow-local-sale:device-a';
  const eventKey = 'sales.shadow_cancel:shadow-local-sale';
  const actorHandle = { actorKey: 'staff:refunds', deviceRef: 'device-b', generation: 3, assertCurrent: vi.fn() };
  const original = {
    id: originalKey, idempotencyKey: originalKey, licenseKey, entityType: 'sale', operation: 'upsert_shadow',
    entityId: saleId, actorOwnershipStatus: 'bound', originActorKey: 'staff:seller', status: 'synced',
    payload: { idempotencyKey: originalKey, sale: {
      id: saleId, origin_actor_key: 'staff:seller', metadata: { originDeviceRef: 'device-a' }
    } },
    result: { success: true, sale: { id: saleId, source_mode: 'shadow', status: 'closed' } }
  };
  const projected = version => ({
    id: saleId, local_sale_id: saleId, source_mode: 'shadow',
    status: version === 1 ? 'closed' : 'cancelled', server_version: version
  });

  beforeEach(async () => {
    await runtime.database.table('sales').put({
      id: saleId, status: 'closed', sourceMode: 'shadow', cloudShadowIdempotencyKey: originalKey,
      cloudShadowOriginDeviceRef: 'device-a', cashOriginActorKey: 'staff:seller', total: '10.00',
      paymentMethod: 'card', items: [{ id: 'product-a', lineId: 'line-a', quantity: 1 }]
    });
    await runtime.database.table('sync_outbox').add(original);
  });

  const cancel = async () => {
    const { cancelSaleCore } = await import('../../sales/cancelSaleCore');
    return cancelSaleCore({
      saleId, licenseKey, cancellationActor: actorHandle, reason: 'Synthetic cancellation', restoreStock: true,
      shadowDependency: { sale_id: saleId, original_key: originalKey, original_hash: 'a'.repeat(32) }
    }, {
      db: runtime.database, STORES: { ...STORES, INVENTORY_EVENTS: 'inventory_events', CUSTOMERS: 'customers',
        CUSTOMER_LEDGER: 'customer_ledger', CAJAS: 'cajas' },
      generateId: () => 'cancel-txn', assertActorCurrent: actorHandle.assertCurrent,
      restoreStockFromCancellation: async () => {
        await runtime.database.table('menu').put({ id: 'product-a', stock: 1 });
        return { restored: [{ id: 'product-a', type: 'product', restoredQuantity: 1 }] };
      },
      Logger: { error: vi.fn() }
    });
  };

  it('persists Local compensation atomically and fences stale ACKs and snapshots', async () => {
    expect(await cancel()).toMatchObject({ success: true, code: 'CANCELLED' });
    expect(await cancel()).toMatchObject({ success: true, code: 'ALREADY_CANCELLED' });
    const outbox = runtime.database.table('sync_outbox');
    const event = await outbox.get(eventKey);
    expect(event).toMatchObject({ status: 'pending', originActorKey: 'staff:refunds', originActorGeneration: 3,
      payload: { original_key: originalKey, device_ref: 'device-b', receipt: { id: `cancel:${saleId}` } } });
    expect(await runtime.database.table('inventory_events').count()).toBe(1);
    const receipt = { success: true, event_key: eventKey, sale: projected(2) };
    const context = { actorHandle, permission: 'refunds' };
    await outbox.update(eventKey, { status: 'processing', claimToken: 'new-claim' });
    expect(await salesCloudLocalRepository.completeShadowClaim({ ...event, claimToken: 'old-claim' }, receipt, context)).toBe(false);
    await salesCloudLocalRepository.applyCloudSalesPayload({ sale: projected(1) }, { actorHandle });
    expect(await runtime.database.table('sales').get(saleId)).toMatchObject({
      status: 'cancelled', cloudShadowCancellationStatus: 'pending', cancellationId: `cancel:${saleId}`
    });
    expect(await salesCloudLocalRepository.completeShadowClaim({ ...event, claimToken: 'new-claim' }, receipt, context)).toBe(true);
    await salesCloudLocalRepository.applyCloudSalesPayload({ sale: projected(1) }, { actorHandle });
    expect((await runtime.database.table('sync_cache').get(`cloud_sale:${saleId}`)).value.sale.status).toBe('cancelled');
    expect(await outbox.get(eventKey)).toMatchObject({ status: 'synced', result: receipt, payload: event.payload });
  });

  it('holds an indeterminate original and rolls back stock when the compensation cannot be saved', async () => {
    const outbox = runtime.database.table('sync_outbox');
    await outbox.update(originalKey, { status: 'processing', claimToken: 'claim-a', result: null });
    expect(await cancel()).toMatchObject({ success: false, code: 'SHADOW_CANCELLATION_REQUIRES_RECONCILIATION' });
    await outbox.put(original);
    await outbox.add({ id: eventKey });
    expect(await cancel()).toMatchObject({ success: false });
    expect((await runtime.database.table('sales').get(saleId)).status).toBe('closed');
    expect(await runtime.database.table('inventory_events').count()).toBe(0);
    expect(await runtime.database.table('transaction_log').count()).toBe(0);
    expect(await runtime.database.table('menu').get('product-a')).toBeUndefined();
  });
});
