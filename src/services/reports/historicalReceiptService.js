import { actorRuntimeController } from '../auth/actorRuntimeController';
import {
  buildSalesHistoryContextKey,
  getSalesFinalHistoryScope
} from '../auth/salesPermissionPolicy';
import { useAppStore } from '../../store/useAppStore';
import { getLicenseKeyFromDetails } from '../sync/syncConstants';
import { salesRepository } from '../db/sales';
import { db, STORES } from '../db/dexie';
import { reportsRepository } from './reportsRepository';
import { Money } from '../../utils/moneyMath';
import { formatBusinessInstant } from '../../utils/businessTime';
import { normalizeMoney, getPaymentMethodDisplayLabel } from '../customerMessaging/normalizers';
import { normalizeRestaurantSplitPaymentMethod } from '../sales/paymentMethodContract';
import {
  getSaleEcommerceOrderCode,
  getSaleOperationalFolio,
  isEcommerceSale
} from '../sales/saleReference';
import { readCancellationFinancialEvidence, summarizeCancellationDisposition } from '../sales/cancellationEvidence';

const EMPTY_ARRAY = Object.freeze([]);
const RECEIPT_TITLES = Object.freeze({
  available: 'Comprobante informativo de venta',
  partial: 'Comprobante informativo parcial',
  unavailable: 'Comprobante no disponible',
  not_authorized: 'Consulta no autorizada',
  error: 'No se pudo consultar el comprobante'
});

const hasValue = (value) => value !== undefined && value !== null
  && !(typeof value === 'string' && value.trim() === '');

const FINANCIAL_EVIDENCE_KEYS = new Set([
  'totalKnown', 'initialPaidKnown', 'initialCreditKnown', 'receivedAmountKnown', 'changeAmountKnown',
  'subtotalKnown', 'discountKnown', 'taxKnown', 'loyaltyEarnedAmountKnown'
]);
const ITEM_FINANCIAL_EVIDENCE_KEYS = new Set([
  'quantityKnown', 'unitPriceKnown', 'lineSubtotalKnown', 'lineTotalKnown', 'discountKnown', 'taxKnown'
]);
const isEmptyString = (value) => typeof value === 'string' && value.trim() === '';

const firstEvidence = (row = {}, keys = [], evidenceKey = null, allowEmptyFinancialString = false) => {
  const evidence = row?.historicalReceiptEvidence;
  if (evidence && evidenceKey && evidence[evidenceKey] === false) {
    if (FINANCIAL_EVIDENCE_KEYS.has(evidenceKey) || allowEmptyFinancialString) {
      const emptyField = keys.find((key) => Object.hasOwn(row, key) && isEmptyString(row[key]));
      if (emptyField) return { known: true, value: '', field: emptyField };
    }
    return { known: false, value: null, field: null };
  }
  const original = evidenceKey ? evidence?.historicalReceiptRawValues?.[evidenceKey] : null;
  if (original && Object.hasOwn(original, 'value')) {
    return { known: true, value: original.value, field: original.field };
  }
  for (const key of keys) {
    if (hasValue(row?.[key])) return { known: true, value: row[key], field: key };
    if ((FINANCIAL_EVIDENCE_KEYS.has(evidenceKey) || allowEmptyFinancialString)
      && Object.hasOwn(row, key) && isEmptyString(row[key])) {
      return { known: true, value: '', field: key };
    }
  }
  return { known: false, value: null, field: null };
};

const normalizeExactMoney = (value, { allowNegative = false } = {}) => {
  const normalized = normalizeMoney(value);
  if (!normalized.ok) return null;
  if (!allowNegative && normalized.amount.lt(0)) return null;
  return { exact: normalized.exact, amount: normalized.amount };
};

const hasConflictingMoneyAliases = (record = {}, keys = []) => {
  const values = keys.filter((key) => Object.hasOwn(record, key)
    && record[key] !== null && record[key] !== undefined).map((key) => {
    const value = record[key] && typeof record[key] === 'object' && !Array.isArray(record[key])
      ? record[key].amount
      : record[key];
    return normalizeExactMoney(value);
  });
  return values.length > 1 && (values.some((value) => !value)
    || values.slice(1).some((value) => !value.amount.eq(values[0].amount)));
};

const hasConflictingPaymentMethodAliases = (payment = {}) => {
  const methods = ['method', 'paymentMethod', 'payment_method']
    .filter((key) => hasValue(payment[key]))
    .map((key) => normalizePaymentMethod(payment[key]).key);
  return methods.length > 1 && (methods.some((method) => !method) || new Set(methods).size > 1);
};

const financialDiagnosticCode = (reason) => {
  if (/partida|subtotal comercial|descuento asignado|descuentos de partidas/i.test(String(reason || ''))) {
    return 'RECEIPT_LINE_FINANCIAL_CONFLICT';
  }
  if (/pago|medio|recibido|cambio|cr[eé]dito|importe aplicado|total comercial/i.test(String(reason || ''))) {
    return 'RECEIPT_PAYMENT_FINANCIAL_CONFLICT';
  }
  return 'RECEIPT_FINANCIAL_CONFLICT';
};

const groupInteger = (value) => value.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export const formatHistoricalMoney = (exact, currency = null) => {
  const normalized = normalizeExactMoney(exact, { allowNegative: true });
  if (!normalized) return null;
  const raw = normalized.exact;
  const negative = raw.startsWith('-');
  const absolute = negative ? raw.slice(1) : raw;
  const [whole, fraction = ''] = absolute.split('.');
  const decimal = fraction.padEnd(2, '0');
  const symbol = currency === 'MXN' ? '$' : (currency ? `${currency} ` : '');
  return `${negative ? '-' : ''}${symbol}${groupInteger(whole)}.${decimal}`;
};

const normalizeCurrency = (value) => {
  if (!hasValue(value)) return null;
  const currency = String(value).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : null;
};

const isValidTimeZone = (value) => {
  if (!hasValue(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: String(value) });
    return true;
  } catch {
    return false;
  }
};

const isDurableInstant = (value) => {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return false;
  return Number.isFinite(Date.parse(value));
};

const formatSaleInstant = (value, businessTimezone) => {
  const iso = value instanceof Date ? value.toISOString() : String(value).trim();
  const timezone = isValidTimeZone(businessTimezone) ? String(businessTimezone) : 'UTC';
  try {
    return {
      iso,
      timezone,
      display: formatBusinessInstant(iso, timezone, {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
      }) || iso
    };
  } catch {
    return { iso, timezone: 'UTC', display: iso };
  }
};

const rawIdentityValues = (sale = {}) => [
  sale.id,
  sale.saleId,
  sale.sale_id,
  sale.cloudSaleId,
  sale.cloud_sale_id,
  sale.localSaleId,
  sale.local_sale_id,
  sale.metadata?.saleId,
  sale.metadata?.sale_id
].filter(hasValue).map((value) => String(value).trim().toLowerCase());

const UUID_REFERENCE_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TECHNICAL_REFERENCE_PATTERN = /^(?:sal|sale|payment|customer|note|layaway|ledger|ldg|uuid|op|operation|receipt|transaction|idempotency|split)[_:-]/i;

