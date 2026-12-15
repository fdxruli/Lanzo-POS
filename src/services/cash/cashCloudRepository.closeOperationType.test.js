import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  executeFinancialIntent: vi.fn(),
  rpc: vi.fn(),
  auth: vi.fn(),
  invalidateCashCache: vi.fn()
}));

vi.mock('../financial/financialIntentLedger', () => ({
  executeNewFinancialIntent: (...args) => fixtures.executeFinancialIntent(...args)
}));
vi.mock('../supabase', () => ({ supabaseClient: { rpc: fixtures.rpc } }));
vi.mock('../cloud', () => ({
  CLOUD_REQUEST_COOLDOWN: { SHORT: 0, SNAPSHOT: 0 },
  CLOUD_REQUEST_TAGS: { CASH: 'cash' },
  CLOUD_REQUEST_TTL: { SHORT: 0, MEDIUM: 0 },
  buildBaseRpcContextFromArgs: vi.fn(),
  buildRpcRequestKey: vi.fn(),
  cloudRequestManager: { request: ({ fn }) => fn() },
  cloudRequestTags: { license: vi.fn(), rpc: vi.fn() },
  invalidateCloudCacheAfterCashMutation: (...args) => fixtures.invalidateCashCache(...args)
}));
vi.mock('../sync/posSyncClient', () => ({ buildPosSyncAuthContext: fixtures.auth }));
vi.mock('../sync/syncConstants', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    SYNC_LIMITS: { ...actual.SYNC_LIMITS, DEFAULT_PULL_LIMIT: 100, MAX_PULL_LIMIT: 500 }
  };
});

import { cashCloudRepository } from './cashCloudRepository';

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.executeFinancialIntent.mockResolvedValue({
    intentId: 'intent-close',
    response: { success: true }
  });
});

