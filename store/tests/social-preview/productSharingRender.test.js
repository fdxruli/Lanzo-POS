import { ImageResponse } from '@vercel/og';
import sharp from 'sharp';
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

function findImageWithParent(node, parent = null) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'img') return { image: node, parent };
  const children = node.props?.children;
  const childList = Array.isArray(children) ? children : [children];
  for (const child of childList) {
    const result = findImageWithParent(child, node);
    if (result) return result;
  }
  return null;
}

async function createPhoto(width, height, format) {
  const bytes = await sharp({
    create: { width, height, channels: 3, background: '#fafafa' },
  })[format]().toBuffer();
  return `data:image/${format};base64,${bytes.toString('base64')}`;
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
  it.each([
    'Suave y ligera.',
    'Crema humectante de textura suave y ligera, ideal para el cuidado diario de la piel. Su presentación es práctica para utilizar en casa o llevar contigo.',
    '',
    'Café, piñata y azúcar: magnífica selección para cuidar tu piel. '.repeat(3),
    'WWW'.repeat(80),
  ])('renderiza la descripción OG con el runtime real: %s', async (description) => {
    const model = buildProductOgCardModel({ product: { ...product, description }, portal });
    const response = new ImageResponse(ProductOgCard({ model, productImage: ONE_PIXEL_PNG }), { width: 1200, height: 630 });
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(readDimensions(bytes)).toEqual({ width: 1200, height: 630 });
    expect(Array.from(bytes.slice(0, PNG_SIGNATURE.length))).toEqual(PNG_SIGNATURE);
  }, 30_000);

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

  it.each([
    ['cuadrada PNG', 640, 640, 'png'],
    ['horizontal JPEG', 960, 540, 'jpeg'],
    ['vertical PNG', 540, 960, 'png'],
  ])('conserva la proporción de la fotografía %s en el marco', async (_label, width, height, format) => {
    const model = buildProductStatusCardModel({ product, portal, productUrl: PRODUCT_URL });
    const productImage = await createPhoto(width, height, format);
    const card = ProductStatusCard({ model, productImage });
    const result = findImageWithParent(card);

    expect(card.props['data-status-card-layout']).toBe('photography');
    expect(result).not.toBeNull();
    expect(result.image.props.style.objectFit).toBe('contain');
    expect(result.parent.props.style.width / result.parent.props.style.height).toBeCloseTo(width / height, 2);

    const response = new ImageResponse(card, { width: PRODUCT_STATUS_IMAGE_WIDTH, height: PRODUCT_STATUS_IMAGE_HEIGHT });
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(readDimensions(bytes)).toEqual({ width: PRODUCT_STATUS_IMAGE_WIDTH, height: PRODUCT_STATUS_IMAGE_HEIGHT });
  }, 30_000);

  it('amplía el espacio de foto cuando no existe descripción', async () => {
    const productImage = await createPhoto(640, 640, 'png');
    const withDescription = ProductStatusCard({
      model: buildProductStatusCardModel({ product, portal, productUrl: PRODUCT_URL }),
      productImage,
    });
    const withoutDescription = ProductStatusCard({
      model: buildProductStatusCardModel({ product: { ...product, description: '' }, portal, productUrl: PRODUCT_URL }),
      productImage,
    });
    const describedFrame = findImageWithParent(withDescription).parent.props.style;
    const compactFrame = findImageWithParent(withoutDescription).parent.props.style;

    expect(compactFrame.height).toBeGreaterThan(describedFrame.height);
    expect(JSON.stringify(withoutDescription)).not.toContain('Tueste reciente para compartir.');
  }, 30_000);

  it('da una composición tipográfica sin bloques de imagen ni lemas redundantes cuando falta la foto', () => {
    const model = buildProductStatusCardModel({
      product: { ...product, description: '' },
      portal,
      productUrl: PRODUCT_URL,
    });
    const card = ProductStatusCard({ model, productImage: null });
    const serialized = JSON.stringify(card);
    const noPhotoPanel = card.props.children[1].props.children;

    expect(card.props['data-status-card-layout']).toBe('typography');
    expect(noPhotoPanel.props.style.backgroundColor).toBe(model.primaryColor);
    expect(noPhotoPanel.props.style.minHeight).toBe(760);
    expect(serialized).toContain('Café de altura');
    expect(serialized).toContain('$149.50');
    expect(serialized).not.toContain('PRODUCTO SELECCIONADO');
    expect(serialized).not.toContain('SELECCIÓN DE LA TIENDA');
    expect(serialized).toContain('Lanzo Tienda');
    expect(serialized.match(/M20 12H34L27 52H13L20 12Z/gu)).toHaveLength(2);
  });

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
