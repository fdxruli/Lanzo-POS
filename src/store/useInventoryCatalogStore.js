import { traceTenantRuntime } from '../services/diagnostics/tenantRuntimeTrace';
import { create } from 'zustand';
import Logger from '../services/Logger';
import {
  classifyDatabaseError,
  isDatabaseRecoveryPending,
  reportStructuralDatabaseErrorOnce
} from '../services/db/databaseRecoveryState';
import {
  compareInventoryCatalogProducts,
  isInventoryUncategorizedFilter,
  INVENTORY_CATALOG_PAGE_SIZE,
  loadCatalogCategories,
  normalizeInventoryCategoryFilter,
  queryInventoryCatalogPage,
  queryInventoryCatalogProductById
} from '../services/products/productCatalogQueryService';
import { subscribeProductCatalogEvents } from '../services/products/productCatalogEvents';
import { getTenantRuntimeReadiness } from '../services/db/tenantRuntimeRouter';
import { localTenantAccessController } from '../services/tenant/localTenantPolicy';
import { actorRuntimeController } from '../services/auth/actorRuntimeController';

const BURST_DEDUPE_MS = 300;
let lastInvalidationTime = 0;
let pendingInvalidation = false;
let pendingInvalidationRuntime = null;
let lastKnownRuntime = null;
let unsubscribeCatalogEvents = null;
let initializationRefs = 0;
let catalogReconciliationGeneration = 0;
const productReconciliationVersions = new Map();

const initialFilters = {
  categoryId: null,
  status: 'active',
  productType: null,
  outOfStockOnly: false,
  expiredOnly: false
};

const currentView = (state) => ({ ...state.filters });

const isSelectedCategoryMissing = (categoryId, categories = []) => (
  categoryId !== null
  && categoryId !== undefined
  && !isInventoryUncategorizedFilter(categoryId)
  && !categories.some((category) => String(category.id) === String(categoryId))
);

const isSameView = (state, view) => (
  Object.keys(initialFilters).every((key) => state.filters[key] === view[key])
);

const mergeCatalogItems = (...groups) => {
  const byId = new Map();
  for (const item of groups.flat()) {
    if (item?.id) byId.set(item.id, item);
  }
  return [...byId.values()].sort(compareInventoryCatalogProducts);
};

const reconcileCatalogItems = (items, productId, product) => {
  const existingIndex = items.findIndex((item) => item?.id === productId);
  if (!product) return items.filter((item) => item?.id !== productId);
  if (existingIndex < 0) return mergeCatalogItems(items, [product]);

  const existing = items[existingIndex];
  const nextItems = items.filter((item) => item?.id !== productId);
  nextItems.splice(Math.min(existingIndex, nextItems.length), 0, product);
  return existing?.createdAt === product.createdAt
    ? nextItems
    : mergeCatalogItems(nextItems);
};

const resetInvalidationState = (set) => {
  set({
    isInvalidating: false,
    isLoading: false,
    isLoadingInitial: false,
    isLoadingNextPage: false,
    isRefreshing: false
  });
};

const runtimeKey = (runtime) => runtime && `${runtime.opaqueId}:${runtime.generation}`;
const captureRuntimeReadiness = () => {
  const readiness = getTenantRuntimeReadiness();
  if (readiness.ready && readiness.runtime) lastKnownRuntime = readiness.runtime;
  return readiness;
};
const isExpectedTenantLifecycleError = (error) => [
  'TENANT_RUNTIME_NOT_READY',
  'TENANT_RUNTIME_STALE_HANDLE',
  'LOCAL_TENANT_ACCESS_REQUIRED'
].includes(error?.code || error?.message);
const deferInvalidationForUnavailableRuntime = (set) => {
  const readiness = captureRuntimeReadiness();
  if (readiness.ready) return false;
  const runtime = readiness.runtime || lastKnownRuntime;
  // Without a tenant/generation, retaining a wake-up would make it possible
  // to replay A's cache work under B. Dropping it is the safe outcome.
  pendingInvalidation = Boolean(runtime);
  pendingInvalidationRuntime = runtime || null;
  resetInvalidationState(set);
  return true;
};

const handleStructuralError = (error, set, context) => {
  if (!classifyDatabaseError(error).structural) return false;
  pendingInvalidation = false;
  pendingInvalidationRuntime = null;
  resetInvalidationState(set);
  reportStructuralDatabaseErrorOnce(error, context);
  return true;
};

