import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callRpc: vi.fn(),
  tables: {},
  dbOpen: true,
  dbOpenFn: vi.fn()
}));

vi.mock('../loyaltyWalletRepository', () => ({
  callLoyaltySettingsRpc: (...args) => mocks.callRpc(...args)
}));

vi.mock('../../db/dexie', () => ({
  db: {
    name: 'license-1',
    isOpen: () => mocks.dbOpen,
    open: (...args) => mocks.dbOpenFn(...args),
    table: (name) => mocks.tables[name] || { bulkGet: async () => [], toArray: async () => [] }
  },
  STORES: { MENU: 'menu', CATEGORIES: 'categories', LABORATORIES: 'laboratories' }
}));

import {
  resolveLoyaltyExclusions,
  searchLoyaltyExclusionCatalog
} from '../loyaltyWalletExclusionCatalog';

const actorHandle = { assertCurrent: vi.fn() };
const product = (id, overrides = {}) => ({
  id, name: `Producto ${id}`, status: 'active', selectable: true,
  barcode: null, sku: null, active_substance: null, presentation: null,
  category: null, laboratory: null, ...overrides
});
const resolution = (products = [], categories = [], laboratories = []) => ({
  success: true,
  items_by_type: {
    excluded_product_ids: products,
    excluded_category_ids: categories,
    excluded_laboratory_ids: laboratories
  }
});
const resolved = (id, status = 'active', name = `Nombre ${id}`) => ({
  id,
  canonical_id: status === 'unknown' ? null : id,
  name: status === 'unknown' ? null : name,
  status,
  selectable: status === 'active',
  reason: status === 'unknown' ? 'cloud_identity_not_found' : null
});

afterEach(() => {
  vi.clearAllMocks();
  mocks.tables = {};
  mocks.dbOpen = true;
});

