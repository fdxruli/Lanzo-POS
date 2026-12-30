import { PRODUCT_CLOUD_PHASE, PRODUCT_SYNC_STATUS } from './productConstants';
import { normalizeModifierGroups } from '../../utils/restaurantModifiers';
import { getPharmacyClassification, pharmacyLegacyIndicators } from '../../utils/pharmacyClassification';
import { CANONICAL_BUSINESS_TYPES, normalizeBusinessType, resolveBusinessType } from '../../utils/businessType';
import { resolveEffectiveProductRubro } from './productDomainPolicy';

const nowIso = () => new Date().toISOString();
const text = (value) => String(value ?? '').trim();
const optionalText = (value) => text(value) || null;

const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const hasOwn = (source, key) => Object.prototype.hasOwnProperty.call(source || {}, key);

const hasProjectedValue = (source, keys) => keys.some((key) => hasOwn(source, key) && source[key] !== undefined);
const projectedValue = (source, keys, existing, existingKeys = keys, fallback = null) => {
  const sourceKey = keys.find((key) => hasOwn(source, key) && source[key] !== undefined);
  if (sourceKey) return source[sourceKey];
  const existingKey = existingKeys.find((key) => hasOwn(existing, key));
  return existingKey ? existing[existingKey] : fallback;
};
const hasVersionedProjection = (record) => hasProjectedValue(record, ['server_version', 'serverVersion']);
const PRODUCT_PROJECTION_FIELDS = Object.freeze([
  ['id'], ['license_id', 'licenseId'], ['category_id', 'categoryId'], ['name'], ['name_key', 'nameKey'],
  ['description'], ['barcode'], ['barcode_key', 'barcodeKey'], ['sku'], ['sku_key', 'skuKey'],
  ['image_ref', 'imageRef'], ['image_url', 'imageUrl'], ['location'], ['price'], ['cost'], ['stock'],
  ['committed_stock', 'committedStock'], ['min_stock', 'minStock'], ['max_stock', 'maxStock'],
  ['track_stock', 'trackStock'], ['is_active', 'isActive'], ['product_type', 'productType'], ['sale_type', 'saleType'],
  ['bulk_data', 'bulkData'], ['conversion_factor', 'conversionFactor'], ['batch_management', 'batchManagement'],
  ['recipe'], ['modifiers'], ['wholesale_tiers', 'wholesaleTiers'], ['prescription_type', 'prescriptionType'],
  ['active_substance', 'activeSubstance'], ['laboratory'], ['laboratory_id', 'laboratoryId'],
  ['requires_prescription', 'requiresPrescription'], ['presentation'], ['expiration_mode', 'expirationMode'],
  ['shelf_life_value', 'shelfLifeValue'], ['shelf_life_unit', 'shelfLifeUnit'],
  ['low_stock_alert_status', 'lowStockAlertStatus'], ['active_stock_status', 'activeStockStatus'],
  ['created_at', 'createdAt'], ['updated_at', 'updatedAt'], ['deleted_at', 'deletedAt'],
  ['server_version', 'serverVersion'], ['metadata']
]);
const BATCH_PROJECTION_FIELDS = Object.freeze([
  ['id'], ['license_id', 'licenseId'], ['product_id', 'productId'], ['sku'], ['sku_key', 'skuKey'],
  ['stock'], ['committed_stock', 'committedStock'], ['cost'], ['price'], ['track_stock', 'trackStock'],
  ['is_active', 'isActive'], ['status'], ['active_stock_status', 'activeStockStatus'], ['expiry_date', 'expiryDate'],
  ['alert_target_date', 'alertTargetDate'], ['alert_type', 'alertType'],
  ['manufacturer_batch_id', 'manufacturerBatchId'], ['supplier'], ['attributes'], ['location'], ['notes'],
  ['update_global_price', 'updateGlobalPrice'], ['created_at', 'createdAt'], ['updated_at', 'updatedAt'],
  ['deleted_at', 'deletedAt'], ['server_version', 'serverVersion'], ['metadata']
]);
const isCompleteProjection = (record, fields) => {
  if (!hasVersionedProjection(record)) return false;
  const declaredComplete = record.projection_complete ?? record.projectionComplete;
  if (declaredComplete === false) return false;
  const missingFields = fields.filter((aliases) => !hasProjectedValue(record, aliases));
  if (declaredComplete === true && missingFields.length > 0) {
    throw projectionFailure(missingFields[0][0], 'incomplete');
  }
  return missingFields.length === 0;
};
export const isCompleteCloudProductProjection = (product) => isCompleteProjection(product, PRODUCT_PROJECTION_FIELDS);
export const isCompleteCloudBatchProjection = (batch) => isCompleteProjection(batch, BATCH_PROJECTION_FIELDS);
const projectionFailure = (field, reason = 'invalid') => {
  const error = new Error(`PRODUCT_CLOUD_PROJECTION_${reason.toUpperCase()}:${field}`);
  error.code = `PRODUCT_CLOUD_PROJECTION_${reason.toUpperCase()}`;
  error.field = field;
  return error;
};
const validateFiniteNumber = (value, field, { nullable = false, nonNegative = false } = {}) => {
  if (value === null && nullable) return;
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) {
    throw projectionFailure(field);
  }
  if (nonNegative && Number(value) < 0) throw projectionFailure(field);
};
const validateBoolean = (value, field) => {
  if (typeof value !== 'boolean') throw projectionFailure(field);
};
const validateProjectedCalendarTimestamp = (value, field, { nullable = false } = {}) => {
  if (value === null && nullable) return;
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) {
    throw projectionFailure(field);
  }
};

