// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProductShareMenu from '../ProductShareMenu';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const PRODUCT_URL = `https://lanzo-store.vercel.app/mi-negocio/producto/${PRODUCT_ID}`;
const product = {
  id: PRODUCT_ID,
  name: 'Taza de barro',
  price: 100,
  currency: 'MXN',
  isPublished: true,
};

afterEach(() => {
  cleanup();
  delete navigator.clipboard;
  delete navigator.share;
});

describe('ProductShareMenu', () => {
  it('copies the canonical product link and encodes a WhatsApp message', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" storeName="Mi negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    const whatsapp = screen.getByRole('link', { name: 'WhatsApp' });
    const message = new URL(whatsapp.href).searchParams.get('text');
    expect(whatsapp.href).toMatch(/^https:\/\/wa\.me\/\?text=/u);
    expect(message).toContain(PRODUCT_URL);
    expect(message).toContain('Taza de barro');
    expect(message).toContain('Mi negocio');
    expect(message).toContain('100');

    fireEvent.click(screen.getByRole('button', { name: 'Copiar enlace' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PRODUCT_URL));
  });

  it('uses the native share sheet when the browser supports it', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir', exact: true }));
    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Taza de barro',
      url: PRODUCT_URL,
    })));
  });

  it('does not expose a link when sharing is disabled or the saved product is unpublished', () => {
    const { rerender } = render(
      <ProductShareMenu product={product} slug="mi-negocio" enabled={false} />,
    );
    expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();

    rerender(<ProductShareMenu product={{ ...product, isPublished: false }} slug="mi-negocio" enabled />);
    expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();
  });
});
