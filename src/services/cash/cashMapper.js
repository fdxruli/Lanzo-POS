import { isCanonicalCashStation, isLocalStationKey } from './cashStation';
import { Money } from '../../utils/moneyMath';

export const CASH_SYNC_STATUS = Object.freeze({
  LOCAL: 'local',
  SYNCED: 'synced',
  PENDING: 'pending',
  CONFLICT: 'conflict',
  READONLY_CACHE: 'readonly_cache'
});

const nowIso = () => new Date().toISOString();

const asStringAmount = (value, fallback = '0') => {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
};

const asOptionalStringAmount = (value) => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  return String(value);
};

const readServerVersion = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const version = Number(value);
  return Number.isSafeInteger(version) && version >= 0 ? version : null;
};

const asIdentifier = (value) => {
  const normalized = String(value || '').trim();
  return normalized || null;
};

const firstIdentifier = (...values) => values.map(asIdentifier).find(Boolean) || null;

const firstSafeLabel = (...values) => values.find((value) => (
  typeof value === 'string' && value.trim().length > 0
))?.trim() || null;

const normalizeCommercialSalesAggregate = (totalValue, countValue) => {
  if ((typeof totalValue !== 'number' && typeof totalValue !== 'string')
    || (typeof countValue !== 'number' && typeof countValue !== 'string')) return null;

  const totalText = String(totalValue).trim();
  const countText = String(countValue).trim();
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(totalText) || !/^\d+$/.test(countText)) return null;

  try {
    const total = Money.init(totalText);
    const count = Number(countText);
    if (total.lt(0) || !Number.isSafeInteger(count) || (count === 0 && !total.eq(0))) return null;
    return { total: Money.toExactString(total), count };
  } catch {
    return null;
  }
};

const normalizeStatus = (status) => {
  if (status === 'open') return 'abierta';
  if (status === 'closed') return 'cerrada';
  if (status === 'cancelled') return 'cancelada';
  return status || 'abierta';
};

