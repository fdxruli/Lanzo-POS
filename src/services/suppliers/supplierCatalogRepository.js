import Dexie from 'dexie';
import { sha256 } from '@noble/hashes/sha2.js';
import { db, STORES } from '../db/dexie';
import { bindActorTransaction } from '../auth/bindActorTransaction';
import storageManager from '../storageManager';
import { useAppStore } from '../../store/useAppStore';
import { createSupplierEvidenceWorkerClient } from './supplierEvidenceWorkerClient';
import { supplierNameKey, normalizeSupplierName, dateRangesOverlap, SUPPLIER_IMPORT_LIMITS,
  classifySupplierOffers, getSupplierListValidityStatus, validateCalendarDateKey } from './supplierImportRules';
import { getBusinessDateKey, isValidTimeZone } from '../../utils/businessTime';

const LEASED_JOB_STATUSES = Object.freeze(['reading', 'analyzing', 'staging', 'publishing']);
const LEASE_MS = 45_000;
const FINAL_PUBLICATION_LEASE_MS = 120_000;

const TABLES = Object.freeze({
  suppliers: STORES.SUPPLIERS,
  lists: STORES.SUPPLIER_PRICE_LISTS,
  offers: STORES.SUPPLIER_PRICE_OFFERS,
  jobs: STORES.SUPPLIER_IMPORT_JOBS
});

