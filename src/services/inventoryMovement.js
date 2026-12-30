import { db } from './db/dexie';
import {
  loadData,
  queryByIndex,
  queryBatchesByProductIdAndActive,
  saveBatchAndSyncProductSafe,
  searchProductByBarcode,
  searchProductBySKU,
  STORES
} from './database';
import { getAvailableStock, getCommittedStock } from './db/utils';
import Logger from './Logger';
import {
  BATCH_MANAGER_PAGE_SIZE,
  queryBatchManagerPage,
  queryBatchManagerSnapshot,
  queryBatchManagerSummary
} from './products/batchManagerQueries';

const parseDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const sortByFifo = (a, b) => {
  const aCreatedAt = parseDate(a?.createdAt)?.getTime() ?? 0;
  const bCreatedAt = parseDate(b?.createdAt)?.getTime() ?? 0;
  return aCreatedAt - bCreatedAt;
};

export const loadBatchesForManager = async (productId, options = {}) => {
  if (!productId) {
    return {
      items: [],
      nextCursor: null,
      hasMore: false,
      requestedLimit: options.pageSize || BATCH_MANAGER_PAGE_SIZE,
      summary: {
        totalRecords: 0,
        activeRecords: 0,
        archivedRecords: 0,
        totalPhysicalStock: 0,
        totalAvailableStock: 0,
        totalCommittedStock: 0,
        inventoryValue: 0
      }
    };
  }
  return db.transaction('r', STORES.MENU, STORES.PRODUCT_BATCHES, async () => {
    const [product, snapshot] = await Promise.all([
      db.table(STORES.MENU).get(productId),
      queryBatchManagerSnapshot({ productId, status: 'all', ...options })
    ]);
    return { ...snapshot, product: product ?? null };
  });
};

export const loadNextBatchManagerPage = async (productId, options = {}) => (
  queryBatchManagerPage({ productId, status: 'all', ...options })
);

export const loadBatchManagerSummary = queryBatchManagerSummary;

export const sortBatchesByStrategy = (batches = [], strategy = 'fifo') => {
  const normalizedStrategy = String(strategy || 'fifo').toLowerCase();
  const isFefo = normalizedStrategy === 'fefo';

  return [...batches].sort((a, b) => {
    if (isFefo) {
      const aExpiry = parseDate(a?.alertTargetDate || a?.expiryDate);
      const bExpiry = parseDate(b?.alertTargetDate || b?.expiryDate);

      // Ambos tienen fecha: comparar por caducidad
      if (aExpiry && bExpiry) {
        return aExpiry.getTime() - bExpiry.getTime();
      }
      // Solo uno tiene fecha: priorizar el que tiene fecha (más urgente)
      if (aExpiry || bExpiry) {
        return aExpiry ? -1 : 1;
      }
      // Ninguno tiene fecha: fallback a FIFO por createdAt
    }

    return sortByFifo(a, b);
  });
};

const ensureBatchBelongsToProduct = (batch, productId) => {
  if (!batch) {
    throw new Error('Lote no encontrado.');
  }

  if (batch.productId !== productId) {
    throw new Error('El lote no pertenece al producto seleccionado.');
  }
};

export const loadBatchesForProduct = async (productId, options = {}) => {
  if (!productId) return [];

  const { onlyActive = false, includeArchived = true } = options;
  const batches = await queryByIndex(STORES.PRODUCT_BATCHES, 'productId', productId);
  let result = Array.isArray(batches) ? batches : [];

  if (onlyActive) {
    result = result.filter((batch) => batch?.isActive && getAvailableStock(batch) > 0);
  }

  if (!includeArchived) {
    result = result.filter((batch) => !batch?.isArchived);
  }

  return result;
};

export const scanProductFast = async (barcode) => {
  if (!barcode) return null;

  try {
    let product = await searchProductByBarcode(barcode);
    if (!product) {
      product = await searchProductBySKU(barcode);
    }

    if (!product) return null;
    if (product?.isVariant || product?.batchId) {
      if (!product?.batchId) return product;

      const batchSnapshot = await loadData(STORES.PRODUCT_BATCHES, product.batchId);
      if (!batchSnapshot) return product;

      return {
        ...product,
        stock: getAvailableStock(batchSnapshot),
        committedStock: getCommittedStock(batchSnapshot)
      };
    }
    if (!product?.batchManagement?.enabled) return product;

    const activeBatches = await queryBatchesByProductIdAndActive(product.id, true);
    const availableBatches = (activeBatches || [])
      .filter((batch) => getAvailableStock(batch) > 0 && batch?.isActive !== false);

    if (availableBatches.length === 0) return product;

    const expirationRequiresFefo =
      product?.expirationMode === 'STRICT' || product?.expirationMode === 'SHELF_LIFE';
    const configuredStrategy = product?.batchManagement?.selectionStrategy;
    const strategy = expirationRequiresFefo ? 'fefo' : (configuredStrategy || 'fifo');
    const [selectedBatch] = sortBatchesByStrategy(availableBatches, strategy);

    if (!selectedBatch) return product;

    return {
      ...product,
      price: parseFloat(selectedBatch.price) || product.price,
      cost: parseFloat(selectedBatch.cost) || product.cost,
      batchId: selectedBatch.id,
      stock: getAvailableStock(selectedBatch)
    };
  } catch (error) {
    Logger.error('Error en Fast Scan:', error);
    return null;
  }
};

export const updateProductBatch = async (productId, batchId, patch = {}) => {
  const existingBatch = await loadData(STORES.PRODUCT_BATCHES, batchId);
  ensureBatchBelongsToProduct(existingBatch, productId);

  const updatedBatch = {
    ...existingBatch,
    ...patch,
    id: existingBatch.id,
    productId: existingBatch.productId,
    updatedAt: new Date().toISOString()
  };

  if (Object.prototype.hasOwnProperty.call(patch, 'expiryDate') && patch.expiryDate === '') {
    updatedBatch.expiryDate = null;
  }

  const result = await saveBatchAndSyncProductSafe(updatedBatch);
  if (!result?.success) {
    throw result?.error || new Error(result?.message || 'No se pudo actualizar el lote.');
  }

  return updatedBatch;
};

export const removeProductBatch = async (productId, batchId) => {
  const existingBatch = await loadData(STORES.PRODUCT_BATCHES, batchId);
  ensureBatchBelongsToProduct(existingBatch, productId);

  const archivedBatch = {
    ...existingBatch,
    isActive: false,
    isArchived: true,
    deletedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const result = await saveBatchAndSyncProductSafe(archivedBatch);
  if (!result?.success) {
    throw result?.error || new Error(result?.message || 'No se pudo archivar el lote.');
  }

  return archivedBatch;
};
