import { markCheckoutFinancialDispatch, restoreAbortedCheckoutCancellation } from '../auth/actorOperationalHandoff';
import { db, STORES } from '../db/dexie';
import {
  FINANCIAL_INTENT_STATUS,
  getFinancialIntent,
  getFinancialIntentByIdempotencyKey
} from '../financial/financialIntentLedger';
import { cloudEcommerceFinancialKey, ownsDurableCheckout, ownsDurableCloudEcommerceCheckout, verifyCheckoutAbort } from '../financial/checkoutAttemptRecovery';
import { recoverFinancialIntent } from '../financial/financialIntentRecovery';
import Logger from '../Logger';
import { getStableDeviceId } from '../supabase';
import { useAppStore } from '../../store/useAppStore';
import { usePosCatalogStore } from '../../store/usePosCatalogStore';
import {
  getLicenseKeyFromDetails,
  isCloudLayawaysEnabled,
  isCloudSalesCashierEnabled,
  isCloudSalesCreditEnabled,
  isCloudSalesInventoryEnabled
} from '../sync/syncConstants';
import { getCatalogPullSequence, pullCatalogChanges } from '../products/productSyncHandler';
import { salesCloudRepository } from './salesCloudRepository';
import { validateSaleRecoveryPage, validateRecoveredSale } from './salesCloudRecoveryRead';
import { salesCloudLocalRepository } from './salesCloudLocalRepository';
import { registerFinancialProjectionHandler } from '../financial/financialProjectionRegistry';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import {
  FINANCIAL_DATA_AUTHORITY,
  assertFinancialAuthorityScopeCurrent,
  isSameFinancialAuthorityScope,
  resolveFinancialDataAuthority
} from '../auth/financialDataAuthority';
import { cashRepository } from '../cash/cashRepository';
import { areCashStationsEquivalent, isCanonicalCashStation } from '../cash/cashStation';
import { layawayRepository } from '../db/layaways';
import { preflightCloudRestaurantOrderSettlement } from '../restaurant/restaurantSplitCloudPreflight';
import { isCloudCashierCompatiblePayment, isCreditLikePaymentMethod } from './salesCloudPaymentContract';

const CLOUD_RECOVERY_PAGE_LIMIT = 500;
const CLOUD_RECOVERY_MAX_PAGES = 20;
const CLOUD_SALE_VERIFICATION_PENDING = 'ECOMMERCE_SALE_VERIFICATION_PENDING';
const CREDIT_SALES_PERMISSION_DENIED_CODE = 'POS_PERMISSION_DENIED:pos_credit_sales';
const CREDIT_SALES_PERMISSION_DENIED_MESSAGE = 'Tu usuario no tiene autorización para generar saldos pendientes mediante ventas.';

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const toFiniteAmount = (value, fallback = null) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : fallback;
};

const productIdsFromCloudItems = (items = []) => Array.from(new Set(
  (Array.isArray(items) ? items : [])
    .map((item) => item?.product_id || item?.productId || item?.parent_id || item?.parentId)
    .filter(Boolean)
    .map(String)
));

const markCommittedCloudInventoryPending = ({ licenseKey, items, actorHandle, source }) => {
  const productIds = productIdsFromCloudItems(items);
  if (productIds.length === 0) return { skipped: true, reason: 'no_affected_products' };
  const assertActorCurrent = () => actorHandle?.assertCurrent?.('pos');
  try {
    assertActorCurrent();
    const minimumCatalogSyncSequence = getCatalogPullSequence() + 1;
    const catalogStore = usePosCatalogStore.getState();
    const marked = catalogStore.markStockVerificationPending(productIds, assertActorCurrent, {
      minimumCatalogSyncSequence,
      licenseKey
    });
    if (!marked) return { skipped: true, reason: 'catalog_context_unavailable' };
    return {
      productIds,
      minimumCatalogSyncSequence,
      actorGeneration: actorRuntimeController.getState().generation,
      assertActorCurrent
    };
  } catch (error) {
    Logger.warn(`[SalesCloud/Cashier] No se pudo marcar stock confirmado como pendiente (${source}):`, error?.code || error?.message);
    return { skipped: true, reason: 'catalog_context_unavailable' };
  }
};

const reconcileCommittedCloudInventory = async ({ licenseKey, actorHandle, source, pending }) => {
  const { productIds, minimumCatalogSyncSequence, actorGeneration, assertActorCurrent } = pending || {};
  if (!Array.isArray(productIds) || productIds.length === 0) return { skipped: true, reason: 'no_affected_products' };
  try {
    const sync = await pullCatalogChanges(licenseKey, { actorHandle });
    assertActorCurrent();
    if (sync?.success !== true || sync.skipped === true || sync.syncDeferred === true) {
      return { pending: true, reason: sync?.reason || (sync?.syncDeferred ? 'sync_deferred' : 'sync_not_verified') };
    }
    const syncSequence = Number(sync.syncSequence);
    if (!Number.isSafeInteger(syncSequence) || syncSequence < minimumCatalogSyncSequence) {
      return { pending: true, reason: 'catalog_sync_precedes_stock_confirmation' };
    }
    const synchronizedProductIds = new Set((sync.productIds || []).map(String));
    if (sync.consistent !== true && productIds.some((productId) => !synchronizedProductIds.has(productId))) {
      return { pending: true, reason: 'affected_product_not_in_sync' };
    }

    const catalogStore = usePosCatalogStore.getState();
    const reconciled = await Promise.all(productIds.map((productId) => (
      catalogStore.reconcileProductById(productId, {
        clearStockVerificationPending: true,
        assertCurrent: assertActorCurrent,
        verifiedCatalogSyncSequence: syncSequence,
        verificationLicenseKey: licenseKey,
        verificationActorGeneration: actorGeneration
      })
    )));
    if (reconciled.some((success) => success !== true)) {
      return { pending: true, reason: 'product_reconciliation_incomplete' };
    }
    return { success: true, productIds };
  } catch (error) {
    Logger.warn(`[SalesCloud/Cashier] Stock confirmado pendiente de verificación (${source}):`, error?.code || error?.message);
    return { pending: true, error };
  }
};

export const refreshRecoveredCloudInventory = async (productIds, actorHandle) => {
  actorHandle.assertCurrent('pos');
  const licenseKey = getLicenseKeyFromDetails(useAppStore.getState().licenseDetails);
  if (!licenseKey) return false;
  const source = 'recovered sale';
  const pending = markCommittedCloudInventoryPending({
    licenseKey, actorHandle, source, items: productIds.map(productId => ({ productId }))
  });
  const sync = await reconcileCommittedCloudInventory({ licenseKey, actorHandle, source, pending });
  return sync.success === true;
};

const scheduleCommittedCloudInventoryReconciliation = ({ licenseKey, items, actorHandle, source }) => {
  const pending = markCommittedCloudInventoryPending({ licenseKey, items, actorHandle, source });
  if (!pending?.productIds) return pending;

  // The sale is already committed. Catalog I/O is intentionally detached so
  // its latency or failure cannot make checkout appear unconfirmed.
  void reconcileCommittedCloudInventory({ licenseKey, actorHandle, source, pending });
  return { pending: true, productIds: pending.productIds };
};

const hasNewCreditBalance = ({ sale = {}, paymentData = {}, total = null } = {}) => {
  const statedBalances = [
    paymentData.saldoPendiente,
    paymentData.balanceDue,
    paymentData.balance_due,
    sale.saldoPendiente,
    sale.balanceDue,
    sale.balance_due
  ]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => toFiniteAmount(value, null))
    .filter((value) => value !== null);
  if (statedBalances.length > 0) {
    return statedBalances.some((balance) => balance > 0.005);
  }

  const saleTotal = toFiniteAmount(total ?? sale.total, null);
  const amountPaid = toFiniteAmount(
    paymentData.amountPaid ?? paymentData.amount_paid ?? sale.abono ?? sale.amountPaid ?? sale.amount_paid,
    0
  );
  return saleTotal !== null && saleTotal - amountPaid > 0.005;
};

const assertCreditSalesPermission = (actorHandle) => {
  try {
    actorHandle.assertCurrent('pos_credit_sales');
  } catch (error) {
    if (error?.code === 'ACTOR_PERMISSION_DENIED') {
      throw Object.assign(new Error(CREDIT_SALES_PERMISSION_DENIED_MESSAGE), {
        code: CREDIT_SALES_PERMISSION_DENIED_CODE,
        cause: error
      });
    }
    throw error;
  }
};

const hasCreditPayer = (paymentData = {}) => [
  ...(Array.isArray(paymentData.payers) ? paymentData.payers : []),
  ...(Array.isArray(paymentData.payments) ? paymentData.payments : [])
].some((payment) => (
  isCreditLikePaymentMethod(payment?.method || payment?.paymentMethod)
  && toFiniteAmount(payment?.amount ?? payment?.total, 0) > 0
));

const hasLoyaltyWalletTender = (paymentData = {}) => {
  const methodOf = (payment) => String(payment?.method || payment?.payment_method || payment?.paymentMethod || '').trim().toLowerCase();
  return methodOf(paymentData) === 'loyalty_wallet'
    || (Array.isArray(paymentData.payments) && paymentData.payments.some((payment) => methodOf(payment) === 'loyalty_wallet'))
    || (Array.isArray(paymentData.paymentBreakdown) && paymentData.paymentBreakdown.some((payment) => methodOf(payment) === 'loyalty_wallet'))
    || (Array.isArray(paymentData.paymentDetails?.payments) && paymentData.paymentDetails.payments.some((payment) => methodOf(payment) === 'loyalty_wallet'));
};

const isExperimentalFlagEnabled = () => {
  try {
    return import.meta.env?.VITE_ENABLE_CLOUD_CASHIER_SALES === 'true';
  } catch {
    return false;
  }
};

const isCloudLayawaysFlagEnabled = () => {
  try {
    return import.meta.env?.VITE_ENABLE_CLOUD_LAYAWAYS === 'true';
  } catch {
    return false;
  }
};

const getRuntimeContext = async () => {
  const state = useAppStore.getState();
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const deviceId = await getStableDeviceId();
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new Error('DEVICE_ID_REQUIRED');
  }

  return {
    licenseDetails,
    licenseKey,
    deviceId,
    online: isOnline(),
    featureEnabled: Boolean(licenseKey && isCloudSalesCashierEnabled(licenseDetails)),
    creditFeatureEnabled: Boolean(licenseKey && isCloudSalesCreditEnabled(licenseDetails)),
    inventoryFeatureEnabled: Boolean(licenseKey && isCloudSalesInventoryEnabled(licenseDetails)),
    experimentalEnabled: isExperimentalFlagEnabled(),
    layawaysFeatureEnabled: Boolean(licenseKey && isCloudLayawaysEnabled(licenseDetails)),
    layawaysExperimentalEnabled: isCloudLayawaysFlagEnabled()
  };
};

