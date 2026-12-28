import { classifyCheckoutLease, isCheckoutSaleIntent } from './checkoutLease';
// This module is deliberately pure: no Dexie, runtime, cloud, or projection imports.
export const FINANCIAL_DIAGNOSTIC_PENDING_THRESHOLD_MS = 15 * 60 * 1000;
export const FINANCIAL_DIAGNOSTIC_DEFAULT_LIMIT = 50;
export const FINANCIAL_DIAGNOSTIC_MAX_LIMIT = 100;
const RECEIPT_DISCREPANCY_SUFFIX = 'confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión.';
export const getFinancialReceiptDiscrepancyMessage = (diagnostic = {}) => (
  String(typeof diagnostic === 'string' ? diagnostic : diagnostic?.operationType || '').startsWith('sale.')
    ? `Venta ${RECEIPT_DISCREPANCY_SUFFIX}`
    : `Operación ${RECEIPT_DISCREPANCY_SUFFIX}`
);
export const FINANCIAL_RECEIPT_DISCREPANCY_MESSAGE = getFinancialReceiptDiscrepancyMessage('sale.cashier');
const RECEIPT_MISMATCH_CODE = 'FINANCIAL_RECEIPT_MISMATCH';

export const FINANCIAL_DIAGNOSTIC_HEALTH = Object.freeze({
  HEALTHY: 'HEALTHY',
  PROJECTION_ATTENTION: 'PROJECTION_ATTENTION',
  RECEIPT_DISCREPANCY: 'RECEIPT_DISCREPANCY',
  PREPARED_NOT_DISPATCHED: 'PREPARED_NOT_DISPATCHED',
  RECEIPT_PENDING: 'RECEIPT_PENDING',
  RECEIPT_PENDING_PROLONGED: 'RECEIPT_PENDING_PROLONGED',
  CONFLICT: 'CONFLICT',
  BLOCKED: 'BLOCKED'
});

export const FINANCIAL_OPERATION_LABELS = Object.freeze({
  'cash.open': 'Apertura de caja',
  'cash.movement': 'Movimiento de caja',
  'cash.adjust_initial_fund': 'Ajuste de fondo inicial',
  'cash.close': 'Cierre de caja',
  'cash.admin_close': 'Cierre administrativo de caja',
  'sale.cashier': 'Venta de cajero',
  'sale.cashier_inventory': 'Venta de cajero con inventario',
  'sale.credit': 'Venta a crédito',
  'sale.cancel': 'Cancelación de venta'
});

const SUPPORT_FINANCIAL_STATUSES = new Set([
  'PREPARED', 'DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED', 'CONFLICT', 'BLOCKED', 'ABORTED'
]);
const SUPPORT_PROJECTION_STATUSES = new Set(['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED']);
const SAFE_FINANCIAL_CORRELATION_ID = /^financial:v1:[a-f0-9]{40}$/i;
const SAFE_OPERATIONAL_CODE = /^[A-Z][A-Z0-9_]{1,79}$/;
const SUPPORT_OPERATIONAL_CODES = new Set([
  'FINANCIAL_RECEIPT_REFRESH_COMPLETED',
  'FINANCIAL_RECEIPT_REFRESH_PROCESSING',
  'FINANCIAL_RECEIPT_REFRESH_CONFLICT',
  'FINANCIAL_RECEIPT_REFRESH_NOT_FOUND_PREPARED',
  'FINANCIAL_RECEIPT_REFRESH_NOT_FOUND_AFTER_ATTEMPT',
  'FINANCIAL_RECEIPT_REFRESH_UNRECOGNIZED',
  'FINANCIAL_RECEIPT_REFRESH_UNAVAILABLE',
  'FINANCIAL_RECOVERY_RECEIPT_PENDING',
  'FINANCIAL_RECOVERY_RECEIPT_NOT_FOUND_AFTER_ATTEMPT',
  'FINANCIAL_RECOVERY_RECEIPT_UNAVAILABLE',
  'FINANCIAL_RECOVERY_LEASE_HELD',
  'FINANCIAL_RECOVERY_LEASE_LOST',
  'FINANCIAL_RECOVERY_LEASE_EXPIRED',
  'FINANCIAL_RECOVERY_LOCAL_PROJECTION_FAILED',
  'FINANCIAL_RECOVERY_BLOCKED_REDISPATCH',
  'FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE',
  'FINANCIAL_CHECKOUT_RELEASED_UNSENT',
  'CHECKOUT_ABORTED_BEFORE_DISPATCH',
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_PROCESSING',
  'IDEMPOTENCY_NOT_FOUND',
  'SALE_LOCAL_PROJECTION_FAILED',
  'CASH_TOTALS_CHANGED',
  'VERSION_CONFLICT'
]);
const safeSupportDate = (value) => {
  const timestamp = Date.parse(value || '');
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
};

