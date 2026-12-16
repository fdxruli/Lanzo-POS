import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ reconcileStaleImageUploads: vi.fn() }));
vi.mock('../../storage/imageUploadService', () => ({
  reconcileStaleImageUploads: (...args) => mocks.reconcileStaleImageUploads(...args)
}));

import { reconcileLocalProductImageUploads } from '../productImageLifecycleCoordinator';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reconcileStaleImageUploads.mockResolvedValue({ success: true, reconciled: 0, removed: 0 });
});
afterEach(() => vi.restoreAllMocks());

describe('product image lifecycle coordinator', () => {
  it('runs server-side branding reconciliation without reading or batching the local product queue', async () => {
    await expect(reconcileLocalProductImageUploads({ licenseKey: 'synthetic-license-key' }))
      .resolves.toEqual({ success: true, reconciled: 0, removed: 0 });
    expect(mocks.reconcileStaleImageUploads).toHaveBeenCalledWith({ licenseKey: 'synthetic-license-key' });
  });

  it('does not start opportunistic reconciliation without a tenant license', async () => {
    await expect(reconcileLocalProductImageUploads({ licenseKey: '' }))
      .resolves.toEqual({ success: false, skipped: 'license_required' });
    expect(mocks.reconcileStaleImageUploads).not.toHaveBeenCalled();
  });
});
