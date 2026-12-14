// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEcommercePublicCatalogCache,
  createEcommercePublicCatalogDatabase
} from '../ecommercePublicCatalogCache';
import { createEcommercePublicService } from '../ecommercePublicService';

const databases = [];
const missingSharingRpc = {
  code: 'PGRST202',
  message: 'Could not find the function public.ecommerce_get_catalog_with_sharing in the schema cache'
};

const portalResponse = (revision) => ({
  success: true,
  portalId: 'portal-1',
  portal: {
    slug: 'mi-tienda',
    name: 'Mi tienda',
    maxOrderItems: 30,
    maxItemQuantity: 99
  },
  hours: { weekly: [], exceptions: [] },
  features: { orderInbox: true },
  catalogRevision: revision,
  cachePolicy: { schemaVersion: 3, freshSeconds: 300, maxStaleSeconds: 86400 }
});

const catalogResponse = (revision, offset = 0) => ({
  success: true,
  catalogRevision: revision,
  items: [{
    id: `product-${offset}`,
    name: 'Producto',
    price: 50,
    isAvailable: true,
    stock: { mode: 'hidden', status: null, quantity: null }
  }],
  pagination: { limit: 100, offset, hasMore: false }
});

const createService = (rpc, name) => {
  const database = createEcommercePublicCatalogDatabase(name);
  databases.push(database);
  const cache = createEcommercePublicCatalogCache({ database });
  return {
    database,
    service: createEcommercePublicService({ rpc }, { cache })
  };
};

const waitForCachedPage = async (database) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((await database.table('pages').count()) > 0) return;
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  }
  throw new Error('Catalog page was not cached');
};

afterEach(async () => {
  await Promise.all(databases.splice(0).map(async (database) => {
    database.close();
    await database.delete();
  }));
});

