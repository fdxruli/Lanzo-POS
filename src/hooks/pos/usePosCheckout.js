// src/hooks/pos/usePosCheckout.js
import { useCallback, useEffect, useRef, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { canCreateCreditSale } from '../../services/auth/salesPermissionPolicy';
import { rememberPrepaymentCheckout, forgetPrepaymentCheckout, recoverPrepaymentCheckout, refreshPersistedActorCheckoutOwnership, getPendingActorOperations, subscribeActorOperationalActivity, runTrackedActorOperationWithHandle } from '../../services/auth/actorOperationalHandoff';
import { getEcommercePosContextIdentity } from '../../services/ecommerce/ecommercePosDraftService';
import { useAppStore } from '../../store/useAppStore';
import { broadcastDBChange } from '../../services/products/productCatalogEvents';
import { showConfirmModal, showMessageModal } from '../../services/utils';
import { db, STORES } from '../../services/db/dexie';
import { SALE_STATUS } from '../../services/sales/financialStats';
import { normalizeCartItems } from '../../utils/cartLineIdentity';
import { resolveImmutableOrderCreatedAt } from '../../services/sales/stableSaleTimestamp';
import { CHECKOUT_PROJECTION_APPLIED_EVENT, CHECKOUT_RECOVERY_RESULT_EVENT, checkoutLeaseAllowsParking, checkoutIntentsForOrder, hasBoundDispatchedDirectReview, isCheckoutSaleIntent, isDirectCheckoutDraft, isCommerciallyParkedCheckout, isParkedEcommerceFinancialReview, ownsDurableCheckout, releaseCheckoutWithoutIntent } from '../../services/financial/checkoutAttemptRecovery';
import { hasCommittedCheckoutReceipt, reconcileCommittedCheckoutLocks } from '../../services/auth/committedCheckoutLockReconciliation';
import { salesCloudShadowService } from '../../services/salesCloud/salesCloudShadowService';
import { useActiveOrders } from './useActiveOrders';
import { appliedCheckoutState, confirmedCheckoutMessage, describeCheckoutRecoveryState } from './checkoutRecoveryStatus';
import { validateCartCheckoutPriority } from '../../services/sales/localCartPriority';
import { handlePosActorAuthorityError, runPosActorUiOperation } from './posActorAuthorityUi';
import { Money } from '../../utils/moneyMath';
import { pharmacyPrescriptionRequirement } from '../../services/pharmacy/pharmacyDispensation';
import { normalizeRestaurantSplitPaymentMethod } from '../../services/sales/paymentMethodContract';
import { normalizeStableSaleTimestamp } from '../../services/sales/stableSaleTimestamp';
import {
    prepareCustomerMessageOutbox,
    showCustomerMessageOutboxModal
} from '../../services/customerMessaging';
import { validateFefoSelectionBeforeCheckout } from '../../services/sales/fefoSaleValidation';
import { getRestaurantOrderCloudStatusSnapshot } from '../restaurant/useRestaurantOrderCloudStatus';
import { reconcileCartWithCancelledRestaurantItems } from '../../services/restaurant/restaurantOrderReconciliation';
import {
    isRestaurantCloudTableTerminal,
    isRestaurantCloudTableSettlementRequired,
    restaurantCloudTableTerminalBlockedResult
} from '../../services/restaurant/restaurantCloudTableGuards';
import {
    closeRestaurantCloudOrderAfterSuccessfulPayment,
    retryPendingRestaurantCloudOrderCloses
} from '../../services/restaurant/restaurantOrderCheckoutClose';
import {
    isCloudSalesCashierEnabled,
    isCloudSalesCreditEnabled,
    isRestaurantOrdersCloudEnabled
} from '../../services/sync/syncConstants';
import {
    ECOMMERCE_POS_CHECKOUT_MESSAGE,
    getEcommercePosBlockedResult,
    isEcommercePosEffectBlocked
} from '../../services/ecommerce/ecommercePosDraftGuards';
import {
    buildCheckoutAlreadyActiveResult,
    buildCheckoutTargetChangedResult,
    buildStaleCheckoutAttemptResult,
    ownsCheckoutSnapshot,
    resolveCheckoutTarget
} from './checkoutTargetIdentity';
import { applyFinancialProjection } from '../../services/financial/financialProjectionRegistry';
import { registerCheckoutProjectionAdmissionGuard } from '../../services/financial/checkoutProjectionAdmission';

const runPosCheckoutOperation = (action, ...args) => runPosActorUiOperation('checkout', (...params) => {
    actorRuntimeController.capture('pos');
    return action(...params);
}, ...args);

const presentationOwnerFor = (orderId, attemptId, handle) => ({
    orderId, attemptId, actorKey: handle.actorKey, actorGeneration: handle.generation,
    actorSessionId: handle.sessionId, deviceRef: handle.deviceRef,
    tenantId: handle.tenant?.opaqueId, tenantDatabase: handle.tenant?.databaseName,
    tenantGeneration: handle.tenant?.generation
});
const samePresentationOwner = (a, b) => Boolean(a && b && [
    'orderId', 'attemptId', 'actorKey', 'actorGeneration', 'actorSessionId',
    'deviceRef', 'tenantId', 'tenantDatabase', 'tenantGeneration'
].every(key => a[key] === b[key]));
const buildObsoleteCheckoutActionResult = context => ({
    success: false,
    ignored: true,
    staleAttempt: true,
    code: 'CHECKOUT_ACTION_OBSOLETE',
    orderId: context?.orderId || null,
    checkoutAttemptId: context?.checkoutAttemptId || null
});

const hasDirectEvidenceMismatch = (order, intents, handle) => {
    if (!isDirectCheckoutDraft(order) || !order.isLockedForCheckout) return false;
    const bound = order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey
        || order.checkoutParkedAttemptId || order.checkoutDirectReviewHashV1;
    if (!bound) return intents.length > 0;
    const [intent] = intents;
    return intents.length !== 1 || !ownsDurableCheckout(order, order.checkoutAttemptId, handle)
        || order.checkoutFinancialIntentId !== intent.id
        || order.checkoutFinancialIdempotencyKey !== intent.idempotencyKey
        || (order.checkoutParkedAttemptId && order.checkoutParkedAttemptId !== order.checkoutAttemptId)
        || (order.checkoutDirectReviewHashV1 && order.checkoutDirectReviewHashV1 !== intent.requestHash);
};

const directReviewMessage = status => {
    if (status === 'BLOCKED') {
        return 'El pedido está apartado y protegido. Falta un recibo de cobro o de reversión. Conserva la referencia para revisión con soporte. No repitas el cobro. Puedes iniciar otra venta independiente.';
    }
    const outcome = status === 'COMPLETED'
        ? 'Cobro confirmado en Cloud. Falta verificar la actualización local.'
        : 'El resultado sigue sin confirmarse.';
    return outcome + ' El pedido está apartado y protegido. No repitas el cobro. Puedes iniciar otra venta independiente.';
};

const checkoutReleaseTokenKey = (handle, orderId, attemptId) => [handle.tenant?.opaqueId,
    handle.tenant?.databaseName, handle.actorKey, handle.deviceRef, orderId, attemptId].join(':');

const releasedCheckoutOutcome = reason => {
    if (reason === 'discount_rollback') return {
        code: 'CHECKOUT_RECOVERED_DISCOUNT_REJECTED',
        message: 'Cloud rechazó el motivo del descuento y no confirmó la venta. Corrige el descuento antes de confirmar un nuevo cobro. Verifica cualquier pago externo.'
    };
    if (reason === 'loyalty_eligibility_rollback') return {
        code: 'CHECKOUT_RECOVERED_LOYALTY_REJECTED',
        message: 'Cloud rechazó el canje y confirmó la reversión transaccional. El pedido quedó liberado; verifica cualquier pago externo y corrige el medio de pago antes de confirmar un nuevo cobro.'
    };
    if (reason === 'customer_rollback') return {
        code: 'CHECKOUT_RECOVERED_CUSTOMER_REJECTED',
        message: 'Cloud rechazó al cliente seleccionado y no confirmó la venta. Actualiza el directorio o selecciona otro cliente. Verifica cualquier pago externo antes de continuar.'
    };
    return {
        code: 'CHECKOUT_RECOVERED_UNSENT',
        message: 'Borrador recuperado. Lanzo no confirmó esta venta. Antes de volver a cobrar, verifica si hubo un pago externo'
    };
};

const hasCheckoutWriter = (actorHandle, verificationId) => getPendingActorOperations().some(operation =>
    operation.id !== verificationId && operation.actorKey === actorHandle.actorKey
    && operation.tenantOpaqueId === actorHandle.tenant?.opaqueId
    && ['sales.processSale', 'activeOrders.lockOrderForCheckout', 'checkout.verify', 'financialIntent.recover'].includes(operation.label));
const hasIncompatibleCheckoutWriter = (actorHandle, verificationId = null) => getPendingActorOperations().some(operation =>
    operation.id !== verificationId && operation.actorKey === actorHandle.actorKey
    && operation.tenantOpaqueId === actorHandle.tenant?.opaqueId
    && ['sales.processSale', 'activeOrders.lockOrderForCheckout', 'checkout.verify'].includes(operation.label));

const parkDurablePendingCloudCheckout = async (snapshot, result, mode, verificationId) => {
    const historical = mode === 'historical';
    const prospective = mode === 'prospective';
    const currentFailure = mode === 'current';
    if (!historical && !prospective && !currentFailure) return false;
    const { orderId, checkoutAttemptId } = snapshot;
    if (snapshot.origin === 'ecommerce') return false;
    if (currentFailure) {
        snapshot.presentationHandle?.assertCurrent('pos');
        if (!snapshot.presentationHandle || !snapshot.presentationFinancialStarted
            || (result?.saleId && result.saleId !== orderId)) return false;
    }

    const actorHandle = actorRuntimeController.capture('pos');
    const sales = db.table(STORES.SALES);
    const intents = db.table(STORES.FINANCIAL_INTENTS);
    // A new session may inspect the same actor/device's historical attempt,
    // but the order and intent must retain their original common generation.
    const matchesOrder = order => ownsDurableCheckout(order, checkoutAttemptId, actorHandle)
        && (historical || prospective || order.checkoutActorGeneration === actorHandle.generation);
    const readBound = async () => {
        const order = await sales.get(orderId);
        if (!matchesOrder(order) || !order.checkoutFinancialIntentId || !order.checkoutFinancialIdempotencyKey) return null;
        if (!historical && ((result?.financialIntentId && order.checkoutFinancialIntentId !== result.financialIntentId)
            || (result?.financialIdempotencyKey && order.checkoutFinancialIdempotencyKey !== result.financialIdempotencyKey))) return null;
        const intent = await intents.get(order.checkoutFinancialIntentId);
        if (!hasBoundDispatchedDirectReview(order, intent)
            || (await checkoutIntentsForOrder(intents, orderId, order, actorHandle)).length !== 1) return null;
        // Preserve the old explicit BLOCKED verification; other classifications
        // are only accepted for checkouts created under this release.
        if (historical ? !checkoutLeaseAllowsParking(intent) || intent.status !== 'BLOCKED' || intent.lastReceiptStatus !== 'BLOCKED'
            : order.checkoutContinuityVersion !== 1
              || (currentFailure && intent.originActorSessionId !== actorHandle.sessionId)
              || (prospective && !checkoutLeaseAllowsParking(intent))) return null;
        return { order, intent };
    };
    const evidence = await db.transaction('r', sales, intents, readBound);
    if (!evidence) return false;
    const { intent } = evidence;
    const { assertFinancialIntentRecoveryAuthority } = await import('../../services/financial/financialIntentLedger');
    const { canonicalJsonV1, financialRequestHashV1 } = await import('../../services/financial/financialCanonicalV1');
    assertFinancialIntentRecoveryAuthority(intent, actorHandle);
    const { canonicalRequest, requestHash } = await financialRequestHashV1({
        operationType: intent.operationType, request: intent.requestPayload, actorKey: intent.originActorKey,
        cashSessionId: intent.cashSessionId, cashStationId: intent.cashStationId
    });
    actorHandle.assertCurrent('pos');
    if (requestHash !== intent.requestHash
        || canonicalJsonV1(canonicalRequest) !== canonicalJsonV1(intent.canonicalRequest)) return null;

    return db.transaction('rw', sales, intents, async () => {
        const current = await readBound();
        actorHandle.assertCurrent('pos');
        if (!current || current.intent.id !== intent.id || current.intent.idempotencyKey !== intent.idempotencyKey
            || current.intent.requestHash !== requestHash
            || current.intent.operationType !== intent.operationType
            || current.intent.originActorSessionId !== intent.originActorSessionId
            || current.intent.cashSessionId !== intent.cashSessionId || current.intent.cashStationId !== intent.cashStationId
            || (current.intent.status !== intent.status
                || current.intent.lastReceiptStatus !== intent.lastReceiptStatus
                || current.intent.dispatchAttemptCount !== intent.dispatchAttemptCount
                || current.intent.firstDispatchAt !== intent.firstDispatchAt
                || current.intent.lastDispatchAt !== intent.lastDispatchAt
                || current.intent.recoveryLeaseId !== intent.recoveryLeaseId
                || current.intent.recoveryLeaseUntil !== intent.recoveryLeaseUntil
                || canonicalJsonV1(current.intent.responsePayload ?? null) !== canonicalJsonV1(intent.responsePayload ?? null))
            || canonicalJsonV1(current.intent.canonicalRequest) !== canonicalJsonV1(canonicalRequest)
            || canonicalJsonV1(current.intent.requestPayload) !== canonicalJsonV1(intent.requestPayload)) return null;
        assertFinancialIntentRecoveryAuthority(current.intent, actorHandle);
        if (!currentFailure && hasCheckoutWriter(actorHandle, verificationId)) return null;
        const marker = { checkoutParkedAttemptId: checkoutAttemptId, ...(!historical ? { checkoutDirectReviewHashV1: requestHash } : {}) };
        if (current.order.checkoutParkedAttemptId !== checkoutAttemptId
            && await sales.update(orderId, marker) !== 1) return null;
        if (!currentFailure && hasCheckoutWriter(actorHandle, verificationId)) throw new Error('CHECKOUT_PROCESSING');
        actorHandle.assertCurrent('pos');
        return { order: { ...current.order, ...marker }, status: current.intent.status };
    });
};

const reflectDirectCheckoutParking = durable => {
    useActiveOrders.setState(state => {
        const order = state.activeOrders.get(durable.id);
        if (!order || order.checkoutAttemptId !== durable.checkoutAttemptId || !order.isLockedForCheckout) return state;
        const activeOrders = new Map(state.activeOrders);
        activeOrders.set(order.id, {
            ...order, checkoutDraft: durable.checkoutDraft ?? !durable.isSaved,
            status: durable.status, checkoutDirectReviewHashV1: durable.checkoutDirectReviewHashV1,
            checkoutActorKey: durable.checkoutActorKey,
            checkoutFinancialIntentId: durable.checkoutFinancialIntentId,
            checkoutFinancialIdempotencyKey: durable.checkoutFinancialIdempotencyKey,
            checkoutParkedAttemptId: durable.checkoutParkedAttemptId
        });
        return { activeOrders };
    });
};

const isPotentiallyUnresolvedEcommerceIntent = intent => Boolean(
    isCheckoutSaleIntent(intent)
    && (intent.status === 'PREPARED'
        ? intent.dispatchAttemptCount === 0
        : ['DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED', 'BLOCKED', 'CONFLICT'].includes(intent.status)
            && Number.isInteger(intent.dispatchAttemptCount)
            && intent.dispatchAttemptCount > 0)
);

const readOwnedEcommerceFinancialAttempt = async (snapshot) => {
    const actorHandle = actorRuntimeController.capture('pos');
    actorHandle.assertCurrent('pos');
    const active = useActiveOrders.getState().activeOrders.get(snapshot.orderId);
    const durable = await db.table(STORES.SALES).get(snapshot.orderId);
    const checkout = active?.ecommerceCheckoutSnapshot || {};
    const conversionKey = checkout.ecommerceConversionKey;
    const financialKey = active?.ecommerceCloudAuthorityGeneration
        ? `ecommerce:${active.ecommerceOrderId}:${active.ecommerceCloudAuthorityGeneration}` : conversionKey;
    const claimIdentity = checkout.ecommerceClaimIdentity || null;
    // The ecommerce gate verifies the FIN01 result before control returns
    // here. An uncertain intent therefore commonly reaches this handler after
    // the gate has moved processing_sale -> error. Keep that same
    // payment-confirmed attempt eligible for durable parking.
    const ownershipFailures = [
        !conversionKey && 'conversion_key',
        active?.origin !== 'ecommerce' && 'active_origin',
        active?.isLockedForCheckout !== true && 'active_lock',
        active?.checkoutAttemptId !== snapshot.checkoutAttemptId && 'active_checkout_attempt',
        active?.ecommerceCanonicalCheckoutAttemptId !== snapshot.checkoutAttemptId && 'active_canonical_attempt',
        !['processing_sale', 'error'].includes(active?.ecommerceConversionStatus) && 'conversion_status',
        !active?.ecommercePaymentConfirmedAt && 'payment_not_confirmed',
        active?.ecommerceConversionActorIdentity !== actorHandle.actorKey && 'active_actor',
        active?.ecommerceCheckoutLockActorIdentity !== actorHandle.actorKey && 'active_lock_actor',
        active?.ecommerceCheckoutLockAttemptId !== active?.ecommerceConversionAttemptId && 'active_lock_attempt',
        !claimIdentity && 'snapshot_claim_identity',
        (active?.ecommerceClaimIdentity && active.ecommerceClaimIdentity !== claimIdentity) && 'active_claim_identity_mismatch',
        !active?.ecommerceLicenseIdentity && 'license_identity',
        durable?.origin !== 'ecommerce' && 'durable_origin',
        durable?.isLockedForCheckout !== true && 'durable_lock',
        durable?.checkoutAttemptId !== snapshot.checkoutAttemptId && 'durable_checkout_attempt',
        durable?.ecommerceOrderId !== active?.ecommerceOrderId && 'durable_order_identity',
        (durable?.ecommerceClaimIdentity && durable.ecommerceClaimIdentity !== claimIdentity) && 'durable_claim_identity_mismatch',
        durable?.ecommerceCheckoutSnapshot?.ecommerceClaimIdentity !== claimIdentity && 'durable_snapshot_claim_identity_mismatch',
        durable?.ecommerceLicenseIdentity !== active?.ecommerceLicenseIdentity && 'durable_license',
        durable?.ecommerceConversionAttemptId !== active?.ecommerceConversionAttemptId && 'durable_conversion_attempt',
        durable?.ecommerceConversionActorIdentity !== active?.ecommerceConversionActorIdentity && 'durable_actor',
        durable?.ecommerceCanonicalCheckoutAttemptId !== snapshot.checkoutAttemptId && 'durable_canonical_attempt',
        durable?.ecommerceCheckoutSnapshot?.ecommerceConversionKey !== conversionKey && 'durable_conversion_key'
    ].filter(Boolean);
    if (ownershipFailures.length) {
        console.warn('[Checkout recovery] Ecommerce FIN01 attempt not parked:', ownershipFailures.join(', '));
        return null;
    }

    const intent = await db.table(STORES.FINANCIAL_INTENTS)
        .where('idempotencyKey')
        .equals(financialKey)
        .first();
    actorHandle.assertCurrent('pos');
    const intentOrderId = intent?.requestPayload?.sale?.ecommerce_order_id
        || intent?.requestPayload?.sale?.metadata?.ecommerceOrderId
        || intent?.requestPayload?.sale?.metadata?.ecommerce_order_id;
    if (!isPotentiallyUnresolvedEcommerceIntent(intent)
        || intent.requestPayload?.sale?.local_sale_id !== snapshot.orderId
        || String(intentOrderId || '') !== String(active.ecommerceOrderId)
        || intent.requestPayload?.sale?.metadata?.ecommerceConversionKey !== conversionKey
        || intent.idempotencyKey !== financialKey
        || intent.originActorKey !== actorHandle.actorKey
        || intent.originTenantOpaqueId !== actorHandle.tenant?.opaqueId
        || intent.originTenantDatabaseName !== actorHandle.tenant?.databaseName
        || (intent.originDeviceRef && intent.originDeviceRef !== actorHandle.deviceRef)) return null;

    return { actorHandle, active, durable, intent, conversionKey, claimIdentity };
};

const hasDurableProtectedEcommercePaymentAttempt = async (snapshot) => {
    const durable = await db.table(STORES.SALES).get(snapshot.orderId);
    const active = useActiveOrders.getState().activeOrders.get(snapshot.orderId);
    const conversionKey = snapshot.order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey
        || active?.ecommerceCheckoutSnapshot?.ecommerceConversionKey;
    return Boolean(
        durable?.id === snapshot.orderId
        && durable.origin === 'ecommerce'
        && durable.isLockedForCheckout === true
        && durable.checkoutAttemptId === snapshot.checkoutAttemptId
        && durable.ecommerceCanonicalCheckoutAttemptId === snapshot.checkoutAttemptId
        && durable.ecommercePaymentConfirmedAt
        && durable.ecommerceOrderId
        && durable.ecommerceLicenseIdentity
        && conversionKey
        && durable.ecommerceCheckoutSnapshot?.ecommerceConversionKey === conversionKey
        && (!active || (
            active.origin === 'ecommerce'
            && active.isLockedForCheckout === true
            && active.checkoutAttemptId === snapshot.checkoutAttemptId
            && active.ecommerceCanonicalCheckoutAttemptId === snapshot.checkoutAttemptId
            && active.ecommerceOrderId === durable.ecommerceOrderId
            && active.ecommerceLicenseIdentity === durable.ecommerceLicenseIdentity
        ))
    );
};

const preserveDispatchedEcommerceFinancialAttempt = async (snapshot, result) => {
    if (snapshot?.origin !== 'ecommerce' || result?.success === true || result?.code === 'CLOUD_COMMIT_UNCERTAIN') {
        return result;
    }

    try {
        const evidence = await readOwnedEcommerceFinancialAttempt(snapshot);
        if (!evidence) {
            // A confirmed payment with a still locked, durable ecommerce row
            // must not flow through ordinary checkout cleanup when ownership
            // details cannot be reconciled. Keep the lock and expose only the
            // supported FIN01 verification path; do not link another actor's
            // financial intent to this order.
            if (await hasDurableProtectedEcommercePaymentAttempt(snapshot)) {
                return {
                    ...result,
                    code: 'CLOUD_COMMIT_UNCERTAIN',
                    saleId: snapshot.orderId,
                    ecommerceRecoveryOwnershipUnverified: true
                };
            }
            return result;
        }
        return {
            ...result,
            code: 'CLOUD_COMMIT_UNCERTAIN',
            saleId: snapshot.orderId,
            financialIntentId: evidence.intent.id,
            financialIdempotencyKey: evidence.intent.idempotencyKey
        };
    } catch (error) {
        // A failed local read after payment confirmation cannot prove that no
        // FIN01 attempt exists. The caller keeps the lock for ecommerce recovery.
        console.warn('[Checkout recovery] No se pudo inspeccionar la intención ecommerce tras el despacho:', error?.code || error?.message || 'UNKNOWN');
        return {
            ...result,
            code: 'CLOUD_COMMIT_UNCERTAIN',
            saleId: snapshot.orderId
        };
    }
};

const parkDurablePendingEcommerceCheckout = async (snapshot, result) => {
    if (useActiveOrders.getState().activeOrders.get(snapshot.orderId)?.ecommerceCloudAuthorityGeneration) return false;
    if (result.saleId !== snapshot.orderId || !result.financialIntentId || !result.financialIdempotencyKey) return false;
    const evidence = await readOwnedEcommerceFinancialAttempt(snapshot);
    if (!evidence
        || evidence.intent.id !== result.financialIntentId
        || evidence.intent.idempotencyKey !== result.financialIdempotencyKey) return false;

    const sales = db.table(STORES.SALES);
    const intents = db.table(STORES.FINANCIAL_INTENTS);
    const parked = await db.transaction('rw', sales, intents, async () => {
        const [durable, intent] = await Promise.all([
            sales.get(snapshot.orderId),
            intents.get(evidence.intent.id)
        ]);
        evidence.actorHandle.assertCurrent('pos');
        if (!durable
            || durable.origin !== 'ecommerce'
            || durable.isLockedForCheckout !== true
            || durable.checkoutAttemptId !== snapshot.checkoutAttemptId
            || durable.ecommerceOrderId !== evidence.active.ecommerceOrderId
            || durable.ecommerceCheckoutSnapshot?.ecommerceClaimIdentity !== evidence.claimIdentity
            || (durable.ecommerceClaimIdentity && durable.ecommerceClaimIdentity !== evidence.claimIdentity)
            || durable.ecommerceLicenseIdentity !== evidence.active.ecommerceLicenseIdentity
            || durable.ecommerceConversionAttemptId !== evidence.active.ecommerceConversionAttemptId
            || durable.ecommerceCanonicalCheckoutAttemptId !== snapshot.checkoutAttemptId
            || !isPotentiallyUnresolvedEcommerceIntent(intent)
            || intent?.requestHash !== evidence.intent.requestHash
            || intent?.idempotencyKey !== evidence.conversionKey) return null;
        const marker = {
            checkoutFinancialIntentId: intent.id,
            checkoutFinancialIdempotencyKey: intent.idempotencyKey,
            checkoutParkedAttemptId: snapshot.checkoutAttemptId,
            ecommerceClaimIdentity: evidence.claimIdentity
        };
        if (await sales.update(snapshot.orderId, marker) !== 1) return null;
        evidence.actorHandle.assertCurrent('pos');
        return { ...durable, ...marker };
    });
    if (!parked) return false;

    useActiveOrders.setState(state => {
        const current = state.activeOrders.get(snapshot.orderId);
        if (!current || current.checkoutAttemptId !== snapshot.checkoutAttemptId) return state;
        const activeOrders = new Map(state.activeOrders);
        activeOrders.set(snapshot.orderId, {
            ...current,
            checkoutFinancialIntentId: parked.checkoutFinancialIntentId,
            checkoutFinancialIdempotencyKey: parked.checkoutFinancialIdempotencyKey,
            checkoutParkedAttemptId: parked.checkoutParkedAttemptId
        });
        return { activeOrders };
    });
    return parked;
};

const CLOUD_TURN_REQUIRED_PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'credit', 'mixed']);
const POS_CHECKOUT_SNAPSHOT_STALE = 'POS_CHECKOUT_SNAPSHOT_STALE';
const POS_CHECKOUT_SNAPSHOT_STALE_MESSAGE = 'La orden activa cambió. Cierra el cobro y vuelve a iniciarlo desde la orden actual.';

