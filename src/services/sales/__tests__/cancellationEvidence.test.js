import { describe, expect, it } from 'vitest';
import { normalizeCancellationAction, readCancellationFinancialEvidence, summarizeCancellationDisposition } from '../cancellationEvidence';

describe('cancellation evidence', () => {
  it.each([
    ['RESTOCK', 'RESTOCK'], ['restock', 'RESTOCK'], ['returned-to-stock', 'RESTOCK'],
    ['NO_RETURN', 'NO_RETURN'], ['no_return', 'NO_RETURN'], ['WASTE', 'WASTE'], ['merma', 'WASTE']
  ])('normalizes persisted action %s', (input, expected) => {
    expect(normalizeCancellationAction(input)).toBe(expected);
  });

  it('identifies fully restored lines and units only when durable application evidence exists', () => {
    const summary = summarizeCancellationDisposition({
      cancellationDisposition: [{ action: 'restock', quantity: 1 }, { action: 'RESTOCK', quantity: 2 }],
      inventoryRestored: true,
      inventoryReversalEventIds: ['event-1']
    });
    expect(summary.allReturned).toBe(true);
    expect(summary.inventoryText).toBe('Stock devuelto completamente (2 líneas, 3 piezas)');
  });

  it('distinguishes partial return, waste and no return by line and unit count', () => {
    const summary = summarizeCancellationDisposition({
      cancellationDisposition: [
        { action: 'restock', quantity: 2 }, { action: 'waste', quantity: 1 }, { action: 'no_return', quantity: 3 }
      ], inventoryRestored: true, inventoryReversalEventIds: ['event-1']
    });
    expect(summary.inventoryText).toBe('Stock devuelto parcialmente (1 línea, 2 piezas)');
    expect(summary.dispositionText).toContain('Merma: 1 línea, 1 pieza');
    expect(summary.dispositionText).toContain('Sin retorno: 1 línea, 3 piezas');
  });

  it('does not turn an unexecuted restock plan into evidence of returned stock', () => {
    const summary = summarizeCancellationDisposition({
      cancellationDisposition: [{ action: 'restock', quantity: 1 }], inventoryRestored: true
    });
    expect(summary.restorationEvidence).toBe(false);
    expect(summary.inventoryText).toContain('sin evidencia durable');
  });

  it('requires cancellation refunds to match original tender identities and totals', () => {
    const sale = { id: 'sale-1', paymentMethod: 'card', total: 50, amountPaid: 50,
      payments: [{ id: 'payment-1', method: 'card', amount: 50 }],
      cancellationFinancials: { version: 1, refundTotal: 40, cashRefundTotal: 0,
        refunds: [{ method: 'card', amount: 40, sourcePayments: [{ paymentId: 'payment-1', amount: 40 }] }] } };
    expect(readCancellationFinancialEvidence(sale).complete).toBe(true);
    const duplicateRefund = { ...sale, cancellationFinancials: { ...sale.cancellationFinancials,
      refundTotal: 60, refunds: [{ method: 'card', amount: 30, sourcePayments: [{ paymentId: 'payment-1', amount: 30 }] },
        { method: 'card', amount: 30, sourcePayments: [{ paymentId: 'payment-1', amount: 30 }] }] } };
    expect(readCancellationFinancialEvidence(duplicateRefund)).toMatchObject({ complete: false, reason: 'refund_exceeds_payment_source' });
  });
});
