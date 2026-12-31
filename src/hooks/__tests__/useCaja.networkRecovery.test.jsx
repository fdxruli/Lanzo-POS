// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  actorRuntime: {
    generation: 1,
    status: 'granted',
    sessionId: 'session-admin-one',
    actorType: 'admin',
    actorId: 'one',
    actorKey: 'admin:one',
    deviceRef: 'device-a',
    permissions: [],
    tenant: { opaqueId: 'business-a', databaseName: 'business_a', generation: 1 }
  },
  actorListeners: new Set(),
  mode: {
    cloudEnabled: true,
    online: true,
    readOnly: false,
    stateKnown: false,
    networkUnavailable: false,
    licenseKey: 'license-test',
    actor: { actorKey: 'admin:one', isStaff: false, responsibleName: 'Admin' }
  },
  openingPolicy: 'manual',
  getCurrent: vi.fn(),
  invalidateReadGenerations: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  movement: vi.fn(),
  adminClose: vi.fn(),
  readHistory: vi.fn(),
  readClosed: vi.fn(),
  listAudit: vi.fn(),
  readAuditDetail: vi.fn(),
  message: vi.fn()
}));

const DEVICE_UUID_A = '550e8400-e29b-41d4-a716-446655440000';
const DEVICE_UUID_B = '650e8400-e29b-41d4-a716-446655440001';
const STATION_A = `cash_station_device_${DEVICE_UUID_A}`;
const STATION_B = `cash_station_device_${DEVICE_UUID_B}`;

vi.mock('../../services/cash/cashRepository', () => ({
  cashRepository: {
    getMode: () => runtime.mode,
    getCurrentCashSession: (...args) => runtime.getCurrent(...args),
    invalidateCashReadGenerations: (...args) => runtime.invalidateReadGenerations(...args),
    openCashSession: (...args) => runtime.open(...args),
    registerMovement: (...args) => runtime.movement(...args),
    adjustInitialFund: vi.fn(),
    closeCashSession: (...args) => runtime.close(...args),
    adminCloseCashSession: (...args) => runtime.adminClose(...args),
    readCashHistory: (...args) => runtime.readHistory(...args),
    readClosedMovements: (...args) => runtime.readClosed(...args),
    listCashSessionsForAudit: (...args) => runtime.listAudit(...args),
    getCashSessionDetailForAudit: (...args) => runtime.readAuditDetail(...args),
    adoptLegacyCashSession: vi.fn()
  }
}));
vi.mock('../../services/auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    getState: () => runtime.actorRuntime,
    subscribe: (listener) => {
      runtime.actorListeners.add(listener);
      return () => runtime.actorListeners.delete(listener);
    }
  }
}));
vi.mock('../../services/utils', () => ({
  showConfirmModal: vi.fn(),
  showMessageModal: (...args) => runtime.message(...args)
}));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), log: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../../services/cajaService', () => ({
  MOVIMIENTO_TIPOS: {
    ENTRADA: 'entrada',
    SALIDA: 'salida',
    AJUSTE_ENTRADA: 'ajuste_entrada',
    AJUSTE_SALIDA: 'ajuste_salida'
  },
  CAJA_CONFIG: { MAX_CASH_THRESHOLD: 50000 }
}));
vi.mock('../../services/cash/cashStation', () => ({
  isCanonicalCashStation: (value) => Boolean(value && !String(value).startsWith('local:device:')),
  isLocalStationKey: (value) => Boolean(value && String(value).startsWith('local:device:')),
  areCashStationsEquivalent: (left, right) => Boolean(left && right && left === right)
}));
vi.mock('../../services/cashOpeningPolicyService.js', () => ({
  CASH_OPENING_POLICY: { AUTOMATIC: 'automatic', MANUAL: 'manual' },
  CASH_OPENING_POLICY_EVENT: 'cash-opening-policy-changed',
  buildAutomaticOpeningData: vi.fn(),
  buildManualOpeningData: vi.fn(),
  getCashOpeningPolicy: vi.fn(() => runtime.openingPolicy),
  setCashOpeningPolicy: vi.fn()
}));
vi.mock('../../store/useAppStore', () => {
  const store = (selector) => selector({});
  store.getState = () => ({});
  return { useAppStore: store };
});

import { useCaja } from '../useCaja';
import { buildBusinessCashSummary } from '../../services/cash/businessCashSummary';

const cachedSession = {
  id: 'cash-known',
  estado: 'abierta',
  actorKey: 'admin:one',
  cashStationId: STATION_A,
  fecha_apertura: '2026-09-06T09:00:00.000Z',
  monto_inicial: '100',
  entradas_efectivo: '0',
  salidas_efectivo: '0'
};

const networkResult = () => ({
  success: true,
  readOnly: true,
  stateKnown: false,
  networkUnavailable: true,
  financialStatus: 'BLOCKED',
  financialCode: 'CASH_NETWORK_UNAVAILABLE',
  cashSession: cachedSession,
  cashSessions: [cachedSession],
  movements: [],
  totals: { ventasContado: '0', abonosFiado: '0' },
  cashStationId: STATION_A,
  actor: runtime.mode.actor,
  mode: runtime.mode
});

const validResult = () => ({
  success: true,
  readOnly: false,
  stateKnown: true,
  networkUnavailable: false,
  financialStatus: 'OWN_SESSION_OPEN',
  stationFinancialStatus: 'OWN_SESSION_OPEN',
  cashSession: cachedSession,
  stationOpenCashSession: {
    ...cachedSession,
    license_id: 'license-test',
    expected_cash_total: '100',
    total_teorico_cloud: '100'
  },
  cashStationId: STATION_A,
  cashSessions: [cachedSession],
  movements: [],
  totals: { ventasContado: '0', abonosFiado: '0' },
  actor: runtime.mode.actor,
  mode: { ...runtime.mode, stateKnown: true }
});

const resultForSession = (session, mode = runtime.mode) => ({
  ...validResult(),
  cashSession: session,
  stationOpenCashSession: session,
  financialStatus: session ? 'OWN_SESSION_OPEN' : 'NO_SESSION',
  stationFinancialStatus: session ? 'OWN_SESSION_OPEN' : 'NO_SESSION',
  cashSessions: session ? [session] : [],
  actor: mode.actor,
  cashStationId: STATION_A,
  mode: { ...mode, stateKnown: true },
  response: { admin_open_sessions: session ? [session] : [] },
  adminOpenSessions: session ? [session] : []
});