const supplierError = (code, message = code) => Object.assign(new Error(message), { code });
const nowIso = () => new Date().toISOString();
const uuid = () => globalThis.crypto?.randomUUID?.() || `supplier-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const operationRuntimeId = uuid();
const cleanName = (value, max = 120) => normalizeSupplierName(value).slice(0, max);

const supplierCatalogListeners = new Set();
let supplierCatalogChannel;
const getSupplierCatalogChannel = () => {
  if (supplierCatalogChannel !== undefined) return supplierCatalogChannel;
  supplierCatalogChannel = typeof BroadcastChannel === 'undefined'
    ? null : new BroadcastChannel('lanzo-supplier-catalog-invalidations-v1');
  if (supplierCatalogChannel) supplierCatalogChannel.addEventListener('message', (event) => {
    if (event.data?.type !== 'supplier-catalog-changed') return;
    for (const listener of supplierCatalogListeners) listener(event.data);
  });
  return supplierCatalogChannel;
};

export const subscribeSupplierCatalogChanges = (handle, callback) => {
  const context = handle.assertCurrent();
  if (typeof callback !== 'function') throw new TypeError('A supplier catalog change callback is required.');
  const listener = (change) => {
    if (change.tenantOpaqueId !== context.tenant.opaqueId
      || change.tenantDatabaseName !== context.tenant.databaseName) return;
    try { handle.assertCurrent(); } catch { return; }
    callback(change);
  };
  supplierCatalogListeners.add(listener);
  getSupplierCatalogChannel();
  return () => {
    supplierCatalogListeners.delete(listener);
    if (!supplierCatalogListeners.size && supplierCatalogChannel) {
      supplierCatalogChannel.close();
      supplierCatalogChannel = undefined;
    }
  };
};

const notifySupplierCatalogChange = (context, change) => {
  const payload = {
    type: 'supplier-catalog-changed',
    tenantOpaqueId: context.tenant.opaqueId,
    tenantDatabaseName: context.tenant.databaseName,
    supplierId: change.supplierId,
    listId: change.listId || null,
    replacedListId: change.replacedListId || null,
    changeType: change.changeType,
    revision: uuid()
  };
  for (const listener of supplierCatalogListeners) listener(payload);
  getSupplierCatalogChannel()?.postMessage(payload);
};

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
  && job?.actorGeneration === context.generation
  && job?.actorKey === context.actorKey
  && job?.actorSessionId === context.sessionId
  && job?.actorDeviceRef === context.deviceRef
  && job?.operationRuntimeId === operationRuntimeId;

const digest = async (value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const stableJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};

const stableDigest = (value) => {
  const hasher = sha256.create();
  hasher.update(new TextEncoder().encode(stableJson(value)));
  return Array.from(hasher.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const digestEvidenceBatchOnMainThread = (records) => {
  const hasher = sha256.create();
  hasher.update(new TextEncoder().encode(JSON.stringify(records)));
  return Array.from(hasher.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const confirmedListCurrency = (list) => {
  if (Object.prototype.hasOwnProperty.call(list || {}, 'currency')) return list.currency;
  try { return JSON.parse(list?.mappingSignature || '{}')?.currency || null; }
  catch { return null; }
};

const overlapEvidenceRecord = (list) => ({
  id: list.id,
  supplierId: list.supplierId,
  version: list.version,
  status: list.status,
  currency: confirmedListCurrency(list),
  validFrom: list.validFrom || null,
  validTo: list.validTo || null,
  validityConfirmed: list.validityConfirmed === true,
  businessTimeZone: list.businessTimeZone || '',
  fingerprint: list.fingerprint || null,
  fileHash: list.fileHash || null
});

const publicationEvidenceDigest = ({ context, job, list, supplier, inspected, overlapping }) => stableDigest({
  contract: 'supplier-publication-review-v1',
  authority: {
    tenantOpaqueId: context.tenant.opaqueId,
    tenantDatabaseName: context.tenant.databaseName,
    tenantGeneration: context.tenant.generation,
    actorKey: context.actorKey,
    actorGeneration: context.generation,
    actorSessionId: context.sessionId,
    actorDeviceRef: context.deviceRef
  },
  supplier: {
    id: supplier.id,
    name: supplier.name,
    nameKey: supplier.nameKey,
    status: supplier.status,
    createdAt: supplier.createdAt || null
  },
  list: {
    id: list.id,
    supplierId: list.supplierId,
    version: list.version,
    status: list.status,
    createdByActorKey: list.createdByActorKey,
    fileHash: list.fileHash,
    fingerprint: list.fingerprint,
    currency: confirmedListCurrency(list),
    validFrom: list.validFrom || null,
    validTo: list.validTo || null,
    validityConfirmed: list.validityConfirmed === true,
    businessTimeZone: list.businessTimeZone || '',
    mappingSignature: list.mappingSignature || null,
    sourceRowCount: list.sourceRowCount,
    sourceStartRow: list.sourceStartRow,
    rowCount: list.rowCount,
    offerCount: list.offerCount,
    counts: list.counts,
    usable: list.usable,
    availabilityBasis: list.availabilityBasis,
    usableOfferCount: list.usableOfferCount,
    evidenceRevision: list.evidenceRevision
  },
  job: {
    id: job.id,
    listId: job.listId,
    supplierId: job.supplierId,
    fileHash: job.fileHash,
    headerRow: job.headerRow,
    totalRows: job.totalRows,
    processedRows: job.processedRows,
    counts: job.counts,
    preparedEvidenceDigest: job.preparedEvidenceDigest,
    evidenceRevision: job.evidenceRevision
  },
  offerEvidenceDigest: inspected.evidenceDigest,
  offerRows: inspected.rowsSeen,
  overlaps: overlapping.map(overlapEvidenceRecord).sort((left, right) => left.id.localeCompare(right.id))
});

const readSupplierOverlaps = async (lists, list) => {
  const overlapping = [];
  await lists.where('[supplierId+status]').equals([list.supplierId, 'published']).each((candidate) => {
    if (candidate.id !== list.id && dateRangesOverlap(list, candidate)) overlapping.push(candidate);
  });
  return overlapping;
};

const offerEvidenceRecord = (offer) => ({
  id: offer.id,
  importJobId: offer.importJobId,
  listId: offer.listId,
  rowNumber: offer.rowNumber,
  sourceRow: offer.sourceRow,
  barcode: offer.barcode,
  barcodeState: offer.barcodeState,
  description: offer.description,
  normalizedName: offer.normalizedName,
  presentation: offer.presentation,
  listPrice: offer.listPrice,
  finalPrice: offer.finalPrice,
  currency: offer.currency,
  promotion: offer.promotion,
  promotionPeriod: offer.promotionPeriod,
  promotionValidFrom: offer.promotionValidFrom,
  promotionValidTo: offer.promotionValidTo,
  promotionValidityState: offer.promotionValidityState,
  fieldStates: offer.fieldStates,
  fieldEvidence: offer.fieldEvidence,
  issues: offer.issues,
  quality: offer.quality,
  conflictState: offer.conflictState
});

const sameCounts = (left, right) => Object.keys(emptyCounts()).every((key) => (
  Number(left?.[key] || 0) === Number(right?.[key] || 0)
));

const inspectOfferRow = (offer, { jobId, listId, headerRow, rowsSeen, counts, barcodeGroups }) => {
  const expectedRowNumber = Number(headerRow) + rowsSeen + 1;
  if (offer?.listId !== listId || offer.importJobId !== jobId
    || offer.id !== `${listId}:${expectedRowNumber}`
    || offer.rowNumber !== expectedRowNumber || offer.sourceRow !== expectedRowNumber
    || !['valid', 'incomplete', 'invalid', 'ignored'].includes(offer.quality)) {
    throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
  }
  counts.total += 1;
  counts[offer.quality] += 1;
  if (offer.barcodeState === 'valid') {
    if (typeof offer.barcode !== 'string' || !/^\d{1,64}$/.test(offer.barcode)) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    let group = barcodeGroups.get(offer.barcode);
    if (!group) {
      group = { count: 0, signatures: new Set(), unresolved: 0 };
      barcodeGroups.set(offer.barcode, group);
    }
    group.count += 1;
    group.signatures.add(offerConflictSignature(offer));
    if (offer.conflictState === 'unresolved') group.unresolved += 1;
  } else if (offer.barcode && offer.barcodeState !== 'valid') {
    if (!['unknown', 'absent', 'invalid'].includes(offer.barcodeState)) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
  }
};

const finishOfferInspection = ({ counts, barcodeGroups, rowsSeen, expectedRows, evidenceDigest = null }) => {
  if (rowsSeen !== expectedRows) throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
  for (const group of barcodeGroups.values()) {
    if (group.count > 1) counts.duplicateRows += group.count - 1;
    const conflicted = group.signatures.size > 1;
    if (conflicted) counts.conflictCodes += 1;
    if ((conflicted && group.unresolved !== group.count) || (!conflicted && group.unresolved > 0)) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
  }
  return { counts, evidenceDigest, rowsSeen };
};

const availability = count => ({ usableOfferCount: count, usable: count > 0, availabilityBasis: 'structural' });
const matchesAvailability = (list, inspected) => list.availabilityBasis === 'structural'
  && list.usableOfferCount === inspected.usableOfferCount
  && list.usable === inspected.usable;

/** Worker-hash bounded pages through this list's ordered index, yielding between reads. */
const inspectStagedOffers = async (offers, { id: jobId, listId, headerRow, totalRows }, {
  assertCurrent, list
} = {}) => {
  const today = isValidTimeZone(list.businessTimeZone) ? getBusinessDateKey(new Date(), list.businessTimeZone) : null;
  const classify = classifySupplierOffers({
    list: { ...list, status: 'published', usable: true }, today, timeZone: list.businessTimeZone
  });
  let currentlyAvailable = false;
  let usableOfferCount = 0;
  const expectedRows = Number(totalRows) - Number(headerRow);
  if (!Number.isInteger(expectedRows) || expectedRows < 1 || expectedRows > SUPPLIER_IMPORT_LIMITS.maxRows) {
    throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
  }
  const counts = emptyCounts();
  const barcodeGroups = new Map();
  const hasher = sha256.create();
  const encoder = new TextEncoder();
  // Count on the simple index also covers invalid row keys and ties at a page boundary.
  if (await offers.where('listId').equals(listId).count() !== expectedRows) {
    throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
  }
  const evidenceBatchSize = 100;
  const evidenceWorker = typeof Worker === 'function' ? createSupplierEvidenceWorkerClient() : null;
  if (!evidenceWorker && typeof window !== 'undefined') throw supplierError('SUPPLIER_EVIDENCE_WORKER_UNAVAILABLE');
  let rowsSeen = 0;
  let lower = [listId, Dexie.minKey];
  let includeLower = true;
  // Overlap one Worker request with the next real index read. Only spin Dexie
  // when hashing outlasts that read. Always consume the final digest before activation.
  let pending;
  let records = [];

  try {
    while (true) {
      assertCurrent();
      const page = await offers.where('[listId+rowNumber]')
        .between(lower, [listId, Dexie.maxKey], includeLower, true)
        .limit(evidenceBatchSize).toArray();
      // Yield on real reads but preserve the original 100-row digest boundaries.
      if (pending && (!page.length || pending.done || records.length + page.length >= evidenceBatchSize
        || rowsSeen + page.length >= expectedRows)) {
        if (!pending.done) await Dexie.waitFor(pending.promise);
        if (pending.error) throw pending.error;
        hasher.update(encoder.encode(pending.line));
        pending = null;
        assertCurrent();
      }
      if (!page.length) break;
      for (const offer of page) {
        inspectOfferRow(offer, { jobId, listId, headerRow, rowsSeen, counts, barcodeGroups });
        const state = classify(offer);
        if (state !== 'incomplete') usableOfferCount += 1;
        if (state === 'available') currentlyAvailable = true;
        rowsSeen += 1;
        records.push(offerEvidenceRecord(offer));
      }
      const batchEndRow = page[page.length - 1].rowNumber;
      lower = [listId, batchEndRow];
      includeLower = false;
      if (records.length < evidenceBatchSize && rowsSeen < expectedRows) continue;
      const batchStartRow = records[0].rowNumber;
      const line = value => `${batchStartRow}:${batchEndRow}:${value}\n`;
      if (evidenceWorker) {
        const task = { done: false };
        task.promise = evidenceWorker.hashBatch({ jobId, records }).then(
          value => { task.line = line(value); task.done = true; },
          error => { task.error = error; task.done = true; }
        );
        pending = task;
      } else hasher.update(encoder.encode(line(digestEvidenceBatchOnMainThread(records))));
      records = [];
    }
  } finally {
    evidenceWorker?.terminate();
  }
  const evidenceDigest = Array.from(hasher.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { ...finishOfferInspection({ counts, barcodeGroups, rowsSeen, expectedRows, evidenceDigest }),
    ...availability(usableOfferCount), today, currentlyAvailable };
};

const sanitizeMoney = (money) => {
  const allowed = ['valid', 'zero', 'absent', 'unknown', 'invalid'];
  let state = allowed.includes(money?.state) ? money.state : 'invalid';
  const amount = typeof money?.amount === 'string' && /^-?\d+(?:\.\d+)?$/.test(money.amount)
    ? money.amount : null;
  if (['valid', 'zero'].includes(state) && amount === null) state = 'invalid';
  return { state, amount: state === 'valid' || state === 'zero' ? amount : null,
    raw: typeof money?.raw === 'string' ? money.raw.slice(0, SUPPLIER_IMPORT_LIMITS.maxFieldLength) : null,
    ...(money?.currencyEvidence && typeof money.currencyEvidence === 'object' ? { currencyEvidence: {
      code: typeof money.currencyEvidence.code === 'string' ? money.currencyEvidence.code.slice(0, 3) : null,
      symbol: typeof money.currencyEvidence.symbol === 'string' ? money.currencyEvidence.symbol.slice(0, 2) : null,
      source: typeof money.currencyEvidence.source === 'string' ? money.currencyEvidence.source.slice(0, 20) : 'source',
      ...(Array.isArray(money.currencyEvidence.codes) ? { codes: money.currencyEvidence.codes
        .filter((code) => typeof code === 'string').slice(0, 4).map((code) => code.slice(0, 3)) } : {}),
      ...(money.currencyEvidence.contradictory === true ? { contradictory: true } : {})
    } } : {}),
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
    'promotion', 'promotionPeriod', 'promotionValidFrom', 'promotionValidTo'];
  const states = ['valid', 'zero', 'absent', 'unknown', 'invalid', 'present', 'review', 'contradictory', 'not_applicable'];
  return Object.fromEntries(fields.map((field) => [field,
    states.includes(value?.[field]) ? value[field] : 'unknown']));
};

const sanitizeOffer = (row, listId, importJobId) => {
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
    importJobId,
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
    promotionPeriod: typeof row.promotionPeriod === 'string' ? row.promotionPeriod.slice(0, 300) : '',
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
  const context = handle.assertCurrent();
  const ids = await withTransaction(handle, 'r', ['offers', 'jobs'], async ({ offers, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || job.status !== 'staging'
      || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.conflictsPending || 0) < 1) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    return offers.where('[listId+barcode]').equals([listId, barcode])
      .filter((offer) => offer.barcodeState === 'valid').primaryKeys();
  });
  if (!ids.length) throw supplierError('SUPPLIER_BATCH_CONFLICTS_INVALID');
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batchIds = ids.slice(offset, offset + 200);
    await withTransaction(handle, 'rw', ['offers', 'jobs'], async ({ offers, jobs }) => {
      const job = await jobs.get(jobId);
      if (!job || !jobMatchesCurrentContext(job, context) || job.status !== 'staging'
        || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.conflictsPending || 0) < 1) {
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
  await withTransaction(handle, 'rw', ['jobs'], async ({ jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || job.status !== 'staging'
      || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.conflictsPending || 0) < 1) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    await jobs.update(jobId, { conflictsPending: Number(job.conflictsPending) - 1,
      conflictsProcessed: Number(job.conflictsProcessed || 0) + 1, leaseExpiresAt: Date.now() + LEASE_MS, updatedAt: nowIso() });
  });
};

const emptyCounts = () => ({ total: 0, valid: 0, incomplete: 0, invalid: 0, ignored: 0,
  duplicateRows: 0, conflictCodes: 0 });

const tenantJobsByStatuses = async (jobs, context, statuses) => {
  const result = [];
  for (const status of statuses) {
    const rows = await jobs.where('[tenantOpaqueId+tenantDatabaseName+status+leaseExpiresAt]')
      .between([context.tenant.opaqueId, context.tenant.databaseName, status, Dexie.minKey],
        [context.tenant.opaqueId, context.tenant.databaseName, status, Dexie.maxKey]).limit(30).toArray();
    result.push(...rows);
  }
  return result;
};

const findTenantJobByStatus = (jobs, context, status, { activeLeaseOnly = false } = {}) => {
  const floor = activeLeaseOnly ? Date.now() : Dexie.minKey;
  return jobs.where('[tenantOpaqueId+tenantDatabaseName+status+leaseExpiresAt]')
    .between([context.tenant.opaqueId, context.tenant.databaseName, status, floor],
      [context.tenant.opaqueId, context.tenant.databaseName, status, Dexie.maxKey],
      !activeLeaseOnly, true).first();
};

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

export const listSuppliers = async (handle, { offset = 0, limit = 30, includeArchived = false, status = null } = {}) => {
  handle.assertCurrent();
  const suppliers = table('suppliers');
  const query = status === 'active' || status === 'archived'
    ? suppliers.where('status').equals(status)
    : includeArchived ? suppliers.orderBy('nameKey') : suppliers.where('status').equals('active');
  const result = await query.offset(Math.max(0, offset)).limit(Math.min(100, Math.max(1, limit))).toArray();
  handle.assertCurrent();
  return result;
};

export const getSupplierById = async (handle, supplierId) => {
  handle.assertCurrent();
  const supplier = await table('suppliers').get(supplierId);
  handle.assertCurrent();
  return supplier || null;
};

export const createSupplier = async (handle, name) => {
  const context = handle.assertCurrent();
  const clean = cleanName(name);
  if (clean.length < 2) throw supplierError('SUPPLIER_NAME_REQUIRED', 'Escribe un nombre de proveedor de al menos dos caracteres.');
  const at = nowIso();
  const supplier = { id: `sup-${uuid()}`, name: clean, nameKey: supplierNameKey(clean), status: 'active',
    createdAt: at, updatedAt: at, importTemplate: null };
  await withTransaction(handle, 'rw', ['suppliers'], async ({ suppliers }) => suppliers.add(supplier));
  notifySupplierCatalogChange(context, { changeType: 'supplier-created', supplierId: supplier.id });
  return supplier;
};

export const setSupplierStatus = async (handle, supplierId, status) => {
  const context = handle.assertCurrent();
  if (!['active', 'archived'].includes(status)) throw supplierError('SUPPLIER_STATUS_INVALID');
  const updated = await withTransaction(handle, 'rw', ['suppliers'], async ({ suppliers }) => {
    const supplier = await suppliers.get(supplierId);
    if (!supplier) throw supplierError('SUPPLIER_NOT_FOUND');
    await suppliers.update(supplierId, { status, updatedAt: nowIso() });
    return { ...supplier, status, updatedAt: nowIso() };
  });
  notifySupplierCatalogChange(context, { changeType: 'supplier-status', supplierId });
  return updated;
};

// R1.4 stored the import-day decision. Derive a read-only projection for
// legacy publications without rewriting their signed evidence.
const projectSupplierList = async (handle, list) => {
  if (!list || list.status !== 'published' || list.availabilityBasis === 'structural'
    || !list.counts?.valid) return list;
  const classify = classifySupplierOffers({ list, today: null, timeZone: list.businessTimeZone });
  let lower = Dexie.minKey;
  let count = 0;
  while (true) {
    handle.assertCurrent();
    const rows = await table('offers').where('[listId+rowNumber]')
      .between([list.id, lower], [list.id, Dexie.maxKey], false, true).limit(100).toArray();
    handle.assertCurrent();
    for (const row of rows) if (classify(row) !== 'incomplete') count++;
    if (rows.length < 100) break;
    lower = rows.at(-1).rowNumber;
  }
  return { ...list, ...availability(count) };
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
  const visible = resultSets.flat().sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt)))
    .slice(pageOffset, pageOffset + pageSize);
  const projected = [];
  for (const list of visible) projected.push(await projectSupplierList(handle, list));
  handle.assertCurrent();
  return projected;
};

const compareSupplierListsNewestFirst = (left, right) => {
  const leftDate = String(left.importedAt || '');
  const rightDate = String(right.importedAt || '');
  if (leftDate !== rightDate) return leftDate > rightDate ? -1 : 1;
  const leftId = String(left.id || '');
  const rightId = String(right.id || '');
  return leftId === rightId ? 0 : leftId > rightId ? -1 : 1;
};

const validSupplierListPosition = (position) => position && typeof position.importedAt === 'string'
  && typeof position.id === 'string';

const readSupplierListWindow = async (lists, supplierId, status, position, count) => {
  const index = lists.where('[supplierId+status+importedAt]');
  if (!position) {
    return index.between([supplierId, status, Dexie.minKey], [supplierId, status, Dexie.maxKey], true, true)
      .reverse().limit(count).toArray();
  }
  // Resume at the tied timestamp and continue below it. The stable primary key
  // breaks timestamp ties without rereading all previously returned versions.
  const [tied, older] = await Promise.all([
    index.equals([supplierId, status, position.importedAt]).reverse()
      .filter((list) => String(list.id) < position.id).limit(count).toArray(),
    index.between([supplierId, status, Dexie.minKey], [supplierId, status, position.importedAt], true, false)
      .reverse().limit(count).toArray()
  ]);
  return [...tied, ...older].sort(compareSupplierListsNewestFirst).slice(0, count);
};

export const getSupplierListPage = async (handle, supplierId, { cursor = null, limit = 20 } = {}) => {
  handle.assertCurrent();
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 20));
  if (cursor && (cursor.supplierId !== supplierId
    || (cursor.published && !validSupplierListPosition(cursor.published))
    || (cursor.archived && !validSupplierListPosition(cursor.archived)))) {
    throw supplierError('SUPPLIER_LIST_CURSOR_INVALID');
  }
  const lists = table('lists');
  const [published, archived] = await Promise.all(['published', 'archived'].map((status) => (
    readSupplierListWindow(lists, supplierId, status, cursor?.[status] || null, pageSize + 1)
  )));
  handle.assertCurrent();
  const ordered = [...published, ...archived].sort(compareSupplierListsNewestFirst);
  const pageRows = ordered.slice(0, pageSize);
  const hasMore = ordered.length > pageSize;
  const nextPositions = { supplierId, published: cursor?.published || null, archived: cursor?.archived || null };
  for (const status of ['published', 'archived']) {
    const lastConsumed = pageRows.filter((list) => list.status === status).at(-1);
    if (lastConsumed) nextPositions[status] = { importedAt: lastConsumed.importedAt, id: lastConsumed.id };
  }
  const projected = [];
  for (const list of pageRows) projected.push(await projectSupplierList(handle, list));
  handle.assertCurrent();
  return { lists: projected, hasMore, nextCursor: hasMore ? nextPositions : null };
};

/** Small metadata-only snapshot for local expiry reminders. Offers are never read. */
export const getSupplierPublishedListSummary = async (handle) => {
  const context = handle.assertCurrent();
  return withTransaction(handle, 'r', ['suppliers', 'lists'], async ({ suppliers, lists }) => {
    const activeSuppliers = await suppliers.where('status').equals('active').toArray();
    const activeById = new Map(activeSuppliers.map((supplier) => [supplier.id, supplier]));
    const published = await lists.where('status').equals('published').toArray();
    handle.assertCurrent();
    return published.flatMap((list) => {
      const supplier = activeById.get(list.supplierId);
      if (!supplier
        || (list.tenantOpaqueId && list.tenantOpaqueId !== context.tenant.opaqueId)
        || (list.tenantDatabaseName && list.tenantDatabaseName !== context.tenant.databaseName)) return [];
      return [{ ...list, supplierName: supplier.name }];
    });
  });
};

export const getSupplierReadyImport = async (handle, jobId) => {
  const context = handle.assertCurrent();
  const ready = await withTransaction(handle, 'r', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || job.status !== 'ready' || Number(job.leaseExpiresAt) <= Date.now()
      || !jobMatchesCurrentContext(job, context)) return null;
    const list = await lists.get(job.listId);
    return list?.status === 'staging' ? { job, list } : null;
  });
  handle.assertCurrent();
  return ready;
};

export const getSupplierImportJobs = async (handle, { limit = 10 } = {}) => {
  const context = handle.assertCurrent();
  const jobs = await table('jobs').where('[tenantOpaqueId+tenantDatabaseName+updatedAt]')
    .between([context.tenant.opaqueId, context.tenant.databaseName, Dexie.minKey],
      [context.tenant.opaqueId, context.tenant.databaseName, Dexie.maxKey])
    .reverse().limit(Math.min(30, Math.max(1, limit))).toArray();
  handle.assertCurrent();
  return jobs;
};

export const recoverStaleSupplierImports = async (handle) => {
  const context = handle.assertCurrent();
  const staleIds = await withTransaction(handle, 'rw', ['jobs'], async ({ jobs }) => {
    const candidates = await tenantJobsByStatuses(jobs, context, ['staging', 'cancelling', 'interrupted', 'failed']);
    const cleanup = [];
    const at = nowIso();
    for (const job of candidates) {
      if (job.status === 'staging') {
        if (Number(job.leaseExpiresAt) > Date.now()) continue;
        await jobs.update(job.id, { status: 'interrupted', phase: 'recovery_required',
          leaseExpiresAt: 0, recoveryEligibleAt: at, updatedAt: at });
        cleanup.push(job.id);
      } else if (job.status === 'cancelling') {
        cleanup.push(job.id);
      } else if (['interrupted', 'failed'].includes(job.status)
        && Date.parse(job.updatedAt || '') <= Date.now() - LEASE_MS) {
        cleanup.push(job.id);
      }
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
    const alwaysActive = await Promise.all(['ready', 'cancelling'].map((status) => (
      findTenantJobByStatus(jobs, context, status)
    )));
    let active = alwaysActive.find(Boolean);
    if (!active) {
      for (const status of LEASED_JOB_STATUSES) {
        active = await findTenantJobByStatus(jobs, context, status, { activeLeaseOnly: true });
        if (active) break;
      }
    }
    if (active) {
      throw supplierError('SUPPLIER_IMPORT_ALREADY_ACTIVE', 'Ya hay una importación activa en este negocio. Termínala o limpia una preparación abandonada antes de iniciar otra.');
    }
    const version = (await lists.where('supplierId').equals(supplierId).count()) + 1;
    const businessProfileTimezone = currentBusinessTimezone(useAppStore.getState());
    if (businessProfileTimezone !== businessTimeZone) throw supplierError('SUPPLIER_CONTEXT_STALE');
    const list = {
      id: listId, supplierId, version, status: 'staging', usable: false,
      filename: cleanFilename(analysis.fileName), format: analysis.format,
      fileHash: analysis.fileHash, fingerprint, businessTimeZone, currency,
      validFrom, validTo, validityConfirmed: validityConfirmed === true && Boolean(validFrom || validTo),
      importedAt, sourceRowCount: analysis.rowCount, sourceStartRow: headerRow + 1,
      rowCount: 0, offerCount: 0,
      counts: null, source: 'local_file', mappingSignature,
      createdByActorKey: context.actorKey,
      updatedAt: importedAt
    };
    const job = {
      id: jobId, status: 'staging', phase: 'preparing', progress: 0,
      supplierId, listId, headerRow, totalRows: analysis.rowCount,
      nextOffset: 0, processedRows: 0, counts: emptyCounts(), leaseOwner,
      conflictsPending: 0, conflictsProcessed: 0,
      leaseExpiresAt: Date.now() + LEASE_MS,
      tenantOpaqueId: context.tenant.opaqueId,
      tenantDatabaseName: context.tenant.databaseName,
      tenantGeneration: context.tenant.generation,
      actorGeneration: context.generation,
      actorKey: context.actorKey, actorSessionId: context.sessionId,
      actorDeviceRef: context.deviceRef, operationRuntimeId,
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
  jobId, leaseOwner, rows, offset, nextOffset, totalRows, summary = null, conflictBarcodes = []
}) => {
  if (!Array.isArray(rows) || rows.length > 250 || !Number.isInteger(offset) || offset < 0
    || !Number.isInteger(nextOffset) || nextOffset < 1) {
    throw supplierError('SUPPLIER_BATCH_INVALID');
  }
  if (!Array.isArray(conflictBarcodes) || conflictBarcodes.length > rows.length
    || conflictBarcodes.some((barcode) => typeof barcode !== 'string'
    || !/^\d{1,64}$/.test(barcode))) throw supplierError('SUPPLIER_BATCH_CONFLICTS_INVALID');
  const uniqueConflictBarcodes = [...new Set(conflictBarcodes)];
  const context = handle.assertCurrent();
  const result = await withTransaction(handle, 'rw', ['offers', 'jobs'], async ({ offers, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || job.status !== 'staging'
      || job.leaseOwner !== leaseOwner || job.cancelRequested
      || Number(job.leaseExpiresAt) <= Date.now() || Number(job.nextOffset) !== offset
      || Number(nextOffset) > Number(job.totalRows) || Number(totalRows) !== Number(job.totalRows)) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const start = Math.max(offset, Number(job.headerRow));
    if (!Number.isInteger(start) || nextOffset < start || nextOffset - start !== rows.length) {
      throw supplierError('SUPPLIER_BATCH_ORDER_INVALID');
    }
    // Keep validation and structured cloning in the same small IDB turn.
    const records = [];
    for (let i = 0; i < rows.length; i += 25) {
      handle.assertCurrent();
      const part = rows.slice(i, i + 25).map(row => sanitizeOffer(row, job.listId, job.id));
      if (part.some((record, index) => record.rowNumber !== start + i + index + 1)) {
        throw supplierError('SUPPLIER_BATCH_ORDER_INVALID');
      }
      records.push(...part);
      await offers.bulkAdd(part);
    }
    if (uniqueConflictBarcodes.some((barcode) => !records.some((record) => record.barcode === barcode
      && record.barcodeState === 'valid'))) throw supplierError('SUPPLIER_BATCH_CONFLICTS_INVALID');
    if (job.leaseExpiresAt <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    const at = nowIso();
    const counts = { ...emptyCounts(), ...(job.counts || {}) };
    counts.total = (Number(counts.total) || 0) + records.length;
    for (const record of records) counts[record.quality] = (Number(counts[record.quality]) || 0) + 1;
    const summaryKeys = ['total', 'valid', 'incomplete', 'invalid', 'ignored', 'duplicateRows', 'conflictCodes'];
    if (!summary || typeof summary !== 'object'
      || summaryKeys.some((key) => !Number.isSafeInteger(summary[key]) || summary[key] < 0)
      || summary.total !== counts.total
      || ['valid', 'incomplete', 'invalid', 'ignored'].some((key) => summary[key] !== counts[key])
      || summary.valid + summary.incomplete + summary.invalid + summary.ignored !== summary.total
      || summary.duplicateRows < Number(job.counts?.duplicateRows || 0)
      || summary.conflictCodes < Number(job.counts?.conflictCodes || 0)
      || summary.conflictCodes < Number(job.conflictsProcessed || 0) + uniqueConflictBarcodes.length) {
      throw supplierError('SUPPLIER_BATCH_SUMMARY_INVALID');
    }
    counts.duplicateRows = summary.duplicateRows;
    counts.conflictCodes = summary.conflictCodes;
    await jobs.update(jobId, {
      nextOffset: Number(nextOffset), processedRows: counts.total,
      counts,
      conflictsPending: (Number(job.conflictsPending) || 0) + uniqueConflictBarcodes.length,
      progress: Math.min(99, Math.round((Number(nextOffset) / Math.max(1, totalRows)) * 100)),
      phase: 'staging', leaseExpiresAt: Date.now() + LEASE_MS, updatedAt: at
    });
    return { listId: job.listId, processedRows: counts.total,
      progress: Math.min(99, Math.round((Number(nextOffset) / Math.max(1, totalRows)) * 100)) };
  });
  for (const barcode of uniqueConflictBarcodes) {
    await markConflictGroup(handle, result.listId, barcode, { jobId, leaseOwner });
  }
  return result;
};

export const finishSupplierImportStaging = async (handle, { jobId, leaseOwner }) => {
  const context = handle.assertCurrent();
  const preflightJob = await table('jobs').get(jobId);
  handle.assertCurrent();
  if (!preflightJob || !jobMatchesCurrentContext(preflightJob, context)
    || preflightJob.leaseOwner !== leaseOwner || preflightJob.cancelRequested
    || Number(preflightJob.leaseExpiresAt) <= Date.now()) {
    throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
  }
  // Staging has already committed every row before nextOffset reaches totalRows.
  // Read and hash that immutable READY candidate without taking a write lock on
  // offers, then commit only the small list/job review snapshot atomically.
  const inspectedSnapshot = await withTransaction(handle, 'r', ['lists', 'jobs', 'offers', 'suppliers'], async ({ lists, jobs, offers, suppliers }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || !['staging', 'ready'].includes(job.status)
      || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.leaseExpiresAt) <= Date.now()) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const list = await lists.get(job.listId);
    if (!list || list.status !== 'staging' || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey || list.sourceRowCount !== job.totalRows
      || list.sourceStartRow !== Number(job.headerRow) + 1) throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    const inspected = await inspectStagedOffers(offers, job, { list, assertCurrent: () => handle.assertCurrent() });
    if (Number(job.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    const correctionPending = job.correctionPending === true;
    const readySnapshotMismatch = job.status === 'ready' && (!matchesAvailability(list, inspected) || !sameCounts(list.counts, inspected.counts)
      || Number(list.offerCount) !== inspected.rowsSeen || Number(list.rowCount) !== inspected.rowsSeen
      || job.preparedEvidenceDigest !== inspected.evidenceDigest
      || list.preparedEvidenceDigest !== inspected.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision));
    if (Number(job.conflictsPending || 0) !== 0
      || (!correctionPending && (!sameCounts(job.counts, inspected.counts)
        || inspected.counts.total !== Number(job.processedRows)
        || readySnapshotMismatch))
      || (!correctionPending && Number(job.conflictsProcessed || 0) !== inspected.counts.conflictCodes)) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    return { inspected, correctionPending };
  });
  const current = await withTransaction(handle, 'rw', ['lists', 'jobs', 'suppliers'], async ({ lists, jobs, suppliers }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || !['staging', 'ready'].includes(job.status)
      || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.leaseExpiresAt) <= Date.now()) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const list = await lists.get(job.listId);
    if (!list || list.status !== 'staging' || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey || list.sourceRowCount !== job.totalRows
      || list.sourceStartRow !== Number(job.headerRow) + 1) throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    if ((job.correctionPending === true) !== inspectedSnapshot.correctionPending) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    const { inspected, correctionPending } = inspectedSnapshot;
    if (Number(job.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    const readySnapshotMismatch = job.status === 'ready' && (!matchesAvailability(list, inspected) || !sameCounts(list.counts, inspected.counts)
      || Number(list.offerCount) !== inspected.rowsSeen || Number(list.rowCount) !== inspected.rowsSeen
      || job.preparedEvidenceDigest !== inspected.evidenceDigest
      || list.preparedEvidenceDigest !== inspected.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision));
    if (Number(job.conflictsPending || 0) !== 0
      || (!correctionPending && (!sameCounts(job.counts, inspected.counts)
        || inspected.counts.total !== Number(job.processedRows)
        || readySnapshotMismatch))
      || (!correctionPending && Number(job.conflictsProcessed || 0) !== inspected.counts.conflictCodes)) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    const counts = correctionPending ? inspected.counts : { ...emptyCounts(), ...(job.counts || {}) };
    const at = nowIso();
    const evidenceRevision = job.preparedEvidenceDigest === inspected.evidenceDigest
      ? Number(job.evidenceRevision || 1) : Number(job.evidenceRevision || 0) + 1;
    const evidence = { preparedEvidenceDigest: inspected.evidenceDigest, evidenceRevision };
    const leaseExpiresAt = Date.now() + LEASE_MS;
    await lists.update(job.listId, { rowCount: counts.total, offerCount: counts.total, counts,
      ...availability(inspected.usableOfferCount), ...evidence, updatedAt: at });
    await jobs.update(jobId, { status: 'ready', phase: 'review', progress: 100, processedRows: counts.total,
      counts, conflictsProcessed: counts.conflictCodes, correctionPending: false,
      ...evidence, leaseExpiresAt, updatedAt: at });
    // Review the READY snapshot before releasing the same transaction's locks.
    const readyJob = await jobs.get(jobId);
    const readyList = await lists.get(job.listId);
    const overlapping = await readSupplierOverlaps(lists, readyList);
    const evidenceDigest = publicationEvidenceDigest({ context, job: readyJob, list: readyList,
      supplier, inspected, overlapping });
    if (leaseExpiresAt <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    return { job: readyJob, list: readyList,
      review: { list: readyList, overlapping, evidenceDigest, evidenceRevision, leaseExpiresAt } };
  });
  handle.assertCurrent();
  return current;
};

export const getSupplierPublicationReview = async (handle, listId) => {
  const context = handle.assertCurrent();
  const preflightList = await table('lists').get(listId);
  const preflightJob = preflightList ? await table('jobs').where('listId').equals(listId).first() : null;
  handle.assertCurrent();
  if (!preflightList || preflightList.status !== 'staging' || preflightJob?.status !== 'ready'
    || !jobMatchesCurrentContext(preflightJob, context)
    || Number(preflightJob.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_LIST_NOT_STAGED');
  const inspectedSnapshot = await withTransaction(handle, 'r', ['lists', 'jobs', 'offers', 'suppliers'], async ({ lists, jobs, offers, suppliers }) => {
    const list = await lists.get(listId);
    const job = list ? await jobs.where('listId').equals(listId).first() : null;
    if (!list || list.status !== 'staging' || job?.status !== 'ready' || !jobMatchesCurrentContext(job, context)
      || Number(job.leaseExpiresAt) <= Date.now()
      || job.listId !== list.id || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey || list.sourceRowCount !== job.totalRows
      || list.sourceStartRow !== Number(job.headerRow) + 1 || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.processedRows) !== Number(job.totalRows) - Number(job.headerRow)) {
      throw supplierError('SUPPLIER_LIST_NOT_STAGED');
    }
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    const inspected = await inspectStagedOffers(offers, job, { list, assertCurrent: () => handle.assertCurrent() });
    if (Number(job.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    if (list.supplierId !== job.supplierId || list.createdByActorKey !== job.actorKey
      || Number(job.processedRows) !== inspected.rowsSeen
      || !sameCounts(job.counts, inspected.counts) || !sameCounts(list.counts, inspected.counts)
      || Number(list.offerCount) !== inspected.rowsSeen || Number(list.rowCount) !== inspected.rowsSeen) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    if (!job.preparedEvidenceDigest || job.preparedEvidenceDigest !== inspected.evidenceDigest
      || list.preparedEvidenceDigest !== inspected.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision)) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    return { inspected };
  });
  return withTransaction(handle, 'rw', ['lists', 'jobs', 'suppliers'], async ({ lists, jobs, suppliers }) => {
    let list = await lists.get(listId);
    const job = list ? await jobs.where('listId').equals(listId).first() : null;
    if (!list || list.status !== 'staging' || job?.status !== 'ready' || !jobMatchesCurrentContext(job, context)
      || Number(job.leaseExpiresAt) <= Date.now()
      || job.listId !== list.id || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey || list.sourceRowCount !== job.totalRows
      || list.sourceStartRow !== Number(job.headerRow) + 1 || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.processedRows) !== Number(job.totalRows) - Number(job.headerRow)) {
      throw supplierError('SUPPLIER_LIST_NOT_STAGED');
    }
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    const { inspected } = inspectedSnapshot;
    if (Number(job.processedRows) !== inspected.rowsSeen
      || !sameCounts(job.counts, inspected.counts) || !sameCounts(list.counts, inspected.counts)
      || Number(list.offerCount) !== inspected.rowsSeen || Number(list.rowCount) !== inspected.rowsSeen) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    if (!job.preparedEvidenceDigest || job.preparedEvidenceDigest !== inspected.evidenceDigest
      || list.preparedEvidenceDigest !== inspected.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision)) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    // A fresh review may follow a currency or date edit.
    if (!matchesAvailability(list, inspected)) {
      const derived = availability(inspected.usableOfferCount);
      await lists.update(listId, derived);
      list = { ...list, ...derived };
    }
    const overlapping = await readSupplierOverlaps(lists, list);
    const evidenceDigest = publicationEvidenceDigest({ context, job, list, supplier, inspected, overlapping });
    const currentContext = handle.assertCurrent();
    const currentJob = await jobs.get(job.id);
    if (!currentJob || !jobMatchesCurrentContext(currentJob, currentContext)
      || currentJob.status !== 'ready' || currentJob.leaseOwner !== job.leaseOwner || currentJob.cancelRequested
      || Number(currentJob.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    const leaseExpiresAt = Date.now() + LEASE_MS;
    await jobs.update(job.id, { leaseExpiresAt, updatedAt: nowIso() });
    const renewedJob = await jobs.get(job.id);
    if (!renewedJob || renewedJob.leaseOwner !== job.leaseOwner
      || Number(renewedJob.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    handle.assertCurrent();
    return { list, overlapping, evidenceDigest,
      evidenceRevision: job.evidenceRevision, leaseExpiresAt };
  });
};

export const publishSupplierList = async (handle, {
  listId, jobId, leaseOwner, keepSeparate = false, replaceListId = null, confirmation = false,
  confirmationEvidenceDigest = null
}) => {
  if (confirmation !== true) throw supplierError('SUPPLIER_PUBLICATION_CONFIRMATION_REQUIRED');
  const context = handle.assertCurrent();
  const preflightJob = await table('jobs').get(jobId);
  handle.assertCurrent();
  if (!preflightJob || preflightJob.listId !== listId || preflightJob.leaseOwner !== leaseOwner
    || preflightJob.status !== 'ready' || !jobMatchesCurrentContext(preflightJob, context)
    || preflightJob.cancelRequested) throw supplierError('SUPPLIER_LIST_NOT_READY');
  if (Number(preflightJob.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
  // Extend only an unexpired lease owned by this exact actor/runtime; publication
  // still aborts if this window ends.
  await renewSupplierImportLease(handle, { jobId, leaseOwner, leaseDurationMs: FINAL_PUBLICATION_LEASE_MS });
  handle.assertCurrent();
  // Hash and validate the prepared rows in a read-only transaction. A readwrite
  // transaction here would hold the offer store while hashing up to 20,000 rows,
  // blocking the separate POS/Proveedores readers. Ready-list writes invalidate
  // the stored digest/revision; the atomic commit below rechecks both markers.
  const inspected = await withTransaction(handle, 'r', ['lists', 'jobs', 'offers', 'suppliers'], async ({ lists, jobs, offers, suppliers }) => {
    const list = await lists.get(listId);
    const job = await jobs.get(jobId);
    if (!list || !job || !jobMatchesCurrentContext(job, context) || job.leaseOwner !== leaseOwner
      || job.listId !== listId || job.status !== 'ready'
      || list.status !== 'staging' || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey
      || list.sourceRowCount !== job.totalRows || list.sourceStartRow !== Number(job.headerRow) + 1
      || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.processedRows) !== Number(job.totalRows) - Number(job.headerRow)
      || Number(job.leaseExpiresAt) <= Date.now()
      || !Number.isSafeInteger(list.counts?.total) || list.counts.total < 1) {
      throw supplierError('SUPPLIER_LIST_NOT_READY');
    }
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    const snapshot = await inspectStagedOffers(offers, job, { list, assertCurrent: () => handle.assertCurrent() });
    if (Number(job.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    if (!sameCounts(job.counts, snapshot.counts) || !sameCounts(list.counts, snapshot.counts)
      || Number(job.processedRows) !== snapshot.rowsSeen
      || Number(list.offerCount) !== snapshot.rowsSeen || Number(list.rowCount) !== snapshot.rowsSeen) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    if (!matchesAvailability(list, snapshot) || !confirmationEvidenceDigest || job.preparedEvidenceDigest !== snapshot.evidenceDigest
      || list.preparedEvidenceDigest !== snapshot.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision)) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    return snapshot;
  });
  const published = await withTransaction(handle, 'rw', ['lists', 'jobs', 'suppliers'], async ({ lists, jobs, suppliers }) => {
    const list = await lists.get(listId);
    const job = await jobs.get(jobId);
    if (!list || !job || !jobMatchesCurrentContext(job, context) || job.leaseOwner !== leaseOwner
      || job.listId !== listId || job.status !== 'ready'
      || list.status !== 'staging' || list.supplierId !== job.supplierId
      || list.createdByActorKey !== job.actorKey
      || list.sourceRowCount !== job.totalRows || list.sourceStartRow !== Number(job.headerRow) + 1
      || Number(job.nextOffset) !== Number(job.totalRows)
      || Number(job.processedRows) !== Number(job.totalRows) - Number(job.headerRow)
      || Number(job.leaseExpiresAt) <= Date.now()
      || !Number.isSafeInteger(list.counts?.total) || list.counts.total < 1) {
      throw supplierError('SUPPLIER_LIST_NOT_READY');
    }
    const supplier = await suppliers.get(list.supplierId);
    if (supplier?.status !== 'active') throw supplierError('SUPPLIER_NOT_AVAILABLE');
    if (Number(job.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    if (!sameCounts(job.counts, inspected.counts) || !sameCounts(list.counts, inspected.counts)
      || Number(job.processedRows) !== inspected.rowsSeen
      || Number(list.offerCount) !== inspected.rowsSeen || Number(list.rowCount) !== inspected.rowsSeen) {
      throw supplierError('SUPPLIER_IMPORT_COUNTS_INVALID');
    }
    if (!matchesAvailability(list, inspected) || !confirmationEvidenceDigest || job.preparedEvidenceDigest !== inspected.evidenceDigest
      || list.preparedEvidenceDigest !== inspected.evidenceDigest
      || Number(list.evidenceRevision) !== Number(job.evidenceRevision)) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    const overlaps = await readSupplierOverlaps(lists, list);
    const reviewedDigest = publicationEvidenceDigest({ context, job, list, supplier, inspected, overlapping: overlaps });
    if (confirmationEvidenceDigest !== reviewedDigest) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    if (overlaps.length && !keepSeparate && !replaceListId) throw supplierError('SUPPLIER_OVERLAP_DECISION_REQUIRED');
    if (keepSeparate && replaceListId) throw supplierError('SUPPLIER_OVERLAP_DECISION_INVALID');
    if (replaceListId && !overlaps.some((candidate) => candidate.id === replaceListId)) {
      throw supplierError('SUPPLIER_REPLACEMENT_NOT_OVERLAPPING');
    }
    if (replaceListId) {
      if (!isValidTimeZone(list.businessTimeZone)) throw supplierError('SUPPLIER_BUSINESS_TIMEZONE_REQUIRED');
      const today = getBusinessDateKey(new Date(), list.businessTimeZone);
      if (!inspected.usable || today !== inspected.today) throw supplierError('SUPPLIER_REPLACEMENT_VALIDITY_NOT_CURRENT');
      const nextStatus = getSupplierListValidityStatus({ ...list, status: 'published' }, today, list.businessTimeZone);
      if (nextStatus === 'future') throw supplierError('SUPPLIER_FUTURE_LIST_CANNOT_REPLACE_CURRENT');
      if (nextStatus !== 'current' || !inspected.currentlyAvailable) throw supplierError('SUPPLIER_REPLACEMENT_VALIDITY_NOT_CURRENT');
    }
    const latestContext = handle.assertCurrent();
    const latestJob = await jobs.get(jobId);
    const latestList = await lists.get(listId);
    const latestSupplier = await suppliers.get(list.supplierId);
    if (!latestJob || !jobMatchesCurrentContext(latestJob, latestContext)
      || latestJob.status !== 'ready' || latestJob.leaseOwner !== leaseOwner || latestJob.cancelRequested
      || Number(latestJob.leaseExpiresAt) <= Date.now()) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    if (!latestList || latestList.status !== 'staging' || latestSupplier?.status !== 'active') {
      throw supplierError('SUPPLIER_LIST_NOT_READY');
    }
    if (publicationEvidenceDigest({ context: latestContext, job: latestJob, list: latestList,
      supplier: latestSupplier, inspected, overlapping: overlaps }) !== confirmationEvidenceDigest) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    // The final cursor and overlap checks may outlive the lease. Recheck authority and lease
    // immediately before the first publication write; a later expiry still rolls back below.
    handle.assertCurrent();
    const commitJob = await jobs.get(jobId);
    if (!commitJob || !jobMatchesCurrentContext(commitJob, handle.assertCurrent())
      || commitJob.status !== 'ready' || commitJob.leaseOwner !== leaseOwner || commitJob.cancelRequested
      || Number(commitJob.leaseExpiresAt) <= Date.now()) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    if (replaceListId && getBusinessDateKey(new Date(), list.businessTimeZone) !== inspected.today) {
      throw supplierError('SUPPLIER_PUBLICATION_EVIDENCE_CHANGED');
    }
    const at = nowIso();
    if (replaceListId) await lists.update(replaceListId, { status: 'archived', archivedAt: at, updatedAt: at });
    const published = { ...list, status: 'published', publishedAt: at, updatedAt: at,
      publicationDecision: keepSeparate ? 'kept_separate' : replaceListId ? 'replaced' : 'no_overlap',
      replacedListId: replaceListId };
    await lists.put(published);
    await jobs.update(jobId, { status: 'completed', phase: 'published', progress: 100,
      leaseExpiresAt: 0, completedAt: at, updatedAt: at });
    if (Number(latestJob.leaseExpiresAt) <= Date.now()) throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    handle.assertCurrent();
    return published;
  });
  notifySupplierCatalogChange(context, { changeType: 'list-published', supplierId: published.supplierId,
    listId: published.id, replacedListId: published.replacedListId || null });
  return published;
};

export const cancelSupplierImport = async (handle, { jobId, leaseOwner }) => {
  const context = handle.assertCurrent();
  const requested = await withTransaction(handle, 'rw', ['jobs', 'lists'], async ({ jobs, lists }) => {
    const job = await jobs.get(jobId);
    if (!job) return false;
    if (!jobMatchesCurrentContext(job, context) || job.leaseOwner !== leaseOwner) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const list = await lists.get(job.listId);
    if (job.status === 'completed' || list?.status === 'published' || list?.status === 'archived') return false;
    if (!['staging', 'ready', 'cancelling'].includes(job.status)) return false;
    await jobs.update(jobId, { status: 'cancelling', phase: 'cleanup', cancelRequested: true,
      leaseExpiresAt: 0, updatedAt: nowIso() });
    return true;
  });
  if (!requested) return false;
  return cleanupStagedSupplierImport(handle, jobId);
};

export const renewSupplierImportLease = async (handle, { jobId, leaseOwner, leaseDurationMs = LEASE_MS }) => {
  const context = handle.assertCurrent();
  const extension = Number.isSafeInteger(leaseDurationMs)
    ? Math.min(FINAL_PUBLICATION_LEASE_MS, Math.max(LEASE_MS, leaseDurationMs)) : LEASE_MS;
  return withTransaction(handle, 'rw', ['jobs'], async ({ jobs }) => {
    const job = await jobs.get(jobId);
    if (!job || !jobMatchesCurrentContext(job, context) || !['staging', 'ready'].includes(job.status)
      || job.leaseOwner !== leaseOwner || job.cancelRequested || Number(job.leaseExpiresAt) <= Date.now()) {
      throw supplierError('SUPPLIER_IMPORT_CONTEXT_STALE');
    }
    const at = nowIso();
    const leaseExpiresAt = Date.now() + extension;
    await jobs.update(jobId, { leaseExpiresAt, updatedAt: at });
    return { leaseExpiresAt, updatedAt: at };
  });
};

export const cleanupStagedSupplierImport = async (handle, jobId) => {
  const context = handle.assertCurrent();
  while (true) {
    const batch = await withTransaction(handle, 'rw', ['offers', 'jobs', 'lists'], async ({ offers, jobs, lists }) => {
      const job = await jobs.get(jobId);
      if (!job) return { eligible: false, deleted: 0 };
      if (job.tenantOpaqueId !== context.tenant.opaqueId
        || job.tenantDatabaseName !== context.tenant.databaseName) throw supplierError('SUPPLIER_JOB_CONTEXT_STALE');
      const list = await lists.get(job.listId);
      if (!['ready', 'cancelling', 'interrupted', 'failed'].includes(job.status)
        || list?.status === 'published' || list?.status === 'archived' || list?.status !== 'staging') {
        return { eligible: false, deleted: 0 };
      }
      if (job.status === 'ready' && (Number(job.leaseExpiresAt) > Date.now()
        || Date.parse(job.updatedAt || '') > Date.now() - LEASE_MS)) return { eligible: false, deleted: 0 };
      if (['interrupted', 'failed'].includes(job.status)
        && !job.recoveryEligibleAt && Date.parse(job.updatedAt || '') > Date.now() - LEASE_MS) {
        return { eligible: false, deleted: 0 };
      }
      if (job.status === 'ready') await jobs.update(jobId, { status: 'cancelling', phase: 'cleanup',
        cancelRequested: true, leaseExpiresAt: 0, updatedAt: nowIso() });
      const keys = await offers.where('[listId+rowNumber]')
        .between([job.listId, Dexie.minKey], [job.listId, Dexie.maxKey]).limit(200).primaryKeys();
      if (keys.length) await offers.bulkDelete(keys);
      return { eligible: true, listId: job.listId, deleted: keys.length };
    });
    if (!batch.eligible) return false;
    if (!batch.deleted) break;
  }
  return withTransaction(handle, 'rw', ['lists', 'jobs'], async ({ lists, jobs }) => {
    const job = await jobs.get(jobId);
    if (!job) return false;
    if (job.tenantOpaqueId !== context.tenant.opaqueId
      || job.tenantDatabaseName !== context.tenant.databaseName) throw supplierError('SUPPLIER_JOB_CONTEXT_STALE');
    const list = await lists.get(job.listId);
    if (!['cancelling', 'interrupted', 'failed'].includes(job.status) || list?.status !== 'staging') return false;
    await lists.delete(job.listId);
    await jobs.update(jobId, { status: 'cancelled', phase: 'cancelled', cancelRequested: true,
      progress: 0, processedRows: 0, updatedAt: nowIso(), leaseExpiresAt: 0 });
    return true;
  });
};

const readSupplierOfferPage = async (handle, listId, { supplierId = null, page = 0, pageSize = 50 } = {}, history = false) => {
  const context = handle.assertCurrent();
  const size = Math.min(100, Math.max(1, pageSize));
  return withTransaction(handle, 'r', ['suppliers', 'lists', 'offers'], async ({ suppliers, lists, offers }) => {
    const list = await lists.get(listId);
    const allowedListStatuses = history ? ['published', 'archived'] : ['published'];
    if (!list || !allowedListStatuses.includes(list.status) || (supplierId && list.supplierId !== supplierId)) {
      return { list: null, rows: [], hasMore: false, page, pageSize: size };
    }
    const supplier = await suppliers.get(list.supplierId);
    const allowedSupplierStatuses = history ? ['active', 'archived'] : ['active'];
    if (!supplier || !allowedSupplierStatuses.includes(supplier.status)
      || (supplierId && supplier.id !== supplierId)
      || list.tenantOpaqueId && list.tenantOpaqueId !== context.tenant.opaqueId
      || list.tenantDatabaseName && list.tenantDatabaseName !== context.tenant.databaseName) {
      return { list: null, rows: [], hasMore: false, page, pageSize: size };
    }
    const loadedRows = await offers.where('[listId+rowNumber]')
      .between([listId, Dexie.minKey], [listId, Dexie.maxKey])
      .offset(Math.max(0, page) * size).limit(size + 1).toArray();
    handle.assertCurrent();
    return { list: await projectSupplierList(handle, list), rows: loadedRows.slice(0, size),
      hasMore: loadedRows.length > size, page, pageSize: size };
  });
};

export const getSupplierOfferPage = (handle, listId, options) => readSupplierOfferPage(handle, listId, options);

/** Read-only detail pages for versions kept in supplier history. These rows
 * are intentionally not part of the current published-offer search indexes. */
export const getSupplierHistoricalOfferPage = (handle, listId, options) => readSupplierOfferPage(handle, listId, options, true);

/** Read only the newest archived versions of one exact, verified barcode.
 * History is fetched on demand from the existing compound indexes and never
 * enters the live search or price recommendation path. */
export const getSupplierHistoricalBarcodeOffers = async (handle, supplierId, barcode, { limit = 8 } = {}) => {
  if (typeof barcode !== 'string' || !/^\d+$/.test(barcode) || typeof supplierId !== 'string' || !supplierId) return [];
  const context = handle.assertCurrent();
  const take = Math.min(20, Math.max(1, Math.trunc(limit) || 8));
  return withTransaction(handle, 'r', ['suppliers', 'lists', 'offers'], async ({ suppliers, lists, offers }) => {
    const supplier = await suppliers.get(supplierId);
    if (!supplier || !['active', 'archived'].includes(supplier.status)) return [];
    const archivedLists = await lists.where('[supplierId+status+importedAt]')
      .between([supplierId, 'archived', Dexie.minKey], [supplierId, 'archived', Dexie.maxKey], true, true)
      .reverse().limit(take).toArray();
    const history = await Dexie.Promise.all(archivedLists.map(async (list) => {
      if ((list.tenantOpaqueId && list.tenantOpaqueId !== context.tenant.opaqueId)
        || (list.tenantDatabaseName && list.tenantDatabaseName !== context.tenant.databaseName)) return null;
      const rows = await offers.where('[listId+barcode]').equals([list.id, barcode]).limit(2).toArray();
      return rows.length ? { supplier, list, rows, ambiguous: rows.length > 1 } : null;
    }));
    handle.assertCurrent();
    return history.filter(Boolean);
  });
};

export const getStagedSupplierOfferPage = async (handle, listId, { page = 0, pageSize = 50 } = {}) => {
  const context = handle.assertCurrent();
  const size = Math.min(100, Math.max(1, pageSize));
  const list = await table('lists').get(listId);
  handle.assertCurrent();
  if (!list || list.status !== 'staging') return { list: null, rows: [], page, pageSize: size };
  const job = await table('jobs').where('listId').equals(listId).first();
  handle.assertCurrent();
  if (job?.status !== 'ready' || Number(job.leaseExpiresAt) <= Date.now()
    || !jobMatchesCurrentContext(job, context)) {
    return { list: null, rows: [], page, pageSize: size };
  }
  const rows = await table('offers').where('[listId+rowNumber]')
    .between([listId, Dexie.minKey], [listId, Dexie.maxKey])
    .offset(Math.max(0, page) * size).limit(size).toArray();
  handle.assertCurrent();
  return { list, rows, page, pageSize: size };
};

export const correctStagedSupplierBarcode = async (handle, { listId, offerId, barcode, evidence, leaseOwner }) => {
  const context = handle.assertCurrent();
  const corrected = typeof barcode === 'string' ? barcode.trim() : '';
  if (!/^\d{1,64}$/.test(corrected)) throw supplierError('SUPPLIER_BARCODE_CORRECTION_INVALID', 'El código corregido debe contener solo dígitos.');
  const verifiedEvidence = typeof evidence === 'string' ? evidence.trim().slice(0, 300) : '';
  if (verifiedEvidence.length < 8) throw supplierError('SUPPLIER_BARCODE_EVIDENCE_REQUIRED', 'Indica cómo verificaste el código, por ejemplo, lectura del empaque original.');
  return withTransaction(handle, 'rw', ['lists', 'offers', 'jobs', 'suppliers'], async ({ lists, offers, jobs, suppliers }) => {
    const list = await lists.get(listId);
    const offer = await offers.get(offerId);
    const job = await jobs.where('listId').equals(listId).first();
    const supplier = list ? await suppliers.get(list.supplierId) : null;
    if (!list || list.status !== 'staging' || !offer || offer.listId !== listId
      || supplier?.status !== 'active' || job?.supplierId !== list.supplierId
      || list.createdByActorKey !== job?.actorKey
      || offer.importJobId !== job?.id || offer.barcodeState !== 'unknown' || job?.status !== 'ready'
      || Number(job.leaseExpiresAt) <= Date.now() || job.leaseOwner !== leaseOwner
      || !jobMatchesCurrentContext(job, context)) {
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
    const at = nowIso();
    await lists.update(listId, { preparedEvidenceDigest: null, updatedAt: at });
    await jobs.update(job.id, { status: 'staging', phase: 'staging', correctionPending: true,
      preparedEvidenceDigest: null, leaseExpiresAt: Date.now() + LEASE_MS, updatedAt: at });
    return { ...offer, barcode: corrected, barcodeState: 'valid', issues: correctedIssues,
      conflictState: hasConflict ? 'unresolved' : 'none', quality };
  });
};

// A projection is only reusable within this page's read transaction.
const projectPageLists = async (handle, rows) => {
  const projections = new Map();
  for (const row of rows) {
    const id = row.list.id;
    if (!projections.has(id)) projections.set(id, await projectSupplierList(handle, row.list));
    row.list = projections.get(id);
  }
};

// The published list set and every range share one snapshot. Read only the
// best remaining prefix per list; an unseen row cannot outrank that prefix.
const compareKey = (a, b) => a === b ? 0 : a < b ? -1 : 1;

const listRange = (store, listId, index, query, after, limit) => {
  const source = store.index('[listId+' + index + ']');
  const lower = [listId, after?.key ?? query];
  const upper = [listId, index === 'barcode' ? query : query + '\uffff'];
  const range = IDBKeyRange.bound(lower, upper);
  return new Dexie.Promise((resolve, reject) => {
    const request = source.getAll(range, limit);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const rows = request.result;
      if (!after || !rows.length || rows[0][index] !== after.key || rows[0].id > after.id) return resolve(rows);
      const remaining = rows.filter(row => row[index] !== after.key || row.id > after.id);
      if (rows.length < limit) return resolve(remaining);
      // A large tie straddles the cursor. Seek directly, including when the
      // previous primary key has been deleted since the last query.
      const result = [];
      const seek = source.openCursor(range);
      seek.onerror = () => reject(seek.error);
      seek.onsuccess = () => {
        const cursor = seek.result;
        if (!cursor) return resolve(result);
        if (cursor.key[1] === after.key) {
          if (cursor.primaryKey < after.id) return cursor.continuePrimaryKey(lower, after.id);
          if (cursor.primaryKey === after.id) return cursor.continue();
        }
        result.push(cursor.value);
        if (result.length === limit) return resolve(result);
        cursor.continue();
      };
    };
  });
};

const queryPublishedOfferPage = (handle, index, query, { page = 0, pageSize = 50, after = null } = {}) => {
  const context = handle.assertCurrent();
  const size = Math.min(100, Math.max(1, Math.trunc(pageSize) || 1));
  const number = Math.max(0, Math.trunc(page) || 0);
  const exact = index === 'barcode';
  const empty = { rows: [], page: number, pageSize: size, hasNextPage: false, nextCursor: null };
  if (exact ? !/^\d+$/.test(query) : query.length < 2) {
    handle.assertCurrent();
    return Promise.resolve(empty);
  }
  return withTransaction(handle, 'r', ['offers', 'lists', 'suppliers'], async ({ lists, suppliers }) => {
    const store = Dexie.currentTransaction.idbtrans.objectStore(TABLES.offers);
    let resume = after?.index === index && after.query === query && typeof after.id === 'string'
      && typeof after.key === 'string' && (exact ? after.key === query
        : after.key >= query && after.key <= query + '\uffff') ? after : null;
    // Provider status is part of offer authority. An archived provider may
    // retain published history, but those rows must not enter a live search.
    const activeSupplierIds = await suppliers.where('status').equals('active').primaryKeys();
    const publishedBySupplier = await Dexie.Promise.all(activeSupplierIds.map((supplierId) => (
      lists.where('[supplierId+status]').equals([supplierId, 'published']).primaryKeys()
    )));
    const activeSupplierSet = new Set(activeSupplierIds);
    const published = publishedBySupplier.flat();
    handle.assertCurrent();
    const compare = (a, b) => compareKey(a[index], b[index]) || compareKey(a.id, b.id);
    const cursorFor = offer => ({ index, query, key: offer[index], id: offer.id });
    let skip = resume ? 0 : number * size;
    const rows = [];
    while (true) {
      const limit = Math.min(32, skip + size + 1 - rows.length);
      const best = [];
      for (let i = 0; i < published.length; i += 4) {
        const pages = await Dexie.Promise.all(published.slice(i, i + 4)
          .map(id => listRange(store, id, index, query, resume, limit)));
        handle.assertCurrent();
        for (const pageRows of pages) best.push(...pageRows);
        best.sort(compare);
        if (best.length > limit) best.length = limit;
      }
      const drop = Math.min(skip, best.length);
      skip -= drop;
      for (const offer of best.slice(drop)) rows.push({ offer });
      if (best.length < limit || rows.length > size) break;
      resume = cursorFor(best.at(-1));
    }
    const hasNextPage = rows.length > size;
    if (hasNextPage) rows.pop();
    if (!rows.length) return empty;
    const ids = [...new Set(rows.map(row => row.offer.listId))];
    const pageLists = await lists.bulkGet(ids);
    const resultSupplierIds = [...new Set(pageLists.filter(Boolean).map((list) => list.supplierId))];
    const pageSuppliers = await suppliers.bulkGet(resultSupplierIds);
    const parents = new Map(pageLists.filter((list) => list?.status === 'published'
      && activeSupplierSet.has(list.supplierId)
      && (!list.tenantOpaqueId || list.tenantOpaqueId === context.tenant.opaqueId)
      && (!list.tenantDatabaseName || list.tenantDatabaseName === context.tenant.databaseName)).map((list) => [list.id, list]));
    const activeSuppliers = new Map(pageSuppliers.filter((supplier) => supplier?.status === 'active')
      .map((supplier) => [supplier.id, supplier]));
    handle.assertCurrent();
    for (const row of rows) {
      row.list = parents.get(row.offer.listId);
      row.supplier = activeSuppliers.get(row.list?.supplierId) || null;
    }
    const authorizedRows = rows.filter((row) => row.list && row.supplier);
    if (!authorizedRows.length) return empty;
    await projectPageLists(handle, authorizedRows);
    return { rows: authorizedRows, page: number, pageSize: size, hasNextPage,
      nextCursor: hasNextPage ? cursorFor(authorizedRows.at(-1).offer) : null };
  });
};

export const querySupplierOffersByBarcode = (handle, barcode, options) =>
  queryPublishedOfferPage(handle, 'barcode', typeof barcode === 'string' ? barcode.trim() : '', options);

export const searchSupplierOffersByName = (handle, query, options) =>
  queryPublishedOfferPage(handle, 'normalizedName', supplierNameKey(query), options);

export const archiveSupplierList = async (handle, listId) => {
  const context = handle.assertCurrent();
  const archived = await withTransaction(handle, 'rw', ['lists'], async ({ lists }) => {
    const list = await lists.get(listId);
    if (!list || list.status !== 'published') throw supplierError('SUPPLIER_LIST_NOT_FOUND');
    const at = nowIso();
    const next = { ...list, status: 'archived', archivedAt: at, updatedAt: at };
    await lists.put(next);
    return next;
  });
  notifySupplierCatalogChange(context, { changeType: 'list-archived', supplierId: archived.supplierId, listId: archived.id });
  return archived;
};

export const countSupplierListOffers = async (handle, listId) => {
  handle.assertCurrent();
  const count = await table('offers').where('listId').equals(listId).count();
  handle.assertCurrent();
  return count;
};
