import {
  ACTOR_RUNTIME_ERROR_CODES,
  ACTOR_RUNTIME_STATUS,
  actorRuntimeController,
  ActorRuntimeError
} from './actorRuntimeController';
import { checkoutIntentsForOrders, isLinkedDirectDraft, isCheckoutPendingReview, matchesParkedDirectEvidence, isParkedCloudEcommerceReview, isParkedEcommerceFinancialReview } from '../financial/checkoutAttemptRecovery';

export const ACTOR_HANDOFF_PENDING_OPERATIONS = 'ACTOR_HANDOFF_PENDING_OPERATIONS';
export const ACTOR_HANDOFF_CHECKOUT_OWNED = 'ACTOR_HANDOFF_CHECKOUT_OWNED';

const pendingOperations = new Map();
const checkoutOwnership = new Map();
const activityListeners = new Set();
// The raw unlock is private and used solely to compensate this attempt's
// acquired lock. Re-registering discount wrappers must not turn compensation
// into a new protected request from the actor that has just lost authority.
const checkoutUnlockCompensations = new WeakMap();
let operationSequence = 0;
let guardsEnabled = false;
let operationalDb = null;
let operationalStores = null;
let activeOrdersRegistration = null;
let orderStoreRegistration = null;

const notifyActorOperationalActivity = () => activityListeners.forEach((listener) => {
  try { listener(); } catch { /* Activity observers must not interfere with operations. */ }
});

export const subscribeActorOperationalActivity = (listener) => {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
};

const nextOperationId = (label) => `${label}:${++operationSequence}`;

const toPendingSnapshot = (operation) => Object.freeze({
  id: operation.id,
  label: operation.label,
  actorKey: operation.handle.actorKey,
  actorGeneration: operation.handle.generation,
  tenantOpaqueId: operation.handle.tenant?.opaqueId || null,
  tenantGeneration: operation.handle.tenant?.generation ?? null,
  ...(operation.activitySource ? { activitySource: operation.activitySource } : {}),
  ...(operation.intentId ? { intentId: operation.intentId } : {}),
  startedAt: operation.startedAt
});

const toCheckoutSnapshot = (ownership) => Object.freeze({
  orderId: ownership.orderId,
  actorKey: ownership.actorKey || ownership.handle?.actorKey || null,
  actorGeneration: ownership.actorGeneration ?? ownership.handle?.generation ?? null,
  tenantOpaqueId: ownership.tenantOpaqueId || ownership.handle?.tenant?.opaqueId || null,
  tenantGeneration: ownership.tenantGeneration ?? ownership.handle?.tenant?.generation ?? null,
  acquiredAt: ownership.acquiredAt || null,
  persisted: ownership.persisted === true
});

export const getPendingActorOperations = () => Object.freeze(
  [...pendingOperations.values()].map(toPendingSnapshot)
);

export const getActorCheckoutOwnerships = () => Object.freeze(
  [...checkoutOwnership.values()].map(toCheckoutSnapshot)
);

export const configureActorOperationalPersistence = ({
  db,
  stores = null,
  salesStore = null
} = {}) => {
  // `db` is the fail-closed tenant runtime Proxy. Reading `db.table` here
  // would itself be a tenant operation, even though this function only saves
  // a provider for a later authenticated handoff. Keep registration import-
  // safe; the actual table access remains guarded in the real operation.
  if (!db) {
    throw new TypeError('Actor operational persistence requires a database table provider');
  }
  const resolvedSalesStore = salesStore || stores?.SALES;
  if (!resolvedSalesStore) {
    throw new TypeError('Actor operational persistence requires the SALES store name');
  }
  operationalDb = db;
  operationalStores = Object.freeze({
    ...(stores || {}),
    SALES: resolvedSalesStore
  });
  return true;
};