const administrativeSession = {
  ...cachedSession,
  license_id: 'license-test',
  expected_cash_total: '100',
  total_teorico_cloud: '100'
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  runtime.actorListeners.clear();
  runtime.actorRuntime = {
    generation: 1,
    status: 'granted',
    sessionId: 'session-admin-one',
    actorType: 'admin',
    actorId: 'one',
    actorKey: 'admin:one',
    deviceRef: 'device-a',
    permissions: [],
    tenant: { opaqueId: 'business-a', databaseName: 'business_a', generation: 1 }
  };
  runtime.mode = {
    cloudEnabled: true,
    online: true,
    readOnly: false,
    stateKnown: false,
    networkUnavailable: false,
    licenseKey: 'license-test',
    actor: { actorKey: 'admin:one', isStaff: false, responsibleName: 'Admin' }
  };
  delete runtime.mode.authority;
  runtime.mode.cloudEnabled = true;
  runtime.mode.online = true;
  runtime.mode.readOnly = false;
  runtime.mode.stateKnown = false;
  runtime.mode.networkUnavailable = false;
  runtime.openingPolicy = 'manual';
  runtime.getCurrent.mockReset();
  runtime.invalidateReadGenerations.mockReset();
  runtime.open.mockReset();
  runtime.close.mockReset();
  runtime.movement.mockReset();
  runtime.adminClose.mockReset();
  runtime.readHistory.mockReset();
  runtime.readClosed.mockReset();
  runtime.listAudit.mockReset();
  runtime.readAuditDetail.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useCaja network recovery', () => {
  it('keeps Caja read-only and blocks checkout when financial authority is unknown', async () => {
    runtime.mode.authority = 'unavailable';
    runtime.mode.cloudEnabled = false;
    runtime.getCurrent.mockResolvedValue({
      success: true,
      authority: 'unavailable',
      readOnly: true,
      stateKnown: false,
      networkUnavailable: false,
      financialStatus: 'BLOCKED',
      financialCode: 'CASH_AUTHORITY_UNAVAILABLE',
      cashSession: null,
      cashSessions: [],
      mode: { ...runtime.mode }
    });
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.isCloudCashReadOnly).toBe(true));
    expect(result.current.stateKnown).toBe(false);
    await act(async () => {
      expect(await result.current.abrirCaja({ montoInicial: '100' })).toBe(false);
    });
    await expect(result.current.asegurarCajaAbierta()).rejects.toMatchObject({
      code: 'CASH_AUTHORITY_UNAVAILABLE'
    });
    expect(runtime.open).not.toHaveBeenCalled();
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('requires QuickCaja confirmation for ecommerce even when local Caja opening is automatic', async () => {
    runtime.mode.cloudEnabled = false;
    runtime.mode.online = false;
    runtime.mode.stateKnown = true;
    runtime.openingPolicy = 'automatic';
    runtime.getCurrent.mockResolvedValue({
      success: true,
      readOnly: false,
      stateKnown: true,
      networkUnavailable: false,
      cashSession: null,
      cashSessions: [],
      movements: [],
      totals: { ventasContado: '0', abonosFiado: '0' },
      cashStationId: STATION_A,
      localStationKey: 'local:device:a',
      actor: runtime.mode.actor,
      mode: { ...runtime.mode }
    });
    const { result } = renderHook(() => useCaja());

    await expect(result.current.asegurarCajaAbierta({ requireExplicitOpening: true }))
      .rejects.toMatchObject({ code: 'CAJA_NEEDS_OPENING' });

    expect(runtime.open).not.toHaveBeenCalled();
  });

  it.each([
    ['station', { cashStationId: STATION_B, actorKey: 'admin:one' }, 'CASH_SESSION_STATION_MISMATCH'],
    ['actor', { cashStationId: STATION_A, actorKey: 'staff:other' }, 'CASH_SESSION_ACTOR_MISMATCH']
  ])('blocks an open Cloud cash session with mismatched %s authority', async (_label, patch, code) => {
    runtime.mode.stateKnown = true;
    runtime.getCurrent.mockResolvedValue({
      success: true,
      readOnly: false,
      stateKnown: true,
      networkUnavailable: false,
      cashSession: { ...cachedSession, ...patch },
      cashSessions: [{ ...cachedSession, ...patch }],
      movements: [],
      totals: { ventasContado: '0', abonosFiado: '0' },
      cashStationId: STATION_A,
      localStationKey: 'local:device:a',
      actor: runtime.mode.actor,
      mode: { ...runtime.mode }
    });
    const { result } = renderHook(() => useCaja());

    await expect(result.current.asegurarCajaAbierta({ requireExplicitOpening: true }))
      .rejects.toMatchObject({ code });
    expect(runtime.open).not.toHaveBeenCalled();
  });

  it('keeps the known local session visible but read-only, then unlocks only after forced verification', async () => {
    runtime.getCurrent
      .mockResolvedValueOnce(networkResult())
      .mockResolvedValueOnce(validResult());
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));
    expect(result.current.isCloudCashReadOnly).toBe(true);
    expect(result.current.stateKnown).toBe(false);
    expect(result.current.cajaActual).toMatchObject({ id: cachedSession.id });

    await act(async () => {
      await result.current.reintentarVerificacion();
    });

    await waitFor(() => expect(result.current.stateKnown).toBe(true));
    expect(result.current.networkUnavailable).toBe(false);
    expect(result.current.isCloudCashReadOnly).toBe(false);
    expect(runtime.getCurrent).toHaveBeenNthCalledWith(2, { force: true });
  });

  it('accepts a balanced Free count without requiring or registering an adjustment note', async () => {
    runtime.mode.cloudEnabled = false;
    runtime.mode.online = false;
    runtime.mode.stateKnown = true;
    runtime.getCurrent.mockResolvedValue(validResult());
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.cajaActual).toMatchObject({ id: cachedSession.id }));

    let adjustment;
    await act(async () => {
      adjustment = await result.current.registrarAjusteCaja('100', '');
    });

    expect(adjustment).toMatchObject({ success: true, noChange: true, diferencia: '0' });
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('revalidates and unlocks after the browser comes back online', async () => {
    runtime.getCurrent
      .mockResolvedValueOnce(networkResult())
      .mockResolvedValueOnce(validResult());
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));

    await act(async () => {
      runtime.mode.online = true;
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.isCloudCashReadOnly).toBe(false));
    expect(result.current.stateKnown).toBe(true);
    expect(runtime.getCurrent).toHaveBeenNthCalledWith(2, { force: true });
  });

  it('turns a thrown Failed to fetch into a protected state without an error page', async () => {
    runtime.getCurrent.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));
    expect(result.current.error).toBeNull();
    expect(result.current.isCloudCashReadOnly).toBe(true);
    expect(result.current.estadoCaja).toBe('financial_blocked');
  });

  it('keeps CASH_NETWORK_UNAVAILABLE after a manual retry also fails at transport', async () => {
    runtime.getCurrent
      .mockResolvedValueOnce(networkResult())
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));
    await act(async () => {
      await result.current.reintentarVerificacion();
    });

    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));
    expect(result.current.stateKnown).toBe(false);
    expect(result.current.isCloudCashReadOnly).toBe(true);
  });

  it('pauses the 30-second polling while disconnected', async () => {
    vi.useFakeTimers();
    runtime.getCurrent.mockResolvedValue(networkResult());
    const { result } = renderHook(() => useCaja());
    await flush();

    expect(result.current.networkUnavailable).toBe(true);
    expect(runtime.getCurrent).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(120000);
      await Promise.resolve();
    });
    expect(runtime.getCurrent).toHaveBeenCalledTimes(1);
  });

  it('ignores a response that started before the browser went offline', async () => {
    let resolveCurrent;
    runtime.getCurrent.mockImplementation(() => new Promise((resolve) => {
      resolveCurrent = resolve;
    }));
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(runtime.getCurrent).toHaveBeenCalledTimes(1));

    await act(async () => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(result.current.networkUnavailable).toBe(true);

    await act(async () => {
      resolveCurrent(validResult());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.networkUnavailable).toBe(true);
    expect(result.current.isCloudCashReadOnly).toBe(true);
  });

  it('starts a new forced verification while an older verification is still in flight', async () => {
    let resolveOld;
    runtime.getCurrent.mockImplementation(({ force }) => {
      if (force) return Promise.resolve(validResult());
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(runtime.getCurrent).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.reintentarVerificacion();
    });
    await waitFor(() => expect(result.current.stateKnown).toBe(true));
    expect(runtime.getCurrent).toHaveBeenNthCalledWith(2, { force: true });

    await act(async () => {
      resolveOld(networkResult());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.stateKnown).toBe(true);
    expect(result.current.networkUnavailable).toBe(false);
  });

  it('reconnects while a forced pre-disconnect read is still pending', async () => {
    let resolveBeforeDisconnect;
    runtime.getCurrent.mockResolvedValueOnce(validResult())
      .mockImplementationOnce(() => new Promise((resolve) => { resolveBeforeDisconnect = resolve; }))
      .mockResolvedValueOnce(validResult());
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    act(() => { void result.current.reintentarVerificacion(); });
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(result.current.cajaActual.id).toBe(cachedSession.id);
    expect(result.current.isCloudCashReadOnly).toBe(true);
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(result.current.isCloudCashReadOnly).toBe(false));

    await act(async () => { resolveBeforeDisconnect(networkResult()); });
    expect(result.current.stateKnown).toBe(true);
    expect(result.current.cajaActual.id).toBe(cachedSession.id);
    expect(runtime.getCurrent).toHaveBeenCalledTimes(3);
    expect(runtime.open).not.toHaveBeenCalled();
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('does not send a financial write while state is unknown', async () => {
    runtime.getCurrent.mockResolvedValue(networkResult());
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.networkUnavailable).toBe(true));

    await act(async () => {
      await result.current.registrarMovimiento('entrada', '10', 'test');
      await result.current.abrirCaja({ montoInicial: '10' });
    });

    expect(runtime.movement).not.toHaveBeenCalled();
    expect(runtime.open).not.toHaveBeenCalled();
  });

  it('passes the form attempt key to Caja and does not refresh after an ambiguous receipt', async () => {
    runtime.getCurrent.mockResolvedValue(validResult());
    runtime.movement.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: 'financial:v1:pending-cash-movement'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));
    const readCountBeforeMutation = runtime.getCurrent.mock.calls.length;

    let movementResult;
    await act(async () => {
      movementResult = await result.current.registrarMovimiento('entrada', '10', 'Aporte', {
        idempotencyKey: 'cash_movement_attempt_1'
      });
    });

    expect(runtime.movement).toHaveBeenCalledWith(expect.objectContaining({
      cashSessionId: cachedSession.id,
      type: 'entrada',
      amount: '10',
      concept: 'Aporte',
      idempotencyKey: 'cash_movement_attempt_1'
    }));
    expect(movementResult).toMatchObject({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT'
    });
    expect(runtime.getCurrent).toHaveBeenCalledTimes(readCountBeforeMutation);
  });

  it('preserves a confirmed movement awaiting local recovery without starting a refresh', async () => {
    runtime.getCurrent.mockResolvedValue(validResult());
    runtime.movement.mockResolvedValue({
      success: true,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      financialIntentId: 'financial:v1:confirmed-cash-movement'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));
    const readCountBeforeMutation = runtime.getCurrent.mock.calls.length;

    let movementResult;
    await act(async () => {
      movementResult = await result.current.registrarMovimiento('entrada', '10', 'Aporte', {
        idempotencyKey: 'cash_movement_attempt_2'
      });
    });

    expect(movementResult).toMatchObject({
      success: true,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED'
    });
    expect(runtime.getCurrent).toHaveBeenCalledTimes(readCountBeforeMutation);
  });

  it('keeps confirmed adjustment projection failures locked and exposes their recovery metadata', async () => {
    const sessionWithExpectedCash = {
      ...cachedSession,
      expected_cash_total: '100',
      total_teorico_cloud: '100'
    };
    runtime.getCurrent.mockResolvedValue({
      ...validResult(),
      cashSession: sessionWithExpectedCash,
      cashSessions: [sessionWithExpectedCash]
    });
    runtime.movement.mockResolvedValue({
      success: true,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      financialIntentId: 'financial:v1:confirmed-adjustment'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let adjustment;
    await act(async () => {
      adjustment = await result.current.registrarAjusteCaja('125', 'Conteo físico', {
        idempotencyKey: 'cash_adjustment_attempt_1'
      });
    });

    expect(adjustment).toMatchObject({
      success: true,
      noChange: false,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      financialIntentId: 'financial:v1:confirmed-adjustment',
      tipo: 'ajuste_entrada'
    });
    expect(runtime.getCurrent).toHaveBeenCalledTimes(1);
  });

  it('rejects a Cloud adjustment without expected cash before registering a movement', async () => {
    runtime.getCurrent.mockResolvedValue(validResult());
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let adjustment;
    await act(async () => {
      adjustment = await result.current.registrarAjusteCaja('125', 'Conteo físico', {
        idempotencyKey: 'cash_adjustment_missing_expected'
      });
    });

    expect(adjustment).toMatchObject({
      success: false,
      definitive: true,
      code: 'CASH_EXPECTED_AMOUNT_UNAVAILABLE'
    });
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('rejects Cloud close without expected cash before calling the repository', async () => {
    runtime.getCurrent.mockResolvedValue(validResult());
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.realizarAuditoriaYCerrar('100', '0');
    });

    expect(closeResult).toMatchObject({
      success: false,
      definitive: true,
      code: 'CASH_EXPECTED_AMOUNT_UNAVAILABLE'
    });
    expect(runtime.close).not.toHaveBeenCalled();
  });

  it('rejects a Cloud close when expected cash fields contradict each other', async () => {
    const contradictorySession = {
      ...cachedSession,
      expected_cash_total: '100',
      total_teorico_cloud: '90'
    };
    runtime.getCurrent.mockResolvedValue({
      ...validResult(),
      cashSession: contradictorySession,
      cashSessions: [contradictorySession]
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.realizarAuditoriaYCerrar('100', '0');
    });

    expect(closeResult).toMatchObject({ success: false, code: 'CASH_EXPECTED_AMOUNT_UNAVAILABLE' });
    expect(runtime.close).not.toHaveBeenCalled();
  });

  it('accepts zero expected Cloud cash for a valid close', async () => {
    const zeroSession = {
      ...cachedSession,
      expected_cash_total: '0',
      total_teorico_cloud: '0'
    };
    const zeroResult = {
      ...validResult(),
      cashSession: zeroSession,
      cashSessions: [zeroSession]
    };
    runtime.getCurrent.mockResolvedValue(zeroResult);
    runtime.close.mockResolvedValue({
      success: true,
      cashSession: { ...zeroSession, diferencia: '0' },
      diferencia: '0'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.realizarAuditoriaYCerrar('0', '0');
    });

    expect(closeResult).toMatchObject({
      success: true,
      summary: { teorico: '0', diferencia: '0' }
    });
    expect(runtime.close).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed Cloud close successful when the post-close refresh is unavailable', async () => {
    const sessionWithExpected = {
      ...cachedSession,
      expected_cash_total: '100',
      total_teorico_cloud: '100'
    };
    runtime.getCurrent.mockResolvedValueOnce({
      ...validResult(),
      cashSession: sessionWithExpected,
      cashSessions: [sessionWithExpected]
    }).mockResolvedValueOnce(networkResult());
    runtime.close.mockResolvedValue({
      success: true,
      cashSession: { ...sessionWithExpected, status: 'closed', closing_counted_amount: '100', cash_difference: '0' },
      diferencia: '0'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.realizarAuditoriaYCerrar('100', '0');
    });

    expect(closeResult).toMatchObject({
      success: true,
      cashSessionId: 'cash-known',
      syncPending: true,
      summary: { contado: '100', diferencia: '0' }
    });
    expect(runtime.close).toHaveBeenCalledTimes(1);
    expect(result.current.networkUnavailable).toBe(true);
  });

  it('exports the active turn without converting unknown expected cash to zero', async () => {
    const sessionWithoutExpected = {
      ...cachedSession,
      expected_cash_total: null,
      total_teorico_cloud: null
    };
    runtime.getCurrent.mockResolvedValue({
      ...validResult(),
      cashSession: sessionWithoutExpected,
      cashSessions: [sessionWithoutExpected]
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let report;
    await act(async () => {
      report = await result.current.exportarReporteCajaCSV();
    });
    const csv = await report.blob.text();
    const theoreticalRow = csv.split('\n').find((row) => row.startsWith('"Total Teórico Caja"'));
    const sourceRow = csv.split('\n').find((row) => row.startsWith('"Procedencia del efectivo esperado"'));

    expect(report.success).toBe(true);
    expect(report.filename).toMatch(/^reporte_turno_caja_2026-09-06_[a-z0-9_-]+\.csv$/i);
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(await report.blob.arrayBuffer()).startsWith('\ufeff')).toBe(true);
    expect(theoreticalRow).toContain('"Dato no disponible"');
    expect(theoreticalRow).not.toContain('$0.00');
    expect(sourceRow).toContain('"Agregado Cloud"');
    expect(csv).toContain('"Tipo de reporte","Turno activo"');
  });

  it('keeps a legitimately recorded zero expected Cloud amount as zero in the active-turn export', async () => {
    const zeroSession = {
      ...cachedSession,
      expected_cash_total: '0',
      total_teorico_cloud: '0'
    };
    runtime.getCurrent.mockResolvedValue({
      ...validResult(),
      cashSession: zeroSession,
      cashSessions: [zeroSession]
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let report;
    await act(async () => {
      report = await result.current.exportarReporteCajaCSV();
    });
    const csv = await report.blob.text();
    const theoreticalRow = csv.split('\n').find((row) => row.startsWith('"Total Teórico Caja"'));
    expect(theoreticalRow).toContain('"$0.00"');
  });

  it('preserves valid Local cash close behavior', async () => {
    runtime.mode.cloudEnabled = false;
    const localSession = {
      ...cachedSession,
      cashStationId: 'local:device:a',
      localStationKey: 'local:device:a'
    };
    const localResult = {
      ...validResult(),
      cashSession: localSession,
      cashSessions: [localSession],
      cashStationId: 'local:device:a',
      localStationKey: 'local:device:a',
      mode: { ...runtime.mode }
    };
    runtime.getCurrent.mockResolvedValue(localResult);
    runtime.close.mockResolvedValue({
      success: true,
      cashSession: { ...localSession, diferencia: '0' },
      diferencia: '0'
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.realizarAuditoriaYCerrar('100', '0');
    });

    expect(closeResult).toMatchObject({ success: true, summary: { teorico: '100', diferencia: '0' } });
    expect(runtime.close).toHaveBeenCalledTimes(1);
  });

  it('marks a confirmed movement refresh as pending without treating it as financial projection recovery', async () => {
    runtime.getCurrent.mockResolvedValueOnce(validResult()).mockResolvedValueOnce(networkResult());
    runtime.movement.mockResolvedValue({ success: true, movement: { id: 'movement-confirmed' } });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.stateKnown).toBe(true));

    let movementResult;
    await act(async () => {
      movementResult = await result.current.registrarMovimiento('entrada', '10', 'Aporte', {
        idempotencyKey: 'cash_movement_attempt_refresh_pending'
      });
    });

    expect(movementResult).toMatchObject({
      success: true,
      refreshPending: true,
      refreshErrorCode: 'CASH_NETWORK_UNAVAILABLE'
    });
    expect(movementResult.syncPending).not.toBe(true);
    expect(result.current.networkUnavailable).toBe(true);
    expect(runtime.getCurrent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['another station', { cashStationId: STATION_B }],
    ['another actor', { actorKey: 'admin:other' }]
  ])('keeps a verified-looking session blocked when identity belongs to %s', async (_label, overrides) => {
    runtime.getCurrent.mockResolvedValue({
      ...validResult(),
      cashSession: { ...cachedSession, ...overrides },
      stateKnown: true,
      mode: { ...runtime.mode, stateKnown: true }
    });
    const { result } = renderHook(() => useCaja());
    await waitFor(() => expect(result.current.estadoCaja).toBe('financial_blocked'));

    expect(result.current.isCloudCashReadOnly).toBe(true);
    await act(async () => {
      await result.current.registrarMovimiento('entrada', '10', 'test');
    });
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('does not create a session across repeated recovery loads', async () => {
    runtime.getCurrent.mockResolvedValue(networkResult());
    for (let index = 0; index < 5; index += 1) {
      const view = renderHook(() => useCaja());
      await waitFor(() => expect(view.result.current.networkUnavailable).toBe(true));
      view.unmount();
    }

    expect(runtime.open).not.toHaveBeenCalled();
    expect(runtime.movement).not.toHaveBeenCalled();
  });

  it('returns a confirmed administrative close with syncPending when post-close verification times out', async () => {
    runtime.getCurrent.mockImplementation(() => new Promise(() => {}));
    runtime.adminClose.mockResolvedValue({ success: true, response: { success: true } });
    const { result } = renderHook(() => useCaja());

    await waitFor(() => expect(runtime.getCurrent).toHaveBeenCalledTimes(1));

    let closeResult;
    await act(async () => {
      closeResult = await result.current.cerrarCajaAdministrativamente({
        cashSessionId: 'cash-foreign-staff',
        timeouts: { POST_SYNC_MS: 5 }
      });
    });

    expect(closeResult).toMatchObject({
      success: true,
      syncPending: true,
      syncErrorCode: 'CASH_SYNC_TIMEOUT'
    });
    expect(runtime.adminClose).toHaveBeenCalledOnce();
  });
});

it.each([null, '0'])('preserves Cloud monetary aggregate %s in the actual exported CSV', async (amount) => {
  const session = {
    ...cachedSession, expected_cash_total: '125', total_teorico_cloud: '125',
    monto_inicial: amount, ventas_efectivo: amount, abonos_fiado: amount,
    entradas_efectivo: amount, salidas_efectivo: amount
  };
  runtime.getCurrent.mockResolvedValue({ ...validResult(), cashSession: session, cashSessions: [session], totals: {} });
  const { result } = renderHook(() => useCaja());
  await waitFor(() => expect(result.current.stateKnown).toBe(true));
  let report;
  await act(async () => { report = await result.current.exportarReporteCajaCSV(); });
  const csv = await report.blob.text();
  const rows = csv.split('\n').filter((row) => /^"(Fondo Inicial|Ventas directas en efectivo|Cobros de fiado|Entradas de efectivo \(agregado\)|Salidas)"/.test(row));
  expect(rows).toHaveLength(5);
  for (const row of rows) expect(row).toContain(amount === null ? '"No disponible"' : '"$0.00"');
});

it('rejects late administrative results across runtime generations and detects filtered rows', async () => {
  let finish;
  runtime.getCurrent.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...validResult(), response: { admin_open_sessions: [null] }, adminOpenSessions: [] })
    .mockResolvedValueOnce({ ...resultForSession(null), response: { admin_open_sessions: [] }, adminOpenSessions: [] });
  const view = renderHook(runtimeKey => useCaja({ runtimeKey }), { initialProps: 'tenant-a' });
  view.rerender('tenant-b');
  await flush();
  expect(view.result.current.adminContextCurrent).toBe(true);
  expect(view.result.current.adminCoverage).toBe(false);
  await act(async () => finish({ ...validResult(), response: { admin_open_sessions: [administrativeSession] }, adminOpenSessions: [administrativeSession] }));
  expect(view.result.current.adminCashSessions).toEqual([]);
  await act(async () => view.result.current.sincronizarEstadoCaja({ force: true }));
  expect(view.result.current.adminCoverage).toBe(true);
});

it('does not certify a fallback or expose a row with a foreign license', async () => {
  const foreign = { ...administrativeSession, license_id: 'other' };
  runtime.getCurrent.mockResolvedValueOnce({ ...validResult(), adminOpenSessions: [] })
    .mockResolvedValueOnce({ ...validResult(), response: { admin_open_sessions: [foreign] }, adminOpenSessions: [foreign] })
    .mockResolvedValueOnce({ ...validResult(), cashSession: administrativeSession, cashSessions: [administrativeSession],
      response: { admin_open_sessions: [administrativeSession] }, adminOpenSessions: [administrativeSession] });
  const { result } = renderHook(() => useCaja({ runtimeKey: 'tenant' }));
  await flush();
  expect(result.current.adminCoverage).toBe(false);
  await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
  expect(result.current.adminCashSessions).toEqual([]);
  expect(result.current.adminCoverage).toBe(false);
  await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
  expect(result.current.adminCoverage).toBe(true);
});

it('does not accredit administrative coverage when the query state is unknown', async () => {
  runtime.getCurrent.mockResolvedValueOnce({
    ...validResult(),
    stateKnown: false,
    readOnly: true,
    mode: { ...runtime.mode, stateKnown: false, readOnly: true },
    response: { admin_open_sessions: [administrativeSession] },
    adminOpenSessions: [administrativeSession]
  });

  const { result } = renderHook(() => useCaja({ runtimeKey: 'unknown-coverage' }));
  await waitFor(() => expect(result.current.isLoading).toBe(false));

  expect(result.current.adminCoverage).toBe(false);
  expect(result.current.adminCashSessions).toEqual([administrativeSession]);
});

it('keeps current coverage and the business total when the latest snapshot is split across cajaActual', async () => {
  const ownerId = 'owner-distributed-version';
  const ownerV4a = {
    ...administrativeSession,
    id: ownerId,
    actor_key: 'admin:one',
    server_version: 4,
    expected_cash_total: '100',
    total_teorico_cloud: '100'
  };
  const ownerV4b = { ...ownerV4a, expected_cash_total: '200', total_teorico_cloud: '200' };
  const staff = {
    ...administrativeSession,
    id: 'staff-distributed-version',
    actor_key: 'staff:staff-one',
    actorKey: 'staff:staff-one',
    device_role: 'staff',
    staff_user_id: 'staff-one',
    expected_cash_total: '12',
    total_teorico_cloud: '12'
  };
  const ownerV5 = {
    ...ownerV4a,
    server_version: 5,
    expected_cash_total: '385',
    total_teorico_cloud: '385'
  };
  const rows = [ownerV4a, ownerV4b, staff];
  runtime.getCurrent.mockResolvedValueOnce({
    ...validResult(),
    stateKnown: true,
    cashSession: ownerV5,
    stationOpenCashSession: ownerV5,
    adminOpenSessions: rows,
    response: { admin_open_sessions: rows },
    financialState: { stateKnown: true },
    mode: { ...runtime.mode, stateKnown: true }
  });

  const { result } = renderHook(() => useCaja({ runtimeKey: 'distributed-snapshots' }));
  await waitFor(() => {
    expect(result.current.adminContextCurrent).toBe(true);
    expect(result.current.adminCoverage).toBe(true);
  });

  const summary = buildBusinessCashSummary(result.current.adminCashSessions, result.current.cajaActual);
  expect(summary).toMatchObject({
    openCount: 2,
    expectedCashTotal: '397',
    expectedCashStatus: 'confirmed',
    staffTotal: '12'
  });
});

describe('current-context cash read failures', () => {
  it.each([
    ['rejected read', () => runtime.getCurrent.mockRejectedValueOnce(new Error('falló la primera lectura'))],
    ['rejected result', () => runtime.getCurrent.mockResolvedValueOnce({
      success: false, code: 'CASH_CURRENT_FAILED', message: 'falló la primera lectura'
    })]
  ])('exposes a terminal error after a first %s', async (_label, configureRead) => {
    configureRead();
    const { result } = renderHook(() => useCaja({ runtimeKey: 'first-read-failed' }));

    await waitFor(() => expect(result.current.estadoCaja).toBe('error'));

    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe('falló la primera lectura');
    expect(result.current.cajaActual).toBeNull();
    expect(result.current.adminContextCurrent).toBe(false);
    expect(result.current.adminCoverage).toBe(false);
    expect(result.current.adminCashSessions).toEqual([]);
  });

  it('shows B first-read failure without carrying A state and accepts a later successful retry', async () => {
    const sessionA = { ...cachedSession, id: 'cash-read-a' };
    const sessionB = { ...cachedSession, id: 'cash-read-b' };
    runtime.getCurrent.mockResolvedValueOnce(resultForSession(sessionA))
      .mockRejectedValueOnce(new Error('falló la primera lectura de B'))
      .mockResolvedValueOnce(resultForSession(sessionB));
    const view = renderHook((runtimeKey) => useCaja({ runtimeKey }), { initialProps: 'read-context-a' });

    await waitFor(() => expect(view.result.current.cajaActual?.id).toBe(sessionA.id));
    view.rerender('read-context-b');
    await waitFor(() => expect(view.result.current.estadoCaja).toBe('error'));

    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.error).toBe('falló la primera lectura de B');
    expect(view.result.current.cajaActual).toBeNull();
    expect(view.result.current.adminCashSessions).toEqual([]);
    expect(view.result.current.adminCoverage).toBe(false);
    expect(view.result.current.adminContextCurrent).toBe(false);

    await act(async () => view.result.current.reintentarVerificacion());
    await waitFor(() => {
      expect(view.result.current.cajaActual?.id).toBe(sessionB.id);
      expect(view.result.current.isLoading).toBe(false);
      expect(view.result.current.estadoCaja).toBe('open');
    });
    expect(view.result.current.error).toBeNull();
  });

  it('ignores a late failure from A after B has applied successfully', async () => {
    const pendingA = deferred();
    const sessionB = { ...cachedSession, id: 'cash-read-b-verified' };
    runtime.getCurrent.mockReturnValueOnce(pendingA.promise).mockResolvedValueOnce(resultForSession(sessionB));
    const view = renderHook((runtimeKey) => useCaja({ runtimeKey }), { initialProps: 'read-context-a' });

    view.rerender('read-context-b');
    await waitFor(() => expect(view.result.current.cajaActual?.id).toBe(sessionB.id));
    await act(async () => pendingA.reject(new Error('error perteneciente a A')));

    expect(view.result.current.cajaActual?.id).toBe(sessionB.id);
    expect(view.result.current.estadoCaja).toBe('open');
    expect(view.result.current.error).toBeNull();
    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.adminContextCurrent).toBe(true);
  });

  it('returns to a terminal error when a retry after an applied context fails', async () => {
    const session = { ...cachedSession, id: 'cash-read-retry' };
    runtime.getCurrent.mockResolvedValueOnce(resultForSession(session))
      .mockRejectedValueOnce(new Error('falló el reintento'));
    const { result } = renderHook(() => useCaja({ runtimeKey: 'retry-failed' }));
    await waitFor(() => expect(result.current.cajaActual?.id).toBe(session.id));

    await act(async () => result.current.reintentarVerificacion());

    await waitFor(() => expect(result.current.estadoCaja).toBe('error'));
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe('falló el reintento');
    expect(result.current.isRetrying).toBe(false);
  });
});

