import React from 'react';
import { createRoot } from 'react-dom/client';
import { OrderDetail } from '../../../src/pages/EcommerceOrdersPage';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/pages/EcommerceOrdersPage.css';
const id = '11111111-1111-4111-8111-111111111111';
const order = {
 id, code: 'EC-00000208', status: 'accepted', fulfillmentMethod: 'pickup',
 customer: { name: 'Cliente de prueba', phone: '9610000000', address: 'Calle Central 123' },
 totals: { subtotal: 40, total: 40, currency: 'MXN' }, payment: { status: 'pending' },
 timestamps: { createdAt: '2026-12-12T12:00:00Z' },
 items: [{ id: '1', productName: 'Producto de prueba', quantity: 1, unitPrice: 40, lineTotal: 40 }], events: [],
 posDraft: { status: 'prepared', draftId: `ecom-${id}` }, stockReservation: { status: 'expired' },
 financialStatus: { financialState: 'review_protected', reviewProtected: true, reservationState: 'expired',
   reviewGeneration: 'generation-11111111-2222-3333-4444-555555555555', review: { state: 'review_protected' } }
};
createRoot(document.getElementById('root')).render(<OrderDetail order={order} canPrepareInPos isAdmin
 financialVerification={{ message: 'Resultado de consulta con identificador largo: 11111111-2222-3333-4444-555555555555', queriedAt: '2026-12-12T12:00:00Z' }}
 onClose={() => {}} onRestoreReview={() => {}} onVerifyFinancialState={() => {}} />);
