import { extractCalendarDate, parseStrictCalendarDate } from '../utils/dateUtils';

const CORRECTABLE_DATE_FIELDS = Object.freeze(['expiryDate', 'alertTargetDate']);

export const normalizeExpirationDateCorrectionPatch = (datePatch = {}) => {
  if (!datePatch || typeof datePatch !== 'object' || Array.isArray(datePatch)) {
    throw new Error('EXPIRATION_DATE_PATCH_INVALID');
  }

  const normalized = {};
  for (const field of CORRECTABLE_DATE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(datePatch, field)) continue;
    const calendarDate = extractCalendarDate(datePatch[field]);
    if (!calendarDate) throw new Error('EXPIRATION_DATE_INVALID');
    normalized[field] = parseStrictCalendarDate(calendarDate);
  }
  if (!Object.keys(normalized).length) throw new Error('EXPIRATION_DATE_PATCH_REQUIRED');
  return normalized;
};

export const buildExpirationDateCorrectionPatch = (batch, correction) => {
  if (!batch?.id || !batch?.productId || !correction || typeof correction !== 'object') {
    throw new Error('EXPIRATION_BATCH_IDENTITY_REQUIRED');
  }

  const patch = {};
  for (const field of CORRECTABLE_DATE_FIELDS) {
    const previous = batch[field] ?? batch[field === 'expiryDate' ? 'expiry_date' : 'alert_target_date'] ?? null;
    const next = correction[field]
      ?? correction[field === 'expiryDate' ? 'expiry_date' : 'alert_target_date']
      ?? null;
    // Preserve untouched legacy values, including invalid or absent dates.
    if (previous === next) continue;
    const nextCalendarDate = next ? extractCalendarDate(next) : null;
    if (!nextCalendarDate) throw new Error('EXPIRATION_DATE_INVALID');
    patch[field] = parseStrictCalendarDate(nextCalendarDate);
  }
  return normalizeExpirationDateCorrectionPatch(patch);
};

export const buildExpirationDateCorrection = ({
  batch,
  calendarDate,
  strictMissingDate = false,
  independentTarget = false
} = {}) => {
  if (!batch?.id || !batch?.productId) throw new Error('EXPIRATION_BATCH_IDENTITY_REQUIRED');
  const normalizedDate = parseStrictCalendarDate(calendarDate);
  if (!normalizedDate) throw new Error('EXPIRATION_DATE_REQUIRED');

  return {
    ...batch,
    expiryDate: strictMissingDate || !independentTarget
      ? normalizedDate
      : (batch.expiryDate ?? batch.expiry_date ?? null),
    alertTargetDate: independentTarget && strictMissingDate
      ? (batch.alertTargetDate ?? batch.alert_target_date ?? null)
      : normalizedDate
  };
};
