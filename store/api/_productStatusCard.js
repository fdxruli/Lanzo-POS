import React from 'react';
import { buildProductShareCardTheme } from './_productShareCardTheme.js';
import { ProductShareCardPlaceholder } from './_productShareCardPlaceholder.js';
import { normalizeSocialText, truncateSocialText } from './_socialMetadata.js';

export const PRODUCT_STATUS_IMAGE_WIDTH = 1080;
export const PRODUCT_STATUS_IMAGE_HEIGHT = 1920;

const h = React.createElement;
const IMAGE_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/iu;
const STATUS_CARD_PHOTO_WIDTH = 932;
const STATUS_CARD_PHOTO_HEIGHT = 1012;
const PHOTO_MAT_COLOR = '#e1e8ee';
const PHOTO_MAT_BORDER = '#c9d4de';
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function safeImage(value) {
  return typeof value === 'string' && IMAGE_PATTERN.test(value) ? value : null;
}

function imageDimensions(value) {
  const match = typeof value === 'string'
    ? value.match(/^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+=*)$/iu)
    : null;
  if (!match) return null;

  let bytes;
  try {
    const binary = atob(match[2].slice(0, 88_000));
    bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
  const u8 = (offset) => bytes[offset] || 0;
  const u16be = (offset) => (u8(offset) << 8) | u8(offset + 1);
  const u24le = (offset) => u8(offset) | (u8(offset + 1) << 8) | (u8(offset + 2) << 16);

  if (match[1].toLowerCase() === 'png'
    && bytes.length >= 24
    && u8(0) === 0x89 && u8(1) === 0x50 && u8(2) === 0x4e && u8(3) === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }

  if (match[1].toLowerCase() === 'jpeg' && u8(0) === 0xff && u8(1) === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (u8(offset) !== 0xff) {
        offset += 1;
        continue;
      }
      while (u8(offset) === 0xff) offset += 1;
      const marker = u8(offset);
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      const segmentLength = u16be(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
      if (JPEG_FRAME_MARKERS.has(marker) && segmentLength >= 7) {
        return { width: u16be(offset + 5), height: u16be(offset + 3) };
      }
      offset += segmentLength;
    }
    return null;
  }

  if (match[1].toLowerCase() === 'webp'
    && bytes.length >= 30
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') {
    const chunk = String.fromCharCode(...bytes.slice(12, 16));
    if (chunk === 'VP8X' && bytes.length >= 34) {
      return { width: u24le(24) + 1, height: u24le(27) + 1 };
    }
    if (chunk === 'VP8 ' && bytes.length >= 30 && u8(23) === 0x9d && u8(24) === 0x01 && u8(25) === 0x2a) {
      return {
        width: (u8(26) | (u8(27) << 8)) & 0x3fff,
        height: (u8(28) | (u8(29) << 8)) & 0x3fff,
      };
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && u8(20) === 0x2f) {
      return {
        width: 1 + u8(21) + ((u8(22) & 0x3f) << 8),
        height: 1 + (u8(22) >> 6) + (u8(23) << 2) + ((u8(24) & 0x0f) << 10),
      };
    }
  }
  return null;
}

function containedPhotoSize(image, maxWidth, maxHeight) {
  const dimensions = imageDimensions(image);
  const ratio = dimensions?.width > 0 && dimensions?.height > 0
    ? dimensions.width / dimensions.height
    : 1;
  const width = Math.max(1, Math.round(Math.min(maxWidth, maxHeight * ratio)));
  const height = Math.max(1, Math.round(width / ratio));
  return { width, height };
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

function BrandMark({ model, logoImage, size = 76 }) {
  const logo = safeImage(logoImage);
  return logo
    ? h('img', {
      src: logo,
      alt: '',
      width: size,
      height: size,
      style: { width: size, height: size, objectFit: 'contain' },
    })
    : ProductShareCardPlaceholder({ model, size });
}

function StoreHeader({ model }) {
  return h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 22,
      minHeight: 96,
      marginBottom: 30,
    },
  },
  BrandMark({ model, size: 76 }),
  h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      minWidth: 0,
      color: '#172436',
    },
  },
  h('div', {
    style: {
      display: 'flex',
      maxHeight: 94,
      overflow: 'hidden',
      fontSize: 39,
      fontWeight: 800,
      lineHeight: 1.04,
      letterSpacing: '-0.025em',
    },
  }, model.storeName)),
  );
}

