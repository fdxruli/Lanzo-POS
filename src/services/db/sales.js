import { ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED } from '../ecommerce/ecommercePosErrorCodes';
import { isCustomerVisible } from '../customers/customerMapper';
import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { isPharmacyCloudAuthorityRequired, POS_SYNC_STORES } from '../sync/syncConstants';
import { buildShadowSaleRecord } from '../salesCloud/salesShadowEvents';
import { db, STORES } from './dexie';
import { attachPharmacyDispensations, pharmacyPrescriptionRequirement, validateLocalPharmacyDispensations } from '../pharmacy/pharmacyDispensation';
import {
    handleDexieError,
    DatabaseError,
    DB_ERROR_CODES,
    normalizeStock,
    getAvailableStock,
    getCommittedStock,
    getLowStockAlertStatus
} from './utils';
import { generateID } from '../utils';
import { normalizeCustomerDebtCents } from './customerDebtIndex';
import { Money } from '../../utils/moneyMath';
import { SALE_STATUS } from '../sales/financialStats';
import { getExplicitSalePaymentRows, isRestaurantSplitCashPayment } from '../sales/paymentMethodContract';
import Logger from '../Logger';
import { getOperationalStockSnapshot } from '../inventoryStock';
import { isBatchExpiredForSale } from '../../utils/dateUtils';
import { getIngredientDefaultUnit } from '../../utils/ingredientConfiguration';
import { getDirectPartialRecipeSnapshot } from '../sales/directPartialAuthorization';
import { kitchenAuthority, kitchenContextKey, isUnclaimedKitchenDraft } from '../restaurant/kitchenAccess';

const LOCAL_STATION_KEY_PREFIX = 'local:device:';
const isLocalStationKey = (value) => (
    typeof value === 'string' && value.trim().startsWith(LOCAL_STATION_KEY_PREFIX)
);
const isCanonicalCashStation = (value) => {
    const normalized = String(value || '').trim();
    return Boolean(normalized && !isLocalStationKey(normalized));
};
const areCashStationsEquivalent = (left, right) => {
    const normalizedLeft = String(left || '').trim();
    const normalizedRight = String(right || '').trim();
    return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
};

const getRealProductId = (item) => item?.parentId || item?.id;
const isCommittedSaleItem = (item) => item?.inventoryReservation?.source === 'table';
const hasBatchDeductions = (item) => Array.isArray(item?.batchesUsed) && item.batchesUsed.length > 0;
const saleHasCashComponent = (sale = {}) => {
    const paymentMethod = String(sale.paymentMethod || '').trim().toLowerCase();
    const explicitPayments = getExplicitSalePaymentRows(sale);
    if (explicitPayments !== null) {
        return explicitPayments.some((payment) => (
            isRestaurantSplitCashPayment(payment)
            && Money.init(payment?.amount ?? payment?.total ?? 0).gt(0)
        ));
    }

    return (
        ['efectivo', 'cash'].includes(paymentMethod) ||
        (
            paymentMethod === 'fiado' &&
            Money.init(sale.abono || 0).gt(0)
        )
    );
};

const buildNonBatchSalesMap = (saleItems = []) => {
    const summary = new Map();
    const add = (productId, quantity, committed = false) => {
        const totalSold = normalizeStock(quantity);
        if (!productId || totalSold <= 0) return;
        const current = summary.get(productId) || { totalSold: 0, committedSold: 0 };
        current.totalSold = normalizeStock(current.totalSold + totalSold);
        if (committed) current.committedSold = normalizeStock(current.committedSold + totalSold);
        summary.set(productId, current);
    };

    for (const item of saleItems || []) {
        // The sale line is a dish; its components, not its parent, own stock.
        // A present (even empty) array is an explicit inventory allocation.
        if (Array.isArray(item.nonBatchIngredientsUsed)) {
            for (const usage of item.nonBatchIngredientsUsed) {
                add(usage.ingredientId || usage.productId, usage.quantity, usage.fromCommittedStock === true);
            }
            continue;
        }
        if (hasBatchDeductions(item)) continue;
        const productId = getRealProductId(item);
        const totalSold = normalizeStock(item?.stockDeducted ?? item?.quantity ?? 0);
        add(productId, totalSold, isCommittedSaleItem(item));
    }
    return summary;
};

const buildInventoryError = (message) => {
    const error = new Error(message);
    error.isInventoryError = true;
    return error;
};

const buildConcurrencyError = (message) => {
    const error = new Error(message);
    error.isConcurrencyError = true;
    return error;
};

const getSaleCashActorKey = (sale = {}) => (
    sale.cashOriginActorKey
    || sale.originActorKey
    || sale.metadata?.cashOriginActorKey
    || sale.metadata?.originActorKey
    || null
);

const getSaleCashStationId = (sale = {}) => [
    sale.cashStationId,
    sale.cash_station_id,
    sale.metadata?.cashStationId,
    sale.metadata?.cash_station_id
].find((value) => isCanonicalCashStation(value)) || null;

const getSaleLocalStationKey = (sale = {}) => [
    sale.localStationKey,
    sale.local_station_key,
    sale.cashStationId,
    sale.cash_station_id,
    sale.metadata?.localStationKey,
    sale.metadata?.local_station_key,
    sale.metadata?.cashStationId,
    sale.metadata?.cash_station_id
].find((value) => isLocalStationKey(value)) || null;

const getCashSessionActorKey = (session = {}) => session.actorKey || session.actor_key || null;
const getCashSessionStationId = (session = {}) => [
    session.cashStationId,
    session.cash_station_id,
    session.metadata?.cashStationId,
    session.metadata?.cash_station_id
].find((value) => isCanonicalCashStation(value)) || null;
const getCashSessionLocalStationKey = (session = {}) => [
    session.localStationKey,
    session.local_station_key,
    session.cashStationId,
    session.cash_station_id,
    session.metadata?.localStationKey,
    session.metadata?.local_station_key,
    session.metadata?.cashStationId,
    session.metadata?.cash_station_id
].find((value) => isLocalStationKey(value)) || null;

const hasCashStationIdentity = (session = {}) => Boolean(
    getCashSessionStationId(session) || getCashSessionLocalStationKey(session)
);

const cashStationMatches = ({
    session,
    cashStationId = null,
    localStationKey = null
} = {}) => {
    if (cashStationId) return areCashStationsEquivalent(getCashSessionStationId(session), cashStationId);
    if (localStationKey) return areCashStationsEquivalent(getCashSessionLocalStationKey(session), localStationKey);
    return false;
};

