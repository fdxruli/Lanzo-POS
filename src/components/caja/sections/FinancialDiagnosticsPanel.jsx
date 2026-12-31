import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../../services/auth/useActorRuntimeSnapshot';
import {
  buildFinancialDiagnosticText,
  getFinancialReceiptDiscrepancyMessage,
  getFinancialDiagnosticActionGuidance,
  getFinancialIntentOperationalGuidance
} from '../../../services/financial/financialIntentDiagnostics';
import {
  getFinancialDiagnosticSnapshot,
  getFinancialIntentDiagnostic
} from '../../../services/financial/financialIntentObservability';
import { retryFinancialIntentProjection } from '../../../services/financial/financialProjectionRepair';
import { refreshFinancialIntentReceipt } from '../../../services/financial/financialReceiptReconciliation';
import { getCashMode } from '../../../services/cash/cashActor';
import './FinancialDiagnosticsPanel.css';

const FinancialSupportEscalation = lazy(() => import('./FinancialSupportEscalation'));

const FILTERS = Object.freeze([
  ['attention', 'Requiere revisión'],
  ['pending', 'Pendientes'],
  ['projection', 'Actualización local'],
  ['discrepancy', 'Discrepancias'],
  ['conflict', 'Conflictos'],
  ['blocked', 'Bloqueadas'],
  ['all', 'Todas']
]);

const HEALTH_LABELS = Object.freeze({
  HEALTHY: 'Correcta',
  PROJECTION_ATTENTION: 'Actualización local pendiente',
  RECEIPT_DISCREPANCY: 'Venta confirmada · requiere revisión',
  PREPARED_NOT_DISPATCHED: 'Preparada sin envío',
  RECEIPT_PENDING: 'Recibo pendiente',
  RECEIPT_PENDING_PROLONGED: 'Recibo pendiente prolongado',
  CONFLICT: 'Conflicto',
  BLOCKED: 'Bloqueada'
});

const HEALTH_TONES = Object.freeze({
  HEALTHY: 'success',
  PROJECTION_ATTENTION: 'warning',
  RECEIPT_DISCREPANCY: 'danger',
  PREPARED_NOT_DISPATCHED: 'info',
  RECEIPT_PENDING: 'warning',
  RECEIPT_PENDING_PROLONGED: 'warning',
  CONFLICT: 'danger',
  BLOCKED: 'danger'
});

const date = (value) => value ? new Date(value).toLocaleString() : 'Sin registro';
const discrepancyLabel = (diagnostic) => (
  `${String(diagnostic?.operationType || '').startsWith('sale.') ? 'Venta' : 'Operación'} confirmada · requiere revisión`
);

const diagnosticsOptions = (filter) => {
  if (filter === 'all') return { scope: 'all' };
  if (filter === 'pending') return { scope: 'all', statuses: ['PREPARED', 'DISPATCHING', 'PENDING_RECEIPT'] };
  if (filter === 'projection') return { scope: 'projection', statuses: ['COMPLETED'] };
  if (filter === 'discrepancy') return { scope: 'discrepancy', statuses: ['COMPLETED'] };
  if (filter === 'conflict') return { scope: 'all', statuses: ['CONFLICT'] };
  if (filter === 'blocked') return { scope: 'all', statuses: ['BLOCKED'] };
  return { scope: 'attention' };
};

const FINANCIAL_UNCERTAIN_STATUSES = new Set(['DISPATCHING', 'PENDING_RECEIPT', 'CONFLICT', 'BLOCKED']);
const UNCERTAIN_RECEIPT_OUTCOMES = new Set([
  'receipt_processing', 'receipt_not_found_no_resend', 'receipt_unavailable', 'receipt_conflict', 'receipt_unrecognized'
]);

const isSupportUncertain = (diagnostic, feedback) => (
  FINANCIAL_UNCERTAIN_STATUSES.has(String(diagnostic?.financialStatus || '').toUpperCase())
  || (String(diagnostic?.financialStatus || '').toUpperCase() === 'PREPARED' && Number(diagnostic?.dispatchAttemptCount || 0) > 0)
  || (feedback?.kind === 'receipt' && UNCERTAIN_RECEIPT_OUTCOMES.has(feedback.outcome))
);

