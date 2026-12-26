import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../../../store/useAppStore';
import { useStatsStore } from '../../../../store/useStatsStore';
import { useCaja } from '../../../../hooks/useCaja';
import { generateID, showConfirmModal, showMessageModal } from '../../../../services/utils';
import { buildBatchPayload } from '../utils/buildBatchPayload';
import { validateBatchInput } from '../utils/validateBatchInput';
import { productsRepository } from '../../../../services/db/products';
import { isCommercialVariantProduct } from '../../../../services/products/commercialVariants';
import { productLocalRepository } from '../../../../services/products/productLocalRepository';
import { createApparelSkuCandidate, resolveProductRubroContext } from '../../../../services/products/apparelSku';
import { CANONICAL_BUSINESS_TYPES } from '../../../../utils/businessType';
import Logger from '../../../../services/Logger';
import { requiresDocumentedReceipt } from '../../../../services/products/batchEditPolicy';
import { getPharmacyClassification } from '../../../../utils/pharmacyClassification';

const DEFAULT_FORM_VALUES = {
  cost: '',
  price: '',
  stock: '',
  notes: '',
  expiryDate: '',
  sku: '',
  attribute1: '',
  attribute2: '',
  location: '',
  pagadoDeCaja: false,
  supplier: '',
  updateGlobalPrice: false,
  manufacturerBatchId: '',
  pao: ''
};

const getInitialStockValue = (product, batchToEdit = null) => {
  if (batchToEdit) return batchToEdit.stock ?? '';
  return requiresDocumentedReceipt(product) ? '0' : '';
};

/**
 * @typedef {Object} BatchFormContext
 * @property {Object} product
 * @property {Object | null} batchToEdit
 * @property {boolean} isEditing
 * @property {Object} features
 * @property {'restaurant' | 'pharmacy' | 'fruteria' | 'retail'} rubroGroup
 * @property {Array<Object>} menu
 */

/**
 * @param {BatchFormContext & { onSave: (batchData: Object) => Promise<boolean>, onClose: () => void }} params
 */
