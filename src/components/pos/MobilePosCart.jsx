// src/components/pos/MobilePosCart.jsx
import PropTypes from 'prop-types';
import { lazy, Suspense } from 'react';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import OrderSummary from './OrderSummary';

const EcommercePosConversionPanel = lazy(() => import('./EcommercePosConversionPanel'));

const currentOrderSelector = (state) => (
    state.currentOrderId ? state.activeOrders.get(state.currentOrderId) || null : null
);

export default function MobilePosCart(props) {
    const currentOrder = useActiveOrders(currentOrderSelector);
    const isEcommerceDraft = currentOrder?.origin === 'ecommerce';

    if (!props.isOpen) return null;

    return (
        <div className="modal mobile-pos-cart-modal" style={{ display: 'flex', zIndex: 'var(--z-modal-base)', alignItems: 'flex-end' }} onClick={props.onClose}>
            <div className="modal-content" style={{ borderRadius: '20px 20px 0 0', width: '100%', height: '85vh', maxWidth: '100%', padding: '0', animation: 'slideUp 0.3s ease-out', overflow: 'hidden' }} onClick={(event) => event.stopPropagation()}>
                <div className={`mobile-pos-cart-stack${props.showRestaurantActions ? ' mobile-pos-cart-stack--restaurant' : ''}${isEcommerceDraft ? ' mobile-pos-cart-stack--ecommerce' : ''}`}>
                    <OrderSummary
                        checkoutPresentation={props.checkoutPresentation}
                        onOpenPayment={props.onOpenPayment}
                        onOpenSplit={props.onOpenSplit}
                        isMobileModal={true}
                        onClose={props.onClose}
                        onOpenLayaway={props.onOpenLayaway}
                        showRestaurantActions={props.showRestaurantActions}
                        canSplitOrder={props.canSplitOrder}
                        onSaveOpenOrder={props.onSaveOpenOrder}
                        onOpenTables={props.onOpenTables}
                        activeTablesCount={props.activeTablesCount}
                        kitchenRejectedOpenCount={props.kitchenRejectedOpenCount}
                    />
                    {isEcommerceDraft && (
                        <Suspense fallback={null}>
                            <EcommercePosConversionPanel
                                order={currentOrder}
                                onCheckout={props.onOpenPayment}
                                onDraftRemoved={props.onClose}
                                isPaymentModalOpen={props.isPaymentModalOpen}
                                paymentModalOwner={props.paymentModalOwner}
                            />
                        </Suspense>
                    )}
                </div>
            </div>
        </div>
    );
}

MobilePosCart.propTypes = {
    isOpen: PropTypes.bool.isRequired,
    isPaymentModalOpen: PropTypes.bool,
    checkoutPresentation: PropTypes.object,
    paymentModalOwner: PropTypes.shape({
        expectedOrderId: PropTypes.string,
        expectedCheckoutAttemptId: PropTypes.string
    }),
    onClose: PropTypes.func.isRequired,
    onOpenPayment: PropTypes.func.isRequired,
    onOpenSplit: PropTypes.func.isRequired,
    onOpenLayaway: PropTypes.func.isRequired,
    onSaveOpenOrder: PropTypes.func,
    onOpenTables: PropTypes.func.isRequired,
    showRestaurantActions: PropTypes.bool.isRequired,
    canSplitOrder: PropTypes.bool.isRequired,
    activeTablesCount: PropTypes.number.isRequired,
    kitchenRejectedOpenCount: PropTypes.number.isRequired
};
