import Logger from '../Logger';
import { syncConflictService } from '../sync/syncConflictService';
import { syncMetaService } from '../sync/syncMetaService';
import { SYNC_ENTITY_TYPES, SYNC_LIMITS } from '../sync/syncConstants';
import { buildPhoneBuckets, toIndexedPhoneKey } from '../db/customerPhoneUtils';
import { customerCloudRepository } from './customerCloudRepository';
import { customerLocalRepository } from './customerLocalRepository';
import { localCustomerToCloudPayload } from './customerMapper';
import { historicalCreditSnapshot } from '../customerCredit/historicalCreditSnapshot';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { durableSnapshotService, buildSnapshotContextId, DURABLE_SNAPSHOT_VERSION } from '../sync/durableSnapshotService';
import { requireCloudSnapshotContract } from '../sync/cloudSyncProtocolV2';
import { assertCustomerReadContext } from './customerSnapshotPage';

const MIGRATED_KEY = 'customers_cloud_migrated';
const MIGRATED_AT_KEY = 'customers_cloud_migrated_at';
const LAST_SNAPSHOT_AT_KEY = 'customers_last_snapshot_at';
const MIGRATION_WARNING_KEY = 'customers_cloud_migration_warning';
const BATCH_SIZE = 10;

const nowIso = () => new Date().toISOString();

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const buildMigrationConflictId = (licenseKey, suffix) => `customers-migration:${licenseKey}:${suffix}`;

const inspectLocalCustomersForMigration = (customers = []) => {
  const issues = [];
  const missingIds = customers.filter((customer) => !customer?.id);
  const missingNames = customers.filter((customer) => !String(customer?.name || '').trim());
  const buckets = buildPhoneBuckets(customers);
  const duplicatePhoneGroups = Array.from(buckets.entries())
    .filter(([, records]) => records.length > 1)
    .map(([phoneKey, records]) => ({ phoneKey, records }));

  if (missingIds.length > 0) {
    issues.push({ type: 'MISSING_ID', count: missingIds.length, records: missingIds });
  }

  if (missingNames.length > 0) {
    issues.push({ type: 'MISSING_NAME', count: missingNames.length, records: missingNames });
  }

  return { issues, duplicatePhoneGroups };
};

