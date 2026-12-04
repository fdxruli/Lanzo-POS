import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import PosPage from '../../../../src/pages/PosPage';
import { useAppStore } from '../../../../src/store/useAppStore';
import { useActiveOrders } from '../../../../src/hooks/pos/useActiveOrders';
import { usePosCatalogStore } from '../../../../src/store/usePosCatalogStore';
import { db, STORES } from '../../../../src/services/db/dexie';
import { openTenantRuntime, getActiveTenantRuntime } from '../../../../src/services/db/tenantRuntimeRouter';
import { resolveActiveTenantIdentity } from '../../../../src/services/tenant/localTenantGuard';
import { localTenantAccessController } from '../../../../src/services/tenant/localTenantPolicy';
import { actorRuntimeController } from '../../../../src/services/auth/actorRuntimeController';
import { supabaseClient } from '../../../../src/services/supabase';
import { acceptEcommerceOrder, getEcommerceOrder } from '../../../../src/services/ecommerce/ecommerceOrderService';
import { prepareEcommerceOrderPosDraft } from '../../../../src/services/ecommerce/ecommercePosDraftService';
import { getEcommerceClaimIdentity } from '../../../../src/services/ecommerce/ecommercePosConversionService';
import { installEcommercePosActiveOrderGuards } from '../../../../src/services/ecommerce/installEcommercePosActiveOrderGuards';

const licenseKey = 'lab-license-a';
const tenantId = '00000000-0000-0000-0000-000000000001';
const deviceRef = 'lab-device-a';
const actorId = '00000000-0000-0000-0000-0000000000aa';
const features = {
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
};
const posRoot = createRoot(document.getElementById('qa-pos'));
const controlRoot = createRoot(document.getElementById('qa-controls'));
const rpcFailures = [];
const orderIds = [
  'ef000000-0000-4000-8000-000000000121',
  'ef000000-0000-4000-8000-000000000122',
  'ef000000-0000-4000-8000-000000000123',
  'ef000000-0000-4000-8000-000000000124',
  'ef000000-0000-4000-8000-000000000125',
  'ef000000-0000-4000-8000-000000000126'
];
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

const setActor = () => {
  actorRuntimeController.lock('loy_r3_pos_fixture');
  actorRuntimeController.beginAuthentication({ actorType: 'admin', deviceRef });
  return actorRuntimeController.grant({
    actorType: 'admin', actorId, sessionId: 'lab-admin-session', permissions: ['*'],
    tenantOpaqueId: getActiveTenantRuntime().opaqueId,
    deviceRef,
    authorizationExpiresAt: new Date(Date.now() + 600_000).toISOString()
  });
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
  categoryId: null,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z'
});

const renderFixture = () => {
  const actor = actorRuntimeController.getState();
  document.getElementById('qa-actor').textContent = `${actor.actorKey || 'locked'} / ${actor.sessionId || 'no-session'}`;
  controlRoot.render(<div>
    {orderIds.map((orderId) => <button type="button" key={orderId} onClick={() => void globalThis.loyR3POS.acceptAndPrepare(orderId)}>
      Aceptar y preparar pedido {orderId.slice(-3)}
    </button>)}
  </div>);
  posRoot.render(<MemoryRouter><PosPage /></MemoryRouter>);
};

const acceptAndPrepare = async (orderId) => {
  const licenseDetails = useAppStore.getState().licenseDetails;
  const accepted = await acceptEcommerceOrder({ licenseDetails, orderId });
  if (accepted?.success !== true) return accepted;
  const canonical = await getEcommerceOrder({ licenseDetails, orderId });
  if (canonical?.success !== true) return canonical;
  const prepared = await prepareEcommerceOrderPosDraft({ order: canonical.order });
  await writeEvidence();
  return { accepted: accepted.success, canonicalOrderId: canonical.order.id, ...prepared };
};

