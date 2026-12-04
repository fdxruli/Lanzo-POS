// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const catalog = vi.hoisted(() => ({ rows: [], identity: 'tenant-a', refresh: vi.fn() }));
vi.mock('../../../../hooks/usePharmacyLaboratoryCatalog', () => ({
  default: () => ({ rows: catalog.rows, identity: catalog.identity, loading: false, error: false, refresh: catalog.refresh })
}));
vi.mock('../../../../services/pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: { update: vi.fn(), create: vi.fn() }
}));

import PharmacyLaboratorySelector from '../rubros/PharmacyLaboratorySelector';

const renderSelector = () => render(<PharmacyLaboratorySelector
  values={{ laboratoryId: '', laboratory: '' }} onFieldChange={vi.fn()}
/>);

describe('PharmacyLaboratorySelector sync state', () => {
  beforeEach(() => {
    catalog.rows = [];
    catalog.identity = 'tenant-a';
    catalog.refresh.mockReset();
  });
  afterEach(cleanup);

  it('shows pending, synchronized and conflict states and blocks only pending operations', () => {
    catalog.rows = [
      { id: 'pending', name: 'Laboratorio pendiente', isActive: true, syncStatus: 'pending', pendingOperationId: 'op-1' },
      { id: 'synced', name: 'Laboratorio sincronizado', isActive: true, syncStatus: 'synced' },
      { id: 'conflict', name: 'Laboratorio en conflicto', isActive: true, syncStatus: 'conflict', conflictReason: 'version' }
    ];
    renderSelector();

    expect(screen.getByText(/Laboratorio pendiente · Pendiente de sincronización/)).toBeInTheDocument();
    expect(screen.getByText(/Laboratorio sincronizado · Sincronizado/)).toBeInTheDocument();
    expect(screen.getByText(/Laboratorio en conflicto · Conflicto de sincronización/)).toBeInTheDocument();
    const pendingRow = screen.getByText(/Laboratorio pendiente ·/).parentElement;
    const syncedRow = screen.getByText(/Laboratorio sincronizado ·/).parentElement;
    const conflictRow = screen.getByText(/Laboratorio en conflicto ·/).parentElement;
    expect(within(pendingRow).getByRole('button', { name: 'Editar' })).toBeDisabled();
    expect(within(pendingRow).getByRole('button', { name: 'Desactivar' })).toBeDisabled();
    expect(within(syncedRow).getByRole('button', { name: 'Editar' })).toBeEnabled();
    expect(within(conflictRow).getByRole('button', { name: 'Editar' })).toBeEnabled();
  });

  it('clears an edit when tenant scope changes and reflects the new catalog rows', () => {
    catalog.rows = [{ id: 'lab-a', name: 'Lab A', isActive: true, syncStatus: 'synced' }];
    const view = renderSelector();
    const row = screen.getByText(/Lab A ·/).parentElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Editar' }));
    fireEvent.change(screen.getByLabelText('Editar nombre'), { target: { value: 'Cambio pendiente' } });
    expect(screen.getByLabelText('Editar nombre')).toHaveValue('Cambio pendiente');

    catalog.identity = 'tenant-b';
    catalog.rows = [{ id: 'lab-b', name: 'Lab B', isActive: true, syncStatus: 'synced' }];
    view.rerender(<PharmacyLaboratorySelector values={{ laboratoryId: '', laboratory: '' }} onFieldChange={vi.fn()} />);

    expect(screen.getByLabelText('Nuevo laboratorio')).toHaveValue('');
    expect(screen.getByText(/Lab B · Sincronizado/)).toBeInTheDocument();
    expect(screen.queryByText(/Lab A ·/)).not.toBeInTheDocument();
  });
});
