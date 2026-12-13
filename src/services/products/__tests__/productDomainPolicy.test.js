import { describe, expect, it } from 'vitest';
import {
  getProductRubroCapabilities,
  getProductRubroPolicy,
  resolveProductBatchGroup,
  resolveProductDomainRubro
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
});
