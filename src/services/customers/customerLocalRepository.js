import { db, STORES } from '../db/dexie';
import {
  loadCustomersByDebtPaginated,
  loadData,
  recycleData,
  saveDataSafe
} from '../database';
import { normalizeCustomerDebtCents } from '../db/customerDebtIndex';
import { isCustomerPhoneActive, toIndexedPhoneKey } from '../db/customerPhoneUtils';
import { historicalCreditSnapshot } from '../customerCredit/historicalCreditSnapshot';
import { syncConflictService } from '../sync/syncConflictService';
import { POS_SYNC_STORES, SYNC_ENTITY_TYPES } from '../sync/syncConstants';
import {
  buildPendingCustomer,
  cloudCustomerToLocal,
  CUSTOMER_SYNC_STATUS,
  isCustomerVisible,
  normalizeCustomerForLocal
} from './customerMapper';
import {
  buildCustomerRetryLimitConflicts,
  reconcileCustomerDirectoryEdit
} from './customerDirectoryReconciliation';

const nowIso = () => new Date().toISOString();
const HISTORY_BLOCKED = 'HISTORICAL_DEBT_PRESERVATION_REQUIRED';
const historyTables = () => [STORES.CUSTOMERS, STORES.SYNC_CACHE, STORES.CUSTOMER_LEDGER, POS_SYNC_STORES.CONFLICTS]
  .map((name) => db.table(name));

const customerPhoneKey = (customer = {}) => toIndexedPhoneKey(customer.phone);

const clearInactivePhoneIndexOwners = async (customer) => {
  if (!isCustomerPhoneActive(customer)) return;
  const phoneKey = customerPhoneKey(customer);
  if (!phoneKey) return;

  const table = db.table(STORES.CUSTOMERS);
  const owners = await table.where('phoneKey').equals(phoneKey).toArray();
  for (const owner of owners) {
    if (owner.id === customer.id || isCustomerPhoneActive(owner)) continue;
    await table.where('id').equals(owner.id).modify((record) => {
      delete record.phoneKey;
    });
  }
};

const putCustomerDirectoryState = async (customer, { preserveFinancial = false } = {}) => {
  const table = db.table(STORES.CUSTOMERS);
  const existing = await table.get(customer.id);
  await clearInactivePhoneIndexOwners(customer);
  if (!existing || !preserveFinancial) return table.put(customer);

  // Customer directory/conflict metadata must not invoke the debt normalization
  // hook. Credit projections keep their existing authoritative write path.
  const changes = { ...customer };
  delete changes.debt;
  delete changes.debtCents;
  delete changes.debt_cents;
  await table.update(customer.id, changes);
  if (!Object.prototype.hasOwnProperty.call(customer, 'phoneKey') || !customer.phoneKey) {
    await table.where('id').equals(customer.id).modify((record) => {
      delete record.phoneKey;
    });
  }
  return table.get(customer.id);
};

const buildPhoneDirectory = async () => {
  const directory = new Map();
  const rows = await db.table(STORES.CUSTOMERS).toArray();
  rows.forEach((customer) => {
    if (!isCustomerPhoneActive(customer)) return;
    const phoneKey = customerPhoneKey(customer);
    if (!phoneKey) return;
    if (!directory.has(phoneKey)) directory.set(phoneKey, new Map());
    directory.get(phoneKey).set(String(customer.id), customer);
  });
  return directory;
};

const removePhoneDirectoryEntry = (directory, customer) => {
  if (!directory || !customer?.id) return;
  const phoneKey = customerPhoneKey(customer);
  const owners = phoneKey ? directory.get(phoneKey) : null;
  owners?.delete(String(customer.id));
  if (owners?.size === 0) directory.delete(phoneKey);
};

const addPhoneDirectoryEntry = (directory, customer) => {
  if (!directory || !customer?.id) return;
  if (!isCustomerPhoneActive(customer)) return;
  const phoneKey = customerPhoneKey(customer);
  if (!phoneKey) return;
  if (!directory.has(phoneKey)) directory.set(phoneKey, new Map());
  directory.get(phoneKey).set(String(customer.id), customer);
};

