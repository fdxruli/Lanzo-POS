import { extractCalendarDate, daysBetween } from '../utils/dateUtils';

const asText = (value) => (typeof value === 'string' ? value.trim() : '');

const normalizeDate = (value, field, alertId) => {
  if (value === null || value === undefined || value === '') return null;
  const date = extractCalendarDate(value);
  if (!date) throw new Error(`CLOUD_EXPIRATION_REPORT_INVALID_${field.toUpperCase()}:${alertId}`);
  return date;
};

export const getCloudExpirationReportRows = (response) => {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('CLOUD_EXPIRATION_REPORT_INVALID_RESPONSE');
  }
  if (response.success !== true || !response.summary || typeof response.summary !== 'object'
      || Array.isArray(response.summary) || !Array.isArray(response.items)
      || !Array.isArray(response.batches)) {
    throw new Error('CLOUD_EXPIRATION_REPORT_INCOMPLETE');
  }
  if (response.items.length !== response.batches.length) {
    throw new Error('CLOUD_EXPIRATION_REPORT_INCONSISTENT');
  }
  const totalItems = Number(response.summary.total_items);
  if (!Number.isInteger(totalItems) || totalItems !== response.items.length) {
    throw new Error('CLOUD_EXPIRATION_REPORT_SUMMARY_MISMATCH');
  }
  const businessDate = normalizeDate(response.business_date, 'business_date', 'report');
  if (!businessDate || !asText(response.business_timezone)) {
    throw new Error('CLOUD_EXPIRATION_REPORT_CALENDAR_CONTEXT_MISSING');
  }

  const seenAlerts = new Set();
  const seenBatches = new Set();
  response.items.forEach((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('CLOUD_EXPIRATION_REPORT_INVALID_ROW');
    }
    const recordType = asText(row.record_type || row.recordType).toLowerCase();
    const alertId = asText(row.alert_id || row.alertId || row.id);
    const productId = asText(row.product_id || row.productId);
    if (!['batch', 'product'].includes(recordType) || !alertId || !productId || seenAlerts.has(alertId)) {
      throw new Error('CLOUD_EXPIRATION_REPORT_INVALID_IDENTITY');
    }
    seenAlerts.add(alertId);
    if (recordType === 'batch') {
      const batchId = asText(row.batch_id || row.batchId);
      const hasServerVersion = Object.prototype.hasOwnProperty.call(row, 'server_version')
        || Object.prototype.hasOwnProperty.call(row, 'serverVersion');
      const rawServerVersion = row.server_version ?? row.serverVersion;
      const serverVersion = rawServerVersion === null || rawServerVersion === undefined
        ? null : Number(rawServerVersion);
      if (!batchId || seenBatches.has(batchId) || !hasServerVersion
          || (serverVersion !== null && (!Number.isInteger(serverVersion) || serverVersion < 1))) {
        throw new Error('CLOUD_EXPIRATION_REPORT_INVALID_BATCH_SNAPSHOT');
      }
      seenBatches.add(batchId);
    }
    normalizeDate(row.expiry_date ?? row.expiryDate, 'expiry_date', alertId);
    normalizeDate(row.alert_target_date ?? row.alertTargetDate, 'alert_target_date', alertId);
    if (row.days_remaining !== null && row.days_remaining !== undefined
        && !Number.isFinite(Number(row.days_remaining))) {
      throw new Error('CLOUD_EXPIRATION_REPORT_INVALID_DAYS_REMAINING');
    }
  });
  return response.items;
};

export const normalizeCloudExpirationReport = (response) => {
  const rows = getCloudExpirationReportRows(response);
  const today = normalizeDate(response.business_date, 'business_date', 'report');
  return rows.map((row) => {
    const recordType = asText(row.record_type || row.recordType).toLowerCase();
    const isProductRecord = recordType === 'product';
    const alertId = asText(row.alert_id || row.alertId || row.id);
    const batchId = isProductRecord ? null : asText(row.batch_id || row.batchId);
    const expiryDate = normalizeDate(row.expiry_date ?? row.expiryDate, 'expiry_date', alertId);
    const alertTargetDate = normalizeDate(
      row.alert_target_date ?? row.alertTargetDate,
      'alert_target_date',
      alertId
    );
    const expirationMode = row.expiration_mode || row.expirationMode || 'NONE';
    const missingLegalExpiry = !isProductRecord && expirationMode === 'STRICT' && !expiryDate;
    const rawDaysRemaining = row.days_remaining ?? row.daysRemaining;
    const rawServerVersion = row.server_version ?? row.serverVersion;
    const daysRemaining = missingLegalExpiry
      ? null
      : (rawDaysRemaining === null || rawDaysRemaining === undefined
        ? (alertTargetDate ? daysBetween(today, alertTargetDate) : null)
        : Number(rawDaysRemaining));
    const stock = Number(
      row.available_stock ?? row.availableStock ?? row.available_quantity
      ?? row.availableQuantity ?? row.parent_available_stock ?? row.stock ?? 0
    );
    const productName = row.product_name || row.productName || row.name
      || `Producto (${row.product_id || 'sin ID'})`;

    return {
      id: alertId,
      alertId,
      batchId,
      serverVersion: isProductRecord || rawServerVersion === null || rawServerVersion === undefined
        ? null : Number(rawServerVersion),
      productId: asText(row.product_id || row.productId),
      productName,
      name: productName,
      stock: Number.isFinite(stock) ? stock : 0,
      currentStock: Number.isFinite(stock) ? stock : 0,
      availableStock: Number.isFinite(stock) ? stock : 0,
      parentAvailableStock: Number(row.parent_available_stock ?? row.parentAvailableStock ?? stock) || 0,
      expiryDate,
      alertTargetDate,
      alertType: row.alert_type || row.alertType || (isProductRecord ? 'REGULARIZACION_STOCK' : 'CADUCIDAD_LEGAL'),
      expiryStatus: missingLegalExpiry ? 'missing' : (row.expiry_status || row.expiryStatus || null),
      operationalCategory: missingLegalExpiry ? 'fecha_pendiente'
        : (row.operational_category || row.operationalCategory || null),
      expirationMode,
      daysRemaining,
      daysLeft: daysRemaining,
      batchSku: isProductRecord
        ? (row.status_label || row.statusLabel || row.message || 'Producto')
        : (row.batch_sku || row.batchSku || 'Lote'),
      location: row.location || '',
      type: isProductRecord ? 'Producto' : 'Lote',
      recordType,
      statusLabel: missingLegalExpiry ? 'Fecha de caducidad pendiente'
        : (row.status_label || row.statusLabel || null),
      message: missingLegalExpiry ? 'Captura la fecha legal de caducidad de este lote.' : (row.message || null),
      canMoveToWaste: row.can_move_to_waste ?? row.canMoveToWaste ?? !isProductRecord,
      canCreateBatchFromStock: row.can_create_batch_from_stock ?? row.canCreateBatchFromStock ?? false,
      canAdjustStock: row.can_adjust_stock ?? row.canAdjustStock ?? false,
      urgencyLevel: row.urgency_level || row.urgencyLevel || 'medium'
    };
  }).sort((left, right) => {
    if (left.daysRemaining === null) return right.daysRemaining === null ? 0 : 1;
    if (right.daysRemaining === null) return -1;
    return left.daysRemaining - right.daysRemaining;
  });
};
