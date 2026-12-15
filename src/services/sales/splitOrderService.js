import { generateID } from '../utils';
import { Money } from '../../utils/moneyMath';
import { normalizeStock } from '../db/utils';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { SALE_STATUS } from './financialStats';
import { assertSaleAuthority } from './processSaleCore';
import { FINANCIAL_DATA_AUTHORITY } from '../auth/financialDataAuthority';
import { buildProcessedItemsAndDeductions } from './inventoryFlow';
import { runPostSaleEffects, runPostSaleEffectsForCloudCommittedSale } from './postSaleEffects';
import { salesCloudShadowService } from '../salesCloud/salesCloudShadowService';
import { salesCloudCashierService } from '../salesCloud/salesCloudCashierService';
import { restaurantOrdersRepository } from '../restaurant/restaurantOrdersRepository';
import { preflightCloudRestaurantOrderSplit } from '../restaurant/restaurantSplitCloudPreflight';
import {
    isRestaurantCloudTableSettlementRequired,
    isRestaurantCloudTableTerminal,
    restaurantCloudTableTerminalBlockedResult
} from '../restaurant/restaurantCloudTableGuards';
import { getLicenseKeyFromDetails } from '../sync/syncConstants';
import {
    calculateByItemsTicketFinancials,
    normalizeRestaurantSplitIntent,
    RESTAURANT_SPLIT_INTENTS,
    roundSplitAmountToCents
} from './splitOrderContract';
import {
    normalizeRestaurantSplitPaymentMethod,
    toLegacyRestaurantSplitPaymentMethod
} from './paymentMethodContract';
import { buildRestaurantSplitPaymentPlan } from './restaurantSplitPayments';

const TABLE_ORDER_TYPE = 'table';
const OPEN_STATUS = SALE_STATUS.OPEN;
const DERIVED_SPLIT_ITEM_AMOUNT_FIELDS = new Set([
    'exactTotal',
    'lineSubtotal',
    'lineTotal',
    'line_subtotal',
    'line_total',
    'subtotal',
    'total',
    'discountAmount',
    'discount_amount',
    'discountTotal',
    'discount_total',
    'splitBasePrice',
    'split_base_price',
    'splitRoundingAdjustment',
    'split_rounding_adjustment'
]);

const toFiniteNumber = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizeQuantity = (value) => normalizeStock(toFiniteNumber(value, 0));

const normalizeModifier = (modifier = {}) => ({
    ingredientId: modifier.ingredientId || null,
    name: modifier.name || '',
    quantity: normalizeQuantity(modifier.quantity || 0)
});

const normalizeReservation = (reservation = null) => {
    if (!reservation || reservation.source !== 'table') return null;

    const committedBatches = Array.isArray(reservation.committedBatches)
        ? reservation.committedBatches.map((batch) => ({
            batchId: batch.batchId,
            ingredientId: batch.ingredientId,
            quantity: normalizeQuantity(batch.quantity),
            cost: toFiniteNumber(batch.cost, 0)
        })).sort((left, right) => {
            const leftKey = `${left.batchId}:${left.ingredientId}`;
            const rightKey = `${right.batchId}:${right.ingredientId}`;
            return leftKey.localeCompare(rightKey);
        })
        : [];

    return {
        source: 'table',
        committedQuantity: normalizeQuantity(reservation.committedQuantity || 0),
        committedBatches
    };
};

const normalizeOrderSnapshotItems = (items = []) => (
    (Array.isArray(items) ? items : [])
        .map((item, index) => ({
            lineIndex: index,
            id: item.id || null,
            parentId: item.parentId || null,
            batchId: item.batchId || null,
            saleType: item.saleType || null,
            quantity: normalizeQuantity(item.quantity || 0),
            price: Money.toExactString(item.price || 0),
            notes: item.notes || '',
            selectedModifiers: Array.isArray(item.selectedModifiers)
                ? item.selectedModifiers.map(normalizeModifier).sort((left, right) => {
                    const leftKey = `${left.ingredientId}:${left.name}:${left.quantity}`;
                    const rightKey = `${right.ingredientId}:${right.name}:${right.quantity}`;
                    return leftKey.localeCompare(rightKey);
                })
                : [],
            inventoryReservation: normalizeReservation(item.inventoryReservation)
        }))
);

const buildSnapshotSignature = (items = []) => JSON.stringify(normalizeOrderSnapshotItems(items));

const splitStockByRatio = (totalQuantity, partQuantity, wholeQuantity) => {
    const total = normalizeQuantity(totalQuantity);
    const part = normalizeQuantity(partQuantity);
    const whole = normalizeQuantity(wholeQuantity);

    if (total <= 0 || part <= 0 || whole <= 0) {
        return normalizeQuantity(0);
    }

    const ratioValue = Money.init(total).times(Money.init(part)).div(Money.init(whole));
    return normalizeQuantity(ratioValue.toString());
};

/**
 * Split inventory reservation into N parts based on quantities per ticket.
 * @param {Object} params
 * @param {Object} params.reservation - The parent reservation
 * @param {number[]} params.quantitiesPerTicket - Array of quantities for each ticket
 * @param {number} params.totalQuantity - Total quantity to distribute
 * @returns {Array<Object|null>} Array of reservations (one per ticket), or null if no reservation
 */
