import { db, STORES } from '../db/dexie';
import { useAppStore } from '../../store/useAppStore';
import { readActorAccess } from '../auth/actorAccessPolicy';
import { kitchenAuthority, isLocalPreparationOrder } from './kitchenAccess';

const assertLocalAccess = (snapshot) => {
  const state = useAppStore.getState();
  const actor = readActorAccess(state);
  if (!actor.canAccessPermission('orders') || !actor.runtimeSnapshot ||
      (snapshot && (snapshot.generation !== actor.runtimeSnapshot.generation || snapshot.actorKey !== actor.runtimeSnapshot.actorKey)) ||
      kitchenAuthority(state.companyProfile?.business_type, state.licenseDetails) !== 'local') {
    throw new Error('KITCHEN_LOCAL_AUTHORITY_REQUIRED');
  }
  return actor.runtimeSnapshot;
};

export const getLocalKitchenOrdersSince = async (since) => {
  const actor = assertLocalAccess();
  const orders = await db.table(STORES.SALES).where('timestamp').aboveOrEqual(since).toArray();
  assertLocalAccess(actor);
  return orders.filter(isLocalPreparationOrder);
};

export const updateLocalKitchenStatus = async (id, expected, next) => {
  const actor = assertLocalAccess();
  const transitions = { pending: ['ready', 'cancelled'], ready: ['completed', 'cancelled'] };
  if (!transitions[expected]?.includes(next)) throw new Error('KITCHEN_STATUS_INVALID');
  return db.transaction('rw', db.table(STORES.SALES), async () => {
    assertLocalAccess(actor);
    const sale = await db.table(STORES.SALES).get(id);
    if (!sale || !isLocalPreparationOrder(sale) || sale.fulfillmentStatus !== expected) throw new Error('KITCHEN_ORDER_STALE');
    assertLocalAccess(actor);
    await db.table(STORES.SALES).update(id, { fulfillmentStatus: next });
    assertLocalAccess(actor);
  });
};