/**
 * Builds the narrow allowlisted summary sent to the existing support ticket RPC.
 * It intentionally excludes tenant/actor IDs, K/H fingerprints, and all payloads.
 */
export const buildFinancialSupportTicketSummary = (diagnostic, { appVersion = null } = {}) => {
  const correlationId = typeof diagnostic?.intentId === 'string'
    && SAFE_FINANCIAL_CORRELATION_ID.test(diagnostic.intentId)
    ? diagnostic.intentId
    : null;
  const operationType = Object.prototype.hasOwnProperty.call(FINANCIAL_OPERATION_LABELS, diagnostic?.operationType)
    ? diagnostic.operationType
    : null;

  if (!correlationId || !operationType) return null;

  const financialStatus = String(diagnostic?.financialStatus || '').toUpperCase();
  const projectionStatus = String(diagnostic?.projectionStatus || '').toUpperCase();
  const codes = [diagnostic?.lastProtocolCode, diagnostic?.lastRecoveryCode, diagnostic?.projectionErrorCode]
    .filter((code) => typeof code === 'string' && SAFE_OPERATIONAL_CODE.test(code) && SUPPORT_OPERATIONAL_CODES.has(code));
  const safeVersion = typeof appVersion === 'string' && /^[A-Za-z0-9._+-]{1,32}$/.test(appVersion)
    ? appVersion
    : null;
  const intentDate = safeSupportDate(diagnostic?.createdAt);
  const latestCheck = safeSupportDate(diagnostic?.lastRecoveryAt);

  return Object.freeze({
    subject: `Revisión financiera ${correlationId}`,
    correlationId,
    message: [
      'Solicitud de revisión de una operación financiera incierta.',
      `Tipo de operación: ${operationType}`,
      `Identificador de correlación: ${correlationId}`,
      `Estado financiero: ${SUPPORT_FINANCIAL_STATUSES.has(financialStatus) ? financialStatus : 'UNKNOWN'}`,
      `Estado de proyección: ${SUPPORT_PROJECTION_STATUSES.has(projectionStatus) ? projectionStatus : 'UNKNOWN'}`,
      `Revisión posterior: ${diagnostic?.receiptDiscrepancy === true ? 'Discrepancia detectada' : 'Sin discrepancia acreditada'}`,
      `Códigos operativos: ${codes.length ? [...new Set(codes)].join(', ') : 'No disponibles'}`,
      `Fecha de operación: ${intentDate || 'No disponible'}`,
      ...(latestCheck ? [`Última consulta: ${latestCheck}`] : []),
      ...(safeVersion ? [`Versión de aplicación: ${safeVersion}`] : [])
    ].join('\n')
  });
};

const finiteDate = (value) => {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : null;
};

