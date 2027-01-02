import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Download, Printer, Share2, X } from 'lucide-react';
import { useDismissibleHistoryLayer } from '../../hooks/useDismissibleHistoryLayer';
import {
  buildHistoricalReceiptPrintHtml,
  historicalReceiptService
} from '../../services/reports/historicalReceiptService';
import { renderReceiptModelImage } from '../../services/customerMessaging/imageRenderer';
import {
  downloadCustomerMessageImage,
  shareCustomerMessageImage
} from '../../services/customerMessaging/imageShare';
import './HistoricalSaleReceiptDialog.css';

const SHARE_COPY = Object.freeze({
  unsupported: 'Este navegador no permite compartir archivos directamente. Descarga la imagen para adjuntarla manualmente.',
  cancelled: 'Compartir se canceló.',
  failed: 'No se pudo compartir la imagen. Puedes descargarla manualmente.'
});

const getSaleId = (sale, sourceMode) => String(sourceMode === 'cloud_final' || sourceMode === 'cache'
  ? sale?.cloudSaleId || sale?.cloud_sale_id || sale?.id || ''
  : sale?.localSaleId || sale?.local_sale_id || sale?.id || '');

const resultMessage = (result) => {
  if (!result) return '';
  if (result.status === 'not_authorized') return result.message || 'La autoridad actual no permite consultar esta venta.';
  if (result.status === 'error') return result.message || 'No se pudo recuperar el historial. Puedes reintentar.';
  if (result.status === 'unavailable') return result.reason || result.message || 'El historial no tiene evidencia suficiente para este comprobante.';
  if (result.model?.canExportCancellation) return 'Venta cancelada. El documento conserva el comprobante original y se identifica expresamente como cancelado.';
  if (result.model?.canExport === false) return result.model.warnings?.join(' ') || 'Este registro permite consulta, pero no emitir un comprobante vigente.';
  return '';
};

