// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { productRepository } from '../../../services/products/productRepository';
import { notifyProductsChanged } from '../../../services/products/productEvents';
import { productConfirmedProjectionReconciliation } from '../../../services/products/productConfirmedProjectionReconciliation';
import { productToCloudPayload, batchToCloudPayload } from '../../../services/products/productMapper';
import { POS_SYNC_STORES } from '../../../services/sync/syncConstants';
import * as movement from '../../../services/inventoryMovement';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useBatchManagerController } from '../batch/hooks/useBatchManagerController';
import ProductList from '../ProductList';
import InventoryEntryModal from '../InventoryEntryModal';
import * as inventoryEntry from '../../../services/inventory/inventoryEntryService';
import * as inventoryView from '../../../services/products/inventoryView';
import { posSyncOrchestrator } from '../../../services/sync/posSyncOrchestrator';
import { addInventoryEntry, markInventoryEntrySynced } from '../../../services/inventory/inventoryEntryService';
import { productCloudRepository } from '../../../services/products/productCloudRepository';
import { db, STORES } from '../../../services/db/dexie';
import { openTestTenantRuntime, closeTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';
import { useAppStore } from '../../../store/useAppStore';

const mocks = vi.hoisted(() => ({
  actor: {
    status: 'granted', actorType: 'admin', actorId: 'pharmacy-ui-test',
    actorKey: 'admin:pharmacy-ui-test', generation: 1
  },
  catalogState: {
    filters: { status: 'all', categoryId: null }, setFilters: vi.fn(),
    fetchPage: vi.fn(), loadInitialProducts: vi.fn(), hasMore: false, isLoading: false
  },
  searchProductsInDB: vi.fn(async () => []),
  queryBatchesByProductIdsAndActive: vi.fn(async () => [])
}));

vi.mock('../../../services/auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: { LOCKED: 'locked', AUTHENTICATING: 'authenticating', HANDOFF_CHECK: 'handoff_check', GRANTED: 'granted' },
  ACTOR_RUNTIME_ERROR_CODES: { CONTEXT_STALE: 'ACTOR_CONTEXT_STALE' },
  ActorRuntimeError: class ActorRuntimeError extends Error {
    constructor(code) { super(code); this.code = code; }
  },
  actorRuntimeController: {
    subscribe: vi.fn(() => () => {}),
    getState: vi.fn(() => mocks.actor),
    capture: vi.fn(() => ({ ...mocks.actor, assertCurrent: vi.fn() }))
  }
}));
vi.mock('../../../services/db/tenantRuntimeRouter', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getTenantRuntimeReadiness: () => ({ ready: true, runtime: {
      opaqueId: 'tenant-pharmacy-receipt-ui', databaseName: 'LanzoDB_t_tenant-pharmacy-receipt-ui', generation: 1
    } })
  };
});
vi.mock('../../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => ({
    activeRubros: ['farmacia'],
    hasBulk: false,
    hasExpiry: true,
    hasMinMax: false,
    hasLabFields: true,
    hasSKU: false,
    hasWholesale: false,
    hasWaste: false,
    hasDailyPricing: false,
    getFeaturesForRubro: (rubro) => rubro === 'farmacia'
      ? { hasExpiry: true, hasLabFields: true }
      : {}
  })
}));
vi.mock('../../../store/useInventoryCatalogStore', () => ({
  useInventoryCatalogStore: (selector) => selector(mocks.catalogState)
}));
vi.mock('../../../services/database', async () => ({
  STORES: (await import('../../../services/db/dexie')).STORES,
  searchProductsInDB: mocks.searchProductsInDB,
  queryBatchesByProductIdsAndActive: mocks.queryBatchesByProductIdsAndActive
}));
vi.mock('../../../services/utils', () => ({ showMessageModal: vi.fn(), getProductAlerts: () => ({ isLowStock: false }) }));
vi.mock('../../common/LazyImage', () => ({ default: () => <div /> }));
vi.mock('../WasteModal', () => ({ default: () => null }));
vi.mock('../ProductCloudSyncIndicators', () => ({ default: () => null }));

const chooseNewMedicineBatch = async () => {
  const picker = await screen.findByLabelText('Lote');
  await waitFor(() => expect(picker).toBeEnabled());
  const option = screen.getByRole('option', { name: 'Registrar lote nuevo' });
  fireEvent.change(picker, { target: { value: option.value } });
};

const freeLicense = {
  license_key: 'LANZO-FREE-PHARMACY-UI', plan_code: 'free_trial',
  valid: true, max_devices: 1, device_role: 'admin',
  features: { cloud_pos_sync: false, cloud_products_sync: false, staff_roles: false }
};

