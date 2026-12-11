import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { getExplicitSalePaymentRows, normalizeRestaurantSplitPaymentMethod } from '../../../services/sales/paymentMethodContract';
import {
  getSaleDisplayReference,
  getSaleSecondaryReference,
  normalizeSaleTraceability
} from '../../../services/sales/saleReference';

const CASH_INFLOW_TYPES = new Set([
  'entrada', 'ajuste_entrada', 'venta', 'venta_efectivo', 'abono', 'abono_cliente'
]);
const CASH_OUTFLOW_TYPES = new Set([
  'salida', 'ajuste_salida', 'cancelacion', 'cancelacion_venta', 'cancelacion_abono_inicial'
]);
const CASH_ADJUSTMENT_TYPES = new Set(['ajuste_entrada', 'ajuste_salida', 'fondo_inicial_ajuste']);
const NO_CASH_EFFECT_TYPES = new Set(['venta_tarjeta', 'venta_credito', 'venta_eliminada', 'merma']);
const SALE_TYPES = new Set(['venta', 'venta_efectivo', 'venta_tarjeta', 'venta_credito']);

const getMovementType = (movement = {}) => String(movement.tipo || movement.type || '').trim().toLowerCase();

export const isCashMovementInflow = (movement = {}) => CASH_INFLOW_TYPES.has(getMovementType(movement));
export const isCashMovementOutflow = (movement = {}) => CASH_OUTFLOW_TYPES.has(getMovementType(movement));
export const isCashAdjustmentMovement = (movement = {}) => CASH_ADJUSTMENT_TYPES.has(getMovementType(movement));
export const hasNoCashEffect = (movement = {}) => NO_CASH_EFFECT_TYPES.has(getMovementType(movement));

const PAYMENT_METHOD_LABELS = Object.freeze({
  cash: 'Efectivo',
  card: 'Tarjeta',
  transfer: 'Transferencia',
  credit: 'Crédito/Fiado',
  mixed: 'Pago mixto'
});

const formatAmount = (amount, prefix = '') => {
  const value = Money.init(amount);
  const sign = prefix || (value.lt(0) ? '−' : '');
  return `${sign}${formatCurrencyMXN(Money.toNumber(value.abs()))}`;
};

const getPaymentSummary = (sale, type) => {
  if (!sale || typeof sale !== 'object') {
    if (type === 'venta' || type === 'venta_efectivo') return 'Efectivo';
    if (type === 'venta_credito') return 'Crédito/Fiado';
    return type === 'venta_tarjeta' ? 'Pago no efectivo · método no especificado' : null;
  }

  const explicitPayments = getExplicitSalePaymentRows(sale);
  if (explicitPayments !== null) {
    if (!explicitPayments.length) return null;
    const grouped = new Map();
    explicitPayments.forEach((payment) => {
      const method = normalizeRestaurantSplitPaymentMethod(
        payment.method || payment.paymentMethod || payment.payment_method
      );
      if (!method) return;
      grouped.set(method, Money.add(grouped.get(method) || 0, payment.amount ?? payment.total ?? 0));
    });
    const parts = [...grouped.entries()]
      .map(([method, amount]) => `${PAYMENT_METHOD_LABELS[method]} ${formatAmount(amount)}`);
    if (type === 'venta' || type === 'venta_efectivo') {
      const cashAmount = grouped.get('cash');
      return cashAmount === undefined ? null : `Efectivo ${formatAmount(cashAmount)}`;
    }
    if (type === 'venta_tarjeta') {
      return [...grouped.entries()]
        .filter(([method]) => method === 'card' || method === 'transfer')
        .map(([method, amount]) => `${PAYMENT_METHOD_LABELS[method]} ${formatAmount(amount)}`)
        .join(' · ') || null;
    }
    if (!parts.length) return null;
    return parts.length > 1 ? `Pago mixto · ${parts.join(' · ')}` : parts[0];
  }

  const method = normalizeRestaurantSplitPaymentMethod(sale.paymentMethod || sale.payment_method);
  if (method) {
    if (method === 'mixed') return 'Pago mixto · detalle por método no disponible';
    return PAYMENT_METHOD_LABELS[method] || null;
  }

  if (type === 'venta' || type === 'venta_efectivo') return 'Efectivo';
  if (type === 'venta_credito') return 'Crédito/Fiado';
  if (type === 'venta_tarjeta') return 'Pago no efectivo · método no especificado';
  return null;
};

