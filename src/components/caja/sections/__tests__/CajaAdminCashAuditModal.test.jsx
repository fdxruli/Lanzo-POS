// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CajaAdminCashAuditModal from '../CajaAdminCashAuditModal';

afterEach(cleanup);

const detail = {
  success: true,
  cashSession: {
    id: 'cash-1196',
    status: 'open',
    responsible_name: 'Caja sintetica',
    opened_at: '2026-08-14T10:00:00.000Z',
    opening_amount: '100',
    cash_sales_total: '1000',
    customer_payments_total: '96',
    cash_entries_total: '0',
    cash_exits_total: '0',
    expected_cash_total: '1196',
    cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
    server_version: 4,
    sales_count: 2
  },
  movements: [{ id: 'move-1', type: 'venta_efectivo', amount: '1000', concept: 'Venta sintetica', created_at: '2026-08-14T10:10:00.000Z' }],
  auditEvents: [{ id: 'audit-1', event_type: 'OPENED', actor_name: 'Administrador', created_at: '2026-08-14T10:00:00.000Z' }]
};

const renderModal = (overrides = {}) => {
  const getDetail = vi.fn().mockResolvedValue(detail);
  const closeAdmin = vi.fn().mockResolvedValue({ success: true });
  render(<CajaAdminCashAuditModal cashSessionId="cash-1196" onClose={vi.fn()} getCashSessionDetailForAudit={getDetail} cerrarCajaAdministrativamente={closeAdmin} {...overrides} />);
  return { getDetail, closeAdmin };
};

