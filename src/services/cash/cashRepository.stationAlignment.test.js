import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  mode: {
    authority: 'cloud',
    cloudEnabled: true,
    online: true,
    licenseKey: 'license-test',
    actor: { actorKey: 'admin:shared', isStaff: false, deviceRole: 'admin' }
  },
  station: {
    deviceFingerprint: 'fp-browser-a',
    localStationKey: 'local:device:fp-browser-a',
    cashStationId: null,
    deviceId: null,
    identityState: 'legacy_unresolved'
  },
  actorContext: {
    actorKey: 'admin:shared',
    generation: 1,
    assertCurrent: vi.fn()
  },
  currentCashSession: vi.fn(),
  stationState: vi.fn(),
  openCashSession: vi.fn(),
  localCloseCashSession: vi.fn(),
  applyCloudCashSession: vi.fn(),
  pullIncremental: vi.fn(() => Promise.resolve()),
  invalidateCashCache: vi.fn(),
  registerProjectionHandler: vi.fn(),
  persistBinding: vi.fn()
}));

const normalizeStation = (value) => String(value || '').trim();
const DEVICE_UUID_A = '550e8400-e29b-41d4-a716-446655440000';
const DEVICE_UUID_B = '650e8400-e29b-41d4-a716-446655440001';
const STATION_A = `cash_station_device_${DEVICE_UUID_A}`;
const STATION_B = `cash_station_device_${DEVICE_UUID_B}`;
const isCanonicalStation = (value) => /^cash_station_device_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalizeStation(value));

