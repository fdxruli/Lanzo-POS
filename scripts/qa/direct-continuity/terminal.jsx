import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/styles/ui-modal.css';
import CajaPage from '../../../src/pages/CajaPage';
import PosPage from '../../../src/pages/PosPage';
import MessageModal from '../../../src/components/common/MessageModal';
import GlobalToaster from '../../../src/components/layout/GlobalToaster';
import StaffLoginModal from '../../../src/components/common/StaffLoginModal';
import StaffLogoutAction from '../../../src/components/layout/StaffLogoutAction';
import UpdateControls from '../../../src/components/common/UpdateControls';
import UpdatePrompt from '../../../src/components/common/UpdatePrompt';
import { useAppStore } from '../../../src/store/useAppStore';
import { useActiveOrders } from '../../../src/hooks/pos/useActiveOrders';
import { cashRepository } from '../../../src/services/cash/cashRepository';
import { db, STORES } from '../../../src/services/db/dexie';
import {
  assertLocalTenantAccess,
  initializeLocalTenantGuard,
} from '../../../src/services/tenant/localTenantGuard';
import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController';
import {
  registerActorOperationalActiveOrders,
  getActorCheckoutOwnerships,
  getPendingActorOperations,
} from '../../../src/services/auth/actorOperationalHandoff';
import { supabaseClient, verifyStaffSession } from '../../../src/services/supabase';
import { startAdminServiceWorker } from '../../../src/pwa/adminServiceWorker';
import { startAdminServiceWorkerUpdateMonitor } from '../../../src/pwa/adminServiceWorkerUpdateMonitor';
import { countCommercialOrders } from '../../../src/services/financial/checkoutAttemptRecovery';
import { assertFinancialIntentRecoveryAuthority } from '../../../src/services/financial/financialIntentLedger';
import { APP_BUILD_ID } from '../../../src/config/appVersion';

const license = {
  license_key: 'lab-license-a',
  license_id: '00000000-0000-0000-0000-000000000001',
  device_id: '00000000-0000-0000-0000-00000000000b',
  device_role: 'staff',
  device_mode: 'shared',
  valid: true,
  status: 'active',
  plan_code: 'pro_monthly',
  plan: 'pro',
  localExpiry: new Date(Date.now() + 86400000).toISOString(),
};
function Terminal() {
  const ready = useAppStore((s) => s.appStatus === 'ready');
  return (
    <BrowserRouter>
      {ready ? (
        <>
          <aside style={{ position: 'fixed', top: 0, right: 0, zIndex: 2147483646, background: 'white' }}>
            <Link to="/">POS</Link> · <Link to="/caja">Caja</Link>
            <StaffLogoutAction />
            <UpdateControls showApply />
          </aside>
          <Routes>
            <Route path="/caja" element={<CajaPage />} />
            <Route path="/" element={<PosPage />} />
          </Routes>
        </>
      ) : (
        <StaffLoginModal />
      )}
      <UpdatePrompt />
      <MessageModal />
      <GlobalToaster />
    </BrowserRouter>
  );
}

