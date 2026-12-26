import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { readPharmacyLotCost } from '../inventory/pharmacyCostAuthority';
import { isCommercialVariantProduct } from './commercialVariants';
import { resolveEffectiveProductRubro } from './productDomainPolicy';
import { CANONICAL_BUSINESS_TYPES } from '../../utils/businessType';

export const hasVariantAttributes = (batch) => ['talla', 'color', 'modelo', 'marca'].some((key) => {
  const value = batch?.attributes?.[key];
  return ['string', 'number'].includes(typeof value) && String(value).trim() !== '';
});

export const requiresVariant = (product, batches) => {
  const parent = { ...product, activeBatches: [] };
  if (isCommercialVariantProduct(parent) || isCommercialVariantProduct(product.metadata || {})) return true;
  // Missing rubro is supported for legacy Apparel, as in the Cloud receipt.
  const rubro = resolveEffectiveProductRubro(product);
  return (rubro.status === 'missing' || rubro.value === CANONICAL_BUSINESS_TYPES.APPAREL)
    && batches.some((batch) => !batch.deletedAt && !batch.deleted_at && hasVariantAttributes(batch));
};

// Operational costs may still be present when acquisition evidence is unknown.
export const projectBatchCost = (product, batches, stock, value, emptyCost = product.cost) => {
  if (requiresVariant(product, batches)) return product.cost;
  const pharmacy = getPharmacyClassification(product).recorded;
  if (stock <= 0) return pharmacy ? product.cost : emptyCost;
  const incomplete = batches.some((batch) =>
    batch.stock > 0 && batch.isActive !== false && batch.status !== 'archived'
    && !batch.deletedAt && !batch.deleted_at
    && (pharmacy ? readPharmacyLotCost(batch) === null : (batch.cost ?? null) === null));
  return incomplete ? product.cost : Number((value / stock).toFixed(4));
};
