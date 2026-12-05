// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { laboratoryRepository } from '../../../../services/pharmacy/laboratoryRepository';

const catalog = vi.hoisted(() => ({ rows: [], identity: 'tenant-a', refresh: vi.fn() }));
vi.mock('../../../../services/pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: { update: vi.fn(), create: vi.fn() }
}));

import PharmacyLaboratorySelector from '../rubros/PharmacyLaboratorySelector';
import PharmacyLaboratoryManagerModal from '../rubros/PharmacyLaboratoryManagerModal';

const renderSelector = () => render(<PharmacyLaboratorySelector
  values={{ laboratoryId: '', laboratory: '' }} onFieldChange={vi.fn()}
  rows={catalog.rows} identity={catalog.identity} loading={false} catalogError={false} refresh={catalog.refresh}
/>);
const openManager = () => fireEvent.click(screen.getByRole('button', { name: 'Administrar' }));
const startNewLaboratory = () => fireEvent.click(screen.getByRole('button', { name: 'Nuevo laboratorio' }));

describe('PharmacyLaboratorySelector sync state', () => {
  beforeEach(() => {
    catalog.rows = [];
    catalog.identity = 'tenant-a';
    catalog.refresh.mockReset();
    laboratoryRepository.create.mockReset();
    laboratoryRepository.update.mockReset();
  });
  afterEach(cleanup);

  it('shows pending, synchronized and conflict states and blocks only pending operations', () => {
    catalog.rows = [
      { id: 'pending', name: 'Laboratorio pendiente', isActive: true, syncStatus: 'pending', pendingOperationId: 'op-1' },
      { id: 'synced', name: 'Laboratorio sincronizado', isActive: true, syncStatus: 'synced' },
      { id: 'conflict', name: 'Laboratorio en conflicto', isActive: true, syncStatus: 'conflict', conflictReason: 'version' }
    ];
    renderSelector();
    openManager();

    expect(screen.getByText('Activo · Pendiente de sincronización')).toBeInTheDocument();
    expect(screen.getByText('Activo · Sincronizado')).toBeInTheDocument();
    expect(screen.getByText('Activo · Conflicto de sincronización')).toBeInTheDocument();
    const dialog = within(screen.getByRole('dialog'));
    const pendingRow = dialog.getByText('Laboratorio pendiente').closest('li');
    const syncedRow = dialog.getByText('Laboratorio sincronizado').closest('li');
    const conflictRow = dialog.getByText('Laboratorio en conflicto').closest('li');
    expect(within(pendingRow).getByRole('button', { name: 'Editar' })).toBeDisabled();
    expect(within(pendingRow).getByRole('button', { name: 'Desactivar' })).toBeDisabled();
    expect(within(syncedRow).getByRole('button', { name: 'Editar' })).toBeEnabled();
    expect(within(conflictRow).getByRole('button', { name: 'Editar' })).toBeEnabled();
  });

  it('keeps one selector on the form and opens the manager editor only on request', () => {
    catalog.rows = [{ id: 'lab-a', name: 'Lab A', isActive: true, syncStatus: 'synced' }];
    renderSelector();
    expect(screen.getByLabelText('Laboratorio').tagName).toBe('SELECT');
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Administrar' })).toBeInTheDocument();
    openManager();
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('searchbox', { name: 'Buscar en el catálogo' })).toBeInTheDocument();
    expect(dialog.getByLabelText('Nombre del laboratorio').closest('[hidden]')).not.toBeNull();
    startNewLaboratory();
    expect(dialog.getByLabelText('Nombre del laboratorio')).toBeInTheDocument();
    expect(dialog.getByText('Lab A')).toBeInTheDocument();
  });

  it('closes and clears the manager when the tenant scope changes', async () => {
    catalog.rows = [{ id: 'lab-a', name: 'Lab A', isActive: true, syncStatus: 'synced' }];
    const view = renderSelector();
    openManager();
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(within(dialog.getByText('Lab A').closest('li')).getByRole('button', { name: 'Editar' }));
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Cambio pendiente' } });
    expect(screen.getByLabelText('Nombre del laboratorio')).toHaveValue('Cambio pendiente');

    catalog.identity = 'tenant-b';
    catalog.rows = [{ id: 'lab-b', name: 'Lab B', isActive: true, syncStatus: 'synced' }];
    view.rerender(<PharmacyLaboratorySelector values={{ laboratoryId: '', laboratory: '' }} onFieldChange={vi.fn()}
      rows={catalog.rows} identity={catalog.identity} loading={false} catalogError={false} refresh={catalog.refresh} />);

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Administrar laboratorios/i })).not.toBeInTheDocument());
    expect(screen.queryByLabelText('Nombre del laboratorio')).not.toBeInTheDocument();
    openManager();
    expect(within(screen.getByRole('dialog')).getByText('Lab B')).toBeInTheDocument();
    startNewLaboratory();
    expect(within(screen.getByRole('dialog')).queryByText('Lab A')).not.toBeInTheDocument();
  });

  it('discards an in-flight lab save on tenant change and clears the hidden manager busy state', async () => {
    let resolveCreate;
    laboratoryRepository.create.mockReturnValueOnce(new Promise((resolve) => { resolveCreate = resolve; }));
    const onFieldChange = vi.fn();
    const view = render(<PharmacyLaboratorySelector
      values={{ laboratoryId: '', laboratory: '' }} onFieldChange={onFieldChange}
      rows={catalog.rows} identity={catalog.identity} loading={false} catalogError={false} refresh={catalog.refresh}
    />);
    openManager();
    startNewLaboratory();
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio Tenant A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y seleccionar' }));
    expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled();

    catalog.identity = 'tenant-b';
    catalog.rows = [{ id: 'lab-b', name: 'Lab B', isActive: true, syncStatus: 'synced' }];
    view.rerender(<PharmacyLaboratorySelector
      values={{ laboratoryId: '', laboratory: '' }} onFieldChange={onFieldChange}
      rows={catalog.rows} identity={catalog.identity} loading={false} catalogError={false} refresh={catalog.refresh}
    />);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Administrar laboratorios/i })).not.toBeInTheDocument());

    await act(async () => {
      resolveCreate({ id: 'lab-a', name: 'Laboratorio Tenant A', isActive: true });
    });
    expect(onFieldChange).not.toHaveBeenCalled();
    openManager();
    startNewLaboratory();
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio Tenant B' } });
    expect(screen.getByRole('button', { name: 'Crear y seleccionar' })).toBeEnabled();
    expect(within(screen.getByRole('dialog')).getByText('Lab B')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).queryByText('Laboratorio Tenant A')).not.toBeInTheDocument();
  });

  it.each([true, false])('keeps editing open when a rename conflicts with another %s laboratory', async (duplicateIsActive) => {
    catalog.rows = [
      { id: 'selected-lab', name: 'Laboratorio actual', nameKey: 'laboratorio actual', isActive: true, syncStatus: 'synced' },
      { id: 'duplicate-lab', name: 'Laboratorio destino', nameKey: 'laboratorio destino', isActive: duplicateIsActive, syncStatus: 'synced' }
    ];
    const onFieldChange = vi.fn();
    render(<PharmacyLaboratorySelector
      values={{ laboratoryId: 'selected-lab', laboratory: 'Laboratorio actual' }}
      onFieldChange={onFieldChange} rows={catalog.rows} identity={catalog.identity}
      contextKey="form-a" loading={false} catalogError={false} refresh={catalog.refresh}
    />);
    openManager();
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(within(dialog.getByText('Laboratorio actual').closest('li')).getByRole('button', { name: 'Editar' }));
    const name = screen.getByLabelText('Nombre del laboratorio');
    fireEvent.change(name, { target: { value: 'Laboratorio destino' } });
    fireEvent.keyDown(name, { key: 'Enter' });

    expect(screen.getByRole('alert')).toHaveTextContent('Ya existe otro laboratorio con este nombre.');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(name).toHaveValue('Laboratorio destino');
    expect(laboratoryRepository.update).not.toHaveBeenCalled();
    expect(laboratoryRepository.create).not.toHaveBeenCalled();
    expect(onFieldChange).not.toHaveBeenCalled();
  });

  it('discards an in-flight rename callback when the form context changes', async () => {
    let resolveUpdate;
    laboratoryRepository.update.mockReturnValueOnce(new Promise((resolve) => {
      resolveUpdate = resolve;
    }));
    const oldFormSelect = vi.fn();
    const newFormSelect = vi.fn();
    const props = {
      show: true,
      identity: 'tenant-a',
      contextKey: 'form-a',
      rows: [{ id: 'selected-lab', name: 'Laboratorio actual', isActive: true, syncStatus: 'synced' }],
      selectedId: 'selected-lab',
      onSelect: oldFormSelect,
      onClose: vi.fn()
    };
    const view = render(<PharmacyLaboratoryManagerModal {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Editar' }));
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio renombrado' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled());

    view.rerender(<PharmacyLaboratoryManagerModal {...props} contextKey="form-b" onSelect={newFormSelect} />);
    await act(async () => {
      resolveUpdate({ id: 'selected-lab', name: 'Laboratorio renombrado', isActive: true });
    });

    expect(oldFormSelect).not.toHaveBeenCalled();
    expect(newFormSelect).not.toHaveBeenCalled();
  });

  it('closes a busy manager through Escape, restores focus and scroll, and ignores the late result', async () => {
    let resolveCreate;
    laboratoryRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const onFieldChange = vi.fn();
    document.body.style.overflow = 'scroll';
    render(<PharmacyLaboratorySelector
      values={{ laboratoryId: '', laboratory: '' }}
      onFieldChange={onFieldChange} rows={[]} identity={catalog.identity}
      contextKey="form-a" loading={false} catalogError={false} refresh={catalog.refresh}
    />);
    const manage = screen.getByRole('button', { name: 'Administrar' });
    manage.focus();
    openManager();
    startNewLaboratory();
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio pendiente' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y seleccionar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled());
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.body.style.overflow).toBe('scroll');
    expect(manage).toHaveFocus();

    await act(async () => {
      resolveCreate({ id: 'late-lab', name: 'Laboratorio pendiente', isActive: true });
    });
    expect(onFieldChange).not.toHaveBeenCalled();
  });

  it('closes a busy manager when browser Back consumes its history layer', async () => {
    let resolveCreate;
    laboratoryRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const onFieldChange = vi.fn();
    document.body.style.overflow = 'auto';
    render(<PharmacyLaboratorySelector
      values={{ laboratoryId: '', laboratory: '' }}
      onFieldChange={onFieldChange} rows={[]} identity={catalog.identity}
      contextKey="form-a" loading={false} catalogError={false} refresh={catalog.refresh}
    />);
    openManager();
    startNewLaboratory();
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio pendiente' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y seleccionar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled());

    window.history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.body.style.overflow).toBe('auto');
    await act(async () => {
      resolveCreate({ id: 'back-lab', name: 'Laboratorio pendiente', isActive: true });
    });
    expect(onFieldChange).not.toHaveBeenCalled();
  });

  it('opens and creates a laboratory from Enter without saving the product form', async () => {
    const user = userEvent.setup();
    const onFieldChange = vi.fn();
    laboratoryRepository.create.mockResolvedValueOnce({
      id: 'keyboard-lab',
      name: 'Laboratorio de teclado',
      nameKey: 'laboratorio de teclado',
      isActive: true
    });
    render(<PharmacyLaboratorySelector
      values={{ laboratoryId: '', laboratory: '' }} onFieldChange={onFieldChange}
      rows={[]} identity={catalog.identity} contextKey="form-a" loading={false} catalogError={false}
      refresh={catalog.refresh}
    />);
    const manage = screen.getByRole('button', { name: 'Administrar' });
    manage.focus();
    await user.keyboard('{Enter}');
    startNewLaboratory();
    const name = screen.getByLabelText('Nombre del laboratorio');
    fireEvent.change(name, { target: { value: 'Laboratorio de teclado' } });
    name.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(laboratoryRepository.create).toHaveBeenCalledWith('Laboratorio de teclado'));
    expect(onFieldChange).toHaveBeenCalledWith('laboratoryId', 'keyboard-lab');
    expect(onFieldChange).toHaveBeenCalledWith('laboratory', 'Laboratorio de teclado');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
