import { getExplicitSalePaymentRows, normalizeRestaurantSplitPaymentMethod } from '../sales/paymentMethodContract';
import { isCommercialVariantLine } from '../products/commercialVariants';

const isMissingNumber = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

const toNumber = (value, fallback = 0) => {
  if (isMissingNumber(value)) return fallback;
  const normalized = String(value).replace(/[^0-9.-]/g, '');
  if (normalized === '' || normalized === '-' || normalized === '.' || normalized === '-.') return fallback;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toNullableNumber = (value) => (isMissingNumber(value) ? null : toNumber(value, null));

const roundMoney = (value) => Math.round((toNumber(value, 0) + Number.EPSILON) * 100) / 100;
const toIsoString = (value, fallback = new Date().toISOString()) => {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
};
const compactObject = (value = {}) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
const firstValue = (...values) => values.find((value) => !isMissingNumber(value));
const firstText = (...values) => values.map((value) => String(value ?? '').trim()).find(Boolean) || null;

const getExplicitSourceLineId = (item = {}) => firstText(
    item.lineId,
    item.cartLineId,
    item.localLineId,
    item.local_line_id,
    item.sourceLineId,
    item.source_line_id,
    item.metadata?.lineId,
    item.metadata?.cartLineId,
    item.metadata?.localLineId,
    item.metadata?.local_line_id,
    item.metadata?.sourceLineId,
    item.metadata?.source_line_id
  );

const getSourceLineId = (item = {}) => {
  const explicitLineId = getExplicitSourceLineId(item);
  if (explicitLineId) return explicitLineId;

  const itemId = firstText(item.id);
  const productId = firstText(item.productId, item.parentId, item.id);
  return itemId && itemId !== productId ? itemId : null;
};

const buildCloudSaleItemId = ({ saleId, item, index }) => {
  const sourceLineId = getSourceLineId(item);
  const ordinal = index + 1;
  const saleNamespace = firstText(saleId);

  if (!saleNamespace) {
    const legacyIdentity = sourceLineId || firstText(item.productId, item.parentId, item.id);
    return legacyIdentity ? `${legacyIdentity}:${ordinal}` : null;
  }

  const lineIdentity = sourceLineId ? encodeURIComponent(sourceLineId) : `index-${ordinal}`;
  return `${saleNamespace}:item:${lineIdentity}:${ordinal}`;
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
  const explicitChannel = firstText(sale.salesChannel, sale.sales_channel);
  const ecommerce = ecommerceOrderId || ecommerceOrderCode
    || [sale.origin, sale.metadata?.origin, sale.salesChannel, sale.sales_channel]
      .some(value => String(value ?? '').trim().toLowerCase() === 'ecommerce')
    || sale.metadata?.ecommerceConversionKey || sale.metadata?.ecommerce_conversion_key;
  const salesChannel = ecommerce ? 'ecommerce' : (explicitChannel || 'local');
  return { salesChannel, ecommerceOrderId, ecommerceOrderCode };
};

const getSelectedModifiers = (item = {}) => {
  const modifiers = item.selectedModifiers || item.selected_modifiers || item.metadata?.selectedModifiers || item.metadata?.selected_modifiers;
  return Array.isArray(modifiers) ? modifiers : [];
};

const getDiscountObject = (source = {}) => {
  if (source.discount && typeof source.discount === 'object' && !Array.isArray(source.discount)) return source.discount;
  if (source.saleDiscount && typeof source.saleDiscount === 'object' && !Array.isArray(source.saleDiscount)) return source.saleDiscount;
  if (source.metadata?.discount && typeof source.metadata.discount === 'object') return source.metadata.discount;
  return null;
};

const getLineDiscountAmount = (item = {}) => roundMoney(
  item.discountAmount ?? item.discount_amount ?? getDiscountObject(item)?.amount ?? (typeof item.discount === 'number' || typeof item.discount === 'string' ? item.discount : 0)
);

const getLineSubtotal = (item = {}) => {
  if (item.lineSubtotal !== undefined) return roundMoney(item.lineSubtotal);
  if (item.line_subtotal !== undefined) return roundMoney(item.line_subtotal);
  if (item.exactTotal !== undefined) return roundMoney(item.exactTotal);
  if (item.subtotal !== undefined) return roundMoney(item.subtotal);
  return roundMoney(toNumber(item.price, 0) * toNumber(item.quantity, 0));
};

const getLineTotal = (item = {}) => {
  if (item.lineTotal !== undefined) return roundMoney(item.lineTotal);
  if (item.line_total !== undefined) return roundMoney(item.line_total);
  return roundMoney(Math.max(getLineSubtotal(item) - getLineDiscountAmount(item), 0));
};

const getSaleDiscountObject = (sale = {}, paymentData = {}) => (
  getDiscountObject({ saleDiscount: paymentData.saleDiscount }) ||
  getDiscountObject({ saleDiscount: sale.saleDiscount }) ||
  getDiscountObject(paymentData) ||
  getDiscountObject(sale) ||
  null
);

const getSaleDiscountTotal = (sale = {}, paymentData = {}, items = []) => {
  const explicit = sale.discountTotal ?? sale.discount_total ?? paymentData.discountTotal ?? paymentData.discount_total;
  if (explicit !== undefined && explicit !== null && explicit !== '') return roundMoney(explicit);
  const lineDiscounts = (Array.isArray(items) ? items : []).reduce((sum, item) => sum + getLineDiscountAmount(item), 0);
  return roundMoney(lineDiscounts + toNumber(getSaleDiscountObject(sale, paymentData)?.amount, 0));
};

const hasManualBatchSelection = (item = {}) => Boolean(
  item.manualBatchSelection === true ||
  item.batchSelectionSource === 'manual' ||
  item.stockSource === 'manual_batch' ||
  item.metadata?.manualBatchSelection === true ||
  item.metadata?.batchSelectionSource === 'manual'
);

const getExplicitBatchesUsed = (item = {}, allowLocalBatches = true) => {
  const batchesUsed = item.batchesUsed || item.batches_used || item.metadata?.batchesUsed || item.metadata?.batches_used;
  if (!Array.isArray(batchesUsed) || batchesUsed.length === 0) return null;
  return allowLocalBatches || hasManualBatchSelection(item) ? batchesUsed : null;
};

const getCatalogProduct = (catalog, productId) => {
  if (!productId || !catalog) return null;
  if (typeof catalog.get === 'function') return catalog.get(productId) || null;
  if (Array.isArray(catalog)) {
    return catalog.find((product) => String(product?.id || '') === String(productId)) || null;
  }
  return catalog[productId] || null;
};

const getCatalogBatches = (catalog, productId) => {
  if (!productId || !catalog) return [];
  if (typeof catalog.get === 'function') return catalog.get(productId) || [];
  if (Array.isArray(catalog)) {
    return catalog.find((entry) => String(entry?.productId || entry?.product_id || '') === String(productId))?.batches || [];
  }
  return catalog[productId] || [];
};

export const normalizeCloudCashierPaymentMethod = (method) => {
  const raw = String(method || '').trim().toLowerCase();
  return normalizeRestaurantSplitPaymentMethod(raw) || raw || 'unknown';
};

export const isCreditLikePaymentMethod = (method) => normalizeCloudCashierPaymentMethod(method) === 'credit';

export const isCloudCashierCompatiblePayment = (paymentData = {}) => {
  const method = normalizeCloudCashierPaymentMethod(paymentData.paymentMethod || paymentData.method);
  if (method === 'credit') return false;
  if (method === 'mixed') {
    const payments = paymentData.payments || paymentData.paymentBreakdown || paymentData.paymentDetails?.payments;
    if (!Array.isArray(payments) || payments.length === 0) return false;
    const isWallet = (payment) => normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod) === 'loyalty_wallet';
    const validRows = payments.every((payment) => {
      const paymentMethod = normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod);
      return ['cash', 'card', 'transfer', 'loyalty_wallet'].includes(paymentMethod) && toNumber(payment.amount ?? payment.total, 0) > 0;
    });
    if (!validRows) return false;
    return !payments.some(isWallet) || (
      payments.length > 1 && payments.some((payment) => (
        ['cash', 'card', 'transfer'].includes(normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod))
      ))
    );
  }
  return ['cash', 'card', 'transfer'].includes(method);
};

