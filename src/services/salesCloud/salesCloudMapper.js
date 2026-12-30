import { getExplicitSalePaymentRows } from '../sales/paymentMethodContract';

const isMissingNumber = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

const toNumber = (value, fallback = 0) => {
  const parsed = Number(String(value ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toNullableNumber = (value) => {
  if (isMissingNumber(value)) return null;
  const normalized = String(value).replace(/[^0-9.-]/g, '');
  if (normalized === '' || normalized === '-' || normalized === '.' || normalized === '-.') return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const firstNumberValue = (...values) => values.find((value) => !isMissingNumber(value));

const toIsoString = (value, fallback = new Date().toISOString()) => {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
};

const compactObject = (value = {}) => Object.fromEntries(
  Object.entries(value).filter(([, entry]) => entry !== undefined)
);

const firstText = (...values) => {
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return null;
};

const getSaleTraceability = (sale = {}) => {
  const ecommerceOrderId = firstText(
    sale.ecommerceOrderId,
    sale.ecommerce_order_id,
    sale.metadata?.ecommerceOrderId,
    sale.metadata?.ecommerce_order_id
  );
  const ecommerceOrderCode = firstText(
    sale.ecommerceOrderCode,
    sale.ecommerce_order_code,
    sale.metadata?.ecommerceOrderCode,
    sale.metadata?.ecommerce_order_code
  );
  const salesChannel = firstText(sale.salesChannel, sale.sales_channel)
    || (ecommerceOrderId || ecommerceOrderCode ? 'ecommerce' : 'local');
  return { salesChannel, ecommerceOrderId, ecommerceOrderCode };
};

const getDiscountMetadata = (item = {}) => (
  item.discount && typeof item.discount === 'object'
    ? item.discount
    : null
);

const getDiscountAmount = (item = {}) => {
  const metadata = getDiscountMetadata(item);
  const amount = item.discountAmount
    ?? item.discount_amount
    ?? metadata?.amount
    ?? (typeof item.discount === 'object' ? undefined : item.discount)
    ?? 0;

  return Math.max(toNumber(amount, 0), 0);
};

const getLineSubtotal = (item = {}) => {
  if (item.exactTotal !== undefined) return toNumber(item.exactTotal, 0);
  if (item.lineSubtotal !== undefined) return toNumber(item.lineSubtotal, 0);
  if (item.subtotal !== undefined) return toNumber(item.subtotal, 0);
  return toNumber(item.price, 0) * toNumber(item.quantity, 0);
};

const getLineTotal = (item = {}) => {
  if (item.lineTotal !== undefined) return Math.max(toNumber(item.lineTotal, 0), 0);
  if (item.line_total !== undefined) return Math.max(toNumber(item.line_total, 0), 0);
  return Math.max(getLineSubtotal(item) - getDiscountAmount(item), 0);
};

const normalizePaymentMethod = (method) => String(method || 'unknown').trim().toLowerCase() || 'unknown';

const mapItem = (item = {}, index = 0) => {
  const productId = firstText(item.productId, item.parentId, item.id);
  const quantity = toNumber(item.quantity, 0);
  const unitPrice = toNumber(item.price ?? item.unitPrice, 0);
  const hasInventoryCostTotal = Object.hasOwn(item, 'inventoryCostTotal');
  const unitCost = hasInventoryCostTotal && item.inventoryCostTotal == null
    ? null : toNullableNumber(firstNumberValue(item.cost, item.unitCost));
  const discountMetadata = getDiscountMetadata(item);
  const discountAmount = getDiscountAmount(item);

  return compactObject({
    id: firstText(item.lineId, item.cartLineId) || (productId ? `${productId}:${index + 1}` : null),
    product_id: productId,
    product_name: firstText(item.name, item.productName) || 'Producto',
    product_sku: firstText(item.sku, item.productSku),
    barcode: firstText(item.barcode),
    category_id: firstText(item.categoryId, item.category_id),
    category_name: firstText(item.categoryName, item.category, item.rubro),
    quantity,
    unit_price: unitPrice,
    unit_cost: unitCost,
    discount_amount: discountAmount,
    tax_amount: toNumber(item.taxAmount ?? item.tax, 0),
    line_total: getLineTotal(item),
    batch_id: firstText(item.batchId, item.batch_id),
    batch_sku: firstText(item.batchSku, item.batch_sku),
    batch_expiry_date: firstText(item.batchExpiryDate, item.expiryDate),
    rubro: firstText(item.rubro, item.categoryName, item.category),
    metadata: compactObject({
      parentId: item.parentId || null,
      lineId: item.lineId || null,
      cartLineId: item.cartLineId || null,
      batchesUsed: item.batchesUsed || null,
      ...(hasInventoryCostTotal ? { inventoryCostTotal: item.inventoryCostTotal, costCapturedAtSale: item.costCapturedAtSale === true } : {}),
      stockDeducted: item.stockDeducted ?? null,
      requiresPrescription: item.requiresPrescription || false,
      inventoryReservation: item.inventoryReservation || null,
      discount: discountMetadata,
      discountReason: discountMetadata?.reason || item.discountReason || item.discount_reason || null,
      snapshotOnly: true
    })
  });
};

const buildShadowMetadata = (sale = {}, options = {}) => compactObject({
  origin: 'local_device',
  originDeviceRef: sale.cloudShadowOriginDeviceRef || null,
  sourceMode: 'shadow',
  effectsStatus: 'local_applied',
  orderType: sale.orderType || options.orderType || null,
  source: options.source || options.reason || sale.source || sale.metadata?.source || null,
  reason: options.reason || null,
  splitGroupId: options.splitGroupId || sale.splitGroupId || null,
  splitParentId: options.splitParentId || sale.splitParentId || null,
  splitLabel: options.splitLabel || sale.splitLabel || null,
  splitChildIds: sale.splitChildIds || options.splitChildIds || null,
  prescriptionDetails: sale.prescriptionDetails || null,
  dueDate: sale.dueDate || null,
  discount: sale.saleDiscount || sale.discountMetadata || null,
  discountTotal: toNumber(sale.discountTotal ?? sale.discount_total ?? sale.discount, 0),
  postEffectsCompleted: sale.postEffectsCompleted ?? null,
  postEffectsFailed: options.postEffectsFailed || false,
  postEffectsError: options.postEffectsError || null,
  paymentSummary: options.paymentSummary || null,
  syncedFrom: 'salesCloudShadowService',
  snapshotOnly: true
});

const buildSyntheticPayment = (sale = {}, options = {}) => {
  const method = normalizePaymentMethod(sale.paymentMethod);
  const total = toNumber(sale.total, 0);
  const amountPaid = toNumber(sale.abono ?? sale.amountPaid, method === 'fiado' ? 0 : total);
  const balanceDue = toNumber(sale.saldoPendiente ?? sale.balanceDue, 0);

  return compactObject({
    id: `${sale.id}:payment:main`,
    method,
    amount: method === 'fiado' ? amountPaid : Math.max(amountPaid, total - balanceDue),
    received_amount: toNumber(sale.receivedAmount, amountPaid || null),
    change_amount: toNumber(sale.changeAmount, 0),
    reference: firstText(sale.paymentReference, sale.reference),
    cash_session_id: firstText(sale.cash_session_id, sale.cashSessionId),
    cash_station_id: firstText(sale.cash_station_id, sale.cashStationId),
    cash_movement_id: firstText(sale.cash_movement_id, sale.cashMovementId),
    customer_ledger_id: firstText(sale.customer_ledger_id, sale.customerLedgerId),
    metadata: compactObject({
      source: options.reason || 'synthetic_from_local_sale',
      splitGroupId: options.splitGroupId || sale.splitGroupId || null,
      splitParentId: options.splitParentId || sale.splitParentId || null,
      splitLabel: options.splitLabel || sale.splitLabel || null,
      snapshotOnly: true
    })
  });
};

const mapPayment = (payment = {}, sale = {}, index = 0) => compactObject({
  id: firstText(payment.id) || `${sale.id}:payment:${index + 1}`,
  method: normalizePaymentMethod(payment.method || payment.paymentMethod || payment.payment_method || sale.paymentMethod),
  amount: toNumber(payment.amount ?? payment.total, 0),
  received_amount: payment.receivedAmount === undefined && payment.received_amount === undefined
    ? null
    : toNumber(payment.receivedAmount ?? payment.received_amount, 0),
  change_amount: payment.changeAmount === undefined && payment.change_amount === undefined
    ? null
    : toNumber(payment.changeAmount ?? payment.change_amount, 0),
  reference: firstText(payment.reference, payment.ref),
  cash_session_id: firstText(payment.cash_session_id, payment.cashSessionId, sale.cash_session_id, sale.cashSessionId),
  cash_station_id: firstText(payment.cash_station_id, payment.cashStationId, sale.cash_station_id, sale.cashStationId),
  cash_movement_id: firstText(payment.cash_movement_id, payment.cashMovementId),
  customer_ledger_id: firstText(payment.customer_ledger_id, payment.customerLedgerId),
  metadata: compactObject({
    ...(payment.metadata || {}),
    snapshotOnly: true
  })
});

const extractPayments = (sale = {}, options = {}) => {
  const explicitPayments = getExplicitSalePaymentRows(sale);
  if (explicitPayments !== null) {
    return explicitPayments.map((payment, index) => mapPayment(payment, sale, index));
  }

  return [buildSyntheticPayment(sale, options)].filter((payment) => toNumber(payment.amount, 0) >= 0);
};

export const localSaleToCloudShadowPayload = (localSale = {}, options = {}) => {
  const now = new Date().toISOString();
  const soldAt = toIsoString(localSale.timestamp || localSale.soldAt || localSale.sold_at, now);
  const total = toNumber(localSale.total, 0);
  const amountPaid = toNumber(localSale.abono ?? localSale.amountPaid, localSale.paymentMethod === 'fiado' ? 0 : total);
  const balanceDue = toNumber(localSale.saldoPendiente ?? localSale.balanceDue, 0);
  const discountTotal = toNumber(localSale.discountTotal ?? localSale.discount_total ?? localSale.discount, 0);
  const traceability = getSaleTraceability(localSale);

  const sale = compactObject({
    id: localSale.id,
    local_sale_id: localSale.id,
    folio: firstText(localSale.folio),
    local_folio: firstText(localSale.folio),
    sales_channel: traceability.salesChannel,
    ecommerce_order_id: traceability.ecommerceOrderId,
    ecommerce_order_code: traceability.ecommerceOrderCode,
    timestamp: soldAt,
    sold_at: soldAt,
    status: localSale.status || 'closed',
    fulfillment_status: localSale.fulfillmentStatus || localSale.fulfillment_status || null,
    payment_method: localSale.paymentMethod || localSale.payment_method || null,
    payment_status: balanceDue > 0 ? 'partial' : 'paid',
    customer_id: firstText(localSale.customerId, localSale.customer_id),
    customer_name: firstText(localSale.customerName, localSale.customer?.name, localSale.customerSnapshot?.name),
    customer_phone: firstText(localSale.customerPhone, localSale.customer?.phone, localSale.customerSnapshot?.phone),
    subtotal: toNumber(localSale.subtotal, total + discountTotal),
    discount_total: discountTotal,
    tax_total: toNumber(localSale.taxTotal ?? localSale.tax_total, 0),
    total,
    amount_paid: amountPaid,
    change_amount: toNumber(localSale.changeAmount ?? localSale.change_amount, 0),
    balance_due: balanceDue,
    currency: localSale.currency || 'MXN',
    cash_session_id: firstText(localSale.cash_session_id, localSale.cashSessionId),
    cash_station_id: firstText(localSale.cash_station_id, localSale.cashStationId),
    cash_movement_id: firstText(localSale.cash_movement_id, localSale.cashMovementId),
    origin_actor_key: firstText(localSale.cashOriginActorKey, localSale.originActorKey),
    origin_actor_generation: localSale.cashOriginActorGeneration ?? localSale.originActorGeneration ?? null,
    customer_ledger_id: firstText(localSale.customer_ledger_id, localSale.customerLedgerId),
    metadata: buildShadowMetadata(localSale, options)
  });

  const items = (Array.isArray(localSale.items) ? localSale.items : []).map(mapItem);
  const payments = extractPayments(localSale, options);
  const idempotencyKey = localSale.cloudShadowIdempotencyKey
    || `sales.shadow_upsert:${localSale.id}:${options.deviceId || 'device'}`;

  return {
    sale,
    items,
    payments,
    idempotencyKey
  };
};

export const cloudSaleCreditBalancePatch = (sale = {}) => {
  const hasLiveBalance = Object.hasOwn(sale, 'current_balance_due');
  return {
    originalBalanceDue: sale.original_balance_due ?? sale.balance_due,
    assignedPaymentsTotal: (sale.assigned_payments_total === null || sale.assigned_payments_total === undefined) ? null : String(sale.assigned_payments_total),
    creditAllocationStatus: sale.credit_allocation_status || 'unavailable',
    saldoPendiente: hasLiveBalance
      ? ((sale.current_balance_due === null || sale.current_balance_due === undefined) ? null : String(sale.current_balance_due))
      : String(sale.balance_due ?? 0)
  };
};

export const cloudSaleToLocalSyncPatch = (cloudSale = {}, response = {}) => ({
  cloudSaleId: cloudSale.id || cloudSale.local_sale_id || response.sale?.id || null,
  cloudSalesSyncStatus: 'synced',
  cloudSalesLastSyncAt: new Date().toISOString(),
  cloudSalesSyncError: null,
  cloudServerVersion: Number(cloudSale.server_version || response.server_version || 0) || null,
  sourceMode: cloudSale.source_mode || 'shadow',
  effectsStatus: cloudSale.effects_status || 'local_applied',
  paymentMethod: cloudSale.payment_method || undefined,
  paymentStatus: cloudSale.payment_status || undefined,
  folio: cloudSale.cloud_folio || cloudSale.folio || undefined,
  posFolio: cloudSale.pos_folio || cloudSale.posFolio || cloudSale.operational_folio || cloudSale.operationalFolio || undefined,
  cloudFolio: cloudSale.cloud_folio || undefined,
  salesChannel: cloudSale.sales_channel || cloudSale.salesChannel || undefined,
  ecommerceOrderId: cloudSale.ecommerce_order_id || cloudSale.ecommerceOrderId
    || cloudSale.metadata?.ecommerceOrderId || cloudSale.metadata?.ecommerce_order_id || undefined,
  ecommerceOrderCode: cloudSale.ecommerce_order_code || cloudSale.ecommerceOrderCode
    || cloudSale.metadata?.ecommerceOrderCode || cloudSale.metadata?.ecommerce_order_code || undefined,
  abono: cloudSale.amount_paid === undefined ? undefined : String(cloudSale.amount_paid),
  ...cloudSaleCreditBalancePatch(cloudSale),
  discountTotal: cloudSale.discount_total === undefined ? undefined : String(cloudSale.discount_total),
  subtotal: cloudSale.subtotal === undefined ? undefined : String(cloudSale.subtotal),
  cashSessionId: cloudSale.cash_session_id || response.cash_session?.id || undefined,
  cashMovementId: cloudSale.cash_movement_id || response.cash_movement?.id || undefined,
  cashEffectStatus: cloudSale.cash_effect_status || undefined,
  inventoryEffectStatus: cloudSale.inventory_effect_status || undefined,
  creditEffectStatus: cloudSale.credit_effect_status || undefined,
  customerLedgerId: cloudSale.customer_ledger_id || response.ledger_charge?.id || undefined,
  creditLedgerChargeId: cloudSale.credit_ledger_charge_id || response.ledger_charge?.id || undefined,
  creditLedgerPaymentId: cloudSale.credit_ledger_payment_id || response.ledger_payment?.id || undefined,
  creditCustomerDebtBefore: cloudSale.credit_customer_debt_before ?? undefined,
  creditCustomerDebtAfter: cloudSale.credit_customer_debt_after ?? undefined
});

export default {
  localSaleToCloudShadowPayload,
  cloudSaleToLocalSyncPatch
};
