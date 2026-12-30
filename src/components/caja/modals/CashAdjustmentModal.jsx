import { useState, useEffect } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Info,
  Scale,
  X
} from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { useConfirmDiscard } from '../../../hooks/useConfirmDiscard';
import CashDenominationCounter from './CashDenominationCounter';

const CashAdjustmentModal = ({
  show,
  onClose,
  onConfirm,
  totalTeorico,
  isDisabled = false,
  operationMessage = '',
  operationMessageType = 'error',
  onReviewFinancialStatus = null,
  onRetryCashVerification = null
}) => {
  const [montoFisicoReal, setMontoFisicoReal] = useState('');
  const [comentario, setComentario] = useState('');
  const [mostrarConfirmacionCero, setMostrarConfirmacionCero] = useState(false);
  const hasPhysicalCount = montoFisicoReal !== '' && montoFisicoReal !== null && montoFisicoReal !== undefined;
  const requestClose = useConfirmDiscard({
    hasChanges: hasPhysicalCount || comentario.length > 0,
    onClose,
    isDisabled
  });

  useEffect(() => {
    if (!show || isDisabled) return;

    const handleEsc = (event) => {
      if (event.key === 'Escape') requestClose();
    };

    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [show, requestClose, isDisabled]);

  useEffect(() => {
    if (show) {
      setMontoFisicoReal('');
      setComentario('');
      setMostrarConfirmacionCero(false);
    }
  }, [show]);

  if (!show) return null;

  const hasExpectedTotal = totalTeorico !== null && totalTeorico !== undefined && totalTeorico !== '';
  const teoricoSafe = hasExpectedTotal ? Money.init(totalTeorico) : null;
  const fisicoSafe = Money.init(montoFisicoReal || 0);
  const diferenciaSafe = hasPhysicalCount && teoricoSafe ? Money.subtract(fisicoSafe, teoricoSafe) : null;
  const comentarioLimpio = comentario.trim();
  const diferenciaEsPositiva = Boolean(diferenciaSafe?.gt(0));
  const diferenciaEsNegativa = Boolean(diferenciaSafe?.lt(0));
  const noHayDiferencia = hasPhysicalCount && Boolean(teoricoSafe) && !diferenciaEsPositiva && !diferenciaEsNegativa;
  const puedeEnviar = hasExpectedTotal
    && hasPhysicalCount
    && fisicoSafe.gte(0)
    && (noHayDiferencia || comentarioLimpio.length > 0);
  const differenceTone = diferenciaEsPositiva
    ? 'positive'
    : diferenciaEsNegativa
      ? 'negative'
      : 'neutral';

  const handleSubmit = (event) => {
    event.preventDefault();
    if (isDisabled || !hasExpectedTotal || !hasPhysicalCount) return;

    if (noHayDiferencia && !mostrarConfirmacionCero) {
      setMostrarConfirmacionCero(true);
      return;
    }

    onConfirm(Money.toExactString(fisicoSafe), comentarioLimpio);
  };

  return (
    <div
      className="modal caja-modal caja-modal--adjustment"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title-ajuste"
    >
      <div className="modal-content caja-modal__content caja-modal__content--medium">
        <header className="caja-modal__header">
          <span className="caja-modal__header-icon" aria-hidden="true">
            <Scale size={22} />
          </span>
          <div className="caja-modal__heading">
            <p>Conciliación auditable</p>
            <h2 id="modal-title-ajuste">Ajuste de caja</h2>
          </div>
          <button
            type="button"
            className="caja-modal__close"
            onClick={requestClose}
            disabled={isDisabled}
            aria-label="Cerrar modal"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        <div className="caja-modal__body">
          <p className="caja-modal__intro">
            Compara el efectivo físico contra el total teórico. El comentario se guarda únicamente cuando hay un ajuste.
          </p>
          {operationMessage && (
            <div className="caja-modal__notice caja-modal__notice--warning" role={['pending', 'refresh'].includes(operationMessageType) ? 'alert' : 'status'}>
              <Info size={18} aria-hidden="true" />
              <div>
                <p>{operationMessage}</p>
                {operationMessageType === 'pending' && onReviewFinancialStatus && (
                  <button type="button" className="ui-button ui-button--secondary" onClick={onReviewFinancialStatus}>
                    Revisar diagnóstico financiero
                  </button>
                )}
                {operationMessageType === 'refresh' && onRetryCashVerification && (
                  <button type="button" className="ui-button ui-button--secondary" onClick={onRetryCashVerification}>
                    Reintentar verificación de Caja
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="caja-modal__reference">
            <span>Total teórico actual</span>
            <strong>{teoricoSafe ? formatCurrencyMXN(Money.toNumber(teoricoSafe)) : 'No disponible'}</strong>
          </div>
          {!hasExpectedTotal && (
            <p className="caja-modal__notice caja-modal__notice--warning" role="status">
              No hay un efectivo esperado verificable. Revisa la sincronización de Caja antes de registrar un ajuste.
            </p>
          )}

          <form onSubmit={handleSubmit}>
            <CashDenominationCounter
              value={montoFisicoReal}
              onChange={(value) => {
                setMontoFisicoReal(value ?? '');
                setMostrarConfirmacionCero(false);
              }}
              expectedAmount={teoricoSafe}
              inputId="monto-fisico-real-input"
              manualLabel="Monto físico real"
              required
              autoFocus
              disabled={isDisabled}
              resetKey={show}
              showDifference={false}
            />

            <div className="caja-modal__field">
              <label htmlFor="ajuste-comentario-input">
                Comentario
                <span>{noHayDiferencia ? 'Se guarda con un ajuste' : 'Obligatorio'}</span>
              </label>
              <textarea
                id="ajuste-comentario-input"
                value={comentario}
                onChange={(event) => setComentario(event.target.value)}
                placeholder="Ej. Corrección por cambio mal dado en venta #123"
                required={!noHayDiferencia}
                disabled={isDisabled}
                rows={3}
              />
            </div>

            <div className={`caja-modal__difference caja-modal__difference--${differenceTone}`}>
              <div>
                <span>Diferencia calculada</span>
                <strong>
                  {hasPhysicalCount
                    ? diferenciaSafe
                      ? `${diferenciaEsPositiva ? 'Sobrante' : diferenciaEsNegativa ? 'Faltante' : 'Caja cuadrada'} · ${formatCurrencyMXN(Money.toNumber(diferenciaSafe.abs()))}`
                      : 'No disponible'
                    : 'Pendiente de conteo'}
                </strong>
              </div>
              <p>
                {!hasExpectedTotal && <span>No se puede calcular la diferencia sin un efectivo esperado verificable.</span>}
                {hasExpectedTotal && !hasPhysicalCount && <span>Captura el efectivo físico para calcular la diferencia.</span>}
                {diferenciaEsPositiva && (
                  <><ArrowDownToLine size={17} aria-hidden="true" /> Se registrará como ajuste de entrada.</>
                )}
                {diferenciaEsNegativa && (
                  <><ArrowUpFromLine size={17} aria-hidden="true" /> Se registrará como ajuste de salida.</>
                )}
                {noHayDiferencia && (
                  <><CheckCircle2 size={17} aria-hidden="true" /> No se generará movimiento ni se guardará el comentario.</>
                )}
              </p>
            </div>

            {mostrarConfirmacionCero && (
              <div className="caja-modal__confirmation">
                <div className="caja-modal__notice caja-modal__notice--warning">
                  <Info size={18} aria-hidden="true" />
                  <div>
                    <strong>Confirmar conteo sin ajuste</strong>
                    <p>
                      El monto físico coincide con el teórico. No se generará movimiento y el comentario no se guardará.
                    </p>
                  </div>
                </div>
                <div className="caja-modal__confirmation-actions">
                  <button
                    type="button"
                    className="caja-modal__button caja-modal__button--secondary"
                    onClick={() => setMostrarConfirmacionCero(false)}
                    disabled={isDisabled}
                  >
                    Volver
                  </button>
                  <button
                    type="submit"
                    className="caja-modal__button caja-modal__button--primary"
                    disabled={isDisabled}
                  >
                    Confirmar
                  </button>
                </div>
              </div>
            )}

            <footer className="caja-modal__actions">
              <button type="button" className="caja-modal__button caja-modal__button--secondary" onClick={requestClose} disabled={isDisabled}>
                Cancelar
              </button>
              <button
                type="submit"
                className="caja-modal__button caja-modal__button--primary"
                disabled={isDisabled || !puedeEnviar}
              >
                <Scale size={18} aria-hidden="true" />
                {noHayDiferencia ? 'Confirmar conteo' : 'Registrar ajuste'}
              </button>
            </footer>
          </form>
        </div>
      </div>
    </div>
  );
};

export default CashAdjustmentModal;
