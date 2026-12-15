import { parsePublicStoreOrigins } from './_publicRequestOrigin.js';

const DEFAULT_PRODUCT_STATUS_ORIGINS = Object.freeze([
  'https://lanzo-pos.vercel.app',
  'https://lanzo-store.vercel.app',
]);

const CONFIGURED_ORIGIN_SOURCES = Object.freeze([
  ['PRODUCT_STATUS_CORS_ORIGINS', true],
  ['PUBLIC_STORE_ORIGINS', true],
  ['VITE_ADMIN_APP_ORIGIN', false],
  ['VITE_PUBLIC_STORE_ORIGIN', false],
]);

function normalizeConfiguredOrigin(value, { allowLocalHttp = false } = {}) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return null;

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
  ) return null;

  if (parsed.protocol === 'https:') {
    try {
      return parsePublicStoreOrigins(parsed.origin)[0] || null;
    } catch {
      return null;
    }
  }

  if (
    allowLocalHttp
    && parsed.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase())
  ) return parsed.origin;

  return null;
}

function collectConfiguredOrigins(environment) {
  const origins = new Set(DEFAULT_PRODUCT_STATUS_ORIGINS);
  const allowLocalHttp = ['development', 'test'].includes(environment?.NODE_ENV);
  for (const [key, isList] of CONFIGURED_ORIGIN_SOURCES) {
    const configured = environment?.[key];
    if (typeof configured !== 'string' || !configured) continue;

    const values = isList ? configured.split(',') : [configured];
    for (const value of values) {
      const origin = normalizeConfiguredOrigin(value, {
        allowLocalHttp,
      });
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

export function productStatusCorsHeaders(request, environment, enabled = false) {
  if (!enabled) return Object.freeze({});

  const headers = { Vary: 'Origin' };
  const origin = request?.headers?.get?.('origin');
  if (!origin || origin === 'null' || origin.includes(',')) return Object.freeze(headers);

  const normalizedOrigin = normalizeConfiguredOrigin(origin, {
    allowLocalHttp: ['development', 'test'].includes(environment?.NODE_ENV),
  });
  if (normalizedOrigin && normalizedOrigin === origin && collectConfiguredOrigins(environment).has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return Object.freeze(headers);
}
