import { CANONICAL_BUSINESS_TYPES } from '../../../../utils/businessType';
import { resolveProductFormRubro } from '../../../../services/products/productDomainPolicy';
import { getSaleTypeForIngredientUnit, normalizeIngredientUnit } from '../../../../utils/ingredientConfiguration';
import { normalizeProductUnit, normalizePurchaseUnit, resolveProductSaleUnit } from '../../../../utils/productUnitConfiguration';
import { getProductRubroConfig, normalizeProductRubro } from './productRubroConfig';
import { formatProductSaleMargin } from '../domain/fractionedPricing';
import { normalizeProduceSaleConfiguration } from '../domain/productFormNormalization';
import { getPharmacyClassification } from '../../../../utils/pharmacyClassification';
import { getCompositionRows } from '../../../../services/pharmacy/pharmacyComposition';

const asDateInput = (value) => (value ? String(value).split('T')[0] : '');

export function getProductFormDefaults({ activeRubro, capabilities = {}, productToEdit = null } = {}) {
  const rubro = resolveProductFormRubro({ activeRubro, productToEdit }).value
    || (productToEdit?.id ? null : normalizeProductRubro(activeRubro));
  const config = getProductRubroConfig(rubro);
  const source = productToEdit || {};
  const restaurantType = source.restaurantType || (source.productType === 'ingredient' ? 'ingredient' : (rubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE ? 'dish' : 'ready'));
  const isIngredient = restaurantType === 'ingredient';
  const persistedSaleType = source.saleType || config.defaultSaleType;
  const saleMode = persistedSaleType === 'bulk'
    ? 'bulk'
    : (persistedSaleType === 'fractioned' || source.conversionFactor?.enabled === true ? 'fractioned' : 'unit');
  const defaultTrackStock = rubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE && restaurantType === 'dish' ? false : true;
  const legacyIngredientUnit = [
    source.unit,
    source.bulkData?.purchase?.unit,
    source.bulkData?.unit,
    source.measurementUnit,
    source.saleUnit
  ].find((value) => String(value ?? '').trim());
  const ingredientUnit = normalizeIngredientUnit(legacyIngredientUnit || (source.saleType === 'unit' ? 'pza' : 'kg'));
  const productUnit = resolveProductSaleUnit({ ...source, saleType: persistedSaleType });
  const produceSaleConfiguration = rubro === CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA
    ? normalizeProduceSaleConfiguration({ saleMode, saleType: persistedSaleType, unit: productUnit })
    : null;
  const expirationMode = source.expirationMode || (config.strictExpiry && capabilities.hasExpiry !== false ? 'STRICT' : 'NONE');
  const pharmacy = getPharmacyClassification(source);
  const pharmacyMetadata = source.metadata?.pharmacy || source.pharmacy || {};
  const commercialPresentation = pharmacyMetadata.commercialPresentation || null;

  return {
    ...source,
    id: source.id,
    name: source.name || '', barcode: source.barcode || '', categoryId: source.categoryId || source.category_id || '', description: source.description || '',
    image: source.image || null, imagePreview: source.imageUrl || source.image || null, imageUploadSource: null, imageRemoved: false,
    cost: Number(source.cost) === 0 && source.metadata?.catalog_cost_recorded !== true ? '' : source.cost ?? '',
    price: source.price ?? '', margin: isIngredient ? '' : formatProductSaleMargin(source.cost, source.price),
    trackStock: source.trackStock ?? defaultTrackStock,
    stock: productToEdit ? (source.stock ?? 0) : 0,
    minStock: source.minStock ?? '', maxStock: source.maxStock ?? '', supplier: source.metadata?.primary_supplier ?? source.supplier ?? '', location: source.location || '',
    saleMode: isIngredient ? getSaleTypeForIngredientUnit(ingredientUnit) : (produceSaleConfiguration?.saleMode || saleMode),
    saleType: isIngredient ? getSaleTypeForIngredientUnit(ingredientUnit) : (produceSaleConfiguration?.saleType || (saleMode === 'bulk' ? 'bulk' : 'unit')),
    unit: isIngredient ? ingredientUnit : (produceSaleConfiguration?.unit || normalizeProductUnit(productUnit || 'pza')),
    conversionFactor: source.conversionFactor
      ? { ...source.conversionFactor, enabled: produceSaleConfiguration ? false : saleMode === 'fractioned', purchaseUnit: normalizePurchaseUnit(source.conversionFactor.purchaseUnit), purchaseCost: source.conversionFactor.purchaseCost ?? '' }
      : { enabled: false, purchaseUnit: '', factor: '', purchaseCost: '' },
    expirationMode, shelfLifeValue: source.shelfLifeValue ?? '', shelfLifeUnit: source.shelfLifeUnit || 'days',
    expiryDate: asDateInput(source.expiryDate), manufacturerBatchId: source.manufacturerBatchId || '',
    hasVariants: Boolean(source.hasVariants || source.quickVariants?.length), quickVariants: source.quickVariants || [],
    activeSubstance: source.activeSubstance || '', laboratory: source.laboratory || '', laboratoryId: source.laboratoryId ?? source.laboratory_id, presentation: source.presentation || '',
    pharmacyKind: pharmacy.recorded || productToEdit ? pharmacy.kind : '',
    sanitaryFraction: pharmacy.fraction, isAntibiotic: pharmacy.antibiotic,
    concentration: pharmacy.concentration, dosageForm: pharmacy.dosageForm,
    dosageFormCode: pharmacyMetadata.dosageFormCode || '',
    dosageFormLegacy: pharmacyMetadata.dosageFormLegacy || (pharmacyMetadata.dosageFormCode ? '' : pharmacy.dosageForm || ''),
    packageType: commercialPresentation?.packageType || '',
    packageContentAmount: commercialPresentation?.contentAmount ?? '',
    packageContentUnit: commercialPresentation?.contentUnit || '',
    presentationLegacy: commercialPresentation
      ? (commercialPresentation.legacyDescription || '')
      : (source.presentation || ''),
    compositionIngredients: getCompositionRows(source), compositionTouched: false,
    sanitaryRegistration: pharmacy.sanitaryRegistration, classificationStatus: pharmacy.status,
    prescriptionType: source.prescriptionType ?? source.prescription_type,
    requiresPrescription: source.requiresPrescription === true || source.requires_prescription === true,
    restaurantType, productType: source.productType || (restaurantType === 'ingredient' ? 'ingredient' : 'sellable'),
    recipe: source.recipe || [], modifiers: source.modifiers || [], prepTime: source.prepTime ?? '', printStation: source.printStation || 'kitchen',
    wholesaleTiers: source.wholesaleTiers || [], batchSummary: null,
    rubroContext: rubro
  };
}