const splitInventoryReservationByQuantity = ({ reservation, quantitiesPerTicket, totalQuantity }) => {
    if (!reservation || reservation.source !== 'table') {
        return quantitiesPerTicket.map(() => null);
    }

    const committedQuantity = normalizeQuantity(reservation.committedQuantity || 0);
    const committedBatches = Array.isArray(reservation.committedBatches)
        ? reservation.committedBatches
        : [];

    const total = normalizeQuantity(totalQuantity);

    // Split committedQuantity proportionally
    const splitCommittedQuantities = quantitiesPerTicket.map((qty) =>
        splitStockByRatio(committedQuantity, qty, total)
    );

    // Adjust for rounding errors: ensure sum equals original
    const sumSplit = splitCommittedQuantities.reduce((a, b) => a + b, 0);
    const remainder = normalizeQuantity(committedQuantity - sumSplit);
    if (remainder !== 0 && splitCommittedQuantities.length > 0) {
        // Add remainder to first non-zero ticket
        const firstNonZeroIdx = splitCommittedQuantities.findIndex((q) => q > 0);
        if (firstNonZeroIdx !== -1) {
            splitCommittedQuantities[firstNonZeroIdx] = normalizeQuantity(
                splitCommittedQuantities[firstNonZeroIdx] + remainder
            );
        }
    }

    // Split batches for each ticket
    const splitBatchesPerTicket = quantitiesPerTicket.map(() => []);

    committedBatches.forEach((batchUsage) => {
        const batchTotal = normalizeQuantity(batchUsage.quantity || 0);

        // Split batch across tickets proportionally
        const batchSplits = quantitiesPerTicket.map((qty) =>
            splitStockByRatio(batchTotal, qty, total)
        );

        // Adjust batch remainder
        const sumBatchSplits = batchSplits.reduce((a, b) => a + b, 0);
        const batchRemainder = normalizeQuantity(batchTotal - sumBatchSplits);
        if (batchRemainder !== 0 && batchSplits.length > 0) {
            const firstNonZeroIdx = batchSplits.findIndex((q) => q > 0);
            if (firstNonZeroIdx !== -1) {
                batchSplits[firstNonZeroIdx] = normalizeQuantity(
                    batchSplits[firstNonZeroIdx] + batchRemainder
                );
            }
        }

        // Assign splits to tickets
        batchSplits.forEach((splitQty, ticketIdx) => {
            if (splitQty > 0) {
                splitBatchesPerTicket[ticketIdx].push({
                    batchId: batchUsage.batchId,
                    ingredientId: batchUsage.ingredientId,
                    quantity: splitQty,
                    cost: toFiniteNumber(batchUsage.cost, 0)
                });
            }
        });
    });

    // Build reservation objects for each ticket
    return quantitiesPerTicket.map((_, idx) => ({
        source: 'table',
        committedQuantity: splitCommittedQuantities[idx],
        committedBatches: splitBatchesPerTicket[idx]
    }));
};

const stableHash = (value) => {
    let hash = 2166136261;
    for (const character of String(value || '')) {
        hash ^= character.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
};

const buildStableSplitGroupId = ({ parentOrderId, parentSale, splitIntent, tickets, orderSnapshot }) => (
    `spl_${stableHash(JSON.stringify({
        parentOrderId,
        parentVersion: buildParentSnapshotVersion(parentSale),
        splitIntent,
        tickets: (Array.isArray(tickets) ? tickets : []).map((ticket) => ({
            label: toLabel(ticket?.label),
            lines: Array.isArray(ticket?.lines) ? ticket.lines : [],
            paymentData: ticket?.paymentData || {}
        })),
        orderSnapshot: normalizeOrderSnapshotItems(orderSnapshot || [])
    }))}`
);

const toLabel = (value) => String(value || '').trim();

const getTicketDefinitionByLabel = (tickets = [], label) =>
    (tickets || []).find((ticket) => toLabel(ticket?.label) === toLabel(label)) || null;

/**
 * Build allocation map for N tickets dynamically.
 * @param {Array} tickets - Array of ticket definitions
 * @param {number} itemCount - Number of line items
 * @returns {Map<string, Map<number, number>>} Map of label -> (lineIndex -> quantity)
 */
const buildAllocationMap = (tickets = [], itemCount = 0) => {
    const mapByLabel = new Map();

    (tickets || []).forEach((ticket) => {
        const label = toLabel(ticket?.label);
        if (!label) return;

        const lines = Array.isArray(ticket?.lines) ? ticket.lines : [];
        const ticketMap = new Map();

        lines.forEach((line) => {
            const lineIndex = Number(line?.lineIndex);
            const quantity = normalizeQuantity(line?.quantity);

            if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= itemCount) {
                throw new Error(`Línea inválida para ticket ${label}.`);
            }

            if (quantity < 0) {
                throw new Error(`Cantidad negativa en ticket ${label}, línea ${lineIndex}.`);
            }

            const current = ticketMap.get(lineIndex) || 0;
            ticketMap.set(lineIndex, normalizeQuantity(current + quantity));
        });

        mapByLabel.set(label, ticketMap);
    });

    return mapByLabel;
};

/**
 * Build child items from allocation map for N tickets.
 * @param {Object} params
 * @param {Array} params.parentItems - Parent order items
 * @param {Map} params.allocationMap - Map of label -> (lineIndex -> quantity)
 * @param {Array} params.ticketLabels - Array of ticket labels in order
 * @returns {Map<string, Array>} Map of label -> items array
 */
const buildChildItemsFromAllocation = ({ parentItems, allocationMap, ticketLabels }) => {
    const childItems = new Map();
    const childSourceLineIndices = new Map();

    // Initialize empty arrays for each ticket
    ticketLabels.forEach((label) => {
        childItems.set(label, []);
        childSourceLineIndices.set(label, []);
    });

    parentItems.forEach((item, lineIndex) => {
        const totalQuantity = normalizeQuantity(item.quantity || 0);

        // Collect quantities for each ticket
        const quantitiesPerTicket = ticketLabels.map((label) => {
            const ticketMap = allocationMap.get(label);
            return ticketMap ? normalizeQuantity(ticketMap.get(lineIndex) || 0) : 0;
        });

        const distributed = normalizeQuantity(quantitiesPerTicket.reduce((a, b) => a + b, 0));
        if (distributed !== totalQuantity) {
            throw new Error(`La línea ${lineIndex + 1} no está balanceada. Suma: ${distributed}, Esperado: ${totalQuantity}`);
        }

        const reservation = normalizeReservation(item.inventoryReservation);

        // Split reservation for all tickets
        const splitReservations = reservation
            ? splitInventoryReservationByQuantity({
                reservation,
                quantitiesPerTicket,
                totalQuantity
            })
            : quantitiesPerTicket.map(() => null);

        // Assign items to each ticket
        ticketLabels.forEach((label, idx) => {
            const quantity = quantitiesPerTicket[idx];
            if (quantity > 0) {
                const childItemData = Object.fromEntries(
                    Object.entries(item).filter(([key]) => !DERIVED_SPLIT_ITEM_AMOUNT_FIELDS.has(key))
                );
                const childItem = {
                    ...childItemData,
                    selectedModifiers: Array.isArray(item.selectedModifiers) ? [...item.selectedModifiers] : [],
                    quantity,
                    inventoryReservation: splitReservations[idx]
                };
                childItems.get(label).push(childItem);
                childSourceLineIndices.get(label).push(lineIndex);
            }
        });
    });

    return { childItems, childSourceLineIndices };
};

const centsToMoneyString = (cents) => Money.toExactString(Money.fromCents(cents));

