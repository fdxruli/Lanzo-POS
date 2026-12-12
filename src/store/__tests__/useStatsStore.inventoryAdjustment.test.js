// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ saveData: vi.fn() }));

vi.mock('../../services/db/index', () => ({
  STORES: { STATS: 'stats' },
  loadData: vi.fn(), saveData: mocks.saveData, deleteData: vi.fn(), initDB: vi.fn()
}));
vi.mock('../../services/tenant/localTenantPolicy', async (importOriginal) => ({
  ...await importOriginal(),
  canAccessTenantOwnedRuntimeCache: () => true,
  localTenantAccessController: { ...(await importOriginal()).localTenantAccessController, subscribe: vi.fn(() => () => {}) }
}));

import { useStatsStore } from '../useStatsStore';
import { STORES } from '../../services/db/index';

beforeEach(() => {
  mocks.saveData.mockReset().mockResolvedValue({ success: true });
  useStatsStore.setState({ stats: { inventoryValue: 100 } });
});

describe('inventory value adjustment result', () => {
  it('reports a real persistence failure without changing the cached value', async () => {
    mocks.saveData.mockRejectedValueOnce(new Error('write failed'));
    const result = await useStatsStore.getState().adjustInventoryValue(12, { reportResult: true });
    expect(result).toEqual({ status: 'failed' });
    expect(mocks.saveData).toHaveBeenCalledOnce();
    expect(useStatsStore.getState().stats.inventoryValue).toBe(100);
  });

  it.each([null, undefined, { success: false }])('does not report an unconfirmed write as applied: %s', async (response) => {
    mocks.saveData.mockResolvedValueOnce(response);
    expect(await useStatsStore.getState().adjustInventoryValue(12, { reportResult: true }))
      .toEqual({ status: 'failed' });
    expect(useStatsStore.getState().stats.inventoryValue).toBe(100);
  });

  it('reports an applied adjustment after persisting the existing monetary calculation', async () => {
    expect(await useStatsStore.getState().adjustInventoryValue(12.35, { reportResult: true })).toEqual({ status: 'applied' });
    expect(mocks.saveData).toHaveBeenCalledWith(STORES.STATS, { id: 'inventory_summary', value: 112.35 });
    expect(useStatsStore.getState().stats.inventoryValue).toBe(112.35);
  });

  it('distinguishes an unknown base and a zero delta without writing', async () => {
    useStatsStore.setState({ stats: { inventoryValue: null } });
    expect(await useStatsStore.getState().adjustInventoryValue(10, { reportResult: true }))
      .toEqual({ status: 'skipped', reason: 'unknown_base' });
    expect(await useStatsStore.getState().adjustInventoryValue(0, { reportResult: true }))
      .toEqual({ status: 'skipped', reason: 'zero_delta' });
    expect(mocks.saveData).not.toHaveBeenCalled();
  });

  it('preserves undefined returns and swallowed errors for existing consumers', async () => {
    expect(await useStatsStore.getState().adjustInventoryValue(1)).toBeUndefined();
    mocks.saveData.mockRejectedValueOnce(new Error('write failed'));
    expect(await useStatsStore.getState().adjustInventoryValue(1)).toBeUndefined();
    useStatsStore.setState({ stats: { inventoryValue: null } });
    expect(await useStatsStore.getState().adjustInventoryValue(1)).toBeUndefined();
    expect(await useStatsStore.getState().adjustInventoryValue(0)).toBeUndefined();
  });
});