const buildCashBindingError = (code, message) => new DatabaseError(
    DB_ERROR_CODES.VALIDATION_ERROR,
    `${code}: ${message}`
);

const collectAffectedProductIds = (sale, deductions = []) => {
    const affectedProductIds = new Set();

    (deductions || []).forEach(({ productId }) => {
        if (productId) affectedProductIds.add(productId);
    });

    if (Array.isArray(sale?.items)) {
        sale.items.forEach((item) => {
            const productId = getRealProductId(item);
            if (productId) affectedProductIds.add(productId);
            for (const usage of item?.nonBatchIngredientsUsed || []) {
                const ingredientId = usage.ingredientId || usage.productId;
                if (ingredientId) affectedProductIds.add(ingredientId);
            }
            for (const requirement of item?.directPartialRequirements || []) {
                if (requirement.ingredientId) affectedProductIds.add(requirement.ingredientId);
            }
        });
    }

    return affectedProductIds;
};

const loadBatchesCacheByProduct = async (affectedProductIds, tableBatches) => {
    const batchesCacheMap = new Map();

    await Promise.all(
        Array.from(affectedProductIds).map(async (productId) => {
            const productBatches = await tableBatches
                .where('productId')
                .equals(productId)
                .toArray();

            batchesCacheMap.set(productId, productBatches);
        })
    );

    return batchesCacheMap;
};

const applyBatchDeductions = async ({ deductions = [], batchesCacheMap, tableBatches, tableMenu }) => {
    for (const deduction of deductions || []) {
        const quantity = normalizeStock(deduction?.quantity);
        if (quantity <= 0) continue;

        const productBatches = batchesCacheMap.get(deduction.productId) || [];
        let batch = productBatches.find((candidate) => candidate.id === deduction.batchId);

        if (!batch) {
            batch = await tableBatches.get(deduction.batchId);
        }

        if (!batch) {
            throw buildInventoryError(
                `CRITICAL_BATCH_NOT_FOUND: El lote ${deduction.batchId} no existe.`
            );
        }

        const product = await tableMenu.get(deduction.productId);
        if (batch.productId !== deduction.productId || batch.isActive === false
            || batch.status === 'inactive' || isBatchExpiredForSale(batch, product)) {
            throw buildInventoryError('BATCH_UNAVAILABLE:' + batch.id);
        }

        if (normalizeStock(batch.stock) < quantity) {
            throw buildInventoryError(
                `STOCK_INSUFFICIENT: Lote ${batch.sku || deduction.batchId} tiene ${batch.stock}, se requiere ${quantity}.`
            );
        }

        if (deduction.fromCommittedStock) {
            const committedStock = getCommittedStock(batch);
            if (committedStock < quantity) {
                throw buildInventoryError(
                    `CRITICAL_COMMITTED_UNDERFLOW: Lote ${batch.sku || deduction.batchId} tiene ${committedStock} comprometido, ` +
                    `se intentan convertir ${quantity}.`
                );
            }
        } else if (getAvailableStock(batch) < quantity) {
            throw buildInventoryError(
                `STOCK_INSUFFICIENT: Lote ${batch.sku || deduction.batchId} solo tiene ${getAvailableStock(batch)} disponible, ` +
                `se requieren ${quantity}.`
            );
        }

        const updatedBatch = {
            ...batch,
            stock: normalizeStock(batch.stock - quantity),
            committedStock: deduction.fromCommittedStock
                ? normalizeStock(getCommittedStock(batch) - quantity)
                : getCommittedStock(batch),
            isActive: normalizeStock(batch.stock - quantity) > 0
        };

        const batchIndex = productBatches.findIndex((candidate) => candidate.id === deduction.batchId);
        if (batchIndex >= 0) {
            productBatches[batchIndex] = updatedBatch;
        }

        await tableBatches.put(updatedBatch);
    }
};

const recordInventoryDeltas = async ({
    affectedProductIds,
    batchesCacheMap,
    saleItems,
    tableMenu,
    tableInventoryEvents,  // Nueva tabla de eventos
    saleId,               // Para idempotencia
    timestamp = new Date().toISOString()
}) => {
    const nonBatchSalesMap = buildNonBatchSalesMap(saleItems);
    const productIdsArray = Array.from(affectedProductIds);
    const products = await tableMenu.bulkGet(productIdsArray);

    const productsToUpdate = [];      // Proyecciones (para UI offline)
    const deltaEvents = [];            // Deltas inmutables (source of truth)
    const criticalStockProductIds = [];

    for (let i = 0; i < products.length; i++) {
        const product = products[i];
        if (!product || product.trackStock === false) continue;

        const productId = productIdsArray[i];
        const previousStock = normalizeStock(product.stock || 0);
        let newStock = previousStock;
        let newCommittedStock = getCommittedStock(product);
        let delta = 0;

        // ─ Cálculo de stock final (igual que antes)
        if (product.batchManagement?.enabled) {
            const productBatches = batchesCacheMap.get(productId) || [];
            newStock = normalizeStock(
                productBatches
                    .filter((batch) => batch?.isActive && normalizeStock(batch.stock) > 0)
                    .reduce((sum, batch) => sum + normalizeStock(batch.stock), 0)
            );
            newCommittedStock = normalizeStock(
                productBatches.reduce((sum, batch) => sum + getCommittedStock(batch), 0)
            );
        } else {
            const nonBatchSale = nonBatchSalesMap.get(productId);
            if (!nonBatchSale || nonBatchSale.totalSold <= 0) continue;

            const retailSold = normalizeStock(nonBatchSale.totalSold - nonBatchSale.committedSold);
            if (retailSold > 0 && getAvailableStock(product) < retailSold) {
                throw buildInventoryError(
                    `STOCK_INSUFFICIENT: Producto ${product.name} solo tiene ${getAvailableStock(product)} disponible`
                );
            }

            if (nonBatchSale.committedSold > 0 && getCommittedStock(product) < nonBatchSale.committedSold) {
                throw buildInventoryError(
                    `CRITICAL_COMMITTED_UNDERFLOW: Producto ${product.name} tiene ${getCommittedStock(product)} comprometido`
                );
            }

            newStock = normalizeStock(previousStock - nonBatchSale.totalSold);
            if (newStock < 0) {
                throw buildInventoryError(
                    `STOCK_INSUFFICIENT: Producto ${product.name}`
                );
            }
        }

        // ─ CÁLCULO DEL DELTA (negativos en ventas)
        delta = newStock - previousStock;

        // ─ 1. ACTUALIZAR PROYECCIÓN LOCAL (para UI offline)
        // Documentar claramente que esto es una proyección, no source of truth
        const updatedProduct = {
            ...product,
            stock: newStock,
            committedStock: product.batchManagement?.enabled
                ? newCommittedStock
                : normalizeStock(
                    getCommittedStock(product)
                    - (nonBatchSalesMap.get(productId)?.committedSold || 0)
                ),
            updatedAt: timestamp,
            // META: Documentar que esto es una proyección recalculada desde inventory_events
            _projectsFrom: 'inventory_events'
        };

        productsToUpdate.push(updatedProduct);
        if (
            getLowStockAlertStatus(product) !== 1
            && getLowStockAlertStatus(updatedProduct) === 1
        ) {
            criticalStockProductIds.push(productId);
        }

        // ─ 2. REGISTRAR DELTA INMUTABLE (si hay cambio)
        if (delta !== 0) {
            deltaEvents.push({
                id: generateID('evt'),
                type: 'INVENTORY_DEDUCTION',
                productId: productId,
                delta: delta,                      // Negativo = salida de stock
                saleId: saleId,                   // Para idempotencia y trazabilidad
                previousStock: previousStock,      // Contexto de auditoría
                newStock: newStock,                // Contexto de auditoría
                timestamp: timestamp,
                batchManagementEnabled: product.batchManagement?.enabled || false
            });
        }
    }

    // ─ ESCRITURA ATÓMICA (ambas tablas o nada)
    if (productsToUpdate.length > 0) {
        await tableMenu.bulkPut(productsToUpdate);
    }

    if (deltaEvents.length > 0) {
        // Validar idempotencia: no duplicar eventos del mismo saleId
        const existingEventsByProductIdForSale = await tableInventoryEvents
            .where('[saleId+productId]')
            .anyOf(deltaEvents.map(e => [saleId, e.productId]))
            .toArray();

        if (existingEventsByProductIdForSale.length > 0) {
            // Retomar después de reconexión: eventos ya registrados, skip
            Logger.warn(`⚠️ Eventos de inventario ya registrados para venta ${saleId}, skipping`);
            return criticalStockProductIds;
        }

        await tableInventoryEvents.bulkAdd(deltaEvents);
    }

    return criticalStockProductIds;
};

