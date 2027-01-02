// @vitest-environment node
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/dexie', async () => {
  const { default: TestDexie } = await import('dexie');
  const db = new TestDexie('supplier-catalog-repository-test');
  db.version(1).stores({
    menu: 'id, barcode',
    product_batches: 'id, productId',
    suppliers: 'id, nameKey, status, createdAt, updatedAt',
    supplier_price_lists: 'id, supplierId, status, importedAt, validFrom, validTo, fileHash, [supplierId+fingerprint], [supplierId+status], [supplierId+importedAt], [supplierId+status+importedAt]',
    supplier_price_offers: 'id, listId, barcode, normalizedName, quality, rowNumber, [listId+rowNumber], [listId+barcode], [listId+normalizedName], [listId+quality]',
    supplier_import_jobs: 'id, status, phase, listId, supplierId, tenantOpaqueId, tenantDatabaseName, tenantGeneration, actorGeneration, leaseExpiresAt, updatedAt, [status+leaseExpiresAt], [tenantOpaqueId+tenantDatabaseName+status+leaseExpiresAt], [tenantOpaqueId+tenantDatabaseName+updatedAt]'
  });
  return { db, STORES: {
    SUPPLIERS: 'suppliers', SUPPLIER_PRICE_LISTS: 'supplier_price_lists',
    SUPPLIER_PRICE_OFFERS: 'supplier_price_offers', SUPPLIER_IMPORT_JOBS: 'supplier_import_jobs'
  } };
});
vi.mock('../../auth/bindActorTransaction', () => ({ bindActorTransaction: vi.fn() }));
vi.mock('../../storageManager', () => ({ default: { estimateQuota: async () => ({ quota: 1_000_000_000, usage: 0 }) } }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: {
  getState: () => ({ companyProfile: { timezone: 'America/Mexico_City' } })
} }));

import { db } from '../../db/dexie';
import { getSupplierListValidityStatus, isSupplierOfferUsable } from '../supplierImportRules';
import { getBusinessDateKey } from '../../../utils/businessTime';
import {
  cancelSupplierImport,
  cleanupStagedSupplierImport,
  createSupplier,
  correctStagedSupplierBarcode,
  finishSupplierImportStaging,
  getSupplierReadyImport,
  getStagedSupplierOfferPage,
  getSupplierLists,
  getSupplierListPage,
  getSupplierHistoricalOfferPage,
  getSupplierHistoricalBarcodeOffers,
  getSupplierPublishedListSummary,
  getSupplierById,
  getSupplierImportJobs,
  getSupplierOfferPage,
  getSupplierPublicationReview,
  publishSupplierList,
  querySupplierOffersByBarcode,
  recoverStaleSupplierImports,
  renewSupplierImportLease,
  searchSupplierOffersByName,
  listSuppliers,
  setSupplierStatus,
  archiveSupplierList,
  subscribeSupplierCatalogChanges,
  stageSupplierImportBatch,
  startSupplierImport
} from '../supplierCatalogRepository';

const tenant = { opaqueId: 'tenant-test', databaseName: db.name, generation: 1 };
const handle = { context: tenant, actorHandle: {}, assertCurrent: () => ({
  actorKey: 'admin:owner-test', sessionId: 'session-test', deviceRef: 'device-test', generation: 1, tenant
}) };
const handleFor = ({ actorKey = 'admin:owner-test', sessionId = 'session-test', deviceRef = 'device-test', generation = 1, actorGeneration = 1 } = {}) => {
  const contextTenant = { ...tenant, generation };
  return { context: contextTenant, actorHandle: {}, assertCurrent: () => ({
    actorKey, sessionId, deviceRef, generation: actorGeneration, tenant: contextTenant
  }) };
};

const analysis = (fileHash) => ({ format: 'csv', fileName: 'lista; semanal.csv', fileBytes: 256,
  rowCount: 3, fileHash });
const mapping = { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 };
const offer = (rowNumber, barcode, description, price) => ({
  rowNumber, sourceRow: rowNumber, barcode, barcodeState: 'valid', description,
  normalizedName: description.toLowerCase(), presentation: 'caja',
  listPrice: { state: 'valid', amount: price, raw: price },
  finalPrice: { state: 'zero', amount: '0', raw: '0' }, currency: 'MXN',
  promotion: '', promotionValidityState: 'not_applicable', quality: 'valid', issues: []
});

const prepare = async ({ supplierId, fileHash, validFrom = '2026-12-21', validTo = '2026-12-26', rows,
  summary = null, conflictBarcodes = [] }) => {
  const started = await startSupplierImport(handle, { supplierId, analysis: analysis(fileHash), mapping,
    headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom, validTo, validityConfirmed: true });
  await stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
    offset: 0, rows, nextOffset: 3, totalRows: 3,
    summary: summary || { total: rows.length, valid: rows.filter((row) => row.quality === 'valid').length,
      incomplete: rows.filter((row) => row.quality === 'incomplete').length,
      invalid: rows.filter((row) => row.quality === 'invalid').length,
      ignored: rows.filter((row) => row.quality === 'ignored').length, duplicateRows: 0,
      conflictCodes: conflictBarcodes.length }, conflictBarcodes });
  const hidden = await getStagedSupplierOfferPage(handle, started.list.id, { page: 0, pageSize: 50 });
  expect(hidden).toMatchObject({ list: null, rows: [] });
  const prepared = await finishSupplierImportStaging(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner });
  return { started, prepared };
};
const reviewedDigest = async (prepared, activeHandle = handle) => (
  await getSupplierPublicationReview(activeHandle, prepared.list.id)
).evidenceDigest;

