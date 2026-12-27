import { useState, useMemo, useEffect, useRef } from 'react';
import { getProductAlerts } from '../../services/utils';
import { useAppStore } from '../../store/useAppStore';
import { getLicenseKeyFromDetails, isCloudProductsSyncEnabled } from '../../services/sync/syncConstants';
import { useFeatureConfig } from '../../hooks/useFeatureConfig';
import { useInventoryCatalogStore } from '../../store/useInventoryCatalogStore';
import { useCatalogReconnect } from '../../hooks/useCatalogReconnect';
import { useInventoryView } from '../../hooks/useInventoryView';
import { isBatchArchived } from '../../services/products/batchStatus';
import { searchProductsInDB } from '../../services/database';
import {
  INVENTORY_UNCATEGORIZED_FILTER,
  isInventoryCatalogEligible,
  isInventoryUncategorizedFilter
} from '../../services/products/productCatalogQueryService';
import { getAvailableStock, getCommittedStock } from '../../services/db/utils';
import { getOperationalStockSnapshot } from '../../services/inventoryStock';
import {
  getStrictExpirySaleGuard,
  isStrictExpiryBatchManagedProduct,
  resolveStrictExpiryPresentation
} from '../../services/products/strictExpirySaleGuards';
import { extractCalendarDate } from '../../utils/dateUtils';
import { formatShelfLife, getProductBatchSummaryMap, getProductCardExpiryState } from '../../services/products/productBatchSummary';
import WasteModal from './WasteModal';
import InventoryEntryModal from './InventoryEntryModal';
import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import PharmacySearchFilters from './PharmacySearchFilters';
import {
  EMPTY_PHARMACY_SEARCH_FILTERS,
  hasPharmacySearchFilters
} from '../../services/pharmacy/pharmacyProductSearch';
import ProductInventoryCard from './ProductInventoryCard';
import IndividualProductRecoveryDialog from './IndividualProductRecoveryDialog';
import usePharmacyLaboratoryCatalog from '../../hooks/usePharmacyLaboratoryCatalog';
import {
  buildProductCardDetailRows,
  canDisplayOperationalProductExpiry,
  resolveProductCardPresentation,
  shouldOfferProductWasteAction
} from './productCardPresentation';
import './ProductList.css';

// --- ICONOS SVG REUTILIZABLES ---
const Icons = {
  Search: () => (
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
  ),
  Empty: () => (
    <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#ccc" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>
  ),
  Price: () => (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="1" x2="12" y2="23"></line><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg>
  )
};

const formatDate = (value) => {
  const calendarDate = extractCalendarDate(value);
  if (!calendarDate) return null;
  const [year, month, day] = calendarDate.split('-');
  return `${day}/${month}/${year}`;
};

const CATEGORY_OPTION_PREFIX = 'category:';
const UNCATEGORIZED_OPTION_VALUE = 'inventory:uncategorized';
const PRODUCT_SEARCH_TIMEOUT_MS = 15000;

