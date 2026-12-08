// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getExpiringProductsReport: vi.fn(),
  getCloudExpiringBatchesReport: vi.fn(),
  registerCloudExpirationWaste: vi.fn(),
  registerExpirationWaste: vi.fn(),
  registerPartialExpirationWaste: vi.fn(),
  getBatchSnapshotById: vi.fn(),
  getProductSnapshotById: vi.fn(),
  saveExpirationDateCorrection: vi.fn(),
  pullCatalogChanges: vi.fn(),
  notifyProductsChanged: vi.fn(),
  canAccess: vi.fn(() => true),
  capture: vi.fn(() => ({ actor: 'actor-1' })),
  assertCurrent: vi.fn(),
  storage: new Map(),
  state: {
    companyProfile: { id: 'business-1', timezone: 'America/Merida' },
    licenseDetails: null,
    canAccess: vi.fn(() => true)
  }
}));

vi.mock('../../services/inventoryAnalysis', () => ({
  getExpiringProductsReport: mocks.getExpiringProductsReport
}));
vi.mock('../../services/wasteService', () => ({
  registerExpirationWaste: mocks.registerExpirationWaste,
  registerPartialExpirationWaste: mocks.registerPartialExpirationWaste
}));
vi.mock('../../services/products/productExpirationWasteCloudRepository', () => ({
  getCloudExpiringBatchesReport: mocks.getCloudExpiringBatchesReport,
  registerCloudExpirationWaste: mocks.registerCloudExpirationWaste
}));
vi.mock('../../services/products/productLocalRepository', () => ({
  productLocalRepository: {
    getBatchSnapshotById: mocks.getBatchSnapshotById,
    getProductSnapshotById: mocks.getProductSnapshotById,
    applyCloudCatalog: vi.fn()
  }
}));
vi.mock('../../services/products/productRepository', () => ({
  productRepository: { saveExpirationDateCorrection: mocks.saveExpirationDateCorrection }
}));
vi.mock('../../services/products/productSyncHandler', () => ({ pullCatalogChanges: mocks.pullCatalogChanges }));
vi.mock('../../services/products/productEvents', () => ({ notifyProductsChanged: mocks.notifyProductsChanged }));
vi.mock('../../services/sync/syncConstants', () => ({
  getLicenseKeyFromDetails: (details) => details?.licenseKey || null,
  isCloudProductsSyncEnabled: (details) => details?.cloudEnabled === true
}));
vi.mock('../../services/utils', () => ({ generateID: (prefix = 'id') => `${prefix}-test` }));
vi.mock('../../services/auth/productInventoryAuthority', () => ({
  captureProductInventoryMutation: mocks.capture,
  assertProductInventoryMutationCurrent: mocks.assertCurrent
}));
vi.mock('../../services/products/productConstants', () => ({
  PRODUCT_SYNC_STATUS: { LOCAL: 'local', PENDING: 'pending', SYNCED: 'synced', CONFLICT: 'conflict' }
}));
vi.mock('../../services/products/batchStatus', () => ({
  isBatchArchived: (batch) => Boolean(batch?.deletedAt || batch?.status === 'archived')
}));
vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(mocks.state)
}));
vi.mock('../../services/Logger', () => ({
  default: { error: vi.fn(), warn: vi.fn() }
}));
vi.mock('../../services/tenant/tenantScopedStorage', () => ({
  getTenantStorageItem: (key) => mocks.storage.get(key) || null,
  setTenantStorageItem: (key, value) => mocks.storage.set(key, value)
}));

import { useExpirationAlert } from '../useExpirationAlert';

const localAlert = (id, productId = 'product-1') => ({
  id,
  alertId: id,
  batchId: id.replace('batch:', ''),
  productId,
  productName: id,
  type: 'Lote',
  stock: 5,
  expiryDate: '2026-12-15T00:00:00.000Z',
  alertTargetDate: '2026-12-15T00:00:00.000Z',
  alertType: 'CADUCIDAD_LEGAL',
  daysRemaining: 0
});