export const cloudCashSessionToLocal = (session = {}, existing = null) => {
  if (!session?.id) return null;

  const incomingServerVersion = readServerVersion(session.server_version);
  const existingServerVersion = readServerVersion(existing?.serverVersion ?? existing?.server_version);
  if (existing?.cloudCash === true
    && incomingServerVersion !== null
    && existingServerVersion !== null
    && incomingServerVersion < existingServerVersion) return existing;

  const syncedAt = nowIso();
  const serverCashStationId = firstIdentifier(
    session.cash_station_id,
    session.cashStationId,
    session.metadata?.cash_station_id,
    session.metadata?.cashStationId
  );
  const existingCashStationId = firstIdentifier(existing?.cashStationId, existing?.cash_station_id);
  const cashStationId = isCanonicalCashStation(serverCashStationId)
    ? serverCashStationId
    : (isCanonicalCashStation(existingCashStationId) ? existingCashStationId : null);
  const localStationKey = cashStationId
    ? null
    : firstIdentifier(
      existing?.localStationKey,
      existing?.local_station_key,
      isLocalStationKey(existingCashStationId) ? existingCashStationId : null
    );
  const stationName = firstSafeLabel(
    session.station_name,
    session.stationName,
    session.metadata?.station_name,
    session.metadata?.stationName,
    existing?.station_name,
    existing?.stationName
  );
  const deviceName = firstSafeLabel(
    session.device_name,
    session.deviceName,
    session.metadata?.device_name,
    session.metadata?.deviceName,
    existing?.device_name,
    existing?.deviceName
  );
  const openedByDeviceName = firstSafeLabel(
    session.opened_by_device_name,
    session.openedByDeviceName,
    session.metadata?.opened_by_device_name,
    session.metadata?.openedByDeviceName,
    existing?.opened_by_device_name,
    existing?.openedByDeviceName
  );
  const openingDeviceName = firstSafeLabel(
    session.opening_device_name,
    session.openingDeviceName,
    session.metadata?.opening_device_name,
    session.metadata?.openingDeviceName,
    existing?.opening_device_name,
    existing?.openingDeviceName
  );
  // Cloud writes and returns these fields together on the same cash-session row.
  // An absent or partial response is unknown; never join one side to a cached version.
  const hasSnakeCaseSalesAggregate = Object.prototype.hasOwnProperty.call(session, 'sales_total')
    || Object.prototype.hasOwnProperty.call(session, 'sales_count');
  const salesAggregate = normalizeCommercialSalesAggregate(
    hasSnakeCaseSalesAggregate ? session.sales_total : session.salesTotal,
    hasSnakeCaseSalesAggregate ? session.sales_count : session.salesCount
  );
  const local = {
    ...(existing || {}),
    id: session.id,
    cash_session_id: session.id,
    fecha_apertura: session.opened_at || existing?.fecha_apertura || syncedAt,
    fecha_cierre: session.closed_at || null,
    monto_inicial: asOptionalStringAmount(session.opening_amount),
    monto_conteo_inicial: asStringAmount(session.opening_counted_amount, asStringAmount(session.opening_amount)),
    monto_fondo_sugerido: asStringAmount(session.opening_suggested_amount),
    diferencia_apertura: asStringAmount(session.opening_difference),
    politica_apertura: null,
    apertura_origen: session.opening_origin || null,
    es_auto_apertura: false,
    estado: normalizeStatus(session.status),
    monto_cierre: session.closing_counted_amount === null || session.closing_counted_amount === undefined
      ? null
      : asStringAmount(session.closing_counted_amount),
    monto_fondo_siguiente_turno: session.next_shift_fund === null || session.next_shift_fund === undefined
      ? null
      : asStringAmount(session.next_shift_fund),
    ventas_efectivo: asOptionalStringAmount(session.cash_sales_total),
    loyalty_wallet_sales_total: asStringAmount(session.loyalty_wallet_sales_total),
    ventas_monedero: asStringAmount(session.loyalty_wallet_sales_total),
    abonos_fiado: asOptionalStringAmount(session.customer_payments_total),
    entradas_efectivo: asOptionalStringAmount(session.cash_entries_total),
    salidas_efectivo: asOptionalStringAmount(session.cash_exits_total),
    expected_cash_total: asOptionalStringAmount(session.expected_cash_total),
    total_teorico_cloud: asOptionalStringAmount(session.expected_cash_total),
    sales_total: salesAggregate?.total ?? null,
    sales_count: salesAggregate?.count ?? null,
    diferencia: session.cash_difference === null || session.cash_difference === undefined
      ? null
      : asStringAmount(session.cash_difference),
    responsable_apertura: session.responsible_name || existing?.responsable_apertura || 'Responsable',
    responsibleName: session.responsible_name || existing?.responsibleName || 'Responsable',
    station_name: stationName,
    stationName,
    device_name: deviceName,
    deviceName,
    opened_by_device_name: openedByDeviceName,
    openedByDeviceName,
    opening_device_name: openingDeviceName,
    openingDeviceName,
    comentarios_auditoria: session.audit_comments || null,
    detalle_cierre: session.close_detail || {},
    closingMode: session.closing_mode || null,
    reconciliationStatus: session.reconciliation_status || null,
    closureReasonCode: session.closure_reason_code || null,
    closedByAdminUserId: session.closed_by_admin_user_id || null,
    closedByName: firstSafeLabel(
      session.closed_by_actor_name,
      session.closedByActorName,
      session.close_detail?.metadata?.closed_by_actor_name,
      session.closeDetail?.metadata?.closed_by_actor_name,
      session.closedByName,
      existing?.closedByName
    ),
    metadata: session.metadata || existing?.metadata || {},
    updatedAt: session.updated_at || session.created_at || syncedAt,
    syncStatus: CASH_SYNC_STATUS.SYNCED,
    server_version: incomingServerVersion,
    serverVersion: incomingServerVersion,
    lastSyncedAt: syncedAt,
    cloudUpdatedAt: session.updated_at || session.created_at || null,
    actorKey: session.actor_key || null,
    originActorKey: session.opened_by_actor_key || session.actor_key || null,
    openedByActorKey: session.opened_by_actor_key || session.actor_key || null,
    closedByActorKey: session.closed_by_actor_key || null,
    lastIdempotencyKey: session.last_idempotency_key || existing?.lastIdempotencyKey || null,
    lastCloseIdempotencyKey: session.last_close_idempotency_key || existing?.lastCloseIdempotencyKey || null,
    staffUserId: session.staff_user_id || null,
    adminUserId: session.admin_user_id || null,
    deviceId: session.device_id || null,
    deviceRole: session.device_role || null,
    cashStationId,
    localStationKey,
    cashIdentityState: cashStationId
      ? 'canonical'
      : session.cash_identity_state || session.cashIdentityState || existing?.cashIdentityState || 'legacy_unresolved',
    scope: session.scope || 'actor',
    cloudCash: true,
    deletedAt: session.deleted_at || null
  };

  return local;
};

