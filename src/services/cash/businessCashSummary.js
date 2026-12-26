import { Money } from '../../utils/moneyMath';
import { getBusinessInstantStatus } from '../../utils/businessTime';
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

// The current-session RPC includes the active actor in admin_open_sessions. This
// normalizer intentionally deduplicates it by ID before calculating any amount.
export const getUniqueOpenBusinessCashSessions = (openSessions = [], currentCashSession = null) => {
  const sessions = Array.isArray(openSessions) ? openSessions : [];
  const byId = new Map();

  sessions.forEach((session, index) => {
    if (isOpenBusinessCashSession(session)) byId.set(sessionKey(session, index), session);
  });

  if (isOpenBusinessCashSession(currentCashSession)) {
    const currentKey = sessionKey(currentCashSession, 'current');
    if (!byId.has(currentKey)) byId.set(currentKey, currentCashSession);
  }

  return [...byId.values()];
};

const addAmount = (summary, field, value) => {
  summary[field] = Money.toExactString(Money.add(Money.init(summary[field]), Money.init(value)));
};

export const buildBusinessCashSummary = (openSessions = [], currentCashSession = null) => {
  const sessions = getUniqueOpenBusinessCashSessions(openSessions, currentCashSession);
  const currentId = currentCashSession?.id || currentCashSession?.cash_session_id || null;
  const summary = {
    openCount: sessions.length,
    expectedCashTotal: '0',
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
    const expectedCash = amountOf(session, 'expected_cash_total', 'total_teorico_cloud');
    addAmount(summary, 'expectedCashTotal', expectedCash);
    addAmount(summary, 'openingTotal', amountOf(session, 'opening_amount', 'monto_inicial'));
    addAmount(summary, 'cashSalesTotal', amountOf(session, 'cash_sales_total', 'ventas_efectivo'));
    addAmount(summary, 'customerPaymentsTotal', amountOf(session, 'customer_payments_total', 'abonos_fiado'));
    addAmount(summary, 'entriesTotal', amountOf(session, 'cash_entries_total', 'entradas_efectivo'));
    addAmount(summary, 'exitsTotal', amountOf(session, 'cash_exits_total', 'salidas_efectivo'));

    if (currentId && String(session.id || session.cash_session_id) === String(currentId)) {
      addAmount(summary, 'currentActorTotal', expectedCash);
    } else if (isStaffCashSession(session)) {
      addAmount(summary, 'staffTotal', expectedCash);
    } else {
      addAmount(summary, 'otherAdminTotal', expectedCash);
      summary.otherAdminCount += 1;
    }
  });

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
