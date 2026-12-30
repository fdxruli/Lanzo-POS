// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CashCloseReceiptDialog from './CashCloseReceiptDialog';
import { buildCashCloseReceipt } from '../../services/cash/cashCloseReceipt';

const session = {
  id: 'closed-session',
  status: 'closed',
  opened_at: '2026-12-08T21:58:04.000Z',
  closed_at: '2026-12-09T00:10:00.000Z',
  responsible_name: 'Ana',
  station_name: 'Caja principal',
  opening_amount: '50',
  closing_counted_amount: '45',
  cash_difference: '-5',
  next_shift_fund: '10',
  expected_cash_total: '50',
  total_teorico_cloud: '50',
  closing_mode: 'normal',
  audit_comments: '<nota> & detalle'
};

const receipt = () => buildCashCloseReceipt({
  session,
  source: 'history_cloud',
  businessName: 'Negocio de prueba',
  businessTimezone: 'America/Merida'
});

const receiptForSession = (sessionId) => buildCashCloseReceipt({
  session: { ...session, id: sessionId },
  source: 'history_cloud',
  businessName: 'Negocio de prueba',
  businessTimezone: 'America/Merida'
});

const ControlledReceiptDialog = ({ currentReceipt }) => {
  const [presentationMode, setPresentationMode] = useState('receipt');
  return (
    <CashCloseReceiptDialog
      receipt={currentReceipt}
      backup={{
        local: { status: 'confirmed' },
        drive: { status: 'not_configured' },
        message: 'El respaldo está confirmado.',
        requiresAction: false,
        canRecover: false
      }}
      presentationMode={presentationMode}
      onPresentationChange={setPresentationMode}
      onClose={vi.fn()}
    />
  );
};

const preservePrint = (implementation) => {
  const hadPrint = Object.prototype.hasOwnProperty.call(window, 'print');
  const originalPrint = window.print;
  const printSpy = vi.fn(implementation);
  Object.defineProperty(window, 'print', { configurable: true, writable: true, value: printSpy });
  return () => {
    if (hadPrint) Object.defineProperty(window, 'print', { configurable: true, writable: true, value: originalPrint });
    else delete window.print;
  };
};

afterEach(() => cleanup());

