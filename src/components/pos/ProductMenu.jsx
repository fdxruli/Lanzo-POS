import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import { showMessageModal } from '../../services/utils';
import { isRestaurantCloudTableShadow } from '../../services/restaurant/restaurantCloudTableGuards';
import { isCloudSalesInventoryEnabled } from '../../services/sync/syncConstants';
import {
  isProductReadyForCloudSale,
  resolveProductCloudSyncBadge
} from '../../services/products/productConstants';
import {
  getStrictExpirySaleGuard,
  STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE
} from '../../services/products/strictExpirySaleGuards';
import {
  CAT_DYNAMIC_EXPIRED,
  CAT_DYNAMIC_OUT_OF_STOCK
} from '../../services/products/productMenuEligibility';
import ProductCard from './ProductCard';
import PharmacySearchFilters from '../products/PharmacySearchFilters';
import ProductModifiersModal from './ProductModifiersModal';
import { useFeatureConfig } from '../../hooks/useFeatureConfig';
import VariantSelectorModal from './VariantSelectorModal';
import { useInventoryMovement } from '../../hooks/useInventoryMovement';
import { getAvailableVariantBatches, getVisibleVariantBatches, hasRealVariantAttributes } from './variantUtils';
import { getPosStockState, getPosStockBlockMessage } from '../../services/inventoryStock';
import './ProductMenu.css';
import { PackageSearch, ScanLine, Search } from 'lucide-react';

let globalAudioCtx = null;

const PRODUCT_UNSYNCED_SALE_MESSAGE = [
  'Producto no sincronizado.',
  'Este producto existe solo en este dispositivo.',
  'Sincroniza el catá' + 'logo antes de ' + 'vend' + 'erlo en modo cl' + 'oud.'
].join(' ');

const PRODUCT_CARD_SHELL_STYLE = {
  position: 'relative',
  minWidth: 0
};

const CATALOG_SCROLL_INTENT_THRESHOLD_PX = 2;

const PRODUCT_SYNC_BADGE_BASE_STYLE = {
  position: 'absolute',
  top: 6,
  left: 6,
  zIndex: 4,
  display: 'inline-flex',
  maxWidth: 'calc(100% - 12px)',
  minHeight: 20,
  alignItems: 'center',
  padding: '3px 7px',
  overflow: 'hidden',
  border: '1px solid currentColor',
  borderRadius: 999,
  background: 'var(--card-background-color)',
  boxShadow: '0 4px 10px rgba(15, 23, 42, 0.12)',
  fontSize: '0.62rem',
  fontWeight: 800,
  lineHeight: 1,
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  pointerEvents: 'none'
};

const PRODUCT_SYNC_BADGE_COLOR = {
  synced: '#047857',
  pending: '#a15c05',
  unsynced: '#b45309',
  error: '#b91c1c'
};

const CATEGORY_INDICATOR_FALLBACK = 'var(--text-light)';
const getCategoryIndicatorColor = (color) => {
  if (typeof color !== 'string' || !color.trim()) return CATEGORY_INDICATOR_FALLBACK;

  const normalizedColor = color.trim();
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    return CSS.supports('color', normalizedColor)
      ? normalizedColor
      : CATEGORY_INDICATOR_FALLBACK;
  }

  return /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(normalizedColor)
    ? normalizedColor
    : CATEGORY_INDICATOR_FALLBACK;
};

const buildProductSyncBadgeStyle = (status) => ({
  ...PRODUCT_SYNC_BADGE_BASE_STYLE,
  color: PRODUCT_SYNC_BADGE_COLOR[status] || PRODUCT_SYNC_BADGE_COLOR.unsynced
});

const playBeep = (freq = 1200, type = 'sine') => {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;

    // Solo lo creamos la primera vez
    if (!globalAudioCtx) {
      globalAudioCtx = new AudioContext();
    }

    // Los navegadores móviles suspenden el audio, hay que despertarlo
    if (globalAudioCtx.state === 'suspended') {
      globalAudioCtx.resume();
    }

    const osc = globalAudioCtx.createOscillator();
    const gain = globalAudioCtx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, globalAudioCtx.currentTime);

    gain.gain.setValueAtTime(0.1, globalAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.00001, globalAudioCtx.currentTime + 0.1);

    osc.connect(gain);
    gain.connect(globalAudioCtx.destination);

    osc.start();
    osc.stop(globalAudioCtx.currentTime + 0.1);
  } catch (e) {
    console.warn('Audio error', e);
  }
};

