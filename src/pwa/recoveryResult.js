export const describeRecoveryResult = (status) => {
  const messages = {
    staged: 'Hay una actualización en espera. Cuando termines tus operaciones, cierra todas las ventanas de Lanzo incluido el centro. Espera unos segundos y vuelve a abrir la aplicación.',
    preserved: 'Se conservó la versión instalada. Abre el centro de recuperación para verificar los archivos.',
    'stale-context': 'La sesión o el contexto de negocio cambió. Vuelve a abrir la sección desde el contexto actual.',
    'operation-active': 'Hay una operación en curso. La actualización no se iniciará hasta que termine.',
    offline: 'Estás sin conexión. La versión instalada se conserva; vuelve a intentarlo cuando tengas conexión.',
    'already-attempted': 'Este intento de recuperación ya se utilizó. Solicita ayuda antes de volver a intentarlo.',
    timeout: 'La comprobación tardó demasiado. No sabemos si hay una actualización en espera. Revisa el centro antes de continuar.',
    unavailable: 'No se pudo iniciar la recuperación de esta sección.',
    'not-recoverable': 'Este error no corresponde a una actualización de archivos.'
  };
  return messages[status] || 'No se pudo confirmar la recuperación. Contacta a soporte antes de intentarlo de nuevo.';
};
