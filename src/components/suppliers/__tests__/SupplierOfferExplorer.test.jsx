// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { Profiler, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  current: true,
  barcodeQuery: vi.fn(),
  nameQuery: vi.fn(),
  historyQuery: vi.fn(),
  listeners: new Set()
}));

vi.mock('../../../services/suppliers/supplierCatalogRepository', () => ({
  getSupplierHistoricalBarcodeOffers: (...args) => fx.historyQuery(...args),
  querySupplierOffersByBarcode: (...args) => fx.barcodeQuery(...args),
  searchSupplierOffersByName: (...args) => fx.nameQuery(...args),
  subscribeSupplierCatalogChanges: vi.fn((_handle, callback) => {
    fx.listeners.add(callback);
    return () => fx.listeners.delete(callback);
  })
}));
vi.mock('../../../services/suppliers/supplierCatalogPolicy', () => ({
  captureSupplierCatalogHandle: () => ({ assertCurrent: () => {
    if (!fx.current) throw Object.assign(new Error('stale'), { code: 'SUPPLIER_CONTEXT_STALE' });
  } })
}));

import SupplierOfferExplorer from '../SupplierOfferExplorer';

const access = (sessionId = 'session-a') => ({
  actorKey: 'admin-a', sessionId, deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', generation: 1, databaseName: 'db-a' }
});

const row = (supplierId, amount, { listValidTo = '2027-12-31', presentation = 'Caja con 20 tabletas',
  currency = 'MXN', barcode = '0001234567890', barcodeState = 'valid', promotion = '',
  promotionValidityState = 'not_applicable', promotionValidFrom = null, promotionValidTo = null,
  finalPrice = amount, conflictState = 'none' } = {}) => ({
  supplier: { id: supplierId, name: `Distribuidor ${supplierId}`, status: 'active' },
  list: { id: `list-${supplierId}`, supplierId, supplierName: `Distribuidor ${supplierId}`, status: 'published', version: 1,
    filename: `${supplierId}.xlsx`, currency, businessTimeZone: 'America/Mexico_City', validityConfirmed: true,
    validFrom: '2027-01-01', validTo: listValidTo },
  offer: { id: `offer-${supplierId}`, barcode, barcodeState, description: 'Medicamento de prueba', presentation,
    currency, listPrice: { state: 'valid', amount }, finalPrice: { state: 'valid', amount: finalPrice },
    promotion, promotionPeriod: '', promotionValidityState, promotionValidFrom, promotionValidTo,
    quality: 'valid', conflictState, issues: [] }
});

const currentAccess = access();
const props = (overrides = {}) => ({ access: currentAccess, accessKey: 'authority-a', today: '2027-03-10',
  timeZone: 'America/Mexico_City', suppliers: [], publishedLists: [], ...overrides });
