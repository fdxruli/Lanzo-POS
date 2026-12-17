// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import forceCloseDatabase from 'fake-indexeddb/lib/forceCloseDatabase';
import Dexie from 'dexie';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import * as database from '../../../services/database';
import { getNativeTenantReconnect } from '../../../services/db/databaseRuntime';
import { closeTenantRuntime, getActiveTenantRuntime } from '../../../services/db/tenantRuntimeRouter';
import {
  assertLocalTenantAccess,
  initializeLocalTenantGuard,
  resetLocalTenantGuardForTests
} from '../../../services/tenant/localTenantGuard';
import { usePosCatalogStore } from '../../../store/usePosCatalogStore';
import { useAppStore } from '../../../store/useAppStore';
import { usePosSearch } from '../usePosSearch';
import { hasExactInactivePosProduct } from '../../../services/db/productSearch';
import { createPharmacySearchContext } from '../../../services/pharmacy/pharmacyProductSearch';
import { isInventoryCatalogEligible } from '../../../services/products/productCatalogQueryService';
import { getCatalogPullSequence } from '../../../services/products/productSyncHandler';
import { notifyProductsChanged } from '../../../services/products/productEvents';

const { db, STORES } = database;

const product = (id, name, fields) => ({
  id,
  name,
  createdAt: '2026-11-01T00:00:00.000Z',
  isActive: true,
  trackStock: true,
  productType: 'sellable',
  stock: 19,
  ...fields
});

const waitForSearch = (assertion) => waitFor(assertion, { timeout: 1500 });
const ids = (result) => result.current.menuVisual.map(({ id }) => id);
let databaseName;
let licenseKey;

beforeEach(async () => {
  initializeLocalTenantGuard('pos-search-test');
  licenseKey = `POS-SEARCH-${crypto.randomUUID()}`;
  await assertLocalTenantAccess({ license_key: licenseKey });
  databaseName = getActiveTenantRuntime().databaseName;
  actorRuntimeController.beginAuthentication({ actorType: 'admin' });
  actorRuntimeController.grant({
    actorType: 'admin', actorId: 'admin', sessionId: 'test-session',
    authorizationExpiresAt: new Date(Date.now() + 60_000).toISOString()
  });

  await db.table(STORES.CATEGORIES).put({ id: 'general', name: 'General', isActive: true });
  await db.table(STORES.MENU).bulkPut([
    product('pilas', 'Pilas QA AA', {
      barcode: '7501234567893',
      sku: 'QA-AA',
      categoryId: 'general',
      batchManagement: { enabled: true },
      expirationMode: 'STRICT'
    }),
    product('para', 'Paracetamol', { category_id: 'general', expiryDate: '2099-01-01' }),
    product('expired', 'Paracetamol vencido', { categoryId: 'general', expiryDate: '2000-01-01' }),
    product('empty', 'Pilas agotadas', { categoryId: 'general', stock: 0 })
  ]);
  await db.table(STORES.PRODUCT_BATCHES).put({
    id: 'pilas-lote', productId: 'pilas', stock: 19, isActive: true, expiryDate: '2099-01-01'
  });
  await usePosCatalogStore.getState().loadFirstPage({ includeCategories: true });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  usePosCatalogStore.getState().reset();
  actorRuntimeController.lock('test_cleanup');
  closeTenantRuntime();
  resetLocalTenantGuardForTests();
  if (databaseName) await new Dexie(databaseName).delete();
});