export const refreshPersistedActorCheckoutOwnership = async ({ tenant = null, expectedReviews = [], assertCurrent, verificationId } = {}) => {
  if (!operationalDb || !operationalStores?.SALES) {
    throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_LOCKED, {
      reason: 'actor_operational_persistence_not_configured'
    });
  }

  const sales = operationalDb.table(operationalStores.SALES);
  const readLocks = () => sales.filter(sale => (sale?.isLockedForCheckout === true
    || (sale?.status === 'open' && isLinkedDirectDraft(sale)))
    && !isParkedCloudEcommerceReview(sale)
    && !isParkedEcommerceFinancialReview(sale)).toArray();
  let activeSales = await readLocks();
  const candidates = activeSales.filter(isCheckoutPendingReview);
  let confirmed = [];
  if (candidates.length && tenant?.opaqueId && tenant?.databaseName) {
    try {
      const intents = operationalDb.table(operationalStores.FINANCIAL_INTENTS || 'financial_intents');
      // WebCrypto can outlive an IndexedDB transaction. Hash outside, then
      // compare the complete intent and recheck all locks in one snapshot.
      const { financialRequestHashV1, canonicalJsonV1 } = await import('../financial/financialCanonicalV1');
      const verified = new Map();
      for (const order of candidates) {
        const intent = await intents.get(order.checkoutFinancialIntentId);
        if (!matchesParkedDirectEvidence(order, intent, tenant)) continue;
        const { canonicalRequest, requestHash } = await financialRequestHashV1({
          operationType: intent.operationType, request: intent.requestPayload, actorKey: intent.originActorKey,
          cashSessionId: intent.cashSessionId, cashStationId: intent.cashStationId
        });
        if (requestHash === intent.requestHash && canonicalJsonV1(canonicalRequest) === canonicalJsonV1(intent.canonicalRequest)) {
          verified.set(order.id, { attempt: order.checkoutAttemptId, intent: canonicalJsonV1(intent) });
        }
      }
      const snapshot = await operationalDb.transaction('r', sales, intents, async () => {
        const locks = await readLocks();
        const idle = new Set();
        const linkedByOrder = locks.length ? await checkoutIntentsForOrders(intents, locks) : new Map();
        for (const order of locks) {
          const proof = verified.get(order.id);
          if (!proof || proof.attempt !== order.checkoutAttemptId) continue;
          const linked = linkedByOrder.get(order.id) || [];
          if (linked.length === 1 && matchesParkedDirectEvidence(order, linked[0], tenant)
            && canonicalJsonV1(linked[0]) === proof.intent) idle.add(order.id);
        }
        return { locks, idle };
      });
      const writing = getPendingActorOperations().some(op => op.tenantOpaqueId === tenant.opaqueId
        && op.id !== verificationId
        && ['sales.processSale', 'activeOrders.lockOrderForCheckout', 'financialIntent.recover', 'checkout.verify'].includes(op.label));
      confirmed = snapshot.locks.filter(order => snapshot.idle.has(order.id));
      activeSales = writing ? snapshot.locks : snapshot.locks.filter(order => !snapshot.idle.has(order.id));
    } catch { /* Keep ownership for every original lock on unverifiable evidence. */ }
  }
  assertCurrent?.();
  if (expectedReviews.some(expected => !confirmed.some(order => order.id === expected.id
    && order.checkoutAttemptId === expected.attempt && order.checkoutFinancialIntentId === expected.intent))) {
    throw new Error('CHECKOUT_REVIEW_UNVERIFIED');
  }
  const persistedIds = new Set(activeSales.map((sale) => sale.id).filter(Boolean));
  let changed = false;

  for (const [orderId, ownership] of checkoutOwnership.entries()) {
    if (
      ownership.persisted === true
      && (!tenant?.opaqueId || ownership.tenantOpaqueId === tenant.opaqueId)
      && !persistedIds.has(orderId)
    ) {
      checkoutOwnership.delete(orderId);
      changed = true;
    }
  }

  for (const sale of activeSales) {
    if (!sale?.id) continue;
    const existing = checkoutOwnership.get(sale.id);
    const actorKey = typeof sale.checkoutActorKey === 'string' && sale.checkoutActorKey.trim()
      ? sale.checkoutActorKey.trim()
      : null;
    const actorGeneration = Number.isFinite(sale.checkoutActorGeneration)
      ? sale.checkoutActorGeneration
      : null;

    if (existing?.handle && existing.handle.actorKey === actorKey) {
      checkoutOwnership.set(sale.id, {
        ...existing,
        persisted: true,
        actorKey,
        actorGeneration,
        tenantOpaqueId: tenant?.opaqueId || existing.tenantOpaqueId || existing.handle.tenant?.opaqueId || null,
        tenantGeneration: tenant?.generation ?? existing.tenantGeneration ?? existing.handle.tenant?.generation ?? null
      });
      changed = true;
      continue;
    }

    checkoutOwnership.set(sale.id, {
      orderId: sale.id,
      handle: null,
      actorKey,
      actorGeneration,
      tenantOpaqueId: tenant?.opaqueId || null,
      tenantGeneration: tenant?.generation ?? null,
      acquiredAt: sale.checkoutLockedAt || sale.updatedAt || null,
      persisted: true
    });
    changed = true;
  }

  if (changed) notifyActorOperationalActivity();

  return getActorCheckoutOwnerships();
};