const applySplitLineFinancials = (item, financialLine) => {
    const grossSubtotal = centsToMoneyString(financialLine.grossSubtotalCents);
    const lineTotal = centsToMoneyString(financialLine.lineTotalCents);
    const discountAmount = centsToMoneyString(financialLine.discountCents);
    const discount = financialLine.discount;

    return {
        ...item,
        exactTotal: grossSubtotal,
        lineSubtotal: grossSubtotal,
        line_subtotal: grossSubtotal,
        lineTotal,
        line_total: lineTotal,
        discount: discount || null,
        discountAmount,
        discount_amount: discountAmount,
        discountReason: discount?.reason ?? item.discountReason ?? item.discount_reason ?? null,
        discount_reason: discount?.reason ?? item.discount_reason ?? item.discountReason ?? null,
        discountAppliedAt: discount?.appliedAt ?? item.discountAppliedAt ?? item.discount_applied_at ?? null,
        discount_applied_at: discount?.applied_at ?? item.discount_applied_at ?? item.discountAppliedAt ?? null,
        discountAppliedByRole: discount?.appliedByRole ?? item.discountAppliedByRole ?? item.discount_applied_by_role ?? null,
        discount_applied_by_role: discount?.applied_by_role ?? item.discount_applied_by_role ?? item.discountAppliedByRole ?? null,
        discountAppliedByStaffUserId: discount?.appliedByStaffUserId ?? item.discountAppliedByStaffUserId ?? item.discount_applied_by_staff_user_id ?? null,
        discount_applied_by_staff_user_id: discount?.applied_by_staff_user_id ?? item.discount_applied_by_staff_user_id ?? item.discountAppliedByStaffUserId ?? null,
        discountAppliedByDeviceId: discount?.appliedByDeviceId ?? item.discountAppliedByDeviceId ?? item.discount_applied_by_device_id ?? null,
        discount_applied_by_device_id: discount?.applied_by_device_id ?? item.discount_applied_by_device_id ?? item.discountAppliedByDeviceId ?? null
    };
};

const toMoneySafe = (value, fallback = '0') => {
    try {
        return Money.init(value ?? fallback);
    } catch {
        return Money.init(fallback);
    }
};

const normalizeTicketPayment = async ({
    label,
    paymentData,
    ticketTotalCents,
    customerMap,
    customerDebtAccumulator
}) => {
    const normalizedMethod = normalizeRestaurantSplitPaymentMethod(paymentData?.paymentMethod);
    if (!['cash', 'card', 'transfer', 'credit'].includes(normalizedMethod)) {
        throw new Error(`Método de pago inválido para ticket ${label}.`);
    }

    const ticketTotal = Money.fromCents(ticketTotalCents);
    const parseCents = (value) => {
        if (typeof value !== 'string' && typeof value !== 'number') return null;
        const candidate = String(value).trim().replace(',', '.');
        if (!/^\d+(?:\.\d{1,2})?$/.test(candidate)) return null;
        try { return Money.toCents(candidate); } catch { return null; }
    };
    const defaultPaid = normalizedMethod === 'credit' ? '0' : Money.toExactString(ticketTotal);
    const rawPaidCents = parseCents(paymentData?.amountPaid ?? defaultPaid);
    if (rawPaidCents === null) throw new Error(`El monto de ${label} debe tener máximo dos decimales.`);
    const rawPaid = Money.fromCents(rawPaidCents);

    if (rawPaid.lt(0)) {
        throw new Error(`El monto pagado no puede ser negativo en ticket ${label}.`);
    }

    if (normalizedMethod === 'cash' || normalizedMethod === 'card' || normalizedMethod === 'transfer') {
        if (rawPaid.lt(ticketTotal)) {
            throw new Error(`El pago de ${label} debe cubrir su total.`);
        }
        if (normalizedMethod !== 'cash' && !rawPaid.eq(ticketTotal)) {
            throw new Error(`El pago de ${label} debe coincidir con el total exacto.`);
        }
        const receivedCents = normalizedMethod === 'cash'
            ? parseCents(paymentData?.receivedAmount ?? paymentData?.amountPaid ?? defaultPaid)
            : ticketTotalCents;
        if (receivedCents === null || receivedCents < ticketTotalCents) {
            throw new Error(`El monto recibido de ${label} no cubre su total.`);
        }
        const changeCents = normalizedMethod === 'cash' ? receivedCents - ticketTotalCents : 0;
        const method = normalizedMethod;

        return {
            paymentMethod: toLegacyRestaurantSplitPaymentMethod(method),
            customerId: paymentData?.customerId || null,
            amountPaid: Money.toExactString(ticketTotal),
            saldoPendiente: '0',
            sendReceipt: Boolean(paymentData?.sendReceipt),
            receivedAmount: Money.toExactString(Money.fromCents(receivedCents)),
            changeAmount: Money.toExactString(Money.fromCents(changeCents)),
            paymentReference: typeof paymentData?.paymentReference === 'string' ? paymentData.paymentReference.trim().slice(0, 100) || null : null,
            payments: [{
                method,
                amount: Money.toExactString(ticketTotal),
                received_amount: Money.toExactString(Money.fromCents(receivedCents)),
                change_amount: Money.toExactString(Money.fromCents(changeCents)),
                reference: typeof paymentData?.paymentReference === 'string' ? paymentData.paymentReference.trim().slice(0, 100) || null : null
            }]
        };
    }

    const customerId = paymentData?.customerId;
    if (!customerId) {
        throw new Error(`El ticket ${label} a fiado requiere cliente.`);
    }

    if (rawPaid.gt(ticketTotal)) {
        throw new Error(`El abono del ticket ${label} no puede exceder su total.`);
    }

    const saldoPendiente = Money.subtract(ticketTotal, rawPaid);
    const customer = customerMap.get(customerId);
    if (!customer) {
        throw new Error(`Cliente no encontrado para ticket ${label}.`);
    }

    const creditLimit = toMoneySafe(customer.creditLimit, '0');
    const currentDebt = toMoneySafe(customer.debt, '0');
    const pendingAccum = customerDebtAccumulator.get(customerId) || Money.init(0);
    const projectedDebt = Money.add(Money.add(currentDebt, pendingAccum), saldoPendiente);

    if (creditLimit.eq(0) || projectedDebt.gt(creditLimit)) {
        throw new Error(`El ticket ${label} excede el límite de crédito del cliente.`);
    }

    customerDebtAccumulator.set(customerId, Money.add(pendingAccum, saldoPendiente));

    const initialPaymentMethod = normalizeRestaurantSplitPaymentMethod(paymentData?.initialPaymentMethod || 'cash');
    if (!['cash', 'card', 'transfer'].includes(initialPaymentMethod)) {
        throw new Error(`El método del abono inicial de ${label} no es válido.`);
    }
    const initialPaymentReceivedCents = rawPaid.eq(0)
        ? 0
        : (initialPaymentMethod === 'cash'
            ? parseCents(paymentData?.receivedAmount ?? paymentData?.amountPaid ?? '0')
            : rawPaidCents);
    if (initialPaymentReceivedCents === null || initialPaymentReceivedCents < rawPaidCents
        || (initialPaymentMethod !== 'cash' && initialPaymentReceivedCents !== rawPaidCents)) {
        throw new Error(`El abono inicial de ${label} no coincide con su método.`);
    }
    const initialChangeCents = initialPaymentMethod === 'cash'
        ? initialPaymentReceivedCents - rawPaidCents
        : 0;
    const reference = typeof paymentData?.paymentReference === 'string' ? paymentData.paymentReference.trim().slice(0, 100) || null : null;

    return {
        paymentMethod: 'fiado',
        customerId,
        amountPaid: Money.toExactString(rawPaid),
        saldoPendiente: Money.toExactString(saldoPendiente),
        sendReceipt: Boolean(paymentData?.sendReceipt),
        initialPaymentMethod,
        receivedAmount: Money.toExactString(Money.fromCents(initialPaymentReceivedCents)),
        changeAmount: Money.toExactString(Money.fromCents(initialChangeCents)),
        paymentReference: reference,
        payments: rawPaid.gt(0) ? [{
            method: initialPaymentMethod,
            amount: Money.toExactString(rawPaid),
            received_amount: Money.toExactString(Money.fromCents(initialPaymentReceivedCents)),
            change_amount: Money.toExactString(Money.fromCents(initialChangeCents)),
            reference
        }] : []
    };
};

