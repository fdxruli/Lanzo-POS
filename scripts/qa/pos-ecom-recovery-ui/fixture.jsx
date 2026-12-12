import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import EcommerceOrdersPage from '../../../src/pages/EcommerceOrdersPage';
import MessageModal from '../../../src/components/common/MessageModal';
import { useAppStore } from '../../../src/store/useAppStore';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/styles/ui-modal.css';
import '../../../src/pages/EcommerceOrdersPage.css';

if (location.hostname !== '127.0.0.1') throw new Error('Synthetic fixture requires loopback');
const scenario = new URLSearchParams(location.search).get('scenario') || 'protected';
const id = '11111111-1111-4111-8111-111111111111';
const order = {
  id, code: 'EC-00000208', status: scenario === 'converted' ? 'converted_to_sale' : 'accepted',
  fulfillmentMethod: 'pickup', customer: { name: 'Cliente de prueba', phone: '9610000000', address: 'Calle Central 123' },
  totals: { subtotal: 40, total: 40, currency: 'MXN' }, payment: { status: 'pending' },
  timestamps: { createdAt: '2026-12-12T12:00:00Z' },
  items: [{ id: '1', productName: 'Producto de prueba', quantity: 1, unitPrice: 40, lineTotal: 40 }], events: [],
  posDraft: { status: 'prepared', draftId: `ecom-${id}`, expiresAt: '2020-01-01T00:00:00Z' },
  stockReservation: { status: 'expired' }, fulfillment: { status: 'accepted', internalStatus: 'accepted', version: 3, updatedAt: '2026-12-12T12:00:00Z', paymentRegistered: scenario === 'converted', publicMessage: 'Pedido en preparación' }
};
if (scenario === 'protected') order.financialStatus = { financialState: 'review_protected', reviewProtected: true, reservationState: 'expired', reviewGeneration: 'generation-11111111-2222-3333-4444-555555555555', review: { state: 'review_protected' } };
if (scenario === 'pending') order.financialStatus = { financialState: 'sale_confirmed_pending_reconciliation', reconciliationAuthorized: true, reservationState: 'expired', saleFolio: 'V-000066', salePaymentStatus: 'paid', saleTotal: 25, operationState: 'completed' };
if (scenario === 'converted') {
  order.posConversion = { status: 'completed', convertedSaleId: 'sale-original' };
  order.financialStatus = { financialState: 'converted_sale', reservationState: 'expired', saleFolio: 'V-000066', salePaymentStatus: 'paid', saleTotal: 25 };
}
globalThis.__posUiFixtureOrder = order;
const noOp = async () => ({ success: true });
useAppStore.setState({ licenseDetails: { license_key: 'synthetic-license', features: { ecommerce_order_inbox: true } },
  currentDeviceRole: 'admin', currentStaffUser: null, ecommerceOrders: [],
  ecommerceOrderCounts: { total: 0 }, ecommerceOrdersFilter: 'all', ecommerceOrdersPagination: { limit: 50, offset: 0, hasMore: false },
  selectedEcommerceOrder: order, selectedEcommerceOrderRequestId: id, selectedEcommerceOrderLoading: false,
  selectedEcommerceOrderLicenseIdentity: 'synthetic-license', selectedEcommerceOrderActorIdentity: 'synthetic-admin',
  loadEcommerceOrders: noOp, refreshEcommerceOrders: noOp });
createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/pedidos-online']}><EcommerceOrdersPage /><MessageModal /></MemoryRouter>);