// Historical unknown holds remain locked in SALES for financial safety, but
// that durable review is not an in-flight checkout. Drop only the in-memory
// actor ownership after verifying the persisted marker and confirming that no
// tenant checkout writer is active. This permits a safe PWA restart without
// unlocking or changing the protected row.
export const detachProtectedEcommerceReviewCheckoutOwnership = async ({
  orderId,
  generation,
  checkoutAttemptId = null,
  licenseIdentity = null,
  serverDeviceId = null,
  actorHandle
} = {}) => {
  if (!orderId || !generation || !actorHandle || typeof actorHandle.assertCurrent !== 'function'
    || !operationalDb || !operationalStores?.SALES) return false;
  actorHandle.assertCurrent('pos');
  const sale = await operationalDb.table(operationalStores.SALES).get(orderId);
  actorHandle.assertCurrent('pos');
  const historicalReview = sale?.isLockedForCheckout === true
    && sale.ecommerceFinancialReviewGeneration === generation
    && isParkedEcommerceFinancialReview(sale)
    && sale.ecommerceLicenseIdentity === licenseIdentity
    && sale.ecommerceFinancialReview?.licenseIdentity === licenseIdentity
    && sale.ecommerceFinancialReview?.protectedByActorKey === actorHandle.actorKey
    && typeof serverDeviceId === 'string' && serverDeviceId.length > 0
    && sale.ecommerceFinancialReview?.protectedByDeviceRef === serverDeviceId;
  const cloudReview = sale?.isLockedForCheckout === true
    && sale.ecommerceCloudAuthorityGeneration === generation
    && sale.checkoutAttemptId === checkoutAttemptId
    && sale.ecommerceLicenseIdentity === licenseIdentity
    && isParkedCloudEcommerceReview(sale)
    && sale.checkoutEcommerceReview?.actorKey === actorHandle.actorKey
    && sale.checkoutEcommerceReview?.deviceRef === actorHandle.deviceRef
    && sale.checkoutEcommerceReview?.tenantOpaqueId === actorHandle.tenant?.opaqueId
    && sale.checkoutEcommerceReview?.tenantDatabaseName === actorHandle.tenant?.databaseName;
  if (!historicalReview && !cloudReview) return false;
  if (getPendingActorOperations().some(operation => (
    operation.tenantOpaqueId === actorHandle.tenant?.opaqueId
    && ['sales.processSale', 'activeOrders.lockOrderForCheckout'].includes(operation.label)
  ))) return false;

  const ownership = checkoutOwnership.get(orderId);
  if (ownership && (ownership.tenantOpaqueId !== actorHandle.tenant?.opaqueId
    || ownership.actorKey && ownership.actorKey !== actorHandle.actorKey
    || ownership.handle?.deviceRef && ownership.handle.deviceRef !== actorHandle.deviceRef)) return false;
  actorHandle.assertCurrent('pos');
  if (ownership && checkoutOwnership.delete(orderId)) notifyActorOperationalActivity();
  return true;
};