beforeEach(async () => {
  db.close();
  await Dexie.delete(db.name);
  await db.open();
});
afterEach(() => { db.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('supplier catalog repository', () => {
  it('receives cross-tab invalidations only for its current tenant and rechecks its handle', async () => {
    let resolveChange;
    const changePromise = new Promise((resolve) => { resolveChange = resolve; });
    const unsubscribe = subscribeSupplierCatalogChanges(handle, resolveChange);
    const otherTab = new BroadcastChannel('lanzo-supplier-catalog-invalidations-v1');
    try {
      otherTab.postMessage({ type: 'supplier-catalog-changed', tenantOpaqueId: 'another-tenant',
        tenantDatabaseName: tenant.databaseName, supplierId: 'supplier-b', changeType: 'list-archived' });
      otherTab.postMessage({ type: 'supplier-catalog-changed', tenantOpaqueId: tenant.opaqueId,
        tenantDatabaseName: tenant.databaseName, supplierId: 'supplier-a', listId: 'list-a', changeType: 'list-archived' });
      const received = await Promise.race([changePromise, new Promise((_, reject) => {
        setTimeout(() => reject(new Error('cross-tab invalidation was not delivered')), 1_000);
      })]);
      expect(received).toEqual(expect.objectContaining({ supplierId: 'supplier-a', listId: 'list-a' }));
    } finally {
      unsubscribe();
      otherTab.close();
    }
  });

  it('reads recent import jobs from a tenant index without letting another business crowd the page', async () => {
    await db.table('supplier_import_jobs').bulkAdd([
      { id: 'current-job', status: 'completed', tenantOpaqueId: tenant.opaqueId,
        tenantDatabaseName: tenant.databaseName, updatedAt: '2026-01-01T00:00:00.000Z' },
      ...Array.from({ length: 40 }, (_, index) => ({ id: `other-tenant-${index}`, status: 'completed',
        tenantOpaqueId: 'another-business', tenantDatabaseName: tenant.databaseName,
        updatedAt: `2027-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z` }))
    ]);
    await expect(getSupplierImportJobs(handle, { limit: 1 })).resolves.toEqual([
      expect.objectContaining({ id: 'current-job', tenantOpaqueId: tenant.opaqueId })
    ]);
  });

  it('reads supplier list history by indexed pages across published and archived versions', async () => {
    const supplier = await createSupplier(handle, 'Historial');
    await db.table('supplier_price_lists').bulkAdd([
      { id: 'history-a', supplierId: supplier.id, status: 'published', importedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'history-b', supplierId: supplier.id, status: 'archived', importedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'history-c', supplierId: supplier.id, status: 'published', importedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'history-hidden', supplierId: supplier.id, status: 'staging', importedAt: '2026-01-04T00:00:00.000Z' },
      { id: 'other-supplier', supplierId: 'other', status: 'published', importedAt: '2026-01-05T00:00:00.000Z' }
    ]);

    await expect(getSupplierLists(handle, supplier.id, { offset: 0, limit: 2 }))
      .resolves.toEqual([expect.objectContaining({ id: 'history-b' }), expect.objectContaining({ id: 'history-c' })]);
    await expect(getSupplierLists(handle, supplier.id, { offset: 2, limit: 2 }))
      .resolves.toEqual([expect.objectContaining({ id: 'history-a' })]);
  });

  it('loads only exact archived barcode rows for the requested provider history', async () => {
    const supplier = await createSupplier(handle, 'Proveedor con versiones');
    const other = await createSupplier(handle, 'Otro proveedor');
    await db.table('supplier_price_lists').bulkAdd([
      { id: 'history-current', supplierId: supplier.id, status: 'published', importedAt: '2027-03-10T12:00:00Z' },
      { id: 'history-old', supplierId: supplier.id, status: 'archived', importedAt: '2027-03-01T12:00:00Z' },
      { id: 'history-other-provider', supplierId: other.id, status: 'archived', importedAt: '2027-03-02T12:00:00Z' },
      { id: 'history-staging', supplierId: supplier.id, status: 'staging', importedAt: '2027-03-11T12:00:00Z' }
    ]);
    await db.table('supplier_price_offers').bulkAdd([
      { ...offer(2, '0007', 'Producto', '19'), id: 'history-current:2', listId: 'history-current' },
      { ...offer(2, '0007', 'Producto', '17'), id: 'history-old:2', listId: 'history-old' },
      { ...offer(2, '0007', 'Producto', '16'), id: 'history-other-provider:2', listId: 'history-other-provider' },
      { ...offer(2, '0007', 'Producto', '15'), id: 'history-staging:2', listId: 'history-staging' }
    ]);

    const history = await getSupplierHistoricalBarcodeOffers(handle, supplier.id, '0007');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ list: { id: 'history-old', status: 'archived' },
      supplier: { id: supplier.id }, rows: [expect.objectContaining({ barcode: '0007' })], ambiguous: false });
    await expect(getSupplierHistoricalBarcodeOffers(handle, other.id, '0007')).resolves.toHaveLength(1);
    await expect(getSupplierHistoricalBarcodeOffers(handle, supplier.id, '7')).resolves.toEqual([]);
  });

  it('pages every published and archived version deterministically across equal import times', async () => {
    const supplier = await createSupplier(handle, 'Historial cursor');
    const importedAt = '2026-01-03T00:00:00.000Z';
    const records = Array.from({ length: 47 }, (_, index) => ({
      id: `version-${String(index).padStart(2, '0')}`,
      supplierId: supplier.id,
      status: index % 3 === 0 ? 'archived' : 'published',
      importedAt: index < 31 ? importedAt : `2026-01-${String(4 + index - 31).padStart(2, '0')}T00:00:00.000Z`
    }));
    records.push({ id: 'version-hidden-staging', supplierId: supplier.id, status: 'staging', importedAt: '2027-01-01T00:00:00.000Z' });
    await db.table('supplier_price_lists').bulkAdd(records);

    const seen = [];
    let cursor = null;
    let pageCount = 0;
    while (true) {
      const result = await getSupplierListPage(handle, supplier.id, { cursor, limit: 9 });
      seen.push(...result.lists.map((list) => list.id));
      pageCount += 1;
      if (!result.hasMore) break;
      cursor = result.nextCursor;
    }
    const expected = records.filter((list) => ['published', 'archived'].includes(list.status))
      .sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt))
        || String(right.id).localeCompare(String(left.id))).map((list) => list.id);
    expect(pageCount).toBeGreaterThan(2);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(47);
  });

  it('paginates active and archived suppliers separately without allowing archived rows to displace active rows', async () => {
    await db.table('suppliers').bulkAdd(Array.from({ length: 42 }, (_, index) => ({
      id: `supplier-${String(index).padStart(2, '0')}`,
      name: `Proveedor ${String(index).padStart(2, '0')}`,
      nameKey: `proveedor ${String(index).padStart(2, '0')}`,
      status: index % 7 === 0 ? 'archived' : 'active',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    })));

    const activeFirst = await listSuppliers(handle, { status: 'active', offset: 0, limit: 30 });
    const activeLast = await listSuppliers(handle, { status: 'active', offset: 30, limit: 30 });
    const archived = await listSuppliers(handle, { status: 'archived', offset: 0, limit: 30 });
    expect(activeFirst).toHaveLength(30);
    expect(activeLast).toHaveLength(6);
    expect(archived).toHaveLength(6);
    expect([...activeFirst, ...activeLast].every((supplier) => supplier.status === 'active')).toBe(true);
    expect(archived.every((supplier) => supplier.status === 'archived')).toBe(true);
    expect(new Set([...activeFirst, ...activeLast, ...archived].map((supplier) => supplier.id)).size).toBe(42);
    await expect(getSupplierById(handle, 'supplier-41')).resolves.toMatchObject({ id: 'supplier-41' });
  });

  it('accepts offer pages only for the active owning supplier and reads metadata with offers consistently', async () => {
    const supplier = await createSupplier(handle, 'Proveedor consultable');
    const list = { id: 'published-query-list', supplierId: supplier.id, status: 'published', importedAt: new Date().toISOString(),
      version: 7, filename: 'precios.csv', validFrom: '2026-12-21', validTo: '2026-12-26',
      businessTimeZone: 'America/Mexico_City', availabilityBasis: 'structural', counts: { valid: 2 }, offerCount: 2 };
    await db.table('supplier_price_lists').add(list);
    await db.table('supplier_price_offers').bulkAdd([
      { id: `${list.id}:2`, listId: list.id, rowNumber: 2, sourceRow: 2, barcode: '00001', description: 'Uno', finalPrice: { state: 'valid', amount: '10' }, currency: 'MXN' },
      { id: `${list.id}:3`, listId: list.id, rowNumber: 3, sourceRow: 3, barcode: '00002', description: 'Dos', finalPrice: { state: 'valid', amount: '20' }, currency: 'MXN' }
    ]);

    await expect(getSupplierOfferPage(handle, list.id, { supplierId: supplier.id, pageSize: 1 }))
      .resolves.toMatchObject({ list: { supplierId: supplier.id, status: 'published' }, rows: [{ barcode: '00001' }], hasMore: true });
    await expect(getSupplierOfferPage(handle, list.id, { supplierId: 'another-supplier' }))
      .resolves.toMatchObject({ list: null, rows: [], hasMore: false });
    await setSupplierStatus(handle, supplier.id, 'archived');
    await expect(getSupplierOfferPage(handle, list.id, { supplierId: supplier.id }))
      .resolves.toMatchObject({ list: null, rows: [], hasMore: false });
    await expect(getSupplierHistoricalOfferPage(handle, list.id, { supplierId: supplier.id, pageSize: 1 }))
      .resolves.toMatchObject({ list: { supplierId: supplier.id, status: 'published' }, rows: [{ barcode: '00001' }], hasMore: true });
  });

  it('archives a published list so a later durable query cannot keep returning its prices', async () => {
    const supplier = await createSupplier(handle, 'Proveedor con archivo');
    const list = { id: 'published-to-archive', supplierId: supplier.id, status: 'published', importedAt: new Date().toISOString(),
      availabilityBasis: 'structural', counts: { valid: 1 }, offerCount: 1 };
    await db.table('supplier_price_lists').add(list);
    await db.table('supplier_price_offers').add({ id: `${list.id}:2`, listId: list.id, rowNumber: 2, barcode: '001' });
    await expect(getSupplierOfferPage(handle, list.id)).resolves.toMatchObject({ rows: [{ barcode: '001' }] });
    await archiveSupplierList(handle, list.id);
    await expect(getSupplierOfferPage(handle, list.id)).resolves.toMatchObject({ list: null, rows: [] });
    await expect(getSupplierHistoricalOfferPage(handle, list.id)).resolves.toMatchObject({
      list: { id: list.id, status: 'archived' }, rows: [{ barcode: '001' }], hasMore: false
    });
  });

  it('keeps staged rows hidden until atomic publication and does not duplicate identical imports', async () => {
    const supplier = await createSupplier(handle, ' Farmacia   Álamo ');
    const rows = [offer(2, '000123', 'Producto uno', '1234.50'), offer(3, '000124', 'Producto dos', '99.25')];
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'sha256-file-a', rows });

    expect(prepared.review.evidenceDigest).toBe(await reviewedDigest(prepared));
    expect(prepared.list).toMatchObject({ status: 'staging', sourceRowCount: 3, rowCount: 2,
      counts: { total: 2, valid: 2, incomplete: 0, invalid: 0 } });
    await expect(getSupplierOfferPage(handle, prepared.list.id)).resolves.toMatchObject({ list: null, rows: [] });
    await expect(getStagedSupplierOfferPage(handle, prepared.list.id)).resolves.toMatchObject({ rows: rows.map((row) => expect.objectContaining({ barcode: row.barcode })) });
    await expect(startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('sha256-file-other'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_ALREADY_ACTIVE' });
    await expect(publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id })).rejects.toMatchObject({ code: 'SUPPLIER_PUBLICATION_CONFIRMATION_REQUIRED' });

    await publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id, leaseOwner: started.leaseOwner,
      confirmation: true, confirmationEvidenceDigest: await reviewedDigest(prepared) });
    const visible = await getSupplierOfferPage(handle, prepared.list.id, { pageSize: 1 });
    expect(visible.list.status).toBe('published');
    expect(visible.rows).toHaveLength(1);
    expect(visible.rows[0].barcode).toBe('000123');
    await expect(querySupplierOffersByBarcode(handle, '000123')).resolves.toMatchObject({
      rows: [expect.objectContaining({ offer: expect.objectContaining({ barcode: '000123' }) })], hasNextPage: false
    });
    await expect(searchSupplierOffersByName(handle, 'producto uno')).resolves.toMatchObject({
      rows: [expect.objectContaining({ offer: expect.objectContaining({ normalizedName: 'producto uno' }) })], hasNextPage: false
    });
    await expect(startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('sha256-file-a'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true }))
      .resolves.toMatchObject({ duplicate: true, existingList: { id: prepared.list.id } });
    expect(await db.table('supplier_price_offers').count()).toBe(2);
  });

  it('rechecks staged offer evidence readonly and keeps atomic activation off the offer store', async () => {
    const supplier = await createSupplier(handle, 'Proveedor consulta concurrente');
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'readonly-publication-audit', rows: [
      offer(2, '000891', 'Producto concurrente uno', '10'),
      offer(3, '000892', 'Producto concurrente dos', '20')
    ] });
    const transactions = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((mode, scopes, ...rest) => {
      transactions.push({ mode, stores: scopes.map((scope) => typeof scope === 'string' ? scope : scope.name) });
      return transaction(mode, scopes, ...rest);
    });
    try {
      await publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id,
        leaseOwner: started.leaseOwner, confirmation: true,
        confirmationEvidenceDigest: prepared.review.evidenceDigest });
    } finally { spy.mockRestore(); }

    expect(transactions).toContainEqual({ mode: 'r', stores: expect.arrayContaining([
      'supplier_price_lists', 'supplier_import_jobs', 'supplier_price_offers', 'suppliers'
    ]) });
    const atomicActivation = transactions.find((entry) => entry.mode === 'rw'
      && entry.stores.includes('supplier_price_lists') && entry.stores.includes('supplier_import_jobs')
      && entry.stores.includes('suppliers'));
    expect(atomicActivation).toBeDefined();
    expect(atomicActivation.stores).not.toContain('supplier_price_offers');
    expect(await db.table('supplier_price_lists').get(prepared.list.id)).toMatchObject({ status: 'published' });
  });

  it('validates completed staging readonly and commits its READY review without locking offers for writing', async () => {
    const supplier = await createSupplier(handle, 'Proveedor staging concurrente');
    const started = await startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('readonly-staging-audit'),
      mapping, headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21',
      validTo: '2026-12-26', validityConfirmed: true });
    await stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, nextOffset: 3, totalRows: 3,
      rows: [offer(2, '000893', 'Producto staging uno', '10'), offer(3, '000894', 'Producto staging dos', '20')],
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 },
      conflictBarcodes: [] });
    const transactions = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((mode, scopes, ...rest) => {
      transactions.push({ mode, stores: scopes.map((scope) => typeof scope === 'string' ? scope : scope.name) });
      return transaction(mode, scopes, ...rest);
    });
    let ready;
    try {
      ready = await finishSupplierImportStaging(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner });
    } finally { spy.mockRestore(); }

    expect(transactions).toContainEqual({ mode: 'r', stores: expect.arrayContaining([
      'supplier_price_lists', 'supplier_import_jobs', 'supplier_price_offers', 'suppliers'
    ]) });
    const readyCommit = transactions.find((entry) => entry.mode === 'rw'
      && entry.stores.includes('supplier_price_lists') && entry.stores.includes('supplier_import_jobs')
      && entry.stores.includes('suppliers'));
    expect(readyCommit).toBeDefined();
    expect(readyCommit.stores).not.toContain('supplier_price_offers');
    expect(ready).toMatchObject({ job: { status: 'ready' }, list: { status: 'staging' } });
  });

  it('keeps publication review inspection readonly and renews only the metadata lease', async () => {
    const supplier = await createSupplier(handle, 'Proveedor revisión concurrente');
    const { prepared } = await prepare({ supplierId: supplier.id, fileHash: 'readonly-review-audit', rows: [
      offer(2, '000895', 'Producto review uno', '10'),
      offer(3, '000896', 'Producto review dos', '20')
    ] });
    const transactions = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((mode, scopes, ...rest) => {
      transactions.push({ mode, stores: scopes.map((scope) => typeof scope === 'string' ? scope : scope.name) });
      return transaction(mode, scopes, ...rest);
    });
    let review;
    try {
      review = await getSupplierPublicationReview(handle, prepared.list.id);
    } finally { spy.mockRestore(); }

    expect(review.evidenceDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(transactions).toContainEqual({ mode: 'r', stores: expect.arrayContaining([
      'supplier_price_lists', 'supplier_import_jobs', 'supplier_price_offers', 'suppliers'
    ]) });
    const leaseRenewal = transactions.find((entry) => entry.mode === 'rw'
      && entry.stores.includes('supplier_price_lists') && entry.stores.includes('supplier_import_jobs')
      && entry.stores.includes('suppliers'));
    expect(leaseRenewal).toBeDefined();
    expect(leaseRenewal.stores).not.toContain('supplier_price_offers');
  });

  it('rejects publication when a ready offer was deleted and preserves the prior publication', async () => {
    const supplier = await createSupplier(handle, 'Proveedor evidencia');
    const current = await prepare({ supplierId: supplier.id, fileHash: 'integrity-current',
      rows: [offer(2, '000801', 'Actual uno', '10'), offer(3, '000802', 'Actual dos', '20')] });
    await publishSupplierList(handle, { listId: current.prepared.list.id, jobId: current.started.job.id,
      leaseOwner: current.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(current.prepared) });

    const next = await prepare({ supplierId: supplier.id, fileHash: 'integrity-next',
      rows: [offer(2, '000801', 'Siguiente uno', '9'), offer(3, '000802', 'Siguiente dos', '19')] });
    const review = await getSupplierPublicationReview(handle, next.prepared.list.id);
    await db.table('supplier_price_offers').delete(`${next.prepared.list.id}:3`);
    await expect(publishSupplierList(handle, { listId: next.prepared.list.id, jobId: next.started.job.id,
      leaseOwner: next.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: review.evidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(next.prepared.list.id)).toMatchObject({ status: 'staging' });
  });

  it('rejects an offer whose durable job identity no longer matches its list', async () => {
    const supplier = await createSupplier(handle, 'Proveedor identidad');
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'wrong-offer-job-id', rows: [
      offer(2, '000811', 'Producto uno', '10'), offer(3, '000812', 'Producto dos', '20')
    ] });
    await db.table('supplier_price_offers').update(`${prepared.prepared.list.id}:2`, { importJobId: 'another-job' });
    await expect(getSupplierPublicationReview(handle, prepared.prepared.list.id))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: prepared.prepared.job.preparedEvidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
  });

  it('invalidates publication confirmation after a staged barcode correction until finalized again', async () => {
    const supplier = await createSupplier(handle, 'Proveedor corrección');
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'correction-invalidates-review', rows: [
      { ...offer(2, null, 'Producto por corregir', '10'), barcodeState: 'unknown', quality: 'incomplete' },
      offer(3, '000812', 'Producto existente', '20')
    ] });
    const staleReviewToken = (await getSupplierPublicationReview(handle, prepared.prepared.list.id)).evidenceDigest;
    await correctStagedSupplierBarcode(handle, { listId: prepared.prepared.list.id,
      offerId: `${prepared.prepared.list.id}:2`, barcode: '000811', evidence: 'verificado en empaque',
      leaseOwner: prepared.started.leaseOwner });
    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: staleReviewToken })).rejects.toMatchObject({ code: 'SUPPLIER_LIST_NOT_READY' });
    const ready = await finishSupplierImportStaging(handle, { jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner });
    expect(ready.job.preparedEvidenceDigest).not.toBe(staleReviewToken);
    await expect(publishSupplierList(handle, { listId: ready.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: staleReviewToken })).rejects.toMatchObject({ code: 'SUPPLIER_PUBLICATION_EVIDENCE_CHANGED' });
    const review = await getSupplierPublicationReview(handle, ready.list.id);
    await expect(publishSupplierList(handle, { listId: ready.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: review.evidenceDigest })).resolves.toMatchObject({ status: 'published', offerCount: 2 });
  });

  it.each([
    ['validity dates', { validTo: '2026-12-27' }],
    ['confirmed currency', { currency: 'USD' }],
    ['business timezone', { businessTimeZone: 'America/Tijuana' }],
    ['mapping signature', { mappingSignature: '{"barcode":1,"currency":"MXN"}' }]
  ])('requires a new review when %s changes after review', async (_label, changedFields) => {
    const supplier = await createSupplier(handle, `Proveedor evidencia ${_label}`);
    const prepared = await prepare({ supplierId: supplier.id, fileHash: `review-snapshot-${_label}`, rows: [
      offer(2, '000831', 'Producto uno', '10'), offer(3, '000832', 'Producto dos', '20')
    ] });
    const reviewed = await getSupplierPublicationReview(handle, prepared.prepared.list.id);
    await db.table('supplier_price_lists').update(prepared.prepared.list.id, changedFields);

    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: reviewed.evidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_PUBLICATION_EVIDENCE_CHANGED' });
    expect(await db.table('supplier_price_lists').get(prepared.prepared.list.id)).toMatchObject({ status: 'staging' });

    const freshReview = await getSupplierPublicationReview(handle, prepared.prepared.list.id);
    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: freshReview.evidenceDigest }))
      .resolves.toMatchObject({ status: 'published', offerCount: 2 });
  });

  it('binds publication review to supplier identity and the complete overlap snapshot', async () => {
    const supplier = await createSupplier(handle, 'Proveedor solapamiento revisado');
    const current = await prepare({ supplierId: supplier.id, fileHash: 'review-overlap-current', rows: [
      offer(2, '000841', 'Producto uno', '10'), offer(3, '000842', 'Producto dos', '20')
    ] });
    const currentReview = await getSupplierPublicationReview(handle, current.prepared.list.id);
    await publishSupplierList(handle, { listId: current.prepared.list.id, jobId: current.started.job.id,
      leaseOwner: current.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: currentReview.evidenceDigest });

    const next = await prepare({ supplierId: supplier.id, fileHash: 'review-overlap-next', rows: [
      offer(2, '000841', 'Producto uno', '9'), offer(3, '000842', 'Producto dos', '19')
    ] });
    const reviewed = await getSupplierPublicationReview(handle, next.prepared.list.id);
    expect(reviewed.overlapping.map((candidate) => candidate.id)).toEqual([current.prepared.list.id]);

    await db.table('supplier_price_lists').update(current.prepared.list.id, { validTo: '2026-12-20' });
    await expect(publishSupplierList(handle, { listId: next.prepared.list.id, jobId: next.started.job.id,
      leaseOwner: next.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: reviewed.evidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_PUBLICATION_EVIDENCE_CHANGED' });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(next.prepared.list.id)).toMatchObject({ status: 'staging' });

    const freshReview = await getSupplierPublicationReview(handle, next.prepared.list.id);
    expect(freshReview.overlapping).toEqual([]);
    await publishSupplierList(handle, { listId: next.prepared.list.id, jobId: next.started.job.id,
      leaseOwner: next.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: freshReview.evidenceDigest });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(next.prepared.list.id)).toMatchObject({ status: 'published' });
  });

  it.each([{ description: 'otro' }, { currency: 'USD' }, { promotion: '2x1' },
    { 'finalPrice.amount': '999' }])('rejects a change before the activation transaction %j', async (patch) => {
    const supplier = await createSupplier(handle, 'Cambio');
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'changed',
      rows: [offer(2, '01', 'Uno', '10'), offer(3, '02', 'Dos', '20')] });
    const listId = prepared.list.id;
    const confirmationEvidenceDigest = await reviewedDigest(prepared);
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...args) => {
      const result = await transaction(...args);
      await db.table('supplier_price_offers').update(`${listId}:2`, patch);
      return result;
    });
    try {
      await expect(publishSupplierList(handle, { listId, jobId: started.job.id, leaseOwner: started.leaseOwner,
        confirmation: true, confirmationEvidenceDigest })).rejects.toMatchObject({ code: expect.stringMatching(/^SUPPLIER_/) });
      expect(await db.table('supplier_price_lists').get(listId)).toMatchObject({ status: 'staging' });
    } finally { spy.mockRestore(); }
  });

  it.each([199, 200, 201, 400, 20000])('rejects surplus after READY at %i rows', async (size) => {
    const supplier = await createSupplier(handle, 'Límite');
    const totalRows = size + 1;
    const started = await startSupplierImport(handle, { supplierId: supplier.id,
      analysis: { ...analysis('boundary'), rowCount: totalRows }, mapping, headerRow: 1,
      sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    const owner = { jobId: started.job.id, leaseOwner: started.leaseOwner };
    for (let offset = 0; offset < totalRows; offset += 200) {
      const nextOffset = Math.min(offset + 200, totalRows);
      const start = Math.max(1, offset);
      const rows = Array.from({ length: nextOffset - start }, (_, i) =>
        offer(start + i + 1, String(start + i), 'Producto', '10'));
      await stageSupplierImportBatch(handle, { ...owner, offset, nextOffset, totalRows, rows,
        summary: { total: nextOffset - 1, valid: nextOffset - 1, incomplete: 0, invalid: 0,
          ignored: 0, duplicateRows: 0, conflictCodes: 0 }, conflictBarcodes: [] });
    }
    const prepared = await finishSupplierImportStaging(handle, owner);
    const confirmationEvidenceDigest = await reviewedDigest(prepared);
    const listId = prepared.list.id;
    const offers = db.table('supplier_price_offers');
    await offers.add({ ...await offers.get(`${listId}:2`), id: `${listId}:${size + 2}`,
      barcode: '000000', sourceRow: size + 2, rowNumber: size + 2 });
    await expect(publishSupplierList(handle, { ...owner, listId, confirmation: true, confirmationEvidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
    expect(await db.table('supplier_price_lists').get(listId)).toMatchObject({ status: 'staging' });
  }, 90000);

  it('rolls back publication when the lease expires during the final offer audit', async () => {
    const supplier = await createSupplier(handle, 'Proveedor lease vencido');
    const current = await prepare({ supplierId: supplier.id, fileHash: 'lease-audit-current', rows: [
      offer(2, '000851', 'Producto uno', '10'), offer(3, '000852', 'Producto dos', '20')
    ] });
    const currentReview = await getSupplierPublicationReview(handle, current.prepared.list.id);
    await publishSupplierList(handle, { listId: current.prepared.list.id, jobId: current.started.job.id,
      leaseOwner: current.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: currentReview.evidenceDigest });

    const next = await prepare({ supplierId: supplier.id, fileHash: 'lease-audit-next', rows: [
      offer(2, '000851', 'Producto uno', '9'), offer(3, '000852', 'Producto dos', '19')
    ] });
    const review = await getSupplierPublicationReview(handle, next.prepared.list.id);
    const leaseExpiry = Number(review.leaseExpiresAt);
    let clockNow = leaseExpiry - 1;
    vi.spyOn(Date, 'now').mockImplementation(() => clockNow);
    const offers = db.table('supplier_price_offers');
    const originalWhere = offers.where.bind(offers);
    let offerAuditPages = 0;
    vi.spyOn(offers, 'where').mockImplementation((index, ...whereArgs) => {
      const collection = originalWhere(index, ...whereArgs);
      if (index !== '[listId+rowNumber]') return collection;
      const originalBetween = collection.between.bind(collection);
      collection.between = (...rangeArgs) => {
        const ranged = originalBetween(...rangeArgs);
        const originalLimit = ranged.limit.bind(ranged);
        ranged.limit = (...limitArgs) => {
          const limited = originalLimit(...limitArgs);
          const originalToArray = limited.toArray.bind(limited);
          limited.toArray = async (...arrayArgs) => {
            const result = await originalToArray(...arrayArgs);
            offerAuditPages += 1;
            if (offerAuditPages === 2) clockNow = leaseExpiry + 120_001;
            return result;
          };
          return limited;
        };
        return ranged;
      };
      return collection;
    });

    await expect(publishSupplierList(handle, { listId: next.prepared.list.id, jobId: next.started.job.id,
      leaseOwner: next.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: review.evidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(next.prepared.list.id)).toMatchObject({ status: 'staging' });
    expect(await db.table('supplier_import_jobs').get(next.started.job.id)).toMatchObject({ status: 'ready' });
  });

  it('rejects publication when a supplier is archived after review', async () => {
    const supplier = await createSupplier(handle, 'Proveedor archivado');
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'archived-after-ready',
      rows: [offer(2, '000821', 'Producto uno', '10'), offer(3, '000822', 'Producto dos', '20')] });
    const review = await getSupplierPublicationReview(handle, prepared.prepared.list.id);
    await db.table('suppliers').update(supplier.id, { status: 'archived' });
    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: review.evidenceDigest }))
      .rejects.toMatchObject({ code: 'SUPPLIER_NOT_AVAILABLE' });
  });

  it('requires an explicit decision for overlapping versions and preserves both when kept separate', async () => {
    const supplier = await createSupplier(handle, 'Proveedor de prueba');
    const first = await prepare({ supplierId: supplier.id, fileHash: 'sha256-overlap-a',
      rows: [offer(2, '001', 'Producto A', '10'), offer(3, '002', 'Producto B', '11')] });
    await publishSupplierList(handle, { listId: first.prepared.list.id, jobId: first.started.job.id,
      leaseOwner: first.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(first.prepared) });

    const second = await prepare({ supplierId: supplier.id, fileHash: 'sha256-overlap-b',
      rows: [offer(2, '001', 'Producto A', '9'), offer(3, '002', 'Producto B', '12')] });
    const review = await getSupplierPublicationReview(handle, second.prepared.list.id);
    expect(review.overlapping).toHaveLength(1);
    await expect(publishSupplierList(handle, { listId: second.prepared.list.id,
      jobId: second.started.job.id, leaseOwner: second.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(second.prepared) })).rejects.toMatchObject({ code: 'SUPPLIER_OVERLAP_DECISION_REQUIRED' });

    await publishSupplierList(handle, { listId: second.prepared.list.id, jobId: second.started.job.id,
      leaseOwner: second.started.leaseOwner, confirmation: true, keepSeparate: true,
      confirmationEvidenceDigest: await reviewedDigest(second.prepared) });
    const lists = await db.table('supplier_price_lists').where('supplierId').equals(supplier.id).toArray();
    expect(lists.map((list) => list.status)).toEqual(['published', 'published']);
    expect(await db.table('menu').count()).toBe(0);
    expect(await db.table('product_batches').count()).toBe(0);
  });

  it('makes late, repeated and recovery cancellation harmless after publication', async () => {
    const supplier = await createSupplier(handle, 'Proveedor protegido');
    const rows = [offer(2, '000101', 'Producto uno', '10'), offer(3, '000102', 'Producto dos', '20')];
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'cancel-after-publish', rows });
    const published = await publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true, confirmationEvidenceDigest: await reviewedDigest(prepared) });

    await expect(cancelSupplierImport(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner })).resolves.toBe(false);
    await expect(cancelSupplierImport(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner })).resolves.toBe(false);
    await expect(cleanupStagedSupplierImport(handle, started.job.id)).resolves.toBe(false);
    expect(await db.table('supplier_price_offers').where('listId').equals(published.id).count()).toBe(2);
    expect(await db.table('supplier_price_lists').get(published.id)).toMatchObject({ status: 'published', offerCount: 2,
      counts: { total: 2, valid: 2 } });
    expect(await getSupplierLists(handle, supplier.id)).toEqual([expect.objectContaining({ id: published.id, status: 'published' })]);
    expect(await db.table('supplier_import_jobs').get(started.job.id)).toMatchObject({ status: 'completed' });
  });

  it('makes cancellation win atomically and prevents a later publication', async () => {
    const supplier = await createSupplier(handle, 'Proveedor cancelado');
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'cancel-before-publish',
      rows: [offer(2, '000111', 'Producto uno', '10'), offer(3, '000112', 'Producto dos', '20')] });
    await expect(cancelSupplierImport(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner }).then(Boolean)).resolves.toBe(true);
    await expect(publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true })).rejects.toMatchObject({ code: 'SUPPLIER_LIST_NOT_READY' });
    expect(await db.table('supplier_price_offers').where('listId').equals(prepared.list.id).count()).toBe(0);
    expect(await db.table('supplier_price_lists').get(prepared.list.id)).toBeUndefined();
    expect(await db.table('supplier_import_jobs').get(started.job.id)).toMatchObject({ status: 'cancelled' });
  });

  it('refuses gaps and durable count mismatches before a staged list can become ready', async () => {
    const supplier = await createSupplier(handle, 'Proveedor con hueco');
    const started = await startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('missing-row-two'),
      mapping, headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    await expect(stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, rows: [offer(3, '000003', 'Solo fila tres', '30')], nextOffset: 3, totalRows: 3 }))
      .rejects.toMatchObject({ code: 'SUPPLIER_BATCH_ORDER_INVALID' });
    await expect(stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, rows: [offer(2, '000002', 'Fila dos', '20'), offer(2, '000002', 'Fila repetida', '20')], nextOffset: 3, totalRows: 3 }))
      .rejects.toMatchObject({ code: 'SUPPLIER_BATCH_ORDER_INVALID' });
    await expect(stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, rows: [offer(3, '000003', 'Fila tres', '30'), offer(2, '000002', 'Fila dos', '20')], nextOffset: 3, totalRows: 3 }))
      .rejects.toMatchObject({ code: 'SUPPLIER_BATCH_ORDER_INVALID' });
    await cancelSupplierImport(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner });

    const complete = await prepare({ supplierId: supplier.id, fileHash: 'durable-row-count',
      rows: [offer(2, '000002', 'Producto dos', '20'), offer(3, '000003', 'Producto tres', '30')] });
    await db.table('supplier_price_offers').delete(`${complete.prepared.list.id}:3`);
    await expect(finishSupplierImportStaging(handle, { jobId: complete.started.job.id, leaseOwner: complete.started.leaseOwner }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
    expect(await db.table('supplier_price_lists').get(complete.prepared.list.id)).toMatchObject({ status: 'staging' });
  });

  it('does not make a list ready while durable conflict processing is incomplete', async () => {
    const supplier = await createSupplier(handle, 'Proveedor con conflicto pendiente');
    const started = await startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('pending-conflicts'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    const rows = [offer(2, '000401', 'Producto conflicto', '10'), offer(3, '000401', 'Producto conflicto', '11')];
    await stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner, offset: 0,
      rows, nextOffset: 3, totalRows: 3,
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 1, conflictCodes: 1 },
      conflictBarcodes: ['000401'] });
    await db.table('supplier_import_jobs').update(started.job.id, { conflictsPending: 1, conflictsProcessed: 0 });
    await expect(finishSupplierImportStaging(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_COUNTS_INVALID' });
    expect(await db.table('supplier_price_lists').get(started.list.id)).toMatchObject({ status: 'staging' });
  });

  it('binds staging and publication to the preparing actor session and generation', async () => {
    const supplier = await createSupplier(handle, 'Proveedor de sesiones');
    const ownerA = handleFor({ sessionId: 'session-a' });
    const ownerB = handleFor({ sessionId: 'session-b' });
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('owner-session-a'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    const rows = [offer(2, '000201', 'Producto uno', '10'), offer(3, '000202', 'Producto dos', '20')];
    await expect(stageSupplierImportBatch(ownerB, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, rows, nextOffset: 3, totalRows: 3 })).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await stageSupplierImportBatch(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner,
      offset: 0, rows, nextOffset: 3, totalRows: 3,
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 } });
    const ready = await finishSupplierImportStaging(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner });
    await expect(finishSupplierImportStaging(handleFor({ sessionId: 'session-a', generation: 2 }),
      { jobId: started.job.id, leaseOwner: started.leaseOwner })).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await expect(publishSupplierList(ownerB, { listId: ready.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true })).rejects.toMatchObject({ code: 'SUPPLIER_LIST_NOT_READY' });
    await expect(publishSupplierList(handleFor({ sessionId: 'session-a', deviceRef: 'device-other-tab' }),
      { listId: ready.list.id, jobId: started.job.id, leaseOwner: started.leaseOwner, confirmation: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_LIST_NOT_READY' });
    await expect(db.table('supplier_price_lists').get(ready.list.id)).resolves.toMatchObject({ status: 'staging' });
    await publishSupplierList(ownerA, { listId: ready.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true, confirmationEvidenceDigest: await reviewedDigest(ready, ownerA) });
  });

  it('rejects the same actor and session after the actor generation changes', async () => {
    const supplier = await createSupplier(handle, 'Proveedor generación actor');
    const ownerA = handleFor({ sessionId: 'same-session', actorGeneration: 7 });
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('actor-generation'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    const rows = [offer(2, '000901', 'Producto uno', '10'), offer(3, '000902', 'Producto dos', '20')];
    await expect(stageSupplierImportBatch(handleFor({ sessionId: 'same-session', actorGeneration: 8 }), {
      jobId: started.job.id, leaseOwner: started.leaseOwner, offset: 0, rows, nextOffset: 3, totalRows: 3
    })).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await expect(db.table('supplier_import_jobs').get(started.job.id)).resolves.toMatchObject({
      actorGeneration: 7, status: 'staging'
    });
  });

  it('does not revive a supplier job after an A to B to A tenant transition', async () => {
    const supplier = await createSupplier(handle, 'Proveedor cambio A B A');
    const tenantA = { ...tenant, generation: 1 };
    let runtime = { generation: 1, tenant: tenantA };
    const ownerA = { context: tenantA, actorHandle: {}, assertCurrent: () => ({
      actorKey: 'admin:owner-test', sessionId: 'same-session', deviceRef: 'same-device',
      generation: runtime.generation, tenant: runtime.tenant
    }) };
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('tenant-a-b-a'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    await stageSupplierImportBatch(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner, offset: 0,
      rows: [offer(2, '000931', 'Producto uno', '10'), offer(3, '000932', 'Producto dos', '20')],
      nextOffset: 3, totalRows: 3, summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0,
        duplicateRows: 0, conflictCodes: 0 } });

    runtime = { generation: 2, tenant: { opaqueId: 'tenant-b', databaseName: 'LanzoDB_tenant-b', generation: 2 } };
    await expect(finishSupplierImportStaging(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    runtime = { generation: 3, tenant: { ...tenantA, generation: 3 } };
    await expect(finishSupplierImportStaging(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await expect(db.table('supplier_price_lists').get(started.list.id)).resolves.toMatchObject({ status: 'staging' });
  });

  it('keeps a live tenant lease exclusive across sessions and administrators', async () => {
    const supplier = await createSupplier(handle, 'Proveedor concurrencia');
    const ownerA = handleFor({ actorKey: 'admin:owner-a', sessionId: 'session-a', actorGeneration: 4 });
    const ownerB = handleFor({ actorKey: 'admin:owner-b', sessionId: 'session-b', actorGeneration: 10 });
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('lease-session-a'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    await expect(startSupplierImport(ownerB, { supplierId: supplier.id, analysis: analysis('lease-session-b'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_ALREADY_ACTIVE' });
    await expect(db.table('supplier_import_jobs').get(started.job.id)).resolves.toMatchObject({ status: 'staging' });
  });

  it('renews only the current READY lease and blocks cleanup from a second session', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const supplier = await createSupplier(handle, 'Proveedor lease revisión');
    const ownerB = handleFor({ actorKey: 'admin:other-lease', sessionId: 'lease-other' });
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'ready-lease-renewal', rows: [
      offer(2, '000921', 'Producto uno', '10'), offer(3, '000922', 'Producto dos', '20')
    ] });
    const readyJob = await db.table('supplier_import_jobs').get(prepared.started.job.id);
    // Renewal is relative to now. A fast runner can finish both transactions
    // in one clock tick, so simulate a real interval before the heartbeat.
    clock.mockReturnValue(start + 1000);
    const renewed = await renewSupplierImportLease(handle, { jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner });
    expect(renewed.leaseExpiresAt).toBeGreaterThan(readyJob.leaseExpiresAt);
    expect(renewed.leaseExpiresAt).toBe(readyJob.leaseExpiresAt + 1000);
    expect((await db.table('supplier_import_jobs').get(readyJob.id)).leaseExpiresAt).toBe(renewed.leaseExpiresAt);
    await expect(renewSupplierImportLease(ownerB, { jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner })).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await expect(cleanupStagedSupplierImport(ownerB, prepared.started.job.id)).resolves.toBe(false);
    await expect(publishSupplierList(handle, { listId: prepared.prepared.list.id, jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(prepared.prepared) })).resolves.toMatchObject({ status: 'published' });
  });

  it('does not resurrect an expired READY lease during a large evidence audit', async () => {
    const supplier = await createSupplier(handle, 'Proveedor lease expirado');
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'expired-ready-lease', rows: [
      offer(2, '000941', 'Producto uno', '10'), offer(3, '000942', 'Producto dos', '20')
    ] });
    await db.table('supplier_import_jobs').update(prepared.started.job.id, { leaseExpiresAt: Date.now() - 1 });
    await expect(renewSupplierImportLease(handle, { jobId: prepared.started.job.id,
      leaseOwner: prepared.started.leaseOwner })).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CONTEXT_STALE' });
    await expect(db.table('supplier_import_jobs').get(prepared.started.job.id))
      .resolves.toMatchObject({ status: 'ready', leaseExpiresAt: expect.any(Number) });
    expect((await db.table('supplier_import_jobs').get(prepared.started.job.id)).leaseExpiresAt).toBeLessThan(Date.now());
  });

  it('does not auto-adopt a READY job from another runtime and requires explicit cleanup', async () => {
    const supplier = await createSupplier(handle, 'Proveedor READY ajeno');
    const ownerA = handleFor({ sessionId: 'session-ready-a', actorGeneration: 5 });
    const ownerB = handleFor({ sessionId: 'session-ready-b', actorGeneration: 9 });
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('ready-from-other-runtime'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    await stageSupplierImportBatch(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner, offset: 0,
      rows: [offer(2, '000911', 'Producto uno', '10'), offer(3, '000912', 'Producto dos', '20')], nextOffset: 3, totalRows: 3,
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 } });
    await finishSupplierImportStaging(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner });
    await expect(getSupplierReadyImport(ownerB, started.job.id)).resolves.toBeNull();
    await expect(startSupplierImport(ownerB, { supplierId: supplier.id, analysis: analysis('ready-blocks-new-job'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_ALREADY_ACTIVE' });
    await expect(db.table('supplier_import_jobs').get(started.job.id)).resolves.toMatchObject({ status: 'ready' });
    await expect(cleanupStagedSupplierImport(ownerB, started.job.id)).resolves.toBe(false);
    expect(await db.table('supplier_price_offers').where('listId').equals(started.list.id).count()).toBe(2);
    await db.table('supplier_import_jobs').update(started.job.id, {
      leaseExpiresAt: Date.now() - 1, updatedAt: new Date(Date.now() - 60_000).toISOString()
    });
    await expect(recoverStaleSupplierImports(ownerB)).resolves.toBe(0);
    await expect(cleanupStagedSupplierImport(ownerB, started.job.id)).resolves.toBe(true);
  });

  it('allows explicit abandoned-job cleanup by another authorized admin of the same tenant', async () => {
    const supplier = await createSupplier(handle, 'Proveedor recuperación');
    const ownerA = handleFor({ sessionId: 'abandoned-session' });
    const ownerB = handleFor({ sessionId: 'recovery-session' });
    const started = await startSupplierImport(ownerA, { supplierId: supplier.id, analysis: analysis('abandoned-job'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    await stageSupplierImportBatch(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner, offset: 0,
      rows: [offer(2, '000211', 'Producto uno', '10'), offer(3, '000212', 'Producto dos', '20')], nextOffset: 3, totalRows: 3,
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 } });
    await finishSupplierImportStaging(ownerA, { jobId: started.job.id, leaseOwner: started.leaseOwner });
    await expect(getSupplierReadyImport(ownerB, started.job.id)).resolves.toBeNull();
    await db.table('supplier_import_jobs').update(started.job.id, { status: 'interrupted', leaseExpiresAt: 0,
      updatedAt: new Date(Date.now() - 60_000).toISOString() });
    await expect(cleanupStagedSupplierImport(ownerB, started.job.id)).resolves.toBe(true);
    expect(await db.table('supplier_price_offers').where('listId').equals(started.list.id).count()).toBe(0);
    expect(await db.table('supplier_price_lists').get(started.list.id)).toBeUndefined();
  });

  it.each(['conflicts', 'tampered', 'invalid', 'missing-price', 'wrong-zero', 'unknown-promo', 'empty-unknown', 'expired-promo', 'active-promo', 'currency', 'mixed', 'usable'])(
    'checks replacement availability from persisted offers: %s', async mode => {
      const supplier = await createSupplier(handle, 'Reemplazo');
      const base = { supplierId: supplier.id, validFrom: '2020-01-01', validTo: '2040-01-01' };
      const rows = [offer(2, '01', 'Uno', '10'), offer(3, '02', 'Dos', '12')];
      const first = await prepare({ ...base, rows, fileHash: 'original' });
      const replaceListId = first.prepared.list.id;
      await publishSupplierList(handle, { listId: replaceListId, jobId: first.started.job.id,
        leaseOwner: first.started.leaseOwner, confirmation: true, confirmationEvidenceDigest: first.prepared.review.evidenceDigest });
      const change = {
        conflicts: { barcode: '01' }, tampered: { quality: 'invalid' }, invalid: { quality: 'invalid' },
        'wrong-zero': { finalPrice: { state: 'zero', amount: '1' } },
        'missing-price': { finalPrice: { state: 'absent' } },
        'empty-unknown': { promotionValidityState: 'unknown' },
        'active-promo': { promotion: 'Oferta', promotionValidityState: 'confirmed',
          promotionValidFrom: '2020-01-01', promotionValidTo: '2040-01-01' },
        'expired-promo': { promotion: '2x1', promotionValidityState: 'confirmed',
          promotionValidFrom: '2020-01-01', promotionValidTo: '2020-01-02' },
        'unknown-promo': { promotion: '2x1', promotionValidityState: 'unknown' },
        currency: { currency: 'USD' }
      }[mode];
      const next = await prepare({ ...base, fileHash: mode, rows: rows.map((row, i) => mode === 'mixed' && i === 0 ? { ...row, promotionValidityState: 'unknown' } : { ...row, ...change }),
        ...(mode === 'conflicts' ? { conflictBarcodes: ['01'], summary: { total: 2, valid: 2, incomplete: 0,
          invalid: 0, ignored: 0, duplicateRows: 1, conflictCodes: 1 } } : {}) });
      const listId = next.prepared.list.id;
      const lists = db.table('supplier_price_lists');
      if (mode === 'tampered') await lists.update(listId, { usable: true });
      const publishing = publishSupplierList(handle, { listId, jobId: next.started.job.id,
        leaseOwner: next.started.leaseOwner, replaceListId, confirmation: true,
        confirmationEvidenceDigest: next.prepared.review.evidenceDigest });
      const allowed = ['usable', 'mixed', 'active-promo'].includes(mode);
      if (mode === 'mixed') expect(next.prepared.list.usableOfferCount).toBe(1);
      if (allowed) await expect(publishing).resolves.toMatchObject({ usable: true });
      else await expect(publishing).rejects.toMatchObject({ code: expect.stringMatching(/^SUPPLIER_/) });
      expect(next.prepared.list.usable).toBe(allowed || mode === 'expired-promo');
      expect((await lists.get(replaceListId)).status).toBe(allowed ? 'archived' : 'published');
      expect((await lists.get(listId)).status).toBe(allowed ? 'published' : 'staging');
    });

  it('pages high fanout exact codes without losing leading zeros or exposing hidden offers', async () => {
    const lists = db.table('supplier_price_lists');
    await db.table('suppliers').add({ id: 'supplier-b', name: 'Proveedor B', nameKey: 'proveedor b', status: 'active' });
    await lists.bulkAdd([{ id: 'a', status: 'staging' }, { id: 'b', supplierId: 'supplier-b', status: 'published' }]);
    await db.table('supplier_price_offers').bulkAdd(Array.from({ length: 140 }, (_, i) => {
      const listId = i < 130 ? 'a' : 'b';
      return { ...offer(i, '0007', 'Cafe', '5'), listId, id: listId + ':' + i };
    }));
    const first = await querySupplierOffersByBarcode(handle, '0007', { pageSize: 5 });
    const next = await querySupplierOffersByBarcode(handle, '0007', { after: first.nextCursor, pageSize: 5 });
    expect([...first.rows, ...next.rows].map(row => row.offer.rowNumber)).toEqual([130,131,132,133,134,135,136,137,138,139]);
    expect(next.hasNextPage).toBe(false);
    expect((await querySupplierOffersByBarcode(handle, '7')).rows).toEqual([]);
  });

  it.each([[querySupplierOffersByBarcode, '0007'], [searchSupplierOffersByName, 'Cafe']])(
    'projects a 500-row legacy list once per query for %s', async (lookup, term) => {
      const lists = db.table('supplier_price_lists');
      const offers = db.table('supplier_price_offers');
      const supplier = await createSupplier(handle, 'Proveedor histórico');
      const legacy = { id: 'old', supplierId: supplier.id, status: 'published', counts: { valid: 500 } };
      await lists.add(legacy);
      await offers.bulkAdd(Array.from({ length: 500 }, (_, i) => ({
        ...offer(i + 2, i < 10 ? '0007' : '0008', i < 10 ? 'Cafe' : 'Pan', '5'),
        listId: legacy.id, id: 'old:' + i
      })));
      const where = vi.spyOn(offers, 'where');
      const result = await lookup(handle, term, { pageSize: 10 });
      expect(result.rows).toHaveLength(10);
      expect(where.mock.calls.filter(([index]) => index === '[listId+rowNumber]')).toHaveLength(6);
      expect(await lists.get(legacy.id)).toEqual(legacy);
      await lists.update(legacy.id, { status: 'archived' });
      expect((await lookup(handle, term)).rows).toEqual([]);
    });

  it('merges three published suppliers across page boundaries and rechecks visibility', async () => {
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    await db.table('suppliers').bulkAdd(['a', 'b', 'c'].map((id) => ({ id: 'supplier-' + id,
      name: 'Proveedor ' + id, nameKey: id, status: 'active' })));
    for (const id of ['a', 'b', 'c']) {
      await lists.add({ id, supplierId: 'supplier-' + id, status: 'published' });
      await offers.bulkAdd(Array.from({ length: 40 }, (_, n) => ({
        ...offer(n + 1, '0007', 'Cafe', '15'), listId: id, id: id + ':' + String(n).padStart(2, '0'),
        finalPrice: { state: 'valid', amount: id === 'c' ? '12.80' : '13.10' }
      })));
    }
    for (const [lookup, term] of [[querySupplierOffersByBarcode, '0007'], [searchSupplierOffersByName, 'CAFÉ']]) {
      const first = await lookup(handle, term, { pageSize: 45 });
      expect(first.rows.map(r => r.offer.id).slice(-2)).toEqual(['b:03', 'b:04']);
      const options = { pageSize: 45, after: first.nextCursor };
      const second = await lookup(handle, term, options);
      expect(second.rows).toEqual((await lookup(handle, term, { pageSize: 45, page: 1 })).rows);
      expect(second.rows.at(-1).offer).toMatchObject({ id: 'c:09', finalPrice: { amount: '12.80' } });
      await lists.update('b', { status: 'archived' });
      const changed = await lookup(handle, term, options);
      expect(changed.rows).toHaveLength(40);
      expect(changed.rows[0].offer.id).toBe('c:00');
      expect(changed.hasNextPage).toBe(false);
      await lists.update('b', { status: 'published' });
    }
  });

  it('never opens global offer ranges when only hidden names and codes match', async () => {
    await db.table('suppliers').add({ id: 'active-provider', name: 'Activo', nameKey: 'activo', status: 'active' });
    await db.table('supplier_price_lists').bulkAdd(['staging','archived'].map(status => ({ id: status, status })));
    await db.table('supplier_price_lists').add({ id: 'published', supplierId: 'active-provider', status: 'published' });
    await db.table('supplier_price_offers').bulkAdd(Array.from({ length: 1967 }, (_, i) => {
      const listId = i % 2 ? 'archived' : 'staging';
      return { id: listId + ':' + i, listId, barcode: '0007', normalizedName: 'control ' + i };
    }));
    const indexes = vi.spyOn(IDBObjectStore.prototype, 'index');
    expect((await searchSupplierOffersByName(handle, 'Control')).rows).toEqual([]);
    expect((await querySupplierOffersByBarcode(handle, '0007')).rows).toEqual([]);
    const names = indexes.mock.calls.map(([name]) => name);
    expect(names).not.toContain('normalizedName');
    expect(names).not.toContain('barcode');
    expect(names).toContain('[listId+normalizedName]');
    expect(names).toContain('[listId+barcode]');
  }, 30000);

  it('continues a bounded prefix page in index order after the cursor row disappears', async () => {
    const supplier = await createSupplier(handle, 'Proveedor prefijo');
    await db.table('supplier_price_lists').add({ id: 'p', supplierId: supplier.id, status: 'published' });
    const offers = db.table('supplier_price_offers');
    await offers.bulkAdd(['Caja', 'Cafe', 'Cacao'].map((name, i) => ({
      ...offer(i + 2, '000' + i, name, '5'), id: 'p:' + i, listId: 'p'
    })));
    const first = await searchSupplierOffersByName(handle, 'ca', { pageSize: 2 });
    expect(first.rows.map(row => row.offer.id)).toEqual(['p:2', 'p:1']);
    expect(first.nextCursor.key).toBe('cafe');
    await offers.delete('p:1');
    const last = await searchSupplierOffersByName(handle, 'ca', { after: first.nextCursor });
    expect(last.rows.map(row => row.offer.id)).toEqual(['p:0']);
  });

  it('seeks across tied keys, skips archived and staging lists and rechecks visibility', async () => {
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    await db.table('suppliers').bulkAdd(['c', 'd'].map((id) => ({ id: 'supplier-' + id,
      name: 'Proveedor ' + id, nameKey: id, status: 'active' })));
    for (const [id, status] of [['a', 'archived'], ['b', 'staging'], ['c', 'published'], ['d', 'published']]) {
      await lists.add({ id, supplierId: `supplier-${id}`, status });
      await offers.bulkAdd([2, 3].map(row => ({ ...offer(row, '0007', 'Cafe', '5'), listId: id, id: id + ':' + row })));
    }
    for (const [lookup, term] of [[querySupplierOffersByBarcode, '0007'], [searchSupplierOffersByName, 'CAFÉ']]) {
      const first = await lookup(handle, term, { pageSize: 2 });
      expect(first.rows.map(row => row.offer.id)).toEqual(['c:2', 'c:3']);
      expect(first.hasNextPage).toBe(true);
      const second = await lookup(handle, term, { pageSize: 2, page: 1, after: first.nextCursor });
      expect(second.rows.map(row => row.offer.id)).toEqual(['d:2', 'd:3']);
      expect(second.hasNextPage).toBe(false);
      expect((await lookup(handle, term, { pageSize: 2, page: 1 })).rows).toEqual(second.rows);
      await lists.update('d', { status: 'archived' });
      expect((await lookup(handle, term, { pageSize: 2, after: first.nextCursor })).rows).toEqual([]);
      await lists.update('d', { status: 'published' });
    }
    await lists.bulkUpdate(['c','d'].map(key => ({ key, changes: { status: 'archived' } })));
    expect((await searchSupplierOffersByName(handle, 'cafe')).rows).toEqual([]);
  });

  it('does not return live prices from archived suppliers and gives local expiry notices active provider names only', async () => {
    const active = await createSupplier(handle, 'Distribuidor activo');
    const archived = await createSupplier(handle, 'Distribuidor archivado');
    const activeList = { id: 'active-list', supplierId: active.id, status: 'published', version: 3,
      validFrom: '2027-03-01', validTo: '2027-03-20', validityConfirmed: true, currency: 'MXN' };
    const archivedList = { id: 'archived-provider-list', supplierId: archived.id, status: 'published', version: 2,
      validFrom: '2027-03-01', validTo: '2027-03-20', validityConfirmed: true, currency: 'MXN' };
    await db.table('supplier_price_lists').bulkAdd([activeList, archivedList]);
    await db.table('supplier_price_offers').bulkAdd([
      { ...offer(2, '0007', 'Producto', '19'), id: 'active-list:2', listId: 'active-list' },
      { ...offer(2, '0007', 'Producto', '17'), id: 'archived-provider-list:2', listId: 'archived-provider-list' }
    ]);
    await setSupplierStatus(handle, archived.id, 'archived');

    const result = await querySupplierOffersByBarcode(handle, '0007');
    expect(result.rows.map((row) => row.list.id)).toEqual(['active-list']);
    expect(result.rows[0].supplier).toMatchObject({ id: active.id, name: 'Distribuidor activo', status: 'active' });
    await expect(getSupplierPublishedListSummary(handle)).resolves.toEqual([
      expect.objectContaining({ id: 'active-list', supplierName: 'Distribuidor activo' })
    ]);
  });

  it('publishes future promotions without freezing availability at the review date', async () => {
    const supplier = await createSupplier(handle, 'Semana futura');
    const validFrom = '2038-12-21', validTo = '2038-12-26';
    const rows = [2, 3].map(i => ({ ...offer(i, '00'+i, 'Semana', '10'),
      promotion: '2x1', promotionValidityState: 'confirmed', promotionValidFrom: validFrom, promotionValidTo: validTo }));
    const { prepared, started } = await prepare({ supplierId: supplier.id, fileHash: 'future-week', validFrom, validTo, rows });
    const listId = prepared.list.id;
    await publishSupplierList(handle, { listId, jobId: started.job.id, leaseOwner: started.leaseOwner,
      confirmation: true, confirmationEvidenceDigest: prepared.review.evidenceDigest });
    const original = await db.table('supplier_price_lists').get(listId);
    for (const [utc, status] of [['2038-12-21T05:59Z','future'], ['2038-12-21T06:00Z','current'],
      ['2038-12-27T05:59Z','current'], ['2038-12-27T06:00Z','expired']]) {
      const { list, rows: stored } = await getSupplierOfferPage(handle, listId);
      const timeZone = list.businessTimeZone;
      const today = getBusinessDateKey(new Date(utc), timeZone);
      expect(getSupplierListValidityStatus(list, today, timeZone)).toBe(status);
      expect(isSupplierOfferUsable({ offer: stored[0], list, today, timeZone })).toBe(status === 'current');
      expect(stored[0].listPrice.amount).toBe('10');
      expect(list).toEqual(original);
    }
    const legacy = { ...original, usable: false, usableOfferCount: 0 };
    delete legacy.availabilityBasis;
    await db.table('supplier_price_lists').put(legacy);
    expect((await getSupplierLists(handle, supplier.id))[0].usable).toBe(true);
    expect((await querySupplierOffersByBarcode(handle, '002')).rows[0].list.usable).toBe(true);
    expect(await db.table('supplier_price_lists').get(listId)).toEqual(legacy);
  });

  it('keeps a future overlapping list separate from a currently valid open-start list', async () => {
    const supplier = await createSupplier(handle, 'Proveedor temporal');
    const today = getBusinessDateKey(new Date(), 'America/Mexico_City');
    const shift = (date, days) => {
      const value = new Date(`${date}T12:00:00.000Z`);
      value.setUTCDate(value.getUTCDate() + days);
      return value.toISOString().slice(0, 10);
    };
    const current = await prepare({ supplierId: supplier.id, fileHash: 'open-current', validFrom: null,
      validTo: shift(today, 30), rows: [offer(2, '000301', 'Producto uno', '10'), offer(3, '000302', 'Producto dos', '20')] });
    await publishSupplierList(handle, { listId: current.prepared.list.id, jobId: current.started.job.id,
      leaseOwner: current.started.leaseOwner, confirmation: true, confirmationEvidenceDigest: await reviewedDigest(current.prepared) });
    const future = await prepare({ supplierId: supplier.id, fileHash: 'future-overlap', validFrom: shift(today, 1),
      validTo: shift(today, 20), rows: [offer(2, '000301', 'Producto uno', '9'), offer(3, '000302', 'Producto dos', '19')] });
    await expect(publishSupplierList(handle, { listId: future.prepared.list.id, jobId: future.started.job.id,
      leaseOwner: future.started.leaseOwner, replaceListId: current.prepared.list.id, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(future.prepared) }))
      .rejects.toMatchObject({ code: 'SUPPLIER_FUTURE_LIST_CANNOT_REPLACE_CURRENT' });
    await publishSupplierList(handle, { listId: future.prepared.list.id, jobId: future.started.job.id,
      leaseOwner: future.started.leaseOwner, keepSeparate: true, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(future.prepared) });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(future.prepared.list.id)).toMatchObject({ status: 'published' });

    const invalidZone = await prepare({ supplierId: supplier.id, fileHash: 'invalid-replacement-zone',
      validFrom: null, validTo: shift(today, 10),
      rows: [offer(2, '000301', 'Producto uno', '8'), offer(3, '000302', 'Producto dos', '18')] });
    await db.table('supplier_price_lists').update(invalidZone.prepared.list.id, { businessTimeZone: 'not/a-zone' });
    await expect(publishSupplierList(handle, { listId: invalidZone.prepared.list.id, jobId: invalidZone.started.job.id,
      leaseOwner: invalidZone.started.leaseOwner, replaceListId: current.prepared.list.id, confirmation: true,
      confirmationEvidenceDigest: await reviewedDigest(invalidZone.prepared) }))
      .rejects.toMatchObject({ code: 'SUPPLIER_BUSINESS_TIMEZONE_REQUIRED' });
  });

  it('stores worker duplicate/conflict counts and removes interrupted staging on recovery', async () => {
    const supplier = await createSupplier(handle, 'Proveedor con duplicados');
    const rows = [offer(2, '000123', 'Producto uno', '10'), offer(3, '000123', 'Producto uno', '12')];
    const prepared = await prepare({ supplierId: supplier.id, fileHash: 'sha256-duplicates', rows,
      summary: { total: 2, valid: 2, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 1, conflictCodes: 1 },
      conflictBarcodes: ['000123'] });
    expect(prepared.prepared.list.counts).toMatchObject({ duplicateRows: 1, conflictCodes: 1 });
    expect(await db.table('supplier_price_offers').where('barcode').equals('000123').toArray())
      .toEqual(expect.arrayContaining([expect.objectContaining({ conflictState: 'unresolved' })]));
    await db.table('supplier_import_jobs').update(prepared.started.job.id, { status: 'interrupted', leaseExpiresAt: 0,
      updatedAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await recoverStaleSupplierImports(handle)).toBe(1);
    expect(await db.table('supplier_price_offers').count()).toBe(0);
    expect(await db.table('supplier_price_lists').get(prepared.started.list.id)).toBeUndefined();
    expect(await db.table('supplier_import_jobs').get(prepared.started.job.id)).toMatchObject({ status: 'cancelled' });
  });

  it('benchmarks a complete 1,967 row worker-to-Dexie publication with phase timings', async () => {
    const phases = {};
    const savePartial = async () => {
      if (!process.env.SUPPLIER_BENCH_OUTPUT) return;
      const { writeFile } = await import('node:fs/promises');
      await writeFile(process.env.SUPPLIER_BENCH_OUTPUT, `${JSON.stringify(phases, null, 2)}\n`);
    };
    let phaseStart = performance.now();
    const fixture = ['Lista semanal sintética', 'Farmacia de prueba', 'Vigencia para benchmark', '',
      'Código;Descripción;Precio lista;Precio final'];
    for (let index = 1; index <= 1_967; index += 1) {
      fixture.push(`${String(index).padStart(13, '0')};Producto sintético ${index};1.234,50;1.099,25`);
    }
    const fixtureText = fixture.join('\r\n');
    const buffer = new TextEncoder().encode(fixtureText).buffer;
    phases.fixtureReadMs = performance.now() - phaseStart;
    phases.fixtureBytes = buffer.byteLength;
    await savePartial();

    const workerMessages = [];
    const handlers = new Map();
    vi.stubGlobal('self', {
      addEventListener: (type, listener) => handlers.set(type, listener),
      postMessage: (message) => workerMessages.push(message)
    });
    vi.resetModules();
    await import('../../../workers/supplierImport.worker.js');
    const workerRequest = async (request) => {
      handlers.get('message')({ data: request });
      for (let attempt = 0; attempt < 2_000; attempt += 1) {
        const responseIndex = workerMessages.findIndex((message) => message.requestId === request.requestId
          && ['RESULT', 'ERROR'].includes(message.type));
        if (responseIndex >= 0) {
          const [response] = workerMessages.splice(responseIndex, 1);
          if (response.type === 'ERROR') throw Object.assign(new Error(response.payload?.code), response.payload);
          return response.payload;
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      throw new Error('SUPPLIER_BENCHMARK_WORKER_TIMEOUT');
    };

    const heapBefore = process.memoryUsage().heapUsed;
    const jobId = 'supplier-benchmark-1967';
    phaseStart = performance.now();
    const file = await workerRequest({ type: 'ANALYZE', requestId: 'benchmark-analyze', jobId,
      fileName: 'synthetic-1967.csv', arrayBuffer: buffer });
    phases.analysisMs = performance.now() - phaseStart;
    await savePartial();

    const supplier = await createSupplier(handle, 'Proveedor sintético');
    const started = await startSupplierImport(handle, { supplierId: supplier.id,
      analysis: file, mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 },
      headerRow: file.guessedHeaderRow, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true });
    let offset = 0;
    let batchIndex = 0;
    let normalizationMs = 0;
    let stagingMs = 0;
    while (offset < file.rowCount) {
      phaseStart = performance.now();
      const batch = await workerRequest({ type: 'BATCH', requestId: `benchmark-batch-${batchIndex}`,
        jobId, offset, count: 200, headerRow: file.guessedHeaderRow, sheetName: 'CSV',
        mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 },
        options: { currency: 'MXN', listValidFrom: '2026-12-21', listValidTo: '2026-12-26' } });
      normalizationMs += performance.now() - phaseStart;
      phaseStart = performance.now();
      await stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner, offset,
        rows: batch.rows, nextOffset: batch.nextOffset, totalRows: file.rowCount,
        summary: batch.summary, conflictBarcodes: batch.conflictBarcodes });
      stagingMs += performance.now() - phaseStart;
      offset = batch.nextOffset;
      batchIndex += 1;
      phases.lastStagedRow = offset;
      await savePartial();
    }
    phases.normalizationMs = normalizationMs;
    phases.stagingMs = stagingMs;
    phaseStart = performance.now();
    const ready = await finishSupplierImportStaging(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner });
    expect(ready.list.counts).toMatchObject({ total: 1_967, valid: 1_967,
      incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 });
    phases.reviewSummaryMs = performance.now() - phaseStart;
    phaseStart = performance.now();
    const published = await publishSupplierList(handle, { listId: ready.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true, confirmationEvidenceDigest: await reviewedDigest(ready) });
    phases.publishMs = performance.now() - phaseStart;
    phaseStart = performance.now();
    const page = await getSupplierOfferPage(handle, published.id, { page: 0, pageSize: 50 });
    phases.firstQueryMs = performance.now() - phaseStart;
    phases.heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
    phases.syntheticRows = page.list.offerCount;
    phases.batchCount = batchIndex;

    expect(phases.syntheticRows).toBe(1_967);
    expect(ready.list.counts.valid).toBe(1_967);
    expect(page.rows).toHaveLength(50);
    phases.validRows = ready.list.counts.valid;
    delete phases.lastStagedRow;
    await savePartial();
  }, 60_000);
});
