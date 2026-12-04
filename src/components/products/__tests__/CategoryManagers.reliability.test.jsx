// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CategoryManager from '../CategoryManager';
import CategoryManagerModal from '../CategoryManagerModal';

const context = vi.hoisted(() => ({ licenseDetails: null }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: (selector) => selector(context) }));

const repository = vi.hoisted(() => ({ getCategoryProductCounts: vi.fn() }));

vi.mock('../../../services/products/productRepository', () => ({ productRepository: repository }));

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

const category = { id: 'category-1', name: 'Bebidas', color: '#123abc', sortOrder: 3, serverVersion: 4 };
const saveConfirmations = ['section', 'modal'].flatMap((kind) => [
  { kind, saveStatus: 'local', title: 'Guardada localmente' },
  { kind, saveStatus: 'confirmed', title: 'Guardada y confirmada en la nube' },
  { kind, saveStatus: 'pending', pending: true, title: 'Guardada en este dispositivo', message: 'La sincronización está pendiente.' }
]);

const createManager = (kind, onSave, onRefresh, categories = [category], onDelete = vi.fn(), countContextKey = '') => {
  if (kind === 'section') {
    return <CategoryManager
      categories={categories}
      onSave={onSave}
      onRefresh={onRefresh}
      countContextKey={countContextKey}
      onDelete={onDelete}
    />;
  }

  return (
    <MemoryRouter>
      <CategoryManagerModal
        show
        onClose={vi.fn()}
        categories={categories}
        onSave={onSave}
        onRefresh={onRefresh}
        countContextKey={countContextKey}
        onDelete={onDelete}
      />
    </MemoryRouter>
  );
};

const renderManager = (kind, onSave, onRefresh, categories, onDelete) => render(createManager(kind, onSave, onRefresh, categories, onDelete));