const findPhoneCollision = (directory, customer) => {
  const phoneKey = customerPhoneKey(customer);
  if (!phoneKey) return null;
  const owners = directory?.get(phoneKey);
  return owners
    ? Array.from(owners.values()).find((owner) => String(owner.id) !== String(customer.id)) || null
    : null;
};

const protectHistoryInTransaction = async (existing, cloudCustomer = null) => {
  const snapshot = await historicalCreditSnapshot.preserveInTransaction(existing);
  if (!snapshot || ['IMPORTED', 'ALREADY_IMPORTED_IDENTICAL', 'CLOUD_PROJECTION'].includes(snapshot.status)) {
    return { blocked: false, customer: existing, snapshot };
  }
  const id = `historical-credit-conflict:${existing.id}`;
  const conflicts = db.table(POS_SYNC_STORES.CONFLICTS);
  if (!await conflicts.get(id)) {
    await syncConflictService.saveConflict({
      id, entityType: SYNC_ENTITY_TYPES.CUSTOMER, entityId: existing.id,
      conflictType: HISTORY_BLOCKED, localPayload: snapshot, serverPayload: cloudCustomer,
      metadata: { source: 'local_history_guard', snapshotKey: `historical-credit:v1:customer:${existing.id}` }
    });
  } else if (cloudCustomer) {
    await conflicts.update(id, { serverPayload: cloudCustomer });
  }
  const customer = {
    ...existing, syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT, conflictReason: HISTORY_BLOCKED,
    creditMigrationStatus: snapshot.status,
    ...(cloudCustomer ? { latestCloudSnapshot: cloudCustomer } : {})
  };
  await putCustomerDirectoryState(customer, { preserveFinancial: true });
  return { blocked: true, customer, snapshot };
};

const ensureOpen = async () => {
  if (!db.isOpen()) {
    await db.open();
  }
};

const normalizeSearchTerm = (query = '') => String(query || '').trim().toLowerCase();

const matchesSearch = (customer, normalizedTerm) => {
  if (!normalizedTerm) return true;

  return [customer?.name, customer?.phone, customer?.address]
    .map((value) => String(value || '').toLowerCase())
    .some((value) => value.includes(normalizedTerm));
};

