// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProductShareMenu from '../ProductShareMenu';
import { buildProductPromotionalMessage } from '../../../config/publicProductShare';
import toast from 'react-hot-toast';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';
const PRODUCT_REVISION = '0123456789abcdef01234567';
const SHARE_CODE = 'Ab12Cd34Ef56Gh';
const PRODUCT_URL = `https://lanzo-store.vercel.app/mi-negocio/producto/taza-de-barro-${SHARE_CODE}`;
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const product = {
  id: PRODUCT_ID,
  name: 'Taza de barro',
  price: 100,
  currency: 'MXN',
  isPublished: true,
  shareCode: SHARE_CODE,
  shareRevision: PRODUCT_REVISION,
};

function stubStatusDownload() {
  const createObjectURL = vi.fn(() => 'blob:product-status');
  const revokeObjectURL = vi.fn();
  const downloadedFiles = [];
  class TestURL extends URL {}
  TestURL.createObjectURL = createObjectURL;
  TestURL.revokeObjectURL = revokeObjectURL;
  vi.stubGlobal('URL', TestURL);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
    downloadedFiles.push({ href: this.href, name: this.download });
  });
  return { createObjectURL, downloadedFiles };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete navigator.clipboard;
  delete navigator.share;
  delete navigator.canShare;
  vi.unstubAllGlobals();
});

