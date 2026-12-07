import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const STORES = {
    SALES: 'sales',
    PRODUCT_BATCHES: 'product_batches',
    MENU: 'menu',
    TRANSACTION_LOG: 'transaction_log',
    CUSTOMERS: 'customers',
    CUSTOMER_LEDGER: 'customer_ledger',
    INVENTORY_EVENTS: 'inventory_events',
    SEQUENCES: 'sequences',
    COMPANY: 'company',
    CAJAS: 'cajas'
  };

  const maps = {
    [STORES.SALES]: new Map(),
    [STORES.PRODUCT_BATCHES]: new Map(),
    [STORES.MENU]: new Map(),
    [STORES.TRANSACTION_LOG]: new Map(),
    [STORES.CUSTOMERS]: new Map(),
    [STORES.CUSTOMER_LEDGER]: new Map(),
    [STORES.INVENTORY_EVENTS]: new Map(),
    [STORES.SEQUENCES]: new Map(),
    [STORES.COMPANY]: new Map(),
    [STORES.CAJAS]: new Map()
  };

  const reset = () => {
    Object.values(maps).forEach((map) => map.clear());
  };

  const getMap = (storeName) => {
    const target = maps[storeName];
    if (!target) throw new Error(`Store no mockeado: ${storeName}`);
    return target;
  };

  const buildTable = (storeName) => {
    const backingMap = getMap(storeName);

    return {
      get: vi.fn(async (id) => backingMap.get(id) || null),
      add: vi.fn(async (record) => {
        backingMap.set(record.id, structuredClone(record));
        return record.id;
      }),
      put: vi.fn(async (record) => {
        backingMap.set(record.id, structuredClone(record));
        return record.id;
      }),
      bulkGet: vi.fn(async (ids) => ids.map((id) => backingMap.get(id) || null)),
      bulkPut: vi.fn(async (records) => {
        records.forEach((record) => {
          backingMap.set(record.id, structuredClone(record));
        });
        return records.map((record) => record.id);
      }),
      bulkAdd: vi.fn(async (records) => {
        records.forEach((record) => {
          backingMap.set(record.id, structuredClone(record));
        });
        return records.map((record) => record.id);
      }),
      update: vi.fn(async (id, changes) => {
        const current = backingMap.get(id) || { id };
        backingMap.set(id, { ...current, ...structuredClone(changes) });
        return 1;
      }),
      toArray: vi.fn(async () => Array.from(backingMap.values())),
      where: vi.fn((field) => ({
        anyOf: vi.fn((values) => ({
          toArray: vi.fn(async () => Array.from(backingMap.values()).filter((record) =>
            values.some((value) => {
              if (Array.isArray(value)) {
                return value.every((entry, index) => {
                  const key = field.replace(/^\[|\]$/g, '').split('+')[index];
                  return record?.[key] === entry;
                });
              }
              return record?.[field] === value;
            })
          ))
        })),
        equals: vi.fn((value) => ({
          toArray: vi.fn(async () => Array.from(backingMap.values()).filter((record) => record?.[field] === value))
        }))
      }))
    };
  };

  const db = {
    transaction: vi.fn(async (_mode, _tables, callback) => callback()),
    table: vi.fn((storeName) => buildTable(storeName))
  };

  return { STORES, maps, reset, db };
});

vi.mock('../../db/dexie', () => ({
  db: state.db,
  STORES: state.STORES
}));

vi.mock('../../utils', () => ({
  generateID: vi.fn((prefix = 'id') => `${prefix}-test-${Math.random().toString(36).slice(2, 8)}`)
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: null }) }
}));

import { salesRepository } from '../../db/sales';

