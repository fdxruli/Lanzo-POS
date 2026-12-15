import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductOgHandler } from '../../api/og/product.js';

const SLUG = 'tienda-segura';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const ENDPOINT = `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&shareCode=${SHARE_CODE}&rv=0123456789abcdef01234567&format=status`;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
let imageCalls;

function createPngBytes({ width, height }) {
  const bytes = new Uint8Array(1_001);
  bytes.set(PNG_SIGNATURE);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

async function readPngDimensions(response) {
  const bytes = await response.arrayBuffer();
  const view = new DataView(bytes);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

class FakeImageResponse {
  constructor(element, options) {
    imageCalls.push({ element, options });
    return new Response(createPngBytes(options), { status: options.status });
  }
}

const portal = {
  slug: SLUG,
  name: 'Tienda Segura',
  theme: { primaryColor: '#112233', secondaryColor: '#aabbcc' },
  logoUrl: 'https://public-project.supabase.test/storage/v1/object/public/logo.png',
};
const product = {
  id: '00000000-0000-4000-8000-000000000001',
  shareCode: SHARE_CODE,
  name: 'Producto seguro',
  description: 'Descripción pública',
  price: 129.5,
  currency: 'USD',
  imageUrl: 'https://public-project.supabase.test/storage/v1/object/public/product.png',
  isAvailable: true,
  sharingAvailable: true,
  shareRevision: '0123456789abcdef01234567',
  configuration: { requiresConfiguration: false },
  stock: { mode: 'status', status: 'available' },
};

const createHandler = ({
  portalResult = { status: 'ok', portal },
  productResult = { status: 'ok', product },
  portalClient,
  imageLoader = vi.fn(async () => null),
  environment = {},
  fetchImpl = vi.fn(),
  logger = { warn: vi.fn() },
  ImageResponseImpl = FakeImageResponse,
} = {}) => {
  const client = portalClient || {
    getPortalBySlug: vi.fn(async () => portalResult),
    getPublicProductByShareCode: vi.fn(async () => productResult),
  };
  return {
    client,
    imageLoader,
    fetchImpl,
    logger,
    handler: createProductOgHandler({
      portalClient: client,
      imageLoader,
      ImageResponseImpl,
      environment,
      fetchImpl,
      logger,
    }),
  };
};

beforeEach(() => {
  imageCalls = [];
});

describe('tarjeta vertical para Estado de WhatsApp', () => {
  it('genera PNG 1080 × 1920 con dominio mínimo, CTA disponible y marca cuando falta la foto', async () => {
    const { handler, client, imageLoader } = createHandler();
    const response = await handler(new Request(ENDPOINT));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(client.getPublicProductByShareCode).toHaveBeenCalledWith(SLUG, SHARE_CODE);
    expect(imageCalls[0].options).toMatchObject({ width: 1080, height: 1920, status: 200 });
    expect(await readPngDimensions(response)).toEqual({ width: 1080, height: 1920 });
    const card = JSON.stringify(imageCalls[0].element);
    expect(card).toContain('Producto seguro');
    expect(card).toContain('Tienda Segura');
    expect(card).toContain('"price":"USD\u00a0129.50"');
    expect(card).toContain('"storeDomain":"tienda.lanzo.test"');
    expect(card).not.toContain('tienda.lanzo.test/tienda-segura/producto/');
    expect(card).toContain('Pídelo en línea');
    expect(card).toContain('M20 12H34L27 52H13L20 12Z');
    expect(imageLoader).toHaveBeenCalledTimes(1);
  });

  it('muestra estado agotado y no invita a pedir el producto', async () => {
    const unavailableProduct = {
      ...product,
      description: '',
      stock: { mode: 'status', status: 'out_of_stock' },
    };
    const { handler } = createHandler({
      productResult: { status: 'ok', product: unavailableProduct },
    });
    const response = await handler(new Request(ENDPOINT));
    const card = JSON.stringify(imageCalls[0].element);

    expect(response.status).toBe(200);
    expect(card).toContain('Agotado');
    expect(card).toContain('No disponible por ahora');
    expect(card).not.toContain('Pídelo en línea');
  });

  it('permite leer la PNG desde los dos orígenes autorizados sin credenciales', async () => {
    const environment = {
      NODE_ENV: 'production',
      PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test,https://store.example.test',
    };
    const { handler } = createHandler({ environment });

    for (const origin of ['https://admin.example.test', 'https://store.example.test']) {
      const response = await handler(new Request(ENDPOINT, { headers: { origin } }));
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('includes CORS on eligibility and validation errors but never reflects an untrusted origin', async () => {
    const environment = {
      NODE_ENV: 'production',
      PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test,https://store.example.test',
    };
    const ineligible = createHandler({
      environment,
      productResult: { status: 'ok', product: { ...product, sharingAvailable: false } },
    });
    const unavailable = await ineligible.handler(new Request(ENDPOINT, {
      headers: { origin: 'https://admin.example.test' },
    }));
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('access-control-allow-origin')).toBe('https://admin.example.test');
    expect(unavailable.headers.get('cache-control')).toBe('no-store');

    const invalid = await ineligible.handler(new Request(`${ENDPOINT}&extra=1`, {
      headers: { origin: 'https://store.example.test' },
    }));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('access-control-allow-origin')).toBe('https://store.example.test');

    const untrusted = await ineligible.handler(new Request(ENDPOINT, {
      headers: { origin: 'https://attacker.example.test' },
    }));
    expect(untrusted.status).toBe(503);
    expect(untrusted.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps the allowlisted origin readable on not-found responses', async () => {
    const { handler } = createHandler({
      environment: { NODE_ENV: 'production', PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test' },
      portalResult: { status: 'not_found' },
    });
    const response = await handler(new Request(ENDPOINT, {
      headers: { origin: 'https://admin.example.test' },
    }));

    expect(response.status).toBe(404);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://admin.example.test');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps CORS scoped to vertical cards and does not add preflight methods to the simple GET contract', async () => {
    const environment = {
      NODE_ENV: 'production',
      PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test',
    };
    const { handler } = createHandler({ environment });
    const socialPreview = await handler(new Request(
      `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&shareCode=${SHARE_CODE}&rv=0123456789abcdef01234567`,
      { headers: { origin: 'https://admin.example.test' } },
    ));
    expect(socialPreview.status).toBe(200);
    expect(socialPreview.headers.get('access-control-allow-origin')).toBeNull();
    expect(socialPreview.headers.get('vary')).toBeNull();

    const options = await handler(new Request(ENDPOINT, {
      method: 'OPTIONS',
      headers: { origin: 'https://admin.example.test' },
    }));
    expect(options.status).toBe(405);
    expect(options.headers.get('allow')).toBe('GET, HEAD');
    expect(options.headers.get('access-control-allow-origin')).toBe('https://admin.example.test');
    expect(options.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('keeps HEAD usable by an allowed origin without rendering the image', async () => {
    const { handler, imageLoader } = createHandler({
      environment: { NODE_ENV: 'production', PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test' },
    });
    const response = await handler(new Request(ENDPOINT, {
      method: 'HEAD',
      headers: { origin: 'https://admin.example.test' },
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://admin.example.test');
    expect(imageLoader).not.toHaveBeenCalled();
  });

  it('keeps the renderer error readable to an allowed origin and no-store', async () => {
    class BrokenImageResponse {
      constructor() {
        throw new Error('renderer unavailable');
      }
    }
    const { handler } = createHandler({
      environment: { NODE_ENV: 'production', PRODUCT_STATUS_CORS_ORIGINS: 'https://admin.example.test' },
      ImageResponseImpl: BrokenImageResponse,
    });
    const response = await handler(new Request(ENDPOINT, {
      headers: { origin: 'https://admin.example.test' },
    }));

    expect(response.status).toBe(500);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://admin.example.test');
    expect(response.headers.get('vary')).toBe('Origin');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('usa la foto de producto y no presenta precio final en artículos configurables', async () => {
    const imageLoader = vi.fn(async (url) => (
      url.includes('product') ? 'data:image/png;base64,cHJvZHVjdA==' : null
    ));
    const configuredProduct = {
      ...product,
      requiresConfiguration: true,
      configuration: { requiresConfiguration: true },
    };
    const { handler } = createHandler({
      imageLoader,
      productResult: { status: 'ok', product: configuredProduct },
    });
    const response = await handler(new Request(ENDPOINT));
    const card = JSON.stringify(imageCalls[0].element);

    expect(response.status).toBe(200);
    expect(imageCalls[0].options).toMatchObject({ width: 1080, height: 1920, status: 200 });
    expect(await readPngDimensions(response)).toEqual({ width: 1080, height: 1920 });
    expect(card).toContain('data:image/png;base64,cHJvZHVjdA==');
    expect(card).toContain('Consulta opciones en tienda');
    expect(card).not.toContain('129.50');
  });

  it('no genera tarjetas después de revocar la elegibilidad actual', async () => {
    const imageLoader = vi.fn(async () => null);
    const { handler } = createHandler({
      productResult: { status: 'ok', product: { ...product, sharingAvailable: false } },
      imageLoader,
    });
    const response = await handler(new Request(ENDPOINT));

    expect(response.status).toBe(503);
    expect(imageLoader).not.toHaveBeenCalled();
    expect(imageCalls).toHaveLength(0);
  });

  it.each([
    ['sin código', `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&format=status`],
    ['código duplicado', `${ENDPOINT}&shareCode=${SHARE_CODE}`],
    ['parámetro adicional', `${ENDPOINT}&utm_source=status`],
  ])('rechaza %s antes de consultar el producto', async (_label, url) => {
    const { handler, client } = createHandler();
    const response = await handler(new Request(url));
    expect(response.status).toBe(400);
    expect(client.getPortalBySlug).not.toHaveBeenCalled();
    expect(client.getPublicProductByShareCode).not.toHaveBeenCalled();
  });
});