function ProductDetails({ model, primary, withPhoto = false }) {
  const nameLength = Array.from(model.name).length;
  const nameSize = withPhoto
    ? (nameLength > 42 ? 58 : 70)
    : (nameLength > 42 ? 82 : 100);
  const priceSize = Array.from(model.price || '').length > 14
    ? (withPhoto ? 54 : 64)
    : (withPhoto ? 67 : 94);
  const onBrandText = withPhoto ? '#162337' : model.accentTextColor;
  const supportText = withPhoto ? '#455569' : model.accentTextColor;
  return h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      justifyContent: 'center',
      flex: '0 0 auto',
      width: '100%',
      minHeight: withPhoto ? 0 : 760,
      padding: withPhoto ? '0 18px' : '72px 68px',
      borderRadius: withPhoto ? 0 : 28,
      backgroundColor: withPhoto ? 'transparent' : model.primaryColor,
      textAlign: 'left',
    },
  },
  h('div', {
    style: {
      display: 'flex',
      maxHeight: withPhoto ? 192 : 260,
      overflow: 'hidden',
      color: onBrandText,
      fontSize: nameSize,
      fontWeight: 800,
      lineHeight: 1.02,
      letterSpacing: '-0.03em',
    },
  }, model.name),
  model.description ? h('div', {
    style: {
      display: 'flex',
      maxHeight: withPhoto ? 104 : 126,
      overflow: 'hidden',
      marginTop: 16,
      color: supportText,
      fontSize: 28,
      lineHeight: 1.28,
      textAlign: 'left',
    },
  }, model.description) : null,
  model.price ? h('div', {
    style: {
      display: 'flex',
      marginTop: model.description ? 20 : 28,
      color: withPhoto ? primary : onBrandText,
      fontSize: priceSize,
      fontWeight: 800,
      lineHeight: 1.08,
      letterSpacing: '-0.025em',
    },
  }, model.price)
    : model.availability ? h('div', {
      style: {
        display: 'flex',
        marginTop: 22,
        color: primary,
        fontSize: withPhoto ? 38 : 46,
        fontWeight: 700,
      },
    }, model.availability) : null,
  model.availability && model.price ? h('div', {
    style: { display: 'flex', marginTop: 9, color: supportText, fontSize: 22, fontWeight: 700 },
  }, model.availability) : null,
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      marginTop: 23,
      color: withPhoto && model.availability === 'Agotado' ? '#8b3a32' : supportText,
      fontSize: withPhoto ? 20 : 22,
      fontWeight: 700,
    },
  },
  h('span', {
    style: {
      width: 10,
      height: 10,
      display: 'flex',
      flexShrink: 0,
      borderRadius: 5,
      backgroundColor: withPhoto && model.availability === 'Agotado' ? '#8b3a32' : onBrandText,
    },
  }),
  model.ctaLabel || (model.configured ? 'Consulta opciones en tienda' : 'Consulta en tienda')),
  );
}

function Footer({ model }) {
  return h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 16,
      minHeight: 58,
      padding: '15px 18px 0',
      borderTop: '1px solid #dce3eb',
      color: '#455569',
      fontSize: 17,
      fontWeight: 600,
    },
  },
  model.storeDomain ? h('span', {
    style: { display: 'flex', minWidth: 0, overflow: 'hidden' },
  }, model.storeDomain) : null,
  h('span', {
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      flexShrink: 0,
      color: '#526174',
      fontSize: 16,
      fontWeight: 700,
    },
  },
  ProductShareCardPlaceholder({ model, size: 40 }),
  h('span', { style: { display: 'flex' } }, 'Lanzo Tienda')),
  );
}

export function ProductStatusCard({ model, productImage = null } = {}) {
  if (!model || typeof model !== 'object') {
    throw new TypeError('ProductStatusCard requires a public product model.');
  }
  const image = safeImage(productImage);
  const primary = model.primaryColor;
  const photoSize = image
    ? containedPhotoSize(image, STATUS_CARD_PHOTO_WIDTH, model.description ? 884 : STATUS_CARD_PHOTO_HEIGHT)
    : null;

  return h('div', {
    'data-status-card-layout': image ? 'photography' : 'typography',
    style: {
      width: PRODUCT_STATUS_IMAGE_WIDTH,
      height: PRODUCT_STATUS_IMAGE_HEIGHT,
      display: 'flex',
      flexDirection: 'column',
      padding: '58px 58px 42px',
      overflow: 'hidden',
      color: '#162337',
      backgroundColor: model.backgroundColor,
      fontFamily: "'Inter', 'Segoe UI', sans-serif",
    },
  },
  StoreHeader({ model }),
  image
    ? h('div', {
      style: {
        display: 'flex',
        flex: '1 1 auto',
        minHeight: 0,
        flexDirection: 'column',
        alignItems: 'stretch',
        justifyContent: 'center',
        gap: 28,
      },
    },
    h('div', {
      style: {
        width: photoSize.width,
        height: photoSize.height,
        display: 'flex',
        flexShrink: 0,
        alignSelf: 'center',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        overflow: 'hidden',
        border: `2px solid ${PHOTO_MAT_BORDER}`,
        borderRadius: 28,
        backgroundColor: PHOTO_MAT_COLOR,
      },
    }, h('img', {
      src: image,
      alt: '',
      width: photoSize.width - 36,
      height: photoSize.height - 36,
      style: {
        width: photoSize.width - 36,
        height: photoSize.height - 36,
        objectFit: 'contain',
        borderRadius: 18,
      },
    })),
    ProductDetails({ model, primary, withPhoto: true }))
    : h('div', {
      style: {
        display: 'flex',
        flex: '1 1 auto',
        minHeight: 0,
        alignItems: 'center',
        justifyContent: 'center',
      },
    }, ProductDetails({ model, primary, withPhoto: false })),
  Footer({ model }),
  );
}
