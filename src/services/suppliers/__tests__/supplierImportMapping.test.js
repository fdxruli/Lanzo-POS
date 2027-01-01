import { describe, expect, it } from 'vitest';
import { suggestSupplierMapping } from '../supplierImportMapping';

describe('supplier column mapping', () => {
  it('maps Farmalive price and promotion fields by specific meaning', () => {
    const headers = [
      'Código barras', 'Descripción', 'Precio Lista', 'PROMOCIÓN ESPECIAL',
      'PERIODO PROMOCIÓN SEPTIEMBRE 2026.', 'PRECIO DE VENTA FINAL'
    ];
    expect(suggestSupplierMapping(headers)).toMatchObject({
      barcode: 0, description: 1, listPrice: 2, promotion: 3,
      promotionPeriod: 4, finalPrice: 5
    });
  });

  it('leaves a generic price field unmapped as final and never aliases list and final prices', () => {
    const headers = ['Código barras', 'Descripción', 'Precio Lista'];
    const mapping = suggestSupplierMapping(headers);
    expect(mapping).toMatchObject({ barcode: 0, description: 1, listPrice: 2, finalPrice: null });
    expect(mapping.listPrice).not.toBe(mapping.finalPrice);
  });
});
