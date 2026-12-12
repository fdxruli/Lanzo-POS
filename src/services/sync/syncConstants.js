export const POS_SYNC_STORES = Object.freeze({
  OUTBOX: 'sync_outbox',
  META: 'sync_meta',
  CONFLICTS: 'sync_conflicts'
});

export const SYNC_STATUS = Object.freeze({
  DISABLED: 'disabled',
  ONLINE: 'online',
  OFFLINE: 'offline',
  DEGRADED: 'degraded',
  ERROR: 'error'
});

export const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  UPDATE_REQUIRED: 'update_required',
  SYNCED: 'synced',
  FAILED: 'failed',
  CONFLICT: 'conflict',
  CANCELLED_BEFORE_DISPATCH: 'cancelled_before_dispatch'
});

export const CONFLICT_STATUS = Object.freeze({
  PENDING: 'pending',
  RESOLVED: 'resolved',
  IGNORED: 'ignored'
});

export const SYNC_ENTITY_TYPES = Object.freeze({
  CUSTOMER: 'customer',
  CUSTOMER_LEDGER: 'customer_ledger',
  CUSTOMER_CREDIT: 'customer_credit',
  CUSTOMER_PAYMENT: 'customer_payment',
  CATEGORY: 'category',
  ACTIVE_INGREDIENT: 'active_ingredient',
  LABORATORY: 'laboratory',
  PRODUCT: 'product',
  PRODUCT_BATCH: 'product_batch',
  INVENTORY_ENTRY: 'inventory_entry',
  PREPARATION_STATION: 'preparation_station',
  RESTAURANT_ORDER: 'restaurant_order',
  RESTAURANT_ORDER_ITEM: 'restaurant_order_item',
  INVENTORY_MOVEMENT: 'inventory_movement',
  CASH: 'cash',
  CASH_SESSION: 'cash_session',
  CASH_MOVEMENT: 'cash_movement',
  SALE: 'sale',
  SALE_ITEM: 'sale_item',
  SALE_PAYMENT: 'sale_payment',
  SALE_CANCELLATION: 'sale_cancellation',
  LAYAWAY: 'layaway',
  LAYAWAY_PAYMENT: 'layaway_payment',
  LAYAWAY_INVENTORY_RESERVATION: 'layaway_inventory_reservation',
  REPORT: 'report',
  GENERIC: 'generic'
});

export const SYNC_OPERATIONS = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  RESTORE: 'restore',
  UPSERT: 'upsert',
  UPSERT_SHADOW: 'upsert_shadow',
  CANCEL_SHADOW: 'cancel_shadow',
  CLOUD_COMMIT: 'cloud_commit',
  CANCEL: 'cancel',
  PULL_SNAPSHOT: 'pull_snapshot',
  PULL_CHANGES: 'pull_changes',
  TOGGLE_STATUS: 'toggle_status',
  STATUS_UPDATE: 'status_update',
  OPEN: 'open',
  CLOSE: 'close',
  MOVEMENT: 'movement',
  ADJUST: 'adjust',
  INVENTORY_ENTRY: 'inventory_entry',
  UNKNOWN: 'unknown'
});

export const SYNC_META_KEYS = Object.freeze({
  LAST_CHANGE_SEQ: 'pos_last_change_seq',
  LAYAWAY_LAST_CHANGE_SEQ: 'layaway_last_change_seq',
  DEFERRED_READ_PENDING: 'pos_deferred_read_pending',
  DEFERRED_PULL_RETRY_AFTER_AT: 'pos_deferred_pull_retry_after_at',
  DEFERRED_HANDLER_READS: 'pos_deferred_handler_reads',
  SYNC_ENABLED: 'pos_sync_enabled',
  LAST_FULL_PULL_AT: 'pos_last_full_pull_at',
  REALTIME_STATUS: 'pos_realtime_status',
  LAST_PULL_AT: 'pos_last_pull_at',
  LAST_PULL_ERROR: 'pos_last_pull_error'
});

export const POS_SYNC_REALTIME_PULL_DEBOUNCE_MS = 1000;
export const POS_SYNC_FOCUS_PULL_COOLDOWN_MS = 60 * 1000;
export const POS_SYNC_HTTP_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
export const POS_SYNC_MAX_PULL_LIMIT = 500;
export const POS_SYNC_DEFERRED_PULL_RETRY = Object.freeze({
  BASE_DELAY_MS: 2000,
  MAX_DELAY_MS: 60 * 1000
});

export const POS_BOOTSTRAP_JITTER_MS = Object.freeze({
  MIN: 500,
  MAX: 3500
});

export const POS_DEFERRED_SNAPSHOT_DELAY_MS = Object.freeze({
  PRODUCTS: 1500,
  CUSTOMERS: 2500,
  CASH: 2000,
  CREDIT: 3000,
  SALES: 4000,
  LAYAWAYS: 3500,
  REPORTS: 5000
});

