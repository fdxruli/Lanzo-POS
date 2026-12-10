import { describe, expect, it } from 'vitest';
import { getCashMovementPresentation } from '../cashMovementPresentation';

describe('cash movement presentation', () => {
  it('shows cash inflows and outflows with their actual signs and friendly labels', () => {
    expect(getCashMovementPresentation({ type: 'venta', amount: '25', concept: 'V-000066' })).toMatchObject({
      amount: '+$25.00', title: 'V-000066', paymentSummary: 'Efectivo', cashEffect: 'inflow'
    });
    expect(getCashMovementPresentation({ type: 'ajuste_salida', amount: '5', concept: 'Diferencia' })).toMatchObject({
      amount: '-$5.00', title: '[Ajuste de salida] Diferencia', label: 'Ajuste de salida', cashEffect: 'outflow'
    });
  });

  it('keeps noncash payments unsigned and labels card or transfer only when the sale says so', () => {
    const unspecified = getCashMovementPresentation({ type: 'venta_tarjeta', amount: '30', concept: 'V-000001' });
    expect(unspecified).toMatchObject({
      amount: '$30.00', badge: 'Pago no efectivo',
      paymentSummary: 'Pago no efectivo · método no especificado', cashEffect: 'none'
    });

    const transfer = getCashMovementPresentation({
      type: 'venta_tarjeta', amount: '30', sale: { posFolio: 'V-000002', paymentMethod: 'transfer' }
    });
    expect(transfer).toMatchObject({ amount: '$30.00', title: 'V-000002', paymentSummary: 'Transferencia' });
  });

  it('shows the explicitly recorded payment mix without changing the cash movement amount', () => {
    const presentation = getCashMovementPresentation({
      type: 'venta', amount: '33.34', sale: {
        posFolio: 'V-000003', paymentMethod: 'mixed', payments: [
          { method: 'cash', amount: '33.34' },
          { method: 'card', amount: '33.33' },
          { method: 'transfer', amount: '33.33' }
        ]
      }
    });

    expect(presentation.amount).toBe('+$33.34');
    expect(presentation.paymentSummary).toBe('Efectivo $33.34');
    expect(presentation.secondaryReference).toBe('Venta local');
    expect(presentation.salesChannel).toBe('local');

    const noncash = getCashMovementPresentation({
      type: 'venta_tarjeta', amount: '66.66', sale: {
        id: 'sale-3', posFolio: 'V-000003', paymentMethod: 'mixed', payments: [
          { method: 'cash', amount: '33.34' },
          { method: 'card', amount: '33.33' },
          { method: 'transfer', amount: '33.33' }
        ]
      }
    });
    expect(noncash.paymentSummary).toBe('Tarjeta $33.33 · Transferencia $33.33');
  });

  it('keeps the sale origin while rendering an explicit split only once', () => {
    const presentation = getCashMovementPresentation({
      type: 'venta', amount: '31', secondaryReference: 'Venta V-000034 · Ecommerce · Tarjeta $21.00', sale: {
        id: 'sale-1', folio: 'V-000034', salesChannel: 'ecommerce', paymentMethod: 'mixed',
        payments: [{ method: 'cash', amount: '10' }, { method: 'card', amount: '21' }]
      }
    });

    expect(presentation.secondaryReference).toBe('Venta V-000034 · Ecommerce');
    expect(presentation.paymentSummary).toBe('Efectivo $10.00');
  });
});
