import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getProductFormDefaults } from '../config/productFormDefaults';
import { normalizeProductRubro } from '../config/productRubroConfig';
import { buildProductFormPayload } from '../domain/buildProductFormPayload';
import { buildApparelVariantDelta, rebaseApparelVariantSnapshot } from '../domain/buildApparelVariantDelta';
import { normalizeProduceSaleConfiguration, toNumber } from '../domain/productFormNormalization';
import { calculateFractionedUnitCost, formatProductSaleMargin, getProductMarginError } from '../domain/fractionedPricing';
import { validateProductForm } from '../domain/validateProductForm';
import { findLocalBarcodeConflicts } from '../../../../services/db/products';
import { normalizeBarcodeKey } from '../../../../services/products/productMapper';
import { getSaleTypeForIngredientUnit, normalizeIngredientUnit } from '../../../../utils/ingredientConfiguration';
import { compressImage, generateID } from '../../../../services/utils';
import { queryBatchesByProductIdAndActive } from '../../../../services/database';
import { resolveProductFormRubro } from '../../../../services/products/productDomainPolicy';
import Logger from '../../../../services/Logger';
import toast from 'react-hot-toast';
import { getImageSelectionMessage, validateImageSelection } from '../../../../services/storage/imageSelectionValidation';

const PRODUCT_SAVE_UNCERTAIN_CODES = new Set([
  'PRODUCT_SAVE_RESULT_MISSING',
  'PRODUCT_SYNC_CONFIRMATION_MISSING',
  'PRODUCT_CATEGORY_CONFIRMATION_MISSING',
  'PRODUCT_CATEGORY_NOT_CONFIRMED'
]);

const getProductSaveCode = (result, fallback) => {
  const candidate = result?.code || result?.error?.code;
  return typeof candidate === 'string' && /^[A-Z0-9_]{1,64}$/.test(candidate)
    ? candidate
    : fallback;
};

const getProductSaveMessage = (result) => (
  (typeof result?.message === 'string' && result.message.trim())
  || (typeof result?.error?.message === 'string' && result.error.message.trim())
  || ''
);

const LOCAL_BARCODE_DUPLICATE_MESSAGE = 'Este código ya pertenece a otro producto.';
const LOCAL_BARCODE_LOOKUP_MESSAGE = 'No se pudo comprobar el código localmente. Inténtalo de nuevo.';

const getEffectiveVariantConflictIdentity = (values, activeRubro) => {
  if (activeRubro !== 'apparel' || !values?.hasVariants || !Array.isArray(values.quickVariants)) return '';
  const identities = values.quickVariants
    .filter((variant) => variant?.talla && variant?.color)
    .map((variant) => [
      String(variant.sku || '').trim().toUpperCase(),
      String(variant.talla).trim(),
      String(variant.color).trim()
    ])
    .sort((left, right) => left.join('\u0000').localeCompare(right.join('\u0000')));
  return identities.length ? JSON.stringify(identities) : '';
};

const comparableValues = (values) => JSON.stringify(values, (_key, value) => {
  if (typeof File !== 'undefined' && value instanceof File) return `file:${value.name}:${value.size}:${value.lastModified}`;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return `blob:${value.size}:${value.type}`;
  return value;
});
const EMPTY_FORM_ERRORS = { fieldErrors: {}, globalErrors: [] };

