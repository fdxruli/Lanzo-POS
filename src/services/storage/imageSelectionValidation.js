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
  IMAGE_EMPTY: 'El archivo está vacío o no contiene una imagen válida. Selecciona otra imagen.',
  IMAGE_SIZE_INVALID: 'No se pudo determinar un tamaño válido para el archivo. Selecciona otra imagen.',
  IMAGE_TOO_LARGE: 'La imagen supera el límite permitido. Reduce su tamaño e intenta de nuevo.'
});

const formatSizeLimit = (bytes) => {
  const mebibyte = 1024 * 1024;
  const kibibyte = 1024;
  if (bytes % mebibyte === 0) return `${bytes / mebibyte} MB`;
  if (bytes >= mebibyte) return `${Number((bytes / mebibyte).toFixed(2))} MB`;
  if (bytes % kibibyte === 0) return `${bytes / kibibyte} KB`;
  return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
};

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
  const size = file.size;
  const configuredLimit = Number(maxBytes);
  const safeLimit = Number.isFinite(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : MAX_SOURCE_IMAGE_BYTES;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    return { valid: false, code: 'IMAGE_SIZE_INVALID', maxSizeBytes: safeLimit };
  }
  if (size === 0) return { valid: false, code: 'IMAGE_EMPTY', maxSizeBytes: safeLimit };
  if (size > safeLimit) return { valid: false, code: 'IMAGE_TOO_LARGE', maxSizeBytes: safeLimit };
  return { valid: true, maxSizeBytes: safeLimit };
}

export function getImageSelectionMessage(code, { maxSizeBytes = MAX_SOURCE_IMAGE_BYTES } = {}) {
  if (code === 'IMAGE_TOO_LARGE') {
    const configuredLimit = Number(maxSizeBytes);
    const safeLimit = Number.isFinite(configuredLimit) && configuredLimit > 0
      ? configuredLimit
      : MAX_SOURCE_IMAGE_BYTES;
    return `La imagen supera el límite de ${formatSizeLimit(safeLimit)}. Reduce su tamaño e intenta de nuevo.`;
  }
  return IMAGE_SELECTION_MESSAGES[code] || 'No se pudo preparar la imagen. Elige otra e intenta de nuevo.';
}
