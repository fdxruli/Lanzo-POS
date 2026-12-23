import { orderTotals } from '../sales/orderTotals';
import { Money } from '../../utils/moneyMath';
import { getCartProductId } from '../../utils/cartLineIdentity';
import { isCatalogRecordReadyForCloud } from '../products/productConstants';

const text = (value) => {
  if (value === undefined || value === null) return null;
  const valueText = String(value).trim();
  return valueText || null;
};

const firstText = (...values) => values.map(text).find(Boolean) || null;

const cents = (value) => Money.toCents(Money.init(value ?? 0));

const idsFromPolicy = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : null);

const sourceLineId = (item = {}) => {
  const explicit = firstText(
    item.lineId, item.cartLineId, item.localLineId, item.local_line_id,
    item.sourceLineId, item.source_line_id,
    item.metadata?.lineId, item.metadata?.cartLineId, item.metadata?.localLineId,
    item.metadata?.local_line_id, item.metadata?.sourceLineId, item.metadata?.source_line_id
  );
  if (explicit) return explicit;
  const itemId = firstText(item.id);
  const productId = firstText(item.productId, item.parentId, item.id);
  return itemId && itemId !== productId ? itemId : null;
};

const cloudSaleItemId = (saleId, item, index) => {
  const explicitLineId = sourceLineId(item);
  const productId = firstText(item.productId, item.parentId, item.id);
  const ordinal = index + 1;
  const identity = explicitLineId || productId;
  if (!saleId) return identity ? `${identity}:${ordinal}` : null;
  const lineIdentity = explicitLineId ? encodeURIComponent(explicitLineId) : `index-${ordinal}`;
  return `${saleId}:item:${lineIdentity}:${ordinal}`;
};

const evidenceFailure = (code) => ({ status: 'unknown', reasonCode: code });

const verifiedRecord = (record) => isCatalogRecordReadyForCloud(record)
  && !record.pendingOperationId && record.projectionStatus !== 'partial'
  && !record.deletionPending && !record.deletedAt && !record.deleted_at;

const positiveCost = value => value !== undefined && value !== null && value !== ''
  && Number.isFinite(Number(value)) && Number(value) > 0;

// Only the authorized tenant's independently read, synchronized catalog is
// evidence. Cart snapshots and nested product fields are not catalog reads.
export const readLoyaltyCartCatalogEvidence = async ({ order, readProduct, readBatch, assertCurrent }) => {
  const items = Array.isArray(order?.items) ? order.items.filter(item => Number(item.quantity) > 0) : [];
  const productIds = [...new Set(items.map(item => firstText(getCartProductId(item))).filter(Boolean))];
  const batchIds = [...new Set(items.map(item => firstText(item.batchId, item.batch_id)).filter(Boolean))];
  assertCurrent();
  const products = await Promise.all(productIds.map(async id => [id, await readProduct(id)]));
  assertCurrent();
  const batches = await Promise.all(batchIds.map(async id => [id, await readBatch(id)]));
  assertCurrent();
  return { products: new Map(products), batches: new Map(batches) };
};