const ensureValidSplitRequest = ({ parentSale, splitIntent, tickets }) => {
    if (!parentSale) {
        throw new Error('La orden padre no existe.');
    }

    if (parentSale.status !== OPEN_STATUS) {
        throw new Error('La orden padre ya no está abierta.');
    }

    if (parentSale.orderType !== TABLE_ORDER_TYPE) {
        throw new Error('Solo se pueden dividir órdenes de mesa.');
    }

    if (!Array.isArray(tickets) || tickets.length < 2 || tickets.length > 8) {
        throw new Error('Se requieren al menos dos tickets para dividir.');
    }

    // Validate unique labels
    const labels = tickets.map((t) => toLabel(t?.label));
    const uniqueLabels = new Set(labels);
    if (uniqueLabels.size !== labels.length) {
        throw new Error('Los tickets deben tener etiquetas únicas.');
    }

    // Validate each ticket has a label
    if (labels.some((l) => !l)) {
        throw new Error('Todos los tickets deben tener una etiqueta válida.');
    }

    if (splitIntent !== RESTAURANT_SPLIT_INTENTS.BY_ITEMS
        && ![RESTAURANT_SPLIT_INTENTS.EQUAL_PAYMENT, RESTAURANT_SPLIT_INTENTS.CUSTOM_PAYMENT].includes(splitIntent)) {
        throw new Error('La estrategia de división no es válida.');
    }
};

const getRelevantProducts = async ({ parentItems, loadMultipleData, STORES }) => {
    const productIds = Array.from(new Set(
        parentItems
            .map((item) => item?.parentId || item?.id)
            .filter(Boolean)
    ));

    const products = await loadMultipleData(STORES.MENU, productIds);
    return (products || []).filter(Boolean);
};

const buildParentSnapshotVersion = (parentSale) => parentSale?.updatedAt || parentSale?.timestamp || null;

const buildChildSaleRecord = ({
    label,
    parentSale,
    splitGroupId,
    splitIntent,
    ticketTotalCents,
    ticketAdjustmentCents,
    ticketFinancials,
    normalizedPayment,
    processedItems,
    financialContext = null,
    currentIsoTime,
    saleId = null
}) => ({
    id: saleId || generateID('sal'),
    timestamp: currentIsoTime,
    items: processedItems,
    subtotal: centsToMoneyString(ticketFinancials.grossSubtotalCents),
    grossSubtotal: centsToMoneyString(ticketFinancials.grossSubtotalCents),
    subtotalAfterLineDiscounts: centsToMoneyString(ticketFinancials.subtotalAfterLineDiscountsCents),
    lineDiscountTotal: centsToMoneyString(ticketFinancials.lineDiscountCents),
    saleDiscount: ticketFinancials.saleDiscount,
    sale_discount: ticketFinancials.saleDiscount,
    saleDiscountAmount: centsToMoneyString(ticketFinancials.saleDiscountCents),
    discount: centsToMoneyString(ticketFinancials.discountTotalCents),
    discountTotal: centsToMoneyString(ticketFinancials.discountTotalCents),
    discount_total: centsToMoneyString(ticketFinancials.discountTotalCents),
    total: centsToMoneyString(ticketTotalCents),
    customerId: normalizedPayment.customerId,
    paymentMethod: normalizedPayment.paymentMethod,
    abono: normalizedPayment.amountPaid,
    saldoPendiente: normalizedPayment.saldoPendiente,
    payments: Array.isArray(normalizedPayment.payments) ? normalizedPayment.payments : [],
    receivedAmount: normalizedPayment.receivedAmount || normalizedPayment.amountPaid,
    changeAmount: normalizedPayment.changeAmount || '0',
    paymentReference: normalizedPayment.paymentReference || null,
    initialPaymentMethod: normalizedPayment.initialPaymentMethod || null,
    ...(financialContext ? {
        cash_session_id: financialContext.cashSessionId || null,
        cashStationId: financialContext.cashStationId || null,
        localStationKey: financialContext.localStationKey || null,
        cashOriginActorKey: financialContext.actorContext?.actorKey || null,
        cashOriginActorGeneration: financialContext.actorContext?.generation ?? null
    } : {}),
    status: SALE_STATUS.CLOSED,
    orderType: parentSale.orderType || TABLE_ORDER_TYPE,
    tableData: parentSale.tableData || null,
    fulfillmentStatus: 'completed',
    postEffectsCompleted: false,
    splitGroupId,
    splitParentId: parentSale.id,
    splitLabel: label,
    splitIntent,
    roundingAdjustment: centsToMoneyString(ticketAdjustmentCents),
    splitRoundingAdjustment: centsToMoneyString(ticketAdjustmentCents),
    sourceMode: 'shadow',
    syncStatus: 'PENDING',
    metadata: {
        source: 'split_bill_child',
        orderType: parentSale.orderType || TABLE_ORDER_TYPE,
        splitGroupId,
        splitParentId: parentSale.id,
        splitLabel: label,
        splitIntent,
        splitRoundingAdjustment: centsToMoneyString(ticketAdjustmentCents),
        saleDiscount: ticketFinancials.saleDiscount,
        discountTotal: centsToMoneyString(ticketFinancials.discountTotalCents),
        lineDiscountTotal: centsToMoneyString(ticketFinancials.lineDiscountCents),
        subtotalAfterLineDiscounts: centsToMoneyString(ticketFinancials.subtotalAfterLineDiscountsCents)
    }
});

