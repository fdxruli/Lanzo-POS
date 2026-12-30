import './syncDexieBootstrap';
import Dexie from 'dexie';
import { db, STORES } from '../db/dexie';
import Logger from '../Logger';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { generateIdempotencyKey } from './idempotency';
import {
  OUTBOX_STATUS,
  POS_SYNC_STORES,
  RETRY_CONFIG,
  SYNC_ENTITY_TYPES,
  SYNC_OPERATIONS,
  SYNC_LIMITS
} from './syncConstants';
import {
  assertLocalTenantSyncAccess,
  isLocalTenantAccessError,
  runWithLocalTenantSyncLease
} from '../tenant/localTenantGuard';
import {
  LOCAL_TENANT_ERROR_CODES,
  LocalTenantAccessError
} from '../tenant/localTenantPolicy';

const nowIso = () => new Date().toISOString();
const LEGACY_ACTOR_BOUND_ENTITY_TYPES = new Set([SYNC_ENTITY_TYPES.SALE]);
const PROTOCOL_FAMILY_ENTITIES = Object.freeze({
  customer_directory: new Set([SYNC_ENTITY_TYPES.CUSTOMER]),
  customer_credit: new Set([
    SYNC_ENTITY_TYPES.CUSTOMER_LEDGER,
    SYNC_ENTITY_TYPES.CUSTOMER_CREDIT,
    SYNC_ENTITY_TYPES.CUSTOMER_PAYMENT,
    SYNC_ENTITY_TYPES.CASH_MOVEMENT,
    SYNC_ENTITY_TYPES.CASH_SESSION
  ]),
  financial_operations: new Set([
    SYNC_ENTITY_TYPES.SALE,
    SYNC_ENTITY_TYPES.SALE_CANCELLATION
  ])
});

export const getCloudSyncProtocolFamilyForEntity = (entityType) => (
  Object.entries(PROTOCOL_FAMILY_ENTITIES)
    .find(([, entityTypes]) => entityTypes.has(entityType))?.[0] || null
);

const normalizeOriginActor = (originActor) => {
  if (!originActor?.actorKey) return null;
  return Object.freeze({
    actorType: originActor.actorType || null,
    actorId: originActor.actorId || null,
    actorKey: String(originActor.actorKey),
    actorGeneration: Number.isFinite(originActor.actorGeneration)
      ? originActor.actorGeneration
      : (Number.isFinite(originActor.generation) ? originActor.generation : null)
  });
};

const isActorBoundOutboxRow = (row) => (
  row?.actorSensitivity === 'actor_bound'
  || (
    !row?.actorSensitivity
    && LEGACY_ACTOR_BOUND_ENTITY_TYPES.has(row?.entityType)
  )
);

const hasBoundActorOrigin = (row) => (
  !isActorBoundOutboxRow(row)
  || (
    row?.actorOwnershipStatus === 'bound'
    && typeof row?.originActorKey === 'string'
    && row.originActorKey.length > 0
  )
);

export const buildSyncOutboxRecord = ({
  licenseKey,
  entityType,
  operation,
  entityId,
  payload = null,
  idempotencyKey = null,
  metadata = null,
  actorSensitive = false,
  originActor = null,
  createdAt = nowIso()
}) => {
  const resolvedIdempotencyKey = idempotencyKey || generateIdempotencyKey({ entityType, operation, entityId });
  const normalizedOrigin = normalizeOriginActor(originActor);
  const actorSensitivity = actorSensitive ? 'actor_bound' : 'tenant_shared';
  return {
    id: resolvedIdempotencyKey,
    licenseKey: licenseKey || null,
    entityType,
    operation,
    entityId: entityId || null,
    payload,
    status: OUTBOX_STATUS.PENDING,
    idempotencyKey: resolvedIdempotencyKey,
    attempts: 0,
    lastError: null,
    metadata,
    actorSensitivity,
    actorOwnershipStatus: actorSensitive
      ? (normalizedOrigin ? 'bound' : 'legacy_unresolved')
      : 'tenant_shared',
    originActorType: normalizedOrigin?.actorType || null,
    originActorId: normalizedOrigin?.actorId || null,
    originActorKey: normalizedOrigin?.actorKey || null,
    originActorGeneration: normalizedOrigin?.actorGeneration ?? null,
    createdAt,
    updatedAt: createdAt,
    nextRetryAt: null
  };
};

