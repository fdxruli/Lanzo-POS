import { isCashierRollbackCode } from '../financial/checkoutRollbackEvidence';

export const BACKUP_TABLE_NAMES = Object.freeze([
  'menu',
  'categories',
  'ingredients',
  'active_ingredients',
  'laboratories',
  'product_batches',
  'images',
  'customers',
  'sales',
  'customer_ledger',
  'layaways',
  'cajas',
  'movimientos_caja',
  'waste_logs',
  'inventory_events',
  'deleted_menu',
  'deleted_customers',
  'deleted_sales',
  'deleted_categories',
  'sequences'
]);

// These tables are inspected while the same read transaction is open, but are
// never written to a backup. They contain replay queues, credentials, or
// financial requests whose receipt may still be uncertain.
export const BACKUP_MONITORED_TABLE_NAMES = Object.freeze([
  'sync_outbox',
  'sync_conflicts',
  'financial_intents',
  'transaction_log'
]);

export const BACKUP_DATA_CATEGORIES = Object.freeze({
  catalog: Object.freeze(['menu', 'categories', 'ingredients', 'active_ingredients', 'laboratories', 'images']),
  inventory: Object.freeze(['product_batches', 'waste_logs', 'inventory_events']),
  customers: Object.freeze(['customers', 'customer_ledger']),
  sales: Object.freeze(['sales', 'deleted_sales']),
  layaways: Object.freeze(['layaways']),
  cash: Object.freeze(['cajas', 'movimientos_caja']),
  deletedRecords: Object.freeze(['deleted_menu', 'deleted_customers', 'deleted_categories']),
  sequences: Object.freeze(['sequences'])
});

export const getBackupTableScope = (database, { allowMissing = false } = {}) => {
  const tablesByName = new Map(database.tables.map((table) => [table.name, table]));
  const missingTableNames = BACKUP_TABLE_NAMES.filter((tableName) => !tablesByName.has(tableName));

  if (!allowMissing && missingTableNames.length > 0) {
    throw new Error(`BACKUP_REQUIRED_TABLES_MISSING:${missingTableNames.join(',')}`);
  }

  const includedNames = BACKUP_TABLE_NAMES.filter((tableName) => tablesByName.has(tableName));
  const excludedTableNames = database.tables
    .map((table) => table.name)
    .filter((tableName) => !includedNames.includes(tableName));

  return {
    includedTables: includedNames.map((tableName) => tablesByName.get(tableName)),
    includedTableNames: includedNames,
    missingTableNames,
    monitoredTables: BACKUP_MONITORED_TABLE_NAMES
      .filter((tableName) => tablesByName.has(tableName))
      .map((tableName) => tablesByName.get(tableName)),
    excludedTableNames
  };
};

// A reviewed archive may be valid yet omit replay evidence held on its source.
export const assertBackupRestoreCoverage = (coverage) => {
  if (Object.values(coverage?.pendingOperationCounts || {}).some(count => Number(count) > 0)
    || coverage?.partialReasons?.some(reason => [
      'pending_operations_require_reconciliation', 'pending_browser_operations_excluded'
    ].includes(reason))) {
    throw new Error('BACKUP_RESTORE_SOURCE_PENDING_OPERATIONS');
  }
};

// These fields are committed together with the checkout unlock.
const isReleasedCheckoutIntent = (row) => {
  if (row?.status !== 'ABORTED' || row.recoveryLeaseId !== null || row.recoveryLeaseUntil !== null
    || row.responsePayload || !['sale.cashier', 'sale.cashier_inventory', 'sale.credit'].includes(row.operationType)) return false;
  if (row.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_UNSENT') {
    return row.lastReceiptStatus === 'NOT_DISPATCHED'
      && row.lastProtocolCode === 'CHECKOUT_ABORTED_BEFORE_DISPATCH'
      && row.dispatchAttemptCount === 0 && row.firstDispatchAt === null && row.lastDispatchAt === null;
  }
  return row.lastRecoveryCode === 'FINANCIAL_CHECKOUT_RELEASED_REJECTED'
    && row.lastReceiptStatus === 'SERVER_ROLLBACK'
    && isCashierRollbackCode(row.lastProtocolCode)
    && ['sale.cashier', 'sale.cashier_inventory'].includes(row.operationType)
    && row.dispatchAttemptCount === 1 && Boolean(row.firstDispatchAt && row.lastDispatchAt);
};

export const isPendingBackupOperation = (tableName, row) => {
  const status = String(row?.status || '').toLowerCase();
  if (tableName === 'sync_outbox') return !['synced', 'completed', 'done', 'cancelled_before_dispatch'].includes(status);
  if (tableName === 'sync_conflicts') return ['pending', 'open', 'unresolved'].includes(status);
  if (tableName === 'financial_intents') {
    return ['PENDING', 'FAILED'].includes(String(row?.projectionStatus || '').toUpperCase())
      || (status !== 'completed' && !isReleasedCheckoutIntent(row));
  }
  if (tableName === 'transaction_log') {
    return !['committed', 'completed', 'done', 'success', 'succeeded'].includes(status);
  }
  return false;
};
