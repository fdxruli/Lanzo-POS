import { CANONICAL_BUSINESS_TYPES } from '../../../../utils/businessType';
import { resolveProductFormRubro } from '../../../../services/products/productDomainPolicy';
import { getProductMarginError } from './fractionedPricing';
import { toNumber, variantKey } from './productFormNormalization';
import { SANITARY_FRACTIONS, hasChangedConfirmedClassification } from '../../../../utils/pharmacyClassification';
import { normalizePharmacyComposition } from '../../../../services/pharmacy/pharmacyComposition';
import {
  isPharmacyMeasureCompatibleWithBase,
  normalizePharmacyBaseUnit,
  normalizePharmacyCommercialPresentation,
  normalizePharmacyDosageFormCode,
  normalizePharmacyMeasureUnit
} from '../../../../services/pharmacy/pharmacyCatalog';

export function validateProductForm(values, { activeRubro, isEditing = false, productToEdit = null } = {}) {
  const effectiveRubro = resolveProductFormRubro({ activeRubro, productToEdit }).value;
  const fieldErrors = {};
  const globalErrors = [];
  const stock = toNumber(values.stock);
  const cost = toNumber(values.cost);
  const price = toNumber(values.price);
  const minStock = toNumber(values.minStock);
  const maxStock = toNumber(values.maxStock);
  const isIngredient = values.productType === 'ingredient' || values.restaurantType === 'ingredient';

  if (!isEditing && activeRubro !== undefined && !effectiveRubro) {
    fieldErrors.rubroContext = 'Selecciona un rubro conocido antes de crear el producto.';
  }

  if (!String(values.name || '').trim()) fieldErrors.name = 'El nombre es obligatorio.';
  if (!isIngredient && price <= 0) fieldErrors.price = 'El precio de venta debe ser mayor que cero.';
  const marginError = getProductMarginError(values.margin, values.cost ?? '');
  if (!isIngredient && marginError) fieldErrors.margin = marginError;
  if (cost < 0) fieldErrors.cost = 'El costo no puede ser negativo.';
  if (values.trackStock && stock < 0) fieldErrors.stock = 'La existencia inicial no puede ser negativa.';
  if (values.trackStock && minStock < 0) fieldErrors.minStock = 'El stock mínimo no puede ser negativo.';
  if (values.trackStock && maxStock < 0) fieldErrors.maxStock = 'El stock máximo no puede ser negativo.';
  if (values.trackStock && values.minStock !== '' && values.maxStock !== '' && maxStock < minStock) fieldErrors.maxStock = 'El máximo no puede ser menor que el mínimo.';
  if (values.saleMode === 'fractioned' || values.conversionFactor?.enabled) {
    if (!String(values.conversionFactor?.purchaseUnit || '').trim()) fieldErrors.purchaseUnit = 'Selecciona la unidad en la que compras el producto.';
    if (toNumber(values.conversionFactor?.factor) <= 1) fieldErrors.conversionFactor = 'Indica cuántas unidades contiene la presentación de compra.';
    if (toNumber(values.conversionFactor?.purchaseCost) <= 0) fieldErrors.purchaseCost = 'Indica cuánto te cuesta la presentación de compra.';
  }
  if (values.expirationMode === 'STRICT') {
    if (values.shelfLifeValue) fieldErrors.expirationMode = 'La fecha concreta y la vida útil no pueden coexistir.';
    if (!isEditing && values.trackStock && stock > 0 && !values.expiryDate) fieldErrors.expiryDate = 'Indica la fecha de caducidad de la entrada inicial.';
  }
  if (values.expirationMode === 'SHELF_LIFE') {
    if (values.expiryDate) fieldErrors.expirationMode = 'La vida útil y una fecha concreta no pueden coexistir.';
    if (toNumber(values.shelfLifeValue) <= 0) fieldErrors.shelfLifeValue = 'Indica una vida útil mayor que cero.';
  }
  if (effectiveRubro === CANONICAL_BUSINESS_TYPES.FARMACIA) {
    const fractions = SANITARY_FRACTIONS.map(({ value }) => value);
    if (!isEditing && !['medicine', 'other'].includes(values.pharmacyKind)) {
      fieldErrors.pharmacyKind = 'Selecciona si se trata de un medicamento u otro producto de farmacia.';
    }
    if (values.pharmacyKind === 'medicine') {
      const existingPharmacy = productToEdit?.metadata?.pharmacy || productToEdit?.pharmacy || {};
      const existingComposition = normalizePharmacyComposition(existingPharmacy.composition);
      const compositionRows = Array.isArray(values.compositionIngredients) ? values.compositionIngredients : [];
      if (!isEditing && compositionRows.length === 0) {
        fieldErrors.compositionIngredients = 'Agrega al menos un principio activo y su concentración.';
      }
      if (compositionRows.length > 0) {
        const normalizedComposition = normalizePharmacyComposition({ version: 1, activeIngredients: compositionRows });
        const activeIngredientIds = compositionRows.map((row) => String(row?.activeIngredientId || '').trim()).filter(Boolean);
        if (new Set(activeIngredientIds).size !== activeIngredientIds.length) {
          fieldErrors.compositionIngredients = 'Cada principio activo solo puede aparecer una vez en la composición.';
        } else if (!normalizedComposition) {
          fieldErrors.compositionIngredients = 'Completa cantidades, unidades y base de concentración con valores mayores que cero.';
        } else {
          const previousById = new Map((existingComposition?.activeIngredients || [])
            .map((row) => [row.activeIngredientId, row]));
          const hasUnsupportedUnit = compositionRows.some((row) => {
            const measureUnit = normalizePharmacyMeasureUnit(row.unit);
            const baseUnit = normalizePharmacyBaseUnit(row.basisUnit);
            const previous = previousById.get(String(row.activeIngredientId || '').trim());
            const keepsLegacyUnits = previous
              && String(row.unit ?? '').trim() === previous.unit
              && String(row.basisUnit ?? '').trim() === previous.basisUnit;
            return (!measureUnit || !baseUnit || !isPharmacyMeasureCompatibleWithBase(measureUnit, baseUnit))
              && !keepsLegacyUnits;
          });
          if (hasUnsupportedUnit) {
            fieldErrors.compositionIngredients = 'Selecciona unidades normalizadas y compatibles. Las unidades históricas se conservan mientras no se cambien.';
          }
        }
      }

      const hasPackageData = Boolean(values.packageType || values.packageContentAmount || values.packageContentUnit);
      const hasF02Presentation = Boolean(existingPharmacy.commercialPresentation);
      const needsCatalogFields = !isEditing || hasPackageData || hasF02Presentation || Boolean(values.dosageFormCode);
      if (needsCatalogFields) {
        const formCode = normalizePharmacyDosageFormCode(values.dosageFormCode);
        const keepsLegacyFormCode = isEditing
          && String(values.dosageFormCode || '') === String(existingPharmacy.dosageFormCode || '');
        if (!formCode && !keepsLegacyFormCode) {
          fieldErrors.dosageFormCode = 'Selecciona una forma farmacéutica normalizada.';
        }
        const normalizedPresentation = normalizePharmacyCommercialPresentation({
          version: 1,
          packageType: values.packageType,
          contentAmount: values.packageContentAmount,
          contentUnit: values.packageContentUnit
        });
        const storedPresentation = existingPharmacy.commercialPresentation;
        const keepsLegacyPresentation = isEditing && storedPresentation
          && String(values.packageType || '') === String(storedPresentation.packageType || '')
          && String(values.packageContentAmount ?? '') === String(storedPresentation.contentAmount ?? '')
          && String(values.packageContentUnit || '') === String(storedPresentation.contentUnit || '');
        if (!normalizedPresentation && !keepsLegacyPresentation) {
          fieldErrors.commercialPresentation = 'Completa el tipo de envase, un contenido mayor que cero y su unidad.';
        }
      }

      if (values.sanitaryFraction && !fractions.includes(values.sanitaryFraction)) {
        fieldErrors.sanitaryFraction = 'Selecciona una fracción sanitaria válida.';
      }
      if (!isEditing && !values.sanitaryFraction && values.trackStock && stock > 0) {
        fieldErrors.sanitaryFraction = 'Confirma la fracción antes de registrar existencias. También puedes guardar sin existencias para revisar después.';
      }
      if (values.isAntibiotic && ['V', 'VI'].includes(values.sanitaryFraction)) {
        fieldErrors.sanitaryFraction = 'Un antibiótico sujeto a receta no puede clasificarse como medicamento sin receta.';
      }
    }
  }
  if (effectiveRubro === CANONICAL_BUSINESS_TYPES.FARMACIA && !isEditing && values.trackStock && stock > 0) {
    if (!String(values.manufacturerBatchId || '').trim()) fieldErrors.manufacturerBatchId = 'Indica el lote del fabricante.';
    if (!values.expiryDate) fieldErrors.expiryDate = 'Indica la caducidad de la entrada inicial.';
  }
  if (effectiveRubro === CANONICAL_BUSINESS_TYPES.FARMACIA && productToEdit?.id) {
    const existingPrescriptionType = productToEdit.prescriptionType ?? productToEdit.prescription_type;
    const existingRequiresPrescription = productToEdit.requiresPrescription === true
      || productToEdit.requires_prescription === true
      || Boolean(existingPrescriptionType && existingPrescriptionType !== 'otc');
    if (values.pharmacyKind === 'other' && existingRequiresPrescription) {
      fieldErrors.pharmacyKind = 'No se permite convertir un medicamento con receta histórica en venta libre.';
    }
    if (values.sanitaryFraction) {
      if (existingPrescriptionType === 'controlled' && !['I', 'II', 'III'].includes(values.sanitaryFraction)) {
        fieldErrors.sanitaryFraction = 'La restricción controlada histórica no puede reducirse en esta etapa.';
      }
      if (existingPrescriptionType === 'antibiotic' && !values.isAntibiotic) {
        fieldErrors.isAntibiotic = 'No se permite retirar el control de antibiótico histórico.';
      }
      if (existingRequiresPrescription && ['V', 'VI'].includes(values.sanitaryFraction)) {
        fieldErrors.sanitaryFraction = 'No se permite eliminar la exigencia histórica de receta.';
      }
    }
    const candidate = {
      metadata: { pharmacy: {
        kind: values.pharmacyKind, fraction: values.sanitaryFraction || null,
        status: values.sanitaryFraction ? 'confirmed' : 'pending', antibiotic: values.isAntibiotic
      } }
    };
    if (hasChangedConfirmedClassification(productToEdit, candidate)) {
      fieldErrors.sanitaryFraction = 'La reclasificación de un medicamento confirmado requiere un procedimiento autorizado. No está disponible en esta etapa.';
    }
  }
  if (values.hasVariants) {
    const active = values.quickVariants.filter((variant) => variant.talla || variant.color || variant.sku);
    const seen = new Set();
    const seenSkus = new Set();
    active.forEach((variant) => {
      if (!variant.talla || !variant.color) fieldErrors.quickVariants = 'Cada variante debe tener talla y color.';
      const key = variantKey(variant);
      if (variant.talla && variant.color && seen.has(key)) fieldErrors.quickVariants = 'No puede haber combinaciones de variantes duplicadas.';
      seen.add(key);
      if (effectiveRubro === CANONICAL_BUSINESS_TYPES.APPAREL) {
        const skuValue = String(variant.sku || '').trim();
        const skuKey = skuValue.toLowerCase().replace(/\s+/g, '');
        if (skuKey && seenSkus.has(skuKey)) fieldErrors.quickVariants = `El SKU "${skuValue}" está repetido entre estas variantes.`;
        if (skuKey) seenSkus.add(skuKey);
      }
    });
  }
  if (values.restaurantType === 'dish' && values.recipe.length > 0 && !values.recipe.every((item) => (item?.ingredientId || item?.productId) && toNumber(item.quantity) > 0)) fieldErrors.recipe = 'La receta contiene ingredientes incompletos.';
  if (Object.keys(fieldErrors).length > 0) globalErrors.push('Revisa los campos marcados antes de guardar.');
  return { fieldErrors, globalErrors };
}
