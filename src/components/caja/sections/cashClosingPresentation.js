const CASH_CLOSING_MODE_LABELS = Object.freeze({
  normal: 'Cierre ordinario',
  admin_audited: 'Cierre administrativo auditado',
  admin_unverified: 'Cierre administrativo sin conteo'
});

export const getCashClosingModeLabel = (mode) => {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (!normalized || normalized === 'null' || normalized === 'undefined') {
    return 'Modalidad no disponible';
  }
  if (!Object.prototype.hasOwnProperty.call(CASH_CLOSING_MODE_LABELS, normalized)) {
    return 'Modalidad no reconocida';
  }
  return CASH_CLOSING_MODE_LABELS[normalized];
};
