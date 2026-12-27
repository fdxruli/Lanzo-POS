import { actorRuntimeController } from '../../../../services/auth/actorRuntimeController';
import { getLicenseKeyFromDetails } from '../../../../services/sync/syncConstants';
import { useAppStore } from '../../../../store/useAppStore';
import { inventoryContext } from '../../../../services/products/inventoryView';
import { subscribeProductCatalogEvents } from '../../../../services/products/productCatalogEvents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDebounce } from '../../../../hooks/useDebounce';
import { useInventoryCatalogStore } from '../../../../store/useInventoryCatalogStore';
import {
  executeBatchWithPaymentSafe,
  executeProductionBatchSafe,
  searchProductsInDB
} from '../../../../services/database';
import { productRepository } from '../../../../services/products/productRepository';
import { showMessageModal } from '../../../../services/utils';
import {
  loadBatchesForManager,
  loadNextBatchManagerPage
} from '../../../../services/inventoryMovement';
import { BATCH_MANAGER_PAGE_SIZE, getBatchManagerStatus } from '../../../../services/products/batchManagerQueries';
import { useStatsStore } from '../../../../store/useStatsStore';
import Logger from '../../../../services/Logger';
import { showInputPromptModal } from '../../../common/InputPromptModal';
import { cloudProductToLocal } from '../../../../services/products/productMapper';
import { hasBatchChangedSinceSnapshot } from '../../../../services/products/batchEditSnapshot';
const BATCH_EDIT_CONFLICT_MESSAGE = 'Este lote cambió desde que abriste la edición o ya no está disponible. Actualiza la lista, cierra este formulario y vuelve a abrirlo para revisar los datos antes de guardar.';

/**
 * @param {Object} params
 * @param {Object | undefined} params.selectedProduct
 * @param {string | null} params.selectedProductId
 * @param {(productId: string | null) => void} params.onProductSelect
 * @param {(id: string, options: object) => Promise<{status: string}>} params.refreshData
 */