const CASHIER_LOCAL_AUTHORITY_CAPABILITIES = Object.freeze([
  'cloud_sales_cashier',
  'cloud_sales_credit',
  'cloud_cash_sync'
]);
const CASHIER_AUTHORITY_CAPABILITY_SNAPSHOT = Object.freeze([
  ...CASHIER_LOCAL_AUTHORITY_CAPABILITIES,
  'cloud_sales_sync_base',
  'cloud_sales_cashier',
  'cloud_customer_credit_sync',
  'cloud_sales_credit',
  'cloud_products_sync',
  'cloud_sales_inventory',
  'cloud_sales_cancellations'
]);

const resolveCashierAuthoritySnapshot = (state = useAppStore.getState()) => {
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  return resolveFinancialDataAuthority({
    state,
    cloudEligible: Boolean(licenseKey && isCloudSalesCashierEnabled(licenseDetails)),
    localDisabledCapabilities: CASHIER_LOCAL_AUTHORITY_CAPABILITIES,
    capabilityNames: CASHIER_AUTHORITY_CAPABILITY_SNAPSHOT
  });
};

const createAuthorityGuardedActorHandle = ({ actorHandle, authoritySnapshot } = {}) => {
  if (!actorHandle || !authoritySnapshot) return actorHandle;
  const assertCurrent = (permission = 'pos') => {
    const currentActor = actorHandle.assertCurrent(permission);
    salesCloudCashierService.assertCashierAuthoritySnapshotCurrent({
      snapshot: authoritySnapshot,
      actorContext: actorHandle
    });
    return currentActor;
  };
  return Object.freeze({
    actorKey: actorHandle.actorKey,
    actorType: actorHandle.actorType,
    actorId: actorHandle.actorId,
    sessionId: actorHandle.sessionId,
    generation: actorHandle.generation,
    tenant: actorHandle.tenant,
    deviceRef: actorHandle.deviceRef,
    assertCurrent
  });
};

// Reuses the same committed-snapshot + payload projection sequence as normal
// execution.  It receives only durable request/response evidence and never
// invokes a financial RPC.
export const applySalesFinancialResponseProjection = async ({ operationType, requestPayload, responsePayload, intent, actorHandle, projectionLease = null }) => {
  actorHandle?.assertCurrent?.();
  const resolvedOperationType = operationType || intent?.operationType;
  const resolvedRequestPayload = requestPayload || intent?.requestPayload || {};
  const response = responsePayload || intent?.responsePayload || {};
  const inventoryEnabled = resolvedOperationType === 'sale.cashier_inventory';
  const creditSale = resolvedOperationType === 'sale.credit';
  const localSale = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
    localSale: {
      ...(resolvedRequestPayload.sale || {}),
      items: Array.isArray(resolvedRequestPayload.items) ? resolvedRequestPayload.items : [],
      syncStatus: 'SYNCED',
      cloudSalesSyncStatus: 'synced',
      sourceMode: 'cloud_committed',
      effectsStatus: response.sale?.effects_status || (creditSale ? 'credit_applied' : 'payment_recorded'),
      inventoryEffectStatus: response.sale?.inventory_effect_status || (inventoryEnabled ? 'applied' : 'not_applied'),
      creditEffectStatus: response.sale?.credit_effect_status || (creditSale ? 'applied' : 'not_applied'),
      creditLedgerChargeId: response.sale?.credit_ledger_charge_id || response.ledger_charge?.id || null,
      creditLedgerPaymentId: response.sale?.credit_ledger_payment_id || response.ledger_payment?.id || null,
      customerLedgerId: response.sale?.customer_ledger_id || response.ledger_charge?.id || null
    },
    response,
    actorHandle,
    projectionLease
  });
  actorHandle?.assertCurrent?.();
  const appliedPayload = await salesCloudLocalRepository.applyCloudSalesPayload(response, { actorHandle, projectionLease });
  return { localSale, appliedPayload };
};

const localSaleSeedFromCloudRequest = ({ sale = {}, items = [], paymentData = {} } = {}) => ({
  ...sale,
  id: sale.id || sale.local_sale_id || sale.localSaleId || null,
  timestamp: sale.timestamp || sale.sold_at || sale.soldAt || null,
  soldAt: sale.soldAt || sale.sold_at || sale.timestamp || null,
  items: Array.isArray(items) ? items : [],
  paymentMethod: sale.paymentMethod || sale.payment_method || null,
  paymentStatus: sale.paymentStatus || sale.payment_status || null,
  customerId: sale.customerId || sale.customer_id || paymentData.customerId || null,
  customerName: sale.customerName || sale.customer_name || null,
  customerPhone: sale.customerPhone || sale.customer_phone || null,
  total: sale.total ?? null,
  abono: sale.abono ?? sale.amountPaid ?? sale.amount_paid ?? null,
  saldoPendiente: sale.saldoPendiente ?? sale.balanceDue ?? sale.balance_due ?? null
});

export const applySplitSalesFinancialResponseProjection = async ({ requestPayload, responsePayload, intent, actorHandle }) => {
  actorHandle?.assertCurrent?.();
  const request = requestPayload || intent?.requestPayload || {};
  const response = responsePayload || intent?.responsePayload || {};
  const requestChildren = Array.isArray(request.children) ? request.children : [];
  const responseChildren = Array.isArray(response.children) ? response.children : [];
  const splitIntent = request.split_intent || request.splitIntent || 'by_items';
  const monetarySplit = ['equal_payment', 'custom_payment'].includes(splitIntent);

  if ((monetarySplit ? requestChildren.length !== 1 : requestChildren.length < 2)
    || requestChildren.length > 8
    || responseChildren.length !== requestChildren.length) {
    throw Object.assign(new Error('FINANCIAL_SPLIT_RESPONSE_INVALID'), { code: 'FINANCIAL_SPLIT_RESPONSE_INVALID' });
  }

  const localSales = [];
  const cloudSales = [];
  const cloudItems = [];
  const cloudPayments = [];

  for (let index = 0; index < requestChildren.length; index += 1) {
    const requestChild = requestChildren[index] || {};
    const responseChild = responseChildren[index] || {};
    const cloudSale = responseChild.sale || response.sales?.[index] || null;
    if (!cloudSale?.id) {
      throw Object.assign(new Error('FINANCIAL_SPLIT_RESPONSE_INVALID'), { code: 'FINANCIAL_SPLIT_RESPONSE_INVALID' });
    }

    const childItems = Array.isArray(responseChild.items)
      ? responseChild.items
      : (Array.isArray(response.items)
        ? response.items.filter((item) => item.sale_id === cloudSale.id || item.saleId === cloudSale.id)
        : []);
    const scopedPayments = Array.isArray(responseChild.payments)
      ? responseChild.payments
      : (Array.isArray(response.payments)
        ? response.payments.filter((payment) => payment.sale_id === cloudSale.id || payment.saleId === cloudSale.id)
        : []);
    const childPayments = scopedPayments
      .filter((payment) => !(payment?.sale_id || payment?.saleId)
        || (payment.sale_id || payment.saleId) === cloudSale.id)
      .map((payment) => ({ ...payment, sale_id: cloudSale.id }));
    const localItems = Array.isArray(requestChild.local_items)
      ? requestChild.local_items
      : (Array.isArray(requestChild.items) ? requestChild.items : []);
    const localPaymentData = requestChild.payment_data && typeof requestChild.payment_data === 'object'
      ? requestChild.payment_data
      : {};

    const localSale = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
      localSale: {
        ...localSaleSeedFromCloudRequest({
          sale: requestChild.sale || {},
          items: localItems,
          paymentData: localPaymentData
        }),
        splitGroupId: request.split_group_id || request.splitGroupId || null,
        splitParentId: request.parent_order_id || request.parentOrderId || null,
        splitLabel: requestChild.label || responseChild.label || null,
        sourceMode: 'cloud_committed',
        syncStatus: 'SYNCED'
      },
      response: {
        ...response,
        sale: cloudSale,
        items: childItems,
        payments: childPayments
      },
      actorHandle
    });

    if (!localSale) {
      throw Object.assign(new Error('SALE_LOCAL_PROJECTION_FAILED'), { code: 'SALE_LOCAL_PROJECTION_FAILED' });
    }

    localSales.push(localSale);
    cloudSales.push(cloudSale);
    cloudItems.push(...childItems);
    cloudPayments.push(...childPayments);
  }

  actorHandle?.assertCurrent?.();
  const appliedPayload = await salesCloudLocalRepository.applyCloudSalesPayload({
    ...response,
    sales: cloudSales,
    items: cloudItems,
    payments: cloudPayments
  }, { actorHandle });
  const parentOrderId = request.parent_order_id || request.parentOrderId || null;
  const parent = await salesCloudLocalRepository.markLocalSplitParentSettled({
    parentOrderId,
    splitGroupId: request.split_group_id || request.splitGroupId || null,
    childSaleIds: localSales.map((sale) => sale.id),
    actorHandle
  });

  actorHandle?.assertCurrent?.();
  return {
    localSales,
    localSale: localSales[0] || null,
    parent,
    appliedPayload
  };
};

export const applyLayawayFinancialResponseProjection = async ({ requestPayload, responsePayload, intent, actorHandle }) => {
  actorHandle?.assertCurrent?.('pos');
  const request = requestPayload || intent?.requestPayload || {};
  const response = responsePayload || intent?.responsePayload || {};
  const layawayId = request.layaway_id || request.layawayId || response.layaway?.id || null;
  const localItems = Array.isArray(request.local_items) ? request.local_items : (Array.isArray(request.items) ? request.items : []);
  const localSale = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
    localSale: {
      ...localSaleSeedFromCloudRequest({
        sale: request.sale || {},
        items: localItems,
        paymentData: {}
      }),
      isLayawayConversion: true,
      originalLayawayId: layawayId,
      sourceMode: 'cloud_committed',
      syncStatus: 'SYNCED'
    },
    response,
    actorHandle
  });

  if (!localSale) {
    throw Object.assign(new Error('SALE_LOCAL_PROJECTION_FAILED'), { code: 'SALE_LOCAL_PROJECTION_FAILED' });
  }

  actorHandle?.assertCurrent?.('pos');
  const layaway = await layawayRepository.upsertCloudSnapshot(response, { actorHandle });
  actorHandle?.assertCurrent?.('pos');
  const appliedPayload = await salesCloudLocalRepository.applyCloudSalesPayload(response, { actorHandle });

  actorHandle?.assertCurrent?.('pos');
  return { localSale, layaway, conversion: { success: true, saleId: localSale.id }, appliedPayload };
};

export const applyCloudLayawayMutationProjection = async ({ responsePayload, intent, actorHandle }) => {
  actorHandle?.assertCurrent?.('pos');
  const response = responsePayload || intent?.responsePayload || {};
  const layaway = await layawayRepository.upsertCloudSnapshot(response, { actorHandle });
  actorHandle?.assertCurrent?.('pos');
  return { layaway, appliedPayload: response };
};

export const isExactLayawayPaymentResult = (response, layawayId, paymentId) => (
  response?.success === true
  && response.layaway?.id === layawayId
  && response.payment?.id === paymentId
  && Boolean(response.cash_movement?.id)
  && response.payment.cash_movement_id === response.cash_movement.id
);

