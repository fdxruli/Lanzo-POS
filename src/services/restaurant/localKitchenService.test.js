import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sale: null, state: null, actor: null, update: vi.fn(), afterRead: null
}));
vi.mock('../db/dexie', () => {
  const table = {
    get: async () => { const sale = mocks.sale; mocks.afterRead?.(); return sale; },
    update: (...args) => mocks.update(...args),
    where: () => ({ aboveOrEqual: () => ({ toArray: async () => [mocks.sale] }) }),
    toArray: async () => { mocks.afterRead?.(); return [mocks.sale]; }
  };
  return { STORES: { SALES: 'sales' }, db: { table: () => table, transaction: async (_mode, _table, fn) => fn() } };
});
vi.mock('../../store/useAppStore', () => ({ useAppStore: { getState: () => mocks.state } }));
vi.mock('../auth/actorAccessPolicy', () => ({ readActorAccess: () => mocks.actor }));
import { updateLocalKitchenStatus, getLocalKitchenOrdersSince, getKitchenOrdersForReview } from './localKitchenService';

beforeEach(() => {
  mocks.sale = { id: 's1', kitchenOrigin: 'local', fulfillmentStatus: 'pending', total: 25 };
  mocks.state = { companyProfile: { business_type: ['food_service'] }, licenseDetails: { valid: true, plan_code: 'free_trial' } };
  mocks.actor = { canAccessPermission: () => true, runtimeSnapshot: { actorKey: 'admin:1', generation: 1 } };
  mocks.afterRead = null;
  mocks.update.mockReset().mockResolvedValue(1);
});

describe('local kitchen writes', () => {
  it('updates only fulfillmentStatus after checking current persisted origin and status', async () => {
    await updateLocalKitchenStatus('s1', 'pending', 'ready');
    expect(mocks.update).toHaveBeenCalledWith('s1', { fulfillmentStatus: 'ready' });
    expect(await getLocalKitchenOrdersSince('2020-01-01')).toHaveLength(1);
  });
  it('rejects cloud orders and stale states', async () => {
    mocks.sale.restaurantOrderId = 'cloud';
    await expect(updateLocalKitchenStatus('s1', 'pending', 'ready')).rejects.toThrow('KITCHEN_ORDER_STALE');
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects loss of license or actor after reading the order', async () => {
    mocks.afterRead = () => { mocks.state.licenseDetails.valid = false; };
    await expect(updateLocalKitchenStatus('s1', 'pending', 'ready')).rejects.toThrow('KITCHEN_LOCAL_AUTHORITY_REQUIRED');
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects a review response captured under a different actor', async () => {
    mocks.sale = { id: 'uncertain', orderType: 'table', fulfillmentStatus: 'pending' };
    mocks.afterRead = () => { mocks.actor.runtimeSnapshot = { actorKey: 'admin:other', generation: 2 }; };
    await expect(getKitchenOrdersForReview()).rejects.toThrow('KITCHEN_LOCAL_AUTHORITY_REQUIRED');
  });
});
