import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  resolveLoyaltyExclusions,
  searchLoyaltyExclusionCatalog
} from '../../services/salesCloud/loyaltyWalletExclusionCatalog';
import { classifySettingsAuthorityLoss } from '../../services/auth/settingsAuthorityLoss';
import {
  addVerifiedCloudExclusion,
  LOYALTY_EXCLUSION_LIMIT,
  LOYALTY_EXCLUSION_TYPES,
  removeExclusionOccurrence
} from '../../services/salesCloud/loyaltyWalletExclusionDraft';
import './LoyaltyExclusionManager.css';

const TYPE_LABELS = Object.freeze({
  product: 'Productos',
  category: 'Categorías',
  laboratory: 'Laboratorios'
});
const TYPE_SINGULAR = Object.freeze({ product: 'producto', category: 'categoría', laboratory: 'laboratorio' });
const STATE_LABELS = Object.freeze({
  active: 'Activo en Cloud',
  inactive: 'Inactivo en Cloud',
  archived: 'Archivado en Cloud',
  unknown: 'Sin confirmar en Cloud',
  pending_sync: 'Pendiente de sincronizar',
  sync_conflict: 'Conflicto de sincronización',
  local_only: 'Solo local'
});
const PAGE_SIZE = 25;
const STORED_REFERENCE_PAGE_SIZE = 20;

const mergeCatalogPageResults = (currentItems, nextItems, { reset = false } = {}) => {
  const merged = reset ? [] : [...currentItems];
  const indexById = new Map(merged.map((item, index) => [item.id, index]));
  for (const item of nextItems) {
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const existingIndex = indexById.get(item.id);
    if (existingIndex === undefined) {
      indexById.set(item.id, merged.length);
      merged.push(item);
      continue;
    }

    const previous = merged[existingIndex];
    const evidenceConflict = previous.evidenceConflict === true
      || previous.status !== item.status
      || previous.selectable !== item.selectable;
    // The later Cloud row supplies the visible details. A disagreement in
    // status or selectability is retained as a conflict and fails closed.
    merged[existingIndex] = evidenceConflict
      ? { ...item, selectable: false, evidenceConflict: true }
      : item;
  }
  return merged;
};

const isSelectableCatalogResult = (item) => item?.selectable === true
  && item.status === 'active'
  && item.evidenceConflict !== true;

const normalizedQuery = (value) => String(value || '').normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').trim();

const errorCodeOf = (error) => [error?.code, error?.message, error?.details]
  .filter((value) => typeof value === 'string').join(' ').toUpperCase();

const isAbort = (error, signal) => signal?.aborted || error?.name === 'AbortError';
const friendlyCatalogError = (error) => {
  const code = errorCodeOf(error);
  if (code.includes('LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT')) {
    return 'Escribe al menos tres caracteres para buscar.';
  }
  if (code.includes('LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID')) {
    return 'El filtro ya no está disponible en este catálogo. Quítalo y vuelve a buscar.';
  }
  if (code.includes('LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID')) {
    return 'Esta combinación de filtros no está disponible para el tipo elegido.';
  }
  if (code.includes('LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE')) {
    return 'No se pudo consultar el catálogo Cloud. La búsqueda no pudo verificarse; reintenta cuando haya conexión.';
  }
  if (code.includes('LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE')) {
    return 'No se pudieron verificar los nombres y estados en Cloud. Las referencias guardadas se conservan.';
  }
  return 'No se pudo verificar esta consulta en Cloud. Revisa la conexión y vuelve a intentarlo.';
};

const isFocusable = (element) => !element.disabled
  && element.getAttribute('aria-hidden') !== 'true'
  && element.getAttribute('tabindex') !== '-1';

