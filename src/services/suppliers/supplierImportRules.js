import Big from 'big.js';
import { isValidTimeZone } from '../../utils/businessTime';

export const SUPPLIER_IMPORT_LIMITS = Object.freeze({
  maxFileBytes: 10 * 1024 * 1024,
  maxRows: 20_000,
  maxColumns: 100,
  maxCells: 1_200_000,
  maxExpandedBytes: 40 * 1024 * 1024,
  maxZipEntries: 300,
  maxFieldLength: 2_000,
  // Shorter write transactions materially reduce query delay at 20k rows / CPU 6x.
  batchSize: 100,
  previewRows: 12
});

export const normalizeSupplierName = (value) => String(value || '')
  .normalize('NFKC').trim().replace(/\s+/g, ' ');

export const supplierNameKey = (value) => normalizeSupplierName(value)
  .toLocaleLowerCase('es-MX').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export const normalizeSupplierSearchName = (value) => supplierNameKey(value);

export const validateCalendarDateKey = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

export const getSupplierListValidityStatus = (list, today, businessTimeZone) => {
  if (list?.status === 'archived') return 'archived';
  if (list?.status !== 'published' || list?.usable === false) return 'incomplete';
  if (!list?.validityConfirmed || (!list?.validFrom && !list?.validTo)) return 'unconfirmed';
  if (!isValidTimeZone(businessTimeZone) || !validateCalendarDateKey(today)) return 'unconfirmed';
  if ((list.validFrom && !validateCalendarDateKey(list.validFrom))
    || (list.validTo && !validateCalendarDateKey(list.validTo))) return 'incomplete';
  if (list.validFrom && list.validTo && list.validFrom > list.validTo) return 'incomplete';
  if (list.validFrom && today < list.validFrom) return 'future';
  if (list.validTo && today > list.validTo) return 'expired';
  return 'current';
};

export const dateRangesOverlap = (left, right) => {
  if (!left?.validityConfirmed || !right?.validityConfirmed
    || (!left.validFrom && !left.validTo) || (!right.validFrom && !right.validTo)) return false;
  const leftStart = left.validFrom || '0000-01-01';
  const rightStart = right.validFrom || '0000-01-01';
  const leftEnd = left.validTo || '9999-12-31';
  const rightEnd = right.validTo || '9999-12-31';
  return leftStart <= rightEnd && rightStart <= leftEnd;
};

export const normalizeSupplierPromotion = (rawValue) => {
  const raw = rawValue === null || rawValue === undefined ? '' : String(rawValue).normalize('NFKC').trim();
  const key = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-MX')
    .replace(/[.\s]+/g, ' ').trim();
  const notApplicable = /^(?:n\s*\/\s*a|na|no aplica|sin promocion|sin oferta|no promocion)$/.test(key);
  return { value: notApplicable ? '' : raw, raw,
    validityState: notApplicable ? 'not_applicable' : 'unknown', notApplicable };
};

const canonicalDecimal = (value) => {
  const sign = value.startsWith('-') ? '-' : '';
  const unsigned = value.replace(/^[+-]/, '');
  const [wholeRaw, fractionRaw = ''] = unsigned.split('.');
  const whole = wholeRaw.replace(/^0+(?=\d)/, '') || '0';
  const fraction = fractionRaw.replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
};