const receiptFeedback = (result, diagnostic) => {
  const outcome = result?.outcome;
  switch (outcome) {
    case 'receipt_discrepancy':
      return 'La operación original sigue confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión; no vuelvas a cobrar.';
    case 'receipt_completed': {
      if (!diagnostic) {
        return 'El recibo confirma la operación. No se pudo verificar la proyección local; actualiza el diagnóstico. No vuelvas a cobrar.';
      }
      const projectionStatus = String(diagnostic?.projectionStatus || '').toUpperCase();
      if (projectionStatus === 'APPLIED' || projectionStatus === 'NOT_REQUIRED') {
        return 'El recibo confirma la operación y la proyección local está aplicada. No se volvió a ejecutar el cobro.';
      }
      return `El recibo confirma la operación. La proyección local sigue ${projectionStatus || 'pendiente'}; usa solo la acción de actualización local si está habilitada. No vuelvas a cobrar.`;
    }
    case 'receipt_processing':
      return 'El recibo indica que la operación continúa procesándose. No la vuelvas a enviar; consulta el recibo más tarde o solicita soporte.';
    case 'receipt_not_found_no_resend':
      return 'No se encontró recibo después del intento y el resultado sigue sin determinarse. No cobres nuevamente hasta conciliarlo; solicita soporte.';
    case 'receipt_not_found_prepared_no_dispatch':
      return 'No hay recibo y la operación no se había enviado. No se confirmó un cargo.';
    case 'receipt_unavailable':
      return 'No se pudo consultar el recibo. El resultado sigue pendiente; puedes volver a consultar de forma segura o solicitar soporte.';
    case 'receipt_conflict':
      return 'El recibo presenta un conflicto de idempotencia. Mantén la operación bloqueada y solicita revisión a soporte.';
    case 'receipt_unrecognized':
      return 'La respuesta del recibo no se pudo reconocer. El resultado no está confirmado; no reenvíes la operación y solicita revisión.';
    case 'lease_held':
      return 'Ya hay una consulta segura en curso. Espera y actualiza el diagnóstico.';
    case 'terminal_skipped':
      return 'La operación está bloqueada en un estado terminal y no se consultó el recibo. Solicita revisión.';
    default:
      return 'No se confirmó el resultado del recibo. No reenvíes la operación; vuelve a consultar o solicita soporte.';
  }
};

const projectionFeedback = (result) => {
  if (result?.outcome === 'projection_applied') {
    return 'La proyección local se actualizó. No se ejecutó una operación financiera.';
  }
  if (result?.outcome === 'projection_failed') {
    return 'La proyección local sigue pendiente. El resultado financiero no se volvió a ejecutar; revisa el código operativo y solicita ayuda si persiste.';
  }
  return 'No se confirmó la actualización local. El estado financiero no se reenvió; revisa el diagnóstico antes de continuar.';
};

const writeClipboard = async (text) => {
  if (globalThis.navigator?.clipboard?.writeText) {
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  }
  if (!globalThis.document?.body) return false;
  const textarea = globalThis.document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  globalThis.document.body.appendChild(textarea);
  textarea.select();
  const copied = globalThis.document.execCommand?.('copy') === true;
  textarea.remove();
  return copied;
};

