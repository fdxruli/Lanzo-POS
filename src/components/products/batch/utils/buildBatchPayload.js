import { generateID } from '../../../../services/utils';
import { calculateShelfLifeTargetDate } from '../../../../utils/expirationPolicy';
import { isCommercialVariantProduct } from '../../../../services/products/commercialVariants';
import { resolveProductRubroContext } from '../../../../services/products/apparelSku';
import { CANONICAL_BUSINESS_TYPES } from '../../../../utils/businessType';
import { parseStrictCalendarDate } from '../../../../utils/dateUtils';

const normalizeExpiryInput = (value) => {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const normalized = parseStrictCalendarDate(value);
    if (normalized.slice(0, 10) !== value) throw new Error('La fecha ingresada no es válida.');
    return normalized;
  }
  return new Date(value).toISOString();
};

/**
 * @param {Object} params
 * @param {Object | null} params.batchToEdit
 * @param {Object} params.product
 * @param {import('./validateBatchInput').BatchFormValues} params.values
 * @param {{ nStock: number, nCost: number, nPrice: number }} params.parsed
 * @param {{ hasVariants?: boolean }} params.features
 * @param {string | null} params.finalSku
 * @param {string | null} params.businessTimeZone
 * @param {boolean} params.isProductPriceEditing
 * @returns {Object}
 */
export function buildBatchPayload({
  batchToEdit,
  batchId,
  product,
  values,
  parsed,
  features,
  finalSku,
  businessTimeZone = null,
  isApparelVariant = false,
  isProductPriceEditing = false
}) {
  const isEditing = Boolean(batchToEdit);
  const isApparel = isApparelVariant
    || resolveProductRubroContext(product) === CANONICAL_BUSINESS_TYPES.APPAREL;
  const { nStock, nCost, nPrice } = parsed;
  const isCommercialVariant = isCommercialVariantProduct(product);
  const currentProductPrice = Number(product?.price ?? 0);
  const hasProductPriceChange = !isCommercialVariant
    && isProductPriceEditing
    && nPrice !== currentProductPrice;

  const explicitExpiryDate = normalizeExpiryInput(values.expiryDate);
  const shelfLifeGeneratedExpiryDate = !explicitExpiryDate && product?.expirationMode === 'SHELF_LIFE'
    ? calculateShelfLifeTargetDate({
      baseDate: new Date(),
      shelfLifeValue: product.shelfLifeValue,
      shelfLifeUnit: product.shelfLifeUnit,
      businessTimeZone
    })
    : null;
  const finalExpiryDate = explicitExpiryDate || shelfLifeGeneratedExpiryDate;
  const finalAlertType = finalExpiryDate
    ? (shelfLifeGeneratedExpiryDate ? 'VIDA_UTIL_ESTIMADA' : 'CADUCIDAD_LEGAL')
    : null;

  if (product?.expirationMode === 'STRICT') {
    if (!values.manufacturerBatchId || !String(values.manufacturerBatchId).trim()) {
      throw new Error("El Lote de Fabricante es obligatorio bajo el modo Estricto.");
    }
  }

  const attributes = features?.hasVariants && ([values.attribute1, values.attribute2].some((value) => String(value ?? '').trim()))
    ? {
      talla: values.attribute1,
      color: values.attribute2,
      ...(values.pao ? { pao: values.pao } : {})
    }
    : (isApparel && isEditing
      ? (batchToEdit.attributes || (values.pao ? { pao: values.pao } : null))
      : (values.pao ? { pao: values.pao } : null));

  return {
    id: isEditing ? batchToEdit.id : (batchId || generateID('batch')),
    productId: product.id,
    cost: nCost,
    price: nPrice,
    stock: nStock,
    committedStock: isEditing ? Number(batchToEdit?.committedStock) || 0 : 0,
    notes: values.notes || null,
    trackStock: nStock > 0,
    isActive: nStock > 0,
    ...(!isEditing && nStock === 0 ? { status: 'inactive', activeStockStatus: 0 } : {}),
    createdAt: isEditing ? batchToEdit.createdAt : new Date().toISOString(),
    expiryDate: finalExpiryDate,
    alertTargetDate: finalExpiryDate || null,
    alertType: finalAlertType,
    sku: finalSku,
    supplier: values.supplier ? String(values.supplier).trim() : null,
    manufacturerBatchId: values.manufacturerBatchId ? String(values.manufacturerBatchId).trim() : null,
    attributes,
    location: values.location || '',
    updateGlobalPrice: hasProductPriceChange
  };
}
