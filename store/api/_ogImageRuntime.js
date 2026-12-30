export const MINIMUM_PNG_BYTES = 1_000;
export const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let imageResponsePromise;

export function loadImageResponse() {
  imageResponsePromise ??= import('@vercel/og')
    .then((module) => {
      if (typeof module?.ImageResponse !== 'function') {
        throw new TypeError('@vercel/og did not export ImageResponse.');
      }
      return module.ImageResponse;
    });
  return imageResponsePromise;
}

export function validateNonEmptyPng(bytes) {
  const png = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (png.byteLength <= MINIMUM_PNG_BYTES) {
    throw new TypeError('Open Graph renderer produced an empty or undersized PNG.');
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (png[index] !== PNG_SIGNATURE[index]) {
      throw new TypeError('Open Graph renderer produced an invalid PNG signature.');
    }
  }
  return png;
}