const buildSplitPaymentSummary = ({ splitGroupId, parentOrderId, splitIntent, childDefinitions = [], payers = [], paymentCount = 0, totalChildrenCents, sourceMode = 'shadow/local_applied' }) => {
    const tickets = childDefinitions.map((child) => ({
        label: child.label,
        saleId: child.sale.id,
        paymentMethod: child.paymentData.paymentMethod,
        amountPaid: child.paymentData.amountPaid,
        saldoPendiente: child.paymentData.saldoPendiente,
        customerId: child.paymentData.customerId || null,
        total: child.sale.total
    }));

    const methodSet = new Set(tickets.map((ticket) => ticket.paymentMethod).filter(Boolean));
    const amountPaidTotal = tickets.reduce((acc, ticket) => Money.add(acc, ticket.amountPaid || 0), Money.init(0));
    const balanceDueTotal = tickets.reduce((acc, ticket) => Money.add(acc, ticket.saldoPendiente || 0), Money.init(0));

    return {
        source: 'split_bill',
        splitGroupId,
        parentOrderId,
        splitIntent,
        childSaleIds: childDefinitions.map((child) => child.sale.id),
        tickets,
        payers,
        payerCount: payers.length || childDefinitions.length,
        paymentCount,
        methods: Array.from(methodSet),
        amountPaidTotal: Money.toExactString(amountPaidTotal),
        balanceDueTotal: Money.toExactString(balanceDueTotal),
        total: centsToMoneyString(totalChildrenCents),
        sourceMode
    };
};

