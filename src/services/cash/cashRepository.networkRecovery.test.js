import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DEVICE_UUID_A = '550e8400-e29b-41d4-a716-446655440000';
const DEVICE_UUID_B = '650e8400-e29b-41d4-a716-446655440001';
const STATION_A = `cash_station_device_${DEVICE_UUID_A}`;
const STATION_B = `cash_station_device_${DEVICE_UUID_B}`;

const runtime = vi.hoisted(() => ({
  mode: {
    authority: 'cloud',
    cloudEnabled: true,
    online: true,
    readOnly: false,
    stateKnown: false,
    networkUnavailable: false,
    licenseKey: 'license-test',
    actor: { actorKey: 'admin:one', isStaff: false, staffUserId: null }
  },
  station: {
    deviceFingerprint: 'fp-browser-a',
    localStationKey: 'local:device:fp-browser-a',
    cashStationId: null,
    deviceId: null,
    identityState: 'legacy_unresolved'
  },
  current: vi.fn(),
  stationState: vi.fn(),
  localState: vi.fn(),
  projection: vi.fn(),
  history: vi.fn(),
  snapshot: vi.fn(),
  negotiateSnapshotProtocol: vi.fn(),
  adoptLegacy: vi.fn(),
  adoptionIntents: new Map(),
  adoptionIntentSequence: 0,
  adoptionLeaseSequence: 0,
  adoptionUpdateGuard: null
}));