export const POS_BOOTSTRAP_RESOURCES = Object.freeze({
  POS: 'pos',
  PRODUCTS: 'products',
  CUSTOMERS: 'customers',
  CASH: 'cash',
  CREDIT: 'credit',
  SALES: 'sales',
  LAYAWAYS: 'layaways',
  REPORTS: 'reports'
});

const BOOTSTRAP_DEFERRED_START_REASONS = new Set([
  'app_ready',
  'initial_bootstrap',
  'store_update',
  'state_change'
]);

export const shouldDeferPosBootstrapStartHook = (reason = '', { force = false } = {}) => {
  if (force) return false;
  return BOOTSTRAP_DEFERRED_START_REASONS.has(String(reason || '').toLowerCase());
};

export const SYNC_LIMITS = Object.freeze({
  DEFAULT_PULL_LIMIT: POS_SYNC_MAX_PULL_LIMIT,
  MAX_PULL_LIMIT: POS_SYNC_MAX_PULL_LIMIT,
  DEFAULT_OUTBOX_LIMIT: 50,
  STUCK_PROCESSING_MS: 2 * 60 * 1000
});

export const RETRY_CONFIG = Object.freeze({
  BASE_DELAY_MS: 1500,
  MAX_DELAY_MS: 60 * 1000,
  MAX_ATTEMPTS: 8
});

export const ENABLE_CLOUD_SALE_CANCELLATIONS =
  import.meta.env.VITE_ENABLE_CLOUD_SALE_CANCELLATIONS !== 'false';

// Layaways remain local/FREE until both the build flag and the server
// capability are explicitly enabled. The migration intentionally grants the
// server capability to no plan by default.
export const ENABLE_CLOUD_LAYAWAYS =
  import.meta.env.VITE_ENABLE_CLOUD_LAYAWAYS === 'true';

export const isFeatureEnabled = (features = {}, featureName) => (
  features?.[featureName] === true || features?.[featureName] === 'true'
);

export const getPlanFeaturesFromLicenseDetails = (licenseDetails = {}) => (
  licenseDetails?.features || licenseDetails?.details?.features || {}
);

export const isCloudPosSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync');
};

export const isPharmacyCloudAuthorityRequired = (licenseDetails = {}) => {
  const plan = String(licenseDetails?.plan_code || licenseDetails?.plan?.code || licenseDetails?.plan
    || licenseDetails?.subscription_plan || licenseDetails?.product_code || licenseDetails?.details?.plan_code || '')
    .toLowerCase();
  return plan.includes('pro') || plan.includes('nube') || isCloudPosSyncEnabled(licenseDetails || {});
};

export const isCloudProductsSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync') && isFeatureEnabled(features, 'cloud_products_sync');
};

export const isCloudCashSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync') && isFeatureEnabled(features, 'cloud_cash_sync');
};

export const isCloudCustomerCreditSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_customer_credit_sync');
};

// FIN-01 historical imports remain unavailable until the database migration
// and a separately authorized capability rollout are both complete.
export const isFin01HistoricalCreditImportEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'fin01_historical_credit_import');
};

export const isCloudSalesBaseSyncEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync') && isFeatureEnabled(features, 'cloud_sales_sync_base');
};

export const isRestaurantOrdersCloudEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'restaurant_orders_cloud');
};

export const isCloudSalesCashierEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_sales_cashier');
};

export const isCloudSalesCreditEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_sales_cashier')
    && isFeatureEnabled(features, 'cloud_customer_credit_sync')
    && isFeatureEnabled(features, 'cloud_sales_credit');
};

export const isCloudSalesInventoryEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_products_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_sales_cashier')
    && isFeatureEnabled(features, 'cloud_sales_inventory');
};

export const isCloudSalesCancellationEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_sales_cashier')
    && isFeatureEnabled(features, 'cloud_sales_cancellations');
};

export const isCloudLayawaysFeatureEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_layaways');
};

export const isCloudLayawaysEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return ENABLE_CLOUD_LAYAWAYS
    && isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_products_sync')
    && isFeatureEnabled(features, 'cloud_layaways');
};

export const isCloudSalesReportsFinalEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'cloud_pos_sync')
    && isFeatureEnabled(features, 'cloud_reports_sync')
    && isFeatureEnabled(features, 'cloud_sales_sync_base')
    && isFeatureEnabled(features, 'cloud_cash_sync')
    && isFeatureEnabled(features, 'cloud_sales_cashier')
    && isFeatureEnabled(features, 'cloud_sales_reports_final');
};

export const isPreparationStationsEnabled = (licenseDetails = {}) => {
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  return isFeatureEnabled(features, 'preparation_stations');
};

export const getLicenseKeyFromDetails = (licenseDetails = {}) => (
  licenseDetails?.license_key ||
  licenseDetails?.licenseKey ||
  licenseDetails?.details?.license_key ||
  null
);
