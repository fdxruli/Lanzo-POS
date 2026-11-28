import { configureActorOperationalPersistence } from '../../../src/services/auth/actorOperationalHandoff';
import { resolveActiveTenantIdentity } from '../../../src/services/tenant/localTenantGuard';
import { salesCloudLocalRepository } from '../../../src/services/salesCloud/salesCloudLocalRepository';
import { syncOutboxService } from '../../../src/services/sync/syncOutboxService';
import { hasCommittedCheckoutReceipt, reconcileCommittedCheckoutLocks } from '../../../src/services/auth/committedCheckoutLockReconciliation';
import { db, STORES } from '../../../src/services/db/dexie';
import { openTenantRuntime, getActiveTenantRuntime } from '../../../src/services/db/tenantRuntimeRouter';
import { localTenantAccessController } from '../../../src/services/tenant/localTenantPolicy';
import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController';
import { cashLocalRepository } from '../../../src/services/cash/cashLocalRepository';
import { loadCashSessionProjection } from '../../../src/services/cajaProjection';
import { processSaleCore } from '../../../src/services/sales/processSaleCore';
import { executeSaleTransactionSafe, loadData, loadMultipleData, queryBatchesByProductIdAndActive, queryByIndex, saveData } from '../../../src/services/database';
import { calculatePricingDetails } from '../../../src/services/pricingLogic';
import { roundCurrency } from '../../../src/services/utils';
import { useAppStore } from '../../../src/store/useAppStore';
import { useActiveOrders } from '../../../src/hooks/pos/useActiveOrders';

const licenseKey = 'synthetic-shadow-license';
const station = 'local:device:financial-browser';
const product = { id: 'qa-item', name: 'Producto QA', price: '100', cost: '0', stock: 10, trackStock: true };