export function useProductFormV2({ activeRubro, capabilities, productToEdit, initialDraftValues = null, onSave } = {}) {
  const normalizedRubro = resolveProductFormRubro({ activeRubro, productToEdit }).value
    || (productToEdit?.id ? null : normalizeProductRubro(activeRubro));
  const productCost = productToEdit?.cost;
  const productPrice = productToEdit?.price;
  const getDefaults = useCallback(() => {
    const defaults = getProductFormDefaults({ activeRubro: normalizedRubro, capabilities, productToEdit });
    return productToEdit?.id ? defaults : { ...defaults, id: defaults.id || generateID('prod') };
  }, [normalizedRubro, capabilities, productToEdit]);
  const initialDefaults = useMemo(getDefaults, [getDefaults]);
  const [values, setValues] = useState(() => (
    initialDraftValues ? { ...initialDefaults, ...initialDraftValues } : initialDefaults
  ));
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const [showLocalValidation, setShowLocalValidation] = useState(false);
  const [externalFieldErrors, setExternalFieldErrors] = useState({});
  const [externalFieldErrorCauses, setExternalFieldErrorCauses] = useState({});
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [isProcessingImage, setIsProcessingImage] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState(null);
  const submitInFlightRef = useRef(false);
  const [barcodeMatches, setBarcodeMatches] = useState([]);
  const [barcodeLookupFailed, setBarcodeLookupFailed] = useState(false);
  const [barcodeCheckError, setBarcodeCheckError] = useState(null);
  const [cloudBarcodeConflict, setCloudBarcodeConflict] = useState(false);
  const [rebasedProduct, setRebasedProduct] = useState(null);
  const blobUrlRef = useRef(null);
  const imageProcessingGenerationRef = useRef(0);
  const initialValuesRef = useRef(comparableValues(initialDefaults));
  const originalApparelBatchesRef = useRef([]);
  const localErrors = useMemo(() => (showLocalValidation
    ? validateProductForm(values, { activeRubro: normalizedRubro, isEditing: Boolean(productToEdit?.id), productToEdit })
    : EMPTY_FORM_ERRORS), [normalizedRubro, productToEdit, showLocalValidation, values]);
  const variantConflictIdentity = getEffectiveVariantConflictIdentity(values, normalizedRubro);
  const applicableExternalFieldErrors = useMemo(() => {
    const applicable = { ...externalFieldErrors };
    const variantCause = externalFieldErrorCauses.quickVariants;
    if (applicable.quickVariants && variantCause?.kind === 'apparel-sku'
      && (!variantConflictIdentity || variantConflictIdentity !== variantCause.identity)) {
      delete applicable.quickVariants;
    }
    if (barcodeCheckError && !applicable.barcode) {
      applicable.barcode = barcodeCheckError.message;
    }
    return applicable;
  }, [barcodeCheckError, externalFieldErrorCauses, externalFieldErrors, variantConflictIdentity]);
  const errors = useMemo(() => {
    const fieldErrors = { ...localErrors.fieldErrors, ...applicableExternalFieldErrors };
    const globalErrors = [...localErrors.globalErrors];
    if (Object.keys(applicableExternalFieldErrors).length && !globalErrors.length) {
      globalErrors.push('Revisa los campos marcados antes de guardar.');
    }
    return { fieldErrors, globalErrors };
  }, [applicableExternalFieldErrors, localErrors]);

  const clearExternalErrors = useCallback((fields) => {
    if (!fields.length) return;
    setExternalFieldErrors((previous) => {
      if (!fields.some((field) => Object.prototype.hasOwnProperty.call(previous, field))) return previous;
      const next = { ...previous };
      fields.forEach((field) => { delete next[field]; });
      return next;
    });
    setExternalFieldErrorCauses((previous) => {
      if (!fields.some((field) => Object.prototype.hasOwnProperty.call(previous, field))) return previous;
      const next = { ...previous };
      fields.forEach((field) => { delete next[field]; });
      return next;
    });
  }, []);

  const clearAllExternalErrors = useCallback(() => {
    setExternalFieldErrors({});
    setExternalFieldErrorCauses({});
    setBarcodeCheckError(null);
    setBarcodeMatches([]);
    setBarcodeLookupFailed(false);
    setCloudBarcodeConflict(false);
  }, []);

  const recordExternalErrors = useCallback((fieldErrors, causes = {}) => {
    setExternalFieldErrors((previous) => ({ ...previous, ...fieldErrors }));
    setExternalFieldErrorCauses((previous) => {
      const next = { ...previous };
      Object.keys(fieldErrors).forEach((field) => {
        if (causes[field]) next[field] = causes[field];
        else delete next[field];
      });
      return next;
    });
    setValidationAttempt((revision) => revision + 1);
  }, []);

  useEffect(() => {
    if (!externalFieldErrors.quickVariants || externalFieldErrorCauses.quickVariants?.kind !== 'apparel-sku') return;
    if (!variantConflictIdentity || variantConflictIdentity !== externalFieldErrorCauses.quickVariants.identity) {
      clearExternalErrors(['quickVariants']);
    }
  }, [clearExternalErrors, externalFieldErrorCauses.quickVariants, externalFieldErrors.quickVariants, variantConflictIdentity]);

  useEffect(() => {
    setSaveOutcome((previous) => (previous?.kind === 'success' ? null : previous));
  }, [values]);

  useEffect(() => { setRebasedProduct(null); }, [productToEdit?.id]);

  const effectiveProductToEdit = rebasedProduct || productToEdit;

  useEffect(() => {
    originalApparelBatchesRef.current = [];
    if (!productToEdit?.id || normalizedRubro !== 'apparel') return undefined;
    let cancelled = false;
    queryBatchesByProductIdAndActive(productToEdit.id)
      .then((batches) => {
        if (cancelled || !Array.isArray(batches)) return;
        const quickVariants = batches
          .filter((batch) => batch.attributes?.talla || batch.attributes?.color)
          .map((batch) => ({
            id: batch.id,
            serverVersion: batch.serverVersion,
            createdAt: batch.createdAt,
            syncStatus: batch.syncStatus,
            lastSyncedAt: batch.lastSyncedAt,
            isExistingVariant: true,
            talla: batch.attributes?.talla || '', color: batch.attributes?.color || '', sku: batch.sku || '',
            stock: batch.stock ?? 0, cost: batch.cost ?? productCost ?? 0, price: batch.price ?? productPrice ?? 0
          }));
        originalApparelBatchesRef.current = quickVariants.map((variant) => ({ ...variant }));
        if (!quickVariants.length) return;
        setValues((previous) => {
          const next = { ...previous, hasVariants: true, quickVariants };
          initialValuesRef.current = comparableValues(next);
          return next;
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [normalizedRubro, productCost, productPrice, productToEdit?.id]);

  useEffect(() => () => {
    imageProcessingGenerationRef.current += 1;
    if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
  }, []);
  useEffect(() => {
    const key = normalizeBarcodeKey(values.barcode);
    const unchanged = productToEdit?.id && key === normalizeBarcodeKey(productToEdit.barcode);
    if (!key || unchanged) {
      setBarcodeMatches([]);
      setBarcodeLookupFailed(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      findLocalBarcodeConflicts(key, productToEdit?.id || null).then((matches) => {
        if (cancelled) return;
        setBarcodeMatches(matches);
        setBarcodeLookupFailed(false);
        setBarcodeCheckError((previous) => (previous?.kind === 'lookup' ? null : previous));
      }).catch(() => {
        if (cancelled) return;
        setBarcodeMatches([]);
        setBarcodeLookupFailed(true);
      });
    }, 220);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [values.barcode, productToEdit?.id, productToEdit?.barcode]);

  const setField = useCallback((field, value) => {
    setValues((previous) => ({ ...previous, [field]: value }));
    if (field === 'barcode') {
      const barcodeChanged = normalizeBarcodeKey(valuesRef.current.barcode) !== normalizeBarcodeKey(value);
      if (barcodeChanged) {
        clearExternalErrors(['barcode']);
        setBarcodeCheckError(null);
        setBarcodeMatches([]);
        setBarcodeLookupFailed(false);
        setCloudBarcodeConflict(false);
      }
      return;
    }
    if (field !== 'quickVariants') clearExternalErrors([field]);
  }, [clearExternalErrors]);
  const setFields = useCallback((next) => {
    setValues((previous) => ({ ...previous, ...next }));
    clearExternalErrors(Object.keys(next || {}).filter((field) => field !== 'quickVariants'));
  }, [clearExternalErrors]);
  const setComposition = useCallback((compositionIngredients) => {
    setValues((previous) => ({
      ...previous,
      compositionIngredients,
      compositionTouched: true
    }));
    clearExternalErrors(['compositionIngredients']);
  }, [clearExternalErrors]);
  const updateComposition = useCallback((updateValues) => {
    if (typeof updateValues !== 'function') return;
    setValues((previous) => {
      const next = updateValues(previous);
      if (!next || typeof next !== 'object' || next === previous) return previous;
      return { ...next, compositionTouched: true };
    });
    clearExternalErrors(['compositionIngredients']);
  }, [clearExternalErrors]);
  const setSaleMode = useCallback((saleMode) => setValues((previous) => {
    const nextSaleMode = saleMode === 'bulk' ? 'bulk' : (saleMode === 'fractioned' ? 'fractioned' : 'unit');
    const currentUnit = previous.unit || 'pza';
    const unit = nextSaleMode === 'bulk' && currentUnit === 'pza'
      ? 'kg'
      : ((nextSaleMode === 'unit' || nextSaleMode === 'fractioned') && previous.saleMode === 'bulk' ? 'pza' : currentUnit);
    return {
      ...previous,
      saleMode: nextSaleMode,
      saleType: nextSaleMode === 'bulk' ? 'bulk' : 'unit',
      unit,
      conversionFactor: { ...previous.conversionFactor, enabled: nextSaleMode === 'fractioned' }
    };
  }), []);
  const setProduceSaleMode = useCallback((saleMode) => setValues((previous) => ({
    ...previous,
    ...normalizeProduceSaleConfiguration({ saleMode, saleType: saleMode, unit: previous.unit }),
    conversionFactor: { ...previous.conversionFactor, enabled: false }
  })), []);
  const setRestaurantType = useCallback((restaurantType) => setValues((previous) => {
    const isIngredient = restaurantType === 'ingredient';
    const ingredientUnit = normalizeIngredientUnit(previous.unit);
    return {
      ...previous,
      restaurantType,
      productType: isIngredient ? 'ingredient' : 'sellable',
      price: isIngredient ? 0 : previous.price,
      margin: isIngredient ? '' : previous.margin,
      unit: isIngredient ? ingredientUnit : previous.unit,
      saleType: isIngredient ? getSaleTypeForIngredientUnit(ingredientUnit) : previous.saleType,
      trackStock: restaurantType === 'dish' ? false : (isIngredient ? true : previous.trackStock)
    };
  }), []);
  const setBatchSummary = useCallback((batchSummary) => setValues((previous) => ({
    ...previous,
    batchSummary,
    supplier: previous.supplier || batchSummary?.supplier || ''
  })), []);
  const setExpirationMode = useCallback((expirationMode) => setValues((previous) => ({ ...previous, expirationMode, ...(expirationMode === 'NONE' ? { expiryDate: '', shelfLifeValue: '', shelfLifeUnit: 'days', manufacturerBatchId: '' } : expirationMode === 'STRICT' ? { shelfLifeValue: '', shelfLifeUnit: 'days' } : { expiryDate: '', manufacturerBatchId: '' }) })), []);
  const setTrackStock = useCallback((trackStock) => setValues((previous) => ({ ...previous, trackStock, ...(trackStock ? {} : { expirationMode: 'NONE', expiryDate: '', shelfLifeValue: '', manufacturerBatchId: '' }) })), []);
  useEffect(() => {
    const purchaseCost = values.conversionFactor?.purchaseCost;
    const factor = values.conversionFactor?.factor;
    if (values.saleMode !== 'fractioned') return;
    const unitCost = calculateFractionedUnitCost({ purchaseCost, factor });
    if (unitCost <= 0) return;
    setValues((previous) => {
      const nextMargin = getProductMarginError(previous.margin)
        ? previous.margin
        : formatProductSaleMargin(unitCost, previous.price);
      if (toNumber(previous.cost) === unitCost && previous.margin === nextMargin) return previous;
      return { ...previous, cost: unitCost, margin: nextMargin };
    });
  }, [values.conversionFactor?.factor, values.conversionFactor?.purchaseCost, values.price, values.saleMode]);
  const changeRubro = useCallback((nextRubro, destinationCapabilities = capabilities) => {
    const nextNormalizedRubro = normalizeProductRubro(nextRubro);
    if (nextNormalizedRubro === normalizedRubro) return;
    const defaults = getProductFormDefaults({
      activeRubro: nextNormalizedRubro,
      capabilities: destinationCapabilities,
      productToEdit
    });
    setValues((previous) => {
      const sharedFields = [
        'id', 'name', 'barcode', 'categoryId', 'description', 'image', 'imagePreview',
        'imageUploadSource', 'imageRemoved', 'cost', 'price', 'margin'
      ];
      const sharedValues = Object.fromEntries(sharedFields
        .filter((field) => Object.prototype.hasOwnProperty.call(previous, field))
        .map((field) => [field, previous[field]]));
      return {
        ...defaults,
        ...sharedValues,
        id: previous.id || defaults.id,
        rubroContext: nextNormalizedRubro
      };
    });
    clearExternalErrors(['quickVariants']);
    setSaveOutcome(null);
  }, [capabilities, clearExternalErrors, normalizedRubro, productToEdit]);
  const changeCost = useCallback((cost) => setValues((previous) => ({
    ...previous, cost,
    margin: getProductMarginError(previous.margin) ? previous.margin : formatProductSaleMargin(cost, previous.price)
  })), []);
  const changePrice = useCallback((price) => setValues((previous) => ({
    ...previous, price, margin: formatProductSaleMargin(previous.cost, price)
  })), []);
  const changeMargin = useCallback((margin) => setValues((previous) => {
    if (String(margin ?? '').trim() === '' || getProductMarginError(margin)) return { ...previous, margin };
    const cost = toNumber(previous.cost);
    if (cost <= 0) return { ...previous, margin };
    const price = cost / (1 - Number(margin) / 100);
    return { ...previous, margin, price: Number.isFinite(price) ? price.toFixed(2) : '' };
  }), []);
  const setImage = useCallback(async (file) => {
    if (file === undefined) return false;
    const generation = imageProcessingGenerationRef.current + 1;
    imageProcessingGenerationRef.current = generation;
    if (file === null) {
      setIsProcessingImage(false);
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
      setFields({ image: null, imagePreview: null, imageUploadSource: null, imageRemoved: true });
      return true;
    }
    const selection = validateImageSelection(file);
    if (!selection.valid) {
      setIsProcessingImage(false);
      toast.error(getImageSelectionMessage(selection.code, selection));
      return false;
    }
    setIsProcessingImage(true);
    try {
      const compressed = await compressImage(file);
      if (generation !== imageProcessingGenerationRef.current) return false;
      const nextPreview = URL.createObjectURL(compressed);
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = nextPreview;
      // Keep the original file for Cloud transfer while storing the optimized
      // Blob locally. A failed replacement leaves the old preview untouched.
      setFields({ image: compressed, imagePreview: nextPreview, imageUploadSource: file, imageRemoved: false });
      return true;
    } catch {
      if (generation === imageProcessingGenerationRef.current) {
        toast.error('No se pudo procesar la imagen. Elige otra JPG, PNG o WebP e intenta de nuevo.');
      }
      return false;
    } finally {
      if (generation === imageProcessingGenerationRef.current) setIsProcessingImage(false);
    }
  }, [setFields]);
  const payload = useMemo(() => {
    const next = buildProductFormPayload(values, { activeRubro: normalizedRubro, productToEdit: effectiveProductToEdit });
    if (normalizedRubro === 'apparel' && effectiveProductToEdit?.id) {
      next.apparelVariantDelta = buildApparelVariantDelta(originalApparelBatchesRef.current, next.quickVariants);
    }
    return next;
  }, [values, normalizedRubro, effectiveProductToEdit]);
  const isDirty = comparableValues(values) !== initialValuesRef.current;
  const markClean = useCallback((nextValues) => { initialValuesRef.current = comparableValues(nextValues); }, []);
  const submit = useCallback(async ({ resetAfterSave = false } = {}) => {
    if (isSaving || submitInFlightRef.current) return false;
    submitInFlightRef.current = true;
    try {
      const nextErrors = validateProductForm(values, { activeRubro: normalizedRubro, isEditing: Boolean(productToEdit?.id), productToEdit });
      if (nextErrors.globalErrors.length || Object.keys(nextErrors.fieldErrors).length) {
        setShowLocalValidation(true);
        setValidationAttempt((revision) => revision + 1);
        return false;
      }
      const unchanged = productToEdit?.id
        && normalizeBarcodeKey(payload.barcode) === normalizeBarcodeKey(productToEdit.barcode);
      try {
        const matches = (!normalizeBarcodeKey(payload.barcode) || unchanged)
          ? []
          : await findLocalBarcodeConflicts(payload.barcode, productToEdit?.id || null);
        setBarcodeMatches(matches);
        setBarcodeLookupFailed(false);
        setBarcodeCheckError(matches.length
          ? { kind: 'duplicate', message: LOCAL_BARCODE_DUPLICATE_MESSAGE }
          : null);
        if (matches.length) {
          setValidationAttempt((revision) => revision + 1);
          return false;
        }
      } catch {
        setBarcodeLookupFailed(true);
        setBarcodeCheckError({ kind: 'lookup', message: LOCAL_BARCODE_LOOKUP_MESSAGE });
        setValidationAttempt((revision) => revision + 1);
        return false;
      }
      setSaveOutcome(null);
      setIsSaving(true);
      try {
        const options = { intent: resetAfterSave ? 'save_and_add_another' : 'save', keepFormOpen: resetAfterSave, source: 'product-form-v2' };
        const result = await onSave?.(payload, effectiveProductToEdit || { id: payload.id, isNew: true }, options);
        if (result?.success === false && ['APPAREL_DUPLICATE_SKU', 'APPAREL_SKU_CHECK_FAILED', 'DUPLICATE_SKU'].includes(result.code)) {
          Logger.warn('[Products] Guardado V2 rechazado por SKU.', {
            stage: 'form_on_save_result',
            code: getProductSaveCode(result, 'PRODUCT_VARIANT_SKU_REJECTED')
          });
          recordExternalErrors({ quickVariants: result.message || 'No se pudo guardar el SKU de la variante.' }, {
            quickVariants: { kind: 'apparel-sku', identity: variantConflictIdentity }
          });
          return false;
        }
        if (result?.success === false && ['DUPLICATE_BARCODE', 'DUPLICATE_PRODUCT_KEY'].includes(result.code || result.error?.code)) {
          const code = result.code || result.error?.code;
          Logger.warn('[Products] Guardado V2 rechazado por código duplicado.', {
            stage: 'form_on_save_result',
            code: getProductSaveCode(result, 'DUPLICATE_PRODUCT_KEY')
          });
          if (code === 'DUPLICATE_PRODUCT_KEY' && normalizedRubro === 'apparel' && values.hasVariants) {
            recordExternalErrors({
              ...(payload.barcode ? { barcode: 'Cloud detectó un código de barras o SKU duplicado.' } : {}),
              quickVariants: result.message || 'Cloud detectó un SKU duplicado entre las variantes.'
            }, {
              quickVariants: { kind: 'apparel-sku', identity: variantConflictIdentity }
            });
            return false;
          }
          const matches = await findLocalBarcodeConflicts(payload.barcode, productToEdit?.id || null).catch(() => []);
          setBarcodeMatches(matches);
          setCloudBarcodeConflict(matches.length === 0);
          recordExternalErrors({ barcode: 'Este código de barras ya está registrado.' });
          return false;
        }
        if (result?.cancelled) {
          setSaveOutcome({
            kind: 'cancelled',
            message: result.message || 'Guardado cancelado. Conservamos los cambios del formulario.'
          });
          return false;
        }
        if (result?.partial) {
          originalApparelBatchesRef.current = rebaseApparelVariantSnapshot(
            originalApparelBatchesRef.current,
            values.quickVariants,
            result.appliedVariants
          );
          const cloudProduct = result.productRebase || {};
          const cloudVersion = cloudProduct.serverVersion ?? cloudProduct.server_version;
          if (cloudVersion !== null && cloudVersion !== undefined) {
            setRebasedProduct({ ...effectiveProductToEdit, serverVersion: cloudVersion });
          }
          if (!result.errorPresented) {
            setSaveOutcome({
              kind: 'warning',
              message: getProductSaveMessage(result) || 'El producto se guardó parcialmente. Conservamos el borrador para que puedas revisar los cambios pendientes.'
            });
          }
          return result;
        }
        if (result?.errorPresented) return false;
        if (result?.success === false) {
          const code = getProductSaveCode(result, 'PRODUCT_SAVE_REJECTED_UNREPORTED');
          const uncertain = PRODUCT_SAVE_UNCERTAIN_CODES.has(code);
          Logger.warn('[Products] Guardado V2 rechazado sin mensaje previo.', {
            stage: 'form_on_save_result',
            code
          });
          setSaveOutcome({
            kind: uncertain ? 'warning' : 'error',
            message: uncertain
              ? `Cloud no confirmó el resultado. Conservamos el borrador; verifica el catálogo antes de volver a guardar. Código: ${code}.`
              : getProductSaveMessage(result) || `No se confirmó el guardado. Conservamos el borrador. Código: ${code}.`
          });
          return false;
        }
        const confirmedSave = result === true || result?.success === true;
        if (!confirmedSave) {
          const resultMissing = result === null || result === undefined;
          const code = resultMissing
            ? 'PRODUCT_SAVE_RESULT_MISSING'
            : getProductSaveCode(result, 'PRODUCT_SAVE_RESULT_UNRECOGNIZED');
          const uncertain = resultMissing
            || result?.success !== false
            || PRODUCT_SAVE_UNCERTAIN_CODES.has(code);
          const resultReason = uncertain && !PRODUCT_SAVE_UNCERTAIN_CODES.has(code)
            ? getProductSaveMessage(result)
            : '';
          Logger.warn('[Products] Guardado V2 sin confirmación reconocida.', {
            stage: resultMissing ? 'form_on_save_result' : 'form_save_result_validation',
            code
          });
          setSaveOutcome({
            kind: uncertain ? 'warning' : 'error',
            message: uncertain
              ? `${resultReason ? `${resultReason} ` : ''}No recibimos confirmación del guardado. Conservamos el borrador; verifica el catálogo antes de volver a guardar. Código: ${code}.`
              : getProductSaveMessage(result) || `No se confirmó el guardado. Conservamos el borrador. Código: ${code}.`
          });
          return false;
        }
        clearAllExternalErrors();
        if (normalizedRubro === 'apparel' && effectiveProductToEdit?.id && result?.appliedVariants) {
          const rebasedVariants = rebaseApparelVariantSnapshot(
            originalApparelBatchesRef.current,
            values.quickVariants,
            result.appliedVariants
          );
          originalApparelBatchesRef.current = rebasedVariants.map((variant) => ({ ...variant }));
          const nextValues = { ...values, quickVariants: rebasedVariants };
          setValues(nextValues);
          markClean(nextValues);
          if (!result.messageHandled) {
            setSaveOutcome({
              kind: result.pending ? 'warning' : 'success',
              message: getProductSaveMessage(result) || (result.pending
                ? 'Producto guardado localmente. La sincronización sigue pendiente.'
                : 'Producto guardado.')
            });
          }
          return result;
        }
        if (resetAfterSave && !productToEdit) {
          const next = getDefaults();
          setValues(next);
          markClean(next);
          setShowLocalValidation(false);
        } else {
          markClean(values);
        }
        if (!resetAfterSave && !result?.messageHandled) {
          setSaveOutcome({
            kind: result?.pending ? 'warning' : 'success',
            message: getProductSaveMessage(result) || (result?.pending
              ? 'Producto guardado localmente. La sincronización sigue pendiente.'
              : 'Producto guardado.')
          });
        }
        return result;
      } catch (error) {
        const code = getProductSaveCode(error, 'PRODUCT_SAVE_CALLBACK_THROWN');
        Logger.warn('[Products] La respuesta del guardado V2 no pudo completarse.', {
          stage: 'form_on_save_exception',
          code
        });
        setSaveOutcome({
          kind: 'warning',
          message: `No pudimos confirmar el resultado del guardado. Conservamos el borrador; verifica el catálogo antes de volver a guardar. Código: ${code}.`
        });
        return false;
      } finally { setIsSaving(false); }
    } finally {
      submitInFlightRef.current = false;
    }
  }, [clearAllExternalErrors, effectiveProductToEdit, getDefaults, isSaving, markClean, normalizedRubro, onSave, payload, productToEdit, recordExternalErrors, values, variantConflictIdentity]);
  return { values, errors, validationAttempt, isSaving, isProcessingImage, isDirty, saveOutcome, barcodeMatches, barcodeLookupFailed, cloudBarcodeConflict, setField, setFields, setComposition, updateComposition, setSaleMode, setProduceSaleMode, setRestaurantType, setBatchSummary, setTrackStock, setExpirationMode, changeRubro, changeCost, changePrice, changeMargin, setImage, payload, submit };
}