describe('Free/Local pharmacy receipt from the product action', () => {
  beforeEach(async () => {
    await openTestTenantRuntime();
    mocks.catalogState.filters = { status: 'all', categoryId: null };
    mocks.catalogState.loadInitialProducts.mockReset();
    useAppStore.setState({ licenseDetails: freeLicense, appStatus: 'ready', currentDeviceRole: 'admin',
      currentAdminUser: null, currentStaffUser: null });
    await db.table(STORES.MENU).put({
      id: 'medicine-vi', name: 'Medicamento VI', stock: 0, cost: 5, price: 20,
      trackStock: true, isActive: true, expirationMode: 'STRICT', recipe: [],
      batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'VI', status: 'confirmed' } }
    });
  });

  afterEach(() => {
    cleanup();
    closeTestTenantRuntime();
    vi.restoreAllMocks();
  });

  it.each(['pending', 'actor', 'license'])('R2 guards a committed Dexie batch during %s changes', async (change) => {
    const productId = 'medicine-vi';
    const write = vi.spyOn(productRepository, 'saveBatch').mockImplementation(async (batch) => {
      await db.transaction('rw', STORES.MENU, STORES.PRODUCT_BATCHES, async () => {
        await db.table(STORES.MENU).update(productId, { stock: batch.stock });
        await db.table(STORES.PRODUCT_BATCHES).put(batch);
      });
      return { success: true };
    });
    const deferred = Promise.withResolvers();
    const refreshData = vi.fn().mockResolvedValue({ status: 'pending' }).mockReturnValueOnce(deferred.promise);
    const manager = renderHook(() => useBatchManagerController({ selectedProductId: productId, refreshData })).result;
    await waitFor(() => expect(manager.current.hasBatchSummary).toBe(true));
    let saved;
    act(() => {
      saved = manager.current.handleSaveBatch({ id: 'lot', productId, stock: 3, cost: 90, price: 100, isActive: true });
    });
    await waitFor(() => expect(refreshData).toHaveBeenCalledTimes(1));
    const original = mocks.actor.generation;
    try {
      if (change === 'actor') mocks.actor.generation++;
      if (change === 'license') useAppStore.setState({ licenseDetails: { ...freeLicense, license_key: 'other-test' } });
      await act(async () => {
        deferred.resolve({ status: 'pending' });
        expect(await saved).toMatchObject({ success: true, refreshStatus: change === 'pending' ? 'pending' : 'superseded' });
      });
      if (change === 'pending') {
        expect(manager.current.catalogPending).toBe(true);
        expect(manager.current.totalStock).toBe(3);
        refreshData.mockResolvedValue({ status: 'completed' });
        await act(async () => { await manager.current.refreshBatches(); });
        expect(manager.current.catalogPending).toBe(false);
      } else {
        expect(refreshData).toHaveBeenCalledTimes(1);
      }
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      mocks.actor.generation = original;
    }
  });

  it.each([false, true])('R2 removes missing and ineligible cards without repeating search (%s)', async (search) => {
    const product = { id: 'ghost', name: 'Visible', categoryId: 'c', stock: 0, price: 10, isActive: true };
    const menu = db.table(STORES.MENU);
    await menu.put(product);
    mocks.catalogState.filters = { status: 'active', categoryId: 'c' };
    mocks.searchProductsInDB.mockClear();
    if (search) mocks.searchProductsInDB.mockResolvedValueOnce([product]);
    render(<ProductList products={search ? [] : [product]} categories={[{ id: 'c', name: 'C' }]} isLoading={false} />);
    if (search) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'Visible' } });
      fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    }
    await screen.findByRole('article');
    for (const change of [{ isActive: false }, { categoryId: 'other' }, null]) {
      if (change) await menu.update(product.id, change);
      else await menu.delete(product.id);
      await waitFor(() => expect(screen.queryByRole('article')).toBeNull(), { timeout: 2500 });
      await menu.put(product);
      await screen.findByRole('article');
    }
    expect(mocks.searchProductsInDB).toHaveBeenCalledTimes(search ? 1 : 0);
  });

  it('R2 offers a read-only retry after exhausting the automatic recovery', async () => {
    const product = await db.table(STORES.MENU).get('medicine-vi');
    const read = vi.spyOn(inventoryView, 'readInventoryView').mockRejectedValue(new Error('offline'));
    render(<ProductList products={[product]} categories={[]} isLoading={false} />);
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(2), { timeout: 2500 });
    const retry = await screen.findByRole('button', { name: 'Reintentar lectura' });
    read.mockRestore();
    fireEvent.click(retry);
    await screen.findByText(/Sin lotes registrados/);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
  });

  it.each([false, true])('keeps card, manager and destination in sync across receipts (search %s)', async (search) => {
    const product = { id: 'view-stock', name: 'Vista', isActive: true, price: 100, cost: 0,
      stock: 0, committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      recipe: [], batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'other', status: 'confirmed' } } };
    await db.table(STORES.MENU).put(product);
    const manager = renderHook(() => useBatchManagerController({
      selectedProductId: product.id, onProductSelect: vi.fn(), refreshData: vi.fn()
    })).result;
    render(<ProductList products={search ? [] : [product]} categories={[]} isLoading={false} />);
    if (search) {
      mocks.searchProductsInDB.mockResolvedValueOnce([product]);
      fireEvent.change(screen.getByRole('textbox', { name: 'Buscar productos' }), { target: { value: 'Vista' } });
      fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
      await screen.findByText('Vista');
    }
    await waitFor(() => expect(manager.current.selectedProduct?.stock).toBe(0), { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: '＋ Agregar existencia' }));
    await chooseNewMedicineBatch();
    const receive = (operationId, quantity, unitCost, batchId = null) => addInventoryEntry({
      productId: product.id, operationId, quantity, unitCost, batchId,
      ...(!batchId ? { manufacturerBatchId: operationId, expiryDate: '2099-01-01' } : {})
    });
    const first = await receive('LOT-A', 3, 90);
    expect(first.newStock).toBe(3);
    await waitFor(() => expect(screen.getByRole('article').textContent).toContain('Físicas 3 ·'), { timeout: 2000 });
    await waitFor(() => expect(manager.current.totalStock).toBe(3), { timeout: 2000 });
    expect(manager.current.selectedProduct.stock).toBe(3);
    const picker = screen.getByLabelText('Lote');
    fireEvent.change(picker, { target: { value: first.batch.id } });
    await receive('repeat-A', 2, 90, first.batch.id);
    await waitFor(() => expect(screen.getByRole('article').textContent).toContain('Físicas 5 ·'), { timeout: 2000 });
    await waitFor(() => expect(manager.current.totalStock).toBe(5), { timeout: 2000 });
    expect(manager.current.selectedProduct.stock).toBe(5);
    await screen.findByRole('option', { name: /LOT-A .*5 pza/ });
    await receive('LOT-B', 2, 70);
    await waitFor(() => expect(screen.getByRole('article').textContent).toContain('Físicas 7 ·'), { timeout: 2000 });
    await waitFor(() => expect(manager.current.totalStock).toBe(7), { timeout: 2000 });
    expect(manager.current.selectedProduct.stock).toBe(7);
    await screen.findByRole('option', { name: /LOT-B .*2 pza/ });
    expect(picker.value).toBe(first.batch.id);
    expect(manager.current.inventoryValue).toBe(590);
    expect(manager.current.productBatches).toHaveLength(2);
    expect(screen.getByRole('article')).toHaveTextContent('15.7%');
    expect(screen.getByRole('article')).toHaveTextContent('Vigentes para venta 7');
    expect((await db.table(STORES.MENU).get(product.id)).cost).toBeCloseTo(590 / 7, 4);
  });

  it('does not add the entry twice while waiting for the catalog after commit', async () => {
    const product = { id: 'quick', name: 'Entrada', price: 100, stock: 0, isActive: true, trackStock: true };
    await db.table(STORES.MENU).put(product);
    let release;
    const completion = new Promise((resolve) => { release = resolve; });
    render(<InventoryEntryModal product={product} onClose={vi.fn()} onCompleted={() => completion} />);
    fireEvent.change(screen.getByLabelText(/Cantidad a recibir/i), { target: { value: '3' } });
    const button = screen.getByRole('button', { name: 'Agregar existencia' });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(/Entrada registrada. Existencia: 3/);
    expect(screen.queryByText(/Total estimado/)).toBeNull();
    expect(await db.table(STORES.INVENTORY_EVENTS).where('productId').equals(product.id).count()).toBe(1);
    await act(async () => release());
  });

  it('opens the real receipt modal, receives 10 documented units and persists batch and history', async () => {
    render(<ProductList products={[{
      id: 'medicine-vi', name: 'Medicamento VI', stock: 0, cost: 5, price: 20,
      trackStock: true, isActive: true, expirationMode: 'STRICT', recipe: [],
      batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'VI', status: 'confirmed' } }
    }]} categories={[]} isLoading={false} />);

    fireEvent.click(screen.getByRole('button', { name: '＋ Recibir medicamento' }));
    expect(await screen.findByRole('dialog', { name: 'Recepción de medicamento' })).toBeInTheDocument();
    await chooseNewMedicineBatch();
    fireEvent.change(screen.getByLabelText(/Cantidad a recibir/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/Lote del fabricante/i), { target: { value: 'VI-UI-LOT-001' } });
    fireEvent.change(screen.getByLabelText(/Caducidad del lote/i), { target: { value: '2027-12-31' } });
    fireEvent.change(screen.getByLabelText(/^Proveedor/i), { target: { value: 'Distribuidora QA' } });
    fireEvent.change(screen.getByLabelText(/Referencia del comprobante/i), { target: { value: 'FAC-UI-001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recepción' }));

    await waitFor(async () => {
      expect(await db.table(STORES.MENU).get('medicine-vi')).toMatchObject({ stock: 10 });
    }, { timeout: 3000 });
    const batches = await db.table(STORES.PRODUCT_BATCHES).where('productId').equals('medicine-vi').toArray();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ stock: 10, manufacturerBatchId: 'VI-UI-LOT-001', expiryDate: '2027-12-31' });
    const receipts = await db.table(STORES.INVENTORY_EVENTS).where('productId').equals('medicine-vi').toArray();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].metadata.pharmacyReceipt).toMatchObject({
      supplier: 'Distribuidora QA', documentReference: 'FAC-UI-001', expiryDate: '2027-12-31'
    });
  });

  it('selects a zero-stock medicine identity for a documented local receipt', async () => {
    render(<ProductList products={[{
      id: 'medicine-vi', name: 'Medicamento VI', stock: 0, cost: 5, price: 20,
      trackStock: true, isActive: true, expirationMode: 'STRICT', recipe: [],
      batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'VI', status: 'confirmed' } }
    }]} categories={[]} isLoading={false} />);

    fireEvent.click(screen.getByRole('button', { name: '＋ Recibir medicamento' }));
    await screen.findByRole('dialog', { name: 'Recepción de medicamento' });
    const batchPicker = await screen.findByLabelText('Lote');
    await screen.findByText(/Sin lotes registrados/);
    await db.table(STORES.PRODUCT_BATCHES).put({
      id: 'empty-ui-batch', productId: 'medicine-vi', stock: 0, isActive: false,
      status: 'inactive', committedStock: 0, trackStock: false, attributes: null,
      manufacturerBatchId: 'VI-UI-EMPTY-001', expiryDate: '2027-12-31'
    });
    expect(await screen.findByRole('option', { name: /VI-UI-EMPTY-001/ })).toBeInTheDocument();
    expect(screen.getByRole('article')).not.toHaveTextContent('Sin lotes registrados');
    expect(batchPicker).toHaveValue('');
    fireEvent.change(batchPicker, { target: { value: 'empty-ui-batch' } });
    fireEvent.change(screen.getByLabelText(/Cantidad a recibir/i), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/^Proveedor/i), { target: { value: 'Distribuidora QA' } });
    fireEvent.change(screen.getByLabelText(/Referencia del comprobante/i), { target: { value: 'FAC-EMPTY-001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recepción' }));

    await waitFor(async () => {
      expect(await db.table(STORES.PRODUCT_BATCHES).get('empty-ui-batch')).toMatchObject({ stock: 3, isActive: true, trackStock: true });
    });
    expect((await db.table(STORES.MENU).get('medicine-vi')).stock).toBe(3);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(1);
  });

  it('requires an explicit destination for a single lot, creates a different lot and restocks only the chosen existing lot', async () => {
    const original = {
      id: 'existing-ui-batch', productId: 'medicine-vi', stock: 6, isActive: true,
      manufacturerBatchId: 'VI-UI-OLD', expiryDate: '2027-06-30'
    };
    await db.table(STORES.PRODUCT_BATCHES).put(original);
    await db.table(STORES.MENU).update('medicine-vi', { stock: 6 });
    const openReceipt = async () => {
      const product = await db.table(STORES.MENU).get('medicine-vi');
      render(<ProductList products={[product]} categories={[]} isLoading={false} />);
      fireEvent.click(screen.getByRole('button', { name: '＋ Recibir medicamento' }));
      const picker = await screen.findByLabelText('Lote');
      await screen.findByRole('option', { name: /VI-UI-OLD.*2027-06-30/ });
      expect(picker).toHaveValue('');
      return picker;
    };
    const fillReceipt = (quantity, reference) => {
      fireEvent.change(screen.getByLabelText(/Cantidad a recibir/i), { target: { value: quantity } });
      fireEvent.change(screen.getByLabelText(/^Proveedor/i), { target: { value: 'Distribuidora QA' } });
      fireEvent.change(screen.getByLabelText(/Referencia del comprobante/i), { target: { value: reference } });
    };
    const batches = db.table(STORES.PRODUCT_BATCHES);
    const events = db.table(STORES.INVENTORY_EVENTS);
    await openReceipt();
    fillReceipt('4', 'FAC-UI-NEW');
    const confirm = screen.getByRole('button', { name: 'Confirmar recepción' });
    expect(confirm).toBeDisabled();
    expect(screen.queryByLabelText(/Lote del fabricante/i)).not.toBeInTheDocument();
    fireEvent.submit(screen.getByRole('dialog', { name: 'Recepción de medicamento' }));
    expect(screen.getByText('Elige un lote existente o un lote nuevo antes de confirmar la recepción.')).toBeInTheDocument();
    expect(await batches.get(original.id)).toMatchObject(original);
    expect(await events.count()).toBe(0);
    expect((await db.table(STORES.MENU).get('medicine-vi')).stock).toBe(6);

    await chooseNewMedicineBatch();
    fireEvent.change(screen.getByLabelText(/Lote del fabricante/i), { target: { value: 'VI-UI-NEW' } });
    fireEvent.change(screen.getByLabelText(/Caducidad del lote/i), { target: { value: '2027-12-31' } });
    fireEvent.click(confirm);
    await waitFor(async () => {
      expect(await db.table(STORES.MENU).get('medicine-vi')).toMatchObject({ stock: 10 });
    });
    expect(await batches.get(original.id)).toMatchObject(original);
    const newBatch = await batches.where('productId').equals('medicine-vi').toArray();
    expect(newBatch).toHaveLength(2);
    expect(newBatch.find((batch) => batch.manufacturerBatchId === 'VI-UI-NEW'))
      .toMatchObject({ stock: 4, expiryDate: '2027-12-31' });
    expect(await events.count()).toBe(1);

    cleanup();
    const picker = await openReceipt();
    fireEvent.change(picker, { target: { value: original.id } });
    expect(screen.getByText(/Lote de destino:/)).toHaveTextContent('VI-UI-OLD');
    expect(screen.getByText(/Lote de destino:/)).toHaveTextContent('2027-06-30');
    expect(screen.queryByLabelText(/Caducidad del lote/i)).not.toBeInTheDocument();
    fillReceipt('3', 'FAC-UI-EXISTING');
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recepción' }));
    await waitFor(async () => {
      expect(await db.table(STORES.MENU).get('medicine-vi')).toMatchObject({ stock: 13 });
    });
    expect(await batches.get(original.id)).toMatchObject({ ...original, stock: 9 });
    const finalBatches = await batches.where('productId').equals('medicine-vi').toArray();
    expect(finalBatches).toHaveLength(2);
    expect(finalBatches.find((batch) => batch.manufacturerBatchId === 'VI-UI-NEW'))
      .toMatchObject({ stock: 4, expiryDate: '2027-12-31' });
    expect(await events.count()).toBe(2);
  });

  it('requires receipt documents for medicine while leaving general-product supplier optional', async () => {
    render(<ProductList products={[{
      id: 'medicine-vi', name: 'Medicamento VI', stock: 0, trackStock: true, isActive: true,
      expirationMode: 'STRICT', batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'VI', status: 'confirmed' } }
    }, {
      id: 'general-product', name: 'Producto general', stock: 0, trackStock: true, isActive: true
    }]} categories={[]} isLoading={false} />);

    fireEvent.click(screen.getByRole('button', { name: '＋ Recibir medicamento' }));
    await screen.findByRole('dialog', { name: 'Recepción de medicamento' });
    await chooseNewMedicineBatch();
    expect(screen.getByLabelText(/^Proveedor/i)).toBeRequired();
    expect(screen.getByLabelText(/Lote del fabricante/i)).toBeRequired();
    expect(screen.getByLabelText(/Caducidad del lote/i)).toBeRequired();
    expect(screen.getByLabelText(/Referencia del comprobante/i)).toBeRequired();

    cleanup();
    render(<ProductList products={[{
      id: 'general-product', name: 'Producto general', stock: 0, trackStock: true, isActive: true
    }]} categories={[]} isLoading={false} />);
    fireEvent.click(screen.getByRole('button', { name: '＋ Agregar existencia' }));
    await screen.findByRole('dialog', { name: 'Agregar existencia' });
    expect(screen.getByLabelText(/^Proveedor/i)).not.toBeRequired();
    expect(screen.queryByLabelText(/Referencia del comprobante/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Lote del fabricante/i)).not.toBeInTheDocument();
  });
});


