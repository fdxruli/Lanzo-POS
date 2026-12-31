import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowLeft, CheckCircle2, FileText, Printer, ShieldCheck, X } from 'lucide-react';
import { buildCashCloseReceipt } from '../../services/cash/cashCloseReceipt';
import './CashCloseReceiptDialog.css';

const RECEIPT_PRINT_BODY_CLASS = 'cash-close-receipt-printing';
const RECEIPT_PRINT_ACTIVE_CLASS = 'cash-close-receipt-print-active';

const FOCUSABLE_SELECTOR = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])'
].join(',');

const backupStatusLabels = Object.freeze({
  pending: 'Pendiente',
  confirmed: 'Confirmado',
  partial: 'Parcial',
  failed: 'Fallido',
  unavailable: 'No disponible',
  not_configured: 'No configurado',
  pending_verification: 'Pendiente de verificación'
});

const statusLabel = (status) => backupStatusLabels[status] || 'No disponible';

const ReceiptDocument = ({ receipt }) => (
  <article className="cash-close-receipt" id="cash-close-receipt-print-root">
    <header className="cash-close-receipt__header">
      <p className="cash-close-receipt__eyebrow">
        {receipt.hasUnresolvedFinancialEvidence ? 'Revisión de datos del cierre' : 'Comprobante de corte de caja'}
      </p>
      <h1>{receipt.businessName || 'Comprobante de corte'}</h1>
      <p className="cash-close-receipt__status">
        {receipt.operationStatus === 'confirmed'
          ? <CheckCircle2 size={17} aria-hidden="true" />
          : <AlertCircle size={17} aria-hidden="true" />}
        {' '}{receipt.operationStatusLabel}
      </p>
    </header>

    <section className="cash-close-receipt__identity" aria-label="Identidad del corte">
      <h2>Datos del corte</h2>
      <dl>
        {receipt.sessionId && <div><dt>Sesión</dt><dd>{receipt.sessionId}</dd></div>}
        <div><dt>Estación</dt><dd>{receipt.station}</dd></div>
        <div><dt>Tipo de Caja</dt><dd>{receipt.cashType}</dd></div>
        <div><dt>Responsable de apertura</dt><dd>{receipt.openingResponsible}</dd></div>
        <div><dt>Cierre realizado por</dt><dd>{receipt.closingResponsible}</dd></div>
        <div><dt>Fecha y hora de apertura</dt><dd>{receipt.openedAtLabel}</dd></div>
        <div><dt>Fecha y hora de cierre</dt><dd>{receipt.closedAtLabel}</dd></div>
        <div><dt>Modalidad</dt><dd>{receipt.closingModeLabel}</dd></div>
        <div><dt>Procedencia del importe</dt><dd>{receipt.sourceLabel}</dd></div>
        {receipt.latestVerificationLabel && (
          <div><dt>Verificación más reciente</dt><dd>{receipt.latestVerificationLabel}</dd></div>
        )}
      </dl>
    </section>

    <section className="cash-close-receipt__financial" aria-label="Importes del corte">
      <h2>Resumen de efectivo</h2>
      <dl>
        <div><dt>Fondo inicial</dt><dd>{receipt.openingFundLabel}</dd></div>
        <div><dt>Efectivo esperado</dt><dd>{receipt.amounts.expected.label}</dd></div>
        <div className="cash-close-receipt__financial-primary"><dt>Efectivo contado</dt><dd>{receipt.amounts.counted.label}</dd></div>
        <div className="cash-close-receipt__financial-difference"><dt>Diferencia</dt><dd>{receipt.amounts.difference.label}</dd></div>
        <div><dt>Fondo declarado para el siguiente turno</dt><dd>{receipt.amounts.nextShiftFund.label}</dd></div>
      </dl>
    </section>

    {receipt.comments && (
      <section className="cash-close-receipt__comments">
        <h2>Comentarios del cierre</h2>
        <p>{receipt.comments}</p>
      </section>
    )}

    {receipt.warnings.length > 0 && (
      <section className="cash-close-receipt__warnings" aria-label="Advertencias del comprobante">
        <h2>Información por verificar</h2>
        <ul>{receipt.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
      </section>
    )}
    <footer className="cash-close-receipt__footer">La confirmación del corte es independiente del estado de sus respaldos.</footer>
  </article>
);

const OutcomeSummary = ({
  receipt,
  backup,
  sync,
  onViewReceipt,
  onPrint,
  printMessage,
  printPreparationPending,
  onRestorePrint,
  onRecoverBackup,
  onSync
}) => (
  <div className="cash-close-outcome">
    <div className="cash-close-outcome__financial" role="region" aria-label="Resultado financiero">
      <span className="cash-close-outcome__icon" aria-hidden="true"><CheckCircle2 size={24} /></span>
      <div>
        <p className="cash-close-outcome__eyebrow">Resultado financiero</p>
        <h3>Corte confirmado</h3>
        <p>{receipt.cashType} · {receipt.station}</p>
      </div>
    </div>
    <dl className="cash-close-outcome__amounts">
      <div><dt>Efectivo contado</dt><dd>{receipt.amounts.counted.label}</dd></div>
      <div><dt>Diferencia</dt><dd>{receipt.amounts.difference.label}</dd></div>
    </dl>

    <section className="cash-close-outcome__receipt" aria-label="Comprobante">
      <div><FileText size={19} aria-hidden="true" /><div><h3>Comprobante</h3><p>Consulta este mismo corte o usa la impresión del navegador para guardarlo como PDF.</p></div></div>
      <div className="cash-close-outcome__actions">
        <button type="button" className="ui-button ui-button--secondary" onClick={onViewReceipt}>Ver comprobante</button>
        <button type="button" className="ui-button ui-button--primary" onClick={onPrint} disabled={printPreparationPending}>
          <Printer size={16} aria-hidden="true" /> Imprimir / guardar PDF
        </button>
        {printPreparationPending && (
          <button type="button" className="ui-button ui-button--secondary" onClick={onRestorePrint}>
            Restablecer vista de impresión
          </button>
        )}
      </div>
    </section>

    <section className={`cash-close-outcome__backup${backup.requiresAction ? ' is-warning' : ''}`} aria-label="Respaldo">
      <div className="cash-close-outcome__backup-heading"><ShieldCheck size={19} aria-hidden="true" /><h3>Respaldo</h3></div>
      <dl>
        <div><dt>Copia local</dt><dd><span className={`cash-close-backup-status is-${backup.local.status}`}>{statusLabel(backup.local.status)}</span></dd></div>
        <div><dt>Google Drive</dt><dd><span className={`cash-close-backup-status is-${backup.drive.status}`}>{statusLabel(backup.drive.status)}</span></dd></div>
      </dl>
      <p>{backup.message}</p>
      {backup.requiresAction && backup.canRecover && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onRecoverBackup}>{backup.recoveryLabel || 'Revisar respaldos'}</button>
      )}
      {backup.requiresAction && !backup.canRecover && <p className="cash-close-outcome__permission">Pide a una persona con permiso de respaldos que revise esta copia.</p>}
    </section>
    {sync && (
      <section className={`cash-close-outcome__sync${sync.status === 'pending' ? ' is-warning' : ''}`} aria-label="Sincronización">
        <h3>Sincronización</h3>
        <p><strong>{sync.label}</strong> · {sync.message}</p>
        {sync.status === 'pending' && onSync && <button type="button" className="ui-button ui-button--secondary" onClick={onSync}>Actualizar estado de Caja</button>}
      </section>
    )}
    {printMessage && <p className="cash-close-receipt__print-status" role="status" aria-live="polite">{printMessage}</p>}
  </div>
);

