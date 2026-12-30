import { describe, expect, it } from 'vitest';
import { formatShelfLife, getProductBatchSummary, getProductBatchSummaryMap, getProductCardExpiryState } from '../productBatchSummary';

describe('product batch summaries', () => {
  const now = new Date('2026-08-08T12:00:00.000Z');

  it('uses the nearest active batch instead of a product-level expiry date', () => {
    const summary = getProductBatchSummary([
      { id: 'later', productId: 'rice', isActive: true, expiryDate: '2026-09-20' },
      { id: 'near', productId: 'rice', isActive: true, expiryDate: '2026-08-12', manufacturerBatchId: 'AB-LOTE-001', supplier: 'Proveedor' }
    ], now);
    const state = getProductCardExpiryState({
      id: 'rice', expiryDate: '2027-01-01', batchManagement: { enabled: true }
    }, summary, now);

    expect(summary).toMatchObject({ nearestExpiryDate: '2026-08-12', manufacturerBatchId: 'AB-LOTE-001', supplier: 'Proveedor', batchId: 'near' });
    expect(state).toMatchObject({ expiryDate: '2026-08-12', isNearingExpiry: true, daysUntilExpiry: 4 });
  });

  it('uses persisted active lots as expiry authority for legacy products without the management flag', () => {
    const summary = getProductBatchSummary([
      { id: 'legacy-active-lot', isActive: true, stock: 3, expiryDate: '2026-08-12' }
    ], now);
    const state = getProductCardExpiryState({ id: 'legacy', expiryDate: '2027-01-01' }, summary, now);

    expect(state).toMatchObject({ expiryDate: '2026-08-12', isNearingExpiry: true });
  });

  it('keeps direct expiry authoritative when no active lot records exist', () => {
    const state = getProductCardExpiryState({ id: 'direct', expiryDate: '2026-08-12' }, null, now);

    expect(state).toMatchObject({ expiryDate: '2026-08-12', isNearingExpiry: true });
  });

  it('creates summaries for all visible products in one map', () => {
    const summaries = getProductBatchSummaryMap([
      { id: 'a', productId: 'one', isActive: true, expiryDate: '2026-08-20' },
      { id: 'b', productId: 'two', isActive: true, expiryDate: '2026-08-10' }
    ], now);
    expect(summaries.get('one').nearestExpiryDate).toBe('2026-08-20');
    expect(summaries.get('two').nearestExpiryDate).toBe('2026-08-10');
  });

  it('keeps committed and pending lot counts explicit', () => {
    const summary = getProductBatchSummary([
      { id: 'committed', stock: 5, committedStock: 2, isActive: true },
      { id: 'empty', stock: 0, committedStock: 0, isActive: true },
      { id: 'archived', stock: 4, committedStock: 0, isActive: false },
      { id: 'pending', stock: null, committedStock: 0, isActive: true, syncStatus: 'pending' }
    ], now);
    expect(summary).toMatchObject({
      activeBatchCount: 3,
      availableBatchCount: 1,
      committedBatchCount: 1,
      exhaustedBatchCount: 1,
      archivedBatchCount: 1,
      pendingVerificationBatchCount: 1
    });
  });

  it('summarizes apparel combinations from the already loaded active batch collection', () => {
    const summary = getProductBatchSummary([
      { id: 'm-blue', isActive: true, attributes: { talla: 'M', color: 'Azul' } },
      { id: 's-red', isActive: true, attributes: { talla: 'S', color: 'Rojo' } },
      { id: 'partial', isActive: true, attributes: { talla: 'L' } },
      { id: 'partial-color', isActive: true, attributes: { color: 'Negro' } },
      { id: 'inactive', isActive: false, attributes: { talla: 'XL', color: 'Negro' } }
    ], now);

    expect(summary).toMatchObject({
      variantCount: 2,
      completeVariantCount: 2,
      partialVariantCount: 2,
      variantRecordCount: 4,
      variantSizes: ['L', 'M', 'S'],
      variantColors: ['Azul', 'Negro', 'Rojo']
    });
  });

  it('formats the shelf-life product policy independently of the batch date', () => {
    expect(formatShelfLife(30, 'days')).toBe('30 días');
    expect(formatShelfLife(4, 'weeks')).toBe('4 semanas');
  });
});