export default function ProductMenu({
  products,
  categories,
  selectedCategoryId,
  onSelectCategory,
  searchTerm,
  pharmacySearchEnabled = false,
  pharmacyFilters,
  isSearchActive: searchActiveProp = false,
  onPharmacyFiltersChange,
  searchFailed,
  inactiveExactMatch = false,
  onSearchChange,
  onOpenScanner,
  showOutofStockCategory,
  showExpiredCategory,
  hasMore,
  isLoadingInitial,
  catalogUnavailable,
  isLoadingNextPage,
  onLoadNextPage,
  activeViewKey,
  savedScrollPosition,
  onScrollPositionChange,
  readOnly = false,
  remoteTableReview = false
}) {
  const addSmartItem = useActiveOrders((state) => state.addSmartItem);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const businessTimeZone = useAppStore((state) => state.companyProfile?.timezone
    || state.companyProfile?.businessTimezone || null);
  const features = useFeatureConfig();
  const isSearchActive = Boolean(searchActiveProp || searchTerm.trim());

  // --- ESTADOS PARA MODIFICADORES (Restaurantes) ---
  const [modModalOpen, setModModalOpen] = useState(false);
  const [selectedProductForMod, setSelectedProductForMod] = useState(null);

  // --- ESTADOS PARA VARIANTES (Ropa/Zapatos) ---
  const [variantModalOpen, setVariantModalOpen] = useState(false);
  const [selectedProductForVariant, setSelectedProductForVariant] = useState(null);
  // Lotes pre-cargados: se pasan al modal para evitar su spinner interno
  const [preloadedBatches, setPreloadedBatches] = useState(null);
  // ID del producto cuya carga está en curso (para feedback visual en la card)
  const [loadingVariantId, setLoadingVariantId] = useState(null);
  const [variantStatusByProductId, setVariantStatusByProductId] = useState({});
  const [strictExpiryStatusByProductId, setStrictExpiryStatusByProductId] = useState({});

  const { loadBatchesForProduct } = useInventoryMovement();

  const scrollContainerRef = useRef(null);
  const loadMoreSentinelRef = useRef(null);
  const lastScrollTopRef = useRef(0);
  const hasUserScrolledDownRef = useRef(false);
  const scrollDirectionRef = useRef('idle');
  const observerWasIntersectingRef = useRef(false);
  const loadTriggeredForCurrentEntryRef = useRef(false);
  const loadRequestInProgressRef = useRef(false);
  const manualLoadInProgressRef = useRef(false);
  const manualLoadLockRef = useRef(false);
  const manualExitObservedRef = useRef(false);
  const isRestoringScrollRef = useRef(false);
  const hasMoreRef = useRef(hasMore);
  const isLoadingNextPageRef = useRef(isLoadingNextPage);
  const searchActiveRef = useRef(isSearchActive);
  const onLoadNextPageRef = useRef(onLoadNextPage);

  const cloudSalesInventoryEnabled = useMemo(
    () => isCloudSalesInventoryEnabled(licenseDetails),
    [licenseDetails]
  );

  const buildProductSyncBadge = useCallback((product) => {
    if (!cloudSalesInventoryEnabled) return null;
    return resolveProductCloudSyncBadge(product);
  }, [cloudSalesInventoryEnabled]);

  const guardCloudSyncedProduct = useCallback((product) => {
    if (!cloudSalesInventoryEnabled || isProductReadyForCloudSale(product)) return true;

    showMessageModal(
      PRODUCT_UNSYNCED_SALE_MESSAGE,
      null,
      { type: 'warning', duration: 4500 }
    );
    return false;
  }, [cloudSalesInventoryEnabled]);

  const guardStrictExpirySale = useCallback(async (product) => {
    if (!product?.batchManagement?.enabled) return true;

    const knownStatus = strictExpiryStatusByProductId[product.id];
    if (knownStatus?.blocked) {
      showMessageModal(
        knownStatus.message || STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE,
        null,
        { type: 'error', duration: 4500 }
      );
      return false;
    }

    try {
      const batches = await loadBatchesForProduct(product.id);
      const guard = getStrictExpirySaleGuard({ product, batches, businessTimeZone });
      setStrictExpiryStatusByProductId((current) => ({
        ...current,
        [product.id]: guard
      }));

      if (guard.blocked) {
        showMessageModal(
          guard.message || STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE,
          null,
          { type: 'error', duration: 4500 }
        );
        return false;
      }
    } catch (error) {
      console.error('[ProductMenu] Error validando lote vigente STRICT:', error);
      showMessageModal(
        'No se pudo validar el lote vigente de este producto. Intenta de nuevo.',
        null,
        { type: 'warning', duration: 4000 }
      );
      return false;
    }

    return true;
  }, [businessTimeZone, loadBatchesForProduct, strictExpiryStatusByProductId]);

  hasMoreRef.current = hasMore;
  isLoadingNextPageRef.current = isLoadingNextPage;
  searchActiveRef.current = isSearchActive;
  onLoadNextPageRef.current = onLoadNextPage;

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return undefined;
    const targetPosition = isSearchActive ? 0 : Math.max(0, Number(savedScrollPosition) || 0);
    isRestoringScrollRef.current = true;
    let releaseFrame = null;
    const restore = () => {
      const maximumPosition = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTop = Math.min(targetPosition, maximumPosition);
      lastScrollTopRef.current = container.scrollTop;
      releaseFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
          isRestoringScrollRef.current = false;
        })
        : null;
      if (releaseFrame === null) isRestoringScrollRef.current = false;
    };
    const frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(restore)
      : null;
    if (frame === null) restore();
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      if (releaseFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(releaseFrame);
      }
    };
  }, [activeViewKey, isSearchActive, savedScrollPosition]);

  useLayoutEffect(() => {
    lastScrollTopRef.current = scrollContainerRef.current?.scrollTop || 0;
    hasUserScrolledDownRef.current = false;
    scrollDirectionRef.current = 'idle';
    observerWasIntersectingRef.current = false;
    loadTriggeredForCurrentEntryRef.current = false;
    loadRequestInProgressRef.current = false;
    manualLoadInProgressRef.current = false;
    manualLoadLockRef.current = false;
    manualExitObservedRef.current = false;
  }, [activeViewKey]);

  const requestNextPage = useCallback(async (source) => {
    if (
      loadRequestInProgressRef.current
      || isLoadingNextPageRef.current
      || !hasMoreRef.current
      || searchActiveRef.current
    ) return false;

    loadRequestInProgressRef.current = true;
    if (source === 'manual') {
      manualLoadInProgressRef.current = true;
      manualLoadLockRef.current = true;
      manualExitObservedRef.current = !observerWasIntersectingRef.current;
      loadTriggeredForCurrentEntryRef.current = true;
      hasUserScrolledDownRef.current = false;
      scrollDirectionRef.current = 'idle';
    }
    try {
      return await onLoadNextPageRef.current?.();
    } finally {
      loadRequestInProgressRef.current = false;
      manualLoadInProgressRef.current = false;
    }
  }, []);

  const visibleProducts = products;
  const observerEnabled = Boolean(hasMore && !isSearchActive && visibleProducts.length !== 0);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !root || !observerEnabled || typeof IntersectionObserver === 'undefined') {
      return undefined;
    }

    const observer = new IntersectionObserver((entries) => {
      const isIntersecting = entries.some((entry) => entry.isIntersecting);
      if (!isIntersecting) {
        observerWasIntersectingRef.current = false;
        loadTriggeredForCurrentEntryRef.current = false;
        hasUserScrolledDownRef.current = false;
        scrollDirectionRef.current = 'idle';
        if (manualLoadLockRef.current) manualExitObservedRef.current = true;
        return;
      }
      if (observerWasIntersectingRef.current) return;
      observerWasIntersectingRef.current = true;
      if (
        manualLoadLockRef.current
        || manualLoadInProgressRef.current
        || loadTriggeredForCurrentEntryRef.current
        || !hasUserScrolledDownRef.current
        || scrollDirectionRef.current !== 'down'
      ) return;
      loadTriggeredForCurrentEntryRef.current = true;
      hasUserScrolledDownRef.current = false;
      void requestNextPage('observer');
    }, { root, rootMargin: '300px 0px', threshold: 0.01 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [observerEnabled, activeViewKey, requestNextPage]);

  useEffect(() => {
    let cancelled = false;

    const productsWithBatchManagement = visibleProducts.filter(
      (product) => product?.id && product?.batchManagement?.enabled === true
    );

    if (productsWithBatchManagement.length === 0) {
      setVariantStatusByProductId({});
      setStrictExpiryStatusByProductId({});
      return () => {
        cancelled = true;
      };
    }

    const resolveBatchStatuses = async () => {
      setStrictExpiryStatusByProductId(Object.fromEntries(productsWithBatchManagement
        .filter((product) => product?.expirationMode === 'STRICT' || product?.expiration_mode === 'STRICT')
        .map((product) => [product.id, { reason: 'loading' }])));
      const entries = await Promise.all(
        productsWithBatchManagement.map(async (product) => {
          try {
            const batches = await loadBatchesForProduct(product.id);
            const strictGuard = getStrictExpirySaleGuard({ product, batches, businessTimeZone });
            return [
              product.id,
              {
                hasAvailableVariants: getAvailableVariantBatches(batches).length > 0,
                strictGuard: {
                  ...strictGuard,
                  batchRecordCount: batches.length,
                  verificationPending: batches.some((batch) => (
                    batch?.syncStatus === 'pending'
                    || batch?.syncStatus === 'conflict'
                    || Boolean(batch?.pendingOperationId)
                    || batch?.deletionPending === true
                    || batch?.localReconciliationPending === true
                    || batch?.localProjectionStatus === 'pending_reconciliation'
                  ))
                }
              }
            ];
          } catch (error) {
            console.error('[ProductMenu] Error resolviendo lotes POS:', error);
            return [
              product.id,
              {
                hasAvailableVariants: false,
              strictGuard: {
                blocked: false,
                reason: 'load_error',
                message: null,
                verificationPending: true
              }
              }
            ];
          }
        })
      );

      if (!cancelled) {
        setVariantStatusByProductId(
          Object.fromEntries(entries.map(([productId, value]) => [productId, value.hasAvailableVariants]))
        );
        setStrictExpiryStatusByProductId(
          Object.fromEntries(entries.map(([productId, value]) => [productId, value.strictGuard]))
        );
      }
    };

    resolveBatchStatuses();

    return () => {
      cancelled = true;
    };
  }, [businessTimeZone, loadBatchesForProduct, visibleProducts]);

  const showBlockedStockInfo = useCallback((product, status = getPosStockState(product)) => {
    if (!status?.blocked) return false;
    showMessageModal(getPosStockBlockMessage(status, product?.name), () => {}, {
      title: 'Producto sin disponibilidad', confirmButtonText: 'Entendido',
      showCancel: false, type: 'warning'
    });
    return true;
  }, []);

  const addProductSafely = useCallback(async (product) => {
    const state = useActiveOrders.getState?.();
    const current = state?.currentOrderId ? state.activeOrders?.get(state.currentOrderId) : null;
    if (isRestaurantCloudTableShadow(current)) {
      showMessageModal('Esta mesa está en modo solo lectura. Cierra revisión antes de agregar productos a otra orden.', null, { type: 'warning' });
      return false;
    }
    try {
      const result = await addSmartItem(product);
      if (result?.success === false && result.stockState?.blocked) {
        showBlockedStockInfo(product, result.stockState);
      }
      return result?.success !== false;
    } catch (error) {
      showMessageModal(error?.message || 'No se pudo agregar el producto a la orden.', null, { type: 'warning' });
      return false;
    }
  }, [addSmartItem, showBlockedStockInfo]);

  // --- HANDLER PRINCIPAL DE CLIC EN PRODUCTO (ADAPTABLE POR RUBRO) ---
  // MEMOIZADO: Evita re-renders de ProductCard cuando se escribe en el buscador
  const handleCardClick = useCallback(async (product) => {
    if (readOnly) return;
    if (!product?.batchManagement?.enabled && showBlockedStockInfo(product)) return;
    if (!guardCloudSyncedProduct(product)) return;
    if (!await guardStrictExpirySale(product)) return;

    // ---------------------------------------------------------
    // CASO 1: BOUTIQUE / ROPA / ZAPATERÍA
    // Si el negocio maneja variantes (features.hasVariants es true)
    // Y el producto tiene gestión de lotes/tallas activada.
    // ---------------------------------------------------------
    if (features.hasVariants && product.batchManagement?.enabled) {
      // Pre-cargar lotes ANTES de abrir el modal.
      // - Si el producto no tiene lotes reales (batchManagement habilitado pero sin
      //   lotes creados), se agrega directamente sin abrir el modal innecesariamente.
      // - Si tiene lotes reales, se pasan pre-cargados al modal eliminando su spinner.
      setLoadingVariantId(product.id);
      try {
        const allBatches = await loadBatchesForProduct(product.id);
        const strictGuard = getStrictExpirySaleGuard({ product, batches: allBatches, businessTimeZone });
        setStrictExpiryStatusByProductId((current) => ({
          ...current,
          [product.id]: strictGuard
        }));

        if (strictGuard.blocked) {
          showMessageModal(
            strictGuard.message || STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE,
            null,
            { type: 'error', duration: 4500 }
          );
          return;
        }

        const activeBatches = getAvailableVariantBatches(allBatches);
        setVariantStatusByProductId((current) => ({
          ...current,
          [product.id]: activeBatches.length > 0
        }));

        const visibleVariants = getVisibleVariantBatches(allBatches);
        if (visibleVariants.length === 0 && allBatches.some(hasRealVariantAttributes)) {
          showMessageModal('No hay variantes con inventario libre verificable. Revisa las existencias de las tallas.', () => {}, {
            title: 'Variantes sin disponibilidad', confirmButtonText: 'Entendido', showCancel: false, type: 'warning'
          });
          return;
        }
        if (visibleVariants.length === 0) {
          // Sin variantes reales → agregar el producto base directamente
          const cleanProduct = {
            ...product,
            wholesaleTiers: features.hasWholesale ? product.wholesaleTiers : []
          };
          if (await addProductSafely(cleanProduct)) playBeep(1000, 'sine');
        } else {
          // Con variantes reales → abrir modal con lotes ya cargados (sin spinner)
          setSelectedProductForVariant(product);
          setPreloadedBatches(visibleVariants);
          setVariantModalOpen(true);
        }
      } catch (err) {
        console.error('[ProductMenu] Error pre-cargando variantes:', err);
        // En caso de error de BD, abrir el modal y dejar que él haga su propia carga
        setSelectedProductForVariant(product);
        setPreloadedBatches(null);
        setVariantModalOpen(true);
      } finally {
        setLoadingVariantId(null);
      }
      return;
    }

    // ---------------------------------------------------------
    // CASO 2: RESTAURANTE
    // Si el negocio maneja modificadores (features.hasModifiers es true)
    // Y el producto tiene ingredientes extra configurados.
    // ---------------------------------------------------------
    if (features.hasModifiers && product.modifiers && product.modifiers.length > 0) {
      setSelectedProductForMod(product);
      setModModalOpen(true);
      return; // Detenemos aquí, el usuario elige los extras
    }

    // ---------------------------------------------------------
    // CASO 3: ABARROTES / FARMACIA / GENERAL (Venta Rápida)
    // Aquí caen todos los demás. Incluyendo Farmacia (la receta se pide al cobrar, no al agregar).
    // ---------------------------------------------------------

    // Preparamos el producto (limpieza de datos)
    const cleanProduct = {
      ...product,
      wholesaleTiers: features.hasWholesale ? product.wholesaleTiers : []
    };

    // ACCIÓN INTELIGENTE (Smart Add)
    // Busca el lote FEFO vigente automáticamente y agrega.
    if (!await addProductSafely(cleanProduct)) return;

    // FEEDBACK SONORO (Éxito)
    playBeep(1000, 'sine');

    // FEEDBACK VISUAL (Solo para Granel)
    // Si vendes jamón, queso, clavos o cualquier cosa por peso/medida.
    if (product.saleType === 'bulk') {
      showMessageModal(
        `Producto a granel: ${product.name}`,
        null,
        { type: 'warning', duration: 3000 }
      );
    }
  }, [businessTimeZone, features.hasModifiers, features.hasVariants, features.hasWholesale, addProductSafely, loadBatchesForProduct, guardCloudSyncedProduct, guardStrictExpirySale, showBlockedStockInfo, readOnly]);

  const handleConfirmVariants = useCallback(async (variantItem) => {
    if (readOnly) return;
    if (!guardCloudSyncedProduct(selectedProductForVariant || variantItem)) return;

    // Como ya viene el lote seleccionado del modal, addSmartItem
    // detectará que ya trae batchId y lo pasará directo. Es seguro.
    if (!await addProductSafely(variantItem)) return;
    setVariantModalOpen(false);
    setSelectedProductForVariant(null);
    setPreloadedBatches(null);
  }, [addProductSafely, guardCloudSyncedProduct, selectedProductForVariant, readOnly]);

  const handleConfirmModifiers = useCallback(async (customizedProduct) => {
    if (readOnly) return;
    if (!guardCloudSyncedProduct(selectedProductForMod || customizedProduct)) return;

    if (!await addProductSafely(customizedProduct)) return;
    setModModalOpen(false);
    setSelectedProductForMod(null);
  }, [addProductSafely, guardCloudSyncedProduct, selectedProductForMod, readOnly]);

  // --- HANDLERS DE CIERRE DE MODALES ---
  const handleCloseVariantModal = useCallback(() => {
    setVariantModalOpen(false);
    setSelectedProductForVariant(null);
    setPreloadedBatches(null);
  }, []);

  const handleCloseModModal = useCallback(() => {
    setModModalOpen(false);
    setSelectedProductForMod(null);
  }, []);

  // --- HANDLERS DE CATEGORÍAS Y BÚSQUEDA ---
  const handleCategoryClick = useCallback((categoryId) => {
    onScrollPositionChange?.(scrollContainerRef.current?.scrollTop || 0);
    onSelectCategory?.(categoryId);
  }, [onScrollPositionChange, onSelectCategory]);

  const handleCatalogScroll = useCallback(() => {
    const currentScrollTop = scrollContainerRef.current?.scrollTop || 0;
    onScrollPositionChange?.(currentScrollTop);

    const previousScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentScrollTop;
    if (isRestoringScrollRef.current) return;

    const delta = currentScrollTop - previousScrollTop;
    if (delta > CATALOG_SCROLL_INTENT_THRESHOLD_PX) {
      scrollDirectionRef.current = 'down';
      hasUserScrolledDownRef.current = true;

      if (
        manualLoadLockRef.current
        && manualExitObservedRef.current
        && !observerWasIntersectingRef.current
      ) {
        manualLoadLockRef.current = false;
        manualExitObservedRef.current = false;
        loadTriggeredForCurrentEntryRef.current = false;
      }

      if (
        observerWasIntersectingRef.current
        && !manualLoadLockRef.current
        && !manualLoadInProgressRef.current
        && !loadTriggeredForCurrentEntryRef.current
      ) {
        loadTriggeredForCurrentEntryRef.current = true;
        hasUserScrolledDownRef.current = false;
        void requestNextPage('observer');
      }
      return;
    }

    if (delta < -CATALOG_SCROLL_INTENT_THRESHOLD_PX) {
      scrollDirectionRef.current = 'up';
      hasUserScrolledDownRef.current = false;
    }
  }, [onScrollPositionChange, requestNextPage]);

  const handleSearchChange = useCallback((e) => {
    onSearchChange?.(e.target.value);
  }, [onSearchChange]);

  const handleScannerClick = useCallback(() => {
    onOpenScanner?.();
  }, [onOpenScanner]);

  return (
    <div className="pos-menu-container">
      <div className="pos-menu-utility">
        <div className="pos-menu-heading">
          <div>
            <h2>Productos</h2>
            <p>Selecciona un producto para agregarlo al pedido</p>
          </div>
          {!searchFailed && !catalogUnavailable && (!isLoadingInitial || products.length > 0) && (
            <span className="pos-results-count" aria-live="polite">
              <span aria-hidden="true" />
              {products.length} {products.length === 1 ? 'resultado' : 'resultados'}
            </span>
          )}
        </div>

        <div className="pos-controls">
          <label className="pos-search-field" htmlFor="pos-product-search">
            <Search size={20} aria-hidden="true" />
            <input
              type="search"
              id="pos-product-search"
              data-pos-physical-capture="true"
              placeholder={pharmacySearchEnabled
                ? 'Nombre, principio activo, concentración...'
                : 'Buscar por nombre, código o SKU'}
              value={searchTerm}
              onChange={handleSearchChange}
              autoComplete="off"
              aria-label={pharmacySearchEnabled
                ? 'Buscar productos por nombre, código, SKU o principio activo'
                : 'Buscar productos por nombre, código o SKU'}
            />
            <span className="pos-search-shortcut" aria-hidden="true">/ Buscar</span>
          </label>
          <button
            type="button"
            id="scan-barcode-btn"
            className="btn-scan"
            title={readOnly ? 'No se pueden agregar productos a una vista de solo lectura.' : 'Abrir lector de código de barras'}
            aria-label="Abrir lector de código de barras"
            disabled={readOnly}
            onClick={handleScannerClick}
          >
            <ScanLine size={21} aria-hidden="true" />
            <span>Código de barras</span>
          </button>
        </div>

        {pharmacySearchEnabled && (
          <PharmacySearchFilters
            value={pharmacyFilters}
            onChange={onPharmacyFiltersChange}
            className="pos-pharmacy-search-filters"
          />
        )}

        {readOnly && (
          <p className="pos-menu-read-only-notice" role="status">
            {remoteTableReview
              ? 'Esta mesa está en modo solo lectura. Cierra la revisión para agregar productos a otra orden.'
              : 'Este pedido está protegido temporalmente y no se pueden agregar productos.'}
          </p>
        )}
        <div id="category-filters" className="category-filters" role="group" aria-label="Categorías de productos">
          <button
            type="button"
            className={`category-filter-btn ${selectedCategoryId === null ? 'active' : ''}`}
            aria-pressed={selectedCategoryId === null}
            onClick={() => handleCategoryClick(null)}
          >
            <span className="category-filter-btn__label">Todos</span>
          </button>
          {categories.map(cat => (
            <button
              type="button"
              key={cat.id}
              className={`category-filter-btn ${selectedCategoryId === cat.id ? 'active' : ''}`}
              aria-pressed={selectedCategoryId === cat.id}
              onClick={() => handleCategoryClick(cat.id)}
            >
              <span
                className="category-filter-btn__indicator"
                aria-hidden="true"
                style={{ backgroundColor: getCategoryIndicatorColor(cat.color) }}
              />
              <span className="category-filter-btn__label">{cat.name}</span>
            </button>
          ))}
          {showOutofStockCategory && (
            <button
              type="button"
              className={`category-filter-btn category-filter-btn--danger ${selectedCategoryId === CAT_DYNAMIC_OUT_OF_STOCK ? 'active' : ''}`}
              aria-pressed={selectedCategoryId === CAT_DYNAMIC_OUT_OF_STOCK}
              onClick={() => handleCategoryClick(CAT_DYNAMIC_OUT_OF_STOCK)}
            >
              <span className="category-filter-btn__label">Agotados</span>
            </button>
          )}
          {showExpiredCategory && (
            <button
              type="button"
              className={`category-filter-btn category-filter-btn--danger ${selectedCategoryId === CAT_DYNAMIC_EXPIRED ? 'active' : ''}`}
              aria-pressed={selectedCategoryId === CAT_DYNAMIC_EXPIRED}
              onClick={() => handleCategoryClick(CAT_DYNAMIC_EXPIRED)}
            >
              <span className="category-filter-btn__label">Caducados</span>
            </button>
          )}
        </div>
      </div>

      <div
        className="pos-menu-scroll"
        ref={scrollContainerRef}
        onScroll={handleCatalogScroll}
      >
        <div id="menu-items" className="menu-items-grid" aria-label="Productos disponibles">

          {catalogUnavailable ? (
            <p className="pos-products-loading" role="status">El catálogo local no está disponible.</p>
          ) : searchFailed ? (
            <p className="pos-products-loading" role="status">No se pudo completar la búsqueda.</p>
          ) : isLoadingInitial && visibleProducts.length === 0 ? (
            <div className="pos-products-loading" role="status">
              Cargando productos...
            </div>
          ) : visibleProducts.length === 0 ? (
            (isSearchActive && searchTerm.trim() && products.length === 0 && inactiveExactMatch) ? (
              <div className="menu-empty-state" role="status">
                <PackageSearch size={38} aria-hidden="true" />
                <p>Producto desactivado. No disponible para venta</p>
              </div>
            ) : (products.length === 0 && !isSearchActive && !selectedCategoryId) ? (
              <div className="menu-empty-state">
                <PackageSearch size={38} aria-hidden="true" />
                <p>No hay productos registrados.</p>
                <small>Ve a la sección <strong>Productos</strong> para crear tu inventario.</small>
              </div>
            ) : (
              <div className="menu-empty-state">
                <PackageSearch size={38} aria-hidden="true" />
                <p>No hay coincidencias.</p>
                <small>Intenta con otro nombre o escanea el código.</small>
              </div>
            )
          ) : (
            visibleProducts.map((item) => {
              const syncBadge = buildProductSyncBadge(item);
              const strictExpiryStatus = strictExpiryStatusByProductId[item.id];
              return (
                <div className="pos-product-card-shell" style={PRODUCT_CARD_SHELL_STYLE} key={item.id}>
                  {syncBadge && (
                    <span
                      className={`pos-product-sync-badge pos-product-sync-badge--${syncBadge.status}`}
                      style={buildProductSyncBadgeStyle(syncBadge.status)}
                      title={syncBadge.title}
                      aria-label={syncBadge.title}
                    >
                      {syncBadge.label}
                    </span>
                  )}
                  <ProductCard
                    product={item}
                    features={features}
                    onCardClick={handleCardClick}
                    onBlockedClick={showBlockedStockInfo}
                    isLoadingVariant={loadingVariantId === item.id}
                    hasAvailableVariants={variantStatusByProductId[item.id] === true}
                    strictExpiryBlocked={strictExpiryStatus?.blocked === true}
                    strictExpiryStatus={strictExpiryStatus}
                    businessTimeZone={businessTimeZone}
                    showPharmacySummary={pharmacySearchEnabled}
                    selectionDisabled={readOnly}
                  />
                </div>
              );
            })
          )}

          {!isSearchActive && hasMore && visibleProducts.length > 0 && (
            <div ref={loadMoreSentinelRef} className="pos-load-more-sentinel" aria-hidden="true" />
          )}

          {isLoadingNextPage && visibleProducts.length > 0 && (
            <div className="pos-products-loading" role="status">
              Cargando más productos...
            </div>
          )}

          {!isSearchActive && hasMore && visibleProducts.length > 0 && (
            <button
              type="button"
              className="pos-load-more-button"
              onClick={() => void requestNextPage('manual')}
              disabled={isLoadingNextPage}
            >
              Cargar más productos
            </button>
          )}
        </div>
      </div>

      <ProductModifiersModal
        show={modModalOpen}
        onClose={handleCloseModModal}
        product={selectedProductForMod}
        onConfirm={handleConfirmModifiers}
      />

      <VariantSelectorModal
        show={variantModalOpen}
        onClose={handleCloseVariantModal}
        product={selectedProductForVariant}
        onConfirm={handleConfirmVariants}
        preloadedBatches={preloadedBatches}
      />
    </div>
  );
}