describe('ProductShareMenu', () => {
  it('folds copy options on close without resetting the prepared Estado panel', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200, headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    const summary = container.querySelector('summary');
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
    fireEvent.keyDown(container.querySelector('details'), { key: 'Escape' });
    expect(summary).toHaveFocus();
    fireEvent.click(summary);
    expect(screen.getByRole('button', { name: 'Opciones para compartir' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'Compartir en Estado' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeEnabled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledTimes(1);
  });

  it('copies the short link and sends the complete message to WhatsApp', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" storeName="Mi negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    const whatsapp = screen.getByRole('link', { name: 'WhatsApp · Chat' });
    const message = new URL(whatsapp.href).searchParams.get('text');
    expect(whatsapp.href).toMatch(/^https:\/\/wa\.me\/\?text=/u);
    expect(message).toBe(`🛍️ *Taza de barro | $100.00*\n\nConoce este producto y descubre más en nuestra tienda en línea.\n\n${PRODUCT_URL}`);
    expect(message.split(PRODUCT_URL)).toHaveLength(2);
    expect(whatsapp.href).not.toContain('rv=');
    expect(whatsapp.href).not.toContain(PRODUCT_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copiar enlace corto' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PRODUCT_URL));
    expect(container.querySelector('details')).not.toHaveAttribute('open');
    fireEvent.click(container.querySelector('summary'));
    const success = vi.spyOn(toast, 'success');
    fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copiar mensaje promocional' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(message));
    expect(success).toHaveBeenCalledWith('Mensaje promocional copiado.');
  });

  it('uses the Store voice consistently for chat, native share and copy', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const success = vi.spyOn(toast, 'success');
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" context="store" enabled />);
    fireEvent.click(container.querySelector('summary'));
    const message = `🛍️ *Taza de barro | $100.00*\n\nMira este producto, podría interesarte.\n\n${PRODUCT_URL}`;
    expect(new URL(screen.getByRole('link', { name: 'WhatsApp · Chat' }).href).searchParams.get('text')).toBe(message);
    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({ text: message.replaceAll('*', '') }));
    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copiar mensaje' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(message));
    expect(success).toHaveBeenCalledWith('Mensaje copiado.');
  });

  it('uses plain text with one URL in the native share sheet', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({ text: `🛍️ Taza de barro | $100.00\n\nConoce este producto y descubre más en nuestra tienda en línea.\n\n${PRODUCT_URL}` }));
  });

  it('generates the vertical PNG and directly attempts to share it for Estado', async () => {
    const { downloadedFiles } = stubStatusDownload();
    const share = vi.fn().mockResolvedValue(undefined);
    const canShare = vi.fn(() => true);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" storeName="Mi negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));

    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' }))
      .toBeInTheDocument();
    expect(canShare).toHaveBeenCalledWith({ files: [expect.any(File)] });
    expect(fetch).toHaveBeenCalledWith(
      'https://lanzo-store.vercel.app/api/og/product?slug=mi-negocio&shareCode=Ab12Cd34Ef56Gh&rv=0123456789abcdef01234567&format=status',
      { credentials: 'omit' },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Compartir tarjeta' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Taza de barro | Mi negocio',
      text: PRODUCT_URL,
      files: [expect.any(File)],
    }));
    expect(share.mock.calls[0][0].files[0].type).toBe('image/png');
    expect(downloadedFiles).toHaveLength(0);
  });

  it('folds and expands the prepared card without another request or native share', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200, headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    fireEvent.click(container.querySelector('summary'));
    const actions = screen.getByRole('group', { name: 'Compartir Taza de barro' });
    expect([...actions.children].filter((element) => !element.hidden)).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Copiar enlace corto' })).not.toBeInTheDocument();
    const status = screen.getByRole('button', { name: 'Compartir en Estado' });
    fireEvent.click(status);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeEnabled());
    expect(status).toHaveAttribute('aria-expanded', 'true');
    const file = share.mock.calls[0][0].files[0];
    fireEvent.click(status);
    expect(status).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Compartir tarjeta' })).not.toBeInTheDocument();
    fireEvent.click(status);
    expect(status).toHaveAttribute('aria-expanded', 'true');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Compartir tarjeta' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
    expect(share.mock.calls[1][0].files[0]).toBe(file);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('offers copying after a native share failure but not after cancellation', async () => {
    const share = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { name: 'AbortError' }))
      .mockRejectedValueOnce(new TypeError('unsupported'));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Copiar enlace corto' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compartir…' }));
    await screen.findByRole('button', { name: 'Copiar enlace corto' });
    expect(screen.getByRole('button', { name: 'Copiar mensaje promocional' })).toBeInTheDocument();
  });

  it('discards a pending card after an identity change', async () => {
    let resolveFetch;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; })));
    const share = vi.fn();
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    const { container, rerender } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    rerender(<ProductShareMenu product={{ ...product, shareRevision: '1123456789abcdef01234567' }} slug="mi-negocio" enabled />);
    await act(async () => {
      resolveFetch(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector('summary'));
    expect(screen.getByRole('button', { name: 'Compartir en Estado' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Descargar tarjeta PNG' })).not.toBeInTheDocument();
    expect(share).not.toHaveBeenCalled();
  });

  it('invalidates a prepared card when the revision changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200, headers: { 'content-type': 'image/png' },
    })));
    const { container, rerender } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await screen.findByRole('button', { name: 'Descargar tarjeta PNG' });
    rerender(<ProductShareMenu product={{ ...product, shareRevision: '1123456789abcdef01234567' }} slug="mi-negocio" enabled />);
    fireEvent.click(container.querySelector('summary'));
    expect(screen.queryByRole('button', { name: 'Descargar tarjeta PNG' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await screen.findByRole('button', { name: 'Descargar tarjeta PNG' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toContain('rv=1123456789abcdef01234567');
  });

  it('does not open the share sheet if the menu was closed during preparation', async () => {
    let resolveFetch;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; })));
    const share = vi.fn();
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    const trigger = container.querySelector('summary');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    fireEvent.keyDown(trigger, { key: 'Escape' });
    resolveFetch(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }));
    await waitFor(() => expect(container.querySelector('button[aria-expanded="true"]')).toBeEnabled());
    expect(share).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeInTheDocument();
  });

  it('keeps download, regenerate, and link as voluntary fallbacks when file sharing is unavailable', async () => {
    const { createObjectURL, downloadedFiles } = stubStatusDownload();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <ProductShareMenu product={product} slug="mi-negocio" enabled />,
    );

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' }))
      .toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Compartir tarjeta' })).not.toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Descargar tarjeta PNG' }));
    await waitFor(() => expect(downloadedFiles).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'Regenerar tarjeta' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' }))
      .toBeInTheDocument());
    expect(downloadedFiles).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Descargar tarjeta PNG' }));
    await waitFor(() => expect(downloadedFiles).toHaveLength(2));
    expect(downloadedFiles[0]).toEqual({ href: 'blob:product-status', name: 'taza-de-barro-estado.png' });
    expect(createObjectURL).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'Copiar enlace para Estado' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PRODUCT_URL));
  });

  it('distinguishes user cancellation and keeps the prepared PNG available', async () => {
    const { downloadedFiles } = stubStatusDownload();
    const share = vi.fn().mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('Cancelaste la compartición'));
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' })).toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);
  });

  it('treats a rejected file payload as incompatibility without downloading automatically', async () => {
    const { downloadedFiles } = stubStatusDownload();
    const share = vi.fn().mockRejectedValue(new TypeError('file share unsupported'));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('no admite compartir la tarjeta como archivo'));
    expect(screen.queryByRole('button', { name: 'Compartir tarjeta' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' })).toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);
  });

  it('reports a real share failure and keeps the prepared card retryable without downloading', async () => {
    const { downloadedFiles } = stubStatusDownload();
    const share = vi.fn().mockRejectedValue(new Error('share transport failed'));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await waitFor(() => expect(screen.getByRole('alert'))
      .toHaveTextContent('No se pudo abrir la hoja de compartir. La tarjeta sigue lista'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir tarjeta' }))
      .toBeEnabled());
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' })).toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);
  });

  it('recovers from NotAllowedError with an explicit share action and no automatic download', async () => {
    const { downloadedFiles } = stubStatusDownload();
    const share = vi.fn().mockRejectedValue(Object.assign(new Error('gesture required'), { name: 'NotAllowedError' }));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('El navegador bloqueó la hoja de compartir. La tarjeta sigue lista'));
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Descargar tarjeta PNG' })).toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);
  });

  it('keeps a slow prepared PNG and lets a fresh tap recover after NotAllowedError', async () => {
    const { downloadedFiles } = stubStatusDownload();
    let resolveFetch;
    const fetchStatus = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    const share = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('gesture expired'), { name: 'NotAllowedError' }))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    vi.stubGlobal('fetch', fetchStatus);
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));
    expect(screen.getByRole('button', { name: 'Preparando tarjeta…' })).toBeDisabled();
    expect(share).not.toHaveBeenCalled();

    resolveFetch(new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toHaveTextContent('pulsa “Compartir tarjeta”');
    expect(screen.getByRole('button', { name: 'Compartir tarjeta' })).toBeInTheDocument();
    expect(downloadedFiles).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Compartir tarjeta' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('status')).toHaveTextContent('La hoja de compartir se cerró');
    expect(downloadedFiles).toHaveLength(0);
  });

  it('invokes native share once during a repeated click while the handoff is pending', async () => {
    let resolveShare;
    let resolveFetch;
    const share = vi.fn(() => new Promise((resolve) => { resolveShare = resolve; }));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    const fetchStatus = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchStatus);
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    const statusButton = screen.getByRole('button', { name: 'Compartir en Estado' });
    fireEvent.click(statusButton);
    fireEvent.click(statusButton);
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    resolveFetch(new Response(PNG_BYTES, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    const sharingButton = screen.getByRole('button', { name: 'Abriendo compartir…' });
    fireEvent.click(sharingButton);

    expect(share).toHaveBeenCalledTimes(1);
    resolveShare();
    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('La hoja de compartir se cerró'));
  });

  it('shows a preparation error instead of claiming the card is ready', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', {
      status: 503,
      headers: { 'content-type': 'text/plain' },
    })));
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);

    fireEvent.click(container.querySelector('summary'));
    fireEvent.click(screen.getByRole('button', { name: 'Compartir en Estado' }));

    await waitFor(() => expect(screen.getByRole('alert'))
      .toHaveTextContent('No pudimos obtener la tarjeta'));
    expect(screen.queryByRole('button', { name: 'Descargar tarjeta PNG' })).not.toBeInTheDocument();
  });

  it('keeps the sharing actions in the disclosure and closes it with Escape', () => {
    const { container } = render(<ProductShareMenu product={product} slug="mi-negocio" enabled />);
    const menu = container.querySelector('details');
    const trigger = container.querySelector('summary');
    expect(trigger).toHaveClass('ui-button--secondary');
    expect(menu).not.toHaveAttribute('open');
    fireEvent.click(trigger);
    expect(menu).toHaveAttribute('open');
    const shareButton = screen.getByRole('button', { name: 'Compartir…' });
    expect(menu).toContainElement(shareButton);
    fireEvent.keyDown(shareButton, { key: 'Escape' });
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
    const whatsappMessage = new URL(screen.getByRole('link', { name: 'WhatsApp · Chat' }).href)
      .searchParams.get('text');
    expect(whatsappMessage).toContain('Descubre las opciones disponibles');
    expect(whatsappMessage).not.toContain('$100.00');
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

describe('promotional message', () => {
  it('formats the approved message and a valid zero separately from a missing price', () => {
    expect(buildProductPromotionalMessage({ name: 'Algodón QA', price: 19, currency: 'MXN' }, PRODUCT_URL)).toBe(
      `🛍️ *Algodón QA | $19.00*\n\nConoce este producto y descubre más en nuestra tienda en línea.\n\n${PRODUCT_URL}`,
    );
    expect(buildProductPromotionalMessage({ name: 'Gratis', price: 0 }, PRODUCT_URL)).toContain('*Gratis | $0.00*');
    expect(buildProductPromotionalMessage({ name: 'Sin precio', price: null }, PRODUCT_URL)).toContain('*Sin precio*');
    expect(buildProductPromotionalMessage({ name: 'Sin precio', price: 0, pricingValid: false }, PRODUCT_URL)).toContain('*Sin precio*');
    expect(buildProductPromotionalMessage({ name: 'Dólares', price: 19, currency: 'USD' }, PRODUCT_URL))
      .toContain(new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(19));
  });

  it('respects public availability and hides internal stock', () => {
    const soldOut = { name: 'Taza', price: 10, stock: { mode: 'status', status: 'out_of_stock' } };
    expect(buildProductPromotionalMessage(soldOut, PRODUCT_URL)).toContain('consulta su disponibilidad');
    expect(buildProductPromotionalMessage({ ...soldOut, stock: { mode: 'hidden', status: 'out_of_stock' } }, PRODUCT_URL)).not.toContain('consulta su disponibilidad');
    expect(buildProductPromotionalMessage({ ...soldOut, stock: undefined, stockMode: 'status', stockSnapshot: 0 }, PRODUCT_URL)).not.toContain('consulta su disponibilidad');
  });

  it.each([
    ['admin', {}, 'Conoce este producto y descubre más en nuestra tienda en línea.'],
    ['store', {}, 'Mira este producto, podría interesarte.'],
    ['admin', { hasVariants: true }, 'Descubre las opciones disponibles en nuestra tienda en línea.'],
    ['store', { hasVariants: true }, 'Mira este producto y las opciones disponibles.'],
    ['admin', { hasVariants: true, stock: { mode: 'status', status: 'out_of_stock' } }, 'Conoce este producto y consulta su disponibilidad en nuestra tienda en línea.'],
    ['store', { hasVariants: true, stock: { mode: 'status', status: 'out_of_stock' } }, 'Mira este producto, podría interesarte. Consulta su disponibilidad.'],
  ])('selects %s copy for public product state %#', (context, state, description) => {
    const message = buildProductPromotionalMessage({ name: '  Crema *QA*  ', price: 120, ...state }, PRODUCT_URL, { context, whatsapp: false });
    expect(message).toBe(`🛍️ Crema QA${state.hasVariants ? '' : ' | $120.00'}\n\n${description}\n\n${PRODUCT_URL}`);
    expect(message.split(PRODUCT_URL)).toHaveLength(2);
  });

  it('does not reveal hidden stock in the Store voice', () => {
    const message = buildProductPromotionalMessage({ name: 'Taza', stock: { mode: 'hidden', status: 'out_of_stock' } }, PRODUCT_URL, { context: 'store' });
    expect(message).toContain('Mira este producto, podría interesarte.');
    expect(message).not.toContain('disponibilidad');
    expect(message).not.toContain('nuestra tienda en línea');
  });

  it('normalizes formatting controls while preserving long Unicode names', () => {
    const name = `${'Árbol 漢字 '.repeat(40)}*especial*\n_azul_`;
    const message = buildProductPromotionalMessage({ name }, PRODUCT_URL);
    expect(message).toContain('Árbol 漢字');
    expect(message).toContain('especial azul');
    expect(message.match(/\*/gu)).toHaveLength(2);
    expect(message.split('\n')).toHaveLength(5);
  });
});