describe('category manager save failure consistency', () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    context.licenseDetails = null;
    repository.getCategoryProductCounts.mockReset().mockResolvedValue({ source: 'local', complete: false, counts: {} });
  });

  it.each(['section', 'modal'])('%s keeps the edit form when the repository rejects a save', async (kind) => {
    const onSave = vi.fn().mockResolvedValue({
      success: false,
      code: 'VERSION_CONFLICT',
      message: 'La categoría cambió en otro dispositivo. Cancela esta edición y vuelve a abrirla para revisar los datos actuales.'
    });
    const onRefresh = vi.fn();

    renderManager(kind, onSave, onRefresh);
    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas frías' } });
    fireEvent.change(screen.getByLabelText('Color de la categoria'), { target: { value: '#456def' } });
    fireEvent.change(screen.getByLabelText('Orden de visualizacion'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('vuelve a abrirla para revisar los datos actuales');
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Bebidas frías');
    expect(screen.getByLabelText('Color de la categoria')).toHaveValue('#456def');
    expect(screen.getByLabelText('Orden de visualizacion')).toHaveValue(9);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'category-1', serverVersion: 4 }));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Actualizar' })).toBeDisabled();

    if (kind === 'modal') {
      expect(screen.getByRole('dialog', { name: 'Gestionar categorías' })).toBeInTheDocument();
    }
  });

  it.each(saveConfirmations)('$kind preserves the $saveStatus confirmation after a successful edit', async ({ kind, saveStatus, pending, title, message }) => {
    const onSave = vi.fn().mockResolvedValue({
      ...category,
      name: 'Bebidas actualizadas',
      saveStatus,
      pending
    });
    renderManager(kind, onSave, vi.fn());

    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas actualizadas' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('button', { name: 'Guardar' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Nueva categoría' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(title);
    if (message) expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      id: category.id,
      serverVersion: category.serverVersion,
      name: 'Bebidas actualizadas'
    }));
  });

  it.each(['section', 'modal'])('%s clears the prior confirmation when another category is opened', async (kind) => {
    const secondCategory = { id: 'category-2', name: 'Té verde', color: '#00aa44', sortOrder: 4, serverVersion: 2 };
    const onSave = vi.fn().mockResolvedValue({ ...category, saveStatus: 'local' });
    renderManager(kind, onSave, vi.fn(), [category, secondCategory]);

    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas actualizadas' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    expect(await screen.findByText('Guardada localmente')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Editar Té verde' }));
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Té verde');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each(['section', 'modal'])('%s requires cancel and reopen before a refreshed category can be saved', async (kind) => {
    const currentCategory = {
      ...category,
      name: 'Bebidas Cloud',
      color: '#abcdef',
      sortOrder: 8,
      serverVersion: 9
    };
    const onSave = vi.fn()
      .mockResolvedValueOnce({
        success: false,
        code: 'VERSION_CONFLICT',
        message: 'La categoría cambió en otro dispositivo. Cancela esta edición y vuelve a abrirla para revisar los datos actuales.'
      })
      .mockResolvedValueOnce({ success: true, id: currentCategory.id, ...currentCategory });
    const onRefresh = vi.fn();
    const view = renderManager(kind, onSave, onRefresh);

    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Cambios del usuario' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Cambios del usuario');

    view.rerender(createManager(kind, onSave, onRefresh, [currentCategory]));
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Cambios del usuario');
    expect(screen.getByRole('button', { name: 'Actualizar' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas Cloud' }));
    expect(screen.getByLabelText('Nombre de la categoria')).toHaveValue('Bebidas Cloud');
    expect(screen.getByLabelText('Color de la categoria')).toHaveValue('#abcdef');
    expect(screen.getByLabelText('Orden de visualizacion')).toHaveValue(8);
    expect(screen.getByRole('button', { name: 'Actualizar' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'category-1',
      serverVersion: 9,
      name: 'Bebidas Cloud',
      color: '#abcdef',
      sortOrder: 8
    }));
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each(['section', 'modal'])('%s searches category names without case or accents and can clear the search', async (kind) => {
    const categories = [
      { ...category, name: 'Café de olla' },
      { id: 'category-2', name: 'Té verde', color: '#00aa44', sortOrder: 4 }
    ];
    renderManager(kind, vi.fn(), vi.fn(), categories);
    const search = screen.getByRole('searchbox', { name: 'Buscar categoría' });
    expect(search.closest('label')).toBeNull();

    fireEvent.change(search, { target: { value: 'CAFE' } });
    expect(screen.getByText('Café de olla')).toBeInTheDocument();
    expect(screen.queryByText('Té verde')).not.toBeInTheDocument();

    const clear = screen.getByRole('button', { name: 'Limpiar búsqueda' });
    expect(clear.closest('label')).toBeNull();
    fireEvent.click(clear);
    expect(screen.getByText('Té verde')).toBeInTheDocument();
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();
  });

  it.each(['section', 'modal'])('%s shows clear empty states and keeps long names and actions available', async (kind) => {
    const longName = 'Categoría de productos de temporada con un nombre largo para una pantalla pequeña';
    const onDelete = vi.fn();
    const view = renderManager(kind, vi.fn(), vi.fn(), [
      { ...category, name: longName }
    ], onDelete);

    expect(screen.getByText(longName)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Editar ${longName}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Eliminar ${longName}` })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar categoría' }), { target: { value: 'no existe' } });
    expect(screen.getByRole('status')).toHaveTextContent('No hay coincidencias');

    view.rerender(createManager(kind, vi.fn(), vi.fn(), []));
    expect(screen.getByRole('status')).toHaveTextContent('No hay categorías creadas');
  });

  it.each(['section', 'modal'])('%s shows only complete counts and forwards a reliable delete count', async (kind) => {
    repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: true, counts: { 'category-1': 4 } });
    const onDelete = vi.fn();
    renderManager(kind, vi.fn(), vi.fn(), [category], onDelete);

    expect(await screen.findByText('4 productos')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    expect(onDelete).toHaveBeenCalledWith(category, 4);
  });

  it.each(['section', 'modal'])('%s omits product counts when the license catalog snapshot is incomplete', async (kind) => {
    repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: false, counts: {} });
    renderManager(kind, vi.fn(), vi.fn(), [category]);

    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledWith(['category-1']));
    expect(screen.queryByText('Sin productos')).not.toBeInTheDocument();
    expect(screen.queryByText('1 producto')).not.toBeInTheDocument();
  });
  it.each(['section', 'modal'])('%s labels PRO device counts and deletes without a numeric claim', async (kind) => {
    repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: false, counts: { 'category-1': 0 } });
    const onDelete = vi.fn();
    renderManager(kind, vi.fn(), vi.fn(), [category], onDelete);
    expect(await screen.findByText('Sin productos registrados aquí')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    expect(onDelete).toHaveBeenCalledWith(category, null);
  });

  it.each(['section', 'modal'])('%s discards a late count after a license change and a Dexie failure', async (kind) => {
    let resolveOld;
    repository.getCategoryProductCounts.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    const categories = [category];
    const view = renderManager(kind, vi.fn(), vi.fn(), categories);
    context.licenseDetails = { license_key: 'business-b' };
    repository.getCategoryProductCounts.mockRejectedValueOnce(new Error('Dexie read failed'));
    view.rerender(createManager(kind, vi.fn(), vi.fn(), categories));
    await act(async () => { resolveOld({ source: 'local', complete: true, counts: { 'category-1': 99 } }); });
    expect(screen.queryByText('99 productos')).not.toBeInTheDocument();
    expect(screen.queryByText('Sin productos')).not.toBeInTheDocument();
    context.licenseDetails = null;
  });

  it.each(['section', 'modal'])('%s does not read counts again for search or form-only edits', async (kind) => {
    repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: true, counts: { 'category-1': 4 } });
    const categories = [category];
    renderManager(kind, vi.fn().mockResolvedValue({}), vi.fn(), categories);
    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar categoría' }), { target: { value: 'BEB' } });
    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas frías' } });

    expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(1);
  });

  it.each(['section', 'modal'])('%s refreshes count reads for a new catalog snapshot even when category IDs stay the same', async (kind) => {
    const onSave = vi.fn();
    const onRefresh = vi.fn();
    const firstSnapshot = [category];
    const view = renderManager(kind, onSave, onRefresh, firstSnapshot);
    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(1));

    view.rerender(createManager(kind, onSave, onRefresh, [{ ...category }], vi.fn(), 'same-actor-new-snapshot'));
    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(2));
    expect(repository.getCategoryProductCounts).toHaveBeenLastCalledWith(['category-1']);
  });

  it.each(['section', 'modal'])('%s refreshes count reads when the actor or business scope changes with the same category array', async (kind) => {
    const onSave = vi.fn();
    const onRefresh = vi.fn();
    const categories = [category];
    const view = renderManager(kind, onSave, onRefresh, categories, vi.fn(), 'business-a:actor-a:license-a');
    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(1));

    view.rerender(createManager(kind, onSave, onRefresh, categories, vi.fn(), 'business-b:actor-b:license-b'));
    await waitFor(() => expect(repository.getCategoryProductCounts).toHaveBeenCalledTimes(2));
  });

  it('keeps the configured sort order and source order for ties', () => {
    const categories = [
      { id: 'late', name: 'Segundo en empate', sortOrder: 2 },
      { id: 'early', name: 'Primero', sortOrder: 1 },
      { id: 'tie', name: 'Tercero en empate', sortOrder: 2 }
    ];
    const view = renderManager('section', vi.fn(), vi.fn(), categories);
    const names = [...view.container.querySelectorAll('.category-admin-name')].map((node) => node.textContent);
    expect(names).toEqual(['Primero', 'Segundo en empate', 'Tercero en empate']);
  });

  it.each(['section', 'modal'])('%s skips count reads for an empty list and for unavailable results', async (kind) => {
    renderManager(kind, vi.fn(), vi.fn(), []);
    expect(repository.getCategoryProductCounts).not.toHaveBeenCalled();

    cleanup();
    repository.getCategoryProductCounts.mockRejectedValueOnce(new Error('Dexie read failed'));
    renderManager(kind, vi.fn(), vi.fn(), [category]);
    expect(await screen.findByText('Conteo no disponible')).toBeInTheDocument();
    expect(screen.queryByText('0 productos')).not.toBeInTheDocument();
  });

  it.each(['section', 'modal'])('%s locks row actions while a save is in progress', async (kind) => {
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    const onDelete = vi.fn();
    renderManager(kind, onSave, vi.fn(), [category], onDelete);
    fireEvent.click(screen.getByRole('button', { name: 'Editar Bebidas' }));
    fireEvent.change(screen.getByLabelText('Nombre de la categoria'), { target: { value: 'Bebidas nuevas' } });
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(onSave).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Editar Bebidas' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Eliminar Bebidas' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Nueva categoría' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Bebidas' }));
    expect(onDelete).not.toHaveBeenCalled();

    await act(async () => { save.resolve({ ...category, name: 'Bebidas nuevas' }); });
    expect(screen.getByRole('button', { name: 'Guardar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Editar Bebidas' })).toBeEnabled();
  });

  it.each([20, 100, 500, 1000])('normalizes each category name once at %i rows and only the query per keystroke', async (rowCount) => {
    const categories = Array.from({ length: rowCount }, (_, index) => ({
      id: `category-${index}`,
      name: `Categoría ${index}`,
      sortOrder: index
    }));
    repository.getCategoryProductCounts.mockResolvedValue({ source: 'local', complete: true, counts: {} });
    const view = renderManager('section', vi.fn(), vi.fn(), categories);
    const search = view.container.querySelector('input[type="search"]');
    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');

    fireEvent.change(search, { target: { value: 'CATEGORIA' } });

    expect(normalizeSpy).toHaveBeenCalledTimes(1);
    expect(view.container.querySelectorAll('.category-admin-row')).toHaveLength(rowCount);
    normalizeSpy.mockRestore();
  });

});
