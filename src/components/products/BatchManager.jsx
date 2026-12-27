import { useCallback, useMemo } from 'react';
import { ArrowLeft, Layers3 } from 'lucide-react';
import { useInventoryCatalogStore } from '../../store/useInventoryCatalogStore';
import { useFeatureConfig } from '../../hooks/useFeatureConfig';
import BatchProductSearch from './batch/BatchProductSearch';
import BatchProductDirectory from './batch/BatchProductDirectory';
import BatchTable from './batch/BatchTable';
import BatchFormModal from './batch/BatchFormModal';
import { useBatchManagerController } from './batch/hooks/useBatchManagerController';
import {
  resolveBatchRubroGroup,
  resolveFeatureRubroContext,
  UNKNOWN_PRODUCT_RUBRO
} from './batch/utils/resolveBatchRubroGroup';
import './BatchManager.css';

export default function BatchManager({ selectedProductId, onProductSelect }) {
  const menu = useInventoryCatalogStore((state) => state.menu);
  const refreshData = useInventoryCatalogStore((state) => state.reconcileProductById);

  const selectedProductFromMenu = useMemo(
    () => menu.find((product) => product.id === selectedProductId),
    [menu, selectedProductId]
  );

  const controller = useBatchManagerController({
    selectedProduct: selectedProductFromMenu,
    selectedProductId,
    onProductSelect,
    refreshData
  });
  const selectedProduct = controller.selectedProduct;
  const { updateSearchTerm, setShowSuggestions } = controller;

  const resolvedProductRubro = resolveFeatureRubroContext(selectedProduct);
  const specificRubro = resolvedProductRubro || UNKNOWN_PRODUCT_RUBRO;
  const rubroGroup = resolveBatchRubroGroup(selectedProduct);
  const features = useFeatureConfig(specificRubro);
  const clearSelection = useCallback(() => {
    updateSearchTerm('');
    setShowSuggestions(false);
    onProductSelect(null);
  }, [onProductSelect, setShowSuggestions, updateSearchTerm]);

  return (
    <div className="batch-manager-container">
      <header className="batch-manager-header">
        <div className="batch-manager-title">
          <Layers3 size={24} aria-hidden="true" />
          <div>
            <h2>Lotes y variantes</h2>
            <p>Consulta y administra ingresos de inventario por producto.</p>
          </div>
        </div>
      </header>

      <div className="batch-manager-search">
        <label className="form-label" htmlFor="batch-product-search">Buscar producto</label>
        <BatchProductSearch
          inputId="batch-product-search"
          searchTerm={controller.searchTerm}
          onSearchTermChange={controller.updateSearchTerm}
          onClearSelection={clearSelection}
          showSuggestions={controller.showSuggestions}
          onSetShowSuggestions={controller.setShowSuggestions}
          filteredProducts={controller.filteredProducts}
          onSelectProduct={controller.handleSelectProduct}
          searchStatus={controller.searchStatus}
          onRetrySearch={controller.retrySearch}
        />
        <small>Puedes buscar cualquier producto, aunque aún no tenga lotes.</small>
      </div>

      {!selectedProductId && (
        <BatchProductDirectory onSelectProduct={controller.handleSelectProduct} />
      )}

      {selectedProductId && !selectedProduct && controller.selectedProductLoadState === 'loading' && (
        <p className="batch-state-message" role="status">Cargando los datos del producto seleccionado…</p>
      )}

      {selectedProductId && !selectedProduct && ['error', 'not-found'].includes(controller.selectedProductLoadState) && (
        <div className="batch-query-error" role="alert">
          <div>
            <strong>{controller.selectedProductLoadState === 'error' ? 'No se pudo cargar el producto' : 'El producto ya no está disponible en este catálogo'}</strong>
            <p>{controller.selectedProductLoadState === 'error'
              ? 'No se mostrarán existencias ni un historial vacío mientras falle la consulta.'
              : 'Vuelve al directorio y busca un producto disponible en el dispositivo.'}</p>
          </div>
          {controller.selectedProductLoadState === 'error' && (
            <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={controller.retrySelectedProductHydration}>
              Reintentar
            </button>
          )}
          <button type="button" className="ui-button ui-button--ghost ui-button--sm" onClick={clearSelection}>
            Ver otros productos
          </button>
        </div>
      )}

      {selectedProduct && (
        <section className="batch-selected-product" aria-label={`Lotes de ${selectedProduct.name}`}>
          <button type="button" className="batch-back-button" onClick={clearSelection}>
            <ArrowLeft size={17} aria-hidden="true" /> Ver otros productos
          </button>
          <div className="batch-selected-heading">
            <h3>{selectedProduct.name}</h3>
            <div className="batch-selected-meta">
              {selectedProduct.sku && <span>SKU {selectedProduct.sku}</span>}
              {selectedProduct.code && selectedProduct.code !== selectedProduct.sku && <span>Código {selectedProduct.code}</span>}
            </div>
            <p>Existencias, historial y movimientos de sus lotes.</p>
          </div>
          {controller.catalogPending && <p role="status">
            Actualización del catálogo pendiente. Usa Actualizar para volver a consultar sin repetir la operación.
          </p>}
          <BatchTable
            product={selectedProduct}
            features={features}
            productBatches={controller.productBatches}
            totalStock={controller.totalStock}
            totalAvailableStock={controller.totalAvailableStock}
            totalCommittedStock={controller.totalCommittedStock}
            inventoryValue={controller.inventoryValue}
            hasBatchSummary={controller.hasBatchSummary}
            batchLoadError={controller.batchLoadError}
            isBatchSnapshotStale={controller.isBatchSnapshotStale}
            isLoadingBatches={controller.isLoadingBatches}
            isLoadingInitial={controller.isLoadingInitial}
            isLoadingNextPage={controller.isLoadingNextPage}
            isRefreshing={controller.isRefreshing}
            loadedCount={controller.loadedCount}
            totalCount={controller.totalCount}
            activeCount={controller.activeCount}
            archivedCount={controller.archivedCount}
            pendingVerificationRecords={controller.pendingVerificationRecords}
            hasMore={controller.hasMore}
            onRefresh={controller.refreshBatches}
            onLoadMore={controller.loadMoreBatches}
            onOpenNew={controller.openNewBatchModal}
            onEditBatch={controller.handleEditBatch}
            onDeleteBatch={controller.handleDeleteBatch}
            isArchiving={controller.isArchiving}
            archivingBatchId={controller.archivingBatchId}
          />
        </section>
      )}

      {controller.isModalOpen && selectedProduct && (
        <BatchFormModal
          product={selectedProduct}
          batchToEdit={controller.batchToEdit}
          onClose={controller.closeModal}
          onSave={controller.handleSaveBatch}
          features={features}
          menu={menu}
          rubroGroup={rubroGroup}
        />
      )}
    </div>
  );
}