export function useBatchManagerController({
  selectedProduct,
  selectedProductId,
  onProductSelect,
  refreshData
}) {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [batchToEdit, setBatchToEdit] = useState(null);
  const [localBatches, setLocalBatches] = useState([]);
  const [isLoadingInitial, setIsLoadingInitial] = useState(false);
  const [isLoadingNextPage, setIsLoadingNextPage] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [hasBatchSummary, setHasBatchSummary] = useState(false);
  const [batchSummaryProductId, setBatchSummaryProductId] = useState(null);
  const hasBatchSummaryRef = useRef(false);
  const [batchLoadError, setBatchLoadError] = useState(null);
  const [batchSummary, setBatchSummary] = useState({
    totalRecords: 0,
    activeRecords: 0,
    archivedRecords: 0,
    totalPhysicalStock: 0,
    totalAvailableStock: 0,
    totalCommittedStock: 0,
    inventoryValue: 0,
    pendingVerificationRecords: 0
  });
  const requestVersionRef = useRef(0);
  const selectedProductIdRef = useRef(selectedProductId);
  const initialRequestRef = useRef(null);
  const nextPageRequestRef = useRef(null);
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearchTerm = useDebounce(searchTerm, 300);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [filteredProducts, setFilteredProducts] = useState([]);
  const [searchStatus, setSearchStatus] = useState('idle');
  const [searchRetryVersion, setSearchRetryVersion] = useState(0);
  const searchRequestVersionRef = useRef(0);
  const [selectedProductSnapshot, setSelectedProductSnapshot] = useState(null);
  const [selectedProductLoadState, setSelectedProductLoadState] = useState('idle');
  const context = inventoryContext();
  const scope = useMemo(() => ({ context, selectedProductId }), [context, selectedProductId]);
  const activeScope = useRef(null);
  const latestReadRef = useRef(null);
  const catalogRequestRef = useRef(0);
  const [catalogReadStatus, setCatalogReadStatus] = useState('idle');
  const [archivingBatchId, setArchivingBatchId] = useState(null);
  const archiveInFlightRef = useRef(false);
  const localBatchesRef = useRef([]);
  const staleBatchRequestVersionByProductRef = useRef(new Map());
  const [staleBatchProductIds, setStaleBatchProductIds] = useState(() => new Set());
  const adjustInventoryValue = useStatsStore((state) => state.adjustInventoryValue);
  selectedProductIdRef.current = selectedProductId;

  const resolvedSelectedProduct = useMemo(() => {
    if (!selectedProductId || selectedProductLoadState === 'not-found') return null;
    if (selectedProductSnapshot?.id === selectedProductId) return selectedProductSnapshot;
    if (selectedProduct?.id === selectedProductId) return selectedProduct;
    return null;
  }, [selectedProduct, selectedProductId, selectedProductSnapshot, selectedProductLoadState]);


  useEffect(() => {
    if (resolvedSelectedProduct?.name) {
      setSearchTerm(resolvedSelectedProduct.name);
      setFilteredProducts([]);
      setSearchStatus('idle');
    } else if (!selectedProductId) {
      setSearchTerm('');
      setFilteredProducts([]);
      setSearchStatus('idle');
    }
  }, [resolvedSelectedProduct?.name, selectedProductId]);

  useEffect(() => {
    let isActive = true;
    const searchRequestVersion = ++searchRequestVersionRef.current;

    const fetchSearchResults = async () => {
      const term = debouncedSearchTerm.trim();

      if (!term) {
        if (isActive && context === inventoryContext() && searchRequestVersion === searchRequestVersionRef.current) {
          setFilteredProducts([]);
          setSearchStatus('idle');
        }
        return;
      }

      const selectedName = (resolvedSelectedProduct?.name || '').trim().toLowerCase();
      if (selectedName && term.toLowerCase() === selectedName) {
        if (isActive && context === inventoryContext() && searchRequestVersion === searchRequestVersionRef.current) {
          setFilteredProducts([]);
          setSearchStatus('idle');
        }
        return;
      }

      if (isActive && context === inventoryContext() && searchRequestVersion === searchRequestVersionRef.current) {
        setSearchStatus('loading');
        setFilteredProducts([]);
      }
      try {
        const results = await searchProductsInDB(term);
        if (isActive && context === inventoryContext() && searchRequestVersion === searchRequestVersionRef.current) {
          const suggestions = results.slice(0, 10);
          setFilteredProducts(suggestions);
          setSearchStatus(suggestions.length > 0 ? 'results' : 'empty');
        }
      } catch (error) {
        Logger.error('Error buscando productos para lotes:', error);
        if (isActive && context === inventoryContext() && searchRequestVersion === searchRequestVersionRef.current) {
          setFilteredProducts([]);
          setSearchStatus('error');
        }
      }
    };

    fetchSearchResults();

    return () => {
      isActive = false;
    };
  }, [context, debouncedSearchTerm, resolvedSelectedProduct?.name, searchRetryVersion, selectedProductId]);

  const updateSearchTerm = useCallback((value) => {
    searchRequestVersionRef.current += 1;
    setSearchTerm(value);
    setFilteredProducts([]);
    setSearchStatus(value.trim() ? 'loading' : 'idle');
  }, []);

  const retrySearch = useCallback(() => {
    searchRequestVersionRef.current += 1;
    setSearchStatus('loading');
    setSearchRetryVersion((version) => version + 1);
  }, []);

  const markBatchSnapshotStale = useCallback((productId) => {
    const key = String(productId || '');
    if (!key) return;
    const staleVersions = staleBatchRequestVersionByProductRef.current;
    const lastBlockedVersion = staleVersions.get(key);
    staleVersions.set(key, Math.max(lastBlockedVersion ?? -1, requestVersionRef.current));
    setStaleBatchProductIds(new Set(staleVersions.keys()));
  }, []);

  const clearBatchSnapshotStale = useCallback((productId, requestVersion) => {
    const key = String(productId || '');
    const staleVersions = staleBatchRequestVersionByProductRef.current;
    const minimumVersion = staleVersions.get(key);
    if (minimumVersion === undefined || requestVersion <= minimumVersion) return;
    staleVersions.delete(key);
    setStaleBatchProductIds(new Set(staleVersions.keys()));
  }, []);

  const findCurrentBatch = useCallback((batch) => {
    if (batch?.id === null || batch?.id === undefined) return null;
    const id = String(batch.id);
    return localBatchesRef.current.find((item) => String(item.id) === id) || null;
  }, []);

  const resetBatchView = useCallback(() => {
    localBatchesRef.current = [];
    setLocalBatches([]);
    setNextCursor(null);
    setHasMore(false);
    hasBatchSummaryRef.current = false;
    setHasBatchSummary(false);
    setBatchSummaryProductId(null);
    setBatchLoadError(null);
    setBatchSummary({
      totalRecords: 0,
      activeRecords: 0,
      archivedRecords: 0,
      totalPhysicalStock: 0,
      totalAvailableStock: 0,
      totalCommittedStock: 0,
      inventoryValue: 0,
      pendingVerificationRecords: 0
    });
  }, []);

  const fetchBatches = useCallback(async ({ refresh = false, afterWrite = false, fallbackProduct } = {}) => {
    if (!selectedProductId) {
      requestVersionRef.current += 1;
      resetBatchView();
      return { success: true };
    }

    if (context !== inventoryContext() || selectedProductIdRef.current !== selectedProductId) return { stale: true };
    if (!afterWrite && initialRequestRef.current?.productId === selectedProductId) {
      return initialRequestRef.current.promise;
    }

    const productId = selectedProductId;
    const requestVersion = ++requestVersionRef.current;
    nextPageRequestRef.current = null;
    setIsLoadingNextPage(false);
    const refreshExistingSnapshot = refresh && hasBatchSummaryRef.current;
    setIsRefreshing(refreshExistingSnapshot);
    setIsLoadingInitial(!refreshExistingSnapshot);
    setBatchLoadError(null);

    const request = (async () => {
      try {
        const data = await loadBatchesForManager(productId, {
          pageSize: BATCH_MANAGER_PAGE_SIZE
        });
        if (
          context !== inventoryContext() || requestVersion !== requestVersionRef.current
          || selectedProductIdRef.current !== productId
        ) return { success: false, stale: true };

        const product = data.product === undefined ? fallbackProduct : data.product;
        if (product !== undefined) setSelectedProductSnapshot(product);
        setSelectedProductLoadState(data.product === null ? 'not-found' : 'ready');
        localBatchesRef.current = data.items;
        setLocalBatches(data.items);
        setNextCursor(data.nextCursor);
        setHasMore(data.hasMore);
        setBatchSummary(data.summary);
        hasBatchSummaryRef.current = true;
        setHasBatchSummary(true);
        setBatchSummaryProductId(productId);
        setBatchLoadError(null);
        clearBatchSnapshotStale(productId, requestVersion);
        return { success: data.product !== null, version: requestVersion };
      } catch (error) {
        if (
          context !== inventoryContext() || requestVersion !== requestVersionRef.current
          || selectedProductIdRef.current !== productId
        ) return { success: false, stale: true };
        if (!hasBatchSummaryRef.current) setSelectedProductLoadState('error');
        Logger.error('Error cargando lotes:', error);
        if (hasBatchSummaryRef.current) markBatchSnapshotStale(productId);
        setBatchLoadError(hasBatchSummaryRef.current ? 'refresh' : 'initial');
        return { success: false, error, version: requestVersion };
      } finally {
        if (
          requestVersion === requestVersionRef.current
          && selectedProductIdRef.current === productId
        ) {
          setIsLoadingInitial(false);
          setIsRefreshing(false);
        }
      }
    })();

    latestReadRef.current = request;
    initialRequestRef.current = { productId, promise: request };
    request.finally(() => {
      if (initialRequestRef.current?.promise === request) initialRequestRef.current = null;
    });
    return request;
  }, [context, clearBatchSnapshotStale, markBatchSnapshotStale, resetBatchView, selectedProductId]);

  const loadMoreBatches = useCallback(async () => {
    if (!selectedProductId || !hasMore || !nextCursor || nextPageRequestRef.current) {
      return { success: false };
    }

    const productId = selectedProductId;
    const cursor = nextCursor;
    const requestVersion = requestVersionRef.current;
    setIsLoadingNextPage(true);
    setBatchLoadError(null);

    const request = (async () => {
      try {
        const page = await loadNextBatchManagerPage(productId, {
          cursor,
          pageSize: BATCH_MANAGER_PAGE_SIZE
        });
        if (
          context !== inventoryContext() || requestVersion !== requestVersionRef.current
          || selectedProductIdRef.current !== productId
        ) return { success: false, stale: true };

        const byId = new Map(localBatchesRef.current.map((batch) => [String(batch.id), batch]));
        page.items.forEach((batch) => byId.set(String(batch.id), batch));
        localBatchesRef.current = Array.from(byId.values());
        setLocalBatches(localBatchesRef.current);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        return { success: true };
      } catch (error) {
        if (
          requestVersion === requestVersionRef.current
          && selectedProductIdRef.current === productId
        ) {
          Logger.error('Error cargando más lotes:', error);
          setBatchLoadError('next');
        }
        return { success: false, error };
      } finally {
        if (
          requestVersion === requestVersionRef.current
          && selectedProductIdRef.current === productId
        ) setIsLoadingNextPage(false);
      }
    })();

    nextPageRequestRef.current = request;
    request.finally(() => {
      if (nextPageRequestRef.current === request) nextPageRequestRef.current = null;
    });
    return request;
  }, [context, hasMore, nextCursor, selectedProductId]);

  const isCurrentSelection = useCallback(() => (
    activeScope.current === scope && context === inventoryContext()
    && selectedProductIdRef.current === selectedProductId
  ), [context, scope, selectedProductId]);

  const readCatalogAfterWrite = useCallback(async () => {
    const generation = ++catalogRequestRef.current;
    const current = () => isCurrentSelection() && generation === catalogRequestRef.current;
    for (let attempt = 0; current(); attempt++) {
      let status;
      try {
        const result = await refreshData(selectedProductId, { detailed: true });
        status = result?.status;
      } catch {
        status = 'failed';
      }
      if (!current()) return 'superseded';
      if (status === 'completed') {
        setCatalogReadStatus('completed');
        return 'completed';
      }
      if (status !== 'pending' && status !== 'superseded') {
        setCatalogReadStatus('failed');
        return 'failed';
      }
      setCatalogReadStatus('pending');
      if (attempt) return 'pending';
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return 'superseded';
  }, [isCurrentSelection, refreshData, selectedProductId]);

  const refreshAfterMutation = useCallback(async (fallbackProduct) => {
    if (!isCurrentSelection()) return 'superseded';
    markBatchSnapshotStale(selectedProductId);

    // Both reads start after commit. Follow the replacement even if it already finished.
    let read = fetchBatches({ refresh: true, afterWrite: true, fallbackProduct });
    const catalogStatus = await readCatalogAfterWrite();
    const generation = catalogRequestRef.current;
    if (catalogStatus === 'superseded') return catalogStatus;
    while (isCurrentSelection()) {
      const result = await read;
      if (!isCurrentSelection() || generation !== catalogRequestRef.current) return 'superseded';
      if (result.stale || result.version !== requestVersionRef.current) {
        const latest = latestReadRef.current;
        if (!latest || latest === read) return catalogStatus === 'failed' ? 'failed' : 'pending';
        read = latest;
        continue;
      }
      return result.success ? catalogStatus : 'failed';
    }
    return 'superseded';
  }, [fetchBatches, isCurrentSelection, markBatchSnapshotStale, readCatalogAfterWrite, selectedProductId]);

  const refreshBatches = useCallback(() => {
    if (catalogReadStatus === 'pending' || catalogReadStatus === 'failed') void readCatalogAfterWrite();
    return fetchBatches({ refresh: true });
  }, [catalogReadStatus, fetchBatches, readCatalogAfterWrite]);
  const retrySelectedProductHydration = useCallback(() => {
    setSelectedProductLoadState('loading');
    return fetchBatches();
  }, [fetchBatches]);

  useEffect(() => {
    if (!selectedProductId) return;
    let queued = false;
    let active = true;
    const unsubscribe = subscribeProductCatalogEvents((event) => {
      const generalRepair = !event.productIds?.length
        && event.source === 'productSyncHandler.confirmedProjectionReconciliation';
      if (queued || (!generalRepair && !event.productIds?.includes(selectedProductId))) return;
      if (event.licenseKey && event.licenseKey !== getLicenseKeyFromDetails(useAppStore.getState().licenseDetails)) return;
      if (Number.isSafeInteger(event.actorGeneration)
        && event.actorGeneration !== actorRuntimeController.getState().generation) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (active && context === inventoryContext()) void fetchBatches({ refresh: true, afterWrite: true });
      });
    });
    return () => { active = false; unsubscribe(); };
  }, [context, fetchBatches, selectedProductId]);

  useEffect(() => {
    activeScope.current = scope;
    setCatalogReadStatus('idle');
    latestReadRef.current = null;
    requestVersionRef.current += 1;
    initialRequestRef.current = null;
    nextPageRequestRef.current = null;
    setSelectedProductSnapshot(null);
    setSelectedProductLoadState(selectedProductId ? 'loading' : 'idle');
    setIsLoadingInitial(Boolean(selectedProductId));
    setIsLoadingNextPage(false);
    setIsRefreshing(false);
    resetBatchView();
    fetchBatches();
    return () => {
      activeScope.current = null;
      requestVersionRef.current += 1;
    };
  }, [fetchBatches, resetBatchView, scope, selectedProductId]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && selectedProductId) fetchBatches({ refresh: true });
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [fetchBatches, selectedProductId]);

  const summaryReady = Boolean(hasBatchSummary && batchSummaryProductId === selectedProductId);
  const productBatches = summaryReady ? localBatches : [];
  const totalStock = summaryReady ? batchSummary.totalPhysicalStock : 0;
  const inventoryValue = summaryReady ? batchSummary.inventoryValue : 0;
  const isLoadingBatches = isLoadingInitial || isLoadingNextPage || isRefreshing;
  const isBatchSnapshotStale = Boolean(
    selectedProductId && staleBatchProductIds.has(String(selectedProductId))
  );

  const handleSelectProduct = useCallback((product) => {
    searchRequestVersionRef.current += 1;
    setSearchTerm(product.name);
    setSelectedProductSnapshot(product);
    setSelectedProductLoadState('ready');
    setFilteredProducts([]);
    setSearchStatus('idle');
    setShowSuggestions(false);
    onProductSelect(product.id);
  }, [onProductSelect]);

  const openNewBatchModal = useCallback(() => {
    if (
      !hasBatchSummaryRef.current
      || !summaryReady
      || staleBatchRequestVersionByProductRef.current.has(String(selectedProductId || ''))
      || archiveInFlightRef.current
    ) return false;
    setBatchToEdit(null);
    setIsModalOpen(true);
    return true;
  }, [selectedProductId, summaryReady]);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
  }, []);

  const handleEditBatch = useCallback((batch) => {
    const currentBatch = findCurrentBatch(batch);
    if (
      !summaryReady
      || staleBatchRequestVersionByProductRef.current.has(String(selectedProductId || ''))
      || archiveInFlightRef.current
      || !currentBatch
      || getBatchManagerStatus(currentBatch) === 'archived'
    ) return false;
    setBatchToEdit(currentBatch);
    setIsModalOpen(true);
    return true;
  }, [findCurrentBatch, selectedProductId, summaryReady]);

  const handleSaveBatch = useCallback(async (batchData, paymentInfo = null, isEditing = false) => {
    if (!resolvedSelectedProduct || !selectedProductId || !summaryReady) return false;
    if (archiveInFlightRef.current) return false;

    const originalBatchForEdit = isEditing ? batchToEdit : null;
    const isBatchSnapshotWritable = () => {
      if (context !== inventoryContext() || selectedProductIdRef.current !== selectedProductId) return false;
      if (staleBatchRequestVersionByProductRef.current.has(String(selectedProductId))) return false;
      if (!isEditing) return true;
      const submittedProductId = batchData?.productId ?? batchData?.product_id;
      const openedProductId = originalBatchForEdit?.productId
        ?? originalBatchForEdit?.product_id
        ?? selectedProductId;
      if (
        !originalBatchForEdit
        || String(batchData?.id ?? '') !== String(originalBatchForEdit.id ?? '')
        || (submittedProductId && String(submittedProductId) !== String(openedProductId))
      ) return false;
      const currentBatch = findCurrentBatch(originalBatchForEdit);
      return Boolean(
        currentBatch
        && getBatchManagerStatus(currentBatch) !== 'archived'
        && !hasBatchChangedSinceSnapshot(originalBatchForEdit, currentBatch)
      );
    };

    if (!isBatchSnapshotWritable()) {
      showMessageModal(BATCH_EDIT_CONFLICT_MESSAGE);
      return false;
    }

    let batchPersisted = false;
    let productConfigPersisted = false;
    let rawMaterialsCost = 0;
    const isNewProduction = (
      !isEditing
      && Array.isArray(resolvedSelectedProduct.recipe)
      && resolvedSelectedProduct.recipe.length > 0
    );

    try {
      if (!resolvedSelectedProduct.trackStock || !resolvedSelectedProduct.batchManagement?.enabled) {
        const updatedProduct = {
          ...resolvedSelectedProduct,
          trackStock: true,
          batchManagement: {
            ...(resolvedSelectedProduct.batchManagement || {}),
            enabled: true,
            selectionStrategy: resolvedSelectedProduct.batchManagement?.selectionStrategy || 'fifo'
          }
        };

        const updateProductResult = await productRepository.saveProduct(updatedProduct, {
          existingProduct: resolvedSelectedProduct
        });

        if (!updateProductResult?.success) {
          throw updateProductResult?.error || new Error(updateProductResult?.message || 'No se pudo actualizar el producto.');
        }

        productConfigPersisted = true;
        if (context !== inventoryContext() || selectedProductIdRef.current !== selectedProductId) return false;
        setSelectedProductSnapshot(updatedProduct);
        try {
          await useInventoryCatalogStore.getState().reconcileProductById(selectedProductId);
        } catch (error) {
          Logger.error('No se pudo actualizar el catálogo después de habilitar el control de lotes:', error);
        }
      }

      let saveBatchResult;

      // Configuration setup above can await catalog work. Re-check immediately before
      // persistence so a refresh during that wait cannot authorize stale form values.
      if (!isBatchSnapshotWritable()) {
        showMessageModal(productConfigPersisted
          ? `La configuración de control de lotes del producto sí quedó guardada. ${BATCH_EDIT_CONFLICT_MESSAGE}`
          : BATCH_EDIT_CONFLICT_MESSAGE);
        return false;
      }

      if (paymentInfo) {
        saveBatchResult = await executeBatchWithPaymentSafe(batchData, paymentInfo);
      } else if (isNewProduction) {
        saveBatchResult = await executeProductionBatchSafe(batchData, resolvedSelectedProduct.recipe);
      } else {
        saveBatchResult = await productRepository.saveBatch(batchData, {
          existingBatch: originalBatchForEdit
        });
      }

      if (!saveBatchResult?.success) {
        throw saveBatchResult?.error || new Error(saveBatchResult?.message || 'No se pudo guardar el lote.');
      }
      batchPersisted = true;
      markBatchSnapshotStale(selectedProductId);
      rawMaterialsCost = saveBatchResult.rawMaterialsCost || 0;

      const authoritativeProduct = saveBatchResult?.response?.product;
      const fallbackProduct = authoritativeProduct?.id === resolvedSelectedProduct.id
        ? cloudProductToLocal(authoritativeProduct, resolvedSelectedProduct)
        : batchData.updateGlobalPrice ? { ...resolvedSelectedProduct, price: batchData.price } : undefined;
      const refreshStatus = await refreshAfterMutation(fallbackProduct);
      const action = isEditing ? 'Lote actualizado' : 'Lote registrado';
      const previousStock = isEditing ? Number(originalBatchForEdit?.stock) || 0 : 0;
      const nextStock = Number(batchData.stock) || 0;
      const stockChanged = previousStock !== nextStock;
      const stockSummary = `Existencias ${previousStock} → ${nextStock}.`;
      const cloudConfirmed = saveBatchResult?.response?.success === true;
      const zeroIdentity = !isEditing && nextStock === 0;
      const completionMessage = isNewProduction
        ? 'Lote producido e ingredientes descontados correctamente.'
        : saveBatchResult.pending
          ? `${action} localmente${stockChanged ? `; ${stockSummary}` : '; las existencias no cambiaron'}. Sincronización pendiente.`
          : cloudConfirmed
            ? `${action} y confirmado en Nube${stockChanged ? '; existencias confirmadas en Nube.' : zeroIdentity ? '; sin existencias iniciales.' : '; las existencias no cambiaron.'}`
            : `${action} en este dispositivo${stockChanged ? `; ${stockSummary}` : zeroIdentity ? ', sin existencias.' : '; las existencias no cambiaron.'}`;
      if (refreshStatus !== 'superseded') showMessageModal(refreshStatus === 'pending'
        ? 'Lote guardado. Actualización de la vista pendiente. No repitas el registro.'
        : refreshStatus === 'completed' ? completionMessage
        : `${completionMessage} El lote quedó guardado, pero la pantalla no se pudo actualizar. Pulsa Actualizar antes de continuar; no registres el mismo lote otra vez.`);
      return { success: true, rawMaterialsCost, refreshStatus, refreshFailed: refreshStatus === 'failed' };
    } catch (error) {
      Logger.error(error);
      if (batchPersisted) {
        showMessageModal('El lote ya quedó guardado. Falló una actualización posterior; no registres el mismo lote otra vez y consulta la lista con Actualizar.');
        return { success: true, rawMaterialsCost, refreshFailed: true };
      }
      if (productConfigPersisted) {
        showMessageModal(`No se pudo guardar el lote: ${error.message}. La configuración de control de lotes del producto sí quedó guardada.`);
        return false;
      }
      showMessageModal(`Error: ${error.message}`);
      return false;
    }
  }, [batchToEdit, context, findCurrentBatch, markBatchSnapshotStale, refreshAfterMutation, resolvedSelectedProduct, selectedProductId, summaryReady]);

  const handleDeleteBatch = useCallback(async (batch) => {
    const archiveBatch = findCurrentBatch(batch);
    if (
      !summaryReady
      || staleBatchRequestVersionByProductRef.current.has(String(selectedProductId || ''))
      || archiveInFlightRef.current
      || !archiveBatch
      || getBatchManagerStatus(archiveBatch) === 'archived'
    ) return false;

    archiveInFlightRef.current = true;
    setArchivingBatchId(String(batch.id));
    const stockNumber = Number(archiveBatch.stock);
    const hasStock = stockNumber > 0;
    const hasNegativeStock = stockNumber < 0;

    let confirmMessage = '¿Archivar este lote? (Se mantendrá en el historial para reportes)';
    let actionType = 'Normal';

    if (hasStock) {
      confirmMessage = `ATENCIÓN: Este lote aún tiene ${stockNumber} unidades. Si lo archivas, se registrará como MERMA (pérdida). El stock pasará a 0 y perderás el valor invertido. ¿Proceder?`;
      actionType = 'Merma';
    } else if (hasNegativeStock) {
      confirmMessage = `ATENCIÓN: Este lote tiene un descuadre de ${stockNumber} unidades (Stock Negativo). Al archivarlo, se ajustará a 0 para corregir el error contable sin afectar el historial de compras. ¿Proceder?`;
      actionType = 'Corrección de Descuadre';
    }

    let archivePersisted = false;
    try {
      const userNote = await showInputPromptModal({
        title: 'Archivar lote',
        message: `${confirmMessage}\n\nOpcional: puedes escribir una nota o motivo para archivar este lote.`,
        placeholder: 'Motivo o nota opcional',
        confirmButtonText: 'Archivar lote',
        cancelButtonText: 'Cancelar',
        required: false
      });

      if (userNote === null || context !== inventoryContext() || selectedProductIdRef.current !== selectedProductId) return false;
      const current = findCurrentBatch(archiveBatch);
      if (!current || staleBatchRequestVersionByProductRef.current.has(String(selectedProductId))
        || hasBatchChangedSinceSnapshot(archiveBatch, current)) {
        showMessageModal(BATCH_EDIT_CONFLICT_MESSAGE);
        return false;
      }

      const finalNote = userNote.trim() ? ` - Nota del usuario: ${userNote.trim()}` : '';
      const archivedBatch = {
        ...archiveBatch,
        stock: 0,
        isActive: false,
        isArchived: true,
        status: 'archived',
        deletedAt: new Date().toISOString(),
        notes: (hasStock || hasNegativeStock)
          ? `[${actionType.toUpperCase()} - ${new Date().toLocaleDateString()}] Stock original antes de archivar: ${stockNumber}. ${archiveBatch.notes || ''}${finalNote}`
          : `${archiveBatch.notes || ''}${finalNote}`
      };

      const archiveResult = await productRepository.deleteBatch(archivedBatch);
      if (!archiveResult?.success) {
        throw archiveResult?.error || new Error(archiveResult?.message || 'No se pudo archivar el lote.');
      }
      archivePersisted = true;
      markBatchSnapshotStale(selectedProductId);

      let inventoryAdjustmentError = null;
      if (stockNumber !== 0 && !archiveResult.archivedLocalOnly) {
        const valueDifference = -(stockNumber * Number(archiveBatch.cost || 0));
        if (valueDifference !== 0) {
          try {
            await adjustInventoryValue(valueDifference);
          } catch (error) {
            inventoryAdjustmentError = error;
            Logger.error('No se pudo confirmar el ajuste de valor después de archivar el lote:', error);
          }
        }
      }

      const refreshStatus = await refreshAfterMutation();
      if (refreshStatus === 'superseded') return { success: true, refreshStatus, inventoryAdjustmentFailed: Boolean(inventoryAdjustmentError) };
      if (inventoryAdjustmentError) {
        showMessageModal('El lote quedó archivado, pero no se pudo confirmar el ajuste de valor de inventario. No repitas el archivo; actualiza la lista y revisa el resumen.');
      } else {
        const completionMessage = archiveResult.pending
          ? 'Lote archivado localmente. Se sincronizará al volver internet.'
          : archiveResult.archivedLocalOnly || actionType === 'Normal'
            ? 'Lote archivado correctamente.'
            : actionType === 'Merma'
              ? 'Lote archivado; la merma quedó documentada en el historial.'
              : 'Lote archivado; la corrección del descuadre quedó documentada en el historial.';
        showMessageModal(refreshStatus === 'pending'
          ? 'Lote archivado. Actualización de la vista pendiente. No repitas el archivo.'
          : refreshStatus === 'completed' ? completionMessage
          : `${completionMessage} El lote quedó archivado, pero la pantalla no se pudo actualizar. Pulsa Actualizar; no repitas el archivo.`);
      }
      return { success: true, refreshStatus, refreshFailed: refreshStatus === 'failed', inventoryAdjustmentFailed: Boolean(inventoryAdjustmentError) };
    } catch (error) {
      Logger.error(error);
      if (archivePersisted) {
        showMessageModal('El lote ya quedó archivado. Falló una actualización posterior; no repitas el archivo y consulta la lista con Actualizar.');
        return { success: true, refreshFailed: true };
      }
      showMessageModal(`Error: ${error.message}`);
      return false;
    } finally {
      archiveInFlightRef.current = false;
      setArchivingBatchId(null);
    }
  }, [adjustInventoryValue, context, findCurrentBatch, markBatchSnapshotStale, refreshAfterMutation, selectedProductId, summaryReady]);

  return {
    isModalOpen,
    batchToEdit,
    selectedProduct: resolvedSelectedProduct,
    searchTerm,
    showSuggestions,
    filteredProducts,
    searchStatus,
    updateSearchTerm,
    retrySearch,
    selectedProductLoadState,
    retrySelectedProductHydration,
    productBatches,
    totalStock,
    totalAvailableStock: summaryReady ? batchSummary.totalAvailableStock : 0,
    totalCommittedStock: summaryReady ? batchSummary.totalCommittedStock : 0,
    inventoryValue,
    hasBatchSummary: summaryReady,
    batchLoadError,
    catalogPending: catalogReadStatus === 'pending',
    isLoadingBatches,
    isLoadingInitial,
    isLoadingNextPage,
    isRefreshing,
    nextCursor,
    hasMore,
    loadedCount: productBatches.length,
    totalCount: summaryReady ? batchSummary.totalRecords : 0,
    activeCount: summaryReady ? batchSummary.activeRecords : 0,
    archivedCount: summaryReady ? batchSummary.archivedRecords : 0,
    pendingVerificationRecords: summaryReady ? batchSummary.pendingVerificationRecords : 0,
    isBatchSnapshotStale,
    archivingBatchId,
    isArchiving: Boolean(archivingBatchId),
    requestVersion: requestVersionRef.current,
    setShowSuggestions,
    setBatchToEdit,
    handleSelectProduct,
    handleSaveBatch,
    handleEditBatch,
    handleDeleteBatch,
    openNewBatchModal,
    closeModal,
    refreshBatches,
    loadMoreBatches
  };
}
