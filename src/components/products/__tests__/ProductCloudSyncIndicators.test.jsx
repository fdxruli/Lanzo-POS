// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import ProductCloudSyncIndicators, { resolveProductImageCloudSyncBadge } from '../ProductCloudSyncIndicators';
import { resolveProductCloudSyncBadge } from '../../../services/products/productConstants';

const syncedProduct = {
  id: 'product-1',
  name: 'Electrolit Fresa',
  syncStatus: 'synced',
  serverVersion: 5,
  lastSyncedAt: '2026-08-01T04:19:42.601Z'
};

describe('product cloud sync indicators', () => {
  it('reports product and Supabase image as independently synchronized', () => {
    const product = {
      ...syncedProduct,
      imageRef: 'img-1785550192912',
      imageUrl: 'https://project.supabase.co/storage/v1/object/public/images/public_uploads/product.webp'
    };

    expect(resolveProductCloudSyncBadge(product)).toMatchObject({
      status: 'synced',
      label: 'Sincronizado'
    });
    expect(resolveProductImageCloudSyncBadge(product)).toMatchObject({
      status: 'synced',
      label: 'Imagen: Supabase'
    });
  });

  it('does not confuse a public external URL with a Supabase Storage upload', () => {
    const product = {
      ...syncedProduct,
      imageUrl: 'https://images.openfoodfacts.org/images/products/electrolit.jpg'
    };

    expect(resolveProductCloudSyncBadge(product).status).toBe('synced');
    expect(resolveProductImageCloudSyncBadge(product)).toMatchObject({
      status: 'external',
      label: 'Imagen: Externa'
    });
  });

  it('keeps the product synchronized while the local image remains pending', () => {
    const product = {
      ...syncedProduct,
      image: 'img-1785550192912',
      imageUrl: null
    };

    expect(resolveProductCloudSyncBadge(product).status).toBe('synced');
    expect(resolveProductImageCloudSyncBadge(product)).toMatchObject({
      status: 'pending',
      label: 'Imagen: Pendiente'
    });
  });

  it('distinguishes products without an assigned image', () => {
    expect(resolveProductImageCloudSyncBadge(syncedProduct)).toMatchObject({
      status: 'empty',
      label: 'Imagen: Sin imagen'
    });
  });

  it('shows a separate image error without changing the product sync state', () => {
    const product = {
      ...syncedProduct,
      imageRef: 'img-failed',
      metadata: { image_migration_status: 'failed' }
    };

    expect(resolveProductCloudSyncBadge(product).status).toBe('synced');
    expect(resolveProductImageCloudSyncBadge(product)).toMatchObject({
      status: 'error',
      label: 'Imagen: Error'
    });
  });

  it('does not label a local-only product or image as unsynchronized', () => {
    render(<ProductCloudSyncIndicators product={{ syncStatus: 'local', image: 'img-local' }} cloudProductsEnabled={false} />);
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.queryByText(/No sincronizado|Imagen: Pendiente/)).not.toBeInTheDocument();
  });

  it('preserves an unresolved historical Cloud conflict', () => {
    render(<ProductCloudSyncIndicators product={{ ...syncedProduct, syncStatus: 'conflict', conflictReason: 'VERSION_CONFLICT' }} cloudProductsEnabled={false} />);
    expect(screen.getByText('Producto: Revisión Cloud pendiente')).toBeInTheDocument();
  });

  it('renders compact product and image states as separate accessible text', () => {
    render(<ProductCloudSyncIndicators cloudProductsEnabled product={{
      ...syncedProduct,
      imageUrl: 'https://images.example.com/product.png'
    }} />);

    const group = screen.getByRole('group', { name: 'Estado de producto e imagen en Cloud' });
    expect(group).toHaveTextContent('Producto: Sincronizado');
    expect(group).toHaveTextContent('Imagen: Externa');
    expect(group.querySelectorAll('.product-cloud-sync-badge')).toHaveLength(2);
  });
});
