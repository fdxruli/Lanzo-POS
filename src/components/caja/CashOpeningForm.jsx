import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BadgeCheck, Lock, UserRound } from 'lucide-react';
import { Money } from '../../utils/moneyMath';
import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';

export default function CashOpeningForm({
  suggestedAmount = '0',
  onConfirm,
  onCancel,
  submitLabel = 'Abrir caja',
  cancelLabel = 'Cancelar',
  origin = 'manual',
  hasSuggestedAmount = true,
  referenceLabel = 'Fondo sugerido por el cierre anterior',
  responsibleName = '',
  lockResponsible = false,
  readOnly = false,
  requirePhysicalCount = false
}) {
  const normalizedSuggestion = Money.toExactString(Money.init(suggestedAmount || 0));
  const [montoInicial, setMontoInicial] = useState(normalizedSuggestion);
  const [montoContado, setMontoContado] = useState(requirePhysicalCount ? '' : normalizedSuggestion);
  const [responsable, setResponsable] = useState(responsibleName || '');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    setMontoInicial(normalizedSuggestion);
    setMontoContado(requirePhysicalCount ? '' : normalizedSuggestion);
    setError('');
  }, [normalizedSuggestion, requirePhysicalCount]);

  useEffect(() => {
    if (responsibleName) {
      setResponsable(responsibleName);
    }
  }, [responsibleName]);

  const amountsMatch = useMemo(() => {
    try {
      return montoContado !== '' && Money.init(montoInicial || 0).eq(Money.init(montoContado));
    } catch {
      return false;
    }
  }, [montoContado, montoInicial]);

  const openingDifference = useMemo(() => {
    try {
      return Money.subtract(montoContado || 0, normalizedSuggestion);
    } catch {
      return Money.init(0);
    }
  }, [montoContado, normalizedSuggestion]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submittingRef.current) return;
    setError('');

    if (readOnly) {
      setError('Caja cloud requiere conexión para abrir turno.');
      return;
    }

    if (!responsable.trim()) {
      setError('Escribe el nombre del empleado responsable.');
      return;
    }

    if (requirePhysicalCount && montoContado === '') {
      setError('Cuenta el efectivo físico recibido antes de abrir el turno.');
      return;
    }

    if (!amountsMatch) {
      setError('El fondo confirmado debe coincidir con el efectivo contado.');
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      const success = await onConfirm({
        montoInicial,
        montoContado,
        responsable: responsable.trim(),
        origen: origin
      });

      if (success?.staleAttempt || success?.ignored) {
        setError(success.message || 'El intento de cobro cambió. Verifica el pedido activo.');
      } else if (success?.cashOpened === true || success?.success === false || success === false) {
        setError(success?.message || 'No se pudo abrir la caja. Revisa los datos e intenta de nuevo.');
      }
    } catch (submitError) {
      setError(submitError?.message || 'No se pudo abrir la caja.');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <form className="cash-opening-form" onSubmit={handleSubmit}>
      {hasSuggestedAmount ? (
        <div className="cash-opening-reference">
          <span>{referenceLabel}</span>
          <strong>{formatCurrencyMXN(Money.toNumber(normalizedSuggestion))}</strong>
        </div>
      ) : (
        <p className="cash-opening-notice cash-opening-notice--warning">
          Cuenta el efectivo físico que recibes y confirma el fondo de apertura.
        </p>
      )}

      <div className="cash-opening-fields">
        <label>
          <span>Empleado responsable</span>
          <div className="cash-opening-input">
            {lockResponsible ? <Lock size={18} aria-hidden="true" /> : <UserRound size={18} aria-hidden="true" />}
            <input
              type="text"
              value={responsable}
              onChange={(event) => setResponsable(event.target.value)}
              placeholder="Nombre del operador"
              autoComplete="name"
              maxLength={100}
              disabled={isSubmitting || lockResponsible || readOnly}
              required
              autoFocus={!lockResponsible}
            />
          </div>
          {lockResponsible && (
            <small className="cash-opening-helper">Responsable asignado automáticamente por el usuario staff.</small>
          )}
        </label>

        <label>
          <span>Fondo confirmado</span>
          <div className="cash-opening-input cash-opening-input--money">
            <span>$</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={montoInicial}
              onChange={(event) => setMontoInicial(event.target.value)}
              disabled={isSubmitting || readOnly}
              required
            />
          </div>
        </label>

        <label>
          <span>Efectivo contado</span>
          <div className="cash-opening-input cash-opening-input--money">
            <span>$</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={montoContado}
              onChange={(event) => setMontoContado(event.target.value)}
              disabled={isSubmitting || readOnly}
              required
            />
          </div>
        </label>
      </div>

      {!amountsMatch && (
        <div className="cash-opening-notice cash-opening-notice--warning">
          <AlertTriangle size={18} aria-hidden="true" />
          <p>Ajusta el fondo confirmado para que coincida con el conteo físico.</p>
        </div>
      )}

      {hasSuggestedAmount && amountsMatch && !Money.init(openingDifference).eq(0) && (
        <div className="cash-opening-notice">
          <BadgeCheck size={18} aria-hidden="true" />
          <p>
            Se registrará una diferencia de apertura de
            {' '}{formatCurrencyMXN(Money.toNumber(openingDifference))} contra el fondo de referencia.
          </p>
        </div>
      )}

      {readOnly && (
        <div className="cash-opening-notice cash-opening-notice--warning">
          <AlertTriangle size={18} aria-hidden="true" />
          <p>Caja cloud requiere internet para abrir turno. Puedes consultar el último estado cacheado.</p>
        </div>
      )}

      {error && <p className="cash-opening-error" role="alert">{error}</p>}

      <div className="cash-opening-actions">
        {onCancel && (
          <button
            type="button"
            className="btn caja-modal__button caja-modal__button--secondary"
            onClick={onCancel}
            disabled={isSubmitting}
          >
            {cancelLabel}
          </button>
        )}
        <button
          type="submit"
          className="btn caja-modal__button caja-modal__button--positive"
          disabled={isSubmitting || !amountsMatch || readOnly}
        >
          {isSubmitting ? 'Abriendo...' : submitLabel}
        </button>
      </div>
    </form>
  );
}
