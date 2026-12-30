import { recoverEcommercePosConversion as recoverBaseEcommercePosConversion } from './ecommercePosConversionServiceBase';

export * from './ecommercePosConversionServiceBase';

// Expired claims and missing receipts are verification signals, not authority
// to cancel a conversion reservation. Only the explicit prepayment cancel path
// may release a reservation.
export async function recoverEcommercePosConversion(options = {}) {
  return recoverBaseEcommercePosConversion(options);
}

export const ecommercePosConversionRecoveryReleaseInternals = Object.freeze({
  shouldReleaseOwnedReservation: () => false,
  tryAuthoritativeReservationRelease: () => null
});
