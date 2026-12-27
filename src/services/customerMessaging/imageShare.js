const isShareCancellation = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';

export const IMAGE_SHARE_UI_COPY = Object.freeze({
  downloaded: 'Este navegador no permite compartir archivos directamente. La imagen fue descargada para adjuntarla manualmente.',
  cancelled: 'El compartido fue cancelado. La operacion financiera se conservo correctamente.',
  failed: 'No se pudo compartir la imagen. La operacion financiera se conservo correctamente.',
  unsupported: 'La imagen quedo disponible para descarga manual.',
  payloadInvalid: 'No se pudo preparar el comprobante como imagen.',
  downloadAction: 'Descargar imagen'
});

export const downloadCustomerMessageImage = ({ blob, filename }, {
  documentRef = globalThis.document,
  urlApi = globalThis.URL
} = {}) => {
  if (!blob || !documentRef?.createElement || !urlApi?.createObjectURL) {
    return { status: 'unsupported', code: 'IMAGE_DOWNLOAD_UNSUPPORTED' };
  }
  let objectUrl;
  try {
    objectUrl = urlApi.createObjectURL(blob);
    const anchor = documentRef.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename || 'comprobante.png';
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    documentRef.body?.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return {
      status: 'downloaded',
      code: null,
      message: IMAGE_SHARE_UI_COPY.downloaded
    };
  } catch (error) {
    return { status: 'failed', code: 'IMAGE_DOWNLOAD_FAILED', error };
  } finally {
    if (objectUrl) urlApi.revokeObjectURL(objectUrl);
  }
};

export const shareCustomerMessageImage = async (imageResult, {
  navigatorRef = globalThis.navigator,
  documentRef = globalThis.document,
  urlApi = globalThis.URL,
  title = 'Comprobante de Lanzo POS',
  fallbackDownload = true,
  canShareErrorAsUnsupported = false
} = {}) => {
  if (!imageResult?.ok || !imageResult.file) {
    return { status: 'failed', code: imageResult?.code || 'IMAGE_RESULT_INVALID' };
  }
  const files = [imageResult.file];
  if (typeof navigatorRef?.share === 'function') {
    let canShare = true;
    try {
      canShare = typeof navigatorRef.canShare !== 'function' || navigatorRef.canShare({ files });
    } catch (error) {
      if (!canShareErrorAsUnsupported) throw error;
      canShare = false;
    }
    if (canShare) {
      try {
        await navigatorRef.share({ files, title });
        return { status: 'shared', code: null };
      } catch (error) {
        return isShareCancellation(error)
          ? { status: 'cancelled', code: 'IMAGE_SHARE_CANCELLED' }
          : {
            status: 'failed',
            code: 'IMAGE_SHARE_FAILED',
            canDownload: true,
            error
          };
      }
    }
  }
  if (!fallbackDownload) return { status: 'unsupported', code: 'IMAGE_SHARE_UNSUPPORTED' };
  return downloadCustomerMessageImage(imageResult, { documentRef, urlApi });
};
