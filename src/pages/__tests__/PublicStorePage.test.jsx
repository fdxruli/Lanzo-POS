// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PublicStorePage from '../PublicStorePage';
import GlobalToaster from '../../components/layout/GlobalToaster';
import usePublicCart, { getPublicCartStorageKey } from '../../hooks/ecommerce/usePublicCart';
import { EcommercePublicError } from '../../services/ecommerce/ecommercePublicService';

const serviceMocks = vi.hoisted(() => ({
  getPublicPortalBySlug: vi.fn(),
  getPublicCatalog: vi.fn(),
  getPublicProduct: vi.fn(),
  getPublicProductByShareCode: vi.fn(),
}));

vi.mock('../../services/ecommerce/ecommercePublicService', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getPublicPortalBySlug: serviceMocks.getPublicPortalBySlug,
    getPublicCatalog: serviceMocks.getPublicCatalog,
    getPublicProduct: serviceMocks.getPublicProduct,
    getPublicProductByShareCode: serviceMocks.getPublicProductByShareCode,
  };
});

const portalResult = {
  portal: {
    slug: 'mi-negocio',
    name: 'Mi negocio',
    headline: 'Comida hecha al momento',
    description: 'Descripción pública',
    logoUrl: '',
    coverImageUrl: '',
    whatsappPhone: '529610000000',
    contactEmail: 'contacto@example.com',
    address: 'Centro, Chiapas',
    orderingEnabled: true,
    pickupEnabled: true,
    deliveryEnabled: true,
    minOrderTotal: 100,
    maxOrderItems: 30,
    maxItemQuantity: 99,
  },
  hours: {
    weekly: [{ weekday: new Date().getDay(), isOpen: true, opensAt: '14:00:00', closesAt: '22:00:00' }],
    exceptions: [],
  },
  features: { stockVisibility: false, productSharing: false },
};

const makeProduct = (id, overrides = {}) => ({
  id,
  shareCode: 'Ab12Cd34Ef56Gh',
  name: `Producto ${id}`,
  description: 'Descripción',
  categoryName: 'General',
  price: 10,
  currency: 'MXN',
  imageUrl: '',
  isAvailable: true,
  stock: { mode: 'hidden', status: null, quantity: null },
  ...overrides,
});

const catalogResult = {
  items: [
    makeProduct('a', {
      name: 'Alitas BBQ',
      description: 'Cinco piezas',
      categoryName: 'Alitas',
      price: 80,
    }),
    makeProduct('b', {
      name: 'Papas',
      description: 'Crujientes',
      categoryName: 'Complementos',
      price: 35,
      isAvailable: false,
    }),
  ],
  pagination: { limit: 100, offset: 0, hasMore: false },
};

const renderPage = (path = '/tienda/mi-negocio') => render(
  <>
    <MemoryRouter initialEntries={[path]}>
      <RoutePathProbe />
      <Routes>
        <Route path="/:slug/producto/:publishedProductId" element={<PublicStorePage />} />
        <Route path="/:slug" element={<PublicStorePage />} />
        <Route path="/tienda/:slug/producto/:publishedProductId" element={<PublicStorePage />} />
        <Route path="/tienda/:slug" element={<PublicStorePage />} />
      </Routes>
    </MemoryRouter>
    <GlobalToaster />
  </>
);

