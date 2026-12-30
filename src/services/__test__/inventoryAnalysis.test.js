import { describe, expect, it } from 'vitest';
import {
  buildExpiringProductsReport,
  buildLowStockProductsReport
} from '../inventoryAnalysis';

const BUSINESS_TIME_ZONE = 'America/Merida';

describe('buildLowStockProductsReport', () => {
  it('filtra productos invalidos y calcula sugerencias de compra', () => {
    const products = [
      { id: 'p1', name: 'Arroz', isActive: true, trackStock: true, stock: 2, minStock: 5, maxStock: 10, saleType: 'unit' },
      { id: 'p2', name: 'Frijol', isActive: true, trackStock: true, stock: 7, minStock: 5, maxStock: 12, saleType: 'bulk', bulkData: { purchase: { unit: 'kg' } } },
      { id: 'p3', name: 'Inactivo', isActive: false, trackStock: true, stock: 1, minStock: 2 }
    ];

    const report = buildLowStockProductsReport(products);

    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      id: 'p1',
      name: 'Arroz',
      currentStock: 2,
      minStock: 5,
      suggestedOrder: 8,
      deficit: 8,
      unit: 'pza'
    });
    expect(report[0].urgency).toBeCloseTo(0.4);
  });

  it('respeta limite y ordena por urgencia', () => {
    const products = [
      { id: 'a', name: 'A', isActive: true, trackStock: true, stock: 4, minStock: 8 },
      { id: 'b', name: 'B', isActive: true, trackStock: true, stock: 1, minStock: 8 },
      { id: 'c', name: 'C', isActive: true, trackStock: true, stock: 2, minStock: 8 }
    ];

    const report = buildLowStockProductsReport(products, { limit: 2 });

    expect(report).toHaveLength(2);
    expect(report[0].id).toBe('b');
    expect(report[1].id).toBe('c');
  });
});

describe('buildExpiringProductsReport', () => {
  it('genera alertas exclusivamente desde batches (SSOT)', () => {
    const now = new Date('2026-02-10T18:00:00.000Z');
    const products = [
      { id: 'prod-1', name: 'Leche', isActive: true, stock: 4, isPerishable: true, location: 'Refrigerador' },
      { id: 'prod-2', name: 'Yogurt', isActive: true, isPerishable: true }
    ];
    const riskBatches = [
      { id: 'batch-1', productId: 'prod-1', stock: 3, expiryDate: '2026-02-11T00:00:00.000Z', sku: 'L001' },
      { id: 'batch-2', productId: 'prod-2', stock: 5, expiryDate: '2026-02-15T00:00:00.000Z', sku: 'Y001' }
    ];

    const report = buildExpiringProductsReport({
      products,
      riskBatches,
      daysThreshold: 7,
      now,
      businessTimeZone: BUSINESS_TIME_ZONE
    });

    // Solo lotes, nunca productos directos
    expect(report).toHaveLength(2);
    expect(report.every((item) => item.type === 'Lote')).toBe(true);
    expect(report.map(({ alertId, batchId }) => ({ alertId, batchId }))).toEqual([
      { alertId: 'batch:batch-1', batchId: 'batch-1' },
      { alertId: 'batch:batch-2', batchId: 'batch-2' }
    ]);

    const batchAlert = report.find((item) => item.alertId === 'batch:batch-1');
    expect(batchAlert).toMatchObject({
      alertId: 'batch:batch-1',
      batchId: 'batch-1',
      type: 'Lote',
      productId: 'prod-1',
      productName: 'Leche',
      batchSku: 'L001',
      daysRemaining: 1,
      daysLeft: 1,
      urgencyLevel: 'critical'
    });
  });

  it('maneja lotes huerfanos (producto eliminado) sin crashear', () => {
    const now = new Date('2026-02-10T00:00:00.000Z');
    const riskBatches = [
      { id: 'batch-orphan', productId: 'prod-deleted', stock: 2, expiryDate: '2026-02-12T00:00:00.000Z', sku: 'ORPH' }
    ];

    const report = buildExpiringProductsReport({
      products: [],
      riskBatches,
      daysThreshold: 7,
      now
    });

    expect(report).toHaveLength(1);
    expect(report[0].productName).toContain('Producto Eliminado');
  });

  it('calcula urgencyLevel correctamente desde batches', () => {
    const now = new Date('2026-02-10T18:00:00.000Z');
    const products = [
      { id: 'p1', name: 'Pan', isPerishable: true },
      { id: 'p2', name: 'Queso', isPerishable: true }
    ];
    const riskBatches = [
      { id: 'b1', productId: 'p1', stock: 3, expiryDate: '2026-02-09T00:00:00.000Z' },
      { id: 'b2', productId: 'p2', stock: 2, expiryDate: '2026-02-14T00:00:00.000Z' }
    ];

    const report = buildExpiringProductsReport({
      products,
      riskBatches,
      daysThreshold: 7,
      now,
      businessTimeZone: BUSINESS_TIME_ZONE
    });

    const expired = report.find((item) => item.alertId === 'batch:b1');
    const upcoming = report.find((item) => item.alertId === 'batch:b2');

    expect(expired).toMatchObject({ batchId: 'b1', daysRemaining: -1, urgencyLevel: 'critical' });
    expect(upcoming).toMatchObject({ batchId: 'b2', daysRemaining: 4, urgencyLevel: 'high' });
    expect(report.every((item) => item.type === 'Lote' && item.alertId === `batch:${item.batchId}`)).toBe(true);
  });
});
