// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const STORES = { MENU: 'menu', PRODUCT_BATCHES: 'product_batches' };
let isolatedDb;
let queryPosCatalogPage;
let queryInventoryCatalogPage;

const makeProduct = (index) => ({
  id: `real-idb-product-${String(index).padStart(3, '0')}`,
  name: `Real IndexedDB Product ${index}`,
  name_lower: `real indexeddb product ${index}`,
  createdAt: index < 75
    ? '2026-07-31T12:00:00.000Z'
    : `2026-07-30T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
  categoryId: index < 110 ? 'large-category' : 'other-category',
  productType: 'sellable',
  isActive: true,
  stock: 10
});

beforeAll(async () => {
  isolatedDb = new Dexie(`pos-pagination-${crypto.randomUUID()}`);
  isolatedDb.version(1).stores({
    [STORES.MENU]: 'id, createdAt, categoryId',
    [STORES.PRODUCT_BATCHES]: 'id, productId, expiryDate'
  });
  await isolatedDb.open();
  await isolatedDb.table(STORES.MENU).bulkPut(
    Array.from({ length: 125 }, (_, index) => makeProduct(index))
  );
  await isolatedDb.table(STORES.MENU).bulkPut([
    {
      ...makeProduct(500),
      id: 'same-time-Z',
      createdAt: '2026-07-31T12:30:00.000Z',
      categoryId: 'same-time'
    },
    {
      ...makeProduct(501),
      id: 'same-time-a',
      createdAt: '2026-07-31T12:30:00.000Z',
      categoryId: 'same-time'
    },
    ...Array.from({ length: 52 }, (_, index) => ({
      ...makeProduct(300 + index),
      id: `inventory-sellable-${String(index).padStart(3, '0')}`,
      categoryId: 'inventory-mixed'
    })),
    ...Array.from({ length: 28 }, (_, index) => ({
      ...makeProduct(400 + index),
      id: `inventory-ingredient-${String(index).padStart(3, '0')}`,
      categoryId: 'inventory-mixed',
      productType: 'ingredient'
    })),
    ...Array.from({ length: 2_000 }, (_, index) => ({
      ...makeProduct(1_000 + index),
      id: `scale-fixture-${String(index).padStart(4, '0')}`
    }))
  ]);

  vi.doMock('../../database', () => ({
    db: isolatedDb,
    STORES,
    loadDataPaginated: vi.fn()
  }));
  vi.doMock('../../db/general', () => ({
    categoriesRepository: { getActiveCategories: vi.fn(async () => []) }
  }));
  ({ queryInventoryCatalogPage, queryPosCatalogPage } = await import('../productCatalogQueryService'));
});

afterAll(async () => {
  isolatedDb.close();
  await isolatedDb.delete();
  vi.doUnmock('../../database');
  vi.doUnmock('../../db/general');
});

describe('POS pagination against real IndexedDB collections', () => {
  it('walks more than 100 category products without omissions or duplicates', async () => {
    const visited = [];
    let cursor = null;
    let hasMore = true;
    let pageCount = 0;

    while (hasMore) {
      const page = await queryPosCatalogPage({
        categoryId: 'large-category',
        cursor,
        pageSize: 50
      });
      visited.push(...page.data);
      cursor = page.nextCursor;
      hasMore = page.hasMore;
      pageCount += 1;
    }

    expect(pageCount).toBe(3);
    expect(visited).toHaveLength(110);
    expect(new Set(visited.map(({ id }) => id)).size).toBe(110);
    expect(visited.slice(0, 75).map(({ id }) => id)).toEqual(
      [...visited.slice(0, 75).map(({ id }) => id)].sort().reverse()
    );
  });
});

describe('Inventory pagination against real IndexedDB collections', () => {
  it('returns 50 + 2 sellable products without letting 28 ingredients consume the page', async () => {
    const first = await queryInventoryCatalogPage({
      categoryId: 'inventory-mixed',
      productType: 'sellable'
    });
    const second = await queryInventoryCatalogPage({
      categoryId: 'inventory-mixed',
      productType: 'sellable',
      cursor: first.nextCursor
    });

    expect(first.data).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(second.data).toHaveLength(2);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.data, ...second.data].map(({ id }) => id)).size).toBe(52);
  });

  it('keeps coincident timestamps in the IndexedDB key order across pages', async () => {
    const page = await queryInventoryCatalogPage({ categoryId: 'same-time', pageSize: 1 });
    const next = await queryInventoryCatalogPage({
      categoryId: 'same-time', pageSize: 1, cursor: page.nextCursor
    });

    expect(page.data.map(({ id }) => id)).toEqual(['same-time-a']);
    expect(next.data.map(({ id }) => id)).toEqual(['same-time-Z']);
    expect(next.hasMore).toBe(false);
  });

  it('materializes only the requested page and lookahead from a large catalog', async () => {
    const page = await queryInventoryCatalogPage({ pageSize: 50 });

    expect(page.data).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    expect(page.scannedRecords).toBe(51);
    expect(page.materializedRecords).toBe(51);
    expect(page.materializedRecords).toBeLessThan(2_207);
  });
});
