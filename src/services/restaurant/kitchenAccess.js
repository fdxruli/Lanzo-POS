import { normalizeBusinessTypes } from '../../utils/businessType';
import { getLicenseKeyFromDetails, isRestaurantOrdersCloudEnabled } from '../sync/syncConstants';
import { resolveCommercialTier } from '../license/commercialTier';

// Local and Cloud are different authorities. An incomplete or downgraded
// Cloud entitlement must never implicitly become local authority.
export const kitchenAuthority = (businessTypes, license) => {
  if (!normalizeBusinessTypes(businessTypes).includes('food_service') || license?.valid !== true) return 'unavailable';
  if (getLicenseKeyFromDetails(license) && isRestaurantOrdersCloudEnabled(license)) return 'cloud';
  return resolveCommercialTier(license) === 'free' ? 'local' : 'unavailable';
};

export const isLocalPreparationOrder = (sale = {}) => {
  if (sale.salesChannel === 'ecommerce' || sale.origin === 'ecommerce' || sale.ecommerceOrderId ||
      sale.restaurantCloudHydrated || sale.reservationAuthority === 'cloud' || sale.cloudRestaurantOrderUpdatedAt ||
      sale.restaurantCloudExpectedVersion || sale.cloudRestaurantOrderServerVersion || sale.restaurantOrderId || sale.cloudRestaurantOrderId) return false;
  if (!['pending', 'ready', 'completed', 'cancelled'].includes(sale.fulfillmentStatus)) return false;
  return sale.kitchenOrigin === 'local';
};