vi.mock('../Logger', () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('../utils', () => ({ showMessageModal: vi.fn() }));
vi.mock('../cloud', () => ({ invalidateCloudCacheAfterCashMutation: vi.fn() }));
vi.mock('../sync/idempotency', () => ({ generateIdempotencyKey: vi.fn(() => 'idempotency-key') }));
vi.mock('../sync/syncConstants', () => ({
  SYNC_ENTITY_TYPES: { CASH_SESSION: 'cash_session' },
  SYNC_OPERATIONS: { OPEN: 'open', ADJUST: 'adjust', CLOSE: 'close' }
}));
vi.mock('../sync/posSyncOrchestrator', () => ({ posSyncOrchestrator: { pullIncremental: vi.fn(() => Promise.resolve()) } }));
vi.mock('./cashCloudRepository', () => ({
  cashCloudRepository: {
    getCurrentCashSession: (...args) => runtime.current(...args),
    getCashStationState: (...args) => runtime.stationState(...args),
    pullCashSnapshot: runtime.snapshot,
    negotiateSnapshotProtocol: runtime.negotiateSnapshotProtocol,
    adoptLegacyCashSession: (...args) => runtime.adoptLegacy(...args)
  }
}));
vi.mock('./cashLocalRepository', () => ({
  cashLocalRepository: {
    getFinancialState: (...args) => runtime.localState(...args),
    loadProjection: (...args) => runtime.projection(...args),
    getHistory: (...args) => runtime.history(...args),
    applyCloudCashSession: vi.fn(),
    applyCloudCashSessions: vi.fn(),
    applyCloudCashMovement: vi.fn(),
    applyCloudCashMovements: vi.fn()
  },
  getCashLocalProjectionDiagnostics: () => ({
    invalidCashSessionRecords: 0,
    invalidCashMovementRecords: 0
  })
}));
vi.mock('./cashStation', () => ({
  getCashStationIdentity: () => runtime.station,
  CASH_STATION_IDENTITY_STATE: {
    CANONICAL: 'canonical',
    LOCAL: 'local',
    LEGACY_UNRESOLVED: 'legacy_unresolved'
  },
  isCanonicalCashStation: (value) => Boolean(value && !String(value).startsWith('local:device:')),
  areCashStationsEquivalent: (left, right) => Boolean(left && right && left === right),
  persistCashStationBinding: vi.fn(),
  getCashStationIdFromCloudResponse: (response = {}) => response?.cash_station?.id
    || response?.cash_station_id
    || response?.cashStationId
    || response?.cash_session?.cash_station_id
    || null
}));
vi.mock('./cashActor', () => ({
  CASH_CLOUD_OFFLINE_MESSAGE: 'Caja cloud sin conexión.',
  getCashMode: () => runtime.mode
}));
vi.mock('./cashPermissions', () => ({ assertCanUseCashRegister: vi.fn(), canAuditCashSessions: vi.fn(() => true) }));
vi.mock('./cashMapper', async (importOriginal) => ({ ...await importOriginal(), localClosingToCloudPayload: vi.fn((value) => value), localOpeningToCloudPayload: vi.fn((value) => value) }));
vi.mock('../financial/financialIntentLedger', () => ({
  markFinancialIntentProjectionApplied: vi.fn(),
  markFinancialIntentProjectionFailed: vi.fn(),
  FINANCIAL_INTENT_STATUS: {
    PREPARED: 'PREPARED', DISPATCHING: 'DISPATCHING', PENDING_RECEIPT: 'PENDING_RECEIPT',
    COMPLETED: 'COMPLETED', BLOCKED: 'BLOCKED', ABORTED: 'ABORTED'
  },
  FINANCIAL_PROJECTION_STATUS: { PENDING: 'PENDING', FAILED: 'FAILED', APPLIED: 'APPLIED', NOT_REQUIRED: 'NOT_REQUIRED' },
  reserveCashIdentityAdoptionIntent: async ({ cashSessionId, expectedVersion, cashStationId, actorHandle }) => {
    const active = [...runtime.adoptionIntents.values()].find((intent) => intent.cashSessionId === cashSessionId
      && intent.status !== 'ABORTED');
    if (active) {
      if (active.originActorKey !== actorHandle.actorKey || active.cashStationId !== cashStationId
        || active.originTenantOpaqueId !== actorHandle.tenant?.opaqueId) {
        return { blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_AUTHORITY_MISMATCH' };
      }
      return { intent: structuredClone(active), reused: true };
    }
    if (expectedVersion === null || expectedVersion === undefined) {
      return { blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_NOT_FOUND' };
    }
    const intent = {
      id: `adoption-intent-${++runtime.adoptionIntentSequence}`,
      operationType: 'cash.identity_adopt', idempotencyKey: `adoption-key-${runtime.adoptionIntentSequence}`,
      cashSessionId, cashStationId, status: 'PREPARED', dispatchAttemptCount: 0,
      requestPayload: { cash_session_id: cashSessionId, expected_version: String(expectedVersion) },
      originActorKey: actorHandle.actorKey, originTenantOpaqueId: actorHandle.tenant?.opaqueId,
      projectionStatus: 'PENDING', recoveryLeaseId: null
    };
    runtime.adoptionIntents.set(intent.id, intent);
    return { intent: structuredClone(intent), reused: false };
  },
  claimFinancialIntentRecovery: async ({ intentId }) => {
    const intent = runtime.adoptionIntents.get(intentId);
    if (intent.recoveryLeaseId) throw Object.assign(new Error('FINANCIAL_RECOVERY_LEASE_HELD'), { code: 'FINANCIAL_RECOVERY_LEASE_HELD' });
    const recoveryLeaseId = `adoption-lease-${++runtime.adoptionLeaseSequence}`;
    Object.assign(intent, { recoveryLeaseId });
    return structuredClone(intent);
  },
  updateFinancialIntentForRecovery: async (intentId, changes) => {
    runtime.adoptionUpdateGuard?.(changes, runtime.adoptionIntents.get(intentId));
    Object.assign(runtime.adoptionIntents.get(intentId), changes);
  },
  releaseFinancialIntentRecoveryClaim: async ({ intentId, leaseId }) => {
    const intent = runtime.adoptionIntents.get(intentId);
    if (intent?.recoveryLeaseId === leaseId) intent.recoveryLeaseId = null;
  },
  listCashIdentityAdoptionRecoveries: async ({ cashStationId, actorHandle }) => [...runtime.adoptionIntents.values()]
    .filter((intent) => intent.status !== 'ABORTED' && intent.status !== 'COMPLETED'
      && intent.originTenantOpaqueId === actorHandle.tenant?.opaqueId)
    .map((intent) => ({ cashSessionId: intent.cashSessionId, canRecover: intent.originActorKey === actorHandle.actorKey
      && intent.cashStationId === cashStationId, projectionPending: intent.status === 'COMPLETED' }))
}));
vi.mock('../financial/financialProjectionRegistry', () => ({ registerFinancialProjectionHandler: vi.fn() }));
vi.mock('./cashSyncHandler', () => ({}));

import Logger from '../Logger';
import { cashRepository } from './cashRepository';
import { cashLocalRepository } from './cashLocalRepository';
import { actorRuntimeController } from '../auth/actorRuntimeController';

const cachedSession = {
  id: 'cash-local-known',
  estado: 'abierta',
  actorKey: 'admin:one',
  cashStationId: STATION_A,
  fecha_apertura: '2026-09-06T09:00:00.000Z'
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(actorRuntimeController, 'getState').mockReturnValue({ status: 'granted', generation: 1 });
  vi.spyOn(actorRuntimeController, 'capture').mockReturnValue({
    actorKey: 'admin:one',
    generation: 1,
    assertCurrent: vi.fn()
  });
  runtime.mode.online = true;
  runtime.mode.authority = 'cloud';
  runtime.mode.cloudEnabled = true;
  runtime.mode.actor = { actorKey: 'admin:one', isStaff: false, staffUserId: null };
  runtime.snapshot.mockReset();
  runtime.negotiateSnapshotProtocol.mockReset().mockResolvedValue({ supported: true });
  runtime.adoptLegacy.mockReset();
  runtime.adoptionIntents.clear();
  runtime.adoptionIntentSequence = 0;
  runtime.adoptionLeaseSequence = 0;
  runtime.adoptionUpdateGuard = null;
  runtime.mode.readOnly = false;
  runtime.mode.stateKnown = false;
  runtime.mode.networkUnavailable = false;
  runtime.current.mockReset();
  runtime.stationState.mockReset();
  runtime.localState.mockResolvedValue({
    status: 'OWN_SESSION_OPEN',
    code: null,
    cashSession: cachedSession,
    stationOpenCashSession: cachedSession,
    cashStationId: STATION_A,
    actorKey: 'admin:one',
    stateKnown: false,
    online: true,
    cloudEnabled: true
  });
  runtime.projection.mockResolvedValue({ movements: [], totals: { ventasContado: '0', abonosFiado: '0' } });
  runtime.history.mockResolvedValue([cachedSession]);
});

afterEach(() => vi.restoreAllMocks());

describe('cashRepository network recovery', () => {
  it('blocks reads and writes when Caja authority cannot be established', async () => {
    runtime.mode.authority = 'unavailable';
    runtime.mode.cloudEnabled = false;

    await expect(cashRepository.getCurrentCashSession()).resolves.toMatchObject({
      success: true,
      authority: 'unavailable',
      readOnly: true,
      stateKnown: false,
      financialCode: 'CASH_AUTHORITY_UNAVAILABLE',
      cashSession: null
    });
    await expect(cashRepository.openCashSession({ montoInicial: '100' })).resolves.toMatchObject({
      success: false,
      code: 'CASH_AUTHORITY_UNAVAILABLE'
    });
    await expect(cashRepository.registerMovement({
      cashSessionId: cachedSession.id,
      type: 'cash_in',
      amount: '10',
      concept: 'Test'
    })).resolves.toMatchObject({
      success: false,
      code: 'CASH_AUTHORITY_UNAVAILABLE'
    });

    expect(runtime.current).not.toHaveBeenCalled();
    expect(runtime.localState).not.toHaveBeenCalled();
  });

  it('preserves a confirmed legacy adoption receipt when authority changes before local projection', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({
      success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A }
    });
    const confirmedResponse = {
      success: true,
      idempotency_key: 'adoption-key-1',
      cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
      cash_session: {
        id: 'legacy-cash-confirmed', status: 'open', actor_key: 'admin:one',
        cash_station_id: STATION_A, server_version: 7, opening_amount: '100'
      }
    };
    runtime.adoptLegacy.mockImplementation(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      runtime.mode = { ...runtime.mode, authority: 'local', cloudEnabled: false };
      return confirmedResponse;
    });

    const result = await cashRepository.adoptLegacyCashSession({
      cashSessionId: 'legacy-cash-confirmed', expectedVersion: 6
    });

    expect(result).toMatchObject({
      success: false, code: 'CASH_AUTHORITY_CONTEXT_STALE', operationSent: true,
      remoteOutcome: 'confirmed', projectionPending: true,
      cashSessionId: 'legacy-cash-confirmed', expectedVersion: 6,
      idempotencyKey: 'adoption-key-1', response: confirmedResponse
    });
    expect(runtime.adoptLegacy).toHaveBeenCalledOnce();
    expect(runtime.adoptLegacy.mock.calls[0][0]).toMatchObject({
      cashSessionId: 'legacy-cash-confirmed', expectedVersion: 6,
      idempotencyKey: 'adoption-key-1',
      actorHandle: expect.objectContaining({ assertCurrent: expect.any(Function) }),
      beforeFinancialDispatch: expect.any(Function)
    });
    expect(cashLocalRepository.applyCloudCashSession).not.toHaveBeenCalled();
  });

  it('does not misclassify a confirmed remote rejection as pre-dispatch when local evidence cannot update', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptionUpdateGuard = (changes) => {
      if (runtime.mode.authority !== 'cloud' && changes.status === 'ABORTED') {
        throw Object.assign(new Error('FINANCIAL_RECOVERY_ORIGIN_MISMATCH'), { code: 'FINANCIAL_RECOVERY_ORIGIN_MISMATCH' });
      }
    };
    runtime.adoptLegacy.mockImplementation(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      runtime.mode = { ...runtime.mode, authority: 'local', cloudEnabled: false };
      return { success: false, code: 'VERSION_CONFLICT', message: 'La versión cambió.' };
    });

    const result = await cashRepository.adoptLegacyCashSession({
      cashSessionId: 'legacy-cash-rejected', expectedVersion: 6
    });

    expect(result).toMatchObject({
      success: false, operationSent: true, remoteOutcome: 'rejected',
      cashSessionId: 'legacy-cash-rejected', expectedVersion: 6,
      idempotencyKey: 'adoption-key-1'
    });
    expect(runtime.adoptionIntents.get('adoption-intent-1')).toMatchObject({
      status: 'DISPATCHING', dispatchAttemptCount: 1, idempotencyKey: 'adoption-key-1'
    });
    expect(runtime.adoptLegacy).toHaveBeenCalledOnce();
  });

  it('recovers a lost adoption response with the same durable key and request version', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptLegacy.mockImplementationOnce(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      throw Object.assign(new TypeError('Failed to fetch'), {
        code: 'ERR_NETWORK', operationSent: true, remoteOutcome: 'uncertain'
      });
    }).mockImplementationOnce(async ({ beforeFinancialDispatch, idempotencyKey }) => {
      await beforeFinancialDispatch();
      return {
        success: true,
        idempotency_key: idempotencyKey,
        cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
        cash_session: {
          id: 'legacy-cash-retry', status: 'open', actor_key: 'admin:one',
          cash_station_id: STATION_A, server_version: 8, opening_amount: '100'
        }
      };
    });

    const uncertain = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-retry', expectedVersion: 7 });
    expect(uncertain).toMatchObject({
      success: false, operationSent: true, remoteOutcome: 'uncertain',
      cashSessionId: 'legacy-cash-retry', expectedVersion: 7, idempotencyKey: 'adoption-key-1'
    });
    expect(runtime.adoptionIntents.get('adoption-intent-1')).toMatchObject({
      status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, idempotencyKey: 'adoption-key-1'
    });

    const recovered = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-retry', expectedVersion: 99 });
    expect(recovered).toMatchObject({ success: true, idempotencyKey: 'adoption-key-1' });
    expect(runtime.adoptLegacy).toHaveBeenCalledTimes(2);
    expect(runtime.adoptLegacy.mock.calls.map(([args]) => [args.idempotencyKey, args.expectedVersion]))
      .toEqual([['adoption-key-1', 7], ['adoption-key-1', 7]]);
  });

  it('marks a pre-dispatch failure terminal before allowing a new adoption key', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptLegacy.mockRejectedValueOnce(Object.assign(new Error('AUTH_CONTEXT_UNAVAILABLE'), {
      operationSent: false, remoteOutcome: 'not_dispatched'
    })).mockImplementationOnce(async ({ beforeFinancialDispatch, idempotencyKey }) => {
      await beforeFinancialDispatch();
      return {
        success: true,
        idempotency_key: idempotencyKey,
        cash_station: { id: STATION_A },
        cash_session: { id: 'legacy-cash-predispatch', status: 'open', actor_key: 'admin:one', cash_station_id: STATION_A }
      };
    });

    const notDispatched = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-predispatch', expectedVersion: 4 });
    expect(notDispatched).toMatchObject({ success: false, operationSent: false, remoteOutcome: 'not_dispatched' });
    expect(runtime.adoptionIntents.get('adoption-intent-1')).toMatchObject({
      status: 'ABORTED', dispatchAttemptCount: 0, idempotencyKey: 'adoption-key-1'
    });

    const retried = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-predispatch', expectedVersion: 4 });
    expect(retried).toMatchObject({ success: true, idempotencyKey: 'adoption-key-2' });
    expect(runtime.adoptLegacy.mock.calls.map(([args]) => args.idempotencyKey)).toEqual(['adoption-key-1', 'adoption-key-2']);
  });

  it('marks an authoritative remote rejection terminal and permits a corrected version', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptLegacy.mockImplementationOnce(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      return { success: false, code: 'VERSION_CONFLICT', message: 'La versión cambió.' };
    }).mockImplementationOnce(async ({ beforeFinancialDispatch, idempotencyKey }) => {
      await beforeFinancialDispatch();
      return {
        success: true,
        idempotency_key: idempotencyKey,
        cash_station: { id: STATION_A },
        cash_session: { id: 'legacy-cash-version', status: 'open', actor_key: 'admin:one', cash_station_id: STATION_A }
      };
    });

    const rejected = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-version', expectedVersion: 4 });
    expect(rejected).toMatchObject({ success: false, code: 'VERSION_CONFLICT', operationSent: true, remoteOutcome: 'rejected' });
    expect(runtime.adoptionIntents.get('adoption-intent-1')).toMatchObject({ status: 'ABORTED', lastReceiptStatus: 'REJECTED' });

    const retried = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-version', expectedVersion: 5 });
    expect(retried).toMatchObject({ success: true, idempotencyKey: 'adoption-key-2' });
    expect(runtime.adoptLegacy.mock.calls.map(([args]) => args.expectedVersion)).toEqual([4, 5]);
  });

  it('keeps a confirmed receipt durable and reprojects it after reload without another RPC', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptLegacy.mockImplementation(async ({ beforeFinancialDispatch, idempotencyKey }) => {
      await beforeFinancialDispatch();
      return {
        success: true,
        idempotency_key: idempotencyKey,
        cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
        cash_session: {
          id: 'legacy-cash-projection', status: 'open', actor_key: 'admin:one',
          cash_station_id: STATION_A, server_version: 9, opening_amount: '100'
        }
      };
    });
    cashLocalRepository.applyCloudCashSession.mockRejectedValueOnce(new Error('LOCAL_PROJECTION_FAILED'));

    const confirmed = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-projection', expectedVersion: 8 });
    expect(confirmed).toMatchObject({
      success: false, remoteOutcome: 'confirmed', projectionPending: true, idempotencyKey: 'adoption-key-1'
    });
    expect(runtime.adoptionIntents.get('adoption-intent-1')).toMatchObject({
      status: 'COMPLETED', projectionStatus: 'FAILED',
      responsePayload: { success: true, idempotency_key: 'adoption-key-1' }
    });

    const recovered = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-projection', expectedVersion: null });
    expect(recovered).toMatchObject({ success: true, idempotencyKey: 'adoption-key-1' });
    expect(runtime.adoptLegacy).toHaveBeenCalledOnce();
    expect(cashLocalRepository.applyCloudCashSession).toHaveBeenCalledTimes(2);
  });

  it('blocks a second click while the first adoption request still owns its recovery lease', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    let enterRpc;
    const enteredRpc = new Promise((resolve) => { enterRpc = resolve; });
    let failRpc;
    const unresolvedRpc = new Promise((_, reject) => { failRpc = reject; });
    runtime.adoptLegacy.mockImplementation(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      enterRpc();
      return unresolvedRpc;
    });

    const firstAttempt = cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-double', expectedVersion: 3 });
    await enteredRpc;
    const secondAttempt = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-double', expectedVersion: 3 });
    expect(secondAttempt).toMatchObject({ success: false, remoteOutcome: 'uncertain', idempotencyKey: 'adoption-key-1' });
    expect(runtime.adoptLegacy).toHaveBeenCalledOnce();

    failRpc(Object.assign(new TypeError('Failed to fetch'), { operationSent: true, remoteOutcome: 'uncertain' }));
    await expect(firstAttempt).resolves.toMatchObject({ success: false, remoteOutcome: 'uncertain', idempotencyKey: 'adoption-key-1' });
    expect(runtime.adoptionIntents.size).toBe(1);
  });

  it('does not replay a pending adoption under a changed actor', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.stationState.mockResolvedValue({ success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A } });
    runtime.adoptLegacy.mockImplementationOnce(async ({ beforeFinancialDispatch }) => {
      await beforeFinancialDispatch();
      throw Object.assign(new TypeError('Failed to fetch'), { operationSent: true, remoteOutcome: 'uncertain' });
    });
    await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-actor', expectedVersion: 5 });

    runtime.mode.actor = { actorKey: 'admin:two', isStaff: false, staffUserId: null };
    vi.spyOn(actorRuntimeController, 'capture').mockReturnValue({
      actorKey: 'admin:two', actorType: 'admin', actorId: 'two', deviceRef: 'device-a',
      tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 2 },
      assertCurrent: vi.fn()
    });
    const blocked = await cashRepository.adoptLegacyCashSession({ cashSessionId: 'legacy-cash-actor', expectedVersion: 5 });
    expect(blocked).toMatchObject({
      success: false, remoteOutcome: 'uncertain', operationSent: true,
      code: 'CASH_LEGACY_ADOPTION_RECOVERY_AUTHORITY_MISMATCH'
    });
    expect(blocked).not.toHaveProperty('idempotencyKey');
    expect(runtime.adoptLegacy).toHaveBeenCalledOnce();
  });

  it('reads 501 closed Cloud sessions for Admin without applying local projections', async () => {
    const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
    const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
    const session = id => ({ id, status: 'closed', actor_key: 'staff:one', cash_station_id: STATION_B,
      opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T10:00:00Z', opening_amount: 100,
      closing_counted_amount: 125, cash_difference: 0 });
    const cursor = { position_rank: 1, position_id: 's499' };
    const page = (cash_sessions, extra = {}) => ({ success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1',
      snapshot_contract_version: 1, snapshot_reference_change_seq: 20, safe_change_seq: 20, sync_deferred: false,
      limit: 500, cash_sessions, movements: [], has_more: false, snapshot_complete: true, next_page_cursor: null, ...extra });
    runtime.snapshot.mockResolvedValueOnce(page(Array.from({ length: 500 }, (_, i) => session('s'+i)), {
      has_more: true, snapshot_complete: false, next_page_cursor: cursor
    })).mockResolvedValueOnce(page([session('s500')]));
    try {
      const result = await cashRepository.readCashHistory();
      expect(result.cashSessions).toHaveLength(501);
      expect(result.cashSessions[0]).toMatchObject({ cashStationId: STATION_B, monto_cierre: '125', diferencia: '0', monto_conteo_inicial: null });
      expect(runtime.snapshot.mock.calls.map(([p]) => [p.scope, p.snapshotReferenceChangeSeq, p.pageCursor])).toEqual([['all',null,null],['all',20,cursor]]);
      expect(cashLocalRepository.applyCloudCashSessions).not.toHaveBeenCalled();
      expect(cashLocalRepository.applyCloudCashMovements).not.toHaveBeenCalled();
    } finally { capture.mockRestore(); }
  });

  it('rejects foreign Staff history and skips Cloud on Free/Local', async () => {
    runtime.mode.actor = { actorKey: 'staff:one', isStaff: true, staffUserId: 'one' };
    const actorHandle = { actorType: 'staff', actorKey: 'staff:one', assertCurrent: vi.fn() };
    const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
    runtime.snapshot.mockResolvedValueOnce({ success: true, scope: 'mine', snapshot_contract: 'keyset_reference_v1',
      snapshot_contract_version: 1, snapshot_reference_change_seq: 20, safe_change_seq: 20, sync_deferred: false,
      limit: 500, cash_sessions: [{ id: 'foreign', actor_key: 'staff:other' }], movements: [],
      has_more: false, snapshot_complete: true, next_page_cursor: null });
    try {
      await expect(cashRepository.readCashHistory()).rejects.toThrow('CASH_HISTORY_SESSION_INVALID');
      expect(runtime.snapshot).toHaveBeenCalledWith(expect.objectContaining({ scope: 'mine' }));
      runtime.mode.authority = 'local';
      runtime.mode.cloudEnabled = false;
      await expect(cashRepository.readCashHistory()).resolves.toMatchObject({ success: false, code: 'CASH_HISTORY_CLOUD_UNAVAILABLE' });
      expect(runtime.snapshot).toHaveBeenCalledOnce();
    } finally { capture.mockRestore(); }
  });

  it('does not throw for Failed to fetch and logs the outage once', async () => {
    runtime.current.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(cashRepository.getCurrentCashSession()).resolves.toMatchObject({
      success: true,
      readOnly: true,
      stateKnown: false,
      networkUnavailable: true,
      financialCode: 'CASH_NETWORK_UNAVAILABLE',
      cashSession: { id: cachedSession.id }
    });
    await cashRepository.getCurrentCashSession();
    expect(Logger.warn).toHaveBeenCalledTimes(1);
    expect(runtime.stationState).not.toHaveBeenCalled();
  });

  it('converts ERR_CONNECTION_CLOSED into a safe read-only result without a second warning', async () => {
    runtime.current.mockRejectedValue(new Error('net::ERR_CONNECTION_CLOSED'));

    await expect(cashRepository.getCurrentCashSession()).resolves.toMatchObject({
      readOnly: true,
      stateKnown: false,
      networkUnavailable: true,
      financialCode: 'CASH_NETWORK_UNAVAILABLE'
    });
    expect(Logger.warn).not.toHaveBeenCalled();
  });

  it.each([408, 429, 500, 503])('maps temporary HTTP %s to the same protected result', async (status) => {
    runtime.current.mockRejectedValue(Object.assign(new Error(`HTTP ${status}`), { status }));

    await expect(cashRepository.getCurrentCashSession()).resolves.toMatchObject({
      success: true,
      readOnly: true,
      stateKnown: false,
      networkUnavailable: true,
      financialCode: 'CASH_NETWORK_UNAVAILABLE'
    });
  });

  it('rechecks both Cloud reads after synchronization invalidates the station response', async () => {
    runtime.current.mockResolvedValue({ success: true, actor_key: 'admin:one' });
    runtime.stationState
      .mockRejectedValueOnce(Object.assign(new Error('discarded'), {
        code: 'CLOUD_REQUEST_RESPONSE_STALE', reason: 'generation_changed'
      }))
      .mockResolvedValueOnce({
        success: true, cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
        financial_status: 'NO_SESSION'
      });

    await expect(cashRepository.getCurrentCashSession({ force: true })).resolves.toMatchObject({
      success: true, readOnly: false, stateKnown: true, networkUnavailable: false
    });
    expect(runtime.current).toHaveBeenCalledTimes(2);
    expect(runtime.stationState).toHaveBeenCalledTimes(2);
    expect(runtime.current).toHaveBeenLastCalledWith(expect.objectContaining({ force: false }));
  });

  it('does not retry or reinterpret a server denial', async () => {
    runtime.current.mockResolvedValue({ success: false, code: 'CASH_PERMISSION_REQUIRED' });

    await expect(cashRepository.getCurrentCashSession({ force: true })).resolves.toMatchObject({
      success: false, code: 'CASH_PERMISSION_REQUIRED'
    });
    expect(runtime.current).toHaveBeenCalledTimes(1);
    expect(runtime.stationState).not.toHaveBeenCalled();
  });

  it('keeps a real online station mismatch as a financial inconsistency, not a network outage', async () => {
    runtime.current.mockResolvedValue({
      success: true,
      cash_session: {
        id: 'cash-b',
        status: 'open',
        actor_key: 'admin:one',
        cash_station_id: STATION_B
      },
      actor_key: 'admin:one'
    });
    runtime.stationState.mockResolvedValue({
      success: true,
      cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
      station_open_cash_session: null
    });

    await expect(cashRepository.getCurrentCashSession()).resolves.toMatchObject({
      success: true,
      readOnly: true,
      stateKnown: false,
      networkUnavailable: false,
      financialCode: 'CASH_SESSION_STATION_MISMATCH'
    });
    expect(runtime.stationState).toHaveBeenCalledTimes(1);
  });
});

