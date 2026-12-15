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
