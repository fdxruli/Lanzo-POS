import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { readPharmacyLotCost } from '../inventory/pharmacyCostAuthority';
import { getAvailableStock, getCommittedStock, normalizeStock } from '../db/utils';
import { withUnifiedTimestamp, parseDateStrict, isBatchExpiredForSale } from '../../utils/dateUtils';
import { getIngredientDefaultUnit, getRecipeIngredientId } from '../../utils/ingredientConfiguration';
import { getDirectPartialRecipeSnapshot } from './directPartialAuthorization';
import { isSellablePharmacyBatch } from '../products/batchStatus';
import { isCommercialVariantLine } from '../products/commercialVariants';

const TABLE_RESERVATION_SOURCE = 'table';
const EPSILON = 0.00001;
const CAPTURED_ZERO_COST_SOURCES = new Set([
    'receipt', 'catalog_at_receipt', 'catalog_at_sale', 'lot_at_sale'
]);

const normalizeRecordedCost = (value, costSource = null) => {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    if (numeric === 0 && !CAPTURED_ZERO_COST_SOURCES.has(String(costSource || '').toLowerCase())) return null;
    return numeric;
};

const getRealProductId = (item) => item?.parentId || item?.id;
const hasRecipe = (product) => Array.isArray(product?.recipe) && product.recipe.length > 0;
const shouldTrackInventory = (product) => Boolean(product?.trackStock) || hasRecipe(product);
const isTableReservation = (item) => item?.inventoryReservation?.source === TABLE_RESERVATION_SOURCE;

const getProductMap = async ({ itemsToProcess, allProducts = [], db, STORES }) => {
    const productMap = new Map((allProducts || []).map((product) => [product.id, product]));

    const orderProductIds = new Set(itemsToProcess.map((item) => getRealProductId(item)).filter(Boolean));
    const missingOrderIds = Array.from(orderProductIds).filter((id) => !productMap.has(id));

    if (missingOrderIds.length > 0) {
        const loadedProducts = await db.table(STORES.MENU).bulkGet(missingOrderIds);
        loadedProducts.filter(Boolean).forEach((product) => productMap.set(product.id, product));
    }

    const ingredientIds = new Set();
    itemsToProcess.forEach((item) => {
        const product = productMap.get(getRealProductId(item));
        if (!product) return;

        if (hasRecipe(product)) {
            product.recipe.forEach((ingredient) => {
                const ingredientId = getRecipeIngredientId(ingredient);
                if (ingredientId) ingredientIds.add(ingredientId);
            });
        }

        if (Array.isArray(item?.selectedModifiers)) {
            item.selectedModifiers.forEach((modifier) => {
                if (modifier?.ingredientId) ingredientIds.add(modifier.ingredientId);
            });
        }
    });

    const missingIngredientIds = Array.from(ingredientIds).filter((id) => !productMap.has(id));
    if (missingIngredientIds.length > 0) {
        const loadedIngredients = await db.table(STORES.MENU).bulkGet(missingIngredientIds);
        loadedIngredients.filter(Boolean).forEach((product) => productMap.set(product.id, product));
    }

    return productMap;
};

export const getSortedBatchesForProduct = (batches = [], product) => {
    const mode = product?.expirationMode || 'NONE';
    const isFEFO = mode === 'STRICT' || mode === 'SHELF_LIFE';

    const batchesCopy = batches.map(b => ({ ...b }));

    return batchesCopy.sort((left, right) => {
        if (isFEFO) {
            const leftExpMs = left._expMs || (left._expMs = parseDateStrict(left?.alertTargetDate || left?.expiryDate)?.getTime() || 0);
            const rightExpMs = right._expMs || (right._expMs = parseDateStrict(right?.alertTargetDate || right?.expiryDate)?.getTime() || 0);

            if (leftExpMs && rightExpMs && leftExpMs !== rightExpMs) {
                return leftExpMs - rightExpMs;
            }

            if (leftExpMs || rightExpMs) {
                return leftExpMs ? -1 : 1;
            }
        }

        const leftCrtMs = left._crtMs || (left._crtMs = parseDateStrict(left?.createdAt)?.getTime() || 0);
        const rightCrtMs = right._crtMs || (right._crtMs = parseDateStrict(right?.createdAt)?.getTime() || 0);
        return leftCrtMs - rightCrtMs;
    });
};

const getQuantityToDeduct = (orderItem, product) => {
    let quantityToDeduct = Number(orderItem?.quantity) || 0;

    if (product?.conversionFactor?.enabled) {
        const factor = parseFloat(product.conversionFactor.factor);

        if (!Number.isNaN(factor) && factor > 1) {
            quantityToDeduct = quantityToDeduct / factor;
        }
    }

    return normalizeStock(quantityToDeduct);
};

