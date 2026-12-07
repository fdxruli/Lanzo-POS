import { parseStrictCalendarDate } from '../utils/dateUtils';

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
    expiryDate: strictMissingDate || !independentTarget ? normalizedDate : batch.expiryDate,
    alertTargetDate: independentTarget && strictMissingDate ? batch.alertTargetDate : normalizedDate
  };
};