const mapItem = (item = {}, index = 0, options = {}) => {
  const productId = firstText(item.productId, item.parentId, item.id);
  const productIdSource = firstText(item.productId, item.parentId) ? 'explicit' : 'line_identity';
  const allowLocalBatches = options.allowLocalBatches !== false;
  const catalogProduct = getCatalogProduct(options.productCatalog, productId);
  const catalogBatches = getCatalogBatches(options.batchCatalog, productId);
  const isSelectedCommercialVariant = isCommercialVariantLine(item, catalogProduct, catalogBatches);
  const explicitBatchesUsed = isSelectedCommercialVariant && !allowLocalBatches
    ? null
    : getExplicitBatchesUsed(item, allowLocalBatches);
  const explicitBatchId = isSelectedCommercialVariant
    ? firstText(item.batchId, item.batch_id)
    : (hasManualBatchSelection(item) || item.automaticPharmacyBatch === true)
    ? firstText(item.batchId, item.batch_id)
    : (allowLocalBatches ? firstText(item.batchId, item.batch_id) : null);
  const discount = getDiscountObject(item);
  const discountAmount = getLineDiscountAmount(item);
  const lineSubtotal = getLineSubtotal(item);
  const lineTotal = getLineTotal(item);
  const selectedModifiers = getSelectedModifiers(item);
  const splitBasePrice = item.splitBasePrice ?? item.split_base_price;
  const splitRoundingAdjustment = item.splitRoundingAdjustment ?? item.split_rounding_adjustment;

  return compactObject({
    id: buildCloudSaleItemId({ saleId: options.saleId, item, index }),
    product_id: productId,
    product_name: firstText(item.name, item.productName) || 'Producto',
    product_sku: firstText(item.sku, item.productSku),
    barcode: firstText(item.barcode),
    category_id: firstText(item.categoryId, item.category_id),
    category_name: firstText(item.categoryName, item.category, item.rubro),
    quantity: toNumber(item.quantity, 0),
    unit_price: toNumber(splitBasePrice ?? item.price ?? item.unitPrice, 0),
    unit_cost: toNullableNumber(firstValue(item.cost, item.unitCost)),
    discount: discount || undefined,
    discount_amount: discountAmount,
    tax_amount: toNumber(item.taxAmount ?? item.tax, 0),
    line_subtotal: lineSubtotal,
    line_total: lineTotal,
    selected_modifiers: selectedModifiers.length > 0 ? selectedModifiers : undefined,
    batch_id: explicitBatchId,
    batch_sku: explicitBatchId ? firstText(item.batchSku, item.batch_sku) : undefined,
    batch_expiry_date: explicitBatchId ? firstText(item.batchExpiryDate, item.expiryDate) : undefined,
    rubro: firstText(item.rubro, item.categoryName, item.category),
    metadata: compactObject({
      parentId: firstText(item.parentId, item.metadata?.parentId) || null,
      productIdSource,
      lineId: firstText(item.lineId, item.metadata?.lineId) || null,
      cartLineId: firstText(item.cartLineId, item.metadata?.cartLineId) || null,
      localLineId: firstText(item.localLineId, item.local_line_id, item.metadata?.localLineId, item.metadata?.local_line_id) || null,
      sourceLineId: getExplicitSourceLineId(item) ? undefined : getSourceLineId(item) || undefined,
      selectedModifiers: selectedModifiers.length > 0 ? selectedModifiers : undefined,
      batchesUsed: explicitBatchesUsed ?? undefined,
      stockDeducted: item.stockDeducted ?? null,
      requiresPrescription: item.requiresPrescription || false,
      pharmacyDispensationV1: options.includePrescription === false ? undefined : (item.pharmacyDispensationV1 || undefined),
      inventoryReservation: allowLocalBatches ? item.inventoryReservation || null : null,
      batchSelectionSource: hasManualBatchSelection(item) ? 'manual' : undefined,
      discount: discount || null,
      discountReason: discount?.reason || firstText(item.discountReason, item.discount_reason),
      discountAmount,
      lineSubtotal,
      lineTotal,
      splitBasePrice: splitBasePrice === undefined ? undefined : toNumber(splitBasePrice, 0),
      splitRoundingAdjustment: splitRoundingAdjustment === undefined ? undefined : roundMoney(splitRoundingAdjustment),
      snapshotOnly: true
    })
  });
};

