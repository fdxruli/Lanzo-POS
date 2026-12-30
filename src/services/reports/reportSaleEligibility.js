const CANCELLED_MARKERS = [
  'cancelledAt',
  'cancelled_at',
  'canceledAt',
  'canceled_at'
];

const NON_SALE_OPERATIONS = new Set([
  'cancel',
  'cancellation',
  'cancelation',
  'refund',
  'return',
  'reversal',
  'void',
  'voided'
]);

export const isClosedCommercialSale = (sale = {}) => {
  const status = String(sale.status || '').trim().toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || sale.fulfillment_status || '').trim().toLowerCase();

  if (!['closed', 'completed'].includes(status)) return false;
  if (['cancelled', 'canceled', 'void', 'voided'].includes(fulfillmentStatus)) return false;
  if (sale.cancelled === true || sale.canceled === true || sale.isCancelled === true || sale.is_cancelled === true) return false;
  if (CANCELLED_MARKERS.some((key) => sale[key] !== undefined && sale[key] !== null && sale[key] !== '')) return false;

  const operation = [
    sale.operationType,
    sale.operation_type,
    sale.saleType,
    sale.sale_type,
    sale.kind,
    sale.type
  ].find((value) => value !== undefined && value !== null && String(value).trim() !== '');

  return !NON_SALE_OPERATIONS.has(String(operation || '').trim().toLowerCase());
};