const typeLabel = (type) => {
  if (type === 'ajuste_entrada') return 'Ajuste de entrada';
  if (type === 'ajuste_salida') return 'Ajuste de salida';
  if (type === 'fondo_inicial_ajuste') return 'Ajuste de fondo inicial';
  if (type === 'venta_tarjeta') return 'Pago no efectivo';
  if (type === 'venta_credito') return 'Crédito/Fiado';
  if (type === 'venta_eliminada') return 'Venta eliminada';
  if (type === 'cancelacion_venta') return 'Devolución en efectivo';
  if (type === 'cancelacion_abono_inicial') return 'Devolución de abono';
  if (type === 'cancelacion') return 'Devolución';
  if (type === 'venta' || type === 'venta_efectivo') return 'Venta';
  if (type === 'abono' || type === 'abono_cliente') return 'Abono en efectivo';
  if (type === 'entrada') return 'Entrada';
  if (type === 'salida') return 'Salida';
  if (type === 'merma') return 'Merma';
  return 'Movimiento';
};

/** Builds safe display semantics only; it never changes the cash ledger amount. */
export const getCashMovementPresentation = (movement = {}) => {
  const type = getMovementType(movement);
  const inflow = CASH_INFLOW_TYPES.has(type);
  const outflow = CASH_OUTFLOW_TYPES.has(type);
  const initialFundAdjustment = type === 'fondo_inicial_ajuste';
  const delta = Money.init(movement.audit?.delta ?? movement.metadata?.delta ?? 0);
  const prefix = inflow ? '+' : outflow ? '-' : initialFundAdjustment
    ? delta.gt(0) ? '+' : delta.lt(0) ? '-' : ''
    : '';
  const amount = initialFundAdjustment ? delta.abs() : movement.monto ?? movement.amount ?? 0;
  const tone = inflow ? 'positive' : outflow ? 'negative' : initialFundAdjustment
    ? delta.gt(0) ? 'positive' : delta.lt(0) ? 'negative' : 'neutral'
    : type === 'venta_tarjeta' ? 'card' : 'neutral';
  const sale = movement.sale || movement.metadata?.sale || null;
  const referenceSource = sale || { ...movement, ...(movement.metadata || {}) };
  const isSale = SALE_TYPES.has(type);
  const concept = movement.concepto || movement.concept || 'Sin concepto';
  const label = typeLabel(type);
  const title = isSale
    ? movement.primaryReference || (sale ? getSaleDisplayReference(sale) : null) || concept
    : CASH_ADJUSTMENT_TYPES.has(type) ? `[${label}] ${concept}` : concept;
  const traceability = normalizeSaleTraceability(referenceSource);
  const paymentSummary = getPaymentSummary(isSale ? referenceSource : null, type);
  const rawSecondaryReference = movement.secondaryReference
    || (isSale ? getSaleSecondaryReference(referenceSource) : null);
  const hasExplicitPaymentBreakdown = isSale && getExplicitSalePaymentRows(referenceSource) !== null;
  const secondaryReference = hasExplicitPaymentBreakdown
    ? getSaleSecondaryReference(referenceSource) || rawSecondaryReference
    : rawSecondaryReference;
  const badge = type === 'venta_tarjeta' && ['Tarjeta', 'Transferencia'].includes(paymentSummary)
    ? paymentSummary
    : label;

  return {
    type,
    amount: formatAmount(amount, prefix),
    tone,
    label,
    title,
    badge: badge === paymentSummary ? null : badge,
    paymentSummary,
    secondaryReference,
    salesChannel: traceability.salesChannel,
    cashEffect: inflow ? 'inflow' : outflow ? 'outflow' : hasNoCashEffect(movement) ? 'none' : 'unclassified'
  };
};
