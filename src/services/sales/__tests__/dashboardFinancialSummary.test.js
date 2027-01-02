import { describe, expect, it } from 'vitest';
import {
  summarizeLocalCustomerDebt,
  summarizeLocalDashboardFinance
} from '../dashboardFinancialSummary';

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
      id: 'cancel-card', status: 'cancelled', total: '40', amountPaid: '40', paymentMethod: 'card',
      timestamp: range.start, cancelledAt: range.start, payments: [{ id: 'cancel-card:payment', method: 'card', amount: '40' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-1', cancelledAt: range.start,
        refundTotal: '40', cashRefundTotal: '0', refunds: [{ method: 'card', amount: '40', returnedAt: range.start,
          sourcePayments: [{ paymentId: 'cancel-card:payment', amount: '40' }] }] }
    });
    const result = summarizeLocalDashboardFinance({
      sales: [cashSale, creditSale], cancelledSales: [cancelledCard], currentDebt: 0, range,
      customerLedger: [{ id: 'later-payment', type: 'PAYMENT', amount: '-30', timestamp: range.start,
        allocationPayload: [{ saleId: 'credit-sale', amountApplied: '30' }] }]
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

  it('nets a partial card refund in its cancellation period while preserving the original sale period', () => {
    const cancelled = sale({ id: 'partial-card', status: 'cancelled', total: '50', amountPaid: '50', paymentMethod: 'card',
      payments: [{ id: 'payment-1', method: 'card', amount: '50' }], timestamp: '2026-11-07T10:00:00.000Z',
      cancelledAt: range.start, cancellationFinancials: { version: 1, cancellationId: 'cancel-2', cancelledAt: range.start,
        refundTotal: '20', cashRefundTotal: '0', refunds: [{ method: 'card', amount: '20',
          sourcePayments: [{ paymentId: 'payment-1', amount: '20' }] }] } });
    const currentPeriod = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0, range });
    expect(currentPeriod.collected).toMatchObject({ value: -20, status: 'complete' });
    const salePeriod = summarizeLocalDashboardFinance({ cancelledSales: [cancelled], currentDebt: 0,
      range: { start: '2026-11-07T00:00:00.000Z', end: '2026-11-07T23:59:59.999Z' } });
    expect(salePeriod.collected).toMatchObject({ value: 50, status: 'complete' });
  });

  it('matches a cash refund to its movement once and keeps duplicated reversal evidence incomplete', () => {
    const cancelled = sale({ id: 'cash-cancel', status: 'cancelled', total: '40', amountPaid: '40', paymentMethod: 'cash',
      payments: [{ id: 'cash-payment-1', method: 'cash', amount: '40' }], timestamp: range.start, cancelledAt: range.start,
      cancellationFinancials: { version: 1, cancellationId: 'cancel-cash', cancelledAt: range.start,
        refundTotal: '10', cashRefundTotal: '10', cashRefundMovementId: 'refund-movement-1',
        refunds: [{ method: 'cash', amount: '10', sourcePayments: [{ paymentId: 'cash-payment-1', amount: '10' }] }] } });
    const movement = { id: 'refund-movement-1', type: 'sale_refund', timestamp: range.start };
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [movement], currentDebt: 0, range })
      .collected).toMatchObject({ value: 30, status: 'complete' });
    expect(summarizeLocalDashboardFinance({ cancelledSales: [cancelled], cashReversalMovements: [movement, movement], currentDebt: 0, range })
      .collected).toMatchObject({ value: null, status: 'incomplete' });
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
