// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  state: { licenseDetails: { license_key: 'PHARMACY-QA', features: { cloud_pos_sync: true, cloud_products_sync: true } }, currentDeviceRole: 'admin', currentStaffUser: null },
  service: { invalidateContext: vi.fn(), scheduleSync: vi.fn(), syncNow: vi.fn() },
  reconcile: vi.fn().mockResolvedValue({ success: true })
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: Object.assign((selector) => selector(harness.state), {
    getState: () => harness.state
  })
}));
vi.mock('../../../services/ecommerce/ecommerceCatalogSyncService', () => ({
  ECOMMERCE_CATALOG_SYNC_REQUEST_EVENT: 'lanzo:ecommerce-catalog-sync-request',
  ecommerceCatalogSyncService: harness.service
}));
vi.mock('../../../services/ecommerce/ecommerceCatalogHydration', () => ({
  syncEcommerceCatalogAfterHydration: harness.reconcile
}));

import EcommerceCatalogSyncRuntime from '../EcommerceCatalogSyncRuntime';
import { PRODUCT_SYNC_EVENT } from '../../../services/products/productConstants';

describe('EcommerceCatalogSyncRuntime laboratory changes', () => {
  afterEach(() => {
    cleanup();
    harness.state.companyProfile = null;
    harness.service.scheduleSync.mockReset();
    harness.service.invalidateContext.mockReset();
    harness.reconcile.mockClear();
  });

  it('requests a full reconciliation when a laboratory mutation has no product IDs', () => {
    render(<EcommerceCatalogSyncRuntime />);
    act(() => {
      window.dispatchEvent(new CustomEvent(PRODUCT_SYNC_EVENT, {
        detail: { source: 'laboratoryRepository.update', operation: 'laboratory-changed', productIds: [] }
      }));
    });

    expect(harness.service.scheduleSync).toHaveBeenCalledWith({
      productIds: [], fullReconcile: true, reason: 'laboratoryRepository.update'
    });
  });

  it('reconciles again when the business profile loads after the runtime context', async () => {
    const { rerender } = render(<EcommerceCatalogSyncRuntime />);
    expect(harness.reconcile).toHaveBeenCalledTimes(1);

    await act(async () => {
      harness.state.companyProfile = { business_type: ['farmacia'] };
      rerender(<EcommerceCatalogSyncRuntime />);
      await Promise.resolve();
    });

    expect(harness.reconcile).toHaveBeenCalledTimes(2);
    expect(harness.reconcile.mock.calls[1][0]).toMatchObject({
      request: { reason: 'runtime-context-ready' },
      hydrateCloudCatalog: true
    });
  });
});