it('keeps an unknown-status source row from validating a partial business total', async () => {
  runtime.mode = { ...runtime.mode, licenseDetails: { license_id: 'license-test' } };
  const unknownStaff = {
    ...administrativeSession,
    id: 'staff-unknown-status',
    status: 'unknown',
    actorKey: 'staff:qa',
    actor_key: 'staff:qa',
    deviceRole: 'staff',
    device_role: 'staff',
    staffUserId: 'qa',
    staff_user_id: 'qa',
    expected_cash_total: '12',
    total_teorico_cloud: '12'
  };
  runtime.getCurrent.mockResolvedValueOnce({
    ...validResult(),
    response: { admin_open_sessions: [administrativeSession, unknownStaff] },
    adminOpenSessions: [administrativeSession, unknownStaff]
  });

  const { result } = renderHook(() => useCaja({ runtimeKey: 'partial-business-coverage' }));
  await waitFor(() => expect(result.current.isLoading).toBe(false));

  expect(result.current.adminCoverage).toBe(false);
  expect(result.current.adminCashSessions.map((row) => row.id)).toEqual([administrativeSession.id]);
});

describe('administrative station read consistency', () => {
  const stationSession = (id, version, amount, overrides = {}) => ({
    ...administrativeSession,
    id,
    status: 'open',
    server_version: version,
    expected_cash_total: amount,
    total_teorico_cloud: amount,
    ...overrides
  });

  const stationResult = ({ current, rows, station, status }) => ({
    ...validResult(),
    stateKnown: true,
    cashSession: current,
    cashSessions: current ? [current] : [],
    adminOpenSessions: rows,
    response: { admin_open_sessions: rows },
    cashStationId: STATION_A,
    stationOpenCashSession: station,
    financialStatus: status,
    stationFinancialStatus: status,
    financialState: { status, stateKnown: true },
    mode: { ...runtime.mode, stateKnown: true }
  });

  it('does not treat an empty admin list as empty when the station read identifies an open session', async () => {
    const station = stationSession('station-only', 1, '100');
    runtime.getCurrent.mockResolvedValueOnce(stationResult({
      current: null, rows: [], station, status: 'OWN_SESSION_OPEN'
    }));

    const { result } = renderHook(() => useCaja({ runtimeKey: 'station-only' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.adminCoverage).toBe(false);
    expect(result.current.adminCashSessions).toEqual([]);
  });

  it('withholds a stale total until a later existing read returns a coherent current snapshot', async () => {
    const listedV4 = stationSession('station-versioned', 4, '100');
    const stationV5 = stationSession('station-versioned', 5, '120');
    const currentV5 = stationV5;
    runtime.getCurrent.mockResolvedValueOnce(stationResult({
      current: listedV4, rows: [listedV4], station: stationV5, status: 'OWN_SESSION_OPEN'
    })).mockResolvedValueOnce(stationResult({
      current: currentV5, rows: [listedV4], station: currentV5, status: 'OWN_SESSION_OPEN'
    }));

    const { result } = renderHook(() => useCaja({ runtimeKey: 'station-version-recovery' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.adminCoverage).toBe(false);
    expect(result.current.estadoCaja).toBe('open');
    expect(result.current.cajaActual?.id).toBe(listedV4.id);

    await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
    await waitFor(() => expect(result.current.adminCoverage).toBe(true));
    expect(result.current.estadoCaja).toBe('open');
    expect(result.current.cajaActual).toMatchObject({ id: currentV5.id, expected_cash_total: '120' });
  });

  it('does not certify a listed open session after the current projection reports it closed', async () => {
    const listedV4 = stationSession('station-closed', 4, '100');
    const closedV5 = stationSession('station-closed', 5, '100', { status: 'closed', estado: 'cerrada' });
    runtime.getCurrent.mockResolvedValueOnce(stationResult({
      current: closedV5, rows: [listedV4], station: null, status: 'NO_SESSION'
    }));

    const { result } = renderHook(() => useCaja({ runtimeKey: 'station-closed-projection' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.adminCoverage).toBe(false);
  });

  it('does not infer explicit no-session evidence from a derived operational status', async () => {
    const incomplete = {
      ...resultForSession(null),
      financialStatus: 'NO_SESSION',
      stationOpenCashSession: null,
      response: { admin_open_sessions: [] },
      adminOpenSessions: []
    };
    delete incomplete.stationFinancialStatus;
    runtime.getCurrent.mockResolvedValueOnce(incomplete);

    const { result } = renderHook(() => useCaja({ runtimeKey: 'station-status-missing' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.aperturaPendiente.financialStatus).toBe('NO_SESSION');
    expect(result.current.adminCoverage).toBe(false);
  });

  it('rejects contradictory aliases on the station read even when the operational status is usable', async () => {
    const inconsistent = {
      ...resultForSession(null),
      financialStatus: 'NO_SESSION',
      stationFinancialStatus: 'NO_SESSION',
      stationFinancialStatusConflict: true,
      stationOpenCashSession: null,
      response: { admin_open_sessions: [] },
      adminOpenSessions: []
    };
    runtime.getCurrent.mockResolvedValueOnce(inconsistent);

    const { result } = renderHook(() => useCaja({ runtimeKey: 'station-status-alias-conflict' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.aperturaPendiente.financialStatus).toBe('NO_SESSION');
    expect(result.current.adminCoverage).toBe(false);
  });
});

it.each([
  ['false', { stateKnown: false }],
  ['absent', {}],
  ['null', { stateKnown: null }]
])('requires explicit authoritative stateKnown=true for business coverage when it is %s', async (_label, statePatch) => {
  const owner = { ...administrativeSession, id: `owner-state-${_label}` };
  const staff = {
    ...administrativeSession,
    id: `staff-state-${_label}`,
    actorKey: 'staff:qa', actor_key: 'staff:qa', deviceRole: 'staff', device_role: 'staff',
    staffUserId: 'qa', staff_user_id: 'qa', expected_cash_total: '12', total_teorico_cloud: '12'
  };
  const base = {
    ...validResult(), ...statePatch,
    cashSession: owner,
    stationOpenCashSession: owner,
    response: { admin_open_sessions: [owner, staff] },
    adminOpenSessions: [owner, staff]
  };
  if (!Object.prototype.hasOwnProperty.call(statePatch, 'stateKnown')) delete base.stateKnown;
  runtime.getCurrent.mockResolvedValueOnce(base).mockResolvedValueOnce({
    ...base,
    stateKnown: true,
    mode: { ...runtime.mode, stateKnown: true }
  });
  const { result } = renderHook(() => useCaja({ runtimeKey: `state-known-${_label}` }));

  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.adminCoverage).toBe(false);
  expect(result.current.adminCashSessions.map((row) => row.id)).toEqual([owner.id, staff.id]);

  await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
  expect(result.current.adminCoverage).toBe(true);
  expect(result.current.adminCashSessions.map((row) => row.id)).toEqual([owner.id, staff.id]);
});

it.each([
  ['false', false],
  ['null', null],
  ['absent', undefined]
])('does not certify coverage when associated financialState is %s despite outer stateKnown=true', async (_label, associatedStateKnown) => {
  const financialState = { status: 'BLOCKED' };
  if (associatedStateKnown !== undefined) financialState.stateKnown = associatedStateKnown;
  runtime.getCurrent.mockResolvedValueOnce({
    ...validResult(),
    stateKnown: true,
    stationOpenCashSession: administrativeSession,
    financialState,
    response: { admin_open_sessions: [administrativeSession] },
    adminOpenSessions: [administrativeSession]
  });
  const { result } = renderHook(() => useCaja({ runtimeKey: `financial-state-unknown-${_label}` }));

  await waitFor(() => expect(result.current.isLoading).toBe(false));

  expect(result.current.adminCoverage).toBe(false);
  expect(result.current.adminCashSessions).toEqual([administrativeSession]);
});

describe('useCaja context ownership', () => {
  const bSession = {
    ...cachedSession,
    id: 'cash-context-b',
    expected_cash_total: '220',
    total_teorico_cloud: '220'
  };
  const sessionForModeB = (mode) => ({
    ...bSession,
    actorKey: mode.actor.actorKey,
    actor_key: mode.actor.actorKey,
    license_id: mode.licenseKey
  });

  it.each(['generation', 'actor', 'tenant', 'station'])(
    'keeps B verified after a deferred A read resolves late when the %s changes',
    async (change) => {
      const pendingA = deferred();
      const aMode = { ...runtime.mode, actor: { ...runtime.mode.actor } };
      const aSession = { ...administrativeSession, id: 'cash-context-a' };
      const resultA = resultForSession(aSession, aMode);
      runtime.getCurrent.mockReturnValueOnce(pendingA.promise);
      const runtimeKey = change === 'generation' ? 'generation-a' : 'same-runtime';
      const view = renderHook((key) => useCaja({ runtimeKey: key }), { initialProps: runtimeKey });
      const staleSync = view.result.current.sincronizarEstadoCaja;
      const staleRetry = view.result.current.reintentarVerificacion;

      if (change === 'actor') {
        runtime.mode = { ...runtime.mode, actor: { ...runtime.mode.actor, actorKey: 'admin:b' } };
        runtime.actorRuntime = { ...runtime.actorRuntime, actorId: 'b', actorKey: 'admin:b', sessionId: 'session-admin-b' };
      } else if (change === 'tenant') {
        runtime.mode = { ...runtime.mode, licenseKey: 'license-b' };
        runtime.actorRuntime = {
          ...runtime.actorRuntime,
          tenant: { opaqueId: 'business-b', databaseName: 'business_b', generation: 2 }
        };
      } else if (change === 'station') {
        runtime.actorRuntime = { ...runtime.actorRuntime, deviceRef: 'device-b' };
      } else if (change === 'generation') {
        runtime.actorRuntime = { ...runtime.actorRuntime, generation: 2 };
      }
      const nextKey = change === 'generation' ? 'generation-b' : runtimeKey;
      const currentBSession = {
        ...sessionForModeB(runtime.mode),
        ...(change === 'station' ? { cashStationId: STATION_B, cash_station_id: STATION_B } : {})
      };
      const currentBResult = {
        ...resultForSession(currentBSession, runtime.mode),
        cashStationId: change === 'station' ? STATION_B : STATION_A,
        response: { admin_open_sessions: [{
          ...currentBSession,
          ...(change === 'station' ? { cashStationId: STATION_B, cash_station_id: STATION_B } : {})
        }] },
        adminOpenSessions: [{
          ...currentBSession,
          ...(change === 'station' ? { cashStationId: STATION_B, cash_station_id: STATION_B } : {})
        }]
      };
      runtime.getCurrent.mockResolvedValueOnce(currentBResult);
      view.rerender(nextKey);

      await waitFor(() => {
        expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
        expect(view.result.current.adminContextCurrent).toBe(true);
        expect(view.result.current.isLoading).toBe(false);
      });
      const callsAfterB = runtime.getCurrent.mock.calls.length;
      await act(async () => {
        await staleSync({ force: true });
        await staleRetry();
      });
      expect(runtime.getCurrent).toHaveBeenCalledTimes(callsAfterB);
      runtime.getCurrent.mockResolvedValueOnce(currentBResult);
      await act(async () => view.result.current.sincronizarEstadoCaja({ force: true }));
      expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);

      await act(async () => pendingA.resolve(resultA));
      await flush();
      expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
      expect(view.result.current.adminCashSessions.map((item) => item.id)).toEqual([currentBSession.id]);
      expect(view.result.current.adminCoverage).toBe(true);
      expect(view.result.current.adminContextCurrent).toBe(true);
      expect(view.result.current.estadoCaja).toBe('open');
      expect(view.result.current.isLoading).toBe(false);
      expect(view.result.current.isRetrying).toBe(false);
      expect(view.result.current.error).toBeNull();
      view.unmount();
    }
  );

  it('restarts verification from the actor runtime subscription when no runtimeKey is supplied', async () => {
    const pendingA = deferred();
    runtime.getCurrent.mockReturnValueOnce(pendingA.promise);
    const view = renderHook(() => useCaja());
    const staleSync = view.result.current.sincronizarEstadoCaja;
    const currentBSession = { ...bSession, id: 'cash-context-without-runtime-key' };
    runtime.getCurrent.mockResolvedValueOnce(resultForSession(currentBSession));

    act(() => {
      runtime.actorRuntime = { ...runtime.actorRuntime, generation: 2, sessionId: 'session-admin-two' };
      runtime.actorListeners.forEach((listener) => listener());
    });
    await waitFor(() => {
      expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
      expect(view.result.current.adminContextCurrent).toBe(true);
      expect(view.result.current.isLoading).toBe(false);
    });
    const callsAfterB = runtime.getCurrent.mock.calls.length;

    await act(async () => { await staleSync({ force: true }); });
    expect(runtime.getCurrent).toHaveBeenCalledTimes(callsAfterB);
    await act(async () => pendingA.resolve(resultForSession({ ...bSession, id: 'stale-context-without-runtime-key' })));
    expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
    expect(view.result.current.adminContextCurrent).toBe(true);
    expect(view.result.current.isLoading).toBe(false);
    view.unmount();
  });

  it('discards a late opening success and rejection without syncing or showing A errors', async () => {
    for (const outcome of ['resolve', 'reject']) {
      const pendingOpen = deferred();
      runtime.open.mockReset();
      runtime.mode = {
        cloudEnabled: true,
        online: true,
        readOnly: false,
        stateKnown: false,
        networkUnavailable: false,
        licenseKey: 'license-test',
        actor: { actorKey: 'admin:one', isStaff: false, responsibleName: 'Admin' }
      };
      runtime.open.mockReturnValueOnce(pendingOpen.promise);
      runtime.getCurrent.mockResolvedValueOnce(resultForSession(null));
      const view = renderHook((key) => useCaja({ runtimeKey: key }), { initialProps: 'open-a' });
      await waitFor(() => expect(view.result.current.estadoCaja).toBe('needs_opening'));
      let openPromise;
      await act(async () => { openPromise = view.result.current.abrirCaja({ montoInicial: '0' }); });

      const modeB = {
        ...runtime.mode,
        licenseKey: 'license-b',
        actor: { ...runtime.mode.actor, actorKey: 'admin:b' }
      };
      const currentBSession = sessionForModeB(modeB);
      runtime.mode = modeB;
      runtime.getCurrent.mockResolvedValueOnce(resultForSession(currentBSession, modeB));
      view.rerender('open-b');
      await waitFor(() => {
        expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
        expect(view.result.current.adminContextCurrent).toBe(true);
      });
      const callsAfterB = runtime.getCurrent.mock.calls.length;

      await act(async () => {
        if (outcome === 'resolve') pendingOpen.resolve({ success: true, cashSession: { id: 'cash-open-a' } });
        else pendingOpen.reject(new Error('error de A'));
        await openPromise;
      });
      expect(runtime.getCurrent).toHaveBeenCalledTimes(callsAfterB);
      expect(view.result.current.cajaActual?.id).toBe(currentBSession.id);
      expect(view.result.current.adminContextCurrent).toBe(true);
      expect(view.result.current.isLoading).toBe(false);
      expect(view.result.current.isRetrying).toBe(false);
      expect(runtime.message).not.toHaveBeenCalledWith('error de A', null, { type: 'error' });
      expect(runtime.open).toHaveBeenCalledTimes(1);
      view.unmount();
    }
  });

  it('does not apply a pending read after unmount', async () => {
    const pending = deferred();
    runtime.getCurrent.mockReturnValueOnce(pending.promise);
    const view = renderHook(() => useCaja({ runtimeKey: 'unmount-a' }));
    view.unmount();
    await act(async () => pending.resolve(resultForSession({ ...cachedSession, id: 'late-after-unmount' })));
    expect(runtime.getCurrent).toHaveBeenCalledTimes(1);
  });

it('does not return historical rows or an error from a superseded hook context', async () => {
  const pendingHistory = deferred();
  runtime.getCurrent.mockResolvedValueOnce(validResult()).mockResolvedValueOnce(validResult());
  runtime.readHistory.mockReturnValueOnce(pendingHistory.promise);
  const view = renderHook((runtimeKey) => useCaja({ runtimeKey }), { initialProps: 'history-a' });
  await waitFor(() => expect(view.result.current.stateKnown).toBe(true));

  let historyPromise;
  act(() => { historyPromise = view.result.current.readCashHistory({ includeMovements: true }); });
  view.rerender('history-b');
  await waitFor(() => expect(view.result.current.isLoading).toBe(false));

  let historyResponse;
  await act(async () => {
    pendingHistory.resolve({ success: true, cashSessions: [{ id: 'private-history-a' }] });
    historyResponse = await historyPromise;
  });
  expect(historyResponse).toMatchObject({ success: false, code: 'ACTOR_CONTEXT_STALE', cashSessions: [] });
  expect(historyResponse.cashSessions).toEqual([]);
  expect(view.result.current.cajaActual?.id).toBe(cachedSession.id);
});
});