describe('CajaAdminCashAuditModal', () => {
  it('shows the complete opening, movement and audit event timestamps in business time', async () => {
    renderModal({ businessTimezone: 'America/Merida' });
    await screen.findByText('Caja sintetica');

    const openedAt = document.querySelector('.admin-cash-audit-summary time');
    expect(openedAt).toHaveTextContent('14/08/2026, 04:00:00');
    expect(openedAt).toHaveAttribute('datetime', '2026-08-14T10:00:00.000Z');
    fireEvent.click(screen.getByText(/movimientos \(1\)/i));
    expect([...document.querySelectorAll('.admin-cash-audit-stream time')].map((time) => time.textContent))
      .toEqual(['14/08/2026, 04:10:00', '14/08/2026, 04:00:00']);
  });

  it('loads one selected session on demand and renders movements/events', async () => {
    const { getDetail } = renderModal();
    await screen.findByText('Caja sintetica');
    expect(screen.getByText('Estación identificada · sin nombre personalizado')).toBeVisible();
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Pendiente de conteo');
    expect(screen.getByText('Dispositivo registrado')).toBeVisible();
    expect(screen.queryByText('cash_station_device_550e8400-e29b-41d4-a716-446655440000')).not.toBeInTheDocument();
    expect(getDetail).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText(/movimientos \(1\)/i));
    expect(screen.getByText(/Venta sintetica/)).toBeVisible();
    expect(screen.getByText(/OPENED/)).toBeVisible();
  });

  it.each([
    ['unknown', undefined, 'Dato no disponible'],
    ['explicitly unverified', 'admin_unverified', 'No contado']
  ])('distinguishes a closed session with missing count when its mode is %s', async (_label, closingMode, countLabel) => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        cashSession: {
          ...detail.cashSession,
          status: 'closed',
          closing_mode: closingMode,
          closing_counted_amount: null,
          cash_difference: null
        }
      })
    });

    await screen.findByText('Caja sintetica');
    expect(screen.getByText('Efectivo contado al cerrar').parentElement).toHaveTextContent(countLabel);
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Diferencia no determinada');
  });

  it('keeps an explicit zero count and marks an invalid difference unavailable', async () => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        cashSession: {
          ...detail.cashSession,
          status: 'closed',
          closing_mode: 'admin_audited',
          closing_counted_amount: '0',
          cash_difference: 'not-a-number'
        }
      })
    });

    await screen.findByText('Caja sintetica');
    expect(screen.getByText('Efectivo contado al cerrar').parentElement).toHaveTextContent('$0.00');
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Dato no disponible');
  });

  it('shows missing or contradictory expected cash as unavailable without calculating against zero', async () => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        cashSession: {
          ...detail.cashSession,
          expected_cash_total: '7',
          total_teorico_cloud: '0'
        }
      })
    });

    await screen.findByText('Caja sintetica');
    const expectedCash = screen.getByText('Efectivo esperado').parentElement;
    expect(expectedCash).toHaveTextContent('Datos contradictorios');
    expect(expectedCash).not.toHaveTextContent('$0.00');
    expect(screen.queryByText('$7.00')).not.toBeInTheDocument();
  });

  it('uses the shared cash effect and explicit payment details in the admin movement stream', async () => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        movements: [
          {
            id: 'cash-sale', type: 'venta', amount: '33.34', concept: 'V-000066', created_at: '2026-08-14T10:10:00.000Z',
            sale: {
              id: 'sale-66', posFolio: 'V-000066', paymentMethod: 'mixed', payments: [
                { method: 'cash', amount: '33.34' },
                { method: 'card', amount: '33.33' },
                { method: 'transfer', amount: '33.33' }
              ]
            }
          },
          {
            id: 'cash-sale-noncash', type: 'venta_tarjeta', amount: '66.66', concept: 'V-000066', created_at: '2026-08-14T10:10:00.000Z',
            secondaryReference: 'Venta local · Tarjeta $33.33 · Transferencia $33.33',
            sale: {
              id: 'sale-66', posFolio: 'V-000066', paymentMethod: 'mixed', payments: [
                { method: 'cash', amount: '33.34' },
                { method: 'card', amount: '33.33' },
                { method: 'transfer', amount: '33.33' }
              ]
            }
          },
          { id: 'unknown-method', type: 'venta_tarjeta', amount: '10', concept: 'Venta V-000067' }
        ]
      })
    });
    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByText(/movimientos \(3\)/i));

    expect(screen.getByText(/\+\$33\.34/)).toBeVisible();
    expect(screen.getByText(/Efectivo \$33\.34/)).toBeVisible();
    expect(screen.getByText(/Tarjeta \$33\.33 · Transferencia \$33\.33/)).toBeVisible();
    const unspecifiedMethodRow = screen.getByText(/Pago no efectivo · método no especificado/).closest('p');
    expect(unspecifiedMethodRow).toHaveTextContent('$10.00');
    expect(unspecifiedMethodRow).toHaveTextContent('Venta V-000067');
    expect(screen.queryByText(/venta_tarjeta/)).not.toBeInTheDocument();
  });

  it.each([
    [{}, 'No disponible'],
    [{ movements: [] }, '0']
  ])('shows the opening reference and the available movement count (%j)', async (response, count) => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        movements: [],
        response,
        cashSession: {
          ...detail.cashSession,
          opening_amount: '1000',
          opening_counted_amount: '1000',
          opening_suggested_amount: 0,
          opening_difference: '1000'
        }
      })
    });
    await screen.findByText('Caja sintetica');
    expect(within(screen.getByText('Fondo de referencia al abrir').parentElement).getByText('$0.00')).toBeVisible();
    expect(within(screen.getByText('Diferencia de apertura respecto al fondo de referencia').parentElement).getByText('Sobrante · $1,000.00')).toBeVisible();
    expect(screen.getByText(`Movimientos (${count}) y eventos (1)`)).toBeVisible();
  });

  it('renders the safe opening device name and station label without exposing identifiers', async () => {
    renderModal({
      getCashSessionDetailForAudit: vi.fn().mockResolvedValue({
        ...detail,
        cashSession: {
          ...detail.cashSession,
          opened_by_device_name: 'Caja mostrador'
        }
      })
    });

    const visibleLabels = await screen.findAllByText('Caja mostrador');
    expect(screen.getByText('Estación')).toBeVisible();
    expect(screen.getByText('Dispositivo de apertura')).toBeVisible();
    expect(visibleLabels.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('cash_station_device_550e8400-e29b-41d4-a716-446655440000')).not.toBeInTheDocument();
  });

  it('requires a physical count for audited close and previews the correct difference', async () => {
    renderModal();
    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    expect(screen.getByRole('button', { name: /revisar confirmación/i })).toBeDisabled();
    expect(screen.getByText('Diferencia orientativa:').parentElement).toHaveTextContent('Pendiente de conteo');
    fireEvent.change(screen.getByLabelText(/efectivo contado/i), { target: { value: '1180' } });
    expect(screen.getByText(/Faltante · \$16\.00/)).toBeVisible();
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    expect(screen.getByRole('button', { name: /revisar confirmación/i })).toBeEnabled();
  });

  it('sends the denomination total to PRO close and preserves the count after an authoritative totals change', async () => {
    const onClose = vi.fn();
    const getCashSessionDetailForAudit = vi.fn().mockResolvedValue({
      ...detail,
      cashSession: { ...detail.cashSession, expected_cash_total: '355.50' }
    });
    const closeAdmin = vi.fn()
      .mockResolvedValueOnce({
        success: false,
        code: 'CASH_TOTALS_CHANGED',
        message: 'Los totales cambiaron.',
        response: {
          cash_session: {
            ...detail.cashSession,
            server_version: 5,
            expected_cash_total: '356.00'
          }
        }
      })
      .mockResolvedValueOnce({ success: true });
    render(
      <CajaAdminCashAuditModal
        cashSessionId="cash-1196"
        onClose={onClose}
        getCashSessionDetailForAudit={getCashSessionDetailForAudit}
        cerrarCajaAdministrativamente={closeAdmin}
      />
    );

    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Billete de $200' }), { target: { value: '1' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Billete de $100' }), { target: { value: '1' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Billete de $20' }), { target: { value: '2' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de $10' }), { target: { value: '1' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de $5' }), { target: { value: '1' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de 50 centavos' }), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.50');

    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));
    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(1));
    expect(closeAdmin.mock.calls[0][0]).toMatchObject({
      closingMode: 'admin_audited',
      countedAmount: '355.5',
      expectedVersion: 4
    });

    expect(await screen.findByText(/efectivo esperado cambió/i)).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Conteo por denominaciones' })).toBeChecked();
    expect(screen.getByLabelText('Cantidad de piezas: Moneda de 50 centavos')).toHaveValue('1');
    expect(screen.getByText(/Diferencia orientativa/i)).toHaveTextContent('Faltante · $0.50');

    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de 50 centavos' }), { target: { value: '2' } });
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$356.00');
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(2));
    expect(closeAdmin.mock.calls[1][0]).toMatchObject({
      closingMode: 'admin_audited',
      countedAmount: '356',
      expectedVersion: 5
    });
    expect(closeAdmin.mock.calls[1][0].idempotencyKey).not.toBe(closeAdmin.mock.calls[0][0].idempotencyKey);
    expect(onClose).toHaveBeenCalledWith({
      closed: true,
      cashSessionId: 'cash-1196',
      cashSession: null,
      closingMode: 'admin_audited'
    });
  });

  it('represents unverified close with unavailable count and undetermined difference', async () => {
    renderModal();
    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByText(/no existe un conteo/i));
    expect(screen.getByText(/Este cierre no afirma cuánto efectivo existía físicamente/)).toBeVisible();
    expect(screen.getByText(/Conteo: No disponible\. Diferencia: No determinada\./)).toBeVisible();
    expect(screen.queryByLabelText(/efectivo contado/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\$-1196\.00/)).not.toBeInTheDocument();
  });

  it('requires a reason/comment for unverified and sends null money fields', async () => {
    const { closeAdmin } = renderModal();
    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByText(/no existe un conteo/i));
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'historical_test' } });
    expect(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/comentarios/i), { target: { value: 'No existe conteo fisico verificable.' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));
    await waitFor(() => expect(closeAdmin).toHaveBeenCalledWith(expect.objectContaining({ closingMode: 'admin_unverified', countedAmount: null, nextShiftFund: null })));
  });

  it('uses a new idempotency key and refreshed version after a confirmed conflict', async () => {
    const onClose = vi.fn();
    const closeAdmin = vi.fn()
      .mockResolvedValueOnce({
        success: false,
        code: 'VERSION_CONFLICT',
        response: {
          cash_session: {
            ...detail.cashSession,
            server_version: 5,
            expected_cash_total: '1200'
          }
        }
      })
      .mockResolvedValueOnce({ success: true });
    renderModal({ onClose, cerrarCajaAdministrativamente: closeAdmin });

    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    fireEvent.change(screen.getByLabelText(/efectivo contado/i), { target: { value: '1180' } });
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(1));
    const firstAttempt = closeAdmin.mock.calls[0][0];
    expect(firstAttempt).toMatchObject({ expectedVersion: 4 });
    expect(screen.getByText(/actualizamos los datos/i)).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/\$1,200\.00/)).toBeVisible();
    expect(screen.getByText(/Faltante · \$20\.00/)).toBeVisible();
    expect(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(2));
    const secondAttempt = closeAdmin.mock.calls[1][0];
    expect(secondAttempt).toMatchObject({ expectedVersion: 5 });
    expect(secondAttempt.idempotencyKey).not.toBe(firstAttempt.idempotencyKey);
    expect(onClose).toHaveBeenCalledWith({
      closed: true,
      cashSessionId: 'cash-1196',
      cashSession: null,
      closingMode: 'admin_audited'
    });
  });

  it('refreshes totals and requires a new explicit confirmation/key after CASH_TOTALS_CHANGED', async () => {
    const onClose = vi.fn();
    const closeAdmin = vi.fn()
      .mockResolvedValueOnce({
        success: false,
        code: 'CASH_TOTALS_CHANGED',
        message: 'Los totales cambiaron.',
        response: {
          cash_session: {
            ...detail.cashSession,
            status: 'open',
            server_version: 8,
            expected_cash_total: '1210'
          }
        }
      })
      .mockResolvedValueOnce({ success: true });
    renderModal({ onClose, cerrarCajaAdministrativamente: closeAdmin });

    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    fireEvent.change(screen.getByLabelText(/efectivo contado/i), { target: { value: '1180' } });
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(1));
    const firstAttempt = closeAdmin.mock.calls[0][0];
    expect(screen.getByText(/efectivo esperado cambió/i)).toBeVisible();
    expect(screen.getByText(/\$1,210\.00/)).toBeVisible();
    expect(screen.getByText(/Faltante · \$30\.00/)).toBeVisible();
    expect(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i })).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(2));
    const secondAttempt = closeAdmin.mock.calls[1][0];
    expect(secondAttempt).toMatchObject({ expectedVersion: 8 });
    expect(secondAttempt.idempotencyKey).not.toBe(firstAttempt.idempotencyKey);
    expect(onClose).toHaveBeenCalledWith({
      closed: true,
      cashSessionId: 'cash-1196',
      cashSession: null,
      closingMode: 'admin_audited'
    });
  });

  it('passes the target station and blocks a second click while the outcome is pending', async () => {
    const onClose = vi.fn();
    let resolveClose;
    const closeAdmin = vi.fn().mockImplementation(() => new Promise((resolve) => {
      resolveClose = resolve;
    }));
    renderModal({ onClose, cerrarCajaAdministrativamente: closeAdmin });

    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    fireEvent.change(screen.getByLabelText(/efectivo contado/i), { target: { value: '1196' } });
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));

    const submitButton = screen.getByRole('button', { name: /confirmar cierre administrativo/i });
    fireEvent.click(submitButton);
    await waitFor(() => expect(closeAdmin).toHaveBeenCalledTimes(1));
    expect(closeAdmin).toHaveBeenCalledWith(expect.objectContaining({
      targetCashStationId: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000'
    }));
    expect(submitButton).toBeDisabled();
    fireEvent.click(submitButton);
    expect(closeAdmin).toHaveBeenCalledTimes(1);

    resolveClose({
      success: false,
      operationPending: true,
      financialStatus: 'PENDING_RECEIPT'
    });
    expect((await screen.findAllByText(/no la repitas/i)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /operación en verificación/i })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows thrown submit errors and always restores the submit action', async () => {
    const onClose = vi.fn();
    const closeAdmin = vi.fn().mockRejectedValue(new Error('El servidor rechazó el cierre.'));
    renderModal({ onClose, cerrarCajaAdministrativamente: closeAdmin });

    await screen.findByText('Caja sintetica');
    fireEvent.click(screen.getByRole('button', { name: 'Conté físicamente esta caja' }));
    fireEvent.change(screen.getByLabelText(/efectivo contado/i), { target: { value: '1196' } });
    fireEvent.change(screen.getByLabelText(/^motivo/i), { target: { value: 'operational_error' } });
    fireEvent.click(screen.getByRole('button', { name: /revisar confirmaci[oó]n/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirmar cierre administrativo/i }));

    expect(await screen.findByText('El servidor rechazó el cierre.')).toBeVisible();
    expect(screen.getByRole('button', { name: /confirmar cierre administrativo/i })).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
