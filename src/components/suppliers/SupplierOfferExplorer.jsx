import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { ArrowRight, Clock3, Search, Star, WifiOff, X } from 'lucide-react';
import {
  getSupplierHistoricalBarcodeOffers,
  querySupplierOffersByBarcode,
  searchSupplierOffersByName,
  subscribeSupplierCatalogChanges
} from '../../services/suppliers/supplierCatalogRepository';
import { captureSupplierCatalogHandle } from '../../services/suppliers/supplierCatalogPolicy';
import { assessSupplierOffer, compareSupplierBarcodeOffers, compareSupplierOfferHistory } from '../../services/suppliers/supplierOfferComparison';
import { getSupplierListValidityStatus } from '../../services/suppliers/supplierImportRules';
import './SupplierOfferExplorer.css';

const NAME_PAGE_SIZE = 10;
const COMPARISON_PAGE_SIZE = 30;
const EXACT_PAGE_SIZE = 100;
const EXACT_COMPARISON_LIMIT = 500;
const LOCAL_STATE_VERSION = 2;
const EMPTY_ROWS = Object.freeze([]);
const currencyFormatters = new Map();
const VALIDITY_LABELS = Object.freeze({
  current: 'Vigente', future: 'Futura', expired: 'Vencida',
  unconfirmed: 'Vigencia no confirmada', incomplete: 'Incompleta', archived: 'Archivada'
});

const scopedStorageKey = (access) => `lanzo:supplier-catalog:local:${LOCAL_STATE_VERSION}:${JSON.stringify([
  access?.tenant?.opaqueId || '', access?.tenant?.generation || 0,
  access?.databaseName || access?.tenant?.databaseName || '', access?.deviceRef || '',
  access?.actorKey || '', access?.sessionId || ''
])}`;

const readLocalState = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}');
    return {
      scope: key,
      favorites: Array.isArray(value.favorites) ? value.favorites.filter((item) => item && typeof item.barcode === 'string') : [],
      recent: Array.isArray(value.recent) ? value.recent.filter((item) => item && typeof item.value === 'string') : [],
      acknowledgedNotices: Array.isArray(value.acknowledgedNotices) ? value.acknowledgedNotices.filter((item) => typeof item === 'string') : []
    };
  } catch {
    return { scope: key, favorites: [], recent: [], acknowledgedNotices: [] };
  }
};

const money = (value, currency) => {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) return 'Sin precio acreditado';
  try {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return `${value} ${currency || ''}`.trim();
    let formatter = currencyFormatters.get(currency);
    if (!formatter) {
      formatter = new Intl.NumberFormat('es-MX', { style: 'currency', currency, maximumFractionDigits: 2 });
      currencyFormatters.set(currency, formatter);
    }
    return formatter.format(amount);
  } catch {
    return `${value} ${currency || ''}`.trim();
  }
};

const promotionLabel = (offer, today) => {
  if (!offer?.promotion && !offer?.promotionPeriod) return 'Sin promoción acreditada';
  if (offer.promotionValidityState !== 'confirmed') return 'Promoción con vigencia sin confirmar';
  if (today && today < offer.promotionValidFrom) return 'Promoción futura';
  if (today && today > offer.promotionValidTo) return 'Promoción vencida';
  return 'Promoción vigente';
};

const safeFilename = (value) => [...String(value || 'Archivo sin nombre')]
  .filter((character) => character.charCodeAt(0) > 0x1f && character.charCodeAt(0) !== 0x7f)
  .join('').slice(0, 120);
const dateDistance = (from, to) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return null;
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
};

