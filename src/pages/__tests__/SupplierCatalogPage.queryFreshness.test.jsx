// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  access: {
    allowed: true, actorKey: 'admin:query-test', sessionId: 'session-query-test', deviceRef: 'device-query-test',
    tenant: { opaqueId: 'tenant-query-test', databaseName: 'tenant_query_test', generation: 1 }, generation: 1
  },
  runtime: { generation: 1 },
  app: { licenseValid: true, licenseStatus: 'valid', role: 'admin', adminId: 'admin-query-test' },
  suppliers: [],
  lists: [],
  offerReads: new Map(),
  archiveListGate: null,
  archiveListCalls: [],
  supplierStatusGate: null,
  supplierStatusCalls: [],
  changeListener: null,
  changeListeners: new Set(),
  getSupplierOfferPage: vi.fn(),
  getSupplierHistoricalOfferPage: vi.fn(),
  querySupplierOffersByBarcode: vi.fn(),
  searchSupplierOffersByName: vi.fn(),
  getSupplierPublishedListSummary: vi.fn(),
  getSupplierImportJobs: vi.fn(),
  getSupplierReadyImport: vi.fn(),
  getSupplierById: vi.fn(),
  getSupplierPublicationReview: vi.fn(),
  getStagedSupplierOfferPage: vi.fn(),
  listSuppliers: vi.fn(),
  listSupplierCalls: vi.fn()
}));

vi.mock('../../store/useAppStore', () => ({ useAppStore: (selector) => selector({
  licenseDetails: { license_key: 'pro-query-test', valid: fx.app.licenseValid }, licenseStatus: fx.app.licenseStatus,
  currentDeviceRole: fx.app.role, currentAdminUser: fx.app.role === 'admin' ? { id: fx.app.adminId } : null,
  companyProfile: { timezone: 'America/Mexico_City' },
  gracePeriodEnds: null, appStatus: 'ready'
}) }));
vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => fx.runtime }));
vi.mock('../../services/suppliers/supplierCatalogPolicy', () => ({
  readSupplierCatalogAccess: () => fx.access,
  captureSupplierCatalogHandle: () => ({ assertCurrent: () => {
    if (!fx.access.allowed) throw Object.assign(new Error('SUPPLIER_CONTEXT_STALE'), { code: 'SUPPLIER_CONTEXT_STALE' });
    return { ...fx.access, tenant: { ...fx.access.tenant }, generation: fx.access.generation };
  } })
}));
vi.mock('../../services/suppliers/supplierCatalogRepository', () => {
  return {
    archiveSupplierList: vi.fn(async (_handle, listId) => {
      fx.archiveListCalls.push(listId);
      if (fx.archiveListGate) await fx.archiveListGate.promise;
      const list = fx.lists.find((item) => item.id === listId);
      if (list) list.status = 'archived';
      for (const listener of fx.changeListeners) listener({ supplierId: list?.supplierId, listId, changeType: 'list-archived' });
      return list;
    }),
    cancelSupplierImport: vi.fn(), cleanupStagedSupplierImport: vi.fn(), createSupplier: vi.fn(),
    finishSupplierImportStaging: vi.fn(), getSupplierImportJobs: (...args) => fx.getSupplierImportJobs(...args),
    getSupplierById: (...args) => fx.getSupplierById(...args),
    getSupplierListPage: vi.fn(async (_handle, supplierId, { cursor = null, limit = 20 } = {}) => {
      const offset = cursor?.offset || 0;
      const all = fx.lists.filter((list) => list.supplierId === supplierId && ['published', 'archived'].includes(list.status))
        .sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt)) || right.id.localeCompare(left.id));
      const lists = all.slice(offset, offset + limit);
      const hasMore = offset + limit < all.length;
      return { lists, hasMore, nextCursor: hasMore ? { supplierId, offset: offset + limit } : null };
    }),
    getSupplierOfferPage: (...args) => fx.getSupplierOfferPage(...args),
    getSupplierHistoricalOfferPage: (...args) => fx.getSupplierHistoricalOfferPage(...args),
    querySupplierOffersByBarcode: (...args) => fx.querySupplierOffersByBarcode(...args),
    searchSupplierOffersByName: (...args) => fx.searchSupplierOffersByName(...args),
    getSupplierPublishedListSummary: (...args) => fx.getSupplierPublishedListSummary(...args),
    getSupplierPublicationReview: (...args) => fx.getSupplierPublicationReview(...args),
    getSupplierReadyImport: (...args) => fx.getSupplierReadyImport(...args),
    getStagedSupplierOfferPage: (...args) => fx.getStagedSupplierOfferPage(...args),
    correctStagedSupplierBarcode: vi.fn(), listSuppliers: (...args) => fx.listSuppliers(...args),
    publishSupplierList: vi.fn(), recoverStaleSupplierImports: vi.fn(async () => []), renewSupplierImportLease: vi.fn(),
    setSupplierStatus: vi.fn(async (_handle, supplierId, status) => {
      fx.supplierStatusCalls.push({ supplierId, status });
      if (fx.supplierStatusGate) await fx.supplierStatusGate.promise;
      const supplier = fx.suppliers.find((item) => item.id === supplierId);
      supplier.status = status;
      for (const listener of fx.changeListeners) listener({ supplierId, changeType: 'supplier-status' });
      return supplier;
    }),
    stageSupplierImportBatch: vi.fn(), startSupplierImport: vi.fn(),
    subscribeSupplierCatalogChanges: vi.fn((_handle, callback) => {
      fx.changeListener = callback;
      fx.changeListeners.add(callback);
      return () => { fx.changeListeners.delete(callback); if (fx.changeListener === callback) fx.changeListener = null; };
    })
  };
});
vi.mock('../../services/suppliers/supplierImportWorkerClient', () => ({
  createSupplierImportWorkerClient: vi.fn(), getSupplierImportWorkerUrl: () => '/assets/supplierImport.worker.js',
  prepareSupplierImportWorker: vi.fn()
}));
vi.mock('../../pwa/bootSurface', () => ({ protectedSurface: () => {} }));
vi.mock('../../pwa/supplierOfflineResources', () => ({
  collectSupplierModuleAssets: () => [], inspectSupplierOfflineResources: async () => ({ ready: true, missing: [] })
}));

