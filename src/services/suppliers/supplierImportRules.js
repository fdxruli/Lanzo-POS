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
  batchSize: 200,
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
  let text = String(rawValue).normalize('NFKC').trim().replace(/[\s\u00a0]/g, '');
  text = text.replace(/(?:MXN|USD|CAD|EUR|\$|\u20ac|\u00a3)/gi, '');
  if (/[A-Za-z]|[^\d.,+-]/.test(text) || !text) {
    return { state: 'invalid', amount: null, raw: rawValue };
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
      return { state: 'invalid', amount: null, raw: rawValue };
    }
    normalized = `${decimalParts[0].split(groupMark).join('')}.${decimalParts[1]}`;
  } else if (commaCount || dotCount) {
    const mark = commaCount ? ',' : '.';
    const count = commaCount || dotCount;
    const parts = text.split(mark);
    if (count > 1) {
      if (!/^\d{1,3}$/.test(parts[0]) || parts.slice(1).some((part) => !/^\d{3}$/.test(part))) {
        return { state: 'invalid', amount: null, raw: rawValue };
      }
      normalized = parts.join('');
    } else if (/^\d+$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1] || '')) {
      normalized = `${parts[0]}.${parts[1]}`;
    } else if (/^\d{1,3}$/.test(parts[0]) && /^\d{3}$/.test(parts[1] || '')) {
      ambiguous = true;
      normalized = parts.join('');
    } else {
      return { state: 'invalid', amount: null, raw: rawValue };
    }
  } else {
    normalized = text;
  }

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) {
    return { state: 'invalid', amount: null, raw: rawValue };
  }
  try {
    const amount = canonicalDecimal(new Big(normalized).toString());
    if (amount === '0') return { state: 'zero', amount, raw: rawValue };
    return { state: ambiguous ? 'unknown' : 'valid', amount: ambiguous ? null : amount, raw: rawValue,
      ...(ambiguous ? { reason: 'ambiguous_thousands_or_decimal_separator' } : {}) };
  } catch {
    return { state: 'invalid', amount: null, raw: rawValue };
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

export const isSupplierOfferUsable = ({ offer, list, today, timeZone }) => {
  if (!offer || offer.quality !== 'valid'
    || offer.conflictState === 'unresolved'
    || !['valid', 'zero'].includes(offer.finalPrice?.state)
    || offer.finalPrice.amount === null || offer.finalPrice.amount === undefined) return false;
  if (getSupplierListValidityStatus(list, today, timeZone) !== 'current') return false;
  const promotion = getSupplierPromotionValidity({
    startDate: offer.promotionValidFrom,
    endDate: offer.promotionValidTo,
    list,
    today,
    timeZone
  });
  if (offer.promotion && promotion.status !== 'current') return false;
  return true;
};