vi.mock('../Logger', () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('../utils', () => ({ showMessageModal: vi.fn() }));
vi.mock('../cloud', () => ({
  invalidateCloudCacheAfterCashMutation: (...args) => runtime.invalidateCashCache(...args)
}));
vi.mock('../sync/idempotency', () => ({ generateIdempotencyKey: vi.fn(() => 'generated-key') }));
vi.mock('../sync/syncConstants', () => ({
  SYNC_ENTITY_TYPES: { CASH_SESSION: 'cash_session' },
  SYNC_OPERATIONS: { OPEN: 'open', CLOSE: 'close' }
}));
vi.mock('../sync/posSyncOrchestrator', () => ({
  posSyncOrchestrator: { pullIncremental: (...args) => runtime.pullIncremental(...args) }
}));
vi.mock('./cashCloudRepository', () => ({
  cashCloudRepository: {
    getCurrentCashSession: (...args) => runtime.currentCashSession(...args),
    getCashStationState: (...args) => runtime.stationState(...args),
    openCashSession: (...args) => runtime.openCashSession(...args)
  }
}));
vi.mock('./cashLocalRepository', () => ({
  cashLocalRepository: {
    applyCloudCashSession: (...args) => runtime.applyCloudCashSession(...args),
    loadProjection: vi.fn(async () => ({ movements: [], totals: { ventasContado: '0', abonosFiado: '0' } })),
    getHistory: vi.fn(async () => []),
    getMovementsForSession: vi.fn(),
    closeCashSession: (...args) => runtime.localCloseCashSession(...args)
  }
}));
vi.mock('./cashStation', () => ({
  CASH_STATION_IDENTITY_STATE: {
    CANONICAL: 'canonical',
    LOCAL: 'local',
    LEGACY_UNRESOLVED: 'legacy_unresolved'
  },
  getCashStationIdentity: () => runtime.station,
  isCanonicalCashStation: (value) => isCanonicalStation(value),
  areCashStationsEquivalent: (left, right) => Boolean(
    (isCanonicalStation(left) || String(left || '').startsWith('local:device:'))
    && (isCanonicalStation(right) || String(right || '').startsWith('local:device:'))
    && normalizeStation(left) === normalizeStation(right)
  ),
  persistCashStationBinding: (...args) => runtime.persistBinding(...args),
  getCashStationIdFromCloudResponse: (response = {}) => [
    response?.cash_station?.id,
    response?.cashStation?.id,
    response?.cash_station_id,
    response?.cashStationId,
    response?.resolvedCashStationId,
    response?.cash_session?.cash_station_id,
    response?.cash_session?.cashStationId,
    response?.cash_session?.metadata?.cash_station_id,
    response?.cash_session?.metadata?.cashStationId
  ].map(normalizeStation).find(Boolean) || null
}));
vi.mock('./cashFinancialGate', () => ({
  CASH_FINANCIAL_CODES: {
    AUTHORITY_UNAVAILABLE: 'CASH_AUTHORITY_UNAVAILABLE',
    HANDOFF_REQUIRED: 'CASH_HANDOFF_REQUIRED',
    HANDOFF_REQUIRES_ONLINE: 'CASH_HANDOFF_REQUIRES_ONLINE',
    STATION_UNRESOLVED: 'CASH_STATION_UNRESOLVED',
    STATION_MISMATCH: 'CASH_SESSION_STATION_MISMATCH',
    SESSION_REQUIRED: 'CASH_SESSION_REQUIRED'
  },
  CASH_FINANCIAL_STATUS: {
    HANDOFF_REQUIRED: 'HANDOFF_REQUIRED',
    BLOCKED: 'BLOCKED',
    NO_SESSION: 'NO_SESSION'
  },
  assertCashFinancialWriteAccess: vi.fn(),
  captureCashActorContext: () => runtime.actorContext,
  CashFinancialError: class CashFinancialError extends Error {
    constructor(code, message, details = {}) {
      super(message);
      this.name = 'CashFinancialError';
      this.code = code;
      this.details = details;
    }
  },
  deriveCashFinancialState: vi.fn(() => ({ status: 'READY' }))
}));
vi.mock('./cashActor', () => ({
  CASH_CLOUD_OFFLINE_MESSAGE: 'Caja cloud sin conexión.',
  getCashMode: () => runtime.mode
}));
vi.mock('../auth/actorRuntimeController', () => ({
  actorRuntimeController: { getState: () => ({ generation: runtime.actorContext.generation }) }
}));
vi.mock('./cashPermissions', () => ({
  assertCanUseCashRegister: vi.fn(),
  canAuditCashSessions: vi.fn(() => true)
}));
vi.mock('./cashMapper', () => ({
  localClosingToCloudPayload: vi.fn((value) => value),
  localOpeningToCloudPayload: vi.fn((value) => value)
}));
vi.mock('../financial/financialIntentLedger', () => ({
  markFinancialIntentProjectionApplied: vi.fn(),
  markFinancialIntentProjectionFailed: vi.fn()
}));
vi.mock('../financial/financialProjectionRegistry', () => ({
  registerFinancialProjectionHandler: (...args) => runtime.registerProjectionHandler(...args)
}));
vi.mock('./cashSyncHandler', () => ({}));

import { cashRepository, cashRepositoryInternals } from './cashRepository';
import { canAuditCashSessions } from './cashPermissions';
import { cashLocalRepository } from "./cashLocalRepository";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  canAuditCashSessions.mockReturnValue(true);
  runtime.station = {
    deviceFingerprint: 'fp-browser-a',
    localStationKey: 'local:device:fp-browser-a',
    cashStationId: null,
    deviceId: null,
    identityState: 'legacy_unresolved'
  };
  runtime.mode.authority = 'cloud';
  runtime.mode.cloudEnabled = true;
  runtime.mode.actor = { actorKey: 'admin:shared', isStaff: false, deviceRole: 'admin' };
  runtime.openCashSession.mockResolvedValue({
    success: true,
    cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
    cash_session: {
      id: 'cash-a',
      status: 'open',
      actor_key: 'admin:shared',
      cash_station_id: STATION_A
    }
  });
  runtime.currentCashSession.mockResolvedValue({
    success: true,
    cash_station_id: STATION_A,
    cash_session: null
  });
  runtime.stationState.mockResolvedValue({
    success: true,
    cash_station: { id: STATION_A, device_id: DEVICE_UUID_A }
  });
  runtime.persistBinding.mockImplementation((binding) => {
    runtime.station = {
      ...runtime.station,
      cashStationId: binding.cashStationId,
      deviceId: binding.deviceId || runtime.station.deviceId,
      identityState: 'canonical'
    };
  });
  runtime.applyCloudCashSession.mockImplementation(async (session) => ({
    ...session,
    cashStationId: session.cash_station_id
      || session.cashStationId
      || session.metadata?.cash_station_id
      || null
  }));
});

