import { actorRuntimeController, ACTOR_RUNTIME_STATUS } from '../auth/actorRuntimeController';
import { getCashMode } from '../cash/cashActor';
import '../cash/cashRepository';
import '../salesCloud/salesCloudCashierService';
import './financialCancellationProjection';
import { listFinancialIntentsForRecovery } from './financialIntentLedger';
import { recoverFinancialIntent } from './financialIntentRecovery';
import { CHECKOUT_PROJECTION_APPLIED_EVENT, isCheckoutSaleIntent } from './checkoutAttemptRecovery';
import { applyFinancialProjection } from './financialProjectionRegistry';

let installed = false;
const activeRuns = new Map();
const activeIntentRuns = new Map();
let unsubscribeActor = null;
let onlineListener = null;
let coordinatorScope = null;
const activeRunOwners = new Map();
const recoveryQueueCursors = new Map();
const MAX_RECOVERY_QUEUE_CONTEXTS = 64;
const canAdmit = scope => !scope || (scope.isContextCurrent() && scope.getSnapshot().accepting);

const currentCloudContext = () => {
  const mode = getCashMode();
  return mode.cloudEnabled && mode.licenseKey ? mode : null;
};

const intentRunKey = (intentId, handle) => [
  handle.tenant?.opaqueId || '', handle.tenant?.databaseName || '',
  handle.actorKey || '', handle.sessionId || '', handle.generation ?? '',
  handle.deviceRef || '', intentId
].join(':');

// Startup recovery, the POS restore path and the manual verification action
// share the same in-flight promise. FIN01's durable recovery lease remains the
// authority across tabs; this map only avoids duplicate same-context reads.
export const recoverFinancialIntentCoordinated = async (options = {}) => {
  const { intentId, actorHandle, executionScope = null } = options;
  if (!intentId || !actorHandle) throw new Error('FINANCIAL_RECOVERY_IDENTITY_REQUIRED');
  actorHandle.assertCurrent();
  const key = intentRunKey(intentId, actorHandle);
  const existing = activeIntentRuns.get(key);
  if (existing) {
    if (executionScope && existing.executionScope !== executionScope) {
      executionScope.markUnobservable('shared_financial_intent_recovery_owner');
      return executionScope.run('recovery:shared_intent', () => existing.promise);
    }
    return existing.promise;
  }
  const promise = Promise.resolve().then(() => recoverFinancialIntent(options));
  activeIntentRuns.set(key, { promise, executionScope });
  try {
    return await promise;
  } finally {
    if (activeIntentRuns.get(key)?.promise === promise) activeIntentRuns.delete(key);
  }
};

