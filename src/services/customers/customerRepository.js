import { generateID, showMessageModal } from '../utils';
import { useAppStore } from '../../store/useAppStore';
import { DB_ERROR_CODES } from '../db/utils';
import { generateIdempotencyKey } from '../sync/idempotency';
import { syncConflictService } from '../sync/syncConflictService';
import { syncOutboxService } from '../sync/syncOutboxService';
import {
  getLicenseKeyFromDetails,
  isCloudPosSyncEnabled,
  OUTBOX_STATUS,
  SYNC_ENTITY_TYPES,
  SYNC_OPERATIONS
} from '../sync/syncConstants';
import { posSyncOrchestrator } from '../sync/posSyncOrchestrator';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { assertCustomerReadContext, readCloudCustomerById } from './customerSnapshotReader';
import { customerLocalRepository } from './customerLocalRepository';
import { normalizeCustomerServerVersion } from '../db/customerServerVersion';
import { normalizeCustomerDebtCents } from '../db/customerDebtIndex';
import { getCustomerPhoneValidationError, toIndexedPhoneKey } from '../db/customerPhoneUtils';
import { validateCustomerCreditLimitMoney, validateDirectoryCreditLimitEdit, validateQuickAddCreditLimit } from './customerCreditLimit';
import { hasCurrentActorPermission } from '../sync/actorPermission';
import { runWithLocalTenantSyncLease } from '../tenant/localTenantGuard';
import {
  CUSTOMER_SYNC_STATUS,
  cloudCustomerToLocal,
  localCustomerToCloudPayload,
  normalizeCustomerForLocal
} from './customerMapper';
import {
  buildCustomerRetryLimitConflicts,
  getCustomerDirectoryChangedFields,
  reconcileCustomerDirectoryEdit
} from './customerDirectoryReconciliation';

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const buildPhoneFieldError = (message = 'El telefono ya esta registrado para otro cliente.') => ({
  success: false,
  code: 'DUPLICATE_PHONE',
  fieldErrors: { phone: message },
  error: {
    code: DB_ERROR_CODES.CONSTRAINT_VIOLATION,
    details: { field: 'phone' },
    message
  },
  message
});

const getMode = () => {
  const state = useAppStore.getState();
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const cloudEnabled = Boolean(licenseKey && isCloudPosSyncEnabled(licenseDetails));

  return {
    appStatus: state?.appStatus,
    licenseDetails,
    licenseKey,
    cloudEnabled
  };
};

const normalizeCloudFailure = (response) => {
  const code = response?.code || response?.error?.code;
  if (code === 'CUSTOMER_DELETED') {
    return {
      success: false,
      code,
      message: 'Este cliente ya fue eliminado y no puede editarse.',
      error: { code, message: 'Este cliente ya fue eliminado y no puede editarse.' }
    };
  }
  const message = response?.message || 'No se pudo sincronizar cliente.';

  if (code === 'DUPLICATE_PHONE') {
    return buildPhoneFieldError(message);
  }
  if (code === 'VERSION_CONFLICT') {
    return {
      success: false,
      code,
      message: 'Este cliente tiene cambios recientes. Actualiza la lista antes de volver a eliminarlo.',
      error: { code, message: 'Este cliente tiene cambios recientes. Actualiza la lista antes de volver a eliminarlo.' }
    };
  }

  return {
    success: false,
    code,
    message,
    error: {
      code: code || 'CUSTOMER_CLOUD_ERROR',
      message,
      details: response || {}
    }
  };
};

const validateCustomerDirectoryResult = (customer, { creditLimitContext = 'directory', minimumCreditLimit = 0, referenceCustomer = null } = {}) => {
  const fieldErrors = {};
  if (!String(customer?.name || '').trim()) fieldErrors.name = 'El nombre del cliente no puede estar vacío.';
  const phoneError = getCustomerPhoneValidationError(customer?.phone);
  if (phoneError) fieldErrors.phone = phoneError;
  const limit = creditLimitContext === 'quick_add'
    ? validateQuickAddCreditLimit(customer?.creditLimit, minimumCreditLimit)
    : validateDirectoryCreditLimitEdit(customer?.creditLimit, referenceCustomer?.creditLimit);
  if (!limit.valid) fieldErrors.creditLimit = limit.error;

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    customer: limit.valid ? { ...customer, creditLimit: limit.value } : customer
  };
};