const classifyLine = (item, policy, catalogEvidence) => {
  const productId = firstText(getCartProductId(item));
  const product = catalogEvidence?.products?.get(productId);
  if (!productId || !verifiedRecord(product) || firstText(product.id) !== productId) {
    return evidenceFailure('product_unverified');
  }
  const categoryId = firstText(item.categoryId, item.category_id);
  const catalogCategoryId = firstText(product.categoryId, product.category_id);
  // The outgoing line category and the synchronized catalog category must agree.
  // A confirmed missing/mismatched category is excluded, not an unknown read.
  if (!categoryId || !catalogCategoryId || categoryId !== catalogCategoryId) {
    return { status: 'excluded', reasonCode: 'category_unverified' };
  }

  const prescriptionFlag = product.requiresPrescription ?? product.requires_prescription;
  const prescriptionType = firstText(product.prescriptionType, product.prescription_type)?.toLowerCase();
  if (prescriptionFlag === true || ['antibiotic', 'controlled', 'prescription'].includes(prescriptionType)
      || item.requiresPrescription === true || item.requires_prescription === true) {
    return { status: 'excluded', reasonCode: 'prescription_restricted' };
  }
  if (prescriptionFlag !== false || prescriptionType !== 'otc') {
    return evidenceFailure('prescription_class_unverified');
  }

  const excludedProducts = idsFromPolicy(policy.excluded_product_ids);
  const excludedCategories = idsFromPolicy(policy.excluded_category_ids);
  const excludedLaboratories = idsFromPolicy(policy.excluded_laboratory_ids);
  if (!excludedProducts || !excludedCategories || !excludedLaboratories) {
    return evidenceFailure('policy_unverified');
  }
  if (excludedProducts.includes(productId)) return { status: 'excluded', reasonCode: 'product_excluded' };
  if (excludedCategories.includes(categoryId)) return { status: 'excluded', reasonCode: 'category_excluded' };

  const catalogLaboratoryId = firstText(product.laboratoryId, product.laboratory_id);
  const laboratorySnapshot = firstText(item.laboratoryIdSnapshot, item.laboratory_id_snapshot);
  if (excludedLaboratories.length > 0 && !catalogLaboratoryId && !laboratorySnapshot) {
    return evidenceFailure('laboratory_unverified');
  }
  if ([catalogLaboratoryId, laboratorySnapshot].some(id => id && excludedLaboratories.includes(id))) {
    return { status: 'excluded', reasonCode: 'laboratory_excluded' };
  }

  // Do not turn a cart cost into proof of the cost of a different lot.
  const batchId = firstText(item.batchId, item.batch_id);
  if (product.batchManagement?.enabled === true || batchId) {
    const batch = catalogEvidence?.batches?.get(batchId);
    if (!verifiedRecord(batch) || firstText(batch.productId, batch.product_id) !== productId
        || batch.isActive !== true || !positiveCost(batch.cost)
        || batch.costSource === 'far_cost_unknown'
        || batch.metadata?.farCostAuthorityV1?.state === 'unknown') {
      return evidenceFailure('historical_cost_unverified');
    }
  } else if (!positiveCost(product.cost)) {
    return evidenceFailure('historical_cost_unverified');
  }
  if (!positiveCost(item.cost ?? item.unitCost)) {
    return evidenceFailure('historical_cost_unverified');
  }
  return { status: 'eligible', reasonCode: null };
};

const lineMessage = (reasonCode) => ({
  product_unverified: 'No se pudo acreditar el producto del carrito para el monedero.',
  category_unverified: 'Hay un artículo sin categoría acreditada. El monedero queda deshabilitado; puedes conservar efectivo, tarjeta o transferencia.',
  prescription_restricted: 'Los productos sujetos a receta no cuentan para el canje.',
  prescription_class_unverified: 'No se pudo acreditar la clasificación OTC de un artículo. El monedero queda deshabilitado; los demás medios de pago siguen disponibles.',
  product_excluded: 'Todos los artículos elegibles están excluidos por la política vigente.',
  category_excluded: 'Todos los artículos elegibles están en categorías excluidas por la política vigente.',
  laboratory_excluded: 'Todos los artículos elegibles pertenecen a laboratorios excluidos por la política vigente.',
  laboratory_unverified: 'No se pudo acreditar el laboratorio de un artículo para aplicar la política vigente. El monedero queda deshabilitado; los demás medios siguen disponibles.',
  historical_cost_unverified: 'Hay un artículo sin evidencia de costo positivo. El monedero queda deshabilitado; los demás medios de pago siguen disponibles.',
  policy_unverified: 'No se pudo leer completa la política vigente del monedero. Efectivo, tarjeta y transferencia siguen disponibles.'
}[reasonCode] || 'No hay líneas elegibles para canje según la política vigente. Puedes usar efectivo, tarjeta o transferencia.');

const summaryFailure = (summary) => {
  if (summary?.success !== true) return 'No se pudo validar el monedero. Efectivo, tarjeta y transferencia siguen disponibles.';
  const status = String(summary.program_status || '').toLowerCase();
  if (summary.available !== true || !['active', 'suspended'].includes(status)) {
    return status === 'closed'
      ? 'El programa está cerrado; usa efectivo, tarjeta o transferencia.'
      : 'El programa del monedero no está disponible para canje; usa efectivo, tarjeta o transferencia.';
  }
  if (summary.can_redeem !== true) {
    const balance = Money.init(summary.spendable_balance || 0);
    const minimum = Money.init(summary.minimum_available_balance || 0);
    if (minimum.gt(0) && balance.lt(minimum)) {
      return `El saldo es menor al mínimo de canje (${Money.toExactString(minimum)} MXN). Los demás medios de pago siguen disponibles.`;
    }
    return 'El canje está deshabilitado por la política vigente. Los demás medios de pago siguen disponibles.';
  }
  return null;
};

