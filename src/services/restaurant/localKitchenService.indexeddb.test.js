import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ db: null, state: null, actor: null, changeAfterUpdate: false }));
vi.mock('../db/dexie', () => ({ STORES: { SALES: 'sales' }, db: {
  table: name => fixture.db.table(name),
  transaction: (...args) => fixture.db.transaction(...args)
} }));
vi.mock('../../store/useAppStore', () => ({ useAppStore: { getState: () => fixture.state } }));
vi.mock('../auth/actorAccessPolicy', () => ({ readActorAccess: () => fixture.actor }));
import { getKitchenOrdersForReview, updateLocalKitchenStatus } from './localKitchenService';

beforeEach(async () => {
  fixture.db = new Dexie('kitchen-test-' + crypto.randomUUID());
  fixture.db.version(1).stores({ sales: 'id,timestamp' });
  await fixture.db.open();
  fixture.state = { companyProfile: { business_type: ['food_service'] }, licenseDetails: { valid: true, plan_code: 'free_trial' } };
  fixture.actor = { canAccessPermission: () => true, runtimeSnapshot: { actorKey: 'admin:a', generation: 1 } };
});
afterEach(async () => { fixture.db.close(); await fixture.db.delete(); });

describe('kitchen Dexie transactions', () => {
  it('only changes the state and keeps current financial data', async () => {
    // Legacy explicit Free still requires the same authorized actor.
    fixture.state.licenseDetails.plan_code = 'free';
    await fixture.db.table('sales').put({ id: 'l', kitchenOrigin: 'local', fulfillmentStatus: 'open', total: 50, payments: [{ amount: 50 }] });
    await updateLocalKitchenStatus('l', 'open', 'ready');
    expect(await fixture.db.table('sales').get('l')).toMatchObject({ fulfillmentStatus: 'ready', total: 50, payments: [{ amount: 50 }] });
  });
  it('rejects an unprivileged actor even with a valid Free license', async () => {
    fixture.actor = { canAccessPermission: () => false, runtimeSnapshot: { actorKey: 'staff:x', generation: 1 } };
    await expect(getKitchenOrdersForReview()).rejects.toThrow('KITCHEN_LOCAL_AUTHORITY_REQUIRED');
  });
  it('aborts an update when context changes before commit', async () => {
    const table = fixture.db.table('sales');
    await table.put({ id: 'l', kitchenOrigin: 'local', fulfillmentStatus: 'pending', total: 60 });
    const update = table.update.bind(table);
    vi.spyOn(table, 'update').mockImplementation(async (...args) => {
      const result = await update(...args);
      fixture.state = { ...fixture.state, licenseDetails: { valid: true, plan_code: 'pro_monthly' } };
      return result;
    });
    await expect(updateLocalKitchenStatus('l', 'pending', 'ready')).rejects.toThrow();
    expect(await table.get('l')).toMatchObject({ fulfillmentStatus: 'pending', total: 60 });
  });
  it('only exposes ambiguous kitchen records for protected review', async () => {
    await fixture.db.table('sales').bulkPut([
      { id: 'review', orderType: 'table', fulfillmentStatus: 'pending' },
      { id: 'ordinary', fulfillmentStatus: 'pending' },
      { id: 'uncertain', kitchenDispatch: { authority: 'cloud', state: 'intent' }, fulfillmentStatus: 'pending' },
      { id: 'counter', timestamp: '2026-10-01T14:20:00Z', salesChannel: 'local', status: 'closed', fulfillmentStatus: 'pending',
        items: [{ id: 'dish', name: 'Sopa', quantity: 1, price: 35 }], total: '35', subtotal: '35',
        paymentMethod: 'efectivo', postEffectsCompleted: true, syncStatus: 'PENDING' },
      { id: 'ordinary-sale', timestamp: '2026-10-01T15:20:00Z', salesChannel: 'local', status: 'closed', fulfillmentStatus: 'completed',
        items: [{ id: 'bread', quantity: 1, price: 35 }], total: '35', paymentMethod: 'efectivo', postEffectsCompleted: true },
      { id: 'cloud', restaurantOrderId: 'remote', fulfillmentStatus: 'pending' },
      { id: 'local', kitchenOrigin: 'local', fulfillmentStatus: 'pending' }
    ]);
    expect((await getKitchenOrdersForReview()).map(x => x.id).sort()).toEqual(['counter', 'review', 'uncertain']);
    await expect(updateLocalKitchenStatus('counter', 'pending', 'ready')).rejects.toThrow();
    await expect(updateLocalKitchenStatus('review', 'pending', 'ready')).rejects.toThrow();
    await expect(updateLocalKitchenStatus('cloud', 'pending', 'ready')).rejects.toThrow();
  });
});
