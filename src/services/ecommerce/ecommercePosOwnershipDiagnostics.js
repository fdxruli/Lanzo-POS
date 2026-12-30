const REMOTE_CONVERSION_START_STATES = new Set(['idle', 'reserved']);

export const getRemoteOwnershipFailureFields = ({
  remote = {},
  order = {},
  requireConversionReservation = false,
  requireConversionKey = false
} = {}) => {
  if (remote.success !== true) return ['remote.success'];

  const failedFields = [];
  if (order.ecommerceCloudAuthorityGeneration) {
    if (remote.cloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration) failedFields.push('cloudAuthorityGeneration');
    if (remote.cloudPreparationAuthorized !== true || remote.cloudAuthorityState !== 'cloud_preparing') failedFields.push('cloudPreparationAuthorized');
    if (remote.draftStatus !== 'prepared' || remote.draftId !== order.id) failedFields.push('draftId');
    if (remote.conversionStatus !== 'reserved' || remote.conversionOwned !== true
      || remote.conversionAttemptId !== order.ecommerceConversionAttemptId
      || remote.reservedSaleId !== order.id) failedFields.push('conversionReservation');
    if (remote.conversionKey !== `ecommerce:${order.ecommerceOrderId}`) failedFields.push('conversionKey');
    return failedFields;
  }
  if (remote.claimOwned !== true) failedFields.push('claimOwned');
  if (remote.claimValid !== true) failedFields.push('claimValid');
  if (remote.draftStatus !== 'prepared') failedFields.push('draftStatus');
  if (remote.draftId !== order.id) failedFields.push('draftId');

  if (requireConversionReservation || remote.conversionStatus === 'reserved') {
    if (remote.conversionStatus !== 'reserved') failedFields.push('conversionStatus');
    if (remote.conversionOwned !== true) failedFields.push('conversionOwned');
    if (remote.conversionAttemptId !== order.ecommerceConversionAttemptId) {
      failedFields.push('conversionAttemptId');
    }
    if (remote.reservedSaleId !== order.id) failedFields.push('reservedSaleId');
    const localKey = order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey || null;
    if (requireConversionKey && (!localKey || !remote.conversionKey || localKey !== remote.conversionKey)) {
      failedFields.push('conversionKey');
    }
  } else if (!REMOTE_CONVERSION_START_STATES.has(remote.conversionStatus)) {
    failedFields.push('conversionStatus');
  }

  return failedFields;
};

/**
 * The same authority check is used at checkout start, prepayment resume,
 * recovery, confirmation, and read-only financial inspection. An idle remote
 * state is sufficient only to begin a new conversion; all existing prepayment
 * paths require the current attempt's reservation and durable conversion key.
 */
export const getEcommerceCheckoutAuthority = ({ order = {}, remote = {}, phase = 'begin' } = {}) => {
  const requiresReservation = phase !== 'begin';
  const failureFields = getRemoteOwnershipFailureFields({
    remote,
    order,
    requireConversionReservation: requiresReservation,
    requireConversionKey: requiresReservation || remote?.conversionStatus === 'reserved'
  });

  let classification = 'remote_incomplete';
  if (remote?.success !== true) classification = 'remote_unavailable';
  else if (failureFields.includes('claimValid')) classification = 'claim_expired_or_invalid';
  else if (failureFields.includes('claimOwned')) classification = 'claim_not_owned';
  else if (failureFields.includes('draftId') || failureFields.includes('draftStatus')) classification = 'identity_incompatible';
  else if (requiresReservation && remote?.conversionStatus === 'idle') classification = 'prepayment_without_reservation';
  else if (failureFields.includes('conversionKey')) classification = 'conversion_reference_incompatible';
  else if (failureFields.includes('conversionAttemptId') || failureFields.includes('reservedSaleId')
    || failureFields.includes('conversionOwned')) classification = remote?.conversionStatus === 'reserved'
      ? 'reservation_not_owned' : 'remote_incomplete';
  else if (failureFields.length === 0 && remote?.conversionStatus === 'reserved') classification = 'own_reservation';
  else if (failureFields.length === 0 && remote?.conversionStatus === 'idle' && !requiresReservation) classification = 'reservation_available';

  return {
    authorized: failureFields.length === 0,
    classification,
    failureFields,
    requiresReservation
  };
};

/** Safe durable evidence; raw claim, actor, license and financial payloads are omitted. */
export const buildEcommerceCheckoutDiagnostic = ({
  phase,
  order = {},
  remote = {},
  failureFields = [],
  classification = null,
  financialIntentStatus = null,
  observedAt = new Date().toISOString()
} = {}) => ({
  schemaVersion: 1,
  phase: phase || 'unknown',
  observedAt,
  classification: classification || null,
  failedFields: [...new Set(failureFields)],
  remoteResponseCode: remote?.code || null,
  localConversionStatus: order?.ecommerceConversionStatus || null,
  remoteConversionStatus: remote?.conversionStatus || 'unknown',
  remoteClaimValid: remote?.claimValid === true,
  remoteClaimOwned: remote?.claimOwned === true,
  remoteDraftStatus: remote?.draftStatus || null,
  draftMatches: remote?.draftId === order?.id,
  attemptMatches: Boolean(order?.ecommerceConversionAttemptId)
    && remote?.conversionAttemptId === order.ecommerceConversionAttemptId,
  reservedSaleMatches: Boolean(order?.id) && remote?.reservedSaleId === order.id,
  localConversionKeyPresent: Boolean(order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey),
  remoteConversionKeyPresent: Boolean(remote?.conversionKey),
  conversionKeyMatches: Boolean(order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
    && order.ecommerceCheckoutSnapshot.ecommerceConversionKey === remote?.conversionKey,
  financialIntentStatus: financialIntentStatus || null
});

export const getRemoteOwnershipFailureMessage = (fields = []) => {
  if (fields.includes('remote.success')) {
    return 'No se pudo comprobar la propiedad remota (remote.success). El pedido permanece protegido; verifica desde el terminal autorizado.';
  }

  const failedFields = [...new Set(fields)];
  if (failedFields.length === 0) return null;
  return `No se autorizó el cobro porque falló la comprobación de propiedad: ${failedFields.join(', ')}. El pedido permanece protegido; verifica desde el terminal autorizado.`;
};