const buildIngredientRequirements = (orderItem, product) => {
    const requirements = new Map();
    const quantityToDeduct = getQuantityToDeduct(orderItem, product);

    const addRequirement = (productId, qty) => {
        if (!productId) return;
        requirements.set(productId, normalizeStock((requirements.get(productId) || 0) + qty));
    };

    if (hasRecipe(product)) {
        product.recipe.forEach((ingredient) => {
            addRequirement(getRecipeIngredientId(ingredient), normalizeStock((ingredient.quantity || 0) * quantityToDeduct));
        });
    } else if (product?.trackStock !== false) {
        addRequirement(getRealProductId(orderItem), quantityToDeduct);
    }

    if (Array.isArray(orderItem?.selectedModifiers)) {
        orderItem.selectedModifiers.forEach((modifier) => {
            if (modifier?.ingredientId) {
                addRequirement(
                    modifier.ingredientId,
                    normalizeStock((modifier.quantity || 1) * quantityToDeduct)
                );
            }
        });
    }

    return {
        quantityToDeduct,
        requirements: Array.from(requirements.entries()).map(([targetId, neededQty]) => ({
            targetId,
            neededQty
        }))
    };
};

// New reservations snapshot direct component holds, just as committedBatches
// already snapshots lot holds. Legacy reservations use their reserved quantity
// and recipe, subtracting components already represented by batches.
export const getTableReservationProductQuantities = (item, product) => {
    const reservation = item?.inventoryReservation;
    if (reservation?.source !== TABLE_RESERVATION_SOURCE) return [];
    if (Array.isArray(reservation.committedProducts)) return reservation.committedProducts;
    const quantity = normalizeStock(reservation.committedQuantity || 0);
    if (quantity <= 0) return [];
    if (reservation.productId || reservation.targetProductId) {
        return [{ productId: reservation.productId || reservation.targetProductId, quantity }];
    }
    const reservationProduct = {
        ...product,
        recipe: Array.isArray(item.recipe) ? item.recipe : product?.recipe,
        conversionFactor: { enabled: false }
    };
    const { requirements } = buildIngredientRequirements(
        { ...item, quantity }, reservationProduct
    );
    return requirements.map(({ targetId, neededQty }) => ({
        productId: targetId,
        quantity: normalizeStock(neededQty - (reservation.committedBatches || [])
            .filter((batch) => batch.ingredientId === targetId)
            .reduce((sum, batch) => sum + Number(batch.quantity || 0), 0))
    })).filter((usage) => usage.quantity > 0);
};

const assertProductExists = (product, orderItem) => {
    if (!product) {
        throw new Error(
            `INTEGRITY_CRITICAL: El producto "${orderItem?.name || 'Desconocido'}" ya no existe en el catálogo.`
        );
    }
};

const assertPositiveQuantity = (quantity, contextMessage) => {
    if (!Number.isFinite(quantity) || quantity < 0) {
        throw new Error(`INVENTORY_CRITICAL: Cantidad inválida detectada. ${contextMessage}`);
    }
};

const createExpiryBlockedError = ({
    product,
    requestedQuantity,
    availableQuantity = 0,
    expiredAvailableQuantity = 0,
    batchId = null,
    expiryDate = null
} = {}) => {
    const error = new Error('No hay stock vigente suficiente para completar la venta. Revisa los lotes vencidos en Caducidad/Merma.');
    error.code = 'EXPIRED_BATCH_BLOCKED';
    error.errorType = 'EXPIRED_BATCH_BLOCKED';
    error.metadata = {
        productId: product?.id,
        productName: product?.name,
        batchId,
        expiryDate,
        requestedQuantity,
        availableQuantity,
        expiredAvailableQuantity,
        source: 'inventoryFlow'
    };
    return error;
};

const isBatchActiveForSale = (batch) => batch?.isActive !== false && batch?.status !== 'inactive';

const getBatchAvailableForSale = (batch) => (
    isBatchActiveForSale(batch) ? getAvailableStock(batch) : 0
);

const filterBatchesEligibleForSale = (batches = [], product, {
    enforceExpiryStrict = true,
    now = new Date(),
    businessTimeZone = null
} = {}) => {
    const activeWithStock = (batches || []).filter((batch) => getBatchAvailableForSale(batch) > 0);

    if (!enforceExpiryStrict) return activeWithStock;

    return activeWithStock.filter((batch) => !isBatchExpiredForSale(batch, product, now, businessTimeZone));
};

