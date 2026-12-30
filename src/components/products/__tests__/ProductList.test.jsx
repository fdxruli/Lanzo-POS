// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProductList from '../ProductList';
import { useAppStore } from '../../../store/useAppStore';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import Dexie from 'dexie';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { searchProductsInTable } from '../../../services/db/productSearch';
import { buildProductSearchFields } from '../../../services/db/productSearchIndex';

const mocks = vi.hoisted(() => ({
  activeRubros: [],
  getProductAlerts: vi.fn(() => ({ isLowStock: false })),
  queryBatchesByProductIdsAndActive: vi.fn(async () => []),
  searchProductsInDB: vi.fn(async () => []),
  catalogState: {
    filters: { status: 'all', categoryId: null },
    setFilters: vi.fn(),
    fetchPage: vi.fn(),
    loadInitialProducts: vi.fn(),
    loadFirstPage: vi.fn(),
    hasMore: false,
    nextCursor: 'mock-next-cursor',
    isLoading: false
  }
}));
const laboratoryCatalog = vi.hoisted(() => ({ rows: [], identity: 'tenant-a' }));

const connection = vi.hoisted(() => ({ attempt: null, listeners: new Set() }));
vi.mock('../../../services/db/databaseRuntime', async (importOriginal) => ({
  ...(await importOriginal()),
  getNativeTenantReconnect: () => connection.attempt,
  subscribeLocalDatabaseActivity: (listener) => {
    connection.listeners.add(listener);
    return () => connection.listeners.delete(listener);
  }
}));

vi.mock('../../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => ({
    activeRubros: mocks.activeRubros,
    hasBulk: true,
    hasExpiry: true,
    hasMinMax: false,
    hasLabFields: false,
    hasSKU: false,
    hasWholesale: false,
    hasWaste: false,
    hasDailyPricing: false,
    getFeaturesForRubro: (rubro) => {
      if (!mocks.activeRubros.includes(rubro)) return {};
      return {
        hasBulk: ['abarrotes', 'hardware', 'verduleria/fruteria', 'food_service'].includes(rubro),
        hasExpiry: rubro !== 'apparel',
        hasMinMax: ['abarrotes', 'hardware'].includes(rubro),
        hasWaste: ['verduleria/fruteria', 'food_service'].includes(rubro),
        hasSKU: ['apparel', 'hardware'].includes(rubro),
        hasWholesale: ['abarrotes', 'hardware'].includes(rubro),
        hasVariants: rubro === 'apparel',
        hasRecipes: rubro === 'food_service',
        hasLabFields: rubro === 'farmacia'
      };
    }
  })
}));
vi.mock('../../../hooks/usePharmacyLaboratoryCatalog', () => ({
  default: () => ({ rows: laboratoryCatalog.rows, identity: laboratoryCatalog.identity, loading: false, error: false, refresh: vi.fn() })
}));
vi.mock('../../../store/useInventoryCatalogStore', () => ({
  useInventoryCatalogStore: (selector) => selector(mocks.catalogState)
}));
vi.mock('../../../services/products/inventoryView', () => ({
  inventoryContext: () => 'test',
  readInventoryView: async (ids) => ({ batches: await mocks.queryBatchesByProductIdsAndActive(ids) })
}));
vi.mock('../../../services/database', () => ({
  searchProductsInDB: mocks.searchProductsInDB,
  queryBatchesByProductIdsAndActive: mocks.queryBatchesByProductIdsAndActive
}));
vi.mock('../../../services/products/productCatalogQueryService', () => ({
  INVENTORY_UNCATEGORIZED_FILTER: Object.freeze({ type: 'uncategorized' }),
  isInventoryUncategorizedFilter: (categoryId) => categoryId?.type === 'uncategorized',
  isInventoryCatalogEligible: (product, options = {}) => {
    if (product?.deletedAt || product?.deletedTimestamp) return false;
    const active = product?.isActive !== false;
    if (options.status === 'active' && !active) return false;
    if (options.status === 'inactive' && active) return false;
    const productType = product?.productType ?? product?.product_type ?? null;
    if (options.productType === 'sellable' && productType !== null && productType !== 'sellable') return false;
    const productCategoryId = [product?.categoryId, product?.category_id]
      .find((value) => value !== null && value !== undefined && value !== '') ?? null;
    if (options.categoryId?.type === 'uncategorized') return productCategoryId === null;
    if (options.categoryId !== null && options.categoryId !== undefined) return productCategoryId === options.categoryId;
    return true;
  }
}));
vi.mock('../../../services/utils', () => ({ getProductAlerts: mocks.getProductAlerts }));
vi.mock('../../common/LazyImage', () => ({ default: () => <div /> }));
vi.mock('../WasteModal', () => ({ default: () => null }));
vi.mock('../InventoryEntryModal', () => ({ default: ({ product }) => (
  <div role="dialog" aria-label="Recepción de medicamento">Formulario para {product.name}</div>
) }));
vi.mock('../IndividualProductRecoveryDialog', () => ({ default: ({ product, onClose }) => (
  <div role="dialog" aria-label="Recuperación individual para prueba">
    <span>Recuperar {product.id}</span>
    <button type="button" onClick={onClose}>Cerrar recuperación</button>
  </div>
) }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocks.queryBatchesByProductIdsAndActive.mockReset();
  mocks.queryBatchesByProductIdsAndActive.mockResolvedValue([]);
});

