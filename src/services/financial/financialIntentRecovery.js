import {
  FINANCIAL_INTENT_STATUS,
  FINANCIAL_PROJECTION_STATUS,
  assertFinancialIntentRecoveryAuthority,
  assertFinancialIntentRetryEquivalence,
  claimFinancialIntentRecovery,
  executeBlockedFinancialIntentForRecovery,
  executePreparedFinancialIntentForRecovery,
  getFinancialIntent,
  getFinancialIntentReceiptForRecovery,
  isExplicitSaleFinancialRetry,
  releaseFinancialIntentRecoveryClaim,
  runFinancialProjectionUnderLease,
  updateFinancialIntentForRecovery
} from './financialIntentLedger';
import { applyFinancialProjection } from './financialProjectionRegistry';
import { FINANCIAL_RECEIPT_CLASSIFICATION, classifyFinancialReceipt } from './financialReceiptClassifier';
import { runTrackedActorOperationWithHandle } from '../auth/actorOperationalHandoff';
import { isCheckoutSaleIntent } from './checkoutAttemptRecovery';

const dispatchWithCheckoutReviewGuard = async (dispatch) => {
  try {
    return await dispatch();
  } catch (error) {
    if (error?.localCheckoutDispatchGuard === true
        && error?.code === 'FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED') return null;
    throw error;
  }
};

const completedPayload = (receipt) => receipt?.result || receipt?.response || receipt;
const receiptStatus = (receipt) => String(receipt?.status || '').toUpperCase();
const isProjectionRepair = (intent) => (
  intent?.status === FINANCIAL_INTENT_STATUS.COMPLETED
  && [FINANCIAL_PROJECTION_STATUS.PENDING, FINANCIAL_PROJECTION_STATUS.FAILED].includes(intent.projectionStatus)
);
const isEcommerceProjectionRepair = intent => isProjectionRepair(intent)
  && isCheckoutSaleIntent(intent)
  && Boolean(intent.requestPayload?.sale?.metadata?.ecommerceConversionKey);

const persistReceipt = async ({ intent, intentId, actorHandle, receipt, status, code = null, recoveryLeaseId }) => (
  updateFinancialIntentForRecovery(intentId, {
    status,
    lastReceiptStatus: receiptStatus(receipt) || status,
    lastProtocolCode: code || receipt?.code || null,
    ...(status === FINANCIAL_INTENT_STATUS.COMPLETED
      ? { responsePayload: completedPayload(receipt), completedAt: new Date().toISOString() }
      : {})
  }, actorHandle, { recoveryLeaseId, expectedIntent: intent, expectedStatus: intent.status })
);

const recoverProjectionOnly = async ({ intent, actorHandle, project = applyFinancialProjection, recoveryLeaseId }) => {
  return runFinancialProjectionUnderLease({
    intentId: intent.id,
    actorHandle,
    project,
    recoveryLeaseId
  });
};

/**
 * Receipt-first state machine for exactly one durable intent. Background
 * recovery cannot execute direct checkout sales. The
 * BLOCKED redispatch edge is available only to an explicit sale retry.
 */
