import {
  formatCompositionActiveSubstance,
  formatCompositionConcentration
} from '../pharmacy/pharmacyComposition';
import {
  formatPharmacyCommercialPresentation,
  getPharmacyDosageFormLabel
} from '../pharmacy/pharmacyCatalog';

// Only explicitly published strings are accepted; never serialize administrative metadata.
// Missing fields from older servers/cached pages are valid and are not inferred.
export function normalizePublicPharmacyDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = {
    laboratory: 160,
    activeSubstance: 500,
    concentration: 160,
    dosageForm: 120,
    presentation: 160
  };
  const details = {};
  for (const [key, limit] of Object.entries(fields)) {
    const text = typeof value[key] === 'string' ? value[key].trim().slice(0, limit) : '';
    if (text) details[key] = text;
  }
  return Object.keys(details).length ? details : null;
}

export function buildPublicPharmacyDetails(product = {}, {
  laboratoryRecord = null,
  businessTypes = []
} = {}) {
  const types = Array.isArray(businessTypes) ? businessTypes : [businessTypes];
  if (!types.includes('farmacia')) return null;

  const pharmacy = product.metadata?.pharmacy || product.pharmacy || {};
  const composition = pharmacy.composition;
  const laboratoryId = product.laboratoryId || product.laboratory_id || null;
  const canonicalLaboratory = laboratoryId
    ? (laboratoryRecord?.id === laboratoryId || laboratoryRecord?.clientIds?.includes(laboratoryId)
      ? laboratoryRecord.name
      : '')
    : (product.laboratory || product.laboratorio || '');
  const dosageForm = getPharmacyDosageFormLabel(pharmacy.dosageFormCode)
    || pharmacy.dosageForm
    || product.dosageForm
    || '';
  const presentation = formatPharmacyCommercialPresentation(pharmacy.commercialPresentation)
    || pharmacy.presentationLegacy
    || product.presentation
    || '';

  return normalizePublicPharmacyDetails({
    laboratory: canonicalLaboratory,
    activeSubstance: formatCompositionActiveSubstance(composition)
      || product.activeSubstance
      || product.active_substance
      || pharmacy.activeSubstance
      || '',
    concentration: formatCompositionConcentration(composition)
      || pharmacy.concentration
      || product.concentration
      || '',
    dosageForm,
    presentation
  });
}

export const PUBLIC_PHARMACY_DETAIL_LABELS = Object.freeze([
  ['laboratory', 'Laboratorio'],
  ['activeSubstance', 'Principios activos'],
  ['concentration', 'Concentración'],
  ['dosageForm', 'Forma farmacéutica'],
  ['presentation', 'Presentación']
]);