const SupplierOfferSearchInput = memo(forwardRef(function SupplierOfferSearchInput({ loading, onInputStart, onSearch }, ref) {
  const [hasTerm, setHasTerm] = useState(false);
  const [inputMode, setInputMode] = useState('search');
  const inputElement = useRef(null);
  const debounceTimer = useRef(null);
  const isEditing = useRef(false);

  useEffect(() => () => clearTimeout(debounceTimer.current), []);

  const submitValue = useCallback((value) => {
    const nextValue = String(value || '');
    clearTimeout(debounceTimer.current);
    isEditing.current = false;
    if (inputElement.current) inputElement.current.value = nextValue;
    setHasTerm(Boolean(nextValue));
    setInputMode(/^\d+$/.test(nextValue) ? 'numeric' : 'search');
    onInputStart();
    onSearch(nextValue);
  }, [onInputStart, onSearch]);

  useImperativeHandle(ref, () => ({ submitValue }), [submitValue]);

  const handleChange = (value) => {
    if (!isEditing.current) {
      isEditing.current = true;
      onInputStart();
    }
    setHasTerm(Boolean(value));
    const nextInputMode = /^\d+$/.test(value) ? 'numeric' : 'search';
    setInputMode((current) => current === nextInputMode ? current : nextInputMode);
    clearTimeout(debounceTimer.current);
    if (!value.trim()) {
      isEditing.current = false;
      onSearch('');
      return;
    }
    debounceTimer.current = window.setTimeout(() => {
      isEditing.current = false;
      onSearch(value);
    }, 180);
  };

  return <form className="supplier-offer-search" role="search" onSubmit={(event) => {
    event.preventDefault();
    clearTimeout(debounceTimer.current);
    isEditing.current = false;
    const value = inputElement.current?.value || '';
    setHasTerm(Boolean(value));
    onSearch(value);
  }}>
    <label htmlFor="supplier-offer-query">Código de barras o descripción</label>
    <div className="supplier-offer-search__field">
      <Search size={21} aria-hidden="true" />
      <input id="supplier-offer-query" ref={inputElement} defaultValue="" onChange={(event) => handleChange(event.target.value)}
        placeholder="Escanea o escribe un producto" autoComplete="off" autoCapitalize="off" spellCheck="false"
        inputMode={inputMode} aria-describedby="supplier-offer-search-hint" />
      {hasTerm && <button type="button" className="supplier-offer-search__clear" aria-label="Limpiar búsqueda"
        onClick={() => submitValue('')}><X size={18} /></button>}
      <button type="submit" className="supplier-offer-search__submit" disabled={loading || !hasTerm}>
        {loading ? 'Buscando…' : 'Buscar'}
      </button>
    </div>
    <small id="supplier-offer-search-hint">Código exacto o inicio de la descripción. Un lector que escribe y confirma con Enter funciona en este campo.</small>
  </form>;
}));

const getExpiryNotices = (lists, today, timeZone) => {
  if (!today) return [];
  return lists.flatMap((list) => {
    if (list.status !== 'published' || !list.validTo) return [];
    const status = getSupplierListValidityStatus(list, today, timeZone);
    const days = dateDistance(today, list.validTo);
    if (status === 'expired') return [{ ...list, noticeState: 'expired', noticeId: `${list.supplierId}:${list.id}:${list.version || ''}` }];
    if (status === 'current' && days !== null && days <= 14) {
      return [{ ...list, noticeState: 'upcoming', days, noticeId: `${list.supplierId}:${list.id}:${list.version || ''}` }];
    }
    return [];
  }).sort((left, right) => {
    if (left.noticeState !== right.noticeState) return left.noticeState === 'expired' ? -1 : 1;
    return String(left.validTo).localeCompare(String(right.validTo));
  });
};

