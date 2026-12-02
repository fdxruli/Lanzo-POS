// PHARMACY-CATALOG-F02: keep this rule aligned with the SQL migration.
export function normalizeLaboratoryNameKey(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\s+/gu, ' ').trim().toLowerCase();
  return normalized.replace(/^(?:laboratorios|laboratorio|lab\.?) (.+)$/u, '$1');
}