export const splitOpenTableOrderCore = async ({
    parentOrderId,
    orderSnapshot,
    splitIntent: rawSplitIntent,
    mode: legacyMode,
    tickets,
    features,
    companyName,
    cloudSpecialFlows = false,
    licenseDetails = null,
    cashSessionId = null,
    cashStationId = null,
    localStationKey = null,
    authoritySnapshot = null,
    actorContext = null
} = {}, {
    loadData,
    loadMultipleData,
    STORES,
    executeSplitOpenTableOrderTransactionSafe,
    useStatsStore,
    roundCurrency,
    sendReceiptWhatsApp,
    Logger,
    restaurantOrdersRepository: restaurantOrdersRepositoryOverride = restaurantOrdersRepository
} = {}) => {
    Logger.time('Service:SplitOpenTableOrder');

    try {
        const splitIntentResolution = normalizeRestaurantSplitIntent({
            splitIntent: rawSplitIntent,
            mode: legacyMode
        });
        if (splitIntentResolution.status !== 'ready') {
            const message = splitIntentResolution.intent === RESTAURANT_SPLIT_INTENTS.EQUAL_PAYMENT
                ? 'La división del total en partes iguales no está disponible para cobro. Usa “Cada quien paga lo suyo”; los productos no se modificarán para igualar importes.'
                : 'La estrategia de división de la cuenta no es válida. Vuelve a abrir la división y asigna los productos a cada ticket.';
            return {
                success: false,
                errorType: splitIntentResolution.code,
                code: splitIntentResolution.code,
                splitIntent: splitIntentResolution.intent,
                message
            };
        }
        const splitIntent = splitIntentResolution.intent;

        if (!parentOrderId) {
            throw new Error('Se requiere la orden padre para dividir.');
        }

        let capturedAuthority = authoritySnapshot;
        try {
            capturedAuthority = capturedAuthority
                || salesCloudCashierService.captureCashierAuthoritySnapshot({ licenseDetails });
            salesCloudCashierService.assertCashierAuthoritySnapshotCurrent({
                snapshot: capturedAuthority,
                actorContext
            });
        } catch (authorityError) {
            return {
                success: false,
                code: authorityError?.code || 'SPLIT_FINANCIAL_AUTHORITY_UNAVAILABLE',
                errorType: authorityError?.code || 'SPLIT_FINANCIAL_AUTHORITY_UNAVAILABLE',
                authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
                message: 'No se pudo acreditar la autoridad financiera de la división. No se realizaron escrituras.'
            };
        }
        if (capturedAuthority?.dataAuthority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
            return {
                success: false,
                code: 'SPLIT_FINANCIAL_AUTHORITY_UNAVAILABLE',
                errorType: 'SPLIT_FINANCIAL_AUTHORITY_UNAVAILABLE',
                authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
                message: 'No se pudo acreditar la autoridad financiera de la división. No se realizaron escrituras.'
            };
        }

        let routeDecision;
        try {
            routeDecision = await salesCloudCashierService.resolveCloudSplitTableSaleRoute({
                tickets,
                authoritySnapshot: capturedAuthority,
                actorContext
            });
            salesCloudCashierService.assertCashierAuthoritySnapshotCurrent({
                snapshot: capturedAuthority,
                actorContext
            });
        } catch (routeError) {
            return {
                success: false,
                code: routeError?.code || 'SPLIT_FINANCIAL_AUTHORITY_CONTEXT_STALE',
                errorType: routeError?.code || 'SPLIT_FINANCIAL_AUTHORITY_CONTEXT_STALE',
                authority: capturedAuthority.dataAuthority,
                message: 'La autoridad financiera cambió durante la verificación. No se realizaron escrituras.'
            };
        }
        if (!routeDecision?.allowed) {
            return {
                success: false,
                code: routeDecision?.reason || 'SPLIT_FINANCIAL_ROUTE_UNAVAILABLE',
                errorType: routeDecision?.reason || 'SPLIT_FINANCIAL_ROUTE_UNAVAILABLE',
                authority: routeDecision?.authority || capturedAuthority.dataAuthority,
                message: capturedAuthority.dataAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD
                    ? 'La división requiere Cloud y no puede completarse con la configuración o conexión actual. No se cobró localmente.'
                    : 'No se pudo acreditar una ruta financiera permitida para la división. No se realizaron escrituras.'
            };
        }
        const splitAuthority = capturedAuthority.dataAuthority;
        const cloudSplitRequired = routeDecision.route === FINANCIAL_DATA_AUTHORITY.CLOUD;
        if ((splitAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD && !cloudSplitRequired)
            || (splitAuthority === FINANCIAL_DATA_AUTHORITY.LOCAL && cloudSplitRequired)) {
            return {
                success: false,
                code: 'SPLIT_FINANCIAL_ROUTE_AUTHORITY_MISMATCH',
                errorType: 'SPLIT_FINANCIAL_ROUTE_AUTHORITY_MISMATCH',
                authority: splitAuthority,
                message: 'La ruta de división no coincide con la autoridad financiera vigente. No se realizaron escrituras.'
            };
        }

        const parentSale = await loadData(STORES.SALES, parentOrderId);
        if (isRestaurantCloudTableTerminal(parentSale)) return restaurantCloudTableTerminalBlockedResult(parentSale);
        if (isRestaurantCloudTableSettlementRequired(parentSale) && !cloudSplitRequired) {
            return {
                success: false,
                errorType: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED',
                code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED',
                message: 'La comanda cloud requiere una caja conectada para validar y liquidar la mesa. No se cobró localmente.'
            };
        }
        ensureValidSplitRequest({ parentSale, splitIntent, tickets });

        const parentItems = (Array.isArray(parentSale.items) ? parentSale.items : [])
            .filter((item) => normalizeQuantity(item?.quantity) > 0);

        if (parentItems.length === 0) {
            throw new Error('La orden padre no contiene productos válidos para dividir.');
        }

        const snapshotSignature = buildSnapshotSignature(orderSnapshot || []);
        const parentSignature = buildSnapshotSignature(parentItems);
        if (snapshotSignature !== parentSignature) {
            return {
                success: false,
                errorType: 'DIRTY_ORDER',
                message: 'La mesa cambió y tiene ajustes sin guardar. Guarda/Envía a Cocina antes de dividir.'
            };
        }

        // Monetary splits keep every original item on one commercial sale.
        // The payer rows below only distribute the amount; they never create
        // fractional products or additional inventory deductions.
        const parentTotalCents = Money.toCents(parentSale.total || 0);
        let paymentPlan = null;
        let executionTickets = tickets;
        if (splitIntent !== RESTAURANT_SPLIT_INTENTS.BY_ITEMS) {
            paymentPlan = buildRestaurantSplitPaymentPlan({ splitIntent, totalCents: parentTotalCents, tickets });
            if (!paymentPlan.valid) {
                const messages = {
                    SPLIT_EQUAL_DISTRIBUTION_INVALID: 'La distribución igualitaria cambió. Revisa los importes y vuelve a confirmar.',
                    SPLIT_CUSTOM_INCOMPLETE: 'Distribuye el total completo antes de cobrar.',
                    SPLIT_CUSTOM_EXCEEDS_TOTAL: 'La suma de los importes supera el total de la cuenta.',
                    SPLIT_MULTIPLE_CREDIT_PAGERS_UNSUPPORTED: 'Solo una persona puede dejar saldo a Fiado en una misma división monetaria.',
                    SPLIT_CREDIT_CUSTOMER_REQUIRED: 'Selecciona un cliente financiero para la persona que dejará saldo a Fiado.'
                };
                return {
                    success: false,
                    errorType: paymentPlan.code,
                    code: paymentPlan.code,
                    splitIntent,
                    message: messages[paymentPlan.code] || 'Los importes y métodos de pago no forman una distribución válida.'
                };
            }
            executionTickets = [{
                label: 'Cuenta',
                lines: parentItems.map((item, lineIndex) => ({ lineIndex, quantity: normalizeQuantity(item.quantity) })),
                paymentData: paymentPlan
            }];
        }

        const ticketLabels = executionTickets.map((t) => toLabel(t.label));

        const allocationMap = buildAllocationMap(executionTickets, parentItems.length);
        const { childItems, childSourceLineIndices } = buildChildItemsFromAllocation({
            parentItems,
            allocationMap,
            ticketLabels
        });

        // Validate each ticket has at least one item
        for (const label of ticketLabels) {
            if (childItems.get(label).length === 0) {
                throw new Error(`El ticket ${label} debe contener al menos un producto.`);
            }
        }

        const allProducts = await getRelevantProducts({ parentItems, loadMultipleData, STORES });

        const parentSaleDiscount = parentSale.saleDiscount
            || parentSale.sale_discount
            || parentSale.metadata?.discount
            || (parentSale.discount && typeof parentSale.discount === 'object' ? parentSale.discount : null);
        const splitFinancials = calculateByItemsTicketFinancials({
            items: parentItems,
            saleDiscount: parentSaleDiscount,
            tickets: ticketLabels.map((label) => ({
                label,
                lines: Array.from(allocationMap.get(label) || new Map(), ([lineIndex, quantity]) => ({ lineIndex, quantity }))
            })),
            parentTotal: parentSale.total
        });
        if (!splitFinancials.valid) {
            return {
                success: false,
                errorType: 'SPLIT_ROUNDING_INVALID',
                code: 'SPLIT_ROUNDING_INVALID',
                splitIntent,
                message: 'La diferencia entre los productos, descuentos y total de la cuenta supera el redondeo permitido. No se alteraron precios ni descuentos; revisa la cuenta antes de cobrar.'
            };
        }
        if (splitFinancials.parentTotalCents !== parentTotalCents) {
            return {
                success: false,
                errorType: 'SPLIT_TOTAL_SNAPSHOT_MISMATCH',
                code: 'SPLIT_TOTAL_SNAPSHOT_MISMATCH',
                splitIntent,
                message: 'El total de la cuenta cambió. Revisa la cuenta antes de volver a cobrar.'
            };
        }
        const ticketFinancialsByLabel = new Map(
            splitFinancials.tickets.map((financials) => [toLabel(financials.label), financials])
        );

        ticketLabels.forEach((label) => {
            const ticketFinancials = ticketFinancialsByLabel.get(label);
            const financialByLineIndex = new Map(ticketFinancials.lines.map((line) => [line.lineIndex, line]));
            const sourceLineIndices = childSourceLineIndices.get(label) || [];
            childItems.set(label, childItems.get(label).map((item, childIndex) => {
                const lineIndex = sourceLineIndices[childIndex];
                const lineFinancials = financialByLineIndex.get(lineIndex);
                if (!lineFinancials) throw new Error(`No se pudo calcular el descuento de la línea ${lineIndex + 1}.`);
                return applySplitLineFinancials(item, lineFinancials);
            }));
        });

        const childDefinitions = [];
        const customerDebtAccumulator = new Map();
        const splitGroupId = buildStableSplitGroupId({
            parentOrderId,
            parentSale,
            splitIntent,
            tickets,
            orderSnapshot
        });
        const currentIsoTime = parentSale.updatedAt || parentSale.timestamp || new Date().toISOString();

        // Precargar todos los clientes que usarán método de pago 'fiado' en paralelo
        const customerIdsToLoad = new Set();
        if (paymentPlan) {
            paymentPlan.payers.filter((payer) => payer.method === 'credit' && payer.customerId)
                .forEach((payer) => customerIdsToLoad.add(payer.customerId));
        } else {
            ticketLabels.forEach((label) => {
                const ticketDefinition = getTicketDefinitionByLabel(executionTickets, label);
                const method = normalizeRestaurantSplitPaymentMethod(ticketDefinition?.paymentData?.paymentMethod);
                const cid = ticketDefinition?.paymentData?.customerId;
                if (method === 'credit' && cid) customerIdsToLoad.add(cid);
            });
        }

        const customerMap = new Map();
        if (customerIdsToLoad.size > 0) {
            const loadedCustomers = await loadMultipleData(STORES.CUSTOMERS, Array.from(customerIdsToLoad));
            loadedCustomers.filter(Boolean).forEach(c => customerMap.set(c.id, c));
        }

        // Process each ticket dynamically
        for (let i = 0; i < ticketLabels.length; i++) {
            const label = ticketLabels[i];
            const ticketDefinition = getTicketDefinitionByLabel(executionTickets, label);
            const ticketItems = childItems.get(label);
            const ticketFinancials = ticketFinancialsByLabel.get(label);
            const ticketAdjustmentCents = ticketFinancials.roundingAdjustmentCents;
            const ticketTotalCents = ticketFinancials.totalCents;

            if (ticketTotalCents < 0) {
                throw new Error(`El total del ticket ${label} no puede ser negativo.`);
            }

            if (ticketAdjustmentCents !== 0 && ticketItems.length > 0) {
                const itemToAdjust = ticketItems.find((item) => (
                    roundSplitAmountToCents(Money.multiply(item.price || 0, item.quantity || 0)) > 0
                ));
                if (!itemToAdjust) {
                    return {
                        success: false,
                        errorType: 'SPLIT_ROUNDING_INVALID',
                        code: 'SPLIT_ROUNDING_INVALID',
                        splitIntent,
                        message: 'No se puede aplicar el redondeo sin modificar el importe comercial de un producto.'
                    };
                }
                itemToAdjust.splitRoundingAdjustment = centsToMoneyString(ticketAdjustmentCents);
            }

            let normalizedPayment;
            if (paymentPlan) {
                const creditPayer = paymentPlan.payers.find((payer) => payer.method === 'credit');
                if (creditPayer) {
                    const customer = customerMap.get(creditPayer.customerId);
                    if (!customer) throw new Error('El cliente financiero seleccionado ya no está disponible.');
                    const creditLimit = toMoneySafe(customer.creditLimit, '0');
                    const currentDebt = toMoneySafe(customer.debt, '0');
                    const projectedDebt = Money.add(currentDebt, paymentPlan.balanceDue);
                    if (creditLimit.eq(0) || projectedDebt.gt(creditLimit)) {
                        throw new Error(`El fiado de ${creditPayer.label} supera el límite de crédito de ${customer.name}.`);
                    }
                }
                normalizedPayment = {
                    paymentMethod: paymentPlan.paymentMethod,
                    customerId: paymentPlan.customerId,
                    amountPaid: paymentPlan.amountPaid,
                    saldoPendiente: paymentPlan.balanceDue,
                    payments: paymentPlan.payments,
                    receivedAmount: Money.toExactString(paymentPlan.payments.reduce(
                        (sum, payment) => Money.add(sum, payment.received_amount || payment.amount),
                        Money.init(0)
                    )),
                    changeAmount: paymentPlan.changeAmount,
                    initialPaymentMethod: creditPayer?.initialPaymentMethod || null,
                    paymentReference: null,
                    sendReceipt: Boolean(ticketDefinition?.paymentData?.sendReceipt),
                    payers: paymentPlan.payers,
                    payerCount: paymentPlan.payerCount
                };
            } else {
                normalizedPayment = await normalizeTicketPayment({
                    label,
                    paymentData: ticketDefinition?.paymentData || {},
                    ticketTotalCents,
                    customerMap,
                    customerDebtAccumulator
                });
            }

            const { processedItems, batchesToDeduct } = buildProcessedItemsAndDeductions({
                itemsToProcess: ticketItems,
                allProducts,
                batchesMap: new Map(),
                roundCurrency
            });

            const saleRecord = buildChildSaleRecord({
                label,
                parentSale,
                splitGroupId,
                splitIntent,
                ticketTotalCents,
                ticketAdjustmentCents,
                ticketFinancials,
                normalizedPayment,
                processedItems,
                financialContext: !cloudSplitRequired && actorContext ? {
                    actorContext,
                    cashSessionId,
                    cashStationId,
                    localStationKey
                } : null,
                currentIsoTime,
                saleId: `sale_split_${stableHash(`${splitGroupId}:${label}`)}`
            });

            childDefinitions.push({
                label,
                sale: saleRecord,
                deductions: batchesToDeduct,
                processedItems,
                paymentData: normalizedPayment
            });
        }

        const totalChildrenCents = childDefinitions.reduce(
            (acc, child) => acc + Money.toCents(child.sale.total || 0),
            0
        );

        if (totalChildrenCents !== parentTotalCents) {
            throw new Error('La suma de tickets no cuadra con el total de la orden padre.');
        }

        const createsNewDebt = childDefinitions.some((child) => Money.init(child.sale.saldoPendiente || 0).gt(0));
        if (!cloudSplitRequired && actorContext) {
            assertSaleAuthority(actorContext, createsNewDebt);
        }

        if (cloudSplitRequired) {
            const cloudPreflight = await preflightCloudRestaurantOrderSplit({
                licenseKey: getLicenseKeyFromDetails(licenseDetails),
                parentOrderId,
                parentSale,
                repository: restaurantOrdersRepositoryOverride
            });
            if (!cloudPreflight.success) return cloudPreflight;
            salesCloudCashierService.assertCashierAuthoritySnapshotCurrent({
                snapshot: capturedAuthority,
                actorContext
            });

            const cloudResult = await salesCloudCashierService.processCloudSplitTableSale({
                parentOrderId,
                parentExpectedVersion: cloudPreflight.parentExpectedVersion,
                splitGroupId,
                splitIntent,
                childDefinitions,
                total: centsToMoneyString(totalChildrenCents),
                licenseDetails,
                cashSessionId,
                cashStationId,
                localStationKey,
                authoritySnapshot: capturedAuthority,
                actorContext
            });

            if (!cloudResult?.success) return cloudResult;

            await Promise.all(childDefinitions.map(async (child, index) => {
                const projectedSale = cloudResult.childSales?.[index] || child.sale;
                try {
                    await runPostSaleEffectsForCloudCommittedSale({
                        sale: projectedSale,
                        processedItems: child.processedItems,
                        paymentData: child.paymentData,
                        total: child.sale.total,
                        companyName,
                        features,
                        loadData,
                        saveData: async () => true,
                        STORES,
                        useStatsStore,
                        roundCurrency,
                        sendReceiptWhatsApp,
                        Logger
                    });
                } catch (postError) {
                    Logger.warn('Post-Sale Effects Failed in Cloud Split Bill (Non-Blocking):', postError);
                }
            }));

            const paymentSummary = buildSplitPaymentSummary({
                splitGroupId,
                parentOrderId,
                splitIntent,
                childDefinitions,
                payers: paymentPlan?.payers || [],
                paymentCount: childDefinitions.reduce((sum, child) => sum + (child.paymentData.payments?.length || 0), 0),
                totalChildrenCents,
                sourceMode: 'cloud_committed'
            });

            return {
                ...cloudResult,
                paymentSummary,
                splitIntent,
                sourceMode: 'cloud_committed',
                cloudCommitted: true
            };
        }

        const transactionPayload = {
            parentOrderId,
            parentExpectedVersion: buildParentSnapshotVersion(parentSale),
            splitGroupId,
            splitIntent,
            childPayloads: childDefinitions.map((child) => ({
                sale: child.sale,
                deductions: child.deductions
            }))
        };
        const assertSplitTransactionAuthorized = () => {
            if (splitAuthority !== FINANCIAL_DATA_AUTHORITY.LOCAL) {
                throw Object.assign(new Error('SPLIT_LOCAL_AUTHORITY_REQUIRED'), {
                    code: 'SPLIT_LOCAL_AUTHORITY_REQUIRED'
                });
            }
            salesCloudCashierService.assertCashierAuthoritySnapshotCurrent({
                snapshot: capturedAuthority,
                actorContext
            });
            if (actorContext) assertSaleAuthority(actorContext, createsNewDebt);
        };
        const transactionOptions = {
            assertAuthorized: assertSplitTransactionAuthorized,
            ...(actorContext ? { subscribeAuthority: actorRuntimeController.subscribe } : {})
        };
        const transactionResult = await executeSplitOpenTableOrderTransactionSafe(
            transactionPayload,
            transactionOptions
        );

        if (!transactionResult.success) {
            const authorityCode = transactionResult.code || transactionResult.error?.code;
            if (String(authorityCode || '').startsWith('ACTOR_')) {
                return {
                    success: false,
                    code: authorityCode,
                    errorType: authorityCode,
                    message: transactionResult.message || transactionResult.error?.message || 'La autoridad del operador cambió antes de confirmar el cobro.'
                };
            }
            if (transactionResult.isConcurrencyError) {
                return {
                    success: false,
                    errorType: 'RACE_CONDITION',
                    message: 'La mesa cambió mientras intentabas dividir/cobrar. Intenta de nuevo.'
                };
            }

            return {
                success: false,
                message: transactionResult?.message || 'No se pudo dividir la cuenta.'
            };
        }

        const postEffectsBySaleId = new Map();

        // Ejecución en paralelo de los efectos post-venta. La venta local ya está segura.
        await Promise.all(childDefinitions.map(async (child) => {
            try {
                await runPostSaleEffects({
                    sale: child.sale,
                    processedItems: child.processedItems,
                    paymentData: child.paymentData,
                    total: child.sale.total,
                    companyName,
                    features,
                    loadData,
                    saveData: async () => true,
                    STORES,
                    useStatsStore,
                    roundCurrency,
                    sendReceiptWhatsApp,
                    Logger
                });
                postEffectsBySaleId.set(child.sale.id, { postEffectsFailed: false, postEffectsError: null });
            } catch (postError) {
                const postEffectsError = {
                    message: postError.message || 'Error desconocido en efectos posteriores',
                    stack: postError.stack || null,
                    timestamp: new Date().toISOString()
                };
                postEffectsBySaleId.set(child.sale.id, { postEffectsFailed: true, postEffectsError });
                Logger.warn('Post-Sale Effects Failed in Split Bill (Non-Blocking):', postEffectsError);
            }
        }));

        const paymentSummary = buildSplitPaymentSummary({
            splitGroupId,
            parentOrderId,
            splitIntent,
            childDefinitions,
            payers: paymentPlan?.payers || [],
            paymentCount: childDefinitions.reduce((sum, child) => sum + (child.paymentData.payments?.length || 0), 0),
            totalChildrenCents
        });

        // REST.SPLIT.1 — Shadow sync post-commit. No bloquea ni revierte el split local.
        childDefinitions.forEach((child) => {
            const postEffects = postEffectsBySaleId.get(child.sale.id) || {};
            salesCloudShadowService.syncSaleShadowAfterLocalCommit(child.sale, {
                reason: 'split_bill_child',
                source: 'split_bill_child',
                splitGroupId,
                splitParentId: parentOrderId,
                splitLabel: child.label,
                paymentData: child.paymentData,
                processedItems: child.processedItems,
                paymentSummary,
                postEffectsFailed: Boolean(postEffects.postEffectsFailed),
                postEffectsError: postEffects.postEffectsError || null
            }).catch((cloudSyncError) => {
                Logger.warn('Sales Cloud Shadow Sync Failed for split child (Non-Blocking):', cloudSyncError);
            });
        });

        return {
            success: true,
            splitGroupId,
            parentOrderId,
            splitIntent,
            childSaleIds: childDefinitions.map((child) => child.sale.id),
            childSales: childDefinitions.map((child) => child.sale),
            total: centsToMoneyString(totalChildrenCents),
            paymentSummary
        };
    } catch (error) {
        Logger.error('SplitOrder Service Error:', error);
        return {
            success: false,
            ...(error?.code ? { code: error.code, errorType: error.code } : {}),
            message: error?.message || 'No se pudo dividir/cobrar la cuenta.'
        };
    } finally {
        Logger.timeEnd('Service:SplitOpenTableOrder');
    }
};