export function useBatchFormController({
  product,
  batchToEdit,
  onClose,
  onSave,
  features,
  menu
}) {
  const [formValues, setFormValues] = useState(() => ({
    ...DEFAULT_FORM_VALUES,
    stock: getInitialStockValue(product, batchToEdit)
  }));
  const [isProductPriceEditing, setIsProductPriceEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const formDirtyRef = useRef(false);
  const formIdentityRef = useRef(null);
  const saveInProgressRef = useRef(false);
  const firstInputRef = useRef(null);
  const tallaInputRef = useRef(null);
  const { cajaActual } = useCaja();
  const adjustInventoryValue = useStatsStore((state) => state.adjustInventoryValue);
  const businessTimeZone = useAppStore((state) => state.companyProfile?.timezone
    || state.companyProfile?.businessTimezone || null);
  const isEditing = Boolean(batchToEdit);
  const isCommercialVariant = isCommercialVariantProduct(product);
  const productRubro = resolveProductRubroContext(product);
  const hasApparelVariantAttributes = Boolean(
    String(batchToEdit?.attributes?.talla ?? '').trim()
    && String(batchToEdit?.attributes?.color ?? '').trim()
  );
  const isApparelVariant = productRubro === CANONICAL_BUSINESS_TYPES.APPAREL
    && (isCommercialVariant || hasApparelVariantAttributes || features?.hasVariants === true);

  const setFieldValue = useCallback((field, value) => {
    formDirtyRef.current = true;
    setFormValues((prev) => ({ ...prev, [field]: value }));
  }, []);

  const startProductPriceEditing = useCallback(() => {
    setFieldValue('price', product?.price ?? '');
    setIsProductPriceEditing(true);
  }, [product?.price, setFieldValue]);

  const cancelProductPriceEditing = useCallback(() => {
    setFieldValue('price', product?.price ?? '');
    setIsProductPriceEditing(false);
  }, [product?.price, setFieldValue]);

  const buildCreateDefaults = useCallback(() => {
    let initialCost = product?.cost || '';

    if (features?.hasRecipes && Array.isArray(product?.recipe) && product.recipe.length > 0) {
      const totalRecipeCost = product.recipe.reduce((sum, item) => {
        const ingredient = menu.find((p) => p.id === item.ingredientId);
        const unitCost = ingredient?.cost || 0;
        return sum + (item.quantity * unitCost);
      }, 0);

      if (totalRecipeCost > 0) {
        initialCost = totalRecipeCost.toFixed(2);
      }
    }

    const showExpiry = features?.hasExpiry || features?.hasLots;

    return {
      ...DEFAULT_FORM_VALUES,
      cost: initialCost,
      price: product?.price ?? '',
      stock: getInitialStockValue(product),
      expiryDate: showExpiry ? '' : ''
    };
  }, [features, menu, product]);

  useEffect(() => {
    if (!product) return;

    const formIdentity = JSON.stringify([String(product.id || ''), String(batchToEdit?.id || 'new')]);
    const identityChanged = formIdentityRef.current !== formIdentity;
    if (!identityChanged && formDirtyRef.current) return;
    formIdentityRef.current = formIdentity;
    formDirtyRef.current = false;

    if (isEditing) {
      const attrs = batchToEdit?.attributes || {};
      const expiryValue = batchToEdit?.expiryDate ?? batchToEdit?.expiry_date;
      setFormValues({
        ...DEFAULT_FORM_VALUES,
        cost: batchToEdit?.cost ?? '',
        price: isCommercialVariant ? (batchToEdit?.price ?? '') : (product?.price ?? ''),
        stock: batchToEdit?.stock ?? '',
        notes: batchToEdit?.notes || '',
        expiryDate: expiryValue
          ? (product?.expirationMode === 'SHELF_LIFE' 
              ? String(expiryValue).substring(0, 16)
              : String(expiryValue).split('T')[0])
          : '',
        sku: batchToEdit?.sku || '',
        attribute1: attrs.talla || attrs.modelo || '',
        attribute2: attrs.color || attrs.marca || '',
        location: batchToEdit?.location || '',
        pagadoDeCaja: false,
        supplier: batchToEdit?.supplier || '',
        manufacturerBatchId: batchToEdit?.manufacturerBatchId || '',
        pao: attrs.pao || ''
      });
      setIsProductPriceEditing(false);
      return;
    }

    setFormValues(buildCreateDefaults());
    setIsProductPriceEditing(false);
  }, [batchToEdit, buildCreateDefaults, isCommercialVariant, isEditing, product]);

  const generateAutoSku = useCallback((variantId, attempt = 0) => {
    const currentSku = String(formValues.sku || '').trim();
    if (currentSku) return currentSku;

    if (isApparelVariant) {
      return createApparelSkuCandidate({
        productName: product?.name,
        color: formValues.attribute2 || batchToEdit?.attributes?.color,
        size: formValues.attribute1 || batchToEdit?.attributes?.talla,
        variantId,
        attempt
      });
    }

    const cleanName = String(product?.name || '')
      .replace(/\s+/g, '')
      .toUpperCase()
      .substring(0, 4);
    const attr1Code = String(formValues.attribute1 || '').replace(/\s+/g, '').toUpperCase();
    const attr2Code = String(formValues.attribute2 || '')
      .replace(/\s+/g, '')
      .toUpperCase()
      .substring(0, 3);

    // Generamos un sufijo alfanumérico de 4 a 5 caracteres reales en lugar del timestamp
    const randomSuffix = Math.random().toString(36).substring(2, 7).toUpperCase();

    return `${cleanName}-${attr2Code}-${attr1Code}-${randomSuffix}`;
  }, [batchToEdit?.attributes?.color, batchToEdit?.attributes?.talla, formValues.attribute1, formValues.attribute2, formValues.sku, isApparelVariant, product?.name]);

  const handleProcessSave = useCallback(async (shouldClose) => {
    if (saveInProgressRef.current) return false;
    saveInProgressRef.current = true;
    setIsSaving(true);
    let savePersisted = false;

    const finishForm = () => {
      if (shouldClose) {
        onClose();
        return;
      }

      formDirtyRef.current = true;
      setFormValues((prev) => ({
        ...prev,
        stock: getInitialStockValue(product),
        attribute1: '',
        sku: ''
      }));
      setIsProductPriceEditing(false);

      setTimeout(() => {
        if (features?.hasVariants && tallaInputRef.current) {
          tallaInputRef.current.focus();
          return;
        }
        if (firstInputRef.current) firstInputRef.current.focus();
      }, 100);
    };

    try {
      const validation = validateBatchInput(formValues, product);
      if (!validation.valid) {
        showMessageModal(validation.message);
        return false;
      }

      const { nStock, nCost } = validation.parsed;
      if (requiresDocumentedReceipt(product) && getPharmacyClassification(product).kind === 'other'
        && nStock > Number(batchToEdit?.stock ?? 0)) {
        showMessageModal('Crea el lote en cero. Para recibir unidades usa Agregar existencia.');
        return false;
      }
      const batchId = isEditing ? batchToEdit.id : generateID('batch');
      const totalCosto = nCost * nStock;
      const currentProductPrice = Number(product?.price ?? 0);
      const requestedPrice = Number(formValues.price);
      const hasProductPriceChange = !isCommercialVariant
        && isProductPriceEditing
        && requestedPrice !== currentProductPrice;

      if (hasProductPriceChange && requestedPrice < nCost) {
        const confirmed = await showConfirmModal(
          `El nuevo precio de venta ($${requestedPrice.toFixed(2)}) es menor que el costo de este lote ($${nCost.toFixed(2)}).\n\nEsto podría generar una venta con pérdida.\n\n¿Deseas guardar este precio de todas formas?`,
          {
            title: 'Precio menor al costo',
            confirmButtonText: 'Guardar de todas formas',
            cancelButtonText: 'Revisar precio'
          }
        );
        if (!confirmed) return false;
      }

      let paymentInfo = null;

      // La validación de fondos y la ejecución del pago siguen en el flujo financiero existente.
      if (formValues.pagadoDeCaja && !isEditing) {
        if (!cajaActual || cajaActual.estado !== 'abierta') {
          showMessageModal('Operación denegada: La caja está cerrada.');
          return false;
        }

        paymentInfo = {
          cajaId: cajaActual.id,
          monto: totalCosto,
          concepto: `Compra Stock: ${product.name} (x${nStock})`
        };
      }

      const userSku = String(formValues.sku || '').trim();
      if (userSku) {
        let isDuplicate = false;
        if (isApparelVariant) {
          try {
            const conflicts = await productLocalRepository.findSkuConflicts(userSku, {
              excludeBatchIds: isEditing ? [batchId] : []
            });
            isDuplicate = conflicts.length > 0;
          } catch {
            showMessageModal('No se pudo comprobar si el SKU está en uso. Inténtalo de nuevo.');
            return false;
          }
        } else {
          try {
            const existingProduct = await productsRepository.searchProductBySKU(userSku);
            isDuplicate = Boolean(existingProduct && (!isEditing || existingProduct.batchId !== batchToEdit.id));
          } catch {
            showMessageModal('No se pudo comprobar si el SKU está en uso. Inténtalo de nuevo.');
            return false;
          }
        }

        if (isDuplicate) {
          showMessageModal(`El SKU "${userSku}" ya está en uso.`);
          return false;
        }
      }

      let finalSku = null;
      if (isApparelVariant && !isEditing && !userSku) {
        for (let attempt = 0; attempt < 16; attempt += 1) {
          const candidate = generateAutoSku(batchId, attempt);
          try {
            const conflicts = await productLocalRepository.findSkuConflicts(candidate, {
              excludeBatchIds: isEditing ? [batchId] : []
            });
            if (!conflicts.length) {
              finalSku = candidate;
              break;
            }
          } catch {
            showMessageModal('No se pudo comprobar si el SKU está en uso. Inténtalo de nuevo.');
            return false;
          }
        }
        if (!finalSku) {
          showMessageModal('No se pudo generar un SKU único para esta variante. Inténtalo de nuevo.');
          return false;
        }
      } else if (userSku) {
        finalSku = userSku;
      } else if (isEditing) {
        finalSku = batchToEdit?.sku || null;
      } else if (features?.hasVariants) {
        finalSku = generateAutoSku(batchId);
      }

      const batchData = buildBatchPayload({
        batchToEdit,
        batchId,
        product,
        values: formValues,
        parsed: validation.parsed,
        features,
        finalSku,
        businessTimeZone,
        isApparelVariant,
        isProductPriceEditing
      });

      const saveResult = await onSave(batchData, paymentInfo, isEditing);
      const isSuccess = typeof saveResult === 'object' ? saveResult.success : saveResult;
      if (!isSuccess) return false;
      savePersisted = true;

      const rawMaterialsCost = typeof saveResult === 'object' ? (saveResult.rawMaterialsCost || 0) : 0;
      const oldTotalValue = isEditing ? (batchToEdit.cost * batchToEdit.stock) : 0;
      const newTotalValue = nCost * nStock;
      const valueDifference = (newTotalValue - oldTotalValue) - rawMaterialsCost;

      try {
        await adjustInventoryValue(valueDifference);
      } catch (error) {
        Logger.error('No se pudo confirmar el ajuste de valor después de guardar el lote:', error);
        showMessageModal('El lote ya quedó guardado, pero no se pudo confirmar el ajuste de valor del inventario. No repitas el registro; revisa el resumen antes de continuar.');
        finishForm();
        return true;
      }

      finishForm();
      return true;
    } catch (error) {
      Logger.error(error);
      if (savePersisted) {
        showMessageModal('El lote ya quedó guardado. Falló una actualización posterior; no repitas el registro y revisa el resumen del inventario.');
        finishForm();
        return true;
      }
      showMessageModal(`Error: ${error.message}`);
      return false;
    } finally {
      saveInProgressRef.current = false;
      setIsSaving(false);
    }
  }, [
    adjustInventoryValue,
    batchToEdit,
    businessTimeZone,
    cajaActual,
    features,
    formValues,
    isApparelVariant,
    generateAutoSku,
    isEditing,
    isCommercialVariant,
    isProductPriceEditing,
    onClose,
    onSave,
    product
  ]);

  return {
    formValues,
    isEditing,
    firstInputRef,
    tallaInputRef,
    setFieldValue,
    isProductPriceEditing,
    startProductPriceEditing,
    cancelProductPriceEditing,
    isSaving,
    handleProcessSave
  };
}
