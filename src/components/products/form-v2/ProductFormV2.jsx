import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PackagePlus } from 'lucide-react';
import ScannerModal from '../../scanner/ScannerModal';
import RecipeBuilderModal from '../RecipeBuilderModal';
import WholesaleManagerModal from '../WholesaleManagerModal';
import { CANONICAL_BUSINESS_TYPES, resolveBusinessType, resolveBusinessTypes } from '../../../utils/businessType';
import { useFeatureConfig } from '../../../hooks/useFeatureConfig';
import { usePhysicalBarcodeScanner } from '../../../hooks/scanner/usePhysicalBarcodeScanner';
import { getProductRubroConfig, normalizeProductRubro } from './config/productRubroConfig';
import {
  getPersistedProductRubro,
  resolveProductFormRubro,
  UNKNOWN_PRODUCT_RUBRO
} from '../../../services/products/productDomainPolicy';
import { useProductFormV2 } from './hooks/useProductFormV2';
import ProductCoreFields from './components/ProductCoreFields';
import ProductTypeSelector from './components/ProductTypeSelector';
import PharmacyArticleKindField from './rubros/PharmacyArticleKindField';
import GrocerySaleSetupFields from './components/GrocerySaleSetupFields';
import ProduceSaleSetupFields from './components/ProduceSaleSetupFields';
import ProductPricingFields from './components/ProductPricingFields';
import ProductInventoryFields from './components/ProductInventoryFields';
import ProductDetailsAccordion from './components/ProductDetailsAccordion';
import ProductFormAccordion from './components/ProductFormAccordion';
import ProductFormSummary from './components/ProductFormSummary';
import ProductFormActions from './components/ProductFormActions';
import { getPharmacyClassification } from '../../../utils/pharmacyClassification';
import GroceryProductFields from './rubros/GroceryProductFields';
import HardwareProductFields from './rubros/HardwareProductFields';
import ProduceProductFields from './rubros/ProduceProductFields';
import ApparelProductFields from './rubros/ApparelProductFields';
import PharmacyProductFields from './rubros/PharmacyProductFields';
import RestaurantProductFields from './rubros/RestaurantProductFields';
import GeneralProductFields from './rubros/GeneralProductFields';
import './ProductFormV2.css';

const RUBRO_FIELDS = {
  abarrotes: GroceryProductFields,
  hardware: HardwareProductFields,
  'verduleria/fruteria': ProduceProductFields,
  apparel: ApparelProductFields,
  farmacia: PharmacyProductFields,
  food_service: RestaurantProductFields,
  otro: GeneralProductFields
};

const ERROR_TARGETS = {
  name: 'product-v2-name', barcode: 'product-v2-barcode', cost: 'product-v2-cost', margin: 'product-v2-margin',
  price: 'product-v2-price', stock: 'product-v2-stock', minStock: 'product-v2-min-stock',
  maxStock: 'product-v2-max-stock', location: 'product-v2-location', purchaseUnit: 'product-v2-purchase-unit',
  conversionFactor: 'product-v2-factor', purchaseCost: 'product-v2-purchase-cost',
  expirationMode: 'product-v2-expiration-mode', expiryDate: 'product-v2-expiry', shelfLifeValue: 'product-v2-shelf-life',
  manufacturerBatchId: 'product-v2-batch', pharmacyKind: 'product-v2-pharmacyKind',
  compositionIngredients: 'product-v2-composition-amount-0', commercialPresentation: 'product-v2-packageType',
  dosageFormCode: 'product-v2-dosageFormCode', sanitaryFraction: 'product-v2-sanitaryFraction',
  isAntibiotic: 'product-v2-is-antibiotic', quickVariants: 'product-v2-variants', recipe: 'product-v2-recipe',
  categoryId: 'product-v2-category', description: 'product-v2-description'
};

const ERROR_ACCORDIONS = {
  maxStock: 'alerts', location: 'alerts', categoryId: 'details', description: 'details',
  dosageFormCode: 'pharmacyData',
  compositionIngredients: 'pharmacyComposition', commercialPresentation: 'pharmacyComposition',
  sanitaryFraction: 'pharmacySanitary', isAntibiotic: 'pharmacySanitary',
  expirationMode: 'pharmacyExpiration', expiryDate: 'pharmacyExpiration', shelfLifeValue: 'pharmacyExpiration',
  manufacturerBatchId: 'pharmacyExpiration', quickVariants: 'variants', recipe: 'rubroDetails'
};