const pullFullSnapshot = async (licenseKey, actorHandle = actorRuntimeController.capture('customers')) => {
  const snapshotProtocol = await customerCloudRepository.negotiateSnapshotProtocol?.({ licenseKey, actorHandle })
    || { supported: false, reason: 'snapshot_negotiation_unavailable' };
  actorHandle.assertCurrent();
  requireCloudSnapshotContract(snapshotProtocol);
  if (snapshotProtocol.supported) {
    const contextId = buildSnapshotContextId({
      licenseKey,
      streamKey: 'customers',
      scope: { includeDeleted: true, customerId: null },
      actorHandle
    });
    const snapshot = await durableSnapshotService.runConsistentSnapshot({
      licenseKey,
      streamKey: 'customers',
      contextId,
      actorHandle,
      cursorKey: 'customers_last_change_seq',
      fetchPage: ({ referenceChangeSeq, pageCursor }) => customerCloudRepository.pullCustomerSnapshot({
        licenseKey,
        limit: Math.min(SYNC_LIMITS.MAX_PULL_LIMIT, 500),
        includeDeleted: true,
        snapshotProtocol,
        snapshotReferenceChangeSeq: referenceChangeSeq,
        pageCursor,
        force: true,
        actorHandle
      }),
      applyPage: async (response) => {
        const customers = Array.isArray(response.customers) ? response.customers : [];
        const appliedCustomers = await customerLocalRepository.applyCloudCustomers(customers, { actorHandle });
        actorHandle.assertCurrent();
        if (appliedCustomers.length !== customers.length) {
          throw new Error('CUSTOMER_SNAPSHOT_LOCAL_APPLY_INCOMPLETE');
        }
        // Protected local edits and newer versions are intentionally retained
        // by the repository; valid rows are still covered by that local state.
        return { applied: customers.length, rowCount: customers.length };
      }
    });
    actorHandle.assertCurrent();
    if (!snapshot.success) throw new Error('CUSTOMER_SNAPSHOT_INCOMPLETE');
    if (!await syncMetaService.setMeta(LAST_SNAPSHOT_AT_KEY, nowIso(), { licenseKey })) {
      throw new Error('CUSTOMER_SNAPSHOT_CHECKPOINT_FAILED');
    }
    return {
      ...snapshot,
      snapshotReferenceChangeSeq: snapshot.referenceChangeSeq,
      consistent: true
    };
  }

  let offset = 0;
  let hasMore = true;
  let applied = 0;

  while (hasMore) {
    const response = await customerCloudRepository.pullCustomerSnapshot({
      licenseKey,
      offset,
      limit: SYNC_LIMITS.DEFAULT_PULL_LIMIT,
      includeDeleted: true,
      actorHandle
    });
    actorHandle.assertCurrent();

    if (response?.success === false) {
      throw new Error(response.message || response.code || 'CUSTOMER_SNAPSHOT_FAILED');
    }

    const customers = Array.isArray(response.customers) ? response.customers : [];
    const appliedCustomers = await customerLocalRepository.applyCloudCustomers(customers, { actorHandle });
    actorHandle.assertCurrent();
    if (appliedCustomers.length !== customers.length) throw new Error('CUSTOMER_SNAPSHOT_LOCAL_APPLY_INCOMPLETE');

    applied += customers.length;
    hasMore = Boolean(response.has_more || response.hasMore);
    const nextOffset = response.cloudSyncEnvelope?.cursor?.next_offset;
    offset = Number.isSafeInteger(nextOffset) ? nextOffset : offset + customers.length;

    if (customers.length === 0 && hasMore) {
      throw new Error('CUSTOMER_SNAPSHOT_EMPTY_PAGE');
    }
  }

  actorHandle.assertCurrent();
  if (!await syncMetaService.setMeta(LAST_SNAPSHOT_AT_KEY, nowIso(), { licenseKey })) {
    throw new Error('CUSTOMER_SNAPSHOT_CHECKPOINT_FAILED');
  }
  actorHandle.assertCurrent();
  return { success: true, applied, consistent: false, legacyFallback: true };
};

