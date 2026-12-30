import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import '../../../../src/index.css';
import '../../../../src/styles/design-tokens.css';
import '../../../../src/styles/buttons.css';
import '../../../../src/styles/ui-modal.css';
import EcommerceOrdersRoute from '../../../../src/components/ecommerce/orders/EcommerceOrdersRoute';
import EcommerceOrdersPage from '../../../../src/pages/EcommerceOrdersPage';
import PosPage from '../../../../src/pages/PosPage';
import MessageModal from '../../../../src/components/common/MessageModal';
import GlobalToaster from '../../../../src/components/layout/GlobalToaster';
import { useAppStore } from '../../../../src/store/useAppStore';
import { useActiveOrders } from '../../../../src/hooks/pos/useActiveOrders';
import { loadCashSessionProjection } from '../../../../src/services/cajaProjection';
import { cashRepository } from '../../../../src/services/cash/cashRepository';
import { db, STORES } from '../../../../src/services/db/dexie';
import { getActiveTenantRuntime } from '../../../../src/services/db/tenantRuntimeRouter';
import {
  assertLocalTenantAccess,
  getLocalTenantGuardState,
  initializeLocalTenantGuard
} from '../../../../src/services/tenant/localTenantGuard';
import { actorRuntimeController } from '../../../../src/services/auth/actorRuntimeController';
import {
  beginActorRuntimeAuthentication,
  restoreActorRuntimeFromCurrentSessionCache
} from '../../../../src/services/auth/actorSessionRuntimeBridge';
import {
  registerActorOperationalActiveOrders, getActorCheckoutOwnerships,
  assertActorOperationalHandoffClear, assertActorSessionCanClose, getPendingActorOperations
} from '../../../../src/services/auth/actorOperationalHandoff';
import { getAdminUpdateCartState, getAdminUpdateDraftBlockReason } from '../../../../src/pwa/adminUpdateSafety';
import { getAdminServiceWorkerState, activateAdminServiceWorkerUpdate, startAdminServiceWorker } from '../../../../src/pwa/adminServiceWorker';
import { getAdminUpdateCheckState, requestAdminServiceWorkerUpdateCheck, startAdminServiceWorkerUpdateMonitor } from '../../../../src/pwa/adminServiceWorkerUpdateMonitor';
import { APP_BUILD_ID } from '../../../../src/config/appVersion';
import { supabaseClient } from '../../../../src/services/supabase';
import { saveLicenseToStorage } from '../../../../src/services/licenseStorage';
import {
  getEcommerceClaimIdentity,
  getEcommerceActorIdentity,
  recoverEcommercePosConversion,
  getEcommercePosConversionRemoteState
} from '../../../../src/services/ecommerce/ecommercePosConversionService';
import { buildEcommerceCheckoutSnapshot } from '../../../../src/services/ecommerce/ecommercePosCheckoutConversion';
import { canPrepareEcommercePosDraft, getEcommercePosContextIdentity } from '../../../../src/services/ecommerce/ecommercePosDraftService';
import { buildEcommerceCheckoutDiagnostic, getEcommerceCheckoutAuthority, getRemoteOwnershipFailureMessage } from '../../../../src/services/ecommerce/ecommercePosOwnershipDiagnostics';
import * as checkoutAttemptRecovery from '../../../../src/services/financial/checkoutAttemptRecovery';
import { canonicalJsonV1 } from '../../../../src/services/financial/financialCanonicalV1';
import { getFinancialIntentReceiptForRecovery } from '../../../../src/services/financial/financialIntentLedger';
import { applySalesFinancialResponseProjection } from '../../../../src/services/salesCloud/salesCloudCashierService';
import { ecommercePosConversionServiceInternals } from '../../../../src/services/ecommerce/ecommercePosConversionService';

// The historical bootstrap reproduction injects this fixture into a pre-PR
// checkout module, which predates the commercial-cart helpers below. That
// mode records bootstrap behavior only; the candidate run uses production
// helpers for all cart-count assertions.
const isEmptyUncommittedCommercialCart = checkoutAttemptRecovery.isEmptyUncommittedCommercialCart || (() => false);
const isCommerciallyParkedCheckout = checkoutAttemptRecovery.isCommerciallyParkedCheckout || (() => false);
const countCommercialOrders = checkoutAttemptRecovery.countCommercialOrders || (orders => orders.size);

const licenseKey = 'lab-license-a';
const tenantId = '00000000-0000-0000-0000-000000000001';
const deviceRef = 'lab-device-a';
const actorId = '00000000-0000-0000-0000-0000000000aa';
const deviceId = '00000000-0000-0000-0000-00000000000a';
const adminSessionToken = 'lab-admin-session';
const deviceSecurityToken = 'lab-device-token-a';
const ecommerceGuardActions = Object.freeze([
  'updateOrderItems', 'saveOrderAsOpen', 'pauseOrder', 'closeOrder',
  'lockOrderForCheckout', 'unlockOrder', 'removeOrder'
]);
let EcommerceOrdersRuntimeView = null;
let bootstrapEvidence = null;
const licenseDetails = {
  license_key: licenseKey,
  license_id: tenantId,
  device_id: deviceId,
  valid: true,
  status: 'active',
  plan_code: 'pro_monthly',
  plan: 'pro',
  device_role: 'admin',
  localExpiry: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  admin_session_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  admin_user: { id: actorId, display_name: 'Synthetic Farmacia MUSE QA admin' },
  features: {
    cloud_pos_sync: true,
    cloud_products_sync: true,
    cloud_sales_sync_base: true,
    cloud_cash_sync: true,
    cloud_sales_cashier: true,
    cloud_sales_inventory: true,
    cloud_customer_credit_sync: true,
    ecommerce_order_inbox: true,
    ecommerce_stock_reservation: true,
    ecommerce_max_published_products: 20
  }
};
if (import.meta.env.VITE_QA_ECOMMERCE_FREE_LOCAL === 'true') {
  licenseDetails.plan_code = 'free_trial';
  licenseDetails.plan = 'free';
  licenseDetails.features.cloud_sales_credit = false;
  licenseDetails.features.ecommerce_stock_reservation = false;
  for (const key of Object.keys(licenseDetails.features).filter(key => key.startsWith('cloud_'))) {
    licenseDetails.features[key] = false;
  }
}
const posRoot = createRoot(document.getElementById('qa-pos'));
const rpcFailures = [];
const products = [
  ['loy-r3-product-cancel', 'LOY R3 cancel product'],
  ['loy-r3-product-escape', 'LOY R3 escape product'],
  ['loy-r3-product-reload', 'LOY R3 reload product'],
  ['loy-r3-product-sale', 'LOY R3 sale product'],
  ['loy-r3-product-pending', 'LOY R3 pending product'],
  ['loy-r3-product-finalize', 'LOY R3 finalize product']
];

const rpc = (name, args = {}) => {
  const request = Promise.resolve().then(async () => {
  const actor = actorRuntimeController.getState();
  const response = await fetch('/qa-rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, args, actorKey: actor.actorKey, actorGeneration: actor.generation })
  });
  const payload = await response.json();
  if (payload?.transportFailure) throw new TypeError(payload.error?.message || 'Failed to fetch');
  if (payload?.error) rpcFailures.push({ name, code: payload.error.code || null, message: payload.error.message || 'RPC error' });
  return { data: payload?.data ?? null, error: payload?.error || null };
  });
  request.abortSignal = () => request;
  return request;
};