export default function ProductList({ products, categories = [], isLoading, onEdit, onDelete, onToggleStatus, onManageBatches, onOpenDailyPrice, canManageProducts = true, canManageInventory = true, canDeleteProducts = true, reviewOnly = false, historicalCostReview = false }) {
  const features = useFeatureConfig();
  const licenseKey = useAppStore((state) => getLicenseKeyFromDetails(state.licenseDetails));
  const cloudProductsEnabled = useAppStore((state) => Boolean(
    getLicenseKeyFromDetails(state.licenseDetails) && isCloudProductsSyncEnabled(state.licenseDetails)
  ));
  const businessTimeZone = useAppStore((state) => state.companyProfile?.timezone
    || state.companyProfile?.businessTimezone || null);
  const canVerifyCloud = cloudProductsEnabled && canManageProducts && canManageInventory && !reviewOnly;
  const isPharmacyBusiness = features.activeRubros?.includes('farmacia') === true;
  const { rows: laboratories, identity: laboratoryCatalogIdentity } = usePharmacyLaboratoryCatalog(isPharmacyBusiness);
  // Catalog events may reload identical laboratory rows during a receipt.
  const laboratoryRevision = useMemo(() => JSON.stringify(laboratories), [laboratories]);
  const laboratoriesById = useMemo(() => {
    const byId = new Map();
    for (const row of laboratories) {
      for (const id of [row.id, ...(row.clientIds || [])]) {
        if (id !== null && id !== undefined && id !== '') byId.set(String(id), row);
      }
    }
    return byId;
  }, [laboratories]);

  // Acciones del Store (solo paginacion/cache)
  const fetchPage = useInventoryCatalogStore((state) => state.fetchPage);
  const refreshData = useInventoryCatalogStore((state) => state.loadInitialProducts);
  const hasMore = useInventoryCatalogStore((state) => state.hasMore);
  const nextCursor = useInventoryCatalogStore((state) => state.nextCursor);
  const isGlobalLoading = useInventoryCatalogStore((state) => state.isLoading);
  const loadFirstPage = useInventoryCatalogStore((state) => state.loadFirstPage);
  const filters = useInventoryCatalogStore((state) => state.filters);
  const { reconnect, catalogLoading, catalogUnavailable } = useCatalogReconnect(loadFirstPage, filters);
  const catalogBlocked = catalogLoading || catalogUnavailable;

  const [searchTerm, setSearchTerm] = useState('');
  const [appliedSearchTerm, setAppliedSearchTerm] = useState('');
  const [pharmacyFilters, setPharmacyFilters] = useState(EMPTY_PHARMACY_SEARCH_FILTERS);
  const normalizedSearchTerm = searchTerm.trim();
  const [searchResults, setSearchResults] = useState([]);
  const [searchResultsIdentity, setSearchResultsIdentity] = useState(null);
  const [searchConnection, setSearchConnection] = useState(null);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearchError, setHasSearchError] = useState(false);
  const [searchExecution, setSearchExecution] = useState(0);
  const searchRequestId = useRef(0);
  const searchTimeout = useRef(null);
  const searchInput = useRef(null);
  const [showWaste, setShowWaste] = useState(false);
  const [productForWaste, setProductForWaste] = useState(null);
  const [productForInventoryEntry, setProductForInventoryEntry] = useState(null);
  const [productForRecovery, setProductForRecovery] = useState(null);
  const reconcile = useInventoryCatalogStore((state) => state.reconcileProductById);

  // LEER DE LA BD CENTRAL: Estado para el filtro desplegable de activos/inactivos
  const statusFilter = useInventoryCatalogStore((state) => state.filters.status || 'active');
  const categoryFilter = useInventoryCatalogStore((state) => state.filters.categoryId ?? null);
  const setFilters = useInventoryCatalogStore((state) => state.setFilters);

  useEffect(() => {
    setProductForInventoryEntry(null);
    setSearchResults([]);
    setSearchResultsIdentity(null);
    setSearchConnection(null);
    setIsSearching(false);
    setHasSearchError(false);
    setPharmacyFilters((current) => current.laboratoryId
      ? { ...current, laboratoryId: '' }
      : current);
  }, [laboratoryCatalogIdentity]);

  const categoryMap = useMemo(() => {
    return new Map(categories.map(cat => [String(cat.id), cat.name]));
  }, [categories]);

  const categoryFilterValue = categoryFilter === null
    ? ''
    : (isInventoryUncategorizedFilter(categoryFilter)
      ? UNCATEGORIZED_OPTION_VALUE
      : `${CATEGORY_OPTION_PREFIX}${categoryFilter}`);

  useEffect(() => {
    if (reviewOnly) {
      searchRequestId.current += 1;
      if (searchTimeout.current !== null) {
        window.clearTimeout(searchTimeout.current);
        searchTimeout.current = null;
      }
      setSearchResults([]);
      setSearchResultsIdentity(null);
      setIsSearching(false);
      setHasSearchError(false);
      return undefined;
    }
    if (catalogBlocked) return;
    let isActive = true;
    const requestId = ++searchRequestId.current;
    const term = appliedSearchTerm;
    const hasSearchFilters = isPharmacyBusiness && hasPharmacySearchFilters(pharmacyFilters);
    let timeoutId = null;

    if (searchTimeout.current !== null) {
      window.clearTimeout(searchTimeout.current);
      searchTimeout.current = null;
    }

    if (!term && !hasSearchFilters) {
      setSearchResults([]);
      setSearchResultsIdentity(null);
      setIsSearching(false);
      setHasSearchError(false);
      return () => {
        isActive = false;
      };
    }

    setIsSearching(true);
    setHasSearchError(false);
    timeoutId = window.setTimeout(() => {
      if (isActive && requestId === searchRequestId.current) {
        isActive = false;
        searchTimeout.current = null;
        setIsSearching(false);
        setHasSearchError(true);
        setSearchResultsIdentity(laboratoryCatalogIdentity);
        if (reconnect) setSearchResults([]);
        setSearchConnection(reconnect);
      }
    }, PRODUCT_SEARCH_TIMEOUT_MS);
    searchTimeout.current = timeoutId;

    const fetchSearchResults = async () => {
      try {
        const results = await searchProductsInDB(term, statusFilter, categoryFilter, {
          ...(isPharmacyBusiness ? { pharmacySearch: true, pharmacyFilters } : {}),
          eligible: (product) => isInventoryCatalogEligible(product, {
            status: statusFilter,
            productType: 'sellable',
            categoryId: categoryFilter
          })
        });
        if (isActive && requestId === searchRequestId.current) {
          setSearchResults(results.filter((product) => (
            isInventoryCatalogEligible(product, {
              status: statusFilter,
              productType: 'sellable',
              categoryId: categoryFilter
            })
          )));
          setSearchResultsIdentity(laboratoryCatalogIdentity);
          setHasSearchError(false);
        }
      } catch (error) {
        console.error('Error buscando productos en ProductList:', error);
        if (isActive && requestId === searchRequestId.current) {
          setHasSearchError(true);
          if (reconnect) setSearchResults([]);
          setSearchResultsIdentity(laboratoryCatalogIdentity);
        }
      } finally {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
          if (searchTimeout.current === timeoutId) searchTimeout.current = null;
        }
        if (isActive && requestId === searchRequestId.current) {
          setIsSearching(false);
          setSearchConnection(reconnect);
        }
      }
    };

    fetchSearchResults();

    return () => {
      isActive = false;
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        if (searchTimeout.current === timeoutId) searchTimeout.current = null;
      }
    };
  }, [appliedSearchTerm, catalogBlocked, categoryFilter, isPharmacyBusiness, laboratoryCatalogIdentity, laboratoryRevision, pharmacyFilters, reconnect, reviewOnly, searchExecution, statusFilter]);

  const isSearchMode = appliedSearchTerm.length > 0;
  const hasSearchFilters = isPharmacyBusiness && hasPharmacySearchFilters(pharmacyFilters);
  const isCatalogSearchActive = isSearchMode || hasSearchFilters;
  const isSearchEditPending = isSearchMode && normalizedSearchTerm !== appliedSearchTerm;
  const isSearchPending = isCatalogSearchActive && (isSearching || searchConnection !== reconnect || searchResultsIdentity !== laboratoryCatalogIdentity);
  const showSearchError = !catalogBlocked && searchConnection === reconnect && searchResultsIdentity === laboratoryCatalogIdentity && isCatalogSearchActive && hasSearchError;
  const isInitialCatalogLoading = !isCatalogSearchActive && (isLoading || isGlobalLoading) && products.length === 0;
  const displayProducts = useMemo(() => {
    if (reviewOnly) return products;
    if (catalogBlocked) return [];
    if (!isCatalogSearchActive) return products;
    if (searchConnection !== reconnect || searchResultsIdentity !== laboratoryCatalogIdentity) return [];
    return searchResults.filter((product) => isInventoryCatalogEligible(product, {
      status: statusFilter,
      productType: 'sellable',
      categoryId: categoryFilter
    }));
  }, [catalogBlocked, categoryFilter, isCatalogSearchActive, laboratoryCatalogIdentity, products, reconnect, reviewOnly, searchConnection, searchResults, searchResultsIdentity, statusFilter]);
  // A store reconciliation can replace the page without changing the observed keys.
  const visibleKeys = useMemo(() => JSON.stringify(displayProducts.map((row) => row.id).filter(Boolean)), [displayProducts]);
  const visibleProductIds = useMemo(() => JSON.parse(visibleKeys), [visibleKeys]);

  const view = useInventoryView(visibleProductIds, laboratoryCatalogIdentity);
  const cardProducts = useMemo(() => {
    if (!view?.products || reviewOnly) return displayProducts;
    // bulkGet preserves key order. Missing rows in a successful read are authoritative.
    return view.products.filter((row) => row && isInventoryCatalogEligible(row, {
      ...filters, status: statusFilter, productType: filters.productType || 'sellable', categoryId: categoryFilter
    }));
  }, [categoryFilter, displayProducts, filters, reviewOnly, statusFilter, view]);
  const batchSummaries = useMemo(() => {
    if (!view) return new Map();
    if (view.error) return new Map(visibleProductIds.map((id) => [id, { batchSummaryState: 'error' }]));
    const counts = new Map();
    for (const row of view.batches) {
      if (!isBatchArchived(row)) counts.set(row.productId, (counts.get(row.productId) || 0) + 1);
    }
    const batches = view.batches.filter((row) => row.isActive === true);
    const grouped = new Map();
    for (const batch of batches) {
      const id = batch?.productId ?? batch?.product_id;
      if (!id) continue;
      const rows = grouped.get(id) || [];
      rows.push(batch);
      grouped.set(id, rows);
    }
    const summaries = getProductBatchSummaryMap(batches);
    return new Map(cardProducts.filter((product) => product?.id).map((product) => {
      const rows = grouped.get(product.id) || [];
      const strictExpiryGuard = isStrictExpiryBatchManagedProduct(product)
        ? {
            ...getStrictExpirySaleGuard({ product, batches: rows, businessTimeZone }),
            batchRecordCount: counts.get(product.id) || 0
          }
        : null;
      return [product.id, {
        ...(summaries.get(product.id) || {}),
        strictExpiryGuard,
        strictExpiryVerificationPending: rows.some((batch) => (
          batch?.localReconciliationPending === true
          || ['pending_reconciliation', 'reconciliation_pending'].includes(batch?.localProjectionStatus)
        )),
        batchSummaryState: 'loaded'
      }];
    }));
  }, [businessTimeZone, cardProducts, view, visibleProductIds]);

  const handleOpenWaste = (product) => {
    setProductForWaste(product);
    setShowWaste(true);
  };

  const handleCloseWaste = () => {
    setProductForWaste(null);
    setShowWaste(false);
  };

  const handleWasteConfirmed = async () => {
    await refreshData();
  };

  const calculateMargin = (price, cost, costRecorded) => {
    if (cost === null || cost === undefined || cost === '' || !Number.isFinite(Number(cost)) || Number(cost) < 0
        || (Number(cost) === 0 && costRecorded !== true)
        || !Number.isFinite(Number(price)) || Number(price) <= 0) return null;
    const margin = ((price - cost) / price) * 100;
    return margin.toFixed(1);
  };

  const handleSearchSubmit = (event) => {
    event.preventDefault();
    if ((!normalizedSearchTerm && !hasSearchFilters)
        || (isSearching && normalizedSearchTerm === appliedSearchTerm)) return;

    if (normalizedSearchTerm !== appliedSearchTerm) setSearchResults([]);
    setAppliedSearchTerm(normalizedSearchTerm);
    setIsSearching(true);
    setHasSearchError(false);
    setSearchExecution((execution) => execution + 1);
  };

  const handleRetrySearch = () => {
    if (!appliedSearchTerm && !hasSearchFilters) return;
    setIsSearching(true);
    setHasSearchError(false);
    setSearchExecution((execution) => execution + 1);
  };

  const handleClearSearch = () => {
    searchRequestId.current += 1;
    if (searchTimeout.current !== null) {
      window.clearTimeout(searchTimeout.current);
      searchTimeout.current = null;
    }
    setSearchTerm('');
    setAppliedSearchTerm('');
    setSearchResults([]);
    setSearchResultsIdentity(null);
    setSearchConnection(null);
    setIsSearching(false);
    setHasSearchError(false);
    // Clearing text keeps the applied pharmacy filters. If the applied text
    // was already empty, explicitly restart that filter-only query because
    // its previous request was invalidated without changing the term.
    if (!appliedSearchTerm && hasSearchFilters) {
      setSearchExecution((execution) => execution + 1);
    }
    searchInput.current?.focus();
  };

  const handleSearchChange = (event) => {
    const value = event.target.value;
    if (!value.trim()) {
      // Ignore repeated whitespace on an already empty input; do not restart
      // a pharmacy-only query for every space typed.
      if (searchTerm || appliedSearchTerm) handleClearSearch();
      return;
    }
    setSearchTerm(value);
  };

  return (
    <div className="product-list-container">
      {/* --- Header --- */}
      <div className="list-header">
        <div className="title-group">
          <h3 className="subtitle">Inventario</h3>
          <span className="product-count">{cardProducts.length} {cardProducts.length === 1 ? 'producto mostrado' : 'productos mostrados'}</span>
        </div>

        {!reviewOnly && <div className="product-list-actions">
          <form
            className="product-search-form"
            role="search"
            aria-label="Buscar productos"
            onSubmit={handleSearchSubmit}
          >
            <div className="search-box product-list-search">
              <span className="search-icon"><Icons.Search /></span>
              <input
                ref={searchInput}
                type="text"
                placeholder={isPharmacyBusiness
                  ? 'Buscar nombre, principio activo, concentración...'
                  : 'Buscar nombre, código o SKU...'}
                aria-label="Buscar productos"
                enterKeyHint="search"
                value={searchTerm}
                onChange={handleSearchChange}
              />
              {(searchTerm.length > 0 || isSearchMode) && (
                <button
                  type="button"
                  className="product-search-clear"
                  aria-label="Limpiar búsqueda"
                  title="Limpiar búsqueda"
                  onClick={handleClearSearch}
                >
                  Limpiar
                </button>
              )}
            </div>
            <button
              type="submit"
              className="product-search-submit"
              disabled={(!normalizedSearchTerm && !hasSearchFilters)
                || (isSearching && normalizedSearchTerm === appliedSearchTerm)}
            >
              <Icons.Search />
              Buscar
            </button>
          </form>

          <select
            value={statusFilter}
            onChange={(e) => setFilters({ status: e.target.value })}
            aria-label="Filtrar por estado"
            className="product-status-filter"
          >
            <option value="all">Todos los estados</option>
            <option value="active">Solo Activos</option>
            <option value="inactive">Solo Inactivos</option>
          </select>

          <select
            value={categoryFilterValue}
            onChange={(event) => {
              const { value } = event.target;
              if (!value) {
                setFilters({ categoryId: null });
              } else if (value === UNCATEGORIZED_OPTION_VALUE) {
                setFilters({ categoryId: INVENTORY_UNCATEGORIZED_FILTER });
              } else if (value.startsWith(CATEGORY_OPTION_PREFIX)) {
                const selectedCategory = categories.find((category) => (
                  String(category.id) === value.slice(CATEGORY_OPTION_PREFIX.length)
                ));
                if (selectedCategory) setFilters({ categoryId: selectedCategory.id });
              }
            }}
            aria-label="Filtrar por categoría"
            className="product-category-filter"
          >
            <option value="">Todas las categorías</option>
            <option value={UNCATEGORIZED_OPTION_VALUE}>Sin categoría</option>
            {categories.map((category) => (
              <option key={category.id} value={`${CATEGORY_OPTION_PREFIX}${category.id}`}>
                {category.name}
              </option>
            ))}
          </select>

          {!reviewOnly && canManageProducts && features.hasDailyPricing && (
            <button
                className="ui-button ui-button--secondary btn-update-price"
                onClick={onOpenDailyPrice}
                title="Actualizar Precios del Día"
            >
                <Icons.Price />
                Actualizar Precios
            </button>
          )}
        </div>}
      </div>

      {!reviewOnly && isPharmacyBusiness && (
        <PharmacySearchFilters
          value={pharmacyFilters}
          onChange={setPharmacyFilters}
          className="product-list-pharmacy-filters"
        />
      )}

      {!reviewOnly && isSearchEditPending && (
        <p className="product-search-edit-note">
          Consulta aplicada: «{appliedSearchTerm}». Pulsa Buscar para aplicar el texto editado.
        </p>
      )}

      {!reviewOnly && isSearchPending && (
        <div className="product-search-feedback" role="status" aria-live="polite">
          <span className="ui-spinner ui-spinner--sm product-search-spinner" aria-hidden="true" />
          <span>Buscando productos...</span>
        </div>
      )}

      {!reviewOnly && showSearchError && (
        <div className="product-search-error" role="alert">
          <span>No se pudieron buscar los productos. Intenta nuevamente.</span>
          <button
            type="button"
            className="ui-button ui-button--secondary ui-button--sm"
            onClick={handleRetrySearch}
          >
            Reintentar
          </button>
        </div>
      )}

      {!reviewOnly && view?.error && <div role="status" className="ui-alert ui-alert--info">
        No se pudo actualizar la vista de existencias.{' '}
        <button type="button" className="ui-button ui-button--secondary" onClick={view.retry}>Reintentar lectura</button>
      </div>}

      {!reviewOnly && catalogUnavailable ? (
        <p role="status">El catálogo local no está disponible.</p>
      ) : (!reviewOnly && catalogLoading) || isInitialCatalogLoading ? (
        <div className="ui-loading-state loader-container" role="status">
          <div className="ui-spinner spinner" aria-hidden="true" />
          <p>Cargando inventario...</p>
        </div>
      ) : (isSearchPending || showSearchError) && cardProducts.length === 0 ? null : cardProducts.length === 0 ? (
        <div className="ui-empty-state empty-state">
          <div className="ui-empty-state__icon empty-icon"><Icons.Empty /></div>
          <h3>No se encontraron productos</h3>
          <p>Prueba con otra categoría, estado o término de búsqueda.</p>
        </div>
      ) : (
        <div className="product-grid">
          {cardProducts.map((item) => {
            const rawCategoryId = [item.categoryId, item.category_id]
              .find((value) => value !== null && value !== undefined && value !== '') ?? null;
            const categoryName = rawCategoryId === null
              ? 'Sin categoría'
              : (categoryMap.get(String(rawCategoryId)) || 'Categoría no disponible');
            const isActive = item.isActive !== false;
            const isTracked = item.trackStock !== false && (
              item.trackStock === true || item.batchManagement?.enabled === true
            );
            const stockSnapshot = getOperationalStockSnapshot(item);
            const stockIsUsable = stockSnapshot.valid
              && stockSnapshot.physicalStock >= 0
              && stockSnapshot.committedStock <= stockSnapshot.physicalStock + 0.00001;
            const stockState = !isTracked
              ? 'untracked'
              : !stockIsUsable
                ? 'unknown'
                : stockSnapshot.availableStock > 0
                  ? 'available'
                  : stockSnapshot.physicalStock > 0 && stockSnapshot.committedStock > 0
                    ? 'committed'
                    : 'empty';
            const availableStock = stockIsUsable ? getAvailableStock(item) : null;
            const committedStock = stockIsUsable ? getCommittedStock(item) : null;
            const { isLowStock } = getProductAlerts(item);
            const batchSummary = batchSummaries.get(item.id);
            const expiry = getProductCardExpiryState(item, batchSummary);
            const strictExpiryManaged = isStrictExpiryBatchManagedProduct(item);
            const batchVerificationPending = strictExpiryManaged && (
              batchSummary?.batchSummaryState !== 'loaded'
              || Number(batchSummary?.pendingVerificationBatchCount || 0) > 0
              || batchSummary?.strictExpiryVerificationPending === true
            );
            const strictExpiryPresentation = strictExpiryManaged
              ? resolveStrictExpiryPresentation({
                  guard: batchSummary?.strictExpiryGuard,
                  batchSummaryState: batchSummary?.batchSummaryState,
                  batchRecordCount: batchSummary?.strictExpiryGuard?.batchRecordCount ?? batchSummary?.activeBatchCount,
                  verificationPending: batchVerificationPending,
                  isLowStock,
                  businessTimeZone
                })
              : null;
            const shelfLife = item.expirationMode === 'SHELF_LIFE'
              ? formatShelfLife(item.shelfLifeValue, item.shelfLifeUnit)
              : null;
            const presentation = {
              ...resolveProductCardPresentation(item, {
                activeRubros: features.activeRubros || [],
                getFeaturesForRubro: features.getFeaturesForRubro
              }),
              variantCount: batchSummary?.variantCount || 0,
              completeVariantCount: batchSummary?.completeVariantCount || 0,
              partialVariantCount: batchSummary?.partialVariantCount || 0,
              variantRecordCount: batchSummary?.variantRecordCount || 0
            };
            const pharmacy = getPharmacyClassification(item);
            const isMedicine = pharmacy.recorded && pharmacy.kind === 'medicine';
            const laboratoryId = item.laboratoryId || item.laboratory_id || '';
            const laboratoryRecord = laboratoryId ? laboratoriesById.get(String(laboratoryId)) : null;
            const storedLaboratoryName = String(item.laboratory || item.laboratorio || '').trim();
            const margin = calculateMargin(item.price, item.cost, item.metadata?.catalog_cost_recorded);
            const operationalExpiryApplies = canDisplayOperationalProductExpiry(item, expiry, {
              activeRubros: features.activeRubros || [],
              getFeaturesForRubro: features.getFeaturesForRubro
            });
            const displayExpiryDate = presentation.canDisplayExpiry && operationalExpiryApplies && isTracked;
            const displayRecommendedDate = presentation.canDisplayExpiry
              && isTracked && Boolean(batchSummary?.nearestAlertTargetDate);
            const displayShelfLifePolicy = presentation.canDisplayExpiry && isTracked && Boolean(shelfLife);
            const expiryAlert = !strictExpiryManaged && operationalExpiryApplies && isTracked && (expiry.isNearingExpiry || expiry.isExpired);
            const alerts = [];

            if (strictExpiryPresentation?.alertLabel) {
              alerts.push({ tone: strictExpiryPresentation.tone, label: strictExpiryPresentation.alertLabel });
            }
            if (strictExpiryPresentation?.nearExpiryLabel) {
              alerts.push({ tone: 'warning', label: strictExpiryPresentation.nearExpiryLabel });
            }
            if (strictExpiryPresentation?.lowStockLabel) {
              alerts.push({ tone: 'warning', label: strictExpiryPresentation.lowStockLabel });
            }
            if (expiryAlert) {
              alerts.push({
                tone: 'danger',
                label: expiry.isExpired
                  ? 'Caducado'
                  : expiry.daysUntilExpiry === 0
                    ? 'Caduca hoy'
                    : `Caduca en ${expiry.daysUntilExpiry} días`
              });
            }
            if (stockState === 'empty' && !strictExpiryManaged) alerts.push({ tone: 'danger', label: 'Agotado' });
            else if (stockState === 'committed') alerts.push({ tone: 'warning', label: 'Sin existencia disponible · todo comprometido' });
            else if (stockState === 'available' && isLowStock && !strictExpiryManaged) alerts.push({ tone: 'warning', label: 'Stock bajo' });

            const detailRows = buildProductCardDetailRows({
              product: item,
              presentation,
              batchSummary,
              isTracked,
              showSaleUnit: !isTracked || !stockIsUsable,
              expiryDateLabel: displayExpiryDate ? formatDate(expiry.expiryDate) : null,
              recommendedDateLabel: displayRecommendedDate ? formatDate(batchSummary?.nearestAlertTargetDate) : null,
              shelfLife: displayShelfLifePolicy ? shelfLife : null,
              laboratoryRecord,
              laboratoryName: storedLaboratoryName,
              laboratoryId
            });

            return (
              <ProductInventoryCard
                key={item.id}
                product={item}
                categoryName={categoryName}
                isActive={isActive}
                isTracked={isTracked}
                stockState={stockState}
                availableStock={availableStock}
                physicalStock={stockIsUsable ? stockSnapshot.physicalStock : null}
                committedStock={committedStock}
                strictExpiryManaged={strictExpiryManaged}
                strictExpiryPresentation={strictExpiryPresentation}
                margin={margin}
                isMedicine={isMedicine}
                presentation={presentation}
                detailRows={detailRows}
                alerts={alerts}
                canManageProducts={canManageProducts}
                canManageInventory={canManageInventory}
                canDeleteProducts={canDeleteProducts}
                canEditInactive={isPharmacyBusiness}
                canWaste={shouldOfferProductWasteAction(item, presentation, {
                  activeRubros: features.activeRubros || [],
                  getFeaturesForRubro: features.getFeaturesForRubro
                }) && canManageInventory && isActive}
                cloudProductsEnabled={cloudProductsEnabled}
                showRecovery={canVerifyCloud && isActive && (
                  item.syncStatus !== 'synced' || !item.serverVersion || !item.lastSyncedAt
                )}
                reviewOnly={reviewOnly}
                historicalCostReview={historicalCostReview}
                onEdit={onEdit}
                onDelete={onDelete}
                onToggleStatus={onToggleStatus}
                onManageBatches={onManageBatches}
                onOpenWaste={handleOpenWaste}
                onOpenInventoryEntry={setProductForInventoryEntry}
                onOpenRecovery={(product) => {
                  if (canVerifyCloud) setProductForRecovery({ product, licenseKey });
                }}
              />
            );
          })}
        </div>
      )}

      {!reviewOnly && !catalogBlocked && !isCatalogSearchActive && hasMore && nextCursor !== null && nextCursor !== undefined && (
        <div className="pagination-container">
          <button className="ui-button ui-button--secondary btn-load-more" onClick={() => fetchPage('next')} disabled={isGlobalLoading} aria-busy={isGlobalLoading}>
            {isGlobalLoading ? 'Cargando...' : 'Cargar más productos'}
          </button>
        </div>
      )}

      <WasteModal show={showWaste} onClose={handleCloseWaste} product={productForWaste} onConfirm={handleWasteConfirmed} />
      {productForInventoryEntry && <InventoryEntryModal key={productForInventoryEntry.id} product={productForInventoryEntry} onClose={() => setProductForInventoryEntry(null)} onCompleted={() => reconcile?.(productForInventoryEntry.id)} />}
      {productForRecovery && <IndividualProductRecoveryDialog key={productForRecovery.product.id} product={productForRecovery.product} expectedLicenseKey={productForRecovery.licenseKey} canVerify={canVerifyCloud} onClose={() => setProductForRecovery(null)} />}
    </div>
  );
}