const projectCloudLayawayPayment = async ({ intent, actorHandle }) => {
  actorHandle.assertCurrent('pos');
  const request = intent.requestPayload;
  if (!isExactLayawayPaymentResult(intent.responsePayload, request.layaway_id, request.payment.id)) {
    throw new Error('FINANCIAL_LAYAWAY_PAYMENT_RESULT_MISMATCH');
  }
  actorHandle.assertCurrent('pos');
  const layaway = await layawayRepository.upsertCloudSnapshot(intent.responsePayload, { actorHandle });
  actorHandle.assertCurrent('pos');
  return { layaway };
};

['sale.cashier', 'sale.cashier_inventory', 'sale.credit'].forEach((operationType) => {
  registerFinancialProjectionHandler(operationType, applySalesFinancialResponseProjection);
});
registerFinancialProjectionHandler('sale.split', applySplitSalesFinancialResponseProjection);
registerFinancialProjectionHandler('sale.layaway_complete', applyLayawayFinancialResponseProjection);
registerFinancialProjectionHandler('layaway.create', applyCloudLayawayMutationProjection);
registerFinancialProjectionHandler('layaway.payment', projectCloudLayawayPayment);
registerFinancialProjectionHandler('layaway.cancel', applyCloudLayawayMutationProjection);

const friendlyCloudCashierError = (error) => {
  const raw = String(error?.message || error?.code || error || '');
  const rawCode = String(error?.code || '').trim();
  const semanticCode = raw.match(/[A-Z][A-Z0-9_]*(?=:|$)/)?.[0] || '';
  const scopedPermissionCode = raw.match(/POS_PERMISSION_DENIED:[a-z_]+/i)?.[0] || '';
  const code = scopedPermissionCode || (/^\d{5}$/.test(rawCode) ? rawCode : semanticCode || rawCode || raw);

  const messages = {
    CREDIT_LIMIT_EXCEEDED: 'El saldo de esta venta supera el crédito autorizado del cliente. La venta no se confirmó; conserva el borrador y revisa el pago o el límite.',
    [CREDIT_SALES_PERMISSION_DENIED_CODE]: CREDIT_SALES_PERMISSION_DENIED_MESSAGE,
    CLOUD_CASH_SESSION_REQUIRED: 'Para recibir abono inicial en efectivo necesitas abrir caja primero.',
    CASH_SESSION_NOT_FOUND: 'No se encontró la caja seleccionada. Abre tu caja e intenta de nuevo.',
    CASH_SESSION_FORBIDDEN: 'Esta caja pertenece a otro usuario o dispositivo.',
    SALE_CREDIT_NOT_IMPLEMENTED_IN_6B: 'La venta fiada seguirá en modo local por ahora. Crédito cloud se activará en Fase 6D.',
    SALE_PAYMENT_TOTAL_MISMATCH: 'Los pagos no cuadran con el total de la venta. Revisa el cobro antes de intentarlo de nuevo.',
    INITIAL_PAYMENT_TOTAL_MISMATCH: 'El abono inicial no cuadra con el total capturado. Revisa el pago antes de confirmar.',
    INITIAL_PAYMENT_DETAIL_REQUIRED: 'Para registrar un abono inicial debes indicar si fue efectivo, tarjeta o transferencia.',
    INITIAL_PAYMENT_EXCEEDS_TOTAL: 'El abono inicial no puede ser mayor al total de la venta.',
    CREDIT_SALE_BALANCE_REQUIRED: 'La venta fiada necesita saldo pendiente mayor a cero.',
    CREDIT_SALE_BALANCE_MISMATCH: 'El abono y el saldo pendiente no cuadran con el total de la venta.',
    CREDIT_SALE_CUSTOMER_REQUIRED: 'Para vender fiado en cloud necesitas seleccionar un cliente sincronizado.',
    CUSTOMER_NOT_FOUND: 'No se encontró el cliente en la nube. Sincroniza el cliente antes de vender fiado.',
    CASHIER_CUSTOMER_UNAVAILABLE: 'El cliente seleccionado no está disponible en Cloud. Verifica el estado del pedido para poder corregir la selección.',
    CUSTOMER_DELETED: 'Este cliente ya no está activo en la nube. No se registró la venta para evitar deuda incorrecta.',
    CUSTOMER_DEBT_RECALC_MISMATCH: 'No se pudo registrar la deuda del cliente. La venta no fue confirmada para evitar duplicados.',
    IDEMPOTENCY_PROCESSING: 'La venta ya está en proceso. Evita presionar cobrar otra vez.',
    FINANCIAL_RECOVERY_RECEIPT_PENDING: 'El cobro anterior todavía no tiene confirmación. Revisa el estado de la venta antes de volver a intentarlo.',
    FINANCIAL_RECOVERY_RECEIPT_UNAVAILABLE: 'No se pudo confirmar el cobro anterior. La venta permanece protegida; revisa tu conexión e inténtalo de nuevo.',
    FINANCIAL_RECOVERY_LEASE_HELD: 'Este cobro ya está siendo reintentado. Espera un momento y revisa el resultado.',
    CLOUD_SALES_CASHIER_DISABLED: 'Venta cloud con caja aún no está activa para esta licencia.',
    CLOUD_SALES_CREDIT_DISABLED: 'Venta fiada cloud aún no está activa para esta licencia.',
    CLOUD_SALES_INVENTORY_DISABLED: 'Venta cloud con inventario aún no está activa para esta licencia.',
    FINANCIAL_SPLIT_RESPONSE_INVALID: 'La respuesta cloud del cobro dividido no fue válida. La operación quedó protegida; revisa el estado antes de reintentar.',
    FINANCIAL_SPLIT_CONTRACT_INVALID: 'Los datos de la cuenta dividida no son válidos. Vuelve a abrir Separar pago y revisa los tickets.',
    FINANCIAL_SPLIT_CHILD_COUNT_INVALID: 'La cuenta dividida debe contener entre 2 y 8 tickets válidos.',
    FINANCIAL_SPLIT_CHILD_INVALID: 'Uno de los tickets de la cuenta dividida no es válido.',
    FINANCIAL_SPLIT_CREDIT_CUSTOMER_MISMATCH: 'El cliente seleccionado para Fiado debe coincidir en todo el cobro dividido. Revisa el cliente y vuelve a confirmar.',
    FINANCIAL_SPLIT_LABEL_DUPLICATE: 'Los tickets de la cuenta dividida deben tener nombres únicos.',
    FINANCIAL_SPLIT_SALE_ID_DUPLICATE: 'La cuenta dividida generó identificadores repetidos. Vuelve a abrir Separar pago.',
    RESTAURANT_ORDER_NOT_FOUND: 'No se encontró la comanda cloud de la mesa. Actualiza las mesas antes de cobrar.',
    RESTAURANT_ORDER_ALREADY_PAID: 'La comanda de esta mesa ya fue cobrada en otro dispositivo. Actualiza las mesas.',
    RESTAURANT_ORDER_ALREADY_CANCELLED: 'La comanda de esta mesa ya fue cerrada o cancelada. Actualiza las mesas.',
    RESTAURANT_ORDER_PREFLIGHT_REQUIRED: 'No se pudo verificar la versión cloud actual de la mesa. Actualiza la mesa antes de cobrar.',
    RESTAURANT_SPLIT_TOTAL_MISMATCH: 'El total de los tickets no coincide con el total vigente de la comanda. Actualiza la mesa y vuelve a dividir.',
    RESTAURANT_ORDER_VERSION_CONFLICT: 'La mesa recibió cambios desde que la abriste. Actualízala y vuelve a intentar el cobro.',
    RESTAURANT_ORDER_COMMERCIAL_CONFLICT: 'Los productos o importes de la mesa cambiaron. Revisa la cuenta actualizada antes de cobrar.',
    SPLIT_ROUNDING_INVALID: 'El reparto cloud solo admite diferencias de centavos. Usa reparto manual o ajusta los productos antes de cobrar.',
    SPLIT_ROUNDING_MISMATCH: 'Los centavos distribuidos en la cuenta dividida no coinciden con el total. Vuelve a abrir Separar pago.',
    CASH_SESSION_STATION_MISMATCH: 'La caja abierta pertenece a otra estación. Selecciona la caja de este dispositivo.',
    CASH_SESSION_NOT_OPEN: 'No hay una caja abierta en esta estación. Abre Caja antes de dividir o cobrar.',
    CLOUD_LAYAWAYS_DISABLED: 'Apartados cloud aún no están activos para esta licencia.',
    LAYAWAY_NOT_FOUND: 'No se encontró el apartado en la nube. Actualiza Apartados e intenta de nuevo.',
    LAYAWAY_ALREADY_CANCELLED: 'Este apartado ya fue cancelado en otro dispositivo. Actualiza Apartados.',
    LAYAWAY_ALREADY_COMPLETED: 'Este apartado ya fue entregado en otro dispositivo. Actualiza Ventas.',
    LAYAWAY_PAYMENT_ID_CONFLICT: 'El identificador del abono ya fue usado con datos distintos. No se repitió el cobro.',
    LAYAWAY_PAYMENT_EXCEEDS_BALANCE: 'El abono excede el saldo vigente del apartado.',
    LAYAWAY_PAYMENT_METHOD_NOT_ALLOWED: 'Los apartados cloud solo aceptan abonos en efectivo por ahora.',
    LAYAWAY_PRODUCT_REQUIRED: 'Uno de los artículos del apartado no tiene un producto válido.',
    LAYAWAY_PRODUCT_NOT_SYNCED: 'Un artículo del apartado todavía no está sincronizado en la nube.',
    LAYAWAY_BATCH_REQUIRED: 'Selecciona un lote o variante vigente para este artículo.',
    LAYAWAY_BATCH_NOT_AVAILABLE: 'El lote o variante del apartado ya no está disponible en la nube.',
    LAYAWAY_BATCH_MISMATCH: 'El lote del apartado no coincide con el SKU vigente en la nube.',
    LAYAWAY_VARIANT_MISMATCH: 'La talla, color o variante del apartado no coincide con el lote vigente.',
    LAYAWAY_BATCH_STOCK_UNSAFE: 'La variante seleccionada no tiene una política de stock segura en la nube.',
    LAYAWAY_PRICE_MISMATCH: 'El precio del apartado no coincide con el catálogo cloud vigente. Actualiza el apartado y revisa el precio.',
    LAYAWAY_PRICE_SOURCE_INVALID: 'El producto del apartado no tiene un precio cloud válido. Revisa el catálogo antes de continuar.',
    LAYAWAY_TAX_SOURCE_UNRESOLVED: 'El apartado contiene impuestos sin una fuente fiscal cloud configurada.',
    LAYAWAY_ITEM_TOTAL_MISMATCH: 'Los importes de un artículo del apartado no cuadran. Revisa precios y descuentos antes de continuar.',
    CASH_INSUFFICIENT_FOR_LAYAWAY_REFUND: 'La caja no tiene efectivo suficiente para reembolsar este apartado.',
    LAYAWAY_NOT_FULLY_PAID: 'El apartado todavía no está liquidado en Caja cloud. No se entregó la mercancía.',
    LAYAWAY_PAYMENT_TOTAL_MISMATCH: 'Los abonos cloud del apartado no coinciden con su total. La entrega quedó protegida.',
    LAYAWAY_TOTAL_MISMATCH: 'Los artículos del apartado no coinciden con el importe de la entrega. La entrega quedó protegida.',
    LAYAWAY_ALREADY_CONVERTED_CLOUD: 'Este apartado ya fue convertido en una venta cloud con otro identificador. Revisa Ventas antes de reintentar.',
    CLOUD_LAYAWAY_COMPLETION_REQUIRED: 'Este apartado requiere entrega cloud. Verifica conexión, permisos y funciones cloud antes de reintentar.',
    FINANCIAL_LAYAWAY_PAYMENTS_INVALID: 'La entrega del apartado debe llevar un único comprobante de liquidación.',
    LAYAWAY_ITEMS_REQUIRED: 'El apartado no tiene artículos válidos para generar la venta de entrega.',
    SPLIT_PARENT_ID_REQUIRED: 'No se encontró la orden local de la mesa para proyectar el cobro.',
    SPLIT_PARENT_LOCAL_NOT_FOUND: 'La mesa cobrada cloud no existe ya en el almacenamiento local. Sincroniza y revisa Ventas.',
    'POS_PERMISSION_DENIED:customers': 'Tu perfil no tiene permiso para consultar clientes; un administrador debe habilitar customers para vender fiado.',
    POS_SYNC_AUTH_CONTEXT_INCOMPLETE: 'No se pudo validar la licencia de este dispositivo. Revisa conexión y licencia.',
    DEVICE_ID_REQUIRED: 'No se pudo identificar este dispositivo de forma segura. No se registró la venta cloud.',
    OFFLINE: 'Sin conexión. Esta venta cloud necesita internet para proteger caja, inventario y crédito.',
    INSUFFICIENT_CLOUD_STOCK: 'No hay suficiente stock en la nube para completar esta venta. No se creó el movimiento.',
    PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE: 'Este producto aún no está listo para venta cloud. Sincroniza el catálogo antes de venderlo.',
    CLOUD_PRODUCT_NOT_AVAILABLE: 'Este producto no está activo en la nube. Revisa el catálogo antes de venderlo.',
    CLOUD_BATCH_NOT_AVAILABLE: 'El lote seleccionado no está disponible en la nube. Actualiza lotes e intenta de nuevo.',
    CLOUD_BATCH_ALLOCATION_MISMATCH: 'Las cantidades por lote no cuadran con la cantidad vendida. Revisa el producto e intenta de nuevo.',
    SALE_PRICE_MISMATCH: 'El precio del producto cambió en el servidor. Actualiza el catálogo y revisa el carrito.',
    MANUAL_ITEM_PRICE_POLICY_REQUIRED: 'Este artículo no tiene una política de precio cloud segura y no se puede cobrar todavía.',
    DISCOUNT_PERMISSION_REQUIRED: 'Tu sesión no tiene permiso vigente para aplicar descuentos.',
    DISCOUNT_REASON_REQUIRED: 'El descuento necesita un motivo válido antes de confirmar la venta.',
    DISCOUNT_AMOUNT_INVALID: 'El descuento no puede superar el subtotal de la venta.',
    DISCOUNT_VALUE_INVALID: 'El valor del descuento no es válido.',
    DISCOUNT_PERCENT_INVALID: 'El porcentaje de descuento no puede superar el 100%.',
    SALE_ARITHMETIC_MISMATCH: 'Los importes de la venta no cuadran. Revisa precios, descuentos y pagos.',
    SALE_PAYMENT_ARITHMETIC_MISMATCH: 'Los importes recibidos y el cambio no cuadran con el pago.',
    '57014': 'El servidor tardó demasiado en responder. El cobro quedó protegido; verifica el estado antes de volver a intentarlo.',
    '55P03': 'La caja está ocupada por otra operación. Espera unos segundos y verifica el estado antes de volver a cobrar.',
    POS_OPERATIONAL_FOLIO_UNRESOLVED: 'No se pudo asignar el folio POS global. La venta no se registró; actualiza y vuelve a intentarlo.',
    SALE_PAYMENT_METHOD_MISMATCH: 'El método de pago no coincide con el desglose capturado.',
    SALE_TAX_SOURCE_UNRESOLVED: 'La venta contiene impuestos sin una fuente fiscal server-side configurada.',
    ECOMMERCE_CONVERSION_AUTHORITY_REQUIRED: 'La conversión ecommerce ya no está reservada para este cobro.',
    ECOMMERCE_CHECKOUT_SNAPSHOT_MISMATCH: 'El pedido ecommerce cambió. Actualiza el pedido antes de cobrarlo.',
    ECOMMERCE_TOTAL_MISMATCH: 'El total ecommerce no coincide con el pedido aceptado.',
    ECOMMERCE_DISCOUNT_NOT_IN_ORDER: 'El descuento de la línea no pertenece al pedido ecommerce aceptado.',
    ECOMMERCE_TAX_LINE_UNRESOLVED: 'El impuesto ecommerce no tiene un desglose de línea seguro.',
    IDEMPOTENCY_CONFLICT: 'La clave de cobro ya fue usada con datos distintos. No se repitió la venta.',
    FINANCIAL_REQUEST_HASH_INVALID: 'El intento anterior de esta venta tiene datos financieros distintos. No se repitió para evitar un cobro duplicado; verifica el estado antes de iniciar un cobro nuevo.',
    BATCH_SELECTION_REQUIRED: 'Selecciona un lote o variante vigente antes de cobrar.',
    BATCH_ALLOCATION_INVALID: 'Las asignaciones de lote no son válidas.',
    MODIFIER_NOT_AUTHORIZED: 'Una opción seleccionada ya no pertenece a la configuración vigente del producto.',
    MODIFIER_REQUIRED: 'Falta una opción obligatoria del producto.',
    MODIFIER_PRICE_INVALID: 'El precio de una opción del producto no es válido.',
    SALE_CREDIT_DUPLICATE_OR_CONFLICT: 'La venta fiada ya fue registrada o hay un conflicto de folio. Actualiza ventas antes de reintentar.',
    EXPIRED_BATCH_BLOCKED: 'Este lote ya está vencido y no puede venderse. Muévelo a merma o corrige la fecha si fue un error.',
    INSUFFICIENT_NON_EXPIRED_STOCK: 'No hay stock vigente suficiente para completar esta venta. Revisa los lotes vencidos en Caducidad.',
    STRICT_EXPIRY_REQUIRED: 'Este producto requiere fecha de caducidad por lote antes de poder venderse.'
  };

  const friendly = messages[code] || messages[raw] || raw || 'No se pudo confirmar la venta cloud.';
  const mapped = new Error(friendly);
  mapped.code = code;
  mapped.originalError = error;
  return mapped;
};

