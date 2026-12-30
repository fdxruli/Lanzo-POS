import { db, getTenantRuntimeReadiness } from '../db/tenantRuntimeRouter';
import { resolveStableActorId } from '../auth/actorIdentity';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { getActorCheckoutOwnerships, getPendingActorOperations } from '../auth/actorOperationalHandoff';
import {
  ECOMMERCE_CHECKOUT_RECOVERY_STATE,
  getEcommerceCheckoutRecoveryState
} from '../financial/checkoutAttemptRecovery';

// Diagnostic only: never return local sale rows, identifiers, amounts or timestamps.
// It does not decide ownership transfer, whether a payment succeeded, or whether
// a checkout may be released. The handoff contract remains the authority.
const MAX_VISIBLE_LOCKS = 10;
const LOCAL_SALE_STATES = new Set(['open', 'closed', 'cancelled', 'requires_review']);

const unavailable = code => Object.freeze({
  status: 'unavailable',
  code
});

export const classifyProtectedCheckoutForDiagnosis = (sale, expectedAdminKey) => {
  const actorKey = typeof sale?.checkoutActorKey === 'string'
    ? sale.checkoutActorKey.trim()
    : '';

  const owner = !actorKey ? 'no_owner_proof'
    : actorKey === expectedAdminKey ? 'matching_admin'
      : actorKey.startsWith('staff:') ? 'staff'
        : actorKey.startsWith('admin:') ? 'other_admin'
          : 'unrecognized_owner';

  const localStatus = LOCAL_SALE_STATES.has(sale?.status)
    ? sale.status : 'unknown';

  return Object.freeze({
    owner,
    localStatus,
    attemptMarked: Boolean(sale?.checkoutAttemptId || sale?.localCheckoutAttemptId),
    checkoutState: getEcommerceCheckoutRecoveryState(sale) || 'checkout_locked',
    // Local state and a checkout lock cannot establish a financial outcome.
    financialOutcome: 'unverified'
  });
};

export const readProtectedCheckoutDiagnosis = async ({ verifiedAdminActor } = {}) => {
  const adminId = resolveStableActorId('admin', verifiedAdminActor);
  if (!adminId) return unavailable('ADMIN_IDENTITY_UNAVAILABLE');

  const before = getTenantRuntimeReadiness();
  if (!before.ready || !before.runtime?.opaqueId || !Number.isFinite(before.runtime.generation)) {
    return unavailable('TENANT_RUNTIME_UNAVAILABLE');
  }
  if (actorRuntimeController.getState().status !== 'locked') {
    return unavailable('ACTOR_CONTEXT_CHANGED');
  }

  try {
    let total = 0;
    let protectedReviewCount = 0;
    let pendingReviewProtectionCount = 0;
    let financialRecoveryCount = 0;
    const entries = [];
    // Dexie Collection.each uses an IndexedDB read cursor. No transactions
    // with rw, writes, deletions, localStorage, sync, or actor grants.
    await db.table('sales')
      .filter(sale => sale?.isLockedForCheckout === true)
      .each(sale => {
        total += 1;
        const diagnosis = classifyProtectedCheckoutForDiagnosis(sale, `admin:${adminId}`);
        if (diagnosis.checkoutState === ECOMMERCE_CHECKOUT_RECOVERY_STATE.DURABLE_REVIEW) {
          protectedReviewCount += 1;
        } else if (diagnosis.checkoutState === ECOMMERCE_CHECKOUT_RECOVERY_STATE.REVIEW_PROTECTION_PENDING) {
          pendingReviewProtectionCount += 1;
        } else if ([
          ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN,
          ECOMMERCE_CHECKOUT_RECOVERY_STATE.RECEIPT_CONFIRMED_PROJECTION_PENDING,
          ECOMMERCE_CHECKOUT_RECOVERY_STATE.SALE_CONFIRMED_CONVERSION_PENDING
        ].includes(diagnosis.checkoutState)) {
          financialRecoveryCount += 1;
        }
        if (entries.length < MAX_VISIBLE_LOCKS) {
          entries.push(diagnosis);
        }
      });

    const tenantOperations = getPendingActorOperations().filter(operation => (
      operation.tenantOpaqueId === before.runtime.opaqueId
    ));
    const tenantCheckoutOwnerships = getActorCheckoutOwnerships().filter(ownership => (
      ownership.tenantOpaqueId === before.runtime.opaqueId
    ));

    const after = getTenantRuntimeReadiness();
    if (!after.ready || !after.runtime
        || after.runtime.opaqueId !== before.runtime.opaqueId
        || after.runtime.generation !== before.runtime.generation
        || actorRuntimeController.getState().status !== 'locked') {
      return unavailable('CONTEXT_CHANGED_DURING_READ');
    }

    return Object.freeze({
      status: 'ready',
      total,
      activeOperationCount: tenantOperations.length,
      runtimeCheckoutOwnershipCount: tenantCheckoutOwnerships.length,
      protectedReviewCount,
      pendingReviewProtectionCount,
      financialRecoveryCount,
      truncated: total > entries.length,
      entries: Object.freeze(entries)
    });
  } catch {
    return unavailable('LOCAL_READ_UNAVAILABLE');
  }
};
