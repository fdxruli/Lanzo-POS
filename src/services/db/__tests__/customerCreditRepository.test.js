import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { customerCreditRepository } from '../customerCreditRepository';
import { db, STORES } from '../dexie';
import { cancelSaleCore } from '../../sales/cancelSaleCore';
import { OUTBOX_STATUS, POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../../sync/syncConstants';
import { closeTestTenantRuntime, openTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';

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