const drainPendingInvalidation = (get) => {
  const state = get();
  if (!pendingInvalidation || state.isRefreshing || state.isLoadingInitial || state.isLoadingNextPage) {
    return;
  }
  pendingInvalidation = false;
  pendingInvalidationRuntime = null;
  lastInvalidationTime = 0;
  void Promise.resolve().then(() => get().invalidateAndReset());
};

const queryVisiblePages = async ({ view, pageSize, targetPageCount }) => {
  const items = [];
  let cursor = null;
  let hasMore = true;
  let pageCount = 0;

  while (hasMore && pageCount < targetPageCount) {
    const result = await queryInventoryCatalogPage({ ...view, cursor, pageSize });
    items.push(...result.data);
    cursor = result.nextCursor;
    hasMore = result.hasMore;
    pageCount += 1;
  }

  return {
    items: mergeCatalogItems(items),
    nextCursor: cursor,
    hasMore,
    pageCount
  };
};

export const useInventoryCatalogStore = create((set, get) => ({
  items: [],
  menu: [],
  categories: [],
  filters: { ...initialFilters },
  pageSize: INVENTORY_CATALOG_PAGE_SIZE,
  nextCursor: null,
  hasMore: true,
  loadedPageCount: 0,
  requestVersion: 0,
  // Only a read started after a save can prove its current view was reconciled.
  catalogReadEpoch: 0,
  catalogReadEvidence: null,
  initialized: false,
  isLoadingInitial: false,
  isLoadingNextPage: false,
  isRefreshing: false,

  // Compatibility diagnostics for consumers of the previous pager.
  cursorStack: [null],
  currentPageIndex: 0,
  isLoading: false,
  isInvalidating: false,

  initialize: () => {
    initializationRefs += 1;
    if (!unsubscribeCatalogEvents) {
      unsubscribeCatalogEvents = subscribeProductCatalogEvents((event) => {
        const productIds = Array.from(new Set([
          ...(Array.isArray(event?.productIds) ? event.productIds : []),
          ...(event?.productId ? [event.productId] : [])
        ].filter(Boolean)));

        if (productIds.length > 0) {
          void Promise.all(productIds.map((productId) => get().reconcileProductById(productId)));
          return;
        }
        void get().invalidateAndReset();
      });
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      initializationRefs = Math.max(0, initializationRefs - 1);
      if (initializationRefs === 0) {
        unsubscribeCatalogEvents?.();
        unsubscribeCatalogEvents = null;
      }
    };
  },

  destroy: () => {
    initializationRefs = 0;
    unsubscribeCatalogEvents?.();
    unsubscribeCatalogEvents = null;
    productReconciliationVersions.clear();
    pendingInvalidation = false;
    pendingInvalidationRuntime = null;
    lastKnownRuntime = null;
    set((state) => ({ initialized: false, requestVersion: state.requestVersion + 1 }));
  },

  setFilters: (newFilters = {}) => {
    const { searchTerm, ...safeFilters } = newFilters;
    void searchTerm;
    if (Object.keys(safeFilters).length === 0) return false;
    if (Object.prototype.hasOwnProperty.call(safeFilters, 'categoryId')) {
      safeFilters.categoryId = normalizeInventoryCategoryFilter(safeFilters.categoryId);
    }

    const state = get();
    const filters = { ...state.filters, ...safeFilters };
    if (Object.keys(initialFilters).every((key) => filters[key] === state.filters[key])) {
      return false;
    }

    set({
      filters,
      items: [],
      menu: [],
      nextCursor: null,
      cursorStack: [null],
      currentPageIndex: 0,
      loadedPageCount: 0,
      hasMore: true,
      requestVersion: state.requestVersion + 1,
      isLoadingNextPage: false,
      isRefreshing: false
    });
    void get().loadFirstPage();
    return true;
  },

  loadFirstPage: async ({ includeCategories = false, assertCurrent } = {}) => {
    if (isDatabaseRecoveryPending() || !captureRuntimeReadiness().ready) {
      traceTenantRuntime('catalog_skip', 'inventory');
      return false;
    }
    const version = get().requestVersion + 1;
    const readEpoch = get().catalogReadEpoch + 1;
    const readRuntime = runtimeKey(captureRuntimeReadiness().runtime);
    const readActorGeneration = actorRuntimeController.getState().generation;
    const view = currentView(get());
    const reconciliationGeneration = catalogReconciliationGeneration;
    const pageSize = get().pageSize;
    set({
      requestVersion: version,
      catalogReadEpoch: readEpoch,
      isLoadingInitial: true,
      isLoading: true,
      isLoadingNextPage: false,
      nextCursor: null,
      hasMore: true
    });

    try {
      assertCurrent?.();
      const categories = includeCategories ? await loadCatalogCategories() : null;
      assertCurrent?.();
      const result = await queryInventoryCatalogPage({ ...view, cursor: null, pageSize, ...(assertCurrent ? { assertCurrent } : {}) });
      assertCurrent?.();
      if (get().requestVersion !== version || !isSameView(get(), view)
        || (readRuntime && readRuntime !== runtimeKey(captureRuntimeReadiness().runtime))
        || readActorGeneration !== actorRuntimeController.getState().generation) return false;

      if (reconciliationGeneration !== catalogReconciliationGeneration) {
        return get().loadFirstPage({ includeCategories, assertCurrent });
      }
      set({
        items: result.data,
        menu: result.data,
        ...(readRuntime && readRuntime === runtimeKey(captureRuntimeReadiness().runtime)
          ? { catalogReadEvidence: { epoch: readEpoch, productId: null, runtime: readRuntime, actorGeneration: readActorGeneration, requestVersion: version } } : {}),
        ...(categories ? { categories } : {}),
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        cursorStack: [null, ...(result.nextCursor ? [result.nextCursor] : [])],
        currentPageIndex: 0,
        loadedPageCount: 1,
        isLoadingInitial: false,
        isLoading: false,
        initialized: true
      });
      drainPendingInvalidation(get);
      return true;
    } catch (error) {
      if (isExpectedTenantLifecycleError(error)) {
        resetInvalidationState(set);
      } else if (!handleStructuralError(error, set, 'inventory-catalog-load-first-page')) {
        Logger.error('[InventoryCatalogStore] Error cargando primera página:', error);
      }
      return false;
    } finally {
      if (get().requestVersion === version) set({ isLoadingInitial: false, isLoading: false });
    }
  },

  loadNextPage: async () => {
    const state = get();
    if (
      !state.hasMore
      || state.isLoadingNextPage
      || state.isLoadingInitial
      || state.isRefreshing
      || isDatabaseRecoveryPending()
      || !captureRuntimeReadiness().ready
    ) return false;

    const version = state.requestVersion;
    const readRuntime = runtimeKey(captureRuntimeReadiness().runtime);
    const actor = actorRuntimeController.getState().generation;
    const view = currentView(state);
    set({ isLoadingNextPage: true, isLoading: true });
    try {
      // Keep one loading-state owner while a reconciliation invalidates this read.
      let result;
      for (;;) {
        const generation = catalogReconciliationGeneration;
        result = await queryInventoryCatalogPage({
          ...view,
          cursor: state.nextCursor,
          pageSize: state.pageSize
        });
        if (get().requestVersion !== version || !isSameView(get(), view)
          || readRuntime !== runtimeKey(captureRuntimeReadiness().runtime)
          || actor !== actorRuntimeController.getState().generation) return false;
        if (generation === catalogReconciliationGeneration) break;
        if (isDatabaseRecoveryPending() || !captureRuntimeReadiness().ready) return false;
      }

      set((current) => {
        const items = mergeCatalogItems(current.items, result.data);
        return {
          items,
          menu: items,
          nextCursor: result.nextCursor,
          hasMore: result.hasMore,
          cursorStack: [...current.cursorStack, ...(result.nextCursor ? [result.nextCursor] : [])],
          currentPageIndex: current.currentPageIndex + 1,
          loadedPageCount: current.loadedPageCount + 1,
          isLoadingNextPage: false,
          isLoading: false
        };
      });
      drainPendingInvalidation(get);
      return true;
    } catch (error) {
      if (isExpectedTenantLifecycleError(error)) {
        resetInvalidationState(set);
      } else if (!handleStructuralError(error, set, 'inventory-catalog-load-next-page')) {
        Logger.error('[InventoryCatalogStore] Error cargando página siguiente:', error);
      }
      return false;
    } finally {
      if (get().requestVersion === version) set({ isLoadingNextPage: false, isLoading: false });
    }
  },

  fetchPage: (direction = 'current') => (
    direction === 'next' ? get().loadNextPage() : get().loadFirstPage()
  ),

  refreshCategories: async () => {
    const readiness = captureRuntimeReadiness();
    if (isDatabaseRecoveryPending() || !readiness.ready) return false;
    const readRuntime = runtimeKey(readiness.runtime);
    const readActorGeneration = actorRuntimeController.getState().generation;
    const categories = await loadCatalogCategories();
    if ((readRuntime && readRuntime !== runtimeKey(captureRuntimeReadiness().runtime))
      || readActorGeneration !== actorRuntimeController.getState().generation) return false;
    const selectedCategoryMissing = isSelectedCategoryMissing(get().filters.categoryId, categories);
    set((state) => ({
      categories,
      ...(selectedCategoryMissing ? {
        filters: { ...state.filters, categoryId: null },
        requestVersion: state.requestVersion + 1
      } : {})
    }));
    return true;
  },

  refreshCurrentPages: async ({ includeCategories = true, detailed = false } = {}) => {
    const state = get();
    if (state.isRefreshing || state.isLoadingInitial || (detailed && state.isLoadingNextPage) || isDatabaseRecoveryPending() || !captureRuntimeReadiness().ready) return detailed ? { status: 'pending' } : false;
    const version = state.requestVersion + 1;
    const readEpoch = state.catalogReadEpoch + 1;
    const readRuntime = runtimeKey(captureRuntimeReadiness().runtime);
    const readActorGeneration = actorRuntimeController.getState().generation;
    const view = currentView(state);
    const reconciliationGeneration = catalogReconciliationGeneration;
    const targetPageCount = Math.max(1, state.loadedPageCount);
    set({
      requestVersion: version,
      catalogReadEpoch: readEpoch,
      isRefreshing: true,
      isInvalidating: true,
      isLoading: true
    });

    try {
      const categories = includeCategories ? await loadCatalogCategories() : null;
      const result = await queryVisiblePages({
        view,
        pageSize: state.pageSize,
        targetPageCount
      });
      if (get().requestVersion !== version || !isSameView(get(), view)) return detailed ? { status: 'superseded' } : false;
      if ((readRuntime && readRuntime !== runtimeKey(captureRuntimeReadiness().runtime))
        || readActorGeneration !== actorRuntimeController.getState().generation) return detailed ? { status: 'superseded' } : false;
      if (reconciliationGeneration !== catalogReconciliationGeneration) {
        set({ isRefreshing: false, isInvalidating: false, isLoading: false });
        return get().refreshCurrentPages({ includeCategories, detailed });
      }

      const selectedCategoryMissing = categories
        && isSelectedCategoryMissing(view.categoryId, categories);
      if (selectedCategoryMissing) {
        set({ isRefreshing: false, isInvalidating: false, isLoading: false });
        get().setFilters({ categoryId: null });
        return detailed ? { status: 'superseded' } : true;
      }

      set({
        items: result.items,
        menu: result.items,
        ...(readRuntime ? { catalogReadEvidence: { epoch: readEpoch, productId: null, runtime: readRuntime, actorGeneration: readActorGeneration, requestVersion: version } } : {}),
        ...(categories ? { categories } : {}),
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        cursorStack: [null, ...(result.nextCursor ? [result.nextCursor] : [])],
        currentPageIndex: Math.max(0, result.pageCount - 1),
        loadedPageCount: result.pageCount,
        isRefreshing: false,
        isInvalidating: false,
        isLoading: false,
        initialized: true
      });
      drainPendingInvalidation(get);
      return detailed ? { status: 'completed' } : true;
    } catch (error) {
      if (isExpectedTenantLifecycleError(error)) {
        deferInvalidationForUnavailableRuntime(set);
      } else if (!handleStructuralError(error, set, 'inventory-catalog-refresh-current-pages')) {
        Logger.error('[InventoryCatalogStore] Error refrescando páginas visibles:', error);
      }
      if (detailed) return { status: get().requestVersion !== version || !isSameView(get(), view) ? 'superseded' : (isExpectedTenantLifecycleError(error) || isDatabaseRecoveryPending() ? 'pending' : 'failed') };
      return false;
    } finally {
      if (get().requestVersion === version) {
        set({ isRefreshing: false, isInvalidating: false, isLoading: false });
      }
    }
  },

  loadInitialProducts: () => (
    get().initialized || get().items.length > 0
      ? get().refreshCurrentPages({ includeCategories: true })
      : get().loadFirstPage({ includeCategories: true })
  ),

  reconcileProductById: async (productId, { detailed = false } = {}) => {
    const result = (status) => detailed ? { status } : status === 'completed';
    if (!productId || isDatabaseRecoveryPending() || !captureRuntimeReadiness().ready) return result('pending');
    const version = Symbol(productId);
    productReconciliationVersions.set(productId, version);
    catalogReconciliationGeneration += 1;
    const stateAtStart = get();
    const readEpoch = stateAtStart.catalogReadEpoch + 1;
    const readRuntime = runtimeKey(captureRuntimeReadiness().runtime);
    const readActorGeneration = actorRuntimeController.getState().generation;
    const assertReadContextCurrent = () => {
      const readiness = captureRuntimeReadiness();
      if (!readiness.ready || (readRuntime && readRuntime !== runtimeKey(readiness.runtime))
        || readActorGeneration !== actorRuntimeController.getState().generation) {
        throw Object.assign(new Error('TENANT_RUNTIME_STALE_HANDLE'), { code: 'TENANT_RUNTIME_STALE_HANDLE' });
      }
    };
    set({ catalogReadEpoch: readEpoch });
    const view = currentView(stateAtStart);
    const requestVersion = stateAtStart.requestVersion;

    try {
      const product = await queryInventoryCatalogProductById(productId, {
        ...view, assertCurrent: assertReadContextCurrent
      });
      assertReadContextCurrent();
      if (productReconciliationVersions.get(productId) !== version) return result('superseded');
      if (get().requestVersion !== requestVersion || !isSameView(get(), view)) return result('superseded');
      if ((readRuntime && readRuntime !== runtimeKey(captureRuntimeReadiness().runtime))
        || readActorGeneration !== actorRuntimeController.getState().generation) return result('superseded');

      set((state) => {
        const items = reconcileCatalogItems(state.items, productId, product);
        return { items, menu: items, ...(readRuntime ? { catalogReadEvidence: { epoch: readEpoch, productId, runtime: readRuntime, actorGeneration: readActorGeneration, requestVersion } } : {}) };
      });
      return result('completed');
    } catch (error) {
      if (isExpectedTenantLifecycleError(error)) {
        resetInvalidationState(set);
      } else if (!handleStructuralError(error, set, 'inventory-catalog-reconcile-product')) {
        Logger.error('[InventoryCatalogStore] Error reconciliando producto:', error);
      }
      return result(isExpectedTenantLifecycleError(error) || isDatabaseRecoveryPending() ? 'pending' : 'failed');
    } finally {
      if (productReconciliationVersions.get(productId) === version) {
        productReconciliationVersions.delete(productId);
      }
    }
  },

  invalidateAndReset: () => {
    const now = Date.now();
    const state = get();
    if (isDatabaseRecoveryPending()) {
      resetInvalidationState(set);
      return Promise.resolve(false);
    }
    if (deferInvalidationForUnavailableRuntime(set)) return Promise.resolve(false);
    if (state.isRefreshing || state.isLoadingInitial || state.isLoadingNextPage) {
      pendingInvalidation = true;
      return Promise.resolve(false);
    }
    if (now - lastInvalidationTime < BURST_DEDUPE_MS) return Promise.resolve(false);

    lastInvalidationTime = now;
    return get().refreshCurrentPages({ includeCategories: true }).finally(() => {
      if (pendingInvalidation) {
        pendingInvalidation = false;
        lastInvalidationTime = 0;
        void get().invalidateAndReset();
      }
    });
  }
}));

// A subscriber is a view-cache convenience only. The runtime proxy and tenant
// middleware remain the enforcing boundary for every business operation.
localTenantAccessController.subscribe(() => {
  const readiness = captureRuntimeReadiness();
  if (!pendingInvalidation || !readiness.ready || !readiness.runtime) return;
  if (runtimeKey(readiness.runtime) !== runtimeKey(pendingInvalidationRuntime)) {
    pendingInvalidation = false;
    pendingInvalidationRuntime = null;
    return;
  }
  pendingInvalidation = false;
  pendingInvalidationRuntime = null;
  lastInvalidationTime = 0;
  void Promise.resolve().then(() => useInventoryCatalogStore.getState().invalidateAndReset());
});

if (typeof window !== 'undefined') {
  useInventoryCatalogStore.getState().initialize();
}
