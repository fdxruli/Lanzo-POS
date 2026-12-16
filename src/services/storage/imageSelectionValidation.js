const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;
const MIME_BY_EXTENSION = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif'
});

export const IMAGE_SELECTION_MESSAGES = Object.freeze({
  INVALID_IMAGE_TYPE: 'El archivo no es válido. Elige una imagen JPG, PNG o WebP.',
  IMAGE_PRIVACY_UNSUPPORTED: 'Por privacidad, los GIF no se pueden subir. Elige una imagen JPG, PNG o WebP.',
  IMAGE_TOO_LARGE: 'La imagen supera el límite de 20 MB. Reduce su tamaño e intenta de nuevo.'
});

export function validateImageSelection(file, { maxBytes = MAX_SOURCE_IMAGE_BYTES } = {}) {
  if (!file || typeof file !== 'object' || typeof file.name !== 'string') {
    return { valid: false, code: 'INVALID_IMAGE_TYPE' };
  }
  const extension = file.name.trim().split('.').pop()?.toLowerCase();
  const mimeType = String(file.type || '').trim().toLowerCase();
  if (mimeType === 'image/gif' || extension === 'gif') {
    return { valid: false, code: 'IMAGE_PRIVACY_UNSUPPORTED' };
  }
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension) || MIME_BY_EXTENSION[extension] !== mimeType) {
    return { valid: false, code: 'INVALID_IMAGE_TYPE' };
  }
  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0 || size > maxBytes) {
    return { valid: false, code: 'IMAGE_TOO_LARGE', maxSizeBytes: maxBytes };
  }
  return { valid: true, maxSizeBytes: maxBytes };
}

export function getImageSelectionMessage(code) {
  return IMAGE_SELECTION_MESSAGES[code] || 'No se pudo preparar la imagen. Elige otra e intenta de nuevo.';
}