const validateCloudProductProjection = (product) => {
  isCompleteCloudProductProjection(product);
  for (const [field, keys, config] of [
    ['price', ['price'], { nonNegative: true }], ['cost', ['cost'], { nonNegative: true }],
    ['stock', ['stock'], { nonNegative: true }],
    ['committed_stock', ['committed_stock', 'committedStock'], { nonNegative: true }],
    ['min_stock', ['min_stock', 'minStock'], { nullable: true, nonNegative: true }],
    ['max_stock', ['max_stock', 'maxStock'], { nullable: true, nonNegative: true }],
    ['shelf_life_value', ['shelf_life_value', 'shelfLifeValue'], { nullable: true, nonNegative: true }]
  ]) {
    if (hasProjectedValue(product, keys)) validateFiniteNumber(projectedValue(product, keys), field, config);
  }
  for (const [field, keys] of [
    ['track_stock', ['track_stock', 'trackStock']], ['is_active', ['is_active', 'isActive']]
  ]) {
    if (hasProjectedValue(product, keys)) validateBoolean(projectedValue(product, keys), field);
  }
  const requiresPrescriptionKeys = ['requires_prescription', 'requiresPrescription'];
  const hasRequiresPrescription = hasProjectedValue(product, requiresPrescriptionKeys);
  const requiresPrescription = projectedValue(product, requiresPrescriptionKeys);
  if (hasRequiresPrescription && requiresPrescription !== null && typeof requiresPrescription !== 'boolean') {
    throw projectionFailure('requires_prescription');
  }
  const activeStockStatus = projectedValue(product, ['active_stock_status', 'activeStockStatus']);
  if (hasProjectedValue(product, ['active_stock_status', 'activeStockStatus'])
    && (activeStockStatus === null || ![0, 1].includes(Number(activeStockStatus)))) throw projectionFailure('active_stock_status');
  if (hasProjectedValue(product, ['metadata']) && !isRecord(product.metadata)) throw projectionFailure('metadata');
  const pharmacy = getPharmacyClassification(product);
  if (pharmacy.recorded && (pharmacy.kind === 'other' || pharmacy.status === 'confirmed')) {
    const compatible = pharmacyLegacyIndicators(product);
    if (hasRequiresPrescription && requiresPrescription !== compatible.requiresPrescription) {
      throw projectionFailure('requires_prescription');
    }
    const prescriptionTypeKeys = ['prescription_type', 'prescriptionType'];
    if (hasProjectedValue(product, prescriptionTypeKeys)) {
      const expectedPrescriptionType = compatible.prescriptionType ?? null;
      const receivedPrescriptionType = projectedValue(product, prescriptionTypeKeys);
      if ((receivedPrescriptionType || null) !== expectedPrescriptionType) {
        throw projectionFailure('prescription_type');
      }
    }
  }
  if (hasProjectedValue(product, ['name']) && (product.name === null || !String(product.name || '').trim())) {
    throw projectionFailure('name');
  }
  if (hasProjectedValue(product, ['product_type', 'productType'])
    && !['sellable', 'ingredient'].includes(String(projectedValue(product, ['product_type', 'productType'])))) {
    throw projectionFailure('product_type');
  }
  if (hasProjectedValue(product, ['sale_type', 'saleType'])
    && (projectedValue(product, ['sale_type', 'saleType']) === null
      || !String(projectedValue(product, ['sale_type', 'saleType'])).trim())) throw projectionFailure('sale_type');
  for (const [field, keys] of [['created_at', ['created_at', 'createdAt']], ['updated_at', ['updated_at', 'updatedAt']]]) {
    if (hasProjectedValue(product, keys)) validateProjectedCalendarTimestamp(projectedValue(product, keys), field);
  }
  const expirationMode = projectedValue(product, ['expiration_mode', 'expirationMode']);
  if (expirationMode !== undefined && expirationMode !== null
    && !['STRICT', 'SHELF_LIFE', 'NONE'].includes(String(expirationMode).toUpperCase())) {
    throw projectionFailure('expiration_mode');
  }
  if (hasProjectedValue(product, ['expiration_mode', 'expirationMode']) && expirationMode === null) {
    throw projectionFailure('expiration_mode');
  }
  if (String(expirationMode || '').toUpperCase() === 'SHELF_LIFE') {
    const shelfLife = projectedValue(product, ['shelf_life_value', 'shelfLifeValue']);
    if (!Number.isFinite(Number(shelfLife)) || Number(shelfLife) <= 0) {
      throw projectionFailure('shelf_life_value');
    }
  }
  const serverVersion = projectedValue(product, ['server_version', 'serverVersion']);
  if (hasVersionedProjection(product)
    && (!Number.isSafeInteger(Number(serverVersion)) || Number(serverVersion) < 1)) {
    throw projectionFailure('server_version');
  }
};