it('reads Staff movement references only for mine without writing projections', async () => {
  runtime.mode.actor = { actorKey: 'staff:one', isStaff: true, staffUserId: 'one' };
  vi.spyOn(actorRuntimeController, 'capture').mockReturnValue({
    actorType: 'staff', actorKey: 'staff:one', assertCurrent: vi.fn()
  });
  const identity = { actor_key: 'staff:one', cash_station_id: STATION_A };
  const movement = { ...identity, cash_session_id: 'mine', type: 'salida', amount: '25.10',
    reference_type: 'sale', reference_id: 'EC-9', created_at: '2026-01-01T12:34:00Z' };
  runtime.snapshot.mockResolvedValueOnce({
    success: true, scope: 'mine', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 4, safe_change_seq: 4, sync_deferred: false, limit: 500,
    cash_sessions: [{ ...identity, id: 'mine', status: 'closed', opening_amount: '100',
      opened_at: '2026-01-01T10:00:00Z', closed_at: '2026-01-01T13:00:00Z' }],
    movements: [{ ...movement, id: 'm' }, { ...movement, id: 'wrong', cash_station_id: STATION_B }],
    has_more: false, snapshot_complete: true, next_page_cursor: null
  });
  const result = await cashRepository.readCashHistory({ includeMovements: true });
  expect(runtime.snapshot).toHaveBeenCalledWith(expect.objectContaining({ scope: 'mine' }));
  expect(result.omittedCount).toBe(1);
  expect(result.cashSessions[0].historyMovements).toEqual([
    expect.objectContaining({ id: 'm', monto: '25.10', referenceId: 'EC-9' })
  ]);
  expect(cashLocalRepository.applyCloudCashMovements).not.toHaveBeenCalled();
  expect(cashLocalRepository.applyCloudCashSessions).not.toHaveBeenCalled();
});

