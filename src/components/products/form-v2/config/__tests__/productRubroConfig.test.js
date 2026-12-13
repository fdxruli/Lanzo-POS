import { describe, expect, it } from 'vitest';
import { getProductRubroConfig, normalizeProductRubro } from '../productRubroConfig';

describe('productRubroConfig', () => {
  it('exposes the shared sale modes with hardware-specific copy', () => {
    expect(getProductRubroConfig('hardware').productTypeOptions.map(({ value, label }) => ({ value, label }))).toEqual([
      { value: 'unit', label: 'Por pieza' },
      { value: 'bulk', label: 'Por medida o peso' },
      { value: 'fractioned', label: 'Fraccionado' }
    ]);
  });

  it('keeps produce details focused on duration after sale mode moves into the primary flow', () => {
    expect(getProductRubroConfig('verduleria/fruteria').detailTitle).toBe('Duración y conservación');
  });

  it('does not grant General capabilities to an unknown rubric', () => {
    expect(normalizeProductRubro('future-business-kind')).toBeNull();
    expect(getProductRubroConfig('future-business-kind')).toMatchObject({
      label: 'Rubro no identificado',
      supports: { alerts: false, expiry: false, conversion: false, variants: false }
    });
  });
});
