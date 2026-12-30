// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import CategoryManagerModal from '../CategoryManagerModal';

vi.mock('../../../services/products/productRepository', () => ({
  productRepository: { getCategoryProductCounts: vi.fn(async () => ({ source: 'local', complete: true, counts: {} })) }
}));

afterEach(() => {
  cleanup();
  document.querySelectorAll('[data-test-modal-opener]').forEach((element) => element.remove());
});

describe('CategoryManagerModal product form callback', () => {
  it('returns a successfully created local pending category for automatic selection', async () => {
    const onCategoryCreated = vi.fn();
    const onSave = vi.fn(async (category) => ({
      ...category,
      id: 'new-category',
      success: true,
      pending: true,
      saveStatus: 'pending'
    }));
    render(<CategoryManagerModal
      show
      categories={[]}
      onSave={onSave}
      onCategoryCreated={onCategoryCreated}
      selectNewCategoryOnCreate
    />);

    fireEvent.change(screen.getByRole('textbox', { name: /Nombre de la categoria/i }), {
      target: { value: 'QA Bebidas' }
    });
    fireEvent.click(screen.getByRole('button', { name: /Guardar/i }));

    await waitFor(() => expect(onCategoryCreated).toHaveBeenCalledWith(expect.objectContaining({
      id: 'new-category',
      name: 'QA Bebidas',
      pending: true
    })));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'QA Bebidas' }));
  });

  it('does not select an edited category or a rejected create', async () => {
    const onCategoryCreated = vi.fn();
    const category = { id: 'existing-category', name: 'Temporada', sortOrder: 0 };
    const onSave = vi.fn(async (draft) => ({ ...draft, success: true }));
    const { rerender } = render(<CategoryManagerModal
      show
      categories={[category]}
      onSave={onSave}
      onCategoryCreated={onCategoryCreated}
      selectNewCategoryOnCreate
    />);

    fireEvent.click(screen.getByRole('button', { name: 'Editar Temporada' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Nombre de la categoria/i }), {
      target: { value: 'Temporada actualizada' }
    });
    fireEvent.click(screen.getByRole('button', { name: /Actualizar/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onCategoryCreated).not.toHaveBeenCalled();
    await screen.findByRole('button', { name: 'Guardar' });

    onSave.mockRejectedValueOnce(new Error('No se pudo guardar.'));
    rerender(<CategoryManagerModal
      show
      categories={[]}
      onSave={onSave}
      onCategoryCreated={onCategoryCreated}
      selectNewCategoryOnCreate
    />);
    fireEvent.change(screen.getByRole('textbox', { name: /Nombre de la categoria/i }), {
      target: { value: 'No guardar' }
    });
    fireEvent.click(screen.getByRole('button', { name: /Guardar/i }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No se pudo guardar.'));
    expect(onCategoryCreated).not.toHaveBeenCalled();
  });

  it('restores focus and ignores a create response after the modal closes', async () => {
    let resolveSave;
    const onSave = vi.fn(() => new Promise((resolve) => { resolveSave = resolve; }));
    const onCategoryCreated = vi.fn();
    const opener = document.createElement('button');
    opener.textContent = 'Abrir categorías';
    opener.setAttribute('data-test-modal-opener', 'true');
    document.body.appendChild(opener);
    opener.focus();

    function ModalHarness() {
      const [show, setShow] = useState(true);
      return <CategoryManagerModal
        show={show}
        onClose={() => setShow(false)}
        categories={[]}
        onSave={onSave}
        onCategoryCreated={onCategoryCreated}
        selectNewCategoryOnCreate
      />;
    }

    render(<ModalHarness />);
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Gestionar categorías' })).toHaveFocus());
    fireEvent.change(screen.getByRole('textbox', { name: /Nombre de la categoria/i }), {
      target: { value: 'QA tardía' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gestionar categorías' })).not.toBeInTheDocument());
    expect(opener).toHaveFocus();

    await act(async () => { resolveSave({ id: 'late-category', name: 'QA tardía', success: true }); });
    expect(onCategoryCreated).not.toHaveBeenCalled();
  });
});
