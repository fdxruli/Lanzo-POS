import { db, STORES } from './dexie';
import Dexie from 'dexie';
import {
    handleDexieError,
    validateOrThrow,
    DatabaseError,
    DB_ERROR_CODES,
    getCommittedStock,
    normalizeStock
} from './utils';
import { generateID } from '../utils';
import { productSchema } from '../../schemas/productSchema';
import { normalizeBarcodeKey, normalizeProductComplexFields } from '../products/productMapper';
import Logger from '../Logger';
import { collectBatchRestorations, restoreBatchStock } from '../sales/batchRestoration';
import { searchProductsInTable } from './productSearch';
import { calculateShelfLifeTargetDate } from '../../utils/expirationPolicy';
import { extractCalendarDate } from '../../utils/dateUtils';
import { getRecipeIngredientId } from '../../utils/ingredientConfiguration';
import { findBarcodeConflictsInTable } from './barcodeDuplicates';
import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { isBatchArchived } from '../products/batchStatus';
import { getActiveTenantDatabase, getActiveTenantRuntime } from './tenantRuntimeRouter';

const barcodeImportContexts = new WeakMap();
const barcodeDeletionFields = ['deletedAt', 'deletedTimestamp', 'deleted_at', 'deleted_timestamp'];

const isBarcodeEligibleProduct = (product) => product?.id !== null && product?.id !== undefined
    && !barcodeDeletionFields.some((field) => product[field]);

const compareBarcodeProductIds = (left, right) => (
    String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0
);

const createBarcodeConflictError = (conflicts) => new DatabaseError(
    'DUPLICATE_BARCODE',
    `Este código de barras ya está registrado en "${conflicts[0].name || 'otro producto'}".`,
    { productIds: conflicts.map((product) => product.id) }
);

const addProductToBarcodeIndex = (state, product) => {
    if (product?.id === null || product?.id === undefined) return;
    const previousKey = state.keyByProductId.get(product.id);
    if (previousKey) {
        const previousBucket = state.productsByBarcode.get(previousKey);
        previousBucket?.delete(product.id);
        if (previousBucket?.size === 0) state.productsByBarcode.delete(previousKey);
        state.keyByProductId.delete(product.id);
    }

    if (!isBarcodeEligibleProduct(product)) return;
    const key = normalizeBarcodeKey(product.barcode);
    if (!key) return;

    let bucket = state.productsByBarcode.get(key);
    if (!bucket) {
        bucket = new Map();
        state.productsByBarcode.set(key, bucket);
    }
    bucket.set(product.id, { id: product.id, name: product.name });
    state.keyByProductId.set(product.id, key);
};

const getBarcodeConflictsFromContext = (state, barcode, currentId = null) => {
    const key = normalizeBarcodeKey(barcode);
    if (!key) return [];
    return [...(state.productsByBarcode.get(key)?.values() || [])]
        .filter((product) => product.id !== currentId)
        .sort(compareBarcodeProductIds);
};

const getBarcodeConflictsForImport = async (barcode, currentId, barcodeImportContext) => {
    const state = getValidBarcodeImportContext(barcodeImportContext);
    return state
        ? getBarcodeConflictsFromContext(state, barcode, currentId)
        : findLocalBarcodeConflicts(barcode, currentId);
};

const getCurrentBarcodeImportTransaction = () => {
    const transaction = Dexie.currentTransaction;
    let runtime;
    let activeDatabase;
    try {
        runtime = getActiveTenantRuntime();
        activeDatabase = getActiveTenantDatabase();
    } catch {
        return null;
    }
    if (!transaction?.idbtrans
        || transaction.mode !== 'readwrite'
        || !transaction.storeNames?.includes(STORES.MENU)
        || transaction.db !== activeDatabase
        || !runtime) return null;
    return { transaction, runtime };
};

const getValidBarcodeImportContext = (context) => {
    if (!context || (typeof context !== 'object' && typeof context !== 'function')) return null;
    const state = barcodeImportContexts.get(context);
    if (!state || state.disposed) return null;

    const active = getCurrentBarcodeImportTransaction();
    if (!active
        || active.transaction.db !== state.database
        || active.transaction.idbtrans !== state.nativeTransaction
        || active.runtime.opaqueId !== state.runtime.opaqueId
        || active.runtime.databaseName !== state.runtime.databaseName
        || active.runtime.generation !== state.runtime.generation) return null;
    return state;
};

const assertImportBarcodeUpdateIsSafe = async (context, existingProduct, nextProduct) => {
    const state = getValidBarcodeImportContext(context);
    const conflicts = state
        ? getBarcodeConflictsFromContext(state, nextProduct?.barcode, nextProduct?.id)
        : await findLocalBarcodeConflicts(nextProduct?.barcode, nextProduct?.id);
    const previousKey = normalizeBarcodeKey(existingProduct?.barcode);
    const nextKey = normalizeBarcodeKey(nextProduct?.barcode);
    const addsEligibleBarcode = isBarcodeEligibleProduct(nextProduct)
        && Boolean(nextKey)
        && (!isBarcodeEligibleProduct(existingProduct) || previousKey !== nextKey);

    if (addsEligibleBarcode && conflicts.length > 0) throw createBarcodeConflictError(conflicts);
    return Boolean(state);
};

const createBarcodeImportValidationContext = (products = []) => {
    const active = getCurrentBarcodeImportTransaction();
    if (!active) {
        throw new DatabaseError(
            DB_ERROR_CODES.VALIDATION_ERROR,
            'La validación de códigos de barras requiere una transacción de catálogo activa.'
        );
    }

    const context = Object.freeze({});
    const state = {
        database: active.transaction.db,
        nativeTransaction: active.transaction.idbtrans,
        runtime: active.runtime,
        productsByBarcode: new Map(),
        keyByProductId: new Map(),
        disposed: false
    };
    for (const product of products) addProductToBarcodeIndex(state, product);
    barcodeImportContexts.set(context, state);

    const dispose = () => {
        if (state.disposed) return;
        state.disposed = true;
        state.productsByBarcode.clear();
        state.keyByProductId.clear();
        barcodeImportContexts.delete(context);
    };
    state.nativeTransaction.addEventListener('complete', dispose, { once: true });
    state.nativeTransaction.addEventListener('abort', dispose, { once: true });
    return context;
};

const validateInitialBatchForProduct = (batch, product) => {
    if (!batch?.id) {
        throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'El lote inicial no tiene ID.');
    }

    if (batch.productId !== product.id) {
        throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'El lote inicial no pertenece al producto creado.');
    }

    if (batch.stock < 0 || batch.cost < 0 || batch.price < 0) {
        throw new DatabaseError(
            DB_ERROR_CODES.VALIDATION_ERROR,
            'El lote inicial no puede tener stock, costo o precio negativos.'
        );
    }

    if (product.expirationMode === 'STRICT') {
        if (!String(batch.manufacturerBatchId || '').trim()) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'El modo estricto requiere lote de fabricante antes de ingresar stock inicial.'
            );
        }

        if (!batch.expiryDate) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'El modo estricto requiere fecha de caducidad antes de ingresar stock inicial.'
            );
        }
    }

    if (batch.expiryDate && Number.isNaN(new Date(batch.expiryDate).getTime())) {
        throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'La caducidad del lote inicial no es valida.');
    }
};

