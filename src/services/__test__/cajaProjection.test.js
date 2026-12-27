import Dexie from 'dexie';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateCommercialTicketSummary,
  calculateSessionTotals,
  commercialTicketSummaryFromAggregate,
  loadCashSessionProjection,
  normalizeSaleMovements,
  resolveCashSessionAmounts
} from '../cajaProjection';

describe('resolveCashSessionAmounts expected cash authority', () => {
  it.each([
    ['coherent Cloud aliases', { expected_cash_total: '7.00', total_teorico_cloud: '7' }, '7', 'cloud_aggregate'],
    ['server field only', { expected_cash_total: '12.35' }, '12.35', 'cloud_aggregate'],
    ['mapped Cloud alias only', { cloudCash: true, total_teorico_cloud: '12.35' }, '12.35', 'cloud_aggregate'],
    ['legitimate zero', { expected_cash_total: 0, total_teorico_cloud: '0.00' }, '0', 'cloud_aggregate'],
    ['contradictory aliases', { expected_cash_total: '7', total_teorico_cloud: '0' }, null, 'cloud_conflict'],
    ['missing server value with stale alias', { expected_cash_total: null, total_teorico_cloud: '7' }, null, 'cloud_conflict'],
    ['invalid value', { expected_cash_total: 'unknown' }, null, 'cloud_unavailable'],
    ['missing value', {}, null, 'cloud_unavailable']
  ])('resolves %s without manufacturing a Cloud balance', (_label, fields, expected, source) => {
    const amounts = resolveCashSessionAmounts({ id: 'cloud-session', cloudCash: true, ...fields }, {
      ventasContado: '70', abonosFiado: '5'
    }, { isCloudCash: true });

    expect(amounts.totalTeorico).toBe(expected);
    expect(amounts.source).toBe(source);
  });

  it('keeps the Local reconciliation and projection paths intact', () => {
    const session = {
      id: 'local-session', monto_inicial: '100', ventas_efectivo: '20',
      entradas_efectivo: '5', salidas_efectivo: '2'
    };
    expect(resolveCashSessionAmounts(session, { ventasContado: '20', abonosFiado: '0', reconciliation: { theoreticalCash: '123.45' } }, {
      isCloudCash: false
    })).toMatchObject({ totalTeorico: '123.45', source: 'local_reconciliation' });
    expect(resolveCashSessionAmounts(session, { ventasContado: '20', abonosFiado: '0' }, {
      isCloudCash: false
    })).toMatchObject({ totalTeorico: '123', source: 'local_projection' });
  });
});

describe('calculateCommercialTicketSummary', () => {
  it('counts each closed commercial sale once across payment methods and layaway conversion', () => {
    const summary = calculateCommercialTicketSummary([
      {
        id: 'sale-mixed', status: 'closed', total: '20.00', paymentMethod: 'mixed',
        payments: [{ method: 'cash', amount: '10' }, { method: 'card', amount: '10' }]
      },
      { id: 'sale-layaway', status: 'closed', total: '30.00', isLayawayConversion: true, paymentMethod: 'layaway_completed' },
      { id: 'sale-credit', status: 'closed', total: '24.00', paymentMethod: 'credit', payments: [{ method: 'credit', amount: '24' }] },
      { id: 'cancelled-sale', status: 'cancelled', total: '900.00' },
      { id: 'deleted-sale', status: 'closed', total: '700.00', deletedAt: '2026-06-14T14:00:00.000Z' }
    ]);

    expect(summary).toMatchObject({ status: 'available', saleCount: 3, totalAmount: '74' });
    expect(Number(summary.averageAmount)).toBeCloseTo(74 / 3, 8);
  });

  it('returns unavailable for closed sales with missing, invalid, or conflicting identity data', () => {
    expect(calculateCommercialTicketSummary([{ status: 'closed', total: '10' }]).status).toBe('unavailable');
    expect(calculateCommercialTicketSummary([{ id: 'sale-invalid', status: 'closed', total: 'NaN' }]).status).toBe('unavailable');
    expect(calculateCommercialTicketSummary([
      { id: 'same-sale', status: 'closed', total: '10' },
      { id: 'same-sale', status: 'closed', total: '11' }
    ]).status).toBe('unavailable');
  });

  it('reports no sales without manufacturing an average and validates Cloud aggregates', () => {
    expect(calculateCommercialTicketSummary([{ id: 'cancelled', status: 'cancelled', total: '100' }]))
      .toMatchObject({ status: 'no_sales', saleCount: 0, averageAmount: null });
    expect(commercialTicketSummaryFromAggregate('100', 4))
      .toMatchObject({ status: 'available', saleCount: 4, averageAmount: '25' });
    expect(commercialTicketSummaryFromAggregate('0', 3))
      .toMatchObject({ status: 'available', saleCount: 3, totalAmount: '0', averageAmount: '0' });
    expect(commercialTicketSummaryFromAggregate('0', 0).status).toBe('no_sales');
    expect(commercialTicketSummaryFromAggregate('1', 0).status).toBe('unavailable');
    expect(commercialTicketSummaryFromAggregate(null, 1).status).toBe('unavailable');
  });
});