export const isHistoricalCommercialReference = (value, sale = {}) => {
  if (!hasValue(value)) return false;
  const reference = String(value).trim();
  if (!reference || reference.length > 80 || Array.from(reference).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return false;
  if (UUID_REFERENCE_PATTERN.test(reference) || TECHNICAL_REFERENCE_PATTERN.test(reference)) return false;
  if (rawIdentityValues(sale).includes(reference.toLowerCase())) return false;
  return /[\p{L}\p{N}]/u.test(reference);
};

const getReferenceEvidence = (sale = {}, sourceMode) => {
  const evidence = sale.historicalReceiptEvidence || {};
  const operational = firstEvidence(sale,
    ['posFolio', 'pos_folio', 'operationalFolio', 'operational_folio'], 'operationalFolioKnown');
  const financial = firstEvidence(sale,
    ['cloudFolio', 'cloud_folio', 'localFolio', 'local_folio', 'folio'], 'financialFolioKnown');
  const ecommerceEvidence = firstEvidence(sale,
    ['ecommerceOrderCode', 'ecommerce_order_code'], 'ecommerceOrderCodeKnown');
  const ecommerceOrderCode = ecommerceEvidence.known
    ? ecommerceEvidence.value
    : getSaleEcommerceOrderCode(sale);
  const candidates = [];
  const add = (kind, label, candidate, field) => {
    if (!isHistoricalCommercialReference(candidate, sale)) return;
    if (!candidates.some((existing) => existing.value.toLowerCase() === String(candidate).trim().toLowerCase())) {
      candidates.push({ kind, label, value: String(candidate).trim(), source: field });
    }
  };

  const operationalValue = operational.known ? operational.value : getSaleOperationalFolio(sale);
  add('operational', 'Folio operativo POS', operationalValue, operational.field || 'sale.pos_folio');
  add('financial', 'Folio financiero', financial.value, financial.field || 'sale.folio');
  if (isEcommerceSale(sale) || hasValue(ecommerceOrderCode)) {
    add('ecommerce_order', 'Referencia del pedido ecommerce', ecommerceOrderCode, 'sale.ecommerce_order_code');
  }

  const primary = candidates.find((entry) => entry.kind === 'operational')
    || candidates.find((entry) => entry.kind === 'financial')
    || candidates.find((entry) => entry.kind === 'ecommerce_order')
    || null;
  return {
    primary,
    entries: candidates,
    evidence: {
      operationalFolioKnown: evidence.operationalFolioKnown === true || operational.known,
      financialFolioKnown: evidence.financialFolioKnown === true || financial.known,
      ecommerceOrderCodeKnown: evidence.ecommerceOrderCodeKnown === true || ecommerceEvidence.known
    },
    sourceMode
  };
};

const getItemField = (item = {}, keys = [], evidenceKey) => {
  const evidence = item.historicalReceiptEvidence;
  if (evidence && evidenceKey && evidence[evidenceKey] === false) {
    if (ITEM_FINANCIAL_EVIDENCE_KEYS.has(evidenceKey)) {
      const emptyField = keys.find((key) => Object.hasOwn(item, key) && isEmptyString(item[key]));
      if (emptyField) return { known: true, value: '', field: emptyField };
    }
    return { known: false, value: null, field: null };
  }
  const original = evidenceKey ? evidence?.historicalReceiptRawValues?.[evidenceKey] : null;
  if (original && Object.hasOwn(original, 'value')) {
    return { known: true, value: original.value, field: original.field };
  }
  for (const key of keys) {
    if (hasValue(item?.[key])) return { known: true, value: item[key], field: key };
    if (ITEM_FINANCIAL_EVIDENCE_KEYS.has(evidenceKey) && Object.hasOwn(item, key) && isEmptyString(item[key])) {
      return { known: true, value: '', field: key };
    }
  }
  return { known: false, value: null, field: null };
};

const safeModifierLabels = (item = {}) => {
  const raw = Array.isArray(item.modifiers) ? item.modifiers
    : (Array.isArray(item.modifierSnapshots) ? item.modifierSnapshots
      : (Array.isArray(item.modifier_snapshots) ? item.modifier_snapshots : []));
  return raw.map((modifier) => {
    if (typeof modifier === 'string') return modifier.trim();
    const label = modifier?.displayName ?? modifier?.display_name ?? modifier?.label ?? modifier?.name ?? null;
    if (!hasValue(label)) return null;
    const normalized = String(label).trim();
    return /(?:receta|prescrip|alerg|diagn[oó]stic|\bnota\b)/i.test(normalized) ? null : normalized;
  }).filter(Boolean);
};

const normalizeSaleItem = (item = {}, index = 0) => {
  const name = getItemField(item, ['name', 'product_name', 'productName', 'description'], 'nameKnown');
  const quantity = getItemField(item, ['quantity', 'qty'], 'quantityKnown');
  const unitPrice = getItemField(item,
    ['appliedUnitPrice', 'applied_unit_price', 'unitPrice', 'unit_price', 'price', 'priceSnapshot', 'price_snapshot'], 'unitPriceKnown');
  const lineSubtotal = getItemField(item,
    ['lineSubtotal', 'line_subtotal', 'exactTotal', 'exact_total'], 'lineSubtotalKnown');
  const total = getItemField(item, ['lineTotal', 'line_total', 'total', 'subtotal'], 'lineTotalKnown');
  const discount = getItemField(item, ['discountAmount', 'discount_amount', 'discount'], 'discountKnown');
  const tax = getItemField(item, ['taxAmount', 'tax_amount', 'tax'], 'taxKnown');
  const normalizedQuantity = quantity.known ? normalizeExactMoney(quantity.value) : null;
  const normalizedUnitPrice = unitPrice.known ? normalizeExactMoney(unitPrice.value) : null;
  const normalizedLineSubtotal = lineSubtotal.known ? normalizeExactMoney(lineSubtotal.value) : null;
  const normalizedTotal = total.known ? normalizeExactMoney(total.value) : null;
  const discountValue = discount.value && typeof discount.value === 'object' && !Array.isArray(discount.value)
    ? discount.value.amount
    : discount.value;
  const normalizedDiscount = discount.known ? normalizeExactMoney(discountValue) : null;
  const normalizedTax = tax.known ? normalizeExactMoney(tax.value) : null;
  const unit = getItemField(item,
    ['unitSnapshot', 'unit_snapshot', 'unitLabel', 'unit_label', 'unit', 'unitName', 'unit_name'], 'unitKnown');
  const variant = getItemField(item, [
    'variantName', 'variant_name', 'selectedVariantName', 'selected_variant_name', 'variantSnapshot', 'variant_snapshot'
  ], 'variantKnown');
  const modifiersEvidence = getItemField(item, ['modifiers', 'modifierSnapshots', 'modifier_snapshots'], 'modifiersKnown');
  const modifiers = safeModifierLabels(item);
  const fieldErrors = [];

  if (quantity.known && (!normalizedQuantity || normalizedQuantity.amount.lte(0))) fieldErrors.push('cantidad');
  if (unitPrice.known && !normalizedUnitPrice) fieldErrors.push('precio unitario');
  if (lineSubtotal.known && !normalizedLineSubtotal) fieldErrors.push('subtotal de partida');
  if (total.known && !normalizedTotal) fieldErrors.push('importe de partida');
  if (discount.known && !normalizedDiscount) fieldErrors.push('descuento');
  if (tax.known && !normalizedTax) fieldErrors.push('impuesto');
  if (hasConflictingMoneyAliases(item, ['quantity', 'qty'])) fieldErrors.push('aliases de cantidad');
  if (hasConflictingMoneyAliases(item, ['lineTotal', 'line_total', 'total'])) fieldErrors.push('aliases de importe de partida');
  if (hasConflictingMoneyAliases(item, ['lineSubtotal', 'line_subtotal', 'exactTotal', 'exact_total'])) {
    fieldErrors.push('aliases de subtotal de partida');
  }
  if (hasConflictingMoneyAliases(item, ['discountAmount', 'discount_amount', 'discount'])) fieldErrors.push('aliases de descuento');
  if (hasConflictingMoneyAliases(item, ['taxAmount', 'tax_amount', 'tax'])) fieldErrors.push('aliases de impuesto');
  if (normalizedQuantity && normalizedUnitPrice) {
    const adjustment = item.splitRoundingAdjustment ?? item.split_rounding_adjustment;
    const rounding = normalizeExactMoney(hasValue(adjustment) ? adjustment : 0, { allowNegative: true });
    if (!rounding) {
      fieldErrors.push('ajuste de redondeo');
    } else {
      // Local may store the adjusted price, while Cloud projects the split base price.
      const gross = Money.multiply(normalizedQuantity.amount, normalizedUnitPrice.amount).round(2);
      const matches = (expected, stored) => Money.toCents(expected) === Money.toCents(stored)
        || Money.toCents(expected.plus(rounding.amount)) === Money.toCents(stored);
      if (normalizedLineSubtotal && !matches(gross, normalizedLineSubtotal.amount)) {
        fieldErrors.push('cantidad, precio aplicado y subtotal de partida');
      }
      if (!lineSubtotal.known && normalizedTotal && normalizedDiscount
        && !matches(gross.minus(normalizedDiscount.amount).round(2), normalizedTotal.amount)) {
        fieldErrors.push('cantidad, precio aplicado, descuento e importe de partida');
      }
    }
  }

  return {
    key: `line-${index + 1}`,
    name: name.known ? String(name.value).trim() : null,
    quantity: normalizedQuantity?.exact ?? null,
    unit: unit.known && typeof unit.value === 'string' ? unit.value.trim() : null,
    variant: variant.known && typeof variant.value === 'string' ? variant.value.trim() : null,
    modifiers,
    unitPrice: normalizedUnitPrice?.exact ?? null,
    lineSubtotal: normalizedLineSubtotal?.exact ?? null,
    total: normalizedTotal?.exact ?? null,
    discount: normalizedDiscount?.exact ?? null,
    tax: normalizedTax?.exact ?? null,
    known: {
      name: name.known,
      quantity: quantity.known,
      unitPrice: unitPrice.known,
      lineSubtotal: lineSubtotal.known,
      total: total.known,
      discount: discount.known,
      tax: tax.known
    },
    provenance: {
      name: name.field,
      quantity: quantity.field,
      unit: unit.field,
      variant: variant.field,
      unitPrice: unitPrice.field,
      lineSubtotal: lineSubtotal.field,
      total: total.field,
      discount: discount.field,
      tax: tax.field,
      modifiers: modifiersEvidence.field
    },
    fieldErrors
  };
};

const normalizePaymentMethod = (value) => {
  const key = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key === 'loyalty_wallet' || key === 'monedero') return { key: 'loyalty_wallet', label: 'Monedero aplicado' };
  const canonical = normalizeRestaurantSplitPaymentMethod(value);
  if (!canonical) return { key: '', label: 'No especificado' };
  return { key: canonical, label: getPaymentMethodDisplayLabel(value, value) };
};

