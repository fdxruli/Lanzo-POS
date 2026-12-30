import { useState } from 'react';
import ProductExpirationFields from '../components/ProductExpirationFields';
import ProductBatchSummary from '../components/ProductBatchSummary';
import ProductFormAccordion from '../components/ProductFormAccordion';
import { SANITARY_FRACTIONS } from '../../../../utils/pharmacyClassification';
import {
  PHARMACY_DOSAGE_FORMS,
  PHARMACY_PACKAGE_CONTENT_UNITS,
  PHARMACY_PACKAGE_TYPES,
  formatPharmacyCommercialPresentation
} from '../../../../services/pharmacy/pharmacyCatalog';
import { normalizePharmacyComposition } from '../../../../services/pharmacy/pharmacyComposition';
import usePharmacyLaboratoryCatalog from '../../../../hooks/usePharmacyLaboratoryCatalog';
import PharmacyCompositionEditor from './PharmacyCompositionEditor';
import PharmacyLaboratorySelector from './PharmacyLaboratorySelector';

const prescriptionSummary = (values, isEditing) => {
  if (!values.sanitaryFraction) {
    return isEditing
      ? 'Clasificación pendiente. Los datos históricos de receta se conservan. Guardar conserva el estado actual; no habilita venta ni dispensación.'
      : 'Clasificación pendiente. El medicamento nuevo se guarda inactivo; no habilita venta ni dispensación.';
  }
  if (['I', 'II', 'III'].includes(values.sanitaryFraction)) {
    return `Este medicamento se guarda inactivo. Fracción ${values.sanitaryFraction}: solo se registra en el catálogo; no habilita venta genérica ni dispensación.`;
  }
  if (values.sanitaryFraction === 'IV' || values.isAntibiotic) {
    return values.isAntibiotic
      ? 'Requiere receta médica y controles adicionales de antibióticos.'
      : 'Requiere receta médica.';
  }
  return '';
};

const hasValue = (value) => String(value ?? '').trim().length > 0;

