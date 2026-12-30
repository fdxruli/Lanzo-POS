import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import OrderSummary from '../../../src/components/pos/OrderSummary';
import PaymentModal from '../../../src/components/common/PaymentModal';
import GlobalToaster from '../../../src/components/layout/GlobalToaster';
import { usePosCheckout } from '../../../src/hooks/pos/usePosCheckout';
import { useActiveOrders } from '../../../src/hooks/pos/useActiveOrders';
import { withOrderTotals } from '../../../src/services/sales/orderTotals';

const noop = () => {};
const permit = async () => true;

function Checkout({ session, product, walletOtherProduct, scenario = 'local' }) {
  const order = useActiveOrders(state => state.activeOrders.get(state.currentOrderId));
  const [activeModal, setModal] = useState(null);
  const [result, setResult] = useState('');
  const checkout = usePosCheckout({
    pos: {
      activeOrderId: order?.id, order: order?.items || [], cajaActual: session,
      verifySessionIntegrity: permit, asegurarCajaAbierta: async () => session
    },
    posSearch: { menuVisual: [product, walletOtherProduct].filter(Boolean), refreshOutOfStock: noop },
    modal: { activeModal, openModal: setModal, closeModal: () => setModal(null) },
    mobileCart: { closeCart: noop },
    prescription: { tempPrescriptionData: null, setTempPrescriptionData: noop, setPrescriptionItems: noop },
    features: { hasTables: false, hasLabFields: false },
    fetchActiveTablesCount: noop
  });
  useEffect(() => {
    globalThis.qaCheckoutUi = {
      activeModal,
      currentOrderId: useActiveOrders.getState().currentOrderId,
      paymentModalVisible: activeModal === 'payment'
    };
  }, [activeModal, order?.id]);
  return <>
    <button type="button" onClick={async () => {
      const state = useActiveOrders.getState();
      const id = state.currentOrderId || state.createOrder();
      await state.addItemToOrder(id, product);
    }}>Agregar producto QA</button>
    {scenario === 'wallet' && <button type="button" onClick={async () => {
      const state = useActiveOrders.getState();
      const id = state.currentOrderId || state.createOrder();
      await state.addItemToOrder(id, walletOtherProduct);
    }}>Agregar elegible QA</button>}
    {scenario === 'cloud' && <button type="button" onClick={async () => {
      const id = useActiveOrders.getState().createOrder('qa-customer');
      if (!id) throw new Error('No se pudo crear el pedido B mediante el store real.');
      const first = await useActiveOrders.getState().addItemToOrder(id, product);
      const second = await useActiveOrders.getState().addItemToOrder(id, product);
      if (!first?.success || !second?.success) throw new Error('No se pudieron agregar productos al pedido B.');
      const state = useActiveOrders.getState();
      const order = state.activeOrders.get(id);
      const itemQuantity = (order?.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      if (!order || state.currentOrderId !== id || itemQuantity !== 2) {
        throw new Error('El pedido B no conservó el estado actualizado del store.');
      }
      const updated = withOrderTotals({
        ...order,
        saleDiscount: { type: 'percent', value: 10, amount: 20, reason: 'Descuento QA' }
      });
      state.updateOrder(id, {
        ...updated,
        customerId: 'qa-customer',
        customer: { id: 'qa-customer', name: 'Cliente QA' }
      });
      const finalOrder = useActiveOrders.getState().activeOrders.get(id);
      const finalItemQuantity = (finalOrder?.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      if (finalItemQuantity !== 2 || Number(finalOrder.total) !== 180
          || finalOrder.customerId !== 'qa-customer') {
        throw new Error('El pedido B no conservó artículos, total y cliente tras aplicar el descuento.');
      }
      setResult('ORDER_B_READY');
    }}>Crear pedido B QA</button>}
    <OrderSummary onOpenPayment={async () => {
      const response = await checkout.handleInitiateCheckout();
      setResult(response?.code || '');
    }} />
    <PaymentModal show={activeModal === 'payment'} total={order?.total || 0} allowMixed={scenario === 'wallet'}
      onClose={() => checkout.handlePaymentModalClose()}
      onConfirm={async payment => {
        const response = await checkout.handleProcessOrder({ ...payment, sendReceipt: false });
        setResult(response?.code || (response?.success ? 'SALE_CONFIRMED' : response?.message || 'FAILED'));
      }} />
    <output aria-label="Resultado QA">{result}</output>
    <GlobalToaster />
  </>;
}

export function mountVisualCheckout({ session, product, walletOtherProduct, scenario = 'local' }) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  globalThis.mountProjectedHistory = async id => {
    const { default: SalesHistory } = await import('../../../src/components/dashboard/SalesHistory');
    const { actorRuntimeController } = await import('../../../src/services/auth/actorRuntimeController');
    const { buildSalesHistoryContextKey } = await import('../../../src/services/auth/salesPermissionPolicy');
    const { salesRepository } = await import('../../../src/services/db/sales');
    const { useAppStore } = await import('../../../src/store/useAppStore');
    actorRuntimeController.capture('reports').assertCurrent('reports');
    const sales = await salesRepository.getSalesByIds([id]);
    const context = buildSalesHistoryContextKey({ authority: actorRuntimeController.getState(),
      licenseKey: useAppStore.getState().licenseDetails.license_key });
    root.render(<MemoryRouter><SalesHistory sales={sales} source={{ mode: 'local', final: false }}
      salesHistoryContextKey={context} /></MemoryRouter>);
  };
  globalThis.mountGuidedPos = async dark => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('#status').hidden = true;
    document.querySelector('meta[name=viewport]')?.remove();
    const meta = document.createElement('meta');
    meta.name = 'viewport';
    meta.content = 'width=device-width, initial-scale=1';
    document.head.append(meta);
    await Promise.all([import('../../../src/index.css'), import('../../../src/styles/design-tokens.css'),
      import('../../../src/styles/buttons.css'), import('../../../src/styles/ui-modal.css')]);
    const { default: PosPage } = await import('../../../src/pages/PosPage');
    root.render(<MemoryRouter><PosPage /><GlobalToaster /></MemoryRouter>);
  };
  root.render(<MemoryRouter><Checkout session={session} product={product} walletOtherProduct={walletOtherProduct} scenario={scenario} /></MemoryRouter>);
}
