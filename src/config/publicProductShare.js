import {
  buildPublicProductShareAlias,
  parsePublicProductShareAlias,
  PUBLIC_PRODUCT_SHARE_CODE_PATTERN,
  slugifyPublicProductName,
} from '../../store/api/_productShareAlias.js';
import { buildPublicStorePath, PUBLIC_STORE_ORIGIN } from './publicOrigins';

export function buildPublicSharedProductPath(slug, productName, shareCode) {
  const code = String(shareCode ?? '').trim();
  if (!PUBLIC_PRODUCT_SHARE_CODE_PATTERN.test(code)) {
    throw new TypeError('El alias público del producto no es válido.');
  }
  const alias = buildPublicProductShareAlias(productName, code);
  return `${buildPublicStorePath(slug)}/producto/${encodeURIComponent(alias)}`;
}

export function buildPublicSharedProductUrl(slug, productName, shareCode) {
  return new URL(buildPublicSharedProductPath(slug, productName, shareCode), PUBLIC_STORE_ORIGIN).toString();
}

export { parsePublicProductShareAlias, slugifyPublicProductName };

export function buildProductPromotionalMessage(product, url, { whatsapp = true, context = 'admin' } = {}) {
  const name = String(product?.publicName || product?.name || 'Producto')
    .replace(/[\p{Cc}\p{Cf}*~`_]/gu, ' ')
    .replace(/\s+/gu, ' ').trim() || 'Producto';
  const config = product?.configuration || product || {};
  const configurable = ['requiresConfiguration', 'hasVariants', 'hasOptionGroups']
    .some((key) => config[key] === true || product?.[key] === true);
  const rawPrice = product?.price;
  const price = (typeof rawPrice === 'number' || (typeof rawPrice === 'string' && rawPrice.trim() !== ''))
    ? Number(rawPrice) : NaN;
  let priceLabel = '';
  if (!configurable && product?.pricingValid !== false && Number.isFinite(price) && price >= 0) {
    try {
      priceLabel = new Intl.NumberFormat('es-MX', {
        style: 'currency', currency: product?.currency || 'MXN',
        minimumFractionDigits: 2, maximumFractionDigits: 2,
      }).format(price);
    } catch {
      // An unknown currency cannot be safely displayed as a public price.
    }
  }
  const stock = product?.stock;
  const outOfStock = ['status', 'exact'].includes(stock?.mode)
    && (stock.status === 'out_of_stock'
      || (stock.mode === 'exact' && stock.quantity !== null && stock.quantity !== undefined && Number(stock.quantity) === 0));
  const store = context === 'store';
  const description = store
    ? (outOfStock
      ? 'Mira este producto, podría interesarte. Consulta su disponibilidad.'
      : configurable
        ? 'Mira este producto y las opciones disponibles.'
        : 'Mira este producto, podría interesarte.')
    : outOfStock
      ? 'Conoce este producto y consulta su disponibilidad en nuestra tienda en línea.'
      : configurable
        ? 'Descubre las opciones disponibles en nuestra tienda en línea.'
        : 'Conoce este producto y descubre más en nuestra tienda en línea.';
  const heading = `${name}${priceLabel ? ` | ${priceLabel}` : ''}`;
  return `🛍️ ${whatsapp ? `*${heading}*` : heading}\n\n${description}\n\n${url}`;
}

export function buildPublicProductStatusImageUrl(slug, shareCode, shareRevision) {
  const code = String(shareCode ?? '').trim();
  if (!PUBLIC_PRODUCT_SHARE_CODE_PATTERN.test(code)) {
    throw new TypeError('El alias público del producto no es válido.');
  }
  const revision = String(shareRevision ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{24}$/u.test(revision)) {
    throw new TypeError('La revisión pública del producto no es válida.');
  }
  const imageUrl = new URL('/api/og/product', PUBLIC_STORE_ORIGIN);
  imageUrl.searchParams.set('slug', String(slug ?? '').trim());
  imageUrl.searchParams.set('shareCode', code);
  imageUrl.searchParams.set('rv', revision);
  imageUrl.searchParams.set('format', 'status');
  return imageUrl.toString();
}