export const getLoyaltyCartFingerprint = (order = null) => {
  if (!order || typeof order !== 'object') return null;
  const items = Array.isArray(order.items) ? order.items : [];
  return JSON.stringify({
    id: order.id || null,
    total: order.total ?? null,
    subtotal: order.subtotal ?? null,
    grossSubtotal: order.grossSubtotal ?? order.gross_subtotal ?? null,
    subtotalAfterLineDiscounts: order.subtotalAfterLineDiscounts ?? order.subtotal_after_line_discounts ?? null,
    lineDiscountTotal: order.lineDiscountTotal ?? order.line_discount_total ?? null,
    discountTotal: order.discountTotal ?? order.discount_total ?? null,
    saleDiscount: order.saleDiscount || null,
    customerId: order.customerId ?? order.customer_id ?? null,
    origin: order.origin ?? null,
    ecommerceOrderId: order.ecommerceOrderId ?? order.ecommerce_order_id ?? null,
    layawayId: order.layawayId ?? order.layaway_id ?? order.metadata?.layawayId ?? order.metadata?.layaway_id ?? null,
    directPartialInventoryAuthorization: order.directPartialInventoryAuthorization
      ?? order.direct_partial_inventory_authorization ?? null,
    tableData: order.tableData ?? null,
    orderType: order.orderType ?? null,
    items: items.map((item = {}) => ({
      id: item.id ?? null,
      productId: item.productId ?? item.product_id ?? item.parentId ?? null,
      lineId: sourceLineId(item),
      batchId: item.batchId ?? item.batch_id ?? null,
      batchesUsed: item.batchesUsed ?? item.batches_used ?? null,
      automaticPharmacyBatch: item.automaticPharmacyBatch ?? null,
      splitBasePrice: item.splitBasePrice ?? item.split_base_price ?? null,
      splitRoundingAdjustment: item.splitRoundingAdjustment ?? item.split_rounding_adjustment ?? null,
      unitPrice: item.unitPrice ?? item.unit_price ?? null,
      categoryId: item.categoryId ?? item.category_id ?? null,
      catalogCategoryId: item.catalogCategoryId ?? item.catalog_category_id ?? null,
      requiresPrescription: item.requiresPrescription ?? item.requires_prescription ?? null,
      prescriptionType: item.prescriptionType ?? item.prescription_type ?? null,
      laboratoryId: item.laboratoryIdSnapshot ?? item.laboratory_id_snapshot ?? item.laboratoryId ?? item.laboratory_id ?? null,
      cost: item.cost ?? item.unitCost ?? item.unit_cost ?? null,
      price: item.price ?? item.unitPrice ?? item.unit_price ?? null,
      quantity: item.quantity ?? null,
      lineSubtotal: item.lineSubtotal ?? item.line_subtotal ?? item.subtotal ?? null,
      lineTotal: item.lineTotal ?? item.line_total ?? null,
      discountAmount: item.discountAmount ?? item.discount_amount ?? item.discount?.amount ?? null,
      discount: item.discount || null,
      nestedProduct: item.product && typeof item.product === 'object' ? {
        id: item.product.id ?? item.product.productId ?? item.product.product_id ?? null,
        categoryId: item.product.categoryId ?? item.product.category_id ?? null,
        deletedAt: item.product.deletedAt ?? item.product.deleted_at ?? null,
        requiresPrescription: item.product.requiresPrescription ?? item.product.requires_prescription ?? null,
        prescriptionType: item.product.prescriptionType ?? item.product.prescription_type ?? null,
        laboratoryId: item.product.laboratoryId ?? item.product.laboratory_id ?? null
      } : null
    }))
  });
};