const applyCustomerCreditCharge = async ({ sale, tables }) => {
    const saldoSafe = Money.init(sale.saldoPendiente);

    if (sale.paymentMethod !== 'fiado' || !sale.customerId || saldoSafe.lte(0)) {
        return;
    }

    // Falla rápida: Si la orden exige fiado pero las dependencias no existen, la integridad de los datos está comprometida. No ignorar.
    if (!tables.customers || !tables.customerLedger) {
        throw new Error(`Integridad Crítica: Se solicitó fiado para el cliente ${sale.customerId}, pero las tablas no fueron provisionadas en el pre-flight.`);
    }

    const customer = await tables.customers.get(sale.customerId);
    if (!customer) {
        throw new Error(`Integridad Crítica: El cliente ${sale.customerId} no existe para el cargo a crédito.`);
    }

    const timestamp = new Date().toISOString();

    await tables.customerLedger.add({
        id: generateID('chg'),
        customerId: sale.customerId,
        type: 'CHARGE',
        amount: Money.toExactString(saldoSafe),
        reference: sale.id,
        timestamp
    });

    const currentDebt = Money.init(customer.debt || 0);
    const newDebt = Money.add(currentDebt, saldoSafe);

    await tables.customers.update(sale.customerId, {
        debt: Money.toExactString(newDebt),
        financialSource: 'local',
        debtCents: normalizeCustomerDebtCents(newDebt),
        updatedAt: timestamp
    });
};

const persistSaleAndLog = async ({ sale, tables, logType = 'SALE', extraLogFields = {} }) => {
    const saleToSave = {
        ...sale,
        status: sale.status ?? SALE_STATUS.CLOSED,
        postEffectsCompleted: true
    };

    const transactionId = generateID('txn');
    if (sale.ecommerceLocalConfirmation || sale.cloudShadowMessageContractVersion === 2) {
        saleToSave.localReceiptId = transactionId;
    }
    if (sale.cloudShadowMessageContractVersion === 2) {
        await db.table(POS_SYNC_STORES.OUTBOX).add(
            buildShadowSaleRecord(saleToSave, tables.shadowLicenseKey, transactionId)
        );
    }
    await tables.sales.put(saleToSave);
    await tables.transactionLog.add({
        id: transactionId,
        type: logType,
        status: 'COMPLETED',
        timestamp: new Date().toISOString(),
        amount: sale.total,
        saleId: sale.id,
        ...extraLogFields
    });

    return transactionId;
};

const generateStoreCode = (companyName) => {
    if (!companyName || typeof companyName !== 'string') return 'LZ';

    // Limpiamos espacios extras y convertimos a mayúsculas
    const nameParts = companyName.trim().toUpperCase().split(/\s+/).filter(Boolean);

    if (nameParts.length === 0) return 'LZ';

    if (nameParts.length >= 2) {
        // Dos o más palabras: Primera letra de las dos primeras palabras (Ej: "Entre Alas" -> "EA")
        return nameParts[0][0] + nameParts[1][0];
    } else {
        // Una palabra: Primeras dos letras (Ej: "Gary" -> "GA")
        const word = nameParts[0];
        return word.length === 1 ? `${word}X` : word.substring(0, 2);
    }
};

const DIRECT_PARTIAL_EPSILON = 0.00001;