const buildSyntheticPayment = (sale = {}) => {
  const method = normalizeCloudCashierPaymentMethod(sale.paymentMethod);
  const total = toNumber(sale.total, 0);
  const amountPaid = toNumber(firstValue(sale.abono, sale.amountPaid, sale.amount_paid), method === 'credit' ? 0 : total);
  const balanceDue = toNumber(firstValue(sale.saldoPendiente, sale.balanceDue, sale.balance_due), 0);
  const amount = method === 'credit' ? amountPaid : Math.max(amountPaid, total - balanceDue);
  const receivedAmount = toNumber(firstValue(sale.receivedAmount, sale.received_amount), amount);
  const changeAmount = toNumber(
    firstValue(sale.changeAmount, sale.change_amount),
    method === 'cash' ? Math.max(receivedAmount - amount, 0) : 0
  );

  return compactObject({
    id: `${sale.id}:payment:main`,
    method,
    amount,
    received_amount: receivedAmount,
    change_amount: changeAmount,
    reference: firstText(sale.paymentReference, sale.reference),
    cash_session_id: firstText(sale.cash_session_id, sale.cashSessionId),
    cash_station_id: firstText(sale.cash_station_id, sale.cashStationId),
    cash_movement_id: firstText(sale.cash_movement_id, sale.cashMovementId),
    customer_ledger_id: firstText(sale.customer_ledger_id, sale.customerLedgerId),
    metadata: compactObject({ source: 'synthetic_from_local_sale', snapshotOnly: true })
  });
};