/** Parse a displayed currency value without converting through Number. */
export const parseSupplierMoney = (rawValue) => {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') {
    return { state: 'absent', amount: null, raw: rawValue ?? null };
  }
  const original = String(rawValue).normalize('NFKC').trim();
  const codes = [...new Set([...original.matchAll(/\b(MXN|USD|CAD|EUR|GBP)\b/gi)].map((match) => match[1].toUpperCase()))];
  const symbols = [...new Set([...original.matchAll(/[$\u20ac\u00a3]/g)].map((match) => match[0]))];
  const symbol = symbols[0] || null;
  const symbolCode = symbol === '\u20ac' ? 'EUR' : symbol === '\u00a3' ? 'GBP' : null;
  const code = codes.length === 1 ? codes[0] : codes.length > 1 ? null : symbolCode;
  const codeSymbolConflict = codes.length === 1 && Boolean(symbolCode) && codes[0] !== symbolCode;
  const contradictory = codes.length > 1 || symbols.length > 1 || codeSymbolConflict;
  const currencyEvidence = codes.length || symbols.length ? {
    code, symbol, ...(codes.length > 1 ? { codes } : {}), ...(symbols.length > 1 ? { symbols } : {}),
    ...(contradictory ? { contradictory: true } : {}), source: codes.length ? 'explicit_code' : 'symbol'
  } : null;
  const withEvidence = (result) => currencyEvidence ? { ...result, currencyEvidence } : result;
  const text = original.replace(/\b(?:MXN|USD|CAD|EUR|GBP)\b/gi, '').replace(/[$\u20ac\u00a3]/g, '')
    .replace(/[\s\u00a0]/g, '');
  if (/[A-Za-z]|[^\d.,+-]/.test(text) || !text) {
    return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
  }

  const commaCount = (text.match(/,/g) || []).length;
  const dotCount = (text.match(/\./g) || []).length;
  let normalized;
  let ambiguous = false;
  if (commaCount && dotCount) {
    const decimalMark = text.lastIndexOf(',') > text.lastIndexOf('.') ? ',' : '.';
    const groupMark = decimalMark === ',' ? '.' : ',';
    const decimalParts = text.split(decimalMark);
    if (decimalParts.length !== 2 || !/^\d{1,2}$/.test(decimalParts[1])
      || !new RegExp(`^\\+?\\-?\\d{1,3}(?:\\${groupMark}\\d{3})*$`).test(decimalParts[0])) {
      return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
    }
    normalized = `${decimalParts[0].split(groupMark).join('')}.${decimalParts[1]}`;
  } else if (commaCount || dotCount) {
    const mark = commaCount ? ',' : '.';
    const count = commaCount || dotCount;
    const parts = text.split(mark);
    if (count > 1) {
      if (!/^\d{1,3}$/.test(parts[0]) || parts.slice(1).some((part) => !/^\d{3}$/.test(part))) {
        return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
      }
      normalized = parts.join('');
    } else if (/^\d+$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1] || '')) {
      normalized = `${parts[0]}.${parts[1]}`;
    } else if (/^\d{1,3}$/.test(parts[0]) && /^\d{3}$/.test(parts[1] || '')) {
      ambiguous = true;
      normalized = parts.join('');
    } else {
      return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
    }
  } else {
    normalized = text;
  }

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) {
    return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
  }
  try {
    const amount = canonicalDecimal(new Big(normalized).toString());
    if (amount === '0') return withEvidence({ state: 'zero', amount, raw: rawValue });
    return withEvidence({ state: ambiguous ? 'unknown' : 'valid', amount: ambiguous ? null : amount, raw: rawValue,
      ...(ambiguous ? { reason: 'ambiguous_thousands_or_decimal_separator' } : {}) });
  } catch {
    return withEvidence({ state: 'invalid', amount: null, raw: rawValue });
  }
};

export const getSupplierPromotionValidity = ({ startDate = null, endDate = null, list, today, timeZone }) => {
  if (!startDate && !endDate) return { status: 'unknown', usable: false };
  if ((startDate && !validateCalendarDateKey(startDate)) || (endDate && !validateCalendarDateKey(endDate))
    || !isValidTimeZone(timeZone)) return { status: 'invalid', usable: false };
  if (startDate && endDate && startDate > endDate) return { status: 'invalid', usable: false };
  if (!validateCalendarDateKey(today)) return { status: 'unknown', usable: false };
  if (list?.validFrom && startDate && startDate < list.validFrom) return { status: 'conflict', usable: false };
  if (list?.validTo && endDate && endDate > list.validTo) return { status: 'conflict', usable: false };
  if (startDate && today < startDate) return { status: 'future', usable: false };
  if (endDate && today > endDate) return { status: 'expired', usable: false };
  return { status: 'current', usable: true };
};

// A structurally valid duplicate can still be unsafe to use as a purchase offer.
const comparableOffer = (offer, list) => {
  if (!offer || offer.quality !== 'valid' || offer.conflictState !== 'none' || offer.barcodeState !== 'valid'
    || offer.currency !== list.currency || !offer.description?.trim()) return false;
  for (const price of [offer.listPrice, offer.finalPrice]) {
    const currency = price?.currencyEvidence;
    if (!['valid', 'zero'].includes(price?.state) || typeof price.amount !== 'string'
      || !/^\d+(?:\.\d+)?$/.test(price.amount)
      || (price.state === 'zero') !== /^0+(?:\.0+)?$/.test(price.amount)
      || currency?.contradictory || (currency?.code && currency.code !== list.currency)) return false;
  }
  const { promotionValidFrom: start, promotionValidTo: end } = offer;
  if (!offer.promotion && !offer.promotionPeriod && !start && !end) {
    return offer.promotionValidityState === 'not_applicable' && !offer.issues?.includes('promotion_validity_unknown');
  }
  return Boolean(offer.promotion && offer.promotionValidityState === 'confirmed'
    && validateCalendarDateKey(start) && validateCalendarDateKey(end) && start <= end
    && (!list.validFrom || start >= list.validFrom) && (!list.validTo || end <= list.validTo)
    && !offer.issues?.some(issue => issue.startsWith('promotion_')));
};

// Resolve the calendar once per snapshot, never persist the result for a day.
export const classifySupplierOffers = ({ list, today, timeZone }) => {
  const current = getSupplierListValidityStatus(list, today, timeZone) === 'current';
  return offer => {
    if (!comparableOffer(offer, list)) return 'incomplete';
    if (!current || (offer.promotionValidityState === 'confirmed'
      && (today < offer.promotionValidFrom || today > offer.promotionValidTo))) return 'inactive';
    return 'available';
  };
};

export const isSupplierOfferUsable = ({ offer, list, today, timeZone }) =>
  classifySupplierOffers({ list, today, timeZone })(offer) === 'available';