describe('loyalty wallet exclusion Cloud catalog', () => {
  it('returns bounded canonical product results with safe presentation fields', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null,
      items: [product('cloud-product-1', {
        name: 'Ácido acetilsalicílico', barcode: '750123', sku: 'SKU-750',
        active_substance: 'Ácido acetilsalicílico', presentation: 'Tabletas 500 mg',
        category: { id: 'cloud-category-1', name: 'Analgésicos', status: 'active' },
        laboratory: { id: 'cloud-lab-1', name: 'Prismex', status: 'active' }
      })]
    });

    const result = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'ACIDO acetilsalicilico', actorHandle
    });

    expect(result).toMatchObject({ source: 'cloud', verified: true, entityType: 'product', hasMore: false });
    expect(result.items[0]).toEqual({
      id: 'cloud-product-1', name: 'Ácido acetilsalicílico', status: 'active', selectable: true,
      barcode: '750123', sku: 'SKU-750', matchedAlias: null,
      activeSubstance: 'Ácido acetilsalicílico', presentation: 'Tabletas 500 mg',
      category: { id: 'cloud-category-1', name: 'Analgésicos', status: 'active' },
      laboratory: { id: 'cloud-lab-1', name: 'Prismex', status: 'active' }
    });
    expect(mocks.callRpc).toHaveBeenCalledWith(expect.objectContaining({
      rpcName: 'pos_loyalty_search_exclusion_catalog_v1',
      licenseKey: 'license-1', actorHandle,
      params: { p_entity_type: 'product', p_query: 'ACIDO acetilsalicilico', p_page_size: 25, p_cursor: null }
    }));
    expect(JSON.stringify(result.items[0])).not.toMatch(/"(?:cost|price|stock|committed_stock)"/u);
  });

  it.each([
    ['7501234567890', 'barcode'],
    ['SKU-ABC-1', 'SKU']
  ])('passes %s through for the Cloud %s index', async (query) => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null,
      items: [product('cloud-product-code')]
    });
    await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', entityType: 'product', query });
    expect(mocks.callRpc.mock.calls[0][0].params.p_query).toBe(query);
  });

  it('represents empty pages and non-selectable archived search results', async () => {
    mocks.callRpc.mockResolvedValueOnce({
      success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null, items: []
    }).mockResolvedValueOnce({
      success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null,
      items: [{ id: 'archived-category', name: 'Archivada', status: 'archived', selectable: false }]
    });
    const empty = await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', entityType: 'category' });
    const archived = await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', entityType: 'category' });
    expect(empty.items).toEqual([]);
    expect(archived.items[0]).toMatchObject({ id: 'archived-category', status: 'archived', selectable: false });
  });

  it('passes the deterministic cursor unchanged and rejects bad limits before dispatch', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'laboratory', has_more: true, page_size: 25,
      next_cursor: { sort_name: 'prismex', id: 'lab-25' }, items: []
    });
    const cursor = { sortName: 'analgesicos', id: 'lab-24' };
    const result = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'laboratory', cursor, pageSize: 25
    });
    expect(result.nextCursor).toEqual({ sortName: 'prismex', id: 'lab-25' });
    expect(mocks.callRpc.mock.calls[0][0].params.p_cursor).toEqual({ sort_name: 'analgesicos', id: 'lab-24' });

    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', pageSize: 51
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'x'.repeat(121)
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'ab'
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'wallet'
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    expect(mocks.callRpc).toHaveBeenCalledTimes(1);
  });

  it('returns a verified laboratory alias from the Cloud search result', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'laboratory', has_more: false, page_size: 25, next_cursor: null,
      items: [{ id: 'lab-cloud-1', name: 'Laboratorios Prismex', status: 'active', selectable: true,
        matched_alias: 'LAB. Prismex' }]
    });
    const result = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'laboratory', query: 'LAB. Prismex'
    });
    expect(result.items[0]).toEqual({
      id: 'lab-cloud-1', name: 'Laboratorios Prismex', status: 'active', selectable: true,
      matchedAlias: 'LAB. Prismex'
    });
  });

  it('walks more than 500 products through 50-row cursor pages without duplicate IDs', async () => {
    const total = 525;
    mocks.callRpc.mockImplementation(async ({ params }) => {
      const offset = params.p_cursor ? Number(params.p_cursor.sort_name) : 0;
      const end = Math.min(offset + params.p_page_size, total);
      const items = Array.from({ length: end - offset }, (_, index) => {
        const ordinal = offset + index + 1;
        return product(`bulk-${ordinal}`, { name: `Bulk ${ordinal}` });
      });
      return {
        success: true, entity_type: params.p_entity_type, page_size: params.p_page_size,
        has_more: end < total,
        next_cursor: end < total ? { sort_name: String(end), id: `bulk-${end}` } : null,
        items
      };
    });
    const seen = new Set();
    let cursor = null;
    do {
      const page = await searchLoyaltyExclusionCatalog({
        licenseKey: 'license-1', entityType: 'product', query: 'bulk', pageSize: 50, cursor
      });
      expect(page.items.length).toBeLessThanOrEqual(50);
      for (const item of page.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (cursor);
    expect(seen.size).toBe(525);
    expect(mocks.callRpc).toHaveBeenCalledTimes(11);
    expect(mocks.callRpc.mock.calls.every(([args]) => args.params.p_page_size === 50)).toBe(true);
  });

  it('preserves stored IDs and exposes archived, unknown, and local-pending states', async () => {
    mocks.callRpc.mockResolvedValue(resolution([
      resolved('cloud-active'),
      resolved('cloud-archived', 'archived'),
      resolved('other-license-id', 'unknown'),
      resolved('local-pending-id', 'unknown')
    ]));
    mocks.tables.menu = {
      bulkGet: vi.fn(async (ids) => ids.map((id) => (id === 'local-pending-id'
        ? { id, businessKey: 'license-1', syncStatus: 'pending', pendingOperationId: 'outbox-id' }
        : undefined)))
    };

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: [
        'cloud-active', 'cloud-archived', 'other-license-id', 'local-pending-id'
      ] }, actorHandle
    });

    expect(result.itemsByType.product.map((item) => item.storedId)).toEqual([
      'cloud-active', 'cloud-archived', 'other-license-id', 'local-pending-id'
    ]);
    expect(result.itemsByType.product[0]).toMatchObject({ canonicalId: 'cloud-active', name: 'Nombre cloud-active', status: 'active', eligibleForNewExclusion: true });
    expect(result.itemsByType.product[1]).toMatchObject({ status: 'archived', eligibleForNewExclusion: false });
    expect(result.itemsByType.product[2]).toMatchObject({ status: 'unknown', name: null, canonicalId: null });
    expect(result.itemsByType.product[3]).toMatchObject({ status: 'pending_sync', name: null, canonicalId: null });
    expect(mocks.callRpc).toHaveBeenCalledTimes(1);
  });

  it('resolves an exact Local laboratory alias only after Cloud confirms its canonical ID', async () => {
    mocks.callRpc.mockResolvedValueOnce(resolution([], [], [resolved('lab-local-old', 'unknown')]))
      .mockResolvedValueOnce(resolution([], [], [resolved('lab-cloud-canonical')]));
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => [{
        id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
        syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
      }])
    };
    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { laboratory: ['lab-local-old'] }
    });
    expect(result.itemsByType.laboratory[0]).toMatchObject({
      storedId: 'lab-local-old', canonicalId: 'lab-cloud-canonical', name: 'Nombre lab-cloud-canonical',
      status: 'active', identitySource: 'verified_local_alias', eligibleForNewExclusion: false
    });
    expect(mocks.callRpc).toHaveBeenCalledTimes(2);
    expect(mocks.callRpc.mock.calls[1][0].params.p_exclusions.excluded_laboratory_ids).toEqual(['lab-cloud-canonical']);
  });

  it('rejects malformed resolution lists and propagates cancellation', async () => {
    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: Array(501).fill('product-id') }
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID' });
    expect(mocks.callRpc).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', signal: controller.signal
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.callRpc).not.toHaveBeenCalled();
  });

  it('distinguishes resolution unavailability from a verified empty result', async () => {
    mocks.callRpc.mockRejectedValue(new Error('network unavailable'));
    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['stored-id'] }
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE' });
  });

  it('drops a response when the actor context becomes stale during the request', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null,
      items: [{ id: 'category-1', name: 'Categoría', status: 'active', selectable: true }]
    });
    const staleActor = {
      assertCurrent: vi.fn()
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => { throw new Error('ACTOR_CONTEXT_STALE'); })
    };
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'category', query: 'categoría', actorHandle: staleActor
    })).rejects.toThrow('ACTOR_CONTEXT_STALE');
  });
});
