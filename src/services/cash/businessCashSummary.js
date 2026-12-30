import { Money } from '../../utils/moneyMath';
import { getBusinessInstantStatus } from '../../utils/businessTime';
import { resolveExpectedCashAmount } from '../cajaProjection';
import { isCanonicalCashStation, isLocalStationKey } from './cashStation';

const OPEN_STATUSES = new Set(['open', 'abierta']);
const HOUR_MS = 60 * 60 * 1000;
export const CASH_SESSION_AGE_THRESHOLDS_HOURS = Object.freeze({
  warning: 12,
  important: 24,
  review: 72
});

export const canShowBusinessCashSummary = ({
  isCloudCash = false,
  isReadOnly = false,
  cashActor = null,
  adminOpenSessions = null
} = {}) => Boolean(
  isCloudCash &&
  !isReadOnly &&
  !cashActor?.isStaff &&
  Array.isArray(adminOpenSessions)
);

const amountOf = (session, cloudKey, localKey) => (
  session?.[cloudKey] ?? session?.[localKey] ?? 0
);

const firstSafeLabel = (...values) => values.find((value) => (
  typeof value === 'string' && value.trim()
))?.trim() || null;

/**
 * Only server-provided human-readable names are suitable for an operational
 * report. UUIDs, fingerprints, actor keys and local cache keys are never
 * rendered as station labels.
 */
export const getCashSessionStationLabel = (session = {}) => (
  firstSafeLabel(
    session.station_name,
    session.stationName,
    session.device_name,
    session.deviceName,
    session.openedByDeviceName,
    session.opened_by_device_name,
    session.openingDeviceName,
    session.opening_device_name,
    session.metadata?.station_name,
    session.metadata?.stationName,
    session.metadata?.device_name,
    session.metadata?.deviceName,
    session.metadata?.opened_by_device_name,
    session.metadata?.openedByDeviceName,
    session.metadata?.opening_device_name,
    session.metadata?.openingDeviceName
  ) || (
    [session.cashStationId, session.cash_station_id, session.localStationKey, session.local_station_key,
      session.metadata?.cashStationId, session.metadata?.cash_station_id]
      .some((identity) => isCanonicalCashStation(identity) || isLocalStationKey(identity))
      ? 'Estación identificada · sin nombre personalizado'
      : 'Estación no verificada'
  )
);

export const isOpenBusinessCashSession = (session = {}) => (
  Boolean(session) &&
  OPEN_STATUSES.has(String(session.status ?? session.estado ?? '').toLowerCase()) &&
  !session.deleted_at &&
  !session.deletedAt
);

export const isStaffCashSession = (session = {}) => (
  String(session.device_role ?? session.deviceRole ?? '').toLowerCase() === 'staff' ||
  Boolean(session.staff_user_id ?? session.staffUserId) ||
  String(session.actor_key ?? session.actorKey ?? '').startsWith('staff:')
);

const sessionKey = (session, index) => String(session?.id || session?.cash_session_id || `unidentified-${index}`);
const sessionServerVersion = (session = {}) => {
  const value = session.server_version ?? session.serverVersion;
  if (value === null || value === undefined || value === '') return null;
  const version = Number(value);
  return Number.isSafeInteger(version) && version >= 0 ? version : null;
};

const conflictingCashSnapshot = (session) => ({
  ...session,
  expected_cash_total: null,
  total_teorico_cloud: null,
  expectedCashStatus: 'conflicting'
});

export const chooseCashSessionSnapshot = (current, incoming) => {
  const currentVersion = sessionServerVersion(current);
  const incomingVersion = sessionServerVersion(incoming);
  if (currentVersion !== null && incomingVersion !== null && currentVersion !== incomingVersion) {
    return incomingVersion > currentVersion ? incoming : current;
  }

  const currentAmount = resolveExpectedCashAmount(current);
  const incomingAmount = resolveExpectedCashAmount(incoming);
  if (currentAmount.status === 'available' && incomingAmount.status === 'available'
    && currentAmount.amount === incomingAmount.amount) return current;
  if (currentAmount.status === 'unavailable' && incomingAmount.status === 'unavailable') return current;
  return conflictingCashSnapshot(current);
};

// The current-session RPC includes the active actor in admin_open_sessions. This
// normalizer intentionally deduplicates it by ID before calculating any amount.
export const getUniqueOpenBusinessCashSessions = (openSessions = [], currentCashSession = null) => {
  const sessions = Array.isArray(openSessions) ? openSessions : [];
  const byId = new Map();

  sessions.forEach((session, index) => {
    if (!isOpenBusinessCashSession(session)) return;
    const key = sessionKey(session, index);
    const existing = byId.get(key);
    byId.set(key, existing ? chooseCashSessionSnapshot(existing, session) : session);
  });

  if (isOpenBusinessCashSession(currentCashSession)) {
    const currentKey = sessionKey(currentCashSession, 'current');
    const existing = byId.get(currentKey);
    byId.set(currentKey, existing ? chooseCashSessionSnapshot(existing, currentCashSession) : currentCashSession);
  }

  return [...byId.values()];
};

const addAmount = (summary, field, value) => {
  if (summary[field] === null) return;
  try {
    summary[field] = Money.toExactString(Money.add(summary[field], value));
  } catch {
    // A malformed breakdown cannot invalidate an independently confirmed balance.
    summary[field] = null;
  }
};

