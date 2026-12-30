// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../services/cajaProjection', async (importOriginal) => {
  const actual = await importOriginal();
  return { resolveCashSessionAmounts: (session, totals, options) => options.isCloudCash
    ? actual.resolveCashSessionAmounts(session, totals, options) : ({
    fondoInicial: '100', ventasContado: '50', abonosFiado: '10',
    entradasEfectivo: '5', salidasEfectivo: '2', totalTeorico: '163',
    reconciliation: {
      unlinkedTechnicalPayments: [{ id: 'unlinked' }],
      unlinkedTechnicalPaymentsAmount: '3',
      paymentsWithMissingCashMovementRecord: [{ id: 'missing', amount: '4' }],
      paymentsWithInvalidCashMovementLink: [],
      probableLegacyCashBackingAmount: '0',
      unverifiedHistoricalPaymentsAmount: '4',
      layawayCashCollected: '0', customerCreditCollections: '0',
      manualEntries: '0', positiveAdjustments: '0',
      recognizedSales: '50', layawayCompletedRevenue: '0',
      layawayPendingAdvances: '0', layawayCompletedGrossProfit: '0',
      unclassifiedDifference: '0'
    }
  }) };
});
vi.mock('../../../../services/layawayFinancialProjection', () => ({
  hasHistoricalIntegrityWarning: () => true
}));