describe('cashRepository cloud station alignment', () => {
  it('rejects Cloud station C1 to C2 changes even when the local device key is unchanged', async () => {
    const capturedStation = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A, deviceId: DEVICE_UUID_A, identityState: 'canonical'
    };
    runtime.station = { ...capturedStation, cashStationId: STATION_B, deviceId: DEVICE_UUID_A };

    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: runtime.mode, station: capturedStation, actorHandle: runtime.actorContext,
      authoritativeCashStationId: STATION_A
    })).rejects.toMatchObject({ code: 'CASH_STATION_CONTEXT_STALE' });
  });

  it('rejects a Local station change and an authority switch during a captured write', async () => {
    runtime.mode.authority = 'local';
    runtime.mode.cloudEnabled = false;
    const capturedMode = { ...runtime.mode };
    const capturedStation = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: null, deviceId: DEVICE_UUID_A, identityState: 'local'
    };
    runtime.station = { ...capturedStation, localStationKey: 'local:device:fp-browser-b' };
    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: capturedMode, station: capturedStation, actorHandle: runtime.actorContext
    })).rejects.toMatchObject({ code: 'CASH_STATION_CONTEXT_STALE' });

    runtime.station = capturedStation;
    runtime.mode.authority = 'cloud';
    runtime.mode.cloudEnabled = true;
    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: capturedMode, station: capturedStation, actorHandle: runtime.actorContext
    })).rejects.toMatchObject({ code: 'CASH_AUTHORITY_CONTEXT_STALE' });
  });

  it('pins a single canonical Cloud identity for an initially unresolved open and rejects later station drift', async () => {
    const capturedStation = {
      deviceFingerprint: 'fp-browser-a', localStationKey: 'local:device:fp-browser-a',
      cashStationId: null, deviceId: null, identityState: 'legacy_unresolved'
    };
    runtime.station = { ...capturedStation, cashStationId: STATION_A, deviceId: DEVICE_UUID_A };

    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: runtime.mode, station: capturedStation, actorHandle: runtime.actorContext,
      authoritativeCashStationId: STATION_A, allowInitialCloudResolution: true
    })).resolves.toMatchObject({ currentStation: expect.objectContaining({ cashStationId: STATION_A }) });

    runtime.station = { ...runtime.station, cashStationId: STATION_B, deviceId: DEVICE_UUID_A };
    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: runtime.mode, station: capturedStation, actorHandle: runtime.actorContext,
      authoritativeCashStationId: STATION_A, allowInitialCloudResolution: true
    })).rejects.toMatchObject({ code: 'CASH_STATION_CONTEXT_STALE' });
  });

  it('accepts the first authoritative Cloud station while loading Caja before the local binding exists', async () => {
    canAuditCashSessions.mockReturnValue(false);
    runtime.currentCashSession.mockResolvedValue({
      success: true,
      cash_station_id: STATION_A,
      cash_session: null
    });
    runtime.stationState.mockResolvedValue({
      success: true,
      financial_status: 'NO_SESSION',
      cash_station: { id: STATION_A, device_id: DEVICE_UUID_A }
    });

    const result = await cashRepository.getCurrentCashSession({ force: true });
    expect(result).toMatchObject({
      success: true,
      cashStationId: STATION_A,
      stateKnown: true,
      stationFinancialStatus: 'NO_SESSION',
      stationFinancialStatusConflict: false
    });

    expect(runtime.persistBinding).toHaveBeenCalledWith(expect.objectContaining({
      cashStationId: STATION_A,
      deviceId: DEVICE_UUID_A
    }));
    expect(runtime.station).toMatchObject({
      cashStationId: STATION_A,
      deviceId: DEVICE_UUID_A,
      identityState: 'canonical'
    });
  });

  it('blocks Cloud writes when no canonical server identity can be proven', async () => {
    const station = { ...runtime.station };
    await expect(cashRepositoryInternals.assertCashStationCurrent({
      mode: runtime.mode, station, actorHandle: runtime.actorContext
    })).rejects.toMatchObject({ code: 'CASH_STATION_UNRESOLVED' });
  });

  it('accepts the canonical station returned for the authenticated fingerprint', async () => {
    const result = await cashRepository.openCashSession({ montoInicial: '100' });

    expect(result).toMatchObject({
      success: true,
      cashStationId: STATION_A,
      cashSession: {
        id: 'cash-a',
        cashStationId: STATION_A
      }
    });
    expect(runtime.persistBinding).toHaveBeenCalledWith(expect.objectContaining({
      deviceFingerprint: 'fp-browser-a',
      cashStationId: STATION_A,
      deviceId: DEVICE_UUID_A
    }));
    expect(runtime.applyCloudCashSession).toHaveBeenCalledWith(expect.objectContaining({
      cash_station_id: STATION_A
    }), expect.objectContaining({ actorHandle: expect.any(Object) }));
  });

  it('rejects station B when the device is already bound to station A', async () => {
    runtime.station = {
      deviceFingerprint: 'fp-browser-a',
      localStationKey: 'local:device:fp-browser-a',
      cashStationId: STATION_A,
      deviceId: DEVICE_UUID_A,
      identityState: 'canonical'
    };
    runtime.openCashSession.mockResolvedValue({
      success: true,
      cash_station: { id: STATION_B, device_id: DEVICE_UUID_B },
      cash_session: {
        id: 'cash-b',
        status: 'open',
        actor_key: 'admin:shared',
        cash_station_id: STATION_B
      }
    });

    await expect(cashRepository.openCashSession({ montoInicial: '100' }))
      .rejects.toMatchObject({ code: 'CASH_SESSION_STATION_MISMATCH' });
    expect(runtime.persistBinding).not.toHaveBeenCalledWith(expect.objectContaining({ cashStationId: STATION_B }));
    expect(runtime.applyCloudCashSession).not.toHaveBeenCalled();
  });

  it('does not accept a raw or partial station identifier as cloud authority', () => {
    expect(() => cashRepositoryInternals.assertCloudResponseStation({
      response: { cash_station_id: 'station-A' }
    })).toThrowError(expect.objectContaining({ code: 'CASH_STATION_UNRESOLVED' }));

    expect(() => cashRepositoryInternals.assertCloudResponseStation({
      response: { cash_station_id: STATION_A, resolvedCashStationId: STATION_B }
    })).toThrowError(expect.objectContaining({ code: 'CASH_SESSION_STATION_MISMATCH' }));
  });

  it('finds the latest closed session for the exact station through authorized audit pages', async () => {
    const unrelatedPage = Array.from({ length: 500 }, (_unused, index) => ({
      id: `closed-other-${index}`,
      estado: 'cerrada',
      cashStationId: STATION_B
    }));
    const previousClose = {
      id: 'latest-close-on-a',
      estado: 'cerrada',
      cashStationId: STATION_A,
      monto_cierre: '140',
      monto_fondo_siguiente_turno: '50'
    };
    const listSpy = vi.spyOn(cashRepository, 'listCashSessionsForAudit')
      .mockResolvedValueOnce({ success: true, cashSessions: unrelatedPage })
      .mockResolvedValueOnce({ success: true, cashSessions: [previousClose] });

    await expect(cashRepository.getLastClosedCashSessionForStation({ cashStationId: STATION_A }))
      .resolves.toMatchObject({ success: true, status: 'found', cashSession: previousClose });

    expect(listSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: 'closed', limit: 500, offset: 0, force: true }));
    expect(listSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: 'closed', limit: 500, offset: 500, force: true }));
  });

  it('bounds the previous-close search and falls back to a fresh physical count', async () => {
    const unrelatedPage = (prefix) => Array.from({ length: 500 }, (_unused, index) => ({
      id: `${prefix}-${index}`,
      estado: 'cerrada',
      cashStationId: STATION_B
    }));
    const listSpy = vi.spyOn(cashRepository, 'listCashSessionsForAudit')
      .mockResolvedValueOnce({ success: true, cashSessions: unrelatedPage('recent') })
      .mockResolvedValueOnce({ success: true, cashSessions: unrelatedPage('older') });

    await expect(cashRepository.getLastClosedCashSessionForStation({ cashStationId: STATION_A }))
      .resolves.toMatchObject({ success: true, status: 'search_limit_reached', cashSession: null });

    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it('does not request another actor’s close without audit permission', async () => {
    canAuditCashSessions.mockReturnValue(false);
    const listSpy = vi.spyOn(cashRepository, 'listCashSessionsForAudit');

    await expect(cashRepository.getLastClosedCashSessionForStation({ cashStationId: STATION_A }))
      .resolves.toMatchObject({ success: true, status: 'not_authorized', cashSession: null });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('rejects a session from station B when cloud authority says the request is for station A', () => {
    expect(() => cashRepositoryInternals.assertCloudResponseStation({ response: {
      cash_station_id: STATION_A,
      cash_session: {
        id: 'cash-b',
        status: 'open',
        actor_key: 'admin:shared',
        cash_station_id: STATION_B
      }
    } })).toThrowError(expect.objectContaining({ code: 'CASH_SESSION_STATION_MISMATCH' }));
  });

  it('does not infer station B from the browser fingerprint when the server returns B', async () => {
    runtime.currentCashSession.mockResolvedValue({
      success: true, cash_station_id: STATION_B, cash_session: null
    });
    runtime.stationState.mockResolvedValue({
      success: true, cash_station: { id: STATION_B, device_id: DEVICE_UUID_B }
    });
    runtime.openCashSession.mockResolvedValue({
      success: true,
      cash_station: { id: STATION_B, device_id: DEVICE_UUID_B },
      cash_session: { id: 'cash-b', status: 'open', actor_key: 'admin:shared', cash_station_id: STATION_B }
    });

    await expect(cashRepository.openCashSession({ montoInicial: '100' }))
      .resolves.toMatchObject({ cashStationId: STATION_B });
  });

  it('uses the canonical server preflight station even when its id is not the local alias', async () => {
    runtime.openCashSession.mockResolvedValue({
      success: true,
      resolvedCashStationId: STATION_A,
      cash_station: { id: STATION_A, device_id: DEVICE_UUID_A },
      cash_session: { id: 'cash-internal-a', status: 'open', actor_key: 'admin:shared', cash_station_id: STATION_A }
    });

    const result = await cashRepository.openCashSession({ montoInicial: '100' });

    expect(result).toMatchObject({
      success: true,
      cashStationId: STATION_A,
      cashSession: { cashStationId: STATION_A }
    });
  });

  it('rejects inconsistent station evidence instead of accepting a shared prefix', async () => {
    runtime.openCashSession.mockResolvedValue({
      success: true,
      resolvedCashStationId: STATION_A,
      cash_station: { id: `${STATION_A}_suffix` },
      cash_session: { id: 'cash-suffix', status: 'open', actor_key: 'admin:shared', cash_station_id: `${STATION_A}_suffix` }
    });

    await expect(cashRepository.openCashSession({ montoInicial: '100' }))
      .rejects.toMatchObject({ code: 'CASH_SESSION_STATION_MISMATCH' });
  });
});

it('only reads a closed session in current station history and rejects late generations', async () => {
  runtime.station.cashStationId = STATION_A;
  const closed = { id: 'mine', estado: 'cerrada', actorKey: runtime.mode.actor.actorKey, cash_station_id: STATION_A };
  cashLocalRepository.getHistory.mockResolvedValue([closed, { ...closed, id: 'active', estado: 'abierta' }]);
  await expect(cashRepository.readClosedMovements('active')).rejects.toThrow('CASH_HISTORY_UNAVAILABLE');
  await expect(cashRepository.readClosedMovements('other')).rejects.toThrow('CASH_HISTORY_UNAVAILABLE');
  expect(cashLocalRepository.getMovementsForSession).not.toHaveBeenCalled();
  expect(cashLocalRepository.getHistory).toHaveBeenCalledWith(expect.objectContaining({
    actorKey: 'admin:shared', cashStationId: STATION_A
  }));
  const pending = Promise.withResolvers();
  cashLocalRepository.getMovementsForSession.mockReturnValueOnce(pending.promise);
  const result = cashRepository.readClosedMovements('mine');
  await vi.waitFor(() => expect(cashLocalRepository.getMovementsForSession).toHaveBeenCalledWith('mine'));
  runtime.actorContext.generation++;
  pending.resolve([{ id: 'old', caja_id: 'mine' }]);
  await expect(result).rejects.toThrow('CASH_CONTEXT_STALE');
});

it('rejects contradictory historical status and station evidence before exposing turns', async () => {
  const localStationA = 'local:device:station-a';
  const localStationB = 'local:device:station-b';
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.station = { ...runtime.station, cashStationId: null, localStationKey: localStationA };
  const actorKey = runtime.mode.actor.actorKey;
  cashLocalRepository.getHistory.mockResolvedValue([
    { id: 'valid', status: 'closed', estado: 'cerrada', actorKey, actor_key: actorKey, localStationKey: localStationA },
    { id: 'status-conflict', status: 'open', estado: 'cerrada', actorKey, localStationKey: localStationA },
    { id: 'station-conflict', status: 'closed', estado: 'cerrada', actorKey, localStationKey: localStationA,
      metadata: { local_station_key: localStationB } }
  ]);

  const result = await cashRepository.readClosedMovements();

  expect(result.sessions.map(row => row.id)).toEqual(['valid']);
  expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 2 });
});