const mapPayment = (payment = {}, sale = {}, index = 0) => {
  const method = normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod || payment.payment_method || sale.paymentMethod);
  const amount = toNumber(firstValue(payment.amount, payment.total), 0);
  const receivedAmount = toNullableNumber(firstValue(payment.receivedAmount, payment.received_amount));
  const explicitChangeAmount = toNullableNumber(firstValue(payment.changeAmount, payment.change_amount));
  const changeAmount = explicitChangeAmount ?? (
    method === 'cash' && receivedAmount !== null
      ? roundMoney(Math.max(receivedAmount - amount, 0))
      : null
  );

  return compactObject({
    id: firstText(payment.id) || `${sale.id}:payment:${index + 1}`,
    method,
    amount,
    received_amount: receivedAmount,
    change_amount: changeAmount,
    reference: firstText(payment.reference, payment.ref),
    cash_session_id: firstText(payment.cash_session_id, payment.cashSessionId, sale.cash_session_id, sale.cashSessionId),
    cash_station_id: firstText(payment.cash_station_id, payment.cashStationId, sale.cash_station_id, sale.cashStationId),
    cash_movement_id: firstText(payment.cash_movement_id, payment.cashMovementId),
    customer_ledger_id: firstText(payment.customer_ledger_id, payment.customerLedgerId),
    metadata: compactObject({ ...(payment.metadata || {}), snapshotOnly: true })
  });
};

const extractPayments = (sale = {}, options = {}) => {
  const explicitPayments = getExplicitSalePaymentRows(sale, options);
  if (explicitPayments !== null) return explicitPayments.map((payment, index) => mapPayment(payment, sale, index));
  return [buildSyntheticPayment(sale)].filter((payment) => toNumber(payment.amount, 0) >= 0);
};

