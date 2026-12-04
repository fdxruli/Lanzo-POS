import { useEffect, useId, useRef, useState } from 'react';
import { ListOrdered, Palette, Save, Tag, X } from 'lucide-react';

const DEFAULT_CATEGORY_FORM = {
  id: '',
  name: '',
  color: '#3b82f6',
  sortOrder: 0,
  serverVersion: null
};

const buildCategoryFormData = (category) => {
  if (!category) return { ...DEFAULT_CATEGORY_FORM };
  return {
    id: category.id || '',
    name: category.name || '',
    color: category.color || DEFAULT_CATEGORY_FORM.color,
    sortOrder: category.sortOrder || 0,
    serverVersion: category.serverVersion ?? category.server_version ?? null
  };
};

const formatSaveStatus = (savedCategory) => {
  let status;
  if (savedCategory?.saveStatus === 'pending' || savedCategory?.pending) {
    status = {
      kind: 'pending',
      title: 'Guardada en este dispositivo',
      message: 'La sincronización está pendiente.'
    };
  } else if (savedCategory?.saveStatus === 'confirmed') {
    status = {
      kind: 'confirmed',
      title: 'Guardada y confirmada en la nube',
      message: 'La categoría ya está disponible en el catálogo Cloud.'
    };
  } else if (savedCategory?.saveStatus === 'local') {
    status = {
      kind: 'local',
      title: 'Guardada localmente',
      message: 'El cambio está disponible en este dispositivo.'
    };
  } else {
    status = { kind: 'success', title: 'Categoría guardada', message: '' };
  }
  if (savedCategory?.catalogRefreshPending) {
    status.message = [status.message, 'El guardado sí se completó, pero la interfaz aún no pudo actualizar el catálogo.']
      .filter(Boolean)
      .join(' ');
  }
  return status;
};

