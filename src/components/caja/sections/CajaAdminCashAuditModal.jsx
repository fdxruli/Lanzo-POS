import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardCheck, LoaderCircle, X } from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { generateIdempotencyKey } from '../../../services/sync/idempotency';
import { isCanonicalCashStation } from '../../../services/cash/cashStation';
import { getCashSessionAge, getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import { resolveExpectedCashAmount } from '../../../services/cajaProjection';
import { getOpeningDeviceLabel } from '../../../services/cash/cashDeviceLabel';
import BusinessInstantValue from '../BusinessInstantValue';
import CashDenominationCounter from '../modals/CashDenominationCounter';
import { getCashMovementPresentation } from './cashMovementPresentation';

const REASONS = [
  ['historical_test', 'Caja histórica de pruebas'],
  ['device_replaced', 'Dispositivo reemplazado'],
  ['device_lost', 'Dispositivo perdido'],
  ['abandoned_session', 'Sesión abandonada'],
  ['operational_error', 'Error operativo'],
  ['other', 'Otro']
];

const formatMoney = (amount) => formatCurrencyMXN(Money.toNumber(amount ?? 0), 'Dato no disponible');
const date = (value, timeZone) => (
  <BusinessInstantValue
    value={value}
    timeZone={timeZone}
    missingText="Fecha no disponible"
    invalidText="Fecha inválida"
    futureText="Fecha futura"
  />
);
const openingDate = (value, timeZone) => {
  const age = getCashSessionAge(value);
  return age.level === 'unknown' ? <BusinessInstantValue
    value={value}
    timeZone={timeZone}
    missingText="Fecha de apertura no disponible"
    invalidText="Fecha de apertura inválida"
    futureText="Fecha de apertura inconsistente"
  /> : date(value, timeZone);
};
const age = (value) => {
  const sessionAge = getCashSessionAge(value);
  return sessionAge.durationLabel || sessionAge.label;
};
const formatDifference = (amount) => {
  if (amount === null || amount === undefined || amount === '') return 'Dato no disponible';
  try {
    const difference = Money.init(amount);
    if (difference.eq(0)) return `Caja cuadrada · ${formatMoney(0)}`;
    return `${difference.gt(0) ? 'Sobrante' : 'Faltante'} · ${formatMoney(Money.toNumber(difference.abs()))}`;
  } catch {
    return 'Dato no disponible';
  }
};
const amountOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  try {
    return Money.init(value);
  } catch {
    return null;
  }
};
const formatExpectedCash = (expected) => expected.status === 'conflicting'
  ? 'Datos contradictorios'
  : expected.status === 'available'
    ? formatMoney(Money.toNumber(expected.amount))
    : 'No disponible';
const nullableMoney = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback;
  const amount = amountOrNull(value);
  return amount ? formatMoney(amount) : 'Dato no disponible';
};
const sessionStation = (session) => [
  session?.cash_station_id,
  session?.cashStationId,
  session?.metadata?.cash_station_id,
  session?.metadata?.cashStationId
].find((value) => isCanonicalCashStation(value)) || null;

const DetailValue = ({ label, children }) => (
  <span><small>{label}</small><strong>{children}</strong></span>
);

