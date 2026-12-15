export const PUBLIC_PRODUCT_SHARE_CODE_PATTERN = /^[A-Za-z0-9_-]{14}$/u;

export function slugifyPublicProductName(value) {
  const normalized = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/gu, '');
  return normalized || 'producto';
}

export function buildPublicProductShareAlias(productName, shareCode) {
  const code = String(shareCode ?? '').trim();
  if (!PUBLIC_PRODUCT_SHARE_CODE_PATTERN.test(code)) return '';
  return `${slugifyPublicProductName(productName)}-${code}`;
}

export function parsePublicProductShareAlias(value) {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)-([A-Za-z0-9_-]{14})$/u.exec(String(value ?? ''));
  return match
    ? Object.freeze({ productSlug: match[1], shareCode: match[2] })
    : null;
}
