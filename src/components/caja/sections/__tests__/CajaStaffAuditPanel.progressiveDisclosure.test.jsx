// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CajaStaffAuditPanel from '../CajaStaffAuditPanel';

afterEach(cleanup);

const staffSession = {
  id: 'staff-session-1',
  status: 'open',
  fecha_apertura: '2026-08-26T08:02:00.000Z',
  fecha_cierre: null,
  responsible_name: 'Ana García',
  staff_display_name: 'Ana García',
  opened_by_device_name: 'Caja Samsung',
  monto_inicial: '500',
  entradas_efectivo: '300',
  salidas_efectivo: '150',
  abonos_fiado: '200',
  expected_cash_total: '3450',
  diferencia: '0',
  movements_count: 18
};

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

const permutations = (values) => values.length < 2
  ? [values]
  : values.flatMap((value, index) => permutations([
    ...values.slice(0, index),
    ...values.slice(index + 1)
  ]).map((rest) => [value, ...rest]));

const replaceWindowPrint = () => {
  const hadPrint = Object.prototype.hasOwnProperty.call(window, 'print');
  const originalPrint = window.print;
  const print = vi.fn();
  Object.defineProperty(window, 'print', { configurable: true, writable: true, value: print });
  return {
    print,
    restore: () => {
      if (hadPrint) Object.defineProperty(window, 'print', { configurable: true, writable: true, value: originalPrint });
      else delete window.print;
    }
  };
};