export default function LoyaltyExclusionManager({
  licenseKey,
  contextKey,
  idsByType,
  captureSettingsAction,
  onChange,
  onAuthorityLost,
  readOnly = false,
  saving = false
}) {
  const dialogTitleId = useId();
  const [open, setOpen] = useState(false);
  const [resolution, setResolution] = useState({ status: 'loading', itemsByType: null, error: null });
  const [entityType, setEntityType] = useState('product');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [emptyQueryArmed, setEmptyQueryArmed] = useState(true);
  const [categoryFilter, setCategoryFilter] = useState(null);
  const [laboratoryFilter, setLaboratoryFilter] = useState(null);
  const [results, setResults] = useState([]);
  const [searchState, setSearchState] = useState({ status: 'idle', error: null, nextCursor: null, cursorReset: false, verified: false });
  const [loadingMore, setLoadingMore] = useState(false);
  const [additionError, setAdditionError] = useState('');
  const [authorityLost, setAuthorityLost] = useState(false);
  const [reloadSearchCount, setReloadSearchCount] = useState(0);
  const [returnFocus, setReturnFocus] = useState(false);
  const [storedVisibleCounts, setStoredVisibleCounts] = useState({ product: STORED_REFERENCE_PAGE_SIZE, category: STORED_REFERENCE_PAGE_SIZE, laboratory: STORED_REFERENCE_PAGE_SIZE });
  const triggerRef = useRef(null);
  const dialogRef = useRef(null);
  const searchInputRef = useRef(null);
  const searchGenerationRef = useRef(0);
  const activeControllersRef = useRef(new Set());
  const resolutionCacheRef = useRef(null);
  const authorityLostRef = useRef(false);

  const counts = Object.fromEntries(LOYALTY_EXCLUSION_TYPES.map((type) => [type, idsByType?.[type]?.length || 0]));
  const totalCount = Object.values(counts).reduce((total, count) => total + count, 0);
  const hasStoredIds = totalCount > 0;

  const reportAuthorityLost = useCallback((reason) => {
    if (authorityLostRef.current) return;
    authorityLostRef.current = true;
    setAuthorityLost(true);
    setOpen(false);
    onAuthorityLost?.(contextKey, reason);
  }, [contextKey, onAuthorityLost]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    if (authorityLost) return () => { active = false; controller.abort(); };
    const ids = Object.fromEntries(LOYALTY_EXCLUSION_TYPES.map((type) => [type, idsByType?.[type] || []]));
    if (!Object.values(ids).some((entries) => entries.length > 0)) {
      resolutionCacheRef.current = null;
      setResolution({ status: 'ready', itemsByType: { product: [], category: [], laboratory: [] }, error: null });
      return () => { active = false; controller.abort(); };
    }

    let actorHandle;
    try {
      actorHandle = captureSettingsAction('settings_controls');
      actorHandle.assertCurrent('settings_controls');
    } catch (error) {
      if (active) reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
      return () => { active = false; controller.abort(); };
    }

    const scopeKey = JSON.stringify([
      contextKey, licenseKey, actorHandle.actorKey || null, actorHandle.sessionId || null,
      actorHandle.generation ?? null, actorHandle.tenant?.opaqueId || null,
      actorHandle.tenant?.databaseName || null, actorHandle.tenant?.generation ?? null
    ]);
    if (resolutionCacheRef.current?.scopeKey !== scopeKey) {
      resolutionCacheRef.current = { scopeKey, itemsByKey: new Map() };
    }

    const referenceKey = (type, storedId) => JSON.stringify([type, storedId]);
    const currentReferenceKeys = new Set(LOYALTY_EXCLUSION_TYPES.flatMap((type) => (
      ids[type].map((storedId) => referenceKey(type, storedId))
    )));
    resolutionCacheRef.current = {
      scopeKey,
      itemsByKey: new Map([...resolutionCacheRef.current.itemsByKey]
        .filter(([key]) => currentReferenceKeys.has(key)))
    };
    const readCachedItems = (cache) => Object.fromEntries(LOYALTY_EXCLUSION_TYPES.map((type) => [
      type, ids[type].map((storedId) => cache.itemsByKey.get(referenceKey(type, storedId)) || null)
    ]));
    const initialItems = readCachedItems(resolutionCacheRef.current);
    const missingIds = Object.fromEntries(LOYALTY_EXCLUSION_TYPES.map((type) => [
      type, ids[type].filter((storedId) => !resolutionCacheRef.current.itemsByKey.has(referenceKey(type, storedId)))
    ]));
    if (!Object.values(missingIds).some((entries) => entries.length > 0)) {
      setResolution({ status: 'ready', itemsByType: initialItems, error: null });
      return () => { active = false; controller.abort(); };
    }

    setResolution({ status: 'loading', itemsByType: initialItems, error: null });
    resolveLoyaltyExclusions({ licenseKey, idsByType: missingIds, actorHandle, signal: controller.signal })
      .then((response) => {
        actorHandle.assertCurrent('settings_controls');
        if (!active || controller.signal.aborted || resolutionCacheRef.current?.scopeKey !== scopeKey) return;
        if (response?.verified !== true || !LOYALTY_EXCLUSION_TYPES.every((type) => (
          Array.isArray(response?.itemsByType?.[type]) && response.itemsByType[type].length === missingIds[type].length
        ))) {
          setResolution({ status: 'error', itemsByType: initialItems, error: friendlyCatalogError({ code: 'LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE' }) });
          return;
        }

        const itemsByKey = new Map(resolutionCacheRef.current.itemsByKey);
        for (const type of LOYALTY_EXCLUSION_TYPES) {
          response.itemsByType[type].forEach((item, index) => {
            const storedId = missingIds[type][index];
            if (item?.storedId !== storedId) throw Object.assign(new Error('LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE'), { code: 'LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE' });
            itemsByKey.set(referenceKey(type, storedId), item);
          });
        }
        if (resolutionCacheRef.current?.scopeKey !== scopeKey) return;
        resolutionCacheRef.current = { scopeKey, itemsByKey };
        setResolution({ status: 'ready', itemsByType: readCachedItems(resolutionCacheRef.current), error: null });
      })
      .catch((error) => {
        if (!active || isAbort(error, controller.signal)) return;
        try { actorHandle.assertCurrent('settings_controls'); } catch (authorityError) {
          reportAuthorityLost(classifySettingsAuthorityLoss(authorityError) || 'context');
          return;
        }
        const reason = classifySettingsAuthorityLoss(error);
        if (reason) {
          reportAuthorityLost(reason);
          return;
        }
        if (resolutionCacheRef.current?.scopeKey === scopeKey) {
          setResolution({ status: 'error', itemsByType: readCachedItems(resolutionCacheRef.current), error: friendlyCatalogError(error) });
        }
      });
    return () => { active = false; controller.abort(); };
  }, [authorityLost, captureSettingsAction, contextKey, idsByType, idsByType?.product, idsByType?.category, idsByType?.laboratory, licenseKey, reportAuthorityLost]);

  useEffect(() => {
    if (!returnFocus || open) return;
    triggerRef.current?.focus();
    setReturnFocus(false);
  }, [open, returnFocus]);

  useEffect(() => {
    if (!open || authorityLost) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    return () => { document.body.style.overflow = previousOverflow; };
  }, [authorityLost, open]);

  useEffect(() => {
    if (!open || authorityLost) return undefined;
    const activeControllers = activeControllersRef.current;
    const generation = ++searchGenerationRef.current;
    activeControllers.forEach((controller) => controller.abort());
    activeControllers.clear();
    let active = true;
    setResults([]);
    setLoadingMore(false);
    setSearchState({ status: 'idle', error: null, nextCursor: null, cursorReset: false, verified: false });
    setAdditionError('');
    const normalized = normalizedQuery(query);
    if (!normalized && !emptyQueryArmed) return () => { active = false; };
    if (normalized && normalized.length < 3) {
      setSearchState({ status: 'too-short', error: null, nextCursor: null, cursorReset: false, verified: false });
      return () => { active = false; };
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const filters = entityType === 'product'
      ? { categoryId: categoryFilter?.id || null, laboratoryId: laboratoryFilter?.id || null }
      : { categoryId: null, laboratoryId: null };
    const timer = setTimeout(async () => {
      setSearchState({ status: 'loading', error: null, nextCursor: null, cursorReset: false });
      let actorHandle;
      try {
        actorHandle = captureSettingsAction('settings_controls');
        actorHandle.assertCurrent('settings_controls');
        const page = await searchLoyaltyExclusionCatalog({
          licenseKey,
          entityType,
          query,
          cursor: null,
          pageSize: PAGE_SIZE,
          ...filters,
          status: statusFilter === 'all' ? null : statusFilter,
          actorHandle,
          signal: controller.signal
        });
        actorHandle.assertCurrent('settings_controls');
        if (!active || controller.signal.aborted || generation !== searchGenerationRef.current) return;
        if (page?.verified !== true || !Array.isArray(page.items)) {
          throw Object.assign(new Error('LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE'), { code: 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE' });
        }
        setResults((current) => mergeCatalogPageResults(current, page.items, { reset: true }));
        setSearchState({
          status: 'ready', error: null, nextCursor: page.nextCursor,
          cursorReset: page.cursorReset === true, verified: page.verified === true
        });
      } catch (error) {
        if (!active || isAbort(error, controller.signal) || generation !== searchGenerationRef.current) return;
        if (!actorHandle) {
          reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
          return;
        }
        try { actorHandle.assertCurrent('settings_controls'); } catch (authorityError) {
          reportAuthorityLost(classifySettingsAuthorityLoss(authorityError) || 'context');
          return;
        }
        const authorityReason = classifySettingsAuthorityLoss(error);
        if (authorityReason) {
          reportAuthorityLost(authorityReason);
          return;
        }
        setSearchState({ status: 'error', error: friendlyCatalogError(error), nextCursor: null, cursorReset: false, verified: false });
      } finally {
        activeControllers.delete(controller);
      }
    }, normalized ? 250 : 0);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
      activeControllers.delete(controller);
    };
  }, [authorityLost, open, entityType, query, statusFilter, categoryFilter?.id, laboratoryFilter?.id, emptyQueryArmed,
    reloadSearchCount, licenseKey, contextKey, captureSettingsAction, reportAuthorityLost]);

  useEffect(() => {
    const activeControllers = activeControllersRef.current;
    return () => {
      searchGenerationRef.current += 1;
      activeControllers.forEach((controller) => controller.abort());
      activeControllers.clear();
    };
  }, []);

  const close = () => {
    setReturnFocus(true);
    setOpen(false);
  };

  const addItem = (type, item) => {
    if (authorityLostRef.current || readOnly || saving) return;
    setAdditionError('');
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('settings_controls');
      actorHandle.assertCurrent('settings_controls');
    } catch (error) {
      reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
      return;
    }
    const currentIds = idsByType?.[type] || [];
    const result = addVerifiedCloudExclusion(currentIds, item, { verified: searchState.verified });
    if (!result.ok) {
      const messages = {
        unverified: 'Cloud no confirmó esta referencia. No se añadió al borrador.',
        not_selectable: 'Este registro no está activo o no se puede añadir a una política nueva.',
        duplicate: 'Esta identidad Cloud ya está incluida. No se añadió otra ocurrencia.',
        limit: 'Este tipo ya tiene 500 referencias. Retira una antes de añadir otra.',
        invalid: 'No se pudo validar esta referencia del catálogo.'
      };
      setAdditionError(messages[result.code] || messages.invalid);
      return;
    }
    try { actorHandle.assertCurrent('settings_controls'); } catch (error) {
      reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
      return;
    }
    onChange?.(type, result.ids, actorHandle);
  };

  const removeItem = (type, occurrenceIndex) => {
    if (authorityLostRef.current || readOnly || saving) return;
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('settings_controls');
      actorHandle.assertCurrent('settings_controls');
    } catch (error) {
      reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
      return;
    }
    onChange?.(type, (ids) => removeExclusionOccurrence(ids, occurrenceIndex), actorHandle);
  };

  const loadNextPage = async () => {
    const cursor = searchState.nextCursor;
    const generation = searchGenerationRef.current;
    if (authorityLostRef.current || !cursor || loadingMore || !searchState.verified) return;
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    setLoadingMore(true);
    setAdditionError('');
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('settings_controls');
      actorHandle.assertCurrent('settings_controls');
      const page = await searchLoyaltyExclusionCatalog({
        licenseKey,
        entityType,
        query,
        cursor,
        pageSize: PAGE_SIZE,
        categoryId: entityType === 'product' ? categoryFilter?.id || null : null,
        laboratoryId: entityType === 'product' ? laboratoryFilter?.id || null : null,
        status: statusFilter === 'all' ? null : statusFilter,
        actorHandle,
        signal: controller.signal
      });
      actorHandle.assertCurrent('settings_controls');
      if (controller.signal.aborted || generation !== searchGenerationRef.current) return;
      if (page?.verified !== true || !Array.isArray(page.items)) {
        throw Object.assign(new Error('LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE'), { code: 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE' });
      }
      setResults((current) => mergeCatalogPageResults(current, page.items, { reset: page.cursorReset === true }));
      setSearchState({ status: 'ready', error: null, nextCursor: page.nextCursor, cursorReset: page.cursorReset === true, verified: page.verified === true });
    } catch (error) {
      if (isAbort(error, controller.signal) || generation !== searchGenerationRef.current) return;
      if (!actorHandle) {
        reportAuthorityLost(classifySettingsAuthorityLoss(error) || 'context');
        return;
      }
      try { actorHandle.assertCurrent('settings_controls'); } catch (authorityError) {
        reportAuthorityLost(classifySettingsAuthorityLoss(authorityError) || 'context');
        return;
      }
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        reportAuthorityLost(authorityReason);
        return;
      }
      setSearchState({ status: 'error', error: friendlyCatalogError(error), nextCursor: cursor, cursorReset: false, verified: searchState.verified });
    } finally {
      activeControllersRef.current.delete(controller);
      if (generation === searchGenerationRef.current) setLoadingMore(false);
    }
  };

  const retrySearch = () => {
    if (authorityLostRef.current) return;
    if (!normalizedQuery(query)) setEmptyQueryArmed(true);
    setReloadSearchCount((current) => current + 1);
  };

  const chooseFilter = (type, item) => {
    if (type === 'category') setCategoryFilter({ id: item.id, name: item.name });
    if (type === 'laboratory') setLaboratoryFilter({ id: item.id, name: item.name });
    setEntityType('product');
    setQuery('');
    setEmptyQueryArmed(true);
    setAdditionError('');
  };

  const renderStoredItems = (type) => {
    const ids = idsByType?.[type] || [];
    if (!ids.length) return <p className="loyalty-exclusion-manager__empty-stored">No hay referencias guardadas.</p>;
    const resolved = resolution.itemsByType?.[type] || [];
    const visibleCount = Math.min(ids.length, storedVisibleCounts[type] || STORED_REFERENCE_PAGE_SIZE);
    return <>
      <ul className="loyalty-exclusion-manager__stored-list">
      {ids.slice(0, visibleCount).map((storedId, index) => {
        const item = resolved[index];
        const alias = item?.identitySource === 'verified_local_alias';
        const name = item?.name;
        return <li key={`${type}:${index}:${storedId}`} className="loyalty-exclusion-manager__stored-item">
          <div className="loyalty-exclusion-manager__stored-copy">
            <strong>{name || 'Referencia sin nombre verificado'}</strong>
            <span className="loyalty-exclusion-manager__state">{resolution.status === 'loading' ? 'Verificando en Cloud…' : STATE_LABELS[item?.status] || 'Sin verificar'}</span>
            <code title={storedId}>{storedId}</code>
            {alias && <p className="loyalty-exclusion-manager__alias-warning" role="note">
              Cloud confirmó el nombre de la entidad canónica por un alias Local. La política conserva este ID literal y el nombre no confirma una exclusión económica efectiva. Añade la identidad canónica desde el catálogo si quieres crear una referencia nueva.
              {item.canonicalId && <span> ID canónico verificado: <code>{item.canonicalId}</code>.</span>}
            </p>}
            {!name && resolution.status === 'ready' && <p className="loyalty-exclusion-manager__unverified-note">El ID histórico se conserva; no se puede añadir como una selección nueva desde esta referencia.</p>}
          </div>
          {!readOnly && <button
            type="button"
            className="ui-button loyalty-exclusion-manager__remove"
            aria-label={`Retirar ocurrencia ${index + 1} de ${TYPE_SINGULAR[type]}${name ? ` ${name}` : ''}`}
            disabled={authorityLost || saving}
            onClick={() => removeItem(type, index)}
          >Retirar</button>}
        </li>;
      })}
      </ul>
      {visibleCount < ids.length && <button
        type="button"
        className="ui-button loyalty-exclusion-manager__show-more-stored"
        onClick={() => setStoredVisibleCounts((current) => ({
          ...current,
          [type]: Math.min(ids.length, visibleCount + STORED_REFERENCE_PAGE_SIZE)
        }))}
      >Mostrar {Math.min(STORED_REFERENCE_PAGE_SIZE, ids.length - visibleCount)} referencias más ({ids.length - visibleCount} restantes)</button>}
    </>;
  };

  const dialog = open && createPortal(
    <div className="loyalty-exclusion-manager__backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <section
        className="loyalty-exclusion-manager__dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        aria-busy={searchState.status === 'loading' || loadingMore}
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
          if (event.key !== 'Tab') return;
          const focusable = [...event.currentTarget.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(isFocusable);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header className="loyalty-exclusion-manager__dialog-header">
          <div>
            <h2 id={dialogTitleId}>Administrar exclusiones</h2>
            <p>Busca en el catálogo Cloud autorizado. Los cambios quedan en el borrador hasta guardar la política.</p>
          </div>
          <button type="button" className="loyalty-exclusion-manager__close" aria-label="Cerrar administrador de exclusiones" onClick={close}>×</button>
        </header>

        <div className="loyalty-exclusion-manager__dialog-body">
          <nav className="loyalty-exclusion-manager__tabs" aria-label="Tipo de exclusión">
            {LOYALTY_EXCLUSION_TYPES.map((type) => <button
              key={type}
              type="button"
              className={entityType === type ? 'is-active' : ''}
              aria-pressed={entityType === type}
              onClick={() => {
                setEntityType(type);
                if (!normalizedQuery(query)) setEmptyQueryArmed(true);
                setAdditionError('');
              }}
            >{TYPE_LABELS[type]} <span>{counts[type]}/500</span></button>)}
          </nav>

          <form className="loyalty-exclusion-manager__search" onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            retrySearch();
          }}>
            <label htmlFor="loyalty-exclusion-search">Buscar {TYPE_LABELS[entityType].toLowerCase()}</label>
            <div className="loyalty-exclusion-manager__search-row">
              <input
                id="loyalty-exclusion-search"
                ref={searchInputRef}
                type="search"
                maxLength="120"
                autoComplete="off"
                disabled={authorityLost}
                placeholder={entityType === 'product' ? 'Nombre, código de barras, SKU…' : 'Escribe al menos tres caracteres'}
                value={query}
                aria-describedby={searchState.status === 'too-short'
                  ? 'loyalty-exclusion-search-help loyalty-exclusion-search-error'
                  : 'loyalty-exclusion-search-help'}
                aria-invalid={searchState.status === 'too-short' ? 'true' : undefined}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setEmptyQueryArmed(false);
                  setAdditionError('');
                }}
              />
              <button className="ui-button" type="submit" disabled={authorityLost || searchState.status === 'loading' || loadingMore}>Buscar</button>
            </div>
            <small id="loyalty-exclusion-search-help">Mínimo 3 y máximo 120 caracteres. La consulta vacía carga una página limitada solo tras una acción explícita.</small>
            <label className="loyalty-exclusion-manager__status-filter" htmlFor="loyalty-exclusion-status">Estado Cloud</label>
            <select id="loyalty-exclusion-status" value={statusFilter} onChange={(event) => {
              setStatusFilter(event.target.value);
              if (!normalizedQuery(query)) setEmptyQueryArmed(true);
            }}>
              <option value="all">Todos los estados</option>
              <option value="active">Activo</option>
              <option value="inactive">Inactivo</option>
              <option value="archived">Archivado</option>
            </select>
          </form>

          {entityType === 'product' && <div className="loyalty-exclusion-manager__filters" aria-label="Filtros de productos">
            <span>Filtrar productos:</span>
            {categoryFilter ? <button type="button" className="loyalty-exclusion-manager__filter-chip" onClick={() => {
              setCategoryFilter(null);
              if (!normalizedQuery(query)) setEmptyQueryArmed(true);
            }}>Categoría: {categoryFilter.name} <span aria-hidden="true">×</span><span className="sr-only"> quitar filtro</span></button>
              : <span>sin categoría</span>}
            {laboratoryFilter ? <button type="button" className="loyalty-exclusion-manager__filter-chip" onClick={() => {
              setLaboratoryFilter(null);
              if (!normalizedQuery(query)) setEmptyQueryArmed(true);
            }}>Laboratorio: {laboratoryFilter.name} <span aria-hidden="true">×</span><span className="sr-only"> quitar filtro</span></button>
              : <span>sin laboratorio</span>}
          </div>}

          {additionError && <p className="loyalty-exclusion-manager__inline-error" role="alert">{additionError}</p>}
          {searchState.status === 'too-short' && <p id="loyalty-exclusion-search-error" className="loyalty-exclusion-manager__hint" role="status">Escribe al menos tres caracteres. No se consultó el catálogo.</p>}
          {searchState.status === 'idle' && <p className="loyalty-exclusion-manager__hint" role="status">La consulta vacía no está activa. Usa Buscar para cargar una página del catálogo.</p>}
          {searchState.status === 'error' && <div className="loyalty-exclusion-manager__inline-error" role="alert">
            <p>{searchState.error}</p>
            <button type="button" className="ui-button" onClick={retrySearch}>Reintentar consulta</button>
          </div>}
          {searchState.cursorReset && <p className="loyalty-exclusion-manager__hint" role="status">El cursor dejó de corresponder a este filtro; se reinició la lista con la respuesta actual de Cloud.</p>}
          {searchState.status === 'loading' && <p className="loyalty-exclusion-manager__loading" role="status">Consultando catálogo Cloud…</p>}
          {searchState.status === 'ready' && results.length === 0 && <p className="loyalty-exclusion-manager__empty-results" role="status">No encontramos coincidencias en esta búsqueda. Puedes cambiar el texto o los filtros.</p>}
          {searchState.verified && results.length > 0 && <>
            <p className="loyalty-exclusion-manager__result-count" role="status">{results.length} resultados cargados. No se muestra un total del catálogo.</p>
            <ul className="loyalty-exclusion-manager__results" aria-label={`Resultados de ${TYPE_LABELS[entityType].toLowerCase()}`}>
              {results.map((item, index) => {
                const alreadyAdded = (idsByType?.[entityType] || []).includes(item.id);
                const selectable = isSelectableCatalogResult(item);
                const atLimit = (idsByType?.[entityType]?.length || 0) >= LOYALTY_EXCLUSION_LIMIT;
                const canAdd = selectable && !alreadyAdded
                  && (idsByType?.[entityType]?.length || 0) < LOYALTY_EXCLUSION_LIMIT;
                return <li key={`${entityType}:${item.id}:${index}`} className="loyalty-exclusion-manager__result">
                  <div className="loyalty-exclusion-manager__result-copy">
                    <strong>{item.name}</strong>
                    <span className={selectable ? 'loyalty-exclusion-manager__state is-selectable' : 'loyalty-exclusion-manager__state'}>
                      {item.evidenceConflict === true
                        ? `${STATE_LABELS[item.status] || 'Estado no confirmado'}; evidencia de páginas contradictoria, no seleccionable`
                        : selectable
                          ? 'Activo y elegible para una exclusión nueva'
                          : `${STATE_LABELS[item.status] || 'Estado no confirmado'}; no seleccionable`}
                    </span>
                    {entityType === 'product' && <div className="loyalty-exclusion-manager__metadata">
                      {item.category?.name && <span>Categoría: {item.category.name}</span>}
                      {item.laboratory?.name && <span>Laboratorio: {item.laboratory.name}</span>}
                      {item.barcode && <span>Código de barras: {item.barcode}</span>}
                      {item.sku && <span>SKU: {item.sku}</span>}
                      {item.presentation && <span>Presentación: {item.presentation}</span>}
                      {item.activeSubstance && <span>Sustancia activa: {item.activeSubstance}</span>}
                      {item.matchedAlias && <span>Coincidencia de laboratorio por alias Cloud: {item.matchedAlias}</span>}
                    </div>}
                    {entityType === 'laboratory' && item.matchedAlias && <span>Alias reconocido por Cloud: {item.matchedAlias}</span>}
                  </div>
                  <div className="loyalty-exclusion-manager__result-actions">
                    {entityType !== 'product' && <button
                      type="button"
                      className="ui-button"
                      onClick={() => chooseFilter(entityType, item)}
                    >Usar como filtro de productos</button>}
                    {alreadyAdded
                      ? <span className="loyalty-exclusion-manager__already-added" role="status">Ya agregado</span>
                      : canAdd && !authorityLost && !readOnly && !saving
                        ? <button type="button" className="ui-button ui-button--primary" onClick={() => addItem(entityType, item)}>Agregar al borrador</button>
                        : <span className="loyalty-exclusion-manager__cannot-add">{readOnly || saving ? 'Solo lectura' : selectable && atLimit ? 'Límite 500 alcanzado' : 'No se puede añadir'}</span>}
                  </div>
                </li>;
              })}
            </ul>
          </>}
          {loadingMore && <p className="loyalty-exclusion-manager__loading" role="status">Cargando la siguiente página…</p>}
          {searchState.verified && searchState.nextCursor && <button
            type="button"
            className="ui-button loyalty-exclusion-manager__more"
            disabled={authorityLost || loadingMore}
            aria-busy={loadingMore}
            onClick={() => void loadNextPage()}
          >{loadingMore ? 'Cargando…' : 'Cargar más resultados'}</button>}
        </div>

        <footer className="loyalty-exclusion-manager__dialog-footer">
          <p>{readOnly ? 'El programa está cerrado. Puedes revisar el catálogo y la política en modo de solo lectura.' : 'Cerrar conserva el borrador. Guarda la política para confirmar los cambios en Cloud.'}</p>
          <button type="button" className="ui-button ui-button--primary" onClick={close}>Listo; conservar borrador</button>
        </footer>
      </section>
    </div>,
    document.body
  );

  return <section className="loyalty-exclusion-manager" aria-labelledby="loyalty-exclusions-title">
    <div className="loyalty-exclusion-manager__summary-header">
      <div>
        <h4 id="loyalty-exclusions-title">Exclusiones de productos, categorías y laboratorios</h4>
        <p>Las referencias históricas se conservan como fueron guardadas. Las nuevas selecciones deben confirmarse en Cloud.</p>
      </div>
      <button
        ref={triggerRef}
        type="button"
        className="ui-button ui-button--primary loyalty-exclusion-manager__open"
        aria-haspopup="dialog"
        disabled={authorityLost}
        onClick={() => {
          setEmptyQueryArmed(!normalizedQuery(query));
          setOpen(true);
        }}
      >{readOnly ? 'Consultar catálogo' : 'Administrar exclusiones'}</button>
    </div>
    <div className="loyalty-exclusion-manager__counts" aria-label="Conteo de exclusiones">
      {LOYALTY_EXCLUSION_TYPES.map((type) => <span key={type}><strong>{TYPE_LABELS[type]}</strong> {counts[type]}/500</span>)}
    </div>
    {!hasStoredIds && <p className="loyalty-exclusion-manager__empty-stored">No hay exclusiones guardadas en esta política.</p>}
    {hasStoredIds && <>
      {resolution.status === 'loading' && <p className="loyalty-exclusion-manager__resolution-note" role="status" aria-busy="true">Verificando nombres y estados con Cloud…</p>}
      {resolution.status === 'error' && <p className="loyalty-exclusion-manager__resolution-error" role="status">{resolution.error || 'No se pudieron verificar las referencias en Cloud.'} La política no cambió.</p>}
      <div className="loyalty-exclusion-manager__stored-groups">
        {LOYALTY_EXCLUSION_TYPES.filter((type) => counts[type] > 0).map((type) => <section key={type} aria-label={TYPE_LABELS[type]}>
          <h5>{TYPE_LABELS[type]} ({counts[type]})</h5>
          {renderStoredItems(type)}
        </section>)}
      </div>
    </>}
    {dialog}
  </section>;
}