const getCloudSaleMetadata = (sale = {}) => (
  sale.metadata && typeof sale.metadata === 'object' ? sale.metadata : {}
);

const getEcommerceBusinessIdempotencyKey = (sale = {}) => {
  const metadata = getCloudSaleMetadata(sale);
  const key = metadata.ecommerceConversionKey || metadata.idempotencyKey || null;
  const isEcommerce = sale.origin === 'ecommerce'
    || metadata.origin === 'ecommerce'
    || Boolean(metadata.ecommerceOrderId);
  return isEcommerce && key ? String(key) : null;
};

const buildCloudSaleIdempotencyKey = ({ sale, payload, deviceId }) => (
  getEcommerceBusinessIdempotencyKey(sale)
  || `${payload.idempotencyKey}:${deviceId}`
);

const getCloudSaleConversionKey = (sale = {}) => {
  const metadata = getCloudSaleMetadata(sale);
  return sale.idempotency_key
    || sale.idempotencyKey
    || metadata.ecommerceConversionKey
    || metadata.idempotencyKey
    || null;
};

const matchesCommittedCloudSale = (sale = {}, { localSaleId, idempotencyKey }) => {
  const localId = sale.local_sale_id || sale.localSaleId || null;
  const conversionKey = getCloudSaleConversionKey(sale);
  return (
    (localSaleId && (localId === localSaleId || sale.id === localSaleId))
    || (idempotencyKey && conversionKey === idempotencyKey)
  );
};

const normalizeCloudSalesPayload = (payload = {}) => ({
  sales: Array.isArray(payload.sales) ? payload.sales : (payload.sale ? [payload.sale] : []),
  items: Array.isArray(payload.items) ? payload.items : [],
  payments: Array.isArray(payload.payments) ? payload.payments : []
});

const buildRecoveryDateFrom = (startedAt) => {
  const parsed = startedAt ? new Date(startedAt) : new Date();
  const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  safeDate.setHours(safeDate.getHours() - 24);
  return safeDate.toISOString();
};

const saveRecoveredCloudSale = async ({ localSaleId, idempotencyKey, payload, cloudSale, actorHandle }) => {
  actorHandle?.assertCurrent('pos');
  validateRecoveredSale({ payload, cloudSale, localSaleId, idempotencyKey });
  const normalized = normalizeCloudSalesPayload(payload);
  const cloudSaleId = cloudSale.id;
  const items = normalized.items.filter((item) => (
    item.sale_id === cloudSaleId || item.saleId === cloudSaleId
  ));
  const payments = normalized.payments.filter((payment) => (
    payment.sale_id === cloudSaleId || payment.saleId === cloudSaleId
  ));
  const metadata = {
    ...getCloudSaleMetadata(cloudSale),
    origin: 'ecommerce',
    idempotencyKey,
    ecommerceConversionKey: idempotencyKey
  };
  const localSale = await salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
    localSale: {
      id: localSaleId,
      status: 'closed',
      sourceMode: 'cloud_committed',
      metadata
    },
    actorHandle,
    recoveryRead: true,
    response: {
      sale: { ...cloudSale, local_sale_id: localSaleId, metadata },
      items,
      payments
    }
  });

  actorHandle?.assertCurrent('pos');
  if (!localSale) {
    const error = new Error('CLOUD_SALE_LOCAL_RECOVERY_FAILED');
    error.code = 'CLOUD_SALE_LOCAL_RECOVERY_FAILED';
    throw error;
  }
  return localSale;
};

const pendingVerification = (message) => ({ success: false, code: CLOUD_SALE_VERIFICATION_PENDING, message });

