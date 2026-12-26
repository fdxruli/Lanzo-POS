import React from 'react';
import { createRoot } from 'react-dom/client';
import SalesHistory from '../../../src/components/dashboard/SalesHistory';
import { createHistoricalReceiptService } from '../../../src/services/reports/historicalReceiptService';
import '../../../src/index.css';

const lines = Array.from({ length: 18 }, (_, index) => ({
  name: `Producto sintético ${String(index + 1).padStart(2, '0')}`,
  quantity: index === 0 ? '1.25' : '1',
  unit: index === 0 ? 'kg' : 'pieza',
  unitPrice: '10.00',
  total: index === 0 ? '12.50' : '10.00',
  discount: '0.00',
  tax: '0.00'
}));
const sale = {
  id: 'qa-sale-synthetic-108',
  status: 'closed',
  timestamp: '2026-10-02T16:20:00.000Z',
  businessNameSnapshot: 'Abarrotes Muse — DEMO',
  currency: 'MXN',
  posFolio: 'POS-DEMO-108',
  folio: 'FIN-DEMO-108',
  salesChannel: 'local',
  total: '182.50',
  subtotal: '182.50',
  discount: '0.00',
  taxTotal: '0.00',
  paymentMethod: 'mixed',
  items: lines,
  payments: [
    { method: 'cash', amount: '100.00', receivedAmount: '100.00', changeAmount: '0.00' },
    { method: 'card', amount: '82.50' }
  ]
};
const context = {
  contextKey: 'receipt-qa-synthetic-context-v1',
  scope: 'mine',
  businessName: sale.businessNameSnapshot,
  businessTimezone: 'America/Mexico_City'
};
const service = createHistoricalReceiptService({
  authority: { capture: () => ({ assertCurrent: () => true }) },
  getContext: () => context,
  localSales: { getSalesByIds: async (ids) => ids.includes(sale.id) ? [sale] : [] },
  cloudReports: { getSalesFinalHistory: async () => { throw new Error('synthetic Free Local harness must not call Cloud'); } }
});

function Harness() {
  const [theme, setTheme] = React.useState('light');
  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return <>
    <main style={{ minHeight: '100vh', padding: 20 }}>
      <h1>Ventas sintéticas de QA</h1>
      <button type="button" onClick={() => setTheme((current) => current === 'light' ? 'dark' : 'light')}>Cambiar tema</button>
      <SalesHistory
        sales={[sale]}
        source={{ mode: 'local', final: false, stale: false }}
        businessName={sale.businessNameSnapshot}
        businessTimezone={context.businessTimezone}
        salesHistoryContextKey={context.contextKey}
        historicalReceiptService={service}
        canManageRefunds={false}
      />
    </main>
  </>;
}

createRoot(document.getElementById('root')).render(<Harness />);
