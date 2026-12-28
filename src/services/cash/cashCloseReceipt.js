import { Money } from '../../utils/moneyMath';
import { formatBusinessInstant, resolveBusinessTimeZone } from '../../utils/businessTime';
import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';
import { resolveExpectedCashAmount } from '../cajaProjection';
import { getCashSessionStationLabel } from './businessCashSummary';
import { getCashClosingModeLabel } from '../../components/caja/sections/cashClosingPresentation';

const hasValue = (value) => value !== null
  && value !== undefined
  && !(typeof value === 'string' && value.trim() === '');

const firstPresent = (record, keys) => {
  for (const key of keys) {
    if (record && Object.prototype.hasOwnProperty.call(record, key) && hasValue(record[key])) {
      return { present: true, value: record[key] };
    }
  }
  return { present: false, value: null };
};

const parseAmount = (value) => {
  if (!hasValue(value)) return { status: 'missing', amount: null };
  try {
    return { status: 'available', amount: Money.init(value) };
  } catch {
    return { status: 'invalid', amount: null };
  }
};

const resolveAmount = (record, keys, fallbackValue = undefined, allowFallback = false) => {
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

const formatAmount = (result) => {
  if (result.status === 'conflicting') return 'Dato contradictorio';
  if (result.status !== 'available') return 'Dato no disponible';
  return formatCurrencyMXN(Money.toNumber(result.amount), 'Dato no disponible');
};

const formatDifference = (result, reconciled) => {
  if (result.status !== 'available') return formatAmount(result);
  if (result.amount.eq(0)) return reconciled ? 'Caja cuadrada · $0.00' : 'Diferencia registrada · $0.00';
  const direction = result.amount.gt(0) ? 'Sobrante' : 'Faltante';
  return `${direction} · ${formatCurrencyMXN(Money.toNumber(result.amount.abs()), 'Dato no disponible')}`;
};

const isClosedSession = (session) => {
  const statuses = [session?.status, session?.estado].filter(hasValue);
  return statuses.length > 0 && statuses.every((status) => ['closed', 'cerrada'].includes(String(status).trim().toLowerCase()));
};

const nonNegativeAmount = (result) => result.status === 'available' && result.amount.lt(0)
  ? { status: 'invalid', amount: null } : result;

const formatInstant = (value, label, timeZone) => {
  if (!hasValue(value)) return `${label} no disponible`;
  const formatted = formatBusinessInstant(value, timeZone, {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  return formatted ? `${formatted}` : `${label} inválida`;
};

const getBusinessName = (businessName) => (
  typeof businessName === 'string' && businessName.trim() ? businessName.trim() : null
);

const getReceiptSourceLabel = (source) => ({
  close_cloud: 'Cloud · cierre confirmado',
  close_local: 'Conciliación Local',
  history_cloud: 'Historial Cloud confirmado',
  history_local: 'Copia local histórica; puede estar incompleta'
}[source] || 'Procedencia no disponible');

/**
 * Builds a display-only cash close receipt from one authorized closed-session
 * snapshot, or from the result returned by that exact confirmed close call.
 * It never reads or writes financial state.
 */
export const buildCashCloseReceipt = ({
  session = null,
  summary = null,
  confirmedSessionId = null,
  operationConfirmed = false,
  operationClosingMode = null,
  source = 'history_local',
  verificationStatus = null,
  historyCoverage = null,
  syncDeferred = false,
  omittedCount = 0,
  cashAuthority = null,
  businessName = null,
  businessTimezone = null
} = {}) => {
  const closedSnapshot = isClosedSession(session) ? session : null;
  if (!closedSnapshot && !operationConfirmed) return null;

  const snapshotIds = [closedSnapshot?.id, closedSnapshot?.cash_session_id].filter(hasValue).map((id) => String(id).trim());
  const conflictingIdentity = new Set(snapshotIds).size > 1;
  const snapshotId = !conflictingIdentity ? snapshotIds[0] || null : null;
  const operationId = hasValue(confirmedSessionId) ? String(confirmedSessionId).trim() : null;
  const snapshotMatchesOperation = !operationConfirmed
    ? !conflictingIdentity
    : Boolean(operationId && snapshotId && snapshotId === operationId);
  const trustedSession = closedSnapshot && snapshotMatchesOperation ? closedSnapshot : null;
  const sessionId = trustedSession ? String(snapshotId || '') || operationId : operationId;
  const summarySessionId = hasValue(summary?.cashSessionId) ? String(summary.cashSessionId) : null;
  const expectedOperationId = operationId;
  const summaryMatches = Boolean(operationConfirmed && summarySessionId && expectedOperationId
    && summarySessionId === expectedOperationId
    && (!closedSnapshot || snapshotMatchesOperation));
  const explicitMode = firstPresent(trustedSession, ['closing_mode', 'closingMode']);
  const operationMatchesSnapshot = Boolean(operationConfirmed && expectedOperationId
    && (!closedSnapshot || snapshotMatchesOperation));
  const normalizedMode = String(
    explicitMode.present ? explicitMode.value : (operationMatchesSnapshot ? operationClosingMode : '')
  ).trim().toLowerCase();
  const isAdminUnverified = normalizedMode === 'admin_unverified';
  const isCloud = cashAuthority === 'cloud'
    || (cashAuthority !== 'local' && (source === 'close_cloud' || source === 'history_cloud'));
  const omittedHistoricalRecords = Math.max(
    Number.isSafeInteger(omittedCount) && omittedCount > 0 ? omittedCount : 0,
    Number.isSafeInteger(historyCoverage?.omittedCount) && historyCoverage.omittedCount > 0
      ? historyCoverage.omittedCount : 0
  );
  const isPartialCloudHistory = source === 'history_cloud' && (
    verificationStatus === 'partial'
    || syncDeferred === true
    || historyCoverage?.syncDeferred === true
    || historyCoverage?.truncated === true
    || historyCoverage?.complete === false
    || omittedHistoricalRecords > 0
  );

  let expected = { status: 'missing', amount: null };
  if (trustedSession && isCloud) {
    const cloudExpected = resolveExpectedCashAmount(trustedSession);
    expected = cloudExpected.status === 'available'
      ? { status: 'available', amount: Money.init(cloudExpected.amount) }
      : cloudExpected.status === 'conflicting'
        ? { status: 'conflicting', amount: null }
        : { status: cloudExpected.reason === 'invalid_amount' ? 'invalid' : 'missing', amount: null };
  } else if (trustedSession) {
    const closeDetail = trustedSession.detalle_cierre || trustedSession.close_detail || {};
    expected = resolveAmount(closeDetail, ['total_teorico', 'expected_cash_total']);
  }
  if (expected.status === 'missing' && summaryMatches) {
    expected = resolveAmount({}, [], summary?.teorico, true);
  }

  const openingFund = nonNegativeAmount(resolveAmount(
    trustedSession,
    ['monto_inicial', 'opening_amount'],
    summary?.fondoInicial,
    summaryMatches
  ));
  const counted = isAdminUnverified
    ? { status: 'missing', amount: null }
    : nonNegativeAmount(resolveAmount(trustedSession, ['monto_cierre', 'closing_counted_amount'], summary?.contado, summaryMatches));
  let difference = isAdminUnverified
    ? { status: 'missing', amount: null }
    : resolveAmount(trustedSession, ['diferencia', 'cash_difference'], summary?.diferencia, summaryMatches);
  const canReconcile = counted.status === 'available' && expected.status === 'available';
  if (canReconcile) {
    const calculated = Money.subtract(counted.amount, expected.amount);
    if (difference.status === 'missing') {
      difference = { status: 'available', amount: calculated, derived: true };
    } else if (difference.status === 'available' && !difference.amount.eq(calculated)) {
      difference = { status: 'conflicting', amount: null };
    }
  }
  let nextShiftFund = isAdminUnverified
    ? { status: 'missing', amount: null }
    : nonNegativeAmount(resolveAmount(trustedSession, ['monto_fondo_siguiente_turno', 'next_shift_fund'], summary?.fondoSiguiente, summaryMatches));
  if (nextShiftFund.status === 'available' && counted.status === 'available'
    && nextShiftFund.amount.gt(counted.amount)) {
    nextShiftFund = { status: 'conflicting', amount: null };
  }

  const openedAt = firstPresent(trustedSession, ['fecha_apertura', 'opened_at']);
  const closedAt = firstPresent(trustedSession, ['fecha_cierre', 'closed_at']);
  const responsible = firstPresent(trustedSession, [
    'responsable_apertura', 'responsible_name', 'responsibleName', 'staff_display_name', 'staffDisplayName'
  ]);
  const summaryResponsible = summaryMatches ? firstPresent(summary, ['responsable']) : { present: false, value: null };
  const station = trustedSession
    ? getCashSessionStationLabel(trustedSession)
    : summaryMatches ? String(summary?.estacion || '').trim() || 'Estación no disponible' : 'Estación no disponible';
  const closingActorName = firstPresent(trustedSession, [
    'closed_by_name', 'closedByName', 'closed_by_actor_name', 'closedByActorName', 'closedByActorLabel'
  ]);
  const closingActorLabel = normalizedMode === 'admin_audited' || isAdminUnverified
    ? 'Cierre administrativo'
    : closingActorName.present
      ? String(closingActorName.value).trim()
      : 'Responsable de cierre no disponible';
  const comments = firstPresent(trustedSession, ['comentarios_auditoria', 'audit_comments']);
  const summaryComments = summaryMatches ? firstPresent(summary, ['comentarios']) : { present: false, value: null };
  const commentValue = comments.present
    ? comments.value
    : summaryComments.present ? summaryComments.value : '';

  const warnings = [];
  const hasUnknownFinancialAmount = [openingFund, expected, counted, difference, nextShiftFund]
    .some((amount) => ['missing', 'invalid', 'conflicting'].includes(amount.status));
  if (hasUnknownFinancialAmount) {
    warnings.push('Algunos importes no están disponibles o no se pueden verificar; no se sustituyeron por cero.');
  }
  if (!trustedSession && operationConfirmed) {
    warnings.push('El cierre fue confirmado, pero la respuesta no incluyó una sesión cerrada completa. Este comprobante es parcial.');
  }
  if (session && !closedSnapshot && operationConfirmed) {
    warnings.push('La respuesta no acredita un estado cerrado; se omitieron los datos de esa sesión y se muestran solo los del resultado confirmado.');
  }
  if (closedSnapshot && operationConfirmed && !snapshotMatchesOperation) {
    warnings.push(snapshotId && operationId
      ? 'La respuesta incluyó una sesión distinta de la que se confirmó. Se omitieron sus datos para no mezclar cortes.'
      : 'La identidad de la sesión devuelta no es verificable. Se omitieron sus datos para no mezclar cortes.');
  }
  if (!operationConfirmed && !snapshotId) warnings.push('La identidad del corte no está verificada.');
  if (source === 'history_local') {
    warnings.push('Esta copia local puede estar incompleta y no confirma una sincronización reciente.');
  }
  if (source === 'history_cloud' && verificationStatus === 'failed') {
    warnings.push('La consulta Cloud más reciente falló. Se conserva la última copia histórica autorizada; no tiene verificación actual.');
  }
  if (isPartialCloudHistory) {
    const omittedMessage = omittedHistoricalRecords > 0
      ? omittedHistoricalRecords === 1
        ? ' Se omitió 1 registro.'
        : ` Se omitieron ${omittedHistoricalRecords} registros.`
      : '';
    warnings.push(`La consulta Cloud fue parcial; la cobertura completa del historial no está confirmada.${omittedMessage}`);
  } else if (source === 'history_cloud' && verificationStatus === 'pending') {
    warnings.push('La consulta Cloud actual está en curso; esta copia todavía no tiene verificación actual.');
  } else if (source === 'history_cloud' && verificationStatus === 'unverified') {
    warnings.push('Esta copia histórica Cloud todavía no tiene una verificación actual.');
  }
  if (!openedAt.present) warnings.push('Fecha de apertura no disponible.');
  if (!closedAt.present && !operationConfirmed) warnings.push('Fecha de cierre no disponible.');
  if (isAdminUnverified) warnings.push('Cierre sin conteo. Diferencia no determinada.');
  const uniqueWarnings = [...new Set(warnings)];
  const timezone = resolveBusinessTimeZone(businessTimezone);

  return Object.freeze({
    sessionId,
    businessName: getBusinessName(businessName),
    station,
    openingResponsible: responsible.present
      ? String(responsible.value).trim()
      : summaryResponsible.present ? String(summaryResponsible.value).trim() : 'Responsable de apertura no disponible',
    closingResponsible: closingActorLabel,
    openedAt: openedAt.present ? openedAt.value : null,
    openedAtLabel: formatInstant(openedAt.value, 'Fecha de apertura', timezone),
    closedAt: closedAt.present ? closedAt.value : null,
    closedAtLabel: formatInstant(closedAt.value, 'Fecha de cierre', timezone),
    cashType: isCloud ? 'Caja Cloud' : 'Caja Local',
    closingMode: normalizedMode || null,
    closingModeLabel: getCashClosingModeLabel(normalizedMode),
    operationStatus: operationConfirmed ? 'confirmed'
      : source === 'history_cloud' && ['failed', 'pending', 'unverified'].includes(verificationStatus) ? 'unverified'
        : source === 'history_cloud' ? 'confirmed' : 'local_history_copy',
    operationStatusLabel: operationConfirmed
      ? 'Corte confirmado'
      : source === 'history_cloud' && verificationStatus === 'failed' ? 'Última copia histórica Cloud; consulta actual fallida'
        : source === 'history_cloud' && verificationStatus === 'pending' ? 'Copia histórica Cloud; verificación actual en curso'
          : source === 'history_cloud' && verificationStatus === 'unverified' ? 'Copia histórica Cloud; verificación actual no confirmada'
        : source === 'history_cloud' ? 'Corte confirmado en Cloud' : 'Cierre registrado localmente',
    source,
    sourceLabel: source === 'history_cloud' && (isPartialCloudHistory || ['failed', 'pending', 'unverified'].includes(verificationStatus))
      ? 'Fuente original: Historial Cloud'
      : getReceiptSourceLabel(source),
    syncDeferred: Boolean(syncDeferred || historyCoverage?.syncDeferred),
    omittedCount: omittedHistoricalRecords,
    historyCoverage: Object.freeze({
      complete: isPartialCloudHistory ? false : historyCoverage?.complete ?? null,
      syncDeferred: Boolean(syncDeferred || historyCoverage?.syncDeferred),
      truncated: Boolean(historyCoverage?.truncated),
      omittedCount: omittedHistoricalRecords
    }),
    latestVerificationLabel: verificationStatus === 'failed' ? 'Consulta más reciente fallida; última copia disponible'
      : verificationStatus === 'verified' && !isPartialCloudHistory ? 'Consulta Cloud actual verificada'
        : verificationStatus === 'pending' ? 'Consulta actual en curso'
          : verificationStatus === 'unverified' ? 'No confirmada en esta sesión'
            : isPartialCloudHistory ? 'Consulta Cloud parcial; cobertura incompleta'
            : null,
    openingFundLabel: formatAmount(openingFund),
    amounts: Object.freeze({
      expected: Object.freeze({ ...expected, label: isAdminUnverified && expected.status !== 'available'
        ? 'Dato no disponible' : formatAmount(expected) }),
      counted: Object.freeze({ ...counted, label: isAdminUnverified ? 'Cierre sin conteo' : formatAmount(counted) }),
      difference: Object.freeze({ ...difference, label: isAdminUnverified
        ? 'Diferencia no determinada' : formatDifference(difference, canReconcile) }),
      nextShiftFund: Object.freeze({ ...nextShiftFund, label: isAdminUnverified
        ? 'No declarado' : formatAmount(nextShiftFund) })
    }),
    comments: hasValue(commentValue) ? String(commentValue) : '',
    warnings: Object.freeze(uniqueWarnings),
    isPartial: uniqueWarnings.length > 0
  });
};
