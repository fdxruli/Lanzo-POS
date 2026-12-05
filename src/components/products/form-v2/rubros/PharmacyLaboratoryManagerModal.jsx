import { createPortal } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useDismissibleHistoryLayer } from '../../../../hooks/useDismissibleHistoryLayer';
import { laboratoryRepository } from '../../../../services/pharmacy/laboratoryRepository';
import { normalizeLaboratoryNameKey } from '../../../../services/pharmacy/laboratoryCatalog';
import './PharmacyLaboratoryManagerModal.css';

const laboratorySyncState = (row) => {
  if (row.syncStatus === 'conflict' || row.conflictReason) return 'Conflicto de sincronización';
  if (row.pendingOperationId || row.syncStatus === 'pending') return 'Pendiente de sincronización';
  if (row.syncStatus === 'synced') return 'Sincronizado';
  return 'Solo en este dispositivo';
};

const isPending = (row) => Boolean(row.pendingOperationId || row.syncStatus === 'pending');

export default function PharmacyLaboratoryManagerModal({
  show,
  identity,
  contextKey = '',
  rows = [],
  loading = false,
  catalogError = false,
  refresh,
  selectedId,
  onSelect,
  onClose
}) {
  const [filter, setFilter] = useState('');
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingRef = useRef(false);
  const operationIdRef = useRef(0);
  const mountedRef = useRef(false);
  const identityRef = useRef(identity);
  const contextRef = useRef(contextKey);
  const dialogRef = useRef(null);
  const nameInputRef = useRef(null);
  identityRef.current = identity;
  contextRef.current = contextKey;

  const handleDismiss = useCallback(() => {
    onClose?.();
  }, [onClose]);
  const dismiss = useDismissibleHistoryLayer({
    isOpen: show,
    onDismiss: handleDismiss,
    layerId: 'pharmacy-laboratory-manager'
  });

  useEffect(() => {
    mountedRef.current = true;
    if (!show) return () => { mountedRef.current = false; };
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    const dialog = dialogRef.current;
    document.body.style.overflow = 'hidden';
    const firstControl = dialog?.querySelector('#product-v2-laboratory-filter')
      || dialog?.querySelector('button:not([disabled]), [tabindex="0"]');
    (firstControl || dialog)?.focus();
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [...(dialog?.querySelectorAll('button, input, [tabindex="0"]') || [])]
        .filter((element) => !element.disabled && element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog?.addEventListener('keydown', handleKeyDown);
    return () => {
      mountedRef.current = false;
      dialog?.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [show, dismiss]);

  useEffect(() => {
    if (!show || !editorOpen) return undefined;
    const schedule = globalThis.requestAnimationFrame || ((callback) => globalThis.setTimeout(callback, 0));
    const cancel = globalThis.cancelAnimationFrame || globalThis.clearTimeout;
    const frame = schedule(() => nameInputRef.current?.focus());
    return () => cancel?.(frame);
  }, [show, editorOpen, editingId]);

  useEffect(() => {
    if (!show) {
      setEditingId(null);
      setName('');
      setEditorOpen(false);
      setError('');
      setFilter('');
    }
  }, [show]);

  const queryKey = normalizeLaboratoryNameKey(filter);
  const visibleRows = useMemo(() => rows.filter((row) => (
    !queryKey || normalizeLaboratoryNameKey(row.name).includes(queryKey)
  )), [queryKey, rows]);
  const editingRow = rows.find((row) => row.id === editingId);
  const nameKey = normalizeLaboratoryNameKey(name);
  const duplicate = rows.find((row) => normalizeLaboratoryNameKey(row.name) === nameKey && row.id !== editingId);
  const hasSynchronizedProblem = Boolean(editingRow && isPending(editingRow));

  const mutate = async (operation, { selectRow = false, closeAfter = false } = {}) => {
    if (pendingRef.current || !identity) return;
    pendingRef.current = true;
    setBusy(true);
    setError('');
    const operationIdentity = identity;
    const operationContext = contextKey;
    const operationId = ++operationIdRef.current;
    const isCurrentOperation = () => (
      mountedRef.current
      && identityRef.current === operationIdentity
      && contextRef.current === operationContext
      && operationIdRef.current === operationId
    );
    try {
      const row = await operation();
      if (!isCurrentOperation()) return;
      if (selectRow && row?.isActive !== false) onSelect?.(row);
      setEditingId(null);
      setName('');
      setEditorOpen(false);
      if (closeAfter) dismiss();
    } catch (cause) {
      if (!isCurrentOperation()) return;
      setError(cause?.code === 'PHARMACY_LABORATORY_NAME_CONFLICT'
        ? 'Ya existe un laboratorio con ese nombre.'
        : 'No se pudo guardar el laboratorio. Revisa los permisos y la sincronización.');
    } finally {
      if (operationIdRef.current === operationId) {
        pendingRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  };

  if (!show || typeof document === 'undefined') return null;

  const resolveName = () => {
    if (!nameKey || busy || catalogError || loading || hasSynchronizedProblem) return;
    if (editingRow) {
      if (duplicate) {
        setError('Ya existe otro laboratorio con este nombre.');
        return;
      }
      void mutate(
        () => laboratoryRepository.update(editingRow.id, { name }),
        { selectRow: editingRow.id === selectedId }
      );
      return;
    }
    if (duplicate?.isActive) {
      onSelect?.(duplicate);
      dismiss();
      return;
    }
    if (duplicate && !duplicate.isActive) {
      void mutate(() => laboratoryRepository.update(duplicate.id, { isActive: true }), { selectRow: true, closeAfter: true });
      return;
    }
    void mutate(() => laboratoryRepository.create(name), { selectRow: true, closeAfter: true });
  };

  const startEditing = (row) => {
    setEditingId(row.id);
    setName(row.name);
    setError('');
    setEditorOpen(true);
  };

  const startCreating = () => {
    setEditingId(null);
    setError('');
    setEditorOpen(true);
  };

  const toggleCreateEditor = () => {
    if (editingId) return;
    if (editorOpen) {
      setEditorOpen(false);
      setError('');
      return;
    }
    startCreating();
  };

  return createPortal(<div className="ui-modal ui-modal--high pharmacy-laboratory-modal"
    onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <section id="product-v2-laboratory-manager" ref={dialogRef} tabIndex={-1}
      data-product-form-prevent-submit className="ui-modal__content pharmacy-laboratory-modal__content"
      role="dialog" aria-modal="true" aria-labelledby="product-v2-laboratory-manager-title" aria-busy={busy}>
      <header className="pharmacy-laboratory-modal__header">
        <div>
          <h2 id="product-v2-laboratory-manager-title">Administrar laboratorios</h2>
          <p>Este catálogo se guarda aparte. Cancelar el producto no revierte sus cambios.</p>
        </div>
        <button type="button" className="pharmacy-laboratory-modal__close" aria-label="Cerrar administración de laboratorios"
          onClick={dismiss}><X size={18} aria-hidden="true" /></button>
      </header>

      <div className={`pharmacy-laboratory-modal__body${editorOpen ? ' has-editor' : ''}`}>
        <section className="pharmacy-laboratory-modal__catalog" aria-labelledby="product-v2-laboratory-catalog-title">
          <div className="pharmacy-laboratory-modal__catalog-heading">
            <div className="pharmacy-laboratory-modal__catalog-title">
              <h3 id="product-v2-laboratory-catalog-title">Catálogo</h3>
              <p>{rows.length} {rows.length === 1 ? 'laboratorio' : 'laboratorios'}</p>
            </div>
            <button id="product-v2-laboratory-new" type="button" className="pharmacy-laboratory-modal__new"
              aria-expanded={editorOpen} aria-controls="product-v2-laboratory-editor"
              disabled={busy || Boolean(editingId)} onClick={toggleCreateEditor}>
              {editorOpen && !editingId ? 'Cerrar editor' : 'Nuevo laboratorio'}
            </button>
            <div className="product-form-v2__field">
              <label htmlFor="product-v2-laboratory-filter">Buscar en el catálogo</label>
              <input id="product-v2-laboratory-filter" type="search" value={filter}
                onChange={(event) => setFilter(event.target.value)} />
            </div>
          </div>
          {loading && <p className="pharmacy-laboratory-modal__empty" role="status">Cargando laboratorios…</p>}
          {catalogError && <div className="pharmacy-laboratory-modal__empty" role="alert">
            <p>No se pudo cargar el catálogo.</p>
            <button type="button" disabled={busy} onClick={() => void refresh?.()}>Reintentar</button>
          </div>}
          {!loading && !catalogError && visibleRows.length === 0 && <p className="pharmacy-laboratory-modal__empty" role="status">
            {rows.length ? 'No hay coincidencias con esa búsqueda.' : 'Aún no hay laboratorios. Usa “Nuevo laboratorio” para crear el primero.'}
          </p>}
          {!loading && !catalogError && visibleRows.length > 0 && <ul className="pharmacy-laboratory-modal__list">
            {visibleRows.map((row) => <li key={row.id} className={row.id === selectedId ? 'is-selected' : ''}>
              <div className="pharmacy-laboratory-modal__row-copy">
                <strong>{row.name}</strong>
                <span className={row.isActive ? 'pharmacy-laboratory-modal__status is-active' : 'pharmacy-laboratory-modal__status'}>
                  {row.isActive ? 'Activo' : 'Inactivo'} · {laboratorySyncState(row)}
                </span>
                {row.conflictReason && <small>{row.conflictReason}</small>}
              </div>
              <div className="pharmacy-laboratory-modal__row-actions">
                <button type="button" disabled={busy || editorOpen || !row.isActive || row.id === selectedId || isPending(row)}
                  onClick={() => { onSelect?.(row); dismiss(); }}>
                  {row.id === selectedId ? 'Seleccionado' : 'Seleccionar'}
                </button>
                <button type="button" disabled={busy || editorOpen || isPending(row)} onClick={() => startEditing(row)}>Editar</button>
                <button type="button" disabled={busy || editorOpen || isPending(row)}
                  onClick={() => void mutate(() => laboratoryRepository.update(row.id, { isActive: !row.isActive }), {
                    selectRow: row.isActive === false, closeAfter: row.isActive === false
                  })}>
                  {row.isActive ? 'Desactivar' : 'Reactivar y seleccionar'}
                </button>
              </div>
            </li>)}
          </ul>}
        </section>

        <section id="product-v2-laboratory-editor"
          className={`pharmacy-laboratory-modal__editor${editorOpen ? ' is-open' : ''}`}
          aria-labelledby="product-v2-laboratory-editor-title" hidden={!editorOpen}>
          <h3 id="product-v2-laboratory-editor-title">{editingRow ? 'Editar laboratorio' : 'Agregar laboratorio'}</h3>
          <div className="product-form-v2__field">
            <label htmlFor="product-v2-laboratory-name">Nombre del laboratorio</label>
            <input id="product-v2-laboratory-name" ref={nameInputRef} value={name} maxLength={160} disabled={busy || hasSynchronizedProblem}
              onChange={(event) => { setName(event.target.value); setError(''); }}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); resolveName(); } }} />
          </div>
          {duplicate && <p className="pharmacy-laboratory-modal__duplicate" role="status">
            {editingRow
              ? 'Ya existe otro laboratorio con este nombre. Elige otro nombre para guardar.'
              : duplicate.isActive
                ? 'Ya existe un laboratorio activo con este nombre. Puedes seleccionarlo.'
                : 'Ya existe un laboratorio inactivo con este nombre. Puedes reactivarlo y seleccionarlo.'}
          </p>}
          {hasSynchronizedProblem && <p className="pharmacy-laboratory-modal__notice" role="status">Este registro tiene una operación pendiente de sincronización; espera a que se resuelva antes de editarlo.</p>}
          {error && <p className="product-form-v2__error" role="alert">{error}</p>}
          <div className="pharmacy-laboratory-modal__editor-actions">
            <button type="button" className="product-form-v2__button product-form-v2__button--primary"
              disabled={busy || loading || catalogError || !nameKey || hasSynchronizedProblem || Boolean(editingRow && duplicate)}
              aria-busy={busy} onClick={resolveName}>
              {busy ? 'Guardando…' : editingRow ? 'Guardar cambios' : duplicate?.isActive ? 'Usar existente' : duplicate ? 'Reactivar y usar' : 'Crear y seleccionar'}
            </button>
            <button type="button" className="product-form-v2__button product-form-v2__button--quiet"
              disabled={busy} onClick={() => { setEditingId(null); setName(''); setError(''); setEditorOpen(false); }}>Cancelar</button>
          </div>
        </section>
      </div>

      <footer className="pharmacy-laboratory-modal__footer">
        <button type="button" className="product-form-v2__button product-form-v2__button--quiet" onClick={dismiss}>Cerrar</button>
      </footer>
    </section>
  </div>, document.body);
}
