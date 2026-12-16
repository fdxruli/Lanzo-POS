// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db/dexie', () => ({ db: { isOpen: () => true }, STORES: { IMAGES: 'images', MENU: 'menu' } }));
vi.mock('../../storage/imageUploadService', () => ({ uploadProductImage: vi.fn() }));

import { migrateLegacyProductImages, prepareProductImageForCloud } from '../productImageMigrationService';

describe('prepareProductImageForCloud', () => {
  it('uses the original selected file for cloud publication while retaining the processed local image', async () => {
    const original = new File(['source'], 'source.png', { type: 'image/png' });
    const compressed = new Blob(['compressed'], { type: 'image/webp' });
    const uploadImage = vi.fn().mockResolvedValue({
      publicUrl: 'https://cdn.example.test/product.png', bucket: 'products', path: 'product.png', mimeType: 'image/png', optimized: true, originalSizeBytes: 6, uploadedSizeBytes: 4
    });

    const result = await prepareProductImageForCloud({
      productData: { image: compressed, imageUploadSource: original }, licenseKey: 'license', cloudEnabled: true, uploadImage
    });

    expect(uploadImage).toHaveBeenCalledWith(original, 'license');
    expect(result.productPayload.image).toBe(compressed);
    expect(result.productPayload.imageUploadSource).toBeUndefined();
    expect(result.productPayload.imageUrl).toBe('https://cdn.example.test/product.png');
  });

  it('preserves existing public media without uploading it again', async () => {
    const uploadImage = vi.fn();
    const result = await prepareProductImageForCloud({
      productData: { name: 'Producto' }, existingProduct: { imageUrl: 'https://cdn.example.test/existing.png', imageRef: 'img-existing' }, licenseKey: 'license', cloudEnabled: true, uploadImage
    });

    expect(result.status).toBe('already_public');
    expect(result.productPayload).toMatchObject({ imageUrl: 'https://cdn.example.test/existing.png', imageRef: 'img-existing' });
    expect(uploadImage).not.toHaveBeenCalled();
  });

  it('treats image removal as explicit and never uploads the previous image', async () => {
    const uploadImage = vi.fn();
    const result = await prepareProductImageForCloud({
      productData: { imageRemoved: true, image: new File(['new'], 'new.png', { type: 'image/png' }) }, existingProduct: { imageUrl: 'https://cdn.example.test/existing.png', imageRef: 'img-existing' }, licenseKey: 'license', cloudEnabled: true, uploadImage
    });

    expect(result.status).toBe('removed');
    expect(result.productPayload).toMatchObject({ image: null, imageUrl: null, imageRef: null });
    expect(uploadImage).not.toHaveBeenCalled();
  });

  it('protects an uploaded image while its product waits in the local Cloud outbox', async () => {
    const retainForPendingSave = vi.fn().mockResolvedValue({ retained: true });
    const uploadImage = vi.fn().mockResolvedValue({
      publicUrl: 'https://cdn.example.test/pending.webp', retainForPendingSave
    });
    const summary = await migrateLegacyProductImages({
      products: [{ id: 'product-pending', name: 'Producto pendiente', image: 'img-pending', imageUploadSource: new File(['image'], 'pending.png', { type: 'image/png' }) }],
      licenseKey: 'license',
      cloudEnabled: true,
      uploadImage,
      saveProduct: async () => ({ success: true, pending: true })
    });

    expect(summary).toMatchObject({ attempted: 1, migrated: 1, failed: 0 });
    expect(retainForPendingSave).toHaveBeenCalledOnce();
  });

  it('does not retain an upload when product persistence failed', async () => {
    const retainForPendingSave = vi.fn();
    const uploadImage = vi.fn().mockResolvedValue({
      publicUrl: 'https://cdn.example.test/failed.webp', retainForPendingSave
    });
    const summary = await migrateLegacyProductImages({
      products: [{ id: 'product-failed', name: 'Producto fallido', image: 'img-failed', imageUploadSource: new File(['image'], 'failed.png', { type: 'image/png' }) }],
      licenseKey: 'license',
      cloudEnabled: true,
      uploadImage,
      saveProduct: async () => ({ success: false, message: 'save rejected' })
    });

    expect(summary).toMatchObject({ attempted: 1, migrated: 0, failed: 1 });
    expect(retainForPendingSave).not.toHaveBeenCalled();
  });
});