export default function HistoricalSaleReceiptDialog({
  isOpen,
  selectedSale,
  source,
  contextKey,
  isSelectionCurrent,
  onClose,
  service = historicalReceiptService,
  windowRef = globalThis.window
}) {
  const dialogRef = useRef(null);
  const closeButtonRef = useRef(null);
  const previousFocusRef = useRef(null);
  const requestIdRef = useRef(0);
  const actionLockRef = useRef(false);
  const actionResetTimerRef = useRef(null);
  const sourceRef = useRef(source);
  const selectionCheckRef = useRef(isSelectionCurrent);
  const printTimerRef = useRef(null);
  const printPopupRef = useRef(null);
  const resultRef = useRef(null);
  const imageRef = useRef(null);
  const [result, setResult] = useState(null);
  const [resultBinding, setResultBinding] = useState(null);
  const [imageResult, setImageResult] = useState(null);
  const [imageBinding, setImageBinding] = useState(null);
  const [loading, setLoading] = useState(false);
  const [renderingImage, setRenderingImage] = useState(false);
  const [message, setMessage] = useState('');
  const [performingAction, setPerformingAction] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  selectionCheckRef.current = isSelectionCurrent;
  sourceRef.current = source;
  const sourceKey = JSON.stringify([source?.mode || null, source?.final === true, source?.stale === true, source?.generatedAt || null, source?.snapshotAt || null]);
  const requestKey = JSON.stringify([getSaleId(selectedSale, source?.mode), contextKey, sourceKey]);
  const visibleResult = resultBinding === requestKey ? result : null;
  const visibleImageResult = imageBinding === requestKey ? imageResult : null;
  resultRef.current = visibleResult;
  imageRef.current = visibleImageResult;

  const dismiss = useCallback(() => {
    requestIdRef.current += 1;
    setResultBinding(null);
    setImageBinding(null);
    onClose?.();
  }, [onClose]);

  useDismissibleHistoryLayer({
    isOpen,
    onDismiss: dismiss,
    layerId: 'historical-sale-receipt'
  });

  useEffect(() => {
    if (!isOpen) return;
    if (!selectionCheckRef.current?.(getSaleId(selectedSale, sourceRef.current?.mode), contextKey, sourceRef.current?.mode, selectedSale)) {
      dismiss();
    }
  }, [isOpen, selectedSale, contextKey, sourceKey, dismiss, isSelectionCurrent]);

  useLayoutEffect(() => {
    if (!isOpen) return undefined;
    const requestId = ++requestIdRef.current;
    const requestSource = sourceRef.current;
    const selectedId = getSaleId(selectedSale, requestSource?.mode);
    const currentRequestKey = JSON.stringify([selectedId, contextKey, sourceKey]);
    let active = true;
    actionLockRef.current = false;
    previousFocusRef.current = typeof document !== 'undefined' ? document.activeElement : null;
    setLoading(true);
    setRenderingImage(false);
    setResult(null);
    setResultBinding(null);
    setImageResult(null);
    setImageBinding(null);
    setMessage('');
    setPerformingAction(false);

    const isRequestCurrent = () => (
      active
      && requestIdRef.current === requestId
      && getSaleId(selectedSale, requestSource?.mode) === selectedId
      && Boolean(selectionCheckRef.current?.(selectedId, contextKey, requestSource?.mode, selectedSale))
    );

    const resolve = async () => {
      try {
        const resolved = await service.resolve({ selectedSale, source: requestSource, contextKey });
        if (!isRequestCurrent()) return;
        if (resolved?.assertCurrent) await resolved.assertCurrent();
        if (!isRequestCurrent()) return;
        setResult(resolved);
        setResultBinding(currentRequestKey);
        setLoading(false);
        if (!resolved?.model || (!resolved.model.canExport && !resolved.model.canExportCancellation)) return;

        setRenderingImage(true);
        const safeReference = resolved.model.reference?.primary?.value || 'sin-folio';
        const rendered = await renderReceiptModelImage(resolved.model.imageModel, {
          filename: `comprobante${resolved.model.canExportCancellation ? '-cancelado' : ''}-${safeReference}`,
          maxHeight: 16000
        });
        if (!isRequestCurrent()) return;
        if (resolved?.assertCurrent) await resolved.assertCurrent();
        if (!isRequestCurrent()) return;
        setImageResult(rendered);
        setImageBinding(currentRequestKey);
        setRenderingImage(false);
        if (!rendered.ok) setMessage('La vista se conserva, pero el PNG no pudo prepararse en este navegador.');
      } catch (error) {
        if (!isRequestCurrent()) return;
        setLoading(false);
        setRenderingImage(false);
        setImageResult(null);
        setImageBinding(null);
        setResult({
          status: error?.code?.startsWith?.('ACTOR_') || error?.code === 'RECEIPT_CONTEXT_CHANGED' ? 'not_authorized' : 'error',
          message: error?.code === 'RECEIPT_CONTEXT_CHANGED'
            ? 'Cambió la autoridad o el contexto del historial. Vuelve a abrir la venta actual.'
            : 'No se pudo preparar el comprobante histórico.'
        });
        setResultBinding(currentRequestKey);
      }
    };

    resolve();
    const focusTimer = globalThis.setTimeout(() => closeButtonRef.current?.focus(), 0);
    return () => {
      active = false;
      requestIdRef.current += 1;
      globalThis.clearTimeout(focusTimer);
      if (printTimerRef.current) globalThis.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
      printPopupRef.current?.close?.();
      printPopupRef.current = null;
      if (actionResetTimerRef.current) globalThis.clearTimeout(actionResetTimerRef.current);
      actionLockRef.current = false;
      const previousFocus = previousFocusRef.current;
      if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') previousFocus.focus();
    };
  }, [isOpen, selectedSale, contextKey, sourceKey, service, retryCount]);

  const beginAction = () => {
    if (actionLockRef.current || (!visibleResult?.model?.canExport && !visibleResult?.model?.canExportCancellation)) return null;
    const generation = requestIdRef.current;
    const receipt = visibleResult;
    const model = receipt.model;
    const image = visibleImageResult;
    const mode = source?.mode;
    const saleId = getSaleId(selectedSale, mode);
    const ownsDialog = () => requestIdRef.current === generation;
    const assertBound = () => {
      if (!ownsDialog() || resultRef.current !== receipt || receipt.model !== model
        || (!model.canExport && !model.canExportCancellation) || (image && imageRef.current !== image)
        || !selectionCheckRef.current?.(saleId, contextKey, mode, selectedSale)) {
        throw new Error('RECEIPT_CONTEXT_CHANGED');
      }
    };
    const revalidate = async () => {
      assertBound();
      try {
        if (receipt.assertExportable) await receipt.assertExportable();
        else await receipt.assertCurrent?.();
      } catch (error) {
        if (ownsDialog() && resultRef.current === receipt && error?.code?.startsWith?.('RECEIPT_SALE_')) {
          setImageResult(null);
          setImageBinding(null);
          setResult({
            ...receipt, state: 'unavailable', status: 'unavailable', code: error.code,
            title: 'Comprobante no disponible',
            reason: 'La venta cambió desde la consulta. Vuelve al historial y abre de nuevo el registro vigente.',
            canExport: false, model: null
          });
        }
        throw error;
      }
      assertBound();
    };
    const finish = () => {
      if (!ownsDialog()) return;
      actionLockRef.current = false;
      setPerformingAction(false);
    };
    actionLockRef.current = true;
    setPerformingAction(true);
    return { model, image, ownsDialog, assertBound, revalidate, finish };
  };

  const handlePrint = async () => {
    const action = beginAction();
    if (!action) return;
    let popup;
    const fail = () => {
      if (!action.ownsDialog()) return;
      popup?.close?.();
      printPopupRef.current = null;
      setMessage('La autorización o la venta seleccionada cambió. No se imprimió el comprobante.');
      action.finish();
    };
    try {
      action.assertBound();
      const html = buildHistoricalReceiptPrintHtml(action.model);
      if (!html || typeof windowRef?.open !== 'function') throw new Error('PRINT_UNAVAILABLE');
      popup = windowRef.open('', '_blank');
      if (!popup) {
        setMessage('El navegador bloqueó la ventana de impresión. Permite la ventana emergente y vuelve a intentar.');
        action.finish();
        return;
      }
      printPopupRef.current = popup;
      await action.revalidate();
      action.assertBound();
      popup.opener = null;
      popup.document.open();
      popup.document.write(html);
      popup.document.close();
      printTimerRef.current = globalThis.setTimeout(async () => {
        if (!action.ownsDialog()) return;
        printTimerRef.current = null;
        try {
          await action.revalidate();
          action.assertBound();
          popup.focus();
          action.assertBound();
          popup.print();
          action.finish();
        } catch {
          fail();
        }
      }, 80);
      setMessage('');
    } catch {
      fail();
    }
  };

  const handleDownload = async () => {
    const action = beginAction();
    if (!action) return;
    try {
      await action.revalidate();
      action.assertBound();
      if (!action.image?.ok) throw new Error('IMAGE_NOT_READY');
      const downloaded = downloadCustomerMessageImage(action.image);
      setMessage(downloaded.status === 'downloaded'
        ? 'Imagen descargada.'
        : 'No se pudo descargar la imagen en este navegador.');
    } catch {
      if (action.ownsDialog()) setMessage('La autorización o la venta seleccionada cambió. No se descargó el comprobante.');
    } finally {
      if (action.ownsDialog()) actionResetTimerRef.current = globalThis.setTimeout(action.finish, 200);
    }
  };

  const handleShare = async () => {
    const action = beginAction();
    if (!action) return;
    try {
      await action.revalidate();
      action.assertBound();
      if (!action.image?.ok) throw new Error('IMAGE_NOT_READY');
      const shared = await shareCustomerMessageImage(action.image, {
        fallbackDownload: false,
        canShareErrorAsUnsupported: true
      });
      action.assertBound();
      if (shared.status === 'cancelled') setMessage(SHARE_COPY.cancelled);
      else if (shared.status === 'unsupported') setMessage(SHARE_COPY.unsupported);
      else if (shared.status === 'failed') setMessage(SHARE_COPY.failed);
      else setMessage('Comprobante compartido.');
    } catch (error) {
      if (action.ownsDialog()) setMessage(error?.name === 'AbortError' ? SHARE_COPY.cancelled : 'La autorización o la venta seleccionada cambió. No se compartió el comprobante.');
    } finally {
      action.finish();
    }
  };

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(dialogRef.current?.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ) || []).filter((element) => !element.hidden);
    if (!focusable.length) {
      event.preventDefault();
      dialogRef.current?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (!isOpen) return null;
  const model = visibleResult?.model || null;
  const currentStatus = visibleResult?.status || (loading ? 'loading' : null);
  const canExport = Boolean(model?.canExport || model?.canExportCancellation);
  const canUseImage = Boolean(visibleImageResult?.ok);

  return (
    <div className="historical-receipt-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) dismiss();
    }}>
      <section
        ref={dialogRef}
        className="historical-receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="historical-receipt-title"
        aria-busy={loading || renderingImage}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="historical-receipt-dialog__header">
          <div>
            <h2 id="historical-receipt-title">{model?.title || visibleResult?.title || 'Comprobante histórico'}</h2>
            <p>Consulta informativa de la operación original</p>
          </div>
          <button ref={closeButtonRef} type="button" className="historical-receipt-dialog__close" onClick={dismiss} aria-label="Cerrar comprobante">
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        <div className="historical-receipt-dialog__body" aria-live="polite">
          {loading && <p className="historical-receipt-dialog__status">Recuperando la venta autorizada…</p>}
          {!loading && !model && currentStatus && (
            <div className="historical-receipt-dialog__notice" role="status">
              {resultMessage(visibleResult)}
              {visibleResult?.status === 'error' && <button type="button" className="history-secondary-btn" onClick={() => setRetryCount((count) => count + 1)}>Reintentar</button>}
            </div>
          )}
          {model && (
            <article className="historical-receipt-preview">
              <h3>{model.businessName}</h3>
              <p className="historical-receipt-preview__heading">{model.imageModel.title}</p>
              <dl>
                {model.imageModel.rows.map((row, index) => (
                  <div className="historical-receipt-preview__row" key={`${row.label}-${index}`}>
                    <dt>{row.label}</dt><dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
              <section className="historical-receipt-preview__details" aria-label="Detalle histórico">
                {model.imageModel.sections.map((line, index) => <p key={`${index}-${line}`}>{line}</p>)}
              </section>
              <p className="historical-receipt-preview__footer">{model.imageModel.footer}</p>
              {!model.canExport && <p className="historical-receipt-dialog__notice" role="status">{resultMessage(visibleResult)}</p>}
            </article>
          )}
          {renderingImage && <p className="historical-receipt-dialog__status">Preparando imagen…</p>}
          {message && <p className="historical-receipt-dialog__status" role="status">{message}</p>}
        </div>

        <footer className="historical-receipt-dialog__actions">
          <button type="button" className="history-secondary-btn" onClick={handlePrint} disabled={!canExport || performingAction}>
            <Printer size={16} aria-hidden="true" /> Imprimir
          </button>
          <button type="button" className="history-secondary-btn" onClick={handleDownload} disabled={!canExport || !canUseImage || performingAction}>
            <Download size={16} aria-hidden="true" /> {model?.canExportCancellation ? 'Descargar documento cancelado' : 'Descargar imagen'}
          </button>
          <button type="button" className="history-secondary-btn" onClick={handleShare} disabled={!canExport || !canUseImage || performingAction}>
            <Share2 size={16} aria-hidden="true" /> Compartir
          </button>
          {[SHARE_COPY.unsupported, SHARE_COPY.failed].includes(message) && canExport && canUseImage && (
            <button type="button" className="history-secondary-btn" onClick={handleDownload} disabled={performingAction}>Descargar para compartir</button>
          )}
        </footer>
      </section>
    </div>
  );
}