const normalizeSalePayments = (sale = {}) => {
  const nestedPayments = sale.paymentDetails?.payments || sale.payment_details?.payments;
  const paymentEvidence = firstEvidence(sale,
    ['payments', 'sale_payments', 'paymentBreakdown', 'payment_breakdown'], 'paymentsKnown');
  const resolvedPaymentEvidence = !paymentEvidence.known && Array.isArray(nestedPayments)
    ? { known: true, value: nestedPayments, field: 'paymentDetails.payments' }
    : paymentEvidence;
  if (!resolvedPaymentEvidence.known || !Array.isArray(resolvedPaymentEvidence.value)) {
    return { known: false, field: resolvedPaymentEvidence.field, entries: [], error: null, appliedTotal: null };
  }

  const entries = [];
  let appliedTotal = Money.init(0);
  let nonCreditAppliedTotal = Money.init(0);
  for (const [index, payment] of resolvedPaymentEvidence.value.entries()) {
    const methodEvidence = firstEvidence(payment, ['method', 'paymentMethod', 'payment_method']);
    const method = normalizePaymentMethod(methodEvidence.value);
    const amountEvidence = firstEvidence(payment, ['amount', 'total'], null, true);
    const amount = amountEvidence.known ? normalizeExactMoney(amountEvidence.value) : null;
    if (hasConflictingMoneyAliases(payment, ['amount', 'total'])) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'Los alias del importe aplicado contienen valores contradictorios o inválidos.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (hasConflictingMoneyAliases(payment, ['receivedAmount', 'received_amount'])
      || hasConflictingMoneyAliases(payment, ['changeAmount', 'change_amount'])) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'Los alias del recibido o cambio contienen valores contradictorios o inválidos.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (hasConflictingPaymentMethodAliases(payment)) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'Los alias del método de pago contienen valores contradictorios o inválidos.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (!method.key || method.key === 'mixed' || method.label === 'No especificado' || !amount) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'Hay un medio de pago sin método o importe histórico válido.', appliedTotal: null, nonCreditAppliedTotal: null };
    }

    const receivedEvidence = firstEvidence(payment, ['receivedAmount', 'received_amount'], null, true);
    const changeEvidence = firstEvidence(payment, ['changeAmount', 'change_amount'], null, true);
    const received = receivedEvidence.known ? normalizeExactMoney(receivedEvidence.value) : null;
    const change = changeEvidence.known ? normalizeExactMoney(changeEvidence.value) : null;
    if ((receivedEvidence.known && !received) || (changeEvidence.known && !change)) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'El recibido o cambio contiene un valor histórico inválido.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (method.key === 'cash' && received && received.amount.lt(amount.amount)) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'El efectivo recibido es menor que el importe aplicado.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (method.key === 'cash' && received && change && !received.amount.minus(change.amount).eq(amount.amount)) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'Recibido, cambio e importe aplicado no concilian en el registro original.', appliedTotal: null, nonCreditAppliedTotal: null };
    }
    if (method.key !== 'cash' && ((received && !received.amount.eq(amount.amount)) || (change && !change.amount.eq(0)))) {
      return { known: true, field: resolvedPaymentEvidence.field, entries: [], error: 'El recibido o cambio no concilia con el medio de pago registrado.', appliedTotal: null, nonCreditAppliedTotal: null };
    }

    appliedTotal = appliedTotal.plus(amount.amount);
    if (method.key !== 'credit') nonCreditAppliedTotal = nonCreditAppliedTotal.plus(amount.amount);
    entries.push({
      key: `payment-${index + 1}`,
      method: method.label,
      methodKey: method.key,
      amount: amount.exact,
      receivedAmount: received?.exact ?? null,
      changeAmount: change?.exact ?? null,
      provenance: {
        method: methodEvidence.field,
        amount: amountEvidence.field,
        receivedAmount: receivedEvidence.field,
        changeAmount: changeEvidence.field
      }
    });
  }

  return {
    known: true,
    field: resolvedPaymentEvidence.field,
    entries,
    error: null,
    appliedTotal: Money.toExactString(appliedTotal),
    nonCreditAppliedTotal: Money.toExactString(nonCreditAppliedTotal)
  };
};

const normalizeFinancialEvidence = (evidence) => {
  if (!evidence?.known) return null;
  const value = evidence.value && typeof evidence.value === 'object' && !Array.isArray(evidence.value)
    ? evidence.value.amount
    : evidence.value;
  return normalizeExactMoney(value);
};

const sumExactMoney = (values) => values.reduce(
  (sum, value) => sum.plus(Money.init(value)),
  Money.init(0)
);

const readLineDiscountSnapshot = (sale = {}) => {
  const candidates = [
    ['lineDiscountTotal', sale.lineDiscountTotal],
    ['line_discount_total', sale.line_discount_total],
    ['metadata.lineDiscountTotal', sale.metadata?.lineDiscountTotal],
    ['metadata.line_discount_total', sale.metadata?.line_discount_total]
  ];
  const selected = candidates.find(([, value]) => hasValue(value));
  return selected
    ? { known: true, value: selected[1], field: selected[0] }
    : { known: false, value: null, field: null };
};

const validateSaleFinancialConsistency = ({
  sale = {},
  items = [],
  subtotalEvidence,
  discountEvidence,
  taxEvidence,
  totalEvidence
} = {}) => {
  let error = null;
  const warnings = [];
  const subtotal = normalizeFinancialEvidence(subtotalEvidence);
  const discount = normalizeFinancialEvidence(discountEvidence);
  const tax = normalizeFinancialEvidence(taxEvidence);
  const total = normalizeFinancialEvidence(totalEvidence);
  const lineDiscountEvidence = readLineDiscountSnapshot(sale);
  const lineDiscount = normalizeFinancialEvidence(lineDiscountEvidence);
  const lineItemsComplete = items.length > 0 && items.every((item) => item.total !== null && item.fieldErrors.length === 0);
  const itemDiscountsComplete = lineItemsComplete && items.every((item) => item.known.discount && item.discount !== null);
  const itemDiscountTotal = itemDiscountsComplete
    ? sumExactMoney(items.map((item) => item.discount))
    : null;

  if (lineDiscountEvidence.known && !lineDiscount) {
    error ||= 'El descuento asignado a partidas contiene un importe histórico inválido.';
  }
  if (lineDiscount && discount && lineDiscount.amount.gt(discount.amount)) {
    error ||= 'El descuento de partidas supera el descuento total registrado.';
  }
  if (itemDiscountTotal && lineDiscount && !itemDiscountTotal.eq(lineDiscount.amount)) {
    error ||= 'Los descuentos de partidas contradicen el total de descuentos asignado a partidas.';
  }

  if (items.length && subtotal) {
    let lineGrossTotal = null;
    if (items.every((item) => item.lineSubtotal !== null && item.fieldErrors.length === 0)) {
      lineGrossTotal = sumExactMoney(items.map((item) => item.lineSubtotal));
      for (const item of items) {
        if (item.total === null || !item.known.discount || item.discount === null) continue;
        const expectedLineTotal = Money.init(item.lineSubtotal).minus(item.discount).round(2);
        if (Money.toCents(expectedLineTotal) !== Money.toCents(item.total)) {
          error ||= 'El subtotal, descuento e importe de una partida no concilian en el registro original.';
        }
      }
      if (discount?.amount.eq(0) && items.some((item) => (
        item.total !== null && (!item.known.discount || item.discount === null)
        && Money.toCents(item.lineSubtotal) !== Money.toCents(item.total)
      ))) {
        error ||= 'El subtotal e importe de una partida no concilian con el descuento total explícito de cero.';
      }
    } else if (lineItemsComplete && itemDiscountTotal) {
      lineGrossTotal = sumExactMoney(items.map((item) => Money.init(item.total).plus(item.discount)));
    } else if (lineItemsComplete && lineDiscount && lineDiscount.amount.eq(0)) {
      lineGrossTotal = sumExactMoney(items.map((item) => item.total));
    } else if (lineItemsComplete && discount?.amount.eq(0)) {
      lineGrossTotal = sumExactMoney(items.map((item) => item.total));
    }
    if (lineGrossTotal && Money.toCents(lineGrossTotal) !== Money.toCents(subtotal.amount)) {
      error ||= 'El subtotal comercial no concilia con las partidas históricas completas.';
    }
  }

  const ecommerce = isEcommerceSale(sale);
  if (ecommerce) {
    const acceptedSubtotal = normalizeExactMoney(sale.metadata?.ecommerceAcceptedSubtotal);
    const acceptedDiscount = normalizeExactMoney(sale.metadata?.ecommerceAcceptedDiscountTotal);
    const deliveryFee = normalizeExactMoney(sale.metadata?.ecommerceAcceptedDeliveryFee);
    const acceptedTax = normalizeExactMoney(sale.metadata?.ecommerceAcceptedTaxTotal);
    if (acceptedSubtotal && acceptedDiscount && deliveryFee && acceptedTax && total) {
      const expectedTotal = acceptedSubtotal.amount.minus(acceptedDiscount.amount)
        .plus(deliveryFee.amount).plus(acceptedTax.amount);
      if (subtotal && Money.toCents(acceptedSubtotal.amount) !== Money.toCents(subtotal.amount)) {
        error ||= 'El subtotal ecommerce aceptado contradice el snapshot de la venta.';
      }
      if (discount && Money.toCents(acceptedDiscount.amount) !== Money.toCents(discount.amount)) {
        error ||= 'El descuento ecommerce aceptado contradice el snapshot de la venta.';
      }
      if (Money.toCents(expectedTotal) !== Money.toCents(total.amount)) {
        error ||= 'Subtotal, descuento, entrega e impuestos ecommerce no concilian con el total original.';
      }
    } else if (sale.metadata?.origin === 'ecommerce') {
      warnings.push('El snapshot ecommerce no incluye todos los componentes históricos necesarios para validar subtotal, descuento, entrega e impuestos.');
    }
  } else if (subtotal && discount && total) {
    if (tax?.amount.gt(0)) {
      warnings.push('El registro incluye impuestos, pero no acredita si se agregaron al total o ya están incluidos; no se recalculó el total.');
    } else {
      const expectedTotal = subtotal.amount.minus(discount.amount);
      if (Money.toCents(expectedTotal) !== Money.toCents(total.amount)) {
        error ||= 'Subtotal y descuento no concilian con el total comercial original.';
      }
    }
  }

  return { error, warnings };
};