it('orders Cloud history movements by verified timestamp and stable identifier without inventing dates', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'ordered', status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T13:00:00Z', opening_amount: '100' };
  const movement = (id, created_at) => ({ id, actor_key: 'admin:one', cash_station_id: STATION_A,
    cash_session_id: 'ordered', type: 'salida', amount: '1', ...(created_at === undefined ? {} : { created_at }) });
  const page = {
    success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 21, safe_change_seq: 21, sync_deferred: false, limit: 500,
    cash_sessions: [session], movements: [movement('z-12', '2026-09-06T12:00:00Z'),
      movement('hour-11', '2026-09-06T11:00:00Z'), movement('same-z', '2026-09-06T10:00:00Z'),
      movement('same-a', '2026-09-06T10:00:00Z'), movement('invalid', 'not-a-date'), movement('missing')],
    has_more: false, snapshot_complete: true, next_page_cursor: null
  };
  runtime.snapshot.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
  try {
    const first = await cashRepository.readCashHistory({ includeMovements: true });
    const second = await cashRepository.readCashHistory({ includeMovements: true });
    const rows = first.cashSessions[0].historyMovements;
    expect(rows.map(row => row.id)).toEqual(['z-12', 'hour-11', 'same-a', 'same-z']);
    expect(rows.at(-1).fecha).toBe('2026-09-06T10:00:00Z');
    expect(rows.some(row => row.id === 'missing')).toBe(false);
    expect(rows.some(row => row.id === 'invalid')).toBe(false);
    expect(first.omittedCount).toBe(2);
    expect(second.cashSessions[0].historyMovements.map(row => row.id)).toEqual(rows.map(row => row.id));
  } finally { capture.mockRestore(); }
});