// Run only INSIDE the existing Dexie sale transaction. This function never
// frees a reservation: it uses stock - committedStock on every component.
const allocateDirectPartialInventory = async ({ sale, tables }) => {
    const approval = sale.metadata?.directPartialInventoryAuthorization;
    if (!approval) return null;
    if (approval.mode !== 'direct_recipe_v1' || approval.version !== 1
        || approval.saleId !== sale.id || !approval.attemptId
        || sale.localCheckoutAttemptId !== approval.attemptId
        || approval.actorKey !== sale.localCommitBinding?.actorKey
        || approval.tenant !== sale.localCommitBinding?.tenant?.opaqueId
        || !approval.maxMissing || typeof approval.maxMissing !== 'object'
        || !approval.recipeSnapshot || typeof approval.recipeSnapshot !== 'object'
        || sale.orderType === 'table' || sale.tableData || sale.restaurantOrderId
        || sale.items.some((item) => item.inventoryReservation?.source === 'table')) {
        throw buildInventoryError('DIRECT_PARTIAL_CONTEXT_INVALID');
    }
    const grouped = new Map();
    for (const item of sale.items) {
        const sourceProductId = getRealProductId(item);
        const approvedRecipe = approval.recipeSnapshot[sourceProductId];
        const liveProduct = await tables.menu.get(sourceProductId);
        if (!approvedRecipe || !item.directPartialRecipeSnapshot
            || JSON.stringify(approvedRecipe) !== JSON.stringify(item.directPartialRecipeSnapshot)
            || JSON.stringify(approvedRecipe) !== JSON.stringify(getDirectPartialRecipeSnapshot(liveProduct))) {
            throw buildInventoryError('DIRECT_PARTIAL_RECIPE_CHANGED_RECONFIRM:' + sourceProductId);
        }
    }
    for (const [lineIndex, item] of sale.items.entries()) {
        if (!Array.isArray(item.directPartialRequirements)) {
            throw buildInventoryError('DIRECT_PARTIAL_REQUIREMENTS_MISSING');
        }
        item.batchesUsed = [];
        item.nonBatchIngredientsUsed = [];
        for (const req of item.directPartialRequirements) {
            const needed = Number(req.required);
            if (!req.ingredientId || !Number.isFinite(needed) || needed <= 0) {
                throw buildInventoryError('DIRECT_PARTIAL_REQUIREMENTS_INVALID');
            }
            const row = grouped.get(req.ingredientId) || { strict: [], partial: [] };
            row[req.canPartial === true ? 'partial' : 'strict'].push({
                lineIndex,
                required: normalizeStock(needed),
                ingredientUnit: req.ingredientUnit,
                ingredientProductType: req.ingredientProductType
            });
            grouped.set(req.ingredientId, row);
        }
    }
    const summaries = [];
    const batchDeductions = [];
    const lineCosts = sale.items.map(() => 0);
    for (const productId of Array.from(grouped.keys()).sort()) {
        const requirements = grouped.get(productId);
        const product = await tables.menu.get(productId);
        if (!product || product.deletedAt || product.isActive === false || product.trackStock === false) {
            throw buildInventoryError('DIRECT_PARTIAL_INGREDIENT_UNAVAILABLE:' + productId);
        }
        const allRequests = [...requirements.strict, ...requirements.partial];
        if (requirements.partial.some((req) => req.ingredientProductType !== 'ingredient'
            || req.ingredientUnit !== getIngredientDefaultUnit(product))) {
            throw buildInventoryError('DIRECT_PARTIAL_INGREDIENT_CHANGED_RECONFIRM:' + productId);
        }
        const needed = normalizeStock(allRequests.reduce((sum, row) => sum + row.required, 0));
        const strictNeeded = normalizeStock(requirements.strict.reduce((sum, row) => sum + row.required, 0));
        const stockSnapshot = getOperationalStockSnapshot(product);
        if (!product.batchManagement?.enabled && (!stockSnapshot.valid
            || stockSnapshot.committedStock > stockSnapshot.physicalStock + DIRECT_PARTIAL_EPSILON)) {
            throw buildInventoryError('DIRECT_PARTIAL_STOCK_UNKNOWN:' + productId);
        }
        const batches = product.batchManagement?.enabled
            ? await tables.batches.where('productId').equals(productId).toArray()
            : [];
        if (batches.some((batch) => !getOperationalStockSnapshot(batch).valid
            || getCommittedStock(batch) > normalizeStock(batch.stock) + DIRECT_PARTIAL_EPSILON)) {
            throw buildInventoryError('DIRECT_PARTIAL_BATCH_STOCK_UNKNOWN:' + productId);
        }
        if (product.expirationMode === 'STRICT' && batches.some((batch) =>
            batch.isActive !== false && getAvailableStock(batch) > 0
            && (!batch.expiryDate || isBatchExpiredForSale(batch, product, new Date()))
        )) {
            throw buildInventoryError('DIRECT_PARTIAL_EXPIRED_BATCH_BLOCKED:' + productId);
        }
        const eligibleBatches = batches.filter((batch) => batch.isActive !== false
            && batch.status !== 'inactive'
            && !isBatchExpiredForSale(batch, product, new Date()))
            .sort((left, right) => String(left.expiryDate || '9999').localeCompare(String(right.expiryDate || '9999'))
                || String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
                || String(left.id).localeCompare(String(right.id)));
        const availability = new Map(eligibleBatches.map((batch) => [batch.id, getAvailableStock(batch)]));
        const free = product.batchManagement?.enabled
            ? normalizeStock([...availability.values()].reduce((sum, qty) => sum + qty, 0))
            : getAvailableStock(product);
        if (free + DIRECT_PARTIAL_EPSILON < strictNeeded) {
            throw buildInventoryError('DIRECT_PARTIAL_STRICT_ITEM_SHORTAGE:' + productId);
        }
        const consumed = normalizeStock(Math.min(free, needed));
        const missing = normalizeStock(Math.max(0, needed - consumed));
        const approvedMaximum = Number(approval.maxMissing[productId] ?? 0);
        if (!Number.isFinite(approvedMaximum) || approvedMaximum < 0
            || missing > approvedMaximum + DIRECT_PARTIAL_EPSILON) {
            throw buildInventoryError('DIRECT_PARTIAL_STOCK_CHANGED_RECONFIRM:' + productId);
        }
        let remainingFree = consumed;
        for (const req of allRequests) {
            const use = normalizeStock(Math.min(req.required, remainingFree));
            remainingFree = normalizeStock(remainingFree - use);
            const item = sale.items[req.lineIndex];
            if (use <= 0) continue;
            if (!product.batchManagement?.enabled) {
                item.nonBatchIngredientsUsed.push({
                    ingredientId: productId, quantity: use, fromCommittedStock: false
                });
                lineCosts[req.lineIndex] += (Number(product.cost) || 0) * use;
            } else {
                let pending = use;
                for (const batch of eligibleBatches) {
                    if (pending <= DIRECT_PARTIAL_EPSILON) break;
                    const available = availability.get(batch.id) || 0;
                    if (available <= 0) continue;
                    const quantity = normalizeStock(Math.min(pending, available));
                    availability.set(batch.id, normalizeStock(available - quantity));
                    pending = normalizeStock(pending - quantity);
                    batchDeductions.push({ batchId: batch.id, productId, quantity, fromCommittedStock: false });
                    const batchCost = Number(batch.cost);
                    lineCosts[req.lineIndex] += (Number.isFinite(batchCost) ? batchCost : Number(product.cost) || 0) * quantity;
                    item.batchesUsed.push({
                        batchId: batch.id, ingredientId: productId, quantity,
                        cost: batch.cost, expiryDate: batch.expiryDate || null,
                        batchSku: batch.sku || null
                    });
                }
                if (pending > DIRECT_PARTIAL_EPSILON) {
                    throw buildInventoryError('DIRECT_PARTIAL_BATCH_ALLOCATION_MISMATCH:' + productId);
                }
            }
        }
        summaries.push({
            ingredientId: productId, name: product.name, unit: getIngredientDefaultUnit(product),
            required: needed, consumed, missing, freeBefore: free,
            committedBefore: product.batchManagement?.enabled
                ? batches.reduce((sum, batch) => sum + getCommittedStock(batch), 0)
                : getCommittedStock(product)
        });
    }
    for (const [index, item] of sale.items.entries()) {
        const saleQuantity = Number(item.quantity);
        if (!Number.isFinite(saleQuantity) || saleQuantity <= 0) {
            throw buildInventoryError('DIRECT_PARTIAL_QUANTITY_INVALID');
        }
        // Record actual ingredient cost, never the cost of missing stock.
        item.cost = Number((lineCosts[index] / saleQuantity).toFixed(2));
    }
    // The existing sale row is the idempotency barrier. Sale + components,
    // inventory_events, batches, ledger, cash/folio and audit persist atomically.
    sale.metadata.directPartialInventory = {
        approved: true,
        attemptId: approval.attemptId,
        actorKey: approval.actorKey,
        recordedAt: new Date().toISOString(),
        components: summaries
    };
    return batchDeductions;
};