const getCloudCustomerById = async ({ licenseKey, customerId, actorHandle }) => {
  const found = await readCloudCustomerById({ licenseKey, customerId, actorHandle });
  return { customer: found ? cloudCustomerToLocal(found) : null, complete: true };
};

const saveCustomerConflict = async ({ baseline, proposed, current, conflicts, source, actorHandle, assertCloudContext, reason = 'VERSION_CONFLICT' }) => {
  const fieldConflicts = conflicts?.length
    ? conflicts
    : buildCustomerRetryLimitConflicts({ baseline, local: proposed, cloud: current });
  const safeLocalPayload = localCustomerToCloudPayload(proposed);
  const conflict = await syncConflictService.saveConflict({
    entityType: SYNC_ENTITY_TYPES.CUSTOMER,
    entityId: proposed.id,
    conflictType: reason,
    localPayload: {
      baselineCustomer: baseline ? localCustomerToCloudPayload(baseline) : null,
      customer: safeLocalPayload,
      expectedVersion: normalizeCustomerServerVersion(baseline?.serverVersion ?? baseline?.server_version)
    },
    serverPayload: current || null,
    assertCurrent: assertCloudContext,
    metadata: { source, directoryFieldsOnly: true }
  });

  await customerLocalRepository.markConflict(proposed, reason, {
    serverCustomer: current,
    baselineCustomer: baseline,
    conflicts: fieldConflicts,
    actorHandle
  });

  return {
    success: false,
    code: 'CUSTOMER_FIELDS_CONFLICT',
    message: 'Este cliente tiene cambios recientes. Revisa los campos indicados antes de guardar.',
    fieldConflicts,
    currentCustomer: current,
    conflictId: conflict?.id || null
  };
};

const makeDeletedCustomerResult = async ({ baseline, proposed, current, source, actorHandle, assertCloudContext }) => {
  await customerLocalRepository.markConflict(proposed, 'CUSTOMER_DELETED', {
    serverCustomer: current,
    baselineCustomer: baseline,
    conflicts: [],
    actorHandle
  });
  await syncConflictService.saveConflict({
    entityType: SYNC_ENTITY_TYPES.CUSTOMER,
    entityId: proposed.id,
    conflictType: 'CUSTOMER_DELETED',
    localPayload: { customer: localCustomerToCloudPayload(proposed) },
    serverPayload: current || null,
    assertCurrent: assertCloudContext,
    metadata: { source, directoryFieldsOnly: true }
  });
  return {
    success: false,
    code: 'CUSTOMER_DELETED',
    message: 'Este cliente ya fue eliminado y no puede editarse.'
  };
};

const enqueueCustomerOperation = async ({
  licenseKey,
  operation,
  customer,
  baseCustomer = null,
  cloudPayload,
  idempotencyKey,
  expectedVersion = null,
  creditLimitContext = 'directory',
  minimumCreditLimit = 0,
  reconciliationAttempts = 0,
  createOnly = false,
  actorHandle,
  localWrite
}) => syncOutboxService.enqueueOperation({
  licenseKey,
  entityType: SYNC_ENTITY_TYPES.CUSTOMER,
  operation,
  entityId: customer?.id || cloudPayload?.id,
  payload: {
    customer: cloudPayload,
    baseCustomer: baseCustomer ? localCustomerToCloudPayload(baseCustomer) : null,
    expectedVersion
  },
  idempotencyKey,
  actorSensitive: true,
  originActor: {
    actorType: actorHandle.actorType,
    actorId: actorHandle.actorId,
    actorKey: actorHandle.actorKey,
    actorGeneration: actorHandle.generation
  },
  localWrite,
  metadata: {
    phase: 'fase1_customers_directory',
    creditLimitContext,
    minimumCreditLimit,
    createOnly,
    reconciliationAttempts,
    queuedAt: new Date().toISOString()
  }
});

