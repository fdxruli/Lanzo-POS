// @vitest-environment jsdom

import { notifyProductsChanged } from '../../../../services/products/productEvents';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadBatchesForManager: vi.fn(),
  loadNextBatchManagerPage: vi.fn(),
  loadData: vi.fn(),
  searchProductsInDB: vi.fn(),
  refreshData: vi.fn(),
  saveBatch: vi.fn(),
  showMessageModal: vi.fn(),
  showInputPromptModal: vi.fn(),
  deleteBatch: vi.fn(),
  adjustInventoryValue: vi.fn()
}));

vi.mock('../../../../hooks/useDebounce', () => ({ useDebounce: (value) => value }));
vi.mock('../../../../store/useInventoryCatalogStore', () => ({
  useInventoryCatalogStore: Object.assign(() => null, {
    getState: () => ({ loadInitialProducts: vi.fn() })
  })
}));
vi.mock('../../../../services/database', () => ({
  executeBatchWithPaymentSafe: vi.fn(),
  executeProductionBatchSafe: vi.fn(),
  loadData: mocks.loadData,
  searchProductsInDB: mocks.searchProductsInDB,
  STORES: { MENU: 'menu' }
}));
vi.mock('../../../../services/products/productRepository', () => ({
  productRepository: {
    saveProduct: vi.fn(),
    saveBatch: mocks.saveBatch,
    deleteBatch: mocks.deleteBatch
  }
}));
vi.mock('../../../../services/products/productMapper', () => ({
  cloudProductToLocal: (product, existing) => ({
    ...existing,
    ...product,
    serverVersion: product.serverVersion ?? product.server_version ?? existing?.serverVersion
  })
}));
vi.mock('../../../../services/utils', () => ({ showMessageModal: mocks.showMessageModal }));
vi.mock('../../../../services/inventoryMovement', () => ({
  loadBatchesForManager: mocks.loadBatchesForManager,
  loadNextBatchManagerPage: mocks.loadNextBatchManagerPage
}));
vi.mock('../../../../services/products/batchManagerQueries', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, BATCH_MANAGER_PAGE_SIZE: 50 };
});
vi.mock('../../../../store/useStatsStore', () => ({
  useStatsStore: (selector) => selector({ adjustInventoryValue: mocks.adjustInventoryValue })
}));
vi.mock('../../../../services/Logger', () => ({
  default: { error: vi.fn() }
}));
vi.mock('../../../common/InputPromptModal', () => ({ showInputPromptModal: mocks.showInputPromptModal }));

import { useBatchManagerController } from '../hooks/useBatchManagerController';

const emptySummary = (totalRecords = 0) => ({
  totalRecords,
  activeRecords: totalRecords,
  archivedRecords: 0,
  totalPhysicalStock: totalRecords,
  totalAvailableStock: totalRecords,
  totalCommittedStock: 0,
  inventoryValue: totalRecords * 2
});

const snapshot = (id, options = {}) => ({
  items: options.items || [{ id, productId: options.productId || 'product-a', ...(options.item || {}) }],
  nextCursor: options.nextCursor ?? null,
  hasMore: options.hasMore ?? false,
  requestedLimit: 50,
  summary: emptySummary(options.totalRecords ?? 1)
});

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

const products = {
  'product-a': { id: 'product-a', name: 'product-a', trackStock: true, batchManagement: { enabled: true } },
  'product-b': { id: 'product-b', name: 'product-b', trackStock: true, batchManagement: { enabled: true } }
};

const renderController = (initialProductId = 'product-a') => renderHook(
  ({ productId }) => useBatchManagerController({
    selectedProduct: products[productId],
    selectedProductId: productId,
    onProductSelect: vi.fn(),
    refreshData: mocks.refreshData
  }),
  { initialProps: { productId: initialProductId } }
);

