// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePos } from '../../../hooks/pos/usePos';
import { useActiveOrders } from '../../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../../store/useAppStore';
import PosPageContent from '../PosPageContent';

const fixture = vi.hoisted(() => ({ confirm: vi.fn(), pharmacy: true, cloudCash: true }));
vi.mock('../../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => ({ activeRubros: fixture.pharmacy ? ['farmacia'] : [] })
}));
vi.mock('../../../hooks/pos/usePosPage', () => ({
  usePosPage: () => ({ order: [], total: 150, isCloudCash: fixture.cloudCash })
}));
vi.mock('../../../hooks/pos/usePosSearch', () => ({
  usePosSearch: () => ({ menuVisual: [], categories: [] })
}));
vi.mock('../../../hooks/pos/useActiveTablesCount', () => ({ useActiveTablesCount: () => ({}) }));
vi.mock('../../../hooks/pos/usePrescriptionFlow', () => ({ usePrescriptionFlow: () => ({}) }));
vi.mock('../../../hooks/pos/useTableManagement', () => ({ useTableManagement: () => ({}) }));
vi.mock('../../../hooks/pos/useLayawayFlow', () => ({ useLayawayFlow: () => ({}) }));
vi.mock('../../../hooks/pos/usePosCheckout', () => ({
  usePosCheckout: ({ modal }) => ({
    handleInitiateCheckout: () => modal.openModal('payment'),
    handleProcessOrder: fixture.confirm,
    getPaymentModalOwner: () => null,
    getCheckoutModalOwner: () => null,
    isCurrentPaymentAttempt: () => true
  })
}));
vi.mock('../../../hooks/pos/useEcommercePosCheckoutGate', () => ({ useEcommercePosCheckoutGate: ({ checkout }) => checkout }));
vi.mock('../../../hooks/pos/useEcommercePosCheckoutSingleFlight', () => ({ useEcommercePosCheckoutSingleFlight: ({ checkout }) => checkout }));
vi.mock('../../../services/database', async (importOriginal) => ({
  ...(await importOriginal()),
  loadData: vi.fn().mockResolvedValue([])
}));
vi.mock('../OrderSummary', () => ({ default: () => null }));
vi.mock('../ProductMenu', () => ({ default: () => null }));
vi.mock('../MobilePosCart', () => ({ default: () => null }));
vi.mock('../PosFloatingBar', () => ({ default: () => null }));
vi.mock('../EcommercePosConversionPanel', () => ({ default: () => null }));

const setOrder = (overrides = {}) => useActiveOrders.setState({
  activeOrders: new Map([['fixture-order', { id: 'fixture-order', items: [], ...overrides }]]),
  currentOrderId: 'fixture-order',
  loadOrdersFromDB: vi.fn().mockResolvedValue(undefined)
});
const license = {
  license_key: 'fixture-only',
  features: Object.fromEntries([
    'cloud_pos_sync', 'cloud_products_sync', 'cloud_sales_sync_base', 'cloud_cash_sync',
    'cloud_sales_cashier', 'cloud_sales_inventory', 'cloud_sales_cancellations'
  ].map((feature) => [feature, true]))
};

function Pos() {
  const pos = usePos();
  return <>
    <button type="button" onClick={pos.actions.handleInitiateCheckout}>Cobrar</button>
    <PosPageContent {...pos} />
  </>;
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_CLOUD_CASHIER_SALES', 'true');
  fixture.confirm.mockReset().mockResolvedValue({ success: true });
  fixture.pharmacy = true;
  fixture.cloudCash = true;
  useAppStore.setState({ licenseDetails: license });
  setOrder();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('preserves the two tenders from the Farmacia POS and disables a selected mixed payment on disconnect', async () => {
  const user = userEvent.setup();
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  render(<Pos />);
  await user.click(screen.getByRole('button', { name: 'Cobrar' }));
  await user.click(screen.getByRole('button', { name: 'Mixto' }));
  const confirm = screen.getByRole('button', { name: 'Confirmar Pago' });
  await user.type(screen.getByLabelText('Efectivo aplicado'), '50');
  await user.type(screen.getByLabelText('Efectivo recibido'), '60');
  expect(confirm).toBeDisabled();
  await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '100');
  expect(confirm).toBeEnabled();
  online.mockReturnValue(false);
  fireEvent(window, new Event('offline'));
  expect(confirm).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Mixto' })).toBeNull();
  online.mockReturnValue(true);
  fireEvent(window, new Event('online'));
  await user.click(confirm);
  expect(fixture.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ordinaryCloudMixed: true,
    payments: [
      { method: 'cash', amount: '50', receivedAmount: '60', changeAmount: '10' },
      { method: 'card', amount: '100', receivedAmount: '100', changeAmount: '0' }
    ]
  }), null);
  act(() => useAppStore.setState({ licenseDetails: { ...license, features: { ...license.features, cloud_sales_inventory: false } } }));
  expect(screen.queryByRole('button', { name: 'Mixto' })).toBeNull();
});

it.each([
  ['otro giro', () => { fixture.pharmacy = false; }],
  ['caja Local', () => { fixture.cloudCash = false; }],
  ['flag apagado', () => vi.stubEnv('VITE_ENABLE_CLOUD_CASHIER_SALES', 'false')],
  ['sin entitlement de cancelación', () => useAppStore.setState({ licenseDetails: { ...license, features: { ...license.features, cloud_sales_cancellations: false } } })],
  ['pedido online', () => setOrder({ origin: 'ecommerce' })],
  ['mesa', () => setOrder({ tableData: 'Mesa 1' })],
  ['orden de mesa sin nombre', () => setOrder({ orderType: 'table' })]
])('oculta Mixto en %s', async (_label, configure) => {
  configure();
  render(<Pos />);
  await userEvent.click(screen.getByRole('button', { name: 'Cobrar' }));
  expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Mixto' })).toBeNull();
});

it('sends only electronic tenders and rejects an invalid total', async () => {
  const user = userEvent.setup();
  render(<Pos />);
  await user.click(screen.getByRole('button', { name: 'Cobrar' }));
  await user.click(screen.getByRole('button', { name: 'Mixto' }));
  await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '100');
  const transfer = screen.getByLabelText('Transferencia', { selector: 'input' });
  await user.type(transfer, '51');
  const confirm = screen.getByRole('button', { name: 'Confirmar Pago' });
  expect(confirm).toBeDisabled();
  await user.clear(transfer);
  await user.type(transfer, '50');
  await user.click(confirm);
  expect(fixture.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ordinaryCloudMixed: true,
    changeAmount: '0',
    payments: [
      { method: 'card', amount: '100', receivedAmount: '100', changeAmount: '0' },
      { method: 'transfer', amount: '50', receivedAmount: '50', changeAmount: '0' }
    ]
  }), null);
});