const persistCustomerMutation = async (mutation) => {
  const { licenseKey, actorHandle, customer, existingCustomer, idempotencyKey } = mutation;
  const assertCurrent = () => assertCustomerReadContext(licenseKey, actorHandle);
  let localResult;
  const queued = await enqueueCustomerOperation({
    ...mutation,
    localWrite: {
      tables: customerLocalRepository.pendingWriteTables(),
      apply: async () => {
        assertCurrent();
        localResult = await customerLocalRepository.saveCustomerLocal(customer, {
          existingCustomer,
          syncStatus: CUSTOMER_SYNC_STATUS.PENDING,
          pendingOperationId: idempotencyKey
        });
        assertCurrent();
        return localResult.success;
      }
    }
  });
  if (!queued) return localResult;

  return dispatchCustomerMutation(queued, {
    ...(localResult?.data || customer),
    syncStatus: CUSTOMER_SYNC_STATUS.PENDING,
    pendingOperationId: queued.id
  }, actorHandle);
};

const dispatchCustomerMutation = async (queued, customer, actorHandle) => {
  const { licenseKey } = queued;
  const assertCurrent = () => assertCustomerReadContext(licenseKey, actorHandle);
  const pending = {
    success: true, pending: true,
    data: customer,
    message: 'Cambios guardados en este dispositivo. Sincronización pendiente.'
  };
  if (!isOnline()) return pending;

  const isCurrent = () => {
    try { assertCurrent(); return true; } catch { return false; }
  };
  // The command is already durable even if local tenant access changes before claim.
  return runWithLocalTenantSyncLease({ license_key: licenseKey }, { reason: 'customer_immediate_dispatch' }, async () => {
    let claim;
    try {
      claim = await syncOutboxService.claimPendingOperation(queued, { licenseKey, isCurrent });
      if (!claim || !isCurrent()) return pending;
      const { customerSyncHandler } = await import('./customerSyncHandler');
      assertCurrent();
      const response = await customerSyncHandler.pushOperation(claim, { actorHandle });
      assertCurrent();
      if (response.conflict) {
        const conflict = response.conflict;
        if (conflict.fieldConflicts?.length && !['CUSTOMER_DELETED', 'DUPLICATE_PHONE'].includes(conflict.code)) {
          return {
            success: false, code: 'CUSTOMER_FIELDS_CONFLICT',
            message: 'Este cliente tiene cambios recientes. Revisa los campos indicados antes de guardar.',
            fieldConflicts: conflict.fieldConflicts, currentCustomer: conflict.currentCustomer
          };
        }
        return { ...normalizeCloudFailure(conflict), ...(conflict.fieldErrors ? { fieldErrors: conflict.fieldErrors } : {}) };
      }
      const data = await customerLocalRepository.getCustomerById(customer.id);
      assertCurrent();
      posSyncOrchestrator.pullIncremental('customer_mutation').catch(() => {});
      return { success: true, data, response };
    } catch {
      if (claim && isCurrent()) await syncOutboxService.releaseUnsentOperation(claim, { licenseKey });
      // Requeue the same message after an ambiguous response. A crash leaves the claim for expiry.
      return pending;
    }
  }).catch(() => pending);
};

