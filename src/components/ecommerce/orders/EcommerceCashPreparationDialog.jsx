import { useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import CashOpeningForm from '../../caja/CashOpeningForm';
import '../../caja/modals/CajaModals.css';

const getFocusable = (dialog) => Array.from(dialog?.querySelectorAll(
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
) || []).filter((element) => element.getAttribute('aria-hidden') !== 'true');

export default function EcommerceCashPreparationDialog({
  stage = 'prompt',
  onStartOpening,
  onCancel,
  onConfirmOpening,
  openingBusy = false,
  suggestedAmount = '0',
  hasSuggestedAmount = false,
  referenceLabel,
  responsibleName = '',
  lockResponsible = false,
  readOnly = false,
  requirePhysicalCount = false
}) {
  const dialogRef = useRef(null);
  const cancelButtonRef = useRef(null);

  useLayoutEffect(() => {
    if (stage === 'prompt') cancelButtonRef.current?.focus();
    else getFocusable(dialogRef.current)[1]?.focus();
  }, [stage]);

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!openingBusy) onCancel?.();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = getFocusable(dialogRef.current);
    if (!focusable.length) {
      event.preventDefault();
      dialogRef.current?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="ecommerce-order-dialog-shell ecommerce-cash-preparation-shell">
      <button
        type="button"
        className="ecommerce-order-detail-backdrop"
        onClick={() => { if (!openingBusy) onCancel?.(); }}
        aria-label="Cerrar aviso de Caja"
        tabIndex={-1}
      />
      <section
        ref={dialogRef}
        className="ecommerce-order-dialog ecommerce-cash-preparation-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ecommerce-cash-preparation-title"
        aria-describedby={stage === 'prompt' ? 'ecommerce-cash-preparation-description' : undefined}
        onKeyDown={handleKeyDown}
        tabIndex={-1}
      >
        <header className="ecommerce-cash-preparation-dialog__header">
          <div>
            <h2 id="ecommerce-cash-preparation-title">
              {stage === 'prompt' ? 'Abre Caja para continuar' : 'Apertura de Caja'}
            </h2>
            {stage === 'prompt' && (
              <p id="ecommerce-cash-preparation-description">
                Necesitas una Caja abierta en esta terminal para pasar este pedido al Punto de Venta. El pedido seguirá en la bandeja si decides no abrirla ahora.
              </p>
            )}
          </div>
          <button
            type="button"
            className="ecommerce-cash-preparation-dialog__close"
            aria-label="Cerrar"
            onClick={() => { if (!openingBusy) onCancel?.(); }}
            disabled={openingBusy}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        {stage === 'prompt' ? (
          <div className="ecommerce-order-dialog__actions ecommerce-cash-preparation-dialog__actions">
            <button type="button" className="ui-button ui-button--primary" onClick={onStartOpening}>
              Abrir Caja
            </button>
            <button ref={cancelButtonRef} type="button" className="ui-button ui-button--secondary" onClick={onCancel}>
              Ahora no
            </button>
          </div>
        ) : (
          <CashOpeningForm
            suggestedAmount={suggestedAmount}
            hasSuggestedAmount={hasSuggestedAmount}
            referenceLabel={referenceLabel}
            onConfirm={onConfirmOpening}
            onCancel={onCancel}
            submitLabel="Abrir Caja y continuar"
            cancelLabel="Ahora no"
            origin="pos_checkout"
            responsibleName={responsibleName}
            lockResponsible={lockResponsible}
            readOnly={readOnly}
            requirePhysicalCount={requirePhysicalCount}
          />
        )}
      </section>
    </div>
  );
}
