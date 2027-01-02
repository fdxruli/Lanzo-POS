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
  it('shows a canceled original as a consultation and keeps all export actions disabled', async () => {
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
