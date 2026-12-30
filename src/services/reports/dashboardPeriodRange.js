import {
  addBusinessCalendarDays,
  formatBusinessInstant,
  startOfBusinessDay,
  startOfBusinessMonth
} from '../../utils/businessTime';

// Períodos Cloud en días de calendario del negocio. Supabase usa fin exclusivo.
export const CLOUD_STATS_PERIODS = Object.freeze([
  { key: 'today', label: 'Hoy' },
  { key: 'last7', label: '7 días' },
  { key: 'last15', label: '15 días' },
  { key: 'thisMonth', label: 'Este mes' }
]);

export const buildCloudStatsRange = (key, now = new Date(), timeZone = null) => {
  if (!CLOUD_STATS_PERIODS.some((period) => period.key === key)) {
    throw new Error('DASHBOARD_PERIOD_UNSUPPORTED');
  }
  const today = startOfBusinessDay(now, timeZone);
  const start = key === 'thisMonth'
    ? startOfBusinessMonth(now, 0, timeZone)
    : key === 'last7'
      ? addBusinessCalendarDays(today, -6, timeZone)
      : key === 'last15'
        ? addBusinessCalendarDays(today, -14, timeZone)
        : today;
  const end = addBusinessCalendarDays(today, 1, timeZone);
  if (!start || !end) throw new Error('DASHBOARD_PERIOD_TIMEZONE_INVALID');
  return { dateFrom: start.toISOString(), dateTo: end.toISOString() };
};

const businessDaySerial = (instant, timeZone = null) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(instant);
  const part = (type) => Number(parts.find((entry) => entry.type === type)?.value);
  const year = part('year');
  const month = part('month');
  const day = part('day');
  return Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)
    ? Date.UTC(year, month - 1, day) / 86_400_000
    : Number.NaN;
};

export const countBusinessCalendarDays = (requestedRange, timeZone = null) => {
  const from = new Date(requestedRange?.dateFrom || '');
  const to = new Date(requestedRange?.dateTo || '');
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) return 0;
  const dayCount = businessDaySerial(to, timeZone) - businessDaySerial(from, timeZone);
  return Number.isInteger(dayCount) && dayCount > 0 ? dayCount : 0;
};

export const buildPreviousCloudStatsRange = (requestedRange, timeZone = null) => {
  const from = new Date(requestedRange?.dateFrom || '');
  const to = new Date(requestedRange?.dateTo || '');
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) return null;

  const dayCount = countBusinessCalendarDays(requestedRange, timeZone);
  if (dayCount <= 0) return null;

  const previousEnd = startOfBusinessDay(from, timeZone);
  const previousStart = addBusinessCalendarDays(previousEnd, -dayCount, timeZone);
  if (!previousStart || !previousEnd) return null;

  return { dateFrom: previousStart.toISOString(), dateTo: previousEnd.toISOString() };
};

export const cloudReportMatchesRange = (report, requestedRange) => {
  const range = report?.dateRange || report?.date_range || report?.raw?.date_range || {};
  const from = range.date_from || range.start || range.from || range.dateFrom;
  const to = range.date_to || range.end || range.to || range.dateTo;
  if (!requestedRange || !from || !to) return false;
  return Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to))
    && Date.parse(from) === Date.parse(requestedRange.dateFrom)
    && Date.parse(to) === Date.parse(requestedRange.dateTo);
};

export const describeCloudStatsRange = (requestedRange, timeZone = null) => {
  if (!requestedRange) return 'Rango no disponible';
  const from = new Date(requestedRange.dateFrom);
  const endInclusive = new Date(Date.parse(requestedRange.dateTo) - 1);
  const options = { day: '2-digit', month: '2-digit', year: 'numeric' };
  const fromLabel = formatBusinessInstant(from, timeZone, options);
  const endLabel = formatBusinessInstant(endInclusive, timeZone, options);
  return `${fromLabel} – ${endLabel}`;
};
