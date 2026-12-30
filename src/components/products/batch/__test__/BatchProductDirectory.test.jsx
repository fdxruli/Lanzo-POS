// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ queryPage: vi.fn() }));
vi.mock('../../../../services/products/batchProductDirectory', () => ({
  BATCH_DIRECTORY_PAGE_SIZE: 16,
  queryBatchProductDirectoryPage: mocks.queryPage
}));
vi.mock('../../../../services/Logger', () => ({ default: { error: vi.fn() } }));

import BatchProductDirectory from '../BatchProductDirectory';

afterEach(() => cleanup());
beforeEach(() => vi.clearAllMocks());

describe('BatchProductDirectory', () => {
  it('explains an empty local directory without claiming Cloud has no products', async () => {
    mocks.queryPage.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    render(<BatchProductDirectory onSelectProduct={vi.fn()} />);

    expect(screen.getByRole('status')).toHaveTextContent('Cargando productos');
    await screen.findByText('No hay productos con lotes en este dispositivo');
    expect(screen.getByText(/si falta información de Nube, verifica la sincronización/i)).toBeInTheDocument();
    expect(mocks.queryPage).toHaveBeenCalledOnce();
  });

  it('shows a query error separately from an empty result and allows retry', async () => {
    mocks.queryPage.mockRejectedValueOnce(new Error('local read failed'))
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false });
    render(<BatchProductDirectory onSelectProduct={vi.fn()} />);

    await screen.findByRole('alert');
    expect(screen.queryByText('No hay productos con lotes en este dispositivo')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await screen.findByText('No hay productos con lotes en este dispositivo');
    expect(mocks.queryPage).toHaveBeenCalledTimes(2);
  });

  it('loads the next stable cursor without issuing per-product batch reads', async () => {
    const firstPage = {
      items: [{ id: 'product-1', name: 'Producto 1' }],
      nextCursor: { id: 'product-1' },
      hasMore: true
    };
    mocks.queryPage.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({
      items: [{ id: 'product-2', name: 'Producto 2' }],
      nextCursor: null,
      hasMore: false
    });
    render(<BatchProductDirectory onSelectProduct={vi.fn()} />);
    await screen.findByText('Producto 1');

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Ver más productos' })));
    await screen.findByText('Producto 2');
    await waitFor(() => expect(mocks.queryPage).toHaveBeenCalledTimes(2));
    expect(mocks.queryPage).toHaveBeenLastCalledWith({ cursor: firstPage.nextCursor, pageSize: 16 });
  });
});
