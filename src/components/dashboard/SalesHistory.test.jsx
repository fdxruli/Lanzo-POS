// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SalesHistory from './SalesHistory';
import { formatBusinessInstant } from '../../utils/businessTime';

const parseCsv = (value) => {
  const input = value.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\r' && input[index + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
    } else {
      field += character;
    }
  }

  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [headers, ...records] = rows;
  return records.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index]])));
};

class CapturedBlob {
  constructor(parts) {
    this.content = parts.map((part) => String(part)).join('');
  }
}

let createdBlob;

const capturePrintHtml = () => {
  const printWindow = {
    document: { open: vi.fn(), write: vi.fn(), close: vi.fn() },
    focus: vi.fn(),
    print: vi.fn()
  };
  vi.spyOn(window, 'open').mockReturnValue(printWindow);
  fireEvent.click(screen.getByRole('button', { name: 'Imprimir · página' }));
  expect(printWindow.print).toHaveBeenCalledTimes(1);
  return printWindow.document.write.mock.calls[0][0];
};

beforeEach(() => {
  createdBlob = null;
  vi.stubGlobal('Blob', CapturedBlob);
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob) => {
      createdBlob = blob;
      return 'blob:history';
    })
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn()
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(window, 'setTimeout').mockImplementation(() => 1);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const salesPage = Array.from({ length: 6 }, (_, index) => {
  const number = index + 1;
  const isPaid = number % 2 === 1;
  return {
    id: `sale-${number}`,
    cloudSaleId: `cloud-${number}`,
    folio: `F-${String(number).padStart(3, '0')}`,
    timestamp: '2026-11-07T10:00:00.000Z',
    customerName: number === 1 ? '=HYPERLINK("https://example.invalid")\n<script>alert(1)</script>' : `Cliente ${number}, "Niño Norte"`,
    paymentMethod: isPaid ? 'cash' : 'mixed_credit',
    paymentStatus: isPaid ? 'paid' : 'partial',
    sourceMode: 'cloud_committed',
    status: 'closed',
    total: 30,
    amountPaid: isPaid ? 30 : 10,
    balanceDue: isPaid ? 0 : 20,
    items: []
  };
});

describe('SalesHistory visible-page export', () => {
  it('keeps total history separate from the 50 loaded rows and exports only filtered authorized page rows', async () => {
    render(
      <SalesHistory
        sales={salesPage}
        source={{ mode: 'cloud_final', final: true, stale: false }}
        isCloudFinal
        totalCount={60}
        queryScope="license"
        dateRange={{ date_from: '2026-11-01T00:00:00.000Z', date_to: '2026-11-08T23:59:59.000Z' }}
        currentPageIndex={0}
        hasMore
      />
    );

    expect(screen.getByText(/6 de 6 registros cargados visibles en página 1 · 60 disponibles/)).toBeInTheDocument();
    expect(screen.getByText(/aplican solo a los registros cargados de esta página/)).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Filtrar por estado de pago' }), { target: { value: 'paid' } });
    expect(screen.getByText(/CSV e impresión incluirán solo 3 venta\(s\) filtradas de las 6 cargadas/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'CSV · página' }));
    expect(createdBlob).toBeTruthy();
    expect(screen.getByRole('status')).toHaveTextContent('Se solicitó la descarga CSV de esta página.');
    const csv = createdBlob.content;
    const exportedRows = parseCsv(csv);
    const exportedIds = exportedRows.map((row) => row.venta_id);
    const expectedIds = salesPage.filter((sale) => sale.paymentStatus === 'paid').map((sale) => sale.id);

    expect(exportedIds).toEqual(expectedIds);
    expect(new Set(exportedIds).size).toBe(3);
    expect(exportedIds).not.toContain('sale-51');
    expect(exportedRows[0]).toMatchObject({
      alcance: 'Negocio, según permisos actuales',
      origen_datos: 'Cloud oficial final',
      cobertura: 'Solo página 1: 3 de 6 registro(s) cargado(s) tras los filtros de consulta y locales',
      registros_cargados_en_pagina: '6',
      registros_exportados: '3',
      total_disponible_en_consulta: '60'
    });
    expect(exportedRows[0].cliente).toBe("'=HYPERLINK(\"https://example.invalid\")\n<script>alert(1)</script>");
    expect(exportedRows[1].cliente).toBe('Cliente 3, "Niño Norte"');
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain('<script>alert(1)</script>');
  });

  it('includes the full end date and excludes records whose date cannot be verified', () => {
    render(
      <SalesHistory
        sales={[
          { id: 'sale-end-of-day', folio: 'F-001', timestamp: new Date('2026-11-07T23:59:59.999').toISOString(), total: 10 },
          { id: 'sale-next-day', folio: 'F-002', timestamp: new Date('2026-11-08T00:00:00.000').toISOString(), total: 20 },
          { id: 'sale-no-date', folio: 'F-003', timestamp: null, total: 30 }
        ]}
        source={{ mode: 'local', local: ['sales'] }}
        currentPageIndex={0}
      />
    );

    // La fecha sigue filtrando las ventas, aunque ahora reside en «Más filtros».
    fireEvent.click(screen.getByRole('button', { name: 'Más filtros' }));
    fireEvent.change(screen.getByLabelText('Fecha final'), { target: { value: '2026-11-07' } });

    expect(screen.getByText(/1 de 3 registros cargados visibles/)).toBeInTheDocument();
    expect(screen.getByText(/CSV e impresión incluirán solo 1 venta\(s\) filtradas/)).toBeInTheDocument();
  });

  it('exports Free/Local page data with a local source label', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'local-sale-1',
          folio: 'LOCAL-001',
          timestamp: '2026-11-07T10:00:00.000Z',
          paymentMethod: 'cash',
          paymentStatus: 'paid',
          status: 'closed',
          total: 20
        }]}
        source={{ mode: 'local', local: ['sales'] }}
        currentPageIndex={0}
      />
    );

    expect(screen.getByText(/Origen: Local/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'CSV · página' }));

    const exportedRows = parseCsv(createdBlob.content);
    expect(exportedRows.map((row) => row.venta_id)).toEqual(['local-sale-1']);
    expect(exportedRows[0]).toMatchObject({
      origen_datos: 'Local',
      cobertura: 'Solo página 1: 1 de 1 registro(s) cargado(s) tras los filtros de consulta y locales'
    });
  });

  it('displays and exports the transaction instant in the business timezone', () => {
    const timestamp = '2026-11-18T09:30:00.000Z';
    const expected = formatBusinessInstant(timestamp, 'America/Merida');
    const { container } = render(
      <SalesHistory
        sales={[{ id: 'sale-merida-time', timestamp, status: 'closed', total: 50, paymentStatus: 'paid' }]}
        source={{ mode: 'local', local: ['sales'] }}
        businessTimezone="America/Merida"
      />
    );

    expect(container).toHaveTextContent(expected);
    fireEvent.click(screen.getByRole('button', { name: 'CSV · página' }));
    expect(createdBlob.content).toContain(expected.replace(',', ''));
    expect(createdBlob.content).toContain('America/Merida');
  });
});

