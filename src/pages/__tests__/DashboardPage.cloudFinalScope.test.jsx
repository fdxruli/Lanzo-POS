// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  actor: null,
  licenseKey: 'license-test',
  customers: [],
  laboratoryRows: [],
  listLaboratories: vi.fn(async () => harness.laboratoryRows),
  cloudCustomerDirectoryStatus: 'confirmed',
  readCloudCustomerDirectory: vi.fn(async () => harness.cloudCustomerDirectoryStatus),
  historyRequests: [],
  getOverviewReport: vi.fn(),
  getSalesFinalHistory: vi.fn(),
  getSalesFinalBusinessInsights: vi.fn(),
  reportMode: { cloudSalesFinal: true, cloudReports: true, online: true },
  features: { activeRubros: [], hasWaste: false },
  loadStats: vi.fn(async () => {}),
  loadRecentSales: vi.fn(async () => {}),
  fetchSalesPage: vi.fn(),
  loadRecycleBin: vi.fn(async () => {}),
  loadWastePage: vi.fn(),
  salesState: null,
  statsState: null
}));

vi.mock('../../hooks/useBotScreenContext', () => ({ usePublishBotScreen: vi.fn() }));
vi.mock('../../hooks/useFeatureConfig', () => ({ useFeatureConfig: () => harness.features }));
vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => harness.actor }));
vi.mock('../../services/auth/refundsActorAuthorization', () => ({ captureRefundsActorHandle: vi.fn() }));
vi.mock('../../services/database', () => ({
  loadData: vi.fn(async () => harness.customers),
  STORES: { CUSTOMERS: 'customers' }
}));
vi.mock('../../services/customers/customerMigrationService', () => ({
  customerMigrationService: {
    getCloudDirectoryStatus: harness.readCloudCustomerDirectory
  }
}));
vi.mock('../../services/pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: { list: harness.listLaboratories }
}));
vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({ licenseDetails: { license_key: harness.licenseKey }, companyProfile: {} })
}));
vi.mock('../../services/db/reporting', () => ({
  reportingService: { getDashboardReport: vi.fn(async () => ({ sales: [], wasteLogs: [], menu: [] })) }
}));
vi.mock('../../services/reports/reportsRepository', () => ({
  REPORT_SYNC_UPDATED_EVENT: 'reports-sync-updated',
  reportsRepository: {
    getReportMode: () => harness.reportMode,
    getOverviewReport: harness.getOverviewReport,
    getSalesFinalHistory: harness.getSalesFinalHistory,
    getSalesFinalBusinessInsights: harness.getSalesFinalBusinessInsights
  }
}));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../services/utils', () => ({ showConfirmModal: vi.fn(), showMessageModal: vi.fn() }));
vi.mock('../../services/sales/cancelSaleCore', () => ({
  CANCELLATION_ACTIONS: { RESTOCK: 'RESTOCK', WASTE: 'WASTE', NO_RETURN: 'NO_RETURN' }
}));

vi.mock('../../store/useStatsStore', () => ({ useStatsStore: (selector) => selector(harness.statsState) }));
vi.mock('../../store/useSalesStore', () => ({ useSalesStore: (selector) => selector(harness.salesState) }));
vi.mock('../../store/useRecycleBinStore', () => ({
  useRecycleBinStore: (selector) => selector({ loadRecycleBin: harness.loadRecycleBin })
}));
vi.mock('../../store/useInventoryCatalogStore', () => ({
  useInventoryCatalogStore: (selector) => selector({ menu: [] })
}));

