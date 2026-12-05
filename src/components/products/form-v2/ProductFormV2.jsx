import { useCallback, useEffect, useMemo, useState } from 'react';
import { PackagePlus } from 'lucide-react';
import ScannerModal from '../../scanner/ScannerModal';
import RecipeBuilderModal from '../RecipeBuilderModal';
import WholesaleManagerModal from '../WholesaleManagerModal';
import { CANONICAL_BUSINESS_TYPES, normalizeBusinessType, normalizeBusinessTypes } from '../../../utils/businessType';
import { useFeatureConfig } from '../../../hooks/useFeatureConfig';
import { usePhysicalBarcodeScanner } from '../../../hooks/scanner/usePhysicalBarcodeScanner';
import { getProductRubroConfig, normalizeProductRubro } from './config/productRubroConfig';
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
  compositionIngredients: 'product-v2-composition', commercialPresentation: 'product-v2-packageType',
  dosageFormCode: 'product-v2-dosageFormCode', sanitaryFraction: 'product-v2-sanitaryFraction',
  isAntibiotic: 'product-v2-is-antibiotic', quickVariants: 'product-v2-variants', recipe: 'product-v2-recipe',
  categoryId: 'product-v2-category', description: 'product-v2-description'
};

const ERROR_ACCORDIONS = {
  maxStock: 'alerts', location: 'alerts', categoryId: 'details', description: 'details'
};

const ERROR_FALLBACKS = {
  commercialPresentation: 'product-v2-packageType', conversionFactor: 'product-v2-factor',
  compositionIngredients: 'product-v2-composition', quickVariants: 'product-v2-variants', recipe: 'product-v2-recipe'
};

const SHARED_DRAFT_FIELDS = [
  'name', 'barcode', 'categoryId', 'description', 'image', 'imagePreview',
  'imageUploadSource', 'imageRemoved', 'cost', 'price', 'margin'
];

const readKnownRubro = (value) => (
  typeof value === 'string' && value.trim() ? normalizeBusinessType(value, null) : null
);

