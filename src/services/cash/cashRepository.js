import Logger from '../Logger';
import { showMessageModal } from '../utils';
import { Money } from '../../utils/moneyMath';
import { invalidateCloudCacheAfterCashMutation } from '../cloud';
import { generateIdempotencyKey } from '../sync/idempotency';
import {
  SYNC_ENTITY_TYPES,
  SYNC_OPERATIONS
} from '../sync/syncConstants';
import { posSyncOrchestrator } from '../sync/posSyncOrchestrator';
import { cashCloudRepository } from './cashCloudRepository';
import { readCashSessionHistory } from './cashHistoryReader';
import { cashLocalRepository, getCashLocalProjectionDiagnostics } from './cashLocalRepository';
import {
  areCashStationsEquivalent,
  CASH_STATION_IDENTITY_STATE,
  getCashStationIdFromCloudResponse,
  getCashStationIdentity,
  isCanonicalCashStation,
  persistCashStationBinding
} from './cashStation';
import {
  CASH_FINANCIAL_CODES,
  CASH_FINANCIAL_STATUS,
  assertCashFinancialWriteAccess,
  captureCashActorContext,
  CashFinancialError,
  deriveCashFinancialState
} from './cashFinancialGate';
import {
  FINANCIAL_DATA_AUTHORITY,
  assertFinancialAuthorityScopeCurrent,
  isSameFinancialAuthorityScope
} from '../auth/financialDataAuthority';
import {
  CASH_CLOUD_OFFLINE_MESSAGE,
  getCashMode
} from './cashActor';
import {
  CASH_NETWORK_UNAVAILABLE_CODE,
  CASH_NETWORK_UNAVAILABLE_MESSAGE,
  CASH_STALE_RESPONSE_CODE,
  isCashNetworkUnavailableError,
  normalizeCashNetworkError
} from './cashNetwork';
import { assertCanUseCashRegister, canAuditCashSessions } from './cashPermissions';
import {
  cloudCashMovementToLocal,
  cloudCashSessionToLocal,
  localClosingToCloudPayload,
  localOpeningToCloudPayload
} from './cashMapper';
import {
  claimFinancialIntentRecovery,
  FINANCIAL_INTENT_STATUS,
  FINANCIAL_PROJECTION_STATUS,
  listCashIdentityAdoptionRecoveries,
  markFinancialIntentProjectionApplied,
  markFinancialIntentProjectionFailed,
  releaseFinancialIntentRecoveryClaim,
  reserveCashIdentityAdoptionIntent,
  updateFinancialIntentForRecovery
} from '../financial/financialIntentLedger';
import { registerFinancialProjectionHandler } from '../financial/financialProjectionRegistry';
import {
  FINANCIAL_TIMEOUTS,
  getFinancialTimeoutMs,
  withFinancialTimeout
} from '../financial/financialTimeout';

import { actorRuntimeController } from '../auth/actorRuntimeController';

import './cashSyncHandler';

const fail = (message, code = 'CASH_ERROR', extra = {}) => ({
  success: false,
  code,
  message,
  ...extra
});

const ADMIN_CLOSE_REVIEW_CODES = new Set(['VERSION_CONFLICT', 'CASH_TOTALS_CHANGED']);
const CASH_AUTHORITY_UNAVAILABLE_MESSAGE = 'No se pudo acreditar si Caja debe operar en modo Local o Cloud. La operación no se registró.';
const CASH_AUDIT_SESSION_PAGE_SIZE = 500;
const CASH_AUDIT_SESSION_MAX_PAGES = 2;

const cashProjectionDiagnostics = {
  invalidCashSessionRecords: 0,
  invalidCashMovementRecords: 0
};

let cashNetworkWarningActive = false;

const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

const hasCloudValue = (value) => (
  value !== null
  && value !== undefined
  && String(value).trim() !== ''
);

const getCloudRecordActorKey = (value) => (
  value?.actor_key
  || value?.actorKey
  || value?.staff_user_id
  || value?.staffUserId
  || null
);

const getCloudRecordStationId = (value) => [
  value?.cash_station_id,
  value?.cashStationId,
  value?.metadata?.cash_station_id,
  value?.metadata?.cashStationId,
  value?.cash_station?.id,
  value?.cashStation?.id
].find((candidate) => isCanonicalCashStation(candidate)) || null;

const getStationIdentityEvidence = (record = {}) => [
  record?.cash_station_id,
  record?.cashStationId,
  record?.resolved_cash_station_id,
  record?.resolvedCashStationId,
  record?.local_station_key,
  record?.localStationKey,
  record?.cash_station?.id,
  record?.cashStation?.id,
  record?.metadata?.cash_station?.id,
  record?.metadata?.cashStation?.id,
  record?.metadata?.cash_station_id,
  record?.metadata?.cashStationId,
  record?.metadata?.resolved_cash_station_id,
  record?.metadata?.resolvedCashStationId,
  record?.metadata?.local_station_key,
  record?.metadata?.localStationKey
].filter((candidate) => candidate !== null && candidate !== undefined && String(candidate).trim() !== '')
  .map((candidate) => String(candidate).trim());

const getUnambiguousStationIdentity = (record) => {
  const evidence = getStationIdentityEvidence(record);
  if (evidence.length === 0 || !evidence.every((candidate) => areCashStationsEquivalent(candidate, candidate))) return null;
  return evidence.every((candidate) => areCashStationsEquivalent(candidate, evidence[0])) ? evidence[0] : null;
};

const getHistoricalActorIdentity = (record) => {
  const aliases = [record?.actor_key, record?.actorKey]
    .filter(hasCloudValue)
    .map((candidate) => String(candidate).trim());
  if (aliases.some((candidate) => candidate !== aliases[0])) return null;
  return aliases[0] || getCloudRecordActorKey(record);
};

const isHistoricalActorAllowed = (record, mode, { cloudAdminScope = false } = {}) => {
  const actorIdentity = getHistoricalActorIdentity(record);
  if (!actorIdentity) return false;
  return cloudAdminScope || actorIdentity === mode.actor?.actorKey;
};

const getHistoricalSessionState = (session) => {
  const explicitStatuses = [session?.status, session?.estado].filter(hasCloudValue)
    .map((value) => String(value).trim().toLowerCase());
  if (explicitStatuses.length === 0) return null;
  const states = explicitStatuses.map((value) => (
    value === 'closed' || value === 'cerrada' ? 'closed'
      : value === 'open' || value === 'abierta' ? 'open'
        : value === 'cancelled' || value === 'cancelada' ? 'cancelled'
          : null
  ));
  if (states.some((state) => state === null) || states.some((state) => state !== states[0])) return null;
  return states[0];
};

const getCreditedHistoricalTimestamp = (record) => {
  const rawValues = [record?.created_at, record?.createdAt, record?.fecha]
    .filter(hasCloudValue);
  if (rawValues.length === 0) return { status: 'missing', value: null, time: null };
  const parsed = rawValues.map((value) => ({ value, time: Date.parse(value) }));
  if (parsed.some((item) => !Number.isFinite(item.time))) return { status: 'invalid', value: null, time: null };
  if (parsed.some((item) => item.time !== parsed[0].time)) return { status: 'conflicting', value: null, time: null };
  return { status: 'available', value: parsed[0].value, time: parsed[0].time };
};

const readHistoricalMoney = (value) => {
  if (!hasCloudValue(value)) return { status: 'missing', amount: null };
  try {
    return { status: 'available', amount: Money.init(value) };
  } catch {
    return { status: 'invalid', amount: null };
  }
};

const resolveHistoricalMovementAmount = (movement = {}) => {
  const amountAliases = [movement.monto, movement.amount]
    .filter(hasCloudValue)
    .map(readHistoricalMoney);
  if (amountAliases.some((result) => result.status !== 'available')) return { status: 'invalid', amount: null };
  if (amountAliases.length > 1 && amountAliases.some(({ amount }) => !amount.eq(amountAliases[0].amount))) {
    return { status: 'conflicting', amount: null };
  }
  const amount = amountAliases[0]?.amount || null;
  const sourceValue = [movement.monto, movement.amount].find(hasCloudValue);
  const movementType = String(movement.type || movement.tipo || '').trim().toLowerCase();
  if (movementType !== 'fondo_inicial_ajuste') {
    return amount ? { status: 'available', amount, sourceValue } : { status: 'missing', amount: null };
  }

  const deltaAliases = [movement.audit?.delta, movement.metadata?.delta]
    .filter(hasCloudValue)
    .map(readHistoricalMoney);
  if (deltaAliases.some((result) => result.status !== 'available')) return { status: 'invalid', amount: null };
  if (deltaAliases.length > 1 && deltaAliases.some(({ amount: delta }) => !delta.eq(deltaAliases[0].amount))) {
    return { status: 'conflicting', amount: null };
  }
  const delta = deltaAliases[0]?.amount || null;
  if (delta && amount && !delta.abs().eq(amount)) return { status: 'conflicting', amount: null };
  if (amount) return { status: 'available', amount, sourceValue };
  return delta ? { status: 'available', amount: delta.abs(), sourceValue: Money.toExactString(delta.abs()) }
    : { status: 'missing', amount: null };
};

const isCompleteHistoricalCloudMovement = (movement) => Boolean(
  isRecord(movement)
  && hasCloudValue(movement.id)
  && getMovementSessionId(movement)
  && hasCloudValue(movement.type || movement.tipo)
  && getHistoricalActorIdentity(movement)
  && getUnambiguousStationIdentity(movement)
);

const isValidHistoricalCashSession = (session, mode, currentStationId, { cloudAdminScope = false } = {}) => {
  const state = getHistoricalSessionState(session);
  const stationId = getUnambiguousStationIdentity(session);
  return Boolean(state && stationId
    && isHistoricalActorAllowed(session, mode, { cloudAdminScope })
    && (!currentStationId || areCashStationsEquivalent(stationId, currentStationId)));
};

const getMovementSessionIds = (movement) => [...new Set(
  [movement?.cash_session_id, movement?.cashSessionId, movement?.caja_id, movement?.sessionId]
    .filter((candidate) => candidate !== null && candidate !== undefined && String(candidate).trim() !== '')
    .map((candidate) => String(candidate).trim())
)];

const getMovementSessionId = (movement) => {
  const ids = getMovementSessionIds(movement);
  return ids.length === 1 ? ids[0] : null;
};

const sortCashMovementsByCreditedTime = (movements = []) => [...movements].sort((left, right) => {
  const leftTimestamp = getCreditedHistoricalTimestamp(left);
  const rightTimestamp = getCreditedHistoricalTimestamp(right);
  const leftDate = leftTimestamp.time;
  const rightDate = rightTimestamp.time;
  const leftValid = leftTimestamp.status === 'available';
  const rightValid = rightTimestamp.status === 'available';
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  if (leftValid && leftDate !== rightDate) return rightDate - leftDate;
  return String(left?.id ?? '').localeCompare(String(right?.id ?? ''));
});

const isCompleteCloudCashSession = (value) => Boolean(
  isRecord(value)
  && hasCloudValue(value.id)
  && hasCloudValue(value.status || value.estado)
  && hasCloudValue(getCloudRecordActorKey(value))
  && Boolean(getCloudRecordStationId(value))
);

const isCompleteCloudCashMovement = (value) => Boolean(
  isRecord(value)
  && hasCloudValue(value.id)
  && hasCloudValue(value.cash_session_id || value.cashSessionId)
  && hasCloudValue(value.type || value.tipo)
  && (value.amount !== undefined && value.amount !== null
    || value.monto !== undefined && value.monto !== null)
  && hasCloudValue(getCloudRecordActorKey(value))
  && Boolean(getCloudRecordStationId(value))
);

const getCloudStationEvidence = (response = {}) => {
  const evidence = [];
  const add = (source, value) => {
    if (hasCloudValue(value)) evidence.push({ source, value: String(value).trim() });
  };
  const addRecord = (record, source) => {
    if (!record || typeof record !== 'object') return;
    add(source + '.cash_station.id', record.cash_station?.id);
    add(source + '.cashStation.id', record.cashStation?.id);
    add(source + '.cash_station_id', record.cash_station_id);
    add(source + '.cashStationId', record.cashStationId);
    add(source + '.resolved_cash_station_id', record.resolved_cash_station_id);
    add(source + '.resolvedCashStationId', record.resolvedCashStationId);
  };

  addRecord(response, 'response');
  addRecord(response?.cash_session || response?.cashSession, 'response.cash_session');
  addRecord(response?.movement || response?.cashMovement, 'response.movement');
  addRecord(
    response?.station_open_cash_session || response?.stationOpenCashSession,
    'response.station_open_cash_session'
  );
  for (const session of Array.isArray(response?.cash_sessions)
    ? response.cash_sessions
    : Array.isArray(response?.cashSessions)
      ? response.cashSessions
      : []) {
    addRecord(session, 'response.cash_sessions');
  }
  for (const movement of Array.isArray(response?.movements) ? response.movements : []) {
    addRecord(movement, 'response.movements');
  }
  return evidence;
};
const recordInvalidCloudProjection = (kind) => {
  if (kind === 'session') cashProjectionDiagnostics.invalidCashSessionRecords += 1;
  if (kind === 'movement') cashProjectionDiagnostics.invalidCashMovementRecords += 1;
};

const getCompleteCloudCashSessions = (sessions = []) => (
  Array.isArray(sessions)
    ? sessions.filter((session) => isCompleteCloudCashSession(session))
    : []
);

export const getCashProjectionDiagnostics = () => {
  const local = getCashLocalProjectionDiagnostics();
  return {
    invalidCashSessionRecords: cashProjectionDiagnostics.invalidCashSessionRecords
      + local.invalidCashSessionRecords,
    invalidCashMovementRecords: cashProjectionDiagnostics.invalidCashMovementRecords
      + local.invalidCashMovementRecords
  };
};

const normalizeAmount = (value) => Money.toExactString(Money.init(value || 0));

const showOfflineCashMessage = () => {
  showMessageModal(CASH_CLOUD_OFFLINE_MESSAGE, null, { type: 'warning' });
};

const getStationForMode = async (mode = null) => getCashStationIdentity({
  licenseKey: mode?.licenseKey || null
});

const getModeAuthority = (mode) => mode?.authority
  || (mode?.cloudEnabled ? FINANCIAL_DATA_AUTHORITY.CLOUD : FINANCIAL_DATA_AUTHORITY.LOCAL);
const isLocalMode = (mode) => getModeAuthority(mode) === FINANCIAL_DATA_AUTHORITY.LOCAL;
const isCloudMode = (mode) => getModeAuthority(mode) === FINANCIAL_DATA_AUTHORITY.CLOUD;
const isAuthorityUnavailable = (mode) => getModeAuthority(mode) === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE;
const resolvedCloudStationPins = new WeakMap();

