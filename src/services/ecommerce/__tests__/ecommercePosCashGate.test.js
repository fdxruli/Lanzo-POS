import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mode: null,
  current: null,
  canUseCashRegister: vi.fn()
}));

vi.mock('../../cash/cashRepository', () => ({
  cashRepository: {
    getMode: () => mocks.mode,
    getCurrentCashSession: vi.fn(async () => mocks.current)
  }
}));

vi.mock('../../cash/cashPermissions', () => ({
  canUseCashRegister: () => mocks.canUseCashRegister()
}));

vi.mock('../../cash/cashFinancialGate', () => ({
  CASH_FINANCIAL_CODES: {
    SESSION_REQUIRED: 'CASH_SESSION_REQUIRED',
    STATION_MISMATCH: 'CASH_SESSION_STATION_MISMATCH',
    HANDOFF_REQUIRED: 'CASH_HANDOFF_REQUIRED',
    HANDOFF_REQUIRES_ONLINE: 'CASH_HANDOFF_REQUIRES_ONLINE',
    NETWORK_UNAVAILABLE: 'CASH_NETWORK_UNAVAILABLE'
  },
  CASH_FINANCIAL_STATUS: {
    NO_SESSION: 'NO_SESSION',
    BLOCKED: 'BLOCKED',
    HANDOFF_REQUIRED: 'HANDOFF_REQUIRED'
  },
  assertCashFinancialWriteAccess: ({ state, actorKey, cashStationId, localStationKey }) => {
    if (state?.status === 'NO_SESSION') throw Object.assign(new Error('session required'), { code: 'CASH_SESSION_REQUIRED' });
    const session = state?.cashSession;
    if (!session || (session.estado !== 'abierta' && session.status !== 'open')) {
      throw Object.assign(new Error('session required'), { code: 'CASH_SESSION_REQUIRED' });
    }
    if (session.actorKey && session.actorKey !== actorKey) {
      throw Object.assign(new Error('actor mismatch'), { code: 'CASH_HANDOFF_REQUIRED' });
    }
    if (cashStationId && session.cashStationId !== cashStationId) {
      throw Object.assign(new Error('station mismatch'), { code: 'CASH_SESSION_STATION_MISMATCH' });
    }
    if (localStationKey && session.localStationKey !== localStationKey) {
      throw Object.assign(new Error('station mismatch'), { code: 'CASH_SESSION_STATION_MISMATCH' });
    }
    return session;
  }
}));

vi.mock('../../cash/cashStation', () => ({
  areCashStationsEquivalent: (left, right) => Boolean(left && right && left === right),
  isCanonicalCashStation: (value) => String(value || '').startsWith('cash_station_'),
  isLocalStationKey: (value) => String(value || '').startsWith('local:device:')
}));

vi.mock('../../auth/financialDataAuthority', () => ({
  FINANCIAL_DATA_AUTHORITY: { LOCAL: 'local', CLOUD: 'cloud', UNAVAILABLE: 'unavailable' },
  isSameFinancialAuthorityScope: (left, right) => left?.id === right?.id
}));

import { ECOMMERCE_POS_CASH_REQUIRED, verifyEcommercePosPreparationCash } from '../ecommercePosCashGate';

const localStationKey = 'local:device:terminal-1';
const makeMode = (patch = {}) => ({
  authority: 'local',
  cloudEnabled: false,
  online: true,
  licenseKey: 'business-1',
  actor: { actorKey: 'staff:operator-1' },
  authoritySnapshot: { id: 'authority-1' },
  ...patch
});

const makeResult = (patch = {}) => ({
  success: true,
  authority: 'local',
  stateKnown: true,
  readOnly: false,
  localStationKey,
  financialStatus: 'NO_SESSION',
  financialState: { status: 'NO_SESSION', stateKnown: true, dataAuthority: 'local', cashSession: null },
  cashSession: null,
  ...patch
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mode = makeMode();
  mocks.current = makeResult();
  mocks.canUseCashRegister.mockReturnValue(true);
});

