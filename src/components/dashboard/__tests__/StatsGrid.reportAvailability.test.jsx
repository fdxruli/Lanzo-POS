// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StatsGrid from '../StatsGrid';
import CloudFinalStatsGrid from '../CloudFinalStatsGrid';
import { reportingService } from '../../../services/db/reporting';

vi.mock('../../../services/db/reporting', () => ({
  reportingService: { getDashboardReport: vi.fn() }
}));
vi.mock('../../../store/useStatsStore', () => ({
  useStatsStore: (selector) => selector({ forceRecalculate: vi.fn() })
}));
vi.mock('../TopProducts', () => ({ default: () => null }));
vi.mock('../TopCustomers', () => ({ default: () => null }));
vi.mock('../TrendChart', () => ({
  AreaTrendChart: ({ data }) => <output data-testid="area-values">{data.map((point) => point.value).join(',')}</output>,
  BarWeekdayChart: ({ data }) => <output data-testid="bar-values">{data.map((point) => point.value).join(',')}</output>
}));
vi.mock('../TrendChart', () => ({
  AreaTrendChart: ({ data }) => <output data-testid="area-values">{data.map((point) => point.value).join(',')}</output>,
  BarWeekdayChart: ({ data }) => <output data-testid="bar-values">{data.map((point) => point.value).join(',')}</output>
}));

const rubros = ['farmacia'];
const nonPharmacyRubros = ['abarrotes'];
const emptyReport = { sales: [], wasteLogs: [], customers: [], customerLedger: [], cancelledSales: [], cashReversalMovements: [] };
const sale = {
  id: 'qa-sale', status: 'closed', timestamp: '2026-12-01T12:00:00.000Z',
  total: 24, subtotal: 24, paymentMethod: 'efectivo', abono: 24,
  items: [{ id: 'qa-line', quantity: 2, lineTotal: 24, cost: 6 }]
};
const paidReport = { ...emptyReport, sales: [sale] };

function expectCard(container, label, value) {
  const grid = container.querySelector('.stats-grid-modern');
  expect(grid).not.toBeNull();
  const card = within(grid).getByText(label, { selector: '.card-label' }).closest('.stat-card-modern');
  expect(within(card).getByText(value, { exact: true, selector: '.card-value-main' })).toBeVisible();
}

function expectLocalValues(container, net, collected, profit) {
  expectCard(container, 'Ventas netas', net);
  expectCard(container, 'Cobrado', collected);
  expectCard(container, 'Ganancia bruta confirmada', profit);
}

beforeEach(() => {
  reportingService.getDashboardReport.mockReset();
  reportingService.getDashboardReport.mockImplementation(async ({ rangoFechas }) => rangoFechas ? emptyReport : paidReport);
});
afterEach(cleanup);

describe('Local dashboard report availability', () => {
  it('keeps wallet messaging out of a local non-pharmacy business', async () => {
    const { container } = render(<StatsGrid activeRubros={nonPharmacyRubros} businessTimezone="UTC" />);
    await waitFor(() => expectLocalValues(container, '$0.00', '$0.00', '$0.00'));
    expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
  });

  it('shows verified zero in an empty period and agrees with the chart for a paid pharmacy sale in Total', async () => {
    const { container } = render(<StatsGrid activeRubros={rubros} businessTimezone="UTC" />);
    await waitFor(() => expectLocalValues(container, '$0.00', '$0.00', '$0.00'));
    fireEvent.click(screen.getByRole('button', { name: 'Total' }));
    await waitFor(() => expectLocalValues(container, '$24.00', '$24.00', '$12.00'));
    expect(container.querySelector('.evolution-metric-value')).toHaveTextContent('$24.00');
    expect(screen.getByTestId('area-values')).toHaveTextContent('24');
    expect(screen.getByTestId('bar-values')).toHaveTextContent('24');
  });

  it('hides previous cards and charts on a failed period read and distinguishes failure from zero', async () => {
    const { container } = render(<StatsGrid activeRubros={rubros} businessTimezone="UTC" />);
    await waitFor(() => expectLocalValues(container, '$0.00', '$0.00', '$0.00'));
    fireEvent.click(screen.getByRole('button', { name: 'Total' }));
    await waitFor(() => expectLocalValues(container, '$24.00', '$24.00', '$12.00'));
    reportingService.getDashboardReport.mockRejectedValueOnce(new Error('read failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Hoy' }));
    expect(await screen.findByText('No disponible: no se pudo consultar el reporte local.')).toBeVisible();
    expect(container.querySelector('.stats-grid-modern')).toBeNull();
    expect(screen.queryByTestId('area-values')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bar-values')).not.toBeInTheDocument();
  });

  it('does not publish a slow previous filter result after a newer period is selected', async () => {
    const { container } = render(<StatsGrid activeRubros={rubros} businessTimezone="UTC" />);
    await waitFor(() => expectLocalValues(container, '$0.00', '$0.00', '$0.00'));
    let resolveOld;
    reportingService.getDashboardReport.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Total' }));
    await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
    expect(screen.getByText('Cargando cifras del período seleccionado…')).toBeVisible();
    expect(container.querySelector('.stats-grid-modern')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '7 días' }));
    await waitFor(() => expectLocalValues(container, '$0.00', '$0.00', '$0.00'));
    await act(async () => resolveOld(paidReport));
    expectLocalValues(container, '$0.00', '$0.00', '$0.00');
    expect(container.querySelector('.evolution-metric-value')).toHaveTextContent('$0.00');
  });

  it('does not hide an incomplete pharmacy cost behind a numeric zero', async () => {
    reportingService.getDashboardReport.mockResolvedValue({ ...paidReport,
      sales: [{ ...sale, items: [{ id: 'qa-line', quantity: 2, lineTotal: 24 }] }]
    });
    const { container } = render(<StatsGrid activeRubros={rubros} businessTimezone="UTC" />);
    await waitFor(() => expectLocalValues(container, '$24.00', '$24.00', 'Incompleto'));
  });
});

