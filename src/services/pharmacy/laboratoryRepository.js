import { db, STORES } from '../db/dexie';
import { useAppStore } from '../../store/useAppStore';
import { generateID } from '../utils';
import { generateIdempotencyKey } from '../sync/idempotency';
import { syncOutboxService } from '../sync/syncOutboxService';
import { getLicenseKeyFromDetails, isCloudProductsSyncEnabled, OUTBOX_STATUS, POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../sync/syncConstants';
import { PRODUCT_SYNC_STATUS } from '../products/productConstants';
import { captureProductInventoryMutation, assertProductInventoryMutationCurrent, actorOriginFromHandle } from '../auth/productInventoryAuthority';
import { normalizeLaboratoryNameKey, canRewriteLaboratoryDependency } from './laboratoryCatalog';
import { notifyProductsChanged } from '../products/productEvents';

const nowIso = () => new Date().toISOString();
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const getMode = () => {
  const details = useAppStore.getState()?.licenseDetails;
  const licenseKey = getLicenseKeyFromDetails(details);
  return { licenseKey, businessKey: licenseKey || db.name, localBusinessKey: db.name,
    cloudEnabled: Boolean(licenseKey && isCloudProductsSyncEnabled(details)) };
};
const belongsTo = (row, mode) => row?.businessKey === mode.businessKey
  || (row?.businessKey === mode.localBusinessKey && !mode.cloudEnabled)
  || (mode.cloudEnabled && row?.businessKey === mode.localBusinessKey
    && row?.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED);
const ensureOpen = async () => { if (!db.isOpen()) await db.open(); };
const validateName = (value) => {
  const name = typeof value === 'string' ? value.trim() : '';
  const nameKey = normalizeLaboratoryNameKey(name);
  if (!nameKey || name.length > 160) fail('PHARMACY_LABORATORY_NAME_INVALID');
  return { name, nameKey };
};
const rewriteProduct = (product, fromId, toId) => {
  if (!product || fromId === toId) return product;
  if (product.laboratoryId !== fromId && product.laboratory_id !== fromId) return product;
  return { ...product,
    ...(Object.hasOwn(product, 'laboratoryId') ? { laboratoryId: toId } : {}),
    ...(Object.hasOwn(product, 'laboratory_id') ? { laboratory_id: toId } : {}) };
};
const remapProductOperation = (operation, fromId, toId) => {
  const payload = operation.payload || {};
  const product = rewriteProduct(payload.product, fromId, toId);
  const dependencies = payload.laboratoryDependencies?.map(value => value === fromId ? toId : value);
  if (product === payload.product && !payload.laboratoryDependencies?.includes(fromId)) return null;
  return { ...payload, product, ...(dependencies ? { laboratoryDependencies: dependencies } : {}) };
};

export const cloudLaboratoryToLocal = (row, existing = null, overrides = {}) => {
  const name = String(row?.name ?? existing?.name ?? '');
  const nameKey = normalizeLaboratoryNameKey(name);
  if (!row?.id || !nameKey || (row.name_key && row.name_key !== nameKey)) fail('PHARMACY_LABORATORY_CLOUD_RECORD_INVALID');
  const serverVersion = Number(row.server_version ?? row.serverVersion);
  if (!Number.isSafeInteger(serverVersion) || serverVersion < 1) fail('PHARMACY_LABORATORY_CLOUD_VERSION_INVALID');
  return { ...existing, id: row.id, name, nameKey,
    businessKey: overrides.businessKey || existing?.businessKey || getMode().businessKey,
    isActive: !row.deleted_at && row.is_active !== false, createdAt: row.created_at || existing?.createdAt || nowIso(),
    updatedAt: row.updated_at || nowIso(), deletedAt: row.deleted_at || null, serverVersion,
    syncStatus: PRODUCT_SYNC_STATUS.SYNCED, lastSyncedAt: nowIso(), pendingOperationId: null, localMutationId: null, conflictReason: null };
};

async function persist(record, previous, mode, actorHandle) {
  await ensureOpen();
  const assertCurrent = () => assertProductInventoryMutationCurrent(actorHandle, { products: true });
  assertCurrent();
  const table = db.table(STORES.LABORATORIES);
  const persistIfCurrent = async (next) => {
    assertCurrent();
    if (JSON.stringify(await table.get(record.id) || null) !== JSON.stringify(previous || null)) return false;
    const duplicate = await table.where('[businessKey+nameKey]').equals([mode.businessKey, record.nameKey]).first();
    if (duplicate && duplicate.id !== record.id) return false;
    assertCurrent();
    await table.put(next);
    assertCurrent();
    return true;
  };
  if (actorHandle?.dataAuthorityMode === 'local') {
    const local = { ...record, syncStatus: PRODUCT_SYNC_STATUS.LOCAL, pendingOperationId: null, localMutationId: null };
    if (!await db.transaction('rw', table, () => persistIfCurrent(local))) return null;
    return local;
  }
  const key = generateIdempotencyKey({ entityType: SYNC_ENTITY_TYPES.LABORATORY,
    operation: SYNC_OPERATIONS.UPSERT, entityId: record.id, prefix: 'pharmacy-lab' });
  const pending = { ...record, syncStatus: PRODUCT_SYNC_STATUS.PENDING, pendingOperationId: key, localMutationId: key };
  const outbox = await syncOutboxService.enqueueOperation({
    licenseKey: mode.licenseKey, entityType: SYNC_ENTITY_TYPES.LABORATORY, operation: SYNC_OPERATIONS.UPSERT,
    entityId: record.id, payload: { laboratory: record, expectedVersion: record.serverVersion || null },
    idempotencyKey: key, actorSensitive: true, originActor: actorOriginFromHandle(actorHandle),
    metadata: { source: 'laboratoryRepository' },
    localWrite: { tables: [table], apply: () => persistIfCurrent(pending) }
  });
  assertCurrent();
  return outbox ? pending : null;
}

export const laboratoryRepository = {
  async list({ includeArchived = false } = {}) {
    const mode = getMode();
    await ensureOpen();
    return (await db.table(STORES.LABORATORIES).toArray())
      .filter((row) => belongsTo(row, mode) && (includeArchived || (row.isActive !== false && !row.deletedAt)))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  },
  async getById(id) {
    if (!id) return null;
    const mode = getMode();
    await ensureOpen();
    const row = await db.table(STORES.LABORATORIES).get(id);
    if (belongsTo(row, mode)) return row;
    return (await this.list({ includeArchived: true })).find((candidate) => candidate.clientIds?.includes(id)) || null;
  },
  async getByNameKey(nameKey) {
    if (!nameKey) return null;
    const mode = getMode();
    await ensureOpen();
    const table = db.table(STORES.LABORATORIES);
    const canonical = await table.where('[businessKey+nameKey]').equals([mode.businessKey, nameKey]).first();
    if (canonical || !mode.cloudEnabled) return canonical || null;
    const local = await table.where('[businessKey+nameKey]').equals([mode.localBusinessKey, nameKey]).first();
    return belongsTo(local, mode) ? local : null;
  },
  async create(value) {
    const { name, nameKey } = validateName(value);
    const mode = getMode();
    const handle = captureProductInventoryMutation({ products: true });
    assertProductInventoryMutationCurrent(handle, { products: true });
    const existing = await this.getByNameKey(nameKey);
    assertProductInventoryMutationCurrent(handle, { products: true });
    if (existing) return existing;
    const now = nowIso();
    const record = { id: generateID('lab'), businessKey: mode.businessKey, name, nameKey,
      isActive: true, createdAt: now, updatedAt: now, deletedAt: null };
    const saved = await persist(record, null, mode, handle);
    if (saved) {
      notifyProductsChanged({ source: 'laboratoryRepository.create', operation: 'laboratory-changed' });
      return saved;
    }
    const concurrent = await this.getByNameKey(nameKey);
    if (concurrent) return concurrent;
    fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
  },
  async update(id, patch = {}) {
    const mode = getMode();
    const handle = captureProductInventoryMutation({ products: true });
    assertProductInventoryMutationCurrent(handle, { products: true });
    const previous = await this.getById(id);
    assertProductInventoryMutationCurrent(handle, { products: true });
    if (!previous) fail('PHARMACY_LABORATORY_REFERENCE_MISSING');
    if (previous.pendingOperationId) fail('PHARMACY_LABORATORY_PENDING');
    const { name, nameKey } = validateName(patch.name ?? previous.name);
    const duplicate = await this.getByNameKey(nameKey);
    if (duplicate && duplicate.id !== previous.id) fail('PHARMACY_LABORATORY_NAME_CONFLICT');
    const next = { ...previous, businessKey: mode.businessKey, name, nameKey,
      isActive: patch.isActive ?? previous.isActive, deletedAt: null, updatedAt: nowIso() };
    const saved = await persist(next, previous, mode, handle);
    if (!saved) fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
    notifyProductsChanged({ source: 'laboratoryRepository.update', operation: 'laboratory-changed' });
    return saved;
  },
  async hasPending(ids = []) {
    const rows = await Promise.all([...new Set(ids.filter(Boolean))].map(id => this.getById(id)));
    return rows.some(row => !row || row.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED || !row.serverVersion);
  },
  async ensureQueued(ids = [], { licenseKey, actorHandle } = {}) {
    const mode = getMode();
    if (!mode.cloudEnabled || mode.licenseKey !== licenseKey
      || actorHandle?.dataAuthorityMode !== 'cloud') fail('PHARMACY_LABORATORY_TENANT_MISMATCH');
    for (const id of [...new Set(ids.filter(Boolean))]) {
      const row = await this.getById(id);
      if (!row) fail('PHARMACY_LABORATORY_REFERENCE_MISSING');
      if ((row.syncStatus === PRODUCT_SYNC_STATUS.SYNCED && row.serverVersion) || row.pendingOperationId) continue;
      const saved = await persist({ ...row, businessKey: mode.businessKey }, row, mode, actorHandle);
      if (!saved) fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
    }
  },
  async applyCloudRecord(cloudRow, { localId = null, actorHandle = null, expectedLocal = null, beforeWrite = null } = {}) {
    const mode = getMode();
    await ensureOpen();
      if (typeof beforeWrite === 'function') await beforeWrite();
      else actorHandle?.assertCurrent?.();
    if (!cloudRow?.id) fail('PHARMACY_LABORATORY_CLOUD_RECORD_INVALID');
    const id = cloudRow.id;
    const originalId = localId || cloudRow.client_id || id;
    const stores = [STORES.LABORATORIES, STORES.MENU, STORES.DELETED_MENU, POS_SYNC_STORES.OUTBOX];
    return db.transaction('rw', stores, async () => {
      if (typeof beforeWrite === 'function') await beforeWrite();
      else actorHandle?.assertCurrent?.();
      const table = db.table(STORES.LABORATORIES);
      const original = await table.get(originalId);
      const existing = await table.get(id);
      if (expectedLocal && JSON.stringify(original || null) !== JSON.stringify(expectedLocal)) fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
      if ((original && !belongsTo(original, mode)) || (existing && !belongsTo(existing, mode))) fail('PHARMACY_LABORATORY_TENANT_MISMATCH');
      const canonical = cloudLaboratoryToLocal(cloudRow, existing || original, { businessKey: mode.businessKey });
      if (existing && Number(existing.serverVersion || 0) > canonical.serverVersion) return existing;
      canonical.clientIds = [...new Set([...(existing?.clientIds || []), ...(original?.clientIds || []), originalId])].filter(alias => alias !== id);
      if (originalId !== id && original) await table.delete(originalId);
      await table.put(canonical);
      if (originalId !== id) {
        for (const store of [STORES.MENU, STORES.DELETED_MENU]) {
          for (const product of await db.table(store).toArray()) {
            const next = rewriteProduct(product, originalId, id);
            if (next !== product) await db.table(store).put(next);
          }
        }
        const outbox = db.table(POS_SYNC_STORES.OUTBOX);
        const operations = await outbox.where('entityType').equals(SYNC_ENTITY_TYPES.PRODUCT)
          .filter(row => row.licenseKey === mode.licenseKey && row.status !== OUTBOX_STATUS.SYNCED)
          .toArray();
        for (const operation of operations) {
          const payload = remapProductOperation(operation, originalId, id);
          if (!payload) continue;

          if (canRewriteLaboratoryDependency(operation)) {
            let nextId;
            do {
              nextId = generateIdempotencyKey({
                entityType: operation.entityType,
                operation: operation.operation,
                entityId: operation.entityId,
                prefix: 'pharmacy-lab-remap'
              });
            } while (await outbox.get(nextId));
            const nextOperation = {
              ...operation,
              id: nextId,
              idempotencyKey: nextId,
              payload,
              metadata: {
                ...(operation.metadata || {}),
                laboratoryDependencyRemap: {
                  fromId: originalId,
                  toId: id,
                  idempotencyKeyRotated: true,
                  outcome: 'never_attempted'
                }
              },
              updatedAt: nowIso()
            };
            await outbox.delete(operation.id);
            await outbox.add(nextOperation);
            for (const store of [STORES.MENU, STORES.DELETED_MENU]) {
              const product = await db.table(store).get(operation.entityId);
              if (!product) continue;
              const matchesOldOperation = product.localMutationId === operation.idempotencyKey
                || product.pendingOperationId === operation.id
                || product.pendingOperationId === operation.idempotencyKey;
              if (matchesOldOperation) {
                await db.table(store).update(operation.entityId, {
                  localMutationId: nextId,
                  pendingOperationId: nextId
                });
              }
            }
            continue;
          }

          if (operation.status === OUTBOX_STATUS.CONFLICT
            && operation.conflictPayload?.code === 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED') continue;
          const diagnostic = {
            code: 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED',
            entityId: operation.entityId,
            previousLaboratoryId: originalId,
            canonicalLaboratoryId: id,
            canonicalLaboratoryName: canonical.name,
            originalIdempotencyKey: operation.idempotencyKey || operation.id,
            attempts: Number(operation.attempts || 0),
            claimed: Boolean(operation.claimedAt || operation.claimToken || operation.status === OUTBOX_STATUS.PROCESSING),
            requiresCloudReconciliation: true
          };
          await outbox.update(operation.id, {
            status: OUTBOX_STATUS.CONFLICT,
            conflictPayload: diagnostic,
            lastError: diagnostic.code,
            nextRetryAt: null,
            claimToken: null,
            updatedAt: nowIso()
          });
          for (const store of [STORES.MENU, STORES.DELETED_MENU]) {
            const product = await db.table(store).get(operation.entityId);
            if (!product) continue;
            const matchesOperation = product.localMutationId === operation.idempotencyKey
              || product.pendingOperationId === operation.id
              || product.pendingOperationId === operation.idempotencyKey;
            if (matchesOperation) {
              await db.table(store).update(operation.entityId, {
                syncStatus: PRODUCT_SYNC_STATUS.CONFLICT,
                conflictReason: diagnostic.code
              });
            }
          }
        }
      }
      if (typeof beforeWrite === 'function') await beforeWrite();
      else actorHandle?.assertCurrent?.();
      return canonical;
    });
  }
};
