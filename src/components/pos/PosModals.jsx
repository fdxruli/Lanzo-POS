// src/components/pos/PosModals.jsx
import { useCallback } from 'react';
import PropTypes from 'prop-types';
import TablesView from './TablesView';
import SplitBillModal from './SplitBillModal';
import ScannerModal from '../scanner/ScannerModal';
import PaymentModal from '../common/PaymentModal';
import QuickCajaModal from '../common/QuickCajaModal';
import PrescriptionModal from './PrescriptionModal';
import LayawayModal from './LayawayModal';
import { useDismissibleHistoryLayer } from '../../hooks/useDismissibleHistoryLayer';

export default function PosModals({
    activeModal,
    onClose,
    handlers,
    data
}) {
    const {
        handleProcessOrder,
        handlePaymentModalClose,
        handleConfirmSplitBill,
        handleQuickCajaSubmit,
        handleQuickCajaClose,
        handlePrescriptionConfirm,
        handleConfirmLayaway,
        handleLoadOpenOrder,
        handleQuickTableAction,
        fetchActiveTablesCount,
        handleAnnulKitchenRejectedOrder
    } = handlers;

    const {
        order,
        allowMixed = false,
        total,
        saleDiscount,
        customer,
        prescriptionItems,
        cajaActual,
        aperturaPendiente,
        cashActor,
        isCloudCashReadOnly,
        activeOrderId,
        tableName,
        paymentModalOwner,
        checkoutModalOwner,
        features
    } = data;

    const handleDismissActiveModal = useCallback((owner = paymentModalOwner) => {
        if (!activeModal) return;

        if (activeModal === 'payment') {
            return handlePaymentModalClose(owner || {});
        }

        if (activeModal === 'quickCaja') {
            handleQuickCajaClose(checkoutModalOwner || {});
            return;
        }

        if (activeModal === 'prescription') {
            handlePaymentModalClose({ modalName: 'prescription' });
            return;
        }

        onClose(activeModal);
    }, [activeModal, handlePaymentModalClose, handleQuickCajaClose, onClose, paymentModalOwner, checkoutModalOwner]);

    const dismissActiveModal = useDismissibleHistoryLayer({
        isOpen: Boolean(activeModal),
        onDismiss: handleDismissActiveModal,
        layerId: `pos-${activeModal || 'modal'}`
    });

    const quickCajaResponsibleName = cashActor?.responsibleName || cashActor?.displayName || '';
    const lockQuickCajaResponsible = Boolean(cashActor?.isStaff && quickCajaResponsibleName);

    return (
        <>
            {features?.hasTables && (
                <TablesView
                    show={activeModal === 'tables'}
                    onClose={dismissActiveModal}
                    onSelectOrder={handleLoadOpenOrder}
                    onCheckoutOrder={(order) => handleQuickTableAction(order, 'checkout')}
                    onSplitOrder={(order) => handleQuickTableAction(order, 'split')}
                    onAfterTablesLoad={fetchActiveTablesCount}
                    onAnnulKitchenRejectedOrder={handleAnnulKitchenRejectedOrder}
                />
            )}

            <ScannerModal
                show={activeModal === 'scanner'}
                onClose={dismissActiveModal}
            />

            <PaymentModal
                key={paymentModalOwner ? `${paymentModalOwner.expectedOrderId}:${paymentModalOwner.expectedCheckoutAttemptId}` : 'payment-unowned'}
                show={activeModal === 'payment'}
                onClose={handleDismissActiveModal}
                onConfirm={handleProcessOrder}
                total={total}
                checkoutOwner={paymentModalOwner}
                allowMixed={Boolean(allowMixed && !tableName)}
            />

            <SplitBillModal
                show={activeModal === 'split'}
                onClose={dismissActiveModal}
                order={order}
                total={total}
                saleDiscount={saleDiscount}
                isCajaOpen={Boolean(cajaActual && cajaActual.estado === 'abierta')}
                orderId={activeOrderId}
                tableName={tableName}
                onConfirm={handleConfirmSplitBill}
            />

            <QuickCajaModal
                key={checkoutModalOwner ? `quick-caja:${checkoutModalOwner.expectedOrderId}:${checkoutModalOwner.expectedCheckoutAttemptId}` : 'cash-opening'}
                show={activeModal === 'quickCaja'}
                onClose={dismissActiveModal}
                onConfirm={(opening) => handleQuickCajaSubmit(opening, checkoutModalOwner)}
                suggestedAmount={aperturaPendiente?.montoSugerido || '0'}
                responsibleName={quickCajaResponsibleName}
                lockResponsible={lockQuickCajaResponsible}
                readOnly={Boolean(aperturaPendiente?.readOnly || isCloudCashReadOnly)}
            />

            <PrescriptionModal
                show={activeModal === 'prescription'}
                onClose={dismissActiveModal}
                onConfirm={handlePrescriptionConfirm}
                itemsRequiringPrescription={prescriptionItems}
            />

            <LayawayModal
                show={activeModal === 'layaway'}
                onClose={dismissActiveModal}
                onConfirm={handleConfirmLayaway}
                total={total}
                customer={customer}
            />
        </>
    );
}

PosModals.propTypes = {
    activeModal: PropTypes.oneOf(['scanner', 'payment', 'quickCaja', 'prescription', 'layaway', 'tables', 'split', null]),
    onClose: PropTypes.func.isRequired,
    handlers: PropTypes.shape({
        handleProcessOrder: PropTypes.func.isRequired,
        handlePaymentModalClose: PropTypes.func.isRequired,
        handleConfirmSplitBill: PropTypes.func.isRequired,
        handleQuickCajaSubmit: PropTypes.func.isRequired,
        handleQuickCajaClose: PropTypes.func.isRequired,
        handlePrescriptionConfirm: PropTypes.func.isRequired,
        handleConfirmLayaway: PropTypes.func.isRequired,
        handleLoadOpenOrder: PropTypes.func.isRequired,
        handleQuickTableAction: PropTypes.func.isRequired,
        fetchActiveTablesCount: PropTypes.func,
        handleAnnulKitchenRejectedOrder: PropTypes.func
    }).isRequired,
    data: PropTypes.shape({
        order: PropTypes.array.isRequired,
        total: PropTypes.number.isRequired,
        saleDiscount: PropTypes.object,
        customer: PropTypes.object,
        prescriptionItems: PropTypes.array.isRequired,
        cajaActual: PropTypes.object,
        aperturaPendiente: PropTypes.shape({
            montoSugerido: PropTypes.string,
            readOnly: PropTypes.bool
        }),
        cashActor: PropTypes.object,
        isCloudCashReadOnly: PropTypes.bool,
        activeOrderId: PropTypes.string,
        tableName: PropTypes.string,
        features: PropTypes.object.isRequired
    }).isRequired
};