const normalizeSaleStatus = (sale = {}) => {
  const evidence = firstEvidence(sale, ['status', 'sale_status'], 'statusKnown');
  if (!evidence.known) return { known: false, code: null, label: 'Estado no disponible', field: null };
  const code = String(evidence.value).trim().toLowerCase();
  const labels = {
    closed: 'Venta cerrada',
    completed: 'Venta completada',
    cancelled: 'Venta cancelada',
    canceled: 'Venta cancelada',
    refunded: 'Venta devuelta',
    returned: 'Venta devuelta',
    open: 'Venta pendiente',
    pending: 'Venta pendiente',
    shadow: 'Venta de sombra',
    archived: 'Venta archivada'
  };
  return { known: true, code, label: labels[code] || `Estado: ${String(evidence.value)}`, field: evidence.field };
};

const isSplitParent = (sale = {}) => (
  sale.type === 'split_parent' || sale.saleType === 'split_parent' || sale.sale_type === 'split_parent'
  || sale.orderType === 'split_parent' || sale.order_type === 'split_parent'
  || (Array.isArray(sale.splitChildIds) && sale.splitChildIds.length > 0)
  || (Array.isArray(sale.split_child_ids) && sale.split_child_ids.length > 0)
  || Boolean(sale.splitGroupId && sale.splitSettledAt)
);

const hasReturnEvidence = (sale = {}) => (
  ['returned', 'refunded', 'partially_refunded', 'partially_returned'].includes(String(sale.returnStatus || sale.return_status || sale.refundStatus || sale.refund_status || '').toLowerCase())
  || (Array.isArray(sale.refunds) && sale.refunds.length > 0)
  || (Array.isArray(sale.returns) && sale.returns.length > 0)
  || Boolean(sale.returnedAt || sale.returned_at || sale.refundedAt || sale.refunded_at)
);

const readReversalStatus = (sale, keys) => {
  const values = keys.filter((key) => hasValue(sale?.[key]))
    .map((key) => String(sale[key]).trim().toLowerCase());
  if (!values.length) return null;
  return values.every((value) => value === values[0]) ? values[0] : 'conflicting_aliases';
};

const getLiveReversalBarrierReason = (sale = {}) => {
  const fields = [
    ['efectivo', readReversalStatus(sale, ['cashReversalStatus', 'cash_reversal_status'])],
    ['inventario', readReversalStatus(sale, ['inventoryReversalStatus', 'inventory_reversal_status'])],
    ['crédito', readReversalStatus(sale, ['creditReversalStatus', 'credit_reversal_status'])]
  ];
  const allowed = new Set(['none', 'not_required', 'not_applied']);
  const blocked = new Set(['applied', 'pending', 'pending_cloud', 'unconfirmed', 'failed', 'conflict', 'unknown']);
  const issue = fields.find(([, value]) => hasValue(value)
    && (blocked.has(String(value).toLowerCase()) || !allowed.has(String(value).toLowerCase())));
  return issue
    ? `La venta sigue vigente y el estado de reversión de ${issue[0]} ${issue[1] === 'conflicting_aliases'
      ? 'tiene aliases contradictorios' : `es «${String(issue[1])}»`}. El comprobante no se puede exportar hasta que el historial acredite la cancelación o descarte esa reversión.`
    : null;
};

const addWarning = (warnings, warning) => {
  if (warning && !warnings.includes(warning)) warnings.push(warning);
};

const fieldDisplay = (label, amount, currency) => ({
  label,
  exact: amount,
  display: formatHistoricalMoney(amount, currency)
});

const buildImageModel = (model) => {
  const rows = [
    { label: 'Estado de la venta', value: model.statusLabel },
    { label: model.reference?.primary?.label || 'Folio comercial', value: model.reference?.primary?.value || 'No disponible en el registro' },
    { label: 'Fecha de venta original', value: model.date.display },
    { label: 'Total comercial original', value: model.total.display }
  ];
  if (model.cancellation) {
    rows.push({ label: 'Estado actual', value: 'Cancelada; el contenido anterior corresponde a la operación original' });
    if (model.cancellation.cancelledAt) rows.push({ label: 'Fecha de cancelación', value: model.cancellation.cancelledAt });
    if (model.cancellation.reason) rows.push({ label: 'Motivo de cancelación registrado', value: model.cancellation.reason });
    if (model.cancellation.financialEvidence?.complete) {
      rows.push({ label: 'Devolución financiera registrada', value: formatHistoricalMoney(model.cancellation.financialEvidence.refundTotal.toString(), model.currency) });
      rows.push({ label: 'Devolución en efectivo registrada', value: formatHistoricalMoney(model.cancellation.financialEvidence.cashRefundTotal.toString(), model.currency) });
    } else if (Object.values(model.cancellation.reversalStatuses || {}).some(hasValue)) {
      rows.push({ label: 'Reversión de efectivo', value: model.cancellation.reversalStatuses.cash || 'No disponible' });
      rows.push({ label: 'Reversión de crédito', value: model.cancellation.reversalStatuses.credit || 'No disponible' });
    } else rows.push({ label: 'Reversión financiera', value: 'No se pudo acreditar completamente desde este registro' });
    rows.push({ label: 'Reversión de inventario', value: model.cancellation.inventory.inventoryText });
  }
  if (model.reference.entries.length > 1) {
    model.reference.entries.slice(1).forEach((reference) => rows.push({ label: reference.label, value: reference.value }));
  }
  if (model.paymentMethods.length) {
    model.paymentMethods.forEach((payment, index) => {
      const paymentLabel = payment.methodKey === 'credit'
        ? 'Crédito originado'
        : (payment.methodKey === 'loyalty_wallet' ? payment.method : `${payment.method} aplicado`);
      rows.push({ label: `${paymentLabel}${model.paymentMethods.length > 1 ? ` ${index + 1}` : ''}`, value: formatHistoricalMoney(payment.amount, model.currency) });
      if (payment.receivedAmount !== null) rows.push({ label: 'Dinero recibido', value: formatHistoricalMoney(payment.receivedAmount, model.currency) });
      if (payment.changeAmount !== null) rows.push({ label: 'Cambio entregado', value: formatHistoricalMoney(payment.changeAmount, model.currency) });
    });
  } else {
    rows.push({ label: 'Medio de pago registrado', value: model.paymentMethodLabel || 'No disponible en el historial' });
    if (model.receivedAmount !== null) rows.push({ label: 'Dinero recibido', value: formatHistoricalMoney(model.receivedAmount, model.currency) });
    if (model.changeAmount !== null) rows.push({ label: 'Cambio entregado', value: formatHistoricalMoney(model.changeAmount, model.currency) });
  }
  model.financialFields.forEach((field) => rows.push({ label: field.label, value: field.display }));
  const sections = [];
  if (model.items.length) {
    model.items.forEach((item, index) => {
      const itemParts = [
        `${item.quantity ?? 'Cantidad no disponible'}${item.unit ? ` ${item.unit}` : ''} × ${item.name || 'Nombre de producto no disponible'}`,
        item.variant ? `Variante: ${item.variant}` : null,
        item.modifiers.length ? `Modificadores: ${item.modifiers.join(', ')}` : null,
        item.unitPrice !== null ? `Precio unitario: ${formatHistoricalMoney(item.unitPrice, model.currency)}` : null,
        item.total !== null ? `Importe de partida: ${formatHistoricalMoney(item.total, model.currency)}` : null,
        item.discount !== null ? `Descuento registrado: ${formatHistoricalMoney(item.discount, model.currency)}` : null,
        item.tax !== null ? `Impuesto registrado: ${formatHistoricalMoney(item.tax, model.currency)}` : null
      ].filter(Boolean);
      sections.push(`Partida ${index + 1}: ${itemParts.join(' · ')}`);
    });
  } else if (model.itemCount !== null) {
    sections.push(`${model.itemCount} partida(s) registradas; el detalle individual no está incluido en esta fuente.`);
  } else {
    sections.push('Detalle de partidas no disponible en la fuente histórica.');
  }
  if (model.warnings.length) {
    sections.push('Avisos de información histórica:');
    model.warnings.forEach((warning) => sections.push(`• ${warning}`));
  }
  return {
    businessName: model.businessName,
    title: model.cancellation ? 'Comprobante informativo de venta cancelada'
      : (model.state === 'partial' ? RECEIPT_TITLES.partial : RECEIPT_TITLES.available),
    rows,
    sections,
    footer: model.cancellation
      ? 'Representación informativa de la venta original, identificada como cancelada y con sus reversiones conocidas. No es factura fiscal.'
      : 'Representación informativa de la operación original. No es factura fiscal.'
  };
};

