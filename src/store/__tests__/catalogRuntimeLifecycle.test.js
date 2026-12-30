// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readiness: { ready: true, runtime: { opaqueId: 'tenant-a', generation: 1 } },
  tenantListener: null,
  catalogListener: null,
  queryPage: vi.fn(),
  queryProduct: vi.fn(),
  categories: vi.fn(),
  errors: vi.fn()
}));

vi.mock('../../services/db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: () => mocks.readiness
}));
vi.mock('../../services/tenant/localTenantPolicy', () => ({
  localTenantAccessController: { subscribe: (listener) => { mocks.tenantListener = listener; return () => {}; } }
}));
vi.mock('../../services/products/productCatalogEvents', () => ({
  subscribeProductCatalogEvents: (listener) => { mocks.catalogListener = listener; return () => {}; }
}));
vi.mock('../../services/products/productCatalogQueryService', () => ({
  INVENTORY_CATALOG_PAGE_SIZE: 50,
  compareInventoryCatalogProducts: () => 0,
  normalizeInventoryCategoryFilter: (value) => value,
  isInventoryUncategorizedFilter: () => false,
  loadCatalogCategories: mocks.categories,
  queryInventoryCatalogPage: mocks.queryPage,
  queryInventoryCatalogProductById: mocks.queryProduct
}));
vi.mock('../../services/db/databaseRecoveryState', () => ({
  classifyDatabaseError: () => ({ structural: false }),
  isDatabaseRecoveryPending: () => false,
  reportStructuralDatabaseErrorOnce: vi.fn()
}));
vi.mock('../../services/Logger', () => ({ default: { error: mocks.errors, warn: vi.fn(), log: vi.fn() } }));

import { useInventoryCatalogStore } from '../useInventoryCatalogStore';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';

const resetStore = () => useInventoryCatalogStore.setState({
  items: [], menu: [], categories: [],
  filters: { categoryId: null, status: 'active', productType: null, outOfStockOnly: false, expiredOnly: false },
  nextCursor: null, hasMore: false, loadedPageCount: 1, requestVersion: 0, initialized: true,
  isLoadingInitial: false, isLoadingNextPage: false, isRefreshing: false,
  cursorStack: [null], currentPageIndex: 0, isLoading: false, isInvalidating: false
});

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

