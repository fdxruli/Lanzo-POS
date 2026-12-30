// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({
  app: null,
  actorAccess: null,
  realProductForm: false,
  features: { hasRecipes: false, hasVariants: false },
  readiness: { ready: true, runtime: { opaqueId: 'tenant-test', generation: 1 } },
  catalog: null,
  stats: null,
  repository: {
    saveCategory: vi.fn(),
    saveProduct: vi.fn(),
    confirmLocalCategoryInCloud: vi.fn(),
    deleteCategory: vi.fn(),
    getCategoryProductCounts: vi.fn(),
    getProductById: vi.fn(),
    toggleProductStatus: vi.fn()
  },
  broadcastDBChange: vi.fn(),
  showMessageModal: vi.fn(),
  showConfirmModal: vi.fn()
}));

vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(shared.app)
}));
vi.mock('../../services/db/tenantRuntimeRouter', async (importOriginal) => ({
  ...await importOriginal(),
  getTenantRuntimeReadiness: () => shared.readiness
}));
vi.mock('../../services/auth/useActorAccess', () => ({
  useActorAccess: () => shared.actorAccess
}));
vi.mock('../../store/useInventoryCatalogStore', () => ({
  useInventoryCatalogStore: Object.assign((selector) => selector(shared.catalog), { getState: () => shared.catalog })
}));
vi.mock('../../store/useStatsStore', () => ({
  useStatsStore: (selector) => selector(shared.stats)
}));
vi.mock('../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => shared.features
}));
vi.mock('../../hooks/useNavigationGuard', () => ({
  useNavigationGuard: () => ({ runWithoutBlocking: (callback) => callback() })
}));
vi.mock('../../hooks/useBotScreenContext', () => ({
  usePublishBotScreen: vi.fn()
}));
vi.mock('../../services/products/productRepository', () => ({
  productRepository: shared.repository
}));
vi.mock('../../services/products/productImageMigrationService', () => ({
  migrateLegacyProductImages: vi.fn(async () => ({ failed: 0, hasMore: false, migrated: 0, missingLocalBlob: 0 })),
  prepareProductImageForCloud: vi.fn(async ({ productData }) => ({
    productPayload: productData,
    requiresReselection: false
  }))
}));
vi.mock('../../services/products/productCatalogEvents', () => ({
  broadcastDBChange: shared.broadcastDBChange
}));
vi.mock('../../services/utils', () => ({
  showConfirmModal: shared.showConfirmModal,
  showMessageModal: shared.showMessageModal,
  generateID: vi.fn(() => 'product-new'),
  compressImage: vi.fn(async (file) => file)
}));
vi.mock('../../services/db/products', async (importOriginal) => ({
  ...await importOriginal(),
  findLocalBarcodeConflicts: vi.fn(async () => [])
}));
vi.mock('../../services/database', () => ({
  queryBatchesByProductIdAndActive: vi.fn(async () => []),
  searchProductsInDB: vi.fn(async () => []),
  queryBatchesByProductIdsAndActive: vi.fn(async () => [])
}));
vi.mock('../../hooks/usePharmacyLaboratoryCatalog', () => ({
  default: () => ({ rows: [], loading: false, error: false, identity: 'test-tenant', refresh: vi.fn() })
}));
vi.mock('../../components/products/form-v2/ProductFormV2', async (importOriginal) => {
  const React = await import('react');
  const actual = await importOriginal();
  return {
    default: function MockProductFormV2(props) {
      if (shared.realProductForm) return React.createElement(actual.default, props);
      const { productToEdit, initialDraftValues, onOpenCategoryManager, onSave, onCancel, onDirtyChange } = props;
      const [categoryId, setCategoryId] = React.useState(initialDraftValues?.categoryId || productToEdit?.categoryId || '');
      const [productName, setProductName] = React.useState(initialDraftValues?.name || productToEdit?.name || '');
      const [description, setDescription] = React.useState(initialDraftValues?.description || productToEdit?.description || '');

      const changeField = (field, value) => {
        const next = {
          id: productToEdit?.id || 'product-new',
          name: field === 'name' ? value : productName,
          description: field === 'description' ? value : description,
          categoryId: field === 'categoryId' ? value : categoryId
        };
        if (field === 'name') setProductName(value);
        if (field === 'description') setDescription(value);
        if (field === 'categoryId') setCategoryId(value);
        onDirtyChange?.(true, next);
      };

      return (
        <div>
          <h2>{productToEdit?.id ? 'Editar producto' : 'Nuevo producto'}</h2>
          <label>
            Nombre del producto
            <input aria-label="Nombre del producto" value={productName} onChange={(event) => changeField('name', event.target.value)} />
          </label>
          <label>
            Categoría del producto
            <select aria-label="Categoría del producto" value={categoryId} onChange={(event) => changeField('categoryId', event.target.value)}>
              <option value="">Sin categoría</option>
              <option value="category-a">QA Categoría A</option>
              <option value="category-b">Categoría B</option>
              <option value="category-b-created">QA Categoría B</option>
            </select>
          </label>
          <label>
            Descripción del producto
            <input aria-label="Descripción del producto" value={description} onChange={(event) => changeField('description', event.target.value)} />
          </label>
          <button type="button" onClick={() => onSave({
            id: productToEdit?.id || 'product-new',
            name: productName,
            ...(productToEdit?.productType ? { productType: productToEdit.productType } : {}),
            description,
            categoryId: categoryId || productToEdit?.categoryId || ''
          }, productToEdit || null)}>
            Guardar producto
          </button>
          <button type="button" onClick={() => onSave({ id: productToEdit?.id || 'product-new', name: productName }, productToEdit || null, { intent: 'save_and_add_another' })}>Guardar y agregar otro</button>
          <button type="button" onClick={() => onOpenCategoryManager((category) => setCategoryId(category.id))}>
            Administrar categorías del producto
          </button>
          <button type="button" onClick={onCancel}>Cancelar</button>
        </div>
      );
    }
  };
});
vi.mock('../../components/products/IngredientManager', () => ({
  default: function MockIngredientManager({ onCreateIngredient }) {
    return <button type="button" onClick={onCreateIngredient}>Crear insumo</button>;
  }
}));
vi.mock('../../components/products/ProductList', () => ({
  default: function MockProductList({ onEdit, onToggleStatus, canManageProducts, products = [], reviewOnly = false, historicalCostReview = false }) {
    return (
      <div>
        {products.map((product) => (
          <div key={product.id}>
            <span data-testid="listed-product">{product.name}</span>
            {shared.realProductForm && <button type="button" onClick={() => onEdit(product)}>Editar registro {product.name}</button>}
            {!reviewOnly && canManageProducts && (
              <button type="button" onClick={() => onToggleStatus(product)}>
                {product.isActive === false ? 'Activar' : 'Desactivar'} {product.name}
              </button>
            )}
          </div>
        ))}
        {reviewOnly && <span data-testid="product-review-mode">{historicalCostReview ? 'Costo histórico' : 'Solo lectura'}</span>}
        {!reviewOnly && (
          <>
            <button type="button" onClick={() => onEdit({ id: 'product-b', name: 'Producto B' })}>Editar producto B</button>
            <button type="button" onClick={() => onEdit({
              id: 'soap-qa', name: 'Jabón QA', description: 'Descripción anterior', categoryId: 'hygiene-qa'
            })}>Editar Jabón QA</button>
          </>
        )}
      </div>
    );
  }
}));

