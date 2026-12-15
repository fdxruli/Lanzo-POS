import { createPublicPortalSocialClient } from '../_publicPortal.js';
import { createSafePublicImageLoader } from '../_safePublicImage.js';
import {
  OPEN_GRAPH_IMAGE_HEIGHT,
  OPEN_GRAPH_IMAGE_WIDTH,
  validatePublishedProductId,
  validateStoreSlug,
} from '../_socialMetadata.js';
import { ProductOgCard, buildProductOgCardModel } from '../_productOgCard.js';
import { loadImageResponse, validateNonEmptyPng } from '../_ogImageRuntime.js';

const NO_STORE = 'no-store';
const BASE_HEADERS = Object.freeze({
  'Cache-Control': NO_STORE,
  'CDN-Cache-Control': NO_STORE,
  'Surrogate-Control': NO_STORE,
  'Content-Type': 'image/png',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
});
const ERROR_HEADERS = Object.freeze({
  'Cache-Control': NO_STORE,
  'CDN-Cache-Control': NO_STORE,
  'Surrogate-Control': NO_STORE,
  'Content-Type': 'text/plain; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
});
const REVISION_PATTERN = /^[a-f0-9]{24}$/iu;

function parseRequest(request) {
  const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return Object.freeze({ method, valid: false });
  }

  const allowed = new Set(['slug', 'productId', 'rv']);
  const keys = Array.from(url.searchParams.keys());
  const slugValues = url.searchParams.getAll('slug');
  const productIdValues = url.searchParams.getAll('productId');
  const revisionValues = url.searchParams.getAll('rv');
  let slug = null;
  let productId = null;
  try {
    if (slugValues.length === 1) slug = validateStoreSlug(slugValues[0]);
    if (productIdValues.length === 1) productId = validatePublishedProductId(productIdValues[0]);
  } catch {
    slug = null;
    productId = null;
  }

  const revision = revisionValues.length === 1 ? revisionValues[0].trim().toLowerCase() : '';
  const valid = slug !== null
    && productId !== null
    && REVISION_PATTERN.test(revision)
    && keys.every((key) => allowed.has(key))
    && slugValues.length === 1
    && productIdValues.length === 1
    && revisionValues.length === 1;

  return Object.freeze({ method, slug, productId, valid });
}

function reportFailure(logger, reason) {
  try {
    logger?.warn?.(`[product-og] render_failed:${reason}`);
  } catch {
    // Logging must not affect the public response.
  }
}

function emptyResponse(status) {
  const headers = { ...BASE_HEADERS };
  if (status === 405) headers.Allow = 'GET, HEAD';
  return new Response(null, {
    status,
    headers,
  });
}

export function createProductOgHandler({
  portalClient,
  imageLoader,
  ImageResponseImpl,
  imageResponseLoader = loadImageResponse,
  environment = process.env,
  fetchImpl = globalThis.fetch,
  logger = globalThis.console,
} = {}) {
  return async function handleProductOg(request) {
    const parsed = parseRequest(request);
    if (parsed.method !== 'GET' && parsed.method !== 'HEAD') {
      return emptyResponse(405);
    }
    if (!parsed.valid) return emptyResponse(400);

    let result;
    try {
      const client = portalClient || createPublicPortalSocialClient({
        supabaseUrl: environment?.VITE_SUPABASE_URL,
        publishableKey: environment?.VITE_SUPABASE_PUBLISHABLE_KEY,
        fetchImpl,
        timeoutMs: 4_000,
      });
      const portal = await client.getPortalBySlug(parsed.slug);
      if (portal?.status === 'not_found') return emptyResponse(404);
      if (portal?.status !== 'ok' || typeof client.getPublicProduct !== 'function') {
        return emptyResponse(503);
      }
      const product = await client.getPublicProduct(parsed.slug, parsed.productId);
      if (product?.status === 'not_found') return emptyResponse(404);
      if (product?.status !== 'ok' || product.product?.sharingAvailable !== true) {
        return emptyResponse(503);
      }
      result = Object.freeze({ ...product, portal: portal.portal });
    } catch {
      return emptyResponse(503);
    }

    if (parsed.method === 'HEAD') return emptyResponse(200);

    let productImage = null;
    let logoImage = null;
    try {
      const loadImage = imageLoader || createSafePublicImageLoader({
        supabaseUrl: environment?.VITE_SUPABASE_URL,
        fetchImpl,
      });
      [productImage, logoImage] = await Promise.all([
        loadImage(result.product.imageUrl),
        loadImage(result.portal.logoUrl),
      ]);
    } catch {
      // The card's brand fallback handles unavailable or invalid images.
    }

    let ResolvedImageResponse;
    try {
      ResolvedImageResponse = ImageResponseImpl || await imageResponseLoader();
    } catch {
      reportFailure(logger, 'renderer_unavailable');
      return new Response('Open Graph image unavailable.', { status: 500, headers: ERROR_HEADERS });
    }

    try {
      const imageResponse = new ResolvedImageResponse(
        ProductOgCard({
          model: buildProductOgCardModel({ product: result.product, portal: result.portal }),
          productImage,
          logoImage,
        }),
        { width: OPEN_GRAPH_IMAGE_WIDTH, height: OPEN_GRAPH_IMAGE_HEIGHT, status: 200 },
      );
      const bytes = validateNonEmptyPng(new Uint8Array(await imageResponse.arrayBuffer()));
      return new Response(bytes, { status: 200, headers: BASE_HEADERS });
    } catch {
      reportFailure(logger, 'card_render');
      return new Response('Open Graph image unavailable.', { status: 500, headers: ERROR_HEADERS });
    }
  };
}

const handler = createProductOgHandler();

export default {
  fetch(request) {
    return handler(request);
  },
};
