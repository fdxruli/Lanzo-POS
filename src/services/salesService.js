import {
    db,
    loadData,
    saveData,
    STORES,
    queryBatchesByProductIdAndActive,
    queryByIndex,
    executeSaleTransactionSafe,
    executeSplitOpenTableOrderTransactionSafe,
    loadMultipleData,
    productsRepository
} from './database';
import { useStatsStore } from '../store/useStatsStore';
import { useAppStore } from '../store/useAppStore';
import { generateID, roundCurrency, sendWhatsAppMessage } from './utils';
import { calculatePricingDetails } from './pricingLogic';
import Logger from './Logger';
import {
    runCheckoutActorOperation,
    runTrackedActorOperationIfGranted
} from './auth/actorOperationalHandoff';
import { runRefundsActorOperation } from './auth/refundsActorAuthorization';
import { ACTOR_RUNTIME_ERROR_CODES, ActorRuntimeError } from './auth/actorRuntimeController';
import { processSaleCore } from './sales/processSaleCore';
import { splitOpenTableOrderCore } from './sales/splitOrderService';
import { sendReceiptWhatsApp as sendReceiptWhatsAppBase } from './sales/receiptWhatsApp';
import { cancelSaleCore } from './sales/cancelSaleCore';
import { restoreDeletedSaleCore } from './sales/restoreDeletedSaleCore';
import { hasTerminalCancellationEvidence } from './sales/terminalCancellationEvidence';
import { salesCloudShadowService } from './salesCloud/salesCloudShadowService';
import { salesCloudCancellationService } from './salesCloud/salesCloudCancellationService';
import { isCloudCommittedSale } from './salesCloud/salesCloudCancellationMapper';
import { cashRepository } from './cash/cashRepository';
import { captureCashActorContext } from './cash/cashFinancialGate';
import { normalizeSaleRefunds } from './sales/saleRefunds';
import { getLicenseKeyFromDetails } from './sync/syncConstants';

export { updateDailyStats, getFastDashboardStats } from './sales/statsService';

const ECOMMERCE_SALE_READ_FAILED = 'ECOMMERCE_SALE_READ_FAILED';
const ecommerceSalePromises = new Map();

const sendReceiptWhatsApp = (params) => sendReceiptWhatsAppBase({
    ...params,
    loadData,
    STORES,
    sendWhatsAppMessage,
    Logger
});

const _processSaleInternal = async (params) => {
    return processSaleCore(params, {
        loadData,
        saveData,
        STORES,
        queryBatchesByProductIdAndActive,
        queryByIndex,
        executeSaleTransactionSafe,
        loadMultipleData,
        useStatsStore,
        roundCurrency,
        sendReceiptWhatsApp,
        calculatePricingDetails,
        Logger
    });
};

const _splitOpenTableOrderInternal = async (params) => {
    return splitOpenTableOrderCore(params, {
        loadData,
        loadMultipleData,
        STORES,
        executeSplitOpenTableOrderTransactionSafe,
        useStatsStore,
        roundCurrency,
        sendReceiptWhatsApp,
        Logger
    });
};

const getEcommerceCheckoutContext = (params = {}) => {
    const checkout = params?.paymentData?.__ecommerceCheckout;
    return checkout?.origin === 'ecommerce' && checkout?.idempotencyKey
        ? checkout
        : null;
};

const isClosedSale = (sale = {}) => String(sale.status || '').toLowerCase() === 'closed';

const getSaleIdempotencyKey = (sale = {}) => (
    sale?.metadata?.idempotencyKey
    || sale?.metadata?.ecommerceConversionKey
    || sale?.idempotencyKey
    || null
);

const isMatchingEcommerceSale = (sale, checkout) => (
    Boolean(sale)
    && isClosedSale(sale)
    && Boolean(checkout?.idempotencyKey)
    && getSaleIdempotencyKey(sale) === checkout.idempotencyKey
);

const saleReadFailedResult = (error = null) => ({
    success: false,
    errorType: ECOMMERCE_SALE_READ_FAILED,
    code: ECOMMERCE_SALE_READ_FAILED,
    message: 'No se pudo comprobar si este pedido ya fue cobrado.',
    retryable: true,
    preserveEcommerceReservation: true,
    ...(error ? { cause: error } : {})
});

