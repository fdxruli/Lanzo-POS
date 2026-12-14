import { describe, expect, it } from 'vitest';
import {
  getProductRubroCapabilities,
  getProductRubroPolicy,
  resolveProductBatchGroup,
  resolveProductDomainRubro,
  resolveEffectiveProductRubro,
  resolveProductFormRubro
} from '../productDomainPolicy';

describe('shared product domain policy', () => {
  it('keeps the seven rubric capability sets explicit and product scoped', () => {
    expect(getProductRubroCapabilities('abarrotes')).toEqual(
      expect.arrayContaining(['bulk', 'wholesale', 'suppliers', 'minmax', 'expiry', 'lots'])
    );
    expect(getProductRubroCapabilities('farmacia')).toEqual(
      expect.arrayContaining(['lots', 'expiry', 'lab_fields', 'suppliers'])
    );
    expect(getProductRubroCapabilities('restaurante')).toEqual(
      expect.arrayContaining(['recipes', 'modifiers', 'lots', 'waste'])
    );
    expect(getProductRubroCapabilities('ferreteria')).toEqual(
      expect.arrayContaining(['bulk', 'wholesale', 'suppliers', 'minmax', 'sku'])
    );
    expect(getProductRubroCapabilities('ropa y calzado')).toEqual(
      expect.arrayContaining(['variants', 'sku', 'suppliers'])
    );
    expect(getProductRubroCapabilities('verduleria')).toEqual(
      expect.arrayContaining(['bulk', 'daily_pricing', 'expiry', 'waste'])
    );
    expect(getProductRubroCapabilities('General')).toEqual(
      expect.arrayContaining(['bulk', 'expiry', 'lots', 'suppliers'])
    );
    expect(getProductRubroPolicy('unknown')).toBeNull();
  });

  it('keeps explicit General distinct from unknown and does not infer from a tenant rubric union', () => {
    expect(resolveProductDomainRubro('General')).toMatchObject({ status: 'explicit_other', value: 'otro' });
    expect(resolveProductDomainRubro('unknown')).toMatchObject({ status: 'unknown', value: null });
    expect(resolveProductBatchGroup('unknown')).toBe('unknown');
    expect(resolveProductBatchGroup('restaurant')).toBe('restaurant');
  });

  it('resolves equivalent persisted rubro fields and leaves explicit conflicts unknown', () => {
    expect(resolveEffectiveProductRubro({
      rubroContext: 'Ropa y calzado',
      metadata: { rubro_context: 'apparel', rubroContext: 'ropa' }
    })).toMatchObject({ status: 'known', value: 'apparel', source: 'persisted' });
    expect(resolveEffectiveProductRubro({
      rubro_context: 'General', metadata: { rubroContext: 'rubro legado desconocido' }
    })).toMatchObject({ status: 'unknown', value: null, source: 'persisted_conflict' });
    expect(resolveEffectiveProductRubro({ rubro_context: 'General' }))
      .toMatchObject({ status: 'explicit_other', value: 'otro' });
    expect(resolveEffectiveProductRubro({})).toMatchObject({ status: 'missing', value: null });
    expect(resolveEffectiveProductRubro(null)).toMatchObject({ status: 'missing', value: null });
    expect(resolveEffectiveProductRubro(undefined)).toMatchObject({ status: 'missing', value: null });
  });

  it('keeps historical pharmacy and size-variant safeguards without tenant-rubro inference', () => {
    expect(resolveEffectiveProductRubro({
      rubro_context: 'General', metadata: { pharmacy: { kind: 'medicine' } }
    })).toMatchObject({ value: 'farmacia', source: 'pharmacy_evidence', evidenceConflict: true });
    expect(resolveEffectiveProductRubro({
      hasVariants: true, quickVariants: [{ talla: 'M' }]
    })).toMatchObject({ value: 'apparel', source: 'apparel_variant_evidence' });
    expect(resolveEffectiveProductRubro({
      hasVariants: true, variants: [{ type: 'color', value: 'blue' }]
    })).toMatchObject({ status: 'missing', value: null });
  });

  it('uses the business rubric only for creation, and product evidence for edits', () => {
    expect(resolveProductFormRubro({ activeRubro: 'farmacia', productToEdit: null }))
      .toMatchObject({ status: 'known', value: 'farmacia' });
    expect(resolveProductFormRubro({
      activeRubro: 'farmacia', productToEdit: { id: 'unknown-product', name: 'Sin evidencia' }
    })).toMatchObject({ status: 'missing', value: null, source: 'missing' });
    expect(resolveProductFormRubro({
      activeRubro: 'abarrotes',
      productToEdit: { id: 'legacy-medicine', metadata: { pharmacy: { kind: 'other' } } }
    })).toMatchObject({ value: 'farmacia', source: 'pharmacy_evidence' });
  });
});