describe('salesRepository.executeSaleTransaction', () => {
  beforeEach(() => {
    state.reset();
    vi.clearAllMocks();
    state.maps[state.STORES.CAJAS].set('cash-session-open', {
      id: 'cash-session-open',
      estado: 'abierta',
      fecha_apertura: '2026-06-14T08:00:00.000Z'
    });
  });

  it('mantiene committedStock intacto en retail directo', async () => {
    state.maps[state.STORES.MENU].set('beer', {
      id: 'beer',
      name: 'Cerveza',
      trackStock: true,
      stock: 10,
      committedStock: 4
    });

    const result = await salesRepository.executeSaleTransaction(
      {
        id: 'sale-retail',
        total: 30,
        saldoPendiente: 0,
        items: [
          { id: 'beer', quantity: 3, stockDeducted: 3, batchesUsed: [] }
        ]
      },
      []
    );

    expect(result.success).toBe(true);
    expect(state.maps[state.STORES.MENU].get('beer')).toMatchObject({
      stock: 7,
      committedStock: 4
    });
    expect(state.maps[state.STORES.SALES].get('sale-retail')).toMatchObject({
      cash_session_id: 'cash-session-open'
    });
  });

  it('requiere una caja abierta para una venta legacy en efectivo con payments vacío', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.MENU].set('cash-legacy-product', {
      id: 'cash-legacy-product',
      name: 'Producto en efectivo',
      trackStock: true,
      stock: 5,
      committedStock: 0
    });

    await expect(
      salesRepository.executeSaleTransaction(
        {
          id: 'sale-cash-empty-payments',
          paymentMethod: 'cash',
          total: 100,
          payments: [],
          items: [
            { id: 'cash-legacy-product', quantity: 1, stockDeducted: 1, batchesUsed: [] }
          ]
        },
        []
      )
    ).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: 'La venta tiene componente de efectivo y requiere una caja abierta.'
    });

    expect(state.maps[state.STORES.SALES].has('sale-cash-empty-payments')).toBe(false);
    expect(state.maps[state.STORES.MENU].get('cash-legacy-product')).toMatchObject({ stock: 5 });
  });

  it('does not require or bind a cash session for an explicit zero cash payment', async () => {
    state.maps[state.STORES.CAJAS].clear();

    const result = await salesRepository.executeSaleTransaction({
      id: 'sale-explicit-zero-cash',
      paymentMethod: 'cash',
      total: 100,
      payments: [{ method: 'cash', amount: 0 }],
      items: []
    }, []);

    expect(result.success).toBe(true);
    expect(state.maps[state.STORES.SALES].get('sale-explicit-zero-cash')).not.toHaveProperty('cash_session_id');
  });

  it('still requires a cash session for an explicitly applied positive cash payment', async () => {
    state.maps[state.STORES.CAJAS].clear();

    await expect(salesRepository.executeSaleTransaction({
      id: 'sale-explicit-cash',
      paymentMethod: 'cash',
      total: 100,
      payments: [{ method: 'cash', amount: 25 }],
      items: []
    }, [])).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: 'La venta tiene componente de efectivo y requiere una caja abierta.'
    });
  });

  it('rechaza fiado con abono inicial si no hay caja abierta', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CUSTOMERS].set('customer-1', { id: 'customer-1', isActive: true });
    state.maps[state.STORES.MENU].set('credit-product', {
      id: 'credit-product',
      name: 'Producto a credito',
      trackStock: true,
      stock: 10,
      committedStock: 0
    });

    await expect(
      salesRepository.executeSaleTransaction(
        {
          id: 'sale-credit-cash-down-payment',
          paymentMethod: 'fiado',
          total: 500,
          payments: [],
          abono: '100',
          saldoPendiente: '400',
          customerId: 'customer-1',
          items: [
            { id: 'credit-product', quantity: 1, stockDeducted: 1, batchesUsed: [] }
          ]
        },
        []
      )
    ).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: 'La venta tiene componente de efectivo y requiere una caja abierta.'
    });

    expect(state.maps[state.STORES.SALES].has('sale-credit-cash-down-payment')).toBe(false);
  });

  it('never lets a new actor sell against another actor cash session', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CAJAS].set('cash-admin-a', {
      id: 'cash-admin-a',
      estado: 'abierta',
      actorKey: 'admin:a',
      cashStationId: 'station-s',
      fecha_apertura: '2026-06-14T08:00:00.000Z'
    });
    state.maps[state.STORES.MENU].set('cash-product', {
      id: 'cash-product',
      name: 'Producto efectivo',
      trackStock: true,
      stock: 10,
      committedStock: 0
    });

    await expect(
      salesRepository.executeSaleTransaction({
        id: 'sale-staff-b-on-admin-a-cash',
        paymentMethod: 'efectivo',
        cash_session_id: 'cash-admin-a',
        cashStationId: 'station-s',
        cashOriginActorKey: 'staff:b',
        total: 10,
        abono: '10',
        saldoPendiente: '0',
        items: [{ id: 'cash-product', quantity: 1, stockDeducted: 1, batchesUsed: [] }]
      }, [])
    ).rejects.toMatchObject({
      name: 'DatabaseError',
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('CASH_HANDOFF_REQUIRED')
    });

    expect(state.maps[state.STORES.SALES].has('sale-staff-b-on-admin-a-cash')).toBe(false);
  });

  it('binds a valid cash sale to the exact actor and station session', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CAJAS].set('cash-admin-a', {
      id: 'cash-admin-a',
      estado: 'abierta',
      actorKey: 'admin:a',
      cashStationId: 'station-s',
      fecha_apertura: '2026-06-14T08:00:00.000Z'
    });
    state.maps[state.STORES.MENU].set('cash-product', {
      id: 'cash-product',
      name: 'Producto efectivo',
      trackStock: true,
      stock: 10,
      committedStock: 0
    });

    const result = await salesRepository.executeSaleTransaction({
      id: 'sale-admin-a-on-own-cash',
      paymentMethod: 'efectivo',
      cash_session_id: 'cash-admin-a',
      cashStationId: 'station-s',
      cashOriginActorKey: 'admin:a',
      total: 10,
      abono: '10',
      saldoPendiente: '0',
      items: [{ id: 'cash-product', quantity: 1, stockDeducted: 1, batchesUsed: [] }]
    }, []);

    expect(result.success).toBe(true);
    expect(state.maps[state.STORES.SALES].get('sale-admin-a-on-own-cash')).toMatchObject({
      cash_session_id: 'cash-admin-a',
      cashStationId: 'station-s'
    });
  });

  it('permite fiado sin abono inicial aunque no haya caja abierta', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CUSTOMERS].set('customer-1', {
      id: 'customer-1',
      debt: '0'
    });
    state.maps[state.STORES.MENU].set('credit-product', {
      id: 'credit-product',
      name: 'Producto a credito',
      trackStock: true,
      stock: 10,
      committedStock: 0
    });

    const result = await salesRepository.executeSaleTransaction(
      {
        id: 'sale-credit-no-down-payment',
        paymentMethod: 'fiado',
        total: 500,
        abono: '0',
        saldoPendiente: '500',
        customerId: 'customer-1',
        items: [
          { id: 'credit-product', quantity: 1, stockDeducted: 1, batchesUsed: [] }
        ]
      },
      []
    );

    expect(result.success).toBe(true);
    expect(state.maps[state.STORES.SALES].get('sale-credit-no-down-payment')).not.toHaveProperty('cash_session_id');
    expect(state.maps[state.STORES.CUSTOMERS].get('customer-1')).toMatchObject({
      debt: '500'
    });
  });

  it('convierte stock comprometido de lote a descuento real', async () => {
    state.maps[state.STORES.MENU].set('milk', {
      id: 'milk',
      name: 'Leche',
      trackStock: true,
      stock: 10,
      committedStock: 4,
      batchManagement: { enabled: true }
    });
    state.maps[state.STORES.PRODUCT_BATCHES].set('batch-1', {
      id: 'batch-1',
      productId: 'milk',
      sku: 'L-1',
      stock: 10,
      committedStock: 4,
      isActive: true
    });

    const result = await salesRepository.executeSaleTransaction(
      {
        id: 'sale-table',
        total: 40,
        saldoPendiente: 0,
        items: [
          {
            id: 'milk',
            quantity: 4,
            batchesUsed: [{ batchId: 'batch-1', ingredientId: 'milk', quantity: 4 }],
            inventoryReservation: {
              source: 'table',
              committedQuantity: 4,
              committedBatches: [{ batchId: 'batch-1', ingredientId: 'milk', quantity: 4 }]
            }
          }
        ]
      },
      [{ batchId: 'batch-1', quantity: 4, productId: 'milk', fromCommittedStock: true }]
    );

    expect(result.success).toBe(true);
    expect(state.maps[state.STORES.PRODUCT_BATCHES].get('batch-1')).toMatchObject({
      stock: 6,
      committedStock: 0,
      isActive: true
    });
    expect(state.maps[state.STORES.MENU].get('milk')).toMatchObject({
      stock: 6,
      committedStock: 0
    });
  });

  it('split bill cancela padre open y crea dos hijos closed con conversión committed', async () => {
    state.maps[state.STORES.SALES].set('sale-open-parent', {
      id: 'sale-open-parent',
      status: 'open',
      orderType: 'table',
      total: 40,
      items: [
        {
          id: 'beer',
          quantity: 4,
          price: 10,
          inventoryReservation: {
            source: 'table',
            committedQuantity: 4,
            committedBatches: []
          }
        }
      ],
      updatedAt: '2026-03-19T18:00:00.000Z'
    });

    state.maps[state.STORES.MENU].set('beer', {
      id: 'beer',
      name: 'Cerveza',
      trackStock: true,
      stock: 10,
      committedStock: 4
    });

    const buildChildSale = (id, label) => ({
      id,
      total: 20,
      saldoPendiente: 0,
      status: 'closed',
      splitLabel: label,
      splitParentId: 'sale-open-parent',
      items: [
        {
          id: 'beer',
          quantity: 2,
          price: 10,
          stockDeducted: 2,
          batchesUsed: [],
          inventoryReservation: {
            source: 'table',
            committedQuantity: 2,
            committedBatches: []
          }
        }
      ]
    });

    const result = await salesRepository.executeSplitOpenTableOrderTransaction({
      parentOrderId: 'sale-open-parent',
      parentExpectedVersion: '2026-03-19T18:00:00.000Z',
      splitGroupId: 'spl-1',
      childPayloads: [
        { sale: buildChildSale('sale-child-a', 'A'), deductions: [] },
        { sale: buildChildSale('sale-child-b', 'B'), deductions: [] }
      ]
    }, { assertAuthorized: () => true });

    expect(result.success).toBe(true);
    expect(result.childSaleIds).toEqual(['sale-child-a', 'sale-child-b']);

    expect(state.maps[state.STORES.SALES].get('sale-open-parent')).toMatchObject({
      status: 'cancelled',
      cancelReason: 'split_settled',
      splitGroupId: 'spl-1',
      splitChildIds: ['sale-child-a', 'sale-child-b']
    });

    expect(state.maps[state.STORES.SALES].get('sale-child-a')).toMatchObject({
      status: 'closed',
      splitParentId: 'sale-open-parent',
      splitLabel: 'A'
    });

    expect(state.maps[state.STORES.SALES].get('sale-child-b')).toMatchObject({
      status: 'closed',
      splitParentId: 'sale-open-parent',
      splitLabel: 'B'
    });

    expect(state.maps[state.STORES.MENU].get('beer')).toMatchObject({
      stock: 6,
      committedStock: 0
    });
  });

  it('split bill soporta tres tickets hijos', async () => {
    state.maps[state.STORES.SALES].set('sale-open-parent', {
      id: 'sale-open-parent',
      status: 'open',
      orderType: 'table',
      total: 30,
      items: [
        {
          id: 'burger',
          quantity: 3,
          price: 10,
          inventoryReservation: {
            source: 'table',
            committedQuantity: 3,
            committedBatches: []
          }
        }
      ],
      updatedAt: '2026-03-19T18:00:00.000Z'
    });

    state.maps[state.STORES.MENU].set('burger', {
      id: 'burger',
      name: 'Hamburguesa',
      trackStock: true,
      stock: 10,
      committedStock: 3
    });

    const buildChildSale = (id, label) => ({
      id,
      total: 10,
      saldoPendiente: 0,
      status: 'closed',
      splitLabel: label,
      splitParentId: 'sale-open-parent',
      items: [
        {
          id: 'burger',
          quantity: 1,
          price: 10,
          stockDeducted: 1,
          batchesUsed: [],
          inventoryReservation: {
            source: 'table',
            committedQuantity: 1,
            committedBatches: []
          }
        }
      ]
    });

    const result = await salesRepository.executeSplitOpenTableOrderTransaction({
      parentOrderId: 'sale-open-parent',
      parentExpectedVersion: '2026-03-19T18:00:00.000Z',
      splitGroupId: 'spl-3',
      childPayloads: [
        { sale: buildChildSale('sale-child-1', 'T1'), deductions: [] },
        { sale: buildChildSale('sale-child-2', 'T2'), deductions: [] },
        { sale: buildChildSale('sale-child-3', 'T3'), deductions: [] }
      ]
    }, { assertAuthorized: () => true });

    expect(result.success).toBe(true);
    expect(result.childSaleIds).toEqual(['sale-child-1', 'sale-child-2', 'sale-child-3']);
    expect(state.maps[state.STORES.SALES].get('sale-open-parent')).toMatchObject({
      status: 'cancelled',
      cancelReason: 'split_settled',
      splitGroupId: 'spl-3',
      splitChildIds: ['sale-child-1', 'sale-child-2', 'sale-child-3']
    });
    expect(state.maps[state.STORES.MENU].get('burger')).toMatchObject({
      stock: 7,
      committedStock: 0
    });
  });

  it('reproduce CASH_ACTOR_CONTEXT_REQUIRED cuando un split cash omite el actor moderno', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CAJAS].set('cash-modern-a', {
      id: 'cash-modern-a',
      estado: 'abierta',
      actorKey: 'admin:a',
      cashStationId: 'station-a'
    });
    state.maps[state.STORES.SALES].set('split-parent-modern', {
      id: 'split-parent-modern', status: 'open', orderType: 'table', total: 20,
      items: [], updatedAt: '2026-10-01T10:00:00.000Z'
    });

    const child = (id, label) => ({
      id,
      total: 10,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: '10' }],
      abono: '10',
      saldoPendiente: '0',
      splitLabel: label,
      splitParentId: 'split-parent-modern',
      status: 'closed',
      items: []
    });

    await expect(salesRepository.executeSplitOpenTableOrderTransaction({
      parentOrderId: 'split-parent-modern',
      parentExpectedVersion: '2026-10-01T10:00:00.000Z',
      splitGroupId: 'split-cash-without-actor',
      childPayloads: [
        { sale: child('split-child-a', 'A'), deductions: [] },
        { sale: child('split-child-b', 'B'), deductions: [] }
      ]
    }, { assertAuthorized: () => true })).rejects.toMatchObject({
      name: 'DatabaseError',
      message: expect.stringContaining('CASH_ACTOR_CONTEXT_REQUIRED')
    });

    expect(state.maps[state.STORES.SALES].get('split-parent-modern').status).toBe('open');
    expect(state.maps[state.STORES.SALES].has('split-child-a')).toBe(false);
    expect(state.maps[state.STORES.SALES].has('split-child-b')).toBe(false);
    expect(state.maps[state.STORES.TRANSACTION_LOG].size).toBe(0);
  });

  it('rechaza una sesión cerrada o inexistente en un split cash antes de persistir hijos', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.SALES].set('split-parent-closed-cash', {
      id: 'split-parent-closed-cash', status: 'open', orderType: 'table', total: 10,
      items: [], updatedAt: '2026-10-01T10:00:00.000Z'
    });
    const sale = {
      id: 'split-child-closed-cash', total: 10, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: '10' }], abono: '10', saldoPendiente: '0',
      cash_session_id: 'cash-closed', cashStationId: 'station-a',
      cashOriginActorKey: 'admin:a', cashOriginActorGeneration: 4, items: []
    };

    await expect(salesRepository.executeSplitOpenTableOrderTransaction({
      parentOrderId: 'split-parent-closed-cash',
      parentExpectedVersion: '2026-10-01T10:00:00.000Z',
      splitGroupId: 'split-cash-closed',
      childPayloads: [
        { sale, deductions: [] },
        { sale: { ...sale, id: 'split-child-closed-cash-2' }, deductions: [] }
      ]
    }, { assertAuthorized: () => true })).rejects.toMatchObject({
      name: 'DatabaseError',
      message: expect.stringContaining('CASH_SESSION_NOT_OPEN')
    });

    expect(state.maps[state.STORES.SALES].get('split-parent-closed-cash').status).toBe('open');
    expect(state.maps[state.STORES.SALES].has('split-child-closed-cash')).toBe(false);
    expect(state.maps[state.STORES.TRANSACTION_LOG].size).toBe(0);
  });

  it('rechaza una caja abierta de otro actor en el split sin registrar ventas ni caja', async () => {
    state.maps[state.STORES.CAJAS].clear();
    state.maps[state.STORES.CAJAS].set('cash-owner-a', {
      id: 'cash-owner-a', estado: 'abierta', actorKey: 'admin:a', cashStationId: 'station-s'
    });
    state.maps[state.STORES.SALES].set('split-parent-other-actor', {
      id: 'split-parent-other-actor', status: 'open', orderType: 'table', total: 10,
      items: [], updatedAt: '2026-10-01T10:00:00.000Z'
    });
    const sale = {
      id: 'split-child-other-actor', total: 10, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: '10' }], abono: '10', saldoPendiente: '0',
      cash_session_id: 'cash-owner-a', cashStationId: 'station-s',
      cashOriginActorKey: 'staff:b', cashOriginActorGeneration: 6, items: []
    };

    await expect(salesRepository.executeSplitOpenTableOrderTransaction({
      parentOrderId: 'split-parent-other-actor',
      parentExpectedVersion: '2026-10-01T10:00:00.000Z',
      splitGroupId: 'split-other-actor',
      childPayloads: [
        { sale, deductions: [] },
        { sale: { ...sale, id: 'split-child-other-actor-2' }, deductions: [] }
      ]
    }, { assertAuthorized: () => true })).rejects.toMatchObject({
      name: 'DatabaseError',
      message: expect.stringContaining('CASH_HANDOFF_REQUIRED')
    });

    expect(state.maps[state.STORES.SALES].get('split-parent-other-actor').status).toBe('open');
    expect(state.maps[state.STORES.SALES].has('split-child-other-actor')).toBe(false);
    expect(state.maps[state.STORES.TRANSACTION_LOG].size).toBe(0);
  });
});