const OfferDetails = memo(function OfferDetails({ row, today, timeZone, accessKey, recommended = false, onCompare }) {
  const [historyState, setHistoryState] = useState({ status: 'idle', lists: [] });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { offer, list, supplier } = row;
  const assessment = row.assessment || assessSupplierOffer({ offer, list, today, timeZone });
  const historyScope = `${accessKey}:${offer.id}`;
  const visibleHistoryState = historyState.scope === historyScope ? historyState : { status: 'idle', lists: [] };
  const history = useMemo(() => compareSupplierOfferHistory({
    currentRow: { ...row, assessment }, historicalLists: visibleHistoryState.lists
  }), [row, assessment, visibleHistoryState.lists]);
  const loadHistory = async () => {
    if (!/^[0-9]+$/.test(offer?.barcode || '') || offer?.barcodeState !== 'valid'
      || list?.status !== 'published' || !['idle', 'error'].includes(visibleHistoryState.status)) return;
    setHistoryState({ scope: historyScope, status: 'loading', lists: [] });
    try {
      const handle = captureSupplierCatalogHandle();
      const lists = await getSupplierHistoricalBarcodeOffers(handle, supplier.id, offer.barcode, { limit: 8 });
      handle.assertCurrent();
      setHistoryState({ scope: historyScope, status: 'ready', lists });
    } catch {
      setHistoryState({ scope: historyScope, status: 'error', lists: [] });
    }
  };
  return <article className={`supplier-offer-card${recommended ? ' is-recommended' : ''}`}>
    <div className="supplier-offer-card__top">
      <div className="supplier-offer-card__identity">
        <strong>{supplier?.name || list?.supplierName || 'Proveedor no disponible'}</strong>
        {recommended && <span className="supplier-offer-badge supplier-offer-badge--best">Mejor precio vigente</span>}
      </div>
      <div className="supplier-offer-card__price">
        <strong>{money(offer?.finalPrice?.amount, offer?.currency)}</strong>
        {offer?.listPrice?.amount && offer.listPrice.amount !== offer?.finalPrice?.amount
          && <small>Lista {money(offer.listPrice.amount, offer.currency)}</small>}
      </div>
    </div>
    <p className="supplier-offer-card__description">{offer?.description || 'Descripción incompleta'}
      {offer?.presentation ? <span> · {offer.presentation}</span> : null}</p>
    <div className="supplier-offer-card__facts">
      <span className={`supplier-offer-badge supplier-offer-badge--${assessment.listStatus}`}>{VALIDITY_LABELS[assessment.listStatus]}</span>
      <span>{list?.validFrom || list?.validTo ? `${list.validFrom || '—'} a ${list.validTo || '—'}` : 'Vigencia no confirmada'}</span>
      {offer?.promotion && <span className="supplier-offer-card__promo">{offer.promotion}</span>}
    </div>
    {assessment.reason !== 'Vigente' && <p className="supplier-offer-card__warning">{assessment.reason}</p>}
    <details className="supplier-offer-card__details" onToggle={(event) => {
      const open = event.currentTarget.open;
      setDetailsOpen(open);
      if (open) void loadHistory();
    }}>
      <summary>Archivo y datos de origen</summary>
      {detailsOpen && <>
        <dl>
          <div><dt>Archivo</dt><dd>{safeFilename(list?.filename)}</dd></div>
          <div><dt>Versión</dt><dd>{list?.version ?? '—'}</dd></div>
          <div><dt>Moneda</dt><dd>{offer?.currency || list?.currency || 'Sin confirmar'}</dd></div>
          <div><dt>Precio de lista</dt><dd>{money(offer?.listPrice?.amount, offer?.currency)}</dd></div>
          <div><dt>Precio final</dt><dd>{money(offer?.finalPrice?.amount, offer?.currency)}</dd></div>
          <div><dt>Promoción</dt><dd>{offer?.promotion || offer?.promotionPeriod || 'Sin promoción acreditada'}</dd></div>
          {(offer?.promotion || offer?.promotionPeriod) && <div><dt>Vigencia de promoción</dt>
            <dd>{promotionLabel(offer, today)} · {offer.promotionValidFrom || '—'} a {offer.promotionValidTo || '—'}</dd></div>}
          <div><dt>Vigencia de lista</dt><dd>{list?.validFrom || '—'} a {list?.validTo || '—'} · {list?.businessTimeZone || timeZone || 'zona sin confirmar'}</dd></div>
        </dl>
        {offer?.barcodeState !== 'valid' && <p className="supplier-offer-card__warning">Código ausente o sin verificar. Esta oferta no participa en la comparación.</p>}
        {offer?.barcodeState === 'valid' && onCompare && <button type="button" className="supplier-offer-link" onClick={() => onCompare(offer.barcode)}>
          Comparar todas las ofertas de {offer.barcode} <ArrowRight size={16} aria-hidden="true" />
        </button>}
        {offer?.barcodeState === 'valid' && list?.status === 'published' && <section className="supplier-offer-history" aria-label="Variación histórica local">
          <strong>Variación histórica local</strong>
          {visibleHistoryState.status === 'loading' && <p>Consultando versiones archivadas…</p>}
          {visibleHistoryState.status === 'error' && <p>No se pudo consultar el historial local. Vuelve a abrir los detalles para reintentar.</p>}
          {visibleHistoryState.status === 'ready' && history.state === 'comparable' && <p>
            Desde el precio final publicado en la versión {history.comparison.list.version ?? '—'}:
            {' '}{money(history.comparison.previousAmount, history.comparison.currency)} a{' '}
            {money(history.comparison.currentAmount, history.comparison.currency)}
            {' '}({new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1, signDisplay: 'always' }).format(Number(history.comparison.change))}{' '}{history.comparison.currency}
            {history.comparison.changePercent !== null ? `, ${history.comparison.changePercent}%` : ''}).
            <small>Versión histórica archivada; no es una oferta vigente.</small>
          </p>}
          {visibleHistoryState.status === 'ready' && history.state !== 'comparable' && <p>
            {history.state === 'no-history'
              ? 'No hay versiones archivadas para este proveedor y código.'
              : 'No hay una versión archivada con la misma presentación, moneda e identidad acreditada.'}
          </p>}
        </section>}
      </>}
    </details>
  </article>;
});