const extractInitialCreditPayments = ({ sale = {}, paymentData = {}, amountPaid = 0 } = {}) => {
  if (amountPaid <= 0) return [];
  const explicitPayments = getExplicitSalePaymentRows(paymentData);
  if (explicitPayments !== null) {
    return explicitPayments.map((payment, index) => mapPayment(payment, sale, index)).filter((payment) => ['cash', 'card', 'transfer'].includes(payment.method) && toNumber(payment.amount, 0) > 0);
  }
  const method = normalizeCloudCashierPaymentMethod(paymentData.initialPaymentMethod || paymentData.abonoPaymentMethod || paymentData.creditPaymentMethod || paymentData.partialPaymentMethod || 'cash');
  if (!['cash', 'card', 'transfer'].includes(method)) return [];
  return [compactObject({
    id: `${sale.id}:payment:initial`,
    method,
    amount: amountPaid,
    received_amount: method === 'cash' ? toNumber(firstValue(paymentData.receivedAmount, paymentData.received_amount), amountPaid) : amountPaid,
    change_amount: method === 'cash' ? toNumber(firstValue(paymentData.changeAmount, paymentData.change_amount), 0) : 0,
    reference: firstText(paymentData.paymentReference, paymentData.reference),
    cash_session_id: firstText(paymentData.cashSessionId, paymentData.cash_session_id),
    metadata: compactObject({ source: 'initial_credit_payment_from_checkout', phase: 'fase6d_cloud_sales_credit_ledger' })
  })];
};

const buildSaleMetadata = ({ sale = {}, paymentData = {}, discount = null, discountTotal = 0, inventoryEnabled = false, credit = false, origin, phase }) => compactObject({
  ...(sale.metadata || {}),
  origin,
  sourceMode: 'cloud_committed',
  phase,
  cloudInventoryEffects: Boolean(inventoryEnabled),
  noCloudCreditEffects: !credit,
  cloudCreditEffects: credit ? true : undefined,
  orderType: sale.orderType || null,
  prescriptionDetails: sale.prescriptionDetails || null,
  dueDate: paymentData.dueDate || sale.dueDate || null,
  discount: discount || null,
  discountTotal,
  syncedFrom: 'salesCloudCashierService'
});

export const localSaleToCloudShadowPayload = (localSale = {}, options = {}) => {
  const now = new Date().toISOString();
  const soldAt = toIsoString(localSale.timestamp || localSale.soldAt || localSale.sold_at, now);
  const total = toNumber(localSale.total, 0);
  const amountPaid = toNumber(localSale.abono ?? localSale.amountPaid, localSale.paymentMethod === 'fiado' ? 0 : total);
  const balanceDue = toNumber(localSale.saldoPendiente ?? localSale.balanceDue, 0);
  const discount = getSaleDiscountObject(localSale);
  const discountTotal = getSaleDiscountTotal(localSale, {}, localSale.items);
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
    subtotal: toNumber(localSale.subtotal, total),
    discount_total: discountTotal,
    tax_total: toNumber(localSale.taxTotal ?? localSale.tax_total, 0),
    total,
    amount_paid: amountPaid,
    change_amount: toNumber(localSale.changeAmount ?? localSale.change_amount, 0),
    balance_due: balanceDue,
    currency: localSale.currency || 'MXN',
    cash_session_id: firstText(localSale.cash_session_id, localSale.cashSessionId),
    cash_movement_id: firstText(localSale.cash_movement_id, localSale.cashMovementId),
    customer_ledger_id: firstText(localSale.customer_ledger_id, localSale.customerLedgerId),
    metadata: compactObject({ ...(localSale.metadata || {}), origin: 'local_device', sourceMode: 'shadow', effectsStatus: 'local_applied', orderType: localSale.orderType || null, splitGroupId: localSale.splitGroupId || null, splitParentId: localSale.splitParentId || null, splitChildIds: localSale.splitChildIds || null, prescriptionDetails: localSale.prescriptionDetails || null, dueDate: localSale.dueDate || null, discount: discount || null, discountTotal, postEffectsCompleted: localSale.postEffectsCompleted ?? null, postEffectsFailed: options.postEffectsFailed || false, syncedFrom: 'salesCloudShadowService', snapshotOnly: true })
  });

  return {
    sale,
    items: (Array.isArray(localSale.items) ? localSale.items : []).map((item, index) => mapItem(item, index, { includePrescription: false })),
    payments: extractPayments(localSale).filter((payment) => payment.method !== 'loyalty_wallet'),
    idempotencyKey: `sales.shadow_upsert:${localSale.id}:${options.deviceId || 'device'}`
  };
};

