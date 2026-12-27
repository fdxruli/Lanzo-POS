import { Money } from '../../utils/moneyMath';
import { getBusinessDateKey } from '../../utils/businessTime';
import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';

const FORMULA_PREFIX = /^\s*[=+@-]/u;

export const formatCashReportAmount = (value, missingLabel = 'No disponible') => {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return missingLabel;
  try {
    return formatCurrencyMXN(Money.toNumber(Money.init(value)), missingLabel);
  } catch {
    return 'Dato no disponible';
  }
};

// The Cloud CSV must not substitute local projections or merge contradictory aliases.
export const formatCloudCashReportAmount = (session, localKey, cloudKey) => {
  const hasCloud = Object.prototype.hasOwnProperty.call(session || {}, cloudKey);
  const cloudValue = session?.[cloudKey];
  const localValue = session?.[localKey];
  if (hasCloud && (cloudValue === null || cloudValue === undefined || String(cloudValue).trim() === '')) return 'No disponible';
  if (hasCloud && localValue !== null && localValue !== undefined && String(localValue).trim() !== '') {
    try {
      if (!Money.init(cloudValue).eq(Money.init(localValue))) return 'Dato contradictorio';
    } catch {
      return 'Dato no disponible';
    }
  }
  return formatCashReportAmount(hasCloud ? cloudValue : localValue);
};

export const escapeCashReportCell = (value, { protectFormula = false } = {}) => {
  let text = value === null || value === undefined ? '' : String(value);
  if (protectFormula && FORMULA_PREFIX.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};

export const serializeCashReportCsv = (headers, rows) => {
  const allRows = [
    { values: headers, untrustedColumns: [] },
    ...rows.map((row) => (Array.isArray(row) ? { values: row, untrustedColumns: [] } : row))
  ];
  return allRows.map(({ values, untrustedColumns = [] }) => {
    const untrusted = new Set(untrustedColumns);
    return values.map((cell, index) => escapeCashReportCell(cell, { protectFormula: untrusted.has(index) })).join(',');
  }).join('\n');
};

export const createCashReportFilename = (cashSession, businessTimezone = null) => {
  const openedAt = cashSession?.fecha_apertura ?? cashSession?.opened_at ?? null;
  const businessDate = getBusinessDateKey(openedAt, businessTimezone) || 'sin-fecha';
  const rawId = cashSession?.id ?? cashSession?.cash_session_id ?? '';
  const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-8);
  return `reporte_turno_caja_${businessDate}${safeId ? `_${safeId}` : ''}.csv`;
};
