import { useEffect, useRef, useState } from 'react';
import { activeIngredientRepository } from '../../../../services/pharmacy/activeIngredientRepository';
import {
  formatCompositionConcentration,
  normalizeActiveIngredientEquivalenceKey
} from '../../../../services/pharmacy/pharmacyComposition';
import {
  getDefaultPharmacyBaseUnit,
  normalizePharmacyBaseUnit,
  normalizePharmacyMeasureUnit,
  PHARMACY_BASE_UNITS,
  PHARMACY_MEASURE_UNITS
} from '../../../../services/pharmacy/pharmacyCatalog';

const newCompositionRow = (ingredient, dosageFormCode = '') => ({
  activeIngredientId: ingredient.id,
  name: ingredient.name,
  amount: '',
  unit: '',
  basisAmount: 1,
  basisUnit: getDefaultPharmacyBaseUnit(dosageFormCode)
});

const legacyChoice = (value) => `legacy:${value}`;
const choiceValue = (value, normalize) => normalize(value) || (value ? legacyChoice(value) : '');

const compareIdentityCandidates = (left, right, nameKey) => {
  const leftKeyMatch = left.nameKey === nameKey ? 1 : 0;
  const rightKeyMatch = right.nameKey === nameKey ? 1 : 0;
  if (leftKeyMatch !== rightKeyMatch) return rightKeyMatch - leftKeyMatch;
  return String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
    || String(left.id).localeCompare(String(right.id));
};

const uniqueIngredientOptions = (rows) => {
  const byIdentity = new Map();
  for (const ingredient of rows) {
    if (!ingredient?.id) continue;
    const nameKey = normalizeActiveIngredientEquivalenceKey(ingredient.name);
    if (!nameKey) continue;
    const existing = byIdentity.get(nameKey);
    if (!existing || compareIdentityCandidates(ingredient, existing, nameKey) < 0) {
      byIdentity.set(nameKey, ingredient);
    }
  }
  return [...byIdentity.values()].sort((left, right) => (
    String(left.name || '').localeCompare(String(right.name || ''), undefined, { sensitivity: 'base' })
  ));
};

function UnitSelect({ id, label, value, options, normalize, onChange, validationError = '' }) {
  const normalizedValue = choiceValue(value, normalize);
  const isLegacy = normalizedValue.startsWith('legacy:');
  const visibleLabel = label.startsWith('Unidad base') ? 'Unidad base' : 'Unidad';
  return <div className="product-form-v2__field pharmacy-composition__unit">
    <label htmlFor={id}>{visibleLabel}</label>
    <select id={id} aria-label={label} value={normalizedValue} aria-invalid={Boolean(validationError)}
      aria-describedby={validationError ? 'product-v2-composition-error' : undefined} onChange={(event) => {
      const selected = event.target.value;
      onChange(selected.startsWith('legacy:') ? value : selected);
    }}>
      <option value="">Selecciona unidad</option>
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      {isLegacy && <option value={normalizedValue}>Anterior: {value} (se conserva)</option>}
    </select>
  </div>;
}

