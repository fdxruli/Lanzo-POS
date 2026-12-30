export const hasTerminalCancellationEvidence = (sale) => Boolean(
  sale?.cancellationFinancials || sale?.cancellationId || sale?.cancellation_id
  || (sale?.status === 'cancelled' && (
    ['cloud_committed', 'shadow'].includes(sale.sourceMode || sale.source_mode)
    || sale.cancelledAt || sale.cancelled_at
  ))
);
