// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EcommercePortalCustomizationPanel from '../EcommercePortalCustomizationPanel';
import { uploadImageFile } from '../../../services/storage/imageUploadService';
import toast from 'react-hot-toast';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../services/storage/imageUploadService', () => ({
  IMAGE_UPLOAD_PURPOSES: { BUSINESS_LOGO: 'business-logo', BUSINESS_COVER: 'business-cover' },
  uploadImageFile: vi.fn()
}));

const portal = {
  templateCode: 'showcase',
  theme: {},
  logoUrl: 'https://cdn.example/logo-before.png',
  coverImageUrl: 'https://cdn.example/cover-before.png'
};
const lastChange = (changes) => changes.at(-1);

describe('EcommercePortalCustomizationPanel image intents', () => {
  let changes;

  beforeEach(() => {
    changes = [];
    vi.clearAllMocks();
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:preview-image'),
      revokeObjectURL: vi.fn()
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const renderPanel = (props = {}) => render(
    <EcommercePortalCustomizationPanel
      isPro
      portal={portal}
      resetKey={props.resetKey || 0}
      licenseKey="license-fixture"
      onChange={(value) => changes.push(value)}
      {...props}
    />
  );

  const openIdentity = () => {
    const summary = screen.getByText('Identidad visual', { selector: 'strong' }).closest('summary');
    if (!summary.closest('details').open) fireEvent.click(summary);
  };

  it('hydrates existing images as preserve and clears only the logo when requested', async () => {
    renderPanel();
    await waitFor(() => expect(lastChange(changes).logo).toEqual({
      value: portal.logoUrl, intent: 'preserve'
    }));

    fireEvent.click((openIdentity(), screen.getAllByRole('button', { name: 'Desvincular' })[0]));

    await waitFor(() => expect(lastChange(changes).logo).toEqual({ value: null, intent: 'clear' }));
    expect(lastChange(changes).cover).toEqual({ value: portal.coverImageUrl, intent: 'preserve' });
  });

  it('does not report default appearance before hydrating portal values', async () => {
    renderPanel();

    await waitFor(() => expect(changes).toHaveLength(1));
    expect(document.querySelector('.ecom-customization__preview')).toBeNull();
    expect(changes[0]).toMatchObject({
      templateCode: portal.templateCode,
      logo: { value: portal.logoUrl, intent: 'preserve' },
      cover: { value: portal.coverImageUrl, intent: 'preserve' }
    });
  });

  it('keeps a valid image local until the design is saved', async () => {
    renderPanel();
    const input = document.querySelector('input[type="file"]');
    const file = new File(['image'], 'logo.png', { type: 'image/png' });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(lastChange(changes).logo).toMatchObject({
      value: 'blob:preview-image', intent: 'set', file
    }));
    expect(uploadImageFile).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('shows an accessible validation error and preserves the prior image after an invalid selection', async () => {
    renderPanel();
    const input = document.querySelector('input[type="file"]');
    const file = new File(['plain text'], 'logo.txt', { type: 'text/plain' });

    fireEvent.change(input, { target: { files: [file] } });

    expect(toast.error).toHaveBeenCalledWith('El archivo no es válido. Elige una imagen JPG, PNG o WebP.');
    expect(lastChange(changes).logo).toEqual({
      value: portal.logoUrl, intent: 'preserve'
    });
    expect(uploadImageFile).not.toHaveBeenCalled();
  });

  it('reports an empty image specifically, preserves the prior preview, then recovers', async () => {
    renderPanel();
    const input = document.querySelector('input[type="file"]');
    fireEvent.change(input, { target: { files: [new File([], 'empty.png', { type: 'image/png' })] } });

    expect(toast.error).toHaveBeenCalledWith('El archivo está vacío o no contiene una imagen válida. Selecciona otra imagen.');
    expect(lastChange(changes).logo).toEqual({ value: portal.logoUrl, intent: 'preserve' });
    expect(uploadImageFile).not.toHaveBeenCalled();

    const valid = new File(['image'], 'replacement.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [valid] } });
    await waitFor(() => expect(lastChange(changes).logo).toMatchObject({
      value: 'blob:preview-image', intent: 'set', file: valid
    }));
  });

  it('clears the cover on reset while preserving the logo', async () => {
    renderPanel();
    openIdentity();
    fireEvent.click(screen.getByRole('button', { name: 'Restablecer identidad' }));

    await waitFor(() => expect(lastChange(changes).cover).toEqual({ value: null, intent: 'clear' }));
    expect(lastChange(changes).logo).toEqual({ value: portal.logoUrl, intent: 'preserve' });
  });

  it('rehydrates response values as preserve after a save', async () => {
    const { rerender } = renderPanel();
    fireEvent.click((openIdentity(), screen.getAllByRole('button', { name: 'Desvincular' })[0]));
    await waitFor(() => expect(lastChange(changes).logo.intent).toBe('clear'));

    rerender(
      <EcommercePortalCustomizationPanel
        isPro
        portal={{ ...portal, logoUrl: null, coverImageUrl: 'https://cdn.example/cover-saved.png' }}
        resetKey={1}
        licenseKey="license-fixture"
        onChange={(value) => changes.push(value)}
      />
    );

    await waitFor(() => expect(lastChange(changes).logo).toEqual({ value: null, intent: 'preserve' }));
    expect(lastChange(changes).cover).toEqual({
      value: 'https://cdn.example/cover-saved.png', intent: 'preserve'
    });
  });

  it('keeps invalid hexadecimal input and never projects a fallback theme into the draft', async () => {
    const onValidationChange = vi.fn();
    renderPanel({ onValidationChange });
    openIdentity();
    const input = screen.getByRole('textbox', { name: 'Hexadecimal principal' });
    const before = changes.length;
    fireEvent.change(input, { target: { value: '#123' } });
    await waitFor(() => expect(onValidationChange).toHaveBeenLastCalledWith(false));
    expect(changes).toHaveLength(before);
    const summary = screen.getByText('Identidad visual', { selector: 'strong' }).closest('summary');
    fireEvent.click(summary);
    fireEvent.click(summary);
    expect(screen.getByRole('textbox', { name: 'Hexadecimal principal' })).toHaveValue('#123');
    fireEvent.change(input, { target: { value: '#123456' } });
    await waitFor(() => expect(onValidationChange).toHaveBeenLastCalledWith(true));
    await waitFor(() => expect(lastChange(changes).theme.primaryColor).toBe('#123456'));
  });

  it('does not expose upload controls on Free', () => {
    renderPanel({ isPro: false });
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(uploadImageFile).not.toHaveBeenCalled();
  });
});