const ERROR_FALLBACKS = {
  commercialPresentation: 'product-v2-packageType', conversionFactor: 'product-v2-factor',
  compositionIngredients: 'product-v2-composition-add', quickVariants: 'product-v2-variants', recipe: 'product-v2-recipe'
};

const SHARED_DRAFT_FIELDS = [
  'name', 'barcode', 'categoryId', 'description', 'image', 'imagePreview',
  'imageUploadSource', 'imageRemoved', 'cost', 'price', 'margin'
];

const readKnownRubro = (value) => {
  const resolution = resolveBusinessType(value);
  return resolution.status === 'known' || resolution.status === 'explicit_other'
    ? resolution.value : null;
};

const resolveRubroOptions = (value) => resolveBusinessTypes(value)
  .filter(({ status }) => status === 'known' || status === 'explicit_other')
  .map(({ value: rubro }) => rubro);

const resolveDraftValues = ({ draft, activeRubro, rubros, productToEdit }) => {
  if (!draft || typeof draft !== 'object') return null;

  const draftRubro = readKnownRubro(draft.rubroContext);
  const productRubro = productToEdit?.id
    ? resolveProductFormRubro({ productToEdit }).value
    : readKnownRubro(getPersistedProductRubro(productToEdit));
  const contextIsCompatible = productToEdit?.id
    ? (!productRubro || productRubro === activeRubro)
    : rubros.includes(draftRubro);

  if (draftRubro === activeRubro && contextIsCompatible) {
    return { ...draft, rubroContext: activeRubro };
  }

  const sharedValues = Object.fromEntries(SHARED_DRAFT_FIELDS
    .filter((field) => Object.prototype.hasOwnProperty.call(draft, field))
    .map((field) => [field, draft[field]]));
  return { ...sharedValues, rubroContext: activeRubro };
};

