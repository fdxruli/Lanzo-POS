const rollbackDetails = new Map([
  ['CASHIER_CUSTOMER_UNAVAILABLE', 'LOY_CASHIER_CUSTOMER_PRE_EFFECT_ROLLBACK_V1'],
  ['DISCOUNT_REASON_REQUIRED', 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1']
]);

export const isCashierRollbackCode = code => rollbackDetails.has(code);

export const readCashierRollbackCode = error => {
  if (error?.code !== 'P0001' || !rollbackDetails.has(error.message)) return null;
  return error.details === rollbackDetails.get(error.message) ? error.message : null;
};