export const buildHistoricalReceiptModel = ({
  sale = {},
  sourceMode = 'local',
  stale = false,
  snapshotAt = null,
  businessName = '',
  businessTimezone = null
} = {}) => {
  const warnings = [];
  const status = normalizeSaleStatus(sale);
  const sourceModeEvidence = firstEvidence(sale, ['sourceMode', 'source_mode'], 'sourceModeKnown');
  const sourceModeValue = String(sourceModeEvidence.known ? sourceModeEvidence.value : (sale.sourceMode || sale.source_mode || '')).trim().toLowerCase();
  const isCloud = sourceMode === 'cloud_final' || sourceMode === 'cache';
  const durableId = isCloud
    ? sale.cloudSaleId || sale.cloud_sale_id || sale.id || null
    : sale.localSaleId || sale.local_sale_id || sale.id || null;
  const totalEvidence = firstEvidence(sale, ['total', 'net_total', 'net_sales_total'], 'totalKnown');
  const total = totalEvidence.known ? normalizeExactMoney(totalEvidence.value) : null;
  const soldAtEvidence = firstEvidence(sale,
    ['soldAt', 'sold_at', 'timestamp', 'createdAt', 'created_at'], 'soldAtKnown');
  const date = soldAtEvidence.known && isDurableInstant(soldAtEvidence.value)
    ? formatSaleInstant(soldAtEvidence.value, businessTimezone)
    : null;
  const businessSnapshot = firstEvidence(sale, [
    'businessNameSnapshot', 'business_name_snapshot', 'companyNameSnapshot', 'company_name_snapshot'
  ], 'businessNameSnapshotKnown');
  const effectiveBusinessName = businessSnapshot.known ? String(businessSnapshot.value).trim() : String(businessName || '').trim();
  const currencyEvidence = firstEvidence(sale, ['currency', 'currency_code'], 'currencyKnown');
  const currency = currencyEvidence.known ? normalizeCurrency(currencyEvidence.value) : null;
  const references = getReferenceEvidence(sale, sourceMode);
  const itemEvidence = firstEvidence(sale, ['items', 'sale_items'], 'itemsKnown');
  const itemsRaw = itemEvidence.known && Array.isArray(itemEvidence.value) ? itemEvidence.value : EMPTY_ARRAY;
  const items = itemsRaw.map(normalizeSaleItem);
  const countEvidence = firstEvidence(sale, ['itemsCount', 'items_count'], 'itemCountKnown');
  const itemCountMoney = countEvidence.known ? normalizeExactMoney(countEvidence.value) : null;
  const itemCount = itemCountMoney && itemCountMoney.amount.gte(0) && itemCountMoney.amount.eq(itemCountMoney.amount.round(0))
    ? Number(itemCountMoney.exact)
    : null;
  const paymentRows = normalizeSalePayments(sale);
  const paymentMethodEvidence = firstEvidence(sale, ['paymentMethod', 'payment_method'], 'paymentMethodKnown');
  const paymentMethodLabel = paymentMethodEvidence.known
    ? normalizePaymentMethod(paymentMethodEvidence.value).label
    : null;
  const paidEvidence = firstEvidence(sale,
    ['initialAmountPaid', 'initial_amount_paid', 'amountPaid', 'amount_paid', 'abono', 'paid_total'], 'initialPaidKnown');
  const paidInitially = paidEvidence.known ? normalizeExactMoney(paidEvidence.value) : null;
  const creditEvidence = firstEvidence(sale,
    ['initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'], 'initialCreditKnown');
  let initialCredit = creditEvidence.known ? normalizeExactMoney(creditEvidence.value) : null;
  const paymentMethodKey = paymentMethodEvidence.known
    ? normalizePaymentMethod(paymentMethodEvidence.value).key
    : '';
  if (!creditEvidence.known && !initialCredit && total && paidInitially && ['credit', 'mixed_credit', 'partial_credit', 'customer_credit', 'fiado', 'credito', 'crédito'].includes(paymentMethodKey)) {
    const derived = total.amount.minus(paidInitially.amount);
    if (derived.gte(0)) initialCredit = { amount: derived, exact: Money.toExactString(derived) };
  }

  const receivedEvidence = firstEvidence(sale, ['receivedAmount', 'received_amount'], 'receivedAmountKnown');
  const changeEvidence = firstEvidence(sale, ['changeAmount', 'change_amount'], 'changeAmountKnown');
  const received = receivedEvidence.known ? normalizeExactMoney(receivedEvidence.value) : null;
  const change = changeEvidence.known ? normalizeExactMoney(changeEvidence.value) : null;
  const paymentRowsIncludeCredit = paymentRows.entries.some((payment) => payment.methodKey === 'credit');
  const paymentRowsIncludeCreditWallet = paymentRows.entries.some((payment) => payment.methodKey === 'loyalty_wallet');
  let financialConflict = paymentRows.error;
  if (hasConflictingMoneyAliases(sale, [
    'initialAmountPaid', 'initial_amount_paid', 'amountPaid', 'amount_paid', 'abono', 'paid_total'
  ])) {
    financialConflict ||= 'Los alias del pago inicial contienen importes históricos contradictorios o inválidos.';
  }
  if (hasConflictingMoneyAliases(sale, ['total', 'net_total', 'net_sales_total'])) {
    financialConflict ||= 'Los alias del total comercial contienen importes históricos contradictorios o inválidos.';
  }
  if (hasConflictingMoneyAliases(sale, [
    'initialCreditAmount', 'initial_credit_amount', 'originalBalanceDue', 'original_balance_due'
  ])) {
    financialConflict ||= 'Los alias del crédito inicial contienen importes históricos contradictorios o inválidos.';
  }
  if (hasConflictingMoneyAliases(sale, ['receivedAmount', 'received_amount'])
    || hasConflictingMoneyAliases(sale, ['changeAmount', 'change_amount'])) {
    financialConflict ||= 'Los alias del recibido o cambio contienen importes históricos contradictorios o inválidos.';
  }
  if (paidEvidence.known && !paidInitially) {
    financialConflict ||= 'El pago inicial registrado contiene un importe histórico inválido.';
  }
  if (creditEvidence.known && !initialCredit) {
    financialConflict ||= 'El crédito inicial registrado contiene un importe histórico inválido.';
  }
  if (items.some((item) => item.fieldErrors.length)) {
    financialConflict ||= 'Una o más partidas contienen cantidades o importes inválidos.';
  }
  if (itemEvidence.known && countEvidence.known && itemCount !== itemsRaw.length) {
    financialConflict ||= 'El conteo de partidas contradice el detalle histórico disponible.';
  }

  if (receivedEvidence.known && !received) financialConflict ||= 'El importe recibido contiene un valor histórico inválido.';
  if (changeEvidence.known && !change) financialConflict ||= 'El cambio contiene un valor histórico inválido.';
  if (received && change && paidInitially && !received.amount.minus(change.amount).eq(paidInitially.amount)
    && !paymentRows.entries.length) {
    financialConflict ||= 'Recibido, cambio y pago inicial no concilian en el registro original.';
  }
  if (['cash', 'card', 'transfer'].includes(paymentMethodKey) && !paymentRows.entries.length && !creditEvidence.known
    && total && paidInitially && !paidInitially.amount.eq(total.amount)) {
    financialConflict ||= 'El pago inicial no concilia con el total comercial original.';
  }
  if (total && paidInitially && initialCredit
    && !paidInitially.amount.plus(initialCredit.amount).eq(total.amount)) {
    financialConflict ||= 'Pago inicial y crédito originado no concilian con el total comercial original.';
  }
  if (paymentRows.entries.length && paidInitially && paymentRows.nonCreditAppliedTotal !== null
    && !Money.init(paymentRows.nonCreditAppliedTotal).eq(paidInitially.amount)) {
    financialConflict ||= 'Los pagos aplicados contradicen el importe aplicado inicial registrado.';
  }
  if (paymentRows.entries.length) {
    const tenders = paymentRows.entries.filter((payment) => payment.methodKey !== 'credit');
    if (received && tenders.every((payment) => payment.receivedAmount !== null)
      && !sumExactMoney(tenders.map((payment) => payment.receivedAmount)).eq(received.amount)) {
      financialConflict ||= 'El recibido total contradice el recibido de los medios originales.';
    }
    if (change && tenders.every((payment) => payment.changeAmount !== null)
      && !sumExactMoney(tenders.map((payment) => payment.changeAmount)).eq(change.amount)) {
      financialConflict ||= 'El cambio total contradice el cambio de los medios originales.';
    }
  }
  if (paymentRows.entries.length && total) {
    const applied = Money.init(paymentRows.appliedTotal);
    if (paymentRowsIncludeCredit) {
      if (!applied.eq(total.amount)) financialConflict ||= 'Los medios aplicados no concilian con el total comercial original.';
      if (creditEvidence.known && initialCredit && !initialCredit.amount.eq(paymentRows.entries
        .filter((payment) => payment.methodKey === 'credit')
        .reduce((sum, payment) => sum.plus(Money.init(payment.amount)), Money.init(0)))) {
        financialConflict ||= 'El crédito inicial contradice el desglose de medios aplicado.';
      }
    } else if (initialCredit) {
      if (!applied.plus(initialCredit.amount).eq(total.amount)) financialConflict ||= 'Pago inicial y crédito originado no concilian con el total comercial.';
    } else if (paymentMethodKey && ['credit', 'mixed_credit', 'partial_credit', 'customer_credit', 'fiado', 'credito', 'crédito'].includes(paymentMethodKey)) {
      const derivedCredit = total.amount.minus(applied);
      if (derivedCredit.lt(0)) financialConflict ||= 'Los medios aplicados superan el total comercial original.';
      else initialCredit = { amount: derivedCredit, exact: Money.toExactString(derivedCredit) };
    } else if (!applied.eq(total.amount)) {
      financialConflict ||= 'Los medios aplicados no concilian con el total comercial original.';
    }
  }

  const subtotalEvidence = firstEvidence(sale, ['subtotal', 'grossSubtotal', 'gross_subtotal'], 'subtotalKnown');
  const discountEvidence = firstEvidence(sale, ['discount', 'discountTotal', 'discount_total'], 'discountKnown');
  const taxEvidence = firstEvidence(sale, ['taxTotal', 'tax_total'], 'taxKnown');
  const financialConsistency = validateSaleFinancialConsistency({
    sale,
    items,
    subtotalEvidence,
    discountEvidence,
    taxEvidence,
    totalEvidence
  });
  financialConflict ||= financialConsistency.error;
  const loyaltyRewardEvidence = firstEvidence(sale,
    ['loyaltyEarnedAmount', 'loyalty_earned_amount'], 'loyaltyEarnedAmountKnown');
  const loyaltyReward = loyaltyRewardEvidence.known ? normalizeExactMoney(loyaltyRewardEvidence.value) : null;
  const rewardStatus = sale.loyalty_reward_status;
  const conflictingAliases = hasValue(sale.loyaltyEarnedAmount) && hasValue(sale.loyalty_earned_amount)
    && normalizeExactMoney(sale.loyaltyEarnedAmount)?.exact !== normalizeExactMoney(sale.loyalty_earned_amount)?.exact;
  if (rewardStatus === 'conflict' || conflictingAliases
      || (['credited', 'reversed'].includes(rewardStatus) && !loyaltyReward?.amount.gt(0))
      || (rewardStatus === 'zero' && !loyaltyReward?.amount.eq(0))) {
    financialConflict ||= 'La evidencia histórica de la recompensa es contradictoria.';
  } else if (loyaltyRewardEvidence.known && !loyaltyReward) {
    financialConflict ||= 'La recompensa registrada contiene un importe histórico inválido.';
  }
  const financialFields = [];
  for (const [label, evidence] of [
    ['Subtotal registrado', subtotalEvidence],
    ['Descuento registrado', discountEvidence],
    ['Impuestos registrados', taxEvidence]
  ]) {
    if (!evidence.known) continue;
    const amount = normalizeFinancialEvidence(evidence);
    if (!amount) financialConflict ||= `${label} contiene un valor histórico inválido.`;
    else financialFields.push(fieldDisplay(label, amount.exact, currency));
  }
  if (paidInitially) {
    const paidLabel = ['credit', 'mixed_credit', 'partial_credit', 'customer_credit', 'fiado', 'credito', 'crédito'].includes(paymentMethodKey)
      ? 'Pago inicial aplicado'
      : 'Importe aplicado';
    financialFields.push(fieldDisplay(paidLabel, paidInitially.exact, currency));
  }
  if (initialCredit) financialFields.push(fieldDisplay('Crédito originado al vender', initialCredit.exact, currency));
  if (loyaltyReward) financialFields.push(fieldDisplay(
    rewardStatus === 'reversed' ? 'Recompensa original (revertida posteriormente)' : 'Recompensa registrada (hecho separado)',
    loyaltyReward.exact, currency
  ));

  if (!durableId || !status.known) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: !durableId ? 'La venta seleccionada no tiene una identidad durable verificable.' : 'El estado original de la venta no está acreditado.',
    warnings, model: null
  };
  if (isCloud && sale.sourceModeKnown === false) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'La fuente Cloud no acredita el origen comercial de esta fila.', warnings, model: null
  };
  if (isCloud && sourceMode === 'cloud_final' && sourceModeValue !== 'cloud_committed') return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'El registro final no corresponde a una venta Cloud confirmada.', warnings, model: null
  };
  if (sourceModeValue === 'shadow' || sourceModeValue === 'shadow_history') return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'El registro shadow no acredita una venta comercial confirmada.', warnings, model: null
  };
  if (isSplitParent(sale)) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'La cuenta separada padre no tiene autoridad comercial propia. Consulta un ticket hijo.', warnings, model: null
  };
  const canceled = ['cancelled', 'canceled'].includes(status.code);
  const liveReversalBarrier = !canceled ? getLiveReversalBarrierReason(sale) : null;
  if ((!canceled && hasReturnEvidence(sale)) || liveReversalBarrier) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: liveReversalBarrier || 'La venta tiene evidencia de devolución. La representación original requiere una autoridad de devolución que este historial no ofrece.', warnings, model: null
  };
  if (!['closed', 'completed', 'cancelled', 'canceled'].includes(status.code)) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'Solo se puede consultar una venta cerrada o una cancelación histórica.', warnings, model: null
  };
  if (['pending', 'failed', 'rejected', 'unconfirmed', 'unpaid_pending'].includes(String(sale.paymentStatus || sale.payment_status || '').toLowerCase())) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'El pago no está confirmado en la fuente seleccionada.', warnings, model: null
  };
  if (!date) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'La fecha original de venta no está acreditada con zona horaria suficiente.', warnings, model: null
  };
  if (!total) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'El total comercial original está ausente o no es un importe válido.', warnings, model: null
  };
  if (!effectiveBusinessName) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    reason: 'No hay identidad del negocio disponible para esta venta.', warnings, model: null
  };
  if (financialConflict) return {
    state: 'unavailable', canExport: false, title: RECEIPT_TITLES.unavailable,
    code: financialDiagnosticCode(financialConflict),
    reason: financialConflict, warnings, model: null
  };

  const archived = Boolean(sale.deletedAt || sale.deleted_at || sale.archivedAt || sale.archived_at
    || sale.isArchived === true || sale.isDeleted === true || sale.is_deleted === true);
  const cancellation = canceled ? summarizeCancellationDisposition(
    sale,
    Array.isArray(sale.inventoryReversalEvidenceRows) ? sale.inventoryReversalEvidenceRows : undefined
  ) : null;
  const cancellationFinancials = sale.cancellationFinancials || sale.cancellation_financials || null;
  const cancellationFinancialEvidence = canceled ? readCancellationFinancialEvidence(sale) : null;
  const cancellationFinancialEvidenceConflict = Boolean(cancellationFinancials) && !cancellationFinancialEvidence?.complete;
  const cancellationIdentityAliases = ['cancellationId', 'cancellation_id']
    .filter((key) => hasValue(sale[key])).map((key) => String(sale[key]).trim());
  const cancellationIdentityConflict = cancellationIdentityAliases.length > 1
    && cancellationIdentityAliases.some((value) => value !== cancellationIdentityAliases[0]);
  const reversalStatuses = {
    cash: readReversalStatus(sale, ['cashReversalStatus', 'cash_reversal_status']),
    inventory: readReversalStatus(sale, ['inventoryReversalStatus', 'inventory_reversal_status']),
    credit: readReversalStatus(sale, ['creditReversalStatus', 'credit_reversal_status'])
  };
  const cloudReversalsKnown = isCloud && Object.values(reversalStatuses).every((value) => hasValue(value)
    && ['applied', 'not_required', 'not_applied', 'none'].includes(String(value).toLowerCase()));
  if (cancellation?.inventoryStatus === 'applied' && !cancellation.restorationEvidence) {
    addWarning(warnings, 'Reversión de inventario aplicada en Cloud; detalle de partidas no disponible.');
  }
  if (canceled) {
    addWarning(warnings, 'Venta cancelada. El comprobante conserva la operación original y no acredita una venta vigente.');
    if (cancellationFinancialEvidence?.complete) {
      const refunds = Array.isArray(cancellationFinancials.refunds) ? cancellationFinancials.refunds : [];
      addWarning(warnings, `Reversiones financieras registradas: ${refunds.length
        ? refunds.map((refund) => `${refund.method || refund.paymentMethod || 'medio no identificado'} ${formatHistoricalMoney(refund.amount, currency)}`).join(', ')
        : 'sin reembolso registrado'}.`);
    } else if (cancellationFinancialEvidenceConflict) {
      addWarning(warnings, `El snapshot financiero de la cancelación está incompleto o contradictorio (${cancellationFinancialEvidence?.reason || 'unknown'}).`);
    } else if (cloudReversalsKnown) {
      addWarning(warnings, `Estados de reversión Cloud: efectivo ${reversalStatuses.cash}, inventario ${reversalStatuses.inventory}, crédito ${reversalStatuses.credit}.`);
    } else {
      addWarning(warnings, 'La cancelación no incluye un snapshot financiero versionado de sus reversiones.');
    }
    if (cancellation?.restored && cancellation.restorationEvidence) {
      addWarning(warnings, `Reversión de inventario: ${cancellation.inventoryText}.`);
    } else if (cancellation?.restock.length) {
      addWarning(warnings, 'La disposición indica restitución, pero no hay evidencia durable de su aplicación.');
    }
    if (cancellation?.statusContradiction) {
      addWarning(warnings, 'El estado autorizado de inventario contradice el plan o la ejecución durable; no se permite exportar este documento.');
    }
  }
  if (archived) addWarning(warnings, 'Venta archivada. Esta consulta no acredita vigencia y no permite exportar un comprobante de venta vigente.');
  if (stale) {
    const snapshotLabel = isDurableInstant(snapshotAt)
      ? new Date(snapshotAt).toISOString()
      : 'fecha de snapshot no disponible';
    addWarning(warnings, `Último registro Cloud disponible — estado no verificado (${snapshotLabel}). No se permite exportar este snapshot.`);
  }
  if (!businessSnapshot.known) addWarning(warnings, 'El nombre mostrado proviene del perfil actual del mismo negocio; no es una captura histórica de la venta.');
  if (!currency) addWarning(warnings, 'La moneda no está incluida en esta fuente histórica; el total se muestra sin símbolo ni moneda asumida.');
  if (!references.primary) addWarning(warnings, 'No hay folio comercial acreditado. Se omitió cualquier ID técnico o alias interno.');
  if (!date || !isValidTimeZone(businessTimezone)) addWarning(warnings, 'La fecha se presenta en UTC porque la zona histórica del negocio no está disponible.');
  else addWarning(warnings, `La zona ${date.timezone} proviene de la configuración actual y no de un snapshot histórico de la venta.`);
  if (!itemEvidence.known) addWarning(warnings, 'El historial no incluye las partidas originales; no se consultó el catálogo actual para reconstruirlas.');
  else if (!items.length) addWarning(warnings, 'El registro no incluye partidas detalladas. No se agregaron productos por inferencia.');
  if (items.some((item) => item.fieldErrors.length)) addWarning(warnings, 'Una o más partidas tienen cantidades o importes inválidos; no se exportan datos de línea contradictorios.');
  if (paymentRows.known && !paymentRows.entries.length) addWarning(warnings, 'La fuente no incluye un desglose de medios de pago con importes aplicados.');
  if (!paymentRows.known) addWarning(warnings, 'El desglose de medios de pago no está disponible en la fuente histórica.');
  if (paymentRows.known && paymentRows.entries.length && paymentRows.entries.some((payment) => payment.methodKey === 'cash'
    && (payment.receivedAmount === null || payment.changeAmount === null))) {
    addWarning(warnings, 'No todos los pagos en efectivo incluyen recibido y cambio históricos.');
  }
  if ((isCloud || paymentRowsIncludeCreditWallet) && !loyaltyRewardEvidence.known) {
    addWarning(warnings, 'Recompensa no disponible en esta fuente histórica');
  }
  financialConsistency.warnings.forEach((warning) => addWarning(warnings, warning));
  if (paymentMethodKey.includes('credit') || paymentMethodKey === 'fiado' || paymentMethodKey === 'credito' || paymentMethodKey === 'crédito') {
    addWarning(warnings, 'El saldo actual de crédito no se incluye; abonos posteriores no modifican este comprobante original.');
  }
  if (!subtotalEvidence.known || !discountEvidence.known || !taxEvidence.known) {
    addWarning(warnings, 'Algún subtotal, descuento o impuesto original no está incluido en la fuente histórica; no se sustituyó por cero.');
  }

  const totalField = fieldDisplay('Total comercial original', total.exact, currency);
  const state = warnings.length ? 'partial' : 'available';
  const model = {
    state,
    canExport: !stale && !canceled && !archived,
    canConsult: !archived,
    canExportCancellation: canceled && !stale && !archived && !financialConflict && !cancellationFinancialEvidenceConflict
      && !cancellationIdentityConflict && !cancellation?.statusContradiction
      && Boolean(cancellationFinancialEvidence?.complete || cloudReversalsKnown),
    cancellation: canceled ? {
      cancelledAt: sale.cancelledAt || sale.cancelled_at || null,
      cancelledBy: sale.cancelledBy || sale.cancelled_by || null,
      reason: sale.cancelReason || sale.cancel_reason || null,
      cancellationId: sale.cancellationId || sale.cancellation_id || cancellationFinancials?.cancellationId || cancellationFinancials?.cancellation_id || null,
      financial: cancellationFinancials,
      financialEvidence: cancellationFinancialEvidence,
      reversalStatuses,
      inventory: cancellation
    } : null,
    title: RECEIPT_TITLES[state],
    sourceMode,
    snapshotAt: stale ? snapshotAt : null,
    businessName: effectiveBusinessName,
    businessNameSource: businessSnapshot.known ? 'sale.business_name_snapshot' : 'current_business_profile',
    businessSnapshot: businessSnapshot.known,
    businessTimezone: date.timezone,
    status: status.code,
    statusLabel: archived ? 'Venta archivada' : status.label,
    date,
    currency,
    total: totalField,
    reference: references,
    itemCount,
    items,
    paymentMethodLabel,
    receivedAmount: received?.exact ?? null,
    changeAmount: change?.exact ?? null,
    paymentMethods: paymentRows.entries,
    financialFields,
    warnings,
    provenance: {
      identity: isCloud ? 'authorized_cloud_final_history.id' : 'authorized_local_dexie_sales.id',
      businessName: businessSnapshot.known ? 'sale.business_name_snapshot' : 'current_business_profile_same_tenant',
      sourceMode: sourceModeEvidence.field ? `sale.${sourceModeEvidence.field}` : null,
      status: status.field ? `sale.${status.field}` : null,
      soldAt: soldAtEvidence.field ? `sale.${soldAtEvidence.field}` : null,
      total: totalEvidence.field ? `sale.${totalEvidence.field}` : null,
      currency: currencyEvidence.field ? `sale.${currencyEvidence.field}` : null,
      itemCount: countEvidence.field ? `sale.${countEvidence.field}` : null,
      lines: itemEvidence.field ? `sale.${itemEvidence.field}` : null,
      lineFields: items.map((item, index) => ({ line: index + 1, ...item.provenance })),
      paymentMethod: paymentMethodEvidence.field ? `sale.${paymentMethodEvidence.field}` : null,
      payments: paymentRows.field ? `sale.${paymentRows.field}` : null,
      paymentFields: paymentRows.entries.map((payment, index) => ({ entry: index + 1, ...payment.provenance })),
      receivedAmount: receivedEvidence.field ? `sale.${receivedEvidence.field}` : null,
      changeAmount: changeEvidence.field ? `sale.${changeEvidence.field}` : null,
      subtotal: subtotalEvidence.field ? `sale.${subtotalEvidence.field}` : null,
      discount: discountEvidence.field ? `sale.${discountEvidence.field}` : null,
      tax: taxEvidence.field ? `sale.${taxEvidence.field}` : null,
      loyaltyReward: loyaltyRewardEvidence.field ? `sale.${loyaltyRewardEvidence.field}` : null,
      initialPaid: paidEvidence.field ? `sale.${paidEvidence.field}` : null,
      initialCredit: creditEvidence.field ? `sale.${creditEvidence.field}` : (initialCredit ? 'derived_from_original_total_and_initial_payment' : null)
    },
    omitted: warnings
  };
  model.imageModel = buildImageModel(model);
  return { state, canExport: model.canExport, title: model.title, reason: null, warnings, model };
};

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[character]));

