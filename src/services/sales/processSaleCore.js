import { ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED } from '../ecommerce/ecommercePosErrorCodes';
import { useAppStore } from '../../store/useAppStore';
import { getLicenseKeyFromDetails, isCloudSalesBaseSyncEnabled } from '../sync/syncConstants';
import { restoreAbortedCheckoutCancellation, forgetPrepaymentCheckout } from '../auth/actorOperationalHandoff';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { validateStockBeforeSale } from './stockValidation';
import {
    captureDirectPartialAuthorization,
    getDirectPartialRecipeSnapshot,
    matchesDirectPartialAuthorization
} from './directPartialAuthorization';
import { normalizeAndValidatePricing } from './priceSecurity';
import {
    loadRelevantBatches,
    buildProcessedItemsAndDeductions
} from './inventoryFlow';
import { runPostSaleEffects, runPostSaleEffectsForCloudCommittedSale } from './postSaleEffects';
import { Money } from '../../utils/moneyMath';
import { generateID } from '../utils';
import { attachPharmacyDispensations, pharmacyPrescriptionRequirement } from '../pharmacy/pharmacyDispensation';
import { SALE_STATUS } from './financialStats';
import { evaluator } from '../BackupRiskEvaluator';
import { dispatchTickerInventoryAlert } from '../tickerAlertEvents';
import { salesCloudShadowService } from '../salesCloud/salesCloudShadowService';
import { salesCloudCashierService } from '../salesCloud/salesCloudCashierService';
import { calculateDiscountedTotals } from './discounts';
import { buildSalePaymentSnapshot } from './saleRefunds';
import {
    isRestaurantCloudTableShadow,
    isRestaurantCloudTableTerminal,
    restaurantCloudTableTerminalBlockedResult
} from '../restaurant/restaurantCloudTableGuards';
import { normalizeStableSaleTimestamp } from './stableSaleTimestamp';
import {
    getExplicitSalePaymentRows,
    getExplicitSalePaymentSource,
    normalizeRestaurantSplitPaymentMethod
} from './paymentMethodContract';
import { getPharmacyClassification, isSpecialPharmacyProduct } from '../../utils/pharmacyClassification';
import {
  createFinancialNotificationResult,
  notificationNotRequested
} from '../customerMessaging/index.js';
import { laboratoryRepository } from '../pharmacy/laboratoryRepository';
import { kitchenAuthority, isUnclaimedKitchenDraft } from '../restaurant/kitchenAccess';
import { snapshotSaleItemsWithLaboratory } from './laboratorySaleSnapshot';

const LABORATORY_SNAPSHOT_READ_TIMEOUT_MS = 100;

// Carry only existing kitchen provenance through settlement. Financial source
// is independent of kitchen authority and cannot recreate lost evidence.
const kitchenProvenanceSnapshot = (order = {}) => Object.fromEntries([
    'orderType', 'tableData', 'restaurantOrderId', 'cloudRestaurantOrderId', 'cloudOrderId',
    'restaurantCloudHydrated', 'reservationAuthority', 'restaurantCloudExpectedVersion',
    'cloudRestaurantOrderUpdatedAt', 'cloudRestaurantOrderServerVersion', 'restaurantCloudTerminalState',
    'restaurantCloudTerminalPaymentStatus', 'cloudRestaurantTerminalUpdatedAt', 'cloudRestaurantTerminalServerVersion',
    'restaurantCloudLicenseKey', 'restaurantCloudTenantId', 'restaurantCancellationCleanupPending'
].filter(key => Object.prototype.hasOwnProperty.call(order, key)).map(key => [key, order[key]]));

