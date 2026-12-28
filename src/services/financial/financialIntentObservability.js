import { actorRuntimeController, createActorKey } from '../auth/actorRuntimeController';
import { db, STORES } from '../db/dexie';
import { assertFinancialIntentRecoveryAuthority } from './financialIntentLedger';
import { isCanonicalFinancialOperationType } from './financialCanonicalV1';
import {
  FINANCIAL_DIAGNOSTIC_DEFAULT_LIMIT,
  FINANCIAL_DIAGNOSTIC_MAX_LIMIT,
  FINANCIAL_DIAGNOSTIC_HEALTH,
  FINANCIAL_OPERATION_LABELS,
  financialDiagnosticHealthPriority,
  toFinancialIntentDiagnostic
} from './financialIntentDiagnostics';

const ALL_STATUSES = Object.freeze(['PREPARED', 'DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED', 'CONFLICT', 'BLOCKED', 'ABORTED']);
const ATTENTION_HEALTH = new Set([
  FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION,
  FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_DISCREPANCY,
  FINANCIAL_DIAGNOSTIC_HEALTH.PREPARED_NOT_DISPATCHED,
  FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING,
  FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING_PROLONGED,
  FINANCIAL_DIAGNOSTIC_HEALTH.CONFLICT,
  FINANCIAL_DIAGNOSTIC_HEALTH.BLOCKED
]);

const boundedLimit = (value, fallback = FINANCIAL_DIAGNOSTIC_DEFAULT_LIMIT) => (
  Math.min(Math.max(Number(value) || fallback, 1), FINANCIAL_DIAGNOSTIC_MAX_LIMIT)
);

const normalizedStatuses = (statuses) => {
  const selected = Array.isArray(statuses)
    ? statuses.map((status) => String(status).toUpperCase()).filter((status) => ALL_STATUSES.includes(status))
    : [];
  return selected.length ? [...new Set(selected)] : ALL_STATUSES;
};

export const assertFinancialIntentObservabilityAuthority = ({ row, actorHandle }) => {
  actorHandle?.assertCurrent?.();
  if (!row || row.originTenantOpaqueId !== actorHandle?.tenant?.opaqueId || row.originTenantDatabaseName !== actorHandle?.tenant?.databaseName) {
    throw new Error('FINANCIAL_OBSERVABILITY_TENANT_MISMATCH');
  }
  if (actorHandle.actorType === 'staff' && row.originActorKey !== actorHandle.actorKey) {
    throw new Error('FINANCIAL_OBSERVABILITY_ACTOR_MISMATCH');
  }
  if (!['staff', 'admin'].includes(actorHandle.actorType)) throw new Error('FINANCIAL_OBSERVABILITY_AUTHORITY_INVALID');
  if (!FINANCIAL_OPERATION_LABELS[row.operationType]) throw new Error('FINANCIAL_OBSERVABILITY_OPERATION_UNSUPPORTED');
  return true;
};

const actionAuthority = (row, actorHandle, diagnostic) => {
  let sameRecoveryAuthority = false;
  try {
    assertFinancialIntentRecoveryAuthority(row, actorHandle);
    sameRecoveryAuthority = true;
  } catch {
    // Tenant-wide admin observability is intentionally read-only.
  }
  return Object.freeze({
    refreshReceipt: sameRecoveryAuthority && diagnostic.actionCandidates.refreshReceipt,
    retryProjection: sameRecoveryAuthority && diagnostic.actionCandidates.retryProjection,
    copyDiagnostic: true,
    requiresOriginActorLogin: !sameRecoveryAuthority
  });
};

const SCAN_PAGE_SIZE = 100;
const MAX_ROWS_PER_STATUS = 1000;

const rowsForStatus = ({ table, status, actorHandle, offset, limit }) => {
  const collection = actorHandle.actorType === 'staff'
    ? table.where('[originActorKey+status]').equals([actorHandle.actorKey, status])
    : table.where('status').equals(status);
  return collection.offset(offset).limit(limit).toArray();
};

const matchesScope = (diagnostic, scope) => {
  if (scope === 'attention') return ATTENTION_HEALTH.has(diagnostic.healthStatus);
  if (scope === 'discrepancy') return diagnostic.receiptDiscrepancy === true;
  if (scope === 'projection') return diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION;
  return true;
};

const diagnosticOrder = (left, right) => (
  financialDiagnosticHealthPriority(left) - financialDiagnosticHealthPriority(right)
  || String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || ''))
);