vi.mock('../../components/dashboard/StatsGrid', () => ({
  default: ({ customerOptions, onCustomerChange, customers }) => (
    <div data-testid="local-stats">
      <output data-testid="local-ranking-customers">{customers.map((customer) => customer.id).join(',')}</output>
      {onCustomerChange && <select aria-label="Cliente local para estadísticas">
        {customerOptions.map((customer) => <option key={customer.id}>{customer.name}</option>)}
      </select>}
    </div>
  )
}));
vi.mock('../../components/dashboard/CloudFinalStatsGrid', async (original) => {
  const RealGrid = (await original()).default;
  return { default: props => harness.realGrid ? <RealGrid {...props} /> : <GridProbe {...props} /> };
});
const GridProbe = ({ creditHistoryReport, reportData, scope, period, onPeriodChange, customers, customerId, onCustomerChange, customerFilterDisabledReason, isLoading }) => (
    <div>
      <output data-testid="credit-scope">{creditHistoryReport?.scope || 'unavailable'}</output>
      <output data-testid="stats-period">{period}</output>
      <output data-testid="stats-scope">{scope}</output>
      <output data-testid="stats-loading">{String(isLoading)}</output>
      <output data-testid="stats-net-sales">{reportData?.overview?.net_sales_total ?? 'unavailable'}</output>
      <output data-testid="stats-customer">{customerId || 'all'}</output>
      {onCustomerChange && <select aria-label="Cliente para estadísticas">
        {customers.map((customer) => <option key={customer.id}>{customer.name}</option>)}
      </select>}
      {customerFilterDisabledReason && <small>{customerFilterDisabledReason}</small>}
      <button type="button" onClick={() => onPeriodChange('last7')}>Ver 7 días</button>
      <button type="button" onClick={() => onPeriodChange('today')}>Ver Hoy</button>
    </div>
);
vi.mock('../../components/dashboard/SalesHistory', async (importOriginal) => {
  const { default: SalesHistory } = await importOriginal();
  return {
    default: (props) => harness.useRealHistory
      ? <SalesHistory {...props} />
      : <MockHistory {...props} />
  };
});
function MockHistory({ onNext, hasMore, currentPageIndex, isPharmacyBusiness, laboratories, laboratoryId, onLaboratoryChange }) {
  return (
    <div data-testid="sales-history">
      <output data-testid="history-page">{currentPageIndex}</output>
      <output data-testid="history-pharmacy">{String(isPharmacyBusiness)}</output>
      <output data-testid="history-laboratories">{laboratories.map((row) => row.id).join(',')}</output>
      <output data-testid="history-laboratory">{laboratoryId || ''}</output>
      <button type="button" onClick={() => onLaboratoryChange?.(laboratories[0]?.id || 'lab-from-current-business')}>Seleccionar laboratorio de prueba</button>
      <button type="button" onClick={onNext} disabled={!hasMore}>Siguiente página</button>
    </div>
  );
}
vi.mock('../../components/dashboard/RecycleBin', () => ({ default: () => null }));
vi.mock('../../components/dashboard/RestockSuggestion', () => ({ default: () => null }));
vi.mock('../../components/dashboard/OperationalDiagnostics', () => ({ default: () => null }));
vi.mock('../../components/dashboard/WasteHistory', () => ({ default: () => null }));
vi.mock('../../components/dashboard/ExpirationAlert', () => ({ default: () => null }));
vi.mock('../../components/dashboard/SaleCancellationModal', () => ({ default: () => null }));

import DashboardPage from '../DashboardPage';

const dateRange = {
  date_from: '2026-10-09T12:00:00.000Z',
  date_to: '2026-11-08T12:00:00.000Z'
};

const cloudOverview = {
  success: true,
  scope: 'mine',
  dateRange,
  source: { mode: 'cloud_final', final: true, stale: false },
  overview: { net_sales_total: 20, net_sales_count: 1 }
};

const overviewFor = (filters, overrides = {}) => ({
  ...cloudOverview,
  scope: filters.scope,
  dateRange: { date_from: filters.dateFrom, date_to: filters.dateTo },
  ...overrides
});
const isVisibleHistory = (request) => Date.parse(request.dateTo) - Date.parse(request.dateFrom) === 30 * 86400000;