export const buildHistoricalReceiptPrintHtml = (model) => {
  const display = model?.imageModel;
  if (!display || !Array.isArray(display.rows) || !Array.isArray(display.sections)) return null;
  const rows = display.rows.map((row) => (
    `<div class="row"><dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(row.value)}</dd></div>`
  )).join('');
  const sections = display.sections.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(display.title)}</title><style>
    :root{color-scheme:light}*{box-sizing:border-box}html,body{margin:0;background:#fff;color:#111827;font:14px/1.5 Arial,sans-serif}main{width:min(760px,100%);margin:0 auto;padding:28px 32px}header{border-bottom:2px solid #0f766e;padding-bottom:12px;margin-bottom:18px}h1{font-size:22px;margin:0 0 4px;color:#0f766e}h2{font-size:22px;margin:0 0 20px}dl{margin:0}.row{padding:9px 0;border-bottom:1px solid #e5e7eb}.row dt{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#475569}.row dd{margin:3px 0 0;overflow-wrap:anywhere}.details{margin-top:18px}.details p{margin:0;padding:7px 0;overflow-wrap:anywhere}.footer{margin-top:18px;padding-top:10px;border-top:1px solid #cbd5e1;color:#475569;font-size:12px}@media print{html,body{background:#fff!important;color:#111827!important}main{width:100%;padding:0}.row,.details p{break-inside:avoid;page-break-inside:avoid}header{break-after:avoid-page}}
  </style></head><body><main><header><h1>${escapeHtml(display.businessName)}</h1><p>${escapeHtml(display.title)}</p></header><h2>Comprobante informativo de venta</h2><dl>${rows}</dl><section class="details" aria-label="Detalle histórico">${sections}</section><p class="footer">${escapeHtml(display.footer)}</p></main></body></html>`;
};

const currentReceiptContext = () => {
  const app = useAppStore.getState();
  const authority = actorRuntimeController.getState();
  const licenseKey = getLicenseKeyFromDetails(app?.licenseDetails);
  const profile = app?.companyProfile || {};
  return {
    authority,
    licenseKey,
    scope: getSalesFinalHistoryScope(authority),
    contextKey: buildSalesHistoryContextKey({ licenseKey, authority }),
    businessName: profile.name || profile.business_name || profile.businessName || '',
    businessTimezone: profile.timezone || null
  };
};

const getStableId = (sale = {}, mode) => mode === 'cloud_final' || mode === 'cache'
  ? sale.cloudSaleId || sale.cloud_sale_id || sale.id || null
  : sale.localSaleId || sale.local_sale_id || sale.id || null;

const getResolvedId = (sale = {}, mode) => getStableId(sale, mode);

const isActorError = (error) => String(error?.code || error?.message || '').startsWith('ACTOR_');

const receiptEvidenceBinding = (sale = {}) => JSON.stringify({
  id: sale.id || null,
  localSaleId: sale.localSaleId || sale.local_sale_id || null,
  cloudSaleId: sale.cloudSaleId || sale.cloud_sale_id || null,
  status: sale.status || null,
  updatedAt: sale.updatedAt || sale.updated_at || null,
  serverVersion: sale.serverVersion || sale.server_version || sale.cloudServerVersion || null,
  cancellationId: sale.cancellationId || sale.cancellation_id || null,
  cancelledAt: sale.cancelledAt || sale.cancelled_at || null,
  cancellationFinancials: sale.cancellationFinancials || null,
  cancellation_financials: sale.cancellation_financials || null,
  cancellationDisposition: sale.cancellationDisposition || null,
  cancellation_disposition: sale.cancellation_disposition || null,
  inventoryReversalEventIds: sale.inventoryReversalEventIds || null,
  inventory_reversal_event_ids: sale.inventory_reversal_event_ids || null,
  inventoryDispositionExecution: sale.inventoryDispositionExecution || null,
  inventory_disposition_execution: sale.inventory_disposition_execution || null,
  cashReversalStatus: sale.cashReversalStatus || null,
  cash_reversal_status: sale.cash_reversal_status || null,
  inventoryReversalStatus: sale.inventoryReversalStatus || null,
  inventory_reversal_status: sale.inventory_reversal_status || null,
  inventoryReversalEvidenceRows: sale.inventoryReversalEvidenceRows || null,
  creditReversalStatus: sale.creditReversalStatus || null,
  credit_reversal_status: sale.credit_reversal_status || null
});

export const createHistoricalReceiptService = ({
  authority = actorRuntimeController,
  getContext = currentReceiptContext,
  localSales = salesRepository,
  cloudReports = reportsRepository,
  getInventoryEventsByIds = (ids) => db.table(STORES.INVENTORY_EVENTS).bulkGet(ids)
} = {}) => ({
  async resolve({ selectedSale, source, contextKey } = {}) {
    let actorHandle;
    let capturedContext;
    try {
      actorHandle = authority.capture('reports');
      capturedContext = getContext();
      if (!contextKey || capturedContext.contextKey !== contextKey) throw Object.assign(new Error('RECEIPT_CONTEXT_CHANGED'), { code: 'RECEIPT_CONTEXT_CHANGED' });
      actorHandle.assertCurrent('reports');
    } catch (error) {
      return {
        status: 'not_authorized',
        code: error?.code || 'REPORTS_PERMISSION_REQUIRED',
        message: 'La autoridad actual ya no permite consultar ventas.',
        model: null
      };
    }

    const mode = source?.mode || null;
    const selectedId = getStableId(selectedSale, mode);
    if (!selectedId) return {
      status: 'unavailable', code: 'SALE_IDENTITY_MISSING',
      message: 'La venta seleccionada no tiene una identidad durable.', model: null
    };

    const assertContextCurrent = () => {
      actorHandle.assertCurrent('reports');
      const current = getContext();
      if (current.contextKey !== contextKey
        || current.businessName !== capturedContext.businessName
        || current.businessTimezone !== capturedContext.businessTimezone) {
        throw Object.assign(new Error('RECEIPT_CONTEXT_CHANGED'), { code: 'RECEIPT_CONTEXT_CHANGED' });
      }
      return current;
    };

    const stale = source?.stale === true || mode === 'cache';
    const readAuthorizedSale = async () => {
      if (stale) return { sale: selectedSale, sourceMode: 'cache' };
      if (mode === 'local' && source?.final !== true) {
        const localRows = await localSales.getSalesByIds([selectedId]);
        assertContextCurrent();
        const matches = (Array.isArray(localRows) ? localRows : [])
          .filter((row) => String(row?.id || '') === String(selectedId));
        if (matches.length !== 1) return {
          denied: {
            status: 'unavailable', code: 'LOCAL_SALE_NOT_FOUND',
            message: 'La venta ya no está disponible en el almacenamiento local de este dispositivo.', model: null
          }
        };
        const sale = matches[0];
        const eventIds = sale.inventoryReversalEventIds || sale.inventory_reversal_event_ids;
        let inventoryReversalEvidenceRows = [];
        if (Array.isArray(eventIds) && eventIds.length) {
          try { inventoryReversalEvidenceRows = await getInventoryEventsByIds(eventIds); }
          catch { inventoryReversalEvidenceRows = []; }
        }
        assertContextCurrent();
        return { sale: { ...sale, inventoryReversalEvidenceRows }, sourceMode: 'local' };
      }
      if (mode === 'cloud_final' && source?.final === true) {
        if (!['mine', 'license'].includes(capturedContext.scope)) return {
          denied: {
            status: 'not_authorized', code: 'REPORT_SCOPE_INVALID',
            message: 'El alcance actual del historial no está autorizado.', model: null
          }
        };
        const report = await cloudReports.getSalesFinalHistory({
          scope: capturedContext.scope,
          search: String(selectedId),
          limit: 10,
          offset: 0
        }, {
          cacheContextKey: contextKey,
          strictOfficial: true,
          discardCachedResponse: true
        });
        assertContextCurrent();
        const reportSource = report?.source || {};
        if (report?.success !== true || reportSource.mode !== 'cloud_final' || reportSource.stale === true
          || report.scope !== capturedContext.scope) return {
          denied: {
            status: 'not_authorized', code: 'CLOUD_FINAL_HISTORY_NOT_VERIFIED',
            message: 'No se pudo acreditar una lectura Cloud final vigente con el alcance actual.', model: null
          }
        };
        const rows = report?.rows || report?.sales || [];
        const matches = (Array.isArray(rows) ? rows : [])
          .filter((row) => String(getResolvedId(row, 'cloud_final') || '') === String(selectedId));
        if (matches.length !== 1) return {
          denied: {
            status: 'not_authorized', code: 'CLOUD_SALE_NOT_VISIBLE',
            message: 'La venta no está disponible en el historial final autorizado actual.', model: null
          }
        };
        return { sale: matches[0], sourceMode: 'cloud_final' };
      }
      return {
        denied: {
          status: 'unavailable', code: 'HISTORY_SOURCE_NOT_AUTHORIZED',
          message: 'El origen de esta fila no permite recuperar un comprobante histórico.', model: null
        }
      };
    };

    try {
      assertContextCurrent();
      const resolved = await readAuthorizedSale();
      if (resolved.denied) return resolved.denied;
      const resolvedSale = resolved.sale;
      const modelSourceMode = resolved.sourceMode;
      assertContextCurrent();
      const result = buildHistoricalReceiptModel({
        sale: resolvedSale,
        sourceMode: modelSourceMode,
        stale,
        snapshotAt: source?.generatedAt || source?.snapshotAt || null,
        businessName: capturedContext.businessName,
        businessTimezone: capturedContext.businessTimezone
      });
      assertContextCurrent();
      const initialRender = result.model?.imageModel ? JSON.stringify(result.model.imageModel) : null;
      const initialEvidenceBinding = receiptEvidenceBinding(resolvedSale);
      const validateForCurrentSale = async () => {
        assertContextCurrent();
        // A cached snapshot remains a valid read-only representation. Re-reading
        // it as if it were a live sale would erase its unverified-state label,
        // so stale receipts are context-checked only and never become exportable.
        if (stale) return result;
        const latest = await readAuthorizedSale();
        assertContextCurrent();
        if (latest.denied) {
          throw Object.assign(new Error('RECEIPT_SALE_STATUS_CHANGED'), { code: 'RECEIPT_SALE_STATUS_CHANGED' });
        }
        const currentResult = buildHistoricalReceiptModel({
          sale: latest.sale,
          sourceMode: latest.sourceMode,
          stale: false,
          businessName: capturedContext.businessName,
          businessTimezone: capturedContext.businessTimezone
        });
        if ((currentResult.model?.status ?? null) !== (result.model?.status ?? null)) {
          throw Object.assign(new Error('RECEIPT_SALE_STATUS_CHANGED'), { code: 'RECEIPT_SALE_STATUS_CHANGED' });
        }
        if (receiptEvidenceBinding(latest.sale) !== initialEvidenceBinding) {
          throw Object.assign(new Error('RECEIPT_SALE_CHANGED'), { code: 'RECEIPT_SALE_CHANGED' });
        }
        const currentRender = currentResult.model?.imageModel
          ? JSON.stringify(currentResult.model.imageModel)
          : null;
        if (currentRender !== initialRender) {
          throw Object.assign(new Error('RECEIPT_SALE_CHANGED'), { code: 'RECEIPT_SALE_CHANGED' });
        }
        return currentResult;
      };
      const assertCurrent = async () => {
        await validateForCurrentSale();
        return true;
      };
      const assertExportable = async () => {
        const currentResult = await validateForCurrentSale();
        if (!currentResult.model || (!currentResult.model.canExport && !currentResult.model.canExportCancellation)) {
          throw Object.assign(new Error('RECEIPT_SALE_NOT_EXPORTABLE'), { code: 'RECEIPT_SALE_NOT_EXPORTABLE' });
        }
        return true;
      };
      return { ...result, status: result.state, assertCurrent, assertExportable, contextKey, saleId: String(selectedId) };
    } catch (error) {
      if (isActorError(error) || error?.code === 'RECEIPT_CONTEXT_CHANGED') return {
        status: 'not_authorized', code: error?.code || 'RECEIPT_CONTEXT_CHANGED',
        message: 'La autoridad, negocio o selección cambió. Vuelve a abrir el comprobante desde el historial actual.', model: null
      };
      return {
        status: 'error', code: error?.code || 'HISTORICAL_RECEIPT_READ_FAILED',
        message: 'No se pudo recuperar el registro histórico. Puedes intentar de nuevo desde la venta seleccionada.', model: null
      };
    }
  }
});

export const historicalReceiptService = createHistoricalReceiptService();

export default historicalReceiptService;
