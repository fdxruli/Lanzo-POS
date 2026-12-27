import { useEffect, useMemo, useRef, useState } from 'react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import './CashDenominationCounter.css';

const DENOMINATION_GROUPS = [
  {
    id: 'bills',
    title: 'Billetes',
    subtotalLabel: 'Subtotal billetes',
    denominations: [
      { id: 'bill-1000', label: 'Billete de $1,000', value: '1000' },
      { id: 'bill-500', label: 'Billete de $500', value: '500' },
      { id: 'bill-200', label: 'Billete de $200', value: '200' },
      { id: 'bill-100', label: 'Billete de $100', value: '100' },
      { id: 'bill-50', label: 'Billete de $50', value: '50' },
      { id: 'bill-20', label: 'Billete de $20', value: '20' }
    ]
  },
  {
    id: 'coins',
    title: 'Monedas',
    subtotalLabel: 'Subtotal monedas',
    denominations: [
      { id: 'coin-20', label: 'Moneda de $20', value: '20' },
      { id: 'coin-10', label: 'Moneda de $10', value: '10' },
      { id: 'coin-5', label: 'Moneda de $5', value: '5' },
      { id: 'coin-2', label: 'Moneda de $2', value: '2' },
      { id: 'coin-1', label: 'Moneda de $1', value: '1' }
    ]
  },
  {
    id: 'centavos',
    title: 'Centavos',
    subtotalLabel: 'Subtotal centavos',
    denominations: [
      { id: 'coin-050', label: 'Moneda de 50 centavos', value: '0.50' },
      { id: 'coin-020', label: 'Moneda de 20 centavos', value: '0.20' },
      { id: 'coin-010', label: 'Moneda de 10 centavos', value: '0.10' },
      { id: 'coin-005', label: 'Moneda de 5 centavos', value: '0.05' }
    ]
  }
];

const formatMoney = (amount) => formatCurrencyMXN(Money.toNumber(amount), 'Dato no disponible');

const calculateGroupTotal = (group, counts) => group.denominations.reduce(
  (subtotal, denomination) => Money.add(
    subtotal,
    Money.multiply(denomination.value, counts[denomination.id] || '0')
  ),
  Money.init(0)
);

const calculateTotal = (counts) => DENOMINATION_GROUPS.reduce(
  (total, group) => Money.add(total, calculateGroupTotal(group, counts)),
  Money.init(0)
);