function ExpiryNoticePanel({ lists, today, timeZone, localState, onAcknowledge }) {
  const notices = useMemo(() => getExpiryNotices(lists, today, timeZone), [lists, today, timeZone]);
  const acknowledged = new Set(localState.acknowledgedNotices);
  const unread = notices.filter((notice) => !acknowledged.has(notice.noticeId));
  const upcoming = notices.filter((notice) => notice.noticeState === 'upcoming');
  const next = upcoming[0];
  return <section className="supplier-expiry-panel" aria-label="Avisos locales de vigencia">
    <div className="supplier-expiry-panel__summary">
      <Clock3 size={20} aria-hidden="true" />
      <div>
        <strong>{unread.length ? `${unread.length} aviso${unread.length === 1 ? '' : 's'} por revisar` : 'Vigencias de listas'}</strong>
        <span>{next ? `${next.supplierName} vence ${next.days === 0 ? 'hoy' : `en ${next.days} día${next.days === 1 ? '' : 's'}`}.`
          : notices.length ? `${notices.filter((notice) => notice.noticeState === 'expired').length} lista(s) vencida(s).`
            : 'No hay vencimientos próximos ni listas vencidas.'}</span>
      </div>
    </div>
    {notices.length > 0 && <details className="supplier-expiry-panel__details">
      <summary>Ver avisos ({notices.length})</summary>
      <ul>
        {notices.map((notice) => <li key={notice.noticeId} className={notice.noticeState === 'expired' ? 'is-expired' : ''}>
          <div><strong>{notice.supplierName} · lista v{notice.version}</strong>
            <span>{notice.noticeState === 'expired'
              ? `Venció el ${notice.validTo}. Consulta si recibiste una actualización.`
              : notice.days === 0 ? 'Vence hoy.' : `Vence en ${notice.days} día${notice.days === 1 ? '' : 's'} (${notice.validTo}).`}</span></div>
          {!acknowledged.has(notice.noticeId) && <button type="button" className="supplier-offer-link" onClick={() => onAcknowledge(notice.noticeId)}>Marcar revisado</button>}
        </li>)}
      </ul>
      <small>Se calculan en este dispositivo al abrir Proveedores. No envían avisos cuando la app está cerrada.</small>
    </details>}
  </section>;
}

