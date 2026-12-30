import { Money } from '../../utils/moneyMath';
import { resolveExpectedCashAmount } from '../cajaProjection';

const hasValue = (value) => value !== null
  && value !== undefined
  && !(typeof value === 'string' && value.trim() === '');

const parseAmount = (value) => {
  if (!hasValue(value)) return { status: 'missing', amount: null };
  try {
    return { status: 'available', amount: Money.init(value) };
  } catch {
    return { status: 'invalid', amount: null };
  }
};

export const resolveCashReceiptAmount = (record, keys, fallbackValue = undefined, allowFallback = false) => {
  const candidates = keys
    .map((key) => record && Object.prototype.hasOwnProperty.call(record, key)
      ? parseAmount(record[key])
      : { status: 'missing', amount: null })
    .filter((candidate) => candidate.status !== 'missing');

  if (candidates.some((candidate) => candidate.status === 'invalid')) {
    return { status: 'invalid', amount: null };
  }
  if (candidates.length > 1 && candidates.some(({ amount }) => !amount.eq(candidates[0].amount))) {
    return { status: 'conflicting', amount: null };
  }

  const primary = candidates[0] || { status: 'missing', amount: null };
  const fallback = allowFallback ? parseAmount(fallbackValue) : { status: 'missing', amount: null };
  if (primary.status !== 'missing' && fallback.status === 'available'
    && !primary.amount.eq(fallback.amount)) {
    return { status: 'conflicting', amount: null };
  }
  if (primary.status !== 'missing') return primary;
  return fallback;
};

const nonNegativeAmount = (result) => result.status === 'available' && result.amount.lt(0)
  ? { status: 'invalid', amount: null } : result;

const normalizedModeValues = (session = {}) => ['closing_mode', 'closingMode']
  .map((key) => session?.[key])
  .filter(hasValue)
  .map((value) => String(value).trim().toLowerCase());

export const resolveCashCloseModeEvidence = (session = {}) => {
  const modes = normalizedModeValues(session);
  if (!modes.length) return { status: 'missing', value: null };
  if (modes.some((mode) => mode !== modes[0])) return { status: 'conflicting', value: null };
  return { status: 'available', value: modes[0] };
};

const resolveExpected = (session, cashAuthority) => {
  if (cashAuthority === 'local') {
    const detail = session?.detalle_cierre || session?.close_detail || {};
    return resolveCashReceiptAmount(detail, ['total_teorico', 'expected_cash_total']);
  }
  const expected = resolveExpectedCashAmount(session);
  if (expected.status === 'available') return { status: 'available', amount: Money.init(expected.amount) };
  if (expected.status === 'conflicting') return { status: 'conflicting', amount: null };
  return { status: expected.reason === 'invalid_amount' ? 'invalid' : 'missing', amount: null };
};

/** Resolve the exact financial fields shown or reconciled by the close receipt. */
export const resolveCashCloseFinancialEvidence = ({
  session = null,
  cashAuthority = 'cloud',
  summary = null,
  summaryMatches = false
} = {}) => {
  const mode = resolveCashCloseModeEvidence(session);
  const isAdminUnverified = mode.status === 'available' && mode.value === 'admin_unverified';
  let expected = resolveExpected(session, cashAuthority);
  if (expected.status === 'missing' && summaryMatches) {
    expected = resolveCashReceiptAmount({}, [], summary?.teorico, true);
  }

  const openingFund = nonNegativeAmount(resolveCashReceiptAmount(
    session,
    ['monto_inicial', 'opening_amount'],
    summary?.fondoInicial,
    summaryMatches
  ));
  const counted = isAdminUnverified
    ? { status: 'missing', amount: null }
    : nonNegativeAmount(resolveCashReceiptAmount(
      session,
      ['monto_cierre', 'closing_counted_amount'],
      summary?.contado,
      summaryMatches
    ));
  let difference = isAdminUnverified
    ? { status: 'missing', amount: null }
    : resolveCashReceiptAmount(session, ['diferencia', 'cash_difference'], summary?.diferencia, summaryMatches);
  if (counted.status === 'available' && expected.status === 'available') {
    const calculated = Money.subtract(counted.amount, expected.amount);
    if (difference.status === 'missing') {
      difference = { status: 'available', amount: calculated, derived: true };
    } else if (difference.status === 'available' && !difference.amount.eq(calculated)) {
      difference = { status: 'conflicting', amount: null };
    }
  }

  let nextShiftFund = isAdminUnverified
    ? { status: 'missing', amount: null }
    : nonNegativeAmount(resolveCashReceiptAmount(
      session,
      ['monto_fondo_siguiente_turno', 'next_shift_fund'],
      summary?.fondoSiguiente,
      summaryMatches
    ));
  if (nextShiftFund.status === 'available' && counted.status === 'available'
    && nextShiftFund.amount.gt(counted.amount)) {
    nextShiftFund = { status: 'conflicting', amount: null };
  }

  return { mode, isAdminUnverified, openingFund, expected, counted, difference, nextShiftFund };
};