export const buildBusinessCashSummary = (openSessions, currentCashSession = null) => {
  const sessions = getUniqueOpenBusinessCashSessions(openSessions, currentCashSession);
  const incomplete = !Array.isArray(openSessions) || openSessions.some((row) => !row)
    || sessions.some((row) => {
      const id = row.id ?? row.cash_session_id;
      return typeof id !== 'string' || !id.trim() || id.trim() !== id
        || (row.cash_session_id !== undefined && row.cash_session_id !== null && row.cash_session_id !== id);
    });
  const currentId = currentCashSession?.id || currentCashSession?.cash_session_id || null;
  let expectedCashTotal = Money.init(0);
  let expectedCashUnavailableCount = 0;
  let expectedCashConflictCount = 0;
  const groupTotals = {
    currentActor: { total: Money.init(0), unavailable: false },
    otherAdmin: { total: Money.init(0), unavailable: false },
    staff: { total: Money.init(0), unavailable: false }
  };
  const summary = {
    openCount: sessions.length,
    expectedCashTotal: '0',
    expectedCashStatus: 'confirmed',
    expectedCashUnavailableCount: 0,
    expectedCashConflictCount: 0,
    openingTotal: '0',
    cashSalesTotal: '0',
    customerPaymentsTotal: '0',
    entriesTotal: '0',
    exitsTotal: '0',
    currentActorTotal: '0',
    otherAdminTotal: '0',
    otherAdminCount: 0,
    staffTotal: '0',
    sessions
  };

  sessions.forEach((session) => {
    const expectedCash = resolveExpectedCashAmount(session);
    const group = currentId && String(session.id || session.cash_session_id) === String(currentId)
      ? groupTotals.currentActor
      : isStaffCashSession(session)
        ? groupTotals.staff
        : groupTotals.otherAdmin;
    if (expectedCash.status === 'available') {
      expectedCashTotal = Money.add(expectedCashTotal, expectedCash.amount);
      group.total = Money.add(group.total, expectedCash.amount);
    } else {
      expectedCashUnavailableCount += 1;
      if (expectedCash.status === 'conflicting') expectedCashConflictCount += 1;
      group.unavailable = true;
    }
    addAmount(summary, 'openingTotal', amountOf(session, 'opening_amount', 'monto_inicial'));
    addAmount(summary, 'cashSalesTotal', amountOf(session, 'cash_sales_total', 'ventas_efectivo'));
    addAmount(summary, 'customerPaymentsTotal', amountOf(session, 'customer_payments_total', 'abonos_fiado'));
    addAmount(summary, 'entriesTotal', amountOf(session, 'cash_entries_total', 'entradas_efectivo'));
    addAmount(summary, 'exitsTotal', amountOf(session, 'cash_exits_total', 'salidas_efectivo'));

    if (group === groupTotals.otherAdmin) {
      summary.otherAdminCount += 1;
    }
  });

  summary.expectedCashTotal = incomplete || expectedCashUnavailableCount > 0
    ? null
    : Money.toExactString(expectedCashTotal);
  summary.expectedCashStatus = expectedCashConflictCount > 0
    ? 'conflicting'
    : incomplete || expectedCashUnavailableCount > 0
      ? 'unavailable'
      : 'confirmed';
  summary.expectedCashUnavailableCount = expectedCashUnavailableCount;
  summary.expectedCashConflictCount = expectedCashConflictCount;
  summary.currentActorTotal = groupTotals.currentActor.unavailable
    ? null
    : Money.toExactString(groupTotals.currentActor.total);
  summary.otherAdminTotal = groupTotals.otherAdmin.unavailable
    ? null
    : Money.toExactString(groupTotals.otherAdmin.total);
  summary.staffTotal = groupTotals.staff.unavailable
    ? null
    : Money.toExactString(groupTotals.staff.total);

  return summary;
};

export const getCashSessionAge = (openedAt, now = Date.now()) => {
  const instantStatus = getBusinessInstantStatus(openedAt, now);
  if (instantStatus === 'missing') {
    return { level: 'unknown', label: 'Fecha de apertura no disponible', detail: 'No se recibió la fecha y hora de apertura.' };
  }
  if (instantStatus === 'invalid') {
    return { level: 'unknown', label: 'Fecha de apertura inválida', detail: 'La fecha y hora recibidas no se pueden interpretar.' };
  }
  if (instantStatus === 'future') {
    return { level: 'unknown', label: 'Fecha de apertura inconsistente', detail: 'La fecha de apertura está en el futuro.' };
  }

  const openedTime = openedAt instanceof Date ? openedAt.getTime() : new Date(openedAt).getTime();
  if (!Number.isFinite(openedTime)) {
    return { level: 'unknown', label: 'Fecha de apertura inválida', detail: 'La fecha y hora recibidas no se pueden interpretar.' };
  }

  const elapsedMs = now - openedTime;
  const minutes = Math.floor(elapsedMs / 60000);
  const hours = Math.floor(elapsedMs / HOUR_MS);
  const days = Math.floor(hours / 24);
  const label = minutes < 1
    ? 'Recién abierta'
    : minutes < 60
      ? `Abierta hace ${minutes} min`
      : days > 0
        ? `Abierta hace ${days} ${days === 1 ? 'día' : 'días'}`
        : `Abierta hace ${hours} h`;

  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.review) {
    return {
      level: 'review',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace 3 días o más',
      detail: 'Te recomendamos revisar este turno y realizar el corte cuando corresponda.'
    };
  }
  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.important) {
    return {
      level: 'important',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace más de 24 horas',
      detail: 'Este recordatorio se debe al tiempo que lleva abierto el turno. Por sí solo no indica un descuadre. Revisa tu corte cuando corresponda.'
    };
  }
  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.warning) {
    return {
      level: 'warning',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace más de 12 horas',
      detail: 'Turno abierto desde hace más de 12 horas.'
    };
  }
  return { level: 'normal', label, durationLabel: label, message: label, detail: label };
};
