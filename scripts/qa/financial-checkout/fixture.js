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
import { withOrderTotals } from '../../../src/services/sales/orderTotals';
import { useActiveOrders } from '../../../src/hooks/pos/useActiveOrders';
import { countCommercialOrders } from '../../../src/services/financial/checkoutAttemptRecovery';
import { supabaseClient } from '../../../src/services/supabase';
import { posSyncOrchestrator } from '../../../src/services/sync/posSyncOrchestrator';
import { registerSalesCloudSyncHandler } from '../../../src/services/salesCloud/salesCloudSyncHandler';
import { salesCloudShadowService } from '../../../src/services/salesCloud/salesCloudShadowService';
import { salesCloudCashierService, salesCloudCashierServiceInternals } from '../../../src/services/salesCloud/salesCloudCashierService';
import { financialProjectionRegistryInternals } from '../../../src/services/financial/financialProjectionRegistry';

const wrapFinancialProjectionHandlers = () => {
  for (const [operationType, originalProjection] of financialProjectionRegistryInternals.handlers) {
    if (originalProjection.qaWrapped) continue;
    const wrappedProjection = async (...args) => {
      try { return await originalProjection(...args); }
      catch (error) {
        globalThis.qaProjectionFailures ||= [];
        globalThis.qaProjectionFailures.push({ operationType, name: String(error?.name || 'Error').slice(0, 40),
          code: String(error?.code || '').slice(0, 80), message: String(error?.message || '').slice(0, 160) });
        throw error;
      }
    };
    wrappedProjection.qaWrapped = true;
    financialProjectionRegistryInternals.handlers.set(operationType, wrappedProjection);
  }
};
wrapFinancialProjectionHandlers();

const licenseKey = 'synthetic-shadow-license';
const station = 'local:device:financial-browser';
const product = { id: 'qa-item', name: 'Producto QA', price: '100', cost: '0', stock: 10, trackStock: true };
const cloudStationId = 'cash_station_device_00000000-0000-4000-8000-000000000001';
const cloudCashSession = {
  id: 'qa-cloud-cash-session', status: 'open', estado: 'abierta',
  actor_key: 'admin:qa', cash_station_id: cloudStationId, opening_amount: '1000',
  opened_at: '2026-11-28T12:00:00.000Z'
};