const assertCurrentCashMode = (capturedMode, actorHandle = null, permission = null) => {
  actorHandle?.assertCurrent?.(permission);
  const currentMode = getCashMode();
  if (capturedMode?.licenseKey !== currentMode?.licenseKey
    || capturedMode?.actor?.actorKey !== currentMode?.actor?.actorKey) {
    throw new CashFinancialError('CASH_CONTEXT_STALE', 'La licencia o el actor cambió durante la operación.');
  }
  if (capturedMode?.authoritySnapshot && currentMode?.authoritySnapshot) {
    assertFinancialAuthorityScopeCurrent(
      capturedMode.authoritySnapshot,
      currentMode.authoritySnapshot,
      'CASH_AUTHORITY_CONTEXT_STALE'
    );
  } else if (getModeAuthority(capturedMode) !== getModeAuthority(currentMode)) {
    throw new CashFinancialError('CASH_AUTHORITY_CONTEXT_STALE', 'La autoridad financiera cambió durante la operación.');
  }
  return currentMode;
};

const assertCashStationCurrent = async ({
  mode,
  station,
  actorHandle,
  authoritativeCashStationId = null,
  allowInitialCloudResolution = false
} = {}) => {
  const currentMode = assertCurrentCashMode(mode, actorHandle, 'cash_register');
  if (isAuthorityUnavailable(currentMode)) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
      'No se pudo acreditar la autoridad financiera de la estación.'
    );
  }

  const currentStation = await getStationForMode(currentMode);
  const validatedMode = assertCurrentCashMode(mode, actorHandle, 'cash_register');
  const sameDevice = Boolean(station?.deviceFingerprint)
    && station.deviceFingerprint === currentStation?.deviceFingerprint
    && (!station?.deviceId || !currentStation?.deviceId || station.deviceId === currentStation.deviceId);
  if (!sameDevice) {
    throw new CashFinancialError('CASH_STATION_CONTEXT_STALE', 'El dispositivo cambió durante la operación.');
  }

  if (isCloudMode(validatedMode)) {
    const capturedCloudStationId = isCanonicalCashStation(station?.cashStationId)
      ? station.cashStationId
      : null;
    const authoritativeStationId = isCanonicalCashStation(authoritativeCashStationId)
      ? authoritativeCashStationId
      : null;
    const currentCloudStationId = isCanonicalCashStation(currentStation?.cashStationId)
      ? currentStation.cashStationId
      : null;
    const unresolvedSnapshot = station?.identityState === CASH_STATION_IDENTITY_STATE.LEGACY_UNRESOLVED
      && !capturedCloudStationId;
    const previouslyResolvedStationId = station && typeof station === 'object'
      ? resolvedCloudStationPins.get(station) || null
      : null;
    const expectedCloudStationId = capturedCloudStationId
      || authoritativeStationId
      || previouslyResolvedStationId;
    const isAuthoritativeInitialResolution = Boolean(
      allowInitialCloudResolution
      && unresolvedSnapshot
      && authoritativeStationId
      && expectedCloudStationId === authoritativeStationId
      && !currentCloudStationId
    );

    if ((capturedCloudStationId && authoritativeStationId
      && !areCashStationsEquivalent(capturedCloudStationId, authoritativeStationId))
      || (expectedCloudStationId
        && !areCashStationsEquivalent(expectedCloudStationId, currentCloudStationId)
        && !isAuthoritativeInitialResolution)) {
      throw new CashFinancialError('CASH_STATION_CONTEXT_STALE', 'La estación Cloud cambió durante la operación.');
    }

    if (!expectedCloudStationId) {
      if (!allowInitialCloudResolution || !unresolvedSnapshot) {
        throw new CashFinancialError(
          CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
          'No se pudo acreditar la identidad canónica de la estación Cloud.'
        );
      }
      if (currentCloudStationId && station && typeof station === 'object') {
        resolvedCloudStationPins.set(station, currentCloudStationId);
      }
    }
    if (isAuthoritativeInitialResolution && station && typeof station === 'object') {
      resolvedCloudStationPins.set(station, authoritativeStationId);
    }
  } else if (isLocalMode(validatedMode)) {
    const sameLocalStation = areCashStationsEquivalent(station?.localStationKey, currentStation?.localStationKey);
    if (!sameLocalStation) {
      throw new CashFinancialError('CASH_STATION_CONTEXT_STALE', 'La estación Local cambió durante la operación.');
    }
  } else {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
      'No se pudo acreditar la autoridad financiera de la estación.'
    );
  }

  return { currentMode: validatedMode, currentStation };
};

const createCashFinancialDispatchGuard = ({
  mode,
  station,
  actorHandle,
  authoritativeCashStationId = null,
  allowInitialCloudResolution = false
} = {}) => async () => {
  assertCurrentCashMode(mode, actorHandle, 'cash_register');
  await assertCashStationCurrent({
    mode,
    station,
    actorHandle,
    authoritativeCashStationId,
    allowInitialCloudResolution
  });
  assertCurrentCashMode(mode, actorHandle, 'cash_register');
  return true;
};

const authorityUnavailableResult = (mode = null) => fail(
  CASH_AUTHORITY_UNAVAILABLE_MESSAGE,
  CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
  {
    readOnly: true,
    stateKnown: false,
    financialStatus: CASH_FINANCIAL_STATUS.BLOCKED,
    financialCode: CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
    authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
    authorityReason: mode?.authorityReason || mode?.authoritySnapshot?.reason || null
  }
);

const buildAuthorityUnavailableScope = (mode) => ({
  success: true,
  readOnly: true,
  stateKnown: false,
  networkUnavailable: false,
  financialStatus: CASH_FINANCIAL_STATUS.BLOCKED,
  financialCode: CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
  authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
  authorityReason: mode?.authorityReason || mode?.authoritySnapshot?.reason || null,
  financialState: {
    status: CASH_FINANCIAL_STATUS.BLOCKED,
    code: CASH_FINANCIAL_CODES.AUTHORITY_UNAVAILABLE,
    stateKnown: false,
    networkUnavailable: false,
    dataAuthority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
    cashSession: null,
    stationOpenCashSession: null,
    actorKey: mode?.actor?.actorKey || null,
    online: mode?.online === true,
    cloudEnabled: false
  },
  cashSession: null,
  stationOpenCashSession: null,
  cashSessions: [],
  movements: [],
  totals: { ventasContado: '0', abonosFiado: '0' },
  actor: mode?.actor || null,
  mode
});

const buildCashReadCacheContext = (mode, station) => ({
  actorKey: mode?.actor?.actorKey || null,
  actorSessionId: mode?.actor?.sessionId
    || mode?.actor?.actorSessionId
    || mode?.actor?.staffSessionId
    || null,
  deviceFingerprint: station?.deviceFingerprint || null,
  localStationKey: station?.localStationKey || null,
  cashStationId: isCanonicalCashStation(station?.cashStationId)
    ? station.cashStationId
    : null
});

const redactCashIdentity = (value) => {
  const normalized = String(value || '').trim();
  if (!normalized) return null;

  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `redacted:${(hash >>> 0).toString(36)}`;
};

const getCloudRequestMetadata = (value) => value?.cloudRequestMeta
  || value?.cause?.cloudRequestMeta
  || value?.details?.cloudRequestMeta
  || null;

const buildCashResponseDiagnostic = ({
  error = null,
  response = null,
  localStation = null,
  cloudStationId = null
} = {}) => {
  const metadata = getCloudRequestMetadata(error) || getCloudRequestMetadata(response);
  return {
    code: error?.code || null,
    requestId: error?.requestId || metadata?.requestId || null,
    generation: error?.generation ?? metadata?.generation ?? null,
    origin: error?.responseOrigin || error?.origin || metadata?.origin || null,
    localStation: redactCashIdentity(localStation?.localStationKey),
    cloudStation: redactCashIdentity(
      cloudStationId || getCashStationIdFromCloudResponse(response || {})
    )
  };
};

const logCashResponseOrigin = ({ response, localStation, cloudStationId = null } = {}) => {
  const metadata = getCloudRequestMetadata(response);
  if (!metadata || typeof Logger.debug !== 'function') return;
  Logger.debug('[Cash] Respuesta de verificación cloud:', buildCashResponseDiagnostic({
    response,
    localStation,
    cloudStationId
  }));
};

const logCashNetworkUnavailableOnce = (error, context = {}) => {
  if (cashNetworkWarningActive) return;
  cashNetworkWarningActive = true;
  Logger.warn('[Cash] Sin conexión con Supabase; la cache local queda en solo consulta:',
    buildCashResponseDiagnostic({ error, ...context }));
};

const assertAuthoritativeCashResponse = (response, label) => {
  const metadata = getCloudRequestMetadata(response);
  if (metadata?.origin === 'cache') {
    throw new CashFinancialError(
      'CASH_CLOUD_RESPONSE_NOT_AUTHORITATIVE',
      `La respuesta cloud de ${label} proviene de cache y no puede validar el estado financiero actual.`,
      {
        responseOrigin: metadata.origin,
        requestId: metadata.requestId,
        generation: metadata.generation
      }
    );
  }
  return metadata;
};

const normalizeCashMutationError = (error, fallbackCode = 'CASH_ERROR') => {
  const message = String(error?.message || error || 'No se pudo completar la operación de caja.');
  const knownCode = error?.code
    || Object.values(CASH_FINANCIAL_CODES).find((code) => message.includes(code))
    || (message.includes('CASH_SESSION_FORBIDDEN') ? CASH_FINANCIAL_CODES.HANDOFF_REQUIRED : null)
    || fallbackCode;
  const normalized = error instanceof CashFinancialError
    ? error
    : new CashFinancialError(knownCode, message, { cause: error });
  for (const field of [
    'financialPhase',
    'isFinancialTimeout',
    'isFinancialOperationAmbiguous',
    'financialStatus',
    'financialIntentId',
    'financialIdempotencyKey',
    'financialRecoveryCode',
    'receiptStatus',
    'receiptErrorCode'
  ]) {
    if (error && error[field] !== undefined) normalized[field] = error[field];
  }
  return normalized;
};

const captureFinancialActor = (mode = null) => {
  const actorHandle = captureCashActorContext();
  if (!mode) return actorHandle;
  if (actorHandle?.actorKey && mode.actor?.actorKey
    && actorHandle.actorKey !== mode.actor.actorKey) {
    throw new CashFinancialError('CASH_CONTEXT_STALE', 'El actor autenticado no coincide con el actor de Caja.');
  }
  return Object.freeze({
    ...actorHandle,
    assertCurrent(requiredPermission) {
      actorHandle?.assertCurrent?.(requiredPermission);
      assertCurrentCashMode(mode);
      return actorHandle;
    }
  });
};

const buildFinancialResult = ({ mode, result, station, stationOpenCashSession = null, cashSession = null } = {}) => {
  const dataAuthority = getModeAuthority(mode);
  const cloudAuthority = dataAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD;
  const localAuthority = dataAuthority === FINANCIAL_DATA_AUTHORITY.LOCAL;
  const cashStationId = cloudAuthority && isCanonicalCashStation(station?.cashStationId)
    ? station.cashStationId
    : null;
  const localStationKey = localAuthority ? station?.localStationKey || null : null;
  const resultCashStationId = isCanonicalCashStation(result?.cashStationId)
    ? result.cashStationId
    : null;
  const resultLocalStationKey = result?.localStationKey && !isCanonicalCashStation(result.localStationKey)
    ? result.localStationKey
    : null;
  const state = deriveCashFinancialState({
    actorKey: mode.actor.actorKey,
    cashSession,
    stationOpenCashSession,
    cashStationId,
    localStationKey,
    online: mode.online,
    cloudEnabled: mode.cloudEnabled,
    dataAuthority,
    stateKnown: result?.stateKnown !== false,
    stationResolved: cloudAuthority ? Boolean(cashStationId) : localAuthority && Boolean(localStationKey),
    networkUnavailable: Boolean(result?.networkUnavailable)
  });
  return {
    ...result,
    financialStatus: state.status === CASH_FINANCIAL_STATUS.HANDOFF_REQUIRED || state.status === CASH_FINANCIAL_STATUS.BLOCKED
      ? state.status
      : (result?.financialStatus || state.status),
    financialCode: state.code || result?.financialCode || null,
    financialState: state,
    cashStationId: cashStationId || (localAuthority ? null : resultCashStationId),
    localStationKey: localStationKey || resultLocalStationKey,
    authority: dataAuthority,
    stationOpenCashSession: stationOpenCashSession || result?.stationOpenCashSession || null,
    cashSession: cashSession || result?.cashSession || null,
    networkUnavailable: Boolean(result?.networkUnavailable)
  };
};

const getSessionStationId = (session) => getCloudRecordStationId(session);
const isClosedCashSession = (session) => session?.estado === 'cerrada' || session?.status === 'closed';

const findLastClosedCashSessionForStation = (sessions = [], cashStationId) => (
  sessions.find((session) => (
    isClosedCashSession(session)
    && areCashStationsEquivalent(getSessionStationId(session), cashStationId)
  )) || null
);

const assertSessionForStation = (
  session,
  cashStationId,
  message = 'La respuesta cloud contiene una sesión de otra estación.',
  cloudRequestMeta = null
) => {
  if (!session || !cashStationId) return session;

  const sessionStationId = getSessionStationId(session);
  if (!sessionStationId) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
      'La respuesta cloud contiene una sesión sin estación financiera canónica.',
      { cashStationId, cloudRequestMeta }
    );
  }

  if (!areCashStationsEquivalent(sessionStationId, cashStationId)) {
    throw new CashFinancialError(CASH_FINANCIAL_CODES.STATION_MISMATCH, message, {
      sessionStationId,
      cashStationId,
      cloudRequestMeta
    });
  }
  return session;
};