function RoutePathProbe() {
  const { pathname } = useLocation();
  return <output data-testid="current-route">{pathname}</output>;
}

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('PublicStorePage', () => {
  it('shows a safe WhatsApp link only for a paused contact', async () => {
    serviceMocks.getPublicPortalBySlug.mockRejectedValueOnce(new EcommercePublicError(
      'ECOMMERCE_PORTAL_PAUSED', 'Pausada', null,
      { pausedContact: { whatsappPhone: '529610000000' } }
    ));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Esta tienda está pausada temporalmente' })).toBeInTheDocument();
    expect(screen.getByText('El negocio ha pausado temporalmente su portal en línea.')).toBeInTheDocument();
    const whatsappAction = screen.getByRole('link', { name: 'Contactar por WhatsApp' });
    expect(whatsappAction).toHaveAttribute('href', 'https://wa.me/529610000000');
    expect(whatsappAction).toHaveClass('public-store-state__action--link');
  });

  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    window.sessionStorage.clear();
    serviceMocks.getPublicPortalBySlug.mockReset().mockResolvedValue(portalResult);
    serviceMocks.getPublicCatalog.mockReset().mockResolvedValue(catalogResult);
    serviceMocks.getPublicProduct.mockReset();
    serviceMocks.getPublicProductByShareCode.mockReset();
  });

  afterEach(() => {
    cleanup();
    toast.remove();
  });

  it('keeps loading inside the shared visual surface with neutral tokens', () => {
    const request = deferred();
    serviceMocks.getPublicPortalBySlug.mockReturnValue(request.promise);
    renderPage();
    expect(screen.getByRole('heading', { name: 'Cargando tienda...' })).toBeInTheDocument();
    const surface = document.querySelector('.ecommerce-site-visual-surface');
    expect(surface).toHaveAttribute('data-site-template', 'classic');
    expect(surface.style.getPropertyValue('--store-page-bg')).toBeTruthy();
    expect(surface.style.getPropertyValue('--store-surface')).toBe('#ffffff');
    expect(surface.style.getPropertyValue('--store-text-muted')).toBe('#64748b');
  });

  it('keeps unavailable and error states inside the shared visual surface', async () => {
    serviceMocks.getPublicPortalBySlug.mockRejectedValueOnce(new EcommercePublicError(
      'ECOMMERCE_PORTAL_NOT_FOUND', 'No encontrada'
    ));
    const { unmount } = renderPage();
    expect(await screen.findByRole('heading', { name: 'No encontramos esta tienda' })).toBeInTheDocument();
    expect(document.querySelector('.ecommerce-site-visual-surface')).toHaveStyle({
      '--store-surface': '#ffffff'
    });
    unmount();

    serviceMocks.getPublicPortalBySlug.mockRejectedValueOnce(new Error('offline'));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'No se pudo cargar la tienda' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    expect(document.querySelector('.ecommerce-site-visual-surface').style
      .getPropertyValue('--store-focus-ring')).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('loads the public portal and catalog without POS shell elements', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Mi negocio' })).toBeInTheDocument();
    expect(screen.getByText('Comida hecha al momento')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'WhatsApp 529610000000' }))
      .toHaveAttribute('href', 'https://wa.me/529610000000');
    expect(screen.getByRole('link', { name: 'Correo electrónico contacto@example.com' }))
      .toHaveAttribute('href', 'mailto:contacto@example.com');
    expect(screen.getByText(/Abierto hoy de 14:00 a 22:00/)).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.queryByText('WelcomeModal')).not.toBeInTheDocument();
    expect(screen.queryByText(/licencia/i)).not.toBeInTheDocument();
    expect(document.querySelector('.ecommerce-site-renderer')).toHaveClass('ecommerce-site-visual-surface');
    expect(document.querySelector('.ecommerce-site-renderer').style
      .getPropertyValue('--store-surface')).toBe('#ffffff');
  });

  it('opens a shared product directly through its current individual RPC', async () => {
    const productId = '00000000-0000-4000-8000-000000000001';
    const sharedProduct = makeProduct(productId, {
      name: 'Producto compartido',
      price: 80,
      sharingAvailable: true,
      shareRevision: '0123456789abcdef01234567',
    });
    serviceMocks.getPublicPortalBySlug.mockResolvedValueOnce({
      ...portalResult,
      features: { ...portalResult.features, productSharing: true },
      catalogRevision: 7,
    });
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({
      ...catalogResult,
      catalogRevision: 7,
    });
    serviceMocks.getPublicProduct.mockResolvedValueOnce({
      product: sharedProduct,
      catalogRevision: 7,
    });
    serviceMocks.getPublicProductByShareCode.mockResolvedValueOnce({
      product: sharedProduct,
      catalogRevision: 7,
    });

    renderPage(`/mi-negocio/producto/${productId}`);

    expect(await screen.findByRole('dialog', { name: 'Producto compartido' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Compartir Producto compartido' })).toHaveLength(1);
    expect(serviceMocks.getPublicProduct).toHaveBeenCalledWith('mi-negocio', productId);
    await waitFor(() => expect(serviceMocks.getPublicProductByShareCode)
      .toHaveBeenCalledWith('mi-negocio', 'Ab12Cd34Ef56Gh'));
  });

  it('opens the short alias directly and resolves by code rather than the readable name', async () => {
    const shareCode = 'Ab12Cd34Ef56Gh';
    const sharedProduct = makeProduct('00000000-0000-4000-8000-000000000001', {
      name: 'Producto con alias',
      shareCode,
      sharingAvailable: true,
      shareRevision: '0123456789abcdef01234567',
    });
    serviceMocks.getPublicPortalBySlug.mockResolvedValueOnce({
      ...portalResult,
      features: { ...portalResult.features, productSharing: true },
      catalogRevision: 7,
    });
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 });
    serviceMocks.getPublicProductByShareCode.mockResolvedValueOnce({
      product: sharedProduct,
      catalogRevision: 7,
    });

    renderPage(`/mi-negocio/producto/nombre-anterior-${shareCode}`);

    expect(await screen.findByRole('dialog', { name: 'Producto con alias' })).toBeInTheDocument();
    expect(serviceMocks.getPublicProductByShareCode).toHaveBeenCalledWith('mi-negocio', shareCode);
    expect(serviceMocks.getPublicProduct).not.toHaveBeenCalled();
  });

  it('closes a product opened from a shared link once and returns to the catalog route', async () => {
    const shareCode = 'Ab12Cd34Ef56Gh';
    const sharedProduct = makeProduct('00000000-0000-4000-8000-000000000001', {
      name: 'Producto con enlace',
      shareCode,
      sharingAvailable: true,
      shareRevision: '0123456789abcdef01234567',
    });
    serviceMocks.getPublicPortalBySlug.mockResolvedValueOnce({
      ...portalResult,
      features: { ...portalResult.features, productSharing: true },
      catalogRevision: 7,
    });
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 });
    serviceMocks.getPublicProductByShareCode.mockResolvedValueOnce({
      product: sharedProduct,
      catalogRevision: 7,
    });

    renderPage(`/mi-negocio/producto/nombre-${shareCode}`);

    const dialog = await screen.findByRole('dialog', { name: 'Producto con enlace' });
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Cerrar detalle' })[0]);
    expect(screen.queryByRole('dialog', { name: 'Producto con enlace' })).not.toBeInTheDocument();
    expect(screen.getByTestId('current-route')).toHaveTextContent('/mi-negocio');
  });

  it('does not enable sharing from a cached catalog even when its old item has sharing fields', async () => {
    serviceMocks.getPublicPortalBySlug.mockResolvedValueOnce({
      ...portalResult,
      features: { ...portalResult.features, productSharing: true },
      catalogRevision: 7,
    });
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({
      ...catalogResult,
      catalogRevision: 7,
      source: 'cache',
      offline: false,
      items: catalogResult.items.map((item) => ({
        ...item,
        sharingAvailable: true,
        shareRevision: '0123456789abcdef01234567',
      })),
    });

    renderPage();

    expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Compartir/u })).not.toBeInTheDocument();
  });

  it('returns a revoked direct link to the catalog without resolving product data', async () => {
    const productId = '00000000-0000-4000-8000-000000000001';
    renderPage(`/mi-negocio/producto/${productId}`);

    expect(await screen.findByRole('heading', { name: 'Mi negocio' })).toBeInTheDocument();
    expect(serviceMocks.getPublicProduct).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /Producto/ })).not.toBeInTheDocument();
  });

  it('restores a persisted product from the second catalog page with its current price', async () => {
    window.sessionStorage.setItem(getPublicCartStorageKey('mi-negocio'), JSON.stringify({
      version: 1,
      items: [{ id: 'product-120', quantity: 2 }],
    }));
    const firstPage = [makeProduct('product-1')];
    const product120 = makeProduct('product-120', { name: 'Producto 120', price: 55 });
    serviceMocks.getPublicCatalog.mockImplementation((slug, options) => Promise.resolve(
      options.offset === 0
        ? { items: firstPage, pagination: { limit: 100, offset: 0, hasMore: true } }
        : { items: [product120], pagination: { limit: 100, offset: 100, hasMore: false } }
    ));

    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2));
    expect(serviceMocks.getPublicCatalog).toHaveBeenNthCalledWith(2, 'mi-negocio', {
      limit: 100,
      offset: 100,
      cacheStrategy: 'cache-first',
    });
    await user.click(await screen.findByRole('button', {
      name: 'Ver carrito, 2 unidades, subtotal $110.00'
    }));

    expect(screen.getByRole('dialog', { name: 'Tu carrito' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Producto 120' })).toHaveLength(2);
    expect(screen.getByText('$55.00 cada uno')).toBeInTheDocument();
    expect(screen.getAllByText('$110.00').length).toBeGreaterThan(0);
    expect(JSON.parse(window.sessionStorage.getItem(getPublicCartStorageKey('mi-negocio'))).items).toEqual([
      { id: 'product-120', quantity: 2 },
    ]);
  });

  it('removes a nonexistent persisted ID only after exhausting pagination', async () => {
    window.sessionStorage.setItem(getPublicCartStorageKey('mi-negocio'), JSON.stringify({
      version: 1,
      items: [{ id: 'missing', quantity: 1 }],
    }));
    serviceMocks.getPublicCatalog.mockImplementation((slug, options) => Promise.resolve(
      options.offset === 0
        ? { items: [makeProduct('first')], pagination: { limit: 100, offset: 0, hasMore: true } }
        : { items: [makeProduct('last')], pagination: { limit: 100, offset: 100, hasMore: false } }
    ));

    renderPage();

    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(window.sessionStorage.getItem(getPublicCartStorageKey('mi-negocio'))).toBeNull());
    expect(serviceMocks.getPublicCatalog).toHaveBeenNthCalledWith(2, 'mi-negocio', {
      limit: 100,
      offset: 100,
      cacheStrategy: 'cache-first',
    });
  });

  it('drops an exact-zero product found on a later page and disables it in the catalog', async () => {
    window.sessionStorage.setItem(getPublicCartStorageKey('mi-negocio'), JSON.stringify({
      version: 1,
      items: [{ id: 'product-120', quantity: 2 }],
    }));
    const exhaustedProduct = makeProduct('product-120', {
      name: 'Producto agotado',
      stock: { mode: 'exact', status: null, quantity: 0 },
    });
    serviceMocks.getPublicCatalog.mockImplementation((slug, options) => Promise.resolve(
      options.offset === 0
        ? { items: [makeProduct('first')], pagination: { limit: 100, offset: 0, hasMore: true } }
        : { items: [exhaustedProduct], pagination: { limit: 100, offset: 100, hasMore: false } }
    ));

    renderPage();

    expect(await screen.findByRole('button', { name: 'Producto agotado no disponible' })).toBeDisabled();
    expect(screen.getByText('Agotado')).toBeInTheDocument();
    await waitFor(() => expect(window.sessionStorage.getItem(getPublicCartStorageKey('mi-negocio'))).toBeNull());
  });

  it('does not preload later pages when there is no stored cart', async () => {
    serviceMocks.getPublicCatalog.mockImplementation((slug, options) => Promise.resolve(
      options.offset === 0
        ? {
            items: [makeProduct('first', { name: 'Primero' })],
            pagination: { limit: 100, offset: 0, hasMore: true },
          }
        : {
            items: [makeProduct('second', { name: 'Segundo' })],
            pagination: { limit: 100, offset: 100, hasMore: false },
          }
    ));

    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Primero' })).toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Cargar más' }));
    expect(await screen.findByRole('heading', { name: 'Segundo' })).toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent requests for the next page and repeated products', async () => {
    const nextPage = deferred();
    serviceMocks.getPublicCatalog.mockImplementation((slug, options) => (
      options.offset === 0
        ? Promise.resolve({
            items: [makeProduct('first', { name: 'Primero' })],
            pagination: { limit: 100, offset: 0, hasMore: true },
          })
        : nextPage.promise
    ));

    renderPage();
    expect(await screen.findByRole('heading', { name: 'Primero' })).toBeInTheDocument();
    const loadMoreButton = screen.getByRole('button', { name: 'Cargar más' });

    act(() => {
      fireEvent.click(loadMoreButton);
      fireEvent.click(loadMoreButton);
    });

    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2));
    expect(serviceMocks.getPublicCatalog).toHaveBeenLastCalledWith('mi-negocio', {
      limit: 100,
      offset: 100,
      cacheStrategy: 'cache-first',
    });

    await act(async () => {
      nextPage.resolve({
        items: [
          makeProduct('first', { name: 'Primero actualizado' }),
          makeProduct('second', { name: 'Segundo' }),
        ],
        pagination: { limit: 100, offset: 100, hasMore: false },
      });
      await nextPage.promise;
    });

    expect(screen.getAllByRole('heading', { name: 'Primero actualizado' })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Segundo' })).toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);
  });

  it('does not infer available status and treats exact zero as sold out', async () => {
    serviceMocks.getPublicCatalog.mockResolvedValue({
      items: [
        makeProduct('unknown', {
          name: 'Estado desconocido',
          stock: { mode: 'status', status: null, quantity: null },
        }),
        makeProduct('zero', {
          name: 'Stock cero',
          stock: { mode: 'exact', status: null, quantity: 0 },
        }),
      ],
      pagination: { limit: 100, offset: 0, hasMore: false },
    });

    renderPage();

    expect(await screen.findByRole('button', { name: 'Agregar Estado desconocido' })).toBeEnabled();
    expect(screen.queryByText('Disponible')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stock cero no disponible' })).toBeDisabled();
    expect(screen.getByText('Agotado')).toBeInTheDocument();
  });

  it('ignores a late catalog response after changing slug', async () => {
    const oldCatalog = deferred();
    serviceMocks.getPublicPortalBySlug.mockImplementation((slug) => Promise.resolve({
      ...portalResult,
      portal: {
        ...portalResult.portal,
        slug,
        name: slug === 'tienda-a' ? 'Tienda A' : 'Tienda B',
      },
    }));
    serviceMocks.getPublicCatalog.mockImplementation((slug) => (
      slug === 'tienda-a'
        ? oldCatalog.promise
        : Promise.resolve({
            items: [makeProduct('b-product', { name: 'Producto B' })],
            pagination: { limit: 100, offset: 0, hasMore: false },
          })
    ));

    const router = createMemoryRouter([
      { path: '/tienda/:slug', element: <PublicStorePage /> },
    ], { initialEntries: ['/tienda/tienda-a'] });
    render(<RouterProvider router={router} />);

    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledWith('tienda-a', {
      limit: 100,
      offset: 0,
      cacheStrategy: 'cache-first',
    }));
    await act(async () => {
      await router.navigate('/tienda/tienda-b');
    });

    expect(await screen.findByRole('heading', { name: 'Tienda B' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Producto B' })).toBeInTheDocument();

    await act(async () => {
      oldCatalog.resolve({
        items: [makeProduct('a-product', { name: 'Producto A tardío' })],
        pagination: { limit: 100, offset: 0, hasMore: false },
      });
      await oldCatalog.promise;
    });

    expect(screen.queryByRole('heading', { name: 'Producto A tardío' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Producto B' })).toBeInTheDocument();
  });

  it('keeps a newer catalog revision when an older page resolves late for the same slug', async () => {
    const oldPage = deferred();
    serviceMocks.getPublicPortalBySlug
      .mockResolvedValueOnce({ ...portalResult, catalogRevision: 7 })
      .mockResolvedValueOnce({ ...portalResult, catalogRevision: 8 });
    serviceMocks.getPublicCatalog
      .mockResolvedValueOnce({
        ...catalogResult,
        catalogRevision: 7,
        pagination: { limit: 100, offset: 0, hasMore: true },
      })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({
        ...catalogResult,
        catalogRevision: 8,
        items: [makeProduct('new-revision', { name: 'Producto revisión nueva' })],
      });
    const listenerSpy = vi.spyOn(window, 'addEventListener');
    try {
      renderPage();
      await screen.findByRole('heading', { name: 'Alitas BBQ' });
      await waitFor(() => expect(listenerSpy).toHaveBeenCalledWith('focus', expect.any(Function)));
      fireEvent.click(screen.getByRole('button', { name: 'Cargar más' }));
      await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2));
      fireEvent.focus(window);
      await screen.findByRole('heading', { name: 'Producto revisión nueva' });
      expect(document.querySelector('.public-store-shell')).toHaveAttribute('data-catalog-revision', '8');
      await act(async () => {
        oldPage.resolve({
          items: [makeProduct('old-revision', { name: 'Producto revisión anterior' })],
          catalogRevision: 7,
          pagination: { limit: 100, offset: 100, hasMore: false },
        });
        await oldPage.promise;
      });
      expect(screen.queryByRole('heading', { name: 'Producto revisión anterior' })).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Producto revisión nueva' })).toBeInTheDocument();
      expect(document.querySelector('.public-store-shell')).toHaveAttribute('data-catalog-revision', '8');
    } finally {
      listenerSpy.mockRestore();
    }
  });

  it('keeps the newer ready store when an older portal request fails late', async () => {
    const oldPortal = deferred();
    serviceMocks.getPublicPortalBySlug.mockImplementation((slug) => (
      slug === 'tienda-a'
        ? oldPortal.promise
        : Promise.resolve({
            ...portalResult,
            portal: { ...portalResult.portal, slug, name: 'Tienda B' },
          })
    ));
    serviceMocks.getPublicCatalog.mockResolvedValue({
      items: [makeProduct('b-product', { name: 'Producto B' })],
      pagination: { limit: 100, offset: 0, hasMore: false },
    });
    const router = createMemoryRouter([
      { path: '/tienda/:slug', element: <PublicStorePage /> },
    ], { initialEntries: ['/tienda/tienda-a'] });
    render(<RouterProvider router={router} />);

    await act(async () => {
      await router.navigate('/tienda/tienda-b');
    });
    expect(await screen.findByRole('heading', { name: 'Tienda B' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Producto B' })).toBeInTheDocument();

    await act(async () => {
      oldPortal.reject(new EcommercePublicError('ECOMMERCE_PUBLIC_NETWORK_ERROR', 'late failure'));
      await oldPortal.promise.catch(() => {});
    });
    expect(screen.getByRole('heading', { name: 'Tienda B' })).toBeInTheDocument();
    expect(screen.queryByText('No se pudo cargar la tienda')).not.toBeInTheDocument();
  });

  it('filters by search and category and disables unavailable products', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('heading', { name: 'Alitas BBQ' });

    const catalog = screen.getByRole('region', { name: 'Elige tus productos' });
    expect(catalog).toHaveClass('public-catalog--view-grid');
    expect(screen.getByRole('group', { name: 'Vista de productos' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Categorías' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Todos', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const categoryTrigger = screen.getByRole('button', { name: 'Ver todas (2)' });
    expect(categoryTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('group', { name: 'Filtrar por categoría' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cuadrícula' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Lista' }));
    expect(catalog).toHaveClass('public-catalog--view-list');
    expect(screen.getByRole('button', { name: 'Lista' })).toHaveAttribute('aria-pressed', 'true');

    await user.type(screen.getByRole('searchbox', { name: 'Buscar productos' }), 'papas');
    expect(screen.queryByRole('heading', { name: 'Alitas BBQ' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Papas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Papas no disponible' })).toBeDisabled();

    await user.clear(screen.getByRole('searchbox', { name: 'Buscar productos' }));
    await user.click(categoryTrigger);
    const categoryMenu = screen.getByRole('group', { name: 'Filtrar por categoría' });
    expect(categoryTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(within(categoryMenu).getByRole('button', { name: 'Todos' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(categoryMenu).getByRole('button', { name: 'Alitas' }));
    expect(categoryTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(categoryTrigger).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Alitas', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Papas' })).not.toBeInTheDocument();
  });

  it('opens the category disclosure with the keyboard, synchronizes selection, and dismisses without changing filters', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('heading', { name: 'Alitas BBQ' });
    const trigger = screen.getByRole('button', { name: 'Ver todas (2)' });
    const chips = screen.getByRole('group', { name: 'Categorías' });
    await user.click(within(chips).getByRole('button', { name: 'Complementos' }));

    trigger.focus();
    await user.keyboard('{Enter}');
    let menu = screen.getByRole('group', { name: 'Filtrar por categoría' });
    const selected = within(menu).getByRole('button', { name: 'Complementos' });
    expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(selected).toHaveFocus();
    await user.keyboard('{Home}');
    expect(within(menu).getByRole('button', { name: 'Todos' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(within(menu).getByRole('button', { name: 'Alitas' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(within(chips).getByRole('button', { name: 'Complementos' })).toHaveAttribute('aria-pressed', 'true');

    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('searchbox', { name: 'Buscar productos' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('searchbox', { name: 'Buscar productos' })).toHaveFocus();
    await user.click(trigger);
    menu = screen.getByRole('group', { name: 'Filtrar por categoría' });
    await user.click(within(menu).getByRole('button', { name: 'Todos' }));
    expect(within(chips).getByRole('button', { name: 'Todos' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Papas' })).toBeInTheDocument();
  });

  it('exposes every loaded category, including long labels, from the same filter', async () => {
    const user = userEvent.setup();
    const categories = Array.from({ length: 24 }, (_, index) =>
      `Categoría ${String(index + 1).padStart(2, '0')} de nombre especialmente largo para el catálogo`
    );
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({
      ...catalogResult,
      items: categories.map((categoryName, index) =>
        makeProduct(`many-${index}`, { name: `Artículo ${index + 1}`, categoryName })
      ),
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Artículo 1' });
    const trigger = screen.getByRole('button', { name: 'Ver todas (24)' });
    await user.click(trigger);
    const menu = screen.getByRole('group', { name: 'Filtrar por categoría' });
    expect(within(menu).getAllByRole('button')).toHaveLength(25);
    await user.keyboard('{End}');
    expect(within(menu).getByRole('button', { name: categories.at(-1) })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('heading', { name: 'Artículo 24' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Artículo 1' })).not.toBeInTheDocument();
  });

  it('adds products to the visual cart and calculates the current subtotal', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('heading', { name: 'Alitas BBQ' });

    await user.click(screen.getByRole('button', { name: 'Agregar Alitas BBQ' }));
    await user.click(screen.getByRole('button', {
      name: 'Ver carrito, 1 unidades, subtotal $80.00'
    }));

    expect(screen.getByRole('dialog', { name: 'Tu carrito' })).toBeInTheDocument();
    expect(screen.getAllByText('$80.00').length).toBeGreaterThan(0);
    expect(screen.getByText(/Te faltan.*20\.00.*pedido mínimo/)).toBeInTheDocument();
    expect(within(screen.getByRole('dialog', { name: 'Tu carrito' })).getByRole('button', { name: 'Pedidos no disponibles' })).toBeDisabled();
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(1);
  });

  it('keeps the portal header when the catalog request fails and allows retry', async () => {
    serviceMocks.getPublicCatalog
      .mockRejectedValueOnce(new EcommercePublicError('ECOMMERCE_PUBLIC_NETWORK_ERROR', 'safe'))
      .mockResolvedValueOnce(catalogResult);
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Mi negocio' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'No se pudo cargar el catálogo' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
  });

  it('rebuilds the first page on BFCache restore without clearing visible products', async () => {
    serviceMocks.getPublicPortalBySlug.mockResolvedValue({
      ...portalResult,
      catalogRevision: 7,
      cachePolicy: { schemaVersion: 2, freshSeconds: 300, maxStaleSeconds: 86400 }
    });
    const pendingCatalog = deferred();
    serviceMocks.getPublicCatalog
      .mockResolvedValueOnce(catalogResult)
      .mockReturnValueOnce(pendingCatalog.promise);
    const listenerSpy = vi.spyOn(window, 'addEventListener');
    try {
      renderPage();
      expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
      await waitFor(() => {
        expect(listenerSpy).toHaveBeenCalledWith('pageshow', expect.any(Function));
      }, { timeout: 1000 });
    } finally {
      listenerSpy.mockRestore();
    }

    const pageShow = new Event('pageshow');
    Object.defineProperty(pageShow, 'persisted', { value: true });
    fireEvent(window, pageShow);

    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(await screen.findByText(/Actualizando/)).toBeInTheDocument();
    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2));
    await act(async () => {
      await serviceMocks.getPublicPortalBySlug.mock.results[1].value;
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(await screen.findByText(/Actualizando/)).toBeInTheDocument();
    await act(async () => {
      pendingCatalog.resolve({
        ...catalogResult,
        items: [makeProduct('fresh', { name: 'Producto recuperado' })]
      });
      await pendingCatalog.promise;
    });

    expect(await screen.findByRole('heading', { name: 'Producto recuperado' })).toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).toHaveBeenLastCalledWith(
      'mi-negocio',
      expect.objectContaining({ offset: 0, cacheStrategy: 'cache-first', catalogRevision: 7 })
    );
    expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(2);
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('heading', { name: 'Alitas BBQ' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Actualizando/)).not.toBeInTheDocument();
    expect(await screen.findByText('Catálogo al día')).toBeInTheDocument();
  });

  it('keeps the existing catalog visible when a recovery refresh fails', async () => {
    serviceMocks.getPublicPortalBySlug.mockResolvedValue({
      ...portalResult,
      catalogRevision: 7,
      cachePolicy: { schemaVersion: 2, freshSeconds: 300, maxStaleSeconds: 86400 }
    });
    serviceMocks.getPublicCatalog
      .mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 })
      .mockRejectedValueOnce(new EcommercePublicError(
        'ECOMMERCE_PUBLIC_NETWORK_ERROR',
        'temporary rpc failure'
      ))
      .mockResolvedValueOnce({
        ...catalogResult,
        catalogRevision: 7,
        items: [makeProduct('fresh', { name: 'Catálogo vigente' })]
      });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Agregar Alitas BBQ' }));

    const firstRestore = new Event('pageshow');
    Object.defineProperty(firstRestore, 'persisted', { value: true });
    fireEvent(window, firstRestore);

    const refreshError = await screen.findByRole('alert');
    expect(refreshError).toHaveTextContent('El catálogo no se pudo actualizar.');
    expect(refreshError).toHaveTextContent('el checkout seguirá bloqueado');
    expect(within(refreshError).getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No se pudo cargar el catálogo' }))
      .not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(getPublicCartStorageKey('mi-negocio'))).not.toBeNull();
    await user.click(screen.getByRole('button', {
      name: 'Ver carrito, 1 unidades, subtotal $80.00'
    }));
    expect(screen.getByRole('button', { name: 'Verificando productos…' })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cerrar carrito' })[0]);

    const secondRestore = new Event('pageshow');
    Object.defineProperty(secondRestore, 'persisted', { value: true });
    fireEvent(window, secondRestore);
    expect(await screen.findByRole('heading', { name: 'Catálogo vigente' })).toBeInTheDocument();
    expect(document.querySelector('.public-store-notice--catalog-error')).toBeNull();
  });

  it('requires a successful load of the announced revision after its first load fails', async () => {
    const portalAtRevision = (catalogRevision) => ({
      ...portalResult,
      catalogRevision,
      portal: { ...portalResult.portal, minOrderTotal: 0 },
      features: { ...portalResult.features, orderInbox: true }
    });
    const revisionEightCatalog = deferred();
    serviceMocks.getPublicPortalBySlug
      .mockResolvedValueOnce(portalAtRevision(7))
      .mockResolvedValueOnce(portalAtRevision(8))
      .mockResolvedValueOnce(portalAtRevision(8));
    serviceMocks.getPublicCatalog
      .mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 })
      .mockRejectedValueOnce(new EcommercePublicError(
        'ECOMMERCE_PUBLIC_NETWORK_ERROR',
        'temporary catalog failure'
      ))
      .mockReturnValueOnce(revisionEightCatalog.promise);
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Agregar Alitas BBQ' }));
    fireEvent.focus(window);

    const refreshError = await screen.findByRole('alert');
    expect(refreshError).toHaveTextContent('Conservamos los productos visibles');
    expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No se pudo cargar el catálogo' }))
      .not.toBeInTheDocument();

    await user.click(screen.getByRole('button', {
      name: 'Ver carrito, 1 unidades, subtotal $80.00'
    }));
    expect(screen.getByRole('button', { name: 'Verificando productos…' })).toBeDisabled();

    fireEvent.focus(window);
    await waitFor(() => expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(3));
    expect(serviceMocks.getPublicCatalog).toHaveBeenLastCalledWith(
      'mi-negocio',
      expect.objectContaining({ catalogRevision: 8, offset: 0 })
    );
    expect(screen.getAllByRole('heading', { name: 'Alitas BBQ' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('main')).toHaveAttribute('data-catalog-revision', '8');
    expect(screen.getByRole('button', { name: 'Verificando productos…' })).toBeDisabled();

    await act(async () => {
      revisionEightCatalog.resolve({
        ...catalogResult,
        catalogRevision: 8,
        items: [
          makeProduct('a', { name: 'Alitas BBQ v8', price: 80 }),
          ...catalogResult.items.slice(1)
        ]
      });
      await revisionEightCatalog.promise;
    });

    expect((await screen.findAllByRole('heading', { name: 'Alitas BBQ v8' })).length)
      .toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Continuar pedido' })).toBeEnabled();
    });
  });

  it.each([
    {
      code: 'ORDERS_PAUSED',
      label: 'Pedidos pausados',
      detail: 'El negocio reanudará los pedidos manualmente.'
    },
    {
      code: 'OUTSIDE_BUSINESS_HOURS',
      label: 'Cerrado',
      detail: 'Consulta el catálogo y vuelve más tarde.'
    }
  ])('keeps $label details in the header and cart without the duplicate notice', async ({
    code,
    label,
    detail
  }) => {
    serviceMocks.getPublicPortalBySlug.mockResolvedValueOnce({
      ...portalResult,
      availability: {
        acceptingOrders: false,
        code,
        timezone: 'America/Mexico_City'
      }
    });
    const user = userEvent.setup();
    renderPage();

    const availability = await screen.findByRole('status', {
      name: new RegExp(`Disponibilidad para pedidos: ${label}`)
    });
    expect(availability).toHaveTextContent(detail);
    expect(document.querySelector('.public-store-availability-notice')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Agregar Alitas BBQ' }));
    await user.click(screen.getByRole('button', {
      name: 'Ver carrito, 1 unidades, subtotal $80.00'
    }));
    const cart = screen.getByRole('dialog', { name: 'Tu carrito' });
    expect(within(cart).getByText(detail)).toBeInTheDocument();
    expect(within(cart).getByRole('button', { name: 'Pedidos no disponibles' })).toBeDisabled();
  });

  it('keeps silent same-revision checks free of progress and success notifications', async () => {
    const pendingRevision = deferred();
    const listenerSpy = vi.spyOn(window, 'addEventListener');
    let usingFakeTimers = false;
    try {
      serviceMocks.getPublicPortalBySlug
        .mockResolvedValueOnce({ ...portalResult, catalogRevision: 7 })
        .mockReturnValueOnce(pendingRevision.promise);
      serviceMocks.getPublicCatalog.mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 });
      renderPage();

      expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
      await waitFor(() => expect(listenerSpy).toHaveBeenCalledWith('focus', expect.any(Function)));
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      usingFakeTimers = true;
      fireEvent.focus(window);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(2);
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenLastCalledWith(
        'mi-negocio', { cache: false, reason: 'focus' }
      );

      const expectSilentCatalog = () => {
        expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('Actualizando…')).not.toBeInTheDocument();
        expect(screen.queryByText('Catálogo al día')).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
      };

      // Exercise the notification delay with the revision request still pending,
      // then again after the identical revision has been processed.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      expectSilentCatalog();

      await act(async () => {
        pendingRevision.resolve({ ...portalResult, catalogRevision: 7 });
        await pendingRevision.promise;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      expectSilentCatalog();
    } finally {
      try {
        if (usingFakeTimers) {
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      } finally {
        listenerSpy.mockRestore();
        cleanup();
      }
    }
  });

  it('keeps cached products visible offline and refreshes them after reconnecting', async () => {
    const pendingRefresh = deferred();
    serviceMocks.getPublicPortalBySlug.mockResolvedValue({
      ...portalResult,
      catalogRevision: 7,
      cachePolicy: { schemaVersion: 2, freshSeconds: 300, maxStaleSeconds: 86400 }
    });
    serviceMocks.getPublicCatalog
      .mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 })
      .mockReturnValueOnce(pendingRefresh.promise);

    const offlineListeners = new Set();
    const { addEventListener, removeEventListener } = window;
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      addEventListener.call(window, type, listener, options);
      if (type === 'offline') offlineListeners.add(listener);
    });
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
      removeEventListener.call(window, type, listener, options);
      if (type === 'offline') offlineListeners.delete(listener);
    });

    try {
      renderPage();
      expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
      // The cached heading can render before the connectivity effect subscribes.
      await waitFor(() => expect(offlineListeners.size).toBeGreaterThan(0));

      vi.useFakeTimers();
      fireEvent.offline(window);
      expect(screen.getByText(/Sin conexión/)).toBeInTheDocument();

      await act(async () => {
        fireEvent.online(window);
      });
      expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();

      // Keep the response pending and advance the clock past the loading notice delay.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      expect(screen.getByText(/Actualizando/)).toBeInTheDocument();

      await act(async () => {
        pendingRefresh.resolve({
          ...catalogResult,
          catalogRevision: 7,
          items: [makeProduct('reconnected', { name: 'Catálogo recuperado' })]
        });
        await pendingRefresh.promise;
      });

      expect(screen.getByRole('heading', { name: 'Catálogo recuperado' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Alitas BBQ' })).not.toBeInTheDocument();
      expect(screen.queryByText(/Sin conexión/)).not.toBeInTheDocument();
      expect(screen.getByText('Catálogo al día')).toBeInTheDocument();
      expect(serviceMocks.getPublicCatalog).toHaveBeenLastCalledWith(
        'mi-negocio',
        expect.objectContaining({ offset: 0, catalogRevision: 7, cacheStrategy: 'cache-first' })
      );
    } finally {
      try {
        if (vi.isFakeTimers()) {
          vi.clearAllTimers();
          vi.useRealTimers();
        }
        cleanup();
      } finally {
        removeSpy.mockRestore();
        addSpy.mockRestore();
      }
    }
  });

  it('deduplicates a persisted pageshow followed immediately by focus', async () => {
    let windowListenerSpy;
    let usingFakeTimers = false;
    try {
      windowListenerSpy = vi.spyOn(window, 'addEventListener');
      serviceMocks.getPublicPortalBySlug.mockResolvedValue({
        ...portalResult,
        catalogRevision: 7
      });
      const pendingCatalog = deferred();
      serviceMocks.getPublicCatalog
        .mockResolvedValueOnce({ ...catalogResult, catalogRevision: 7 })
        .mockReturnValueOnce(pendingCatalog.promise);
      renderPage();
      await screen.findByRole('heading', { name: 'Alitas BBQ' });

      await waitFor(() => {
        expect(windowListenerSpy).toHaveBeenCalledWith('focus', expect.any(Function));
        expect(windowListenerSpy).toHaveBeenCalledWith('pageshow', expect.any(Function));
      });

      vi.useFakeTimers();
      usingFakeTimers = true;
      const restore = new Event('pageshow');
      Object.defineProperty(restore, 'persisted', { value: true });
      fireEvent(window, restore);
      fireEvent.focus(window);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(2);
      expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(2);
      expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(2);
      await act(async () => {
        pendingCatalog.resolve({ ...catalogResult, catalogRevision: 7 });
        await pendingCatalog.promise;
      });
    } finally {
      try {
        if (usingFakeTimers) {
          try {
            vi.clearAllTimers();
          } finally {
            vi.useRealTimers();
          }
        }
      } finally {
        windowListenerSpy?.mockRestore();
        cleanup();
      }
    }
  });

  it('shows not found without exposing hidden portal states', async () => {
    serviceMocks.getPublicPortalBySlug.mockRejectedValue(
      new EcommercePublicError('ECOMMERCE_PORTAL_NOT_FOUND', 'Esta tienda no está disponible.', null,
        { pausedContact: { whatsappPhone: '529610000000' } })
    );
    renderPage();

    expect(await screen.findByRole('heading', { name: 'No encontramos esta tienda' })).toBeInTheDocument();
    expect(screen.getByText(/Verifica que la dirección sea correcta/)).toBeInTheDocument();
    expect(screen.queryByText(/WhatsApp|draft|deleted/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).not.toHaveBeenCalled();
  });

  it('keeps a paused portal out of catalog loading', async () => {
    serviceMocks.getPublicPortalBySlug.mockRejectedValue(
      new EcommercePublicError('ECOMMERCE_PORTAL_PAUSED', 'Esta tienda no está disponible.')
    );
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Esta tienda está pausada temporalmente' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeInTheDocument();
    expect(screen.queryByText(/WhatsApp/)).not.toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).not.toHaveBeenCalled();
  });

  it.each([
    ['focus', 'ECOMMERCE_PORTAL_PAUSED', 'Esta tienda está pausada temporalmente', true],
    ['focus', 'ECOMMERCE_PORTAL_NOT_FOUND', 'No encontramos esta tienda', false],
    ['pageshow', 'ECOMMERCE_PORTAL_PAUSED', 'Esta tienda está pausada temporalmente', true],
    ['pageshow', 'ECOMMERCE_PORTAL_NOT_FOUND', 'No encontramos esta tienda', false],
  ])('replaces cached published content with authoritative %s status %s', async (
    refreshMode, code, title, paused
  ) => {
    serviceMocks.getPublicPortalBySlug
      .mockResolvedValueOnce({
        ...portalResult,
        source: 'cache',
        offline: true,
        catalogRevision: 7,
        cachePolicy: { schemaVersion: 2, freshSeconds: 300, maxStaleSeconds: 86400 },
      })
      .mockRejectedValueOnce(new EcommercePublicError(
        code,
        'Esta tienda no está disponible.',
        null,
        paused ? { pausedContact: { whatsappPhone: '529610000000' } } : {}
      ));
    serviceMocks.getPublicCatalog.mockResolvedValueOnce({
      ...catalogResult,
      source: 'cache',
      offline: true,
      catalogRevision: 7,
    });

    const listenerSpy = vi.spyOn(window, 'addEventListener');
    try {
      renderPage();
      expect(await screen.findByRole('heading', { name: 'Alitas BBQ' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Mi negocio' })).toBeInTheDocument();
      await waitFor(() => {
        expect(listenerSpy).toHaveBeenCalledWith(refreshMode, expect.any(Function));
      }, { timeout: 1000 });
    } finally {
      listenerSpy.mockRestore();
    }

    act(() => {
      if (refreshMode === 'focus') {
        window.dispatchEvent(new Event('focus'));
      } else {
        const pageShow = new Event('pageshow');
        Object.defineProperty(pageShow, 'persisted', { value: true });
        fireEvent(window, pageShow);
      }
    });

    await waitFor(() => {
      expect(serviceMocks.getPublicPortalBySlug).toHaveBeenCalledTimes(2);
    }, { timeout: 3000 });
    expect(await screen.findByRole('heading', { name: title }, { timeout: 1000 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Mi negocio' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Alitas BBQ' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agregar Alitas BBQ' })).not.toBeInTheDocument();
    expect(serviceMocks.getPublicCatalog).toHaveBeenCalledTimes(1);
    if (paused) {
      expect(screen.getByRole('link', { name: 'Contactar por WhatsApp' }))
        .toHaveAttribute('href', 'https://wa.me/529610000000');
    } else {
      expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();
    }
  });

  it('clears a paused WhatsApp contact when navigating to hidden and published slugs', async () => {
    serviceMocks.getPublicPortalBySlug.mockImplementation((slug) => {
      if (slug === 'tienda-pausada') {
        return Promise.reject(new EcommercePublicError(
          'ECOMMERCE_PORTAL_PAUSED',
          'Esta tienda no está disponible.',
          null,
          { pausedContact: { whatsappPhone: '529610000000' } }
        ));
      }
      if (slug === 'tienda-oculta') {
        return Promise.reject(new EcommercePublicError(
          'ECOMMERCE_PORTAL_NOT_FOUND',
          'Esta tienda no está disponible.',
          null,
          { pausedContact: { whatsappPhone: '529610000000' } }
        ));
      }
      return Promise.resolve({
        ...portalResult,
        portal: { ...portalResult.portal, slug, name: 'Tienda publicada' },
      });
    });
    const router = createMemoryRouter([
      { path: '/tienda/:slug', element: <PublicStorePage /> },
    ], { initialEntries: ['/tienda/tienda-pausada'] });
    render(<RouterProvider router={router} />);

    expect(await screen.findByRole('link', { name: 'Contactar por WhatsApp' }))
      .toHaveAttribute('href', 'https://wa.me/529610000000');
    await act(async () => router.navigate('/tienda/tienda-oculta'));
    expect(await screen.findByRole('heading', { name: 'No encontramos esta tienda' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();

    await act(async () => router.navigate('/tienda/tienda-publicada'));
    expect(await screen.findByRole('heading', { name: 'Tienda publicada' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();
  });

  it.each([
    ['/tienda/AB_bad', 'mayúsculas y guion bajo'],
    ['/tienda/ab', 'slug demasiado corto'],
    [`/tienda/${'a'.repeat(65)}`, 'slug demasiado largo'],
    ['/tienda/abc_', 'carácter inválido'],
  ])('rejects %s locally without an RPC (%s)', async (path) => {
    renderPage(path);
    expect(await screen.findByRole('heading', { name: 'Enlace de tienda no válido' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Contactar por WhatsApp' })).not.toBeInTheDocument();
    expect(serviceMocks.getPublicPortalBySlug).not.toHaveBeenCalled();
    expect(serviceMocks.getPublicCatalog).not.toHaveBeenCalled();
  });

  it('restores the previous document title on unmount', async () => {
    document.title = 'Lanzo POS';
    const view = renderPage();
    await waitFor(() => expect(document.title).toBe('Mi negocio | Tienda online'));
    view.unmount();
    expect(document.title).toBe('Lanzo POS');
  });

  it('keeps checkout creation outside the public page', () => {
    expect(PublicStorePage.toString()).not.toContain('ecommerce_create_order');
    expect(usePublicCart.toString()).not.toContain('ecommerce_create_order');
  });
});
