import Dexie from 'dexie';
import { db, STORES } from '../db/dexie';
import { bindActorTransaction } from '../auth/bindActorTransaction';
import storageManager from '../storageManager';
import { useAppStore } from '../../store/useAppStore';
import { supplierNameKey, normalizeSupplierName, dateRangesOverlap, SUPPLIER_IMPORT_LIMITS,
  validateCalendarDateKey } from './supplierImportRules';
import { getBusinessDateKey, isValidTimeZone } from '../../utils/businessTime';

const ACTIVE_JOB_STATUSES = Object.freeze(['reading', 'analyzing', 'staging', 'ready', 'publishing', 'cancelling']);
const LEASE_MS = 45_000;
const TABLES = Object.freeze({
  suppliers: STORES.SUPPLIERS,
  lists: STORES.SUPPLIER_PRICE_LISTS,
  offers: STORES.SUPPLIER_PRICE_OFFERS,
  jobs: STORES.SUPPLIER_IMPORT_JOBS
});

const supplierError = (code, message = code) => Object.assign(new Error(message), { code });
const nowIso = () => new Date().toISOString();
const uuid = () => globalThis.crypto?.randomUUID?.() || `supplier-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const cleanName = (value, max = 120) => normalizeSupplierName(value).slice(0, max);

const table = (key) => db.table(TABLES[key]);
const withTransaction = async (handle, mode, keys, operation) => {
  handle.assertCurrent();
  const tables = keys.map(table);
  return db.transaction(mode, tables, async () => {
    bindActorTransaction(Dexie.currentTransaction, handle.actorHandle);
    handle.assertCurrent();
    const result = await operation(Object.fromEntries(keys.map((key) => [key, table(key)])));
    handle.assertCurrent();
    return result;
  });
};

const currentBusinessTimezone = (state = useAppStore.getState()) => (
  typeof state?.companyProfile?.timezone === 'string' ? state.companyProfile.timezone.trim() : ''
);

const jobMatchesCurrentContext = (job, context) => job?.tenantOpaqueId === context.tenant.opaqueId
  && job?.tenantDatabaseName === context.tenant.databaseName
  && job?.tenantGeneration === context.tenant.generation
  && job?.actorKey === context.actorKey
  && job?.actorSessionId === context.sessionId
  && job?.actorDeviceRef === context.deviceRef;

const digest = async (value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const sanitizeMoney = (money) => {
  const allowed = ['valid', 'zero', 'absent', 'unknown', 'invalid'];
  let state = allowed.includes(money?.state) ? money.state : 'invalid';
  const amount = typeof money?.amount === 'string' && /^-?\d+(?:\.\d+)?$/.test(money.amount)
    ? money.amount : null;
  if (['valid', 'zero'].includes(state) && amount === null) state = 'invalid';
  return { state, amount: state === 'valid' || state === 'zero' ? amount : null,
    raw: typeof money?.raw === 'string' ? money.raw.slice(0, SUPPLIER_IMPORT_LIMITS.maxFieldLength) : null,
    ...(typeof money?.reason === 'string' ? { reason: money.reason } : {}) };
};

const sanitizeFieldEvidence = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(0, 12).map(([field, detail]) => {
    const safeDetail = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
    return [field.slice(0, 40), {
      ...(typeof safeDetail.source === 'string' ? { source: safeDetail.source.slice(0, 40) } : {}),
      ...(typeof safeDetail.issue === 'string' ? { issue: safeDetail.issue.slice(0, 100) } : {}),
      ...(typeof safeDetail.raw === 'string' ? { raw: safeDetail.raw.slice(0, SUPPLIER_IMPORT_LIMITS.maxFieldLength) } : {}),
      ...(typeof safeDetail.verification === 'string' ? { verification: safeDetail.verification.slice(0, 300) } : {}),
      ...(typeof safeDetail.correctedAt === 'string' ? { correctedAt: safeDetail.correctedAt.slice(0, 40) } : {})
    }];
  }));
};

const sanitizeFieldStates = (value) => {
  const fields = ['barcode', 'description', 'presentation', 'listPrice', 'finalPrice', 'currency',
    'promotion', 'promotionValidFrom', 'promotionValidTo'];
  const states = ['valid', 'zero', 'absent', 'unknown', 'invalid', 'present', 'review', 'contradictory'];
  return Object.fromEntries(fields.map((field) => [field,
    states.includes(value?.[field]) ? value[field] : 'unknown']));
};

const sanitizeOffer = (row, listId) => {
  if (!row || typeof row !== 'object' || !Number.isInteger(row.rowNumber) || row.rowNumber < 1) {
    throw supplierError('SUPPLIER_BATCH_INVALID');
  }
  const quality = ['valid', 'incomplete', 'invalid', 'ignored'].includes(row.quality) ? row.quality : 'invalid';
  const barcode = typeof row.barcode === 'string' ? row.barcode.slice(0, 64) : null;
  const description = typeof row.description === 'string'
    ? row.description.slice(0, SUPPLIER_IMPORT_LIMITS.maxFieldLength) : '';
  const presentation = typeof row.presentation === 'string'
    ? row.presentation.slice(0, SUPPLIER_IMPORT_LIMITS.maxFieldLength) : '';
  const issues = Array.isArray(row.issues) ? [...new Set(row.issues.filter((item) => typeof item === 'string').slice(0, 30))] : [];
  const currency = typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : 'MXN';
  return {
    id: `${listId}:${row.rowNumber}`,
    listId,
    rowNumber: row.rowNumber,
    barcode,
    barcodeState: ['valid', 'absent', 'unknown', 'invalid'].includes(row.barcodeState) ? row.barcodeState : 'unknown',
    description,
    normalizedName: typeof row.normalizedName === 'string' ? row.normalizedName.slice(0, 300) : '',
    presentation,
    listPrice: sanitizeMoney(row.listPrice),
    finalPrice: sanitizeMoney(row.finalPrice),
    currency,
    promotion: typeof row.promotion === 'string' ? row.promotion.slice(0, 500) : '',
    promotionValidFrom: validateCalendarDateKey(row.promotionValidFrom) ? row.promotionValidFrom : null,
    promotionValidTo: validateCalendarDateKey(row.promotionValidTo) ? row.promotionValidTo : null,
    promotionValidityState: ['confirmed', 'unknown', 'not_applicable'].includes(row.promotionValidityState)
      ? row.promotionValidityState : 'unknown',
    fieldStates: sanitizeFieldStates(row.fieldStates),
    fieldEvidence: sanitizeFieldEvidence(row.fieldEvidence),
    issues,
    quality,
    conflictState: row.conflictState === 'unresolved' ? 'unresolved' : 'none',
    sourceRow: Number.isInteger(row.sourceRow) ? row.sourceRow : row.rowNumber,
    createdAt: nowIso()
  };
};

const offerConflictSignature = (offer) => JSON.stringify([offer.presentation || '', offer.currency || '',
  offer.listPrice?.state || 'absent', offer.listPrice?.amount ?? null,
  offer.finalPrice?.state || 'absent', offer.finalPrice?.amount ?? null]);

const markConflictGroup = async (handle, listId, barcode, { jobId, leaseOwner } = {}) => {
  const ids = await withTransaction(handle, 'r', ['offers'], async ({ offers }) => (
    offers.where('[listId+barcode]').equals([listId, barcode])
      .filter((offer) => offer.barcodeState === 'valid').primaryKeys()
  ));
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batchIds = ids.slice(offset, offset + 200);
    await withTransaction(handle, 'rw', ['offers', 'jobs'], async ({ offers, jobs }) => {
      const job = await jobs.get(jobId);
      if (!job || job.status !== 'staging' || job.leaseOwner !== leaseOwner || job.cancelRequested) {
        throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
      }
      const records = (await offers.bulkGet(batchIds)).filter(Boolean);
      await offers.bulkPut(records.map((record) => ({ ...record,
        conflictState: 'unresolved',
        issues: [...new Set([...(record.issues || []), 'duplicate_barcode_price_or_presentation_conflict'])]
      })));
      await jobs.update(jobId, { leaseExpiresAt: Date.now() + LEASE_MS, updatedAt: nowIso() });
    });
  }
};

const emptyCounts = () => ({ total: 0, valid: 0, incomplete: 0, invalid: 0, ignored: 0,
  duplicateRows: 0, conflictCodes: 0 });

const cleanFilename = (value) => Array.from(String(value || 'lista'), (character) => {
  const code = character.codePointAt(0);
  return character === '/' || character === '\\' || code < 32 || code === 127 ? '_' : character;
}).join('').trim().slice(0, 120) || 'lista';

export const checkSupplierImportStorage = async ({ fileBytes, rowCount }) => {
  const quota = await storageManager.estimateQuota(true);
  if (quota.error || !quota.quota) return { allowed: true, estimatedBytes: null, quota };
  const estimatedBytes = Number(fileBytes || 0) + Math.max(0, Number(rowCount || 0)) * 1_800;
  const availableBytes = Math.max(0, quota.quota - quota.usage);
  return {
    allowed: availableBytes >= estimatedBytes,
    estimatedBytes,
    availableBytes,
    quota
  };
};

export const listSuppliers = async (handle, { offset = 0, limit = 30, includeArchived = false } = {}) => {
  handle.assertCurrent();
  const suppliers = table('suppliers');
  const query = includeArchived ? suppliers.orderBy('nameKey') : suppliers.where('status').equals('active');
  const result = await query.offset(Math.max(0, offset)).limit(Math.min(100, Math.max(1, limit))).toArray();
  handle.assertCurrent();
  return result;
};

export const createSupplier = async (handle, name) => {
  const clean = cleanName(name);
  if (clean.length < 2) throw supplierError('SUPPLIER_NAME_REQUIRED', 'Escribe un nombre de proveedor de al menos dos caracteres.');
  const at = nowIso();
  const supplier = { id: `sup-${uuid()}`, name: clean, nameKey: supplierNameKey(clean), status: 'active',
    createdAt: at, updatedAt: at, importTemplate: null };
  await withTransaction(handle, 'rw', ['suppliers'], async ({ suppliers }) => suppliers.add(supplier));
  return supplier;
};

export const setSupplierStatus = async (handle, supplierId, status) => {
  if (!['active', 'archived'].includes(status)) throw supplierError('SUPPLIER_STATUS_INVALID');
  return withTransaction(handle, 'rw', ['suppliers'], async ({ suppliers }) => {
    const supplier = await suppliers.get(supplierId);
    if (!supplier) throw supplierError('SUPPLIER_NOT_FOUND');
    await suppliers.update(supplierId, { status, updatedAt: nowIso() });
    return { ...supplier, status, updatedAt: nowIso() };
  });
};

export const getSupplierLists = async (handle, supplierId, { offset = 0, limit = 20 } = {}) => {
  handle.assertCurrent();
  const lists = table('lists');
  const pageOffset = Math.max(0, Number(offset) || 0);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 20));
  const take = pageOffset + pageSize;
  const resultSets = await Promise.all(['published', 'archived'].map((status) => (
    lists.where('[supplierId+status+importedAt]')
      .between([supplierId, status, Dexie.minKey], [supplierId, status, Dexie.maxKey], true, true)
      .reverse().limit(take).toArray()
  )));
  handle.assertCurrent();
  return resultSets.flat().sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt)))
    .slice(pageOffset, pageOffset + pageSize);
};

export const getSupplierReadyImport = async (handle, jobId) => {
  const context = handle.assertCurrent();
  const ready = await withTransaction(handle, 'r', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || job.status !== 'ready' || !jobMatchesCurrentContext(job, context)) return null;
    const list = await lists.get(job.listId);
    return list?.status === 'staging' ? { job, list } : null;
  });
  handle.assertCurrent();
  return ready;
};

export const getSupplierImportJobs = async (handle, { limit = 10 } = {}) => {
  handle.assertCurrent();
  const context = handle.assertCurrent();
  const jobs = await table('jobs').orderBy('updatedAt').reverse().limit(Math.min(30, Math.max(1, limit))).toArray();
  handle.assertCurrent();
  return jobs.filter((job) => job.tenantOpaqueId === context.tenant.opaqueId
    && job.tenantDatabaseName === context.tenant.databaseName);
};

export const recoverStaleSupplierImports = async (handle) => {
  const context = handle.assertCurrent();
  const staleIds = await withTransaction(handle, 'rw', ['jobs'], async ({ jobs }) => {
    const candidates = await jobs.where('status').anyOf(['staging', 'cancelling', 'interrupted', 'failed']).toArray();
    const cleanup = [];
    const at = nowIso();
    for (const job of candidates) {
      if (job.tenantOpaqueId !== context.tenant.opaqueId
        || job.tenantDatabaseName !== context.tenant.databaseName) continue;
      if (job.status === 'staging') {
        if (Number(job.leaseExpiresAt) > Date.now()) continue;
        await jobs.update(job.id, { status: 'interrupted', phase: 'recovery_required',
          leaseExpiresAt: 0, updatedAt: at });
      }
      cleanup.push(job.id);
    }
    return cleanup;
  });
  let recovered = 0;
  for (const jobId of staleIds) {
    handle.assertCurrent();
    if (await cleanupStagedSupplierImport(handle, jobId)) recovered += 1;
  }
  return recovered;
};

export const startSupplierImport = async (handle, {
  supplierId, analysis, mapping, headerRow, sheetName, currency, validFrom = null,
  validTo = null, validityConfirmed = false, importTemplate = null
}) => {
  handle.assertCurrent();
  if (!analysis?.fileHash || !['xlsx', 'csv'].includes(analysis.format)
    || !Number.isInteger(analysis.rowCount) || analysis.rowCount < 1
    || analysis.rowCount > SUPPLIER_IMPORT_LIMITS.maxRows + 1) throw supplierError('SUPPLIER_IMPORT_ANALYSIS_INVALID');
  if (validFrom && !validateCalendarDateKey(validFrom)) throw supplierError('SUPPLIER_VALIDITY_DATE_INVALID');
  if (validTo && !validateCalendarDateKey(validTo)) throw supplierError('SUPPLIER_VALIDITY_DATE_INVALID');
  if (validFrom && validTo && validFrom > validTo) throw supplierError('SUPPLIER_VALIDITY_RANGE_INVALID');
  const state = useAppStore.getState();
  const businessTimeZone = currentBusinessTimezone(state);
  const mappingSignature = JSON.stringify({ mapping, headerRow, sheetName, currency, validFrom, validTo, validityConfirmed, businessTimeZone });
  const fingerprint = await digest({ fileHash: analysis.fileHash, mappingSignature });
  handle.assertCurrent();
  const capacity = await checkSupplierImportStorage({ fileBytes: analysis.fileBytes, rowCount: analysis.rowCount });
  handle.assertCurrent();
  if (!capacity.allowed) throw supplierError('SUPPLIER_STORAGE_SPACE_LOW', 'No hay espacio local suficiente. Libera espacio manualmente antes de importar.');

  const jobId = `sjob-${uuid()}`;
  const leaseOwner = uuid();
  const listId = `slist-${uuid()}`;
  const importedAt = nowIso();
  const context = handle.assertCurrent();
  const result = await withTransaction(handle, 'rw', ['suppliers', 'lists', 'jobs'], async ({ suppliers, lists, jobs }) => {
    const supplier = await suppliers.get(supplierId);
    if (!supplier || supplier.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    const existing = await lists.where('[supplierId+fingerprint]').equals([supplierId, fingerprint]).first();
    if (existing?.status === 'published' || existing?.status === 'archived') {
      return { duplicate: true, existingList: existing };
    }
    const activeJobs = await jobs.where('status').anyOf(ACTIVE_JOB_STATUSES).toArray();
    const active = activeJobs.find((candidate) => candidate.tenantOpaqueId === context.tenant.opaqueId
      && candidate.tenantDatabaseName === context.tenant.databaseName
      && candidate.tenantGeneration === context.tenant.generation
      && candidate.actorKey === context.actorKey
      && candidate.actorSessionId === context.sessionId
      && candidate.actorDeviceRef === context.deviceRef
      && (candidate.status === 'ready' || Number(candidate.leaseExpiresAt || 0) > Date.now()));
    if (active) {
      throw supplierError('SUPPLIER_IMPORT_ALREADY_ACTIVE', 'Ya hay una importación activa en este negocio y dispositivo.');
    }
    for (const stale of activeJobs.filter((candidate) => candidate.tenantOpaqueId === context.tenant.opaqueId
      && candidate.tenantDatabaseName === context.tenant.databaseName)) {
      await jobs.update(stale.id, { status: 'interrupted', phase: 'recovery_required', updatedAt: importedAt, leaseExpiresAt: 0 });
    }
    const version = (await lists.where('supplierId').equals(supplierId).count()) + 1;
    const businessProfileTimezone = currentBusinessTimezone(useAppStore.getState());
    if (businessProfileTimezone !== businessTimeZone) throw supplierError('SUPPLIER_CONTEXT_STALE');
    const list = {
      id: listId, supplierId, version, status: 'staging', usable: false,
      filename: cleanFilename(analysis.fileName), format: analysis.format,
      fileHash: analysis.fileHash, fingerprint, businessTimeZone,
      validFrom, validTo, validityConfirmed: validityConfirmed === true && Boolean(validFrom || validTo),
      importedAt, sourceRowCount: analysis.rowCount, sourceStartRow: headerRow + 1,
      rowCount: 0, offerCount: 0,
      counts: null, source: 'local_file', mappingSignature,
      createdByActorKey: context.actorKey,
      updatedAt: importedAt
    };
    const job = {
      id: jobId, status: 'staging', phase: 'preparing', progress: 0,
      supplierId, listId, totalRows: analysis.rowCount,
      nextOffset: 0, processedRows: 0, counts: emptyCounts(), leaseOwner,
      leaseExpiresAt: Date.now() + LEASE_MS,
      tenantOpaqueId: context.tenant.opaqueId,
      tenantDatabaseName: context.tenant.databaseName,
      tenantGeneration: context.tenant.generation,
      actorKey: context.actorKey, actorSessionId: context.sessionId,
      actorDeviceRef: context.deviceRef,
      createdAt: importedAt, updatedAt: importedAt,
      cancelRequested: false,
      fileHash: analysis.fileHash
    };
    await lists.add(list);
    await jobs.add(job);
    if (importTemplate && supplier.importTemplate) {
      await suppliers.update(supplierId, { importTemplate: { ...importTemplate, mapping, headerRow, sheetName,
        currency, updatedAt: importedAt }, updatedAt: importedAt });
    } else if (importTemplate) {
      await suppliers.update(supplierId, { importTemplate: { ...importTemplate, mapping, headerRow, sheetName,
        currency, updatedAt: importedAt }, updatedAt: importedAt });
    }
    return { duplicate: false, job, list, leaseOwner, capacity };
  });
  if (!result.duplicate) await recoverStaleSupplierImports(handle);
  return result;
};

export const stageSupplierImportBatch = async (handle, {
  jobId, leaseOwner, rows, nextOffset, totalRows, summary = null, conflictBarcodes = []
}) => {
  if (!Array.isArray(rows) || rows.length > 250 || !Number.isInteger(nextOffset) || nextOffset < 1) {
    throw supplierError('SUPPLIER_BATCH_INVALID');
  }
  if (!Array.isArray(conflictBarcodes) || conflictBarcodes.length > rows.length
    || conflictBarcodes.some((barcode) => typeof barcode !== 'string'
    || !/^\d{1,64}$/.test(barcode))) throw supplierError('SUPPLIER_BATCH_CONFLICTS_INVALID');
  const result = await withTransaction(handle, 'rw', ['offers', 'jobs'], async ({ offers, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || job.status !== 'staging' || job.leaseOwner !== leaseOwner || job.cancelRequested
      || Number(job.leaseExpiresAt) <= Date.now() || Number(job.nextOffset) >= Number(nextOffset)
      || Number(nextOffset) > Number(job.totalRows) || Number(totalRows) !== Number(job.totalRows)) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const records = rows.map((row) => sanitizeOffer(row, job.listId));
    if (records.some((record) => record.rowNumber <= Number(job.nextOffset)
      || record.rowNumber > Number(nextOffset))) throw supplierError('SUPPLIER_BATCH_ORDER_INVALID');
    const rowNumbers = records.map((row) => row.rowNumber);
    if (rowNumbers.some((rowNumber, index) => index > 0 && rowNumber <= rowNumbers[index - 1])) {
      throw supplierError('SUPPLIER_BATCH_ORDER_INVALID');
    }
    if (records.length) await offers.bulkAdd(records);
    const at = nowIso();
    const counts = { ...emptyCounts(), ...(job.counts || {}) };
    counts.total = (Number(counts.total) || 0) + records.length;
    for (const record of records) counts[record.quality] = (Number(counts[record.quality]) || 0) + 1;
    if (summary !== null) {
      const summaryKeys = ['total', 'valid', 'incomplete', 'invalid', 'ignored', 'duplicateRows', 'conflictCodes'];
      if (!summary || typeof summary !== 'object'
        || summaryKeys.some((key) => !Number.isSafeInteger(summary[key]) || summary[key] < 0)
        || summary.total !== counts.total
        || ['valid', 'incomplete', 'invalid', 'ignored'].some((key) => summary[key] !== counts[key])
        || summary.valid + summary.incomplete + summary.invalid + summary.ignored !== summary.total) {
        throw supplierError('SUPPLIER_BATCH_SUMMARY_INVALID');
      }
      counts.duplicateRows = summary.duplicateRows;
      counts.conflictCodes = summary.conflictCodes;
    }
    await jobs.update(jobId, {
      nextOffset: Number(nextOffset), processedRows: (Number(job.processedRows) || 0) + rows.length,
      counts,
      progress: Math.min(99, Math.round((Number(nextOffset) / Math.max(1, totalRows)) * 100)),
      phase: 'staging', leaseExpiresAt: Date.now() + LEASE_MS, updatedAt: at
    });
    return { listId: job.listId, processedRows: (Number(job.processedRows) || 0) + rows.length,
      progress: Math.min(99, Math.round((Number(nextOffset) / Math.max(1, totalRows)) * 100)) };
  });
  for (const barcode of new Set(conflictBarcodes)) {
    await markConflictGroup(handle, result.listId, barcode, { jobId, leaseOwner });
  }
  return result;
};

export const finishSupplierImportStaging = async (handle, { jobId, leaseOwner }) => {
  const current = await withTransaction(handle, 'rw', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || !['staging', 'ready'].includes(job.status) || job.leaseOwner !== leaseOwner || job.cancelRequested
      || Number(job.nextOffset) < Number(job.totalRows)) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    const counts = { ...emptyCounts(), ...(job.counts || {}) };
    if (!Number.isSafeInteger(counts.total) || counts.total !== job.processedRows
      || counts.valid + counts.incomplete + counts.invalid + counts.ignored !== counts.total) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    const at = nowIso();
    const list = await lists.get(job.listId);
    await lists.update(job.listId, { rowCount: counts.total, offerCount: counts.total, counts,
      usable: counts.valid > 0, updatedAt: at });
    await jobs.update(jobId, { status: 'ready', phase: 'review', progress: 100, processedRows: counts.total,
      counts, leaseExpiresAt: 0, updatedAt: at });
    return { job: { ...job, status: 'ready', counts }, list: { ...list,
      rowCount: counts.total, offerCount: counts.total, counts, usable: counts.valid > 0 } };
  });
  handle.assertCurrent();
  return current;
};

export const getSupplierPublicationReview = async (handle, listId) => {
  const context = handle.assertCurrent();
  return withTransaction(handle, 'r', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const list = await lists.get(listId);
    const job = list ? await jobs.where('listId').equals(listId).first() : null;
    if (!list || list.status !== 'staging' || job?.status !== 'ready' || !jobMatchesCurrentContext(job, context)) {
      throw supplierError('SUPPLIER_LIST_NOT_STAGED');
    }
    const overlapping = [];
    await lists.where('[supplierId+status]').equals([list.supplierId, 'published']).each((candidate) => {
      if (candidate.id !== listId && dateRangesOverlap(list, candidate)) overlapping.push(candidate);
    });
    return { list, overlapping };
  });
};

export const publishSupplierList = async (handle, {
  listId, jobId, keepSeparate = false, replaceListId = null, confirmation = false
}) => {
  if (confirmation !== true) throw supplierError('SUPPLIER_PUBLICATION_CONFIRMATION_REQUIRED');
  return withTransaction(handle, 'rw', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const list = await lists.get(listId);
    const job = await jobs.get(jobId);
    if (!list || !job || job.listId !== listId || job.status !== 'ready'
      || list.status !== 'staging' || !Number.isSafeInteger(list.counts?.total) || list.counts.total < 1) {
      throw supplierError('SUPPLIER_LIST_NOT_READY');
    }
    const overlaps = [];
    await lists.where('[supplierId+status]').equals([list.supplierId, 'published']).each((candidate) => {
      if (dateRangesOverlap(list, candidate)) overlaps.push(candidate);
    });
    if (overlaps.length && !keepSeparate && !replaceListId) throw supplierError('SUPPLIER_OVERLAP_DECISION_REQUIRED');
    if (keepSeparate && replaceListId) throw supplierError('SUPPLIER_OVERLAP_DECISION_INVALID');
    if (replaceListId && !overlaps.some((candidate) => candidate.id === replaceListId)) {
      throw supplierError('SUPPLIER_REPLACEMENT_NOT_OVERLAPPING');
    }
    const today = isValidTimeZone(list.businessTimeZone)
      ? getBusinessDateKey(new Date(), list.businessTimeZone) : null;
    if (replaceListId && list.validFrom && list.validFrom > today) {
      if (!today) throw supplierError('SUPPLIER_BUSINESS_TIMEZONE_REQUIRED');
      const old = overlaps.find((candidate) => candidate.id === replaceListId);
      if (old?.validFrom && old.validFrom <= today && (!old.validTo || old.validTo >= today)) {
        throw supplierError('SUPPLIER_FUTURE_LIST_CANNOT_REPLACE_CURRENT');
      }
    }
    const at = nowIso();
    if (replaceListId) await lists.update(replaceListId, { status: 'archived', archivedAt: at, updatedAt: at });
    const published = { ...list, status: 'published', publishedAt: at, updatedAt: at,
      publicationDecision: keepSeparate ? 'kept_separate' : replaceListId ? 'replaced' : 'no_overlap',
      replacedListId: replaceListId };
    await lists.put(published);
    await jobs.update(jobId, { status: 'completed', phase: 'published', progress: 100,
      leaseExpiresAt: 0, completedAt: at, updatedAt: at });
    return published;
  });
};

export const cancelSupplierImport = async (handle, { jobId, leaseOwner }) => {
  await withTransaction(handle, 'rw', ['jobs'], async ({ jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || job.leaseOwner !== leaseOwner || !['staging', 'ready', 'cancelling'].includes(job.status)) return;
    await jobs.update(jobId, { status: 'cancelling', phase: 'cleanup', cancelRequested: true,
      leaseExpiresAt: 0, updatedAt: nowIso() });
  });
  return cleanupStagedSupplierImport(handle, jobId);
};

export const cleanupStagedSupplierImport = async (handle, jobId) => {
  let listId = null;
  const context = handle.assertCurrent();
  await withTransaction(handle, 'r', ['jobs'], async ({ jobs }) => {
    const job = await jobs.get(jobId);
    if (job?.tenantOpaqueId !== context.tenant.opaqueId
      || job?.tenantDatabaseName !== context.tenant.databaseName) throw supplierError('SUPPLIER_JOB_CONTEXT_STALE');
    listId = job?.listId || null;
  });
  if (!listId) return false;
  while (true) {
    const deleted = await withTransaction(handle, 'rw', ['offers'], async ({ offers }) => {
      const keys = await offers.where('[listId+rowNumber]')
        .between([listId, Dexie.minKey], [listId, Dexie.maxKey]).limit(200).primaryKeys();
      if (keys.length) await offers.bulkDelete(keys);
      return keys.length;
    });
    if (!deleted) break;
  }
  await withTransaction(handle, 'rw', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const job = await jobs.get(jobId);
    if (job?.listId !== listId || !['cancelling', 'interrupted', 'failed'].includes(job.status)) return;
    await lists.delete(listId);
    await jobs.update(jobId, { status: 'cancelled', phase: 'cancelled', cancelRequested: true,
      progress: 0, processedRows: 0, updatedAt: nowIso(), leaseExpiresAt: 0 });
  });
  return true;
};

export const getSupplierOfferPage = async (handle, listId, { page = 0, pageSize = 50 } = {}) => {
  handle.assertCurrent();
  const size = Math.min(100, Math.max(1, pageSize));
  const list = await table('lists').get(listId);
  handle.assertCurrent();
  if (!list || list.status !== 'published') return { list: null, rows: [], page, pageSize: size };
  const rows = await table('offers').where('[listId+rowNumber]').between([listId, Dexie.minKey], [listId, Dexie.maxKey])
    .offset(Math.max(0, page) * size).limit(size).toArray();
  handle.assertCurrent();
  return { list, rows, page, pageSize: size };
};

export const getStagedSupplierOfferPage = async (handle, listId, { page = 0, pageSize = 50 } = {}) => {
  const context = handle.assertCurrent();
  const size = Math.min(100, Math.max(1, pageSize));
  const list = await table('lists').get(listId);
  handle.assertCurrent();
  if (!list || list.status !== 'staging') return { list: null, rows: [], page, pageSize: size };
  const job = await table('jobs').where('listId').equals(listId).first();
  handle.assertCurrent();
  if (job?.status !== 'ready' || !jobMatchesCurrentContext(job, context)) {
    return { list: null, rows: [], page, pageSize: size };
  }
  const rows = await table('offers').where('[listId+rowNumber]')
    .between([listId, Dexie.minKey], [listId, Dexie.maxKey])
    .offset(Math.max(0, page) * size).limit(size).toArray();
  handle.assertCurrent();
  return { list, rows, page, pageSize: size };
};

export const correctStagedSupplierBarcode = async (handle, { listId, offerId, barcode, evidence }) => {
  const context = handle.assertCurrent();
  const corrected = typeof barcode === 'string' ? barcode.trim() : '';
  if (!/^\d{1,64}$/.test(corrected)) throw supplierError('SUPPLIER_BARCODE_CORRECTION_INVALID', 'El código corregido debe contener solo dígitos.');
  const verifiedEvidence = typeof evidence === 'string' ? evidence.trim().slice(0, 300) : '';
  if (verifiedEvidence.length < 8) throw supplierError('SUPPLIER_BARCODE_EVIDENCE_REQUIRED', 'Indica cómo verificaste el código, por ejemplo, lectura del empaque original.');
  return withTransaction(handle, 'rw', ['lists', 'offers', 'jobs'], async ({ lists, offers, jobs }) => {
    const list = await lists.get(listId);
    const offer = await offers.get(offerId);
    const job = await jobs.where('listId').equals(listId).first();
    if (!list || list.status !== 'staging' || !offer || offer.listId !== listId
      || offer.barcodeState !== 'unknown' || job?.status !== 'ready' || !jobMatchesCurrentContext(job, context)) {
      throw supplierError('SUPPLIER_BARCODE_CORRECTION_NOT_ALLOWED');
    }
    const correctedGroup = await offers.where('[listId+barcode]').equals([listId, corrected]).limit(201).toArray();
    if (correctedGroup.length > 200) throw supplierError('SUPPLIER_BARCODE_CORRECTION_GROUP_TOO_LARGE');
    const comparableGroup = correctedGroup.filter((candidate) => candidate.barcodeState === 'valid');
    const correctedSignature = offerConflictSignature({ ...offer, barcode: corrected });
    const groupSignatures = new Set(comparableGroup.map(offerConflictSignature));
    const hadConflict = groupSignatures.size > 1;
    const gainsConflict = comparableGroup.length > 0 && !hadConflict
      && [...groupSignatures].some((signature) => signature !== correctedSignature);
    const hasConflict = hadConflict || gainsConflict;
    const issues = (offer.issues || []).filter((issue) => ![
      'numeric_excel_barcode_may_have_lost_leading_zeroes', 'barcode_not_plain_digits'
    ].includes(issue));
    const quality = offer.finalPrice?.state === 'invalid' || offer.listPrice?.state === 'invalid'
      || issues.includes('currency_contradiction') ? 'invalid'
      : !offer.description || !['valid', 'zero'].includes(offer.finalPrice?.state)
        || offer.listPrice?.state === 'unknown' || offer.listPrice?.state === 'absent' || issues.length > 0
        ? 'incomplete' : 'valid';
    const correctedIssues = hasConflict
      ? [...new Set([...issues, 'duplicate_barcode_price_or_presentation_conflict'])] : issues;
    await offers.update(offerId, {
      barcode: corrected,
      barcodeState: 'valid',
      issues: correctedIssues,
      conflictState: hasConflict ? 'unresolved' : 'none',
      quality,
      fieldStates: { ...offer.fieldStates, barcode: 'valid' },
      fieldEvidence: { ...offer.fieldEvidence,
        barcode: { source: 'manual_correction', issue: null, raw: offer.barcode,
          verification: verifiedEvidence, correctedAt: nowIso() } }
    });
    if (hasConflict) {
      await offers.bulkPut(comparableGroup.map((candidate) => ({ ...candidate,
        conflictState: 'unresolved',
        issues: [...new Set([...(candidate.issues || []), 'duplicate_barcode_price_or_presentation_conflict'])]
      })));
    }
    const counts = { ...emptyCounts(), ...(job.counts || {}) };
    if (offer.quality !== quality) {
      if (['valid', 'incomplete', 'invalid', 'ignored'].includes(offer.quality)) {
        counts[offer.quality] = Math.max(0, (Number(counts[offer.quality]) || 0) - 1);
      }
      counts[quality] = (Number(counts[quality]) || 0) + 1;
    }
    counts.duplicateRows = (Number(counts.duplicateRows) || 0) + comparableGroup.length;
    if (gainsConflict) counts.conflictCodes = (Number(counts.conflictCodes) || 0) + 1;
    await jobs.update(job.id, { counts, updatedAt: nowIso() });
    return { ...offer, barcode: corrected, barcodeState: 'valid', issues: correctedIssues,
      conflictState: hasConflict ? 'unresolved' : 'none', quality };
  });
};

const queryPublishedOfferPage = async (handle, collection, page, pageSize) => {
  handle.assertCurrent();
  const size = Math.min(100, Math.max(1, pageSize));
  const wantedStart = Math.max(0, page) * size;
  const matching = [];
  let visibleIndex = 0;
  let offset = 0;
  while (matching.length <= size) {
    const chunk = await collection.offset(offset).limit(250).toArray();
    if (!chunk.length) break;
    const listIds = [...new Set(chunk.map((offer) => offer.listId))];
    const listRows = await table('lists').bulkGet(listIds);
    const listsById = new Map(listRows.filter(Boolean).map((list) => [list.id, list]));
    handle.assertCurrent();
    for (const offer of chunk) {
      const list = listsById.get(offer.listId);
      if (list?.status !== 'published') continue;
      if (visibleIndex >= wantedStart && matching.length <= size) matching.push({ offer, list });
      visibleIndex += 1;
      if (matching.length > size) break;
    }
    offset += chunk.length;
    if (matching.length > size || chunk.length < 250) break;
  }
  handle.assertCurrent();
  return { rows: matching.slice(0, size), page: Math.max(0, page), pageSize: size,
    hasNextPage: matching.length > size };
};

export const querySupplierOffersByBarcode = async (handle, barcode, { page = 0, pageSize = 50 } = {}) => {
  handle.assertCurrent();
  const exact = typeof barcode === 'string' ? barcode.trim() : '';
  if (!/^\d+$/.test(exact)) return { rows: [], page, pageSize, hasNextPage: false };
  return queryPublishedOfferPage(handle, table('offers').where('barcode').equals(exact), page, pageSize);
};

export const searchSupplierOffersByName = async (handle, query, { page = 0, pageSize = 50 } = {}) => {
  handle.assertCurrent();
  const normalized = supplierNameKey(query);
  if (normalized.length < 2) return { rows: [], page, pageSize, hasNextPage: false };
  return queryPublishedOfferPage(handle, table('offers').where('normalizedName').startsWith(normalized), page, pageSize);
};

export const archiveSupplierList = async (handle, listId) => withTransaction(handle, 'rw', ['lists'], async ({ lists }) => {
  const list = await lists.get(listId);
  if (!list || list.status !== 'published') throw supplierError('SUPPLIER_LIST_NOT_FOUND');
  const archived = { ...list, status: 'archived', archivedAt: nowIso(), updatedAt: nowIso() };
  await lists.put(archived);
  return archived;
});

export const countSupplierListOffers = async (handle, listId) => {
  handle.assertCurrent();
  const count = await table('offers').where('listId').equals(listId).count();
  handle.assertCurrent();
  return count;
};