export const customerMigrationService = {
  async hasCompleteCloudDirectorySnapshot(licenseKey) {
    if (!licenseKey) return false;
    return Boolean(await syncMetaService.getMeta(MIGRATED_KEY, false, { licenseKey }));
  },

  // Read-only: no negotiation, migration, snapshot pull or metadata writes.
  async getCloudDirectoryStatus(licenseKey) {
    if (!licenseKey) return 'unverified';
    try {
      const actorHandle = actorRuntimeController.capture('customers');
      assertCustomerReadContext(licenseKey, actorHandle);
      const snapshotContext = {
        licenseKey,
        streamKey: 'customers',
        scope: { includeDeleted: true, customerId: null },
        actorHandle
      };
      const contextId = buildSnapshotContextId(snapshotContext);
      const migrated = await syncMetaService.readMetaResult(MIGRATED_KEY, { licenseKey });
      assertCustomerReadContext(licenseKey, actorHandle);
      if (migrated.status === 'error') return 'error';
      if (migrated.status !== 'found') return 'unverified';
      if (migrated.value === false) return 'incomplete';
      if (migrated.value !== true) return 'unverified';

      const checkpoint = await durableSnapshotService.readStateResult({ ...snapshotContext, contextId });
      assertCustomerReadContext(licenseKey, actorHandle);
      if (checkpoint.status === 'error') return 'error';
      const marker = checkpoint.value;
      if (checkpoint.status !== 'found' || marker?.contextId !== contextId
        || marker.version !== DURABLE_SNAPSHOT_VERSION || marker.protocol !== 'keyset_reference_v1') {
        return 'unverified';
      }
      if (marker.status === 'in_progress' && [null, 1].includes(marker.snapshotContractVersion)) {
        return 'incomplete';
      }
      if (marker.snapshotContractVersion !== 1) return 'unverified';
      if (['snapshot_complete', 'recovery_pending'].includes(marker.status)) return 'incomplete';
      if (marker.status !== 'complete' || marker.syncDeferred !== false
        || !Number.isSafeInteger(marker.referenceChangeSeq) || marker.referenceChangeSeq < 0) {
        return 'unverified';
      }

      const cursor = await syncMetaService.readMetaResult('customers_last_change_seq', { licenseKey });
      assertCustomerReadContext(licenseKey, actorHandle);
      if (buildSnapshotContextId(snapshotContext) !== contextId) return 'unverified';
      if (cursor.status === 'error') return 'error';
      if (cursor.status !== 'found' || !Number.isSafeInteger(cursor.value) || cursor.value < 0) {
        return 'unverified';
      }
      // A durable cursor behind the confirmed reference is objective evidence.
      // Age alone, or an absent checkpoint, never proves staleness.
      return cursor.value < marker.referenceChangeSeq ? 'stale' : 'confirmed';
    } catch (error) {
      Logger.warn('[Customers/Directory] No se pudo consultar el estado autorizado:', error);
      return 'error';
    }
  },

  async runInitialMigrationIfNeeded({ licenseKey, actorHandle = actorRuntimeController.capture('customers') } = {}) {
    if (!licenseKey) return { skipped: true, reason: 'missing_license' };
    if (!isOnline()) return { skipped: true, reason: 'offline' };

    actorHandle.assertCurrent();
    await historicalCreditSnapshot.preserveAll({ actorHandle });
    actorHandle.assertCurrent();
    const localCustomers = await customerLocalRepository.getAllActiveCustomers();
    const blockedCustomerIds = [];
    for (const customer of localCustomers) {
      if ((await customerLocalRepository.protectHistoricalCustomer(customer.id)).blocked) {
        blockedCustomerIds.push(customer.id);
      }
    }
    if (blockedCustomerIds.length > 0) {
      if (!await syncMetaService.setMeta(MIGRATED_KEY, false, { licenseKey })) {
        throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
      }
      return {
        success: false, blocked: true, code: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED', blockedCustomerIds
      };
    }

    const alreadyMigrated = await syncMetaService.getMeta(MIGRATED_KEY, false, { licenseKey });
    actorHandle.assertCurrent();
    if (alreadyMigrated) {
      const snapshotProtocol = await customerCloudRepository.negotiateSnapshotProtocol?.({ licenseKey, actorHandle })
        || { supported: false };
      actorHandle.assertCurrent();
      if (snapshotProtocol.supported) {
        const contextId = buildSnapshotContextId({
          licenseKey,
          streamKey: 'customers',
          scope: { includeDeleted: true, customerId: null },
          actorHandle
        });
        const marker = await durableSnapshotService.getState({
          licenseKey, streamKey: 'customers', contextId
        });
        actorHandle.assertCurrent();
        if (marker?.status !== 'complete' || marker.snapshotContractVersion !== 1) {
          const snapshot = await pullFullSnapshot(licenseKey, actorHandle);
          actorHandle.assertCurrent();
          if (snapshot?.success !== true) return { success: false, snapshot, alreadyMigrated: true };
          return { success: true, skipped: false, reconciled: true, ...snapshot };
        }
      }
      return { skipped: true, reason: 'already_migrated' };
    }

    const { issues, duplicatePhoneGroups } = inspectLocalCustomersForMigration(localCustomers);
    const duplicateCustomerIds = new Set();
    const unresolvedPhoneConflictIds = [];
    for (const group of duplicatePhoneGroups) {
      const collidingCustomerIds = group.records.map((customer) => customer.id).filter(Boolean);
      for (const customer of group.records) {
        if (!customer.id) continue;
        duplicateCustomerIds.add(customer.id);
        await customerLocalRepository.markDuplicatePhoneConflict(customer, {
          source: 'customerMigrationService.local_phone_conflict',
          collidingCustomerIds,
          actorHandle
        });
        unresolvedPhoneConflictIds.push(customer.id);
        actorHandle.assertCurrent();
      }
    }

    if (issues.length > 0) {
      const conflict = await syncConflictService.saveConflict({
        id: buildMigrationConflictId(licenseKey, Date.now()),
        entityType: SYNC_ENTITY_TYPES.CUSTOMER,
        entityId: 'local-migration',
        conflictType: 'CUSTOMER_MIGRATION_BLOCKED',
        localPayload: { issues },
        serverPayload: null,
        metadata: {
          licenseKey,
          message: 'Migracion inicial de clientes detenida por datos locales inconsistentes.'
        }
      });
      actorHandle.assertCurrent();

      await syncMetaService.setMeta(MIGRATION_WARNING_KEY, {
        at: nowIso(),
        issues,
        conflictId: conflict?.id || null
      }, { licenseKey });
      actorHandle.assertCurrent();

      Logger.warn('[Customers/Migration] Migracion bloqueada por conflictos locales:', issues);
      return { success: false, blocked: true, issues };
    }

    const migrationCustomers = localCustomers.filter((customer) => (
      !duplicateCustomerIds.has(customer.id)
      && customer.syncStatus !== 'pending'
      && !(Number.isSafeInteger(Number(customer.serverVersion)) && Number(customer.serverVersion) > 0)
    ));

    if (migrationCustomers.length === 0) {
      const snapshot = await pullFullSnapshot(licenseKey, actorHandle);
      actorHandle.assertCurrent();
      if (snapshot?.success !== true) return snapshot;
      if (!await syncMetaService.setMeta(MIGRATED_KEY, true, { licenseKey })) {
        throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
      }
      actorHandle.assertCurrent();
      if (!await syncMetaService.setMeta(MIGRATED_AT_KEY, nowIso(), { licenseKey })) {
        throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
      }
      actorHandle.assertCurrent();
      const unresolved = Array.from(new Set(unresolvedPhoneConflictIds));
      if (!await syncMetaService.setMeta(MIGRATION_WARNING_KEY, unresolved.length ? {
        at: nowIso(), code: 'DUPLICATE_PHONE', customerIds: unresolved
      } : null, { licenseKey })) {
        throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
      }
      actorHandle.assertCurrent();
      return { ...snapshot, success: true, migrated: 0, unresolvedPhoneConflictIds: unresolved };
    }

    // A stable migration id makes an ambiguous RPC retry use the same per-row
    // idempotency key, even when earlier successful rows are skipped.
    const batchId = `customers-initial-v1-${licenseKey}`;
    let migrated = 0;

    for (let index = 0; index < migrationCustomers.length; index += BATCH_SIZE) {
      const slice = migrationCustomers.slice(index, index + BATCH_SIZE);
      const payload = slice.map((customer) => {
        // Pending Local history is blocked above; the directory batch cannot
        // authorize or import historical credit.
        const mapped = localCustomerToCloudPayload(customer);
        mapped.phone_key = toIndexedPhoneKey(mapped.phone_key || mapped.phone);
        return mapped;
      });

      const response = await customerCloudRepository.migrateLocalCustomers({
        licenseKey,
        customers: payload,
        batchId,
        actorHandle
      });
      actorHandle.assertCurrent();

      const results = Array.isArray(response.results) ? response.results : [];
      const failed = results.filter((result) => result?.success === false);
      const malformedResults = results.length !== slice.length || results.some((result, resultIndex) => {
        const expectedId = slice[resultIndex]?.id;
        const resultId = result?.customer?.id || result?.customer_id || result?.id;
        return !result
          || (result.success !== true && result.success !== false)
          || (resultId && resultId !== expectedId)
          || (result.success === true && (!result?.customer?.id || result.customer.id !== expectedId))
          || (result.success === false && !result.code);
      });
      const successfulCustomers = results
        .map((result, resultIndex) => result?.success === true
          && result.customer?.id === slice[resultIndex]?.id
          ? result.customer
          : null)
        .filter(Boolean);
      if (successfulCustomers.length > 0) {
        const applied = await customerLocalRepository.applyCloudCustomers(successfulCustomers, { actorHandle });
        if (applied.length !== successfulCustomers.length) throw new Error('CUSTOMER_MIGRATION_LOCAL_APPLY_INCOMPLETE');
        migrated += successfulCustomers.length;
      }

      const duplicateFailures = results
        .map((result, resultIndex) => ({ result, resultIndex }))
        .filter(({ result }) => result?.success === false && result?.code === 'DUPLICATE_PHONE');
      for (const { result, resultIndex } of duplicateFailures) {
        const customerId = result?.customer?.id || result?.customer_id || result?.id;
        const local = slice.find((customer) => customer.id === customerId) || slice[resultIndex];
        if (!local) continue;
        await customerLocalRepository.markDuplicatePhoneConflict(local, {
          source: 'customerMigrationService.cloud_phone_conflict',
          collidingCustomerIds: [],
          actorHandle
        });
        unresolvedPhoneConflictIds.push(local.id);
        actorHandle.assertCurrent();
      }

      const blockingFailures = failed.filter((result) => result?.code !== 'DUPLICATE_PHONE');
      if (malformedResults || blockingFailures.length > 0 || (response?.success === false && results.length === 0)) {
        const durableFailures = malformedResults
          ? [...blockingFailures, { code: 'CUSTOMER_MIGRATION_RESULTS_INCOMPLETE' }]
          : blockingFailures.length ? blockingFailures : [response];
        await syncConflictService.saveConflict({
          id: buildMigrationConflictId(licenseKey, `batch-${index}`),
          entityType: SYNC_ENTITY_TYPES.CUSTOMER,
          entityId: 'local-migration',
          conflictType: 'CUSTOMER_MIGRATION_RPC_FAILED',
          localPayload: { payload, failed: durableFailures },
          serverPayload: null,
          metadata: { licenseKey, batchId, offset: index }
        });
        actorHandle.assertCurrent();

        await syncMetaService.setMeta(MIGRATION_WARNING_KEY, {
          at: nowIso(),
          failed: durableFailures,
          batchId
        }, { licenseKey });
        actorHandle.assertCurrent();

        return { success: false, blocked: true, failed: durableFailures };
      }
    }

    const snapshot = await pullFullSnapshot(licenseKey, actorHandle);
    actorHandle.assertCurrent();
    if (snapshot?.success !== true) return snapshot;

    if (!await syncMetaService.setMeta(MIGRATED_KEY, true, { licenseKey })) {
      throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
    }
    actorHandle.assertCurrent();
    if (!await syncMetaService.setMeta(MIGRATED_AT_KEY, nowIso(), { licenseKey })) {
      throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
    }
    actorHandle.assertCurrent();
    const unresolved = Array.from(new Set(unresolvedPhoneConflictIds));
    if (!await syncMetaService.setMeta(MIGRATION_WARNING_KEY, unresolved.length ? {
      at: nowIso(), code: 'DUPLICATE_PHONE', customerIds: unresolved
    } : null, { licenseKey })) {
      throw new Error('CUSTOMER_MIGRATION_CHECKPOINT_FAILED');
    }
    actorHandle.assertCurrent();

    Logger.log(`[Customers/Migration] Migracion inicial completada. Migrados=${migrated}, snapshot=${snapshot.applied || 0}`);
    return {
      ...snapshot, success: true, migrated, snapshotCount: snapshot.pages || 0,
      unresolvedPhoneConflictIds: unresolved
    };
  },

  pullFullSnapshot
};

export default customerMigrationService;