const cloudReport = (expiryDate = null) => {
  const item = {
    id: 'batch:visual-1',
    alert_id: 'batch:visual-1',
    record_type: 'batch',
    type: 'Lote',
    batch_id: 'persistent-1',
    product_id: 'product-1',
    product_name: 'Producto de prueba',
    batch_sku: 'L-1',
    expiry_date: expiryDate,
    alert_target_date: expiryDate,
    expiry_status: expiryDate ? 'upcoming' : 'missing',
    operational_category: expiryDate ? 'proximo_vencer' : 'fecha_pendiente',
    expiration_mode: 'STRICT',
    alert_type: 'CADUCIDAD_LEGAL',
    stock: 8,
    available_stock: 8,
    days_remaining: expiryDate ? 5 : null,
    server_version: 4
  };
  return {
    success: true,
    summary: { total_items: 1 },
    business_date: '2026-12-15',
    business_timezone: 'America/Merida',
    items: [item],
    batches: [item],
    cloudRequestMeta: { origin: 'network' }
  };
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const resetMocks = () => {
  Object.values(mocks).forEach((value) => {
    if (vi.isMockFunction(value)) value.mockReset();
  });
  mocks.storage.clear();
  mocks.state.companyProfile = { id: 'business-1', timezone: 'America/Merida' };
  mocks.state.licenseDetails = null;
  mocks.canAccess.mockReturnValue(true);
  mocks.state.canAccess = mocks.canAccess;
  mocks.capture.mockReturnValue({ actor: 'actor-1' });
  mocks.assertCurrent.mockReturnValue(undefined);
};

describe('useExpirationAlert reliability', () => {
  beforeEach(() => {
    resetMocks();
    mocks.getExpiringProductsReport.mockResolvedValue([localAlert('batch:first')]);
    mocks.getCloudExpiringBatchesReport.mockResolvedValue(cloudReport());
    mocks.getBatchSnapshotById.mockResolvedValue({
      id: 'persistent-1',
      productId: 'product-1',
      stock: 8,
      committedStock: 2,
      cost: 4.5,
      price: 9,
      updateGlobalPrice: true,
      trackStock: true,
      isActive: true,
      status: 'active',
      expiryDate: null,
      alertTargetDate: null,
      alertType: 'CADUCIDAD_LEGAL',
      expirationMode: 'STRICT',
      serverVersion: 4,
      syncStatus: 'synced',
      lastSyncedAt: '2026-12-07T12:00:00.000Z'
    });
    mocks.getProductSnapshotById.mockResolvedValue({
      id: 'product-1',
      isActive: true
    });
    mocks.saveExpirationDateCorrection.mockResolvedValue({
      success: true,
      response: {
        server_version: 5,
        batch: {
          id: 'persistent-1', product_id: 'product-1', server_version: 5,
          expiry_date: '2026-12-20T00:00:00.000Z', alert_target_date: '2026-12-20T00:00:00.000Z'
        }
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('discards an older local response after a newer refresh finishes', async () => {
    const first = deferred();
    const second = deferred();
    mocks.getExpiringProductsReport
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useExpirationAlert());

    await waitFor(() => expect(mocks.getExpiringProductsReport).toHaveBeenCalledTimes(1));
    let refreshPromise;
    act(() => { refreshPromise = result.current.refreshAlerts(); });
    second.resolve([localAlert('batch:new')]);
    await act(async () => { await refreshPromise; });
    expect(result.current.alerts[0].id).toBe('batch:new');

    first.resolve([localAlert('batch:old')]);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.alerts[0].id).toBe('batch:new');
  });

  it('does not report a verified empty state when the local read fails', async () => {
    mocks.getExpiringProductsReport.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
    const { result } = renderHook(() => useExpirationAlert());

    await waitFor(() => expect(result.current.reportState.source).toBe('error'));
    expect(result.current.reportState.verified).toBe(false);
    expect(result.current.reportState.message).toContain('No pudimos consultar');
  });

  it('does not reveal a temporarily hidden alert when a later report read fails', async () => {
    mocks.storage.set('ignored_expirations_ttl', JSON.stringify({ 'batch:hidden': Date.now() }));
    mocks.getExpiringProductsReport
      .mockResolvedValueOnce([localAlert('batch:hidden')])
      .mockRejectedValueOnce(new Error('IndexedDB unavailable'));
    const { result } = renderHook(() => useExpirationAlert());

    await waitFor(() => expect(result.current.reportState.source).toBe('local'));
    expect(result.current.alerts).toHaveLength(0);
    await act(async () => { await result.current.refreshAlerts(); });

    expect(result.current.reportState.source).toBe('error');
    expect(result.current.reportState.stale).toBe(true);
    expect(result.current.alerts).toHaveLength(0);
    expect(result.current.ignoredCount).toBe(1);
  });

  it('keeps an alert hidden when the user hides it before a failed refresh', async () => {
    mocks.getExpiringProductsReport.mockResolvedValueOnce([localAlert('batch:visible')]);
    const { result } = renderHook(() => useExpirationAlert());

    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    act(() => result.current.handleIgnore('batch:visible'));
    mocks.getExpiringProductsReport.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
    await act(async () => { await result.current.refreshAlerts(); });

    expect(result.current.reportState.source).toBe('error');
    expect(result.current.alerts).toHaveLength(0);
    expect(result.current.ignoredCount).toBe(1);
  });

  it('marks a local Pro copy as unverified after an invalid Cloud response', async () => {
    mocks.state.licenseDetails = { licenseKey: 'license-1', cloudEnabled: true };
    mocks.getCloudExpiringBatchesReport.mockResolvedValueOnce({ success: true, items: null });
    const { result } = renderHook(() => useExpirationAlert());

    await waitFor(() => expect(result.current.reportState.source).toBe('local_unverified'));
    expect(result.current.reportState.verified).toBe(false);
    expect(result.current.reportState.message).toContain('No se pudo verificar el inventario en Nube');
    expect(result.current.alerts).toHaveLength(1);
  });

  it('uses the persistent batch snapshot and blocks duplicate Cloud saves', async () => {
    mocks.state.licenseDetails = { licenseKey: 'license-1', cloudEnabled: true };
    const { result } = renderHook(() => useExpirationAlert());
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    const alert = result.current.alerts[0];

    await act(async () => { await result.current.openEditModal(alert); });
    expect(result.current.editingItem.batchId).toBe('persistent-1');
    expect(result.current.newDate).toBe('');
    act(() => result.current.setNewDate('2026-12-20'));

    const pendingSave = deferred();
    mocks.saveExpirationDateCorrection.mockReturnValueOnce(pendingSave.promise);
    let firstSave;
    act(() => { firstSave = result.current.handleSaveDate(); });
    const secondSave = await result.current.handleSaveDate();
    expect(secondSave.success).toBe(false);
    await waitFor(() => expect(mocks.saveExpirationDateCorrection).toHaveBeenCalledTimes(1));
    expect(mocks.saveExpirationDateCorrection).toHaveBeenCalledTimes(1);
    expect(mocks.saveExpirationDateCorrection.mock.calls[0][0]).toMatchObject({
      batchSnapshot: expect.objectContaining({ id: 'persistent-1', productId: 'product-1', stock: 8, updateGlobalPrice: true }),
      datePatch: {
        expiryDate: '2026-12-20T00:00:00.000Z',
        alertTargetDate: '2026-12-20T00:00:00.000Z'
      },
      expectedVersion: 4
    });

    pendingSave.resolve({
      success: true,
      response: {
        server_version: 5,
        batch: { id: 'persistent-1', product_id: 'product-1', server_version: 5 }
      }
    });
    await act(async () => { await firstSave; });
    expect(result.current.editingItem).toBeNull();
    expect(result.current.dateSaveNotice).toEqual({ type: 'confirmed', message: 'Confirmado en Nube.' });
  });

  it('retains a failed correction and the captured date after a version conflict', async () => {
    mocks.state.licenseDetails = { licenseKey: 'license-1', cloudEnabled: true };
    mocks.saveExpirationDateCorrection.mockResolvedValueOnce({ success: false, code: 'VERSION_CONFLICT' });
    const { result } = renderHook(() => useExpirationAlert());
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    await act(async () => { await result.current.openEditModal(result.current.alerts[0]); });
    act(() => result.current.setNewDate('2026-12-20'));

    let saveResult;
    await act(async () => { saveResult = await result.current.handleSaveDate(); });
    expect(saveResult.success).toBe(false);
    expect(result.current.editingItem).not.toBeNull();
    expect(result.current.newDate).toBe('2026-12-20');
    expect(result.current.dateSaveError).toContain('Otro dispositivo modificó');
  });
});
