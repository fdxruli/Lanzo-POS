import { describe, expect, it } from 'vitest';
import { renderSocialHead } from '../../api/_socialHead.js';
import {
  buildProductSocialMetadata,
  getPublicProductShareRevision,
} from '../../api/_socialMetadata.js';

const ID = '00000000-0000-4000-8000-000000000001';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const SHORT_URL = `https://tienda.lanzo.test/mi-tienda/producto/producto-especial-${SHARE_CODE}`;
const input = {
  publicOrigin: 'https://tienda.lanzo.test',
  slug: 'mi-tienda',
  portal: {
    name: 'Mi Tienda',
    logoUrl: 'https://storage.example/logo.png',
    theme: { primaryColor: '#123456', secondaryColor: '#abcdef' },
  },
  product: {
    id: ID,
    shareCode: SHARE_CODE,
    sharingAvailable: true,
    name: 'Producto especial',
    description: 'Descripción pública',
    price: 125.5,
    currency: 'USD',
    imageUrl: 'https://storage.example/product.png',
    configuration: { requiresConfiguration: false },
    isAvailable: true,
    stock: { mode: 'status', status: 'available' },
  },
};

describe('metadatos sociales individuales', () => {
  it('genera OG de producto con precio, moneda y una revisión actual', () => {
    const metadata = buildProductSocialMetadata(input);
    const head = renderSocialHead(metadata);

    expect(metadata.canonicalUrl).toBe(SHORT_URL);
    expect(metadata.openGraph.type).toBe('product');
    expect(metadata.openGraph.productPriceAmount).toBe('125.50');
    expect(metadata.openGraph.productPriceCurrency).toBe('USD');
    expect(metadata.imageUrl).toMatch(/\/api\/og\/product\?slug=mi-tienda&shareCode=Ab12Cd34Ef56Gh&rv=[a-f0-9]{24}$/u);
    expect(head).toContain('property="product:price:amount" content="125.50"');
    expect(head).toContain('property="product:price:currency" content="USD"');
    expect(head).toContain('property="og:type" content="product"');
    expect(head).toContain('name="twitter:card" content="summary_large_image"');
    expect(head).toContain('Producto especial | Mi Tienda');
  });

  it('omite precio final para artículos configurables y crea descripción localizada determinista', () => {
    const metadata = buildProductSocialMetadata({
      ...input,
      product: {
        ...input.product,
        description: '',
        configuration: { requiresConfiguration: true },
      },
    });
    const head = renderSocialHead(metadata);
    expect(metadata.description).toContain('Consulta las opciones y el precio vigente');
    expect(metadata.openGraph.productPriceAmount).toBeNull();
    expect(head).not.toContain('product:price:amount');
    expect(head).not.toContain('product:price:currency');
  });

  it('omits generated final price when configuration flags use the administrative root fields', () => {
    const metadata = buildProductSocialMetadata({
      ...input,
      product: { ...input.product, requiresConfiguration: true },
    });
    expect(metadata.openGraph.productPriceAmount).toBeNull();
    expect(metadata.description).not.toContain('125.50');
  });

  it('escapa y limita contenido visible antes de serializarlo', () => {
    const metadata = buildProductSocialMetadata({
      ...input,
      product: {
        ...input.product,
        name: '<script>alert(1)</script> & producto',
        description: '<img src=x onerror=alert(1)>',
      },
    });
    const head = renderSocialHead(metadata);
    expect(head).not.toContain('<script');
    expect(head).not.toContain('<img');
    expect(head).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('cambia la revisión por cambios de contenido público, imagen o identidad visual', () => {
    const original = getPublicProductShareRevision({ product: input.product, portal: input.portal });
    expect(getPublicProductShareRevision({
      product: { ...input.product, price: 126 }, portal: input.portal,
    })).not.toBe(original);
    expect(getPublicProductShareRevision({
      product: { ...input.product, imageUrl: 'https://storage.example/other.png' }, portal: input.portal,
    })).not.toBe(original);
    expect(getPublicProductShareRevision({
      product: input.product,
      portal: { ...input.portal, theme: { primaryColor: '#654321' } },
    })).not.toBe(original);
  });

  it('uses the server-projected revision shared by admin and public product projections', () => {
    const shareRevision = '0123456789abcdef01234567';
    expect(getPublicProductShareRevision({
      product: { ...input.product, shareRevision },
      portal: input.portal,
    })).toBe(shareRevision);
    const metadata = buildProductSocialMetadata({
      ...input,
      product: { ...input.product, shareRevision },
    });
    expect(metadata.imageUrl).toContain(`rv=${shareRevision}`);
    expect(metadata.canonicalUrl).toBe(SHORT_URL);
  });

  it('keeps legacy UUID pages valid when an alias is unavailable', () => {
    const legacyProduct = { ...input.product };
    delete legacyProduct.shareCode;
    const metadata = buildProductSocialMetadata({ ...input, product: legacyProduct });
    expect(metadata.canonicalUrl).toBe(`https://tienda.lanzo.test/mi-tienda/producto/${ID}`);
    expect(metadata.imageUrl).toContain(`productId=${ID}`);
  });

  it('rechaza productos no elegibles e identificadores inválidos', () => {
    expect(() => buildProductSocialMetadata({
      ...input,
      product: { ...input.product, sharingAvailable: false },
    })).toThrowError(expect.objectContaining({
      name: 'SocialMetadataValidationError',
      code: 'PUBLIC_PRODUCT_NOT_SHAREABLE',
    }));
    expect(() => buildProductSocialMetadata({
      ...input,
      product: { ...input.product, id: 'private-ref' },
    })).toThrowError(expect.objectContaining({
      name: 'SocialMetadataValidationError',
      code: 'INVALID_PUBLIC_PRODUCT_ID',
    }));
  });
});