export default function PharmacyProductFields({
  values, errors, onFieldChange, onCompositionChange, onCompositionUpdate, onExpirationMode,
  isEditing, productId, onOpenBatches, openAccordions, onToggleAccordion
}) {
  const laboratoryCatalog = usePharmacyLaboratoryCatalog(Boolean(values.pharmacyKind));
  const rows = Array.isArray(values.compositionIngredients) ? values.compositionIngredients : [];
  const formContextKey = (values.rubroContext || 'farmacia') + ':' + (values.id || productId || 'new');
  const hasStructuredComposition = rows.length > 0;
  const [legacyFieldVisibility] = useState(() => ({
    activeSubstance: isEditing && !hasStructuredComposition && hasValue(values.activeSubstance),
    concentration: isEditing && !hasStructuredComposition && hasValue(values.concentration),
    dosageFormLegacy: isEditing && Boolean(values.dosageFormCode) && hasValue(values.dosageFormLegacy),
    dosageForm: isEditing && !values.dosageFormCode && hasValue(values.dosageForm),
    presentationLegacy: isEditing && hasValue(values.presentationLegacy)
  }));

  const field = (name, label, placeholder = '') => (
    <div className="product-form-v2__field" key={name}>
      <label htmlFor={`product-v2-${name}`}>{label}</label>
      <input id={`product-v2-${name}`} value={values[name] || ''} placeholder={placeholder}
        onChange={(event) => onFieldChange(name, event.target.value)} aria-invalid={Boolean(errors[name])} />
      {errors[name] && <small className="product-form-v2__error" role="alert">{errors[name]}</small>}
    </div>
  );

  const legacyFields = [];
  if (legacyFieldVisibility.activeSubstance) legacyFields.push(field('activeSubstance', 'Sustancia activa anterior'));
  if (legacyFieldVisibility.concentration) legacyFields.push(field('concentration', 'Concentración anterior'));
  if (legacyFieldVisibility.dosageFormLegacy) {
    legacyFields.push(field('dosageFormLegacy', 'Forma farmacéutica anterior'));
  } else if (legacyFieldVisibility.dosageForm) {
    legacyFields.push(field('dosageForm', 'Forma farmacéutica anterior (texto libre)'));
  }
  if (legacyFieldVisibility.presentationLegacy) {
    legacyFields.push(field('presentationLegacy', 'Presentación anterior (texto libre)', 'Descripción histórica'));
  }

  if (!values.pharmacyKind) return <p className="product-form-v2__hint pharmacy-product-fields__choose-kind">
    Elige el tipo de artículo para mostrar la configuración que corresponde.
  </p>;

  const isMedicine = values.pharmacyKind === 'medicine';
  const compositionReady = rows.length > 0 && Boolean(normalizePharmacyComposition({ version: 1, activeIngredients: rows }));
  const commercialPresentation = formatPharmacyCommercialPresentation({
    version: 1,
    packageType: values.packageType,
    contentAmount: values.packageContentAmount,
    contentUnit: values.packageContentUnit
  });
  const hasLegacyPharmacyData = hasValue(values.activeSubstance) || hasValue(values.presentationLegacy);
  const hasSanitaryWarning = isMedicine && (!values.sanitaryFraction
    || ['I', 'II', 'III', 'IV'].includes(values.sanitaryFraction) || values.isAntibiotic);
  const sanitaryWarning = hasSanitaryWarning ? prescriptionSummary(values, isEditing) : '';
  const expirationNeedsReview = Boolean(errors.expirationMode || errors.expiryDate || errors.shelfLifeValue || errors.manufacturerBatchId);
  const deferInitialReceipt = isMedicine && !isEditing && Number(values.stock || 0) === 0;

  const pharmacyDataSummary = isMedicine
    ? errors.dosageFormCode ? 'Requiere revisión'
      : !values.dosageFormCode && !isEditing ? 'Por completar'
        : values.dosageFormCode ? 'Configurado' : 'Opcional'
    : errors.presentation ? 'Requiere revisión' : hasValue(values.presentation) ? 'Configurado' : 'Opcional';

  const compositionSummary = errors.compositionIngredients || errors.commercialPresentation
    ? 'Requiere revisión'
    : !isEditing && (!compositionReady || !commercialPresentation) ? 'Por completar'
      : compositionReady || commercialPresentation || hasLegacyPharmacyData ? 'Configurado'
        : isEditing ? 'Opcional' : 'Por completar';
  const legacyCompositionSummary = !rows.length
    ? [values.activeSubstance, values.concentration].filter(hasValue).join(' · ')
    : '';

  const sanitarySummary = errors.sanitaryFraction || errors.isAntibiotic
    ? 'Requiere revisión' : values.sanitaryFraction ? 'Configurado' : 'Clasificación pendiente';
  const expirationSummary = expirationNeedsReview ? 'Requiere revisión'
    : !values.trackStock ? 'Opcional'
      : values.expirationMode === 'NONE' ? 'Sin control' : 'Configurado';

  const accordionProps = (key) => ({
    isOpen: openAccordions.has(key),
    onToggle: () => onToggleAccordion(key)
  });

  return <>
    {sanitaryWarning && <p className="product-form-v2__legacy-notice pharmacy-product-fields__sanitary-notice" role="status">
      {sanitaryWarning}
    </p>}

    <ProductFormAccordion id="product-v2-pharmacy-data" title="Datos farmacéuticos"
      description="Forma, laboratorio y registro sanitario."
      summary={pharmacyDataSummary} {...accordionProps('pharmacyData')}>
      <div className="product-form-v2__field-grid">
        {isMedicine && <div className="product-form-v2__field">
          <label htmlFor="product-v2-dosageFormCode">Forma farmacéutica <span aria-hidden="true">*</span></label>
          <select id="product-v2-dosageFormCode" value={values.dosageFormCode || ''}
            aria-invalid={Boolean(errors.dosageFormCode)} aria-describedby={errors.dosageFormCode ? 'product-v2-dosageFormCode-error' : undefined}
            onChange={(event) => onFieldChange('dosageFormCode', event.target.value)}>
            <option value="">Selecciona una forma farmacéutica</option>
            {PHARMACY_DOSAGE_FORMS.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
            {values.dosageFormCode && !PHARMACY_DOSAGE_FORMS.some(({ value }) => value === values.dosageFormCode)
              && <option value={values.dosageFormCode}>Forma guardada: {values.dosageFormCode}</option>}
          </select>
          {errors.dosageFormCode && <small id="product-v2-dosageFormCode-error" className="product-form-v2__error" role="alert">{errors.dosageFormCode}</small>}
        </div>}
        {!isMedicine && field('presentation', 'Presentación', 'Descripción anterior o comercial')}
        <PharmacyLaboratorySelector values={values} onFieldChange={onFieldChange}
          rows={laboratoryCatalog.rows} loading={laboratoryCatalog.loading} catalogError={laboratoryCatalog.error}
          identity={laboratoryCatalog.identity} contextKey={formContextKey} refresh={laboratoryCatalog.refresh} />
        {isMedicine && field('sanitaryRegistration', 'Registro sanitario (opcional)')}
      </div>
      {legacyFields.length > 0 && <details className="pharmacy-legacy-data">
        <summary>Datos anteriores del medicamento</summary>
        <p>Se conservan como fueron capturados. Puedes completar aquí la información normalizada.</p>
        <div className="product-form-v2__field-grid">{legacyFields}</div>
      </details>}
    </ProductFormAccordion>

    {isMedicine && <ProductFormAccordion id="product-v2-pharmacy-composition" title="Composición y presentación"
      description="Principios activos, concentraciones y envase comercial."
      summary={compositionSummary} {...accordionProps('pharmacyComposition')}>
      <PharmacyCompositionEditor values={values} onCompositionChange={onCompositionChange}
        onCompositionUpdate={onCompositionUpdate} validationError={errors.compositionIngredients}
        identity={laboratoryCatalog.identity} contextKey={formContextKey} />
      {legacyCompositionSummary && <p className="product-form-v2__hint">Dato anterior: {legacyCompositionSummary}</p>}

      <div className="product-form-v2__subsection pharmacy-commercial-presentation">
        <h4>Presentación comercial</h4>
        <p className="product-form-v2__hint">No cambia la unidad de venta ni las existencias.</p>
        <div className="product-form-v2__field-grid pharmacy-commercial-presentation__fields">
          <div className="product-form-v2__field">
            <label htmlFor="product-v2-packageType">Tipo de envase</label>
            <select id="product-v2-packageType" value={values.packageType || ''}
              aria-describedby={errors.commercialPresentation ? 'product-v2-commercial-presentation-error' : undefined}
              aria-invalid={Boolean(errors.commercialPresentation)}
              onChange={(event) => onFieldChange('packageType', event.target.value)}>
              <option value="">Selecciona un envase</option>
              {PHARMACY_PACKAGE_TYPES.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
              {values.packageType && !PHARMACY_PACKAGE_TYPES.some(({ value }) => value === values.packageType)
                && <option value={values.packageType}>Envase guardado: {values.packageType}</option>}
            </select>
          </div>
          <div className="product-form-v2__field">
            <label htmlFor="product-v2-packageContentAmount">Contenido</label>
            <input id="product-v2-packageContentAmount" type="number" min="0" step="any"
              value={values.packageContentAmount ?? ''} aria-invalid={Boolean(errors.commercialPresentation)}
              aria-describedby={errors.commercialPresentation ? 'product-v2-commercial-presentation-error' : undefined}
              onChange={(event) => onFieldChange('packageContentAmount', event.target.value)} />
          </div>
          <div className="product-form-v2__field">
            <label htmlFor="product-v2-packageContentUnit">Unidad del contenido</label>
            <select id="product-v2-packageContentUnit" value={values.packageContentUnit || ''}
              aria-invalid={Boolean(errors.commercialPresentation)}
              aria-describedby={errors.commercialPresentation ? 'product-v2-commercial-presentation-error' : undefined}
              onChange={(event) => onFieldChange('packageContentUnit', event.target.value)}>
              <option value="">Selecciona una unidad</option>
              {PHARMACY_PACKAGE_CONTENT_UNITS.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
              {values.packageContentUnit && !PHARMACY_PACKAGE_CONTENT_UNITS.some(({ value }) => value === values.packageContentUnit)
                && <option value={values.packageContentUnit}>Unidad guardada: {values.packageContentUnit}</option>}
            </select>
          </div>
        </div>
        {commercialPresentation && <output className="pharmacy-commercial-presentation__summary">{commercialPresentation}</output>}
        {errors.commercialPresentation && <small id="product-v2-commercial-presentation-error" className="product-form-v2__error" role="alert">{errors.commercialPresentation}</small>}
      </div>
    </ProductFormAccordion>}

    {isMedicine && <ProductFormAccordion id="product-v2-pharmacy-sanitary" title="Control sanitario"
      description="Clasificación, receta y restricciones aplicables."
      summary={sanitarySummary} {...accordionProps('pharmacySanitary')}>
      <div className="product-form-v2__field-grid">
        <div className="product-form-v2__field">
          <label htmlFor="product-v2-sanitaryFraction">Fracción sanitaria (art. 226 LGS)</label>
          <select id="product-v2-sanitaryFraction" aria-invalid={Boolean(errors.sanitaryFraction)}
            aria-describedby={errors.sanitaryFraction ? 'product-v2-sanitary-fraction-error' : undefined}
            value={values.sanitaryFraction || ''} onChange={(event) => onFieldChange('sanitaryFraction', event.target.value)}>
            <option value="">Pendiente de confirmar</option>
            {SANITARY_FRACTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
          {errors.sanitaryFraction && <small id="product-v2-sanitary-fraction-error" className="product-form-v2__error" role="alert">{errors.sanitaryFraction}</small>}
        </div>
        <div className="product-form-v2__field">
          <label>Estado de clasificación</label>
          <output className="product-form-v2__readonly-price">
            {values.sanitaryFraction ? 'Confirmada por el operador' : 'Pendiente de revisión'}
          </output>
        </div>
      </div>
      <label className="product-form-v2__checkbox">
        <input id="product-v2-is-antibiotic" type="checkbox" checked={Boolean(values.isAntibiotic)}
          aria-invalid={Boolean(errors.isAntibiotic)} aria-describedby={errors.isAntibiotic ? 'product-v2-is-antibiotic-error' : undefined} onChange={(event) => onFieldChange('isAntibiotic', event.target.checked)} />
        Antibiótico sujeto a controles adicionales
      </label>
      {errors.isAntibiotic && <small id="product-v2-is-antibiotic-error" className="product-form-v2__error" role="alert">{errors.isAntibiotic}</small>}
    </ProductFormAccordion>}

    <ProductFormAccordion id="product-v2-pharmacy-expiration" title="Caducidad"
      description={isEditing ? 'Configuración para nuevas entradas; los lotes se administran aparte.' : 'Lote y fecha se capturan al recibir existencias.'}
      summary={expirationSummary} {...accordionProps('pharmacyExpiration')}>
      {isEditing && <ProductBatchSummary productId={productId} onOpenBatches={onOpenBatches} />}
      <ProductExpirationFields values={values} errors={errors} onExpirationMode={onExpirationMode}
        onFieldChange={onFieldChange} isEditing={isEditing} showTrackStockHint
        deferInitialReceipt={deferInitialReceipt && !errors.expiryDate && !errors.manufacturerBatchId} />
    </ProductFormAccordion>
  </>;
}