import CajaStatusCard from '../CajaStatusCard';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('CajaStatusCard progressive disclosure', () => {
  it('keeps the general Caja print action available without a receipt open', () => {
    const printCurrentView = vi.fn();
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-general-print', monto_inicial: '100', fecha_apertura: '2026-08-14T10:00:00.000Z' }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
        isBackupLoading={false}
        isCloudCash={false}
        onImprimir={printCurrentView}
      />
    );

    fireEvent.click(screen.getByText('Más herramientas'));
    fireEvent.click(screen.getByRole('button', { name: 'Imprimir vista actual de Caja' }));

    expect(printCurrentView).toHaveBeenCalledTimes(1);
    expect(document.body).not.toHaveClass('cash-close-receipt-printing');
  });

  it('renders the complete opening instant in the business timezone', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'));
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-time', monto_inicial: '100', fecha_apertura: '2026-12-08T21:58:04.000Z' }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        businessTimezone="America/Merida"
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
      />
    );

    const time = screen.getByText('08/12/2026, 15:58:04', { selector: 'time' });
    expect(time).toHaveAttribute('datetime', '2026-12-08T21:58:04.000Z');
    expect(screen.getByText(/Fecha y hora de apertura:/)).toBeVisible();
  });

  it.each([
    [null, 'Fecha de apertura no disponible'],
    ['', 'Fecha de apertura no disponible'],
    ['invalid', 'Fecha de apertura inválida'],
    ['2026-02-30', 'Fecha de apertura inválida'],
    ['2026-02-30T21:58:04.000Z', 'Fecha de apertura inválida']
  ])('shows the authoritative opening-date status for %s', (openedAt, expectedLabel) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T21:58:04.000Z'));
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-opening-status', fecha_apertura: openedAt }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        businessTimezone="America/Merida"
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
      />
    );

    expect(screen.getByText(expectedLabel)).toBeVisible();
    expect(document.querySelector('.status-meta time')).not.toBeInTheDocument();
    expect(screen.queryByText(/Abierta hace/)).not.toBeInTheDocument();
  });

  it('marks a future opening as inconsistent while retaining the semantic timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T21:58:04.000Z'));
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-future', fecha_apertura: '2026-12-08T21:58:05.000Z' }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        businessTimezone="America/Merida"
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
      />
    );

    expect(document.querySelector('.caja-business-instant--future'))
      .toHaveTextContent('Fecha de apertura inconsistente');
    expect(screen.getByText('08/12/2026, 15:58:05', { selector: 'time' }))
      .toHaveAttribute('datetime', '2026-12-08T21:58:05.000Z');
    expect(screen.queryByText(/Abierta hace/)).not.toBeInTheDocument();
  });

  it('keeps a valid date-only opening date without inventing a time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T21:58:04.000Z'));
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-date-only', fecha_apertura: '2026-12-08' }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        businessTimezone="America/Merida"
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
      />
    );

    expect(screen.getByText('08/12/2026', { selector: 'time' }))
      .toHaveAttribute('datetime', '2026-12-08');
  });

  it('keeps the hero and integrity warning visible while detailed metrics stay collapsed', () => {
    const onEditarFondoInicial = vi.fn();
    render(
      <CajaStatusCard
        cajaActual={{ monto_inicial: '100', fecha_apertura: '2026-08-14T10:00:00.000Z', responsable_apertura: 'Ana' }}
        totalesTurno={{ ventasContado: '50', abonosFiado: '10' }}
        excesoLiquidez={false}
        porcentajeLiquidez={20}
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
        isBackupLoading={false}
        isCloudCash={false}
        onEditarFondoInicial={onEditarFondoInicial}
        onBackup={vi.fn()}
        onReporte={vi.fn()}
        onResumen={vi.fn()}
        onImprimir={vi.fn()}
      />
    );

    expect(screen.getByText(/Efectivo te.rico de mi caja/)).toBeVisible();
    expect(screen.getByText(/Fecha y hora de apertura:/)).toBeVisible();
    expect(screen.getByText(/Advertencia de integridad hist.rica/)).toBeVisible();
    expect(screen.getByText('Fondo inicial')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Respaldo' })).not.toBeVisible();

    fireEvent.click(screen.getByText('Ver desglose del turno'));
    expect(screen.getByText('Fondo inicial')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Editar fondo inicial' }));
    expect(onEditarFondoInicial).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Más herramientas'));
    expect(screen.getByRole('button', { name: 'Respaldo' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reporte' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Resumen' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Imprimir vista actual de Caja' })).toBeVisible();
  });

  it('keeps the operational status distinct from the recent activity timestamp', () => {
    render(
      <CajaStatusCard
        cajaActual={{ id: 'cash-active', monto_inicial: '100', fecha_apertura: '2026-08-14T10:00:00.000Z' }}
        totalesTurno={{ ventasContado: '0', abonosFiado: '0' }}
        porcentajeLiquidez={0}
        lastActivity="2026-08-14T11:00:00.000Z"
        CAJA_CONFIG={{ MAX_CASH_THRESHOLD: 50000 }}
      />
    );

    expect(screen.getByText('Turno activo')).toBeVisible();
    expect(screen.getByText(/Actividad reciente:/)).toBeVisible();
    expect(screen.queryByText('Activo ahora')).not.toBeInTheDocument();
    expect(screen.queryByText('Estado: abierta')).not.toBeInTheDocument();
    expect(screen.getByText('% del límite sugerido de efectivo')).toBeVisible();
    expect(screen.queryByText('Liquidez acumulada')).not.toBeInTheDocument();
  });
});

it('waits for an authoritative Cloud balance and follows the current session', () => {
  const totals = { ventasContado: '340', abonosFiado: '0' };
  const open = { id: 'turno-a', monto_inicial: '845' };
  const card = (session, isReadOnly = false) => (
    <CajaStatusCard cajaActual={session} totalesTurno={totals} porcentajeLiquidez={0}
      isCloudCash isReadOnly={isReadOnly} />
  );
  const view = render(card(open));
  expect(screen.getByRole('status')).toHaveTextContent('Cloud no devolvió un importe esperado verificable');
  expect(screen.queryByText('$1185.00')).toBeNull();
  for (const total of ['845', '935', '965', '965', '875']) {
    view.rerender(card({ ...open, total_teorico_cloud: total }));
    expect(screen.getByText(`$${total}.00`, { selector: ".cash-hero-amount" })).toBeVisible();
  }
  view.rerender(card({ ...open, total_teorico_cloud: '875' }, true));
  expect(screen.getByRole('heading', { name: 'Último saldo Cloud disponible' })).toBeVisible();
  view.rerender(card({ id: 'turno-b', monto_inicial: '50' }));
  expect(screen.getByRole('status')).toHaveTextContent('Cloud no devolvió un importe esperado verificable');
  expect(screen.queryByText('$875.00')).toBeNull();
});

it('does not display a contradictory Cloud expected balance as zero or as confirmed cash', () => {
  render(
    <CajaStatusCard
      cajaActual={{
        id: 'turno-conflictivo',
        cloudCash: true,
        expected_cash_total: '7',
        total_teorico_cloud: '0'
      }}
      totalesTurno={{ ventasContado: '7', abonosFiado: '0' }}
      isCloudCash
    />
  );

  expect(screen.getByRole('status')).toHaveTextContent('contradictorio');
  expect(screen.queryByText('$7.00')).not.toBeInTheDocument();
  expect(screen.queryByText('$0.00', { selector: '.cash-hero-amount' })).not.toBeInTheDocument();
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
});