const readExistingEcommerceSale = async (params = {}) => {
    const checkout = getEcommerceCheckoutContext(params);
    if (!checkout) return { success: true, sale: null };

    try {
        if (params.activeOrderId) {
            const deterministicSale = await db.table(STORES.SALES).get(params.activeOrderId);
            if (isMatchingEcommerceSale(deterministicSale, checkout)) {
                return { success: true, sale: deterministicSale };
            }
        }

        const sale = await db.table(STORES.SALES)
            .filter((candidate) => isMatchingEcommerceSale(candidate, checkout))
            .first();
        return { success: true, sale: sale || null };
    } catch (error) {
        Logger.error('No se pudo consultar la idempotencia ecommerce antes de vender:', error);
        return {
            success: false,
            code: ECOMMERCE_SALE_READ_FAILED,
            message: 'No se pudo comprobar si este pedido ya fue cobrado.',
            error
        };
    }
};

const idempotentSaleResult = (sale) => ({
    success: true,
    saleId: sale.id,
    cloudSaleId: sale.cloudSaleId || sale.cloud_sale_id || null,
    timestamp: sale.timestamp,
    folio: sale.folio,
    idempotentReplay: true,
    postEffectsFailed: false,
    pendingSyncRequired: false
});

const normalizeEcommerceStockFailure = (result, checkout) => {
    if (!checkout || result?.success === true) return result;
    if (!['STOCK_WARNING', 'RACE_CONDITION'].includes(result?.errorType)) return result;

    return {
        success: false,
        errorType: 'ECOMMERCE_INVENTORY_CHANGED',
        code: 'ECOMMERCE_INVENTORY_CHANGED',
        message: 'El inventario cambió. Resuélvelo nuevamente.',
        originalErrorType: result.errorType
    };
};

