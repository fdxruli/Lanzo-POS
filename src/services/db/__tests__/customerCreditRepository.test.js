import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { customerCreditRepository } from '../customerCreditRepository';
import { db, STORES } from '../dexie';
import { customerCreditRepository as paymentFacade } from '../../customerCredit/customerCreditRepository';
import * as confirmation from '../../customerCredit/localPaymentConfirmation';
import { customerCreditLocalRepository } from '../../customerCredit/customerCreditLocalRepository';
import { getActiveTenantDatabase } from '../tenantRuntimeRouter';
import { reportingService } from '../reporting';
import { moveCancelledSaleToTrash, permanentlyDeleteCancelledSales } from '../../salesService';
import { restoreDeletedSaleCore } from '../../sales/restoreDeletedSaleCore';
import { summarizeLocalDashboardFinance } from '../../sales/dashboardFinancialSummary';
import { salesCloudLocalRepository } from '../../salesCloud/salesCloudLocalRepository';
import { cancelSaleCore } from '../../sales/cancelSaleCore';
import { processSaleCore } from '../../sales/processSaleCore';
import { salesRepository } from '../sales';
import { calculatePricingDetails } from '../../pricingLogic';
import { salesCloudCashierService } from '../../salesCloud/salesCloudCashierService';
import { salesCloudShadowService } from '../../salesCloud/salesCloudShadowService';
import { readCancellationFinancialEvidence, reconcileCancellationCashRefundEvidence } from '../../sales/cancellationEvidence';
import { OUTBOX_STATUS, POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../../sync/syncConstants';
import { closeTestTenantRuntime, openTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';

const roundCurrency = (value) => Number(Number(value || 0).toFixed(2));
const createSaleDependencies = () => ({
  loadData: (store, id) => db.table(store).get(id),
  loadMultipleData: (store, ids) => db.table(store).bulkGet(ids),
  saveData: (store, value) => db.table(store).put(value),
  STORES,
  queryBatchesByProductIdAndActive: async (productId, isActive) => (
    (await db.table(STORES.PRODUCT_BATCHES).where('productId').equals(productId).toArray())
      .filter((batch) => batch.isActive === isActive)
  ),
  queryByIndex: (store, index, value) => db.table(store).where(index).equals(value).toArray(),
  executeSaleTransactionSafe: (sale, deductions) => salesRepository.executeSaleTransaction(sale, deductions),
  useStatsStore: { getState: () => ({ updateStatsForNewSale: vi.fn(async () => true) }) },
  roundCurrency,
  sendReceiptWhatsApp: vi.fn(async () => ({ status: 'not_requested' })),
  calculatePricingDetails,
  Logger: { time: vi.fn(), timeEnd: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }
});

describe('customerCreditRepository.processPayment', () => {
  beforeEach(async () => {
    await openTestTenantRuntime();
    await db.table(STORES.CUSTOMER_LEDGER).clear();
    await db.table(STORES.MOVIMIENTOS_CAJA).clear();
    await db.table(STORES.CAJAS).clear();
    await db.table(STORES.SALES).clear();
    await db.table(STORES.CUSTOMERS).clear();
  });

  afterEach(() => closeTestTenantRuntime());

  it('reconciles cancellation refunds through Dexie writers for cash and card', async () => {
    const cancelledAt = '2027-01-01T12:00:00.000Z';
    const cashSale = {
      id: 'dexie-cash-sale', status: 'closed', timestamp: '2027-01-01T10:00:00.000Z', total: '40',
      paymentMethod: 'cash', amountPaid: '40', items: [],
      payments: [{ id: 'cash-tender-1', method: 'cash', amount: '40' }]
    };
    const cardSale = {
      id: 'dexie-card-sale', status: 'closed', timestamp: '2027-01-01T10:00:00.000Z', total: '20',
      paymentMethod: 'card', amountPaid: '20', items: [],
      payments: [{ id: 'card-tender-1', method: 'card', amount: '20' }]
    };
    const session = { id: 'cash-refund-session', estado: 'abierta', entradas_efectivo: '0', salidas_efectivo: '0' };
    await db.table(STORES.CAJAS).put(session);
    await db.table(STORES.SALES).bulkPut([cashSale, cardSale]);

    let nextLogId = 0;
    const deps = { db, STORES, assertActorCurrent() {}, generateId: () => `fixture-log-${++nextLogId}`,
      now: () => cancelledAt, Logger: { error: vi.fn() } };
    const cashResult = await cancelSaleCore({ saleId: cashSale.id, refunds: [{ method: 'cash', amount: '10' }], cashSession: session }, deps);
    const cardResult = await cancelSaleCore({ saleId: cardSale.id, refunds: [{ method: 'card', amount: '20' }] }, deps);
    expect(cashResult.success).toBe(true);
    expect(cardResult.success).toBe(true);

    const cancelledCash = await db.table(STORES.SALES).get(cashSale.id);
    const cancelledCard = await db.table(STORES.SALES).get(cardSale.id);
    const movements = await db.table(STORES.MOVIMIENTOS_CAJA).toArray();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      tipo: 'salida', source: 'sale_cancellation', monto: '10', fecha: cancelledAt,
      cash_session_id: session.id, saleId: cashSale.id, cancellationId: cancelledCash.cancellationId,
      referenceType: 'sale', referenceId: cashSale.id
    });
    expect(cashResult).toMatchObject({ success: true, refunds: [{ method: 'cash', amount: '10' }] });
    expect(readCancellationFinancialEvidence(cancelledCash).complete).toBe(true);
    expect(reconcileCancellationCashRefundEvidence(cancelledCash, movements)).toMatchObject({ complete: true });
    expect(readCancellationFinancialEvidence(cancelledCard).complete).toBe(true);
    expect(reconcileCancellationCashRefundEvidence(cancelledCard, movements)).toMatchObject({ complete: true, movementIds: [] });

    const report = await reportingService.getDashboardReport({ incluirCanceladas: true, incluirProductos: false });
    expect(report.cashReversalMovements.map((movement) => movement.id)).toContain(movements[0].id);
    expect(summarizeLocalDashboardFinance({ ...report, currentDebt: 0 }).collected)
      .toMatchObject({ value: 30, status: 'complete' });
  });

  it('does not drop an undated payment from a bounded report without warning', async () => {
    const payment = { id: 'payment-without-date', type: 'PAYMENT', amount: '-10.00', paymentMethod: 'card' };
    await db.table(STORES.CUSTOMER_LEDGER).put(payment);
    const report = await reportingService.getDashboardReport({
      rangoFechas: { start: '2027-01-01T00:00:00.000Z', end: '2027-01-01T23:59:59.999Z' },
      incluirCanceladas: true, incluirProductos: false
    });
    expect(report.customerLedger.map((row) => row.id)).toContain(payment.id);
    expect(summarizeLocalDashboardFinance({ ...report, currentDebt: 0, range: report.meta.rangoFechas }).collected)
      .toMatchObject({ value: null, status: 'incomplete' });
  });

  it('preserves a ledger row with contradictory type aliases and marks collections incomplete', async () => {
    const payment = { id: 'payment-type-conflict', type: 'PAYMENT', tipo: 'CHARGE', amount: '-10.00',
      paymentMethod: 'card', timestamp: '2027-01-01T12:00:00.000Z' };
    await db.table(STORES.CUSTOMER_LEDGER).put(payment);
    const report = await reportingService.getDashboardReport({
      rangoFechas: { start: '2027-01-01T00:00:00.000Z', end: '2027-01-01T23:59:59.999Z' },
      incluirCanceladas: true, incluirProductos: false
    });
    expect(report.customerLedger.map((row) => row.id)).toContain(payment.id);
    expect(summarizeLocalDashboardFinance({ ...report, currentDebt: 0, range: report.meta.rangoFechas }).collected)
      .toMatchObject({ value: null, status: 'incomplete' });
  });

  it('keeps a real later credit payment and its cancellation refund in their respective periods', async () => {
    const saleAt = new Date(Date.now() - 86_400_000).toISOString();
    const cancelledAt = new Date(Date.now() + 2_000).toISOString();
    const customerId = 'credit-period-customer';
    await db.table(STORES.CUSTOMERS).put({ id: customerId, name: 'Cliente fixture', debt: '0', debtCents: 0 });
    await db.table(STORES.MENU).put({ id: 'credit-period-product', name: 'Producto de crédito', price: '40', cost: '20',
      isActive: true, trackStock: false });
    const cashierDecision = vi.spyOn(salesCloudCashierService, 'shouldUseCloudCashierSale')
      .mockResolvedValue({ useCloud: false, reason: 'free_local_test' });
    const cloudShadow = vi.spyOn(salesCloudShadowService, 'syncSaleShadowAfterLocalCommit')
      .mockResolvedValue({ success: true });
    let saleResult;
    try {
      saleResult = await processSaleCore({
        order: [{ id: 'credit-period-product', name: 'Producto de crédito', quantity: 1, price: '40' }],
        paymentData: { customerId, paymentMethod: 'fiado', initialPaymentMethod: 'transfer', amountPaid: '10',
          saldoPendiente: '30', sendReceipt: false },
        total: '40', allProducts: await db.table(STORES.MENU).toArray(),
        features: { hasRecipes: false, hasKDS: false, hasLabFields: false }, companyName: 'QA Credit',
        tempPrescriptionData: null, saleTimestamp: saleAt
      }, createSaleDependencies());
    } finally {
      cashierDecision.mockRestore();
      cloudShadow.mockRestore();
    }
    expect(saleResult).toMatchObject({ success: true, financialResult: { sourceMode: 'local_committed' } });
    const saleId = saleResult.saleId;
    const sale = await db.table(STORES.SALES).get(saleId);
    expect(sale).toMatchObject({ paymentMethod: 'fiado', total: '40', abono: '10', saldoPendiente: '30' });
    expect(await db.table(STORES.CUSTOMER_LEDGER).toArray()).toContainEqual(expect.objectContaining({
      type: 'CHARGE', amount: '30', reference: saleId
    }));

    const payment = await customerCreditRepository.processPayment(customerId, '30', 'tarjeta', null,
      'Liquidación posterior', [{ saleId, amountApplied: '30' }]);
    expect(payment.success).toBe(true);
    const cancelled = await cancelSaleCore({ saleId, refunds: [
      { method: 'transfer', amount: '10' }, { method: 'card', amount: '30' }
    ] }, {
      db, STORES, assertActorCurrent() {}, generateId: () => 'credit-period-cancel-log', now: () => cancelledAt,
      Logger: { error: vi.fn() }
    });
    expect(cancelled.success).toBe(true);
    const cancelledSale = await db.table(STORES.SALES).get(saleId);
    const ledger = await db.table(STORES.CUSTOMER_LEDGER).toArray();
    expect(cancelledSale.paymentCollections).toEqual([expect.objectContaining({
      paymentId: payment.ledgerId, method: 'tarjeta', amount: '30'
    })]);
    expect(ledger.find((row) => row.type === 'CANCEL_CHARGE')).toBeUndefined();

    const refundPeriod = {
      start: new Date(new Date(cancelledAt).setHours(0, 0, 0, 0)).toISOString(),
      end: new Date(new Date(cancelledAt).setHours(23, 59, 59, 999)).toISOString()
    };
    const summary = summarizeLocalDashboardFinance({ cancelledSales: [cancelledSale], customerLedger: ledger,
      currentDebt: 0, range: refundPeriod });
    // The cancellation-period result is negative by the $10 initial payment
    // made in the previous period; the full-span result conserves $10 + $30 - $40.
    expect(summary.collected).toMatchObject({ value: -10, status: 'complete' });
    const fullSpan = summarizeLocalDashboardFinance({ cancelledSales: [cancelledSale], customerLedger: ledger,
      currentDebt: 0, range: { start: saleAt, end: cancelledAt } });
    expect(fullSpan.collected).toMatchObject({ value: 0, status: 'complete' });
    const report = await reportingService.getDashboardReport({ rangoFechas: refundPeriod, incluirCanceladas: true,
      incluirProductos: false, incluirClientes: true });
    expect(report.hasUnresolvedCreditCancellation).toBe(false);
  });

  it('loads the full Cloud credit ledger and cash refund when the sale and cancellation are outside the payment period', async () => {
    const saleId = 'cloud-credit-cross-period';
    const cancellationId = 'cloud-credit-cross-period-cancel';
    const refundAt = '2026-11-08T11:30:00.000Z';
    const cancelledAt = '2026-11-12T12:00:00.000Z';
    const sale = {
      id: saleId, cloudSaleId: 'cloud-sale-cross-period', sourceMode: 'cloud_committed',
      status: 'cancelled', timestamp: '2026-11-07T10:00:00.000Z', cancelledAt, cancellationId,
      total: '40', amountPaid: '10', abono: '10', paymentMethod: 'credit',
      payments: [{ id: 'cloud-initial-tender', method: 'cash', amount: '10' }],
      paymentCollections: [{ id: 'cloud-cross-period-payment:cloud-credit-cross-period',
        paymentId: 'cloud-cross-period-payment', method: 'cash', amount: '30',
        timestamp: '2026-11-08T10:00:00.000Z', cashSessionId: 'original-session',
        cashMovementId: 'original-cash-in' }],
      cancellationFinancials: { version: 1, cancellationId, cancelledAt,
        refundTotal: '0', cashRefundTotal: '0', refunds: [] }
    };
    const charge = { id: 'cloud-cross-period-charge', type: 'CHARGE', amount: '40',
      referenceType: 'sale', referenceId: saleId, saleId, timestamp: sale.timestamp,
      metadata: { source: 'pos_create_cloud_sale_credit' } };
    const initialPayment = { id: 'cloud-cross-period-initial-payment', type: 'PAYMENT', amount: '-10',
      paymentMethod: 'cash', referenceType: 'sale', referenceId: saleId, saleId, timestamp: sale.timestamp,
      allocationPayload: [{ saleId, chargeLedgerId: charge.id, amount: '10' }],
      metadata: { source: 'pos_create_cloud_sale_credit', initial_payment_amount: '10' } };
    const laterPayment = { id: 'cloud-cross-period-payment', type: 'PAYMENT', amount: '-30',
      paymentMethod: 'cash', referenceType: 'customer', referenceId: 'customer-cross-period',
      timestamp: '2026-11-08T10:00:00.000Z',
      allocation_payload: [{ sale_id: saleId, amount_applied: '30' }],
      metadata: { source: 'pos_record_customer_payment', sale_allocation_version: 1,
        sale_allocation_status: 'applied' } };
    const laterRefund = { id: 'cloud-cross-period-refund', type: 'CANCEL_PAYMENT', amount: '30',
      paymentMethod: 'cash', referenceType: 'credit_allocation_refund_v1', referenceId: laterPayment.id,
      saleId, timestamp: refundAt, cashSessionId: 'refund-session', cashMovementId: 'cloud-cross-period-refund-movement',
      metadata: { reversal: true, original_cash_session_id: 'original-session', original_cash_movement_id: 'original-cash-in' } };
    const initialReversal = { id: 'cloud-cross-period-initial-reversal', type: 'CANCEL_PAYMENT', amount: '10',
      paymentMethod: 'cash', referenceType: 'sale_cancellation', referenceId: cancellationId, saleId,
      timestamp: cancelledAt, allocationPayload: [{ reversal_of: initialPayment.id, amount: '10' }],
      metadata: { reversal: true, reversal_of: initialPayment.id, sale_cancellation_id: cancellationId,
        original_sale_id: saleId } };
    const chargeReversal = { id: 'cloud-cross-period-charge-reversal', type: 'CANCEL_CHARGE', amount: '-40',
      referenceType: 'sale_cancellation', referenceId: cancellationId, saleId,
      timestamp: cancelledAt, allocationPayload: [{ reversal_of: charge.id, amount: '-40' }],
      metadata: { source: 'pos_create_cloud_sale_credit', reversal: true, reversal_of: charge.id,
        sale_cancellation_id: cancellationId, original_sale_id: saleId } };
    const cashRefund = { id: laterRefund.cashMovementId, tipo: 'salida', monto: '30', fecha: refundAt,
      source: 'credit_allocation_refund', referenceType: 'customer_ledger', referenceId: laterRefund.id,
      customerLedgerId: laterRefund.id, cashSessionId: laterRefund.cashSessionId,
      metadata: { original_sale_id: saleId } };
    await db.table(STORES.SALES).put(sale);
    await db.table(STORES.CUSTOMER_LEDGER).bulkPut([
      charge, initialPayment, laterPayment, laterRefund, initialReversal, chargeReversal
    ]);
    await db.table(STORES.MOVIMIENTOS_CAJA).put(cashRefund);

    const report = await reportingService.getDashboardReport({
      rangoFechas: { start: '2026-11-08T00:00:00.000Z', end: '2026-11-08T23:59:59.999Z' },
      incluirCanceladas: true, incluirProductos: false
    });
    expect(report.cancelledSales.map(row => row.id)).toContain(saleId);
    expect(report.customerLedger.map(row => row.id)).toEqual(expect.arrayContaining([
      charge.id, initialPayment.id, laterPayment.id, laterRefund.id, initialReversal.id, chargeReversal.id
    ]));
    expect(report.cashReversalMovements.map(row => row.id)).toContain(cashRefund.id);
    expect(summarizeLocalDashboardFinance({ ...report, currentDebt: 0, range: report.meta.rangoFechas }).collected)
      .toMatchObject({ value: 0, status: 'complete' });

    const missingMovementReport = { ...report, cashReversalMovements: [] };
    expect(summarizeLocalDashboardFinance({ ...missingMovementReport, currentDebt: 0,
      range: report.meta.rangoFechas }).collected)
      .toMatchObject({ value: null, status: 'incomplete' });
  });

  it('rechaza abono en efectivo sin cajaId y no modifica deuda ni ledger', async () => {
    await db.table(STORES.CUSTOMERS).put({
      id: 'cust-1',
      name: 'Cliente Test',
      debt: '100',
      debtCents: 10000,
      createdAt: '2026-06-16T10:00:00.000Z',
      updatedAt: '2026-06-16T10:00:00.000Z'
    });

    await expect(
      customerCreditRepository.processPayment('cust-1', 30, 'efectivo')
    ).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: 'CAJA_REQUIRED: No se puede registrar un abono en efectivo sin caja abierta.'
    });

    const customer = await db.table(STORES.CUSTOMERS).get('cust-1');
    expect(customer.debt).toBe('100');
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
  });

  it('rechaza abono en cash si la caja existe pero esta cerrada', async () => {
    await db.table(STORES.CUSTOMERS).put({
      id: 'cust-1',
      name: 'Cliente Test',
      debt: '100',
      debtCents: 10000,
      createdAt: '2026-06-16T10:00:00.000Z',
      updatedAt: '2026-06-16T10:00:00.000Z'
    });

    await db.table(STORES.CAJAS).put({
      id: 'caja-1',
      estado: 'cerrada',
      entradas_efectivo: '0',
      salidas_efectivo: '0',
      fecha_apertura: '2026-06-16T09:00:00.000Z'
    });

    await expect(
      customerCreditRepository.processPayment('cust-1', 30, 'cash', 'caja-1')
    ).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: 'CAJA_REQUIRED: No se puede registrar un abono en efectivo sin caja abierta.'
    });

    const customer = await db.table(STORES.CUSTOMERS).get('cust-1');
    expect(customer.debt).toBe('100');
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
  });

  it('registra un abono con caja dentro de la misma transaccion', async () => {
    await db.table(STORES.CUSTOMERS).put({
      id: 'cust-1',
      name: 'Cliente Test',
      debt: '100',
      debtCents: 10000,
      createdAt: '2026-06-16T10:00:00.000Z',
      updatedAt: '2026-06-16T10:00:00.000Z'
    });

    await db.table(STORES.CAJAS).put({
      id: 'caja-1',
      estado: 'abierta',
      entradas_efectivo: '0',
      salidas_efectivo: '0',
      fecha_apertura: '2026-06-16T09:00:00.000Z'
    });

    await db.table(STORES.SALES).put({
      id: 'sale-1',
      customerId: 'cust-1',
      paymentMethod: 'fiado',
      saldoPendiente: 100,
      total: 100,
      abono: 0,
      timestamp: '2026-06-16T09:30:00.000Z'
    });

    const result = await customerCreditRepository.processPayment(
      'cust-1',
      30,
      'efectivo',
      'caja-1',
      'Abono de cliente: Cliente Test'
    );

    expect(result).toMatchObject({ success: true, newDebt: '70' });

    const customer = await db.table(STORES.CUSTOMERS).get('cust-1');
    expect(customer.debt).toBe('70');
    expect(customer.debtCents).toBe(7000);

    const sale = await db.table(STORES.SALES).get('sale-1');
    expect(sale.saldoPendiente).toBe(70);
    expect(sale.creditStatus).toBe('PARCIAL');
    expect(sale.paymentCollections).toEqual([expect.objectContaining({
      paymentId: expect.any(String),
      method: 'efectivo',
      amount: '30',
      cashSessionId: 'caja-1',
      cashMovementId: expect.any(String)
    })]);

    const ledgerEntries = await db.table(STORES.CUSTOMER_LEDGER).toArray();
    expect(ledgerEntries).toHaveLength(1);
    expect(ledgerEntries[0]).toMatchObject({
      customerId: 'cust-1',
      type: 'PAYMENT',
      amount: '-30',
      paymentMethod: 'efectivo',
      allocations: [{ saleId: 'sale-1', amountApplied: '30' }],
      cashSessionId: 'caja-1',
      cashMovementId: expect.any(String)
    });

    const caja = await db.table(STORES.CAJAS).get('caja-1');
    expect(caja.entradas_efectivo).toBe('30');

    const movements = await db.table(STORES.MOVIMIENTOS_CAJA).toArray();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      caja_id: 'caja-1',
      cash_session_id: 'caja-1',
      tipo: 'entrada',
      monto: '30',
      concepto: 'Abono de cliente: Cliente Test'
    });
    expect(ledgerEntries[0].cashMovementId).toBe(movements[0].id);
  });

  it('conserva el medio no efectivo de un abono fiado sin crear una entrada de caja', async () => {
    await db.table(STORES.CUSTOMERS).put({ id: 'cust-1', name: 'Cliente Test', debt: '50', debtCents: 5000 });
    await db.table(STORES.SALES).put({
      id: 'sale-1', customerId: 'cust-1', paymentMethod: 'fiado', saldoPendiente: 50, total: 50, abono: 0
    });

    await customerCreditRepository.processPayment(
      'cust-1', 20, 'tarjeta', null, 'Abono con tarjeta', [{ saleId: 'sale-1', amountApplied: '20' }]
    );

    const sale = await db.table(STORES.SALES).get('sale-1');
    const [ledger] = await db.table(STORES.CUSTOMER_LEDGER).toArray();
    expect(sale.paymentCollections).toEqual([expect.objectContaining({ method: 'tarjeta', amount: '20', cashSessionId: null, cashMovementId: null })]);
    expect(ledger).toMatchObject({ paymentMethod: 'tarjeta', allocations: [{ saleId: 'sale-1', amountApplied: '20' }] });
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
  });

  it.each([
    ['saldo obsoleto', [{ saleId: 'sale-1', amountApplied: '11' }]],
    ['nota repetida', [{ saleId: 'sale-1', amountApplied: '5' }, { saleId: 'sale-1', amountApplied: '5' }]],
    ['otro cliente', [{ saleId: 'sale-2', amountApplied: '10' }]],
    ['nota cancelada', [{ saleId: 'sale-3', amountApplied: '10' }]],
    ['nota Cloud', [{ saleId: 'sale-4', amountApplied: '10' }]],
    ['precisión inválida', [{ saleId: 'sale-1', amountApplied: '1.005' }]]
  ])('rechaza %s antes de registrar efectos', async (_case, allocations) => {
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '20' });
    const note = { customerId: 'cust-1', paymentMethod: 'fiado', saldoPendiente: 10, status: 'closed' };
    await db.table(STORES.SALES).bulkAdd([
      { ...note, id: 'sale-1' },
      { ...note, id: 'sale-2', customerId: 'cust-2' },
      { ...note, id: 'sale-3', status: 'cancelled' },
      { ...note, id: 'sale-4', sourceMode: 'cloud_committed' }
    ]);
    await expect(customerCreditRepository.processPayment('cust-1', 15, 'tarjeta', null, '', allocations))
      .rejects.toThrow('CUSTOMER_PAYMENT_INVALID_ALLOCATION');
    expect((await db.table(STORES.CUSTOMERS).get('cust-1')).debt).toBe('20');
    expect((await db.table(STORES.SALES).get('sale-1')).saldoPendiente).toBe(10);
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
  });

  it('reutiliza el recibo del mismo abono Local y rechaza cambios bajo su identidad', async () => {
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '50' });
    await db.table(STORES.SALES).add({
      id: 'note-1', customerId: 'cust-1', paymentMethod: 'fiado', saldoPendiente: 50, status: 'closed'
    });
    const request = { requestId: 'synthetic-payment-request' };
    const pay = amount => customerCreditRepository.processPayment('cust-1', amount, 'tarjeta', null, '', null, null, request);
    const first = await pay(10);
    expect(await pay(10)).toEqual({ ...first, duplicate: true });
    await expect(pay(20)).rejects.toThrow('CUSTOMER_PAYMENT_REQUEST_CONFLICT');
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(1);
    expect((await db.table(STORES.SALES).get('note-1')).saldoPendiente).toBe(40);
  });

  it('libera solo una confirmación con ledger duradero y normaliza la marca tras reabrir Dexie', async () => {
    const actor = actorKey => ({ actorKey, deviceRef: 'device-test', assertCurrent() {} });
    const scope = await confirmation.getLocalPaymentScope(actor('admin:original'));
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '50' });
    await db.table(STORES.SALES).add({
      id: 'note-1', customerId: 'cust-1', paymentMethod: 'fiado', saldoPendiente: 50, status: 'closed'
    });
    await db.table(STORES.CAJAS).add({ id: 'cash-1', estado: 'abierta', entradas_efectivo: '0' });
    const payload = {
      customerId: 'cust-1', amount: '10', paymentMethod: 'efectivo', cashSessionId: 'cash-1',
      note: 'Original', allocations: [{ saleId: 'note-1', amountApplied: '10' }]
    };
    const first = await paymentFacade.processPayment(
      payload.customerId, payload.amount, payload.paymentMethod, payload.cashSessionId,
      payload.note, payload.allocations, { scope }
    );
    expect(first).toMatchObject({ success: true, newDebt: '40', confirmationCleared: true });
    const marker = {
      key: 'local-payment-confirmation:v1:cust-1', owner: scope.owner,
      requestId: first.requestId, payload
    };
    // Model a tab closing after the ledger commit but before the marker cleanup.
    await db.table(STORES.SYNC_CACHE).put(marker);
    const database = getActiveTenantDatabase();
    database.close();
    await database.open();
    const replacement = await confirmation.getLocalPaymentScope(actor('admin:replacement'));
    await expect(confirmation.getLocalPaymentConfirmation(replacement, 'cust-1'))
      .resolves.toEqual({ blocked: true, canRecover: false });
    await expect(confirmation.recoverLocalPayment(replacement, 'cust-1', first.requestId))
      .resolves.toMatchObject({ success: false });
    await expect(confirmation.acknowledgeLocalPayment(replacement, 'cust-1', first.requestId))
      .resolves.toBe(false);
    const reopened = await confirmation.getLocalPaymentScope(actor('admin:original'));
    await expect(confirmation.listLocalPaymentConfirmations(reopened)).resolves.toEqual([]);
    await expect(confirmation.getLocalPaymentConfirmation(reopened, 'cust-1')).resolves.toBeNull();
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(1);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(1);
    expect(await db.table(STORES.CAJAS).get('cash-1')).toMatchObject({ entradas_efectivo: '10' });
    expect(await db.table(STORES.SALES).get('note-1')).toMatchObject({
      saldoPendiente: 40, paymentCollections: [expect.objectContaining({ paymentId: first.ledgerId })]
    });
    const next = await confirmation.confirmLocalPayment(reopened, payload);
    expect(next).toMatchObject({ success: true, newDebt: '30', confirmationCleared: true });
    expect(next.requestId).not.toBe(first.requestId);
    expect((await db.table(STORES.CUSTOMERS).get('cust-1')).debt).toBe('30');
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(2);
  });

  it('conserva el intento incierto y bloquea otro pago ajeno al actor o dispositivo', async () => {
    const actor = (actorKey, deviceRef) => ({ actorKey, deviceRef, assertCurrent() {} });
    const scope = await confirmation.getLocalPaymentScope(actor('admin:original', 'device-a'));
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', name: 'Cliente Test', debt: '50' });
    await db.table(STORES.SALES).add({
      id: 'note-1', customerId: 'cust-1', paymentMethod: 'fiado', saldoPendiente: 50, status: 'closed'
    });
    await db.table(STORES.CAJAS).add({ id: 'cash-1', estado: 'abierta', entradas_efectivo: '0' });
    const payload = {
      customerId: 'cust-1', amount: '10', paymentMethod: 'efectivo', cashSessionId: 'cash-1',
      note: 'Original', allocations: [{ saleId: 'note-1', amountApplied: '10' }]
    };
    const processPayment = vi.spyOn(customerCreditLocalRepository, 'processPayment')
      .mockRejectedValue(new Error('resultado de pago incierto'));

    await expect(confirmation.confirmLocalPayment(scope, payload)).resolves.toMatchObject({
      success: false, code: 'CUSTOMER_PAYMENT_RESULT_PENDING'
    });
    const marker = await db.table(STORES.SYNC_CACHE).get('local-payment-confirmation:v1:cust-1');
    expect(marker?.requestId).toBeTruthy();
    const otherActor = await confirmation.getLocalPaymentScope(actor('admin:replacement', 'device-a'));
    const otherDevice = await confirmation.getLocalPaymentScope(actor('admin:original', 'device-b'));
    await expect(confirmation.getLocalPaymentConfirmation(otherActor, 'cust-1'))
      .resolves.toEqual({ blocked: true, canRecover: false });
    await expect(confirmation.acknowledgeLocalPayment(otherActor, 'cust-1', marker.requestId)).resolves.toBe(false);
    await expect(confirmation.getLocalPaymentConfirmation(otherDevice, 'cust-1'))
      .resolves.toEqual({ blocked: true, canRecover: false });
    await expect(confirmation.confirmLocalPayment(scope, payload)).resolves.toMatchObject({
      success: false, code: 'CUSTOMER_PAYMENT_RESULT_PENDING'
    });
    expect(processPayment).toHaveBeenCalledOnce();
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
    expect((await db.table(STORES.CAJAS).get('cash-1')).entradas_efectivo).toBe('0');
    processPayment.mockRestore();
  });

  it.each([true, false])('concilia la carrera de abono y cancelación (abono primero: %s)', async paymentFirst => {
    const scope = await confirmation.getLocalPaymentScope({
      actorKey: 'admin:test', deviceRef: 'device-test', assertCurrent() {}
    });
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '50' });
    await db.table(STORES.SALES).add({
      id: 'note-1', customerId: 'cust-1', paymentMethod: 'fiado',
      total: 50, saldoPendiente: 50, status: 'closed', items: []
    });
    await db.table(STORES.CAJAS).add({ id: 'cash-1', estado: 'abierta', entradas_efectivo: '0' });
    const pay = () => confirmation.confirmLocalPayment(scope, {
      customerId: 'cust-1', amount: '10', paymentMethod: 'efectivo', cashSessionId: 'cash-1',
      note: '', allocations: [{ saleId: 'note-1', amountApplied: '10' }]
    });
    const cancel = () => cancelSaleCore({ saleId: 'note-1', reason: 'Fixture' }, {
      db, STORES, assertActorCurrent() {}, generateId: () => 'cancel-log', Logger: {}
    });
    // Queue cancellation at the first financial write for the payment-first
    // order. The hooks execute under Dexie's overlapping write locks.
    let cancelFlight;
    const sales = db.table(STORES.SALES);
    const hook = () => { cancelFlight = Dexie.ignoreTransaction(cancel); };
    if (paymentFirst) sales.hook('updating').subscribe(hook);
    else cancelFlight = cancel();
    const paid = await pay();
    if (paymentFirst) sales.hook('updating').unsubscribe(hook);
    expect(await cancelFlight).toMatchObject({ success: true });
    expect(paid.success).toBe(paymentFirst);
    expect(await db.table(STORES.CUSTOMERS).get('cust-1')).toMatchObject({ debt: '0' });
    const note = await sales.get('note-1');
    expect(note).toMatchObject({ status: 'cancelled', saldoPendiente: 0 });
    const ledger = await db.table(STORES.CUSTOMER_LEDGER).toArray();
    expect(ledger.find(row => row.type === 'CANCEL_CHARGE')?.amount).toBe(paymentFirst ? '-40' : '-50');
    const movements = await db.table(STORES.MOVIMIENTOS_CAJA).toArray();
    expect(movements).toHaveLength(paymentFirst ? 1 : 0);
    if (paymentFirst) {
      expect(ledger.find(row => row.type === 'PAYMENT')).toMatchObject({
        cashMovementId: movements[0].id, allocations: [expect.objectContaining({ saleId: 'note-1', amountApplied: '10' })]
      });
    } else {
      const pending = await confirmation.getLocalPaymentConfirmation(scope, 'cust-1');
      await expect(confirmation.recoverLocalPayment(scope, 'cust-1', pending.intentId))
        .resolves.toMatchObject({ applied: false });
    }
  });

  it.each(['local', 'shadow', 'cloud_committed'])(
    'preserva la cobertura económica de la cancelación %s al archivar y restaurar',
    async sourceMode => {
      const timestamp = '2026-12-01T12:00:00.000Z';
      const cancelledAt = '2026-12-01T13:00:00.000Z';
      const cloud = sourceMode === 'cloud_committed';
      const sale = {
        id: 'reported-sale', status: cloud ? 'closed' : 'cancelled', timestamp, sourceMode, total: 50,
        ...(cloud ? { cloudSaleId: 'cloud-reported', cloudServerVersion: 1 } : {
          cancelledAt, cancellationFinancials: { version: 1, refundTotal: '10', cashRefundMovementId: 'refund-1' }
        }),
        ...(sourceMode === 'shadow' ? {
          cloudShadowCancellationEventKey: 'original-shadow-key', cloudShadowCancellationStatus: 'synced'
        } : {})
      };
      const actorHandle = { assertCurrent() {} };
      await db.table(STORES.SALES).bulkPut([sale, { id: 'completed-sale', status: 'closed', timestamp, total: 25 }]);
      if (cloud) {
        await salesCloudLocalRepository.applyCloudSalesPayload({ sale: {
          id: 'cloud-reported', local_sale_id: sale.id, status: 'cancelled', source_mode: sourceMode,
          server_version: 2, cancelled_at: cancelledAt, cancellation_id: 'cloud-cancellation'
        } }, { actorHandle });
      } else {
        await db.table(STORES.MOVIMIENTOS_CAJA).put({
          id: 'refund-1', type: 'sale_refund', monto: '10', fecha: cancelledAt, referenceId: sale.id
        });
      }
      const report = async () => {
        const snapshot = await reportingService.getDashboardReport({
          rangoFechas: { start: '2026-12-01', end: '2026-12-02' }, incluirCanceladas: true
        });
        return {
          cancelled: snapshot.cancelledSales.map(({ id, total, cancellationId, cancellationFinancials }) =>
            ({ id, total, cancellationId, cancellationFinancials })),
          refunded: snapshot.cashReversalMovements.map(({ id, monto, referenceId }) =>
            ({ id, monto, referenceId })),
          included: snapshot.sales.map(row => row.id).sort(),
          finance: summarizeLocalDashboardFinance(snapshot)
        };
      };
      const before = await report();
      expect(before).toMatchObject({
        cancelled: [{ id: sale.id, total: 50 }],
        refunded: cloud ? [] : [{ id: 'refund-1', monto: '10', referenceId: sale.id }],
        included: ['completed-sale', sale.id],
        finance: { totalSales: 25, hasCancellationOrRefund: true }
      });
      if (cloud) expect(before.cancelled[0].cancellationId).toBe('cloud-cancellation');
      else expect(before.cancelled[0].cancellationFinancials.refundTotal).toBe('10');

      await expect(moveCancelledSaleToTrash(sale.id, { actorHandle })).resolves.toMatchObject({ success: true });
      expect(await db.table(STORES.SALES).get(sale.id)).toBeUndefined();
      expect(await report()).toEqual(before);
      await expect(permanentlyDeleteCancelledSales([sale.id], { actorHandle }))
        .rejects.toMatchObject({ code: 'FINANCIAL_AUDIT_RETENTION' });

      if (cloud) {
        await db.table(STORES.SALES).put(sale);
        expect(await report()).toEqual(before);
        await db.table(STORES.SALES).delete(sale.id);
      }
      await expect(restoreDeletedSaleCore({ saleId: sale.id }, {
        db, STORES, assertActorCurrent() {}, generateId: () => 'restore-log'
      })).resolves.toMatchObject({ success: true });
      expect(await report()).toEqual(before);
    }
  );

  it('acredita la deuda histórica sin nota mediante el saldo inicial durable', async () => {
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '30' });
    await expect(customerCreditRepository.processPayment('cust-1', 20, 'tarjeta'))
      .rejects.toThrow('CUSTOMER_PAYMENT_UNRECONCILED_ALLOCATION');
    await db.table(STORES.CUSTOMER_LEDGER).add({
      id: 'migration-1', customerId: 'cust-1', type: 'INITIAL_BALANCE', reference: 'MIGRATION', amount: '30'
    });
    const first = await customerCreditRepository.processPayment('cust-1', 20, 'tarjeta');
    expect(await db.table(STORES.CUSTOMER_LEDGER).get(first.ledgerId))
      .toMatchObject({ amount: '-20', historicalUnallocatedAmount: '20', allocations: [] });
    expect((await customerCreditRepository.processPayment('cust-1', 10, 'tarjeta')).newDebt).toBe('0');
  });

  it('compone abono Local, cancelación y evidencia inmutable Shadow en Dexie', async () => {
    const sale = {
      id: 'shadow-credit', customerId: 'cust-1', status: 'closed', paymentMethod: 'fiado', saldoPendiente: 70,
      sourceMode: 'shadow', total: '80', cashOriginActorKey: 'admin:test',
      cloudShadowIdempotencyKey: 'shadow-original', cloudShadowOriginDeviceRef: 'device-a',
      payments: [{ id: 'initial', method: 'card', amount: '10' }], items: []
    };
    await db.table(STORES.CUSTOMERS).add({ id: 'cust-1', debt: '70' });
    await db.table(STORES.SALES).add(sale);
    await db.table(POS_SYNC_STORES.OUTBOX).add({
      id: 'shadow-original', idempotencyKey: 'shadow-original', licenseKey: 'qa-license',
      entityId: sale.id, operation: SYNC_OPERATIONS.UPSERT_SHADOW, entityType: SYNC_ENTITY_TYPES.SALE,
      actorOwnershipStatus: 'bound', originActorKey: 'admin:test', status: OUTBOX_STATUS.SYNCED,
      payload: {
        idempotencyKey: 'shadow-original', payments: sale.payments,
        sale: { customer_id: sale.customerId, origin_actor_key: 'admin:test', metadata: { originDeviceRef: 'device-a' } }
      },
      result: { success: true, sale: { id: sale.id, source_mode: 'shadow', status: 'closed', amount_paid: 10, total: 80 } }
    });
    const payment = await customerCreditRepository.processPayment('cust-1', 50, 'transferencia');
    const options = {
      saleId: sale.id, reason: 'Synthetic', licenseKey: 'qa-license',
      cancellationActor: { actorKey: 'admin:test', deviceRef: 'device-a' },
      shadowDependency: { sale_id: sale.id, original_key: 'shadow-original', original_hash: 'a'.repeat(64) },
      refunds: [{ method: 'transfer', amount: '50' }]
    };
    const cancel = params => cancelSaleCore(params, { db, STORES, assertActorCurrent() {}, generateId: () => 'test-log', Logger: {} });
    expect(await cancel(options)).toMatchObject({ success: false, code: 'SHADOW_CANCELLATION_REQUIRES_RECONCILIATION' });
    expect((await db.table(STORES.SALES).get(sale.id)).status).toBe('closed');
    expect((await db.table(STORES.CUSTOMERS).get('cust-1')).debt).toBe('20');
    const supported = { ...options, shadowDependency: { ...options.shadowDependency, collection_evidence_version: 1 } };
    const results = await Promise.all([cancel(supported), cancel(supported)]);
    expect(results.every(result => result.success)).toBe(true);
    const event = await db.table(POS_SYNC_STORES.OUTBOX).get('sales.shadow_cancel:shadow-credit');
    expect(event.payload).toMatchObject({ version: 3, receipt: { collections: [{
      assignment_id: `${payment.ledgerId}:shadow-credit`, payment_id: payment.ledgerId, customer_id: 'cust-1',
      sale_id: sale.id, method: 'transfer', amount: '50', payment_total: '50'
    }] } });
    expect((await db.table(STORES.SALES).get(sale.id)).status).toBe('cancelled');
    expect((await db.table(STORES.CUSTOMERS).get('cust-1')).debt).toBe('0');
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(2);
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(2);
  });

  it('no reabre el saldo de una venta fiada cancelada al reparar deudas', async () => {
    await db.table(STORES.CUSTOMERS).put({ id: 'cust-1', name: 'Cliente Test', debt: '5', debtCents: 500 });
    await db.table(STORES.SALES).bulkPut([
      {
        id: 'sale-active', customerId: 'cust-1', paymentMethod: 'fiado',
        saldoPendiente: 5, total: 10, abono: 0, timestamp: '2026-06-16T10:00:00.000Z'
      },
      {
        id: 'sale-cancelled', customerId: 'cust-1', paymentMethod: 'fiado', status: 'cancelled',
        saldoPendiente: 0, total: 20, abono: 0, timestamp: '2026-06-16T09:00:00.000Z',
        cancellationFinancials: { version: 1, refunds: [] }
      }
    ]);

    await customerCreditRepository.healCustomerSalesDebt('cust-1');

    expect((await db.table(STORES.SALES).get('sale-active')).saldoPendiente).toBe(5);
    expect((await db.table(STORES.SALES).get('sale-cancelled')).saldoPendiente).toBe(0);
    expect((await db.table(STORES.SALES).get('sale-cancelled')).creditStatus).not.toBe('PARCIAL');
  });
});
