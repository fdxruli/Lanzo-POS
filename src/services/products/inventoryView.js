import { useAppStore } from '../../store/useAppStore';
import { getLicenseKeyFromDetails } from '../sync/syncConstants';
import { db, STORES } from '../db/dexie';
import { getActiveTenantRuntime } from '../db/tenantRuntimeRouter';
import { actorRuntimeController } from '../auth/actorRuntimeController';

export const inventoryContext = () => JSON.stringify([
  actorRuntimeController.getState().generation, getActiveTenantRuntime(),
  getLicenseKeyFromDetails(useAppStore.getState().licenseDetails)
]);

// Dexie observes both sets of keys. Publish only a single committed generation.
export async function readInventoryView(ids, context) {
  if (!ids.length || context !== inventoryContext()) return null;
  const snapshot = await db.transaction('r', STORES.MENU, STORES.PRODUCT_BATCHES, async () => {
    const [products, batches] = await Promise.all([
      db.table(STORES.MENU).bulkGet(ids),
      db.table(STORES.PRODUCT_BATCHES).where('productId').anyOf(ids).toArray()
    ]);
    return { products, batches };
  });
  return context === inventoryContext() ? snapshot : null;
}
