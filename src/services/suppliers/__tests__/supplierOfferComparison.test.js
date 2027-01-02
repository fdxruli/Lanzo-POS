import { describe, expect, it } from 'vitest';
import { compareSupplierBarcodeOffers, compareSupplierOfferHistory } from '../supplierOfferComparison';

const list = (id, overrides = {}) => ({
  id,
  supplierId: `supplier-${id}`,
  status: 'published',
  validityConfirmed: true,
  validFrom: '2027-01-01',
  validTo: '2027-12-31',
  businessTimeZone: 'America/Mexico_City',
  currency: 'MXN',
  ...overrides
});

const offerRow = (id, amount, overrides = {}) => ({
  list: list(id),
  supplier: { id: `supplier-${id}`, name: `Proveedor ${id}` },
  offer: {
    id: `offer-${id}`,
    barcode: '0001234567890',
    barcodeState: 'valid',
    description: 'Producto de prueba',
    presentation: 'Caja con 20 tabletas',
    currency: 'MXN',
    listPrice: { state: 'valid', amount },
    finalPrice: { state: 'valid', amount },
    promotion: '',
    promotionPeriod: '',
    promotionValidityState: 'not_applicable',
    quality: 'valid',
    conflictState: 'none',
    issues: [],
    ...overrides.offer
  }
});

const compare = (rows, options = {}) => compareSupplierBarcodeOffers({
  rows,
  barcode: '0001234567890',
  today: '2027-03-10',
  timeZone: 'America/Mexico_City',
  ...options
});