const CashDenominationCounter = ({
  value,
  onChange,
  expectedAmount = null,
  inputId,
  manualLabel = 'Efectivo contado',
  required = false,
  disabled = false,
  autoFocus = false,
  resetKey,
  showDifference = true,
  mode: controlledMode,
  onModeChange,
  counts: controlledCounts,
  onCountsChange
}) => {
  const [localMode, setLocalMode] = useState('manual');
  const [localCounts, setLocalCounts] = useState({});
  const [assistedZeroConfirmed, setAssistedZeroConfirmed] = useState(false);
  const mode = controlledMode ?? localMode;
  const counts = controlledCounts ?? localCounts;
  const updateMode = onModeChange || setLocalMode;
  const updateCounts = onCountsChange || setLocalCounts;
  const manualDraftRef = useRef(value ?? '');
  const resetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (controlledMode === undefined) setLocalMode('manual');
    if (controlledCounts === undefined) setLocalCounts({});
  }, [controlledMode, controlledCounts, resetKey]);

  useEffect(() => {
    if (Object.is(resetKeyRef.current, resetKey)) return;
    resetKeyRef.current = resetKey;
    manualDraftRef.current = '';
    setAssistedZeroConfirmed(false);
  }, [resetKey]);

  const total = useMemo(() => calculateTotal(counts), [counts]);
  const hasExpectedAmount = expectedAmount !== null && expectedAmount !== undefined && expectedAmount !== '';
  const expected = useMemo(() => (hasExpectedAmount ? Money.init(expectedAmount) : null), [expectedAmount, hasExpectedAmount]);
  const hasDenominationCount = useMemo(
    () => Object.values(counts || {}).some((count) => count !== '' && count !== null && count !== undefined),
    [counts]
  );
  const hasAssistedCount = hasDenominationCount || assistedZeroConfirmed;
  const assistedValue = hasDenominationCount ? Money.toExactString(total) : '0';
  const difference = useMemo(
    () => (hasAssistedCount && expected ? Money.subtract(total, expected) : null),
    [hasAssistedCount, total, expected]
  );

  const handleCountChange = (denominationId, nextValue) => {
    if (nextValue !== '' && !/^\d+$/.test(nextValue)) return;

    const nextCounts = { ...counts, [denominationId]: nextValue };
    setAssistedZeroConfirmed(false);
    updateCounts(nextCounts);
    const hasNextCount = Object.values(nextCounts).some(
      (count) => count !== '' && count !== null && count !== undefined
    );
    onChange(hasNextCount ? Money.toExactString(calculateTotal(nextCounts)) : null);
  };

  const selectMode = (nextMode) => {
    if (nextMode === mode) return;
    updateMode(nextMode);
    if (nextMode === 'assisted') {
      onChange(hasDenominationCount || assistedZeroConfirmed ? assistedValue : null);
    } else {
      onChange(manualDraftRef.current);
    }
  };

  const confirmNoPhysicalCash = () => {
    setAssistedZeroConfirmed(true);
    updateCounts({});
    onChange('0');
  };

  return (
    <div className="cash-count">
      <fieldset className="cash-count__mode" disabled={disabled}>
        <legend>Forma de conteo</legend>
        <label className={`cash-count__mode-option${mode === 'manual' ? ' is-active' : ''}`}>
          <input
            type="radio"
            name={`${inputId}-mode`}
            value="manual"
            checked={mode === 'manual'}
            onChange={() => selectMode('manual')}
          />
          <span>Total manual</span>
        </label>
        <label className={`cash-count__mode-option${mode === 'assisted' ? ' is-active' : ''}`}>
          <input
            type="radio"
            name={`${inputId}-mode`}
            value="assisted"
            checked={mode === 'assisted'}
            onChange={() => selectMode('assisted')}
          />
          <span>Conteo por denominaciones</span>
        </label>
      </fieldset>

      {mode === 'manual' ? (
        <div className="cash-count__manual">
          <label htmlFor={inputId}>{manualLabel}</label>
          <div className="cash-count__manual-input">
            <span aria-hidden="true">$</span>
            <input
              id={inputId}
              className="cash-count__manual-input-control"
              type="number"
              value={value ?? ''}
              onChange={(event) => {
                manualDraftRef.current = event.target.value;
                onChange(event.target.value);
              }}
              step="0.01"
              min="0"
              required={required}
              autoFocus={autoFocus}
              disabled={disabled}
              placeholder="Ingresa el importe contado"
              inputMode="decimal"
            />
          </div>
        </div>
      ) : (
        <div className="cash-count__assisted">
          {DENOMINATION_GROUPS.map((group) => {
            const groupTotal = calculateGroupTotal(group, counts);
            const visibleDenominations = group.id === 'centavos'
              ? group.denominations.slice(0, 1)
              : group.denominations;
            const smallerCentavoDenominations = group.id === 'centavos'
              ? group.denominations.slice(1)
              : [];
            const renderDenominations = (denominations) => denominations.map((denomination) => {
              const subtotal = Money.multiply(denomination.value, counts[denomination.id] || '0');
              const countInputId = `${inputId}-${denomination.id}`;
              return (
                <div className="cash-count__denomination" key={denomination.id}>
                  <label htmlFor={countInputId}>{denomination.label}</label>
                  <div className="cash-count__quantity">
                    <input
                      id={countInputId}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      value={counts[denomination.id] || ''}
                      onChange={(event) => handleCountChange(denomination.id, event.target.value)}
                      aria-label={`Cantidad de piezas: ${denomination.label}`}
                      disabled={disabled}
                    />
                    <span>piezas</span>
                  </div>
                  <small>Subtotal {formatMoney(subtotal)}</small>
                </div>
              );
            });
            return (
              <section className="cash-count__group" key={group.id} aria-labelledby={`${inputId}-${group.id}-title`}>
                <h3 id={`${inputId}-${group.id}-title`}>{group.title}</h3>
                <div className="cash-count__grid">{renderDenominations(visibleDenominations)}</div>
                {smallerCentavoDenominations.length > 0 && (
                  <details className="cash-count__minor-centavos">
                    <summary>Más centavos (20¢, 10¢ y 5¢)</summary>
                    <div className="cash-count__grid">{renderDenominations(smallerCentavoDenominations)}</div>
                  </details>
                )}
                <p className="cash-count__group-total">
                  <span>{group.subtotalLabel}</span>
                  <strong>{formatMoney(groupTotal)}</strong>
                </p>
              </section>
            );
          })}

          <button
            type="button"
            className="cash-count__zero-button"
            onClick={confirmNoPhysicalCash}
            disabled={disabled}
          >
            {hasDenominationCount
              ? 'Borrar el conteo y confirmar $0.00 de efectivo físico'
              : 'Confirmar que no hay efectivo físico'}
          </button>
          <div className={`cash-count__result${showDifference ? '' : ' cash-count__result--single'}`} aria-live="polite" aria-atomic="true">
            <div>
              <span>Total contado</span>
              <strong>{hasAssistedCount ? formatMoney(hasDenominationCount ? total : 0) : 'Pendiente de conteo'}</strong>
            </div>
            {showDifference && (
              <div>
                {difference ? (
                  <>
                    <span>{difference.gt(0) ? 'Sobrante' : difference.lt(0) ? 'Faltante' : 'Caja cuadrada'}</span>
                    <strong>{formatMoney(difference.abs())}</strong>
                  </>
                ) : (
                  <><span>Diferencia</span><strong>No determinada</strong></>
                )}
              </div>
            )}
          </div>
          <p className="cash-count__hint">
            Las cantidades se cuentan en piezas enteras. Los centavos se suman sin redondeo.
            {!hasAssistedCount && ' Captura cantidades o confirma expresamente que no hay efectivo físico.'}
          </p>
        </div>
      )}
    </div>
  );
};

export default CashDenominationCounter;
