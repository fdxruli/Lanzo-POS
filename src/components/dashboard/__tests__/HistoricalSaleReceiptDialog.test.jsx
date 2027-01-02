// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: () => vi.fn()
}));

vi.mock('../../../services/customerMessaging/imageRenderer', () => ({
  renderReceiptModelImage: vi.fn(async () => ({
    ok: true,
    blob: new Blob(['synthetic png'], { type: 'image/png' }),
    file: { name: 'comprobante-POS-18.png', type: 'image/png' },
    filename: 'comprobante-POS-18.png',
    mimeType: 'image/png'
  }))
}));

vi.mock('../../../services/customerMessaging/imageShare', () => ({
  downloadCustomerMessageImage: vi.fn(() => ({ status: 'downloaded' })),
  shareCustomerMessageImage: vi.fn()
}));

import HistoricalSaleReceiptDialog from '../HistoricalSaleReceiptDialog';
import { createHistoricalReceiptService } from '../../../services/reports/historicalReceiptService';
import { downloadCustomerMessageImage, shareCustomerMessageImage } from '../../../services/customerMessaging/imageShare';
import { renderReceiptModelImage } from '../../../services/customerMessaging/imageRenderer';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const receiptResult = (assertCurrent = vi.fn()) => ({
  state: 'partial',
  status: 'partial',
  canExport: true,
  assertCurrent,
  model: {
    state: 'partial',
    canExport: true,
    title: 'Comprobante informativo parcial',
    reference: { primary: { value: 'POS-18' } },
    imageModel: {
      businessName: 'Muse sintético',
      title: 'Comprobante informativo parcial',
      rows: [
        { label: 'Estado de la venta', value: 'Venta cerrada' },
        { label: 'Total comercial original', value: '$15.00' }
      ],
      sections: ['Aviso: no se recibió detalle histórico de partidas.'],
      footer: 'Representación informativa. No es factura fiscal.'
    }
  }
});

const renderDialog = ({
  service,
  isSelectionCurrent = () => true,
  windowRef,
  selectedSale = { id: 'sale-ui-18' },
  source = { mode: 'local' },
  contextKey = 'context-ui-18',
  onClose = vi.fn()
} = {}) => render(
  <HistoricalSaleReceiptDialog
    isOpen
    selectedSale={selectedSale}
    source={source}
    contextKey={contextKey}
    isSelectionCurrent={isSelectionCurrent}
    onClose={onClose}
    service={service || { resolve: vi.fn().mockResolvedValue(receiptResult()) }}
    windowRef={windowRef}
  />
);

