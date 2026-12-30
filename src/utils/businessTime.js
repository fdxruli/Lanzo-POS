const DATE_PARTS_FORMATTER_OPTIONS = Object.freeze({
  calendar: 'gregory',
  numberingSystem: 'latn',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const DATE_TIME_PARTS_FORMATTER_OPTIONS = Object.freeze({
  ...DATE_PARTS_FORMATTER_OPTIONS,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

export const DEFAULT_BUSINESS_TIME_ZONE = 'America/Mexico_City';

const TIME_ZONE_VALIDITY_CACHE_LIMIT = 64;
const TIME_ZONE_VALIDITY_CACHE = new Map();

export const isValidTimeZone = (timeZone) => {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  const normalized = timeZone.trim();
  if (TIME_ZONE_VALIDITY_CACHE.has(normalized)) return TIME_ZONE_VALIDITY_CACHE.get(normalized);

  let isValid = true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: normalized });
  } catch {
    isValid = false;
  }

  if (TIME_ZONE_VALIDITY_CACHE.size >= TIME_ZONE_VALIDITY_CACHE_LIMIT) {
    TIME_ZONE_VALIDITY_CACHE.delete(TIME_ZONE_VALIDITY_CACHE.keys().next().value);
  }
  TIME_ZONE_VALIDITY_CACHE.set(normalized, isValid);
  return isValid;
};

export const resolveBusinessTimeZone = (timeZone, fallback = DEFAULT_BUSINESS_TIME_ZONE) => (
  isValidTimeZone(timeZone) ? timeZone.trim()
    : (isValidTimeZone(fallback) ? fallback.trim() : DEFAULT_BUSINESS_TIME_ZONE)
);

const readParts = (value, timeZone, withTime = false) => {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;

  if (!isValidTimeZone(timeZone)) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      ...(withTime ? {
        hour: date.getHours(),
        minute: date.getMinutes(),
        second: date.getSeconds()
      } : {})
    };
  }

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone.trim(),
    ...(withTime ? DATE_TIME_PARTS_FORMATTER_OPTIONS : DATE_PARTS_FORMATTER_OPTIONS)
  });
  const parts = Object.fromEntries(formatter.formatToParts(date)
    .filter(({ type }) => type !== 'literal')
    .map(({ type, value: partValue }) => [type, Number(partValue)]));
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    ...(withTime ? { hour: parts.hour, minute: parts.minute, second: parts.second } : {})
  };
};

export const getBusinessDateParts = (value, timeZone = null) => readParts(value, timeZone, false);

