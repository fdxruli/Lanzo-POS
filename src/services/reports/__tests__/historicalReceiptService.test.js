import { describe, expect, it, vi } from 'vitest';
import { reportsMapper } from '../reportsMapper';
import {
  buildHistoricalReceiptModel,
  buildHistoricalReceiptPrintHtml,
  createHistoricalReceiptService,
  formatHistoricalMoney,
  isHistoricalCommercialReference
} from '../historicalReceiptService';

const localSale = (overrides = {}) => ({
  id: 'local-sale-01',
  status: 'closed',
  timestamp: '2026-06-12T18:30:00.000Z',
  businessNameSnapshot: 'Abarrotes Muse',
  currency: 'MXN',
  posFolio: 'POS-0148',
  folio: 'FIN-8814',
  total: '15.00',
  subtotal: '15.00',
  discount: '0.00',
  taxTotal: '0.00',
  paymentMethod: 'mixed',
  amountPaid: '15.00',
  items: [{ name: 'Producto histórico', quantity: '1.5', unit: 'kg', unitPrice: '10.00', total: '15.00' }],
  payments: [
    { method: 'cash', amount: '12.00', receivedAmount: '15.00', changeAmount: '3.00' },
    { method: 'loyalty_wallet', amount: '3.00' }
  ],
  loyaltyEarnedAmount: '0.24',
  ...overrides
});

const authorizedContext = { contextKey: 'ctx-admin-license-device-1', scope: 'mine', businessName: 'Abarrotes Muse', businessTimezone: 'America/Mexico_City' };
const authority = () => ({ capture: vi.fn(() => ({ assertCurrent: vi.fn() })) });

