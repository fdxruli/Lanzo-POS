import { describe, expect, it, vi } from 'vitest';
import { CANONICAL_BUSINESS_TYPES } from '../../../utils/businessType';
import { formatShelfLife } from '../../../services/products/productBatchSummary';
import {
  buildProductCardDetailRows,
  canDisplayOperationalProductExpiry,
  resolveProductCardContext,
  resolveProductCardPresentation,
  shouldOfferProductWasteAction
} from '../productCardPresentation';

const RUBROS = Object.values(CANONICAL_BUSINESS_TYPES);
const featureFlagsFor = (rubro) => ({
  hasBulk: ['abarrotes', 'hardware', 'verduleria/fruteria', 'food_service'].includes(rubro),
  hasExpiry: rubro !== 'apparel',
  hasMinMax: ['abarrotes', 'hardware'].includes(rubro),
  hasWaste: ['verduleria/fruteria', 'food_service'].includes(rubro),
  hasSKU: ['apparel', 'hardware'].includes(rubro),
  hasWholesale: ['abarrotes', 'hardware'].includes(rubro),
  hasVariants: rubro === 'apparel',
  hasRecipes: rubro === 'food_service',
  hasLabFields: rubro === 'farmacia'
});
const getFeaturesForActiveRubro = (activeRubros) => vi.fn((rubro) => (
  activeRubros.includes(rubro) ? featureFlagsFor(rubro) : {}
));
const rowsFor = (product, activeRubros, batchSummary = null) => {
  const presentation = {
    ...resolveProductCardPresentation(product, {
      activeRubros,
      getFeaturesForRubro: getFeaturesForActiveRubro(activeRubros)
    }),
    variantCount: batchSummary?.variantCount || 0
  };
  return {
    presentation,
    rows: buildProductCardDetailRows({
      product,
      presentation,
      batchSummary,
      isTracked: true,
      shelfLife: product.expirationMode === 'SHELF_LIFE'
        ? formatShelfLife(product.shelfLifeValue, product.shelfLifeUnit)
        : null,
      laboratoryName: product.laboratory || '',
      laboratoryId: product.laboratoryId || ''
    })
  };
};