describe('CajaStaffAuditPanel progressive disclosure', () => {
  it('keeps primary audit fields visible and secondary metrics behind Detalles', async () => {
    const listCashSessionsForAudit = vi.fn().mockResolvedValue({ cashSessions: [staffSession] });
    const onReviewSession = vi.fn();

    render(
      <CajaStaffAuditPanel
        adminCashSessions={[staffSession]}
        listCashSessionsForAudit={listCashSessionsForAudit}
        onReviewSession={onReviewSession}
      />
    );

    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('article').querySelector('.staff-audit-item-header strong')).toHaveTextContent('Caja Samsung');
    expect(screen.getByText('abierta')).toBeVisible();
    expect(screen.getByText('Apertura')).toBeVisible();
    expect(screen.getByText('$3,450.00')).toBeVisible();
    expect(screen.getByText('Diferencia de cierre')).toBeVisible();
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Pendiente de conteo');
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
    expect(screen.getByText('18')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Revisar' })).toBeVisible();

    expect(screen.getByText('Cierre')).not.toBeVisible();
    expect(screen.getByText('Monto inicial')).not.toBeVisible();
    expect(screen.getByText('Dispositivo')).not.toBeVisible();

    fireEvent.click(screen.getByText('Detalles'));

    expect(screen.getByText('Cierre')).toBeVisible();
    expect(screen.getByText('Monto inicial')).toBeVisible();
    expect(screen.getByText('$500.00')).toBeVisible();
    expect(screen.getByText('Entradas')).toBeVisible();
    expect(screen.getByText('$300.00')).toBeVisible();
    expect(screen.getByText('Salidas')).toBeVisible();
    expect(screen.getByText('$150.00')).toBeVisible();
    expect(screen.getByText('Abonos/clientes')).toBeVisible();
    expect(screen.getByText('Dispositivo')).toBeVisible();
    expect(screen.getAllByText('Caja Samsung')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(onReviewSession).toHaveBeenCalledWith(staffSession);
  });

  it('shows net cash sales alongside the existing totals for an open admin session', async () => {
    const adminSession = {
      ...staffSession,
      id: 'admin-open-session',
      staff_display_name: undefined,
      responsible_name: 'Administradora',
      opened_by_device_name: 'Chrome en Linux',
      monto_inicial: '1000',
      ventas_efectivo: 65,
      entradas_efectivo: '0',
      salidas_efectivo: '0',
      abonos_fiado: '70',
      expected_cash_total: undefined
    };
    const listCashSessionsForAudit = vi.fn().mockResolvedValue({ cashSessions: [adminSession] });
    const onReviewSession = vi.fn();

    render(<CajaStaffAuditPanel
      adminCashSessions={[adminSession]}
      listCashSessionsForAudit={listCashSessionsForAudit}
      onReviewSession={onReviewSession}
    />);

    await screen.findByText(/Fuente: último estado disponible/);
    expect(screen.getByRole('article').querySelector('.staff-audit-item-header strong')).toHaveTextContent('Chrome en Linux');
    expect(screen.getByText('Responsable: Administradora')).toBeVisible();
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Pendiente de conteo');
    expect(screen.getByText('Efectivo esperado').parentElement).toHaveTextContent('No disponible');
    expect(screen.queryByText('$1,135.00')).not.toBeInTheDocument();

    const details = screen.getByText('Detalles');
    fireEvent.click(details);

    for (const [label, value] of [
      ['Monto inicial', '$1,000.00'],
      ['Ventas en efectivo netas', '$65.00'],
      ['Entradas', '$0.00'],
      ['Salidas', '$0.00'],
      ['Abonos/clientes', '$70.00']
    ]) {
      const field = screen.getByText(label).parentElement;
      expect(field).toBeVisible();
      expect(field).toHaveTextContent(value);
    }

    fireEvent.click(details);
    expect(screen.getByText('Ventas en efectivo netas')).not.toBeVisible();
    expect(screen.getByText('Efectivo esperado').parentElement).toHaveTextContent('No disponible');
    expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1);
    expect(onReviewSession).not.toHaveBeenCalled();
  });

  it.each([
    ['a real zero', { ventas_efectivo: 0 }, '$0.00'],
    ['a null value', { ventas_efectivo: null }, 'No disponible'],
    ['an absent value', {}, 'No disponible'],
    ['a negative canonical total', { cash_sales_total: '-25.50' }, '-$25.50']
  ])('shows %s in the net cash sales detail', (_case, salesFields, expectedValue) => {
    render(<CajaStaffAuditPanel adminCashSessions={[{ ...staffSession, ...salesFields }]} />);

    fireEvent.click(screen.getByText('Detalles'));

    const label = screen.getByText('Ventas en efectivo netas');
    expect(label).toBeVisible();
    expect(label.parentElement.querySelector('strong').textContent).toBe(expectedValue);
  });

  it('distinguishes missing audit values from a real zero count and difference', () => {
    render(<CajaStaffAuditPanel adminCashSessions={[
      { ...staffSession, diferencia: null, movements_count: undefined },
      {
        ...staffSession,
        id: 'admin-session',
        staff_display_name: undefined,
        responsible_name: 'Administradora',
        status: 'closed',
        monto_cierre: '0',
        diferencia: 0,
        cash_difference: '50',
        movements_count: 0
      }
    ]} />);

    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Pendiente de conteo');
    expect(screen.getByText('Movimientos').parentElement).toHaveTextContent('No disponible');
    expect(screen.queryByText('0')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filtrar auditoria por estado'), { target: { value: 'closed' } });
    expect(screen.getByText('Responsable: Administradora')).toBeVisible();
    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Datos contradictorios');
    expect(screen.getByText('0')).toBeVisible();
    expect(screen.getByText(/según el resumen de la sesión/i)).toBeVisible();
  });

  it('does not infer a no-count closure from missing historical fields', () => {
    render(<CajaStaffAuditPanel adminCashSessions={[{
      ...staffSession,
      id: 'legacy-closed-session',
      status: 'closed',
      fecha_cierre: '2026-08-26T12:00:00.000Z',
      monto_cierre: null,
      diferencia: null
    }]} />);

    fireEvent.change(screen.getByLabelText('Filtrar auditoria por estado'), { target: { value: 'closed' } });

    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Dato no disponible');
    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText('Conteo físico').parentElement).toHaveTextContent('Dato no disponible');
  });

  it('labels only an explicit administrative unverified close as not counted', () => {
    render(<CajaStaffAuditPanel adminCashSessions={[{
      ...staffSession,
      id: 'unverified-closed-session',
      status: 'closed',
      closing_mode: 'admin_unverified',
      fecha_cierre: '2026-08-26T12:00:00.000Z',
      monto_cierre: null,
      diferencia: null
    }]} />);

    fireEvent.change(screen.getByLabelText('Filtrar auditoria por estado'), { target: { value: 'closed' } });

    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Cierre sin conteo · Diferencia no determinada');
    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText('Conteo físico').parentElement).toHaveTextContent('No contado');
  });

  it('marks an invalid historical difference unavailable even when the physical count is zero', () => {
    render(<CajaStaffAuditPanel adminCashSessions={[{
      ...staffSession,
      id: 'invalid-difference-session',
      status: 'closed',
      closing_mode: 'admin_audited',
      fecha_cierre: '2026-08-26T12:00:00.000Z',
      monto_cierre: '0',
      diferencia: 'invalid'
    }]} />);

    fireEvent.change(screen.getByLabelText('Filtrar auditoria por estado'), { target: { value: 'closed' } });

    expect(screen.getByText('Diferencia de cierre').parentElement).toHaveTextContent('Dato no disponible');
    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText('Conteo físico').parentElement).toHaveTextContent('$0.00');
  });

  it('loads more than 100 sessions with the same query and rejects overlap', async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({ ...staffSession, id: `session-${index}` }));
    const second = [{ ...staffSession, id: 'session-100' }, { ...staffSession, id: 'session-101' }];
    const listCashSessionsForAudit = vi.fn()
      .mockResolvedValueOnce({ success: true, cashSessions: first, source: 'cloud', nextOffset: 100 })
      .mockResolvedValueOnce({ success: true, cashSessions: second, source: 'cloud', nextOffset: 102 })
      .mockResolvedValueOnce({ success: true, cashSessions: [second[0]], source: 'cloud', nextOffset: null });
    render(<CajaStaffAuditPanel listCashSessionsForAudit={listCashSessionsForAudit} />);
    const more = await screen.findByRole('button', { name: 'Cargar más cajas' });
    expect(screen.getAllByRole('article')).toHaveLength(100);
    fireEvent.click(more);
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(102));
    const [firstCall, secondCall] = listCashSessionsForAudit.mock.calls.map(([query]) => query);
    expect(secondCall).toEqual({ ...firstCall, offset: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'Cargar más cajas' }));
    await screen.findByText(/la lista cambió/i);
    expect(screen.getAllByRole('article')).toHaveLength(102);
    expect(screen.queryByRole('button', { name: 'Cargar más cajas' })).not.toBeInTheDocument();
  });

  it('requeries changed filters and ignores the older response when it resolves later', async () => {
    const oldResponse = deferred();
    const newResponse = deferred();
    const oldSession = { ...staffSession, id: 'old-open', responsible_name: 'Caja abierta antigua' };
    const newSession = {
      ...staffSession,
      id: 'new-closed',
      status: 'closed',
      responsible_name: 'Caja cerrada vigente'
    };
    const listCashSessionsForAudit = vi.fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockReturnValueOnce(newResponse.promise);

    render(<CajaStaffAuditPanel listCashSessionsForAudit={listCashSessionsForAudit} />);
    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('Filtrar auditoria por estado'), { target: { value: 'closed' } });
    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(2));

    expect(listCashSessionsForAudit.mock.calls.map(([query]) => query.status)).toEqual(['open', 'closed']);
    await act(async () => newResponse.resolve({ success: true, source: 'cloud', cashSessions: [newSession] }));
    expect(await screen.findByText('Responsable: Caja cerrada vigente')).toBeVisible();
    await act(async () => oldResponse.resolve({ success: true, source: 'cloud', cashSessions: [oldSession] }));

    expect(screen.getByText('Responsable: Caja cerrada vigente')).toBeVisible();
    expect(screen.queryByText('Responsable: Caja abierta antigua')).not.toBeInTheDocument();
  });

  it('queries and filters date ranges at business-day boundaries', async () => {
    const listCashSessionsForAudit = vi.fn().mockResolvedValue({
      success: true,
      source: 'cloud',
      cashSessions: []
    });
    render(
      <CajaStaffAuditPanel
        businessTimezone="America/Mexico_City"
        listCashSessionsForAudit={listCashSessionsForAudit}
      />
    );

    fireEvent.change(screen.getByLabelText('Fecha desde'), { target: { value: '2026-08-26' } });
    fireEvent.change(screen.getByLabelText('Fecha hasta'), { target: { value: '2026-08-26' } });
    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(3));

    const query = listCashSessionsForAudit.mock.calls.at(-1)[0];
    expect(query.dateFrom).toBe('2026-08-26T06:00:00.000Z');
    expect(query.dateTo).toBe('2026-08-27T06:00:00.000Z');
  });

  it('updates initial session props without replacing a newer audit snapshot', async () => {
    const request = deferred();
    const newerSession = {
      ...staffSession,
      id: 'same-session',
      expected_cash_total: '400',
      server_version: 9,
      responsible_name: 'Estado más reciente'
    };
    const listCashSessionsForAudit = vi.fn().mockReturnValue(request.promise);
    const view = render(
      <CajaStaffAuditPanel
        adminCashSessions={[{ ...newerSession, expected_cash_total: '350', server_version: 8 }]}
        adminCashSessionsSource="cloud"
        listCashSessionsForAudit={listCashSessionsForAudit}
        auditContextKey="admin-one"
      />
    );

    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));
    view.rerender(
      <CajaStaffAuditPanel
        adminCashSessions={[newerSession]}
        adminCashSessionsSource="cloud"
        listCashSessionsForAudit={listCashSessionsForAudit}
        auditContextKey="admin-one"
      />
    );
    await act(async () => request.resolve({
      success: true,
      source: 'cloud',
      cashSessions: [{ ...newerSession, expected_cash_total: '300', server_version: 7 }]
    }));

    expect(screen.getByText('Efectivo esperado').parentElement).toHaveTextContent('$400.00');
  });

  it('resolves repeated admin snapshots deterministically when the audit view merges sources', async () => {
    const id = 'same-session-order';
    const snapshots = [
      { ...staffSession, id, server_version: 4, expected_cash_total: '100' },
      { ...staffSession, id, server_version: 4, expected_cash_total: '200' },
      { ...staffSession, id, server_version: 5, expected_cash_total: '900' }
    ];

    for (const orderedAdminSessions of permutations(snapshots)) {
      const listCashSessionsForAudit = vi.fn().mockResolvedValue({
        success: true,
        source: 'cloud',
        cashSessions: [snapshots[0]]
      });
      render(
        <CajaStaffAuditPanel
          isCloudCash
          adminCashSessions={orderedAdminSessions}
          adminCashSessionsSource="cloud"
          listCashSessionsForAudit={listCashSessionsForAudit}
        />
      );

      await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));
      const article = await screen.findByRole('article');
      expect(article.querySelector('.staff-audit-primary-field--expected strong')).toHaveTextContent('$900.00');
      expect(screen.getAllByRole('article')).toHaveLength(1);
      cleanup();
    }
  });

  it('shows an explicit conflict when one session has two different expected amounts', () => {
    render(<CajaStaffAuditPanel adminCashSessions={[
      { ...staffSession, expected_cash_total: '7', total_teorico_cloud: '0' }
    ]} />);

    expect(screen.getByText('Efectivo esperado').parentElement).toHaveTextContent('Datos contradictorios');
    expect(screen.queryByText('$7.00')).not.toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('preserves the manual refresh and read-only review behavior', async () => {
    let resolveFirst;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const listCashSessionsForAudit = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ cashSessions: [staffSession] });
    const onReviewSession = vi.fn();

    const { unmount } = render(
      <CajaStaffAuditPanel
        adminCashSessions={[staffSession]}
        listCashSessionsForAudit={listCashSessionsForAudit}
      />
    );

    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Actualizando' })).toBeDisabled();
    await act(async () => resolveFirst({ cashSessions: [staffSession] }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actualizar' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(2));
    unmount();

    render(
      <CajaStaffAuditPanel
        adminCashSessions={[staffSession]}
        listCashSessionsForAudit={listCashSessionsForAudit}
        isReadOnly
        onReviewSession={onReviewSession}
      />
    );

    expect(screen.getByRole('button', { name: 'Sin conexion' })).toBeDisabled();
    expect(onReviewSession).not.toHaveBeenCalled();
  });
});