describe('supplier barcode offer comparison', () => {
  it('uses the exact barcode and groups three compatible offers with the lowest current final price', () => {
    const result = compare([offerRow('a', '19.00'), offerRow('b', '17.84'), offerRow('c', '21.00')]);
    expect(result.identityIsExact).toBe(true);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      currentCount: 3,
      recommendation: 'Mejor precio vigente acreditado',
      savings: '3.16',
      savingsPercent: '15.0'
    });
    expect(result.groups[0].bestOffers.map((row) => row.offer.id)).toEqual(['offer-b']);
  });

  it('represents an exact tie without selecting an artificial single winner', () => {
    const result = compare([offerRow('a', '19.00'), offerRow('b', '19.00')]);
    expect(result.groups[0].recommendation).toBe('Empate en el mejor precio vigente');
    expect(result.groups[0].bestOffers).toHaveLength(2);
    expect(result.groups[0].savings).toBe('0');
  });

  it('does not recommend a lower price from a list that has expired', () => {
    const expired = offerRow('old', '17.84');
    expired.list.validTo = '2027-03-09';
    const result = compare([expired, offerRow('current', '19.00')]);
    expect(result.groups[0].bestOffers.map((row) => row.offer.id)).toEqual(['offer-current']);
    expect(result.groups[0].offers.find((row) => row.offer.id === 'offer-old').assessment.reason).toBe('Lista vencida');
  });

  it('keeps promotion validity independent from list validity and blocks an unknown current promotion', () => {
    const expiredPromotion = offerRow('expired-promo', '17.84', { offer: {
      promotion: 'Descuento distribuidor', promotionValidityState: 'confirmed',
      promotionValidFrom: '2027-02-01', promotionValidTo: '2027-03-09'
    } });
    const futurePromotion = offerRow('future-promo', '16.00', { offer: {
      promotion: 'Oferta siguiente', promotionValidityState: 'confirmed',
      promotionValidFrom: '2027-03-11', promotionValidTo: '2027-03-20'
    } });
    const unknownPromotion = offerRow('unknown-promo', '18.00', { offer: {
      promotion: 'Promoción', promotionValidityState: 'unknown'
    } });
    const current = offerRow('current', '19.00');
    const known = compare([expiredPromotion, futurePromotion, current]);
    expect(known.groups[0].bestOffers.map((row) => row.offer.id)).toEqual(['offer-current']);
    expect(known.groups[0].offers.map((row) => row.assessment.reason)).toEqual([
      'Promoción vencida', 'Promoción futura', 'Vigente'
    ]);

    const uncertain = compare([unknownPromotion, current]);
    expect(uncertain.groups[0].bestOffers).toEqual([]);
    expect(uncertain.groups[0].blockedReason).toMatch(/datos comerciales incompletos/u);
  });

  it('does not compare currencies or contradictory presentations', () => {
    const mxn = offerRow('mxn', '19.00');
    const usd = offerRow('usd', '1.00', { offer: { currency: 'USD' } });
    usd.list.currency = 'USD';
    const differentPack = offerRow('pack', '15.00', { offer: { presentation: 'Caja con 10 tabletas' } });
    const result = compare([mxn, usd, differentPack]);
    expect(result.groups.map((group) => group.currency)).toEqual(expect.arrayContaining(['MXN', 'USD']));
    expect(result.warnings).toContain('Hay monedas distintas. No se convierten ni se comparan entre sí.');
    expect(result.warnings).toContain('El mismo código aparece con presentaciones distintas. Revisa cada oferta por separado.');
    expect(result.groups.find((group) => group.presentation === 'Caja con 20 tabletas').bestOffers).toHaveLength(1);
  });

  it('preserves leading zeroes and never joins descriptive or unverified codes', () => {
    const valid = offerRow('a', '19.00');
    const mismatch = offerRow('b', '17.00', { offer: { barcode: '1234567890' } });
    expect(compare([valid]).identityIsExact).toBe(true);
    const result = compare([valid, mismatch]);
    expect(result.identityIsExact).toBe(false);
    expect(result.groups).toHaveLength(0);
    expect(result.separate).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/no se recomienda un ganador/u);
  });

  it('uses the inclusive final day, never recommends a future list, and withholds a partial comparison', () => {
    const inclusive = offerRow('inclusive', '18.00');
    inclusive.list.validTo = '2027-03-10';
    const future = offerRow('future', '16.00');
    future.list.validFrom = '2027-03-11';
    const result = compare([inclusive, future]);
    expect(result.groups[0].bestOffers.map((row) => row.offer.id)).toEqual(['offer-inclusive']);
    expect(result.groups[0].offers[1].assessment.reason).toBe('Lista futura');
    const partial = compare([inclusive], { complete: false });
    expect(partial.groups[0].bestOffers).toEqual([]);
    expect(partial.groups[0].blockedReason).toMatch(/completar la consulta/u);
  });

  it('shows incomplete current information and does not invent a best price', () => {
    const unknown = offerRow('unknown', '17.00', { offer: { conflictState: 'unresolved' } });
    const current = offerRow('current', '19.00');
    const result = compare([unknown, current]);
    expect(result.groups[0].bestOffers).toEqual([]);
    expect(result.groups[0].blockedReason).toMatch(/datos comerciales incompletos/u);
  });

  it('shows a historical variation only for an archived version of the same supplier, code, pack and currency', () => {
    const current = offerRow('current', '19.00');
    const group = compare([current]).groups[0];
    const currentRow = group.offers[0];
    const archived = {
      supplier: current.supplier,
      list: { ...current.list, id: 'previous-list', status: 'archived', version: 2,
        importedAt: '2027-03-01T12:00:00.000Z', validFrom: '2027-02-01', validTo: '2027-03-01' },
      rows: [{ ...current.offer, id: 'previous-offer', finalPrice: { state: 'valid', amount: '17.84' } }]
    };
    const result = compareSupplierOfferHistory({ currentRow, historicalLists: [archived] });
    expect(result).toMatchObject({ state: 'comparable', comparison: {
      previousAmount: '17.84', currentAmount: '19', change: '1.16', changePercent: '6.5',
      list: { version: 2, status: 'archived' }
    } });
    expect(compareSupplierOfferHistory({ currentRow, historicalLists: [{ ...archived,
      rows: [{ ...archived.rows[0], presentation: 'Caja con 10 tabletas' }] }] }).state).toBe('no-comparable-version');
  });
});