describe('POS search against the operational IndexedDB and store', () => {
  it('finds persisted eligible products by full and partial name, barcode and SKU, then restores the catalog', async () => {
    const index = await db.table(STORES.MENU).get('pilas');
    expect(index).toMatchObject({
      name_lower: 'pilas qa aa',
      barcode_normalized: '7501234567893',
      sku_normalized: 'qa-aa',
      search_tokens: ['pilas', 'qa', 'aa']
    });
    expect(index.search_ngrams).toContain('ila');
    await expect(database.searchProductsInDB('Pilas QA AA')).resolves.toMatchObject([{ id: 'pilas' }]);

    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));

    for (const [term, expected] of [
      ['Pilas QA AA', ['pilas']],
      ['Pilas', ['pilas']],
      ['Paracetamol', ['para']],
      ['7501234567893', ['pilas']],
      ['QA-AA', ['pilas']]
    ]) {
      act(() => result.current.setSearchTerm(term));
      await waitForSearch(() => {
        expect(result.current.isLoadingInitial).toBe(false);
        expect(ids(result)).toEqual(expected);
      });
    }

    const runSearch = vi.spyOn(database, 'searchProductsInDB');
    act(() => result.current.setSearchTerm('sin coincidencias'));
    await waitForSearch(() => expect(runSearch).toHaveBeenCalledOnce());
    await waitForSearch(() => expect(result.current.isLoadingInitial).toBe(false));
    expect(ids(result)).toEqual([]);
    expect(result.current.inactiveExactMatch).toBe(false);

    act(() => result.current.setSearchTerm(''));
    expect(ids(result)).toEqual(['pilas', 'para']);
  });

  it('searches pharmacy composition and historical fields in the local POS while preserving sale restrictions', async () => {
    useAppStore.setState({ licenseDetails: null });
    await db.table(STORES.ACTIVE_INGREDIENTS).put({
      id: 'ai-local-paracetamol', businessKey: db.name, name: 'Paracetamol',
      nameKey: 'paracetamol', isActive: true
    });
    await db.table(STORES.MENU).bulkPut([
      product('pharmacy-structured', 'Marca local 500 mg', {
        activeSubstance: 'Paracetamol',
        requiresPrescription: true,
        prescriptionType: 'controlled',
        metadata: { pharmacy: {
          kind: 'medicine', dosageFormCode: 'tablet', dosageForm: 'Tableta',
          concentration: '500 mg por tableta',
          commercialPresentation: { version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' },
          composition: { version: 1, activeIngredients: [{
            activeIngredientId: 'ai-local-paracetamol', name: 'Paracetamol', amount: 500,
            unit: 'mg', basisAmount: 1, basisUnit: 'tableta'
          }] }
        } }
      }),
      product('pharmacy-legacy', 'Marca histórica local', {
        activeSubstance: 'Paracetamol', concentration: '500 mg', presentation: 'Caja con 10 tabletas',
        metadata: { pharmacy: { dosageForm: 'Tableta' } }
      }),
      product('pharmacy-inactive', 'Medicamento inactivo', {
        isActive: false,
        activeSubstance: 'Paracetamol',
        metadata: { pharmacy: { composition: { version: 1, activeIngredients: [{
          activeIngredientId: 'ai-local-paracetamol', name: 'Paracetamol', amount: 500,
          unit: 'mg', basisAmount: 1, basisUnit: 'tableta'
        }] } } }
      })
    ]);

    const { result } = renderHook(() => usePosSearch({ debounceMs: 10, pharmacySearchEnabled: true }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));

    act(() => result.current.setSearchTerm('PARACETAMOL'));
    await waitForSearch(() => expect(new Set(ids(result))).toEqual(new Set([
      'para', 'pharmacy-structured', 'pharmacy-legacy'
    ])));
    expect(ids(result)).not.toContain('pharmacy-inactive');
    expect(result.current.menuVisual.find(({ id }) => id === 'pharmacy-structured'))
      .toMatchObject({ requiresPrescription: true, prescriptionType: 'controlled' });

    act(() => {
      result.current.setSearchTerm('');
      result.current.setPharmacyFilters({ dosageFormCode: 'tablet', concentration: '500 mg', presentation: '10 tabletas' });
    });
    await waitForSearch(() => expect(new Set(ids(result))).toEqual(new Set([
      'pharmacy-structured', 'pharmacy-legacy'
    ])));
    expect(result.current.isSearchActive).toBe(true);

    act(() => result.current.setPharmacyFilters({ dosageFormCode: '', concentration: '', presentation: '' }));
    expect(result.current.isSearchActive).toBe(false);
  });

  it('finds an exact commercial name despite a nonassociated ingredient in the real tenant catalog', async () => {
    useAppStore.setState({ licenseDetails: null });
    await db.table(STORES.ACTIVE_INGREDIENTS).put({
      id: 'ai-nexo', businessKey: db.name, name: 'Principio activo simulado Nexo',
      nameKey: 'principio activo simulado nexo', isActive: true
    });
    const name = 'Apósito flexible Nexo 0019';
    await db.table(STORES.MENU).put(product('nexo-0019', name, {
      barcode: '2000000000190', categoryId: 'general',
      metadata: { pharmacy: { kind: 'other' } }
    }));
    const context = await createPharmacySearchContext(name);
    expect(context.ingredientGroups.some((group) => group.ids.has('ai-nexo'))).toBe(true);

    for (const term of [name, '0019', '2000000000190']) {
      const results = await database.searchProductsInDB(term, 'active', 'general', {
        pharmacySearch: true,
        eligible: (row) => isInventoryCatalogEligible(row, {
          status: 'active', productType: 'sellable', categoryId: 'general'
        })
      });
      expect(results.map(({ id }) => id)).toEqual(['nexo-0019']);
    }

    const { result } = renderHook(() => usePosSearch({ debounceMs: 10, pharmacySearchEnabled: true }));
    act(() => result.current.setSearchTerm(name));
    await waitForSearch(() => expect(ids(result)).toEqual(['nexo-0019']));
    act(() => result.current.setPharmacyFilters({ concentration: '500 mg' }));
    await waitForSearch(() => {
      expect(result.current.isLoadingInitial).toBe(false);
      expect(ids(result)).toEqual([]);
    });
  });

  it('reports an aborted IndexedDB query and restores the current catalog immediately on clear', async () => {
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));

    const nativeIndex = IDBObjectStore.prototype.index;
    let aborted = false;
    vi.spyOn(IDBObjectStore.prototype, 'index').mockImplementation(function (name) {
      if (!aborted && this.name === STORES.MENU && name === 'barcode_normalized') {
        aborted = true;
        this.transaction.abort();
      }
      return nativeIndex.call(this, name);
    });
    act(() => result.current.setSearchTerm('Pilas QA AA'));
    await waitForSearch(() => expect(aborted).toBe(true));
    await waitForSearch(() => {
      expect(result.current.isLoadingInitial).toBe(false);
      expect(result.current.searchFailed).toBe(true);
    });
    expect(ids(result)).toEqual([]);

    act(() => result.current.setSearchTerm(''));
    expect(result.current.searchFailed).toBe(false);
    expect(ids(result)).toEqual(['pilas', 'para']);

    act(() => result.current.setSearchTerm('Pilas'));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas']));
  });

  it('renders the filtered store page when clearing, including products with a legacy category field', async () => {
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));

    act(() => result.current.handleSelectCategory('general'));
    await waitForSearch(() => {
      expect(usePosCatalogStore.getState().items.map(({ id }) => id)).toEqual(['pilas', 'para']);
      expect(ids(result)).toEqual(['pilas', 'para']);
    });
    act(() => result.current.setSearchTerm('Paracetamol'));
    await waitForSearch(() => expect(ids(result)).toEqual(['para']));
    act(() => result.current.setSearchTerm(''));
    expect(ids(result)).toEqual(['pilas', 'para']);
  });

  it('marks products from catalog pages and IndexedDB search as unverified until targeted reconciliation', async () => {
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));
    await act(async () => {
      expect(usePosCatalogStore.getState().markStockVerificationPending(['pilas'], () => {}, {
        minimumCatalogSyncSequence: 0
      })).toBe(true);
    });
    await waitForSearch(() => expect(result.current.menuVisual.find(({ id }) => id === 'pilas'))
      .toMatchObject({ availabilityVerificationPending: true }));

    act(() => result.current.setSearchTerm('Pilas'));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas']));
    expect(result.current.menuVisual[0]).toMatchObject({ availabilityVerificationPending: true });

    await db.table(STORES.MENU).update('pilas', { stock: 3 });
    await act(async () => {
      const state = usePosCatalogStore.getState();
      await state.reconcileProductById('pilas', {
        clearStockVerificationPending: true,
        expectedStockVerificationGeneration: state.getStockVerificationGeneration('pilas'),
        verifiedCatalogSyncSequence: 0
      });
    });
    await waitForSearch(() => {
      expect(result.current.menuVisual[0].stock).toBe(3);
      expect(result.current.menuVisual[0]).not.toHaveProperty('availabilityVerificationPending');
    });
  });

  it('does not clear a second sale pending mark when an older catalog sync event arrives later', async () => {
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas', 'para']));
    const unsubscribeCatalogEvents = usePosCatalogStore.getState().initialize();

    const firstSaleSyncSequence = getCatalogPullSequence() + 1;
    expect(usePosCatalogStore.getState().markStockVerificationPending(['pilas'], () => {}, {
      minimumCatalogSyncSequence: firstSaleSyncSequence,
      licenseKey
    })).toBe(true);
    const firstGeneration = usePosCatalogStore.getState().getStockVerificationGeneration('pilas');

    const secondSaleSyncSequence = firstSaleSyncSequence + 1;
    expect(usePosCatalogStore.getState().markStockVerificationPending(['pilas'], () => {}, {
      minimumCatalogSyncSequence: secondSaleSyncSequence,
      licenseKey
    })).toBe(true);
    const secondGeneration = usePosCatalogStore.getState().getStockVerificationGeneration('pilas');
    expect(secondGeneration).toBeGreaterThan(firstGeneration);

    notifyProductsChanged({
      source: 'productSyncHandler.pullCatalogChanges', operation: 'synced',
      productIds: ['pilas'], applied: 1, syncSequence: firstSaleSyncSequence,
      licenseKey, actorGeneration: actorRuntimeController.getState().generation
    });
    expect(usePosCatalogStore.getState().stockVerificationPendingIds.has('pilas')).toBe(true);

    notifyProductsChanged({
      source: 'productSyncHandler.pullCatalogChanges', operation: 'synced',
      productIds: ['pilas'], applied: 1, syncSequence: secondSaleSyncSequence,
      licenseKey, actorGeneration: actorRuntimeController.getState().generation + 1
    });
    expect(usePosCatalogStore.getState().stockVerificationPendingIds.has('pilas')).toBe(true);

    await db.table(STORES.MENU).update('pilas', { stock: 18 });
    notifyProductsChanged({
      source: 'productSyncHandler.pullCatalogChanges', operation: 'synced',
      productIds: ['pilas'], applied: 1, syncSequence: secondSaleSyncSequence,
      licenseKey, actorGeneration: actorRuntimeController.getState().generation
    });

    await waitForSearch(() => {
      expect(usePosCatalogStore.getState().stockVerificationPendingIds.has('pilas')).toBe(false);
      expect(usePosCatalogStore.getState().items.find(({ id }) => id === 'pilas')?.stock).toBe(18);
    });
    unsubscribeCatalogEvents();
  });

  it('resumes the search and restores the catalog after a native connection close', async () => {
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    act(() => result.current.setSearchTerm('Pilas'));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas']));

    const native = db.backendDB();
    const closed = new Promise((resolve) => native.addEventListener('close', resolve, { once: true }));
    await act(async () => {
      forceCloseDatabase(native);
      await closed;
      expect(getNativeTenantReconnect()?.status).toBe('reconnecting');
    });
    expect(ids(result)).toEqual([]);
    expect(result.current.isLoadingInitial).toBe(true);

    await waitForSearch(() => {
      expect(getNativeTenantReconnect()?.status).toBe('ready');
      expect(ids(result)).toEqual(['pilas']);
    });
    expect(db.backendDB()).not.toBe(native);
    act(() => result.current.setSearchTerm(''));
    expect(ids(result)).toEqual(['pilas', 'para']);
  });

  it('explains only exact inactive identifiers, preserves stock, and clears the warning for active matches', async () => {
    const inactive = product('venda', 'Venda QA', { isActive: false, stock: 9, sku: 'V-QA', barcode: '0001234' });
    await db.table(STORES.MENU).bulkPut([
      inactive,
      product('removed', 'Eliminado QA', { isActive: false, deletedAt: '2026-11-01' }),
      product('ingredient', 'Insumo QA', { isActive: false, productType: 'ingredient' })
    ]);
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    for (const [term, expected] of [
      ['  VÉNDA QA ', true], ['V-QA', true], ['0001234', true],
      ['Venda', false], ['000123', false], ['Eliminado QA', false],
      ['Insumo QA', false], ['No existe', false]
    ]) {
      act(() => result.current.setSearchTerm(term));
      await waitForSearch(() => {
        expect(result.current.isLoadingInitial).toBe(false);
        expect(result.current.inactiveExactMatch).toBe(expected);
        expect(ids(result)).toEqual([]);
      });
    }
    act(() => result.current.setSearchTerm('Venda QA'));
    await waitForSearch(() => expect(result.current.inactiveExactMatch).toBe(true));
    // An active match takes precedence over an inactive product with the same name.
    await db.table(STORES.MENU).put(product('active-venda', 'Venda QA', { stock: 2 }));
    await act(async () => { await usePosCatalogStore.getState().refreshCatalog(); });
    await waitForSearch(() => {
      expect(ids(result)).toEqual(['active-venda']);
      expect(result.current.inactiveExactMatch).toBe(false);
    });
    await db.table(STORES.MENU).delete('active-venda');
    // Reactivation via fixture only: never through POS and never a real write.
    await db.table(STORES.MENU).update('venda', { isActive: true });
    await act(async () => { await usePosCatalogStore.getState().refreshCatalog(); });
    await waitForSearch(() => {
      expect(ids(result)).toEqual(['venda']);
      expect(result.current.inactiveExactMatch).toBe(false);
      expect(result.current.menuVisual[0].stock).toBe(9);
    });
    await db.table(STORES.MENU).update('venda', { isActive: false });
    await act(async () => { await usePosCatalogStore.getState().refreshCatalog(); });
    await waitForSearch(() => expect(result.current.inactiveExactMatch).toBe(true));
    act(() => result.current.setSearchTerm(''));
    expect(result.current.inactiveExactMatch).toBe(false);
    expect((await db.table(STORES.MENU).get('venda')).stock).toBe(9);
  });

  it('checks only exact index ranges and stops after the first inactive match', async () => {
    const table = db.table(STORES.MENU);
    await table.put(product('venda', 'Venda QA', { isActive: false, barcode: '0001234' }));
    const where = vi.fn((index) => table.where(index));
    const scoped = { where, toArray: vi.fn(() => { throw new Error('Unexpected full scan'); }) };
    await expect(hasExactInactivePosProduct(scoped, '0001234')).resolves.toBe(true);
    expect(where.mock.calls).toEqual([['barcode_normalized']]);
    where.mockClear();
    await expect(hasExactInactivePosProduct(scoped, 'Venda')).resolves.toBe(false);
    expect(where.mock.calls).toEqual([['barcode_normalized'], ['sku_normalized'], ['name_lower']]);
    expect(scoped.toArray).not.toHaveBeenCalled();
  });

  it('does not repeat a completed query when the input changes only in whitespace', async () => {
    const runSearch = vi.spyOn(database, 'searchProductsInDB');
    const { result } = renderHook(() => usePosSearch({ debounceMs: 10 }));
    act(() => result.current.setSearchTerm('Pilas'));
    await waitForSearch(() => expect(ids(result)).toEqual(['pilas']));

    act(() => result.current.setSearchTerm('  Pilas  '));
    expect(ids(result)).toEqual(['pilas']);
    expect(runSearch).toHaveBeenCalledTimes(1);
  });
});
