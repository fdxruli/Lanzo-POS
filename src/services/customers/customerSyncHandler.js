import { db } from '../db/dexie';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import Logger from '../Logger';
import { useAppStore } from '../../store/useAppStore';
import { posSyncOrchestrator } from '../sync/posSyncOrchestrator';
import { syncConflictService } from '../sync/syncConflictService';
import { syncOutboxService } from '../sync/syncOutboxService';
import { syncMetaService } from '../sync/syncMetaService';
import {
  getLicenseKeyFromDetails,
  OUTBOX_STATUS,
  POS_SYNC_STORES,
  shouldDeferPosBootstrapStartHook,
  SYNC_ENTITY_TYPES,
  SYNC_LIMITS,
  SYNC_OPERATIONS
} from '../sync/syncConstants';
import { customerCloudRepository } from './customerCloudRepository';
import { assertCustomerReadContext, readCloudCustomerById } from './customerSnapshotReader';
import { customerLocalRepository } from './customerLocalRepository';
import { normalizeCustomerServerVersion } from '../db/customerServerVersion';
import { generateIdempotencyKey } from '../sync/idempotency';
import { getCustomerPhoneValidationError } from '../db/customerPhoneUtils';
import { isLocalTenantAccessError } from '../tenant/localTenantGuard';
import { hasCurrentActorPermission } from '../sync/actorPermission';
import { durableSnapshotService, buildSnapshotContextId } from '../sync/durableSnapshotService';
import {
  validateCustomerCreditLimitMoney,
  validateDirectoryCreditLimitEdit,
  validateQuickAddCreditLimit
} from './customerCreditLimit';
import {
  cloudCustomerToLocal,
  localCustomerToCloudPayload
} from './customerMapper';
import {
  buildCustomerRetryLimitConflicts,
  reconcileCustomerDirectoryEdit
} from './customerDirectoryReconciliation';

const CUSTOMER_LAST_CHANGE_SEQ_KEY = 'customers_last_change_seq';
const CONFLICT_CODES = new Set(['VERSION_CONFLICT', 'CUSTOMER_DELETED', 'DUPLICATE_PHONE']);

let registered = false;

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const notifyCustomersChanged = () => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('lanzo:customers-sync-updated'));
};

const getRuntimeLicenseKey = () => getLicenseKeyFromDetails(useAppStore.getState()?.licenseDetails);
const canSyncCustomers = () => hasCurrentActorPermission('customers');