export default function CategoryForm({ initialData, preservedSaveResult = null, onSave, onSaveSuccess, onSavingChange, onCancel }) {
  const fieldId = useId();
  const [prevInitialData, setPrevInitialData] = useState(initialData);
  const [prevPreservedSaveResult, setPrevPreservedSaveResult] = useState(preservedSaveResult);
  const [formData, setFormData] = useState(() => buildCategoryFormData(initialData));
  const [error, setError] = useState('');
  const [status, setStatus] = useState(() => (
    preservedSaveResult ? formatSaveStatus(preservedSaveResult) : null
  ));
  const [isSaving, setIsSaving] = useState(false);
  const [hasVersionConflict, setHasVersionConflict] = useState(false);
  const isSavingRef = useRef(false);
  const formIdentityRef = useRef(initialData);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  if (initialData !== prevInitialData) {
    setPrevInitialData(initialData);
    formIdentityRef.current = initialData;
    setFormData(buildCategoryFormData(initialData));
    if (error) setError('');
    if (status) setStatus(null);
    setHasVersionConflict(false);
  }

  if (preservedSaveResult !== prevPreservedSaveResult) {
    setPrevPreservedSaveResult(preservedSaveResult);
    setStatus(preservedSaveResult ? formatSaveStatus(preservedSaveResult) : null);
  }

  const resetForm = () => {
    setFormData({ ...DEFAULT_CATEGORY_FORM });
    setError('');
    setStatus(null);
    setHasVersionConflict(false);
  };

  const setSaving = (nextIsSaving) => {
    isSavingRef.current = nextIsSaving;
    if (mountedRef.current) setIsSaving(nextIsSaving);
    try {
      onSavingChange?.(nextIsSaving);
    } catch {
      // The save result remains authoritative if a view-state callback fails.
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (isSavingRef.current || hasVersionConflict) return;
    setError('');
    setStatus(null);

    const sortOrder = Number(formData.sortOrder);
    if (
      !event.currentTarget.checkValidity()
      || !Number.isFinite(sortOrder)
      || !Number.isInteger(sortOrder)
    ) return;

    const formIdentity = formIdentityRef.current;
    const normalizedFormData = {
      ...formData,
      name: formData.name.trim(),
      sortOrder: Number(formData.sortOrder) || 0
    };

    if (!normalizedFormData.name) {
      setError('El nombre es obligatorio.');
      return;
    }

    setSaving(true);
    try {
      let savedCategory;
      try {
        if (!onSave) throw new Error('No se configuró el guardado de categorías.');
        savedCategory = await onSave(normalizedFormData);
        if (savedCategory?.success === false) {
          const saveError = savedCategory.error instanceof Error
            ? savedCategory.error
            : new Error(savedCategory.message || savedCategory.error?.message || savedCategory.code || 'No se pudo guardar la categoría.');
          saveError.code = saveError.code || savedCategory.code || savedCategory.error?.code;
          throw saveError;
        }
      } catch (saveError) {
        if (!mountedRef.current || formIdentityRef.current !== formIdentity) return;
        if (saveError?.code === 'VERSION_CONFLICT') setHasVersionConflict(true);
        if (!saveError?.categorySaveHandledByModal) {
          setError(saveError?.message || (typeof saveError === 'string' ? saveError : 'No se pudo guardar la categoría.'));
        }
        return;
      }

      if (!mountedRef.current || formIdentityRef.current !== formIdentity) return;

      setFormData({ ...DEFAULT_CATEGORY_FORM });

      setStatus(formatSaveStatus(savedCategory));
      try {
        await Promise.resolve(onSaveSuccess?.(savedCategory));
      } catch {
        setStatus({
          kind: 'warning',
          title: 'Categoría guardada',
          message: 'No se pudo completar la selección automática en el producto.'
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    if (isSavingRef.current) return;
    resetForm();
    onCancel?.();
  };

  return (
    <form onSubmit={handleSubmit} className="category-form" aria-busy={isSaving}>
      {error && <div className="category-form-feedback category-form-feedback--error" role="alert">{error}</div>}
      {status && (
        <div className={`category-form-feedback category-form-feedback--${status.kind}`} role="status" aria-live="polite">
          <strong>{status.title}</strong>
          {status.message && <span>{status.message}</span>}
        </div>
      )}

      <div className="form-group">
        <label htmlFor={`${fieldId}-name`}>
          <Tag size={15} aria-hidden="true" />
          Nombre <span className="category-required-label">Obligatorio</span>
        </label>
        <input
          id={`${fieldId}-name`}
          type="text"
          className="form-input"
          aria-label="Nombre de la categoria"
          aria-required="true"
          aria-describedby={`${fieldId}-name-help`}
          aria-invalid={Boolean(error)}
          autoComplete="off"
          value={formData.name}
          disabled={isSaving || hasVersionConflict}
          onChange={(event) => {
            setStatus(null);
            setError('');
            setFormData({ ...formData, name: event.target.value });
          }}
        />
        <span id={`${fieldId}-name-help`} className="category-field-help">Este nombre aparece al asignar productos.</span>
      </div>

      <div className="category-form-row">
        <div className="form-group">
          <label htmlFor={`${fieldId}-color`}>
            <Palette size={15} aria-hidden="true" />
            Color en punto de venta
          </label>
          <div className="category-color-control">
            <input
              id={`${fieldId}-color`}
              type="color"
              className="category-color-input"
              aria-label="Color de la categoria"
              value={formData.color}
              disabled={isSaving || hasVersionConflict}
              onChange={(event) => {
                setStatus(null);
                setFormData({ ...formData, color: event.target.value });
              }}
            />
            <span className="category-color-preview" style={{ backgroundColor: formData.color }} aria-hidden="true" />
            <span className="category-color-value">{formData.color.toUpperCase()}</span>
          </div>
          <span className="category-field-help">Identifica la categoría en el catálogo.</span>
        </div>

        <div className="form-group">
          <label htmlFor={`${fieldId}-sort-order`}>
            <ListOrdered size={15} aria-hidden="true" />
            Orden de visualización
          </label>
          <input
            id={`${fieldId}-sort-order`}
            type="number"
            className="form-input"
            step="1"
            aria-label="Orden de visualizacion"
            value={formData.sortOrder}
            disabled={isSaving || hasVersionConflict}
            onChange={(event) => {
              setStatus(null);
              setFormData({ ...formData, sortOrder: Number(event.target.value) });
            }}
          />
          <span className="category-field-help">El número menor aparece primero.</span>
        </div>
      </div>

      <div className="category-form-actions">
        <button type="submit" className="btn btn-save" disabled={isSaving || hasVersionConflict}>
          <Save size={16} aria-hidden="true" />
          {isSaving ? 'Guardando…' : (formData.id ? 'Actualizar' : 'Guardar')}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-cancel" onClick={handleCancel} disabled={isSaving}>
            <X size={16} aria-hidden="true" /> Cancelar
          </button>
        )}
      </div>
    </form>
  );
}