const createFinancialQaTransport = ({ walletScenario = false } = {}) => {
  const calls = [];
  const dispatches = [];
  const receipts = [];
  const remoteFinancial = new Map();
  const shadowAttempts = new Map();
  const remoteShadow = new Map();
  let loseNextCloudResponse = false;
  let rejectNextDiscount = false;
  let financialReceiptAvailable = false;
  const envelope = (name, args, payload, operationType = null) => ({
    contract_version: 2,
    tenant_id: 'tenant-financial-qa',
    endpoint: name,
    family: 'financial_operations',
    customer_projection_scope: 'OPERATION_RESULT',
    payload,
    customer_projections: [],
    operation: {
      idempotency_key: args.p_idempotency_key,
      request_hash: args.p_request_hash,
      operation_type: operationType || args.p_operation_type || null
    }
  });
  const executeFinancial = (args) => {
    const request = args.p_request || {};
    const localSaleId = request.sale?.local_sale_id || request.sale?.id;
    if (!localSaleId || !args.p_idempotency_key || !args.p_request_hash) {
      throw new Error('QA_FINANCIAL_REQUEST_IDENTITY_MISSING');
    }
    const prior = remoteFinancial.get(args.p_idempotency_key);
    if (prior && prior.hash !== args.p_request_hash) {
      return { data: envelope('pos_execute_financial_operation_v2', args, {
        success: false, code: 'IDEMPOTENCY_CONFLICT'
      }, args.p_operation_type), error: null };
    }
    dispatches.push({
      saleId: localSaleId,
      idempotencyKey: args.p_idempotency_key,
      requestHash: args.p_request_hash,
      operationType: args.p_operation_type,
      request: structuredClone(request)
    });
    if (!prior && rejectNextDiscount) {
      rejectNextDiscount = false;
      return { data: null, error: {
        code: 'P0001',
        message: 'DISCOUNT_REASON_REQUIRED',
        details: 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1'
      } };
    }
    const result = prior?.result || (() => {
      const remoteId = `remote-${localSaleId}`;
      const sale = {
        ...request.sale,
        id: remoteId,
        local_sale_id: localSaleId,
        status: 'closed',
        source_mode: 'cloud_committed',
        pos_folio: `QA-${String(remoteFinancial.size + 1).padStart(6, "0")}`,
        effects_status: 'payment_recorded',
        inventory_effect_status: 'not_applied',
        cash_session_id: request.cash_session_id || cloudCashSession.id,
        server_version: 1
      };
      const items = (request.items || []).map((item, index) => ({
        ...item, id: `${remoteId}-item-${index + 1}`, sale_id: remoteId
      }));
      const payments = (request.payments || []).map((payment, index) => ({
        ...payment, id: `${remoteId}-payment-${index + 1}`, sale_id: remoteId
      }));
      return { success: true, sale, items, payments };
    })();
    remoteFinancial.set(args.p_idempotency_key, { hash: args.p_request_hash, result });
    if (loseNextCloudResponse) {
      loseNextCloudResponse = false;
      return { data: null, error: new TypeError('Failed to fetch') };
    }
    return {
      data: envelope('pos_execute_financial_operation_v2', args, result, args.p_operation_type),
      error: null
    };
  };
  const rpc = (name, args = {}) => {
    const request = Promise.resolve().then(() => {
      calls.push({ name, args: structuredClone(args) });
      if (name === 'pos_fin01_sync_contract_v1') return { data: {
        contract_version: 2, tenant_id: 'tenant-financial-qa', server_status: 'SUPPORTED',
        endpoint_families: ['financial_operations'],
        endpoints: ['pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2'],
        capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'financial_operation_result_v1', ...(walletScenario ? ['loyalty_wallet_v1'] : [])]
      }, error: null };
      if (walletScenario && name === 'pos_loyalty_customer_summary_v1') return { data: {
        success: true, available: true, program_status: 'active', can_redeem: true,
        spendable_balance: 6, minimum_available_balance: 1, policy_version: 1,
        policy: { redemption_enabled: true, maximum_redemption_percent: 20,
          excluded_product_ids: [], excluded_category_ids: [], excluded_laboratory_ids: [] }
      }, error: null };
      if (name === 'pos_get_cash_station_state') return { data: {
        cash_station: { id: cloudStationId },
        station_open_cash_session: cloudCashSession,
        actor_key: 'admin:qa'
      }, error: null };
      if (name === 'pos_get_current_cash_session') return { data: {
        cash_station: { id: cloudStationId },
        cash_session: cloudCashSession,
        station_open_cash_session: cloudCashSession,
        actor_key: 'admin:qa'
      }, error: null };
      if (name === 'pos_execute_financial_operation_v2') return executeFinancial(args);
      if (name === 'pos_get_financial_operation_receipt_v2') {
        receipts.push({ idempotencyKey: args.p_idempotency_key, requestHash: args.p_request_hash });
        const committed = remoteFinancial.get(args.p_idempotency_key);
        const status = financialReceiptAvailable && committed?.hash === args.p_request_hash
          ? 'COMPLETED' : 'NOT_FOUND';
        const payload = status === 'COMPLETED'
          ? { status, operation_type: 'sale.cashier', result: committed.result }
          : { status };
        return { data: envelope(name, args, payload, 'sale.cashier'), error: null };
      }
      if (name === 'pos_replicate_local_sale_v2') {
        const event = args.p_event;
        if (args.p_sync_contract?.contract_version !== 2 || event?.version !== 2 || event?.kind !== 'sale'
          || event.sale_id !== event.sale?.id || !event.sale?.metadata?.localReceiptId) {
          return { data: null, error: new Error('QA_SHADOW_CONTRACT_INVALID') };
        }
        const key = event.event_key;
        const payload = event;
        const attempt = (shadowAttempts.get(key) || 0) + 1;
        shadowAttempts.set(key, attempt);
        const prior = remoteShadow.get(key);
        if (prior && JSON.stringify(prior.payload) !== JSON.stringify(payload)) {
          return { data: null, error: Object.assign(new Error('QA_SHADOW_IDEMPOTENCY_PAYLOAD_CHANGED'), { code: 'IDEMPOTENCY_CONFLICT' }) };
        }
        if (!prior) remoteShadow.set(key, { payload: structuredClone(payload) });
        if (attempt === 1) return { data: null, error: new TypeError('QA: respuesta Shadow perdida después del registro remoto simulado') };
        const localSaleId = payload.sale.local_sale_id || payload.sale.id;
        const shadowSale = {
          ...payload.sale,
          id: localSaleId,
          idempotency_key: key,
          local_sale_id: localSaleId,
          status: 'closed',
          source_mode: 'shadow',
          effects_status: 'local_applied',
          pos_folio: `SH-${localSaleId}`,
          server_version: 1
        };
        return { data: {
          success: true, sale: shadowSale,
          idempotency_key: key,
          items: payload.items.map(item => ({ ...item, sale_id: shadowSale.id })),
          payments: payload.payments.map(payment => ({ ...payment, sale_id: shadowSale.id }))
        }, error: null };
      }
      if (name === 'pos_snapshot_sync_contract_v1') return { data: null, error: Object.assign(
        new Error('QA isolated transport has no snapshot-read endpoint'),
        { code: 'PGRST202', message: 'Could not find the function pos_snapshot_sync_contract_v1' }
      ) };
      return { data: null, error: Object.assign(new Error(`QA_UNEXPECTED_RPC:${name}`), { code: 'QA_UNEXPECTED_RPC' }) };
    });
    const builder = {
      abortSignal() { return builder; },
      then(resolve, reject) { return request.then(resolve, reject); },
      catch(reject) { return request.catch(reject); },
      finally(callback) { return request.finally(callback); }
    };
    return builder;
  };
  return {
    rpc,
    armDiscountRejection: () => { rejectNextDiscount = true; },
    armCloudResponseLoss: () => { loseNextCloudResponse = true; },
    setFinancialReceiptAvailable: (value) => { financialReceiptAvailable = Boolean(value); },
    snapshot: () => ({
      calls: structuredClone(calls), dispatches: structuredClone(dispatches), receipts: structuredClone(receipts),
      shadowAttempts: Object.fromEntries(shadowAttempts),
      shadowRemoteKeys: [...remoteShadow.keys()],
      shadowRemoteRecords: [...remoteShadow.entries()].map(([key, value]) => ({ key, payload: structuredClone(value.payload) }))
    })
  };
};