const renderDashboard = (actor, initialEntry = '/ventas?tab=stats') => {
  harness.actor = actor;
  harness.getOverviewReport.mockImplementation(async (filters) => overviewFor(filters));
  harness.getSalesFinalHistory.mockImplementation(async (filters) => {
    harness.historyRequests.push(filters);
    return {
      success: true,
      scope: filters.scope,
      dateRange: { date_from: filters.dateFrom, date_to: filters.dateTo },
      source: { mode: 'cloud_final', final: true, stale: false },
      rows: [{ id: `${filters.scope}-${filters.offset}` }],
      totalCount: 51,
      offset: filters.offset,
      hasMore: filters.offset === 0
    };
  });
  harness.getSalesFinalBusinessInsights.mockImplementation(async (filters) => ({
    success: true,
    scope: filters.scope,
    dateRange: { date_from: filters.dateFrom, date_to: filters.dateTo },
    previous_date_range: { date_from: filters.previousDateFrom, date_to: filters.previousDateTo },
    source: { mode: 'cloud_final', final: true, stale: false }
  }));

  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <DashboardPage />
    </MemoryRouter>
  );
};

const expectExactReportRange = (request) => {
  const [filters] = harness.getOverviewReport.mock.calls[0];
  expect(request).toMatchObject({ dateFrom: filters.dateFrom, dateTo: filters.dateTo });
};

beforeEach(() => {
  vi.clearAllMocks();
  harness.useRealHistory = false;
  harness.licenseKey = 'license-test';
  harness.customers = [
    { id: 'customer-a', name: 'Cliente A' },
    { id: 'customer-b', name: 'Cliente B' }
  ];
  harness.laboratoryRows = [];
  harness.listLaboratories.mockImplementation(async () => harness.laboratoryRows);
  harness.cloudCustomerDirectoryStatus = 'confirmed';
  harness.readCloudCustomerDirectory.mockImplementation(async () => harness.cloudCustomerDirectoryStatus);
  harness.historyRequests = [];
  harness.reportMode = { cloudSalesFinal: true, cloudReports: true, online: true };
  harness.features = { activeRubros: [], hasWaste: false };
  harness.statsState = { stats: {}, loadStats: harness.loadStats, isLoading: false };
  harness.salesState = {
    sales: [],
    loadRecentSales: harness.loadRecentSales,
    fetchSalesPage: harness.fetchSalesPage,
    hasMoreSales: false,
    currentSalesPageIndex: 0,
    isSalesLoading: false,
    deleteSale: vi.fn(),
    archiveCancelledSale: vi.fn(),
    isLoading: false,
    wasteLogs: [],
    fetchWastePage: harness.loadWastePage,
    hasMoreWaste: false,
    currentWastePageIndex: 0,
    isWasteLoading: false
  };
});

afterEach(cleanup);