const sumAvailable = (batches = []) => normalizeStock(
    (batches || []).reduce((sum, batch) => sum + getBatchAvailableForSale(batch), 0)
);

const sumExpiredStrictAvailable = (batches = [], product, now, businessTimeZone = null) => normalizeStock(
    (batches || [])
        .filter((batch) => isBatchExpiredForSale(batch, product, now, businessTimeZone))
        .reduce((sum, batch) => sum + getBatchAvailableForSale(batch), 0)
);

const createInventoryReservation = (orderItem, quantityToDeduct, committedBatches, committedProducts, unifiedTimestamp) => ({
    source: TABLE_RESERVATION_SOURCE,
    committedQuantity: normalizeStock(quantityToDeduct),
    committedProducts,
    committedBatches: committedBatches.map((batch) => ({
        batchId: batch.batchId,
        ingredientId: batch.ingredientId,
        quantity: normalizeStock(batch.quantity),
        cost: batch.cost ?? null,
        costSource: batch.costSource ?? null,
        ...(batch.metadata?.farCostAuthorityV1 ? { metadata: { farCostAuthorityV1: batch.metadata.farCostAuthorityV1 } } : {}),
        expiryDate: batch.expiryDate || null,
        batchSku: batch.batchSku || null
    })),
    committedAt: unifiedTimestamp,
    ...(orderItem?.inventoryReservation?.reservationId
        ? { reservationId: orderItem.inventoryReservation.reservationId }
        : {})
});

const syncParentCommittedStockFromBatches = async ({
    productIds,
    db,
    STORES,
    productMap,
    batchesByProduct,
    unifiedTimestamp
}) => {
    for (const productId of productIds) {
        const product = productMap.get(productId) || await db.table(STORES.MENU).get(productId);
        if (!product) {
            throw new Error(`CRITICAL_PRODUCT_NOT_FOUND: No existe el producto padre ${productId}.`);
        }

        const batches = batchesByProduct.get(productId)
            || await db.table(STORES.PRODUCT_BATCHES).where('productId').equals(productId).toArray();

        const committedStock = normalizeStock(
            (batches || []).reduce((sum, batch) => sum + getCommittedStock(batch), 0)
        );

        const updatedProduct = {
            ...product,
            committedStock,
            updatedAt: unifiedTimestamp || new Date().toISOString()
        };

        productMap.set(productId, updatedProduct);
        await db.table(STORES.MENU).put(updatedProduct);
    }
};

const getOrLoadProductBatches = async ({ productId, db, STORES, batchesByProduct, productMap }) => {
    if (batchesByProduct.has(productId)) {
        return batchesByProduct.get(productId);
    }

    const product = productMap.get(productId);
    const batches = await db.table(STORES.PRODUCT_BATCHES).where('productId').equals(productId).toArray();
    const sortedBatches = getSortedBatchesForProduct(batches, product);
    batchesByProduct.set(productId, sortedBatches);
    return sortedBatches;
};

export const loadRelevantBatches = async ({
    itemsToProcess,
    allProducts,
    queryBatchesByProductIdAndActive,
    queryByIndex,
    STORES,
    enforceExpiryStrict = true,
    now = new Date(),
    businessTimeZone = null
}) => {
    const productMap = new Map((allProducts || []).map((product) => [product.id, product]));
    const uniqueProductIds = new Set();

    for (const orderItem of itemsToProcess) {
        if (isTableReservation(orderItem)) continue;

        const realProductId = getRealProductId(orderItem);
        const product = productMap.get(realProductId);

        assertProductExists(product, orderItem);

        if (!shouldTrackInventory(product)) continue;

        if (hasRecipe(product)) {
            product.recipe.forEach((component) => {
                const ingredientId = getRecipeIngredientId(component);
                if (ingredientId) uniqueProductIds.add(ingredientId);
            });

            if (Array.isArray(orderItem?.selectedModifiers)) {
                orderItem.selectedModifiers.forEach((modifier) => {
                    if (modifier?.ingredientId) uniqueProductIds.add(modifier.ingredientId);
                });
            }
        } else {
            uniqueProductIds.add(realProductId);
        }
    }

    const batchesMap = new Map();
    if (uniqueProductIds.size === 0) {
        return batchesMap;
    }

    await Promise.all(
        Array.from(uniqueProductIds).map(async (productId) => {
            const product = productMap.get(productId);
            let batches = await queryBatchesByProductIdAndActive(productId, true);

            if (!batches || batches.length === 0) {
                const allBatches = await queryByIndex(STORES.PRODUCT_BATCHES, 'productId', productId);
                batches = (allBatches || []).filter((batch) => batch?.isActive);
            }

            const availableBatches = filterBatchesEligibleForSale(batches, product, { enforceExpiryStrict, now, businessTimeZone });
            if (availableBatches.length > 0) {
                batchesMap.set(productId, getSortedBatchesForProduct(availableBatches, product));
            } else if ((batches || []).length > 0) {
                batchesMap.set(productId, []);
            }
        })
    );

    return batchesMap;
};

