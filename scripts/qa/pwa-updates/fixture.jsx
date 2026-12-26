import Dexie from 'dexie';
import { createRoot } from 'react-dom/client';
import UpdatePrompt from '../../../src/components/common/UpdatePrompt';
import UpdateControls from '../../../src/components/common/UpdateControls';
import { useAppStore } from './store';
import * as worker from '../../../src/pwa/adminServiceWorker';
import * as monitor from '../../../src/pwa/adminServiceWorkerUpdateMonitor';
import { APP_BUILD_ID } from '../../../src/config/appVersion';
import { hasAdminUpdateWrites, installAdminUpdateWriteTracking } from '../../../src/pwa/adminUpdateSafety';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/styles/ui-card.css';

const businessDatabase = new Dexie('update-qa-business');
businessDatabase.version(1).stores({
  session: 'id',
  businesses: 'id',
  customers: 'id,&phoneKey',
  products: 'id',
  sales: 'id',
  customerLedger: 'id',
  outbox: 'id,&idempotencyKey',
  syncMeta: 'id'
});
installAdminUpdateWriteTracking(businessDatabase);

let heldWriteCompletion = null;
const fixtureStores = ['session', 'businesses', 'customers', 'products', 'sales', 'customerLedger', 'outbox', 'syncMeta'];

const persistFixture = async records => {
  await businessDatabase.transaction('rw', fixtureStores, async () => {
    for (const store of fixtureStores) {
      await businessDatabase.table(store).clear();
      await businessDatabase.table(store).bulkPut(records[store] || []);
    }
  });
};

const legacySyncActivity = { startInProgress: false, pullInProgress: false, outboxInProgress: false };

const readFixture = async () => Object.fromEntries(await Promise.all(fixtureStores.map(async store => (
  [store, await businessDatabase.table(store).toArray()]
))));

const beginTrackedWrite = () => {
  heldWriteCompletion = businessDatabase.transaction('rw', 'syncMeta', async () => {
    await businessDatabase.table('syncMeta').put({ id: 'active-write-fixture', state: 'writing' });
    await Dexie.waitFor(new Promise(resolve => window.setTimeout(resolve, 10000)));
    await businessDatabase.table('syncMeta').delete('active-write-fixture');
  });
  return true;
};

window.qa = {
  worker,
  monitor,
  store: useAppStore,
  buildId: APP_BUILD_ID,
  protected: false,
  businessDatabase,
  persistFixture,
  readFixture,
  beginTrackedWrite,
  finishTrackedWrite: async () => {
    try {
      await heldWriteCompletion;
    } catch (error) {
      return { error: String(error), name: error?.name, message: error?.message };
    }
    heldWriteCompletion = null;
  },
  hasTrackedWrite: hasAdminUpdateWrites,
  beginLegacyPendingRead: () => {
    legacySyncActivity.pullInProgress = true;
    void fetch('/qa-pending-read').catch(() => {});
  }
};

worker.setAdminServiceWorkerReloadGuard(() => {
  if (window.qa.protected) return 'Termina el cobro de prueba antes de actualizar.';
  if (hasAdminUpdateWrites()) return 'Estamos guardando información. Intenta actualizar en unos momentos.';
  if (import.meta.env.VITE_UPDATE_QA_LEGACY_SYNC_BLOCKER && (
    legacySyncActivity.startInProgress || legacySyncActivity.pullInProgress || legacySyncActivity.outboxInProgress
  )) return 'Espera a que termine la sincronización antes de actualizar.';
  return true;
});
await worker.startAdminServiceWorker();
createRoot(document.getElementById('root')).render(<main>
  <h1>QA aislado del actualizador</h1><p id="build">{APP_BUILD_ID}</p>
  <UpdateControls showApply /><UpdatePrompt />
</main>);

// Separate database so the previous bundle can persist the exact pre-R1 shape.
import { configureActorOperationalPersistence, refreshPersistedActorCheckoutOwnership } from '../../../src/services/auth/actorOperationalHandoff';
import { financialRequestHashV1 } from '../../../src/services/financial/financialCanonicalV1';
const reviews = new Dexie('update-qa-reviews');
reviews.version(1).stores({ sales: 'id', financial_intents: 'id,operationType' });
const tenant = { opaqueId: 'qa', databaseName: reviews.name, generation: 1 };
configureActorOperationalPersistence({ db: reviews, salesStore: 'sales' });
window.qa.seedReview = async () => {
  const operationType = 'sale.cashier_inventory';
  const request = { sale: { local_sale_id: 'held' }, items: [], payments: [] };
  const actorKey = 'staff:fixture';
  const evidence = await financialRequestHashV1({ operationType, request, actorKey });
  await reviews.sales.put({
    id: 'held', status: 'open', isLockedForCheckout: true, checkoutDraft: true, checkoutRecoveryVersion: 1,
    checkoutAttemptId: 'attempt', checkoutParkedAttemptId: 'attempt', checkoutActorKey: actorKey,
    checkoutActorGeneration: 1, checkoutDeviceRef: 'device', checkoutTenantOpaqueId: tenant.opaqueId,
    checkoutTenantDatabaseName: tenant.databaseName, checkoutFinancialIntentId: 'intent', checkoutFinancialIdempotencyKey: 'key'
  });
  await reviews.financial_intents.put({
    id: 'intent', idempotencyKey: 'key', ledgerVersion: 1, requestContractVersion: 1, operationType,
    requestPayload: request, ...evidence, originActorKey: actorKey, originActorGeneration: 1,
    originActorSessionId: 'session', originDeviceRef: 'device', originTenantOpaqueId: tenant.opaqueId,
    originTenantDatabaseName: tenant.databaseName, status: 'BLOCKED', lastReceiptStatus: 'BLOCKED',
    dispatchAttemptCount: 1, firstDispatchAt: '2026-01-01T00:00:00Z', lastDispatchAt: '2026-01-01T00:00:00Z'
  });
};
window.qa.inspectReview = async () => ({
  owners: (await refreshPersistedActorCheckoutOwnership({ tenant })).length,
  sales: await reviews.sales.toArray(), intents: await reviews.financial_intents.toArray()
});