const runProcessSaleWithRetry = async (params, maxRetries = 3) => {
    const ecommerceCheckout = getEcommerceCheckoutContext(params);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (ecommerceCheckout) {
            const initialRead = await readExistingEcommerceSale(params);
            if (initialRead.success === false) return saleReadFailedResult(initialRead.error);
            if (initialRead.sale) return idempotentSaleResult(initialRead.sale);
        }

        const rawResult = await _processSaleInternal(params);

        if (ecommerceCheckout && rawResult?.success !== true) {
            const verificationRead = await readExistingEcommerceSale(params);
            if (verificationRead.success === false) {
                return saleReadFailedResult(verificationRead.error);
            }
            if (verificationRead.sale) {
                return idempotentSaleResult(verificationRead.sale);
            }
        }

        const result = normalizeEcommerceStockFailure(rawResult, ecommerceCheckout);

        if (result.success) return result;

        if (ecommerceCheckout && result.errorType === 'ECOMMERCE_INVENTORY_CHANGED') {
            return result;
        }

        if (result.errorType === 'RACE_CONDITION' && attempt < maxRetries) {
            const delay = 100 * attempt;
            Logger.warn(`[Retry ${attempt}/${maxRetries}] Race condition detectada en inventario. Reintentando en ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
            continue;
        }

        return result;
    }

    Logger.error('Fallo en venta tras multiples intentos de concurrencia.');
    return {
        success: false,
        errorType: 'MAX_RETRIES',
        message: 'El sistema esta muy ocupado. Por favor intenta cobrar de nuevo.'
    };
};

export const processSale = async (params, maxRetries = 3) => (
    runCheckoutActorOperation({
        orderId: params?.activeOrderId || null,
        label: 'sales.processSale',
        recognizeLocalCommit: true,
        recognizeCloudCommit: true,
        operation: async ({ handle }) => {
            Logger.info('Iniciando proceso de venta (Safe Mode)...');
            const actorScopedParams = {
                ...params,
                actorContext: handle,
                paymentData: {
                    ...(params?.paymentData || {}),
                    originActorKey: handle.actorKey,
                    originActorGeneration: handle.generation
                }
            };
            const ecommerceCheckout = getEcommerceCheckoutContext(params);
            if (!ecommerceCheckout) return runProcessSaleWithRetry(actorScopedParams, maxRetries);

            const key = ecommerceCheckout.idempotencyKey;
            if (ecommerceSalePromises.has(key)) return ecommerceSalePromises.get(key);

            const promise = runProcessSaleWithRetry(actorScopedParams, maxRetries);
            ecommerceSalePromises.set(key, promise);
            return promise.finally(() => {
                if (ecommerceSalePromises.get(key) === promise) ecommerceSalePromises.delete(key);
            });
        }
    })
);

const isCommittedSplitResult = (result, parentOrderId) => Boolean(
    result?.success === true && (
        (result.parentOrderId === parentOrderId && Array.isArray(result.childSaleIds) && result.childSaleIds.length > 0)
        || (result.cloudCommitted === true && result.sourceMode === 'cloud_committed')
    )
);

export const splitOpenTableOrder = async (params, maxRetries = 3) => {
    let committedSplitResult = null;
    try {
        return await runTrackedActorOperationIfGranted('sales.splitOpenTableOrder', async ({ handle }) => {
            const confirmationActor = params?.actorContext;
            if (!confirmationActor || typeof confirmationActor.assertCurrent !== 'function') {
                throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
                    reason: 'split_confirmation_actor_context_required'
                });
            }
            confirmationActor.assertCurrent('pos');
            handle.assertCurrent('pos');
            if (confirmationActor.actorKey !== handle.actorKey
                || confirmationActor.sessionId !== handle.sessionId
                || confirmationActor.generation !== handle.generation
                || confirmationActor.deviceRef !== handle.deviceRef
                || confirmationActor.tenant?.opaqueId !== handle.tenant?.opaqueId
                || confirmationActor.tenant?.generation !== handle.tenant?.generation) {
                throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
                    reason: 'split_confirmation_actor_changed'
                });
            }

            Logger.info('Iniciando split bill de mesa (Safe Mode)...');
            const authorizedParams = { ...params, actorContext: handle };

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                handle.assertCurrent('pos');
                const result = await _splitOpenTableOrderInternal(authorizedParams);
                if (isCommittedSplitResult(result, params?.parentOrderId)) committedSplitResult = result;
                handle.assertCurrent('pos');

                if (result.success) {
                    return result;
                }

                if (result.errorType === 'RACE_CONDITION' && attempt < maxRetries) {
                    const delay = 100 * attempt;
                    Logger.warn(`[Retry ${attempt}/${maxRetries}] Race condition detectada en split bill. Reintentando en ${delay}ms...`);
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    continue;
                }

                return result;
            }

            Logger.error('Fallo en split bill tras multiples intentos de concurrencia.');
            return {
                success: false,
                errorType: 'MAX_RETRIES',
                message: 'El sistema esta muy ocupado. Por favor intenta dividir/cobrar de nuevo.'
            };
        }, 'pos');
    } catch (error) {
        if (committedSplitResult && String(error?.code || '').startsWith('ACTOR_')) {
            return committedSplitResult;
        }
        throw error;
    }
};

const findSaleForCancellation = async ({ saleId, timestamp, currentSales = [] }) => {
    const fromMemory = currentSales.find((sale) => (
        (saleId && (sale.id === saleId || sale.cloudSaleId === saleId || sale.cloud_sale_id === saleId)) ||
        (timestamp && sale.timestamp === timestamp)
    ));

    const id = fromMemory?.id || saleId;
    if (!id) return null;
    return (await db.table(STORES.SALES).get(id)) || fromMemory || null;
};

export const cancelSale = async ({
    saleId = null,
    timestamp,
    restoreStock = false,
    currentSales = [],
    dispositionPlan = null,
    reason = '',
    cancelledBy = 'local-user',
    allowWaste = false,
    refunds = [],
    actorHandle = null
}) => runRefundsActorOperation({
    actorHandle,
    label: 'sales.cancel',
    operation: async ({ assertCurrent, handle }) => {
    const saleForCancellation = await findSaleForCancellation({ saleId, timestamp, currentSales });
    assertCurrent();

    if (saleForCancellation && isCloudCommittedSale(saleForCancellation)) {
        try {
            const result = await salesCloudCancellationService.cancelCloudSale({
                sale: saleForCancellation,
                saleId: saleForCancellation.cloudSaleId || saleForCancellation.cloud_sale_id || saleForCancellation.id,
                reason,
                actorHandle: handle
            });
            assertCurrent();

            if (result.success) {
                try {
                    await useStatsStore.getState().rebuildFinancialStats();
                } catch (error) {
                    Logger.warn('La venta cloud se cancelo, pero no se pudieron reconstruir las metricas locales.', error);
                }
            }

            return result;
        } catch (error) {
            return {
                success: false,
                code: error?.code || 'CLOUD_CANCEL_FAILED',
                message: error?.message || 'No se pudo cancelar la venta cloud. No se aplico ningun cambio para evitar descuadres.',
                restoreStock: false,
                warnings: []
            };
        }
    }

    const normalizedRefunds = normalizeSaleRefunds(refunds);
    let mode = null;
    let cashSession = null;
    let cashActorContext = null;
    if (normalizedRefunds.length > 0) {
        mode = cashRepository.getMode();
        if (mode.cloudEnabled) {
            const error = new Error('Las devoluciones de ventas locales se registran solo en caja local Free.');
            error.code = 'LOCAL_REFUND_NOT_SUPPORTED_IN_PRO';
            throw error;
        }
    }
    if (normalizedRefunds.some((refund) => refund.method === 'cash' && Number(refund.amount) > 0)) {
        mode ||= cashRepository.getMode();
        if (handle?.actorKey && mode.actor?.actorKey !== handle.actorKey) {
            const error = new Error('La sesión de caja no pertenece al actor autorizado para cancelar esta venta.');
            error.code = 'CASH_ACTOR_MISMATCH';
            throw error;
        }
        const current = await cashRepository.getCurrentCashSession({ force: true });
        assertCurrent();
        if (
            !current?.success
            || current.readOnly
            || current.stateKnown === false
            || current.financialStatus !== 'OWN_SESSION_OPEN'
            || !current.cashSession?.id
        ) {
            const error = new Error('Abre una caja local de esta estación antes de devolver efectivo.');
            error.code = current?.financialCode || 'CASH_SESSION_REQUIRED';
            throw error;
        }
        cashActorContext = captureCashActorContext();
        cashSession = {
            ...current.cashSession,
            actorKey: current.actor?.actorKey || mode.actor?.actorKey || null,
            cashStationId: current.cashStationId || current.cashSession.cashStationId || null,
            localStationKey: current.localStationKey || current.cashSession.localStationKey || null
        };
    }

    const licenseKey = getLicenseKeyFromDetails(useAppStore.getState().licenseDetails);
    const shadowDependency = await salesCloudShadowService.inspectCancellationDependency(
        saleForCancellation, { licenseKey, actorHandle: handle }
    );
    assertCurrent();
    const result = await cancelSaleCore(
        {
            saleId,
            saleTimestamp: timestamp,
            restoreStock,
            currentSales,
            dispositionPlan,
            reason,
            cancelledBy,
            allowWaste,
            refunds: normalizedRefunds,
            cashSession,
            cashActorContext,
            licenseKey,
            shadowDependency,
            cancellationActor: handle
        },
        {
            STORES,
            db,
            Logger,
            generateId: generateID,
            assertActorCurrent: assertCurrent,
            restoreStockFromCancellation: (items) =>
                productsRepository.restoreStockFromCancellation(items)
        }
    );

    if (result.success) {
        try {
            if (result.restoreStock && result.restoredInventoryValue > 0) {
                await useStatsStore.getState().adjustInventoryValue(result.restoredInventoryValue);
            }
            await useStatsStore.getState().rebuildFinancialStats();
        } catch (error) {
            Logger.warn('La venta se cancelo, pero no se pudieron reconstruir las metricas financieras.', error);
        }
    }

    return result;
    }
});

export const restoreDeletedSale = async (saleId, { actorHandle = null } = {}) => runRefundsActorOperation({
    actorHandle,
    label: 'sales.restoreCancelled',
    operation: async ({ assertCurrent }) => {
    const result = await restoreDeletedSaleCore(
        { saleId },
        {
            db,
            STORES,
            Logger,
            generateId: generateID,
            assertActorCurrent: assertCurrent,
            reapplyStockFromCancellation: (items) =>
                productsRepository.reapplyStockFromCancellation(items)
        }
    );

    if (result.success) {
        try {
            await useStatsStore.getState().rebuildFinancialStats();
        } catch (error) {
            Logger.warn('La venta se restauro, pero no se pudieron reconstruir las metricas.', error);
        }
    }

    return result;
    }
});

export const moveCancelledSaleToTrash = async (saleId, { actorHandle = null } = {}) => runRefundsActorOperation({
    actorHandle,
    label: 'sales.archiveCancelled',
    operation: async ({ assertCurrent }) => {
    try {
        await db.transaction(
            'rw',
            [STORES.SALES, STORES.DELETED_SALES],
            async () => {
                const sale = await db.table(STORES.SALES).get(saleId);
                if (!sale) {
                    const error = new Error('La venta ya no existe en el historial.');
                    error.code = 'NOT_FOUND';
                    throw error;
                }
                if (sale.status !== 'cancelled') {
                    const error = new Error('Solo las ventas canceladas pueden moverse a papelera.');
                    error.code = 'NOT_CANCELLED';
                    throw error;
                }

                if (sale.cloudShadowCancellationEventKey && sale.cloudShadowCancellationStatus !== 'synced') {
                    const error = new Error('La cancelación Shadow aún requiere sincronización.');
                    error.code = 'SHADOW_CANCELLATION_PENDING';
                    throw error;
                }

                const deletedAt = new Date().toISOString();
                await db.table(STORES.DELETED_SALES).put({
                    ...sale,
                    deletedAt,
                    deletedTimestamp: deletedAt,
                    deletedReason: 'Venta cancelada archivada',
                    originalStore: STORES.SALES
                });
                await db.table(STORES.SALES).delete(sale.id);
                assertCurrent();
            }
        );
        return { success: true, code: 'MOVED_TO_TRASH', saleId };
    } catch (error) {
        Logger.error('Error moviendo venta cancelada a papelera:', error);
        return {
            success: false,
            code: error?.code || 'TRASH_FAILED',
            message: error?.message || 'No se pudo mover la venta a papelera.'
        };
    }
    }
});

export const permanentlyDeleteCancelledSales = async (saleIds, { actorHandle = null } = {}) => runRefundsActorOperation({
    actorHandle,
    label: 'sales.permanentlyDeleteCancelled',
    operation: async ({ assertCurrent }) => {
        const normalizedIds = [...new Set((Array.isArray(saleIds) ? saleIds : [saleIds]).filter(Boolean))];
        if (normalizedIds.length === 0) return { success: true, deletedCount: 0 };

        await db.transaction('rw', [STORES.DELETED_SALES], async () => {
            assertCurrent();
            const deletedSales = await db.table(STORES.DELETED_SALES).bulkGet(normalizedIds);
            if (deletedSales.some(hasTerminalCancellationEvidence)) {
                const error = new Error('No se puede eliminar definitivamente una cancelación con movimientos financieros trazables.');
                error.code = 'FINANCIAL_AUDIT_RETENTION';
                throw error;
            }
            await db.table(STORES.DELETED_SALES).bulkDelete(normalizedIds);
            assertCurrent();
        });

        return { success: true, deletedCount: normalizedIds.length };
    }
});

export const salesServiceInternals = Object.freeze({
    ECOMMERCE_SALE_READ_FAILED,
    getEcommerceCheckoutContext,
    getSaleIdempotencyKey,
    isMatchingEcommerceSale,
    saleReadFailedResult,
    readExistingEcommerceSale,
    idempotentSaleResult,
    normalizeEcommerceStockFailure,
    runProcessSaleWithRetry,
    ecommerceSalePromises,
    clearEcommerceSalePromisesForTests: () => ecommerceSalePromises.clear()
});