export const mapLocalCheckoutToCloudSale = ({ sale = {}, processedItems = [], paymentData = {}, total, inventoryEnabled = false, productCatalog = [], batchCatalog = null } = {}) => {
  const now = new Date().toISOString();
  const soldAt = toIsoString(sale.timestamp || sale.soldAt || sale.sold_at, now);
  const saleTotal = roundMoney(total ?? sale.total);
  const paymentMethod = normalizeCloudCashierPaymentMethod(paymentData.paymentMethod || sale.paymentMethod || 'cash');
  const requestedAmountPaid = toNumber(
    firstValue(paymentData.amountPaid, paymentData.amount_paid, sale.abono, sale.amountPaid, sale.amount_paid),
    saleTotal
  );
  const receivedAmount = toNumber(
    firstValue(paymentData.receivedAmount, paymentData.received_amount, sale.receivedAmount, sale.received_amount),
    requestedAmountPaid
  );
  const discount = getSaleDiscountObject(sale, paymentData);
  const discountTotal = getSaleDiscountTotal(sale, paymentData, processedItems);
  const traceability = getSaleTraceability(sale);

  const itemMapOptions = {
    allowLocalBatches: !inventoryEnabled,
    saleId: sale.id,
    productCatalog,
    batchCatalog
  };
  const payments = extractPayments({
    ...sale,
    ...paymentData,
    id: sale.id,
    paymentMethod,
    total: saleTotal,
    amountPaid: saleTotal,
    abono: saleTotal,
    saldoPendiente: 0,
    receivedAmount
  }, { allowLoyaltyWallet: true })
    .filter((payment) => ['cash', 'card', 'transfer', 'loyalty_wallet'].includes(payment.method) && toNumber(payment.amount, 0) > 0);
  const paymentChangeTotal = roundMoney(
    payments.reduce((sum, payment) => sum + toNumber(payment.change_amount, 0), 0)
  );
  const changeAmount = toNumber(
    firstValue(paymentData.changeAmount, paymentData.change_amount, sale.changeAmount, sale.change_amount),
    paymentChangeTotal
  );

  const cloudSale = compactObject({
    id: sale.id,
    local_sale_id: sale.id,
    local_folio: firstText(sale.folio),
    sales_channel: traceability.salesChannel,
    ecommerce_order_id: traceability.ecommerceOrderId,
    ecommerce_order_code: traceability.ecommerceOrderCode,
    timestamp: soldAt,
    sold_at: soldAt,
    status: sale.status || 'closed',
    fulfillment_status: sale.fulfillmentStatus || sale.fulfillment_status || null,
    payment_method: paymentMethod,
    payment_status: 'paid',
    customer_id: firstText(sale.customerId, paymentData.customerId, sale.customer_id),
    customer_name: firstText(sale.customerName, sale.customer?.name, sale.customerSnapshot?.name),
    customer_phone: firstText(sale.customerPhone, sale.customer?.phone, sale.customerSnapshot?.phone),
    subtotal: toNumber(sale.subtotal, saleTotal),
    discount_total: discountTotal,
    tax_total: toNumber(sale.taxTotal ?? sale.tax_total, 0),
    total: saleTotal,
    amount_paid: saleTotal,
    change_amount: changeAmount,
    balance_due: 0,
    currency: sale.currency || 'MXN',
    cash_session_id: firstText(paymentData.cashSessionId, paymentData.cash_session_id, sale.cashSessionId, sale.cash_session_id),
    cash_station_id: firstText(paymentData.cashStationId, paymentData.cash_station_id, sale.cashStationId, sale.cash_station_id),
    origin_actor_key: firstText(sale.cashOriginActorKey, sale.originActorKey, paymentData.originActorKey),
    origin_actor_generation: sale.cashOriginActorGeneration ?? sale.originActorGeneration ?? paymentData.originActorGeneration ?? null,
    metadata: buildSaleMetadata({ sale, paymentData, discount, discountTotal, inventoryEnabled, origin: 'cloud_checkout', phase: inventoryEnabled ? 'fase6c_cloud_sales_inventory' : 'fase6b_cloud_cashier_sales' })
  });

  return { sale: cloudSale, items: (Array.isArray(processedItems) ? processedItems : []).map((item, index) => mapItem(item, index, itemMapOptions)), payments, idempotencyKey: inventoryEnabled ? `sales.cloud_commit.inventory:${sale.id}` : `sales.cloud_commit:${sale.id}` };
};