describe('loadCashSessionProjection', () => {
  let testDb;

  const cashSession = {
    id: 'cash-2',
    fecha_apertura: '2026-06-14T10:00:00.000Z',
    fecha_cierre: '2026-06-14T18:00:00.000Z'
  };

  beforeEach(async () => {
    testDb = new Dexie(`cash-projection-${crypto.randomUUID()}`, {
      indexedDB,
      IDBKeyRange
    });
    testDb.version(1).stores({
      sales: 'id, timestamp, cash_session_id, [cash_session_id+timestamp]',
      movimientos_caja: 'id, cash_session_id',
      deleted_sales: 'id, deletedAt',
      waste_logs: 'id, timestamp'
    });
    await testDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await testDb.delete();
  });

  it('ignora ventas null sin romper el cálculo de caja', () => {
    expect(calculateSessionTotals([
      null,
      {
        id: 'sale-safe',
        status: 'closed',
        paymentMethod: 'efectivo',
        total: '125'
      }
    ])).toEqual({ ventasContado: '125', abonosFiado: '0' });
  });

  it('attaches commercial ticket stats to the existing session projection without enumerating new totals', async () => {
    await testDb.table('sales').bulkPut([
      {
        id: 'ticket-cash-mixed', cash_session_id: cashSession.id, timestamp: '2026-06-14T11:00:00.000Z',
        status: 'closed', total: '20', paymentMethod: 'mixed',
        payments: [{ method: 'cash', amount: '10' }, { method: 'card', amount: '10' }]
      },
      {
        id: 'ticket-layaway', cash_session_id: cashSession.id, timestamp: '2026-06-14T12:00:00.000Z',
        status: 'closed', total: '30', isLayawayConversion: true, paymentMethod: 'layaway_completed'
      },
      {
        id: 'ticket-card', cash_session_id: cashSession.id, timestamp: '2026-06-14T13:00:00.000Z',
        status: 'closed', total: '24', paymentMethod: 'card'
      },
      {
        id: 'ticket-cancelled', cash_session_id: cashSession.id, timestamp: '2026-06-14T14:00:00.000Z',
        status: 'cancelled', total: '900', paymentMethod: 'cash'
      }
    ]);
    await testDb.table('movimientos_caja').bulkPut([
      { id: 'ticket-movement-1', cash_session_id: cashSession.id, tipo: 'entrada', monto: '500' },
      { id: 'ticket-movement-2', cash_session_id: cashSession.id, tipo: 'salida', monto: '80' }
    ]);

    const projection = await loadCashSessionProjection(testDb, cashSession);

    expect(projection.totals.commercialTicket).toMatchObject({
      status: 'available', saleCount: 3, totalAmount: '74'
    });
    expect(Number(projection.totals.commercialTicket.averageAmount)).toBeCloseTo(74 / 3, 8);
    expect(Object.keys(projection.totals)).not.toContain('commercialTicket');
    expect(projection.movements.length).toBeGreaterThan(3);
  });

  it.each([
    ['Cloud', 'credit', 'V-000003'],
    ['legacy', 'fiado', 'V-000007']
  ])('projects %s credit sales as informational rows with historical references', (_source, paymentMethod, folio) => {
    const sale = {
      id: `credit-${folio}`,
      status: 'closed',
      paymentMethod,
      paymentStatus: 'credit_pending',
      total: '120',
      saldoPendiente: '120',
      folio,
      timestamp: '2026-06-14T12:00:00.000Z',
      payments: []
    };

    const movements = normalizeSaleMovements([sale]);
    expect(movements).toMatchObject([{
      id: `${sale.id}:credit-info`,
      tipo: 'venta_credito',
      monto: '120',
      concepto: folio,
      referenceId: sale.id,
      fecha: sale.timestamp
    }]);
    expect(movements.some((movement) => movement.tipo === 'venta_tarjeta')).toBe(false);
    expect(calculateSessionTotals([sale])).toEqual({ ventasContado: '0', abonosFiado: '0' });
    expect(sale).toMatchObject({ paymentMethod, total: '120', saldoPendiente: '120', folio });
  });

  it('preserves the originally financed amount when a historical credit balance later changes', () => {
    const sale = {
      id: 'historical-credit-sale',
      status: 'closed',
      paymentMethod: 'fiado',
      total: '120',
      abono: '50',
      saldoPendiente: '20'
    };

    expect(normalizeSaleMovements([sale])).toEqual(expect.arrayContaining([
      expect.objectContaining({ tipo: 'abono', monto: '50' }),
      expect.objectContaining({ tipo: 'venta_credito', monto: '70' })
    ]));
  });

  it.each([
    ['cash', 'venta', '120'],
    ['efectivo', 'venta', '120'],
    ['card', 'venta_tarjeta', '0'],
    ['tarjeta', 'venta_tarjeta', '0'],
    ['transfer', 'venta_tarjeta', '0'],
    ['transferencia', 'venta_tarjeta', '0']
  ])('keeps %s sales in their canonical Caja class', (paymentMethod, movementType, cashTotal) => {
    const sale = {
      id: `sale-${paymentMethod}`,
      status: 'closed',
      paymentMethod,
      total: '120'
    };

    expect(normalizeSaleMovements([sale])).toMatchObject([
      { tipo: movementType, monto: '120' }
    ]);
    expect(calculateSessionTotals([sale]).ventasContado).toBe(cashTotal);
  });

  it('shows a credit advance separately and keeps its financed balance outside cash totals', async () => {
    const sale = {
      id: 'credit-sale-with-advance',
      cash_session_id: cashSession.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      paymentMethod: 'credit',
      paymentStatus: 'partial',
      total: '120',
      abono: '50',
      saldoPendiente: '70',
      folio: 'V-000009',
      payments: [
        { method: 'cash', amount: '50', cash_movement_id: 'official-credit-advance' },
        { method: 'credit', amount: '70' }
      ]
    };
    const officialAdvance = {
      id: 'official-credit-advance',
      cash_session_id: cashSession.id,
      tipo: 'abono_cliente',
      monto: '50',
      sale_id: sale.id,
      fecha: sale.timestamp
    };
    await testDb.table('sales').add(sale);
    await testDb.table('movimientos_caja').add(officialAdvance);

    const projection = await loadCashSessionProjection(testDb, cashSession);

    expect(projection.movements).toHaveLength(2);
    expect(projection.movements).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: officialAdvance.id, tipo: 'abono_cliente', monto: '50' }),
      expect.objectContaining({
        id: `${sale.id}:credit-info`,
        tipo: 'venta_credito',
        monto: '70',
        referenceId: sale.id,
        fecha: sale.timestamp
      })
    ]));
    expect(projection.movements.some((movement) => movement.tipo === 'abono')).toBe(false);
    expect(projection.totals).toEqual({ ventasContado: '0', abonosFiado: '50' });
    expect(await testDb.table('sales').get(sale.id)).toEqual(sale);
    expect(await testDb.table('movimientos_caja').get(officialAdvance.id)).toEqual(officialAdvance);
  });

  it('uses legacy cash and credit fields when explicit payments are empty or absent', () => {
    expect(calculateSessionTotals([
      { id: 'legacy-cash-empty', status: 'closed', paymentMethod: 'cash', total: '100', payments: [] },
      { id: 'legacy-cash-absent', status: 'closed', paymentMethod: 'cash', total: '100' },
      { id: 'legacy-card-empty', status: 'closed', paymentMethod: 'card', total: '100', payments: [] },
      { id: 'legacy-credit-down-payment-empty', status: 'closed', paymentMethod: 'fiado', total: '250', abono: '100', payments: [] },
      { id: 'legacy-credit-no-down-payment', status: 'closed', paymentMethod: 'fiado', total: '250', abono: '0', payments: [] }
    ])).toEqual({ ventasContado: '200', abonosFiado: '100' });
  });

  it('does not fall back to legacy cash fields when an explicit cash row is zero', () => {
    expect(calculateSessionTotals([{
      id: 'sale-explicit-zero',
      status: 'closed',
      paymentMethod: 'cash',
      total: '100',
      payments: [{ method: 'cash', amount: 0 }]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it.each([
    ['cash', { method: 'cash', amount: 0 }],
    ['card', { method: 'card', amount: 0 }],
    ['transfer', { method: 'transfer', amount: 0 }]
  ])('does not infer cash from an explicit zero %s payment', (method, payment) => {
    expect(calculateSessionTotals([{
      id: `sale-explicit-zero-${method}`,
      status: 'closed',
      paymentMethod: method,
      total: '100',
      payments: [payment]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it('does not use the sale total for an explicit non-cash payment', () => {
    expect(calculateSessionTotals([{
      id: 'sale-card-applied',
      status: 'closed',
      paymentMethod: 'card',
      total: '100',
      payments: [{ method: 'card', amount: '100' }]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it('does not infer a cash share when explicit cash is zero and card was applied', () => {
    expect(calculateSessionTotals([{
      id: 'sale-zero-cash-card-applied',
      status: 'closed',
      paymentMethod: 'mixed',
      total: '100',
      payments: [
        { method: 'cash', amount: 0 },
        { method: 'card', amount: '100' }
      ]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it.each([
    ['negative', { method: 'cash', amount: -10 }],
    ['invalid', { method: 'cash', amount: 'invalid' }],
    ['unknown method', { method: 'crypto', amount: '100' }]
  ])('does not fall back to the legacy total for an explicit %s payment row', (_label, payment) => {
    expect(calculateSessionTotals([{
      id: 'sale-invalid-explicit-row',
      status: 'closed',
      paymentMethod: 'cash',
      total: '100',
      payments: [payment]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it('uses explicit mixed tender rows without adding the legacy sale total again', () => {
    expect(calculateSessionTotals([{
      id: 'sale-explicit-mixed-tender',
      status: 'closed',
      paymentMethod: 'mixed',
      total: '450',
      payments: [
        { method: 'cash', amount: '100' },
        { method: 'card', amount: '200' },
        { method: 'transfer', amount: '150' }
      ]
    }])).toEqual({ ventasContado: '100', abonosFiado: '0' });
  });

  it('counts only applied cash from explicit mixed tender rows, excluding received overage and card', () => {
    expect(calculateSessionTotals([{
      id: 'sale-mixed-tender',
      status: 'closed',
      paymentMethod: 'mixed',
      total: '100',
      payments: [
        { method: 'cash', amount: '25', received_amount: '30', change_amount: '5' },
        { method: 'card', amount: '75', received_amount: '75', change_amount: '0' }
      ]
    }])).toEqual({ ventasContado: '25', abonosFiado: '0' });
  });

  it('counts applied cash instead of amount received when change is returned', () => {
    expect(calculateSessionTotals([{
      id: 'sale-cash-with-change',
      status: 'closed',
      paymentMethod: 'cash',
      total: '100',
      payments: [{ method: 'cash', amount: '100', received_amount: '120', change_amount: '20' }]
    }])).toEqual({ ventasContado: '100', abonosFiado: '0' });
  });

  it('counts cash tender on a Fiado sale as abono rather than contado revenue', () => {
    expect(calculateSessionTotals([{
      id: 'sale-credit-split',
      status: 'closed',
      paymentMethod: 'fiado',
      total: '200',
      amountPaid: '100',
      saldoPendiente: '100',
      payments: [
        { method: 'cash', amount: '40', received_amount: '45', change_amount: '5' },
        { method: 'transfer', amount: '60', received_amount: '60', change_amount: '0' }
      ]
    }])).toEqual({ ventasContado: '0', abonosFiado: '40' });
  });

  it('keeps an initial cash tender on a mixed credit sale in Fiado abonos', () => {
    expect(calculateSessionTotals([{
      id: 'sale-credit-initial-payment',
      status: 'closed',
      paymentMethod: 'mixed_credit',
      total: '200',
      amountPaid: '40',
      saldoPendiente: '160',
      payments: [{ method: 'cash', amount: '40', received_amount: '45', change_amount: '5' }]
    }])).toEqual({ ventasContado: '0', abonosFiado: '40' });
  });

  it('does not infer a Fiado down payment from a zero explicit payment', () => {
    expect(calculateSessionTotals([{
      id: 'sale-credit-explicit-zero',
      status: 'closed',
      paymentMethod: 'fiado',
      total: '250',
      abono: '100',
      payments: [{ method: 'cash', amount: 0 }]
    }])).toEqual({ ventasContado: '0', abonosFiado: '0' });
  });

  it('does not synthesize a cash movement from an explicit zero applied payment', () => {
    expect(normalizeSaleMovements([{
      id: 'sale-explicit-zero-movement',
      status: 'closed',
      paymentMethod: 'cash',
      total: '100',
      payments: [{ method: 'cash', amount: 0 }]
    }])).toEqual([]);
  });

  it('uses explicit applied amount in the synthetic non-cash movement', () => {
    expect(normalizeSaleMovements([{
      id: 'sale-explicit-card-movement',
      status: 'closed',
      paymentMethod: 'mixed',
      total: '200',
      payments: [{ method: 'card', amount: '75' }]
    }])).toMatchObject([
      { id: 'sale-explicit-card-movement', tipo: 'venta_tarjeta', monto: '75' }
    ]);
  });

  it('does not synthesize a card or transfer movement for a delivered layaway', () => {
    const deliveredLayaways = [
      {
        id: 'sale-layaway-completed-method',
        status: 'closed',
        paymentMethod: 'layaway_completed',
        total: '899'
      },
      {
        id: 'sale-layaway-completed-legacy',
        status: 'closed',
        paymentMethod: 'efectivo',
        total: '899',
        isLayawayConversion: true
      }
    ];

    expect(normalizeSaleMovements(deliveredLayaways)).toEqual([]);
    expect(calculateSessionTotals(deliveredLayaways)).toEqual({
      ventasContado: '0',
      abonosFiado: '0'
    });
  });

  it('keeps the commercial layaway sale and official refund without synthesizing tender', async () => {
    const session = { ...cashSession, id: 'cash-layaway-refund' };
    const completedSale = {
      id: 'sale-layaway-completed',
      cash_session_id: session.id,
      timestamp: '2026-06-14T11:45:00.000Z',
      status: 'closed',
      paymentMethod: 'layaway_completed',
      isLayawayConversion: true,
      total: '899'
    };
    const sale = {
      id: 'sale-layaway-refund',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'cancelled',
      fulfillmentStatus: 'cancelled',
      paymentMethod: 'layaway_completed',
      isLayawayConversion: true,
      total: '899',
      cancellationFinancials: {
        version: 1,
        refunds: [{ method: 'cash', amount: '20' }],
        refundTotal: '20',
        cashRefundTotal: '20',
        cashRefundMovementId: 'cash-refund:cancel-1'
      }
    };
    const refundMovement = {
      id: 'cash-refund:cancel-1',
      cash_session_id: session.id,
      tipo: 'salida',
      monto: '20',
      concepto: 'Devolución en efectivo por cancelación',
      referenceType: 'sale',
      referenceId: sale.id,
      saleId: sale.id,
      metadata: {
        source: 'sale_cancellation',
        cancellationId: 'cancel-1',
        refundMethod: 'cash',
        refundAmount: '20'
      },
      fecha: '2026-06-14T13:00:00.000Z'
    };

    await testDb.table('sales').bulkAdd([completedSale, sale]);
    await testDb.table('movimientos_caja').add(refundMovement);

    const firstProjection = await loadCashSessionProjection(testDb, session);
    const retryProjection = await loadCashSessionProjection(testDb, session);

    expect(firstProjection.sales).toEqual(expect.arrayContaining([completedSale, sale]));
    expect(firstProjection.movements.map((movement) => movement.id)).toEqual([refundMovement.id]);
    expect(firstProjection.movements[0]).toMatchObject({
      tipo: 'salida',
      monto: '20',
      referenceId: sale.id
    });
    expect(firstProjection.totals).toEqual({ ventasContado: '0', abonosFiado: '0' });
    expect(retryProjection.movements.map((movement) => movement.id)).toEqual([refundMovement.id]);
    expect(await testDb.table('sales').get(sale.id)).toEqual(sale);
    expect(await testDb.table('movimientos_caja').get(refundMovement.id)).toEqual(refundMovement);
  });

  it('ignora movimientos null al construir una proyección real', async () => {
    const movementTable = testDb.table('movimientos_caja');
    vi.spyOn(movementTable, 'where').mockReturnValue({
      equals: () => ({
        toArray: () => Promise.resolve([
          null,
          {
            id: 'movement-safe',
            cash_session_id: cashSession.id,
            tipo: 'entrada',
            monto: '10',
            fecha: '2026-06-14T11:00:00.000Z'
          }
        ])
      })
    });
    const result = await loadCashSessionProjection(testDb, cashSession);
    expect(result.movements.map((movement) => movement.id)).toContain('movement-safe');
  });

  it('limita ventas y eventos al turno solicitado usando indices', async () => {
    await testDb.table('sales').bulkAdd([
      {
        id: 'sale-current',
        cash_session_id: cashSession.id,
        timestamp: '2026-06-14T12:00:00.000Z',
        status: 'closed',
        paymentMethod: 'efectivo',
        total: '125.50'
      },
      {
        id: 'sale-other-session',
        cash_session_id: 'cash-1',
        timestamp: '2026-06-14T12:30:00.000Z',
        status: 'closed',
        paymentMethod: 'efectivo',
        total: '999'
      },
      {
        id: 'sale-legacy-current',
        timestamp: '2026-06-14T13:00:00.000Z',
        status: 'closed',
        paymentMethod: 'fiado',
        abono: '20'
      },
      {
        id: 'sale-before',
        timestamp: '2026-06-13T13:00:00.000Z',
        status: 'closed',
        paymentMethod: 'efectivo',
        total: '500'
      }
    ]);
    await testDb.table('movimientos_caja').add({
      id: 'movement-current',
      cash_session_id: cashSession.id,
      tipo: 'entrada',
      monto: '10',
      fecha: '2026-06-14T11:00:00.000Z'
    });
    await testDb.table('deleted_sales').bulkAdd([
      {
        id: 'deleted-current',
        deletedAt: '2026-06-14T14:00:00.000Z',
        total: '40'
      },
      {
        id: 'deleted-old',
        deletedAt: '2026-06-13T14:00:00.000Z',
        total: '400'
      }
    ]);
    await testDb.table('waste_logs').bulkAdd([
      {
        id: 'waste-current',
        timestamp: '2026-06-14T15:00:00.000Z',
        productName: 'Cafe',
        quantity: 1,
        unit: 'pz',
        lossAmount: '5'
      },
      {
        id: 'waste-old',
        timestamp: '2026-06-13T15:00:00.000Z',
        productName: 'Leche',
        quantity: 1,
        unit: 'pz',
        lossAmount: '50'
      }
    ]);

    const deletedWhere = vi.spyOn(testDb.table('deleted_sales'), 'where');
    const wasteWhere = vi.spyOn(testDb.table('waste_logs'), 'where');
    const result = await loadCashSessionProjection(testDb, cashSession);

    expect(result.totals).toEqual({
      ventasContado: '125.5',
      abonosFiado: '20'
    });
    expect(result.movements.map((movement) => movement.id)).toEqual([
      'waste-current',
      'del-sale-deleted-current',
      'sale-legacy-current',
      'sale-current',
      'movement-current'
    ]);
    expect(deletedWhere).toHaveBeenCalledWith('deletedAt');
    expect(wasteWhere).toHaveBeenCalledWith('timestamp');
  });

  it('mantiene calculo local desde ventas aunque la caja local tenga campos agregados locales', async () => {
    const localSession = {
      ...cashSession,
      id: 'local-cash-with-fields',
      ventas_efectivo: '0',
      entradas_efectivo: '0',
      salidas_efectivo: '0'
    };

    await testDb.table('sales').add({
      id: 'local-sale-current',
      cash_session_id: localSession.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      paymentMethod: 'efectivo',
      total: '100'
    });

    const result = await loadCashSessionProjection(testDb, localSession);

    expect(result.totals).toEqual({
      ventasContado: '100',
      abonosFiado: '0'
    });
  });

  it('keeps the commercial ticket average independent from cash entries, exits, and adjustments', async () => {
    await testDb.table('sales').add({
      id: 'commercial-sale',
      cash_session_id: cashSession.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      paymentMethod: 'mixed',
      total: '300',
      payments: [{ method: 'cash', amount: '100' }, { method: 'card', amount: '200' }]
    });

    const initial = await loadCashSessionProjection(testDb, cashSession);
    await testDb.table('movimientos_caja').bulkAdd([
      { id: 'cash-entry', cash_session_id: cashSession.id, tipo: 'entrada', monto: '80' },
      { id: 'cash-exit', cash_session_id: cashSession.id, tipo: 'salida', monto: '40' },
      { id: 'cash-adjustment', cash_session_id: cashSession.id, tipo: 'ajuste_entrada', monto: '10' }
    ]);
    const afterCashMovements = await loadCashSessionProjection(testDb, cashSession);

    expect(initial.totals.commercialTicket).toMatchObject({ status: 'available', saleCount: 1, averageAmount: '300' });
    expect(afterCashMovements.totals.commercialTicket).toEqual(initial.totals.commercialTicket);
  });

  it('conserva el recibo original de caja al mover una cancelación financiera a la papelera', async () => {
    await testDb.table('deleted_sales').add({
      id: 'sale-cancelled-archived',
      cash_session_id: cashSession.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'cancelled',
      fulfillmentStatus: 'cancelled',
      paymentMethod: 'cash',
      total: '20',
      payments: [{ method: 'cash', amount: '20' }],
      cancellationFinancials: { version: 1, refunds: [] }
    });

    const result = await loadCashSessionProjection(testDb, cashSession);

    expect(result.totals).toEqual({ ventasContado: '20', abonosFiado: '0' });
    expect(result.movements).toContainEqual(expect.objectContaining({ id: 'sale-cancelled-archived', tipo: 'venta', monto: '20' }));
  });

  it('usa agregados cloud para abonos y total teorico sin duplicar movimientos customer_payment', async () => {
    const cloudSession = {
      ...cashSession,
      id: 'cloud-cash-1',
      cloudCash: true,
      monto_inicial: '0',
      ventas_efectivo: '0',
      abonos_fiado: '50',
      entradas_efectivo: '0',
      salidas_efectivo: '0',
      total_teorico_cloud: '50'
    };

    await testDb.table('movimientos_caja').add({
      id: 'cloud-payment-1',
      cash_session_id: cloudSession.id,
      tipo: 'abono_cliente',
      origen: 'customer_payment',
      monto: '50',
      fecha: '2026-06-14T12:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, cloudSession);
    const amounts = resolveCashSessionAmounts(cloudSession, {
      ...result.totals,
      reconciliation: { theoreticalCash: '999' }
    }, { isCloudCash: true });

    expect(result.totals).toEqual({
      ventasContado: '0',
      abonosFiado: '50'
    });
    expect(amounts.totalTeorico).toBe('50');
    expect(amounts.source).toBe('cloud_aggregate');
    expect(amounts.reconciliation).toBeUndefined();
    expect(result.movements.map((movement) => movement.id)).toContain('cloud-payment-1');
  });

  it('usa movimiento abono_cliente como fallback cloud solo si no existe agregado abonos_fiado', async () => {
    const cloudSessionWithoutAggregate = {
      ...cashSession,
      id: 'cloud-cash-2',
      cloudCash: true,
      monto_inicial: '0',
      ventas_efectivo: '0',
      entradas_efectivo: '0',
      salidas_efectivo: '0'
    };

    await testDb.table('movimientos_caja').add({
      id: 'cloud-payment-fallback',
      cash_session_id: cloudSessionWithoutAggregate.id,
      tipo: 'abono_cliente',
      origen: 'customer_payment',
      monto: '50',
      fecha: '2026-06-14T12:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, cloudSessionWithoutAggregate);

    expect(result.totals).toEqual({
      ventasContado: '0',
      abonosFiado: '50'
    });
  });

  it('enriquece el movimiento oficial ecommerce y omite el sintetico equivalente sin cambiar totales', async () => {
    const cloudSession = {
      ...cashSession,
      id: 'cloud-ecommerce-cash',
      cloudCash: true,
      ventas_efectivo: '31',
      abonos_fiado: '0',
      total_teorico_cloud: '31'
    };
    const sale = {
      id: 'ecom-order-1',
      cash_session_id: cloudSession.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000034',
      salesChannel: 'ecommerce',
      ecommerceOrderId: 'order-uuid-1',
      ecommerceOrderCode: 'EC-00000115',
      paymentMethod: 'cash',
      total: 31
    };

    await testDb.table('sales').add(sale);
    await testDb.table('movimientos_caja').add({
      id: 'mov-1',
      cash_session_id: cloudSession.id,
      tipo: 'venta',
      monto: '31',
      concepto: 'Venta V-000034',
      referenceType: 'sale',
      referenceId: 'ecom-order-1',
      saleId: 'ecom-order-1',
      metadata: { sale_id: 'ecom-order-1' },
      fecha: '2026-06-14T12:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, cloudSession);

    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]).toMatchObject({
      id: 'mov-1',
      primaryReference: 'EC-00000115',
      secondaryReference: 'Venta V-000034 · Ecommerce',
      salesChannel: 'ecommerce',
      ecommerceOrderId: 'order-uuid-1',
      ecommerceOrderCode: 'EC-00000115'
    });
    expect(result.totals).toEqual({
      ventasContado: '31',
      abonosFiado: '0'
    });
  });

  it('conserva un sintetico si no existe movimiento oficial y no elimina efectos distintos', async () => {
    const session = { ...cashSession, id: 'cash-effects' };
    await testDb.table('sales').add({
      id: 'sale-effects',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000035',
      paymentMethod: 'cash',
      total: 50
    });
    await testDb.table('movimientos_caja').add({
      id: 'cancel-effect',
      cash_session_id: session.id,
      tipo: 'cancelacion',
      monto: '50',
      referenceType: 'sale',
      referenceId: 'sale-effects',
      fecha: '2026-06-14T13:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, session);

    expect(result.movements.map((movement) => movement.id)).toEqual([
      'cancel-effect',
      'sale-effects'
    ]);
    expect(result.movements[1]).toMatchObject({
      concepto: 'V-000035',
      secondaryReference: 'Venta local'
    });
  });

  it('conserva el abono inicial sintetico si el oficial es un abono posterior de monto distinto', async () => {
    const session = { ...cashSession, id: 'cash-later-payment' };
    await testDb.table('sales').add({
      id: 'credit-sale',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000040',
      paymentMethod: 'fiado',
      total: 50,
      abono: 10
    });
    await testDb.table('movimientos_caja').add({
      id: 'later-payment',
      cash_session_id: session.id,
      tipo: 'abono_cliente',
      monto: '15',
      sale_id: 'credit-sale',
      fecha: '2026-06-14T13:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, session);

    expect(result.movements.map((movement) => movement.id)).toEqual([
      'later-payment',
      'credit-sale',
      'credit-sale:credit-info'
    ]);
    expect(result.movements[1]).toMatchObject({ tipo: 'abono', monto: '10' });
    expect(result.movements[2]).toMatchObject({ tipo: 'venta_credito', monto: '40' });
  });

  it.each([
    { sale_id: 'sale-alias' },
    { reference_id: 'sale-alias' },
    { reference_type: 'sale', reference_id: 'sale-alias' },
    { referenceType: 'sale', referenceId: 'sale-alias' },
    { metadata: { sale_id: 'sale-alias' } },
    { metadata: { saleId: 'sale-alias' } }
  ])('resuelve aliases cloud para deduplicar: %o', async (alias) => {
    const session = { ...cashSession, id: `cash-${crypto.randomUUID()}` };
    await testDb.table('sales').add({
      id: 'sale-alias',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000036',
      paymentMethod: 'cash',
      total: 25
    });
    await testDb.table('movimientos_caja').add({
      id: `mov-${crypto.randomUUID()}`,
      cash_session_id: session.id,
      tipo: 'venta',
      monto: '25',
      fecha: '2026-06-14T12:00:00.000Z',
      ...alias
    });

    const result = await loadCashSessionProjection(testDb, session);

    expect(result.movements).toHaveLength(1);
    expect(result.movements[0].sale?.id).toBe('sale-alias');
  });

  it('no enlaza reference_id cuando reference_type pertenece a otra entidad', async () => {
    const session = { ...cashSession, id: 'cash-customer-ledger-reference' };
    await testDb.table('sales').add({
      id: 'sale-customer-ledger-collision',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000041',
      paymentMethod: 'cash',
      total: 40
    });
    await testDb.table('movimientos_caja').add({
      id: 'customer-ledger-movement',
      cash_session_id: session.id,
      tipo: 'venta',
      monto: '40',
      reference_type: 'customer_ledger',
      reference_id: 'sale-customer-ledger-collision',
      fecha: '2026-06-14T12:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, session);

    expect(result.movements).toHaveLength(2);
    expect(result.movements.find((movement) => movement.id === 'customer-ledger-movement')?.sale).toBeUndefined();
    expect(result.movements.find((movement) => movement.id === 'sale-customer-ledger-collision')?.sale?.id)
      .toBe('sale-customer-ledger-collision');
  });

  it('enlaza sale_id explicito aunque reference_type pertenezca a otra entidad', async () => {
    const session = { ...cashSession, id: 'cash-explicit-sale-reference' };
    await testDb.table('sales').add({
      id: 'sale-explicit-reference',
      cash_session_id: session.id,
      timestamp: '2026-06-14T12:00:00.000Z',
      status: 'closed',
      folio: 'V-000042',
      paymentMethod: 'cash',
      total: 42
    });
    await testDb.table('movimientos_caja').add({
      id: 'explicit-sale-movement',
      cash_session_id: session.id,
      tipo: 'venta',
      monto: '42',
      reference_type: 'customer_ledger',
      reference_id: 'ledger-1',
      sale_id: 'sale-explicit-reference',
      fecha: '2026-06-14T12:00:00.000Z'
    });

    const result = await loadCashSessionProjection(testDb, session);

    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]).toMatchObject({
      id: 'explicit-sale-movement',
      sale: { id: 'sale-explicit-reference' }
    });
  });
});