const safeOrder = (order) => order ? ({
  id: order.id,
  items: order.items,
  origin: order.origin,
  ecommerceOrderId: order.ecommerceOrderId,
  ecommerceDraftStatus: order.ecommerceDraftStatus,
  ecommerceCheckoutInitiationStatus: order.ecommerceCheckoutInitiationStatus || null,
  ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
  ecommerceClaimIdentity: getEcommerceClaimIdentity(order),
  ecommerceConversionStatus: order.ecommerceConversionStatus || null,
  ecommerceCheckoutLifecycleVersion: order.ecommerceCheckoutLifecycleVersion,
  ecommercePaymentConfirmedAt: order.ecommercePaymentConfirmedAt || null,
  ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
  ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
  ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
  ecommerceCheckoutSnapshot: order.ecommerceCheckoutSnapshot,
  ecommerceCanonicalCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId,
  ecommerceRemoteConversionStatus: order.ecommerceRemoteConversionStatus,
  expectedSubtotal: order.expectedSubtotal,
  expectedTotal: order.expectedTotal,
  total: order.total,
  isLockedForCheckout: order.isLockedForCheckout,
  checkoutAttemptId: order.checkoutAttemptId,
  checkoutFinancialIntentId: order.checkoutFinancialIntentId || null,
  checkoutFinancialIdempotencyKey: order.checkoutFinancialIdempotencyKey || null
}) : null;

async function readEvidence() {
  const state = useActiveOrders.getState();
  const activeOrder = state.activeOrders.get(state.currentOrderId) || null;
  const durable = activeOrder?.id ? await db.table(STORES.SALES).get(activeOrder.id) : null;
  const intents = await db.table(STORES.FINANCIAL_INTENTS).toArray();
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
    durableOrder: durable ? safeOrder(durable) : null,
    intents: relevant,
    rpcFailures: [...rpcFailures]
  };
  document.getElementById('qa-evidence').textContent = JSON.stringify(answer, null, 2);
  return answer;
}

async function writeEvidence() { return readEvidence(); }

const boot = async () => {
  if (location.hostname !== '127.0.0.1') throw new Error('Loopback browser required');
  localStorage.setItem('lanzo_device_id', deviceRef);
  const identity = await resolveActiveTenantIdentity(licenseKey);
  localTenantAccessController.enable('loy_r3_pos_browser_qa');
  localTenantAccessController.grant(identity, 'loy_r3_pos_browser_qa');
  await openTenantRuntime(identity);
  useAppStore.setState({
    enableMultipleOrders: false,
    currentDeviceRole: 'admin',
    currentAdminUser: { id: actorId, display_name: 'Synthetic Farmacia MUSE QA admin' },
    companyProfile: { id: 'loy-r3-farmacia-muse-qa', name: 'FARMACIA MUSE QA — synthetic R3', business_type: ['farmacia'] },
    licenseDetails: { license_key: licenseKey, valid: true, plan: 'pro', admin_user: { id: actorId }, features }
  });
  await db.table(STORES.SYNC_CACHE).bulkPut([
    { key: 'device_security_token', value: 'lab-device-token-a' },
    { key: 'admin_session_token', value: 'lab-admin-session' },
    { key: 'admin_session_id', value: 'lab-admin-session' }
  ]);
  await db.table(STORES.MENU).bulkPut(products.map(([id, name]) => makeProduct(id, name)));
  await useActiveOrders.persist.rehydrate();
  const staleTargetId = 'loy-r3-stale-target';
  const activeOrders = new Map(useActiveOrders.getState().activeOrders);
  activeOrders.set(staleTargetId, {
    id: staleTargetId,
    items: [],
    total: 10,
    origin: 'local',
    isLockedForCheckout: false,
    createdAt: '2026-12-04T00:00:00.000Z'
  });
  useActiveOrders.setState({ activeOrders });
  if (!supabaseClient) throw new Error('Synthetic Supabase RPC client unavailable');
  supabaseClient.rpc = rpc;
  setActor();
  installEcommercePosActiveOrderGuards();
  renderFixture();

  globalThis.loyR3POS = {
    acceptAndPrepare,
    readEvidence,
    getRuntime: () => getActiveTenantRuntime(),
    getActor: () => actorRuntimeController.getState(),
    getLastInitiationResult: () => globalThis.__loyR3CheckoutInitiationResult || null,
    getCurrentOrder: () => safeOrder(useActiveOrders.getState().activeOrders.get(useActiveOrders.getState().currentOrderId)),
    getOrder: (orderId) => safeOrder(useActiveOrders.getState().activeOrders.get(orderId)),
    switchOrder: (orderId) => useActiveOrders.getState().switchOrder(orderId),
    staleTargetId,
    orderIds: [...orderIds],
    shutdown() { posRoot.unmount(); controlRoot.unmount(); }
  };
  await writeEvidence();
};

boot().catch((error) => {
  globalThis.loyR3POSError = String(error?.stack || error);
  document.getElementById('qa-evidence').textContent = globalThis.loyR3POSError;
});