export const buildProcessedItemsAndDeductions = ({
    itemsToProcess,
    allProducts,
    batchesMap,
    roundCurrency,
    enforceExpiryStrict = true,
    allowDirectPartial = false,
    now = new Date(),
    businessTimeZone = null
}) => {
    const productMap = new Map((allProducts || []).map((product) => [product.id, product]));
    const batchesToDeduct = [];
    const processedItems = [];
    const virtualConsumptionTracker = new Map();

    for (const orderItem of itemsToProcess) {
        const realProductId = getRealProductId(orderItem);
        const product = productMap.get(realProductId);

        assertProductExists(product, orderItem);

        const { quantityToDeduct, requirements } = buildIngredientRequirements(orderItem, product);
        const pharmacyCost = getPharmacyClassification(product).recorded || orderItem.automaticPharmacyBatch === true;

        if (allowDirectPartial) {
            if (isTableReservation(orderItem)) throw new Error('DIRECT_PARTIAL_TABLE_FORBIDDEN');
            const recipeIds = new Set((product.recipe || []).map(getRecipeIngredientId));
            const recordedCost = normalizeRecordedCost(product.cost, product.costSource);
            processedItems.push({
                ...orderItem, image: null, base64: null,
                cost: recordedCost,
                ...(recordedCost !== null ? { costCapturedAtSale: true } : {}),
                batchesUsed: [], nonBatchIngredientsUsed: [], stockDeducted: 0,
                directPartialRequirements: requirements.map(({ targetId, neededQty }) => ({
                    ingredientId: targetId,
                    required: normalizeStock(neededQty),
                    canPartial: recipeIds.has(targetId)
                        && !(orderItem.selectedModifiers || []).some((modifier) => modifier.ingredientId === targetId),
                    ingredientUnit: getIngredientDefaultUnit(productMap.get(targetId)),
                    ingredientProductType: productMap.get(targetId)?.productType || productMap.get(targetId)?.product_type || null
                })),
                directPartialRecipeSnapshot: getDirectPartialRecipeSnapshot(product)
            });
            continue;
        }

        if (product.trackStock === false && !hasRecipe(product) && !orderItem?.selectedModifiers?.some((modifier) => modifier?.ingredientId)) {
            const recordedCost = normalizeRecordedCost(product.cost, product.costSource);
            processedItems.push({
                ...orderItem,
                image: null,
                base64: null,
                cost: recordedCost,
                ...(recordedCost !== null ? { costCapturedAtSale: true } : {}),
                batchesUsed: [],
                stockDeducted: 0
            });
            continue;
        }

        if (isTableReservation(orderItem)) {
            const committedReservation = orderItem.inventoryReservation;
            const committedBatches = Array.isArray(committedReservation?.committedBatches)
                ? committedReservation.committedBatches
                : [];
            const itemBatchesUsed = [];
            const nonBatchIngredientsUsed = getTableReservationProductQuantities(orderItem, product).map((entry) => ({
                ingredientId: entry.productId,
                quantity: normalizeStock(entry.quantity),
                fromCommittedStock: true
            }));
            let itemTotalCost = 0;
            let missingInventoryCost = false;

            for (const batchUsage of committedBatches) {
                const targetProduct = productMap.get(batchUsage.ingredientId) || product;
                if (enforceExpiryStrict && batchUsage.expiryDate && isBatchExpiredForSale(
                    { expiryDate: batchUsage.expiryDate }, targetProduct, now, businessTimeZone
                )) {
                    throw createExpiryBlockedError({
                        product: targetProduct,
                        requestedQuantity: batchUsage.quantity,
                        expiredAvailableQuantity: batchUsage.quantity,
                        batchId: batchUsage.batchId,
                        expiryDate: batchUsage.expiryDate
                    });
                }

                const normalizedQty = normalizeStock(batchUsage.quantity);
                batchesToDeduct.push({
                    batchId: batchUsage.batchId,
                    quantity: normalizedQty,
                    productId: batchUsage.ingredientId,
                    fromCommittedStock: true
                });

                const currentLot = pharmacyCost
                    ? (batchesMap.get(batchUsage.ingredientId) || []).find((batch) => batch.id === batchUsage.batchId)
                    : null;
                const unitCost = pharmacyCost
                    ? (currentLot ? readPharmacyLotCost(currentLot) : null)
                    : normalizeRecordedCost(batchUsage.cost, batchUsage.costSource);
                itemBatchesUsed.push({
                    batchId: batchUsage.batchId,
                    ingredientId: batchUsage.ingredientId,
                    quantity: normalizedQty,
                    cost: unitCost,
                    costSource: unitCost === null ? null : pharmacyCost && unitCost === 0 ? 'far_cost_zero_confirmed' : 'lot_at_sale',
                    expiryDate: batchUsage.expiryDate || null,
                    batchSku: batchUsage.batchSku || null
                });

                if (unitCost === null) missingInventoryCost = true;
                else itemTotalCost += roundCurrency(unitCost * normalizedQty);
            }

            // A committed table can use both batches and simple-stock ingredients.
            // Cost only the recorded physical component allocations.
            for (const usage of nonBatchIngredientsUsed) {
                const component = productMap.get(usage.ingredientId);
                const unitCost = normalizeRecordedCost(component?.cost, component?.costSource);
                if (unitCost === null) missingInventoryCost = true;
                else itemTotalCost += roundCurrency(unitCost * Number(usage.quantity || 0));
            }

            const calculatedAvgCost = orderItem.quantity > 0
                ? roundCurrency(itemTotalCost / orderItem.quantity)
                : 0;

            processedItems.push({
                ...orderItem,
                image: null,
                base64: null,
                cost: missingInventoryCost ? null : calculatedAvgCost,
                ...(pharmacyCost ? { inventoryCostTotal: missingInventoryCost ? null : itemTotalCost, costCapturedAtSale: !missingInventoryCost } : {}),
                ...(!missingInventoryCost ? { costCapturedAtSale: true } : {}),
                batchesUsed: itemBatchesUsed,
                nonBatchIngredientsUsed,
                stockDeducted: normalizeStock(committedReservation?.committedQuantity ?? quantityToDeduct)
            });
            continue;
        }

        let itemTotalCost = 0;
        let missingInventoryCost = false;
        const itemBatchesUsed = [];
        const nonBatchIngredientsUsed = [];

        for (const component of requirements) {
            let requiredQty = normalizeStock(component.neededQty);
            const targetId = component.targetId;
            const targetProduct = productMap.get(targetId);
            const rawBatches = targetProduct?.batchManagement?.enabled ? (batchesMap.get(targetId) || []) : [];
            const batches = filterBatchesEligibleForSale(rawBatches, targetProduct, { enforceExpiryStrict, now, businessTimeZone });
            const requiredStart = requiredQty;
            const automaticPharmacyBatch = orderItem.automaticPharmacyBatch === true;
            const selectedBatchId = targetId === realProductId
                && (isCommercialVariantLine(orderItem, product, batches) || automaticPharmacyBatch)
                ? (orderItem.batchId ?? orderItem.batch_id)
                : null;
            const batchesForAllocation = selectedBatchId
                ? batches.filter((batch) => (
                    String(batch.id) === String(selectedBatchId)
                    && String(batch.productId || '') === String(targetId)
                    && (!automaticPharmacyBatch || !enforceExpiryStrict
                        || isSellablePharmacyBatch(batch, product, now, businessTimeZone))
                ))
                : batches;

            for (const batch of batchesForAllocation) {
                if (requiredQty <= 0) break;

                const alreadyConsumed = virtualConsumptionTracker.get(batch.id) || 0;
                const virtualAvailableStock = normalizeStock(getAvailableStock(batch) - alreadyConsumed);

                if (virtualAvailableStock <= 0) continue;

                const toDeduct = normalizeStock(Math.min(requiredQty, virtualAvailableStock));

                batchesToDeduct.push({
                    batchId: batch.id,
                    quantity: toDeduct,
                    productId: targetId,
                    fromCommittedStock: false
                });

                virtualConsumptionTracker.set(batch.id, normalizeStock(alreadyConsumed + toDeduct));

                const usesCatalogCost = pharmacyCost && (batch.cost === null || batch.cost === undefined);
                const cost = usesCatalogCost ? targetProduct?.cost : batch.cost;
                const source = usesCatalogCost ? targetProduct?.costSource : batch.costSource;
                const recordedCost = pharmacyCost
                    ? readPharmacyLotCost(batch)
                    : normalizeRecordedCost(cost, source);
                if (recordedCost === null) missingInventoryCost = true;

                itemBatchesUsed.push({
                    batchId: batch.id,
                    ingredientId: targetId,
                    quantity: toDeduct,
                    cost: recordedCost,
                    ...(pharmacyCost ? { costSource: recordedCost === null
                        ? null : (recordedCost === 0 ? 'far_cost_zero_confirmed' : 'lot_at_sale') } : {}),
                    expiryDate: batch.expiryDate || null,
                    batchSku: batch.sku || null
                });

                if (recordedCost !== null) itemTotalCost += roundCurrency(recordedCost * toDeduct);
                requiredQty = normalizeStock(requiredQty - toDeduct);
            }

            if (!targetProduct || targetProduct.deletedAt || targetProduct.isActive === false) {
                throw new Error('CRITICAL_RECIPE_INGREDIENT_UNAVAILABLE: ' + targetId);
            }
            if (!targetProduct.batchManagement?.enabled && targetProduct.trackStock !== false) {
                nonBatchIngredientsUsed.push({
                    ingredientId: targetId,
                    quantity: requiredStart,
                    fromCommittedStock: false
                });
                // Account for the simple-stock ingredient just like a batch.
                const recordedCost = normalizeRecordedCost(targetProduct.cost, targetProduct.costSource);
                if (recordedCost === null) missingInventoryCost = true;
                else itemTotalCost += roundCurrency(recordedCost * requiredStart);
                requiredQty = 0; // La transacción verifica y descuenta el stock físico vigente.
            }
            if (!targetProduct.batchManagement?.enabled && targetProduct.trackStock === false) {
                throw new Error('CRITICAL_RECIPE_INGREDIENT_NOT_TRACKED: ' + targetId);
            }

            if (requiredQty > EPSILON && targetProduct?.batchManagement?.enabled) {
                const expiredAvailableQuantity = sumExpiredStrictAvailable(rawBatches, targetProduct, now, businessTimeZone);
                if (enforceExpiryStrict && expiredAvailableQuantity > 0) {
                    throw createExpiryBlockedError({
                        product: targetProduct,
                        requestedQuantity: requiredStart,
                        availableQuantity: sumAvailable(batchesForAllocation),
                        expiredAvailableQuantity
                    });
                }

                throw new Error(
                    `CRITICAL_STOCK_COMMIT_FAILED: Stock disponible insuficiente para ${targetProduct?.name || targetId}. ` +
                    `Disponible ${sumAvailable(batchesForAllocation)}, requerido ${requiredStart}.`
                );
            }

        }

        const calculatedAvgCost = orderItem.quantity > 0
            ? roundCurrency(itemTotalCost / orderItem.quantity)
            : 0;

        processedItems.push({
            ...orderItem,
            image: null,
            base64: null,
            cost: missingInventoryCost ? null : calculatedAvgCost,
            ...(pharmacyCost ? { inventoryCostTotal: missingInventoryCost ? null : itemTotalCost, costCapturedAtSale: !missingInventoryCost } : {}),
            ...(!missingInventoryCost ? { costCapturedAtSale: true } : {}),
            batchesUsed: itemBatchesUsed,
            nonBatchIngredientsUsed,
            stockDeducted: quantityToDeduct
        });
    }

    return { processedItems, batchesToDeduct };
};