const digest = async (value) => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const authenticateFixtureAdmin = async () => {
  const tenant = getActiveTenantRuntime();
  const deviceRef = localStorage.getItem('lanzo_device_id');
  const validatedAt = Date.now();
  await saveLicenseToStorage(licenseDetails, { required: true });
  const evidence = {
    version: 2,
    validatedAt,
    expiresAt: licenseDetails.admin_session_expires_at,
    sessionId: adminSessionToken,
    sessionTokenDigest: await digest(adminSessionToken),
    adminUserId: actorId,
    licenseId: tenantId,
    tenantLicenseKeyDigest: null,
    deviceId,
    deviceRef,
    deviceTokenDigest: await digest(deviceSecurityToken),
    tenantOpaqueId: tenant.opaqueId
  };
  await db.table(STORES.SYNC_CACHE).bulkPut([
    { key: 'device_security_token', value: deviceSecurityToken },
    { key: 'admin_session_token', value: adminSessionToken },
    { key: 'admin_session_id', value: adminSessionToken },
    { key: 'last_valid_admin_session', value: evidence }
  ]);
  registerActorOperationalActiveOrders({ useActiveOrders, db, STORES });
  actorRuntimeController.lock('loy_r4_fixture_admin_auth');
  beginActorRuntimeAuthentication('admin');
  return restoreActorRuntimeFromCurrentSessionCache({ actorType: 'admin', actor: licenseDetails.admin_user });
};

const makeProduct = (id, name) => ({
  id,
  name,
  price: 10,
  cost: 2,
  stock: 17,
  committedStock: 0,
  trackStock: true,
  batchManagement: { enabled: false },
  isActive: true,
  status: 'active',
  syncStatus: 'synced',
  serverVersion: 1,
  lastSyncedAt: '2026-12-04T00:00:00.000Z',
  categoryId: null,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z'
});

const renderFixture = () => {
  const actor = actorRuntimeController.getState();
  document.getElementById('qa-actor').textContent = `${actor.actorKey || 'locked'} / ${actor.sessionId || 'no-session'}`;
  posRoot.render(
    <BrowserRouter>
      {EcommerceOrdersRuntimeView ? <EcommerceOrdersRuntimeView /> : null}
      <Routes>
        <Route path="/" element={<PosPage />} />
        <Route path="/pedidos-online" element={<EcommerceOrdersRoute><EcommerceOrdersPage /></EcommerceOrdersRoute>} />
      </Routes>
      <MessageModal />
      <GlobalToaster />
    </BrowserRouter>
  );
};

const safeOrder = (order) => order ? ({
  id: order.id,
  items: order.items,
  origin: order.origin,
  ecommerceOrderId: order.ecommerceOrderId,
  ecommerceDraftStatus: order.ecommerceDraftStatus,
  // Test-only recovery assertions need to distinguish the browser fingerprint
  // from Supabase's registered device UUID. Test reports hash both values.
  ecommerceCloudAuthorityDeviceRef: order.ecommerceCloudAuthorityDeviceRef || null,
  ecommerceCloudLocalDeviceRef: order.ecommerceCloudLocalDeviceRef || null,
  ...(order.ecommerceCloudAuthorityGeneration ? { ecommerceCloudAuthorityGeneration: order.ecommerceCloudAuthorityGeneration,
    ecommerceCloudAuthorityState: order.ecommerceCloudAuthorityState } : {}),
  ecommerceCheckoutInitiationStatus: order.ecommerceCheckoutInitiationStatus || null,
  ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
  ecommerceClaimIdentity: getEcommerceClaimIdentity(order),
  ecommerceConversionStatus: order.ecommerceConversionStatus || null,
  ecommerceCheckoutLifecycleVersion: order.ecommerceCheckoutLifecycleVersion,
  ecommercePaymentConfirmedAt: order.ecommercePaymentConfirmedAt || null,
  ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
  ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
  ecommerceCheckoutSnapshot: order.ecommerceCheckoutSnapshot,
  ecommerceCanonicalCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId,
  ecommerceRemoteConversionStatus: order.ecommerceRemoteConversionStatus,
  ecommerceRemoteConversionAttemptId: order.ecommerceRemoteConversionAttemptId || null,
  ecommerceRemoteReservedSaleId: order.ecommerceRemoteReservedSaleId || null,
  ecommerceRemoteConversionKey: order.ecommerceRemoteConversionKey || null,
  ecommerceRemoteStateVerifiedAt: order.ecommerceRemoteStateVerifiedAt || null,
  ecommerceRemoteDraftStatus: order.ecommerceRemoteDraftStatus || null,
  ecommerceRemoteClaimOwned: order.ecommerceRemoteClaimOwned === true,
  ecommerceRemoteClaimValid: order.ecommerceRemoteClaimValid === true,
  ecommerceRemoteConversionOwned: order.ecommerceRemoteConversionOwned === true,
  ecommerceCheckoutDiagnostic: order.ecommerceCheckoutDiagnostic || null,
  ecommerceCheckoutGateCode: order.ecommerceCheckoutGateCode || null,
  expectedSubtotal: order.expectedSubtotal,
  expectedTotal: order.expectedTotal,
  total: order.total,
  isLockedForCheckout: order.isLockedForCheckout,
  checkoutAttemptId: order.checkoutAttemptId,
  checkoutFinancialIntentId: order.checkoutFinancialIntentId || null,
  checkoutFinancialIdempotencyKey: order.checkoutFinancialIdempotencyKey || null,
  checkoutParkedAttemptId: order.checkoutParkedAttemptId || null,
  ecommerceFinancialReviewGeneration: order.ecommerceFinancialReviewGeneration || null,
  ecommerceFinancialReviewState: order.ecommerceFinancialReviewState || null,
  ecommerceFinancialReview: order.ecommerceFinancialReview || null,
  ecommerceFinancialReviewFence: order.ecommerceFinancialReviewFence || null,
  ecommerceFinancialReviewPersistencePending: order.ecommerceFinancialReviewPersistencePending === true
}) : null;