const assertResponseOwnSession = (response, mode, cashStationId = null) => {
  const session = response?.cash_session || response?.cashSession || null;
  const cloudRequestMeta = getCloudRequestMetadata(response);
  const responseActor = response?.actor_key || response?.actorKey || null;
  if (responseActor && responseActor !== mode.actor.actorKey) {
    throw new CashFinancialError(CASH_FINANCIAL_CODES.HANDOFF_REQUIRED, 'La respuesta cloud pertenece a otro actor.', {
      responseActorKey: responseActor,
      actorKey: mode.actor.actorKey,
      cloudRequestMeta
    });
  }

  const owner = session?.actor_key || session?.actorKey || null;
  if (session && owner !== mode.actor.actorKey) {
    throw new CashFinancialError(CASH_FINANCIAL_CODES.HANDOFF_REQUIRED, 'La respuesta cloud contiene una sesión de otro actor.', {
      ownerActorKey: owner,
      actorKey: mode.actor.actorKey,
      cloudRequestMeta
    });
  }

  const responseEvidence = getCloudStationEvidence(response);
  const responseStationId = responseEvidence.length
    ? assertCloudResponseStation({ response })
    : null;
  if (responseStationId && cashStationId
    && !areCashStationsEquivalent(responseStationId, cashStationId)) {
    throw new CashFinancialError(CASH_FINANCIAL_CODES.STATION_MISMATCH, 'La respuesta cloud contiene una estación de otra estación.', {
      responseStationId,
      cashStationId,
      cloudRequestMeta
    });
  }

  return assertSessionForStation(
    session,
    responseStationId || cashStationId,
    undefined,
    cloudRequestMeta
  );
};

const assertCloudResponseStation = ({ response, localStation = null } = {}) => {
  const cloudRequestMeta = getCloudRequestMetadata(response);
  const evidence = getCloudStationEvidence(response);
  const canonicalEvidence = evidence
    .filter((entry) => isCanonicalCashStation(entry.value))
    .map((entry) => entry.value);
  const invalidEvidence = evidence
    .filter((entry) => !isCanonicalCashStation(entry.value))
    .map((entry) => entry.value);

  if (canonicalEvidence.length === 0) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
      'La respuesta cloud no contiene una estación financiera canónica.',
      { response, cloudRequestMeta }
    );
  }

  const uniqueCanonicalStations = [...new Set(canonicalEvidence)];
  if (uniqueCanonicalStations.length !== 1 || invalidEvidence.length > 0) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_MISMATCH,
      'La respuesta cloud contiene una estación financiera inconsistente.',
      {
        serverCashStationId: uniqueCanonicalStations[0] || null,
        stationEvidence: evidence,
        cloudRequestMeta
      }
    );
  }

  const serverCashStationId = uniqueCanonicalStations[0];
  const expectedCashStationId = isCanonicalCashStation(localStation?.cashStationId)
    ? localStation.cashStationId
    : null;
  if (expectedCashStationId
    && !areCashStationsEquivalent(serverCashStationId, expectedCashStationId)) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_MISMATCH,
      'La respuesta cloud pertenece a una estación distinta del dispositivo vinculado.',
      {
        serverCashStationId,
        expectedCashStationId,
        cloudRequestMeta
      }
    );
  }

  const session = response?.cash_session || response?.cashSession || null;
  if (session) assertSessionForStation(session, serverCashStationId, undefined, cloudRequestMeta);

  const stationOpenCashSession = response?.station_open_cash_session
    || response?.stationOpenCashSession
    || null;
  if (stationOpenCashSession) {
    assertSessionForStation(stationOpenCashSession, serverCashStationId, undefined, cloudRequestMeta);
  }

  return serverCashStationId;
};
const persistCloudCashStationBinding = ({ mode, station, response, cashStationId = null } = {}) => {
  const resolvedCashStationId = cashStationId || getCashStationIdFromCloudResponse(response || {});
  if (!mode?.licenseKey || !station?.deviceFingerprint || !isCanonicalCashStation(resolvedCashStationId)) return false;

  try {
    return persistCashStationBinding({
      licenseKey: mode.licenseKey,
      deviceFingerprint: station.deviceFingerprint,
      cashStationId: resolvedCashStationId,
      deviceId: response?.cash_station?.device_id
        || response?.cashStation?.device_id
        || response?.device_id
        || station.deviceId
        || null,
      stationKey: response?.cash_station?.station_key
        || response?.cashStation?.station_key
        || response?.cash_station?.stationKey
        || response?.cashStation?.stationKey
        || station.stationKey
        || null,
      bindingMode: response?.cash_station?.binding_mode
        || response?.cashStation?.bindingMode
        || station.bindingMode
        || 'device'
    });
  } catch (error) {
    Logger.warn('[Cash] No se pudo persistir la vinculación local de estación:', {
      code: error?.code || 'CASH_STATION_BINDING_PERSIST_FAILED'
    });
    return false;
  }
};

export const cashRepositoryInternals = Object.freeze({
  assertCashStationCurrent,
  assertSessionForStation,
  assertResponseOwnSession,
  assertCloudResponseStation,
  assertAuthoritativeCashResponse,
  isCompleteCloudCashSession,
  isCompleteCloudCashMovement,
  findLastClosedCashSessionForStation
});

const assertCurrentFinancialSessionForMutation = async ({
  mode,
  station,
  cashSessionId,
  actorContext,
  operation
} = {}) => {
  actorContext?.assertCurrent?.('cash_register');
  const current = await cashRepository.getCurrentCashSession({ force: true });
  assertCurrentCashMode(mode, actorContext, 'cash_register');
  if (current?.success === false) {
    throw new CashFinancialError(current.code || CASH_FINANCIAL_CODES.SESSION_REQUIRED, current.message || 'No se pudo verificar la sesión financiera.', { current });
  }
  const state = current.financialState || deriveCashFinancialState({
    actorKey: mode.actor.actorKey,
    cashSession: current.cashSession,
    stationOpenCashSession: current.stationOpenCashSession,
    cashStationId: isCanonicalCashStation(current.cashStationId)
      ? current.cashStationId
      : (isCanonicalCashStation(station?.cashStationId) ? station.cashStationId : null),
    online: mode.online,
    cloudEnabled: mode.cloudEnabled,
    dataAuthority: getModeAuthority(mode),
    stateKnown: current.stateKnown !== false,
    networkUnavailable: current.networkUnavailable === true
  });
  const session = assertCashFinancialWriteAccess({
    state,
    cashSessionId,
    actorKey: mode.actor.actorKey,
    cashStationId: isCanonicalCashStation(current.cashStationId)
      ? current.cashStationId
      : (isCanonicalCashStation(station?.cashStationId) ? station.cashStationId : null),
    operation
  });
  return {
    cashSession: session,
    cashStationId: isCanonicalCashStation(current.cashStationId)
      ? current.cashStationId
      : (isCanonicalCashStation(session?.cashStationId || session?.cash_station_id)
        ? session.cashStationId || session.cash_station_id
        : null)
  };
};

const assertCloudCashStateKnownBeforeOpen = async ({ mode, station, actorContext = null } = {}) => {
  // Partial repository doubles in contract tests do not expose the read API;
  // the production repository always does. Keeping this guard at the write
  // boundary prevents a direct cloud open from bypassing Caja's read-only
  // state after a transport failure.
  if (typeof cashCloudRepository.getCurrentCashSession !== 'function'
    || typeof cashCloudRepository.getCashStationState !== 'function') return null;

  let current;
  try {
    current = await cashCloudRepository.getCurrentCashSession({
      licenseKey: mode.licenseKey,
      force: true,
      cacheContext: buildCashReadCacheContext(mode, station),
      allowCache: false
    });
    assertCurrentCashMode(mode, actorContext, 'cash_register');
  } catch (error) {
    if (isCashNetworkUnavailableError(error)) {
      throw new CashFinancialError(
        CASH_NETWORK_UNAVAILABLE_CODE,
        CASH_NETWORK_UNAVAILABLE_MESSAGE,
        { cause: normalizeCashNetworkError(error, { rpcName: 'pos_get_current_cash_session' }) }
      );
    }
    throw error;
  }
  if (current?.success === false) {
    throw new CashFinancialError(
      current.code || CASH_FINANCIAL_CODES.SESSION_REQUIRED,
      current.message || 'No se pudo verificar el estado financiero antes de abrir caja.',
      { current }
    );
  }
  if (current?.networkUnavailable || current?.stateKnown === false || current?.readOnly
    || current?.financialStatus === CASH_FINANCIAL_STATUS.BLOCKED
    || current?.financialStatus === CASH_FINANCIAL_STATUS.HANDOFF_REQUIRED) {
    throw new CashFinancialError(
      current.financialCode || (current.networkUnavailable
        ? CASH_NETWORK_UNAVAILABLE_CODE
        : CASH_FINANCIAL_CODES.HANDOFF_REQUIRES_ONLINE),
      current.warning || 'La apertura permanece bloqueada hasta verificar nuevamente la Caja.',
      { current }
    );
  }

  let stationState;
  try {
    stationState = await cashCloudRepository.getCashStationState({
      licenseKey: mode.licenseKey,
      force: true,
      cacheContext: buildCashReadCacheContext(mode, station),
      allowCache: false
    });
    assertCurrentCashMode(mode, actorContext, 'cash_register');
  } catch (error) {
    if (isCashNetworkUnavailableError(error)) {
      throw new CashFinancialError(
        CASH_NETWORK_UNAVAILABLE_CODE,
        CASH_NETWORK_UNAVAILABLE_MESSAGE,
        { cause: normalizeCashNetworkError(error, { rpcName: 'pos_get_cash_station_state' }) }
      );
    }
    throw error;
  }
  if (stationState?.success === false || !stationState?.cash_station) {
    throw new CashFinancialError(
      isCashNetworkUnavailableError(stationState)
        ? CASH_NETWORK_UNAVAILABLE_CODE
        : (stationState?.code || CASH_FINANCIAL_CODES.STATION_UNRESOLVED),
      stationState?.message || 'No se pudo verificar la estación financiera antes de abrir caja.',
      { stationState }
    );
  }

  assertAuthoritativeCashResponse(current, 'la sesión actual antes de abrir caja');
  assertAuthoritativeCashResponse(stationState, 'el estado de estación antes de abrir caja');
  const stationId = assertCloudResponseStation({ response: stationState, localStation: station });
  const currentSession = assertResponseOwnSession(current, mode, stationId);
  const stationOpenCashSession = assertSessionForStation(
    stationState.station_open_cash_session || stationState.stationOpenCashSession || null,
    stationId,
    undefined,
    getCloudRequestMetadata(stationState)
  );
  if (currentSession && !isCompleteCloudCashSession(currentSession)) {
    throw new CashFinancialError(
      'CASH_CURRENT_RESPONSE_INVALID',
      'La respuesta cloud no contiene una sesión de caja completa antes de abrir caja.',
      { current }
    );
  }
  if (stationOpenCashSession && !isCompleteCloudCashSession(stationOpenCashSession)) {
    throw new CashFinancialError(
      'CASH_STATION_STATE_INVALID',
      'La respuesta cloud no contiene una sesión de estación completa antes de abrir caja.',
      { stationState }
    );
  }
  const stationOwner = stationOpenCashSession?.actor_key || stationOpenCashSession?.actorKey || null;
  if (stationOwner && stationOwner !== mode.actor.actorKey) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.HANDOFF_REQUIRED,
      'La estación financiera requiere cierre y reconciliación antes de cambiar de actor.',
      { stationOpenCashSession, stationId }
    );
  }
  persistCloudCashStationBinding({
    mode,
    station,
    response: current,
    cashStationId: getCashStationIdFromCloudResponse(current)
  });
  persistCloudCashStationBinding({ mode, station, response: stationState, cashStationId: stationId });
  assertCurrentCashMode(mode, actorContext, 'cash_register');
  return { current, stationState, cashStationId: stationId };
};

const assertCloudStationKnownBeforeWrite = async ({ mode, station, operation, actorContext = null } = {}) => {
  if (typeof cashCloudRepository.getCashStationState !== 'function') return null;

  actorContext?.assertCurrent?.('cash_register');
  const stationState = await cashCloudRepository.getCashStationState({
    licenseKey: mode.licenseKey,
    force: true,
    cacheContext: buildCashReadCacheContext(mode, station),
    allowCache: false
  });
  assertCurrentCashMode(mode, actorContext, 'cash_register');
  if (stationState?.success === false || !stationState?.cash_station) {
    const networkUnavailable = isCashNetworkUnavailableError(stationState);
    throw new CashFinancialError(
      networkUnavailable
        ? CASH_NETWORK_UNAVAILABLE_CODE
        : (stationState?.code || CASH_FINANCIAL_CODES.STATION_UNRESOLVED),
      stationState?.message || `${operation || 'La operación'} requiere verificar la estación financiera.`,
      { stationState }
    );
  }
  assertAuthoritativeCashResponse(stationState, 'el estado de estación');
  const stationId = assertCloudResponseStation({ response: stationState, localStation: station });
  persistCloudCashStationBinding({ mode, station, response: stationState, cashStationId: stationId });
  return stationState;
};

const resolveAdministrativeTargetStation = async ({
  mode,
  station,
  cashSessionId,
  targetCashStationId = null,
  timeouts = null
} = {}) => {
  if (isCanonicalCashStation(targetCashStationId)) return targetCashStationId;
  if (typeof cashCloudRepository.getCashSessionDetailForAudit !== 'function') {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
      'No se pudo resolver la estación de la caja que se va a cerrar.',
      { cashSessionId }
    );
  }

  const detail = await withFinancialTimeout(
    () => cashCloudRepository.getCashSessionDetailForAudit({
      licenseKey: mode.licenseKey,
      cashSessionId,
      force: true,
      cacheContext: buildCashReadCacheContext(mode, station),
      allowCache: false
    }),
    {
      timeoutMs: getFinancialTimeoutMs(timeouts, 'AUDIT_DETAIL_MS'),
      code: 'CASH_AUDIT_DETAIL_TIMEOUT',
      message: 'No se pudo verificar la estación de la caja a tiempo; la operación no fue enviada.',
      phase: 'audit_detail'
    }
  );
  if (detail?.success === false) {
    throw new CashFinancialError(
      detail.code || CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
      detail.message || 'No se pudo resolver la estación de la caja que se va a cerrar.',
      { detail, cashSessionId }
    );
  }

  const targetSession = detail?.cash_session || detail?.cashSession || null;
  const resolvedStationId = getCloudRecordStationId(targetSession);
  if (!resolvedStationId) {
    throw new CashFinancialError(
      CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
      'La caja seleccionada no contiene una estación financiera canónica.',
      { cashSessionId }
    );
  }
  return resolvedStationId;
};