const ensureOpen = async () => {
  if (!db.isOpen()) {
    await db.open();
  }
};

const computeRetryAt = (attempts = 0) => {
  const delay = Math.min(
    RETRY_CONFIG.MAX_DELAY_MS,
    RETRY_CONFIG.BASE_DELAY_MS * Math.pow(2, Math.max(0, attempts - 1))
  );

  return new Date(Date.now() + delay).toISOString();
};

const pendingForTenant = (licenseKey) => db.table(POS_SYNC_STORES.OUTBOX)
  .where('[status+createdAt]')
  .between([OUTBOX_STATUS.PENDING, Dexie.minKey], [OUTBOX_STATUS.PENDING, Dexie.maxKey])
  .filter((row) => row.licenseKey === licenseKey && hasBoundActorOrigin(row));

const isDue = (row, now) => !row.nextRetryAt || Date.parse(row.nextRetryAt) <= now;

export const syncOutboxService = {
  async assertTenantAccess({ licenseKey = null } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_tenant_assertion' });
    return true;
  },

  async enqueueOperation({
    licenseKey,
    entityType,
    operation,
    entityId,
    payload = null,
    idempotencyKey = null,
    metadata = null,
    actorSensitive = false,
    captureCurrentActor = false,
    originActor = null,
    localWrite = null
  }) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }

    // Capture at enqueue creation time, never at later sync time. A retry may
    // deliberately pass actorSensitive=true without captureCurrentActor; that
    // produces legacy_unresolved and is held instead of stealing currentActor.
    const capturedHandle = actorSensitive && captureCurrentActor
      ? actorRuntimeController.capture()
      : null;
    const resolvedOriginActor = normalizeOriginActor(
      originActor
      || (capturedHandle && {
        actorType: capturedHandle.actorType,
        actorId: capturedHandle.actorId,
        actorKey: capturedHandle.actorKey,
        actorGeneration: capturedHandle.generation
      })
    );

    return runWithLocalTenantSyncLease(
      { license_key: licenseKey },
      { reason: 'outbox_enqueue' },
      async () => {
        await ensureOpen();
        capturedHandle?.assertCurrent();

        const createdAt = nowIso();
        const resolvedIdempotencyKey = idempotencyKey || generateIdempotencyKey({ entityType, operation, entityId });
        const table = db.table(POS_SYNC_STORES.OUTBOX);
        const persist = async () => {
          const existing = await table.get(resolvedIdempotencyKey);

          if (existing) {
            if (existing.licenseKey !== licenseKey) {
              throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
                reason: existing.licenseKey ? 'outbox_tenant_mismatch' : 'outbox_tenant_missing'
              });
            }
            // Idempotency never rewrites the origin actor of an existing row.
            return existing;
          }

          capturedHandle?.assertCurrent();
          const row = buildSyncOutboxRecord({
            licenseKey,
            entityType,
            operation,
            entityId,
            payload,
            idempotencyKey: resolvedIdempotencyKey,
            metadata,
            actorSensitive,
            originActor: resolvedOriginActor,
            createdAt
          });

          if (localWrite && !await localWrite.apply()) return null;
          await table.put(row);
          return row;
        };
        // The customer's pending projection and its message must survive
        // or roll back together, even when IndexedDB fails mid-write.
        return localWrite ? db.transaction('rw', [table, ...localWrite.tables], persist) : persist();
      }
    );
  },

  async markProcessing(id, { licenseKey = null } = {}) {
    await ensureOpen();
    await assertOperationOwnership(id, licenseKey);
    await db.table(POS_SYNC_STORES.OUTBOX).update(id, {
      status: OUTBOX_STATUS.PROCESSING,
      updatedAt: nowIso()
    });
  },

  // Claim the version selected by the drain. Another tab or a protocol pause
  // may have changed it since the pending batch was read.
  async claimPendingOperation(operation, { licenseKey, isCurrent }) {
    await ensureOpen();
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_claim' });
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    return db.transaction('rw', table, async () => {
      const row = await table.get(operation.id);
      if (!isCurrent() || !row || row.licenseKey !== licenseKey || !hasBoundActorOrigin(row)
        || row.status !== OUTBOX_STATUS.PENDING || !isDue(row, Date.now())
        || row.updatedAt !== operation.updatedAt || row.idempotencyKey !== operation.idempotencyKey) return null;

      const updatedAt = nowIso();
      const claimToken = generateIdempotencyKey({ prefix: 'claim', entityType: row.entityType, entityId: row.id });
      await table.update(row.id, { status: OUTBOX_STATUS.PROCESSING, updatedAt, claimToken, claimedAt: updatedAt });
      return { ...row, updatedAt, claimToken };
    });
  },

  async releaseUnsentOperation(operation, { licenseKey }) {
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_release_unsent' });
    return db.table(POS_SYNC_STORES.OUTBOX).where('id').equals(operation.id)
      .and((row) => row.licenseKey === licenseKey && row.status === OUTBOX_STATUS.PROCESSING
        && (operation.claimToken ? row.claimToken === operation.claimToken : row.updatedAt === operation.updatedAt))
      .modify({ status: OUTBOX_STATUS.PENDING, claimToken: null });
  },

  observeChanges(onChange) {
    const storePrefix = `idb://${db.name}/${POS_SYNC_STORES.OUTBOX}/`;
    // Dexie emits this event after commit, including transactional writers.
    const onMutation = (parts) => {
      if (Object.keys(parts).some((part) => part.startsWith(storePrefix))) onChange();
    };
    Dexie.on('storagemutated', onMutation);
    return () => Dexie.on.storagemutated.unsubscribe(onMutation);
  },

  async markSynced(id, result = null, { licenseKey = null, claimToken = null, idempotencyKey = null } = {}) {
    await ensureOpen();
    await assertOperationOwnership(id, licenseKey);
    const row = await db.table(POS_SYNC_STORES.OUTBOX).get(id);
    const resultIdempotencyKey = result?.idempotency_key ?? result?.idempotencyKey ?? null;
    if ((idempotencyKey && row?.idempotencyKey !== idempotencyKey)
      || (resultIdempotencyKey && row?.idempotencyKey !== resultIdempotencyKey)
      || (claimToken && (row?.status !== OUTBOX_STATUS.PROCESSING || row?.claimToken !== claimToken))) return false;
    if (row?.status === OUTBOX_STATUS.CONFLICT
      && row.conflictPayload?.code === 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED') return false;
    const updated = await db.table(POS_SYNC_STORES.OUTBOX).where('id').equals(id)
      .and((current) => current.licenseKey === licenseKey
        && (!idempotencyKey || current.idempotencyKey === idempotencyKey)
        && (!resultIdempotencyKey || current.idempotencyKey === resultIdempotencyKey)
        && (!claimToken || (current.status === OUTBOX_STATUS.PROCESSING && current.claimToken === claimToken))
        && !(current.status === OUTBOX_STATUS.CONFLICT
          && current.conflictPayload?.code === 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED'))
      .modify({
      status: OUTBOX_STATUS.SYNCED,
      result,
      remoteConfirmed: Boolean(result?.success === true && resultIdempotencyKey
        && resultIdempotencyKey === row?.idempotencyKey),
      localReconciliationPending: result?.localReconciliationPending === true
        || result?.clientLocalReconciliationPending === true,
      ...(result?.localProjectionStatus ? { localProjectionStatus: result.localProjectionStatus } : {}),
      lastError: null,
      updatedAt: nowIso(),
      syncedAt: nowIso()
    });
    return Boolean(updated);
  },

  async markFailed(id, error, { retry = true, licenseKey = null, onlyProcessing = false, claimToken = null } = {}) {
    await ensureOpen();
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    const row = await assertOperationOwnership(id, licenseKey);
    const attempts = Number(row?.attempts || 0) + 1;
    const shouldRetry = retry && attempts < RETRY_CONFIG.MAX_ATTEMPTS;

    const nextRetryAt = shouldRetry ? computeRetryAt(attempts) : null;
    const updated = await table.where('id').equals(id)
      .and((current) => current.licenseKey === licenseKey
        && (!onlyProcessing || current.status === OUTBOX_STATUS.PROCESSING)
        && (!claimToken || current.claimToken === claimToken))
      .modify({
        status: shouldRetry ? OUTBOX_STATUS.PENDING : OUTBOX_STATUS.FAILED,
        attempts,
        lastError: error?.message || String(error || 'Error desconocido'),
        nextRetryAt,
        updatedAt: nowIso()
      });
    return updated ? nextRetryAt : null;
  },

  async pauseForUpdateRequiredFamily(family, { licenseKey = null } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await ensureOpen();
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_pause_update_required' });
    const entityTypes = PROTOCOL_FAMILY_ENTITIES[family];
    if (!entityTypes) return 0;
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    const rows = await table.where('status').anyOf(OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING)
      .filter((row) => row.licenseKey === licenseKey && entityTypes.has(row.entityType))
      .toArray();
    const pausedAt = nowIso();
    for (const row of rows) {
      await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_pause_update_required_row' });
      await table.update(row.id, {
        status: OUTBOX_STATUS.UPDATE_REQUIRED,
        protocolFamily: family,
        lastError: 'CLOUD_CLIENT_UPDATE_REQUIRED',
        nextRetryAt: null,
        updatedAt: pausedAt
      });
    }
    return rows.length;
  },

  async resumeUpdateRequired(family, { licenseKey = null } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_resume_update_required' });
    await ensureOpen();
    const rows = await db.table(POS_SYNC_STORES.OUTBOX)
      .where('status')
      .equals(OUTBOX_STATUS.UPDATE_REQUIRED)
      .filter((row) => row.licenseKey === licenseKey && (!family || row.protocolFamily === family))
      .toArray();
    const resumedAt = nowIso();
    for (const row of rows) {
      await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_resume_update_required_row' });
      await db.table(POS_SYNC_STORES.OUTBOX).update(row.id, {
        status: OUTBOX_STATUS.PENDING,
        protocolFamily: null,
        lastError: null,
        nextRetryAt: null,
        updatedAt: resumedAt
      });
    }
    return rows.length;
  },

  async getUpdateRequiredSummary({ licenseKey = null } = {}) {
    if (!licenseKey) return [];
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_update_required_read' });
    await ensureOpen();
    const rows = await db.table(POS_SYNC_STORES.OUTBOX)
      .where('status')
      .equals(OUTBOX_STATUS.UPDATE_REQUIRED)
      .filter((row) => row.licenseKey === licenseKey)
      .toArray();
    const counts = new Map();
    for (const row of rows) {
      const family = row.protocolFamily || 'unknown';
      counts.set(family, (counts.get(family) || 0) + 1);
    }
    return Array.from(counts, ([family, count]) => ({ family, count }));
  },

  async markConflict(id, conflictPayload = null, { licenseKey = null, claimToken = null } = {}) {
    await ensureOpen();
    await assertOperationOwnership(id, licenseKey);
    await db.table(POS_SYNC_STORES.OUTBOX).where('id').equals(id)
      .and((row) => row.licenseKey === licenseKey
        && (!claimToken || (row.status === OUTBOX_STATUS.PROCESSING && row.claimToken === claimToken)))
      .modify({ status: OUTBOX_STATUS.CONFLICT, conflictPayload, updatedAt: nowIso() });
  },

  async getOperation(id, { licenseKey = null } = {}) {
    const row = await assertOperationOwnership(id, licenseKey);
    return row;
  },

  async listLaboratoryRemapConflicts({ licenseKey = null } = {}) {
    if (!licenseKey) throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, { reason: 'outbox_license_missing' });
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'laboratory_remap_reconciliation_read' });
    await ensureOpen();
    return db.table(POS_SYNC_STORES.OUTBOX).where('status').equals(OUTBOX_STATUS.CONFLICT)
      .filter((row) => row.licenseKey === licenseKey
        && row.entityType === SYNC_ENTITY_TYPES.PRODUCT
        && row.conflictPayload?.code === 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED')
      .toArray();
  },

  async confirmLaboratoryRemapProductSynced(id, {
    licenseKey = null, cloudProduct = null, localLaboratoryId = null, localLaboratoryName = null
  } = {}) {
    if (!licenseKey || !cloudProduct?.id) throw new Error('LABORATORY_REMAP_CONFIRMATION_INVALID');
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'laboratory_remap_reconciliation_write' });
    await ensureOpen();
    const outbox = db.table(POS_SYNC_STORES.OUTBOX);
    const products = db.table(STORES.MENU);
    return db.transaction('rw', [outbox, products], async () => {
      const row = await outbox.get(id);
      if (!row || row.licenseKey !== licenseKey || row.entityType !== SYNC_ENTITY_TYPES.PRODUCT
        || row.entityId !== cloudProduct.id || row.status !== OUTBOX_STATUS.CONFLICT
        || row.conflictPayload?.code !== 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED') {
        throw new Error('LABORATORY_REMAP_OUTBOX_STATE_CHANGED');
      }
      const product = await products.get(row.entityId);
      if (!product || (product.localMutationId !== row.idempotencyKey
        && product.pendingOperationId !== row.id && product.pendingOperationId !== row.idempotencyKey)) {
        throw new Error('LABORATORY_REMAP_LOCAL_PRODUCT_CHANGED');
      }
      await products.update(row.entityId, {
        syncStatus: 'synced',
        serverVersion: Number(cloudProduct.server_version ?? cloudProduct.serverVersion) || product.serverVersion,
        ...(localLaboratoryId ? {
          ...(Object.hasOwn(product, 'laboratoryId') ? { laboratoryId: localLaboratoryId } : {}),
          ...(Object.hasOwn(product, 'laboratory_id') ? { laboratory_id: localLaboratoryId } : {})
        } : {}),
        ...(localLaboratoryName ? {
          ...(Object.hasOwn(product, 'laboratory') ? { laboratory: localLaboratoryName } : {}),
          ...(Object.hasOwn(product, 'laboratorio') ? { laboratorio: localLaboratoryName } : {})
        } : {}),
        lastSyncedAt: nowIso(), pendingOperationId: null, localMutationId: null, conflictReason: null
      });
      await outbox.update(id, {
        status: OUTBOX_STATUS.SYNCED,
        result: { success: true, reconciled: true, idempotencyKey: row.idempotencyKey,
          serverVersion: Number(cloudProduct.server_version ?? cloudProduct.serverVersion) || null },
        lastError: null, syncedAt: nowIso(), updatedAt: nowIso()
      });
      return true;
    });
  },

  async requeueLaboratoryRemapProductOperation(id, {
    licenseKey = null, expectedIdempotencyKey, idempotencyKey, payload, cloudProduct = null,
    localLaboratoryId, localLaboratoryName, terminalStatus = OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH,
    reconciliation = {}
  } = {}) {
    if (!licenseKey || !expectedIdempotencyKey || !idempotencyKey || !payload?.product) {
      throw new Error('LABORATORY_REMAP_REQUEUE_INVALID');
    }
    if (![OUTBOX_STATUS.SYNCED, OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH].includes(terminalStatus)) {
      throw new Error('LABORATORY_REMAP_TERMINAL_STATUS_INVALID');
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'laboratory_remap_reconciliation_write' });
    await ensureOpen();
    const outbox = db.table(POS_SYNC_STORES.OUTBOX);
    const products = db.table(STORES.MENU);
    return runWithLocalTenantSyncLease({ license_key: licenseKey }, { reason: 'laboratory_remap_requeue' }, async () => (
      db.transaction('rw', [outbox, products], async () => {
        const row = await outbox.get(id);
        if (!row || row.licenseKey !== licenseKey || row.entityType !== SYNC_ENTITY_TYPES.PRODUCT
          || row.status !== OUTBOX_STATUS.CONFLICT
          || row.conflictPayload?.code !== 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED'
          || (row.idempotencyKey || row.id) !== expectedIdempotencyKey) {
          throw new Error('LABORATORY_REMAP_OUTBOX_STATE_CHANGED');
        }
        const product = await products.get(row.entityId);
        if (!product || (product.localMutationId !== expectedIdempotencyKey
          && product.pendingOperationId !== row.id && product.pendingOperationId !== expectedIdempotencyKey)) {
          throw new Error('LABORATORY_REMAP_LOCAL_PRODUCT_CHANGED');
        }
        if (await outbox.get(idempotencyKey)) throw new Error('LABORATORY_REMAP_NEW_KEY_COLLISION');
        const timestamp = nowIso();
        const localPatch = {
          ...(Object.hasOwn(product, 'laboratoryId') ? { laboratoryId: localLaboratoryId } : {}),
          ...(Object.hasOwn(product, 'laboratory_id') ? { laboratory_id: localLaboratoryId } : {}),
          ...(Object.hasOwn(product, 'laboratory') ? { laboratory: localLaboratoryName } : {}),
          ...(Object.hasOwn(product, 'laboratorio') ? { laboratorio: localLaboratoryName } : {}),
          syncStatus: 'pending', pendingOperationId: idempotencyKey, localMutationId: idempotencyKey,
          ...(cloudProduct ? { serverVersion: Number(cloudProduct.server_version ?? cloudProduct.serverVersion) || product.serverVersion } : {}),
          conflictReason: null
        };
        const nextOperation = {
          ...row, id: idempotencyKey, idempotencyKey, payload,
          status: OUTBOX_STATUS.PENDING, attempts: 0, lastError: null, nextRetryAt: null,
          claimToken: null, claimedAt: null, result: null, syncedAt: null,
          conflictPayload: null, createdAt: timestamp, updatedAt: timestamp,
          metadata: { ...(row.metadata || {}), laboratoryDependencyRemap: {
            ...(row.metadata?.laboratoryDependencyRemap || {}),
            fromId: row.conflictPayload?.previousLaboratoryId || null,
            toId: localLaboratoryId, idempotencyKeyRotated: true,
            outcome: 'cloud_reconciled', previousIdempotencyKey: expectedIdempotencyKey,
            ...reconciliation
          } }
        };
        await products.put({ ...product, ...localPatch });
        await outbox.add(nextOperation);
        await outbox.update(id, {
          status: terminalStatus,
          lastError: terminalStatus === OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH
            ? 'PHARMACY_LABORATORY_OUTBOX_REPLACED_AFTER_CLOUD_RECONCILIATION' : null,
          result: { reconciled: true, replacedBy: idempotencyKey, ...reconciliation },
          conflictPayload: { ...row.conflictPayload, resolved: true, replacedBy: idempotencyKey },
          updatedAt: timestamp
        });
        return nextOperation;
      })
    ));
  },

  async listOperationsForEntity({ licenseKey = null, entityType = null, entityId = null } = {}) {
    if (!licenseKey || !entityType || !entityId) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_entity_identity_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_entity_read' });
    await ensureOpen();
    const rows = await db.table(POS_SYNC_STORES.OUTBOX)
      .where('entityType')
      .equals(entityType)
      .filter((row) => row.entityId === entityId)
      .toArray();
    if (rows.some((row) => row.licenseKey !== licenseKey)) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_entity_tenant_mismatch'
      });
    }
    return rows;
  },

  async listConfirmedLocalReconciliationOperations({ licenseKey = null } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_confirmed_projection_read' });
    await ensureOpen();
    const entityTypes = new Set([
      SYNC_ENTITY_TYPES.CATEGORY,
      SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT,
      SYNC_ENTITY_TYPES.LABORATORY,
      SYNC_ENTITY_TYPES.PRODUCT,
      SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      SYNC_ENTITY_TYPES.INVENTORY_ENTRY
    ]);
    return db.table(POS_SYNC_STORES.OUTBOX).where('status').equals(OUTBOX_STATUS.SYNCED)
      .filter((row) => row.licenseKey === licenseKey
        && entityTypes.has(row.entityType)
        && row.remoteConfirmed === true
        && row.localReconciliationPending === true)
      .toArray();
  },

  async rebaseProcessingCustomerOperation(id, {
    licenseKey = null,
    expectedIdempotencyKey,
    claimToken,
    idempotencyKey,
    payload,
    metadata = {}
  } = {}) {
    await ensureOpen();
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    return runWithLocalTenantSyncLease(
      { license_key: licenseKey },
      { reason: 'outbox_customer_rebase' },
      async () => {
        await assertOperationOwnership(id, licenseKey);
        return db.transaction('rw', table, async () => {
          const row = await table.get(id);
          if (!row || row.licenseKey !== licenseKey || !hasBoundActorOrigin(row)) {
            throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
              reason: 'outbox_customer_rebase_ownership_changed'
            });
          }
          if (row.entityType !== SYNC_ENTITY_TYPES.CUSTOMER || row.operation !== SYNC_OPERATIONS.UPSERT) {
            throw new Error('CUSTOMER_OUTBOX_REBASE_ENTITY_MISMATCH');
          }
          if (row.status !== OUTBOX_STATUS.PROCESSING
            || (claimToken && row.claimToken !== claimToken)
            || row.idempotencyKey !== expectedIdempotencyKey
            || !idempotencyKey
            || idempotencyKey === expectedIdempotencyKey) {
            throw new Error('CUSTOMER_OUTBOX_REBASE_STATE_CHANGED');
          }

          const next = {
            ...row,
            idempotencyKey,
            payload,
            metadata: { ...(row.metadata || {}), ...metadata },
            updatedAt: nowIso()
          };
          await table.put(next);
          return next;
        });
      }
    );
  },

  async resumeFailedCustomerOperation(id, { licenseKey, customerId, actorKey, isCurrent }) {
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_customer_resume' });
    await ensureOpen();
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    return db.transaction('rw', table, async () => {
      const row = await table.get(id);
      if (!isCurrent() || row?.status !== OUTBOX_STATUS.FAILED || row.entityType !== SYNC_ENTITY_TYPES.CUSTOMER
          || row.licenseKey !== licenseKey || row.entityId !== customerId || row.originActorKey !== actorKey) return null;
      const next = { ...row, status: OUTBOX_STATUS.PENDING, attempts: 0, nextRetryAt: null, claimToken: null, updatedAt: nowIso() };
      await table.put(next);
      return next;
    });
  },

  async scheduleRetry(id, error = null, { licenseKey = null } = {}) {
    return this.markFailed(id, error || new Error('Retry programado'), { retry: true, licenseKey });
  },

  // Read-only recovery inspection. Include conflicted, processing and legacy
  // actor-unresolved rows: excluding them would falsely imply there is no
  // receipt to reconcile. Never change ownership or operation identity here.
  async listInventoryEntriesForRecovery({ licenseKey } = {}) {
    if (!licenseKey) throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
      reason: 'inventory_recovery_license_missing'
    });
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'inventory_recovery_outbox_read' });
    await ensureOpen();
    return db.table(POS_SYNC_STORES.OUTBOX).where('entityType')
      .equals(SYNC_ENTITY_TYPES.INVENTORY_ENTRY)
      .filter((row) => row.licenseKey === licenseKey)
      .toArray();
  },

  async getPendingOperations({
    limit = SYNC_LIMITS.DEFAULT_OUTBOX_LIMIT, licenseKey = null,
    canProcess = () => true, onFutureRetry = () => {}
  } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_read' });
    await ensureOpen();
    const now = Date.now();

    return pendingForTenant(licenseKey)
      .filter((row) => {
        if (!canProcess(row)) return false;
        if (isDue(row, now)) return true;
        const retryAt = Date.parse(row.nextRetryAt);
        if (Number.isFinite(retryAt)) onFutureRetry(retryAt);
        return false;
      })
      .limit(limit)
      .toArray();
  },

  async getNextStuckProcessingAt({
    thresholdMs = SYNC_LIMITS.STUCK_PROCESSING_MS,
    licenseKey = null
  } = {}) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_read' });
    await ensureOpen();
    const rows = await db.table(POS_SYNC_STORES.OUTBOX)
      .where('status')
      .equals(OUTBOX_STATUS.PROCESSING)
      .filter((row) => row.licenseKey === licenseKey)
      .toArray();
    const now = Date.now();
    const deadlines = rows
      .map((row) => Date.parse(row.updatedAt || row.createdAt || 0) + thresholdMs + 1)
      .filter(Number.isFinite);
    if (deadlines.length === 0) return null;
    return Math.max(now, Math.min(...deadlines));
  },

  async resetStuckProcessing(
    thresholdMs = SYNC_LIMITS.STUCK_PROCESSING_MS,
    { licenseKey = null } = {}
  ) {
    if (!licenseKey) {
      throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
        reason: 'outbox_license_missing'
      });
    }
    await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_reset' });

    try {
      await ensureOpen();
      const threshold = Date.now() - thresholdMs;
      const rows = await db.table(POS_SYNC_STORES.OUTBOX)
        .where('status')
        .equals(OUTBOX_STATUS.PROCESSING)
        .filter((row) => (
          (!licenseKey || row.licenseKey === licenseKey) &&
          Date.parse(row.updatedAt || row.createdAt || 0) < threshold
        ))
        .toArray();

      const updated = await Promise.all(rows.map((row) => {
        const isShadow = [SYNC_OPERATIONS.UPSERT_SHADOW, SYNC_OPERATIONS.CANCEL_SHADOW].includes(row.operation);
        const attempts = Number(row.attempts || 0) + 1;
        return db.table(POS_SYNC_STORES.OUTBOX).where('id').equals(row.id)
          .and((current) => current.licenseKey === licenseKey && current.status === OUTBOX_STATUS.PROCESSING
            && current.updatedAt === row.updatedAt && current.claimToken === row.claimToken)
          .modify({
            status: isShadow && attempts >= RETRY_CONFIG.MAX_ATTEMPTS ? OUTBOX_STATUS.FAILED : OUTBOX_STATUS.PENDING,
            ...(isShadow ? { attempts } : {}),
            claimToken: null,
            updatedAt: nowIso(),
            lastError: isShadow ? 'SHADOW_DISPATCH_LEASE_EXPIRED' : 'Operación regresada a pending por timeout local.'
          });
      }));

      return updated.reduce((total, count) => total + count, 0);
    } catch (error) {
      if (isLocalTenantAccessError(error)) throw error;
      Logger.warn('[PosSync/Outbox] No se pudo resetear processing atorado:', error);
      return 0;
    }
  }
};

const assertOperationOwnership = async (id, licenseKey) => {
  if (!licenseKey) {
    throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
      reason: 'outbox_license_missing'
    });
  }

  await assertLocalTenantSyncAccess({ license_key: licenseKey }, { reason: 'outbox_mutation' });
  const table = db.table(POS_SYNC_STORES.OUTBOX);
  const row = await table.get(id);
  if (!row || row.licenseKey !== licenseKey) {
    throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
      reason: row?.licenseKey ? 'outbox_tenant_mismatch' : 'outbox_tenant_missing'
    });
  }
  if (!hasBoundActorOrigin(row)) {
    throw new LocalTenantAccessError(LOCAL_TENANT_ERROR_CODES.SYNC_BLOCKED, {
      reason: 'outbox_actor_origin_unresolved'
    });
  }
  return row;
};

export default syncOutboxService;
