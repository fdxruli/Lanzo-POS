import React from 'react';
import { buildProductShareCardTheme } from './_productShareCardTheme.js';
import { ProductShareCardPlaceholder } from './_productShareCardPlaceholder.js';
import { normalizeSocialText, truncateSocialText } from './_socialMetadata.js';

export const PRODUCT_STATUS_IMAGE_WIDTH = 1080;
export const PRODUCT_STATUS_IMAGE_HEIGHT = 1920;

const h = React.createElement;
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

export function buildProductStatusCardModel({ product, portal, productUrl } = {}) {
  const safeProduct = product && typeof product === 'object' ? product : {};
  const safePortal = portal && typeof portal === 'object' ? portal : {};
  const name = truncateSocialText(safeProduct.name, 70) || 'Producto';
  const storeName = truncateSocialText(safePortal.name, 70) || 'Tienda en línea';
  const configured = safeProduct.configuration?.requiresConfiguration === true
    || safeProduct.configuration?.hasVariants === true
    || safeProduct.configuration?.hasOptionGroups === true;
  const price = currencyLabel(safeProduct, configured);
  const stock = safeProduct.stock || {};
  const availability = stock.mode !== 'hidden'
    ? (stock.status === 'out_of_stock' ? 'Agotado' : stock.status === 'available' ? 'Disponible' : '')
    : '';
  const category = truncateSocialText(normalizeSocialText(safeProduct.category), 50);
  const description = truncateSocialText(
    normalizeSocialText(safeProduct.description)
      || [category, price ? '' : availability].filter(Boolean).join(' · ')
      || (configured && !price ? 'Consulta opciones y precio en tienda.' : ''),
    130,
  );
  const ctaLabel = availability === 'Agotado'
    ? 'No disponible por ahora'
    : configured
      ? 'Consulta opciones en tienda'
      : availability === 'Disponible'
        ? 'Pídelo en línea'
        : 'Consulta en tienda';
  const theme = buildProductShareCardTheme(safePortal.theme);
  let storeDomain = '';
  try {
    storeDomain = new URL(String(productUrl)).host;
  } catch {
    storeDomain = '';
  }

  return Object.freeze({
    name,
    storeName,
    description,
    configured,
    price,
    availability,
    ctaLabel,
    storeDomain: truncateSocialText(storeDomain, 70),
    ...theme,
  });
}

function BrandMark({ model, logoImage, compact = false }) {
  const logo = safeImage(logoImage);
  return logo
    ? h('img', {
      src: logo,
      alt: '',
      style: { width: compact ? 58 : 84, height: compact ? 58 : 84, objectFit: 'contain' },
    })
    : ProductShareCardPlaceholder({ model, size: compact ? 58 : 84 });
}

function StoreHeader({ model }) {
  return h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 18,
      minHeight: 90,
      marginBottom: 28,
    },
  },
  BrandMark({ model, compact: true }),
  h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      minWidth: 0,
      color: '#172436',
    },
  },
  h('div', { style: { display: 'flex', fontSize: 31, fontWeight: 800, lineHeight: 1.1 } }, model.storeName),
  h('div', { style: { display: 'flex', marginTop: 7, color: model.primaryColor, fontSize: 17, fontWeight: 700 } }, 'PRODUCTO SELECCIONADO')),
  );
}

function ProductDetails({ model, primary, featured = false }) {
  return h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: featured ? 'center' : 'flex-start',
      justifyContent: 'flex-start',
      flex: featured ? '1 1 auto' : '0 0 auto',
      minHeight: featured ? 920 : 0,
      padding: featured ? '132px 58px 52px' : '32px 14px 0',
      borderRadius: featured ? 34 : 0,
      backgroundColor: 'transparent',
      borderLeft: 'none',
      textAlign: featured ? 'center' : 'left',
    },
  },
  featured ? h('div', {
    style: {
      display: 'flex',
      marginBottom: 22,
      color: primary,
      fontSize: 18,
      fontWeight: 800,
      letterSpacing: '0.09em',
    },
  }, 'SELECCIÓN DE LA TIENDA') : null,
  h('div', {
    style: {
      display: 'flex',
      maxHeight: 180,
      overflow: 'hidden',
      color: '#162337',
      fontSize: Array.from(model.name).length > 34 ? 57 : featured ? 76 : 68,
      fontWeight: 800,
      lineHeight: 1.02,
      letterSpacing: '-0.035em',
    },
  }, model.name),
  model.description ? h('div', {
    style: {
      display: 'flex',
      maxHeight: 105,
      overflow: 'hidden',
      marginTop: 15,
      color: '#4e5c70',
      fontSize: 27,
      lineHeight: 1.28,
      textAlign: featured ? 'center' : 'left',
    },
  }, model.description) : null,
  model.price ? h('div', {
    style: {
      display: 'flex',
      marginTop: 21,
      color: primary,
      fontSize: featured ? 68 : 57,
      fontWeight: 800,
      lineHeight: 1.08,
    },
  }, model.price)
    : model.availability ? h('div', {
      style: {
        display: 'flex',
        marginTop: 21,
        color: primary,
        fontSize: 35,
        fontWeight: 700,
      },
    }, model.availability) : null,
  model.availability && model.price ? h('div', {
    style: { display: 'flex', marginTop: 8, color: '#4e5c70', fontSize: 20, fontWeight: 700 },
  }, model.availability) : null,
  );
}

function Footer({ model }) {
  return h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: 'auto',
      padding: '22px 14px 0',
      borderTop: '1px solid #dce3eb',
      color: '#6a788c',
      fontSize: 16,
      fontWeight: 600,
    },
  },
  h('span', { style: { display: 'flex' } }, model.storeDomain || 'Comparte este producto'),
  h('span', { style: { display: 'flex', color: '#93a0b1', fontSize: 14 } }, 'Lanzo Tienda'));
}

export function ProductStatusCard({ model, productImage = null } = {}) {
  if (!model || typeof model !== 'object') {
    throw new TypeError('ProductStatusCard requires a public product model.');
  }
  const image = safeImage(productImage);
  const primary = model.primaryColor;

  return h('div', {
    style: {
      width: PRODUCT_STATUS_IMAGE_WIDTH,
      height: PRODUCT_STATUS_IMAGE_HEIGHT,
      display: 'flex',
      flexDirection: 'column',
      padding: '54px 58px 42px',
      overflow: 'hidden',
      color: '#162337',
      backgroundColor: model.backgroundColor,
      fontFamily: 'Arial, sans-serif',
    },
  },
  StoreHeader({ model }),
  image
    ? h('div', {
      style: {
        width: '100%',
        height: 920,
        display: 'flex',
        flexShrink: 0,
        overflow: 'hidden',
        borderRadius: 34,
        backgroundColor: '#e9eef4',
        boxShadow: '0 14px 32px rgba(22,35,55,0.12)',
      },
    }, h('img', {
      src: image,
      alt: '',
      style: { width: '100%', height: '100%', objectFit: 'cover' },
    }))
    : h(ProductDetails, { model, primary, featured: true }),
  image ? h(ProductDetails, { model, primary }) : null,
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 14,
      margin: 'auto 14px 22px',
      paddingTop: 20,
      borderTop: '1px solid #dce3eb',
      color: model.availability === 'Agotado' ? '#8b3a32' : primary,
      fontSize: 23,
      fontWeight: 700,
    },
  },
  h('span', { style: { width: 12, height: 12, display: 'flex', borderRadius: 6, backgroundColor: 'currentColor' } }),
  model.ctaLabel || (model.configured ? 'Consulta opciones en tienda' : 'Consulta en tienda')),
  h(Footer, { model }),
  );
}