import SupplierCatalogPage from '../SupplierCatalogPage';

const supplier = (id, name, status = 'active') => ({ id, name, nameKey: name.toLowerCase(), status });
const list = (id, supplierId, version, { status = 'published', importedAt = '2027-01-01T12:00:00.000Z' } = {}) => ({
  id, supplierId, version, status, importedAt, filename: `${id}.csv`,
  validFrom: '2026-12-21', validTo: '2027-12-26', validityConfirmed: true,
  businessTimeZone: 'America/Mexico_City', currency: 'MXN', counts: { total: 20, valid: 20, incomplete: 0, invalid: 0 }, offerCount: 20
});
const offerPage = (currentList, page = 0, { price = currentList?.id === 'list-a-current' ? '33.00'
  : currentList?.supplierId === 'supplier-a' ? '11.00' : '22.00', hasMore = false } = {}) => ({
  list: currentList,
  rows: [{ id: `${currentList.id}:${page}`, sourceRow: page * 10 + 2, barcode: '0000123456789', description: `${currentList.supplierId} oferta página ${page}`,
    finalPrice: { state: 'valid', amount: price }, listPrice: { state: 'valid', amount: price }, currency: 'MXN', quality: 'valid' }],
  page, pageSize: 10, hasMore
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};
const pageQuery = (targetList, page) => fx.offerReads.get(`${targetList.id}:${page}`)?.shift();
const selectHistorySupplier = (id) => fireEvent.change(within(document.getElementById('supplier-management')).getAllByLabelText('Proveedor')[1], { target: { value: id } });
const selectImportSupplier = (id) => fireEvent.change(within(document.getElementById('supplier-management')).getAllByLabelText('Proveedor')[0], { target: { value: id } });
const supplierSelects = () => within(document.getElementById('supplier-management')).getAllByLabelText('Proveedor');
const visiblePrice = async (amount) => {
  const matches = await screen.findAllByText(new RegExp(amount.replace('.', '\\.'), 'u'));
  expect(matches.length).toBeGreaterThan(0);
};
const absentPrice = (amount) => expect(screen.queryAllByText(new RegExp(amount.replace('.', '\\.'), 'u'))).toHaveLength(0);
const openPublishedList = async () => {
  await screen.findByRole('button', { name: 'Consultar' });
  fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
};

beforeEach(() => {
  fx.access = {
    allowed: true, actorKey: 'admin:query-test', sessionId: 'session-query-test', deviceRef: 'device-query-test',
    tenant: { opaqueId: 'tenant-query-test', databaseName: 'tenant_query_test', generation: 1 }, generation: 1
  };
  fx.runtime = { generation: 1 };
  fx.app = { licenseValid: true, licenseStatus: 'valid', role: 'admin', adminId: 'admin-query-test' };
  fx.suppliers = [supplier('supplier-a', 'Proveedor Ámbar'), supplier('supplier-b', 'Proveedor Azul')];
  fx.lists = [list('list-a', 'supplier-a', 1), list('list-b', 'supplier-b', 3)];
  fx.offerReads = new Map();
  fx.archiveListGate = null;
  fx.archiveListCalls = [];
  fx.supplierStatusGate = null;
  fx.supplierStatusCalls = [];
  fx.changeListener = null;
  fx.changeListeners.clear();
  fx.listSupplierCalls.mockClear();
  fx.getSupplierImportJobs.mockReset().mockResolvedValue([]);
  fx.getSupplierReadyImport.mockReset().mockResolvedValue(null);
  fx.getSupplierById.mockReset().mockImplementation(async (_handle, supplierId) => (
    fx.suppliers.find((item) => item.id === supplierId) || null
  ));
  fx.getSupplierPublicationReview.mockReset().mockResolvedValue(null);
  fx.getStagedSupplierOfferPage.mockReset().mockResolvedValue({ rows: [] });
  fx.getSupplierOfferPage.mockClear();
  fx.getSupplierHistoricalOfferPage.mockReset().mockImplementation(async (_handle, listId, options) => {
    const historicalList = fx.lists.find((item) => item.id === listId && ['published', 'archived'].includes(item.status));
    const owner = fx.suppliers.find((item) => item.id === options.supplierId);
    if (!historicalList || historicalList.supplierId !== options.supplierId || !owner) return { list: null, rows: [], hasMore: false };
    return offerPage(historicalList, options.page || 0);
  });
  fx.querySupplierOffersByBarcode.mockReset().mockResolvedValue({ rows: [], hasNextPage: false, nextCursor: null });
  fx.searchSupplierOffersByName.mockReset().mockResolvedValue({ rows: [], hasNextPage: false, nextCursor: null });
  fx.getSupplierPublishedListSummary.mockReset().mockResolvedValue([]);
  fx.listSuppliers.mockReset().mockImplementation(async (_handle, { offset = 0, limit = 30, status = 'active' } = {}) => {
    fx.listSupplierCalls({ offset, limit, status });
    return fx.suppliers.filter((item) => item.status === status).slice(offset, offset + limit);
  });
  fx.getSupplierOfferPage.mockImplementation(async (_handle, listId, options) => {
    const currentList = published(listId);
    const currentSupplier = fx.suppliers.find((item) => item.id === options.supplierId);
    if (!currentList || currentList.supplierId !== options.supplierId || currentSupplier?.status !== 'active') {
      return { list: null, rows: [], hasMore: false };
    }
    const pending = pageQuery(currentList, options.page || 0);
    return pending ? pending.promise : offerPage(currentList, options.page || 0);
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const published = (listId) => fx.lists.find((item) => item.id === listId && item.status === 'published') || null;
const usePaginatedSupplierB = () => fx.getSupplierOfferPage.mockImplementation(async (_handle, listId, options) => {
  const currentList = published(listId);
  const currentSupplier = fx.suppliers.find((item) => item.id === options.supplierId);
  if (!currentList || currentList.supplierId !== options.supplierId || currentSupplier?.status !== 'active') {
    return { list: null, rows: [], hasMore: false };
  }
  const page = options.page || 0;
  const pending = pageQuery(currentList, page);
  if (pending) return pending.promise;
  return offerPage(currentList, page, {
    price: currentList.supplierId === 'supplier-b' ? (page === 0 ? '22.00' : '24.00') : '11.00',
    hasMore: currentList.id === 'list-b' && page === 0
  });
});
const renderPage = () => {
  const view = render(<SupplierCatalogPage />);
  fireEvent.click(view.container.querySelector('#supplier-management > summary'));
  return view;
};

describe('SupplierCatalogPage query identity', () => {
  it('opens archived list rows only through the explicit history read path', async () => {
    fx.lists[0].status = 'archived';
    renderPage();
    const button = await screen.findByRole('button', { name: 'Consultar historial' });
    fireEvent.click(button);
    await screen.findByRole('heading', { name: 'Proveedor Ámbar · Versión 1' });
    expect(fx.getSupplierHistoricalOfferPage).toHaveBeenCalledWith(expect.anything(), 'list-a', expect.objectContaining({
      supplierId: 'supplier-a', page: 0, pageSize: 10
    }));
    expect(await screen.findByText(/Vista histórica · no participa en la comparación actual/u)).toBeInTheDocument();
    expect(screen.getByText('supplier-a oferta página 0')).toBeInTheDocument();
  });

  it('clears provider A immediately, then keeps only the newest response after A → B → A', async () => {
    const a1 = deferred(); const b = deferred(); const a2 = deferred();
    const view = renderPage();
    await openPublishedList();
    await visiblePrice('11.00');
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    fx.offerReads.set('list-a:0', [a1, a2]);
    fx.offerReads.set('list-b:0', [b]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    expect(screen.queryByText('supplier-a oferta página 0')).not.toBeInTheDocument();
    selectImportSupplier('supplier-b');
    expect(screen.queryByText('supplier-a oferta página 0')).not.toBeInTheDocument();
    await screen.findByText('list-b.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    selectImportSupplier('supplier-a');
    await screen.findByText('list-a.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));

    await act(async () => { b.resolve(offerPage(published('list-b'), 0, { price: '22.00' })); });
    absentPrice('22.00');
    await act(async () => {
      a2.resolve(offerPage(published('list-a'), 0, { price: '33.00' }));
      await Promise.resolve();
    });
    await visiblePrice('33.00');
    await act(async () => { a1.resolve(offerPage(published('list-a'), 0, { price: '11.00' })); });
    expect(screen.getByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).toBeVisible();
    await visiblePrice('33.00');
    absentPrice('22.00');
    absentPrice('11.00');
    view.unmount();
  });

  it('discards page responses that resolve in reverse order and lets the user close a pending open', async () => {
    const first = deferred(); const second = deferred();
    fx.offerReads.set('list-a:1', [first]);
    fx.offerReads.set('list-a:2', [second]);
    fx.getSupplierOfferPage.mockImplementation(async (_handle, listId, options) => {
      const currentList = published(listId);
      if (!currentList || currentList.supplierId !== options.supplierId) return { list: null, rows: [], hasMore: false };
      const pending = pageQuery(currentList, options.page || 0);
      return pending ? pending.promise : offerPage(currentList, options.page || 0, { hasMore: true });
    });
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await screen.findByRole('heading', { name: 'Proveedor Ámbar · Versión 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente de ofertas' }));
    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente de ofertas' }));
    await act(async () => { second.resolve(offerPage(published('list-a'), 2, { price: '32.00', hasMore: false })); });
    await visiblePrice('32.00');
    await act(async () => { first.resolve(offerPage(published('list-a'), 1, { price: '21.00', hasMore: true })); });
    await visiblePrice('32.00');
    absentPrice('21.00');

    const pendingOpen = deferred();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    fx.offerReads.set('list-a:0', [pendingOpen]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cerrar consulta' }));
    await act(async () => { pendingOpen.resolve(offerPage(published('list-a'), 0, { price: '55.00' })); });
    expect(screen.queryByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).not.toBeInTheDocument();
    expect(screen.queryByText(/55\.00/)).not.toBeInTheDocument();
  });

  it('closes prices after a list is archived or replaced in another tab and revalidates on resume', async () => {
    renderPage();
    await openPublishedList();
    await visiblePrice('11.00');
    fx.lists.find((item) => item.id === 'list-a').status = 'archived';
    await act(async () => { fx.changeListener?.({ supplierId: 'supplier-a', listId: 'list-a', changeType: 'list-archived' }); });
    absentPrice('11.00');
    expect(screen.queryByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).not.toBeInTheDocument();

    fx.lists.find((item) => item.id === 'list-a').status = 'published';
    await act(async () => { fx.changeListener?.({ supplierId: 'supplier-a', listId: 'list-a', changeType: 'list-published' }); });
    await openPublishedList();
    await visiblePrice('11.00');
    fx.lists.find((item) => item.id === 'list-a').status = 'archived';
    fx.lists.push(list('list-a-new', 'supplier-a', 2));
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    absentPrice('11.00');

    fx.lists.find((item) => item.id === 'list-a-new').status = 'archived';
    fx.lists.push(list('list-a-current', 'supplier-a', 3));
    await act(async () => { fx.changeListener?.({ supplierId: 'supplier-a', listId: 'list-a-current', replacedListId: 'list-a-new', changeType: 'list-published' }); });
    await screen.findByText('list-a-current.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await visiblePrice('33.00');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Archivar proveedor' }));
    await waitFor(() => absentPrice('33.00'));
    absentPrice('11.00');
  });

  it('keeps provider B and its current offer page when a delayed list archive for A finishes', async () => {
    const archiveGate = deferred();
    fx.archiveListGate = archiveGate;
    usePaginatedSupplierB();
    renderPage();
    await screen.findByText('list-a.csv');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Archivar', exact: true }));
    await waitFor(() => expect(fx.archiveListCalls).toEqual(['list-a']));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await visiblePrice('22.00');
    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente de ofertas' }));
    await visiblePrice('24.00');
    expect(screen.getByText('Página 2')).toBeVisible();

    await act(async () => { archiveGate.resolve(); });
    await waitFor(() => expect(fx.lists.find((item) => item.id === 'list-a').status).toBe('archived'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Proveedor Azul · Versión 3' })).toBeVisible());
    expect(supplierSelects()[0]).toHaveValue('supplier-b');
    expect(supplierSelects()[1]).toHaveValue('supplier-b');
    expect(screen.getByText('list-b.csv')).toBeVisible();
    expect(screen.getByText('Página 2')).toBeVisible();
    await visiblePrice('24.00');
    absentPrice('11.00');
  });

  it('keeps provider B and its current offer page when a delayed provider archive for A finishes', async () => {
    const archiveGate = deferred();
    fx.supplierStatusGate = archiveGate;
    usePaginatedSupplierB();
    renderPage();
    await screen.findByText('list-a.csv');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Archivar proveedor' }));
    await waitFor(() => expect(fx.supplierStatusCalls).toEqual([{ supplierId: 'supplier-a', status: 'archived' }]));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await visiblePrice('22.00');
    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente de ofertas' }));
    await visiblePrice('24.00');
    expect(screen.getByText('Página 2')).toBeVisible();

    await act(async () => { archiveGate.resolve(); });
    await waitFor(() => expect(fx.suppliers.find((item) => item.id === 'supplier-a').status).toBe('archived'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Proveedor Azul · Versión 3' })).toBeVisible());
    expect(supplierSelects()[0]).toHaveValue('supplier-b');
    expect(supplierSelects()[1]).toHaveValue('supplier-b');
    expect(screen.getByText('list-b.csv')).toBeVisible();
    expect(screen.getByText('Página 2')).toBeVisible();
    await visiblePrice('24.00');
    absentPrice('11.00');
  });

  it('does not let a refresh started for A restore A after the user selects B', async () => {
    renderPage();
    await screen.findByText('list-a.csv');
    const staleSupplier = deferred();
    fx.getSupplierById.mockImplementation(async (_handle, supplierId) => (
      supplierId === 'supplier-a' ? staleSupplier.promise : fx.suppliers.find((item) => item.id === supplierId) || null
    ));
    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-a', changeType: 'supplier-status' });
    });
    await waitFor(() => expect(fx.getSupplierById).toHaveBeenCalledWith(expect.anything(), 'supplier-a'));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    await act(async () => { staleSupplier.resolve(supplier('supplier-a', 'Proveedor Ámbar obsoleto')); });

    await waitFor(() => expect(supplierSelects()[0]).toHaveValue('supplier-b'));
    expect(supplierSelects()[1]).toHaveValue('supplier-b');
    expect(screen.queryByText('list-a.csv')).not.toBeInTheDocument();
  });

  it('does not let a rejected refresh for A replace B errors or leave a stale loading state', async () => {
    renderPage();
    await screen.findByText('list-a.csv');
    const staleSupplier = deferred();
    fx.getSupplierById.mockImplementation(async (_handle, supplierId) => (
      supplierId === 'supplier-a' ? staleSupplier.promise : fx.suppliers.find((item) => item.id === supplierId) || null
    ));
    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-a', changeType: 'supplier-status' });
    });
    await waitFor(() => expect(fx.getSupplierById).toHaveBeenCalledWith(expect.anything(), 'supplier-a'));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    await act(async () => { staleSupplier.reject(new Error('stale refresh rejection')); });

    expect(supplierSelects()[0]).toHaveValue('supplier-b');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Actualizando…')).not.toBeInTheDocument();
  });

  it('keeps the newest A record through a notification refresh and A → B → A', async () => {
    const view = renderPage();
    await screen.findByText('list-a.csv');
    const staleSupplier = deferred();
    fx.getSupplierById.mockImplementation(async (_handle, supplierId) => (
      supplierId === 'supplier-a' ? staleSupplier.promise : fx.suppliers.find((item) => item.id === supplierId) || null
    ));
    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-a', changeType: 'supplier-status' });
    });
    await waitFor(() => expect(fx.getSupplierById).toHaveBeenCalledWith(expect.anything(), 'supplier-a'));

    fx.suppliers[0].name = 'Proveedor Ámbar vigente';
    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    selectImportSupplier('supplier-a');
    await screen.findByText('list-a.csv');
    await act(async () => { staleSupplier.resolve(supplier('supplier-a', 'Proveedor Ámbar obsoleto')); });

    vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Archivar proveedor' }));
    expect(window.confirm).toHaveBeenCalledWith('¿Archivar al proveedor Proveedor Ámbar vigente?');
    expect(supplierSelects()[0]).toHaveValue('supplier-a');
    view.unmount();
  });

  it('does not adopt a READY import returned by a refresh after a later provider selection', async () => {
    renderPage();
    await screen.findByText('list-a.csv');
    fx.suppliers.push(supplier('supplier-c', 'Proveedor Cobalto'));
    const ready = deferred();
    const readyJob = { id: 'job-ready-a', supplierId: 'supplier-a', leaseOwner: 'lease-a', status: 'ready' };
    fx.getSupplierImportJobs.mockReset().mockResolvedValue([]).mockResolvedValueOnce([readyJob]);
    fx.getSupplierReadyImport.mockImplementationOnce(() => ready.promise);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(fx.getSupplierReadyImport).toHaveBeenCalledTimes(1));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    await act(async () => {
      ready.resolve({ job: readyJob, list: list('ready-list-a', 'supplier-a', 4, { status: 'staging' }) });
    });

    await waitFor(() => expect(supplierSelects()[0]).toHaveValue('supplier-b'));
    expect(screen.queryByRole('heading', { name: 'Revisión antes de publicar' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Se recuperó una preparación/u)).not.toBeInTheDocument();
    expect(screen.queryByText('list-b.csv')).toBeInTheDocument();
  });

  it('invalidates an initial offer response when the same list is archived in another tab', async () => {
    const oldRead = deferred();
    const staleList = { ...published('list-a') };
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fx.offerReads.set('list-a:0', [oldRead]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalled());

    fx.lists.find((item) => item.id === 'list-a').status = 'archived';
    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-a', listId: 'list-a', changeType: 'list-archived' });
    });
    await act(async () => { oldRead.resolve(offerPage(staleList, 0, { price: '11.00' })); });

    absentPrice('11.00');
    expect(screen.queryByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).not.toBeInTheDocument();
    expect(screen.queryByText('Cargando precios…')).not.toBeInTheDocument();
  });

  it.each([
    ['replacement', (oldList) => {
      oldList.status = 'archived';
      fx.lists.push(list('list-a-next', 'supplier-a', 2));
      return { supplierId: 'supplier-a', listId: 'list-a-next', replacedListId: 'list-a', changeType: 'list-published' };
    }],
    ['supplier archive', () => {
      fx.suppliers.find((item) => item.id === 'supplier-a').status = 'archived';
      return { supplierId: 'supplier-a', changeType: 'supplier-status' };
    }]
  ])('invalidates an initial offer response after %s', async (_label, mutate) => {
    const oldRead = deferred();
    const staleList = { ...published('list-a') };
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fx.offerReads.set('list-a:0', [oldRead]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalled());

    let change;
    await act(async () => {
      change = mutate(fx.lists.find((item) => item.id === 'list-a'));
      fx.changeListener?.(change);
    });
    await act(async () => { oldRead.resolve(offerPage(staleList, 0, { price: '11.00' })); });

    absentPrice('11.00');
    expect(screen.queryByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toHaveTextContent(/11\.00/u);
  });

  it('revalidates a pending query after a missed notification and page resume', async () => {
    const oldRead = deferred();
    const staleList = { ...published('list-a') };
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fx.offerReads.set('list-a:0', [oldRead]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalledTimes(1));

    fx.lists.find((item) => item.id === 'list-a').status = 'archived';
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    await act(async () => { oldRead.resolve(offerPage(staleList, 0, { price: '11.00' })); });

    absentPrice('11.00');
    expect(screen.queryByText('Cargando precios…')).not.toBeInTheDocument();
  });

  it('keeps a pending query when another published version legitimately coexists', async () => {
    const currentRead = deferred();
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fx.offerReads.set('list-a:0', [currentRead]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalledTimes(1));

    fx.lists.push(list('list-a-coexisting', 'supplier-a', 4));
    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-a', listId: 'list-a-coexisting', changeType: 'list-published' });
    });
    expect(fx.getSupplierOfferPage).toHaveBeenCalledTimes(1);
    await act(async () => { currentRead.resolve(offerPage(published('list-a'), 0, { price: '11.00' })); });

    await visiblePrice('11.00');
    expect(screen.getByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).toBeVisible();
  });

  it('ignores a rejected obsolete response after a newer provider query is visible', async () => {
    const oldRead = deferred();
    const currentRead = deferred();
    renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fx.offerReads.set('list-a:0', [oldRead]);
    fx.offerReads.set('list-b:0', [currentRead]);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalledTimes(1));

    selectImportSupplier('supplier-b');
    await screen.findByText('list-b.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    await waitFor(() => expect(fx.getSupplierOfferPage).toHaveBeenCalledTimes(2));
    await act(async () => { currentRead.resolve(offerPage(published('list-b'), 0, { price: '22.00' })); });
    await visiblePrice('22.00');
    await act(async () => { oldRead.reject(new Error('obsolete query rejected')); });

    expect(screen.getByRole('heading', { name: 'Proveedor Azul · Versión 3' })).toBeVisible();
    expect(screen.getAllByText(/22\.00/u)).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Cargando precios…')).not.toBeInTheDocument();
  });

  it('keeps the latest active-provider page after an older refresh finishes', async () => {
    fx.suppliers = Array.from({ length: 31 }, (_, index) => supplier(
      `supplier-${String(index).padStart(2, '0')}`, `Proveedor ${String(index).padStart(2, '0')}`
    ));
    fx.lists = [list('list-page-zero', 'supplier-00', 1)];
    renderPage();
    await screen.findByText('list-page-zero.csv');
    const staleRows = deferred();
    fx.listSuppliers.mockClear();
    fx.listSuppliers.mockImplementationOnce(() => staleRows.promise);

    await act(async () => {
      fx.changeListener?.({ supplierId: 'supplier-00', changeType: 'supplier-status' });
    });
    await waitFor(() => expect(fx.listSuppliers).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Más proveedores activos' }));
    await waitFor(() => expect(screen.getByText(/Proveedores activos · página 2/u)).toBeInTheDocument());
    await waitFor(() => expect(supplierSelects()[0].options).toHaveLength(3));

    await act(async () => { staleRows.resolve(fx.suppliers.slice(0, 31)); });
    const activeOptions = [...supplierSelects()[0].options].map((option) => option.textContent);
    expect(screen.getByText(/Proveedores activos · página 2/u)).toBeInTheDocument();
    expect(activeOptions.some((name) => name.includes('Proveedor 30'))).toBe(true);
    expect(activeOptions.some((name) => name.includes('Proveedor 01'))).toBe(false);
  });

  it('hides an authorized result immediately when tenant generation or authority changes', async () => {
    const pending = deferred();
    fx.offerReads.set('list-a:0', [pending]);
    const view = renderPage();
    await screen.findByRole('button', { name: 'Consultar' });
    fireEvent.click(screen.getByRole('button', { name: 'Consultar' }));
    fx.access = { ...fx.access, generation: 2, tenant: { ...fx.access.tenant, generation: 2 } };
    view.rerender(<SupplierCatalogPage />);
    await waitFor(() => expect(screen.queryByText('supplier-a oferta página 0')).not.toBeInTheDocument());
    await act(async () => { pending.resolve(offerPage(published('list-a'), 0, { price: '77.00' })); });
    absentPrice('77.00');
    expect(screen.queryByRole('heading', { name: 'Proveedor Ámbar · Versión 1' })).not.toBeInTheDocument();
    fx.access = { ...fx.access, allowed: false, code: 'SUPPLIER_PRO_REQUIRED', message: 'Licencia Pro requerida.' };
    fx.app = { ...fx.app, licenseValid: false, licenseStatus: 'expired', role: 'staff' };
    view.rerender(<SupplierCatalogPage />);
    expect(screen.getByRole('heading', { name: 'Acceso a Proveedores bloqueado' })).toBeVisible();
    absentPrice('77.00');
  });

  it('keeps coexistence as separate published versions and exposes paginated supplier history', async () => {
    fx.suppliers = Array.from({ length: 43 }, (_, index) => supplier(`supplier-${String(index).padStart(2, '0')}`, `Proveedor ${String(index).padStart(2, '0')}`,
      index % 6 === 0 ? 'archived' : 'active'));
    fx.lists = Array.from({ length: 23 }, (_, index) => list(`history-${String(index).padStart(2, '0')}`, 'supplier-01', index + 1,
      { importedAt: '2027-01-01T12:00:00.000Z' }));
    const view = renderPage();
    expect(await screen.findByText('Versión 23')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Más versiones' }));
    expect(await screen.findByText('Versión 1')).toBeVisible();
    const historyFilter = await screen.findByLabelText('Mostrar proveedores');
    fireEvent.change(historyFilter, { target: { value: 'active' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Más proveedores de historial' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Más proveedores de historial' }));
    await waitFor(() => expect(supplierSelects()[1]).toHaveTextContent('Proveedor 41'));
    selectHistorySupplier('supplier-41');
    await waitFor(() => expect(supplierSelects()[1]).toHaveValue('supplier-41'));
    fireEvent.change(historyFilter, { target: { value: 'archived' } });
    await waitFor(() => expect(supplierSelects()[1].options.length).toBeGreaterThan(2));
    expect([...supplierSelects()[1].options].some((option) => /archivado/u.test(option.textContent))).toBe(true);
    view.unmount();
  });

  it('returns to a populated provider page when its last active supplier is archived', async () => {
    const archivedIds = new Set([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 42]);
    fx.suppliers = Array.from({ length: 43 }, (_, index) => supplier(`supplier-${String(index).padStart(2, '0')}`,
      `Proveedor ${String(index).padStart(2, '0')}`, archivedIds.has(index) ? 'archived' : 'active'));
    const view = renderPage();
    const moreHistoryProviders = screen.getByRole('button', { name: 'Más proveedores de historial' });
    await waitFor(() => expect(moreHistoryProviders).toBeEnabled());
    fireEvent.click(moreHistoryProviders);
    await waitFor(() => expect(supplierSelects()[1]).toHaveTextContent('Proveedor 41'));
    selectHistorySupplier('supplier-41');

    const moreActiveProviders = screen.getByRole('button', { name: 'Más proveedores activos' });
    await waitFor(() => expect(moreActiveProviders).toBeEnabled());
    fireEvent.click(moreActiveProviders);
    await waitFor(() => expect(screen.getByText(/Proveedores activos · página 2/u)).toBeInTheDocument());
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Archivar proveedor' }));
    await waitFor(() => expect(screen.getByText(/Proveedores activos · página 1/u)).toBeInTheDocument());
    expect(screen.queryByText(/Proveedores activos · página 2/u)).not.toBeInTheDocument();
    view.unmount();
  });
});
