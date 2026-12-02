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
import { useAppStore } from '../../store/useAppStore';
import { isCloudSalesCancellationEnabled, isCloudSalesInventoryEnabled } from '../../services/sync/syncConstants';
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
        features
    } = data;

    const handleDismissActiveModal = useCallback(() => {
        if (!activeModal) return;

        if (activeModal === 'payment') {
            handlePaymentModalClose();
            return;
        }

        if (activeModal === 'quickCaja') {
            handleQuickCajaClose();
            return;
        }

        onClose(activeModal);
    }, [activeModal, handlePaymentModalClose, handleQuickCajaClose, onClose]);

    const dismissActiveModal = useDismissibleHistoryLayer({
        isOpen: Boolean(activeModal),
        onDismiss: handleDismissActiveModal,
        layerId: `pos-${activeModal || 'modal'}`
    });

    const licenseDetails = useAppStore(state => state.licenseDetails);
    const allowMixed = features?.activeRubros?.includes('farmacia')
        && import.meta.env.VITE_ENABLE_CLOUD_CASHIER_SALES === 'true'
        && isCloudSalesCancellationEnabled(licenseDetails)
        && isCloudSalesInventoryEnabled(licenseDetails)
        && globalThis.navigator?.onLine !== false;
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
                show={activeModal === 'payment'}
                onClose={dismissActiveModal}
                onConfirm={handleProcessOrder}
                total={total}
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
                show={activeModal === 'quickCaja'}
                onClose={dismissActiveModal}
                onConfirm={handleQuickCajaSubmit}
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