async function readEvidence() {
  const sales = db.table(STORES.SALES);
  const financialIntents = db.table(STORES.FINANCIAL_INTENTS);
  const { activeOrder, activeOrders, durable, intents } = await db.transaction('r', sales, financialIntents, async () => {
    const state = useActiveOrders.getState();
    const activeOrder = state.activeOrders.get(state.currentOrderId) || null;
    const [durable, intents] = await Promise.all([
      activeOrder?.id ? sales.get(activeOrder.id) : null,
      financialIntents.toArray()
    ]);
    return { activeOrder, activeOrders: new Map(state.activeOrders), durable, intents };
  });
  const relevant = intents.filter((intent) => (
    String(intent.requestPayload?.sale?.ecommerce_order_id || '').startsWith('ef000000-0000-4000-8000-00000000012')
    || intent.requestPayload?.sale?.metadata?.origin === 'ecommerce'
    || intent.requestPayload?.sale?.metadata?.ecommerceOrderId
  )).map((intent) => ({
    id: intent.id,
    idempotencyKey: intent.idempotencyKey,
    requestHash: intent.requestHash,
    requestContractVersion: intent.requestContractVersion,
    operationType: intent.operationType,
    status: intent.status,
    ...(intent.idempotencyKey?.startsWith('ecommerce:') && intent.idempotencyKey.split(':').length===3
      ? { projectionStatus: intent.projectionStatus } : {}),
    dispatchAttemptCount: intent.dispatchAttemptCount,
    originActorKey: intent.originActorKey,
    saleId: intent.requestPayload?.sale?.id || null,
    ecommerceOrderId: intent.requestPayload?.sale?.ecommerce_order_id || intent.requestPayload?.sale?.metadata?.ecommerceOrderId || null
  }));
  const answer = {
    actor: actorRuntimeController.getState(),
    navigatorOnline: navigator.onLine,
    cashMode: globalThis.__loyR3CashMode || null,
    cashCurrentPreflight: globalThis.__loyR3CashCurrentPreflight || null,
    cashRepositoryFailure: globalThis.__loyR3CashRepositoryFailure || null,
    checkoutInitiationCalls: globalThis.__loyR3CheckoutInitiationCalls || 0,
    checkoutInitiationResult: globalThis.__loyR3CheckoutInitiationResult || null,
    paymentProcessCalls: globalThis.__loyR3PaymentProcessCalls || 0,
    paymentProcessOwner: globalThis.__loyR3PaymentProcessOwner || null,
    paymentProcessResult: globalThis.__loyR3PaymentProcessResult || null,
    rawSaleResult: globalThis.__loyR3RawSaleResult || null,
    saleExecutionMode: globalThis.__loyR3SaleExecutionMode || null,
    cashChecks: globalThis.__loyR3CashChecks || [],
    cashErrors: globalThis.__loyR3CashErrors || [],
    activeOrder: safeOrder(activeOrder),
    activeOrders: Array.from(activeOrders.values()).map((order) => ({
      id: order.id,
      origin: order.origin ?? null,
      isSaved: order.isSaved ?? null,
      itemCount: Array.isArray(order.items) ? order.items.length : null,
      total: order.total ?? null,
      hasCustomer: Boolean(order.customer?.id),
      hasTable: Boolean(order.tableData),
      orderType: order.orderType ?? null,
      status: order.status ?? null,
      checkoutDraft: order.checkoutDraft === true,
      isLockedForCheckout: order.isLockedForCheckout === true,
      hasFolio: Boolean(order.folio),
      hasCheckoutAttempt: Boolean(order.checkoutAttemptId),
      ecommerceOrderId: order.ecommerceOrderId ?? null,
      ecommerceCloudAuthorityState: order.ecommerceCloudAuthorityState ?? null,
      checkoutFinancialIntentId: order.checkoutFinancialIntentId ?? null,
      checkoutParkedAttemptId: order.checkoutParkedAttemptId ?? null,
      isEmptyPlaceholder: isEmptyUncommittedCommercialCart(order),
      isParked: isCommerciallyParkedCheckout(order)
    })),
    selectedEcommerceOrderId: useAppStore.getState().selectedEcommerceOrder?.id || null,
    durableOrder: durable ? safeOrder(durable) : null,
    commercialOrderCount: countCommercialOrders(activeOrders),
    parkedReviews: Array.from(activeOrders.values())
      .filter((order) => order?.ecommerceFinancialReviewState === 'review_protected')
      .map(safeOrder),
    intents: relevant,
    rpcFailures: [...rpcFailures]
  };
  document.getElementById('qa-evidence').textContent = JSON.stringify(answer, null, 2);
  return answer;
}

async function writeEvidence() { return readEvidence(); }

async function readPrepareProbeState(targetOrderId, historicalOrderId = null) {
  const state = useActiveOrders.getState();
  const targetDraftId = `ecom-${targetOrderId}`;
  const historicalDraftId = historicalOrderId ? `ecom-${historicalOrderId}` : null;
  const historicalActive = historicalDraftId ? state.activeOrders.get(historicalDraftId) || null : null;
  const historicalDurable = historicalDraftId ? await db.table(STORES.SALES).get(historicalDraftId) : null;
  const openCashSessions = await db.table(STORES.CAJAS).where('estado').equals('abierta').count();
  const classify = (order) => {
    const parked = isCommerciallyParkedCheckout(order);
    const empty = isEmptyUncommittedCommercialCart(order);
    return {
      id: order.id,
      slot: order.id === targetDraftId ? 'target_draft'
        : order.id === historicalDraftId ? 'historical_review'
          : empty ? 'empty_cart' : 'other',
      origin: order.origin || null,
      reviewProtected: order.ecommerceFinancialReviewState === 'review_protected',
      isParked: parked,
      isEmptyPlaceholder: empty,
      includedInCommercialCount: !parked && !empty,
      isSelected: order.id === state.currentOrderId,
      itemCount: Array.isArray(order.items) ? order.items.length : null
    };
  };
  return {
    openCashSessions,
    cashClosed: openCashSessions === 0,
    enableMultipleOrders: useAppStore.getState().enableMultipleOrders === true,
    commercialOrderCount: countCommercialOrders(state.activeOrders),
    selectedOrder: state.activeOrders.has(state.currentOrderId)
      ? classify(state.activeOrders.get(state.currentOrderId)) : null,
    classification: Array.from(state.activeOrders.values()).map(classify),
    historicalStorage: historicalDraftId ? {
      activePresent: Boolean(historicalActive),
      activeReviewProtected: historicalActive?.ecommerceFinancialReviewState === 'review_protected',
      durablePresent: Boolean(historicalDurable),
      durableReviewProtected: historicalDurable?.ecommerceFinancialReviewState === 'review_protected'
    } : null,
    selectedEcommerceOrderMatchesTarget: useAppStore.getState().selectedEcommerceOrder?.id === targetOrderId,
    selectedEcommerceOrderIsUnset: !useAppStore.getState().selectedEcommerceOrder?.id
  };
}

let bootStage = 'starting';