const applyCloudResponse = async (response = {}, actorHandle = null) => {
  const applied = {
    cashSession: null,
    movement: null,
    cashSessions: [],
    movements: []
  };

  const serverCashStationId = getCashStationIdFromCloudResponse(response);
  const validateRecord = (record, kind, expectedStationId = null) => {
    const isSession = kind === 'session';
    const isComplete = isSession
      ? isCompleteCloudCashSession(record)
      : isCompleteCloudCashMovement(record);
    if (!isComplete) {
      recordInvalidCloudProjection(kind);
      return null;
    }

    const recordStationId = getCloudRecordStationId(record);
    if (expectedStationId
      && !areCashStationsEquivalent(recordStationId, expectedStationId)) {
      throw new CashFinancialError(
        CASH_FINANCIAL_CODES.STATION_MISMATCH,
        'La proyección cloud contiene una estación financiera distinta.',
        {
          recordStationId,
          expectedStationId,
          record
        }
      );
    }
    return record;
  };

  const directSession = response.cash_session !== undefined
    ? response.cash_session
    : response.cashSession;
  const directMovement = response.movement !== undefined
    ? response.movement
    : response.cashMovement;

  if (directSession !== undefined && directSession !== null
    && directMovement !== undefined && directMovement !== null) {
    const validSession = validateRecord(directSession, 'session', serverCashStationId);
    const validMovement = validateRecord(directMovement, 'movement', serverCashStationId);
    if (validSession && validMovement) {
      if (typeof cashLocalRepository.applyCloudCashFinancialProjection === 'function') {
        const financialProjection = await cashLocalRepository.applyCloudCashFinancialProjection(
          { cashSession: validSession, movement: validMovement },
          { actorHandle }
        );
        const projectedSession = financialProjection?.cashSession || null;
        const projectedMovement = financialProjection?.movement || null;
        const projectedMovementSessionId = projectedMovement?.cash_session_id
          || projectedMovement?.cashSessionId
          || projectedMovement?.caja_id
          || null;
        const expectedActorKey = getCloudRecordActorKey(validSession);
        const expectedStationId = getCloudRecordStationId(validSession);
        if (!projectedSession || !projectedMovement
          || String(projectedSession.id) !== String(validSession.id)
          || String(projectedMovement.id) !== String(validMovement.id)
          || String(projectedMovementSessionId) !== String(validSession.id)
          || getCloudRecordActorKey(projectedSession) !== expectedActorKey
          || getCloudRecordActorKey(projectedMovement) !== expectedActorKey
          || getCloudRecordActorKey(validMovement) !== expectedActorKey
          || !areCashStationsEquivalent(getCloudRecordStationId(projectedSession), expectedStationId)
          || !areCashStationsEquivalent(getCloudRecordStationId(projectedMovement), expectedStationId)) {
          throw new CashFinancialError(
            'CASH_CLOUD_PROJECTION_IDENTITY_MISMATCH',
            'La proyección local no acreditó la identidad completa del recibo confirmado.'
          );
        }
        applied.cashSession = projectedSession;
        applied.movement = projectedMovement;
      } else {
        // Partial repository doubles retain the unit-level single-record path;
        // production cashLocalRepository always provides the atomic writer.
        applied.cashSession = await cashLocalRepository.applyCloudCashSession(validSession, { actorHandle });
        applied.movement = await cashLocalRepository.applyCloudCashMovement(validMovement, { actorHandle });
      }
    }
  } else {
    if (directSession !== undefined && directSession !== null) {
      const validSession = validateRecord(directSession, 'session', serverCashStationId);
      if (validSession) {
        applied.cashSession = await cashLocalRepository.applyCloudCashSession(validSession, { actorHandle });
      }
    }
    if (directMovement !== undefined && directMovement !== null) {
      const validMovement = validateRecord(directMovement, 'movement', serverCashStationId);
      if (validMovement) {
        applied.movement = await cashLocalRepository.applyCloudCashMovement(validMovement, { actorHandle });
      }
    }
  }

  const cloudSessions = Array.isArray(response.cash_sessions)
    ? response.cash_sessions
    : Array.isArray(response.cashSessions)
      ? response.cashSessions
      : [];
  if (cloudSessions.length > 0) {
    const validCashSessions = cloudSessions
      .map((record) => validateRecord(record, 'session'))
      .filter(Boolean);
    applied.cashSessions = await cashLocalRepository.applyCloudCashSessions(validCashSessions, { actorHandle });
  }

  const cloudMovements = Array.isArray(response.movements) ? response.movements : [];
  if (cloudMovements.length > 0) {
    const validCashMovements = cloudMovements
      .map((record) => validateRecord(record, 'movement'))
      .filter(Boolean);
    applied.movements = await cashLocalRepository.applyCloudCashMovements(validCashMovements, { actorHandle });
  }

  return applied;
};

export const applyCashFinancialResponseProjection = async ({ responsePayload, actorHandle }) => {
  actorHandle?.assertCurrent?.();
  const payload = responsePayload || {};
  const applied = await applyCloudResponse(payload, actorHandle);
  const directSession = payload.cash_session !== undefined
    ? payload.cash_session
    : payload.cashSession;
  const directMovement = payload.movement !== undefined
    ? payload.movement
    : payload.cashMovement;

  if (directSession !== undefined && directSession !== null && !applied.cashSession) {
    throw new CashFinancialError(
      'CASH_CLOUD_PROJECTION_INVALID',
      'La sesión cloud no pudo proyectarse con todos sus campos financieros.',
      { projectionKind: 'session' }
    );
  }
  if (directMovement !== undefined && directMovement !== null && !applied.movement) {
    throw new CashFinancialError(
      'CASH_CLOUD_PROJECTION_INVALID',
      'El movimiento cloud no pudo proyectarse con todos sus campos financieros.',
      { projectionKind: 'movement' }
    );
  }

  actorHandle?.assertCurrent?.();
  return applied;
};
const applyFinancialCloudResponse = async ({ response, actorContext }) => {
  try {
    const applied = await applyCashFinancialResponseProjection({ responsePayload: response, actorHandle: actorContext });
    if (response?.financialIntentId) {
      await markFinancialIntentProjectionApplied({ intentId: response.financialIntentId, actorHandle: actorContext });
    }
    return applied;
  } catch (error) {
    if (response?.financialIntentId) {
      await markFinancialIntentProjectionFailed({ intentId: response.financialIntentId, errorCode: error?.code || 'CASH_LOCAL_PROJECTION_FAILED', actorHandle: actorContext });
    }
    throw error;
  }
};

['cash.open', 'cash.movement', 'cash.adjust_initial_fund', 'cash.close', 'cash.admin_close'].forEach((operationType) => {
  registerFinancialProjectionHandler(operationType, applyCashFinancialResponseProjection);
});

const getCachedScope = async (mode, { limit = 50, networkUnavailable = false } = {}) => {
  const actor = mode.actor;
  let station = null;
  try {
    station = await getStationForMode(mode);
  } catch (stationError) {
    Logger.warn('[Cash] No se pudo resolver la estación local:', {
      code: stationError?.code || 'CASH_STATION_UNRESOLVED'
    });
  }
  const resolvedCloudStationId = isCloudMode(mode) && isCanonicalCashStation(station?.cashStationId)
    ? station.cashStationId
    : null;
  const resolvedLocalStationKey = isLocalMode(mode) && station?.localStationKey
    ? station.localStationKey
    : null;
  const financial = await cashLocalRepository.getFinancialState({
    actorKey: actor.actorKey,
    cashStationId: resolvedCloudStationId,
    localStationKey: resolvedLocalStationKey,
    online: mode.online,
    cloudEnabled: mode.cloudEnabled,
    stateKnown: isLocalMode(mode) && !networkUnavailable
  });
  const cashSession = financial.cashSession;
  const projection = cashSession
    ? await cashLocalRepository.loadProjection(cashSession)
    : { movements: [], totals: { ventasContado: '0', abonosFiado: '0' } };
  // An offline cloud cache without an authenticated station binding is not
  // safe to attribute to this terminal. Never show another station's rows.
  const cashSessions = isCloudMode(mode) && !resolvedCloudStationId
    ? []
    : await cashLocalRepository.getHistory({
      actorKey: actor.actorKey,
      staffUserId: actor.staffUserId,
      isAdmin: false,
      cashStationId: resolvedCloudStationId,
      localStationKey: resolvedLocalStationKey,
      limit
    });

  return buildFinancialResult({
    mode,
    station,
    cashSession,
    stationOpenCashSession: financial.stationOpenCashSession,
    result: {
      success: true,
      readOnly: mode.readOnly,
      movements: projection.movements,
      totals: projection.totals,
      cashSessions,
      actor,
      mode,
      authority: getModeAuthority(mode),
      stateKnown: financial.stateKnown,
      financialStatus: financial.status,
      financialCode: financial.code,
      networkUnavailable
    }
  });
};

const getSafeCachedScope = async (mode, options = {}) => {
  try {
    return await getCachedScope(mode, options);
  } catch (error) {
    Logger.warn('[Cash] No se pudo leer la cache local; se conserva el bloqueo financiero:', error);
    return {
      success: true,
      readOnly: true,
      stateKnown: false,
      networkUnavailable: Boolean(options.networkUnavailable),
      financialStatus: CASH_FINANCIAL_STATUS.BLOCKED,
      financialCode: options.networkUnavailable
        ? CASH_NETWORK_UNAVAILABLE_CODE
        : CASH_FINANCIAL_CODES.SESSION_REQUIRED,
      financialState: {
        status: CASH_FINANCIAL_STATUS.BLOCKED,
        code: options.networkUnavailable
          ? CASH_NETWORK_UNAVAILABLE_CODE
          : CASH_FINANCIAL_CODES.SESSION_REQUIRED,
        stateKnown: false,
        networkUnavailable: Boolean(options.networkUnavailable),
        cashSession: null,
        stationOpenCashSession: null,
        cashStationId: null,
        actorKey: mode.actor.actorKey,
        online: mode.online,
        cloudEnabled: mode.cloudEnabled,
        dataAuthority: getModeAuthority(mode)
      },
      cashSession: null,
      cashSessions: [],
      movements: [],
      totals: { ventasContado: '0', abonosFiado: '0' },
      actor: mode.actor,
      mode
    };
  }
};

const buildNetworkUnavailableScope = async (mode) => {
  const cached = await getSafeCachedScope(mode, { networkUnavailable: true });
  return {
    ...cached,
    success: true,
    readOnly: true,
    stateKnown: false,
    networkUnavailable: true,
    warning: CASH_NETWORK_UNAVAILABLE_MESSAGE,
    financialStatus: CASH_FINANCIAL_STATUS.BLOCKED,
    financialCode: CASH_NETWORK_UNAVAILABLE_CODE,
    financialState: {
      ...(cached.financialState || {}),
      status: CASH_FINANCIAL_STATUS.BLOCKED,
      code: CASH_NETWORK_UNAVAILABLE_CODE,
      stateKnown: false,
      networkUnavailable: true,
      online: mode.online,
      cloudEnabled: mode.cloudEnabled
    }
  };
};

