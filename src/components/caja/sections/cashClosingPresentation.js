const CASH_CLOSING_MODE_LABELS = Object.freeze({
  normal: 'Cierre ordinario',
  admin_audited: 'Cierre administrativo auditado',
  admin_unverified: 'Cierre administrativo sin conteo'
});

export const getCashClosingModeLabel = (mode) => {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (!normalized) return 'Modalidad no disponible';
  return CASH_CLOSING_MODE_LABELS[normalized] || 'Modalidad no reconocida';
};
