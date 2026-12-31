import {
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
  ECOMMERCE_POS_DRAFT_PREPARE_FAILED
} from '../../services/ecommerce/ecommercePosErrorCodes';
import { create } from 'zustand';
import { setAdminUpdateCartStateReader } from '../../pwa/adminUpdateSafety';
import { createJSONStorage, persist } from 'zustand/middleware';
import { useAppStore } from '../../store/useAppStore';
import { createOrderActions, getInventoryReservationKey, getSessionAvailableStock, getCartAvailableStock, getInventoryClaimQuantity } from '../../store/orderActions';
import { generateID, showConfirmModal, showMessageModal } from '../../services/utils';
import { usePosCatalogStore } from '../../store/usePosCatalogStore';
import { evaluateProvisionalCartChange, isDirectUnitCartItem, validateCartCheckoutPriority } from '../../services/sales/localCartPriority';
import { db, STORES } from '../../services/db/dexie';
import { normalizeStock } from '../../services/db/utils';
import { SALE_STATUS } from '../../services/sales/financialStats';
import { Money } from '../../utils/moneyMath';
import { withOrderTotals } from '../../services/sales/orderTotals';
import { releaseCommittedStock } from '../../services/sales/inventoryFlow';
import {
  assertRestaurantCloudTableEditable,
  isRestaurantCloudTableShadow,
  isRestaurantCloudTableTerminal
} from '../../services/restaurant/restaurantCloudTableGuards';
import { reconcileActiveTableReservations } from '../../services/sales/tableReservationReconciliation';
import { getCartLineId, getCartProductId, normalizeCartItems } from '../../utils/cartLineIdentity';
import { releaseEcommerceOrderPosDraft } from '../../services/ecommerce/ecommerceOrderService';
import {
  getOrderDeviceId,
  getNextPersistedOrderVersion,
  normalizeOrderRevision,
  selectNewestOrder,
  touchOrderVersion
} from '../../services/orders/orderVersioning';
import {
  canAccessTenantOwnedRuntimeCache,
  localTenantAccessController
} from '../../services/tenant/localTenantPolicy';
import { tenantScopedZustandStorage, registerTenantStorageHydrator, suspendTenantStorageWrites } from '../../services/tenant/tenantScopedStorage';
import { captureRefundsActorHandle } from '../../services/auth/refundsActorAuthorization';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { hasBoundDispatchedDirectReview, ownsDurableCheckout, checkoutAttemptFields, clearedCheckoutAttempt, releaseCheckoutWithoutIntent, isCheckoutPendingReview, isLinkedDirectDraft, isDirectCheckoutDraft, isEmptyUncommittedCommercialCart, isCommerciallyParkedCheckout, isParkedCloudEcommerceReview, isParkedEcommerceFinancialReview, isPendingEcommerceFinancialReviewFence, countCommercialOrders, preferredCommercialOrderId, ownsCloudEcommercePreparation, ownsDurableCloudEcommerceCheckout, checkoutIntentsForOrder, claimsCheckoutCloudSale, CHECKOUT_CLOUD_FIELDS, checkoutIntentLocalSaleReferences, CHECKOUT_SALE_REFERENCE_FIELDS, CHECKOUT_ATTEMPT_FIELDS, CHECKOUT_INTENT_FIELDS, CHECKOUT_KEY_FIELDS } from '../../services/financial/checkoutAttemptRecovery';
import { hasCommittedCheckoutReceipt } from '../../services/auth/committedCheckoutLockReconciliation';
import { cancelOriginRestaurantTable } from '../../services/restaurant/restaurantOriginCancellation';
import {
  normalizeStableSaleTimestamp,
  resolveImmutableOrderCreatedAt
} from '../../services/sales/stableSaleTimestamp';

const CHECKOUT_PROOF_IDENTITY_FIELDS = [
  ...CHECKOUT_SALE_REFERENCE_FIELDS,
  ...CHECKOUT_ATTEMPT_FIELDS,
  ...CHECKOUT_INTENT_FIELDS,
  ...CHECKOUT_KEY_FIELDS,
  'checkoutDirectReviewHashV1', 'requestHash', 'request_hash',
  'checkoutActorKey', 'actorKey', 'originActorKey', 'actor_key',
  'checkoutActorId', 'originActorId', 'checkoutActorType', 'originActorType',
  'checkoutActorGeneration', 'actorGeneration', 'originActorGeneration',
  'checkoutActorSessionId', 'actorSessionId', 'originActorSessionId',
  'checkoutDeviceRef', 'deviceRef', 'originDeviceRef',
  'checkoutTenantOpaqueId', 'tenantOpaqueId', 'originTenantOpaqueId',
  'checkoutTenantDatabaseName', 'tenantDatabaseName', 'originTenantDatabaseName',
  ...CHECKOUT_CLOUD_FIELDS
];

const CHECKOUT_SALE_PROOF_FIELDS = [
  'id', 'status', 'sourceMode', 'cloudSalesSyncStatus', 'cloudSaleId',
  'checkoutAttemptId', 'localCheckoutAttemptId', 'payments', 'total', 'subtotal', 'subTotal',
  'paymentMethod', 'paymentStatus', 'abono', 'originalBalanceDue', 'customerId', 'timestamp', 'soldAt', 'committedAt', 'salesChannel',
  'ecommerceOrderId', 'ecommerceOrderCode', 'cancellationId', 'cancellationStatus', 'cancelledAt',
  'reversalStatus', 'cashReversalStatus', 'creditReversalStatus',
  'tax', 'taxes', 'taxTotal', 'discount', 'discounts', 'discountTotal', 'currency',
  'folio', 'posFolio', 'cloudFolio', 'effectsStatus', 'inventoryEffectStatus', 'inventory_effect_status',
  'inventoryReversalStatus', 'inventory_reversal_status', 'cashEffectStatus', 'cash_effect_status',
  'cashMovementId', 'cash_movement_id', 'cashSessionId', 'cash_session_id',
  'creditEffectStatus', 'credit_effect_status', 'customerLedgerId', 'creditLedgerChargeId', 'creditLedgerPaymentId',
  'creditCustomerDebtBefore', 'creditCustomerDebtAfter'
];

const CHECKOUT_SALE_ITEM_PROOF_FIELDS = [
  'id', 'lineId', 'line_id', 'cartLineId', 'cart_line_id', 'productId', 'product_id', 'parentId',
  'variantId', 'variant_id', 'size', 'talla', 'color', 'colorName', 'attributes',
  'variantAttributes', 'variant_attributes', 'batchId', 'batch_id', 'batchSku', 'batch_sku',
  'batchExpiryDate', 'batch_expiry_date', 'batchesUsed', 'batches_used', 'stockSource', 'stock_source',
  'inventoryReservation', 'inventory_reservation', 'stockDeducted', 'stock_deducted',
  'selectedModifiers', 'selected_modifiers', 'quantity', 'qty', 'price', 'unitPrice', 'unit_price',
  'cost', 'unitCost', 'unit_cost', 'inventoryCostTotal', 'costCapturedAtSale',
  'inventory_cost_total', 'cost_captured_at_sale', 'lineTotal', 'line_total', 'lineSubtotal', 'line_subtotal',
  'subtotal', 'total', 'exactTotal', 'exact_total', 'discountAmount', 'discount_amount', 'discount',
  'discountReason', 'discount_reason', 'tax', 'taxAmount', 'tax_amount'
];

const CHECKOUT_SALE_ITEM_METADATA_PROOF_FIELDS = [
  'parentId', 'lineId', 'cartLineId', 'batchesUsed', 'batches_used', 'stockDeducted',
  'inventoryReservation', 'inventory_reservation', 'discount', 'discountReason', 'discount_reason',
  'stockSource', 'stock_source', 'selectedModifiers', 'selected_modifiers'
];

const CHECKOUT_LOG_PROOF_FIELDS = [
  'timestamp', 'folio', 'creditEffectStatus', 'creditLedgerChargeId', 'creditLedgerPaymentId',
  'id', 'saleId', 'type', 'status', 'sourceMode', 'cloudSaleId', 'amount', 'total', 'currency', 'payments'
];

const CHECKOUT_INTENT_PROOF_FIELDS = [
  'id', 'operationType', 'idempotencyKey', 'ledgerVersion', 'requestContractVersion',
  'requestPayload', 'canonicalRequest', 'requestHash', 'status', 'lastReceiptStatus', 'projectionStatus',
  'responsePayload', 'dispatchAttemptCount', 'firstDispatchAt', 'lastDispatchAt',
  'originActorKey', 'originActorId', 'originActorType', 'originActorGeneration', 'originActorSessionId',
  'originDeviceRef', 'originTenantOpaqueId', 'originTenantDatabaseName', 'originTenantGeneration',
  'cashSessionId', 'cashStationId'
];

const selectCheckoutProofFields = (row, fields) => {
  const selected = {};
  if (!row || typeof row !== 'object') return selected;
  fields.forEach(field => {
    if (Object.prototype.hasOwnProperty.call(row, field)) selected[field] = row[field];
  });
  return selected;
};

const checkoutSaleProofSnapshot = sale => {
  const snapshot = selectCheckoutProofFields(sale, CHECKOUT_SALE_PROOF_FIELDS);
  if (Object.prototype.hasOwnProperty.call(sale || {}, 'items')) {
    snapshot.items = Array.isArray(sale.items) ? sale.items.map(item => {
      const line = selectCheckoutProofFields(item, CHECKOUT_SALE_ITEM_PROOF_FIELDS);
      if (Object.prototype.hasOwnProperty.call(item || {}, 'metadata')) {
        line.metadata = item.metadata && typeof item.metadata === 'object'
          ? selectCheckoutProofFields(item.metadata, CHECKOUT_SALE_ITEM_METADATA_PROOF_FIELDS) : item.metadata;
      }
      return line;
    }) : sale.items;
  }
  return snapshot;
};

const checkoutIntentProofSnapshot = intent => ({
  financial: selectCheckoutProofFields(intent, CHECKOUT_INTENT_PROOF_FIELDS),
  localSaleReferences: checkoutIntentLocalSaleReferences(intent),
  identities: [
    intent,
    intent?.checkoutBinding,
    intent?.requestPayload?.sale,
    intent?.canonicalRequest?.sale,
    intent?.responsePayload,
    intent?.responsePayload?.sale
  ].map(row => selectCheckoutProofFields(row, CHECKOUT_PROOF_IDENTITY_FIELDS))
});

const appliedCheckoutProofSnapshot = ({ sale, logs, intent }) => ({
  sale: checkoutSaleProofSnapshot(sale),
  logs: (logs || []).map(log => ({
    proof: selectCheckoutProofFields(log, CHECKOUT_LOG_PROOF_FIELDS),
    binding: selectCheckoutProofFields(log.checkoutBinding, CHECKOUT_PROOF_IDENTITY_FIELDS),
    identity: selectCheckoutProofFields(log, CHECKOUT_PROOF_IDENTITY_FIELDS)
  })),
  intent: checkoutIntentProofSnapshot(intent),
  identities: [
    sale,
    sale?.checkoutBinding,
    intent,
    intent?.checkoutBinding,
    intent?.requestPayload?.sale,
    intent?.canonicalRequest?.sale,
    intent?.responsePayload,
    intent?.responsePayload?.sale,
    ...(logs || [])
  ].map(row => selectCheckoutProofFields(row, CHECKOUT_PROOF_IDENTITY_FIELDS))
});

const isHiddenDirectDraft = (order, actor) => isLinkedDirectDraft(order) && (
  !actor?.actorKey || order.checkoutActorKey !== actor.actorKey
  || (order.checkoutTenantOpaqueId && order.checkoutTenantOpaqueId !== actor.tenant?.opaqueId)
  || (order.checkoutTenantDatabaseName && order.checkoutTenantDatabaseName !== actor.tenant?.databaseName)
);

// Keep provisional stock unavailable without publishing customer, order,
// line or payment details. Rebuild from the same snapshot as activeOrders.
const isolateDrafts = (orders, actor) => {
  const quantities = new Map();
  for (const [id, order] of orders) {
    if (!isHiddenDirectDraft(order, actor)) continue;
    orders.delete(id);
    if (order.isSaved) continue;
    for (const item of order.items || []) {
      const key = getInventoryReservationKey(item);
      const units = getInventoryClaimQuantity(item.quantity);
      if (key) quantities.set(key, (quantities.get(key) || 0) + units);
      if (isDirectUnitCartItem(item)) {
        const direct = 'unit:' + (getCartProductId(item) || item.id);
        quantities.set(direct, (quantities.get(direct) || 0) + units);
      }
    }
  }
  return quantities.size ? key => quantities.get(key) || 0 : null;
};

const normalizeTableData = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
};

// Utilidad local para calcular el total exacto de una orden
const getSellableItems = (order = []) => (
  (order || []).filter((item) => Number(item?.quantity) > 0)
);

const calculateOrderTotalExact = (order = []) => {
  const exactTotal = getSellableItems(order).reduce((sum, item) => {
    const lineTotal = Money.multiply(item.price || 0, item.quantity);
    return Money.add(sum, lineTotal);
  }, Money.init(0));

  return Money.toNumber(exactTotal);
};

// Both entry points must derive the same checkout protection from the durable row.
const hasCheckoutProtection = sale => Boolean(isParkedCloudEcommerceReview(sale)
  || isParkedEcommerceFinancialReview(sale) || isPendingEcommerceFinancialReviewFence(sale) || sale.isLockedForCheckout
  || (sale.checkoutAttemptId && sale.checkoutSaleTimestamp)
  || sale.checkoutFinancialIntentId || sale.checkoutFinancialIdempotencyKey || isLinkedDirectDraft(sale));

const getDurableCheckoutDraftFields = (order, lockedAt) => {
  const items = normalizeCartItems(order.items);
  const ecommerceMetadata = order.origin === 'ecommerce'
    ? Object.fromEntries(Object.entries(order).filter(([key, value]) => (
      key.startsWith('ecommerce') && value !== undefined
    )))
    : {};
  const expectedTotal = Number(order.expectedTotal);
  const total = order.origin === 'ecommerce' && Number.isFinite(expectedTotal)
    ? expectedTotal
    : (order.total || 0);

  const draftFields = {
    items,
    total,
    customerId: order.customer?.id || order.customerId || null,
    saleDiscount: order.saleDiscount || null,
    updatedAt: order.updatedAt || lockedAt,
    revision: normalizeOrderRevision(order.revision)
  };

  return order.origin === 'ecommerce'
    ? {
      ...draftFields,
      subtotal: order.expectedSubtotal,
      expectedSubtotal: order.expectedSubtotal,
      expectedDeliveryFee: order.expectedDeliveryFee,
      expectedDiscountTotal: order.expectedDiscountTotal,
      expectedTaxTotal: order.expectedTaxTotal,
      expectedTotal: order.expectedTotal,
      currency: order.currency,
      fulfillmentMethod: order.fulfillmentMethod,
      ...ecommerceMetadata
    }
    : draftFields;
};

const ECOMMERCE_CHECKOUT_STATE_FIELDS = new Set([
  'ecommerceCheckoutInitiationStatus', 'ecommerceCloudAuthorityState',
  'ecommerceRemoteCloudAuthorityGeneration', 'ecommerceRemoteCloudAuthorityState', 'ecommerceRemoteCloudPreparationAuthorized',
  'ecommerceCheckoutLifecycleVersion', 'ecommercePaymentConfirmedAt',
  'ecommerceConversionStatus', 'ecommerceConversionStartedAt', 'ecommerceConversionCompletedAt',
  'ecommerceConversionAttemptId', 'ecommerceConversionActorIdentity', 'ecommerceConversionRecoveryFromStatus',
  'ecommerceConversionError', 'ecommerceCheckoutGateStatus', 'ecommerceCheckoutGateCode',
  'ecommerceCheckoutGateMessage', 'ecommerceCheckoutDiagnostic', 'ecommerceRemoteContractVersion', 'ecommerceRemoteConversionStatus',
  'ecommerceRemoteConversionAttemptId', 'ecommerceRemoteReservedSaleId', 'ecommerceRemoteConversionStartedAt',
  'ecommerceRemoteConversionKey', 'ecommerceRemoteResponseCode',
  'ecommerceRemoteConvertedSaleId', 'ecommerceRemoteDraftStatus', 'ecommerceRemoteOrderStatus',
  'ecommerceRemoteStateVerifiedAt', 'ecommerceRemoteClaimOwned', 'ecommerceRemoteClaimValid', 'ecommerceRemoteClaimExpiresAt',
  'ecommerceRemoteConversionOwned', 'ecommerceCheckoutLockAttemptId', 'ecommerceCheckoutLockActorIdentity',
  'ecommerceCanonicalCheckoutAttemptId', 'ecommerceCheckoutSnapshot', 'ecommerceConvertedSaleId',
  'ecommerceConvertedSaleFolio', 'ecommerceSaleExecutionMode', 'ecommerceInventoryStatus',
  'ecommerceInventoryError', 'ecommerceInventoryResolvedAt', 'ecommerceInventoryResolutionVersion'
]);

