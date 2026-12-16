import { db, STORES } from '../db/dexie';
import { POS_SYNC_STORES, OUTBOX_STATUS, CONFLICT_STATUS, SYNC_ENTITY_TYPES, getLicenseKeyFromDetails } from '../sync/syncConstants';
import { useAppStore } from '../../store/useAppStore';
import {
  createProductWithInitialInventorySafe,
  loadData,
  loadDataPaginated,
  saveBatchAndSyncProductSafe,
  saveImageToDB,
  softDeleteWithCascadeSafe,
  updateProductSafe
} from '../database';
import { categoriesRepository } from '../db/general';
import { generateID } from '../utils';
import { calculateShelfLifeTargetDate } from '../../utils/expirationPolicy';
import {
  isSpecialPharmacyProduct,
  hasChangedConfirmedClassification,
  pharmacyLegacyIndicators,
  getPharmacyClassification,
  requiresConfirmedMedicineClassification,
  PHARMACY_CLASSIFICATION_REQUIRED_FOR_ACTIVATION
} from '../../utils/pharmacyClassification';
import {
  cloudBatchToLocal,
  cloudCategoryToLocal,
  cloudProductToLocal,
  isCompleteCloudBatchProjection,
  isCompleteCloudProductProjection,
  markProductSyncConflict,
  normalizeNameKey,
  normalizeSkuKey
} from './productMapper';
import { syncConflictService } from '../sync/syncConflictService';
import { PRODUCT_SYNC_STATUS } from './productConstants';
import { createProductCatalogSyncError } from './productCatalogSyncDiagnostics';
import { reconcileActiveTableReservations } from '../sales/tableReservationReconciliation';
import { getTableReservationProductQuantities } from '../sales/inventoryFlow';
import { isRestaurantCloudTableShadow, isRestaurantCloudTableTerminal } from '../restaurant/restaurantCloudTableGuards';
import { hasBatchChangedSinceSnapshot } from './batchEditSnapshot';
import { isBatchArchived } from './batchStatus';
import { normalizeExpirationDateCorrectionPatch } from '../expirationDateCorrection';
import { activeIngredientRepository, cloudActiveIngredientToLocal } from '../pharmacy/activeIngredientRepository';
import { laboratoryRepository, cloudLaboratoryToLocal } from '../pharmacy/laboratoryRepository';
import {
  getCompositionRows,
  normalizeActiveIngredientEquivalenceKey,
  normalizePharmacyComposition
} from '../pharmacy/pharmacyComposition';
import { assertValidRecipeReferences, getIngredientDefaultUnit, getRecipeIngredientId } from '../../utils/ingredientConfiguration';
import { resolveBusinessType } from '../../utils/businessType';

const nowIso = () => new Date().toISOString();
const isProtectedMedicine = (product) => {
  const p = getPharmacyClassification(product);
  return (p.recorded && p.kind === 'medicine')
    || product?.requiresPrescription === true
    || ['controlled', 'antibiotic', 'prescription'].includes(product?.prescriptionType);
};

const createLocalMutationSync = (sync = {}) => ({
  ...sync,
  syncStatus: sync.syncStatus || PRODUCT_SYNC_STATUS.LOCAL,
  lastSyncedAt: null,
  pendingOperationId: sync.pendingOperationId ?? null,
  localMutationId: sync.localMutationId || generateID('mutation'),
  conflictReason: null
});

const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const ensureOpen = async () => {
  if (!db.isOpen()) await db.open();
};

const isDeletedCatalogRecord = (record) => Boolean(
  record?.deletedAt || record?.deletedTimestamp || record?.deleted_at || record?.deleted_timestamp
);
const isActiveCatalogRecord = (record) => record?.id && record.isActive !== false && !isDeletedCatalogRecord(record);
const getCatalogServerVersion = (record) => {
  const version = Number(record?.server_version ?? record?.serverVersion);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
};

const isUnsyncedCatalogRecord = (record) => {
  if (!record?.id || isDeletedCatalogRecord(record)) return false;
  return (
    record.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED ||
    !record.serverVersion ||
    !record.lastSyncedAt
  );
};

// Guard catalog edits that would silently orphan an active recipe (Free/Local).
const assertIngredientChangeDoesNotBreakRecipes = async (current, next = null, beforeAccess = null) => {
  if (!current?.id || current.productType !== 'ingredient') return;
  const unavailable = !next || next.isActive === false || next.deletedAt || next.deletedTimestamp
    || next.productType !== 'ingredient' || next.trackStock === false;
  const unitChanged = next && getIngredientDefaultUnit(current) !== getIngredientDefaultUnit(next);
  if (!unavailable && !unitChanged) return;
  beforeAccess?.();
  const dependent = await db.table(STORES.MENU).filter((dish) => (
    dish.id !== current.id && dish.productType === 'sellable'
    && dish.isActive !== false && !dish.deletedAt && !dish.deletedTimestamp
    && Array.isArray(dish.recipe)
    && dish.recipe.some((component) => getRecipeIngredientId(component) === current.id)
  )).first();
  beforeAccess?.();
  if (dependent) {
    throw new Error(`El insumo "${current.name}" se utiliza en la receta "${dependent.name}". Modifica primero esa receta.`);
  }
};

const markLocalDeletionPending = async (storeName, id) => {
  await ensureOpen();
  await db.table(storeName).update(id, {
    syncStatus: PRODUCT_SYNC_STATUS.LOCAL,
    lastSyncedAt: null,
    pendingOperationId: null,
    localMutationId: generateID('mutation'),
    conflictReason: null,
    deletionPending: true
  });
};

const getDeletionStore = (entityType) => {
  if (entityType === 'category') return STORES.DELETED_CATEGORIES;
  if (entityType === 'product_batch') return STORES.PRODUCT_BATCHES;
  return STORES.DELETED_MENU;
};

const validateCategoryNameUnique = async (category) => {
  const displayName = String(category?.name || '').trim();
  const comparisonName = displayName.replace(/\s+/g, '').toLowerCase();
  const existing = await db.table(STORES.CATEGORIES)
    .filter((row) => String(row.name || '').replace(/\s+/g, '').toLowerCase() === comparisonName && row.isActive !== false)
    .first();

  if (existing && existing.id !== category.id) {
    throw new Error('Ya existe una categoria activa con este nombre.');
  }
};

const normalizeProductPharmacyComposition = async (productData, beforeAccess = null) => {
  beforeAccess?.();
  const metadata = productData?.metadata || {};
  const pharmacy = metadata.pharmacy || productData?.pharmacy || {};
  if (!Object.hasOwn(pharmacy, 'composition') || pharmacy.composition === null) return productData;
  const composition = normalizePharmacyComposition(pharmacy.composition);
  if (!composition) throw new Error('PHARMACY_COMPOSITION_INVALID');

  beforeAccess?.();
  const existingProduct = productData?.id ? await db.table(STORES.MENU).get(productData.id) : null;
  beforeAccess?.();
  const existingIngredientIds = new Set(getCompositionRows(existingProduct).map((row) => row.activeIngredientId));

  const activeIngredients = [];
  for (const component of composition.activeIngredients) {
    beforeAccess?.();
    const record = await activeIngredientRepository.getById(component.activeIngredientId);
    beforeAccess?.();
    if (!record) throw new Error('PHARMACY_ACTIVE_INGREDIENT_REFERENCE_MISSING');
    if (record.isActive === false && !existingIngredientIds.has(record.id)) {
      throw new Error('PHARMACY_ACTIVE_INGREDIENT_ARCHIVED');
    }
    const nameKey = normalizeActiveIngredientEquivalenceKey(record.name);
    if (nameKey !== normalizeActiveIngredientEquivalenceKey(component.name)) {
      throw new Error('PHARMACY_ACTIVE_INGREDIENT_NAME_MISMATCH');
    }
    activeIngredients.push({ ...component, name: record.name });
  }
  const nextComposition = { version: composition.version, activeIngredients };
  const nextPharmacy = { ...pharmacy, composition: nextComposition };
  return {
    ...productData,
    metadata: { ...metadata, pharmacy: nextPharmacy },
    ...(productData.pharmacy ? { pharmacy: nextPharmacy } : {})
  };
};