const normalizeInitialBatchForProduct = (batch, product, now) => {
    if (batch.productId && batch.productId !== product.id) {
        throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'El lote inicial no pertenece al producto creado.');
    }

    let expiryDate = batch.expiryDate || null;

    if (product.expirationMode === 'SHELF_LIFE' && !expiryDate) {
        expiryDate = calculateShelfLifeTargetDate({
            baseDate: now,
            shelfLifeValue: product.shelfLifeValue,
            shelfLifeUnit: product.shelfLifeUnit
        });
        if (!expiryDate) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'El modo vida util requiere un valor de vida util valido antes de ingresar stock inicial.'
            );
        }
    }

    const normalizedBatch = {
        ...batch,
        id: batch.id || generateID('batch'),
        productId: product.id,
        stock: normalizeStock(batch.stock),
        committedStock: normalizeStock(batch.committedStock || 0),
        cost: Number(batch.cost) || 0,
        price: Number(batch.price) || 0,
        trackStock: batch.trackStock !== false,
        isActive: batch.isActive !== undefined ? batch.isActive : Number(batch.stock) > 0,
        createdAt: batch.createdAt || now,
        updatedAt: batch.updatedAt || now,
        expiryDate,
        alertTargetDate: expiryDate || batch.alertTargetDate || null,
        alertType: expiryDate
            ? (batch.alertType || (product.expirationMode === 'SHELF_LIFE' ? 'VIDA_UTIL_ESTIMADA' : 'CADUCIDAD_LEGAL'))
            : (batch.alertType || null),
        manufacturerBatchId: batch.manufacturerBatchId ? String(batch.manufacturerBatchId).trim() : null
    };

    validateInitialBatchForProduct(normalizedBatch, product);
    return normalizedBatch;
};

export const searchProductsInDB = async (searchTerm, status = 'active', categoryFilter = null, options = {}) => {
    try {
        return await searchProductsInTable(
            db.table(STORES.MENU),
            searchTerm,
            status,
            undefined,
            categoryFilter,
            options
        );
    } catch (error) {
        throw handleDexieError(error, 'searchProductsInDB');
    }
};

export const findLocalBarcodeConflicts = (barcode, currentId = null) => (
    findBarcodeConflictsInTable(db.table(STORES.MENU), barcode, currentId)
);

/**
 * Repositorio especializado en Inventario y Productos.
 * Maneja lógica compleja de lotes, variantes y sincronización de precios.
 */