export const assertActorOperationalHandoffClear = ({ tenant = null, actorKey = null } = {}) => {
  const pending = getPendingActorOperations().filter((operation) => (
    !tenant?.opaqueId || operation.tenantOpaqueId === tenant.opaqueId
  ));
  if (pending.length > 0) {
    throw new ActorRuntimeError(ACTOR_HANDOFF_PENDING_OPERATIONS, {
      pending: pending.map(({ label, actorKey: pendingActorKey, actorGeneration }) => ({
        label,
        actorKey: pendingActorKey,
        actorGeneration
      }))
    });
  }

  const incompatibleCheckout = getActorCheckoutOwnerships().filter((ownership) => (
    (!tenant?.opaqueId || ownership.tenantOpaqueId === tenant.opaqueId)
    && (!actorKey || !ownership.actorKey || ownership.actorKey !== actorKey)
  ));
  if (incompatibleCheckout.length > 0) {
    throw new ActorRuntimeError(ACTOR_HANDOFF_CHECKOUT_OWNED, {
      checkout: incompatibleCheckout.map(({ orderId, actorKey: ownerActorKey, actorGeneration }) => ({
        orderId,
        actorKey: ownerActorKey,
        actorGeneration
      }))
    });
  }
  return true;
};

export const assertActorSessionCanClose = ({ tenant = null, actorKey = null } = {}) => {
  assertActorOperationalHandoffClear({ tenant, actorKey });
  const activeCheckout = getActorCheckoutOwnerships().filter((ownership) => (
    (!tenant?.opaqueId || ownership.tenantOpaqueId === tenant.opaqueId)
    && (!ownership.actorKey || ownership.actorKey === actorKey)
  ));
  if (activeCheckout.length > 0) {
    throw new ActorRuntimeError(ACTOR_HANDOFF_CHECKOUT_OWNED, {
      checkout: activeCheckout.map(({ orderId, actorKey: ownerActorKey, actorGeneration }) => ({
        orderId,
        actorKey: ownerActorKey,
        actorGeneration
      }))
    });
  }
  return true;
};

export const runTrackedActorOperationWithHandle = async (
  handle,
  label,
  operation,
  permission = null,
  activityMetadata = null
) => {
  if (!handle || typeof handle.assertCurrent !== 'function' || typeof operation !== 'function') {
    throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE);
  }

  const id = nextOperationId(label || 'actor-operation');
  pendingOperations.set(id, {
    id,
    label: label || 'actor-operation',
    handle,
    activitySource: activityMetadata?.activitySource || null,
    intentId: activityMetadata?.intentId || null,
    startedAt: new Date().toISOString()
  });
  notifyActorOperationalActivity();

  const assertCurrent = (requiredPermission = permission) => handle.assertCurrent(requiredPermission);
  const guardedWrite = (write, requiredPermission = permission) => {
    if (typeof write !== 'function') throw new TypeError('guardedWrite requires a write callback');
    const current = assertCurrent(requiredPermission);
    return write(current);
  };

  try {
    assertCurrent();
    const result = await operation(Object.freeze({ id, assertCurrent, guardedWrite, handle }));
    assertCurrent();
    return result;
  } finally {
    pendingOperations.delete(id);
    notifyActorOperationalActivity();
  }
};

export const runTrackedActorOperation = async (label, operation, permission = null) => (
  runTrackedActorOperationWithHandle(
    actorRuntimeController.capture(permission),
    label,
    operation,
    permission
  )
);

// Compatibility name retained for existing callers, but actor-sensitive work
// is never allowed to downgrade to an unguarded callback. Only GRANTED may
// proceed; every earlier handoff state fails closed with the canonical runtime
// authority error and the callback is not executed.
export const runTrackedActorOperationIfGranted = async (label, operation, permission = null) => {
  const state = actorRuntimeController.getState();
  if (state.status !== ACTOR_RUNTIME_STATUS.GRANTED) {
    throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_LOCKED, {
      status: state.status,
      reason: 'actor_runtime_not_granted'
    });
  }
  return runTrackedActorOperation(label, operation, permission);
};