export const getBusinessDateKey = (value, timeZone = null) => {
  const parts = getBusinessDateParts(value, timeZone);
  return parts
    ? `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
    : null;
};

const wallClockAsUtc = ({ year, month, day, hour = 0, minute = 0, second = 0 }) => (
  Date.UTC(year, month - 1, day, hour, minute, second)
);

export const businessDateTimeToInstant = (parts, timeZone = null) => {
  if (!parts || !Number.isInteger(parts.year) || !Number.isInteger(parts.month)
    || !Number.isInteger(parts.day)) return null;
  if (!isValidTimeZone(timeZone)) {
    const local = new Date(parts.year, parts.month - 1, parts.day,
      parts.hour || 0, parts.minute || 0, parts.second || 0);
    return Number.isFinite(local.getTime()) ? local : null;
  }

  const targetWallClock = wallClockAsUtc(parts);
  let candidate = targetWallClock;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const observed = readParts(new Date(candidate), timeZone, true);
    if (!observed) return null;
    const correction = targetWallClock - wallClockAsUtc(observed);
    candidate += correction;
    if (correction === 0) return new Date(candidate);
  }

  return new Date(candidate);
};

export const startOfBusinessDay = (value = new Date(), timeZone = null) => {
  const parts = getBusinessDateParts(value, timeZone);
  return parts ? businessDateTimeToInstant({ ...parts, hour: 0, minute: 0, second: 0 }, timeZone) : null;
};

export const addBusinessCalendarDays = (value, days, timeZone = null) => {
  const parts = getBusinessDateParts(value, timeZone);
  if (!parts || !Number.isFinite(Number(days))) return null;
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + Number(days)));
  return businessDateTimeToInstant({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: 0,
    minute: 0,
    second: 0
  }, timeZone);
};

export const startOfBusinessMonth = (value = new Date(), monthOffset = 0, timeZone = null) => {
  const parts = getBusinessDateParts(value, timeZone);
  if (!parts || !Number.isFinite(Number(monthOffset))) return null;
  const month = new Date(Date.UTC(parts.year, parts.month - 1 + Number(monthOffset), 1));
  return businessDateTimeToInstant({
    year: month.getUTCFullYear(),
    month: month.getUTCMonth() + 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0
  }, timeZone);
};

export const businessDateKeyToStart = (dateKey, timeZone = null) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!match) return null;
  const parts = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const validation = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (validation.getUTCFullYear() !== parts.year
    || validation.getUTCMonth() + 1 !== parts.month
    || validation.getUTCDate() !== parts.day) return null;
  return businessDateTimeToInstant({ ...parts, hour: 0, minute: 0, second: 0 }, timeZone);
};

export const formatBusinessInstant = (value, timeZone = null, options = {}, locale = 'es-MX') => {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    ...options,
    ...(isValidTimeZone(timeZone) ? { timeZone: timeZone.trim() } : {})
  }).format(date);
};

const DATE_ONLY_VALUE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_CALENDAR_DATE_PREFIX_PATTERN = /^(\d{4}-\d{2}-\d{2})(?=$|[Tt\s])/;
const BUSINESS_INSTANT_FORMATTER_CACHE_LIMIT = 32;
const BUSINESS_INSTANT_FORMATTER_CACHE = new Map();

const parseCalendarDate = (value) => {
  if (typeof value !== 'string' || !DATE_ONLY_VALUE_PATTERN.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
};

const parseBusinessInstantRecord = (value, now = Date.now()) => {
  const normalizedValue = typeof value === 'string' ? value.trim() : value;
  if (normalizedValue === null || normalizedValue === undefined
    || (typeof normalizedValue === 'string' && !normalizedValue)) {
    return { status: 'missing', date: null, dateTime: null, dateOnly: false };
  }

  const dateOnly = typeof normalizedValue === 'string' && DATE_ONLY_VALUE_PATTERN.test(normalizedValue);
  const calendarDatePrefix = typeof normalizedValue === 'string'
    ? ISO_CALENDAR_DATE_PREFIX_PATTERN.exec(normalizedValue)?.[1]
    : null;
  if (calendarDatePrefix && !parseCalendarDate(calendarDatePrefix)) {
    return { status: 'invalid', date: null, dateTime: null, dateOnly };
  }

  const date = dateOnly
    ? parseCalendarDate(normalizedValue)
    : normalizedValue instanceof Date ? normalizedValue : new Date(normalizedValue);
  if (!date || !Number.isFinite(date.getTime())) {
    return { status: 'invalid', date: null, dateTime: null, dateOnly };
  }

  const original = typeof normalizedValue === 'string' ? normalizedValue : null;
  const dateTime = dateOnly
    ? normalizedValue
    : value instanceof Date
      ? date.toISOString()
      : typeof original === 'string' && original.includes('T')
        ? original
        : date.toISOString();
  return {
    status: date.getTime() > now ? 'future' : 'valid',
    date,
    dateTime,
    dateOnly
  };
};

export const getBusinessInstantStatus = (value, now = Date.now()) => (
  parseBusinessInstantRecord(value, now).status
);

const formatBusinessInstantRecord = (record, timeZone = null, locale = 'es-MX') => {
  if (!record.date || record.status === 'missing' || record.status === 'invalid') return null;
  const normalizedTimeZone = record.dateOnly
    ? 'UTC'
    : isValidTimeZone(timeZone) ? timeZone.trim() : null;
  const cacheKey = `${locale}|${record.dateOnly ? 'date' : 'date-time'}|${normalizedTimeZone || 'local'}`;
  let formatter = BUSINESS_INSTANT_FORMATTER_CACHE.get(cacheKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      ...(record.dateOnly ? DATE_PARTS_FORMATTER_OPTIONS : DATE_TIME_PARTS_FORMATTER_OPTIONS),
      ...(normalizedTimeZone ? { timeZone: normalizedTimeZone } : {})
    });
    if (BUSINESS_INSTANT_FORMATTER_CACHE.size >= BUSINESS_INSTANT_FORMATTER_CACHE_LIMIT) {
      BUSINESS_INSTANT_FORMATTER_CACHE.delete(BUSINESS_INSTANT_FORMATTER_CACHE.keys().next().value);
    }
    BUSINESS_INSTANT_FORMATTER_CACHE.set(cacheKey, formatter);
  }
  return formatter.format(record.date);
};

export const getBusinessInstantPresentation = (value, timeZone = null, locale = 'es-MX', now = Date.now()) => {
  const record = parseBusinessInstantRecord(value, now);
  return {
    status: record.status,
    dateTime: record.dateTime,
    formatted: formatBusinessInstantRecord(record, timeZone, locale)
  };
};

/**
 * Present an instant in the business timezone. A date-only value stays a
 * calendar date so formatting cannot shift it across timezones or invent a
 * clock time that the record does not contain.
 */
export const formatBusinessInstantForDisplay = (value, timeZone = null, locale = 'es-MX') => {
  return getBusinessInstantPresentation(value, timeZone, locale).formatted;
};

export const getBusinessInstantDateTimeValue = (value) => {
  return parseBusinessInstantRecord(value).dateTime;
};

export const formatBusinessDateKey = (dateKey, timeZone = null, options = {}) => {
  const instant = businessDateKeyToStart(dateKey, timeZone);
  if (!instant) return null;
  return formatBusinessInstant(instant, timeZone, {
    year: 'numeric', month: '2-digit', day: '2-digit', ...options
  });
};

export const formatBusinessDateTimeInput = (value, timeZone = null) => {
  const parts = readParts(value, timeZone, true);
  if (!parts) return '';
  const clock = [parts.hour, parts.minute].map((part) => String(part).padStart(2, '0')).join(':');
  return `${getBusinessDateKey(value, timeZone)}T${clock}`;
};

export const parseBusinessDateTimeInput = (value, timeZone = null) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const instant = businessDateTimeToInstant({ year, month, day, hour, minute }, timeZone);
  return instant && formatBusinessDateTimeInput(instant, timeZone) === value ? instant : null;
};
