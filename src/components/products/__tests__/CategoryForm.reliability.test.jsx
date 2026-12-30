// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CategoryForm from '../CategoryForm';

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('CategoryForm reliable saving', () => {
  afterEach(() => cleanup());

  it('accepts a Free category object without a success flag and clears after confirmation', async () => {
    const onSave = vi.fn().mockResolvedValue({
      id: 'category-1',
      name: 'Bebidas',
      color: '#12ab34',
      sortOrder: 4
    });
    const onSaveSuccess = vi.fn();

    render(<CategoryForm onSave={onSave} onSaveSuccess={onSaveSuccess} />);
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas' } });
    fireEvent.change(screen.getByLabelText('Color de la categoria'), { target: { value: '#12ab34' } });
    fireEvent.change(screen.getByLabelText('Orden de visualizacion'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));

    await waitFor(() => expect(onSaveSuccess).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      id: '',
      name: 'Bebidas',
      color: '#12ab34',
      sortOrder: 4
    }));
    await waitFor(() => expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue(''));
    expect(screen.getByRole('status')).toHaveTextContent('Categoría guardada');
  });

  it.each(['1.5', '-0.5'])('does not submit a sort order rejected by native number validation: %s', (value) => {
    const onSave = vi.fn();
    render(<CategoryForm onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas' } });
    const sortOrder = screen.getByLabelText('Orden de visualizacion');
    fireEvent.change(sortOrder, { target: { value } });

    expect(sortOrder).toHaveAttribute('step', '1');
    fireEvent.submit(sortOrder.closest('form'));

    expect(onSave).not.toHaveBeenCalled();
  });

  it('continues to accept negative whole-number order and normalizes a blank value to zero', async () => {
    const onSave = vi.fn().mockResolvedValue({ id: 'category-1', name: 'Bebidas' });
    render(<CategoryForm onSave={onSave} />);
    const name = screen.getByLabelText('Nombre de la categoria');
    const sortOrder = screen.getByLabelText('Orden de visualizacion');

    fireEvent.change(name, { target: { value: 'Bebidas' } });
    fireEvent.change(sortOrder, { target: { value: '-3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenNthCalledWith(1, expect.objectContaining({ sortOrder: -3 }));

    fireEvent.change(name, { target: { value: 'Aguas' } });
    fireEvent.change(sortOrder, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenNthCalledWith(2, expect.objectContaining({ sortOrder: 0 }));
  });

  it('keeps edit values and the original ID after an error, then allows a retry', async () => {
    const onSave = vi.fn()
      .mockRejectedValueOnce(new Error('Ya existe una categoria activa con este nombre.'))
      .mockResolvedValueOnce({ id: 'category-7', name: 'Jugos', color: '#123abc', sortOrder: 6 });
    const onSaveSuccess = vi.fn();

    render(<CategoryForm
      initialData={{ id: 'category-7', name: 'Bebidas', color: '#123abc', sortOrder: 6, serverVersion: 3 }}
      onSave={onSave}
      onSaveSuccess={onSaveSuccess}
    />);
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Duplicada' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Ya existe una categoria activa');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Duplicada');
    expect(screen.getByLabelText('Color de la categoria')).toHaveValue('#123abc');
    expect(screen.getByLabelText('Orden de visualizacion')).toHaveValue(6);
    expect(onSaveSuccess).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Jugos' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    await waitFor(() => expect(onSaveSuccess).toHaveBeenCalledOnce());

    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'category-7',
      serverVersion: 3,
      name: 'Jugos',
      color: '#123abc',
      sortOrder: 6
    }));
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('');
  });

  it('locks the stale edit after VERSION_CONFLICT and preserves its values for reopen', async () => {
    const onSave = vi.fn().mockResolvedValue({
      success: false,
      code: 'VERSION_CONFLICT',
      message: 'La categoría cambió en otro dispositivo. Cancela esta edición y vuelve a abrirla para revisar los cambios actuales.'
    });
    const onSaveSuccess = vi.fn();

    render(<CategoryForm
      initialData={{ id: 'category-9', name: 'Bebidas', color: '#3b82f6', sortOrder: 2, serverVersion: 7 }}
      onSave={onSave}
      onSaveSuccess={onSaveSuccess}
    />);
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Fríos' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('vuelve a abrirla para revisar los cambios actuales');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Fríos');
    expect(screen.getByLabelText('Color de la categoria')).toHaveValue('#3b82f6');
    expect(screen.getByLabelText('Orden de visualizacion')).toHaveValue(2);
    expect(screen.getByRole('button', { name: 'Actualizar' })).toBeDisabled();
    expect(screen.getByLabelText('Nombre de la categoria')).toBeDisabled();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'category-9', serverVersion: 7, name: 'Fríos' }));
    expect(onSaveSuccess).not.toHaveBeenCalled();

    fireEvent.submit(screen.getByLabelText('Nombre de la categoria').closest('form'));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  it('blocks simultaneous submissions and labels an offline save as pending', async () => {
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    const onSaveSuccess = vi.fn();

    render(<CategoryForm onSave={onSave} onSaveSuccess={onSaveSuccess} />);
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'QA Bebidas' } });
    const form = screen.getByLabelText('Nombre de la categoria').closest('form');
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(onSave).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled();
    expect(screen.getByLabelText('Nombre de la categoria')).toBeDisabled();

    save.resolve({ id: 'category-10', name: 'QA Bebidas', success: true, pending: true });
    await waitFor(() => expect(onSaveSuccess).toHaveBeenCalledOnce());
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('');
    expect(screen.getByRole('status')).toHaveTextContent('Guardada en este dispositivo');
    expect(screen.getByRole('status')).toHaveTextContent('La sincronización está pendiente');
  });

  it('ignores a late response after the editor switches to another category', async () => {
    const pendingSave = deferred();
    const onSave = vi.fn(() => pendingSave.promise);
    const onSaveSuccess = vi.fn();
    const first = { id: 'category-a', name: 'A', color: '#112233', sortOrder: 1, serverVersion: 3 };
    const second = { id: 'category-b', name: 'B', color: '#445566', sortOrder: 2, serverVersion: 7 };
    const view = render(<CategoryForm initialData={first} onSave={onSave} onSaveSuccess={onSaveSuccess} />);

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'A editada' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    view.rerender(<CategoryForm initialData={second} onSave={onSave} onSaveSuccess={onSaveSuccess} />);
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('B');

    pendingSave.resolve({ ...first, name: 'A editada' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actualizar' })).toBeEnabled());

    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('B');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  it('keeps persistence success when an optional success callback fails', async () => {
    const onSave = vi.fn().mockResolvedValue({ id: 'category-c', name: 'C' });
    const onSaveSuccess = vi.fn(() => { throw new Error('Selection callback failed'); });
    render(<CategoryForm onSave={onSave} onSaveSuccess={onSaveSuccess} />);

    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'C' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Categoría guardada');
    expect(screen.getByRole('status')).toHaveTextContent('No se pudo completar la selección automática');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledOnce();
  });
});