// A diagnostic fingerprint must never reconstruct a short fixture key either.
export const maskFinancialFingerprint = (value) => {
  if (typeof value !== 'string' || !value) return null;
  if (value.length <= 6) return '••••';
  if (value.length <= 16) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 8)}…${value.slice(-6)}`;
};

const derivedAge = (row, currentTime) => {
  const reference = finiteDate(row?.lastDispatchAt) || finiteDate(row?.createdAt);
  return reference === null ? null : Math.max(0, currentTime - reference);
};

export const classifyFinancialIntentHealth = (row, {
  currentTime = Date.now(),
  pendingThresholdMs = FINANCIAL_DIAGNOSTIC_PENDING_THRESHOLD_MS
} = {}) => {
  const status = String(row?.status || '').toUpperCase();
  const projectionStatus = String(row?.projectionStatus || '').toUpperCase();
  const ageMs = derivedAge(row, currentTime);
  const pendingIsProlonged = ageMs !== null && ageMs >= pendingThresholdMs;

  if (status === 'COMPLETED') {
    if (['PENDING', 'FAILED'].includes(projectionStatus)) {
      return FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION;
    }
    if (row?.receiptDiscrepancy === RECEIPT_MISMATCH_CODE) {
      return FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_DISCREPANCY;
    }
    return FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY;
  }
  if (status === 'CONFLICT') return FINANCIAL_DIAGNOSTIC_HEALTH.CONFLICT;
  if (status === 'BLOCKED') return FINANCIAL_DIAGNOSTIC_HEALTH.BLOCKED;
  if (status === 'ABORTED') return FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY;
  if (status === 'PREPARED' && Number(row?.dispatchAttemptCount || 0) === 0) {
    return FINANCIAL_DIAGNOSTIC_HEALTH.PREPARED_NOT_DISPATCHED;
  }
  if (['DISPATCHING', 'PENDING_RECEIPT', 'PREPARED'].includes(status)) {
    return pendingIsProlonged
      ? FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING_PROLONGED
      : FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING;
  }
  return FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING;
};

const leaseState = (row, currentTime) => {
  if (isCheckoutSaleIntent(row)) return classifyCheckoutLease(row, currentTime);
  if (!row?.recoveryLeaseId || !row?.recoveryLeaseUntil) return 'NONE';
  const expiresAt = finiteDate(row.recoveryLeaseUntil);
  return expiresAt !== null && expiresAt > currentTime ? 'ACTIVE' : 'EXPIRED';
};

const diagnosticCandidates = (row, recoveryLeaseState) => ({
  refreshReceipt: row?.receiptDiscrepancy !== RECEIPT_MISMATCH_CODE
    && !['ACTIVE', 'INVALID'].includes(recoveryLeaseState) && !['ABORTED', 'CONFLICT', 'BLOCKED'].includes(String(row?.status || '').toUpperCase()),
  retryProjection: !['ACTIVE', 'INVALID'].includes(recoveryLeaseState)
    && String(row?.status || '').toUpperCase() === 'COMPLETED'
    && ['PENDING', 'FAILED'].includes(String(row?.projectionStatus || '').toUpperCase()),
  copyDiagnostic: true
});

/**
 * Converts one durable ledger row into the only DTO React/support may receive.
 * Request/response/canonical payloads are intentionally absent by construction.
 */
export const toFinancialIntentDiagnostic = (row, {
  currentTime = Date.now(),
  pendingThresholdMs = FINANCIAL_DIAGNOSTIC_PENDING_THRESHOLD_MS
} = {}) => {
  const ageMs = derivedAge(row, currentTime);
  const recoveryLeaseState = leaseState(row, currentTime);
  const healthStatus = classifyFinancialIntentHealth(row, { currentTime, pendingThresholdMs });
  const safe = {
    intentId: row?.id || null,
    ledgerVersion: Number(row?.ledgerVersion || 1),
    operationType: row?.operationType || null,
    operationLabel: FINANCIAL_OPERATION_LABELS[row?.operationType] || 'Operación financiera',
    idempotencyKeyFingerprint: maskFinancialFingerprint(row?.idempotencyKey),
    requestHashFingerprint: maskFinancialFingerprint(row?.requestHash),
    requestContractVersion: row?.requestContractVersion || null,
    financialStatus: row?.status || null,
    projectionStatus: row?.projectionStatus || null,
    dispatchAttemptCount: Number(row?.dispatchAttemptCount || 0),
    recoveryAttemptCount: Number(row?.recoveryAttemptCount || 0),
    firstDispatchAt: row?.firstDispatchAt || null,
    lastDispatchAt: row?.lastDispatchAt || null,
    lastRecoveryAt: row?.lastRecoveryAt || null,
    lastReceiptStatus: row?.lastReceiptStatus || null,
    lastProtocolCode: row?.lastProtocolCode || null,
    lastRecoveryCode: row?.lastRecoveryCode || null,
    projectionErrorCode: row?.projectionErrorCode || null,
    receiptDiscrepancy: row?.receiptDiscrepancy === RECEIPT_MISMATCH_CODE,
    createdAt: row?.createdAt || null,
    updatedAt: row?.updatedAt || null,
    completedAt: row?.completedAt || null,
    originActorType: row?.originActorType || null,
    originActorKey: row?.originActorKey || null,
    cashSessionId: row?.cashSessionId || null,
    cashStationId: row?.cashStationId || null,
    hasDeviceProof: Boolean(row?.originDeviceRef),
    recoveryLeaseState,
    recoveryLeaseUntil: row?.recoveryLeaseUntil || null,
    ageMs,
    healthStatus,
    actionCandidates: diagnosticCandidates(row, recoveryLeaseState)
  };
  return Object.freeze(safe);
};

export const financialDiagnosticHealthPriority = (diagnostic) => ({
  BLOCKED: 0,
  CONFLICT: 1,
  PROJECTION_ATTENTION: 2,
  RECEIPT_DISCREPANCY: 3,
  RECEIPT_PENDING_PROLONGED: 4,
  PREPARED_NOT_DISPATCHED: 5,
  RECEIPT_PENDING: 6,
  HEALTHY: 7
}[diagnostic?.healthStatus] ?? 7);

export const getFinancialIntentOperationalGuidance = (diagnostic = {}) => {
  const status = String(diagnostic.financialStatus || '').toUpperCase();
  const projectionStatus = String(diagnostic.projectionStatus || '').toUpperCase();
  const actions = diagnostic.allowedActions || diagnostic.actionCandidates || {};

  if (actions.requiresOriginActorLogin) {
    return 'Inicia sesión con el actor de origen antes de usar las opciones de revisión. No vuelvas a ejecutar esta operación.';
  }
  if (diagnostic.receiptDiscrepancy === true) {
    return getFinancialReceiptDiscrepancyMessage(diagnostic);
  }

  if (status === 'BLOCKED') {
    return 'Esta operación está bloqueada y requiere revisión financiera. No la vuelvas a ejecutar; pide revisión a un administrador autorizado.';
  }
  if (status === 'CONFLICT') {
    return 'Hay un conflicto de idempotencia. Mantén la operación bloqueada y pide revisión financiera; no la vuelvas a enviar.';
  }
  if (status === 'COMPLETED' && ['PENDING', 'FAILED'].includes(projectionStatus)) {
    return actions.retryProjection
      ? 'La operación está confirmada, pero falta actualizar el estado local. Usa solo «Reintentar actualización local» si está habilitado; no repitas el movimiento.'
      : 'La operación está confirmada, pero la proyección local requiere revisión. No repitas el movimiento; consulta a un administrador autorizado.';
  }
  if (status === 'PREPARED' && Number(diagnostic.dispatchAttemptCount || 0) === 0) {
    return actions.refreshReceipt
      ? 'No hay un intento de envío registrado. Consulta el recibo con la acción habilitada antes de crear otra operación.'
      : 'La operación está preparada sin envío registrado. Revisa su detalle antes de continuar.';
  }
  if (['DISPATCHING', 'PENDING_RECEIPT', 'PREPARED'].includes(status)) {
    return actions.refreshReceipt
      ? 'El recibo sigue pendiente. Consulta su estado con la acción habilitada; no vuelvas a enviar ni a registrar el movimiento.'
      : 'El resultado sigue sin confirmar y no hay una consulta habilitada para este actor. No repitas la operación; solicita revisión financiera.';
  }
  if (status && !['COMPLETED', 'ABORTED'].includes(status)) {
    return 'El estado requiere revisión antes de continuar. No vuelvas a ejecutar esta operación.';
  }
  return null;
};

/** Presentation-only explanation for an action that the DTO says is disabled. */
export const getFinancialDiagnosticActionGuidance = (diagnostic = {}, action, { busy = false } = {}) => {
  const actions = diagnostic.allowedActions || diagnostic.actionCandidates || {};
  const actionAllowed = action === 'receipt' ? actions.refreshReceipt : actions.retryProjection;
  if (busy && actionAllowed) return 'Espera a que termine la acción financiera en curso.';
  if (actionAllowed) return null;
  if (actions.requiresOriginActorLogin) {
    return 'Inicia sesión con el actor de origen para habilitar esta acción.';
  }
  if (diagnostic.receiptDiscrepancy === true && action === 'receipt') {
    return getFinancialReceiptDiscrepancyMessage(diagnostic);
  }
  if (String(diagnostic.recoveryLeaseState || '').toUpperCase() === 'ACTIVE') {
    return 'Hay una verificación en curso. Espera a que termine antes de intentar esta acción.';
  }

  const status = String(diagnostic.financialStatus || '').toUpperCase();
  const projection = String(diagnostic.projectionStatus || '').toUpperCase();
  if (action === 'receipt') {
    if (status === 'CONFLICT' || status === 'BLOCKED') {
      return 'El estado requiere revisión financiera; consultar el recibo no está habilitado.';
    }
    if (status === 'ABORTED') return 'La operación terminó antes del envío; no hay un recibo que consultar.';
    return `El diagnóstico no habilita consultar el recibo para el estado ${status || 'sin estado'}. Revisa el detalle.`;
  }
  if (status === 'COMPLETED' && ['APPLIED', 'NOT_REQUIRED'].includes(projection)) {
    return 'La actualización local ya está aplicada o no es necesaria.';
  }
  if (status !== 'COMPLETED') {
    return 'La actualización local solo está disponible después de confirmar la operación.';
  }
  if (!['PENDING', 'FAILED'].includes(projection)) {
    return 'El estado actual no requiere una actualización local.';
  }
  return 'La actualización local no está disponible para este actor; revisa el detalle.';
};

export const buildFinancialDiagnosticText = (diagnostic, {
  appVersion = null,
  tenantOpaqueId = null,
  viewerActorKey = null
} = {}) => [
  'LANZO — DIAGNÓSTICO FINANCIERO SANITIZADO',
  appVersion ? `Versión: ${appVersion}` : null,
  tenantOpaqueId ? `Tenant: ${tenantOpaqueId}` : null,
  viewerActorKey ? `Actor visualizador: ${viewerActorKey}` : null,
  `Intent: ${diagnostic?.intentId || 'No disponible'}`,
  `Operación: ${diagnostic?.operationLabel || diagnostic?.operationType || 'No disponible'}`,
  `Estado financiero: ${diagnostic?.financialStatus || 'No disponible'}`,
  `Estado local: ${diagnostic?.projectionStatus || 'No disponible'}`,
  `Salud: ${diagnostic?.healthStatus || 'No disponible'}`,
  diagnostic?.receiptDiscrepancy === true
    ? `Observación: ${getFinancialReceiptDiscrepancyMessage(diagnostic)}` : null,
  `K: ${diagnostic?.idempotencyKeyFingerprint || 'No disponible'}`,
  `H: ${diagnostic?.requestHashFingerprint || 'No disponible'}`,
  `Creado: ${diagnostic?.createdAt || 'No disponible'}`,
  `Último intento: ${diagnostic?.lastDispatchAt || 'No disponible'}`,
  `Última consulta: ${diagnostic?.lastRecoveryAt || 'No disponible'}`,
  `Intentos de envío: ${diagnostic?.dispatchAttemptCount ?? 0}`,
  `Intentos de recuperación: ${diagnostic?.recoveryAttemptCount ?? 0}`,
  `Código de recibo: ${diagnostic?.lastReceiptStatus || 'No disponible'}`,
  `Código de protocolo: ${diagnostic?.lastProtocolCode || 'No disponible'}`,
  `Código de recuperación: ${diagnostic?.lastRecoveryCode || 'No disponible'}`,
  `Error local: ${diagnostic?.projectionErrorCode || 'No disponible'}`,
  `Lease: ${diagnostic?.recoveryLeaseState || 'NONE'}${diagnostic?.recoveryLeaseUntil ? ` (${diagnostic.recoveryLeaseUntil})` : ''}`,
  `Acciones: recibo=${Boolean(diagnostic?.allowedActions?.refreshReceipt)}, proyección=${Boolean(diagnostic?.allowedActions?.retryProjection)}`
].filter(Boolean).join('\n');