const validateCloudBatchProjection = (batch) => {
  const completeProjection = isCompleteCloudBatchProjection(batch);
  for (const [field, keys] of [
    ['stock', ['stock']], ['committed_stock', ['committed_stock', 'committedStock']],
    ['cost', ['cost']], ['price', ['price']]
  ]) {
    if (hasProjectedValue(batch, keys)) validateFiniteNumber(projectedValue(batch, keys), field, { nonNegative: true });
  }
  for (const [field, keys] of [
    ['track_stock', ['track_stock', 'trackStock']], ['is_active', ['is_active', 'isActive']]
  ]) {
    if (hasProjectedValue(batch, keys)) validateBoolean(projectedValue(batch, keys), field);
  }
  if (hasProjectedValue(batch, ['update_global_price', 'updateGlobalPrice'])) {
    validateBoolean(projectedValue(batch, ['update_global_price', 'updateGlobalPrice']), 'update_global_price');
  }
  for (const [field, keys] of [
    ['expiry_date', ['expiry_date', 'expiryDate']],
    ['alert_target_date', ['alert_target_date', 'alertTargetDate']]
  ]) {
    if (hasProjectedValue(batch, keys)) validateProjectedCalendarTimestamp(projectedValue(batch, keys), field, { nullable: true });
  }
  const status = projectedValue(batch, ['status']);
  if (hasProjectedValue(batch, ['status']) && !['active', 'inactive', 'archived'].includes(status)) throw projectionFailure('status');
  const activeStockStatus = projectedValue(batch, ['active_stock_status', 'activeStockStatus']);
  if (hasProjectedValue(batch, ['active_stock_status', 'activeStockStatus'])
    && (activeStockStatus === null || ![0, 1].includes(Number(activeStockStatus)))) throw projectionFailure('active_stock_status');
  if (hasProjectedValue(batch, ['metadata']) && !isRecord(batch.metadata)) throw projectionFailure('metadata');
  const productId = projectedValue(batch, ['product_id', 'productId']);
  if (hasProjectedValue(batch, ['product_id', 'productId'])
    && (productId === null || productId === '')) throw projectionFailure('product_id');
  if (completeProjection && (productId === null || productId === undefined || productId === '')) throw projectionFailure('product_id');
  for (const [field, keys] of [['created_at', ['created_at', 'createdAt']], ['updated_at', ['updated_at', 'updatedAt']]]) {
    if (hasProjectedValue(batch, keys)) validateProjectedCalendarTimestamp(projectedValue(batch, keys), field);
  }
  const serverVersion = projectedValue(batch, ['server_version', 'serverVersion']);
  if (hasVersionedProjection(batch)
    && (!Number.isSafeInteger(Number(serverVersion)) || Number(serverVersion) < 1)) {
    throw projectionFailure('server_version');
  }
};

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
  if (hasProjectedValue(product, [snakeKey, camelKey])) return projectedValue(product, [snakeKey, camelKey]);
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
  validateCloudProductProjection(product);
  const completeProjection = isCompleteCloudProductProjection(product);
  const deletedAt = pick(product, 'deleted_at', 'deletedAt', existing?.deletedAt || null);
  const name = projectedValue(product, ['name'], existing, ['name'], '');
  const complexFields = normalizeProductComplexFields({
    bulkData: resolveComplexField(product, existing, 'bulk_data', 'bulkData'),
    conversionFactor: resolveComplexField(product, existing, 'conversion_factor', 'conversionFactor'),
    batchManagement: resolveComplexField(product, existing, 'batch_management', 'batchManagement'),
    recipe: resolveComplexField(product, existing, 'recipe', 'recipe'),
    modifiers: hasProjectedValue(product, ['modifiers'])
      ? projectedValue(product, ['modifiers'])
      : (existing?.modifiers ?? []),
    wholesaleTiers: resolveComplexField(product, existing, 'wholesale_tiers', 'wholesaleTiers')
  });
  const metadata = { ...(existing?.metadata || {}), ...(isRecord(product.metadata) ? product.metadata : {}) };
  const persistedRubro = product.rubroContext ?? product.rubro_context
    ?? metadata.rubro_context ?? metadata.rubroContext ?? existing?.rubroContext;
  const persistedResolution = resolveBusinessType(persistedRubro);
  const effectiveRubro = resolveEffectiveProductRubro({ ...existing, ...product, metadata }).value;
  const cloudRubroContext = persistedResolution.value
    || (persistedResolution.status === 'unknown'
      ? persistedResolution.rawValue
      : (effectiveRubro || existing?.rubroContext || null));
  const pharmacy = getPharmacyClassification({ metadata, pharmacy: product.pharmacy || existing?.pharmacy });
  const compatible = pharmacyLegacyIndicators({ ...product, metadata, pharmacy });

  return {
    ...existing,
    id: product.id,
    name,
    name_lower: text(name).toLowerCase(),
    category: projectedValue(product, ['category'], existing, ['category'], '') ?? '',
    categoryId: projectedValue(product, ['category_id', 'categoryId'], existing, ['categoryId', 'category_id'], '') ?? '',
    description: projectedValue(product, ['description'], existing, ['description'], '') ?? '',
    barcode: projectedValue(product, ['barcode'], existing, ['barcode'], '') ?? '',
    barcode_normalized: projectedValue(product, ['barcode_key', 'barcode_normalized'], existing,
      ['barcode_normalized', 'barcode_key'], '') ?? '',
    sku: projectedValue(product, ['sku'], existing, ['sku'], '') ?? '',
    sku_normalized: projectedValue(product, ['sku_key', 'sku_normalized'], existing,
      ['sku_normalized', 'sku_key'], '') ?? '',
    image: projectedValue(product, ['image_ref', 'imageRef', 'image'], existing, ['image', 'imageRef'], null),
    imageRef: projectedValue(product, ['image_ref', 'imageRef'], existing, ['imageRef'], null),
    imageUrl: projectedValue(product, ['image_url', 'imageUrl'], existing, ['imageUrl'], null),
    location: projectedValue(product, ['location'], existing, ['location'], '') ?? '',
    supplier: hasOwn(metadata, 'primary_supplier') ? (metadata.primary_supplier ?? '') : (existing?.supplier ?? ''),
    price: toNumber(projectedValue(product, ['price'], existing, ['price'], 0)),
    cost: toNumber(projectedValue(product, ['cost'], existing, ['cost'], 0)),
    stock: toNumber(projectedValue(product, ['stock'], existing, ['stock'], 0)),
    ...projectCommittedStock(product, existing),
    minStock: projectedValue(product, ['min_stock', 'minStock'], existing, ['minStock', 'min_stock'], null),
    maxStock: projectedValue(product, ['max_stock', 'maxStock'], existing, ['maxStock', 'max_stock'], null),
    trackStock: projectedValue(product, ['track_stock', 'trackStock'], existing, ['trackStock'], true),
    isActive: deletedAt ? false : projectedValue(product, ['is_active', 'isActive'], existing, ['isActive'], true),
    productType: projectedValue(product, ['product_type', 'productType'], existing, ['productType'], 'sellable') || 'sellable',
    saleType: projectedValue(product, ['sale_type', 'saleType'], existing, ['saleType'], 'unit') || 'unit',
    rubroContext: cloudRubroContext || existing?.rubroContext,
    ...complexFields,
    prescriptionType: compatible.prescriptionType,
    activeSubstance: projectedValue(product, ['active_substance', 'activeSubstance'], existing, ['activeSubstance'], undefined),
    laboratory: projectedValue(product, ['laboratory'], existing, ['laboratory'], undefined),
    laboratoryId: Object.hasOwn(product, 'laboratory_id') ? product.laboratory_id
      : (Object.hasOwn(product, 'laboratoryId') ? product.laboratoryId
        : (product.laboratory === existing?.laboratory ? existing?.laboratoryId : undefined)),
    requiresPrescription: compatible.requiresPrescription,
    presentation: projectedValue(product, ['presentation'], existing, ['presentation'], null),
    expirationMode: String(projectedValue(product, ['expiration_mode', 'expirationMode'], existing, ['expirationMode'], 'NONE') || 'NONE').toUpperCase(),
    shelfLifeValue: projectedValue(product, ['shelf_life_value', 'shelfLifeValue'], existing, ['shelfLifeValue'], null),
    shelfLifeUnit: projectedValue(product, ['shelf_life_unit', 'shelfLifeUnit'], existing, ['shelfLifeUnit'], null),
    lowStockAlertStatus: projectedValue(product, ['low_stock_alert_status', 'lowStockAlertStatus'], existing, ['lowStockAlertStatus'], null),
    activeStockStatus: toNumber(projectedValue(product, ['active_stock_status', 'activeStockStatus'], existing, ['activeStockStatus'], 0)),
    createdAt: pick(product, 'created_at', 'createdAt', existing?.createdAt || nowIso()),
    updatedAt: pick(product, 'updated_at', 'updatedAt', nowIso()),
    deletedAt,
    serverVersion: hasVersionedProjection(product) && !completeProjection
      ? (existing?.serverVersion ?? null)
      : toNumber(product.server_version ?? product.serverVersion, existing?.serverVersion || null),
    cloudUpdatedAt: hasVersionedProjection(product) && !completeProjection
      ? (existing?.cloudUpdatedAt ?? null)
      : pick(product, 'updated_at', 'cloudUpdatedAt', existing?.cloudUpdatedAt || null),
    syncStatus: overrides.syncStatus || (completeProjection
      ? PRODUCT_SYNC_STATUS.SYNCED
      : (hasVersionedProjection(product) ? PRODUCT_SYNC_STATUS.ERROR : (existing?.syncStatus || PRODUCT_SYNC_STATUS.LOCAL))),
    lastSyncedAt: overrides.lastSyncedAt || (completeProjection
      ? nowIso() : (hasVersionedProjection(product) ? null : (existing?.lastSyncedAt ?? null))),
    ...(hasVersionedProjection(product) && !completeProjection
      ? { projectionStatus: 'partial', conflictReason: 'CLOUD_PARTIAL_PROJECTION' } : {}),
    pendingOperationId: overrides.pendingOperationId ?? null,
    localMutationId: overrides.localMutationId ?? null,
    deletionPending: deletedAt ? false : (overrides.deletionPending ?? existing?.deletionPending ?? false),
    conflictReason: overrides.conflictReason ?? (hasVersionedProjection(product) && !completeProjection
      ? 'CLOUD_PARTIAL_PROJECTION' : null),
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
  attributes: isRecord(batch.attributes) ? batch.attributes : {},
  location: optionalText(batch.location),
  notes: optionalText(batch.notes),
  update_global_price: batch.updateGlobalPrice === true || batch.update_global_price === true,
  created_at: batch.createdAt || batch.created_at || nowIso(),
  updated_at: batch.updatedAt || batch.updated_at || nowIso(),
  metadata: { ...withoutFarCostAuthority(batch.metadata), phase: PRODUCT_CLOUD_PHASE }
});