function SupplierOfferExplorer({ access, accessKey, today, timeZone, suppliers = [], publishedLists = [], onManage = () => {} }) {
  const storageKey = scopedStorageKey(access);
  const [localState, setLocalState] = useState(() => readLocalState(storageKey));
  const [stateAccessKey, setStateAccessKey] = useState(accessKey);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('all');
  const [validityFilter, setValidityFilter] = useState('all');
  const [commercialFilter, setCommercialFilter] = useState('all');
  const [detailPage, setDetailPage] = useState(0);
  const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const requestGeneration = useRef(0);
  const activeQueryRef = useRef(null);
  const searchInputRef = useRef(null);
  const currentAccessKey = useRef(accessKey);
  const resultRef = useRef(result);
  currentAccessKey.current = accessKey;
  resultRef.current = result;

  const updateLocalState = useCallback((transform) => {
    setLocalState((current) => {
      const base = current.scope === storageKey ? current : readLocalState(storageKey);
      const next = { ...transform(base), scope: storageKey };
      try {
        localStorage.setItem(storageKey, JSON.stringify({ favorites: next.favorites,
          recent: next.recent, acknowledgedNotices: next.acknowledgedNotices }));
      } catch { /* Browsing remains usable if local preference storage is unavailable. */ }
      return next;
    });
  }, [storageKey]);

  const favorites = localState.scope === storageKey ? localState.favorites : [];
  const recent = localState.scope === storageKey ? localState.recent : [];
  const visibleLocalState = localState.scope === storageKey ? localState : {
    favorites: [], recent: [], acknowledgedNotices: []
  };

  const executeSearch = useCallback(async (queryValue, { after = null, page = 0, appendExact = false } = {}) => {
    const query = String(queryValue || '').trim();
    const barcodeMode = /^\d+$/.test(query);
    if (!query || (!barcodeMode && query.length < 2)) {
      requestGeneration.current += 1;
      activeQueryRef.current = null;
      setResult(null);
      setSearchError(query ? 'Escribe al menos dos caracteres para buscar por descripción.' : '');
      setLoading(false);
      return;
    }
    const token = ++requestGeneration.current;
    const authorizedKey = accessKey;
    const previous = resultRef.current;
    const cursors = previous?.query === query && previous?.kind === (barcodeMode ? 'barcode' : 'name')
      ? [...(previous.cursors || [null])] : [null];
    cursors[page] = after || null;
    activeQueryRef.current = { query, accessKey: authorizedKey };
    setLoading(true);
    setSearchError('');
    setDetailPage(0);
    // Keep the current page mounted while a continuation is loading. A new
    // search and authority/catalog invalidations clear it before reaching here.
    if (!appendExact && page === 0) setResult(null);
    try {
      const handle = captureSupplierCatalogHandle();
      const lookup = async (cursor, nextPage) => barcodeMode
        ? querySupplierOffersByBarcode(handle, query, { after: cursor, page: nextPage, pageSize: EXACT_PAGE_SIZE })
        : searchSupplierOffersByName(handle, query, { after: cursor, page: nextPage, pageSize: NAME_PAGE_SIZE });
      let first;
      if (appendExact && resultRef.current?.kind === 'barcode') {
        first = await lookup(after, page);
      } else {
        first = await lookup(after, page);
      }
      handle.assertCurrent();
      const rows = appendExact && resultRef.current?.kind === 'barcode'
        ? [...resultRef.current.rows, ...first.rows] : [...first.rows];
      let cursor = first.nextCursor;
      let hasMore = first.hasNextPage;
      let nextPage = page + 1;
      if (barcodeMode && !appendExact) {
        while (hasMore && rows.length < EXACT_COMPARISON_LIMIT) {
          const next = await lookup(cursor, nextPage);
          handle.assertCurrent();
          if (token !== requestGeneration.current || authorizedKey !== currentAccessKey.current) return;
          rows.push(...next.rows);
          cursor = next.nextCursor;
          hasMore = next.hasNextPage;
          nextPage += 1;
        }
      }
      handle.assertCurrent();
      if (token !== requestGeneration.current || authorizedKey !== currentAccessKey.current) return;
      setResult({ query, kind: barcodeMode ? 'barcode' : 'name', accessKey: authorizedKey, rows, page,
        nextCursor: cursor, cursors, hasMore, complete: !hasMore });
      if (!appendExact) updateLocalState((current) => ({ ...current, recent: [
        { value: query, kind: barcodeMode ? 'barcode' : 'name' },
        ...current.recent.filter((item) => item.value !== query)
      ].slice(0, 6) }));
    } catch (caught) {
      if (token === requestGeneration.current && authorizedKey === currentAccessKey.current) {
        setSearchError(caught?.code === 'SUPPLIER_CONTEXT_STALE'
          ? 'La sesión o el negocio cambió. Vuelve a buscar para actualizar los precios.'
          : 'No se pudieron consultar las listas locales. Intenta de nuevo.');
        setResult(null);
      }
    } finally {
      if (token === requestGeneration.current && authorizedKey === currentAccessKey.current) setLoading(false);
    }
  }, [accessKey, updateLocalState]);

  const handleSearchInputStart = useCallback(() => {
    requestGeneration.current += 1;
    activeQueryRef.current = null;
    setResult(null);
    setLoading(false);
    setSearchError('');
    setDetailPage(0);
  }, []);

  useEffect(() => {
    requestGeneration.current += 1;
    activeQueryRef.current = null;
    setResult(null);
    setLoading(false);
    setSearchError('');
    setSupplierFilter('all');
    setValidityFilter('all');
    setCommercialFilter('all');
    setDetailPage(0);
    setStateAccessKey(accessKey);
    setLocalState(readLocalState(storageKey));
  }, [accessKey, storageKey]);

  useEffect(() => {
    const handle = (() => { try { return captureSupplierCatalogHandle(); } catch { return null; } })();
    if (!handle) return undefined;
    const revalidate = () => {
      const current = activeQueryRef.current;
      if (current?.query && current.accessKey === currentAccessKey.current && currentAccessKey.current === accessKey) {
        setResult(null);
        void executeSearch(current.query);
      }
    };
    const unsubscribe = subscribeSupplierCatalogChanges(handle, revalidate);
    const onResume = () => { if (document.visibilityState !== 'hidden') revalidate(); };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('focus', onResume);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('focus', onResume);
    };
  }, [accessKey, executeSearch]);

  useEffect(() => {
    const online = () => setIsOnline(true);
    const offline = () => setIsOnline(false);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', offline); };
  }, []);

  useEffect(() => {
    const activeNoticeIds = new Set(getExpiryNotices(publishedLists, today, timeZone).map((item) => item.noticeId));
    if (localState.scope !== storageKey) return;
    const nextIds = localState.acknowledgedNotices.filter((id) => activeNoticeIds.has(id));
    if (nextIds.length !== localState.acknowledgedNotices.length) {
      updateLocalState((current) => ({ ...current, acknowledgedNotices: nextIds }));
    }
  }, [publishedLists, today, timeZone, localState.scope, localState.acknowledgedNotices, storageKey, updateLocalState]);

  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === storageKey) setLocalState(readLocalState(storageKey));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [storageKey]);

  const stateMatchesAuthority = stateAccessKey === accessKey;
  const visibleResult = stateMatchesAuthority && result?.accessKey === accessKey ? result : null;
  const visibleLoading = stateMatchesAuthority && loading;
  const visibleSearchError = stateMatchesAuthority ? searchError : '';
  const allRows = visibleResult?.rows || EMPTY_ROWS;
  const assessedRows = useMemo(() => allRows.map((row) => ({ ...row,
    assessment: assessSupplierOffer({ offer: row.offer, list: row.list, today, timeZone }) })), [allRows, today, timeZone]);
  const filteredRows = useMemo(() => assessedRows.filter((row) => (
    (supplierFilter === 'all' || row.supplier?.id === supplierFilter || row.list?.supplierId === supplierFilter)
    && (validityFilter === 'all' || row.assessment.listStatus === validityFilter)
    && (commercialFilter === 'all' || (commercialFilter === 'complete' ? row.assessment.commercialComplete : !row.assessment.commercialComplete))
  )), [assessedRows, supplierFilter, validityFilter, commercialFilter]);
  const comparison = useMemo(() => visibleResult?.kind === 'barcode'
    ? compareSupplierBarcodeOffers({ rows: filteredRows, barcode: visibleResult.query, today, timeZone, complete: visibleResult.complete })
    : null, [visibleResult, filteredRows, today, timeZone]);
  const hasFilters = supplierFilter !== 'all' || validityFilter !== 'all' || commercialFilter !== 'all';
  const supplierOptions = useMemo(() => {
    const byId = new Map(suppliers.map((supplier) => [supplier.id, supplier]));
    for (const row of allRows) if (row.supplier?.id) byId.set(row.supplier.id, row.supplier);
    return [...byId.values()].filter((supplier) => supplier.status === 'active')
      .sort((left, right) => String(left.name).localeCompare(String(right.name), 'es-MX'));
  }, [suppliers, allRows]);

  const searchFavorite = (favorite) => searchInputRef.current?.submitValue(favorite.barcode);
  const compareBarcode = useCallback((barcode) => searchInputRef.current?.submitValue(barcode), []);
  const toggleFavorite = (row) => {
    if (row.offer?.barcodeState !== 'valid' || !/^\d+$/.test(row.offer?.barcode || '')) return;
    const barcode = row.offer.barcode;
    const isFavorite = favorites.some((item) => item.barcode === barcode);
    updateLocalState((current) => ({ ...current, favorites: isFavorite
      ? current.favorites.filter((item) => item.barcode !== barcode)
      : [{ barcode, label: row.offer.description || barcode }, ...current.favorites.filter((item) => item.barcode !== barcode)].slice(0, 20) }));
  };
  const acknowledgeNotice = (noticeId) => updateLocalState((current) => ({ ...current,
    acknowledgedNotices: [...new Set([...current.acknowledgedNotices, noticeId])] }));
  const loadMoreExact = () => {
    if (!result?.hasMore || result.rows.length >= EXACT_COMPARISON_LIMIT) return;
    void executeSearch(result.query, { after: result.nextCursor, page: result.page + 1, appendExact: true });
  };
  const loadNamePage = (nextPage, after) => {
    if (!result || result.kind !== 'name') return;
    void executeSearch(result.query, { after, page: nextPage });
  };

  const visibleDetails = filteredRows.slice(detailPage * NAME_PAGE_SIZE, (detailPage + 1) * NAME_PAGE_SIZE);
  const detailPages = Math.max(1, Math.ceil(filteredRows.length / COMPARISON_PAGE_SIZE));
  const comparisonPage = useMemo(() => {
    if (!comparison) return { groups: [], separate: [] };
    const pageStart = detailPage * COMPARISON_PAGE_SIZE;
    const pageEnd = pageStart + COMPARISON_PAGE_SIZE;
    let offset = 0;
    const groups = comparison.groups.map((group) => {
      const groupStart = offset;
      offset += group.offers.length;
      const start = Math.max(0, pageStart - groupStart);
      const end = Math.min(group.offers.length, Math.max(0, pageEnd - groupStart));
      return { ...group, pageOffers: group.offers.slice(start, end) };
    }).filter((group) => group.pageOffers.length > 0);
    const separateStart = offset;
    const start = Math.max(0, pageStart - separateStart);
    const end = Math.min(comparison.separate.length, Math.max(0, pageEnd - separateStart));
    return { groups, separate: comparison.separate.slice(start, end) };
  }, [comparison, detailPage]);
  const resultSupplierNames = useMemo(() => new Map(allRows.map((row) => [row.list?.supplierId,
    row.supplier?.name || row.list?.supplierName])), [allRows]);

  return <section className="supplier-offer-explorer" aria-labelledby="supplier-explorer-title">
    <div className="supplier-offer-explorer__heading">
      <div><p className="supplier-offer-explorer__eyebrow">Consulta de compra</p><h2 id="supplier-explorer-title">Encuentra y compara ofertas</h2>
        <p>Busca por código o descripción. Los precios y las listas se consultan localmente.</p></div>
      {!isOnline && <span className="supplier-offer-explorer__offline"><WifiOff size={16} aria-hidden="true" /> Sin conexión · consulta local</span>}
    </div>
    <SupplierOfferSearchInput key={accessKey} ref={searchInputRef} loading={visibleLoading}
      onInputStart={handleSearchInputStart} onSearch={executeSearch} />

    <div className="supplier-offer-shortcuts">
      {favorites.length > 0 && <div className="supplier-offer-shortcuts__group"><span><Star size={15} fill="currentColor" aria-hidden="true" /> Favoritos</span>
        {favorites.slice(0, 5).map((favorite) => <button key={favorite.barcode} type="button" onClick={() => searchFavorite(favorite)} title={favorite.label}>
          {favorite.label.slice(0, 24)} · {favorite.barcode}</button>)}</div>}
      {recent.length > 0 && <div className="supplier-offer-shortcuts__group"><span>Recientes</span>
        {recent.slice(0, 4).map((item) => <button key={`${item.kind}:${item.value}`} type="button" onClick={() => searchInputRef.current?.submitValue(item.value)}>
          {item.value}</button>)}</div>}
    </div>

    <div className="supplier-offer-filters" aria-label="Filtros de consulta">
      <label>Proveedor<select value={stateMatchesAuthority ? supplierFilter : 'all'} onChange={(event) => { setSupplierFilter(event.target.value); setDetailPage(0); }}>
        <option value="all">Todos</option>{supplierOptions.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}
      </select></label>
      <label>Vigencia de lista<select value={stateMatchesAuthority ? validityFilter : 'all'} onChange={(event) => { setValidityFilter(event.target.value); setDetailPage(0); }}>
        <option value="all">Todas</option><option value="current">Vigentes</option><option value="expired">Vencidas</option>
        <option value="future">Futuras</option><option value="unconfirmed">Sin confirmar</option><option value="incomplete">Incompletas</option>
      </select></label>
      <label>Información comercial<select value={stateMatchesAuthority ? commercialFilter : 'all'} onChange={(event) => { setCommercialFilter(event.target.value); setDetailPage(0); }}>
        <option value="all">Toda</option><option value="complete">Completa</option><option value="incomplete">Incompleta</option>
      </select></label>
    </div>

    {visibleSearchError && <p className="supplier-offer-status supplier-offer-status--error" role="alert">{visibleSearchError}</p>}
    {visibleLoading && <p className="supplier-offer-status" role="status" aria-live="polite">Consultando listas publicadas en este dispositivo…</p>}
    {!visibleLoading && !visibleResult && !visibleSearchError && <p className="supplier-offer-empty">Escribe un código o una descripción para consultar precios. Los códigos conservan sus ceros iniciales.</p>}
    {!visibleLoading && visibleResult && filteredRows.length === 0 && <p className="supplier-offer-empty" role="status">No hay ofertas en esta página que coincidan con los filtros.</p>}

    {visibleResult?.kind === 'barcode' && comparison && <div className="supplier-comparison" aria-label="Comparación de ofertas por código exacto" aria-busy={visibleLoading}>
      {hasFilters && <p className="supplier-comparison__scope">Filtro activo: la recomendación se limita a las ofertas que se muestran.</p>}
      {comparison.warnings.map((warning) => <p key={warning} className="supplier-offer-status supplier-offer-status--warning">{warning}</p>)}
      {comparisonPage.groups.map((group) => <section key={group.key} className="supplier-comparison__group">
        <div className="supplier-comparison__heading"><div><h3>{group.presentation}</h3><span>{group.currency} · código {visibleResult.query}</span></div>
          <div className="supplier-comparison__actions">
            {group.offers[0]?.offer?.barcodeState === 'valid' && <button type="button" className="supplier-comparison__favorite"
              onClick={() => toggleFavorite(group.offers[0])}
              aria-label={`${favorites.some((favorite) => favorite.barcode === visibleResult.query) ? 'Quitar de favoritos' : 'Agregar a favoritos'}: ${group.offers[0].offer.description}`}>
              <Star size={18} fill={favorites.some((favorite) => favorite.barcode === visibleResult.query) ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>}
            {group.recommendation && <div className="supplier-comparison__winner"><strong>{group.recommendation}</strong>
              {group.savings !== null && <span>{group.savings === '0' ? 'Sin diferencia frente a la oferta actual más alta.'
                : `Ahorra ${money(group.savings, group.currency)} (${group.savingsPercent} %) frente a la oferta vigente más alta.`}</span>}</div>}
          </div>
        </div>
        {group.blockedReason && <p className="supplier-offer-status supplier-offer-status--warning">{group.blockedReason}</p>}
        <div className="supplier-comparison__offers">{group.pageOffers
          .map((row) => <OfferDetails key={row.offer.id} row={row} today={today} timeZone={timeZone} accessKey={accessKey}
          recommended={group.bestOffers.some((best) => best.offer.id === row.offer.id)} />)}</div>
      </section>)}
      {comparison.separate.length > 0 && <section className="supplier-comparison__group">
        <h3>Ofertas sin comparación suficiente</h3>
        <div className="supplier-comparison__offers">{comparisonPage.separate
          .map((row) => <OfferDetails key={row.offer.id} row={row} today={today} timeZone={timeZone} accessKey={accessKey} />)}</div>
      </section>}
      {visibleResult.hasMore && <div className="supplier-offer-more"><p>Hay más coincidencias exactas. No se recomienda un ganador hasta revisar todas.</p>
        <button type="button" className="btn btn-secondary" disabled={visibleLoading || visibleResult.rows.length >= EXACT_COMPARISON_LIMIT} onClick={loadMoreExact}>
          {visibleResult.rows.length >= EXACT_COMPARISON_LIMIT ? 'Límite de seguridad alcanzado' : 'Cargar 100 ofertas más'}
        </button></div>}
    </div>}

    {visibleResult?.kind === 'name' && visibleResult && <div className="supplier-name-results" aria-busy={visibleLoading}>
      {filteredRows.length > 0 && <>
        <div className="supplier-name-results__heading"><h3>Coincidencias por descripción</h3><span>{filteredRows.length} oferta(s) en esta página</span></div>
        <div className="supplier-comparison__offers">{visibleDetails.map((row) => <div key={row.offer.id} className="supplier-name-result">
          <OfferDetails row={row} today={today} timeZone={timeZone} accessKey={accessKey} onCompare={row.offer.barcodeState === 'valid' ? compareBarcode : undefined} />
          {row.offer.barcodeState === 'valid' && <button type="button" className="supplier-name-result__favorite" onClick={() => toggleFavorite(row)}
            aria-label={`${favorites.some((favorite) => favorite.barcode === row.offer.barcode) ? 'Quitar de favoritos' : 'Agregar a favoritos'}: ${row.offer.description}`}>
            <Star size={18} fill={favorites.some((favorite) => favorite.barcode === row.offer.barcode) ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>}
        </div>)}</div>
      </>}
      <div className="supplier-offer-pager">
        <button type="button" className="btn btn-secondary" disabled={visibleResult.page <= 0 || visibleLoading}
          onClick={() => loadNamePage(visibleResult.page - 1, visibleResult.cursors?.[visibleResult.page - 1] ?? null)}>Anterior</button>
        <span>Página {visibleResult.page + 1}{visibleResult.hasMore ? ' · hay más' : ''}</span>
        <button type="button" className="btn btn-secondary" disabled={!visibleResult.hasMore || visibleLoading}
          onClick={() => loadNamePage(visibleResult.page + 1, visibleResult.nextCursor)}>Siguiente</button>
      </div>
      {visibleResult.hasMore && <p className="supplier-offer-status">La búsqueda por descripción se consulta por páginas; los códigos se comparan aparte para no mezclar productos por nombre.</p>}
    </div>}

    {visibleResult?.kind === 'barcode' && filteredRows.length > COMPARISON_PAGE_SIZE && <div className="supplier-offer-pager">
      <button type="button" className="btn btn-secondary" disabled={detailPage <= 0} onClick={() => setDetailPage((page) => Math.max(0, page - 1))}>Anterior</button>
      <span>Ofertas {detailPage * COMPARISON_PAGE_SIZE + 1}–{Math.min((detailPage + 1) * COMPARISON_PAGE_SIZE, filteredRows.length)} de {filteredRows.length}</span>
      <button type="button" className="btn btn-secondary" disabled={detailPage + 1 >= detailPages} onClick={() => setDetailPage((page) => Math.min(detailPages - 1, page + 1))}>Siguiente</button>
    </div>}

    <ExpiryNoticePanel lists={publishedLists} today={today} timeZone={timeZone} localState={visibleLocalState}
      onAcknowledge={acknowledgeNotice} />
    <div className="supplier-offer-explorer__admin">
      <span>¿Necesitas actualizar una lista o consultar versiones anteriores?</span>
      <button type="button" className="supplier-offer-link" onClick={onManage}>Administrar proveedores e importaciones <ArrowRight size={16} aria-hidden="true" /></button>
    </div>
    <span className="supplier-offer-explorer__sr-only" aria-live="polite">{resultSupplierNames.size ? `${resultSupplierNames.size} proveedor(es) en la consulta.` : ''}</span>
  </section>;
}

const sameAccessScope = (left, right) => scopedStorageKey(left) === scopedStorageKey(right)
  && left?.allowed === right?.allowed && left?.code === right?.code && left?.message === right?.message;

// SupplierCatalogPage owns the import and administration state. Ignore those
// parent renders while the authority and explorer inputs remain unchanged.
export default memo(SupplierOfferExplorer, (previous, next) => (
  previous.accessKey === next.accessKey
  && sameAccessScope(previous.access, next.access)
  && previous.today === next.today
  && previous.timeZone === next.timeZone
  && previous.suppliers === next.suppliers
  && previous.publishedLists === next.publishedLists
  && previous.onManage === next.onManage
));
