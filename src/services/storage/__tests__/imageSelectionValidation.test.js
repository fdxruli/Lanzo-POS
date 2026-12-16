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

  it('accepts the exact maximum and rejects empty, invalid and oversized files', () => {
    expect(validateImageSelection(image('photo.png', 'image/png', 20 * 1024 * 1024))).toMatchObject({ valid: true });
    for (const size of [0, -1, Number.NaN, 20 * 1024 * 1024 + 1]) {
      expect(validateImageSelection(image('photo.png', 'image/png', size)).code).toBe('IMAGE_TOO_LARGE');
    }
  });

  it('rejects absent and malformed file values', () => {
    for (const file of [null, undefined, {}, { name: 'photo.png', type: 'image/png' }]) {
      expect(validateImageSelection(file).valid).toBe(false);
    }
  });
});