import ProductsPage from '../ProductsPage';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import {
  clearProductFormDraft,
  createProductFormDraftScope,
  readProductFormDraft
} from '../../services/products/productFormDraftCache';

const PRO_LICENSE = {
  license_key: 'test-pro-license',
  features: { cloud_pos_sync: true, cloud_products_sync: true }
};

const makeCategory = (overrides = {}) => ({
  id: 'category-1',
  name: 'Bebidas',
  color: '#123abc',
  sortOrder: 3,
  serverVersion: 4,
  ...overrides
});

const renderPage = (initialEntry = '/productos?tab=categories') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <ProductsPage />
  </MemoryRouter>
);

const setReviewActor = (permissions = ['products', 'inventory'], overrides = {}) => {
  shared.app.licenseDetails = { ...PRO_LICENSE, license_key: 'license-a' };
  const runtimeSnapshot = {
    actorKey: 'admin:admin-a',
    sessionId: 'session-a',
    tenant: { opaqueId: 'tenant-a' },
    ...overrides
  };
  shared.actorAccess = {
    runtimeSnapshot,
    canAccessPermission: (permission) => permissions.includes(permission)
  };
  return JSON.stringify(['tenant-a', 'admin:admin-a', 'session-a']);
};

const reviewLocation = ({ contextToken, recordReference = { kind: 'product', id: 'product-real-1' }, productName = 'Producto real' } = {}) => ({
  pathname: '/productos',
  search: '?tab=list',
  state: {
    liaProductReview: {
      contextToken,
      recordReference,
      productName,
      costReview: true,
      resumeSnapshot: { version: 1, kind: 'analysis', question: '¿Mi negocio es rentable?' }
    }
  }
});

const createDeferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

const beginCreate = async (name) => {
  await screen.findByRole('heading', { name: 'Nueva categoría' });
  fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
};