const boot = async () => {
  bootStage = 'initialize_tenant_guard';
  if (location.hostname !== '127.0.0.1') throw new Error('Loopback browser required');
  localStorage.setItem('lanzo_device_id', deviceRef);
  initializeLocalTenantGuard('loy_r3_pos_browser_qa');
  const originalPublicSetState = useActiveOrders.setState;
  const guardInstallWrites = [];
  useActiveOrders.setState = function observeGuardInstallWrite(partialState, ...args) {
    const isGuardInstallWrite = ecommerceGuardActions.every((action) => typeof partialState?.[action] === 'function');
    if (!isGuardInstallWrite) return originalPublicSetState.call(useActiveOrders, partialState, ...args);
    const before = useActiveOrders.getState();
    const tenantStatus = getLocalTenantGuardState().status;
    const result = originalPublicSetState.call(useActiveOrders, partialState, ...args);
    const after = useActiveOrders.getState();
    guardInstallWrites.push({
      tenantStatus,
      wrappersEffective: ecommerceGuardActions.every((action) => after[action] === partialState[action]),
      originalActionsPreserved: ecommerceGuardActions.every((action) => before[action] === after[action])
    });
    return result;
  };
  const checkoutLockBeforeRuntimeImport = useActiveOrders.getState().lockOrderForCheckout;
  bootStage = 'import_ecommerce_runtime_while_tenant_locked';
  ({ default: EcommerceOrdersRuntimeView } = await import(
    '../../../../src/components/ecommerce/orders/EcommerceOrdersRuntime'
  ));
  const checkoutLockBeforeGrant = useActiveOrders.getState().lockOrderForCheckout;
  const tenantStateBeforeGrant = getLocalTenantGuardState();
  const installerMarkedInstalledWhileLocked = globalThis.__loyR6GuardInstallerInstalled?.() === true;
  if (tenantStateBeforeGrant.status !== 'locked' || checkoutLockBeforeGrant !== checkoutLockBeforeRuntimeImport) {
    throw new Error('Ecommerce guards must not install or access tenant-owned state before tenant grant.');
  }
  bootStage = 'authorize_and_bind_tenant_runtime';
  const tenantAccess = await assertLocalTenantAccess(licenseDetails, { reason: 'license_validation' });
  if (!['bound', 'legacy_backfilled', 'pass'].includes(tenantAccess?.status)) {
    throw new Error('Synthetic tenant initialization did not establish the canonical binding.');
  }
  const tenantStateAfterGrant = getLocalTenantGuardState();
  const checkoutLockAfterGrant = useActiveOrders.getState().lockOrderForCheckout;
  const installerMarkedInstalledAfterGrant = globalThis.__loyR6GuardInstallerInstalled?.() === true;
  useActiveOrders.setState = originalPublicSetState;
  bootstrapEvidence = {
    tenantStatusBeforeRuntimeImport: tenantStateBeforeGrant.status,
    guardInstalledBeforeGrant: checkoutLockBeforeGrant !== checkoutLockBeforeRuntimeImport,
    guardInstallAttempts: guardInstallWrites,
    guardSetterRejectedBeforeGrant: guardInstallWrites.some((write) => (
      write.tenantStatus === 'locked' && !write.wrappersEffective && write.originalActionsPreserved
    )),
    installerMarkedInstalledBeforeGrant: installerMarkedInstalledWhileLocked,
    installerMarkedInstalledAfterGrant,
    tenantStatusAfterGrant: tenantStateAfterGrant.status,
    guardInstalledAfterGrant: checkoutLockAfterGrant !== checkoutLockBeforeRuntimeImport
  };
  bootStage = 'persist_license_and_session_cache';
  useAppStore.setState({
    appStatus: 'ready',
    enableMultipleOrders: false,
    currentDeviceRole: 'admin',
    currentAdminUser: licenseDetails.admin_user,
    companyProfile: { id: 'loy-r3-farmacia-muse-qa', name: 'FARMACIA MUSE QA — synthetic R3', business_type: ['farmacia'] },
    licenseDetails
  });
  await db.table(STORES.SYNC_CACHE).bulkPut([
    { key: 'device_security_token', value: deviceSecurityToken },
    { key: 'admin_session_token', value: adminSessionToken },
    { key: 'admin_session_id', value: adminSessionToken }
  ]);
  const menu = db.table(STORES.MENU);
  const seed = products.map(([id, name]) => makeProduct(id, name));
  if (import.meta.env.VITE_QA_ECOMMERCE_FREE_LOCAL === 'true') {
    // Reload must exercise recovery of the real IndexedDB data, not refill it.
    await db.transaction('rw', menu, async () => {
      const existing = await menu.bulkGet(seed.map(product => product.id));
      const missing = seed.filter((_, index) => !existing[index]);
      if (missing.length) await menu.bulkAdd(missing);
    });
  } else {
    await menu.bulkPut(seed);
  }
  bootStage = 'restore_admin_actor_runtime';
  const grantedActor = await authenticateFixtureAdmin();
  if (grantedActor?.status !== 'granted') throw new Error('Synthetic Admin authentication did not grant ActorRuntime.');
  const staleTargetId = 'loy-r3-stale-target';
  const createStaleTarget = () => ({
    id: staleTargetId,
    items: [],
    total: 10,
    origin: 'local',
    isLockedForCheckout: false,
    createdAt: '2026-12-04T00:00:00.000Z'
  });
  if (!supabaseClient) throw new Error('Synthetic Supabase RPC client unavailable');
  supabaseClient.rpc = rpc;
  bootStage = 'render_store_routes';
  renderFixture();

  async function verifiedAdminUpdateTarget() {
    const check = await requestAdminServiceWorkerUpdateCheck({ force: true });
    const state = getAdminServiceWorkerState();
    if (check.status === 'waiting' && check.waitingBuildId && check.waitingBuildId === state.waitingId) {
      return check.waitingBuildId;
    }
    if (check.status === 'pending' && check.workerIdentityVerified && state.updateId) return state.updateId;
    if (['available', 'uncontrolled'].includes(check.status) && !navigator.serviceWorker?.controller) {
      return check.publishedBuild?.buildId || null;
    }
    return null;
  }

  globalThis.loyR3POS = {
    readEvidence,
    readPrepareProbeState,
    getRuntime: () => getActiveTenantRuntime(),
    getActor: () => actorRuntimeController.getState(),
    getBootstrapEvidence: () => ({ ...bootstrapEvidence }),
    getLastInitiationResult: () => globalThis.__loyR3CheckoutInitiationResult || null,
    getCurrentOrder: () => safeOrder(useActiveOrders.getState().activeOrders.get(useActiveOrders.getState().currentOrderId)),
    recoverLegacyOrder: orderId => recoverEcommercePosConversion({ orderId }),
    readRecoveryOperationalProtection() {
      const actor = actorRuntimeController.capture('pos');
      const canRun = check => { try { check(); return true; } catch { return false; } };
      return {
        pendingLabels: getPendingActorOperations().map(operation => operation.label),
        sessionCloseAllowed: canRun(() => assertActorSessionCanClose({ tenant: actor.tenant, actorKey: actor.actorKey })),
        nextActorAllowed: canRun(() => assertActorOperationalHandoffClear({ tenant: actor.tenant, actorKey: 'staff:fixture-next' })),
        updateBlockReason: getAdminUpdateDraftBlockReason()
      };
    },
    attemptAdminLogoutDuringRecovery: () => useAppStore.getState().logoutAdmin(),
    attemptOperatorSwitchDuringRecovery() {
      const before = actorRuntimeController.getState();
      try { beginActorRuntimeAuthentication('staff'); return { blocked: false }; }
      catch (error) {
        const after = actorRuntimeController.getState();
        return { blocked: error.code === 'ACTOR_HANDOFF_REQUIRED', sameActor: before.actorKey === after.actorKey && after.status === 'granted' };
      }
    },
    async attemptBusinessSwitchDuringRecovery() {
      const before = getActiveTenantRuntime();
      try {
        await assertLocalTenantAccess({ license_key: 'z737-independent-business' }, { reason: 'z737-switch-probe' });
        return { blocked: false };
      } catch (error) {
        const after = getActiveTenantRuntime();
        return { blocked: error.code === 'ACTOR_HANDOFF_PENDING_OPERATIONS', sameDatabase: before?.databaseName === after?.databaseName };
      }
    },
    async attemptPwaUpdateDuringRecovery() {
      if (import.meta.env.VITE_QA_Z737_HOLD !== 'true') throw new Error('QA_OPERATION_HOLD_REQUIRED');
      const { loadPosReadyRuntime } = await import('../../../../src/components/common/PosApplicationBootstrap');
      const runtime = await loadPosReadyRuntime();
      runtime.activate();
      // A protected financial operation must stop the update flow before we
      // look for a waiting worker. A missing/unidentified update target is a
      // separate condition and must not mask the operational guard in QA.
      if (getAdminUpdateDraftBlockReason()) {
        return { blocked: true, code: 'ADMIN_UPDATE_OPERATION_ACTIVE' };
      }
      const target = await verifiedAdminUpdateTarget();
      if (!target) return { blocked: true, code: 'ADMIN_UPDATE_IDENTITY_UNVERIFIED' };
      try { await activateAdminServiceWorkerUpdate(target); return { blocked: false }; }
      catch (error) { return { blocked: error.code === 'ADMIN_UPDATE_OPERATION_ACTIVE', code: error.code || null }; }
    },
    checkAdminUpdate: () => requestAdminServiceWorkerUpdateCheck({ force: true }),
    async attemptAdminUpdateActivation() {
      const target = await verifiedAdminUpdateTarget();
      if (!target) return { blocked: true, code: 'ADMIN_UPDATE_IDENTITY_UNVERIFIED' };
      try { return { activated: await activateAdminServiceWorkerUpdate(target) }; }
      catch (error) { return { blocked: error.code === 'ADMIN_UPDATE_OPERATION_ACTIVE', code: error.code || null }; }
    },
    async readAdminUpdateState() {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const readBuildId = worker => new Promise(resolve => {
        if (!worker || !window.MessageChannel) return resolve(null);
        const channel = new MessageChannel();
        const timer = window.setTimeout(() => { channel.port1.close(); resolve(null); }, 2000);
        channel.port1.onmessage = event => {
          window.clearTimeout(timer);
          channel.port1.close();
          resolve(event.data?.buildId || null);
        };
        worker.postMessage({ type: 'ADMIN_BUILD_INFO' }, [channel.port2]);
      });
      return {
        runningBuildId: APP_BUILD_ID,
        controllerBuildId: await readBuildId(navigator.serviceWorker.controller),
        activeBuildId: await readBuildId(registration?.active),
        waitingBuildId: await readBuildId(registration?.waiting),
        update: getAdminServiceWorkerState(),
        check: getAdminUpdateCheckState()
      };
    },
    async replaceRecoveryLeaseDuringProjection(id) {
      const handle = actorRuntimeController.capture('pos');
      const table = db.table(STORES.FINANCIAL_INTENTS);
      const intent = await table.where('idempotencyKey').equals('ecommerce:' + id.slice(5)).first();
      if (!intent?.recoveryLeaseId || checkoutAttemptRecovery.classifyCheckoutLease(intent) !== 'ACTIVE') throw new Error('QA_EXPECTED_ACTIVE_PROJECTION_LEASE');
      await table.update(intent.id, { recoveryLeaseId: 'z737-replacement', recoveryLeaseUntil: new Date(Date.now() + 60000).toISOString() });
      const { releaseFinancialIntentRecoveryClaim } = await import('../../../../src/services/financial/financialIntentLedger');
      let rejected = false;
      try { await releaseFinancialIntentRecoveryClaim({ intentId: intent.id, leaseId: intent.recoveryLeaseId, actorHandle: handle }); }
      catch (error) { rejected = error.message === 'FINANCIAL_RECOVERY_LEASE_LOST'; }
      return { rejected, leaseId: (await table.get(intent.id)).recoveryLeaseId };
    },
    async replaceAttemptDuringProjection(id) {
      const table = db.table(STORES.SALES);
      const row = await table.get(id);
      if (!row?.checkoutAttemptId || !row?.isLockedForCheckout) throw new Error('QA_EXPECTED_LOCKED_CHECKOUT');
      await table.update(id, { checkoutAttemptId: 'z737-replacement-attempt' });
    },
    loseActorAuthorityDuringRecovery() {
      actorRuntimeController.lock('z737-synthetic-authority-loss');
      return actorRuntimeController.getState().status;
    },
    recoveryPendingLabels: () => getPendingActorOperations().map(operation => operation.label),
    async setRecoveryLeaseForProbe(id, kind) {
      const table = db.table(STORES.FINANCIAL_INTENTS);
      const intent = await table.where('idempotencyKey').equals('ecommerce:' + id.slice(5)).first();
      if (intent?.status !== 'COMPLETED' || !['APPLIED', 'FAILED', 'PENDING'].includes(intent.projectionStatus)) throw new Error('QA_EXPECTED_COMPLETED_INTENT');
      const until = kind === 'invalid' ? 'invalid' : new Date(Date.now() + (kind === 'active' ? 60000 : -60000)).toISOString();
      await table.update(intent.id, { recoveryLeaseId: 'z737-owner', recoveryLeaseUntil: until,
        ...(kind === 'pending' ? { projectionStatus: 'PENDING' } : {}) });
    },
    async readLegacyReview(id) {
      let actorHandle = null;
      try { actorHandle = actorRuntimeController.capture('pos'); } catch { /* authority-loss probes remain readable */ }
      const row = await db.table(STORES.SALES).get(id);
      const active = useActiveOrders.getState().activeOrders.get(id);
      const intent = await db.table(STORES.FINANCIAL_INTENTS).where('idempotencyKey').equals('ecommerce:' + id.slice(5)).first();
      const log = row?.localReceiptId && await db.table(STORES.TRANSACTION_LOG).get(row.localReceiptId);
      return {
        active: Boolean(active), locked: active?.isLockedForCheckout === true,
        status: active?.ecommerceConversionStatus, durable: row?.ecommerceConversionStatus,
        commercialCount: countCommercialOrders(useActiveOrders.getState().activeOrders),
        actorOwnershipPresent: getActorCheckoutOwnerships().some(owner => owner.orderId === id),
        intentStatus: intent?.status, dispatchCount: intent?.dispatchAttemptCount,
        receiptPayloadPresent: Boolean(intent?.responsePayload),
        checkoutAttempt: row?.checkoutAttemptId || null,
        finalizerBindings: actorHandle ? {
          license: Boolean(row?.ecommerceLicenseIdentity && row.ecommerceLicenseIdentity === getEcommercePosContextIdentity()),
          actor: Boolean(row?.ecommerceConversionActorIdentity === actorHandle.actorKey
            && row?.checkoutActorKey === actorHandle.actorKey),
          device: Boolean(row?.deviceId === actorHandle.deviceRef
            && (!row?.checkoutDeviceRef || row.checkoutDeviceRef === actorHandle.deviceRef)),
          tenant: Boolean((!row?.checkoutTenantOpaqueId || row.checkoutTenantOpaqueId === actorHandle.tenant?.opaqueId)
            && (!row?.checkoutTenantDatabaseName || row.checkoutTenantDatabaseName === actorHandle.tenant?.databaseName)),
          claim: Boolean(row?.ecommerceClaimToken && row.ecommerceClaimToken === active?.ecommerceClaimToken),
          attempts: Boolean(row?.checkoutAttemptId && row.checkoutAttemptId === active?.checkoutAttemptId
            && row.checkoutAttemptId === row?.ecommerceCanonicalCheckoutAttemptId
            && row.ecommerceConversionAttemptId === active?.ecommerceConversionAttemptId),
          orderIdentity: Boolean(row?.id === id && row.origin === 'ecommerce' && row.ecommerceOrderId === id.slice(5)),
          legacyMode: Boolean(!row?.ecommerceCloudAuthorityGeneration && !row?.ecommerceCloudAuthorityState
            && !row?.ecommerceLocalConfirmationOnly && row?.ecommerceSaleExecutionMode !== 'local'
            && !row?.ecommerceFinancialReview && !row?.ecommerceFinancialReviewGeneration
            && !row?.ecommerceFinancialReviewState && !row?.checkoutEcommerceReview
            && !row?.ecommerceFinancialReviewFence && !row?.ecommerceFinancialReviewPersistencePending),
          intentActor: Boolean(intent?.originActorKey === actorHandle.actorKey),
          intentDevice: Boolean(intent?.originDeviceRef === actorHandle.deviceRef),
          intentTenant: Boolean(intent?.originTenantOpaqueId === actorHandle.tenant?.opaqueId
            && intent?.originTenantDatabaseName === actorHandle.tenant?.databaseName),
          intentRequest: Boolean(intent?.requestPayload?.sale?.local_sale_id === id
            && intent?.requestPayload?.sale?.metadata?.ecommerceConversionKey === `ecommerce:${id.slice(5)}`),
          checkoutEvidence: Boolean((!row?.checkoutFinancialIntentId || row.checkoutFinancialIntentId === intent?.id)
            && (!row?.checkoutFinancialIdempotencyKey || row.checkoutFinancialIdempotencyKey === intent?.idempotencyKey)
            && (!row?.checkoutSaleTimestamp || !intent?.requestPayload?.sale?.sold_at
              || Date.parse(row.checkoutSaleTimestamp) === Date.parse(intent.requestPayload.sale.sold_at)))
        } : null,
        leaseId: intent?.recoveryLeaseId || null, leaseUntil: intent?.recoveryLeaseUntil || null,
        projection: intent?.projectionStatus, saleStatus: row?.status, folio: row?.folio,
        operationId: intent?.responsePayload?.cloudSyncEnvelope?.operation?.operation_id,
        receiptContent: intent?.status === 'COMPLETED' ? await digest(canonicalJsonV1(Object.fromEntries(
          Object.entries(intent.responsePayload || {}).filter(([key]) => key !== 'cloudSyncEnvelope')
        ))) : null,
        receipt: intent?.status === 'COMPLETED'
          ? await digest(JSON.stringify([intent.id, intent.requestHash, intent.responsePayload]))
          : log?.status === 'COMPLETED' && log.type === 'SALE' && log.saleId === id && await digest(JSON.stringify(log))
      };
    },
    async prepareProjectedPendingReceiptPwaScenario(id) {
      const actorHandle = actorRuntimeController.capture('pos');
      const intent = await db.table(STORES.FINANCIAL_INTENTS)
        .where('idempotencyKey').equals('ecommerce:' + id.slice(5)).first();
      if (intent?.status !== 'PENDING_RECEIPT' || intent.responsePayload
        || intent.requestPayload?.sale?.local_sale_id !== id || intent.dispatchAttemptCount !== 1) {
        throw new Error('QA_EXPECTED_REAL_PENDING_ECOMMERCE_RECEIPT');
      }
      const receipt = await getFinancialIntentReceiptForRecovery({ intent, licenseKey, actorHandle });
      actorHandle.assertCurrent('pos');
      if (receipt?.status !== 'COMPLETED' || receipt.result?.success !== true
        || receipt.result.sale?.id !== id || receipt.result.sale?.status !== 'closed'
        || receipt.cloudSyncEnvelope?.operation?.operation_id === null
        || receipt.cloudSyncEnvelope?.operation?.operation_id === undefined
        || receipt.cloudSyncEnvelope.operation.request_hash !== intent.requestHash
        || receipt.cloudSyncEnvelope.operation.idempotency_key !== intent.idempotencyKey) {
        throw new Error('QA_EXPECTED_POSITIVE_FIN01_RECEIPT');
      }
      const responsePayload = { ...receipt.result, cloudSyncEnvelope: receipt.cloudSyncEnvelope };
      await applySalesFinancialResponseProjection({
        operationType: intent.operationType,
        requestPayload: intent.requestPayload,
        responsePayload,
        intent,
        actorHandle
      });
      actorHandle.assertCurrent('pos');
      const order = useActiveOrders.getState().activeOrders.get(id);
      if (!order) throw new Error('QA_EXPECTED_ACTIVE_ECOMMERCE_TAB');
      const remote = await getEcommercePosConversionRemoteState({ order });
      actorHandle.assertCurrent('pos');
      if (remote?.success !== true || remote.conversionStatus !== 'completed' || remote.convertedSaleId !== id) {
        throw new Error('QA_EXPECTED_REMOTE_COMPLETED_ECOMMERCE_CONVERSION');
      }
      const moved = ecommercePosConversionServiceInternals.moveRecoveredSaleToConfirmationPending({
        orderId: id, saleId: id, remote
      });
      const projected = await db.table(STORES.SALES).get(id);
      const stillPending = await db.table(STORES.FINANCIAL_INTENTS).get(intent.id);
      if (!moved?.success || projected?.status !== 'closed' || projected?.sourceMode !== 'cloud_committed'
        || stillPending?.status !== 'PENDING_RECEIPT' || stillPending?.responsePayload) {
        throw new Error('QA_PROJECTED_RECEIPT_PENDING_SCENARIO_INVALID');
      }
      return {
        receiptStatus: receipt.status,
        receiptOperationId: receipt.cloudSyncEnvelope.operation.operation_id,
        saleId: projected.id,
        saleStatus: projected.status,
        conversionStatus: remote.conversionStatus,
        activeStatus: useActiveOrders.getState().activeOrders.get(id)?.ecommerceConversionStatus || null,
        intentStatus: stillPending.status,
        financialDispatchCount: stillPending.dispatchAttemptCount,
        operationProjectedThroughProductionProjector: true
      };
    },
    async exportProjectedPendingReceiptPwaScenario(id) {
      const sale = await db.table(STORES.SALES).get(id);
      const intent = await db.table(STORES.FINANCIAL_INTENTS)
        .where('idempotencyKey').equals('ecommerce:' + id.slice(5)).first();
      const activeOrder = useActiveOrders.getState().activeOrders.get(id);
      if (!sale || intent?.status !== 'PENDING_RECEIPT' || !activeOrder?.isLockedForCheckout) {
        throw new Error('QA_EXPECTED_PROJECTED_PENDING_RECEIPT_SNAPSHOT');
      }
      const transactionLog = sale.localReceiptId
        ? await db.table(STORES.TRANSACTION_LOG).get(sale.localReceiptId) : null;
      return {
        sale: JSON.parse(JSON.stringify(sale)),
        intent: JSON.parse(JSON.stringify(intent)),
        activeOrder: JSON.parse(JSON.stringify(activeOrder)),
        ...(transactionLog ? { transactionLog: JSON.parse(JSON.stringify(transactionLog)) } : {})
      };
    },
    async importProjectedPendingReceiptPwaScenario(snapshot) {
      const actorHandle = actorRuntimeController.capture('pos');
      if (!snapshot?.sale?.id || snapshot.sale.origin !== 'ecommerce'
        || snapshot.intent?.status !== 'PENDING_RECEIPT'
        || snapshot.intent.requestPayload?.sale?.local_sale_id !== snapshot.sale.id
        || snapshot.activeOrder?.id !== snapshot.sale.id || snapshot.activeOrder.isLockedForCheckout !== true) {
        throw new Error('QA_INVALID_PROJECTED_PENDING_RECEIPT_SNAPSHOT');
      }
      const sales = db.table(STORES.SALES);
      const intents = db.table(STORES.FINANCIAL_INTENTS);
      const logs = db.table(STORES.TRANSACTION_LOG);
      await db.transaction('rw', sales, intents, logs, async () => {
        await sales.put(snapshot.sale);
        await intents.put(snapshot.intent);
        if (snapshot.transactionLog) await logs.put(snapshot.transactionLog);
      });
      actorHandle.assertCurrent('pos');
      const state = useActiveOrders.getState();
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(snapshot.activeOrder.id, snapshot.activeOrder);
      useActiveOrders.setState({ activeOrders, currentOrderId: snapshot.activeOrder.id, isCurrentOrderLocked: true });
      const imported = await globalThis.loyR3POS.readLegacyReview(snapshot.sale.id);
      if (!imported.active || !imported.locked || imported.intentStatus !== 'PENDING_RECEIPT'
        || imported.saleStatus !== 'closed') throw new Error('QA_PROJECTED_PENDING_RECEIPT_IMPORT_FAILED');
      return imported;
    },
    getOrder: (orderId) => safeOrder(useActiveOrders.getState().activeOrders.get(orderId)),
    async openCajaForProbe() {
      const current = await cashRepository.getCurrentCashSession({ force: true });
      const currentSession = current?.cashSession;
      if (current?.success !== false
        && (currentSession?.estado === 'abierta' || currentSession?.status === 'open')) return true;
      const result = await cashRepository.openCashSession({ montoInicial: '0' });
      if (result?.success !== true || !result.cashSession) {
        throw new Error(result?.code || 'QA_CASH_OPEN_FAILED');
      }
      return true;
    },
    async seedOfflineExistingCartForProbe() {
      const state = useActiveOrders.getState();
      let orderId = state.currentOrderId;
      const current = orderId ? state.activeOrders.get(orderId) : null;
      if (!current || current.items?.length) orderId = state.createOrder();
      if (!orderId) throw new Error('QA_OFFLINE_CART_CREATE_FAILED');
      const item = { ...makeProduct('loy-r3-product-sale', 'LOY R3 sale product'), quantity: 1 };
      const updated = await useActiveOrders.getState().updateOrderItems(orderId, [item]);
      if (updated?.success === false) throw new Error(updated.code || 'QA_OFFLINE_CART_UPDATE_FAILED');
      return orderId;
    },
    setSingleCommercialOrderMode() {
      useAppStore.setState({ enableMultipleOrders: false });
      const state = useActiveOrders.getState();
      const activeOrders = new Map(state.activeOrders);
      activeOrders.delete(staleTargetId);
      useActiveOrders.setState({
        activeOrders,
        currentOrderId: activeOrders.has(state.currentOrderId) ? state.currentOrderId : null,
        isCurrentOrderLocked: false
      });
      return countCommercialOrders(activeOrders);
    },
    seedStaleTarget() {
      const activeOrders = new Map(useActiveOrders.getState().activeOrders);
      activeOrders.set(staleTargetId, createStaleTarget());
      useActiveOrders.setState({ activeOrders });
      return staleTargetId;
    },
    async getLocalSaleReceiptId(orderId) {
      return (await db.table(STORES.SALES).get(orderId))?.localReceiptId;
    },
    async readLocalSaleEffects(orderId, productId) {
      const sales = (await db.table(STORES.SALES).toArray()).filter(row => row.status === 'closed');
      const cash = (await db.table(STORES.CAJAS).toArray()).filter(row => row.estado === 'abierta');
      const projections = await Promise.all(cash.map(session => loadCashSessionProjection(db, session)));
      const cashSales = projections.flatMap(projection => projection.movements.filter(row => row.tipo === 'venta'));
      const inventoryEvents = await db.table(STORES.INVENTORY_EVENTS).where('saleId').equals(orderId).toArray();
      const product = await db.table(STORES.MENU).get(productId);
      return {
        sales: sales.map(row => ({ id: row.id, total: row.total, ecommerceOrderId: row.ecommerceOrderId })),
        cash: cash.map(row => ({ id: row.id, opening: Number(row.monto_inicial) })),
        cashSales: cashSales.map(row => ({ amount: Number(row.monto), saleId: row.saleId })),
        inventoryEvents: inventoryEvents.length,
        stock: Number(product?.stock),
        intents: (await db.table(STORES.FINANCIAL_INTENTS).toArray()).filter(intent =>
          intent.requestPayload?.sale?.local_sale_id === orderId).length
      };
    },
    async readDirectBlockedProbe(orderId) {
      const sales = db.table(STORES.SALES), intents = db.table(STORES.FINANCIAL_INTENTS);
      const { row, intent } = await db.transaction('r', sales, intents, async () => {
        const row = await sales.get(orderId);
        return { row, intent: row?.checkoutFinancialIntentId ? await intents.get(row.checkoutFinancialIntentId) : null };
      });
      const state = useActiveOrders.getState();
      const active = state.activeOrders.get(orderId);
      const actor = actorRuntimeController.capture('pos');
      const canRun = check => { try { check(); return true; } catch { return false; } };
      return {
        actorOwnershipPresent: getActorCheckoutOwnerships().some(ownership => ownership.orderId === orderId),
        sessionCloseAllowed: canRun(() => assertActorSessionCanClose({tenant:actor.tenant,actorKey:actor.actorKey})),
        nextActorAllowed: canRun(() => assertActorOperationalHandoffClear({tenant:actor.tenant,actorKey:'staff:fixture-next-cashier'})),
        updateCheckoutLocked: getAdminUpdateCartState().checkoutLocked,
        durableLocked: row?.isLockedForCheckout === true,
        durableParked: Boolean(row?.checkoutAttemptId && row.checkoutParkedAttemptId === row.checkoutAttemptId),
        activeParked: isCommerciallyParkedCheckout(active),
        // Compare all synthetic persisted fields except the one commercial marker.
        orderFingerprint: row ? await digest(JSON.stringify({ ...row, checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null, checkoutContinuityVersion: null })) : null,
        intentFingerprint: intent ? await digest(JSON.stringify(intent)) : null,
        intentStatus: intent?.status ?? null,
        receiptStatus: intent?.lastReceiptStatus ?? null,
        dispatchCount: intent?.dispatchAttemptCount ?? null,
        receiptPresent: Boolean(intent?.responsePayload),
        idempotencyKey: intent?.idempotencyKey ?? null,
        commercialCount: countCommercialOrders(state.activeOrders),
        selectedOrderId: state.currentOrderId,
        multipleOrdersEnabled: useAppStore.getState().enableMultipleOrders === true
      };
    },
    async simulatePrePatchDirectBlockedMarker(orderId, futureConflict = false) {
      // Disposable browser fixture ONLY. A genuine rejected SQL dispatch has
      // already produced the protected order and ledger. Remove only the new
      // commercial marker to reproduce the old persisted shape; never change
      // financial status, bindings, payload, receipt, stock or cash.
      const handle = actorRuntimeController.capture('pos');
      const sales = db.table(STORES.SALES), intents = db.table(STORES.FINANCIAL_INTENTS);
      await db.transaction('rw', sales, intents, async () => {
        const row = await sales.get(orderId);
        if (!checkoutAttemptRecovery.ownsDurableCheckout(row, row?.checkoutAttemptId, handle)
          || !row.checkoutFinancialIntentId || row.checkoutParkedAttemptId !== row.checkoutAttemptId) {
          throw new Error('QA_EXPECTED_OWNED_PARKED_DIRECT_CHECKOUT');
        }
        const intent = await intents.get(row.checkoutFinancialIntentId);
        if (intent?.status !== (futureConflict?'CONFLICT':'BLOCKED') || intent.lastReceiptStatus !== (futureConflict?'CONFLICT':'BLOCKED')
          || intent.dispatchAttemptCount !== 1 || intent.responsePayload
          || intent.idempotencyKey !== row.checkoutFinancialIdempotencyKey
          || intent.requestPayload?.sale?.local_sale_id !== orderId) {
          throw new Error('QA_EXPECTED_EXACT_HISTORICAL_BLOCKED_INTENT');
        }
        handle.assertCurrent('pos');
        if (await sales.update(orderId, { checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null, ...(futureConflict?{}:{checkoutContinuityVersion:null}) }) !== 1) throw new Error('QA_HISTORICAL_MARKER_NOT_RESET');
        handle.assertCurrent('pos');
      });
    },
    async readOrderEvidence(orderId) {
      const active = useActiveOrders.getState().activeOrders.get(orderId) || null;
      const durable = await db.table(STORES.SALES).get(orderId);
      return { active: safeOrder(active), durable: durable ? safeOrder(durable) : null };
    },
    switchOrder: (orderId) => useActiveOrders.getState().switchOrder(orderId),
    async createLocalPrepaymentWithRemoteIdle(orderId) {
      const active = useActiveOrders.getState().activeOrders.get(orderId);
      if (!active || active.origin !== 'ecommerce') throw new Error('QA_ECOMMERCE_ORDER_REQUIRED');
      const remote = await getEcommercePosConversionRemoteState({ order: active, licenseDetails });
      if (remote.success !== true || remote.conversionStatus !== 'idle') {
        throw new Error('QA_REMOTE_CONVERSION_MUST_BE_IDLE');
      }
      const state = useAppStore.getState();
      const contextIdentity = getEcommercePosContextIdentity(state);
      const actorIdentity = getEcommerceActorIdentity(state);
      const snapshotResult = buildEcommerceCheckoutSnapshot({
        ...active,
        ecommerceConversionStatus: 'idle',
        ecommerceConvertedSaleId: null
      }, {
        contextIdentity,
        permissionsAllowed: canPrepareEcommercePosDraft(state),
        claimOwned: remote.claimOwned === true && remote.claimValid === true,
        inventoryFresh: true,
        remoteContractVersion: remote.remoteContractVersion,
        actorIdentity,
        claimIdentity: getEcommerceClaimIdentity(active)
      });
      if (!snapshotResult.eligible) throw new Error(`QA_SNAPSHOT_INELIGIBLE:${snapshotResult.code}`);
      const attemptId = 'qa-local-prepayment-idle-attempt';
      const checkoutAttemptId = 'qa-local-prepayment-idle-checkout';
      const diagnosticAuthority = getEcommerceCheckoutAuthority({
        order: { ...active, ecommerceConversionAttemptId: attemptId, ecommerceCheckoutSnapshot: snapshotResult.snapshot },
        remote: { ...remote, conversionStatus: 'idle', conversionKey: null },
        phase: 'resume'
      });
      const diagnosticOrder = {
        ...active,
        ecommerceConversionStatus: 'payment_pending',
        ecommerceConversionAttemptId: attemptId,
        ecommerceConversionActorIdentity: actorIdentity,
        ecommerceCheckoutSnapshot: snapshotResult.snapshot
      };
      const patch = {
        ecommerceConversionStatus: 'payment_pending',
        ecommerceCheckoutLifecycleVersion: 1,
        ecommercePaymentConfirmedAt: null,
        ecommerceConversionAttemptId: attemptId,
        ecommerceConversionActorIdentity: actorIdentity,
        ecommerceCheckoutSnapshot: snapshotResult.snapshot,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED',
        ecommerceCheckoutGateMessage: getRemoteOwnershipFailureMessage(diagnosticAuthority.failureFields),
        ecommerceCheckoutDiagnostic: buildEcommerceCheckoutDiagnostic({
          phase: 'qa_local_prepayment_divergence', order: diagnosticOrder, remote,
          failureFields: diagnosticAuthority.failureFields, classification: diagnosticAuthority.classification
        }),
        ecommerceRemoteContractVersion: remote.remoteContractVersion,
        ecommerceRemoteConversionStatus: 'idle',
        ecommerceRemoteConversionAttemptId: null,
        ecommerceRemoteReservedSaleId: null,
        ecommerceRemoteConversionKey: null,
        ecommerceRemoteResponseCode: null,
        ecommerceRemoteDraftStatus: remote.draftStatus,
        ecommerceRemoteOrderStatus: remote.orderStatus,
        ecommerceRemoteStateVerifiedAt: new Date().toISOString(),
        ecommerceRemoteClaimOwned: remote.claimOwned === true,
        ecommerceRemoteClaimValid: remote.claimValid === true,
        ecommerceRemoteConversionOwned: false,
        ecommerceCheckoutLockAttemptId: attemptId,
        ecommerceCheckoutLockActorIdentity: actorIdentity,
        ecommerceCanonicalCheckoutAttemptId: checkoutAttemptId,
        checkoutAttemptId,
        checkoutActorKey: actorIdentity,
        isLockedForCheckout: true
      };
      const activeOrders = new Map(useActiveOrders.getState().activeOrders);
      activeOrders.set(orderId, { ...active, ...patch });
      useActiveOrders.setState({ activeOrders });
      // This scenario represents a local prepayment that already survived a reload.
      // `update` silently does nothing when the prepared ecommerce draft has no
      // local SALES row yet, so seed the durable synthetic order explicitly.
      await db.table(STORES.SALES).put({ ...active, ...patch });
      return { remoteStatus: remote.conversionStatus, localOrder: safeOrder(activeOrders.get(orderId)) };
    },
    staleTargetId,
    shutdown() { posRoot.unmount(); }
  };
  if (import.meta.env.VITE_QA_PWA_PAIR === 'true') {
    const { loadPosReadyRuntime } = await import('../../../../src/components/common/PosApplicationBootstrap');
    const runtime = await loadPosReadyRuntime();
    runtime.activate();
    await startAdminServiceWorker();
    startAdminServiceWorkerUpdateMonitor();
    await requestAdminServiceWorkerUpdateCheck({ force: true });
  }
  const trace = globalThis.__loyR4PreparationTrace;
  if (trace?.historicalOrderId && !globalThis.__loyR4ActiveOrderTraceSubscribed) {
    globalThis.__loyR4ActiveOrderTraceSubscribed = true;
    useActiveOrders.subscribe((state, previous) => {
      const historicalDraftId = `ecom-${globalThis.__loyR4PreparationTrace?.historicalOrderId || ''}`;
      if (historicalDraftId === 'ecom-') return;
      const before = previous.activeOrders.get(historicalDraftId) || null;
      const after = state.activeOrders.get(historicalDraftId) || null;
      const beforeProtected = before?.ecommerceFinancialReviewState === 'review_protected';
      const afterProtected = after?.ecommerceFinancialReviewState === 'review_protected';
      if (Boolean(before) !== Boolean(after) || beforeProtected !== afterProtected) {
        globalThis.__loyR4PreparationTrace?.events.push({ stage: 'active_order_state_change',
          beforePresent: Boolean(before), beforeProtected, afterPresent: Boolean(after), afterProtected });
      }
    });
  }
  await writeEvidence();
};

boot().catch((error) => {
  globalThis.loyR3POSError = JSON.stringify({
    stage: bootStage,
    code: error?.code || null,
    offlineAuthorizationReason: error?.details?.offlineAuthorizationReason || null,
    actorStatus: actorRuntimeController.getState()?.status || null
  });
  document.getElementById('qa-evidence').textContent = globalThis.loyR3POSError;
});