const findAndRecoverCloudSale = async ({ localSaleId, idempotencyKey, startedAt, licenseKey }) => {
  const handle = actorRuntimeController.capture('pos');
  const assertCurrent = () => {
    handle.assertCurrent('pos');
    if (getLicenseKeyFromDetails(useAppStore.getState().licenseDetails) !== licenseKey) {
      throw new Error('CLOUD_SALE_VERIFICATION_CONTEXT_CHANGED');
    }
  };
  const recover = async (payload, cloudSale) => {
    assertCurrent();
    const localSale = await saveRecoveredCloudSale({ localSaleId, idempotencyKey, payload, cloudSale, actorHandle: handle });
    assertCurrent();
    return { success: true, exists: true, saleId: localSale.id, cloudSaleId: cloudSale.id, localSale };
  };
  assertCurrent();
  let directPayload;
  try {
    directPayload = await salesCloudRepository.getSale({ licenseKey, saleId: localSaleId, force: true, actorHandle: handle });
  } catch (error) {
    assertCurrent();
    Logger.warn('[SalesCloud/Cashier] Consulta directa de recuperación no concluyente:', error);
  }
  assertCurrent();
  const directSale = directPayload?.success === true && directPayload.sale;
  if (directSale && matchesCommittedCloudSale(directSale, { localSaleId, idempotencyKey })) {
    return recover(directPayload, directSale);
  }
  const dateFrom = buildRecoveryDateFrom(startedAt);
  const protocol = await salesCloudRepository.negotiateSnapshotProtocol({ licenseKey, actorHandle: handle });
  assertCurrent();
  let reference = null;
  let cursor = null;
  let visibility = null;
  const seen = new Set();
  const cursors = new Set();
  for (let page = 0; page < CLOUD_RECOVERY_MAX_PAGES; page += 1) {
    assertCurrent();
    const payload = await salesCloudRepository.pullSalesSnapshot({
      licenseKey, limit: CLOUD_RECOVERY_PAGE_LIMIT, dateFrom, dateTo: null,
      snapshotProtocol: protocol, snapshotReferenceChangeSeq: reference, pageCursor: cursor,
      actorHandle: handle
    });
    assertCurrent();
    const next = validateSaleRecoveryPage(payload, { limit: CLOUD_RECOVERY_PAGE_LIMIT, dateFrom, reference, cursor, visibility });
    for (const sale of payload.sales) {
      if (seen.has(sale.id)) throw new Error('CLOUD_SALE_SNAPSHOT_DUPLICATE');
      seen.add(sale.id);
    }
    if (next.cursor) {
      const key = JSON.stringify(next.cursor);
      if (cursors.has(key)) throw new Error('CLOUD_SALE_SNAPSHOT_CURSOR_INVALID');
      cursors.add(key);
    }
    const matches = payload.sales.filter(sale => matchesCommittedCloudSale(sale, { localSaleId, idempotencyKey }));
    if (matches.length > 1) throw new Error('CLOUD_SALE_RECOVERY_IDENTITY_CONFLICT');
    if (matches.length === 1) return recover(payload, matches[0]);
    if (next.complete) {
      // The search is time/actor scoped; a negative result cannot release a
      // reservation or authorize another financial operation.
      return pendingVerification('No se encontró la venta dentro del alcance consultado. La reserva se conserva hasta confirmar el intento original.');
    }
    reference = next.reference;
    cursor = next.cursor;
    visibility = next.visibility;
  }
  return pendingVerification('La consulta cloud no pudo completarse dentro del límite seguro de paginación.');
};

