import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  actor: null,
  activeLicense: 'license-test',
  recoveryPending: false,
  records: new Map(),
  get: vi.fn(),
  isOpen: vi.fn(() => true),
  ensureReady: vi.fn(async () => {}),
  reportStructuralError: vi.fn()
}));

vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({ licenseDetails: { license_key: harness.activeLicense } }) } }));
vi.mock('../../Logger', () => ({ default: { warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../sync/syncDexieBootstrap', () => ({}));
vi.mock('../../db/dexie', () => ({
  db: { isOpen: harness.isOpen, table: () => ({ get: harness.get }) }
}));
vi.mock('../../db/databaseRuntime', () => ({ ensureLocalDatabaseReady: harness.ensureReady }));
vi.mock('../../db/databaseRecoveryState', () => ({
  isDatabaseRecoveryPending: () => harness.recoveryPending,
  isStructuralDatabaseError: (error) => error.name === 'VersionError',
  reportStructuralDatabaseErrorOnce: harness.reportStructuralError
}));
vi.mock('../../tenant/localTenantGuard', () => ({ isLocalTenantAccessError: () => false }));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    getState: () => harness.actor,
    capture: () => {
      const captured = harness.actor;
      return {
        assertCurrent: () => {
          if (harness.actor !== captured) throw new Error('ACTOR_CONTEXT_CHANGED');
        }
      };
    }
  }
}));
vi.mock('../../sync/syncConflictService', () => ({ syncConflictService: {} }));
vi.mock('../../db/customerPhoneUtils', () => ({ buildPhoneBuckets: vi.fn(), toIndexedPhoneKey: vi.fn() }));
vi.mock('../customerCloudRepository', () => ({ customerCloudRepository: {} }));
vi.mock('../customerLocalRepository', () => ({ customerLocalRepository: {} }));
vi.mock('../customerMapper', () => ({ localCustomerToCloudPayload: vi.fn() }));
vi.mock('../../customerCredit/historicalCreditSnapshot', () => ({ historicalCreditSnapshot: {} }));
vi.mock('../../sync/cloudSyncProtocolV2', () => ({ requireCloudSnapshotContract: vi.fn() }));

import { customerMigrationService } from '../customerMigrationService';
import { syncMetaService } from '../../sync/syncMetaService';
import { buildSnapshotContextId, durableSnapshotService } from '../../sync/durableSnapshotService';

const licenseKey = 'license-test';
const migrationKey = `${licenseKey}:customers_cloud_migrated`;
const cursorKey = `${licenseKey}:customers_last_change_seq`;
const readStatus = () => customerMigrationService.getCloudDirectoryStatus(licenseKey);
const setValue = (key, value) => harness.records.set(key, { key, value });
let markerKey;
let marker;

beforeEach(async () => {
  vi.clearAllMocks();
  harness.actor = {
    actorKey: 'admin-a', actorType: 'admin', sessionId: 'session-a',
    tenant: { opaqueId: 'tenant-a' }, deviceRef: 'device-a', permissions: ['*']
  };
  harness.recoveryPending = false;
  harness.activeLicense = licenseKey;
  harness.records.clear();
  harness.isOpen.mockReturnValue(true);
  harness.ensureReady.mockResolvedValue(undefined);
  harness.get.mockImplementation(async (key) => harness.records.get(key));
  const args = { licenseKey, streamKey: 'customers', scope: { includeDeleted: true, customerId: null } };
  const contextId = buildSnapshotContextId(args);
  await durableSnapshotService.readStateResult({ ...args, contextId });
  markerKey = harness.get.mock.calls.at(-1)[0];
  marker = {
    version: 1, contextId, protocol: 'keyset_reference_v1', snapshotContractVersion: 1,
    status: 'complete', referenceChangeSeq: 10, syncDeferred: false,
    completedAt: '2020-01-01T00:00:00.000Z'
  };
  setValue(migrationKey, true);
  setValue(markerKey, marker);
  setValue(cursorKey, 10);
  harness.get.mockClear();
});

