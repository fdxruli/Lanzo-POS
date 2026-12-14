// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  observerCallback: null,
  observerOptions: null,
  disconnect: vi.fn(),
  observe: vi.fn(),
  loadNextPage: vi.fn(async () => true),
  loadBatchesForProduct: vi.fn(async () => []),
  addSmartItem: vi.fn(),
  showMessageModal: vi.fn(),
  saveScrollPosition: vi.fn()
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: (selector) => selector({ addSmartItem: mocks.addSmartItem })
}));
vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({ licenseDetails: null })
}));
vi.mock('../../../services/utils', () => ({ showMessageModal: mocks.showMessageModal }));
vi.mock('../../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => ({ hasVariants: false, hasModifiers: false, hasWholesale: false })
}));
vi.mock('../../../hooks/useInventoryMovement', () => ({
  useInventoryMovement: () => ({ loadBatchesForProduct: mocks.loadBatchesForProduct })
}));
vi.mock('../ProductCard', () => ({
  default: ({ product, onCardClick, showPharmacySummary, strictExpiryStatus }) => (
    <button type="button" data-testid="product-card" data-pharmacy-summary={String(showPharmacySummary)}
      data-strict-current={strictExpiryStatus?.availableCurrentStock ?? ''}
      data-strict-expired={strictExpiryStatus?.expiredAvailableStock ?? ''}
      data-strict-pending={String(Boolean(strictExpiryStatus?.verificationPending))}
      onClick={() => onCardClick(product)}>
      {product.name}
    </button>
  )
}));
vi.mock('../ProductModifiersModal', () => ({ default: () => null }));
vi.mock('../VariantSelectorModal', () => ({ default: () => null }));

import ProductMenu from '../ProductMenu';

const products = Array.from({ length: 5 }, (_, index) => ({
  id: `product-${index}`,
  name: `Product ${index}`,
  stock: 10
}));

