import { describe, expect, it } from 'vitest';
import { getImageSelectionMessage, validateImageSelection } from '../imageSelectionValidation';

const image = (name, type, size = 128) => ({ name, type, size });

describe('validateImageSelection', () => {
  it('accepts matching supported extensions and MIME types', () => {
    for (const [name, type] of [
      ['photo.jpg', 'image/jpeg'],
      ['photo.JPEG', 'image/jpeg'],
      ['photo.png', 'image/png'],
      ['photo.webp', 'image/webp']
    ]) {
      expect(validateImageSelection(image(name, type))).toMatchObject({ valid: true });
    }
  });

  it('rejects mismatched, missing and unsupported format declarations', () => {
    for (const file of [
      image('photo.png', 'image/jpeg'),
      image('photo.jpg', ''),
      image('photo.txt', 'image/png'),
      image('photo.svg', 'image/svg+xml')
    ]) {
      expect(validateImageSelection(file)).toMatchObject({ valid: false, code: 'INVALID_IMAGE_TYPE' });
    }
  });

  it('rejects GIF with the privacy-specific operator message', () => {
    const result = validateImageSelection(image('animation.gif', 'image/gif'));
    expect(result).toMatchObject({ valid: false, code: 'IMAGE_PRIVACY_UNSUPPORTED' });
    expect(getImageSelectionMessage(result.code)).toMatch(/privacidad.*GIF/i);
  });

  it('distinguishes empty, invalid, exact-limit, and oversized files', () => {
    const maxBytes = 5 * 1024 * 1024;
    expect(validateImageSelection(image('photo.png', 'image/png', 0))).toMatchObject({
      valid: false, code: 'IMAGE_EMPTY', maxSizeBytes: 20 * 1024 * 1024
    });
    for (const size of [-1, Number.NaN, Number.POSITIVE_INFINITY, '128']) {
      expect(validateImageSelection(image('photo.png', 'image/png', size)).code).toBe('IMAGE_SIZE_INVALID');
    }
    expect(validateImageSelection(image('photo.png', 'image/png', maxBytes), { maxBytes })).toMatchObject({
      valid: true, maxSizeBytes: maxBytes
    });
    const oversized = validateImageSelection(image('photo.png', 'image/png', maxBytes + 1), { maxBytes });
    expect(oversized).toMatchObject({ valid: false, code: 'IMAGE_TOO_LARGE', maxSizeBytes: maxBytes });
    expect(getImageSelectionMessage(oversized.code, oversized)).toContain('5 MB');
    expect(getImageSelectionMessage('IMAGE_TOO_LARGE')).toContain('20 MB');
  });

  it('uses the empty-file message instead of the size-limit message', () => {
    const result = validateImageSelection(image('empty.png', 'image/png', 0));
    expect(getImageSelectionMessage(result.code, result)).toBe(
      'El archivo está vacío o no contiene una imagen válida. Selecciona otra imagen.'
    );
  });

  it('rejects absent and malformed file values', () => {
    for (const file of [null, undefined, {}, { name: 'photo.png', type: 'image/png' }]) {
      expect(validateImageSelection(file).valid).toBe(false);
    }
  });
});