const CajaAdminCashAuditModal = ({
  cashSessionId,
  onClose,
  getCashSessionDetailForAudit,
  cerrarCajaAdministrativamente,
  isReadOnly = false,
  businessTimezone = null
}) => {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('');
  const [countedAmount, setCountedAmount] = useState('');
  const [countMode, setCountMode] = useState('manual');
  const [denominationCounts, setDenominationCounts] = useState({});
  const [nextShiftFund, setNextShiftFund] = useState('0');
  const [reasonCode, setReasonCode] = useState('');
  const [comments, setComments] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [submissionState, setSubmissionState] = useState('idle');
  const idempotencyKeyRef = useRef(null);

  const submitting = submissionState === 'submitting';
  const operationPending = submissionState === 'pending_receipt';

  useEffect(() => {
    if (!cashSessionId) return;
    let active = true;
    setLoading(true);
    setError('');
    setDetail(null);
    setMode('');
    setCountedAmount('');
    setCountMode('manual');
    setDenominationCounts({});
    setNextShiftFund('0');
    setReasonCode('');
    setComments('');
    setConfirming(false);
    setSubmissionState('idle');
    idempotencyKeyRef.current = null;
    getCashSessionDetailForAudit(cashSessionId, { force: true })
      .then((result) => {
        if (!active) return;
        if (result?.success === false) {
          setError(result.message || 'No se pudo cargar el detalle de esta caja.');
          return;
        }
        setDetail(result);
      })
      .catch((loadError) => active && setError(loadError?.message || 'No se pudo cargar el detalle de esta caja.'))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [cashSessionId, getCashSessionDetailForAudit]);

  const session = detail?.cashSession || null;
  const openingSession = detail?.response?.cash_session ?? detail?.response?.cashSession ?? session;
  const movementCount = Array.isArray(detail?.movements)
    && (!detail.response || Array.isArray(detail.response.movements))
    ? detail.movements.length
    : null;
  const closingEvent = detail?.auditEvents?.find((event) => /CLOS/i.test(event.event_type || '')) || null;
  const closingActorName = closingEvent?.actor_name
    || (session?.closedByAdminUserId ? 'Administrador' : null);
  const expectedSnapshot = useMemo(() => resolveExpectedCashAmount(session), [session]);
  const expected = useMemo(() => (
    expectedSnapshot.status === 'available' ? Money.init(expectedSnapshot.amount) : null
  ), [expectedSnapshot]);
  const counted = useMemo(() => Money.init(countedAmount || 0), [countedAmount]);
  const nextFund = useMemo(() => Money.init(nextShiftFund || 0), [nextShiftFund]);
  const difference = useMemo(() => (expected ? Money.subtract(counted, expected) : null), [counted, expected]);
  const hasPhysicalCount = countedAmount !== '' && countedAmount !== null && countedAmount !== undefined;
  const sessionCounted = session?.closing_counted_amount ?? session?.monto_cierre;
  const sessionCountedSafe = amountOrNull(sessionCounted);
  const openingDifference = openingSession?.opening_difference ?? openingSession?.diferencia_apertura;
  const sessionDifference = session?.cash_difference ?? session?.diferencia;
  const sessionStatus = String(session?.status ?? session?.estado ?? '').toLowerCase();
  const sessionIsClosed = sessionStatus === 'closed' || sessionStatus === 'cerrada';
  const sessionIsOpen = sessionStatus === 'open' || sessionStatus === 'abierta';
  const sessionClosingMode = String(session?.closing_mode ?? session?.closingMode ?? '').toLowerCase();
  const sessionCountIsPresent = sessionCounted !== null && sessionCounted !== undefined && sessionCounted !== '';
  const sessionHasPhysicalCount = Boolean(sessionCountedSafe && sessionCountedSafe.gte(0));
  const sessionCountDisplay = sessionHasPhysicalCount
    ? formatMoney(sessionCountedSafe)
    : sessionIsOpen && !sessionCountIsPresent
      ? 'Pendiente de conteo'
      : sessionIsClosed && sessionClosingMode === 'admin_unverified'
        && !sessionCountIsPresent
        ? 'No contado'
        : 'Dato no disponible';
  const sessionClosingDifference = sessionHasPhysicalCount
    ? formatDifference(sessionDifference)
    : sessionCountIsPresent
      ? 'Dato no disponible'
      : sessionIsOpen
        ? 'Pendiente de conteo'
        : sessionIsClosed
          ? 'Diferencia no determinada'
          : 'Dato no disponible';
  const unverified = mode === 'admin_unverified';
  const audited = mode === 'admin_audited';
  const requiresComment = unverified || reasonCode === 'other';
  const canContinue = Boolean(
    session && mode && reasonCode && (!audited || (expectedSnapshot.status === 'available'
      && hasPhysicalCount && counted.gte(0) && nextFund.gte(0) && nextFund.lte(counted)))
    && (!unverified || nextFund.eq(0))
    && (!requiresComment || comments.trim().length > 0)
  );

  const submit = async () => {
    if (!canContinue || submitting || operationPending) return;
    setSubmissionState('submitting');
    setError('');
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateIdempotencyKey({
        entityType: 'cash_session',
        operation: 'admin_close',
        entityId: session.id,
        prefix: 'cash_admin_close'
      });
    }
    let closeResult = null;
    let nextSubmissionState = 'idle';
    try {
      const request = {
        cashSessionId: session.id,
        closingMode: mode,
        countedAmount: audited ? Money.toExactString(counted) : null,
        nextShiftFund: audited ? Money.toExactString(nextFund) : null,
        reasonCode,
        comments: comments.trim(),
        expectedVersion: session.serverVersion || session.server_version || null,
        idempotencyKey: idempotencyKeyRef.current
      };
      const targetCashStationId = sessionStation(session);
      if (targetCashStationId) request.targetCashStationId = targetCashStationId;
      const result = await cerrarCajaAdministrativamente(request);
      if (result?.success) {
        closeResult = {
          closed: true,
          cashSessionId: session.id,
          cashSession: result.cashSession || null,
          closingMode: mode,
          ...(result.syncPending ? { syncPending: true } : {}),
          ...(result.syncErrorCode ? { syncErrorCode: result.syncErrorCode } : {})
        };
      } else {
        const response = result?.response;
        const requiresReview = ['VERSION_CONFLICT', 'CASH_TOTALS_CHANGED'].includes(result?.code);
        if (requiresReview && response?.cash_session) {
          setDetail((current) => ({ ...current, cashSession: response.cash_session }));
          setConfirming(false);
          // The backend completed this attempt with a conflict response. A new human
          // confirmation is a new operation and must not replay that completed key.
          idempotencyKeyRef.current = null;
          setError(result?.code === 'CASH_TOTALS_CHANGED'
            ? 'El efectivo esperado cambió mientras revisabas la caja. Actualizamos los datos; revísalos antes de confirmar nuevamente.'
            : 'La caja cambió desde que la revisaste. Actualizamos los datos; vuelve a confirmar el cierre.');
        } else if (result?.operationPending || result?.financialStatus === 'PENDING_RECEIPT') {
          nextSubmissionState = 'pending_receipt';
          setError('FINANCIAL_RECOVERY_RECEIPT_PENDING: La operación está siendo verificada; no la repitas.');
        } else {
          const code = result?.code ? `${result.code}: ` : '';
          const retryMessage = result?.operationSent === false
            ? ' La operación no fue enviada; puedes intentarlo nuevamente.'
            : '';
          if (result?.operationSent === false) idempotencyKeyRef.current = null;
          setError(`${code}${result?.message || 'No se pudo cerrar administrativamente la caja.'}${retryMessage}`);
        }
      }
    } catch (submitError) {
      if (submitError?.isFinancialOperationAmbiguous || submitError?.financialStatus === 'PENDING_RECEIPT') {
        nextSubmissionState = 'pending_receipt';
        setError('FINANCIAL_RECOVERY_RECEIPT_PENDING: La operación está siendo verificada; no la repitas.');
      } else {
        const code = submitError?.code ? `${submitError.code}: ` : '';
        setError(`${code}${submitError?.message || 'No se pudo cerrar administrativamente la caja. Intenta nuevamente.'}`);
      }
    } finally {
      setSubmissionState(nextSubmissionState);
    }

    if (closeResult) onClose(closeResult);
  };

  if (!cashSessionId) return null;

  return (
    <div className="modal caja-modal caja-modal--admin-audit" role="dialog" aria-modal="true" aria-labelledby="admin-cash-audit-title">
      <div className="modal-content caja-modal__content caja-modal__content--medium">
        <header className="caja-modal__header">
          <span className="caja-modal__header-icon" aria-hidden="true"><ClipboardCheck size={22} /></span>
                <div className="caja-modal__heading"><p>Auditoría administrativa</p><h2 id="admin-cash-audit-title">Revisar y cerrar caja</h2></div>
          <button type="button" className="caja-modal__close" onClick={() => onClose()} disabled={submitting || operationPending} aria-label="Cerrar"><X size={20} /></button>
        </header>
        <div className="caja-modal__body admin-cash-audit-body">
          {loading && <p className="admin-cash-audit-loading"><LoaderCircle size={18} /> Cargando detalle de caja...</p>}
          {error && <div className="caja-modal__notice caja-modal__notice--warning"><AlertTriangle size={18} /><p>{error}</p></div>}
          {session && (
            <>
              <div className="admin-cash-audit-summary">
                <DetailValue label="Estación">{getCashSessionStationLabel(session)}</DetailValue>
                <DetailValue label="Responsable">{session.responsible_name || session.responsable_apertura || 'No disponible'}</DetailValue>
                {closingActorName && <DetailValue label="Cierre ejecutado por">{closingActorName}</DetailValue>}
                <DetailValue label="Identidad">{session.cash_identity_state === 'legacy' ? 'Legacy' : 'Canónica'}</DetailValue>
                <DetailValue label="Dispositivo de apertura">{getOpeningDeviceLabel(session)}</DetailValue>
                <DetailValue label="Abierta">{openingDate(session.opened_at || session.fecha_apertura, businessTimezone)}</DetailValue>
                <DetailValue label="Antigüedad">{age(session.opened_at || session.fecha_apertura)}</DetailValue>
                <DetailValue label="Efectivo esperado">{formatExpectedCash(expectedSnapshot)}</DetailValue>
                <DetailValue label="Ventas registradas">{session.sales_count ?? 'No disponible'}</DetailValue>
              </div>
              <div className="admin-cash-audit-totals">
                <DetailValue label="Fondo inicial">{formatMoney(session.opening_amount ?? session.monto_inicial)}</DetailValue>
                <DetailValue label="Efectivo contado al abrir">{nullableMoney(session.opening_counted_amount ?? session.monto_conteo_inicial, 'No contado')}</DetailValue>
                <DetailValue label="Fondo de referencia al abrir">{nullableMoney(openingSession.opening_suggested_amount ?? openingSession.monto_fondo_sugerido, 'No disponible')}</DetailValue>
                <DetailValue label="Diferencia de apertura respecto al fondo de referencia">{openingDifference === null || openingDifference === undefined
                  ? 'Dato no disponible'
                  : formatDifference(openingDifference)}</DetailValue>
                <DetailValue label="Ventas efectivo">{formatMoney(session.cash_sales_total ?? session.ventas_efectivo)}</DetailValue>
                <DetailValue label="Monedero (no es efectivo)">{formatMoney(session.loyalty_wallet_sales_total ?? session.ventas_monedero)}</DetailValue>
                <DetailValue label="Abonos">{formatMoney(session.customer_payments_total ?? session.abonos_fiado)}</DetailValue>
                <DetailValue label="Entradas / Salidas">{formatMoney(session.cash_entries_total ?? session.entradas_efectivo)} / {formatMoney(session.cash_exits_total ?? session.salidas_efectivo)}</DetailValue>
                <DetailValue label="Efectivo contado al cerrar">{sessionCountDisplay}</DetailValue>
                <DetailValue label="Diferencia de cierre">{sessionClosingDifference}</DetailValue>
                <DetailValue label="Fondo declarado para el siguiente turno">{nullableMoney(session.next_shift_fund ?? session.monto_fondo_siguiente_turno, 'No declarado')}</DetailValue>
              </div>
              {(session.audit_comments || session.comentarios_auditoria) && (
                <p className="admin-cash-audit-comment"><strong>Comentarios:</strong> {session.audit_comments || session.comentarios_auditoria}</p>
              )}
              <details className="admin-cash-audit-details"><summary>Movimientos ({movementCount ?? 'No disponible'}) y eventos ({detail.auditEvents?.length ?? 'No disponible'})</summary>
                {movementCount !== null && <p>El contador corresponde a los movimientos listados en este detalle de la sesión.</p>}
                <div className="admin-cash-audit-stream">{detail.movements?.map((movement) => {
                  const presentation = getCashMovementPresentation(movement);
                  return (
                    <p key={movement.id} className={`movement-${presentation.tone}`}>
                      <strong>{presentation.amount}</strong> · {presentation.title} · {presentation.paymentSummary || presentation.badge}
                      {presentation.secondaryReference && <> · {presentation.secondaryReference}</>}
                      {' '}· {date(movement.created_at || movement.fecha, businessTimezone)}
                    </p>
                  );
                })}</div>
                <div className="admin-cash-audit-stream">{detail.auditEvents?.map((event) => <p key={event.id}><strong>{event.event_type}</strong> · {event.actor_name || 'Sistema'} · {date(event.created_at, businessTimezone)}</p>)}</div>
              </details>
              {isReadOnly ? <div className="caja-modal__notice caja-modal__notice--warning"><AlertTriangle size={18} /><p>El cierre administrativo requiere conexión. Esta caja solo puede revisarse sin conexión.</p></div> : !mode ? (
                <div className="admin-cash-audit-choice">
                  <p>Elige cómo se concilia esta caja.</p>
                  <button type="button" onClick={() => setMode('admin_audited')}><CheckCircle2 size={18} /> Conté físicamente esta caja</button>
                  <button type="button" onClick={() => setMode('admin_unverified')}><AlertTriangle size={18} /> No existe un conteo físico verificable</button>
                </div>
              ) : confirming ? (
                <div className="admin-cash-audit-confirm">
                  <h3>Confirmar cierre administrativo</h3>
                  {operationPending && <div className="caja-modal__notice caja-modal__notice--warning" role="status"><AlertTriangle size={18} /><p>La operación está siendo verificada; no la repitas.</p></div>}
                  <p>Caja: {session.responsible_name || session.responsable_apertura}</p>
                  <p>Tipo: {audited ? 'Cierre administrativo auditado' : 'Cierre administrativo sin conteo'}</p>
                  <p>Esperado: {formatExpectedCash(expectedSnapshot)}</p>
                  <p>{audited ? `Contado: ${formatMoney(counted)} · ${difference ? formatDifference(difference) : 'Diferencia no disponible'}` : 'Conteo físico: No disponible · Cierre administrativo sin conteo: Diferencia no determinada'}</p>
                  <p>Motivo: {REASONS.find(([code]) => code === reasonCode)?.[1]}</p>
                  <div className="caja-modal__actions"><button type="button" className="caja-modal__button caja-modal__button--secondary" onClick={() => setConfirming(false)} disabled={submitting || operationPending}>Volver</button><button type="button" className="caja-modal__button caja-modal__button--primary" onClick={submit} disabled={submitting || operationPending}>{submitting ? 'Cerrando...' : operationPending ? 'Operación en verificación' : 'Confirmar cierre administrativo'}</button></div>
                </div>
              ) : (
                <div className="admin-cash-audit-form">
                  <button type="button" className="btn-clear-filters" onClick={() => setMode('')}>Cambiar modalidad</button>
                  {audited && expectedSnapshot.status !== 'available' && (
                    <div className="caja-modal__notice caja-modal__notice--warning" role="status">
                      <AlertTriangle size={18} />
                      <p>El efectivo esperado no está disponible para verificar este conteo. Confirma el estado de Caja antes de continuar.</p>
                    </div>
                  )}
                  {audited ? <>
                    <CashDenominationCounter
                      value={countedAmount}
                      onChange={setCountedAmount}
                      expectedAmount={expected}
                      inputId="admin-cash-counted-amount"
                      manualLabel="Efectivo contado"
                      autoFocus
                      resetKey={cashSessionId}
                      showDifference={false}
                      mode={countMode}
                      onModeChange={setCountMode}
                      counts={denominationCounts}
                      onCountsChange={setDenominationCounts}
                    />
                    <label>Fondo declarado para el siguiente turno<input aria-label="Fondo para el siguiente turno" type="number" min="0" step="0.01" value={nextShiftFund} onChange={(event) => setNextShiftFund(event.target.value)} /></label>
                    <small>$0.00 significa «No se deja fondo para el siguiente turno».</small>
                    <p className="admin-cash-audit-difference">Diferencia orientativa: <strong>{hasPhysicalCount
                      ? (difference ? formatDifference(difference) : 'No disponible')
                      : 'Pendiente de conteo'}</strong></p>
                  </> : <div className="caja-modal__notice caja-modal__notice--warning"><AlertTriangle size={18} /><p>Este cierre no afirma cuánto efectivo existía físicamente. Conteo: No disponible. Diferencia: No determinada.</p></div>}
                  <label>Motivo<select value={reasonCode} onChange={(event) => setReasonCode(event.target.value)}><option value="">Selecciona un motivo</option>{REASONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}</select></label>
                  <label>Comentarios {requiresComment && <span className="admin-cash-audit-form__required">Obligatorio</span>}<textarea rows="3" value={comments} onChange={(event) => setComments(event.target.value)} placeholder="Documenta el cierre administrativo" /></label>
                  <div className="caja-modal__actions"><button type="button" className="caja-modal__button caja-modal__button--secondary" onClick={() => onClose()}>Cancelar</button><button type="button" className="caja-modal__button caja-modal__button--primary" disabled={!canContinue} onClick={() => setConfirming(true)}>Revisar confirmación</button></div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default CajaAdminCashAuditModal;
