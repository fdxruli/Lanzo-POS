// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    expect(downloadCustomerMessageImage).toHaveBeenCalledOnce();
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
});
