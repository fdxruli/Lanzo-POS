import { db, STORES } from '../db/dexie';
import { useAppStore } from '../../store/useAppStore';
import { readActorAccess } from '../auth/actorAccessPolicy';
import { hasKitchenContext, kitchenAuthority, kitchenContextKey, classifyKitchenOrder } from './kitchenAccess';

const assertAccess = (snapshot, local = false) => {
  const state = useAppStore.getState();
  const actor = readActorAccess(state);
  const contextKey = kitchenContextKey(state);
  if ((!actor.canAccessPermission('orders') || !actor.runtimeSnapshot) ||
      !hasKitchenContext(state.companyProfile?.business_type, state.licenseDetails) ||
      (local && kitchenAuthority(state.companyProfile?.business_type, state.licenseDetails) !== 'local') ||
      (snapshot && (snapshot.contextKey !== contextKey || snapshot.generation !== actor.runtimeSnapshot.generation || snapshot.actorKey !== actor.runtimeSnapshot.actorKey))) {
    throw new Error('KITCHEN_LOCAL_AUTHORITY_REQUIRED');
  }
  return { ...actor.runtimeSnapshot, contextKey };
};

export const getLocalKitchenOrdersSince = async (since) => {
  const actor = assertAccess(null, true);
  const orders = await db.table(STORES.SALES).where('timestamp').aboveOrEqual(since).toArray();
  assertAccess(actor, true);
  return orders.filter(sale => classifyKitchenOrder(sale) === 'local');
};

export const getKitchenOrdersForReview = async () => {
  const actor = assertAccess();
  const orders = await db.table(STORES.SALES).toArray();
  assertAccess(actor);
  return orders.filter(sale => classifyKitchenOrder(sale) === 'review');
};

export const updateLocalKitchenStatus = async (id, expected, next) => {
  const actor = assertAccess(null, true);
  const transitions = { open: ['ready', 'cancelled'], pending: ['ready', 'cancelled'], ready: ['completed', 'cancelled'] };
  if (!transitions[expected]?.includes(next)) throw new Error('KITCHEN_STATUS_INVALID');
  return db.transaction('rw', db.table(STORES.SALES), async () => {
    assertAccess(actor, true);
    const sale = await db.table(STORES.SALES).get(id);
    if (!sale || classifyKitchenOrder(sale) !== 'local' || sale.fulfillmentStatus !== expected) throw new Error('KITCHEN_ORDER_STALE');
    assertAccess(actor, true);
    await db.table(STORES.SALES).update(id, { fulfillmentStatus: next });
    assertAccess(actor, true);
  });
};