describe('useBatchManagerController pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-1'));
    mocks.loadData.mockResolvedValue(null);
    mocks.searchProductsInDB.mockResolvedValue([]);
    mocks.saveBatch.mockResolvedValue({ success: true });
    mocks.deleteBatch.mockResolvedValue({ success: true });
    mocks.refreshData.mockReset().mockResolvedValue({ status: 'completed' });
    mocks.showInputPromptModal.mockResolvedValue('');
    mocks.adjustInventoryValue.mockResolvedValue(undefined);
  });

  afterEach(() => cleanup());

  it.each(['pending', 'superseded'])('R2 waits for completed after %s without repeating the write', async (status) => {
    const next = deferred();
    mocks.refreshData.mockResolvedValueOnce({ status }).mockReturnValueOnce(next.promise);
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    let saved;
    act(() => { saved = result.current.handleSaveBatch({ productId: 'product-a', stock: 5, cost: 3, price: 8 }); });
    await waitFor(() => expect(mocks.refreshData).toHaveBeenCalledTimes(2), { timeout: 1200 });
    expect(mocks.showMessageModal).not.toHaveBeenCalled();
    await act(async () => {
      next.resolve({ status: 'completed' });
      expect(await saved).toMatchObject({ success: true, refreshFailed: false, refreshStatus: 'completed' });
    });
    expect(mocks.saveBatch).toHaveBeenCalledTimes(1);
    expect(mocks.loadBatchesForManager).toHaveBeenCalledTimes(2);
  });

  it('R2 never credits a stale batch read with a failed catalog', async () => {
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    const old = deferred();
    mocks.loadBatchesForManager.mockReturnValueOnce(old.promise);
    mocks.refreshData.mockResolvedValue({ status: 'failed' });
    let saved;
    act(() => { saved = result.current.handleSaveBatch({ productId: 'product-a', stock: 5, cost: 3, price: 8 }); });
    await waitFor(() => expect(mocks.refreshData).toHaveBeenCalled());
    await act(async () => {
      notifyProductsChanged({ productId: 'product-a' });
      await Promise.resolve();
      old.resolve(snapshot('old'));
      expect(await saved).toMatchObject({ success: true, refreshFailed: true });
    });
    expect(mocks.saveBatch).toHaveBeenCalledTimes(1);
  });

  it('R2 discards completion after selecting another product', async () => {
    const { result, rerender } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    const catalog = deferred();
    mocks.refreshData.mockReturnValueOnce(catalog.promise);
    let saved;
    act(() => { saved = result.current.handleSaveBatch({ productId: 'product-a', stock: 5, cost: 3, price: 8 }); });
    await waitFor(() => expect(mocks.refreshData).toHaveBeenCalled());
    rerender({ productId: 'product-b' });
    await act(async () => {
      catalog.resolve({ status: 'completed' });
      expect(await saved).toMatchObject({ success: true, refreshStatus: 'superseded' });
    });
    expect(mocks.showMessageModal).not.toHaveBeenCalled();
  });

  it('starts a new read after save even when a pre-save refresh is in flight', async () => {
    const previous = deferred();
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    mocks.loadBatchesForManager.mockReturnValueOnce(previous.promise).mockResolvedValueOnce({
      ...snapshot('after'), product: { ...products['product-a'], stock: 5 }
    });
    mocks.refreshData.mockResolvedValueOnce({ status: 'superseded' });
    act(() => { void result.current.refreshBatches(); });
    await act(async () => {
      const saved = await result.current.handleSaveBatch({ productId: 'product-a', stock: 5, cost: 3, price: 8 });
      expect(saved).toMatchObject({ success: true, refreshFailed: false });
    });
    await act(async () => previous.resolve(snapshot('before')));
    expect(result.current.productBatches[0].id).toBe('after');
    expect(result.current.selectedProduct.stock).toBe(5);
  });

  it('ignora una respuesta tardía del producto anterior', async () => {
    const requestA = deferred();
    const requestB = deferred();
    mocks.loadBatchesForManager.mockImplementation((productId) => (
      productId === 'product-a' ? requestA.promise : requestB.promise
    ));
    const { result, rerender } = renderController('product-a');

    rerender({ productId: 'product-b' });
    await act(async () => {
      requestB.resolve(snapshot('batch-b', { productId: 'product-b' }));
      await requestB.promise;
    });
    await waitFor(() => expect(result.current.productBatches[0]?.id).toBe('batch-b'));

    await act(async () => {
      requestA.resolve(snapshot('batch-a', { productId: 'product-a' }));
      await requestA.promise;
    });

    expect(result.current.selectedProduct.id).toBe('product-b');
    expect(result.current.productBatches.map((batch) => batch.id)).toEqual(['batch-b']);
  });

  it('acumula la página siguiente y deduplica por id', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-2', {
      hasMore: true,
      nextCursor: { sortValue: 2, id: 'batch-2' },
      totalRecords: 3
    }));
    mocks.loadNextBatchManagerPage.mockResolvedValue({
      items: [
        { id: 'batch-2', productId: 'product-a' },
        { id: 'batch-1', productId: 'product-a' }
      ],
      nextCursor: null,
      hasMore: false,
      requestedLimit: 50
    });
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    await act(async () => { await result.current.loadMoreBatches(); });

    expect(result.current.productBatches.map((batch) => batch.id)).toEqual(['batch-2', 'batch-1']);
    expect(result.current.totalCount).toBe(3);
    expect(result.current.hasMore).toBe(false);
  });

  it('descarta una búsqueda tardía cuando el comerciante ya escribió otro término', async () => {
    const oldSearch = deferred();
    const newSearch = deferred();
    mocks.searchProductsInDB.mockImplementation((term) => (
      term === 'cam' ? oldSearch.promise : newSearch.promise
    ));
    const { result } = renderController();
    act(() => result.current.updateSearchTerm('cam'));
    await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalledWith('cam'));

    act(() => result.current.updateSearchTerm('camisa'));
    await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalledWith('camisa'));
    await act(async () => {
      newSearch.resolve([{ id: 'new-result', name: 'Camisa' }]);
      await newSearch.promise;
    });
    await act(async () => {
      oldSearch.resolve([{ id: 'old-result', name: 'Camión' }]);
      await oldSearch.promise;
    });

    expect(result.current.filteredProducts.map(({ id }) => id)).toEqual(['new-result']);
    expect(result.current.searchStatus).toBe('results');
  });

  it('convierte dos clics rápidos en una sola consulta efectiva', async () => {
    const nextRequest = deferred();
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-2', {
      hasMore: true,
      nextCursor: { sortValue: 2, id: 'batch-2' },
      totalRecords: 2
    }));
    mocks.loadNextBatchManagerPage.mockReturnValue(nextRequest.promise);
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    let first;
    let second;
    act(() => {
      first = result.current.loadMoreBatches();
      second = result.current.loadMoreBatches();
    });
    expect(mocks.loadNextBatchManagerPage).toHaveBeenCalledTimes(1);

    await act(async () => {
      nextRequest.resolve({
        items: [{ id: 'batch-1', productId: 'product-a' }],
        nextCursor: null,
        hasMore: false,
        requestedLimit: 50
      });
      await first;
      await second;
    });
    expect(result.current.productBatches).toHaveLength(2);
  });

  it('usa el producto autoritativo de la respuesta al guardar un lote', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-1'));
    mocks.saveBatch.mockResolvedValue({
      success: true,
      response: {
        batch: { id: 'batch-1', price: 24.5 },
        product: { id: 'product-a', price: 24.5, serverVersion: 12 }
      }
    });
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    let saveResult;
    await act(async () => {
      saveResult = await result.current.handleSaveBatch({
        id: 'batch-1', productId: 'product-a', price: 24.5, stock: 2, cost: 15, updateGlobalPrice: true
      });
    });

    expect(saveResult.success).toBe(true);
    expect(result.current.selectedProduct).toMatchObject({ price: 24.5, serverVersion: 12 });
  });

  it('confirma el registro local de una identidad en cero sin afirmar que cambió el stock', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-empty'));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => {
      await result.current.handleSaveBatch({
        id: 'batch-empty', productId: 'product-a', stock: 0, cost: 3, price: 8
      });
    });

    expect(mocks.showMessageModal).toHaveBeenLastCalledWith('Lote registrado en este dispositivo, sin existencias.');
  });

  it('dice explícitamente cuándo Cloud confirmó cambios de existencias', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-new'));
    mocks.saveBatch.mockResolvedValue({ success: true, response: { success: true } });
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => {
      await result.current.handleSaveBatch({
        id: 'batch-new', productId: 'product-a', stock: 4, cost: 3, price: 8
      });
    });

    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(
      'Lote registrado y confirmado en Nube; existencias confirmadas en Nube.'
    );
  });

  it('identifica la sincronización pendiente y presenta rechazo como error', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-pending'));
    mocks.saveBatch.mockResolvedValueOnce({ success: true, pending: true });
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => {
      await result.current.handleSaveBatch({
        id: 'batch-pending', productId: 'product-a', stock: 0, cost: 3, price: 8
      });
    });
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(
      'Lote registrado localmente; las existencias no cambiaron. Sincronización pendiente.'
    );

    mocks.saveBatch.mockResolvedValueOnce({ success: false, message: 'Nube rechazó el lote.' });
    await act(async () => {
      await result.current.handleSaveBatch({
        id: 'batch-pending', productId: 'product-a', stock: 0, cost: 3, price: 8
      });
    });
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith('Error: Nube rechazó el lote.');
  });

  it('mantiene el resumen visible y evita repetir la mutación si falla el refresco posterior', async () => {
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot('batch-before', { totalRecords: 3 }))
      .mockRejectedValueOnce(new Error('lectura temporalmente indisponible'));
    mocks.refreshData.mockRejectedValue(new Error('catálogo no disponible'));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    let saveResult;
    await act(async () => {
      saveResult = await result.current.handleSaveBatch({
        id: 'batch-persisted', productId: 'product-a', stock: 4, cost: 3, price: 8
      });
    });

    expect(saveResult).toMatchObject({ success: true, refreshFailed: true });
    expect(result.current.batchLoadError).toBe('refresh');
    expect(result.current.totalCount).toBe(3);
    expect(result.current.productBatches.map((batch) => batch.id)).toEqual(['batch-before']);
    expect(mocks.saveBatch).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(expect.stringContaining('no registres el mismo lote otra vez'));
  });

  it('bloquea una edición PRO abierta en versión 5 si el refresco ya muestra versión 6 y más stock', async () => {
    const openedBatch = {
      id: 'batch-pro-versioned', productId: 'product-a', stock: 4, committedStock: 0,
      cost: 5, price: 12, serverVersion: 5, isActive: true, status: 'active',
      createdAt: '2026-10-01T00:00:00.000Z'
    };
    const newerBatch = { ...openedBatch, stock: 9, serverVersion: 6 };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(openedBatch.id, { items: [openedBatch] }))
      .mockResolvedValueOnce(snapshot(newerBatch.id, { items: [newerBatch] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    act(() => { expect(result.current.handleEditBatch(openedBatch)).toBe(true); });
    await act(async () => { await result.current.refreshBatches(); });
    expect(result.current.productBatches[0]).toMatchObject({ serverVersion: 6, stock: 9 });
    expect(result.current.batchToEdit).toBe(openedBatch);

    let saveResult;
    await act(async () => {
      saveResult = await result.current.handleSaveBatch({
        id: openedBatch.id, productId: 'product-a', stock: 4, committedStock: 0,
        cost: 5, price: 12
      }, null, true);
    });

    expect(saveResult).toBe(false);
    expect(mocks.saveBatch).not.toHaveBeenCalled();
    expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
    expect(result.current.batchToEdit).toBe(openedBatch);
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(expect.stringContaining('cambió desde que abriste'));
  });

  it('bloquea una edición Free si cambia el stock del snapshot abierto, aunque no exista serverVersion', async () => {
    const openedBatch = {
      id: 'batch-free', productId: 'product-a', stock: 4, committedStock: 0,
      cost: 5, price: 12, isActive: true, status: 'active'
    };
    const newerBatch = { ...openedBatch, stock: 7 };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(openedBatch.id, { items: [openedBatch] }))
      .mockResolvedValueOnce(snapshot(newerBatch.id, { items: [newerBatch] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    act(() => { expect(result.current.handleEditBatch(openedBatch)).toBe(true); });
    await act(async () => { await result.current.refreshBatches(); });

    await act(async () => {
      await expect(result.current.handleSaveBatch({
        id: openedBatch.id, productId: 'product-a', stock: 4, committedStock: 0,
        cost: 5, price: 12
      }, null, true)).resolves.toBe(false);
    });

    expect(mocks.saveBatch).not.toHaveBeenCalled();
    expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(expect.stringContaining('cambió desde que abriste'));
  });

  it('mantiene la referencia original de la edición cuando el lote no cambió', async () => {
    const openedBatch = {
      id: 'batch-unchanged', productId: 'product-a', stock: 4, committedStock: 0,
      cost: 5, price: 12, serverVersion: 5, isActive: true, status: 'active',
      createdAt: '2026-10-01T00:00:00.000Z'
    };
    const refreshedBatch = { ...openedBatch };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(openedBatch.id, { items: [openedBatch] }))
      .mockResolvedValueOnce(snapshot(refreshedBatch.id, { items: [refreshedBatch] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    act(() => { expect(result.current.handleEditBatch(openedBatch)).toBe(true); });

    await act(async () => {
      await expect(result.current.handleSaveBatch({
        id: openedBatch.id, productId: 'product-a', stock: 6, committedStock: 0,
        cost: 7, price: 12
      }, null, true)).resolves.toMatchObject({ success: true });
    });

    const [, saveOptions] = mocks.saveBatch.mock.calls[0];
    expect(saveOptions.existingBatch).toBe(openedBatch);
    expect(saveOptions.existingBatch.serverVersion).toBe(5);
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(expect.stringContaining('Existencias 4 → 6'));
  });

  it('rechaza el guardado si el lote se archivó mientras estaba abierto el editor', async () => {
    const openedBatch = {
      id: 'batch-archived-during-edit', productId: 'product-a', stock: 4,
      cost: 5, price: 12, serverVersion: 5, isActive: true, status: 'active'
    };
    const archivedBatch = {
      ...openedBatch, stock: 0, serverVersion: 6, isActive: false,
      isArchived: true, status: 'archived', deletedAt: '2026-12-04T00:00:00.000Z'
    };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(openedBatch.id, { items: [openedBatch] }))
      .mockResolvedValueOnce(snapshot(archivedBatch.id, { items: [archivedBatch] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));
    act(() => { expect(result.current.handleEditBatch(openedBatch)).toBe(true); });
    await act(async () => { await result.current.refreshBatches(); });

    await act(async () => {
      await expect(result.current.handleSaveBatch({
        id: openedBatch.id, productId: 'product-a', stock: 4,
        cost: 5, price: 12
      }, null, true)).resolves.toBe(false);
    });

    expect(mocks.saveBatch).not.toHaveBeenCalled();
    expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
    expect(mocks.showMessageModal).toHaveBeenLastCalledWith(expect.stringContaining('ya no está disponible'));
  });

  it('bloquea dos activaciones de archivo mientras espera la nota y conserva el ajuste de merma', async () => {
    const notePrompt = deferred();
    mocks.showInputPromptModal.mockReturnValue(notePrompt.promise);
    const batch = {
      id: 'batch-with-stock', productId: 'product-a', stock: 2, cost: 5,
      notes: 'Original', isActive: true
    };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(batch.id, { items: [batch] }))
      .mockResolvedValueOnce(snapshot(batch.id, { items: [{ ...batch, isActive: false, status: 'archived' }] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    let first;
    let second;
    act(() => {
      first = result.current.handleDeleteBatch(batch);
      second = result.current.handleDeleteBatch(batch);
    });

    expect(mocks.showInputPromptModal).toHaveBeenCalledTimes(1);
    expect(result.current.isArchiving).toBe(true);
    await act(async () => {
      notePrompt.resolve('conteo físico');
      await first;
      await second;
    });

    expect(mocks.deleteBatch).toHaveBeenCalledTimes(1);
    expect(mocks.deleteBatch).toHaveBeenCalledWith(expect.objectContaining({
      id: batch.id,
      stock: 0,
      status: 'archived',
      notes: expect.stringContaining('MERMA')
    }));
    expect(mocks.adjustInventoryValue).toHaveBeenCalledWith(-10);
    expect(result.current.isArchiving).toBe(false);
  });

  it.each([
    ['cero', 0, null, null],
    ['negativo', -2, 'CORRECCIÓN DE DESCUADRE', 10]
  ])('preserva el archivo de stock %s sin cambiar la regla contable', async (_name, stock, expectedNote, adjustment) => {
    const batch = {
      id: `batch-${stock}`, productId: 'product-a', stock, cost: 5, notes: '', isActive: true
    };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(batch.id, { items: [batch] }))
      .mockResolvedValueOnce(snapshot(batch.id, { items: [{ ...batch, isActive: false, status: 'archived' }] }));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => {
      await result.current.handleDeleteBatch(batch);
    });

    expect(mocks.deleteBatch).toHaveBeenCalledWith(expect.objectContaining({ stock: 0, status: 'archived' }));
    if (expectedNote) expect(mocks.deleteBatch.mock.calls[0][0].notes).toContain(expectedNote);
    else expect(mocks.deleteBatch.mock.calls[0][0].notes).toBe('');
    if (adjustment === null) expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
    else expect(mocks.adjustInventoryValue).toHaveBeenCalledWith(adjustment);
  });

  it.each([
    ['Free/local-only', true, 0],
    ['PRO/cloud', false, -10]
  ])('blocks duplicate archive/edit on a stale %s snapshot and restores only after a successful refresh', async (_plan, archivedLocalOnly, expectedAdjustment) => {
    const batch = {
      id: 'batch-archived-once', productId: 'product-a', stock: 2, cost: 5,
      notes: '', isActive: true
    };
    mocks.deleteBatch.mockResolvedValue({ success: true, archivedLocalOnly });
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(batch.id, { items: [batch] }))
      .mockRejectedValueOnce(new Error('refresh after archive failed'));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => { await result.current.handleDeleteBatch(batch); });
    expect(result.current.isBatchSnapshotStale).toBe(true);
    expect(mocks.deleteBatch).toHaveBeenCalledTimes(1);
    if (expectedAdjustment === 0) expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
    else expect(mocks.adjustInventoryValue).toHaveBeenCalledTimes(1);

    let repeatedArchiveResult;
    act(() => {
      repeatedArchiveResult = result.current.handleDeleteBatch(batch);
      expect(result.current.handleEditBatch(batch)).toBe(false);
      expect(result.current.openNewBatchModal()).toBe(false);
    });
    await expect(repeatedArchiveResult).resolves.toBe(false);
    expect(mocks.deleteBatch).toHaveBeenCalledTimes(1);
    expect(mocks.adjustInventoryValue).toHaveBeenCalledTimes(expectedAdjustment === 0 ? 0 : 1);
    expect(mocks.showInputPromptModal).toHaveBeenCalledTimes(1);

    const authoritativeRefresh = deferred();
    mocks.loadBatchesForManager.mockReturnValueOnce(authoritativeRefresh.promise);
    let refreshRequest;
    act(() => { refreshRequest = result.current.refreshBatches(); });
    expect(result.current.isBatchSnapshotStale).toBe(true);
    await act(async () => {
      await expect(result.current.handleDeleteBatch(batch)).resolves.toBe(false);
      expect(result.current.handleEditBatch(batch)).toBe(false);
    });

    const archivedBatch = { ...batch, stock: 0, isActive: false, status: 'archived' };
    const otherActiveBatch = { id: 'batch-still-active', productId: 'product-a', stock: 1, cost: 2, isActive: true };
    await act(async () => {
      authoritativeRefresh.resolve(snapshot(batch.id, {
        items: [archivedBatch, otherActiveBatch], totalRecords: 2
      }));
      await refreshRequest;
    });

    expect(result.current.isBatchSnapshotStale).toBe(false);
    expect(result.current.handleEditBatch(batch)).toBe(false);
    await expect(result.current.handleDeleteBatch(batch)).resolves.toBe(false);
    expect(result.current.handleEditBatch(otherActiveBatch)).toBe(true);
    expect(mocks.deleteBatch).toHaveBeenCalledTimes(1);
    expect(mocks.adjustInventoryValue).toHaveBeenCalledTimes(expectedAdjustment === 0 ? 0 : 1);
  });

  it('blocks writes over the prior snapshot after a save whose refresh fails', async () => {
    const priorBatch = { id: 'batch-before', productId: 'product-a', stock: 2, cost: 4, isActive: true };
    mocks.loadBatchesForManager
      .mockResolvedValueOnce(snapshot(priorBatch.id, { items: [priorBatch] }))
      .mockRejectedValueOnce(new Error('refresh after save failed'));
    mocks.saveBatch.mockResolvedValue({ success: true });
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasBatchSummary).toBe(true));

    await act(async () => {
      await result.current.handleSaveBatch({
        id: 'batch-new', productId: 'product-a', stock: 1, cost: 2, price: 8
      });
    });

    expect(result.current.isBatchSnapshotStale).toBe(true);
    expect(result.current.handleEditBatch(priorBatch)).toBe(false);
    await expect(result.current.handleDeleteBatch(priorBatch)).resolves.toBe(false);
    expect(result.current.openNewBatchModal()).toBe(false);
    await expect(result.current.handleSaveBatch({
      id: 'another-new-batch', productId: 'product-a', stock: 1, cost: 2, price: 8
    })).resolves.toBe(false);
    expect(mocks.saveBatch).toHaveBeenCalledTimes(1);

    mocks.loadBatchesForManager.mockResolvedValueOnce(snapshot(priorBatch.id, {
      items: [priorBatch, { id: 'batch-new', productId: 'product-a', stock: 1, cost: 2 }],
      totalRecords: 2
    }));
    await act(async () => { await result.current.refreshBatches(); });

    expect(result.current.isBatchSnapshotStale).toBe(false);
    expect(result.current.handleEditBatch(priorBatch)).toBe(true);
    expect(mocks.saveBatch).toHaveBeenCalledTimes(1);
  });

  it('preserves loaded rows and summary after a later page fails', async () => {
    mocks.loadBatchesForManager.mockResolvedValue(snapshot('batch-first', {
      hasMore: true,
      nextCursor: { sortValue: 3, id: 'batch-first' },
      totalRecords: 51
    }));
    mocks.loadNextBatchManagerPage.mockRejectedValueOnce(new Error('page failed'));
    const { result } = renderController();
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    await act(async () => { await result.current.loadMoreBatches(); });

    expect(result.current.batchLoadError).toBe('next');
    expect(result.current.productBatches.map((batch) => batch.id)).toEqual(['batch-first']);
    expect(result.current.totalCount).toBe(51);
    expect(result.current.hasMore).toBe(true);
  });

  it('no interpreta un error de carga inicial como historial vacío', async () => {
    mocks.loadBatchesForManager.mockRejectedValueOnce(new Error('db offline'));
    const { result } = renderController();

    await waitFor(() => expect(result.current.batchLoadError).toBe('initial'));
    expect(result.current.hasBatchSummary).toBe(false);
    expect(result.current.productBatches).toEqual([]);
    expect(result.current.totalCount).toBe(0);
  });
});