beforeEach(() => {
  connection.attempt = null;
  useAppStore.setState({ licenseDetails: null });
  mocks.catalogState.loadFirstPage.mockReset();
  mocks.catalogState.filters = { status: 'all', categoryId: null };
  mocks.catalogState.hasMore = false;
  mocks.catalogState.nextCursor = 'mock-next-cursor';
  mocks.activeRubros = [];
  laboratoryCatalog.rows = [];
  laboratoryCatalog.identity = 'tenant-a';
  mocks.catalogState.isLoading = false;
  mocks.catalogState.setFilters.mockReset();
  mocks.catalogState.fetchPage.mockReset();
  mocks.catalogState.loadInitialProducts.mockReset();
  mocks.searchProductsInDB.mockReset();
  mocks.searchProductsInDB.mockResolvedValue([]);
  mocks.getProductAlerts.mockReset();
  mocks.getProductAlerts.mockReturnValue({ isLowStock: false });
});

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('ProductList independent product and inventory permissions', () => {
  it('keeps product, inventory, delete, and review-only actions behind their own authority', () => {
    mocks.activeRubros = ['abarrotes', 'apparel'];
    const inventoryProduct = {
      id: 'permission-inventory-product', name: 'Producto inventario', isActive: true,
      trackStock: true, stock: 5, recipe: [], rubroContext: 'abarrotes'
    };
    const variantProduct = {
      id: 'permission-variant-product', name: 'Producto variantes', isActive: true,
      trackStock: true, stock: 3, hasVariants: true, rubroContext: 'apparel'
    };
    const products = [inventoryProduct, variantProduct];
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onToggleStatus = vi.fn();
    const onManageBatches = vi.fn();
    const baseProps = {
      products, categories: [], isLoading: false, onEdit, onDelete, onToggleStatus, onManageBatches
    };
    const view = render(<ProductList
      {...baseProps}
      canManageProducts
      canManageInventory={false}
      canDeleteProducts={false}
    />);

    const initialCards = screen.getAllByRole('article');
    const initialInventoryCard = initialCards.find((card) => within(card).queryByText('Producto inventario'));
    const initialVariantCard = initialCards.find((card) => within(card).queryByText('Producto variantes'));
    expect(initialInventoryCard).toBeDefined();
    expect(initialVariantCard).toBeDefined();
    expect(within(initialInventoryCard).getByRole('button', { name: 'Editar' })).toBeInTheDocument();
    expect(within(initialVariantCard).getByRole('button', { name: 'Editar' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '＋ Agregar existencia' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Lotes e historial' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver variantes' })).not.toBeInTheDocument();
    fireEvent.click(within(initialInventoryCard).getByRole('button', { name: 'Editar' }));
    expect(onEdit).toHaveBeenCalledWith(inventoryProduct);
    fireEvent.click(within(initialInventoryCard).getByRole('button', { name: 'Más acciones para Producto inventario' }));
    expect(within(initialInventoryCard).getByRole('button', { name: 'Desactivar producto' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Eliminar producto' })).not.toBeInTheDocument();

    view.rerender(<ProductList
      {...baseProps}
      canManageProducts={false}
      canManageInventory
      canDeleteProducts={false}
    />);
    expect(screen.queryByRole('button', { name: 'Editar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Más acciones para Producto inventario' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '＋ Agregar existencia' })).toHaveLength(2);
    const inventoryOnlyCards = screen.getAllByRole('article');
    const inventoryOnlyCard = inventoryOnlyCards.find((card) => within(card).queryByText('Producto inventario'));
    const variantOnlyCard = inventoryOnlyCards.find((card) => within(card).queryByText('Producto variantes'));
    expect(within(inventoryOnlyCard).getByRole('button', { name: 'Lotes e historial' })).toBeEnabled();
    expect(within(variantOnlyCard).getByRole('button', { name: 'Ver variantes' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Eliminar producto' })).not.toBeInTheDocument();

    view.rerender(<ProductList
      {...baseProps}
      canManageProducts
      canManageInventory
      canDeleteProducts
    />);
    const fullAccessCard = screen.getAllByRole('article').find((card) => within(card).queryByText('Producto inventario'));
    fireEvent.click(within(fullAccessCard).getByRole('button', { name: 'Más acciones para Producto inventario' }));
    expect(within(fullAccessCard).getByRole('button', { name: 'Eliminar producto' })).toBeEnabled();

    view.rerender(<ProductList
      {...baseProps}
      canManageProducts
      canManageInventory
      canDeleteProducts
      reviewOnly
    />);
    expect(screen.queryByRole('button', { name: 'Editar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '＋ Agregar existencia' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Lotes e historial' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver variantes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Más acciones para Producto inventario' })).not.toBeInTheDocument();
  });
});

describe('ProductList batch-backed grocery details', () => {
  it('shows the canonical laboratory through a valid alias and the shared confirmed classification', () => {
    mocks.activeRubros = ['farmacia'];
    laboratoryCatalog.rows = [{
      id: 'lab-cloud', clientIds: ['lab-local'], name: 'Pisa Renombrado', isActive: false
    }];
    render(<ProductList products={[
      {
        id: 'medicine', name: 'Pisa D QA', isActive: true, price: 30, stock: 4,
        laboratoryId: 'lab-local', laboratory: 'Pisa',
        metadata: { pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'VI' } },
        pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'IV' }
      },
      { id: 'legacy', name: 'Legacy QA', isActive: true, price: 10, stock: 1, laboratory: 'Texto antiguo' }
    ]} categories={[]} isLoading={false} />);

    expect(screen.getByText('Pisa Renombrado')).toBeInTheDocument();
    expect(screen.queryByText('Pisa · No verificado')).not.toBeInTheDocument();
    expect(screen.getByText('Fracción VI')).toBeInTheDocument();
    expect(screen.getByText('Texto antiguo · No verificado')).toBeInTheDocument();
  });

  it('allows authorized pharmacy edits for inactive products without enabling other inactive products', () => {
    const onEdit = vi.fn();
    mocks.activeRubros = ['farmacia'];
    const inactiveMedicine = { id: 'inactive-medicine', name: 'Medicamento inactivo', isActive: false, price: 10, stock: 0 };
    const view = render(<ProductList products={[inactiveMedicine]} categories={[]} isLoading={false} onEdit={onEdit} />);
    const editButton = screen.getByRole('button', { name: 'Editar' });
    expect(editButton).toBeEnabled();
    fireEvent.click(editButton);
    expect(onEdit).toHaveBeenCalledWith(inactiveMedicine);
    view.unmount();

    mocks.activeRubros = [];
    render(<ProductList products={[{ ...inactiveMedicine, id: 'inactive-retail' }]} categories={[]} isLoading={false} onEdit={onEdit} />);
    expect(screen.getByRole('button', { name: 'Editar' })).toBeDisabled();
  });

  it('keeps a stale inventory hidden while reconnecting and waits for a fresh catalog read', async () => {
    const actor = { generation: 3 };
    vi.spyOn(actorRuntimeController, 'assertCurrent').mockReturnValue(actor);
    const query = createDeferred();
    mocks.catalogState.loadFirstPage.mockReturnValue(query.promise);
    connection.attempt = { status: 'reconnecting', actor };
    const product = { id: 'kept', name: 'Producto conservado', stock: 3 };
    const view = render(<ProductList products={[product]} />);

    expect(screen.getByRole('status')).toHaveTextContent('Cargando inventario');
    expect(screen.queryByText('No se encontraron productos')).not.toBeInTheDocument();
    expect(screen.queryByText(product.name)).not.toBeInTheDocument();
    expect(mocks.catalogState.loadFirstPage).not.toHaveBeenCalled();
    expect(mocks.queryBatchesByProductIdsAndActive).not.toHaveBeenCalled();

    await act(async () => {
      connection.attempt = { status: 'ready', actor };
      connection.listeners.forEach((listener) => listener());
    });
    expect(mocks.catalogState.loadFirstPage).toHaveBeenCalledExactlyOnceWith({ includeCategories: true, assertCurrent: expect.any(Function) });
    expect(screen.queryByText(product.name)).not.toBeInTheDocument();
    await act(async () => {
      view.rerender(<ProductList products={[{ ...product, name: 'Producto actualizado' }]} />);
      query.resolve(true);
    });
    expect(screen.getByText('Producto actualizado')).toBeInTheDocument();
  });

  it('offers a contextual verification action for an active unsynced product only', () => {
    useAppStore.setState({ licenseDetails: { license_key: 'test', features: { cloud_pos_sync: true, cloud_products_sync: true } } });
    const local = { id: 'local-only', name: 'Algodón QA', isActive: true, syncStatus: 'local', stock: 17, price: 10, cost: 2 };
    const synced = { id: 'cloud-ready', name: 'Gasa ya sincronizada', isActive: true, syncStatus: 'synced', serverVersion: 1, lastSyncedAt: '2026-11-20T12:00:00Z' };
    render(<ProductList products={[local, synced]} categories={[]} isLoading={false} canManageProducts />);

    const actions = screen.getAllByRole('button', { name: 'Verificar Cloud' });
    expect(actions).toHaveLength(1);
    fireEvent.click(actions[0]);
    expect(screen.getByText('Recuperar local-only')).toBeInTheDocument();
  });

  it.each([[false, false], [true, false], [false, true]])('hides Cloud controls for capabilities %s/%s', (pos, products) => {
    useAppStore.setState({ licenseDetails: { license_key: 'test', features: { cloud_pos_sync: pos, cloud_products_sync: products } } });
    const local = { id: 'local-only', name: 'Algodón QA', isActive: true, syncStatus: 'local', stock: 17, price: 10, cost: 2 };
    render(<ProductList products={[local]} categories={[]} isLoading={false} />);
    expect(screen.getByText('Algodón QA')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verificar Cloud' })).not.toBeInTheDocument();
    expect(screen.queryByText('Producto: No sincronizado')).not.toBeInTheDocument();
  });

  it('reacts to capability changes and requires both inspection permissions', () => {
    const local = { id: 'local-only', name: 'Algodón QA', isActive: true, syncStatus: 'local', stock: 17 };
    const props = { products: [local], categories: [], isLoading: false };
    const { rerender } = render(<ProductList {...props} />);
    expect(screen.queryByRole('button', { name: 'Verificar Cloud' })).not.toBeInTheDocument();
    act(() => useAppStore.setState({ licenseDetails: { license_key: 'test', features: { cloud_pos_sync: true, cloud_products_sync: true } } }));
    expect(screen.getByRole('button', { name: 'Verificar Cloud' })).toBeInTheDocument();
    rerender(<ProductList {...props} canManageProducts={false} />);
    expect(screen.queryByRole('button', { name: 'Verificar Cloud' })).not.toBeInTheDocument();
    rerender(<ProductList {...props} canManageInventory={false} />);
    expect(screen.queryByRole('button', { name: 'Verificar Cloud' })).not.toBeInTheDocument();
  });

  it('distinguishes explicit zero cost from unavailable cost', () => {
    render(<ProductList products={[
      { id: 'zero', name: 'Costo cero', price: 20, cost: 0, isActive: true, metadata: { catalog_cost_recorded: true } },
      { id: 'unknown', name: 'Costo desconocido', price: 20, cost: 0, isActive: true }
    ]} />);
    expect(screen.getByText('100.0%')).toBeInTheDocument();
    expect(screen.getByText('Sin dato')).toBeInTheDocument();
  });

  it('uses sale units and the nearest active batch expiry on cards', async () => {
    mocks.activeRubros = ['abarrotes'];
    const nearestExpiryDate = new Date(Date.now() + (2 * 24 * 60 * 60 * 1000)).toISOString().slice(0, 10);
    const laterExpiryDate = new Date(Date.now() + (10 * 24 * 60 * 60 * 1000)).toISOString().slice(0, 10);
    const [year, month, day] = nearestExpiryDate.split('-');
    const formattedNearestExpiryDate = `${day}/${month}/${year}`;
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValue([
      { id: 'later', productId: 'rice', isActive: true, expiryDate: laterExpiryDate },
      { id: 'near', productId: 'rice', isActive: true, expiryDate: nearestExpiryDate, alertTargetDate: nearestExpiryDate }
    ]);
    render(<ProductList products={[{
      id: 'rice', name: 'Arroz a granel', categoryId: '', price: 20, cost: 10, stock: 12, trackStock: true,
      saleType: 'bulk', bulkData: { sale: { unit: 'kg' } }, expirationMode: 'SHELF_LIFE', shelfLifeValue: 4, shelfLifeUnit: 'weeks'
    }]} categories={[]} isLoading={false} onEdit={vi.fn()} onDelete={vi.fn()} onToggleStatus={vi.fn()} onManageBatches={vi.fn()} />);

    await waitFor(() => expect(mocks.queryBatchesByProductIdsAndActive).toHaveBeenCalledWith(['rice']));
    await waitFor(() => expect(screen.getByText('Próxima caducidad')).toBeInTheDocument());
    expect(screen.getAllByText(formattedNearestExpiryDate)).toHaveLength(1);
    expect(screen.getByText(/Caduca en \d+ días/)).toBeInTheDocument();
    expect(screen.getByText('Vida útil')).toBeInTheDocument();
    expect(screen.getByText('4 semanas')).toBeInTheDocument();
    expect(screen.getByText('12 kg')).toBeInTheDocument();
    expect(screen.queryByText('Unidad de venta')).not.toBeInTheDocument();
  });

  it('filters database search results by category and state at the same time', async () => {
    mocks.catalogState.filters = { status: 'active', categoryId: 'drinks' };
    mocks.searchProductsInDB.mockResolvedValue([
      { id: 'drink', name: 'Agua mineral', categoryId: 'drinks', isActive: true, price: 20, cost: 10, stock: 5 },
      { id: 'food', name: 'Pan dulce', categoryId: 'food', isActive: true, price: 15, cost: 8, stock: 4 },
      { id: 'inactive-drink', name: 'Agua antigua', categoryId: 'drinks', isActive: false, price: 10, cost: 5, stock: 0 }
    ]);
    render(<ProductList products={[]} categories={[{ id: 'drinks', name: 'Bebidas' }]} isLoading={false} />);

    fireEvent.change(screen.getByPlaceholderText(/Buscar nombre, código/i), { target: { value: 'agua' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(await screen.findByText('Agua mineral')).toBeInTheDocument();
    await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalledWith('agua', 'active', 'drinks', { eligible: expect.any(Function) }));
    expect(screen.queryByText('Pan dulce')).not.toBeInTheDocument();
    expect(screen.queryByText('Agua antigua')).not.toBeInTheDocument();
  });

  it('does not search while the user types slowly or waits between characters', () => {
    vi.useFakeTimers();
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });

    for (const value of ['C', 'Co', 'Coc', 'Coca Cola 600']) {
      fireEvent.change(input, { target: { value } });
      act(() => vi.advanceTimersByTime(400));
      expect(mocks.searchProductsInDB).not.toHaveBeenCalled();
    }

    expect(screen.queryByText('Buscando productos...')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar' })).toBeEnabled();
  });

  it('executes one search with the complete term when Buscar is pressed', async () => {
    mocks.searchProductsInDB.mockResolvedValueOnce([
      { id: 'coca', name: 'Coca Cola 600', price: 20, stock: 5 }
    ]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'Coca Cola 600' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(await screen.findByText('Coca Cola 600')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
    expect(mocks.searchProductsInDB).toHaveBeenCalledWith('Coca Cola 600', 'all', null, { eligible: expect.any(Function) });
  });

  it('submits once with Enter and skips empty or whitespace-only terms', async () => {
    const user = userEvent.setup();
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });

    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Buscar' })).toBeDisabled();
    fireEvent.submit(screen.getByRole('search', { name: 'Buscar productos' }));
    expect(mocks.searchProductsInDB).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, 'SKU 90001{Enter}');

    await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1));
    expect(mocks.searchProductsInDB).toHaveBeenCalledWith('SKU 90001', 'all', null, { eligible: expect.any(Function) });
    expect(input).toHaveAttribute('enterKeyHint', 'search');
  });

  it('keeps the last applied results while editing and updates them on the next search', async () => {
    mocks.searchProductsInDB
      .mockResolvedValueOnce([{ id: 'water', name: 'Agua mineral', price: 10, stock: 5 }])
      .mockResolvedValueOnce([{ id: 'soda', name: 'Coca Cola 600', price: 20, stock: 5 }]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });

    fireEvent.change(input, { target: { value: 'agua' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(await screen.findByText('Agua mineral')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Coca Cola 600' } });
    expect(screen.getByText('Agua mineral')).toBeInTheDocument();
    expect(screen.getByText('Consulta aplicada: «agua». Pulsa Buscar para aplicar el texto editado.')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(await screen.findByText('Coca Cola 600')).toBeInTheDocument();
    expect(screen.queryByText('Agua mineral')).not.toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);
  });

  it.each(['keyboard', 'spaces', 'button'])('clears an applied text search with %s and keeps the catalog filters', async (method) => {
    const user = userEvent.setup();
    mocks.catalogState.filters = { status: 'active', categoryId: 'medical' };
    mocks.catalogState.hasMore = true;
    const product = { id: 'venda', name: 'Venda elástica', categoryId: 'medical', isActive: true, price: 20, stock: 9 };
    const other = { id: 'gauze', name: 'Gasa estéril', categoryId: 'medical', isActive: true, price: 10, stock: 5 };
    mocks.searchProductsInDB.mockResolvedValueOnce([product]);
    render(<ProductList products={[product, other]} categories={[{ id: 'medical', name: 'Material médico' }]} isLoading={false} />);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });
    await user.type(input, 'Venda elástica{Enter}');
    await waitFor(() => expect(screen.queryByText('Gasa estéril')).not.toBeInTheDocument());
    expect(screen.getByText('Venda elástica')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: 'Venda editada' } });
    expect(screen.getByText(/Pulsa Buscar para aplicar el texto editado/)).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);

    if (method === 'keyboard') {
      await user.click(input);
      await user.keyboard('{Control>}a{/Control}{Backspace}');
    } else if (method === 'spaces') {
      fireEvent.change(input, { target: { value: '   ' } });
    } else {
      await user.click(screen.getByRole('button', { name: 'Limpiar búsqueda' }));
    }

    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.getByText('Venda elástica')).toBeInTheDocument();
    expect(screen.getByText('Gasa estéril')).toBeInTheDocument();
    expect(screen.queryByText(/Pulsa Buscar para aplicar el texto editado/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cargar más productos' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filtrar por estado' })).toHaveValue('active');
    expect(screen.getByRole('combobox', { name: 'Filtrar por categoría' })).toHaveValue('category:medical');
    expect(mocks.catalogState.setFilters).not.toHaveBeenCalled();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'])('ignores a pending search that later %ss after keyboard deletion', async (outcome) => {
    const user = userEvent.setup();
    const pending = createDeferred();
    mocks.searchProductsInDB.mockReturnValueOnce(pending.promise);
    const products = [{ id: 'page', name: 'Producto paginado', price: 10, stock: 5 }];
    render(<ProductList products={products} categories={[]} isLoading={false} />);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });
    await user.type(input, 'pendiente{Enter}');
    expect(screen.getByText('Buscando productos...')).toBeInTheDocument();
    await user.keyboard('{Control>}a{/Control}{Backspace}');
    expect(input).toHaveValue('');
    expect(screen.getByText('Producto paginado')).toBeInTheDocument();
    expect(screen.queryByText('Buscando productos...')).not.toBeInTheDocument();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      if (outcome === 'resolve') pending.resolve([{ id: 'old', name: 'Respuesta tardía', price: 10, stock: 1 }]);
      else pending.reject(new Error('Error tardío'));
    });
    expect(screen.getByText('Producto paginado')).toBeInTheDocument();
    expect(screen.queryByText('Respuesta tardía')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Pulsa Buscar para aplicar el texto editado/)).not.toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('offers all, uncategorized, and active category filters with a non-ID sentinel', () => {
    render(<ProductList products={[]} categories={[{ id: 'drinks', name: 'Bebidas' }]} isLoading={false} />);
    const categoryFilter = screen.getByRole('combobox', { name: 'Filtrar por categoría' });

    expect(screen.getByRole('option', { name: 'Todas las categorías' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Sin categoría' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Bebidas' })).toBeInTheDocument();
    fireEvent.change(categoryFilter, { target: { value: 'inventory:uncategorized' } });

    expect(mocks.catalogState.setFilters).toHaveBeenCalledWith({
      categoryId: { type: 'uncategorized' }
    });
    expect(mocks.searchProductsInDB).not.toHaveBeenCalled();
  });

  it('keeps the search input and filters available while a search is pending without results', () => {
    mocks.searchProductsInDB.mockReturnValueOnce(createDeferred().promise);
    render(<ProductList products={[]} categories={[{ id: 'drinks', name: 'Bebidas' }]} isLoading={false} />);

    const input = screen.getByRole('textbox', { name: 'Buscar productos' });
    fireEvent.change(input, { target: { value: 'lento' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(input).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filtrar por estado' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filtrar por categoría' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Limpiar búsqueda' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Buscando productos...');
  });

  it('recovers from a search timeout and retries the applied term, not the edited text', async () => {
    vi.useFakeTimers();
    mocks.searchProductsInDB
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce([{ id: 'recovered', name: 'Resultado recuperado', price: 10, stock: 5 }]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'lento' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(screen.getByRole('status')).toHaveTextContent('Buscando productos...');
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    vi.useRealTimers();

    expect(screen.getByRole('alert')).toHaveTextContent('No se pudieron buscar los productos. Intenta nuevamente.');
    expect(screen.getByRole('textbox', { name: 'Buscar productos' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'todavía sin enviar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    expect(await screen.findByText('Resultado recuperado')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);
    expect(mocks.searchProductsInDB).toHaveBeenLastCalledWith('lento', 'all', null, { eligible: expect.any(Function) });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a search error after rejection and retries successfully', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.searchProductsInDB
      .mockRejectedValueOnce(new Error('internal database details'))
      .mockResolvedValueOnce([{ id: 'retry-result', name: 'Resultado reintentado', price: 10, stock: 5 }]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'agua' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudieron buscar los productos. Intenta nuevamente.');
    expect(screen.queryByText('internal database details')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    expect(await screen.findByText('Resultado reintentado')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
  });

  it('clears a pending query, restores the paged catalog, and skips an empty search', () => {
    mocks.searchProductsInDB.mockReturnValueOnce(createDeferred().promise);
    const products = [{ id: 'page', name: 'Producto paginado', price: 10, stock: 5 }];
    render(<ProductList products={products} categories={[]} isLoading={false} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'pendiente' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(screen.getByRole('status')).toHaveTextContent('Buscando productos...');

    fireEvent.click(screen.getByRole('button', { name: 'Limpiar búsqueda' }));

    expect(screen.getByRole('textbox', { name: 'Buscar productos' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Buscar productos' })).toHaveFocus();
    expect(screen.getByText('Producto paginado')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
  });

  it('runs a fresh search when filters change during a pending query', async () => {
    const firstRequest = createDeferred();
    const secondRequest = createDeferred();
    mocks.searchProductsInDB
      .mockReturnValueOnce(firstRequest.promise)
      .mockReturnValueOnce(secondRequest.promise)
      .mockResolvedValueOnce([
        { id: 'inactive', name: 'Resultado inactivo', categoryId: 'drinks', isActive: false, price: 10, stock: 5 },
        { id: 'wrong-category', name: 'Resultado de otra categoría', categoryId: 'food', isActive: false, price: 10, stock: 5 }
      ]);
    mocks.catalogState.setFilters.mockImplementation((patch) => {
      mocks.catalogState.filters = { ...mocks.catalogState.filters, ...patch };
    });
    const props = { products: [], categories: [{ id: 'drinks', name: 'Bebidas' }], isLoading: false };
    const { rerender } = render(<ProductList {...props} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'filtro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Filtrar por estado' }), { target: { value: 'inactive' } });
    rerender(<ProductList {...props} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Filtrar por categoría' }), { target: { value: 'category:drinks' } });
    rerender(<ProductList {...props} />);

    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(3);
    expect(mocks.searchProductsInDB).toHaveBeenLastCalledWith('filtro', 'inactive', 'drinks', { eligible: expect.any(Function) });
    expect(await screen.findByText('Resultado inactivo')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filtrar por estado' })).toHaveValue('inactive');
    expect(screen.getByRole('combobox', { name: 'Filtrar por categoría' })).toHaveValue('category:drinks');
    expect(screen.queryByText('Resultado de otra categoría')).not.toBeInTheDocument();

    await act(async () => {
      firstRequest.resolve([{ id: 'stale-first', name: 'Respuesta de filtro anterior', categoryId: 'drinks', isActive: false, price: 10, stock: 5 }]);
      secondRequest.resolve([{ id: 'stale-second', name: 'Respuesta de filtro intermedio', categoryId: 'drinks', isActive: false, price: 10, stock: 5 }]);
      await Promise.resolve();
    });
    expect(screen.getByText('Resultado inactivo')).toBeInTheDocument();
    expect(screen.queryByText('Respuesta de filtro anterior')).not.toBeInTheDocument();
    expect(screen.queryByText('Respuesta de filtro intermedio')).not.toBeInTheDocument();
  });

  it('shows an empty state, not an error, when search has no matches', async () => {
    mocks.searchProductsInDB.mockResolvedValueOnce([]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'sin coincidencias' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));

    expect(await screen.findByText('No se encontraron productos')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('restores catalog pagination after clearing a completed search', async () => {
    mocks.catalogState.hasMore = true;
    mocks.searchProductsInDB.mockResolvedValueOnce([
      { id: 'search', name: 'Producto encontrado', price: 10, stock: 5 }
    ]);
    const props = { products: [{ id: 'page', name: 'Producto paginado', price: 10, stock: 5 }], categories: [], isLoading: false };
    render(<ProductList {...props} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'encontrado' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(await screen.findByText('Producto encontrado')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Limpiar búsqueda' }));

    expect(screen.getByText('Producto paginado')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cargar más productos' }));
    expect(mocks.catalogState.fetchPage).toHaveBeenCalledWith('next');
  });
});

describe('ProductList contextual cards', () => {
  it('keeps recorded pharmacy presentation when the business changes rubro', () => {
    const product = {
      id: 'context-switch',
      name: 'Producto con historial farmacéutico',
      rubroContext: 'farmacia',
      isActive: true,
      trackStock: true,
      stock: 2,
      unit: 'pza',
      saleType: 'unit',
      barcode: '7500000000111',
      metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg', status: 'confirmed', fraction: 'VI' } },
      activeSubstance: 'Paracetamol'
    };
    mocks.activeRubros = ['farmacia'];
    const view = render(<ProductList products={[product]} categories={[]} isLoading={false} />);
    const card = () => screen.getByRole('article');
    expect(within(card()).getByText('Concentración')).toBeInTheDocument();
    expect(within(card()).getByText('Paracetamol')).toBeInTheDocument();

    mocks.activeRubros = ['abarrotes'];
    view.rerender(<ProductList products={[product]} categories={[]} isLoading={false} />);
    expect(within(card()).getByText('Concentración')).toBeInTheDocument();
    expect(within(card()).getByText('Paracetamol')).toBeInTheDocument();
    expect(within(card()).getByText('Código de barras')).toBeInTheDocument();
  });

  it('shows a legacy medicine expiry alert from product evidence through ambiguous and grocery contexts', () => {
    const expiryDate = new Date(Date.now() + (24 * 60 * 60 * 1000)).toISOString().slice(0, 10);
    const product = {
      id: 'legacy-medicine-expiry',
      name: 'Medicamento heredado',
      isActive: true,
      trackStock: true,
      stock: 4,
      expiryDate,
      metadata: { pharmacy: { kind: 'medicine', status: 'pending' } }
    };
    mocks.activeRubros = ['farmacia', 'apparel'];
    const view = render(<ProductList products={[product]} categories={[]} isLoading={false} />);
    const card = () => screen.getByRole('article');

    expect(within(card()).getByRole('alert')).toHaveTextContent(/Caduca en \d+ días/);
    expect(within(card()).getByText('Próxima caducidad')).toBeInTheDocument();

    mocks.activeRubros = ['abarrotes'];
    view.rerender(<ProductList products={[{ ...product, rubroContext: 'farmacia' }]} categories={[]} isLoading={false} />);
    expect(within(card()).getByRole('alert')).toHaveTextContent(/Caduca en \d+ días/);
    expect(within(card()).getByText('Próxima caducidad')).toBeInTheDocument();
  });

  it('shows a configured shelf-life policy without a concrete expiry date or invented alert', async () => {
    mocks.activeRubros = ['verduleria/fruteria'];
    render(<ProductList products={[{
      id: 'produce-shelf-life-policy',
      name: 'Manzana con vida útil configurada',
      rubroContext: 'verduleria/fruteria',
      isActive: true,
      trackStock: true,
      stock: 4,
      expirationMode: 'SHELF_LIFE',
      shelfLifeValue: 5,
      shelfLifeUnit: 'days',
      expiryDate: null
    }]} categories={[]} isLoading={false} />);

    const card = within(screen.getByRole('article'));
    expect(await card.findByText('5 días')).toBeInTheDocument();
    expect(card.getByText('Vida útil')).toBeInTheDocument();
    expect(card.queryByText('Próxima caducidad')).not.toBeInTheDocument();
    expect(card.queryByText(/Caducado|Caduca en|Caduca hoy/)).not.toBeInTheDocument();
    expect(card.queryByText('Consumo recomendado')).not.toBeInTheDocument();
  });

  it('does not show residual expiry dates for apparel without an applicable visual or operational policy', () => {
    const yesterday = new Date(Date.now() - (24 * 60 * 60 * 1000)).toISOString().slice(0, 10);
    mocks.activeRubros = ['apparel'];
    render(<ProductList products={[
      { id: 'apparel-none', name: 'Prenda con fecha residual', rubroContext: 'apparel', isActive: true, trackStock: true, stock: 2, expirationMode: 'NONE', expiryDate: yesterday },
      { id: 'apparel-strict', name: 'Prenda con política incompatible', rubroContext: 'apparel', isActive: true, trackStock: true, stock: 2, expirationMode: 'STRICT', expiryDate: yesterday },
      { id: 'apparel-shelf-life', name: 'Prenda con vida útil residual', rubroContext: 'apparel', isActive: true, trackStock: true, stock: 2, expirationMode: 'SHELF_LIFE', shelfLifeValue: 4, shelfLifeUnit: 'weeks', expiryDate: yesterday }
    ]} categories={[]} isLoading={false} />);

    expect(screen.queryByText('Próxima caducidad')).not.toBeInTheDocument();
    expect(screen.queryByText('Vida útil')).not.toBeInTheDocument();
    expect(screen.queryByText(/Caducado|Caduca en/)).not.toBeInTheDocument();
    expect(screen.queryByText(`${yesterday.slice(8, 10)}/${yesterday.slice(5, 7)}/${yesterday.slice(0, 4)}`)).not.toBeInTheDocument();
  });

  it('distinguishes unknown, zero, committed and untracked inventory', () => {
    render(<ProductList products={[
      { id: 'unknown-stock', name: 'Stock desconocido', trackStock: true, unit: 'pza', isActive: true },
      { id: 'zero-stock', name: 'Stock cero', trackStock: true, unit: 'pza', stock: 0, committedStock: 0, isActive: true },
      { id: 'committed-stock', name: 'Stock comprometido', trackStock: true, unit: 'pza', stock: 4, committedStock: 4, isActive: true },
      { id: 'untracked-stock', name: 'Sin control', trackStock: false, stock: 0, isActive: true }
    ]} categories={[]} isLoading={false} />);

    const cards = screen.getAllByRole('article');
    expect(within(cards[0]).getByText('Disponible').nextElementSibling).toHaveTextContent('Sin dato');
    expect(within(cards[1]).getByText('Disponible').nextElementSibling).toHaveTextContent('0 pza');
    expect(within(cards[1]).getByText('Agotado')).toBeInTheDocument();
    expect(within(cards[2]).getByText('Disponible').nextElementSibling).toHaveTextContent('0 pza');
    expect(within(cards[2]).getByText('Sin existencia disponible · todo comprometido')).toBeInTheDocument();
    expect(within(cards[2]).queryByText('Agotado')).not.toBeInTheDocument();
    expect(within(cards[3]).getByText('Disponible').nextElementSibling).toHaveTextContent('Sin seguimiento');
    expect(within(cards[3]).queryByText('Agotado')).not.toBeInTheDocument();
  });

  it('preserves near-expiry and low-stock warnings for STRICT products with current lots', async () => {
    const expiry = new Date();
    expiry.setUTCDate(expiry.getUTCDate() + 3);
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValueOnce([{
      id: 'strict-near-lot', productId: 'strict-near-low', stock: 2, committedStock: 0,
      isActive: true, expiryDate: expiry.toISOString().slice(0, 10)
    }]);
    mocks.getProductAlerts.mockReturnValue({ isLowStock: true });
    render(<ProductList products={[{
      id: 'strict-near-low', name: 'Medicamento con lote próximo', isActive: true,
      stock: 2, committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    }]} categories={[]} isLoading={false} />);

    expect(mocks.getProductAlerts).toHaveBeenCalledWith(expect.objectContaining({ id: 'strict-near-low' }));
    const card = within(screen.getByRole('article'));
    expect(await card.findByText(/Caduca en \d+ días/)).toBeInTheDocument();
    expect(card.getByText('Stock bajo')).toBeInTheDocument();
    expect(card.getByText('Vigentes para venta 2 · vencidas 0')).toBeInTheDocument();
    expect(card.queryByText('Agotado')).not.toBeInTheDocument();
  });

  it('keeps pending STRICT lot projections visible without rendering their counts as final', async () => {
    const expiry = new Date();
    expiry.setUTCDate(expiry.getUTCDate() + 3);
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValueOnce([{
      id: 'strict-pending-lot', productId: 'strict-pending', stock: 2, committedStock: 0,
      isActive: true, syncStatus: 'pending', expiryDate: expiry.toISOString().slice(0, 10)
    }]);
    mocks.getProductAlerts.mockReturnValue({ isLowStock: true });
    render(<ProductList products={[{
      id: 'strict-pending', name: 'Medicamento con lote pendiente', isActive: true,
      stock: 2, committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    }]} categories={[]} isLoading={false} />);

    const card = within(screen.getByRole('article'));
    expect(await card.findByText('Existencias por verificar')).toBeInTheDocument();
    expect(card.getByText('Existencias de lotes por verificar')).toBeInTheDocument();
    expect(await card.findByText(/Caduca en \d+ días/)).toBeInTheDocument();
    expect(card.getByText('Stock bajo')).toBeInTheDocument();
    expect(card.queryByText('Vigentes para venta 2 · vencidas 0')).not.toBeInTheDocument();
  });

  it('distingue stock físico, aritmético y lotes vigentes/vencidos sin cambiar el precio', async () => {
    const today = new Date();
    const dateAt = (offsetDays) => {
      const date = new Date(today);
      date.setDate(date.getDate() + offsetDays);
      return date.toISOString().slice(0, 10);
    };
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValueOnce([
      { id: 'expired-18', productId: 'qa-cad-med-b', stock: 18, committedStock: 0, isActive: true, expiryDate: dateAt(-6) },
      { id: 'current-10-a', productId: 'qa-cad-med-b', stock: 10, committedStock: 0, isActive: true, expiryDate: dateAt(38) },
      { id: 'current-10-b', productId: 'qa-cad-med-b', stock: 10, committedStock: 0, isActive: true, expiryDate: dateAt(39) },
      { id: 'current-4', productId: 'qa-cad-med-b', stock: 4, committedStock: 0, isActive: true, expiryDate: dateAt(198) }
    ]);
    render(<ProductList products={[{
      id: 'qa-cad-med-b', name: 'QA-CAD-MED-B', isActive: true, price: 9.96,
      stock: 42, committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    }]} categories={[]} isLoading={false} />);

    const card = screen.getByRole('article');
    expect(await within(card).findByText('24 vigentes para venta · 18 vencidas')).toBeInTheDocument();
    expect(within(card).getByText('Disponibilidad aritmética').nextElementSibling).toHaveTextContent('42');
    expect(within(card).getByText('Físicas 42 · Comprometido 0')).toBeInTheDocument();
    expect(within(card).getByText('Vigentes para venta 24 · vencidas 18')).toBeInTheDocument();
    expect(within(card).getByText('$9.96')).toBeInTheDocument();
    expect(within(card).queryByText('Agotado')).not.toBeInTheDocument();
  });

  it('no representa como agotado un producto STRICT sin lotes registrados', async () => {
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValueOnce([]);
    render(<ProductList products={[{
      id: 'strict-without-lots', name: 'Sin lotes QA', isActive: true, price: 9.96,
      stock: 0, committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    }]} categories={[]} isLoading={false} />);

    const card = screen.getByRole('article');
    expect(await within(card).findByText('Sin lotes registrados · existencia por verificar')).toBeInTheDocument();
    expect(within(card).queryByText('Agotado')).not.toBeInTheDocument();
  });

  it('uses the batched variant summary and keeps a single direct variant action', async () => {
    const onManageBatches = vi.fn();
    mocks.activeRubros = ['apparel'];
    mocks.queryBatchesByProductIdsAndActive.mockResolvedValue([
      { id: 'variant-a', productId: 'shirt', isActive: true, attributes: { talla: 'M', color: 'Azul' } },
      { id: 'variant-b', productId: 'shirt', isActive: true, attributes: { talla: 'S', color: 'Rojo' } },
      { id: 'legacy-size', productId: 'shirt', isActive: true, attributes: { talla: 'L' } },
      { id: 'legacy-color', productId: 'shirt', isActive: true, attributes: { color: 'Negro' } }
    ]);
    render(<ProductList products={[{
      id: 'shirt', name: 'Camisa', rubroContext: 'apparel', hasVariants: true, trackStock: true,
      stock: 3, isActive: true, sku: 'CAM-01'
    }]} categories={[]} isLoading={false} canManageInventory onManageBatches={onManageBatches} />);

    await waitFor(() => expect(mocks.queryBatchesByProductIdsAndActive).toHaveBeenCalledWith(['shirt']));
    const card = screen.getByRole('article');
    expect(await within(card).findByText('L, M, S')).toBeInTheDocument();
    expect(within(card).getByText('Azul, Negro, Rojo')).toBeInTheDocument();
    expect(within(card).getByText('Combinaciones completas')).toBeInTheDocument();
    expect(within(card).getByText('Registros históricos parciales')).toBeInTheDocument();
    expect(within(card).getAllByText('SKU: CAM-01')).toHaveLength(1);
    expect(within(card).queryByText('SKU', { exact: true })).not.toBeInTheDocument();
    expect(within(card).queryByText('CAM-01', { exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ver variantes' }));
    expect(onManageBatches).toHaveBeenCalledWith('shirt');
    expect(screen.queryByRole('button', { name: 'Lotes e historial' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '＋ Agregar existencia' })).toBeInTheDocument();
  });

  it('keeps authorized waste available to an ambiguous recipe product without bypassing permission or review gates', () => {
    const recipeProduct = {
      id: 'legacy-recipe', name: 'Platillo heredado', isActive: true, trackStock: true, stock: 3,
      recipe: [{ ingredientId: 'rice', quantity: 1 }]
    };
    mocks.activeRubros = ['food_service', 'abarrotes'];
    const view = render(<ProductList products={[recipeProduct]} categories={[]} isLoading={false} canManageInventory />);
    expect(screen.getByRole('button', { name: 'Merma' })).toBeInTheDocument();

    view.rerender(<ProductList products={[{ ...recipeProduct, isActive: false }]} categories={[]} isLoading={false} canManageInventory />);
    expect(screen.queryByRole('button', { name: 'Merma' })).not.toBeInTheDocument();

    view.rerender(<ProductList products={[recipeProduct]} categories={[]} isLoading={false} canManageInventory={false} />);
    expect(screen.queryByRole('button', { name: 'Merma' })).not.toBeInTheDocument();

    view.rerender(<ProductList products={[recipeProduct]} categories={[]} isLoading={false} canManageInventory reviewOnly />);
    expect(screen.queryByRole('button', { name: 'Merma' })).not.toBeInTheDocument();
  });

  it('keeps destructive and status actions in an accessible disclosure with Escape and focus restoration', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    const onToggleStatus = vi.fn();
    const onEdit = vi.fn();
    const product = { id: 'menu-item', name: 'Producto con menú', trackStock: false, isActive: true, stock: 9 };
    render(<ProductList
      products={[product]}
      categories={[]}
      isLoading={false}
      canManageProducts
      canDeleteProducts
      onEdit={onEdit}
      onDelete={onDelete}
      onToggleStatus={onToggleStatus}
    />);

    const trigger = screen.getByRole('button', { name: 'Más acciones para Producto con menú' });
    const edit = screen.getByRole('button', { name: 'Editar' });
    expect(trigger).toHaveTextContent(/^⋯$/);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Desactivar producto' })).not.toBeInTheDocument();

    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(trigger.getAttribute('aria-controls'))).toBeVisible();
    const statusAction = screen.getByRole('button', { name: 'Desactivar producto' });
    await user.tab();
    expect(statusAction).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Eliminar producto' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(statusAction).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    await user.keyboard(' ');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.click(edit);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(product);
    expect(onToggleStatus).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(edit).toHaveFocus();

    await user.click(trigger);
    await user.click(screen.getByRole('heading', { name: 'Producto con menú' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(onToggleStatus).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();

    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Desactivar producto' }));
    expect(onToggleStatus).toHaveBeenCalledExactlyOnceWith(product);
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Eliminar producto' }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(product);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ProductList inventory entry availability', () => {
  const medicine = (overrides = {}) => ({
    id: 'medicine-vi', name: 'Medicamento VI', trackStock: true, isActive: true,
    recipe: [], batchManagement: { enabled: true },
    metadata: { pharmacy: { kind: 'medicine', fraction: 'VI', status: 'confirmed' } },
    ...overrides
  });

  it.each(['Free/Local', 'PRO/Nube'])('offers and opens the medicine receipt form for %s', async () => {
    render(<ProductList products={[medicine()]} categories={[]} isLoading={false} />);

    const receive = screen.getByRole('button', { name: '＋ Recibir medicamento' });
    expect(receive).toBeEnabled();
    fireEvent.click(receive);
    expect(await screen.findByRole('dialog', { name: 'Recepción de medicamento' }))
      .toHaveTextContent('Medicamento VI');
  });

  it.each([
    ['recipe: []', { recipe: [] }, true],
    ['recipe: null', { recipe: null }, true],
    ['recipe ausente', { recipe: undefined }, true],
    ['recipe con ingredientes', { recipe: [{ ingredientId: 'ingredient-1', quantity: 1 }] }, false]
  ])('matches service recipe semantics for %s', (_label, recipe, visible) => {
    const product = medicine(recipe);
    if (recipe.recipe === undefined) delete product.recipe;
    render(<ProductList products={[product]} categories={[]} isLoading={false} />);

    const button = screen.queryByRole('button', { name: '＋ Recibir medicamento' });
    expect(Boolean(button)).toBe(visible);
  });

  it.each(['I', 'II', 'III'])('keeps controlled fraction %s inactive and its receipt action disabled', (fraction) => {
    render(<ProductList products={[medicine({
      isActive: false,
      metadata: { pharmacy: { kind: 'medicine', fraction, status: 'confirmed' } }
    })]} categories={[]} isLoading={false} />);
    expect(screen.getByRole('button', { name: '＋ Recibir medicamento' })).toBeDisabled();
  });

  it('keeps pending and inactive products disabled, and offers regular stock to a pharmacy other item', () => {
    const pending = medicine({ isActive: false, metadata: { pharmacy: { kind: 'medicine', status: 'pending' } } });
    const other = medicine({ id: 'thermometer', name: 'Termómetro', metadata: { pharmacy: { kind: 'other', status: 'confirmed' } } });
    render(<ProductList products={[pending, other]} categories={[]} isLoading={false} />);

    expect(screen.getByRole('button', { name: '＋ Recibir medicamento' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '＋ Agregar existencia' })).toBeEnabled();
  });

  it('does not offer stock entries without tracking, for recipe dishes, or without inventory permission', () => {
    const products = [
      medicine({ id: 'not-tracked', trackStock: false }),
      medicine({ id: 'recipe-dish', recipe: [{ ingredientId: 'rice', quantity: 1 }] }),
      medicine({ id: 'general', metadata: {} })
    ];
    const { rerender } = render(<ProductList products={products} categories={[]} isLoading={false} canManageInventory={true} />);
    expect(screen.queryByRole('button', { name: '＋ Recibir medicamento' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '＋ Agregar existencia' })).toBeEnabled();
    rerender(<ProductList products={[medicine()]} categories={[]} isLoading={false} canManageInventory={false} />);
    expect(screen.queryByRole('button', { name: '＋ Recibir medicamento' })).not.toBeInTheDocument();
  });
});

describe('ProductList contextual review from Lía', () => {
  it('keeps the selected product when prior search state exists and hides catalog controls', async () => {
    mocks.catalogState.hasMore = true;
    mocks.searchProductsInDB.mockResolvedValueOnce([{
      id: 'search-result', name: 'Resultado de otra búsqueda', price: 10, cost: 5, stock: 1, isActive: true
    }]);
    const { rerender } = render(<ProductList
      products={[{ id: 'catalog-product', name: 'Producto del catálogo', price: 10, cost: 5, stock: 1, isActive: true }]}
      categories={[{ id: 'drinks', name: 'Bebidas' }]}
      isLoading={false}
    />);

    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'otra búsqueda' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(await screen.findByText('Resultado de otra búsqueda')).toBeInTheDocument();

    rerender(<ProductList
      products={[{ id: 'focused-product', name: 'Producto enfocado', price: 10, cost: 5, stock: 1, isActive: true }]}
      categories={[{ id: 'drinks', name: 'Bebidas' }]}
      isLoading={false}
      reviewOnly
    />);

    expect(screen.getByText('Producto enfocado')).toBeInTheDocument();
    expect(screen.queryByText('Resultado de otra búsqueda')).not.toBeInTheDocument();
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
    expect(mocks.catalogState.setFilters).not.toHaveBeenCalled();
  });

  it('shows the current catalog cost and keeps the focused product in read-only mode', () => {
    render(<ProductList
      products={[{
        id: 'product-review-1',
        name: 'Producto revisado',
        price: 100,
        cost: 73.5,
        stock: 4,
        isActive: true,
        trackStock: false
      }]}
      categories={[]}
      isLoading={false}
      reviewOnly
      historicalCostReview
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      onToggleStatus={vi.fn()}
    />);

    expect(screen.getByText('Costo registrado actualmente en el catálogo')).toBeInTheDocument();
    expect(screen.getByText('$73.50')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Editar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Eliminar' })).not.toBeInTheDocument();
    expect(screen.queryByText('Activo')).not.toBeInTheDocument();
  });

  it('does not display a missing catalog cost as zero', () => {
    render(<ProductList
      products={[{
        id: 'product-review-2',
        name: 'Costo incompleto',
        price: 100,
        cost: null,
        stock: 0,
        isActive: true,
        trackStock: false
      }]}
      categories={[]}
      isLoading={false}
      reviewOnly
    />);

    expect(screen.getByText('Costo actual del catálogo')).toBeInTheDocument();
    expect(screen.getByText('No disponible')).toBeInTheDocument();
  });
});


it('F-04 finds sellable inventory after 60 ingredients using indexed search', async () => {
  const database = new Dexie(`f04-inventory-${crypto.randomUUID()}`, { indexedDB, IDBKeyRange });
  database.version(1).stores({ menu: 'id, name_lower, *search_tokens, barcode_normalized, sku_normalized, *search_ngrams' });
  try {
    await database.open();
    await database.table('menu').bulkPut(Array.from({ length: 65 }, (_, i) => {
      const product = { id: String(i).padStart(3, '0'), name: `QA AGUA ${String(i).padStart(3, '0')}`,
        isActive: true, productType: i < 60 ? 'ingredient' : 'sellable', categoryId: 'drinks', price: 10, stock: 5 };
      return { ...product, ...buildProductSearchFields(product) };
    }));
    mocks.catalogState.filters = { status: 'active', categoryId: 'drinks' };
    mocks.searchProductsInDB.mockImplementation((term, status, category, options) =>
      searchProductsInTable(database.table('menu'), term, status, 50, category, options));
    render(<ProductList products={[]} categories={[{ id: 'drinks', name: 'Bebidas' }]} isLoading={false} />);
    fireEvent.change(screen.getByPlaceholderText(/buscar/i), { target: { value: 'QA AGUA' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    await waitFor(() => expect(screen.getByText('QA AGUA 064')).toBeInTheDocument(), { timeout: 1000 });
    for (let i = 60; i < 65; i++) expect(screen.getByText(`QA AGUA 0${i}`)).toBeInTheDocument();
  } finally { cleanup(); await database.delete(); }
});

it('ignores an older submitted response and restores pagination when cleared', async () => {
  const oldRequest = createDeferred();
  mocks.searchProductsInDB.mockResolvedValueOnce([{ id: 'seed', name: 'Seed result', price: 10, stock: 5 }]);
  const props = { products: [{ id: 'page', name: 'Paged catalog', price: 10, stock: 5 }], categories: [], isLoading: false };
  render(<ProductList {...props} />);
  const input = screen.getByPlaceholderText(/buscar/i);
  fireEvent.change(input, { target: { value: 'seed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
  expect(await screen.findByText('Seed result')).toBeInTheDocument();

  mocks.searchProductsInDB.mockReturnValueOnce(oldRequest.promise);
  fireEvent.change(input, { target: { value: 'old' } });
  fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
  await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2));

  mocks.searchProductsInDB.mockResolvedValueOnce([{ id: 'new', name: 'New result', price: 10, stock: 5 }]);
  fireEvent.change(input, { target: { value: 'new' } });
  fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
  expect(await screen.findByText('New result')).toBeInTheDocument();
  await act(async () => {
    oldRequest.resolve([{ id: 'old', name: 'Old result', price: 10, stock: 5 }]);
    await Promise.resolve();
  });
  await waitFor(() => expect(screen.getByText('New result')).toBeInTheDocument());
  expect(screen.queryByText('Old result')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Limpiar búsqueda' }));
  expect(await screen.findByText('Paged catalog')).toBeInTheDocument();
});

describe('F06: visible catalog count and page exhaustion', () => {
  it('counts only displayed products and hides the control when pages are exhausted', () => {
    const products = [
      { id: 'a', name: 'Producto A', price: 10, cost: 5, stock: 1 },
      { id: 'b', name: 'Producto B', price: 20, cost: 10, stock: 1 }
    ];
    const { rerender } = render(<ProductList products={[]} categories={[]} isLoading={false} />);
    expect(screen.getByText('0 productos mostrados')).toBeInTheDocument();
    mocks.catalogState.hasMore = true;
    rerender(<ProductList products={products.slice(0, 1)} categories={[]} isLoading={false} />);
    expect(screen.getByText('1 producto mostrado')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cargar más productos' }));
    expect(mocks.catalogState.fetchPage).toHaveBeenCalledWith('next');
    mocks.catalogState.isLoading = true;
    rerender(<ProductList products={products.slice(0, 1)} categories={[]} isLoading={false} />);
    expect(screen.getByRole('button', { name: 'Cargando...' })).toBeDisabled();
    mocks.catalogState.isLoading = false;
    mocks.catalogState.hasMore = false;
    rerender(<ProductList products={products} categories={[]} isLoading={false} />);
    expect(screen.getByText('2 productos mostrados')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
  });
});

describe('F06: pharmacy filter pagination', () => {
  it.each(['keyboard', 'spaces', 'button'])('keeps the pharmacy-only result when text is cleared via %s', async (method) => {
    const user = userEvent.setup();
    mocks.activeRubros = ['farmacia'];
    mocks.catalogState.filters = { status: 'active', categoryId: 'medical' };
    mocks.catalogState.hasMore = true;
    laboratoryCatalog.rows = [{ id: 'lab-a', name: 'Laboratorio QA', isActive: true }];
    const pharmacyProduct = { id: 'med', name: 'Medicamento filtrado', categoryId: 'medical', isActive: true, price: 20, stock: 9 };
    const pending = createDeferred();
    mocks.searchProductsInDB
      .mockResolvedValueOnce([pharmacyProduct])
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([pharmacyProduct]);
    render(<ProductList products={[{ id: 'page', name: 'Catálogo sin filtro de farmacia', price: 10, stock: 1 }]} categories={[{ id: 'medical', name: 'Material médico' }]} isLoading={false} />);
    fireEvent.click(screen.getByText('Filtros de farmacia'));
    fireEvent.change(screen.getByLabelText('Forma farmacéutica'), { target: { value: 'tablet' } });
    fireEvent.change(screen.getByLabelText('Concentración'), { target: { value: '500 mg' } });
    fireEvent.change(screen.getByLabelText('Presentación'), { target: { value: '10 tabletas' } });
    fireEvent.change(screen.getByLabelText('Laboratorio'), { target: { value: 'lab-a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Aplicar filtros' }));
    expect(await screen.findByText('Medicamento filtrado')).toBeInTheDocument();
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });
    await user.type(input, 'venda{Enter}');
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);

    if (method === 'keyboard') {
      await user.keyboard('{Control>}a{/Control}{Backspace}');
    } else if (method === 'spaces') {
      fireEvent.change(input, { target: { value: '   ' } });
    } else {
      await user.click(screen.getByRole('button', { name: 'Limpiar búsqueda' }));
    }
    expect(await screen.findByText('Medicamento filtrado')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(3);
    expect(mocks.searchProductsInDB).toHaveBeenLastCalledWith('', 'active', 'medical', {
      pharmacySearch: true,
      pharmacyFilters: { dosageFormCode: 'tablet', concentration: '500 mg', presentation: '10 tabletas', laboratoryId: 'lab-a' },
      eligible: expect.any(Function)
    });
    expect(input).toHaveValue('');
    expect(screen.getByLabelText('Forma farmacéutica')).toHaveValue('tablet');
    expect(screen.getByLabelText('Concentración')).toHaveValue('500 mg');
    expect(screen.getByLabelText('Presentación')).toHaveValue('10 tabletas');
    expect(screen.getByLabelText('Laboratorio')).toHaveValue('lab-a');
    expect(screen.getByRole('combobox', { name: 'Filtrar por estado' })).toHaveValue('active');
    expect(screen.getByRole('combobox', { name: 'Filtrar por categoría' })).toHaveValue('category:medical');
    expect(screen.queryByText('Catálogo sin filtro de farmacia')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Pulsa Buscar para aplicar el texto editado/)).not.toBeInTheDocument();
    await act(async () => pending.resolve([{ ...pharmacyProduct, id: 'late', name: 'Resultado tardío de texto' }]));
    expect(screen.queryByText('Resultado tardío de texto')).not.toBeInTheDocument();
    expect(screen.getByText('Medicamento filtrado')).toBeInTheDocument();
    expect(mocks.catalogState.setFilters).not.toHaveBeenCalled();
  });

  it('restarts an invalidated pharmacy-only request when an unsubmitted draft is cleared', async () => {
    mocks.activeRubros = ['farmacia'];
    const pending = createDeferred();
    mocks.searchProductsInDB
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([{ id: 'fresh', name: 'Resultado farmacia vigente', price: 10, stock: 2 }]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    fireEvent.click(screen.getByText('Filtros de farmacia'));
    fireEvent.change(screen.getByLabelText('Forma farmacéutica'), { target: { value: 'tablet' } });
    fireEvent.click(screen.getByRole('button', { name: 'Aplicar filtros' }));
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
    const input = screen.getByRole('textbox', { name: 'Buscar productos' });
    fireEvent.change(input, { target: { value: 'borrador' } });
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: '' } });
    expect(await screen.findByText('Resultado farmacia vigente')).toBeInTheDocument();
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);
    fireEvent.change(input, { target: { value: ' ' } });
    fireEvent.change(input, { target: { value: '   ' } });
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve([{ id: 'old', name: 'Resultado farmacia obsoleto', price: 10, stock: 2 }]));
    expect(screen.queryByText('Resultado farmacia obsoleto')).not.toBeInTheDocument();
    expect(screen.queryByText('Buscando productos...')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Forma farmacéutica')).toHaveValue('tablet');
  });

  it('does not paginate the unfiltered catalog during a pharmacy-only search', async () => {
    mocks.activeRubros = ['farmacia'];
    mocks.catalogState.hasMore = true;
    mocks.searchProductsInDB.mockResolvedValueOnce([]);
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    expect(screen.getByRole('button', { name: 'Cargar más productos' })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Filtros de farmacia'));
    fireEvent.change(screen.getByLabelText('Forma farmacéutica'), { target: { value: 'tablet' } });
    fireEvent.click(screen.getByRole('button', { name: 'Aplicar filtros' }));
    await waitFor(() => expect(mocks.searchProductsInDB).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Limpiar', exact: true }));
    expect(screen.getByRole('button', { name: 'Cargar más productos' })).toBeInTheDocument();
    expect(mocks.catalogState.fetchPage).not.toHaveBeenCalled();
  });

  it('does not expose next-page loading without a cursor even when the store is optimistic', () => {
    mocks.catalogState.hasMore = true;
    mocks.catalogState.nextCursor = null;
    render(<ProductList products={[]} categories={[]} isLoading={false} />);
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
  });
});