describe('Cloud pharmacy receipt history', () => {
  const license = {
    ...freeLicense, license_key: 'LANZO-PRO-PHARMACY-UI', plan_code: 'pro',
    features: { cloud_pos_sync: true, cloud_products_sync: true }
  };
  const medicine = (id) => ({
    id, name: `Medicamento ${id}`, trackStock: true, stock: 0, expirationMode: 'STRICT',
    batchManagement: { enabled: true },
    metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'VI', status: 'confirmed' } }
  });
  const receipt = {
    supplier: 'Distribuidora QA', documentType: 'factura', documentReference: 'FAC-CLOUD',
    manufacturerBatchId: 'LOTE-QA', receivedAt: '2026-11-19T12:00:00Z'
  };
  const localEvent = (operationId, extra = {}) => ({
    id: `inventory-entry:${operationId}`, operationId, productId: 'A',
    type: 'INVENTORY_ENTRY', syncDisposition: 'cloud_authoritative', synced: false,
    licenseKey: license.license_key, delta: 10, timestamp: receipt.receivedAt,
    metadata: { pharmacyReceipt: receipt }, ...extra
  });
  const canonical = (operationId, extra = {}) => ({
    id: `cloud:${operationId}`, operationId, quantity: 10, receipt,
    responsible: 'Responsable Cloud', ...extra
  });
  const result = (...receipts) => ({ success: true, receipts });
  const view = (id) => <InventoryEntryModal product={medicine(id)} onClose={vi.fn()} />;

  let list;
  beforeEach(async () => {
    await openTestTenantRuntime();
    useAppStore.setState({ licenseDetails: license, appStatus: 'ready', currentDeviceRole: 'admin' });
    list = vi.spyOn(productCloudRepository, 'listPharmacyInventoryReceipts');
  });

  afterEach(() => {
    cleanup();
    closeTestTenantRuntime();
    vi.restoreAllMocks();
  });

  it('R2 refreshes the selected lot after real Cloud projection with no incremental pull', async () => {
    const licenseKey = license.license_key;
    const productId = 'projected';
    const batchId = 'projected-lot';
    const idempotencyKey = 'confirmed';
    const common = { stock: 2, committedStock: 0, cost: 90, price: 100, serverVersion: 1,
      syncStatus: 'synced', lastSyncedAt: receipt.receivedAt, isActive: true, createdAt: receipt.receivedAt };
    const product = { ...common, id: productId, name: 'Producto', trackStock: true, batchManagement: { enabled: true } };
    const batch = { ...common, id: batchId, productId, status: 'active', expiryDate: '2099-12-31' };
    const ack = { success: true, idempotency_key: idempotencyKey, receipt_outcome: 'confirmed',
      inventory_movement: { id: 'move' },
      product: { ...productToCloudPayload(product), laboratory_id: null, requires_prescription: false, stock: 5, server_version: 2, license_id: licenseKey, deleted_at: null },
      batch: { ...batchToCloudPayload(batch), stock: 5, server_version: 2, license_id: licenseKey, deleted_at: null } };
    const operation = { id: 'outbox', licenseKey, entityType: 'inventory_entry', entityId: productId,
      idempotencyKey, status: 'synced', remoteConfirmed: true, localReconciliationPending: true, result: ack };
    await db.table(STORES.MENU).put(product);
    await db.table(STORES.PRODUCT_BATCHES).put(batch);
    await db.table(POS_SYNC_STORES.OUTBOX).put(operation);
    await db.table(STORES.INVENTORY_EVENTS).put(localEvent(idempotencyKey, {
      productId, batchId, metadata: {}, cloudConfirmed: true, localReconciliationPending: true
    }));
    const read = vi.spyOn(movement, 'loadBatchesForManager');
    const manager = renderHook(() => useBatchManagerController({ selectedProductId: productId })).result;
    await waitFor(() => expect(manager.current.totalStock).toBe(2));
    const applied = await productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjection({
      licenseKey, operation, cloudCatalog: { products: [ack.product], batches: [ack.batch] },
      actorHandle: { actorKey: mocks.actor.actorKey, dataAuthorityMode: 'cloud',
        dataAuthorityLicenseKey: licenseKey, assertCurrent: vi.fn() }
    });
    expect(applied.status).toBe('resolved');
    const event = { source: 'productSyncHandler.confirmedProjectionReconciliation', operation: 'reconciled',
      licenseKey, actorGeneration: mocks.actor.generation };
    notifyProductsChanged({ ...event, actorGeneration: -1 });
    notifyProductsChanged({ ...event, licenseKey: 'another-tenant' });
    await act(async () => { await Promise.resolve(); });
    expect(read).toHaveBeenCalledTimes(1);
    notifyProductsChanged(event);
    notifyProductsChanged(event);
    await waitFor(() => expect(manager.current.totalStock).toBe(5), { timeout: 2500 });
    expect(manager.current.selectedProduct.stock).toBe(5);
    expect(manager.current.productBatches[0].stock).toBe(5);
    expect(manager.current.inventoryValue).toBe(450);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('R2 keeps a Cloud ACK separate from delayed projection and retries only the read', async () => {
    list.mockResolvedValue(result());
    await db.table(STORES.MENU).put({ ...medicine('A'), syncStatus: 'synced', serverVersion: 4,
      lastSyncedAt: receipt.receivedAt, pendingOperationId: null });
    const events = db.table(STORES.INVENTORY_EVENTS);
    const submit = vi.spyOn(inventoryEntry, 'addInventoryEntry').mockImplementation(async ({ operationId }) => {
      await events.put(localEvent(operationId, { cloudConfirmed: true, localReconciliationPending: true }));
      return { pending: true };
    });
    const send = vi.spyOn(posSyncOrchestrator, 'processOutbox').mockResolvedValue(undefined);
    render(view('A'));
    await chooseNewMedicineBatch();
    fireEvent.change(screen.getByLabelText(/Cantidad a recibir/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/Lote del fabricante/i), { target: { value: 'LOTE-QA' } });
    fireEvent.change(screen.getByLabelText(/Caducidad del lote/i), { target: { value: '2099-12-31' } });
    fireEvent.change(screen.getByLabelText(/^Proveedor/i), { target: { value: 'Distribuidora QA' } });
    fireEvent.change(screen.getByLabelText(/Referencia del comprobante/i), { target: { value: 'FAC-CLOUD' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recepción' }));
    await screen.findByText(/Confirmada en Nube. Actualización local pendiente/);
    expect(screen.queryByText('Verificar recepción')).toBeNull();
    const [entry] = await events.toArray();
    await db.table(STORES.MENU).update('A', { stock: 10, serverVersion: 5, name: 'Medicamento A actualizado' });
    await screen.findByText('Medicamento A actualizado');
    const delay = Promise.withResolvers();
    const read = inventoryView.readInventoryView;
    vi.spyOn(inventoryView, 'readInventoryView').mockRejectedValueOnce(new Error('temporary'))
      .mockRejectedValueOnce(new Error('temporary again'))
      .mockImplementationOnce(async (...args) => { await delay.promise; return read(...args); });
    await events.update(entry.id, { synced: true, localReconciliationPending: false });
    await screen.findByText(/No se pudo actualizar la vista de existencias/);
    expect(screen.getByRole('button', { name: 'Confirmar recepción' })).toBeDisabled();
    delay.resolve();
    await screen.findByText(/Vista actualizada. Existencia: 10/);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Confirmar recepción' })).toBeDisabled();
  });

  it('shows a historical Free actor-bound receipt as indeterminate while retaining its documentation', async () => {
    useAppStore.setState({ licenseDetails: freeLicense });
    const events = db.table(STORES.INVENTORY_EVENTS);
    const historical = localEvent('historical-free', {
      licenseKey: freeLicense.license_key, syncDisposition: 'actor_bound', originActor: { actorKey: 'admin' }
    });
    await events.put(historical);
    render(view('A'));

    expect(await screen.findByText(/\+10.*LOTE-QA.*Distribuidora QA.*FAC-CLOUD.*Procedencia histórica indeterminada/)).toBeInTheDocument();
    expect(await events.get(historical.id)).toEqual(historical);
  });

  it('updates on confirmation, ignores an older response, and merges only by operation identity', async () => {
    const initial = Promise.withResolvers();
    const refreshed = Promise.withResolvers();
    const first = canonical('first');
    const second = canonical('second');
    list.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refreshed.promise)
      .mockResolvedValue(result(first, second));
    const events = db.table(STORES.INVENTORY_EVENTS);
    await events.put(localEvent('first'));
    const { unmount } = render(view('A'));
    expect(await screen.findByText(/FAC-CLOUD.*Operación Cloud pendiente/)).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await act(() => markInventoryEntrySynced('first', {
      inventory_movement: { id: first.id, quantity: 10, actor_name: 'Responsable Cloud' }
    }));

    const confirmed = await screen.findByText(/\+10.*LOTE-QA.*Distribuidora QA.*FAC-CLOUD.*Confirmada en Cloud/);
    expect(confirmed).toHaveTextContent('Responsable Cloud');
    expect(screen.getAllByText(/FAC-CLOUD/)).toHaveLength(1);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await act(() => refreshed.resolve(result(first, second)));
    expect(screen.getAllByText(/FAC-CLOUD/)).toHaveLength(2);
    await act(() => initial.resolve(result()));
    expect(screen.getAllByText(/FAC-CLOUD/)).toHaveLength(2);
    expect(await events.count()).toBe(1);
    unmount();
    render(view('A'));
    await waitFor(() => expect(screen.getAllByText(/FAC-CLOUD.*Responsable Cloud/)).toHaveLength(2));
  });

  it('keeps local reconciliation pending alongside one confirmed Cloud receipt until local evidence completes', async () => {
    const remote = canonical('reconcile-me');
    list.mockResolvedValue(result(remote));
    const events = db.table(STORES.INVENTORY_EVENTS);
    const local = localEvent('reconcile-me', {
      synced: true,
      localReconciliationPending: true,
      localProjectionStatus: 'reconciliation_pending'
    });
    await events.put(local);
    render(view('A'));

    const combined = await screen.findByText(/FAC-CLOUD.*Responsable Cloud.*Confirmada en Cloud · proyección local pendiente de conciliación/);
    expect(combined).toBeInTheDocument();
    expect(screen.getAllByText(/FAC-CLOUD/)).toHaveLength(1);
    expect(combined).toHaveTextContent('+10 pza');

    await act(async () => {
      await events.update(local.id, {
        localReconciliationPending: false,
        localProjectionStatus: 'reconciled'
      });
    });

    expect(await screen.findByText(/FAC-CLOUD.*Responsable Cloud.*Confirmada en Cloud$/)).toBeInTheDocument();
    expect(screen.queryByText(/proyección local pendiente de conciliación/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/FAC-CLOUD/)).toHaveLength(1);
    expect(await events.count()).toBe(1);
  });

  it('keeps rejected and pending rows distinct and retains the confirmation after a read failure', async () => {
    list.mockResolvedValueOnce(result()).mockRejectedValueOnce(new Error('offline'));
    const events = db.table(STORES.INVENTORY_EVENTS);
    await events.bulkPut([localEvent('first'), localEvent('rejected', {
      synced: true, rejectionCode: 'PHARMACY_LEGACY_RECEIPT_REJECTED'
    })]);
    render(view('A'));
    expect(await screen.findByText(/FAC-CLOUD.*Rechazada/)).toBeInTheDocument();
    expect(screen.getByText(/FAC-CLOUD.*Operación Cloud pendiente/)).toBeInTheDocument();
    expect(screen.queryByText(/FAC-CLOUD.*Confirmada en Cloud/)).not.toBeInTheDocument();
    await act(() => markInventoryEntrySynced('first'));
    expect(await screen.findByText(/No se pudo actualizar el historial Cloud/)).toBeInTheDocument();
    expect(screen.getByText(/FAC-CLOUD.*Confirmada en Cloud/)).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
    expect(await events.count()).toBe(2);
  });

  it('discards outstanding history reads after changing product or closing the form', async () => {
    const old = Promise.withResolvers();
    const afterClose = Promise.withResolvers();
    const recordForB = canonical('B', { receipt: { ...receipt, documentReference: 'FAC-B' } });
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(result(recordForB))
      .mockReturnValueOnce(afterClose.promise);
    const { rerender, unmount } = render(view('A'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    rerender(view('B'));
    expect(await screen.findByText(/FAC-B/)).toBeInTheDocument();
    await act(() => old.resolve(result(canonical('A'))));
    expect(screen.queryByText(/FAC-CLOUD/)).not.toBeInTheDocument();
    rerender(view('C'));
    expect(screen.queryByText(/FAC-B/)).not.toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    unmount();
    await act(() => afterClose.resolve(result(canonical('C'))));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('blocks a new receipt for an unsynced Cloud medicine while keeping the form closable', async () => {
    list.mockResolvedValue(result());
    await db.table(STORES.MENU).put(medicine('A'));
    render(<InventoryEntryModal product={{
      ...medicine('A'), syncStatus: 'synced', serverVersion: 4,
      lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: null
    }} onClose={vi.fn()} />);

    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Este medicamento aún no está disponible en Nube.');
    expect(screen.getByRole('button', { name: 'Confirmar recepción' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeEnabled();
    expect(screen.queryByText('La recepción se confirmará en Nube.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recepción' }));
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
  });

  it('reacts to the existing Dexie product sync update while the modal stays open', async () => {
    list.mockResolvedValue(result());
    await db.table(STORES.MENU).put(medicine('A'));
    render(view('A'));
    const confirm = await screen.findByRole('button', { name: 'Confirmar recepción' });
    expect(confirm).toBeDisabled();

    await act(async () => {
      await db.table(STORES.MENU).update('A', {
        syncStatus: 'synced', serverVersion: 4,
        lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: null
      });
    });
    await chooseNewMedicineBatch();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(screen.queryByText(/aún no está disponible en Nube/)).not.toBeInTheDocument();
  });

  it('keeps verification of an earlier pending receipt available while blocking a new one', async () => {
    list.mockResolvedValue(result());
    await db.table(STORES.MENU).put(medicine('A'));
    await db.table(STORES.INVENTORY_EVENTS).put(localEvent('existing-pending'));
    render(view('A'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/aún no está disponible en Nube/);
    expect(await screen.findByRole('button', { name: 'Verificar recepción' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Confirmar recepción' })).not.toBeInTheDocument();
    expect(screen.getByText(/FAC-CLOUD.*Operación Cloud pendiente/)).toBeInTheDocument();
  });

  it('does not treat a temporary Cloud history read failure as an unsynced product', async () => {
    list.mockRejectedValue(new Error('offline'));
    await db.table(STORES.MENU).put({
      ...medicine('A'), syncStatus: 'synced', serverVersion: 4,
      lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: null
    });
    render(view('A'));

    const confirm = await screen.findByRole('button', { name: 'Confirmar recepción' });
    await chooseNewMedicineBatch();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(await screen.findByText(/No se pudo actualizar el historial Cloud/)).toBeInTheDocument();
    expect(screen.queryByText(/aún no está disponible en Nube/)).not.toBeInTheDocument();
  });
});
