// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const io = vi.hoisted(() => ({
  local: vi.fn(), summary: vi.fn(), history: vi.fn(), loyalty: vi.fn(), assertCurrent: vi.fn(),
  actor: { status: 'granted', actorKey: 'admin:qa', actorId: 'admin', actorType: 'admin', sessionId: 'session', generation: 1, permissions: ['*'], tenant: { opaqueId: 'tenant-a', databaseName: 'tenant_a' } },
  app: { licenseDetails: { license_id: 'license-a', license_key: 'license-a' }, companyProfile: { id: 'business-a' } }
}));
vi.mock('../../../services/database', () => ({ queryByIndex: io.local, STORES: { SALES: 'sales' } }));
vi.mock('../../../services/customerCredit/customerCreditRepository', () => ({ customerCreditRepository: { getCustomerCreditSummary: io.summary } }));
vi.mock('../../../services/reports/reportsRepository', () => ({ reportsRepository: { getSalesFinalHistory: io.history } }));
vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({ getLoyaltyCustomerSummary: io.loyalty }));
vi.mock('../../../services/customerMessaging', () => import('../../../services/customerMessaging/normalizers'));
vi.mock('../../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => io.actor }));
vi.mock('../../../services/auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: () => ({ assertCurrent: io.assertCurrent }) } }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: (selector) => selector(io.app) }));
import PurchaseHistoryModal from '../PurchaseHistoryModal';

const credit = { id: 'cloud-note', local_sale_id: 'local-note', original_balance_due: 60, assigned_payments_total: 5, current_balance_due: 55, credit_allocation_status: 'reconciled', amount_paid: 40 };
const sale = { id: 'sal_mx6svdjj_9c6d268d', cloudSaleId: 'sal_mx6svdjj_9c6d268d', posFolio: 'FM-01-000044', folio: 'V-000044', total: 81, paymentMethod: 'cash', paymentStatus: 'paid', status: 'closed', timestamp: '2026-12-01T12:00:00Z', items: [{ id: 'item', name: 'Producto QA', quantity: 1, line_total: 81 }] };
const creditSale = { id: 'cloud-note', cloudSaleId: 'cloud-note', posFolio: 'FM-01-000045', total: 100, paymentMethod: 'mixed_credit', paymentStatus: 'partial', status: 'closed', timestamp: '2026-12-01T11:00:00Z', items: [] };
const page = (filters, rows = [], extra = {}) => ({ success: true, rows, raw: { success: true, rows: rows.map((row) => ({ ...row, customer_id: row.customer_id ?? filters.customerId })), date_range: { date_from: filters.dateFrom, date_to: filters.dateTo }, total_count: rows.length, limit: 500, has_more: false, offset: filters.offset, scope: filters.scope, ...extra } });
const creditSummary = (overrides = {}) => ({
  success: true,
  customer: { debt: 55 },
  sale_allocation_version: 1,
  sale_balances_authoritative: true,
  sale_allocation_status: 'reconciled',
  credit_sales: [credit],
  ledger_entries: [{ id: 'l1', type: 'ABONO', amount: -5 }],
  ledger_reconciliation_complete: false,
  ...overrides
});
const props = { show: true, isCloudCredit: true, customer: { id: 'c', name: 'Cliente', debt: 999 }, onClose: vi.fn() };
beforeEach(() => {
  io.actor = { status: 'granted', actorKey: 'admin:qa', actorId: 'admin', actorType: 'admin', sessionId: 'session', generation: 1, permissions: ['*'], tenant: { opaqueId: 'tenant-a', databaseName: 'tenant_a' } };
  io.app = { licenseDetails: { license_id: 'license-a', license_key: 'license-a' }, companyProfile: { id: 'business-a' } };
  io.local.mockResolvedValue([]);
  io.summary.mockResolvedValue(creditSummary());
  io.history.mockImplementation(async (filters) => page(filters, [sale, creditSale]));
  io.loyalty.mockResolvedValue({ success: false });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Cloud purchase history', () => {
  it('shows the remote cash sale once in Todos and Pagados, with its recorded folio and line amount', async () => {
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText('FM-01-000044')).toBeTruthy();
    expect(io.loyalty).toHaveBeenCalledWith(expect.objectContaining({ licenseKey: 'license-a', customerId: 'c' }));
    expect(io.local).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('FM-01-000044'));
    expect(screen.getByText('Producto QA', { exact: false })).toBeTruthy();
    expect(within(screen.getByText('Producto QA', { exact: false }).closest('li')).getByText(/81\.00/)).toBeTruthy();
    expect(screen.getByText(/Folio financiero: V-000044/)).toBeTruthy();
    fireEvent.click(screen.getByText('Pagados'));
    expect(screen.getAllByText('FM-01-000044')).toHaveLength(1);
    expect(screen.queryByText('FM-01-000045')).toBeNull();
  });
  it('keeps financial balances authoritative and does not duplicate a credit note', async () => {
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('FM-01-000045'));
    expect(screen.getAllByText('FM-01-000045')).toHaveLength(1);
    expect(screen.getByText('Fiado original:').nextElementSibling.textContent).toContain('60.00');
    expect(screen.getByText('Abonos posteriores asignados:').nextElementSibling.textContent).toContain('5.00');
    expect(screen.getByText('Saldo vigente:').nextElementSibling.textContent).toContain('55.00');
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toContain('55.00');
    expect(screen.getByText(/ledger histórico no está completo/)).toBeTruthy();
  });
  it('keeps a credit note in a checking state until its separate financial summary resolves', async () => {
    let resolveSummary;
    io.summary.mockReturnValue(new Promise((resolve) => { resolveSummary = resolve; }));
    render(<PurchaseHistoryModal {...props} customer={{ ...props.customer, debt: 0 }} />);
    const saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    expect(saleButton.textContent).toContain('Verificando conciliación');
    expect(saleButton.textContent).not.toContain('Sin conciliar por nota');
    await act(async () => resolveSummary(creditSummary({
      customer: { debt: 0 },
      credit_sales: [{ ...credit, original_balance_due: 30, assigned_payments_total: 30, current_balance_due: 0, amount_paid: 10 }]
    })));
    await waitFor(() => expect(saleButton.textContent).toContain('Liquidada'));
    expect(saleButton.textContent).toContain('0.00');
  });
  it('distinguishes an unavailable summary from an unlinked or unreconciled note', async () => {
    let rejectSummary;
    io.summary.mockReturnValue(new Promise((_resolve, reject) => { rejectSummary = reject; }));
    render(<PurchaseHistoryModal {...props} />);
    let saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    expect(saleButton.textContent).toContain('Verificando conciliación');
    await act(async () => rejectSummary(new Error('offline')));
    expect(await screen.findByText(/No se pudo consultar el crédito/)).toBeTruthy();
    await waitFor(() => expect(saleButton.textContent).toContain('Resumen no disponible'));
    cleanup();

    io.summary.mockResolvedValue(creditSummary({ credit_sales: [] }));
    render(<PurchaseHistoryModal {...props} />);
    saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    await waitFor(() => expect(saleButton.textContent).toContain('Nota sin correspondencia'));
    cleanup();

    io.summary.mockResolvedValue(creditSummary({
      credit_sales: [{ ...credit, current_balance_due: null, credit_allocation_status: 'historical_unallocated' }]
    }));
    render(<PurchaseHistoryModal {...props} />);
    saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    await waitFor(() => expect(saleButton.textContent).toContain('Conciliación histórica insuficiente'));
  });
  it('rejects a negative current balance even when a summary labels the row reconciled', async () => {
    io.summary.mockResolvedValue(creditSummary({
      customer: { debt: 0 },
      credit_sales: [{ ...credit, current_balance_due: '-1.00', credit_allocation_status: 'reconciled' }]
    }));
    render(<PurchaseHistoryModal {...props} />);
    const saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    await waitFor(() => expect(saleButton.textContent).toContain('Conciliación histórica insuficiente'));
    expect(saleButton.textContent).not.toContain('-1.00');
  });
  it('uses per-sale reconciliation even when another customer note makes the aggregate status incomplete', async () => {
    io.summary.mockResolvedValue(creditSummary({
      sale_allocation_status: 'historical_unallocated',
      credit_sales: [{ ...credit, original_balance_due: 30, assigned_payments_total: 30, current_balance_due: 0, amount_paid: 10 }]
    }));
    render(<PurchaseHistoryModal {...props} customer={{ ...props.customer, debt: 0 }} />);
    const saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    await waitFor(() => expect(saleButton.textContent).toContain('Liquidada'));
    expect(saleButton.textContent).toContain('0.00');
  });
  it('does not treat an unreconciled historical note as paid', async () => {
    io.summary.mockResolvedValue(creditSummary({
      sale_allocation_status: 'historical_unallocated',
      credit_sales: [{ ...credit, current_balance_due: null, credit_allocation_status: 'historical_unallocated' }]
    }));
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('FM-01-000045'));
    const saleButton = screen.getByRole('button', { name: /FM-01-000045/ });
    expect(saleButton.querySelector('.info-sub')?.textContent).toContain('Conciliación histórica insuficiente');
    expect(saleButton.querySelector('.amount')?.textContent).toContain('Conciliación histórica insuficiente');
    expect(saleButton.textContent).not.toContain('Pago pendiente');
    expect(screen.getByText('Saldo vigente:').parentElement.textContent).toContain('Conciliación histórica insuficiente');
  });
  it('excludes cancelled sales from valid totals and filters while retaining traceability', async () => {
    io.history.mockImplementation(async (filters) => page(filters, [sale, creditSale, { ...creditSale, id: 'cancelled', cloudSaleId: 'cancelled', posFolio: 'CANCEL-1', total: 40, status: 'cancelled' }]));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText('CANCELADA')).toBeTruthy();
    expect(screen.getByText('Compras válidas cargadas').nextElementSibling.textContent).toContain('181.00');
    expect(screen.getByText('Ticket promedio cargado').nextElementSibling.textContent).toContain('90.50');
    fireEvent.click(screen.getByText('Fiados'));
    expect(screen.queryByText('CANCEL-1')).toBeNull();
  });
  it('loads more pages and prior periods only on request and retains partial coverage', async () => {
    io.history.mockImplementation(async (filters) => page(filters, filters.offset ? [creditSale] : [sale], { total_count: 2, limit: 1, has_more: filters.offset === 0 }));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/Período parcialmente cargado/)).toBeTruthy();
    fireEvent.click(screen.getByText('Cargar más del período'));
    expect(await screen.findByText('FM-01-000045')).toBeTruthy();
    expect(io.history.mock.calls[1][0].offset).toBe(1);
    fireEvent.click(await screen.findByText('Consultar período anterior'));
    await waitFor(() => expect(io.history).toHaveBeenCalledTimes(3));
    expect(io.history.mock.calls[2][0].dateTo).toBe(io.history.mock.calls[0][0].dateFrom);
    expect(screen.getByText(/períodos anteriores sin consultar/)).toBeTruthy();
  });
  it('distinguishes failed, rate limited and incomplete responses from empty history', async () => {
    io.history.mockRejectedValueOnce(new Error('REPORT_RATE_LIMITED')).mockImplementationOnce(async (filters) => ({ success: true, rows: [], raw: { scope: filters.scope, date_range: { date_from: filters.dateFrom, date_to: filters.dateTo } } }));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/Demasiadas consultas/)).toBeTruthy();
    expect(screen.queryByText(/Sin transacciones confirmadas/)).toBeNull();
    fireEvent.click(screen.getByText('Reintentar'));
    expect(await screen.findByText(/No se pudo consultar el historial comercial/)).toBeTruthy();
    expect(screen.queryByText(/Sin transacciones confirmadas/)).toBeNull();
  });
  it('keeps wallet and commercial history recovery controls independent', async () => {
    io.history.mockRejectedValueOnce(new Error('REPORT_CACHE_UNAVAILABLE'))
      .mockImplementationOnce(async (filters) => page(filters, [sale, creditSale]));
    io.loyalty.mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({
        success: true, available: true, program_status: 'active', unit_code: 'MXN',
        spendable_balance: '4.00', deficit_balance: '0.00', entries: []
      });
    render(<PurchaseHistoryModal {...props} />);

    const walletRetry = await screen.findByRole('button', { name: 'Reintentar consulta del monedero' });
    const historyRetry = screen.getByRole('button', { name: 'Reintentar' });
    expect(screen.getByText(/No se pudo consultar el monedero/)).toBeTruthy();
    fireEvent.click(historyRetry);
    expect(await screen.findByText('FM-01-000044')).toBeTruthy();
    expect(screen.getByText(/No se pudo consultar el monedero/)).toBeTruthy();

    fireEvent.click(walletRetry);
    expect(await screen.findByText(/Estado del programa:/)).toHaveTextContent('Activo');
    expect(screen.getByText('FM-01-000044')).toBeTruthy();
  });
  it('uses mine scope for ordinary staff and makes no commercial request without reports permission', async () => {
    io.actor = { ...io.actor, actorType: 'staff', permissions: ['reports'] };
    const view = render(<PurchaseHistoryModal {...props} />);
    await screen.findByText('FM-01-000044');
    expect(io.history.mock.calls[0][0].scope).toBe('mine');
    expect(io.history.mock.calls[0][1].strictOfficial).toBe(true);
    io.actor = { ...io.actor, permissions: ['customers'], generation: 2 };
    view.rerender(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/Sin permiso de reportes/)).toBeTruthy();
    expect(io.history).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('FM-01-000044')).toBeNull();
  });
  it('discards late responses after switching client or actor', async () => {
    let resolve;
    io.history.mockImplementationOnce(() => new Promise((done) => { resolve = done; })).mockImplementation(async (filters) => page(filters, [creditSale]));
    const view = render(<PurchaseHistoryModal {...props} />);
    await waitFor(() => expect(io.history).toHaveBeenCalledTimes(1));
    io.actor = { ...io.actor, generation: 2 };
    view.rerender(<PurchaseHistoryModal {...props} customer={{ ...props.customer, id: 'other' }} />);
    expect(await screen.findByText('FM-01-000045')).toBeTruthy();
    await act(async () => resolve(page({ dateFrom: '', dateTo: '' }, [sale])));
    expect(screen.queryByText('FM-01-000044')).toBeNull();
  });
  it('discards a late credit summary after changing customer and keeps the new note authoritative', async () => {
    let resolveOldSummary;
    io.summary.mockImplementationOnce(() => new Promise((resolve) => { resolveOldSummary = resolve; }))
      .mockResolvedValueOnce(creditSummary({
        customer: { debt: 0 },
        credit_sales: [{ ...credit, original_balance_due: 30, assigned_payments_total: 30, current_balance_due: 0, amount_paid: 10 }]
      }));
    const view = render(<PurchaseHistoryModal {...props} />);
    await screen.findByText('FM-01-000045');
    view.rerender(<PurchaseHistoryModal {...props} customer={{ ...props.customer, id: 'other' }} />);
    const saleButton = await screen.findByRole('button', { name: /FM-01-000045/ });
    await waitFor(() => expect(saleButton.textContent).toContain('Liquidada'));
    await act(async () => resolveOldSummary(creditSummary({
      customer: { debt: 99 },
      credit_sales: [{ ...credit, current_balance_due: 99 }]
    })));
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toContain('0.00');
    expect(saleButton.textContent).toContain('Liquidada');
  });
  it('reconciles different local and Cloud identifiers without exposing a stale local copy', async () => {
    io.local.mockResolvedValue([{ id: 'local-note', saldoPendiente: 999, status: 'closed', items: [] }]);
    io.history.mockImplementation(async (filters) => page(filters, [{ ...creditSale, id: 'local-note', cloudSaleId: 'cloud-note', localSaleId: 'local-note', status: 'cancelled' }]));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText('CANCELADA')).toBeTruthy();
    expect(screen.getAllByText('FM-01-000045')).toHaveLength(1);
    expect(screen.queryByText(/Nota financiera/)).toBeNull();
    fireEvent.click(screen.getByText('FM-01-000045'));
    expect(screen.getByText('Saldo vigente:').nextElementSibling.textContent).toContain('55.00');
  });
  it('paginates beyond 500 results using the returned page length', async () => {
    const firstPage = Array.from({ length: 500 }, (_, i) => ({ ...sale, id: `sale-${i}`, cloudSaleId: `sale-${i}`, posFolio: `folio-${i}` }));
    io.history.mockImplementation(async (filters) => page(filters, filters.offset ? [creditSale] : firstPage, { total_count: 501, has_more: filters.offset === 0 }));
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('Cargar más del período'));
    expect(await screen.findByText('FM-01-000045')).toBeTruthy();
    expect(io.history.mock.calls[1][0].offset).toBe(500);
  });
  it('keeps ledger movements reachable without implying complete reconciliation', async () => {
    io.summary.mockResolvedValue({ success: true, customer: { debt: 55 }, sale_balances_authoritative: true, credit_sales: [], ledger_entries: Array.from({ length: 10 }, (_, i) => ({ id: `ledger-${i}`, type: `ENTRY-${i}`, amount: 1 })), ledger_reconciliation_complete: false });
    render(<PurchaseHistoryModal {...props} />);
    const region = await screen.findByRole('region', { name: 'Movimientos del ledger de crédito' });
    expect(region.tabIndex).toBe(0);
    expect(region.querySelectorAll('.history-ledger-row')).toHaveLength(10);
    expect(screen.getByText(/ledger histórico no está completo/)).toBeTruthy();
  });
  it('reports offline errors without displaying an empty history', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    io.history.mockRejectedValue(new Error('REPORT_CACHE_UNAVAILABLE'));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/Conéctate y vuelve a intentar/)).toBeTruthy();
    expect(screen.queryByText(/Sin transacciones confirmadas/)).toBeNull();
    online.mockRestore();
  });
  it('keeps financial information available when the commercial request returns failure', async () => {
    io.history.mockResolvedValue({ success: false, rows: [] });
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/No se pudo consultar el historial comercial/)).toBeTruthy();
    expect(await screen.findByText(/Nota financiera/)).toBeTruthy();
    expect(screen.queryByText(/Sin transacciones confirmadas/)).toBeNull();
  });
  it('rejects a wider response than the scope requested for staff', async () => {
    io.actor = { ...io.actor, actorType: 'staff', permissions: ['reports'] };
    io.history.mockImplementation(async (filters) => page(filters, [sale], { scope: 'license' }));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/No se pudo consultar el historial comercial/)).toBeTruthy();
    expect(screen.queryByText('FM-01-000044')).toBeNull();
  });
  it('requests authorized license scope for staff with reports and audit permission', async () => {
    io.actor = { ...io.actor, actorType: 'staff', permissions: ['reports', 'reports_global'] };
    render(<PurchaseHistoryModal {...props} />);
    await screen.findByText('FM-01-000044');
    expect(io.history.mock.calls[0][0].scope).toBe('license');
  });
  it('does not present unknown amounts as zero', async () => {
    io.history.mockImplementation(async (filters) => page(filters, [{ ...sale, total: null, items: [{ id: 'unknown', name: 'Sin importe', quantity: 1 }] }]));
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('FM-01-000044'));
    expect(screen.getByText('Compras válidas cargadas').nextElementSibling.textContent).toBe('—');
    expect(within(screen.getByText(/Sin importe/).closest('li')).getByText('—')).toBeTruthy();
  });
  it('discards a late response after switching license', async () => {
    let resolve;
    io.history.mockImplementationOnce(() => new Promise((done) => { resolve = done; })).mockImplementation(async (filters) => page(filters, [creditSale]));
    const view = render(<PurchaseHistoryModal {...props} />);
    await waitFor(() => expect(io.history).toHaveBeenCalledTimes(1));
    io.app = { ...io.app, licenseDetails: { license_id: 'license-b' } };
    view.rerender(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText('FM-01-000045')).toBeTruthy();
    await act(async () => resolve(page({ dateFrom: '', dateTo: '', scope: 'license' }, [sale])));
    expect(screen.queryByText('FM-01-000044')).toBeNull();
  });
  it('does not replace an unsuccessful credit summary with a local debt', async () => {
    io.summary.mockResolvedValue({ success: false });
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/No se pudo consultar el crédito/)).toBeTruthy();
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toBe('—');
  });
  it('rejects contradictory total and has_more metadata, then retries with cache eviction', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ ...sale, id: `sale-${i}`, cloudSaleId: `sale-${i}`, posFolio: `folio-${i}` }));
    io.history.mockImplementationOnce(async (f) => page(f, rows, { total_count: 501, has_more: false }))
      .mockImplementationOnce(async (f) => page(f, [sale]));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText(/No se pudo consultar el historial comercial/)).toBeTruthy();
    expect(screen.queryByText('folio-0')).toBeNull();
    expect(screen.queryByText(/Período consultado completo/)).toBeNull();
    fireEvent.click(screen.getByText('Reintentar'));
    expect(await screen.findByText('FM-01-000044')).toBeTruthy();
    expect(io.history.mock.calls[1][1].discardCachedResponse).toBe(true);
  });
  it.each([
    ['range', (p) => { p.raw.date_range.date_from = '2000-01-01T00:00:00Z'; }],
    ['offset', (p) => { p.raw.offset = 99; }],
    ['customer', (p) => { p.raw.rows[0].customer_id = 'other'; }],
    ['identity', (p) => { p.raw.rows[0] = { customer_id: 'c' }; }],
    ['success missing', (p) => { delete p.raw.success; }],
    ['success false', (p) => { p.raw.success = false; }],
    ['overlapping page', (p) => { p.raw.rows[0] = { ...sale, customer_id: 'c' }; p.rows[0] = sale; }],
    ['scope', (p) => { p.raw.scope = 'mine'; }],
    ['count drift', (p) => { p.raw.total_count = 3; p.raw.has_more = true; }]
  ])('rejects incompatible %s without contaminating confirmed pages', async (_name, mutate) => {
    io.history.mockImplementation(async (f) => {
      const response = page(f, f.offset ? [creditSale] : [sale], { total_count: 2, limit: 1, has_more: f.offset === 0 });
      if (f.offset) mutate(response);
      return response;
    });
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('Cargar más del período'));
    expect(await screen.findByText(/No se pudo consultar el historial comercial|El período cambió durante la consulta/)).toBeTruthy();
    expect(screen.getByText('FM-01-000044')).toBeTruthy();
    expect(screen.queryByText('FM-01-000045')).toBeNull();
    expect(screen.queryByText(/Período consultado completo/)).toBeNull();
  });
  it('restarts a period after a persistent count change without mixing its old rows or losing other periods', async () => {
    const old = { ...sale, id: 'old-period-sale', cloudSaleId: 'old-period-sale', posFolio: 'ANTERIOR-OBSOLETA' };
    const replacement = { ...sale, id: 'replacement', cloudSaleId: 'replacement', posFolio: 'ANTERIOR-NUEVA' };
    let calls = 0;
    io.history.mockImplementation(async (f) => {
      calls += 1;
      if (calls === 1) return page(f, [sale]);
      if (calls === 2) return page(f, [old], { total_count: 2, limit: 1, has_more: true });
      if (calls === 3) return page(f, [creditSale], { total_count: 3, limit: 1, has_more: true });
      return page(f, calls === 4 ? [replacement] : [creditSale], { total_count: 3, limit: 1, has_more: true });
    });
    render(<PurchaseHistoryModal {...props} />);
    fireEvent.click(await screen.findByText('Consultar período anterior'));
    fireEvent.click(await screen.findByText('Cargar más del período'));
    fireEvent.click(await screen.findByText('Reiniciar período'));
    expect(await screen.findByText('ANTERIOR-NUEVA')).toBeTruthy();
    expect(screen.queryByText('ANTERIOR-OBSOLETA')).toBeNull();
    expect(screen.getByText('FM-01-000044')).toBeTruthy();
    expect(io.history.mock.calls[3][0].offset).toBe(0);
    expect(io.history.mock.calls[3][1].discardCachedResponse).toBe(true);
    fireEvent.click(screen.getByText('Cargar más del período'));
    expect(await screen.findByText('FM-01-000045')).toBeTruthy();
    expect(io.history.mock.calls[4][1].discardCachedResponse).toBe(true);
  });
  it('labels offline local credit and retains available ledger without claiming current Cloud debt', async () => {
    io.summary.mockResolvedValue({ success: true, readOnly: true, customer: { debt: 123 }, ledgerEntries: [{ id: 'local-ledger', type: 'LOCAL', amount: 5 }] });
    io.history.mockRejectedValue(new Error('REPORT_CACHE_UNAVAILABLE'));
    render(<PurchaseHistoryModal {...props} />);
    expect(await screen.findByText('Crédito local sin conexión')).toBeTruthy();
    expect(screen.getByText(/cobertura es limitada/)).toBeTruthy();
    expect(screen.getByText('Movimiento de crédito')).toBeTruthy();
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toBe('—');
    expect(screen.queryByText('Crédito cloud')).toBeNull();
  });
  it('supports keyboard expansion and filters in Cloud without focusing ledger rows', async () => {
    const user = userEvent.setup();
    render(<PurchaseHistoryModal {...props} />);
    const row = await screen.findByRole('button', { name: /FM-01-000044/ });
    row.focus();
    await user.keyboard('{Enter}');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Producto QA', { exact: false })).toBeTruthy();
    await user.keyboard(' ');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(row);
    const ledger = screen.getByRole('region', { name: 'Movimientos del ledger de crédito' });
    expect(ledger.querySelector('button')).toBeNull();
    const filter = screen.getByRole('button', { name: 'Fiados' });
    filter.focus();
    await user.keyboard('{Enter}');
    expect(filter.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(filter);
  });
  it('keeps Free Local on IndexedDB without requesting commercial Cloud history', async () => {
    io.local.mockResolvedValue([{ id: 'local', total: 20, items: [], paymentMethod: 'cash', timestamp: '2026-01-01' }]);
    render(<PurchaseHistoryModal {...props} isCloudCredit={false} />);
    expect(await screen.findByText('#ocal')).toBeTruthy();
    expect(io.history).not.toHaveBeenCalled();
  });
});