export const customerLocalRepository = {
  pendingWriteTables: historyTables,
  async protectHistoricalCustomer(customerId) {
    await ensureOpen();
    return db.transaction('rw', historyTables(), async () => (
      protectHistoryInTransaction(await db.table(STORES.CUSTOMERS).get(customerId))
    ));
  },
  async listCustomersPage({ limit = 50, offset = 0, snapshotAt = null } = {}) {
    return loadCustomersByDebtPaginated({ limit, offset, snapshotAt });
  },

  async getCustomerById(customerId) {
    if (!customerId) return null;
    return loadData(STORES.CUSTOMERS, customerId);
  },

  async searchCustomers(query = '') {
    await ensureOpen();
    const normalizedTerm = normalizeSearchTerm(query);
    const customers = await db.table(STORES.CUSTOMERS).toArray();

    return customers
      .filter(isCustomerVisible)
      .filter((customer) => matchesSearch(customer, normalizedTerm))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  },

  async saveCustomerLocal(customerData, { existingCustomer = null, syncStatus = CUSTOMER_SYNC_STATUS.LOCAL, pendingOperationId = null } = {}) {
    await ensureOpen();
    return db.transaction('rw', historyTables(), async () => {
      existingCustomer = await db.table(STORES.CUSTOMERS).get(customerData.id) || existingCustomer;
      if (syncStatus !== CUSTOMER_SYNC_STATUS.LOCAL) {
        if (existingCustomer?.syncStatus === CUSTOMER_SYNC_STATUS.PENDING
            && existingCustomer.pendingOperationId !== pendingOperationId) {
          return { success: false, code: 'CUSTOMER_SYNC_PENDING', message: 'Este cliente tiene cambios pendientes.' };
        }
        const history = await protectHistoryInTransaction(existingCustomer);
        if (history.blocked) return {
          success: false, code: HISTORY_BLOCKED, data: history.customer,
          message: 'La historia financiera Local está preservada y pendiente de revisión. No se importó ni sustituyó su saldo.'
        };
      }
      const now = nowIso();
      const debt = existingCustomer?.debt ?? customerData.debt ?? 0;
      const debtCents = existingCustomer?.debtCents
        ?? existingCustomer?.debt_cents
        ?? customerData.debtCents
        ?? customerData.debt_cents
        ?? normalizeCustomerDebtCents(debt);
      const payload = normalizeCustomerForLocal(
        {
          ...customerData,
          createdAt: existingCustomer?.createdAt || customerData.createdAt || now,
          updatedAt: now,
          debt,
          debtCents,
          phoneKey: toIndexedPhoneKey(customerData.phone),
          syncStatus,
          pendingOperationId
        },
        existingCustomer,
        { syncStatus, pendingOperationId }
      );

      if (isCustomerPhoneActive(payload) && customerPhoneKey(payload)) {
        const collision = findPhoneCollision(await buildPhoneDirectory(), payload);
        if (collision) {
          return {
            success: false,
            code: 'DUPLICATE_PHONE',
            fieldErrors: { phone: 'El teléfono ya está registrado para otro cliente.' },
            message: 'El teléfono ya está registrado para otro cliente.'
          };
        }
      }

      return saveDataSafe(STORES.CUSTOMERS, payload);
    });
  },

  async deleteCustomerLocal(customerId, reason = 'Eliminado desde Directorio') {
    return recycleData(STORES.CUSTOMERS, STORES.DELETED_CUSTOMERS, customerId, reason);
  },

  async markCustomerPending(customerData, { existingCustomer = null, operationId = null, operation = 'upsert' } = {}) {
    const pendingCustomer = buildPendingCustomer(customerData, existingCustomer, { operationId, operation });
    return saveDataSafe(STORES.CUSTOMERS, pendingCustomer);
  },

  async applyCloudCustomer(cloudCustomer, options = {}) {
    if (!cloudCustomer?.id) return null;
    await ensureOpen();
    const { actorHandle = null } = options;
    actorHandle?.assertCurrent?.();
    const result = await db.transaction('rw', historyTables(), async () => {
      const phoneDirectory = await buildPhoneDirectory();
      const applied = await this.applyCloudCustomerInCurrentTransaction(cloudCustomer, { ...options, phoneDirectory });
      actorHandle?.assertCurrent?.();
      return applied;
    });
    actorHandle?.assertCurrent?.();
    return result;
  },

  async applyCloudCustomerInCurrentTransaction(cloudCustomer, {
    source = 'snapshot', operationId = null, actorHandle = null, phoneDirectory: providedPhoneDirectory = null
  } = {}) {
    if (!cloudCustomer?.id) return null;
    actorHandle?.assertCurrent?.();
    const phoneDirectory = providedPhoneDirectory || await buildPhoneDirectory();
    const existing = await db.table(STORES.CUSTOMERS).get(cloudCustomer.id);
    actorHandle?.assertCurrent?.();
    if (cloudCustomer.financial_projection?.scope === 'OPERATION_RESULT') {
      // Receipt snapshots describe past effects. Only credit pulls may refresh
      // current debt; an absent local customer must not become a zero balance.
      const history = await protectHistoryInTransaction(existing);
      actorHandle?.assertCurrent?.();
      return history.customer || null;
    }
    const acknowledgesOwnPending = source === 'mutation_ack'
      && Boolean(existing?.pendingOperationId && operationId === existing.pendingOperationId);
    const ackOverrides = acknowledgesOwnPending && existing?.conflictReason === 'DUPLICATE_PHONE'
      ? { conflictReason: null }
      : {};
    let incoming = cloudCustomerToLocal(cloudCustomer, existing, ackOverrides);
    // An out-of-order ACK confirms the queued write, but a pull may already
    // have observed a newer version that the durable cursor will not replay.
    if (acknowledgesOwnPending
        && existing.latestCloudSnapshot?.id === incoming.id
        && existing.latestCloudSnapshot.serverVersion > incoming.serverVersion) {
      incoming = cloudCustomerToLocal(existing.latestCloudSnapshot, existing, ackOverrides);
    }
    const history = await protectHistoryInTransaction(existing, incoming);
    if (history.blocked) return history.customer;
    if (source === 'mutation_ack' && existing) {
      // A directory mutation cannot authoritatively alter a local financial
      // projection. A later Cloud snapshot/ledger event will refresh it.
      incoming.debt = existing.debt ?? incoming.debt;
      incoming.debtCents = existing.debtCents
        ?? existing.debt_cents
        ?? normalizeCustomerDebtCents(existing.debt ?? incoming.debt);
    }
    const incomingVersion = Number(incoming.serverVersion) || 0;
    const existingVersion = Number(existing?.serverVersion) || 0;
    const latestObservedVersion = Math.max(
      existingVersion,
      Number(existing?.latestCloudSnapshot?.serverVersion) || 0,
      Number(existing?.conflictCloudSnapshot?.serverVersion) || 0
    );
    // Credit responses own the debt projection; directory drafts and acks do not.
    const projectionUnknown = ['HISTORICAL_PENDING', 'CONFLICT', 'NOT_INCLUDED'].includes(incoming.financialProjectionStatus);
    const creditProjection = source === 'credit_projection' && !projectionUnknown
      ? {
        debt: incoming.debt, debtCents: incoming.debtCents,
        financialSource: 'cloud', lastCloudDebtCents: normalizeCustomerDebtCents(incoming.debt)
      }
      : {};
    const acknowledgedPendingOperation = source === 'mutation_ack' && (
      acknowledgesOwnPending
      || (existing?.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT && operationId === 'customer_repository_direct_ack')
    );
    const confirmedHistoricalProjection = source === 'credit_projection'
      && existing?.conflictReason === HISTORY_BLOCKED
      && !existing.pendingOperationId && !existing.conflictBaseSnapshot && !existing.conflictFields?.length
      && ['IMPORTED', 'ALREADY_IMPORTED_IDENTICAL'].includes(history.snapshot?.status)
      && history.snapshot.result?.ledger_id;

    if (existing && incomingVersion < existingVersion) return existing;
    if (existing && source !== 'mutation_ack' && incomingVersion < latestObservedVersion) return existing;

    if (existing
      && !acknowledgedPendingOperation
      && !confirmedHistoricalProjection
      && [CUSTOMER_SYNC_STATUS.PENDING, CUSTOMER_SYNC_STATUS.CONFLICT].includes(existing.syncStatus)) {
      if (incoming.deletedAt || incoming.deletedTimestamp) {
        const deletedConflict = normalizeCustomerForLocal({
          ...existing,
          ...creditProjection,
          isActive: false,
          deletedAt: incoming.deletedAt || incoming.deletedTimestamp,
          deletedTimestamp: incoming.deletedAt || incoming.deletedTimestamp,
          conflictCloudSnapshot: incoming,
          latestCloudSnapshot: incoming,
          conflictReason: 'CUSTOMER_DELETED'
        }, existing, {
          syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT,
          pendingOperationId: existing.pendingOperationId || null,
          conflictReason: 'CUSTOMER_DELETED'
        });
        await putCustomerDirectoryState(deletedConflict, { preserveFinancial: Object.keys(creditProjection).length === 0 });
        return deletedConflict;
      }

      const refreshedConflicts = existing.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT
        && existing.conflictBaseSnapshot
        ? reconcileCustomerDirectoryEdit({
          baseline: existing.conflictBaseSnapshot,
          local: existing,
          cloud: incoming
        }).conflicts
        : existing.conflictFields;
      const conflicts = existing.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT
        && existing.conflictBaseSnapshot
        && refreshedConflicts.length === 0
        ? buildCustomerRetryLimitConflicts({
          baseline: existing.conflictBaseSnapshot,
          local: existing,
          cloud: incoming
        })
        : refreshedConflicts;

      const preserved = normalizeCustomerForLocal({
        ...existing,
        latestCloudSnapshot: incoming,
        conflictCloudSnapshot: existing.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT
          ? incoming
          : existing.conflictCloudSnapshot,
        conflictFields: conflicts,
        // Preserve the local operation's original OCC base. The new Cloud row
        // is kept separately until the queued operation is reconciled.
        serverVersion: existing.serverVersion,
        debt: existing.debt ?? incoming.debt,
        debtCents: existing.debtCents ?? incoming.debtCents,
        ...creditProjection
      }, existing, {
        syncStatus: existing.syncStatus,
        pendingOperationId: existing.pendingOperationId || null,
        conflictReason: existing.conflictReason || null
      });
      await putCustomerDirectoryState(preserved, { preserveFinancial: Object.keys(creditProjection).length === 0 });
      return preserved;
    }

    const localCustomer = incoming;
    const collision = findPhoneCollision(phoneDirectory, localCustomer);
    if (collision) {
      const cloudSnapshot = { ...localCustomer };
      const conflictCustomer = normalizeCustomerForLocal({
        ...localCustomer,
        ...(existing && Object.keys(creditProjection).length === 0 ? {
          debt: existing.debt,
          debtCents: existing.debtCents ?? existing.debt_cents
        } : {}),
        latestCloudSnapshot: cloudSnapshot,
        conflictCloudSnapshot: cloudSnapshot,
        conflictFields: [{
          field: 'phone',
          label: 'teléfono',
          reason: 'normalized_phone_owned_by_another_customer_id'
        }]
      }, existing, {
        syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT,
        pendingOperationId: existing?.pendingOperationId || null,
        conflictReason: 'DUPLICATE_PHONE'
      });
      // Preserve both Cloud identities as separate rows. The collided Cloud
      // projection remains available for owner-led correction, but cannot
      // enter the unique index until that conflict is resolved.
      delete conflictCustomer.phoneKey;
      const conflicts = db.table(POS_SYNC_STORES.CONFLICTS);
      const conflictId = `customer-phone-conflict:${conflictCustomer.id}`;
      const priorConflict = await conflicts.get(conflictId);
      if (priorConflict) {
        await conflicts.update(conflictId, {
          conflictType: 'DUPLICATE_PHONE',
          localPayload: existing || null,
          serverPayload: cloudSnapshot,
          metadata: {
            source: 'customerLocalRepository.applyCloudCustomer',
            collisionEntityId: collision.id,
            normalizedPhoneMatch: true
          }
        });
      } else {
        await syncConflictService.saveConflict({
          id: conflictId,
          entityType: SYNC_ENTITY_TYPES.CUSTOMER,
          entityId: conflictCustomer.id,
          conflictType: 'DUPLICATE_PHONE',
          localPayload: existing || null,
          serverPayload: cloudSnapshot,
          metadata: {
            source: 'customerLocalRepository.applyCloudCustomer',
            collisionEntityId: collision.id,
            normalizedPhoneMatch: true
          },
          assertCurrent: () => actorHandle?.assertCurrent?.()
        });
      }
      actorHandle?.assertCurrent?.();
      await putCustomerDirectoryState(conflictCustomer, {
        preserveFinancial: Boolean(existing) && Object.keys(creditProjection).length === 0
      });
      removePhoneDirectoryEntry(phoneDirectory, existing);
      addPhoneDirectoryEntry(phoneDirectory, conflictCustomer);
      return conflictCustomer;
    }

    const durablePhoneConflict = acknowledgesOwnPending
      ? await db.table(POS_SYNC_STORES.CONFLICTS).get(`customer-phone-conflict:${existing.id}`)
      : null;
    if (acknowledgesOwnPending && (
      existing?.conflictReason === 'DUPLICATE_PHONE'
      || durablePhoneConflict?.metadata?.localMigration === true
    )) {
      await syncConflictService.markResolved(`customer-phone-conflict:${existing.id}`, {
        customerId: existing.id,
        serverVersion: incoming.serverVersion,
        resolvedBy: 'customer_mutation_ack'
      });
    }

    if (confirmedHistoricalProjection) {
      localCustomer.creditMigrationStatus = history.snapshot.status;
      localCustomer.conflictReason = null;
      await syncConflictService.markResolved(`historical-credit-conflict:${existing.id}`, history.snapshot.result);
    }
    if (projectionUnknown) {
      localCustomer.financialSource = existing?.financialSource || 'unknown';
      if (existing?.lastCloudDebtCents !== undefined) localCustomer.lastCloudDebtCents = existing.lastCloudDebtCents;
      else delete localCustomer.lastCloudDebtCents;
    } else {
      localCustomer.financialSource = 'cloud';
      localCustomer.lastCloudDebtCents = normalizeCustomerDebtCents(localCustomer.debt);
    }

    if (localCustomer.deletedAt || localCustomer.deletedTimestamp) {
      localCustomer.isActive = false;
      localCustomer.phoneKey = null;
      delete localCustomer.phoneKey;
    }

    localCustomer.pendingOperationId = null;
    localCustomer.conflictReason = null;
    delete localCustomer.latestCloudSnapshot;
    delete localCustomer.conflictCloudSnapshot;
    delete localCustomer.conflictBaseSnapshot;
    delete localCustomer.conflictFields;

    await putCustomerDirectoryState(localCustomer, { preserveFinancial: source === 'mutation_ack' });
    removePhoneDirectoryEntry(phoneDirectory, existing);
    addPhoneDirectoryEntry(phoneDirectory, localCustomer);
    return localCustomer;
  },

  async applyCloudCustomers(customers = [], options = {}) {
    await ensureOpen();
    const { actorHandle = null } = options;
    actorHandle?.assertCurrent?.();
    // Dexie must see an async scope to track native awaits in the batch and
    // its history/conflict guards until all IndexedDB work has completed.
    const result = await db.transaction('rw', historyTables(), async () => this.applyCloudCustomersInCurrentTransaction(customers, options));
    actorHandle?.assertCurrent?.();
    return result;
  },

  async applyCloudCustomersInCurrentTransaction(customers = [], options = {}) {
    const { actorHandle = null } = options;
    const rows = Array.isArray(customers) ? customers : [];
    const ids = rows.filter(row => row?.id).map(row => String(row.id));
    if (new Set(ids).size !== ids.length) throw new Error('CLOUD_SYNC_PROTOCOL_DUPLICATE_CUSTOMER');
    const phoneDirectory = options.phoneDirectory || await buildPhoneDirectory();
    const applied = [];
    for (const customer of rows) {
      actorHandle?.assertCurrent?.();
      const result = await this.applyCloudCustomerInCurrentTransaction(customer, { ...options, phoneDirectory });
      if (result) applied.push(result);
    }
    actorHandle?.assertCurrent?.();
    return applied;
  },

  async markConflict(customer, reason = 'VERSION_CONFLICT', {
    serverCustomer = null,
    baselineCustomer = null,
    conflicts = [],
    preservePendingOperation = false,
    expectedPendingOperationId = null,
    actorHandle = null
  } = {}) {
    if (!customer?.id) return null;
    await ensureOpen();
    return db.transaction('rw', historyTables(), async () => {
      const existing = await db.table(STORES.CUSTOMERS).get(customer.id);
      actorHandle?.assertCurrent();
      if (expectedPendingOperationId && existing?.pendingOperationId
          && existing.pendingOperationId !== expectedPendingOperationId) return existing;
      const history = await protectHistoryInTransaction(existing, serverCustomer);
      if (history.blocked) return history.customer;
      const cloud = serverCustomer
        ? cloudCustomerToLocal(serverCustomer, existing)
        : null;
      const proposal = normalizeCustomerForLocal(customer, existing);
      const conflictCustomer = normalizeCustomerForLocal({
        ...(cloud || existing || {}),
        ...proposal,
        debt: existing?.debt ?? proposal.debt,
        debtCents: existing?.debtCents ?? existing?.debt_cents ?? proposal.debtCents ?? proposal.debt_cents,
        financialSource: existing?.financialSource ?? proposal.financialSource,
        lastCloudDebtCents: existing?.lastCloudDebtCents ?? proposal.lastCloudDebtCents,
        serverVersion: cloud?.serverVersion ?? proposal.serverVersion,
        conflictCloudSnapshot: cloud || existing?.conflictCloudSnapshot || null,
        conflictBaseSnapshot: baselineCustomer || existing?.conflictBaseSnapshot || null,
        conflictFields: conflicts,
        isActive: cloud?.deletedAt ? false : proposal.isActive
      }, existing, {
        syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT,
        pendingOperationId: preservePendingOperation ? existing?.pendingOperationId || null : null,
        conflictReason: reason
      });
      actorHandle?.assertCurrent();
      await putCustomerDirectoryState(conflictCustomer, { preserveFinancial: true });
      actorHandle?.assertCurrent();
      return conflictCustomer;
    });
  },

  async markDuplicatePhoneConflict(customer, {
    source = 'customerMigrationService.local_phone_conflict',
    collidingCustomerIds = [],
    actorHandle = null
  } = {}) {
    if (!customer?.id) return null;
    await ensureOpen();
    return db.transaction('rw', historyTables(), async () => {
      actorHandle?.assertCurrent?.();
      const existing = await db.table(STORES.CUSTOMERS).get(customer.id);
      if (!existing) return null;
      const conflictCustomer = normalizeCustomerForLocal({
        ...existing,
        syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT,
        conflictReason: 'DUPLICATE_PHONE',
        pendingOperationId: null,
        conflictFields: [{
          field: 'phone',
          label: 'teléfono',
          reason: 'normalized_phone_owned_by_another_customer_id'
        }]
      }, existing, {
        syncStatus: CUSTOMER_SYNC_STATUS.CONFLICT,
        conflictReason: 'DUPLICATE_PHONE',
        pendingOperationId: null
      });
      delete conflictCustomer.phoneKey;

      actorHandle?.assertCurrent?.();
      await putCustomerDirectoryState(conflictCustomer, { preserveFinancial: true });
      const conflictId = `customer-phone-conflict:${existing.id}`;
      const priorConflict = await db.table(POS_SYNC_STORES.CONFLICTS).get(conflictId);
      const metadata = {
        source,
        localMigration: true,
        resolution: 'correct_contact_then_upsert',
        collidingCustomerIds: collidingCustomerIds.filter((id) => String(id) !== String(existing.id))
      };
      if (priorConflict) {
        await db.table(POS_SYNC_STORES.CONFLICTS).update(conflictId, {
          entityType: SYNC_ENTITY_TYPES.CUSTOMER,
          entityId: existing.id,
          conflictType: 'DUPLICATE_PHONE',
          status: 'pending',
          localPayload: conflictCustomer,
          serverPayload: null,
          metadata,
          resolvedAt: null
        });
      } else {
        await syncConflictService.saveConflict({
          id: conflictId,
          entityType: SYNC_ENTITY_TYPES.CUSTOMER,
          entityId: existing.id,
          conflictType: 'DUPLICATE_PHONE',
          localPayload: conflictCustomer,
          serverPayload: null,
          metadata,
          assertCurrent: () => actorHandle?.assertCurrent?.()
        });
      }
      actorHandle?.assertCurrent?.();
      return conflictCustomer;
    });
  },

  async hasPendingLocalMigrationPhoneConflict(customerId) {
    if (!customerId) return false;
    await ensureOpen();
    const conflict = await db.table(POS_SYNC_STORES.CONFLICTS).get(`customer-phone-conflict:${customerId}`);
    return Boolean(
      conflict?.conflictType === 'DUPLICATE_PHONE'
      && conflict?.status === 'pending'
      && (conflict?.serverPayload === null || conflict?.serverPayload === undefined)
      && conflict?.metadata?.localMigration === true
      && conflict?.metadata?.resolution === 'correct_contact_then_upsert'
    );
  },

  async getAllActiveCustomers() {
    await ensureOpen();
    const rows = await db.table(STORES.CUSTOMERS).toArray();
    return rows.filter(isCustomerVisible);
  }
};

export default customerLocalRepository;