export const mapLocalCreditCheckoutToCloudSale = ({ sale = {}, processedItems = [], paymentData = {}, total, inventoryEnabled = false, productCatalog = [], batchCatalog = null } = {}) => {
  const now = new Date().toISOString();
  const soldAt = toIsoString(sale.timestamp || sale.soldAt || sale.sold_at, now);
  const saleTotal = roundMoney(total ?? sale.total);
  const amountPaid = Math.max(toNumber(paymentData.amountPaid ?? sale.abono ?? sale.amountPaid, 0), 0);
  const balanceDue = Math.max(toNumber(paymentData.saldoPendiente ?? sale.saldoPendiente ?? sale.balanceDue, saleTotal - amountPaid), 0);
  const customerId = firstText(paymentData.customerId, sale.customerId, sale.customer_id);
  const discount = getSaleDiscountObject(sale, paymentData);
  const discountTotal = getSaleDiscountTotal(sale, paymentData, processedItems);
  const traceability = getSaleTraceability(sale);

  const cloudSale = compactObject({
    id: sale.id,
    local_sale_id: sale.id,
    local_folio: firstText(sale.folio),
    sales_channel: traceability.salesChannel,
    ecommerce_order_id: traceability.ecommerceOrderId,
    ecommerce_order_code: traceability.ecommerceOrderCode,
    timestamp: soldAt,
    sold_at: soldAt,
    status: sale.status || 'closed',
    fulfillment_status: sale.fulfillmentStatus || sale.fulfillment_status || null,
    payment_method: amountPaid > 0 ? 'mixed_credit' : 'credit',
    payment_status: amountPaid > 0 ? 'partial' : 'credit_pending',
    customer_id: customerId,
    customer_name: firstText(sale.customerName, sale.customer?.name, sale.customerSnapshot?.name),
    customer_phone: firstText(sale.customerPhone, sale.customer?.phone, sale.customerSnapshot?.phone),
    subtotal: toNumber(sale.subtotal, saleTotal),
    discount_total: discountTotal,
    tax_total: toNumber(sale.taxTotal ?? sale.tax_total, 0),
    total: saleTotal,
    amount_paid: amountPaid,
    change_amount: toNumber(paymentData.changeAmount ?? sale.changeAmount ?? sale.change_amount, 0),
    balance_due: balanceDue,
    currency: sale.currency || 'MXN',
    cash_session_id: firstText(paymentData.cashSessionId, paymentData.cash_session_id, sale.cashSessionId, sale.cash_session_id),
    cash_station_id: firstText(paymentData.cashStationId, paymentData.cash_station_id, sale.cashStationId, sale.cash_station_id),
    origin_actor_key: firstText(sale.cashOriginActorKey, sale.originActorKey, paymentData.originActorKey),
    origin_actor_generation: sale.cashOriginActorGeneration ?? sale.originActorGeneration ?? paymentData.originActorGeneration ?? null,
    metadata: buildSaleMetadata({ sale, paymentData, discount, discountTotal, inventoryEnabled, credit: true, origin: 'cloud_credit_checkout', phase: 'fase6d_cloud_sales_credit_ledger' })
  });

  return { sale: cloudSale, items: (Array.isArray(processedItems) ? processedItems : []).map((item, index) => mapItem(item, index, {
    allowLocalBatches: !inventoryEnabled,
    saleId: sale.id,
    productCatalog,
    batchCatalog
  })), payments: extractInitialCreditPayments({ sale, paymentData, amountPaid }), customerId, idempotencyKey: `sales.cloud_credit:${sale.id}` };
};

export default {
  isCloudCashierCompatiblePayment,
  isCreditLikePaymentMethod,
  localSaleToCloudShadowPayload,
  mapLocalCheckoutToCloudSale,
  mapLocalCreditCheckoutToCloudSale,
  normalizeCloudCashierPaymentMethod
};
