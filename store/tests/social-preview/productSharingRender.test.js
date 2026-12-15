import { ImageResponse } from '@vercel/og';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProductShareCardTheme } from '../../api/_productShareCardTheme.js';
import { ProductOgCard, buildProductOgCardModel } from '../../api/_productOgCard.js';
import {
  buildProductStatusCardModel,
  PRODUCT_STATUS_IMAGE_HEIGHT,
  PRODUCT_STATUS_IMAGE_WIDTH,
  ProductStatusCard,
} from '../../api/_productStatusCard.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ONE_PIXEL_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL3jgAAAABJRU5ErkJggg==';
const product = {
  name: 'Café de altura',
  description: 'Tueste reciente para compartir.',
  price: 149.5,
  currency: 'MXN',
  imageUrl: 'https://storage.example/product.png',
  sharingAvailable: true,
  configuration: { requiresConfiguration: false },
  stock: { mode: 'status', status: 'available' },
};
const portal = {
  name: 'Café del Centro',
  theme: { primaryColor: '#166534', secondaryColor: '#bef264' },
  logoUrl: 'https://storage.example/logo.png',
};
const PRODUCT_URL = 'https://lanzo-store.vercel.app/mi-tienda/producto/cafe-de-altura-Ab12Cd34Ef56Gh';

function readDimensions(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const cases = [
  ['preview social con foto', 'social', ONE_PIXEL_PNG, 1200, 630],
  ['preview social con fallback de marca', 'social', null, 1200, 630],
  ['tarjeta vertical con foto', 'status', ONE_PIXEL_PNG, PRODUCT_STATUS_IMAGE_WIDTH, PRODUCT_STATUS_IMAGE_HEIGHT],
  ['tarjeta vertical con fallback de marca', 'status', null, PRODUCT_STATUS_IMAGE_WIDTH, PRODUCT_STATUS_IMAGE_HEIGHT],
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('render real de recursos compartidos de producto', () => {
  it('usa descripción real y muestra solo el dominio en la tarjeta independiente', () => {
    const model = buildProductStatusCardModel({
      product,
      portal,
      productUrl: PRODUCT_URL,
    });

    expect(model.description).toBe('Tueste reciente para compartir.');
    expect(model.storeDomain).toBe('lanzo-store.vercel.app');
    expect(model.ctaLabel).toBe('Pídelo en línea');
    expect(model).not.toHaveProperty('shortLink');
  });

  it('usa disponibilidad útil como fallback y evita invitar a comprar si está agotado', () => {
    const model = buildProductStatusCardModel({
      product: { ...product, description: '', price: undefined, stock: { mode: 'status', status: 'out_of_stock' } },
      portal,
      productUrl: PRODUCT_URL,
    });

    expect(model.description).toBe('Agotado');
    expect(model.availability).toBe('Agotado');
    expect(model.ctaLabel).toBe('No disponible por ahora');
  });

  it('conserva la descripción vacía cuando no hay datos públicos para un fallback fiable', () => {
    const model = buildProductStatusCardModel({
      product: { ...product, description: '', stock: { mode: 'hidden', status: null } },
      portal,
      productUrl: PRODUCT_URL,
    });

    expect(model.description).toBe('');
  });

  it.each(cases)('genera PNG válido para %s', async (_label, format, productImage, width, height) => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('El renderer de producto no debe hacer fetch de imágenes.');
    }));
    const model = format === 'status'
      ? buildProductStatusCardModel({
        product,
        portal,
        productUrl: PRODUCT_URL,
      })
      : buildProductOgCardModel({ product, portal });
    const element = format === 'status'
      ? ProductStatusCard({ model, productImage, logoImage: productImage ? null : ONE_PIXEL_PNG })
      : ProductOgCard({ model, productImage, logoImage: productImage ? null : ONE_PIXEL_PNG });
    if (!productImage) {
      expect(JSON.stringify(element)).toContain('M20 12H34L27 52H13L20 12Z');
      expect(JSON.stringify(element)).not.toContain(ONE_PIXEL_PNG);
    }
    const response = new ImageResponse(element, { width, height, status: 200 });
    const bytes = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/png');
    expect(bytes.byteLength).toBeGreaterThan(1_000);
    expect(Array.from(bytes.slice(0, PNG_SIGNATURE.length))).toEqual(PNG_SIGNATURE);
    expect(readDimensions(bytes)).toEqual({ width, height });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  }, 30_000);

  it('uses one fixed neutral palette and readable, controlled brand accents', () => {
    const ogModel = buildProductOgCardModel({ product, portal });
    const statusModel = buildProductStatusCardModel({ product, portal, productUrl: PRODUCT_URL });
    const paleBrandTheme = buildProductShareCardTheme({
      primaryColor: '#ffffcc',
      secondaryColor: '#ffffff',
    });

    expect(ogModel.backgroundColor).toBe(statusModel.backgroundColor);
    expect(ogModel.mediaBackgroundColor).toBe(statusModel.mediaBackgroundColor);
    expect(ogModel.backgroundColor).toBe('#f4f7fa');
    expect(ogModel.mediaBackgroundColor).toBe('#e9eef4');
    expect(ogModel.primaryColor).toBe(statusModel.primaryColor);
    expect(paleBrandTheme.primaryColor).toBe('#0284c7');
    expect(paleBrandTheme.secondaryColor).toBe('#0369a1');
    expect(paleBrandTheme.accentTextColor).toBe('#000000');
  });
});
