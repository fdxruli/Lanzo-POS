import { isCheckoutSaleIntent } from './checkoutAttemptRecovery';

// FIN01 persists the original request. Any ecommerce marker wins over a
// conflicting local channel. Missing channel is not proof of a direct sale.
// This is a dispatch policy, not evidence of remote authority or rollback.
const normalized = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const present = value => value !== null && value !== undefined && value !== false && value !== '';
const hasEcommerceEvidence = value => Boolean(value && (
  [value.origin, value.sales_channel, value.salesChannel].some(entry => normalized(entry) === 'ecommerce')
  || [
    value.ecommerceOrderId, value.ecommerce_order_id,
    value.ecommerceOrderCode, value.ecommerce_order_code,
    value.ecommerceConversionKey, value.ecommerce_conversion_key,
    value.ecommerceAttemptId, value.ecommerce_attempt_id
  ].some(present)
));

export const requiresCheckoutDispatchReview = intent => {
  if (!isCheckoutSaleIntent(intent)) return false;
  const request = intent.requestPayload;
  const sale = request?.sale;
  if (!sale || hasEcommerceEvidence(request) || hasEcommerceEvidence(sale)
      || hasEcommerceEvidence(sale.metadata)) return true;
  const channels = [sale.sales_channel, sale.salesChannel].map(normalized).filter(Boolean);
  // Current cashier and credit mappers emit local/ecommerce. A legacy payload
  // without a recognized channel must stay receipt-only until classified.
  return channels.length === 0 || channels.some(channel => channel !== 'local');
};
