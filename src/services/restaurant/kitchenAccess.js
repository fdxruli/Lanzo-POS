import { normalizeBusinessTypes } from '../../utils/businessType';
import { getLicenseKeyFromDetails, getPlanFeaturesFromLicenseDetails, isFeatureEnabled, isRestaurantOrdersCloudEnabled } from '../sync/syncConstants';
import { resolveCommercialTier } from '../license/commercialTier';
import { isRestaurantCloudTableSettlementRequired } from './restaurantCloudTableGuards';

export const hasKitchenContext = (businessTypes, license) => (
  license?.valid === true && normalizeBusinessTypes(businessTypes).includes('food_service')
);

export const kitchenAuthority = (businessTypes, license) => {
  if (!hasKitchenContext(businessTypes, license)) return 'unavailable';
  if (getLicenseKeyFromDetails(license) && isRestaurantOrdersCloudEnabled(license)) return 'cloud';
  const capabilities = getPlanFeaturesFromLicenseDetails(license);
  if (['cloud_pos_sync', 'cloud_sales_sync_base', 'restaurant_orders_cloud'].some(key => isFeatureEnabled(capabilities, key))) return 'unavailable';
  return resolveCommercialTier(license) === 'free' ? 'local' : 'unavailable';
};

// Cloud intent is durable before dispatch: a timeout is not permission to
// change authority. Financial source and generic sync status do not prove it.
export const classifyKitchenOrder = (sale = {}) => {
  if (sale.salesChannel === 'ecommerce' || sale.origin === 'ecommerce' || sale.ecommerceOrderId || sale.ecommerce_order_id ||
      sale.ecommerceCloudAuthorityGeneration || sale.ecommerceCheckoutSnapshot || sale.ecommerceFinancialReviewGeneration) return 'not_kitchen';
  const status = String(sale.fulfillmentStatus || '').toLowerCase();
  const supported = ['open', 'pending', 'ready', 'completed', 'cancelled'].includes(status);
  if (!supported) {
    return (sale.kitchenOrigin || sale.kitchenDispatch || isRestaurantCloudTableSettlementRequired(sale) ||
      sale.restaurantCloudTerminalState || sale.metadata?.restaurantCloudHydration) ? 'review' : 'not_kitchen';
  }
  const cloudEvidence = Boolean(isRestaurantCloudTableSettlementRequired(sale) || sale.restaurantCloudTerminalState ||
    (sale.orderType === 'table' && sale.cloudOrderId) ||
    sale.metadata?.restaurantCloudHydration || (sale.kitchenDispatch?.authority === 'cloud' && sale.kitchenDispatch?.state === 'confirmed'));
  const localEvidence = sale.kitchenOrigin === 'local';
  const unsupportedLocalDispatch = sale.kitchenDispatch?.authority === 'local';
  const cloudOrigin = sale.kitchenOrigin === 'cloud';
  const cloudIntent = sale.kitchenDispatch?.authority === 'cloud' || cloudOrigin ||
    Boolean(sale.restaurantCloudLicenseKey || sale.restaurantCloudTenantId || sale.cloudRestaurantTerminalUpdatedAt ||
      sale.cloudRestaurantTerminalServerVersion || sale.restaurantCloudTerminalPaymentStatus || sale.restaurantCancellationCleanupPending);
  if ((localEvidence || unsupportedLocalDispatch) && (cloudEvidence || cloudIntent)) return 'review';
  if (cloudEvidence) return 'cloud';
  if (cloudIntent) return 'review';
  if (unsupportedLocalDispatch) return 'review';
  if (localEvidence) return 'local';
  // BASE processSaleCore persisted restaurant counter sales as closed, local
  // sales with pending fulfillment. Pending alone is shared by other models;
  // the closed sale shape and its commercial lines identify that old writer.
  if (sale.salesChannel === 'local' && sale.status === 'closed' && status === 'pending' &&
      Array.isArray(sale.items) && sale.items.length > 0 && sale.id && sale.timestamp &&
      sale.paymentMethod && sale.total !== undefined && sale.postEffectsCompleted !== undefined) return 'review';
  // Historical table records with an explicit preparation state are evidence
  // of a comanda, but not of its authority. Open alone may be a draft.
  if (sale.orderType === 'table' && ['pending', 'ready', 'cancelled'].includes(status)) return 'review';
  return 'not_kitchen';
};

export const isLocalPreparationOrder = (sale) => classifyKitchenOrder(sale) === 'local';

// An existing checkout draft is new only if it has no restaurant or
// ecommerce provenance. A restored or partially recovered table is not new.
export const isUnclaimedKitchenDraft = (sale) => !sale || Boolean(
  sale.checkoutDraft === true && !sale.orderType && !sale.kitchenOrigin && !sale.kitchenDispatch &&
  !isRestaurantCloudTableSettlementRequired(sale) && !sale.restaurantCloudTerminalState &&
  !sale.restaurantCloudLicenseKey && !sale.restaurantCloudTenantId && !sale.cloudOrderId &&
  !sale.cloudRestaurantTerminalUpdatedAt && !sale.cloudRestaurantTerminalServerVersion &&
  !sale.restaurantCloudTerminalPaymentStatus && !sale.restaurantCancellationCleanupPending &&
  !sale.metadata?.restaurantCloudHydration && sale.origin !== 'ecommerce' && sale.salesChannel !== 'ecommerce' &&
  !sale.ecommerceOrderId && !sale.ecommerce_order_id && !sale.ecommerceCloudAuthorityGeneration &&
  !sale.ecommerceCheckoutSnapshot && !sale.ecommerceFinancialReviewGeneration
);

export const canDispatchCloudKitchen = (sale = {}) => {
  if (classifyKitchenOrder(sale) === 'cloud') return sale.kitchenDispatch?.authority === 'cloud' && sale.kitchenDispatch?.state === 'confirmed';
  return sale.kitchenDispatch?.authority === 'cloud' && sale.kitchenDispatch?.state === 'intent' &&
    sale.fulfillmentStatus === 'pending' &&
    !sale.kitchenOrigin && !isRestaurantCloudTableSettlementRequired(sale) &&
    !sale.restaurantCloudTerminalState && !sale.metadata?.restaurantCloudHydration && !sale.cloudOrderId &&
    !sale.restaurantCloudLicenseKey && !sale.restaurantCloudTenantId && !sale.cloudRestaurantTerminalUpdatedAt &&
    !sale.cloudRestaurantTerminalServerVersion && !sale.restaurantCloudTerminalPaymentStatus && !sale.restaurantCancellationCleanupPending &&
    classifyKitchenOrder(sale) === 'review';
};

export const kitchenContextKey = (state) => JSON.stringify({
  business: normalizeBusinessTypes(state.companyProfile?.business_type),
  license: state.licenseDetails
});