const normalizeChangeSeq = (response, fallback = 0) => {
  const value = Number(response?.latest_change_seq ?? response?.latestChangeSeq ?? response?.change_seq ?? fallback);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const getExpectedVersion = (operation = {}) => {
  const value = operation?.payload?.expectedVersion ?? operation?.payload?.expected_version;
  if (value === 0 && operation?.metadata?.createOnly === true) return 0;
  return normalizeCustomerServerVersion(value);
};

// Fence late responses by claim and commit the projection and terminal state
// together. If either write fails the original key remains replayable.
const completeClaim = async ({ operation, actorHandle, status, response, apply }) => {
  const assertCurrent = () => assertCustomerReadContext(operation.licenseKey, actorHandle);
  if (!operation.claimToken) return apply();
  const table = db.table(POS_SYNC_STORES.OUTBOX);
  return db.transaction('rw', [table, ...customerLocalRepository.pendingWriteTables()], async () => {
    const current = await table.get(operation.id);
    assertCurrent();
    if (current?.status !== OUTBOX_STATUS.PROCESSING || current.licenseKey !== operation.licenseKey
        || current.claimToken !== operation.claimToken || current.idempotencyKey !== operation.idempotencyKey) {
      throw new Error('CUSTOMER_OUTBOX_CLAIM_CHANGED');
    }
    const applied = await apply();
    assertCurrent();
    await table.update(operation.id, status === OUTBOX_STATUS.SYNCED
      ? { status, result: response, lastError: null, syncedAt: new Date().toISOString() }
      : { status, conflictPayload: response, lastError: response.code, updatedAt: new Date().toISOString() });
    return applied;
  });
};

const savePushConflict = async ({ operation, response, actorHandle, baseline = null, proposed = null, current = null, conflicts = [] }) => {
  assertCustomerReadContext(operation.licenseKey, actorHandle);
  const conflictType = response?.code || 'CUSTOMER_SYNC_CONFLICT';

  const conflict = { ...response, fieldConflicts: conflicts, currentCustomer: current };
  await completeClaim({ operation, actorHandle, status: OUTBOX_STATUS.CONFLICT, response: conflict, apply: async () => {
    await syncConflictService.saveConflict({
      entityType: SYNC_ENTITY_TYPES.CUSTOMER,
      entityId: operation?.entityId || response?.customer?.id || 'unknown',
      conflictType,
      localPayload: operation?.payload || operation || null,
      serverPayload: current || response?.customer || response || null,
      assertCurrent: () => assertCustomerReadContext(operation.licenseKey, actorHandle),
      metadata: {
        source: 'customerSyncHandler.pushOperation',
        directoryFieldsOnly: true,
        outboxId: operation?.id || null
      }
    });

    if (operation?.entityId && (proposed || response?.customer || current)) {
      const local = proposed || await customerLocalRepository.getCustomerById(operation.entityId);
      if (local) {
        await customerLocalRepository.markConflict(local, conflictType, {
          serverCustomer: current || response?.customer || null,
          baselineCustomer: baseline,
          conflicts,
          preservePendingOperation: false,
          expectedPendingOperationId: operation.id,
          actorHandle
        });
      }
    }
  } });
  return conflict;
};

const getConflictCustomer = async ({ response, licenseKey, customerId, actorHandle }) => {
  assertCustomerReadContext(licenseKey, actorHandle);
  if (response?.customer?.id === customerId) return cloudCustomerToLocal(response.customer);
  if (response?.customer?.id) throw new Error('CUSTOMER_SNAPSHOT_IDENTITY_MISMATCH');
  const found = await readCloudCustomerById({ licenseKey, customerId, actorHandle });
  assertCustomerReadContext(licenseKey, actorHandle);
  return found ? cloudCustomerToLocal(found) : null;
};

const directoryPayloadToCustomer = (payload = {}, expectedVersion = null) => ({
  id: payload.id,
  name: payload.name || '',
  phone: payload.phone || '',
  address: payload.address || '',
  creditLimit: payload.credit_limit ?? payload.creditLimit ?? 0,
  serverVersion: normalizeCustomerServerVersion(expectedVersion)
});

const validateRebasedCustomer = (customer, operation, referenceCustomer) => {
  const fieldErrors = {};
  if (!String(customer?.name || '').trim()) fieldErrors.name = 'El nombre del cliente no puede estar vacío.';
  const phoneError = getCustomerPhoneValidationError(customer?.phone);
  if (phoneError) fieldErrors.phone = phoneError;

  const context = operation?.metadata?.creditLimitContext;
  const limit = context === 'directory'
    ? validateDirectoryCreditLimitEdit(customer?.creditLimit, referenceCustomer?.creditLimit)
    : context === 'quick_add'
      ? validateQuickAddCreditLimit(customer?.creditLimit, operation?.metadata?.minimumCreditLimit ?? 0)
      : validateCustomerCreditLimitMoney(customer?.creditLimit);
  if (!limit.valid) fieldErrors.creditLimit = limit.error;
  return { valid: Object.keys(fieldErrors).length === 0, fieldErrors, customer: limit.valid ? { ...customer, creditLimit: limit.value } : customer };
};

export const customerSyncHandler = {
  actorPermission: 'customers',

  async onStart({ licenseKey, reason = 'manual', force = false } = {}) {
    if (!licenseKey || !isOnline()) return { skipped: true };
    if (!canSyncCustomers()) return { skipped: true, reason: 'actor_permission_missing' };

    if (shouldDeferPosBootstrapStartHook(reason, { force })) {
      Logger.log('[Customers/Sync] Migracion inicial diferida por bootstrap inteligente.');
      return { skipped: true, deferred: true, reason: 'bootstrap_deferred_snapshot' };
    }

    try {
      const actorHandle = actorRuntimeController.capture('customers');
      const { customerMigrationService } = await import('./customerMigrationService');
      const migrationResult = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey, actorHandle });
      actorHandle.assertCurrent();
      if (migrationResult?.success && !migrationResult?.skipped) notifyCustomersChanged();
      if (migrationResult?.blocked) {
        Logger.warn('[Customers/Sync] Migracion inicial bloqueada:', migrationResult);
      }
      return migrationResult;
    } catch (error) {
      if (isLocalTenantAccessError(error)) throw error;
      Logger.warn('[Customers/Sync] Migracion inicial fallo sin bloquear app:', error);
      return { success: false, error };
    }
  },

  async onEvents(events = [], { licenseKey: capturedLicenseKey = null, force = false } = {}) {
    const licenseKey = capturedLicenseKey || getRuntimeLicenseKey();
    if (!licenseKey) return { applied: 0, skipped: true, reason: 'context_invalidated' };
    if (!isOnline()) return { applied: 0, skipped: true, reason: 'offline' };
    if (!canSyncCustomers()) return { applied: 0, skipped: true, reason: 'actor_permission_missing' };
    const actorHandle = actorRuntimeController.capture('customers');

    const hasCustomerEvents = events.some((event) => (event.entity_type || event.entityType) === SYNC_ENTITY_TYPES.CUSTOMER);
    if (events.length > 0 && !hasCustomerEvents) {
      return { applied: 0, skipped: true, reason: 'module_not_applicable' };
    }

    const snapshotContextId = buildSnapshotContextId({
      licenseKey, streamKey: 'customers', scope: { includeDeleted: true, customerId: null }, actorHandle
    });
    if (await durableSnapshotService.isActive({
      licenseKey, streamKey: 'customers', contextId: snapshotContextId
    })) {
      if (!force) return { applied: 0, syncDeferred: true, reason: 'snapshot_resume_scheduled' };
      const { customerMigrationService } = await import('./customerMigrationService');
      const resumed = await customerMigrationService.pullFullSnapshot(licenseKey, actorHandle);
      actorHandle.assertCurrent();
      if (resumed?.success !== true) return { applied: 0, syncDeferred: true, reason: 'snapshot_resume_pending' };
    }

    let sinceChangeSeq = await durableSnapshotService.getRecoveryStartSeq({
      licenseKey,
      streamKey: 'customers',
      contextId: snapshotContextId,
      cursorKey: CUSTOMER_LAST_CHANGE_SEQ_KEY,
      fallback: 0
    });
    actorHandle.assertCurrent();

    let hasMore = true;
    let applied = 0;
    let syncDeferred = false;

    while (hasMore) {
      const pageSinceChangeSeq = sinceChangeSeq;
      const response = await customerCloudRepository.pullCustomerChanges({
        licenseKey,
        sinceChangeSeq: pageSinceChangeSeq,
        limit: SYNC_LIMITS.DEFAULT_PULL_LIMIT,
        actorHandle
      });
      actorHandle.assertCurrent();

      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CUSTOMER_CHANGES_PULL_FAILED');
        error.code = response.code || 'CUSTOMER_CHANGES_PULL_FAILED';
        error.retryable = response.retryable === true;
        error.response = response;
        throw error;
      }
      syncDeferred = syncDeferred || response?.sync_deferred === true || response?.syncDeferred === true;

      const customers = Array.isArray(response.customers) ? response.customers : [];
      const appliedCustomers = await customerLocalRepository.applyCloudCustomers(customers, { actorHandle });
      if (appliedCustomers.length !== customers.length) throw new Error('CUSTOMER_LOCAL_APPLY_INCOMPLETE');
      applied += appliedCustomers.length;

      const latestChangeSeq = normalizeChangeSeq(response, pageSinceChangeSeq);
      actorHandle.assertCurrent();
      // This page is committed. A later page may fail, so notify before its
      // cursor makes a retry skip these already-applied customers.
      if (appliedCustomers.length > 0) notifyCustomersChanged();
      if (latestChangeSeq > pageSinceChangeSeq) {
        const advanced = await syncMetaService.advanceMeta(CUSTOMER_LAST_CHANGE_SEQ_KEY, latestChangeSeq, { licenseKey });
        if (!Number.isSafeInteger(advanced) || advanced < latestChangeSeq) {
          throw new Error('POS_SYNC_CURSOR_PERSIST_FAILED');
        }
        // Keep the read cursor at the page boundary during a reconciliation;
        // advanceMeta may return a larger pre-existing durable cursor.
        sinceChangeSeq = latestChangeSeq;
        actorHandle.assertCurrent();
      }

      hasMore = Boolean(response.has_more || response.hasMore) && latestChangeSeq > 0;
      if (latestChangeSeq <= pageSinceChangeSeq) {
        hasMore = false;
      }
    }

    const recoveryComplete = await durableSnapshotService.completeRecovery({
      licenseKey,
      streamKey: 'customers',
      contextId: snapshotContextId,
      cursorKey: CUSTOMER_LAST_CHANGE_SEQ_KEY,
      latestChangeSeq: sinceChangeSeq,
      hasMore,
      syncDeferred
    });
    syncDeferred = syncDeferred || recoveryComplete === false;
    // A directory can become confirmed even when the recovery delta is empty.
    // Notify after the durable marker is committed, not just after row writes.
    if (recoveryComplete === true) {
      assertCustomerReadContext(licenseKey, actorHandle);
      notifyCustomersChanged();
    }

    return { applied, latestChangeSeq: sinceChangeSeq, syncDeferred };
  },

  canPushOperation: canSyncCustomers,
  completesClaim: true,

  async pushOperation(operation, { actorHandle = actorRuntimeController.capture('customers') } = {}) {
    const licenseKey = operation?.licenseKey;
    if (!licenseKey) {
      throw new Error('CUSTOMER_OUTBOX_LICENSE_REQUIRED');
    }
    if (!canSyncCustomers()) {
      throw new Error('CUSTOMER_PERMISSION_REQUIRED');
    }

    assertCustomerReadContext(licenseKey, actorHandle);
    if (operation.actorSensitivity === 'actor_bound' && operation.originActorKey !== actorHandle.actorKey) {
      throw Object.assign(new Error('CUSTOMER_OUTBOX_ACTOR_MISMATCH'), { retryable: false });
    }
    if (!operation.entityId || operation.payload?.customer?.id !== operation.entityId) {
      throw Object.assign(new Error('CUSTOMER_OUTBOX_IDENTITY_MISMATCH'), { retryable: false });
    }
    let currentOperation = operation;
    let expectedVersion = getExpectedVersion(currentOperation);
    let idempotencyKey = currentOperation?.idempotencyKey || currentOperation?.id;
    const op = operation?.operation;

    let response;

    if (op === SYNC_OPERATIONS.DELETE) {
      response = await customerCloudRepository.deleteCustomer({
        licenseKey,
        customerId: operation.entityId,
        expectedVersion,
        idempotencyKey,
        actorHandle
      });
    } else {
      const queuedCustomer = operation?.payload?.customer || {};
      const creditLimitContext = operation?.metadata?.creditLimitContext;
      const queuedCustomerData = directoryPayloadToCustomer(queuedCustomer, expectedVersion);
      const fieldErrors = {};
      if (!String(queuedCustomerData.name || '').trim()) {
        fieldErrors.name = 'El nombre del cliente no puede estar vacío.';
      }
      const queuedPhoneError = getCustomerPhoneValidationError(queuedCustomerData.phone);
      if (queuedPhoneError) fieldErrors.phone = queuedPhoneError;
      const baseCustomer = operation?.payload?.baseCustomer;
      const hasValidBase = expectedVersion !== null && baseCustomer?.id === operation?.entityId
        && queuedCustomer?.id === operation?.entityId;
      const limitValidation = creditLimitContext === 'directory'
        ? validateDirectoryCreditLimitEdit(queuedCustomer.credit_limit ?? queuedCustomer.creditLimit, hasValidBase ? (baseCustomer.credit_limit ?? baseCustomer.creditLimit) : undefined)
        : creditLimitContext === 'quick_add'
          ? validateQuickAddCreditLimit(queuedCustomer.credit_limit ?? queuedCustomer.creditLimit, operation?.metadata?.minimumCreditLimit ?? 0)
          : validateCustomerCreditLimitMoney(queuedCustomer.credit_limit ?? queuedCustomer.creditLimit);

      if (!limitValidation.valid) fieldErrors.creditLimit = limitValidation.error;
      if (operation?.payload?.baseCustomer && expectedVersion === null) {
        fieldErrors.serverVersion = 'No se pudo confirmar la versión Cloud de este cliente.';
      }

      if (Object.keys(fieldErrors).length > 0) {
        const invalidLimit = {
          success: false,
          code: fieldErrors.creditLimit ? 'INVALID_CUSTOMER_CREDIT_LIMIT' : 'INVALID_CUSTOMER_DIRECTORY_FIELDS',
          message: Object.values(fieldErrors)[0],
          fieldErrors
        };
        await savePushConflict({ operation, actorHandle, response: invalidLimit, proposed: queuedCustomerData });
        notifyCustomersChanged();
        return { conflict: invalidLimit };
      }

      response = await customerCloudRepository.upsertCustomer({
        licenseKey,
        customer: currentOperation?.payload?.customer,
        expectedVersion,
        idempotencyKey,
        actorHandle
      });
    }
    actorHandle.assertCurrent();

    if (response?.success === false) {
      if (CONFLICT_CODES.has(response.code)) {
        if (response.code === 'VERSION_CONFLICT' && op !== SYNC_OPERATIONS.DELETE) {
          const attempts = Number(currentOperation?.metadata?.reconciliationAttempts || 0);
          const baselinePayload = currentOperation?.payload?.baseCustomer;
          const localPayload = currentOperation?.payload?.customer;
          const baseline = baselinePayload
            ? directoryPayloadToCustomer(baselinePayload, expectedVersion)
            : null;
          const local = directoryPayloadToCustomer(localPayload, expectedVersion);
          const current = await getConflictCustomer({ response, licenseKey, customerId: currentOperation.entityId, actorHandle });

          if (current?.deletedAt || current?.deletedTimestamp) {
            const deleted = { ...response, code: 'CUSTOMER_DELETED', customer: current };
            await savePushConflict({ operation: currentOperation, actorHandle, response: deleted, baseline, proposed: local, current });
            notifyCustomersChanged();
            return { conflict: deleted };
          }

          if (attempts < 1 && baseline && current) {
            const merged = reconcileCustomerDirectoryEdit({ baseline, local, cloud: current });
            if (merged.ok) {
              const validation = validateRebasedCustomer(merged.customer, currentOperation, current);
              const currentVersion = normalizeCustomerServerVersion(current.serverVersion ?? current.server_version);
              if (validation.valid && currentVersion !== null) {
                const rebasedPayload = {
                  ...currentOperation.payload,
                  customer: localCustomerToCloudPayload(validation.customer),
                  baseCustomer: localCustomerToCloudPayload(current),
                  expectedVersion: currentVersion
                };
                const rebasedKey = generateIdempotencyKey({
                  entityType: SYNC_ENTITY_TYPES.CUSTOMER,
                  operation: currentOperation.operation,
                  entityId: currentOperation.entityId,
                  prefix: 'customer-outbox-rebase'
                });
                assertCustomerReadContext(licenseKey, actorHandle);
                const rebased = await syncOutboxService.rebaseProcessingCustomerOperation(currentOperation.id, {
                  licenseKey,
                  expectedIdempotencyKey: idempotencyKey,
                  claimToken: currentOperation.claimToken,
                  idempotencyKey: rebasedKey,
                  payload: rebasedPayload,
                  metadata: { reconciliationAttempts: 1, previousAttempt: {
                    idempotencyKey, payload: currentOperation.payload, code: response.code
                  } }
                });
                currentOperation = rebased;
                expectedVersion = currentVersion;
                idempotencyKey = rebasedKey;
                assertCustomerReadContext(licenseKey, actorHandle);

                response = await customerCloudRepository.upsertCustomer({
                  licenseKey,
                  customer: rebasedPayload.customer,
                  expectedVersion,
                  idempotencyKey,
                  actorHandle
                });

                if (response?.success === false && response.code === 'VERSION_CONFLICT') {
                  const newest = await getConflictCustomer({ response, licenseKey, customerId: currentOperation.entityId, actorHandle });
                  const retryConflicts = newest
                    ? reconcileCustomerDirectoryEdit({ baseline: current, local: validation.customer, cloud: newest }).conflicts
                    : [];
                  const conflict = await savePushConflict({
                    operation: currentOperation,
                    actorHandle,
                    response: { ...response, code: 'CUSTOMER_RETRY_LIMIT_REACHED' },
                    baseline: current,
                    proposed: validation.customer,
                    current: newest,
                    conflicts: retryConflicts.length ? retryConflicts : buildCustomerRetryLimitConflicts({ baseline: current, local: validation.customer, cloud: newest || {} })
                  });
                  notifyCustomersChanged();
                  return { conflict };
                }
              } else {
                await savePushConflict({
                  operation: currentOperation,
                  actorHandle,
                  response: { success: false, code: 'INVALID_CUSTOMER_DIRECTORY_FIELDS', message: Object.values(validation.fieldErrors || {})[0] },
                  baseline,
                  proposed: local,
                  current
                });
                notifyCustomersChanged();
                return { conflict: { code: 'INVALID_CUSTOMER_DIRECTORY_FIELDS', fieldErrors: validation.fieldErrors } };
              }
            } else {
              const conflict = await savePushConflict({ operation: currentOperation, actorHandle, response, baseline, proposed: local, current, conflicts: merged.conflicts });
              notifyCustomersChanged();
              return { conflict };
            }
          } else {
            const conflicts = current && baseline
              ? buildCustomerRetryLimitConflicts({ baseline, local, cloud: current })
              : [];
            const conflict = await savePushConflict({ operation: currentOperation, actorHandle, response, baseline, proposed: local, current, conflicts });
            notifyCustomersChanged();
            return { conflict };
          }
        } else {
          const current = response.customer?.id ? cloudCustomerToLocal(response.customer) : null;
          const queuedCustomer = currentOperation?.payload?.customer || {};
          const proposed = directoryPayloadToCustomer(queuedCustomer, expectedVersion);
          const conflicts = response.code === 'DUPLICATE_PHONE'
            ? [{ field: 'phone', label: 'teléfono', proposedValue: proposed.phone, reason: 'duplicate_phone' }]
            : [];
          await savePushConflict({ operation: currentOperation, actorHandle, response, baseline: null, proposed, current, conflicts });
          notifyCustomersChanged();
          return { conflict: response };
        }
      }

      if (response?.success === false && CONFLICT_CODES.has(response.code)) {
        await savePushConflict({ operation: currentOperation, actorHandle, response });
        notifyCustomersChanged();
        return { conflict: response };
      }

      if (response?.success === false && response.code && response.code !== 'IDEMPOTENCY_PROCESSING' && response.retryable !== true) {
        const conflict = await savePushConflict({ operation: currentOperation, actorHandle, response,
          proposed: currentOperation.payload.baseCustomer && directoryPayloadToCustomer(currentOperation.payload.baseCustomer, expectedVersion) });
        notifyCustomersChanged();
        return { conflict };
      }
      if (response?.success === false) throw new Error(response.message || response.code || 'CUSTOMER_PUSH_FAILED');
    }

    assertCustomerReadContext(licenseKey, actorHandle);
    if (response?.success !== true || response.customer?.id !== currentOperation.entityId
        || (op === SYNC_OPERATIONS.DELETE && !(response.customer.deleted_at || response.customer.deletedAt))) {
      throw Object.assign(new Error('CUSTOMER_MUTATION_ACK_UNCONFIRMED'), {
        code: 'CUSTOMER_MUTATION_ACK_UNCONFIRMED',
        retryable: true
      });
    }
    await completeClaim({
      operation: currentOperation, actorHandle, status: OUTBOX_STATUS.SYNCED, response,
      apply: () => customerLocalRepository.applyCloudCustomer(response.customer, {
        actorHandle, source: 'mutation_ack', operationId: currentOperation.id
      })
    });

    // A write ACK confirms this mutation only; onEvents owns the customer read cursor.
    notifyCustomersChanged();
    return response;
  }
};

export const registerCustomerSyncHandler = () => {
  if (registered) return false;

  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.CUSTOMER, customerSyncHandler);
  registered = true;
  Logger.log('[Customers/Sync] Handler de clientes registrado.');
  return true;
};

registerCustomerSyncHandler();

export default customerSyncHandler;