async function start() {
  if (location.hostname !== '127.0.0.1') throw Error('loopback only');
  supabaseClient.rpc = (name, args) => {
    const req = fetch('/qa-rpc', { method: 'POST', body: JSON.stringify({ name, args }) }).then((r) => r.json());
    req.abortSignal = () => req;
    return req;
  };
  localStorage.setItem('lanzo_device_id', 'lab-device-b');
  initializeLocalTenantGuard('direct-terminal');
  await assertLocalTenantAccess(license, { reason: 'license_validation' });
  registerActorOperationalActiveOrders({ useActiveOrders, db, STORES });
  const menu = db.table(STORES.MENU);
  const id = 'loy-r3-product-cancel';
  const qaPrice = Number(import.meta.env.VITE_DIRECT_QA_PRICE || 10);
  if (!(await menu.get(id))) {
    await menu.add({
      id,
      name: 'LOY R3 cancel product',
      price: qaPrice,
      cost: 2,
      stock: 17,
      committedStock: 0,
      trackStock: true,
      batchManagement: { enabled: false },
      isActive: true,
      status: 'active',
      syncStatus: 'synced',
      serverVersion: 1,
      lastSyncedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
  } else {
    await menu.update(id, { price: qaPrice, stock: 17, committedStock: 0 });
  }
  await db
    .table(STORES.COMPANY)
    .put({
      id: 'company:lab-license-a',
      name: 'Farmacia QA',
      business_type: ['farmacia'],
      license_key: license.license_key,
    });
  await useAppStore.getState()._requireStaffLogin(license);
  const { loadPosReadyRuntime } = await import('../../../src/components/common/PosApplicationBootstrap');
  const runtime = await loadPosReadyRuntime();
  runtime.activate();
  await startAdminServiceWorker();
  startAdminServiceWorkerUpdateMonitor();
  window.qa = {
    build: APP_BUILD_ID,
    async verify() {
      const r = await verifyStaffSession(license.license_key);
      return r.success && r.staff_user.id === actorRuntimeController.getState().actorId;
    },
    open: () => cashRepository.openCashSession({ montoInicial: '0' }),
    async close(countedAmount) {
      const { cashSession } = await cashRepository.getCurrentCashSession({ force: true });
      const result = await cashRepository.closeCashSession({
        cashSessionId: cashSession.id,
        countedAmount,
        nextShiftFund: '0',
        expectedVersion: cashSession.serverVersion,
      });
      return [result.success, result.code];
    },
    async authority(id) {
      const row = await db.table(STORES.SALES).get(id);
      const intent = await db.table(STORES.FINANCIAL_INTENTS).get(row.checkoutFinancialIntentId);
      try {
        return assertFinancialIntentRecoveryAuthority(intent, actorRuntimeController.capture('pos'));
      } catch (e) {
        return e.message;
      }
    },
    async removeMarker(id) {
      const table = db.table(STORES.SALES);
      const row = await table.get(id);
      if (!row.checkoutParkedAttemptId || row.checkoutParkedAttemptId !== row.checkoutAttemptId)
        throw Error('missing parked review');
      await table.update(id, { checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null });
    },
    async checkRestrictedReceipt(id) {
      const { historicalReceiptService } = await import('../../../src/services/reports/historicalReceiptService');
      const selectedSale = await db.table(STORES.SALES).get(id);
      const { buildSalesHistoryContextKey } = await import('../../../src/services/auth/salesPermissionPolicy');
      const contextKey = buildSalesHistoryContextKey({ licenseKey: license.license_key, authority: actorRuntimeController.getState() });
      const result = await historicalReceiptService.resolve({ selectedSale, source: { mode: 'local' }, contextKey });
      return { status: result.status, hasModel: Boolean(result.model), folio: selectedSale.posFolio || selectedSale.folio,
        payments: selectedSale.payments.length, cloudSaleId: selectedSale.cloudSaleId };
    },
    async state(id) {
      const orders = useActiveOrders.getState();
      const row = id && (await db.table(STORES.SALES).get(id));
      const openRows = await db.table(STORES.SALES).where('status').equals('open').toArray();
      const intent =
        id &&
        (await db
          .table(STORES.FINANCIAL_INTENTS)
          .filter((i) => i.requestPayload?.sale?.local_sale_id === id)
          .first());
      return {
        actor: actorRuntimeController.getState().actorKey,
        status: useAppStore.getState().appStatus,
        attempt: row?.checkoutAttemptId,
        checkoutContext: row ? {
          durableStatus: row.status,
          locked: row.isLockedForCheckout === true,
          directDraft: row.checkoutDraft === true || row.isSaved === false,
          recoveryVersion: row.checkoutRecoveryVersion || null,
          actorMatches: row.checkoutActorKey === actorRuntimeController.getState().actorKey,
          deviceMatches: row.checkoutDeviceRef === actorRuntimeController.getState().deviceRef,
          tenantMatches: row.checkoutTenantOpaqueId === actorRuntimeController.getState().tenant?.opaqueId
            && row.checkoutTenantDatabaseName === actorRuntimeController.getState().tenant?.databaseName,
          parked: row.checkoutParkedAttemptId === row.checkoutAttemptId
        } : null,
        current: orders.currentOrderId,
        databaseName: actorRuntimeController.getState().tenant?.databaseName || null,
        openRows: openRows.map(open => ({
          id: open.id,
          locked: open.isLockedForCheckout === true,
          attempt: open.checkoutAttemptId || null,
          recoveryVersion: open.checkoutRecoveryVersion || null,
          parked: open.checkoutParkedAttemptId === open.checkoutAttemptId,
          actorMatches: open.checkoutActorKey === actorRuntimeController.getState().actorKey,
          deviceMatches: open.checkoutDeviceRef === actorRuntimeController.getState().deviceRef,
          tenantMatches: open.checkoutTenantOpaqueId === actorRuntimeController.getState().tenant?.opaqueId
            && open.checkoutTenantDatabaseName === actorRuntimeController.getState().tenant?.databaseName
        })),
        inMemory: orders.activeOrders.has(id),
        slots: countCommercialOrders(orders.activeOrders),
        owned: getActorCheckoutOwnerships().some((o) => o.orderId === id),
        pending: getPendingActorOperations().map((o) => o.label),
        pendingDetails: getPendingActorOperations().map((o) => ({
          label: o.label,
          activitySource: o.activitySource || null,
          intentId: o.intentId || null,
          actorMatches: o.actorKey === actorRuntimeController.getState().actorKey
        })),
        parked: !!row?.checkoutParkedAttemptId,
        locked: row?.isLockedForCheckout,
        recoveryEvents: (window.__qaRecoveryEvents || []).slice(-10),
        admissionTrace: JSON.parse(window.localStorage.getItem('__qaProjectionAdmission') || '[]').slice(-20),
        admissionError: JSON.parse(window.localStorage.getItem('__qaProjectionAdmissionError') || 'null'),
        intent,
      };
    },
  };
  window.__qaRecoveryEvents = [];
  window.addEventListener('lanzo:checkout-recovery-result', event => {
    window.__qaRecoveryEvents.push({
      orderId: event.detail?.orderId || null,
      attempt: event.detail?.checkoutAttemptId || null,
      intentId: event.detail?.intentId || null,
      code: event.detail?.code || null,
      state: event.detail?.state || null,
      viewConverged: event.detail?.viewConverged === true
    });
  });
  createRoot(document.getElementById('root')).render(<Terminal />);
}
start().catch((e) => {
  document.body.textContent = e.code || e.message;
});