describe('HistoricalSaleReceiptDialog', () => {
  it('shows the original and exposes only the explicitly labeled cancellation document', async () => {
    const original = receiptResult();
    original.model.canExport = false;
    original.canExport = false;
    original.model.canExportCancellation = true;
    original.model.statusLabel = 'Venta cancelada';
    original.model.imageModel.rows[0].value = 'Venta cancelada';
    original.assertCurrent = vi.fn().mockResolvedValue(true);
    original.assertExportable = vi.fn().mockResolvedValue(true);
    renderDialog({ service: { resolve: vi.fn().mockResolvedValue(original) } });
    expect(await screen.findByText('Venta cancelada')).toBeVisible();
    expect(screen.getByText(/Consulta informativa de la operación original/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Imprimir' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Descargar documento cancelado' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Compartir' })).toBeEnabled();
    expect(original.assertCurrent).toHaveBeenCalled();
  });

  it('exports an accredited cancellation through the real service and dialog', async () => {
    const context = { contextKey: 'cancel-export-context', scope: 'mine', businessName: 'Nexo QA', businessTimezone: 'America/Mexico_City' };
    let sale = {
      id: 'sale-cancel-export', status: 'cancelled', timestamp: '2027-01-01T12:00:00.000Z',
      cancelledAt: '2027-01-01T12:10:00.000Z', cancellationId: 'cancel-export-1', cancelReason: 'Prueba QA',
      businessNameSnapshot: 'Nexo QA', currency: 'MXN', posFolio: 'POS-CANCEL-18', total: '40',
      amountPaid: '40', paymentMethod: 'cash', payments: [{ id: 'payment-export-1', method: 'cash', amount: '40' }],
      items: [{ id: 'product-export-1', lineId: 'line-export-1', name: 'Producto QA', quantity: 1, unitPrice: '40', total: '40' }],
      cancellationDisposition: [{ lineId: 'line-export-1', itemIndex: 0, itemId: 'product-export-1',
        productId: 'product-export-1', quantity: 1, action: 'no_return' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel-export-1', cancelledAt: '2027-01-01T12:10:00.000Z',
        refundTotal: '0', cashRefundTotal: '0', refunds: [] }
    };
    const service = createHistoricalReceiptService({
      authority: { capture: () => ({ assertCurrent: vi.fn() }) },
      getContext: () => context,
      localSales: { getSalesByIds: vi.fn(async () => [sale]) }
    });
    const source = { mode: 'local' };
    const selectedSale = { id: sale.id };
    renderDialog({ service, contextKey: context.contextKey, selectedSale, source });

    expect(await screen.findByText('Venta cancelada')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Descargar documento cancelado' })).toBeEnabled();
    await waitFor(() => expect(renderReceiptModelImage).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Descargar documento cancelado' }));
    await waitFor(() => expect(downloadCustomerMessageImage).toHaveBeenCalledOnce());
    expect(renderReceiptModelImage.mock.calls[0][1].filename).toContain('comprobante-cancelado');
    expect(downloadCustomerMessageImage).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Descargar documento cancelado' })).toBeEnabled());
    sale = { ...sale, status: 'closed', cancelledAt: null, cancellationId: null, cancellationFinancials: null };
    fireEvent.click(screen.getByRole('button', { name: 'Descargar documento cancelado' }));
    expect(await screen.findByText(/No se descargó el comprobante/)).toBeVisible();
    expect(downloadCustomerMessageImage).toHaveBeenCalledOnce();
  });

  it('consults and exports a pre-R1 cancellation from its original sale and durable inventory event', async () => {
    const context = { contextKey: 'legacy-cancel-context', scope: 'mine', businessName: 'Nexo QA', businessTimezone: 'UTC' };
    const sale = {
      id: 'nexo-legacy-cancel', status: 'cancelled', timestamp: '2027-01-01T10:00:00.000Z',
      cancelledAt: '2027-01-01T11:00:00.000Z', cancellationId: 'cancel:nexo-legacy-cancel',
      businessNameSnapshot: 'Nexo QA', currency: 'MXN', posFolio: 'FN-01-000012',
      total: '40', amountPaid: '40', paymentMethod: 'card',
      payments: [{ id: 'nexo-legacy-tender', method: 'card', amount: '40' }],
      items: [{ id: 'nexo-product', lineId: 'line-nexo-product', name: 'Producto QA',
        quantity: 1, stockDeducted: 1, unitPrice: '40', total: '40' }],
      cancellationFinancials: { version: 1, cancellationId: 'cancel:nexo-legacy-cancel',
        cancelledAt: '2027-01-01T11:00:00.000Z', refundTotal: '40', cashRefundTotal: '0',
        cashRefundSessionId: null, cashRefundMovementId: null,
        refunds: [{ method: 'card', amount: '40', returnedAt: '2027-01-01T11:00:00.000Z',
          cashSessionId: null, cashMovementId: null,
          sourcePayments: [{ paymentId: 'nexo-legacy-tender', amount: '40' }] }] },
      cancellationDisposition: [{ lineId: 'line-nexo-product', itemIndex: 0, itemId: 'nexo-product',
        productId: 'nexo-product', quantity: 1, action: 'restock' }],
      inventoryReversalEventIds: ['nexo-legacy-inventory-event']
    };
    const inventoryEvent = { id: 'nexo-legacy-inventory-event', type: 'INVENTORY_REVERSAL',
      productId: 'nexo-product', saleId: sale.id, operationId: sale.cancellationId,
      reversesType: 'INVENTORY_DEDUCTION', delta: 1, sourceBatchIds: [], timestamp: sale.cancelledAt };
    const getInventoryEventsByIds = vi.fn(async (ids) => ids.map((id) => id === inventoryEvent.id ? inventoryEvent : undefined));
    const service = createHistoricalReceiptService({
      authority: { capture: () => ({ assertCurrent: vi.fn() }) },
      getContext: () => context,
      localSales: { getSalesByIds: vi.fn(async () => [sale]) },
      getInventoryEventsByIds
    });
    const resolved = await service.resolve({ selectedSale: { id: sale.id }, source: { mode: 'local' }, contextKey: context.contextKey });
    expect(resolved.status).toBe('partial');
    expect(resolved.model.cancellation.inventory).toMatchObject({ restorationEvidence: true, allReturned: true });
    renderDialog({ service, contextKey: context.contextKey, selectedSale: { id: sale.id }, source: { mode: 'local' } });

    expect(await screen.findByText('Venta cancelada')).toBeVisible();
    expect(await screen.findAllByText(/Stock devuelto completamente/)).not.toHaveLength(0);
    const download = screen.getByRole('button', { name: 'Descargar documento cancelado' });
    expect(download).toBeEnabled();
    fireEvent.click(download);
    await waitFor(() => expect(downloadCustomerMessageImage).toHaveBeenCalledOnce());
    expect(renderReceiptModelImage.mock.calls[0][1].filename).toContain('comprobante-cancelado');
    expect(getInventoryEventsByIds).toHaveBeenCalledWith(['nexo-legacy-inventory-event']);
  });

  it('keeps the live sale output barrier in the real dialog when a reversal is applied', async () => {
    const context = { contextKey: 'live-barrier-context', scope: 'mine', businessName: 'Nexo QA', businessTimezone: 'UTC' };
    const selectedSale = { id: 'sale-live-barrier' };
    const service = createHistoricalReceiptService({
      authority: { capture: () => ({ assertCurrent: vi.fn() }) },
      getContext: () => context,
      localSales: { getSalesByIds: vi.fn(async () => [{
        id: selectedSale.id, status: 'closed', cashReversalStatus: 'applied',
        timestamp: '2027-01-01T12:00:00.000Z', total: '40', businessNameSnapshot: 'Nexo QA', currency: 'MXN'
      }]) }
    });
    const resolved = await service.resolve({ selectedSale, source: { mode: 'local' }, contextKey: context.contextKey });
    expect(resolved.status).toBe('unavailable');
    expect(resolved.reason).toContain('reversión de efectivo');
    await expect(resolved.assertCurrent()).resolves.toBe(true);
    renderDialog({ service: { resolve: vi.fn().mockResolvedValue(resolved) },
      contextKey: context.contextKey, selectedSale, source: { mode: 'local' } });
    expect(await screen.findByText(/estado de reversión de efectivo es «applied»/i)).toBeVisible();
    for (const name of ['Imprimir', 'Descargar imagen', 'Compartir']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(renderReceiptModelImage).not.toHaveBeenCalled();
  });

  it('renders an authorized offline snapshot in the real dialog without export actions', async () => {
    const context = { contextKey: 'offline-receipt-context', scope: 'mine', businessName: 'Nexo QA', businessTimezone: 'America/Mexico_City' };
    const service = createHistoricalReceiptService({
      authority: { capture: () => ({ assertCurrent: vi.fn() }) },
      getContext: () => context,
      localSales: { getSalesByIds: vi.fn() }
    });
    const selectedSale = {
      id: 'offline-sale-1', cloudSaleId: 'offline-sale-1', status: 'closed', sourceMode: 'cloud_committed',
      timestamp: '2026-06-12T18:30:00.000Z', businessNameSnapshot: 'Nexo QA', currency: 'MXN',
      total: '40', amountPaid: '40', paymentMethod: 'cash', items: [{ id: 'prod-1', name: 'Producto', quantity: 1, unitPrice: 40, total: 40 }]
    };
    const source = { mode: 'cache', final: true, stale: true, generatedAt: '2026-06-12T19:00:00.000Z' };
    const result = await service.resolve({ selectedSale, source, contextKey: context.contextKey });
    renderDialog({
      service: { resolve: vi.fn().mockResolvedValue(result) },
      contextKey: context.contextKey,
      source,
      selectedSale
    });
    expect(await screen.findByText('Nexo QA')).toBeVisible();
    expect(screen.getAllByText(/Último registro Cloud disponible — estado no verificado/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Imprimir' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Descargar imagen' })).toBeDisabled();
    expect(renderReceiptModelImage).not.toHaveBeenCalled();
  });
  it.each(['Imprimir', 'Descargar imagen', 'Compartir'])('discards delayed %s across close, B and A again', async name => {
    for (const backToA of [false, true]) {
      const gate = Promise.withResolvers();
      const original = receiptResult(vi.fn());
      const other = receiptResult();
      const popup = {
        close: vi.fn(), print: vi.fn(), focus: vi.fn(),
        document: { open: vi.fn(), write: vi.fn(), close: vi.fn() }
      };
      const service = { resolve: async ({ selectedSale }) => selectedSale.id === 'A' ? original : other };
      const view = (id, isOpen = true) => <HistoricalSaleReceiptDialog
        isOpen={isOpen} selectedSale={{ id }} contextKey="same" source={{ mode: 'local' }}
        isSelectionCurrent={() => true} service={service} windowRef={{ open: () => popup }}
      />;
      const { rerender, unmount } = render(view('A'));
      const ready = () => waitFor(() => expect(screen.getByRole('button', { name: 'Compartir' })).toBeEnabled());
      await ready();
      original.assertCurrent.mockImplementationOnce(() => gate.promise);
      fireEvent.click(screen.getByRole('button', { name }));
      rerender(view('A', false));
      rerender(view('B'));
      await ready();
      if (backToA) {
        rerender(view('A'));
        await ready();
      }
      await act(async () => { gate.resolve(); });
      expect(popup.document.write).not.toHaveBeenCalled();
      expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
      expect(shareCustomerMessageImage).not.toHaveBeenCalled();
      expect(screen.queryByText(/autorización o la venta/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it.each(['Imprimir', 'Compartir'])('ignores late %s completion after opening another sale', async name => {
    const gate = Promise.withResolvers();
    const check = vi.fn();
    const popup = { close: vi.fn(), print: vi.fn(), focus: vi.fn(),
      document: { open: vi.fn(), write: vi.fn(), close: vi.fn() } };
    const service = { resolve: vi.fn().mockResolvedValueOnce(receiptResult(check)).mockResolvedValueOnce(receiptResult()) };
    const { rerender } = renderDialog({ service, windowRef: { open: () => popup } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir' })).toBeEnabled());
    if (name === 'Imprimir') check.mockResolvedValueOnce(true).mockImplementationOnce(() => gate.promise);
    else shareCustomerMessageImage.mockImplementationOnce(() => gate.promise);
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(name === 'Imprimir' ? check : shareCustomerMessageImage)
      .toHaveBeenCalledTimes(name === 'Imprimir' ? 4 : 1));
    rerender(<HistoricalSaleReceiptDialog isOpen selectedSale={{ id: 'B' }} source={{ mode: 'local' }}
      isSelectionCurrent={() => true} service={service} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir' })).toBeEnabled());
    await act(async () => { gate.resolve({ status: 'shared' }); });
    expect(popup.print).not.toHaveBeenCalled();
    expect(screen.queryAllByText(/Comprobante compartido|autorización o la venta/)).toHaveLength(0);
  });

  it('ignores a late rejection without invalidating or unlocking the next sale', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const a = receiptResult(vi.fn());
    const b = receiptResult(vi.fn());
    const service = { resolve: vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b) };
    const { rerender } = renderDialog({ service });
    const click = async (result, gate) => {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Compartir' })).toBeEnabled());
      result.assertCurrent.mockImplementationOnce(() => gate.promise);
      fireEvent.click(screen.getByRole('button', { name: 'Compartir' }));
    };
    await click(a, first);
    rerender(<HistoricalSaleReceiptDialog isOpen selectedSale={{ id: 'B' }} source={{ mode: 'local' }}
      isSelectionCurrent={() => true} service={service} />);
    await click(b, second);
    await act(async () => { first.reject(Object.assign(new Error(), { code: 'RECEIPT_SALE_STATUS_CHANGED' })); });
    expect(screen.getByRole('button', { name: 'Compartir' })).toBeDisabled();
    expect(screen.queryAllByText(/La venta cambió|autorización o la venta/)).toHaveLength(0);
    shareCustomerMessageImage.mockResolvedValueOnce({ status: 'shared' });
    await act(async () => { second.resolve(); });
    expect(shareCustomerMessageImage).toHaveBeenCalledTimes(1);
  });

  it.each(['Imprimir', 'Descargar imagen', 'Compartir'])('blocks %s after revocation', async name => {
    const assertCurrent = vi.fn().mockResolvedValue(true);
    const popup = { print: vi.fn(), close: vi.fn(), document: { write: vi.fn() } };
    renderDialog({ service: { resolve: async () => receiptResult(assertCurrent) },
      windowRef: { open: () => popup } });
    await waitFor(() => expect(assertCurrent).toHaveBeenCalledTimes(2));
    assertCurrent.mockRejectedValue(new Error('REPORTS_REVOKED'));
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(assertCurrent).toHaveBeenCalledTimes(3));
    expect(popup.document.write).not.toHaveBeenCalled();
    expect(popup.print).not.toHaveBeenCalled();
    expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
    expect(shareCustomerMessageImage).not.toHaveBeenCalled();
  });

  it.each(['PAYMENT', 'LINE'])('disables every output for %s conflicts', async kind => {
    const service = { resolve: async () => ({
      status: 'unavailable', code: 'RECEIPT_' + kind + '_FINANCIAL_CONFLICT',
      message: 'Importes incompatibles', model: null
    }) };
    renderDialog({ service });
    expect(await screen.findByText(/Importes incompatibles/)).toBeVisible();
    for (const name of ['Imprimir', 'Descargar imagen', 'Compartir']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(renderReceiptModelImage).not.toHaveBeenCalled();
  });

  it('shows the receipt model and prints only the receipt HTML', async () => {
    const print = vi.fn();
    const documentRef = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
    const popup = { document: documentRef, focus: vi.fn(), print, close: vi.fn(), opener: {} };
    const windowRef = { open: vi.fn(() => popup) };
    const assertCurrent = vi.fn();
    const rendered = renderDialog({
      service: { resolve: vi.fn().mockResolvedValue(receiptResult(assertCurrent)) },
      windowRef
    });

    expect(await screen.findByText('Total comercial original')).toBeVisible();
    expect(screen.getByText('Aviso: no se recibió detalle histórico de partidas.')).toBeVisible();
    await waitFor(() => expect(renderReceiptModelImage).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: /Imprimir/i }));
    await waitFor(() => expect(print).toHaveBeenCalledOnce());

    expect(documentRef.write.mock.calls[0][0]).toContain('Muse sintético');
    expect(documentRef.write.mock.calls[0][0]).toContain('Aviso: no se recibió detalle histórico de partidas.');
    expect(documentRef.write.mock.calls[0][0]).not.toContain('sale-ui-18');
    expect(assertCurrent).toHaveBeenCalled();
    rendered.unmount();
    expect(popup.close).toHaveBeenCalled();
  });

  it('revalidates the selected sale immediately before download', async () => {
    let selected = true;
    renderDialog({ isSelectionCurrent: () => selected });
    expect(await screen.findByText('Total comercial original')).toBeVisible();
    await waitFor(() => expect(renderReceiptModelImage).toHaveBeenCalledOnce());
    selected = false;

    fireEvent.click(screen.getByRole('button', { name: /Descargar imagen/i }));
    expect(await screen.findByText(/cambió\. No se descargó/i)).toBeVisible();
    expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
  });

  it('discards out-of-order receipt resolutions after selection changes', async () => {
    const pending = [];
    let selectedId = 'sale-A';
    const isSelectionCurrent = (id) => id === selectedId;
    const service = {
      resolve: vi.fn(({ selectedSale }) => new Promise((resolve) => pending.push({ id: selectedSale.id, resolve })))
    };
    const view = renderDialog({
      service,
      selectedSale: { id: 'sale-A' },
      contextKey: 'context-race-1',
      isSelectionCurrent
    });
    await waitFor(() => expect(pending).toHaveLength(1));

    selectedId = 'sale-B';
    view.rerender(
      <HistoricalSaleReceiptDialog
        isOpen
        selectedSale={{ id: 'sale-B' }}
        source={{ mode: 'local' }}
        contextKey="context-race-1"
        isSelectionCurrent={isSelectionCurrent}
        onClose={vi.fn()}
        service={service}
      />
    );
    await waitFor(() => expect(pending).toHaveLength(2));

    const saleB = receiptResult();
    saleB.model.businessName = 'Negocio venta B';
    pending[1].resolve(saleB);
    expect(await screen.findByText('Negocio venta B')).toBeVisible();

    const saleA = receiptResult();
    saleA.model.businessName = 'Negocio venta A';
    pending[0].resolve(saleA);
    await waitFor(() => expect(screen.getByText('Negocio venta B')).toBeVisible());
    expect(screen.queryByText('Negocio venta A')).not.toBeInTheDocument();
  });

  it('does not download automatically when native file sharing is unavailable', async () => {
    shareCustomerMessageImage.mockResolvedValue({ status: 'unsupported', code: 'IMAGE_SHARE_UNSUPPORTED' });
    renderDialog();
    expect(await screen.findByText('Total comercial original')).toBeVisible();
    await waitFor(() => expect(renderReceiptModelImage).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /Compartir/i }));
    expect(await screen.findByText('Este navegador no permite compartir archivos directamente. Descarga la imagen para adjuntarla manualmente.')).toBeVisible();
    expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
    expect(shareCustomerMessageImage).toHaveBeenCalledWith(expect.objectContaining({ ok: true }), {
      fallbackDownload: false,
      canShareErrorAsUnsupported: true
    });

    fireEvent.click(screen.getByRole('button', { name: 'Descargar para compartir' }));
    await waitFor(() => expect(downloadCustomerMessageImage).toHaveBeenCalledOnce());
  });

  it('blocks the download when the authorized sale changes after the PNG was prepared', async () => {
    const assertCurrent = vi.fn().mockResolvedValue(true);
    renderDialog({ service: { resolve: vi.fn().mockResolvedValue(receiptResult(assertCurrent)) } });
    expect(await screen.findByText('Total comercial original')).toBeVisible();
    await waitFor(() => expect(assertCurrent).toHaveBeenCalledTimes(2));
    assertCurrent.mockRejectedValueOnce(Object.assign(new Error('RECEIPT_SALE_STATUS_CHANGED'), {
      code: 'RECEIPT_SALE_STATUS_CHANGED'
    }));

    fireEvent.click(screen.getByRole('button', { name: /Descargar imagen/i }));
    expect(await screen.findByText(/cambió\. No se descargó/i)).toBeVisible();
    expect(await screen.findByText(/Vuelve al historial y abre de nuevo el registro vigente/i)).toBeVisible();
    expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Descargar imagen/i })).toBeDisabled();
  });

  it('treats native share cancellation as a user choice without triggering a download', async () => {
    shareCustomerMessageImage.mockResolvedValue({ status: 'cancelled', code: 'IMAGE_SHARE_CANCELLED' });
    renderDialog();
    expect(await screen.findByText('Total comercial original')).toBeVisible();
    await waitFor(() => expect(renderReceiptModelImage).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /Compartir/i }));
    expect(await screen.findByText('Compartir se canceló.')).toBeVisible();
    expect(downloadCustomerMessageImage).not.toHaveBeenCalled();
  });

  it('does not relabel an already completed share when the sale changes afterward', async () => {
    const assertCurrent = vi.fn().mockResolvedValue(true);
    shareCustomerMessageImage.mockImplementationOnce(async () => {
      assertCurrent.mockRejectedValueOnce(Object.assign(new Error('RECEIPT_SALE_STATUS_CHANGED'), {
        code: 'RECEIPT_SALE_STATUS_CHANGED'
      }));
      return { status: 'shared', code: null };
    });
    renderDialog({ service: { resolve: vi.fn().mockResolvedValue(receiptResult(assertCurrent)) } });
    expect(await screen.findByText('Total comercial original')).toBeVisible();
    await waitFor(() => expect(assertCurrent).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: /Compartir/i }));
    expect(await screen.findByText('Comprobante compartido.')).toBeVisible();
    expect(assertCurrent).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/No se compartió/i)).not.toBeInTheDocument();
  });
});
