// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LazyCashCloseReceiptDialog from './LazyCashCloseReceiptDialog';

const ReceiptContent = ({ receiptInput }) => (
  <section role="dialog" aria-label="Comprobante de corte">
    Sesión autorizada: {receiptInput?.session?.id || receiptInput?.confirmedSessionId}
  </section>
);

const receiptInput = (id, extra = {}) => ({
  session: { id, status: 'closed' },
  source: 'history_cloud',
  ...extra
});

let consoleErrorSpy;

afterEach(() => {
  cleanup();
  consoleErrorSpy?.mockRestore();
  consoleErrorSpy = null;
});

const quietErrorBoundary = () => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
};

describe('LazyCashCloseReceiptDialog', () => {
  it('loads the receipt normally without calling history or financial callbacks', async () => {
    const loadReceiptModule = vi.fn().mockResolvedValue({ default: ReceiptContent });
    const onClose = vi.fn();
    const onSync = vi.fn();
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('history-approved-1')}
        loadReceiptModule={loadReceiptModule}
        onClose={onClose}
        onSync={onSync}
      />
    );

    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' }))
      .toHaveTextContent('history-approved-1');
    expect(loadReceiptModule).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSync).not.toHaveBeenCalled();
  });

  it('shows a failed load separately from confirmed financial, backup, and sync states', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn().mockRejectedValue(new TypeError('Network unavailable'));
    const onClose = vi.fn();
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('close-confirmed-2', { operationConfirmed: true })}
        backup={{
          local: { status: 'confirmed' },
          drive: { status: 'pending_verification' },
          message: 'Drive sigue pendiente.',
          requiresAction: false,
          canRecover: false
        }}
        sync={{ status: 'pending', label: 'Pendiente', message: 'La sesión aún se sincroniza.' }}
        loadReceiptModule={loadReceiptModule}
        onClose={onClose}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Corte confirmado');
    expect(screen.getByRole('alert')).toHaveTextContent('Sesión: close-confirmed-2');
    expect(screen.getByRole('alert')).toHaveTextContent('Copia local: Confirmado');
    expect(screen.getByRole('alert')).toHaveTextContent('Google Drive: Pendiente de verificación');
    expect(screen.getByRole('alert')).toHaveTextContent('La sesión aún se sincroniza.');
    expect(screen.getByRole('button', { name: 'Reintentar cargar comprobante' })).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('creates a fresh lazy type and repeats the module request after a transient failure', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValueOnce({ default: ReceiptContent });
    const onClose = vi.fn();
    const onSync = vi.fn();
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('history-selected-3')}
        loadReceiptModule={loadReceiptModule}
        onClose={onClose}
        onSync={onSync}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('history-selected-3');
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar cargar comprobante' }));

    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' }))
      .toHaveTextContent('history-selected-3');
    expect(loadReceiptModule).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSync).not.toHaveBeenCalled();
  });

  it('keeps a failed manual retry stable and waits for another user action', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn().mockRejectedValue(new Error('temporary module failure'));
    render(<LazyCashCloseReceiptDialog receiptInput={receiptInput('history-selected-4')} loadReceiptModule={loadReceiptModule} />);

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(loadReceiptModule).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar cargar comprobante' }));
    expect(await screen.findByRole('alert')).toBeVisible();
    await act(async () => Promise.resolve());
    expect(loadReceiptModule).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Reintentar cargar comprobante' })).toBeVisible();
  });

  it('identifies module initialization errors without implying the financial close failed', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn().mockRejectedValue(new Error('receipt module initialization failed'));
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('confirmed-runtime-error', { operationConfirmed: true })}
        loadReceiptModule={loadReceiptModule}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Corte confirmado');
    expect(screen.getByRole('alert')).toHaveTextContent('encontró un error al iniciar');
    expect(screen.getByRole('button', { name: 'Reintentar cargar comprobante' })).toBeVisible();
    expect(loadReceiptModule).toHaveBeenCalledTimes(1);
  });

  it('keeps contradictory evidence unconfirmed when the lazy receipt module fails to load', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn().mockRejectedValue(new Error('receipt module initialization failed'));
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('conflicted-lazy-close')}
        receipt={{
          operationStatus: 'conflicting',
          operationStatusLabel: 'Datos contradictorios; cierre no confirmado',
          hasUnresolvedFinancialEvidence: true
        }}
        loadReceiptModule={loadReceiptModule}
      />
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Datos contradictorios; cierre no confirmado');
    expect(alert).toHaveTextContent('no confirma el resultado financiero');
    expect(alert).not.toHaveTextContent('Corte confirmado');
  });

  it('uses the latest authorized session if the earlier module request resolves late', async () => {
    let resolveImport;
    const loadReceiptModule = vi.fn(() => new Promise((resolve) => { resolveImport = resolve; }));
    const view = render(
      <LazyCashCloseReceiptDialog receiptInput={receiptInput('old-session')} loadReceiptModule={loadReceiptModule} />
    );
    await waitFor(() => expect(loadReceiptModule).toHaveBeenCalledTimes(1));

    view.rerender(
      <LazyCashCloseReceiptDialog receiptInput={receiptInput('new-authorized-session')} loadReceiptModule={loadReceiptModule} />
    );
    await act(async () => resolveImport({ default: ReceiptContent }));

    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' }))
      .toHaveTextContent('new-authorized-session');
    expect(screen.queryByText('old-session')).not.toBeInTheDocument();
  });

  it('offers the existing guarded PWA update check for a likely obsolete chunk without applying it', async () => {
    quietErrorBoundary();
    const loadReceiptModule = vi.fn().mockRejectedValue(
      new TypeError('Failed to fetch dynamically imported module: /assets/CashCloseReceiptDialog-old.js')
    );
    const checkCurrentAppVersion = vi.fn().mockResolvedValue({ status: 'available' });
    render(
      <LazyCashCloseReceiptDialog
        receiptInput={receiptInput('close-confirmed-5', { operationConfirmed: true })}
        loadReceiptModule={loadReceiptModule}
        checkCurrentAppVersion={checkCurrentAppVersion}
      />
    );

    expect(await screen.findByRole('button', { name: 'Buscar versión vigente' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Buscar versión vigente' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Hay una versión vigente disponible');
    expect(checkCurrentAppVersion).toHaveBeenCalledTimes(1);
    expect(loadReceiptModule).toHaveBeenCalledTimes(1);
  });

  it('does not offer update activation while offline', async () => {
    quietErrorBoundary();
    const descriptor = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    try {
      const loadReceiptModule = vi.fn().mockRejectedValue(new TypeError('Failed to fetch dynamically imported module'));
      render(<LazyCashCloseReceiptDialog receiptInput={receiptInput('history-offline-6')} loadReceiptModule={loadReceiptModule} />);

      expect(await screen.findByRole('alert')).toHaveTextContent('No hay conexión');
      expect(screen.queryByRole('button', { name: 'Buscar versión vigente' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Reintentar cargar comprobante' })).toBeVisible();
    } finally {
      if (descriptor) Object.defineProperty(window.navigator, 'onLine', descriptor);
      else delete window.navigator.onLine;
    }
  });
});