describe('SalesHistory filter clearing', () => {
  it('clears the laboratory query together with saved local filters', () => {
    const onFiltersChange = vi.fn();
    const onLaboratoryChange = vi.fn();
    render(
      <SalesHistory
        sales={[]}
        source={{ mode: 'local', local: ['sales'] }}
        isPharmacyBusiness
        laboratories={[{ id: 'lab-a', name: 'Laboratorio A', isActive: false }]}
        laboratoryId="lab-a"
        savedFilters={{ query: 'F-001', dateFrom: '', dateTo: '', paymentMethod: 'all', paymentStatus: 'all', status: 'all', split: 'all' }}
        onFiltersChange={onFiltersChange}
        onLaboratoryChange={onLaboratoryChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));

    expect(onLaboratoryChange).toHaveBeenCalledWith('');
    const update = onFiltersChange.mock.calls[0][0];
    expect(update({ query: 'F-001', dateFrom: '', dateTo: '', paymentMethod: 'all', paymentStatus: 'all', status: 'all', split: 'all' }))
      .toEqual({ query: '', dateFrom: '', dateTo: '', paymentMethod: 'all', paymentStatus: 'all', status: 'all', split: 'all' });
  });

  it('groups a multi-laboratory ticket by lines without repeating its sale total', () => {
    const { container } = render(
      <SalesHistory
        sales={[{
          id: 'multi-lab-sale', folio: 'F-MULTI', timestamp: '2026-11-07T10:00:00.000Z',
          status: 'closed', total: 30,
          items: [
            { id: 'line-a', lineId: 'line-a', name: 'Producto A', quantity: 1, price: 10, exactTotal: 10,
              laboratoryIdSnapshot: 'lab-a', laboratoryNameSnapshot: 'Laboratorio A', laboratorySnapshotSource: 'operation_snapshot' },
            { id: 'line-b', lineId: 'line-b', name: 'Producto B', quantity: 1, price: 20, exactTotal: 20,
              laboratoryIdSnapshot: 'lab-b', laboratoryNameSnapshot: 'Laboratorio B', laboratorySnapshotSource: 'operation_snapshot' }
          ]
        }]}
        source={{ mode: 'local', local: ['sales'] }}
        isPharmacyBusiness
        laboratories={[{ id: 'lab-a', name: 'Laboratorio A' }, { id: 'lab-b', name: 'Laboratorio B' }]}
      />
    );

    const laboratoryGroups = container.querySelectorAll('.sales-history-laboratory-group');
    expect(laboratoryGroups).toHaveLength(2);
    expect(laboratoryGroups[0]).toHaveTextContent('Laboratorio A');
    expect(laboratoryGroups[1]).toHaveTextContent('Laboratorio B');
    expect(container.querySelectorAll('.sale-total-label')).toHaveLength(1);
  });

  it('filters and exports the selected laboratory on pharmacy history', () => {
    const onLaboratoryChange = vi.fn();
    const props = {
      sales: [
        { id: 'sale-lab-a', folio: 'F-A', status: 'closed', total: 10,
          items: [{ id: 'line-a', name: 'Producto A', quantity: 1,
            laboratoryIdSnapshot: 'lab-a', laboratoryNameSnapshot: 'Laboratorio A' }] },
        { id: 'sale-lab-b', folio: 'F-B', status: 'closed', total: 20,
          items: [{ id: 'line-b', name: 'Producto B', quantity: 1,
            laboratoryIdSnapshot: 'lab-b', laboratoryNameSnapshot: 'Laboratorio B' }] }
      ],
      source: { mode: 'local', local: ['sales'] },
      isPharmacyBusiness: true,
      laboratories: [{ id: 'lab-a', name: 'Laboratorio A' }, { id: 'lab-b', name: 'Laboratorio B' }],
      onLaboratoryChange
    };
    const view = render(<SalesHistory {...props} />);

    const laboratoryFilter = screen.getByRole('combobox', { name: 'Filtrar por laboratorio histórico' });
    expect(laboratoryFilter).toBeInTheDocument();
    fireEvent.change(laboratoryFilter, { target: { value: 'lab-a' } });
    expect(onLaboratoryChange).toHaveBeenCalledWith('lab-a');
    view.rerender(<SalesHistory {...props} laboratoryId="lab-a" />);
    expect(screen.getByText(/1 de 2 registros cargados visibles/)).toBeInTheDocument();
    expect(screen.getByText(/Laboratorio: Laboratorio A/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'CSV · página' }));
    const exportedRows = parseCsv(createdBlob.content);
    expect(exportedRows.map((row) => row.venta_id)).toEqual(['sale-lab-a']);
    expect(exportedRows[0].filtros_aplicados).toContain('Laboratorio: Laboratorio A');
    expect(exportedRows[0].laboratorios_históricos).toBe('Laboratorio A');
    expect(exportedRows[0].productos).toBe('Laboratorio A: 1 × Producto A');
    const html = capturePrintHtml();
    expect(html).toContain('<th>Laboratorios históricos</th><th>Productos por laboratorio</th>');
    expect(html).toContain('<td>Laboratorio A</td><td>Laboratorio A: 1 × Producto A</td>');
    expect(html).not.toContain('Producto B');
  });

  it('keeps non-pharmacy sale details flat and ignores laboratory filters in page exports', () => {
    const sales = [
      {
        id: 'sale-lab-a', folio: 'F-A', status: 'closed', total: 10,
        items: [{ id: 'line-a', name: 'Producto A', quantity: 1, lineTotal: 10, discount_amount: 2,
          laboratoryIdSnapshot: 'lab-a', laboratoryNameSnapshot: 'Laboratorio A' }],
        payments: [{ id: 'payment-a', method: 'cash', amount: 10 }]
      },
      {
        id: 'sale-lab-b', folio: 'F-B', status: 'closed', total: 20,
        items: [{ id: 'line-b', name: 'Producto B', quantity: 2, lineTotal: 20,
          laboratoryIdSnapshot: 'lab-b', laboratoryNameSnapshot: 'Laboratorio B' }]
      }
    ];

    const { container } = render(
      <SalesHistory
        sales={sales}
        source={{ mode: 'local', local: ['sales'] }}
        laboratories={[{ id: 'lab-a', name: 'Laboratorio A' }]}
        laboratoryId="lab-a"
        currentPageIndex={0}
      />
    );

    expect(screen.queryByRole('combobox', { name: 'Filtrar por laboratorio histórico' })).not.toBeInTheDocument();
    expect(container.querySelectorAll('.sales-history-laboratory-group')).toHaveLength(0);
    expect(container.querySelectorAll('.sales-history-item-row')).toHaveLength(2);
    expect(container.querySelector('.sales-history-list')).toHaveTextContent('Producto A');
    expect(container.querySelector('.sales-history-list')).toHaveTextContent('Producto B');
    expect(container.querySelector('.sales-history-list')).toHaveTextContent(/Importe.*10/);
    expect(container.querySelector('.sales-history-list')).toHaveTextContent(/Descuento.*2/);
    expect(screen.getByLabelText('Pagos registrados')).toHaveTextContent('Aplicado');

    fireEvent.click(screen.getByRole('button', { name: 'CSV · página' }));
    const exportedRows = parseCsv(createdBlob.content);
    expect(exportedRows.map((row) => row.venta_id)).toEqual(['sale-lab-a', 'sale-lab-b']);
    expect(exportedRows[0].filtros_aplicados).not.toContain('Laboratorio');
    expect(exportedRows.map((row) => row.productos)).toEqual(['1 × Producto A', '2 × Producto B']);
    expect(exportedRows[0]).not.toHaveProperty('laboratorios_históricos');
    expect(createdBlob.content).not.toMatch(/Laboratorio A|Laboratorio B|Laboratorio no verificable/);
    const html = capturePrintHtml();
    expect(html).toContain('<th>Productos (si están disponibles)</th>');
    expect(html).toContain('<td>1 × Producto A</td>');
    expect(html).toContain('<td>2 × Producto B</td>');
    expect(html).not.toMatch(/Laboratorios históricos|Productos por laboratorio|Laboratorio A|Laboratorio B|Laboratorio no verificable/);
  });
});
