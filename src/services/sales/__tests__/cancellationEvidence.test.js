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
      id: 'sale-1', cancellationId: 'cancel-1',
      items: [{ id: 'product-1', lineId: 'line-1', quantity: 1 }, { id: 'product-2', lineId: 'line-2', quantity: 2 }],
      cancellationDisposition: [
        { lineId: 'line-1', itemIndex: 0, itemId: 'product-1', productId: 'product-1', action: 'restock', quantity: 1 },
        { lineId: 'line-2', itemIndex: 1, itemId: 'product-2', productId: 'product-2', action: 'RESTOCK', quantity: 2 }
      ],
      inventoryRestored: true,
      inventoryReversalEventIds: ['event-1', 'event-2'],
      inventoryDispositionExecution: {
        version: 1, cancellationId: 'cancel-1', appliedAt: '2027-01-01T12:00:00Z',
        originalItems: [
          { lineId: 'line-1', itemId: 'product-1', productId: 'product-1', quantity: 1, saleQuantity: 1 },
          { lineId: 'line-2', itemId: 'product-2', productId: 'product-2', quantity: 2, saleQuantity: 2 }
        ], eventIds: ['event-1', 'event-2'], events: [
          { id: 'event-1', type: 'INVENTORY_REVERSAL', productId: 'product-1', saleId: 'sale-1', operationId: 'cancel-1', delta: 1,
            restoredTargets: [{ type: 'product', id: 'product-1', productId: 'product-1', restoredQuantity: 1 }] },
          { id: 'event-2', type: 'INVENTORY_REVERSAL', productId: 'product-2', saleId: 'sale-1', operationId: 'cancel-1', delta: 2,
            restoredTargets: [{ type: 'product', id: 'product-2', productId: 'product-2', restoredQuantity: 2 }] }
        ]
      }
    });
    expect(summary.allReturned).toBe(true);
    expect(summary.inventoryText).toBe('Stock devuelto completamente (2 líneas, 3 piezas)');
  });

  it('distinguishes partial return, waste and no return by line and unit count', () => {
    const summary = summarizeCancellationDisposition({
      id: 'sale-1', cancellationId: 'cancel-1',
      items: [
        { id: 'product-1', lineId: 'line-1', quantity: 2 },
        { id: 'product-2', lineId: 'line-2', quantity: 1 },
        { id: 'product-3', lineId: 'line-3', quantity: 3 }
      ],
      cancellationDisposition: [
        { lineId: 'line-1', itemIndex: 0, itemId: 'product-1', productId: 'product-1', action: 'restock', quantity: 2 },
        { lineId: 'line-2', itemIndex: 1, itemId: 'product-2', productId: 'product-2', action: 'waste', quantity: 1 },
        { lineId: 'line-3', itemIndex: 2, itemId: 'product-3', productId: 'product-3', action: 'no_return', quantity: 3 }
      ], inventoryRestored: true, inventoryReversalEventIds: ['event-1'],
      inventoryDispositionExecution: {
        version: 1, cancellationId: 'cancel-1', appliedAt: '2027-01-01T12:00:00Z',
        originalItems: [
          { lineId: 'line-1', itemId: 'product-1', productId: 'product-1', quantity: 2, saleQuantity: 2 },
          { lineId: 'line-2', itemId: 'product-2', productId: 'product-2', quantity: 1, saleQuantity: 1 },
          { lineId: 'line-3', itemId: 'product-3', productId: 'product-3', quantity: 3, saleQuantity: 3 }
        ], eventIds: ['event-1'], events: [{ id: 'event-1', type: 'INVENTORY_REVERSAL', productId: 'product-1',
          saleId: 'sale-1', operationId: 'cancel-1', delta: 2,
          restoredTargets: [{ type: 'product', id: 'product-1', productId: 'product-1', restoredQuantity: 2 }] }]
      }
    });
    expect(summary.inventoryText).toBe('Stock devuelto completamente (1 línea, 2 piezas)');
    expect(summary.dispositionText).toContain('Merma: 1 línea, 1 pieza');
    expect(summary.dispositionText).toContain('Sin retorno: 1 línea, 3 piezas');
  });

  it('does not turn an unexecuted restock plan into evidence of returned stock', () => {
    const summary = summarizeCancellationDisposition({
      id: 'sale-1', cancellationDisposition: [{ lineId: 'line-1', itemIndex: 0, itemId: 'product-1', productId: 'product-1', action: 'restock', quantity: 1 }],
      items: [{ id: 'product-1', lineId: 'line-1', quantity: 1 }], inventoryRestored: true
    });
    expect(summary.restorationEvidence).toBe(false);
    expect(summary.executionState).toBe('unknown');
    expect(summary.inventoryText).toContain('ejecución es desconocida');
  });

  it('requires cancellation refunds to match original tender identities and totals', () => {
    const sale = { id: 'sale-1', cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', paymentMethod: 'card', total: 50, amountPaid: 50,
      payments: [{ id: 'payment-1', method: 'card', amount: 50 }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', refundTotal: 20, cashRefundTotal: 0,
        refunds: [{ refundId: 'refund-a', method: 'card', amount: 20, returnedAt: '2027-01-01T10:00:00.000Z',
          sourcePayments: [{ paymentId: 'payment-1', amount: 20 }] }] } };
    expect(readCancellationFinancialEvidence(sale).complete).toBe(true);
    const duplicateRefund = { ...sale, cancellationFinancials: { ...sale.cancellationFinancials,
      refundTotal: 60, refunds: [{ refundId: 'refund-b', method: 'card', amount: 30, returnedAt: '2027-01-01T10:00:00.000Z', sourcePayments: [{ paymentId: 'payment-1', amount: 30 }] },
        { refundId: 'refund-c', method: 'card', amount: 30, returnedAt: '2027-01-01T10:00:00.000Z', sourcePayments: [{ paymentId: 'payment-1', amount: 30 }] }] } };
    expect(readCancellationFinancialEvidence(duplicateRefund)).toMatchObject({ complete: false, reason: 'refund_source_reused' });
  });

  it.each([
    ['missing cancellation identity', { cancellationId: undefined }, 'cancellation_identity_missing'],
    ['conflicting cancellation aliases', { cancellation_id: 'other-cancel' }, 'cancellation_identity_conflict'],
    ['compensated refund total aliases', { refund_total: '0' }, 'refund_total_invalid_or_ambiguous'],
    ['ambiguous refund source aliases', { refunds: [{ refundId: 'refund-a', method: 'card', amount: 10,
      returnedAt: '2027-01-01T10:00:00.000Z', sourcePayments: [{ paymentId: 'payment-1', amount: 10 }],
      source_payments: [{ paymentId: 'other-payment', amount: 10 }] }] }, 'refund_sources_missing_or_ambiguous'],
    ['negative source allocation', { refunds: [{ refundId: 'refund-a', method: 'card', amount: 10, returnedAt: '2027-01-01T10:00:00.000Z',
      sourcePayments: [{ paymentId: 'payment-1', amount: -10 }] }] }, 'refund_source_invalid'],
    ['conflicting refund dates', { refunds: [{ refundId: 'refund-a', method: 'card', amount: 10, returnedAt: '2027-01-02T10:00:00.000Z',
      sourcePayments: [{ paymentId: 'payment-1', amount: 10 }] }] }, 'refund_date_missing_or_conflicting'],
    ['reused source allocation', { refunds: [
      { method: 'card', amount: 10, refundId: 'refund-a', returnedAt: '2027-01-01T10:00:00.000Z', sourcePayments: [{ paymentId: 'payment-1', amount: 10 }] },
      { method: 'card', amount: 10, refundId: 'refund-b', returnedAt: '2027-01-01T10:00:00.000Z', sourcePayments: [{ paymentId: 'payment-1', amount: 10 }] }
    ] }, 'refund_source_reused']
  ])('rejects %s instead of certifying compensated or ambiguous evidence', (_label, patch, reason) => {
    const sale = { id: 'sale-1', cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', status: 'cancelled', paymentMethod: 'card', total: 50,
      payments: [{ id: 'payment-1', method: 'card', amount: 50 }], cancellationFinancials: {
        version: 1, cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', refundTotal: 10, cashRefundTotal: 0,
      refunds: [{ method: 'card', amount: 10, refundId: 'refund-a', returnedAt: '2027-01-01T10:00:00.000Z',
          sourcePayments: [{ paymentId: 'payment-1', amount: 10 }] }]
      } };
    const next = { ...sale, cancellationFinancials: { ...sale.cancellationFinancials, ...patch } };
    expect(readCancellationFinancialEvidence(next)).toMatchObject({ complete: false, reason });
  });

  it('treats arbitrary inventory event ids as unknown until execution matches the original restock plan', () => {
    const base = { id: 'sale-1', status: 'cancelled', items: [{ lineId: 'line-1', id: 'product-1', parentId: 'product-1', quantity: 2 }],
      cancellationDisposition: [{ lineId: 'line-1', itemIndex: 0, itemId: 'product-1', productId: 'product-1', quantity: 2, action: 'restock' }],
      inventoryRestored: true, inventoryReversalEventIds: ['some-event'] };
    expect(summarizeCancellationDisposition(base)).toMatchObject({ restorationEvidence: false, executionState: 'unknown' });
    const event = { id: 'some-event', type: 'INVENTORY_REVERSAL', productId: 'product-1', saleId: 'sale-1',
      operationId: 'cancel: sale-1', delta: 2,
      restoredTargets: [{ type: 'product', id: 'product-1', productId: 'product-1', restoredQuantity: 2 }] };
    const executed = { ...base, cancellationId: 'cancel: sale-1', inventoryDispositionExecution: {
      version: 1, cancellationId: 'cancel: sale-1', appliedAt: '2027-01-01T12:00:00.000Z',
      originalItems: [{ lineId: 'line-1', itemId: 'product-1', productId: 'product-1', quantity: 2, saleQuantity: 2 }],
      eventIds: ['some-event'], events: [event]
    } };
    expect(summarizeCancellationDisposition(executed)).toMatchObject({ restorationEvidence: true, executionState: 'complete', allReturned: true });
    const durableEvent = { ...event, reversesType: 'INVENTORY_DEDUCTION', timestamp: '2027-01-01T12:00:00.000Z' };
    expect(summarizeCancellationDisposition(executed, [durableEvent]))
      .toMatchObject({ restorationEvidence: true, executionState: 'complete', allReturned: true });
    expect(summarizeCancellationDisposition(executed, [{ ...durableEvent, delta: 1 }]))
      .toMatchObject({ restorationEvidence: false, executionState: 'unknown', allReturned: false });
    const partial = { ...executed, inventoryDispositionExecution: { ...executed.inventoryDispositionExecution,
      events: [{ ...event, delta: 1, restoredTargets: [{ type: 'product', id: 'product-1', productId: 'product-1', restoredQuantity: 1 }] }] } };
    expect(summarizeCancellationDisposition(partial)).toMatchObject({ restorationEvidence: true, executionState: 'partial', allReturned: false });
    const wrongPlan = { ...executed, cancellationDisposition: [{ ...executed.cancellationDisposition[0], quantity: 1 }] };
    expect(summarizeCancellationDisposition(wrongPlan)).toMatchObject({
      restorationEvidence: false, executionState: 'plan_incomplete', allReturned: false
    });
  });

  it('reads the pre-R1 cancellation v1 writer shape without requiring fields that writer never stored', () => {
    const sale = {
      id: 'nexo-legacy-sale-fixture', status: 'cancelled', timestamp: '2027-01-01T10:00:00.000Z',
      total: '40', amountPaid: '40', paymentMethod: 'card',
      payments: [{ id: 'nexo-legacy-tender', method: 'card', amount: '40' }],
      cancellationId: 'cancel:nexo-legacy-sale-fixture', cancelledAt: '2027-01-01T11:00:00.000Z',
      cancellationFinancials: {
        version: 1, cancellationId: 'cancel:nexo-legacy-sale-fixture', cancelledAt: '2027-01-01T11:00:00.000Z',
        refundTotal: '40', cashRefundTotal: '0', cashRefundSessionId: null, cashRefundMovementId: null,
        refunds: [{ method: 'card', amount: '40', returnedAt: '2027-01-01T11:00:00.000Z',
          cashSessionId: null, cashMovementId: null,
          sourcePayments: [{ paymentId: 'nexo-legacy-tender', amount: '40' }] }]
      }
    };
    const evidence = readCancellationFinancialEvidence(sale);
    expect(evidence).toMatchObject({ complete: true, refundTotal: expect.anything(),
      refunds: [{ method: 'card', amount: expect.anything(), identitySource: 'legacy_source_signature' }] });
  });

  it('reconstructs legacy restitution only from matching durable reversal events, never event ids alone', () => {
    const sale = { id: 'legacy-restock-sale', status: 'cancelled', cancellationId: 'legacy-restock-cancel',
      cancelledAt: '2026-11-08T11:00:00.000Z',
      items: [{ id: 'product-legacy', lineId: 'line-legacy', quantity: 2, stockDeducted: 2 }],
      cancellationDisposition: [{ lineId: 'line-legacy', itemIndex: 0, itemId: 'product-legacy',
        productId: 'product-legacy', quantity: 2, action: 'restock' }],
      inventoryRestored: true, inventoryReversalEventIds: ['legacy-event-1'] };
    const event = { id: 'legacy-event-1', type: 'INVENTORY_REVERSAL', productId: 'product-legacy',
      saleId: sale.id, operationId: sale.cancellationId, delta: 2,
      reversesType: 'INVENTORY_DEDUCTION', sourceBatchIds: [], timestamp: sale.cancelledAt };
    expect(summarizeCancellationDisposition(sale, [event]))
      .toMatchObject({ restorationEvidence: true, executionState: 'complete', allReturned: true });
    expect(summarizeCancellationDisposition(sale, [{ ...event, saleId: 'another-sale' }]))
      .toMatchObject({ restorationEvidence: false, executionState: 'unknown', allReturned: false });
    expect(summarizeCancellationDisposition(sale, [])).toMatchObject({ restorationEvidence: false, allReturned: false });
  });

  it('keeps legacy multi-batch restitution unknown when the historical event has no per-batch quantities', () => {
    const sale = { id: 'legacy-multi-batch-sale', status: 'cancelled', cancellationId: 'legacy-multi-batch-cancel',
      cancelledAt: '2027-01-01T11:00:00.000Z',
      items: [{ id: 'product-batches', lineId: 'line-batches', quantity: 2, stockDeducted: 2,
        batchesUsed: [{ batchId: 'batch-a', quantity: 1 }, { batchId: 'batch-b', quantity: 1 }] }],
      cancellationDisposition: [{ lineId: 'line-batches', itemIndex: 0, itemId: 'product-batches',
        productId: 'product-batches', quantity: 2, action: 'restock' }],
      inventoryReversalEventIds: ['legacy-batch-reversal'] };
    const event = { id: 'legacy-batch-reversal', type: 'INVENTORY_REVERSAL', productId: 'product-batches',
      saleId: sale.id, operationId: sale.cancellationId, reversesType: 'INVENTORY_DEDUCTION',
      delta: 2, sourceBatchIds: ['batch-a', 'batch-b'], timestamp: sale.cancelledAt };
    expect(summarizeCancellationDisposition(sale, [event]))
      .toMatchObject({ restorationEvidence: false, executionState: 'unknown', allReturned: false });
  });

  it('turns malformed money and quantities into incomplete evidence without throwing', () => {
    const malformed = {
      id: 'malformed-cancel', status: 'cancelled', cancellationId: 'malformed-cancel-id',
      cancelledAt: '2027-01-01T11:00:00.000Z', total: 40, paymentMethod: 'card',
      payments: [{ id: 'malformed-tender', method: 'card', amount: 40 }],
      cancellationFinancials: { version: 1, cancellationId: 'malformed-cancel-id',
        cancelledAt: '2027-01-01T11:00:00.000Z', refundTotal: Symbol('bad-money'), cashRefundTotal: 0,
        refunds: [{ method: 'card', amount: 1, returnedAt: '2027-01-01T11:00:00.000Z',
          sourcePayments: [{ paymentId: 'malformed-tender', amount: 1 }] }] }
    };
    expect(() => readCancellationFinancialEvidence(malformed)).not.toThrow();
    expect(readCancellationFinancialEvidence(malformed)).toMatchObject({ complete: false, reason: 'refund_total_invalid_or_ambiguous' });
    expect(() => summarizeCancellationDisposition({
      id: 'bad-quantity-sale', items: [{ id: 'bad-quantity-product', quantity: Symbol('bad-quantity') }],
      cancellationDisposition: [{ lineId: 'line-bad', itemIndex: 0, itemId: 'bad-quantity-product',
        productId: 'bad-quantity-product', action: 'restock', quantity: Symbol('bad-quantity') }]
    })).not.toThrow();
    expect(summarizeCancellationDisposition({
      id: 'bad-quantity-sale', items: [{ id: 'bad-quantity-product', quantity: Symbol('bad-quantity') }],
      cancellationDisposition: [{ lineId: 'line-bad', itemIndex: 0, itemId: 'bad-quantity-product',
        productId: 'bad-quantity-product', action: 'restock', quantity: Symbol('bad-quantity') }]
    })).toMatchObject({ executionState: 'plan_incomplete', restorationEvidence: false });
  });

  it('does not select one of contradictory sale identities when a Cloud identity is also present', () => {
    const sale = { id: 'local-sale-1', localSaleId: 'another-local-sale', cloudSaleId: 'cloud-sale-1',
      cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', paymentMethod: 'card', total: 10,
      payments: [{ id: 'payment-1', method: 'card', amount: 10 }], cancellationFinancials: {
        version: 1, cancellationId: 'cancel-1', cancelledAt: '2027-01-01T10:00:00.000Z', refundTotal: 0, cashRefundTotal: 0, refunds: []
      } };
    expect(readCancellationFinancialEvidence(sale)).toMatchObject({
      complete: false, reason: 'sale_identity_missing_or_ambiguous'
    });
  });
});
