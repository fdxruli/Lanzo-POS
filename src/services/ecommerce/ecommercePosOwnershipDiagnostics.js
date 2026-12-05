const REMOTE_CONVERSION_START_STATES = new Set(['idle', 'reserved']);

export const getRemoteOwnershipFailureFields = ({
  remote = {},
  order = {},
  requireConversionReservation = false
} = {}) => {
  if (remote.success !== true) return ['remote.success'];

  const failedFields = [];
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
  } else if (!REMOTE_CONVERSION_START_STATES.has(remote.conversionStatus)) {
    failedFields.push('conversionStatus');
  }

  return failedFields;
};

export const getRemoteOwnershipFailureMessage = (fields = []) => {
  if (fields.includes('remote.success')) {
    return 'No se pudo comprobar la propiedad remota (remote.success). El pedido permanece protegido; verifica desde el terminal autorizado.';
  }

  const failedFields = [...new Set(fields)];
  if (failedFields.length === 0) return null;
  return `No se autorizó el cobro porque falló la comprobación de propiedad: ${failedFields.join(', ')}. El pedido permanece protegido; verifica desde el terminal autorizado.`;
};
