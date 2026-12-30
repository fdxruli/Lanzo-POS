// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import BatchTable from '../BatchTable';

const baseProps = {
  features: { hasVariants: false, hasLots: true },
  productBatches: [],
  totalStock: 0,
  totalAvailableStock: 0,
  totalCommittedStock: 0,
  totalRecordedPhysicalStock: 0,
  inventoryValue: 0,
  hasBatchSummary: true,
  batchLoadError: null,
  isBatchSnapshotStale: false,
  isLoadingBatches: false,
  isLoadingInitial: false,
  isLoadingNextPage: false,
  isRefreshing: false,
  loadedCount: 0,
  totalCount: 0,
  activeCount: 0,
  archivedCount: 0,
  pendingVerificationRecords: 0,
  hasMore: false
};

describe('BatchTable inventory scope', () => {
  afterEach(() => cleanup());

  it('does not label a non-lot product as exhausted when no lot records exist', () => {
    render(<BatchTable {...baseProps} product={{
      id: 'non-lot-product', stock: 1, batchManagement: { enabled: false }
    }} />);

    expect(screen.queryByLabelText('Resumen de existencias registradas en lotes')).not.toBeInTheDocument();
    expect(screen.getByText(/no requiere control de lotes.*no tiene lotes registrados/i)).toBeInTheDocument();
    expect(screen.queryByText(/Agotado/i)).not.toBeInTheDocument();
  });

  it('shows a verification state for a batch-managed product with no registered lots', () => {
    render(<BatchTable {...baseProps} product={{
      id: 'required-lots-product', stock: 1, batchManagement: { enabled: true }
    }} />);

    expect(screen.queryByLabelText('Resumen de existencias registradas en lotes')).not.toBeInTheDocument();
    expect(screen.getByText(/control por lotes está habilitado.*no hay lotes registrados/i)).toBeInTheDocument();
    expect(screen.queryByText(/^0 pza$/)).not.toBeInTheDocument();
  });

  it('scopes totals to lot records and discloses pending projection and unexplained differences', () => {
    render(<BatchTable
      {...baseProps}
      product={{ id: 'lot-product', stock: 4, batchManagement: { enabled: true } }}
      productBatches={[{ id: 'lot-a', isActive: true, stock: 2, cost: 3 }]}
      totalStock={2}
      totalAvailableStock={2}
      totalRecordedPhysicalStock={2}
      inventoryValue={6}
      loadedCount={1}
      totalCount={1}
      activeCount={1}
      pendingVerificationRecords={1}
    />);

    expect(screen.getByLabelText('Resumen de existencias registradas en lotes')).toBeInTheDocument();
    expect(screen.getByText('Existencias físicas en lotes activos')).toBeInTheDocument();
    expect(screen.getByText(/sincronización o conciliación pendiente/i)).toBeInTheDocument();
    expect(screen.getByText(/no coincide.*existencias físicas de lotes activos/i)).toBeInTheDocument();
  });
});