export const cloudBatchToLocal = (batch = {}, existing = null, overrides = {}) => {
  validateCloudBatchProjection(batch);
  const completeProjection = isCompleteCloudBatchProjection(batch);
  const deletedAt = pick(batch, 'deleted_at', 'deletedAt', existing?.deletedAt || null);
  let metadata = hasOwn(batch, 'metadata') && batch.metadata !== undefined
    ? (isRecord(batch.metadata) ? batch.metadata : {})
    : (existing?.metadata || {});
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
    productId: projectedValue(batch, ['product_id', 'productId'], existing, ['productId'], null),
    sku: projectedValue(batch, ['sku'], existing, ['sku'], '') ?? '',
    skuKey: projectedValue(batch, ['sku_key', 'skuKey'], existing, ['skuKey'], '') ?? '',
    stock: toNumber(projectedValue(batch, ['stock'], existing, ['stock'], 0)),
    ...projectCommittedStock(batch, existing),
    cost: toNumber(projectedValue(batch, ['cost'], existing, ['cost'], 0)),
    ...(metadata.farCostAuthorityV1 ? { costSource: metadata.farCostAuthorityV1.state === 'unknown'
      ? 'far_cost_unknown' : metadata.farCostAuthorityV1.state === 'zero_confirmed' ? 'far_cost_zero_confirmed' : 'receipt' } : {}),
    price: toNumber(projectedValue(batch, ['price'], existing, ['price'], 0)),
    trackStock: projectedValue(batch, ['track_stock', 'trackStock'], existing, ['trackStock'], true),
    isActive: deletedAt ? false : projectedValue(batch, ['is_active', 'isActive'], existing, ['isActive'], true),
    status: projectedValue(batch, ['status'], existing, ['status'], 'active') || 'active',
    activeStockStatus: toNumber(projectedValue(batch, ['active_stock_status', 'activeStockStatus'], existing, ['activeStockStatus'], 0)),
    expiryDate: hasVersionedProjection(batch) && !isCompleteCloudBatchProjection(batch)
      && !hasProjectedValue(batch, ['expiry_date', 'expiryDate'])
      ? null : projectedValue(batch, ['expiry_date', 'expiryDate'], existing, ['expiryDate'], null),
    alertTargetDate: hasVersionedProjection(batch) && !isCompleteCloudBatchProjection(batch)
      && !hasProjectedValue(batch, ['alert_target_date', 'alertTargetDate'])
      ? null : projectedValue(batch, ['alert_target_date', 'alertTargetDate'], existing, ['alertTargetDate'], null),
    alertType: projectedValue(batch, ['alert_type', 'alertType'], existing, ['alertType'], null),
    manufacturerBatchId: projectedValue(batch, ['manufacturer_batch_id', 'manufacturerBatchId'], existing, ['manufacturerBatchId'], null),
    supplier: projectedValue(batch, ['supplier'], existing, ['supplier'], null),
    attributes: projectedValue(batch, ['attributes'], existing, ['attributes'], null),
    location: projectedValue(batch, ['location'], existing, ['location'], null),
    notes: projectedValue(batch, ['notes'], existing, ['notes'], null),
    updateGlobalPrice: projectedValue(batch, ['update_global_price', 'updateGlobalPrice'], existing,
      ['updateGlobalPrice'], false) === true,
    createdAt: pick(batch, 'created_at', 'createdAt', existing?.createdAt || nowIso()),
    updatedAt: pick(batch, 'updated_at', 'updatedAt', nowIso()),
    deletedAt,
    serverVersion: hasVersionedProjection(batch) && !completeProjection
      ? (existing?.serverVersion ?? null)
      : toNumber(batch.server_version ?? batch.serverVersion, existing?.serverVersion || null),
    cloudUpdatedAt: hasVersionedProjection(batch) && !completeProjection
      ? (existing?.cloudUpdatedAt ?? null)
      : pick(batch, 'updated_at', 'cloudUpdatedAt', existing?.cloudUpdatedAt || null),
    syncStatus: overrides.syncStatus || (completeProjection
      ? PRODUCT_SYNC_STATUS.SYNCED
      : (hasVersionedProjection(batch) ? PRODUCT_SYNC_STATUS.ERROR : (existing?.syncStatus || PRODUCT_SYNC_STATUS.LOCAL))),
    lastSyncedAt: overrides.lastSyncedAt || (completeProjection
      ? nowIso() : (hasVersionedProjection(batch) ? null : (existing?.lastSyncedAt ?? null))),
    ...(hasVersionedProjection(batch) && !completeProjection
      ? { projectionStatus: 'partial', conflictReason: 'CLOUD_PARTIAL_PROJECTION' } : {}),
    pendingOperationId: overrides.pendingOperationId ?? null,
    localMutationId: overrides.localMutationId ?? null,
    deletionPending: deletedAt ? false : (overrides.deletionPending ?? existing?.deletionPending ?? false),
    conflictReason: overrides.conflictReason ?? (hasVersionedProjection(batch) && !completeProjection
      ? 'CLOUD_PARTIAL_PROJECTION' : null),
    metadata
  };
};

export const markProductSyncConflict = (record = {}, reason = 'VERSION_CONFLICT') => ({
  ...record,
  syncStatus: PRODUCT_SYNC_STATUS.CONFLICT,
  conflictReason: reason,
  pendingOperationId: null
});
