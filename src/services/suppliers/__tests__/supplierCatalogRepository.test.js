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
    supplier_price_offers: 'id, listId, barcode, normalizedName, quality, rowNumber, [listId+rowNumber], [listId+barcode], [listId+quality]',
    supplier_import_jobs: 'id, status, phase, listId, supplierId, leaseExpiresAt, updatedAt, [status+leaseExpiresAt]'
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
import { getBusinessDateKey } from '../../../utils/businessTime';
import {
  cancelSupplierImport,
  cleanupStagedSupplierImport,
  createSupplier,
  finishSupplierImportStaging,
  getSupplierReadyImport,
  getStagedSupplierOfferPage,
  getSupplierLists,
  getSupplierOfferPage,
  getSupplierPublicationReview,
  publishSupplierList,
  querySupplierOffersByBarcode,
  recoverStaleSupplierImports,
  searchSupplierOffersByName,
  stageSupplierImportBatch,
  startSupplierImport
} from '../supplierCatalogRepository';

const tenant = { opaqueId: 'tenant-test', databaseName: db.name, generation: 1 };
const handle = { context: tenant, actorHandle: {}, assertCurrent: () => ({
  actorKey: 'admin:owner-test', sessionId: 'session-test', deviceRef: 'device-test', tenant
}) };
const handleFor = ({ actorKey = 'admin:owner-test', sessionId = 'session-test', deviceRef = 'device-test', generation = 1 } = {}) => {
  const contextTenant = { ...tenant, generation };
  return { context: contextTenant, actorHandle: {}, assertCurrent: () => ({
    actorKey, sessionId, deviceRef, tenant: contextTenant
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

beforeEach(async () => {
  db.close();
  await Dexie.delete(db.name);
  await db.open();
});
afterEach(() => { db.close(); vi.unstubAllGlobals(); });

describe('supplier catalog repository', () => {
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

  it('keeps staged rows hidden until atomic publication and does not duplicate identical imports', async () => {
    const supplier = await createSupplier(handle, ' Farmacia   Álamo ');
    const rows = [offer(2, '000123', 'Producto uno', '1234.50'), offer(3, '000124', 'Producto dos', '99.25')];
    const { started, prepared } = await prepare({ supplierId: supplier.id, fileHash: 'sha256-file-a', rows });

    expect(prepared.list).toMatchObject({ status: 'staging', sourceRowCount: 3, rowCount: 2,
      counts: { total: 2, valid: 2, incomplete: 0, invalid: 0 } });
    await expect(getSupplierOfferPage(handle, prepared.list.id)).resolves.toMatchObject({ list: null, rows: [] });
    await expect(getStagedSupplierOfferPage(handle, prepared.list.id)).resolves.toMatchObject({ rows: rows.map((row) => expect.objectContaining({ barcode: row.barcode })) });
    await expect(startSupplierImport(handle, { supplierId: supplier.id, analysis: analysis('sha256-file-other'), mapping,
      headerRow: 1, sheetName: 'CSV', currency: 'MXN', validFrom: '2026-12-21', validTo: '2026-12-26', validityConfirmed: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_ALREADY_ACTIVE' });
    await expect(publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id })).rejects.toMatchObject({ code: 'SUPPLIER_PUBLICATION_CONFIRMATION_REQUIRED' });

    await publishSupplierList(handle, { listId: prepared.list.id, jobId: started.job.id, leaseOwner: started.leaseOwner, confirmation: true });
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

  it('requires an explicit decision for overlapping versions and preserves both when kept separate', async () => {
    const supplier = await createSupplier(handle, 'Proveedor de prueba');
    const first = await prepare({ supplierId: supplier.id, fileHash: 'sha256-overlap-a',
      rows: [offer(2, '001', 'Producto A', '10'), offer(3, '002', 'Producto B', '11')] });
    await publishSupplierList(handle, { listId: first.prepared.list.id, jobId: first.started.job.id,
      leaseOwner: first.started.leaseOwner, confirmation: true });

    const second = await prepare({ supplierId: supplier.id, fileHash: 'sha256-overlap-b',
      rows: [offer(2, '001', 'Producto A', '9'), offer(3, '002', 'Producto B', '12')] });
    const review = await getSupplierPublicationReview(handle, second.prepared.list.id);
    expect(review.overlapping).toHaveLength(1);
    await expect(publishSupplierList(handle, { listId: second.prepared.list.id,
      jobId: second.started.job.id, leaseOwner: second.started.leaseOwner, confirmation: true })).rejects.toMatchObject({ code: 'SUPPLIER_OVERLAP_DECISION_REQUIRED' });

    await publishSupplierList(handle, { listId: second.prepared.list.id, jobId: second.started.job.id,
      leaseOwner: second.started.leaseOwner, confirmation: true, keepSeparate: true });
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
      leaseOwner: started.leaseOwner, confirmation: true });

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
      leaseOwner: started.leaseOwner, confirmation: true });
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
    await db.table('supplier_import_jobs').update(started.job.id, { status: 'interrupted' });
    await expect(cleanupStagedSupplierImport(ownerB, started.job.id)).resolves.toBe(true);
    expect(await db.table('supplier_price_offers').where('listId').equals(started.list.id).count()).toBe(0);
    expect(await db.table('supplier_price_lists').get(started.list.id)).toBeUndefined();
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
      leaseOwner: current.started.leaseOwner, confirmation: true });
    const future = await prepare({ supplierId: supplier.id, fileHash: 'future-overlap', validFrom: shift(today, 1),
      validTo: shift(today, 20), rows: [offer(2, '000301', 'Producto uno', '9'), offer(3, '000302', 'Producto dos', '19')] });
    await expect(publishSupplierList(handle, { listId: future.prepared.list.id, jobId: future.started.job.id,
      leaseOwner: future.started.leaseOwner, replaceListId: current.prepared.list.id, confirmation: true }))
      .rejects.toMatchObject({ code: 'SUPPLIER_FUTURE_LIST_CANNOT_REPLACE_CURRENT' });
    await publishSupplierList(handle, { listId: future.prepared.list.id, jobId: future.started.job.id,
      leaseOwner: future.started.leaseOwner, keepSeparate: true, confirmation: true });
    expect(await db.table('supplier_price_lists').get(current.prepared.list.id)).toMatchObject({ status: 'published' });
    expect(await db.table('supplier_price_lists').get(future.prepared.list.id)).toMatchObject({ status: 'published' });

    const invalidZone = await prepare({ supplierId: supplier.id, fileHash: 'invalid-replacement-zone',
      validFrom: null, validTo: shift(today, 10),
      rows: [offer(2, '000301', 'Producto uno', '8'), offer(3, '000302', 'Producto dos', '18')] });
    await db.table('supplier_price_lists').update(invalidZone.prepared.list.id, { businessTimeZone: 'not/a-zone' });
    await expect(publishSupplierList(handle, { listId: invalidZone.prepared.list.id, jobId: invalidZone.started.job.id,
      leaseOwner: invalidZone.started.leaseOwner, replaceListId: current.prepared.list.id, confirmation: true }))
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
    await db.table('supplier_import_jobs').update(prepared.started.job.id, { status: 'interrupted', leaseExpiresAt: 0 });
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
    phases.reviewSummaryMs = performance.now() - phaseStart;
    phaseStart = performance.now();
    const published = await publishSupplierList(handle, { listId: ready.list.id, jobId: started.job.id,
      leaseOwner: started.leaseOwner, confirmation: true });
    phases.publishMs = performance.now() - phaseStart;
    phaseStart = performance.now();
    const page = await getSupplierOfferPage(handle, published.id, { page: 0, pageSize: 50 });
    phases.firstQueryMs = performance.now() - phaseStart;
    phases.heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
    phases.syntheticRows = page.list.offerCount;
    phases.batchCount = batchIndex;

    expect(phases.syntheticRows).toBe(1_967);
    expect(page.rows).toHaveLength(50);
    delete phases.lastStagedRow;
    await savePartial();
  }, 60_000);
});