describe('Dashboard Cloud final scope and history pagination', () => {
  it('clears the laboratory filter when the actor and tenant context changes', async () => {
    window.sessionStorage.removeItem('lanzo_ai_report_ui_v1');
    harness.features = { activeRubros: ['farmacia'], hasWaste: false };
    harness.laboratoryRows = [{ id: 'lab-a', name: 'Laboratorio A' }];
    let resolveCurrentCatalog;
    harness.listLaboratories.mockImplementation(() => (
      harness.actor?.actorId === 'admin-a'
        ? Promise.resolve([{ id: 'lab-a', name: 'Laboratorio A' }])
        : new Promise((resolve) => { resolveCurrentCatalog = resolve; })
    ));
    const view = renderDashboard({
      status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a',
      permissions: ['*'], tenant: { opaqueId: 'tenant-a' }, deviceRef: 'device-a', generation: 1
    }, '/ventas?tab=history');

    await screen.findByTestId('sales-history');
    fireEvent.click(screen.getByRole('button', { name: 'Seleccionar laboratorio de prueba' }));
    expect(screen.getByTestId('history-laboratory')).toHaveTextContent('lab-a');
    await waitFor(() => expect(harness.historyRequests.at(-1)).toHaveProperty('laboratoryId', 'lab-a'));

    harness.actor = {
      status: 'granted', actorType: 'admin', actorId: 'admin-b', sessionId: 'session-b',
      permissions: ['*'], tenant: { opaqueId: 'tenant-b' }, deviceRef: 'device-b', generation: 2
    };
    view.rerender(
      <MemoryRouter initialEntries={['/ventas?tab=history']}>
        <DashboardPage />
      </MemoryRouter>
    );

    expect(screen.getByTestId('history-laboratory')).toBeEmptyDOMElement();
    expect(screen.getByTestId('history-laboratories')).toBeEmptyDOMElement();
    await waitFor(() => expect(harness.historyRequests.at(-1)).not.toHaveProperty('laboratoryId'));
    await act(async () => {
      resolveCurrentCatalog([{ id: 'lab-b', name: 'Laboratorio B' }]);
      await Promise.resolve();
    });
    expect(screen.getByTestId('history-laboratories')).toHaveTextContent('lab-b');
  });

  it.each([
    ['non-pharmacy business', ['food_service'], false],
    ['multi-rubro business with pharmacy active', ['farmacia', 'food_service'], true]
  ])('scopes laboratory catalog and history controls for a %s', async (_label, activeRubros, expectedPharmacy) => {
    harness.features = { activeRubros, hasWaste: false };
    harness.laboratoryRows = [{ id: 'lab-current', name: 'Laboratorio actual' }];
    renderDashboard({
      status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a',
      permissions: ['*'], tenant: { opaqueId: 'tenant-a' }, deviceRef: 'device-a', generation: 1
    }, '/ventas?tab=history');

    expect(await screen.findByTestId('history-pharmacy')).toHaveTextContent(String(expectedPharmacy));
    await waitFor(() => expect(harness.historyRequests.length).toBeGreaterThan(0));
    expect(harness.historyRequests.every((request) => !Object.hasOwn(request, 'laboratoryId'))).toBe(true);

    if (expectedPharmacy) {
      await waitFor(() => expect(harness.listLaboratories).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('history-laboratories')).toHaveTextContent('lab-current');
    } else {
      expect(harness.listLaboratories).not.toHaveBeenCalled();
      expect(screen.getByTestId('history-laboratories')).toBeEmptyDOMElement();
      expect(screen.getByTestId('history-laboratory')).toBeEmptyDOMElement();
    }
  });

  it('ignores a late laboratory catalog response from a previous actor and tenant', async () => {
    harness.features = { activeRubros: ['farmacia'], hasWaste: false };
    let resolvePreviousCatalog;
    harness.listLaboratories.mockImplementation(() => (
      harness.actor?.actorId === 'admin-a'
        ? new Promise((resolve) => { resolvePreviousCatalog = resolve; })
        : Promise.resolve([{ id: 'lab-b', name: 'Laboratorio B' }])
    ));
    const view = renderDashboard({
      status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a',
      permissions: ['*'], tenant: { opaqueId: 'tenant-a' }, deviceRef: 'device-a', generation: 1
    }, '/ventas?tab=history');

    await screen.findByTestId('sales-history');
    await waitFor(() => expect(harness.listLaboratories).toHaveBeenCalledTimes(1));

    harness.actor = {
      status: 'granted', actorType: 'admin', actorId: 'admin-b', sessionId: 'session-b',
      permissions: ['*'], tenant: { opaqueId: 'tenant-b' }, deviceRef: 'device-b', generation: 2
    };
    view.rerender(
      <MemoryRouter initialEntries={['/ventas?tab=history']}>
        <DashboardPage />
      </MemoryRouter>
    );

    await waitFor(() => expect(harness.listLaboratories).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('history-laboratories')).toHaveTextContent('lab-b'));
    await act(async () => {
      resolvePreviousCatalog([{ id: 'lab-a', name: 'Laboratorio A' }]);
      await Promise.resolve();
    });

    expect(screen.getByTestId('history-laboratories')).toHaveTextContent('lab-b');
    expect(screen.getByTestId('history-laboratories')).not.toHaveTextContent('lab-a');
    expect(screen.getByTestId('history-laboratory')).toBeEmptyDOMElement();
  });

  it.each([
    ['Admin', { status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] }, 'license'],
    ['Staff with audit permission', { status: 'granted', actorType: 'staff', actorId: 'staff-audit', sessionId: 'session-a', permissions: ['reports', 'reports_global'] }, 'license']
  ])('%s keeps the authorized license scope for statistics and credit independently of history pagination', async (_label, actor, visibleScope) => {
    renderDashboard(actor);

    await waitFor(() => expect(screen.getByTestId('credit-scope')).toHaveTextContent(visibleScope));
    fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
    expect(await screen.findByTestId('sales-history')).toBeVisible();
    await waitFor(() => expect(harness.historyRequests).toHaveLength(2));

    const financeRequest = harness.historyRequests.find((request) => !isVisibleHistory(request));
    const visibleRequest = harness.historyRequests.find(isVisibleHistory);
    expect(financeRequest).toMatchObject({ scope: visibleScope, limit: 50, offset: 0 });
    expect(harness.getOverviewReport.mock.calls[0][0]).toMatchObject({ scope: visibleScope });
    expect(harness.getOverviewReport.mock.calls[0][1]).toMatchObject({ strictOfficial: true, cacheContextKey: expect.any(String) });
    expect(harness.getSalesFinalHistory.mock.calls.find(([request]) => !isVisibleHistory(request))[1])
      .toEqual(harness.getOverviewReport.mock.calls[0][1]);
    expect(visibleRequest).toMatchObject({ scope: visibleScope, limit: 50, offset: 0 });
    expectExactReportRange(financeRequest);
    expect(visibleRequest.dateFrom).toBeTruthy();
    expect(visibleRequest.dateTo).toBeTruthy();
    expect(visibleRequest.dateFrom).not.toBe(financeRequest.dateFrom);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Siguiente página' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente página' }));
    await waitFor(() => expect(screen.getByTestId('history-page')).toHaveTextContent('1'));
    await waitFor(() => expect(harness.historyRequests).toHaveLength(3));

    expect(harness.historyRequests[2]).toMatchObject({ scope: visibleScope, limit: 50, offset: 50 });
    expect(harness.historyRequests[2]).toMatchObject({ dateFrom: visibleRequest.dateFrom, dateTo: visibleRequest.dateTo });
    expect(harness.getOverviewReport).toHaveBeenCalledTimes(1);
    expect(harness.historyRequests.filter((request) => !isVisibleHistory(request) && request.offset === 0)).toHaveLength(1);
    expect(harness.historyRequests.some((request) => !isVisibleHistory(request) && request.offset === 50)).toBe(false);
  });

  it('keeps the visible history query separate and never requests license scope for staff without audit permission', async () => {
    const actor = {
      status: 'granted', actorType: 'staff', actorId: 'staff-basic', sessionId: 'session-a', permissions: ['reports']
    };
    renderDashboard(actor);

    expect(await screen.findByTestId('credit-scope')).toHaveTextContent('mine');
    fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
    expect(await screen.findByTestId('sales-history')).toBeVisible();
    await waitFor(() => expect(harness.historyRequests).toHaveLength(2));
    expect(harness.historyRequests[0]).toMatchObject({ scope: 'mine', limit: 50, offset: 0 });
    expect(harness.historyRequests[0].dateFrom).toBeTruthy();
    expect(harness.historyRequests[1]).toMatchObject({ scope: 'mine', limit: 50, offset: 0 });
    expect(harness.historyRequests[1].dateFrom).toBeTruthy();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Siguiente página' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente página' }));
    await waitFor(() => expect(harness.historyRequests).toHaveLength(3));
    expect(harness.historyRequests[2]).toMatchObject({ scope: 'mine', limit: 50, offset: 50 });
    expect(harness.historyRequests.some((request) => request.scope === 'license')).toBe(false);
    expect(harness.getOverviewReport).toHaveBeenCalledTimes(1);
  });

  it('cambia el período Cloud sin alterar el filtro ni la página del historial visible', async () => {
    const actor = { status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] };
    renderDashboard(actor);
    await waitFor(() => expect(harness.historyRequests).toHaveLength(2));
    const visibleInitial = harness.historyRequests.find(isVisibleHistory);
    expect(screen.getByTestId('stats-period')).toHaveTextContent('today');

    fireEvent.click(screen.getByRole('button', { name: 'Ver 7 días' }));
    await waitFor(() => expect(harness.getOverviewReport).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('stats-period')).toHaveTextContent('last7');
    expect(harness.getOverviewReport.mock.calls[0][0]).toMatchObject({ scope: 'license' });
    expect(harness.getOverviewReport.mock.calls[1][0].dateFrom).not.toBe(harness.getOverviewReport.mock.calls[0][0].dateFrom);
    expect(harness.historyRequests.filter(isVisibleHistory)).toHaveLength(1);
    expect(harness.historyRequests.find(isVisibleHistory)).toMatchObject(visibleInitial);
  });

  it('consulta únicamente el alcance autorizado y mantiene el mismo período del resumen y la conciliación', async () => {
    renderDashboard({ status: 'granted', actorType: 'staff', actorId: 'staff-a', sessionId: 'session-a', permissions: ['reports', 'customers'] });
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20'));
    expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
    const overview = harness.getOverviewReport.mock.calls[0][0];
    expect(overview).toMatchObject({ customerId: null, scope: 'mine' });
    expect(harness.historyRequests).toContainEqual(expect.objectContaining({ customerId: null, scope: 'mine', offset: 0, dateFrom: overview.dateFrom, dateTo: overview.dateTo }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver 7 días' }));
    await waitFor(() => expect(harness.getOverviewReport).toHaveBeenCalledTimes(2));
    const later = harness.getOverviewReport.mock.calls[1][0];
    expect(later.dateFrom).not.toBe(overview.dateFrom);
    await waitFor(() => expect(harness.historyRequests).toContainEqual(expect.objectContaining({ customerId: null, scope: 'mine', offset: 0, dateFrom: later.dateFrom, dateTo: later.dateTo })));
    expect(harness.readCloudCustomerDirectory).not.toHaveBeenCalled();
  });

  it.each(['confirmed', 'incomplete', 'unverified', 'error', 'stale'])('no consulta el directorio %s ni condiciona cifras oficiales a sus metadatos', async (status) => {
    harness.cloudCustomerDirectoryStatus = status;
    renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20'));
    expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
    expect(screen.queryByText(/directorio de clientes/i)).not.toBeInTheDocument();
    expect(harness.readCloudCustomerDirectory).not.toHaveBeenCalled();
    expect(harness.getOverviewReport.mock.calls.every(([filters]) => filters.customerId === null && filters.scope === 'license')).toBe(true);
  });

  it('no amplía el alcance del Staff sin permiso de clientes', async () => {
    renderDashboard({ status: 'granted', actorType: 'staff', actorId: 'staff-basic', sessionId: 'session-a', permissions: ['reports'] });
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20'));
    expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
    expect(harness.readCloudCustomerDirectory).not.toHaveBeenCalled();
    expect(harness.getOverviewReport.mock.calls.every(([filters]) => filters.customerId === null && filters.scope === 'mine')).toBe(true);
  });

  it('conserva los nombres locales para la lista y no ofrece selector en Free Local', async () => {
    harness.reportMode = { mode: 'local', cloudSalesFinal: false, cloudReports: false, online: true };
    renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
    await waitFor(() => expect(screen.getByTestId('local-ranking-customers')).toHaveTextContent('customer-a,customer-b'));
    expect(screen.queryByRole('combobox', { name: 'Cliente local para estadísticas' })).not.toBeInTheDocument();
    expect(harness.readCloudCustomerDirectory).not.toHaveBeenCalled();
  });

  it('offline no consulta el directorio ni publica cifras Cloud como oficiales', async () => {
    const previousOnline = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
      await waitFor(() => expect(screen.getByTestId('stats-loading')).toHaveTextContent('false'));
      expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('unavailable');
      expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
      expect(harness.readCloudCustomerDirectory).not.toHaveBeenCalled();
      expect(harness.getOverviewReport).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: previousOnline });
    }
  });

  it('no deja que una respuesta lenta de otro período reemplace el actual', async () => {
    const actor = { status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] };
    renderDashboard(actor);
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20'));
    let resolveOld;
    harness.getOverviewReport.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    harness.getOverviewReport.mockImplementationOnce(async (filters) => overviewFor(filters, { overview: { net_sales_total: 70 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver 7 días' }));
    await waitFor(() => expect(harness.getOverviewReport).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Ver Hoy' }));
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('70'));
    resolveOld({ ...cloudOverview, overview: { net_sales_total: 7 } });
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('70'));
  });

  it('finishes loading after a rejected Cloud overview without reusing the previous period', async () => {
    harness.cloudCustomerDirectoryStatus = 'unverified';
    const actor = { status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] };
    renderDashboard(actor);
    await waitFor(() => expect(screen.getByTestId('stats-loading')).toHaveTextContent('false'));
    expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20');

    let rejectOverview;
    harness.getOverviewReport.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectOverview = reject;
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver 7 días' }));
    await waitFor(() => expect(rejectOverview).toBeTypeOf('function'));
    expect(screen.getByTestId('stats-loading')).toHaveTextContent('true');
    await act(async () => rejectOverview(new Error('Cloud read failed')));
    await waitFor(() => expect(screen.getByTestId('stats-loading')).toHaveTextContent('false'));
    expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('unavailable');
    expect(screen.queryByText(/El reporte Cloud se confirma por separado/)).not.toBeInTheDocument();

    harness.getOverviewReport.mockImplementationOnce(async (filters) => overviewFor(filters, { overview: { net_sales_total: 0 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver Hoy' }));
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('0'));
    expect(screen.getByTestId('stats-loading')).toHaveTextContent('false');
  });

  it('keeps a failed credit reconciliation request separate from the visible sales history request', async () => {
    harness.actor = {
      status: 'granted', actorType: 'staff', actorId: 'staff-basic', sessionId: 'session-a', permissions: ['reports']
    };
    harness.getOverviewReport.mockImplementation(async (filters) => overviewFor(filters));
    harness.getSalesFinalHistory.mockRejectedValue(new Error('history unavailable'));

    render(
      <MemoryRouter initialEntries={['/ventas?tab=stats']}>
        <DashboardPage />
      </MemoryRouter>
    );

    expect(await screen.findByTestId('credit-scope')).toHaveTextContent('unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
    expect(await screen.findByTestId('sales-history')).toBeVisible();
    await waitFor(() => expect(harness.getSalesFinalHistory).toHaveBeenCalledTimes(2));
    expect(harness.getSalesFinalHistory.mock.calls.every(([filters]) => (
      filters.scope === 'mine' && filters.offset === 0
    ))).toBe(true);
  });

  it('preserves the real cancelled sales filter and its query scope across navigation', async () => {
    harness.useRealHistory = true;
    try {
      renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
      fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Más filtros' }));
      fireEvent.change(screen.getByLabelText('Estado de venta'), { target: { value: 'cancelled' } });
      expect(await screen.findByText('No hay ventas que coincidan en esta página.')).toBeVisible();
      const initialRequest = harness.historyRequests.find(isVisibleHistory);

      fireEvent.click(screen.getByRole('button', { name: 'Estadisticas Clave' }));
      expect(await screen.findByTestId('stats-period')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Más filtros' }));
      expect(screen.getByLabelText('Estado de venta')).toHaveValue('cancelled');
      expect(await screen.findByText('No hay ventas que coincidan en esta página.')).toBeVisible();
      expect(initialRequest).toMatchObject({ scope: 'license', offset: 0 });
      expect(harness.historyRequests.filter(isVisibleHistory).every(
        (request) => request.dateFrom === initialRequest.dateFrom && request.dateTo === initialRequest.dateTo && request.offset === 0
      )).toBe(true);

      fireEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
      expect(screen.getByLabelText('Estado de venta')).toHaveValue('all');
    } finally {
      harness.useRealHistory = false;
    }
  });

  it('returns from history and trash when persisted tab state cannot be updated', async () => {
    window.sessionStorage.setItem('lanzo_ai_report_ui_v1', JSON.stringify({ activeTab: 'history' }));
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
      fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
      expect(await screen.findByTestId('sales-history')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Papelera' }));
      expect(screen.getByRole('button', { name: 'Papelera' })).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Estadisticas Clave' }));
      expect(await screen.findByTestId('stats-period')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Historial y Papelera' }));
      expect(screen.getByRole('button', { name: 'Papelera' })).toHaveAttribute('aria-pressed', 'true');
    } finally {
      write.mockRestore();
      window.sessionStorage.removeItem('lanzo_ai_report_ui_v1');
    }
  });

  it('discards a delayed administrator report after changing to a staff session', async () => {
    const admin = { status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] };
    const view = renderDashboard(admin);
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('20'));
    expect(screen.getByTestId('stats-scope')).toHaveTextContent('license');
    const adminKey = harness.getOverviewReport.mock.calls[0][1].cacheContextKey;

    let resolveAdmin;
    harness.getOverviewReport.mockImplementationOnce((filters) => new Promise((resolve) => {
      resolveAdmin = () => resolve(overviewFor(filters, { overview: { net_sales_total: 1836 } }));
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver 7 días' }));
    await waitFor(() => expect(resolveAdmin).toBeTypeOf('function'));
    expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('unavailable');

    harness.actor = { status: 'granted', actorType: 'staff', actorId: 'staff-basic', sessionId: 'session-b', permissions: ['reports'], generation: 2 };
    harness.getOverviewReport.mockImplementation(async (filters) => overviewFor(filters, { overview: { net_sales_total: 235 } }));
    view.rerender(<MemoryRouter initialEntries={['/ventas?tab=stats']}><DashboardPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('235'));
    expect(screen.getByTestId('stats-scope')).toHaveTextContent('mine');
    const [staffFilters, staffOptions] = harness.getOverviewReport.mock.calls.at(-1);
    expect(staffFilters.scope).toBe('mine');
    expect(staffOptions.cacheContextKey).not.toBe(adminKey);
    await act(async () => resolveAdmin());
    expect(screen.getByTestId('stats-net-sales')).toHaveTextContent('235');
    expect(screen.getByTestId('stats-scope')).toHaveTextContent('mine');
  });

  it('does not reuse a history snapshot when no actor session is granted', async () => {
    renderDashboard({ status: 'locked', actorId: null, sessionId: null, permissions: [], generation: 2 });

    fireEvent.click(await screen.findByRole('button', { name: 'Historial y Papelera' }));
    await waitFor(() => expect(harness.getSalesFinalHistory).toHaveBeenCalledTimes(1));

    expect(harness.getSalesFinalHistory).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'mine', limit: 50, offset: 0 }),
      { cacheContextKey: null }
    );
  });
});

it('renders the real official overview while insights wait and ignores a stale failure', async () => {
  harness.realGrid = true;
  try {
    let rejectOld;
    harness.getSalesFinalBusinessInsights.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
    expect(await screen.findByText('$20.00')).toBeVisible();
    expect(screen.getByText(/Consultando evolución/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '7 días' }));
    expect(await screen.findByText(/falta el agregado oficial/)).toBeVisible();
    await act(async () => rejectOld(new Error('old')));
    expect(screen.queryByText(/Falló la consulta/)).toBeNull();
    harness.getSalesFinalBusinessInsights.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '15 días' }));
    expect(await screen.findByText(/Falló la consulta/)).toBeVisible();
    expect(screen.getByText('$20.00')).toBeVisible();
  } finally { harness.realGrid = false; }
});