describe('verifyEcommercePosPreparationCash', () => {
  it('returns closed only after a known Local read for this terminal', async () => {
    const result = await verifyEcommercePosPreparationCash();

    expect(result).toMatchObject({ status: 'closed', code: ECOMMERCE_POS_CASH_REQUIRED, context: {
      licenseKey: 'business-1', actorKey: 'staff:operator-1', authority: 'local', localStationKey
    } });
  });

  it('accepts an open shift only for the current operator and station', async () => {
    const session = { id: 'cash-1', estado: 'abierta', actorKey: 'staff:operator-1', localStationKey };
    mocks.current = makeResult({
      financialStatus: 'READY',
      cashSession: session,
      financialState: { status: 'READY', stateKnown: true, dataAuthority: 'local', cashSession: session }
    });

    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({ status: 'open', cashSession: session });
  });

  it('uses the authenticated Cloud station and actor as the Caja authority', async () => {
    const cashStationId = 'cash_station_11111111-1111-4111-8111-111111111111';
    mocks.mode = makeMode({
      authority: 'cloud',
      cloudEnabled: true,
      authoritySnapshot: { id: 'cloud-authority-1' }
    });
    const session = {
      id: 'cloud-cash-1', status: 'open', actorKey: 'staff:operator-1', cashStationId
    };
    mocks.current = makeResult({
      authority: 'cloud',
      localStationKey: null,
      cashStationId,
      financialStatus: 'READY',
      cashSession: session,
      financialState: { status: 'READY', stateKnown: true, dataAuthority: 'cloud', cashSession: session }
    });

    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({
      status: 'open', context: { authority: 'cloud', cashStationId }, cashSession: session
    });

    mocks.current = makeResult({
      authority: 'cloud',
      localStationKey: null,
      cashStationId,
      financialStatus: 'NO_SESSION',
      financialState: { status: 'NO_SESSION', stateKnown: true, dataAuthority: 'cloud', cashSession: null }
    });
    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({
      status: 'closed', code: ECOMMERCE_POS_CASH_REQUIRED, context: { authority: 'cloud', cashStationId }
    });
  });

  it('does not offer opening when a shift is open for another operator or terminal', async () => {
    mocks.current = makeResult({
      stationOpenCashSession: {
        id: 'cash-other', status: 'open', actorKey: 'staff:operator-2', localStationKey
      }
    });
    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({
      status: 'blocked', code: 'CASH_SESSION_ACTOR_MISMATCH'
    });

    mocks.current = makeResult({
      stationOpenCashSession: {
        id: 'cash-other-terminal', status: 'open', actorKey: 'staff:operator-2',
        localStationKey: 'local:device:terminal-2'
      }
    });
    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({
      status: 'blocked', code: 'CASH_SESSION_STATION_MISMATCH'
    });
  });

  it('does not turn unknown state, missing permission or a changed context into a closed Caja', async () => {
    mocks.current = makeResult({ stateKnown: false, readOnly: true });
    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({ status: 'blocked' });
    expect((await verifyEcommercePosPreparationCash()).code).not.toBe(ECOMMERCE_POS_CASH_REQUIRED);

    mocks.canUseCashRegister.mockReturnValue(false);
    await expect(verifyEcommercePosPreparationCash()).resolves.toMatchObject({
      status: 'blocked', code: 'CASH_PERMISSION_REQUIRED', message: 'No tienes permiso para abrir Caja.'
    });

    mocks.canUseCashRegister.mockReturnValue(true);
    const expectedContext = {
      licenseKey: 'business-1', actorKey: 'staff:operator-1', authority: 'local',
      authoritySnapshot: { id: 'authority-1' }, localStationKey
    };
    mocks.current = makeResult({ localStationKey: 'local:device:terminal-2' });
    await expect(verifyEcommercePosPreparationCash({ expectedContext })).resolves.toMatchObject({
      status: 'blocked', code: 'CASH_CONTEXT_CHANGED'
    });
  });
});
