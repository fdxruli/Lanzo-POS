import { PRODUCT_CLOUD_PHASE, PRODUCT_SYNC_STATUS } from './productConstants';
import { normalizeModifierGroups } from '../../utils/restaurantModifiers';
import { getPharmacyClassification, pharmacyLegacyIndicators } from '../../utils/pharmacyClassification';
import { CANONICAL_BUSINESS_TYPES, normalizeBusinessType } from '../../utils/businessType';

const nowIso = () => new Date().toISOString();
const text = (value) => String(value ?? '').trim();
const optionalText = (value) => text(value) || null;

const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const hasOwn = (source, key) => Object.prototype.hasOwnProperty.call(source || {}, key);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const normalizeOptionalObject = (value) => (isRecord(value) ? value : undefined);
const normalizeOptionalArray = (value) => (Array.isArray(value) ? value : []);

const pick = (source, snakeKey, camelKey, fallback = null) => {
  if (!source) return fallback;
  if (source[camelKey] !== undefined) return source[camelKey];
  if (source[snakeKey] !== undefined) return source[snakeKey];
  return fallback;
};

const normalizeProductModifiersForStorage = (modifiers) => {
  if (!Array.isArray(modifiers)) return [];
  const normalized = normalizeModifierGroups(modifiers);
  return normalized.length > 0 ? normalized : [];
};

