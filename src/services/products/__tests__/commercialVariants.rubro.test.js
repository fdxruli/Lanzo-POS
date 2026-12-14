import { describe, expect, it } from 'vitest';
import {
  isApparelCommercialVariantProduct,
  isCommercialVariantProduct,
  isCommercialVariantLine
} from '../commercialVariants';

describe('persisted apparel variant rules', () => {
  it('recognizes legacy Apparel aliases in product metadata and partial historical variants', () => {
    const product = {
      id: 'shirt', metadata: { rubro_context: 'Ropa / Calzado' },
      activeBatches: [{ id: 'variant-m', attributes: { talla: 'M' } }]
    };
    expect(isApparelCommercialVariantProduct(product)).toBe(true);
    expect(isCommercialVariantProduct(product)).toBe(true);
  });

  it('does not infer Apparel from a tenant union or from another product rubric', () => {
    const product = {
      id: 'hardware', rubroContext: 'ferreteria',
      activeBatches: [{ id: 'lot-m', attributes: { talla: 'M', color: 'Azul' } }]
    };
    expect(isApparelCommercialVariantProduct(product)).toBe(false);
    expect(isCommercialVariantProduct(product)).toBe(false);
    expect(isCommercialVariantLine({ isVariant: true, batchId: 'lot-m' }, product)).toBe(false);
  });

  it('preserves generic variant-parent representation without equating it with Apparel commerce', () => {
    const product = { id: 'generic-parent', rubroContext: 'hardware', hasVariants: true };
    expect(isCommercialVariantProduct(product)).toBe(true);
    expect(isApparelCommercialVariantProduct(product)).toBe(false);
  });
});
