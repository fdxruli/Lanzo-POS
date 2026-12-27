// src/components/common/AuditModal.jsx
import { useState, useEffect } from 'react';
import { Money } from '../../utils/moneyMath';
import { resolveExpectedCashAmount } from '../../services/cajaProjection';
import { useConfirmDiscard } from '../../hooks/useConfirmDiscard';
import CashDenominationCounter from '../caja/modals/CashDenominationCounter';
import { getCashSessionStationLabel } from '../../services/cash/businessCashSummary';
import '../customers/AbonoModal.css';
import './AuditModal.css';

// Configuración de validación
const AUDIT_CONFIG = {
  MIN_COMENTARIO_LENGTH: 10, // Mínimo de caracteres para comentario de diferencia
  MAX_DIFERENCIA_PERCENTUAL: 0.05, // 5% de tolerancia antes de requerir explicación detallada
  SHOW_WARNING_ON_DIFERENCIA: true
};

export default function AuditModal({ show, onClose, onConfirmAudit, caja, calcularTeorico, isProcessing = false }) {
  const [montoFisicoTotal, setMontoFisicoTotal] = useState('');
  const [countMode, setCountMode] = useState('manual');
  const [denominationCounts, setDenominationCounts] = useState({});
  const [montoFondoSiguienteTurno, setMontoFondoSiguienteTurno] = useState('');
  const [teorico, setTeorico] = useState(null);
  const [expectedCashStatus, setExpectedCashStatus] = useState('unavailable');
  const [reviewedExpectedSnapshot, setReviewedExpectedSnapshot] = useState(null);
  const [comentarios, setComentarios] = useState('');
  const [step, setStep] = useState(1);
  const [showWarning, setShowWarning] = useState(false);
  const hasPhysicalCount = montoFisicoTotal !== '' && montoFisicoTotal !== null && montoFisicoTotal !== undefined;
  const requestClose = useConfirmDiscard({
    hasChanges:
      hasPhysicalCount ||
      montoFondoSiguienteTurno.length > 0 ||
      comentarios.length > 0,
    onClose,
    isDisabled: isProcessing
  });

  useEffect(() => {
    if (!show) return undefined;
    setTeorico(null);
    setExpectedCashStatus('loading');
    setMontoFisicoTotal('');
    setCountMode('manual');
    setDenominationCounts({});
    setMontoFondoSiguienteTurno('');
    setComentarios('');
    setStep(1);
    setShowWarning(false);
    setReviewedExpectedSnapshot(null);
    return undefined;
  }, [show, caja?.id]);

  useEffect(() => {
    if (!show) return undefined;
    let active = true;
    setExpectedCashStatus('loading');

    Promise.resolve().then(() => calcularTeorico?.(true))
      .then((value) => {
        if (!active) return;
        if (value === null || value === undefined || value === '') {
          const snapshot = resolveExpectedCashAmount({
            expected_cash_total: caja?.expected_cash_total,
            total_teorico_cloud: caja?.total_teorico_cloud,
            expectedCashStatus: caja?.expectedCashStatus
          });
          setTeorico(null);
          setExpectedCashStatus(snapshot.status === 'conflicting' ? 'conflicting' : 'unavailable');
          return;
        }
        try {
          const amount = Money.init(value);
          setTeorico(Money.toExactString(amount));
          setExpectedCashStatus('available');
        } catch {
          setTeorico(null);
          setExpectedCashStatus('unavailable');
        }
      })
      .catch(() => {
        if (active) {
          setTeorico(null);
          setExpectedCashStatus('unavailable');
        }
      });

    return () => { active = false; };
  }, [show, caja?.id, caja?.expected_cash_total, caja?.total_teorico_cloud, caja?.expectedCashStatus, calcularTeorico]);

  const hasExpectedCash = teorico !== null && teorico !== undefined && teorico !== '';
  const expectedCashVerified = expectedCashStatus === 'available' && hasExpectedCash;
  const expectedSnapshotKey = expectedCashVerified ? `available:${teorico}` : expectedCashStatus;

  useEffect(() => {
    if (!show || step !== 2 || expectedCashStatus === 'loading') return;
    if (expectedCashStatus !== 'available' || reviewedExpectedSnapshot !== expectedSnapshotKey) {
      setStep(1);
      setShowWarning(false);
    }
  }, [show, step, expectedCashStatus, expectedSnapshotKey, reviewedExpectedSnapshot]);

  useEffect(() => {
    if (!show || isProcessing) return;

    const handleEscape = (event) => {
      if (event.key === 'Escape') requestClose();
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [show, isProcessing, requestClose]);

  const fisicoSafe = Money.init(montoFisicoTotal || 0);
  const fondoSiguienteTurnoSafe = Money.init(montoFondoSiguienteTurno || 0);
  const teoricoSafe = expectedCashVerified ? Money.init(teorico) : null;

  const diferenciaSafe = hasPhysicalCount && teoricoSafe ? Money.subtract(fisicoSafe, teoricoSafe) : null;
  const diferenciaAbsoluta = diferenciaSafe?.abs() || Money.init(0);
  const hayDiferencia = Boolean(diferenciaSafe && !diferenciaSafe.eq(0));
  
  // Calcular diferencia porcentual relativa al teórico
  const diferenciaPercentual = teoricoSafe?.gt(0)
    ? Money.divide(diferenciaAbsoluta, teoricoSafe)
    : null;
  
  const hayDiferenciaPercentual = Boolean(diferenciaPercentual?.gt(0));
  const hayDiferenciaSignificativa = Boolean(diferenciaSafe && diferenciaAbsoluta.gt(0.5));
  const hayDiferenciaMayor = Boolean(diferenciaPercentual?.gt(AUDIT_CONFIG.MAX_DIFERENCIA_PERCENTUAL));
  const fondoMayorQueFisico = hasPhysicalCount && fondoSiguienteTurnoSafe.gt(fisicoSafe);
  const comentarioValido = comentarios.trim().length >= AUDIT_CONFIG.MIN_COMENTARIO_LENGTH;
  const responsibleName = caja?.responsable_apertura
    || caja?.responsibleName
    || caja?.responsible_name
    || 'Responsable no disponible';
  const stationName = getCashSessionStationLabel(caja);
  const expectedCashMessage = expectedCashStatus === 'loading'
    ? 'Consultando el efectivo esperado…'
    : expectedCashStatus === 'conflicting'
      ? 'Los importes de esta sesión son contradictorios. El cuadre no está disponible.'
      : expectedCashStatus === 'unavailable'
        ? 'Efectivo esperado no disponible. Verifica la conexión de Caja antes de continuar.'
        : caja?.cloudCash || caja?.expected_cash_total !== undefined
          ? 'Efectivo esperado recibido de Cloud.'
          : 'Importe calculado con datos locales.';

  const handleNext = () => {
    if (isProcessing || !hasPhysicalCount || !expectedCashVerified) return;
    
    // Validación adicional antes de avanzar
    if (hayDiferenciaMayor && !showWarning) {
      setShowWarning(true);
      return; // Pausar para que el usuario pueda ver la advertencia antes de avanzar
    }
    setReviewedExpectedSnapshot(expectedSnapshotKey);
    setStep(2);
  };

  const handleBack = () => {
    setShowWarning(false);
    setStep(1);
  };

  const handleSubmit = () => {
    if (isProcessing || !hasPhysicalCount || !expectedCashVerified
      || reviewedExpectedSnapshot !== expectedSnapshotKey) return;

    // Validación final estricta
    if (hayDiferenciaSignificativa && !comentarioValido) {
      return; // No permitir envío sin comentario válido
    }

    onConfirmAudit(
      Money.toExactString(fisicoSafe),
      Money.toExactString(fondoSiguienteTurnoSafe),
      comentarios.trim()
    );
  };

  if (!show) return null;

  return (
    <div className="ui-modal ui-modal--top audit-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="audit-modal-title">
      <div className="ui-modal__content ui-modal__content--md audit-modal">
        <h2 id="audit-modal-title" className="ui-modal__title modal-title">Corte de caja</h2>
        <dl className="audit-modal__context">
          <div><dt>Responsable</dt><dd>{responsibleName}</dd></div>
          <div><dt>Estación</dt><dd>{stationName}</dd></div>
        </dl>

        {step === 1 ? (
          <>
            <p className="ui-modal__subtitle audit-modal__intro">
              Ingresa el efectivo físico total y el fondo que se dejará para el siguiente turno.
              <br />
              <small>El sistema verificará automáticamente el cuadre con el total teórico.</small>
            </p>
            <p className="audit-modal__cash-source" role="status">{expectedCashMessage}</p>

            <CashDenominationCounter
              value={montoFisicoTotal}
              onChange={(value) => {
                setMontoFisicoTotal(value ?? '');
                setShowWarning(false);
              }}
              expectedAmount={teoricoSafe}
              inputId="audit-physical-total"
              manualLabel="Monto físico total ($) · efectivo real en caja"
              autoFocus
              disabled={isProcessing}
              resetKey={show}
              mode={countMode}
              onModeChange={setCountMode}
              counts={denominationCounts}
              onCountsChange={setDenominationCounts}
            />

            <div className="form-group audit-modal__next-shift-fund">
              <label className="form-label" htmlFor="audit-next-shift-fund">
                Fondo declarado para el siguiente turno (MXN)
              </label>
              <p id="audit-next-shift-fund-help" className="audit-modal__field-help">
                Referencia para la próxima apertura.
              </p>
              <div className="audit-modal__money-input">
                <span aria-hidden="true">$</span>
                <input
                  id="audit-next-shift-fund"
                  type="number"
                  className="form-input audit-modal__money-input-control"
                  value={montoFondoSiguienteTurno}
                  onChange={(e) => setMontoFondoSiguienteTurno(e.target.value)}
                  step="0.01"
                  min="0"
                  disabled={isProcessing}
                  placeholder="Importe explícito"
                  aria-describedby={`audit-next-shift-fund-help audit-next-shift-fund-guidance${montoFondoSiguienteTurno && fondoMayorQueFisico ? ' audit-next-shift-fund-error' : ''}`}
                  aria-invalid={Boolean(montoFondoSiguienteTurno && fondoMayorQueFisico)}
                />
              </div>
              <small id="audit-next-shift-fund-guidance" className="audit-modal__field-help">
                El siguiente responsable contará y confirmará el efectivo recibido. Escribe 0 si no dejas fondo.
              </small>
              {montoFondoSiguienteTurno && fondoMayorQueFisico && (
                <small id="audit-next-shift-fund-error" className="audit-modal__field-error" role="alert">
                  El fondo siguiente no puede ser mayor al monto físico total.
                </small>
              )}
            </div>

            {showWarning && hayDiferenciaMayor && (
              <div 
                style={{ 
                  padding: '12px', 
                  backgroundColor: '#FEF3C7', 
                  borderLeft: '4px solid #F59E0B',
                  borderRadius: '4px',
                  marginBottom: '15px'
                }}
              >
                <strong style={{ color: '#92400E' }}>⚠️ Diferencia Significativa Detectada</strong>
                <p style={{ margin: '8px 0 0 0', color: '#78350F', fontSize: '0.9rem' }}>
                  La diferencia supera el {Math.round(AUDIT_CONFIG.MAX_DIFERENCIA_PERCENTUAL * 100)}% del total teórico.
                  Se requerirá un comentario detallado en el siguiente paso.
                </p>
              </div>
            )}

            <div className="ui-modal__actions audit-modal__actions">
              <button type="button" className="ui-button ui-button--ghost btn btn-cancel" onClick={requestClose} disabled={isProcessing}>Cancelar</button>
              <button
                type="button"
                className="ui-button ui-button--primary btn btn-save"
                onClick={handleNext}
                disabled={
                  isProcessing ||
                  !expectedCashVerified ||
                  !hasPhysicalCount ||
                  !montoFondoSiguienteTurno ||
                  fisicoSafe.lt(0) ||
                  fondoSiguienteTurnoSafe.lt(0) ||
                  fondoMayorQueFisico
                }
              >
                Verificar Cuadre →
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ textAlign: 'center', marginBottom: '20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '15px', marginBottom: '20px' }}>
                <div style={{ padding: '12px', backgroundColor: '#F3F4F6', borderRadius: '8px' }}>
                  <p style={{ fontSize: '0.85rem', color: 'var(--text-light)', margin: '0 0 5px 0' }}>Total Teórico</p>
                  <div style={{ fontSize: '1.1rem', fontWeight: 'bold' }}>
                    {teoricoSafe ? `$${Money.toNumber(teoricoSafe).toFixed(2)}` : 'No disponible'}
                  </div>
                </div>
                
                <div style={{ padding: '12px', backgroundColor: '#DBEAFE', borderRadius: '8px' }}>
                  <p style={{ fontSize: '0.85rem', color: '#1E40AF', margin: '0 0 5px 0' }}>Total Físico</p>
                  <div style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#1E40AF' }}>
                    ${Money.toNumber(fisicoSafe).toFixed(2)}
                  </div>
                </div>
              </div>

              <p style={{ marginBottom: '5px', fontSize: '0.9rem', color: 'var(--text-light)' }}>
                Fondo para siguiente turno:
              </p>
              <div style={{ fontSize: '1.3rem', fontWeight: 'bold', color: 'var(--text-dark)', marginBottom: '20px' }}>
                ${Money.toNumber(fondoSiguienteTurnoSafe).toFixed(2)}
              </div>

              <div
                style={{
                  padding: '20px',
                  borderRadius: '12px',
                  backgroundColor: !diferenciaSafe ? '#F3F4F6' : hayDiferenciaSignificativa ? '#FEF2F2' : hayDiferencia ? '#FEF3C7' : '#ECFDF5',
                  border: `2px solid ${!diferenciaSafe ? '#D1D5DB' : hayDiferenciaSignificativa ? '#FCA5A5' : hayDiferencia ? '#FCD34D' : '#6EE7B7'}`,
                  marginBottom: '20px'
                }}
              >
                <div style={{ fontSize: '0.9rem', color: !diferenciaSafe ? '#6B7280' : hayDiferenciaSignificativa ? '#991B1B' : hayDiferencia ? '#92400E' : '#065F46', marginBottom: '8px' }}>
                  {!diferenciaSafe ? 'DIFERENCIA NO DISPONIBLE' : hayDiferencia ? '⚠️ DIFERENCIA DETECTADA' : '✓ CAJA CUADRADA'}
                </div>
                <div 
                  style={{ 
                    fontSize: '1.8rem', 
                    fontWeight: 'bold',
                    color: !diferenciaSafe ? '#6B7280' : hayDiferenciaSignificativa ? '#DC2626' : hayDiferencia ? '#92400E' : '#059669'
                  }}
                >
                  {diferenciaSafe
                    ? `${diferenciaSafe.gt(0) ? '+' : diferenciaSafe.lt(0) ? '−' : ''}$${Money.toNumber(diferenciaAbsoluta).toFixed(2)}`
                    : 'No disponible'}
                </div>
                {hayDiferenciaPercentual && (
                  <div style={{ fontSize: '0.85rem', color: '#7F1D1D', marginTop: '5px' }}>
                    ({(Money.toNumber(diferenciaPercentual) * 100).toFixed(2)}% del teórico)
                  </div>
                )}
              </div>
            </div>

            {hayDiferenciaSignificativa && (
              <div className="form-group">
                <label className="form-label" htmlFor="audit-difference-comment">
                  <span style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Comentario de Diferencia (Requerido)</span>
                    <span style={{ color: 'var(--text-light)', fontSize: '0.85rem' }}>
                      Mínimo {AUDIT_CONFIG.MIN_COMENTARIO_LENGTH} caracteres
                    </span>
                  </span>
                </label>
                <textarea
                  id="audit-difference-comment"
                  className="form-textarea"
                  placeholder="Describe la causa de la diferencia (ej: 'Diferencia por cambio mal dado en venta #123, ya notificado al cajero')"
                  value={comentarios}
                  onChange={(e) => setComentarios(e.target.value)}
                  disabled={isProcessing}
                  rows={4}
                  style={{ 
                    borderColor: !comentarioValido && comentarios.length > 0 ? 'var(--error-color)' : undefined,
                    backgroundColor: !comentarioValido && comentarios.length > 0 ? '#FEF2F2' : undefined
                  }}
                />
                {!comentarioValido && comentarios.length > 0 && (
                  <small style={{ color: 'var(--error-color)' }}>
                    El comentario debe tener al menos {AUDIT_CONFIG.MIN_COMENTARIO_LENGTH} caracteres.
                  </small>
                )}
              </div>
            )}

            {hayDiferenciaSignificativa && !hayDiferenciaMayor && (
              <div 
                style={{ 
                  padding: '10px', 
                  backgroundColor: '#FEF3C7', 
                  borderRadius: '6px', 
                  marginBottom: '15px',
                  fontSize: '0.9rem',
                  color: '#92400E'
                }}
              >
                ℹ️ La diferencia es menor al {Math.round(AUDIT_CONFIG.MAX_DIFERENCIA_PERCENTUAL * 100)}%. 
                Puede ser por redondeo o centavos sueltos.
              </div>
            )}

            <div style={{ marginTop: '20px', display: 'flex', gap: '10px' }}>
              <button type="button" className="btn btn-cancel" onClick={handleBack} disabled={isProcessing}>← Volver</button>
              <button
                type="button"
                className="btn btn-process"
                onClick={handleSubmit}
                disabled={
                  isProcessing || 
                  !expectedCashVerified ||
                  reviewedExpectedSnapshot !== expectedSnapshotKey ||
                  (hayDiferenciaSignificativa && !comentarioValido)
                }
              >
                {isProcessing ? 'Procesando...' : 'Confirmar y Cerrar Caja ✓'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