describe('inventory catalog tenant runtime lifecycle', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.queryPage.mockReset();
    mocks.queryProduct.mockReset();
    mocks.readiness = { ready: true, runtime: { opaqueId: 'tenant-a', generation: 1 } };
    mocks.categories.mockResolvedValue([]);
    mocks.queryPage.mockResolvedValue({ data: [{ id: 'a-only' }], nextCursor: null, hasMore: false });
    resetStore();
    await useInventoryCatalogStore.getState().refreshCurrentPages();
  });

  it('does not read or log during a closed runtime and replays once only for the same tenant generation', async () => {
    mocks.queryPage.mockClear();
    mocks.categories.mockClear();
    mocks.readiness = { ready: false, runtime: null };
    mocks.catalogListener({ type: 'wake-up' });
    await flush();

    expect(mocks.queryPage).not.toHaveBeenCalled();
    expect(mocks.categories).not.toHaveBeenCalled();
    expect(mocks.errors).not.toHaveBeenCalled();
    expect(useInventoryCatalogStore.getState()).toMatchObject({
      isLoading: false, isRefreshing: false, isInvalidating: false
    });

    mocks.readiness = { ready: true, runtime: { opaqueId: 'tenant-a', generation: 1 } };
    mocks.tenantListener();
    await flush();
    expect(mocks.queryPage).toHaveBeenCalledTimes(1);
    expect(mocks.categories).toHaveBeenCalledTimes(1);
  });

  it('drops a deferred A invalidation when B becomes ready', async () => {
    mocks.queryPage.mockClear();
    mocks.categories.mockClear();
    mocks.readiness = { ready: false, runtime: null };
    mocks.catalogListener({ type: 'wake-up' });
    await flush();

    mocks.readiness = { ready: true, runtime: { opaqueId: 'tenant-b', generation: 2 } };
    mocks.tenantListener();
    await flush();
    expect(mocks.queryPage).not.toHaveBeenCalled();
    expect(mocks.categories).not.toHaveBeenCalled();
  });
  it('distinguishes a concurrent refresh from a failed read and applies the completed view', async () => {
    let resolvePage;
    const deferred = new Promise((resolve) => { resolvePage = resolve; });
    mocks.queryPage.mockReturnValueOnce(deferred);
    const first = useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
    const second = await useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
    expect(second.status).toBe('pending');
    resolvePage({ data: [{ id: 'edited', name: 'New version' }], nextCursor: null, hasMore: false });
    expect((await first).status).toBe('completed');
    expect(useInventoryCatalogStore.getState().items).toEqual([{ id: 'edited', name: 'New version' }]);
    expect(useInventoryCatalogStore.getState().catalogReadEvidence.productId).toBeNull();
  });

  it('discards an obsolete refresh when filters replace its request', async () => {
    let resolvePage;
    const deferred = new Promise((resolve) => { resolvePage = resolve; });
    mocks.queryPage.mockReturnValueOnce(deferred).mockResolvedValueOnce({ data: [{ id: 'filtered' }], nextCursor: null, hasMore: false });
    const old = useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
    useInventoryCatalogStore.getState().setFilters({ categoryId: 'other' });
    await flush();
    resolvePage({ data: [{ id: 'obsolete' }], nextCursor: null, hasMore: false });
    expect((await old).status).toBe('superseded');
    expect(useInventoryCatalogStore.getState().items).toEqual([{ id: 'filtered' }]);
  });

  it('reports a real product read failure separately and records a later product reconciliation', async () => {
    const before = useInventoryCatalogStore.getState().catalogReadEpoch;
    mocks.queryPage.mockRejectedValueOnce(new Error('local read failed'));
    expect(await useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true }))
      .toEqual({ status: 'failed' });
    mocks.queryProduct.mockResolvedValueOnce({ id: 'a-only', name: 'updated' });
    expect(await useInventoryCatalogStore.getState().reconcileProductById('a-only')).toBe(true);
    const state = useInventoryCatalogStore.getState();
    expect(state.items[0].name).toBe('updated');
    expect(state.catalogReadEvidence).toMatchObject({ productId: 'a-only', requestVersion: state.requestVersion });
    expect(state.catalogReadEvidence.epoch).toBeGreaterThan(before);
  });

  it('does not apply an in-flight product refresh after the tenant changes', async () => {
    let resolvePage;
    mocks.queryPage.mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve; }));
    const before = useInventoryCatalogStore.getState().items;
    const refresh = useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
    mocks.readiness = { ready: true, runtime: { opaqueId: 'tenant-b', generation: 2 } };
    resolvePage({ data: [{ id: 'tenant-a-stale' }], nextCursor: null, hasMore: false });
    expect((await refresh).status).toBe('superseded');
    expect(useInventoryCatalogStore.getState().items).toEqual(before);
  });

  it('does not treat an earlier read of the same product as the newer edit', async () => {
    let resolveOld;
    mocks.queryProduct.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ id: 'a-only', name: 'new version' });
    const oldRead = useInventoryCatalogStore.getState().reconcileProductById('a-only');
    const oldEpoch = useInventoryCatalogStore.getState().catalogReadEpoch;
    expect(await useInventoryCatalogStore.getState().reconcileProductById('a-only')).toBe(true);
    resolveOld({ id: 'a-only', name: 'old version' });
    expect(await oldRead).toBe(false);
    const state = useInventoryCatalogStore.getState();
    expect(state.items.find((product) => product.id === 'a-only').name).toBe('new version');
    expect(state.catalogReadEvidence.epoch).toBeGreaterThan(oldEpoch);
  });

  it('discards an in-flight read after an actor session generation changes', async () => {
    const original = actorRuntimeController.getState.bind(actorRuntimeController);
    let generation = original().generation;
    const spy = vi.spyOn(actorRuntimeController, 'getState').mockImplementation(() => ({ ...original(), generation }));
    try {
      let resolvePage;
      mocks.queryPage.mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve; }));
      const before = useInventoryCatalogStore.getState().items;
      const refresh = useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
      generation += 1;
      resolvePage({ data: [{ id: 'old-actor' }], nextCursor: null, hasMore: false });
      expect((await refresh).status).toBe('superseded');
      expect(useInventoryCatalogStore.getState().items).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts a refreshed filtered page even when the saved product is outside it', async () => {
    useInventoryCatalogStore.setState({ filters: { categoryId: 'other', status: 'active', productType: 'sellable', outOfStockOnly: false, expiredOnly: false } });
    mocks.queryPage.mockResolvedValueOnce({ data: [{ id: 'visible' }], nextCursor: { id: 'visible', createdAt: '2026-01-01' }, hasMore: true });
    const outcome = await useInventoryCatalogStore.getState().refreshCurrentPages({ includeCategories: false, detailed: true });
    const state = useInventoryCatalogStore.getState();
    expect(outcome.status).toBe('completed');
    expect(state.items).toEqual([{ id: 'visible' }]);
    expect(state.hasMore).toBe(true);
    expect(state.filters.categoryId).toBe('other');
    expect(state.catalogReadEvidence).toMatchObject({ productId: null, requestVersion: state.requestVersion });
  });

  it('does not apply categories read for a previous tenant', async () => {
    let resolveCategories;
    mocks.categories.mockReturnValueOnce(new Promise((resolve) => { resolveCategories = resolve; }));
    const before = useInventoryCatalogStore.getState().categories;
    const refresh = useInventoryCatalogStore.getState().refreshCategories();
    mocks.readiness = { ready: true, runtime: { opaqueId: 'tenant-b', generation: 2 } };
    resolveCategories([{ id: 'previous-tenant-category' }]);
    expect(await refresh).toBe(false);
    expect(useInventoryCatalogStore.getState().categories).toEqual(before);
  });

});