export const commitStock = async (items, deps = {}) => {
    const itemsToProcess = Array.isArray(items) ? items : [];
    if (itemsToProcess.length === 0) return [];

    const {
        db,
        STORES,
        allProducts = [],
        enforceExpiryStrict = true,
        now = new Date(),
        businessTimeZone = null
    } = deps;

    if (!db || !STORES?.MENU || !STORES?.PRODUCT_BATCHES) {
        throw new Error('INVENTORY_CRITICAL: commitStock requiere db, STORES.MENU y STORES.PRODUCT_BATCHES.');
    }

    const productMap = await getProductMap({ itemsToProcess, allProducts, db, STORES });
    const batchesByProduct = new Map();
    const updatedProducts = new Map();
    const updatedBatches = new Map();
    const batchManagedProductIds = new Set();

    return await withUnifiedTimestamp(async (unifiedTimestamp) => {
        return await db.transaction('rw', [db.table(STORES.MENU), db.table(STORES.PRODUCT_BATCHES)], async () => {
            const reservedItems = [];

            for (const orderItem of itemsToProcess) {
                const product = productMap.get(getRealProductId(orderItem));
                assertProductExists(product, orderItem);

                if (!shouldTrackInventory(product)) {
                    reservedItems.push(orderItem);
                    continue;
                }

                const { quantityToDeduct, requirements } = buildIngredientRequirements(orderItem, product);
                const committedBatches = [];
                const committedProducts = [];

                for (const component of requirements) {
                    const componentProduct = productMap.get(component.targetId)
                        || await db.table(STORES.MENU).get(component.targetId);

                    if (!componentProduct) {
                        throw new Error(`CRITICAL_PRODUCT_NOT_FOUND: No existe el producto ${component.targetId}.`);
                    }

                    if (componentProduct.batchManagement?.enabled) {
                        const productBatches = await getOrLoadProductBatches({
                            productId: component.targetId,
                            db,
                            STORES,
                            batchesByProduct,
                            productMap
                        });

                        let pendingQty = normalizeStock(component.neededQty);
                        const eligibleBatches = filterBatchesEligibleForSale(productBatches, componentProduct, { enforceExpiryStrict, now, businessTimeZone });

                        for (const batch of eligibleBatches) {
                            if (pendingQty <= 0) break;

                            const availableStock = getAvailableStock(batch);
                            if (availableStock <= 0 || batch?.isActive === false) continue;

                            const commitQty = normalizeStock(Math.min(pendingQty, availableStock));
                            assertPositiveQuantity(commitQty, `Reserva sobre lote ${batch.id}.`);

                            batch.committedStock = normalizeStock(getCommittedStock(batch) + commitQty);
                            batch.updatedAt = unifiedTimestamp;
                            updatedBatches.set(batch.id, batch);

                            committedBatches.push({
                                batchId: batch.id,
                                ingredientId: component.targetId,
                                quantity: commitQty,
                                cost: batch.cost ?? null,
                                costSource: batch.costSource ?? null,
                                ...(batch.metadata?.farCostAuthorityV1 ? { metadata: { farCostAuthorityV1: batch.metadata.farCostAuthorityV1 } } : {}),
                                expiryDate: batch.expiryDate || null,
                                batchSku: batch.sku || null
                            });

                            batchManagedProductIds.add(component.targetId);
                            pendingQty = normalizeStock(pendingQty - commitQty);
                        }

                        if (pendingQty > EPSILON) {
                            const expiredAvailableQuantity = sumExpiredStrictAvailable(productBatches, componentProduct, now, businessTimeZone);
                            if (enforceExpiryStrict && expiredAvailableQuantity > 0) {
                                throw createExpiryBlockedError({
                                    product: componentProduct,
                                    requestedQuantity: component.neededQty,
                                    availableQuantity: sumAvailable(eligibleBatches),
                                    expiredAvailableQuantity
                                });
                            }

                            throw new Error(
                                `CRITICAL_STOCK_COMMIT_FAILED: Stock disponible insuficiente para ${componentProduct.name}. ` +
                                `Disponible ${sumAvailable(eligibleBatches)}, requerido ${component.neededQty}.`
                            );
                        }
                    } else if (componentProduct.trackStock !== false) {
                        const productState = updatedProducts.get(component.targetId)
                            || productMap.get(component.targetId)
                            || await db.table(STORES.MENU).get(component.targetId);

                        if (!productState) {
                            throw new Error(`CRITICAL_PRODUCT_NOT_FOUND: No existe el producto ${component.targetId}.`);
                        }

                        const availableStock = getAvailableStock(productState);
                        if (availableStock < component.neededQty) {
                            throw new Error(
                                `CRITICAL_STOCK_COMMIT_FAILED: Stock disponible insuficiente para ${productState.name}. ` +
                                `Disponible ${availableStock}, requerido ${component.neededQty}.`
                            );
                        }

                        productState.committedStock = normalizeStock(getCommittedStock(productState) + component.neededQty);
                        committedProducts.push({ productId: component.targetId, quantity: normalizeStock(component.neededQty) });
                        productState.updatedAt = unifiedTimestamp;

                        updatedProducts.set(component.targetId, productState);
                        productMap.set(component.targetId, productState);
                    }
                }

                reservedItems.push({
                    ...orderItem,
                    inventoryReservation: createInventoryReservation(orderItem, quantityToDeduct, committedBatches, committedProducts, unifiedTimestamp)
                });
            }

            if (updatedProducts.size > 0) {
                await db.table(STORES.MENU).bulkPut(Array.from(updatedProducts.values()));
            }

            if (updatedBatches.size > 0) {
                await db.table(STORES.PRODUCT_BATCHES).bulkPut(Array.from(updatedBatches.values()));
            }

            if (batchManagedProductIds.size > 0) {
                await syncParentCommittedStockFromBatches({
                    productIds: batchManagedProductIds,
                    db,
                    STORES,
                    productMap,
                    batchesByProduct,
                    unifiedTimestamp
                });
            }

            return reservedItems;
        });
    });
};