describe('cashCloudRepository verification deadline', () => {
  it('aborts a stalled read and permits a fresh verification', async () => {
    vi.useFakeTimers();
    try {
      fixtures.auth.mockResolvedValue({
        licenseKey: 'license-test', deviceFingerprint: 'device-test', securityToken: 'test-token'
      });
      fixtures.rpc.mockReturnValueOnce({
        abortSignal: (signal) => new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ error: new Error('request aborted') }));
        })
      }).mockReturnValueOnce({
        abortSignal: async () => ({ data: { success: true } })
      });
      const pending = cashCloudRepository.getCurrentCashSession({ licenseKey: 'license-test' });
      const rejected = expect(pending).rejects.toMatchObject({
        code: 'CASH_NETWORK_UNAVAILABLE', rpcName: 'pos_get_current_cash_session'
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      await expect(cashCloudRepository.getCurrentCashSession({ licenseKey: 'license-test', force: true }))
        .resolves.toEqual({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cashCloudRepository close financial operation types', () => {
  it('dispatches a normal owner close as cash.close', async () => {
    const actorHandle = { actorKey: 'admin:owner' };
    await cashCloudRepository.closeCashSession({
      licenseKey: 'license-test',
      cashSessionId: 'cash-owner',
      closing: { counted_amount: '75', next_shift_fund: '25' },
      expectedVersion: 4,
      idempotencyKey: null,
      actorHandle
    });

    expect(fixtures.executeFinancialIntent).toHaveBeenCalledWith({
      operationType: 'cash.close',
      request: {
        counted_amount: '75',
        next_shift_fund: '25',
        cash_session_id: 'cash-owner',
        expected_version: 4
      },
      licenseKey: 'license-test',
      idempotencyKey: null,
      cashSessionId: 'cash-owner',
      actorHandle
    });
  });

  it('dispatches explicit foreign reconciliation as cash.admin_close', async () => {
    const actorHandle = { actorKey: 'admin:reviewer' };
    await cashCloudRepository.adminCloseCashSession({
      licenseKey: 'license-test',
      cashSessionId: 'cash-foreign-staff',
      closingMode: 'admin_audited',
      countedAmount: '75',
      nextShiftFund: '25',
      reasonCode: 'abandoned_session',
      comments: 'Cierre revisado por administración.',
      expectedVersion: 7,
      idempotencyKey: 'cash-admin-close-key',
      targetCashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      actorHandle
    });

    expect(fixtures.executeFinancialIntent).toHaveBeenCalledWith({
      operationType: 'cash.admin_close',
      request: {
        cash_session_id: 'cash-foreign-staff',
        closing_mode: 'admin_audited',
        counted_amount: '75',
        next_shift_fund: '25',
        reason_code: 'abandoned_session',
        comments: 'Cierre revisado por administración.',
        expected_version: 7
      },
      licenseKey: 'license-test',
      idempotencyKey: 'cash-admin-close-key',
      cashSessionId: 'cash-foreign-staff',
      targetCashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      actorHandle
    });
  });

  it('propagates the canonical station resolved before the financial dispatch', async () => {
    fixtures.executeFinancialIntent.mockResolvedValue({
      intentId: 'intent-open',
      intent: { cashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000' },
      response: {
        success: true,
        cash_session: { id: 'cash-a', status: 'open' }
      }
    });

    const result = await cashCloudRepository.openCashSession({
      licenseKey: 'license-test',
      opening: { opening_amount: '100' },
      idempotencyKey: null,
      actorHandle: { actorKey: 'admin:owner' }
    });

    expect(result).toMatchObject({
      financialIntentId: 'intent-open',
      resolvedCashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      cash_session: { id: 'cash-a' }
    });
  });

  it('rechecks the captured actor after asynchronous auth preparation before legacy adoption RPC', async () => {
    let releaseAuth;
    fixtures.auth.mockReturnValueOnce(new Promise((resolve) => { releaseAuth = resolve; }));
    let current = true;
    const actorHandle = {
      assertCurrent: vi.fn(() => {
        if (!current) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
      })
    };
    const pending = cashCloudRepository.adoptLegacyCashSession({
      licenseKey: 'license-test', cashSessionId: 'legacy-cash', expectedVersion: 4,
      idempotencyKey: 'legacy-adoption-key', actorHandle
    });

    current = false;
    releaseAuth({ licenseKey: 'license-test', deviceFingerprint: 'device-test', securityToken: 'test-token' });
    await expect(pending).rejects.toMatchObject({
      code: 'ACTOR_CONTEXT_STALE', operationSent: false, remoteOutcome: 'not_dispatched',
      cashSessionId: 'legacy-cash', expectedVersion: 4, idempotencyKey: 'legacy-adoption-key'
    });
    expect(fixtures.rpc).not.toHaveBeenCalled();
  });

  it('runs the final guard after auth preparation and immediately before dispatch', async () => {
    fixtures.auth.mockResolvedValueOnce({
      licenseKey: 'license-test', deviceFingerprint: 'device-test', securityToken: 'test-token'
    });
    fixtures.rpc.mockResolvedValueOnce({ data: { success: true, cash_session: { id: 'legacy-cash' } } });
    const actorHandle = { assertCurrent: vi.fn() };
    const beforeFinancialDispatch = vi.fn(async () => {});

    const response = await cashCloudRepository.adoptLegacyCashSession({
      licenseKey: 'license-test', cashSessionId: 'legacy-cash', expectedVersion: 4,
      idempotencyKey: 'legacy-adoption-key', actorHandle, beforeFinancialDispatch
    });

    expect(response).toMatchObject({ success: true, cash_session: { id: 'legacy-cash' } });
    expect(actorHandle.assertCurrent).toHaveBeenCalledWith('cash_register');
    expect(beforeFinancialDispatch).toHaveBeenCalledOnce();
    expect(fixtures.rpc).toHaveBeenCalledOnce();
    expect(fixtures.rpc).toHaveBeenCalledWith('pos_admin_adopt_legacy_cash_session', expect.objectContaining({
      p_license_key: 'license-test', p_cash_session_id: 'legacy-cash',
      p_expected_version: 4, p_idempotency_key: 'legacy-adoption-key'
    }));
  });

  it('does not send adoption when the asynchronous financial boundary guard rejects', async () => {
    fixtures.auth.mockResolvedValueOnce({
      licenseKey: 'license-test', deviceFingerprint: 'device-test', securityToken: 'test-token'
    });
    const actorHandle = { assertCurrent: vi.fn() };
    const beforeFinancialDispatch = vi.fn(async () => {
      throw Object.assign(new Error('CASH_STATION_CONTEXT_STALE'), { code: 'CASH_STATION_CONTEXT_STALE' });
    });

    await expect(cashCloudRepository.adoptLegacyCashSession({
      licenseKey: 'license-test', cashSessionId: 'legacy-cash', idempotencyKey: 'legacy-adoption-key',
      actorHandle, beforeFinancialDispatch
    })).rejects.toMatchObject({
      code: 'CASH_STATION_CONTEXT_STALE', operationSent: false, remoteOutcome: 'not_dispatched'
    });
    expect(beforeFinancialDispatch).toHaveBeenCalledOnce();
    expect(fixtures.rpc).not.toHaveBeenCalled();
  });

  it.each([
    [Object.assign(new Error('CASH_SESSION_NOT_LEGACY_ADMIN'), { status: 400, code: 'P0001' }), 'rejected'],
    [Object.assign(new Error('Gateway timeout'), { status: 502 }), 'uncertain'],
    [Object.assign(new TypeError('Failed to fetch'), { code: 'ERR_NETWORK' }), 'uncertain']
  ])('does not turn a transport failure into a definitive remote rejection (%s)', async (error, remoteOutcome) => {
    fixtures.auth.mockResolvedValue({
      licenseKey: 'license-test', deviceFingerprint: 'device-test', securityToken: 'test-token'
    });
    const actorHandle = { assertCurrent: vi.fn() };
    const beforeFinancialDispatch = vi.fn(async () => {});
    fixtures.rpc.mockResolvedValueOnce({ data: null, error });

    await expect(cashCloudRepository.adoptLegacyCashSession({
      licenseKey: 'license-test', cashSessionId: 'legacy-cash', expectedVersion: 4,
      idempotencyKey: 'legacy-adoption-key', actorHandle, beforeFinancialDispatch
    })).rejects.toMatchObject({
      operationSent: true,
      remoteOutcome,
      idempotencyKey: 'legacy-adoption-key'
    });
    expect(beforeFinancialDispatch).toHaveBeenCalledOnce();
    expect(fixtures.rpc).toHaveBeenCalledWith('pos_admin_adopt_legacy_cash_session', expect.objectContaining({
      p_idempotency_key: 'legacy-adoption-key'
    }));
  });
});