it('requests a bounded closed page and discards the previous tenant response', async () => {
  const previous = Promise.withResolvers();
  const read = vi.fn().mockReturnValueOnce(previous.promise).mockResolvedValue({
    success: true, source: 'cloud', syncDeferred: true,
    cashSessions: [{ ...staffSession, status: 'closed', responsible_name: 'Actual', fecha_cierre: '2026-08-27T08:00:00Z' }]
  });
  const panel = key => <CajaStaffAuditPanel initialStatus="closed" auditContextKey={key}
    businessTimezone="America/Mexico_City" isCloudCash listCashSessionsForAudit={read} />;
  const { rerender } = render(panel('tenant-a'));
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed', limit: 20 }));
  rerender(panel('tenant-b'));
  expect(await screen.findByText('Responsable: Actual')).toBeVisible();
  await act(async () => previous.resolve({ success: true, source: 'cloud',
    cashSessions: [{ ...staffSession, status: 'closed' }] }));
  expect(screen.queryByText('Responsable: Ana García')).toBeNull();
  expect(screen.getByText(/Consulta parcial/)).toBeVisible();
  expect(screen.getByText('Esperado al cierre')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' })).toBeVisible();
  expect(screen.queryByText('Revisar')).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps Cloud authority and exposes partial, failed, and recovered verification consistently', async () => {
  const closedSession = { ...staffSession, id: 'partial-cloud-close', status: 'closed', estado: 'cerrada',
    fecha_cierre: '2026-08-27T08:00:00Z', closing_mode: 'normal', closing_counted_amount: '100',
    expected_cash_total: '100', cash_difference: '0' };
  const complete = { success: true, source: 'cloud', cashSessions: [closedSession] };
  const partial = { ...complete, syncDeferred: true, omittedCount: 1,
    historyCoverage: { complete: false, syncDeferred: true, omittedCount: 1 } };
  const read = vi.fn().mockResolvedValueOnce(partial)
    .mockRejectedValueOnce(new Error('Cloud temporalmente no disponible'))
    .mockResolvedValueOnce(complete);
  render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash listCashSessionsForAudit={read} />);

  await screen.findByText(/Consulta parcial/);
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const partialDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(partialDialog).toHaveTextContent('Caja Cloud');
  expect(partialDialog).toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
  expect(partialDialog).toHaveTextContent('Se omitió 1 registro');
  const printRoot = document.querySelector('#cash-close-receipt-print-root');
  expect(printRoot).toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
  expect(printRoot).toHaveTextContent('Se omitió 1 registro');
  fireEvent.click(within(partialDialog).getByRole('button', { name: 'Cerrar comprobante' }));

  fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
  await screen.findByText(/No se pudo verificar la consulta actual/);
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const failedDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(failedDialog).toHaveTextContent('Consulta más reciente fallida; última copia disponible');
  expect(failedDialog).toHaveTextContent('Caja Cloud');
  fireEvent.click(within(failedDialog).getByRole('button', { name: 'Cerrar comprobante' }));

  fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  await screen.findByText(/Fuente: consulta Cloud confirmada/);
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const recoveredDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(recoveredDialog).toHaveTextContent('Consulta Cloud actual verificada');
  expect(recoveredDialog).toHaveTextContent('Caja Cloud');
});