export default function ProductFormV2({
  onSave, onCancel, onDirtyChange, productToEdit, initialDraftValues = null, categories = [],
  activeRubroContext, businessTypes, features: suppliedFeatures, onOpenCategoryManager,
  onOpenBatches, onOpenExisting
}) {
  const rubros = useMemo(
    () => resolveRubroOptions(
      Array.isArray(businessTypes) && businessTypes.length
        ? businessTypes : (activeRubroContext ?? getPersistedProductRubro(productToEdit))
    ),
    [activeRubroContext, businessTypes, productToEdit]
  );
  const productRubroResolution = useMemo(
    () => resolveProductFormRubro({ activeRubro: activeRubroContext, productToEdit }),
    [activeRubroContext, productToEdit]
  );
  const [activeRubro, setActiveRubro] = useState(() => {
    const persistedRubro = getPersistedProductRubro(productToEdit);
    if (productToEdit?.id) {
      if (productRubroResolution.value) return productRubroResolution.value;
      if (String(persistedRubro ?? '').trim()) return null;
      return readKnownRubro(activeRubroContext);
    }

    const draftRubro = readKnownRubro(initialDraftValues?.rubroContext);
    if (!productToEdit?.id && draftRubro && rubros.includes(draftRubro)) return draftRubro;

    const requestedRubro = readKnownRubro(activeRubroContext);
    if (requestedRubro && rubros.includes(requestedRubro)) return requestedRubro;
    return rubros[0] || null;
  });
  const formDraftValues = useMemo(() => resolveDraftValues({
    draft: initialDraftValues,
    activeRubro,
    rubros,
    productToEdit
  }), [activeRubro, initialDraftValues, productToEdit, rubros]);
  const storeFeatures = useFeatureConfig(activeRubro || UNKNOWN_PRODUCT_RUBRO);
  const features = activeRubro ? (suppliedFeatures || storeFeatures) : storeFeatures;
  const form = useProductFormV2({ activeRubro, capabilities: features, productToEdit, initialDraftValues: formDraftValues, onSave });
  const [openAccordions, setOpenAccordions] = useState(() => new Set());
  const [focusRequest, setFocusRequest] = useState(0);
  const pendingFocusTarget = useRef(null);
  const handledValidationAttempt = useRef(form.validationAttempt);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isRecipeModalOpen, setIsRecipeModalOpen] = useState(false);
  const [isWholesaleModalOpen, setIsWholesaleModalOpen] = useState(false);
  const [saveAnotherNotice, setSaveAnotherNotice] = useState('');
  const config = getProductRubroConfig(activeRubro);
  const RubroFields = RUBRO_FIELDS[activeRubro] || GeneralProductFields;
  const isEditing = Boolean(productToEdit?.id);
  const hasUnresolvedProductRubro = !activeRubro;
  const hasInferredPharmacyRubro = isEditing
    && productRubroResolution.source === 'pharmacy_evidence'
    && productRubroResolution.persistedValue !== CANONICAL_BUSINESS_TYPES.FARMACIA;
  const isPharmacy = activeRubro === CANONICAL_BUSINESS_TYPES.FARMACIA;
  const isPharmacyMedicine = isPharmacy && form.values.pharmacyKind === 'medicine';
  const editingPharmacyClassification = isEditing ? getPharmacyClassification(productToEdit) : null;
  const isGrocery = activeRubro === CANONICAL_BUSINESS_TYPES.ABARROTES;
  const isHardware = activeRubro === CANONICAL_BUSINESS_TYPES.HARDWARE;
  const supportsSaleSetup = isGrocery || activeRubro === CANONICAL_BUSINESS_TYPES.HARDWARE;
  const isProduce = activeRubro === CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA;
  const isRestaurant = activeRubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE;
  const isGeneral = activeRubro === CANONICAL_BUSINESS_TYPES.OTRO;
  const classificationValue = isRestaurant ? form.values.restaurantType : form.values.saleMode;
  const selectClassification = isRestaurant ? form.setRestaurantType : form.setSaleMode;
  const isIngredient = form.values.productType === 'ingredient' || form.values.restaurantType === 'ingredient';
  const stockValue = form.values.stock;
  const { setField } = form;

  const handlePhysicalScan = useCallback((scanEvent) => {
    setField('barcode', scanEvent.code);
  }, [setField]);
  const isExplicitPhysicalCaptureTarget = useCallback(
    (target) => target?.dataset?.scannerPhysicalCapture === 'true',
    []
  );

  usePhysicalBarcodeScanner({
    enabled: !isScannerOpen && !isRecipeModalOpen && !isWholesaleModalOpen,
    onScan: handlePhysicalScan,
    isExplicitCaptureTarget: isExplicitPhysicalCaptureTarget,
    requireExplicitCaptureTarget: true
  });

  const toggleAccordion = useCallback((key) => {
    setOpenAccordions((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const focusFieldError = useCallback((field) => {
    const accordion = ERROR_ACCORDIONS[field];
    pendingFocusTarget.current = {
      target: ERROR_TARGETS[field] || ERROR_FALLBACKS[field] || 'product-v2-error-title',
      fallback: ERROR_FALLBACKS[field] || 'product-v2-error-title'
    };
    if (accordion) {
      setOpenAccordions((previous) => {
        if (previous.has(accordion)) return previous;
        return new Set([...previous, accordion]);
      });
    }
    setFocusRequest((revision) => revision + 1);
  }, []);

  useEffect(() => {
    if (!pendingFocusTarget.current) return undefined;
    const schedule = globalThis.requestAnimationFrame || ((callback) => globalThis.setTimeout(callback, 0));
    const cancel = globalThis.cancelAnimationFrame || globalThis.clearTimeout;
    const frame = schedule(() => {
      const request = pendingFocusTarget.current;
      const candidates = [request?.target, request?.fallback, 'product-v2-error-title']
        .filter(Boolean)
        .map((id) => document.getElementById(id));
      const target = candidates.find((element) => element?.getClientRects().length);
      pendingFocusTarget.current = null;
      if (!target) return;
      try { target.focus({ preventScroll: true }); } catch { target.focus?.(); }
      target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    });
    return () => cancel?.(frame);
  }, [focusRequest, openAccordions]);

  const switchRubro = (rubro) => {
    if (isEditing) return;
    const normalized = normalizeProductRubro(rubro);
    if (normalized === activeRubro || !rubros.includes(normalized)) return;
    const destinationFeatures = (
      features?.getFeaturesForRubro?.(normalized)
      || storeFeatures.getFeaturesForRubro?.(normalized)
      || features
    );
    setActiveRubro(normalized);
    setOpenAccordions(new Set());
    form.changeRubro(normalized, destinationFeatures);
  };

  useEffect(() => {
    if (form.validationAttempt === handledValidationAttempt.current) return;
    handledValidationAttempt.current = form.validationAttempt;
    const fieldsWithErrors = Object.keys(form.errors.fieldErrors || {});
    if (!fieldsWithErrors.length) return;
    const sectionsWithErrors = [...new Set(fieldsWithErrors.map((field) => ERROR_ACCORDIONS[field]).filter(Boolean))];
    setOpenAccordions((previous) => {
      const next = new Set(previous);
      sectionsWithErrors.forEach((section) => next.add(section));
      return next.size === previous.size ? previous : next;
    });
    focusFieldError(fieldsWithErrors[0]);
  }, [form.errors, form.validationAttempt, focusFieldError]);

  useEffect(() => {
    if (!isEditing && isPharmacyMedicine && Number(stockValue || 0) > 0) setField('stock', '0');
  }, [isEditing, isPharmacyMedicine, setField, stockValue]);

  useEffect(() => { onDirtyChange?.(form.isDirty, form.values); }, [form.isDirty, form.values, onDirtyChange]);

  const saveAndAddAnother = async () => {
    const result = await form.submit({ resetAfterSave: true });
    if (result === true || result?.success === true) {
      setSaveAnotherNotice(result?.message || 'Producto guardado. Puedes capturar el siguiente.');
      requestAnimationFrame(() => document.getElementById('product-v2-name')?.focus());
    }
  };

  return <form className={`product-form-v2${activeRubro === 'apparel' ? ' product-form-v2--apparel' : ''}`} noValidate
    onKeyDownCapture={(event) => {
      const target = event.target;
      const nonSubmittingInputTypes = ['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image'];
      if (event.key === 'Enter'
          && target instanceof HTMLInputElement
          && !nonSubmittingInputTypes.includes(target.type)
          && target.closest('[data-product-form-prevent-submit]')) {
        event.preventDefault();
      }
    }}
    onSubmit={(event) => { event.preventDefault(); form.submit(); }}>
    <header className="product-form-v2__header">
      <div><h2><PackagePlus size={23} aria-hidden="true" /> {isEditing ? 'Editar producto' : 'Nuevo producto'}</h2>
        <p>{config.label}</p>
      </div>
    </header>

    {hasUnresolvedProductRubro && <p className="product-form-v2__legacy-notice" role="status">
      {isEditing
        ? 'El rubro histórico de este producto no está identificado. Los datos de inventario, lotes, recetas, variantes y farmacia se conservarán para revisión.'
        : 'El rubro del negocio no está identificado. Selecciona y acredita un rubro antes de crear productos.'}
    </p>}

    {hasInferredPharmacyRubro && <p className="product-form-v2__legacy-notice" role="status">
      Se aplican reglas farmacéuticas por la evidencia sanitaria guardada. El rubro persistido se conserva y no se reclasificará al guardar.
    </p>}

    {isEditing && productToEdit?.isActive === false && isPharmacy && <p className="product-form-v2__legacy-notice" role="status">
      {editingPharmacyClassification?.kind === 'medicine'
        && editingPharmacyClassification.status === 'confirmed'
        && ['I', 'II', 'III'].includes(editingPharmacyClassification.fraction)
        ? `Este medicamento permanece inactivo por su fracción ${editingPharmacyClassification.fraction}; guardar correcciones no habilita su venta ni dispensación.`
        : 'Este producto está inactivo. Guardar correcciones administrativas o sanitarias conservará ese estado; la activación requiere una acción autorizada independiente.'}
    </p>}

    {!isEditing && rubros.length > 1 && <nav className="product-form-v2__rubros" aria-label="Rubro del producto">
      {rubros.map((rubro) => <button type="button" key={rubro} className={activeRubro === rubro ? 'is-active' : ''}
        aria-current={activeRubro === rubro ? 'true' : undefined} onClick={() => switchRubro(rubro)}>
        {getProductRubroConfig(rubro).label}
      </button>)}
    </nav>}

    {saveAnotherNotice && <p className="product-form-v2__success" role="status">{saveAnotherNotice}</p>}
    {form.saveOutcome && <p className={`product-form-v2__save-feedback product-form-v2__save-feedback--${form.saveOutcome.kind}`}
      role={form.saveOutcome.kind === 'error' ? 'alert' : 'status'}>{form.saveOutcome.message}</p>}
    <ProductFormSummary errors={form.errors} onNavigate={focusFieldError} />

    <section className="product-form-v2__identity" aria-label="Tipo comercial e identificación">
      <ProductTypeSelector idPrefix="product-v2-classification" options={config.productTypeOptions}
        value={classificationValue} onChange={selectClassification} disabled={isEditing && isRestaurant} />
      {isPharmacy && <PharmacyArticleKindField value={form.values.pharmacyKind} error={form.errors.fieldErrors.pharmacyKind} required={!isEditing}
        onChange={(value) => form.setField('pharmacyKind', value)} />}
      <ProductCoreFields values={form.values} errors={form.errors.fieldErrors}
        onFieldChange={(field, value) => { setSaveAnotherNotice(''); form.setField(field, value); }}
        onScan={() => setIsScannerOpen(true)} barcodeMatches={form.barcodeMatches}
        barcodeLookupFailed={form.barcodeLookupFailed} cloudBarcodeConflict={form.cloudBarcodeConflict}
        onEditExisting={onOpenExisting} />
    </section>

    {supportsSaleSetup && <section className="product-form-v2__commercial-setup" aria-labelledby="product-v2-commercial-setup-heading">
      <header className="product-form-v2__section-heading">
        <h3 id="product-v2-commercial-setup-heading">Venta y unidad</h3>
      </header>
      <GrocerySaleSetupFields values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField} />
    </section>}
    {isProduce && <ProduceSaleSetupFields values={form.values} onFieldChange={form.setField} onSaleMode={form.setProduceSaleMode} />}
    {(isRestaurant || isGeneral) && <RubroFields section="commercial" values={form.values}
      errors={form.errors.fieldErrors} onFieldChange={form.setField} />}

    <ProductPricingFields values={form.values} errors={form.errors.fieldErrors} onCostChange={form.changeCost}
      onPriceChange={form.changePrice} onMarginChange={form.changeMargin} isIngredient={isIngredient} />

    {activeRubro === CANONICAL_BUSINESS_TYPES.APPAREL && <ProductFormAccordion id="product-v2-variants"
      title="Tallas, colores y variantes" description="Configura combinaciones y existencias autorizadas."
      summary={form.errors.fieldErrors.quickVariants ? 'Requiere revisión'
        : !form.values.hasVariants ? 'Opcional'
          : form.values.quickVariants.some((variant) => variant.talla || variant.color || variant.sku) ? 'Configurado' : 'Por completar'}
      isOpen={openAccordions.has('variants')} onToggle={() => toggleAccordion('variants')}>
      <RubroFields values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField} />
    </ProductFormAccordion>}

    <ProductInventoryFields values={form.values} errors={form.errors.fieldErrors} isEditing={isEditing}
      disabled={hasUnresolvedProductRubro}
      isPharmacy={isPharmacyMedicine} onTrackStock={form.setTrackStock} onFieldChange={form.setField} />

    {isPharmacy && <RubroFields values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField}
      onCompositionChange={form.setComposition} onCompositionUpdate={form.updateComposition}
      onExpirationMode={form.setExpirationMode} isEditing={isEditing} productId={productToEdit?.id}
      onOpenBatches={() => onOpenBatches?.(productToEdit)} openAccordions={openAccordions}
      onToggleAccordion={toggleAccordion} />}

    {!isPharmacy && activeRubro !== CANONICAL_BUSINESS_TYPES.APPAREL && <ProductFormAccordion id="product-v2-rubro-details"
      title={config.detailTitle}
      description={isGrocery ? 'Proveedor, mayoreo y caducidad.'
        : activeRubro === CANONICAL_BUSINESS_TYPES.HARDWARE ? 'Abastecimiento y control de inventario.'
          : isProduce ? 'Caducidad y vida útil.'
            : isRestaurant ? 'Recetas, modificadores y preparación.' : 'Configuración adicional del producto.'}
      summary={form.errors.fieldErrors.recipe ? 'Requiere revisión'
        : isGrocery
          ? (form.values.supplier || form.values.wholesaleTiers?.length || form.values.expirationMode !== 'NONE' ? 'Configurado' : 'Opcional')
          : isProduce || isGeneral
            ? (form.errors.fieldErrors.expirationMode || form.errors.fieldErrors.expiryDate || form.errors.fieldErrors.shelfLifeValue
              ? 'Requiere revisión' : form.values.expirationMode !== 'NONE' || form.values.shelfLifeValue ? 'Configurado' : 'Opcional')
            : isHardware
              ? (form.values.supplier || form.values.location || form.values.maxStock !== '' || form.values.expirationMode !== 'NONE' ? 'Configurado' : 'Opcional')
              : isRestaurant
              ? (form.values.recipe?.length || form.values.modifiers?.length || form.values.prepTime ? 'Configurado' : 'Opcional')
              : 'Opcional'}
      isOpen={openAccordions.has('rubroDetails')} onToggle={() => toggleAccordion('rubroDetails')}>
      <RubroFields section="details" values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField}
        disabled={hasUnresolvedProductRubro}
        onSaleMode={form.setSaleMode} onExpirationMode={form.setExpirationMode} onManageRecipe={() => setIsRecipeModalOpen(true)}
        isEditing={isEditing} productId={productToEdit?.id} onOpenBatches={() => onOpenBatches?.(productToEdit)}
        onBatchSummary={form.setBatchSummary} features={features} onOpenWholesale={() => setIsWholesaleModalOpen(true)} />
    </ProductFormAccordion>}

    <ProductFormAccordion id="product-v2-details" title="Imagen y organización" description="Fotografía, categoría y descripción."
      summary={form.errors.fieldErrors.categoryId || form.errors.fieldErrors.description ? 'Requiere revisión'
        : form.values.categoryId ? 'Configurado' : 'Opcional'}
      isOpen={openAccordions.has('details')} onToggle={() => toggleAccordion('details')}>
      <ProductDetailsAccordion values={form.values} categories={categories} onFieldChange={form.setField}
        isProcessingImage={form.isProcessingImage}
        onImageChange={form.setImage} onOpenCategoryManager={() => onOpenCategoryManager?.((savedCategory) => {
          if (savedCategory?.id) form.setField('categoryId', savedCategory.id);
        })} />
    </ProductFormAccordion>

    {form.values.trackStock && config.supports.alerts && <ProductFormAccordion id="product-v2-alerts"
      title="Alertas y almacenamiento" description="Límites y ubicación del inventario."
      summary={form.errors.fieldErrors.maxStock ? 'Requiere revisión'
        : form.values.location || form.values.maxStock !== '' ? 'Configurado' : 'Opcional'}
      isOpen={openAccordions.has('alerts')} onToggle={() => toggleAccordion('alerts')}>
      <div className="product-form-v2__field-grid">
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-max-stock">Stock máximo</label>
          <input id="product-v2-max-stock" type="number" min="0" value={form.values.maxStock}
            onChange={(event) => form.setField('maxStock', event.target.value)} aria-invalid={Boolean(form.errors.fieldErrors.maxStock)}
            aria-describedby={form.errors.fieldErrors.maxStock ? 'product-v2-max-stock-error' : undefined} />
          {form.errors.fieldErrors.maxStock && <small id="product-v2-max-stock-error" className="product-form-v2__error" role="alert">{form.errors.fieldErrors.maxStock}</small>}
        </div>
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-location">Ubicación</label>
          <input id="product-v2-location" value={form.values.location} onChange={(event) => form.setField('location', event.target.value)} />
        </div>
      </div>
    </ProductFormAccordion>}

    <ProductFormActions isSaving={form.isSaving} isProcessingImage={form.isProcessingImage} onCancel={onCancel} onSave={() => form.submit()}
      onSaveAndAddAnother={saveAndAddAnother} />
    <ScannerModal show={isScannerOpen} onClose={() => setIsScannerOpen(false)}
      onScanSuccess={(scanEvent) => { form.setField('barcode', scanEvent.code); setIsScannerOpen(false); }} />
    <RecipeBuilderModal show={isRecipeModalOpen} onClose={() => setIsRecipeModalOpen(false)}
      existingRecipe={form.values.recipe} onSave={(recipe) => form.setField('recipe', recipe)}
      productName={form.values.name} categories={categories} />
    <WholesaleManagerModal show={isWholesaleModalOpen} onClose={() => setIsWholesaleModalOpen(false)}
      tiers={form.values.wholesaleTiers} onSave={(wholesaleTiers) => form.setField('wholesaleTiers', wholesaleTiers)}
      basePrice={Number.parseFloat(form.values.price)} />
  </form>;
}
