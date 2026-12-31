import { describe, expect, it, vi } from 'vitest';
import { ADMIN_STATIC_CACHE } from '../adminRuntimeCache';
import { collectSupplierModuleAssets, inspectSupplierOfflineResources } from '../supplierOfflineResources';

const origin = 'https://lanzo.example';
const page = `${origin}/assets/SupplierCatalogPage-Abc123.js`;
const dependency = `${origin}/assets/supplierCatalogRepository-Qwe456.js`;
const style = `${origin}/assets/SupplierCatalogPage-Zxc987.css`;
const worker = `${origin}/assets/supplierImport.worker-Bnm234.js`;
const response = () => ({ ok: true });

describe('optional supplier offline resources', () => {
  it('collects only same-origin hashed JS and CSS loaded with the module', () => {
    expect(collectSupplierModuleAssets({ moduleUrl: page, startedAt: 10, origin, resourceEntries: [
      { name: dependency, startTime: 10 },
      { name: style, startTime: 11 },
      { name: `${origin}/assets/old-Poi456.js`, startTime: 9 },
      { name: 'https://cdn.example/private.js', startTime: 11 },
      { name: `${origin}/api/supplier`, startTime: 11 }
    ] })).toEqual([page, dependency, style]);
  });

  it('does not trust a preparation flag when a module, dependency, style, or worker is absent from Cache Storage', async () => {
    const match = vi.fn(async (value) => value === page || value === dependency || value === style ? response() : undefined);
    const cacheStorage = { open: vi.fn(async () => ({ match })) };
    await expect(inspectSupplierOfflineResources({ assetUrls: [page, dependency, style], workerUrl: worker,
      cacheStorage, serviceWorkerController: {}, origin })).resolves.toMatchObject({
      ready: false, reason: 'cached_asset_missing', missing: [worker]
    });
    expect(cacheStorage.open).toHaveBeenCalledWith(ADMIN_STATIC_CACHE);
    expect(match).toHaveBeenCalledWith(page, { ignoreVary: true });
  });

  it('requires a controlling Service Worker and verifies every prepared asset after restart', async () => {
    const match = vi.fn(async () => response());
    const cacheStorage = { open: vi.fn(async () => ({ match })) };
    await expect(inspectSupplierOfflineResources({ assetUrls: [page, dependency, style], workerUrl: worker,
      cacheStorage, serviceWorkerController: null, origin })).resolves.toMatchObject({
      ready: false, reason: 'service_worker_not_controlling'
    });
    await expect(inspectSupplierOfflineResources({ assetUrls: [page, dependency, style], workerUrl: worker,
      cacheStorage, serviceWorkerController: {}, origin })).resolves.toMatchObject({ ready: true, missing: [] });
    expect(match).toHaveBeenCalledTimes(4);
  });
});
