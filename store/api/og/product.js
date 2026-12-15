import { createPublicPortalSocialClient } from '../_publicPortal.js';
import { createSafePublicImageLoader } from '../_safePublicImage.js';
import {
  buildSharedProductCanonicalUrl,
  OPEN_GRAPH_IMAGE_HEIGHT,
  OPEN_GRAPH_IMAGE_WIDTH,
  validatePublishedProductId,
  validateProductShareCode,
  validateStoreSlug,
} from '../_socialMetadata.js';
import { ProductOgCard, buildProductOgCardModel } from '../_productOgCard.js';
import {
  buildProductStatusCardModel,
  PRODUCT_STATUS_IMAGE_HEIGHT,
  PRODUCT_STATUS_IMAGE_WIDTH,
  ProductStatusCard,
} from '../_productStatusCard.js';
import {
  parsePublicStoreOrigins,
  resolvePublicRequestOrigin,
} from '../_publicRequestOrigin.js';
import { loadImageResponse, validateNonEmptyPng } from '../_ogImageRuntime.js';
import { productStatusCorsHeaders } from '../_productStatusCors.js';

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

  const allowed = new Set(['slug', 'productId', 'shareCode', 'rv', 'format']);
  const keys = Array.from(url.searchParams.keys());
  const slugValues = url.searchParams.getAll('slug');
  const productIdValues = url.searchParams.getAll('productId');
  const shareCodeValues = url.searchParams.getAll('shareCode');
  const revisionValues = url.searchParams.getAll('rv');
  const formatValues = url.searchParams.getAll('format');
  let slug = null;
  let productId = null;
  let shareCode = null;
  try {
    if (slugValues.length === 1) slug = validateStoreSlug(slugValues[0]);
    if (productIdValues.length === 1) productId = validatePublishedProductId(productIdValues[0]);
    if (shareCodeValues.length === 1) shareCode = validateProductShareCode(shareCodeValues[0]);
  } catch {
    slug = null;
    productId = null;
    shareCode = null;
  }

  const revision = revisionValues.length === 1 ? revisionValues[0].trim().toLowerCase() : '';
  const format = formatValues.length === 1 && formatValues[0] === 'status' ? 'status' : '';
  const valid = slug !== null
    && (Boolean(productId) !== Boolean(shareCode))
    && REVISION_PATTERN.test(revision)
    && keys.every((key) => allowed.has(key))
    && slugValues.length === 1
    && (shareCode
      ? shareCodeValues.length === 1 && productIdValues.length === 0
      : productIdValues.length === 1 && shareCodeValues.length === 0)
    && revisionValues.length === 1
    && formatValues.length <= 1
    && (formatValues.length === 0 || format === 'status')
    && (!format || shareCode !== null);

  return Object.freeze({ method, slug, productId, shareCode, format, valid });
}

function reportFailure(logger, reason) {
  try {
    logger?.warn?.(`[product-og] render_failed:${reason}`);
  } catch {
    // Logging must not affect the public response.
  }
}

function emptyResponse(status, corsHeaders = {}) {
  const headers = { ...BASE_HEADERS };
  if (status === 405) headers.Allow = 'GET, HEAD';
  Object.assign(headers, corsHeaders);
  return new Response(null, {
    status,
    headers,
  });
}

function errorResponse(message, status, corsHeaders = {}) {
  return new Response(message, {
    status,
    headers: { ...ERROR_HEADERS, ...corsHeaders },
  });
}

function isStatusCardRequest(request) {
  try {
    return new URL(request.url).searchParams.getAll('format').includes('status');
  } catch {
    return false;
  }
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
    const corsHeaders = productStatusCorsHeaders(
      request,
      environment,
      isStatusCardRequest(request),
    );
    const parsed = parseRequest(request);
    if (parsed.method !== 'GET' && parsed.method !== 'HEAD') {
      return emptyResponse(405, corsHeaders);
    }
    if (!parsed.valid) return emptyResponse(400, corsHeaders);

    let result;
    try {
      const client = portalClient || createPublicPortalSocialClient({
        supabaseUrl: environment?.VITE_SUPABASE_URL,
        publishableKey: environment?.VITE_SUPABASE_PUBLISHABLE_KEY,
        fetchImpl,
        timeoutMs: 4_000,
      });
      const portal = await client.getPortalBySlug(parsed.slug);
      if (portal?.status === 'not_found') return emptyResponse(404, corsHeaders);
      const canReadProduct = parsed.shareCode
        ? typeof client.getPublicProductByShareCode === 'function'
        : typeof client.getPublicProduct === 'function';
      if (portal?.status !== 'ok' || !canReadProduct) {
        return emptyResponse(503, corsHeaders);
      }
      const product = parsed.shareCode
        ? await client.getPublicProductByShareCode(parsed.slug, parsed.shareCode)
        : await client.getPublicProduct(parsed.slug, parsed.productId);
      if (product?.status === 'not_found') return emptyResponse(404, corsHeaders);
      if (
        product?.status !== 'ok'
        || product.product?.sharingAvailable !== true
        || (parsed.shareCode && product.product?.shareCode !== parsed.shareCode)
      ) {
        return emptyResponse(503, corsHeaders);
      }
      result = Object.freeze({ ...product, portal: portal.portal });
    } catch {
      return emptyResponse(503, corsHeaders);
    }

    if (parsed.method === 'HEAD') return emptyResponse(200, corsHeaders);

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
      return errorResponse('Open Graph image unavailable.', 500, corsHeaders);
    }

    try {
      const isStatusImage = parsed.format === 'status';
      let element;
      let width = OPEN_GRAPH_IMAGE_WIDTH;
      let height = OPEN_GRAPH_IMAGE_HEIGHT;
      if (isStatusImage) {
        const publicOrigin = resolvePublicRequestOrigin({
          request,
          allowedOrigins: parsePublicStoreOrigins(environment?.PUBLIC_STORE_ORIGINS),
        });
        element = ProductStatusCard({
          model: buildProductStatusCardModel({
            product: result.product,
            portal: result.portal,
            productUrl: buildSharedProductCanonicalUrl({
              publicOrigin,
              slug: parsed.slug,
              productName: result.product.name,
              shareCode: parsed.shareCode,
            }),
          }),
          productImage,
          logoImage,
        });
        width = PRODUCT_STATUS_IMAGE_WIDTH;
        height = PRODUCT_STATUS_IMAGE_HEIGHT;
      } else {
        element = ProductOgCard({
          model: buildProductOgCardModel({ product: result.product, portal: result.portal }),
          productImage,
          logoImage,
        });
      }
      const imageResponse = new ResolvedImageResponse(
        element,
        { width, height, status: 200 },
      );
      const bytes = validateNonEmptyPng(new Uint8Array(await imageResponse.arrayBuffer()));
      return new Response(bytes, {
        status: 200,
        headers: { ...BASE_HEADERS, ...corsHeaders },
      });
    } catch {
      reportFailure(logger, 'card_render');
      return errorResponse('Open Graph image unavailable.', 500, corsHeaders);
    }
  };
}

const handler = createProductOgHandler();

export default {
  fetch(request) {
    return handler(request);
  },
};
