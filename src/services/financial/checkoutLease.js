export const saleTypes = Object.freeze(['sale.cashier', 'sale.cashier_inventory', 'sale.credit']);
export const isCheckoutSaleIntent = intent => saleTypes.includes(intent?.operationType);
const present = value => typeof value === 'string' && value.trim().length > 0;

// A valid expired lease is no longer an owner; it says nothing about payment.
export const classifyCheckoutLease = ({ recoveryLeaseId: id, recoveryLeaseUntil: until }, now = Date.now()) => {
  if (!Number.isFinite(now) || Math.abs(now) > 8.64e15) return 'INVALID';
  // eslint-disable-next-line eqeqeq
  if (id == null && until == null) return 'ABSENT';
  if (!present(id) || typeof until !== 'string') return 'INVALID';
  const expiry = new Date(until);
  if (!Number.isFinite(expiry.getTime()) || expiry.toISOString() !== until) return 'INVALID';
  return expiry.getTime() <= now ? 'EXPIRED' : 'ACTIVE';
};