export const cashRepository = {
  getMode: getCashMode,

  invalidateCashReadGenerations() {
    return cashCloudRepository.invalidateCashReadGenerations?.() || 0;
  },

  async getCurrentCashSession({ force = false, retryInvalidated = true } = {}) {
    const mode = getCashMode();

    if (isAuthorityUnavailable(mode)) {
      return buildAuthorityUnavailableScope(mode);
    }

    if (isLocalMode(mode)) {
      return getSafeCachedScope({ ...mode, readOnly: false }, { networkUnavailable: false });
    }

    if (!mode.online) {
      logCashNetworkUnavailableOnce({ code: CASH_NETWORK_UNAVAILABLE_CODE, message: CASH_NETWORK_UNAVAILABLE_MESSAGE });
      return buildNetworkUnavailableScope(mode);
    }

    assertCanUseCashRegister();
    const actorContext = captureFinancialActor(mode);
    const actorGeneration = actorContext.generation;
    const isSameScope = () => {
      const current = getCashMode();
      try {
        actorContext.assertCurrent('cash_register');
      } catch {
        return false;
      }
      return current.licenseKey === mode.licenseKey
        && current.actor.actorKey === mode.actor.actorKey
        && getModeAuthority(current) === getModeAuthority(mode)
        && (!mode.authoritySnapshot || !current.authoritySnapshot
          || isSameFinancialAuthorityScope(mode.authoritySnapshot, current.authoritySnapshot))
        && actorRuntimeController.getState().generation === actorGeneration;
    };
    const assertSameScope = () => {
      if (!isSameScope()) {
        throw new CashFinancialError('ACTOR_CONTEXT_STALE', 'La sesión cambió durante la verificación de Caja.');
      }
    };

    let station = null;
    try {
      station = await getStationForMode(mode);
    } catch (stationError) {
      Logger.warn('[Cash] Estación financiera no resuelta:', {
        code: stationError?.code || 'CASH_STATION_UNRESOLVED'
      });
    }

    const cashReadCacheContext = buildCashReadCacheContext(mode, station);

    try {
      assertSameScope();
      const response = await cashCloudRepository.getCurrentCashSession({
        licenseKey: mode.licenseKey,
        force,
        cacheContext: cashReadCacheContext,
        allowCache: false
      });
      logCashResponseOrigin({ response, localStation: station });
      assertAuthoritativeCashResponse(response, 'la sesión actual');
      if (response?.success === false) {
        if (isCashNetworkUnavailableError(response)) {
          throw normalizeCashNetworkError(response, { rpcName: 'pos_get_current_cash_session' });
        }
        return fail(response.message || 'No se pudo cargar la caja cloud.', response.code || 'CASH_CURRENT_FAILED', { response });
      }

      assertSameScope();
      const stationState = await cashCloudRepository.getCashStationState({
        licenseKey: mode.licenseKey,
        force,
        cacheContext: cashReadCacheContext,
        allowCache: false
      });
      logCashResponseOrigin({
        response: stationState,
        localStation: station,
        cloudStationId: getCashStationIdFromCloudResponse(stationState)
      });
      assertAuthoritativeCashResponse(stationState, 'el estado de estación');
      if (stationState?.success === false || !stationState?.cash_station) {
        if (isCashNetworkUnavailableError(stationState)) {
          throw normalizeCashNetworkError(stationState, { rpcName: 'pos_get_cash_station_state' });
        }
        throw new CashFinancialError(
          stationState?.code || CASH_FINANCIAL_CODES.STATION_UNRESOLVED,
          stationState?.message || 'No se pudo verificar la estación financiera.',
          { stationState }
        );
      }
      assertSameScope();
      const stationId = assertCloudResponseStation({ response: stationState, localStation: station });
      const currentSession = assertResponseOwnSession(response, mode, stationId);
      const stationOpenCashSession = assertSessionForStation(stationState?.station_open_cash_session
        || stationState?.stationOpenCashSession
        || null, stationId);
      const stationStatusAliases = [stationState?.financial_status, stationState?.financialStatus]
        .filter((status) => status !== null && status !== undefined);
      const stationFinancialStatus = stationStatusAliases[0] ?? null;
      const stationFinancialStatusConflict = stationStatusAliases.some((status) => status !== stationFinancialStatus);

      await assertCashStationCurrent({
        mode,
        station,
        actorHandle: actorContext,
        authoritativeCashStationId: stationId,
        allowInitialCloudResolution: true
      });

      if (currentSession && !isCompleteCloudCashSession(currentSession)) {
        recordInvalidCloudProjection('session');
        throw new CashFinancialError(
          'CASH_CURRENT_RESPONSE_INVALID',
          'La respuesta cloud no contiene una sesión de caja completa.',
          { response }
        );
      }
      if (stationOpenCashSession && !isCompleteCloudCashSession(stationOpenCashSession)) {
        recordInvalidCloudProjection('session');
        throw new CashFinancialError(
          'CASH_STATION_STATE_INVALID',
          'La respuesta cloud no contiene una sesión de estación completa.',
          { stationState }
        );
      }

      // Both authenticated read RPCs carry server station evidence. Persist
      // only after the two responses agree and their sessions pass actor and
      // station validation, so an inconsistent response cannot poison the
      // tenant-scoped browser binding.
      persistCloudCashStationBinding({
        mode,
        station,
        response,
        cashStationId: getCashStationIdFromCloudResponse(response)
      });
      persistCloudCashStationBinding({ mode, station, response: stationState, cashStationId: stationId });

      const applied = await applyCloudResponse(response, actorContext);
      if (stationOpenCashSession && stationOpenCashSession.id !== currentSession?.id) {
        await cashLocalRepository.applyCloudCashSession(stationOpenCashSession, { actorHandle: actorContext });
      }
      const cashSession = applied.cashSession && (
        (applied.cashSession.actorKey || applied.cashSession.actor_key || response.actor_key) === mode.actor.actorKey
        && areCashStationsEquivalent(getSessionStationId(applied.cashSession), stationId)
      ) ? applied.cashSession : null;
      if (currentSession && !cashSession) {
        throw new CashFinancialError(
          'CASH_CURRENT_RESPONSE_INVALID',
          'La sesión cloud no pudo proyectarse de forma segura en la cache local.',
          { response }
        );
      }
      const projection = cashSession
        ? await cashLocalRepository.loadProjection(cashSession)
        : { movements: [], totals: { ventasContado: '0', abonosFiado: '0' } };

      let previousShiftClose = null;
      let previousShiftCloseStatus = 'not_applicable';
      if (!cashSession && !stationOpenCashSession
        && (stationState?.financial_status === 'NO_SESSION'
          || stationState?.financialStatus === 'NO_SESSION'
          || (!stationState?.financial_status && !stationState?.financialStatus))) {
        if (!canAuditCashSessions()) {
          previousShiftCloseStatus = 'not_authorized';
        } else {
          const previousCloseResult = await cashRepository.getLastClosedCashSessionForStation({ cashStationId: stationId });
          previousShiftClose = previousCloseResult.cashSession || null;
          previousShiftCloseStatus = previousCloseResult.status || 'unavailable';
        }
      }

      // Current-session verification is financial authority; its history is
      // only a local preview. A complete Cloud history is an explicit UI read
      // through the stable keyset contract, not part of every preflight.
      const cashSessions = await cashLocalRepository.getHistory({
        actorKey: mode.actor.actorKey,
        staffUserId: mode.actor.staffUserId,
        isAdmin: false,
        includeAll: !mode.actor.isStaff,
        cashStationId: stationId,
        limit: 50
      });

      assertSameScope();
      cashNetworkWarningActive = false;
      return buildFinancialResult({
        mode,
        station: (stationState?.cash_station ? {
          ...station,
          cashStationId: stationId,
          deviceId: stationState.cash_station.device_id || station?.deviceId || null,
          stationKey: stationState.cash_station.station_key
            || stationState.cash_station.stationKey
            || station?.stationKey
            || null,
          identityState: CASH_STATION_IDENTITY_STATE.CANONICAL
        } : station),
        cashSession,
        stationOpenCashSession,
        result: {
          success: true,
          readOnly: false,
          movements: projection.movements,
          totals: projection.totals,
          cashSessions,
          adminOpenSessions: getCompleteCloudCashSessions(response.admin_open_sessions),
          legacyAdminCashSessions: Array.isArray(response.legacy_admin_cash_sessions)
            ? response.legacy_admin_cash_sessions
            : [],
          actor: {
            ...mode.actor,
            actorKey: response.actor_key || mode.actor.actorKey,
            responsibleName: response.actor_name || mode.actor.responsibleName,
            displayName: response.actor_name || mode.actor.displayName
          },
          mode,
          response,
          stateKnown: true,
          stationFinancialStatus,
          stationFinancialStatusConflict,
          financialStatus: stationState?.financial_status || stationState?.financialStatus || null,
          financialCode: stationState?.financial_code || stationState?.financialCode || null,
          previousShiftClose,
          previousShiftCloseStatus
        }
      });
    } catch (error) {
      if (!isSameScope()) {
        return fail('La sesión cambió durante la verificación de Caja.', 'ACTOR_CONTEXT_STALE');
      }
      if (retryInvalidated && getCashMode().online
        && error?.code === CASH_STALE_RESPONSE_CODE
        && String(error.reason || '').startsWith('generation_changed')) {
        // Sync or a concurrent forced read invalidated one leg of the read.
        // Read the full pair again and join any current requests.
        return cashRepository.getCurrentCashSession({ retryInvalidated: false });
      }
      const networkUnavailable = isCashNetworkUnavailableError(error);
      const normalized = networkUnavailable
        ? normalizeCashNetworkError(error, { rpcName: error?.rpcName || 'cash_verification' })
        : normalizeCashMutationError(error, 'CASH_CURRENT_FAILED');
      if (networkUnavailable) {
        logCashNetworkUnavailableOnce(normalized, {
          response: error?.response || error?.details?.response || null,
          localStation: station,
          cloudStationId: error?.details?.serverCashStationId
            || error?.details?.responseStationId
            || error?.details?.sessionStationId
            || null
        });
      } else {
        Logger.warn('[Cash] Carga cloud falló; cache local queda read-only y no libre:',
          buildCashResponseDiagnostic({
            error: normalized,
            response: error?.details?.response || null,
            localStation: station,
            cloudStationId: error?.details?.serverCashStationId
              || error?.details?.responseStationId
              || error?.details?.sessionStationId
              || null
          }));
      }
      const cached = networkUnavailable
        ? await buildNetworkUnavailableScope(mode)
        : await getSafeCachedScope({ ...mode, readOnly: true }, { networkUnavailable: false });
      if (!isSameScope()) {
        return fail('La sesión cambió durante la verificación de Caja.', 'ACTOR_CONTEXT_STALE');
      }
      const safeFinancialCode = networkUnavailable
        ? CASH_NETWORK_UNAVAILABLE_CODE
        : (normalized.code || cached.financialCode || CASH_FINANCIAL_CODES.HANDOFF_REQUIRES_ONLINE);
      return {
        ...cached,
        success: true,
        warning: networkUnavailable
          ? CASH_NETWORK_UNAVAILABLE_MESSAGE
          : (normalized.message || 'No se pudo refrescar caja cloud.'),
        readOnly: true,
        financialStatus: CASH_FINANCIAL_STATUS.BLOCKED,
        financialCode: safeFinancialCode,
        stateKnown: false,
        networkUnavailable,
        financialState: {
          ...(cached.financialState || {}),
          status: CASH_FINANCIAL_STATUS.BLOCKED,
          code: safeFinancialCode,
          stateKnown: false,
          networkUnavailable,
          online: mode.online,
          cloudEnabled: mode.cloudEnabled
        }
      };
    }
  },

  async getLastClosedCashSessionForStation({ cashStationId } = {}) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) {
      return { success: false, cashSession: null, status: 'authority_unavailable' };
    }
    if (!isCloudMode(mode) || !mode.online || !isCanonicalCashStation(cashStationId)) {
      return { success: false, cashSession: null, status: 'unavailable' };
    }
    if (!canAuditCashSessions()) {
      return { success: true, cashSession: null, status: 'not_authorized' };
    }

    const dateTo = new Date().toISOString();
    let offset = 0;
    let previousPageTailId = null;

    try {
      while (offset < CASH_AUDIT_SESSION_PAGE_SIZE * CASH_AUDIT_SESSION_MAX_PAGES) {
        const page = await cashRepository.listCashSessionsForAudit({
          status: 'closed',
          dateTo,
          limit: CASH_AUDIT_SESSION_PAGE_SIZE,
          offset,
          force: true,
          allowCache: false
        });
        if (!page || page.success === false) {
          return { success: false, cashSession: null, status: 'unavailable' };
        }

        const sessions = Array.isArray(page.cashSessions) ? page.cashSessions : [];
        const cashSession = findLastClosedCashSessionForStation(sessions, cashStationId);
        if (cashSession) return { success: true, cashSession, status: 'found' };
        if (sessions.length < CASH_AUDIT_SESSION_PAGE_SIZE) {
          return { success: true, cashSession: null, status: 'not_found' };
        }

        const pageTailId = sessions[sessions.length - 1]?.id || null;
        if (pageTailId && pageTailId === previousPageTailId) {
          Logger.warn('[Cash] La paginación de auditoría no avanzó; se omite la referencia anterior.');
          return { success: false, cashSession: null, status: 'unavailable' };
        }
        previousPageTailId = pageTailId;
        offset += CASH_AUDIT_SESSION_PAGE_SIZE;
      }
      return { success: true, cashSession: null, status: 'search_limit_reached' };
    } catch (error) {
      Logger.warn('[Cash] No se pudo consultar el cierre anterior autorizado:', {
        code: error?.code || 'CASH_AUDIT_FAILED'
      });
      return { success: false, cashSession: null, status: 'unavailable' };
    }
  },

  async openCashSession(openingData) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    assertCanUseCashRegister();
    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');
    const canonicalOpeningData = {
      ...openingData,
      actorKey: mode.actor.actorKey,
      originActorKey: mode.actor.actorKey,
      actorGeneration: actorContext.generation,
      deviceId: station.deviceId,
      deviceFingerprint: station.deviceFingerprint,
      localStationKey: station.localStationKey,
      deviceRole: mode.actor.deviceRole,
      cashStationId: isCanonicalCashStation(station.cashStationId)
        ? station.cashStationId
        : null,
      cashIdentityState: station.identityState
    };

    if (isLocalMode(mode)) {
      const idempotencyKey = generateIdempotencyKey({
        entityType: SYNC_ENTITY_TYPES.CASH_SESSION,
        operation: SYNC_OPERATIONS.OPEN,
        entityId: 'current',
        prefix: 'cash_open'
      });
      canonicalOpeningData.idempotencyKey = idempotencyKey;
      const cashSession = await cashLocalRepository.openCashSession({
        ...canonicalOpeningData,
        actorContext
      });
      return { success: true, cashSession };
    }

    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }

    let authoritativeCashStationId = null;
    try {
      const cashState = await assertCloudCashStateKnownBeforeOpen({ mode, station, actorContext });
      authoritativeCashStationId = cashState?.cashStationId || null;
      await assertCashStationCurrent({
        mode,
        station,
        actorHandle: actorContext,
        authoritativeCashStationId,
        allowInitialCloudResolution: true
      });
      if (isCanonicalCashStation(authoritativeCashStationId)) {
        canonicalOpeningData.cashStationId = authoritativeCashStationId;
        canonicalOpeningData.cashIdentityState = CASH_STATION_IDENTITY_STATE.CANONICAL;
      }
    } catch (openVerificationError) {
      const normalized = normalizeCashMutationError(openVerificationError, 'CASH_OPEN_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, { error: normalized });
    }

    let response;
    try {
      response = await cashCloudRepository.openCashSession({
        licenseKey: mode.licenseKey,
        opening: localOpeningToCloudPayload(canonicalOpeningData),
        idempotencyKey: null,
        actorHandle: actorContext,
        beforeFinancialDispatch: createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId,
          allowInitialCloudResolution: true
        })
      });
    } catch (openError) {
      const normalized = normalizeCashMutationError(openError, 'CASH_OPEN_FAILED');
      return fail(normalized.message, normalized.code, { error: normalized });
    }

    if (response?.cash_session) {
      const serverCashStationId = assertCloudResponseStation({ response, localStation: station });
      persistCloudCashStationBinding({ mode, station, response, cashStationId: serverCashStationId });
      const owner = response.cash_session.actor_key || response.cash_session.actorKey || null;
      if (response.code === CASH_FINANCIAL_CODES.HANDOFF_REQUIRED || (owner && owner !== mode.actor.actorKey)) {
        return fail('La estación financiera requiere reconciliación antes de cambiar de actor.', CASH_FINANCIAL_CODES.HANDOFF_REQUIRED, {
          response,
          stationOpenCashSession: response.cash_session
        });
      }
      const applied = await applyFinancialCloudResponse({ response, actorContext });
      invalidateCloudCacheAfterCashMutation(mode.licenseKey);
      posSyncOrchestrator.pullIncremental('cash_open').catch(() => {});
      return {
        success: response.success !== false || (
          response.code === 'CASH_SESSION_ALREADY_OPEN'
          && owner === mode.actor.actorKey
        ),
        cashSession: applied.cashSession,
        cashStationId: serverCashStationId,
        response
      };
    }

    return response?.success === false
      ? fail(response.message || 'No se pudo abrir caja cloud.', response.code || 'CASH_OPEN_FAILED', { response })
      : { success: true, response };
  },

  async registerMovement({
    cashSessionId,
    type,
    amount,
    concept,
    idempotencyKey = null,
    referenceId = null,
    metadata = {}
  }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    assertCanUseCashRegister();
    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');

    const amountSafe = normalizeAmount(amount);
    const conceptClean = String(concept || '').trim();

    if (!conceptClean) return fail('El concepto es obligatorio.', 'CONCEPT_REQUIRED');
    if (Money.init(amountSafe).lte(0)) return fail('El monto debe ser mayor a 0.', 'AMOUNT_INVALID');

    const movementMetadata = {
      ...metadata,
      ...(referenceId ? { referenceId } : {})
    };

    if (isLocalMode(mode)) {
      return cashLocalRepository.registerMovement({
        cashSessionId,
        type,
        amount: amountSafe,
        concept: conceptClean,
        idempotencyKey,
        referenceId,
        metadata: movementMetadata,
        actorKey: mode.actor.actorKey,
        cashStationId: null,
        localStationKey: station.localStationKey,
        actorContext
      });
    }

    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }

    const financialContext = await assertCurrentFinancialSessionForMutation({
      mode,
      station,
      cashSessionId,
      actorContext,
      operation: 'cash movement'
    });
    const authoritativeCashStationId = financialContext?.cashStationId || station.cashStationId || null;
    await assertCashStationCurrent({ mode, station, actorHandle: actorContext, authoritativeCashStationId });

    const resolvedIdempotencyKey = idempotencyKey || null;

    let response;
    try {
      response = await cashCloudRepository.registerCashMovement({
        licenseKey: mode.licenseKey,
        cashSessionId,
        type,
        amount: amountSafe,
        concept: conceptClean,
        idempotencyKey: resolvedIdempotencyKey,
        metadata: {
          ...movementMetadata,
          originActorKey: mode.actor.actorKey,
          cashStationId: isCanonicalCashStation(authoritativeCashStationId)
            ? authoritativeCashStationId
            : null,
          originActorGeneration: actorContext.generation,
          source: movementMetadata.source || movementMetadata.origen || 'manual',
          reference_type: movementMetadata.reference_type || movementMetadata.referenceType || null,
          reference_id: movementMetadata.reference_id || movementMetadata.referenceId || null
        },
        actorHandle: actorContext,
        beforeFinancialDispatch: createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        })
      });
    } catch (movementError) {
      const normalized = normalizeCashMutationError(movementError, 'CASH_MOVEMENT_FAILED');
      return fail(normalized.message, normalized.code, { error: normalized });
    }

    if (response?.success === false) {
      return fail(response.message || 'No se pudo registrar el movimiento cloud.', response.code || 'CASH_MOVEMENT_FAILED', { response });
    }

    let applied;
    try {
      applied = await applyFinancialCloudResponse({ response, actorContext });
    } catch (projectionError) {
      // The Cloud intent is confirmed at this point. Preserve that outcome and
      // let the existing FIN01 projection recovery handle the local cache.
      invalidateCloudCacheAfterCashMutation(mode.licenseKey);
      Promise.resolve(posSyncOrchestrator.pullIncremental('cash_movement')).catch(() => {});
      return {
        success: true,
        syncPending: true,
        syncErrorCode: projectionError?.code || 'CASH_LOCAL_PROJECTION_FAILED',
        financialStatus: 'COMPLETED',
        projectionStatus: 'FAILED',
        financialIntentId: response?.financialIntentId || null,
        idempotencyKey: resolvedIdempotencyKey
      };
    }
    invalidateCloudCacheAfterCashMutation(mode.licenseKey);
    posSyncOrchestrator.pullIncremental('cash_movement').catch(() => {});

    actorContext.assertCurrent();
    return {
      success: true,
      cashSession: applied.cashSession,
      movement: applied.movement,
      idempotencyKey: resolvedIdempotencyKey,
      response
    };
  },

  async adjustInitialFund({ cashSessionId, newAmount, reason, expectedVersion = null }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    assertCanUseCashRegister();
    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');
    if (isLocalMode(mode)) {
      const idempotencyKey = generateIdempotencyKey({
        entityType: SYNC_ENTITY_TYPES.CASH_SESSION,
        operation: SYNC_OPERATIONS.ADJUST,
        entityId: cashSessionId,
        prefix: 'cash_adjust'
      });
      return cashLocalRepository.adjustInitialFund({
        cashSessionId,
        newAmount,
        reason,
        expectedVersion,
        actorKey: mode.actor.actorKey,
        cashStationId: null,
        localStationKey: station.localStationKey,
        actorContext,
        idempotencyKey
      });
    }

    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }

    const financialContext = await assertCurrentFinancialSessionForMutation({
      mode,
      station,
      cashSessionId,
      actorContext,
      operation: 'cash initial fund adjustment'
    });
    const authoritativeCashStationId = financialContext?.cashStationId || station.cashStationId || null;
    await assertCashStationCurrent({ mode, station, actorHandle: actorContext, authoritativeCashStationId });

    let response;
    try {
      response = await cashCloudRepository.adjustInitialCashFund({
        licenseKey: mode.licenseKey,
        cashSessionId,
        newAmount: normalizeAmount(newAmount),
        reason,
        expectedVersion,
        idempotencyKey: null,
        actorHandle: actorContext,
        beforeFinancialDispatch: createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        })
      });
    } catch (adjustError) {
      const normalized = normalizeCashMutationError(adjustError, 'CASH_ADJUST_FAILED');
      return fail(normalized.message, normalized.code, { error: normalized });
    }

    if (response?.success === false) {
      return fail(response.message || 'No se pudo ajustar el fondo inicial.', response.code || 'CASH_ADJUST_FAILED', { response });
    }

    const applied = await applyFinancialCloudResponse({ response, actorContext });
    invalidateCloudCacheAfterCashMutation(mode.licenseKey);
    posSyncOrchestrator.pullIncremental('cash_adjust').catch(() => {});
    actorContext.assertCurrent();
    return {
      success: true,
      noChange: Boolean(response?.no_change),
      cashSession: applied.cashSession,
      movement: applied.movement,
      response
    };
  },

  async closeCashSession({ cashSessionId, countedAmount, nextShiftFund, comments = '', expectedVersion = null }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    assertCanUseCashRegister();
    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');
    if (isLocalMode(mode)) {
      const idempotencyKey = generateIdempotencyKey({
        entityType: SYNC_ENTITY_TYPES.CASH_SESSION,
        operation: SYNC_OPERATIONS.CLOSE,
        entityId: cashSessionId,
        prefix: 'cash_close'
      });
      return cashLocalRepository.closeCashSession({
        cashSessionId,
        countedAmount,
        nextShiftFund,
        comments,
        expectedVersion,
        actorKey: mode.actor.actorKey,
        closingActorName: mode.actor.responsibleName || null,
        cashStationId: null,
        localStationKey: station.localStationKey,
        actorContext,
        idempotencyKey
      });
    }

    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }

    const financialContext = await assertCurrentFinancialSessionForMutation({
      mode,
      station,
      cashSessionId,
      actorContext,
      operation: 'cash session close'
    });
    const authoritativeCashStationId = financialContext?.cashStationId || station.cashStationId || null;
    await assertCashStationCurrent({ mode, station, actorHandle: actorContext, authoritativeCashStationId });

    let response;
    try {
      response = await cashCloudRepository.closeCashSession({
        licenseKey: mode.licenseKey,
        cashSessionId,
        closing: localClosingToCloudPayload({
          countedAmount,
          nextShiftFund,
          comments,
          metadata: {
            closed_by_actor_key: mode.actor.actorKey,
            closed_by_actor_name: mode.actor.responsibleName || null,
            cash_station_id: isCanonicalCashStation(authoritativeCashStationId)
              ? authoritativeCashStationId
              : null,
            origin_actor_key: mode.actor.actorKey
          }
        }),
        expectedVersion,
        idempotencyKey: null,
        actorHandle: actorContext,
        beforeFinancialDispatch: createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        })
      });
    } catch (closeError) {
      const normalized = normalizeCashMutationError(closeError, 'CASH_CLOSE_FAILED');
      return fail(normalized.message, normalized.code, { error: normalized });
    }

    if (response?.success === false) {
      return fail(response.message || 'No se pudo cerrar caja cloud.', response.code || 'CASH_CLOSE_FAILED', { response });
    }

    const applied = await applyFinancialCloudResponse({ response, actorContext });
    invalidateCloudCacheAfterCashMutation(mode.licenseKey);
    posSyncOrchestrator.pullIncremental('cash_close').catch(() => {});
    actorContext.assertCurrent();
    return {
      success: true,
      cashSession: applied.cashSession,
      diferencia: applied.cashSession?.diferencia,
      response
    };
  },

  async getCashSessionDetailForAudit({ cashSessionId, force = false }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    if (!isCloudMode(mode) || !mode.online) {
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }
    if (!canAuditCashSessions()) {
      return fail('No tienes permiso para revisar esta caja.', 'CASH_AUDIT_PERMISSION_DENIED');
    }
    const actorHandle = captureFinancialActor(mode);
    let station = null;
    try {
      station = await getStationForMode(mode);
    } catch {
      // The cloud response remains subject to its actor/device auth checks.
    }
    actorHandle.assertCurrent('cash_register');
    const response = await withFinancialTimeout(
      () => cashCloudRepository.getCashSessionDetailForAudit({
        licenseKey: mode.licenseKey,
        cashSessionId,
        force,
        cacheContext: buildCashReadCacheContext(mode, station)
      }),
      {
        timeoutMs: FINANCIAL_TIMEOUTS.AUDIT_DETAIL_MS,
        code: 'CASH_AUDIT_DETAIL_TIMEOUT',
        message: 'No se pudo cargar el detalle de caja a tiempo.',
        phase: 'audit_detail'
      }
    );
    if (station) await assertCashStationCurrent({ mode, station, actorHandle });
    else assertCurrentCashMode(mode, actorHandle, 'cash_register');
    if (response?.success === false) {
      return fail(response.message || 'No se pudo cargar el detalle de caja.', response.code || 'CASH_AUDIT_DETAIL_FAILED', { response });
    }
    const applied = await applyCloudResponse(response, actorHandle);
    return {
      success: true,
      cashSession: applied.cashSession || null,
      movements: applied.movements || [],
      auditEvents: Array.isArray(response.audit_events) ? response.audit_events : [],
      response
    };
  },

  async adminCloseCashSession({
    cashSessionId,
    closingMode,
    countedAmount = null,
    nextShiftFund = null,
    reasonCode,
    comments = '',
    expectedVersion,
    idempotencyKey = null,
    targetCashStationId = null,
    timeouts = null
  }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    if (isLocalMode(mode)) {
      return fail('El cierre administrativo solo esta disponible para Caja PRO cloud.', 'ADMIN_CASH_CLOSE_UNAVAILABLE');
    }
    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }
    if (mode.actor.isStaff) {
      return fail('Solo un administrador con sesion valida puede cerrar administrativamente una caja.', 'ADMIN_SESSION_REQUIRED');
    }
    const actorContext = captureFinancialActor(mode);
    let station;
    try {
      station = await withFinancialTimeout(
        () => getStationForMode(mode),
        {
          timeoutMs: getFinancialTimeoutMs(timeouts, 'STATION_RESOLUTION_MS'),
          code: 'CASH_STATION_RESOLUTION_TIMEOUT',
          message: 'No se pudo resolver la estación financiera a tiempo; la operación no fue enviada.',
          phase: 'station_resolution'
        }
      );
    } catch (stationError) {
      const normalized = normalizeCashMutationError(stationError, 'ADMIN_CASH_CLOSE_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, {
        error: normalized,
        operationSent: false,
        retryable: true
      });
    }
    actorContext.assertCurrent('cash_register');

    let authoritativeCashStationId = null;
    try {
      const stationState = await withFinancialTimeout(
        () => assertCloudStationKnownBeforeWrite({
          mode,
          station,
          operation: 'El cierre administrativo',
          actorContext
        }),
        {
          timeoutMs: getFinancialTimeoutMs(timeouts, 'PREFLIGHT_MS'),
          code: 'FINANCIAL_PREFLIGHT_TIMEOUT',
          message: 'La verificación financiera previa tardó demasiado; la operación no fue enviada.',
          phase: 'preflight'
        }
      );
      authoritativeCashStationId = getCashStationIdFromCloudResponse(stationState);
    } catch (verificationError) {
      const normalized = normalizeCashMutationError(verificationError, 'ADMIN_CASH_CLOSE_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, {
        error: normalized,
        operationSent: false,
        retryable: true
      });
    }
    try {
      await assertCashStationCurrent({
        mode,
        station,
        actorHandle: actorContext,
        authoritativeCashStationId
      });
    } catch (stationError) {
      const normalized = normalizeCashMutationError(stationError, 'ADMIN_CASH_CLOSE_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, { error: normalized, operationSent: false, retryable: true });
    }

    let resolvedTargetCashStationId;
    try {
      resolvedTargetCashStationId = await resolveAdministrativeTargetStation({
        mode,
        station,
        cashSessionId,
        targetCashStationId,
        timeouts
      });
      actorContext.assertCurrent('cash_register');
    } catch (targetStationError) {
      const normalized = normalizeCashMutationError(targetStationError, 'ADMIN_CASH_CLOSE_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, {
        error: normalized,
        operationSent: false,
        retryable: true
      });
    }

    const resolvedIdempotencyKey = idempotencyKey || null;
    let response;
    try {
      response = await cashCloudRepository.adminCloseCashSession({
        licenseKey: mode.licenseKey,
        cashSessionId,
        closingMode,
        countedAmount: countedAmount === null ? null : normalizeAmount(countedAmount),
        nextShiftFund: nextShiftFund === null ? null : normalizeAmount(nextShiftFund),
        reasonCode,
        comments,
        expectedVersion,
        idempotencyKey: resolvedIdempotencyKey,
        targetCashStationId: resolvedTargetCashStationId,
        ...(timeouts ? { timeouts } : {}),
        actorHandle: actorContext,
        beforeFinancialDispatch: createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        })
      });
    } catch (adminCloseError) {
      const normalized = normalizeCashMutationError(adminCloseError, 'ADMIN_CASH_CLOSE_FAILED');
      if (adminCloseError?.isFinancialOperationAmbiguous || normalized?.isFinancialOperationAmbiguous) {
        return fail(
          'La operación está siendo verificada; no la repitas.',
          'FINANCIAL_RECOVERY_RECEIPT_PENDING',
          {
            error: normalized,
            operationPending: true,
            financialStatus: 'PENDING_RECEIPT',
            financialIntentId: adminCloseError?.financialIntentId || normalized?.financialIntentId || null,
            idempotencyKey: resolvedIdempotencyKey
          }
        );
      }
      return fail(normalized.message, normalized.code, { error: normalized });
    }
    if (response?.success === false) {
      if (ADMIN_CLOSE_REVIEW_CODES.has(response.code) && response.cash_session) {
        try {
          await applyFinancialCloudResponse({ response, actorContext });
        } catch (projectionError) {
          Logger.warn('No se pudo actualizar la proyección local de la revisión administrativa; se conserva la respuesta del servidor.', projectionError);
        }
      }
      return fail(response.message || 'No se pudo cerrar administrativamente la caja.', response.code || 'ADMIN_CASH_CLOSE_FAILED', { response });
    }
    let applied = { cashSession: null };
    let syncPending = false;
    let syncErrorCode = null;
    try {
      applied = await withFinancialTimeout(
        () => applyFinancialCloudResponse({ response, actorContext }),
        {
          timeoutMs: getFinancialTimeoutMs(timeouts, 'POST_SYNC_MS'),
          code: 'CASH_LOCAL_PROJECTION_TIMEOUT',
          message: 'El cierre fue confirmado, pero la actualización local está pendiente.',
          phase: 'post_sync'
        }
      );
    } catch (projectionError) {
      syncPending = true;
      syncErrorCode = projectionError?.code || 'CASH_LOCAL_PROJECTION_FAILED';
      Logger.warn('El cierre administrativo fue confirmado, pero la proyección local quedó pendiente.', projectionError);
    }
    invalidateCloudCacheAfterCashMutation(mode.licenseKey);
    Promise.resolve(posSyncOrchestrator.pullIncremental('cash_admin_close')).catch(() => {});
    actorContext.assertCurrent();
    return {
      success: true,
      cashSession: applied.cashSession,
      response,
      syncPending,
      ...(syncErrorCode ? { syncErrorCode } : {})
    };
  },

  async listLegacyCashAdoptionRecoveries() {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode) || !isCloudMode(mode) || mode.actor?.isStaff) return [];
    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');
    return listCashIdentityAdoptionRecoveries({
      cashStationId: isCanonicalCashStation(station?.cashStationId) ? station.cashStationId : null,
      actorHandle: actorContext
    });
  },

  async adoptLegacyCashSession({ cashSessionId, expectedVersion = null }) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    if (isLocalMode(mode)) {
      return fail('La transición de cajas anteriores solo está disponible en Caja PRO cloud.', 'LEGACY_CASH_ADOPTION_UNAVAILABLE');
    }
    if (!mode.online) {
      showOfflineCashMessage();
      return fail(CASH_CLOUD_OFFLINE_MESSAGE, 'CLOUD_CASH_OFFLINE');
    }
    if (mode.actor.isStaff) {
      return fail('Solo un administrador con sesión válida puede continuar una caja anterior.', 'ADMIN_SESSION_REQUIRED');
    }

    const actorContext = captureFinancialActor(mode);
    const station = await getStationForMode(mode);
    actorContext.assertCurrent('cash_register');
    let authoritativeCashStationId = null;
    try {
      const stationState = await assertCloudStationKnownBeforeWrite({
        mode,
        station,
        operation: 'La transición de caja anterior',
        actorContext
      });
      authoritativeCashStationId = getCashStationIdFromCloudResponse(stationState);
      await assertCashStationCurrent({
        mode,
        station,
        actorHandle: actorContext,
        authoritativeCashStationId
      });
    } catch (verificationError) {
      const normalized = normalizeCashMutationError(verificationError, 'CASH_LEGACY_VERIFICATION_REQUIRED');
      return fail(normalized.message, normalized.code, { error: normalized, remoteOutcome: 'not_dispatched', operationSent: false });
    }

    let reservation;
    try {
      reservation = await reserveCashIdentityAdoptionIntent({
        cashSessionId,
        expectedVersion,
        cashStationId: authoritativeCashStationId,
        actorHandle: actorContext
      });
    } catch (reservationError) {
      const normalized = normalizeCashMutationError(reservationError, 'CASH_LEGACY_ADOPTION_PREPARATION_FAILED');
      return fail(normalized.message, normalized.code, { error: normalized, operationSent: false, remoteOutcome: 'not_dispatched' });
    }
    if (reservation?.blocked || !reservation?.intent) {
      return fail(
        reservation?.code === 'CASH_LEGACY_ADOPTION_RECOVERY_NOT_FOUND'
          ? 'No se encontró una transición pendiente para verificar. Actualiza la lista de cajas anteriores antes de iniciar otra.'
          : 'Hay una transición de identidad pendiente que solo puede verificarse con la autoridad, tenant, dispositivo y estación que la inició.',
        reservation?.code || 'CASH_LEGACY_ADOPTION_RECOVERY_BLOCKED',
        {
          operationSent: true,
          remoteOutcome: 'uncertain',
          cashSessionId,
          projectionPending: false
        }
      );
    }

    const intent = reservation.intent;
    const durableExpectedVersion = intent.requestPayload?.expected_version === null
      || intent.requestPayload?.expected_version === undefined
      ? null
      : Number(intent.requestPayload.expected_version);
    let claim;
    try {
      claim = await claimFinancialIntentRecovery({ intentId: intent.id, actorHandle: actorContext });
    } catch (claimError) {
      const code = claimError?.code || claimError?.message || 'CASH_LEGACY_ADOPTION_RECOVERY_LOCKED';
      return fail(
        'La transición permanece protegida y otra verificación conserva su bloqueo. Intenta verificarla de nuevo en unos segundos.',
        code,
        {
          operationSent: Number(intent.dispatchAttemptCount || 0) > 0,
          remoteOutcome: intent.status === FINANCIAL_INTENT_STATUS.COMPLETED ? 'confirmed' : 'uncertain',
          cashSessionId,
          expectedVersion: durableExpectedVersion,
          idempotencyKey: intent.idempotencyKey,
          projectionPending: intent.status === FINANCIAL_INTENT_STATUS.COMPLETED
        }
      );
    }

    let currentStatus = claim.status;
    let response = claim.status === FINANCIAL_INTENT_STATUS.COMPLETED ? claim.responsePayload : null;
    let operationSent = Number(claim.dispatchAttemptCount || 0) > 0;
    const persistRecoveryState = (changes, expectedStatus = currentStatus) => updateFinancialIntentForRecovery(
      intent.id,
      changes,
      actorContext,
      { recoveryLeaseId: claim.recoveryLeaseId, expectedStatus }
    );
    const releaseClaim = async (code = null) => {
      try {
        await releaseFinancialIntentRecoveryClaim({
          intentId: intent.id,
          leaseId: claim.recoveryLeaseId,
          actorHandle: actorContext,
          code
        });
      } catch {
        // Expired or stale owners cannot clear a newer recovery lease.
      }
    };

    try {
      if (currentStatus === FINANCIAL_INTENT_STATUS.COMPLETED && !response?.success) {
        return fail(
          'La transición figura confirmada, pero su recibo local está incompleto. La adopción permanece bloqueada para evitar una clave nueva.',
          'CASH_LEGACY_ADOPTION_RECEIPT_UNAVAILABLE',
          {
            operationSent: true,
            remoteOutcome: 'confirmed',
            projectionPending: true,
            cashSessionId,
            expectedVersion: durableExpectedVersion,
            idempotencyKey: intent.idempotencyKey
          }
        );
      }

      if (currentStatus !== FINANCIAL_INTENT_STATUS.COMPLETED) {
        if (![FINANCIAL_INTENT_STATUS.PREPARED, FINANCIAL_INTENT_STATUS.DISPATCHING, FINANCIAL_INTENT_STATUS.PENDING_RECEIPT].includes(currentStatus)) {
          return fail(
            'La transición quedó bloqueada por una evidencia que requiere revisión antes de continuar.',
            'CASH_LEGACY_ADOPTION_RECOVERY_BLOCKED',
            { operationSent, remoteOutcome: 'uncertain', cashSessionId, expectedVersion: durableExpectedVersion, idempotencyKey: intent.idempotencyKey }
          );
        }

        const priorStatus = currentStatus;
        const financialDispatchGuard = createCashFinancialDispatchGuard({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        });
        response = await cashCloudRepository.adoptLegacyCashSession({
          licenseKey: mode.licenseKey,
          cashSessionId,
          expectedVersion: durableExpectedVersion,
          idempotencyKey: intent.idempotencyKey,
          actorHandle: actorContext,
          beforeFinancialDispatch: async () => {
            await financialDispatchGuard();
            actorContext.assertCurrent('cash_register');
            const timestamp = new Date().toISOString();
            await persistRecoveryState({
              status: FINANCIAL_INTENT_STATUS.DISPATCHING,
              dispatchAttemptCount: Number(claim.dispatchAttemptCount || 0) + 1,
              firstDispatchAt: claim.firstDispatchAt || timestamp,
              lastDispatchAt: timestamp,
              lastRecoveryCode: null
            }, priorStatus);
            currentStatus = FINANCIAL_INTENT_STATUS.DISPATCHING;
          }
        });
        operationSent = true;

        if (response?.success === false) {
          const idempotencyStillProcessing = String(response.code || '').toUpperCase() === 'IDEMPOTENCY_PROCESSING';
          if (idempotencyStillProcessing) {
            await persistRecoveryState({
              status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
              lastReceiptStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
              lastProtocolCode: response.code || 'IDEMPOTENCY_PROCESSING'
            });
            currentStatus = FINANCIAL_INTENT_STATUS.PENDING_RECEIPT;
            return fail(
              'Cloud aún procesa la transición. La operación y su clave se conservaron para verificar el mismo resultado.',
              response.code,
              { response, operationSent: true, remoteOutcome: 'uncertain', cashSessionId, expectedVersion: durableExpectedVersion, idempotencyKey: intent.idempotencyKey }
            );
          }
          await persistRecoveryState({
            status: FINANCIAL_INTENT_STATUS.ABORTED,
            projectionStatus: FINANCIAL_PROJECTION_STATUS.NOT_REQUIRED,
            lastReceiptStatus: 'REJECTED',
            lastProtocolCode: response.code || 'LEGACY_CASH_ADOPTION_REJECTED',
            completedAt: new Date().toISOString()
          });
          currentStatus = FINANCIAL_INTENT_STATUS.ABORTED;
          return fail(response.message || 'Cloud rechazó la transición de la caja anterior.', response.code || 'LEGACY_CASH_ADOPTION_FAILED', {
            response,
            operationSent: true,
            remoteOutcome: 'rejected',
            cashSessionId,
            expectedVersion: durableExpectedVersion,
            idempotencyKey: intent.idempotencyKey
          });
        }

        const receiptMatchesIntent = response?.success === true
          && String(response?.idempotency_key || '') === String(intent.idempotencyKey)
          && String(response?.cash_session?.id || '') === String(cashSessionId);
        if (!receiptMatchesIntent) {
          await persistRecoveryState({
            status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
            lastReceiptStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
            lastProtocolCode: 'CASH_LEGACY_ADOPTION_RECEIPT_UNVERIFIED'
          });
          currentStatus = FINANCIAL_INTENT_STATUS.PENDING_RECEIPT;
          return fail(
            'No se pudo verificar la identidad del recibo de Cloud. Se conservó la clave original y la transición sigue bloqueada.',
            'CASH_LEGACY_ADOPTION_RECEIPT_UNVERIFIED',
            { operationSent: true, remoteOutcome: 'uncertain', cashSessionId, expectedVersion: durableExpectedVersion, idempotencyKey: intent.idempotencyKey }
          );
        }

        try {
          await persistRecoveryState({
            status: FINANCIAL_INTENT_STATUS.COMPLETED,
            responsePayload: response,
            lastReceiptStatus: FINANCIAL_INTENT_STATUS.COMPLETED,
            lastProtocolCode: null,
            projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
            projectionErrorCode: null,
            completedAt: new Date().toISOString()
          });
          currentStatus = FINANCIAL_INTENT_STATUS.COMPLETED;
        } catch (receiptPersistenceError) {
          Logger.warn('Cloud confirmó la transición de identidad, pero el recibo no pudo guardarse localmente.', receiptPersistenceError);
          return fail(
            'Cloud confirmó la transición, pero Caja no pudo guardar el recibo local. La clave original permanece reservada para recuperar el resultado.',
            'CASH_LEGACY_ADOPTION_RECEIPT_PERSIST_PENDING',
            { error: receiptPersistenceError, response, operationSent: true, remoteOutcome: 'confirmed', projectionPending: true, cashSessionId, expectedVersion: durableExpectedVersion, idempotencyKey: intent.idempotencyKey }
          );
        }
      } else {
        operationSent = true;
      }

      const projectionActorHandle = Object.freeze({
        ...actorContext,
        assertCurrent: (permission = 'cash_register') => assertCurrentCashMode(mode, actorContext, permission)
      });
      try {
        await assertCashStationCurrent({
          mode,
          station,
          actorHandle: actorContext,
          authoritativeCashStationId
        });
        const applied = await applyCloudResponse(response, projectionActorHandle);
        projectionActorHandle.assertCurrent('cash_register');
        await persistRecoveryState({
          projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
          projectionErrorCode: null
        }, FINANCIAL_INTENT_STATUS.COMPLETED);
        invalidateCloudCacheAfterCashMutation(mode.licenseKey);
        posSyncOrchestrator.pullIncremental('cash_identity_adopt').catch(() => {});
        return { success: true, cashSession: applied.cashSession, response, idempotencyKey: intent.idempotencyKey };
      } catch (projectionError) {
        try {
          await persistRecoveryState({
            projectionStatus: FINANCIAL_PROJECTION_STATUS.FAILED,
            projectionErrorCode: projectionError?.code || 'CASH_LEGACY_ADOPTION_PROJECTION_FAILED'
          }, FINANCIAL_INTENT_STATUS.COMPLETED);
        } catch (persistError) {
          Logger.warn('La proyección de una adopción confirmada sigue pendiente y su estado local no se pudo actualizar.', persistError);
        }
        Logger.warn('La transición de identidad fue confirmada por Cloud, pero la proyección local quedó pendiente.', projectionError);
        return fail(
          'Cloud confirmó la transición y Caja conservó el recibo durable. La proyección local está pendiente; verifica el mismo resultado antes de iniciar otra adopción.',
          projectionError?.code || 'CASH_LEGACY_ADOPTION_PROJECTION_PENDING',
          {
            error: projectionError,
            response,
            operationSent: true,
            remoteOutcome: 'confirmed',
            projectionPending: true,
            cashSessionId,
            expectedVersion: durableExpectedVersion,
            idempotencyKey: intent.idempotencyKey
          }
        );
      }
    } catch (adoptionError) {
      const normalized = normalizeCashMutationError(adoptionError, 'LEGACY_CASH_ADOPTION_FAILED');
      const responseIsDefinitiveRejection = response?.success === false
        && String(response?.code || '').trim().toUpperCase() !== 'IDEMPOTENCY_PROCESSING';
      const remoteOutcome = adoptionError?.remoteOutcome
        || (responseIsDefinitiveRejection
          ? 'rejected'
          : ((adoptionError?.operationSent === true || operationSent) ? 'uncertain' : 'not_dispatched'));
      const operationWasSent = adoptionError?.operationSent === true || operationSent;
      try {
        await persistRecoveryState({
          status: remoteOutcome === 'uncertain' ? FINANCIAL_INTENT_STATUS.PENDING_RECEIPT : FINANCIAL_INTENT_STATUS.ABORTED,
          ...(remoteOutcome === 'not_dispatched' ? { projectionStatus: FINANCIAL_PROJECTION_STATUS.NOT_REQUIRED } : {}),
          lastReceiptStatus: remoteOutcome === 'uncertain' ? FINANCIAL_INTENT_STATUS.PENDING_RECEIPT : 'REJECTED',
          lastProtocolCode: normalized.code || null,
          ...(remoteOutcome === 'rejected' ? { completedAt: new Date().toISOString() } : {})
        });
        currentStatus = remoteOutcome === 'uncertain' ? FINANCIAL_INTENT_STATUS.PENDING_RECEIPT : FINANCIAL_INTENT_STATUS.ABORTED;
      } catch (persistError) {
        Logger.warn('No se pudo actualizar el estado durable de una transición de identidad fallida.', persistError);
      }
      return fail(
        remoteOutcome === 'uncertain'
          ? 'No se confirmó el resultado. Caja conservó la solicitud y la clave original; la verificación reutiliza esa misma operación sin generar otra adopción.'
          : (normalized.message || 'Cloud no inició o rechazó la transición de la caja anterior.'),
        normalized.code,
        {
          error: normalized,
          operationSent: operationWasSent,
          remoteOutcome,
          cashSessionId,
          expectedVersion: durableExpectedVersion,
          idempotencyKey: intent.idempotencyKey,
          projectionPending: false
        }
      );
    } finally {
      await releaseClaim(currentStatus === FINANCIAL_INTENT_STATUS.PENDING_RECEIPT ? 'CASH_LEGACY_ADOPTION_PENDING' : null);
    }
  },

  async readClosedMovements(id) {
    const mode = getCashMode();
    assertCanUseCashRegister();
    if (!mode.actor?.actorKey || isAuthorityUnavailable(mode)) throw new Error('CASH_HISTORY_UNAVAILABLE');
    const generation = actorRuntimeController.getState().generation;
    const station = await getStationForMode(mode);
    const check = async () => {
      await assertCashStationCurrent({ mode, station });
      assertCanUseCashRegister();
      if (generation !== actorRuntimeController.getState().generation) throw new Error('CASH_CONTEXT_STALE');
    };
    await check();
    const sessions = await cashLocalRepository.getHistory({
      actorKey: mode.actor.actorKey,
      cashStationId: isCloudMode(mode) ? station.cashStationId : null,
      localStationKey: isLocalMode(mode) ? station.localStationKey : null
    });
    await check();
    const candidateSessions = sessions.filter((session) => isClosedCashSession(session)
      && !session.deletedAt && !session.deleted_at);
    const currentStationId = isCloudMode(mode) ? station.cashStationId : station.localStationKey;
    const closed = candidateSessions.filter((session) => getHistoricalSessionState(session) === 'closed'
      && isValidHistoricalCashSession(session, mode, currentStationId));
    const omittedSessions = candidateSessions.length - closed.length;
    if (id === undefined) return {
      sessions: closed,
      historyCoverage: {
        complete: false,
        source: 'local_projection',
        omittedCount: omittedSessions,
        message: omittedSessions === 1
          ? '1 sesión histórica se omitió por identidad contradictoria o incompleta.'
          : omittedSessions > 1
            ? `${omittedSessions} sesiones históricas se omitieron por identidad contradictoria o incompleta.`
          : 'La proyección local puede estar incompleta.'
      }
    };
    if (!id || !closed.some(s => s.id === id)) {
      throw new Error('CASH_HISTORY_UNAVAILABLE');
    }
    const authorizedSession = closed.find(s => s.id === id);
    const rows = await cashLocalRepository.getMovementsForSession(id);
    await check();
    const sessionStationId = getUnambiguousStationIdentity(authorizedSession);
    let omittedCount = 0;
    const movements = [];
    for (const row of rows) {
      if (row.deletedAt || row.deleted_at) continue;
      const movementSessionId = getMovementSessionId(row);
      const movementStationId = getUnambiguousStationIdentity(row);
      const matchesStation = Boolean(currentStationId && sessionStationId && movementStationId
        && areCashStationsEquivalent(currentStationId, sessionStationId)
        && areCashStationsEquivalent(currentStationId, movementStationId)
        && areCashStationsEquivalent(sessionStationId, movementStationId));
      const amount = resolveHistoricalMovementAmount(row);
      if (movementSessionId !== String(id) || !matchesStation
        || !isHistoricalActorAllowed(row, mode) || amount.status !== 'available') {
        omittedCount += 1;
        continue;
      }
      movements.push(row);
    }
    const projection = await cashLocalRepository.loadProjection(authorizedSession);
    await check();
    const verifiedMovements = new Map(movements.map((movement) => [String(movement.id), movement]));
    const projectedMovements = [...verifiedMovements.values()];
    const projectedIds = new Set(projectedMovements.map((movement) => String(movement.id)));
    for (const projected of projection?.movements || []) {
      if (!projected?.id || projected.deletedAt || projected.deleted_at) continue;
      const idKey = String(projected.id);
      if (projectedIds.has(idKey)) continue;
      if (projected.sale) {
        const sale = projected.sale;
        const linkedSessionId = sale.cash_session_id || sale.cashSessionId || null;
        if (String(linkedSessionId || '') !== String(id)) {
          omittedCount += 1;
          continue;
        }
        const saleActorEvidence = [sale?.actor_key, sale?.actorKey, sale?.cashOriginActorKey,
          sale?.originActorKey, sale?.metadata?.cashOriginActorKey, sale?.metadata?.originActorKey]
          .filter(hasCloudValue).map((value) => String(value).trim());
        if (saleActorEvidence.length > 0 && (saleActorEvidence.some((value) => value !== saleActorEvidence[0])
          || saleActorEvidence[0] !== mode.actor?.actorKey)) {
          omittedCount += 1;
          continue;
        }
        const saleStationEvidence = getStationIdentityEvidence(sale);
        const saleStation = getUnambiguousStationIdentity(sale);
        if (saleStationEvidence.length > 0 && (!saleStation || !areCashStationsEquivalent(saleStation, sessionStationId))) {
          omittedCount += 1;
          continue;
        }
        const amount = resolveHistoricalMovementAmount(projected);
        if (amount.status !== 'available') {
          omittedCount += 1;
          continue;
        }
        projectedMovements.push(projected);
        projectedIds.add(idKey);
        continue;
      }
      const verified = verifiedMovements.get(idKey);
      if (verified) {
        projectedMovements.push(verified);
        projectedIds.add(idKey);
      } else {
        omittedCount += 1;
      }
    }
    return {
      movements: projectedMovements,
      historyCoverage: {
        complete: false,
        source: 'local_projection',
        omittedCount,
        message: omittedCount
          ? `${omittedCount} registro${omittedCount === 1 ? '' : 's'} no se muestran porque falta identidad de sesión, estación o actor verificable.`
          : 'La proyección local puede estar incompleta.'
      }
    };
  },

  async readCashHistory({ includeMovements = false } = {}) {
    const mode = getCashMode();
    assertCanUseCashRegister();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    if (!isCloudMode(mode) || !mode.online) {
      return fail('Sin conexión a Caja Cloud. Solo está disponible el historial local.', 'CASH_HISTORY_CLOUD_UNAVAILABLE');
    }
    const actorHandle = actorRuntimeController.capture('cash_register');
    if (includeMovements && (actorHandle.actorKey !== mode.actor.actorKey
      || Boolean(mode.actor.isStaff) !== (actorHandle.actorType === 'staff'))) throw new Error('CASH_CONTEXT_STALE');
    const scope = actorHandle.actorType === 'staff' ? 'mine' : 'all';
    const assertCurrent = () => {
      assertCurrentCashMode(mode, actorHandle, 'cash_register');
    };
    assertCurrent();
    const snapshotProtocol = await cashCloudRepository.negotiateSnapshotProtocol({
      licenseKey: mode.licenseKey, actorHandle
    });
    assertCurrent();
    const result = await readCashSessionHistory({
      includeMovements,
      scope,
      actorHandle,
      fetchPage: async ({ referenceChangeSeq, pageCursor }) => {
        assertCurrent();
        const response = await cashCloudRepository.pullCashSnapshot({
          licenseKey: mode.licenseKey,
          scope,
          limit: 500,
          snapshotProtocol,
          snapshotReferenceChangeSeq: referenceChangeSeq,
          pageCursor,
          actorHandle
        });
        assertCurrent();
        return response;
      }
    });
    const valid = result.sessions.filter((session) => {
      const state = getHistoricalSessionState(session);
      if (state === 'open' || state === 'cancelled') return true;
      return state === 'closed'
        && isCompleteCloudCashSession(session)
        && isValidHistoricalCashSession(session, mode, null, { cloudAdminScope: scope === 'all' })
        && Number.isFinite(Date.parse(session.opened_at))
        && Number.isFinite(Date.parse(session.closed_at))
        && readHistoricalMoney(session.opening_amount).status === 'available';
    });
    const cashSessions = valid.filter((session) => !session.deleted_at && getHistoricalSessionState(session) === 'closed')
      .map((session) => ({ ...session, ...cloudCashSessionToLocal(session),
        monto_conteo_inicial: session.opening_counted_amount ?? null,
        monto_fondo_sugerido: session.opening_suggested_amount ?? null,
        diferencia_apertura: session.opening_difference ?? null
      }))
      .sort((a, b) => String(b.fecha_apertura).localeCompare(String(a.fecha_apertura)) || String(a.id).localeCompare(String(b.id)));
    const byId = new Map(cashSessions.map(session => [session.id, session]));
    let omitted = result.sessions.length - valid.length;
    const movementOmissionsBySession = new Map();
    for (const row of result.movements || []) {
      if (row.deleted_at) continue;
      const movementSessionIds = getMovementSessionIds(row);
      const movementSessionId = getMovementSessionId(row);
      const session = byId.get(movementSessionId);
      if (!movementSessionId) {
        if (movementSessionIds.length > 1) {
          omitted += 1;
          const candidateSessions = [...new Set(movementSessionIds.map(id => byId.get(id)).filter(Boolean))];
          for (const candidateSession of candidateSessions) {
            movementOmissionsBySession.set(candidateSession.id,
              (movementOmissionsBySession.get(candidateSession.id) || 0) + 1);
          }
        }
        continue;
      }
      if (!session) continue;
      const amount = resolveHistoricalMovementAmount(row);
      const timestamp = getCreditedHistoricalTimestamp(row);
      const movementStationId = getUnambiguousStationIdentity(row);
      const sessionStationId = getUnambiguousStationIdentity(session);
      if (!isCompleteHistoricalCloudMovement(row) || !row.type || amount.status !== 'available'
        || timestamp.status !== 'available' || !isHistoricalActorAllowed(row, mode, { cloudAdminScope: scope === 'all' })
        || !movementStationId || !sessionStationId
        || !areCashStationsEquivalent(movementStationId, sessionStationId)) {
        omitted++;
        movementOmissionsBySession.set(session.id, (movementOmissionsBySession.get(session.id) || 0) + 1);
        continue;
      }
      const normalizedMovement = {
        ...row,
        amount: String(amount.sourceValue),
        created_at: timestamp.value
      };
      (session.historyMovements ??= []).push(cloudCashMovementToLocal(normalizedMovement));
    }
    const historyCoverageComplete = !result.truncated && !result.syncDeferred && omitted === 0;
    for (const session of cashSessions) {
      session.historyMovements = sortCashMovementsByCreditedTime(session.historyMovements || []);
      session.historyCoverage = {
        complete: historyCoverageComplete,
        truncated: Boolean(result.truncated),
        syncDeferred: Boolean(result.syncDeferred),
        omittedCount: movementOmissionsBySession.get(session.id) || 0
      };
    }
    assertCurrent();
    return {
      success: true,
      cashSessions,
      historyCoverage: {
        complete: historyCoverageComplete,
        truncated: Boolean(result.truncated),
        syncDeferred: Boolean(result.syncDeferred),
        omittedCount: omitted
      },
      source: 'cloud',
      referenceChangeSeq: result.referenceChangeSeq,
      syncDeferred: result.syncDeferred,
      truncated: result.truncated,
      omittedCount: omitted
    };
  },

  async listCashSessionsForAudit(filters = {}) {
    const mode = getCashMode();
    if (isAuthorityUnavailable(mode)) return authorityUnavailableResult(mode);
    if (filters.summaryOnly && (mode.actor?.isStaff || !canAuditCashSessions())) {
      return fail('Sin permiso de auditoría.', 'CASH_AUDIT_PERMISSION_DENIED');
    }
    if (isLocalMode(mode) || !mode.online || !canAuditCashSessions()) {
      let station = null;
      try {
        station = await getStationForMode(mode);
      } catch {
        // An unresolved local station cannot safely expose cached audit rows.
      }
      const cashStationId = isCloudMode(mode) && isCanonicalCashStation(station?.cashStationId)
        ? station.cashStationId
        : null;
      const localStationKey = isLocalMode(mode) && station?.localStationKey
        ? station.localStationKey
        : null;
      const cashSessions = !cashStationId && !localStationKey
        ? []
        : await cashLocalRepository.getHistory({
          actorKey: mode.actor.actorKey,
          staffUserId: mode.actor.staffUserId,
          isAdmin: false,
          includeAll: !mode.actor.isStaff,
          cashStationId,
          localStationKey,
          limit: filters.limit || 100
        });
      return { success: true, cashSessions, readOnly: mode.readOnly, source: 'local', nextOffset: null };
    }
    let station = null;
    const actorHandle = actorRuntimeController.capture('cash_register');
    const assertCurrent = () => assertCurrentCashMode(mode, actorHandle, 'cash_register');
    try {
      station = await getStationForMode(mode);
    } catch {
      // Keep the audit request bound to its authenticated device context.
    }
    assertCurrent();
    const response = await cashCloudRepository.listCashSessionsForAudit({
      licenseKey: mode.licenseKey,
      cacheContext: buildCashReadCacheContext(mode, station),
      ...filters
    });

    if (response?.success === false) {
      return fail(response.message || 'No se pudo cargar auditoría de caja.', response.code || 'CASH_AUDIT_FAILED', { response });
    }

    if (station) await assertCashStationCurrent({ mode, station, actorHandle });
    else assertCurrent();
    const rawRows = response.cash_sessions ?? response.cashSessions;
    if (filters.summaryOnly && !Array.isArray(rawRows)) throw new Error('CASH_AUDIT_INVALID');
    const applied = filters.summaryOnly
      ? { cashSessions: rawRows.filter(isCompleteCloudCashSession).map(row => ({
        ...row, ...cloudCashSessionToLocal(row), fecha_apertura: row.opened_at || null
      })) }
      : await applyCloudResponse(response, actorHandle);
    assertCurrent();
    const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    return {
      success: true,
      cashSessions: applied.cashSessions,
      ...(filters.summaryOnly ? { omittedCount: rawRows.length - applied.cashSessions.length } : {}),
      source: 'cloud',
      nextOffset: Array.isArray(rawRows) && rawRows.length === limit ? offset + rawRows.length : null,
      response
    };
  }
};

export default cashRepository;
