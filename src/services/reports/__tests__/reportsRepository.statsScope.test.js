import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  request: vi.fn(),
  auth: vi.fn(),
  snapshot: vi.fn(),
  save: vi.fn(),
  local: vi.fn(),
  license: null
}));

vi.mock('../../supabase', () => ({ supabaseClient: { rpc: mocks.rpc } }));
vi.mock('../../sync/posSyncClient', () => ({ buildPosSyncAuthContext: mocks.auth }));
vi.mock('../../cloud', async () => ({
  ...await import('../../cloud/cloudRequestKeys'),
  ...await import('../../cloud/cloudRequestConstants'),
  cloudRequestManager: { request: mocks.request }
}));
vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: mocks.license }) }
}));
vi.mock('../reportsCacheService', () => ({
  reportsCacheService: { getSnapshot: mocks.snapshot, saveSnapshot: mocks.save }
}));
vi.mock('../reportsLocalRepository', () => ({
  reportsLocalRepository: { getOverviewReport: mocks.local }
}));

import { reportsRepository } from '../reportsRepository';
import { reportsCloudRepository } from '../reportsCloudRepository';

const range = { dateFrom: '2026-12-02T06:00:00.000Z', dateTo: '2026-12-09T06:00:00.000Z' };
const license = {
  license_key: 'test-license',
  features: {
    cloud_pos_sync: true, cloud_reports_sync: true, cloud_sales_sync_base: true,
    cloud_cash_sync: true, cloud_sales_cashier: true, cloud_sales_reports_final: true
  }
};
const scoped = { cacheContextKey: 'test-license:actor-a:session-a', strictOfficial: true };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.license = license;
  mocks.auth.mockImplementation(async ({ licenseKey }) => ({
    licenseKey, deviceFingerprint: 'device-a', securityToken: 'test-device-token', staffSessionToken: 'test-actor-token'
  }));
  mocks.request.mockImplementation(async ({ fn }) => fn());
  mocks.rpc.mockImplementation(async (_name, params) => ({
    data: { success: true, scope: params.p_scope, date_range: { date_from: params.p_date_from, date_to: params.p_date_to },
      source: { mode: 'cloud_final', final: true, stale: false }, overview: { net_sales_total: 0 }, rows: [] },
    error: null
  }));
});

describe('scoped official statistics repository', () => {
  it('propagates license scope, period and client to both RPCs without passing client cache keys to SQL', async () => {
    const filters = { ...range, scope: 'license', customerId: 'customer-a' };
    await reportsRepository.getOverviewReport(filters, scoped);
    await reportsRepository.getSalesFinalHistory({ ...filters, limit: 50 }, scoped);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    for (const [name, args] of mocks.rpc.mock.calls) {
      expect(['pos_get_sales_final_overview', 'pos_get_sales_final_history_v2']).toContain(name);
      expect(args).toMatchObject({
        p_scope: 'license', p_date_from: range.dateFrom, p_date_to: range.dateTo, p_customer_id: 'customer-a'
      });
      expect(args).not.toHaveProperty('requestContextKey');
      expect(args).not.toHaveProperty('cacheContextKey');
    }
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('requests the Cloud aggregate with adjacent ranges, preserves actor context, and never reads a cache', async () => {
    const previousRange = { previousDateFrom: '2026-11-24T06:00:00.000Z', previousDateTo: range.dateFrom };
    await reportsRepository.getSalesFinalBusinessInsights({ ...range, ...previousRange, scope: 'mine' }, scoped);
    expect(mocks.rpc).toHaveBeenCalledWith('pos_get_sales_final_business_insights', expect.objectContaining({
      p_scope: 'mine', p_date_from: range.dateFrom, p_date_to: range.dateTo,
      p_previous_date_from: previousRange.previousDateFrom,
      p_previous_date_to: previousRange.previousDateTo
    }));
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it.each(['getSalesFinalOverview', 'getSalesFinalHistory'])('partitions %s request cache by business, session, scope, range and customer', async (method) => {
    const filters = { ...range, licenseKey: 'test-license', scope: 'license', requestContextKey: scoped.cacheContextKey };
    const variants = [
      filters,
      { ...filters, licenseKey: 'other-license' },
      { ...filters, requestContextKey: 'test-license:actor-a:session-b' },
      { ...filters, scope: 'mine' },
      { ...filters, dateFrom: '2026-11-24T06:00:00.000Z' },
      { ...filters, customerId: 'customer-a' }
    ];
    for (const variant of variants) await reportsCloudRepository[method](variant);
    const keys = mocks.request.mock.calls.map(([request]) => request.key);
    expect(new Set(keys).size).toBe(variants.length);
    expect(keys.every((key) => !key.includes(scoped.cacheContextKey))).toBe(true);
  });

  it.each(['getOverviewReport', 'getSalesFinalHistory', 'getSalesFinalBusinessInsights'])('rejects errors for %s without local fallback or a persisted snapshot', async (method) => {
    mocks.rpc.mockResolvedValue({ data: null, error: new Error('CLOUD_READ_FAILED') });
    mocks.snapshot.mockResolvedValue({ payload: { success: true, overview: { net_sales_total: 999 } } });
    await expect(reportsRepository[method]({ ...range, scope: 'license' }, scoped)).rejects.toThrow('CLOUD_READ_FAILED');
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.local).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    await expect(reportsRepository[method]({ ...range, scope: 'license' }, { strictOfficial: true }))
      .rejects.toThrow('REPORT_OFFICIAL_CONTEXT_REQUIRED');
  });

  it('passes selective cached-response eviction to the request manager without forcing or changing SQL arguments', async () => {
    await reportsRepository.getSalesFinalHistory({ ...range, scope: 'license', customerId: 'customer-a' }, { ...scoped, discardCachedResponse: true });
    expect(mocks.request.mock.calls[0][0]).toMatchObject({ discardCachedResponse: true, force: false });
    expect(mocks.rpc.mock.calls[0][1]).not.toHaveProperty('discardCachedResponse');
  });

  it('retains a rate-limit code from an explicitly unsuccessful RPC response', async () => {
    mocks.rpc.mockResolvedValue({ data: { success: false, code: 'REPORT_RATE_LIMITED' }, error: null });
    await expect(reportsRepository.getSalesFinalHistory({ ...range, scope: 'license' }, scoped)).rejects.toThrow('REPORT_RATE_LIMITED');
    expect(mocks.local).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });

  it('preserves Local overview behavior outside strict Cloud statistics', async () => {
    mocks.license = { license_key: 'local-license', features: {} };
    mocks.local.mockResolvedValue({ success: true, overview: { net_sales_total: 24 } });
    const result = await reportsRepository.getOverviewReport({ scope: 'mine' });
    expect(result.overview.net_sales_total).toBe(24);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