export const productsRepository = {

  createImportBarcodeValidationContext(products) {
    return createBarcodeImportValidationContext(products);
  },

  assertImportBarcodeUpdateIsSafe(context, existingProduct, nextProduct) {
    return assertImportBarcodeUpdateIsSafe(context, existingProduct, nextProduct);
  },

  getBarcodeConflictsForImport(barcode, currentId, barcodeImportContext) {
    return getBarcodeConflictsForImport(barcode, currentId, barcodeImportContext);
  },

  recordImportBarcodeProduct(context, persistedProduct) {
    const state = getValidBarcodeImportContext(context);
    if (!state) return false;
    addProductToBarcodeIndex(state, persistedProduct);
    return true;
  },

  /**
   * Crea un producto nuevo junto con su inventario inicial en una sola
   * transaccion. Esta es la ruta obligatoria para altas nuevas porque evita
   * productos padres guardados sin sus lotes, o lotes que no respetan la
   * politica de caducidad del producto.
   */
  async createProductWithInitialInventory(productData, initialBatches = [], { barcodeImportContext = null } = {}) {
    try {
      const now = new Date().toISOString();

      return await db.transaction('rw', [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)], async () => {
        if (!productData?.id) {
          throw new DatabaseError(DB_ERROR_CODES.VALIDATION_ERROR, 'El producto nuevo no tiene ID.');
        }

        const existingProduct = await db.table(STORES.MENU).get(productData.id);
        if (existingProduct) {
          throw new DatabaseError(
            DB_ERROR_CODES.CONSTRAINT_VIOLATION,
            'Ya existe un producto con este ID. Recarga e intenta de nuevo.'
          );
        }

        const productToCreate = {
          ...productData,
          stock: normalizeStock(productData.stock),
          committedStock: normalizeStock(productData.committedStock || 0),
          isActive: productData.isActive !== false,
          createdAt: productData.createdAt || now,
          updatedAt: productData.updatedAt || now
        };

        const validatedProduct = validateOrThrow(productSchema, productToCreate, 'Create Product');
        const barcodeContext = getValidBarcodeImportContext(barcodeImportContext);
        const barcodeConflicts = await productsRepository.getBarcodeConflictsForImport(
          validatedProduct.barcode,
          validatedProduct.id,
          barcodeImportContext
        );
        if (barcodeConflicts.length) throw createBarcodeConflictError(barcodeConflicts);

        if (
          validatedProduct.trackStock !== false
          && validatedProduct.batchManagement?.enabled !== false
          && validatedProduct.stock > 0
          && initialBatches.length === 0
        ) {
          throw new DatabaseError(
            DB_ERROR_CODES.VALIDATION_ERROR,
            'El stock inicial debe guardarse como lote para mantener los invariantes de inventario.'
          );
        }

        await db.table(STORES.MENU).put(validatedProduct);
        let persistedProduct = validatedProduct;

        const normalizedBatches = initialBatches.map((batch) => (
          normalizeInitialBatchForProduct(batch, validatedProduct, now)
        ));

        let totalStock = 0;
        let totalCommittedStock = 0;
        let totalValue = 0;
        let inventoryValue = 0;
        let isVariantProduct = false;

        for (const batch of normalizedBatches) {
          await db.table(STORES.PRODUCT_BATCHES).put(batch);

          totalCommittedStock += getCommittedStock(batch);

          if (batch.attributes && Object.keys(batch.attributes).length > 0) {
            isVariantProduct = true;
          }

          if (batch.isActive && Number(batch.stock) > 0) {
            totalStock += Number(batch.stock) || 0;
            totalValue += (Number(batch.cost) || 0) * (Number(batch.stock) || 0);
            inventoryValue += (Number(batch.cost) || 0) * (Number(batch.stock) || 0);
          }
        }

        if (normalizedBatches.length > 0) {
          const syncedProduct = {
            ...validatedProduct,
            stock: normalizeStock(totalStock),
            committedStock: normalizeStock(totalCommittedStock),
            cost: isVariantProduct
              ? validatedProduct.cost
              : (totalStock > 0 ? Number((totalValue / totalStock).toFixed(4)) : validatedProduct.cost),
            hasBatches: true,
            updatedAt: now
          };

          validateOrThrow(productSchema, syncedProduct, 'Create Product Parent Sync');
          await db.table(STORES.MENU).put(syncedProduct);
          persistedProduct = syncedProduct;
        }

        if (barcodeContext) addProductToBarcodeIndex(barcodeContext, persistedProduct);

        return {
          productId: validatedProduct.id,
          batchesCreated: normalizedBatches.length,
          inventoryValue: Number(inventoryValue.toFixed(2))
        };
      });
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, 'Create Product With Initial Inventory');
    }
  },

  /**
   * MOTOR INVARIANTE V4.1: Método atómico para restauración de stock en cancelaciones
   *
   * Restaura stock de lotes y productos padre durante una cancelación.
   * USO OBLIGATORIO: Todas las cancelaciones deben usar esta función.
   *
   * Este método garantiza que:
   * 1. Los hooks de Dexie se disparen correctamente (usa db.table().put(), NO saveDataSafe)
   * 2. El índice activeStockStatus se mantenga sincronizado automáticamente
   * 3. La operación sea atómica (transacción completa o nada)
   *
   * @param {Array} items - Items de la venta cancelada (con batchesUsed o stockDeducted)
   * @returns {Promise<{restored: Array, warnings: Array, restoredInventoryValue: number}>}
   */
  async restoreStockFromCancellation(items) {
    const warnings = [];
    const restored = [];
    let restoredInventoryValue = 0;

    return await db.transaction('rw',
      [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)],
      async () => {
        // 1. Recopilar todos los IDs necesarios
        const batchIds = new Set();
        const productIds = new Set();
        const batchDeductions = collectBatchRestorations(items);
        const productDeductions = new Map(); // productId -> cantidad total a restaurar

        for (const item of items || []) {
          const hasBatches = Array.isArray(item?.batchesUsed) && item.batchesUsed.length > 0;

          if (hasBatches) {
            for (const batchUsage of item.batchesUsed) {
              if (!batchUsage?.batchId) continue;
              batchIds.add(batchUsage.batchId);
            }
          }
          // Composite dishes can use both lots and simple-stock ingredients.
          // Restore the recorded physical consumption, never the dish quantity.
          const directUsages = Array.isArray(item?.nonBatchIngredientsUsed)
            ? item.nonBatchIngredientsUsed.map((usage) => ({
                productId: usage.ingredientId || usage.productId,
                quantity: usage.quantity
              }))
            : (hasBatches ? [] : [{
                productId: item?.parentId || item?.id,
                quantity: item?.stockDeducted ?? item?.quantity ?? 0
              }]);
          for (const usage of directUsages) {
            if (!usage.productId) {
              warnings.push({ code: 'INVALID_ITEM', message: 'Consumo sin ingrediente identificado', item });
              continue;
            }
            productIds.add(usage.productId);
            productDeductions.set(usage.productId,
              (productDeductions.get(usage.productId) || 0) + Number(usage.quantity || 0));
          }
        }

        // 2. bulkGet para cargar estado actual de lotes
        const batchesArray = batchIds.size > 0
          ? await db.table(STORES.PRODUCT_BATCHES).bulkGet([...batchIds])
          : [];
        const batchesMap = new Map(batchesArray.filter(Boolean).map(b => [b.id, b]));

        // 3. Calcular nuevos stocks y aplicar actualizaciones a lotes (con put para disparar hooks)
        const affectedParentIds = new Set();

        for (const [batchId, deduction] of batchDeductions) {
          const batch = batchesMap.get(batchId);

          if (!batch) {
            warnings.push({
              code: 'BATCH_NOT_FOUND',
              message: `Lote ${batchId} no encontrado para restauración`,
              batchId
            });
            continue;
          }

          const quantityToRestore = deduction.quantity;
          const { updatedBatch, restorationValue, newStock } = restoreBatchStock({
            batch,
            restoration: deduction,
            normalizeStock,
            updatedAt: new Date().toISOString()
          });

          // El objeto parte del lote actual: solo cambia stock/estado, nunca su costo.
          await db.table(STORES.PRODUCT_BATCHES).put(updatedBatch);
          restoredInventoryValue += restorationValue;

          restored.push({
            type: 'batch',
            id: batchId,
            productId: batch.productId || deduction.productId || null,
            previousStock: batch.stock,
            newStock,
            restoredQuantity: quantityToRestore,
            restorationValue
          });

          // Trackear producto padre para sincronización
          const parentId = batch.productId;
          if (parentId) {
            affectedParentIds.add(parentId);
            productIds.add(parentId);
          }
        }

        // 4. Restaurar stock de productos simples (sin lotes)
        const productsArray = productIds.size > 0
          ? await db.table(STORES.MENU).bulkGet([...productIds])
          : [];
        const productsMap = new Map(productsArray.filter(Boolean).map(p => [p.id, p]));

        for (const [productId, quantityToRestore] of productDeductions) {
          const product = productsMap.get(productId);

          if (!product) {
            warnings.push({
              code: 'PRODUCT_NOT_FOUND',
              message: `Producto ${productId} no encontrado para restauración`,
              productId
            });
            continue;
          }

          // Saltar productos que no trackean stock
          if (product.trackStock === false) {
            continue;
          }

          const newStock = normalizeStock(Number(product.stock || 0) + quantityToRestore);

          // CRÍTICO: Usar .put() para disparar el hook 'updating'
          const updatedProduct = {
            ...product,
            stock: newStock,
            updatedAt: new Date().toISOString()
            // NOTA: activeStockStatus NO se calcula aquí - lo calcula el hook de Dexie
          };

          await db.table(STORES.MENU).put(updatedProduct);

          restored.push({
            type: 'product',
            id: productId,
            productId,
            previousStock: product.stock,
            newStock,
            restoredQuantity: quantityToRestore
          });
        }

        // 5. Sincronizar productos padre afectados por lotes
        // Recalcular stock total de todos los lotes activos para cada padre
        for (const parentId of affectedParentIds) {
          const parentProduct = productsMap.get(parentId);
          if (!parentProduct) continue;

          // Obtener TODOS los lotes del producto (incluyendo los recién actualizados)
          const allBatches = await db.table(STORES.PRODUCT_BATCHES)
            .where('productId')
            .equals(parentId)
            .toArray();

          const totalStock = allBatches
            .filter(b => b?.isActive && Number(b?.stock) > 0)
            .reduce((sum, b) => sum + Number(b?.stock || 0), 0);

          // Solo actualizar si el stock calculado difiere del actual
          if (Math.abs((parentProduct.stock || 0) - totalStock) > 0.0001) {
            const updatedParent = {
              ...parentProduct,
              stock: normalizeStock(totalStock),
              updatedAt: new Date().toISOString()
            };

            await db.table(STORES.MENU).put(updatedParent);

            restored.push({
              type: 'parent_sync',
              id: parentId,
              previousStock: parentProduct.stock,
              newStock: totalStock,
              source: 'batch_aggregation'
            });
          }
        }

        return {
          restored,
          warnings,
          restoredInventoryValue: Number(restoredInventoryValue.toFixed(2))
        };
      }
    );
  },

  /**
   * Reaplica la salida de inventario cuando una venta cancelada vuelve a ser
   * una venta vigente. Usa los lotes historicos registrados en la venta.
   */
  async reapplyStockFromCancellation(items) {
    const deducted = [];

    return await db.transaction(
      'rw',
      [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)],
      async () => {
        const batchDeductions = collectBatchRestorations(items);
        const batchIds = Array.from(batchDeductions.keys());
        const batches = batchIds.length > 0
          ? await db.table(STORES.PRODUCT_BATCHES).bulkGet(batchIds)
          : [];
        const batchesMap = new Map(batches.filter(Boolean).map((batch) => [batch.id, batch]));
        const affectedParentIds = new Set();

        for (const [batchId, deduction] of batchDeductions) {
          const batch = batchesMap.get(batchId);
          if (!batch) throw new Error(`RESTORE_SALE_FAILED: Lote ${batchId} no encontrado.`);

          const quantity = normalizeStock(deduction.quantity);
          const currentStock = normalizeStock(batch.stock);
          if (currentStock < quantity) {
            throw new Error(`RESTORE_SALE_FAILED: Stock insuficiente en lote ${batchId}.`);
          }

          const newStock = normalizeStock(currentStock - quantity);
          await db.table(STORES.PRODUCT_BATCHES).put({
            ...batch,
            stock: newStock,
            isActive: newStock > 0,
            updatedAt: new Date().toISOString()
          });
          deducted.push({
            type: 'batch',
            id: batchId,
            productId: batch.productId,
            deductedQuantity: quantity
          });
          if (batch.productId) affectedParentIds.add(batch.productId);
        }

        const simpleDeductions = new Map();
        for (const item of items || []) {
          const hasBatches = Array.isArray(item?.batchesUsed) && item.batchesUsed.length > 0;
          const directUsages = Array.isArray(item?.nonBatchIngredientsUsed)
            ? item.nonBatchIngredientsUsed.map((usage) => ({
                productId: usage.ingredientId || usage.productId,
                quantity: usage.quantity
              }))
            : (hasBatches ? [] : [{
                productId: item?.parentId || item?.id,
                quantity: item?.stockDeducted ?? item?.quantity ?? 0
              }]);
          for (const usage of directUsages) {
            if (!usage.productId) continue;
            const quantity = normalizeStock(usage.quantity);
            simpleDeductions.set(usage.productId,
              normalizeStock((simpleDeductions.get(usage.productId) || 0) + quantity));
          }
        }

        const productIds = Array.from(new Set([
          ...simpleDeductions.keys(),
          ...affectedParentIds
        ]));
        const products = productIds.length > 0
          ? await db.table(STORES.MENU).bulkGet(productIds)
          : [];
        const productsMap = new Map(products.filter(Boolean).map((product) => [product.id, product]));

        for (const [productId, quantity] of simpleDeductions) {
          const product = productsMap.get(productId);
          if (!product) throw new Error(`RESTORE_SALE_FAILED: Producto ${productId} no encontrado.`);
          if (product.trackStock === false) continue;

          const currentStock = normalizeStock(product.stock);
          if (currentStock < quantity) {
            throw new Error(`RESTORE_SALE_FAILED: Stock insuficiente para ${product.name || productId}.`);
          }

          await db.table(STORES.MENU).put({
            ...product,
            stock: normalizeStock(currentStock - quantity),
            updatedAt: new Date().toISOString()
          });
          deducted.push({
            type: 'product',
            id: productId,
            productId,
            deductedQuantity: quantity
          });
        }

        for (const productId of affectedParentIds) {
          const product = productsMap.get(productId);
          if (!product) throw new Error(`RESTORE_SALE_FAILED: Producto padre ${productId} no encontrado.`);

          const allBatches = await db.table(STORES.PRODUCT_BATCHES)
            .where('productId')
            .equals(productId)
            .toArray();
          const totalStock = normalizeStock(
            allBatches
              .filter((batch) => batch?.isActive && Number(batch.stock) > 0)
              .reduce((sum, batch) => sum + Number(batch.stock || 0), 0)
          );

          await db.table(STORES.MENU).put({
            ...product,
            stock: totalStock,
            updatedAt: new Date().toISOString()
          });
        }

        return { deducted };
      }
    );
  },

    /**
     * Guarda un lote (Batch), valida sus datos y sincroniza automáticamente
     * el stock y costos del producto padre (FIFO).
     * @param {object} batchData - Datos del lote a guardar.
     */
    async saveBatchAndSyncProduct(batchData) {
        try {
            // Usamos una transacción Read-Write para garantizar integridad.
            // Si algo falla, Dexie hace rollback automático de ambos cambios.
            return await db.transaction('rw', [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)], async () => {
                const existingBatch = batchData?.id
                    ? await db.table(STORES.PRODUCT_BATCHES).get(batchData.id)
                    : null;
                const normalizedBatchData = {
                    ...existingBatch,
                    ...batchData,
                    committedStock: batchData?.committedStock ?? existingBatch?.committedStock ?? 0
                };
                const productStore = db.table(STORES.MENU);
                const product = await productStore.get(normalizedBatchData.productId);
                const pharmacy = getPharmacyClassification(product || {});
                if (pharmacy.recorded) {
                    // A generic edit is not a documented receipt. Preserve prior
                    // evidence, or invalidate it if stock/cost changes; never
                    // let a form manufacture new authority.
                    const previousAuthority = existingBatch?.metadata?.farCostAuthorityV1;
                    const metadata = { ...(normalizedBatchData.metadata || {}) };
                    delete metadata.farCostAuthorityV1;
                    const changed = !existingBatch || (
                        Number(normalizedBatchData.cost) !== Number(existingBatch.cost) ||
                        Number(normalizedBatchData.stock) > Number(existingBatch.stock)
                    );
                    if (changed || previousAuthority) {
                        metadata.farCostAuthorityV1 = changed
                            ? { state: 'unknown', unitCost: null, hasAcquisitionHistory: Boolean(
                                Number(existingBatch?.stock || 0) > 0 || Number(normalizedBatchData.stock || 0) > 0 ||
                                (previousAuthority && previousAuthority.hasAcquisitionHistory !== false)
                            ) } : previousAuthority;
                        normalizedBatchData.costSource = changed ? 'far_cost_unknown' : existingBatch.costSource;
                    }
                    normalizedBatchData.metadata = metadata;
                }
                if (pharmacy.recorded && pharmacy.kind === 'medicine') {
                    const normalizeManufacturer = (value) => String(value || '').trim().toLowerCase();
                    const originalManufacturer = normalizeManufacturer(
                        existingBatch?.manufacturerBatchId || existingBatch?.manufacturer_batch_id
                    );
                    const nextManufacturer = normalizeManufacturer(
                        normalizedBatchData.manufacturerBatchId || normalizedBatchData.manufacturer_batch_id
                    );
                    const wasArchived = isBatchArchived(existingBatch);
                    const isReactivated = !normalizedBatchData.deletedAt && !normalizedBatchData.deleted_at
                        && normalizedBatchData.isActive !== false && normalizedBatchData.status !== 'archived';
                    if (wasArchived && isReactivated) {
                        throw new DatabaseError('PHARMACY_ARCHIVED_BATCH_EXISTS',
                            'Este lote ya está archivado. Revisa Lotes / historial; no se puede reactivar ni duplicar su identidad.');
                    }
                    if (existingBatch && originalManufacturer && originalManufacturer !== nextManufacturer) {
                        throw new DatabaseError('PHARMACY_BATCH_IDENTITY_IMMUTABLE',
                            'La identidad del lote de fabricante no se puede cambiar después de registrarla.');
                    }
                    if (normalizedBatchData.stock > Number(existingBatch?.stock || 0)) {
                        throw new DatabaseError('PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT',
                            'El lote se crea con cero unidades. Para aumentar existencias usa la recepción con comprobante.');
                    }
                    if (nextManufacturer) {
                        const duplicate = await db.table(STORES.PRODUCT_BATCHES)
                            .where('productId').equals(normalizedBatchData.productId).toArray();
                        const conflict = duplicate.find((batch) => batch.id !== normalizedBatchData.id
                            && normalizeManufacturer(batch.manufacturerBatchId || batch.manufacturer_batch_id) === nextManufacturer);
                        if (conflict) {
                            const archived = isBatchArchived(conflict);
                            const code = archived ? 'PHARMACY_ARCHIVED_BATCH_EXISTS' : 'PHARMACY_EXISTING_BATCH_REQUIRED';
                            const message = archived
                                ? 'Este lote ya está archivado. Revisa Lotes / historial; no se puede reactivar ni duplicar su identidad.'
                                : 'Ya existe un lote con este código de fabricante. Consulta Lotes / historial y selecciona el lote existente.';
                            throw new DatabaseError(code, message);
                        }
                    }
                }

                // 1. Guardar el lote (Upsert)
                // Nota: Aquí podrías agregar validación Zod para batchData si creas un batchSchema
                await db.table(STORES.PRODUCT_BATCHES).put(normalizedBatchData);

                // 2. Obtener TODOS los lotes de este producto para recalcular
                // Usamos el índice 'productId' definido en dexie.js
                const allBatches = await db.table(STORES.PRODUCT_BATCHES)
                    .where('productId').equals(normalizedBatchData.productId)
                    .toArray();

                // --- INSERTA ESTO ---
                // 3. Lógica de Sincronización Diferenciada (Variantes vs Lotes)
                let totalStock = 0;
                let totalCommittedStock = 0;
                let totalValue = 0; // Acumulador para el Costo Promedio Ponderado
                let isVariantProduct = false;

                for (const batch of allBatches) {
                    // 3.1 Detección de Variante: Si el lote tiene atributos (ej. talla, color), el producto es multiprecio.
                    if (batch.attributes && Object.keys(batch.attributes).length > 0) {
                        isVariantProduct = true;
                    }

                    totalCommittedStock += getCommittedStock(batch);

                    if (batch.isActive && Number(batch.stock) > 0) {
                        const safeStock = Number(batch.stock) || 0;
                        const safeCost = Number(batch.cost) || 0;

                        totalStock += safeStock;
                        totalValue += (safeCost * safeStock);
                    }
                }

                // 4. Actualizar el Producto Padre
                if (product) {
                    let newCost = product.cost;
                    let newPrice = product.price;

                    if (isVariantProduct) {
                        // CASO A: ES UNA VARIANTE (Ej. Ropa, Zapatos)
                        // Regla: El padre solo actúa como contenedor de stock. 
                        // NO sobreescribimos su precio ni costo, porque cada variante (lote) tiene el suyo propio
                        // y el POS ya los resuelve correctamente vía `searchProductBySKU`.
                        newCost = product.cost;
                        newPrice = product.price;
                    } else {
                        // CASO B: ES UN LOTE NORMAL (Ej. Caducidades, Insumos)
                        // Regla: Aplicamos Costo Promedio Ponderado (Fórmula Contable Estándar)
                        if (totalStock > 0) {
                            newCost = Number((totalValue / totalStock).toFixed(4));
                        } else {
                            newCost = Number(normalizedBatchData.cost) || 0; // Fallback a la compra actual si el inventario estaba en 0
                        }

                        // El precio del producto padre es soberano.
                        // Solo se actualiza si el payload del lote trae una bandera explícita.
                        newPrice = normalizedBatchData.updateGlobalPrice === true ? Number(normalizedBatchData.price) : product.price;
                    }

                    const normalizedProduct = normalizeProductComplexFields(product);
                    const updatedProduct = {
                        ...normalizedProduct,
                        stock: totalStock,
                        committedStock: totalCommittedStock,
                        cost: newCost,
                        price: newPrice,
                        hasBatches: true,
                        lastSupplier: normalizedBatchData.supplier || product.lastSupplier || product.supplier,
                        updatedAt: new Date().toISOString()
                    };

                    // Validamos antes de guardar el padre para asegurar integridad
                    validateOrThrow(productSchema, updatedProduct, 'Sync Product Parent');

                    await productStore.put(updatedProduct);
                }

                return { success: true };
            });

        } catch (error) {
            if (error instanceof DatabaseError) throw error;
            throw handleDexieError(error, 'Save Batch & Sync');
        }
    },

    /**
     * ⚡ VERSIÓN ULTRA ROBUSTA ⚡
     * Procesa deducciones de stock de lotes (Para Mermas, Ajustes, Consumo interno, Ventas).
     * 
     * MEJORAS IMPLEMENTADAS:
     * 1. Validación exhaustiva de entrada
     * 2. Pre-validación de stocks ANTES de modificar la BD
     * 3. Rollback automático en caso de error
     * 4. Logs detallados de auditoría
     * 5. Detección de race conditions
     * 6. Manejo de errores específicos por tipo
     * 7. Métricas de performance
     * 
     * @param {Array} deductions - Array de { batchId, quantity, reason? }
     * @param {Object} options - { validateStock: true, logDetails: false, dryRun: false }
     * @returns {Promise<{success: boolean, details: Object}>}
     */
    async processBatchDeductions(deductions, options = {}) {
        // ═══════════════════════════════════════════════════════════
        // FASE 0: CONFIGURACIÓN Y VALIDACIÓN DE ENTRADA
        // ═══════════════════════════════════════════════════════════
        const config = {
            validateStock: options.validateStock !== false, // Por defecto: true
            logDetails: options.logDetails === true,        // Por defecto: false (performance)
            dryRun: options.dryRun === true,                // Por defecto: false
            allowPartial: options.allowPartial === true,    // Si true, procesa lo que pueda
            tolerance: options.tolerance || 0.0001          // Tolerancia para comparación de floats
        };

        const startTime = Date.now();
        const operationId = generateID('opd');

        // Validación de entrada básica
        if (!Array.isArray(deductions) || deductions.length === 0) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'Las deducciones deben ser un array no vacío',
                { operationId }
            );
        }

        // Validar estructura de cada deducción
        const validatedDeductions = [];
        const errors = [];

        for (let i = 0; i < deductions.length; i++) {
            const item = deductions[i];

            // Validaciones básicas
            if (!item || typeof item !== 'object') {
                errors.push(`Índice ${i}: Debe ser un objeto`);
                continue;
            }

            if (!item.batchId || typeof item.batchId !== 'string') {
                errors.push(`Índice ${i}: batchId inválido o faltante`);
                continue;
            }

            const quantity = Number(item.quantity);
            if (isNaN(quantity) || quantity <= 0) {
                errors.push(`Índice ${i}: quantity debe ser un número positivo (recibido: ${item.quantity})`);
                continue;
            }

            validatedDeductions.push({
                batchId: item.batchId,
                quantity: quantity,
                reason: item.reason || 'Deducción sin razón especificada',
                originalIndex: i
            });
        }

        if (errors.length > 0 && !config.allowPartial) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                `Errores de validación: ${errors.join('; ')}`,
                { operationId, errors }
            );
        }

        if (validatedDeductions.length === 0) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'No hay deducciones válidas para procesar',
                { operationId, originalCount: deductions.length }
            );
        }

        // Detectar duplicados (mismo batchId aparece varias veces)
        const batchIdCounts = new Map();
        validatedDeductions.forEach(d => {
            batchIdCounts.set(d.batchId, (batchIdCounts.get(d.batchId) || 0) + 1);
        });

        const duplicates = Array.from(batchIdCounts.entries())
            .filter(([_, count]) => count > 1)
            .map(([id]) => id);

        if (duplicates.length > 0) {
            Logger.warn(`⚠️ [${operationId}] Lotes duplicados en deducciones:`, duplicates);
        }

        try {
            // ═══════════════════════════════════════════════════════════
            // FASE 1: TRANSACCIÓN ATÓMICA
            // ═══════════════════════════════════════════════════════════
            return await db.transaction('rw', [
                db.table(STORES.PRODUCT_BATCHES),
                db.table(STORES.MENU)
            ], async () => {

                const affectedProductIds = new Set();
                const updatedBatchesMap = new Map(); // Verdad absoluta en memoria
                const deductionSummary = []; // Para logs detallados

                // ═══════════════════════════════════════════════════════════
                // SUBFASE 1.1: PRE-VALIDACIÓN (Fetch de todos los lotes afectados)
                // ═══════════════════════════════════════════════════════════
                const batchIds = [...new Set(validatedDeductions.map(d => d.batchId))];
                const batchesSnapshot = await db.table(STORES.PRODUCT_BATCHES)
                    .where('id')
                    .anyOf(batchIds)
                    .toArray();

                // Crear índice rápido por ID
                const batchesById = new Map(batchesSnapshot.map(b => [b.id, b]));

                // Validar existencia y stock ANTES de modificar nada
                const stockValidationErrors = [];

                for (const deduction of validatedDeductions) {
                    const batch = batchesById.get(deduction.batchId);

                    // Error 1: Lote no existe
                    if (!batch) {
                        stockValidationErrors.push({
                            batchId: deduction.batchId,
                            error: 'BATCH_NOT_FOUND',
                            message: `El lote ${deduction.batchId} no existe en la base de datos`
                        });
                        continue;
                    }

                    // Error 2: Lote inactivo
                    if (batch.isActive === false) {
                        stockValidationErrors.push({
                            batchId: deduction.batchId,
                            error: 'BATCH_INACTIVE',
                            message: `El lote ${batch.sku || batch.id} está inactivo`
                        });
                        continue;
                    }

                    // Error 3: Stock insuficiente (con tolerancia para floats)
                    if (config.validateStock && (batch.stock + config.tolerance) < deduction.quantity) {
                        stockValidationErrors.push({
                            batchId: deduction.batchId,
                            sku: batch.sku,
                            error: 'INSUFFICIENT_STOCK',
                            message: `Lote ${batch.sku || batch.id}: Stock actual ${batch.stock.toFixed(4)}, requerido ${deduction.quantity.toFixed(4)}`,
                            available: batch.stock,
                            requested: deduction.quantity,
                            deficit: deduction.quantity - batch.stock
                        });
                    }
                }

                // Si hay errores de validación y no permitimos parciales, abortar TODO
                if (stockValidationErrors.length > 0 && !config.allowPartial) {
                    const errorMsg = stockValidationErrors
                        .map(e => e.message)
                        .join('\n• ');

                    throw new DatabaseError(
                        DB_ERROR_CODES.CONSTRAINT_VIOLATION,
                        `❌ Validación de stock falló:\n• ${errorMsg}`,
                        {
                            operationId,
                            errors: stockValidationErrors,
                            totalDeductions: validatedDeductions.length,
                            failedDeductions: stockValidationErrors.length
                        }
                    );
                }

                // Filtrar deducciones válidas si permitimos parciales
                const validDeductions = config.allowPartial
                    ? validatedDeductions.filter(d =>
                        !stockValidationErrors.some(e => e.batchId === d.batchId)
                    )
                    : validatedDeductions;

                if (validDeductions.length === 0) {
                    throw new DatabaseError(
                        DB_ERROR_CODES.VALIDATION_ERROR,
                        'No hay deducciones válidas para procesar después de validación',
                        { operationId, stockValidationErrors }
                    );
                }

                // ═══════════════════════════════════════════════════════════
                // SUBFASE 1.2: AGRUPAR DEDUCCIONES POR LOTE (Consolidar)
                // ═══════════════════════════════════════════════════════════
                // Si un lote aparece múltiples veces, sumamos las cantidades
                const consolidatedDeductions = new Map();

                for (const deduction of validDeductions) {
                    const existing = consolidatedDeductions.get(deduction.batchId) || {
                        batchId: deduction.batchId,
                        totalQuantity: 0,
                        reasons: []
                    };

                    existing.totalQuantity += deduction.quantity;
                    existing.reasons.push(deduction.reason);
                    consolidatedDeductions.set(deduction.batchId, existing);
                }

                // ═══════════════════════════════════════════════════════════
                // SUBFASE 1.3: APLICAR DEDUCCIONES (Batch Updates)
                // ═══════════════════════════════════════════════════════════
                if (config.dryRun) {
                    Logger.log(`[DRY RUN] Se procesarían ${consolidatedDeductions.size} lotes`);
                } else {
                    for (const [batchId, consolidated] of consolidatedDeductions) {

                        // --- INICIO CAMBIO PARA AUDITORÍA (RACE CONDITION FIX) ---

                        // 1. Obtenemos la versión FRESCA de la BD, ignorando el snapshot de memoria inicial
                        const freshBatch = await db.table(STORES.PRODUCT_BATCHES).get(batchId);

                        // Seguridad: Si el lote desapareció en medio de la transacción
                        if (!freshBatch) {
                            throw new DatabaseError(DB_ERROR_CODES.NOT_FOUND, `El lote ${batchId} fue eliminado durante la transacción.`);
                        }

                        // 2. Validación de seguridad de último milisegundo
                        // Si el stock fresco es menor a lo que queremos deducir, abortamos para evitar negativos
                        if (config.validateStock && (freshBatch.stock + config.tolerance) < consolidated.totalQuantity) {
                            throw new DatabaseError(
                                DB_ERROR_CODES.CONSTRAINT_VIOLATION,
                                `RACE CONDITION DETECTADA: El stock del lote cambió durante el proceso. (Actual: ${freshBatch.stock}, Requerido: ${consolidated.totalQuantity})`
                            );
                        }

                        // 3. Usamos freshBatch para el cálculo final
                        const newStock = Math.max(0, freshBatch.stock - consolidated.totalQuantity);

                        // --- FIN CAMBIO ---

                        const updatedBatch = {
                            ...freshBatch, // Usamos freshBatch, no batch del snapshot
                            stock: newStock,
                            isActive: newStock > config.tolerance,
                            lastDeductionAt: new Date().toISOString(),
                            lastDeductionReason: consolidated.reasons.join('; ')
                        };

                        // Persistir en BD
                        await db.table(STORES.PRODUCT_BATCHES).put(updatedBatch);

                        // Guardar en memoria para sincronización del padre (Subfase 1.4)
                        updatedBatchesMap.set(batchId, updatedBatch);
                        affectedProductIds.add(freshBatch.productId);

                        // ... (El resto del log sigue igual)
                        deductionSummary.push({
                            batchId,
                            sku: freshBatch.sku,
                            // ...
                        });
                    }
                }

                // ═══════════════════════════════════════════════════════════
                // 🔥 SUBFASE 1.4: SINCRONIZAR PRODUCTOS PADRE (OPTIMIZADO)
                // ═══════════════════════════════════════════════════════════
                const parentUpdateSummary = [];

                for (const productId of affectedProductIds) {
                    // 1. Filtro temprano en el motor de base de datos
                    const activeDbBatches = await db.table(STORES.PRODUCT_BATCHES)
                        .where('productId').equals(productId)
                        .filter(b => b.isActive === true && b.stock > 0)
                        .toArray();

                    // 2. Fusión de Estado (Verdad Absoluta en memoria)
                    const truthMap = new Map();

                    for (const b of activeDbBatches) {
                        if (b && b.id) truthMap.set(b.id, b);
                    }

                    // Sobrescribir con las modificaciones de la transacción actual
                    for (const [batchId, memoryBatch] of updatedBatchesMap.entries()) {
                        if (String(memoryBatch.productId) === String(productId)) {
                            truthMap.set(batchId, memoryBatch);
                        }
                    }

                    // 3. Cálculo de stock aritmético directo O(K)
                    let totalStock = 0;
                    let activeBatchesCount = 0;

                    for (const b of truthMap.values()) {
                        const stockVal = Number(b.stock);
                        const isActuallyActive = Boolean(b.isActive) && !isNaN(stockVal) && stockVal > config.tolerance;

                        // Ignoramos lotes que acaban de morir o vaciarse en esta transacción
                        if (isActuallyActive) {
                            totalStock += stockVal;
                            activeBatchesCount++;
                        }
                    }

                    // 4. Actualizar producto padre
                    const product = await db.table(STORES.MENU).get(productId);

                    if (!product) {
                        Logger.warn(`⚠️ Producto padre ${productId} no encontrado. Saltando sincronización.`);
                        continue;
                    }

                    if (product.trackStock) {
                        const stockBefore = product.stock || 0;

                        if (!config.dryRun) {
                            await db.table(STORES.MENU).update(productId, {
                                stock: totalStock,
                                isActive: product.isActive !== false,
                                updatedAt: new Date().toISOString()
                            });
                        }

                        parentUpdateSummary.push({
                            productId,
                            name: product.name,
                            stockBefore,
                            stockAfter: totalStock,
                            activeBatches: activeBatchesCount
                        });
                    }
                }

                // ═══════════════════════════════════════════════════════════
                // FASE 2: RESULTADO Y MÉTRICAS
                // ═══════════════════════════════════════════════════════════
                const duration = Date.now() - startTime;

                const result = {
                    success: true,
                    operationId,
                    dryRun: config.dryRun,
                    metrics: {
                        duration,
                        deductionsProcessed: validDeductions.length,
                        deductionsSkipped: validatedDeductions.length - validDeductions.length,
                        batchesUpdated: consolidatedDeductions.size,
                        productsUpdated: affectedProductIds.size,
                        validationErrors: stockValidationErrors.length
                    }
                };

                // Agregar logs detallados si está activado
                if (config.logDetails) {
                    result.details = {
                        deductions: deductionSummary,
                        parents: parentUpdateSummary,
                        errors: stockValidationErrors
                    };
                }

                // Log de auditoría
                Logger.log(`✅ [${operationId}] Deducciones procesadas en ${duration}ms:`, {
                    batches: consolidatedDeductions.size,
                    products: affectedProductIds.size,
                    dryRun: config.dryRun
                });

                if (stockValidationErrors.length > 0) {
                    Logger.warn(`⚠️ [${operationId}] ${stockValidationErrors.length} deducciones omitidas por validación`);
                }

                return result;
            });

        } catch (error) {
            // Logging de error con contexto completo
            Logger.error(`❌ [${operationId}] Error procesando deducciones:`, {
                error: error.message,
                deductions: validatedDeductions.length,
                duration: Date.now() - startTime
            });

            // Si ya es un DatabaseError, lo re-lanzamos
            if (error.name === 'DatabaseError') {
                throw error;
            }

            // Convertir errores de Dexie en DatabaseError
            throw handleDexieError(error, `Process Batch Deductions [${operationId}]`);
        }
    },

    /**
     * Busca un producto por código de barras exacto.
     * Filtra productos inactivos.
     */
    async searchByBarcode(barcode) {
        try {
            if (!barcode) return null;

            const product = await db.table(STORES.MENU)
                .where('barcode').equals(barcode)
                .first();

            // Validación simple de estado
            if (product && product.isActive !== false) {
                return product;
            }
            return null;

        } catch (error) {
            throw handleDexieError(error, 'Search Barcode');
        }
    },

    /**
     * Búsqueda FLEXIBLE: Nombre (contiene), Código o SKU.
     */
    async searchProducts(term, limit = 50) {
        const results = await searchProductsInDB(term);
        return results.slice(0, limit);
    },

    /**
     * Búsqueda avanzada por SKU de variante (Lote).
     * Retorna un "Producto Híbrido": El padre con los datos (precio/costo) de la variante.
     * Vital para el POS cuando escanean una variante específica.
     */
    async searchProductBySKU(sku) {
        try {
            return await db.transaction('r', [db.table(STORES.PRODUCT_BATCHES), db.table(STORES.MENU)], async () => {
                // 1. Buscar el lote por SKU
                const batch = await db.table(STORES.PRODUCT_BATCHES)
                    .where('sku').equals(sku)
                    .first();

                if (!batch) return null;

                // 2. Buscar al padre
                const product = await db.table(STORES.MENU).get(batch.productId);

                if (product && product.isActive !== false) {
                    // 3. Retornar fusión (Parent + Variant Data)
                    return {
                        ...product,
                        price: batch.price, // Precio de la variante manda
                        cost: batch.cost,
                        stock: batch.stock, // Stock específico de la variante (opcional, según tu lógica de UI)
                        isVariant: true,
                        batchId: batch.id,
                        skuDetected: batch.sku,
                        variantName: `${batch.attributes?.talla || ''} ${batch.attributes?.color || ''}`.trim()
                    };
                }
                return null;
            });

        } catch (error) {
            throw handleDexieError(error, 'Search SKU');
        }
    },

        /**
     * Obtiene lotes que vencen antes de una fecha límite.
     * Usa rangos de índices de Dexie para máxima velocidad.
     * 
     * FASE 5: Eliminación de Memory Scans
     * Usa índice [activeStockStatus+alertTargetDate] en lugar de toArray().filter()
     */
    async getExpiringBatches(limitDateIsoString) {
        try {
            // Construir la query utilizando el índice compuesto optimizado O(1)
            return await db.table(STORES.PRODUCT_BATCHES)
                .where('[activeStockStatus+alertTargetDate]')
                .between([1, Dexie.minKey], [1, limitDateIsoString])
                .toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get Expiring Batches');
        }
    },

    async getActiveBatchesNeedingExpiryReview() {
        try {
            const activeBatches = await db.table(STORES.PRODUCT_BATCHES)
                .where('activeStockStatus')
                .equals(1)
                .toArray();
            return activeBatches.filter((batch) => {
                if (batch?.activeStockStatus !== 1 || isBatchArchived(batch)
                    || batch?.isActive === false) return false;
                const expiryDate = batch?.expiryDate ?? batch?.expiry_date ?? null;
                const targetDate = batch?.alertTargetDate ?? batch?.alert_target_date ?? null;
                const invalidDate = (expiryDate && !extractCalendarDate(expiryDate))
                    || (targetDate && !extractCalendarDate(targetDate));
                return !expiryDate || invalidDate;
            });
        } catch (error) {
            throw handleDexieError(error, 'Get Batches Missing Expiry Date');
        }
    },

    /**
     * Obtiene productos activos con stock usando el índice optimizado.
     * 
     * FASE 5: Eliminación de Memory Scans
     * Reemplaza: await db.products.toArray().filter(p => p.isActive && p.stock > 0)
     */
    async getActiveProductsWithStock() {
        try {
            return await db.table(STORES.MENU)
                .where('activeStockStatus')
                .equals(1)
                .toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get Active Products With Stock');
        }
    },

    /**
     * Obtiene productos por categoría con stock usando índice compuesto.
     * 
     * FASE 5: Eliminación de Memory Scans
     * Usa índice [categoryId+activeStockStatus] en lugar de filtrar en memoria
     */
    async getProductsByCategoryWithStock(categoryId) {
        try {
            return await db.table(STORES.MENU)
                .where('[categoryId+activeStockStatus]')
                .equals([categoryId, 1])
                .toArray();
        } catch (error) {
            throw handleDexieError(error, 'Get Products By Category With Stock');
        }
    },

    /**
     * Verifica si un código de barras ya existe (para validaciones de formularios).
     * Excluye el ID actual si se está editando.
     */
    async isBarcodeTaken(barcode, currentId = null) {
        try {
            return (await findLocalBarcodeConflicts(barcode, currentId)).length > 0;
        } catch (error) {
            throw handleDexieError(error, 'Check Barcode');
        }
    },

        /**
     * Guarda un lote de producción y descuenta atómicamente la materia prima (Ingredientes).
     */
    async saveProductionBatchAndSync(batchData, recipe) {
        try {
            return await db.transaction('rw', [STORES.PRODUCT_BATCHES, STORES.MENU], async () => {
                const deductions = [];
                let rawMaterialsCost = 0;

                // 1. Calcular y verificar disponibilidad de materia prima (FIFO)
                for (const item of recipe) {
                    const requiredQty = Number(item.quantity) * Number(batchData.stock);
                    let remainingQty = requiredQty;

                    const batches = await db.table(STORES.PRODUCT_BATCHES)
                        .where('productId').equals(getRecipeIngredientId(item))
                        .toArray();

                    // Filtrar activos y ordenar del más viejo al más nuevo
                    const activeBatches = batches
                        .filter(b => b.isActive && b.stock > 0)
                        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

                    for (const b of activeBatches) {
                        if (remainingQty <= 0.0001) break;
                        const toDeduct = Math.min(remainingQty, b.stock);

                        deductions.push({
                            batchId: b.id,
                            quantity: toDeduct,
                            reason: `Producción lote: ${batchData.id}`
                        });

                        remainingQty -= toDeduct;
                        rawMaterialsCost += (toDeduct * b.cost);
                    }

                    // Si se agota el inventario del ingrediente antes de cubrir la receta
                    if (remainingQty > 0.0001) {
                        const ingrediente = await db.table(STORES.MENU).get(getRecipeIngredientId(item));
                        throw new DatabaseError(
                            DB_ERROR_CODES.CONSTRAINT_VIOLATION,
                            `Stock insuficiente para producir. Faltan ${remainingQty.toFixed(2)} unidades del ingrediente: ${ingrediente?.name || 'Desconocido'}.`
                        );
                    }
                }

                // 2. Ejecutar deducciones usando tu propio motor robusto
                if (deductions.length > 0) {
                    await this.processBatchDeductions(deductions, { validateStock: true });
                }

                // 3. Guardar el lote del producto terminado y sincronizar
                await this.saveBatchAndSyncProduct(batchData);

                return { success: true, rawMaterialsCost };
            });
        } catch (error) {
            throw handleDexieError(error, 'Save Production Batch');
        }
    }
};