describe('Cloud official dashboard report availability', () => {
  const requestedRange = { dateFrom: '2026-12-01T00:00:00.000Z', dateTo: '2026-12-08T00:00:00.000Z' };
  const cloud = (net = 24, profit = 12) => ({
    success: true, scope: 'mine',
    dateRange: { date_from: requestedRange.dateFrom, date_to: requestedRange.dateTo },
    source: { mode: 'cloud_final', final: true, stale: false },
    overview: {
      financial_coverage_version: 1, net_sales_total: net, initial_collected_total: net,
      later_collected_total: 0, originated_credit_total: 0,
      gross_profit_total: profit, profit_status: 'definitive'
    }
  });
  const view = (reportData, extra = {}) => <CloudFinalStatsGrid reportData={reportData} requestedRange={requestedRange} period="last7" {...extra} />;
  function expectCloudValues(container, net, collected, profit) {
    expectCard(container, 'Ventas netas', net);
    expectCard(container, 'Cobrado', collected);
    expectCard(container, 'Ganancia bruta', profit);
  }

  it('mounts wallet independently and keeps old contracts unavailable without showing another period', () => {
    const report = cloud(15, 5);
    Object.assign(report.overview, { wallet_reporting_available: true, initial_collected_total: 12, wallet_applied_total: 3,
      originated_credit_total: 0, current_debt_total: 0, current_debt_scope: 'license' });
    const { container, rerender } = render(view(report));
    expectCloudValues(container, '$15.00', '$12.00', '$5.00');
    expect(screen.queryByRole('combobox', { name: 'Cliente para estadísticas' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Todos los clientes/)).not.toBeInTheDocument();
    const card = screen.getByText('Monedero aplicado').closest('.stat-card-modern');
    expect(within(card).getByText('$3.00')).toBeVisible();
    expect(screen.getByText(/Dinero recibido:/)).toBeVisible();
    expect(within(screen.getByText('Vendido a crédito').closest('.stat-card-modern')).getByText('$0.00')).toBeVisible();
    expect(within(screen.getByText('Pendiente por cobrar').closest('.stat-card-modern')).getByText('$0.00')).toBeVisible();
    rerender(view({ ...report, overview: { ...report.overview, wallet_applied_total: null } }));
    expect(within(screen.getByText('Monedero aplicado').closest('.stat-card-modern')).getByText('Incompleto')).toBeVisible();
    rerender(view({ ...cloud(), overview: { ...cloud().overview, wallet_reporting_available: true } }));
    expect(within(screen.getByText('Monedero aplicado').closest('.stat-card-modern')).getByText('No disponible')).toBeVisible();
    rerender(view(report, { requestedRange: { ...requestedRange, dateFrom: '2026-12-07T00:00:00.000Z' } }));
    expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
  });

  it('requires confirmed wallet availability and displays an accredited zero', () => {
    const report = cloud(0, 0);
    Object.assign(report.overview, { wallet_reporting_available: true, wallet_applied_total: 0 });
    const { rerender } = render(view(report));
    expect(within(screen.getByText('Monedero aplicado').closest('.stat-card-modern')).getByText('$0.00')).toBeVisible();
    for (const available of [false, null, undefined]) {
      rerender(view({ ...report, overview: { ...report.overview, wallet_reporting_available: available } }));
      expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
    }
    rerender(view({ ...report, source: { mode: 'cloud_final', final: true, stale: true } }));
    expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
  });

  it('does not reuse wallet visibility or amounts across actor contexts', () => {
    const report = cloud(15, 5);
    Object.assign(report.overview, { wallet_reporting_available: true, wallet_applied_total: 3 });
    report.statsRequestContext = { customerId: null, scope: 'mine', contextKey: 'actor-a',
      cacheContextKey: 'actor-a', ...requestedRange };
    const { rerender } = render(view(report, { statsCustomerContextKey: 'actor-a' }));
    expect(screen.getByText('Monedero aplicado')).toBeVisible();
    rerender(view({ ...report, statsRequestContext: { ...report.statsRequestContext, customerId: 'other-customer' } }, { statsCustomerContextKey: 'actor-a' }));
    expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
    expect(screen.getByText(/No se confirma el alcance o la sesión autorizada/)).toBeVisible();
    rerender(view(report, { statsCustomerContextKey: 'actor-b' }));
    expect(screen.queryByText('Monedero aplicado')).not.toBeInTheDocument();
  });

  it('shows official amounts and zeros, never a prior range or unconfirmed local fallback', () => {
    const { container, rerender } = render(view(cloud()));
    expectCloudValues(container, '$24.00', '$24.00', '$12.00');
    rerender(view(cloud(), { isLoading: true }));
    expectCloudValues(container, 'Cargando', 'Cargando', 'Cargando');
    rerender(view(cloud(), { requestedRange: { ...requestedRange, dateFrom: '2026-12-07T00:00:00.000Z' } }));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    rerender(view(null));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    rerender(view({ ...cloud(), source: { mode: 'local' } }));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    rerender(view(cloud(0, 0)));
    expectCloudValues(container, '$0.00', '$0.00', '$0.00');
  });

  it.each([
    [23, 2266, 430, 1836, 'last7', '2026-12-02T06:00:00.000Z'],
    [36, 4936, 1690, 3246, 'last15', '2026-11-24T06:00:00.000Z']
  ])('shows authorized business totals without subtracting cancellations twice (%s sales)', (count, gross, cancelled, net, period, dateFrom) => {
    const contextKey = 'license-qa:admin:session-a';
    const range = { dateFrom, dateTo: '2026-12-09T06:00:00.000Z' };
    const request = { customerId: null, scope: 'license', contextKey, cacheContextKey: contextKey, ...range };
    // Collection and cost amounts are synthetic: they intentionally differ from sales.
    const businessReport = { ...cloud(net, 600), scope: 'license', statsRequestContext: request,
      dateRange: { date_from: range.dateFrom, date_to: range.dateTo },
      overview: { ...cloud(net, 600).overview, net_sales_count: count, gross_sales_total: gross,
        cancelled_sales_total: cancelled, initial_collected_total: 1000, later_collected_total: 50 } };
    const props = { scope: 'license', statsCustomerContextKey: contextKey, requestedRange: range, period, businessTimezone: 'America/Merida' };
    const { container, rerender } = render(view(businessReport, props));
    const money = (value) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(value);
    expectCloudValues(container, money(net), money(1050), money(600));
    expect(screen.getByText(/Alcance consultado: Negocio/)).toBeVisible();
    const grid = within(container.querySelector('.stats-grid-modern'));
    for (const [label, value] of [['Número de ventas', String(count)], ['Ventas brutas', money(gross)], ['Canceladas', money(cancelled)]]) {
      const card = grid.getByText(label, { selector: '.card-label' }).closest('.stat-card-modern');
      expect(within(card).getByText(value, { selector: '.card-value-small' })).toBeVisible();
    }
    rerender(view({ ...businessReport, scope: 'mine' }, props));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    rerender(view(businessReport, { ...props, statsCustomerContextKey: 'license-qa:staff:session-b' }));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    rerender(view({ ...businessReport, source: { mode: 'cache', final: true, stale: true } }, props));
    expectCloudValues(container, 'No disponible', 'No disponible', 'No disponible');
    expect(screen.queryByText('Cloud oficial')).not.toBeInTheDocument();
  });

  it('preserves incomplete official costs and collections rather than coercing missing fields into zero', () => {
    const report = cloud();
    const { container } = render(view({ ...report, overview: { ...report.overview,
      later_collected_total: null, gross_profit_total: null, profit_status: 'incomplete'
    } }));
    expectCloudValues(container, '$24.00', 'Incompleto', 'Incompleto');
  });

  it('shows only reconciled official evolution and rankings for the matching actor, range, and scope', () => {
    const contextKey = 'license-qa:staff:session-a';
    const previousRange = { dateFrom: '2026-11-24T00:00:00.000Z', dateTo: requestedRange.dateFrom };
    const overview = cloud(24, 12);
    overview.scope = 'mine';
    overview.overview.net_sales_count = 1;
    overview.statsRequestContext = {
      customerId: null, scope: 'mine', contextKey, cacheContextKey: contextKey, ...requestedRange
    };
    const insights = {
      success: true,
      scope: 'mine',
      source: { mode: 'cloud_final', final: true, stale: false },
      dateRange: { date_from: requestedRange.dateFrom, date_to: requestedRange.dateTo },
      previous_date_range: { date_from: previousRange.dateFrom, date_to: previousRange.dateTo },
      statsRequestContext: {
        customerId: null, scope: 'mine', contextKey, cacheContextKey: contextKey,
        ...requestedRange, previousDateFrom: previousRange.dateFrom, previousDateTo: previousRange.dateTo
      },
      current_period: {
        net_sales_total: 24, sales_count: 1, unknown_amount_sales: 0,
        daily: [
          { period: '2026-12-01', net_sales_total: 24, sales_count: 1, unknown_amount_sales: 0 },
          ...Array.from({ length: 6 }, (_, index) => ({
            period: `2026-12-${String(index + 2).padStart(2, '0')}`,
            net_sales_total: 0,
            sales_count: 0,
            unknown_amount_sales: 0
          }))
        ]
      },
      previous_period: { net_sales_total: 20, sales_count: 1, unknown_amount_sales: 0 },
      rankings: {
        products_by_quantity: [{ product_id: 'p1', product_name: 'Producto uno', quantity: 2, net_sales_total: 24 }],
        products_by_revenue: [{ product_id: 'p1', product_name: 'Producto uno', quantity: 2, net_sales_total: 24 }],
        product_coverage: { complete_for_quantity: true, complete_for_revenue: true },
        top_customers: [{ customer_id: 'c1', customer_name: 'Cliente uno', purchases: 1, net_sales_total: 24 }],
        customer_coverage: { complete: true }
      }
    };
    const props = {
      statsCustomerContextKey: contextKey,
      requestedRange,
      previousRange,
      businessInsightsReport: insights
    };
    const { rerender } = render(view(overview, props));
    expect(screen.getByText('Evolución de ventas netas')).toBeVisible();
    expect(screen.getByText('Día de mayor actividad: 01/12 · 1 ventas')).toBeVisible();
    expect(screen.getByTestId('area-values')).toHaveTextContent('24');

    const incompleteDaily = {
      ...insights,
      current_period: { ...insights.current_period, daily: [{ period: '2026-12-01', net_sales_total: null, sales_count: 1 }] }
    };
    rerender(view(overview, { ...props, businessInsightsReport: incompleteDaily }));
    expect(screen.getByText(/La evolución diaria no está disponible/)).toBeVisible();
    expect(screen.queryByTestId('area-values')).not.toBeInTheDocument();

    const unknownCurrentAmount = {
      ...insights,
      current_period: { ...insights.current_period, unknown_amount_sales: 1 }
    };
    rerender(view(overview, { ...props, businessInsightsReport: unknownCurrentAmount }));
    expect(screen.getByText(/La evolución diaria no está disponible/)).toBeVisible();
    expect(screen.getByText(/Período anterior: \$20\.00/)).toBeVisible();
    expect(screen.queryByText(/vs\. período anterior/)).not.toBeInTheDocument();

    const unknownPreviousAmount = {
      ...insights,
      previous_period: { ...insights.previous_period, unknown_amount_sales: 1 }
    };
    rerender(view(overview, { ...props, businessInsightsReport: unknownPreviousAmount }));
    expect(screen.getByText('Período anterior: Cobertura incompleta')).toBeVisible();
    expect(screen.queryByText(/vs\. período anterior/)).not.toBeInTheDocument();

    rerender(view(overview, { ...props, businessInsightsReport: {
      ...insights, statsRequestContext: { ...insights.statsRequestContext, contextKey: 'another-actor' }
    } }));
    expect(screen.queryByText('Evolución de ventas netas')).not.toBeInTheDocument();
    expect(screen.getByText(/falta el agregado oficial completo para este período y alcance/)).toBeVisible();
  });
});
