// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMocks = vi.hoisted(() => ({
  INVENTORY_CATALOG_PAGE_SIZE: 50,
  INVENTORY_UNCATEGORIZED_FILTER: Object.freeze({ type: 'uncategorized' }),
  compareInventoryCatalogProducts: (left, right) => String(right.id).localeCompare(String(left.id)),
  isInventoryUncategorizedFilter: (categoryId) => categoryId?.type === 'uncategorized',
  normalizeInventoryCategoryFilter: (categoryId) => (
    categoryId?.type === 'uncategorized'
      ? queryMocks.INVENTORY_UNCATEGORIZED_FILTER
      : (categoryId ?? null)
  ),
  loadCatalogCategories: vi.fn(),
  queryInventoryCatalogPage: vi.fn(),
  queryInventoryCatalogProductById: vi.fn()
}));

vi.mock('../../services/products/productCatalogQueryService', () => queryMocks);
vi.mock('../../services/products/productCatalogEvents', () => ({
  subscribeProductCatalogEvents: vi.fn(() => () => {})
}));
vi.mock('../../services/db/databaseRecoveryState', () => ({
  classifyDatabaseError: () => ({ structural: false }),
  isDatabaseRecoveryPending: () => false,
  reportStructuralDatabaseErrorOnce: vi.fn()
}));
vi.mock('../../services/Logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { useInventoryCatalogStore } from '../useInventoryCatalogStore';

const initialState = () => ({
  items: [],
  menu: [],
  categories: [],
  filters: {
    categoryId: null,
    status: 'active',
    productType: 'sellable',
    outOfStockOnly: false,
    expiredOnly: false
  },
  pageSize: 50,
  nextCursor: null,
  hasMore: true,
  loadedPageCount: 0,
  requestVersion: 0,
  initialized: false,
  isLoadingInitial: false,
  isLoadingNextPage: false,
  isRefreshing: false,
  cursorStack: [null],
  currentPageIndex: 0,
  isLoading: false,
  isInvalidating: false
});

const makeProducts = (start, count) => Array.from({ length: count }, (_, index) => ({
  id: `product-${String(start + index).padStart(3, '0')}`,
  createdAt: '2026-08-01T12:00:00.000Z',
  productType: 'sellable',
  isActive: true
}));

beforeEach(() => {
  vi.clearAllMocks();
  useInventoryCatalogStore.setState(initialState());
  queryMocks.loadCatalogCategories.mockResolvedValue([]);
  queryMocks.queryInventoryCatalogPage.mockResolvedValue({
    data: [],
    nextCursor: null,
    hasMore: false
  });
  queryMocks.queryInventoryCatalogProductById.mockResolvedValue(null);
});

describe('Inventory catalog accumulation and concurrency', () => {
  it('distinguishes superseded product reads even after a newer read has completed', async () => {
    const first = Promise.withResolvers();
    const last = Promise.withResolvers();
    queryMocks.queryInventoryCatalogProductById.mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: 'p', stock: 3 }).mockReturnValueOnce(last.promise);
    const read = () => useInventoryCatalogStore.getState().reconcileProductById('p', { detailed: true });
    const stale = read();
    expect(await read()).toEqual({ status: 'completed' });
    const current = read();
    first.resolve({ id: 'p', stock: 0 });
    expect(await stale).toEqual({ status: 'superseded' });
    last.resolve({ id: 'p', stock: 5 });
    expect(await current).toEqual({ status: 'completed' });
    expect(useInventoryCatalogStore.getState().items[0].stock).toBe(5);
  });

  it('accumulates 50 + 2 products instead of replacing the first page', async () => {
    const firstPage = makeProducts(0, 50);
    const secondPage = makeProducts(50, 2);
    queryMocks.queryInventoryCatalogPage
      .mockResolvedValueOnce({
        data: firstPage,
        nextCursor: { createdAt: '2026-08-01T12:00:00.000Z', id: 'product-000' },
        hasMore: true
      })
      .mockResolvedValueOnce({ data: secondPage, nextCursor: null, hasMore: false });

    await useInventoryCatalogStore.getState().loadFirstPage();
    await useInventoryCatalogStore.getState().loadNextPage();

    expect(useInventoryCatalogStore.getState().items).toHaveLength(52);
    expect(new Set(useInventoryCatalogStore.getState().items.map(({ id }) => id)).size).toBe(52);
    expect(useInventoryCatalogStore.getState().hasMore).toBe(false);
  });

  it('coalesces two rapid next-page requests into one effective query', async () => {
    let resolvePage;
    const pendingPage = new Promise((resolve) => { resolvePage = resolve; });
    useInventoryCatalogStore.setState({
      items: makeProducts(0, 50),
      menu: makeProducts(0, 50),
      nextCursor: { createdAt: '2026-08-01T12:00:00.000Z', id: 'product-000' },
      hasMore: true,
      loadedPageCount: 1,
      initialized: true
    });
    queryMocks.queryInventoryCatalogPage.mockReturnValueOnce(pendingPage);

    const first = useInventoryCatalogStore.getState().loadNextPage();
    const second = useInventoryCatalogStore.getState().loadNextPage();
    expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(1);

    resolvePage({ data: makeProducts(50, 2), nextCursor: null, hasMore: false });
    await Promise.all([first, second]);
    expect(useInventoryCatalogStore.getState().items).toHaveLength(52);
  });

  it('keeps next-page loading owned while reconciliation replaces a pending read', async () => {
    const stalePage = Promise.withResolvers();
    const replacement = Promise.withResolvers();
    const cursor = { createdAt: '2026-08-01T12:00:00.000Z', id: 'product-000' };
    const nextCursor = { ...cursor, id: 'product-050' };
    const firstPage = makeProducts(0, 50);
    useInventoryCatalogStore.setState({
      items: firstPage, menu: firstPage, nextCursor: cursor,
      cursorStack: [null, cursor], loadedPageCount: 1, initialized: true
    });
    queryMocks.queryInventoryCatalogPage
      .mockReturnValueOnce(stalePage.promise)
      .mockReturnValueOnce(replacement.promise)
      .mockResolvedValue({ data: makeProducts(50, 50), nextCursor, hasMore: true });
    queryMocks.queryInventoryCatalogProductById.mockResolvedValueOnce({ ...firstPage[0], stock: 7 });
    const load = useInventoryCatalogStore.getState().loadNextPage();

    expect(await useInventoryCatalogStore.getState().reconcileProductById(firstPage[0].id)).toBe(true);
    stalePage.resolve({ data: [{ id: 'stale-product' }], nextCursor, hasMore: true });
    await vi.waitFor(() => expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(2));
    const loading = useInventoryCatalogStore.getState().isLoadingNextPage;
    const busy = useInventoryCatalogStore.getState().isLoading;
    const competing = useInventoryCatalogStore.getState().loadNextPage();
    replacement.resolve({ data: makeProducts(50, 50), nextCursor, hasMore: true });
    const outcomes = await Promise.all([load, competing]);

    expect(loading).toBe(true);
    expect(busy).toBe(true);
    expect(outcomes).toEqual([true, false]);
    expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(2);
    expect(queryMocks.queryInventoryCatalogPage.mock.calls.map(([args]) => args.cursor)).toEqual([cursor, cursor]);
    expect(useInventoryCatalogStore.getState()).toMatchObject({
      loadedPageCount: 2, currentPageIndex: 1, nextCursor,
      cursorStack: [null, cursor, nextCursor], isLoadingNextPage: false, isLoading: false
    });
    expect(useInventoryCatalogStore.getState().items).toHaveLength(100);
    expect(useInventoryCatalogStore.getState().items.find(({ id }) => id === firstPage[0].id).stock).toBe(7);
    expect(useInventoryCatalogStore.getState().items.some(({ id }) => id === 'stale-product')).toBe(false);
  });

  it('releases next-page loading after a replacement read fails and allows a read-only retry', async () => {
    const stalePage = Promise.withResolvers();
    const replacement = Promise.withResolvers();
    const cursor = { createdAt: '2026-08-01T12:00:00.000Z', id: 'product-000' };
    const firstPage = makeProducts(0, 50);
    useInventoryCatalogStore.setState({
      items: firstPage, menu: firstPage, nextCursor: cursor,
      cursorStack: [null, cursor], loadedPageCount: 1, initialized: true
    });
    queryMocks.queryInventoryCatalogPage
      .mockReturnValueOnce(stalePage.promise)
      .mockReturnValueOnce(replacement.promise)
      .mockResolvedValueOnce({ data: makeProducts(50, 2), nextCursor: null, hasMore: false });
    queryMocks.queryInventoryCatalogProductById.mockResolvedValueOnce({ ...firstPage[0], stock: 7 });
    const load = useInventoryCatalogStore.getState().loadNextPage();
    await useInventoryCatalogStore.getState().reconcileProductById(firstPage[0].id);
    stalePage.resolve({ data: [], nextCursor: null, hasMore: false });
    await vi.waitFor(() => expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(2));
    replacement.reject(new Error('temporary read failure'));

    expect(await load).toBe(false);
    expect(useInventoryCatalogStore.getState()).toMatchObject({
      loadedPageCount: 1, currentPageIndex: 0, nextCursor: cursor,
      isLoadingNextPage: false, isLoading: false
    });
    expect(await useInventoryCatalogStore.getState().loadNextPage()).toBe(true);
    expect(useInventoryCatalogStore.getState()).toMatchObject({
      loadedPageCount: 2, currentPageIndex: 1, hasMore: false
    });
    expect(useInventoryCatalogStore.getState().items).toHaveLength(52);
  });

  it('ignores a stale category response after the view changes', async () => {
    let resolveOldView;
    const oldView = new Promise((resolve) => { resolveOldView = resolve; });
    queryMocks.queryInventoryCatalogPage.mockImplementation(({ categoryId }) => {
      if (categoryId === 'old-category') return oldView;
      return Promise.resolve({
        data: [{ id: 'new-category-product', categoryId: 'new-category' }],
        nextCursor: null,
        hasMore: false
      });
    });

    useInventoryCatalogStore.getState().setFilters({ categoryId: 'old-category' });
    await vi.waitFor(() => expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(1));
    useInventoryCatalogStore.getState().setFilters({ categoryId: 'new-category' });
    await vi.waitFor(() => {
      expect(useInventoryCatalogStore.getState().items).toEqual([
        { id: 'new-category-product', categoryId: 'new-category' }
      ]);
    });

    resolveOldView({
      data: [{ id: 'stale-product', categoryId: 'old-category' }],
      nextCursor: null,
      hasMore: false
    });
    await Promise.resolve();
    expect(useInventoryCatalogStore.getState().items.map(({ id }) => id))
      .toEqual(['new-category-product']);
  });

  it('resets pagination for the uncategorized view and keeps that view through category refresh', async () => {
    useInventoryCatalogStore.setState({
      items: makeProducts(0, 50),
      menu: makeProducts(0, 50),
      nextCursor: { createdAt: '2026-08-01T12:00:00.000Z', id: 'product-000' },
      loadedPageCount: 3,
      currentPageIndex: 2,
      initialized: true
    });
    queryMocks.queryInventoryCatalogPage.mockResolvedValue({
      data: [{ id: 'uncategorized-product', categoryId: '' }],
      nextCursor: null,
      hasMore: false
    });

    useInventoryCatalogStore.getState().setFilters({
      categoryId: queryMocks.INVENTORY_UNCATEGORIZED_FILTER
    });
    await vi.waitFor(() => expect(queryMocks.queryInventoryCatalogPage).toHaveBeenCalledTimes(1));

    expect(queryMocks.queryInventoryCatalogPage.mock.calls[0][0].categoryId)
      .toBe(queryMocks.INVENTORY_UNCATEGORIZED_FILTER);
    expect(useInventoryCatalogStore.getState()).toMatchObject({
      filters: { categoryId: queryMocks.INVENTORY_UNCATEGORIZED_FILTER },
      currentPageIndex: 0,
      loadedPageCount: 1,
      items: [{ id: 'uncategorized-product', categoryId: '' }]
    });

    queryMocks.loadCatalogCategories.mockResolvedValue([{ id: 'drinks', name: 'Bebidas' }]);
    await useInventoryCatalogStore.getState().refreshCategories();
    expect(useInventoryCatalogStore.getState().filters.categoryId)
      .toBe(queryMocks.INVENTORY_UNCATEGORIZED_FILTER);
  });

  it('reconciles edits, category changes, deletion and productType changes by id', async () => {
    useInventoryCatalogStore.setState({
      items: [{ id: 'product-1', name: 'Old', categoryId: 'selected' }],
      menu: [{ id: 'product-1', name: 'Old', categoryId: 'selected' }],
      filters: { ...initialState().filters, categoryId: 'selected' },
      initialized: true
    });

    queryMocks.queryInventoryCatalogProductById.mockResolvedValueOnce({
      id: 'product-1',
      name: 'Updated',
      categoryId: 'selected'
    });
    await useInventoryCatalogStore.getState().reconcileProductById('product-1');
    expect(useInventoryCatalogStore.getState().items[0].name).toBe('Updated');

    queryMocks.queryInventoryCatalogProductById.mockResolvedValueOnce(null);
    await useInventoryCatalogStore.getState().reconcileProductById('product-1');
    expect(useInventoryCatalogStore.getState().items).toEqual([]);

    queryMocks.queryInventoryCatalogProductById.mockResolvedValueOnce({
      id: 'product-2',
      name: 'New sellable',
      categoryId: 'selected',
      productType: 'sellable'
    });
    await useInventoryCatalogStore.getState().reconcileProductById('product-2');
    expect(useInventoryCatalogStore.getState().items.map(({ id }) => id)).toEqual(['product-2']);
  });
});