const processSaleWithinTransaction = async ({
    sale,
    deductions = [],
    tables,
    logType = 'SALE',
    extraLogFields = {},
    pharmacyCloudAuthority = false
}) => {
    // ─ Verificar idempotencia: sale ya procesada
    const existingSale = await tables.sales.get(sale.id);
    if (existingSale) {
        if (existingSale.status !== SALE_STATUS.OPEN) {
            throw new DatabaseError(
                DB_ERROR_CODES.CONSTRAINT_VIOLATION,
                'La venta ya fue procesada anteriormente.'
            );
        }
    }

    if (sale.customerId && !isCustomerVisible(await tables.customers.get(sale.customerId))) {
        throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'CUSTOMER_UNAVAILABLE');
    }
    const ids = [...new Set((sale.items || []).map(getRealProductId).filter(Boolean))];
    const products = await tables.menu.bulkGet(ids);
    if (products.some(product => !product || product.isActive === false || product.is_active === false
        || product.deletedAt || product.deleted_at || product.deletedTimestamp || product.deleted_timestamp)) {
        throw buildInventoryError('SALE_PRODUCT_UNAVAILABLE');
    }
    // Revalidate the persisted catalog inside the same transaction, including
    // split sales. The caller's cart and display flags are not authority.
    const productMap = new Map(products.map(product => [product.id, product]));
    const lines = Object.fromEntries((sale.items || []).map((item, index) => [index, item.pharmacyDispensationV1]));
    attachPharmacyDispensations(sale.items || [], productMap, { lines });
    await validateLocalPharmacyDispensations(sale, tables.sales);
    if (pharmacyCloudAuthority) {
        if (products.some(product => {
            const classification = getPharmacyClassification(product);
            return (classification.recorded && classification.kind === 'medicine')
                || pharmacyPrescriptionRequirement(product).required;
        })) {
            throw new Error('PHARMACY_CLOUD_AUTHORITY_REQUIRED');
        }
    }

    if (tables.cajas) {
        const openCashSessions = await tables.cajas.where('estado').equals('abierta').toArray();
        const requestedSessionId = sale.cash_session_id || sale.cashSessionId || null;
        const saleActorKey = getSaleCashActorKey(sale);
        const saleStationId = getSaleCashStationId(sale);
        const saleLocalStationKey = getSaleLocalStationKey(sale);
        const saleHasStationIdentity = Boolean(saleStationId || saleLocalStationKey);
        let activeCashSession = null;

        if (requestedSessionId) {
            activeCashSession = openCashSessions.find((session) => session.id === requestedSessionId) || null;
            if (!activeCashSession) {
                throw buildCashBindingError('CASH_SESSION_NOT_OPEN', 'La sesión solicitada no está abierta.');
            }
        } else if (saleActorKey) {
            activeCashSession = openCashSessions.find((session) => (
                getCashSessionActorKey(session) === saleActorKey
                && (!saleHasCashComponent(sale) || cashStationMatches({
                    session,
                    cashStationId: saleStationId,
                    localStationKey: saleLocalStationKey
                }))
            )) || null;
        }

        if (activeCashSession) {
            const owner = getCashSessionActorKey(activeCashSession);
            const station = getCashSessionStationId(activeCashSession);
            const sessionLocalStationKey = getCashSessionLocalStationKey(activeCashSession);
            if ((saleHasCashComponent(sale) || requestedSessionId) && !saleActorKey) {
                throw buildCashBindingError('CASH_ACTOR_CONTEXT_REQUIRED', 'La venta de efectivo requiere el actor autenticado.');
            }
            if (owner && saleActorKey && owner !== saleActorKey) {
                throw buildCashBindingError('CASH_HANDOFF_REQUIRED', 'La venta no puede usar la sesión financiera de otro actor.');
            }
            if (saleHasStationIdentity && !cashStationMatches({
                session: activeCashSession,
                cashStationId: saleStationId,
                localStationKey: saleLocalStationKey
            })) {
                throw buildCashBindingError('CASH_SESSION_STATION_MISMATCH', 'La venta no corresponde a la estación financiera actual.');
            }
            if ((saleHasCashComponent(sale) || requestedSessionId)
                && (!owner || !hasCashStationIdentity(activeCashSession)
                    || (saleHasCashComponent(sale) && !saleHasStationIdentity))) {
                throw buildCashBindingError('CASH_STATION_UNRESOLVED', 'La sesión legacy no puede recibir una mutación financiera sin reconciliación.');
            }
            sale.cash_session_id = activeCashSession.id;
            sale.cashStationId = station || null;
            sale.localStationKey = station ? null : (sessionLocalStationKey || saleLocalStationKey || null);
        } else if (saleActorKey) {
            const incompatibleStationSession = openCashSessions.find((session) => (
                getCashSessionActorKey(session) && getCashSessionActorKey(session) !== saleActorKey
                && saleHasStationIdentity
                && cashStationMatches({
                    session,
                    cashStationId: saleStationId,
                    localStationKey: saleLocalStationKey
                })
            ));
            if (incompatibleStationSession && saleHasCashComponent(sale)) {
                throw buildCashBindingError('CASH_HANDOFF_REQUIRED', 'La estación financiera está ocupada por otro actor.');
            }

            const legacySession = openCashSessions.find((session) => (
                !getCashSessionActorKey(session) && !hasCashStationIdentity(session)
            ));
            // Legacy rows are only tolerated for historical non-canonical
            // flows. New actor-scoped cash operations never select them.
            if (legacySession && !saleHasCashComponent(sale)) {
                sale.cash_session_id = legacySession.id;
            } else if (saleHasCashComponent(sale)) {
                throw buildCashBindingError('CASH_SESSION_REQUIRED', 'La venta de efectivo requiere una sesión propia y una estación verificable.');
            }
        } else if (openCashSessions.length > 0) {
            const legacySession = openCashSessions.find((session) => (
                !getCashSessionActorKey(session) && !hasCashStationIdentity(session)
            ));
            if (legacySession) {
                sale.cash_session_id = legacySession.id;
            } else if (saleHasCashComponent(sale)) {
                throw buildCashBindingError('CASH_ACTOR_CONTEXT_REQUIRED', 'La venta de efectivo requiere el actor autenticado.');
            }
        } else if (saleHasCashComponent(sale)) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'La venta tiene componente de efectivo y requiere una caja abierta.'
            );
        }
    } else if (saleHasCashComponent(sale)) {
        throw new DatabaseError(
            DB_ERROR_CODES.VALIDATION_ERROR,
            'La venta tiene componente de efectivo y requiere una caja abierta.'
        );
    }

    const affectedProductIds = collectAffectedProductIds(sale, deductions);
    const batchesCacheMap = await loadBatchesCacheByProduct(affectedProductIds, tables.batches);

    const authoritativeDeductions = sale.metadata?.directPartialInventoryAuthorization
        ? await allocateDirectPartialInventory({ sale, tables })
        : deductions;
    await applyBatchDeductions({
        deductions: authoritativeDeductions,
        batchesCacheMap,
        tableBatches: tables.batches,
        tableMenu: tables.menu
    });

    // ─ NUEVA LÓGICA: Registrar deltas en lugar de solo actualizar stock
    const criticalStockProductIds = await recordInventoryDeltas({
        affectedProductIds,
        batchesCacheMap,
        saleItems: sale?.items || [],
        tableMenu: tables.menu,
        tableInventoryEvents: tables.inventoryEvents,  // Nueva tabla
        saleId: sale.id,                             // Para idempotencia
        timestamp: new Date().toISOString()
    });

    await applyCustomerCreditCharge({
        sale,
        tables
    });

    // ─ NUEVA LÓGICA: Generar Folio Secuencial
    if (!sale.folio) {
        let nextSeq = 1;
        if (tables.sequences) {
            const seqRecord = await tables.sequences.get('sale_folio');
            nextSeq = seqRecord ? seqRecord.value + 1 : 1;
            await tables.sequences.put({ id: 'sale_folio', value: nextSeq });
        }

        let storeCode = 'LZ'; // Valor por defecto general del sistema
        let terminalId = '01';

        if (tables.company) {
            const companies = await tables.company.toArray();
            if (companies.length > 0) {
                const company = companies[0];
                // Busca en las propiedades posibles del perfil
                const companyName = company.name || company.business_name || '';

                // 1. Usa storeCode manual si existe en DB
                // 2. Si no, lo genera dinámicamente del nombre
                storeCode = company.storeCode || generateStoreCode(companyName);
                terminalId = company.terminalId || '01';
            }
        }

        sale.folio = `${storeCode}-${terminalId}-${String(nextSeq).padStart(6, '0')}`;
    }

    const transactionId = await persistSaleAndLog({
        sale,
        tables,
        logType,
        extraLogFields
    });

    return { success: true, transactionId, criticalStockProductIds };
};