it('keeps the staff failure and overview when an old admin aggregate resolves', async () => {
  harness.realGrid = true;
  try {
    let resolveAdmin;
    harness.getSalesFinalBusinessInsights.mockImplementationOnce(() => new Promise(resolve => { resolveAdmin = resolve; }));
    const view = renderDashboard({ status: 'granted', actorType: 'admin', actorId: 'admin-a', sessionId: 'session-a', permissions: ['*'] });
    expect(await screen.findByText(/Consultando evolución/)).toBeVisible();
    harness.actor = { status: 'granted', actorType: 'staff', actorId: 'staff-basic', sessionId: 'session-b', permissions: ['reports'], generation: 2 };
    harness.getOverviewReport.mockImplementation(async filters => overviewFor(filters, { overview: { net_sales_total: 235 } }));
    harness.getSalesFinalBusinessInsights.mockRejectedValueOnce(new Error('staff'));
    view.rerender(<MemoryRouter initialEntries={['/ventas?tab=stats']}><DashboardPage /></MemoryRouter>);
    expect(await screen.findByText(/Falló la consulta/)).toBeVisible();
    await act(async () => resolveAdmin({ success: true, scope: 'license' }));
    expect(screen.getByText(/Falló la consulta/)).toBeVisible();
    expect(screen.getByText('$235.00')).toBeVisible();
  } finally { harness.realGrid = false; }
});