const hydrateOpenSale = (sale, { explicit = false } = {}) => {
  const remote = isRestaurantCloudTableShadow(sale) || isRestaurantCloudTableTerminal(sale);
  const protectedCheckout = hasCheckoutProtection(sale);
  const preserveCheckout = protectedCheckout || sale.checkoutDraft === true || Boolean(sale.checkoutAttemptId);
  return {
    ...((remote || preserveCheckout) ? sale : {}),
    id: sale.id,
    isLockedForCheckout: protectedCheckout,
    items: normalizeCartItems(sale.items),
    customer: sale.customerId ? { id: sale.customerId } : null,
    tableData: normalizeTableData(sale.tableData),
    createdAt: resolveImmutableOrderCreatedAt({ durableOrder: sale, fallbackToNow: explicit }),
    total: preserveCheckout || isRestaurantCloudTableShadow(sale)
      ? sale.total ?? 0
      : sale.total || (explicit ? calculateOrderTotalExact(sale.items) : 0),
    isSaved: sale.checkoutDraft !== true,
    folio: sale.folio || null,
    fulfillmentStatus: sale.fulfillmentStatus || 'open',
    revision: normalizeOrderRevision(sale.revision),
    updatedAt: sale.updatedAt || sale.timestamp || (explicit ? new Date().toISOString() : null),
    deviceId: sale.deviceId || null,
    ...(explicit ? {
      restaurantOrderId: sale.restaurantOrderId,
      cloudRestaurantOrderId: sale.cloudRestaurantOrderId,
      cloudRestaurantOrderUpdatedAt: sale.cloudRestaurantOrderUpdatedAt,
      restaurantCloudExpectedVersion: sale.restaurantCloudExpectedVersion,
      restaurantCancellationCleanupPending: sale.restaurantCancellationCleanupPending,
      restaurantCloudTerminalState: sale.restaurantCloudTerminalState,
      orderType: sale.orderType
    } : {})
  };
};

const EMPTY_ORDER_ITEMS = Object.freeze([]);

const cleanupPersistedOrder = async (orderId, actorHandle, noteLine, cloudConfirmed = false) => db.transaction(
  'rw', [db.table(STORES.SALES), db.table(STORES.MENU), db.table(STORES.PRODUCT_BATCHES)], async () => {
    const existing = await db.table(STORES.SALES).get(orderId);
    // Settled or already-cancelled orders must never release a second time.
    if (!existing || existing.status !== SALE_STATUS.OPEN || existing.splitReservationReconciledAt) return;
    if (isLinkedDirectDraft(existing)) throw new Error("No se puede cancelar una orden en proceso de pago.");
    if (existing.ecommerceCloudAuthorityGeneration || existing.ecommerceFinancialReviewFence
      || existing.ecommerceFinancialReviewPersistencePending === true
      || isParkedEcommerceFinancialReview(existing)) throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
    if (!cloudConfirmed || isRestaurantCloudTableShadow(existing)) assertRestaurantCloudTableEditable(existing, 'cancel');
    const refundActorHandle = actorHandle || captureRefundsActorHandle();
    const assertActorCurrent = () => refundActorHandle.assertCurrent('refunds');
    assertActorCurrent();
    await reconcileActiveTableReservations({ db, STORES, confirmedCancelOrderId: cloudConfirmed ? orderId : null });
    await releaseCommittedStock(getSellableItems(existing.items), { db, STORES, assertActorCurrent });
    assertActorCurrent();
    await db.table(STORES.SALES).update(orderId, {
      status: SALE_STATUS.CANCELLED,
      fulfillmentStatus: 'cancelled',
      notes: existing.notes && String(existing.notes).trim() ? `${existing.notes}\n${noteLine}` : noteLine,
      updatedAt: new Date().toISOString(),
      restaurantCancellationCleanupPending: null
    });
    assertActorCurrent();
  }
);
const cancelPersistedOrder = (orderId, actorHandle, noteLine, onCloudConfirmed) => cancelOriginRestaurantTable({
  orderId, actorHandle, onCloudConfirmed,
  cancelLocal: (cloudConfirmed) => cleanupPersistedOrder(orderId, actorHandle, noteLine, cloudConfirmed)
});

export const selectCurrentOrder = (state) => (
  state.currentOrderId ? state.activeOrders.get(state.currentOrderId) || null : null
);

export const selectCurrentOrderItems = (state) => (
  selectCurrentOrder(state)?.items || EMPTY_ORDER_ITEMS
);

export const selectCurrentOrderCustomer = (state) => (
  selectCurrentOrder(state)?.customer || null
);

export const selectCurrentOrderTableData = (state) => (
  selectCurrentOrder(state)?.tableData || null
);

/**
 * Hook para gestionar múltiples órdenes simultáneas en el POS.
 */