async function boot() {
  if (location.hostname !== '127.0.0.1') throw new Error('Loopback required');
  const identity = await resolveActiveTenantIdentity(licenseKey);
  localTenantAccessController.enable('financial_browser_qa');
  localTenantAccessController.grant(identity, 'financial_browser_qa');
  await openTenantRuntime(identity);
  actorRuntimeController.beginAuthentication({ actorType: 'admin', deviceRef: station });
  const actor = actorRuntimeController.grant({
    actorType: 'admin', actorId: 'qa', sessionId: 'qa-browser-session', permissions: ['*'],
    tenantOpaqueId: getActiveTenantRuntime().opaqueId, deviceRef: station,
    authorizationExpiresAt: new Date(Date.now() + 600_000).toISOString()
  });
  useAppStore.setState({ enableMultipleOrders: false });
  if (!await db.table(STORES.MENU).get(product.id)) await db.table(STORES.MENU).put(product);
  const sessionId = sessionStorage.getItem('qa-register');
  const session = sessionId ? await db.table(STORES.CAJAS).get(sessionId) : await cashLocalRepository.openCashSession({
    actorKey: actor.actorKey, actorGeneration: actor.generation, localStationKey: station, montoInicial: '1000'
  });
  sessionStorage.setItem('qa-register', session.id);
  const state = () => useActiveOrders.getState();
  if (new URLSearchParams(location.search).has('visual')) {
    configureActorOperationalPersistence({ db, stores: STORES });
    useAppStore.setState({ licenseDetails: { license_key: licenseKey, valid: true, features: {} } });
    const { mountVisualCheckout } = await import('./visual.jsx');
    mountVisualCheckout({ session, product });
  }
  return {
    enableShadow() {
      useAppStore.setState({ licenseDetails: { license_key: licenseKey,
        features: { cloud_pos_sync: true, cloud_sales_sync_base: true } } });
    },
    async shadowState(id) {
      const sales = await salesCloudLocalRepository.getPendingShadowSales();
      const outbox = await syncOutboxService.listOperationsForEntity({
        licenseKey, entityType: 'sale', entityId: id
      });
      return { recoverable: sales.some(sale => sale.id === id), outbox: outbox.map(row => ({
        id: row.id, idempotencyKey: row.idempotencyKey, origin: row.payload?.sale?.origin_actor_key
      })) };
    },
    async sell(quantity, { loseCommitResponse = false } = {}) {
      if (navigator.onLine) throw new Error('Sale must execute offline');
      const id = state().currentOrderId || state().createOrder();
      if (!id || state().createOrder() !== null) throw new Error('Single-order capacity violated');
      const items = [{ ...product, quantity }];
      state().updateOrder(id, { items, total: quantity * 100 });
      const checkoutAttemptId = crypto.randomUUID();
      const lock = await state().lockOrderForCheckout(id, { checkoutAttemptId });
      if (!lock.success) throw new Error(lock.reason || 'Checkout lock rejected');
      const total = quantity * 100;
      let receiptUnavailable = false;
      const result = await processSaleCore({
        order: items, total, allProducts: [product], activeOrderId: id, checkoutAttemptId,
        paymentData: { paymentMethod: 'efectivo', amountPaid: String(total), saldoPendiente: '0',
          cashSessionId: session.id, localStationKey: station, sendReceipt: false },
        features: {}, companyName: 'Comercio QA', saleTimestamp: new Date().toISOString(),
        actorContext: actorRuntimeController.capture('pos')
      }, {
        loadData: (table, rowId) => {
          if (receiptUnavailable && table === STORES.SALES && rowId === id) {
            throw new Error('QA: committed receipt temporarily inaccessible');
          }
          return loadData(table, rowId);
        },
        loadMultipleData, saveData, STORES, queryBatchesByProductIdAndActive, queryByIndex,
        executeSaleTransactionSafe: async (...args) => {
          const committed = await executeSaleTransactionSafe(...args);
          if (loseCommitResponse && committed.success) {
            receiptUnavailable = true;
            throw new Error('QA: response lost after Local commit');
          }
          return committed;
        },
        roundCurrency, calculatePricingDetails,
        useStatsStore: { getState: () => ({ updateStatsForNewSale: async () => {} }) },
        Logger: { time() {}, timeEnd() {}, info() {}, warn() {}, error() {} }
      });
      if (loseCommitResponse) return {
        id, checkoutAttemptId, code: result.code, protectedInStore: state().activeOrders.get(id)?.isLockedForCheckout
      };
      if (!result.success) throw new Error(result.code || result.message || 'Local sale failed');
      await state().removeOrder(id);
      return { id, folio: result.folio };
    },
    async verifyLocal({ id, checkoutAttemptId }) {
      const actorHandle = actorRuntimeController.capture('pos');
      const sale = await db.table(STORES.SALES).get(id);
      const logs = await db.table(STORES.TRANSACTION_LOG).filter(row => row.saleId === id).toArray();
      if (sale?.checkoutAttemptId !== checkoutAttemptId || sale.localCommitBinding?.actorKey !== actorHandle.actorKey
          || !hasCommittedCheckoutReceipt({ ...sale, isLockedForCheckout: true }, logs)) {
        throw new Error('Local receipt proof missing: ' + JSON.stringify({ attempt: sale?.checkoutAttemptId, localAttempt: sale?.localCheckoutAttemptId, owner: sale?.checkoutActorKey, binding: sale?.localCommitBinding?.actorKey, logs: logs.map(({ type, status }) => ({ type, status })) }));
      }
      await reconcileCommittedCheckoutLocks({ db, saleId: id, assertCurrent: () => actorHandle.assertCurrent('pos') });
      await state().loadOrdersFromDB();
      return { id, folio: sale.folio, completedLogs: logs.filter(row => row.status === 'COMPLETED').length };
    },
    async saleReceipts(id) {
      return (await db.table(STORES.TRANSACTION_LOG).filter(row => row.saleId === id).toArray())
        .map(({ type, status }) => ({ type, status }));
    },
    async snapshot() {
      const sales = (await db.table(STORES.SALES).toArray()).filter(row => row.status === 'closed')
        .map(({ id, folio, total }) => ({ id, folio, total: Number(total) })).sort((a, b) => a.id.localeCompare(b.id));
      const { reconciliation } = await loadCashSessionProjection(db, session);
      return {
        online: navigator.onLine, sales,
        stock: Number((await db.table(STORES.MENU).get(product.id)).stock),
        cash: reconciliation.directCashSales, theoreticalCash: reconciliation.theoreticalCash
      };
    }
  };
}

boot().then(async api => {
  if (!navigator.serviceWorker.controller) await navigator.serviceWorker.register('/qa-worker.js');
  await navigator.serviceWorker.ready;
  globalThis.financialQA = api;
  document.querySelector('#status').textContent = 'Listo';
}).catch(error => {
  globalThis.financialQAError = String(error.stack || error);
  document.querySelector('#status').textContent = globalThis.financialQAError;
});
