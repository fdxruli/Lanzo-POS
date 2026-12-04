// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BatchFormModal from '../BatchFormModal';

const mocks = vi.hoisted(() => ({
  handleProcessSave: vi.fn(),
  firstInputRef: { current: null },
  tallaInputRef: { current: null },
  setFieldValue: vi.fn(),
  startProductPriceEditing: vi.fn(),
  cancelProductPriceEditing: vi.fn(),
  formValues: {
    cost: '5', price: '20', stock: '1', notes: '', expiryDate: '', sku: '',
    attribute1: '', attribute2: '', location: '', pagadoDeCaja: false, supplier: '',
    updateGlobalPrice: false, manufacturerBatchId: '', pao: ''
  },
  deferredSave: null
}));

vi.mock('../hooks/useBatchFormController', () => ({
  useBatchFormController: ({ onClose }) => ({
    formValues: mocks.formValues,
    isEditing: false,
    firstInputRef: mocks.firstInputRef,
    tallaInputRef: mocks.tallaInputRef,
    setFieldValue: mocks.setFieldValue,
    isProductPriceEditing: false,
    startProductPriceEditing: mocks.startProductPriceEditing,
    cancelProductPriceEditing: mocks.cancelProductPriceEditing,
    isSaving: false,
    handleProcessSave: (shouldClose) => mocks.handleProcessSave(shouldClose, onClose)
  })
}));

const product = {
  id: 'history-product',
  name: 'Producto de historial',
  price: 20,
  cost: 5,
  expirationMode: 'NONE',
  batchManagement: { enabled: true }
};
const features = { hasVariants: false, hasExpiry: false, hasLots: false };

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function Harness({ onClose = vi.fn(), initiallyOpen = true }) {
  const [open, setOpen] = useState(initiallyOpen);
  const close = () => {
    onClose();
    setOpen(false);
  };
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Abrir gestor</button>
      {open && <BatchFormModal
        product={product}
        batchToEdit={null}
        onClose={close}
        onSave={vi.fn()}
        features={features}
        menu={[]}
        rubroGroup="retail"
      />}
    </>
  );
}

describe('BatchFormModal history and dismissal', () => {
  beforeEach(() => {
    mocks.deferredSave = createDeferred();
    mocks.handleProcessSave.mockReset();
    mocks.handleProcessSave.mockImplementation(async (shouldClose, onClose) => {
      const result = await mocks.deferredSave.promise;
      if (result && shouldClose) onClose();
      return result;
    });
    window.history.replaceState({ key: 'router-route-key', idx: 0, usr: { keep: true } }, '', '/batch-hotfix');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('re-arms the existing history layer after Back during save; Escape stays local and success closes once', async () => {
    const onClose = vi.fn();
    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');
    render(<Harness onClose={onClose} initiallyOpen={false} />);
    const launchButton = screen.getByRole('button', { name: 'Abrir gestor' });
    launchButton.focus();
    fireEvent.click(launchButton);

    await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy());
    const originalLayerToken = window.history.state.__lanzoDismissibleLayer;
    const historyLengthWithModal = window.history.length;
    fireEvent.click(screen.getByRole('button', { name: /Guardar y cerrar/i }));
    expect(screen.getByRole('status')).toHaveTextContent('Guardando el lote');

    await act(async () => {
      window.history.back();
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
    await waitFor(() => {
      expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy();
      expect(window.history.state.__lanzoDismissibleLayer).not.toBe(originalLayerToken);
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(window.history.length).toBe(historyLengthWithModal);
    expect(window.history.state).toMatchObject({ key: 'router-route-key', idx: 0, usr: { keep: true } });

    const escape = createEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent(screen.getByRole('dialog'), escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await act(async () => {
      mocks.deferredSave.resolve(true);
      await mocks.deferredSave.promise;
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onClose).toHaveBeenCalledOnce();
    expect(window.history.state).toMatchObject({ key: 'router-route-key', idx: 0, usr: { keep: true } });
    expect(document.activeElement).toBe(launchButton);

    const addedPopstateListeners = addListener.mock.calls
      .filter(([eventName]) => eventName === 'popstate')
      .map(([, listener]) => listener);
    const removedPopstateListeners = removeListener.mock.calls
      .filter(([eventName]) => eventName === 'popstate')
      .map(([, listener]) => listener);
    expect(addedPopstateListeners.length).toBeGreaterThan(0);
    expect(addedPopstateListeners.every((listener) => removedPopstateListeners.includes(listener))).toBe(true);
  });

  it('keeps the form open after a failed save and lets Cancel close it through the history hook', async () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /Guardar y cerrar/i }));
    await act(async () => {
      mocks.deferredSave.resolve(false);
      await mocks.deferredSave.promise;
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on Cancel while idle and restores the launching focus target', async () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} initiallyOpen={false} />);
    const launchButton = screen.getByRole('button', { name: 'Abrir gestor' });
    launchButton.focus();
    fireEvent.click(launchButton);
    await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy());
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(launchButton);
  });
});
