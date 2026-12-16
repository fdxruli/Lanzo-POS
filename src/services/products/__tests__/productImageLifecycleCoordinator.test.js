import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listUnsyncedLocalProductsForImageLifecycle: vi.fn(),
  protectPendingProductImageUploads: vi.fn(),
  reconcileStaleImageUploads: vi.fn(),
  getProductPublicImageUrl: vi.fn((product) => product?.imageUrl || product?.image_url || null)
}));

vi.mock('../productLocalRepository', () => ({
  productLocalRepository: { listUnsyncedLocalProductsForImageLifecycle: (...args) => mocks.listUnsyncedLocalProductsForImageLifecycle(...args) }
}));
vi.mock('../productImageMigrationService', () => ({
  getProductPublicImageUrl: (...args) => mocks.getProductPublicImageUrl(...args)
}));
vi.mock('../../storage/imageUploadService', () => ({
  protectPendingProductImageUploads: (...args) => mocks.protectPendingProductImageUploads(...args),
  reconcileStaleImageUploads: (...args) => mocks.reconcileStaleImageUploads(...args)
}));

import { reconcileLocalProductImageUploads } from '../productImageLifecycleCoordinator';

const path = (id) => `public_uploads/${'a'.repeat(64)}/product-image/12345678-1234-1234-1234-${id}.webp`;
const url = (objectPath) => `https://project.supabase.co/storage/v1/object/public/images/${objectPath}`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listUnsyncedLocalProductsForImageLifecycle.mockResolvedValue([]);
  mocks.protectPendingProductImageUploads.mockResolvedValue({ success: true, protected: 0 });
  mocks.reconcileStaleImageUploads.mockResolvedValue({ success: true, reconciled: 0, removed: 0 });
});
afterEach(() => vi.restoreAllMocks());

describe('product image lifecycle coordinator', () => {
  it('refreshes protection for unsynced local product images before server reconciliation', async () => {
    const first = path('111111111111');
    const second = path('222222222222');
    mocks.listUnsyncedLocalProductsForImageLifecycle.mockResolvedValue([
      { imageUrl: url(first) },
      { image_url: url(first) },
      { image: 'img-local-only' },
      { imageUrl: url(second), deletedAt: '2026-12-01T00:00:00Z' }
    ]);

    await reconcileLocalProductImageUploads({ licenseKey: 'synthetic-license-key' });

    expect(mocks.protectPendingProductImageUploads).toHaveBeenCalledWith({
      licenseKey: 'synthetic-license-key', paths: [first]
    });
    expect(mocks.protectPendingProductImageUploads.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.reconcileStaleImageUploads.mock.invocationCallOrder[0]);
  });

  it('skips cleanup if the local outbox image set exceeds the bounded protection batch', async () => {
    mocks.listUnsyncedLocalProductsForImageLifecycle.mockResolvedValue(
      Array.from({ length: 101 }, (_, index) => ({ imageUrl: url(path(String(index).padStart(12, '0'))) }))
    );

    await expect(reconcileLocalProductImageUploads({ licenseKey: 'synthetic-license-key' }))
      .resolves.toEqual({ success: false, skipped: 'local_pending_image_limit' });
    expect(mocks.protectPendingProductImageUploads).not.toHaveBeenCalled();
    expect(mocks.reconcileStaleImageUploads).not.toHaveBeenCalled();
  });

  it('fails closed if local tenant records cannot be read', async () => {
    mocks.listUnsyncedLocalProductsForImageLifecycle.mockRejectedValue(new Error('IndexedDB unavailable'));

    await expect(reconcileLocalProductImageUploads({ licenseKey: 'synthetic-license-key' }))
      .rejects.toThrow('IndexedDB unavailable');
    expect(mocks.reconcileStaleImageUploads).not.toHaveBeenCalled();
  });
});