it('reconciles every closed session from expected and counted amounts, regardless of initial filter', () => {
  const sessions = [
    { ...staffSession, id: 'correct-shortage', status: 'closed', closing_mode: 'admin_audited', responsible_name: 'Reconciled close',
      expected_cash_total: '100', closing_counted_amount: '90', diferencia: '-10', cash_difference: '-10' },
    { ...staffSession, id: 'wrong-zero', status: 'closed', closing_mode: 'admin_audited', responsible_name: 'Expected and counted disagree',
      expected_cash_total: '100', total_teorico_cloud: '100', closing_counted_amount: '90', cash_difference: '0' },
    { ...staffSession, id: 'aliases-conflict', status: 'closed', closing_mode: 'admin_audited', responsible_name: 'Aliases disagree',
      expected_cash_total: '100', closing_counted_amount: '90', diferencia: '-10', cash_difference: '0' },
    { ...staffSession, id: 'missing-count', status: 'closed', closing_mode: 'admin_audited', responsible_name: 'Count missing',
      expected_cash_total: '100', closing_counted_amount: null, cash_difference: '0' },
    { ...staffSession, id: 'admin-unverified', status: 'closed', closing_mode: 'admin_unverified', responsible_name: 'No count close',
      expected_cash_total: '100', closing_counted_amount: null, cash_difference: null }
  ];
  render(<CajaStaffAuditPanel initialStatus="all" isCloudCash adminCashSessions={sessions} adminCashSessionsSource="cloud" />);

  const articles = screen.getAllByRole('article');
  expect(articles[0].querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('Faltante · $10.00');
  expect(articles[1].querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('Datos contradictorios');
  expect(articles[1]).not.toHaveTextContent('Caja cuadrada');
  expect(articles[2].querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('Datos contradictorios');
  expect(articles[3].querySelector('.staff-audit-primary-field--difference')).not.toHaveTextContent('Caja cuadrada');
  expect(articles[3].querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('$0.00');
  expect(articles[4].querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('Cierre sin conteo · Diferencia no determinada');
});

it('opens contradictory close data only as an audit view and blocks certified print', async () => {
  const print = replaceWindowPrint();
  const closedBase = {
    ...staffSession,
    id: 'same-version-contradictory-close',
    status: 'closed',
    estado: 'cerrada',
    closing_mode: 'normal',
    expected_cash_total: '100',
    total_teorico_cloud: '100',
    monto_inicial: '50',
    opening_amount: '50',
    server_version: 5
  };
  const sessions = [
    { ...closedBase, closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0' },
    { ...closedBase, closing_counted_amount: '90', monto_cierre: '90', cash_difference: '-10', diferencia: '-10' }
  ];

  try {
    render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash adminCashSessions={sessions} adminCashSessionsSource="cloud" />);
    const article = screen.getByRole('article');
    expect(article.querySelector('.staff-audit-primary-field--difference')).toHaveTextContent('Datos contradictorios');

    fireEvent.click(screen.getByRole('button', { name: 'Revisar datos contradictorios' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revisión del cierre' });
    expect(dialog).toHaveTextContent('Datos contradictorios');
    expect(dialog).not.toHaveTextContent('Corte confirmado en Cloud');
    const printButton = within(dialog).getByRole('button', { name: 'Imprimir / guardar PDF' });
    expect(printButton).toBeDisabled();
    fireEvent.click(printButton);
    expect(print.print).not.toHaveBeenCalled();
  } finally {
    print.restore();
  }
});

it('keeps a valid close receipt printable through the real audit and receipt flow', async () => {
  const print = replaceWindowPrint();
  const validClose = {
    ...staffSession,
    id: 'valid-close-receipt-flow',
    status: 'closed',
    estado: 'cerrada',
    closing_mode: 'normal',
    expected_cash_total: '100',
    total_teorico_cloud: '100',
    monto_inicial: '50',
    opening_amount: '50',
    closing_counted_amount: '90',
    monto_cierre: '90',
    cash_difference: '-10',
    diferencia: '-10',
    next_shift_fund: '10',
    monto_fondo_siguiente_turno: '10',
    server_version: 5
  };

  try {
    render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash adminCashSessions={[validClose]} adminCashSessionsSource="cloud" />);
    fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
    const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
    expect(dialog).not.toHaveTextContent('Datos contradictorios');
    const printButton = within(dialog).getByRole('button', { name: 'Imprimir / guardar PDF' });
    expect(printButton).toBeEnabled();
    fireEvent.click(printButton);
    expect(print.print).toHaveBeenCalledTimes(1);
  } finally {
    print.restore();
  }
});

it('invalidates an open receipt when refreshed evidence becomes contradictory', async () => {
  const print = replaceWindowPrint();
  const base = {
    ...staffSession,
    id: 'updated-contradictory-receipt',
    status: 'closed',
    estado: 'cerrada',
    closing_mode: 'normal',
    expected_cash_total: '100',
    total_teorico_cloud: '100',
    monto_inicial: '50',
    opening_amount: '50',
    closing_counted_amount: '100',
    monto_cierre: '100',
    cash_difference: '0',
    diferencia: '0',
    server_version: 5
  };
  const panel = (rows) => <CajaStaffAuditPanel initialStatus="closed" isCloudCash adminCashSessions={rows} adminCashSessionsSource="cloud" />;

  try {
    const { rerender } = render(panel([base]));
    fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' })).not.toHaveTextContent('Datos contradictorios');

    rerender(panel([
      base,
      { ...base, closing_counted_amount: '90', monto_cierre: '90', cash_difference: '-10', diferencia: '-10' }
    ]));
    const dialog = await screen.findByRole('dialog', { name: 'Revisión del cierre' });
    expect(dialog).toHaveTextContent('Datos contradictorios');
    const printButton = within(dialog).getByRole('button', { name: 'Imprimir / guardar PDF' });
    expect(printButton).toBeDisabled();
    fireEvent.click(printButton);
    expect(print.print).not.toHaveBeenCalled();
  } finally {
    print.restore();
  }
});

it('shows missing aggregates as unavailable and keeps an evidenced zero as zero', () => {
  render(<CajaStaffAuditPanel adminCashSessions={[{
    ...staffSession,
    monto_inicial: null,
    opening_amount: undefined,
    ventas_efectivo: null,
    cash_sales_total: undefined,
    entradas_efectivo: null,
    cash_entries_total: undefined,
    salidas_efectivo: null,
    cash_exits_total: undefined,
    abonos_fiado: null,
    customer_payments_total: undefined,
    movements_count: undefined,
    metadata: { movements_count: undefined }
  }, {
    ...staffSession, id: 'real-zeroes', monto_inicial: '0', ventas_efectivo: '0',
    entradas_efectivo: '0', salidas_efectivo: '0', abonos_fiado: '0', movements_count: 0
  }]} />);
  fireEvent.click(screen.getAllByText('Detalles')[0]);
  const first = screen.getAllByRole('article')[0];
  for (const label of ['Monto inicial', 'Ventas en efectivo netas', 'Entradas', 'Salidas', 'Abonos/clientes']) {
    expect(within(first).getByText(label).parentElement).toHaveTextContent('No disponible');
  }
  fireEvent.click(screen.getAllByText('Detalles')[1]);
  const zeroes = screen.getAllByRole('article')[1];
  expect(zeroes).toHaveTextContent('$0.00');
  expect(first).toBeVisible();
});

it('keeps historical Cloud provenance but marks the receipt unverified after refresh failure', async () => {
  const closed = { ...staffSession, status: 'closed', closing_mode: 'admin_audited',
    expected_cash_total: '100', closing_counted_amount: '90', diferencia: '-10', cash_difference: '-10' };
  const listCashSessionsForAudit = vi.fn()
    .mockResolvedValueOnce({ success: true, source: 'cloud', cashSessions: [closed] })
    .mockRejectedValueOnce(new Error('Cloud no disponible'))
    .mockResolvedValueOnce({ success: true, source: 'cloud', cashSessions: [closed] });
  render(<CajaStaffAuditPanel initialStatus="closed" auditContextKey="actor-a" businessName="Negocio"
    isCloudCash listCashSessionsForAudit={listCashSessionsForAudit} />);
  await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const confirmedDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(confirmedDialog).toHaveTextContent('Caja Cloud');
  expect(confirmedDialog).toHaveTextContent('Historial Cloud confirmado');
  fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
  fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
  await screen.findByText(/No se pudo verificar/);
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(dialog).toHaveTextContent('Caja Cloud');
  expect(dialog).toHaveTextContent('Verificación más reciente');
  expect(dialog).toHaveTextContent('Consulta más reciente fallida; última copia disponible');
  expect(dialog).toHaveTextContent('Historial Cloud');
  expect(dialog).not.toHaveTextContent('Corte confirmado en Cloud');
  fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
  fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
  await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(3));
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const recoveredDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(recoveredDialog).toHaveTextContent('Caja Cloud');
  expect(recoveredDialog).toHaveTextContent('Consulta Cloud actual verificada');
  expect(recoveredDialog).toHaveTextContent('Corte confirmado en Cloud');
});

it('keeps Cloud financial authority when the selected close is only a local cached copy', async () => {
  const closed = { ...staffSession, id: 'cached-cloud-close', status: 'closed', closing_mode: 'admin_audited',
    expected_cash_total: '100', closing_counted_amount: '90', diferencia: '-10', cash_difference: '-10' };
  const listCashSessionsForAudit = vi.fn().mockResolvedValue({
    success: true,
    source: 'cloud',
    cashSessions: [closed]
  });

  render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash isReadOnly
    adminCashSessions={[closed]} adminCashSessionsSource="cached"
    listCashSessionsForAudit={listCashSessionsForAudit} />);

  await screen.findByRole('button', { name: 'Ver comprobante' });
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(dialog).toHaveTextContent('Caja Cloud');
  expect(dialog).toHaveTextContent('Copia local histórica; puede estar incompleta');
  expect(dialog).toHaveTextContent('Esta copia local puede estar incompleta y no confirma una sincronización reciente.');
  expect(dialog).not.toHaveTextContent('Historial Cloud confirmado');
});

it('uses Local financial authority when the panel is provided Local mode', async () => {
  const closed = { ...staffSession, id: 'local-close', status: 'closed', closing_mode: 'admin_audited',
    expected_cash_total: '100', closing_counted_amount: '90', diferencia: '-10', cash_difference: '-10' };
  const listCashSessionsForAudit = vi.fn().mockResolvedValue({
    success: true,
    source: 'cached',
    cashSessions: [closed]
  });

  render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash={false}
    adminCashSessions={[closed]} adminCashSessionsSource="cached"
    listCashSessionsForAudit={listCashSessionsForAudit} />);

  await screen.findByRole('button', { name: 'Ver comprobante' });
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(dialog).toHaveTextContent('Caja Local');
  expect(dialog).toHaveTextContent('Copia local histórica; puede estar incompleta');
});

it('invalidates duplicate-page verification until a clean offset-zero refresh and receipt', async () => {
  const closed = {
    ...staffSession,
    id: 'closed-paged-session',
    status: 'closed',
    estado: 'cerrada',
    closing_mode: 'normal',
    fecha_cierre: '2026-08-27T08:00:00Z',
    expected_cash_total: '100',
    monto_cierre: '100',
    closing_counted_amount: '100',
    diferencia: '0',
    cash_difference: '0'
  };
  const listCashSessionsForAudit = vi.fn()
    .mockResolvedValueOnce({ success: true, source: 'cloud', cashSessions: [closed],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 0 }, nextOffset: 20 })
    .mockResolvedValueOnce({ success: true, source: 'cloud', cashSessions: [{ ...closed }],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 0 }, nextOffset: 40 })
    .mockResolvedValueOnce({ success: true, source: 'cloud', cashSessions: [{ ...closed }],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 0 }, nextOffset: null });
  render(<CajaStaffAuditPanel initialStatus="closed" isCloudCash listCashSessionsForAudit={listCashSessionsForAudit} />);
  await screen.findByText('Fuente: consulta Cloud confirmada.');
  expect(screen.getAllByRole('article')).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'Cargar más cajas' }));
  expect(await screen.findByText(/La lista cambió durante la consulta/i)).toBeInTheDocument();
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(document.body.textContent).toContain('Fuente: consulta Cloud parcial; cobertura histórica incompleta.');
  expect([...document.querySelectorAll('button')].some(button => button.textContent.includes('Cargar más cajas'))).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const partialDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(partialDialog).toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
  expect(document.querySelector('#cash-close-receipt-print-root'))
    .toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
  fireEvent.click(partialDialog.querySelector('[aria-label="Cerrar comprobante"]'));

  fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
  await waitFor(() => expect(listCashSessionsForAudit).toHaveBeenCalledTimes(3));
  expect(listCashSessionsForAudit.mock.calls[2][0]).toEqual(expect.objectContaining({ offset: 0 }));
  expect(await screen.findByText('Fuente: consulta Cloud confirmada.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
  const recoveredDialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
  expect(recoveredDialog).toHaveTextContent('Consulta Cloud actual verificada');
  expect(recoveredDialog).not.toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
});