export default function PharmacyCompositionEditor({
  values,
  onCompositionChange,
  onCompositionUpdate,
  validationError = '',
  identity = '',
  contextKey = ''
}) {
  const [ingredients, setIngredients] = useState([]);
  const [loading, setLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [selectedId, setSelectedId] = useState('');
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [savedStatus, setSavedStatus] = useState('');
  const [creatingIngredient, setCreatingIngredient] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const creatingIngredientRef = useRef(false);
  const mounted = useRef(false);
  const requestId = useRef(0);
  const identityRef = useRef(identity);
  const contextRef = useRef(contextKey);
  identityRef.current = identity;
  contextRef.current = contextKey;
  const rows = Array.isArray(values.compositionIngredients) ? values.compositionIngredients : [];

  useEffect(() => {
    mounted.current = true;
    const currentRequest = ++requestId.current;
    const requestedIdentity = identity;
    const requestedContext = contextKey;
    let active = true;
    setIngredients([]);
    setSelectedId('');
    setNewName('');
    setError('');
    setSavedStatus('');
    setAddOpen(false);
    setCreateOpen(false);
    setCatalogError(false);
    setLoading(true);

    activeIngredientRepository.list().then((catalogRows) => {
      if (!active || !mounted.current || currentRequest !== requestId.current
          || identityRef.current !== requestedIdentity || contextRef.current !== requestedContext) return;
      setIngredients(uniqueIngredientOptions(Array.isArray(catalogRows) ? catalogRows : []));
      setCatalogError(false);
      setLoading(false);
    }).catch(() => {
      if (!active || !mounted.current || currentRequest !== requestId.current
          || identityRef.current !== requestedIdentity || contextRef.current !== requestedContext) return;
      setIngredients([]);
      setCatalogError(true);
      setLoading(false);
    });

    return () => {
      active = false;
      mounted.current = false;
      requestId.current += 1;
    };
  }, [identity, contextKey, retryKey]);

  const addIngredient = (ingredient) => {
    const nameKey = normalizeActiveIngredientEquivalenceKey(ingredient?.name);
    if (!ingredient?.id || rows.some((row) => (
      row.activeIngredientId === ingredient.id
      || normalizeActiveIngredientEquivalenceKey(row.name) === nameKey
    ))) {
      setError(ingredient?.id ? 'Este principio activo ya está en la composición.' : 'Selecciona un principio activo.');
      return false;
    }
    onCompositionChange([...rows, newCompositionRow(ingredient, values.dosageFormCode)]);
    setSelectedId('');
    setError('');
    setAddOpen(false);
    setCreateOpen(false);
    return true;
  };

  const addCreatedIngredient = (ingredient) => {
    if (typeof onCompositionUpdate !== 'function') return addIngredient(ingredient);

    const nameKey = normalizeActiveIngredientEquivalenceKey(ingredient?.name);
    onCompositionUpdate((currentValues) => {
      const currentRows = Array.isArray(currentValues.compositionIngredients)
        ? currentValues.compositionIngredients
        : [];
      const alreadyPresent = currentRows.some((row) => (
        row.activeIngredientId === ingredient?.id
        || (nameKey && normalizeActiveIngredientEquivalenceKey(row.name) === nameKey)
      ));
      if (!ingredient?.id || alreadyPresent) return currentValues;

      return {
        ...currentValues,
        compositionIngredients: [
          ...currentRows,
          newCompositionRow(ingredient, currentValues.dosageFormCode)
        ]
      };
    });
    setSelectedId('');
    setError('');
    setAddOpen(false);
    setCreateOpen(false);
    return true;
  };

  const createIngredient = async () => {
    if (creatingIngredientRef.current || loading || catalogError || !newName.trim()) return;
    creatingIngredientRef.current = true;
    setCreatingIngredient(true);
    setError('');
    setSavedStatus('');
    const requestedIdentity = identityRef.current;
    const requestedContext = contextRef.current;
    try {
      const ingredient = await activeIngredientRepository.create(newName);
      const stillCurrent = mounted.current
        && identityRef.current === requestedIdentity
        && contextRef.current === requestedContext;
      if (!stillCurrent) return;
      setIngredients((current) => uniqueIngredientOptions([...current, ingredient]));
      if (typeof onCompositionUpdate === 'function') {
        addCreatedIngredient(ingredient);
        setSavedStatus(ingredient.name + ' se guardó en el catálogo y se conservó la composición vigente.');
      } else if (addIngredient(ingredient)) {
        setSavedStatus(ingredient.name + ' se guardó y agregó a la composición.');
      }
    } catch (cause) {
      const messages = {
        PHARMACY_ACTIVE_INGREDIENT_NAME_REQUIRED: 'Escribe el nombre del principio activo.',
        PHARMACY_ACTIVE_INGREDIENT_NAME_TOO_LONG: 'El nombre no puede superar 160 caracteres.'
      };
      if (mounted.current && identityRef.current === requestedIdentity && contextRef.current === requestedContext) {
        setError(messages[cause?.code] || 'No se pudo guardar el principio activo.');
      }
    } finally {
      creatingIngredientRef.current = false;
      if (mounted.current) setCreatingIngredient(false);
    }
  };

  const updateRow = (activeIngredientId, field, value) => {
    const next = rows.map((row) => row.activeIngredientId === activeIngredientId
      ? { ...row, [field]: value }
      : row);
    onCompositionChange(next);
  };
  const displayedError = error || validationError;

  return <section id="product-v2-composition" tabIndex={-1} data-product-form-prevent-submit
    className="product-form-v2__subsection pharmacy-composition" aria-labelledby="product-v2-composition-heading"
    aria-invalid={Boolean(validationError)} aria-describedby={validationError ? 'product-v2-composition-error' : undefined}>
    <h4 id="product-v2-composition-heading">Principios activos y concentraciones</h4>
    {rows.length > 0 && <div className="pharmacy-composition__rows">
      {rows.map((row, index) => {
        const concentration = formatCompositionConcentration({ version: 1, activeIngredients: [row] });
        return <fieldset className="pharmacy-composition__row" key={row.activeIngredientId}>
          <legend><strong>{row.name}</strong>{concentration && <output>{concentration}</output>}</legend>
          <div className="pharmacy-composition__sentence" role="group" aria-label={`Concentración de ${row.name}`}>
            <div className="pharmacy-composition__quantity">
              <div className="product-form-v2__field pharmacy-composition__amount">
                <label htmlFor={`product-v2-composition-amount-${index}`}>Cantidad</label>
                <input id={`product-v2-composition-amount-${index}`} aria-label={`Cantidad de ${row.name}`} type="number" min="0" step="any"
                  aria-invalid={Boolean(validationError)} aria-describedby={validationError ? 'product-v2-composition-error' : undefined}
                  inputMode="decimal" placeholder="Ej. 500"
                  value={row.amount} onChange={(event) => updateRow(row.activeIngredientId, 'amount', event.target.value)} />
              </div>
              <UnitSelect id={`product-v2-composition-unit-${index}`} label={`Unidad de concentración de ${row.name}`}
                value={row.unit} options={PHARMACY_MEASURE_UNITS} normalize={normalizePharmacyMeasureUnit}
                onChange={(value) => updateRow(row.activeIngredientId, 'unit', value)} validationError={validationError} />
            </div>
            <span className="pharmacy-composition__connector" aria-hidden="true">por</span>
            <div className="pharmacy-composition__quantity">
              <div className="product-form-v2__field pharmacy-composition__amount">
                <label htmlFor={`product-v2-composition-basis-amount-${index}`}>Cantidad base</label>
                <input id={`product-v2-composition-basis-amount-${index}`} aria-label={`Cantidad base de ${row.name}`} type="number" min="0" step="any"
                  aria-invalid={Boolean(validationError)} aria-describedby={validationError ? 'product-v2-composition-error' : undefined}
                  inputMode="decimal" placeholder="1"
                  value={row.basisAmount} onChange={(event) => updateRow(row.activeIngredientId, 'basisAmount', event.target.value)} />
              </div>
              <UnitSelect id={`product-v2-composition-basis-unit-${index}`} label={`Unidad base de ${row.name}`}
                value={row.basisUnit} options={PHARMACY_BASE_UNITS} normalize={normalizePharmacyBaseUnit}
                onChange={(value) => updateRow(row.activeIngredientId, 'basisUnit', value)} validationError={validationError} />
            </div>
          </div>
          <button type="button" className="pharmacy-composition__remove"
            aria-label={`Quitar ${row.name} de la composición`}
            onClick={() => onCompositionChange(rows.filter((item) => item.activeIngredientId !== row.activeIngredientId))}>
            Quitar
          </button>
        </fieldset>;
      })}
    </div>}
    {!rows.length && <p className="product-form-v2__hint">Agrega al menos un principio activo con su concentración.</p>}

    {catalogError && <div className="pharmacy-composition__catalog-status" role="alert">
      <p>No se pudo cargar el catálogo de principios activos.</p>
      <button type="button" onClick={() => setRetryKey((value) => value + 1)}>Reintentar</button>
    </div>}
    <button id="product-v2-composition-add" type="button" className="pharmacy-composition__add-toggle" aria-expanded={addOpen}
      aria-controls="product-v2-composition-add-panel"
      aria-invalid={Boolean(validationError && !rows.length)} aria-describedby={validationError ? 'product-v2-composition-error' : undefined}
      onClick={() => { setAddOpen((open) => !open); setCreateOpen(false); setError(''); setSavedStatus(''); }}>
      {addOpen ? 'Cerrar selección' : 'Agregar principio activo'}
    </button>
    {addOpen && !catalogError && <div id="product-v2-composition-add-panel" className="pharmacy-composition__add-panel">
      {!createOpen ? <>
        <div className="pharmacy-composition__controls">
          <div className="product-form-v2__field">
            <label htmlFor="product-v2-active-ingredient">Principio activo</label>
            <select id="product-v2-active-ingredient" value={selectedId} disabled={loading || ingredients.length === 0}
              onChange={(event) => { setSelectedId(event.target.value); setError(''); setSavedStatus(''); }}>
              <option value="">{loading ? 'Cargando catálogo…' : 'Selecciona un principio activo'}</option>
              {ingredients.map((ingredient) => <option key={ingredient.id} value={ingredient.id}>{ingredient.name}</option>)}
            </select>
          </div>
          <button type="button" className="pharmacy-composition__add"
            disabled={loading || !selectedId}
            onClick={() => addIngredient(ingredients.find((ingredient) => ingredient.id === selectedId))}>
            Agregar
          </button>
        </div>
        <button type="button" className="pharmacy-composition__create-toggle" disabled={loading || creatingIngredient}
          onClick={() => setCreateOpen(true)}>Crear nuevo principio activo</button>
      </> : <div className="pharmacy-composition__create-fields">
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-new-active-ingredient">Nombre del principio activo</label>
          <input id="product-v2-new-active-ingredient" data-product-form-prevent-submit value={newName}
            placeholder="Escribe el nombre" disabled={loading || creatingIngredient}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void createIngredient(); } }} />
        </div>
        <div className="pharmacy-composition__create-actions">
          <button id="product-v2-create-active-ingredient" type="button"
            disabled={loading || !newName.trim() || creatingIngredient} aria-busy={creatingIngredient}
            onClick={() => void createIngredient()}>
            {creatingIngredient ? 'Guardando…' : 'Crear y agregar'}
          </button>
          <button type="button" className="pharmacy-composition__create-cancel" disabled={creatingIngredient}
            onClick={() => setCreateOpen(false)}>Volver a seleccionar</button>
        </div>
      </div>}
    </div>}

    {displayedError && <small id="product-v2-composition-error" className="product-form-v2__error" role="alert">{displayedError}</small>}
    {savedStatus && <small className="pharmacy-composition__saved" role="status" aria-live="polite">{savedStatus}</small>}
  </section>;
}