it('rejects contradictory Staff actor aliases in Cloud historical sessions and movements', async () => {
  runtime.mode.actor = { actorKey: 'staff:one', isStaff: true, staffUserId: 'one' };
  const actorHandle = { actorType: 'staff', actorKey: 'staff:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'owned', status: 'closed', actor_key: 'staff:one', actorKey: 'staff:other',
    cash_station_id: STATION_A, opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T10:00:00Z', opening_amount: '10' };
  const page = { success: true, scope: 'mine', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 24, safe_change_seq: 24, sync_deferred: false, limit: 500,
    cash_sessions: [session], movements: [], has_more: false, snapshot_complete: true, next_page_cursor: null };
  runtime.snapshot.mockResolvedValueOnce(page);
  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    expect(result.cashSessions).toEqual([]);
    expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
  } finally { capture.mockRestore(); }
});

it('rejects station aliases that contradict session or movement metadata', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'conflicting-session', status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    metadata: { cash_station_id: STATION_B }, opened_at: '2026-09-06T09:00:00Z',
    closed_at: '2026-09-06T10:00:00Z', opening_amount: '10' };
  const validSession = { ...session, id: 'valid-session', metadata: {} };
  const page = { success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 25, safe_change_seq: 25, sync_deferred: false, limit: 500,
    cash_sessions: [session, validSession], movements: [{ id: 'conflicting-movement', cash_session_id: 'valid-session',
      actor_key: 'admin:one', cash_station_id: STATION_A, metadata: { cashStationId: STATION_B },
      type: 'salida', amount: '1', created_at: '2026-09-06T09:30:00Z' }],
    has_more: false, snapshot_complete: true, next_page_cursor: null };
  runtime.snapshot.mockResolvedValueOnce(page);
  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    expect(result.cashSessions.map(row => row.id)).toEqual(['valid-session']);
    expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 2 });
    expect(result.cashSessions[0].historyMovements).toEqual([]);
  } finally { capture.mockRestore(); }
});

