import { useAppStore } from '../../store/useAppStore';

const PRODUCT_MISSING = 'ECOMMERCE_POS_DRAFT_PRODUCT_MISSING';

const stableHash = (value) => {
  const text = String(value || '');
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [h1, h2, h3, h4].map((part) => (part >>> 0).toString(36).padStart(7, '0')).join('');
};

const getLicenseKey = (licenseDetails = {}) => {
  const details = licenseDetails || {};
  return (
    details.license_key ||
    details.licenseKey ||
    details.details?.license_key ||
    details.details?.licenseKey ||
    ''
  );
};

const getStaffId = (state = {}) => {
  const staff = state.currentStaffUser || {};
  return staff.id || staff.staff_user_id || staff.user_id || staff.username || 'none';
};

export const canPrepareEcommercePosDraft = (state = useAppStore.getState()) => {
  if (state.currentDeviceRole === 'admin') return true;
  if (state.currentDeviceRole !== 'staff') return false;
  return state.currentStaffUser?.permissions?.ecommerce === true
    && state.currentStaffUser?.permissions?.pos === true;
};

export const getEcommercePosContextIdentity = (state = useAppStore.getState()) => {
  const licenseKey = getLicenseKey(state.licenseDetails);
  if (!licenseKey || !canPrepareEcommercePosDraft(state)) return null;

  const actor = [
    state.currentDeviceRole,
    getStaffId(state),
    state.currentStaffUser?.permissions?.ecommerce === true ? 'e1' : 'e0',
    state.currentStaffUser?.permissions?.pos === true ? 'p1' : 'p0'
  ].join(':');
  return `ecomctx-${stableHash(`${licenseKey}:${actor}`)}`;
};

export const getEcommercePosDeviceIdentity = (licenseDetails = useAppStore.getState().licenseDetails) => {
  const deviceId = licenseDetails?.device_id
    || licenseDetails?.deviceId
    || licenseDetails?.details?.device_id
    || licenseDetails?.details?.deviceId;
  return typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : null;
};

export const getEcommercePosDraftId = (orderId) => `ecom-${String(orderId || '').trim()}`;

const isDeletedOrInactive = (product = {}) => (
  product.isActive === false ||
  product.is_active === false ||
  Boolean(product.deletedAt || product.deleted_at || product.deletedTimestamp) ||
  ['inactive', 'deleted', 'archived'].includes(String(product.status || '').toLowerCase())
);

const needsInventoryResolution = (product = {}) => Boolean(
  product.batchManagement?.enabled ||
  product.batch_management?.enabled ||
  product.expirationMode === 'batch' ||
  product.expiration_mode === 'batch'
);

export const sameCloudTerminalProof = (local, remote) => (
  local?.kind === remote?.kind
  && local?.generation === remote?.generation
  && local?.attemptId === remote?.attemptId
  && local?.closedAt === remote?.closedAt
  && local?.financialKey === remote?.financialKey
  && local?.requestHash === remote?.requestHash
  && local?.saleId === remote?.saleId
);

export const mapEcommerceOrderToPosDraft = ({ order, products, licenseIdentity, claimToken }) => {
  const productMap = new Map((Array.isArray(products) ? products : []).map((product) => [String(product?.id || ''), product]));
  const missingProducts = [];
  const lines = [];

  for (const item of order?.items || []) {
    const sourceProductId = String(item?.sourceProductId || '').trim();
    const product = sourceProductId ? productMap.get(sourceProductId) : null;
    if (!sourceProductId || !product || isDeletedOrInactive(product)) {
      missingProducts.push({
        orderItemId: item?.id || null,
        sourceProductId: sourceProductId || null,
        productName: item?.productName || 'Producto'
      });
      continue;
    }

    const currentPosPrice = Number(product.price) || 0;
    const snapshotPrice = Number(item.unitPrice) || 0;
    lines.push({
      ...product,
      lineId: `ecom-${order.id}-${item.id}`,
      uniqueLineId: `ecom-${order.id}-${item.id}`,
      quantity: Number(item.quantity) || 0,
      price: snapshotPrice,
      currentPosPrice,
      ecommerceOrderItemId: item.id,
      ecommerceSnapshotName: item.productName,
      ecommerceSnapshotPrice: snapshotPrice,
      ecommerceOptions: item.options || {},
      priceSource: 'ecommerce_snapshot',
      origin: 'ecommerce',
      needsInventoryResolution: needsInventoryResolution(product),
      batchId: undefined
    });
  }

  if (missingProducts.length > 0 || lines.length !== (order?.items || []).length) {
    return { success: false, code: PRODUCT_MISSING, missingProducts };
  }

  const draftId = getEcommercePosDraftId(order.id);
  return {
    success: true,
    draft: {
      id: draftId,
      items: lines,
      origin: 'ecommerce',
      ecommerceOrderId: order.id,
      ecommerceOrderCode: order.code,
      ecommerceLicenseIdentity: licenseIdentity,
      ecommerceDraftStatus: order.posDraft?.status === 'prepared' ? 'prepared' : 'claimed',
      ecommerceClaimToken: claimToken,
      ecommerceOperationalStatus: order.fulfillment?.internalStatus || order.fulfillment?.status || 'accepted',
      fulfillmentMethod: order.fulfillmentMethod,
      expectedSubtotal: order.totals?.subtotal,
      expectedDeliveryFee: order.totals?.deliveryFee,
      expectedDiscountTotal: order.totals?.discountTotal,
      expectedTaxTotal: order.totals?.taxTotal,
      expectedTotal: order.totals?.total,
      currency: order.totals?.currency || 'MXN'
    }
  };
};
