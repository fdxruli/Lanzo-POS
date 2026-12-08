import { describe, expect, it } from 'vitest';
import {
  getAvailableBatchStock,
  getFefoWarningForSelection,
  getRecommendedFefoBatch,
  sortBatchesByFefo
} from '../fefoUtils';
import { getStrictExpirySaleGuard } from '../strictExpirySaleGuards';

describe('fefoUtils', () => {
  const dateContext = {
    now: new Date('2026-06-29T12:00:00.000Z'),
    businessTimeZone: 'America/Merida'
  };

  it('calcula stock disponible restando stock comprometido', () => {
    expect(getAvailableBatchStock({ stock: 10, committedStock: 3 })).toBe(7);
    expect(getAvailableBatchStock({ stock: 4, committed_stock: 10 })).toBe(0);
  });

  it('ordena lotes por fecha de caducidad y desempata por creación', () => {
    const sorted = sortBatchesByFefo([
      { id: 'b', expiryDate: '2026-07-10', createdAt: '2026-01-02' },
      { id: 'a', expiryDate: '2026-07-01', createdAt: '2026-01-03' },
      { id: 'c', expiryDate: '2026-07-01', createdAt: '2026-01-01' }
    ]);

    expect(sorted.map((batch) => batch.id)).toEqual(['c', 'a', 'b']);
  });

  it('recomienda el lote activo con stock que vence primero', () => {
    const product = { expirationMode: 'STRICT' };
    const recommended = getRecommendedFefoBatch([
      { id: 'newer', isActive: true, stock: 5, expiryDate: '2026-08-01', createdAt: '2026-01-01' },
      { id: 'oldest', isActive: true, stock: 5, expiryDate: '2026-07-01', createdAt: '2026-01-02' },
      { id: 'inactive', isActive: false, stock: 5, expiryDate: '2026-06-30', createdAt: '2026-01-03' }
    ], product, dateContext);

    expect(recommended.id).toBe('oldest');
  });

  it('no recomienda ni advierte FEFO de caducidad para variantes sin fechas', () => {
    const product = { expirationMode: 'NONE' };
    const batches = [
      { id: 'first', isActive: true, stock: 5, createdAt: '2026-01-01' },
      { id: 'second', isActive: true, stock: 5, createdAt: '2026-06-01' }
    ];

    const recommended = getRecommendedFefoBatch(batches, product, dateContext);
    expect(recommended).toBeNull();
    expect(getFefoWarningForSelection({ selectedBatch: batches[1], recommendedBatch: recommended, product, ...dateContext })).toBeNull();
  });

  it('does not use createdAt as an expiry recommendation when an expiry policy is absent', () => {
    const recommended = getRecommendedFefoBatch([
      { id: 'old', isActive: true, stock: 1, createdAt: '2025-01-01' },
      { id: 'new', isActive: true, stock: 1, createdAt: '2026-01-01' }
    ], { expirationMode: 'NONE' }, dateContext);

    expect(recommended).toBeNull();
  });

  it('excludes batches without expiry from a STRICT FEFO comparison', () => {
    const recommended = getRecommendedFefoBatch([
      { id: 'without-expiry', isActive: true, stock: 5, createdAt: '2026-01-01' },
      { id: 'with-expiry', isActive: true, stock: 5, expiryDate: '2026-07-01' }
    ], { expirationMode: 'STRICT' }, dateContext);

    expect(recommended?.id).toBe('with-expiry');
  });

  it('requires two comparable expiry dates before showing a non-blocking FEFO warning', () => {
    const warning = getFefoWarningForSelection({
      product: { expirationMode: 'SHELF_LIFE' },
      selectedBatch: { id: 'without-expiry', isActive: true, stock: 5 },
      recommendedBatch: { id: 'with-expiry', isActive: true, stock: 5, expiryDate: '2026-07-01' },
      ...dateContext
    });

    expect(warning).toBeNull();
  });

  it('no recomienda lotes vencidos en modo STRICT pero permite los que vencen hoy', () => {
    const product = { expirationMode: 'STRICT' };
    const recommended = getRecommendedFefoBatch([
      { id: 'expired', isActive: true, stock: 5, expiryDate: '2026-06-28', createdAt: '2026-01-01' },
      { id: 'today', isActive: true, stock: 5, expiryDate: '2026-06-29', createdAt: '2026-01-02' }
    ], product, dateContext);

    expect(recommended.id).toBe('today');
  });

  it('clasifica el lote de hoy según la fecha del negocio cerca de medianoche', () => {
    const now = new Date('2026-06-29T02:30:00.000Z');
    const batches = [
      { id: 'merida-today', isActive: true, stock: 5, expiryDate: '2026-06-28' },
      { id: 'utc-today', isActive: true, stock: 5, expiryDate: '2026-06-29' }
    ];
    const product = { expirationMode: 'STRICT' };

    expect(getRecommendedFefoBatch(batches, product, {
      now,
      businessTimeZone: 'America/Merida'
    })?.id).toBe('merida-today');
    expect(getRecommendedFefoBatch(batches, product, {
      now,
      businessTimeZone: 'UTC'
    })?.id).toBe('utc-today');
  });

  it('advierte cuando se elige un lote más nuevo que el recomendado', () => {
    const warning = getFefoWarningForSelection({
      product: { expirationMode: 'STRICT' },
      selectedBatch: { id: 'newer', isActive: true, stock: 5, sku: 'NUEVO', expiryDate: '2026-08-01' },
      recommendedBatch: { id: 'older', isActive: true, stock: 5, sku: 'VIEJO', expiryDate: '2026-07-01' },
      ...dateContext
    });

    expect(warning.blocking).toBe(false);
    expect(warning.message).toContain('VIEJO');
  });

  it('bloquea venta STRICT cuando todo el stock disponible está vencido', () => {
    const guard = getStrictExpirySaleGuard({
      product: { expirationMode: 'STRICT', batchManagement: { enabled: true } },
      batches: [
        { id: 'expired', isActive: true, stock: 4.5, expiryDate: '2026-06-18' }
      ],
      ...dateContext
    });

    expect(guard.blocked).toBe(true);
    expect(guard.expiredAvailableStock).toBe(4.5);
  });

  it('permite venta STRICT si existe lote vigente o que vence hoy', () => {
    const guard = getStrictExpirySaleGuard({
      product: { expirationMode: 'STRICT', batchManagement: { enabled: true } },
      batches: [
        { id: 'today', isActive: true, stock: 4.5, expiryDate: '2026-06-29' }
      ],
      ...dateContext
    });

    expect(guard.blocked).toBe(false);
    expect(guard.recommendedBatch.id).toBe('today');
  });

  it('bloquea venta STRICT cuando el lote disponible no tiene caducidad', () => {
    const guard = getStrictExpirySaleGuard({
      product: { expirationMode: 'STRICT', batchManagement: { enabled: true } },
      batches: [
        { id: 'missing-expiry', isActive: true, stock: 4.5 }
      ],
      ...dateContext
    });

    expect(guard.blocked).toBe(true);
    expect(guard.availableCurrentStock).toBe(0);
    expect(guard.totalAvailableBatchStock).toBe(4.5);
  });

  it('no convierte SHELF_LIFE vencido en bloqueo obligatorio', () => {
    const guard = getStrictExpirySaleGuard({
      product: { expirationMode: 'SHELF_LIFE', batchManagement: { enabled: true } },
      batches: [
        { id: 'expired', isActive: true, stock: 4.5, expiryDate: '2026-06-18' }
      ],
      ...dateContext
    });

    expect(guard.blocked).toBe(false);
  });
});
