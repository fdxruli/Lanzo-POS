// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultEcommerceSiteDocument } from '../../../../utils/ecommerceSiteDocument';
import { setCatalogVisibility, setSectionLayout } from '../../../../utils/ecommerceSiteBuilderDocument';
import EcommerceSiteBuilderPreview from '../EcommerceSiteBuilderPreview';

const portal = {
  name: 'Tienda preview', slug: 'preview', templateCode: 'classic', headline: 'Vista de prueba',
  description: 'Portal de prueba', pickupEnabled: true, deliveryEnabled: false,
  theme: { primaryColor: '#14532d', secondaryColor: '#166534', cornerStyle: 'square', fontStyle: 'editorial' }
};
const renderPreview = (props = {}) => render(
  <EcommerceSiteBuilderPreview document={createDefaultEcommerceSiteDocument()} viewport="desktop" portal={portal} {...props} />
);

describe('EcommerceSiteBuilderPreview', () => {
  afterEach(cleanup);

  it('renders deterministic local examples, the shared renderer, and remains inert', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    const { container } = renderPreview();
    expect(screen.getByText('Producto de muestra')).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Buscar productos' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Ver todas/ })).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('[data-site-section="catalog"][data-site-layout="grid"]')).toBeTruthy();
    expect(container.querySelector('.ecom-builder-preview-inert')).toHaveClass('ecommerce-site-surface');
    expect(container.querySelector('.public-store-shell')).toBeNull();
    const surface = container.querySelector('.ecommerce-site-renderer');
    expect(surface).toHaveAttribute('data-site-template', 'classic');
    expect(surface.style.getPropertyValue('--store-primary')).toBe('#0284c7');
    expect(surface.style.getPropertyValue('--store-secondary')).toBe('#0369a1');
    expect(surface.style.getPropertyValue('--store-radius-card')).toBe('1rem');
    expect(surface.style.getPropertyValue('--store-radius-button')).toBe('0.75rem');
    expect(surface.style.getPropertyValue('--store-font-family')).toBe(
      'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    );
    expect(container.querySelector('.ecom-builder-preview-inert')).toHaveAttribute('inert');
    expect(container.querySelector('.ecom-builder-preview-inert')).toHaveAttribute('data-preview-viewport', 'desktop');
    expect(container.querySelector('.ecommerce-site-renderer')).toHaveClass('ecommerce-site-visual-surface');
    fireEvent.click(screen.getByRole('button', { name: 'Agregar Producto de muestra' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver detalle de Producto de muestra' }));
    fireEvent.click(screen.getByRole('button', { name: 'Producto de muestra' }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('visually removes search and categories and exposes compact layout', () => {
    let document = createDefaultEcommerceSiteDocument();
    document = setCatalogVisibility(document, 'showSearch', false);
    document = setCatalogVisibility(document, 'showCategories', false);
    document = setSectionLayout(document, 'catalog', 'compact');
    const { container } = renderPreview({ document });
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Ver todas/ })).toBeNull();
    expect(container.querySelector('[data-site-section="catalog"][data-site-layout="compact"]')).toBeTruthy();
  });

  it('uses local examples regardless of published-product input', () => {
    const { container } = renderPreview();
    expect(screen.getByText('Producto de muestra')).toBeTruthy();
    expect(container.querySelector('[data-preview-source="examples"]')).toBeTruthy();
  });

  it('uses an explicit logical viewport width without mutating the site document', () => {
    const document = createDefaultEcommerceSiteDocument();
    const { container } = renderPreview({ document, viewport: 'mobile' });
    expect(container.querySelector('.ecom-builder-preview-inert')).toHaveAttribute('data-preview-viewport', 'mobile');
    expect(container.querySelector('.ecom-builder-preview-inert')).toHaveStyle({ width: '390px' });
    expect(document).toEqual(createDefaultEcommerceSiteDocument());
  });

  it('shows temporary branding and explicit unlinking in the integrated site preview', () => {
    const document = createDefaultEcommerceSiteDocument();
    document.global.appearance.branding.logoUrl = 'https://fixtures.lanzo.invalid/saved-logo.png';
    document.global.appearance.branding.coverImageUrl = 'https://fixtures.lanzo.invalid/saved-cover.png';
    const { rerender } = renderPreview({
      document,
      portal: { ...portal, logoUrl: 'blob:http://localhost/new-logo', coverImageUrl: 'blob:http://localhost/new-cover' }
    });

    expect(screen.getByRole('img', { name: 'Logo de Tienda preview' }))
      .toHaveAttribute('src', 'blob:http://localhost/new-logo');
    expect(screen.getByRole('img', { name: 'Portada de Tienda preview' }))
      .toHaveAttribute('src', 'blob:http://localhost/new-cover');

    rerender(
      <EcommerceSiteBuilderPreview
        document={document}
        viewport="desktop"
        portal={{ ...portal, logoUrl: null, coverImageUrl: 'https://fixtures.lanzo.invalid/kept-cover.png' }}
      />
    );
    expect(screen.getByRole('img', { name: 'Logo de Tienda preview' }))
      .toHaveClass('public-safe-image--fallback');
    expect(screen.getByRole('img', { name: 'Portada de Tienda preview' }))
      .toHaveAttribute('src', 'https://fixtures.lanzo.invalid/kept-cover.png');
  });

  it('updates renderer attributes and tokens immediately from local visual changes', () => {
    const document = createDefaultEcommerceSiteDocument();
    document.global.appearance.templateCode = 'compact';
    document.global.appearance.theme = {
      primaryColor: '#111827', secondaryColor: '#facc15', cornerStyle: 'square', fontStyle: 'editorial'
    };
    document.global.density = 'compact';
    const { container } = renderPreview({ document });
    const renderer = container.querySelector('.ecommerce-site-renderer');
    expect(renderer).toHaveAttribute('data-site-template', 'compact');
    expect(renderer).toHaveAttribute('data-site-density', 'compact');
    expect(renderer.style.getPropertyValue('--store-primary')).toBe('#111827');
    expect(renderer.style.getPropertyValue('--store-secondary')).toBe('#facc15');
    expect(renderer.style.getPropertyValue('--store-radius-card')).toBe('0');
    expect(renderer.style.getPropertyValue('--store-font-heading')).toContain('Georgia');
  });
});