async function boot() {
  if (location.hostname !== '127.0.0.1') throw new Error('Loopback required');
  const scenario = new URLSearchParams(location.search).get('scenario') || 'local';
  const walletScenario = scenario === 'wallet';
  const cloudScenario = scenario === 'cloud' || walletScenario;
  const walletRecordFields = { requiresPrescription: false, prescriptionType: 'otc',
    syncStatus: 'synced', serverVersion: 1, lastSyncedAt: '2026-12-23T00:00:00Z' };
  const walletOtherProduct = walletScenario ? { ...walletRecordFields, id: 'qa-wallet-valid',
    name: 'Producto elegible QA', categoryId: 'qa-otc', price: 15, cost: 1, stock: 10, trackStock: true } : null;
  if (walletScenario) Object.assign(product, walletRecordFields, { price: 85, cost: 1, categoryId: null });
  const shadowScenario = scenario === 'shadow';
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
  const cloudFeatures = cloudScenario
    ? {
      cloud_pos_sync: true,
      cloud_sales_sync_base: true,
      cloud_cash_sync: true,
      cloud_sales_cashier: true,
      cloud_sales_credit: true
    }
    : {
      cloud_pos_sync: shadowScenario,
      cloud_sales_sync_base: shadowScenario,
      cloud_cash_sync: false,
      cloud_sales_cashier: false,
      cloud_sales_credit: false
    };
  useAppStore.setState({
    appStatus: 'ready',
    enableMultipleOrders: false,
    companyProfile: { name: 'Comercio QA', timezone: 'UTC' },
    currentAdminUser: { id: 'qa', display_name: 'Operador QA' },
    currentDeviceRole: 'admin',
    licenseDetails: {
      license_key: licenseKey,
      valid: true,
      plan_code: cloudScenario ? 'pro_monthly' : 'free_trial',
      admin_user: { id: 'qa' },
      features: cloudFeatures
    }
  });
  await db.table(STORES.SYNC_CACHE).bulkPut([
    { key: 'device_security_token', value: 'synthetic-financial-qa-device-token' },
    { key: 'admin_session_token', value: 'synthetic-financial-qa-admin-token' }
  ]);
  if (!await db.table(STORES.MENU).get(product.id)) await db.table(STORES.MENU).put(product);
  if (walletOtherProduct) await db.table(STORES.MENU).put(walletOtherProduct);
  await db.table(STORES.CUSTOMERS).put({ id: 'qa-customer', name: 'Cliente QA', phone: '5550000000', creditLimit: 0 });
  const sessionId = sessionStorage.getItem('qa-register');
  const session = cloudScenario ? {
    id: cloudCashSession.id, estado: 'abierta', cashStationId: cloudStationId, opening_amount: '1000'
  } : sessionId ? await db.table(STORES.CAJAS).get(sessionId) : await cashLocalRepository.openCashSession({
    actorKey: actor.actorKey, actorGeneration: actor.generation, localStationKey: station, montoInicial: '1000'
  });
  if (!cloudScenario) sessionStorage.setItem('qa-register', session.id);
  let transport = null;
  if (cloudScenario || shadowScenario) {
    transport = createFinancialQaTransport({ walletScenario });
    supabaseClient.rpc = transport.rpc;
    // Keep synchronization transport local to the fixture; no realtime socket is needed for these paths.
    supabaseClient.channel = () => ({
      on() { return this; }, subscribe() { return this; }, unsubscribe() { return Promise.resolve('closed'); }
    });
    globalThis.qaFinancialTransport = transport;
  }
  const state = () => useActiveOrders.getState();
  const visualRequested = new URLSearchParams(location.search).has('visual') || cloudScenario || shadowScenario;
  if (visualRequested) {
    configureActorOperationalPersistence({ db, stores: STORES });
    if (cloudScenario) {
      const { installFinancialIntentRecoveryCoordinator } = await import('../../../src/services/financial/financialIntentRecoveryCoordinator');
      installFinancialIntentRecoveryCoordinator();
    }
    if (shadowScenario) registerSalesCloudSyncHandler();
    const { mountVisualCheckout } = await import('./visual.jsx');
    mountVisualCheckout({ session, product, walletOtherProduct, scenario: scenario === 'local' ? 'visual' : scenario });
  }
  return {
    enableShadow() {
      useAppStore.setState({
        licenseDetails: {
          ...useAppStore.getState().licenseDetails,
          features: {
            ...useAppStore.getState().licenseDetails?.features,
            cloud_pos_sync: true,
            cloud_sales_sync_base: true,
            cloud_cash_sync: false,
            cloud_sales_cashier: false,
            cloud_sales_credit: false
          }
        }
      });
    },
    async shadowState(id) {
      const sales = await salesCloudLocalRepository.getPendingShadowSales();
      const outbox = await syncOutboxService.listOperationsForEntity({
        licenseKey, entityType: 'sale', entityId: id
      });
      const sale = sales.find(sale => sale.id === id);
      return { recoverable: Boolean(sale), localReceiptId: sale?.localReceiptId || null, outbox: outbox.map(row => ({
        id: row.id, idempotencyKey: row.idempotencyKey, origin: row.originActorKey,
        status: row.status, payload: row.payload
      })) };
    },
    async sell(quantity, { loseCommitResponse = false } = {}) {
      if (navigator.onLine) throw new Error('Sale must execute offline');
      const id = state().currentOrderId || state().createOrder();
      if (!id) throw new Error('Single-order capacity unavailable');
      const items = [{ ...product, quantity }];
      state().updateOrder(id, { items, total: quantity * 100 });
      if (countCommercialOrders(state().activeOrders) !== 1 || state().createOrder() !== null) {
        throw new Error('Single-order capacity violated');
      }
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
    async createCloudOrderB() {
      const id = state().createOrder('qa-customer');
      if (!id) return { success: false, code: 'SINGLE_ORDER_CAPACITY_REJECTED_B' };
      const first = await state().addItemToOrder(id, product);
      const second = await state().addItemToOrder(id, product);
      if (!first?.success || !second?.success) return { success: false, code: 'ORDER_B_ITEM_ADD_FAILED' };
      state().updateOrder(id, { customerId: 'qa-customer', customer: { id: 'qa-customer', name: 'Cliente QA' } });
      return { success: true, id };
    },
    armDiscountRejection() { transport?.armDiscountRejection(); },
    setQaDiscount(enabled) {
      const id = state().currentOrderId;
      const order = state().activeOrders.get(id);
      if (!order || order.isLockedForCheckout) throw new Error('QA discount needs a writable order');
      state().updateOrder(id, withOrderTotals({
        ...order,
        saleDiscount: enabled ? { type: 'amount', value: 10, amount: 10, reason: 'Motivo QA' } : null
      }));
    },
    async loadProtectedOrder(id) {
      await state().loadOrdersFromDB();
      const loaded = await state().loadOpenOrder(id);
      if (!loaded?.success) throw new Error('Protected order did not hydrate');
    },
    armCloudResponseLoss() { transport?.armCloudResponseLoss(); },
    restoreFinancialReceipt() { transport?.setFinancialReceiptAvailable(true); },
    async cloudDecision() {
      const currentOrder = state().activeOrders.get(state().currentOrderId);
      const paymentData = { paymentMethod: 'efectivo', amountPaid: currentOrder?.total || 0, saldoPendiente: 0 };
      return {
        licenseFeatures: useAppStore.getState().licenseDetails?.features || null,
        online: navigator.onLine,
        runtime: await salesCloudCashierServiceInternals.getRuntimeContext(),
        decision: await salesCloudCashierService.shouldUseCloudCashierSale({ paymentData, cart: currentOrder?.items || [] })
      };
    },
    async recoverCloudWithCoordinator() {
      wrapFinancialProjectionHandlers();
      const { recoverCurrentFinancialIntents } = await import('../../../src/services/financial/financialIntentRecoveryCoordinator');
      return recoverCurrentFinancialIntents({ reason: 'manual' });
    },
    async retryPendingShadowSales() {
      return salesCloudShadowService.retryPendingShadowSales({ limit: 10 });
    },
    failCartOnce() {
      const original = state().reconcileParkedCloudCheckout;
      useActiveOrders.setState({ reconcileParkedCloudCheckout: async () => {
        useActiveOrders.setState({ reconcileParkedCloudCheckout: original });
        globalThis.qaCartFailure = true;
        throw new Error("QA view failure");
      } });
    },
    async cloudEvidence() {
      wrapFinancialProjectionHandlers();
      const rows = await db.table(STORES.SALES).toArray();
      const intents = await db.table(STORES.FINANCIAL_INTENTS).toArray();
      const logs = await db.table(STORES.TRANSACTION_LOG).toArray();
      const current = state();
      const active = Array.from(current.activeOrders.values()).map(order => ({
        id: order.id, items: order.items, customer: order.customer, customerId: order.customerId || null,
        saleDiscount: order.saleDiscount || null, discountTotal: order.discountTotal || 0,
        total: order.total, checkoutAttemptId: order.checkoutAttemptId || null,
        checkoutFinancialIntentId: order.checkoutFinancialIntentId || null,
        checkoutParkedAttemptId: order.checkoutParkedAttemptId || null,
        isLockedForCheckout: order.isLockedForCheckout === true
      }));
      return {
        currentOrderId: current.currentOrderId,
        activeOrders: active,
        checkoutUi: globalThis.qaCheckoutUi || null,
        sales: rows.filter(row => row.status === 'closed').map(({ id, status, folio, posFolio, cloudFolio, total, payments, sourceMode, cloudSaleId, checkoutAttemptId }) => ({
          id, status, folio, posFolio, cloudFolio, total, payments, sourceMode, cloudSaleId, checkoutAttemptId
        })),
        intents: intents.map(({ id, idempotencyKey, operationType, requestHash, requestPayload, originActorKey, status,
          lastProtocolCode, lastReceiptStatus, lastRecoveryCode, projectionStatus, projectionErrorCode,
          dispatchAttemptCount, responsePayload }) => ({
          id, idempotencyKey, operationType, requestHash, saleId: requestPayload?.sale?.local_sale_id,
          originActorKey, status, lastProtocolCode: lastProtocolCode || null,
          lastReceiptStatus: lastReceiptStatus || null, lastRecoveryCode: lastRecoveryCode || null,
          projectionStatus, projectionErrorCode: projectionErrorCode || null,
          dispatchAttemptCount, responseSaleId: responsePayload?.sale?.id
        })),
        transactionLogs: logs.map(({ id, saleId, type, status, folio }) => ({ id, saleId, type, status, folio })),
        projectionFailures: globalThis.qaProjectionFailures || [],
        projectionStageErrors: globalThis.qaProjectionStageErrors || [],
        projectionHandlers: [...financialProjectionRegistryInternals.handlers.entries()].map(([operationType, handler]) => ({
          operationType, qaWrapped: handler.qaWrapped === true
        })),
        transport: transport?.snapshot() || null
      };
    },
    async shadowDetails(id) {
      const sale = await salesCloudLocalRepository.getSaleById(id);
      const outbox = await syncOutboxService.listOperationsForEntity({ licenseKey, entityType: 'sale', entityId: id });
      return {
        sale: sale ? { id: sale.id, status: sale.status, folio: sale.folio,
          cloudSalesSyncStatus: sale.cloudSalesSyncStatus || null, cloudSalesSyncError: sale.cloudSalesSyncError || null,
          sourceMode: sale.sourceMode || null, effectsStatus: sale.effectsStatus || null,
          originActorKey: sale.cashOriginActorKey || sale.originActorKey || null,
          originActorGeneration: sale.cashOriginActorGeneration ?? sale.originActorGeneration ?? null } : null,
        recoverable: ['pending', 'failed'].includes(sale?.cloudSalesSyncStatus),
        outbox: outbox.map(({ id, status, idempotencyKey, originActorKey, actorOwnershipStatus, attempts, nextRetryAt, payload }) => ({
          id, status, idempotencyKey, originActorKey, actorOwnershipStatus, attempts, nextRetryAt: nextRetryAt || null,
          payload: payload ? { sale: payload.sale, items: payload.items, payments: payload.payments } : null
        })),
        transport: transport?.snapshot() || null
      };
    },
    async startShadowCoordinator() {
      const started = await posSyncOrchestrator.start({
        licenseDetails: useAppStore.getState().licenseDetails,
        reason: 'initial_bootstrap'
      });
      return { started, status: posSyncOrchestrator.getStatus() };
    },
    async processShadowOutbox() {
      return posSyncOrchestrator.processOutbox('qa-reconnect');
    },
    async makeShadowRetriesDue() {
      const table = db.table('sync_outbox');
      const pending = await table.filter(row => row.licenseKey === licenseKey
        && row.entityType === 'sale' && row.operation === 'upsert_shadow' && row.status === 'pending'
        && row.nextRetryAt).toArray();
      for (const row of pending) await table.update(row.id, { nextRetryAt: null });
      return pending.length;
    },
    async stopShadowCoordinator() { return posSyncOrchestrator.stop({ preserveStatus: true }); },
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
