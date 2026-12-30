// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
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
    adoptLegacyCashSession: vi.fn(),
    listCashSessionsForAudit: vi.fn(),
    getCashSessionDetailForAudit: vi.fn()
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
  cashSession: cachedSession,
  cashSessions: [cachedSession],
  movements: [],
  totals: { ventasContado: '0', abonosFiado: '0' },
  cashStationId: STATION_A,
  actor: runtime.mode.actor,
  mode: { ...runtime.mode, stateKnown: true }
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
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
    .mockResolvedValueOnce({ ...validResult(), cashSession: null, response: { admin_open_sessions: [] }, adminOpenSessions: [] });
  const view = renderHook(runtimeKey => useCaja({ runtimeKey }), { initialProps: 'tenant-a' });
  view.rerender('tenant-b');
  await flush();
  expect(view.result.current.adminContextCurrent).toBe(true);
  expect(view.result.current.adminCoverage).toBe(false);
  await act(async () => finish({ ...validResult(), response: { admin_open_sessions: [cachedSession] }, adminOpenSessions: [cachedSession] }));
  expect(view.result.current.adminCashSessions).toEqual([]);
  await act(async () => view.result.current.sincronizarEstadoCaja({ force: true }));
  expect(view.result.current.adminCoverage).toBe(true);
});

it('does not certify a fallback or expose a row with a foreign license', async () => {
  const foreign = { ...cachedSession, license_id: 'other' };
  runtime.getCurrent.mockResolvedValueOnce({ ...validResult(), adminOpenSessions: [] })
    .mockResolvedValueOnce({ ...validResult(), response: { admin_open_sessions: [foreign] }, adminOpenSessions: [foreign] })
    .mockResolvedValueOnce({ ...validResult(), response: { admin_open_sessions: [cachedSession] }, adminOpenSessions: [cachedSession] });
  const { result } = renderHook(() => useCaja({ runtimeKey: 'tenant' }));
  await flush();
  expect(result.current.adminCoverage).toBe(false);
  await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
  expect(result.current.adminCashSessions).toEqual([]);
  expect(result.current.adminCoverage).toBe(false);
  await act(async () => result.current.sincronizarEstadoCaja({ force: true }));
  expect(result.current.adminCoverage).toBe(true);
});