const defaultProps = {
  products,
  categories: [],
  selectedCategoryId: null,
  onSelectCategory: vi.fn(),
  searchTerm: '',
  onSearchChange: vi.fn(),
  onOpenScanner: vi.fn(),
  showOutofStockCategory: false,
  showExpiredCategory: false,
  hasMore: true,
  isLoadingInitial: false,
  isLoadingNextPage: false,
  onLoadNextPage: mocks.loadNextPage,
  activeViewKey: 'normal:all',
  savedScrollPosition: 0,
  onScrollPositionChange: mocks.saveScrollPosition
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadNextPage.mockImplementation(async () => true);
  mocks.observerCallback = null;
  globalThis.IntersectionObserver = vi.fn(function IntersectionObserver(callback) {
    mocks.observerCallback = callback;
    mocks.observerOptions = arguments[1];
    this.observe = mocks.observe;
    this.disconnect = mocks.disconnect;
  });
  vi.stubGlobal('requestAnimationFrame', (callback) => {
    callback();
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  cleanup();
  delete globalThis.IntersectionObserver;
  vi.unstubAllGlobals();
});

describe('ProductMenu stable real pagination', () => {
  it('distinguishes a protected commercial order from a Cloud table review', () => {
    const view = render(<ProductMenu {...defaultProps} readOnly />);
    expect(screen.getByText(/Este pedido está protegido temporalmente/)).toBeInTheDocument();
    expect(screen.queryByText(/Esta mesa está en modo solo lectura/)).not.toBeInTheDocument();
    view.rerender(<ProductMenu {...defaultProps} readOnly remoteTableReview />);
    expect(screen.getByText(/Esta mesa está en modo solo lectura/)).toBeInTheDocument();
  });
  const getScrollContainer = (container) => container.querySelector('.pos-menu-scroll');

  const moveScroll = (scrollContainer, scrollTop) => {
    scrollContainer.scrollTop = scrollTop;
    fireEvent.scroll(scrollContainer);
  };

  const emitIntersection = async (isIntersecting) => {
    await act(async () => mocks.observerCallback([{ isIntersecting }]));
  };

  it('keeps pharmacy summaries visible before a search is active', () => {
    render(<ProductMenu {...defaultProps} pharmacySearchEnabled />);
    expect(screen.getByRole('searchbox', { name: /principio activo/i })).toHaveValue('');
    expect(screen.getAllByTestId('product-card')[0]).toHaveAttribute('data-pharmacy-summary', 'true');
  });

  it('renders category color indicators with a neutral fallback and accessible selection state', () => {
    const onSelectCategory = vi.fn();
    render(
      <ProductMenu
        {...defaultProps}
        categories={[
          { id: 'drinks', name: 'Bebidas', color: '#123abc' },
          { id: 'snacks', name: 'Botanas', color: 'not-a-color' },
          { id: 'misc', name: 'Sin color', color: null }
        ]}
        selectedCategoryId="drinks"
        onSelectCategory={onSelectCategory}
        showOutofStockCategory
        showExpiredCategory
      />
    );

    const drinks = screen.getByRole('button', { name: 'Bebidas' });
    const snacks = screen.getByRole('button', { name: 'Botanas' });
    const withoutColor = screen.getByRole('button', { name: 'Sin color' });
    const all = screen.getByRole('button', { name: 'Todos' });

    expect(drinks).toHaveAttribute('aria-pressed', 'true');
    expect(drinks.querySelector('.category-filter-btn__indicator').style.backgroundColor)
      .toBe('rgb(18, 58, 188)');
    expect(snacks.querySelector('.category-filter-btn__indicator').style.backgroundColor)
      .toBe('var(--text-light)');
    expect(withoutColor.querySelector('.category-filter-btn__indicator').style.backgroundColor)
      .toBe('var(--text-light)');
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(all.querySelector('.category-filter-btn__indicator')).toBeNull();
    expect(screen.getByRole('button', { name: 'Agotados' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Caducados' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(snacks);
    expect(onSelectCategory).toHaveBeenCalledWith('snacks');
  });

  it('distinguishes a failed product search from a successful search with no matches', () => {
    const props = { ...defaultProps, searchTerm: 'Pilas', products: [], hasMore: false };
    const { rerender } = render(<ProductMenu {...props} />);
    expect(screen.getByText('No hay coincidencias.')).toBeInTheDocument();

    rerender(<ProductMenu {...props} searchFailed />);
    expect(screen.getByRole('status')).toHaveTextContent('No se pudo completar la búsqueda.');
    expect(screen.queryByText('No hay coincidencias.')).not.toBeInTheDocument();
    expect(screen.queryByText('0 resultados')).not.toBeInTheDocument();
  });

  it('shows an informational inactive exact match without exposing a sale or reactivation action', () => {
    const props = { ...defaultProps, searchTerm: 'Venda QA', products: [], hasMore: false };
    const { rerender } = render(<ProductMenu {...props} inactiveExactMatch />);
    expect(screen.getByRole('status')).toHaveTextContent('Producto desactivado. No disponible para venta');
    expect(screen.queryByText('No hay coincidencias.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('product-card')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reactivar|agregar al carrito/i })).not.toBeInTheDocument();
    expect(mocks.addSmartItem).not.toHaveBeenCalled();

    rerender(<ProductMenu {...props} inactiveExactMatch searchFailed />);
    expect(screen.getByRole('status')).toHaveTextContent('No se pudo completar la búsqueda.');
    rerender(<ProductMenu {...props} />);
    expect(screen.getByText('No hay coincidencias.')).toBeInTheDocument();
    rerender(<ProductMenu {...props} products={products} inactiveExactMatch />);
    expect(screen.queryByText('Producto desactivado. No disponible para venta')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('product-card')).toHaveLength(products.length);
  });

  it('renders every accumulated page instead of slicing back to the page size', () => {
    const accumulated = Array.from({ length: 15 }, (_, index) => ({
      id: `accumulated-${index}`, name: `Accumulated ${index}`, stock: 10
    }));
    render(<ProductMenu {...defaultProps} products={accumulated} />);
    expect(screen.getAllByTestId('product-card')).toHaveLength(15);
  });

  it('does not preload on mount even when the sentinel is initially visible', async () => {
    const { rerender } = render(<ProductMenu {...defaultProps} />);

    await emitIntersection(true);
    await emitIntersection(true);
    rerender(<ProductMenu {...defaultProps} products={[...products]} />);
    await emitIntersection(true);

    expect(screen.getAllByTestId('product-card')).toHaveLength(5);
    expect(mocks.loadNextPage).not.toHaveBeenCalled();
  });

  it('accepts downward intent after an initially visible sentinel without chaining on completion', async () => {
    const { container, rerender } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);

    await emitIntersection(true);
    moveScroll(scroll, 20);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);

    const tenProducts = Array.from({ length: 10 }, (_, index) => ({
      id: `loaded-${index}`, name: `Loaded ${index}`, stock: 10
    }));
    rerender(<ProductMenu {...defaultProps} products={tenProducts} isLoadingNextPage />);
    rerender(<ProductMenu {...defaultProps} products={tenProducts} isLoadingNextPage={false} />);
    moveScroll(scroll, 40);
    await emitIntersection(true);

    expect(screen.getAllByTestId('product-card')).toHaveLength(10);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);
  });

  it('loads once after downward scroll, ignores repeated callbacks and rearms after exit', async () => {
    const { container } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);

    await emitIntersection(false);
    moveScroll(scroll, 20);
    await emitIntersection(true);
    await emitIntersection(true);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);

    await emitIntersection(false);
    moveScroll(scroll, 40);
    await emitIntersection(true);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(2);
  });

  it('does not load after unrelated renders, layout changes or cart mutations', async () => {
    const { container, rerender } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);
    await emitIntersection(true);

    rerender(<ProductMenu {...defaultProps} products={[...products]} />);
    fireEvent.click(screen.getAllByTestId('product-card')[0]);
    await emitIntersection(true);
    fireEvent(window, new Event('resize'));
    await emitIntersection(true);

    expect(mocks.addSmartItem).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('product-card')).toHaveLength(5);
    expect(scroll.scrollTop).toBe(0);
    expect(mocks.loadNextPage).not.toHaveBeenCalled();
  });

  it('ignores upward scroll and layout-sized scroll noise', async () => {
    const { container } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);

    await emitIntersection(false);
    moveScroll(scroll, 1);
    await emitIntersection(true);
    expect(mocks.loadNextPage).not.toHaveBeenCalled();

    await emitIntersection(false);
    moveScroll(scroll, 20);
    moveScroll(scroll, 10);
    await emitIntersection(true);
    expect(mocks.loadNextPage).not.toHaveBeenCalled();
  });

  it('loads exactly once per manual click and requires exit, downward scroll and re-entry', async () => {
    const { container } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);
    await emitIntersection(true);

    await act(async () => fireEvent.click(
      screen.getByRole('button', { name: 'Cargar más productos' })
    ));
    await emitIntersection(true);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);

    await emitIntersection(false);
    await emitIntersection(true);
    moveScroll(scroll, 20);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);

    await emitIntersection(false);
    moveScroll(scroll, 40);
    await emitIntersection(true);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(2);
  });

  it('rearms after a manual load that began while the sentinel was already outside', async () => {
    const { container } = render(<ProductMenu {...defaultProps} />);
    const scroll = getScrollContainer(container);
    await emitIntersection(false);

    await act(async () => fireEvent.click(
      screen.getByRole('button', { name: 'Cargar más productos' })
    ));
    moveScroll(scroll, 20);
    await emitIntersection(true);

    expect(mocks.loadNextPage).toHaveBeenCalledTimes(2);
  });

  it('uses the internal overflow container as the observer root', () => {
    const { container } = render(<ProductMenu {...defaultProps} />);
    expect(mocks.observerOptions.root).toBe(getScrollContainer(container));
    expect(mocks.observerOptions.rootMargin).toBe('300px 0px');
    expect(mocks.observerOptions.threshold).toBe(0.01);
  });

  it('coalesces a rapid double click before the first page resolves', async () => {
    let resolvePage;
    mocks.loadNextPage.mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve; }));
    render(<ProductMenu {...defaultProps} />);
    const button = screen.getByRole('button', { name: 'Cargar más productos' });

    fireEvent.click(button);
    fireEvent.click(button);
    expect(mocks.loadNextPage).toHaveBeenCalledTimes(1);
    await act(async () => resolvePage(true));
  });

  it('disables the button during loading and removes it at the end', () => {
    const { rerender } = render(<ProductMenu {...defaultProps} isLoadingNextPage />);
    expect(screen.getByRole('button', { name: 'Cargar más productos' })).toBeDisabled();
    expect(screen.getByText('Cargando más productos...')).toBeInTheDocument();

    rerender(<ProductMenu {...defaultProps} hasMore={false} isLoadingNextPage={false} />);
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
  });

  it('stores and restores scroll per view without a cart render changing it', () => {
    const { container, rerender } = render(
      <ProductMenu {...defaultProps} savedScrollPosition={120} />
    );
    const scroll = container.querySelector('.pos-menu-scroll');
    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 300 });

    rerender(<ProductMenu {...defaultProps} activeViewKey="normal:category:a" savedScrollPosition={400} />);
    expect(scroll.scrollTop).toBe(400);
    scroll.scrollTop = 455;
    fireEvent.scroll(scroll);
    expect(mocks.saveScrollPosition).toHaveBeenLastCalledWith(455);

    fireEvent.click(screen.getAllByTestId('product-card')[0]);
    expect(scroll.scrollTop).toBe(455);
  });

  it('disconnects the observer on unmount and does not page during search', () => {
    const { unmount } = render(<ProductMenu {...defaultProps} />);
    unmount();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);

    render(<ProductMenu {...defaultProps} searchTerm="sku-remote" />);
    expect(screen.queryByRole('button', { name: 'Cargar más productos' })).not.toBeInTheDocument();
  });

  it('retries a transient STRICT batch read on the next product selection without selling on the failed read', async () => {
    const strictProduct = {
      id: 'strict-shirt',
      name: 'Camisa casual',
      stock: 4,
      expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    };
    const validBatch = {
      id: 'shirt-lot-m',
      productId: strictProduct.id,
      stock: 4,
      committedStock: 0,
      isActive: true,
      expiryDate: '2030-01-01'
    };
    mocks.loadBatchesForProduct.mockResolvedValue([validBatch]);
    const { rerender } = render(<ProductMenu {...defaultProps} products={[]} />);
    rerender(<ProductMenu {...defaultProps} products={[strictProduct]} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    mocks.loadBatchesForProduct.mockReset()
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockResolvedValueOnce([validBatch]);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Camisa casual' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.addSmartItem).not.toHaveBeenCalled();
    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'No se pudo validar el lote vigente de este producto. Intenta de nuevo.',
      null,
      expect.objectContaining({ type: 'warning' })
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Camisa casual' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.loadBatchesForProduct).toHaveBeenCalledTimes(2);
    expect(mocks.addSmartItem).toHaveBeenCalledWith(expect.objectContaining({ id: strictProduct.id }));
  });

  it('mantiene seleccionable el producto con lotes vigentes y muestra por separado los vencidos', async () => {
    const strictProduct = {
      id: 'strict-mixed-lots', name: 'Medicamento con lote mixto', stock: 42,
      committedStock: 0, expirationMode: 'STRICT', batchManagement: { enabled: true }
    };
    const batches = [
      { id: 'expired', stock: 18, committedStock: 0, isActive: true, expiryDate: '2020-01-01' },
      { id: 'current-a', stock: 10, committedStock: 0, isActive: true, expiryDate: '2030-01-21' },
      { id: 'current-b', stock: 10, committedStock: 0, isActive: true, expiryDate: '2030-01-22' },
      { id: 'current-c', stock: 4, committedStock: 0, isActive: true, expiryDate: '2030-06-30' }
    ];
    mocks.loadBatchesForProduct.mockResolvedValue(batches);
    const { rerender } = render(<ProductMenu {...defaultProps} products={[]} />);
    rerender(<ProductMenu {...defaultProps} products={[strictProduct]} />);

    const card = await screen.findByRole('button', { name: 'Medicamento con lote mixto' });
    await waitFor(() => {
      expect(card).toHaveAttribute('data-strict-current', '24');
      expect(card).toHaveAttribute('data-strict-expired', '18');
      expect(card).toHaveAttribute('data-strict-pending', 'false');
    });
    await act(async () => {
      fireEvent.click(card);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.addSmartItem).toHaveBeenCalledWith(expect.objectContaining({ id: strictProduct.id }));
  });
});