it('requires Staff actor aliases to agree for the session and each historical movement', async () => {
  const localStationA = 'local:device:station-a';
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.mode.actor = { actorKey: 'staff:one', isStaff: true, staffUserId: 'one' };
  runtime.station = { ...runtime.station, cashStationId: null, localStationKey: localStationA };
  cashLocalRepository.getHistory.mockResolvedValue([
    { id: 'valid', status: 'closed', actorKey: 'staff:one', actor_key: 'staff:one', localStationKey: localStationA },
    { id: 'conflicting-session', status: 'closed', actorKey: 'staff:one', actor_key: 'staff:two', localStationKey: localStationA }
  ]);
  cashLocalRepository.getMovementsForSession.mockResolvedValue([
    { id: 'same-aliases', cash_session_id: 'valid', actorKey: 'staff:one', actor_key: 'staff:one', localStationKey: localStationA, monto: '1' },
    { id: 'conflicting-aliases', cash_session_id: 'valid', actorKey: 'staff:one', actor_key: 'staff:two', localStationKey: localStationA, monto: '1' }
  ]);

  const turns = await cashRepository.readClosedMovements();
  const detail = await cashRepository.readClosedMovements('valid');

  expect(turns.sessions.map(row => row.id)).toEqual(['valid']);
  expect(turns.historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
  expect(detail.movements.map(row => row.id)).toEqual(['same-aliases']);
  expect(detail.historyCoverage).toMatchObject({ complete: false, omittedCount: 1 });
});

it('discards a historical response when station identity changes during the read', async () => {
  const localStationA = 'local:device:station-a';
  const localStationB = 'local:device:station-b';
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.station = { ...runtime.station, cashStationId: null, localStationKey: localStationA };
  cashLocalRepository.getHistory.mockResolvedValue([{
    id: 'closed-a', status: 'closed', actorKey: runtime.mode.actor.actorKey, localStationKey: localStationA
  }]);
  const pending = Promise.withResolvers();
  cashLocalRepository.getMovementsForSession.mockImplementationOnce(() => {
    runtime.station = { ...runtime.station, localStationKey: localStationB };
    return pending.promise;
  });

  const read = cashRepository.readClosedMovements('closed-a');
  await vi.waitFor(() => expect(cashLocalRepository.getMovementsForSession).toHaveBeenCalledWith('closed-a'));
  pending.resolve([{ id: 'late', cash_session_id: 'closed-a', actorKey: runtime.mode.actor.actorKey, localStationKey: localStationA }]);

  await expect(read).rejects.toMatchObject({ code: 'CASH_STATION_CONTEXT_STALE' });
});

it('filters local historical movements by unambiguous session and current station identity', async () => {
  const localStationA = 'local:device:station-a';
  const localStationB = 'local:device:station-b';
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.station = { ...runtime.station, cashStationId: null, localStationKey: localStationA };
  const session = { id: 'closed-a', status: 'closed', actorKey: 'admin:shared', localStationKey: localStationA };
  cashLocalRepository.getHistory.mockResolvedValue([session]);
  const rows = Object.freeze([
    Object.freeze({ id: 'station-a', cash_session_id: 'closed-a', actorKey: 'admin:shared', localStationKey: localStationA, monto: '1' }),
    Object.freeze({ id: 'station-b', cash_session_id: 'closed-a', local_station_key: localStationB }),
    Object.freeze({ id: 'station-missing', cash_session_id: 'closed-a' }),
    Object.freeze({ id: 'station-ambiguous', cashStationId: localStationA, local_station_key: localStationB, cash_session_id: 'closed-a' })
  ]);
  cashLocalRepository.getMovementsForSession.mockResolvedValue(rows);

  const result = await cashRepository.readClosedMovements('closed-a');
  expect(result.movements.map(row => row.id)).toEqual(['station-a']);
  expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 3 });
  expect(rows[0]).toEqual({ id: 'station-a', cash_session_id: 'closed-a', actorKey: 'admin:shared', localStationKey: localStationA, monto: '1' });
});

