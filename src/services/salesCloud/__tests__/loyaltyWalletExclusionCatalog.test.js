import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callRpc: vi.fn(),
  tables: {},
  dbOpen: true,
  dbOpenFn: vi.fn(),
  localRuntime: {
    opaqueId: 'tenant-a',
    databaseName: 'LanzoDB_t_tenant-a',
    generation: 1
  }
}));

vi.mock('../loyaltyWalletRepository', () => ({
  callLoyaltySettingsRpc: (...args) => mocks.callRpc(...args)
}));

vi.mock('../../db/dexie', () => ({
  db: {
    name: 'LanzoDB_t_tenant-a',
    isOpen: () => mocks.dbOpen,
    open: (...args) => mocks.dbOpenFn(...args),
    table: (name) => mocks.tables[name] || { bulkGet: async () => [], toArray: async () => [] }
  },
  STORES: { MENU: 'menu', CATEGORIES: 'categories', LABORATORIES: 'laboratories' }
}));

vi.mock('../../db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: () => ({ ready: true, runtime: { ...mocks.localRuntime } }),
  getActiveTenantRuntime: () => ({ ...mocks.localRuntime })
}));

import {
  resolveLoyaltyExclusions,
  searchLoyaltyExclusionCatalog
} from '../loyaltyWalletExclusionCatalog';
import { actorRuntimeController } from '../../auth/actorRuntimeController';
import { cloudCategoryToLocal, cloudProductToLocal, productToCloudPayload } from '../../products/productMapper';