export const runCheckoutActorOperation = async ({
  orderId,
  label = 'checkout.operation',
  recognizeLocalCommit = false,
  recognizeCloudCommit = false,
  operation
} = {}) => {
  let localOutcome = null;
  const trackedOperation = async (context) => {
    if (recognizeLocalCommit || recognizeCloudCommit) context.handle.assertCurrent('pos');
    const result = await operation(context);
    if ((recognizeLocalCommit || recognizeCloudCommit) && result?.saleId === orderId && (
      (result.success === true && result.financialResult?.status === 'success' &&
        ((recognizeLocalCommit && result.financialResult?.sourceMode === 'local_committed') ||
         (recognizeCloudCommit && result.financialResult?.sourceMode === 'cloud_committed'))) ||
      (['LOCAL_COMMIT_UNCERTAIN', 'CLOUD_COMMIT_UNCERTAIN'].includes(result.code) && result.retryable === false &&
        ((recognizeLocalCommit && result.financialResult?.sourceMode === 'local_uncertain') ||
         (recognizeCloudCommit && result.financialResult?.sourceMode === 'cloud_uncertain')))
    )) {
      localOutcome = result;
    }
    return result;
  };
  try {
    const ownership = orderId ? checkoutOwnership.get(orderId) : null;
    if (ownership) {
      if (!ownership.handle) {
        throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
          reason: ownership.actorKey ? 'checkout_owner_not_reauthenticated' : 'checkout_owner_unresolved',
          orderId
        });
      }
      return await runTrackedActorOperationWithHandle(ownership.handle, label, trackedOperation);
    }
    return await runTrackedActorOperationIfGranted(label, trackedOperation);
  } catch (error) {
    if (localOutcome && String(error?.code || '').startsWith('ACTOR_')) return localOutcome;
    throw error;
  }
};

// Only the identity needed to cancel an unpaid modal survives its component.
// The captured binding deliberately cannot migrate to a different session.
export const rememberPrepaymentCheckout = (orderId, checkoutAttemptId) => {
  const ownership = checkoutOwnership.get(orderId);
  if (!ownership) return null;
  const handle = actorRuntimeController.capture('pos');
  ownership.handle.assertCurrent('pos');
  ownership.prepayment = { checkoutAttemptId, handle, active: true };
  return handle;
};

export const forgetPrepaymentCheckout = (orderId, checkoutAttemptId) => {
  const ownership = checkoutOwnership.get(orderId);
  if (ownership?.prepayment?.checkoutAttemptId === checkoutAttemptId) ownership.prepayment.active = false;
};

// Called before Cloud preparation hands ownership to FIN-01. An in-flight
// or ambiguous financial intent cannot return to prepayment cancellation.
export const markCheckoutFinancialDispatch = ({ orderId, handle }) => {
  const ownership = checkoutOwnership.get(orderId);
  if (!ownership?.prepayment) return null;
  handle.assertCurrent('pos');
  ownership.handle.assertCurrent(null);
  ownership.prepayment.handle.assertCurrent(null);
  ownership.prepayment.active = false;
  return ownership.prepayment.checkoutAttemptId;
};

// Restore cancellation identity after a proven local abort or preparation
// without a durable financial owner. Never grant, unlock or execute a payment.
export const restoreAbortedCheckoutCancellation = ({ orderId, checkoutAttemptId, handle }) => {
  const ownership = checkoutOwnership.get(orderId);
  if (!ownership?.prepayment || ownership.prepayment.checkoutAttemptId !== checkoutAttemptId) return;
  handle.assertCurrent(null);
  ownership.handle.assertCurrent(null);
  ownership.prepayment.handle.assertCurrent(null);
  ownership.prepayment.active = true;
};

export const recoverPrepaymentCheckout = (orderId) => {
  const ownership = checkoutOwnership.get(orderId);
  const attempt = ownership?.prepayment;
  if (!attempt?.active || getPendingActorOperations().some(operation =>
    operation.label === 'sales.processSale' && operation.actorKey === ownership.actorKey &&
    operation.tenantOpaqueId === ownership.tenantOpaqueId)) return null;
  attempt.handle.assertCurrent('pos');
  ownership.handle.assertCurrent('pos');
  return { orderId, checkoutAttemptId: attempt.checkoutAttemptId,
    recoveryHandle: attempt.handle, cancellationOnly: true, lockOwnedByCheckout: true, lockReleased: false };
};