const recoverFinancialIntentInternal = async ({
  intentId,
  licenseKey,
  actorHandle,
  project = applyFinancialProjection,
  leaseMs,
  explicitRetry = false,
  allowLayawayPaymentDispatch = false,
  confirmedCreditRefundRequest = null,
  candidateIntent = null,
  cloudAuthority = null,
  executionScope = null
} = {}) => {
  let intent = await getFinancialIntent(intentId);
  if (!intent) throw new Error('FINANCIAL_INTENT_NOT_FOUND');
  const assertAuthority = () => assertFinancialIntentRecoveryAuthority(intent, actorHandle, {
    allowLegacyNullDevice: !explicitRetry && isProjectionRepair(intent)
  });
  assertAuthority();

  if (explicitRetry) {
    if (!isExplicitSaleFinancialRetry(intent.operationType)) {
      throw new Error('FINANCIAL_RECOVERY_EXPLICIT_RETRY_UNSUPPORTED');
    }
    if (!candidateIntent) throw new Error('FINANCIAL_RECOVERY_RETRY_EVIDENCE_REQUIRED');
    assertFinancialIntentRetryEquivalence(intent, candidateIntent, actorHandle);
  }

  const isTerminal = () => intent.status === FINANCIAL_INTENT_STATUS.ABORTED
    || intent.status === FINANCIAL_INTENT_STATUS.CONFLICT
    || (intent.status === FINANCIAL_INTENT_STATUS.BLOCKED && !explicitRetry);
  if (isTerminal()) {
    return { intentId, outcome: 'terminal_skipped' };
  }

  let claim;
  try {
    claim = await claimFinancialIntentRecovery({
      intentId,
      actorHandle,
      leaseMs,
      ...(isEcommerceProjectionRepair(intent) ? { strictCheckoutLease: true } : {})
    });
  } catch (error) {
    if (error?.code === 'FINANCIAL_RECOVERY_LEASE_HELD' || error?.message === 'FINANCIAL_RECOVERY_LEASE_HELD') {
      return { intentId, outcome: 'lease_held' };
    }
    throw error;
  }

  const persist = (receipt, status, code = null) => persistReceipt({ intent, intentId, actorHandle, receipt, status, code, recoveryLeaseId: claim.recoveryLeaseId });
  try {
    intent = await getFinancialIntent(intentId);
    assertAuthority();
    if (explicitRetry) assertFinancialIntentRetryEquivalence(intent, candidateIntent, actorHandle);

    if (intent.status === FINANCIAL_INTENT_STATUS.COMPLETED) {
      return await recoverProjectionOnly({ intent, actorHandle, project, recoveryLeaseId: claim.recoveryLeaseId });
    }
    if (isTerminal()) {
      return { intentId, outcome: 'terminal_skipped' };
    }
    if (intent.status === FINANCIAL_INTENT_STATUS.PREPARED && Number(intent.dispatchAttemptCount || 0) > 0) {
      await updateFinancialIntentForRecovery(intentId, {
        status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
        lastRecoveryCode: 'FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE'
      }, actorHandle, { expectedIntent: intent, recoveryLeaseId: claim.recoveryLeaseId, expectedStatus: FINANCIAL_INTENT_STATUS.PREPARED });
      return { intentId, outcome: 'inconsistent_prepared_receipt_required' };
    }

    let receipt;
    try {
      receipt = await getFinancialIntentReceiptForRecovery({ intent, licenseKey, actorHandle, executionScope });
    } catch (error) {
      // An unavailable receipt never authorizes a dispatch.
      await updateFinancialIntentForRecovery(intentId, {
        lastRecoveryCode: error?.code || 'FINANCIAL_RECOVERY_RECEIPT_PENDING'
      }, actorHandle, { expectedIntent: intent, recoveryLeaseId: claim.recoveryLeaseId });
      return { intentId, outcome: 'receipt_unavailable', error };
    }

    switch (classifyFinancialReceipt(receipt)) {
      case FINANCIAL_RECEIPT_CLASSIFICATION.COMPLETED: {
        await persist(receipt, FINANCIAL_INTENT_STATUS.COMPLETED);
        const completed = await getFinancialIntent(intentId);
        return await recoverProjectionOnly({ intent: completed, actorHandle, project, recoveryLeaseId: claim.recoveryLeaseId });
      }
      case FINANCIAL_RECEIPT_CLASSIFICATION.PROCESSING:
        await persist(receipt, FINANCIAL_INTENT_STATUS.PENDING_RECEIPT);
        return { intentId, outcome: 'receipt_processing' };
      case FINANCIAL_RECEIPT_CLASSIFICATION.CONFLICT:
        await persist(receipt, FINANCIAL_INTENT_STATUS.CONFLICT, 'IDEMPOTENCY_CONFLICT');
        return { intentId, outcome: 'receipt_conflict' };
      case FINANCIAL_RECEIPT_CLASSIFICATION.NOT_FOUND:
        if (intent.status === FINANCIAL_INTENT_STATUS.PREPARED && Number(intent.dispatchAttemptCount || 0) === 0) {
          if (isCheckoutSaleIntent(intent) && !cloudAuthority && !explicitRetry) {
            return { intentId, outcome: 'checkout_dispatch_review_required' };
          }
          if (intent.operationType === 'layaway.payment' && !allowLayawayPaymentDispatch) {
            return { intentId, outcome: 'awaiting_payment_confirmation' };
          }
          if (['customer.allocation_refund', 'sale.credit_cancel_refunded'].includes(intent.operationType)
            && (!confirmedCreditRefundRequest || ['sale_id', 'payment_id', 'cash_session_id', 'reason'].some(
              (field) => confirmedCreditRefundRequest[field] !== intent.requestPayload[field]
            ))) {
            return { intentId, outcome: 'awaiting_refund_confirmation' };
          }
          const execution = await dispatchWithCheckoutReviewGuard(() =>
            executePreparedFinancialIntentForRecovery({
              intentId, licenseKey, actorHandle, recoveryLeaseId: claim.recoveryLeaseId, executionScope, cloudAuthority,
              retryCandidate: explicitRetry ? candidateIntent : null
            }));
          if (!execution) return { intentId, outcome: 'checkout_dispatch_review_required' };
          const completed = await getFinancialIntent(intentId);
          const projection = await recoverProjectionOnly({ intent: completed, actorHandle, project, recoveryLeaseId: claim.recoveryLeaseId });
          return { ...execution, outcome: 'first_dispatch', projection };
        }
        if (intent.status === FINANCIAL_INTENT_STATUS.BLOCKED && explicitRetry) {
          const execution = await dispatchWithCheckoutReviewGuard(() => executeBlockedFinancialIntentForRecovery({
            intentId,
            licenseKey,
            actorHandle,
            recoveryLeaseId: claim.recoveryLeaseId,
            retryCandidate: candidateIntent,
            executionScope
          }));
          if (!execution) return { intentId, outcome: 'checkout_dispatch_review_required' };
          const completed = await getFinancialIntent(intentId);
          const projection = await recoverProjectionOnly({ intent: completed, actorHandle, project, recoveryLeaseId: claim.recoveryLeaseId });
          return { ...execution, outcome: 'blocked_redispatch', projection };
        }
        // An attempted request can be ambiguous even when a receipt currently
        // says NOT_FOUND.  It remains receipt-required; never resend it.
        await updateFinancialIntentForRecovery(intentId, {
          status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
          lastReceiptStatus: 'NOT_FOUND',
          lastRecoveryCode: 'FINANCIAL_RECOVERY_RECEIPT_NOT_FOUND_AFTER_ATTEMPT'
        }, actorHandle, { expectedIntent: intent, recoveryLeaseId: claim.recoveryLeaseId, expectedStatus: intent.status });
        return { intentId, outcome: 'receipt_not_found_no_resend' };
      default:
        await updateFinancialIntentForRecovery(intentId, {
          lastRecoveryCode: 'FINANCIAL_RECOVERY_RECEIPT_PENDING'
        }, actorHandle, { expectedIntent: intent, recoveryLeaseId: claim.recoveryLeaseId });
        return { intentId, outcome: 'receipt_unrecognized' };
    }
  } finally {
    if (claim) {
      try {
        await releaseFinancialIntentRecoveryClaim({ intentId, leaseId: claim.recoveryLeaseId, actorHandle });
      } catch {
        // A stale actor or replaced owner cannot clear the durable claim.
      }
    }
  }
};