const createSummary = () => ({
  visible: 0,
  requiringAttention: 0,
  pendingReceipt: 0,
  pendingProlonged: 0,
  conflict: 0,
  blocked: 0,
  projectionFailed: 0,
  receiptDiscrepancy: 0,
  preparedNotDispatched: 0,
  activeRecoveryLeases: 0
});

const addToSummary = (summary, diagnostic) => {
  summary.visible += 1;
  if (ATTENTION_HEALTH.has(diagnostic.healthStatus)) summary.requiringAttention += 1;
  if (diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING) summary.pendingReceipt += 1;
  if (diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING_PROLONGED) summary.pendingProlonged += 1;
  if (diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.CONFLICT) summary.conflict += 1;
  if (diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.BLOCKED) summary.blocked += 1;
  if (diagnostic.projectionStatus === 'FAILED') summary.projectionFailed += 1;
  if (diagnostic.receiptDiscrepancy) summary.receiptDiscrepancy += 1;
  if (diagnostic.healthStatus === FINANCIAL_DIAGNOSTIC_HEALTH.PREPARED_NOT_DISPATCHED) summary.preparedNotDispatched += 1;
  if (diagnostic.recoveryLeaseState === 'ACTIVE') summary.activeRecoveryLeases += 1;
};

const scanFinancialIntentDiagnostics = async ({
  scope = 'attention', statuses = null, limit = FINANCIAL_DIAGNOSTIC_DEFAULT_LIMIT,
  before = null, actorHandle = null, currentTime = Date.now(), includeSummary = false
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const safeLimit = boundedLimit(limit);
  const scanStatuses = includeSummary ? ALL_STATUSES : normalizedStatuses(statuses);
  const displayStatuses = new Set(normalizedStatuses(statuses));
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const beforeTime = before ? Date.parse(before) : null;
  const summary = createSummary();
  const diagnostics = [];
  const coverage = {
    complete: true,
    scannedRows: 0,
    authorizedRows: 0,
    pageSize: SCAN_PAGE_SIZE,
    maxRowsPerStatus: MAX_ROWS_PER_STATUS,
    completeStatuses: [],
    partialStatuses: [],
    failedStatuses: []
  };

  try {
    await db.transaction('r', table, async () => {
      for (const status of scanStatuses) {
        let offset = 0;
        let completed = false;
        let failed = false;
        while (offset < MAX_ROWS_PER_STATUS) {
          const pageLimit = Math.min(SCAN_PAGE_SIZE, MAX_ROWS_PER_STATUS - offset);
          let rows;
          try {
            rows = await rowsForStatus({ table, status, actorHandle: handle, offset, limit: pageLimit });
          } catch {
            handle.assertCurrent();
            failed = true;
            break;
          }
          handle.assertCurrent();
          coverage.scannedRows += rows.length;
          for (const row of rows) {
            let authorized = false;
            try {
              assertFinancialIntentObservabilityAuthority({ row, actorHandle: handle });
              authorized = true;
            } catch {
              // A row outside this business/operator scope is never surfaced.
            }
            if (!authorized) continue;

            const diagnostic = toFinancialIntentDiagnostic(row, { currentTime });
            coverage.authorizedRows += 1;
            if (includeSummary) addToSummary(summary, diagnostic);
            if (!displayStatuses.has(status)) continue;
            if (Number.isFinite(beforeTime) && Date.parse(diagnostic.updatedAt || diagnostic.createdAt || '') >= beforeTime) continue;
            if (!matchesScope(diagnostic, scope)) continue;
            diagnostics.push(Object.freeze({ ...diagnostic, allowedActions: actionAuthority(row, handle, diagnostic) }));
            diagnostics.sort(diagnosticOrder);
            if (diagnostics.length > safeLimit) diagnostics.pop();
          }
          if (rows.length < pageLimit) {
            completed = true;
            break;
          }
          offset += rows.length;
        }

        if (!failed && offset >= MAX_ROWS_PER_STATUS) {
          try {
            const sentinel = await rowsForStatus({ table, status, actorHandle: handle, offset, limit: 1 });
            handle.assertCurrent();
            completed = sentinel.length === 0;
          } catch {
            handle.assertCurrent();
            failed = true;
          }
        }
        if (completed && !failed) coverage.completeStatuses.push(status);
        else {
          coverage.partialStatuses.push(status);
          if (failed) coverage.failedStatuses.push(status);
        }
      }
    });
  } catch {
    handle.assertCurrent();
    coverage.completeStatuses = [];
    coverage.partialStatuses = [...scanStatuses];
    coverage.failedStatuses = [...scanStatuses];
  }

  handle.assertCurrent();
  coverage.complete = coverage.partialStatuses.length === 0;
  const frozenCoverage = Object.freeze({
    ...coverage,
    completeStatuses: Object.freeze(coverage.completeStatuses),
    partialStatuses: Object.freeze(coverage.partialStatuses),
    failedStatuses: Object.freeze(coverage.failedStatuses)
  });
  return Object.freeze({
    diagnostics: Object.freeze(diagnostics),
    summary: Object.freeze({ ...summary, countsExact: frozenCoverage.complete, coverage: frozenCoverage }),
    coverage: frozenCoverage
  });
};

export const listFinancialIntentDiagnostics = async (options = {}) => (
  (await scanFinancialIntentDiagnostics(options)).diagnostics
);

// This scan is an authorization preflight, not a ranked UI query. A cursor
// includes legacy rows missing secondary-index fields and bounds memory use.
export const scanCashMovementPreflight = async ({ actorHandle, cashSessionId } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  if (!cashSessionId || !handle.actorKey || !handle.actorId || !handle.tenant?.opaqueId || !handle.tenant?.databaseName) {
    throw new Error('CASH_PREFLIGHT_CONTEXT_INVALID');
  }
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const blocking = [];
  let ambiguous = false;
  let moreBlocking = false;
  let authorityError = null;
  await db.transaction('r', table, async () => {
    await table.toCollection().each((row) => {
      try { handle.assertCurrent(); } catch (error) { authorityError = error; return; }
      if (authorityError) return;
      const type = row.operationType;
      let actorKey = null;
      try { actorKey = createActorKey(row.originActorType, row.originActorId); } catch { /* incomplete identity */ }
      const tenantValid = Boolean(row.originTenantOpaqueId && row.originTenantDatabaseName);
      const actorValid = Boolean(actorKey && actorKey === row.originActorKey);
      const operationValid = isCanonicalFinancialOperationType(type);
      const otherTenant = tenantValid && row.originTenantOpaqueId !== handle.tenant.opaqueId && row.originTenantDatabaseName !== handle.tenant.databaseName;
      if (otherTenant && actorValid && operationValid && row.cashSessionId) return;
      if (operationValid && type !== 'cash.movement') return;
      if (actorValid && actorKey !== handle.actorKey) return;
      if (tenantValid && actorValid && operationValid && row.cashSessionId && row.cashSessionId !== cashSessionId) return;
      if (!tenantValid || row.originTenantOpaqueId !== handle.tenant.opaqueId || row.originTenantDatabaseName !== handle.tenant.databaseName || !actorValid || type !== 'cash.movement' || !row.cashSessionId
        || row.originActorType !== handle.actorType || row.originActorId !== handle.actorId
        || !row.id || !ALL_STATUSES.includes(row.status)) {
        ambiguous = true;
        return;
      }
      const projection = row.projectionStatus;
      if (row.status === 'ABORTED' || (row.status === 'COMPLETED' && ['APPLIED', 'NOT_REQUIRED'].includes(projection))) return;
      if (blocking.length >= 100) { moreBlocking = true; return; }
      blocking.push(toFinancialIntentDiagnostic(row));
    });
    if (authorityError) throw authorityError;
  });
  handle.assertCurrent();
  return Object.freeze({ complete: true, ambiguous, moreBlocking, blocking: Object.freeze(blocking) });
};

export const getFinancialDiagnosticSnapshot = async (options = {}) => (
  scanFinancialIntentDiagnostics({ ...options, includeSummary: true })
);

export const getFinancialIntentDiagnostic = async ({ intentId, actorHandle = null, currentTime = Date.now() } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const row = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!row) return null;
  assertFinancialIntentObservabilityAuthority({ row, actorHandle: handle });
  const diagnostic = toFinancialIntentDiagnostic(row, { currentTime });
  return Object.freeze({ ...diagnostic, allowedActions: actionAuthority(row, handle, diagnostic) });
};

export const getFinancialDiagnosticSummary = async (options = {}) => (
  (await scanFinancialIntentDiagnostics({ ...options, scope: 'all', includeSummary: true })).summary
);

export const financialIntentObservabilityInternals = Object.freeze({
  boundedLimit, normalizedStatuses, SCAN_PAGE_SIZE, MAX_ROWS_PER_STATUS
});