it('reconstructs closed local sale cash effects from the authorized session projection', async () => {
  const localStationA = 'local:device:station-a';
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.station = { ...runtime.station, cashStationId: null, localStationKey: localStationA };
  const session = { id: 'closed-cash', status: 'closed', estado: 'cerrada', actorKey: 'admin:shared',
    localStationKey: localStationA, fecha_apertura: '2027-01-01T10:00:00Z', fecha_cierre: '2027-01-01T12:00:00Z' };
  cashLocalRepository.getHistory.mockResolvedValue([session]);
  cashLocalRepository.getMovementsForSession.mockResolvedValue([
    { id: 'entry', cash_session_id: session.id, actorKey: 'admin:shared', localStationKey: localStationA, tipo: 'entrada', monto: '50' },
    { id: 'exit', cash_session_id: session.id, actorKey: 'admin:shared', localStationKey: localStationA, tipo: 'salida', monto: '10' },
    { id: 'later-payment', cash_session_id: session.id, actorKey: 'admin:shared', localStationKey: localStationA, tipo: 'abono_cliente', monto: '30' }
  ]);
  cashLocalRepository.loadProjection.mockResolvedValue({ movements: [
    { id: 'entry', cash_session_id: session.id, tipo: 'entrada', monto: '50' },
    { id: 'exit', cash_session_id: session.id, tipo: 'salida', monto: '10' },
    { id: 'later-payment', cash_session_id: session.id, tipo: 'abono_cliente', monto: '30' },
    { id: 'sale-cash', tipo: 'venta', monto: '80', sale: { id: 'sale-cash', cash_session_id: session.id } },
    { id: 'sale-credit:cash', tipo: 'abono', monto: '10', sale: { id: 'sale-credit', cash_session_id: session.id } },
    { id: 'sale-credit:info', tipo: 'venta_credito', monto: '30', sale: { id: 'sale-credit', cash_session_id: session.id } },
    { id: 'sale-card', tipo: 'venta_tarjeta', monto: '40', sale: { id: 'sale-card', cash_session_id: session.id } },
    { id: 'entry', tipo: 'venta', monto: '50', sale: { id: 'duplicate-sale', cash_session_id: session.id } },
    { id: 'other-actor-sale', tipo: 'venta', monto: '9', sale: { id: 'other-actor-sale', cash_session_id: session.id, actorKey: 'staff:other' } },
    { id: 'other-station-sale', tipo: 'venta', monto: '8', sale: { id: 'other-station-sale', cash_session_id: session.id, localStationKey: 'local:device:station-b' } },
    { id: 'legacy-time-only', tipo: 'venta', monto: '7', sale: { id: 'legacy-time-only', timestamp: '2027-01-01T11:00:00Z' } }
  ] });

  const result = await cashRepository.readClosedMovements(session.id);
  expect(result.movements.map(row => row.id)).toEqual([
    'entry', 'exit', 'later-payment', 'sale-cash', 'sale-credit:cash', 'sale-credit:info', 'sale-card'
  ]);
  const cashNet = result.movements.reduce((sum, row) => {
    if (['salida', 'ajuste_salida', 'cancelacion', 'cancelacion_venta', 'cancelacion_abono_inicial'].includes(row.tipo)) return sum - Number(row.monto);
    if (['entrada', 'ajuste_entrada', 'abono_cliente', 'abono', 'venta', 'venta_efectivo'].includes(row.tipo)) return sum + Number(row.monto);
    return sum;
  }, 0);
  expect(cashNet).toBe(160);
  expect(result.historyCoverage).toMatchObject({ complete: false, omittedCount: 3 });
  expect(cashLocalRepository.loadProjection).toHaveBeenCalledWith(session);
});

it('binds the closing snapshot name to the authenticated local actor', async () => {
  runtime.mode.authority = 'local';
  runtime.mode.cloudEnabled = false;
  runtime.mode.actor = { actorKey: 'admin:shared', isStaff: false, deviceRole: 'admin', responsibleName: 'Owner QA' };
  runtime.localCloseCashSession.mockResolvedValue({ success: true });
  await cashRepository.closeCashSession({ cashSessionId: 'cash-local', countedAmount: '10', nextShiftFund: '0' });
  expect(runtime.localCloseCashSession).toHaveBeenCalledWith(expect.objectContaining({
    cashSessionId: 'cash-local', actorKey: 'admin:shared', closingActorName: 'Owner QA'
  }));
});
