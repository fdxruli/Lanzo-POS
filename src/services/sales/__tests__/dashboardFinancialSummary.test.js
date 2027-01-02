import { describe, expect, it } from 'vitest';
import {
  summarizeLocalCustomerDebt,
  summarizeLocalDashboardFinance
} from '../dashboardFinancialSummary';
import { reconcileCancellationCashRefundEvidence, reconcileCancellationCreditLedgerEvidence } from '../cancellationEvidence';

const range = {
  start: '2026-11-08T00:00:00.000Z',
  end: '2026-11-08T23:59:59.999Z'
};

const sale = (overrides = {}) => ({
  id: 'sale-1',
  status: 'closed',
  timestamp: '2026-11-08T10:00:00.000Z',
  total: '20.00',
  paymentMethod: 'fiado',
  abono: '0.00',
  ...overrides
});

describe('summarizeLocalDashboardFinance', () => {
  it('uses current local customer balances only when every projection is known', () => {
    expect(summarizeLocalCustomerDebt([
      { debt: '20.00', financialSource: 'local' },
      { debt: 0, financialSource: 'local' }
    ], { authoritative: true })).toMatchObject({ value: 20, status: 'complete' });
    expect(summarizeLocalCustomerDebt([], { authoritative: true })).toMatchObject({ value: 0, status: 'complete' });
    expect(summarizeLocalCustomerDebt([
      { debt: null, debtCents: null, financialProjectionStatus: 'NOT_INCLUDED' }
    ], { authoritative: true }).status).toBe('incomplete');
    expect(summarizeLocalCustomerDebt([
      { debt: 20, financialSource: 'cloud' }
    ], { authoritative: true }).status).toBe('incomplete');
    expect(summarizeLocalCustomerDebt([
      { debt: 20, debtCents: 1500, financialSource: 'local' }
    ], { authoritative: true }).status).toBe('incomplete');
  });

  it('counts a fully fiado sale as sales and credit, with no collection', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [sale()],
      currentDebt: 20,
      range
    });

    expect(result.totalSales).toBe(20);
    expect(result.collected).toMatchObject({ value: 0, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 20, status: 'complete' });
    expect(result.currentDebt).toMatchObject({ value: 20, status: 'complete' });
  });

  it('does not treat an unverified legacy sale total as a zero-value paid sale', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [{
        id: 'legacy-total-unknown',
        status: 'closed',
        timestamp: '2026-11-08T10:00:00.000Z',
        subtotal: 100,
        items: [{ id: 'line-a', quantity: 1, lineTotal: 100, cost: 40 }]
      }],
      range
    });

    expect(result.totalSales).toBe(0);
    expect(result.collected).toMatchObject({ value: null, status: 'incomplete', reason: 'payment_evidence_incomplete' });
    expect(result.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
    expect(result.hasIncompleteSalePayment).toBe(true);
  });

  it('attributes a later customer payment to its own period without adding a sale', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [],
      customerLedger: [{
        id: 'payment-1',
        customerId: 'customer-1',
        type: 'PAYMENT',
        amount: '-10.00',
        timestamp: '2026-11-08T11:00:00.000Z'
      }],
      currentDebt: 10,
      range
    });

    expect(result.totalSales).toBe(0);
    expect(result.collected).toMatchObject({ value: 10, status: 'complete' });
    expect(result.currentDebt).toMatchObject({ value: 10, status: 'complete' });
  });

  it('counts an explicit fully paid sale and a mixed sale without treating credit as cash', () => {
    const paid = summarizeLocalDashboardFinance({
      sales: [sale({ total: '50.00', abono: '50.00', paymentMethod: 'efectivo' })],
      range
    });
    expect(paid.totalSales).toBe(50);
    expect(paid.collected).toMatchObject({ value: 50, status: 'complete' });
    expect(paid.creditGenerated).toMatchObject({ value: 0, status: 'complete' });

    const mixed = summarizeLocalDashboardFinance({
      sales: [sale({ total: '30.00', abono: '10.00', paymentMethod: 'mixed_credit' })],
      customerLedger: [{
        id: 'payment-2',
        type: 'PAYMENT',
        amount: '-5.00',
        timestamp: '2026-11-08T12:00:00.000Z'
      }],
      currentDebt: 15,
      range
    });
    expect(mixed.totalSales).toBe(30);
    expect(mixed.collected).toMatchObject({ value: 15, status: 'complete' });
    expect(mixed.creditGenerated).toMatchObject({ value: 20, status: 'complete' });
    expect(mixed.currentDebt).toMatchObject({ value: 15, status: 'complete' });
  });

  it('deduplicates a sale-linked initial ledger payment already recorded on the sale', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [sale({ total: '30.00', abono: '10.00' })],
      customerLedger: [{
        id: 'initial-payment',
        saleId: 'sale-1',
        type: 'PAYMENT',
        amount: '-10.00',
        timestamp: '2026-11-08T10:00:00.000Z'
      }],
      range
    });

    expect(result.collected).toMatchObject({ value: 10, status: 'complete' });
  });

  it('keeps verified payments available when the unpaid remainder cannot be classified as credit', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [sale({
        total: '30.00',
        abono: '10.00',
        paymentMethod: 'mixed',
        payments: [{ method: 'cash', amount: '10.00' }]
      })],
      range
    });

    expect(result.collected).toMatchObject({ value: 10, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('does not treat a one-cent overpayment row as a complete payment breakdown', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [sale({
        total: '10.00',
        abono: '10.00',
        paymentMethod: 'efectivo',
        payments: [{ method: 'cash', amount: '10.01' }]
      })],
      range
    });

    expect(result.collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(result.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('excludes open and incomplete sales, and marks legacy payments without evidence unavailable', () => {
    const open = summarizeLocalDashboardFinance({
      sales: [sale({ status: 'open' })],
      range
    });
    expect(open.totalSales).toBe(0);
    expect(open.collected).toMatchObject({ value: 0, status: 'complete' });

    const legacy = summarizeLocalDashboardFinance({
      sales: [sale({ abono: undefined, amountPaid: undefined, payments: undefined })],
      range
    });
    expect(legacy.totalSales).toBe(20);
    expect(legacy.collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(legacy.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('does not count provisional payments or present affected reversals as complete totals', () => {
    const provisional = summarizeLocalDashboardFinance({
      sales: [],
      customerLedger: [{ type: 'PAYMENT', amount: '-10.00', status: 'pending', timestamp: range.start }],
      range
    });
    expect(provisional.collected).toMatchObject({ value: null, status: 'incomplete' });

    const reversed = summarizeLocalDashboardFinance({
      sales: [sale({ total: '50.00', abono: '50.00', paymentMethod: 'cash' })],
      cashReversalMovements: [{ type: 'cancelacion_venta', timestamp: range.start }],
      range
    });
    expect(reversed.collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(reversed.creditGenerated).toMatchObject({ value: 0, status: 'complete' });

    const cancelledCredit = summarizeLocalDashboardFinance({
      sales: [],
      cancelledSales: [{ id: 'sale-credit', status: 'cancelled', cancelledAt: range.start }],
      customerLedger: [{
        id: 'credit-charge',
        type: 'CHARGE',
        amount: '20.00',
        reference: 'sale-credit',
        timestamp: range.start
      }],
      currentDebt: 20,
      hasUnresolvedCreditCancellation: true,
      range
    });
    expect(cancelledCredit.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
    expect(cancelledCredit.currentDebt).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('reconciles a fully evidenced card cancellation without blocking unrelated collections or credit', () => {
    const cashSale = sale({ id: 'cash-sale', total: '80', amountPaid: '80', paymentMethod: 'cash', payments: [{ method: 'cash', amount: '80' }] });
    const creditSale = sale({ id: 'credit-sale', total: '40', amountPaid: '10', abono: '10', paymentMethod: 'credit', payments: [{ method: 'cash', amount: '10' }] });
    const cancelledCard = sale({
      id: 'cancel-card', cancellationId: 'cancel-1', cancelledAt: range.start, status: 'cancelled', total: '40', amountPaid: '40', paymentMethod: 'card',
      timestamp: range.start, payments: [{ id: 'cancel-card:payment', method: 'card', amount: '40' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-1', cancelledAt: range.start,
        refundTotal: '40', cashRefundTotal: '0', refunds: [{ refundId: 'refund-card', method: 'card', amount: '40', returnedAt: range.start,
          sourcePayments: [{ paymentId: 'cancel-card:payment', amount: '40' }] }] }
    });
    const result = summarizeLocalDashboardFinance({
      sales: [cashSale, creditSale], cancelledSales: [cancelledCard], currentDebt: 0, range,
      customerLedger: [{ id: 'later-payment', type: 'PAYMENT', amount: '-30', timestamp: range.start,
        allocations: [{ saleId: 'credit-sale', amountApplied: '30' }] }]
    });
    expect(result.collected).toMatchObject({ value: 120, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 30, status: 'complete' });
  });

  it('keeps only collections incomplete when cancellation refund evidence is missing', () => {
    const result = summarizeLocalDashboardFinance({
      sales: [sale({ total: '20', paymentMethod: 'credit', abono: 0 })],
      cancelledSales: [sale({ id: 'cancel-card', status: 'cancelled', total: '40', amountPaid: '40', abono: '40',
        paymentMethod: 'card', timestamp: range.start, cancelledAt: range.start })],
      currentDebt: 0, range
    });
    expect(result.collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(result.creditGenerated).toMatchObject({ value: 20, status: 'complete' });
  });

  it('matches credit cancellation against the real ledger writers and does not require a zero-value charge reversal', () => {
    const cancelled = sale({ id: 'note-paid-first', cancellationId: 'cancel-note', status: 'cancelled',
      timestamp: '2026-11-08T10:00:00.000Z', cancelledAt: '2026-11-08T12:00:00.000Z',
      total: '40', amountPaid: '10', abono: '10', paymentMethod: 'credit',
      payments: [{ id: 'initial-cash', method: 'cash', amount: '10' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-note', cancelledAt: '2026-11-08T12:00:00.000Z',
        refundTotal: '0', cashRefundTotal: '0', refunds: [] } });
    const ledger = [
      { id: 'charge-note', type: 'CHARGE', amount: '30', reference: 'note-paid-first', timestamp: '2026-11-08T10:00:00.000Z' },
      { id: 'payment-note', type: 'PAYMENT', amount: '-30', timestamp: '2026-11-08T11:00:00.000Z',
        allocations: [{ saleId: 'note-paid-first', amountApplied: '30' }] }
    ];
    const paid = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: ledger, currentDebt: 0, range });
    expect(paid.creditGenerated).toMatchObject({ status: 'complete' });

    const outstanding = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0, range,
      customerLedger: [ledger[0], { id: 'cancel-charge-note', type: 'CANCEL_CHARGE', amount: '-30',
        reference: 'note-paid-first', cancellationId: 'cancel-note', timestamp: '2026-11-08T12:00:00.000Z' }] });
    expect(outstanding.creditGenerated).toMatchObject({ status: 'complete' });
    const missing = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0, range,
      customerLedger: [ledger[0]] });
    expect(missing.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('reconciles the Cloud gross charge, tagged initial payment, and assigned later payment', () => {
    const cancelled = sale({ id: 'cloud-credit-note', cancellationId: 'cancel-cloud-credit', status: 'cancelled',
      timestamp: '2026-11-08T10:00:00.000Z', cancelledAt: '2026-11-08T12:00:00.000Z',
      total: '40', amountPaid: '10', abono: '10', paymentMethod: 'credit',
      payments: [{ id: 'cloud-initial-tender', method: 'cash', amount: '10' }],
      paymentCollections: [{ id: 'cloud-later-payment:cloud-credit-note', paymentId: 'cloud-later-payment',
        method: 'cash', amount: '30', timestamp: '2026-11-08T11:00:00.000Z',
        cashSessionId: 'cash-session', cashMovementId: 'later-payment-movement' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-cloud-credit',
        cancelledAt: '2026-11-08T12:00:00.000Z', refundTotal: '0', cashRefundTotal: '0', refunds: [] } });
    const ledger = [
      { id: 'cloud-charge', type: 'CHARGE', amount: '40', referenceType: 'sale',
        referenceId: cancelled.id, saleId: cancelled.id, timestamp: '2026-11-08T10:00:00.000Z' },
      { id: 'cloud-initial-payment', type: 'PAYMENT', amount: '-10', paymentMethod: 'cash',
        referenceType: 'sale', referenceId: cancelled.id, saleId: cancelled.id,
        timestamp: '2026-11-08T10:00:00.000Z',
        allocationPayload: [{ saleId: cancelled.id, chargeLedgerId: 'cloud-charge', amount: '10' }],
        metadata: { source: 'pos_create_cloud_sale_credit', initial_payment_amount: '10' } },
      { id: 'cloud-later-payment', type: 'PAYMENT', amount: '-30', paymentMethod: 'cash',
        referenceType: 'customer', referenceId: 'customer-1', timestamp: '2026-11-08T11:00:00.000Z',
        allocation_payload: [{ sale_id: cancelled.id, amount_applied: '30' }],
        metadata: { source: 'pos_record_customer_payment', sale_allocation_version: 1,
          sale_allocation_status: 'applied' } },
      { id: 'cloud-later-refund', type: 'CANCEL_PAYMENT', amount: '30', paymentMethod: 'cash',
        referenceType: 'credit_allocation_refund_v1', referenceId: 'cloud-later-payment', saleId: cancelled.id,
        timestamp: '2026-11-08T11:30:00.000Z', cashSessionId: 'refund-session', cashMovementId: 'refund-movement',
        metadata: { reversal: true, original_cash_session_id: 'cash-session',
          original_cash_movement_id: 'later-payment-movement' } },
      { id: 'cloud-initial-reversal', type: 'CANCEL_PAYMENT', amount: '10', paymentMethod: 'cash',
        referenceType: 'sale_cancellation', referenceId: cancelled.cancellationId, saleId: cancelled.id,
        timestamp: cancelled.cancelledAt,
        allocationPayload: [{ reversalOf: 'cloud-initial-payment', amount: '10' }],
        metadata: { reversal: true, reversal_of: 'cloud-initial-payment',
          sale_cancellation_id: cancelled.cancellationId, original_sale_id: cancelled.id } },
      { id: 'cloud-charge-reversal', type: 'CANCEL_CHARGE', amount: '-40',
        referenceType: 'sale_cancellation', referenceId: cancelled.cancellationId, saleId: cancelled.id,
        timestamp: cancelled.cancelledAt,
        allocationPayload: [{ reversal_of: 'cloud-charge', amount: '-40' }],
        metadata: { source: 'pos_create_cloud_sale_credit', reversal: true, reversal_of: 'cloud-charge',
          sale_cancellation_id: cancelled.cancellationId, original_sale_id: cancelled.id } }
    ];
    const cloudRefundMovement = { id: 'refund-movement', tipo: 'salida', monto: '30',
      fecha: '2026-11-08T11:30:00.000Z', source: 'credit_allocation_refund',
      referenceType: 'customer_ledger', referenceId: 'cloud-later-refund', customerLedgerId: 'cloud-later-refund',
      cashSessionId: 'refund-session', metadata: { original_sale_id: cancelled.id } };

    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger, {
      creditAmount: 30, cashReversalMovements: [cloudRefundMovement]
    })).toMatchObject({
      complete: true, reason: null, outstanding: expect.anything(),
      customerPaymentRefunds: [{ id: 'cloud-later-refund', paymentId: 'cloud-later-payment',
        amount: expect.anything(), timestamp: '2026-11-08T11:30:00.000Z', method: 'cash',
        cashMovementId: 'refund-movement', cashSessionId: 'refund-session' }]
    });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: ledger,
      cashReversalMovements: [cloudRefundMovement], currentDebt: 0,
      range: { start: '2026-11-08T11:30:00.000Z', end: '2026-11-08T11:30:00.000Z' } }).collected)
      .toMatchObject({ value: -30, status: 'complete' });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: ledger,
      cashReversalMovements: [cloudRefundMovement], currentDebt: 0,
      range: { start: '2026-11-08T11:00:00.000Z', end: '2026-11-08T11:00:00.000Z' } }).collected)
      .toMatchObject({ value: 30, status: 'complete' });
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger.filter((row) => row.id !== 'cloud-initial-payment'),
      { creditAmount: 30 })).toMatchObject({ complete: false, reason: 'credit_initial_payment_missing_or_conflicting' });

    const pending = { ...cancelled, paymentCollections: [] };
    const pendingLedger = [ledger[0], ledger[1], ledger[4], ledger[5]];
    expect(reconcileCancellationCreditLedgerEvidence(pending, pendingLedger, { creditAmount: 30 })).toMatchObject({
      complete: true, reason: null, outstanding: expect.anything()
    });

    const contradictoryInitial = ledger.map((row) => row.id === 'cloud-initial-payment'
      ? { ...row, amount: '-9', allocationPayload: [{ ...row.allocationPayload[0], amount: '9' }] } : row);
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, contradictoryInitial, { creditAmount: 30 }))
      .toMatchObject({ complete: false, reason: 'credit_initial_payment_missing_or_conflicting' });
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger.filter((row) => row.type !== 'CANCEL_PAYMENT'
      && row.type !== 'CANCEL_CHARGE'), { creditAmount: 30 }))
      .toMatchObject({ complete: false, reason: 'credit_cloud_reversal_missing_or_duplicate' });
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger.filter((row) => row.id !== 'cloud-later-refund'),
      { creditAmount: 30 })).toMatchObject({ complete: false, reason: 'credit_payment_refund_missing_or_incomplete' });
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger, { creditAmount: 30,
      cashReversalMovements: [{ ...cloudRefundMovement, tipo: 'entrada' }] }))
      .toMatchObject({ complete: false, reason: 'credit_payment_refund_cash_movement_conflict' });
    const cardSale = { ...cancelled, paymentCollections: cancelled.paymentCollections.map(row => ({
      ...row, method: 'card', cashSessionId: null, cashMovementId: null
    })) };
    const cardLedger = ledger.map(row => row.id === 'cloud-later-payment' ? { ...row, paymentMethod: 'card' }
      : row.id === 'cloud-later-refund'
        ? { ...row, paymentMethod: 'card', cashSessionId: undefined, cashMovementId: undefined } : row);
    expect(reconcileCancellationCreditLedgerEvidence(cardSale, cardLedger, { creditAmount: 30 }))
      .toMatchObject({ complete: true, reason: null, outstanding: expect.anything() });
  });

  it('keeps a later credit payment refund in its cancellation period when its source allocation and cash effect reconcile', () => {
    const refundAt = '2026-11-08T12:00:00.000Z';
    const cancelled = sale({ id: 'note-later-paid', cancellationId: 'cancel-later', status: 'cancelled',
      timestamp: '2026-11-07T10:00:00.000Z', cancelledAt: refundAt, total: '40', amountPaid: '10', abono: '10',
      paymentMethod: 'credit', payments: [{ id: 'initial-note-cash', method: 'cash', amount: '10' }],
      paymentCollections: [{ id: 'later-ledger:note-later-paid', paymentId: 'later-ledger', method: 'cash', amount: '30',
        timestamp: '2026-11-08T10:00:00.000Z', cashSessionId: 'session-1', cashMovementId: 'later-cash-movement' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-later', cancelledAt: refundAt,
        refundTotal: '10', cashRefundTotal: '10', cashRefundMovementId: 'refund-later', cashRefundSessionId: 'session-1',
        refunds: [{ refundId: 'refund-later-row', method: 'cash', amount: '10', returnedAt: refundAt,
          cashMovementId: 'refund-later', cashSessionId: 'session-1',
          sourcePayments: [{ paymentId: 'later-ledger:note-later-paid', amount: '10' }] }] } });
    const ledger = [
      { id: 'charge-later', type: 'CHARGE', amount: '30', reference: 'note-later-paid', timestamp: '2026-11-07T10:00:00.000Z' },
      { id: 'later-ledger', type: 'PAYMENT', amount: '-30', paymentMethod: 'efectivo', timestamp: '2026-11-08T10:00:00.000Z',
        cashSessionId: 'session-1', cashMovementId: 'later-cash-movement',
        allocations: [{ saleId: 'note-later-paid', amountApplied: '30' }] }
    ];
    const movement = { id: 'refund-later', tipo: 'salida', source: 'sale_cancellation', monto: '10', fecha: refundAt,
      cash_session_id: 'session-1', saleId: 'note-later-paid', cancellationId: 'cancel-later',
      referenceType: 'sale', referenceId: 'note-later-paid' };
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger, { creditAmount: 30 })).toEqual({
      complete: true, reason: null, outstanding: expect.anything()
    });
    const result = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: ledger,
      cashReversalMovements: [movement], currentDebt: 0, range });
    expect(result.collected).toMatchObject({ value: 20, status: 'complete' });
    const missingPaymentSource = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: [ledger[0]],
      cashReversalMovements: [movement], currentDebt: 0, range });
    expect(missingPaymentSource.collected).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('nets a partial card refund in its cancellation period while preserving the original sale period', () => {
    const cancelled = sale({ id: 'partial-card', cancellationId: 'cancel-2', status: 'cancelled', total: '50', amountPaid: '50', paymentMethod: 'card',
      payments: [{ id: 'payment-1', method: 'card', amount: '50' }], timestamp: '2026-11-07T10:00:00.000Z',
      cancelledAt: range.start, cancellationFinancials: { version: 1, cancellationId: 'cancel-2', cancelledAt: range.start,
        refundTotal: '20', cashRefundTotal: '0', refunds: [{ refundId: 'refund-partial', method: 'card', amount: '20', returnedAt: range.start,
          sourcePayments: [{ paymentId: 'payment-1', amount: '20' }] }] } });
    const currentPeriod = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0, range });
    expect(currentPeriod.collected).toMatchObject({ value: -20, status: 'complete' });
    const salePeriod = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0,
      range: { start: '2026-11-07T00:00:00.000Z', end: '2026-11-07T23:59:59.999Z' } });
    expect(salePeriod.collected).toMatchObject({ value: 50, status: 'complete' });
  });

  it('matches a cash refund to its movement once and keeps duplicated reversal evidence incomplete', () => {
    const cancelled = sale({ id: 'cash-cancel', cancellationId: 'cancel-cash', status: 'cancelled', total: '40', amountPaid: '40', paymentMethod: 'cash',
      payments: [{ id: 'cash-payment-1', method: 'cash', amount: '40' }], timestamp: range.start, cancelledAt: range.start,
      cancellationFinancials: { version: 1, cancellationId: 'cancel-cash', cancelledAt: range.start,
        refundTotal: '10', cashRefundTotal: '10', cashRefundMovementId: 'refund-movement-1',
        cashRefundSessionId: 'session-1', refunds: [{ refundId: 'refund-cash', method: 'cash', amount: '10', returnedAt: range.start,
          cashSessionId: 'session-1', cashMovementId: 'refund-movement-1',
          sourcePayments: [{ paymentId: 'cash-payment-1', amount: '10' }] }] } });
    const movement = { id: 'refund-movement-1', tipo: 'salida', source: 'sale_cancellation', monto: '10',
      fecha: range.start, cash_session_id: 'session-1', saleId: 'cash-cancel', cancellationId: 'cancel-cash',
      referenceType: 'sale', referenceId: 'cash-cancel' };
    expect(reconcileCancellationCashRefundEvidence(cancelled, [movement])).toEqual({ complete: true, reason: null, movementIds: ['refund-movement-1'] });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [movement], currentDebt: 0, range })
      .collected).toMatchObject({ value: 30, status: 'complete' });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [movement, movement], currentDebt: 0, range })
      .collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [{ ...movement, tipo: 'entrada' }], currentDebt: 0, range })
      .collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [{ ...movement, saleId: 'foreign-sale' }], currentDebt: 0, range })
      .collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(reconcileCancellationCashRefundEvidence(cancelled, [movement, { ...movement, id: 'second-refund', cashMovementId: 'second-refund' }]))
      .toMatchObject({ complete: false, reason: 'cash_refund_movement_duplicate' });
    expect(reconcileCancellationCashRefundEvidence(cancelled, [{ ...movement, type: 'entrada' }]))
      .toMatchObject({ complete: false, reason: 'cash_refund_movement_conflict' });

    const cardCancellation = sale({ id: 'card-cancel-no-cash', cancellationId: 'cancel-card-no-cash', status: 'cancelled',
      timestamp: range.start, cancelledAt: range.start, total: '40', amountPaid: '40', paymentMethod: 'card',
      payments: [{ id: 'card-payment-no-cash', method: 'card', amount: '40' }], cancellationFinancials: {
        version: 1, cancellationId: 'cancel-card-no-cash', cancelledAt: range.start, refundTotal: '0', cashRefundTotal: '0', refunds: []
      } });
    expect(reconcileCancellationCashRefundEvidence(cardCancellation, [])).toMatchObject({ complete: true, movementIds: [] });
    expect(reconcileCancellationCashRefundEvidence(cardCancellation, [{ ...movement,
      id: 'unexpected-card-cash', cashMovementId: 'unexpected-card-cash', saleId: cardCancellation.id,
      cancellationId: 'cancel-card-no-cash' }])).toMatchObject({ complete: false, reason: 'unexpected_cash_refund_movement' });
  });

  it('accepts a credit cancellation refund funded by the initial and a later assigned payment', () => {
    const saleId = 'credit-refund-all-payments';
    const cancelled = sale({ id: saleId, status: 'cancelled', cancellationId: 'cancel-credit-all',
      timestamp: '2026-11-08T10:00:00.000Z', cancelledAt: '2026-11-08T20:00:00.000Z',
      total: '40', amountPaid: '10', abono: '10', initialCreditAmount: '30', paymentMethod: 'credit',
      payments: [{ id: 'initial-transfer', method: 'transfer', amount: '10' }],
      paymentCollections: [{ id: 'collection-later-card', paymentId: 'ledger-later-card', method: 'card', amount: '30',
        timestamp: '2026-11-08T12:00:00.000Z', cashSessionId: null, cashMovementId: null }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-credit-all', cancelledAt: '2026-11-08T20:00:00.000Z',
        refundTotal: '40', cashRefundTotal: '0', refunds: [
          { refundId: 'refund-initial-transfer', method: 'transfer', amount: '10', returnedAt: '2026-11-08T20:00:00.000Z',
            sourcePayments: [{ paymentId: 'initial-transfer', amount: '10' }] },
          { refundId: 'refund-later-card', method: 'card', amount: '30', returnedAt: '2026-11-08T20:00:00.000Z',
            sourcePayments: [{ paymentId: 'collection-later-card', amount: '30' }] }
        ] }
    });
    const ledger = [
      { id: 'credit-charge', type: 'CHARGE', amount: '30', reference: saleId, timestamp: cancelled.timestamp },
      { id: 'ledger-later-card', type: 'PAYMENT', amount: '-30', paymentMethod: 'card',
        timestamp: '2026-11-08T12:00:00.000Z', allocations: [{ saleId, amountApplied: '30' }] }
    ];
    const result = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], customerLedger: ledger,
      currentDebt: 0, range });
    expect(reconcileCancellationCreditLedgerEvidence(cancelled, ledger, { creditAmount: 30 }))
      .toMatchObject({ complete: true });
    expect(result.collected).toMatchObject({ value: 0, status: 'complete' });
  });

  it('keeps repeated records of the same partial cancellation incomplete instead of doubling the refund', () => {
    const cancelled = sale({ id: 'duplicate-cancelled-sale', status: 'cancelled', cancellationId: 'duplicate-cancel',
      total: '60', amountPaid: '60', paymentMethod: 'card', cancelledAt: range.start,
      payments: [{ id: 'duplicate-cancel-card', method: 'card', amount: '60' }],
      cancellationFinancials: { version: 1, cancellationId: 'duplicate-cancel', cancelledAt: range.start,
        refundTotal: '30', cashRefundTotal: '0', refunds: [{ refundId: 'duplicate-cancel-refund', method: 'card',
          amount: '30', returnedAt: range.start, sourcePayments: [{ paymentId: 'duplicate-cancel-card', amount: '30' }] }] }
    });
    const result = summarizeLocalDashboardFinance({ cancelledSales: [cancelled, { ...cancelled }], currentDebt: 0, range });
    expect(result.collected).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('attributes later payments by their event timestamp and flags unlocated rows in bounded periods', () => {
    const outsideRange = summarizeLocalDashboardFinance({
      sales: [],
      customerLedger: [{ type: 'PAYMENT', amount: '-10.00', timestamp: '2026-11-07T23:59:59.999Z' }],
      range
    });
    expect(outsideRange.collected).toMatchObject({ value: 0, status: 'complete' });

    const noTimestamp = summarizeLocalDashboardFinance({
      sales: [],
      customerLedger: [{ type: 'PAYMENT', amount: '-10.00' }],
      range
    });
    expect(noTimestamp.collected).toMatchObject({ value: null, status: 'incomplete' });

    const normalizedRange = summarizeLocalDashboardFinance({
      sales: [],
      customerLedger: [{ type: 'PAYMENT', amount: '-10.00' }],
      range: {
        startIso: '2026-11-08T00:00:00.000Z',
        endIso: '2026-11-08T23:59:59.999Z'
      }
    });
    expect(normalizedRange.collected).toMatchObject({ value: null, status: 'incomplete' });
  });
});