describe('ProductsPage category save flow', () => {
  beforeEach(() => {
    shared.realProductForm = false;
    shared.features = { hasRecipes: false, hasVariants: false };
    shared.readiness = { ready: true, runtime: { opaqueId: 'tenant-test', generation: 1 } };
    shared.app = {
      companyProfile: { business_type: [] },
      licenseDetails: null,
      initializeApp: vi.fn().mockResolvedValue({ status: 'ready' }),
      canAccess: vi.fn(() => true)
    };
    shared.actorAccess = {
      canAccessPermission: (permission) => shared.app?.canAccess(permission) ?? false
    };
    shared.catalog = {
      categories: [makeCategory()],
      menu: [],
      filters: { productType: 'sellable', categoryId: null },
      setFilters: vi.fn(),
      loadInitialProducts: vi.fn().mockResolvedValue(undefined),
      refreshCategories: vi.fn().mockResolvedValue(undefined),
      catalogReadEpoch: 0,
      requestVersion: 0,
      refreshCurrentPages: vi.fn().mockImplementation(async () => {
        shared.catalog.catalogReadEpoch += 1;
        shared.catalog.requestVersion += 1;
        shared.catalog.catalogReadEvidence = { epoch: shared.catalog.catalogReadEpoch, productId: null, runtime: 'tenant-test:1', actorGeneration: actorRuntimeController.getState().generation, requestVersion: shared.catalog.requestVersion };
        return { status: 'completed' };
      })
    };
    shared.stats = { adjustInventoryValue: vi.fn() };
    shared.repository.saveCategory.mockReset();
    shared.repository.saveProduct.mockReset();
    shared.repository.confirmLocalCategoryInCloud.mockReset();
    shared.repository.deleteCategory.mockReset().mockResolvedValue({ success: true });
    shared.repository.getCategoryProductCounts.mockReset().mockResolvedValue({ source: 'local', complete: false, counts: {} });
    shared.repository.getProductById.mockReset();
    shared.repository.toggleProductStatus.mockReset();
    shared.broadcastDBChange.mockReset();
    shared.showMessageModal.mockReset();
    shared.showConfirmModal.mockReset().mockResolvedValue(true);
  });

  afterEach(() => cleanup());

  it('opens the exact product by its stable id in read-only review mode and distinguishes historical cost', async () => {
    const contextToken = setReviewActor();
    shared.repository.getProductById.mockResolvedValueOnce({
      id: 'product-real-1', name: 'Producto real', cost: 42, isActive: true
    });
    renderPage(reviewLocation({ contextToken }));

    expect(await screen.findByTestId('listed-product')).toHaveTextContent('Producto real');
    expect(screen.getByTestId('product-review-mode')).toHaveTextContent('Costo histórico');
    expect(screen.getByRole('heading', { name: 'Producto real' })).toBeInTheDocument();
    expect(screen.getByText(/costo registrado actualmente en Productos puede ser distinto/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Editar producto B' })).not.toBeInTheDocument();
    expect(shared.repository.getProductById).toHaveBeenCalledTimes(1);
    expect(shared.repository.getProductById).toHaveBeenCalledWith('product-real-1');
  });

  it('does not show catalog products while the Lía product reference is pending', async () => {
    const contextToken = setReviewActor();
    const pendingProduct = createDeferred();
    shared.catalog.menu = [{ id: 'catalog-fallback', name: 'Producto que no corresponde' }];
    shared.repository.getProductById.mockReturnValueOnce(pendingProduct.promise);

    renderPage(reviewLocation({ contextToken }));

    expect(await screen.findByText(/Abriendo el registro del negocio/)).toBeInTheDocument();
    expect(screen.queryByTestId('listed-product')).not.toBeInTheDocument();

    await act(async () => pendingProduct.resolve({
      id: 'product-real-1', name: 'Producto real', cost: 42, isActive: true
    }));
    expect(await screen.findByTestId('listed-product')).toHaveTextContent('Producto real');
    expect(screen.queryByText('Producto que no corresponde')).not.toBeInTheDocument();
  });

  it('does not look up invalid references or disclose a product after business, actor, or session changes', async () => {
    const contextToken = setReviewActor();
    const invalidId = reviewLocation({ contextToken, recordReference: { kind: 'product', id: 'bad\nreference' } });
    renderPage(invalidId);
    expect(await screen.findByText(/referencia del producto no es válida/i)).toBeInTheDocument();
    expect(shared.repository.getProductById).not.toHaveBeenCalled();
    cleanup();

    const changedContexts = [
      { tenant: { opaqueId: 'tenant-b' } },
      { actorKey: 'admin:admin-b' },
      { sessionId: 'session-b' }
    ];
    for (const changedContext of changedContexts) {
      setReviewActor(['products', 'inventory'], changedContext);
      renderPage(reviewLocation({ contextToken }));
      expect(await screen.findByText(/negocio o la sesión cambió/i)).toBeInTheDocument();
      expect(screen.queryByTestId('listed-product')).not.toBeInTheDocument();
      expect(shared.repository.getProductById).not.toHaveBeenCalled();
      cleanup();
    }

    const sameContext = setReviewActor([]);
    renderPage(reviewLocation({ contextToken: sameContext }));
    expect(await screen.findByText(/tu permiso actual no permite revisar este registro/i)).toBeInTheDocument();
    expect(shared.repository.getProductById).not.toHaveBeenCalled();
  });

  it('explains archived and unavailable products without redirecting to another record', async () => {
    const contextToken = setReviewActor();
    shared.repository.getProductById.mockResolvedValueOnce({
      id: 'product-real-1', name: 'Producto archivado', cost: 15, isActive: false
    });
    const archived = reviewLocation({ contextToken, productName: 'Producto real' });
    renderPage(archived);
    expect(await screen.findByText(/está archivado/i)).toBeInTheDocument();
    expect(screen.getByTestId('listed-product')).toHaveTextContent('Producto archivado');
    expect(shared.repository.getProductById).toHaveBeenCalledTimes(1);
    expect(shared.repository.getProductById).toHaveBeenCalledWith('product-real-1');
    cleanup();

    const unavailableContext = setReviewActor();
    shared.repository.getProductById.mockResolvedValueOnce(null);
    renderPage(reviewLocation({ contextToken: unavailableContext }));
    expect(await screen.findByText(/ya no está disponible o fue eliminado/i)).toBeInTheDocument();
    expect(shared.repository.getProductById).toHaveBeenCalledTimes(2);
  });

  it('offers the existing verification recovery and keeps product fields after a tenant preflight block', async () => {
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));

    const description = screen.getByLabelText('Descripción del producto');
    fireEvent.change(description, { target: { value: 'Descripción conservada' } });
    shared.repository.saveProduct.mockResolvedValueOnce({
      success: false,
      code: 'ACTOR_TENANT_NOT_READY',
      phase: 'actor_preflight',
      recoveryAction: 'retry_tenant_verification'
    });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledOnce());
    const [message, , options] = shared.showMessageModal.mock.calls[0];
    expect(message).toMatch(/contexto seguro de este negocio/i);
    expect(options).toMatchObject({ type: 'warning' });
    expect(options.extraButton.text).toBe('Reintentar verificación');
    await act(async () => options.extraButton.action());

    expect(shared.app.initializeApp).toHaveBeenCalledWith({ force: true });
    expect(description).toHaveValue('Descripción conservada');
  });

  it('keeps the save successful and offers a read-only retry when the product list fails', async () => {
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa', inventoryValue: 0 });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.change(screen.getByLabelText('Descripción del producto'), { target: { value: 'Descripción guardada' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('No necesitas guardar el producto nuevamente');
    expect(shared.showMessageModal).toHaveBeenCalledWith('¡Actualizado exitosamente!', null, { type: 'success' });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar lista' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledTimes(2);
  });

  it('preserves a confirmed save when the inventory value adjustment reports a failure', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa', inventoryValue: 5 });
    shared.stats.adjustInventoryValue.mockResolvedValueOnce({ status: 'failed' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
    expect(shared.showMessageModal.mock.calls[0][0]).toMatch(/producto se guardó.*valor de inventario/is);
    expect(shared.showMessageModal.mock.calls[0][0]).not.toMatch(/no pudimos confirmar/i);
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it.each(['exception', 'unconfirmed'])('keeps a product save confirmed when the real stats write is %s', async (failure) => {
    const dbModule = await import('../../services/db/index');
    const saveSpy = vi.spyOn(dbModule, 'saveData');
    if (failure === 'exception') saveSpy.mockRejectedValueOnce(new Error('stats persistence failed'));
    else saveSpy.mockResolvedValueOnce(null);
    const { useStatsStore: realStatsStore } = await vi.importActual('../../store/useStatsStore');
    const stats = realStatsStore.getState().stats;
    const previousValue = stats.inventoryValue;
    stats.inventoryValue = 100;
    shared.stats.adjustInventoryValue = realStatsStore.getState().adjustInventoryValue;
    try {
      shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa', inventoryValue: 5 });
      renderPage('/productos?tab=list');
      fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
      fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
      await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
      expect(saveSpy).toHaveBeenCalledOnce();
      expect(shared.showMessageModal.mock.calls[0][0]).toMatch(/producto se guardó.*valor de inventario/is);
      expect(shared.showMessageModal.mock.calls[0][0]).not.toMatch(/no pudimos confirmar/i);
      expect(realStatsStore.getState().stats.inventoryValue).toBe(100);
      expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
    } finally {
      stats.inventoryValue = previousValue;
      saveSpy.mockRestore();
    }
  });

  it.each([{ status: 'applied' }, { status: 'skipped', reason: 'unknown_base' }])(
    'does not report an adjustment failure for %o', async (adjustment) => {
      shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa', inventoryValue: 5 });
      shared.stats.adjustInventoryValue.mockResolvedValueOnce(adjustment);
      renderPage('/productos?tab=list');
      fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
      fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
      await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
      expect(shared.showMessageModal).toHaveBeenCalledWith('¡Actualizado exitosamente!', null, { type: 'success' });
      expect(shared.stats.adjustInventoryValue).toHaveBeenCalledWith(5, { reportResult: true });
    }
  );

  it('hides a product warning in Ingredients and restores a working retry on return', async () => {
    shared.features.hasRecipes = true;
    shared.catalog.setFilters.mockImplementation((filters) => { shared.catalog.filters = { ...shared.catalog.filters, ...filters }; });
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(await screen.findByRole('button', { name: 'Actualizar lista' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Ingredientes/Insumos' }));
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Actualizar lista' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Productos (Venta)' }));
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    const retry = await screen.findByRole('button', { name: 'Actualizar lista' });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledTimes(2);
  });

  it('scopes an ingredient warning to the ingredient view', async () => {
    shared.features.hasRecipes = true;
    shared.catalog.setFilters.mockImplementation((filters) => { shared.catalog.filters = { ...shared.catalog.filters, ...filters }; });
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'product-new' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Ingredientes/Insumos' }));
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Crear insumo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(await screen.findByRole('button', { name: 'Actualizar lista' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Productos (Venta)' }));
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Actualizar lista' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ingredientes/Insumos' }));
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Actualizar lista' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('clears a warning when reconciliation completes while its tab is hidden', async () => {
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Categorias' }));
    expect(screen.queryByRole('button', { name: 'Actualizar lista' })).not.toBeInTheDocument();
    shared.catalog.requestVersion += 1;
    shared.catalog.catalogReadEvidence = { epoch: 1, productId: 'soap-qa', runtime: 'tenant-test:1', actorGeneration: actorRuntimeController.getState().generation, requestVersion: shared.catalog.requestVersion };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Productos (Venta)' }));
    expect(screen.queryByRole('button', { name: 'Actualizar lista' })).not.toBeInTheDocument();
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('keeps the warning during a failed retry and coalesces repeated clicks', async () => {
    const retry = createDeferred();
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' }).mockReturnValueOnce(retry.promise);
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    const button = await screen.findByRole('button', { name: 'Actualizar lista' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Actualizar lista' })).toBeDisabled();
    await act(async () => retry.resolve({ status: 'failed' }));
    expect(screen.getByRole('alert')).toHaveTextContent('No necesitas guardar');
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('removes the warning only after a later reconciliation for the saved product', async () => {
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    shared.catalog.requestVersion += 1;
    shared.catalog.catalogReadEvidence = { epoch: 0, productId: 'soap-qa', runtime: 'tenant-test:1', actorGeneration: actorRuntimeController.getState().generation, requestVersion: shared.catalog.requestVersion };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    shared.catalog.catalogReadEvidence = { epoch: 1, productId: 'another', runtime: 'tenant-test:1', actorGeneration: actorRuntimeController.getState().generation, requestVersion: shared.catalog.requestVersion };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    shared.catalog.catalogReadEvidence = { epoch: 2, productId: 'soap-qa', runtime: 'tenant-test:1', actorGeneration: actorRuntimeController.getState().generation, requestVersion: shared.catalog.requestVersion };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('reports a category read failure without claiming the product list failed', async () => {
    shared.catalog.refreshCategories.mockRejectedValueOnce(new Error('categories'));
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
    expect(shared.showMessageModal.mock.calls[0][0]).toMatch(/categorías/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows creation success in Free Local without a list warning', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'product-new' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledWith('¡Producto creado exitosamente!', null, { type: 'success' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('keeps an offline save pending instead of claiming Cloud confirmation', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, pending: true, productId: 'product-new', message: 'Guardado localmente; sincronización pendiente.' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
    expect(shared.showMessageModal.mock.calls[0][0]).toMatch(/sincronización pendiente/);
    expect(shared.showMessageModal.mock.calls[0][0]).not.toMatch(/creado exitosamente/);
  });

  it('keeps the form open for save and add another without an obsolete warning', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'product-new' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar y agregar otro' }));
    await waitFor(() => expect(shared.repository.saveProduct).toHaveBeenCalledOnce());
    expect(screen.getByRole('heading', { name: 'Nuevo producto' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    { success: false, code: 'PRODUCT_REJECTED', message: 'Rechazado' },
    { success: false, partial: true, message: 'Aplicado parcialmente' }
  ])('does not claim a rejected or partial save succeeded: %o', async (result) => {
    shared.repository.saveProduct.mockResolvedValueOnce(result);
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.repository.saveProduct).toHaveBeenCalledOnce());
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
    expect(shared.showMessageModal.mock.calls.some(([message]) => /actualizado exitosamente/i.test(message))).toBe(false);
    expect(shared.catalog.refreshCurrentPages).not.toHaveBeenCalled();
  });

  it('shows a pending catalog read as information and allows a later read-only retry', async () => {
    shared.catalog.refreshCurrentPages.mockResolvedValueOnce({ status: 'pending' });
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(await screen.findByRole('status')).toHaveTextContent('actualización de la lista está pendiente');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar lista' }));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('keeps recovery pending when the local runtime closes during a read', async () => {
    const pending = createDeferred();
    shared.catalog.refreshCurrentPages.mockReturnValueOnce(pending.promise);
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledOnce());
    shared.readiness = { ready: false, runtime: null };
    await act(async () => pending.resolve({ status: 'pending' }));
    expect(await screen.findByRole('status')).toHaveTextContent('actualización de la lista está pendiente');
    expect(screen.getByRole('button', { name: 'Actualizar lista' })).toBeDisabled();
    shared.readiness = { ready: true, runtime: { opaqueId: 'tenant-test', generation: 1 } };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar lista' }));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('waits for a concurrent catalog operation before requesting a fresh view', async () => {
    shared.catalog.isRefreshing = true;
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalled());
    expect(shared.catalog.refreshCurrentPages).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    shared.catalog.isRefreshing = false;
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    await waitFor(() => expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not let an older refresh remove the warning for a later save', async () => {
    const oldRefresh = createDeferred();
    shared.catalog.refreshCurrentPages.mockReturnValueOnce(oldRefresh.promise).mockResolvedValueOnce({ status: 'failed' });
    shared.repository.saveProduct.mockResolvedValue({ success: true, productId: 'product-new' });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar y agregar otro' }));
    await waitFor(() => expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar y agregar otro' }));
    await waitFor(() => expect(shared.repository.saveProduct).toHaveBeenCalledTimes(2));
    await act(async () => oldRefresh.resolve({ status: 'completed' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No necesitas guardar');
    expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledTimes(2);
  });

  it('ignores a refresh result after the business context changes', async () => {
    const pending = createDeferred();
    shared.catalog.refreshCurrentPages.mockReturnValueOnce(pending.promise);
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledOnce());
    shared.app.companyProfile = { id: 'another-business', business_type: [] };
    view.rerender(<MemoryRouter initialEntries={['/productos?tab=list']}><ProductsPage /></MemoryRouter>);
    await act(async () => pending.resolve({ status: 'failed' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('applies the confirmed inventory adjustment once if the form unmounts during the save', async () => {
    const pending = createDeferred();
    shared.repository.saveProduct.mockReturnValueOnce(pending.promise);
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.repository.saveProduct).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => pending.resolve({ success: true, productId: 'soap-qa', inventoryValue: 12 }));
    expect(shared.stats.adjustInventoryValue).toHaveBeenCalledOnce();
    expect(shared.stats.adjustInventoryValue).toHaveBeenCalledWith(12, { reportResult: true });
    expect(shared.showMessageModal).not.toHaveBeenCalled();
  });

  it('does not update an unmounted page when a refresh completes', async () => {
    const pending = createDeferred();
    shared.catalog.refreshCurrentPages.mockReturnValueOnce(pending.promise);
    shared.repository.saveProduct.mockResolvedValueOnce({ success: true, productId: 'soap-qa' });
    const view = renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(shared.catalog.refreshCurrentPages).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => pending.resolve({ status: 'failed' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
  });

  it('keeps a confirmed Cloud write pending until verification and catalog refresh, without inventory adjustment', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({
      success: true,
      pending: true,
      cloudConfirmed: true,
      localReconciliationPending: true,
      productId: 'soap-qa',
      inventoryValue: 125,
      message: 'Nube confirmó el producto. No vuelvas a guardar este cambio.'
    });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.refreshCategories.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledOnce());
    expect(shared.stats.adjustInventoryValue).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
    const [, , options] = shared.showMessageModal.mock.calls[0];
    expect(options.extraButton.text).toBe('Verificar y sincronizar catálogo');

    await act(async () => options.extraButton.action());

    expect(shared.app.initializeApp).toHaveBeenCalledWith({ force: true });
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
  });

  it('reports an uncertain Cloud result without claiming the product was not saved or resubmitting', async () => {
    shared.repository.saveProduct.mockResolvedValueOnce({
      success: false,
      code: 'PRODUCT_SYNC_CONFIRMATION_MISSING',
      message: 'Cloud no devolvió confirmación del producto guardado.'
    });
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    const description = screen.getByLabelText('Descripción del producto');
    fireEvent.change(description, { target: { value: 'Borrador con respuesta incierta' } });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledOnce());
    const [message, , options] = shared.showMessageModal.mock.calls[0];
    expect(message).toMatch(/Cloud no confirmó el resultado del guardado/i);
    expect(message).toMatch(/verifica el catálogo antes de volver a guardar/i);
    expect(message).not.toMatch(/el producto no se guardó/i);
    expect(options.type).toBe('warning');
    expect(shared.repository.saveProduct).toHaveBeenCalledOnce();
    expect(description).toHaveValue('Borrador con respuesta incierta');
  });

  it('keeps the product and fields intact when the user chooses to continue editing from Cancelar', async () => {
    shared.showConfirmModal.mockResolvedValueOnce(false);
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    const description = screen.getByLabelText('Descripción del producto');
    fireEvent.change(description, { target: { value: 'Borrador que debe conservarse' } });

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    await waitFor(() => expect(shared.showConfirmModal).toHaveBeenCalledOnce());
    expect(shared.showConfirmModal).toHaveBeenCalledWith(
      expect.stringMatching(/datos no guardados se perderán/i),
      expect.objectContaining({
        confirmButtonText: 'Sí, salir',
        cancelButtonText: 'Continuar editando'
      })
    );
    expect(screen.getByRole('heading', { name: 'Editar producto' })).toBeInTheDocument();
    expect(description).toHaveValue('Borrador que debe conservarse');
  });

  it('clears the edited product and draft only after confirming exit', async () => {
    shared.showConfirmModal.mockResolvedValueOnce(true);
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    fireEvent.change(screen.getByLabelText('Descripción del producto'), { target: { value: 'Descartar este borrador' } });

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Editar Jabón QA' })).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: 'Editar producto' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Agregar Producto' }));

    expect(screen.getByRole('heading', { name: 'Nuevo producto' })).toBeInTheDocument();
    expect(screen.getByLabelText('Nombre del producto')).toHaveValue('');
    expect(screen.getByLabelText('Descripción del producto')).toHaveValue('');
    expect(screen.getByLabelText('Categoría del producto')).toHaveValue('');
  });

  it('opens Categories from the tab using the current actor permission without a false denial', async () => {
    renderPage('/productos');

    fireEvent.click(await screen.findByRole('button', { name: /categorias/i }));

    await screen.findByRole('heading', { name: 'Categorías' });
    expect(shared.showMessageModal).not.toHaveBeenCalledWith(
      'No tienes permiso para gestionar productos.',
      expect.anything(),
      expect.anything()
    );
  });

  it('does not assign a delayed category from product A to product B', async () => {
    const pendingSave = createDeferred();
    shared.repository.saveCategory.mockReturnValueOnce(pendingSave.promise);
    renderPage('/productos?tab=add');

    fireEvent.click(await screen.findByRole('button', { name: 'Administrar categorías del producto' }));
    await screen.findByRole('heading', { name: 'Gestionar categorías' });
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA Categoría A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(shared.repository.saveCategory).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Productos (Venta)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Editar producto B' }));
    const categorySelect = await screen.findByRole('combobox', { name: 'Categoría del producto' });
    fireEvent.change(categorySelect, { target: { value: 'category-b' } });

    fireEvent.click(screen.getByRole('button', { name: 'Administrar categorías del producto' }));
    await screen.findByRole('heading', { name: 'Gestionar categorías' });
    pendingSave.resolve({ id: 'category-a', name: 'QA Categoría A' });
    await waitFor(() => expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'category-created',
      categoryId: 'category-a'
    })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(categorySelect).toHaveValue('category-b');
    expect(screen.getByLabelText('Nombre del producto')).toHaveValue('Producto B');
  });

  it('does not apply an older save after closing and reopening the new-product form with the same React key', async () => {
    const pendingSaveA = createDeferred();
    const pendingSaveB = createDeferred();
    shared.repository.saveCategory
      .mockReturnValueOnce(pendingSaveA.promise)
      .mockReturnValueOnce(pendingSaveB.promise);
    renderPage('/productos?tab=add');

    fireEvent.click(await screen.findByRole('button', { name: 'Administrar categorías del producto' }));
    await screen.findByRole('heading', { name: 'Gestionar categorías' });
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA Categoría A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(shared.repository.saveCategory).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Productos (Venta)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
    const categorySelect = await screen.findByRole('combobox', { name: 'Categoría del producto' });
    expect(categorySelect).toHaveValue('');
    fireEvent.change(categorySelect, { target: { value: 'category-b' } });

    fireEvent.click(screen.getByRole('button', { name: 'Administrar categorías del producto' }));
    await screen.findByRole('heading', { name: 'Gestionar categorías' });
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA Categoría B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(shared.repository.saveCategory).toHaveBeenCalledTimes(2));

    pendingSaveB.resolve({ id: 'category-b-created', name: 'QA Categoría B' });
    await waitFor(() => expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'category-created',
      categoryId: 'category-b-created'
    })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(categorySelect).toHaveValue('category-b-created');

    pendingSaveA.resolve({ id: 'category-a', name: 'QA Categoría A' });
    await waitFor(() => expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'category-created',
      categoryId: 'category-a'
    })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(categorySelect).toHaveValue('category-b-created');
  });

  it('offers authorized category recovery before retrying a categorized description edit', async () => {
    shared.app.licenseDetails = { ...PRO_LICENSE, valid: true };
    shared.repository.saveProduct
      .mockResolvedValueOnce({
        success: false,
        code: 'PRODUCT_CATEGORY_RECOVERY_REQUIRED',
        category: { id: 'hygiene-qa', name: 'Higiene QA' },
        message: 'La categoría local necesita confirmación.'
      })
      .mockResolvedValueOnce({ success: true, productId: 'soap-qa', response: { product: { id: 'soap-qa' } } });
    shared.repository.confirmLocalCategoryInCloud.mockResolvedValueOnce({
      success: true,
      category: { id: 'hygiene-qa', name: 'Higiene QA' }
    });
    renderPage('/productos');

    fireEvent.click(await screen.findByRole('button', { name: 'Editar Jabón QA' }));
    const description = await screen.findByRole('textbox', { name: 'Descripción del producto' });
    fireEvent.change(description, { target: { value: 'Descripción corregida' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(shared.repository.confirmLocalCategoryInCloud).toHaveBeenCalledWith('hygiene-qa'));
    expect(shared.showConfirmModal).toHaveBeenCalledWith(
      expect.stringContaining('confirma esta categoría en la nube'),
      expect.objectContaining({
        title: 'Confirmar categoría local',
        confirmButtonText: 'Confirmar categoría en Nube',
        cancelButtonText: 'Cancelar'
      })
    );
    await waitFor(() => expect(shared.repository.saveProduct).toHaveBeenCalledTimes(2));
    expect(shared.repository.confirmLocalCategoryInCloud.mock.invocationCallOrder[0])
      .toBeLessThan(shared.repository.saveProduct.mock.invocationCallOrder[1]);
    expect(shared.repository.saveProduct.mock.calls[1][0]).toMatchObject({
      id: 'soap-qa', description: 'Descripción corregida', categoryId: 'hygiene-qa'
    });
  });

  it('selects a category created in the current form session and preserves other product fields', async () => {
    const pendingSave = createDeferred();
    shared.repository.saveCategory.mockReturnValueOnce(pendingSave.promise);
    renderPage('/productos?tab=add');

    const productName = await screen.findByLabelText('Nombre del producto');
    fireEvent.change(productName, { target: { value: 'Producto sin cambios' } });
    fireEvent.click(screen.getByRole('button', { name: 'Administrar categorías del producto' }));
    await screen.findByRole('heading', { name: 'Gestionar categorías' });
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA Categoría normal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(shared.repository.saveCategory).toHaveBeenCalledOnce());
    pendingSave.resolve({ id: 'category-a', name: 'QA Categoría normal' });

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Categoría del producto' })).toHaveValue('category-a'));
    expect(productName).toHaveValue('Producto sin cambios');
  });

  it('accepts a Free category object without success:true and broadcasts after persistence', async () => {
    shared.repository.saveCategory.mockResolvedValue({
      id: 'category-new',
      name: 'QA Bebidas',
      color: '#3b82f6',
      sortOrder: 0
    });
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.refreshCategories.mockClear();
    await beginCreate('QA Bebidas');

    await waitFor(() => expect(shared.broadcastDBChange).toHaveBeenCalledOnce());
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'category-created',
      categoryId: 'category-new',
      categoryName: 'QA Bebidas'
    }));
    expect(screen.getByText('Guardada localmente')).toBeInTheDocument();
  });

  it.each([
    ['throws', async () => { throw new Error('temporary catalog read failure'); }],
    ['returns false', async () => false]
  ])('keeps a persisted category successful when the catalog refresh %s', async (_label, refresh) => {
    shared.repository.saveCategory.mockResolvedValue({ id: 'category-new', name: 'QA guardada' });
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.loadInitialProducts.mockImplementationOnce(refresh);

    await beginCreate('QA guardada');

    expect(await screen.findByText('Guardada localmente')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(shared.repository.saveCategory).toHaveBeenCalledOnce();
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-created' }));
  });

  it('keeps persistence successful and exposes a pending UI update when both catalog refreshes fail', async () => {
    shared.repository.saveCategory.mockResolvedValue({ id: 'category-new', name: 'QA guardada' });
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear().mockResolvedValueOnce(false);
    shared.catalog.refreshCategories.mockClear().mockResolvedValueOnce(false);

    await beginCreate('QA guardada');

    expect(await screen.findByText('Guardada localmente')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('El guardado sí se completó');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(shared.repository.saveCategory).toHaveBeenCalledOnce();
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
  });

  it('deletes through one catalog refresh and keeps filter invalidation', async () => {
    shared.catalog.filters.categoryId = 'category-1';
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.refreshCategories.mockClear();
    shared.catalog.loadInitialProducts.mockResolvedValueOnce(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Eliminar Bebidas' }));

    await waitFor(() => expect(shared.repository.deleteCategory).toHaveBeenCalledWith('category-1'));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledWith('✅ Categoría eliminada.'));
    expect(shared.catalog.setFilters).toHaveBeenCalledWith({ categoryId: null });
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-deleted' }));
  });

  it('does not report a successful category deletion as failed when the later refresh throws', async () => {
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.loadInitialProducts.mockRejectedValueOnce(new Error('temporary catalog read failure'));

    fireEvent.click(await screen.findByRole('button', { name: 'Eliminar Bebidas' }));

    await waitFor(() => expect(shared.repository.deleteCategory).toHaveBeenCalledWith('category-1'));
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledWith('✅ Categoría eliminada.'));
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-deleted' }));
    expect(shared.showMessageModal).not.toHaveBeenCalledWith(expect.stringMatching(/^Error:/));
  });

  it('reports successful deletion separately when the category and product refresh paths remain pending', async () => {
    renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear().mockResolvedValueOnce(false);
    shared.catalog.refreshCategories.mockClear().mockResolvedValueOnce(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Eliminar Bebidas' }));

    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledWith(
      expect.stringContaining('✅ Categoría eliminada.'),
      null,
      { type: 'warning' }
    ));
    expect(shared.showMessageModal.mock.calls[0][0]).toContain('la interfaz aún no pudo actualizar el catálogo');
    expect(shared.repository.deleteCategory).toHaveBeenCalledOnce();
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
  });

  it('does not recover categories under a new actor or tenant after the refresh context changes', async () => {
    const refresh = createDeferred();
    shared.actorAccess = {
      runtimeSnapshot: {
        actorKey: 'admin:admin-a',
        sessionId: 'session-a',
        tenant: { opaqueId: 'tenant-a' },
        generation: 1
      },
      canAccessPermission: (permission) => shared.app.canAccess(permission)
    };
    shared.repository.saveCategory.mockResolvedValue({ id: 'category-new', name: 'QA contexto' });
    const view = renderPage();
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());
    shared.catalog.loadInitialProducts.mockClear().mockImplementationOnce(() => refresh.promise);
    shared.catalog.refreshCategories.mockClear();

    await beginCreate('QA contexto');
    await waitFor(() => expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce());

    shared.actorAccess = {
      ...shared.actorAccess,
      runtimeSnapshot: {
        actorKey: 'admin:admin-b',
        sessionId: 'session-b',
        tenant: { opaqueId: 'tenant-b' },
        generation: 2
      }
    };
    view.rerender(
      <MemoryRouter initialEntries={['/productos?tab=categories']}>
        <ProductsPage />
      </MemoryRouter>
    );

    await act(async () => { refresh.resolve(false); });

    expect(await screen.findByText('Guardada localmente')).toBeInTheDocument();
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
    expect(shared.repository.saveCategory).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-created' }));
  });

  it('refreshes the Cloud category after a PRO conflict without clearing or saving the stale edit', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      success: false,
      code: 'VERSION_CONFLICT',
      message: 'La categoria fue modificada en otro dispositivo.',
      response: {
        server_version: 9,
        category: { id: 'category-1', name: 'Bebidas Cloud', color: '#abcdef', sort_order: 8, server_version: 9 }
      }
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Nueva categoría' });
    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actualizar' })).toBeInTheDocument());
    shared.catalog.loadInitialProducts.mockClear();
    shared.catalog.refreshCategories.mockClear();

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas actualizadas' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('cambió en otro dispositivo');
    expect(screen.getByRole('alert')).toHaveTextContent('vuelve a abrir la categoría');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Bebidas actualizadas');
    expect(shared.repository.saveCategory).toHaveBeenCalledWith(expect.objectContaining({
      id: 'category-1',
      serverVersion: 4,
      name: 'Bebidas actualizadas'
    }));
    expect(shared.catalog.refreshCategories).toHaveBeenCalledOnce();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
    expect(shared.showMessageModal).not.toHaveBeenCalled();
  });

  it('shows a PRO duplicate rejection inline without announcing a successful category event', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      success: false,
      code: 'DUPLICATE_CATEGORY_NAME',
      message: 'Ya existe una categoria activa con este nombre.',
      field: 'name'
    });
    renderPage();
    await beginCreate('Bebidas repetidas');

    expect(await screen.findByRole('alert')).toHaveTextContent('Ya existe una categoria activa');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Bebidas repetidas');
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
  });

  it('explains PRO authorization rejections without clearing the form', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      success: false,
      code: 'PRODUCTS_WRITE_PERMISSION_REQUIRED',
      message: 'PRODUCTS_WRITE_PERMISSION_REQUIRED'
    });
    renderPage();
    await beginCreate('QA permiso');

    expect(await screen.findByRole('alert')).toHaveTextContent('No tienes autorización');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('QA permiso');
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
  });

  it('keeps a Free form after a local database exception without announcing success', async () => {
    const error = new Error('IndexedDB write failed');
    error.name = 'ConstraintError';
    shared.repository.saveCategory.mockRejectedValue(error);
    renderPage();
    await screen.findByRole('heading', { name: 'Nueva categoría' });
    shared.catalog.loadInitialProducts.mockClear();

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA local' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('IndexedDB write failed');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('QA local');
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
  });

  it('shows an explicit cloud confirmation only after the PRO repository resolves successfully', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      success: true,
      id: 'category-new',
      name: 'QA PRO',
      color: '#3b82f6',
      sortOrder: 0
    });
    renderPage();
    await beginCreate('QA PRO');

    expect(await screen.findByText('Guardada y confirmada en la nube')).toBeInTheDocument();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-created' }));
  });

  it('rejects a cloud category result that lacks the RPC confirmation flag', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      id: 'category-new',
      name: 'QA sin confirmar'
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Nueva categoría' });
    shared.catalog.loadInitialProducts.mockClear();

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA sin confirmar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('La nube no confirmó el guardado');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('QA sin confirmar');
    expect(shared.catalog.refreshCategories).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
  });

  it('labels accepted PRO offline writes as pending synchronization', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.saveCategory.mockResolvedValue({
      id: 'category-new',
      name: 'QA pendiente',
      success: true,
      pending: true
    });
    renderPage();
    await beginCreate('QA pendiente');

    expect(await screen.findByText('Guardada en este dispositivo')).toBeInTheDocument();
    expect(screen.getByText('La sincronización está pendiente.')).toBeInTheDocument();
    expect(shared.broadcastDBChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'category-created' }));
  });

  it.each([0, 1, 4])('preserves the Free deletion warning for %s local products', async (count) => {
    shared.repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: true, counts: { 'category-1': count } });
    renderPage();
    await screen.findByText(count === 0 ? 'Sin productos' : `${count} ${count === 1 ? 'producto' : 'productos'}`);
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    const message = count === 0 ? 'No hay productos asociados. Los productos no se eliminarán.'
      : count === 1 ? 'El producto asociado quedará sin categoría. El producto no se eliminará.'
        : `Los ${count} productos asociados quedarán sin categoría. Los productos no se eliminarán.`;
    expect(shared.showConfirmModal).toHaveBeenCalledWith(message, expect.any(Object));
  });

  it.each([0, 1, 7])('uses a generic PRO warning for %s device products', async (count) => {
    shared.app.licenseDetails = PRO_LICENSE;
    shared.repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: false, counts: { 'category-1': count } });
    renderPage();
    await screen.findByText(count === 0 ? 'Sin productos registrados aquí' : `${count} ${count === 1 ? 'producto' : 'productos'} en este dispositivo`);
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    expect(shared.showConfirmModal).toHaveBeenCalledWith(
      'Los productos asociados quedarán sin categoría. Los productos no se eliminarán.', expect.any(Object)
    );
    await waitFor(() => expect(shared.repository.deleteCategory).toHaveBeenCalledWith('category-1'));
  });

  it('does not infer Cloud zero from a historical PRO snapshot and local zero', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    // Legacy snapshot result: another device's associations are absent locally.
    shared.repository.getCategoryProductCounts.mockResolvedValue({ complete: true, counts: { 'category-1': 0 } });
    renderPage();
    await screen.findByText('Conteo no disponible');
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    expect(shared.showConfirmModal).toHaveBeenCalledWith(
      'Los productos asociados quedarán sin categoría. Los productos no se eliminarán.',
      expect.any(Object)
    );
    await waitFor(() => expect(shared.repository.deleteCategory).toHaveBeenCalledWith('category-1'));
  });

  it('explains the category and product impact before deletion when the count is reliable', async () => {
    shared.repository.getCategoryProductCounts.mockResolvedValue({
      source: 'local',
      complete: true,
      counts: { 'category-1': 12 }
    });
    renderPage();

    expect(await screen.findByText('12 productos')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));

    await waitFor(() => expect(shared.showConfirmModal).toHaveBeenCalledWith(
      'Los 12 productos asociados quedarán sin categoría. Los productos no se eliminarán.',
      expect.objectContaining({
        title: '¿Eliminar «Bebidas»?',
        confirmButtonText: 'Eliminar categoría',
        cancelButtonText: 'Cancelar'
      })
    ));
    await waitFor(() => expect(shared.repository.deleteCategory).toHaveBeenCalledWith('category-1'));
  });

  it('uses a generic deletion warning when the category count is not reliable', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Eliminar Bebidas' }));

    await waitFor(() => expect(shared.showConfirmModal).toHaveBeenCalledWith(
      'Los productos asociados quedarán sin categoría. Los productos no se eliminarán.',
      expect.objectContaining({ title: '¿Eliminar «Bebidas»?' })
    ));
    expect(shared.showConfirmModal.mock.calls[0][0]).not.toContain('0 productos');
  });
});