describe('historical receipt model', () => {
  it.each(['cash', 'card', 'transfer'])('reconciles a single %s payment without a breakdown', paymentMethod => {
    const receipt = amountPaid => buildHistoricalReceiptModel({ sale: localSale({
      total: '15.00', paymentMethod, amountPaid, payments: undefined
    }) });
    expect(receipt('15.00').canExport).toBe(true);
    expect(receipt(undefined)).toMatchObject({ state: 'partial', canExport: true });
    expect(receipt('10.00')).toMatchObject({
      state: 'unavailable', code: 'RECEIPT_PAYMENT_FINANCIAL_CONFLICT', canExport: false
    });
  });

  it('allows a recorded initial payment plus financed balance without a breakdown', () => {
    const sale = localSale({
      total: '15.00', paymentMethod: 'credit', amountPaid: '5.00', initialCreditAmount: '10.00', payments: undefined
    });
    expect(buildHistoricalReceiptModel({ sale }).canExport).toBe(true);
  });

  it('blocks underpaid cash without tenders but preserves missing evidence and credit', () => {
    const receipt = overrides => buildHistoricalReceiptModel({ sale: localSale({
      paymentMethod: 'cash', payments: undefined, amountPaid: '10', receivedAmount: '10', changeAmount: '0',
      ...overrides
    }) });
    expect(receipt({})).toMatchObject({ state: 'unavailable', canExport: false });
    expect(receipt({ amountPaid: undefined, receivedAmount: undefined })).toMatchObject({ canExport: true });
    expect(receipt({ initialCreditAmount: '5' })).toMatchObject({ canExport: true });
    expect(receipt({ paymentMethod: 'mixed_credit' })).toMatchObject({ canExport: true });
  });

  it('checks applied price against net amount without a line subtotal', () => {
    const receipt = (item, overrides = {}) => buildHistoricalReceiptModel({ sale: localSale({
      items: [{ name: 'Muse', quantity: '1', unitPrice: '200', total: '15', discountAmount: '0', ...item }],
      ...overrides
    }) });
    expect(receipt({})).toMatchObject({ state: 'unavailable', canExport: false });
    expect(receipt({ quantity: '1.5', unitPrice: '11', discountAmount: '1.5' },
      { subtotal: '16.5', discount: '1.5' }).canExport).toBe(true);
    expect(receipt({ unitPrice: '15', splitBasePrice: '14.99', splitRoundingAdjustment: '0.01' }).canExport).toBe(true);
    expect(receipt({ unitPrice: '15.01', split_rounding_adjustment: '-0.01' }).canExport).toBe(true);
    expect(receipt({ unitPrice: '14.99', splitRoundingAdjustment: '0.01' }).canExport).toBe(true);
  });

  it('keeps the original total, applied cash, wallet redemption, reward, received cash and change separate', () => {
    const result = buildHistoricalReceiptModel({ sale: localSale(), businessTimezone: authorizedContext.businessTimezone });

    expect(result.state).toBe('partial');
    expect(result.canExport).toBe(true);
    expect(result.model.total.exact).toBe('15');
    expect(result.model.reference.primary).toMatchObject({ kind: 'operational', value: 'POS-0148' });
    expect(result.model.paymentMethods.map(({ methodKey, amount }) => [methodKey, amount])).toEqual([
      ['cash', '12'], ['loyalty_wallet', '3']
    ]);
    expect(result.model.paymentMethods[0]).toMatchObject({ receivedAmount: '15', changeAmount: '3' });
    expect(result.model.financialFields).toContainEqual(expect.objectContaining({
      label: 'Recompensa registrada (hecho separado)', exact: '0.24'
    }));
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({
      label: 'Total comercial original', value: '$15.00'
    }));
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({
      label: 'Monedero aplicado 2', value: '$3.00'
    }));
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({
      label: 'Recompensa registrada (hecho separado)', value: '$0.24'
    }));
    expect(JSON.stringify(result.model)).not.toContain('customerId');
    expect(JSON.stringify(result.model)).not.toContain('local-sale-01');
  });

  it.each(['credited', 'reversed'])('projects one FIN01 reward across receipt formats (%s)', status => {
    const raw = localSale({ loyaltyEarnedAmount: undefined, loyalty_earned_amount: '0.240000',
      loyalty_reward_status: status, source_mode: 'cloud_committed', sold_at: '2026-06-12T18:30:00Z' });
    const map = row => reportsMapper.normalizeSalesFinalHistoryPayload({ rows: [row] }).rows[0];
    const sale = map(map(raw));
    const { model } = buildHistoricalReceiptModel({ sale, sourceMode: 'cloud_final', businessTimezone: authorizedContext.businessTimezone });
    const html = buildHistoricalReceiptPrintHtml(model);
    for (const value of ['$15.00', '$12.00', '$3.00', '$0.24']) {
      expect(model.imageModel.rows.some(row => row.value === value)).toBe(true);
      expect(html).toContain(value);
    }
    expect(model.financialFields.filter(field => field.exact === '0.24')).toHaveLength(1);
    expect(html.includes('revertida')).toBe(status === 'reversed');
  });

  it('rejects contradictory reward evidence', () => {
    for (const extra of [{ loyalty_reward_status: 'conflict' }, { loyalty_earned_amount: '1' }]) {
      expect(buildHistoricalReceiptModel({ sale: localSale(extra) }).canExport).toBe(false);
    }
  });

  it('preserves explicit zero, but never supplies a missing reward or amount', () => {
    const explicitZero = buildHistoricalReceiptModel({
      sale: localSale({ loyaltyEarnedAmount: '0.00' }),
      businessTimezone: authorizedContext.businessTimezone
    });
    const omitted = buildHistoricalReceiptModel({
      sale: localSale({ loyaltyEarnedAmount: undefined, payments: [
        { method: 'cash', amount: '12.00', receivedAmount: '15.00', changeAmount: '3.00' },
        { method: 'loyalty_wallet', amount: '3.00' }
      ] }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(explicitZero.model.financialFields).toContainEqual(expect.objectContaining({
      label: 'Recompensa registrada (hecho separado)', exact: '0'
    }));
    expect(omitted.model.financialFields.some((field) => field.label.startsWith('Recompensa'))).toBe(false);
    expect(omitted.warnings.join(' ')).toContain('Recompensa no disponible en esta fuente histórica');
    expect(omitted.model.total.exact).toBe('15');
  });

  it('does not mutate the durable sale snapshot while normalizing financial values', () => {
    const sale = localSale({
      payments: [{ method: 'cash', amount: '15.00', receivedAmount: '20.00', changeAmount: '5.00' }]
    });
    const before = structuredClone(sale);
    buildHistoricalReceiptModel({ sale, businessTimezone: authorizedContext.businessTimezone });
    expect(sale).toEqual(before);
  });

  it('keeps initial credit independent from later balance changes and distinguishes zero initial payment', () => {
    const credit = buildHistoricalReceiptModel({
      sale: localSale({
        paymentMethod: 'fiado',
        payments: [{ method: 'credit', amount: '15.00' }],
        initialAmountPaid: '0.00',
        amountPaid: '0.00',
        initialCreditAmount: '15.00',
        saldoPendiente: '0.00'
      }),
      businessTimezone: authorizedContext.businessTimezone
    });
    const partialCredit = buildHistoricalReceiptModel({
      sale: localSale({
        paymentMethod: 'credit',
        payments: [{ method: 'cash', amount: '5.00' }, { method: 'credit', amount: '10.00' }],
        initialAmountPaid: '5.00',
        amountPaid: '5.00',
        initialCreditAmount: '10.00',
        saldoPendiente: '0.00'
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(credit.state).toBe('partial');
    expect(credit.model.financialFields).toContainEqual(expect.objectContaining({ label: 'Pago inicial aplicado', exact: '0' }));
    expect(credit.model.financialFields).toContainEqual(expect.objectContaining({ label: 'Crédito originado al vender', exact: '15' }));
    expect(partialCredit.model.financialFields).toContainEqual(expect.objectContaining({ label: 'Pago inicial aplicado', exact: '5' }));
    expect(partialCredit.model.financialFields).toContainEqual(expect.objectContaining({ label: 'Crédito originado al vender', exact: '10' }));
    expect(JSON.stringify(partialCredit.model)).not.toContain('saldoPendiente');
  });

  it('blocks contradictory payment and line data instead of repairing it', () => {
    const paymentConflict = buildHistoricalReceiptModel({
      sale: localSale({ payments: [{ method: 'cash', amount: '14.99' }, { method: 'loyalty_wallet', amount: '3.00' }] }),
      businessTimezone: authorizedContext.businessTimezone
    });
    const lineConflict = buildHistoricalReceiptModel({
      sale: localSale({ items: [{ name: 'Item', quantity: '1', unitPrice: '-1', total: '15' }] }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(paymentConflict.state).toBe('unavailable');
    expect(paymentConflict.canExport).toBe(false);
    expect(lineConflict.state).toBe('unavailable');
    expect(lineConflict.canExport).toBe(false);
  });

  it('blocks a payment breakdown that contradicts the recorded initial applied amount', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        payments: [{ method: 'cash', amount: '15.00', receivedAmount: '15.00', changeAmount: '0.00' }],
        amountPaid: '10.00'
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.state).toBe('unavailable');
    expect(result.canExport).toBe(false);
    expect(result.code).toBe('RECEIPT_PAYMENT_FINANCIAL_CONFLICT');
    expect(result.reason).toContain('importe aplicado');
  });

  it('keeps an incomplete legacy payment breakdown partial without inventing a tender', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({ paymentMethod: 'mixed', amountPaid: '10.00', payments: undefined }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.canExport).toBe(true);
    expect(result.model.paymentMethods).toEqual([]);
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({
      label: 'Medio de pago registrado', value: 'Mixto'
    }));
    expect(result.model.warnings.join(' ')).toContain('desglose de medios de pago');
  });

  it('blocks conflicting payment method aliases and conflicting tender aggregates', () => {
    const methodConflict = buildHistoricalReceiptModel({
      sale: localSale({ payments: [{ method: 'cash', paymentMethod: 'card', amount: '15.00' }] }),
      businessTimezone: authorizedContext.businessTimezone
    });
    const receivedConflict = buildHistoricalReceiptModel({
      sale: localSale({
        amountPaid: '15.00',
        receivedAmount: '21.00',
        changeAmount: '5.00',
        payments: [{ method: 'cash', amount: '15.00', receivedAmount: '20.00', changeAmount: '5.00' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(methodConflict.canExport).toBe(false);
    expect(methodConflict.code).toBe('RECEIPT_PAYMENT_FINANCIAL_CONFLICT');
    expect(receivedConflict.canExport).toBe(false);
    expect(receivedConflict.reason).toContain('recibido total');
  });

  it('keeps cash received and change separate from the applied amount', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        amountPaid: '15.00',
        payments: [{ method: 'cash', amount: '15.00', receivedAmount: '20.00', changeAmount: '5.00' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.canExport).toBe(true);
    expect(result.model.paymentMethods[0]).toMatchObject({ amount: '15', receivedAmount: '20', changeAmount: '5' });
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({ label: 'Dinero recibido', value: '$20.00' }));
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({ label: 'Cambio entregado', value: '$5.00' }));
  });

  it('accepts canonical card and transfer aliases and a mixed initial credit without changing the sale total', () => {
    for (const method of ['card', 'tarjeta', 'transfer', 'spei']) {
      const result = buildHistoricalReceiptModel({
        sale: localSale({
          amountPaid: '15.00',
          paymentMethod: method,
          payments: [{ payment_method: method, total: '15.00' }]
        }),
        businessTimezone: authorizedContext.businessTimezone
      });
      expect(result.canExport).toBe(true);
      expect(result.model.total.exact).toBe('15');
    }

    const partialCredit = buildHistoricalReceiptModel({
      sale: localSale({
        paymentMethod: 'fiado',
        initialAmountPaid: '5.00',
        amountPaid: '5.00',
        initialCreditAmount: '10.00',
        paymentBreakdown: [{ method: 'efectivo', amount: '5.00' }],
        payments: undefined
      }),
      businessTimezone: authorizedContext.businessTimezone
    });
    expect(partialCredit.canExport).toBe(true);
    expect(partialCredit.model.total.exact).toBe('15');
    expect(partialCredit.model.financialFields).toContainEqual(expect.objectContaining({
      label: 'Crédito originado al vender', exact: '10'
    }));

    const conflictingCredit = buildHistoricalReceiptModel({
      sale: localSale({
        paymentMethod: 'fiado',
        initialAmountPaid: '5.00',
        amountPaid: '5.00',
        initialCreditAmount: '11.00',
        payments: [{ method: 'cash', amount: '5.00' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });
    expect(conflictingCredit.canExport).toBe(false);
    expect(conflictingCredit.reason).toContain('no concilian');
  });

  it('blocks sale-level totals that contradict a complete original line snapshot', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        subtotal: '15.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        total: '15.00',
        items: [{ name: 'Artículo sintético', quantity: '1', unitPrice: '200.00', total: '200.00' }],
        payments: [{ method: 'cash', amount: '15.00', receivedAmount: '15.00', changeAmount: '0.00' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.state).toBe('unavailable');
    expect(result.canExport).toBe(false);
    expect(result.code).toBe('RECEIPT_LINE_FINANCIAL_CONFLICT');
    expect(result.reason).toContain('partidas');
  });

  it('reconciles line discounts and fractional quantities from stored amounts only', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        subtotal: '15.00',
        discount: '1.50',
        discountTotal: '1.50',
        lineDiscountTotal: '1.50',
        total: '13.50',
        amountPaid: '13.50',
        payments: [{ method: 'tarjeta', amount: '13.50' }],
        items: [{
          name: 'Presentación con descuento',
          quantity: '1.5',
          unitPrice: '10.00',
          lineSubtotal: '15.00',
          lineTotal: '13.50',
          discountAmount: '1.50',
          variantName: 'Tamaño histórico'
        }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.canExport).toBe(true);
    expect(result.model.items[0]).toMatchObject({ quantity: '1.5', total: '13.5', discount: '1.5', variant: 'Tamaño histórico' });
    expect(result.model.total.exact).toBe('13.5');
  });

  it('blocks an applied unit price that contradicts its stored fractional line subtotal', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        items: [{ name: 'Fracción sintética', quantity: '1.5', unitPrice: '10.00', lineSubtotal: '14.99', lineTotal: '14.99' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.canExport).toBe(false);
    expect(result.code).toBe('RECEIPT_LINE_FINANCIAL_CONFLICT');
  });

  it('reconciles both line and sale discounts without applying either twice', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({
        subtotal: '15.00',
        discount: '2.50',
        discountTotal: '2.50',
        lineDiscountTotal: '1.50',
        total: '12.50',
        amountPaid: '12.50',
        payments: [{ method: 'card', amount: '12.50' }],
        items: [{
          name: 'Descuento combinado', quantity: '1.5', unitPrice: '10.00', lineSubtotal: '15.00',
          lineTotal: '13.50', discountAmount: '1.50'
        }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.canExport).toBe(true);
    expect(result.model.total.exact).toBe('12.5');
    expect(result.model.items[0].total).toBe('13.5');
    expect(result.model.items[0].discount).toBe('1.5');
  });

  it('treats an explicit invalid initial payment as a conflict rather than as missing evidence', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({ abono: '-1.00' }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(result.state).toBe('unavailable');
    expect(result.canExport).toBe(false);
    expect(result.reason).toContain('contradictorios o inválidos');
  });

  it('does not accept UUID versions 4 or 7, durable IDs, or internal aliases as commercial folios', () => {
    const sale = { id: 'sale_technical_91' };
    expect(isHistoricalCommercialReference('018f5f5e-7b2c-7abc-9def-0123456789ab', sale)).toBe(false);
    expect(isHistoricalCommercialReference('f47ac10b-58cc-4372-a567-0e02b2c3d479', sale)).toBe(false);
    expect(isHistoricalCommercialReference('sale_technical_91', sale)).toBe(false);
    expect(isHistoricalCommercialReference('ldg_alias_17', sale)).toBe(false);
    expect(isHistoricalCommercialReference('SPLIT-group-91', sale)).toBe(false);
    expect(isHistoricalCommercialReference('POS-0148', sale)).toBe(true);
  });

  it('blocks pending, shadow, split parent, returned and archived sales; canceled rows remain consultation only', () => {
    const cases = [
      { sale: localSale({ status: 'pending' }), reason: 'pendiente' },
      { sale: localSale({ sourceMode: 'shadow' }), reason: 'shadow' },
      { sale: localSale({ type: 'split_parent', splitChildIds: ['child-1'] }), reason: 'padre' },
      { sale: localSale({ returnStatus: 'partially_refunded' }), reason: 'devolución' },
      { sale: localSale({ archivedAt: '2026-06-13T00:00:00Z' }), reason: 'archivada' }
    ];
    cases.forEach(({ sale }) => expect(buildHistoricalReceiptModel({ sale, businessTimezone: authorizedContext.businessTimezone }).canExport).toBe(false));

    const canceled = buildHistoricalReceiptModel({
      sale: localSale({ status: 'cancelled' }),
      businessTimezone: authorizedContext.businessTimezone
    });
    expect(canceled.model.statusLabel).toBe('Venta cancelada');
    expect(canceled.canExport).toBe(false);
    expect(canceled.model.canConsult).toBe(true);
    expect(canceled.model.canExportCancellation).toBe(false);
    const cloudCanceled = buildHistoricalReceiptModel({
      sale: localSale({ status: 'cancelled', sourceMode: 'cloud_committed', sourceModeKnown: true,
        cashReversalStatus: 'not_required', inventoryReversalStatus: 'applied', creditReversalStatus: 'not_applied' }),
      sourceMode: 'cloud_final', businessName: 'Farmacia Nexo', businessTimezone: authorizedContext.businessTimezone
    });
    expect(cloudCanceled.model.canExport).toBe(false);
    expect(cloudCanceled.model.canExportCancellation).toBe(true);
  });

  it.each(['applied', 'pending', 'unknown'])('keeps a live sale behind the reversal barrier for %s evidence', status => {
    const result = buildHistoricalReceiptModel({ sale: localSale({
      cashReversalStatus: status,
      reversalStatusReason: `cash ${status}`
    }) });
    expect(result).toMatchObject({ state: 'unavailable', canExport: false });
    expect(result.reason).toContain(status);
  });

  it('keeps a live sale blocked when reversal status aliases contradict each other', () => {
    const result = buildHistoricalReceiptModel({ sale: localSale({
      cashReversalStatus: 'none', cash_reversal_status: 'applied'
    }) });
    expect(result).toMatchObject({ state: 'unavailable', canExport: false });
    expect(result.reason).toContain('aliases contradictorios');
  });

  it('keeps an authorized stale snapshot consultable while its export remains disabled', () => {
    const result = buildHistoricalReceiptModel({ sale: localSale(), stale: true,
      snapshotAt: '2026-06-12T19:00:00.000Z', businessTimezone: authorizedContext.businessTimezone });
    expect(result.model).toMatchObject({ canConsult: true, canExport: false, canExportCancellation: false });
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({ label: 'Total comercial original' }));
  });

  it('allows consultation and explicitly identified cancellation export without exporting a live sale', async () => {
    const sale = localSale({
      status: 'cancelled',
      cancellationId: 'cancel:local-sale-01', cancelledAt: '2026-06-13T10:00:00.000Z',
      items: [{ id: 'product-1', lineId: 'line-1', name: 'Producto histórico', quantity: 1, unitPrice: '15', total: '15' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel:local-sale-01', cancelledAt: '2026-06-13T10:00:00.000Z',
        refundTotal: '0', cashRefundTotal: '0', refunds: [] },
      cancellationDisposition: [{ lineId: 'line-1', itemIndex: 0, itemId: 'product-1', productId: 'product-1', action: 'restock', quantity: 1 }],
      inventoryRestored: true,
      inventoryReversalEventIds: ['inventory-reversal-1'],
      inventoryDispositionExecution: {
        version: 1, cancellationId: 'cancel:local-sale-01', appliedAt: '2026-06-13T10:00:00.000Z',
        originalItems: [{ lineId: 'line-1', itemId: 'product-1', productId: 'product-1', quantity: 1, saleQuantity: 1 }],
        eventIds: ['inventory-reversal-1'],
        events: [{ id: 'inventory-reversal-1', type: 'INVENTORY_REVERSAL', productId: 'product-1',
          saleId: 'local-sale-01', operationId: 'cancel:local-sale-01', delta: 1,
          restoredTargets: [{ type: 'product', id: 'product-1', productId: 'product-1', restoredQuantity: 1 }] }]
      }
    });
    const localSales = { getSalesByIds: vi.fn(async () => [sale]) };
    const durableInventoryEvent = { ...sale.inventoryDispositionExecution.events[0],
      reversesType: 'INVENTORY_DEDUCTION', timestamp: '2026-06-13T10:00:00.000Z' };
    const getInventoryEventsByIds = vi.fn(async (ids) => ids.map((id) => id === durableInventoryEvent.id
      ? durableInventoryEvent : undefined));
    const service = createHistoricalReceiptService({ authority: authority(), getContext: () => authorizedContext,
      localSales, getInventoryEventsByIds });
    const result = await service.resolve({ selectedSale: { id: sale.id }, source: { mode: 'local' }, contextKey: authorizedContext.contextKey });
    await expect(result.assertCurrent()).resolves.toBe(true);
    await expect(result.assertExportable()).resolves.toBe(true);
    expect(result.model.canExport).toBe(false);
    expect(result.model.canExportCancellation).toBe(true);
    expect(result.model.statusLabel).toBe('Venta cancelada');
    expect(result.model.cancellation.inventory.inventoryText).toContain('completamente');
    expect(getInventoryEventsByIds).toHaveBeenCalledWith(['inventory-reversal-1']);
  });

  it('does not let contradictory cancellation identity aliases use the Cloud cancellation exception', () => {
    const result = buildHistoricalReceiptModel({ sale: localSale({
      status: 'cancelled', sourceMode: 'cloud_committed', sourceModeKnown: true,
      cancellationId: 'cancel-current', cancellation_id: 'cancel-other',
      cashReversalStatus: 'applied', inventoryReversalStatus: 'applied', creditReversalStatus: 'applied'
    }), sourceMode: 'cloud_final' });
    expect(result.model).toMatchObject({ canExport: false, canExportCancellation: false });
  });

  it('does not let recognized Cloud reversals bypass a present but incomplete financial snapshot', () => {
    const result = buildHistoricalReceiptModel({ sale: localSale({
      status: 'cancelled', sourceMode: 'cloud_committed', sourceModeKnown: true,
      cancellationId: 'cancel-current', cancelledAt: '2026-06-13T10:00:00.000Z',
      cancellationFinancials: { version: 1, refundTotal: '0', cashRefundTotal: '0', refunds: [] },
      cashReversalStatus: 'applied', inventoryReversalStatus: 'applied', creditReversalStatus: 'not_required'
    }), sourceMode: 'cloud_final' });
    expect(result.model).toMatchObject({ canConsult: true, canExport: false, canExportCancellation: false });
    expect(result.model.warnings.join(' ')).toContain('cancellation_identity_missing');
  });

  it('respects an applied Cloud inventory reversal when detail is unavailable and rejects a contradictory no-return plan', () => {
    const base = localSale({
      status: 'cancelled', sourceMode: 'cloud_committed', sourceModeKnown: true,
      cloudSaleId: 'cloud-cancelled-applied-1', cancellationId: 'cloud-cancel-1',
      cancelledAt: '2026-06-13T10:00:00.000Z',
      cancellationFinancials: { version: 1, cancellationId: 'cloud-cancel-1', cancelledAt: '2026-06-13T10:00:00.000Z',
        refundTotal: '0', cashRefundTotal: '0', refunds: [] },
      cashReversalStatus: 'not_required', inventoryReversalStatus: 'applied', creditReversalStatus: 'not_required'
    });
    const applied = buildHistoricalReceiptModel({ sale: base, sourceMode: 'cloud_final' });
    expect(applied.model.canExportCancellation).toBe(true);
    expect(applied.model.cancellation.inventory.inventoryText).not.toBe('Stock no devuelto');
    expect(applied.model.cancellation.inventory.inventoryText).toMatch(/aplicada.*detalle/i);

    const contradictory = buildHistoricalReceiptModel({ sale: { ...base,
      cancellationDisposition: [{ lineId: 'line-no-return', itemIndex: 0, itemId: 'product-no-return',
        productId: 'product-no-return', action: 'no_return', quantity: 1 }]
    }, sourceMode: 'cloud_final' });
    expect(contradictory.model).toMatchObject({ canConsult: true, canExportCancellation: false });
    expect(contradictory.reason || contradictory.model.warnings.join(' ')).toMatch(/contradict|inventario/i);
  });

  it('keeps conflicting authoritative Cloud inventory aliases blocked through reportsMapper and receipt export', () => {
    const mapped = reportsMapper.normalizeSalesFinalHistoryPayload({ rows: [{
      id: 'cloud-inventory-status-conflict', status: 'cancelled', source_mode: 'cloud_committed',
      sourceMode: 'cloud_committed', timestamp: '2026-06-12T18:30:00.000Z', cancelled_at: '2026-06-13T10:00:00.000Z',
      cancellation_id: 'cloud-status-conflict-cancel', inventory_reversal_status: 'applied',
      inventoryReversalStatus: 'not_required', cash_reversal_status: 'not_required', credit_reversal_status: 'not_required',
      total: '15.00', currency: 'MXN', business_name_snapshot: 'Abarrotes Muse',
      cancellation_financials: { version: 1, cancellation_id: 'cloud-status-conflict-cancel',
        cancelled_at: '2026-06-13T10:00:00.000Z', refund_total: '0', cash_refund_total: '0', refunds: [] }
    }] }).rows[0];
    const result = buildHistoricalReceiptModel({ sale: mapped, sourceMode: 'cloud_final' });
    expect(result.model).toMatchObject({ canConsult: true, canExportCancellation: false });
    expect(result.model.cancellation.inventory).toMatchObject({
      inventoryStatus: 'conflicting_aliases', statusContradiction: true
    });
  });

  it('keeps a confirmed split child independent from its parent amount', () => {
    const child = buildHistoricalReceiptModel({
      sale: localSale({
        id: 'split-child-authorized',
        splitParentId: 'split-parent-01',
        splitGroupId: 'split-group-01',
        splitLabel: 'Mesa A',
        total: '12.00',
        subtotal: '12.00',
        amountPaid: '12.00',
        loyaltyEarnedAmount: undefined,
        items: [{ name: 'Producto hijo', quantity: '1', unitPrice: '12.00', total: '12.00' }],
        payments: [{ method: 'cash', amount: '12.00' }]
      }),
      businessTimezone: authorizedContext.businessTimezone
    });

    expect(child.canExport).toBe(true);
    expect(child.model.total.exact).toBe('12');
    expect(child.model.items).toHaveLength(1);
    expect(child.model.reference.primary.value).toBe('POS-0148');
  });

  it('renders the same receipt fields in print and escapes historical text', () => {
    const result = buildHistoricalReceiptModel({
      sale: localSale({ businessNameSnapshot: '<Muse & tienda>' }),
      businessTimezone: authorizedContext.businessTimezone
    });
    const html = buildHistoricalReceiptPrintHtml(result.model);

    expect(html).toContain('&lt;Muse &amp; tienda&gt;');
    expect(html).toContain('Total comercial original');
    expect(html).toContain('POS-0148');
    expect(html).toContain('break-inside:avoid');
  });

  it('formats exact amounts without losing fractional precision or assuming a currency', () => {
    expect(formatHistoricalMoney('12345678901234567890.125', null)).toBe('12,345,678,901,234,567,890.125');
    expect(formatHistoricalMoney('0.24', 'MXN')).toBe('$0.24');
  });
});

describe('historical receipt authorized adapter', () => {
  it('reads exactly one Free Local durable sale by ID and does not use cloud or writers', async () => {
    const sale = localSale();
    const localSales = { getSalesByIds: vi.fn().mockResolvedValue([sale]) };
    const cloudReports = { getSalesFinalHistory: vi.fn() };
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => authorizedContext,
      localSales,
      cloudReports
    });

    const result = await service.resolve({
      selectedSale: { id: sale.id },
      source: { mode: 'local', final: false },
      contextKey: authorizedContext.contextKey
    });

    expect(result.state).toBe('partial');
    expect(localSales.getSalesByIds).toHaveBeenCalledExactlyOnceWith([sale.id]);
    expect(cloudReports.getSalesFinalHistory).not.toHaveBeenCalled();
    expect(Object.keys(localSales)).toEqual(['getSalesByIds']);
  });

  it('revalidates the durable sale status before an export after the same sale is canceled', async () => {
    const sale = localSale();
    const localSales = { getSalesByIds: vi.fn(async () => [sale]) };
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => authorizedContext,
      localSales,
      cloudReports: { getSalesFinalHistory: vi.fn() }
    });
    const result = await service.resolve({
      selectedSale: { id: sale.id },
      source: { mode: 'local', final: false },
      contextKey: authorizedContext.contextKey
    });

    expect(result.model.canExport).toBe(true);
    sale.status = 'cancelled';
    await expect(result.assertCurrent()).rejects.toMatchObject({ code: 'RECEIPT_SALE_STATUS_CHANGED' });
    await expect(result.assertExportable()).rejects.toMatchObject({ code: 'RECEIPT_SALE_STATUS_CHANGED' });
    expect(localSales.getSalesByIds).toHaveBeenCalledTimes(3);
  });

  it('rejects cancellation export when its durable evidence changes after the original document was prepared', async () => {
    const sale = localSale({ status: 'cancelled', cancellationId: 'cancel:local-sale-01',
      cancelledAt: '2026-06-13T10:00:00.000Z',
      cancellationFinancials: { version: 1, cancellationId: 'cancel:local-sale-01', cancelledAt: '2026-06-13T10:00:00.000Z',
        refundTotal: '0', cashRefundTotal: '0', refunds: [] } });
    const localSales = { getSalesByIds: vi.fn(async () => [sale]) };
    const service = createHistoricalReceiptService({ authority: authority(), getContext: () => authorizedContext, localSales });
    const result = await service.resolve({ selectedSale: { id: sale.id }, source: { mode: 'local', final: false },
      contextKey: authorizedContext.contextKey });
    expect(result.model.canExportCancellation).toBe(true);
    sale.cancellationFinancials = { ...sale.cancellationFinancials, refundTotal: '1', cashRefundTotal: '0' };
    await expect(result.assertExportable()).rejects.toMatchObject({ code: 'RECEIPT_SALE_CHANGED' });
  });

  it('revalidates Cloud status through the same authorized final-history scope before an export', async () => {
    let status = 'closed';
    const cloudReports = {
      getSalesFinalHistory: vi.fn(async () => ({
        success: true,
        rows: [reportsMapper.normalizeSalesFinalHistoryPayload({ rows: [{
          id: 'cloud-sale-race-18', source_mode: 'cloud_committed', status,
          sold_at: '2026-06-12T18:30:00Z', total: '15.00', amount_paid: '15.00',
          payments: [{ method: 'cash', amount: '15.00' }]
        }] }).rows[0]],
        scope: 'mine',
        source: { mode: 'cloud_final', stale: false }
      }))
    };
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => authorizedContext,
      localSales: { getSalesByIds: vi.fn() },
      cloudReports
    });
    const result = await service.resolve({
      selectedSale: { cloudSaleId: 'cloud-sale-race-18' },
      source: { mode: 'cloud_final', final: true },
      contextKey: authorizedContext.contextKey
    });

    expect(result.model.canExport).toBe(true);
    status = 'cancelled';
    await expect(result.assertCurrent()).rejects.toMatchObject({ code: 'RECEIPT_SALE_STATUS_CHANGED' });
    expect(cloudReports.getSalesFinalHistory).toHaveBeenCalledTimes(2);
    expect(cloudReports.getSalesFinalHistory).toHaveBeenLastCalledWith(
      { scope: 'mine', search: 'cloud-sale-race-18', limit: 10, offset: 0 },
      expect.objectContaining({ strictOfficial: true, discardCachedResponse: true })
    );
  });

  it('discards a Free Local response across A to B to A actor generations', async () => {
    let generation = 1;
    let releaseRead;
    const localSales = {
      getSalesByIds: vi.fn(() => new Promise((resolve) => { releaseRead = resolve; }))
    };
    const service = createHistoricalReceiptService({
      authority: {
        capture: vi.fn(() => {
          const captured = generation;
          return {
            assertCurrent: () => {
              if (captured !== generation) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
            }
          };
        })
      },
      getContext: () => authorizedContext,
      localSales,
      cloudReports: { getSalesFinalHistory: vi.fn() }
    });
    const pending = service.resolve({
      selectedSale: { id: 'sale-a-to-b-to-a' },
      source: { mode: 'local', final: false },
      contextKey: authorizedContext.contextKey
    });
    expect(localSales.getSalesByIds).toHaveBeenCalledOnce();
    generation = 2;
    generation = 3;
    releaseRead([localSale({ id: 'sale-a-to-b-to-a' })]);

    const result = await pending;
    expect(result.status).toBe('not_authorized');
    expect(result.model).toBeNull();
  });

  it('re-reads Pro Cloud only through the current authorized final-history scope and rejects a changed context', async () => {
    const rawSale = {
      id: 'cloud-sale-18',
      source_mode: 'cloud_committed',
      status: 'closed',
      sold_at: '2026-06-12T18:30:00Z',
      folio: 'POS-18',
      total: '15.00',
      payments: []
    };
    const mapped = reportsMapper.normalizeSalesFinalHistoryPayload({ success: true, rows: [rawSale], scope: 'mine' }).rows[0];
    const cloudReports = {
      getSalesFinalHistory: vi.fn().mockResolvedValue({
        success: true,
        rows: [mapped],
        scope: 'mine',
        source: { mode: 'cloud_final', stale: false }
      })
    };
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => authorizedContext,
      localSales: { getSalesByIds: vi.fn() },
      cloudReports
    });
    const result = await service.resolve({
      selectedSale: { cloudSaleId: 'cloud-sale-18' },
      source: { mode: 'cloud_final', final: true },
      contextKey: authorizedContext.contextKey
    });

    expect(cloudReports.getSalesFinalHistory).toHaveBeenCalledWith({
      scope: 'mine', search: 'cloud-sale-18', limit: 10, offset: 0
    }, expect.objectContaining({ strictOfficial: true, discardCachedResponse: true }));
    expect(result.state).toBe('partial');
    expect(result.model.canExport).toBe(true);
    expect(result.model.total.exact).toBe('15');
    expect(result.model.items).toEqual([]);
    expect(result.warnings.join(' ')).toContain('no se consultó el catálogo actual');
  });

  it('discards a result when actor context changes during an authorized Cloud read', async () => {
    let context = authorizedContext;
    const cloudReports = {
      getSalesFinalHistory: vi.fn(async () => {
        context = { ...authorizedContext, contextKey: 'ctx-different-actor-generation' };
        return {
          success: true,
          rows: [{ id: 'cloud-sale-18', sourceMode: 'cloud_committed', sourceModeKnown: true, status: 'closed', soldAt: '2026-06-12T18:30:00Z', total: '15' }],
          scope: 'mine',
          source: { mode: 'cloud_final', stale: false }
        };
      })
    };
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => context,
      localSales: { getSalesByIds: vi.fn() },
      cloudReports
    });

    const result = await service.resolve({
      selectedSale: { cloudSaleId: 'cloud-sale-18' },
      source: { mode: 'cloud_final', final: true },
      contextKey: authorizedContext.contextKey
    });

    expect(result.status).toBe('not_authorized');
    expect(result.model).toBeNull();
  });

  it('shows an old Cloud snapshot as unverified and never lets it export', async () => {
    const cloudReports = { getSalesFinalHistory: vi.fn() };
    const staleRow = reportsMapper.normalizeSalesFinalHistoryPayload({ rows: [{
      id: 'cloud-sale-stale',
      source_mode: 'cloud_committed',
      status: 'closed',
      sold_at: '2026-06-12T18:30:00Z',
      total: '15.00',
      payments: []
    }] }, { mode: 'cache', stale: true }).rows[0];
    const service = createHistoricalReceiptService({
      authority: authority(),
      getContext: () => authorizedContext,
      localSales: { getSalesByIds: vi.fn() },
      cloudReports
    });

    const result = await service.resolve({
      selectedSale: staleRow,
      source: { mode: 'cache', final: true, stale: true, generatedAt: '2026-06-12T19:00:00Z' },
      contextKey: authorizedContext.contextKey
    });

    expect(result.state).toBe('partial');
    expect(result.model.canExport).toBe(false);
    expect(result.warnings.join(' ')).toContain('estado no verificado');
    expect(cloudReports.getSalesFinalHistory).not.toHaveBeenCalled();
  });

  it('fails closed before any repository read when the Reports capability is revoked', async () => {
    const capture = vi.fn(() => { throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' }); });
    const localSales = { getSalesByIds: vi.fn() };
    const cloudReports = { getSalesFinalHistory: vi.fn() };
    const service = createHistoricalReceiptService({
      authority: { capture },
      getContext: () => authorizedContext,
      localSales,
      cloudReports
    });
    const result = await service.resolve({
      selectedSale: { id: 'sale-report-revoked' },
      source: { mode: 'local' },
      contextKey: authorizedContext.contextKey
    });

    expect(result.status).toBe('not_authorized');
    expect(localSales.getSalesByIds).not.toHaveBeenCalled();
    expect(cloudReports.getSalesFinalHistory).not.toHaveBeenCalled();
  });
});

describe('Cloud history mapper receipt provenance', () => {
  it('uses the current Cloud line and payment snapshots without filling unavailable tax, unit price or reward', () => {
    const mapped = reportsMapper.normalizeSalesFinalHistoryPayload({
      rows: [{
        id: 'cloud-sale-synthetic-108',
        source_mode: 'cloud_committed',
        status: 'closed',
        sold_at: '2026-10-02T16:20:00Z',
        folio: 'V-000108',
        total: '15.00',
        amount_paid: '15.00',
        items_count: 1,
        items: [{ product_name: 'Artículo sintético', quantity: '1.5', line_total: '15.00', discount_amount: '0.00' }],
        payments: [
          { method: 'cash', amount: '12.00', received_amount: '15.00', change_amount: '3.00' },
          { method: 'loyalty_wallet', amount: '3.00' }
        ]
      }]
    }).rows[0];
    const result = buildHistoricalReceiptModel({
      sale: mapped,
      sourceMode: 'cloud_final',
      businessName: 'Abarrotes Muse',
      businessTimezone: 'America/Mexico_City'
    });

    expect(result.model.total.exact).toBe('15');
    expect(result.model.items[0]).toMatchObject({
      name: 'Artículo sintético', quantity: '1.5', total: '15', discount: '0'
    });
    expect(result.model.provenance).toMatchObject({
      sourceMode: 'sale.source_mode',
      status: 'sale.status',
      soldAt: 'sale.sold_at',
      total: 'sale.total',
      lines: 'sale.items',
      payments: 'sale.payments'
    });
    expect(result.model.provenance.lineFields[0]).toMatchObject({
      name: 'product_name', quantity: 'quantity', total: 'line_total', discount: 'discount_amount'
    });
    expect(result.model.provenance.paymentFields[0]).toMatchObject({
      method: 'method', amount: 'amount', receivedAmount: 'received_amount', changeAmount: 'change_amount'
    });
    expect(result.model.items[0].unitPrice).toBeNull();
    expect(result.model.items[0].tax).toBeNull();
    expect(result.model.paymentMethods.map(({ methodKey, amount }) => [methodKey, amount])).toEqual([
      ['cash', '12'], ['loyalty_wallet', '3']
    ]);
    expect(result.model.paymentMethods[0]).toMatchObject({ receivedAmount: '15', changeAmount: '3' });
    expect(result.model.financialFields.some((field) => field.label.startsWith('Recompensa'))).toBe(false);
    expect(result.model.imageModel.sections.join(' ')).toContain('Artículo sintético');
  });

  it('keeps exact original decimals and does not turn absent contract fields into evidence', () => {
    const sourceTotal = '90071992547409.37';
    const mapped = reportsMapper.normalizeSalesFinalHistoryPayload({
      rows: [{
        id: 'cloud-large-sale',
        source_mode: 'cloud_committed',
        status: 'closed',
        sold_at: '2026-06-12T18:30:00Z',
        total: sourceTotal,
        folio: 'FIN-443',
        items_count: 2,
        payments: []
      }]
    }).rows[0];
    const result = buildHistoricalReceiptModel({
      sale: mapped,
      sourceMode: 'cloud_final',
      businessName: 'Abarrotes Muse',
      businessTimezone: 'America/Mexico_City'
    });

    expect(mapped.total).not.toBe(sourceTotal);
    expect(result.model.total.exact).toBe(sourceTotal);
    expect(result.model.reference.primary).toMatchObject({ kind: 'financial', value: 'FIN-443' });
    expect(result.model.items).toEqual([]);
    expect(result.warnings.join(' ')).toContain('La moneda no está incluida');
    expect(result.warnings.join(' ')).toContain('El historial no incluye las partidas originales');
  });

  it('uses operational, financial and ecommerce references with explicit labels and rejects IDs', () => {
    const result = buildHistoricalReceiptModel({
      sale: {
        id: '018f5f5e-7b2c-7abc-9def-0123456789ab',
        sourceMode: 'cloud_committed',
        sourceModeKnown: true,
        status: 'closed',
        soldAt: '2026-06-12T18:30:00Z',
        total: '15',
        posFolio: 'POS-18',
        folio: 'FIN-18',
        ecommerceOrderCode: 'EC-771'
      },
      sourceMode: 'cloud_final',
      businessName: 'Muse'
    });

    expect(result.model.reference.primary).toMatchObject({ kind: 'operational', value: 'POS-18' });
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({ label: 'Folio financiero', value: 'FIN-18' }));
    expect(result.model.imageModel.rows).toContainEqual(expect.objectContaining({ label: 'Referencia del pedido ecommerce', value: 'EC-771' }));
    expect(result.model.imageModel.rows.map((row) => row.value).join(' ')).not.toContain('018f5f5e-7b2c-7abc-9def-0123456789ab');
  });
});
