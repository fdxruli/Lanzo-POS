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

const rubros = ['farmacia'];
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

  it('preserves incomplete official costs and collections rather than coercing missing fields into zero', () => {
    const report = cloud();
    const { container } = render(view({ ...report, overview: { ...report.overview,
      later_collected_total: null, gross_profit_total: null, profit_status: 'incomplete'
    } }));
    expectCloudValues(container, '$24.00', 'Incompleto', 'Incompleto');
  });
});
