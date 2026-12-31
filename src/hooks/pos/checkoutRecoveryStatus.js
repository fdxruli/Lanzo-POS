export const describeCheckoutRecoveryState = (intent, outcome = null) => {
  if (!intent) return null;

  if (intent.status === 'COMPLETED'
      && ['PENDING', 'FAILED'].includes(intent.projectionStatus)) {
    const projectionWord = intent.projectionStatus === 'FAILED' ? 'falló' : 'sigue pendiente';
    return {
      kind: 'projection',
      code: 'CHECKOUT_PROJECTION_PENDING',
      message: `El cobro está confirmado en Cloud, pero la actualización local ${projectionWord}. El pedido permanece protegido. Verifica de nuevo para reparar la proyección; no cobres otra vez.`
    };
  }

  if (intent.status === 'COMPLETED' && intent.projectionStatus === 'APPLIED') {
    return appliedCheckoutState(outcome);
  }

  if (intent.status === 'PREPARED' && Number(intent.dispatchAttemptCount || 0) === 0) {
    return {
      kind: 'prepared',
      code: 'CHECKOUT_PREPARED_REQUIRES_REVIEW',
      message: 'El intento está preparado y todavía no consta un envío. La verificación solo liberará el pedido si la intención ligada confirma que nunca se envió; mientras tanto, conserva la protección y no inicies otro cobro.'
    };
  }

  if (intent.status === 'BLOCKED') {
    return {
      kind: 'blocked',
      code: 'CHECKOUT_BLOCKED_REQUIRES_REVIEW',
      message: 'FIN01 mantiene este intento bloqueado. El pedido sigue protegido. Revisa la referencia con el operador autorizado; no repitas el cobro.'
    };
  }

  if (intent.status === 'CONFLICT') {
    return {
      kind: 'conflict',
      code: 'CHECKOUT_CONFLICT_REQUIRES_REVIEW',
      message: 'FIN01 detectó un conflicto de idempotencia. El pedido sigue protegido. Revisa la referencia con el operador autorizado; no reenvíes el cobro.'
    };
  }

  if (['DISPATCHING', 'PENDING_RECEIPT'].includes(intent.status)
      && ['receipt_unavailable', 'receipt_not_found_no_resend', 'receipt_processing', 'lease_held'].includes(outcome)) {
    return {
      kind: 'receipt_pending',
      code: 'CHECKOUT_RECOVERY_PENDING',
      message: 'Cloud todavía no confirmó el resultado. El pedido sigue protegido. Conserva la referencia y el estado para soporte; no repitas el pago ni cambies este pedido.'
    };
  }

  return null;
};

export function appliedCheckoutState(outcome) {
  const mismatch = ['mismatch', 'related_conflict'].includes(outcome);
  return {
    kind: mismatch ? 'projection_mismatch' : 'view',
    code: mismatch ? 'CHECKOUT_PROJECTION_RECONCILIATION_REQUIRED' : 'CHECKOUT_VIEW_PENDING',
    financialStatus: 'COMPLETED', projectionStatus: 'APPLIED',
    message: outcome === 'related_conflict' ? 'Cobro confirmado, pero hay otro intento relacionado. Solicita revisión.'
      : mismatch ? 'Cobro confirmado, pero los registros no coinciden. Solicita revisión.'
      : outcome === 'pending' ? 'Cobro confirmado. Falta actualizar el carrito.'
        : 'Cobro confirmado. No pudimos comprobar los datos locales. Conserva la referencia.'
  };
}

export const checkoutFolio = sale => {
  const folio = [sale?.posFolio, sale?.cloudFolio, sale?.folio].find(value =>
    typeof value === 'string' && value.trim() && ![sale.id, sale.cloudSaleId, sale.checkoutAttemptId,
      sale.checkoutFinancialIdempotencyKey].includes(value) && !/^(?:[a-f0-9-]{32,}|financial:)/i.test(value));
  return folio || 'Folio no disponible';
};

export const confirmedCheckoutMessage = sale => 'Venta confirmada · ' + checkoutFolio(sale);