describe('customer directory diagnostic (read-only)', () => {
  it('confirms only a migrated, context-matched, durable snapshot with a valid cursor', async () => {
    expect(await readStatus()).toBe('confirmed');
    expect(await customerMigrationService.hasCompleteCloudDirectorySnapshot(licenseKey)).toBe(true);
    setValue(cursorKey, 12);
    expect(await readStatus()).toBe('confirmed');
  });

  it('distinguishes explicit incomplete migration from missing or malformed metadata', async () => {
    setValue(migrationKey, false);
    expect(await readStatus()).toBe('incomplete');
    harness.records.delete(migrationKey);
    expect(await readStatus()).toBe('unverified');
    setValue(migrationKey, 'true');
    expect(await readStatus()).toBe('unverified');
    setValue(migrationKey, true);
    harness.records.delete(markerKey);
    expect(await readStatus()).toBe('unverified');
  });

  it.each(['in_progress', 'snapshot_complete', 'recovery_pending'])(
    'classifies durable snapshot state %s as incomplete', async (status) => {
      setValue(markerKey, { ...marker, status, snapshotContractVersion: status === 'in_progress' ? null : 1 });
      expect(await readStatus()).toBe('incomplete');
    }
  );

  it('uses durable cursor evidence, not timestamps, to diagnose staleness', async () => {
    expect(await readStatus()).toBe('confirmed');
    setValue(cursorKey, 9);
    expect(await readStatus()).toBe('stale');
    harness.records.delete(cursorKey);
    expect(await readStatus()).toBe('unverified');
    setValue(cursorKey, null);
    expect(await readStatus()).toBe('unverified');
  });

  it('does not confirm a mismatched or invalid snapshot contract', async () => {
    setValue(markerKey, { ...marker, contextId: 'another-context' });
    expect(await readStatus()).toBe('unverified');
    setValue(markerKey, { ...marker, snapshotContractVersion: 2 });
    expect(await readStatus()).toBe('unverified');
  });

  it.each(['migration', 'marker', 'cursor'])('distinguishes a read failure at %s', async (stage) => {
    const failedKey = { migration: migrationKey, marker: markerKey, cursor: cursorKey }[stage];
    harness.get.mockImplementation(async (key) => {
      if (key === failedKey) throw new Error('storage read failed');
      return harness.records.get(key);
    });
    expect(await readStatus()).toBe('error');
  });

  it('reports recovery or a closed database as a read error without changing getMeta fallback semantics', async () => {
    harness.recoveryPending = true;
    expect(await readStatus()).toBe('error');
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey })).toBe(false);
    expect(harness.get).not.toHaveBeenCalled();
    harness.recoveryPending = false;
    harness.isOpen.mockReturnValue(false);
    expect(await readStatus()).toBe('error');
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey })).toBe(false);
  });

  it('keeps structural error reporting and legacy fallback', async () => {
    const error = Object.assign(new Error('storage version'), { name: 'VersionError' });
    harness.get.mockRejectedValue(error);
    expect(await readStatus()).toBe('error');
    expect(harness.reportStructuralError).toHaveBeenCalledWith(error, 'pos-sync-meta:leer');
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey })).toBe(false);
  });

  it.each([
    { sessionId: 'session-b' }, { actorKey: 'admin-b' }, { deviceRef: 'device-b' },
    { tenant: { opaqueId: 'tenant-b' } }, { permissions: ['customers'] }
  ])('does not inherit a checkpoint across authority changes: %j', async (changes) => {
    harness.actor = { ...harness.actor, ...changes };
    expect(await readStatus()).toBe('unverified');
    expect(await customerMigrationService.getCloudDirectoryStatus('other-license')).toBe('error');
    harness.activeLicense = 'other-license';
    expect(await customerMigrationService.getCloudDirectoryStatus('other-license')).toBe('unverified');
  });

  it('rejects a read completed after an actor transition', async () => {
    harness.get.mockImplementationOnce(async (key) => {
      harness.actor = { ...harness.actor, sessionId: 'session-b' };
      return harness.records.get(key);
    });
    expect(await readStatus()).toBe('error');
  });
});