export const salesCloudCashierService = {
  async resolveCloudSplitTableSaleRoute({
    tickets = [],
    authoritySnapshot = null,
    actorContext = null
  } = {}) {
    const capturedAuthority = authoritySnapshot
      || this.captureCashierAuthoritySnapshot();
    actorContext?.assertCurrent?.('pos');
    const currentAuthority = this.captureCashierAuthoritySnapshot();
    if (!isSameFinancialAuthorityScope(capturedAuthority, currentAuthority)) {
      return {
        allowed: false,
        route: 'unavailable',
        authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        reason: 'authority_context_changed',
        authoritySnapshot: currentAuthority
      };
    }

    if ((Array.isArray(tickets) ? tickets : []).some((ticket) => hasLoyaltyWalletTender(ticket?.paymentData || {}))) {
      return {
        allowed: false,
        route: 'unavailable',
        authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        reason: 'loyalty_wallet_split_unsupported',
        authoritySnapshot: currentAuthority
      };
    }

    if (capturedAuthority.dataAuthority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
      return {
        allowed: false,
        route: 'unavailable',
        authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        reason: capturedAuthority.reason || 'financial_data_authority_unavailable',
        authoritySnapshot: capturedAuthority
      };
    }

    if (capturedAuthority.dataAuthority === FINANCIAL_DATA_AUTHORITY.LOCAL) {
      return {
        allowed: true,
        route: FINANCIAL_DATA_AUTHORITY.LOCAL,
        authority: FINANCIAL_DATA_AUTHORITY.LOCAL,
        authoritySnapshot: capturedAuthority
      };
    }

    const context = await getRuntimeContext();
    actorContext?.assertCurrent?.('pos');
    const refreshedAuthority = this.captureCashierAuthoritySnapshot();
    assertFinancialAuthorityScopeCurrent(
      capturedAuthority,
      refreshedAuthority,
      'CHECKOUT_AUTHORITY_CONTEXT_STALE'
    );
    const details = context.licenseDetails || useAppStore.getState()?.licenseDetails || null;
    const hasCredit = (Array.isArray(tickets) ? tickets : []).some((ticket) => (
      isCreditLikePaymentMethod(ticket?.paymentData?.paymentMethod || ticket?.paymentData?.method)
      || hasCreditPayer(ticket?.paymentData || {})
    ));
    const hasWalletTender = (Array.isArray(tickets) ? tickets : []).some((ticket) => (
      hasLoyaltyWalletTender(ticket?.paymentData || {})
    ));
    const hasUnsupportedPayment = (Array.isArray(tickets) ? tickets : []).some((ticket) => (
      !isCreditLikePaymentMethod(ticket?.paymentData?.paymentMethod || ticket?.paymentData?.method)
      && !hasCreditPayer(ticket?.paymentData || {})
      && !isCloudCashierCompatiblePayment(ticket?.paymentData || {})
    ));

    let reason = null;
    if (hasWalletTender) reason = 'loyalty_wallet_split_unsupported';
    else if (!context.online) reason = 'cloud_split_offline';
    else if (!context.experimentalEnabled) reason = 'experimental_flag_disabled';
    else if (!context.licenseKey || !isCloudSalesCashierEnabled(details)) reason = 'cloud_cashier_disabled';
    else if (hasCredit && !isCloudSalesCreditEnabled(details)) reason = 'cloud_credit_disabled';
    else if (hasUnsupportedPayment) reason = 'cloud_split_payment_incompatible';

    return reason
      ? {
        allowed: false,
        route: FINANCIAL_DATA_AUTHORITY.CLOUD,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        reason,
        authoritySnapshot: capturedAuthority
      }
      : {
        allowed: true,
        route: FINANCIAL_DATA_AUTHORITY.CLOUD,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        context,
        authoritySnapshot: capturedAuthority
      };
  },

  async canUseCloudSplitTableSale({ tickets = [], licenseDetails = null } = {}) {
    const authoritySnapshot = this.captureCashierAuthoritySnapshot({ licenseDetails });
    const decision = await this.resolveCloudSplitTableSaleRoute({ tickets, authoritySnapshot });
    return decision.allowed && decision.route === FINANCIAL_DATA_AUTHORITY.CLOUD;
  },

  async canUseCloudLayawayCompletion(licenseDetails = null) {
    const context = await getRuntimeContext();
    const details = licenseDetails || context.licenseDetails;
    return Boolean(
      context.online &&
      context.licenseKey &&
      context.layawaysExperimentalEnabled &&
      isCloudLayawaysEnabled(details)
    );
  },

  async requiresCloudInventoryAuthority() {
    const context = await getRuntimeContext();
    return Boolean(context.licenseKey && context.inventoryFeatureEnabled);
  },

  async requiresCloudPharmacyAuthority() {
    const context = await getRuntimeContext();
    const details = context.licenseDetails || {};
    const plan = String(details.plan_code || details.plan || details.subscription_plan || details.product_code || '').toLowerCase();
    return Boolean(context.featureEnabled || context.inventoryFeatureEnabled ||
      plan.includes('pro') || plan.includes('nube'));
  },

  async canUseCloudCashierSale(licenseDetails = null) {
    const context = await getRuntimeContext();
    const details = licenseDetails || context.licenseDetails;
    return Boolean(
      context.online &&
      context.experimentalEnabled &&
      context.licenseKey &&
      isCloudSalesCashierEnabled(details)
    );
  },

  captureCashierAuthoritySnapshot({ licenseDetails = null } = {}) {
    const state = useAppStore.getState();
    const currentLicenseKey = getLicenseKeyFromDetails(state?.licenseDetails);
    if (licenseDetails && getLicenseKeyFromDetails(licenseDetails) !== currentLicenseKey) {
      const current = resolveCashierAuthoritySnapshot(state);
      return Object.freeze({
        ...current,
        dataAuthority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        reason: 'license_context_changed'
      });
    }
    return resolveCashierAuthoritySnapshot(state);
  },

  assertCashierAuthoritySnapshotCurrent({ snapshot, actorContext = null } = {}) {
    actorContext?.assertCurrent?.('pos');
    if (!snapshot) return true;
    const current = this.captureCashierAuthoritySnapshot();
    assertFinancialAuthorityScopeCurrent(snapshot, current, 'CHECKOUT_AUTHORITY_CONTEXT_STALE');
    actorContext?.assertCurrent?.('pos');
    return true;
  },

  async assertCashierOperationContextCurrent({
    snapshot,
    deviceId = null,
    actorContext = null
  } = {}) {
    this.assertCashierAuthoritySnapshotCurrent({ snapshot, actorContext });
    if (deviceId) {
      const currentDeviceId = await getStableDeviceId();
      actorContext?.assertCurrent?.('pos');
      if (currentDeviceId !== deviceId) {
        throw Object.assign(new Error('El dispositivo cambió durante la preparación del cobro.'), {
          code: 'CHECKOUT_DEVICE_CONTEXT_STALE'
        });
      }
      this.assertCashierAuthoritySnapshotCurrent({ snapshot, actorContext });
    }
    return true;
  },

  async shouldUseCloudCashierSale({
    paymentData = {},
    cart = [],
    licenseDetails = null,
    expectedAuthoritySnapshot = null,
    actorContext = null
  } = {}) {
    const activeState = useAppStore.getState();
    const details = activeState?.licenseDetails || null;
    const authoritySnapshot = this.captureCashierAuthoritySnapshot({ licenseDetails });
    const creditLike = isCreditLikePaymentMethod(paymentData.paymentMethod || paymentData.method);

    actorContext?.assertCurrent?.('pos');
    if (expectedAuthoritySnapshot
      && !isSameFinancialAuthorityScope(expectedAuthoritySnapshot, authoritySnapshot)) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        blocked: true,
        reason: 'authority_context_changed',
        authoritySnapshot
      };
    }

    if (authoritySnapshot.dataAuthority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
        blocked: true,
        reason: authoritySnapshot.reason || 'financial_data_authority_unavailable',
        authoritySnapshot
      };
    }

    if (authoritySnapshot.dataAuthority === FINANCIAL_DATA_AUTHORITY.LOCAL) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.LOCAL,
        reason: 'local_authority_confirmed',
        authoritySnapshot
      };
    }

    if (!isExperimentalFlagEnabled()) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        blocked: true,
        reason: 'experimental_flag_disabled',
        authoritySnapshot
      };
    }
    if (!Array.isArray(cart) || cart.length === 0) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        blocked: true,
        reason: 'empty_cart',
        authoritySnapshot
      };
    }
    if (creditLike && !isCloudSalesCreditEnabled(details)) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        blocked: true,
        reason: 'cloud_credit_feature_disabled',
        authoritySnapshot
      };
    }
    if (!creditLike && !isCloudCashierCompatiblePayment(paymentData)) {
      return {
        useCloud: false,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        blocked: true,
        reason: 'payment_not_compatible',
        authoritySnapshot
      };
    }

    const context = await getRuntimeContext();
    actorContext?.assertCurrent?.('pos');
    const currentAuthority = this.captureCashierAuthoritySnapshot();
    assertFinancialAuthorityScopeCurrent(
      authoritySnapshot,
      currentAuthority,
      'CHECKOUT_AUTHORITY_CONTEXT_STALE'
    );
    if (creditLike) {
      return {
        useCloud: true,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        reason: context.online ? 'cloud_sales_credit_enabled' : 'cloud_sales_credit_offline_block',
        mode: context.inventoryFeatureEnabled ? 'cloud_credit_inventory' : 'cloud_credit',
        context,
        authoritySnapshot,
        deviceId: context.deviceId
      };
    }

    if (!context.online) {
      return {
        useCloud: true,
        authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
        reason: 'cloud_cashier_offline_block',
        mode: context.inventoryFeatureEnabled ? 'cloud_cashier_inventory' : 'cloud_cashier',
        context,
        authoritySnapshot,
        deviceId: context.deviceId
      };
    }

    return {
      useCloud: true,
      authority: FINANCIAL_DATA_AUTHORITY.CLOUD,
      reason: context.inventoryFeatureEnabled ? 'cloud_cashier_inventory_enabled' : 'cloud_cashier_enabled',
      mode: context.inventoryFeatureEnabled ? 'cloud_cashier_inventory' : 'cloud_cashier',
      context,
      authoritySnapshot,
      deviceId: context.deviceId
    };
  },

  async verifyCommittedSale({
    localSaleId,
    idempotencyKey,
    startedAt = null,
    licenseDetails = null
  } = {}) {
    if (!localSaleId || !idempotencyKey) {
      return {
        success: false,
        code: 'CLOUD_SALE_VERIFICATION_INVALID_ARGUMENT',
        message: 'Faltan identificadores estables para comprobar la venta cloud.'
      };
    }

    const context = await getRuntimeContext();
    const details = licenseDetails || context.licenseDetails;
    const licenseKey = getLicenseKeyFromDetails(details) || context.licenseKey;
    if (!licenseKey || !context.online) {
      return {
        success: false,
        code: CLOUD_SALE_VERIFICATION_PENDING,
        message: 'No se pudo consultar la venta cloud. El pedido permanece reservado.'
      };
    }

    try {
      return await findAndRecoverCloudSale({
        localSaleId,
        idempotencyKey,
        startedAt,
        licenseKey
      });
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] No se pudo verificar la venta cloud:', error);
      return {
        success: false,
        code: CLOUD_SALE_VERIFICATION_PENDING,
        message: 'No se pudo confirmar todavía si la venta cloud fue registrada.',
        error
      };
    }
  },

  async processCloudLayawayCreate({
    layawayData,
    initialPayment = null,
    cashSessionId = null,
    paymentId = null,
    paymentType = 'initial_deposit',
    licenseDetails = null
  } = {}) {
    const actorHandle = actorRuntimeController.capture('pos');
    const context = await getRuntimeContext();
    actorHandle.assertCurrent('pos');
    const details = licenseDetails || context.licenseDetails;
    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));
    if (!context.licenseKey || !context.layawaysExperimentalEnabled || !isCloudLayawaysEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_LAYAWAYS_DISABLED'));
    }
    if (!layawayData?.id) throw friendlyCloudCashierError(new Error('LAYAWAY_ID_REQUIRED'));

    const payment = initialPayment && typeof initialPayment === 'object'
      ? initialPayment
      : (Number(initialPayment) > 0 ? {
        id: paymentId,
        amount: Number(initialPayment),
        type: paymentType,
        paymentType,
        method: 'cash'
      } : null);
    const idempotencyKey = `layaway.create:${layawayData.id}`;

    try {
      const response = await salesCloudRepository.createCloudLayaway({
        licenseKey: context.licenseKey,
        layaway: layawayData,
        initialPayment: payment,
        cashSessionId,
        idempotencyKey,
        actorHandle,
        project: applyCloudLayawayMutationProjection
      });
      actorHandle.assertCurrent('pos');
      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_LAYAWAY_CREATE_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }
      const projection = response?.projection || null;
      if (projection?.outcome === 'projection_failed') {
        throw projection.error || Object.assign(new Error('CLOUD_LAYAWAY_LOCAL_PROJECTION_FAILED'), { code: 'CLOUD_LAYAWAY_LOCAL_PROJECTION_FAILED' });
      }
      return {
        success: true,
        sourceMode: 'cloud_committed',
        cloudCommitted: true,
        layaway: projection?.result?.layaway || response.layaway || null,
        response,
        projection,
        idempotencyKey,
        pendingSyncRequired: false
      };
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] Apartado cloud no confirmado:', error);
      throw friendlyCloudCashierError(error);
    }
  },

  async processCloudLayawayPayment({
    layawayId,
    payment,
    cashSessionId = null,
    licenseDetails = null,
    actorHandle = actorRuntimeController.capture('pos')
  } = {}) {
    const context = await getRuntimeContext();
    actorHandle.assertCurrent('pos');
    const details = licenseDetails || context.licenseDetails;
    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));
    if (!context.licenseKey || !context.layawaysExperimentalEnabled || !isCloudLayawaysEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_LAYAWAYS_DISABLED'));
    }
    if (!layawayId || !payment?.id) throw friendlyCloudCashierError(new Error('LAYAWAY_PAYMENT_ID_REQUIRED'));

    const idempotencyKey = `layaway.payment:${layawayId}:${payment.id}`;
    try {
      const response = await salesCloudRepository.addCloudLayawayPayment({
        licenseKey: context.licenseKey,
        layawayId,
        payment: { ...payment, method: payment.method || 'cash' },
        cashSessionId,
        idempotencyKey,
        actorHandle,
        project: projectCloudLayawayPayment
      });
      actorHandle.assertCurrent('pos');
      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_LAYAWAY_PAYMENT_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }
      const projection = response?.projection || null;
      actorHandle.assertCurrent('pos');
      if (!isExactLayawayPaymentResult(response, layawayId, payment.id)) {
        throw new Error('FINANCIAL_LAYAWAY_PAYMENT_RESULT_MISMATCH');
      }
      return {
        success: true,
        sourceMode: 'cloud_committed',
        cloudCommitted: true,
        layaway: projection?.result?.layaway || response.layaway || null,
        response,
        projection,
        financialIntentId: response.financialIntentId,
        idempotencyKey,
        pendingSyncRequired: false
      };
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] Abono cloud no confirmado:', error);
      throw friendlyCloudCashierError(error);
    }
  },

  async verifyCloudLayawayPayment({ intent, actorHandle, licenseKey, allowDispatch }) {
    if (intent.status === FINANCIAL_INTENT_STATUS.CONFLICT) {
      return { status: 'conflict' };
    }
    if (isOnline()) {
      try {
        await recoverFinancialIntent({ intentId: intent.id, actorHandle, licenseKey, allowLayawayPaymentDispatch: allowDispatch });
      } catch (error) {
        actorHandle.assertCurrent();
        const current = await getFinancialIntent(intent.id);
        if (current?.status !== FINANCIAL_INTENT_STATUS.BLOCKED) throw error;
      }
    }
    const current = await getFinancialIntent(intent.id);
    actorHandle.assertCurrent();
    if (current.status === FINANCIAL_INTENT_STATUS.CONFLICT) return { status: 'conflict' };
    if (current.status === FINANCIAL_INTENT_STATUS.BLOCKED) {
      return { status: 'rejected', code: current.lastProtocolCode };
    }
    if (current.status !== FINANCIAL_INTENT_STATUS.COMPLETED) return { status: 'pending' };
    const request = current.requestPayload;
    if (!isExactLayawayPaymentResult(current.responsePayload, request.layaway_id, request.payment.id)) {
      return { status: 'conflict' };
    }
    return { status: 'confirmed' };
  },

  async processCloudLayawayCancel({
    layawayId,
    reason = null,
    retainMoney = false,
    refundId = null,
    cashSessionId = null,
    licenseDetails = null,
    actorHandle: providedActorHandle = null
  } = {}) {
    const actorHandle = providedActorHandle || actorRuntimeController.capture('pos');
    const context = await getRuntimeContext();
    actorHandle.assertCurrent('pos');
    const details = licenseDetails || context.licenseDetails;
    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));
    if (!context.licenseKey || !context.layawaysExperimentalEnabled || !isCloudLayawaysEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_LAYAWAYS_DISABLED'));
    }
    if (!layawayId) throw friendlyCloudCashierError(new Error('LAYAWAY_ID_REQUIRED'));

    const idempotencyKey = `layaway.cancel:${layawayId}`;
    try {
      const response = await salesCloudRepository.cancelCloudLayaway({
        licenseKey: context.licenseKey,
        layawayId,
        reason,
        retainMoney,
        refundId,
        cashSessionId,
        idempotencyKey,
        actorHandle,
        project: applyCloudLayawayMutationProjection
      });
      actorHandle.assertCurrent('pos');
      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_LAYAWAY_CANCEL_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }
      const projection = response?.projection || null;
      if (projection?.outcome === 'projection_failed') {
        throw projection.error || Object.assign(new Error('CLOUD_LAYAWAY_LOCAL_PROJECTION_FAILED'), { code: 'CLOUD_LAYAWAY_LOCAL_PROJECTION_FAILED' });
      }
      return {
        success: true,
        sourceMode: 'cloud_committed',
        cloudCommitted: true,
        layaway: projection?.result?.layaway || response.layaway || null,
        response,
        projection,
        idempotencyKey,
        pendingSyncRequired: false
      };
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] Cancelación cloud no confirmada:', error);
      throw friendlyCloudCashierError(error);
    }
  },

  async processCloudSplitTableSale({
    parentOrderId,
    parentExpectedVersion = null,
    splitGroupId,
    splitIntent = 'by_items',
    childDefinitions = [],
    total,
    licenseDetails = null,
    cashSessionId = null,
    cashStationId = null,
    localStationKey = null,
    authoritySnapshot = null,
    actorContext = null
  } = {}) {
    const capturedAuthority = authoritySnapshot
      || this.captureCashierAuthoritySnapshot({ licenseDetails });
    const actorHandle = actorContext || actorRuntimeController.capture('pos');
    this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
    if (capturedAuthority.dataAuthority !== FINANCIAL_DATA_AUTHORITY.CLOUD) {
      throw Object.assign(new Error('SPLIT_FINANCIAL_AUTHORITY_CLOUD_REQUIRED'), {
        code: 'SPLIT_FINANCIAL_AUTHORITY_CLOUD_REQUIRED'
      });
    }

    const context = await getRuntimeContext();
    this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
    const details = licenseDetails || context.licenseDetails;
    const hasCredit = childDefinitions.some((child) => (
      isCreditLikePaymentMethod(child?.paymentData?.paymentMethod || child?.paymentData?.method)
      || hasCreditPayer(child?.paymentData)
    ));
    if (childDefinitions.some((child) => hasLoyaltyWalletTender(child?.paymentData || {}))) {
      throw friendlyCloudCashierError(new Error('LOYALTY_WALLET_SPLIT_UNSUPPORTED'));
    }
    const hasCreditDebt = childDefinitions.some((child) => {
      const paymentData = child?.paymentData || {};
      const creditIntent = isCreditLikePaymentMethod(paymentData.paymentMethod || paymentData.method)
        || hasCreditPayer(paymentData);
      return creditIntent && hasNewCreditBalance({ sale: child?.sale || {}, paymentData, total: child?.sale?.total });
    });

    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));
    if (!context.experimentalEnabled || !context.licenseKey || !isCloudSalesCashierEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_SALES_CASHIER_DISABLED'));
    }
    if (hasCredit && !isCloudSalesCreditEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_SALES_CREDIT_DISABLED'));
    }
    if (childDefinitions.some((child) => (
      !isCreditLikePaymentMethod(child?.paymentData?.paymentMethod || child?.paymentData?.method)
      && !isCloudCashierCompatiblePayment(child?.paymentData || {})
    ))) {
      throw friendlyCloudCashierError(new Error('CLOUD_SPLIT_PAYMENT_INCOMPATIBLE'));
    }
    const monetarySplit = ['equal_payment', 'custom_payment'].includes(splitIntent);
    if (!parentOrderId || !splitGroupId || !Array.isArray(childDefinitions)
      || childDefinitions.length > 8
      || (monetarySplit ? childDefinitions.length !== 1 : childDefinitions.length < 2)) {
      throw friendlyCloudCashierError(new Error('FINANCIAL_SPLIT_CONTRACT_INVALID'));
    }
    if (typeof parentExpectedVersion !== 'string' || !parentExpectedVersion.trim()) {
      throw friendlyCloudCashierError(new Error('RESTAURANT_ORDER_PREFLIGHT_REQUIRED'));
    }

    try {
      if (hasCreditDebt) assertCreditSalesPermission(actorHandle);
      const current = await cashRepository.getCurrentCashSession({ force: true });
      this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
      const currentSession = current?.cashSession || null;
      if (current?.success === false || !currentSession || currentSession.estado !== 'abierta' || current.readOnly || current.stateKnown === false) {
        throw new Error('CASH_SESSION_NOT_OPEN');
      }
      const currentActorKey = currentSession.actor_key || currentSession.actorKey || null;
      const currentStationId = current.cashStationId
        || currentSession.cashStationId
        || currentSession.cash_station_id
        || null;
      const resolvedCashSessionId = cashSessionId || currentSession.id;
      if (!resolvedCashSessionId || String(resolvedCashSessionId) !== String(currentSession.id)) {
        throw Object.assign(new Error('CASH_SESSION_STATION_MISMATCH'), { code: 'CASH_SESSION_STATION_MISMATCH' });
      }
      if (currentActorKey !== actorHandle.actorKey) {
        throw Object.assign(new Error('CASH_SESSION_ACTOR_MISMATCH'), { code: 'CASH_SESSION_ACTOR_MISMATCH' });
      }
      if (!isCanonicalCashStation(cashStationId)
        || !isCanonicalCashStation(currentStationId)
        || !areCashStationsEquivalent(cashStationId, currentStationId)) {
        throw Object.assign(new Error('CASH_SESSION_STATION_MISMATCH'), { code: 'CASH_SESSION_STATION_MISMATCH' });
      }
      if (localStationKey && current.localStationKey
        && localStationKey !== current.localStationKey) {
        throw Object.assign(new Error('CASH_SESSION_LOCAL_STATION_MISMATCH'), {
          code: 'CASH_SESSION_LOCAL_STATION_MISMATCH'
        });
      }

      const assertCloudSplitContextCurrent = async () => {
        this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
        const latest = await cashRepository.getCurrentCashSession({ force: true });
        this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
        const latestSession = latest?.cashSession || null;
        const latestStationId = latest?.cashStationId
          || latestSession?.cashStationId
          || latestSession?.cash_station_id
          || null;
        if (latest?.success === false || latest.readOnly || latest.stateKnown === false
          || latestSession?.estado !== 'abierta'
          || String(latestSession.id) !== String(resolvedCashSessionId)
          || (latestSession.actor_key || latestSession.actorKey) !== actorHandle.actorKey
          || !areCashStationsEquivalent(latestStationId, cashStationId)
          || (localStationKey && latest.localStationKey && latest.localStationKey !== localStationKey)) {
          throw Object.assign(new Error('CASH_SESSION_STATION_MISMATCH'), {
            code: 'CASH_SESSION_STATION_MISMATCH'
          });
        }
        actorHandle.assertCurrent('pos');
        return true;
      };

      const inventoryEnabled = isCloudSalesInventoryEnabled(details);
      const { mapLocalCheckoutToCloudSale, mapLocalCreditCheckoutToCloudSale } = await import('./salesCloudCashierMapper');
      const children = childDefinitions.map((child) => {
        const paymentData = {
          ...(child.paymentData || {}),
          cashSessionId: resolvedCashSessionId
        };
        const credit = isCreditLikePaymentMethod(paymentData.paymentMethod || paymentData.method);
        const mapped = credit
          ? mapLocalCreditCheckoutToCloudSale({
            sale: child.sale,
            processedItems: child.processedItems || [],
            paymentData,
            total: child.sale?.total,
            inventoryEnabled
          })
          : mapLocalCheckoutToCloudSale({
            sale: child.sale,
            processedItems: child.processedItems || [],
            paymentData,
            total: child.sale?.total,
            inventoryEnabled
          });
        const mappedSale = {
          ...mapped.sale,
          metadata: {
            ...(mapped.sale?.metadata || {}),
            source: 'split_bill_child',
            splitGroupId,
            splitParentId: parentOrderId,
            splitLabel: child.label || null
          }
        };
        return {
          label: child.label,
          sale: mappedSale,
          items: mapped.items,
          payments: mapped.payments,
          customer_id: mapped.customerId || mappedSale.customer_id || child.paymentData?.customerId || null,
          local_items: child.processedItems || [],
          payment_data: paymentData
        };
      });

      const request = {
        parent_order_id: parentOrderId,
        parent_order_version: parentExpectedVersion,
        split_group_id: splitGroupId,
        split_intent: splitIntent,
        split_payers: monetarySplit ? (childDefinitions[0]?.paymentData?.payers || []) : [],
        cash_session_id: resolvedCashSessionId,
        children
      };
      const idempotencyKey = 'sales.cloud_split:' + splitGroupId;

      this.assertCashierAuthoritySnapshotCurrent({ snapshot: capturedAuthority, actorContext: actorHandle });
      if (hasCreditDebt) assertCreditSalesPermission(actorHandle);

      const guardedActorHandle = createAuthorityGuardedActorHandle({
        actorHandle,
        authoritySnapshot: capturedAuthority
      });
      const response = await salesCloudRepository.createCloudSplitTableSale({
        licenseKey: context.licenseKey,
        split: request,
        cashSessionId: resolvedCashSessionId,
        idempotencyKey,
        actorHandle: guardedActorHandle,
        beforeFinancialDispatch: assertCloudSplitContextCurrent,
        project: applySplitSalesFinancialResponseProjection
      });

      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_SPLIT_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }

      if (inventoryEnabled) {
        const appliedSplitItems = Array.isArray(response.children)
          ? response.children
            .filter((child) => child?.sale?.inventory_effect_status === 'applied')
            .flatMap((child) => child.items || [])
          : (response.sales || [])
            .flatMap((committedSale, index) => committedSale?.inventory_effect_status === 'applied'
              ? (children[index]?.items || [])
              : []);
        if (appliedSplitItems.length > 0) {
          scheduleCommittedCloudInventoryReconciliation({
            licenseKey: context.licenseKey,
            items: appliedSplitItems,
            actorHandle: guardedActorHandle,
            source: 'split sale'
          });
        }
      }

      const projection = response?.projection || null;
      if (projection?.outcome === 'projection_failed') {
        throw projection.error || Object.assign(new Error('SALE_LOCAL_PROJECTION_FAILED'), { code: 'SALE_LOCAL_PROJECTION_FAILED' });
      }

      const projectedSales = projection?.result?.localSales || [];
      return {
        success: true,
        sourceMode: 'cloud_committed',
        cloudCommitted: true,
        parentOrderId,
        splitGroupId,
        childSaleIds: projectedSales.map((sale) => sale.id).filter(Boolean),
        childSales: projectedSales,
        total: total ?? response.total ?? null,
        response,
        projection,
        idempotencyKey,
        inventoryEnabled,
        creditSale: hasCredit,
        restaurantSettlement: response?.restaurant_settlement || null,
        atomicRestaurantSettlement: response?.restaurant_settlement?.success === true,
        pendingSyncRequired: false
      };
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] Split cloud no confirmado:', error);
      throw friendlyCloudCashierError(error);
    }
  },

  async processCloudLayawayCompletion({ request, licenseDetails = null } = {}) {
    const actorHandle = actorRuntimeController.capture('pos');
    const context = await getRuntimeContext();
    actorHandle.assertCurrent('pos');
    const details = licenseDetails || context.licenseDetails;
    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));
    if (!context.layawaysExperimentalEnabled || !context.licenseKey || !isCloudLayawaysEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_LAYAWAYS_DISABLED'));
    }

    const idempotencyKey = 'sales.layaway_complete:' + (request?.layaway_id || request?.layawayId || 'unknown');

    try {
      const response = await salesCloudRepository.createCloudLayawayCompletion({
        licenseKey: context.licenseKey,
        request,
        idempotencyKey,
        actorHandle,
        project: applyLayawayFinancialResponseProjection
      });
      actorHandle.assertCurrent('pos');
      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_LAYAWAY_COMPLETION_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }
      const projection = response?.projection || null;
      if (projection?.outcome === 'projection_failed') {
        throw projection.error || Object.assign(new Error('SALE_LOCAL_PROJECTION_FAILED'), { code: 'SALE_LOCAL_PROJECTION_FAILED' });
      }
      const localSale = projection?.result?.localSale || null;
      return {
        success: true,
        sourceMode: 'cloud_committed',
        cloudCommitted: true,
        saleId: localSale?.id || response.sale?.id || request?.sale?.id || null,
        cloudSaleId: response.sale?.id || null,
        folio: localSale?.folio || response.sale?.folio || null,
        posFolio: localSale?.posFolio || response.sale?.pos_folio || null,
        total: request?.sale?.total || response.sale?.total || null,
        response,
        projection,
        idempotencyKey,
        pendingSyncRequired: false
      };
    } catch (error) {
      Logger.error('[SalesCloud/Cashier] Layaway cloud no confirmado:', error);
      throw friendlyCloudCashierError(error);
    }
  },

  async processCloudCashierSale({
    sale,
    processedItems = [],
    paymentData = {},
    total,
    licenseDetails = null,
    restaurantOrder = null,
    productCatalog = [],
    batchCatalog = null,
    checkoutBinding = null,
    authoritySnapshot = null,
    expectedDeviceId = null
  } = {}) {
    const actorHandle = actorRuntimeController.capture();
    actorHandle.assertCurrent('pos');
    const context = await getRuntimeContext();
    actorHandle.assertCurrent('pos');
    await this.assertCashierOperationContextCurrent({
      snapshot: authoritySnapshot,
      deviceId: expectedDeviceId || context.deviceId,
      actorContext: actorHandle
    });
    const authorityActorHandle = createAuthorityGuardedActorHandle({ actorHandle, authoritySnapshot });
    const details = licenseDetails || context.licenseDetails;
    const creditSale = isCreditLikePaymentMethod(paymentData.paymentMethod || paymentData.method)
      || isCreditLikePaymentMethod(sale?.paymentMethod || sale?.payment_method);
    const createsNewDebt = hasNewCreditBalance({ sale: sale || {}, paymentData, total });
    const inventoryEnabled = isCloudSalesInventoryEnabled(details);
    const protectedCloudEcommerce = Boolean(restaurantOrder?.ecommerceCloudAuthorityGeneration);
    if (protectedCloudEcommerce && (!inventoryEnabled || creditSale !== createsNewDebt
      || !ownsDurableCloudEcommerceCheckout(restaurantOrder, checkoutBinding?.attemptId, actorHandle)
      || checkoutBinding?.orderId !== sale.id || restaurantOrder.id !== sale.id
      || !restaurantOrder.ecommercePaymentConfirmedAt || restaurantOrder.ecommerceConversionStatus !== 'processing_sale')) {
      throw Object.assign(new Error('ECOMMERCE_CLOUD_CHECKOUT_AUTHORITY_REQUIRED'), { code: 'ECOMMERCE_CLOUD_CHECKOUT_AUTHORITY_REQUIRED' });
    }
    const directPartial = sale?.metadata?.directPartialInventoryAuthorization || null;
    if (directPartial) {
      if (creditSale || createsNewDebt || !inventoryEnabled
          || restaurantOrder?.tableData || restaurantOrder?.orderType === 'table'
          || restaurantOrder?.isSaved || restaurantOrder?.restaurantOrderId
          || processedItems.some((item) => item.inventoryReservation?.source === 'table')) {
        const invalid = new Error('El descuento parcial cloud solo está autorizado para ventas directas con inventario, sin mesa ni fiado.');
        invalid.code = 'DIRECT_PARTIAL_CONTEXT_FORBIDDEN';
        throw invalid;
      }
      await salesCloudRepository.assertDirectPartialInventoryContract();
      actorHandle.assertCurrent('pos');
    }

    if (creditSale) assertCreditSalesPermission(actorHandle);

    if (!context.online) throw friendlyCloudCashierError(new Error('OFFLINE'));

    if (creditSale) {
      if (!context.experimentalEnabled || !context.licenseKey || !isCloudSalesCreditEnabled(details)) {
        throw friendlyCloudCashierError(new Error('CLOUD_SALES_CREDIT_DISABLED'));
      }
    } else if (!context.experimentalEnabled || !context.licenseKey || !isCloudSalesCashierEnabled(details)) {
      throw friendlyCloudCashierError(new Error('CLOUD_SALES_CASHIER_DISABLED'));
    }

    const { mapLocalCheckoutToCloudSale, mapLocalCreditCheckoutToCloudSale } = await import('./salesCloudCashierMapper');
    const payload = creditSale
      ? mapLocalCreditCheckoutToCloudSale({ sale, processedItems, paymentData, total, inventoryEnabled, productCatalog, batchCatalog })
      : mapLocalCheckoutToCloudSale({ sale, processedItems, paymentData, total, inventoryEnabled, productCatalog, batchCatalog });

    let idempotencyKey = (protectedCloudEcommerce ? cloudEcommerceFinancialKey(restaurantOrder) : null) || buildCloudSaleIdempotencyKey({
      sale,
      payload,
      deviceId: context.deviceId
    });

    let checkoutAttemptId = null;
    try {
      let restaurantSettlement = null;
      const cloudRestaurantAuthority = Boolean(
        restaurantOrder?.restaurantCloudHydrated === true
        || restaurantOrder?.reservationAuthority === 'cloud'
        || restaurantOrder?.cloudRestaurantOrderUpdatedAt
        || restaurantOrder?.restaurantCloudExpectedVersion
        || restaurantOrder?.cloudRestaurantOrderServerVersion
        || restaurantOrder?.restaurantOrderId
        || restaurantOrder?.cloudRestaurantOrderId
      );
      if (cloudRestaurantAuthority) {
        const parentOrderId = String(
          restaurantOrder?.localOrderId
          || restaurantOrder?.local_order_id
          || restaurantOrder?.id
          || sale?.id
          || ''
        ).trim();
        if (!parentOrderId) throw Object.assign(new Error('RESTAURANT_PARENT_ORDER_REQUIRED'), { code: 'RESTAURANT_PARENT_ORDER_REQUIRED' });
        actorHandle.assertCurrent('pos');
        const preflight = await preflightCloudRestaurantOrderSettlement({
          licenseKey: context.licenseKey,
          parentOrderId,
          parentSale: restaurantOrder,
          settlementTotal: total,
          actorHandle
        });
        actorHandle.assertCurrent('pos');
        if (preflight?.success !== true) {
          throw Object.assign(new Error(preflight?.message || preflight?.code || 'RESTAURANT_ORDER_PREFLIGHT_FAILED'), {
            code: preflight?.code || 'RESTAURANT_ORDER_PREFLIGHT_FAILED',
            response: preflight
          });
        }
        const parentOrderVersion = String(preflight.parentExpectedVersion || '').trim();
        if (!parentOrderVersion) throw Object.assign(new Error('RESTAURANT_ORDER_PREFLIGHT_REQUIRED'), { code: 'RESTAURANT_ORDER_PREFLIGHT_REQUIRED' });
        restaurantSettlement = {
          parent_order_id: parentOrderId,
          parent_order_version: parentOrderVersion,
          contract_version: 1
        };
      }

      const createSale = protectedCloudEcommerce ? salesCloudRepository.createProtectedCloudEcommerceSale : creditSale
        ? salesCloudRepository.createCloudCreditSale
        : (inventoryEnabled ? salesCloudRepository.createCloudCashierInventorySale : salesCloudRepository.createCloudCashierSale);

      let binding = checkoutBinding;
      if (!protectedCloudEcommerce && checkoutBinding?.attemptId && !getEcommerceBusinessIdempotencyKey(sale)) {
        const previous = await getFinancialIntentByIdempotencyKey({ idempotencyKey, actorHandle: authorityActorHandle });
        if (previous?.status === 'ABORTED') {
          const durableOrder = await db.table(STORES.SALES).get(checkoutBinding.orderId);
          const owner = durableOrder && {
            actorKey: durableOrder.checkoutActorKey,
            deviceRef: durableOrder.checkoutDeviceRef,
            tenant: { opaqueId: durableOrder.checkoutTenantOpaqueId,
              databaseName: durableOrder.checkoutTenantDatabaseName }
          };
          const ownsAttempt = ownsDurableCheckout(durableOrder, checkoutBinding.attemptId, authorityActorHandle);
          const validAbort = await verifyCheckoutAbort(previous, checkoutBinding.orderId, owner, idempotencyKey);
          if (!ownsAttempt || !validAbort) {
            throw new Error('CHECKOUT_FINANCIAL_BINDING_STALE');
          }
          binding = { ...checkoutBinding, predecessor: previous };
          idempotencyKey = `${idempotencyKey}:attempt:${checkoutBinding.attemptId}`;
        }
      }
      actorHandle.assertCurrent('pos');
      if (creditSale) assertCreditSalesPermission(actorHandle);
      await this.assertCashierOperationContextCurrent({
        snapshot: authoritySnapshot,
        deviceId: expectedDeviceId || context.deviceId,
        actorContext: actorHandle
      });
      checkoutAttemptId = markCheckoutFinancialDispatch({ orderId: sale.id, handle: actorHandle });
      const response = await createSale.call(salesCloudRepository, {
        licenseKey: context.licenseKey,
        ...payload,
        cashSessionId: paymentData.cashSessionId || paymentData.cash_session_id || null,
        customerId: payload.customerId || paymentData.customerId || sale?.customerId || null,
        operationType: protectedCloudEcommerce
          ? (creditSale ? 'sale.credit' : 'sale.cashier_inventory')
          : undefined,
        restaurantSettlement,
        idempotencyKey,
        actorHandle: authorityActorHandle,
        ...(binding ? { checkoutBinding: binding } : {}),
        project: applySalesFinancialResponseProjection
      });

      if (response?.success === false) {
        const error = new Error(response.message || response.code || 'CLOUD_CASHIER_SALE_FAILED');
        error.code = response.code;
        error.response = response;
        throw error;
      }

      const projection = response?.projection || null;
      const projectionDeferred = ['projection_failed', 'projection_deferred'].includes(projection?.outcome);
      const localSale = projection?.result?.localSale || null;

      if (inventoryEnabled && response.sale?.inventory_effect_status === 'applied') {
        scheduleCommittedCloudInventoryReconciliation({
          licenseKey: context.licenseKey,
          items: payload.items,
          actorHandle: authorityActorHandle,
          source: 'cashier sale'
        });
      }

      return {
        success: true,
        projectionDeferred,
        financialIntentId: response.financialIntentId,
        response,
        localSale,
        payload,
        idempotencyKey,
        inventoryEnabled,
        creditSale,
        restaurantSettlement: response?.restaurant_settlement || null,
        atomicRestaurantSettlement: response?.restaurant_settlement?.success === true
      };
    } catch (error) {
      if (checkoutAttemptId
        && ['ACTOR_PERMISSION_DENIED', CREDIT_SALES_PERMISSION_DENIED_CODE, 'FINANCIAL_PREFLIGHT_TIMEOUT'].includes(error.code)
        && !error.isFinancialOperationAmbiguous) {
        try {
          // Only a failed preparation with no durable financial owner can
          // return to cancellation. Existing/ambiguous intents stay fenced.
          const intent = await getFinancialIntentByIdempotencyKey({ idempotencyKey, actorHandle });
          if (!intent) restoreAbortedCheckoutCancellation({ orderId: sale.id, checkoutAttemptId, handle: actorHandle });
        } catch { /* Keep the operation fenced when its outcome cannot be read. */ }
      }
      Logger.error('[SalesCloud/Cashier] Venta cloud no confirmada:', error);
      const mapped = friendlyCloudCashierError(error);
      if (error.isFinancialOperationAmbiguous) Object.assign(mapped, {
        isFinancialOperationAmbiguous: true, financialIntentId: error.financialIntentId,
        financialIdempotencyKey: error.financialIdempotencyKey, financialStatus: error.financialStatus,
        financialResponseValidated: error.financialResponseValidated === true
      });
      throw mapped;
    }
  }
};

export const salesCloudCashierServiceInternals = Object.freeze({
  CLOUD_RECOVERY_PAGE_LIMIT,
  CLOUD_RECOVERY_MAX_PAGES,
  CLOUD_SALE_VERIFICATION_PENDING,
  getRuntimeContext,
  getEcommerceBusinessIdempotencyKey,
  buildCloudSaleIdempotencyKey,
  getCloudSaleConversionKey,
  matchesCommittedCloudSale,
  normalizeCloudSalesPayload,
  buildRecoveryDateFrom,
  saveRecoveredCloudSale,
  findAndRecoverCloudSale
});

export default salesCloudCashierService;
