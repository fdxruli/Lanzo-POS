import { normalizeRestaurantSplitPaymentMethod } from '../sales/paymentMethodContract';

export const normalizeCloudCashierPaymentMethod = (method) => {
  const raw = String(method || '').trim().toLowerCase();
  return normalizeRestaurantSplitPaymentMethod(raw) || raw || 'unknown';
};

export const isCreditLikePaymentMethod = (method) => normalizeCloudCashierPaymentMethod(method) === 'credit';

const toAmount = (value, fallback = 0) => {
  const normalized = String(value ?? '').replace(/[^0-9.-]/g, '');
  if (!normalized || normalized === '-' || normalized === '.' || normalized === '-.') return fallback;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : fallback;
};

export const isCloudCashierCompatiblePayment = (paymentData = {}) => {
  const method = normalizeCloudCashierPaymentMethod(paymentData.paymentMethod || paymentData.method);
  if (method === 'credit') return false;
  if (method === 'mixed') {
    const payments = paymentData.payments || paymentData.paymentBreakdown || paymentData.paymentDetails?.payments;
    if (!Array.isArray(payments) || payments.length === 0) return false;
    const isWallet = (payment) => normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod) === 'loyalty_wallet';
    const validRows = payments.every((payment) => {
      const paymentMethod = normalizeCloudCashierPaymentMethod(payment.method || payment.paymentMethod);
      return ['cash', 'card', 'transfer', 'loyalty_wallet'].includes(paymentMethod)
        && toAmount(payment.amount ?? payment.total, 0) > 0;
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