/** Mirrors private.pos_loyalty_sale_lines_v1 for the current cart snapshot. */
export const calculateLoyaltyWalletEligibility = ({ order = null, summary = null, catalogEvidence = null } = {}) => {
  const unavailableMessage = summaryFailure(summary);
  if (unavailableMessage) return { allowed: false, maximumCents: 0, eligibleSubtotalCents: 0, message: unavailableMessage };

  const policy = summary?.policy;
  const policyVersion = Number(summary?.policy_version);
  const maximumPercent = Number(policy?.maximum_redemption_percent);
  if (!policy || !Number.isInteger(policyVersion) || policyVersion < 1
      || typeof policy.redemption_enabled !== 'boolean'
      || !Number.isFinite(maximumPercent) || maximumPercent < 0 || maximumPercent > 100
      || !Array.isArray(policy.excluded_product_ids)
      || !Array.isArray(policy.excluded_category_ids)
      || !Array.isArray(policy.excluded_laboratory_ids)) {
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents: 0, reasonCode: 'policy_unverified',
      message: lineMessage('policy_unverified')
    };
  }
  if (policy.redemption_enabled !== true) {
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents: 0, reasonCode: 'redemption_disabled',
      message: 'El canje está deshabilitado por la política vigente. Los demás medios de pago siguen disponibles.'
    };
  }
  if (!order || !Array.isArray(order.items) || order.items.length === 0) {
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents: 0, reasonCode: 'cart_unverified',
      message: 'No se pudo validar el carrito para el monedero. Efectivo, tarjeta y transferencia siguen disponibles.'
    };
  }

  const totals = orderTotals(order);
  const positiveItems = totals.items.filter((item) => Number(item.quantity) > 0);
  const lineDiscountCents = positiveItems.reduce((sum, item) => sum + Math.max(0, cents(item.discountAmount ?? item.discount_amount ?? item.discount?.amount ?? 0)), 0);
  const totalDiscountCents = Math.max(0, cents(totals.discountTotal));
  const globalDiscountCents = Math.max(totalDiscountCents - lineDiscountCents, 0);
  const basis = totals.items.map((item, index) => ({ item, index }))
    .filter(({ item }) => Number(item.quantity) > 0)
    .map(({ item, index }) => ({
      item,
      index,
      id: cloudSaleItemId(order.id, item, index),
      lineCents: Math.max(0, cents(item.lineTotal ?? item.line_total ?? 0))
    }));
  const basisCents = basis.reduce((sum, line) => sum + line.lineCents, 0);
  const discountCents = Math.min(globalDiscountCents, basisCents);
  const discountRows = basis.map((line) => ({
    ...line,
    discountFloor: basisCents > 0 ? Math.floor(discountCents * line.lineCents / basisCents) : 0,
    discountRemainder: basisCents > 0 ? (discountCents * line.lineCents) % basisCents : 0
  }));
  const centsLeft = discountCents - discountRows.reduce((sum, line) => sum + line.discountFloor, 0);
  const ranked = [...discountRows].sort((left, right) => (
    right.discountRemainder - left.discountRemainder
    || (left.id === null ? 1 : right.id === null ? -1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  ));
  const remainderRecipient = new Set(ranked.slice(0, centsLeft).map((line) => line.index));

  const classified = discountRows.map((line) => {
    const netCents = Math.max(line.lineCents - line.discountFloor - Number(remainderRecipient.has(line.index)), 0);
    return { ...line, netCents, classification: classifyLine(line.item, policy, catalogEvidence) };
  });
  const unknownLine = classified.find((line) => line.classification.status === 'unknown');
  if (unknownLine) {
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents: 0,
      reasonCode: unknownLine.classification.reasonCode,
      message: lineMessage(unknownLine.classification.reasonCode),
      policyVersion,
      cartFingerprint: getLoyaltyCartFingerprint(order)
    };
  }

  const eligibleSubtotalCents = classified.reduce((sum, line) => (
    line.classification.status === 'eligible' ? sum + line.netCents : sum
  ), 0);
  if (eligibleSubtotalCents <= 0) {
    const firstExclusion = classified.find((line) => line.classification.status === 'excluded')?.classification.reasonCode;
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents: 0,
      reasonCode: firstExclusion || 'no_eligible_lines',
      message: lineMessage(firstExclusion || 'no_eligible_lines'),
      policyVersion,
      cartFingerprint: getLoyaltyCartFingerprint(order)
    };
  }

  const percentCapCents = Math.round(eligibleSubtotalCents * maximumPercent / 100);
  const balanceCents = Math.max(0, cents(summary.spendable_balance));
  const maximumCents = Math.max(0, Math.min(balanceCents, percentCapCents));
  if (maximumCents <= 0) {
    return {
      allowed: false, maximumCents: 0, eligibleSubtotalCents, reasonCode: 'redemption_cap_zero',
      message: 'El límite de canje calculado para este carrito es $0.00 MXN. Usa efectivo, tarjeta o transferencia.',
      policyVersion,
      cartFingerprint: getLoyaltyCartFingerprint(order)
    };
  }
  return {
    allowed: true,
    maximumCents,
    eligibleSubtotalCents,
    eligibleLineCount: classified.filter((line) => line.classification.status === 'eligible').length,
    policyVersion,
    cartFingerprint: getLoyaltyCartFingerprint(order),
    message: null
  };
};