const CHECKOUT_INTEGRITY_OPTIONS = {
    reason: 'sale_checkout',
    transactionMode: true,
    refreshProfile: false,
    forceRemote: false,
    allowLocalOnly: true
};

const createCheckoutAttemptId = () => {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }

    return `checkout-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const countSellableItems = (items = []) => (
    (Array.isArray(items) ? items : []).filter((item) => Number(item?.quantity) > 0).length
);

const shouldRequireOpenCashSessionForCloudSale = (licenseDetails) => Boolean(
    licenseDetails?.valid &&
    (
        isCloudSalesCashierEnabled(licenseDetails) ||
        isCloudSalesCreditEnabled(licenseDetails)
    )
);

const canUseAnyCloudRestaurantSettlement = (licenseDetails) => Boolean(
    licenseDetails?.valid &&
    isRestaurantOrdersCloudEnabled(licenseDetails) &&
    (
        isCloudSalesCashierEnabled(licenseDetails) ||
        isCloudSalesCreditEnabled(licenseDetails)
    )
);

const buildCloudRestaurantSettlementRequiredResult = () => ({
    success: false,
    errorType: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED',
    code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED',
    message: 'La comanda cloud requiere una caja conectada para validar y liquidar la mesa. No se cobró localmente.'
});

const hasOpenCashSession = (session) => (
    session?.estado === 'abierta' || session?.status === 'open'
);

const buildCashNeedsOpeningError = () => Object.assign(
    new Error('La caja requiere apertura manual. Confirma el fondo inicial.'),
    { code: 'CAJA_NEEDS_OPENING' }
);

const getPosCheckoutSnapshotStaleResult = () => ({
    success: false,
    code: POS_CHECKOUT_SNAPSHOT_STALE,
    message: POS_CHECKOUT_SNAPSHOT_STALE_MESSAGE
});

const normalizePaymentMethod = (method) => {
    const raw = String(method || '').trim().toLowerCase();
    return normalizeRestaurantSplitPaymentMethod(raw) || raw;
};

const getPaymentCashSessionRequirement = (paymentData = {}, licenseDetails = null) => {
    const paymentMethod = normalizePaymentMethod(paymentData.paymentMethod);
    const initialPaymentMethod = normalizePaymentMethod(
        paymentData.initialPaymentMethod ||
        paymentData.abonoPaymentMethod ||
        paymentData.creditPaymentMethod ||
        paymentData.partialPaymentMethod ||
        'efectivo'
    );
    const hasInitialCreditPayment = paymentMethod === 'credit'
        && Money.init(paymentData.amountPaid || 0).gt(0);
    const hasMixedCash = paymentMethod === 'mixed' && Array.isArray(paymentData.payments)
        && paymentData.payments.some(payment => normalizePaymentMethod(payment?.method) === 'cash');
    const hasCashComponent = paymentMethod === 'cash'
        || hasMixedCash
        || (hasInitialCreditPayment && initialPaymentMethod === 'cash');
    const requiresOpenCashSession = shouldRequireOpenCashSessionForCloudSale(licenseDetails)
        ? CLOUD_TURN_REQUIRED_PAYMENT_METHODS.has(paymentMethod)
        : hasCashComponent;

    return { paymentMethod, requiresOpenCashSession };
};

const deepClone = (value) => {
    if (typeof structuredClone === 'function') return structuredClone(value);
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => deepClone(item));

    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, deepClone(item)])
    );
};

const buildKitchenReviewResult = (overrides = {}) => ({
    canContinue: true,
    orderItems: null,
    removedCancelledItems: [],
    removedCount: 0,
    ...overrides
});

const confirmKitchenStatusBeforeCheckout = async ({
    licenseDetails,
    localOrderId,
    orderItems = [],
    shouldVerifyCloudKitchen = false
}) => {
    if (!shouldVerifyCloudKitchen || !localOrderId) {
        return buildKitchenReviewResult();
    }

    try {
        const response = await getRestaurantOrderCloudStatusSnapshot({
            licenseDetails,
            localOrderId,
            force: true
        });

        if (response?.skipped || response?.found === false || !response?.order) {
            return buildKitchenReviewResult();
        }

        if (response?.success === false) {
            showMessageModal(
                'No se pudo verificar cocina cloud. Revisa la mesa antes de cobrar.',
                null,
                {
                    title: 'Verificación de cocina no disponible',
                    type: 'warning',
                    confirmButtonText: 'Entendido'
                }
            );
            return buildKitchenReviewResult({ canContinue: false });
        }

        const summary = response.summary || {};

        if (summary.hasCancelledItems) {
            const reconciliation = reconcileCartWithCancelledRestaurantItems(orderItems, summary.items);

            if (reconciliation.hasUnmatchedCancelledItems) {
                await showConfirmModal(
                    'Hay items cancelados en cocina que no se pudieron empatar con la cuenta. Abre la mesa y revisa antes de cobrar.',
                    {
                        title: summary.isCancelled ? 'Comanda cancelada en cocina' : 'Items cancelados en cocina',
                        type: 'warning',
                        confirmButtonText: 'Entendido',
                        showCancel: false
                    }
                );

                return buildKitchenReviewResult({ canContinue: false });
            }

            if (reconciliation.hasRemovableCancelledItems) {
                const confirmed = await showConfirmModal(
                    `Cocina canceló ${reconciliation.removedCount} item(s). Se retirarán de la cuenta antes de cobrar.`,
                    {
                        title: 'Ajustar cuenta antes de cobrar',
                        type: 'warning',
                        confirmButtonText: 'Retirar y cobrar',
                        cancelButtonText: 'Revisar mesa'
                    }
                );

                if (!confirmed) {
                    return buildKitchenReviewResult({ canContinue: false });
                }

                if (countSellableItems(reconciliation.kept) === 0) {
                    showMessageModal(
                        'No quedan productos activos para cobrar. Anula la venta si cocina canceló toda la comanda.',
                        null,
                        { type: 'warning' }
                    );
                    return buildKitchenReviewResult({ canContinue: false });
                }

                return buildKitchenReviewResult({
                    orderItems: reconciliation.kept,
                    removedCancelledItems: reconciliation.removed,
                    removedCount: reconciliation.removedCount
                });
            }

            return buildKitchenReviewResult();
        }

        if (summary.hasPendingItems || summary.hasPreparingItems || (!summary.isReady && !summary.isCancelled)) {
            const canContinue = await showConfirmModal(
                'La comanda aún no está marcada como lista en cocina.',
                {
                    title: 'Comanda aún en cocina',
                    type: 'warning',
                    confirmButtonText: 'Continuar de todos modos',
                    cancelButtonText: 'Volver a revisar'
                }
            );
            return buildKitchenReviewResult({ canContinue });
        }

        return buildKitchenReviewResult();
    } catch (error) {
        console.warn('[REST.5.1] No se pudo verificar cocina cloud antes de cobrar:', error);
        showMessageModal(
            'No se pudo verificar cocina cloud. Revisa la mesa antes de cobrar.',
            null,
            {
                title: 'Verificación de cocina no disponible',
                type: 'warning',
                confirmButtonText: 'Entendido'
            }
        );
        return buildKitchenReviewResult({ canContinue: false });
    }
};

export function usePosCheckout({
    pos,
    posSearch,
    modal,
    mobileCart,
    prescription,
    features,
    fetchActiveTablesCount
}) {
    const verifySessionIntegrity = pos.verifySessionIntegrity;
    const abrirCaja = pos.abrirCaja;
    const asegurarCajaAbierta = pos.asegurarCajaAbierta;
    const checkoutSnapshotRef = useRef(null);
    const handleProcessOrderRef = useRef(null);
    const processInFlightRef = useRef(false);
    const cashOpeningRef = useRef(null);
    const automaticRecoveryPromiseRef = useRef(null);
    const automaticRecoveryContextRef = useRef(null);
    const automaticRecoveryRetryRef = useRef(new Map());
    const automaticRecoveryTimersRef = useRef(new Map());
    const automaticRecoveryPendingRef = useRef(false);
    const checkoutWriterResumeTimerRef = useRef(null);
    const activeCheckoutRecoveryIntentCountsRef = useRef(new Map());
    const activeCheckoutActionsRef = useRef(new Map());
    const checkoutInteractionGenerationRef = useRef(0);
    const recoverInterruptedCheckoutsRef = useRef(null);
    const recoveryMutationPromiseRef = useRef(null);
    const durableReleasedAttemptsRef = useRef(new Map());
    const activeModalRef = useRef(modal.activeModal);
    activeModalRef.current = modal.activeModal;
    // Presentation evidence is deliberately ephemeral: after a reload an
    // unexplained lock must remain eligible for financial recovery.
    const [checkoutPresentation, setCheckoutPresentation] = useState(null);

    const recoveryRetryKey = (handle, orderId, attemptId) => [handle.tenant?.opaqueId,
        handle.tenant?.databaseName, handle.actorKey, handle.sessionId, handle.generation,
        handle.deviceRef, orderId, attemptId].join(':');
    const actorContextIdentity = handle => {
        const state = actorRuntimeController.getState();
        return [state.status, handle.actorKey, handle.sessionId, handle.generation, handle.deviceRef,
            handle.tenant?.opaqueId, handle.tenant?.databaseName, handle.tenant?.generation].join('|');
    };
    const deferredRecoveryError = () => Object.assign(new Error('CHECKOUT_RECOVERY_DEFERRED'), {
        code: 'CHECKOUT_RECOVERY_DEFERRED'
    });
    const runRecoveryMutation = useCallback(async (actorHandle, recoveryGeneration, mutate, verificationId = null,
        { deferIfMutationInFlight = false } = {}) => {
        actorHandle.assertCurrent('pos');
        if (recoveryGeneration !== checkoutInteractionGenerationRef.current
            || processInFlightRef.current
            || hasIncompatibleCheckoutWriter(actorHandle, verificationId)
            || ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
            return { admitted: false };
        }
        if (recoveryMutationPromiseRef.current) {
            if (deferIfMutationInFlight) return { admitted: false };
            await recoveryMutationPromiseRef.current;
            actorHandle.assertCurrent('pos');
            if (recoveryGeneration !== checkoutInteractionGenerationRef.current
                || processInFlightRef.current
                || hasIncompatibleCheckoutWriter(actorHandle, verificationId)
                || ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
                return { admitted: false };
            }
        }
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        recoveryMutationPromiseRef.current = gate;
        try {
            actorHandle.assertCurrent('pos');
            // No await occurs between the final check and gate ownership. A
            // new presentation waits for this durable write and its local
            // reconciliation instead of racing the last admission check.
            if (recoveryGeneration !== checkoutInteractionGenerationRef.current) return { admitted: false };
            return { admitted: true, value: await mutate() };
        } finally {
            if (recoveryMutationPromiseRef.current === gate) recoveryMutationPromiseRef.current = null;
            release();
        }
    }, []);
    const reconcileDurablyReleasedCheckout = useCallback(async ({ orderId, attemptId, actorHandle,
        recoveryGeneration }) => {
        const key = checkoutReleaseTokenKey(actorHandle, orderId, attemptId);
        const proof = durableReleasedAttemptsRef.current.get(key);
        if (!proof) return { handled: false };
        actorHandle.assertCurrent('pos');
        if (proof.orderId !== orderId || proof.attemptId !== attemptId
            || proof.actorKey !== actorHandle.actorKey
            || proof.actorGeneration !== actorHandle.generation
            || proof.actorSessionId !== actorHandle.sessionId
            || proof.deviceRef !== actorHandle.deviceRef
            || proof.tenantOpaqueId !== actorHandle.tenant?.opaqueId
            || proof.tenantDatabaseName !== actorHandle.tenant?.databaseName) {
            return { handled: true, success: false, code: 'CHECKOUT_RELEASE_CONTEXT_MISMATCH' };
        }
        const admission = await runRecoveryMutation(actorHandle, recoveryGeneration, () =>
            useActiveOrders.getState().reconcileReleasedCheckoutInMemory({ orderId, attemptId, actorHandle }));
        if (!admission.admitted) return { handled: true, success: false, code: 'CHECKOUT_RECOVERY_DEFERRED' };
        if (!admission.value?.success) {
            return { handled: true, success: false, code: admission.value?.code || 'CHECKOUT_RELEASE_DURABLE_MISMATCH' };
        }
        durableReleasedAttemptsRef.current.delete(key);
        const outcome = releasedCheckoutOutcome(proof.reason);
        return { handled: true, success: true, orderId, attemptId,
            reason: proof.reason || null, code: outcome.code, message: outcome.message };
    }, [runRecoveryMutation]);
    const getLiveCheckoutTarget = useCallback(({
        expectedOrderId = null,
        expectedOrigin = null
    } = {}) => {
        const state = useActiveOrders.getState();
        return resolveCheckoutTarget({
            state,
            posActiveOrderId: pos.activeOrderId,
            expectedOrderId,
            expectedOrigin
        });
    }, [pos.activeOrderId]);

    const captureCheckoutActivityContext = useCallback((args = [], overrides = {}) => {
        const actorHandle = actorRuntimeController.capture('pos');
        const options = args[0] && typeof args[0] === 'object' ? args[0] : {};
        const state = useActiveOrders.getState();
        const requestedOrderId = overrides.expectedOrderId
            ?? options.expectedOrderId
            ?? options.expectedOwner?.expectedOrderId
            ?? null;
        const orderId = requestedOrderId || state.currentOrderId || pos.activeOrderId || null;
        const order = orderId ? state.activeOrders.get(orderId) || null : null;
        const presentationSnapshot = overrides.presentationSnapshot
            || (checkoutSnapshotRef.current?.orderId === orderId ? checkoutSnapshotRef.current : null);
        return {
            actorHandle,
            interactionGeneration: null,
            selectedOrderId: state.currentOrderId || pos.activeOrderId || null,
            orderId,
            origin: overrides.expectedOrigin ?? options.expectedOrigin ?? order?.origin ?? null,
            checkoutAttemptId: overrides.expectedCheckoutAttemptId
                ?? options.expectedCheckoutAttemptId
                ?? options.expectedOwner?.expectedCheckoutAttemptId
                ?? presentationSnapshot?.checkoutAttemptId
                ?? order?.checkoutAttemptId
                ?? null,
            presentationSnapshot,
            presentationOwner: presentationSnapshot?.presentationOwner || null
        };
    }, [pos.activeOrderId]);

    const checkoutActionOwnerContextIsCurrent = useCallback((context, {
        allowClearedSnapshot = false, allowCompletedOrderCleared = false
    } = {}) => {
        if (!context) return true;
        try {
            context.actorHandle.assertCurrent('pos');
        } catch {
            return false;
        }
        const state = useActiveOrders.getState();
        const selectedOrder = state.currentOrderId ? state.activeOrders.get(state.currentOrderId) : null;
        const completedOrderCleared = allowCompletedOrderCleared
            && Boolean(selectedOrder)
            && state.currentOrderId !== context.orderId
            && selectedOrder.isSaved !== true
            && selectedOrder.isLockedForCheckout !== true
            && !selectedOrder.checkoutAttemptId
            && !selectedOrder.origin
            && !selectedOrder.ecommerceOrderId
            && Array.isArray(selectedOrder.items) && selectedOrder.items.length === 0
            && checkoutSnapshotRef.current === null;
        if (context.interactionGeneration !== checkoutInteractionGenerationRef.current && !completedOrderCleared) return false;
        const selectedOrderId = state.currentOrderId || pos.activeOrderId || null;
        if (!context.orderId) return selectedOrderId === null && !context.presentationSnapshot;
        if (selectedOrderId !== context.orderId && !completedOrderCleared) return false;
        if (context.presentationSnapshot && checkoutSnapshotRef.current !== context.presentationSnapshot) {
            if (!allowClearedSnapshot || checkoutSnapshotRef.current) return false;
        }
        if (context.presentationSnapshot && checkoutSnapshotRef.current
            && context.presentationOwner
            && !samePresentationOwner(checkoutSnapshotRef.current.presentationOwner, context.presentationOwner)) return false;
        return true;
    }, [pos.activeOrderId]);

    const checkoutActivityContextIsCurrent = useCallback(context => {
        if (!checkoutActionOwnerContextIsCurrent(context)) return false;
        if (!context) return true;
        const state = useActiveOrders.getState();
        if (!context.orderId) return true;
        const order = context.orderId ? state.activeOrders.get(context.orderId) : null;
        if (!order || (order.origin ?? null) !== (context.origin ?? null)) return false;
        if (context.checkoutAttemptId
            ? order.checkoutAttemptId !== context.checkoutAttemptId
            : Boolean(order.checkoutAttemptId)) return false;
        return true;
    }, [checkoutActionOwnerContextIsCurrent]);

    const runCheckoutActivity = useCallback(async (action, args, contextOverrides = {}) => {
        let context;
        try {
            context = captureCheckoutActivityContext(args, contextOverrides);
        } catch (error) {
            return handlePosActorAuthorityError(error, 'checkout') || { success: false, code: 'CHECKOUT_ACTION_OBSOLETE' };
        }
        const obsoleteResult = result => {
            if (context.presentationOwner) {
                setCheckoutPresentation(current => samePresentationOwner(current, context.presentationOwner) ? null : current);
            }
            return result?.code === 'CHECKOUT_ACTION_OBSOLETE'
                ? result : buildObsoleteCheckoutActionResult(context);
        };
        checkoutInteractionGenerationRef.current += 1;
        context.interactionGeneration = checkoutInteractionGenerationRef.current;
        const actionId = Symbol('checkout-action');
        activeCheckoutActionsRef.current.set(actionId, context);
        try {
            const pendingMutation = recoveryMutationPromiseRef.current;
            if (pendingMutation) await pendingMutation;
            if (!checkoutActivityContextIsCurrent(context)) return obsoleteResult();
            const result = await runPosCheckoutOperation(action, ...args, context);
            if (['CHECKOUT_RELEASE_PROJECTION_PENDING', 'CHECKOUT_VIEW_PENDING'].includes(result?.code)) {
                queueMicrotask(() => {
                    if (checkoutActionOwnerContextIsCurrent(context)
                        && !['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
                        void recoverInterruptedCheckoutsRef.current?.({ reason: 'released-checkout-view-retry' }).catch(() => {});
                    }
                });
            }
            return result?.code === 'CHECKOUT_ACTION_OBSOLETE' ? obsoleteResult(result) : result;
        } finally {
            activeCheckoutActionsRef.current.delete(actionId);
            if (activeCheckoutActionsRef.current.size === 0 && automaticRecoveryPendingRef.current
                && !automaticRecoveryPromiseRef.current) {
                automaticRecoveryPendingRef.current = false;
                queueMicrotask(() => {
                    void recoverInterruptedCheckoutsRef.current?.({ reason: 'deferred-checkout-work-resume' }).catch(() => {});
                });
            }
        }
    }, [captureCheckoutActivityContext, checkoutActivityContextIsCurrent,
        checkoutActionOwnerContextIsCurrent]);

    useEffect(() => registerCheckoutProjectionAdmissionGuard({
        capture: ({ actorHandle, intent }) => {
            actorHandle.assertCurrent('pos');
            return {
                actorHandle,
                orderId: intent?.requestPayload?.sale?.local_sale_id || null,
                interactionGeneration: checkoutInteractionGenerationRef.current,
                tenantGeneration: actorHandle.tenant?.generation ?? null
            };
        },
        isCurrent: token => {
            try { token.actorHandle.assertCurrent('pos'); } catch { return false; }
            if (token.interactionGeneration !== checkoutInteractionGenerationRef.current
                || token.tenantGeneration !== (token.actorHandle.tenant?.generation ?? null)) return false;
            const snapshot = checkoutSnapshotRef.current;
            if (processInFlightRef.current && snapshot?.orderId !== token.orderId) return false;
            if (['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)
                && !processInFlightRef.current) return false;
            for (const actionContext of activeCheckoutActionsRef.current.values()) {
                try { actionContext.actorHandle.assertCurrent('pos'); } catch { continue; }
                if (actionContext.orderId !== token.orderId) return false;
            }
            return true;
        }
    }), []);

    useEffect(() => {
        if (typeof useActiveOrders.subscribe !== 'function') return undefined;
        return useActiveOrders.subscribe((state, previous) => {
            if (state.currentOrderId !== previous.currentOrderId) {
                checkoutInteractionGenerationRef.current += 1;
                queueMicrotask(() => {
                    const recovery = recoverInterruptedCheckoutsRef.current?.({ reason: 'checkout-target-changed' });
                    recovery?.catch(() => {});
                });
            }
        });
    }, []);

    const setCheckoutAttemptOwnerInMemory = useCallback((orderId, checkoutAttemptId) => {
        const state = useActiveOrders.getState();
        const order = state.activeOrders.get(orderId);
        if (!order) return;

        const nextOrders = new Map(state.activeOrders);
        nextOrders.set(orderId, {
            ...order,
            checkoutAttemptId,
            ...(checkoutAttemptId ? {} : { checkoutSaleTimestamp: null })
        });
        useActiveOrders.setState({ activeOrders: nextOrders });
    }, []);

    const persistCheckoutAttemptOwnership = useCallback(async (orderId, checkoutAttemptId) => {
        try {
            await db.transaction('rw', db.table(STORES.SALES), async () => {
                const existing = await db.table(STORES.SALES).get(orderId);
                if (!existing?.isLockedForCheckout || (existing.checkoutAttemptId && existing.checkoutAttemptId !== checkoutAttemptId)) {
                    throw new Error('checkout_lock_missing_after_acquire');
                }
                await db.table(STORES.SALES).update(orderId, {
                    checkoutAttemptId,
                    ...(existing.checkoutAttemptId !== checkoutAttemptId ? { checkoutSaleTimestamp: null } : {})
                });
            });
            setCheckoutAttemptOwnerInMemory(orderId, checkoutAttemptId);
            return { success: true };
        } catch (error) {
            console.error('[usePosCheckout] No se pudo registrar la propiedad del lock:', {
                orderId,
                checkoutAttemptId,
                error: error?.message || 'checkout_lock_owner_persist_failed'
            });
            return {
                success: false,
                code: 'CHECKOUT_LOCK_OWNER_PERSIST_FAILED',
                message: error?.message || 'checkout_lock_owner_persist_failed'
            };
        }
    }, [setCheckoutAttemptOwnerInMemory]);

    const persistCheckoutSaleTimestamp = useCallback(async ({ orderId, checkoutAttemptId, candidateTimestamp }) => {
        const normalizedCandidate = normalizeStableSaleTimestamp(candidateTimestamp);
        if (!orderId || !checkoutAttemptId || !normalizedCandidate) {
            return { success: false, code: 'SALE_TIMESTAMP_REQUIRED' };
        }
        try {
            let stableTimestamp = null;
            await db.transaction('rw', db.table(STORES.SALES), async () => {
                const existing = await db.table(STORES.SALES).get(orderId);
                if (!existing?.isLockedForCheckout || existing.checkoutAttemptId !== checkoutAttemptId) {
                    throw new Error('checkout_attempt_owner_changed');
                }
                const persistedTimestamp = normalizeStableSaleTimestamp(existing.checkoutSaleTimestamp);
                stableTimestamp = persistedTimestamp || normalizedCandidate;
                if (!persistedTimestamp) {
                    await db.table(STORES.SALES).update(orderId, { checkoutSaleTimestamp: stableTimestamp });
                }
            });
            const state = useActiveOrders.getState();
            const order = state.activeOrders.get(orderId);
            if (order) {
                const nextOrders = new Map(state.activeOrders);
                nextOrders.set(orderId, { ...order, checkoutSaleTimestamp: stableTimestamp });
                useActiveOrders.setState({ activeOrders: nextOrders });
            }
            return { success: true, timestamp: stableTimestamp };
        } catch (error) {
            console.error('[usePosCheckout] No se pudo guardar la hora confirmada del cobro:', {
                orderId,
                checkoutAttemptId,
                error: error?.message || 'checkout_sale_timestamp_persist_failed'
            });
            return { success: false, code: 'CHECKOUT_SALE_TIMESTAMP_PERSIST_FAILED' };
        }
    }, []);

    const showEcommerceCheckoutBlocked = useCallback(() => {
        showMessageModal(
            ECOMMERCE_POS_CHECKOUT_MESSAGE,
            null,
            { type: 'warning' }
        );
        return getEcommercePosBlockedResult();
    }, []);

    const showStaleSnapshotBlocked = useCallback(() => {
        showMessageModal(
            POS_CHECKOUT_SNAPSHOT_STALE_MESSAGE,
            null,
            { type: 'warning' }
        );
        return getPosCheckoutSnapshotStaleResult();
    }, []);

    const currentSnapshotIsOwned = useCallback((snapshot) => ownsCheckoutSnapshot({
        snapshot: checkoutSnapshotRef.current,
        expectedOrderId: snapshot?.orderId,
        expectedCheckoutAttemptId: snapshot?.checkoutAttemptId
    }), []);

    const clearOwnedPresentation = useCallback((owner) => {
        setCheckoutPresentation(current => samePresentationOwner(current, owner) ? null : current);
    }, []);

    // A live, never-dispatched snapshot is positive evidence. Also check both
    // durable and in-memory protections; inability to read them fails closed.
    const canPresentPrepayment = useCallback(async (snapshot) => {
        const handle = snapshot?.presentationHandle;
        const isLive = () => {
            const state = useActiveOrders.getState();
            const order = state.activeOrders.get(snapshot?.orderId);
            try { handle?.assertCurrent('pos'); } catch { return false; }
            return Boolean(handle && snapshot?.presentationOwner && checkoutSnapshotRef.current === snapshot
                && snapshot.presentationFinancialStarted === false && !snapshot.localCommitUncertain
                && !snapshot.invalidated && !snapshot.consumed && snapshot.lockOwnedByCheckout === true
                && snapshot.lockReleased !== true && state.currentOrderId === snapshot.orderId
                && order?.isLockedForCheckout === true && order.checkoutAttemptId === snapshot.checkoutAttemptId
                && !order.checkoutFinancialIntentId && !order.checkoutFinancialIdempotencyKey
                && !order.checkoutSaleTimestamp && !order.ecommercePaymentConfirmedAt
                && !isCommerciallyParkedCheckout(order));
        };
        if (!isLive()) return false;
        try {
            const sales = db.table(STORES.SALES);
            const intents = db.table(STORES.FINANCIAL_INTENTS);
            const evidence = await db.transaction('r', sales, intents, async () => {
                const order = await sales.get(snapshot.orderId);
                return { order, intents: await checkoutIntentsForOrder(intents, snapshot.orderId, order, handle) };
            });
            const order = evidence.order;
            return Boolean(isLive() && order?.isLockedForCheckout === true
                && order.checkoutAttemptId === snapshot.checkoutAttemptId
                && !order.checkoutFinancialIntentId && !order.checkoutFinancialIdempotencyKey
                && !order.checkoutSaleTimestamp && !order.ecommercePaymentConfirmedAt
                && !isCommerciallyParkedCheckout(order) && evidence.intents.length === 0);
        } catch { return false; }
    }, []);

    const releaseCheckoutSnapshotLock = useCallback(async (
        snapshot,
        {
            reason = 'unspecified',
            expectedOrderId = snapshot?.orderId || null,
            expectedCheckoutAttemptId = snapshot?.checkoutAttemptId || null,
            requireCurrentSnapshot = false
        } = {}
    ) => {
        if (
            expectedOrderId
            && expectedCheckoutAttemptId
            && !ownsCheckoutSnapshot({
                snapshot,
                expectedOrderId,
                expectedCheckoutAttemptId
            })
        ) {
            return buildStaleCheckoutAttemptResult();
        }

        if (
            requireCurrentSnapshot
            && !ownsCheckoutSnapshot({
                snapshot: checkoutSnapshotRef.current,
                expectedOrderId,
                expectedCheckoutAttemptId
            })
        ) {
            return buildStaleCheckoutAttemptResult();
        }

        if (snapshot?.localCommitUncertain) return { success: false, code: snapshot.commitUncertainCode || 'LOCAL_COMMIT_UNCERTAIN', released: false };
        if (!snapshot?.orderId) {
            return { success: true, released: false, reason: 'missing_order_id' };
        }
        if (snapshot.lockOwnedByCheckout !== true) {
            return { success: true, released: false, reason: 'lock_not_owned', orderId: snapshot.orderId };
        }
        if (snapshot.lockReleased === true) {
            return { success: true, released: false, reason: 'already_released', orderId: snapshot.orderId };
        }
        if (snapshot.lockReleasePromise) {
            return snapshot.lockReleasePromise;
        }

        snapshot.lockReleaseInFlight = true;
        const releasePromise = (async () => {
            let unlockResult = null;
            let ownershipResult = 'owned';
            try {
                const unlock = async () => {
                    const persisted = await db.table(STORES.SALES).get(snapshot.orderId);
                    const memoryOrder = useActiveOrders.getState().activeOrders.get(snapshot.orderId) || null;
                    const persistedOwner = persisted?.checkoutAttemptId || null;
                    const memoryOwner = memoryOrder?.checkoutAttemptId || null;

                    if (persisted?.isLockedForCheckout === false && memoryOrder?.isLockedForCheckout !== true) {
                        ownershipResult = 'already_released';
                        return;
                    }

                    if (
                        (snapshot.recoveryHandle && (
                            persisted?.checkoutActorKey !== snapshot.recoveryHandle.actorKey ||
                            persisted?.checkoutActorGeneration !== snapshot.recoveryHandle.generation
                        )) ||
                        !snapshot.checkoutAttemptId ||
                        (persistedOwner && persistedOwner !== snapshot.checkoutAttemptId) ||
                        (memoryOwner && memoryOwner !== snapshot.checkoutAttemptId) ||
                        (!persistedOwner && !memoryOwner)
                    ) {
                        ownershipResult = 'lock_not_owned';
                        return;
                    }

                    if (snapshot.cancellationOnly &&
                        recoverPrepaymentCheckout(snapshot.orderId)?.checkoutAttemptId !== snapshot.checkoutAttemptId) {
                        throw new Error('CHECKOUT_RECOVERY_NO_LONGER_PREPAYMENT');
                    }
                    snapshot.recoveryHandle?.assertCurrent('pos');
                    if (persisted?.checkoutFinancialIntentId && persisted.status === 'open') throw new Error('CHECKOUT_FINANCIAL_PENDING');
                    if (snapshot.presentationFinancialStarted && isDirectCheckoutDraft(memoryOrder)
                        && persisted?.status === 'closed') throw new Error('CHECKOUT_COMMITTED_REVIEW_REQUIRED');
                    if (snapshot.origin === 'ecommerce') snapshot.presentationHandle?.assertCurrent('pos');
                    unlockResult = await useActiveOrders.getState().unlockOrder(snapshot.orderId, { expectedAttemptId: snapshot.checkoutAttemptId });
                    if (unlockResult?.success === false) {
                        throw new Error(unlockResult?.reason || 'unlock_order_failed');
                    }
                };

                const draft = useActiveOrders.getState().activeOrders.get(snapshot.orderId);
                if (snapshot.origin === 'ecommerce' || draft?.checkoutRecoveryVersion) {
                    // The store commits the appropriate release before publishing
                    // an editable order. Never clear a direct attempt separately.
                    await unlock();
                } else {
                    const sales = db.table(STORES.SALES);
                    await db.transaction('rw', sales, async () => {
                        await unlock();
                        if (ownershipResult === 'owned' && await sales.get(snapshot.orderId)) {
                            await sales.update(snapshot.orderId, {
                                checkoutAttemptId: null,
                                checkoutSaleTimestamp: null
                            });
                        }
                    });
                }

                if (ownershipResult !== 'owned') {
                    snapshot.lockReleased = true;
                    snapshot.lockOwnedByCheckout = false;
                    snapshot.lockReleaseInFlight = false;
                    snapshot.lockReleasePromise = null;
                    snapshot.lockReleaseError = null;
                    return {
                        success: true,
                        released: false,
                        reason: ownershipResult,
                        orderId: snapshot.orderId,
                        checkoutAttemptId: snapshot.checkoutAttemptId
                    };
                }

                forgetPrepaymentCheckout(snapshot.orderId, snapshot.checkoutAttemptId);
                if (!draft?.checkoutRecoveryVersion) setCheckoutAttemptOwnerInMemory(snapshot.orderId, null);
                snapshot.lockReleased = true;
                snapshot.lockOwnedByCheckout = false;
                snapshot.lockReleaseInFlight = false;
                snapshot.lockReleasePromise = null;
                snapshot.lockReleaseError = null;

                return {
                    success: true,
                    released: true,
                    orderId: snapshot.orderId,
                    checkoutAttemptId: snapshot.checkoutAttemptId,
                    unlockResult
                };
            } catch (error) {
                snapshot.lockReleaseInFlight = false;
                snapshot.lockReleasePromise = null;
                snapshot.lockReleaseError = {
                    reason,
                    message: error?.message || 'unlock_order_failed'
                };
                console.error('[usePosCheckout] No se pudo liberar el lock propio del checkout:', {
                    orderId: snapshot.orderId,
                    checkoutAttemptId: snapshot.checkoutAttemptId,
                    reason,
                    error: error?.message || 'unlock_order_failed'
                });
                return {
                    success: false,
                    released: false,
                    reason: 'unlock_failed',
                    orderId: snapshot.orderId,
                    checkoutAttemptId: snapshot.checkoutAttemptId
                };
            }
        })();

        snapshot.lockReleasePromise = releasePromise;
        return releasePromise;
    }, [setCheckoutAttemptOwnerInMemory]);

    const clearCheckoutSnapshotIfResolved = useCallback((snapshot) => {
        if (
            checkoutSnapshotRef.current === snapshot &&
            (snapshot?.lockReleased === true || snapshot?.lockOwnedByCheckout !== true || snapshot?.consumed === true)
        ) {
            checkoutSnapshotRef.current = null;
            clearOwnedPresentation(snapshot?.presentationOwner);
            return true;
        }
        return false;
    }, [clearOwnedPresentation]);

    const invalidateCheckoutSnapshot = useCallback(async (
        snapshot,
        {
            releaseLock = true,
            reason = 'snapshot_invalidated',
            expectedOrderId = snapshot?.orderId || null,
            expectedCheckoutAttemptId = snapshot?.checkoutAttemptId || null
        } = {}
    ) => {
        if (!snapshot) {
            return { success: true, invalidated: false, released: false, reason: 'missing_snapshot' };
        }

        if (
            expectedOrderId
            && expectedCheckoutAttemptId
            && !ownsCheckoutSnapshot({ snapshot, expectedOrderId, expectedCheckoutAttemptId })
        ) {
            return buildStaleCheckoutAttemptResult();
        }

        snapshot.invalidated = true;
        clearOwnedPresentation(snapshot.presentationOwner);
        snapshot.invalidationReason = reason;

        let releaseResult = { success: true, released: false, reason: 'release_not_requested' };
        if (releaseLock) {
            releaseResult = await releaseCheckoutSnapshotLock(snapshot, {
                reason,
                expectedOrderId,
                expectedCheckoutAttemptId
            });
        }

        if (!releaseLock || releaseResult.success) {
            clearCheckoutSnapshotIfResolved(snapshot);
        }

        return {
            success: releaseResult.success,
            invalidated: true,
            released: releaseResult.released === true,
            orderId: snapshot.orderId,
            reason: releaseResult.reason || reason
        };
    }, [clearCheckoutSnapshotIfResolved, clearOwnedPresentation, releaseCheckoutSnapshotLock]);

    const blockEcommerceCheckoutEffect = useCallback(async ({
        activeOrder = null,
        invalidateSnapshot = false
    } = {}) => {
        if (!isEcommercePosEffectBlocked(activeOrder)) return null;

        const currentSnapshot = checkoutSnapshotRef.current;
        if (
            invalidateSnapshot
            && currentSnapshot
            && currentSnapshot.orderId === activeOrder?.id
        ) {
            await invalidateCheckoutSnapshot(currentSnapshot, {
                releaseLock: true,
                reason: 'live_order_became_ecommerce'
            });
        }

        return showEcommerceCheckoutBlocked();
    }, [invalidateCheckoutSnapshot, showEcommerceCheckoutBlocked]);

    const revalidateCheckoutTarget = useCallback(async ({
        expectedOrderId,
        expectedOrigin,
        snapshot = null,
        releaseOwnedLock = false,
        showNormalMessage = false,
        actionContext = null
    }) => {
        const target = getLiveCheckoutTarget({ expectedOrderId, expectedOrigin });
        const actionContextCurrent = checkoutActivityContextIsCurrent(actionContext);
        const snapshotOwned = !snapshot || ownsCheckoutSnapshot({
            snapshot: checkoutSnapshotRef.current,
            expectedOrderId: snapshot.orderId,
            expectedCheckoutAttemptId: snapshot.checkoutAttemptId
        });

        if (target.success && snapshotOwned && actionContextCurrent) return null;

        if (snapshot && releaseOwnedLock && actionContextCurrent) {
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: 'checkout_target_changed',
                expectedOrderId: snapshot.orderId,
                expectedCheckoutAttemptId: snapshot.checkoutAttemptId
            });
        }

        if (!snapshotOwned) {
            return buildStaleCheckoutAttemptResult();
        }

        if (showNormalMessage && expectedOrigin !== 'ecommerce') {
            return showStaleSnapshotBlocked();
        }

        return actionContext && !actionContextCurrent
            ? buildObsoleteCheckoutActionResult(actionContext)
            : buildCheckoutTargetChangedResult({ expectedOrigin });
    }, [checkoutActivityContextIsCurrent, getLiveCheckoutTarget, invalidateCheckoutSnapshot, showStaleSnapshotBlocked]);

    const validateLiveCheckoutSnapshot = useCallback(async (snapshot, actionContext = null) => {
        if (!snapshot) return getPosCheckoutSnapshotStaleResult();

        if (!currentSnapshotIsOwned(snapshot)) {
            return buildStaleCheckoutAttemptResult();
        }

        const targetError = await revalidateCheckoutTarget({
            expectedOrderId: snapshot.orderId,
            expectedOrigin: snapshot.origin || null,
            snapshot,
            releaseOwnedLock: true,
            showNormalMessage: snapshot.origin !== 'ecommerce',
            actionContext
        });
        if (actionContext && !checkoutActivityContextIsCurrent(actionContext)) {
            return buildObsoleteCheckoutActionResult(actionContext);
        }
        if (targetError) return targetError;

        const activeOrder = useActiveOrders.getState().activeOrders.get(snapshot.orderId) || null;
        if (isEcommercePosEffectBlocked(activeOrder)) {
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: 'live_order_is_ecommerce'
            });
            return showEcommerceCheckoutBlocked();
        }

        if (snapshot.invalidated) {
            return snapshot.origin === 'ecommerce'
                ? buildCheckoutTargetChangedResult({ expectedOrigin: 'ecommerce' })
                : showStaleSnapshotBlocked();
        }

        return null;
    }, [
        currentSnapshotIsOwned,
        checkoutActivityContextIsCurrent,
        invalidateCheckoutSnapshot,
        revalidateCheckoutTarget,
        showEcommerceCheckoutBlocked,
        showStaleSnapshotBlocked
    ]);

    const prepareForNewCheckout = useCallback(async ({
        expectedOrderId,
        expectedOrigin
    }) => {
        const existingSnapshot = checkoutSnapshotRef.current;
        if (!existingSnapshot) return null;

        if (existingSnapshot.orderId !== expectedOrderId) {
            // Only a durable, explicitly parked review can detach the old
            // modal owner. This is not unlock/cancel or a new payment.
            if (existingSnapshot.localCommitUncertain && !processInFlightRef.current) {
                const handle = actorRuntimeController.capture('pos');
                const parked = await db.table(STORES.SALES).get(existingSnapshot.orderId);
                handle.assertCurrent('pos');
                const historicalReview = parked?.ecommerceFinancialReview;
                const ownsHistoricalReview = isParkedEcommerceFinancialReview(parked)
                    && historicalReview.protectedByActorKey === handle.actorKey
                    && historicalReview.protectedByDeviceRef === handle.deviceRef
                    && historicalReview.tenantOpaqueId === handle.tenant?.opaqueId
                    && historicalReview.tenantDatabaseName === handle.tenant?.databaseName;
                const ownsCheckoutParking = parked?.checkoutAttemptId === existingSnapshot.checkoutAttemptId
                    && parked?.checkoutActorKey === handle.actorKey
                    && parked?.checkoutDeviceRef === handle.deviceRef
                    && parked?.checkoutTenantOpaqueId === handle.tenant?.opaqueId
                    && parked?.checkoutTenantDatabaseName === handle.tenant?.databaseName;
                if (checkoutSnapshotRef.current === existingSnapshot
                    && !processInFlightRef.current && isCommerciallyParkedCheckout(parked)
                    && (ownsHistoricalReview || ownsCheckoutParking)) {
                    forgetPrepaymentCheckout(existingSnapshot.orderId, existingSnapshot.checkoutAttemptId);
                    checkoutSnapshotRef.current = null;
                    return null;
                }
            }
            return buildCheckoutAlreadyActiveResult(existingSnapshot);
        }

        if (
            expectedOrigin
            && existingSnapshot.origin
            && existingSnapshot.origin !== expectedOrigin
        ) {
            return buildCheckoutAlreadyActiveResult(existingSnapshot);
        }

        const cleanup = await invalidateCheckoutSnapshot(existingSnapshot, {
            releaseLock: true,
            reason: 'same_order_checkout_restarted',
            expectedOrderId: existingSnapshot.orderId,
            expectedCheckoutAttemptId: existingSnapshot.checkoutAttemptId
        });
        if (cleanup.success) return null;

        showMessageModal(
            'No se pudo liberar el cobro anterior. Cierra el modal e intenta nuevamente.',
            null,
            { type: 'warning' }
        );
        return { success: false, code: 'CHECKOUT_LOCK_RELEASE_FAILED' };
    }, [invalidateCheckoutSnapshot]);

    const closeModalIfOwned = useCallback((modalName, snapshot) => {
        if (!snapshot || !currentSnapshotIsOwned(snapshot)) {
            return buildStaleCheckoutAttemptResult();
        }
        modal.closeModal(modalName);
        return { success: true };
    }, [currentSnapshotIsOwned, modal]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;

        const retryPendingCloses = () => {
            const licenseDetails = useAppStore.getState().licenseDetails;
            retryPendingRestaurantCloudOrderCloses({ licenseDetails, features }).catch((error) => {
                console.warn('[REST.7] No se pudieron reintentar cierres pendientes de cocina cloud:', error);
            });
        };

        retryPendingCloses();
        window.addEventListener('online', retryPendingCloses);
        return () => window.removeEventListener('online', retryPendingCloses);
    }, [features]);

    const handlePaymentModalClose = useCallback(async ({
        expectedOrderId = null,
        expectedCheckoutAttemptId = null,
        modalName = 'payment'
    } = {}, actionContext = null) => {
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (!['payment', 'prescription'].includes(modalName)) {
            return { success: false, code: 'CHECKOUT_MODAL_CLOSE_NOT_ALLOWED' };
        }
        const snapshot = checkoutSnapshotRef.current || recoverPrepaymentCheckout(
            expectedOrderId || useActiveOrders.getState().currentOrderId
        );
        if (snapshot) checkoutSnapshotRef.current = snapshot;
        const strictOwner = Boolean(expectedOrderId || expectedCheckoutAttemptId);

        if (strictOwner && !ownsCheckoutSnapshot({
            snapshot,
            expectedOrderId,
            expectedCheckoutAttemptId
        })) {
            return buildStaleCheckoutAttemptResult();
        }

        if (processInFlightRef.current) return { success: false, code: 'CHECKOUT_PROCESSING' };

        if (snapshot) {
            const releaseResult = await releaseCheckoutSnapshotLock(snapshot, {
                reason: 'payment_modal_closed',
                expectedOrderId: expectedOrderId || snapshot.orderId,
                expectedCheckoutAttemptId: expectedCheckoutAttemptId || snapshot.checkoutAttemptId,
                requireCurrentSnapshot: strictOwner
            });
            if (releaseResult.staleAttempt) return releaseResult;
            if (!checkoutActionOwnerContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (!releaseResult.success) {
                clearOwnedPresentation(snapshot.presentationOwner);
                return releaseResult;
            }

            const rotationResult = useActiveOrders.getState().rotateCurrentOrderForNewSaleAttempt(snapshot.orderId);
            if (!rotationResult.success && rotationResult.code !== 'ACTIVE_ORDER_NOT_FOUND') {
                return rotationResult;
            }
            clearCheckoutSnapshotIfResolved(snapshot);
        }

        if (
            strictOwner
            && checkoutSnapshotRef.current
            && !ownsCheckoutSnapshot({
                snapshot: checkoutSnapshotRef.current,
                expectedOrderId,
                expectedCheckoutAttemptId
            })
        ) {
            return buildStaleCheckoutAttemptResult();
        }

        modal.closeModal(modalName);
        return {
            success: true,
            closed: true,
            rotated: snapshot?.orderId
                ? useActiveOrders.getState().activeOrders.has(snapshot.orderId) === false
                : false
        };
    }, [checkoutActionOwnerContextIsCurrent, checkoutActivityContextIsCurrent, clearCheckoutSnapshotIfResolved,
        clearOwnedPresentation, modal, releaseCheckoutSnapshotLock]);

    const handleQuickCajaClose = useCallback(async ({
        expectedOrderId = null,
        expectedCheckoutAttemptId = null
    } = {}, actionContext = null) => {
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        const snapshot = checkoutSnapshotRef.current;
        const strictOwner = Boolean(expectedOrderId || expectedCheckoutAttemptId);

        if (strictOwner && !ownsCheckoutSnapshot({
            snapshot,
            expectedOrderId,
            expectedCheckoutAttemptId
        })) {
            return buildStaleCheckoutAttemptResult();
        }

        if (snapshot) {
            const releaseResult = await releaseCheckoutSnapshotLock(snapshot, {
                reason: 'quick_caja_closed',
                expectedOrderId: expectedOrderId || snapshot.orderId,
                expectedCheckoutAttemptId: expectedCheckoutAttemptId || snapshot.checkoutAttemptId,
                requireCurrentSnapshot: strictOwner
            });
            if (releaseResult.staleAttempt) return releaseResult;
            if (!checkoutActionOwnerContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (!releaseResult.success) {
                clearOwnedPresentation(snapshot.presentationOwner);
                return releaseResult;
            }
            clearCheckoutSnapshotIfResolved(snapshot);
        }

        if (
            strictOwner
            && checkoutSnapshotRef.current
            && !ownsCheckoutSnapshot({
                snapshot: checkoutSnapshotRef.current,
                expectedOrderId,
                expectedCheckoutAttemptId
            })
        ) {
            return buildStaleCheckoutAttemptResult();
        }

        modal.closeModal('quickCaja');

        if (snapshot?.orderId) {
            showMessageModal(
                'Apertura de caja cancelada. La venta no se cobró; puedes volver a cobrar cuando abras caja.',
                null,
                { type: 'warning' }
            );
        }
        return { success: true, closed: true };
    }, [checkoutActionOwnerContextIsCurrent, checkoutActivityContextIsCurrent, clearCheckoutSnapshotIfResolved,
        clearOwnedPresentation, modal, releaseCheckoutSnapshotLock]);

    const recoveryMounted = useRef(false);
    const [checking, setChecking] = useState(null);
    const publishRecovery = useCallback((handle, detail, productIds) => {
        if (!recoveryMounted.current || typeof window === 'undefined') return;
        handle.assertCurrent('pos');
        const send = notice => window.dispatchEvent(new CustomEvent(CHECKOUT_RECOVERY_RESULT_EVENT, { detail: notice }));
        if (detail.checkoutAttemptId) send(detail);
        if (detail.state !== 'confirmed') return;
        // Never hold the checkout admission while refreshing secondary consumers.
        let warning = '';
        const update = suffix => {
            if (!recoveryMounted.current || !detail.checkoutAttemptId) return;
            try { handle.assertCurrent('pos'); } catch { return; }
            send({ ...detail, auxiliary: true, message: detail.message + warning + suffix });
        };
        let delayed = false;
        const timer = setTimeout(() => {
            delayed = true;
            update(' · Actualización de inventario en curso.');
        }, 5000);
        void (async () => {
            try {
                handle.assertCurrent('pos');
                try {
                    broadcastDBChange({ action: 'sale-completed', saleId: detail.orderId });
                } catch {
                    warning = ' · Aviso a otras vistas pendiente.';
                    update('');
                }
                handle.assertCurrent('pos');
                let synced = true;
                if (productIds) {
                    const { refreshRecoveredCloudInventory } = await import('../../services/salesCloud/salesCloudCashierService');
                    if (!recoveryMounted.current) return;
                    synced = await refreshRecoveredCloudInventory(productIds, handle);
                    handle.assertCurrent('pos');
                    if (!recoveryMounted.current) return;
                }
                await posSearch.refreshOutOfStock();
                if (!synced) update(' · Actualización de inventario pendiente.');
                else if (delayed) update('');
            } catch {
                update(' · Actualización de inventario pendiente.');
            } finally {
                clearTimeout(timer);
            }
        })();
    }, [posSearch]);
    const emitRecovery = useCallback((handle, order, { recoveredProductIds, ...result }) => {
        if (!order?.checkoutAttemptId) return;
        publishRecovery(handle, {
            ...result, orderId: order.id, checkoutAttemptId: order.checkoutAttemptId,
            contextIdentity: actorContextIdentity(handle),
            state: result.viewConverged ? (result.code === 'CHECKOUT_RECOVERED_COMMITTED' ? 'confirmed' : 'recovered') : 'protected'
        }, recoveredProductIds);
    }, [publishRecovery]);
    const repairCart = useCallback(async (order, actorHandle, assertCurrent) => {
        const identity = { orderId: order.id, checkoutAttemptId: order.checkoutAttemptId,
            intentId: order.checkoutFinancialIntentId };
        let proof;
        try {
            proof = await useActiveOrders.getState().reconcileParkedCloudCheckout({
                ...identity, actorHandle, assertCurrent
            });
        } catch (error) {
            if (error?.code === 'CHECKOUT_RECOVERY_DEFERRED') throw error;
            actorHandle.assertCurrent('pos');
            proof = { outcome: 'unreadable' };
        }
        actorHandle.assertCurrent('pos');
        if (proof.outcome === 'stale') throw deferredRecoveryError();
        if (proof.outcome !== 'converged') {
            return { ...identity, success: false, ...(proof.outcome === 'unverified' || proof.outcome === 'unreadable'
                ? { code: 'CHECKOUT_VIEW_PENDING', message: 'No pudimos comprobar los datos locales. Conserva la referencia.' }
                : appliedCheckoutState(proof.outcome)) };
        }
        const message = confirmedCheckoutMessage(proof.sale);
        const recoveredProductIds = proof.sale.inventoryEffectStatus === 'applied'
            ? (proof.sale.items || []).map(item => item.productId || item.product_id || item.parentId).filter(Boolean) : null;
        return { ...identity, message, recoveredProductIds, success: true, saleId: order.id, viewConverged: true,
            code: 'CHECKOUT_RECOVERED_COMMITTED' };
    }, []);

    useEffect(() => {
        recoveryMounted.current = true;
        const onProjectionApplied = async ({ detail }) => {
            const order = useActiveOrders.getState().activeOrders.get(detail?.orderId);
            if (!order?.isLockedForCheckout || order.checkoutFinancialIntentId !== detail.intentId
                || (detail.checkoutAttemptId && order.checkoutAttemptId !== detail.checkoutAttemptId)) return;
            try {
                const handle = actorRuntimeController.capture('pos');
                if (!ownsDurableCheckout(order, order.checkoutAttemptId, handle)) return;
                const generation = checkoutInteractionGenerationRef.current;
                const admission = await runRecoveryMutation(handle, generation, () => repairCart(order, handle, () => {
                    if (!recoveryMounted.current || generation !== checkoutInteractionGenerationRef.current) throw deferredRecoveryError();
                }));
                if (admission.admitted) emitRecovery(handle, order, admission.value);
                if (!admission.admitted || admission.value.code === 'CHECKOUT_VIEW_PENDING') {
                    handle.assertCurrent('pos');
                    if (recoveryMounted.current) void recoverInterruptedCheckoutsRef.current?.({ reason: 'projection-view' }).catch(() => {});
                }
            } catch { /* Stale checkout. The next admitted pass owns the view. */ }
        };
        window.addEventListener(CHECKOUT_PROJECTION_APPLIED_EVENT, onProjectionApplied);
        return () => {
            recoveryMounted.current = false;
            window.removeEventListener(CHECKOUT_PROJECTION_APPLIED_EVENT, onProjectionApplied);
        };
    }, [emitRecovery, repairCart, runRecoveryMutation]);

    const runVerification = useCallback(async (orderId, durableOrder, { automatic = false, recoveryGeneration = null } = {}) => {
        const displayed = useActiveOrders.getState().activeOrders.get(orderId);
        const guided = isDirectCheckoutDraft(displayed) && displayed.checkoutAttemptId;
        let notification;
        const notify = (...args) => {
            notification = args[0];
            if (!automatic && !guided) showMessageModal(...args);
        };
        const actorHandle = actorRuntimeController.capture('pos');
        const admissionGeneration = recoveryGeneration ?? checkoutInteractionGenerationRef.current;
        const assertPassiveCurrent = () => {
            actorHandle.assertCurrent('pos');
            const incompatibleWriter = hasIncompatibleCheckoutWriter(actorHandle, verificationId);
            if (admissionGeneration !== checkoutInteractionGenerationRef.current
                || processInFlightRef.current
                || incompatibleWriter
                || ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
                throw deferredRecoveryError();
            }
        };
        // Explicit verification and passive startup recovery share the same
        // admission fence. A presentation that begins during a read must not
        // let an older manual verification release or park another order.
        const performRecoveryMutation = mutate => runRecoveryMutation(
            actorHandle, admissionGeneration, mutate, verificationId
        );
        let resultIntentId = durableOrder?.checkoutFinancialIntentId || null;
        let verificationId = null;
        if (hasCheckoutWriter(actorHandle) || processInFlightRef.current) {
            const busy = { success: false, code: 'CHECKOUT_PROCESSING', message: 'Hay otra operación en curso. Espera a que termine.' };
            if (!automatic && guided) emitRecovery(actorHandle, displayed, busy);
            else notify(busy.message, null, { type: 'warning' });
            return busy;
        }
        const key = guided && recoveryRetryKey(actorHandle, orderId, guided);
        const progress = { key, orderId, attemptId: guided, context: actorContextIdentity(actorHandle) };
        if (key && recoveryMounted.current) setChecking(progress);
        const timer = key && setTimeout(() => setChecking(value => value === progress ? { ...value, slow: true } : value), 5000);
        try {
        const verified = await runTrackedActorOperationWithHandle(actorHandle, 'checkout.verify', async ({ id }) => {
        verificationId = id;
        const refreshOwnership = () => refreshPersistedActorCheckoutOwnership({
            tenant: actorHandle.tenant, verificationId: id, assertCurrent: () => actorHandle.assertCurrent('pos')
        });
        const complete = async (sale, intentId = durableOrder?.checkoutFinancialIntentId) => {
            assertPassiveCurrent();
            const logs = await db.table(STORES.TRANSACTION_LOG).filter(log => log?.saleId === orderId).toArray();
            assertPassiveCurrent();
            if (!hasCommittedCheckoutReceipt({ ...sale, isLockedForCheckout: true }, logs)) return null;
            if (sale.cloudShadowMessageContractVersion === 1) {
                try {
                    const shadowMessage = await salesCloudShadowService.persistShadowMessageForCommittedLocalSale(sale);
                    if (!shadowMessage?.success && !shadowMessage?.skipped) {
                        console.warn('[Checkout recovery] La venta Local quedó confirmada; su mensaje Shadow requiere revisión.', shadowMessage?.reason || 'unknown');
                    }
                } catch (error) {
                    console.warn('[Checkout recovery] Venta Local confirmada; no se pudo conservar el mensaje Shadow.', error?.code || error?.message);
                }
            }
            const completion = await performRecoveryMutation(async () => {
                if (guided && useActiveOrders.getState().activeOrders.get(orderId)?.checkoutAttemptId !== guided) {
                    throw deferredRecoveryError();
                }
                await reconcileCommittedCheckoutLocks({ db, saleId: orderId, assertCurrent: () => actorHandle.assertCurrent('pos') });
                await refreshOwnership();
                assertPassiveCurrent();
                const state = useActiveOrders.getState();
                const latest = state.activeOrders.get(orderId);
                if (guided && (latest?.checkoutAttemptId !== guided || (sale.checkoutAttemptId && sale.checkoutAttemptId !== guided))) {
                    throw deferredRecoveryError();
                }
                const removed = await state.removeOrder(orderId);
                actorHandle.assertCurrent('pos');
                if (guided && (!removed?.success || useActiveOrders.getState().activeOrders.has(orderId))) {
                    throw deferredRecoveryError();
                }
            });
            if (!completion.admitted) return null;
            if (checkoutSnapshotRef.current?.orderId === orderId) checkoutSnapshotRef.current = null;
            const message = confirmedCheckoutMessage(sale);
            actorHandle.assertCurrent('pos');
            if (!guided && !automatic) publishRecovery(actorHandle, { orderId, state: 'confirmed', message });
            notify(message, null, { type: 'success' });
            return { success: true, code: 'CHECKOUT_RECOVERED_COMMITTED', saleId: orderId, orderId,
                checkoutAttemptId: durableOrder?.checkoutAttemptId || null, intentId, viewConverged: true, message, folio: sale.folio };
        };
        let confirmedState;
        try {
            assertPassiveCurrent();
            if (guided && displayed.checkoutFinancialIntentId && durableOrder?.status === 'closed') {
                const admission = await performRecoveryMutation(() => repairCart(displayed, actorHandle, assertPassiveCurrent));
                if (!admission.admitted) throw deferredRecoveryError();
                return admission.value;
            }
            if (durableOrder?.checkoutActorKey && durableOrder.checkoutActorKey !== actorHandle.actorKey) {
                notify('El intento pertenece a otro operador. Solo su operador autorizado puede recuperarlo.', null, { type: 'warning' });
                return { success: false, code: 'CHECKOUT_OWNER_MISMATCH' };
            }
            if (guided && durableOrder?.checkoutAttemptId && durableOrder.checkoutAttemptId !== guided) {
                throw deferredRecoveryError();
            }
            if (durableOrder?.status === 'closed' && durableOrder.localCommitBinding?.actorKey === actorHandle.actorKey) {
                const result = await complete(durableOrder);
                if (result) return result;
            }
            if (durableOrder?.isLockedForCheckout && durableOrder.checkoutAttemptId) {
                assertPassiveCurrent();
                const attemptId = durableOrder.checkoutAttemptId;
                const release = await performRecoveryMutation(async () => {
                    const result = await releaseCheckoutWithoutIntent({
                        db, stores: STORES, orderId, attemptId, actorHandle
                    });
                    if (result.outcome !== 'released') return { release: result };
                    const token = checkoutReleaseTokenKey(actorHandle, orderId, attemptId);
                    durableReleasedAttemptsRef.current.set(token, { orderId, attemptId,
                        actorGeneration: actorHandle.generation, actorSessionId: actorHandle.sessionId,
                        deviceRef: actorHandle.deviceRef,
                        actorKey: actorHandle.actorKey, tenantOpaqueId: actorHandle.tenant?.opaqueId,
                        tenantDatabaseName: actorHandle.tenant?.databaseName,
                        reason: null });
                    actorHandle.assertCurrent('pos');
                    await refreshOwnership();
                    if (checkoutSnapshotRef.current?.orderId === orderId) checkoutSnapshotRef.current = null;
                    try {
                        await useActiveOrders.getState().loadOrdersFromDB();
                        actorHandle.assertCurrent('pos');
                        const projectedOrder = useActiveOrders.getState().activeOrders.get(orderId);
                        if (!projectedOrder || projectedOrder.isLockedForCheckout
                            || projectedOrder.checkoutAttemptId === attemptId) {
                            return { release: result, projected: false };
                        }
                        durableReleasedAttemptsRef.current.delete(token);
                        return { release: result, projected: true };
                    } catch (error) {
                        return { release: result, projected: false, projectionError: error };
                    }
                });
                if (!release.admitted) throw deferredRecoveryError();
                const released = release.value?.release;
                if (released?.outcome === 'released') {
                    if (!release.value.projected) {
                        return { success: false, code: 'CHECKOUT_RELEASE_PROJECTION_PENDING', orderId,
                            checkoutAttemptId: attemptId, durableReleased: true,
                            message: 'El intento se liberó de forma segura; la vista del pedido sigue pendiente de sincronización.' };
                    }
                    const outcome = releasedCheckoutOutcome(null);
                    const message = outcome.message;
                    notify(message, null, { type: 'success' });
                    return { success: true, code: outcome.code, orderId,
                        checkoutAttemptId: attemptId, viewConverged: true, message };
                }
            }
            const intents = await checkoutIntentsForOrder(db.table(STORES.FINANCIAL_INTENTS), orderId, durableOrder, actorHandle);
            assertPassiveCurrent();
            const intent = intents.length === 1 ? intents[0] : null;
            resultIntentId = intent?.id || resultIntentId;
            if (hasDirectEvidenceMismatch(durableOrder, intents, actorHandle)) {
                notify('La identidad o la evidencia del intento no coincide. Conserva la referencia para revisión con soporte. No repitas el cobro.', null, { type: 'warning' });
                return { success: false, code: 'CHECKOUT_EVIDENCE_MISMATCH' };
            }
            if (intent?.status === 'COMPLETED') {
                confirmedState = describeCheckoutRecoveryState(intent);
                if (intent.projectionStatus === 'APPLIED' && guided) {
                    return { success: false, ...confirmedState };
                }
            }
            let recoveryIntent = intent;
            let recoveryOutcome = null;
            if (intent
                && durableOrder?.checkoutFinancialIntentId === intent.id
                && durableOrder.checkoutFinancialIdempotencyKey === intent.idempotencyKey
                && (intent.status === 'PREPARED' || intent.lastReceiptStatus === 'SERVER_ROLLBACK')) {
                const { releaseUnsentCheckoutFinancialIntent } = await import('../../services/financial/financialIntentLedger');
                assertPassiveCurrent();
                const attemptId = durableOrder.checkoutAttemptId;
                const unsentAdmission = await performRecoveryMutation(async () => {
                    const unsentResult = await releaseUnsentCheckoutFinancialIntent({
                        intentId: intent.id, orderId, attemptId, actorHandle
                    });
                    if (unsentResult.outcome !== 'released') return { unsent: unsentResult };
                    const token = checkoutReleaseTokenKey(actorHandle, orderId, attemptId);
                    durableReleasedAttemptsRef.current.set(token, { orderId, attemptId,
                        actorGeneration: actorHandle.generation, actorSessionId: actorHandle.sessionId,
                        deviceRef: actorHandle.deviceRef,
                        actorKey: actorHandle.actorKey, tenantOpaqueId: actorHandle.tenant?.opaqueId,
                        tenantDatabaseName: actorHandle.tenant?.databaseName,
                        reason: unsentResult.reason || null });
                    actorHandle.assertCurrent('pos');
                    await refreshOwnership();
                    if (checkoutSnapshotRef.current?.orderId === orderId) checkoutSnapshotRef.current = null;
                    try {
                        await useActiveOrders.getState().loadOrdersFromDB();
                        actorHandle.assertCurrent('pos');
                        const projectedOrder = useActiveOrders.getState().activeOrders.get(orderId);
                        if (!projectedOrder || projectedOrder.isLockedForCheckout
                            || projectedOrder.checkoutAttemptId === attemptId) {
                            return { unsent: unsentResult, projected: false };
                        }
                        durableReleasedAttemptsRef.current.delete(token);
                        return { unsent: unsentResult, projected: true };
                    } catch (error) {
                        return { unsent: unsentResult, projected: false, projectionError: error };
                    }
                });
                if (!unsentAdmission.admitted) throw deferredRecoveryError();
                const unsent = unsentAdmission.value.unsent;
                if (unsent.outcome === 'released') {
                    if (!unsentAdmission.value.projected) {
                        const rollbackMessage = unsent.reason === 'discount_rollback'
                            ? 'Cloud rechazó el motivo del descuento y confirmó la reversión; la vista del pedido sigue pendiente de sincronización.'
                            : unsent.reason === 'loyalty_eligibility_rollback'
                                ? 'Cloud rechazó el canje y confirmó la reversión; la vista del pedido sigue pendiente de sincronización.'
                                : unsent.reason === 'customer_rollback'
                                    ? 'Cloud rechazó al cliente y confirmó la reversión; la vista del pedido sigue pendiente de sincronización.'
                                    : 'La reversión quedó confirmada; la vista del pedido sigue pendiente de sincronización.';
                        return { success: false, code: 'CHECKOUT_RELEASE_PROJECTION_PENDING', orderId,
                            checkoutAttemptId: attemptId, durableReleased: true,
                            message: rollbackMessage };
                    }
                    const outcome = releasedCheckoutOutcome(unsent.reason);
                    const message = outcome.message;
                    notify(message, null, { type: unsent.reason ? 'warning' : 'success' });
                    return { success: true, code: outcome.code, orderId,
                        checkoutAttemptId: attemptId, viewConverged: true, message };
                }
                if (unsent.reason === 'lease_held') {
                    notify('El intento todavía está bajo revisión en esta terminal. El pedido sigue protegido; verifica de nuevo cuando termine.', null, { type: 'warning' });
                    return { success: false, code: 'CHECKOUT_PROCESSING' };
                }
            }
            const prospective = durableOrder?.checkoutContinuityVersion === 1;
            if (intent && (prospective ? !durableOrder.checkoutParkedAttemptId
                : intent.status === 'BLOCKED' && intent.lastReceiptStatus === 'BLOCKED')) {
                assertPassiveCurrent();
                const parking = await performRecoveryMutation(async () => {
                    const result = await parkDurablePendingCloudCheckout({
                        orderId, checkoutAttemptId: durableOrder?.checkoutAttemptId, origin: durableOrder?.origin
                    }, null, prospective ? 'prospective' : 'historical', id) || {};
                    if (result.order) {
                        actorHandle.assertCurrent('pos');
                        const snapshot = checkoutSnapshotRef.current;
                        if (snapshot?.orderId === orderId && snapshot.checkoutAttemptId === result.order.checkoutAttemptId) {
                            forgetPrepaymentCheckout(orderId, result.order.checkoutAttemptId);
                            checkoutSnapshotRef.current = null;
                        }
                        reflectDirectCheckoutParking(result.order);
                        await refreshOwnership();
                    }
                    return result;
                });
                if (!parking.admitted) throw deferredRecoveryError();
                const { order: parked, status: parkedStatus } = parking.value || {};
                if (parked) {
                    assertPassiveCurrent();
                    if (!automatic && !['DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED'].includes(intent.status)) {
                        notify(directReviewMessage(parkedStatus), null, { type: 'warning' });
                        return { success: false, code: 'CHECKOUT_BLOCKED_REQUIRES_REVIEW', financialStatus: intent.status,
                            commerciallyParked: true, orderId, checkoutAttemptId: parked.checkoutAttemptId,
                            message: directReviewMessage(parkedStatus) };
                    }
                    durableOrder = parked;
                    const latest = await db.table(STORES.SALES).get(orderId);
                    assertPassiveCurrent();
                    if (!ownsDurableCheckout(latest, parked.checkoutAttemptId, actorHandle)
                        || latest.checkoutFinancialIntentId !== intent.id
                        || latest.checkoutFinancialIdempotencyKey !== intent.idempotencyKey
                        || latest.checkoutParkedAttemptId !== parked.checkoutAttemptId) throw deferredRecoveryError();
                }
            }
            if (intent && (!durableOrder?.checkoutFinancialIntentId || durableOrder.checkoutFinancialIntentId === intent.id)) {
                const { assertFinancialIntentRecoveryAuthority, getFinancialIntent } = await import('../../services/financial/financialIntentLedger');
                assertFinancialIntentRecoveryAuthority(intent, actorHandle);
                // Verification is receipt-only. PREPARED and BLOCKED do not
                // authorize a new payment or automatic dispatch here.
                if (['DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED'].includes(intent.status)) {
                    const { getCashMode } = await import('../../services/cash/cashActor');
                    const { recoverFinancialIntentCoordinated } = await import('../../services/financial/financialIntentRecoveryCoordinator');
                    assertPassiveCurrent();
                    const mode = getCashMode();
                    if (mode.cloudEnabled && mode.licenseKey) {
                        const project = async projectArgs => {
                            const admission = await runRecoveryMutation(actorHandle, admissionGeneration, async () => {
                                return applyFinancialProjection(projectArgs);
                            }, id, { deferIfMutationInFlight: true });
                            if (!admission.admitted) throw deferredRecoveryError();
                            return admission.value;
                        };
                        const activeRecoveryCount = activeCheckoutRecoveryIntentCountsRef.current.get(intent.id) || 0;
                        activeCheckoutRecoveryIntentCountsRef.current.set(intent.id, activeRecoveryCount + 1);
                        let recovery;
                        try {
                            recovery = await recoverFinancialIntentCoordinated({ intentId: intent.id,
                                licenseKey: mode.licenseKey, actorHandle, project,
                                activitySource: 'pos-checkout-recovery' });
                        } finally {
                            const remaining = (activeCheckoutRecoveryIntentCountsRef.current.get(intent.id) || 1) - 1;
                            if (remaining > 0) activeCheckoutRecoveryIntentCountsRef.current.set(intent.id, remaining);
                            else activeCheckoutRecoveryIntentCountsRef.current.delete(intent.id);
                        }
                        const current = await getFinancialIntent(intent.id);
                        if (current?.status === 'COMPLETED') confirmedState = describeCheckoutRecoveryState(current);
                        recoveryIntent = current || intent;
                        resultIntentId = recoveryIntent?.id || resultIntentId;
                        recoveryOutcome = recovery.outcome || null;
                        const sale = await db.table(STORES.SALES).get(orderId);
                        assertPassiveCurrent();
                        if (current?.status === 'COMPLETED' && current.projectionStatus === 'APPLIED'
                            && sale?.status === 'closed' && sale.sourceMode === 'cloud_committed'
                            && sale.cloudSaleId && sale.cloudSaleId === current.responsePayload?.sale?.id) {
                            if (guided) {
                                const active = useActiveOrders.getState().activeOrders.get(orderId);
                                if (active?.checkoutAttemptId !== guided || active.checkoutFinancialIntentId !== intent.id) {
                                    throw deferredRecoveryError();
                                }
                                const admission = await performRecoveryMutation(() => repairCart(active, actorHandle, assertPassiveCurrent));
                                if (!admission.admitted) throw deferredRecoveryError();
                                return admission.value;
                            }
                            const result = await complete(sale, intent.id);
                            if (result) return result;
                        }
                        if (recovery.outcome === 'receipt_processing' || recovery.outcome === 'lease_held') {
                            notify('La operación todavía se está procesando. Verifica nuevamente cuando termine.', null, { type: 'warning' });
                            return { success: false, code: 'CHECKOUT_PROCESSING' };
                        }
                    }
                }
            }
            const recoveryState = describeCheckoutRecoveryState(recoveryIntent, recoveryOutcome);
            if (recoveryState) {
                notify(recoveryState.message, null, { type: 'warning' });
                return {
                    success: false,
                    code: recoveryState.code,
                    financialStatus: recoveryIntent?.status || null,
                    projectionStatus: recoveryIntent?.projectionStatus || null,
                    orderId, checkoutAttemptId: durableOrder?.checkoutAttemptId || null,
                    intentId: recoveryIntent?.id || intent?.id || null,
                    message: recoveryState.message
                };
            }
        } catch (error) {
            if (String(error?.code || '').startsWith('ACTOR_')) throw error;
            if (confirmedState) return { success: false, ...confirmedState };
            if (error?.code === 'CHECKOUT_RECOVERY_DEFERRED' && guided) {
                return { success: false, code: 'CHECKOUT_PROCESSING', message: 'La verificación se aplazó. Espera a que termine la operación activa.' };
            }
            if (guided && durableOrder?.status === 'closed') return {
                success: false, code: 'CHECKOUT_VIEW_PENDING',
                message: 'No pudimos comprobar los datos locales. Conserva la referencia.'
            };
            console.warn('[Checkout recovery] No se pudo confirmar el resultado:', error?.code || error?.message);
        }
        notify('El resultado del cobro todavía no está confirmado. No repitas el pago ni modifiques este pedido. Puedes verificar su estado nuevamente.', null, { type: 'warning' });
        return { success: false, code: 'CHECKOUT_RECOVERY_PENDING', orderId,
            checkoutAttemptId: durableOrder?.checkoutAttemptId || null,
            intentId: resultIntentId,
            message: 'No se pudo acreditar el resultado de un cobro. El pedido sigue protegido; no repitas el cobro.' };
        });
        if (key && !automatic && verified.code !== 'CHECKOUT_ACTION_OBSOLETE') {
            actorHandle.assertCurrent('pos');
            if (verified.viewConverged || (admissionGeneration === checkoutInteractionGenerationRef.current
                && useActiveOrders.getState().activeOrders.get(orderId)?.checkoutAttemptId === guided)) {
                emitRecovery(actorHandle, displayed, { ...verified, message: verified.message || notification });
            }
        }
        return verified;
        } finally {
            if (key) {
                clearTimeout(timer);
                setChecking(value => value?.key === key ? null : value);
            }
        }
    }, [emitRecovery, publishRecovery, repairCart, runRecoveryMutation]);

    const inflightChecks = useRef(new Map());
    const verifyLockedCheckout = useCallback((orderId, durable, options) => {
        const order = useActiveOrders.getState().activeOrders.get(orderId);
        if (!order?.checkoutAttemptId || !isDirectCheckoutDraft(order)) return runVerification(orderId, durable, options);
        const handle = actorRuntimeController.capture('pos');
        const key = recoveryRetryKey(handle, orderId, order.checkoutAttemptId);
        if (inflightChecks.current.has(key)) return inflightChecks.current.get(key);
        const work = runVerification(orderId, durable, options).finally(() => inflightChecks.current.delete(key));
        inflightChecks.current.set(key, work);
        return work;
    }, [runVerification]);

    const recoverInterruptedCheckouts = useCallback(async ({ reason = 'restore' } = {}) => {
        const actorHandle = actorRuntimeController.capture('pos');
        const contextKey = [actorHandle.tenant?.opaqueId, actorHandle.tenant?.databaseName,
            actorHandle.actorKey, actorHandle.sessionId, actorHandle.generation, actorHandle.deviceRef].join(':');
        if (automaticRecoveryPromiseRef.current) {
            const activeRun = automaticRecoveryPromiseRef.current;
            if (automaticRecoveryContextRef.current === contextKey) {
                if (['checkout-presentation-closed', 'checkout-writer-finished', 'connectivity-restored',
                    'checkout-target-changed', 'projection-view', 'bounded-storage-retry', 'bounded-passive-retry'].includes(reason)) {
                    automaticRecoveryPendingRef.current = true;
                }
                return activeRun;
            }
            await activeRun.catch(() => {});
            actorHandle.assertCurrent('pos');
            return recoverInterruptedCheckouts({ reason: 'context-changed-during-recovery' });
        }
        const recoveryGeneration = checkoutInteractionGenerationRef.current;
        automaticRecoveryContextRef.current = contextKey;
        const run = (async () => {
            const candidates = Array.from(useActiveOrders.getState().activeOrders.values()).filter(order =>
                isDirectCheckoutDraft(order) && order.isLockedForCheckout === true
                && order.checkoutRecoveryVersion === 1 && order.checkoutAttemptId
                && order.checkoutActorKey === actorHandle.actorKey
                && order.checkoutDeviceRef === actorHandle.deviceRef
                && order.checkoutTenantOpaqueId === actorHandle.tenant?.opaqueId
                && order.checkoutTenantDatabaseName === actorHandle.tenant?.databaseName
                && !order.ecommerceCloudAuthorityGeneration
            );
            const summary = { reason, scanned: candidates.length, recoveredEditable: 0, confirmed: 0, parked: 0, protected: 0, skipped: 0, results: [] };
            const publish = result => {
                const normalized = {
                    code: result?.code || null,
                    financialStatus: result?.financialStatus,
                    orderId: result?.orderId || result?.saleId || null,
                    checkoutAttemptId: result?.checkoutAttemptId || null,
                    intentId: result?.intentId || null,
                    contextIdentity: actorContextIdentity(actorHandle),
                    state: result?.code === 'CHECKOUT_RECOVERED_COMMITTED' && result?.viewConverged
                        ? 'confirmed'
                        : result?.success === true && result?.viewConverged ? 'recovered' : 'protected',
                    viewConverged: result?.viewConverged === true,
                    message: result?.message || (result?.code === 'CHECKOUT_RECOVERED_COMMITTED'
                        ? 'La venta quedó confirmada y se actualizó el pedido.'
                        : result?.success === true && result?.viewConverged
                            ? 'Borrador recuperado. Lanzo no confirmó esta venta. Antes de volver a cobrar, verifica si hubo un pago externo'
                            : 'No se pudo acreditar el resultado de un cobro. El pedido sigue protegido; no repitas el cobro.')
                };
                summary.results.push(normalized);
                if (recoveryMounted.current && typeof window !== 'undefined' && normalized.orderId) {
                    publishRecovery(actorHandle, normalized, result.recoveredProductIds);
                }
            };
            const clearRetry = candidate => {
                const retryKey = recoveryRetryKey(actorHandle, candidate.id, candidate.checkoutAttemptId);
                const timer = automaticRecoveryTimersRef.current.get(retryKey);
                if (timer) clearTimeout(timer);
                automaticRecoveryTimersRef.current.delete(retryKey);
                automaticRecoveryRetryRef.current.delete(retryKey);
            };
            if (['restore', 'connectivity-restored', 'checkout-target-changed',
                'checkout-presentation-closed', 'checkout-writer-finished',
                'deferred-checkout-work-resume'].includes(reason)) {
                // A transition that may make recovery safe supersedes any
                // retry timer captured under the older checkout generation.
                // Otherwise that timer can block a fresh schedule and later
                // discard itself as stale, leaving a protected projection idle.
                for (const candidate of candidates) clearRetry(candidate);
            }
            const scheduleRetry = (candidate, delay, retryReason) => {
                const retryKey = recoveryRetryKey(actorHandle, candidate.id, candidate.checkoutAttemptId);
                if (automaticRecoveryTimersRef.current.has(retryKey)) return;
                const attempts = automaticRecoveryRetryRef.current.get(retryKey) || 0;
                if (attempts >= 2) return;
                automaticRecoveryRetryRef.current.set(retryKey, attempts + 1);
                const scheduledContext = actorContextIdentity(actorHandle);
                const scheduledGeneration = checkoutInteractionGenerationRef.current;
                const timer = setTimeout(() => {
                    automaticRecoveryTimersRef.current.delete(retryKey);
                    try {
                        actorHandle.assertCurrent('pos');
                    } catch {
                        automaticRecoveryRetryRef.current.delete(retryKey);
                        return;
                    }
                    const active = useActiveOrders.getState().activeOrders.get(candidate.id);
                    if (scheduledContext !== actorContextIdentity(actorHandle)
                        || scheduledGeneration !== checkoutInteractionGenerationRef.current
                        || !active || active.checkoutAttemptId !== candidate.checkoutAttemptId
                        || active.isLockedForCheckout !== true) {
                        automaticRecoveryRetryRef.current.delete(retryKey);
                        return;
                    }
                    void recoverInterruptedCheckouts({ reason: retryReason }).catch(() => {});
                }, Math.max(0, delay));
                automaticRecoveryTimersRef.current.set(retryKey, timer);
            };
            // Do not reconcile an older locked order while the cashier is
            // actively presenting or confirming another checkout. Recovery is
            // retried when that presentation closes or its writer settles.
            if (processInFlightRef.current
                || ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
                summary.skipped = candidates.length;
                return summary;
            }
            if (activeCheckoutActionsRef.current.size > 0) {
                // Selection changes can trigger recovery before an in-flight
                // lock write has reached Dexie. Re-run after that writer exits.
                automaticRecoveryPendingRef.current = true;
                summary.skipped = candidates.length;
                return summary;
            }
            for (const candidate of candidates) {
                let result;
                try {
                    actorHandle.assertCurrent('pos');
                    const ownedSnapshot = checkoutSnapshotRef.current;
                    if (ownedSnapshot?.orderId === candidate.id
                        && ownedSnapshot.checkoutAttemptId === candidate.checkoutAttemptId
                        && ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) {
                        summary.skipped += 1;
                        continue;
                    }
                    const current = useActiveOrders.getState().activeOrders.get(candidate.id);
                    if (!current || current.checkoutAttemptId !== candidate.checkoutAttemptId) {
                        summary.skipped += 1;
                        continue;
                    }
                    const durable = await db.table(STORES.SALES).get(candidate.id);
                    actorHandle.assertCurrent('pos');
                    if (recoveryGeneration !== checkoutInteractionGenerationRef.current) {
                        summary.skipped += 1;
                        continue;
                    }
                    const durableRelease = await reconcileDurablyReleasedCheckout({
                        orderId: candidate.id, attemptId: candidate.checkoutAttemptId,
                        actorHandle, recoveryGeneration
                    });
                    if (durableRelease.handled) {
                        if (durableRelease.success) {
                            clearRetry(candidate);
                            summary.recoveredEditable += 1;
                            publish({ success: true, code: durableRelease.code || 'CHECKOUT_RECOVERED_UNSENT',
                                orderId: candidate.id, checkoutAttemptId: candidate.checkoutAttemptId,
                                viewConverged: true, message: durableRelease.message });
                        } else if (durableRelease.code === 'CHECKOUT_RECOVERY_DEFERRED') {
                            summary.skipped += 1;
                        } else {
                            summary.protected += 1;
                            publish({ code: durableRelease.code, orderId: candidate.id,
                                checkoutAttemptId: candidate.checkoutAttemptId });
                        }
                        continue;
                    }
                    if (!(durable?.status === 'closed' && current.checkoutFinancialIntentId)
                        && (!durable || durable.checkoutAttemptId !== candidate.checkoutAttemptId
                        || durable.isLockedForCheckout !== true)) {
                        summary.protected += 1;
                        publish({ code: 'CHECKOUT_DURABLE_IN_MEMORY_MISMATCH', orderId: candidate.id,
                            checkoutAttemptId: candidate.checkoutAttemptId });
                        continue;
                    }
                    result = await verifyLockedCheckout(candidate.id, durable, { automatic: true, recoveryGeneration });
                    actorHandle.assertCurrent('pos');
                } catch (error) {
                    if (String(error?.code || '').startsWith('ACTOR_')) throw error;
                    if (error?.code === 'CHECKOUT_RECOVERY_DEFERRED') {
                        summary.skipped += 1;
                        continue;
                    }
                    summary.protected += 1;
                    publish({ code: error?.code || 'CHECKOUT_RECOVERY_PENDING', orderId: candidate.id,
                        checkoutAttemptId: candidate.checkoutAttemptId });
                    scheduleRetry(candidate, 15_000, 'bounded-storage-retry');
                    continue;
                }
                if (result?.code === 'CHECKOUT_RECOVERED_COMMITTED') summary.confirmed += 1;
                else if (result?.success === true) summary.recoveredEditable += 1;
                else if (result?.commerciallyParked || useActiveOrders.getState().activeOrders.get(candidate.id)?.checkoutParkedAttemptId === candidate.checkoutAttemptId) summary.parked += 1;
                else summary.protected += 1;
                publish({ ...result, orderId: result?.orderId || candidate.id,
                    checkoutAttemptId: result?.checkoutAttemptId || candidate.checkoutAttemptId });

                const retryable = ['CHECKOUT_VIEW_PENDING', 'CHECKOUT_RECOVERY_PENDING', 'CHECKOUT_PROCESSING',
                    'CHECKOUT_PROJECTION_PENDING', 'CHECKOUT_RELEASE_PROJECTION_PENDING'].includes(result?.code);
                if (retryable) {
                    let delay = 15_000;
                    try {
                        const latest = await db.table(STORES.SALES).get(candidate.id);
                        const intent = latest?.checkoutFinancialIntentId
                            ? await db.table(STORES.FINANCIAL_INTENTS).get(latest.checkoutFinancialIntentId) : null;
                        actorHandle.assertCurrent('pos');
                        const leaseUntil = Date.parse(intent?.recoveryLeaseUntil || '');
                        const hasValidLease = Boolean(intent?.recoveryLeaseId && Number.isFinite(leaseUntil)
                            && leaseUntil > Date.now() && leaseUntil - Date.now() <= 120_000);
                        if (hasValidLease) delay = leaseUntil - Date.now() + 100;
                    } catch (error) {
                        if (String(error?.code || '').startsWith('ACTOR_')) throw error;
                    }
                    scheduleRetry(candidate, delay, 'bounded-passive-retry');
                } else {
                    clearRetry(candidate);
                }
            }
            return summary;
        })();
        automaticRecoveryPromiseRef.current = run;
        try {
            return await run;
        } finally {
            if (automaticRecoveryPromiseRef.current === run) {
                automaticRecoveryPromiseRef.current = null;
                automaticRecoveryContextRef.current = null;
                if (automaticRecoveryPendingRef.current && activeCheckoutActionsRef.current.size === 0) {
                    automaticRecoveryPendingRef.current = false;
                    queueMicrotask(() => {
                        void recoverInterruptedCheckouts({ reason: 'deferred-checkout-work-resume' }).catch(() => {});
                    });
                }
            }
        }
    }, [publishRecovery, reconcileDurablyReleasedCheckout, verifyLockedCheckout]);

    recoverInterruptedCheckoutsRef.current = recoverInterruptedCheckouts;

    useEffect(() => () => {
        if (checkoutWriterResumeTimerRef.current) clearTimeout(checkoutWriterResumeTimerRef.current);
        for (const timer of automaticRecoveryTimersRef.current.values()) clearTimeout(timer);
        automaticRecoveryTimersRef.current.clear();
    }, []);

    useEffect(() => {
        const onOnline = () => {
            void recoverInterruptedCheckouts({ reason: 'connectivity-restored' }).catch(() => {});
        };
        if (typeof window === 'undefined') return undefined;
        window.addEventListener('online', onOnline);
        return () => window.removeEventListener('online', onOnline);
    }, [recoverInterruptedCheckouts]);

    useEffect(() => {
        // A recovery owned by this hook is already awaited by the active
        // verify/recovery path. Its completion must not schedule itself again.
        // External financial recoveries remain observable unless they are the
        // same intent promise currently joined by this hook.
        const relevantWriters = () => {
            const actor = actorRuntimeController.getState();
            return getPendingActorOperations().some(operation => {
                if (operation.actorKey !== actor.actorKey || operation.actorGeneration !== actor.generation
                    || operation.tenantOpaqueId !== (actor.tenant?.opaqueId || null)) return false;
                if (operation.label === 'sales.processSale') return true;
                return operation.label === 'financialIntent.recover'
                    && operation.activitySource !== 'pos-checkout-recovery'
                    && !activeCheckoutRecoveryIntentCountsRef.current.has(operation.intentId);
            });
        };
        let writerWasActive = relevantWriters();
        return subscribeActorOperationalActivity(() => {
            const writerIsActive = relevantWriters();
            if (writerWasActive && !writerIsActive) {
                queueMicrotask(() => {
                    void recoverInterruptedCheckouts({ reason: 'checkout-writer-finished' }).catch(() => {});
                });
            }
            writerWasActive = writerIsActive;
        });
    }, [recoverInterruptedCheckouts]);

    const previousCheckoutModalRef = useRef(modal.activeModal);
    useEffect(() => {
        const previous = previousCheckoutModalRef.current;
        previousCheckoutModalRef.current = modal.activeModal;
        const checkoutModals = ['payment', 'quickCaja', 'prescription'];
        if (checkoutModals.includes(previous) && !checkoutModals.includes(modal.activeModal)
            && !processInFlightRef.current) {
            queueMicrotask(() => {
                if (!processInFlightRef.current) {
                    void recoverInterruptedCheckouts({ reason: 'checkout-presentation-closed' }).catch(() => {});
                }
            });
        }
    }, [modal.activeModal, recoverInterruptedCheckouts]);

    const handleResumeEcommercePrepayment = useCallback(async ({
        expectedOrderId,
        expectedCheckoutAttemptId,
        expectedConversionAttemptId
    } = {}, actionContext = null) => {
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        const target = getLiveCheckoutTarget({ expectedOrderId, expectedOrigin: 'ecommerce' });
        if (!target.success) return buildCheckoutTargetChangedResult({ expectedOrigin: 'ecommerce' });
        if (processInFlightRef.current) return { success: false, code: 'CHECKOUT_PROCESSING' };

        const order = target.activeOrder;
        const durable = await db.table(STORES.SALES).get(expectedOrderId);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        const actorHandle = actionContext?.actorHandle || actorRuntimeController.capture('pos');
        actorHandle.assertCurrent('pos');

        const actorIdentity = actorHandle.actorKey;
        const validatingBeforeModal = order.ecommerceConversionStatus === 'validating'
            && !order.ecommerceCanonicalCheckoutAttemptId
            && order.checkoutAttemptId === expectedCheckoutAttemptId;
        const canonicalAttemptMatches = order.ecommerceCanonicalCheckoutAttemptId === expectedCheckoutAttemptId
            || validatingBeforeModal;
        const durableCanonicalAttemptMatches = durable?.ecommerceCanonicalCheckoutAttemptId === expectedCheckoutAttemptId
            || (validatingBeforeModal && !durable?.ecommerceCanonicalCheckoutAttemptId);
        const sameItems = JSON.stringify(normalizeCartItems(order.items))
            === JSON.stringify(normalizeCartItems(durable?.items));
        const canResume = order.origin === 'ecommerce'
            && order.ecommerceCheckoutLifecycleVersion === 1
            && ['validating', 'payment_pending'].includes(order.ecommerceConversionStatus)
            && !order.ecommercePaymentConfirmedAt
            && !order.ecommerceConvertedSaleId
            && order.ecommerceConversionAttemptId === expectedConversionAttemptId
            && canonicalAttemptMatches
            && (order.ecommerceConversionStatus === 'validating'
                || order.ecommerceCheckoutLockAttemptId === expectedConversionAttemptId)
            && order.ecommerceConversionActorIdentity === actorIdentity
            && durable?.id === expectedOrderId
            && durable.status === SALE_STATUS.OPEN
            && durable.isLockedForCheckout === true
            && durable.origin === 'ecommerce'
            && durable.checkoutAttemptId === expectedCheckoutAttemptId
            && durable.ecommerceConversionAttemptId === expectedConversionAttemptId
            && durableCanonicalAttemptMatches
            && !durable.ecommercePaymentConfirmedAt
            && !durable.checkoutSaleTimestamp
            && !durable.checkoutFinancialIntentId
            && !durable.checkoutFinancialIdempotencyKey
            && durable.ecommerceLicenseIdentity === order.ecommerceLicenseIdentity
            && durable.ecommerceClaimToken === order.ecommerceClaimToken
            && Number(durable.expectedTotal) === Number(order.expectedTotal)
            && Number(durable.expectedSubtotal) === Number(order.expectedSubtotal)
            && sameItems;
        if (!canResume) {
            return {
                success: false,
                code: 'ECOMMERCE_PREPAYMENT_RECOVERY_MISMATCH',
                message: 'La identidad o los importes guardados no coinciden. El pedido permanece protegido para revisión.'
            };
        }

        const existing = checkoutSnapshotRef.current;
        if (existing) return buildCheckoutAlreadyActiveResult(existing);
        const snapshot = {
            orderId: expectedOrderId,
            checkoutAttemptId: expectedCheckoutAttemptId,
            origin: 'ecommerce',
            lockOwnedByCheckout: true,
            lockReleased: false,
            lockReleaseInFlight: false,
            lockReleasePromise: null,
            invalidated: false,
            consumed: false,
            order: deepClone(normalizeCartItems(durable.items)),
            total: Number(durable.expectedTotal),
            tableData: null,
            saleTimestamp: durable.checkoutSaleTimestamp || null,
            createdAt: resolveImmutableOrderCreatedAt({ durableOrder: durable }),
            recoveryHandle: order.ecommerceCloudAuthorityGeneration ? actorHandle : null,
            presentationHandle: actorHandle,
            presentationOwner: presentationOwnerFor(expectedOrderId, expectedCheckoutAttemptId, actorHandle),
            // Resume requires durable evidence that payment was never confirmed.
            presentationFinancialStarted: false,
            ecommerceContextIdentity: order.ecommerceLicenseIdentity,
            ecommerceConversionAttemptId: expectedConversionAttemptId
        };
        checkoutSnapshotRef.current = snapshot;
        if (!await canPresentPrepayment(snapshot)) {
            if (checkoutSnapshotRef.current === snapshot) checkoutSnapshotRef.current = null;
            return { success: false, code: 'CHECKOUT_PREPAYMENT_UNVERIFIED' };
        }
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            if (checkoutSnapshotRef.current === snapshot) checkoutSnapshotRef.current = null;
            return buildObsoleteCheckoutActionResult(actionContext);
        }
        setCheckoutPresentation({ ...snapshot.presentationOwner, phase: 'preparing' });
        if (typeof mobileCart.closeCartForModalTransition === 'function') {
            mobileCart.closeCartForModalTransition();
        } else {
            mobileCart.closeCart();
        }
        modal.openModal('payment');
        return { success: true, resumed: true, orderId: expectedOrderId, checkoutAttemptId: expectedCheckoutAttemptId };
    }, [canPresentPrepayment, checkoutActivityContextIsCurrent, getLiveCheckoutTarget, mobileCart, modal]);

    const handleInitiateCheckout = useCallback(async ({
        expectedOrderId = null,
        expectedOrigin = null
    } = {}, actionContext = null) => {
        const deferRecoveryForAcquiredLock = () => {
            automaticRecoveryPendingRef.current = true;
            if (activeCheckoutActionsRef.current.size === 0 && !automaticRecoveryPromiseRef.current) {
                automaticRecoveryPendingRef.current = false;
                queueMicrotask(() => {
                    void recoverInterruptedCheckoutsRef.current?.({ reason: 'deferred-checkout-work-resume' }).catch(() => {});
                });
            }
        };
        const releaseObsoleteAcquiredLock = async checkoutAttemptId => {
            clearOwnedPresentation(presentationOwner);
            try {
                const released = await useActiveOrders.getState().unlockOrder(activeOrderId, {
                    expectedAttemptId: checkoutAttemptId,
                    expectedActorHandle: presentationActor
                });
                if (released?.success !== true) deferRecoveryForAcquiredLock();
                return released;
            } catch {
                deferRecoveryForAcquiredLock();
                return { success: false, code: 'CHECKOUT_RECOVERY_PENDING' };
            }
        };
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return buildObsoleteCheckoutActionResult(actionContext);
        }
        const verifyForAction = async (targetOrderId, durable) => {
            const ownerContextCurrent = verified => checkoutActionOwnerContextIsCurrent(actionContext, {
                allowClearedSnapshot: true,
                allowCompletedOrderCleared: verified?.success === true
                    && verified?.viewConverged === true
                    && verified?.orderId === actionContext?.orderId
                    && verified?.checkoutAttemptId === actionContext?.checkoutAttemptId
            });
            try {
                const verified = await verifyLockedCheckout(targetOrderId, durable);
                return ownerContextCurrent(verified)
                    ? verified : buildObsoleteCheckoutActionResult(actionContext);
            } catch (error) {
                if (!ownerContextCurrent()) return buildObsoleteCheckoutActionResult(actionContext);
                throw error;
            }
        };
        const initialTarget = getLiveCheckoutTarget({ expectedOrderId, expectedOrigin });
        if (!initialTarget.success) {
            return buildCheckoutTargetChangedResult({ expectedOrigin });
        }

        const activeOrderId = initialTarget.orderId;
        if (processInFlightRef.current) return { success: false, code: 'CHECKOUT_PROCESSING' };
        let durableOrder;
        try {
            durableOrder = await db.table(STORES.SALES).get(activeOrderId);
        } catch (error) {
            if (!initialTarget.activeOrder?.isLockedForCheckout
                && !checkoutSnapshotRef.current?.localCommitUncertain) throw error;
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            emitRecovery(actionContext.actorHandle, initialTarget.activeOrder, {
                code: 'CHECKOUT_VIEW_PENDING', message: 'No pudimos comprobar los datos locales. Conserva la referencia.'
            });
            return { success: false, code: 'CHECKOUT_RECOVERY_STORAGE_UNAVAILABLE' };
        }
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return buildObsoleteCheckoutActionResult(actionContext);
        }
        const activeAttempt = useActiveOrders.getState().activeOrders.get(activeOrderId)?.checkoutAttemptId;
        if (activeAttempt) {
            const released = await reconcileDurablyReleasedCheckout({
                orderId: activeOrderId, attemptId: activeAttempt,
                actorHandle: actionContext?.actorHandle || actorRuntimeController.capture('pos'),
                recoveryGeneration: checkoutInteractionGenerationRef.current
            });
            const releaseContextCurrent = released.success
                ? checkoutActionOwnerContextIsCurrent(actionContext)
                : checkoutActivityContextIsCurrent(actionContext);
            if (!releaseContextCurrent) return buildObsoleteCheckoutActionResult(actionContext);
            if (released.handled) {
                if (released.success) {
                    const message = released.message || releasedCheckoutOutcome(null).message;
                    const result = { success: true, code: released.code || 'CHECKOUT_RECOVERED_UNSENT', orderId: activeOrderId,
                        checkoutAttemptId: activeAttempt, viewConverged: true, message };
                    emitRecovery(actionContext.actorHandle, initialTarget.activeOrder, result);
                    return result;
                }
                return { success: false, code: 'CHECKOUT_RELEASE_PROJECTION_PENDING', orderId: activeOrderId,
                    checkoutAttemptId: activeAttempt, durableReleased: true,
                    message: 'La liberación durable está acreditada; la vista del pedido sigue protegida mientras se verifica su correspondencia.' };
            }
        }
        if ((durableOrder?.status === 'closed' && initialTarget.activeOrder?.checkoutFinancialIntentId)
            || durableOrder?.checkoutFinancialIntentId || durableOrder?.checkoutFinancialIdempotencyKey
            || (durableOrder?.status === 'closed' && durableOrder.localCommitBinding)) {
            return verifyForAction(activeOrderId, durableOrder);
        }
        if (!checkoutSnapshotRef.current) {
            const recovered = recoverPrepaymentCheckout(activeOrderId);
            if (recovered) {
                const persisted = durableOrder;
                recovered.recoveryHandle.assertCurrent('pos');
                if (persisted?.isLockedForCheckout !== true ||
                    persisted?.checkoutAttemptId !== recovered.checkoutAttemptId ||
                    persisted?.checkoutActorKey !== recovered.recoveryHandle.actorKey ||
                    persisted?.checkoutActorGeneration !== recovered.recoveryHandle.generation) {
                    return buildStaleCheckoutAttemptResult();
                }
                const relatedIntents = await checkoutIntentsForOrder(
                    db.table(STORES.FINANCIAL_INTENTS), activeOrderId, persisted, recovered.recoveryHandle
                );
                if (!checkoutActivityContextIsCurrent(actionContext)) {
                    return buildObsoleteCheckoutActionResult(actionContext);
                }
                if (relatedIntents.length > 0) return verifyForAction(activeOrderId, persisted);
                checkoutSnapshotRef.current = recovered;
                modal.openModal('payment');
                showMessageModal('El cobro anterior sigue pendiente. Cierra el modal para cancelar ese intento antes de iniciar otro.',
                    null, { type: 'warning' });
                return { success: false, code: 'CHECKOUT_RECOVERY_CANCEL_REQUIRED' };
            }
        }
        if (checkoutSnapshotRef.current?.cancellationOnly) {
            return { success: false, code: 'CHECKOUT_RECOVERY_CANCEL_REQUIRED' };
        }
        let activeOrder = initialTarget.activeOrder;
        if ((!checkoutSnapshotRef.current || checkoutSnapshotRef.current.localCommitUncertain || durableOrder?.checkoutFinancialIntentId)
            && (durableOrder?.isLockedForCheckout || activeOrder?.isLockedForCheckout
                || (durableOrder?.checkoutAttemptId && durableOrder?.checkoutSaleTimestamp))) {
            return verifyForAction(activeOrderId, durableOrder);
        }
        const terminalOrder = [activeOrder, durableOrder].find(isRestaurantCloudTableTerminal);
        if (terminalOrder) {
            const blocked = restaurantCloudTableTerminalBlockedResult(terminalOrder);
            showMessageModal(blocked.message, null, { type: 'warning' });
            return blocked;
        }
        const initialLicenseDetails = useAppStore.getState().licenseDetails;
        if (
            [activeOrder, durableOrder].some(isRestaurantCloudTableSettlementRequired)
            && initialLicenseDetails?.valid
            && !canUseAnyCloudRestaurantSettlement(initialLicenseDetails)
        ) {
            const blocked = buildCloudRestaurantSettlementRequiredResult();
            showMessageModal(blocked.message, null, { type: 'warning' });
            return blocked;
        }
        const checkoutOrigin = expectedOrigin || activeOrder?.origin || null;

        const prior = checkoutSnapshotRef.current;
        if (prior?.orderId !== activeOrderId && prior?.localCommitUncertain
            && prior.origin !== 'ecommerce' && !processInFlightRef.current && prior.presentationHandle) {
            try {
                const handle = prior.presentationHandle;
                handle.assertCurrent('pos');
                const previous = await db.table(STORES.SALES).get(prior.orderId);
                handle.assertCurrent('pos');
                const binding = previous?.localCommitBinding;
                if (checkoutSnapshotRef.current !== prior || previous?.checkoutAttemptId !== prior.checkoutAttemptId) {
                    return buildCheckoutAlreadyActiveResult(prior);
                }
                if (previous?.status === 'closed' && previous.origin !== 'ecommerce'
                    && binding?.actorKey === handle.actorKey
                    && binding.sessionId === handle.sessionId && binding.deviceRef === handle.deviceRef
                    && binding.tenant?.opaqueId === handle.tenant?.opaqueId
                    && binding.tenant?.databaseName === handle.tenant?.databaseName) {
                    const logs = await db.table(STORES.TRANSACTION_LOG).filter(log => log.saleId === prior.orderId).toArray();
                    handle.assertCurrent('pos');
                    if (hasCommittedCheckoutReceipt({ ...previous, isLockedForCheckout: true }, logs)) {
                        await verifyLockedCheckout(prior.orderId, previous);
                    }
                } else if (previous?.checkoutContinuityVersion === 1 && !previous.checkoutParkedAttemptId
                    && ownsDurableCheckout(previous, prior.checkoutAttemptId, handle)
                    && previous.checkoutActorGeneration === handle.generation) {
                    await verifyLockedCheckout(prior.orderId, previous);
                }
            } catch (error) {
                if (String(error?.code || '').startsWith('ACTOR_')) throw error;
                // Storage unavailable or insufficient proof: keep the original checkout fenced.
            }
        }

        const previousCheckoutError = await prepareForNewCheckout({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin
        });
        if (previousCheckoutError) return previousCheckoutError;

        const afterPrepareTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            actionContext
        });
        if (afterPrepareTargetError) return afterPrepareTargetError;

        activeOrder = useActiveOrders.getState().activeOrders.get(activeOrderId) || null;
        const ecommerceBlocked = await blockEcommerceCheckoutEffect({ activeOrder });
        if (ecommerceBlocked) return ecommerceBlocked;

        const afterGuardTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            actionContext
        });
        if (afterGuardTargetError) return afterGuardTargetError;

        const licenseDetails = useAppStore.getState().licenseDetails;
        if (!licenseDetails || !licenseDetails.valid) {
            showMessageModal('⚠️ Error de Seguridad: Licencia no válida.');
            return undefined;
        }

        const activeOrdersState = useActiveOrders.getState();
        activeOrder = activeOrdersState.activeOrders.get(activeOrderId) || null;
        let orderItems = Array.isArray(activeOrder?.items) ? activeOrder.items : pos.order;
        const pendingInventoryCount = activeOrdersState.pendingInventoryResolutions?.get(activeOrderId) || 0;

        if (pendingInventoryCount > 0) {
            showMessageModal(
                'Espera a que termine la asignación de inventario antes de cobrar.',
                null,
                { type: 'warning' }
            );
            return undefined;
        }

        const shouldVerifyCloudKitchen = Boolean(
            features?.hasTables &&
            activeOrder?.isSaved &&
            isRestaurantOrdersCloudEnabled(licenseDetails)
        );

        if (features?.hasTables) {
            const kitchenReview = await confirmKitchenStatusBeforeCheckout({
                licenseDetails,
                localOrderId: activeOrderId,
                orderItems,
                shouldVerifyCloudKitchen
            });

            const afterKitchenTargetError = await revalidateCheckoutTarget({
                expectedOrderId: activeOrderId,
                expectedOrigin: checkoutOrigin,
                actionContext
            });
            if (afterKitchenTargetError) return afterKitchenTargetError;

            if (!kitchenReview.canContinue) return undefined;

            if (Array.isArray(kitchenReview.orderItems)) {
                orderItems = kitchenReview.orderItems;
                const activeOrdersApi = useActiveOrders.getState();
                activeOrdersApi.updateOrderItems(activeOrderId, orderItems);

                const updatedOrder = useActiveOrders.getState().activeOrders.get(activeOrderId);
                const saveResult = await useActiveOrders.getState().saveOrderAsOpen(activeOrderId, updatedOrder);

                const afterSaveTargetError = await revalidateCheckoutTarget({
                    expectedOrderId: activeOrderId,
                    expectedOrigin: checkoutOrigin,
                    actionContext
                });
                if (afterSaveTargetError) return afterSaveTargetError;

                if (!saveResult?.success) {
                    showMessageModal(
                        saveResult?.message || 'No se pudo actualizar la mesa antes de cobrar.',
                        null,
                        { type: 'error' }
                    );
                    return saveResult;
                }

                const persistedSale = await db.table(STORES.SALES).get(activeOrderId);
                const afterDexieTargetError = await revalidateCheckoutTarget({
                    expectedOrderId: activeOrderId,
                    expectedOrigin: checkoutOrigin,
                    actionContext
                });
                if (afterDexieTargetError) return afterDexieTargetError;

                const persistedItems = Array.isArray(persistedSale?.items) ? persistedSale.items : orderItems;
                useActiveOrders.getState().updateOrderItems(activeOrderId, persistedItems);
                orderItems = persistedItems;

                if (kitchenReview.removedCount > 0) {
                    showMessageModal(
                        'Se retiraron de la cuenta los items cancelados por cocina antes de cobrar.',
                        null,
                        { type: 'success' }
                    );
                }
            }
        }

        const beforeLockTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            actionContext
        });
        if (beforeLockTargetError) return beforeLockTargetError;

        const itemsToProcess = orderItems.filter((item) => item.quantity && item.quantity > 0);
        if (itemsToProcess.length === 0) {
            showMessageModal('El pedido está vacío.', null, { type: 'warning' });
            return undefined;
        }

        const stableSaleTimestamp = useActiveOrders.getState().ensureOrderCreationTimestamp?.(activeOrderId);
        if (!stableSaleTimestamp) {
            showMessageModal(
                'No se pudo fijar la fecha de creación de la orden. No se inició el cobro.',
                null,
                { type: 'warning' }
            );
            return { success: false, code: 'SALE_TIMESTAMP_REQUIRED' };
        }

        const checkoutAttemptId = createCheckoutAttemptId();
        const presentationActor = actionContext?.actorHandle || actorRuntimeController.capture('pos');
        presentationActor.assertCurrent('pos');
        const presentationOwner = presentationOwnerFor(activeOrderId, checkoutAttemptId, presentationActor);
        setCheckoutPresentation({ ...presentationOwner, phase: 'preparing' });
        let preparationComplete = false;
        try {
        let lockResult;
        try {
            lockResult = await useActiveOrders.getState().lockOrderForCheckout(activeOrderId, {
                checkoutAttemptId, actorHandle: presentationActor
            });
        } catch (error) {
            if (error?.details?.checkoutLockAcquired === true && error?.details?.orderId === activeOrderId) {
                deferRecoveryForAcquiredLock();
            }
            if (!checkoutActivityContextIsCurrent(actionContext)) {
                clearOwnedPresentation(presentationOwner);
                return buildObsoleteCheckoutActionResult(actionContext);
            }
            throw error;
        }
        if (!lockResult.success) {
            if (!checkoutActivityContextIsCurrent(actionContext)) {
                clearOwnedPresentation(presentationOwner);
                return buildObsoleteCheckoutActionResult(actionContext);
            }
            clearOwnedPresentation(presentationOwner);
            showMessageModal(`⚠️ No se puede iniciar el cobro: ${lockResult.reason}`, null, { type: 'warning' });
            return lockResult;
        }
        if (actionContext) actionContext.checkoutAttemptId = checkoutAttemptId;
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            await releaseObsoleteAcquiredLock(checkoutAttemptId);
            return buildObsoleteCheckoutActionResult(actionContext);
        }

        const afterLockTarget = getLiveCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin
        });
        if (!afterLockTarget.success) {
            await releaseObsoleteAcquiredLock(checkoutAttemptId);
            return buildCheckoutTargetChangedResult({ expectedOrigin: checkoutOrigin });
        }

        const ownershipResult = await persistCheckoutAttemptOwnership(activeOrderId, checkoutAttemptId);
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            await releaseObsoleteAcquiredLock(checkoutAttemptId);
            return buildObsoleteCheckoutActionResult(actionContext);
        }
        if (!ownershipResult.success) {
            await releaseObsoleteAcquiredLock(checkoutAttemptId);
            showMessageModal(
                'No se pudo asegurar la propiedad del cobro. Intenta nuevamente.',
                null,
                { type: 'warning' }
            );
            return ownershipResult;
        }

        const snapshot = {
            orderId: activeOrderId,
            checkoutAttemptId,
            origin: checkoutOrigin,
            lockOwnedByCheckout: true,
            lockReleased: false,
            lockReleaseInFlight: false,
            lockReleasePromise: null,
            invalidated: false,
            consumed: false,
            order: null,
            total: null,
            tableData: null,
            saleTimestamp: null,
            createdAt: stableSaleTimestamp,
            presentationHandle: presentationActor,
            presentationOwner,
            presentationFinancialStarted: false,
            ecommerceContextIdentity: checkoutOrigin === 'ecommerce' ? getEcommercePosContextIdentity() : null
        };

        const existingSnapshot = checkoutSnapshotRef.current;
        if (existingSnapshot && existingSnapshot.orderId !== activeOrderId) {
            await releaseCheckoutSnapshotLock(snapshot, {
                reason: 'another_checkout_became_active',
                expectedOrderId: activeOrderId,
                expectedCheckoutAttemptId: checkoutAttemptId
            });
            return buildCheckoutAlreadyActiveResult(existingSnapshot);
        }
        snapshot.recoveryHandle = rememberPrepaymentCheckout(activeOrderId, checkoutAttemptId);
        checkoutSnapshotRef.current = snapshot;

        const afterOwnershipTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            snapshot,
            releaseOwnedLock: true,
            actionContext
        });
        if (afterOwnershipTargetError) return afterOwnershipTargetError;

        const lockedState = useActiveOrders.getState();
        const lockedOrder = lockedState.activeOrders.get(activeOrderId);
        snapshot.ecommerceConversionAttemptId = lockedOrder?.ecommerceConversionAttemptId;
        const pendingAfterLock = lockedState.pendingInventoryResolutions?.get(activeOrderId) || 0;

        if (pendingAfterLock > 0 || !lockedOrder) {
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: pendingAfterLock > 0 ? 'inventory_pending_after_lock' : 'order_missing_after_lock'
            });
            if (pendingAfterLock > 0) {
                showMessageModal(
                    'Espera a que termine la asignación de inventario antes de cobrar.',
                    null,
                    { type: 'warning' }
                );
            }
            return pendingAfterLock > 0
                ? undefined
                : buildCheckoutTargetChangedResult({ expectedOrigin: checkoutOrigin });
        }

        const lockedItemsToProcess = lockedOrder.items.filter((item) => item.quantity && item.quantity > 0);
        if (lockedItemsToProcess.length === 0) {
            await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'empty_order_after_lock' });
            showMessageModal('El pedido está vacío.', null, { type: 'warning' });
            return undefined;
        }

        const fefoValidation = await validateFefoSelectionBeforeCheckout(
            lockedItemsToProcess,
            posSearch.menuVisual,
            { businessTimeZone: useAppStore.getState().companyProfile?.timezone || null }
        );

        const afterFefoTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            snapshot,
            releaseOwnedLock: true,
            actionContext
        });
        if (afterFefoTargetError) return afterFefoTargetError;

        if (fefoValidation.blocked) {
            await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'fefo_blocked' });
            showMessageModal(
                fefoValidation.message || 'Hay un lote vencido que no puede venderse.',
                null,
                { type: 'error' }
            );
            return fefoValidation;
        }

        if (fefoValidation.warnings?.length > 0) {
            console.info('[CAD.5 FEFO] Advertencias preventivas de selección:', fefoValidation.warnings);
        }

        // The visible catalog can be filtered or paginated. Read the selected
        // products from the local catalog before deciding which lines need Rx.
        let selectedProducts;
        try {
            const ids = [...new Set(lockedItemsToProcess.map(item => item.parentId || item.productId || item.id).filter(Boolean))];
            selectedProducts = (await db.table(STORES.MENU).bulkGet(ids)).filter(Boolean);
        } catch {
            await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'pharmacy_catalog_unavailable' });
            showMessageModal('No se pudo verificar el catálogo para el cobro. Intenta de nuevo.', null, { type: 'warning' });
            return { success: false, code: 'CHECKOUT_CATALOG_UNAVAILABLE' };
        }

        snapshot.order = deepClone(lockedOrder.items);
        snapshot.total = Number(lockedOrder.total);
        snapshot.tableData = deepClone(lockedOrder.tableData ?? null);
        snapshot.selectedProducts = selectedProducts;

        const beforeModalTargetError = await revalidateCheckoutTarget({
            expectedOrderId: activeOrderId,
            expectedOrigin: checkoutOrigin,
            snapshot,
            releaseOwnedLock: true,
            actionContext
        });
        if (beforeModalTargetError) return beforeModalTargetError;

        // Conservar el índice de la línea congelada del checkout, incluso en
        // carritos mixtos. No depender de flags legacy del snapshot del carrito.
        const itemsRequiring = lockedItemsToProcess.map((item, index) => {
                const productId = item.parentId || item.productId || item.id;
                const catalogProduct = selectedProducts.find(product => product.id === productId)
                    || posSearch.menuVisual.find(product => product.id === productId) || item;
                const policy = pharmacyPrescriptionRequirement(catalogProduct);
                return policy.required ? {
                    ...item,
                    productId,
                    prescriptionOrderIndex: index,
                    rxAntibiotic: policy.antibiotic
                } : null;
            }).filter(Boolean);

        prescription.setTempPrescriptionData(null);
        if (typeof mobileCart.closeCartForModalTransition === 'function') {
            mobileCart.closeCartForModalTransition();
        } else {
            mobileCart.closeCart();
        }

        if (itemsRequiring.length > 0) {
            prescription.setPrescriptionItems(itemsRequiring);
            modal.openModal('prescription');
        } else {
            modal.openModal('payment');
        }

        preparationComplete = true;
        return {
            success: true,
            orderId: activeOrderId,
            checkoutAttemptId,
            origin: checkoutOrigin
        };
        } finally {
            if (!preparationComplete) {
                clearOwnedPresentation(presentationOwner);
            }
        }
    }, [
        blockEcommerceCheckoutEffect,
        checkoutActivityContextIsCurrent,
    checkoutActionOwnerContextIsCurrent,
        clearOwnedPresentation,
        features?.hasTables,
        getLiveCheckoutTarget,
        invalidateCheckoutSnapshot,
        mobileCart,
        modal,
        pos.order,
        posSearch.menuVisual,
        persistCheckoutAttemptOwnership,
        prepareForNewCheckout,
        prescription,
        releaseCheckoutSnapshotLock,
        revalidateCheckoutTarget,
        reconcileDurablyReleasedCheckout,
        emitRecovery,
        verifyLockedCheckout
    ]);

    const handleProcessOrder = useCallback(async (paymentData, forceSale = false, partialAuthorization = null, expectedOwner = null, actionContext = null) => {
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        const snapshot = checkoutSnapshotRef.current;
        if (expectedOwner && !ownsCheckoutSnapshot({
            snapshot,
            expectedOrderId: expectedOwner.expectedOrderId,
            expectedCheckoutAttemptId: expectedOwner.expectedCheckoutAttemptId
        })) return buildStaleCheckoutAttemptResult();
        if (snapshot?.cancellationOnly) return getPosCheckoutSnapshotStaleResult();
        if (snapshot?.localCommitUncertain) {
            return { success: false, code: snapshot.commitUncertainCode, retryable: false };
        }
        const initialSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (initialSnapshotError) return initialSnapshotError;

        const durableOrder = await db.table(STORES.SALES).get(snapshot?.orderId);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (isRestaurantCloudTableTerminal(durableOrder)) {
            const blocked = restaurantCloudTableTerminalBlockedResult(durableOrder);
            showMessageModal(blocked.message, null, { type: 'warning' });
            return blocked;
        }
        const durableRestaurantSettlementRequired = [snapshot?.order, durableOrder]
            .some(isRestaurantCloudTableSettlementRequired);
        const licenseDetails = useAppStore.getState().licenseDetails;
        if (
            durableRestaurantSettlementRequired
            && (!canUseAnyCloudRestaurantSettlement(licenseDetails)
                || (typeof navigator !== 'undefined' && navigator.onLine === false))
        ) {
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: 'restaurant_cloud_settlement_unavailable'
            });
            const blocked = buildCloudRestaurantSettlementRequiredResult();
            showMessageModal(blocked.message, null, { type: 'warning' });
            return blocked;
        }

        const isSessionValid = await verifySessionIntegrity(CHECKOUT_INTEGRITY_OPTIONS);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (!isSessionValid) {
            const integrityFailure = useAppStore.getState().lastIntegrityFailure;
            const failureCode = integrityFailure?.code || 'SESSION_INVALID';
            const failureMessage = integrityFailure?.message || 'No se pudo validar la sesión para completar la venta.';
            showMessageModal(failureMessage, null, { type: 'warning' });
            if (snapshot.origin === 'ecommerce') {
                return {
                    success: false,
                    code: failureCode,
                    message: failureMessage,
                    preDispatchPreconditionFailed: true
                };
            }
            await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'session_invalid' });
            return { success: false, code: failureCode, message: failureMessage };
        }

        const afterSessionSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (afterSessionSnapshotError) return afterSessionSnapshotError;

        if (normalizePaymentMethod(paymentData.paymentMethod) === 'credit') {
            if (!paymentData.dueDate) {
                const message = '⚠️ Fecha de vencimiento es requerida para ventas a crédito.';
                showMessageModal(message);
                if (snapshot.origin === 'ecommerce') {
                    return { success: false, code: 'CREDIT_DUE_DATE_REQUIRED', message, preDispatchPreconditionFailed: true };
                }
                await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'credit_due_date_required' });
                if (!checkoutSnapshotRef.current) modal.closeModal('payment');
                return { success: false, code: 'CREDIT_DUE_DATE_REQUIRED', message };
            }

            const todayStr = new Date().toISOString().split('T')[0];
            const dueDateStr = String(paymentData.dueDate).split('T')[0];
            if (dueDateStr < todayStr) {
                const message = '⚠️ La fecha de vencimiento no puede ser en el pasado.';
                showMessageModal(message);
                if (snapshot.origin === 'ecommerce') {
                    return { success: false, code: 'CREDIT_DUE_DATE_INVALID', message, preDispatchPreconditionFailed: true };
                }
                await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'credit_due_date_invalid' });
                if (!checkoutSnapshotRef.current) modal.closeModal('payment');
                return { success: false, code: 'CREDIT_DUE_DATE_INVALID', message };
            }
        }

        const paymentMethod = normalizePaymentMethod(paymentData.paymentMethod);
        const reportedBalanceDue = paymentData.saldoPendiente ?? paymentData.balanceDue ?? paymentData.balance_due;
        const reportedAmountPaid = paymentData.amountPaid ?? paymentData.amount_paid ?? paymentData.abono;
        const createsNewDebt = reportedBalanceDue !== undefined && reportedBalanceDue !== null
            ? Money.init(reportedBalanceDue).gt(0)
            : reportedAmountPaid !== undefined && reportedAmountPaid !== null
                ? Money.init(snapshot.total).gt(Money.init(reportedAmountPaid))
                : paymentMethod === 'credit';

        if (createsNewDebt && !canCreateCreditSale(actorRuntimeController.getState())) {
            const message = 'Tu usuario no tiene autorización para generar saldos pendientes mediante ventas.';
            if (snapshot.origin === 'ecommerce') {
                showMessageModal(message, null, { type: 'warning' });
                return {
                    success: false,
                    code: 'POS_PERMISSION_DENIED:pos_credit_sales',
                    message,
                    preDispatchPreconditionFailed: true
                };
            }
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: 'credit_sale_permission_denied'
            });
            showMessageModal(message, null, { type: 'warning' });
            return { success: false, code: 'POS_PERMISSION_DENIED:pos_credit_sales', message };
        }

        if (
            durableRestaurantSettlementRequired
            && (!isRestaurantOrdersCloudEnabled(licenseDetails)
                || (paymentMethod === 'credit'
                ? !isCloudSalesCreditEnabled(licenseDetails)
                : !isCloudSalesCashierEnabled(licenseDetails)))
        ) {
            await invalidateCheckoutSnapshot(snapshot, {
                releaseLock: true,
                reason: 'restaurant_cloud_payment_feature_unavailable'
            });
            const blocked = buildCloudRestaurantSettlementRequiredResult();
            showMessageModal(blocked.message, null, { type: 'warning' });
            return blocked;
        }
        const requiresOpenCashSession = getPaymentCashSessionRequirement(paymentData, licenseDetails)
            .requiresOpenCashSession;

        let cashSessionForSale = null;
        if (requiresOpenCashSession) {
            const beforeCajaSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (beforeCajaSnapshotError) return beforeCajaSnapshotError;

            try {
                const ensuredCashSession = await asegurarCajaAbierta?.({
                    requireExplicitOpening: snapshot.origin === 'ecommerce'
                });
                if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
                if (!hasOpenCashSession(ensuredCashSession)) throw buildCashNeedsOpeningError();
                cashSessionForSale = ensuredCashSession;
            } catch (cashError) {
                const authorityResult = handlePosActorAuthorityError(cashError, 'checkout');
                if (authorityResult) return authorityResult;
                if (cashError?.code === 'CAJA_NEEDS_OPENING') {
                    const beforeQuickCajaSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
                    if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
                    if (beforeQuickCajaSnapshotError) return beforeQuickCajaSnapshotError;

                    const closeResult = closeModalIfOwned('payment', snapshot);
                    if (closeResult.staleAttempt) return closeResult;
                    modal.openModal('quickCaja');
                    return {
                        success: false,
                        code: 'CAJA_NEEDS_OPENING',
                        preDispatchPreconditionFailed: true
                    };
                }

                if (snapshot.origin === 'ecommerce') {
                    const message = cashError?.message
                        || 'No se pudo verificar la caja de esta estación. No se envió el cobro.';
                    showMessageModal(message, null, {
                        title: 'No se pudo verificar la caja',
                        type: 'warning',
                        confirmButtonText: 'Entendido'
                    });
                    return {
                        success: false,
                        code: cashError?.code || 'CASH_VALIDATION_FAILED',
                        message,
                        preDispatchPreconditionFailed: true
                    };
                }

                await invalidateCheckoutSnapshot(snapshot, { releaseLock: true, reason: 'cash_validation_failed' });
                showMessageModal(
                    cashError?.message || 'No se pudo verificar la caja abierta. Intenta de nuevo.',
                    null,
                    {
                        title: 'Caja requerida',
                        type: 'warning',
                        confirmButtonText: 'Entendido'
                    }
                );
                return { success: false, code: cashError?.code || 'CAJA_VALIDATION_FAILED' };
            }

            const afterCajaSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (afterCajaSnapshotError) return afterCajaSnapshotError;
        }

        const beforeSaleSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        if (beforeSaleSnapshotError) return beforeSaleSnapshotError;

        let isSuccess = false;
        let isStockWarning = false;
        const parkCurrentFailure = async result => {
            if (snapshot.origin === 'ecommerce' || !snapshot.presentationFinancialStarted
                || checkoutSnapshotRef.current !== snapshot || isSuccess) return false;
            try {
                const { order: parked, status: parkedStatus } = await parkDurablePendingCloudCheckout(snapshot, result, 'current') || {};
                if (!parked || checkoutSnapshotRef.current !== snapshot) return false;
                snapshot.localCommitUncertain = true;
                snapshot.commitUncertainCode = 'CHECKOUT_BLOCKED_REQUIRES_REVIEW';
                forgetPrepaymentCheckout(snapshot.orderId, snapshot.checkoutAttemptId);
                checkoutSnapshotRef.current = null;
                reflectDirectCheckoutParking(parked);
                try {
                    await refreshPersistedActorCheckoutOwnership({ tenant: snapshot.presentationHandle.tenant });
                } catch { /* Keep the actor restart fence if storage is unavailable. */ }
                emitRecovery(snapshot.presentationHandle, parked, { financialStatus: parkedStatus, message: directReviewMessage(parkedStatus) });
                return true;
            } catch (error) {
                console.warn('[Checkout recovery] No se pudo apartar la revisión FIN01:', error?.code || error?.message);
                return false;
            }
        };

        try {
            const { processSale } = await import('../../services/salesService');
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            const finalSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (finalSnapshotError) return finalSnapshotError;

            // Independent of ignoreStock / Sí, Vender Igual.
            const provisionalBlock = validateCartCheckoutPriority({
                state: useActiveOrders.getState(),
                orderId: snapshot.orderId,
                catalog: posSearch.menuVisual
            });
            if (provisionalBlock) {
                showMessageModal(
                    `No se puede cobrar: la venta ${provisionalBlock.origin} tiene prioridad provisional de estas unidades.`,
                    null, { type: 'warning' }
                );
                return snapshot.origin === 'ecommerce'
                    ? { ...provisionalBlock, preDispatchPreconditionFailed: true }
                    : provisionalBlock;
            }

            const closeResult = closeModalIfOwned('payment', snapshot);
            if (closeResult.staleAttempt) return closeResult;

            if (!snapshot.saleTimestamp) snapshot.saleTimestamp = new Date().toISOString();
            const timestampResult = await persistCheckoutSaleTimestamp({
                orderId: snapshot.orderId,
                checkoutAttemptId: snapshot.checkoutAttemptId,
                candidateTimestamp: snapshot.saleTimestamp
            });
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            if (!timestampResult.success) return snapshot.origin === 'ecommerce'
                ? { ...timestampResult, preDispatchPreconditionFailed: true }
                : timestampResult;
            snapshot.saleTimestamp = timestampResult.timestamp;

            snapshot.presentationFinancialStarted = true;
            setCheckoutPresentation(current => samePresentationOwner(current, snapshot.presentationOwner)
                ? { ...current, phase: 'processing' } : current);
            let result = await processSale({
                order: snapshot.order,
                paymentData: {
                    ...paymentData,
                    cashSessionId: cashSessionForSale?.id || null,
                    cashStationId: cashSessionForSale?.cashStationId || cashSessionForSale?.cash_station_id || null,
                    localStationKey: cashSessionForSale?.localStationKey
                      || cashSessionForSale?.local_station_key
                      || paymentData.localStationKey
                      || null
                },
                total: snapshot.total,
                allProducts: [...new Map([...posSearch.menuVisual, ...(snapshot.selectedProducts || [])].map(product => [product.id, product])).values()],
                features,
                companyName: useAppStore.getState().companyProfile?.name || 'Tu Negocio',
                tempPrescriptionData: prescription.tempPrescriptionData,
                ignoreStock: forceSale,
                partialAuthorization,
                activeOrderId: snapshot.orderId,
                checkoutAttemptId: snapshot.checkoutAttemptId,
                saleTimestamp: snapshot.saleTimestamp
            });

            if (result?.success !== true && snapshot.origin === 'ecommerce') {
                result = await preserveDispatchedEcommerceFinancialAttempt(snapshot, result);
            }
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);

            if (result?.success === false && result.code !== 'LOCAL_COMMIT_UNCERTAIN'
                && await parkCurrentFailure(result)) {
                return { ...result, commerciallyParked: true, retryable: false };
            }
            if (['LOCAL_COMMIT_UNCERTAIN', 'CLOUD_COMMIT_UNCERTAIN'].includes(result.code)) {
                snapshot.localCommitUncertain = true;
                snapshot.commitUncertainCode = result.code;
                let detached = false;
                if (result.code === 'CLOUD_COMMIT_UNCERTAIN' && snapshot.origin === 'ecommerce') {
                    try {
                        const durable = await parkDurablePendingEcommerceCheckout(snapshot, result);
                        if (durable && checkoutSnapshotRef.current === snapshot) {
                            // The payment modal is already closed. Keep the locked
                            // order and its FIN01 intent available for verification.
                            forgetPrepaymentCheckout(snapshot.orderId, snapshot.checkoutAttemptId);
                            checkoutSnapshotRef.current = null;
                            useActiveOrders.setState(state => {
                                const order = state.activeOrders.get(snapshot.orderId);
                                if (order?.checkoutAttemptId !== snapshot.checkoutAttemptId) return state;
                                const activeOrders = new Map(state.activeOrders);
                                activeOrders.set(order.id, {
                                    ...order,
                                    checkoutDraft: durable.checkoutDraft ?? !durable.isSaved,
                                    checkoutActorKey: durable.checkoutActorKey,
                                    checkoutFinancialIntentId: durable.checkoutFinancialIntentId,
                                    checkoutFinancialIdempotencyKey: durable.checkoutFinancialIdempotencyKey,
                                    checkoutParkedAttemptId: durable.checkoutParkedAttemptId
                                });
                                return { activeOrders };
                            });
                            detached = true;
                        }
                    } catch (error) {
                        console.warn('[Checkout recovery] No se pudo verificar el vínculo persistido:', error?.code || error?.message);
                    }
                }
                if (
                    !detached
                    && result.ecommerceRecoveryOwnershipUnverified === true
                    && snapshot.origin === 'ecommerce'
                    && checkoutSnapshotRef.current === snapshot
                ) {
                    // The durable row remains locked for recovery. Detach only
                    // the in-memory modal snapshot so an unrelated order can
                    // proceed without freeing or rewriting this order.
                    forgetPrepaymentCheckout(snapshot.orderId, snapshot.checkoutAttemptId);
                    checkoutSnapshotRef.current = null;
                    detached = true;
                }
                showMessageModal(
                    result.ecommerceRecoveryOwnershipUnverified === true
                        ? 'No se pudo validar la propiedad de la intención FIN01. El pedido sigue bloqueado y protegido; usa «Verificar o recuperar FIN01» con el operador autorizado antes de continuar. No repitas el cobro.'
                        : detached
                        ? 'El cobro sigue pendiente de confirmación. No solicites el pago nuevamente. Puedes verificar este pedido o continuar con otro pedido permitido.'
                        : 'El resultado del cobro sigue pendiente de confirmación. Revisa Ventas → Historial; no lo repitas.',
                    null,
                    { type: 'warning', duration: 7000 }
                );
                return result;
            }
            if (!result.success) {
                const authorityResult = handlePosActorAuthorityError(result, 'checkout');
                if (authorityResult) return authorityResult;
            }
            if (result.success) {
                isSuccess = true;
                snapshot.consumed = true;
                snapshot.lockReleased = true;
                snapshot.lockOwnedByCheckout = false;
                if (checkoutSnapshotRef.current === snapshot) checkoutSnapshotRef.current = null;

                let kitchenCloseWarning = null;
                try {
                    const closeResultCloud = await closeRestaurantCloudOrderAfterSuccessfulPayment({
                        localOrderId: snapshot.orderId,
                        saleResult: result,
                        paymentData,
                        licenseDetails,
                        saleTotal: snapshot.total,
                        features
                    });

                    if (closeResultCloud?.success === false && !closeResultCloud?.skipped) {
                        kitchenCloseWarning = 'La venta se cobró, pero no se pudo cerrar cocina cloud. Revisa conexión y actualiza Mesas/Cocina.';
                    }
                } catch (closeError) {
                    console.warn('[REST.7] Cierre cloud de cocina falló después del cobro:', closeError);
                    kitchenCloseWarning = 'La venta se cobró, pero no se pudo cerrar cocina cloud. Revisa conexión y actualiza Mesas/Cocina.';
                }

                try {
                    await useActiveOrders.getState().removeOrder(snapshot.orderId);
                } catch (closeErr) {
                    console.error('[usePosCheckout] Error eliminando orden en activeOrders:', closeErr);
                }

                prescription.setTempPrescriptionData(null);
                mobileCart.closeCart();

                if (kitchenCloseWarning) {
                    showMessageModal(kitchenCloseWarning, null, {
                        title: 'Cierre de cocina pendiente',
                        type: 'warning',
                        confirmButtonText: 'Entendido'
                    });
                } else if (result.notificationResult?.status === 'ready' && result.notificationResult?.payload) {
                    try {
                        const prepared = result.notificationResult.outboxRecord
                            ? { ok: true, record: result.notificationResult.outboxRecord, duplicate: true }
                            : await prepareCustomerMessageOutbox({ payload: result.notificationResult.payload });
                        if (prepared?.ok && prepared.record) {
                            showCustomerMessageOutboxModal(prepared.record, {
                                title: 'Comprobante de venta'
                            });
                        } else {
                            showMessageModal(
                                '✅ La venta quedó registrada, pero no se pudo guardar el estado del mensaje. Puedes reabrir el recibo e intentarlo de nuevo.',
                                null,
                                { type: 'warning' }
                            );
                        }
                    } catch (outboxError) {
                        console.error('[usePosCheckout] La venta fue confirmada, pero falló el outbox de mensajería:', outboxError);
                        showMessageModal(
                            '✅ La venta quedó registrada, pero no se pudo preparar el reintento del mensaje.',
                            null,
                            { type: 'warning' }
                        );
                    }
                } else {
                    showMessageModal('✅ ¡Venta registrada correctamente!');
                }

                const saleProductIds = Array.from(new Set([
                    ...(snapshot.order || []).map(item => item.parentId || item.productId || item.product_id || item.id),
                    ...(snapshot.selectedProducts || []).map(product => product.id)
                ].filter(Boolean)));
                broadcastDBChange({ action: 'sale-completed', saleId: result.saleId, productIds: saleProductIds });
                await posSearch.refreshOutOfStock({
                    refreshCatalog: !(result.cloudCommitted === true && result.sourceMode === 'cloud_committed')
                });
                await fetchActiveTablesCount();
            } else if (result.errorType === 'RACE_CONDITION') {
                showMessageModal('⚠️ El sistema está muy ocupado. Por favor intenta cobrar de nuevo.');
                await posSearch.refreshOutOfStock();
            } else if (result.errorType === 'STOCK_WARNING') {
                if (!result.partialAuthorizationProposal) {
                    showMessageModal(
                        result.message + '\n\nEsta venta no admite autorización parcial.',
                        null, { type: 'warning', title: 'Inventario insuficiente' }
                    );
                    return result;
                }
                isStockWarning = true;
                if (checkoutSnapshotRef.current === null) checkoutSnapshotRef.current = snapshot;

                const cancelStockWarningCheckout = async () => {
                    if (!currentSnapshotIsOwned(snapshot)) {
                        return buildStaleCheckoutAttemptResult();
                    }

                    const releaseResult = await releaseCheckoutSnapshotLock(snapshot, {
                        reason: 'stock_warning_cancelled',
                        expectedOrderId: snapshot.orderId,
                        expectedCheckoutAttemptId: snapshot.checkoutAttemptId,
                        requireCurrentSnapshot: true
                    });

                    if (releaseResult.staleAttempt) return releaseResult;
                    if (releaseResult.success) {
                        clearCheckoutSnapshotIfResolved(snapshot);
                        showMessageModal(
                            'Venta cancelada. La orden quedó desbloqueada y puede editarse nuevamente.',
                            null,
                            { type: 'warning' }
                        );
                        return releaseResult;
                    }

                    showMessageModal(
                        'No se pudo liberar el bloqueo del cobro. Vuelve a intentar cerrar el cobro antes de continuar.',
                        null,
                        {
                            title: 'Liberación pendiente',
                            type: 'warning'
                        }
                    );
                    return releaseResult;
                };

                showMessageModal(
                    result.message,
                    async () => {
                        try {
                            const snapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
                            if (snapshotError) return snapshotError;

                            if (snapshot.lockOwnedByCheckout !== true || snapshot.lockReleased === true) {
                                const checkoutAttemptId = createCheckoutAttemptId();
                                const lockResult = await useActiveOrders.getState().lockOrderForCheckout(snapshot.orderId, { checkoutAttemptId });
                                if (!lockResult.success) {
                                    showMessageModal(`⚠️ No se puede forzar el cobro: ${lockResult.reason}`, null, { type: 'warning' });
                                    return lockResult;
                                }
                                const ownershipResult = await persistCheckoutAttemptOwnership(snapshot.orderId, checkoutAttemptId);
                                if (!ownershipResult.success) {
                                    await useActiveOrders.getState().unlockOrder(snapshot.orderId, { expectedAttemptId: checkoutAttemptId });
                                    return ownershipResult;
                                }
                                snapshot.checkoutAttemptId = checkoutAttemptId;
                                snapshot.lockOwnedByCheckout = true;
                                snapshot.lockReleased = false;
                                snapshot.lockReleaseError = null;
                            }

                            return handleProcessOrderRef.current?.(paymentData, true, result.partialAuthorizationProposal, expectedOwner);
                        } catch (error) {
                            return handlePosActorAuthorityError(error, 'checkout') || { success: false, code: 'CHECKOUT_FAILED' };
                        }
                    },
                    {
                        title: 'Advertencia de inventario',
                        confirmButtonText: 'Vender de todos modos',
                        cancelButtonText: 'Cancelar venta',
                        showCancel: true,
                        isDismissible: false,
                        type: 'warning',
                        onCancel: cancelStockWarningCheckout
                    }
                );
            } else {
                showMessageModal(`Error: ${result.message}`, null, { type: 'error' });
            }

            return result;
        } catch (error) {
            const authorityResult = handlePosActorAuthorityError(error, 'checkout');
            if (authorityResult) return authorityResult;
            if (await parkCurrentFailure(null)) return {
                success: false, code: 'CHECKOUT_BLOCKED_REQUIRES_REVIEW', commerciallyParked: true, retryable: false
            };
            console.error('[usePosCheckout] Error crítico en UI:', error);
            showMessageModal(`Error inesperado: ${error.message}`);
            return { success: false, message: error.message };
        } finally {
            if (!isSuccess && !isStockWarning && !snapshot.localCommitUncertain
                && checkoutActivityContextIsCurrent(actionContext)) {
                const releaseResult = await releaseCheckoutSnapshotLock(snapshot, {
                    reason: 'process_failed',
                    expectedOrderId: snapshot.orderId,
                    expectedCheckoutAttemptId: snapshot.checkoutAttemptId
                });
                if (releaseResult.success) clearCheckoutSnapshotIfResolved(snapshot);
                else {
                    const active = useActiveOrders.getState().activeOrders.get(snapshot.orderId);
                    if (snapshot.presentationFinancialStarted && isDirectCheckoutDraft(active)) {
                        snapshot.localCommitUncertain = true;
                        snapshot.commitUncertainCode = 'CHECKOUT_OUTCOME_UNCERTAIN';
                    }
                    clearOwnedPresentation(snapshot.presentationOwner);
                }
            }
        }
    }, [
        emitRecovery,
        asegurarCajaAbierta,
        clearCheckoutSnapshotIfResolved,
        clearOwnedPresentation,
        closeModalIfOwned,
        currentSnapshotIsOwned,
        features,
        fetchActiveTablesCount,
        invalidateCheckoutSnapshot,
        mobileCart,
        modal,
        posSearch,
        persistCheckoutAttemptOwnership,
        persistCheckoutSaleTimestamp,
        prescription,
        releaseCheckoutSnapshotLock,
        validateLiveCheckoutSnapshot,
        verifySessionIntegrity,
        checkoutActivityContextIsCurrent
    ]);

    const preparePaymentCashSession = useCallback(async (paymentData, expectedOwner = null, actionContext = null) => {
        const { prepareEcommercePaymentCashSession } = await import('./ecommercePaymentCashPreflight');
        if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
        return prepareEcommercePaymentCashSession({
            paymentData,
            expectedOwner,
            actionContext,
            isActionCurrent: () => checkoutActivityContextIsCurrent(actionContext),
            buildObsoleteResult: () => buildObsoleteCheckoutActionResult(actionContext),
            getSnapshot: () => checkoutSnapshotRef.current,
            validateLiveCheckoutSnapshot,
            verifySessionIntegrity,
            getPaymentCashSessionRequirement,
            asegurarCajaAbierta,
            canPresentPrepayment,
            closeModalIfOwned,
            modal,
            setCheckoutPresentation,
            samePresentationOwner,
            checkoutIntegrityOptions: CHECKOUT_INTEGRITY_OPTIONS,
            hasOpenCashSession,
            buildCashNeedsOpeningError,
            getStaleSnapshotResult: getPosCheckoutSnapshotStaleResult
        });
    }, [
        asegurarCajaAbierta,
        canPresentPrepayment,
        closeModalIfOwned,
        modal,
        validateLiveCheckoutSnapshot,
        verifySessionIntegrity,
        checkoutActivityContextIsCurrent
    ]);

    const safePreparePaymentCashSession = useCallback((...args) => {
        const snapshot = checkoutSnapshotRef.current;
        const owner = args[1] || {};
        return runCheckoutActivity(preparePaymentCashSession, args, {
            expectedOrderId: owner.expectedOrderId || snapshot?.orderId,
            expectedCheckoutAttemptId: owner.expectedCheckoutAttemptId || snapshot?.checkoutAttemptId,
            expectedOrigin: snapshot?.origin,
            presentationSnapshot: snapshot
        });
    }, [preparePaymentCashSession, runCheckoutActivity]);

    const safeHandleProcessOrder = useCallback(async (...args) => {
        if (processInFlightRef.current) return { success: false, code: 'CHECKOUT_PROCESSING' };
        const snapshot = checkoutSnapshotRef.current;
        let actionContext;
        try {
            actionContext = captureCheckoutActivityContext(args, {
                expectedOrderId: snapshot?.orderId,
                expectedCheckoutAttemptId: snapshot?.checkoutAttemptId,
                expectedOrigin: snapshot?.origin,
                presentationSnapshot: snapshot
            });
        } catch (error) {
            return handlePosActorAuthorityError(error, 'checkout') || buildObsoleteCheckoutActionResult(null);
        }
        checkoutInteractionGenerationRef.current += 1;
        actionContext.interactionGeneration = checkoutInteractionGenerationRef.current;
        const expectedOwner = args[3];
        const owner = snapshot?.presentationOwner;
        const matchesExpectedOwner = !expectedOwner || ownsCheckoutSnapshot({
            snapshot, expectedOrderId: expectedOwner.expectedOrderId,
            expectedCheckoutAttemptId: expectedOwner.expectedCheckoutAttemptId
        });
        let ownerAuthorized = false;
        try {
            snapshot?.presentationHandle?.assertCurrent('pos');
            ownerAuthorized = Boolean(snapshot?.presentationHandle && checkoutSnapshotRef.current === snapshot
                && useActiveOrders.getState().currentOrderId === snapshot.orderId
                && !snapshot.invalidated && !snapshot.consumed && !snapshot.localCommitUncertain);
        } catch { /* Leave recovery available when authority is stale. */ }
        processInFlightRef.current = true;
        if (matchesExpectedOwner && ownerAuthorized) {
            setCheckoutPresentation(current => samePresentationOwner(current, owner)
                ? { ...current, phase: 'validating' } : current);
        } else if (matchesExpectedOwner) {
            clearOwnedPresentation(owner);
        }
        let result;
        try {
            const pendingMutation = recoveryMutationPromiseRef.current;
            if (pendingMutation) await pendingMutation;
            if (!checkoutActivityContextIsCurrent(actionContext)) return buildObsoleteCheckoutActionResult(actionContext);
            result = await runPosCheckoutOperation(handleProcessOrder,
                args[0], args[1] ?? false, args[2] ?? null, args[3] ?? null, actionContext);
            return result;
        }
        finally {
            processInFlightRef.current = false;
            if (matchesExpectedOwner && owner && checkoutActivityContextIsCurrent(actionContext)) {
                if (result?.code === 'CAJA_NEEDS_OPENING' && await canPresentPrepayment(snapshot)) {
                    if (checkoutActivityContextIsCurrent(actionContext)) {
                        setCheckoutPresentation(current => samePresentationOwner(current, owner) && current.phase === 'validating'
                            ? { ...current, phase: 'quickCaja' } : current);
                    }
                } else {
                    clearOwnedPresentation(owner);
                }
            } else if (matchesExpectedOwner && owner) {
                clearOwnedPresentation(owner);
            }
            // A successful writer may close its payment modal while this
            // operation is still marked in flight. The modal transition then
            // correctly defers recovery, so retry once the UI has committed
            // the close and the writer fence has dropped.
            if (checkoutWriterResumeTimerRef.current) clearTimeout(checkoutWriterResumeTimerRef.current);
            checkoutWriterResumeTimerRef.current = setTimeout(() => {
                checkoutWriterResumeTimerRef.current = null;
                try { actionContext.actorHandle.assertCurrent('pos'); } catch { return; }
                if (processInFlightRef.current
                    || ['payment', 'quickCaja', 'prescription'].includes(activeModalRef.current)) return;
                void recoverInterruptedCheckoutsRef.current?.({ reason: 'checkout-writer-finished' }).catch(() => {});
            }, 0);
        }
    }, [canPresentPrepayment, captureCheckoutActivityContext, checkoutActivityContextIsCurrent,
        clearOwnedPresentation, handleProcessOrder]);
    useEffect(() => {
        handleProcessOrderRef.current = safeHandleProcessOrder;
    }, [safeHandleProcessOrder]);

    const handleQuickCajaSubmit = useCallback(async (openingData, expectedOwner, verifyReservation, actionContext = null) => {
        const snapshot = actionContext?.presentationSnapshot || checkoutSnapshotRef.current;
        if (expectedOwner && !ownsCheckoutSnapshot({ snapshot, ...expectedOwner })) {
            return buildStaleCheckoutAttemptResult();
        }
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return { success: false, ignored: true, staleAttempt: true, code: 'CHECKOUT_ACTION_OBSOLETE',
                orderId: actionContext?.orderId || snapshot?.orderId || null,
                checkoutAttemptId: actionContext?.checkoutAttemptId || snapshot?.checkoutAttemptId || null };
        }

        const isQuickCaja = () => [undefined, 'quickCaja'].includes(activeModalRef.current);
        if (!isQuickCaja()) return buildStaleCheckoutAttemptResult();
        const initialSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
        if (initialSnapshotError) return initialSnapshotError;
        snapshot.presentationHandle.assertCurrent('pos');
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return { success: false, ignored: true, staleAttempt: true, code: 'CHECKOUT_ACTION_OBSOLETE',
                orderId: snapshot.orderId, checkoutAttemptId: snapshot.checkoutAttemptId };
        }
        if (snapshot.origin === 'ecommerce' && snapshot.ecommerceContextIdentity !== getEcommercePosContextIdentity()) {
            return buildStaleCheckoutAttemptResult();
        }

        const opened = await abrirCaja(openingData);
        if (opened !== true && (opened?.success !== true || opened.ignored || opened.staleAttempt)) {
            return opened ?? false;
        }
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return { success: false, ignored: true, staleAttempt: true, cashOpened: true,
                code: 'CHECKOUT_ACTION_OBSOLETE', orderId: snapshot.orderId,
                checkoutAttemptId: snapshot.checkoutAttemptId };
        }

        const leaveForRecovery = (code) => {
            if (isQuickCaja() && closeModalIfOwned('quickCaja', snapshot).success === true
                && checkoutSnapshotRef.current === snapshot) {
                checkoutSnapshotRef.current = null;
            }
            clearOwnedPresentation(snapshot.presentationOwner);
            const message = 'La caja se abrió. El cobro quedó pendiente de verificación. Consulta el pedido antes de continuar.';
            showMessageModal(message, null, { type: 'warning' });
            return { success: false, cashOpened: true, code, message };
        };

        if (!currentSnapshotIsOwned(snapshot) || useActiveOrders.getState().currentOrderId !== snapshot.orderId) {
            return leaveForRecovery('CHECKOUT_TARGET_CHANGED_AFTER_OPENING');
        }

        try {
            snapshot.presentationHandle.assertCurrent('pos');
            const session = await asegurarCajaAbierta?.({ requireExplicitOpening: snapshot.origin === 'ecommerce' });
            if (!checkoutActivityContextIsCurrent(actionContext)) {
                return { success: false, ignored: true, staleAttempt: true, cashOpened: true,
                    code: 'CHECKOUT_ACTION_OBSOLETE', orderId: snapshot.orderId,
                    checkoutAttemptId: snapshot.checkoutAttemptId };
            }
            if (!hasOpenCashSession(session)) throw buildCashNeedsOpeningError();
            if (verifyReservation && !await verifyReservation()) {
                return leaveForRecovery('ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED');
            }
        } catch (error) {
            handlePosActorAuthorityError(error, 'checkout');
            return leaveForRecovery('CASH_SESSION_UNVERIFIED_AFTER_OPENING');
        }

        const prepaymentVerified = await canPresentPrepayment(snapshot);
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return { success: false, ignored: true, staleAttempt: true, cashOpened: true,
                code: 'CHECKOUT_ACTION_OBSOLETE', orderId: snapshot.orderId,
                checkoutAttemptId: snapshot.checkoutAttemptId };
        }
        const active = useActiveOrders.getState().activeOrders.get(snapshot.orderId);
        if (!prepaymentVerified || !isQuickCaja() || isEcommercePosEffectBlocked(active)
            || (snapshot.origin === 'ecommerce' && snapshot.ecommerceContextIdentity !== getEcommercePosContextIdentity())) {
            return leaveForRecovery('CHECKOUT_PREPAYMENT_UNVERIFIED');
        }

        const closeResult = closeModalIfOwned('quickCaja', snapshot);
        if (closeResult.staleAttempt) return leaveForRecovery(closeResult.code);
        if (!checkoutActivityContextIsCurrent(actionContext)) {
            return { success: false, ignored: true, staleAttempt: true, cashOpened: true,
                code: 'CHECKOUT_ACTION_OBSOLETE', orderId: snapshot.orderId,
                checkoutAttemptId: snapshot.checkoutAttemptId };
        }
        setCheckoutPresentation(current => samePresentationOwner(current, snapshot.presentationOwner)
            ? { ...current, phase: 'preparing' } : current);
        modal.openModal('payment');
        return true;
    }, [
        abrirCaja,
        asegurarCajaAbierta,
        canPresentPrepayment,
        clearOwnedPresentation,
        closeModalIfOwned,
        currentSnapshotIsOwned,
        modal,
        validateLiveCheckoutSnapshot,
        checkoutActivityContextIsCurrent
    ]);

    const manualVerification = useRef(null);
    const safeInitiateCheckout = useCallback((...args) => {
        const state = useActiveOrders.getState();
        const order = state.activeOrders.get(state.currentOrderId);
        const run = () => runCheckoutActivity(handleInitiateCheckout, args.length ? args : [{}]);
        if (!isDirectCheckoutDraft(order) || !order.isLockedForCheckout || !order.checkoutAttemptId
            || (args[0]?.expectedOrderId && args[0].expectedOrderId !== order.id)) return run();
        let handle;
        try { handle = actorRuntimeController.capture('pos'); } catch { return run(); }
        const key = recoveryRetryKey(handle, order.id, order.checkoutAttemptId);
        if (manualVerification.current?.key === key) return manualVerification.current.work;
        const shared = inflightChecks.current.get(key);
        if (shared) {
            const context = { orderId: order.id, checkoutAttemptId: order.checkoutAttemptId };
            const generation = checkoutInteractionGenerationRef.current;
            return shared.then(result => {
                handle.assertCurrent('pos');
                return generation === checkoutInteractionGenerationRef.current || result.viewConverged
                    ? result : buildObsoleteCheckoutActionResult(context);
            }).catch(() => buildObsoleteCheckoutActionResult(context));
        }
        const work = run().finally(() => {
            if (manualVerification.current?.work === work) manualVerification.current = null;
        });
        manualVerification.current = { key, work };
        return work;
    }, [handleInitiateCheckout, runCheckoutActivity]);
    const safeResumeEcommercePrepayment = useCallback((...args) => runCheckoutActivity(handleResumeEcommercePrepayment,
        args.length ? args : [{}]), [handleResumeEcommercePrepayment, runCheckoutActivity]);
    const safePaymentModalClose = useCallback((...args) => runCheckoutActivity(handlePaymentModalClose,
        args.length ? args : [{}]), [handlePaymentModalClose, runCheckoutActivity]);
    const safeQuickCajaClose = useCallback((...args) => runCheckoutActivity(handleQuickCajaClose,
        args.length ? args : [{}]), [handleQuickCajaClose, runCheckoutActivity]);
    const safeQuickCajaSubmit = useCallback((openingData, owner, verifyReservation) => {
        const snapshot = checkoutSnapshotRef.current;
        if (owner && !ownsCheckoutSnapshot({ snapshot, ...owner })) return buildStaleCheckoutAttemptResult();
        if (cashOpeningRef.current) return { success: false, code: 'CASH_OPENING_IN_PROGRESS' };
        const opening = runCheckoutActivity(handleQuickCajaSubmit, [openingData, owner, verifyReservation], {
            expectedOrderId: owner?.expectedOrderId || snapshot?.orderId,
            expectedCheckoutAttemptId: owner?.expectedCheckoutAttemptId || snapshot?.checkoutAttemptId,
            presentationSnapshot: snapshot
        });
        cashOpeningRef.current = opening;
        return opening.finally(() => { cashOpeningRef.current = null; });
    }, [handleQuickCajaSubmit, runCheckoutActivity]);

    const paymentSnapshot = modal.activeModal === 'payment' ? checkoutSnapshotRef.current : null;
    const getCheckoutModalOwner = () => {
        const snapshot = checkoutSnapshotRef.current;
        if (!snapshot || !['payment', 'quickCaja', 'prescription'].includes(modal.activeModal)
            || snapshot.consumed || snapshot.invalidated || snapshot.localCommitUncertain) return null;
        try {
            snapshot.presentationHandle.assertCurrent('pos');
        } catch {
            return null;
        }
        return {
            expectedOrderId: snapshot.orderId,
            expectedCheckoutAttemptId: snapshot.checkoutAttemptId,
            actorKey: snapshot.presentationHandle.actorKey,
            contextIdentity: snapshot.ecommerceContextIdentity,
            conversionAttemptId: snapshot.ecommerceConversionAttemptId
        };
    };
    const getPaymentModalOwner = () => {
        const snapshot = checkoutSnapshotRef.current;
        if (!snapshot || modal.activeModal !== 'payment' || snapshot.consumed || snapshot.invalidated) return null;
        return {
            expectedOrderId: snapshot.orderId,
            expectedCheckoutAttemptId: snapshot.checkoutAttemptId
        };
    };
    const isCurrentPaymentAttempt = (expectedOwner = null) => {
        const snapshot = checkoutSnapshotRef.current;
        if (!snapshot || snapshot.consumed || snapshot.invalidated || snapshot.localCommitUncertain) return false;
        if (expectedOwner) {
            return modal.activeModal === 'payment'
                && useActiveOrders.getState().currentOrderId === expectedOwner.expectedOrderId
                && ownsCheckoutSnapshot({
                snapshot,
                expectedOrderId: expectedOwner.expectedOrderId,
                expectedCheckoutAttemptId: expectedOwner.expectedCheckoutAttemptId
            });
        }
        return Boolean(paymentSnapshot && snapshot === paymentSnapshot);
    };
    const isCurrentPrescriptionAttempt = () => {
        const snapshot = checkoutSnapshotRef.current;
        const current = modal.activeModal === 'prescription'
            && Boolean(snapshot)
            && snapshot.lockOwnedByCheckout === true
            && snapshot.lockReleased !== true
            && snapshot.consumed !== true
            && snapshot.localCommitUncertain !== true
            && !processInFlightRef.current
            && currentSnapshotIsOwned(snapshot);
        return current;
    };

    return {
        checkoutPresentation: checkoutPresentation && {
            ...checkoutPresentation,
            phase: checkoutPresentation.phase === 'preparing' && modal.activeModal === 'prescription'
                ? 'prescription'
                : checkoutPresentation.phase === 'preparing' && modal.activeModal === 'payment'
                    ? 'confirmation' : checkoutPresentation.phase
        },
        isCurrentPaymentAttempt,
        getPaymentModalOwner,
        getCheckoutModalOwner,
        isCurrentPrescriptionAttempt,
        recoverInterruptedCheckouts,
        checking,
        handleInitiateCheckout: safeInitiateCheckout,
        resumeEcommercePrepayment: safeResumeEcommercePrepayment,
        handleProcessOrder: safeHandleProcessOrder,
        preparePaymentCashSession: safePreparePaymentCashSession,
        handlePaymentModalClose: safePaymentModalClose,
        handleQuickCajaClose: safeQuickCajaClose,
        handleQuickCajaSubmit: safeQuickCajaSubmit
    };
}
