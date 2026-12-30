// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BatchTable from '../BatchTable';

const baseProps = {
  features: { hasVariants: false, hasLots: true },
  productBatches: [{ id: 'batch-1', isActive: true, stock: 2, cost: 3 }],
  totalStock: 112,
  inventoryValue: 336,
  isLoadingBatches: false,
  isLoadingInitial: false,
  isLoadingNextPage: false,
  isRefreshing: false,
  loadedCount: 50,
  totalCount: 112,
  hasMore: true,
  onRefresh: vi.fn(),
  onLoadMore: vi.fn(),
  onOpenNew: vi.fn(),
  onEditBatch: vi.fn(),
  onDeleteBatch: vi.fn()
};

describe('BatchTable pagination', () => {
  afterEach(() => cleanup());

  it('muestra conteo inequívoco y un control accesible de carga acumulativa', () => {
    const onLoadMore = vi.fn();
    render(<BatchTable {...baseProps} onLoadMore={onLoadMore} />);

    expect(screen.getByText('50 de 112')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Cargar más lotes' });
    fireEvent.click(button);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('deshabilita el control y muestra progreso durante la siguiente página', () => {
    render(<BatchTable
      {...baseProps}
      isLoadingBatches
      isLoadingNextPage
    />);

    const button = screen.getByRole('button', { name: 'Cargando lotes...' });
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
  });

  it('oculta cargar más al terminar', () => {
    render(<BatchTable {...baseProps} hasMore={false} loadedCount={112} />);
    expect(screen.queryByRole('button', { name: 'Cargar más lotes' })).toBeNull();
  });

  it('bloquea acciones para estados archivados legacy aunque isArchived falte', () => {
    render(<BatchTable
      {...baseProps}
      productBatches={[{
        id: 'legacy-archived',
        isActive: true,
        status: 'removed',
        stock: 0
      }]}
      loadedCount={1}
      totalCount={1}
      hasMore={false}
    />);

    expect(screen.getByTitle('No se puede editar un lote archivado').disabled).toBe(true);
    expect(screen.getByTitle('Este lote ya está archivado').disabled).toBe(true);
  });

  it('omits summary zeros and new-record actions when the initial read failed', () => {
    render(<BatchTable
      {...baseProps}
      productBatches={[]}
      hasBatchSummary={false}
      batchLoadError="initial"
    />);

    expect(screen.queryByLabelText('Resumen de existencias registradas en lotes')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('No se pudo consultar el historial');
    expect(screen.getByRole('button', { name: 'Nuevo ingreso' })).toBeDisabled();
  });

  it('keeps the last snapshot visible and blocks a new entry after a failed refresh', () => {
    render(<BatchTable {...baseProps} batchLoadError="refresh" />);

    expect(screen.getAllByText('2')).toHaveLength(2);
    expect(screen.getByRole('alert')).toHaveTextContent('Se conserva la última consulta disponible');
    expect(screen.getByRole('button', { name: 'Nuevo ingreso' })).toBeDisabled();
  });

  it('blocks writes on an obsolete snapshot while keeping refresh available and restores active actions after refresh', () => {
    const { rerender } = render(<BatchTable {...baseProps} isBatchSnapshotStale />);

    expect(screen.getByRole('button', { name: 'Actualizar lotes' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Nuevo ingreso' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Editar/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Archivar/ })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(/se habilitarán después de una consulta exitosa/i);

    rerender(<BatchTable {...baseProps} isBatchSnapshotStale={false} />);
    expect(screen.getByRole('button', { name: 'Nuevo ingreso' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Editar/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Archivar/ })).toBeEnabled();
  });
});