// Pre-flight check dinámico. Evalúa el array de ventas y extrae las dependencias de tablas requeridas.
const resolveRequiredStoreNames = (salesPayloads = []) => {
    const stores = new Set([
        STORES.SALES,
        STORES.PRODUCT_BATCHES,
        STORES.MENU,
        STORES.TRANSACTION_LOG,
        STORES.INVENTORY_EVENTS,  // ← SIEMPRE incluir para registrar deltas
        STORES.SEQUENCES,
        STORES.COMPANY
    ]);

    if (STORES.CAJAS) {
        stores.add(STORES.CAJAS);
    }

    const sales = Array.isArray(salesPayloads) ? salesPayloads : [salesPayloads];

    for (const sale of sales) {
        if (sale?.cloudShadowMessageContractVersion === 2) stores.add(POS_SYNC_STORES.OUTBOX);
        if (sale?.customerId) {
            stores.add(STORES.CUSTOMERS);
            stores.add(STORES.CUSTOMER_LEDGER);
        }
    }

    return Array.from(stores);
};

// Inyector condicional de dependencias
const buildTransactionTables = (lockedStores = []) => {
    const tables = {};
    if (lockedStores.includes(STORES.SALES)) tables.sales = db.table(STORES.SALES);
    if (lockedStores.includes(STORES.PRODUCT_BATCHES)) tables.batches = db.table(STORES.PRODUCT_BATCHES);
    if (lockedStores.includes(STORES.MENU)) tables.menu = db.table(STORES.MENU);
    if (lockedStores.includes(STORES.TRANSACTION_LOG)) tables.transactionLog = db.table(STORES.TRANSACTION_LOG);
    if (lockedStores.includes(STORES.CUSTOMERS)) tables.customers = db.table(STORES.CUSTOMERS);
    if (lockedStores.includes(STORES.CUSTOMER_LEDGER)) tables.customerLedger = db.table(STORES.CUSTOMER_LEDGER);
    if (lockedStores.includes(STORES.INVENTORY_EVENTS)) tables.inventoryEvents = db.table(STORES.INVENTORY_EVENTS);
    if (lockedStores.includes(STORES.SEQUENCES)) tables.sequences = db.table(STORES.SEQUENCES);
    if (lockedStores.includes(STORES.COMPANY)) tables.company = db.table(STORES.COMPANY);
    if (STORES.CAJAS && lockedStores.includes(STORES.CAJAS)) {
        tables.cajas = db.table(STORES.CAJAS);
    }
    return tables;
};