/** A shared receipt viewer and post-close result surface for one cash close. */
const CashCloseReceiptDialog = ({
  receipt: suppliedReceipt = null,
  receiptInput = null,
  backup = null,
  sync = null,
  onClose,
  onRecoverBackup = null,
  onSync = null,
  returnFocusRef = null,
  initiallyOpen = true,
  presentationMode: controlledPresentationMode = null,
  onPresentationChange = null
}) => {
  const receipt = useMemo(() => suppliedReceipt || (receiptInput ? buildCashCloseReceipt(receiptInput) : null), [receiptInput, suppliedReceipt]);
  const printReceiptKey = receipt
    ? JSON.stringify([
      receipt.sessionId,
      receipt.source,
      receipt.latestVerificationLabel,
      receipt.businessName,
      receipt.closedAt,
      receipt.cashType,
      receipt.hasUnresolvedFinancialEvidence,
      receipt.financialEvidenceStatus,
      receipt.financialEvidenceConflictFields,
      receipt.financialEvidenceIncompleteFields,
      receipt.openingFundLabel,
      receipt.amounts?.expected?.status,
      receipt.amounts?.expected?.label,
      receipt.amounts?.counted?.status,
      receipt.amounts?.counted?.label,
      receipt.amounts?.difference?.status,
      receipt.amounts?.difference?.label,
      receipt.amounts?.nextShiftFund?.status,
      receipt.amounts?.nextShiftFund?.label
    ])
    : null;
  const dialogRef = useRef(null);
  const backdropRef = useRef(null);
  const titleRef = useRef(null);
  const previousFocusRef = useRef(null);
  const printAttemptRef = useRef(null);
  const printAttemptSequenceRef = useRef(0);
  const currentPrintReceiptKeyRef = useRef(printReceiptKey);
  const previousPrintReceiptKeyRef = useRef(printReceiptKey);
  const onCloseRef = useRef(onClose);
  const onPresentationChangeRef = useRef(onPresentationChange);
  const returnFocusTargetRef = useRef(null);
  const hasActionWarningRef = useRef(Boolean(backup?.requiresAction || sync?.status === 'pending'));
  const [localPresentationMode, setLocalPresentationMode] = useState(() => (
    initiallyOpen ? (backup ? 'result' : 'receipt') : 'minimized'
  ));
  const [printMessage, setPrintMessage] = useState('');
  const [printPreparationPending, setPrintPreparationPending] = useState(false);
  const hasActionWarning = Boolean(backup?.requiresAction || sync?.status === 'pending');
  const safeBackup = backup || null;
  const presentationMode = controlledPresentationMode || localPresentationMode;
  const isOpen = presentationMode !== 'minimized';
  const isReceiptView = presentationMode === 'receipt';
  const isPresentationControlled = Boolean(controlledPresentationMode);
  const requestPresentationChange = useCallback((nextMode) => {
    if (isPresentationControlled) onPresentationChangeRef.current?.(nextMode);
    else setLocalPresentationMode(nextMode);
  }, [isPresentationControlled]);

  const clearPrintPreparation = useCallback((expectedAttemptId = null, { updateState = true } = {}) => {
    const attempt = printAttemptRef.current;
    if (!attempt || (expectedAttemptId !== null && attempt.id !== expectedAttemptId)) return false;
    printAttemptRef.current = null;
    const attemptKey = String(attempt.id);
    const body = document.body;
    if (body?.dataset.cashCloseReceiptPrintAttempt === attemptKey) {
      body.classList.remove(RECEIPT_PRINT_BODY_CLASS);
      delete body.dataset.cashCloseReceiptPrintAttempt;
    }
    if (attempt.backdrop?.dataset.cashCloseReceiptPrintAttempt === attemptKey) {
      attempt.backdrop.classList.remove(RECEIPT_PRINT_ACTIVE_CLASS);
      delete attempt.backdrop.dataset.cashCloseReceiptPrintAttempt;
    }
    attempt.style?.remove();
    window.removeEventListener('afterprint', attempt.afterPrintHandler);
    window.removeEventListener('beforeprint', attempt.beforePrintHandler);
    if (attempt.mediaQuery && attempt.mediaListener) {
      if (typeof attempt.mediaQuery.removeEventListener === 'function') {
        attempt.mediaQuery.removeEventListener('change', attempt.mediaListener);
      } else {
        attempt.mediaQuery.removeListener?.(attempt.mediaListener);
      }
    }
    if (updateState) setPrintPreparationPending(false);
    return true;
  }, []);

  useEffect(() => {
    onCloseRef.current = onClose;
    onPresentationChangeRef.current = onPresentationChange;
    returnFocusTargetRef.current = returnFocusRef?.current || null;
    hasActionWarningRef.current = hasActionWarning;
  }, [hasActionWarning, onClose, onPresentationChange, returnFocusRef]);

  useLayoutEffect(() => {
    currentPrintReceiptKeyRef.current = printReceiptKey;
    if (previousPrintReceiptKeyRef.current === printReceiptKey) return;
    clearPrintPreparation();
    setPrintPreparationPending(false);
    setPrintMessage('');
    previousPrintReceiptKeyRef.current = printReceiptKey;
  }, [clearPrintPreparation, printReceiptKey]);

  const handleClose = useCallback(() => {
    if (!isOpen) return;
    clearPrintPreparation();
    setPrintPreparationPending(false);
    setPrintMessage('');
    requestPresentationChange('minimized');
    onCloseRef.current?.({ keepVisible: hasActionWarningRef.current });
  }, [clearPrintPreparation, isOpen, requestPresentationChange]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const trigger = returnFocusTargetRef.current;
    previousFocusRef.current = trigger?.isConnected ? trigger : document.activeElement;
    titleRef.current?.focus();
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [...(dialogRef.current?.querySelectorAll(FOCUSABLE_SELECTOR) || [])]
        .filter((element) => !element.hidden && element.getAttribute('aria-hidden') !== 'true');
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      clearPrintPreparation(null, { updateState: false });
      const previous = previousFocusRef.current;
      if (previous?.isConnected) previous.focus();
      if (!previous?.isConnected || previous === document.body || document.activeElement !== previous) {
        document.querySelector('.caja-page__title[tabindex="-1"]')?.focus();
      }
    };
  }, [clearPrintPreparation, handleClose, isOpen]);

  useEffect(() => {
    if (isOpen) titleRef.current?.focus();
  }, [isOpen, isReceiptView]);

  const printReceipt = () => {
    if (receipt?.hasUnresolvedFinancialEvidence) {
      setPrintMessage('No se puede imprimir como confirmado: revisa los datos del cierre.');
      return;
    }
    if (printAttemptRef.current) {
      setPrintMessage('La impresión anterior todavía no se ha restablecido. Cierra el diálogo de impresión o restablece la vista.');
      return;
    }
    if (typeof window.print !== 'function') {
      setPrintMessage('El navegador no dispone de impresión en esta vista. El corte sigue confirmado.');
      return;
    }
    const backdrop = backdropRef.current;
    if (!backdrop || !document.body || !document.head) {
      setPrintMessage('No se pudo preparar la vista de impresión. El corte sigue confirmado.');
      return;
    }

    let attempt = null;
    try {
      setPrintMessage('El navegador abrirá la impresión. Elige una impresora o Guardar como PDF.');
      const printStyle = document.createElement('style');
      printStyle.dataset.cashCloseReceiptPrint = 'true';
      printStyle.textContent = '@page { size: auto; margin: 12mm; }';
      attempt = {
        id: ++printAttemptSequenceRef.current,
        receiptKey: currentPrintReceiptKeyRef.current,
        startedAt: performance.now(),
        style: printStyle,
        backdrop,
        mediaQuery: null,
        mediaListener: null,
        afterPrintHandler: null,
        beforePrintHandler: null,
        sawPrintMedia: false
      };
      printAttemptRef.current = attempt;
      document.head.appendChild(printStyle);
      document.body.dataset.cashCloseReceiptPrintAttempt = String(attempt.id);
      document.body.classList.add(RECEIPT_PRINT_BODY_CLASS);
      backdrop.dataset.cashCloseReceiptPrintAttempt = String(attempt.id);
      backdrop.classList.add(RECEIPT_PRINT_ACTIVE_CLASS);
      const finishAttempt = (event) => {
        if (printAttemptRef.current !== attempt
          || currentPrintReceiptKeyRef.current !== attempt.receiptKey) return;
        if (Number.isFinite(event?.timeStamp) && event.timeStamp + 1 < attempt.startedAt) return;
        if (!clearPrintPreparation(attempt.id)) return;
        setPrintMessage('La ventana de impresión se cerró. El corte sigue confirmado; el navegador controla si se imprimió o guardó.');
      };
      attempt.afterPrintHandler = finishAttempt;
      attempt.beforePrintHandler = () => { attempt.sawPrintMedia = true; };
      try { attempt.mediaQuery = window.matchMedia?.('print') || null; } catch { attempt.mediaQuery = null; }
      if (attempt.mediaQuery?.matches) attempt.sawPrintMedia = true;
      attempt.mediaListener = (event) => {
        if (event.matches) attempt.sawPrintMedia = true;
        else if (attempt.sawPrintMedia) finishAttempt(event);
      };
      if (attempt.mediaQuery && typeof attempt.mediaQuery.addEventListener === 'function') {
        attempt.mediaQuery.addEventListener('change', attempt.mediaListener);
      } else {
        attempt.mediaQuery?.addListener?.(attempt.mediaListener);
      }
      window.addEventListener('beforeprint', attempt.beforePrintHandler);
      window.addEventListener('afterprint', attempt.afterPrintHandler);
      window.print();
      if (printAttemptRef.current === attempt) {
        setPrintPreparationPending(true);
        setPrintMessage('La impresión sigue preparada mientras el navegador la procesa. Al cerrarla, la vista se restablecerá.');
      }
    } catch {
      setPrintMessage('No se pudo abrir la impresión. El corte sigue confirmado y puedes volver a intentarlo.');
      clearPrintPreparation(attempt?.id ?? null);
    }
  };

  const restorePrintView = () => {
    if (!clearPrintPreparation()) return;
    setPrintMessage('La vista de impresión se restableció. El corte sigue confirmado.');
  };

  const receiptPanel = (
    <>
      <div className="cash-close-receipt-dialog__toolbar">
        {safeBackup && (
          <button type="button" className="ui-button ui-button--ghost" onClick={() => requestPresentationChange('result')}>
            <ArrowLeft size={16} aria-hidden="true" /> Volver al resultado
          </button>
        )}
        <button type="button" className="ui-button ui-button--primary" onClick={printReceipt}
          disabled={printPreparationPending || receipt.hasUnresolvedFinancialEvidence}>
          <Printer size={16} aria-hidden="true" /> Imprimir / guardar PDF
        </button>
        {printPreparationPending && (
          <button type="button" className="ui-button ui-button--secondary" onClick={restorePrintView}>
            Restablecer vista de impresión
          </button>
        )}
      </div>
      {printMessage && <p className="cash-close-receipt__print-status" role="status" aria-live="polite">{printMessage}</p>}
      <ReceiptDocument receipt={receipt} />
    </>
  );

  if (!receipt) return null;
  if (!isOpen) {
    return hasActionWarning || isPresentationControlled ? (
      <aside className="cash-close-outcome-notice" role="status" aria-live="polite">
        <div><strong>{receipt.hasUnresolvedFinancialEvidence ? 'Cierre por revisar' : 'Corte confirmado'}</strong>
          <span>{receipt.hasUnresolvedFinancialEvidence ? receipt.operationStatusLabel
            : sync?.status === 'pending' ? sync.message : safeBackup?.message || 'El resultado financiero sigue disponible para consulta.'}</span></div>
        <button type="button" className="ui-button ui-button--secondary" onClick={() => requestPresentationChange('result')}>
          {receipt.hasUnresolvedFinancialEvidence ? 'Revisar cierre' : 'Ver resultado'}
        </button>
      </aside>
    ) : null;
  }

  return createPortal((
    <div ref={backdropRef} className="cash-close-receipt-dialog-backdrop">
      <section
        ref={dialogRef}
        className="cash-close-receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cash-close-receipt-dialog-title"
        tabIndex={-1}
      >
        <header className="cash-close-receipt-dialog__header">
          <div>
            <p className="cash-close-receipt-dialog__eyebrow">Caja</p>
            <h2 id="cash-close-receipt-dialog-title" ref={titleRef} tabIndex={-1}>
              {receipt.hasUnresolvedFinancialEvidence ? 'Revisión del cierre'
                : safeBackup && !isReceiptView ? 'Corte confirmado' : 'Comprobante de corte'}
            </h2>
          </div>
          <button type="button" className="cash-close-receipt-dialog__close" onClick={handleClose} aria-label="Cerrar comprobante">
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        <div className="cash-close-receipt-dialog__body">
          {safeBackup && !isReceiptView && !receipt.hasUnresolvedFinancialEvidence ? (
            <>
              <OutcomeSummary
                receipt={receipt}
                backup={safeBackup}
                sync={sync}
                onViewReceipt={() => requestPresentationChange('receipt')}
                onPrint={printReceipt}
                printMessage={printMessage}
                printPreparationPending={printPreparationPending}
                onRestorePrint={restorePrintView}
                onRecoverBackup={onRecoverBackup}
                onSync={onSync}
              />
              <div className="cash-close-receipt-print-only"><ReceiptDocument receipt={receipt} /></div>
            </>
          ) : receiptPanel}
        </div>
      </section>
    </div>
  ), document.body);
};

export default CashCloseReceiptDialog;
