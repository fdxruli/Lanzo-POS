import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { LayoutGrid, List, Search, ChevronDown, Tag } from 'lucide-react';
import {
  getPublicProductStockLabel,
  isPublicProductAvailable
} from '../../../services/ecommerce/ecommercePublicProductRules';
import PublicProductCard from './PublicProductCard';
import PublicProductDetailModal from './PublicProductDetailModal';
import PublicStoreState from './PublicStoreState';

const PublicProductConfigurationModal = lazy(() => import('./PublicProductConfigurationModal'));

const normalizeCatalogRevision = (value) => {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
};

const requiresPublicConfiguration = (product) => (
  product?.configuration?.requiresConfiguration === true
  || product?.configuration?.hasVariants === true
  || product?.configuration?.hasOptionGroups === true
);

function PublicCatalog({
  slug = '',
  storeId = '',
  products,
  filteredProducts,
  categories,
  searchTerm,
  selectedCategory,
  onSearchChange,
  onCategoryChange,
  onAdd,
  isLoading,
  error,
  onRetry,
  hasMore,
  onLoadMore,
  isLoadingMore,
  catalogRevision,
  offline = false,
  maxItemQuantity = 99,
  maxOrderItems = 30,
  cartItems = [],
  canShareProducts = false,
  storeName = '',
  selectedProductId = '',
  onCloseSharedProduct,
  interactive = true,
  showSearch = true,
  showCategories = true,
  initialViewMode = 'grid'
}) {
  const resolvedCatalogRevision = normalizeCatalogRevision(catalogRevision);
  const resolvedOffline = offline === true;
  const resolvedMaxItemQuantity = Math.max(1, Math.floor(Number(maxItemQuantity) || 99));
  const storeIdentity = `${String(storeId).trim().toLowerCase()}:${String(slug).trim().toLowerCase()}`;
  const [configurationTarget, setConfigurationTarget] = useState(null);
  const [detailTarget, setDetailTarget] = useState(null);
  const [initialLine, setInitialLine] = useState(null);
  const [viewMode, setViewMode] = useState(initialViewMode === 'list' ? 'list' : 'grid');

  useEffect(() => {
    setViewMode(initialViewMode === 'list' ? 'list' : 'grid');
  }, [initialViewMode]);

  const productMap = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products]
  );

  const hasSharedProductSelection = interactive && Boolean(selectedProductId);
  const sharedProduct = hasSharedProductSelection
    ? productMap.get(selectedProductId) || null
    : null;
  const sharedProductIsAvailable = sharedProduct?.sharingAvailable === true;
  const sharedConfigurationProduct = sharedProductIsAvailable && requiresPublicConfiguration(sharedProduct)
    ? sharedProduct
    : null;
  const sharedDetailProduct = sharedProductIsAvailable && !requiresPublicConfiguration(sharedProduct)
    ? sharedProduct
    : null;
  const configurationIsCurrent = configurationTarget?.storeIdentity === storeIdentity;
  const detailIsCurrent = detailTarget?.storeIdentity === storeIdentity;
  const localConfigurationProduct = configurationIsCurrent
    ? productMap.get(configurationTarget.productId) || null
    : null;
  const localDetailProduct = detailIsCurrent
    ? productMap.get(detailTarget.productId) || null
    : null;
  const configurationProduct = hasSharedProductSelection
    ? sharedConfigurationProduct
    : localConfigurationProduct;
  const detailProduct = hasSharedProductSelection
    ? sharedDetailProduct
    : localDetailProduct;
  const configurationModalTarget = sharedConfigurationProduct
    ? { productId: sharedConfigurationProduct.id, returnFocusElement: null }
    : configurationTarget;
  const detailModalTarget = sharedDetailProduct
    ? { productId: sharedDetailProduct.id, returnFocusElement: null }
    : detailTarget;

  useEffect(() => {
    if (!hasSharedProductSelection) return;
    setConfigurationTarget(null);
    setDetailTarget(null);
    setInitialLine(null);
  }, [hasSharedProductSelection, selectedProductId]);

  useEffect(() => {
    const handleEdit = (event) => {
      if (!interactive) return;
      const line = event.detail;
      const product = productMap.get(line?.productId);
      if (!line?.lineKey || !product || !requiresPublicConfiguration(product)) return;
      setDetailTarget(null);
      setInitialLine(line);
      setConfigurationTarget({ productId: product.id, storeIdentity, returnFocusElement: null });
    };
    window.addEventListener('lanzo:ecommerce:edit-configured-line', handleEdit);
    return () => window.removeEventListener('lanzo:ecommerce:edit-configured-line', handleEdit);
  }, [interactive, productMap, storeIdentity]);

  useEffect(() => {
    const closeTransientOverlays = () => {
      setConfigurationTarget(null);
      setDetailTarget(null);
      setInitialLine(null);
    };
    window.addEventListener(
      'lanzo:public-store-close-transient-overlays',
      closeTransientOverlays
    );
    return () => window.removeEventListener(
      'lanzo:public-store-close-transient-overlays',
      closeTransientOverlays
    );
  }, []);

  useEffect(() => {
    setConfigurationTarget(null);
    setDetailTarget(null);
    setInitialLine(null);
  }, [storeIdentity]);

  useEffect(() => {
    if (configurationTarget?.storeIdentity !== storeIdentity) return;
    if (!configurationProduct || !requiresPublicConfiguration(configurationProduct)) {
      setConfigurationTarget(null);
      setInitialLine(null);
    }
  }, [configurationProduct, configurationTarget?.storeIdentity, storeIdentity]);

  useEffect(() => {
    if (detailTarget?.storeIdentity !== storeIdentity) return;
    if (!detailProduct || requiresPublicConfiguration(detailProduct)) setDetailTarget(null);
  }, [detailProduct, detailTarget?.storeIdentity, storeIdentity]);

  const openConfiguration = (product, event = null) => {
    if (!interactive) return;
    setDetailTarget(null);
    setInitialLine(null);
    setConfigurationTarget({
      productId: product.id,
      storeIdentity,
      returnFocusElement: event?.currentTarget || null
    });
  };

  const handleOpenProduct = (product, event) => {
    if (!interactive) return;
    if (requiresPublicConfiguration(product)) {
      openConfiguration(product, event);
      return;
    }
    setConfigurationTarget(null);
    setInitialLine(null);
    setDetailTarget({
      productId: product.id,
      storeIdentity,
      returnFocusElement: event?.currentTarget || null
    });
  };

  const handleProductAction = (product, event) => {
    if (!interactive) return;
    if (requiresPublicConfiguration(product)) {
      openConfiguration(product, event);
      return;
    }
    onAdd(product);
  };

  const closeConfiguration = () => {
    const wasSharedProduct = configurationProduct?.id === selectedProductId && Boolean(selectedProductId);
    if (wasSharedProduct) {
      onCloseSharedProduct?.();
      return;
    }
    setConfigurationTarget(null);
    setInitialLine(null);
  };

  const closeDetail = () => {
    const wasSharedProduct = detailProduct?.id === selectedProductId && Boolean(selectedProductId);
    if (wasSharedProduct) {
      onCloseSharedProduct?.();
      return;
    }
    setDetailTarget(null);
  };

  if (isLoading) {
    return (
      <PublicStoreState
        type="loading"
        title="Cargando productos..."
        description="Estamos preparando el catálogo."
        compact
      />
    );
  }

  if (error) {
    return (
      <PublicStoreState
        type="error"
        title="No se pudo cargar el catálogo"
        description="Revisa tu conexión e intenta nuevamente."
        actionLabel="Reintentar"
        onAction={onRetry}
        compact
      />
    );
  }

  if (products.length === 0) {
    return (
      <PublicStoreState
        type="empty"
        title="Este negocio todavía no ha publicado productos"
        description="Vuelve a revisar más tarde."
        compact
      />
    );
  }

  return (
    <>
      <section
        className={`public-catalog public-catalog--view-${viewMode}${showCategories ? ' public-catalog--with-categories' : ''}${showSearch ? ' public-catalog--with-search' : ''} `}
        aria-labelledby="public-catalog-title"
        data-catalog-view={viewMode}
      >
        {showCategories ? (
          <div className="public-catalog__navigation">
            <div className="public-catalog__category-heading">
              <span><LayoutGrid aria-hidden="true" size={19} /> Categorías</span>
              <label className="public-catalog__all-categories">
                <span aria-hidden="true">Ver todas ({categories.length})</span>
                <ChevronDown aria-hidden="true" size={15} />
                <span className="sr-only">Filtrar por categoría</span>
                <select value={selectedCategory} onChange={(event) => onCategoryChange(event.target.value)}>
                  <option value="all">Todos</option>
                  {categories.map((category) => <option key={category} value={category}>{category}</option>)}
                </select>
              </label>
            </div>
            <div className="public-catalog__category-chips" role="group" aria-label="Categorías">
              {['all', ...categories.filter((category) => category !== 'all')].map((category) => (
                <button type="button" key={category}
                  className={selectedCategory === category ? 'is-selected' : ''}
                  aria-pressed={selectedCategory === category}
                  onClick={() => onCategoryChange(category)}>
                  {category === 'all' ? <LayoutGrid aria-hidden="true" size={20} /> : <Tag aria-hidden="true" size={20} />}
                  <span>{category === 'all' ? 'Todos' : category}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {showSearch ? (
          <div className="public-catalog__tools">
            <label className="public-catalog__search">
              <Search aria-hidden="true" size={20} />
              <span className="sr-only">Buscar productos</span>
              <input type="search" value={searchTerm}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder="Buscar productos" />
            </label>
          </div>
        ) : null}

        <div className="public-catalog__results">
        <div className="public-catalog__heading">
          <div>
            <p className="public-store-section-kicker">Catálogo</p>
            <h2 id="public-catalog-title">Elige tus productos</h2>
            <span>{products.length} producto{products.length === 1 ? '' : 's'}</span>
          </div>
          <div
            className="public-catalog__view-toggle"
            role="group"
            aria-label="Vista de productos"
          >
            <button
              type="button"
              aria-label="Cuadrícula"
              aria-pressed={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
            >
              <LayoutGrid aria-hidden="true" size={17} />
              <span>Cuadrícula</span>
            </button>
            <button
              type="button"
              aria-label="Lista"
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewMode('list')}
            >
              <List aria-hidden="true" size={18} />
              <span>Lista</span>
            </button>
          </div>
        </div>

        {filteredProducts.length === 0 ? (
          <PublicStoreState
            type="noResults"
            title="No encontramos productos con esa búsqueda"
            description="Prueba con otro nombre o categoría."
            compact
          />
        ) : (
          <div className="public-catalog__grid">
            {filteredProducts.map((product) => (
              <PublicProductCard
                key={product.id}
                product={product}
                isConfigurable={requiresPublicConfiguration(product)}
                isAvailable={isPublicProductAvailable(product)}
                stockLabel={getPublicProductStockLabel(product)}
                onPrimaryAction={handleProductAction}
                onOpenProduct={handleOpenProduct}
                slug={slug}
                storeName={storeName}
                canShareProducts={canShareProducts && product.sharingAvailable === true}
              />
            ))}
          </div>
        )}

        {hasMore ? (
          <div className="public-catalog__load-more">
            <button
              type="button"
              className="ui-button ui-button--secondary"
              onClick={onLoadMore}
              disabled={isLoadingMore}
            >
              {isLoadingMore ? 'Cargando...' : 'Cargar más'}
            </button>
          </div>
        ) : null}
        </div>
      </section>

      {interactive && configurationProduct ? (
        <Suspense fallback={null}>
          <PublicProductConfigurationModal
            isOpen
            slug={slug}
            key={`${storeIdentity}:${configurationProduct.id}`}
            product={configurationProduct}
            catalogRevision={resolvedCatalogRevision}
            offline={resolvedOffline}
            initialLine={initialLine}
            maxItemQuantity={resolvedMaxItemQuantity}
            returnFocusElement={configurationModalTarget?.returnFocusElement || null}
            canShareProducts={canShareProducts && configurationProduct.sharingAvailable === true}
            storeName={storeName}
            onClose={closeConfiguration}
            onAdd={onAdd}
          />
        </Suspense>
      ) : null}
      {interactive && detailProduct ? (
        <PublicProductDetailModal
          key={`${storeIdentity}:${detailProduct.id}`}
          product={detailProduct}
          maxItemQuantity={resolvedMaxItemQuantity}
          maxOrderItems={maxOrderItems}
          cartItems={cartItems}
          returnFocusElement={detailModalTarget?.returnFocusElement || null}
          canShareProducts={canShareProducts && detailProduct.sharingAvailable === true}
          slug={slug}
          storeName={storeName}
          onAdd={onAdd}
          onClose={closeDetail}
        />
      ) : null}
    </>
  );
}

export default PublicCatalog;