export const recoverFinancialIntent = (options = {}) => runTrackedActorOperationWithHandle(
  options.actorHandle, 'financialIntent.recover', () => {
    if (options.explicitRetry) throw new Error('FINANCIAL_RECOVERY_EXPLICIT_RETRY_UNSUPPORTED');
    return recoverFinancialIntentInternal(options);
  }, null, { activitySource: options.activitySource || 'external', intentId: options.intentId }
);

const explicitRetryFailure = ({ intent, result }) => {
  if (result?.outcome === 'checkout_dispatch_review_required') return 'FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED';
  if (result?.outcome === 'lease_held') return 'FINANCIAL_RECOVERY_LEASE_HELD';
  if (intent?.status === FINANCIAL_INTENT_STATUS.CONFLICT || result?.outcome === 'receipt_conflict') {
    return 'IDEMPOTENCY_CONFLICT';
  }
  if (
    intent?.status === FINANCIAL_INTENT_STATUS.PENDING_RECEIPT
    || ['receipt_processing', 'receipt_not_found_no_resend', 'inconsistent_prepared_receipt_required'].includes(result?.outcome)
  ) {
    return 'FINANCIAL_RECOVERY_RECEIPT_PENDING';
  }
  if (result?.outcome === 'receipt_unavailable' || result?.outcome === 'receipt_unrecognized') {
    return 'FINANCIAL_RECOVERY_RECEIPT_UNAVAILABLE';
  }
  return 'FINANCIAL_RECOVERY_RETRY_NOT_COMPLETED';
};

/**
 * Entry point used only by an explicit high-level sale retry after the strict
 * allocator reports that the stable K already has a durable owner.
 */
export const retryExistingFinancialIntentExplicitly = async ({
  intentId,
  candidateIntent,
  licenseKey,
  actorHandle,
  project = applyFinancialProjection,
  leaseMs,
  executionScope = null
} = {}) => {
  const initial = await getFinancialIntent(intentId);
  if (!initial) throw new Error('FINANCIAL_INTENT_NOT_FOUND');
  if (!['sale.cashier', 'sale.cashier_inventory', 'sale.credit', 'sale.split', 'sale.layaway_complete'].includes(initial.operationType)) {
    throw new Error('FINANCIAL_RECOVERY_EXPLICIT_RETRY_UNSUPPORTED');
  }
  assertFinancialIntentRetryEquivalence(initial, candidateIntent, actorHandle);

  const result = await runTrackedActorOperationWithHandle(actorHandle, 'financialIntent.recover', () => recoverFinancialIntentInternal({
    intentId,
    licenseKey,
    actorHandle,
    project,
    leaseMs,
    explicitRetry: true,
    candidateIntent,
    executionScope
  }));
  const intent = await getFinancialIntent(intentId);
  if (intent?.status === FINANCIAL_INTENT_STATUS.COMPLETED && intent.responsePayload) {
    return { ...result, intentId, intent, response: intent.responsePayload };
  }

  const code = explicitRetryFailure({ intent, result });
  const error = new Error(code);
  error.code = code;
  error.recovery = result;
  throw error;
};
