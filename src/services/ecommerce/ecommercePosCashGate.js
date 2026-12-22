import { cashRepository } from '../cash/cashRepository';
import { assertCashFinancialWriteAccess, CASH_FINANCIAL_CODES, CASH_FINANCIAL_STATUS } from '../cash/cashFinancialGate';
import { canUseCashRegister } from '../cash/cashPermissions';
import { areCashStationsEquivalent, isCanonicalCashStation, isLocalStationKey } from '../cash/cashStation';
import { FINANCIAL_DATA_AUTHORITY, isSameFinancialAuthorityScope } from '../auth/financialDataAuthority';

export const ECOMMERCE_POS_CASH_REQUIRED = 'ECOMMERCE_POS_CASH_REQUIRED';

const authorityOf = (mode = {}) => mode.authority
  || (mode.cloudEnabled ? FINANCIAL_DATA_AUTHORITY.CLOUD : FINANCIAL_DATA_AUTHORITY.LOCAL);

const isOpenSession = (session) => session?.estado === 'abierta' || session?.status === 'open';

const sessionStationForMode = (session, authority) => authority === FINANCIAL_DATA_AUTHORITY.CLOUD
  ? [session?.cashStationId, session?.cash_station_id, session?.metadata?.cashStationId, session?.metadata?.cash_station_id]
    .find((value) => isCanonicalCashStation(value)) || null
  : [session?.localStationKey, session?.local_station_key, session?.cashStationId, session?.cash_station_id,
    session?.metadata?.localStationKey, session?.metadata?.local_station_key]
    .find((value) => isLocalStationKey(value)) || null;

const makeContext = (mode, result = {}) => ({
  licenseKey: mode?.licenseKey || null,
  actorKey: mode?.actor?.actorKey || null,
  authority: authorityOf(mode),
  authoritySnapshot: mode?.authoritySnapshot || null,
  cashStationId: result?.cashStationId || result?.cash_station_id || null,
  localStationKey: result?.localStationKey || result?.local_station_key || null
});

export const sameEcommercePosCashContext = (left, right) => {
  if (!left || !right
    || left.licenseKey !== right.licenseKey
    || left.actorKey !== right.actorKey
    || left.authority !== right.authority) return false;

  if (left.authoritySnapshot && right.authoritySnapshot
    && !isSameFinancialAuthorityScope(left.authoritySnapshot, right.authoritySnapshot)) return false;

  if (left.authority === FINANCIAL_DATA_AUTHORITY.CLOUD) {
    return areCashStationsEquivalent(left.cashStationId, right.cashStationId);
  }
  if (left.authority === FINANCIAL_DATA_AUTHORITY.LOCAL) {
    return areCashStationsEquivalent(left.localStationKey, right.localStationKey);
  }
  return false;
};

const failed = (code, message, context = null) => ({ status: 'blocked', success: false, code, message, context });

const mapVerificationFailure = (error, context = null) => {
  const code = error?.code || '';
  const rawMessage = String(error?.message || '');
  if (code === 'CASH_PERMISSION_REQUIRED' || /no tienes permiso para operar caja|permission denied/i.test(rawMessage)) {
    return failed('CASH_PERMISSION_REQUIRED', 'No tienes permiso para abrir Caja.', context);
  }
  if (code === CASH_FINANCIAL_CODES.STATION_MISMATCH || code === 'CASH_SESSION_STATION_MISMATCH') {
    return failed('CASH_SESSION_STATION_MISMATCH', 'La Caja abierta no pertenece a esta terminal. Verifica la Caja de esta estación antes de continuar.', context);
  }
  if (code === CASH_FINANCIAL_CODES.HANDOFF_REQUIRED || code === 'CASH_SESSION_ACTOR_MISMATCH') {
    return failed('CASH_SESSION_ACTOR_MISMATCH', 'La Caja abierta pertenece a otro operador. Cambia a una sesión autorizada para esta terminal.', context);
  }
  if (code === CASH_FINANCIAL_CODES.HANDOFF_REQUIRES_ONLINE || code === CASH_FINANCIAL_CODES.NETWORK_UNAVAILABLE
    || code === 'CLOUD_CASH_OFFLINE' || code === 'CASH_NETWORK_UNAVAILABLE') {
    return failed(code || 'CASH_NETWORK_UNAVAILABLE', 'No pudimos verificar tu Caja. Intenta de nuevo.', context);
  }
  return failed(code || 'CASH_VERIFICATION_FAILED', 'No pudimos verificar tu Caja. Intenta de nuevo.', context);
};

/**
 * Read-only preflight for a new online-order POS preparation. cashRepository
 * resolves Local and Cloud authority using Caja's existing actor/station rules.
 */
