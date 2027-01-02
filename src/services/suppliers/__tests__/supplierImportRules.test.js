import { describe, expect, it } from 'vitest';
import {
  dateRangesOverlap,
  getSupplierListValidityStatus,
  getSupplierPromotionValidity,
  isSupplierOfferUsable,
  normalizeSupplierPromotion,
  parseSupplierMoney,
  supplierNameKey
} from '../supplierImportRules';

describe('supplier offer and validity contracts', () => {
  it('keeps decimal amounts exact and distinguishes zero, absent, ambiguous and invalid values', () => {
    expect(parseSupplierMoney('$1,234.50')).toMatchObject({ state: 'valid', amount: '1234.5' });
    expect(parseSupplierMoney('USD 100')).toMatchObject({ state: 'valid', amount: '100', currencyEvidence: { code: 'USD' } });
    expect(parseSupplierMoney('EUR 90')).toMatchObject({ state: 'valid', amount: '90', currencyEvidence: { code: 'EUR' } });
    expect(parseSupplierMoney('$90')).toMatchObject({ state: 'valid', amount: '90', currencyEvidence: { symbol: '$', code: null } });
    expect(parseSupplierMoney('1.234,56')).toMatchObject({ state: 'valid', amount: '1234.56' });
    expect(parseSupplierMoney('123,45')).toMatchObject({ state: 'valid', amount: '123.45' });
    expect(parseSupplierMoney('0.00')).toMatchObject({ state: 'zero', amount: '0' });
    expect(parseSupplierMoney('')).toMatchObject({ state: 'absent', amount: null });
    expect(parseSupplierMoney('1,234')).toMatchObject({ state: 'unknown', amount: null });
    expect(parseSupplierMoney('1e3')).toMatchObject({ state: 'invalid', amount: null });
  });

  it('preserves explicit code and symbol contradictions while leaving dollar signs contextual', () => {
    expect(parseSupplierMoney('USD €100')).toMatchObject({ state: 'valid', amount: '100',
      currencyEvidence: { code: 'USD', symbol: '€', contradictory: true } });
    expect(parseSupplierMoney('EUR £90')).toMatchObject({ state: 'valid', amount: '90',
      currencyEvidence: { code: 'EUR', symbol: '£', contradictory: true } });
    expect(parseSupplierMoney('EUR €90')).toMatchObject({ state: 'valid', amount: '90',
      currencyEvidence: { code: 'EUR', symbol: '€' } });
    expect(parseSupplierMoney('$100')).toMatchObject({ state: 'valid', amount: '100',
      currencyEvidence: { code: null, symbol: '$' } });
  });

  it('distinguishes explicit no-promotion markers from missing and unknown promotion terms', () => {
    expect(normalizeSupplierPromotion('N/A')).toMatchObject({ value: '', validityState: 'not_applicable', raw: 'N/A' });
    expect(normalizeSupplierPromotion('Sin promoción')).toMatchObject({ value: '', validityState: 'not_applicable' });
    expect(normalizeSupplierPromotion('')).toMatchObject({ value: '', validityState: 'unknown', raw: '' });
    expect(normalizeSupplierPromotion('3%')).toMatchObject({ value: '3%', validityState: 'unknown' });
    const list = { currency: 'MXN', status: 'published', usable: true, validityConfirmed: true,
      validFrom: '2026-12-21', validTo: '2026-12-26' };
    expect(isSupplierOfferUsable({ offer: { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'none',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', promotion: '', promotionValidityState: 'unknown',
      finalPrice: { state: 'valid', amount: '10' } }, list, today: '2026-12-22',
    timeZone: 'America/Mexico_City' })).toBe(false);
    expect(isSupplierOfferUsable({ offer: { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'none',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', promotion: '', promotionValidityState: 'not_applicable',
      finalPrice: { state: 'valid', amount: '10' } }, list, today: '2026-12-22',
    timeZone: 'America/Mexico_City' })).toBe(true);
  });

  it('uses inclusive business calendar dates for list validity', () => {
    const list = { currency: 'MXN', status: 'published', usable: true, validityConfirmed: true,
      validFrom: '2026-12-21', validTo: '2026-12-26' };
    expect(getSupplierListValidityStatus(list, '2026-12-21', 'America/Mexico_City')).toBe('current');
    expect(getSupplierListValidityStatus(list, '2026-12-26', 'America/Mexico_City')).toBe('current');
    expect(getSupplierListValidityStatus(list, '2026-12-27', 'America/Mexico_City')).toBe('expired');
    expect(getSupplierListValidityStatus({ ...list, validFrom: '2027-01-01', validTo: '2027-01-26' }, '2026-12-27', 'America/Mexico_City')).toBe('future');
    expect(getSupplierListValidityStatus({ ...list, validFrom: '2026-12-25', validTo: null }, '2026-12-26', 'America/Mexico_City')).toBe('current');
    expect(getSupplierListValidityStatus({ ...list, validFrom: null, validTo: '2026-12-26' }, '2026-12-26', 'America/Mexico_City')).toBe('current');
    expect(getSupplierListValidityStatus({ ...list, validFrom: null, validTo: '2026-12-26' }, '2026-12-27', 'America/Mexico_City')).toBe('expired');
    expect(getSupplierListValidityStatus({ ...list, validityConfirmed: false }, '2026-12-26', 'America/Mexico_City')).toBe('unconfirmed');
    expect(getSupplierListValidityStatus(list, '2026-12-26', 'not-a-zone')).toBe('unconfirmed');
  });

  it('does not use promotions with unknown or contradictory periods', () => {
    const list = { currency: 'MXN', status: 'published', usable: true, validityConfirmed: true,
      validFrom: '2026-12-21', validTo: '2026-12-26' };
    expect(getSupplierPromotionValidity({ startDate: null, endDate: null, list,
      today: '2026-12-23', timeZone: 'America/Mexico_City' })).toMatchObject({ status: 'unknown', usable: false });
    expect(getSupplierPromotionValidity({ startDate: '2026-09-01', endDate: '2026-09-26', list,
      today: '2026-12-23', timeZone: 'America/Mexico_City' })).toMatchObject({ status: 'conflict', usable: false });
    expect(isSupplierOfferUsable({ offer: { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'none',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', promotion: '2x1', finalPrice: { amount: '8' } },
      list, today: '2026-12-23', timeZone: 'America/Mexico_City' })).toBe(false);
    expect(isSupplierOfferUsable({ offer: { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'none',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', promotion: '', promotionValidityState: 'not_applicable',
      finalPrice: { state: 'zero', amount: '0' } }, list, today: '2026-12-23',
    timeZone: 'America/Mexico_City' })).toBe(true);
    expect(isSupplierOfferUsable({ offer: { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'unresolved', promotionValidityState: 'not_applicable',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', promotion: '',
      finalPrice: { state: 'valid', amount: '8' } }, list, today: '2026-12-23',
    timeZone: 'America/Mexico_City' })).toBe(false);
  });

  it('keeps calendar status independent of the promotion and rejects missing evidence', () => {
    const list = { currency: 'MXN', status: 'published', usable: true, validityConfirmed: true,
      validFrom: '2038-12-21', validTo: '2038-12-26' };
    const timeZone = 'America/Mexico_City';
    const base = { currency: 'MXN', barcodeState: 'valid', description: 'Producto', conflictState: 'none',
      listPrice: { state: 'valid', amount: '12' }, quality: 'valid', finalPrice: { state: 'zero', amount: '0' } };
    const available = (today, fields) => isSupplierOfferUsable({ offer: { ...base, ...fields }, list, today, timeZone });
    const promo = { promotion: 'Oferta', promotionValidityState: 'confirmed',
      promotionValidFrom: '2038-12-22', promotionValidTo: '2038-12-24' };
    expect(available('2038-12-21', promo)).toBe(false);
    expect(available('2038-12-22', promo)).toBe(true);
    expect(available('2038-12-24', promo)).toBe(true);
    expect(available('2038-12-25', promo)).toBe(false);
    expect(getSupplierListValidityStatus(list, '2038-12-25', timeZone)).toBe('current');
    expect(available('2038-12-25', { promotion: '' })).toBe(false);
    expect(available('2038-12-25', { promotion: '', promotionValidityState: 'unknown' })).toBe(false);
    expect(available('2038-12-25', { promotion: '', promotionValidityState: 'not_applicable' })).toBe(true);
    expect(available('2038-12-25', { ...promo, promotionValidityState: 'not_applicable' })).toBe(false);
  });

  it('detects date overlap without choosing a version and normalizes local supplier names', () => {
    expect(dateRangesOverlap({ validityConfirmed: true, validFrom: '2026-12-01', validTo: '2026-12-26' },
      { validityConfirmed: true, validFrom: '2026-12-26', validTo: '2027-01-03' })).toBe(true);
    expect(dateRangesOverlap({ validityConfirmed: false }, { validityConfirmed: true,
      validFrom: '2026-12-01', validTo: '2026-12-26' })).toBe(false);
    expect(supplierNameKey('  Farmacia   Álamo ')).toBe('farmacia alamo');
  });
});