export const rebindActorOperationalOwnership = ({ actorKey, tenant, handle } = {}) => {
  if (!actorKey || !tenant?.opaqueId || !handle || typeof handle.assertCurrent !== 'function') return 0;
  let rebound = 0;
  for (const [orderId, ownership] of checkoutOwnership.entries()) {
    const ownerActorKey = ownership.actorKey || ownership.handle?.actorKey || null;
    const ownerTenantOpaqueId = ownership.tenantOpaqueId || ownership.handle?.tenant?.opaqueId || null;
    if (ownerActorKey === actorKey && ownerTenantOpaqueId === tenant.opaqueId) {
      checkoutOwnership.set(orderId, {
        ...ownership,
        handle,
        actorKey,
        actorGeneration: handle.generation,
        tenantOpaqueId: tenant.opaqueId,
        tenantGeneration: tenant.generation
      });
      rebound += 1;
    }
  }
  if (rebound > 0) notifyActorOperationalActivity();
  return rebound;
};

const markGuarded = (fn) => {
  Object.defineProperty(fn, '__lanzoActorOperationalGuard', {
    value: true,
    enumerable: false,
    configurable: false
  });
  return fn;
};

const isGuarded = (fn) => Boolean(fn?.__lanzoActorOperationalGuard);

const ACTIVE_ORDER_ASYNC_ACTIONS = Object.freeze([
  'releaseEcommerceDraft',
  'loadOpenOrder',
  'saveOrderAsOpen',
  'loadOrdersFromDB',
  'addItemToOrder',
  'cancelCurrentOrder',
  'cancelOrder',
  'cancelOpenSaleByIdFromPos',
  'pauseOrder',
  'closeOrder'
]);

const ORDER_STORE_ASYNC_ACTIONS = Object.freeze([
  'loadOpenOrder',
  'saveOrderAsOpen',
  'reconcileOrphanedOrders'
]);