export const recoverCurrentFinancialIntents = async ({ reason = 'manual', limit = 25, executionScope = coordinatorScope } = {}) => {
  // Installed ownership cannot be bypassed by explicitly passing null.
  executionScope ||= coordinatorScope;
  if (coordinatorScope && executionScope !== coordinatorScope) throw new Error('SYNC_EXECUTION_OWNER_MISMATCH');
  executionScope?.assertAdmission();
  const mode = currentCloudContext();
  if (!mode) return { skipped: true, reason: 'financial_cloud_unavailable' };
  const handle = actorRuntimeController.capture();
  const key = [handle.tenant?.opaqueId, handle.tenant?.databaseName, handle.actorKey,
    handle.sessionId, handle.generation, handle.deviceRef].join(':');
  const existing = activeRuns.get(key);
  if (existing) {
    if (executionScope && activeRunOwners.get(key) !== executionScope) {
      executionScope.markUnobservable('shared_financial_recovery_owner');
      // Observe public completion without acquiring ownership or dispatching again.
      return executionScope.run('recovery:shared_public', () => existing);
    }
    return existing;
  }
  const execute = async (task = null) => {
    handle.assertCurrent();
    const afterIntentId = recoveryQueueCursors.get(key) ?? null;
    const intents = await listFinancialIntentsForRecovery({ actorHandle: handle, limit, afterIntentId });
    const nextCursor = intents.nextCursor || intents.at(-1)?.id || null;
    if (nextCursor) {
      recoveryQueueCursors.delete(key);
      recoveryQueueCursors.set(key, nextCursor);
      if (recoveryQueueCursors.size > MAX_RECOVERY_QUEUE_CONTEXTS) {
        recoveryQueueCursors.delete(recoveryQueueCursors.keys().next().value);
      }
    }
    const results = [];
    // Deliberately serial: financial correctness wins over burst throughput.
    for (const intent of intents) {
      handle.assertCurrent();
      task?.assertCurrent();
      let result;
      try {
        result = await recoverFinancialIntentCoordinated({
          intentId: intent.id, licenseKey: mode.licenseKey, actorHandle: handle,
          activitySource: 'financial-recovery-coordinator',
          // Only carry original route ownership through the existing project
          // injection point. No ledger/lease/receipt or other projection change.
          ...(executionScope ? { project: args => applyFinancialProjection(
            args.intent?.operationType === 'sale.cancel' ? { ...args, executionScope } : args
          ) } : {}),
          ...(task ? { executionScope: task } : {})
        });
      } catch (error) {
        task?.markUnobservable('financial_recovery_rejected_descendants');
        if (String(error?.code || '').startsWith('ACTOR_')) throw error;
        results.push({
          intentId: intent.id,
          outcome: 'recovery_error',
          code: String(error?.code || error?.message || 'FINANCIAL_RECOVERY_FAILED').slice(0, 80)
        });
        continue;
      }
      // Projection handlers may publish DOM/store events whose subscribers are
      // outside the awaited financial runner. Never certify those descendants.
      if (['projection_applied', 'projection_failed', 'first_dispatch'].includes(result?.outcome)) {
        task?.markUnobservable('financial_projection_subscriber_lifetime');
      }
      const orderId = intent.requestPayload?.sale?.local_sale_id;
      if (typeof window !== 'undefined' && orderId && isCheckoutSaleIntent(intent)
          && result?.outcome === 'projection_applied') {
        handle.assertCurrent();
        task?.assertCurrent();
        window.dispatchEvent(new CustomEvent(CHECKOUT_PROJECTION_APPLIED_EVENT, {
          detail: { orderId, intentId: intent.id }
        }));
      }
      results.push(result);
    }
    return { skipped: false, reason, key, results };
  };
  // F01-2A's executionScope propagates raw financial lifetime without changing
  // receipt-first, durable leases, retry edges or public recovery outcomes.
  const run = executionScope ? executionScope.run('recovery:run', execute) : execute();
  activeRuns.set(key, run);
  activeRunOwners.set(key, executionScope);
  try {
    return await run;
  } finally {
    if (activeRuns.get(key) === run) {
      activeRuns.delete(key);
      activeRunOwners.delete(key);
    }
  }
};

export const assertFinancialRecoveryScopeAvailable = scope => {
  scope.assertAdmission();
  if ((installed && scope !== coordinatorScope) || (
    coordinatorScope && scope !== coordinatorScope && coordinatorScope.getSnapshot().state !== 'DRAINED'
  )) throw new Error('SYNC_EXECUTION_OWNER_MISMATCH');
};
export const installFinancialIntentRecoveryCoordinator = ({ executionScope = null } = {}) => {
  if (executionScope) assertFinancialRecoveryScopeAvailable(executionScope);
  if (installed) {
    if (executionScope && executionScope !== coordinatorScope) throw new Error('SYNC_EXECUTION_OWNER_MISMATCH');
    return () => uninstallFinancialIntentRecoveryCoordinator();
  }
  if (coordinatorScope && executionScope !== coordinatorScope && coordinatorScope.getSnapshot().state !== 'DRAINED') {
    throw new Error('SYNC_EXECUTION_OWNER_MISMATCH');
  }
  executionScope?.assertAdmission();
  coordinatorScope = executionScope;
  executionScope?.addSource('financial_recovery', () => uninstallFinancialIntentRecoveryCoordinator());
  installed = true;
  unsubscribeActor = actorRuntimeController.subscribe((state) => {
    if (state.status === ACTOR_RUNTIME_STATUS.GRANTED && canAdmit(executionScope)) {
      recoverCurrentFinancialIntents({ reason: 'actor_granted', executionScope }).catch(() => {});
    }
  });
  if (typeof window !== 'undefined') {
    onlineListener = () => {
      if (!canAdmit(executionScope)) return;
      return recoverCurrentFinancialIntents({ reason: 'online', executionScope }).catch(() => {});
    };
    window.addEventListener('online', onlineListener);
  }
  return () => uninstallFinancialIntentRecoveryCoordinator();
};

export const uninstallFinancialIntentRecoveryCoordinator = () => {
  coordinatorScope?.quiesce();
  unsubscribeActor?.();
  if (typeof window !== 'undefined' && onlineListener) window.removeEventListener('online', onlineListener);
  installed = false;
  unsubscribeActor = null;
  onlineListener = null;
};

export const financialIntentRecoveryCoordinatorInternals = Object.freeze({
  isInstalled: () => installed,
  getActiveRuns: () => new Map(activeRuns),
  getActiveIntentRuns: () => new Map(activeIntentRuns),
  getRecoveryQueueCursors: () => new Map(recoveryQueueCursors)
});