const search = async (value) => {
  const input = screen.getByLabelText(/código de barras o descripción/i);
  fireEvent.change(input, { target: { value } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(screen.queryByText(/consultando listas publicadas/i)).not.toBeInTheDocument());
};
const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

beforeEach(() => {
  fx.current = true;
  fx.barcodeQuery.mockReset().mockResolvedValue({ rows: [], hasNextPage: false, nextCursor: null });
  fx.nameQuery.mockReset().mockResolvedValue({ rows: [], hasNextPage: false, nextCursor: null });
  fx.historyQuery.mockReset().mockResolvedValue([]);
  fx.listeners.clear();
  localStorage.clear();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('SupplierOfferExplorer', () => {
  it('keeps barcode zeroes and highlights only the lowest current complete offer', async () => {
    fx.barcodeQuery.mockResolvedValue({ rows: [
      row('old', '17.84', { listValidTo: '2027-03-09' }),
      row('one', '19.00'),
      row('two', '20.00')
    ], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');

    expect(fx.barcodeQuery).toHaveBeenCalledWith(expect.anything(), '0001234567890', expect.objectContaining({ pageSize: 100 }));
    expect(screen.getByText('Mejor precio vigente acreditado')).toBeInTheDocument();
    expect(screen.getByText(/Ahorra .*1\.00.* frente a la oferta vigente más alta/u)).toBeInTheDocument();
    expect(screen.getByText('Lista vencida')).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card__identity > strong')).toHaveLength(3);
    expect(screen.getByRole('button', { name: /Agregar a favoritos: Medicamento de prueba/u })).toBeInTheDocument();
  });

  it('loads the same-provider archived version on demand and labels it as historical', async () => {
    const current = row('one', '19.00');
    const historyRow = { supplier: current.supplier,
      list: { ...current.list, id: 'old-one', status: 'archived', version: 2,
        importedAt: '2027-03-01T12:00:00.000Z' },
      rows: [{ ...current.offer, id: 'old-offer', finalPrice: { state: 'valid', amount: '17.84' } }] };
    fx.barcodeQuery.mockResolvedValue({ rows: [current], hasNextPage: false, nextCursor: null });
    fx.historyQuery.mockResolvedValue([historyRow]);
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    fireEvent.click(screen.getByText('Archivo y datos de origen'));
    await waitFor(() => expect(screen.getByText(/Variación histórica local/u)).toBeInTheDocument());
    expect(fx.historyQuery).toHaveBeenCalledWith(expect.anything(), 'one', '0001234567890', { limit: 8 });
    expect(screen.getByText(/Versión histórica archivada; no es una oferta vigente/u)).toBeInTheDocument();
    expect(screen.getByText(/17\.84.*19\.00/u)).toBeInTheDocument();
  });

  it('mounts offer source details only after the user opens the disclosure', async () => {
    fx.barcodeQuery.mockResolvedValue({ rows: [row('one', '19.00')], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');

    const details = document.querySelector('.supplier-offer-card__details');
    expect(details?.querySelector('dl')).not.toBeInTheDocument();
    expect(details?.querySelector('button')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Archivo y datos de origen'));
    expect(await screen.findByText('Archivo', { selector: 'dt' })).toBeInTheDocument();
  });

  it('does not choose a winner when offers disagree on presentation or currency', async () => {
    fx.barcodeQuery.mockResolvedValue({ rows: [
      row('mxn', '19.00'),
      row('usd', '1.00', { currency: 'USD' }),
      row('pack', '15.00', { presentation: 'Caja con 10 tabletas' })
    ], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    expect(screen.getByText(/monedas distintas/i)).toBeInTheDocument();
    expect(screen.getByText(/presentaciones distintas/i)).toBeInTheDocument();
    expect(screen.getAllByText('Mejor precio vigente acreditado')).toHaveLength(3);
    expect(screen.getByText(/No se convierten ni se comparan entre sí/u)).toBeInTheDocument();
  });

  it('applies provider and validity filters to the comparison and explains an empty result', async () => {
    fx.barcodeQuery.mockResolvedValue({ rows: [
      row('expired', '17.00', { listValidTo: '2027-03-09' }),
      row('current', '19.00')
    ], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    fireEvent.change(screen.getByLabelText('Proveedor'), { target: { value: 'current' } });
    expect(screen.getByText(/Filtro activo/u)).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card')).toHaveLength(1);
    expect(screen.getByText('Mejor precio vigente acreditado')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Proveedor'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Vigencia de lista'), { target: { value: 'expired' } });
    expect(screen.getByText(/No hay ofertas vigentes y completas/u)).toBeInTheDocument();
    expect(screen.queryByText('Mejor precio vigente acreditado')).not.toBeInTheDocument();
  });

  it('shows a useful empty state when a local barcode has no published offers', async () => {
    render(<SupplierOfferExplorer {...props()} />);
    await search('0009999999999');
    expect(screen.getByText('No hay ofertas en esta página que coincidan con los filtros.')).toBeInTheDocument();
  });

  it('withholds a recommendation if a current offer has uncertain commercial data or more exact matches remain', async () => {
    fx.barcodeQuery.mockResolvedValue({ rows: [row('unknown', '17.00', { conflictState: 'unresolved' }), row('ok', '19.00')],
      hasNextPage: false, nextCursor: null });
    const view = render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    expect(screen.queryByText('Mejor precio vigente acreditado')).not.toBeInTheDocument();
    expect(screen.getByText(/datos comerciales incompletos/u)).toBeInTheDocument();

    fx.barcodeQuery.mockReset().mockResolvedValue({ rows: [row('ok', '19.00')], hasNextPage: true,
      nextCursor: { id: 'cursor-next' } });
    view.unmount();
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    expect(screen.queryByText('Mejor precio vigente acreditado')).not.toBeInTheDocument();
    expect(screen.getByText(/No se recomienda un ganador hasta revisar todas/u)).toBeInTheDocument();
  });

  it('uses description search for discovery and exact barcode search before comparison', async () => {
    fx.nameQuery.mockResolvedValue({ rows: [row('one', '19.00')], hasNextPage: false, nextCursor: null });
    fx.barcodeQuery.mockResolvedValue({ rows: [row('one', '19.00'), row('two', '20.00')], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('medicamento');
    expect(fx.nameQuery).toHaveBeenCalledWith(expect.anything(), 'medicamento', expect.objectContaining({ pageSize: 10 }));
    fireEvent.click(screen.getByText('Archivo y datos de origen'));
    fireEvent.click(await screen.findByRole('button', { name: /Comparar todas las ofertas de 0001234567890/i }));
    await waitFor(() => expect(screen.getByText('Mejor precio vigente acreditado')).toBeInTheDocument());
    expect(fx.barcodeQuery).toHaveBeenCalledWith(expect.anything(), '0001234567890', expect.anything());
  });

  it('keeps scanned leading zeroes and switches the mobile keyboard for text', async () => {
    fx.nameQuery.mockResolvedValue({ rows: [], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    const input = screen.getByLabelText(/código de barras o descripción/i);
    expect(input).toHaveAttribute('inputmode', 'search');

    fireEvent.change(input, { target: { value: '0001234567890' } });
    expect(input).toHaveValue('0001234567890');
    expect(input).toHaveAttribute('inputmode', 'numeric');
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(fx.barcodeQuery).toHaveBeenCalledWith(
      expect.anything(), '0001234567890', expect.objectContaining({ pageSize: 100 })
    ));

    fireEvent.change(input, { target: { value: 'amoxicilina' } });
    expect(input).toHaveAttribute('inputmode', 'search');
    expect(input).toHaveValue('amoxicilina');
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledWith(
      expect.anything(), 'amoxicilina', expect.objectContaining({ pageSize: 10 })
    ));
  });

  it('paginates large exact-code result sets without rendering every offer card', async () => {
    const rows = Array.from({ length: 80 }, (_, index) => row(`supplier-${index}`, '19.00'))
      .map((entry, index) => ({ ...entry, offer: { ...entry.offer, id: `offer-${index}` } }));
    fx.barcodeQuery.mockResolvedValue({ rows, hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');
    expect(screen.getByText('Ofertas 1–30 de 80')).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card')).toHaveLength(30);
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(screen.getByText('Ofertas 31–60 de 80')).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card')).toHaveLength(30);
  });

  it('paginates exact offers across presentation and currency groups without losing the tail', async () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, index) => row(`pack20-${index}`, '19.00', { presentation: 'Caja con 20 tabletas' })),
      ...Array.from({ length: 20 }, (_, index) => row(`pack10-${index}`, '15.00', { presentation: 'Caja con 10 tabletas', currency: 'USD' }))
    ].map((entry, index) => ({ ...entry, offer: { ...entry.offer, id: `offer-${index}` } }));
    fx.barcodeQuery.mockResolvedValue({ rows, hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');

    expect(screen.getByText('Ofertas 1–30 de 40')).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card')).toHaveLength(30);
    const firstPageSuppliers = [...document.querySelectorAll('.supplier-offer-card__identity > strong')].map((item) => item.textContent);
    expect(firstPageSuppliers).toContain('Distribuidor pack20-19');
    expect(firstPageSuppliers).toContain('Distribuidor pack10-9');
    expect(firstPageSuppliers).not.toContain('Distribuidor pack10-10');

    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(screen.getByText('Ofertas 31–40 de 40')).toBeInTheDocument();
    expect(document.querySelectorAll('.supplier-offer-card')).toHaveLength(10);
    const secondPageSuppliers = [...document.querySelectorAll('.supplier-offer-card__identity > strong')].map((item) => item.textContent);
    expect(secondPageSuppliers).toContain('Distribuidor pack10-10');
    expect(secondPageSuppliers).toContain('Distribuidor pack10-19');
  });

  it('renders description search in bounded pages and continues from its cursor', async () => {
    const firstRows = Array.from({ length: 10 }, (_, index) => row(`first-${index}`, '19.00'))
      .map((entry, index) => ({ ...entry, offer: { ...entry.offer, id: `first-offer-${index}` } }));
    const nextRows = Array.from({ length: 10 }, (_, index) => row(`next-${index}`, '20.00'))
      .map((entry, index) => ({ ...entry, offer: { ...entry.offer, id: `next-offer-${index}` } }));
    const nextCursor = { key: 'medicamento', id: 'cursor-next' };
    const thirdCursor = { key: 'medicamento', id: 'cursor-third' };
    fx.nameQuery.mockResolvedValueOnce({ rows: firstRows, hasNextPage: true, nextCursor })
      .mockResolvedValueOnce({ rows: nextRows, hasNextPage: true, nextCursor: thirdCursor })
      .mockResolvedValueOnce({ rows: [row('third', '21.00')], hasNextPage: false, nextCursor: null })
      .mockResolvedValueOnce({ rows: nextRows, hasNextPage: true, nextCursor: thirdCursor });
    render(<SupplierOfferExplorer {...props()} />);
    await search('medicamento');

    expect(document.querySelectorAll('.supplier-name-result')).toHaveLength(10);
    expect(screen.getByText('Página 1 · hay más')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(screen.getByText('Página 2 · hay más')).toBeInTheDocument());
    expect(document.querySelectorAll('.supplier-name-result')).toHaveLength(10);
    expect(document.querySelector('.supplier-name-result')?.textContent).toContain('Distribuidor next-0');
    expect(fx.nameQuery).toHaveBeenLastCalledWith(expect.anything(), 'medicamento',
      expect.objectContaining({ page: 1, pageSize: 10, after: nextCursor }));
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(screen.getByText('Página 3')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Anterior' }));
    await waitFor(() => expect(screen.getByText('Página 2 · hay más')).toBeInTheDocument());
    expect(fx.nameQuery).toHaveBeenLastCalledWith(expect.anything(), 'medicamento',
      expect.objectContaining({ page: 1, pageSize: 10, after: nextCursor }));
  });

  it('keeps description pagination available when a page has no rows for the active supplier filter', async () => {
    const firstRows = Array.from({ length: 10 }, (_, index) => row(`other-${index}`, '19.00'))
      .map((entry, index) => ({ ...entry, offer: { ...entry.offer, id: `other-offer-${index}` } }));
    const matchingRows = [row('target', '18.00')];
    const nextCursor = { key: 'medicamento', id: 'page-two' };
    fx.nameQuery.mockResolvedValueOnce({ rows: firstRows, hasNextPage: true, nextCursor })
      .mockResolvedValueOnce({ rows: matchingRows, hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props({ suppliers: [row('target', '18.00').supplier,
      row('other-0', '19.00').supplier] })} />);
    await search('medicamento');
    fireEvent.change(screen.getByLabelText('Proveedor'), { target: { value: 'target' } });
    expect(screen.getByText('No hay ofertas en esta página que coincidan con los filtros.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Siguiente' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(screen.getByText('Página 2')).toBeInTheDocument());
    expect(document.querySelectorAll('.supplier-name-result')).toHaveLength(1);
    expect(document.querySelector('.supplier-name-result')?.textContent).toContain('Distribuidor target');
    expect(fx.nameQuery).toHaveBeenLastCalledWith(expect.anything(), 'medicamento',
      expect.objectContaining({ page: 1, after: nextCursor }));
  });

  it('keeps the current description page mounted while a continuation is pending', async () => {
    const nextPage = deferred();
    const cursor = { key: 'medicamento', id: 'continuation-retained' };
    fx.nameQuery.mockResolvedValueOnce({ rows: [row('before', '19.00')], hasNextPage: true, nextCursor: cursor })
      .mockImplementationOnce(() => nextPage.promise);
    render(<SupplierOfferExplorer {...props()} />);
    await search('medicamento');

    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Página 1 · hay más')).toBeInTheDocument();
    expect(document.querySelector('.supplier-name-result')?.textContent).toContain('Distribuidor before');
    expect(document.querySelector('.supplier-name-results')).toHaveAttribute('aria-busy', 'true');

    await act(async () => { nextPage.resolve({ rows: [row('after', '18.00')], hasNextPage: false, nextCursor: null }); });
    await waitFor(() => expect(screen.getByText('Página 2')).toBeInTheDocument());
    expect(document.querySelector('.supplier-name-result')?.textContent).toContain('Distribuidor after');
  });

  it('does not render comparison group headings with no offers on the current page', async () => {
    const rows = Array.from({ length: 31 }, (_, index) => row(`page-group-${index}`, `${20 + index}.00`, {
      presentation: index < 15 ? 'Caja con 10 tabletas' : 'Caja con 20 tabletas'
    }));
    fx.barcodeQuery.mockResolvedValue({ rows, hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('0001234567890');

    expect(document.querySelectorAll('.supplier-comparison__group h3')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(screen.getByText('Ofertas 31–31 de 31')).toBeInTheDocument());
    const visibleGroupHeadings = [...document.querySelectorAll('.supplier-comparison__group h3')].map((node) => node.textContent);
    expect(visibleGroupHeadings).toEqual(['Caja con 20 tabletas']);
  });

  it('does not rerender search results when an administrative parent state changes', async () => {
    const stableProps = props({ onManage: vi.fn() });
    const onExplorerCommit = vi.fn();
    function AdminShell() {
      const [adminStatus, setAdminStatus] = useState('idle');
      return <>
        <button type="button" onClick={() => setAdminStatus('busy')}>Cambiar administración</button>
        <span>{adminStatus}</span>
        <Profiler id="explorer" onRender={onExplorerCommit}>
          <SupplierOfferExplorer {...stableProps} />
        </Profiler>
      </>;
    }
    render(<AdminShell />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cambiar administración' })).toBeInTheDocument());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const commitsBefore = onExplorerCommit.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar administración' }));
    expect(screen.getByText('busy')).toBeInTheDocument();
    const administrativeRenderDurations = onExplorerCommit.mock.calls.slice(commitsBefore).map((call) => call[2]);
    expect(administrativeRenderDurations.every((duration) => duration <= 0.01)).toBe(true);
  });

  it('discards a late search response and clears visible data on an authority change', async () => {
    const aFirst = deferred();
    fx.nameQuery.mockImplementation((_handle, query) => query === 'alfa'
      ? aFirst.promise : Promise.resolve({ rows: [row('beta', '18.00')], hasNextPage: false, nextCursor: null }));
    const view = render(<SupplierOfferExplorer {...props()} />);
    const input = screen.getByLabelText(/código de barras o descripción/i);
    fireEvent.change(input, { target: { value: 'alfa' } });
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: 'beta' } });
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent).toBe('Distribuidor beta'));
    await act(async () => { aFirst.resolve({ rows: [row('stale-a', '22.00')], hasNextPage: false }); });
    expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent).toBe('Distribuidor beta');

    view.rerender(<SupplierOfferExplorer {...props({ access: access('session-b'), accessKey: 'authority-b' })} />);
    expect(screen.getByLabelText(/código de barras o descripción/i)).toHaveValue('');
    expect(screen.queryByText('Distribuidor latest')).not.toBeInTheDocument();
  });

  it('invalidates and restarts a pending first search after a cross-tab catalog change', async () => {
    const stale = deferred();
    fx.nameQuery.mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce({ rows: [row('current', '18.00')], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    const input = screen.getByLabelText(/código de barras o descripción/i);
    fireEvent.change(input, { target: { value: 'medicamento' } });
    fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(1));

    act(() => { for (const listener of fx.listeners) listener({ changeType: 'list-published' }); });
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent)
      .toBe('Distribuidor current'));
    await act(async () => { stale.resolve({ rows: [row('stale', '1.00')], hasNextPage: false, nextCursor: null }); });
    expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent).toBe('Distribuidor current');
    expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent).not.toBe('Distribuidor stale');
  });

  it('invalidates a pending name continuation and restarts from page one after publication', async () => {
    const staleContinuation = deferred();
    const cursor = { key: 'medicamento', id: 'continuation' };
    fx.nameQuery.mockResolvedValueOnce({ rows: [row('before', '19.00')], hasNextPage: true, nextCursor: cursor })
      .mockImplementationOnce(() => staleContinuation.promise)
      .mockResolvedValueOnce({ rows: [row('after', '18.00')], hasNextPage: false, nextCursor: null });
    render(<SupplierOfferExplorer {...props()} />);
    await search('medicamento');
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(2));

    act(() => { for (const listener of fx.listeners) listener({ changeType: 'list-published' }); });
    await waitFor(() => expect(fx.nameQuery).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent)
      .toBe('Distribuidor after'));
    await act(async () => { staleContinuation.resolve({ rows: [row('stale-page', '1.00')], hasNextPage: false }); });
    expect(document.querySelector('.supplier-offer-card__identity > strong')?.textContent).toBe('Distribuidor after');
    expect(fx.nameQuery).toHaveBeenLastCalledWith(expect.anything(), 'medicamento',
      expect.objectContaining({ page: 0, after: null }));
  });

  it('stores scoped favorites and recent searches locally and acknowledges one expiry notice per list version', async () => {
    const expiredList = row('old', '17.00', { listValidTo: '2027-03-09' });
    fx.nameQuery.mockResolvedValue({ rows: [row('one', '19.00')], hasNextPage: false, nextCursor: null });
    const first = render(<SupplierOfferExplorer {...props({ publishedLists: [expiredList.list] })} />);
    await search('medicamento');
    fireEvent.click(screen.getByRole('button', { name: /Agregar a favoritos: Medicamento de prueba/i }));
    expect(await screen.findByText(/Favoritos/u)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Marcar revisado/u));
    expect(screen.queryByText(/por revisar/u)).not.toBeInTheDocument();
    first.unmount();

    render(<SupplierOfferExplorer {...props({ publishedLists: [expiredList.list] })} />);
    expect(screen.getByText(/Favoritos/u)).toBeInTheDocument();
    expect(screen.queryByText(/Marcar revisado/u)).not.toBeInTheDocument();
    expect(localStorage.length).toBeGreaterThan(0);
  });

  it('continues to query the local repository when offline', async () => {
    render(<SupplierOfferExplorer {...props()} />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByText(/Sin conexión · consulta local/u)).toBeInTheDocument();
    fx.barcodeQuery.mockResolvedValue({ rows: [row('one', '19.00')], hasNextPage: false, nextCursor: null });
    await search('0001234567890');
    expect(fx.barcodeQuery).toHaveBeenCalled();
  });
});