export const customerRepository = {
  async listCustomersPage(options = {}) {
    return customerLocalRepository.listCustomersPage(options);
  },

  async getCustomerById(customerId) {
    return customerLocalRepository.getCustomerById(customerId);
  },

  async searchCustomers(query = '') {
    return customerLocalRepository.searchCustomers(query);
  },

  async saveCustomer(customerData, {
    existingCustomer: openedCustomer = null,
    creditLimitContext = 'directory',
    minimumCreditLimit = 0,
    resolutionAcknowledged = false
  } = {}) {
    const mode = getMode();
    if (mode.cloudEnabled && !hasCurrentActorPermission('customers')) {
      return {
        success: false,
        code: 'CUSTOMER_PERMISSION_REQUIRED',
        message: 'Tu usuario no tiene permiso para gestionar clientes.'
      };
    }
    let actorHandle = null;
    if (mode.cloudEnabled) {
      try {
        actorHandle = actorRuntimeController.capture('customers');
        assertCustomerReadContext(mode.licenseKey, actorHandle);
      } catch (error) {
        return { success: false, code: error?.code || 'CUSTOMER_PERMISSION_REQUIRED', message: error.message, error };
      }
    }
    const assertCloudContext = () => {
      if (actorHandle) assertCustomerReadContext(mode.licenseKey, actorHandle);
    };
    const isUpdate = Boolean(openedCustomer?.id);
    const id = openedCustomer?.id || customerData?.id || generateID('cust');
    const baseAtOpen = openedCustomer?.conflictCloudSnapshot || openedCustomer;
    const rawCreditLimit = Object.prototype.hasOwnProperty.call(customerData || {}, 'creditLimit')
      ? customerData.creditLimit
      : (baseAtOpen?.creditLimit ?? 0);
    const latestLocal = isUpdate ? await customerLocalRepository.getCustomerById(id) : null;
    const initialLimit = creditLimitContext === 'quick_add'
      ? validateQuickAddCreditLimit(rawCreditLimit, minimumCreditLimit)
      : validateDirectoryCreditLimitEdit(rawCreditLimit, latestLocal?.creditLimit);

    if (!initialLimit.valid) {
      // A newer local snapshot may carry a different limit than the open draft.
      // Do not treat the draft as an authoritative historical record; ask for
      // review instead of accepting it or disguising the collision as a step error.
      const proposedMoney = validateCustomerCreditLimitMoney(rawCreditLimit);
      const openedMoney = validateCustomerCreditLimitMoney(baseAtOpen?.creditLimit);
      const currentMoney = validateCustomerCreditLimitMoney(latestLocal?.creditLimit);
      if (mode.cloudEnabled && isUpdate && latestLocal && proposedMoney.valid && openedMoney.valid
        && currentMoney.valid && proposedMoney.cents === openedMoney.cents
        && openedMoney.cents !== currentMoney.cents) {
        return {
          success: false,
          code: 'CUSTOMER_FIELDS_CONFLICT',
          message: 'El límite cambió mientras editabas. Revisa el valor antes de guardar.',
          currentCustomer: latestLocal,
          fieldConflicts: [{ field: 'creditLimit', label: 'límite de crédito', baseValue: baseAtOpen.creditLimit, proposedValue: rawCreditLimit, currentValue: latestLocal.creditLimit, reason: 'overlapping_change' }]
        };
      }
      return {
        success: false,
        code: 'INVALID_CUSTOMER_CREDIT_LIMIT',
        fieldErrors: { creditLimit: initialLimit.error },
        message: initialLimit.error
      };
    }

    let baseline = baseAtOpen;
    const duplicatePhoneCorrected = isUpdate
      && latestLocal?.conflictReason === 'DUPLICATE_PHONE'
      && toIndexedPhoneKey(customerData?.phone) !== toIndexedPhoneKey(latestLocal.phone);
    const localMigrationConflictRepair = mode.cloudEnabled
      && duplicatePhoneCorrected
      && normalizeCustomerServerVersion(latestLocal?.serverVersion ?? latestLocal?.server_version) === null
      && !latestLocal?.latestCloudSnapshot?.id
      && !latestLocal?.conflictCloudSnapshot?.id
      && await customerLocalRepository.hasPendingLocalMigrationPhoneConflict(id);

    if (isUpdate && openedCustomer?.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT && !resolutionAcknowledged && !duplicatePhoneCorrected) {
      if (openedCustomer.conflictReason === 'DUPLICATE_PHONE') {
        return {
          success: false,
          code: 'DUPLICATE_PHONE',
          fieldErrors: { phone: 'El teléfono ya está registrado para otro cliente. Cámbialo para volver a guardar.' },
          message: 'El teléfono ya está registrado para otro cliente. Cámbialo para volver a guardar.'
        };
      }
      return {
        success: false,
        code: 'CUSTOMER_FIELDS_CONFLICT',
        message: 'Este cliente tiene cambios recientes. Revisa los campos indicados antes de guardar.',
        fieldConflicts: openedCustomer.conflictFields || [],
        currentCustomer: openedCustomer.conflictCloudSnapshot || openedCustomer.latestCloudSnapshot || null
      };
    }

    if (mode.cloudEnabled && isUpdate && latestLocal) {
      if (latestLocal.deletedAt || latestLocal.deletedTimestamp || latestLocal.isActive === false) {
        return {
          success: false,
          code: 'CUSTOMER_DELETED',
          message: 'Este cliente ya fue eliminado y no puede editarse.'
        };
      }
      if (latestLocal.syncStatus === CUSTOMER_SYNC_STATUS.PENDING) {
        return {
          success: false,
          code: 'CUSTOMER_SYNC_PENDING',
          message: 'Este cliente tiene cambios locales pendientes de sincronización. Espera a que se reconcilien y vuelve a guardar.'
        };
      }
      if (!resolutionAcknowledged && latestLocal.syncStatus === CUSTOMER_SYNC_STATUS.CONFLICT && !duplicatePhoneCorrected) {
        if (latestLocal.conflictReason === 'DUPLICATE_PHONE') {
          return {
            success: false,
            code: 'DUPLICATE_PHONE',
            fieldErrors: { phone: 'El teléfono ya está registrado para otro cliente. Cámbialo para volver a guardar.' },
            message: 'El teléfono ya está registrado para otro cliente. Cámbialo para volver a guardar.'
          };
        }
        return {
          success: false,
          code: latestLocal.conflictReason === 'CUSTOMER_DELETED' ? 'CUSTOMER_DELETED' : 'CUSTOMER_FIELDS_CONFLICT',
          message: latestLocal.conflictReason === 'CUSTOMER_DELETED'
            ? 'Este cliente ya fue eliminado y no puede editarse.'
            : 'Este cliente tiene cambios recientes. Revisa los campos indicados antes de guardar.',
          fieldConflicts: latestLocal.conflictFields || [],
          currentCustomer: latestLocal.conflictCloudSnapshot || latestLocal.latestCloudSnapshot || null
        };
      }
    }

    const localDebt = latestLocal?.debt
      ?? baseAtOpen?.debt
      ?? 0;
    const localDebtCents = latestLocal?.debtCents
      ?? latestLocal?.debt_cents
      ?? baseAtOpen?.debtCents
      ?? baseAtOpen?.debt_cents
      ?? normalizeCustomerDebtCents(localDebt);
    let candidate = normalizeCustomerForLocal({
      ...baseAtOpen,
      ...customerData,
      id,
      debt: localDebt,
      debtCents: localDebtCents,
      creditLimit: initialLimit.value
    }, baseAtOpen, {
      syncStatus: mode.cloudEnabled ? CUSTOMER_SYNC_STATUS.PENDING : CUSTOMER_SYNC_STATUS.LOCAL
    });

    const initialValidation = validateCustomerDirectoryResult(candidate, { creditLimitContext, minimumCreditLimit, referenceCustomer: latestLocal });
    if (!initialValidation.valid) {
      return {
        success: false,
        code: 'INVALID_CUSTOMER_DIRECTORY_FIELDS',
        fieldErrors: initialValidation.fieldErrors,
        message: Object.values(initialValidation.fieldErrors)[0]
      };
    }
    candidate = initialValidation.customer;

    if (!mode.cloudEnabled) {
      return customerLocalRepository.saveCustomerLocal(candidate, {
        existingCustomer: latestLocal || baseAtOpen,
        syncStatus: CUSTOMER_SYNC_STATUS.LOCAL
      });
    }

    let expectedVersion = isUpdate
      ? normalizeCustomerServerVersion(baseline?.serverVersion ?? baseline?.server_version)
      : null;

    if (isUpdate && latestLocal?.syncStatus === CUSTOMER_SYNC_STATUS.SYNCED) {
      const localVersion = normalizeCustomerServerVersion(latestLocal.serverVersion ?? latestLocal.server_version);
      const openedVersion = normalizeCustomerServerVersion(baseline?.serverVersion ?? baseline?.server_version);
      const localDirectoryChanged = getCustomerDirectoryChangedFields(baseline || {}, latestLocal).length > 0;
      if (localVersion !== null && (localVersion > (openedVersion ?? 0) || localDirectoryChanged)) {
        const merged = reconcileCustomerDirectoryEdit({ baseline, local: candidate, cloud: latestLocal });
        if (!merged.ok) {
          return saveCustomerConflict({
            actorHandle,
            assertCloudContext,
            baseline,
            proposed: candidate,
            current: latestLocal,
            conflicts: merged.conflicts,
            source: 'customerRepository.local_snapshot_reconcile'
          });
        }
        baseline = latestLocal;
        expectedVersion = localVersion;
        candidate = normalizeCustomerForLocal({
          ...merged.customer,
          debt: latestLocal.debt,
          debtCents: latestLocal.debtCents ?? latestLocal.debt_cents
        }, latestLocal, { syncStatus: CUSTOMER_SYNC_STATUS.PENDING });
      }
    }

    if (isUpdate && expectedVersion === null && !localMigrationConflictRepair) {
      if (!isOnline()) {
        return {
          success: false,
          code: 'CUSTOMER_VERSION_REQUIRED',
          message: 'No se puede guardar esta edición sin confirmar la versión Cloud. Conéctate y sincroniza clientes antes de reintentar.'
        };
      }

      try {
        const snapshot = await getCloudCustomerById({ licenseKey: mode.licenseKey, customerId: id, actorHandle });
        if (!snapshot.complete) throw new Error('CUSTOMER_SNAPSHOT_INCOMPLETE');
        if (!snapshot.customer) {
          return {
            success: false,
            code: 'CUSTOMER_NOT_IN_CLOUD',
            message: 'No se encontró la versión Cloud de este cliente. La edición no se guardó para evitar recrear un registro.'
          };
        }
        if (snapshot.customer.deletedAt || snapshot.customer.deletedTimestamp) {
          return makeDeletedCustomerResult({
            actorHandle,
            assertCloudContext,
            baseline,
            proposed: candidate,
            current: snapshot.customer,
            source: 'customerRepository.version_snapshot'
          });
        }
        const merged = reconcileCustomerDirectoryEdit({ baseline, local: candidate, cloud: snapshot.customer });
        if (!merged.ok) {
          return saveCustomerConflict({
            actorHandle,
            assertCloudContext,
            baseline,
            proposed: candidate,
            current: snapshot.customer,
            conflicts: merged.conflicts,
            source: 'customerRepository.version_snapshot'
          });
        }
        baseline = snapshot.customer;
        expectedVersion = normalizeCustomerServerVersion(snapshot.customer.serverVersion ?? snapshot.customer.server_version);
        candidate = normalizeCustomerForLocal({ ...merged.customer, debt: snapshot.customer.debt, debtCents: snapshot.customer.debtCents }, snapshot.customer);
      } catch (error) {
        return {
          success: false,
          code: 'CUSTOMER_VERSION_UNAVAILABLE',
          message: 'No se pudo confirmar la versión actual del cliente. No se guardó ningún cambio; vuelve a intentarlo cuando haya conexión.',
          error
        };
      }
      if (expectedVersion === null) {
        return {
          success: false,
          code: 'CUSTOMER_VERSION_REQUIRED',
          message: 'No se recibió una versión Cloud válida. La edición no se guardó.'
        };
      }
    }

    const validatedCandidate = validateCustomerDirectoryResult(candidate, { creditLimitContext, minimumCreditLimit, referenceCustomer: baseline });
    if (!validatedCandidate.valid) {
      return {
        success: false,
        code: 'INVALID_CUSTOMER_DIRECTORY_FIELDS',
        fieldErrors: validatedCandidate.fieldErrors,
        message: Object.values(validatedCandidate.fieldErrors)[0]
      };
    }
    candidate = validatedCandidate.customer;

    const idempotencyKey = generateIdempotencyKey({
      entityType: SYNC_ENTITY_TYPES.CUSTOMER,
      operation: isUpdate ? SYNC_OPERATIONS.UPDATE : SYNC_OPERATIONS.CREATE,
      entityId: id,
      prefix: 'customer'
    });
    if (isUpdate && expectedVersion === null && !localMigrationConflictRepair) {
      return { success: false, code: 'CUSTOMER_VERSION_REQUIRED', message: 'No se pudo confirmar la versión Cloud del cliente.' };
    }

    return persistCustomerMutation({
      licenseKey: mode.licenseKey,
      operation: SYNC_OPERATIONS.UPSERT,
      customer: candidate,
      // A local migration collision has no Cloud base. Keep the canonical ID;
      // expectedVersion 0 makes the tenant-scoped RPC insert only if still absent.
      baseCustomer: localMigrationConflictRepair ? null : baseline,
      cloudPayload: localCustomerToCloudPayload(candidate),
      idempotencyKey,
      creditLimitContext,
      minimumCreditLimit,
      actorHandle,
      existingCustomer: latestLocal || baseline,
      createOnly: localMigrationConflictRepair,
      expectedVersion: localMigrationConflictRepair ? 0 : expectedVersion
    });
  },

  async retryCustomerMutation(customerId) {
    const { licenseKey, cloudEnabled } = getMode();
    if (!cloudEnabled || !isOnline()) {
      return { success: false, message: 'Conéctate a Cloud para volver a sincronizar.' };
    }
    const actorHandle = actorRuntimeController.capture('customers');
    const assertCurrent = () => assertCustomerReadContext(licenseKey, actorHandle);
    const isCurrent = () => {
      try { assertCurrent(); return true; } catch { return false; }
    };
    assertCurrent();
    const customer = await customerLocalRepository.getCustomerById(customerId);
    assertCurrent();
    if (customer?.syncStatus !== CUSTOMER_SYNC_STATUS.PENDING || !customer.pendingOperationId) {
      return { success: false, message: 'No se encontró un cambio pendiente para este cliente.' };
    }
    let queued = await syncOutboxService.getOperation(customer.pendingOperationId, { licenseKey });
    assertCurrent();
    if (queued?.entityType !== SYNC_ENTITY_TYPES.CUSTOMER || queued.entityId !== customerId || queued.originActorKey !== actorHandle.actorKey) {
      return { success: false, message: 'El operador de origen debe sincronizar este cambio.' };
    }
    if (queued.status === OUTBOX_STATUS.FAILED) {
      queued = await syncOutboxService.resumeFailedCustomerOperation(queued.id, {
        licenseKey, customerId, actorKey: actorHandle.actorKey, isCurrent
      });
    }
    if (!queued || ![OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING].includes(queued.status)) {
      return { success: false, message: 'El estado de la operación cambió. Actualiza el directorio.' };
    }
    return dispatchCustomerMutation(queued, customer, actorHandle);
  },

  async deleteCustomer(customerId) {
    const mode = getMode();
    const actorHandle = mode.cloudEnabled ? actorRuntimeController.capture('customers') : null;
    const assertCloudContext = () => assertCustomerReadContext(mode.licenseKey, actorHandle);
    if (actorHandle) assertCloudContext();
    const existingCustomer = await customerLocalRepository.getCustomerById(customerId);

    if (actorHandle) assertCloudContext();
    if (!existingCustomer) {
      return { success: false, message: 'El cliente ya no existe.' };
    }

    if (Number(existingCustomer.debtCents || 0) > 0 || Number(existingCustomer.debt || 0) > 0) {
      return { success: false, code: 'CUSTOMER_HAS_DEBT', message: 'No se puede eliminar un cliente con deuda pendiente.' };
    }

    if (!mode.cloudEnabled) {
      return customerLocalRepository.deleteCustomerLocal(customerId);
    }

    const idempotencyKey = generateIdempotencyKey({
      entityType: SYNC_ENTITY_TYPES.CUSTOMER,
      operation: SYNC_OPERATIONS.DELETE,
      entityId: customerId,
      prefix: 'customer'
    });
    const expectedVersion = normalizeCustomerServerVersion(existingCustomer.serverVersion ?? existingCustomer.server_version);

    if (expectedVersion === null) {
      return { success: false, code: 'CUSTOMER_VERSION_REQUIRED', message: 'Confirma la versión Cloud antes de archivar.' };
    }
    return persistCustomerMutation({
      licenseKey: mode.licenseKey,
      operation: SYNC_OPERATIONS.DELETE,
      customer: existingCustomer,
      baseCustomer: existingCustomer,
      cloudPayload: { id: customerId },
      idempotencyKey,
      expectedVersion,
      actorHandle,
      existingCustomer
    });
  },

  showAbonosCloudNoticeIfNeeded() {
    const mode = getMode();
    if (!mode.cloudEnabled) return false;

    showMessageModal(
      'En esta fase los clientes ya sincronizan en cloud, pero abonos/caja siguen siendo locales. La deuda cloud es lectura/cache hasta la fase de caja/abonos.',
      null,
      { type: 'info' }
    );
    return true;
  }
};

export default customerRepository;