it('omits Cloud historical amounts without evidence and preserves explicit zero and adjustment delta', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'amounts', status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T10:00:00Z', opening_amount: '10' };
  const row = (id, extra) => ({ id, cash_session_id: 'amounts', actor_key: 'admin:one', cash_station_id: STATION_A,
    type: 'salida', created_at: '2026-09-06T09:30:00Z', ...extra });
  const page = { success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 26, safe_change_seq: 26, sync_deferred: false, limit: 500,
    cash_sessions: [session], movements: [
      row('zero', { amount: '0' }), row('valid-alias', { monto: '2.50' }), row('missing', {}),
      row('null', { amount: null }), row('empty', { amount: '' }), row('invalid', { amount: 'NaN' }),
      row('conflict', { amount: '11', monto: '10' }),
      row('delta-adjustment', { type: 'fondo_inicial_ajuste', metadata: { delta: '-3.25' } })
    ], has_more: false, snapshot_complete: true, next_page_cursor: null };
  runtime.snapshot.mockResolvedValueOnce(page);
  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    expect(Object.fromEntries(result.cashSessions[0].historyMovements.map(row => [row.id, row.monto]))).toEqual({
      'zero': '0', 'valid-alias': '2.50', 'delta-adjustment': '3.25'
    });
    expect(result.omittedCount).toBe(5);
  } finally { capture.mockRestore(); }
});

