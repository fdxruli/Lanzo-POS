import React from 'react';
import { normalizePublicPortalTheme } from './_portalTheme.js';
import { normalizeSocialText, truncateSocialText } from './_socialMetadata.js';
import { OPEN_GRAPH_IMAGE_HEIGHT, OPEN_GRAPH_IMAGE_WIDTH } from './_socialMetadata.js';

const h = React.createElement;
const MAX_NAME_LENGTH = 86;
const MAX_DESCRIPTION_LENGTH = 170;
const IMAGE_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/iu;

function safeImage(value) {
  return typeof value === 'string' && IMAGE_PATTERN.test(value) ? value : null;
}

function currencyLabel(product, configured) {
  if (configured) return '';
  const price = Number(product?.price);
  const currency = typeof product?.currency === 'string' ? product.currency.toUpperCase() : '';
  if (!Number.isFinite(price) || price < 0 || price > 9_999_999_999.99 || !/^[A-Z]{3}$/u.test(currency)) {
    return '';
  }
  try {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
    }).format(price);
  } catch {
    return '';
  }
}

export function buildProductOgCardModel({ product, portal } = {}) {
  const safeProduct = product && typeof product === 'object' ? product : {};
  const safePortal = portal && typeof portal === 'object' ? portal : {};
  const name = truncateSocialText(safeProduct.name, MAX_NAME_LENGTH) || 'Producto';
  const storeName = truncateSocialText(safePortal.name, 80) || 'Tienda en línea';
  const configured = safeProduct.configuration?.requiresConfiguration === true
    || safeProduct.configuration?.hasVariants === true
    || safeProduct.configuration?.hasOptionGroups === true;
  const price = currencyLabel(safeProduct, configured);
  const description = truncateSocialText(
    normalizeSocialText(safeProduct.description)
      || (configured ? 'Consulta sus opciones y el precio vigente.' : `Encuentra ${name} en la tienda de ${storeName}.`),
    MAX_DESCRIPTION_LENGTH,
  );
  const stock = safeProduct.stock || {};
  const availability = stock.mode !== 'hidden'
    ? (stock.status === 'out_of_stock' ? 'Agotado' : stock.status === 'available' ? 'Disponible' : '')
    : '';
  const theme = normalizePublicPortalTheme(safePortal.theme);

  return Object.freeze({
    name,
    storeName,
    description,
    price,
    availability,
    primaryColor: theme.primaryColor,
    secondaryColor: theme.secondaryColor,
  });
}

function BrandFallback({ model, logoImage }) {
  return h('div', {
    style: {
      width: '100%', height: '100%', display: 'flex', alignItems: 'center',
      justifyContent: 'center', backgroundColor: '#f1f5f9', overflow: 'hidden',
    },
  }, logoImage
    ? h('img', { src: logoImage, alt: '', style: { width: '55%', height: '55%', objectFit: 'contain' } })
    : h('div', {
        style: {
          width: 150, height: 150, display: 'flex', alignItems: 'center',
          justifyContent: 'center', borderRadius: 32, color: '#fff',
          backgroundColor: model.primaryColor, fontSize: 48, fontWeight: 800,
        },
      }, 'Lanzo'));
}

export function ProductOgCard({ model, productImage = null, logoImage = null } = {}) {
  if (!model || typeof model !== 'object') throw new TypeError('ProductOgCard requires a public product model.');
  const image = safeImage(productImage);
  const logo = safeImage(logoImage);
  const primary = model.primaryColor;
  const secondary = model.secondaryColor;

  return h('div', {
    style: {
      width: OPEN_GRAPH_IMAGE_WIDTH,
      height: OPEN_GRAPH_IMAGE_HEIGHT,
      display: 'flex',
      position: 'relative',
      overflow: 'hidden',
      padding: '48px 56px',
      gap: 46,
      color: '#0f172a',
      backgroundColor: '#ffffff',
      backgroundImage: `linear-gradient(135deg, #ffffff 0%, #f8fafc 72%, ${secondary} 165%)`,
      fontFamily: 'Arial, sans-serif',
    },
  },
  h('div', {
    style: {
      width: 660, height: '100%', display: 'flex', flexDirection: 'column',
      justifyContent: 'space-between', minWidth: 0,
    },
  },
  h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' } },
    h('div', {
      style: {
        display: 'flex', padding: '9px 15px', borderRadius: 999,
        color: '#fff', backgroundColor: primary, fontSize: 18, fontWeight: 700,
      },
    }, 'PRODUCTO EN TIENDA'),
    h('div', {
      style: {
        display: 'flex', marginTop: 26, maxHeight: 158, overflow: 'hidden',
        fontSize: Array.from(model.name).length > 32 ? 52 : 62,
        lineHeight: 1.02, fontWeight: 800, letterSpacing: '-0.04em',
      },
    }, model.name),
    h('div', {
      style: {
        display: 'flex', marginTop: 18, maxHeight: 76, overflow: 'hidden',
        color: '#475569', fontSize: 25, lineHeight: 1.28,
      },
    }, model.description),
    model.price ? h('div', {
      style: {
        display: 'flex', marginTop: 22, color: primary,
        fontSize: 34, fontWeight: 800, lineHeight: 1.1,
      },
    }, `${model.price}${model.availability ? ` · ${model.availability}` : ''}`)
      : model.availability ? h('div', {
        style: {
          display: 'flex', marginTop: 22, color: primary,
          fontSize: 28, fontWeight: 700,
        },
      }, model.availability) : null,
  ),
  h('div', {
    style: {
      display: 'flex', alignItems: 'center', gap: 12,
      color: '#64748b', fontSize: 19, fontWeight: 600,
    },
  }, h('span', {
    style: {
      width: 14, height: 14, display: 'flex', borderRadius: 7,
      backgroundColor: primary,
    },
  }), `${model.storeName} · Tienda creada con Lanzo Store`)),
  h('div', {
    style: {
      width: 380, height: 450, flexShrink: 0, display: 'flex',
      overflow: 'hidden', alignSelf: 'center', borderRadius: 28,
      backgroundColor: '#e2e8f0', boxShadow: '0 18px 42px rgba(15,23,42,0.16)',
    },
  }, image
    ? h('img', {
        src: image, alt: '',
        style: { width: '100%', height: '100%', objectFit: 'cover' },
      })
    : BrandFallback({ model, logoImage: logo })),
  );
}
