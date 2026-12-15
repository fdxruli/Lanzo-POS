import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductOgHandler } from '../../api/og/product.js';

const SLUG = 'tienda-segura';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const REVISION = '0123456789abcdef01234567';
const ENDPOINT = `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&productId=${PRODUCT_ID}&rv=${REVISION}`;
const SHORT_ENDPOINT = `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&shareCode=${SHARE_CODE}&rv=${REVISION}`;
const PNG_BYTES = new Uint8Array(1_001);
PNG_BYTES.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let imageCalls;

class FakeImageResponse {
  constructor(element, options) {
    imageCalls.push({ element, options });
    return new Response(PNG_BYTES, { status: options.status });
  }
}

const portal = {
  slug: SLUG,
  name: 'Tienda Segura',
  theme: { primaryColor: '#112233', secondaryColor: '#aabbcc' },
  logoUrl: 'https://public-project.supabase.test/storage/v1/object/public/logo.png',
};
const product = {
  id: PRODUCT_ID,
  shareCode: SHARE_CODE,
  name: 'Producto seguro',
  description: 'Descripción pública',
  price: 129.5,
  currency: 'USD',
  imageUrl: 'https://public-project.supabase.test/storage/v1/object/public/product.png',
  isAvailable: false,
  sharingAvailable: true,
  configuration: { requiresConfiguration: false },
  stock: { mode: 'status', status: 'out_of_stock' },
};

const createHandler = ({
  portalResult = { status: 'ok', portal },
  productResult = { status: 'ok', product },
  portalClient,
  imageLoader = vi.fn(async () => null),
  environment = {},
  fetchImpl = vi.fn(),
  logger = { warn: vi.fn() },
} = {}) => {
  const client = portalClient || {
    getPortalBySlug: vi.fn(async () => portalResult),
    getPublicProduct: vi.fn(async () => productResult),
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
      ImageResponseImpl: FakeImageResponse,
      environment,
      fetchImpl,
      logger,
    }),
  };
};

beforeEach(() => {
  imageCalls = [];
});

describe('tarjeta social individual', () => {
  it('genera PNG 1200 × 630 y siempre responde sin caché', async () => {
    const imageLoader = vi.fn(async (url) => (
      url.includes('product') ? 'data:image/png;base64,cHJvZHVjdA==' : 'data:image/png;base64,bG9nbw=='
    ));
    const { handler, client } = createHandler({ imageLoader });
    const response = await handler(new Request(ENDPOINT));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('cdn-cache-control')).toBe('no-store');
    expect(response.headers.get('surrogate-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(client.getPortalBySlug).toHaveBeenCalledWith(SLUG);
    expect(client.getPublicProduct).toHaveBeenCalledWith(SLUG, PRODUCT_ID);
    expect(imageCalls[0].options).toMatchObject({ width: 1200, height: 630, status: 200 });
    expect(JSON.stringify(imageCalls[0].element)).toContain('Producto seguro');
    expect(JSON.stringify(imageCalls[0].element)).toContain('Tienda Segura');
    expect(JSON.stringify(imageCalls[0].element)).toContain('USD');
    expect(JSON.stringify(imageCalls[0].element)).toContain('129.50');
    expect(JSON.stringify(imageCalls[0].element)).toContain('Agotado');
  });

  it('resuelve la tarjeta social por alias corto sin exponer el UUID en su endpoint', async () => {
    const client = {
      getPortalBySlug: vi.fn(async () => ({ status: 'ok', portal })),
      getPublicProductByShareCode: vi.fn(async () => ({ status: 'ok', product })),
    };
    const { handler } = createHandler({ portalClient: client });
    const response = await handler(new Request(SHORT_ENDPOINT));

    expect(response.status).toBe(200);
    expect(client.getPublicProductByShareCode).toHaveBeenCalledWith(SLUG, SHARE_CODE);
    expect(JSON.stringify(imageCalls[0].element)).toContain(product.name);
  });

  it('consulta autorización también para HEAD y no carga imágenes ni renderiza', async () => {
    const { handler, client, imageLoader } = createHandler();
    const response = await handler(new Request(ENDPOINT, { method: 'HEAD' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
    expect(client.getPublicProduct).toHaveBeenCalledWith(SLUG, PRODUCT_ID);
    expect(imageLoader).not.toHaveBeenCalled();
    expect(imageCalls).toHaveLength(0);
  });

  it.each([
    ['no encontrado', { status: 'not_found' }, 404],
    ['fallo temporal', { status: 'unavailable', reason: 'timeout' }, 503],
  ])('responde sin datos de producto ante %s', async (_label, productResult, status) => {
    const { handler, imageLoader } = createHandler({ productResult });
    const response = await handler(new Request(ENDPOINT));
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
    expect(imageLoader).not.toHaveBeenCalled();
    expect(imageCalls).toHaveLength(0);
  });

  it('cierra ante producto cuya elegibilidad vigente fue revocada', async () => {
    const { handler } = createHandler({
      productResult: { status: 'ok', product: { ...product, sharingAvailable: false } },
    });
    const response = await handler(new Request(ENDPOINT));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  });

  it('no hace fetch de fotos externas y usa el placeholder de plataforma', async () => {
    const externalPortal = { ...portal, logoUrl: 'https://evil.example/logo.png' };
    const externalProduct = { ...product, imageUrl: 'https://evil.example/product.png' };
    const fetchImpl = vi.fn();
    const { handler } = createHandler({
      portalResult: { status: 'ok', portal: externalPortal },
      productResult: { status: 'ok', product: externalProduct },
      fetchImpl,
      imageLoader: null,
      environment: { VITE_SUPABASE_URL: 'https://public-project.supabase.test' },
    });
    const response = await handler(new Request(ENDPOINT));
    expect(response.status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(imageCalls[0].element)).toContain('Lanzo');
    expect(JSON.stringify(imageCalls[0].element)).toContain('M20 12H34L27 52H13L20 12Z');
    expect(JSON.stringify(imageCalls[0].element)).not.toContain('evil.example');
  });
});

describe('validación del endpoint', () => {
  it.each([
    ['https://tienda.lanzo.test/api/og/product', 'sin parámetros'],
    [`${ENDPOINT}&productId=${PRODUCT_ID}`, 'UUID duplicado'],
    [`${SHORT_ENDPOINT}&shareCode=${SHARE_CODE}`, 'alias duplicado'],
    [`${SHORT_ENDPOINT}&productId=${PRODUCT_ID}`, 'dos identificadores'],
    [`${ENDPOINT}&otro=valor`, 'parámetro desconocido'],
    [`${ENDPOINT.replace(PRODUCT_ID, 'producto-invalido')}`, 'UUID inválido'],
    [`${ENDPOINT.replace(REVISION, 'versión-invalida')}`, 'revisión inválida'],
    [`${ENDPOINT}&rv=${REVISION}`, 'revisión duplicada'],
  ])('rechaza %s (%s) antes de consultar la tienda', async (url) => {
    const { handler, client } = createHandler();
    const response = await handler(new Request(url));
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(client.getPortalBySlug).not.toHaveBeenCalled();
    expect(client.getPublicProduct).not.toHaveBeenCalled();
    expect(client.getPublicProductByShareCode).not.toHaveBeenCalled();
  });

  it('rechaza métodos que no sean GET o HEAD', async () => {
    const { handler, client } = createHandler();
    const response = await handler(new Request(ENDPOINT, { method: 'POST' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(client.getPublicProduct).not.toHaveBeenCalled();
  });
});
