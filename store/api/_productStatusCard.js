import React from 'react';
import { normalizePublicPortalTheme } from './_portalTheme.js';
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
  const description = truncateSocialText(
    normalizeSocialText(safeProduct.description)
      || (configured ? 'Consulta las opciones y el precio vigente en la tienda.' : `Encuentra ${name} en nuestra tienda.`),
    130,
  );
  const stock = safeProduct.stock || {};
  const availability = stock.mode !== 'hidden'
    ? (stock.status === 'out_of_stock' ? 'Agotado' : stock.status === 'available' ? 'Disponible' : '')
    : '';
  const theme = normalizePublicPortalTheme(safePortal.theme);
  let shortLink = '';
  try {
    const url = new URL(String(productUrl));
    shortLink = `${url.host}${url.pathname}`;
  } catch {
    shortLink = '';
  }

  return Object.freeze({
    name,
    storeName,
    description,
    configured,
    price,
    availability,
    shortLink: truncateSocialText(shortLink, 100),
    primaryColor: theme.primaryColor,
    secondaryColor: theme.secondaryColor,
  });
}

function BrandProductFallback({ model, logoImage }) {
  const logo = safeImage(logoImage);
  return h('div', {
    style: {
      width: '100%',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 30,
      backgroundColor: model.secondaryColor,
      color: '#172436',
      textAlign: 'center',
    },
  },
  logo
    ? h('img', {
      src: logo,
      alt: '',
      style: { width: 260, height: 210, objectFit: 'contain' },
    })
    : h('div', {
      style: {
        width: 180,
        height: 180,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 36,
        backgroundColor: model.primaryColor,
        color: '#ffffff',
        fontSize: 74,
        fontWeight: 800,
        letterSpacing: '-0.04em',
      },
    }, 'L'),
  h('div', {
    style: {
      display: 'flex',
      maxWidth: 690,
      color: '#26374b',
      fontSize: 34,
      fontWeight: 700,
      lineHeight: 1.2,
    },
  }, model.storeName));
}

export function ProductStatusCard({ model, productImage = null, logoImage = null } = {}) {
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
      padding: '66px 64px 58px',
      overflow: 'hidden',
      color: '#162337',
      backgroundColor: '#f4f7fa',
      fontFamily: 'Arial, sans-serif',
    },
  },
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 86,
      marginBottom: 38,
      color: primary,
    },
  },
  h('div', {
    style: { display: 'flex', alignItems: 'center', gap: 15, fontSize: 25, fontWeight: 700 },
  }, h('span', {
    style: {
      width: 18,
      height: 18,
      display: 'flex',
      borderRadius: 9,
      backgroundColor: primary,
    },
  }), model.storeName),
  h('span', { style: { display: 'flex', fontSize: 20, fontWeight: 700, color: '#526177' } }, 'Lanzo Tienda')),
  h('div', {
    style: {
      width: '100%',
      height: 840,
      display: 'flex',
      overflow: 'hidden',
      borderRadius: 36,
      backgroundColor: '#e9eef4',
      boxShadow: '0 16px 40px rgba(22,35,55,0.14)',
    },
  }, image
    ? h('img', {
      src: image,
      alt: '',
      style: { width: '100%', height: '100%', objectFit: 'cover' },
    })
    : BrandProductFallback({ model, logoImage })),
  h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      minHeight: 0,
      padding: '46px 18px 0',
    },
  },
  h('div', {
    style: {
      display: 'flex',
      maxHeight: 190,
      overflow: 'hidden',
      color: '#162337',
      fontSize: Array.from(model.name).length > 34 ? 58 : 70,
      fontWeight: 800,
      lineHeight: 1.02,
      letterSpacing: '-0.035em',
    },
  }, model.name),
  h('div', {
    style: {
      display: 'flex',
      maxHeight: 122,
      overflow: 'hidden',
      marginTop: 18,
      color: '#4e5c70',
      fontSize: 29,
      lineHeight: 1.3,
    },
  }, model.description),
  model.price ? h('div', {
    style: {
      display: 'flex',
      marginTop: 28,
      color: primary,
      fontSize: 52,
      fontWeight: 800,
      lineHeight: 1.1,
    },
  }, `${model.price}${model.availability ? ` · ${model.availability}` : ''}`)
    : model.availability ? h('div', {
      style: {
        display: 'flex',
        marginTop: 28,
        color: primary,
        fontSize: 35,
        fontWeight: 700,
      },
    }, model.availability) : null),
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 94,
      marginTop: 34,
      borderRadius: 18,
      backgroundColor: primary,
      color: '#ffffff',
      fontSize: 30,
      fontWeight: 700,
    },
  }, configuredLabel(model) ? 'Consulta opciones en nuestra tienda' : 'Encuéntralo en nuestra tienda'),
  model.shortLink ? h('div', {
    style: {
      display: 'flex',
      justifyContent: 'center',
      maxHeight: 60,
      overflow: 'hidden',
      marginTop: 28,
      color: '#405168',
      fontSize: 18,
      lineHeight: 1.35,
      textAlign: 'center',
      wordBreak: 'break-all',
    },
  }, model.shortLink) : null,
  h('div', {
    style: {
      display: 'flex',
      justifyContent: 'center',
      marginTop: 'auto',
      color: '#6a788c',
      fontSize: 17,
      fontWeight: 600,
    },
  }, 'Comparte este producto · Lanzo Tienda'));
}

function configuredLabel(model) {
  return model.configured === true;
}
