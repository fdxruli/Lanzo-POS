import { db, STORES } from '../db/dexie';
import { useAppStore } from '../../store/useAppStore';
import { generateID } from '../utils';
import { generateIdempotencyKey } from '../sync/idempotency';
import { syncOutboxService } from '../sync/syncOutboxService';
import { getLicenseKeyFromDetails, isCloudProductsSyncEnabled, POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../sync/syncConstants';
import { PRODUCT_SYNC_STATUS } from '../products/productConstants';
import { captureProductInventoryMutation, assertProductInventoryMutationCurrent, actorOriginFromHandle } from '../auth/productInventoryAuthority';
import { normalizeLaboratoryNameKey, canRewriteLaboratoryDependency } from './laboratoryCatalog';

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
  actorHandle.assertCurrent();
  const table = db.table(STORES.LABORATORIES);
  const persistIfCurrent = async (next) => {
    actorHandle.assertCurrent();
    if (JSON.stringify(await table.get(record.id) || null) !== JSON.stringify(previous || null)) return false;
    const duplicate = await table.where('[businessKey+nameKey]').equals([mode.businessKey, record.nameKey]).first();
    if (duplicate && duplicate.id !== record.id) return false;
    await table.put(next);
    actorHandle.assertCurrent();
    return true;
  };
  if (!mode.cloudEnabled) {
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
  actorHandle.assertCurrent();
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
    handle.assertCurrent();
    if (existing) return existing;
    const now = nowIso();
    const record = { id: generateID('lab'), businessKey: mode.businessKey, name, nameKey,
      isActive: true, createdAt: now, updatedAt: now, deletedAt: null };
    const saved = await persist(record, null, mode, handle);
    if (saved) return saved;
    const concurrent = await this.getByNameKey(nameKey);
    if (concurrent) return concurrent;
    fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
  },
  async update(id, patch = {}) {
    const mode = getMode();
    const handle = captureProductInventoryMutation({ products: true });
    assertProductInventoryMutationCurrent(handle, { products: true });
    const previous = await this.getById(id);
    handle.assertCurrent();
    if (!previous) fail('PHARMACY_LABORATORY_REFERENCE_MISSING');
    if (previous.pendingOperationId) fail('PHARMACY_LABORATORY_PENDING');
    const { name, nameKey } = validateName(patch.name ?? previous.name);
    const duplicate = await this.getByNameKey(nameKey);
    if (duplicate && duplicate.id !== previous.id) fail('PHARMACY_LABORATORY_NAME_CONFLICT');
    const next = { ...previous, businessKey: mode.businessKey, name, nameKey,
      isActive: patch.isActive ?? previous.isActive, deletedAt: null, updatedAt: nowIso() };
    const saved = await persist(next, previous, mode, handle);
    if (!saved) fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
    return saved;
  },
  async hasPending(ids = []) {
    const rows = await Promise.all([...new Set(ids.filter(Boolean))].map(id => this.getById(id)));
    return rows.some(row => !row || row.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED || !row.serverVersion);
  },
  async ensureQueued(ids = [], { licenseKey, actorHandle } = {}) {
    const mode = getMode();
    if (!mode.cloudEnabled || mode.licenseKey !== licenseKey) fail('PHARMACY_LABORATORY_TENANT_MISMATCH');
    for (const id of [...new Set(ids.filter(Boolean))]) {
      const row = await this.getById(id);
      if (!row) fail('PHARMACY_LABORATORY_REFERENCE_MISSING');
      if ((row.syncStatus === PRODUCT_SYNC_STATUS.SYNCED && row.serverVersion) || row.pendingOperationId) continue;
      const saved = await persist({ ...row, businessKey: mode.businessKey }, row, mode, actorHandle);
      if (!saved) fail('PHARMACY_LABORATORY_LOCAL_CHANGED');
    }
  },
  async applyCloudRecord(cloudRow, { localId = null, actorHandle = null, expectedLocal = null } = {}) {
    const mode = getMode();
    await ensureOpen();
    actorHandle?.assertCurrent?.();
    if (!cloudRow?.id) fail('PHARMACY_LABORATORY_CLOUD_RECORD_INVALID');
    const id = cloudRow.id;
    const originalId = localId || cloudRow.client_id || id;
    const stores = [STORES.LABORATORIES, STORES.MENU, STORES.DELETED_MENU, POS_SYNC_STORES.OUTBOX];
    return db.transaction('rw', stores, async () => {
      actorHandle?.assertCurrent?.();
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
        const pending = await db.table(POS_SYNC_STORES.OUTBOX).where('entityType').equals(SYNC_ENTITY_TYPES.PRODUCT)
          .filter(row => row.licenseKey === mode.licenseKey && canRewriteLaboratoryDependency(row)).toArray();
        for (const operation of pending) {
          const payload = operation.payload || {};
          const product = rewriteProduct(payload.product, originalId, id);
          const dependencies = payload.laboratoryDependencies?.map(value => value === originalId ? id : value);
          if (product !== payload.product || payload.laboratoryDependencies?.includes(originalId)) {
            await db.table(POS_SYNC_STORES.OUTBOX).update(operation.id, {
              payload: { ...payload, product, ...(dependencies ? { laboratoryDependencies: dependencies } : {}) }, updatedAt: nowIso()
            });
          }
        }
      }
      actorHandle?.assertCurrent?.();
      return canonical;
    });
  }
};