const resolveProductImageUrl = (product = {}) => {
  const candidates = [product.imageUrl, product.image_url, product.image];
  const value = candidates.find((candidate) => /^https?:\/\//i.test(text(candidate)));
  return optionalText(value);
};

const resolveProductImageRef = (product = {}) => {
  const candidates = [product.imageRef, product.image_ref, product.image];
  const value = candidates.find((candidate) => (
    typeof candidate === 'string'
    && text(candidate)
    && !/^https?:\/\//i.test(text(candidate))
  ));
  return optionalText(value);
};

const buildProductImageMetadata = (product = {}, imageUrl, imageRef) => {
  const metadata = {
    ...(product.metadata || {}),
    phase: PRODUCT_CLOUD_PHASE,
    images_cloud: Boolean(imageUrl),
    image_strategy: imageUrl
      ? 'cloud_public_url'
      : (imageRef ? 'local_reference_only' : 'none')
  };
  const supplier = text(product.supplier);
  if (supplier) metadata.primary_supplier = supplier;
  // Product rubric is catalog data. Persist it with every Cloud product so a
  // multi-rubric tenant never has to infer an individual product's rules.
  const canonicalRubro = normalizeBusinessType(
    product.rubroContext ?? product.rubro_context ?? product.metadata?.rubro_context ?? product.metadata?.rubroContext,
    null
  );
  if (Object.values(CANONICAL_BUSINESS_TYPES).includes(canonicalRubro)) {
    metadata.rubro_context = canonicalRubro;
  }
  if (product.pharmacy && typeof product.pharmacy === 'object') metadata.pharmacy = product.pharmacy;
  return metadata;
};

/**
 * Canonical representation for complex product fields in IndexedDB.
 *
 * This intentionally keeps every other product property untouched so callers can
 * repair legacy cloud records without losing domain- or sync-specific metadata.
 */
export const normalizeProductComplexFields = (product = {}) => ({
  ...product,
  bulkData: normalizeOptionalObject(product.bulkData),
  conversionFactor: normalizeOptionalObject(product.conversionFactor),
  batchManagement: normalizeOptionalObject(product.batchManagement),
  recipe: normalizeOptionalArray(product.recipe),
  modifiers: normalizeProductModifiersForStorage(product.modifiers),
  wholesaleTiers: normalizeOptionalArray(product.wholesaleTiers)
});

const resolveComplexField = (product, existing, snakeKey, camelKey) => {
  // An omitted key belongs to a partial cloud response and must not erase local configuration.
  if (hasOwn(product, camelKey)) return product[camelKey];
  if (hasOwn(product, snakeKey)) return product[snakeKey];
  return existing?.[camelKey] ?? existing?.[snakeKey];
};

export const normalizeNameKey = (value) => text(value).toLowerCase().replace(/\s+/g, ' ');
export const normalizeBarcodeKey = (value) => text(value).replace(/\s+/g, '');
export const normalizeSkuKey = (value) => text(value).toLowerCase().replace(/\s+/g, '');

export const categoryToCloudPayload = (category = {}) => ({
  id: category.id,
  name: text(category.name),
  name_key: normalizeNameKey(category.name),
  color: category.color || '#cccccc',
  sort_order: toNumber(category.sortOrder ?? category.sort_order, 0),
  is_active: category.isActive !== false,
  created_at: category.createdAt || category.created_at || nowIso(),
  updated_at: category.updatedAt || category.updated_at || nowIso(),
  metadata: { ...(category.metadata || {}), phase: PRODUCT_CLOUD_PHASE }
});

export const cloudCategoryToLocal = (category = {}, existing = null, overrides = {}) => {
  const deletedAt = pick(category, 'deleted_at', 'deletedAt', existing?.deletedAt || null);

  return {
    ...existing,
    id: category.id,
    name: category.name || existing?.name || '',
    color: category.color || existing?.color || '#cccccc',
    sortOrder: toNumber(category.sort_order ?? category.sortOrder, existing?.sortOrder || 0),
    isActive: deletedAt ? false : (category.is_active ?? category.isActive ?? existing?.isActive ?? true),
    createdAt: pick(category, 'created_at', 'createdAt', existing?.createdAt || nowIso()),
    updatedAt: pick(category, 'updated_at', 'updatedAt', nowIso()),
    deletedAt,
    serverVersion: toNumber(category.server_version ?? category.serverVersion, existing?.serverVersion || null),
    cloudUpdatedAt: pick(category, 'updated_at', 'cloudUpdatedAt', existing?.cloudUpdatedAt || null),
    syncStatus: overrides.syncStatus || PRODUCT_SYNC_STATUS.SYNCED,
    lastSyncedAt: overrides.lastSyncedAt || nowIso(),
    pendingOperationId: overrides.pendingOperationId ?? null,
    localMutationId: overrides.localMutationId ?? null,
    deletionPending: deletedAt ? false : (overrides.deletionPending ?? existing?.deletionPending ?? false),
    conflictReason: overrides.conflictReason ?? null,
    metadata: category.metadata || existing?.metadata || {}
  };
};

export const productToCloudPayload = (product = {}) => {
  const imageUrl = resolveProductImageUrl(product);
  const imageRef = resolveProductImageRef(product);
  const compatible = pharmacyLegacyIndicators(product);

  return {
    id: product.id,
    category_id: optionalText(product.categoryId ?? product.category_id),
    name: text(product.name),
    name_key: normalizeNameKey(product.name),
    description: optionalText(product.description),
    barcode: optionalText(product.barcode),
    barcode_key: normalizeBarcodeKey(product.barcode_normalized || product.barcode),
    sku: optionalText(product.sku),
    sku_key: normalizeSkuKey(product.sku_normalized || product.sku),
    image_ref: imageRef,
    image_url: imageUrl,
    location: optionalText(product.location),
    price: toNumber(product.price),
    cost: toNumber(product.cost),
    stock: toNumber(product.stock),
    committed_stock: toNumber(product.committedStock ?? product.committed_stock),
    min_stock: product.minStock ?? product.min_stock ?? null,
    max_stock: product.maxStock ?? product.max_stock ?? null,
    track_stock: product.trackStock !== false,
    is_active: product.isActive !== false,
    product_type: product.productType || product.product_type || 'sellable',
    sale_type: product.saleType || product.sale_type || 'unit',
    bulk_data: product.bulkData ?? product.bulk_data ?? null,
    conversion_factor: product.conversionFactor ?? product.conversion_factor ?? null,
    batch_management: product.batchManagement ?? product.batch_management ?? null,
    recipe: product.recipe ?? null,
    modifiers: normalizeProductModifiersForStorage(product.modifiers),
    wholesale_tiers: product.wholesaleTiers ?? product.wholesale_tiers ?? null,
    prescription_type: optionalText(compatible.prescriptionType),
    active_substance: optionalText(product.activeSubstance ?? product.active_substance ?? product.sustancia),
    laboratory: optionalText(product.laboratory ?? product.laboratorio),
    ...(product.laboratoryId !== undefined ? { laboratory_id: product.laboratoryId || null } : {}),
    requires_prescription: compatible.requiresPrescription,
    presentation: optionalText(product.presentation),
    expiration_mode: product.expirationMode || product.expiration_mode || 'NONE',
    shelf_life_value: product.shelfLifeValue ?? product.shelf_life_value ?? null,
    shelf_life_unit: product.shelfLifeUnit ?? product.shelf_life_unit ?? null,
    low_stock_alert_status: product.lowStockAlertStatus ?? product.low_stock_alert_status ?? null,
    active_stock_status: toNumber(product.activeStockStatus ?? product.active_stock_status),
    created_at: product.createdAt || product.created_at || nowIso(),
    updated_at: product.updatedAt || product.updated_at || nowIso(),
    metadata: buildProductImageMetadata(product, imageUrl, imageRef)
  };
};

const projectCommittedStock = (record, existing) => {
  const incoming = record.committed_stock ?? record.committedStock;
  const local = toNumber(existing?.committedStock);
  const incomingVersion = Number(record.server_version ?? record.serverVersion ?? 0);
  if (incoming === undefined || incoming === null || incomingVersion < Number(existing?.serverVersion ?? 0)) {
    return { committedStock: local };
  }

  const cloud = toNumber(incoming);
  // Keep unclassified legacy holds and any local change since the last pull.
  // An unchanged Cloud projection can follow a release back down to zero.
  const canReplace = local === 0 || local === existing?.cloudCommittedStock;
  return {
    committedStock: canReplace ? cloud : Math.max(local, cloud),
    cloudCommittedStock: canReplace ? cloud : null
  };
};

export const cloudProductToLocal = (product = {}, existing = null, overrides = {}) => {
  const deletedAt = pick(product, 'deleted_at', 'deletedAt', existing?.deletedAt || null);
  const name = product.name || existing?.name || '';
  const complexFields = normalizeProductComplexFields({
    bulkData: resolveComplexField(product, existing, 'bulk_data', 'bulkData'),
    conversionFactor: resolveComplexField(product, existing, 'conversion_factor', 'conversionFactor'),
    batchManagement: resolveComplexField(product, existing, 'batch_management', 'batchManagement'),
    recipe: resolveComplexField(product, existing, 'recipe', 'recipe'),
    modifiers: hasOwn(product, 'modifiers')
      ? product.modifiers
      : (existing?.modifiers ?? []),
    wholesaleTiers: resolveComplexField(product, existing, 'wholesale_tiers', 'wholesaleTiers')
  });
  const metadata = { ...(existing?.metadata || {}), ...(product.metadata || {}) };
  const cloudRubroContext = normalizeBusinessType(
    product.rubro_context ?? product.rubroContext ?? metadata.rubro_context ?? metadata.rubroContext ?? existing?.rubroContext,
    null
  );
  const pharmacy = getPharmacyClassification({ metadata, pharmacy: product.pharmacy || existing?.pharmacy });
  const compatible = pharmacyLegacyIndicators({ ...product, metadata, pharmacy });

  return {
    ...existing,
    id: product.id,
    name,
    name_lower: text(name).toLowerCase(),
    category: product.category || existing?.category || '',
    categoryId: product.category_id !== undefined
      ? (product.category_id ?? '')
      : product.categoryId !== undefined
        ? (product.categoryId ?? '')
        : (existing?.categoryId ?? existing?.category_id ?? ''),
    description: product.description || '',
    barcode: product.barcode || '',
    barcode_normalized: product.barcode_key || product.barcode_normalized || '',
    sku: product.sku || '',
    sku_normalized: product.sku_key || product.sku_normalized || '',
    image: product.image_ref || product.image || product.imageRef || null,
    imageRef: product.image_ref || product.imageRef || null,
    imageUrl: product.image_url || product.imageUrl || null,
    location: product.location || '',
    supplier: metadata.primary_supplier ?? existing?.supplier ?? '',
    price: product.price === undefined || product.price === null
      ? toNumber(existing?.price) : toNumber(product.price, existing?.price ?? 0),
    cost: product.cost === undefined || product.cost === null
      ? toNumber(existing?.cost) : toNumber(product.cost, existing?.cost ?? 0),
    stock: product.stock === undefined || product.stock === null
      ? toNumber(existing?.stock) : toNumber(product.stock, existing?.stock ?? 0),
    ...projectCommittedStock(product, existing),
    minStock: product.min_stock ?? product.minStock ?? existing?.minStock ?? null,
    maxStock: product.max_stock ?? product.maxStock ?? existing?.maxStock ?? null,
    trackStock: product.track_stock ?? product.trackStock ?? existing?.trackStock ?? true,
    isActive: deletedAt ? false : (product.is_active ?? product.isActive ?? true),
    productType: product.product_type || product.productType || 'sellable',
    saleType: product.sale_type || product.saleType || 'unit',
    rubroContext: cloudRubroContext || existing?.rubroContext,
    ...complexFields,
    prescriptionType: compatible.prescriptionType,
    activeSubstance: product.active_substance ?? product.activeSubstance ?? undefined,
    laboratory: product.laboratory ?? undefined,
    laboratoryId: Object.hasOwn(product, 'laboratory_id') ? product.laboratory_id
      : (Object.hasOwn(product, 'laboratoryId') ? product.laboratoryId
        : (product.laboratory === existing?.laboratory ? existing?.laboratoryId : undefined)),
    requiresPrescription: compatible.requiresPrescription,
    presentation: product.presentation ?? existing?.presentation ?? null,
    expirationMode: product.expiration_mode || product.expirationMode || existing?.expirationMode || 'NONE',
    shelfLifeValue: product.shelf_life_value ?? product.shelfLifeValue ?? existing?.shelfLifeValue ?? null,
    shelfLifeUnit: product.shelf_life_unit ?? product.shelfLifeUnit ?? existing?.shelfLifeUnit ?? null,
    lowStockAlertStatus: product.low_stock_alert_status ?? product.lowStockAlertStatus ?? null,
    activeStockStatus: toNumber(product.active_stock_status ?? product.activeStockStatus),
    createdAt: pick(product, 'created_at', 'createdAt', existing?.createdAt || nowIso()),
    updatedAt: pick(product, 'updated_at', 'updatedAt', nowIso()),
    deletedAt,
    serverVersion: toNumber(product.server_version ?? product.serverVersion, existing?.serverVersion || null),
    cloudUpdatedAt: pick(product, 'updated_at', 'cloudUpdatedAt', existing?.cloudUpdatedAt || null),
    syncStatus: overrides.syncStatus || PRODUCT_SYNC_STATUS.SYNCED,
    lastSyncedAt: overrides.lastSyncedAt || nowIso(),
    pendingOperationId: overrides.pendingOperationId ?? null,
    localMutationId: overrides.localMutationId ?? null,
    deletionPending: deletedAt ? false : (overrides.deletionPending ?? existing?.deletionPending ?? false),
    conflictReason: overrides.conflictReason ?? null,
    metadata,
    pharmacy: pharmacy.recorded ? { ...(metadata.pharmacy || product.pharmacy || existing?.pharmacy) } : undefined
  };
};

const withoutFarCostAuthority = (metadata = {}) => {
  const result = { ...(metadata || {}) };
  delete result.farCostAuthorityV1;
  delete result.farCostLegacyInvalidatedV1;
  delete result.farCostRequestV1;
  return result;
};

export const batchToCloudPayload = (batch = {}) => ({
  id: batch.id,
  product_id: batch.productId || batch.product_id,
  sku: optionalText(batch.sku),
  sku_key: normalizeSkuKey(batch.skuKey || batch.sku_key || batch.sku),
  stock: toNumber(batch.stock),
  committed_stock: toNumber(batch.committedStock ?? batch.committed_stock),
  cost: toNumber(batch.cost),
  price: toNumber(batch.price),
  track_stock: batch.trackStock !== false,
  is_active: batch.isActive !== false,
  status: batch.status || (batch.isActive === false ? 'inactive' : 'active'),
  active_stock_status: toNumber(batch.activeStockStatus ?? batch.active_stock_status),
  expiry_date: batch.expiryDate ?? batch.expiry_date ?? null,
  alert_target_date: batch.alertTargetDate ?? batch.alert_target_date ?? batch.expiryDate ?? null,
  alert_type: batch.alertType ?? batch.alert_type ?? null,
  manufacturer_batch_id: optionalText(batch.manufacturerBatchId ?? batch.manufacturer_batch_id),
  supplier: optionalText(batch.supplier),
  attributes: batch.attributes ?? null,
  location: optionalText(batch.location),
  notes: optionalText(batch.notes),
  update_global_price: batch.updateGlobalPrice === true || batch.update_global_price === true,
  created_at: batch.createdAt || batch.created_at || nowIso(),
  updated_at: batch.updatedAt || batch.updated_at || nowIso(),
  metadata: { ...withoutFarCostAuthority(batch.metadata), phase: PRODUCT_CLOUD_PHASE }
});

export const cloudBatchToLocal = (batch = {}, existing = null, overrides = {}) => {
  const deletedAt = pick(batch, 'deleted_at', 'deletedAt', existing?.deletedAt || null);
  let metadata = batch.metadata || existing?.metadata || {};
  const previousAuthority = existing?.metadata?.farCostAuthorityV1;
  if (previousAuthority && !batch.metadata?.farCostAuthorityV1) {
    // Never carry known evidence across an old/full projection that omits it.
    metadata = { ...metadata, farCostAuthorityV1: {
      state: 'unknown', unitCost: null, hasAcquisitionHistory: previousAuthority.hasAcquisitionHistory !== false
    } };
  }

  return {
    ...existing,
    id: batch.id,
    productId: batch.product_id || batch.productId,
    sku: batch.sku || '',
    skuKey: batch.sku_key || batch.skuKey || '',
    stock: batch.stock === undefined || batch.stock === null
      ? toNumber(existing?.stock) : toNumber(batch.stock, existing?.stock ?? 0),
    ...projectCommittedStock(batch, existing),
    cost: batch.cost === undefined || batch.cost === null
      ? toNumber(existing?.cost) : toNumber(batch.cost, existing?.cost ?? 0),
    ...(metadata.farCostAuthorityV1 ? { costSource: metadata.farCostAuthorityV1.state === 'unknown'
      ? 'far_cost_unknown' : metadata.farCostAuthorityV1.state === 'zero_confirmed' ? 'far_cost_zero_confirmed' : 'receipt' } : {}),
    price: batch.price === undefined || batch.price === null
      ? toNumber(existing?.price) : toNumber(batch.price, existing?.price ?? 0),
    trackStock: batch.track_stock ?? batch.trackStock ?? true,
    isActive: deletedAt ? false : (batch.is_active ?? batch.isActive ?? true),
    status: batch.status || existing?.status || 'active',
    activeStockStatus: toNumber(batch.active_stock_status ?? batch.activeStockStatus),
    expiryDate: batch.expiry_date ?? batch.expiryDate ?? existing?.expiryDate ?? null,
    alertTargetDate: batch.alert_target_date ?? batch.alertTargetDate ?? existing?.alertTargetDate ?? null,
    alertType: batch.alert_type ?? batch.alertType ?? existing?.alertType ?? null,
    manufacturerBatchId: batch.manufacturer_batch_id ?? batch.manufacturerBatchId ?? existing?.manufacturerBatchId ?? null,
    supplier: batch.supplier ?? existing?.supplier ?? null,
    attributes: batch.attributes ?? existing?.attributes ?? null,
    location: batch.location ?? existing?.location ?? null,
    notes: batch.notes ?? existing?.notes ?? null,
    updateGlobalPrice: batch.update_global_price === true || batch.updateGlobalPrice === true,
    createdAt: pick(batch, 'created_at', 'createdAt', existing?.createdAt || nowIso()),
    updatedAt: pick(batch, 'updated_at', 'updatedAt', nowIso()),
    deletedAt,
    serverVersion: toNumber(batch.server_version ?? batch.serverVersion, existing?.serverVersion || null),
    cloudUpdatedAt: pick(batch, 'updated_at', 'cloudUpdatedAt', existing?.cloudUpdatedAt || null),
    syncStatus: overrides.syncStatus || PRODUCT_SYNC_STATUS.SYNCED,
    lastSyncedAt: overrides.lastSyncedAt || nowIso(),
    pendingOperationId: overrides.pendingOperationId ?? null,
    localMutationId: overrides.localMutationId ?? null,
    deletionPending: deletedAt ? false : (overrides.deletionPending ?? existing?.deletionPending ?? false),
    conflictReason: overrides.conflictReason ?? null,
    metadata
  };
};

export const markProductSyncConflict = (record = {}, reason = 'VERSION_CONFLICT') => ({
  ...record,
  syncStatus: PRODUCT_SYNC_STATUS.CONFLICT,
  conflictReason: reason,
  pendingOperationId: null
});