it('normalizes createdAt history timestamps before mapping and keeps invalid dates out', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'timestamps', status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T13:00:00Z', opening_amount: '10' };
  const row = (id, extra) => ({ id, cash_session_id: 'timestamps', actor_key: 'admin:one', cash_station_id: STATION_A,
    type: 'salida', amount: '1', ...extra });
  const createdAt = '2026-09-06T12:00:00.000Z';
  const page = { success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 27, safe_change_seq: 27, sync_deferred: false, limit: 500,
    cash_sessions: [session], movements: [row('createdAt', { createdAt }), row('created_at', { created_at: '2026-09-06T11:00:00Z' }),
      row('invalid', { createdAt: 'not-a-date' }), row('missing', {})],
    has_more: false, snapshot_complete: true, next_page_cursor: null };
  runtime.snapshot.mockResolvedValueOnce(page);
  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    const rows = result.cashSessions[0].historyMovements;
    expect(rows.map(row => row.id)).toEqual(['createdAt', 'created_at']);
    expect(rows[0].fecha).toBe(createdAt);
    expect(rows[1].fecha).toBe('2026-09-06T11:00:00Z');
    expect(result.omittedCount).toBe(2);
  } finally { capture.mockRestore(); }
});

it('counts contradictory historical session aliases without assigning a movement to either turn', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = (id) => ({ id, status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T10:00:00Z', opening_amount: '10' });
  const movement = (id, extra) => ({ id, actor_key: 'admin:one', cash_station_id: STATION_A,
    type: 'salida', amount: '5', created_at: '2026-09-06T09:30:00Z', ...extra });
  runtime.snapshot.mockResolvedValueOnce({
    success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 28, safe_change_seq: 28, sync_deferred: false, limit: 500,
    cash_sessions: [session('turn-a'), session('turn-b')],
    movements: [
      movement('valid-a', { cash_session_id: 'turn-a' }),
      movement('ambiguous', { cash_session_id: 'turn-a', caja_id: 'turn-b' })
    ],
    has_more: false, snapshot_complete: true, next_page_cursor: null
  });

  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    const byId = Object.fromEntries(result.cashSessions.map((row) => [row.id, row]));
    expect(byId['turn-a'].historyMovements.map((row) => row.id)).toEqual(['valid-a']);
    expect(byId['turn-b'].historyMovements).toEqual([]);
    expect(result.omittedCount).toBe(1);
    expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
    expect(byId['turn-a'].historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
    expect(byId['turn-b'].historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
  } finally { capture.mockRestore(); }
});

it('only certifies an empty historical movement list when the Cloud snapshot is complete', async () => {
  const actorHandle = { actorType: 'admin', actorKey: 'admin:one', assertCurrent: vi.fn() };
  const capture = vi.spyOn(actorRuntimeController, 'capture').mockReturnValue(actorHandle);
  const session = { id: 'empty-turn', status: 'closed', actor_key: 'admin:one', cash_station_id: STATION_A,
    opened_at: '2026-09-06T09:00:00Z', closed_at: '2026-09-06T10:00:00Z', opening_amount: '10' };
  runtime.snapshot.mockResolvedValueOnce({
    success: true, scope: 'all', snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
    snapshot_reference_change_seq: 29, safe_change_seq: 29, sync_deferred: false, limit: 500,
    cash_sessions: [session], movements: [], has_more: false, snapshot_complete: true, next_page_cursor: null
  });

  try {
    const result = await cashRepository.readCashHistory({ includeMovements: true });
    expect(result.cashSessions[0].historyMovements).toEqual([]);
    expect(result.historyCoverage).toMatchObject({ complete: true, omittedCount: 0 });
    expect(result.cashSessions[0].historyCoverage).toMatchObject({ complete: true, omittedCount: 0 });
  } finally { capture.mockRestore(); }
});
