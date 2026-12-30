const BATCH_EDIT_CONFLICT_FIELDS = [
  ['productId', 'product_id', 'text'],
  ['stock', 'stock', 'number'],
  ['committedStock', 'committed_stock', 'number'],
  ['cost', 'cost', 'number'],
  ['price', 'price', 'number'],
  ['sku', 'sku', 'text'],
  ['skuKey', 'sku_key', 'text'],
  ['supplier', 'supplier', 'text'],
  ['manufacturerBatchId', 'manufacturer_batch_id', 'text'],
  ['expiryDate', 'expiry_date', 'text'],
  ['alertTargetDate', 'alert_target_date', 'text'],
  ['alertType', 'alert_type', 'text'],
  ['attributes', 'attributes', 'object'],
  ['location', 'location', 'text'],
  ['notes', 'notes', 'text'],
  ['trackStock', 'track_stock', 'boolean'],
  ['isActive', 'is_active', 'boolean'],
  ['isArchived', 'is_archived', 'boolean'],
  ['status', 'status', 'text'],
  ['deletedAt', 'deleted_at', 'text'],
  ['updateGlobalPrice', 'update_global_price', 'boolean'],
  ['createdAt', 'created_at', 'text']
];

const normalizeServerVersion = (batch) => {
  const value = batch?.serverVersion ?? batch?.server_version ?? null;
  if (value === null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : String(value);
};

const normalizeValue = (value, kind) => {
  if (value === null || value === undefined) {
    if (kind === 'number') return 0;
    if (kind === 'text') return '';
    return null;
  }
  if (kind === 'number') {
    if (value === '') return 0;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : String(value);
  }
  if (kind === 'text') return String(value);
  if (kind === 'boolean') return Boolean(value);
  if (kind === 'object' && typeof value === 'object') {
    if (Array.isArray(value)) return value.map((item) => normalizeValue(item, 'object'));
    return Object.fromEntries(Object.keys(value).sort().map((key) => [
      key,
      normalizeValue(value[key], 'object')
    ]));
  }
  return value;
};

export const hasBatchChangedSinceSnapshot = (openedBatch, currentBatch, { ignoreExpirationDates = false } = {}) => {
  if (!openedBatch || !currentBatch || String(openedBatch.id) !== String(currentBatch.id)) return true;
  if (normalizeServerVersion(openedBatch) !== normalizeServerVersion(currentBatch)) return true;

  return BATCH_EDIT_CONFLICT_FIELDS.some(([camelKey, snakeKey, kind]) => {
    if (ignoreExpirationDates && ['expiryDate', 'alertTargetDate'].includes(camelKey)) return false;
    const openedValue = openedBatch[camelKey] ?? openedBatch[snakeKey];
    const currentValue = currentBatch[camelKey] ?? currentBatch[snakeKey];
    return JSON.stringify(normalizeValue(openedValue, kind))
      !== JSON.stringify(normalizeValue(currentValue, kind));
  });
};
