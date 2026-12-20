import { useCallback, useRef } from 'react';
import { useActiveOrders } from './useActiveOrders';
import { showMessageModal } from '../../services/utils';
import { buildCheckoutTargetChangedResult } from './checkoutTargetIdentity';

const getCurrentOrder = () => {
  const state = useActiveOrders.getState();
  return state.currentOrderId ? state.activeOrders.get(state.currentOrderId) || null : null;
};

const getOrderById = (orderId) => useActiveOrders.getState().activeOrders.get(orderId) || null;

const isEcommerceOrder = (order) => order?.origin === 'ecommerce';

const ecommerceCheckoutRuntimeUnavailable = () => {
  const message = 'No se cargaron las protecciones online del cobro ecommerce. El pedido permanece protegido y no se iniciará otro cobro.';
  showMessageModal(message, null, { type: 'warning' });
  return {
    success: false,
    code: 'ECOMMERCE_POS_RUNTIME_LOAD_FAILED',
    message,
    preserveEcommerceReservation: true
  };
};

export function useEcommercePosCheckoutGate({ checkout }) {
  const checkoutRef = useRef(checkout);
  checkoutRef.current = checkout;
  const runtimeModulePromise = useRef(null);
  const paymentFlightsRef = useRef(new Map());

  const loadRuntime = useCallback(() => {
    if (!runtimeModulePromise.current) {
      runtimeModulePromise.current = import('./useEcommercePosCheckoutGateRuntime')
        .catch((error) => {
          runtimeModulePromise.current = null;
          throw error;
        });
    }
    return runtimeModulePromise.current;
  }, []);

  const runEcommerceCheckout = useCallback(async (method, args) => {
    try {
      const { createEcommercePosCheckoutGate } = await loadRuntime();
      const runtime = createEcommercePosCheckoutGate({ checkout: checkoutRef.current });
      return await runtime[method](...args);
    } catch {
      return ecommerceCheckoutRuntimeUnavailable();
    }
  }, [loadRuntime]);

  const handleInitiateCheckout = useCallback(async (options) => {
    const expectedOrderId = options?.expectedOrderId;
    const order = expectedOrderId ? getOrderById(expectedOrderId) : getCurrentOrder();
    if (!isEcommerceOrder(order)) {
      if (options?.expectedOrigin === 'ecommerce' || expectedOrderId) {
        return buildCheckoutTargetChangedResult({ expectedOrigin: 'ecommerce' });
      }
      return options === undefined
        ? checkout.handleInitiateCheckout()
        : checkout.handleInitiateCheckout(options);
    }
    return runEcommerceCheckout('handleInitiateCheckout', [options]);
  }, [checkout, runEcommerceCheckout]);

  const handleProcessOrder = useCallback((paymentData, paymentOwner = null) => {
    const order = getCurrentOrder();
    if (!isEcommerceOrder(order)) {
      return checkout.handleProcessOrder(paymentData, false, null, paymentOwner);
    }

    const flightKey = [
      order.id,
      order.ecommerceConversionAttemptId || '',
      paymentOwner?.expectedCheckoutAttemptId || ''
    ].join(':');
    const existing = paymentFlightsRef.current.get(flightKey);
    if (existing) return existing;

    const flight = runEcommerceCheckout('handleProcessOrder', [paymentData, paymentOwner])
      .finally(() => {
        if (paymentFlightsRef.current.get(flightKey) === flight) {
          paymentFlightsRef.current.delete(flightKey);
        }
      });
    paymentFlightsRef.current.set(flightKey, flight);
    return flight;
  }, [checkout, runEcommerceCheckout]);

  const runCloseHandler = useCallback((method, canonicalHandler, closeArgs) => {
    const order = getCurrentOrder();
    if (!isEcommerceOrder(order) || order.ecommerceConvertedSaleId) {
      return canonicalHandler(...closeArgs);
    }
    return runEcommerceCheckout(method, closeArgs);
  }, [runEcommerceCheckout]);

  const handlePaymentModalClose = useCallback((...closeArgs) => (
    runCloseHandler('handlePaymentModalClose', checkout.handlePaymentModalClose, closeArgs)
  ), [checkout.handlePaymentModalClose, runCloseHandler]);

  const handleQuickCajaClose = useCallback((...closeArgs) => (
    runCloseHandler('handleQuickCajaClose', checkout.handleQuickCajaClose, closeArgs)
  ), [checkout.handleQuickCajaClose, runCloseHandler]);

  const submitCashOpening = checkout.handleQuickCajaSubmit;
  const handleQuickCajaSubmit = useCallback((...args) => (
    isEcommerceOrder(getCurrentOrder())
      ? runEcommerceCheckout('handleQuickCajaSubmit', args)
      : submitCashOpening(...args)
  ), [submitCashOpening, runEcommerceCheckout]);

  return {
    ...checkout,
    handleInitiateCheckout,
    handleProcessOrder,
    handlePaymentModalClose,
    handleQuickCajaClose,
    handleQuickCajaSubmit
  };
}