export const cloudCashMovementToLocal = (movement = {}, existing = null) => {
  if (!movement?.id) return null;

  const syncedAt = nowIso();
  const metadata = movement.metadata || existing?.metadata || {};
  const existingCashStationId = firstIdentifier(existing?.cashStationId, existing?.cash_station_id);
  const serverCashStationId = firstIdentifier(
    movement.cash_station_id,
    movement.cashStationId,
    metadata.cash_station_id,
    metadata.cashStationId
  );
  const cashStationId = isCanonicalCashStation(serverCashStationId)
    ? serverCashStationId
    : (isCanonicalCashStation(existingCashStationId) ? existingCashStationId : null);
  const localStationKey = cashStationId
    ? null
    : firstIdentifier(
      existing?.localStationKey,
      existing?.local_station_key,
      isLocalStationKey(existingCashStationId) ? existingCashStationId : null
    );
  const referenceType = movement.reference_type
    || movement.referenceType
    || existing?.referenceType
    || existing?.reference_type
    || null;
  const referenceId = movement.reference_id
    || movement.referenceId
    || existing?.referenceId
    || existing?.reference_id
    || null;
  const saleId = movement.sale_id
    || movement.saleId
    || (String(referenceType || '').toLowerCase() === 'sale' ? referenceId : null)
    || metadata.sale_id
    || metadata.saleId
    || existing?.saleId
    || existing?.sale_id
    || null;

  return {
    ...(existing || {}),
    id: movement.id,
    caja_id: movement.cash_session_id,
    cash_session_id: movement.cash_session_id,
    tipo: movement.type,
    monto: asStringAmount(movement.amount),
    concepto: movement.concept || '',
    fecha: movement.created_at || syncedAt,
    actor: movement.actor_name || null,
    actorName: movement.actor_name || null,
    origen: movement.source || 'manual',
    saleId,
    sale_id: saleId,
    referenceType,
    reference_type: referenceType,
    referenceId,
    reference_id: referenceId,
    metadata,
    syncStatus: CASH_SYNC_STATUS.SYNCED,
    serverVersion: Math.max(Number(existing?.serverVersion || 0), Number(movement.server_version || 1)),
    lastSyncedAt: syncedAt,
    cloudUpdatedAt: movement.created_at || syncedAt,
    actorKey: movement.actor_key || null,
    originActorKey: movement.origin_actor_key || movement.actor_key || null,
    performedByActorKey: movement.performed_by_actor_key || null,
    staffUserId: movement.staff_user_id || null,
    deviceId: movement.device_id || null,
    cashStationId,
    localStationKey,
    idempotencyKey: movement.idempotency_key || movement.idempotencyKey || existing?.idempotencyKey || null,
    cloudCash: true,
    deletedAt: movement.deleted_at || null
  };
};

export const localOpeningToCloudPayload = (openingData = {}) => ({
  opening_amount: asStringAmount(openingData.montoInicial ?? openingData.opening_amount),
  opening_counted_amount: asStringAmount(openingData.montoContado ?? openingData.opening_counted_amount),
  opening_suggested_amount: asStringAmount(openingData.montoSugerido ?? openingData.opening_suggested_amount),
  opening_difference: asStringAmount(openingData.diferenciaApertura ?? openingData.opening_difference),
  opening_origin: openingData.origen || openingData.opening_origin || 'manual',
  responsible_name: openingData.responsable || openingData.responsible_name || null,
  metadata: openingData.metadata || {}
});

export const localClosingToCloudPayload = ({ countedAmount, nextShiftFund, comments, metadata = {} } = {}) => ({
  closing_counted_amount: asStringAmount(countedAmount),
  next_shift_fund: asStringAmount(nextShiftFund),
  audit_comments: comments || '',
  metadata
});