describe('product card presentation context', () => {
  it.each(RUBROS)('resolves the active product context for %s', (rubro) => {
    const result = resolveProductCardContext({ rubroContext: rubro }, RUBROS);
    expect(result).toMatchObject({ rubro, source: 'product', isAmbiguous: false });
  });

  it('uses a compatible product context inside a multi-rubro business', () => {
    expect(resolveProductCardContext({ rubroContext: 'ropa' }, ['farmacia', 'apparel']))
      .toMatchObject({ rubro: 'apparel', source: 'product', isAmbiguous: false });
    expect(resolveProductCardContext({ rubroContext: 'invalid', metadata: { rubro_context: 'hardware' } }, ['hardware', 'farmacia']))
      .toMatchObject({ rubro: 'hardware', source: 'product', isAmbiguous: false });
  });

  it('uses a common conservative view when a legacy product is ambiguous', () => {
    expect(resolveProductCardContext({ name: 'Producto heredado' }, ['farmacia', 'abarrotes']))
      .toMatchObject({ rubro: null, source: 'common', isAmbiguous: true });
  });

  it.each([
    ['farmacia', 'abarrotes'],
    ['abarrotes', 'farmacia']
  ])('recontexts %s data under a single active %s business without carrying the old specialized layout', (oldRubro, activeRubro) => {
    const product = {
      rubroContext: oldRubro,
      unit: 'pza',
      saleType: 'unit',
      barcode: '7500000000012',
      conversionFactor: { enabled: true, purchaseUnit: 'caja', factor: 12 },
      metadata: {
        pharmacy: { kind: 'medicine', concentration: '500 mg', status: 'confirmed', fraction: 'VI' },
        pharmacyComposition: { activeSubstance: 'Paracetamol' }
      },
      activeSubstance: 'Paracetamol',
      concentration: '500 mg'
    };
    const { presentation, rows } = rowsFor(product, [activeRubro]);
    const labels = rows.map(({ label }) => label);

    expect(presentation.rubro).toBe(activeRubro);
    if (activeRubro === 'farmacia') {
      expect(labels).toContain('Concentración');
      expect(labels).not.toContain('Conversión');
      expect(labels).not.toContain('Modo de venta');
    } else {
      expect(labels).toContain('Modo de venta');
      expect(labels).not.toContain('Concentración');
      expect(labels).not.toContain('Principios activos');
      expect(labels).not.toContain('Clasificación sanitaria');
    }
  });

  it('keeps pharmacy fields out of a pharmacy other product and preserves pending medicine classification', () => {
    const other = rowsFor({
      rubroContext: 'farmacia',
      barcode: '7500000000013',
      laboratory: 'Texto antiguo',
      metadata: { pharmacy: { kind: 'other', concentration: 'residual' } }
    }, ['farmacia']);
    expect(other.presentation.showPharmacyDetails).toBe(false);
    expect(other.rows.map(({ label }) => label)).not.toContain('Concentración');

    const medicine = rowsFor({
      rubroContext: 'farmacia',
      laboratoryId: 'missing-lab',
      metadata: { pharmacy: { kind: 'medicine', status: 'pending' } },
      activeSubstance: 'Paracetamol',
      concentration: '500 mg'
    }, ['farmacia']);
    expect(medicine.rows).toContainEqual({ label: 'Laboratorio', value: 'No resuelto en el catálogo vigente', group: 'pharmacy' });
    expect(medicine.rows).toContainEqual({ label: 'Clasificación sanitaria', value: 'Pendiente de confirmar', group: 'pharmacy' });
  });

  it('shows only backed and licensed details for all seven rubros', () => {
    const details = [
      ['farmacia', { rubroContext: 'farmacia', unit: 'pza', metadata: { pharmacy: { kind: 'medicine', fraction: 'VI', status: 'confirmed' } }, activeSubstance: 'Paracetamol' }, ['Principios activos', 'Clasificación sanitaria']],
      ['abarrotes', { rubroContext: 'abarrotes', saleType: 'bulk', unit: 'kg', barcode: '750001', conversionFactor: { enabled: true, purchaseUnit: 'caja', factor: 12 }, minStock: 2, maxStock: 20 }, ['Modo de venta', 'Presentación de compra', 'Conversión', 'Código de barras', 'Existencias mínimas']],
      ['hardware', { rubroContext: 'hardware', saleType: 'unit', unit: 'mt', sku: 'FER-1', barcode: '750002', location: 'Pasillo 3' }, ['Modo de venta', 'Ubicación']],
      ['verduleria/fruteria', { rubroContext: 'verduleria/fruteria', saleType: 'bulk', unit: 'kg', conservation: 'Refrigerar', expirationMode: 'SHELF_LIFE', shelfLifeValue: 4, shelfLifeUnit: 'weeks' }, ['Modo de venta', 'Conservación', 'Vida útil']],
      ['apparel', { rubroContext: 'apparel', sku: 'CAM-1', hasVariants: true }, ['Tallas', 'Colores', 'Combinaciones completas']],
      ['food_service', { rubroContext: 'food_service', restaurantType: 'dish', recipe: [{ ingredientId: 'rice', quantity: 1 }], printStation: 'Cocina', prepTime: 8 }, ['Tipo de producto', 'Estado de receta', 'Estación de preparación', 'Tiempo de preparación']],
      ['otro', { rubroContext: 'otro', unit: 'pza', barcode: '750003' }, ['Unidad de venta', 'Código de barras']]
    ];
    const activeRubros = RUBROS;

    details.forEach(([rubro, product, labels]) => {
      const batchSummary = rubro === 'apparel'
        ? { variantCount: 2, variantSizes: ['M', 'S'], variantColors: ['Azul', 'Rojo'] }
        : null;
      const { rows } = rowsFor(product, activeRubros, batchSummary);
      const actualLabels = rows.map(({ label }) => label);
      labels.forEach((label) => expect(actualLabels, `${rubro}: ${label}`).toContain(label));
      if (['hardware', 'apparel'].includes(rubro)) {
        expect(actualLabels, `${rubro}: SKU se presenta únicamente en la cabecera`).not.toContain('SKU');
      }
      if (rubro === 'hardware') expect(rows.find(({ label }) => label === 'Modo de venta')?.value).toBe('Por medida · m');
      if (rubro !== 'farmacia') expect(actualLabels).not.toContain('Principios activos');
    });
  });

  it('does not infer a restaurant type when the persisted product fields do not identify it', () => {
    const { rows } = rowsFor({ rubroContext: 'food_service', productType: 'sellable' }, ['food_service']);
    expect(rows.map(({ label }) => label)).not.toContain('Tipo de producto');
  });

  it('keeps usable classified medicine expiry independent from an ambiguous or incompatible visual context', () => {
    const product = {
      rubroContext: 'farmacia',
      expiryDate: '2026-08-20',
      metadata: { pharmacy: { kind: 'medicine', status: 'pending' } }
    };
    const expiryState = { expiryDate: '2026-08-20', status: 'valid' };

    expect(canDisplayOperationalProductExpiry(product, expiryState, {
      activeRubros: ['farmacia', 'abarrotes'],
      getFeaturesForRubro: getFeaturesForActiveRubro(['farmacia', 'abarrotes'])
    })).toBe(true);
    expect(canDisplayOperationalProductExpiry(product, expiryState, {
      activeRubros: ['apparel'],
      getFeaturesForRubro: getFeaturesForActiveRubro(['apparel'])
    })).toBe(true);
  });

  it('requires an applicable expiry policy and does not revive residual clothing dates', () => {
    const expiryState = { expiryDate: '2026-08-20', status: 'expired' };
    const activeGroceries = {
      activeRubros: ['abarrotes'],
      getFeaturesForRubro: getFeaturesForActiveRubro(['abarrotes'])
    };
    const activeApparel = {
      activeRubros: ['apparel'],
      getFeaturesForRubro: getFeaturesForActiveRubro(['apparel'])
    };

    expect(canDisplayOperationalProductExpiry({ expirationMode: 'NONE' }, expiryState, activeGroceries)).toBe(false);
    expect(canDisplayOperationalProductExpiry({ expirationMode: 'STRICT' }, expiryState, activeGroceries)).toBe(true);
    expect(canDisplayOperationalProductExpiry({ rubroContext: 'apparel', expirationMode: 'STRICT' }, expiryState, activeApparel)).toBe(false);
    expect(canDisplayOperationalProductExpiry({ rubroContext: 'apparel', expirationMode: 'NONE' }, expiryState, activeApparel)).toBe(false);
  });

  it('allows waste for an ambiguous recipe-backed restaurant product only with active restaurant capability', () => {
    const product = { recipe: [{ ingredientId: 'rice', quantity: 1 }] };
    const activeRubros = ['food_service', 'abarrotes'];
    const getFeaturesForRubro = getFeaturesForActiveRubro(activeRubros);
    const presentation = resolveProductCardPresentation(product, { activeRubros, getFeaturesForRubro });

    expect(presentation.isAmbiguous).toBe(true);
    expect(presentation.canDisplayWaste).toBe(false);
    expect(shouldOfferProductWasteAction(product, presentation, { activeRubros, getFeaturesForRubro })).toBe(true);
    expect(shouldOfferProductWasteAction({ ...product, recipe: [] }, presentation, { activeRubros, getFeaturesForRubro })).toBe(false);
    expect(shouldOfferProductWasteAction(product, presentation, {
      activeRubros: ['abarrotes', 'apparel'],
      getFeaturesForRubro: getFeaturesForActiveRubro(['abarrotes', 'apparel'])
    })).toBe(false);
  });
});
