// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProductShareMenu from '../ProductShareMenu';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const PRODUCT_REVISION = '0123456789abcdef01234567';
const PRODUCT_URL = `https://lanzo-store.vercel.app/mi-negocio/producto/${PRODUCT_ID}?rv=${PRODUCT_REVISION}`;
const product = {
  id: PRODUCT_ID,
  name: 'Taza de barro',
  price: 100,
  currency: 'MXN',
  isPublished: true,
  shareRevision: PRODUCT_REVISION,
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
    expect(container.querySelector('details')).not.toHaveAttribute('open');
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

  it('keeps the sharing actions in the disclosure and closes it with Escape', () => {
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    const menu = container.querySelector('details');
    const trigger = container.querySelector('summary');
    expect(trigger).toHaveClass('ui-button--secondary');
    expect(menu).not.toHaveAttribute('open');
    fireEvent.click(trigger);
    expect(menu).toHaveAttribute('open');
    const copy = screen.getByRole('button', { name: 'Copiar enlace' });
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
  ])('does not advertise a final price for %s in WhatsApp or Web Share', async (_label, configuration) => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const configurableProduct = { ...product, ...configuration, price: 100 };
    const { container } = render(
      <ProductShareMenu product={configurableProduct} slug="mi-negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    const whatsAppMessage = new URL(screen.getByRole('link', { name: 'WhatsApp' }).href)
      .searchParams.get('text');
    expect(whatsAppMessage).toContain('Consulta las opciones y el precio vigente en la tienda.');
    expect(whatsAppMessage).not.toContain('100');
    await userEvent.click(screen.getByRole('button', { name: 'Compartir', exact: true }));
    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({
      url: PRODUCT_URL,
      text: whatsAppMessage.replace(`\n${PRODUCT_URL}`, ''),
    })));
  });

  it('requires a server-projected public revision before exposing a share link', () => {
    const { container } = render(
      <ProductShareMenu product={{ ...product, shareRevision: '' }} slug="mi-negocio" enabled />,
    );
    expect(container.querySelector('.product-share-menu')).not.toBeInTheDocument();
  });
});