describe('ecommercePublicService catalog cache', () => {
  it('uses one portal rpc and zero catalog rpcs on the second visit with the same revision', async () => {
    const rpc = vi.fn(async (name) => {
      if (name === 'ecommerce_get_portal_by_slug_v2') return { data: portalResponse(7), error: null };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      if (name === 'ecommerce_get_catalog') return { data: catalogResponse(7), error: null };
      throw new Error(`Unexpected RPC ${name}`);
    });
    const { database, service } = createService(rpc, 'public-service-same-revision');

    const firstPortal = await service.getPublicPortalBySlug('mi-tienda');
    const firstCatalog = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: firstPortal.catalogRevision,
      cachePolicy: firstPortal.cachePolicy
    });
    await waitForCachedPage(database);

    const secondPortal = await service.getPublicPortalBySlug('mi-tienda');
    const secondCatalog = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: secondPortal.catalogRevision,
      cachePolicy: secondPortal.cachePolicy
    });

    expect(firstCatalog.source).toBe('network');
    expect(secondCatalog.source).toBe('cache');
    expect(rpc.mock.calls.filter(([name]) => name === 'ecommerce_get_portal_by_slug_v2')).toHaveLength(2);
    expect(rpc.mock.calls.filter(([name]) => name === 'ecommerce_get_catalog')).toHaveLength(1);
  });

  it('never reuses a previous revision and sends the expected revision to the rpc', async () => {
    let revision = 2;
    const rpc = vi.fn(async (name, params) => {
      if (name === 'ecommerce_get_portal_by_slug_v2') return { data: portalResponse(revision), error: null };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      if (name === 'ecommerce_get_catalog') {
        return { data: catalogResponse(params.p_catalog_revision, params.p_offset), error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    });
    const { database, service } = createService(rpc, 'public-service-new-revision');

    const firstPortal = await service.getPublicPortalBySlug('mi-tienda');
    await service.getPublicCatalog('mi-tienda', {
      catalogRevision: firstPortal.catalogRevision,
      cachePolicy: firstPortal.cachePolicy
    });
    await waitForCachedPage(database);
    revision = 3;

    const secondPortal = await service.getPublicPortalBySlug('mi-tienda');
    const secondCatalog = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: secondPortal.catalogRevision,
      cachePolicy: secondPortal.cachePolicy
    });

    expect(secondCatalog.catalogRevision).toBe(3);
    expect(secondCatalog.source).toBe('network');
    expect(rpc).toHaveBeenLastCalledWith('ecommerce_get_catalog', {
      p_slug: 'mi-tienda',
      p_limit: 100,
      p_offset: 0,
      p_catalog_revision: 3
    });
  });

  it('returns a cached page as read-only when the network fails', async () => {
    let online = true;
    const rpc = vi.fn(async (name) => {
      if (!online) return { data: null, error: { code: 'NETWORK', message: 'private detail' } };
      if (name === 'ecommerce_get_portal_by_slug_v2') return { data: portalResponse(5), error: null };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      return { data: catalogResponse(5), error: null };
    });
    const { database, service } = createService(rpc, 'public-service-offline');

    const portal = await service.getPublicPortalBySlug('mi-tienda');
    await service.getPublicCatalog('mi-tienda', {
      catalogRevision: portal.catalogRevision,
      cachePolicy: portal.cachePolicy
    });
    await waitForCachedPage(database);
    for (let attempt = 0; attempt < 20 && (await database.table('portalEntries').count()) === 0; attempt += 1) {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    }
    online = false;

    const offlinePortal = await service.getPublicPortalBySlug('mi-tienda', { portalId: portal.portalId });
    const offlineCatalog = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: offlinePortal.catalogRevision,
      cachePolicy: offlinePortal.cachePolicy,
      offline: true
    });

    expect(offlinePortal.offline).toBe(true);
    expect(offlineCatalog).toMatchObject({ source: 'cache', offline: true });
  });

  it('uses network-first even when the requested revision is cached', async () => {
    let productName = 'Guardado';
    const rpc = vi.fn(async (name) => {
      if (name === 'ecommerce_get_portal_by_slug_v2') return { data: portalResponse(9), error: null };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      if (name !== 'ecommerce_get_catalog') throw new Error(`Unexpected RPC ${name}`);
      return {
        data: {
          ...catalogResponse(9),
          items: [{ ...catalogResponse(9).items[0], name: productName }]
        },
        error: null
      };
    });
    const { database, service } = createService(rpc, 'public-service-network-first');
    await service.getPublicCatalog('mi-tienda', { catalogRevision: 9 });
    await waitForCachedPage(database);
    productName = 'Canónico';

    const result = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: 9,
      cacheStrategy: 'network-first'
    });

    expect(result.source).toBe('network');
    expect(result.items[0].name).toBe('Canónico');
    expect(rpc.mock.calls.filter(([name]) => name === 'ecommerce_get_catalog')).toHaveLength(2);
  });

  it('falls back to the matching cached revision when network-first fails', async () => {
    let online = true;
    const rpc = vi.fn(async (name) => {
      if (!online) return { data: null, error: { code: 'NETWORK', message: 'unavailable' } };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      return { data: catalogResponse(11), error: null };
    });
    const { database, service } = createService(rpc, 'public-service-network-fallback');
    await service.getPublicCatalog('mi-tienda', { catalogRevision: 11 });
    await waitForCachedPage(database);
    online = false;

    const result = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: 11,
      cacheStrategy: 'network-first'
    });

    expect(result).toMatchObject({ source: 'cache', offline: true, catalogRevision: 11 });
  });

  it('returns stale content and notifies the background network result', async () => {
    let productName = 'Guardado';
    const rpc = vi.fn(async (name) => {
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      return {
        data: {
          ...catalogResponse(13),
          items: [{ ...catalogResponse(13).items[0], name: productName }]
        },
        error: null
      };
    });
    const { database, service } = createService(rpc, 'public-service-swr');
    await service.getPublicCatalog('mi-tienda', { catalogRevision: 13 });
    await waitForCachedPage(database);
    productName = 'Actualizado';
    const onRevalidated = vi.fn();

    const cached = await service.getPublicCatalog('mi-tienda', {
      catalogRevision: 13,
      cacheStrategy: 'stale-while-revalidate',
      onRevalidated
    });

    expect(cached).toMatchObject({ source: 'cache' });
    await vi.waitFor(() => expect(onRevalidated).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'network' })
    ));
    expect(onRevalidated.mock.calls[0][0].items[0].name).toBe('Actualizado');
  });

  it('uses the three-argument legacy RPC only after confirming the current catalog revision', async () => {
    const rpc = vi.fn(async (name, params) => {
      if (name === 'ecommerce_get_portal_by_slug_v2') return { data: portalResponse(11), error: null };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      if (name === 'ecommerce_get_catalog' && 'p_catalog_revision' in params) {
        return {
          data: null,
          error: {
            code: 'PGRST202',
            message: 'Could not find the function public.ecommerce_get_catalog(p_catalog_revision, p_limit, p_offset, p_slug) in the schema cache'
          }
        };
      }
      if (name === 'ecommerce_get_catalog') return { data: catalogResponse(11), error: null };
      throw new Error(`Unexpected RPC ${name}`);
    });
    const { service } = createService(rpc, 'public-service-legacy-three-args');

    const result = await service.getPublicCatalog('mi-tienda', { catalogRevision: 11 });

    expect(result).toMatchObject({ catalogRevision: 11, source: 'network' });
    expect(result.items[0]).toMatchObject({ sharingAvailable: false, shareRevision: '' });
    expect(rpc).toHaveBeenCalledWith('ecommerce_get_catalog', {
      p_slug: 'mi-tienda', p_limit: 100, p_offset: 0
    });
    expect(rpc).toHaveBeenCalledWith('ecommerce_get_portal_by_slug_v2', { p_slug: 'mi-tienda' });
  });

  it('does not hide authorization failures behind a cached catalog page', async () => {
    let authorized = true;
    const rpc = vi.fn(async (name) => {
      if (!authorized) return {
        data: null,
        error: { code: 'PGRST301', status: 401, message: 'JWT expired' }
      };
      if (name === 'ecommerce_get_catalog_with_sharing') return { data: null, error: missingSharingRpc };
      return { data: catalogResponse(17), error: null };
    });
    const { database, service } = createService(rpc, 'public-service-auth-no-cache-fallback');
    await service.getPublicCatalog('mi-tienda', { catalogRevision: 17 });
    await waitForCachedPage(database);
    authorized = false;

    await expect(service.getPublicCatalog('mi-tienda', {
      catalogRevision: 17,
      cacheStrategy: 'network-first'
    })).rejects.toMatchObject({ code: 'ECOMMERCE_PUBLIC_NETWORK_ERROR' });
  });

  it('does not return cached portal data after an authorization failure', async () => {
    let authorized = true;
    const rpc = vi.fn(async () => (authorized
      ? { data: portalResponse(19), error: null }
      : { data: null, error: { code: 'PGRST301', status: 403, message: 'Access denied' } }));
    const { database, service } = createService(rpc, 'public-service-portal-auth-no-cache-fallback');
    const portal = await service.getPublicPortalBySlug('mi-tienda');
    await vi.waitFor(async () => expect(await database.table('portalEntries').count()).toBe(1));
    authorized = false;

    await expect(service.getPublicPortalBySlug('mi-tienda', {
      portalId: portal.portalId
    })).rejects.toMatchObject({ code: 'ECOMMERCE_PUBLIC_NETWORK_ERROR' });
  });
});
