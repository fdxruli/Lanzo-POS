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

export const PUBLIC_PHARMACY_DETAIL_LABELS = Object.freeze([
  ['laboratory', 'Laboratorio'],
  ['activeSubstance', 'Principios activos'],
  ['concentration', 'Concentración'],
  ['dosageForm', 'Forma farmacéutica'],
  ['presentation', 'Presentación']
]);
