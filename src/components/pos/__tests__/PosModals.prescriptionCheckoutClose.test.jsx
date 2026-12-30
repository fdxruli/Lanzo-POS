// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ historyDismiss: null }));

vi.mock('../TablesView', () => ({ default: () => null }));
vi.mock('../SplitBillModal', () => ({ default: () => null }));
vi.mock('../../scanner/ScannerModal', () => ({ default: () => null }));
vi.mock('../../common/PaymentModal', () => ({ default: () => null }));
vi.mock('../../common/QuickCajaModal', () => ({ default: () => null }));
vi.mock('../LayawayModal', () => ({ default: () => null }));
vi.mock('../../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: ({ onDismiss }) => {
    mocks.historyDismiss = onDismiss;
    return onDismiss;
  }
}));

import PosModals from '../PosModals';

afterEach(() => cleanup());

describe('PosModals prescription checkout close', () => {
  const renderPrescriptionModal = ({ handlePaymentModalClose, onClose }) => render(
    <PosModals
      activeModal="prescription"
      onClose={onClose}
      handlers={{
        handleProcessOrder: vi.fn(),
        handlePaymentModalClose,
        handleConfirmSplitBill: vi.fn(),
        handleQuickCajaSubmit: vi.fn(),
        handleQuickCajaClose: vi.fn(),
        handlePrescriptionConfirm: vi.fn(),
        handleConfirmLayaway: vi.fn(),
        handleLoadOpenOrder: vi.fn(),
        handleQuickTableAction: vi.fn(),
        fetchActiveTablesCount: vi.fn(),
        handleAnnulKitchenRejectedOrder: vi.fn()
      }}
      data={{
        order: [{ id: 'controlled-product', quantity: 1 }],
        total: 65,
        saleDiscount: null,
        customer: null,
        prescriptionItems: [{ id: 'controlled-product', name: 'Producto controlado', quantity: 1 }],
        cajaActual: null,
        aperturaPendiente: null,
        cashActor: null,
        isCloudCashReadOnly: false,
        activeOrderId: 'order-1',
        tableName: '',
        features: { hasTables: false }
      }}
    />
  );

  it('routes prescription cancellation through the guarded checkout release handler', () => {
    const handlePaymentModalClose = vi.fn();
    const onClose = vi.fn();

    renderPrescriptionModal({ handlePaymentModalClose, onClose });

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    expect(handlePaymentModalClose).toHaveBeenCalledWith({ modalName: 'prescription' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('routes history-layer dismissal through the guarded checkout release handler', () => {
    const handlePaymentModalClose = vi.fn();
    const onClose = vi.fn();
    renderPrescriptionModal({ handlePaymentModalClose, onClose });

    act(() => mocks.historyDismiss());

    expect(handlePaymentModalClose).toHaveBeenCalledWith({ modalName: 'prescription' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