describe('CashCloseReceiptDialog', () => {
  it('keeps print preparation active after print returns and clears it on delayed afterprint', () => {
    const unrelatedContent = document.createElement('div');
    unrelatedContent.textContent = 'Contenido del dashboard ajeno al comprobante';
    document.body.appendChild(unrelatedContent);
    const restorePrint = preservePrint(() => {
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop'))
        .toHaveClass('cash-close-receipt-print-active');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]'))
        .toHaveTextContent('@page { size: auto; margin: 12mm; }');
    });
    try {
      render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);

      expect(screen.getByText('Faltante · $5.00')).toBeVisible();
      expect(screen.getByText('<nota> & detalle')).toBeVisible();
      expect(document.querySelector('script')).not.toBeInTheDocument();
      expect(document.querySelectorAll('#cash-close-receipt-print-root')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(window.print).toHaveBeenCalledTimes(1);
      expect([...document.querySelectorAll('button')]
        .some((button) => button.textContent.includes('Restablecer vista de impresión'))).toBe(true);
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop'))
        .toHaveClass('cash-close-receipt-print-active');
      expect(unrelatedContent).toBeInTheDocument();

      fireEvent(window, new Event('afterprint'));

      expect(screen.getByRole('status')).toHaveTextContent('El corte sigue confirmado');
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop'))
        .not.toHaveClass('cash-close-receipt-print-active');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
      expect(unrelatedContent).toBeInTheDocument();
    } finally {
      restorePrint();
      unrelatedContent.remove();
    }
  });

  it('cleans a synchronous afterprint event before print returns', () => {
    const restorePrint = preservePrint(() => window.dispatchEvent(new Event('afterprint')));
    try {
      render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));

      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop'))
        .not.toHaveClass('cash-close-receipt-print-active');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('El corte sigue confirmado');
    } finally {
      restorePrint();
    }
  });

  it('reports browser print failure without changing the confirmed financial result', () => {
    const restorePrint = preservePrint(() => { throw new Error('blocked'); });
    try {
      render(
        <CashCloseReceiptDialog
          receipt={receipt()}
          backup={{
            local: { status: 'pending' },
            drive: { status: 'pending_verification' },
            message: 'La sincronización todavía no se confirmó.',
            requiresAction: true,
            canRecover: false
          }}
          onClose={vi.fn()}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
      expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Pendiente de verificación');
      expect(screen.getByRole('status')).toHaveTextContent('No se pudo abrir la impresión');
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
    } finally {
      restorePrint();
    }
  });

  it.each([
    ['normal', 'close_local', 'local'],
    ['admin_audited', 'close_cloud', 'cloud']
  ])('omits an invented verification row for a confirmed %s close in dialog and print', (closingMode, source, cashAuthority) => {
    const confirmedReceipt = buildCashCloseReceipt({
      session: { ...session, closing_mode: closingMode },
      confirmedSessionId: session.id,
      operationConfirmed: true,
      operationClosingMode: closingMode,
      source,
      cashAuthority
    });
    const restorePrint = preservePrint();

    try {
      render(<CashCloseReceiptDialog receipt={confirmedReceipt} onClose={vi.fn()} />);

      expect(screen.queryByText('Verificación más reciente')).not.toBeInTheDocument();
      const printRoot = document.querySelector('#cash-close-receipt-print-root');
      expect(printRoot).not.toHaveTextContent('Verificación más reciente');

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(window.print).toHaveBeenCalledTimes(1);
      expect(printRoot).not.toHaveTextContent('Verificación más reciente');
    } finally {
      restorePrint();
    }
  });

  it.each([
    ['verified', 'Consulta Cloud actual verificada'],
    ['failed', 'Consulta más reciente fallida; última copia disponible'],
    ['pending', 'Consulta actual en curso'],
    ['unverified', 'No confirmada en esta sesión']
  ])('renders the explicit %s verification indicator in the dialog and print document', (verificationStatus, label) => {
    const auditedReceipt = buildCashCloseReceipt({
      session,
      source: 'history_cloud',
      verificationStatus
    });
    const restorePrint = preservePrint();

    try {
      render(<CashCloseReceiptDialog receipt={auditedReceipt} onClose={vi.fn()} />);

      expect(screen.getByText('Verificación más reciente').parentElement).toHaveTextContent(label);
      const printRoot = document.querySelector('#cash-close-receipt-print-root');
      expect(printRoot).toHaveTextContent('Verificación más reciente');
      expect(printRoot).toHaveTextContent(label);

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(window.print).toHaveBeenCalledTimes(1);
      expect(printRoot).toHaveTextContent('Verificación más reciente');
      expect(printRoot).toHaveTextContent(label);
    } finally {
      restorePrint();
    }
  });

  it('keeps the print mode recoverable when the browser does not emit afterprint', () => {
    const restorePrint = preservePrint();
    try {
      render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));

      expect(document.body).toHaveClass('cash-close-receipt-printing');
      const restoreButton = [...document.querySelectorAll('button')]
        .find((button) => button.textContent.includes('Restablecer vista de impresión'));
      expect(restoreButton).toBeTruthy();
      fireEvent.click(restoreButton);

      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop'))
        .not.toHaveClass('cash-close-receipt-print-active');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
    } finally {
      restorePrint();
    }
  });

  it('cleans temporary print state when the dialog unmounts without an afterprint event', () => {
    const restorePrint = preservePrint();
    try {
      const view = render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));

      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).toBeInTheDocument();
      view.unmount();

      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
    } finally {
      restorePrint();
    }
  });

  it('keeps consecutive attempts isolated from a late handler belonging to the prior attempt', () => {
    const restorePrint = preservePrint();
    const originalAddEventListener = window.addEventListener.bind(window);
    const afterPrintHandlers = [];
    const addEventListener = vi.spyOn(window, 'addEventListener').mockImplementation((type, handler, options) => {
      if (type === 'afterprint') afterPrintHandlers.push(handler);
      return originalAddEventListener(type, handler, options);
    });
    try {
      render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);
      const printButton = screen.getByRole('button', { name: 'Imprimir / guardar PDF' });

      fireEvent.click(printButton);
      expect(afterPrintHandlers).toHaveLength(1);
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      const restoreButton = [...document.querySelectorAll('button')]
        .find((button) => button.textContent.includes('Restablecer vista de impresión'));
      fireEvent.click(restoreButton);

      fireEvent.click(printButton);
      expect(afterPrintHandlers).toHaveLength(2);
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      const activeAttempt = document.body.dataset.cashCloseReceiptPrintAttempt;

      afterPrintHandlers[0](new Event('afterprint'));

      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.body.dataset.cashCloseReceiptPrintAttempt).toBe(activeAttempt);
      expect(document.querySelectorAll('style[data-cash-close-receipt-print="true"]')).toHaveLength(1);

      fireEvent(window, new Event('afterprint'));
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
    } finally {
      addEventListener.mockRestore();
      restorePrint();
    }
  });

  it('clears the prepared-print message when closed and permits a fresh print after reopening', () => {
    const restorePrint = preservePrint();
    try {
      render(<ControlledReceiptDialog currentReceipt={receiptForSession('cash-print-a')} />);
      const printButton = () => [...document.querySelectorAll('button')]
        .find((button) => button.textContent.includes('Imprimir / guardar PDF'));
      fireEvent.click(printButton());
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La impresión sigue preparada');
      expect(document.body).toHaveClass('cash-close-receipt-printing');

      fireEvent.click(document.querySelector('[aria-label="Cerrar comprobante"]'));
      expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
      expect(screen.queryByText(/La impresión sigue preparada/)).not.toBeInTheDocument();

      fireEvent.click(document.querySelector('.cash-close-outcome-notice button'));
      expect(document.querySelector('.cash-close-receipt-dialog')).toBeInTheDocument();
      expect(screen.queryByText(/La impresión sigue preparada/)).not.toBeInTheDocument();
      fireEvent.click(printButton());
      expect(window.print).toHaveBeenCalledTimes(2);
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La impresión sigue preparada');
    } finally {
      restorePrint();
    }
  });

  it('isolates print state by receipt and ignores a late afterprint from the prior receipt', () => {
    const restorePrint = preservePrint();
    const originalAddEventListener = window.addEventListener.bind(window);
    const afterPrintHandlers = [];
    const addEventListener = vi.spyOn(window, 'addEventListener').mockImplementation((type, handler, options) => {
      if (type === 'afterprint') afterPrintHandlers.push(handler);
      return originalAddEventListener(type, handler, options);
    });
    try {
      const view = render(<ControlledReceiptDialog currentReceipt={receiptForSession('cash-print-a')} />);
      const printButton = () => [...document.querySelectorAll('button')]
        .find((button) => button.textContent.includes('Imprimir / guardar PDF'));
      fireEvent.click(printButton());
      expect(afterPrintHandlers).toHaveLength(1);
      const oldAfterPrint = afterPrintHandlers[0];
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La impresión sigue preparada');

      view.rerender(<ControlledReceiptDialog currentReceipt={receiptForSession('cash-print-b')} />);
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
      expect(screen.queryByText(/La impresión sigue preparada/)).not.toBeInTheDocument();

      oldAfterPrint(new Event('afterprint'));
      expect(screen.queryByText(/La impresión sigue preparada/)).not.toBeInTheDocument();
      fireEvent.click(printButton());
      expect(afterPrintHandlers).toHaveLength(2);
      expect(window.print).toHaveBeenCalledTimes(2);
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La impresión sigue preparada');

      oldAfterPrint(new Event('afterprint'));
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La impresión sigue preparada');
      fireEvent(window, new Event('afterprint'));
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('.cash-close-receipt__print-status')).toHaveTextContent('La ventana de impresión se cerró');
    } finally {
      addEventListener.mockRestore();
      restorePrint();
    }
  });

  it('keeps a pending backup visible after close and restores focus when Escape closes the view', () => {
    const onClose = vi.fn();
    const trigger = document.createElement('button');
    trigger.textContent = 'Abrir corte';
    document.body.appendChild(trigger);
    const returnFocusRef = { current: trigger };
    const view = render(
      <CashCloseReceiptDialog
        receipt={receipt()}
        backup={{
          local: { status: 'pending' },
          drive: { status: 'pending' },
          message: 'La copia se está preparando.',
          requiresAction: true,
          canRecover: false
        }}
        onClose={onClose}
        returnFocusRef={returnFocusRef}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
    expect(onClose).toHaveBeenCalledWith({ keepVisible: true });
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver resultado' }));
    expect(screen.getByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenLastCalledWith({ keepVisible: true });
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    expect(document.activeElement).toBe(trigger);
    view.unmount();
    trigger.remove();
  });

  it('clears print state and restores an outside control when X closes the receipt', () => {
    const restorePrint = preservePrint();
    const trigger = document.createElement('button');
    trigger.textContent = 'Abrir corte';
    document.body.appendChild(trigger);
    let outsideActionCount = 0;
    trigger.addEventListener('click', () => { outsideActionCount += 1; });

    try {
      render(
        <CashCloseReceiptDialog
          receipt={receipt()}
          onClose={vi.fn()}
          returnFocusRef={{ current: trigger }}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(document.body).toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).toBeInTheDocument();

      fireEvent.click(document.querySelector('[aria-label="Cerrar comprobante"]'));

      expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
      expect(document.body).not.toHaveClass('cash-close-receipt-printing');
      expect(document.querySelector('style[data-cash-close-receipt-print="true"]')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);
      expect(outsideActionCount).toBe(1);
    } finally {
      restorePrint();
      trigger.remove();
    }
  });

  it('returns focus to Caja heading when the receipt has no available trigger', () => {
    const view = render(
      <main aria-label="Caja">
        <h1 className="caja-page__title" tabIndex={-1}>Caja</h1>
        <CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />
      </main>
    );
    const fallbackHeading = screen.getByRole('heading', { level: 1, name: 'Caja' });

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));

    expect(fallbackHeading).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(fallbackHeading);
    view.unmount();
  });
});