const resolveDraftValues = ({ draft, activeRubro, rubros, productToEdit }) => {
  if (!draft || typeof draft !== 'object') return null;

  const draftRubro = readKnownRubro(draft.rubroContext);
  const productRubro = readKnownRubro(productToEdit?.rubroContext);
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
    () => normalizeBusinessTypes(businessTypes || activeRubroContext || productToEdit?.rubroContext),
    [activeRubroContext, businessTypes, productToEdit?.rubroContext]
  );
  const [activeRubro, setActiveRubro] = useState(() => {
    const productRubro = readKnownRubro(productToEdit?.rubroContext);
    if (productToEdit?.id && productRubro) return productRubro;

    const draftRubro = readKnownRubro(initialDraftValues?.rubroContext);
    if (!productToEdit?.id && draftRubro && rubros.includes(draftRubro)) return draftRubro;

    const requestedRubro = readKnownRubro(activeRubroContext);
    if (requestedRubro && rubros.includes(requestedRubro)) return requestedRubro;
    return rubros[0] || CANONICAL_BUSINESS_TYPES.OTRO;
  });
  const formDraftValues = useMemo(() => resolveDraftValues({
    draft: initialDraftValues,
    activeRubro,
    rubros,
    productToEdit
  }), [activeRubro, initialDraftValues, productToEdit, rubros]);
  const storeFeatures = useFeatureConfig(activeRubro);
  const features = suppliedFeatures || storeFeatures;
  const form = useProductFormV2({ activeRubro, capabilities: features, productToEdit, initialDraftValues: formDraftValues, onSave });
  const [openAccordion, setOpenAccordion] = useState(() => (
    activeRubro === CANONICAL_BUSINESS_TYPES.FARMACIA ? null : 'details'
  ));
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isRecipeModalOpen, setIsRecipeModalOpen] = useState(false);
  const [isWholesaleModalOpen, setIsWholesaleModalOpen] = useState(false);
  const [saveAnotherNotice, setSaveAnotherNotice] = useState('');
  const config = getProductRubroConfig(activeRubro);
  const RubroFields = RUBRO_FIELDS[activeRubro] || GeneralProductFields;
  const isEditing = Boolean(productToEdit?.id);
  const isPharmacy = activeRubro === CANONICAL_BUSINESS_TYPES.FARMACIA;
  const isPharmacyMedicine = isPharmacy && form.values.pharmacyKind === 'medicine';
  const editingPharmacyClassification = isEditing ? getPharmacyClassification(productToEdit) : null;
  const isGrocery = activeRubro === CANONICAL_BUSINESS_TYPES.ABARROTES;
  const supportsSaleSetup = isGrocery || activeRubro === CANONICAL_BUSINESS_TYPES.HARDWARE;
  const isProduce = activeRubro === CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA;
  const isRestaurant = activeRubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE;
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

  const focusFieldError = useCallback((field) => {
    const accordion = ERROR_ACCORDIONS[field];
    if (accordion) setOpenAccordion(accordion);
    const targetId = ERROR_TARGETS[field] || ERROR_FALLBACKS[field];
    const focusTarget = () => {
      const target = (targetId && document.getElementById(targetId)) || document.getElementById('product-v2-error-title');
      if (!target) return;
      try { target.focus({ preventScroll: true }); } catch { target.focus?.(); }
      target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    };
    if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(focusTarget);
    else globalThis.setTimeout(focusTarget, 0);
  }, []);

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
    setOpenAccordion(normalized === CANONICAL_BUSINESS_TYPES.FARMACIA ? null : 'details');
    form.changeRubro(normalized, destinationFeatures);
  };

  useEffect(() => {
    const firstError = Object.keys(form.errors.fieldErrors || {})[0];
    if (firstError) focusFieldError(firstError);
  }, [form.errors, focusFieldError]);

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
        <p>Completa la información en orden; cada sección se adapta al rubro seleccionado.</p>
      </div>
    </header>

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

    <section className="product-form-v2__rubro-section" aria-labelledby="product-v2-rubro-heading">
      <header className="product-form-v2__section-heading">
        <h3 id="product-v2-rubro-heading">{config.detailTitle}</h3>
        <p>Configuración que aplica a {config.label.toLowerCase()}.</p>
      </header>
      {supportsSaleSetup && <GrocerySaleSetupFields values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField} />}
      {isProduce && <ProduceSaleSetupFields values={form.values} onFieldChange={form.setField} onSaleMode={form.setProduceSaleMode} />}
      <RubroFields values={form.values} errors={form.errors.fieldErrors} onFieldChange={form.setField}
        onCompositionChange={form.setComposition} onCompositionUpdate={form.updateComposition}
        onSaleMode={form.setSaleMode} onTrackStock={form.setTrackStock}
        onExpirationMode={form.setExpirationMode} onManageRecipe={() => setIsRecipeModalOpen(true)}
        isEditing={isEditing} productId={productToEdit?.id} onOpenBatches={() => onOpenBatches?.(productToEdit)}
        onBatchSummary={form.setBatchSummary} features={features} onOpenWholesale={() => setIsWholesaleModalOpen(true)} />
    </section>

    <ProductPricingFields values={form.values} errors={form.errors.fieldErrors} onCostChange={form.changeCost}
      onPriceChange={form.changePrice} onMarginChange={form.changeMargin} isIngredient={isIngredient} />
    <ProductInventoryFields values={form.values} errors={form.errors.fieldErrors} isEditing={isEditing}
      isPharmacy={isPharmacyMedicine} onTrackStock={form.setTrackStock} onFieldChange={form.setField} />

    <ProductFormAccordion id="product-v2-details" title="Imagen y organización" description="Fotografía, categoría y descripción."
      summary={form.values.categoryId ? 'Configurado' : 'Opcional'} isOpen={openAccordion === 'details'}
      onToggle={() => setOpenAccordion(openAccordion === 'details' ? null : 'details')}>
      <ProductDetailsAccordion values={form.values} categories={categories} onFieldChange={form.setField}
        onImageChange={form.setImage} onOpenCategoryManager={() => onOpenCategoryManager?.((savedCategory) => {
          if (savedCategory?.id) form.setField('categoryId', savedCategory.id);
        })} />
    </ProductFormAccordion>

    {form.values.trackStock && config.supports.alerts && <ProductFormAccordion id="product-v2-alerts"
      title="Alertas y almacenamiento" description="Límites de inventario y ubicación."
      summary={form.values.location || form.values.maxStock !== '' ? 'Configurado' : 'Opcional'}
      isOpen={openAccordion === 'alerts'} onToggle={() => setOpenAccordion(openAccordion === 'alerts' ? null : 'alerts')}>
      <div className="product-form-v2__field-grid">
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-max-stock">Stock máximo</label>
          <input id="product-v2-max-stock" type="number" min="0" value={form.values.maxStock}
            onChange={(event) => form.setField('maxStock', event.target.value)} aria-invalid={Boolean(form.errors.fieldErrors.maxStock)} />
          {form.errors.fieldErrors.maxStock && <small className="product-form-v2__error">{form.errors.fieldErrors.maxStock}</small>}
        </div>
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-location">Ubicación</label>
          <input id="product-v2-location" value={form.values.location} onChange={(event) => form.setField('location', event.target.value)} />
        </div>
      </div>
    </ProductFormAccordion>}

    <ProductFormActions isSaving={form.isSaving} onCancel={onCancel} onSave={() => form.submit()}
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