export const salesRepository = {

    async executeSaleTransaction(sale, deductions, { assertAuthorized = null, subscribeAuthority = null, shadowLicenseKey = null } = {}) {
        try {
            const { useAppStore } = await import('../../store/useAppStore');
            const pharmacyCloudAuthority = isPharmacyCloudAuthorityRequired(useAppStore.getState().licenseDetails);
            const kitchenState = useAppStore.getState();
            const kitchenKey = kitchenContextKey(kitchenState);
            const lockedStoreNames = resolveRequiredStoreNames(sale);
            const dexieTablesToLock = lockedStoreNames.map(name => db.table(name));

            // TRANSACCIÓN ATÓMICA: Venta + Deltas en sync_outbox + Proyección local
            return await db.transaction('rw', dexieTablesToLock, async (transaction) => {
                const tables = buildTransactionTables(lockedStoreNames);
                const existingKitchenSale = await tables.sales.get(sale.id);
                const newLocalKitchenSale = sale.kitchenOrigin === 'local' && isUnclaimedKitchenDraft(existingKitchenSale);
                if (newLocalKitchenSale && kitchenAuthority(kitchenState.companyProfile?.business_type, kitchenState.licenseDetails) !== 'local') {
                    delete sale.kitchenOrigin;
                    sale.fulfillmentStatus = 'completed';
                }
                tables.shadowLicenseKey = shadowLicenseKey;
                assertAuthorized?.();
                if (newLocalKitchenSale && sale.kitchenOrigin === 'local' && kitchenContextKey(useAppStore.getState()) !== kitchenKey) {
                    throw new Error('KITCHEN_CONTEXT_CHANGED');
                }
                const unsubscribe = subscribeAuthority?.(() => {
                    try { assertAuthorized(); }
                    catch { transaction.abort(); }
                });
                if (unsubscribe) {
                    transaction.on('complete', unsubscribe);
                    transaction.on('abort', unsubscribe);
                    transaction.on('error', unsubscribe);
                }
                const existing = await tables.sales.get(sale.id);
                if (existing?.ecommerceCloudAuthorityGeneration || existing?.checkoutEcommerceReview
                    || existing?.ecommerceFinancialReviewGeneration
                    || existing?.ecommerceFinancialReview?.state === 'review_protected'
                    || existing?.ecommerceFinancialReviewFence
                    || existing?.ecommerceFinancialReviewPersistencePending === true
                    || existing?.checkoutFinancialIntentId || existing?.checkoutFinancialIdempotencyKey) {
                    throw new Error(existing?.ecommerceFinancialReviewFence
                        || existing?.ecommerceFinancialReviewPersistencePending === true
                        || existing?.ecommerceFinancialReview?.state === 'review_protected'
                        || existing?.ecommerceFinancialReviewGeneration
                        ? ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED : 'CHECKOUT_FINANCIAL_PENDING');
                }
                if (sale.localCommitBinding && existing?.checkoutActorKey &&
                    existing.checkoutActorKey !== sale.localCommitBinding.actorKey) {
                    throw new Error('LOCAL_CHECKOUT_OWNER_MISMATCH');
                }
                if (sale.localCheckoutAttemptId && existing?.checkoutAttemptId !== sale.localCheckoutAttemptId) {
                    throw new Error('LOCAL_CHECKOUT_ATTEMPT_MISMATCH');
                }
                if (sale.salesChannel === 'ecommerce' && existing?.origin === 'ecommerce'
                    && existing.ecommerceSaleExecutionMode === 'local' && existing.ecommercePaymentConfirmedAt
                    && existing.ecommerceOrderId === sale.ecommerceOrderId
                    && existing.ecommerceConversionActorIdentity === sale.localCommitBinding?.actorKey
                    && existing.checkoutAttemptId === sale.localCheckoutAttemptId) {
                    sale.ecommerceLocalConfirmation = {
                        attemptId: existing.ecommerceConversionAttemptId,
                        claimToken: existing.ecommerceClaimToken,
                        licenseIdentity: existing.ecommerceLicenseIdentity,
                        snapshot: existing.ecommerceCheckoutSnapshot,
                        paymentConfirmedAt: existing.ecommercePaymentConfirmedAt
                    };
                }
                const result = await processSaleWithinTransaction({ sale, deductions, tables, pharmacyCloudAuthority });
                // Still inside Dexie's transaction: a failed check rolls back
                // the sale, stock, ledger, folio and log together.
                assertAuthorized?.();
                if (newLocalKitchenSale && sale.kitchenOrigin === 'local' && kitchenContextKey(useAppStore.getState()) !== kitchenKey) {
                    throw new Error('KITCHEN_CONTEXT_CHANGED');
                }
                return result;
            });

        } catch (error) {
            if (String(error?.code || '').startsWith('ACTOR_')) throw error;
            if (String(error?.message || '').startsWith('PHARMACY_')) throw error;
            if (error?.isInventoryError) {
                return {
                    success: false,
                    isStockError: true,
                    message: error.message
                };
            }
            if (error?.name === 'DatabaseError') {
                throw error;
            }
            throw handleDexieError(error, 'Execute Sale Transaction');
        }
    },

    async executeSplitOpenTableOrderTransaction({
        parentOrderId,
        parentExpectedVersion = null,
        splitGroupId,
        splitIntent = 'by_items',
        childPayloads = []
    }, { assertAuthorized = null, subscribeAuthority = null } = {}) {
        let authorityError = null;
        try {
            if (typeof assertAuthorized !== 'function') {
                const error = new Error('La liquidación local de una mesa requiere la autoridad vigente del operador.');
                error.code = 'ACTOR_CONTEXT_REQUIRED';
                throw error;
            }
            if (!parentOrderId) {
                throw new Error('SPLIT_ORDER_INVALID: parentOrderId es obligatorio.');
            }

            const monetarySplit = ['equal_payment', 'custom_payment'].includes(splitIntent);
            if (!Array.isArray(childPayloads)
                || childPayloads.length > 8
                || (monetarySplit ? childPayloads.length !== 1 : childPayloads.length < 2)) {
                throw new Error('SPLIT_ORDER_INVALID: Se requieren al menos dos tickets hijos.');
            }

            const { useAppStore } = await import('../../store/useAppStore');
            const pharmacyCloudAuthority = isPharmacyCloudAuthorityRequired(useAppStore.getState().licenseDetails);
            const salesToEvaluate = childPayloads.map(p => p.sale);
            const lockedStoreNames = resolveRequiredStoreNames(salesToEvaluate);
            const dexieTablesToLock = lockedStoreNames.map(name => db.table(name));

            return await db.transaction('rw', dexieTablesToLock, async (transaction) => {
                const tables = buildTransactionTables(lockedStoreNames);
                assertAuthorized();
                const unsubscribe = subscribeAuthority?.(() => {
                    try {
                        assertAuthorized();
                    } catch (error) {
                        authorityError = error;
                        try { transaction?.abort(); } catch { /* transaction already settled */ }
                    }
                });
                if (unsubscribe && typeof transaction?.on === 'function') {
                    transaction.on('complete', unsubscribe);
                    transaction.on('abort', unsubscribe);
                    transaction.on('error', unsubscribe);
                }
                const parentSale = await tables.sales.get(parentOrderId);
                assertAuthorized();

                if (!parentSale) {
                    throw buildConcurrencyError('La orden padre ya no existe.');
                }

                if (parentSale.status !== SALE_STATUS.OPEN) {
                    throw buildConcurrencyError('La orden padre ya no está abierta.');
                }

                if (parentSale.orderType !== 'table') {
                    throw new Error('SPLIT_ORDER_INVALID: Solo se pueden dividir órdenes de mesa.');
                }

                const currentVersion = parentSale.updatedAt || parentSale.timestamp || null;
                if (parentExpectedVersion && currentVersion !== parentExpectedVersion) {
                    throw buildConcurrencyError('La orden padre cambió antes de confirmar el split.');
                }

                const childSaleIds = [];

                for (const childPayload of childPayloads) {
                    assertAuthorized();
                    const childSale = childPayload?.sale;
                    const childDeductions = childPayload?.deductions || [];

                    if (!childSale?.id) {
                        throw new Error('SPLIT_ORDER_INVALID: Ticket hijo sin id de venta.');
                    }

                    const result = await processSaleWithinTransaction({
                        sale: childSale,
                        deductions: childDeductions,
                        tables,
                        pharmacyCloudAuthority,
                        logType: 'SPLIT_CHILD',
                        extraLogFields: {
                            splitGroupId,
                            splitParentId: parentOrderId,
                            splitLabel: childSale.splitLabel || null
                        }
                    });

                    if (!result.success) {
                        throw new Error('SPLIT_ORDER_INVALID: No se pudo procesar ticket hijo.');
                    }

                    childSaleIds.push(childSale.id);
                    assertAuthorized();
                }

                const nowIso = new Date().toISOString();
                const parentUpdated = {
                    ...parentSale,
                    status: SALE_STATUS.CANCELLED,
                    fulfillmentStatus: 'cancelled',
                    cancelReason: 'split_settled',
                    splitGroupId,
                    splitIntent,
                    splitChildIds: childSaleIds,
                    splitSettledAt: nowIso,
                    updatedAt: nowIso
                };

                assertAuthorized();
                await tables.sales.put(parentUpdated);

                await tables.transactionLog.add({
                    id: generateID('txn'),
                    type: 'SPLIT_PARENT_CANCEL',
                    status: 'COMPLETED',
                    timestamp: nowIso,
                    amount: parentSale.total,
                    saleId: parentSale.id,
                    splitGroupId,
                    splitChildIds: childSaleIds
                });
                assertAuthorized();

                return {
                    success: true,
                    splitGroupId,
                    parentOrderId,
                    childSaleIds
                };
            });
        } catch (error) {
            if (authorityError) throw authorityError;
            if (String(error?.code || '').startsWith('ACTOR_')) throw error;
            if (String(error?.message || '').startsWith('PHARMACY_')) throw error;
            if (error?.isInventoryError || (error?.message && error.message.includes('STOCK_INSUFFICIENT'))) {
                return {
                    success: false,
                    isStockError: true,
                    message: error.message
                };
            }

            if (error?.isConcurrencyError) {
                return {
                    success: false,
                    isConcurrencyError: true,
                    message: error.message
                };
            }

            if (error?.name === 'DatabaseError') {
                throw error;
            }

            throw handleDexieError(error, 'Execute Split Open Table Order Transaction');
        }
    },

    async getOrdersSince(isoDateString) {
        try {
            return await db.table(STORES.SALES)
                .where('timestamp').aboveOrEqual(isoDateString)
                .toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get Orders Since');
        }
    },

    async getHistorySalesSince(isoDateString) {
        try {
            // Filtro aplicado en el iterador de Dexie, no en RAM
            return await db.table(STORES.SALES)
                .where('timestamp').aboveOrEqual(isoDateString)
                .filter(sale => !sale.splitParentId && sale.status === SALE_STATUS.CLOSED)
                .reverse()
                .toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get History Sales Since');
        }
    },

    async getSalesByIds(saleIds = []) {
        try {
            if (!saleIds.length) return [];
            return await db.table(STORES.SALES).where('id').anyOf(saleIds).toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get Sales By Ids');
        }
    }
};

/**
 * Servicio de Sincronización - Ejecuta cuando hay conexión
 * Lee eventos de inventory_events y los envía al servidor
 */
export const inventorySyncService = {

    async pullUnynchedEvents(limit = 100) {
        // Leer eventos que aún no se han sincronizado
        const unsyncedEvents = await db.table(STORES.INVENTORY_EVENTS)
            .where('synced').equals(false)
            .limit(limit)
            .toArray();

        return unsyncedEvents;
    },

    async markEventsAsSynced(eventIds = []) {
        // Marcar como enviados (idempotente)
        const now = new Date().toISOString();
        await db.table(STORES.INVENTORY_EVENTS)
            .bulkUpdate(eventIds.map(id => ({
                key: id,
                changes: { synced: true, syncedAt: now }
            })));
    },

    async reconcileProjectionsFromEvents() {
        // En caso de conflicto post-sync, recalcular proyecciones desde eventos
        // Lógica de "replay" de eventos
    }
};