describe('ProductsPage product status confirmation', () => {
  const product = { id: 'venda-qa', name: 'Venda QA', isActive: true, stock: 9, serverVersion: 4 };
  let assertCurrent;

  beforeEach(() => {
    shared.app = {
      companyProfile: { business_type: [] }, licenseDetails: null,
      initializeApp: vi.fn(), canAccess: vi.fn(() => true)
    };
    shared.actorAccess = { canAccessPermission: () => true };
    shared.catalog = {
      categories: [], menu: [product], filters: { productType: 'sellable', status: 'active', categoryId: null },
      setFilters: vi.fn(), loadInitialProducts: vi.fn().mockResolvedValue(true),
      refreshCategories: vi.fn().mockResolvedValue(true)
    };
    shared.stats = { adjustInventoryValue: vi.fn() };
    shared.repository.toggleProductStatus.mockReset().mockResolvedValue({ success: true });
    shared.broadcastDBChange.mockReset();
    shared.showMessageModal.mockReset();
    shared.showConfirmModal.mockReset().mockResolvedValue(true);
    assertCurrent = vi.fn();
    vi.spyOn(actorRuntimeController, 'capture').mockReturnValue({ assertCurrent });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const open = async () => {
    renderPage('/productos?tab=list');
    const button = await screen.findByRole('button', { name: 'Desactivar Venda QA' });
    shared.catalog.loadInitialProducts.mockClear();
    fireEvent.click(button);
    return button;
  };

  it('does not write, refresh or broadcast after cancellation', async () => {
    shared.showConfirmModal.mockResolvedValue(false);
    await open();
    await act(async () => {});
    expect(shared.showConfirmModal).toHaveBeenCalledExactlyOnceWith(
      'Dejará de aparecer en el punto de venta. Sus existencias se conservan y puedes reactivarlo después.',
      expect.objectContaining({
        title: '¿Desactivar «Venda QA»?', confirmButtonText: 'Desactivar',
        cancelButtonText: 'Cancelar', initialFocus: 'cancel', cancelOnEscape: true,
        resolveOnDismiss: true
      })
    );
    expect(shared.repository.toggleProductStatus).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
    expect(shared.showMessageModal).not.toHaveBeenCalled();
  });

  it('guards both confirmation and mutation against repeated clicks, and sends the explicit target', async () => {
    const confirmation = createDeferred();
    const mutation = createDeferred();
    shared.showConfirmModal.mockReturnValue(confirmation.promise);
    shared.repository.toggleProductStatus.mockReturnValue(mutation.promise);
    const button = await open();
    fireEvent.click(button);
    expect(shared.showConfirmModal).toHaveBeenCalledOnce();
    expect(shared.repository.toggleProductStatus).not.toHaveBeenCalled();

    await act(async () => confirmation.resolve(true));
    fireEvent.click(button);
    expect(shared.repository.toggleProductStatus).toHaveBeenCalledExactlyOnceWith(product, false, { expectedVersion: 4 });
    expect(shared.showMessageModal).not.toHaveBeenCalled();

    await act(async () => mutation.resolve({ success: true }));
    expect(shared.catalog.loadInitialProducts).toHaveBeenCalledOnce();
    expect(shared.broadcastDBChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'product-status-changed', productId: product.id, isActive: false
    }));
    expect(shared.showMessageModal).toHaveBeenCalledExactlyOnceWith('Producto desactivado', null, { type: 'success' });
    expect(product.stock).toBe(9);
    expect(shared.stats.adjustInventoryValue).not.toHaveBeenCalled();
  });

  it('shows a confirmed Pro Cloud outcome before the catalog refresh finishes, and keeps it visible', async () => {
    shared.app.licenseDetails = PRO_LICENSE;
    const confirmation = createDeferred();
    const refresh = createDeferred();
    shared.showConfirmModal.mockReturnValue(confirmation.promise);
    shared.repository.toggleProductStatus.mockResolvedValue({ success: true, response: { success: true } });
    await open();
    shared.catalog.loadInitialProducts.mockReturnValueOnce(refresh.promise);
    await act(async () => confirmation.resolve(true));
    expect(screen.getByText('Producto desactivado', { exact: true })).toBeInTheDocument();
    expect(shared.showMessageModal).not.toHaveBeenCalled();
    await act(async () => refresh.resolve(true));
    expect(screen.getByText('Producto desactivado', { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar aviso' }));
    expect(screen.queryByText('Producto desactivado', { exact: true })).not.toBeInTheDocument();
  });

  it('retains a confirmed outcome with a warning if tenant readiness is lost after the write', async () => {
    assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('Verificación pendiente'); });
    await open();
    await waitFor(() => expect(screen.getByText(/Producto desactivado.*Verifica la sesión/)).toBeInTheDocument());
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
    expect(shared.showMessageModal).not.toHaveBeenCalled();
  });

  it('distinguishes a pending local change from confirmed synchronization', async () => {
    shared.repository.toggleProductStatus.mockResolvedValue({ success: true, pending: true });
    await open();
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledExactlyOnceWith(
      'Producto desactivado localmente. La sincronización está pendiente.', null, { type: 'warning' }
    ));
    expect(screen.getByText('Producto desactivado localmente. La sincronización está pendiente.')).toBeInTheDocument();
  });

  it.each(['rejected result', 'exception'])('reports failure without success or broadcast (%s)', async (scenario) => {
    if (scenario === 'exception') shared.repository.toggleProductStatus.mockRejectedValue(new Error('Cambio rechazado'));
    else shared.repository.toggleProductStatus.mockResolvedValue({ success: false, message: 'Cambio rechazado' });
    await open();
    await waitFor(() => expect(shared.showMessageModal).toHaveBeenCalledExactlyOnceWith('Cambio rechazado', null, { type: 'error' }));
    expect(screen.getByText('Cambio rechazado')).toBeInTheDocument();
    expect(screen.queryByText('Producto desactivado', { exact: true })).not.toBeInTheDocument();
    expect(shared.broadcastDBChange).not.toHaveBeenCalled();
    expect(shared.catalog.loadInitialProducts).not.toHaveBeenCalled();
  });

  it('does not misreport a committed mutation if refreshing the list fails', async () => {
    const confirmation = createDeferred();
    shared.showConfirmModal.mockReturnValue(confirmation.promise);
    await open();
    shared.catalog.loadInitialProducts.mockRejectedValueOnce(new Error('Catálogo no disponible'));
    await act(async () => confirmation.resolve(true));
    expect(shared.repository.toggleProductStatus).toHaveBeenCalledOnce();
    expect(shared.showMessageModal).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/Producto desactivado.*lista no pudo actualizarse/), null, { type: 'warning' }
    );
  });

  it('does not write when the captured authorization changes while confirming', async () => {
    const confirmation = createDeferred();
    shared.showConfirmModal.mockReturnValue(confirmation.promise);
    assertCurrent.mockImplementation(() => { throw new Error('Sesión cambiada'); });
    await open();
    await act(async () => confirmation.resolve(true));
    expect(shared.repository.toggleProductStatus).not.toHaveBeenCalled();
  });

  it('reactivates directly without a new confirmation or success notification', async () => {
    const inactive = { ...product, isActive: false };
    shared.catalog.menu = [inactive];
    renderPage('/productos?tab=list');
    fireEvent.click(await screen.findByRole('button', { name: 'Activar Venda QA' }));
    await waitFor(() => expect(shared.broadcastDBChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      productId: inactive.id, isActive: true
    })));
    expect(shared.repository.toggleProductStatus).toHaveBeenCalledExactlyOnceWith(inactive, true);
    expect(shared.showConfirmModal).not.toHaveBeenCalled();
    expect(shared.showMessageModal).not.toHaveBeenCalled();
  });

  it.each([
    ['Lanzo Local', { license_key: 'local-product-form-test', features: { cloud_pos_sync: false, cloud_products_sync: false } }],
    ['Lanzo Nube', PRO_LICENSE]
  ])('navigates the real product form through create, edit, discard and draft restore in %s', async (_name, licenseDetails) => {
    shared.realProductForm = true;
    shared.app.companyProfile.business_type = ['farmacia', 'abarrotes'];
    shared.app.licenseDetails = licenseDetails;
    const runtime = {
      status: 'granted', actorKey: 'admin:product-form-qa', sessionId: 'session-product-form-qa',
      tenant: { opaqueId: 'tenant-product-form-qa' }, generation: 1
    };
    const runtimeSpy = vi.spyOn(actorRuntimeController, 'getState').mockReturnValue(runtime);
    const scope = createProductFormDraftScope(runtime);
    clearProductFormDraft(scope);
    const medicine = {
      id: 'muse-postfar-qa', name: 'MUSE-POSTFAR MED IV A', stock: 4, committedStock: 0,
      cost: 30, price: 65, isActive: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true, selectionStrategy: 'fefo' }, requiresPrescription: true,
      laboratory: 'Laboratorio histórico', laboratoryId: 'lab-history', presentation: 'Caja histórica',
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'IV', status: 'confirmed' } }
    };
    shared.catalog.menu = [medicine];

    try {
      const list = renderPage('/productos?tab=list');
      fireEvent.click(await screen.findByRole('button', { name: 'Agregar Producto' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Agregar Producto' })).toHaveClass('active'));
      expect(await screen.findByLabelText(/Nombre del producto/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      expect(await screen.findByRole('button', { name: 'Agregar Producto' })).toBeInTheDocument();
      list.unmount();

      const directAdd = renderPage('/productos?tab=add');
      expect(await screen.findByLabelText(/Nombre del producto/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      await screen.findByRole('button', { name: 'Agregar Producto' });
      directAdd.unmount();

      renderPage('/productos?tab=list');
      fireEvent.click(await screen.findByRole('button', { name: 'Editar registro ' + medicine.name }));
      expect(await screen.findByLabelText(/Nombre del producto/i)).toHaveValue(medicine.name);
      let collapsed = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
      while (collapsed) {
        fireEvent.click(collapsed);
        collapsed = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
      }
      expect(screen.getByLabelText(/Fracción sanitaria/i)).toHaveValue('IV');
      expect(document.getElementById('product-v2-stock')).toHaveTextContent('4');
      expect(screen.getByText(/Se aplican reglas farmacéuticas por la evidencia sanitaria guardada/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      expect(await screen.findByRole('button', { name: 'Editar registro ' + medicine.name })).toBeInTheDocument();
      expect(shared.showConfirmModal).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Agregar Producto' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Agregar Producto' })).toHaveClass('active'));
      const productName = await screen.findByLabelText(/Nombre del producto/i);
      fireEvent.change(productName, { target: { value: 'Borrador descartable' } });
      fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
      await waitFor(() => expect(shared.showConfirmModal).toHaveBeenCalledWith(
        expect.stringMatching(/datos no guardados se perderán/i),
        expect.objectContaining({ title: '¿Salir del formulario?' })
      ));
      expect(await screen.findByRole('button', { name: 'Agregar Producto' })).toBeInTheDocument();
      expect(readProductFormDraft(scope)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Agregar Producto' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Agregar Producto' })).toHaveClass('active'));
      const freshName = screen.getByLabelText(/Nombre del producto/i);
      expect(freshName).toHaveValue('');
      fireEvent.change(freshName, { target: { value: 'Borrador legítimo' } });
      await waitFor(() => expect(readProductFormDraft(scope)?.values?.name).toBe('Borrador legítimo'));
      cleanup();

      renderPage('/productos?tab=add');
      expect(await screen.findByLabelText(/Nombre del producto/i)).toHaveValue('Borrador legítimo');
      expect(screen.getByRole('button', { name: 'Cancelar' })).toBeInTheDocument();
    } finally {
      cleanup();
      clearProductFormDraft(scope);
      runtimeSpy.mockRestore();
    }
  });
});
