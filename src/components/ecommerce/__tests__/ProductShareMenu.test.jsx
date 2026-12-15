// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProductShareMenu from '../ProductShareMenu';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const PRODUCT_REVISION = '0123456789abcdef01234567';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const PRODUCT_URL = `https://lanzo-store.vercel.app/mi-negocio/producto/taza-de-barro-${SHARE_CODE}`;
const product = {
  id: PRODUCT_ID,
  name: 'Taza de barro',
  price: 100,
  currency: 'MXN',
  isPublished: true,
  shareCode: SHARE_CODE,
  shareRevision: PRODUCT_REVISION,
};

afterEach(() => {
  cleanup();
  delete navigator.clipboard;
  delete navigator.share;
  delete navigator.canShare;
  vi.unstubAllGlobals();
});

describe('ProductShareMenu', () => {
  it('copies the short canonical link and sends only that URL to a WhatsApp chat', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" storeName="Mi negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    const whatsapp = screen.getByRole('link', { name: 'WhatsApp · chat' });
    const message = new URL(whatsapp.href).searchParams.get('text');
    expect(whatsapp.href).toMatch(/^https:\/\/wa\.me\/\?text=/u);
    expect(message).toBe(PRODUCT_URL);
    expect(whatsapp.href).not.toContain('rv=');
    expect(whatsapp.href).not.toContain(PRODUCT_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Copiar enlace corto' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PRODUCT_URL));
    expect(container.querySelector('details')).not.toHaveAttribute('open');
  });

  it('uses only the public URL with the native share sheet', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({ url: PRODUCT_URL }));
  });

  it('shares a generated vertical PNG with the URL as an image caption for WhatsApp Status', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('status-png', {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" storeName="Mi negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Estado de WhatsApp' }));

    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Taza de barro | Mi negocio',
      text: PRODUCT_URL,
      files: [expect.any(File)],
    })));
    expect(fetch).toHaveBeenCalledWith(
      'https://lanzo-store.vercel.app/api/og/product?slug=mi-negocio&shareCode=Ab12Cd34Ef56Gh&rv=0123456789abcdef01234567&format=status',
      { credentials: 'omit' },
    );
    expect(share.mock.calls[0][0].files[0].type).toBe('image/png');
  });

  it('downloads the prepared status card when file sharing is unavailable', async () => {
    const createObjectURL = vi.fn(() => 'blob:product-status');
    const revokeObjectURL = vi.fn();
    class TestURL extends URL {}
    TestURL.createObjectURL = createObjectURL;
    TestURL.revokeObjectURL = revokeObjectURL;
    vi.stubGlobal('URL', TestURL);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('status-png', {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const downloadedFiles = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      downloadedFiles.push({ href: this.href, name: this.download });
    });
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Estado de WhatsApp' }));

    await waitFor(() => expect(downloadedFiles).toEqual([{
      href: 'blob:product-status',
      name: 'taza-de-barro-estado.png',
    }]));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('keeps the sharing actions in the disclosure and closes it with Escape', () => {
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    const menu = container.querySelector('details');
    const trigger = container.querySelector('summary');
    expect(trigger).toHaveClass('ui-button--secondary');
    expect(menu).not.toHaveAttribute('open');
    fireEvent.click(trigger);
    expect(menu).toHaveAttribute('open');
    const copy = screen.getByRole('button', { name: 'Copiar enlace corto' });
    expect(menu).toContainElement(copy);
    fireEvent.keyDown(copy, { key: 'Escape' });
    expect(menu).not.toHaveAttribute('open');
    expect(trigger).toHaveFocus();
  });

  it('does not expose a link when sharing is disabled or the saved product is unpublished', () => {
    const { rerender } = render(
      <ProductShareMenu product={product} slug="mi-negocio" enabled={false} />,
    );
    expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();

    rerender(<ProductShareMenu product={{ ...product, isPublished: false }} slug="mi-negocio" enabled />);
    expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();
  });

  it.each([
    ['administration direct fields', { publicName: 'Taza configurable', requiresConfiguration: true }],
    ['public nested fields', { name: 'Taza configurable', configuration: { hasVariants: true } }],
  ])('does not include a final price for %s in the share sheet', async (_label, configuration) => {
    const configurableProduct = { ...product, ...configuration, price: 100 };
    const { container } = render(
      <ProductShareMenu product={configurableProduct} slug="mi-negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    const whatsappMessage = new URL(screen.getByRole('link', { name: 'WhatsApp · chat' }).href)
      .searchParams.get('text');
    expect(whatsappMessage).toBe(
      `https://lanzo-store.vercel.app/mi-negocio/producto/${configurableProduct.name === 'Taza configurable' ? 'taza-configurable' : 'taza-de-barro'}-${SHARE_CODE}`,
    );
  });

  it('requires a server-projected public revision before exposing a share link', () => {
    const { container } = render(
      <ProductShareMenu product={{ ...product, shareRevision: '' }} slug="mi-negocio" enabled />,
    );
    expect(container.querySelector('.product-share-menu')).not.toBeInTheDocument();
  });

  it('requires a persistent short alias before exposing a share link', () => {
    const { container } = render(
      <ProductShareMenu product={{ ...product, shareCode: '' }} slug="mi-negocio" enabled />,
    );
    expect(container.querySelector('.product-share-menu')).not.toBeInTheDocument();
  });
});
