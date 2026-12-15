import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductOgHandler } from '../../api/og/product.js';

const SLUG = 'tienda-segura';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const ENDPOINT = `https://tienda.lanzo.test/api/og/product?slug=${SLUG}&shareCode=${SHARE_CODE}&rv=0123456789abcdef01234567&format=status`;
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

describe('tarjeta vertical para Estado de WhatsApp', () => {
  it('genera PNG 9:16 con enlace corto y fallback de marca cuando falta la foto', async () => {
    const { handler, client, imageLoader } = createHandler();
    const response = await handler(new Request(ENDPOINT));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(client.getPublicProductByShareCode).toHaveBeenCalledWith(SLUG, SHARE_CODE);
    expect(imageCalls[0].options).toMatchObject({ width: 1080, height: 1920, status: 200 });
    const card = JSON.stringify(imageCalls[0].element);
    expect(card).toContain('Producto seguro');
    expect(card).toContain('Tienda Segura');
    expect(card).toContain('USD');
    expect(card).toContain('129.50');
    expect(card).toContain('tienda.lanzo.test/tienda-segura/producto/producto-seguro-Ab12Cd34Ef56Gh');
    expect(card).toContain('Encuéntralo en nuestra tienda');
    expect(imageLoader).toHaveBeenCalledTimes(2);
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
    expect(card).toContain('data:image/png;base64,cHJvZHVjdA==');
    expect(card).toContain('Consulta opciones en nuestra tienda');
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