export const releaseCommittedStock = async (items, deps = {}) => {
    const itemsToProcess = Array.isArray(items) ? items : [];
    if (itemsToProcess.length === 0) return { success: true };

    const { db, STORES, allProducts = [], assertActorCurrent = () => {} } = deps;
    if (!db || !STORES?.MENU || !STORES?.PRODUCT_BATCHES) {
        throw new Error('INVENTORY_CRITICAL: releaseCommittedStock requiere db, STORES.MENU y STORES.PRODUCT_BATCHES.');
    }

    const productMap = await getProductMap({ itemsToProcess, allProducts, db, STORES });
    const batchesByProduct = new Map();
    const batchManagedProductIds = new Set();
    const updatedProducts = new Map();
    const updatedBatches = new Map();

    return await withUnifiedTimestamp(async (unifiedTimestamp) => {
        await db.transaction('rw', [db.table(STORES.MENU), db.table(STORES.PRODUCT_BATCHES)], async () => {
            assertActorCurrent();
            const batchIdsToLoad = new Set();
            for (const orderItem of itemsToProcess) {
                if (!isTableReservation(orderItem)) continue;
                const committedReservation = orderItem.inventoryReservation;
                const committedBatches = Array.isArray(committedReservation?.committedBatches) ? committedReservation.committedBatches : [];
                committedBatches.forEach(b => batchIdsToLoad.add(b.batchId));
            }

            const loadedBatches = batchIdsToLoad.size > 0
                ? await db.table(STORES.PRODUCT_BATCHES).bulkGet(Array.from(batchIdsToLoad))
                : [];
            const batchMap = new Map(loadedBatches.filter(Boolean).map(b => [b.id, b]));

            for (const orderItem of itemsToProcess) {
                if (!isTableReservation(orderItem)) continue;

                const product = productMap.get(getRealProductId(orderItem));
                assertProductExists(product, orderItem);

                const committedReservation = orderItem.inventoryReservation;
                const committedBatches = Array.isArray(committedReservation?.committedBatches)
                    ? committedReservation.committedBatches
                    : [];

                if (committedBatches.length > 0) {
                    for (const batchUsage of committedBatches) {
                        const batch = batchMap.get(batchUsage.batchId);
                        if (!batch) {
                            throw new Error(`CRITICAL_BATCH_NOT_FOUND: No existe el lote ${batchUsage.batchId}.`);
                        }

                        const committedStock = getCommittedStock(batch);
                        const quantityToRelease = normalizeStock(batchUsage.quantity);

                        if (committedStock < quantityToRelease) {
                            throw new Error(`CRITICAL_COMMITTED_UNDERFLOW: El lote ${batch.id} intenta liberar ${quantityToRelease}, pero solo tiene ${committedStock} comprometido.`);
                        }
                        batch.committedStock = normalizeStock(committedStock - quantityToRelease);
                        batch.updatedAt = unifiedTimestamp;
                        updatedBatches.set(batch.id, batch);

                        batchManagedProductIds.add(batch.productId);
                    }
                }

                for (const usage of getTableReservationProductQuantities(orderItem, product)) {
                    const committedQuantity = normalizeStock(usage.quantity);
                    const currentProduct = updatedProducts.get(usage.productId)
                        || productMap.get(usage.productId)
                        || await db.table(STORES.MENU).get(usage.productId);

                    if (!currentProduct) {
                        throw new Error(`CRITICAL_PRODUCT_NOT_FOUND: No existe el producto ${usage.productId}.`);
                    }

                    const currentCommitted = getCommittedStock(currentProduct);
                    if (currentCommitted < committedQuantity) {
                        throw new Error(
                            `CRITICAL_COMMITTED_UNDERFLOW: El producto ${currentProduct.name} intenta liberar ${committedQuantity}, ` +
                            `pero solo tiene ${currentCommitted} comprometido.`
                        );
                    }

                    currentProduct.committedStock = normalizeStock(currentCommitted - committedQuantity);
                    currentProduct.updatedAt = unifiedTimestamp;

                    updatedProducts.set(currentProduct.id, currentProduct);
                    productMap.set(currentProduct.id, currentProduct);
                }
            }

            if (updatedProducts.size > 0) {
                await db.table(STORES.MENU).bulkPut(Array.from(updatedProducts.values()));
            }

            if (updatedBatches.size > 0) {
                await db.table(STORES.PRODUCT_BATCHES).bulkPut(Array.from(updatedBatches.values()));
            }

            if (batchManagedProductIds.size > 0) {
                await syncParentCommittedStockFromBatches({
                    productIds: batchManagedProductIds,
                    db,
                    STORES,
                    productMap,
                    batchesByProduct,
                    unifiedTimestamp
                });
            }
            assertActorCurrent();
        });

        return { success: true };
    });
};
