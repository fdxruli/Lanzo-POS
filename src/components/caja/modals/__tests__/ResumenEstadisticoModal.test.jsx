// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ResumenEstadisticoModal from '../ResumenEstadisticoModal';

afterEach(cleanup);

const summary = (ticketPromedio) => ({
  tiempoTranscurrido: { horas: '2.00' },
  totalMovimientos: 4,
  fondoInicial: '100',
  ventasContado: '60',
  abonosFiado: '0',
  entradasExtras: '0',
  totalSalidas: '0',
  flujoNeto: '160',
  ventasPorHora: '30',
  ticketPromedio,
  ticketPromedioEstimado: null,
  alertas: { excesoLiquidez: false, salidasSignificativas: false }
});

describe('ResumenEstadisticoModal commercial ticket metric', () => {
  it('shows the exact commercial sale average and explains its denominator', () => {
    render(<ResumenEstadisticoModal
      show
      onClose={() => {}}
      resumenData={summary({ status: 'available', saleCount: 3, totalAmount: '74', averageAmount: '74' / 3 })}
      maxCashThreshold={50000}
    />);

    const metric = screen.getByText('Ticket promedio comercial').parentElement;
    expect(metric).toHaveTextContent('$24.67');
    expect(metric).toHaveTextContent('ventas cerradas del turno, con todos los medios de pago');
  });

  it.each([
    [{ status: 'no_sales', saleCount: 0, totalAmount: '0', averageAmount: null }, 'Sin ventas'],
    [{ status: 'unavailable', saleCount: null, totalAmount: null, averageAmount: null }, 'No disponible']
  ])('does not convert a missing average into zero', (ticketPromedio, expectedLabel) => {
    render(<ResumenEstadisticoModal
      show
      onClose={() => {}}
      resumenData={summary(ticketPromedio)}
      maxCashThreshold={50000}
    />);

    expect(screen.getByText('Ticket promedio comercial').parentElement).toHaveTextContent(expectedLabel);
  });
});
