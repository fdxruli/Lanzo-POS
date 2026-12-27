// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  it('prints only the selected receipt and keeps operator text escaped by React', () => {
    const restorePrint = preservePrint();
    try {
      render(<CashCloseReceiptDialog receipt={receipt()} onClose={vi.fn()} />);

      expect(screen.getByText('Faltante · $5.00')).toBeVisible();
      expect(screen.getByText('<nota> & detalle')).toBeVisible();
      expect(document.querySelector('script')).not.toBeInTheDocument();
      expect(document.querySelectorAll('#cash-close-receipt-print-root')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(window.print).toHaveBeenCalledTimes(1);
      fireEvent(window, new Event('afterprint'));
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
    } finally {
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
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver resultado' }));
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenLastCalledWith({ keepVisible: true });
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    expect(document.activeElement).toBe(trigger);
    view.unmount();
    trigger.remove();
  });
});
