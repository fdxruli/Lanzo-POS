export const getCatalogImportErrorMessage = (error) => {
  const code = String(error?.code || error?.message || '');
  const message = String(error?.message || '');

  if (code === 'DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN') {
    return 'El catálogo cambió desde la revisión. Se actualizó la vista previa; revísala y confirma la importación de nuevo.';
  }
  if (code === 'DATA_TRANSFER_CONFLICTS_REVIEW') {
    return 'Hay conflictos en los datos. No se confirmó la importación; revisa la vista previa y corrige el archivo.';
  }
  if (code === 'DUPLICATE_BARCODE') return message;
  if (error?.importOutcome === 'committed') {
    return 'La importación se confirmó, pero no pudimos verificar la sesión final. Abre el catálogo y revisa el mismo archivo antes de volver a importarlo.';
  }
  if (error?.importOutcome === 'aborted') {
    return 'No se confirmó la importación. La transacción se abortó sin guardar cambios. Corrige el problema y vuelve a revisar el archivo.';
  }
  if (/DATA_TRANSFER_CONTEXT_CHANGED|DATA_TRANSFER_TENANT_REQUIRED|TENANT_RUNTIME|AUTHORIZATION|UNAUTHORIZED|PERMISSION/i.test(code)) {
    if (error?.importOutcome === 'committed') {
      return 'La autorización o el negocio activo cambió después de iniciar la escritura. El resultado puede estar confirmado; abre el catálogo y revisa el mismo archivo antes de volver a importarlo.';
    }
    if (error?.importOutcome === 'aborted') {
      return 'La autorización o el negocio activo cambió y la transacción se abortó sin guardar cambios. Vuelve al contexto vigente y revisa el archivo antes de continuar.';
    }
    return 'La autorización o el negocio activo cambió. La operación se detuvo; vuelve al contexto vigente y revisa el archivo antes de continuar.';
  }
  if (/JSON válido|CSV|archivo/i.test(message)) {
    return `No se pudo leer el archivo: ${message}`;
  }
  return message || 'No se pudo completar la importación. Revisa el archivo y vuelve a intentarlo.';
};