const applySyncFields = async (storeName, id, sync = {}) => {
  if (!id || Object.keys(sync).length === 0) return;
  await ensureOpen();
  await db.table(storeName).update(id, sync);
};

export const productLocalRepository = {
  async findSkuConflicts(sku, { excludeBatchIds = [], excludeProductIds = [] } = {}) {
    const skuKey = normalizeSkuKey(sku);
    if (!skuKey) return [];

    await ensureOpen();
    const [products, batches] = await Promise.all([
      db.table(STORES.MENU).toArray(),
      db.table(STORES.PRODUCT_BATCHES).toArray()
    ]);
    const excludedBatchIds = new Set(excludeBatchIds);
    const excludedProductIds = new Set(excludeProductIds);
    const isDeleted = (record) => Boolean(
      record?.deletedAt || record?.deleted_at || record?.deletedTimestamp || record?.deleted_timestamp
    );

    return [
      ...products
        .filter((product) => !isDeleted(product)
          && !excludedProductIds.has(product.id)
          && normalizeSkuKey(product.skuNormalized || product.sku_normalized || product.skuKey || product.sku) === skuKey)
        .map((product) => ({ entityType: 'product', id: product.id })),
      ...batches
        .filter((batch) => !isDeleted(batch)
          && !excludedBatchIds.has(batch.id)
          && normalizeSkuKey(batch.skuKey || batch.sku_key || batch.sku) === skuKey)
        .map((batch) => ({ entityType: 'batch', id: batch.id, productId: batch.productId || batch.product_id }))
    ];
  },

  async listProductsPage(options = {}) {
    return loadDataPaginated(STORES.MENU, options);
  },

  async getAssortmentCatalogSnapshot({ maxProducts = 5000, maxCategories = 500 } = {}) {
    await ensureOpen();
    const productLimit = Math.min(Math.max(Number(maxProducts) || 5000, 1), 5000);
    const categoryLimit = Math.min(Math.max(Number(maxCategories) || 500, 1), 500);
    const [productRows, categoryRows] = await Promise.all([
      db.table(STORES.MENU)
        .filter((row) => Boolean(row?.id)
          && !row?.deletedAt && !row?.deletedTimestamp && !row?.deleted_at && !row?.deleted_timestamp)
        .limit(productLimit + 1)
        .toArray(),
      db.table(STORES.CATEGORIES)
        .filter((row) => Boolean(row?.id))
        .limit(categoryLimit + 1)
        .toArray()
    ]);

    const productsTruncated = productRows.length > productLimit;
    const categoriesTruncated = categoryRows.length > categoryLimit;
    const products = productRows.slice(0, productLimit);
    const categories = categoryRows.slice(0, categoryLimit);

    return {
      source: 'local_tenant_catalog',
      products,
      categories,
      productsTruncated,
      categoriesTruncated,
      complete: !productsTruncated && !categoriesTruncated
    };
  },

  async listCategories() {
    return categoriesRepository.getActiveCategories();
  },

  async getCategoryProductCounts(categoryIds = []) {
    await ensureOpen();
    const requestedIds = Array.isArray(categoryIds) ? categoryIds : [];
    const ids = [...new Set(requestedIds.filter((id) => typeof id === 'string' && id.trim()))];
    const idSet = new Set(ids);
    const counts = Object.fromEntries(ids.map((id) => [id, 0]));
    if (ids.length === 0) return counts;

    const products = await db.table(STORES.MENU)
      .where('categoryId')
      .anyOf(ids)
      .toArray();

    for (const product of products) {
      const categoryId = product?.categoryId ?? product?.category_id;
      if (!product?.id || !idSet.has(categoryId)) continue;
      if (product.deletedAt || product.deletedTimestamp || product.deleted_at || product.deleted_timestamp) continue;
      counts[categoryId] += 1;
    }

    return counts;
  },

  async getCategoryById(categoryId) {
    if (!categoryId) return null;
    return loadData(STORES.CATEGORIES, categoryId);
  },

  async getDeletedCategoryById(categoryId) {
    if (!categoryId) return null;
    await ensureOpen();
    return db.table(STORES.DELETED_CATEGORIES).get(categoryId);
  },

  async getProductById(productId) {
    if (!productId) return null;
    return loadData(STORES.MENU, productId);
  },

  async getProductSnapshotById(productId) {
    if (!productId) return null;
    await ensureOpen();
    return db.table(STORES.MENU).get(productId);
  },

  async getProductDeletionTombstoneById(productId) {
    if (!productId) return null;
    await ensureOpen();
    return db.table(STORES.DELETED_MENU).get(productId);
  },

  async getBatchById(batchId) {
    if (!batchId) return null;
    return loadData(STORES.PRODUCT_BATCHES, batchId);
  },

  async getBatchSnapshotById(batchId) {
    if (!batchId) return null;
    await ensureOpen();
    return db.table(STORES.PRODUCT_BATCHES).get(batchId);
  },

  async getInventoryEventForOperation(operationId) {
    if (!operationId) return null;
    await ensureOpen();
    return db.table(STORES.INVENTORY_EVENTS).get(`inventory-entry:${operationId}`);
  },

  async getBatchesByProductId(productId) {
    if (!productId) return [];
    await ensureOpen();
    return db.table(STORES.PRODUCT_BATCHES).where('productId').equals(productId).toArray();
  },

  async getCatalogRecordForSync(entityType, entityId) {
    if (!entityId) return null;
    await ensureOpen();
    const activeStore = entityType === SYNC_ENTITY_TYPES.LABORATORY ? STORES.LABORATORIES
      : entityType === SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT
      ? STORES.ACTIVE_INGREDIENTS
      : (entityType === 'category'
        ? STORES.CATEGORIES
        : (entityType === 'product_batch' ? STORES.PRODUCT_BATCHES : STORES.MENU));
    const active = await db.table(activeStore).get(entityId);
    if (active) return active;
    if ([SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT, SYNC_ENTITY_TYPES.LABORATORY].includes(entityType)) return null;
    return db.table(getDeletionStore(entityType)).get(entityId);
  },

  async saveCategoryLocal(categoryData, sync = {}) {
    await ensureOpen();
    const isNew = !categoryData.id;
    const mutationSync = createLocalMutationSync(sync);
    const payload = {
      ...categoryData,
      ...mutationSync,
      id: categoryData.id || generateID('cat'),
      name: String(categoryData.name || '').trim(),
      color: categoryData.color || '#cccccc',
      sortOrder: toNumber(categoryData.sortOrder, 0),
      isActive: categoryData.isActive !== false,
      createdAt: categoryData.createdAt || (isNew ? nowIso() : undefined),
      updatedAt: nowIso()
    };

    // Serialize the name check and write across connections sharing this database.
    await db.transaction('rw', db.table(STORES.CATEGORIES), async () => {
      await validateCategoryNameUnique(payload);
      await db.table(STORES.CATEGORIES).put(payload);
    });
    return payload;
  },

  async deleteCategoryLocal(categoryId, sync = null) {
    if (sync) {
      await ensureOpen();
      const mutationSync = createLocalMutationSync(sync);
      await db.table(STORES.CATEGORIES).update(categoryId, {
        ...mutationSync,
        isActive: false,
        deletedAt: nowIso(),
        updatedAt: nowIso()
      });
      await db.table(STORES.MENU)
        .where('categoryId')
        .equals(categoryId)
        .modify({ categoryId: '', syncStatus: sync.syncStatus || PRODUCT_SYNC_STATUS.PENDING });
      return { success: true };
    }

    const result = await softDeleteWithCascadeSafe(STORES.CATEGORIES, STORES.DELETED_CATEGORIES, categoryId, {
      reason: 'Eliminada desde Catalogo de Productos',
      cascade: {
        updates: [{ store: STORES.MENU, index: 'categoryId', value: categoryId, field: 'categoryId', setTo: '' }]
      }
    });
    if (result?.success) await markLocalDeletionPending(STORES.DELETED_CATEGORIES, categoryId);
    return result;
  },

  async prepareProduct(productData, existingProduct = null, {
    beforeAccess = null, beforeImageWrite = null
  } = {}) {
    beforeAccess?.();
    productData = { ...(await normalizeProductPharmacyComposition(productData, beforeAccess)) };
    beforeAccess?.();
    const classification = getPharmacyClassification(productData);
    if (classification.recorded && classification.status === 'confirmed') {
      productData = { ...productData, ...pharmacyLegacyIndicators(productData) };
    }
    const editing = Boolean(existingProduct?.id && !existingProduct?.isNew);
    let hydratedExisting = null;
    if (editing) {
      if (existingProduct?.name || existingProduct?.createdAt || existingProduct?.serverVersion) {
        hydratedExisting = existingProduct;
      } else {
        beforeAccess?.();
        hydratedExisting = (await loadData(STORES.MENU, existingProduct.id)) || existingProduct;
        beforeAccess?.();
      }
    }

    if (editing) {
      const persistedRubro = hydratedExisting?.rubroContext
        ?? hydratedExisting?.rubro_context
        ?? hydratedExisting?.metadata?.rubro_context
        ?? hydratedExisting?.metadata?.rubroContext;
      const hasPersistedRubro = String(persistedRubro ?? '').trim() !== '';
      const persistedResolution = resolveBusinessType(persistedRubro);
      const requestedResolution = resolveBusinessType(
        productData.rubroContext ?? productData.rubro_context
      );

      const requestedRubro = productData.rubroContext ?? productData.rubro_context;
      const requestsRubroChange = requestedResolution.status !== 'missing'
        && (persistedResolution.status === 'unknown'
          ? String(requestedRubro).trim() !== String(persistedRubro).trim()
          : requestedResolution.status === 'unknown' || requestedResolution.value !== persistedResolution.value);
      if (hasPersistedRubro && requestsRubroChange) {
        const error = new Error('El rubro de un producto guardado no se cambia desde la edición ordinaria. Conserva sus datos y solicita una revisión del producto.');
        error.code = 'PRODUCT_RUBRO_CHANGE_REQUIRES_REVIEW';
        error.persistedRubro = persistedRubro;
        error.requestedRubro = productData.rubroContext ?? productData.rubro_context ?? null;
        throw error;
      }

      if (!hasPersistedRubro) {
        // Older records have no evidence for an individual rubric. Editing
        // them must not silently classify them from the current business profile.
        delete productData.rubroContext;
        delete productData.rubro_context;
      } else if (persistedResolution.status === 'unknown') {
        productData.rubroContext = persistedRubro;
      } else {
        productData.rubroContext = persistedResolution.value;
      }
    } else {
      const requestedResolution = resolveBusinessType(
        productData.rubroContext ?? productData.rubro_context
      );
      if (requestedResolution.status === 'missing' || requestedResolution.status === 'unknown') {
        const error = new Error('Selecciona uno de los siete rubros disponibles antes de guardar el producto.');
        error.code = 'PRODUCT_RUBRO_REQUIRED';
        throw error;
      }
      productData.rubroContext = requestedResolution.value;
    }

    if (productData.laboratoryId) {
      beforeAccess?.();
      const lab = await laboratoryRepository.getById(productData.laboratoryId);
      beforeAccess?.();
      if (!lab) throw new Error('PHARMACY_LABORATORY_REFERENCE_MISSING');
      if (!lab.isActive && hydratedExisting?.laboratoryId !== lab.id && hydratedExisting?.laboratoryId !== productData.laboratoryId) {
        throw new Error('PHARMACY_LABORATORY_ARCHIVED');
      }
      const unchanged = hydratedExisting?.laboratoryId === lab.id || hydratedExisting?.laboratoryId === productData.laboratoryId;
      productData = { ...productData, laboratoryId: lab.id, laboratory: unchanged ? (hydratedExisting.laboratory ?? lab.name) : lab.name };
    }
    const productId = editing ? hydratedExisting.id : (productData.id || generateID('prod'));
    if (editing) {
      const currentRestricted = hydratedExisting.rubroContext === 'farmacia' || Boolean(hydratedExisting.metadata?.pharmacy);
      if (currentRestricted && hydratedExisting.requiresPrescription === true && productData.requiresPrescription === false) {
        throw new Error('No se permite quitar la exigencia histórica de receta.');
      }
      if (currentRestricted && hydratedExisting.prescriptionType === 'controlled' &&
          productData.prescriptionType && productData.prescriptionType !== 'controlled') {
        throw new Error('No se permite reducir el control histórico del medicamento.');
      }
      if (currentRestricted && hydratedExisting.prescriptionType === 'antibiotic' &&
          productData.prescriptionType && productData.prescriptionType !== 'antibiotic') {
        throw new Error('No se permite retirar el control histórico de antibióticos.');
      }
      if (hasChangedConfirmedClassification(hydratedExisting, productData)) {
        throw new Error('No se permite reclasificar un medicamento confirmado sin autorización sanitaria.');
      }
      await assertIngredientChangeDoesNotBreakRecipes(
        hydratedExisting, { ...hydratedExisting, ...productData }, beforeAccess
      );
    }
    if (productData.restaurantType === 'dish' || (Array.isArray(productData.recipe) && productData.recipe.length)) {
      const recipe = productData.recipe;
      if (!Array.isArray(recipe)) throw new Error('La receta no tiene un formato válido.');
      const ids = recipe.map(getRecipeIngredientId).filter(Boolean);
      beforeAccess?.();
      const ingredients = ids.length ? await db.table(STORES.MENU).bulkGet(ids) : [];
      beforeAccess?.();
      assertValidRecipeReferences(recipe, ingredients, {
        productId,
        licenseId: productData.licenseId || productData.license_id || null
      });
    }
    let image = productData.image;
    let pendingImage = null;

    if (productData.image instanceof File) {
      image = `img-${Date.now()}`;
      pendingImage = productData.image;
    } else if (!productData.image && !productData.imageRemoved && hydratedExisting?.image) {
      image = hydratedExisting.image;
    }

    const product = {
      ...productData,
      id: productId,
      image,
      updatedAt: nowIso(),
      trackStock: productData.trackStock !== false,
      batchManagement: productData.trackStock === false
        ? { ...(hydratedExisting?.batchManagement || {}), ...(productData.batchManagement || {}), enabled: false }
        : (productData.batchManagement || hydratedExisting?.batchManagement || { enabled: true, selectionStrategy: 'fifo' })
    };

    if (isSpecialPharmacyProduct(product)) product.isActive = false;

    delete product.quickVariants;
    delete product.apparelVariantDelta;
    delete product.imageRemoved;

    if (!editing) {
      Object.assign(product, {
        stock: 0,
        isActive: productData.isActive !== false && !isSpecialPharmacyProduct(productData),
        createdAt: nowIso()
      });
    }

    const cost = toNumber(productData.cost);
    const price = toNumber(productData.price);
    const stock = toNumber(productData.stock);
    const variants = Array.isArray(productData.quickVariants) ? productData.quickVariants : [];
    const apparelVariantDelta = productData.apparelVariantDelta || null;
    const recipe = productData.productType === 'sellable' && Array.isArray(productData.recipe) && productData.recipe.length > 0;
    const batches = [];

    if (!editing && !recipe && variants.length === 0 && stock > 0) {
      const initialCreatedAt = nowIso();
      const initialExpiryDate = productData.expirationMode === 'NONE'
        ? null
        : (productData.expiryDate || (
          productData.expirationMode === 'SHELF_LIFE'
            ? calculateShelfLifeTargetDate({
              baseDate: initialCreatedAt,
              shelfLifeValue: productData.shelfLifeValue,
              shelfLifeUnit: productData.shelfLifeUnit
            })
            : null
        ));

      batches.push({
        id: `batch-${productId}-initial`,
        productId,
        cost,
        price,
        stock,
        createdAt: initialCreatedAt,
        trackStock: true,
        isActive: true,
        status: 'active',
        notes: 'Stock Inicial',
        expiryDate: initialExpiryDate,
        alertTargetDate: initialExpiryDate,
        alertType: initialExpiryDate
          ? (productData.expirationMode === 'SHELF_LIFE' ? 'VIDA_UTIL_ESTIMADA' : 'CADUCIDAD_LEGAL')
          : null,
        manufacturerBatchId: productData.manufacturerBatchId || null,
        supplier: productData.supplier || null,
        sku: null,
        attributes: null
      });
    }

    if (!editing) {
      for (const variant of variants) {
        if (variant.talla && variant.color) {
        const hasStableBatchId = typeof variant.id === 'string' && variant.id.length > 0;
        batches.push({
          id: hasStableBatchId ? variant.id : generateID('batch'),
          productId,
          stock: toNumber(variant.stock),
          cost: toNumber(variant.cost, cost),
          price: toNumber(variant.price, price),
          sku: variant.sku || null,
          attributes: { talla: variant.talla || '', color: variant.color || '' },
          isActive: true,
          status: 'active',
          createdAt: hasStableBatchId ? (variant.createdAt || undefined) : nowIso(),
          notes: 'Ingreso rapido',
          trackStock: true,
          expiryDate: variant.expiryDate || productData.expiryDate || null,
          alertTargetDate: variant.alertTargetDate || productData.alertTargetDate || null,
          alertType: variant.alertType || productData.alertType || null,
          manufacturerBatchId: variant.manufacturerBatchId || productData.manufacturerBatchId || null
        });
        }
      }
    }

    if (pendingImage) {
      const assertImageWriteContext = () => {
        beforeAccess?.();
        beforeImageWrite?.({ product, batches, editing, apparelVariantDelta });
      };
      assertImageWriteContext();
      await saveImageToDB(image, pendingImage, { beforeWrite: assertImageWriteContext });
      assertImageWriteContext();
    }

    return {
      productId,
      product: editing ? { ...hydratedExisting, ...product } : product,
      batches,
      apparelVariantDelta,
      editing,
      inventoryValue: batches.reduce((sum, batch) => sum + toNumber(batch.stock) * toNumber(batch.cost), 0)
    };
  },

  async savePreparedProductLocal(prepared, sync = {}) {
    const mutationSync = createLocalMutationSync(sync);
    const product = { ...prepared.product, ...mutationSync };
    const batches = prepared.batches.map((batch) => ({ ...batch, ...mutationSync }));
    let result;

    if (prepared.editing) {
      result = await updateProductSafe(prepared.productId, product);
      if (result?.success) await applySyncFields(STORES.MENU, prepared.productId, mutationSync);
    } else {
      result = await createProductWithInitialInventorySafe(product, batches);
      if (result?.success || result?.productId) {
        await applySyncFields(STORES.MENU, prepared.productId, mutationSync);
        for (const batch of batches) await applySyncFields(STORES.PRODUCT_BATCHES, batch.id, mutationSync);
      }
    }

    return {
      ...result,
      success: result?.success !== false,
      productId: prepared.productId,
      inventoryValue: prepared.inventoryValue
    };
  },

  async deleteProductLocal(product, sync = null) {
    const productId = typeof product === 'string' ? product : product?.id;
    await assertIngredientChangeDoesNotBreakRecipes(await this.getProductById(productId));
    if (!sync) {
      const result = await softDeleteWithCascadeSafe(STORES.MENU, STORES.DELETED_MENU, productId, {
        reason: 'Eliminado desde Catalogo de Productos'
      });
      if (result?.success) await markLocalDeletionPending(STORES.DELETED_MENU, productId);
      return result;
    }

    await ensureOpen();
    const mutationSync = createLocalMutationSync(sync);
    await db.table(STORES.MENU).update(productId, {
      ...mutationSync,
      isActive: false,
      deletedAt: nowIso(),
      updatedAt: nowIso()
    });
    return { success: true };
  },

  async toggleProductStatusLocal(product, isActive) {
    const productId = typeof product === 'string' ? product : product?.id;
    const current = (await this.getProductById(productId)) || (typeof product === 'string' ? null : product);
    if (isActive && requiresConfirmedMedicineClassification(current)) {
      const error = new Error(PHARMACY_CLASSIFICATION_REQUIRED_FOR_ACTIVATION);
      error.code = 'PHARMACY_CLASSIFICATION_REQUIRED';
      throw error;
    }
    if (isActive && isSpecialPharmacyProduct(current)) throw new Error('La fracción I, II o III no puede activarse para venta genérica.');
    await assertIngredientChangeDoesNotBreakRecipes(current, { ...current, isActive });
    const mutationSync = createLocalMutationSync();
    return updateProductSafe(productId, {
      ...current,
      ...mutationSync,
      isActive,
      updatedAt: nowIso()
    });
  },

  async markProductPending(productId, sync = {}) {
    return applySyncFields(STORES.MENU, productId, sync);
  },

  async saveBatchLocal(batchData, sync = {}) {
    const mutationSync = createLocalMutationSync(sync);
    const payload = { ...batchData, ...mutationSync };
    const result = await saveBatchAndSyncProductSafe(payload);
    if (result?.success) {
      await applySyncFields(STORES.PRODUCT_BATCHES, payload.id, mutationSync);
      if (payload.productId) await applySyncFields(STORES.MENU, payload.productId, mutationSync);
    }
    return result;
  },

  buildExpirationDateCorrectionLocalWrite({ batchSnapshot, datePatch, sync }) {
    const normalizedPatch = normalizeExpirationDateCorrectionPatch(datePatch);
    const batches = db.table(STORES.PRODUCT_BATCHES);
    const products = db.table(STORES.MENU);
    return {
      tables: [batches, products],
      apply: async () => {
        if (!batchSnapshot?.id || !batchSnapshot?.productId) return false;
        const current = await batches.get(batchSnapshot.id);
        const product = await products.get(batchSnapshot.productId);
        if (!current || !product || String(current.productId) !== String(batchSnapshot.productId)
          || String(product.id) !== String(batchSnapshot.productId)
          || isBatchArchived(current) || current.isActive === false || current.deletionPending
          || product.isActive === false || product.deletedAt || product.deleted_at || product.deleted_timestamp
          || hasBatchChangedSinceSnapshot(batchSnapshot, current)) return false;

        const updatedAt = nowIso();
        const updated = await batches.update(current.id, {
          ...normalizedPatch,
          ...sync,
          updatedAt
        });
        return updated ? batches.get(current.id) : false;
      }
    };
  },

  async saveExpirationDateCorrectionLocal(options = {}) {
    await ensureOpen();
    const localWrite = this.buildExpirationDateCorrectionLocalWrite(options);
    const batch = await db.transaction('rw', localWrite.tables, () => localWrite.apply());
    return batch
      ? { success: true, batch }
      : { success: false, code: 'BATCH_CHANGED', message: 'El lote cambió o dejó de estar disponible. Actualiza el inventario antes de corregir la fecha.' };
  },

  async deleteBatchLocal(batch, sync = {}) {
    return this.saveBatchLocal({
      ...batch,
      stock: 0,
      isActive: false,
      status: 'archived',
      deletedAt: batch.deletedAt || nowIso(),
      deletionPending: true,
      lastSyncedAt: null
    }, { ...sync, deletionPending: true, lastSyncedAt: null });
  },

  async withLocalBatchArchiveState({ productId, licenseKey }, operation) {
    await ensureOpen();
    const batches = db.table(STORES.PRODUCT_BATCHES);
    const outbox = db.table(POS_SYNC_STORES.OUTBOX);
    const conflicts = db.table(POS_SYNC_STORES.CONFLICTS);
    const inventory = db.table(STORES.INVENTORY_EVENTS);
    return db.transaction('rw', [STORES.MENU, STORES.DELETED_MENU, batches, outbox, conflicts, inventory], async () => {
      const product = await db.table(STORES.MENU).get(productId);
      const localBatches = await batches.where('productId').equals(productId).toArray();
      const ids = [productId, ...localBatches.map(({ id }) => id)];
      const [tombstone, catalogOperations, inventoryOperations, pendingConflicts, inventoryEntries] = await Promise.all([
        this.getProductDeletionTombstoneById(productId),
        outbox.where('entityType').anyOf(SYNC_ENTITY_TYPES.PRODUCT, SYNC_ENTITY_TYPES.PRODUCT_BATCH)
          .filter((row) => ids.includes(row.entityId)).toArray(),
        outbox.where('entityType').anyOf(SYNC_ENTITY_TYPES.INVENTORY_ENTRY, SYNC_ENTITY_TYPES.INVENTORY_MOVEMENT)
          .filter((row) => {
            const entry = row.payload?.entry || row.payload?.inventoryEntry || row.payload?.movement || row.payload;
            return [entry?.productId, entry?.product_id, entry?.batchId, entry?.batch_id, entry?.variantBatchId]
              .some((id) => ids.includes(id)) || ids.includes(row.entityId);
          }).toArray(),
        conflicts.where('entityId').anyOf(ids).filter((row) => row.status === CONFLICT_STATUS.PENDING).toArray(),
        inventory.where('productId').equals(productId)
          .filter((event) => event.syncDisposition === 'local_only'
            || (event.syncDisposition !== 'cloud_authoritative' && !event.synced)).toArray()
      ]);
      const hasUnresolvedInventory = catalogOperations.length > 0 || inventoryEntries.length > 0
        || inventoryOperations.some((row) => row.licenseKey !== licenseKey || row.status !== OUTBOX_STATUS.SYNCED);
      return operation({ product, localBatches, tombstone, pendingConflicts, hasUnresolvedInventory }, async ({
        batch, notes, conflict, cloudRevision
      }) => {
        const deletedAt = nowIso();
        await batches.update(batch.id, {
          ...createLocalMutationSync(),
          notes,
          stock: 0,
          committedStock: 0,
          isActive: false,
          isArchived: true,
          status: 'archived',
          deletedAt,
          updatedAt: deletedAt,
          deletionPending: false
        });
        if (conflict) {
          await syncConflictService.markResolved(conflict.id, {
            action: 'archive_never_synced_batch',
            productId,
            batchId: batch.id,
            cloudRevision
          });
        }
      });
    });
  },

  async applyCloudCategory(category, options = {}) {
    if (!category?.id) return null;
    await ensureOpen();
    const { recoveryCategory, ...catalogOptions } = options;
    const applied = await productLocalRepository.applyCloudCatalog({ category }, {
      ...catalogOptions,
      ...(recoveryCategory ? { recovery: { store: STORES.CATEGORIES, record: recoveryCategory } } : {}),
      protectLocalChanges: options.protectLocalChanges ?? true
    });
    await options.beforeWrite?.();
    const local = await db.table(STORES.CATEGORIES).get(category.id);
    await options.beforeWrite?.();
    if (options.requireAppliedProjection) {
      const projectionStatus = applied.acknowledgement?.projectionStatus
        || (applied.rejected.some((entry) => entry.entityType === 'category' && entry.entityId === category.id)
          ? 'rejected'
          : (applied.deferredCatalog ? 'deferred' : (applied.categories ? 'applied' : 'stale_discarded')));
      const incomingVersion = getCatalogServerVersion(category);
      const localVersion = getCatalogServerVersion(local);
      const localIsNewerAndConfirmed = projectionStatus === 'stale_discarded'
        && local?.syncStatus === PRODUCT_SYNC_STATUS.SYNCED
        && localVersion !== null && incomingVersion !== null && localVersion > incomingVersion;
      if (!local || (!['applied'].includes(projectionStatus) && !localIsNewerAndConfirmed)) {
        const error = createProductCatalogSyncError(
          'Cloud confirmó la categoría, pero su proyección local sigue pendiente de conciliación.',
          { code: 'PRODUCT_CATEGORY_PROJECTION_RECONCILIATION_PENDING', phase: 'category_projection' }
        );
        error.cloudConfirmed = Boolean(applied.acknowledgement?.remoteConfirmed);
        error.projection = applied;
        throw error;
      }
    }
    return local;
  },

  async applyCloudProduct(product, options = {}) {
    if (!product?.id) return null;
    await ensureOpen();
    await productLocalRepository.applyCloudCatalog({ product }, {
      ...options,
      protectLocalChanges: options.protectLocalChanges ?? true
    });
    await options.beforeWrite?.();
    const local = await db.table(STORES.MENU).get(product.id);
    await options.beforeWrite?.();
    return local;
  },

  async applyCloudBatch(batch, options = {}) {
    if (!batch?.id) return null;
    await ensureOpen();
    await productLocalRepository.applyCloudCatalog({ batch }, {
      ...options,
      protectLocalChanges: options.protectLocalChanges ?? true
    });
    await options.beforeWrite?.();
    const local = await db.table(STORES.PRODUCT_BATCHES).get(batch.id);
    await options.beforeWrite?.();
    return local;
  },

  async applyCloudCatalog(response = {}, {
    legacyReceipt = null, requireInventoryProjection = false, protectLocalChanges = false, recovery = null,
    actorHandle = null, beforeWrite = null, acknowledgedMutationId = null, acknowledgedOutbox = null,
    acknowledgedInventoryEntry = null,
    requiredInventoryProductId = null, requiredInventoryBatchId = null, requiredInventoryBatch = false
  } = {}) {
    const applied = { categories: 0, activeIngredients: 0, products: 0, batches: 0, rejected: [], deferredInventory: 0, deferredCatalog: 0, staleRecords: 0 };
    const projectionOutcomes = [];
    let acknowledgement = null;
    let inventoryAcknowledgement = null;
    const markProjection = (entityType, entityId, status) => {
      projectionOutcomes.push({ entityType, entityId, status });
    };
    const assertCurrent = async () => {
      if (typeof beforeWrite === 'function') await beforeWrite();
      else actorHandle?.assertCurrent?.();
    };
    const laboratoryRows = [...(response.laboratories || []), ...(response.laboratory ? [response.laboratory] : [])];
    const collections = [
      ...(laboratoryRows.length ? [['laboratory', STORES.LABORATORIES, laboratoryRows, cloudLaboratoryToLocal]] : []),
      ['active_ingredient', STORES.ACTIVE_INGREDIENTS,
        [...(response.active_ingredients || []), ...(response.active_ingredient ? [response.active_ingredient] : [])], cloudActiveIngredientToLocal],
      ['category', STORES.CATEGORIES, [...(response.categories || []), ...(response.category ? [response.category] : [])], cloudCategoryToLocal],
      ['product', STORES.MENU, [...(response.products || []), ...(response.product ? [response.product] : [])], cloudProductToLocal],
      ['product_batch', STORES.PRODUCT_BATCHES, [...(response.batches || []), ...(response.batch ? [response.batch] : [])], cloudBatchToLocal]
    ];

    if (collections.some(([, , records]) => !Array.isArray(records))) {
      throw createProductCatalogSyncError('La respuesta del catalogo no contiene colecciones validas.', {
        code: 'PRODUCT_CATALOG_RESPONSE_INVALID', phase: 'snapshot_response_validation'
      });
    }

    await ensureOpen();
    await assertCurrent();
    try {
      const stores = [STORES.ACTIVE_INGREDIENTS, STORES.CATEGORIES, STORES.MENU, STORES.PRODUCT_BATCHES, STORES.SALES,
        STORES.INVENTORY_EVENTS, POS_SYNC_STORES.OUTBOX];
      if (recovery || protectLocalChanges || laboratoryRows.length) stores.push(STORES.DELETED_MENU, STORES.DELETED_CATEGORIES);
      if (laboratoryRows.length) stores.push(STORES.LABORATORIES);
      await db.transaction('rw', stores, async () => {
        await assertCurrent();
        let acknowledgedOperation = null;
        if (recovery) {
          const current = await db.table(recovery.store).get(recovery.record.id);
          const tombstone = await db.table(recovery.store === STORES.MENU
            ? STORES.DELETED_MENU : STORES.DELETED_CATEGORIES).get(recovery.record.id);
          const currentBatches = recovery.batches && await db.table(STORES.PRODUCT_BATCHES)
            .where('productId').equals(recovery.record.id).toArray();
          if (tombstone || JSON.stringify(current) !== JSON.stringify(recovery.record)
            || (currentBatches && JSON.stringify(currentBatches) !== JSON.stringify(recovery.batches))) {
            throw createProductCatalogSyncError('Los datos locales cambiaron durante la recuperación.', {
              code: 'PRODUCT_RECOVERY_LOCAL_CHANGED', phase: 'catalog_recovery_confirmation'
            });
          }
        }
        if (acknowledgedOutbox) {
          const { id, licenseKey, entityType, entityId, idempotencyKey } = acknowledgedOutbox;
          if (!id || !licenseKey || !entityType || !entityId || !idempotencyKey) {
            throw createProductCatalogSyncError('No se pudo validar la identidad de la operación confirmada.', {
              code: 'PRODUCT_CATALOG_ACK_IDENTITY_REQUIRED', phase: 'catalog_acknowledgement'
            });
          }
          acknowledgedOperation = await db.table(POS_SYNC_STORES.OUTBOX).get(id);
          const responseContainsAcknowledgedEntity = collections.some(([collectionType, , records]) => (
            collectionType === entityType && records.some((record) => record?.id === entityId)
          ));
          const allowedStatuses = new Set([
            OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING, OUTBOX_STATUS.FAILED, OUTBOX_STATUS.SYNCED
          ]);
          const receipt = acknowledgedOutbox.result;
          const receiptProjection = entityType === SYNC_ENTITY_TYPES.CATEGORY ? receipt?.category
            : entityType === SYNC_ENTITY_TYPES.PRODUCT ? receipt?.product
              : entityType === SYNC_ENTITY_TYPES.PRODUCT_BATCH ? receipt?.batch
                : entityType === SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT ? receipt?.active_ingredient
                  : entityType === SYNC_ENTITY_TYPES.LABORATORY ? receipt?.laboratory : null;
          if (!responseContainsAcknowledgedEntity
            || !acknowledgedOperation
            || acknowledgedOperation.licenseKey !== licenseKey
            || acknowledgedOperation.entityType !== entityType
            || acknowledgedOperation.entityId !== entityId
            || acknowledgedOperation.idempotencyKey !== idempotencyKey
            || !allowedStatuses.has(acknowledgedOperation.status)
            || receipt?.success !== true
            || (receipt.idempotency_key ?? receipt.idempotencyKey) !== idempotencyKey
            || (receiptProjection && receiptProjection.id !== entityId)
            || (acknowledgedOperation.status === OUTBOX_STATUS.SYNCED
              && (acknowledgedOperation.remoteConfirmed !== true
                || acknowledgedOperation.localReconciliationPending !== true
                || acknowledgedOperation.result?.success !== true
                || (acknowledgedOperation.result.idempotency_key
                  ?? acknowledgedOperation.result.idempotencyKey) !== idempotencyKey))) {
            throw createProductCatalogSyncError('La operación pendiente cambió; conserva el registro para revisión.', {
              code: 'PRODUCT_CATALOG_ACK_IDENTITY_CHANGED', phase: 'catalog_acknowledgement'
            });
          }
        }
        let optimisticBatch = null;
        if (legacyReceipt?.batchId && !response.batches.some(({ id }) => id === legacyReceipt.batchId)) {
          optimisticBatch = await db.table(STORES.PRODUCT_BATCHES).get(legacyReceipt.batchId);
          if (optimisticBatch && (optimisticBatch.productId !== legacyReceipt.productId
            || Number(optimisticBatch.serverVersion || 0) > 0)) {
            applied.deferredInventory += 1;
            return;
          }
        }
        const hasResponseBatchProjection = Boolean(response.batch
          || (Array.isArray(response.batches) && response.batches.length > 0));
        const requiresProductBatchProjection = Boolean(legacyReceipt || requireInventoryProjection
          || (response.product && hasResponseBatchProjection));
        if (legacyReceipt || requireInventoryProjection) {
          const responseProducts = [...(response.products || []), ...(response.product ? [response.product] : [])];
          const responseBatches = [...(response.batches || []), ...(response.batch ? [response.batch] : [])];
          const productId = legacyReceipt?.productId || requiredInventoryProductId
            || responseProducts[0]?.id || null;
          const batchId = legacyReceipt?.batchId || requiredInventoryBatchId || null;
          if (!productId || !responseProducts.some((record) => record?.id === productId)) {
            applied.deferredInventory += 1;
            markProjection('product', productId, 'deferred');
          }
          if ((legacyReceipt && !batchId)
            || (requiredInventoryBatch && responseBatches.length === 0)
            || (batchId && !responseBatches.some((record) => record?.id === batchId))) {
            applied.deferredInventory += 1;
            markProjection('product_batch', batchId, 'deferred');
          }
        }
        for (const [entityType, store, records, mapper] of collections) {
          for (let index = 0; index < records.length; index += 1) {
            await assertCurrent();
            const record = records[index];
            const entityId = record?.id ?? null;
            const parentId = record?.product_id ?? record?.productId ?? null;
            if (!record || typeof record !== 'object' || entityId === null || entityId === '') {
              applied.rejected.push({ entityType, entityId, index, code: 'PRODUCT_CATALOG_RECORD_ID_REQUIRED' });
              markProjection(entityType, entityId, 'rejected');
              continue;
            }
            if (entityType === 'product_batch' && (parentId === null || parentId === '')) {
              applied.rejected.push({ entityType, entityId, index, code: 'PRODUCT_CATALOG_BATCH_PRODUCT_REQUIRED' });
              markProjection(entityType, entityId, 'rejected');
              continue;
            }
            try {
              const byId = await db.table(store).get(entityId);
              const nameKey = record?.name_key || record?.nameKey;
              const existing = byId || (entityType === 'active_ingredient' && nameKey
                ? await activeIngredientRepository.getByNameKey(nameKey)
                : (entityType === 'laboratory' && nameKey ? await laboratoryRepository.getByNameKey(nameKey) : null));
              if (entityType === 'laboratory') {
                const existingVersion = getCatalogServerVersion(existing);
                const incomingVersion = getCatalogServerVersion(record);
                const acknowledgedCurrentMutation = Boolean(acknowledgedMutationId && (
                  existing?.pendingOperationId === acknowledgedMutationId
                  || existing?.localMutationId === acknowledgedMutationId
                ));
                if (protectLocalChanges && !recovery && isUnsyncedCatalogRecord(existing) && !acknowledgedCurrentMutation) {
                  applied.deferredCatalog = (applied.deferredCatalog || 0) + 1;
                  markProjection(entityType, entityId, 'deferred');
                  continue;
                }
                if (existingVersion !== null && incomingVersion === null) {
                  applied.deferredCatalog += 1;
                  markProjection(entityType, entityId, 'deferred');
                  continue;
                }
                if (existingVersion !== null && incomingVersion !== null && incomingVersion < existingVersion) {
                  applied.staleRecords += 1;
                  markProjection(entityType, entityId, 'stale_discarded');
                  continue;
                }
                await laboratoryRepository.applyCloudRecord(record, {
                  localId: existing?.id !== record.id ? existing?.id : null,
                  actorHandle,
                  beforeWrite: assertCurrent
                });
                applied.laboratories = (applied.laboratories || 0) + 1;
                continue;
              }
              if (protectLocalChanges) {
                const productId = entityType === 'product' ? entityId : parentId;
                const parent = entityType === 'product_batch' && parentId
                  ? await db.table(STORES.MENU).get(parentId) : null;
                const tombstone = entityType === 'category'
                  ? await db.table(STORES.DELETED_CATEGORIES).get(entityId)
                  : (productId && await db.table(STORES.DELETED_MENU).get(productId));
                const incomingDeleted = isDeletedCatalogRecord(record);
                const localDeleted = tombstone || isDeletedCatalogRecord(existing) || isDeletedCatalogRecord(parent);
                const acknowledgedCurrentMutation = Boolean(acknowledgedMutationId && (
                  existing?.pendingOperationId === acknowledgedMutationId
                  || existing?.localMutationId === acknowledgedMutationId
                ));
                const pendingExisting = !recovery && isUnsyncedCatalogRecord(existing) && !acknowledgedCurrentMutation;
                const pendingBatchParent = entityType === 'product_batch'
                  && !recovery && isUnsyncedCatalogRecord(parent);
                const incomingBatchHasStock = entityType === 'product_batch'
                  && record.is_active !== false && record.isActive !== false
                  && Number(record.stock || 0) > Number(record.committed_stock ?? record.committedStock ?? 0);
                const parentDisablesBatchInventory = pendingBatchParent && (
                  parent?.isActive === false || parent?.trackStock === false
                  || parent?.track_stock === false
                  || parent?.batchManagement?.enabled === false
                  || parent?.batch_management?.enabled === false
                );
                const deletionPending = (existing?.deletionPending || (tombstone && tombstone.deletionPending !== false))
                  && !acknowledgedCurrentMutation;
                if (pendingExisting || deletionPending
                  || (pendingBatchParent && incomingBatchHasStock && parentDisablesBatchInventory)
                  || (localDeleted && !incomingDeleted && !acknowledgedCurrentMutation)) {
                  applied.deferredCatalog = (applied.deferredCatalog || 0) + 1;
                  markProjection(entityType, entityId, 'deferred');
                  continue;
                }
                if (localDeleted && !acknowledgedCurrentMutation) {
                  markProjection(entityType, entityId, 'deferred');
                  continue;
                }
              }
              const existingVersion = getCatalogServerVersion(existing);
              const incomingVersion = getCatalogServerVersion(record);
              if (incomingVersion === null) {
                applied.deferredCatalog += 1;
                markProjection(entityType, entityId, 'deferred');
                continue;
              }
              if (existingVersion !== null && incomingVersion !== null && incomingVersion < existingVersion) {
                applied.staleRecords += 1;
                markProjection(entityType, entityId, 'stale_discarded');
                continue;
              }
              if ((entityType === 'product' && !isCompleteCloudProductProjection(record))
                || (entityType === 'product_batch' && !isCompleteCloudBatchProjection(record))) {
                applied.deferredCatalog += 1;
                markProjection(entityType, entityId, 'deferred');
                continue;
              }
              // An idempotent generic entry can return a projection older than a later sale or pull.
              if (requireInventoryProjection && !legacyReceipt && existing
                && Number(existing.serverVersion || 0) > Number(record.server_version ?? record.serverVersion ?? 0)) {
                markProjection(entityType, entityId, 'stale_discarded');
                continue;
              }
              // A pull or another receipt cannot erase still-pending additive
              // inventory from this device. Only an original confirmed receipt
              // with no other unresolved receipts may apply its Cloud snapshot.
              if (entityType === 'product' || entityType === 'product_batch') {
                const productId = entityType === 'product' ? entityId : parentId;
                const parent = entityType === 'product'
                  ? (existing || record)
                  : await db.table(STORES.MENU).get(productId);
                if (isProtectedMedicine(parent)) {
                  if (Number(existing?.serverVersion || 0) > Number(record.server_version ?? record.serverVersion ?? 0)) {
                    if (legacyReceipt) {
                      applied.deferredInventory += 1;
                      markProjection(entityType, entityId, 'deferred');
                    } else {
                      markProjection(entityType, entityId, 'stale_discarded');
                    }
                    continue;
                  }
                  const licenseKey = getLicenseKeyFromDetails(useAppStore.getState()?.licenseDetails);
                  const responseKey = response.idempotency_key || response.idempotencyKey;
                  const otherReceipt = await db.table(POS_SYNC_STORES.OUTBOX)
                    .where('entityType').equals(SYNC_ENTITY_TYPES.INVENTORY_ENTRY)
                    .filter((row) =>
                      (!licenseKey || row.licenseKey === licenseKey)
                      && (row.entityId === productId || row.payload?.entry?.productId === productId)
                      && row.status !== OUTBOX_STATUS.SYNCED
                      && row.payload?.cloudPharmacyReceipt !== true
                      && (!responseKey || !row.idempotencyKey || row.idempotencyKey !== responseKey)
                    ).first();
                  if (otherReceipt && legacyReceipt?.productId !== productId) {
                    applied.deferredInventory += 1;
                    markProjection(entityType, entityId, 'deferred');
                    continue;
                  }
                  const localOnly = await db.table(STORES.INVENTORY_EVENTS)
                    .where('productId').equals(productId)
                    .filter((event) =>
                      event.type === 'INVENTORY_ENTRY'
                      && event.syncDisposition === 'local_only'
                      && (!licenseKey || event.licenseKey === licenseKey)
                      && (entityType === 'product' || event.batchId === entityId)
                    ).first();
                  if (localOnly && existing
                    && Number(existing.stock || 0) !== Number(record.stock || 0)) {
                    // No outbox means no original Cloud-authorized mutation.
                    // Preserve the unverified local amount for assisted reconciliation.
                    applied.deferredInventory += 1;
                    markProjection(entityType, entityId, 'deferred');
                    continue;
                  }
                }
              }
              if (entityType === 'active_ingredient') {
                await activeIngredientRepository.applyCloudRecord(record, {
                  localId: existing?.id !== record.id ? existing?.id : null,
                  actorHandle,
                  beforeWrite: assertCurrent
                });
                applied.activeIngredients += 1;
                markProjection(entityType, entityId, 'applied');
                continue;
              }
              const local = mapper(record, existing);
              await assertCurrent();
              await db.table(store).put(local);
              if (entityType === 'category') applied.categories += 1;
              if (entityType === 'product') applied.products += 1;
              if (entityType === 'product_batch') applied.batches += 1;
              markProjection(entityType, entityId, 'applied');
            } catch (cause) {
              applied.rejected.push({ entityType, entityId, index, code: cause?.code || 'PRODUCT_CATALOG_RECORD_APPLY_FAILED' });
              markProjection(entityType, entityId, 'rejected');
            }
          }
        }
        await assertCurrent();
        if (recovery && (applied.rejected.length || applied.deferredCatalog || applied.deferredInventory)) {
          throw new Error('PRODUCT_RECOVERY_LOCAL_CONFIRMATION_FAILED');
        }
        if (requiresProductBatchProjection
          && (applied.rejected.length || applied.deferredCatalog || applied.deferredInventory)) {
          throw createProductCatalogSyncError('Se requiere revisión del inventario del medicamento.', {
            code: 'PHARMACY_INVENTORY_REVIEW_REQUIRED', phase: 'pharmacy_receipt_projection'
          });
        }
        if (acknowledgedOutbox) {
          const { id, entityType, entityId, result } = acknowledgedOutbox;
          const projectionStatus = projectionOutcomes.find((entry) => (
            entry.entityType === entityType && entry.entityId === entityId
          ))?.status || 'missing';
          const confirmedReceipt = acknowledgedOperation.status === OUTBOX_STATUS.SYNCED
            ? acknowledgedOperation.result : result;
          await db.table(POS_SYNC_STORES.OUTBOX).update(id, {
            status: OUTBOX_STATUS.SYNCED,
            result: confirmedReceipt ?? null,
            remoteConfirmed: true,
            localReconciliationPending: ['deferred', 'rejected', 'missing'].includes(projectionStatus),
            localProjectionStatus: projectionStatus,
            lastError: null,
            updatedAt: nowIso(),
            syncedAt: nowIso()
          });
          acknowledgement = {
            remoteConfirmed: true,
            entityType,
            entityId,
            projectionStatus,
            localReconciliationPending: ['deferred', 'rejected', 'missing'].includes(projectionStatus)
          };
        }
        if (acknowledgedInventoryEntry) {
          const { commitConfirmedInventoryReceiptProjection } = await import('./productConfirmedProjectionReconciliation');
          inventoryAcknowledgement = await commitConfirmedInventoryReceiptProjection({
            acknowledgedInventoryEntry, response, projectionOutcomes
          });
        }
        if (optimisticBatch) {
          await db.table(STORES.PRODUCT_BATCHES).update(optimisticBatch.id, {
            stock: 0, isActive: false, status: 'archived', rejectedLegacyInventory: true
          });
        }
        await reconcileActiveTableReservations({ db, STORES });
      });
      await assertCurrent();
    } catch (cause) {
      throw createProductCatalogSyncError(cause?.message, {
        code: typeof cause?.code === 'string' ? cause.code : 'PRODUCT_CATALOG_INDEXEDDB_APPLY_FAILED',
        phase: 'indexeddb_transaction_commit'
      }, cause);
    }
    applied.acknowledgement = acknowledgedOutbox ? (acknowledgement || {
      remoteConfirmed: true,
      entityType: acknowledgedOutbox.entityType,
      entityId: acknowledgedOutbox.entityId,
      projectionStatus: 'transaction_rolled_back',
      localReconciliationPending: true
    }) : null;
    applied.inventoryAcknowledgement = acknowledgedInventoryEntry ? (inventoryAcknowledgement || {
      remoteConfirmed: true,
      entityType: SYNC_ENTITY_TYPES.INVENTORY_ENTRY,
      entityId: acknowledgedInventoryEntry.entityId,
      projectionStatus: 'transaction_rolled_back',
      localReconciliationPending: true
    }) : null;
    applied.projectionStatus = applied.rejected.length || applied.deferredCatalog || applied.deferredInventory
      ? 'reconciliation_pending'
      : (applied.staleRecords ? 'stale_discarded' : 'applied');
    return applied;
  },

  async markConflict({ entityType, entityId, reason, expected = null }) {
    await ensureOpen();
    const storeName = entityType === SYNC_ENTITY_TYPES.LABORATORY ? STORES.LABORATORIES
      : entityType === SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT
      ? STORES.ACTIVE_INGREDIENTS
      : (entityType === 'category'
        ? STORES.CATEGORIES
        : (entityType === 'product_batch' ? STORES.PRODUCT_BATCHES : STORES.MENU));
    const table = db.table(storeName);
    const mark = async () => {
      const current = await table.get(entityId);
      if (!current || (expected && JSON.stringify(current) !== JSON.stringify(expected))) return null;
      const conflict = markProductSyncConflict(current, reason);
      await table.put(conflict);
      return conflict;
    };
    return expected ? db.transaction('rw', table, mark) : mark();
  },

  async markCatalogDeletionSynced({ entityType, entityId }) {
    await ensureOpen();
    const storeName = getDeletionStore(entityType);
    const current = await db.table(storeName).get(entityId);
    if (!current) return null;
    const synced = {
      ...current,
      syncStatus: PRODUCT_SYNC_STATUS.SYNCED,
      lastSyncedAt: nowIso(),
      pendingOperationId: null,
      localMutationId: null,
      conflictReason: null,
      deletionPending: false
    };
    await db.table(storeName).put(synced);
    return synced;
  },

  async markCatalogDeletionConflict({ entityType, entityId, reason }) {
    await ensureOpen();
    const storeName = getDeletionStore(entityType);
    const current = await db.table(storeName).get(entityId);
    if (!current) return null;
    const conflict = markProductSyncConflict(current, reason);
    await db.table(storeName).put({ ...conflict, deletionPending: true });
    return conflict;
  },

  async getLocalCatalogForMigration({ includeInactive = false } = {}) {
    await ensureOpen();
    const [categories, products, batches, activeIngredients, laboratories] = await Promise.all([
      db.table(STORES.CATEGORIES).toArray(),
      db.table(STORES.MENU).toArray(),
      db.table(STORES.PRODUCT_BATCHES).toArray(),
      activeIngredientRepository.list({ includeArchived: includeInactive }),
      STORES.LABORATORIES ? laboratoryRepository.list({ includeArchived: includeInactive }) : []
    ]);

    const includeRecord = includeInactive ? (row) => row.id && !isDeletedCatalogRecord(row) : isActiveCatalogRecord;
    return {
      categories: categories.filter(includeRecord),
      products: products.filter(includeRecord),
      batches: batches.filter(includeRecord),
      activeIngredients: activeIngredients.filter(includeRecord),
      laboratories: laboratories.filter(includeRecord)
    };
  },

  async listLocalReservationIdsForRecovery(products) {
    await ensureOpen();
    const [orders, layaways] = await Promise.all([
      db.table(STORES.SALES).where('status').equals('open').toArray(),
      db.table(STORES.LAYAWAYS).where('status').anyOf(['active', 'ready']).toArray()
    ]);
    const byId = new Map(products.map((product) => [product.id, product]));
    const reservedIds = new Set();
    for (const order of orders) {
      if (order.splitReservationReconciledAt || isRestaurantCloudTableShadow(order)
        || isRestaurantCloudTableTerminal(order)) continue;
      for (const item of order.items || []) {
        for (const usage of getTableReservationProductQuantities(item, byId.get(item.parentId || item.id))) {
          if (usage.quantity > 0) reservedIds.add(usage.productId);
        }
        if (item.inventoryReservation?.source !== 'table') continue;
        for (const batch of item.inventoryReservation.committedBatches || []) {
          if (batch.quantity > 0) reservedIds.add(batch.batchId);
        }
      }
    }
    for (const layaway of layaways) {
      if (layaway.cloudLayaway || layaway.sourceMode === 'cloud_committed') continue;
      for (const usage of layaway.reservedInventory || []) {
        if (usage.quantity > 0) reservedIds.add(usage.productId);
      }
    }
    return reservedIds;
  },

  async listUnsyncedLocalCatalogForCloud() {
    await ensureOpen();
    const [categories, products, batches, deletedCategories, deletedProducts, activeIngredients, laboratories] = await Promise.all([
      db.table(STORES.CATEGORIES).toArray(),
      db.table(STORES.MENU).toArray(),
      db.table(STORES.PRODUCT_BATCHES).toArray(),
      db.table(STORES.DELETED_CATEGORIES).toArray(),
      db.table(STORES.DELETED_MENU).toArray(),
      activeIngredientRepository.list({ includeArchived: true }),
      STORES.LABORATORIES ? laboratoryRepository.list({ includeArchived: true }) : []
    ]);

    return {
      categories: categories.filter(isUnsyncedCatalogRecord),
      products: products.filter(isUnsyncedCatalogRecord),
      batches: batches.filter(isUnsyncedCatalogRecord),
      activeIngredients: activeIngredients.filter(isUnsyncedCatalogRecord),
      laboratories: laboratories.filter(isUnsyncedCatalogRecord),
      deletes: {
        categories: deletedCategories.filter((record) => record?.id && record.deletionPending !== false),
        products: deletedProducts.filter((record) => record?.id && record.deletionPending !== false),
        batches: batches.filter((record) => (
          record?.id
          && isDeletedCatalogRecord(record)
          && record.deletionPending !== false
        ))
      }
    };
  },

  async listUnsyncedLocalProductsForImageLifecycle() {
    await ensureOpen();
    return db.table(STORES.MENU).filter(isUnsyncedCatalogRecord).toArray();
  },

  buildCategoryNameKey(category) {
    return normalizeNameKey(category?.name);
  }
};

export default productLocalRepository;
