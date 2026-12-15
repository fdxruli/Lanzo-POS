// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEcommercePublicService,
  ecommercePublicClient,
  EcommercePublicError,
} from '../ecommercePublicService';
import { supabasePublicClient } from '../../supabasePublic';

const orderResponse = (overrides = {}) => ({
  success: true,
  idempotent: false,
  order: {
    id: 'order-uuid',
    code: 'PED-1001',
    status: 'new',
    total: '100.00',
    currency: 'MXN',
    fulfillmentMethod: 'pickup',
    createdAt: '2026-07-10T12:00:00.000Z',
  },
  whatsapp: {
    phone: '529610000000',
    message: 'Pedido preparado',
    url: 'https://wa.me/529610000000?text=Pedido%20preparado',
  },
  ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ecommercePublicService', () => {
  it('uses the isolated public Supabase client for the public store', () => {
    expect(ecommercePublicClient).toBe(supabasePublicClient);
  });

  it('uses the public portal and catalog RPC contracts and normalizes features', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        data: {
          success: true,
          portal: {
            slug: 'mi-negocio',
            name: 'Mi negocio',
            contactEmail: 'contacto@example.com',
            address: 'S/N, Centro, Comitán de Domínguez, Chiapas, C.P. 30000',
            addressStreet: 'S/N',
            addressNeighborhood: 'Centro',
            addressMunicipality: 'Comitán de Domínguez',
            addressState: 'Chiapas',
            addressPostalCode: '30000',
            maxOrderItems: 30,
            maxItemQuantity: 99
          },
          hours: { weekly: [], exceptions: [] },
          features: { stockVisibility: false, orderInbox: true, whatsappCheckout: true },
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          items: [{
            id: 'product-1',
            name: 'Producto',
            price: '50.00',
            isAvailable: true,
            stock: { mode: 'hidden', status: null, quantity: null },
          }],
          pagination: { limit: 100, offset: 0, hasMore: false },
        },
        error: null,
      });
    const service = createEcommercePublicService({ rpc });

    const portal = await service.getPublicPortalBySlug('mi-negocio');
    const catalog = await service.getPublicCatalog('mi-negocio', { limit: 100, offset: 0 });

    expect(portal.portal.name).toBe('Mi negocio');
    expect(portal.portal.contactEmail).toBe('contacto@example.com');
    expect(portal.portal.addressStreet).toBe('S/N');
    expect(portal.portal.addressNeighborhood).toBe('Centro');
    expect(portal.portal.addressMunicipality).toBe('Comitán de Domínguez');
    expect(portal.portal.addressState).toBe('Chiapas');
    expect(portal.portal.addressPostalCode).toBe('30000');
    expect(portal.features).toMatchObject({ orderInbox: true, whatsappCheckout: true });
    expect(catalog.items[0]).toMatchObject({ price: 50, currency: 'MXN' });
    expect(rpc).toHaveBeenNthCalledWith(1, 'ecommerce_get_portal_by_slug_v2', { p_slug: 'mi-negocio' });
    expect(rpc).toHaveBeenNthCalledWith(2, 'ecommerce_get_catalog_with_sharing', {
      p_slug: 'mi-negocio',
      p_limit: 100,
      p_offset: 0,
    });
  });

  it('resolves an individual shared product by ID without paging the catalog', async () => {
    const productId = '00000000-0000-4000-8000-000000000001';
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: true,
        catalogRevision: 7,
        product: {
          id: productId,
          name: 'Producto compartido',
          price: '75.50',
          currency: 'MXN',
          isAvailable: false,
          sharingAvailable: true,
          stock: { mode: 'status', status: 'out_of_stock', quantity: null },
        },
      },
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    const result = await service.getPublicProduct(' Mi-Negocio ', productId);

    expect(result).toMatchObject({
      catalogRevision: 7,
      product: {
        id: productId,
        name: 'Producto compartido',
        price: 75.5,
        isAvailable: false,
        sharingAvailable: true,
        stock: { status: 'out_of_stock' },
      },
    });
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledWith('ecommerce_get_public_product', {
      p_slug: 'mi-negocio',
      p_product_id: productId,
    });
  });

  it('resolves an individual shared product by its persistent short alias', async () => {
    const shareCode = 'Ab12Cd34Ef56Gh';
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: true,
        catalogRevision: 8,
        product: {
          id: '00000000-0000-4000-8000-000000000001',
          shareCode,
          name: 'Producto con alias',
          price: '20.00',
          currency: 'MXN',
          sharingAvailable: true,
          shareRevision: '0123456789abcdef01234567',
        },
      },
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    const result = await service.getPublicProductByShareCode(' Mi-Negocio ', shareCode);

    expect(result).toMatchObject({
      catalogRevision: 8,
      product: {
        name: 'Producto con alias',
        shareCode,
        sharingAvailable: true,
      },
    });
    expect(rpc).toHaveBeenCalledWith('ecommerce_get_public_product_by_share_code', {
      p_slug: 'mi-negocio',
      p_share_code: shareCode,
    });
  });

  it('fails closed when the direct-product RPC does not authorize sharing', async () => {
    const productId = '00000000-0000-4000-8000-000000000001';
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: true,
        catalogRevision: 7,
        product: { id: productId, name: 'No compartible', price: 1, sharingAvailable: false },
      },
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    await expect(service.getPublicProduct('mi-negocio', productId)).rejects.toMatchObject({
      code: 'ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE',
    });
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledWith('ecommerce_get_public_product', {
      p_slug: 'mi-negocio',
      p_product_id: productId,
    });
  });

  it('marks corrupt public catalog prices and wholesale tiers as ineligible', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: true,
        catalogRevision: 1,
        items: [
          { id: 'null-price', name: 'Sin precio', price: null },
          { id: 'negative-price', name: 'Precio negativo', price: -1 },
          { id: 'text-price', name: 'Precio textual', price: 'incorrecto' },
          { id: 'extreme-price', name: 'Precio extremo', price: '10000000000.00' },
          {
            id: 'bad-tier', name: 'Tier inválido', price: '10.00', wholesaleEnabled: true,
            wholesaleTiers: [{ sourceTierRef: 'tier-1', minQuantity: 2, unitPrice: 'incorrecto' }]
          },
          { id: 'valid-free', name: 'Gratis', price: '0.00' }
        ],
        pagination: { limit: 100, offset: 0, hasMore: false }
      },
      error: null
    });
    const service = createEcommercePublicService({ rpc });

    const catalog = await service.getPublicCatalog('mi-negocio', { cache: false });

    expect(catalog.items.map(({ id, pricingValid }) => ({ id, pricingValid }))).toEqual([
      { id: 'null-price', pricingValid: false },
      { id: 'negative-price', pricingValid: false },
      { id: 'text-price', pricingValid: false },
      { id: 'extreme-price', pricingValid: false },
      { id: 'bad-tier', pricingValid: false },
      { id: 'valid-free', pricingValid: true }
    ]);
  });

  it('sends the accepted price snapshot without trusting arbitrary display prices', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: orderResponse(), error: null });
    const service = createEcommercePublicService({ rpc });

    const result = await service.createPublicOrder(' mi-negocio ', {
      customer: {
        name: ' Cliente ',
        phone: ' 961 000 0000 ',
        address: 'No debe enviarse en pickup',
        notes: ' Sin cebolla ',
        fulfillmentMethod: 'pickup',
        licenseId: 'private',
      },
      items: [{
        productId: 'product-1',
        quantity: 2,
        price: 999,
        total: 1998,
        acceptedPricing: {
          pricingMode: 'standard',
          baseUnitPrice: '100.00',
          wholesaleBaseUnitPrice: null,
          appliedUnitPrice: '100.00',
          wholesaleTierRef: null,
          wholesaleMinQuantity: null,
          variantAdjustment: '0.00',
          optionsAdjustment: '0.00',
          lineTotal: '200.00'
        },
        name: 'Manipulado',
        stock: 100,
      }],
      idempotencyKey: ' web-secure-key ',
    });

    expect(rpc).toHaveBeenCalledWith('ecommerce_create_order', {
      p_slug: 'mi-negocio',
      p_customer: {
        name: 'Cliente',
        phone: '961 000 0000',
        address: '',
        notes: 'Sin cebolla',
        fulfillmentMethod: 'pickup',
      },
      p_items: [{
        productId: 'product-1',
        quantity: 2,
        acceptedPricing: {
          pricingMode: 'standard',
          baseUnitPrice: '100.00',
          wholesaleBaseUnitPrice: null,
          appliedUnitPrice: '100.00',
          wholesaleTierRef: null,
          wholesaleMinQuantity: null,
          variantAdjustment: '0.00',
          optionsAdjustment: '0.00',
          lineTotal: '200.00'
        }
      }],
      p_idempotency_key: 'web-secure-key',
    });
    expect(JSON.stringify(rpc.mock.calls[0][1])).not.toContain('999');
    expect(JSON.stringify(rpc.mock.calls[0][1])).not.toContain('Manipulado');
    expect(result).toMatchObject({
      success: true,
      idempotent: false,
      order: { code: 'PED-1001', total: 100 },
    });
  });

  it('normalizes an idempotent success and keeps the server order', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: orderResponse({ idempotent: true }),
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    const result = await service.createPublicOrder('mi-negocio', {
      customer: { name: 'Cliente', phone: '9610000000', fulfillmentMethod: 'pickup' },
      items: [{ productId: 'product-1', quantity: 1 }],
      idempotencyKey: 'web-key',
    });

    expect(result.idempotent).toBe(true);
    expect(result.order).toMatchObject({ code: 'PED-1001', total: 100 });
  });

  it('sends only the bounded structured delivery address and a compatible legacy address', async () => {
    const deliveryResponse = orderResponse();
    deliveryResponse.order.fulfillmentMethod = 'delivery';
    const rpc = vi.fn().mockResolvedValue({
      data: deliveryResponse,
      error: null
    });
    const service = createEcommercePublicService({ rpc });

    await service.createPublicOrder('mi-negocio', {
      customer: {
        name: 'Cliente',
        phone: '9610000000',
        address: 'legacy value must not win',
        deliveryAddress: {
          street: ' Avenida Central ',
          exteriorNumber: ' 24 ',
          interiorNumber: ' B ',
          neighborhood: ' Centro ',
          municipality: ' Tuxtla Gutiérrez ',
          state: ' Chiapas ',
          postalCode: '29000',
          reference: ' Frente al parque ',
          secret: 'must not be sent'
        },
        notes: 'Notas',
        fulfillmentMethod: 'delivery'
      },
      items: [{ productId: 'product-1', quantity: 1 }],
      idempotencyKey: 'web-structured-address'
    });

    expect(rpc).toHaveBeenCalledWith('ecommerce_create_order', expect.objectContaining({
      p_customer: {
        name: 'Cliente',
        phone: '9610000000',
        address: 'Avenida Central #24 Int. B, Centro, Tuxtla Gutiérrez, Chiapas, CP 29000',
        deliveryAddress: {
          street: 'Avenida Central',
          exteriorNumber: '24',
          interiorNumber: 'B',
          neighborhood: 'Centro',
          municipality: 'Tuxtla Gutiérrez',
          state: 'Chiapas',
          postalCode: '29000',
          reference: 'Frente al parque'
        },
        notes: 'Notas',
        fulfillmentMethod: 'delivery'
      }
    }));
    expect(JSON.stringify(rpc.mock.calls[0][1].p_customer)).not.toContain('secret');
  });

  it('rejects a WhatsApp URL outside https://wa.me without losing confirmation', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: orderResponse({
        whatsapp: { phone: '529610000000', message: 'Pedido', url: 'https://evil.example/steal' },
      }),
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    const result = await service.createPublicOrder('mi-negocio', {
      customer: { name: 'Cliente', phone: '9610000000', fulfillmentMethod: 'pickup' },
      items: [{ productId: 'product-1', quantity: 1 }],
      idempotencyKey: 'web-key',
    });

    expect(result.order.code).toBe('PED-1001');
    expect(result.whatsapp.url).toBe('');
  });

  it('maps checkout error codes and never exposes the raw PostgREST message', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: false,
        error: { code: 'ECOMMERCE_DUPLICATE_PRODUCT', message: 'relation and secret internals' },
      },
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {},
      items: [],
      idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      code: 'ECOMMERCE_DUPLICATE_PRODUCT',
      message: 'El carrito contiene productos repetidos. Actualízalo e intenta nuevamente.',
    });
  });

  it.each([
    ['ECOMMERCE_MIN_ORDER_NOT_REACHED', 'El pedido no alcanza el'],
    ['ECOMMERCE_DELIVERY_MUNICIPALITY_REQUIRED', 'Escribe el municipio o ciudad'],
    ['ECOMMERCE_DELIVERY_POSTAL_CODE_INVALID', 'código postal válido'],
    ['ECOMMERCE_DELIVERY_ADDRESS_INVALID', 'Revisa los datos de la dirección'],
    ['ECOMMERCE_CATALOG_REVISION_CHANGED', 'El catálogo cambió mientras preparabas el pedido.'],
    ['ECOMMERCE_PRODUCT_NOT_AVAILABLE', 'Este producto ya no está disponible.'],
    ['ECOMMERCE_RATE_LIMITED', 'Se realizaron demasiados intentos.'],
    ['ECOMMERCE_ORDER_CREATE_FAILED', 'No pudimos procesar el pedido en este momento.'],
  ])('maps %s to a controlled checkout message', async (code, safeMessage) => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: false,
        error: { code, message: 'private database detail' },
      },
      error: null,
    });
    const service = createEcommercePublicService({ rpc });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {},
      items: [],
      idempotencyKey: 'web-key',
    })).rejects.toMatchObject({ code, message: expect.stringContaining(safeMessage) });

    await service.createPublicOrder('mi-negocio', {
      customer: {},
      items: [],
      idempotencyKey: 'web-key',
    }).catch((error) => {
      expect(error.message).not.toContain('private database detail');
    });
  });

  it('keeps a structured stock rejection as a business error instead of a network error', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: {
          success: false,
          error: {
            code: 'STOCK_INSUFFICIENT',
            available_quantity: 3,
            requested_quantity: 6,
          },
        },
        error: null,
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      code: 'STOCK_INSUFFICIENT',
      category: 'business',
      message: 'No hay existencias suficientes para la cantidad solicitada. Disponibles: 3.',
      retryable: false,
      preserveCart: true,
      action: 'adjust_quantity',
    });
  });

  it('maps a zero structured availability to a safe unavailable message', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: {
          success: false,
          error: { code: 'STOCK_INSUFFICIENT', availableQuantity: 0 },
        },
        error: null,
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      code: 'STOCK_INSUFFICIENT',
      message: 'Este producto ya no está disponible. Actualiza tu carrito e inténtalo nuevamente.',
      category: 'business',
      retryable: false,
      preserveCart: true,
    });
  });

  it('normalizes a known PostgreSQL domain exception without exposing its raw transport payload', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { code: 'P0001', message: 'ECOMMERCE_INSUFFICIENT_STOCK' },
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      code: 'ECOMMERCE_INSUFFICIENT_STOCK',
      category: 'business',
      retryable: false,
      preserveCart: true,
      action: 'adjust_quantity',
    });
  });

  it.each([
    ['Failed to fetch', 'TypeError'],
    ['ERR_CONNECTION_CLOSED', 'Error'],
    ['Request timed out', 'Error'],
    ['The operation was aborted', 'AbortError'],
  ])('uses the connection message only for a %s transport failure', async (message, name) => {
    const transportError = Object.assign(new Error(message), { name });
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({ data: null, error: transportError }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {},
      items: [],
      idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      code: 'ECOMMERCE_PUBLIC_NETWORK_ERROR',
      category: 'network',
      message: 'No hay conexión con el servidor. Revisa tu conexión e inténtalo nuevamente.',
      retryable: true,
      preserveCart: true,
    });
  });

  it.each([
    [401, 'auth', 'Tu sesión no está autorizada para confirmar este pedido. Recarga la tienda e inténtalo nuevamente.'],
    [403, 'auth', 'Tu sesión no está autorizada para confirmar este pedido. Recarga la tienda e inténtalo nuevamente.'],
    [409, 'conflict', 'El pedido ya está siendo procesado o ya fue registrado. Verifica tus pedidos antes de intentarlo nuevamente.'],
    [500, 'server', 'No pudimos procesar el pedido en este momento. Inténtalo nuevamente más tarde.'],
  ])('normalizes HTTP %i as a safe %s checkout error', async (status, category, message) => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { code: 'PGRST999', status, message: 'internal transport detail' },
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({ category, status, message, preserveCart: true });
  });

  it('uses a safe validation message for an HTTP validation response', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { code: 'PGRST999', status: 422, message: 'database validation detail' },
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      category: 'validation',
      message: 'Revisa la información del pedido e inténtalo nuevamente.',
      retryable: false,
      preserveCart: true,
    });
  });

  it('keeps unknown errors safe and does not mislabel them as connection failures', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { code: 'PGRST999', message: 'private database detail' },
      }),
    });

    await expect(service.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({
      category: 'unknown',
      message: 'No pudimos confirmar el pedido. Inténtalo nuevamente más tarde.',
      retryable: false,
      preserveCart: true,
    });
  });

  it('uses a checkout-specific safe message for timeout', async () => {
    vi.useFakeTimers();
    const service = createEcommercePublicService({
      rpc: vi.fn(() => new Promise(() => {})),
    });

    const capturedError = service.createPublicOrder('mi-negocio', {
      customer: {},
      items: [],
      idempotencyKey: 'web-key',
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(12_001);

    await expect(capturedError).resolves.toMatchObject({
      code: 'ECOMMERCE_PUBLIC_TIMEOUT',
      message: 'No hay conexión con el servidor. Revisa tu conexión e inténtalo nuevamente.',
    });
  });

  it('keeps hidden stock hidden and normalizes exact stock as an integer', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: {
          success: true,
          items: [
            { id: 'hidden', name: 'Oculto', price: 50, stock: { mode: 'hidden', quantity: 999 } },
            { id: 'exact', name: 'Exacto', price: 50, stock: { mode: 'exact', quantity: 3.8 } },
          ],
          pagination: {},
        },
        error: null,
      }),
    });

    const result = await service.getPublicCatalog('mi-negocio');
    expect(result.items[0].stock).toEqual({ mode: 'hidden', status: null, quantity: null });
    expect(result.items[1].stock).toEqual({ mode: 'exact', status: null, quantity: 3 });
  });

  it('maps an unavailable portal to a safe public error', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: { success: false, error: { code: 'ECOMMERCE_PORTAL_NOT_FOUND', message: 'detalle interno' } },
        error: null,
      }),
    });

    await expect(service.getPublicPortalBySlug('missing')).rejects.toEqual(
      expect.objectContaining({
        name: 'EcommercePublicError',
        code: 'ECOMMERCE_PORTAL_NOT_FOUND',
        message: 'Esta tienda no está disponible.',
      })
    );
  });

  it('preserves a paused code without exposing the RPC message or cached portal', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { success: false, error: { code: 'ECOMMERCE_PORTAL_PAUSED', message: 'private detail' } },
      error: null,
    });
    const cache = { getPortal: vi.fn() };
    const service = createEcommercePublicService({ rpc }, { cache });
    await expect(service.getPublicPortalBySlug('paused-store', {
      portalId: '00000000-0000-0000-0000-000000000001',
    })).rejects.toMatchObject({
      code: 'ECOMMERCE_PORTAL_PAUSED',
      message: 'Esta tienda no está disponible.',
    });
    expect(cache.getPortal).not.toHaveBeenCalled();
  });

  it('allowlists only a valid paused contact from the RPC error', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: {
      success: false,
      error: { code: 'ECOMMERCE_PORTAL_PAUSED', message: 'secret', license: 'secret' },
      pausedContact: { whatsappPhone: '+52 (961) 000-0000', licenseId: 'secret' },
      plan: 'pro_monthly',
    }, error: null });
    const service = createEcommercePublicService({ rpc });
    const failure = await service.getPublicPortalBySlug('paused-store').catch((error) => error);
    expect(failure.pausedContact).toEqual({ whatsappPhone: '529610000000' });
    expect(JSON.stringify(failure)).not.toContain('secret');
    expect(JSON.stringify(failure)).not.toContain('pro_monthly');
  });

  it('ignores contact metadata on not found', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: {
      success: false, error: { code: 'ECOMMERCE_PORTAL_NOT_FOUND' },
      pausedContact: { whatsappPhone: '529610000000' },
    }, error: null });
    const failure = await createEcommercePublicService({ rpc })
      .getPublicPortalBySlug('missing-store').catch((error) => error);
    expect(failure.pausedContact).toBeUndefined();
  });

  it('does not revive a cached published portal after authoritative not found', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { success: false, error: { code: 'ECOMMERCE_PORTAL_NOT_FOUND' } },
      error: null,
    });
    const cache = { getPortal: vi.fn().mockResolvedValue({ portal: { name: 'Old store' } }) };
    const service = createEcommercePublicService({ rpc }, { cache });
    await expect(service.getPublicPortalBySlug('missing-store', {
      portalId: '00000000-0000-0000-0000-000000000001',
    })).rejects.toMatchObject({ code: 'ECOMMERCE_PORTAL_NOT_FOUND' });
    expect(cache.getPortal).not.toHaveBeenCalled();
  });

  it('retries one transient public portal read and returns the recovered store', async () => {
    const retryDelay = vi.fn(async () => {});
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: null, error: { message: 'connection closed' } })
      .mockResolvedValueOnce({
        data: {
          success: true,
          portal: { slug: 'mi-negocio', name: 'Mi negocio' },
          hours: { weekly: [], exceptions: [] },
          features: {},
        },
        error: null,
      });
    const service = createEcommercePublicService({ rpc }, {
      cache: null,
      publicReadRetryDelay: retryDelay,
      publicReadRetryDelayMs: 1,
    });

    await expect(service.getPublicPortalBySlug('mi-negocio')).resolves.toMatchObject({
      portal: { name: 'Mi negocio' },
      source: 'network',
      offline: false,
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(retryDelay).toHaveBeenCalledOnce();
  });

  it('does not retry a public business error or a mutable checkout operation', async () => {
    const retryDelay = vi.fn(async () => {});
    const portalRpc = vi.fn().mockResolvedValue({
      data: { success: false, error: { code: 'ECOMMERCE_PORTAL_NOT_FOUND' } },
      error: null,
    });
    const service = createEcommercePublicService({ rpc: portalRpc }, {
      cache: null,
      publicReadRetryDelay: retryDelay,
    });
    await expect(service.getPublicPortalBySlug('missing')).rejects.toMatchObject({
      code: 'ECOMMERCE_PORTAL_NOT_FOUND',
    });
    expect(portalRpc).toHaveBeenCalledOnce();
    expect(retryDelay).not.toHaveBeenCalled();

    const checkoutRpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'fetch failed' } });
    const checkoutService = createEcommercePublicService({ rpc: checkoutRpc }, {
      publicReadRetryDelay: retryDelay,
    });
    await expect(checkoutService.createPublicOrder('mi-negocio', {
      customer: {}, items: [], idempotencyKey: 'web-key',
    })).rejects.toMatchObject({ code: 'ECOMMERCE_PUBLIC_NETWORK_ERROR' });
    expect(checkoutRpc).toHaveBeenCalledOnce();
  });

  it('does not expose Supabase network details while loading the store', async () => {
    const service = createEcommercePublicService({
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'relation ecommerce_portals does not exist' },
      }),
    });

    try {
      await service.getPublicCatalog('mi-negocio');
      throw new Error('Expected request to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(EcommercePublicError);
      expect(error.message).toBe('No se pudo cargar la tienda. Revisa tu conexión e intenta nuevamente.');
      expect(error.message).not.toContain('relation');
    }
  });
});
