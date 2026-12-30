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
    return {
      kind: 'projection_mismatch',
      code: 'CHECKOUT_PROJECTION_RECONCILIATION_REQUIRED',
      message: 'Cloud confirma el cobro, pero la venta local no coincide con el recibo. El pedido sigue protegido. Conserva la referencia y solicita conciliación autorizada; no repitas el pago ni vuelvas a aplicar una proyección marcada como aplicada.'
    };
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
