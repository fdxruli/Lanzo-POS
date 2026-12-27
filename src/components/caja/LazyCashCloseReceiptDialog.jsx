import { lazy, Suspense, useState } from 'react';

const ReceiptUnavailable = ({ receiptInput, backup, sync, onClose, onRecoverBackup, onSync }) => {
  const [isOpen, setIsOpen] = useState(true);
  const requiresAction = Boolean(backup?.requiresAction || sync?.status === 'pending');
  const confirmed = Boolean(receiptInput?.operationConfirmed || receiptInput?.source === 'history_cloud');
  if (!isOpen) {
    return requiresAction ? (
      <aside className="cash-close-outcome-notice" role="status" aria-live="polite">
        <div><strong>{confirmed ? 'Corte confirmado' : 'Comprobante no disponible'}</strong><span>{sync?.message || backup?.message || 'El comprobante requiere conexión.'}</span></div>
        <button type="button" className="ui-button ui-button--secondary" onClick={() => setIsOpen(true)}>Ver resultado</button>
      </aside>
    ) : null;
  }

  return (
    <div className="ui-error-state" role="alert">
      <strong>{confirmed ? 'Corte confirmado' : 'Comprobante no disponible'}</strong>
      <p>No se pudo cargar el comprobante. El resultado financiero permanece sin cambios; vuelve a intentarlo cuando haya conexión.</p>
      {backup?.requiresAction && <p>{backup.message}</p>}
      {sync?.status === 'pending' && <p>{sync.message}</p>}
      {backup?.requiresAction && backup.canRecover && onRecoverBackup && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onRecoverBackup}>{backup.recoveryLabel || 'Revisar respaldos'}</button>
      )}
      {sync?.status === 'pending' && onSync && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onSync}>Actualizar estado de Caja</button>
      )}
      {onClose && (
        <button
          type="button"
          className="ui-button ui-button--secondary"
          onClick={() => { setIsOpen(false); onClose({ keepVisible: requiresAction }); }}
        >
          Cerrar
        </button>
      )}
    </div>
  );
};

const ReceiptDialog = lazy(() => import('./CashCloseReceiptDialog').catch(() => ({
  default: ReceiptUnavailable
})));

const LazyCashCloseReceiptDialog = (props) => (
  <Suspense fallback={<div className="ui-loading-state" role="status">Cargando comprobante…</div>}>
    <ReceiptDialog {...props} />
  </Suspense>
);

export default LazyCashCloseReceiptDialog;