export const useActiveOrders = create(
  persist((unsafeSet, get) => {
    const set = (...args) => {
      if (!canAccessTenantOwnedRuntimeCache()) return;
      unsafeSet(...args);
    };
    let priorityConfirmationPending = false;
    const rememberCancellationReceipt = (orderId, receipt) => set((state) => {
      const order = state.activeOrders.get(orderId);
      if (!order || isRestaurantCloudTableShadow(order)) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, { ...order, restaurantCloudTerminalState: 'terminal',
        restaurantCloudTerminalPaymentStatus: 'cancelled', restaurantCancellationCleanupPending: { receipt } });
      return { activeOrders };
    });

    return ({
    activeOrders: new Map(),
    currentOrderId: null,
    isLoading: false,
    pendingInventoryResolutions: new Map(),
    // Aviso contextual efímero: nunca se guarda con los carritos.
    inventoryConflictNotice: null,
    dismissInventoryConflictNotice: () => set({ inventoryConflictNotice: null }),
    openInventoryConflictSource: () => {
      const state = get();
      const notice = state.inventoryConflictNotice;
      if (!notice?.sourceOrderId || state.currentOrderId !== notice.orderId) return false;
      const source = state.activeOrders.get(notice.sourceOrderId);
      const target = state.activeOrders.get(notice.orderId);
      if (!source || !target || source.isSaved || source.isLockedForCheckout
        || target.isLockedForCheckout || source.origin === 'ecommerce'
        || !source.items?.some((item) =>
          getInventoryReservationKey(item) === notice.reservationKey
          && Number(item.quantity) > 0)) {
        set({ inventoryConflictNotice: null });
        return false;
      }
      try {
        const actor = actorRuntimeController.capture('pos');
        actor.assertCurrent();
        if (!actor.actorKey || actor.actorKey !== source.actorKey
          || actor.actorKey !== target.actorKey) return false;
        get().switchOrder(notice.sourceOrderId);
        return get().currentOrderId === notice.sourceOrderId;
      } catch {
        return false;
      }
    },
    ...createOrderActions(set, get),
    requestLocalCartReassignment: (orderId, proposedItems, initialConflict) => {
      if (priorityConfirmationPending) return;
      let actorHandle;
      try {
        actorHandle = actorRuntimeController.capture('pos');
      } catch {
        showMessageModal('Inicia sesión con un operador autorizado antes de reasignar productos.', null, { type: 'warning' });
        return;
      }
      const originalState = get();
      const originalTarget = originalState.activeOrders.get(orderId);
      const initialDonors = initialConflict.donors;
      if (!originalTarget || initialDonors.length === 0) return;
      const donorDescriptions = initialDonors.map((donor) =>
        `• ${donor.name}: ${donor.units} unidad(es)`
      ).join('\n');
      const productName = initialConflict.product?.name || initialConflict.productKey;
      const confirmationText = `¿Reasignar ${initialConflict.shortfall} unidad(es) de ${productName}?\n` +
        `Solicitadas: ${initialConflict.requested}. Físicas: ${initialConflict.physical}. ` +
        `Reserva formal: ${initialConflict.committed}. Disponibles: ${initialConflict.available}.\n` +
        `Se retirarán de:\n${donorDescriptions}\n` +
        'Esta prioridad es solo de los carritos de esta sesión, no una reserva entre dispositivos.';
      priorityConfirmationPending = true;
      void (async () => {
        try {
          const confirmed = await showConfirmModal(confirmationText, {
            title: 'Reasignar unidades entre ventas',
            confirmButtonText: 'Sí, reasignar',
            cancelButtonText: 'Conservar ventas'
          });
          if (!confirmed) return;
          actorHandle.assertCurrent();
          // Stock and formal reservations are reread before any irreversible local mutation.
          const latestProduct = await db.table(STORES.MENU).get(initialConflict.productKey);
          actorHandle.assertCurrent();
          const snapshot = get();
          if (snapshot.currentOrderId !== orderId
            || snapshot.activeOrders.get(orderId) !== originalTarget
            || latestProduct?.trackStock !== true
            || !Number.isFinite(Number(latestProduct?.stock))) {
            throw new Error('La venta activa o el inventario cambió. No se reasignó nada.');
          }
          const newConflict = evaluateProvisionalCartChange({
            state: snapshot, orderId, nextItems: proposedItems, catalog: [latestProduct]
          });
          if (newConflict?.code !== 'LOCAL_PRIORITY_CONFLICT'
            || newConflict.shortfall !== initialConflict.shortfall
            || newConflict.donors.length !== initialDonors.length
            || newConflict.donors.some((donor, i) => (
              donor.orderId !== initialDonors[i].orderId
              || donor.lineIndex !== initialDonors[i].lineIndex
              || donor.units !== initialDonors[i].units
              || snapshot.activeOrders.get(donor.orderId) !== initialDonors[i].order
            ))) {
            throw new Error('La disponibilidad o las ventas cambiaron. Repite la operación.');
          }
          let applied = false;
          set((live) => {
            actorHandle.assertCurrent();
            if (live.activeOrders.get(orderId) !== originalTarget
              || newConflict.donors.some((donor) => live.activeOrders.get(donor.orderId) !== donor.order)) {
              return live;
            }
            const activeOrders = new Map(live.activeOrders);
            const groupedDonors = new Map();
            for (const donor of newConflict.donors) {
              if (!groupedDonors.has(donor.orderId)) {
                groupedDonors.set(donor.orderId, [...donor.order.items]);
              }
              const lines = groupedDonors.get(donor.orderId);
              const source = lines[donor.lineIndex];
              lines[donor.lineIndex] = { ...source, quantity: source.quantity - donor.units, exceedsStock: false };
            }
            for (const [donorId, lines] of groupedDonors) {
              const sourceOrder = live.activeOrders.get(donorId);
              const remaining = lines.filter((line) => Number(line.quantity) > 0);
              activeOrders.set(donorId, withOrderTotals({
                ...sourceOrder, items: remaining, ...touchOrderVersion(sourceOrder)
              }));
            }
            const transferredItems = proposedItems.map((item) => (
              isDirectUnitCartItem(item)
              && String(getCartProductId(item) || item.id) === String(initialConflict.productKey)
                ? { ...item, exceedsStock: false }
                : item
            ));
            activeOrders.set(orderId, withOrderTotals({
              ...originalTarget, items: transferredItems, ...touchOrderVersion(originalTarget)
            }));
            applied = true;
            return { activeOrders };
          });
          if (!applied || get().activeOrders.get(orderId) === originalTarget) {
            throw new Error('No se pudo actualizar la sesión. Las ventas se conservaron.');
          }
        } catch (error) {
          showMessageModal(error?.message || 'No se reasignó el inventario.', null, { type: 'warning' });
        } finally {
          priorityConfirmationPending = false;
        }
      })();
    },
    /** Flag local: true mientras la orden activa está en proceso de cobro */
    isCurrentOrderLocked: false,

    /**
     * @returns {Object|null} La orden activa siendo editada
     */

    /**
     * @returns {number} Cantidad de órdenes en sesión
     */

    /**
     * @returns {boolean} True si hay más de una orden
     */

    /**
     * @returns {Array<Object>} Lista de todas las órdenes
     */

    /**
     * Crea nueva orden vacía y la activa
     * @param {string} [customerId] - ID del cliente opcional
     * @param {string} [tableData] - Referencia o datos de mesa opcional
     * @returns {string} El ID de la orden creada
     */
    createOrder: (customerId = null, tableData = null) => {
      const state = get();
      const now = new Date().toISOString();

      // Ya no se bloquea la creación de nuevas órdenes vacías
      // para permitir abrir pestañas a clientes que se atrasan.

      const enableMultipleOrders = useAppStore.getState().enableMultipleOrders === true;
      const commercialCount = countCommercialOrders(state.activeOrders);
      if (!enableMultipleOrders && commercialCount >= 1) {
        return null; // Block creation if multiple orders are disabled and there's already one
      }

      if (commercialCount >= 10) {
        throw new Error("Límite máximo de 10 órdenes simultáneas alcanzado.");
      }

      const id = generateID('sal');
      const newOrder = {
        id,
        items: [],
        customer: customerId ? { id: customerId } : null,
        tableData: normalizeTableData(tableData),
        createdAt: now,
        updatedAt: now,
        revision: 0,
        deviceId: getOrderDeviceId(),
        actorKey: actorRuntimeController.getState().actorKey || null,
        isSaved: false,
        total: 0,
        folio: null
      };

      const nextOrders = new Map(state.activeOrders);
      nextOrders.set(id, newOrder);

      set({ activeOrders: nextOrders });
      get().switchOrder(id);

      return id;
    },

    /** Remove only the named tab, even if the Multiple Sales toggle changed. */
    detachOrderFromSession: (orderId, expectedOrder = null) => {
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order) return { success: true };
      if (expectedOrder && order !== expectedOrder) {
        return { success: false, message: 'La orden cambió durante la operación.' };
      }
      const actorKey = actorRuntimeController.getState().actorKey;
      if (order.actorKey && order.actorKey !== actorKey) {
        return { success: false, message: 'Esta venta pertenece a otro operador.' };
      }
      const nextOrders = new Map(state.activeOrders);
      nextOrders.delete(orderId);
      const preferredOrderId = state.currentOrderId === orderId
        ? preferredCommercialOrderId(nextOrders) : state.currentOrderId;
      const nextCurrentOrderId = preferredOrderId
        && !isCommerciallyParkedCheckout(nextOrders.get(preferredOrderId))
        ? preferredOrderId : preferredCommercialOrderId(nextOrders);
      set({
        activeOrders: nextOrders,
        currentOrderId: nextCurrentOrderId,
        isCurrentOrderLocked: nextCurrentOrderId
          ? Boolean(nextOrders.get(nextCurrentOrderId)?.isLockedForCheckout) : false
      });
      if (get().activeOrders.has(orderId)) {
        return { success: false, message: 'La sesión impidió cerrar la pestaña.' };
      }
      if (!nextCurrentOrderId) get().createOrder();
      return { success: true };
    },

    /**
     * Establish the immutable creation timestamp for an active order once.
     * Checkout snapshots consume this value even when the order has never
     * been written to SALES; the financial core must not mint a new timestamp
     * on every retry.
     */
    ensureOrderCreationTimestamp: (orderId = get().currentOrderId) => {
      const state = get();
      const order = orderId ? state.activeOrders.get(orderId) : null;
      if (!order) return null;

      const existingTimestamp = normalizeStableSaleTimestamp(order.createdAt);
      const stableTimestamp = existingTimestamp || new Date().toISOString();
      if (order.createdAt === stableTimestamp) return stableTimestamp;

      const nextOrders = new Map(state.activeOrders);
      nextOrders.set(orderId, { ...order, createdAt: stableTimestamp });
      set({ activeOrders: nextOrders });

      const persistedOrder = get().activeOrders.get(orderId);
      return persistedOrder?.createdAt === stableTimestamp ? stableTimestamp : null;
    },

    // Persist a protected Cloud preparation without reserving stock again.
    // Remote acquisition is already committed; failures never release it.
    persistEcommerceCloudPreparation: async (draft, capturedHandle = null, predecessor = null) => {
      const handle = capturedHandle || actorRuntimeController.capture('pos');
      handle.assertCurrent('pos');
      const matches = row => row?.origin === 'ecommerce'
        && row.id === draft.id && row.ecommerceOrderId === draft.ecommerceOrderId
        && row.ecommerceLicenseIdentity === draft.ecommerceLicenseIdentity
        && row.ecommerceCloudAuthorityGeneration === draft.ecommerceCloudAuthorityGeneration
        && row.ecommerceConversionAttemptId === draft.ecommerceConversionAttemptId
        && row.ecommerceConversionActorIdentity === handle.actorKey
        && row.ecommerceCloudAuthorityDeviceRef === draft.ecommerceCloudAuthorityDeviceRef
        && row.ecommerceCloudLocalDeviceRef === handle.deviceRef
        && row.ecommerceCloudTenantOpaqueId === handle.tenant?.opaqueId
        && row.ecommerceCloudTenantDatabaseName === handle.tenant?.databaseName
        && row.ecommerceClaimToken === draft.ecommerceClaimToken;
      const conflict = { success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' };
      if (!handle.deviceRef || !handle.tenant?.opaqueId || !handle.tenant?.databaseName || !draft.ecommerceCloudAuthorityGeneration || !draft.ecommerceClaimToken
        || !draft.ecommerceConversionAttemptId || draft.ecommerceConversionActorIdentity !== handle.actorKey
        || draft.id !== `ecom-${draft.ecommerceOrderId}`
        || !Array.isArray(draft.items) || !draft.items.length) return conflict;
      const existing = get().activeOrders.get(draft.id);
      const activeIsPredecessor = Boolean(predecessor?.generation
        && existing?.origin === 'ecommerce'
        && existing.ecommerceCloudAuthorityGeneration === predecessor.generation
        && existing.ecommerceConversionAttemptId === predecessor.attemptId
        && existing.ecommerceOrderId === draft.ecommerceOrderId
        && existing.ecommerceLicenseIdentity === draft.ecommerceLicenseIdentity
        && existing.ecommerceConversionActorIdentity === handle.actorKey
        && existing.ecommerceCloudLocalDeviceRef === handle.deviceRef
        && existing.ecommerceCloudAuthorityDeviceRef === draft.ecommerceCloudAuthorityDeviceRef
        && existing.ecommerceCloudTenantOpaqueId === handle.tenant.opaqueId
        && existing.ecommerceCloudTenantDatabaseName === handle.tenant.databaseName
        && existing.ecommerceClaimToken === draft.ecommerceClaimToken
        && existing.status === SALE_STATUS.OPEN && existing.checkoutDraft === true
        && !existing.ecommercePaymentConfirmedAt && !existing.ecommerceConvertedSaleId
        && !isParkedCloudEcommerceReview(existing)
        && predecessor.terminalResolution?.generation === predecessor.generation
        && predecessor.terminalResolution?.attemptId === predecessor.attemptId
        && ['cloud_closed_before_binding','cloud_closed_without_dispatch'].includes(predecessor.terminalResolution?.kind));
      if (existing && !matches(existing) && !activeIsPredecessor) return conflict;
      const commercialLimit = useAppStore.getState().enableMultipleOrders === true ? 10 : 1;
      if (!existing && countCommercialOrders(get().activeOrders) >= commercialLimit) return conflict;
      const sales = db.table(STORES.SALES), intents = db.table(STORES.FINANCIAL_INTENTS);
      let succeededAsSuccessor = false;
      const persisted = await db.transaction('rw', sales, intents, async () => {
        handle.assertCurrent('pos');
        const row = await sales.get(draft.id);
        handle.assertCurrent('pos');
        if (row) {
          if (matches(row) && row.status === SALE_STATUS.OPEN
            && row.checkoutDraft === true && !hasCheckoutProtection(row)
            && !row.ecommercePaymentConfirmedAt
            && row.ecommerceCloudAuthorityState === 'cloud_preparing') return row;

          const samePredecessor = Boolean(predecessor?.generation
            && row.origin === 'ecommerce'
            && row.ecommerceCloudAuthorityGeneration === predecessor.generation
            && row.ecommerceConversionAttemptId === predecessor.attemptId
            && row.ecommerceOrderId === draft.ecommerceOrderId
            && row.ecommerceLicenseIdentity === draft.ecommerceLicenseIdentity
            && row.ecommerceConversionActorIdentity === handle.actorKey
            && row.ecommerceCloudLocalDeviceRef === handle.deviceRef
            && row.ecommerceCloudAuthorityDeviceRef === draft.ecommerceCloudAuthorityDeviceRef
            && row.ecommerceCloudTenantOpaqueId === handle.tenant.opaqueId
            && row.ecommerceCloudTenantDatabaseName === handle.tenant.databaseName
            && row.ecommerceClaimToken === draft.ecommerceClaimToken
            && row.status === SALE_STATUS.OPEN && row.checkoutDraft === true
            && (row.ecommerceCloudAuthorityState === predecessor.terminalResolution?.kind
              || (predecessor.financialKey
                ? row.ecommerceCloudAuthorityState === 'cloud_active'
                : row.ecommerceCloudAuthorityState === 'cloud_preparing'))
            && (row.ecommerceCloudAuthorityState !== predecessor.terminalResolution?.kind
              || (row.ecommerceCloudTerminalResolution?.kind === predecessor.terminalResolution?.kind
                && row.ecommerceCloudTerminalResolution?.generation === predecessor.terminalResolution?.generation
                && row.ecommerceCloudTerminalResolution?.attemptId === predecessor.terminalResolution?.attemptId
                && row.ecommerceCloudTerminalResolution?.closedAt === predecessor.terminalResolution?.closedAt
                && row.ecommerceCloudTerminalResolution?.financialKey === predecessor.terminalResolution?.financialKey
                && row.ecommerceCloudTerminalResolution?.requestHash === predecessor.terminalResolution?.requestHash
                && row.ecommerceCloudTerminalResolution?.saleId === predecessor.terminalResolution?.saleId))
            && !row.ecommercePaymentConfirmedAt && !row.ecommerceConvertedSaleId
            && !isParkedCloudEcommerceReview(row)
            && predecessor.terminalResolution?.generation === predecessor.generation
            && predecessor.terminalResolution?.attemptId === predecessor.attemptId
            && predecessor.terminalResolution?.saleId === (predecessor.financialKey ? row.id : undefined)
            && predecessor.terminalResolution?.financialKey === (predecessor.financialKey || undefined)
            && predecessor.terminalResolution?.requestHash === (predecessor.requestHash || undefined)
            && ['cloud_closed_before_binding','cloud_closed_without_dispatch'].includes(predecessor.terminalResolution?.kind));
          if (!samePredecessor) return null;

          const intent = row.checkoutFinancialIntentId ? await intents.get(row.checkoutFinancialIntentId) : null;
          if (predecessor.financialKey) {
            const payload = intent?.requestPayload || {};
            const sale = payload.sale || {};
            const metadata = sale.metadata && typeof sale.metadata === 'object' ? sale.metadata : {};
            const total = Number(sale.total);
            const amountPaid = Number(sale.amount_paid);
            const balanceDue = Number(sale.balance_due);
            const customerId = String(payload.customer_id || '').trim();
            const validInventoryCash = intent?.operationType === 'sale.cashier_inventory'
              && metadata.cloudInventoryEffects === true;
            const validInventoryCredit = intent?.operationType === 'sale.credit'
              && metadata.cloudInventoryEffects === true
              && metadata.cloudCreditEffects === true
              && customerId.length > 0
              && String(sale.customer_id || '').trim() === customerId
              && ['credit', 'mixed_credit'].includes(sale.payment_method)
              && Number.isFinite(total) && total > 0
              && Number.isFinite(amountPaid) && amountPaid >= 0
              && Number.isFinite(balanceDue) && balanceDue > 0
              && Math.abs((amountPaid + balanceDue) - total) <= 0.005;
            if (row.ecommerceConversionStatus !== 'error'
              || row.checkoutFinancialIdempotencyKey !== predecessor.financialKey
              || row.ecommerceCloudBoundRequestHash !== predecessor.requestHash
              || !intent || intent.status !== 'PREPARED' || intent.dispatchAttemptCount !== 0
              || intent.firstDispatchAt !== null || intent.lastDispatchAt !== null
              || intent.recoveryLeaseId || intent.recoveryLeaseUntil
              || intent.idempotencyKey !== predecessor.financialKey
              || intent.requestHash !== predecessor.requestHash
              || (!validInventoryCash && !validInventoryCredit)
              || sale.id !== row.id || sale.local_sale_id !== row.id
              || sale.sales_channel !== 'ecommerce' || sale.ecommerce_order_id !== row.ecommerceOrderId
              || metadata.ecommerceConversionKey !== `ecommerce:${row.ecommerceOrderId}`
              || Object.hasOwn(metadata, 'cloudAuthorityGeneration')
              || payload.restaurant_settlement
              || intent.originActorKey !== handle.actorKey || intent.originDeviceRef !== handle.deviceRef
              || intent.originTenantOpaqueId !== handle.tenant.opaqueId
              || intent.originTenantDatabaseName !== handle.tenant.databaseName) return null;
          } else if (predecessor.terminalResolution?.kind !== 'cloud_closed_before_binding'
            || row.checkoutFinancialIntentId || row.checkoutFinancialIdempotencyKey
            || row.checkoutAttemptId || row.isLockedForCheckout === true || intent) {
            return null;
          }

          const historyEntry = {
            generation: predecessor.generation,
            state: predecessor.terminalResolution.kind,
            attemptId: predecessor.attemptId,
            saleId: row.id,
            conversionKey: `ecommerce:${row.ecommerceOrderId}`,
            financialKey: predecessor.financialKey || null,
            requestHash: predecessor.requestHash || null,
            requestDigest: predecessor.requestDigest || null,
            terminalResolution: predecessor.terminalResolution,
            intentId: intent?.id || null,
            archivedAt: predecessor.terminalResolution.closedAt || new Date().toISOString()
          };
          const history = Array.isArray(row.ecommerceCloudAuthorityHistory)
            ? row.ecommerceCloudAuthorityHistory : [];
          if (history.some(entry => entry.generation === predecessor.generation)) return null;
          const next = {
            ...row, ...draft, ...clearedCheckoutAttempt,
            status: SALE_STATUS.OPEN, checkoutDraft: true, isLockedForCheckout: false,
            ecommerceCloudAuthorityHistory: [...history, historyEntry],
            ecommerceCloudAuthorityState: 'cloud_preparing', ecommerceCloudBoundRequestHash: null,
            ecommercePaymentConfirmedAt: null, ecommerceConversionStatus: 'idle',
            ecommerceConversionStartedAt: null, ecommerceConversionError: null,
            ecommerceCheckoutSnapshot: null, ecommerceCanonicalCheckoutAttemptId: null,
            ecommerceCheckoutLockAttemptId: null, ecommerceCheckoutLockActorIdentity: null,
            ecommerceCheckoutGateStatus: 'blocked',
            ecommerceCheckoutGateCode: 'ECOMMERCE_CLOUD_CHECKOUT_INTEGRATION_PENDING',
            ecommerceCheckoutInitiationStatus: null, ecommerceCheckoutLifecycleVersion: null,
            ecommerceRemoteConversionAttemptId: null, ecommerceRemoteReservedSaleId: null,
            ecommerceRemoteConversionStartedAt: null, ecommerceRemoteConversionKey: null,
            updatedAt: new Date().toISOString()
          };
          handle.assertCurrent('pos');
          if (await sales.update(draft.id, next) !== 1) return null;
          succeededAsSuccessor = true;
          return next;
        }
        // A predecessor was already durably exposed to the operator. If its
        // SALES row is missing, do not turn a server successor into a fresh
        // local draft and discard the only local copy of its K/H evidence.
        if (predecessor) return null;
        const timestamp = new Date().toISOString();
        const next = {
          ...getDurableCheckoutDraftFields({ ...draft, total: draft.expectedTotal, createdAt: timestamp,
            ecommerceCloudLocalDeviceRef: handle.deviceRef, ecommerceCloudTenantOpaqueId: handle.tenant.opaqueId,
            ecommerceCloudTenantDatabaseName: handle.tenant.databaseName }, timestamp),
          id: draft.id, origin: 'ecommerce', status: SALE_STATUS.OPEN,
          timestamp, createdAt: timestamp, updatedAt: timestamp,
          deviceId: getOrderDeviceId(), checkoutDraft: true,
          isLockedForCheckout: false, actorKey: handle.actorKey,
          fulfillmentStatus: 'open'
        };
        await sales.add(next);
        handle.assertCurrent('pos');
        return next;
      });
      handle.assertCurrent('pos');
      if (!persisted) return conflict;
      const state = get();
      const current = state.activeOrders.get(draft.id);
      const currentIsPredecessor = Boolean(succeededAsSuccessor && predecessor
        && current?.ecommerceCloudAuthorityGeneration === predecessor.generation
        && current?.ecommerceConversionAttemptId === predecessor.attemptId
        && current?.id === draft.id
        && current?.ecommerceOrderId === draft.ecommerceOrderId
        && current?.ecommerceLicenseIdentity === draft.ecommerceLicenseIdentity
        && current?.ecommerceConversionActorIdentity === handle.actorKey
        && current?.ecommerceCloudLocalDeviceRef === handle.deviceRef
        && current?.ecommerceCloudAuthorityDeviceRef === draft.ecommerceCloudAuthorityDeviceRef
        && current?.ecommerceCloudTenantOpaqueId === handle.tenant?.opaqueId
        && current?.ecommerceCloudTenantDatabaseName === handle.tenant?.databaseName
        && current?.ecommerceClaimToken === draft.ecommerceClaimToken
        && current?.status === SALE_STATUS.OPEN && current?.checkoutDraft === true
        && !current?.ecommercePaymentConfirmedAt && !isParkedCloudEcommerceReview(current));
      if (current && ((!matches(current) && !currentIsPredecessor)
        || (hasCheckoutProtection(current) && !currentIsPredecessor)
        || current.ecommercePaymentConfirmedAt)) return conflict;
      if (!current && countCommercialOrders(state.activeOrders) >= commercialLimit) return conflict;
      const order = hydrateOpenSale(persisted);
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(draft.id, order);
      set({ activeOrders, currentOrderId: draft.id, isCurrentOrderLocked: false });
      return { success: true, created: !existing, order };
    },

    upsertEcommerceDraft: (draft) => {
      const state = get();
      const draftId = typeof draft?.id === 'string' ? draft.id.trim() : '';
      const licenseIdentity = typeof draft?.ecommerceLicenseIdentity === 'string'
        ? draft.ecommerceLicenseIdentity.trim()
        : '';

      if (!draftId.startsWith('ecom-') || !licenseIdentity || !Array.isArray(draft?.items)) {
        return { success: false, code: ECOMMERCE_POS_DRAFT_PREPARE_FAILED };
      }

      const existing = state.activeOrders.get(draftId);
      if (existing) {
        if (existing.origin !== 'ecommerce' || existing.ecommerceLicenseIdentity !== licenseIdentity) {
          return { success: false, code: ECOMMERCE_POS_DRAFT_PREPARE_FAILED };
        }
        if (isCommerciallyParkedCheckout(existing)) {
          return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED, message: 'Este pedido permanece protegido para revisión.' };
        }
        set({ currentOrderId: draftId, isCurrentOrderLocked: Boolean(existing.isLockedForCheckout) });
        return { success: true, created: false, order: existing };
      }

      const commercialLimit = useAppStore.getState().enableMultipleOrders === true ? 10 : 1;
      if (countCommercialOrders(state.activeOrders) >= commercialLimit) {
        return { success: false, code: ECOMMERCE_POS_DRAFT_PREPARE_FAILED, message: commercialLimit === 1
          ? 'Termina la orden activa antes de preparar un pedido ecommerce.'
          : 'Cierra una orden activa antes de preparar este pedido.' };
      }

      const nowIso = new Date().toISOString();
      const items = normalizeCartItems(draft.items);
      const expectedTotal = Number(draft.expectedTotal);
      const nextOrder = {
        id: draftId,
        items,
        customer: null,
        tableData: null,
        createdAt: normalizeStableSaleTimestamp(draft.createdAt) || nowIso,
        updatedAt: nowIso,
        revision: 0,
        deviceId: getOrderDeviceId(),
        total: Number.isFinite(expectedTotal) ? expectedTotal : calculateOrderTotalExact(items),
        folio: null,
        isSaved: false,
        origin: 'ecommerce',
        ecommerceOrderId: draft.ecommerceOrderId,
        ecommerceOrderCode: draft.ecommerceOrderCode,
        ecommerceLicenseIdentity: licenseIdentity,
        ecommerceDraftStatus: draft.ecommerceDraftStatus || 'claimed',
        ecommerceClaimToken: draft.ecommerceClaimToken || null,
        fulfillmentMethod: draft.fulfillmentMethod || 'pickup',
        expectedSubtotal: Number(draft.expectedSubtotal) || 0,
        expectedDeliveryFee: Number(draft.expectedDeliveryFee) || 0,
        expectedDiscountTotal: Number(draft.expectedDiscountTotal) || 0,
        expectedTaxTotal: Number(draft.expectedTaxTotal) || 0,
        expectedTotal: Number(draft.expectedTotal) || 0,
        currency: draft.currency || 'MXN'
      };

      const nextOrders = new Map(state.activeOrders);
      nextOrders.set(draftId, nextOrder);
      set({ activeOrders: nextOrders, currentOrderId: draftId, isCurrentOrderLocked: false });
      return { success: true, created: true, order: nextOrder };
    },

    updateEcommerceDraftStatus: (orderId, ecommerceDraftStatus) => {
      const order = get().activeOrders.get(orderId);
      if (!order || order.origin !== 'ecommerce') return false;
      get().updateOrder(orderId, { ecommerceDraftStatus });
      return true;
    },

    removeEcommerceDraftLocal: (orderId) => {
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order || order.origin !== 'ecommerce' || isParkedEcommerceFinancialReview(order)
        || isPendingEcommerceFinancialReviewFence(order) || (order.ecommerceCloudAuthorityGeneration
        && order.ecommerceCloudAuthorityState !== 'cloud_sale_confirmed')) return { success: false };

      const nextOrders = new Map(state.activeOrders);
      nextOrders.delete(orderId);
      let nextCurrentOrderId = state.currentOrderId;
      if (nextCurrentOrderId === orderId) {
        nextCurrentOrderId = preferredCommercialOrderId(nextOrders);
      }
      set({ activeOrders: nextOrders, currentOrderId: nextCurrentOrderId, isCurrentOrderLocked: Boolean(nextOrders.get(nextCurrentOrderId)?.isLockedForCheckout) });
      if (!nextCurrentOrderId) get().createOrder();
      return { success: true };
    },

    releaseEcommerceDraft: async (orderId, reason = 'abandoned') => {
      const order = get().activeOrders.get(orderId);
      if (!order || order.origin !== 'ecommerce') {
        return { success: false, code: ECOMMERCE_POS_DRAFT_PREPARE_FAILED };
      }
      if (order.ecommerceCloudAuthorityGeneration) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
      if (isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }

      const result = await releaseEcommerceOrderPosDraft({
        licenseDetails: useAppStore.getState().licenseDetails,
        orderId: order.ecommerceOrderId,
        claimToken: order.ecommerceClaimToken,
        reason
      });

      if (result.success === false) return result;
      get().removeEcommerceDraftLocal(orderId);
      return result;
    },

    pruneEcommerceDraftsForContext: ({ licenseIdentity, canPrepare }) => {
      const state = get();
      const nextOrders = new Map(state.activeOrders);
      let changed = false;

      state.activeOrders.forEach((order, orderId) => {
        if (order?.origin !== 'ecommerce') return;
        if (!canPrepare || !licenseIdentity || order.ecommerceLicenseIdentity !== licenseIdentity) {
          nextOrders.delete(orderId);
          changed = true;
        }
      });

      if (!changed) return false;
      const selectedOrder = nextOrders.get(state.currentOrderId);
      const nextCurrentOrderId = selectedOrder && !isCommerciallyParkedCheckout(selectedOrder)
        ? state.currentOrderId : preferredCommercialOrderId(nextOrders);
      set({ activeOrders: nextOrders, currentOrderId: nextCurrentOrderId, isCurrentOrderLocked: Boolean(nextOrders.get(nextCurrentOrderId)?.isLockedForCheckout) });
      if (!nextCurrentOrderId) get().createOrder();
      return true;
    },

    /**
     * Cambia currentOrderId (no guarda a BD)
     * @param {string} orderId - ID de la orden a activar
     */
    switchOrder: (orderId) => {
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order || isHiddenDirectDraft(order, actorRuntimeController.getState())) return;

      set({
        currentOrderId: orderId,
        inventoryConflictNotice: null,
        isCurrentOrderLocked: Boolean(order.isLockedForCheckout)
      });
    },

    loadOpenOrder: async (orderId) => {
      const actorHandle = actorRuntimeController.getState?.()?.status === 'granted'
        ? actorRuntimeController.capture() : null;
      try {
        await get().recoverRestaurantCancellationCleanup();
        const sale = await db.table(STORES.SALES).get(orderId);
        if (!sale || (sale.status !== SALE_STATUS.OPEN && !isParkedCloudEcommerceReview(sale))) {
          return { success: false, message: 'La orden abierta ya no existe.' };
        }

        if (isHiddenDirectDraft(sale, actorHandle)) {
          return { success: false, code: 'CHECKOUT_OWNER_MISMATCH', message: 'La revisión pertenece a otro operador.' };
        }
        const order = hydrateOpenSale(sale, { explicit: true });

        const nextOrders = new Map(get().activeOrders);
        nextOrders.set(orderId, order);
        actorHandle?.assertCurrent();
        set({
          activeOrders: nextOrders,
          currentOrderId: orderId,
          isCurrentOrderLocked: order.isLockedForCheckout
        });

        return { success: true };
      } catch (error) {
        if (String(error?.code || '').startsWith('ACTOR_')) throw error;
        return { success: false, message: error?.message || 'No se pudo cargar la orden.' };
      }
    },

    /**
     * Agrega item a una orden específica
     * @param {string} orderId - ID de la orden
     * @param {Object} product - Producto a agregar
     */
    // Elimina una orden ya procesada del gestor local sin tocar su estado final en BD.
    removeOrder: async (orderId) => {
      set({ isLoading: true });
      try {
        const state = get();
        if (!orderId) throw new Error("Se requiere el ID de la orden.");

        if (!state.activeOrders.has(orderId)) {
          return { success: true };
        }

        const order = state.activeOrders.get(orderId);
        if (order?.ecommerceCloudAuthorityGeneration || isParkedEcommerceFinancialReview(order)
          || isPendingEcommerceFinancialReviewFence(order)) {
          return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
        }
        const nextOrders = new Map(state.activeOrders);
        nextOrders.delete(orderId);

        set({
          activeOrders: nextOrders,
          isCurrentOrderLocked:
            state.currentOrderId === orderId ? false : state.isCurrentOrderLocked
        });

        if (state.currentOrderId === orderId) {

          const preferredOrderId = preferredCommercialOrderId(nextOrders);
          if (preferredOrderId) {
            get().switchOrder(preferredOrderId);
          } else {
            set({ currentOrderId: null });
            get().createOrder();
          }
        }

        return { success: true };
      } catch (error) {
        console.error("Error al eliminar la orden de la sesion:", error);
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    reconcileParkedCloudCheckout: async ({ orderId, intentId, actorHandle, checkoutAttemptId, assertCurrent }) => {
      const initial = get().activeOrders.get(orderId);
      const attempt = checkoutAttemptId || initial?.checkoutAttemptId;
      const key = initial?.checkoutFinancialIdempotencyKey;
      const hash = initial?.checkoutDirectReviewHashV1;
      const generation = initial?.checkoutActorGeneration;
      const parked = initial?.checkoutParkedAttemptId;
      const result = (outcome, sale) => checkoutAttemptId ? { outcome, sale } : outcome === 'converged';
      const current = () => {
        actorHandle.assertCurrent('pos');
        assertCurrent?.();
        const active = get().activeOrders.get(orderId);
        return active === initial && active?.id === orderId && ownsDurableCheckout(active, attempt, actorHandle)
          && active.checkoutFinancialIntentId === intentId
          && active.checkoutActorGeneration === generation && active.checkoutParkedAttemptId === parked
          && active.checkoutFinancialIdempotencyKey === key && active.checkoutDirectReviewHashV1 === hash;
      };
      const currentSafely = () => {
        try { return current(); } catch { return false; }
      };
      if (!current() || !intentId) return result('stale');
      const tables = [STORES.SALES, STORES.TRANSACTION_LOG, STORES.FINANCIAL_INTENTS].map(name => db.table(name));
      const deterministicLogId = `txn_cloud_sale_${orderId}`;
      // A matching reference selects evidence, even on an incomplete row.
      // Only hasCommittedCheckoutReceipt can establish the local/Cloud pair.
      const readAppliedProof = async () => {
        const sale = await tables[0].get(orderId);
        const intent = await tables[2].get(intentId);
        const cloudId = intent?.responsePayload?.sale?.id;
        const relatedReference = row => row && (
          CHECKOUT_SALE_REFERENCE_FIELDS.some(field => row[field] === orderId)
          || [row.cloudSaleId, row.cloud_sale_id, row.responseSaleId].some(id =>
            id && (id === cloudId || id === sale?.cloudSaleId))
          || CHECKOUT_ATTEMPT_FIELDS.some(field => row[field] === attempt)
          || CHECKOUT_INTENT_FIELDS.some(field => row[field] === intentId)
          || (key && CHECKOUT_KEY_FIELDS.some(field => row[field] === key))
        );
        const logs = await tables[1].filter(log => log.id === deterministicLogId
          || ((!log.type || log.type === 'CLOUD_SALE')
            && (relatedReference(log) || relatedReference(log.checkoutBinding)))).toArray();
        return { sale, logs, intent };
      };
      const validateAppliedProof = ({ sale, logs, intent }, order) => {
        const receipt = intent?.responsePayload;
        const cloud = receipt?.sale;
        if (!sale || intent?.status !== 'COMPLETED' || intent.projectionStatus !== 'APPLIED'
          || !/^sha256:[a-f0-9]{64}$/.test(intent.requestHash) || !cloud?.id) return 'unverified';

        // Origin generation/session belong to the persisted attempt, even after a new login.
        const localRows = [order, order.checkoutBinding, sale, sale.checkoutBinding, ...logs,
          ...logs.map(log => log.checkoutBinding)].filter(Boolean);
        const rows = [...localRows, intent, intent.checkoutBinding, intent.requestPayload?.sale,
          intent.canonicalRequest?.sale, receipt, cloud].filter(Boolean);
        const conflicts = (value, ...keys) => rows.some(row => keys.some(key => ![null, undefined].includes(row[key]) && row[key] !== value));
        if (logs.length > 1 || logs.some(log => log.id?.startsWith?.('txn_cloud_sale_') && log.id !== deterministicLogId)
          || localRows.some(row => CHECKOUT_SALE_REFERENCE_FIELDS.some(field =>
            ![null, undefined].includes(row[field]) && row[field] !== orderId))
          || conflicts(orderId, 'localSaleId', 'local_sale_id', 'orderId', 'order_id')
          || conflicts(attempt, ...CHECKOUT_ATTEMPT_FIELDS)
          || conflicts(intentId, ...CHECKOUT_INTENT_FIELDS)
          || conflicts(intent.idempotencyKey, ...CHECKOUT_KEY_FIELDS)
          || conflicts(intent.requestHash, 'checkoutDirectReviewHashV1', 'requestHash', 'request_hash')
          || conflicts(intent.originActorKey, 'checkoutActorKey', 'actorKey', 'originActorKey', 'actor_key')
          || conflicts(intent.originActorId, 'checkoutActorId', 'originActorId')
          || conflicts(intent.originActorType, 'checkoutActorType', 'originActorType')
          || conflicts(intent.originActorGeneration, 'checkoutActorGeneration', 'actorGeneration', 'originActorGeneration')
          || conflicts(intent.originActorSessionId, 'checkoutActorSessionId', 'actorSessionId', 'originActorSessionId')
          || conflicts(intent.originDeviceRef, 'checkoutDeviceRef', 'deviceRef', 'originDeviceRef')
          || conflicts(intent.originTenantOpaqueId, 'checkoutTenantOpaqueId', 'tenantOpaqueId', 'originTenantOpaqueId')
          || conflicts(intent.originTenantDatabaseName, 'checkoutTenantDatabaseName', 'tenantDatabaseName', 'originTenantDatabaseName')
          || conflicts(cloud.id, ...CHECKOUT_CLOUD_FIELDS)
          || checkoutIntentLocalSaleReferences(intent).some(id => id !== orderId)
          || sale.id !== orderId) return 'mismatch';
        if (!(sale.checkoutAttemptId || sale.localCheckoutAttemptId || sale.checkoutBinding?.attemptId)
          || !hasBoundDispatchedDirectReview(order, intent) || intent.lastReceiptStatus !== 'COMPLETED'
          || logs.length !== 1 || sale.sourceMode !== 'cloud_committed'
          || !hasCommittedCheckoutReceipt({ ...sale, isLockedForCheckout: true }, logs)) return 'unreadable';
        return null;
      };
      let proof;
      try {
        proof = await db.transaction('r', ...tables, readAppliedProof);
      } catch {
        return result(current() ? 'unreadable' : 'stale');
      }
      if (!current()) return result('stale');
      const order = get().activeOrders.get(orderId);
      const invalidProof = validateAppliedProof(proof, order);
      if (invalidProof) return result(invalidProof);
      const { intent } = proof;
      let canonicalJsonV1;
      let assertFinancialIntentRecoveryAuthority;
      try {
        ({ assertFinancialIntentRecoveryAuthority } = await import('../../services/financial/financialIntentLedger'));
        const canonical = await import('../../services/financial/financialCanonicalV1');
        canonicalJsonV1 = canonical.canonicalJsonV1;
        assertFinancialIntentRecoveryAuthority(intent, actorHandle);
        const computed = await canonical.financialRequestHashV1({
          operationType: intent.operationType, request: intent.requestPayload, actorKey: intent.originActorKey,
          cashSessionId: intent.cashSessionId, cashStationId: intent.cashStationId
        });
        if (!current()) return result('stale');
        if (!intent.canonicalRequest) return result('unverified');
        if (computed.requestHash !== intent.requestHash
          || canonical.canonicalJsonV1(computed.canonicalRequest) !== canonical.canonicalJsonV1(intent.canonicalRequest)) return result('mismatch');
      } catch {
        return result(current() ? 'unverified' : 'stale');
      }
      if (!current()) return result('stale');
      const verifiedEvidence = canonicalJsonV1(appliedCheckoutProofSnapshot(proof));
      let finalOutcome;
      try {
        // Keep the final durable proof, related-intent scan, authority check,
        // and in-memory removal in one local transaction. No durable rows are written.
        finalOutcome = await db.transaction('rw', ...tables, async () => {
          const isStillCurrent = currentSafely;
          if (!isStillCurrent()) return result('stale');
          const finalProof = await readAppliedProof();
          if (!isStillCurrent()) return result('stale');
          const finalOrder = get().activeOrders.get(orderId);
          const invalidFinalProof = validateAppliedProof(finalProof, finalOrder);
          if (invalidFinalProof) return result(invalidFinalProof);
          try {
            assertFinancialIntentRecoveryAuthority(finalProof.intent, actorHandle);
          } catch {
            return result(isStillCurrent() ? 'mismatch' : 'stale');
          }
          if (canonicalJsonV1(appliedCheckoutProofSnapshot(finalProof)) !== verifiedEvidence) return result('mismatch');

          const cloudId = finalProof.intent.responsePayload.sale.id;
          // The cloudSaleId index alone misses partial rows using legacy aliases.
          const competitor = await tables[0].filter(row =>
            row.id !== orderId && claimsCheckoutCloudSale(row, cloudId)).first();
          if (!isStillCurrent()) return result('stale');
          if (competitor) return result('related_conflict');
          const relatedIntents = await checkoutIntentsForOrder(tables[2], orderId, finalOrder, actorHandle, cloudId);
          if (!isStillCurrent()) return result('stale');
          const latestIntent = relatedIntents.find(row => row.id === intentId);
          if (!latestIntent
            || canonicalJsonV1(checkoutIntentProofSnapshot(latestIntent))
              !== canonicalJsonV1(checkoutIntentProofSnapshot(finalProof.intent))) return result('mismatch');
          if (relatedIntents.length !== 1) return result('related_conflict');
          try {
            assertFinancialIntentRecoveryAuthority(latestIntent, actorHandle);
          } catch {
            return result(isStillCurrent() ? 'mismatch' : 'stale');
          }
          if (!isStillCurrent()) return result('stale');
          try {
            const removed = await get().removeOrder(orderId);
            return result(removed?.success && !get().activeOrders.has(orderId) ? 'converged' : 'pending', finalProof.sale);
          } catch {
            return result(isStillCurrent() ? 'pending' : 'stale');
          }
        });
      } catch {
        return result(currentSafely() ? 'unreadable' : 'stale');
      }
      return finalOutcome;
    },

    discardTableEditSession: async (orderId, expectedOrder) => {
      const actor = actorRuntimeController.capture();
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order || (expectedOrder && order !== expectedOrder)) return { success: false };
      if (order.origin === 'ecommerce' || isRestaurantCloudTableShadow(order)
        || (!order.tableData && order.orderType !== 'table') || order.isLockedForCheckout) {
        throw new Error('No se puede salir de esta edición de mesa.');
      }
      const baseline = await db.table(STORES.SALES).get(orderId);
      actor.assertCurrent();
      if (!baseline || baseline.status !== SALE_STATUS.OPEN || get().activeOrders.get(orderId) !== order) {
        throw new Error('La mesa cambió. Actualiza las mesas antes de continuar.');
      }
      // Editing changes session/cache only. Reservations and the last saved
      // commercial snapshot remain in SALES until the next explicit save.
      return get().removeOrder(orderId);
    },

    recoverRestaurantCancellationCleanup: async (cloudOrders = []) => {
      for (const remote of cloudOrders) {
        if (remote?.status !== 'cancelled' || remote.metadata?.cancelledFromPos !== true) continue;
        const row = await db.table(STORES.SALES).get(remote.localOrderId);
        if (!row || row.status !== SALE_STATUS.OPEN || isRestaurantCloudTableShadow(row)) continue;
        try {
          const actor = actorRuntimeController.capture();
          actor.assertCurrent();
          if (!remote.cancelledAt || !remote.updatedAt || !Number.isSafeInteger(Number(remote.serverVersion))
            || Number(remote.serverVersion) <= 0 || remote.paymentStatus === 'paid' || remote.paidAt || remote.paidSaleId) continue;
          const receipt = { success: true, localOrderId: row.id, status: 'cancelled',
            cancelledAt: remote.cancelledAt, updatedAt: remote.updatedAt, serverVersion: remote.serverVersion };
          await db.table(STORES.SALES).update(row.id, { restaurantCancellationCleanupPending: { receipt },
            restaurantCloudTerminalState: 'terminal', restaurantCloudTerminalPaymentStatus: 'cancelled' });
          actor.assertCurrent();
          rememberCancellationReceipt(row.id, receipt);
        } catch { /* No terminal projection without current read authority. */ }
      }
      const rows = await db.table(STORES.SALES).where('status').equals(SALE_STATUS.OPEN).toArray();
      for (const row of rows) {
        if (!row.restaurantCancellationCleanupPending) continue;
        try {
          actorRuntimeController.capture().assertCurrent();
          rememberCancellationReceipt(row.id, row.restaurantCancellationCleanupPending.receipt);
          const actor = captureRefundsActorHandle();
          await cancelPersistedOrder(row.id, actor, 'Sistema: Cancelación POS reconciliada desde Cloud');
          if (get().activeOrders.has(row.id)) await get().removeOrder(row.id);
        } catch (error) {
          console.warn('[RestaurantCancel] Cleanup local sigue pendiente.', error?.code);
        }
      }
    },

    // Agrega item a una orden especifica.
    addItemToOrder: async (orderId, product) => {
      const state = get();
      if (!state.activeOrders.has(orderId)) return { success: false, code: 'ORDER_NOT_FOUND' };
      return get().addSmartItem(product, orderId);
    },

    /**
     * Quita item de una orden específica
     * @param {string} orderId - ID de la orden
     * @param {string} lineId - ID de la línea del ticket
     */
    removeItemFromOrder: (orderId, lineId) => {
      const state = get();
      if (!state.activeOrders.has(orderId)) return;

      get().removeItem(lineId, orderId);
    },

    updateOrder: (orderId, updates) => {
      set((state) => {
        if (!orderId || !state.activeOrders.has(orderId)) return state;

        const order = state.activeOrders.get(orderId);
        assertRestaurantCloudTableEditable(order);
        if (order.isLockedForCheckout) return state;
        const resolvedUpdates = typeof updates === 'function' ? updates(order) : updates;
        if (!resolvedUpdates) return state;

        const normalizedUpdates = resolvedUpdates.tableData !== undefined
          ? { ...resolvedUpdates, tableData: normalizeTableData(resolvedUpdates.tableData) }
          : resolvedUpdates;

        const nextOrders = new Map(state.activeOrders);
        nextOrders.set(orderId, {
          ...order,
          ...normalizedUpdates,
          ...touchOrderVersion(order)
        });

        return { activeOrders: nextOrders };
      });
    },

    updateEcommerceCheckoutState: (orderId, updates, {
      expectedAttemptId = null,
      expectedActorIdentity = null
    } = {}) => {
      let updatedOrder = null;
      const safeUpdates = Object.fromEntries(Object.entries(updates || {}).filter(([key]) => (
        ECOMMERCE_CHECKOUT_STATE_FIELDS.has(key)
      )));
      if (Object.keys(safeUpdates).length === 0) return null;

      set((state) => {
        const current = state.activeOrders.get(orderId);
        if (!current || current.origin !== 'ecommerce') return state;
        if (current.isLockedForCheckout === true && (
          !expectedAttemptId
          || current.ecommerceConversionAttemptId !== expectedAttemptId
          || !expectedActorIdentity
          || current.ecommerceConversionActorIdentity !== expectedActorIdentity
        )) return state;

        updatedOrder = { ...current, ...safeUpdates };
        const activeOrders = new Map(state.activeOrders);
        activeOrders.set(orderId, updatedOrder);
        return { activeOrders };
      });
      return updatedOrder;
    },

    updateCurrentOrder: (updates) => get().updateOrder(get().currentOrderId, updates),

    rotateCurrentOrderForNewSaleAttempt: (orderId = get().currentOrderId) => {
      const state = get();
      if (!orderId || state.currentOrderId !== orderId) {
        return { success: false, code: 'ACTIVE_ORDER_CHANGED', reason: 'La orden activa cambió.' };
      }

      const order = state.activeOrders.get(orderId);
      if (!order) {
        return { success: false, code: 'ACTIVE_ORDER_NOT_FOUND', reason: 'La orden activa ya no existe.' };
      }

      if (order.isLockedForCheckout) {
        return { success: false, code: 'ACTIVE_ORDER_LOCKED', reason: 'La orden aún está bloqueada por un cobro.' };
      }

      // Las órdenes guardadas y ecommerce tienen identidad remota propia.
      // Nunca se clonan silenciosamente al cancelar su modal de pago.
      if (
        order.isSaved === true
        || order.origin === 'ecommerce'
        || order.ecommerceOrderId
        || order.ecommerce_order_id
      ) {
        return {
          success: true,
          rotated: false,
          reason: 'persistent_order',
          orderId
        };
      }

      let nextOrderId = generateID('sal');
      if (!nextOrderId || nextOrderId === orderId || state.activeOrders.has(nextOrderId)) {
        nextOrderId = `${orderId}-retry-${Date.now().toString(36)}`;
        while (state.activeOrders.has(nextOrderId)) {
          nextOrderId = `${nextOrderId}-r`;
        }
      }

      const now = new Date().toISOString();
      const nextOrder = {
        ...order,
        id: nextOrderId,
        folio: null,
        posFolio: null,
        cloudFolio: null,
        cloudSaleId: null,
        isSaved: false,
        isLockedForCheckout: false,
        lockedAt: null,
        checkoutAttemptId: null,
        updatedAt: now,
        revision: 0
      };

      const nextOrders = new Map(state.activeOrders);
      nextOrders.delete(orderId);
      nextOrders.set(nextOrderId, nextOrder);

      const nextPendingInventoryResolutions = new Map(state.pendingInventoryResolutions || []);
      const pendingResolutionCount = nextPendingInventoryResolutions.get(orderId);
      nextPendingInventoryResolutions.delete(orderId);
      if (pendingResolutionCount) {
        nextPendingInventoryResolutions.set(nextOrderId, pendingResolutionCount);
      }

      set({
        activeOrders: nextOrders,
        currentOrderId: nextOrderId,
        isCurrentOrderLocked: false,
        pendingInventoryResolutions: nextPendingInventoryResolutions
      });

      return {
        success: true,
        rotated: true,
        oldOrderId: orderId,
        orderId: nextOrderId
      };
    },

    /**
     * Actualiza los items de la orden activa y recalcula el total
     * @param {Array|Function} updater - Nueva lista de productos o función
     */
    updateOrderItems: (orderId, updater) => {
      if (!canAccessTenantOwnedRuntimeCache()) return { success: false, code: 'TENANT_NOT_READY' };
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order) return { success: false, code: 'ORDER_NOT_FOUND' };

      assertRestaurantCloudTableEditable(order);
      if (order.isLockedForCheckout) {
        return { success: false, code: 'ORDER_CHECKOUT_LOCKED' };
      }

      const nextValue = typeof updater === 'function' ? updater(order.items) : updater;
      const commit = (batchRecords = new Map()) => {
        const state = get();
        if (state.activeOrders.get(orderId) !== order) {
          return typeof updater === 'function'
            ? get().updateOrderItems(orderId, updater)
            : { success: false, code: 'ORDER_CHANGED' };
        }
        if (!canAccessTenantOwnedRuntimeCache()) return { success: false, code: 'TENANT_NOT_READY' };
        const normalized = normalizeCartItems(nextValue);
        const now = new Date().toISOString();
        const previous = order.items || [];
        let nextItems = normalized.map((item, index) => {
          if (!isDirectUnitCartItem(item) || !(Number(item.quantity) > 0)) return item;
          const oldItem = previous.find((candidate, oldIndex) =>
            getCartLineId(candidate, oldIndex) === getCartLineId(item, index)
          ) || previous.find((candidate) =>
            getCartProductId(candidate) === getCartProductId(item)
            && candidate.id === item.id && isDirectUnitCartItem(candidate)
          );
          const provisionalAddedAt = item.provisionalAddedAt || oldItem?.provisionalAddedAt
            || (oldItem && Number(oldItem.quantity) > 0
              ? (order.createdAt || order.updatedAt || now) : now);
          return { ...item, provisionalAddedAt };
        });

        // Stock tracked through batches, variants or other non-R1 inventory
        // cannot be reassigned. Do not persist an oversubscribed line merely
        // with exceedsStock=true: that creates the misleading "Ajustar a 2" UI.
        if (!order.isSaved && order.origin !== 'ecommerce') {
          const checkedKeys = new Set();
          for (const item of nextItems) {
            if ((!item?.trackStock && !item?.batchId) || isDirectUnitCartItem(item)) continue;
            const key = getInventoryReservationKey(item);
            if (!key || checkedKeys.has(key)) continue;
            checkedKeys.add(key);
            const quantityFor = (lines) => lines.reduce((sum, line) => (
              getInventoryReservationKey(line) === key ? sum + getInventoryClaimQuantity(line.quantity) : sum
            ), 0);
            const nextQuantity = quantityFor(nextItems);
            if (nextQuantity <= quantityFor(previous)) continue;
            const selectedBatch = batchRecords.get(item.batchId);
            const localAvailable = getSessionAvailableStock(state, item, orderId, selectedBatch);
            if (localAvailable === null || !Number.isFinite(localAvailable) || nextQuantity > localAvailable) {
              const claims = Array.from(state.activeOrders, ([id, other]) => ({
                id, order: other,
                units: (other?.items || []).reduce((sum, line) => (
                  getInventoryReservationKey(line) === key
                    ? sum + getInventoryClaimQuantity(line.quantity) : sum
                ), 0)
              })).filter(({ id, order: other, units }) => (
                id !== orderId && !other?.isSaved && other?.origin !== 'ecommerce' && units > 0
              ));
              const provisionalUnits = claims.every(({ units }) => Number.isFinite(units))
                ? normalizeStock(claims.reduce((sum, claim) => sum + claim.units, 0))
                : null;
              const beforeOtherSales = getCartAvailableStock(item, selectedBatch);
              const source = claims.length === 1 ? claims[0] : null;
              const actorKey = actorRuntimeController.getState().actorKey;
              const canOpenSource = Boolean(source?.order?.actorKey && order.actorKey
                && source.order.actorKey === order.actorKey && actorKey === order.actorKey
                && !source.order.isLockedForCheckout);
              const rawName = typeof source?.order?.tableData === 'string'
                ? source.order.tableData.trim() : '';
              const uniqueName = rawName && Array.from(state.activeOrders.values())
                .filter((candidate) => candidate?.tableData?.trim?.() === rawName).length === 1
                ? rawName : null;
              set({ inventoryConflictNotice: {
                orderId, reservationKey: key,
                productName: String(item.name || 'Producto sin nombre'),
                availableBeforeCarts: beforeOtherSales,
                provisionalInOtherCarts: provisionalUnits,
                // The local allowance already includes units present in B.
                // Only the remainder is free for an additional item.
                freeInThisCart: beforeOtherSales === null || provisionalUnits === null
                  ? null : normalizeStock(Math.max(0,
                    beforeOtherSales - provisionalUnits - quantityFor(previous))),
                sourceOrderId: canOpenSource ? source.id : null,
                sourceLabel: uniqueName || null,
                sourceCount: claims.length,
                singleSourceLabel: claims.length === 1 && canOpenSource ? uniqueName : null
              } });
              return {
                success: false,
                code: 'LOCAL_INVENTORY_NOT_TRANSFERABLE',
                message: 'No hay unidades libres para este producto en la sesión.'
              };
            }
          }
        }

        const conflict = evaluateProvisionalCartChange({
          state, orderId, nextItems, catalog: usePosCatalogStore.getState().items || []
        });
        if (conflict) {
          if (conflict.code === 'LOCAL_PRIORITY_CONFLICT') {
            get().requestLocalCartReassignment(orderId, nextItems, conflict);
          } else {
            const messages = {
              LOCAL_NO_PHYSICAL_STOCK: 'No hay suficientes unidades físicas del producto.',
              LOCAL_FORMAL_RESERVATION: 'El inventario está comprometido en reservas formales.',
              LOCAL_STOCK_UNKNOWN: 'No se pudo comprobar el inventario de este producto.',
              LOCAL_SOURCE_CHECKOUT_LOCKED: 'La otra venta está bloqueada para cobro.',
              LOCAL_SOURCE_NOT_TRANSFERABLE: 'La otra venta no puede ceder unidades (otro operador, pedido guardado o precio especial).'
            };
            showMessageModal(messages[conflict.code] || 'No hay unidades libres para esta venta.', null, { type: 'warning' });
          }
          return { success: false, code: conflict.code, message: 'Producto no agregado por conflicto de inventario local.' };
        }

        // Keep stock as the existing net display contract. Authority came from
        // the fresh batch, never from stock/committedStock inherited by the line.
        nextItems = nextItems.map((item) => {
          const batch = batchRecords.get(item.batchId);
          const available = batch && getCartAvailableStock(item, batch);
          return typeof available === 'number'
            ? { ...item, stock: available, exceedsStock: Number(item.quantity) > available }
            : item;
        });
        const nextOrders = new Map(state.activeOrders);
        nextOrders.set(orderId, {
          ...order, items: nextItems, total: calculateOrderTotalExact(nextItems),
          ...touchOrderVersion(order)
        });
        set({ activeOrders: nextOrders, inventoryConflictNotice: null });
        return { success: get().activeOrders.get(orderId) !== order ? true : false };
      };
      const quantityForBatch = (lines, batchId) => (lines || []).reduce((sum, item) => (
        item.batchId === batchId ? sum + getInventoryClaimQuantity(item.quantity) : sum
      ), 0);
      const batchIds = [...new Set((nextValue || []).map((item) => item.batchId).filter(Boolean))]
        .filter((batchId) => !order.isSaved && order.origin !== 'ecommerce'
          && quantityForBatch(nextValue, batchId) > quantityForBatch(order.items, batchId));
      if (!batchIds.length) return commit();

      // Reads are local Dexie only. Recheck actor/tenant and all other cart
      // claims after awaiting; the final validation and cart write are synchronous.
      const actorHandle = actorRuntimeController.capture('pos');
      set((current) => {
        const pendingInventoryResolutions = new Map(current.pendingInventoryResolutions);
        pendingInventoryResolutions.set(orderId, (pendingInventoryResolutions.get(orderId) || 0) + 1);
        return { pendingInventoryResolutions };
      });
      return Promise.resolve().then(() => {
        actorHandle.assertCurrent();
        return db.table(STORES.PRODUCT_BATCHES).bulkGet(batchIds);
      })
        .catch(() => []) // Unknown stock is rejected by the same contextual guard.
        .then((batches) => {
          try { actorHandle.assertCurrent(); } catch (error) {
            return { success: false, code: error.code || 'CART_CONTEXT_CHANGED' };
          }
          return commit(new Map(batches.filter(Boolean).map((batch) => [batch.id, batch])));
        })
        .finally(() => {
          try { actorHandle.assertCurrent(); } catch { return; }
          set((current) => {
            const pendingInventoryResolutions = new Map(current.pendingInventoryResolutions);
            const count = pendingInventoryResolutions.get(orderId) || 0;
            if (count <= 1) pendingInventoryResolutions.delete(orderId);
            else pendingInventoryResolutions.set(orderId, count - 1);
            return { pendingInventoryResolutions };
          });
        });
    },

    updateCurrentOrderItems: (updater) => get().updateOrderItems(get().currentOrderId, updater),

    /**
     * Cancela la orden actual completamente (vacía carrito, libera stock, borra pestaña y DB)
     */
    cancelCurrentOrder: async ({ actorHandle = null } = {}) => {
      const state = get();
      const orderId = state.currentOrderId;
      if (!orderId) return;

      const order = state.activeOrders.get(orderId);
      assertRestaurantCloudTableEditable(order, 'cancel');
      if (order?.ecommerceCloudAuthorityGeneration) throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
      if (isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
      if (order?.isLockedForCheckout) {
        throw new Error("No se puede cancelar una orden en proceso de pago.");
      }

      set({ isLoading: true });
      try {
        if (order?.isSaved) {
          await cancelPersistedOrder(orderId, actorHandle, 'Sistema: Orden cancelada desde POS', (receipt) => {
            rememberCancellationReceipt(orderId, receipt);
          });
        } else if (order?.checkoutDraft === true) {
          await db.transaction('rw', db.table(STORES.SALES), async () => {
            const existing = await db.table(STORES.SALES).get(orderId);
            if (existing?.ecommerceCloudAuthorityGeneration || existing?.ecommerceFinancialReviewFence
              || existing?.ecommerceFinancialReviewPersistencePending === true || existing?.isLockedForCheckout
              || existing?.checkoutAttemptId || existing?.checkoutFinancialIntentId) throw new Error('ORDER_CHECKOUT_LOCKED');
            if (existing?.checkoutDraft === true && existing.status === SALE_STATUS.OPEN) await db.table(STORES.SALES).delete(orderId);
          });
        }

        // Conservar todas las demás ventas, aun con el toggle desactivado.
        try {
          const detached = get().detachOrderFromSession(orderId);
          if (!detached.success) throw new Error(detached.message);
        } catch (uiErr) {
          console.error("Error actualizando UI en cancelCurrentOrder:", uiErr);
        }
        return { success: true };
      } catch (error) {
        console.error("Error al cancelar la orden:", error);
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    /**
     * Cancela una orden especifica, sea activa o inactiva.
     * A diferencia de pauseOrder, persiste el cierre como cancelled para que no
     * vuelva a aparecer al recargar la pagina.
     */
    cancelOrder: async (orderId, { actorHandle = null } = {}) => {
      if (!orderId) throw new Error("Se requiere el ID de la orden.");
      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order) throw new Error("La orden no existe en sesion.");

      assertRestaurantCloudTableEditable(order, 'cancel');
      if (order.ecommerceCloudAuthorityGeneration) throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
      if (isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
      if (order.isLockedForCheckout) {
        throw new Error("No se puede cancelar una orden en proceso de pago.");
      }

      set({ isLoading: true });
      try {
        if (order?.isSaved) {
          await cancelPersistedOrder(orderId, actorHandle, 'Sistema: Orden cancelada desde POS', (receipt) => {
            rememberCancellationReceipt(orderId, receipt);
          });
        } else if (order?.checkoutDraft === true) {
          await db.transaction('rw', db.table(STORES.SALES), async () => {
            const existing = await db.table(STORES.SALES).get(orderId);
            if (existing?.ecommerceCloudAuthorityGeneration || existing?.ecommerceFinancialReviewFence
              || existing?.ecommerceFinancialReviewPersistencePending === true || existing?.isLockedForCheckout
              || existing?.checkoutAttemptId || existing?.checkoutFinancialIntentId) throw new Error('ORDER_CHECKOUT_LOCKED');
            if (existing?.checkoutDraft === true && existing.status === SALE_STATUS.OPEN) await db.table(STORES.SALES).delete(orderId);
          });
        }

        // Solo se elimina la orden cancelada.
        try {
          const detached = get().detachOrderFromSession(orderId);
          if (!detached.success) throw new Error(detached.message);
        } catch (uiErr) {
          console.error("Error actualizando UI en cancelOrder:", uiErr);
        }

        return { success: true };
      } catch (error) {
        console.error("Error al cancelar la orden:", error);
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    /**
     * Anula en BD una venta abierta por id aunque no esté en pestañas (p. ej. enviada a cocina
     * y rechazada allí). Libera stock comprometido y marca la venta como cancelada.
     */
    cancelOpenSaleByIdFromPos: async (orderId, { actorHandle = null } = {}) => {
      set({ isLoading: true });
      try {
        if (!orderId) {
          return { success: false, message: 'Se requiere el ID de la orden.' };
        }

        const existing = await db.table(STORES.SALES).get(orderId);
        if (!existing) {
          return { success: false, message: 'La orden no existe.' };
        }
        if (existing.status !== SALE_STATUS.OPEN) {
          return { success: false, message: 'Solo se pueden anular ventas abiertas.' };
        }

        if (isLinkedDirectDraft(existing)) return { success: false, code: 'CHECKOUT_PROCESSING' };
        if (isParkedEcommerceFinancialReview(existing) || isPendingEcommerceFinancialReviewFence(existing)
          || isParkedEcommerceFinancialReview(get().activeOrders.get(orderId))
          || isPendingEcommerceFinancialReviewFence(get().activeOrders.get(orderId))) {
          return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
        }

        assertRestaurantCloudTableEditable(existing, 'cancel');
        await cleanupPersistedOrder(orderId, actorHandle, 'Sistema: Venta anulada desde modal de mesas (POS).');

        const detached = get().detachOrderFromSession(orderId);
        if (!detached.success) return detached;

        return { success: true };
      } catch (error) {
        console.error('cancelOpenSaleByIdFromPos:', error);
        return { success: false, code: error?.code || 'OPEN_SALE_CANCEL_FAILED', message: error?.message || 'No se pudo anular la venta.' };
      } finally {
        set({ isLoading: false });
      }
    },

    /**
     * Guarda orden en BD como "open" y la saca de sesión
     */
    pauseOrder: async (orderId) => {
      set({ isLoading: true });
      try {
        const state = get();
        const order = state.activeOrders.get(orderId);
        if (!order) return { success: false, message: 'La orden no existe en sesión.' };

        const actorHandle = actorRuntimeController.getState()?.status === 'granted'
          ? actorRuntimeController.capture() : null;
        if (order.actorKey && order.actorKey !== actorHandle?.actorKey) {
          return { success: false, message: 'Esta venta pertenece a otro operador.' };
        }
        if (order.ecommerceCloudAuthorityGeneration) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
        if (isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
        if (order.isLockedForCheckout) {
          return { success: false, message: 'La venta está bloqueada para cobro.' };
        }

        if (order.isSaved && (order.tableData || order.orderType === 'table')
          && !isRestaurantCloudTableShadow(order) && getSellableItems(order.items).length === 0) {
          return await get().discardTableEditSession(orderId, order);
        }
        const sellable = getSellableItems(order.items);

        // Shadow/terminal tabs are read-only views. They never reserve stock.
        if (isRestaurantCloudTableShadow(order) || isRestaurantCloudTableTerminal(order)) {
          const detached = get().detachOrderFromSession(orderId, order);
          return detached.success ? { success: true, detached: true } : detached;
        }

        // Persist BEFORE detaching. A failed write must leave the draft
        // in memory and in tenant-scoped Zustand persistence.
        if (sellable.length === 0) {
          const cleanup = await db.transaction('rw', [db.table(STORES.SALES), db.table(STORES.MENU),
            db.table(STORES.PRODUCT_BATCHES)], async () => {
            const sales = db.table(STORES.SALES);
            const existing = await sales.get(orderId);
            actorHandle?.assertCurrent();
            if (existing?.ecommerceCloudAuthorityGeneration || existing?.ecommerceFinancialReviewFence
              || existing?.ecommerceFinancialReviewPersistencePending === true
              || existing?.ecommerceFinancialReviewGeneration
              || existing?.checkoutEcommerceReview
              || isParkedEcommerceFinancialReview(existing) || hasCheckoutProtection(existing)) return false;
            if (existing && existing.status === SALE_STATUS.OPEN) {
              const itemsToRelease = getSellableItems(existing.items);
              if (itemsToRelease.length > 0) {
                await releaseCommittedStock(itemsToRelease, { db, STORES,
                  assertActorCurrent: () => actorHandle?.assertCurrent() });
                actorHandle?.assertCurrent();
              }
              await sales.update(orderId, {
                status: SALE_STATUS.CANCELLED,
                fulfillmentStatus: 'cancelled',
                notes: 'Sistema: Orden vaciada y cerrada por el usuario.',
                updatedAt: new Date().toISOString()
              });
            }
            return true;
          });
          if (!cleanup) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
        } else {
          // The same Dexie stock reservation transaction for active and inactive
          // tabs. Persisted OPEN is a formal reservation, not a provisional claim.
          const result = await get().saveOrderAsOpen(orderId, order);
          if (!result?.success) return {
            success: false, message: result?.message || 'No se pudo guardar la venta.'
          };
        }

        actorHandle?.assertCurrent();
        const detached = get().detachOrderFromSession(orderId, order);
        return detached.success ? { success: true } : detached;
      } catch (error) {
        console.error('Error al pausar la orden:', error);
        return { success: false, code: error?.code || 'PAUSE_FAILED',
          message: error?.message || 'No se pudo pausar la venta. El carrito se conserva.' };
      } finally {
        set({ isLoading: false });
      }
    },

    /**
     * Cierra orden en BD como "closed"
     * @param {string} orderId - ID de la orden
     * @param {Object} paymentData - Datos de pago
     */
    closeOrder: async (orderId, paymentData) => {
      set({ isLoading: true });
      try {
        const state = get();
        const order = state.activeOrders.get(orderId);

        if (!order) throw new Error("La orden no existe en sesión.");

        const existingSale = await db.table(STORES.SALES).get(orderId);
        if (order.ecommerceCloudAuthorityGeneration || existingSale?.ecommerceCloudAuthorityGeneration
          || isParkedEcommerceFinancialReview(order) || isParkedEcommerceFinancialReview(existingSale)
          || order.ecommerceFinancialReviewFence || existingSale?.ecommerceFinancialReviewFence
          || order.ecommerceFinancialReviewPersistencePending === true
          || existingSale?.ecommerceFinancialReviewPersistencePending === true) {
          throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
        }
        assertRestaurantCloudTableEditable(order, 'checkout');
        assertRestaurantCloudTableEditable(existingSale, 'checkout');

        const closedRecord = {
          id: order.id,
          timestamp: resolveImmutableOrderCreatedAt({
            durableOrder: existingSale,
            activeOrder: order
          }),
          ...getNextPersistedOrderVersion(order),
          items: order.items,
          total: order.total,
          status: SALE_STATUS.CLOSED || 'closed',
          tableData: order.tableData,
          paymentData
        };

        await db.transaction('rw', db.table(STORES.SALES), async () => {
          const sales = db.table(STORES.SALES);
          const durable = await sales.get(orderId);
          if (order.ecommerceCloudAuthorityGeneration || durable?.ecommerceCloudAuthorityGeneration
            || durable?.ecommerceFinancialReviewFence
            || durable?.ecommerceFinancialReviewPersistencePending === true
            || durable?.ecommerceFinancialReviewGeneration
            || durable?.checkoutEcommerceReview
            || isParkedEcommerceFinancialReview(durable) || hasCheckoutProtection(durable)) {
            throw new Error(ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED);
          }
          await sales.put(closedRecord);
        });

        const detached = get().detachOrderFromSession(orderId);
        if (!detached.success) throw new Error(detached.message);

      } catch (error) {
        console.error("Error al cerrar la orden:", error);
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    /**
     * Carga órdenes abiertas desde BD y las inicializa en sesión
     * Se ejecuta al montar PosPageContent
     * 🔧 FIX: Solo carga órdenes que NO han sido enviadas a cocina (fulfillmentStatus !== 'pending')
     * 🔧 FIX 2: Recupera PRIMERO órdenes del localStorage para evitar pérdidas en recarga rápida
     */
    loadOrdersFromDB: async () => {
      const actorHandle = actorRuntimeController.getState?.()?.status === 'granted'
        ? actorRuntimeController.capture() : null;
      try {
        await get().recoverRestaurantCancellationCleanup();
        const state = get();

        // 1️⃣ PASO CRÍTICO: Recuperar órdenes del localStorage que NO fueron guardadas en BD
        // (esto preserva carritos abiertos que no se guardaron explícitamente)
        const persistedOrdersMap = new Map(state.activeOrders);

        // 2️⃣ Luego cargar desde BD para enriquecer/actualizar
        const allOpenSales = await db.table(STORES.SALES)
          .where('status')
          .anyOf(SALE_STATUS.OPEN, SALE_STATUS.CLOSED)
          .filter(sale => sale.status === SALE_STATUS.OPEN
            || isParkedCloudEcommerceReview(sale)
            || isParkedEcommerceFinancialReview(sale))
          .toArray();
        actorHandle?.assertCurrent();
        const pendingTableIds = new Set(allOpenSales
          .filter((sale) => sale.tableTabCleanup?.status === 'pending')
          .map((sale) => sale.id));

        // 🔧 FIX: Filtrar para solo cargar órdenes en edición (no enviadas a cocina)
        // Las órdenes con fulfillmentStatus='pending' ya están en cocina y se manejan desde OrderPage
        const openSales = allOpenSales.filter(sale =>
          !sale.fulfillmentStatus || sale.fulfillmentStatus === 'open'
          || isRestaurantCloudTableShadow(sale)
          || hasCheckoutProtection(sale)
        );

        // 3️⃣ Crear mapa consolidado: localStorage + BD
        const ordersMap = new Map();

        // Primero agregar órdenes guardadas en BD
        openSales.forEach(sale => {
          ordersMap.set(sale.id, hydrateOpenSale(sale));
        });

        // Luego PRESERVAR órdenes que estaban en localStorage pero no en BD
        const terminalCheckoutIds = new Set();
        for (const [id, draft] of persistedOrdersMap) {
          if (ordersMap.has(id) || (!draft.isLockedForCheckout && !draft.checkoutAttemptId)) continue;
          const durable = await db.table(STORES.SALES).get(id);
          if (durable?.status !== SALE_STATUS.CLOSED) continue;
          if (draft.ecommerceCloudAuthorityGeneration && durable.ecommerceCloudAuthorityState === 'cloud_sale_confirmed'
            && durable.ecommerceCloudAuthorityGeneration === draft.ecommerceCloudAuthorityGeneration) {
            terminalCheckoutIds.add(id); continue;
          }
          const logs = await db.table(STORES.TRANSACTION_LOG).filter(log => log?.saleId === id).toArray();
          if (durable?.origin !== 'ecommerce'
            && hasCommittedCheckoutReceipt({ ...durable, isLockedForCheckout: true }, logs)) terminalCheckoutIds.add(id);
        }
        actorHandle?.assertCurrent();
        persistedOrdersMap.forEach((draftOrder, orderId) => {
          if (terminalCheckoutIds.has(orderId)) return;
          if (pendingTableIds.has(orderId) && draftOrder?.isSaved !== true) return;
          const existing = ordersMap.get(orderId);

          if (existing) {
            // A remote snapshot's Cloud version wins over a local session draft.
            if (existing.ecommerceCloudAuthorityGeneration
              || isRestaurantCloudTableShadow(existing) || isRestaurantCloudTableTerminal(existing) || existing.isLockedForCheckout) return;
            // A recovered draft has authoritative unlocked contents; a stale
            // locked localStorage copy cannot override them.
            if (existing.checkoutDraft && (draftOrder.isLockedForCheckout || draftOrder.checkoutAttemptId)) return;
            const newest = selectNewestOrder(draftOrder, existing);
            const selectedOrder = newest.order || existing;
            ordersMap.set(orderId, {
              ...selectedOrder,
              items: normalizeCartItems(selectedOrder.items),
              tableData: normalizeTableData(selectedOrder.tableData ?? null),
              // Preserve a valid timestamp from either side of the merge;
              // the checkout retry identity belongs to the order, not to the
              // freshness winner selected for its cart contents.
              createdAt: resolveImmutableOrderCreatedAt({
                durableOrder: existing,
                activeOrder: selectedOrder,
                persistedDraft: draftOrder
              }),
              total: selectedOrder.total ?? calculateOrderTotalExact(selectedOrder.items),
              isSaved: existing.isSaved,
              ...(existing.checkoutDraft ? { ...clearedCheckoutAttempt, checkoutDraft: true } : { isLockedForCheckout: false }),
              folio: selectedOrder.folio ?? existing.folio ?? null,
              fulfillmentStatus: existing.fulfillmentStatus || 'open',
              revision: normalizeOrderRevision(selectedOrder.revision),
              updatedAt: selectedOrder.updatedAt || existing.updatedAt || existing.createdAt,
              deviceId: selectedOrder.deviceId || existing.deviceId || null
            });
          } else {
            // Orden está en localStorage pero NO en BD: preservarla como borrador
            const draftItems = normalizeCartItems(draftOrder.items);
            // 🔥 FIX: Si la orden es la activa y get() tiene los items (pero el tab no por fallo de guardado),
            const cartState = get();
            const isActiveInCart = cartState.currentOrderId === orderId;
            const currentActiveItems = normalizeCartItems(selectCurrentOrder(cartState)?.items || []);
            const cartHasItems = currentActiveItems.length > 0;
            // 🔧 IMPORTANT: NUNCA descartar órdenes del localStorage, incluso si parecen vacías
            ordersMap.set(orderId, {
              ...draftOrder,
              items: isActiveInCart && cartHasItems && draftItems.length === 0 ? currentActiveItems : draftItems,
              tableData: normalizeTableData(draftOrder.tableData ?? null),
              createdAt: resolveImmutableOrderCreatedAt({ persistedDraft: draftOrder }),
              isSaved: false,
              folio: draftOrder.folio ?? null,
              revision: normalizeOrderRevision(draftOrder.revision),
              updatedAt: draftOrder.updatedAt || draftOrder.createdAt || new Date().toISOString(),
              deviceId: draftOrder.deviceId || getOrderDeviceId()
            });
          }
        });

        const protectedStock = isolateDrafts(ordersMap, actorHandle);
        // 4️⃣ Si no hay órdenes en total, crear una nueva vacía
        if (ordersMap.size === 0) {
          const newOrderId = generateID('sal');
          const now = new Date().toISOString();
          ordersMap.set(newOrderId, {
            id: newOrderId,
            items: [],
            customer: null,
            tableData: null,
            createdAt: now,
            updatedAt: now,
            revision: 0,
            deviceId: getOrderDeviceId(),
            total: 0,
            isSaved: false,
            folio: null
          });
        }

        set({ activeOrders: ordersMap, protectedStock,
          currentOrderId: ordersMap.has(get().currentOrderId) ? get().currentOrderId : null });

        // 5️⃣ Activar orden: preferir la que estaba activa, o la primera disponible
        const selected = ordersMap.get(get().currentOrderId);
        const commercial = Array.from(ordersMap.values()).find(order => !isCommerciallyParkedCheckout(order));
        // A restored empty placeholder must not hide a direct review that
        // again consumes the single commercial slot after losing its marker.
        // Keep genuine carts, multiple-order mode and other flows unchanged.
        const needsReview = commercial?.checkoutContinuityVersion === 1
          && commercial.isLockedForCheckout && commercial.checkoutFinancialIntentId
          && isDirectCheckoutDraft(commercial) && isEmptyUncommittedCommercialCart(selected)
          && useAppStore.getState().enableMultipleOrders !== true;
        const nextCurrentOrderId = selected && !isCommerciallyParkedCheckout(selected) && !needsReview
          ? selected.id
          : commercial?.id || null;

        if (nextCurrentOrderId) {
          get().switchOrder(nextCurrentOrderId);
        } else {
          set({ currentOrderId: null });
          get().createOrder();
        }
      } catch (error) {
        if (String(error?.code || '').startsWith('ACTOR_')) throw error;
        console.error('Error cargando órdenes abiertas de BD:', error);
        // Fallback: crear orden nueva si falla
        const state = get();
        const current = state.activeOrders.get(state.currentOrderId);
        const fallbackOrderId = current && !isCommerciallyParkedCheckout(current)
          ? state.currentOrderId : preferredCommercialOrderId(state.activeOrders);
        if (fallbackOrderId) {
          get().switchOrder(fallbackOrderId);
          return;
        }

        set({ currentOrderId: null });
        get().createOrder();
      }
    },

    /**
     * Bloquea la orden para el proceso de cobro.
     *
     * Implementa un bloqueo atómico en Dexie usando una transacción de lectura-escritura.
     * Si la orden ya está bloqueada por otra sesión/dispositivo, rechaza inmediatamente.
     * Al persistir `isLockedForCheckout` en la BD, el middleware de sync propagará
     * el estado a otras tablets; éstas deben leer este flag y deshabilitar su UI.
     *
     * @param {string} orderId - ID de la orden a bloquear
     * @returns {Promise<{ success: boolean, reason?: string }>}
     */
    lockOrderForCheckout: async (orderId, { checkoutAttemptId = null, actorHandle: suppliedActorHandle = null } = {}) => {
      if (!orderId) return { success: false, reason: 'ID de orden requerido.' };

      const state = get();
      const order = state.activeOrders.get(orderId);
      if (!order) return { success: false, reason: 'La orden no existe en sesión.' };
      const cloud = Boolean(order.ecommerceCloudAuthorityGeneration);
      const provisionalBlock = validateCartCheckoutPriority({
        state, orderId, catalog: usePosCatalogStore.getState().items || []
      });
      if (provisionalBlock) {
        return {
          success: false, code: provisionalBlock.code,
          reason: `La venta ${provisionalBlock.origin} tiene prioridad provisional de estas unidades.`
        };
      }
      const actorHandle = suppliedActorHandle || (actorRuntimeController.getState?.()?.status === 'granted'
        ? actorRuntimeController.capture() : null);
      actorHandle?.assertCurrent?.('pos');

      if (cloud && (!checkoutAttemptId || !ownsCloudEcommercePreparation(order, actorHandle)
        || order.ecommerceCheckoutGateStatus !== 'authorized' || order.ecommerceConversionStatus !== 'validating'
        || order.ecommercePaymentConfirmedAt || !order.ecommerceCheckoutSnapshot)) {
        return { success: false, code: 'ECOMMERCE_CLOUD_CHECKOUT_AUTHORITY_REQUIRED' };
      }
      let lockAcquired = false;
      let lockFields = {};
      let transactionCommitted = false;
      try {

        // Transacción atómica: read-then-write sin ventana de carrera.
        // Si dos tablets ejecutan esto al mismo tiempo, solo una verá
        // `isLockedForCheckout === false` y podrá escribir el lock.
        await db.transaction('rw', db.table(STORES.SALES), async () => {
          const existing = await db.table(STORES.SALES).get(orderId);
          actorHandle?.assertCurrent();
          const latestState = get();
          const latestBlock = validateCartCheckoutPriority({
            state: latestState, orderId, catalog: usePosCatalogStore.getState().items || []
          });
          if (latestBlock || latestState.activeOrders.get(orderId) !== order) {
            lockAcquired = false;
            return;
          }

          // La orden puede no estar en DB todavía (borrador en memoria)
          if (cloud && (!existing || !ownsCloudEcommercePreparation(existing, actorHandle)
            || existing.ecommerceCloudAuthorityState !== 'cloud_preparing'
            || existing.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
            || existing.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId
            || existing.ecommerceClaimToken !== order.ecommerceClaimToken
            || existing.ecommerceLicenseIdentity !== order.ecommerceLicenseIdentity
            || existing.ecommercePaymentConfirmedAt)) return;
          if (existing && ((!cloud && existing.ecommerceCloudAuthorityGeneration) || hasCheckoutProtection(existing) || (existing.status && existing.status !== SALE_STATUS.OPEN))) {
            // Otro dispositivo ya tomó el lock → abortar
            lockAcquired = false;
            return; // Dexie aborta la transacción si lanzamos, usamos flag en su lugar
          }

          const lockedAt = new Date().toISOString();
          lockFields = checkoutAttemptFields(order, checkoutAttemptId, actorHandle, lockedAt);
          const directDraft = lockFields.checkoutRecoveryVersion
            ? getDurableCheckoutDraftFields(order, lockedAt)
            : order.origin === 'ecommerce'
              ? getDurableCheckoutDraftFields(order, lockedAt)
              : {};

          if (existing) {
            await db.table(STORES.SALES).update(orderId, {
              isLockedForCheckout: true,
              lockedAt,
              checkoutDraft: existing.checkoutDraft ?? !order.isSaved,
              ...directDraft,
              ...lockFields
            });
          } else {
            // La orden aún no fue persistida: la insertamos con el lock ya puesto.
            await db.table(STORES.SALES).put({
              id: orderId,
              ...getDurableCheckoutDraftFields(order, lockedAt),
              tableData: order.tableData || null,
              status: 'open',
              timestamp: order.createdAt || lockedAt,
              updatedAt: order.updatedAt || lockedAt,
              revision: normalizeOrderRevision(order.revision),
              deviceId: order.deviceId || getOrderDeviceId(),
              isLockedForCheckout: true,
              lockedAt,
              checkoutDraft: !order.isSaved,
              origin: order.origin || null,
              orderType: order.orderType || null,
              ...directDraft,
              ...lockFields
            });
          }

          actorHandle?.assertCurrent();

          lockAcquired = true;
        });
        transactionCommitted = true;
        actorHandle?.assertCurrent();

        if (!lockAcquired) {
          console.warn(
            `[lockOrderForCheckout] Orden ${orderId} ya está bloqueada por otro proceso.`
          );
          return { success: false, reason: 'Esta orden tiene un intento de cobro pendiente. Verifica su estado antes de cobrar.' };
        }

        // Actualizar memoria en memoria (inmutabilidad)
        const latest = get();
        const latestOrder = latest.activeOrders.get(orderId);
        const replacedAttempt = latestOrder?.checkoutAttemptId
          && latestOrder.checkoutAttemptId !== checkoutAttemptId
          && latestOrder.checkoutAttemptId !== order.checkoutAttemptId;
        if (latestOrder && !replacedAttempt) {
          const nextOrders = new Map(latest.activeOrders);
          nextOrders.set(orderId, {
            ...latestOrder,
            isLockedForCheckout: true,
            lockedAt: lockFields.lockedAt || latestOrder.lockedAt || new Date().toISOString(),
            ...lockFields
          });
          set({
            activeOrders: nextOrders,
            isCurrentOrderLocked: latest.currentOrderId === orderId ? true : latest.isCurrentOrderLocked
          });
        } else if (latestOrder) {
          // Preserve the newer attempt and every newer cart field, while
          // retaining the durable protection bit from this committed writer.
          const nextOrders = new Map(latest.activeOrders);
          nextOrders.set(orderId, {
            ...latestOrder,
            isLockedForCheckout: true,
            lockedAt: lockFields.lockedAt || latestOrder.lockedAt || new Date().toISOString()
          });
          set({ activeOrders: nextOrders,
            isCurrentOrderLocked: latest.currentOrderId === orderId ? true : latest.isCurrentOrderLocked });
        } else if (latest.currentOrderId === orderId) {
          set({ isCurrentOrderLocked: true });
        }

        return { success: true };
      } catch (error) {
        if (String(error?.code || '').startsWith('ACTOR_')) {
          if (lockAcquired && transactionCommitted) {
            error.details = { ...error.details, checkoutLockAcquired: true, orderId };
          }
          throw error;
        }
        console.error('[lockOrderForCheckout] Error al adquirir el lock:', error);
        if (lockAcquired && transactionCommitted) {
          error.details = { ...error.details, checkoutLockAcquired: true, orderId };
          throw error;
        }
        return { success: false, reason: error?.message || 'Error interno al bloquear la orden.' };
      }
    },

    /**
     * Libera el bloqueo de cobro de una orden.
     * Se debe llamar tanto en éxito (después de procesar el pago) como en caso de error
     * (si el usuario cancela el modal de pago) para dejar la orden editable de nuevo.
     *
     * @param {string} orderId - ID de la orden a desbloquear
     * @returns {Promise<{ success: boolean }>}
     */
    unlockOrder: async (orderId, { expectedAttemptId = null, expectedActorHandle = null } = {}) => {
      if (!orderId) return { success: false };

      const state = get();
      const draft = state.activeOrders.get(orderId);
      const direct = isDirectCheckoutDraft(draft) || Boolean(draft?.checkoutRecoveryVersion);

      try {
        // The same attempt must still own the row. A linked financial
        // operation cannot be discarded by ordinary modal cleanup.
        const tables = [db.table(STORES.SALES)];
        if (direct) tables.push(db.table(STORES.FINANCIAL_INTENTS), db.table(STORES.TRANSACTION_LOG));
        const released = await db.transaction('rw', ...tables, async () => {
          const existing = await db.table(STORES.SALES).get(orderId);
          if (isParkedEcommerceFinancialReview(existing) || existing?.ecommerceFinancialReviewFence
            || existing?.ecommerceFinancialReviewPersistencePending === true
            || isParkedEcommerceFinancialReview(state.activeOrders.get(orderId))
            || state.activeOrders.get(orderId)?.ecommerceFinancialReviewFence
            || state.activeOrders.get(orderId)?.ecommerceFinancialReviewPersistencePending === true) return false;
          if (direct || isDirectCheckoutDraft(existing) || existing?.checkoutRecoveryVersion) {
            // A missing/mismatched session draft cannot downgrade a direct
            // checkout to the generic unlock path. The nested transaction
            // shares the same physical stores and commit with this owner.
            if (!direct || !expectedAttemptId || draft.checkoutAttemptId !== expectedAttemptId
                || existing?.checkoutActorGeneration !== draft.checkoutActorGeneration) return false;
            const actorHandle = expectedActorHandle || actorRuntimeController.capture('pos');
            actorHandle.assertCurrent('pos');
            if (existing.checkoutActorGeneration !== actorHandle.generation) return false;
            const result = await releaseCheckoutWithoutIntent({
              db, stores: STORES, orderId, attemptId: expectedAttemptId, actorHandle
            });
            if (result.outcome !== 'released') return false;
            // Closing the modal rotates the unsaved cart in memory. Do not
            // leave its temporary duplicate behind on the next hydration.
            if (existing.checkoutDraft === true && draft.isSaved !== true) {
              await db.table(STORES.SALES).delete(orderId);
            }
            if (get().activeOrders.get(orderId)?.checkoutAttemptId !== expectedAttemptId) {
              throw new Error('CHECKOUT_FINANCIAL_BINDING_STALE');
            }
            actorHandle.assertCurrent('pos');
            return true;
          }
          if (existing?.ecommerceCloudAuthorityGeneration) {
            const handle = actorRuntimeController.capture('pos');
            if (!ownsDurableCloudEcommerceCheckout(existing, expectedAttemptId, handle)
              || existing.ecommerceCloudAuthorityState !== 'cloud_preparing'
              || existing.ecommercePaymentConfirmedAt || existing.checkoutFinancialIntentId
              || existing.checkoutFinancialIdempotencyKey) return false;
            handle.assertCurrent('pos');
            await db.table(STORES.SALES).update(orderId, {
              ...clearedCheckoutAttempt, ecommerceCheckoutGateStatus: 'blocked',
              ecommerceConversionStatus: 'idle', ecommerceCanonicalCheckoutAttemptId: null,
              ecommerceCheckoutLockAttemptId: null, ecommerceCheckoutLockActorIdentity: null
            });
            handle.assertCurrent('pos');
            return true;
          }
          if (expectedAttemptId && existing?.checkoutAttemptId !== expectedAttemptId) return false;
          if ((existing?.checkoutFinancialIntentId || existing?.checkoutFinancialIdempotencyKey) && existing.status === SALE_STATUS.OPEN) return false;
          if (existing?.status && existing.status !== SALE_STATUS.OPEN) return existing.isLockedForCheckout !== true;
          if (existing?.checkoutDraft === true && existing.status === SALE_STATUS.OPEN) {
            await db.table(STORES.SALES).delete(orderId);
          } else if (existing) {
            await db.table(STORES.SALES).update(orderId, clearedCheckoutAttempt);
          }
          return true;
        });
        if (!released) return { success: false, reason: 'CHECKOUT_RECOVERY_PENDING' };

        // Liberar en memoria
        const latest = get();
        const order = latest.activeOrders.get(orderId);
        if (direct && order?.checkoutAttemptId !== expectedAttemptId) {
          return { success: false, reason: 'CHECKOUT_RECOVERY_PENDING' };
        }
        if (order) {
          const nextOrders = new Map(latest.activeOrders);
          nextOrders.set(orderId, {
            ...order,
            ...clearedCheckoutAttempt,
            ...(order.ecommerceCloudAuthorityGeneration ? { ecommerceCheckoutGateStatus: 'blocked',
              ecommerceConversionStatus: 'idle', ecommerceCanonicalCheckoutAttemptId: null,
              ecommerceCheckoutLockAttemptId: null, ecommerceCheckoutLockActorIdentity: null } : {})
          });

          set({
            activeOrders: nextOrders,
            isCurrentOrderLocked:
              latest.currentOrderId === orderId ? false : latest.isCurrentOrderLocked
          });
        }

        return { success: true };
      } catch (error) {
        console.error('[unlockOrder] Error al liberar el lock:', error);
        return { success: false };
      }
    },

    // Reconcile only the in-memory lock after the same actor has already
    // committed a no-intent durable release. Cart contents always come from
    // the latest Zustand object; this cannot create or replace an attempt.
    reconcileReleasedCheckoutInMemory: async ({ orderId, attemptId, actorHandle }) => {
      if (!orderId || !attemptId || !actorHandle) return { success: false, code: 'CHECKOUT_RELEASE_IDENTITY_REQUIRED' };
      actorHandle.assertCurrent('pos');
      const sameActiveAttempt = order => isDirectCheckoutDraft(order)
        && order?.checkoutRecoveryVersion === 1 && order.isLockedForCheckout === true
        && order.checkoutAttemptId === attemptId && order.checkoutActorKey === actorHandle.actorKey
        && order.checkoutDeviceRef === actorHandle.deviceRef
        && order.checkoutTenantOpaqueId === actorHandle.tenant?.opaqueId
        && order.checkoutTenantDatabaseName === actorHandle.tenant?.databaseName;
      const before = get();
      const current = before.activeOrders.get(orderId);
      if (!sameActiveAttempt(current)) {
        return { success: false, code: 'CHECKOUT_RELEASE_ATTEMPT_CHANGED' };
      }
      const durable = await db.table(STORES.SALES).get(orderId);
      actorHandle.assertCurrent('pos');
      const released = durable?.status === SALE_STATUS.OPEN
        && durable.isLockedForCheckout === false
        && (durable.checkoutAttemptId === null || durable.checkoutAttemptId === undefined)
        && (durable.checkoutFinancialIntentId === null || durable.checkoutFinancialIntentId === undefined)
        && (durable.checkoutFinancialIdempotencyKey === null || durable.checkoutFinancialIdempotencyKey === undefined)
        && (durable.checkoutParkedAttemptId === null || durable.checkoutParkedAttemptId === undefined)
        && (durable.checkoutRecoveryVersion === null || durable.checkoutRecoveryVersion === undefined)
        && (durable.checkoutContinuityVersion === null || durable.checkoutContinuityVersion === undefined);
      if (!released || get().activeOrders.get(orderId) !== current) {
        return { success: false, code: 'CHECKOUT_RELEASE_DURABLE_MISMATCH' };
      }
      const latest = get();
      const latestOrder = latest.activeOrders.get(orderId);
      if (!sameActiveAttempt(latestOrder)) {
        return { success: false, code: 'CHECKOUT_RELEASE_ATTEMPT_CHANGED' };
      }
      const activeOrders = new Map(latest.activeOrders);
      activeOrders.set(orderId, { ...latestOrder, ...clearedCheckoutAttempt });
      set({ activeOrders, isCurrentOrderLocked: latest.currentOrderId === orderId ? false : latest.isCurrentOrderLocked });
      return { success: true, orderId, attemptId };
    },

    /**
     * Obtiene la orden actual lista para edición
     */
    getCurrentOrderForEditing: () => {
      const state = get();
      const current = selectCurrentOrder(state);

      if (!current) return null;

      return {
        id: current.id,
        items: normalizeCartItems(current.items),
        customer: current.customer,
        tableData: current.tableData,
        total: current.total
      };
    }
    });
  }, {
    name: 'lanzo-active-orders-storage',
    storage: createJSONStorage(() => tenantScopedZustandStorage),
    skipHydration: true,
    partialize: (state) => ({
      activeOrders: Array.from(state.activeOrders.entries()).filter(([, order]) => !isHiddenDirectDraft(order, actorRuntimeController.getState())).map(([id, order]) => [
        id, { ...order, checkoutParkedAttemptId: null, checkoutDirectReviewHashV1: null, checkoutContinuityVersion: null, checkoutEcommerceReview: null,
          ecommerceFinancialReview: null, ecommerceFinancialReviewGeneration: null,
          ecommerceFinancialReviewState: null, ecommerceFinancialReviewPersistencePending: false }
      ]),
      currentOrderId: isHiddenDirectDraft(state.activeOrders.get(state.currentOrderId), actorRuntimeController.getState())
        ? null : state.currentOrderId
    }),
    merge: (persistedState, currentState) => {
      const persistedOrders = Array.isArray(persistedState?.activeOrders)
        ? new Map(persistedState.activeOrders)
        : currentState.activeOrders;
      const actor = actorRuntimeController.getState();
      const currentOrderId = persistedState?.currentOrderId ?? currentState.currentOrderId;
      const visible = new Map(persistedOrders);
      isolateDrafts(visible, actor.status === 'granted' ? actor : null);

      return {
        ...currentState,
        ...persistedState,
        activeOrders: new Map(Array.from(visible.entries()).map(([orderId, order]) => [
          orderId,
          {
            ...order,
            checkoutParkedAttemptId: null,
            checkoutDirectReviewHashV1: null,
            checkoutContinuityVersion: null,
            checkoutEcommerceReview: null,
            ecommerceFinancialReview: null,
            ecommerceFinancialReviewGeneration: null,
            ecommerceFinancialReviewState: null,
            ecommerceFinancialReviewPersistencePending: false,
            items: normalizeCartItems(order?.items)
          }
        ])),
        currentOrderId: visible.has(currentOrderId) ? currentOrderId : null
      };
    }
  })
);

// Consultar siempre el estado vigente; no cargar el runtime POS por una actualización.
setAdminUpdateCartStateReader(() => {
  const all = Array.from(useActiveOrders.getState().activeOrders.values());
  const orders = all.filter(order => !isCommerciallyParkedCheckout(order));
  return {
    parkedCheckouts: all.filter(isCheckoutPendingReview).map(order => ({
      id: order.id, attempt: order.checkoutAttemptId, intent: order.checkoutFinancialIntentId
    })),
    checkoutLocked: orders.some((order) => order?.isLockedForCheckout === true),
    hasOpenCart: orders.some((order) =>
      Array.isArray(order?.items)
      && order.items.some((item) => Number(item?.quantity) > 0))
  };
});

const setActiveOrdersStateUnsafe = useActiveOrders.setState;
useActiveOrders.setState = (...args) => {
  if (!canAccessTenantOwnedRuntimeCache()) return;
  return setActiveOrdersStateUnsafe(...args);
};

let hydrationEpoch = 0;
let publishAfterGrant = null;
actorRuntimeController.subscribe?.(actor => {
  const publish = publishAfterGrant;
  publishAfterGrant = null;
  if (actor.status === 'granted') {
    publish?.(actor);
    return;
  }
  hydrationEpoch++;
  const state = useActiveOrders.getState();
  if (!state.protectedStock && !Array.from(state.activeOrders.values()).some(isLinkedDirectDraft)) return;
  const activeOrders = new Map(state.activeOrders);
  isolateDrafts(activeOrders, null);
  setActiveOrdersStateUnsafe({ activeOrders, protectedStock: null, inventoryConflictNotice: null,
    isCurrentOrderLocked: Boolean(activeOrders.get(state.currentOrderId)?.isLockedForCheckout),
    currentOrderId: activeOrders.has(state.currentOrderId) ? state.currentOrderId : null });
});

localTenantAccessController.subscribe((tenantState) => {
  if (!tenantState.enabled || tenantState.status === 'granted') return;

  hydrationEpoch++;
  publishAfterGrant = null;
  // Keep all serialized state intact; only the isolated tenant runtime may
  // explicitly hydrate it after its DB and storage namespace are ready.
  suspendTenantStorageWrites();
  setActiveOrdersStateUnsafe({
    protectedStock: null, activeOrders: new Map(),
    currentOrderId: null,
    isLoading: false,
    pendingInventoryResolutions: new Map(),
    isCurrentOrderLocked: false,
    inventoryConflictNotice: null
  });
});

export const resetAndHydrateActiveOrdersForTenant = async () => {
  suspendTenantStorageWrites();
  const epoch = ++hydrationEpoch;
  publishAfterGrant = null;
  setActiveOrdersStateUnsafe({ protectedStock: null, activeOrders: new Map(), currentOrderId: null, isLoading: false, pendingInventoryResolutions: new Map(), isCurrentOrderLocked: false, inventoryConflictNotice: null });
  await useActiveOrders.persist.rehydrate();
  // Initial tenant hydration happens before its DB policy is granted. Actor
  // handoff rehydrates again after tenant authorization and before actor GRANTED.
  if (!canAccessTenantOwnedRuntimeCache()) return;
  // Handoff hydration runs with writes suspended before GRANTED. These are
  // reads and internal reconstruction only, never a replay of the table save.
  // Tenant snapshots redact financial review markers, so re-read locked
  // ecommerce IDs from Dexie before exposing the active order map.
  const sales = db.table(STORES.SALES);
  const protectedReviewCandidateIds = Array.from(useActiveOrders.getState().activeOrders.values())
    .filter(order => order?.origin === 'ecommerce' && order.isLockedForCheckout === true)
    .map(order => order.id);
  const [allOpenSales, protectedHistoricalReviews] = await Promise.all([
    sales.where('status').equals(SALE_STATUS.OPEN).toArray(),
    Promise.all(protectedReviewCandidateIds.map(orderId => sales.get(orderId)))
      .then(rows => rows.filter(sale => isParkedEcommerceFinancialReview(sale)))
  ]);
  const pendingTableIds = new Set(allOpenSales
    .filter((sale) => sale.tableTabCleanup?.status === 'pending')
    .map((sale) => sale.id));
  if (epoch !== hydrationEpoch || !canAccessTenantOwnedRuntimeCache()) return;
  const hydrated = useActiveOrders.getState();
  const activeOrders = new Map(hydrated.activeOrders);
  let normalized = false;
  // Session storage deliberately redacts parking. Restore only from SALES
  // before the PWA cart reader can mistake a protected draft for live work.
  const linked = allOpenSales.filter(isLinkedDirectDraft);
  if (linked.length) {
    for (const sale of linked) activeOrders.delete(sale.id);
    normalized = true;
  }
  for (const durableReview of protectedHistoricalReviews) {
    const activeReview = activeOrders.get(durableReview.id);
    if (isParkedEcommerceFinancialReview(activeReview)) continue;
    activeOrders.set(durableReview.id, hydrateOpenSale(durableReview));
    normalized = true;
  }
  for (const orderId of pendingTableIds) {
    if (activeOrders.has(orderId) && activeOrders.get(orderId)?.isSaved !== true) {
      activeOrders.delete(orderId);
      normalized = true;
    }
  }
  if (!normalized) return;
  // During HANDOFF_CHECK only publish the commercial carts. The next
  // ActorRuntime transition either grants the verified owner or discards
  // this snapshot. A tenant reset invalidates it independently.
  const restore = actor => {
    const orders = new Map(activeOrders);
    for (const sale of linked) orders.set(sale.id, hydrateOpenSale(sale));
    const protectedStock = isolateDrafts(orders, actor);
    // Select after isolation. An unparked protected draft must take its
    // original place before deciding whether an empty cart is needed.
    let currentOrderId = orders.has(hydrated.currentOrderId)
      && !isCommerciallyParkedCheckout(orders.get(hydrated.currentOrderId))
      ? hydrated.currentOrderId : Array.from(orders.values()).find(order => !isCommerciallyParkedCheckout(order))?.id;
    if (isEmptyUncommittedCommercialCart(orders.get(currentOrderId))
      && useAppStore.getState().enableMultipleOrders !== true) {
      const pending = linked.find(sale => orders.has(sale.id) && !isCheckoutPendingReview(sale));
      if (pending) currentOrderId = pending.id;
    }
    if (!currentOrderId) {
      currentOrderId = generateID('sal');
      const now = new Date().toISOString();
      orders.set(currentOrderId, {
        id: currentOrderId, items: [], customer: null, tableData: null,
        createdAt: now, updatedAt: now, revision: 0, deviceId: getOrderDeviceId(),
        total: 0, isSaved: false, folio: null
      });
    }
    setActiveOrdersStateUnsafe({ activeOrders: orders, currentOrderId, protectedStock,
      isCurrentOrderLocked: Boolean(orders.get(currentOrderId)?.isLockedForCheckout) });
  };
  const actor = actorRuntimeController.getState();
  if (actor.status === 'handoff_check' && linked.length) {
    publishAfterGrant = restore;
    return;
  }
  restore(actor.status === 'granted' ? actor : null);
};
registerTenantStorageHydrator(resetAndHydrateActiveOrdersForTenant);

// --- SUSCRIPCIÓN GLOBAL (Flujo Unidireccional: SSOT -> View) ---