let actorHandle;
const activateActor = ({ actorId = 'staff-a', sessionId = 'session-a', tenantOpaqueId = mocks.localRuntime.opaqueId } = {}) => {
  actorRuntimeController.lock('loyalty_exclusion_fixture_reset');
  actorRuntimeController.beginAuthentication({ actorType: 'staff' });
  actorRuntimeController.grant({
    actorType: 'staff', actorId, sessionId, permissions: ['settings_controls'], tenantOpaqueId
  });
};
const grantActor = (options = {}) => {
  activateActor(options);
  return actorRuntimeController.capture('settings_controls');
};
const switchActor = (options = {}) => activateActor(options);
const product = (id, overrides = {}) => ({
  id, name: `Producto ${id}`, status: 'active', selectable: true,
  barcode: null, sku: null, active_substance: null, presentation: null,
  category: null, laboratory: null, ...overrides
});
const cursorScope = ({ entityType, query = '', categoryId = null, laboratoryId = null, status = null }) => ({
  entity_type: entityType, query, category_id: categoryId, laboratory_id: laboratoryId, status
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
const mappedPendingProduct = (id) => cloudProductToLocal({
  ...productToCloudPayload({ id, name: `Producto Local ${id}`, laboratoryId: null }),
  license_id: 'tenant-a', deleted_at: null, server_version: 3, requires_prescription: false
}, null, { syncStatus: 'pending', pendingOperationId: `outbox:${id}` });
const mappedPendingCategory = (id) => cloudCategoryToLocal({
  id, name: `Categoría Local ${id}`, is_active: true, server_version: 2
}, null, { syncStatus: 'pending', pendingOperationId: `outbox:${id}` });

afterEach(() => {
  actorRuntimeController.lock('loyalty_exclusion_fixture_cleanup');
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mocks.tables = {};
  mocks.dbOpen = true;
  mocks.localRuntime = {
    opaqueId: 'tenant-a',
    databaseName: 'LanzoDB_t_tenant-a',
    generation: 1
  };
});

beforeEach(() => {
  actorHandle = grantActor();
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
      params: {
        p_entity_type: 'product', p_query: 'ACIDO acetilsalicilico', p_page_size: 25, p_cursor: null,
        p_category_id: null, p_laboratory_id: null, p_status: null
      }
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
    const scope = { entityType: 'laboratory', query: '', categoryId: null, laboratoryId: null, status: null };
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'laboratory', has_more: true, page_size: 25,
      next_cursor: { sort_name: 'prismex', id: 'lab-25', scope: cursorScope(scope) }, items: []
    });
    const cursor = { sortName: 'analgesicos', id: 'lab-24', scope };
    const result = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'laboratory', cursor, pageSize: 25
    });
    expect(result.nextCursor).toEqual({ sortName: 'prismex', id: 'lab-25', scope });
    expect(mocks.callRpc.mock.calls[0][0].params.p_cursor).toEqual({
      sort_name: 'analgesicos', id: 'lab-24', scope: cursorScope(scope)
    });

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

  it('resets an unscoped legacy cursor and keeps the full catalog sort key', async () => {
    const longSortName = 'x'.repeat(257);
    mocks.callRpc.mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: true, page_size: 25,
      next_cursor: { sort_name: longSortName, id: 'product-25', scope: cursorScope({ entityType: 'product' }) },
      items: []
    }).mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null, items: []
    });

    const firstPage = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', cursor: { sortName: 'legacy-name', id: 'legacy-id' }
    });
    expect(firstPage.cursorReset).toBe(true);
    expect(mocks.callRpc.mock.calls[0][0].params.p_cursor).toBeNull();
    expect(firstPage.nextCursor.sortName).toBe(longSortName);

    await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', cursor: firstPage.nextCursor
    });
    expect(mocks.callRpc.mock.calls[1][0].params.p_cursor).toEqual({
      sort_name: longSortName,
      id: 'product-25',
      scope: cursorScope({ entityType: 'product' })
    });
  });

  it.each([
    ['entityType', { entityType: 'category', query: 'paracetamol' }],
    ['query', { entityType: 'product', query: 'ibuprofen' }],
    ['categoryId', { entityType: 'product', query: 'paracetamol', categoryId: 'category-2' }],
    ['laboratoryId', { entityType: 'product', query: 'paracetamol', laboratoryId: 'laboratory-2' }],
    ['status', { entityType: 'product', query: 'paracetamol', status: 'archived' }]
  ])('restarts pagination when %s changes', async (_changedField, nextSearch) => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: nextSearch.entityType, has_more: false, page_size: 25,
      next_cursor: null, items: []
    });
    const cursor = {
      sortName: 'paracetamol', id: 'product-25',
      scope: {
        entityType: 'product', query: 'paracetamol', categoryId: null,
        laboratoryId: null, status: null
      }
    };
    const result = await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', ...nextSearch, cursor });

    expect(result.cursorReset).toBe(true);
    expect(mocks.callRpc.mock.calls[0][0].params.p_cursor).toBeNull();
  });

  it('captures one real actor handle when a catalog search omits actorHandle', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null,
      items: [{ id: 'category-1', name: 'Categoría', status: 'active', selectable: true }]
    });
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    const result = await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', entityType: 'category' });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.callRpc.mock.calls[0][0].actorHandle).toBe(capture.mock.results[0].value);
    expect(result.verified).toBe(true);
  });

  it('rejects a catalog response when the captured actor changes during its RPC', async () => {
    mocks.callRpc.mockImplementationOnce(async () => {
      switchActor({ actorId: 'staff-b', sessionId: 'session-b' });
      return {
        success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null,
        items: [{ id: 'category-1', name: 'Categoría', status: 'active', selectable: true }]
      };
    });
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'category'
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.callRpc.mock.calls[0][0].actorHandle).toBe(capture.mock.results[0].value);
  });

  it.each([
    ['category', { categoryId: 'cloud-category-1' }, { p_category_id: 'cloud-category-1' }],
    ['laboratory', { laboratoryId: 'cloud-lab-1' }, { p_laboratory_id: 'cloud-lab-1' }],
    ['status', { status: 'archived' }, { p_status: 'archived' }]
  ])('sends the %s filter to Cloud for filtering before pagination', async (_name, filter, expected) => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null, items: []
    });
    await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'paracetamol', ...filter
    });
    expect(mocks.callRpc.mock.calls[0][0].params).toMatchObject(expected);
  });

  it('sends combined filters and resets a cursor when a filter changes', async () => {
    const previousScope = {
      entityType: 'product', query: 'paracetamol', categoryId: 'category-1',
      laboratoryId: 'laboratory-1', status: 'active'
    };
    mocks.callRpc.mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: true, page_size: 25,
      next_cursor: { sort_name: 'paracetamol', id: 'product-25', scope: cursorScope(previousScope) },
      items: [product('product-25')]
    }).mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null,
      items: [product('product-1')]
    }).mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: false, page_size: 25, next_cursor: null, items: []
    });
    const firstPage = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'paracetamol',
      categoryId: 'category-1', laboratoryId: 'laboratory-1', status: 'active'
    });
    expect(firstPage.nextCursor.scope).toEqual({
      entityType: 'product', query: 'paracetamol', categoryId: 'category-1',
      laboratoryId: 'laboratory-1', status: 'active'
    });
    const secondPage = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'paracetamol',
      categoryId: 'category-1', laboratoryId: 'laboratory-1', status: 'active', cursor: firstPage.nextCursor
    });
    expect(mocks.callRpc.mock.calls[0][0].params).toMatchObject({
      p_category_id: 'category-1', p_laboratory_id: 'laboratory-1', p_status: 'active'
    });
    expect(mocks.callRpc.mock.calls[1][0].params.p_cursor).toEqual({
      sort_name: 'paracetamol', id: 'product-25', scope: cursorScope({
        entityType: 'product', query: 'paracetamol', categoryId: 'category-1',
        laboratoryId: 'laboratory-1', status: 'active'
      })
    });
    expect(secondPage.cursorReset).toBe(false);
    const changedFilterPage = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', query: 'paracetamol',
      categoryId: 'category-2', laboratoryId: 'laboratory-1', status: 'active', cursor: firstPage.nextCursor
    });
    expect(changedFilterPage.cursorReset).toBe(true);
    expect(mocks.callRpc.mock.calls[2][0].params.p_cursor).toBeNull();
  });

  it('preserves 257-character category and laboratory IDs across combined keyset pages', async () => {
    const categoryId = 'c'.repeat(257);
    const laboratoryId = 'l'.repeat(257);
    const search = {
      entityType: 'product', query: 'long-filter', categoryId, laboratoryId, status: 'active'
    };
    mocks.callRpc.mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: true, page_size: 1,
      next_cursor: {
        sort_name: 'long-filter-a', id: 'product-long-1', scope: cursorScope(search)
      },
      items: [product('product-long-1', { name: 'long-filter a' })]
    }).mockResolvedValueOnce({
      success: true, entity_type: 'product', has_more: false, page_size: 1, next_cursor: null,
      items: [product('product-long-2', { name: 'long-filter b' })]
    });

    const firstPage = await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', ...search, pageSize: 1 });
    const secondPage = await searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', ...search, pageSize: 1, cursor: firstPage.nextCursor
    });

    expect(mocks.callRpc.mock.calls[0][0].params).toMatchObject({
      p_query: 'long-filter', p_category_id: categoryId, p_laboratory_id: laboratoryId, p_status: 'active'
    });
    expect(mocks.callRpc.mock.calls[1][0].params).toMatchObject({
      p_category_id: categoryId, p_laboratory_id: laboratoryId, p_status: 'active',
      p_cursor: {
        sort_name: 'long-filter-a', id: 'product-long-1', scope: cursorScope(search)
      }
    });
    expect(firstPage.items.map((item) => item.id)).toEqual(['product-long-1']);
    expect(secondPage.items.map((item) => item.id)).toEqual(['product-long-2']);
    expect(secondPage.hasMore).toBe(false);
  });

  it('rejects filters that are malformed or incompatible with the entity type', async () => {
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'category', categoryId: 'category-1'
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', laboratoryId: ' '
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', categoryId: 257
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'product', laboratoryId: 'x'.repeat(2049)
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    await expect(searchLoyaltyExclusionCatalog({
      licenseKey: 'license-1', entityType: 'laboratory', status: 'deleted'
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID' });
    expect(mocks.callRpc).not.toHaveBeenCalled();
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
        next_cursor: end < total ? {
          sort_name: String(end), id: `bulk-${end}`,
          scope: cursorScope({ entityType: params.p_entity_type, query: params.p_query })
        } : null,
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

  it('preserves stored IDs and uses real pending product/category mapper rows without businessKey', async () => {
    mocks.callRpc.mockResolvedValue(resolution([
      resolved('cloud-active'),
      resolved('cloud-archived', 'archived'),
      resolved('other-license-id', 'unknown'),
      resolved('local-pending-id', 'unknown')
    ], [resolved('local-pending-category', 'unknown')]));
    const productRow = mappedPendingProduct('local-pending-id');
    const categoryRow = mappedPendingCategory('local-pending-category');
    expect(productRow).not.toHaveProperty('businessKey');
    expect(categoryRow).not.toHaveProperty('businessKey');
    mocks.tables.menu = {
      bulkGet: vi.fn(async (ids) => ids.map((id) => (id === 'local-pending-id' ? productRow : undefined)))
    };
    mocks.tables.categories = {
      bulkGet: vi.fn(async (ids) => ids.map((id) => (id === 'local-pending-category' ? categoryRow : undefined)))
    };

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: [
        'cloud-active', 'cloud-archived', 'other-license-id', 'local-pending-id'
      ], category: ['local-pending-category'] }, actorHandle
    });

    expect(result.itemsByType.product.map((item) => item.storedId)).toEqual([
      'cloud-active', 'cloud-archived', 'other-license-id', 'local-pending-id'
    ]);
    expect(result.itemsByType.product[0]).toMatchObject({ canonicalId: 'cloud-active', name: 'Nombre cloud-active', status: 'active', eligibleForNewExclusion: true });
    expect(result.itemsByType.product[1]).toMatchObject({ status: 'archived', eligibleForNewExclusion: false });
    expect(result.itemsByType.product[2]).toMatchObject({ status: 'unknown', name: null, canonicalId: null });
    expect(result.itemsByType.product[3]).toMatchObject({
      status: 'pending_sync', name: null, canonicalId: null, identitySource: 'unverified', eligibleForNewExclusion: false
    });
    expect(result.itemsByType.category[0]).toMatchObject({
      storedId: 'local-pending-category', status: 'pending_sync', name: null,
      canonicalId: null, identitySource: 'unverified', eligibleForNewExclusion: false
    });
    expect(mocks.callRpc).toHaveBeenCalledTimes(1);
  });

  it('discards Local evidence with an explicit foreign businessKey', async () => {
    mocks.callRpc.mockResolvedValue(resolution([resolved('foreign-local', 'unknown')]));
    mocks.tables.menu = {
      bulkGet: vi.fn(async () => [{
        id: 'foreign-local', businessKey: 'tenant-b', syncStatus: 'pending', pendingOperationId: 'outbox:foreign'
      }])
    };

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['foreign-local'] }, actorHandle
    });

    expect(result.itemsByType.product[0]).toMatchObject({
      storedId: 'foreign-local', status: 'unknown', canonicalId: null, name: null,
      eligibleForNewExclusion: false
    });
  });

  it.each([2, 3])('resolves all %i occurrences of a historical Local laboratory alias by stable position', async (occurrenceCount) => {
    mocks.callRpc.mockResolvedValueOnce(resolution([], [], Array.from(
      { length: occurrenceCount }, () => resolved('lab-local-old', 'unknown')
    ))).mockResolvedValueOnce(resolution([], [], Array.from(
      { length: occurrenceCount }, () => resolved('lab-cloud-canonical')
    )));
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => [{
        id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
        syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
      }])
    };
    const capture = vi.spyOn(actorRuntimeController, 'capture');
    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: {
        laboratory: Array.from({ length: occurrenceCount }, () => 'lab-local-old')
      }
    });
    expect(result.itemsByType.laboratory).toHaveLength(occurrenceCount);
    expect(result.itemsByType.laboratory.map((item) => item.storedId))
      .toEqual(Array.from({ length: occurrenceCount }, () => 'lab-local-old'));
    expect(result.itemsByType.laboratory).toEqual(Array.from({ length: occurrenceCount }, () => expect.objectContaining({
      storedId: 'lab-local-old', canonicalId: 'lab-cloud-canonical', name: 'Nombre lab-cloud-canonical',
      status: 'active', identitySource: 'verified_local_alias', eligibleForNewExclusion: false
    })));
    expect(mocks.callRpc).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.callRpc.mock.calls[0][0].actorHandle).toBe(capture.mock.results[0].value);
    expect(mocks.callRpc.mock.calls[1][0].actorHandle).toBe(mocks.callRpc.mock.calls[0][0].actorHandle);
    expect(mocks.callRpc.mock.calls[1][0].params.p_exclusions.excluded_laboratory_ids)
      .toEqual(Array.from({ length: occurrenceCount }, () => 'lab-cloud-canonical'));
  });

  it('leaves duplicate historical aliases unverified when Cloud cannot confirm the canonical ID', async () => {
    mocks.callRpc.mockResolvedValueOnce(resolution([], [], [
      resolved('lab-local-old', 'unknown'), resolved('lab-local-old', 'unknown')
    ])).mockResolvedValueOnce(resolution([], [], [
      resolved('lab-cloud-canonical', 'unknown'), resolved('lab-cloud-canonical', 'unknown')
    ]));
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => [{
        id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
        syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
      }])
    };

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { laboratory: ['lab-local-old', 'lab-local-old'] }, actorHandle
    });

    expect(result.itemsByType.laboratory).toHaveLength(2);
    expect(result.itemsByType.laboratory.map((item) => item.storedId)).toEqual(['lab-local-old', 'lab-local-old']);
    expect(result.itemsByType.laboratory.every((item) => item.status === 'unknown'
      && item.canonicalId === null && item.name === null && item.eligibleForNewExclusion === false)).toBe(true);
  });

  it('discards the whole alias resolution when the actor changes during its second Cloud RPC', async () => {
    mocks.callRpc.mockImplementationOnce(async () => resolution([], [], [resolved('lab-local-old', 'unknown')]))
      .mockImplementationOnce(async () => {
        switchActor({ actorId: 'staff-b', sessionId: 'session-b' });
        return resolution([], [], [resolved('lab-cloud-canonical')]);
      });
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => [{
        id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
        syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
      }])
    };
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { laboratory: ['lab-local-old'] }
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.callRpc).toHaveBeenCalledTimes(2);
    expect(mocks.callRpc.mock.calls[0][0].actorHandle).toBe(capture.mock.results[0].value);
    expect(mocks.callRpc.mock.calls[1][0].actorHandle).toBe(mocks.callRpc.mock.calls[0][0].actorHandle);
  });

  it('propagates cancellation that arrives while Local evidence is read without an alias', async () => {
    let finishRead;
    let localReadStarted;
    const started = new Promise((resolve) => { localReadStarted = resolve; });
    mocks.callRpc.mockResolvedValue(resolution([resolved('local-pending', 'unknown')]));
    mocks.tables.menu = {
      bulkGet: vi.fn(() => {
        localReadStarted();
        return new Promise((_resolve, reject) => {
          finishRead = () => reject(new Error('Local read stopped after cancellation'));
        });
      })
    };
    mocks.tables.laboratories = { toArray: vi.fn(async () => []) };
    const controller = new AbortController();
    const pending = resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['local-pending'] }, signal: controller.signal
    });

    await started;
    controller.abort();
    finishRead();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.tables.laboratories.toArray).not.toHaveBeenCalled();
  });

  it('propagates cancellation while Cloud verifies an exact Local laboratory alias', async () => {
    let finishResolution;
    let canonicalResolutionStarted;
    const started = new Promise((resolve) => { canonicalResolutionStarted = resolve; });
    mocks.callRpc.mockResolvedValueOnce(resolution([], [], [resolved('lab-local-old', 'unknown')]))
      .mockImplementationOnce(() => new Promise((resolve) => {
        canonicalResolutionStarted();
        finishResolution = () => resolve(resolution([], [], [resolved('lab-cloud-canonical')]));
      }));
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => [{
        id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
        syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
      }])
    };
    const controller = new AbortController();
    const pending = resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { laboratory: ['lab-local-old'] }, signal: controller.signal
    });

    await started;
    await canonicalResolutionStarted;
    controller.abort();
    finishResolution();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects A-to-B actor changes during bulkGet instead of returning A evidence', async () => {
    mocks.callRpc.mockResolvedValue(resolution([resolved('local-pending', 'unknown')]));
    mocks.tables.menu = {
      bulkGet: vi.fn(async () => {
        switchActor({ actorId: 'staff-b', sessionId: 'session-b' });
        return [mappedPendingProduct('local-pending')];
      })
    };
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['local-pending'] }
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.tables.menu.bulkGet).toHaveBeenCalledTimes(1);
  });

  it('rejects A-to-B actor changes during laboratory toArray instead of returning alias evidence', async () => {
    mocks.callRpc.mockResolvedValue(resolution([], [], [resolved('lab-local-old', 'unknown')]));
    mocks.tables.laboratories = {
      bulkGet: vi.fn(async () => [undefined]),
      toArray: vi.fn(async () => {
        switchActor({ actorId: 'staff-b', sessionId: 'session-b' });
        return [{
          id: 'lab-cloud-canonical', clientIds: ['lab-local-old'], businessKey: 'license-1',
          syncStatus: 'synced', serverVersion: 3, lastSyncedAt: '2026-12-01T00:00:00.000Z'
        }];
      })
    };
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { laboratory: ['lab-local-old'] }
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(mocks.tables.laboratories.toArray).toHaveBeenCalledTimes(1);
  });

  it('revalidates the captured actor after opening the tenant database', async () => {
    mocks.dbOpen = false;
    mocks.callRpc.mockResolvedValue(resolution([resolved('local-pending', 'unknown')]));
    mocks.dbOpenFn.mockImplementationOnce(async () => {
      switchActor({ actorId: 'staff-b', sessionId: 'session-b' });
      mocks.dbOpen = true;
    });

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['local-pending'] }
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(mocks.dbOpenFn).toHaveBeenCalledTimes(1);
  });

  it.each(['session', 'license', 'generation'])('rejects a %s context change during bulkGet explicitly', async (changeType) => {
    mocks.callRpc.mockResolvedValue(resolution([resolved('local-pending', 'unknown')]));
    mocks.tables.menu = {
      bulkGet: vi.fn(async () => {
        if (changeType === 'session') switchActor({ actorId: 'staff-a', sessionId: 'session-b' });
        if (changeType === 'license') {
          mocks.localRuntime.opaqueId = 'tenant-b';
          mocks.localRuntime.databaseName = 'LanzoDB_t_tenant-b';
        }
        if (changeType === 'generation') mocks.localRuntime.generation += 1;
        return [mappedPendingProduct('local-pending')];
      })
    };

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['local-pending'] }, actorHandle
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
  });

  it('rejects a physical Local database from another tenant before accepting its evidence', async () => {
    mocks.localRuntime = {
      opaqueId: 'tenant-b', databaseName: 'LanzoDB_t_tenant-b', generation: 2
    };
    mocks.callRpc.mockResolvedValue(resolution([resolved('tenant-b-only', 'unknown')]));
    mocks.tables.menu = { bulkGet: vi.fn(async () => [mappedPendingProduct('tenant-b-only')]) };

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['tenant-b-only'] }, actorHandle
    })).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(mocks.tables.menu.bulkGet).not.toHaveBeenCalled();
  });

  it('keeps Local read failures recoverable while preserving unresolved references', async () => {
    mocks.callRpc.mockResolvedValue(resolution([resolved('local-unavailable', 'unknown')]));
    mocks.tables.menu = { bulkGet: vi.fn(async () => { throw new Error('IndexedDB temporarily unavailable'); }) };

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['local-unavailable'] }, actorHandle
    });

    expect(result.itemsByType.product[0]).toMatchObject({
      storedId: 'local-unavailable', canonicalId: null, name: null, status: 'unknown'
    });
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

  it('resolves mixed long and ordinary historical IDs without changing either stored value', async () => {
    const longStoredId = `historical-${'x'.repeat(300)}`;
    const ids = [longStoredId, 'historical-normal'];
    mocks.callRpc.mockResolvedValue(resolution([
      resolved(longStoredId, 'unknown'), resolved('historical-normal', 'unknown')
    ]));

    const result = await resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ids }, actorHandle
    });

    expect(mocks.callRpc.mock.calls[0][0].params.p_exclusions.excluded_product_ids).toEqual(ids);
    expect(result.itemsByType.product.map((item) => item.storedId)).toEqual(ids);
    expect(result.itemsByType.product).toEqual([
      expect.objectContaining({ storedId: longStoredId, canonicalId: null, name: null, status: 'unknown' }),
      expect.objectContaining({ storedId: 'historical-normal', canonicalId: null, name: null, status: 'unknown' })
    ]);
    expect(result.itemsByType.product.every((item) => item.eligibleForNewExclusion === false)).toBe(true);
  });

  it('rejects a Cloud resolution that supplies a canonical ID different from its confirmed row', async () => {
    mocks.callRpc.mockResolvedValue(resolution([{
      ...resolved('stored-product'), canonical_id: 'different-product'
    }]));

    await expect(resolveLoyaltyExclusions({
      licenseKey: 'license-1', idsByType: { product: ['stored-product'] }, actorHandle
    })).rejects.toMatchObject({ code: 'LOYALTY_EXCLUSION_RESOLUTION_RESPONSE_INVALID' });
  });

  it('does not recapture an explicit actor handle', async () => {
    mocks.callRpc.mockResolvedValue({
      success: true, entity_type: 'category', has_more: false, page_size: 25, next_cursor: null, items: []
    });
    const capture = vi.spyOn(actorRuntimeController, 'capture');

    await searchLoyaltyExclusionCatalog({ licenseKey: 'license-1', entityType: 'category', actorHandle });

    expect(capture).not.toHaveBeenCalled();
    expect(mocks.callRpc.mock.calls[0][0].actorHandle).toBe(actorHandle);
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