export async function verifyEcommercePosPreparationCash({ expectedContext = null } = {}) {
  const before = cashRepository.getMode();
  let initialContext = makeContext(before);

  if (!canUseCashRegister()) {
    return failed('CASH_PERMISSION_REQUIRED', 'No tienes permiso para abrir Caja.', initialContext);
  }
  if (initialContext.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
    return failed('CASH_AUTHORITY_UNAVAILABLE', 'No pudimos verificar tu Caja. Intenta de nuevo.', initialContext);
  }
  if (initialContext.authority === FINANCIAL_DATA_AUTHORITY.CLOUD && !before.online) {
    return failed('CASH_NETWORK_UNAVAILABLE', 'No pudimos verificar tu Caja. Intenta de nuevo.', initialContext);
  }

  let result;
  try {
    result = await cashRepository.getCurrentCashSession({ force: true });
  } catch (error) {
    return mapVerificationFailure(error, initialContext);
  }

  const after = cashRepository.getMode();
  initialContext = makeContext(after, result);
  const beforeContext = makeContext(before, result);
  if (!sameEcommercePosCashContext(beforeContext, initialContext)
    || (expectedContext && !sameEcommercePosCashContext(expectedContext, initialContext))) {
    return failed('CASH_CONTEXT_CHANGED', 'Cambió el negocio, el operador o la terminal. Vuelve a verificar Caja antes de continuar.', initialContext);
  }

  if (result?.success === false) {
    return mapVerificationFailure({ code: result.code, message: result.message }, initialContext);
  }
  if (result?.networkUnavailable || result?.stateKnown === false || result?.readOnly
    || result?.financialState?.stateKnown === false
    || result?.financialStatus === CASH_FINANCIAL_STATUS.BLOCKED
    || result?.financialStatus === CASH_FINANCIAL_STATUS.HANDOFF_REQUIRED) {
    return mapVerificationFailure({
      code: result?.financialCode || (result?.networkUnavailable ? CASH_FINANCIAL_CODES.NETWORK_UNAVAILABLE : 'CASH_STATE_UNKNOWN'),
      message: result?.warning || result?.message
    }, initialContext);
  }

  const authority = authorityOf(after);
  const stationVerified = authority === FINANCIAL_DATA_AUTHORITY.CLOUD
    ? isCanonicalCashStation(result?.cashStationId)
    : isLocalStationKey(result?.localStationKey);
  if (!stationVerified) {
    return failed('CASH_STATION_UNVERIFIED', 'No pudimos verificar tu Caja. Intenta de nuevo.', initialContext);
  }

  const stationOpenCashSession = result?.stationOpenCashSession || result?.station_open_cash_session || null;
  if (isOpenSession(stationOpenCashSession)
    && (!result?.cashSession || stationOpenCashSession.id !== result.cashSession.id)) {
    const station = sessionStationForMode(stationOpenCashSession, authority);
    const expectedStation = authority === FINANCIAL_DATA_AUTHORITY.CLOUD
      ? initialContext.cashStationId
      : initialContext.localStationKey;
    const owner = stationOpenCashSession.actorKey || stationOpenCashSession.actor_key || null;
    if (!station || !areCashStationsEquivalent(station, expectedStation)) {
      return failed('CASH_SESSION_STATION_MISMATCH', 'La Caja abierta pertenece a otra terminal. Verifica la Caja de esta estación antes de continuar.', initialContext);
    }
    if (owner && owner !== initialContext.actorKey) {
      return failed('CASH_SESSION_ACTOR_MISMATCH', 'La Caja abierta pertenece a otro operador. Cambia a una sesión autorizada para esta terminal.', initialContext);
    }
    return failed('CASH_SESSION_UNAVAILABLE', 'No pudimos verificar tu Caja. Intenta de nuevo.', initialContext);
  }

  try {
    assertCashFinancialWriteAccess({
      state: result?.financialState,
      actorKey: after.actor?.actorKey || null,
      cashStationId: initialContext.cashStationId,
      localStationKey: initialContext.localStationKey,
      operation: 'Preparar pedido online en Punto de Venta'
    });
    return { status: 'open', success: true, context: initialContext, cashSession: result.cashSession };
  } catch (error) {
    const stateStatus = result?.financialState?.status;
    if (error?.code === CASH_FINANCIAL_CODES.SESSION_REQUIRED
      && stateStatus === CASH_FINANCIAL_STATUS.NO_SESSION
      && !isOpenSession(stationOpenCashSession)) {
      return {
        status: 'closed',
        success: false,
        code: ECOMMERCE_POS_CASH_REQUIRED,
        message: 'Abre Caja para pasar pedidos en línea al Punto de Venta.',
        context: initialContext
      };
    }
    return mapVerificationFailure(error, initialContext);
  }
}