const installActiveOrderGuards = ({ useActiveOrders, db, STORES }) => {
  if (!useActiveOrders || !db || !STORES?.SALES) return false;
  const state = useActiveOrders.getState();
  const patch = {};

  for (const actionName of ACTIVE_ORDER_ASYNC_ACTIONS) {
    const original = state[actionName];
    if (typeof original !== 'function' || isGuarded(original)) continue;
    patch[actionName] = markGuarded((...args) => runTrackedActorOperation(
      `activeOrders.${actionName}`,
      () => original(...args)
    ));
  }

  const originalLock = state.lockOrderForCheckout;
  const originalUnlock = state.unlockOrder;
  const compensateAcquiredLock = checkoutUnlockCompensations.get(originalUnlock) || originalUnlock;
  if (typeof originalLock === 'function' && !isGuarded(originalLock)) {
    patch.lockOrderForCheckout = markGuarded((orderId, ...args) => {
      const handle = actorRuntimeController.capture();
      return runTrackedActorOperationWithHandle(
        handle,
        'activeOrders.lockOrderForCheckout',
        async ({ assertCurrent }) => {
          let result;
          try {
            result = await originalLock(orderId, ...args);
            assertCurrent();
            if (result?.success && orderId) {
              const requestedAttempt = args[0]?.checkoutAttemptId;
              const row = await db.table(STORES.SALES).get(orderId);
              if (requestedAttempt && (row?.isLockedForCheckout !== true || row.checkoutAttemptId !== requestedAttempt)) {
                throw new Error('CHECKOUT_ATTEMPT_STALE');
              }
              if (!row?.checkoutRecoveryVersion) {
                await db.table(STORES.SALES).update(orderId, {
                  checkoutActorKey: handle.actorKey,
                  checkoutActorGeneration: handle.generation,
                  checkoutLockedAt: new Date().toISOString()
                });
              }
              assertCurrent();
              checkoutOwnership.set(orderId, {
                orderId,
                handle,
                actorKey: handle.actorKey,
                actorGeneration: handle.generation,
                tenantOpaqueId: handle.tenant?.opaqueId || null,
                tenantGeneration: handle.tenant?.generation ?? null,
                acquiredAt: new Date().toISOString(),
                persisted: true
              });
              notifyActorOperationalActivity();
            }
          } catch (error) {
            // Compensate only the lock this attempt just acquired; no sale,
            // stock or payment is replayed during authority recovery.
            if ((result?.success || error?.details?.checkoutLockAcquired) && orderId) {
              try { await compensateAcquiredLock?.(orderId, ...(args[0]?.checkoutAttemptId ? [{ expectedAttemptId: args[0].checkoutAttemptId }] : [])); } catch { /* keep original error */ }
            }
            throw error;
          }
          return result;
        }
      );
    });
  }

  if (typeof originalUnlock === 'function' && !isGuarded(originalUnlock)) {
    patch.unlockOrder = markGuarded((orderId, ...args) => {
      const ownership = orderId ? checkoutOwnership.get(orderId) : null;
      const handle = ownership?.handle || actorRuntimeController.capture();
      return runTrackedActorOperationWithHandle(
        handle,
        'activeOrders.unlockOrder',
        async ({ assertCurrent }) => {
          const result = await originalUnlock(orderId, ...args);
          assertCurrent();
          if (result?.success && orderId) {
            try {
              // Attempt-aware raw unlock already clears the durable owner.
              // Never overwrite an intervening checkout's ownership.
              if (!args[0]?.expectedAttemptId) {
                const row = await db.table(STORES.SALES).get(orderId);
                if (row && row.isLockedForCheckout !== true) {
                  await db.table(STORES.SALES).update(orderId, {
                    checkoutActorKey: null,
                    checkoutActorGeneration: null,
                    checkoutLockedAt: null
                  });
                }
              }
            } catch {
              // isLockedForCheckout=false remains authoritative.
            }
            if (checkoutOwnership.get(orderId) === ownership) {
              checkoutOwnership.delete(orderId);
              notifyActorOperationalActivity();
            }
          }
          return result;
        }
      );
    });
    checkoutUnlockCompensations.set(patch.unlockOrder, originalUnlock);
  }

  const originalRemove = state.removeOrder;
  if (typeof originalRemove === 'function' && !isGuarded(originalRemove)) {
    patch.removeOrder = markGuarded((orderId, ...args) => {
      const ownership = orderId ? checkoutOwnership.get(orderId) : null;
      const handle = ownership?.handle || actorRuntimeController.capture();
      return runTrackedActorOperationWithHandle(
        handle,
        'activeOrders.removeOrder',
        async ({ assertCurrent }) => {
          const result = await originalRemove(orderId, ...args);
          assertCurrent();
          if (result?.success !== false && orderId && checkoutOwnership.delete(orderId)) {
            notifyActorOperationalActivity();
          }
          return result;
        }
      );
    });
  }

  if (Object.keys(patch).length > 0) useActiveOrders.setState(patch);
  return true;
};

const installOrderStoreAsyncGuards = (useOrderStore) => {
  if (!useOrderStore) return false;
  const state = useOrderStore.getState();
  const patch = {};

  for (const actionName of ORDER_STORE_ASYNC_ACTIONS) {
    const original = state[actionName];
    if (typeof original !== 'function' || isGuarded(original)) continue;
    patch[actionName] = markGuarded((...args) => runTrackedActorOperation(
      `orderStore.${actionName}`,
      () => original(...args)
    ));
  }

  if (Object.keys(patch).length > 0) useOrderStore.setState(patch);
  return true;
};

const toFiniteNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const installHardenedSmartItem = ({
  useOrderStore,
  useActiveOrders,
  db,
  STORES,
  getAvailableStock,
  getSortedBatchesForProduct,
  isCommercialVariantProduct
}) => {
  const current = useOrderStore?.getState?.();
  if (!current || isGuarded(current.addSmartItem)) return false;

  const hardenedAddSmartItem = markGuarded((product) => {
    const handle = actorRuntimeController.capture();
    const targetOrderId = useActiveOrders.getState().currentOrderId;
    const productToAdd = { ...product };

    useOrderStore.getState().addItem(productToAdd);

    if (!product?.batchManagement?.enabled || product?.batchId || !product?.id || !targetOrderId) {
      return;
    }

    void runTrackedActorOperationWithHandle(
      handle,
      'orderStore.addSmartItem.batchResolution',
      async ({ assertCurrent, guardedWrite }) => {
        const sellableBatches = await db.table(STORES.PRODUCT_BATCHES)
          .where('productId')
          .equals(product.id)
          .filter((batch) => batch.isActive === true && batch.stock > 0)
          .toArray();

        assertCurrent();
        if (sellableBatches.length === 0) return;

        const sortedBatches = getSortedBatchesForProduct(sellableBatches, product);
        let validBatch = null;
        if (product.saleType === 'bulk') {
          const dustThreshold = 0.020;
          validBatch = sortedBatches.find((batch) => getAvailableStock(batch) > dustThreshold)
            || sortedBatches[sortedBatches.length - 1];
        } else {
          validBatch = sortedBatches[0];
        }
        if (!validBatch) return;

        const isCommercialVariant = isCommercialVariantProduct({
          ...product,
          activeBatches: [validBatch]
        });
        const salePrice = isCommercialVariant
          ? toFiniteNumber(validBatch.price)
          : toFiniteNumber(product.price);

        guardedWrite(() => {
          useActiveOrders.getState().updateOrderItems(targetOrderId, (previousOrder) => {
            const order = previousOrder || [];
            const itemIndex = order.findIndex(
              (item) => item.id === product.id && !item.batchId
            );
            if (itemIndex < 0) return order;

            const updatedOrder = [...order];
            updatedOrder[itemIndex] = {
              ...updatedOrder[itemIndex],
              batchId: validBatch.id,
              price: salePrice,
              originalPrice: salePrice,
              cost: validBatch.cost,
              stock: getAvailableStock(validBatch),
              isVariant: isCommercialVariant,
              skuDetected: validBatch.sku || product.sku
            };
            return updatedOrder;
          });
        });
      }
    ).catch((error) => {
      if (error?.code === ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE) return;
      console.warn('[ActorOperationalHandoff] Falló resolución actor-scoped de lote:', error);
    });
  });

  useOrderStore.setState({ addSmartItem: hardenedAddSmartItem });
  return true;
};

const installRegisteredGuards = () => {
  if (!guardsEnabled) return;
  if (activeOrdersRegistration) installActiveOrderGuards(activeOrdersRegistration);
  if (orderStoreRegistration) {
    installOrderStoreAsyncGuards(orderStoreRegistration.useOrderStore);
    installHardenedSmartItem(orderStoreRegistration);
  }
};

export const registerActorOperationalActiveOrders = ({
  useActiveOrders,
  db,
  STORES
} = {}) => {
  if (!useActiveOrders || !db || !STORES?.SALES) {
    throw new TypeError('ActiveOrders operational registration is incomplete');
  }
  activeOrdersRegistration = Object.freeze({ useActiveOrders, db, STORES });
  configureActorOperationalPersistence({ db, stores: STORES });
  installRegisteredGuards();
  return true;
};

export const registerActorOperationalOrderStore = (registration = {}) => {
  const required = [
    registration.useOrderStore,
    registration.useActiveOrders,
    registration.db,
    registration.STORES?.PRODUCT_BATCHES,
    registration.getAvailableStock,
    registration.getSortedBatchesForProduct,
    registration.isCommercialVariantProduct
  ];
  if (required.some((value) => !value)) {
    throw new TypeError('OrderStore operational registration is incomplete');
  }
  orderStoreRegistration = Object.freeze({ ...registration });
  installRegisteredGuards();
  return true;
};

export const installActorOperationalHandoffGuards = async () => {
  guardsEnabled = true;
  installRegisteredGuards();
  return true;
};