const readLaboratorySnapshotRows = () => {
    const rowsPromise = laboratoryRepository.list({ includeArchived: true }).catch(() => []);
    let timeoutId;
    const timeoutPromise = new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve([]), LABORATORY_SNAPSHOT_READ_TIMEOUT_MS);
    });
    return Promise.race([rowsPromise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
};

const withFinancialFailure = (result = {}) => ({
    ...result,
    ...createFinancialNotificationResult({
        financialResult: {
            status: 'failed',
            code: result.code || result.errorType || 'SALE_FINANCIAL_FAILED',
            message: result.message || null
        }
    })
});

// A closed local row is the receipt. Reconciliation never executes effects.
const localCommitResult = (sale) => ({
    success: true, saleId: sale.id, timestamp: sale.timestamp, folio: sale.folio,
    ...createFinancialNotificationResult({ financialResult: {
        status: 'success', sourceMode: 'local_committed', saleId: sale.id, cloudCommitted: false
    } })
});
const uncertainLocalCommit = (saleId) => ({
    success: false, saleId, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false,
    financialResult: { status: 'unknown', sourceMode: 'local_uncertain', saleId }
});
const sameLocalCommit = (sale, binding, attemptId) => Boolean(
    binding && sale?.localCommitBinding && sale?.status === SALE_STATUS.CLOSED &&
    sale.localCheckoutAttemptId === attemptId &&
    JSON.stringify(sale.localCommitBinding) === JSON.stringify(binding)
);

const CLOUD_INVENTORY_AUTHORITATIVE_MODES = new Set([
    'cloud_cashier_inventory',
    'cloud_credit_inventory'
]);

const isProtectedEcommerceCheckoutReady = ({
    order,
    isEcommerceSale,
    checkoutAttemptId,
    cloudCashierDecision
} = {}) => !order?.ecommerceCloudAuthorityGeneration || Boolean(
    isEcommerceSale && checkoutAttemptId
    && order.checkoutAttemptId === checkoutAttemptId
    && order.checkoutCloudAuthorityVersion === 1
    && order.ecommercePaymentConfirmedAt
    && order.ecommerceConversionStatus === 'processing_sale'
    && cloudCashierDecision?.useCloud === true
    && CLOUD_INVENTORY_AUTHORITATIVE_MODES.has(cloudCashierDecision.mode)
);

const LOCAL_STATION_KEY_PREFIX = 'local:device:';
const CREDIT_SALES_PERMISSION_DENIED_CODE = 'POS_PERMISSION_DENIED:pos_credit_sales';
const CREDIT_SALES_PERMISSION_DENIED_MESSAGE = 'Tu usuario no tiene autorización para generar saldos pendientes mediante ventas.';

export const assertSaleAuthority = (actorContext, createsNewDebt) => {
    if (!actorContext) return;
    actorContext.assertCurrent('pos');
    if (!createsNewDebt) return;

    try {
        actorContext.assertCurrent('pos_credit_sales');
    } catch (error) {
        if (error?.code === 'ACTOR_PERMISSION_DENIED') {
            throw Object.assign(new Error(CREDIT_SALES_PERMISSION_DENIED_MESSAGE), {
                code: CREDIT_SALES_PERMISSION_DENIED_CODE,
                cause: error
            });
        }
        throw error;
    }
};

const isLocalStationKey = (value) => (
    typeof value === 'string' && value.startsWith(LOCAL_STATION_KEY_PREFIX)
);

const toFiniteNumber = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const toCents = (value) => Math.round((toFiniteNumber(value) + Number.EPSILON) * 100);
const isCreditLikeCheckoutPayment = (method) => ['credit', 'fiado', 'mixed_credit', 'partial_credit'].includes(
    String(method || '').trim().toLowerCase()
);
const hasWalletTender = (paymentData = {}) => {
    const methodOf = (payment) => String(payment?.method || payment?.payment_method || payment?.paymentMethod || '').trim().toLowerCase();
    return methodOf(paymentData) === 'loyalty_wallet'
        || ['payments', 'paymentBreakdown', 'paymentDetails'].some((key) => {
            const value = paymentData[key];
            const rows = Array.isArray(value) ? value : value?.payments;
            return Array.isArray(rows) && rows.some((payment) => methodOf(payment) === 'loyalty_wallet');
        });
};

const getLineId = (item = {}, index = 0) => (
    item.lineId || item.uniqueLineId || item.ecommerceOrderItemId || `${item.parentId || item.id || 'item'}-${index}`
);

const stableSaleTimestampRequiredError = () => {
    const error = new Error('SALE_TIMESTAMP_REQUIRED');
    error.code = 'SALE_TIMESTAMP_REQUIRED';
    return error;
};

const resolveStableSaleTimestamp = async ({
    activeOrderId,
    saleTimestamp = null,
    activeOrderCreatedAt = null,
    createdAt = null,
    loadData,
    STORES,
    fallback,
    Logger,
    persistedSale = undefined
}) => {
    let durableSale = persistedSale;
    if (activeOrderId && STORES?.SALES && typeof loadData === 'function') {
        try {
            durableSale = persistedSale === undefined
                ? await loadData(STORES.SALES, activeOrderId) : persistedSale;
            const durableStatus = String(durableSale?.status || '').trim().toLowerCase();
            if (durableStatus === SALE_STATUS.CLOSED || durableStatus === 'completed') {
                const committedTimestamp = normalizeStableSaleTimestamp(durableSale?.timestamp)
                    || normalizeStableSaleTimestamp(durableSale?.createdAt);
                if (committedTimestamp) return committedTimestamp;
            }
            const checkoutTimestamp = normalizeStableSaleTimestamp(durableSale?.checkoutSaleTimestamp);
            if (checkoutTimestamp) return checkoutTimestamp;
        } catch (error) {
            Logger?.warn('No se pudo leer la marca temporal durable de la orden.', error);
        }
    }

    const explicitTimestamp = [saleTimestamp, ...(!activeOrderId ? [activeOrderCreatedAt, createdAt] : [])]
        .map(normalizeStableSaleTimestamp)
        .find(Boolean);
    if (explicitTimestamp) return explicitTimestamp;

    if (!activeOrderId) {
        const normalizedFallback = normalizeStableSaleTimestamp(fallback);
        if (normalizedFallback) return normalizedFallback;
    }

    throw stableSaleTimestampRequiredError();
};

const deriveLocalPaymentStatus = ({ total, amountPaid, balanceDue, paymentMethod, payments = [] } = {}) => {
    const totalAmount = Money.init(total);
    const paidAmount = Money.init(amountPaid);
    const creditAmount = Money.init(balanceDue);
    const totalCents = Money.toCents(totalAmount);
    const paidCents = Money.toCents(paidAmount);
    const creditCents = Money.toCents(creditAmount);
    const method = normalizeRestaurantSplitPaymentMethod(paymentMethod);
    if (Money.toCents(Money.add(paidAmount, creditAmount)) !== totalCents) return null;

    if (Array.isArray(payments) && payments.length > 0) {
        let paymentTotal = Money.init(0);
        let paidTenderTotal = Money.init(0);
        let hasCredit = false;
        let hasPaidTender = false;
        for (const payment of payments) {
            const paymentMethodCanonical = normalizeRestaurantSplitPaymentMethod(payment?.method);
            let amount;
            try { amount = Money.init(payment?.amount); } catch { return null; }
            if (!paymentMethodCanonical || amount.lte(0)) return null;
            paymentTotal = Money.add(paymentTotal, amount);
            if (paymentMethodCanonical === 'credit') {
                hasCredit = true;
            } else if (['cash', 'card', 'transfer'].includes(paymentMethodCanonical)) {
                hasPaidTender = true;
                paidTenderTotal = Money.add(paidTenderTotal, amount);
            }
            else return null;
        }
        if (Money.toCents(paidTenderTotal) !== paidCents) return null;
        if (hasCredit && Money.toCents(paymentTotal) !== totalCents) return null;
        if (!hasCredit && Money.toCents(paymentTotal) !== paidCents) return null;
        if (!hasCredit && creditCents === 0 && paidCents === totalCents) return 'paid';
        if (hasCredit && !hasPaidTender && paidCents === 0) return 'credit_pending';
        if ((hasCredit || (method === 'credit' && creditCents > 0)) && hasPaidTender) return 'partial';
        return null;
    }

    if (creditCents === 0 && paidCents === totalCents
        && ['cash', 'card', 'transfer'].includes(method)) return 'paid';
    if (creditCents > 0 && method === 'credit') {
        return paidCents > 0 ? 'partial' : 'credit_pending';
    }
    return null;
};

const getEcommerceCheckout = (paymentData = {}) => {
    const checkout = paymentData?.__ecommerceCheckout;
    return checkout?.origin === 'ecommerce' && checkout?.snapshot ? checkout : null;
};

const sanitizePaymentData = (paymentData = {}) => {
    const sanitized = { ...paymentData };
    delete sanitized.__ecommerceCheckout;
    delete sanitized.__financialAuthoritySnapshot;
    return sanitized;
};

const applyAndValidateEcommerceSnapshot = ({ itemsToProcess, checkout, total }) => {
    const snapshot = checkout?.snapshot;
    const snapshotLines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
    if (!snapshot || snapshotLines.length !== itemsToProcess.length) {
        const error = new Error('El snapshot ecommerce no coincide con las líneas de la venta.');
        error.code = 'ECOMMERCE_CHECKOUT_SNAPSHOT_MISMATCH';
        throw error;
    }

    const snapshotByLine = new Map(snapshotLines.map((line) => [String(line.lineId), line]));
    const seen = new Set();

    itemsToProcess.forEach((item, index) => {
        const lineId = String(getLineId(item, index));
        const line = snapshotByLine.get(lineId);
        if (!line || seen.has(lineId)) {
            const error = new Error('Una línea ecommerce cambió antes de registrar la venta.');
            error.code = 'ECOMMERCE_CHECKOUT_SNAPSHOT_MISMATCH';
            throw error;
        }
        seen.add(lineId);

        const productId = String(item.parentId || item.id || '');
        const expectedProductId = String(line.productId || '');
        const quantity = toFiniteNumber(item.quantity, Number.NaN);
        const expectedQuantity = toFiniteNumber(line.quantity, Number.NaN);
        const acceptedPrice = toFiniteNumber(line.unitPriceSnapshot, Number.NaN);
        const itemBatchId = item.batchId || item.inventoryResolution?.batchId || null;
        const expectedBatchId = line.batchId || null;

        if (
            !productId
            || productId !== expectedProductId
            || !Number.isFinite(quantity)
            || !Number.isFinite(expectedQuantity)
            || quantity !== expectedQuantity
            || !Number.isFinite(acceptedPrice)
            || acceptedPrice < 0
            || String(itemBatchId || '') !== String(expectedBatchId || '')
        ) {
            const error = new Error('El pedido ecommerce cambió mientras se elegía el pago.');
            error.code = 'ECOMMERCE_CHECKOUT_SNAPSHOT_MISMATCH';
            throw error;
        }

        const lineTotal = Number((acceptedPrice * expectedQuantity).toFixed(2));
        if (toCents(lineTotal) !== toCents(line.lineTotalSnapshot)) {
            const error = new Error('El total de una línea ecommerce no coincide con el snapshot aceptado.');
            error.code = 'ECOMMERCE_TOTAL_MISMATCH';
            throw error;
        }

        item.price = acceptedPrice;
        item.exactTotal = lineTotal;
        item.lineSubtotal = lineTotal;
        item.lineTotal = lineTotal;
        item.discount = null;
        item.discountAmount = 0;
        item.discount_amount = 0;
        if (expectedBatchId) item.batchId = expectedBatchId;
    });

    const expectedSubtotal = toFiniteNumber(snapshot.expectedSubtotal, Number.NaN);
    const deliveryFee = toFiniteNumber(snapshot.expectedDeliveryFee, Number.NaN);
    const discountTotal = toFiniteNumber(snapshot.expectedDiscountTotal, Number.NaN);
    const taxTotal = toFiniteNumber(snapshot.expectedTaxTotal, Number.NaN);
    const expectedTotal = toFiniteNumber(snapshot.expectedTotal, Number.NaN);
    const lineSubtotal = itemsToProcess.reduce(
        (sum, item) => sum + toFiniteNumber(item.lineSubtotal),
        0
    );
    const composedTotal = expectedSubtotal - discountTotal + deliveryFee + taxTotal;

    if (
        ![expectedSubtotal, deliveryFee, discountTotal, taxTotal, expectedTotal].every(Number.isFinite)
        || [expectedSubtotal, deliveryFee, discountTotal, taxTotal, expectedTotal].some((value) => value < 0)
        || toCents(lineSubtotal) !== toCents(expectedSubtotal)
        || toCents(composedTotal) !== toCents(expectedTotal)
        || toCents(total) !== toCents(expectedTotal)
    ) {
        const error = new Error('El total del pedido cambió y debe revisarse antes de cobrar.');
        error.code = 'ECOMMERCE_TOTAL_MISMATCH';
        throw error;
    }

    return {
        items: itemsToProcess,
        subtotal: expectedSubtotal,
        grossSubtotal: expectedSubtotal,
        lineDiscountTotal: 0,
        subtotalAfterLineDiscounts: expectedSubtotal,
        saleDiscount: null,
        saleDiscountAmount: discountTotal,
        discountTotal,
        deliveryFee,
        taxTotal,
        total: expectedTotal,
        currency: String(snapshot.currency || 'MXN').toUpperCase()
    };
};

export const processSaleCore = async ({
    order,
    paymentData,
    total,
    allProducts,
    features,
    companyName,
    tempPrescriptionData,
    ignoreStock = false,
    partialAuthorization = null,
    activeOrderId,
    checkoutAttemptId = null,
    saleTimestamp = null,
    activeOrderCreatedAt = null,
    createdAt = null,
    actorContext = null
}, {
    loadData,
    loadMultipleData,
    saveData,
    STORES,
    queryBatchesByProductIdAndActive,
    queryByIndex,
    executeSaleTransactionSafe,
    useStatsStore,
    roundCurrency,
    sendReceiptWhatsApp,
    calculatePricingDetails,
    Logger
}) => {
    Logger.time('Service:ProcessSale');
    const businessTimeZone = useAppStore.getState().companyProfile?.timezone
        || useAppStore.getState().companyProfile?.businessTimezone
        || null;
    const localBinding = actorContext ? {
        actorKey: actorContext.actorKey, sessionId: actorContext.sessionId,
        deviceRef: actorContext.deviceRef, tenant: actorContext.tenant
    } : null;

    try {
        const initialAuthoritySnapshot = paymentData?.__financialAuthoritySnapshot
            || salesCloudCashierService.captureCashierAuthoritySnapshot?.()
            || null;
        let persistedOrder;
        if (activeOrderId) {
            persistedOrder = await loadData(STORES.SALES, activeOrderId);
            if (persistedOrder?.ecommerceFinancialReviewGeneration
                || persistedOrder?.ecommerceFinancialReview?.state === 'review_protected'
                || persistedOrder?.ecommerceFinancialReviewFence
                || persistedOrder?.ecommerceFinancialReviewPersistencePending === true) {
                return withFinancialFailure({
                    success: false,
                    code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
                    message: 'El pedido ecommerce conserva una revisión financiera incierta y no puede iniciar otro cobro.'
                });
            }
            if (isRestaurantCloudTableTerminal(persistedOrder)) {
                return withFinancialFailure(restaurantCloudTableTerminalBlockedResult(persistedOrder));
            }
        }
        const attemptId = persistedOrder?.checkoutAttemptId || persistedOrder?.localCheckoutAttemptId || null;
        if (checkoutAttemptId && checkoutAttemptId !== attemptId) {
            return withFinancialFailure({ success: false, code: 'CHECKOUT_ATTEMPT_STALE', message: 'El intento de cobro ya no está vigente.' });
        }
        // A revoked actor may still recover the exact receipt it committed.
        // The durable actor, tenant, device, session and attempt binding must
        // match before this read-only reconciliation can return success.
        if (sameLocalCommit(persistedOrder, localBinding, attemptId)) return localCommitResult(persistedOrder);
        actorContext?.assertCurrent?.('pos');
        if (persistedOrder?.checkoutRecoveryVersion && (checkoutAttemptId !== attemptId || persistedOrder?.isLockedForCheckout !== true)) {
            return withFinancialFailure({ success: false, code: 'CHECKOUT_ATTEMPT_STALE', message: 'El intento de cobro ya no está vigente.' });
        }
        if (persistedOrder?.localCommitBinding && persistedOrder.status === SALE_STATUS.CLOSED) {
            throw new Error('LOCAL_COMMIT_ORIGIN_MISMATCH');
        }
        if (persistedOrder && [SALE_STATUS.CLOSED, SALE_STATUS.CANCELLED].includes(persistedOrder.status)) {
            return withFinancialFailure({
                success: false, code: 'CHECKOUT_SALE_ALREADY_FINAL',
                message: 'La venta ya tiene un estado final. Consulta su comprobante en el historial.'
            });
        }
        actorContext?.assertCurrent?.('pos');
        const itemsToProcess = order.filter(item => item.quantity && item.quantity > 0);
        // Preserve the exact checkout lines before pricing/stock enrichment.
        const restaurantCheckoutOrder = persistedOrder ? {
            ...persistedOrder,
            items: structuredClone(itemsToProcess),
            total,
            ...(paymentData.saleDiscount ? { saleDiscount: structuredClone(paymentData.saleDiscount) } : {})
        } : null;
        if (itemsToProcess.length === 0) throw new Error('El pedido está vacío.');

        const ecommerceCheckout = getEcommerceCheckout(paymentData);
        const isEcommerceSale = Boolean(ecommerceCheckout);
        const protectedCloudEcommerce = Boolean(persistedOrder?.ecommerceCloudAuthorityGeneration);
        const safePaymentData = sanitizePaymentData(paymentData);
        const productMap = new Map(allProducts.map(p => [p.id, p]));
        const special = itemsToProcess.find((item) => {
            const product = productMap.get(item.parentId || item.productId || item.id) || item;
            return isSpecialPharmacyProduct(product);
        });
        if (special) {
            throw new Error('BLOQUEO SANITARIO: Los medicamentos de fracciones I, II y III no pueden venderse por el flujo genérico.');
        }
        const saleDiscount = isEcommerceSale
            ? null
            : (paymentData.saleDiscount || paymentData.discount || null);

        // El formulario no es autoridad. Las restricciones se revalidan con
        // catálogo persistido, y Cloud también las valida al insertar cada línea.
        const pharmacyRequiresRx = Boolean(itemsToProcess.some(item =>
            pharmacyPrescriptionRequirement(productMap.get(item.parentId || item.productId || item.id) || item).required
        ));

        const cloudCashierDecision = await salesCloudCashierService.shouldUseCloudCashierSale({
            paymentData: safePaymentData,
            cart: itemsToProcess,
            expectedAuthoritySnapshot: initialAuthoritySnapshot,
            actorContext
        }).catch((decisionError) => {
            Logger.warn('No se pudo determinar la autoridad de checkout:', decisionError);
            return { useCloud: false, reason: 'decision_error' };
        });
        const requestedWalletTender = hasWalletTender(safePaymentData);

        if (!isProtectedEcommerceCheckoutReady({ order: persistedOrder, isEcommerceSale, checkoutAttemptId,
            cloudCashierDecision })) {
            return withFinancialFailure({ success: false, code: 'ECOMMERCE_CLOUD_CHECKOUT_AUTHORITY_REQUIRED',
                message: 'El pedido exige su cobro Cloud autorizado. No se registró otra venta.' });
        }

        if (cloudCashierDecision?.reason === 'decision_error') {
            return withFinancialFailure({
                success: false,
                code: 'CHECKOUT_AUTHORITY_UNAVAILABLE',
                message: 'No se pudo determinar la autoridad del cobro. Conserva el pedido e inténtalo nuevamente.'
            });
        }

        if (cloudCashierDecision?.authority === 'unavailable'
            || cloudCashierDecision?.blocked === true
            || (cloudCashierDecision?.authority === 'cloud' && cloudCashierDecision?.useCloud !== true)) {
            return withFinancialFailure({
                success: false,
                code: cloudCashierDecision?.authority === 'unavailable'
                    ? 'CHECKOUT_AUTHORITY_UNAVAILABLE'
                    : 'CHECKOUT_CLOUD_AUTHORITY_REQUIRED',
                message: cloudCashierDecision?.authority === 'unavailable'
                    ? 'No se pudo acreditar la autoridad financiera de esta venta. No se registró localmente ni en Cloud.'
                    : 'Esta venta requiere el flujo Cloud autorizado. No se registró localmente ni en Cloud.'
            });
        }

        if (requestedWalletTender && (
            !cloudCashierDecision?.useCloud
            || isEcommerceSale
            || isCreditLikeCheckoutPayment(safePaymentData.paymentMethod)
            || Boolean(persistedOrder?.tableData || persistedOrder?.orderType === 'table')
            || isRestaurantCloudTableShadow(persistedOrder)
        )) {
            return withFinancialFailure({
                success: false,
                code: 'LOYALTY_WALLET_CLOUD_CASHIER_REQUIRED',
                message: 'El monedero requiere un cobro contado normal con autoridad Cloud. No se registró el pago.'
            });
        }

        if (safePaymentData.ordinaryCloudMixed === true
            && (isEcommerceSale || !cloudCashierDecision?.useCloud
                || (cloudCashierDecision.mode !== 'cloud_cashier_inventory'
                    && !(requestedWalletTender && cloudCashierDecision.mode === 'cloud_cashier')))) {
            return withFinancialFailure({
                success: false,
                code: 'MIXED_PAYMENT_CLOUD_AUTHORITY_REQUIRED',
                message: 'El pago mixto requiere una caja Cloud con inventario. El cobro no se registró.'
            });
        }

        if (!cloudCashierDecision?.useCloud
            && (persistedOrder?.checkoutFinancialIntentId || persistedOrder?.checkoutFinancialIdempotencyKey)) {
            return withFinancialFailure({
                success: false, code: 'CHECKOUT_FINANCIAL_PENDING',
                message: 'Verifica el intento Cloud pendiente antes de continuar con este pedido.'
            });
        }

        if (pharmacyRequiresRx && !cloudCashierDecision?.useCloud
            && await salesCloudCashierService.requiresCloudPharmacyAuthority()) {
            return withFinancialFailure({
                success: false,
                code: 'PHARMACY_CLOUD_AUTHORITY_REQUIRED',
                message: 'Para surtir este medicamento, la receta debe validarse en Cloud. Conéctate y reintenta; no se cobró.'
            });
        }

        const cloudRestaurantSettlementRequired = Boolean(
            isRestaurantCloudTableShadow(persistedOrder)
            || persistedOrder?.cloudRestaurantOrderUpdatedAt
            || persistedOrder?.restaurantCloudExpectedVersion
            || persistedOrder?.cloudRestaurantOrderServerVersion
            || persistedOrder?.restaurantOrderId
            || persistedOrder?.cloudRestaurantOrderId
        );
        if (cloudRestaurantSettlementRequired && !cloudCashierDecision?.useCloud) {
            return withFinancialFailure({
                success: false,
                errorType: 'CLOUD_CASHIER_FAILED',
                code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED',
                message: 'La comanda cloud requiere una caja conectada para validar y liquidar la mesa. No se cobró localmente.'
            });
        }

        const isCloudInventorySale = (
            cloudCashierDecision?.useCloud === true &&
            CLOUD_INVENTORY_AUTHORITATIVE_MODES.has(cloudCashierDecision?.mode)
        );

        const medicineIds = itemsToProcess.map(item => item.parentId || item.productId || item.id).filter(id => {
            const classification = getPharmacyClassification(productMap.get(id));
            return classification.recorded && classification.kind === 'medicine';
        });
        if (medicineIds.length && await salesCloudCashierService.requiresCloudPharmacyAuthority()) {
            if (!isCloudInventorySale) {
                return withFinancialFailure({
                    success: false,
                    code: 'PHARMACY_CLOUD_AUTHORITY_REQUIRED',
                    message: 'Conéctate a la caja Nube para verificar las existencias del medicamento. No se cobró.'
                });
            }
            const { assertCloudPharmacyInventoryReconciled } = await import('../inventory/inventoryEntryService');
            await assertCloudPharmacyInventoryReconciled(medicineIds);
        }

        if (isCloudInventorySale) {
            const products = itemsToProcess.map((item) => productMap.get(item.parentId || item.productId || item.id))
                .filter((product) => getPharmacyClassification(product).kind === 'other');
            if (products.length) {
                const { assertNoPendingGeneralPharmacyStock } = await import('../inventory/inventoryEntryService');
                await assertNoPendingGeneralPharmacyStock(products);
            }
        }

        const directPartialContext = {
            order: itemsToProcess,
            total,
            paymentData: safePaymentData,
            saleId: activeOrderId,
            attemptId,
            actorContext,
            recipeSnapshot: Object.fromEntries(
                Array.from(new Set(itemsToProcess.map((item) => item.parentId || item.id).filter(Boolean)))
                    .map((productId) => [productId, getDirectPartialRecipeSnapshot(productMap.get(productId))])
            )
        };
        const isDirectSale = Boolean(activeOrderId && attemptId && actorContext
            && !persistedOrder?.tableData && persistedOrder?.orderType !== 'table'
            && !persistedOrder?.isSaved && !cloudRestaurantSettlementRequired
            && !itemsToProcess.some((item) => item?.inventoryReservation?.source === 'table'));
        const directPartialApproved = ignoreStock === true
            && isDirectSale
            && matchesDirectPartialAuthorization(partialAuthorization, directPartialContext);
        if (ignoreStock && !directPartialApproved) {
            return withFinancialFailure({
                success: false, code: 'DIRECT_PARTIAL_APPROVAL_INVALID',
                message: 'La autorización de faltantes ya no corresponde a esta venta, sesión o carrito. Vuelve a revisar el inventario.'
            });
        }
        if (directPartialApproved && !cloudCashierDecision?.useCloud
            && await salesCloudCashierService.requiresCloudInventoryAuthority()) {
            return withFinancialFailure({
                success: false, code: 'DIRECT_PARTIAL_CLOUD_REQUIRED',
                message: 'Este negocio requiere inventario cloud para autorizar faltantes. Conecta la caja y vuelve a intentarlo; no se cobró localmente.'
            });
        }
        if (directPartialApproved && cloudCashierDecision?.useCloud && !isCloudInventorySale) {
            return withFinancialFailure({
                success: false, code: 'DIRECT_PARTIAL_CLOUD_INVENTORY_REQUIRED',
                message: 'Este cobro requiere inventario autoritativo cloud. No se cobró ni se descontó stock local.'
            });
        }

        if (requestedWalletTender && directPartialApproved) {
            return withFinancialFailure({
                success: false,
                code: 'LOYALTY_WALLET_PARTIAL_INVENTORY_UNSUPPORTED',
                message: 'El monedero no se puede combinar con ventas con faltantes de inventario. No se cobró.'
            });
        }

        // Cloud normal checkout remains authoritative on Supabase; the local
        // snapshot is advisory only for detecting a known recipe shortage.
        const needsLocalStockCheck = !isCloudInventorySale || (
            !ignoreStock && isDirectSale && itemsToProcess.some((item) =>
                Array.isArray(productMap.get(item.parentId || item.id)?.recipe)
                && productMap.get(item.parentId || item.id).recipe.length > 0
            )
        );
        if (needsLocalStockCheck) {
            const stockValidation = await validateStockBeforeSale({
                itemsToProcess, productMap, features, ignoreStock: false,
                loadData, loadMultipleData, queryBatchesByProductIdAndActive, STORES,
                businessTimeZone
            });
            if (!stockValidation.ok) {
                if (stockValidation.response.errorType === 'STOCK_WARNING'
                    && isDirectSale && stockValidation.response.eligibleForPartial
                    && !directPartialApproved) {
                    return withFinancialFailure({
                        ...stockValidation.response,
                        partialAuthorizationProposal: captureDirectPartialAuthorization(
                            directPartialContext, stockValidation.response.missingData
                        )
                    });
                }
                if (!directPartialApproved || stockValidation.response.errorType !== 'STOCK_WARNING') {
                    // If cloud has a healthy authoritative path but local
                    // reference data is unknown, do not mis-sell as partial.
                    if (isCloudInventorySale && !ignoreStock
                        && stockValidation.response.errorType === 'INVENTORY_UNKNOWN') {
                        Logger.warn('Cloud inventory local snapshot incomplete; server remains strict.');
                    } else {
                        return withFinancialFailure(stockValidation.response);
                    }
                }
            }
        }

        if (directPartialApproved && !isDirectSale) {
            throw new Error('DIRECT_PARTIAL_TABLE_FORBIDDEN');
        }

        if (!isEcommerceSale) {
            await normalizeAndValidatePricing({
                itemsToProcess,
                total,
                saleDiscount,
                // Local/Free trusts the refreshed local catalog status. Cloud
                // checks availability in its PostgreSQL writer, not a possibly
                // stale local directory snapshot.
                validateProductAvailability: !cloudCashierDecision?.useCloud,
                loadData,
                queryBatchesByProductIdAndActive,
                STORES,
                calculatePricingDetails,
                Logger
            });
        }

        let totalNum;
        let financialTotals;
        try {
            financialTotals = isEcommerceSale
                ? applyAndValidateEcommerceSnapshot({ itemsToProcess, checkout: ecommerceCheckout, total })
                : calculateDiscountedTotals(itemsToProcess, saleDiscount);
            totalNum = Money.init(financialTotals.total);
            const totalFrontendNum = Money.init(total);

            if (totalFrontendNum.lt(0) || totalNum.lt(0)) {
                throw new Error('El total de la venta no puede ser negativo.');
            }

            if (Money.toCents(totalFrontendNum) !== Money.toCents(totalNum)) {
                throw new Error(`El total final no cuadra con los descuentos aplicados. Total esperado: $${Money.toNumber(totalNum).toFixed(2)}.`);
            }
        } catch (e) {
            if (e?.code) throw e;
            throw new Error(e.message || 'Error al auditar el total financiero de la venta.');
        }

        let abonoSeguro, saldoSeguro;
        try {
            abonoSeguro = Money.init(safePaymentData.amountPaid || 0);
            saldoSeguro = Money.init(safePaymentData.saldoPendiente || 0);

            if (abonoSeguro.gt(totalNum)) {
                abonoSeguro = totalNum;
            }

            if (abonoSeguro.lt(0) || saldoSeguro.lt(0)) {
                throw new Error('Los valores financieros no pueden ser negativos.');
            }

            if (Money.toCents(Money.add(abonoSeguro, saldoSeguro)) !== Money.toCents(totalNum)) {
                throw new Error(`Inconsistencia financiera: El abono y el saldo no cuadran con el total exacto de la venta ($${Number(totalNum).toFixed(2)}).`);
            }
            saldoSeguro = Money.sub(totalNum, abonoSeguro);
            if (saldoSeguro.lt(0)) saldoSeguro = Money.init(0);
        } catch (e) {
            throw new Error(`Datos de pago corruptos: ${e.message}`);
        }

        const createsNewDebt = saldoSeguro.gt(0);
        assertSaleAuthority(actorContext, createsNewDebt);

        if (createsNewDebt && actorContext?.actorType === 'staff' && cloudCashierDecision?.useCloud !== true) {
            return withFinancialFailure({
                success: false,
                code: 'CREDIT_SALE_CLOUD_REQUIRED',
                message: 'Las ventas que generan saldo pendiente para Staff requieren autorización cloud en línea. No se registró la venta.'
            });
        }

        const laboratorySnapshotRowsPromise = readLaboratorySnapshotRows();
        const batchesMap = await loadRelevantBatches({
            itemsToProcess,
            allProducts,
            queryBatchesByProductIdAndActive,
            queryByIndex,
            STORES,
            enforceExpiryStrict: !isCloudInventorySale,
            allowDirectPartial: directPartialApproved,
            businessTimeZone
        });

        const { processedItems: stockProcessedItems, batchesToDeduct } = buildProcessedItemsAndDeductions({
            itemsToProcess,
            allProducts,
            batchesMap,
            roundCurrency,
            enforceExpiryStrict: !isCloudInventorySale,
            allowDirectPartial: directPartialApproved,
            businessTimeZone
        });
        const laboratorySnapshotRows = await laboratorySnapshotRowsPromise;
        const saleItemsWithLaboratorySnapshots = snapshotSaleItemsWithLaboratory(
            stockProcessedItems,
            productMap,
            laboratorySnapshotRows
        );
        const processedItems = attachPharmacyDispensations(
            saleItemsWithLaboratorySnapshots, productMap, tempPrescriptionData
        );

        const stableSaleTimestamp = await resolveStableSaleTimestamp({
            activeOrderId,
            saleTimestamp,
            activeOrderCreatedAt,
            createdAt,
            loadData,
            STORES,
            fallback: new Date().toISOString(),
            Logger,
            persistedSale: persistedOrder
        });
        const discountTotal = Money.toExactString(financialTotals.discountTotal);
        const subtotal = Money.toExactString(financialTotals.subtotal);
        const saleDiscountAudit = financialTotals.saleDiscount || null;
        const ecommerceMetadata = isEcommerceSale ? {
            origin: 'ecommerce',
            ecommerceOrderId: ecommerceCheckout.ecommerceOrderId,
            ecommerceOrderCode: ecommerceCheckout.ecommerceOrderCode || null,
            ecommerceConversionKey: ecommerceCheckout.idempotencyKey,
            idempotencyKey: ecommerceCheckout.idempotencyKey,
            ecommerceAcceptedSubtotal: Money.toExactString(financialTotals.subtotal),
            ecommerceAcceptedDeliveryFee: Money.toExactString(financialTotals.deliveryFee || 0),
            ecommerceAcceptedDiscountTotal: Money.toExactString(financialTotals.discountTotal || 0),
            ecommerceAcceptedTaxTotal: Money.toExactString(financialTotals.taxTotal || 0),
            ecommerceCurrency: financialTotals.currency || 'MXN'
        } : {};
        const suppliedCashStationId = safePaymentData.cashStationId
            || safePaymentData.cash_station_id
            || null;
        const suppliedLocalStationKey = safePaymentData.localStationKey
            || safePaymentData.local_station_key
            || null;
        const localStationKey = isLocalStationKey(suppliedLocalStationKey)
            ? suppliedLocalStationKey
            : (isLocalStationKey(suppliedCashStationId) ? suppliedCashStationId : null);
        const cashStationId = isLocalStationKey(suppliedCashStationId)
            ? null
            : suppliedCashStationId;
        const saleId = activeOrderId || generateID('sal');
        const localPaymentSnapshot = cloudCashierDecision?.useCloud ? null : buildSalePaymentSnapshot({
            paymentData: safePaymentData,
            paymentMethod: safePaymentData.paymentMethod,
            total: Money.toExactString(totalNum),
            initialPaid: Money.toExactString(abonoSeguro),
            saleId
        });
        if (!cloudCashierDecision?.useCloud) {
            const explicitSource = getExplicitSalePaymentSource(safePaymentData);
            const explicitRows = getExplicitSalePaymentRows(safePaymentData);
            if (explicitSource !== null && explicitRows?.length !== explicitSource.length) {
                const error = new Error('Una o más partidas del pago son inválidas. No se registró la venta.');
                error.code = 'INVALID_PAYMENT_BREAKDOWN';
                throw error;
            }
        }
        const localPaymentStatus = deriveLocalPaymentStatus({
            total: totalNum,
            amountPaid: abonoSeguro,
            balanceDue: saldoSeguro,
            paymentMethod: safePaymentData.paymentMethod,
            payments: localPaymentSnapshot || []
        });
        const legacyFullyPaidCreditWithoutTender = !localPaymentSnapshot?.length
            && normalizeRestaurantSplitPaymentMethod(safePaymentData.paymentMethod) === 'credit'
            && Money.toCents(abonoSeguro) === Money.toCents(totalNum)
            && Money.toCents(saldoSeguro) === 0;
        if (!cloudCashierDecision?.useCloud && !localPaymentStatus && !legacyFullyPaidCreditWithoutTender) {
            const error = new Error('Los pagos registrados no cuadran con el total y el saldo pendiente. No se registró la venta.');
            error.code = 'PAYMENT_BREAKDOWN_MISMATCH';
            throw error;
        }
        const localTenderTotals = (localPaymentSnapshot || []).reduce((totals, payment) => {
            if (normalizeRestaurantSplitPaymentMethod(payment.method) === 'credit') return totals;
            return {
                received: Money.add(totals.received, payment.received_amount ?? payment.amount ?? 0),
                change: Money.add(totals.change, payment.change_amount ?? 0)
            };
        }, { received: Money.init(0), change: Money.init(0) });

        const newLocalKitchenSale = features.hasKDS && !isEcommerceSale &&
            isUnclaimedKitchenDraft(persistedOrder) &&
            kitchenAuthority(useAppStore.getState().companyProfile?.business_type, useAppStore.getState().licenseDetails) === 'local';
        const sale = {
            ...(!isEcommerceSale ? kitchenProvenanceSnapshot(persistedOrder || {}) : {}),
            id: saleId,
            timestamp: stableSaleTimestamp,
            salesChannel: isEcommerceSale ? 'ecommerce' : 'local',
            ecommerceOrderId: isEcommerceSale ? ecommerceCheckout.ecommerceOrderId : null,
            ecommerceOrderCode: isEcommerceSale ? ecommerceCheckout.ecommerceOrderCode || null : null,
            items: processedItems,
            subtotal,
            discount: discountTotal,
            discountTotal,
            discount_total: discountTotal,
            saleDiscount: saleDiscountAudit,
            total: Money.toExactString(totalNum),
            customerId: safePaymentData.customerId,
            paymentMethod: safePaymentData.paymentMethod,
            ...(cloudCashierDecision?.useCloud ? {} : {
                initialPaymentMethod: safePaymentData.initialPaymentMethod
                    || safePaymentData.abonoPaymentMethod
                    || safePaymentData.creditPaymentMethod
                    || safePaymentData.partialPaymentMethod
                    || null,
                payments: localPaymentSnapshot,
                receivedAmount: legacyFullyPaidCreditWithoutTender ? null : Money.toExactString(localTenderTotals.received),
                changeAmount: legacyFullyPaidCreditWithoutTender ? null : Money.toExactString(localTenderTotals.change),
                ...(localPaymentStatus ? { paymentStatus: localPaymentStatus } : {})
            }),
            cash_session_id: safePaymentData.cashSessionId || safePaymentData.cash_session_id || null,
            cashStationId,
            localStationKey,
            cashOriginActorKey: actorContext?.actorKey || safePaymentData.originActorKey || null,
            cashOriginActorGeneration: actorContext?.generation ?? safePaymentData.originActorGeneration ?? null,
            abono: Money.toExactString(abonoSeguro),
            saldoPendiente: Money.toExactString(saldoSeguro),
            dueDate: safePaymentData.dueDate ? new Date(safePaymentData.dueDate).toISOString() : null,
            creditStatus: safePaymentData.paymentMethod === 'fiado' ? 'VIGENTE' : null,
            status: SALE_STATUS.CLOSED,
            fulfillmentStatus: isEcommerceSale ? 'completed' : persistedOrder?.fulfillmentStatus || (newLocalKitchenSale ? 'pending' : 'completed'),
            ...(!isEcommerceSale && persistedOrder?.kitchenOrigin ? { kitchenOrigin: persistedOrder.kitchenOrigin }
                : newLocalKitchenSale ? { kitchenOrigin: 'local' } : {}),
            ...(!isEcommerceSale && persistedOrder?.kitchenDispatch ? { kitchenDispatch: persistedOrder.kitchenDispatch } : {}),
            prescriptionDetails: tempPrescriptionData || null,
            metadata: {
                ...(!isEcommerceSale && persistedOrder?.metadata?.restaurantCloudHydration
                    ? { restaurantCloudHydration: persistedOrder.metadata.restaurantCloudHydration } : {}),
                discount: saleDiscountAudit,
                discountTotal,
                lineDiscountTotal: Money.toExactString(financialTotals.lineDiscountTotal),
                subtotalAfterLineDiscounts: Money.toExactString(financialTotals.subtotalAfterLineDiscounts),
                discountScope: saleDiscountAudit ? 'sale' : null,
                ...ecommerceMetadata,
                ...(directPartialApproved ? { directPartialInventoryAuthorization: {
                    version: 1,
                    saleId: activeOrderId,
                    attemptId,
                    actorKey: actorContext.actorKey,
                    tenant: actorContext.tenant?.opaqueId || null,
                    maxMissing: partialAuthorization.maxMissing,
                    recipeSnapshot: partialAuthorization.recipeSnapshot,
                    approvedItems: partialAuthorization.approvedItems,
                    mode: 'direct_recipe_v1'
                } } : {})
            },
            postEffectsCompleted: false,
            syncStatus: 'PENDING'
        };

        if (cloudCashierDecision?.useCloud) {
            let cloudResult;

            try {
                await salesCloudCashierService.assertCashierOperationContextCurrent?.({
                    snapshot: cloudCashierDecision.authoritySnapshot,
                    deviceId: cloudCashierDecision.deviceId,
                    actorContext
                });
                actorContext?.assertCurrent?.('pos');
                cloudResult = await salesCloudCashierService.processCloudCashierSale({
                    sale,
                    processedItems,
                    paymentData: { ...safePaymentData, saleDiscount: saleDiscountAudit },
                    total: Money.toExactString(totalNum),
                    restaurantOrder: restaurantCheckoutOrder,
                    ...(persistedOrder?.checkoutRecoveryVersion === 1 || protectedCloudEcommerce ? { checkoutBinding: { orderId: activeOrderId, attemptId: checkoutAttemptId } } : {}),
                    productCatalog: allProducts,
                    batchCatalog: batchesMap,
                    authoritySnapshot: cloudCashierDecision.authoritySnapshot,
                    expectedDeviceId: cloudCashierDecision.deviceId
                });
            } catch (cloudCashierError) {
                Logger.warn('Cloud cashier failed before local commit:', cloudCashierError);

                if (cloudCashierError.isFinancialOperationAmbiguous) return {
                    success: false, saleId: sale.id, code: 'CLOUD_COMMIT_UNCERTAIN', retryable: false,
                    financialIntentId: cloudCashierError.financialIntentId,
                    financialIdempotencyKey: cloudCashierError.financialIdempotencyKey,
                    financialResult: { status: 'unknown', sourceMode: 'cloud_uncertain', saleId: sale.id }
                };
                return withFinancialFailure({
                    success: false,
                    errorType: 'CLOUD_CASHIER_FAILED',
                    code: cloudCashierError.code || null,
                    cloudErrorCode: cloudCashierError.code || null,
                    message: cloudCashierError.message || 'No se pudo confirmar la venta cloud. No se cobró localmente para evitar duplicados.'
                });
            }

            const cloudSale = cloudResult.localSale || sale;
            let authorityCurrent = true;
            try { actorContext?.assertCurrent?.('pos'); } catch { authorityCurrent = false; }
            let financialAuthorityCurrent = true;
            try {
                await salesCloudCashierService.assertCashierOperationContextCurrent?.({
                    snapshot: cloudCashierDecision.authoritySnapshot,
                    deviceId: cloudCashierDecision.deviceId,
                    actorContext
                });
            } catch { financialAuthorityCurrent = false; }
            if (cloudResult.projectionDeferred || !authorityCurrent || !financialAuthorityCurrent) return {
                success: false, saleId: sale.id, code: 'CLOUD_COMMIT_UNCERTAIN', retryable: false,
                cloudCommitted: true,
                cloudSaleId: cloudResult.response?.sale?.id || null,
                financialIntentId: cloudResult.financialIntentId,
                financialIdempotencyKey: cloudResult.idempotencyKey || null,
                projectionPending: Boolean(cloudResult.projectionDeferred),
                actorAuthorityPending: !authorityCurrent,
                financialAuthorityPending: !financialAuthorityCurrent,
                restaurantSettlement: cloudResult.restaurantSettlement || null,
                atomicRestaurantSettlement: cloudResult.atomicRestaurantSettlement === true,
                financialResult: {
                    status: 'unknown', saleId: sale.id, sourceMode: 'cloud_uncertain', cloudCommitted: true
                }
            };

            let postEffectsFailed = false;
            let postEffectsError = null;
            let notificationResult = notificationNotRequested();
            const loyaltyResult = cloudResult.response?.loyalty || null;

            try {
                const postEffectsResult = await runPostSaleEffectsForCloudCommittedSale({
                    sale: cloudSale,
                    processedItems,
                    paymentData: safePaymentData,
                    total: Money.toExactString(totalNum),
                    companyName,
                    features,
                    loyaltyResult,
                    loadData,
                    saveData,
                    STORES,
                    useStatsStore,
                    roundCurrency,
                    sendReceiptWhatsApp,
                    Logger
                });
                notificationResult = postEffectsResult?.notificationResult || notificationResult;
            } catch (postError) {
                postEffectsFailed = true;
                postEffectsError = {
                    message: postError.message || 'Error desconocido en efectos posteriores',
                    stack: postError.stack || null,
                    timestamp: new Date().toISOString()
                };

                Logger.warn('Post-Sale Effects Failed after cloud cashier commit:', postEffectsError);
            }

            evaluator.ping();

            const financialResult = {
                status: 'success',
                saleId: cloudSale.id,
                cloudSaleId: cloudResult.response?.sale?.id || null,
                loyalty: loyaltyResult,
                timestamp: cloudSale.timestamp,
                folio: cloudSale.folio,
                sourceMode: 'cloud_committed',
                cloudCommitted: true,
                restaurantSettlement: cloudResult.restaurantSettlement || cloudResult.response?.restaurant_settlement || null,
                atomicRestaurantSettlement: cloudResult.atomicRestaurantSettlement === true
            };

            return {
                success: true,
                saleId: cloudSale.id,
                cloudSaleId: cloudResult.response?.sale?.id || null,
                timestamp: cloudSale.timestamp,
                folio: cloudSale.folio,
                posFolio: cloudSale.posFolio || cloudSale.pos_folio || cloudResult.response?.sale?.pos_folio || cloudResult.response?.sale?.posFolio || null,
                sourceMode: 'cloud_committed',
                effectsStatus: cloudSale.effectsStatus || cloudResult.response?.sale?.effects_status || 'payment_recorded',
                inventoryEffectStatus: cloudSale.inventoryEffectStatus || cloudResult.response?.sale?.inventory_effect_status || 'not_applied',
                creditEffectStatus: cloudSale.creditEffectStatus || cloudResult.response?.sale?.credit_effect_status || 'not_applied',
                cloudCommitted: true,
                restaurantSettlement: cloudResult.restaurantSettlement || cloudResult.response?.restaurant_settlement || null,
                atomicRestaurantSettlement: cloudResult.atomicRestaurantSettlement === true,
                postEffectsFailed,
                postEffectsError: postEffectsFailed ? postEffectsError : null,
                pendingSyncRequired: false,
                inventoryChangesTracked: null,
                ...createFinancialNotificationResult({ financialResult, notificationResult })
            };
        }

        actorContext?.assertCurrent?.('pos');
        if (localBinding && !activeOrderId) throw new Error('LOCAL_CHECKOUT_ID_REQUIRED');
        if (localBinding) {
            sale.isLockedForCheckout = false;
            sale.localCommitBinding = localBinding;
            sale.localCheckoutAttemptId = attemptId;
            // The sale replaces the open order in SALES. Keep the identity
            // required by receipt reconciliation after a lost response.
            sale.checkoutAttemptId = attemptId;
            sale.checkoutActorKey = localBinding.actorKey;
        }
        const restoreCancellationIfAborted = persisted => {
            if (localBinding && persisted?.status === SALE_STATUS.OPEN && persisted.isLockedForCheckout === true &&
                persisted.checkoutAttemptId === attemptId && persisted.checkoutActorKey === localBinding.actorKey) {
                restoreAbortedCheckoutCancellation({ orderId: sale.id, checkoutAttemptId: attemptId, handle: actorContext });
            }
        };
        const shadowLicense = useAppStore.getState().licenseDetails;
        const shadowLicenseKey = getLicenseKeyFromDetails(shadowLicense);
        if (shadowLicenseKey && isCloudSalesBaseSyncEnabled(shadowLicense)) {
            sale.cloudSalesSyncStatus = 'pending';
            sale.cloudShadowMessageContractVersion = localBinding && actorContext?.deviceRef ? 2 : 1;
            if (sale.cloudShadowMessageContractVersion === 2) {
                sale.sourceMode = 'shadow';
            }
            sale.cloudShadowOriginDeviceRef = actorContext?.deviceRef || null;
            sale.cloudShadowIdempotencyKey = `sales.shadow_upsert:${sale.id}:${actorContext?.deviceRef || 'device'}`;
        }
        let transactionResult;
        forgetPrepaymentCheckout(sale.id, attemptId);
        try {
            salesCloudCashierService.assertCashierAuthoritySnapshotCurrent?.({
                snapshot: cloudCashierDecision.authoritySnapshot,
                actorContext
            });
            actorContext?.assertCurrent?.('pos');
            transactionResult = actorContext
                ? await executeSaleTransactionSafe(sale, batchesToDeduct, {
                    assertAuthorized: () => {
                        salesCloudCashierService.assertCashierAuthoritySnapshotCurrent?.({
                            snapshot: cloudCashierDecision.authoritySnapshot,
                            actorContext
                        });
                        assertSaleAuthority(actorContext, createsNewDebt);
                    },
                    subscribeAuthority: actorRuntimeController.subscribe,
                    shadowLicenseKey
                })
                : await executeSaleTransactionSafe(sale, batchesToDeduct);
        } catch (error) {
            // Lost responses must be resolved by the existing sale ID, never
            // by issuing a second financial transaction.
            let persisted;
            try { persisted = await loadData(STORES.SALES, sale.id); }
            catch { return uncertainLocalCommit(sale.id); }
            if (sameLocalCommit(persisted, localBinding, attemptId)) {
                try {
                    const shadowMessage = await salesCloudShadowService.persistShadowMessageForCommittedLocalSale(persisted);
                    if (!shadowMessage?.success && !shadowMessage?.skipped) {
                        Logger.warn('[SalesCloud/Shadow] Mensaje de un commit local confirmado pendiente de recuperación:', shadowMessage?.reason || 'unknown');
                    }
                } catch (shadowError) {
                    Logger.warn('[SalesCloud/Shadow] No se pudo conservar el mensaje tras recuperar el commit local:', shadowError?.code || shadowError?.message);
                }
                return localCommitResult(persisted);
            }
            restoreCancellationIfAborted(persisted);
            throw error;
        }
        if (!transactionResult.success && localBinding) {
            let persisted;
            try { persisted = await loadData(STORES.SALES, sale.id); }
            catch { return uncertainLocalCommit(sale.id); }
            if (sameLocalCommit(persisted, localBinding, attemptId)) {
                try {
                    const shadowMessage = await salesCloudShadowService.persistShadowMessageForCommittedLocalSale(persisted);
                    if (!shadowMessage?.success && !shadowMessage?.skipped) {
                        Logger.warn('[SalesCloud/Shadow] Mensaje de un commit local confirmado pendiente de recuperación:', shadowMessage?.reason || 'unknown');
                    }
                } catch (shadowError) {
                    Logger.warn('[SalesCloud/Shadow] No se pudo conservar el mensaje tras recuperar el commit local:', shadowError?.code || shadowError?.message);
                }
                return localCommitResult(persisted);
            }
            restoreCancellationIfAborted(persisted);
        }
        if (transactionResult.success && actorContext) {
            try { actorContext.assertCurrent('pos'); }
            catch { return localCommitResult(sale); }
        }

        if (!transactionResult.success) {
            if (transactionResult.isConcurrencyError) {
                return withFinancialFailure({ success: false, errorType: 'RACE_CONDITION', message: 'El stock cambió mientras cobrabas. Intenta de nuevo.' });
            }

            const errorMessage = transactionResult.error?.message
                || transactionResult.message
                || 'Falló la transacción de venta sin un mensaje de error específico.';

            return withFinancialFailure({ success: false, message: errorMessage });
        }

        dispatchTickerInventoryAlert(transactionResult.criticalStockProductIds || []);

        let postEffectsFailed = false;
        let postEffectsError = null;
        let inventoryChanges = null;
        let notificationResult = notificationNotRequested();

        try {
            const postEffectsResult = await runPostSaleEffects({
                sale,
                processedItems,
                paymentData: safePaymentData,
                total: Money.toExactString(totalNum),
                companyName,
                features,
                loadData,
                saveData,
                STORES,
                useStatsStore,
                roundCurrency,
                sendReceiptWhatsApp
            });
            notificationResult = postEffectsResult?.notificationResult || notificationResult;
        } catch (postError) {
            postEffectsFailed = true;
            postEffectsError = {
                message: postError.message || 'Error desconocido en efectos posteriores',
                stack: postError.stack || null,
                timestamp: new Date().toISOString()
            };

            Logger.warn('Post-Sale Effects Failed (Non-Blocking):', postEffectsError);

            inventoryChanges = {
                saleId: sale.id,
                timestamp: sale.timestamp,
                items: processedItems.map(item => ({
                    productId: item.parentId || item.id,
                    lineId: item.lineId || null,
                    quantity: item.quantity,
                    batchId: item.batchId,
                    priceAtSale: item.price,
                    costAtSale: item.cost
                })),
                totalValue: sale.total,
                reason: 'POST_SALE_EFFECTS_FAILED'
            };

            Logger.info(
                'Cambios de inventario registrados como PENDIENTES para prevenir sobrescrituras',
                { saleId: sale.id, itemsAffected: processedItems.length }
            );
        }

        if (sale.cloudShadowMessageContractVersion) salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale, {
            processedItems,
            paymentData: safePaymentData,
            postEffectsFailed,
            postEffectsError
        }).catch((cloudSyncError) => {
            Logger.warn('Sales Cloud Shadow Sync Failed (Non-Blocking):', cloudSyncError);
        });

        evaluator.ping();

        const financialResult = {
            status: 'success',
            saleId: sale.id,
            timestamp: sale.timestamp,
            folio: sale.folio,
            sourceMode: 'local_committed',
            cloudCommitted: false
        };

        return {
            success: true,
            saleId: sale.id,
            timestamp: sale.timestamp,
            folio: sale.folio,
            postEffectsFailed,
            postEffectsError: postEffectsFailed ? postEffectsError : null,
            pendingSyncRequired: postEffectsFailed,
            inventoryChangesTracked: postEffectsFailed ? inventoryChanges : null,
            ...createFinancialNotificationResult({ financialResult, notificationResult })
        };
    } catch (error) {
        Logger.error('Service Error:', error);
        return withFinancialFailure({ success: false, code: error?.code || null, message: error.message });
    } finally {
        Logger.timeEnd('Service:ProcessSale');
    }
};

export const processSaleCoreInternals = Object.freeze({
    getEcommerceCheckout,
    sanitizePaymentData,
    isProtectedEcommerceCheckoutReady,
    applyAndValidateEcommerceSnapshot,
    getLineId,
    toCents,
    resolveStableSaleTimestamp,
    normalizeStableSaleTimestamp
});