/** A presentation-only consumer of the sanitized financial DTO. */
const FinancialDiagnosticsPanel = ({
  enabled = false,
  balancePending = false,
  initiallyExpanded = false,
  onFinancialIntentUpdated = null,
  onDiagnosticsRefreshed = null
}) => {
  const cashMode = getCashMode();
  const runtimeSnapshot = useActorRuntimeSnapshot();
  const isStaff = Boolean(cashMode.actor?.isStaff);
  const actionContextKey = [
    cashMode.actor?.actorKey || 'unknown',
    runtimeSnapshot.status || 'unknown',
    runtimeSnapshot.actorType || 'unknown',
    runtimeSnapshot.actorId || 'unknown',
    runtimeSnapshot.generation ?? 'unknown',
    runtimeSnapshot.sessionId || 'unknown',
    runtimeSnapshot.tenant?.opaqueId || 'unknown',
    runtimeSnapshot.tenant?.databaseName || 'unknown',
    runtimeSnapshot.tenant?.generation ?? 'unknown'
  ].join(':');
  const [filter, setFilter] = useState('attention');
  const queryContextKey = `${actionContextKey}:${filter}:${enabled ? 'enabled' : 'disabled'}:${cashMode.cloudEnabled ? 'cloud' : 'local'}`;
  const [diagnostics, setDiagnostics] = useState([]);
  const [summary, setSummary] = useState(null);
  const [publishedContextKey, setPublishedContextKey] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyIntentId, setBusyIntentId] = useState(null);
  const [message, setMessage] = useState('');
  const [actionFeedback, setActionFeedback] = useState({});
  const [expanded, setExpanded] = useState(() => Boolean(initiallyExpanded && !isStaff));
  const actionLockRef = useRef(false);
  const activeActionRef = useRef(null);
  const onDiagnosticsRefreshedRef = useRef(onDiagnosticsRefreshed);
  const queryGenerationRef = useRef(0);
  const queryContextKeyRef = useRef(queryContextKey);
  const queryContextEpochRef = useRef(0);
  const actionContextKeyRef = useRef(actionContextKey);
  const diagnosticsContextRef = useRef(null);
  const diagnosticsRef = useRef([]);
  const mountedRef = useRef(false);
  if (queryContextKeyRef.current !== queryContextKey) {
    queryContextKeyRef.current = queryContextKey;
    queryContextEpochRef.current += 1;
  }
  actionContextKeyRef.current = actionContextKey;
  const queryContextEpoch = queryContextEpochRef.current;

  useEffect(() => { onDiagnosticsRefreshedRef.current = onDiagnosticsRefreshed; }, [onDiagnosticsRefreshed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queryGenerationRef.current += 1;
    };
  }, []);

  const reload = useCallback(async ({ notifyParent = true } = {}) => {
    const requestContextKey = queryContextKey;
    const requestContextEpoch = queryContextEpoch;
    if (
      !mountedRef.current
      || queryContextKeyRef.current !== requestContextKey
      || queryContextEpochRef.current !== requestContextEpoch
    ) return [];
    const requestGeneration = ++queryGenerationRef.current;
    const isCurrent = () => (
      mountedRef.current
      && queryGenerationRef.current === requestGeneration
      && queryContextKeyRef.current === requestContextKey
      && queryContextEpochRef.current === requestContextEpoch
    );
    if (!enabled || !getCashMode().cloudEnabled) {
      setLoading(false);
      return [];
    }
    setLoading(true);
    setMessage('');
    let actorHandle;
    try {
      actorHandle = actorRuntimeController.capture();
      actorHandle.assertCurrent();
      const options = diagnosticsOptions(filter);
      const snapshot = await getFinancialDiagnosticSnapshot({ ...options, limit: 50, actorHandle });
      actorHandle.assertCurrent();
      if (!isCurrent()) return [];
      const visible = snapshot.diagnostics;
      diagnosticsRef.current = visible;
      diagnosticsContextRef.current = actionContextKey;
      setPublishedContextKey(actionContextKey);
      setDiagnostics(visible);
      setSummary(snapshot.summary);
      if (notifyParent) onDiagnosticsRefreshedRef.current?.();
      return visible;
    } catch (error) {
      try {
        actorHandle?.assertCurrent?.();
      } catch {
        return [];
      }
      if (!isCurrent()) return [];
      diagnosticsRef.current = [];
      diagnosticsContextRef.current = actionContextKey;
      setPublishedContextKey(actionContextKey);
      setDiagnostics([]);
      setSummary(null);
      setMessage(error?.code || 'No se pudo leer el diagnóstico financiero.');
      return [];
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [actionContextKey, enabled, filter, queryContextEpoch, queryContextKey]);

  useEffect(() => { reload(); }, [reload]);

  useEffect(() => {
    setExpanded(Boolean(initiallyExpanded && !isStaff));
    setSelectedId(null);
  }, [cashMode.actor?.actorKey, initiallyExpanded, isStaff]);

  useEffect(() => {
    activeActionRef.current = null;
    actionLockRef.current = false;
    setBusyIntentId(null);
    setSelectedId(null);
    setActionFeedback({});
    setMessage('');
  }, [actionContextKey]);

  const diagnosticsForContext = publishedContextKey === actionContextKey ? diagnostics : [];
  const summaryForContext = publishedContextKey === actionContextKey ? summary : null;
  const messageForContext = publishedContextKey === actionContextKey ? message : '';
  const actionFeedbackForContext = publishedContextKey === actionContextKey ? actionFeedback : {};
  const busyIntentIdForContext = publishedContextKey === actionContextKey ? busyIntentId : null;
  const currentContextLoading = loading || publishedContextKey !== actionContextKey;
  const isDiagnosticCurrent = (diagnostic, expectedContextKey = actionContextKey) => (
    mountedRef.current
    && actionContextKeyRef.current === expectedContextKey
    && diagnosticsContextRef.current === expectedContextKey
    && diagnosticsRef.current.includes(diagnostic)
  );
  const isQueryContextCurrent = (expectedContextKey = queryContextKey, expectedEpoch = queryContextEpoch) => (
    mountedRef.current
    && queryContextKeyRef.current === expectedContextKey
    && queryContextEpochRef.current === expectedEpoch
  );
  const selected = diagnosticsForContext.find((diagnostic) => diagnostic.intentId === selectedId) || null;

  const beginAction = (diagnostic) => {
    if (!diagnostic || actionLockRef.current) return null;
    actionLockRef.current = true;
    const token = Symbol('financial-diagnostics-action');
    activeActionRef.current = token;
    setBusyIntentId(diagnostic.intentId);
    setMessage('');
    return token;
  };

  const finishAction = (token) => {
    if (activeActionRef.current !== token) return;
    activeActionRef.current = null;
    actionLockRef.current = false;
    setBusyIntentId(null);
  };

  const isActionCurrent = (token) => activeActionRef.current === token;

  const captureActionHandle = () => {
    try {
      const actorHandle = actorRuntimeController.capture();
      actorHandle.assertCurrent();
      return actorHandle;
    } catch {
      return null;
    }
  };

  const withFinancialAction = async (diagnostic, action, kind) => {
    const actionQueryContextKey = queryContextKey;
    const actionQueryContextEpoch = queryContextEpoch;
    const actionIdentityContextKey = actionContextKey;
    if (!isQueryContextCurrent(actionQueryContextKey, actionQueryContextEpoch) || !isDiagnosticCurrent(diagnostic, actionIdentityContextKey)) return;
    const token = beginAction(diagnostic);
    if (!token) return;
    const actorHandle = captureActionHandle();
    if (!actorHandle) {
      const text = 'La sesión autorizada cambió. No se consultó ni modificó la operación; vuelve a validar el actor de origen.';
      setActionFeedback((current) => ({ ...current, [diagnostic.intentId]: { kind, outcome: 'actor_changed', text } }));
      setMessage(text);
      finishAction(token);
      return;
    }
    try {
      const result = await action();
      actorHandle.assertCurrent();
      if (!isQueryContextCurrent(actionQueryContextKey, actionQueryContextEpoch) || !isDiagnosticCurrent(diagnostic, actionIdentityContextKey)) return;
      const nextDiagnostics = await reload({ notifyParent: false });
      actorHandle.assertCurrent();
      if (!isQueryContextCurrent(actionQueryContextKey, actionQueryContextEpoch)) return;
      if (activeActionRef.current !== token) return;
      let updated = nextDiagnostics.find((item) => item.intentId === diagnostic.intentId) || null;
      try {
        updated = await getFinancialIntentDiagnostic({ intentId: diagnostic.intentId }) || updated;
        actorHandle.assertCurrent();
      } catch {
        actorHandle.assertCurrent();
        updated = null;
      }
      actorHandle.assertCurrent();
      if (activeActionRef.current !== token || !isQueryContextCurrent(actionQueryContextKey, actionQueryContextEpoch)) return;
      if (updated && onFinancialIntentUpdated) {
        onFinancialIntentUpdated({
          intentId: updated.intentId,
          financialStatus: updated.financialStatus,
          projectionStatus: updated.projectionStatus
        });
      }
      const text = kind === 'receipt'
        ? receiptFeedback(result, updated)
        : projectionFeedback(result);
      setActionFeedback((current) => ({ ...current, [diagnostic.intentId]: { kind, outcome: result?.outcome || null, text } }));
      setMessage(nextDiagnostics.some((item) => item.intentId === diagnostic.intentId) ? '' : text);
    } catch {
      try {
        actorHandle.assertCurrent();
      } catch {
        return;
      }
      if (activeActionRef.current === token && isQueryContextCurrent(actionQueryContextKey, actionQueryContextEpoch)) {
        const text = kind === 'receipt'
          ? 'No se pudo confirmar la consulta del recibo. No reenvíes la operación; vuelve a consultar de forma segura.'
          : 'No se confirmó la actualización local. No se ejecutó otra operación financiera.';
        setActionFeedback((current) => ({
          ...current,
          [diagnostic.intentId]: { kind, outcome: 'error', text }
        }));
        setMessage(text);
      }
    } finally {
      finishAction(token);
    }
  };

  const handleReceipt = (diagnostic) => withFinancialAction(diagnostic, () => refreshFinancialIntentReceipt({
    intentId: diagnostic.intentId,
    licenseKey: getCashMode().licenseKey
  }), 'receipt');

  const handleProjection = (diagnostic) => withFinancialAction(
    diagnostic,
    () => retryFinancialIntentProjection({ intentId: diagnostic.intentId }),
    'projection'
  );

  const handleCopy = async (diagnostic) => {
    const contextKey = actionContextKey;
    if (!isDiagnosticCurrent(diagnostic, contextKey)) return;
    const actorHandle = captureActionHandle();
    if (!actorHandle) return;
    const mode = getCashMode();
    try {
      actorHandle.assertCurrent();
      if (!isDiagnosticCurrent(diagnostic, contextKey)) return;
      const copied = await writeClipboard(buildFinancialDiagnosticText(diagnostic, {
        tenantOpaqueId: mode.licenseDetails?.tenant_opaque_id || null,
        appVersion: globalThis.__APP_VERSION__ || null
      }));
      actorHandle.assertCurrent();
      if (!isDiagnosticCurrent(diagnostic, contextKey)) return;
      if (!copied) throw new Error('CLIPBOARD_UNAVAILABLE');
      setMessage('Diagnóstico sanitizado copiado.');
    } catch {
      try {
        actorHandle.assertCurrent();
      } catch {
        return;
      }
      if (isDiagnosticCurrent(diagnostic, contextKey)) setMessage('No se pudo copiar el diagnóstico.');
    }
  };

  if (!enabled) return null;
  if (!cashMode.cloudEnabled) {
    return <section className="financial-diagnostics" aria-label="Diagnóstico financiero"><p>Diagnóstico financiero no disponible para este modo.</p></section>;
  }

  const attentionCount = Number(summaryForContext?.requiringAttention || 0);
  const coverageIncomplete = summaryForContext?.coverage?.complete === false;
  const statusUnavailable = !currentContextLoading && (!summaryForContext || coverageIncomplete
    || (!attentionCount && (summaryForContext.coverage?.complete !== true
      || summaryForContext.requiringAttention !== 0)));
  const neutral = (balancePending || currentContextLoading) && !attentionCount && !statusUnavailable;
  const coverageNotice = coverageIncomplete
    ? `Cobertura parcial: se revisaron ${Number(summaryForContext.coverage.scannedRows || 0)} registros. Los conteos son mínimos y no acreditan ausencia de operaciones.`
    : null;
  const countText = (value) => coverageIncomplete
    ? Number(value || 0) > 0 ? `≥${Number(value)}` : '—'
    : Number(value || 0);
  if (!expanded) {
    return (
      <section className="financial-diagnostics financial-diagnostics--compact" aria-label="Verificación financiera">
        <div className="financial-diagnostics__compact-copy">
          {!neutral && <span className={`financial-diagnostics__compact-indicator${attentionCount > 0 || statusUnavailable ? ' is-attention' : ''}`} aria-hidden="true" />}
          <div>
            <strong>
              {currentContextLoading
                ? 'Verificando operaciones financieras…'
                : statusUnavailable
                  ? 'No se pudo completar la verificación financiera'
                  : attentionCount > 0
                    ? attentionCount === 1 ? 'Hay una operación pendiente de verificar' : `Hay ${attentionCount} operaciones pendientes de verificar`
                    : balancePending ? 'Diagnóstico de operaciones' : 'Operaciones financieras al día'}
            </strong>
            <p>
              {currentContextLoading ? 'Consultando las operaciones del usuario actual.'
                : coverageIncomplete
                ? 'La cobertura quedó incompleta; los conteos no confirman que no existan más operaciones.'
                : attentionCount > 0
                ? 'Revisa el detalle antes de continuar con una operación relacionada.'
                : statusUnavailable
                  ? 'Abre el detalle para revisar el diagnóstico.'
                  : balancePending ? 'Este diagnóstico no confirma el saldo de Caja.' : 'No hay operaciones propias que requieran atención.'}
            </p>
          </div>
        </div>
        <button type="button" aria-expanded="false" onClick={() => setExpanded(true)}>
          {attentionCount > 0 || statusUnavailable ? 'Revisar detalles' : 'Ver diagnóstico'}
        </button>
      </section>
    );
  }

  return (
    <section className={`financial-diagnostics${isStaff ? ' financial-diagnostics--staff-expanded' : ''}`} aria-labelledby="financial-diagnostics-title">
      <header className="financial-diagnostics__header">
        <div><p>Control local de reconciliación</p><h2 id="financial-diagnostics-title">Diagnóstico financiero</h2></div>
        <div className="financial-diagnostics__header-actions">
          <button type="button" onClick={reload} disabled={currentContextLoading || Boolean(busyIntentIdForContext)}>Actualizar vista</button>
          <button type="button" aria-expanded="true" onClick={() => setExpanded(false)}>Ocultar detalles</button>
        </div>
      </header>
      {summaryForContext && (
        <div className="financial-diagnostics__summary" aria-label="Resumen de salud financiera">
          <span><small>Requieren revisión</small><strong>{countText(summaryForContext.requiringAttention)}</strong></span>
          <span><small>Recibos pendientes</small><strong>{countText(summaryForContext.pendingReceipt + summaryForContext.pendingProlonged)}</strong></span>
          <span><small>Conflictos / bloqueadas</small><strong>{countText(summaryForContext.conflict + summaryForContext.blocked)}</strong></span>
          <span><small>Actualización local fallida</small><strong>{countText(summaryForContext.projectionFailed)}</strong></span>
          <span><small>Discrepancias posteriores</small><strong>{countText(summaryForContext.receiptDiscrepancy)}</strong></span>
        </div>
      )}
      <div className="financial-diagnostics__filters" aria-label="Filtros de diagnóstico">
        {FILTERS.map(([value, label]) => <button key={value} type="button" className={filter === value ? 'is-selected' : ''} onClick={() => setFilter(value)}>{label}</button>)}
      </div>
      {coverageNotice && <p className="financial-diagnostics__message" role="status">{coverageNotice}</p>}
      {messageForContext && <p className="financial-diagnostics__message" role="status">{messageForContext}</p>}
      {currentContextLoading && <p>Cargando diagnóstico financiero…</p>}
      {!currentContextLoading && summaryForContext && diagnosticsForContext.length === 0 && <p>{coverageIncomplete
        ? 'No se encontraron coincidencias en los registros consultados; la cobertura es parcial.'
        : 'No hay intents financieros relevantes en esta vista.'}</p>}
      <div className="financial-diagnostics__list">
        {diagnosticsForContext.map((diagnostic) => {
          const feedback = actionFeedbackForContext[diagnostic.intentId];
          const needsSupport = isSupportUncertain(diagnostic, feedback);
          const operationalGuidance = getFinancialIntentOperationalGuidance(diagnostic);
          const receiptDisabled = !diagnostic.allowedActions.refreshReceipt || Boolean(busyIntentIdForContext);
          const projectionDisabled = !diagnostic.allowedActions.retryProjection || Boolean(busyIntentIdForContext);
          const receiptHelp = receiptDisabled
            ? getFinancialDiagnosticActionGuidance(diagnostic, 'receipt', { busy: Boolean(busyIntentIdForContext) })
            : null;
          const projectionHelp = projectionDisabled
            ? getFinancialDiagnosticActionGuidance(diagnostic, 'projection', { busy: Boolean(busyIntentIdForContext) })
            : null;
          const actionHelpPrefix = `financial-action-${String(diagnostic.intentId).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
          return (
            <article key={diagnostic.intentId} className="financial-diagnostics__item">
              <div>
                <strong>{diagnostic.operationLabel}</strong>
                <p className={`financial-diagnostics__item-status financial-diagnostics__item-status--${HEALTH_TONES[diagnostic.healthStatus] || 'info'}`}>{diagnostic.healthStatus === 'RECEIPT_DISCREPANCY'
                  ? discrepancyLabel(diagnostic)
                  : HEALTH_LABELS[diagnostic.healthStatus] || diagnostic.healthStatus}</p>
                {operationalGuidance && <p className="financial-diagnostics__item-feedback" role="status">{operationalGuidance}</p>}
                {feedback?.text && feedback.text !== messageForContext && <p className="financial-diagnostics__item-feedback" role="status">{feedback.text}</p>}
                {needsSupport && (
                  <Suspense fallback={<p className="financial-diagnostics__message" role="status">Preparando opciones de soporte…</p>}>
                    <FinancialSupportEscalation
                      diagnostic={diagnostic}
                      contextKey={actionContextKey}
                      busy={Boolean(busyIntentIdForContext)}
                      beginAction={beginAction}
                      finishAction={finishAction}
                      isActionCurrent={isActionCurrent}
                    />
                  </Suspense>
                )}
              </div>
              <div className="financial-diagnostics__actions">
                <button type="button" onClick={() => setSelectedId(diagnostic.intentId)}>Ver detalle</button>
                <button type="button" onClick={() => handleCopy(diagnostic)}>Copiar diagnóstico</button>
                <div className="financial-diagnostics__action">
                  <button
                    type="button"
                    disabled={receiptDisabled}
                    aria-describedby={receiptHelp ? `${actionHelpPrefix}-receipt-help` : undefined}
                    title={receiptHelp || undefined}
                    onClick={() => handleReceipt(diagnostic)}
                  >Consultar recibo</button>
                  {receiptHelp && <small id={`${actionHelpPrefix}-receipt-help`}>{receiptHelp}</small>}
                </div>
                <div className="financial-diagnostics__action">
                  <button
                    type="button"
                    disabled={projectionDisabled}
                    aria-describedby={projectionHelp ? `${actionHelpPrefix}-projection-help` : undefined}
                    title={projectionHelp || undefined}
                    onClick={() => handleProjection(diagnostic)}
                  >Reintentar actualización local</button>
                  {projectionHelp && <small id={`${actionHelpPrefix}-projection-help`}>{projectionHelp}</small>}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {selected && (
        <section className="financial-diagnostics__detail" aria-label="Detalle de intent financiero">
          <header><h3>Detalle sanitizado</h3><button type="button" onClick={() => setSelectedId(null)}>Cerrar</button></header>
          <dl>
            {selected.receiptDiscrepancy && <div><dt>Estado de verificación</dt><dd>{getFinancialReceiptDiscrepancyMessage(selected)}</dd></div>}
            <div><dt>Operación</dt><dd>{selected.operationLabel}</dd></div>
            <div><dt>Estado financiero</dt><dd>{selected.financialStatus}</dd></div>
            <div><dt>Estado local</dt><dd>{selected.projectionStatus}</dd></div>
            <div><dt>Actor de origen</dt><dd>{selected.originActorKey}</dd></div>
            <div><dt>Caja / estación</dt><dd>{selected.cashSessionId || '—'} / {selected.cashStationId || '—'}</dd></div>
            <div><dt>Creado</dt><dd>{date(selected.createdAt)}</dd></div>
            <div><dt>Último intento</dt><dd>{date(selected.lastDispatchAt)}</dd></div>
            <div><dt>Última consulta</dt><dd>{date(selected.lastRecoveryAt)}</dd></div>
            <div><dt>Intentos</dt><dd>{selected.dispatchAttemptCount} envío · {selected.recoveryAttemptCount} recuperación</dd></div>
            <div><dt>Último código</dt><dd>{selected.lastProtocolCode || selected.lastRecoveryCode || '—'}</dd></div>
            <div><dt>Lease de recuperación</dt><dd>{selected.recoveryLeaseState}{selected.recoveryLeaseUntil ? ` hasta ${date(selected.recoveryLeaseUntil)}` : ''}</dd></div>
            <div><dt>Huella K / H</dt><dd>{selected.idempotencyKeyFingerprint || '—'} / {selected.requestHashFingerprint || '—'}</dd></div>
          </dl>
        </section>
      )}
    </section>
  );
};

export default FinancialDiagnosticsPanel;
