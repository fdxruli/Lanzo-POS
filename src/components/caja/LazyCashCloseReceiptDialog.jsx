import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

const loadCashCloseReceiptModule = () => import('./CashCloseReceiptDialog');

const checkForCurrentAppVersion = async () => {
  const { requestAdminServiceWorkerUpdateCheck } = await import('../../pwa/adminServiceWorkerUpdateMonitor');
  return requestAdminServiceWorkerUpdateCheck({ force: true });
};

const getFailureKind = (error) => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  const message = `${error?.name || ''} ${error?.message || ''}`.toLowerCase();
  if (/chunkloaderror|loading chunk|dynamically imported module|module script|failed to fetch|\b404\b|not found|mime type/.test(message)) {
    return 'chunk';
  }
  return 'module';
};

const getConfirmedLabel = (receiptInput, receipt = null) => {
  if (receipt?.operationStatusLabel) return receipt.operationStatusLabel;
  if (receiptInput?.operationConfirmed) return 'Corte confirmado';
  if (receiptInput?.source === 'history_cloud') return 'Corte confirmado en Cloud';
  if (receiptInput?.source === 'history_local') return 'Copia histórica local';
  return 'Comprobante no disponible';
};

const backupStatusLabels = Object.freeze({
  pending: 'Pendiente',
  confirmed: 'Confirmado',
  partial: 'Parcial',
  failed: 'Fallido',
  unavailable: 'No disponible',
  not_configured: 'No configurado',
  pending_verification: 'Pendiente de verificación'
});

const ReceiptUnavailable = ({
  receipt = null,
  receiptInput,
  backup,
  sync,
  error,
  onClose,
  onRecoverBackup,
  onSync,
  onRetry,
  onCheckVersion,
  isCheckingVersion,
  versionMessage,
  presentationMode: controlledPresentationMode = null,
  onPresentationChange = null
}) => {
  const [localPresentationMode, setLocalPresentationMode] = useState('receipt');
  const presentationMode = controlledPresentationMode || localPresentationMode;
  const isOpen = presentationMode !== 'minimized';
  const requestPresentationChange = (nextMode) => {
    if (controlledPresentationMode) onPresentationChange?.(nextMode);
    else setLocalPresentationMode(nextMode);
  };
  const requiresAction = Boolean(backup?.requiresAction || sync?.status === 'pending');
  const failureKind = getFailureKind(error);
  const confirmedLabel = getConfirmedLabel(receiptInput, receipt);
  const unresolvedResultMessage = receipt?.hasUnresolvedFinancialEvidence
    ? 'La evidencia del cierre sigue en revisión y no confirma el resultado financiero.'
    : 'El resultado financiero permanece sin cambios.';
  const sessionId = receiptInput?.session?.id
    ?? receiptInput?.session?.cash_session_id
    ?? receiptInput?.confirmedSessionId
    ?? null;
  if (!isOpen) {
    return requiresAction || controlledPresentationMode ? (
      <aside className="cash-close-outcome-notice" role="status" aria-live="polite">
        <div><strong>{confirmedLabel}</strong><span>{sync?.message || backup?.message || 'El resultado financiero sigue disponible para consulta.'}</span></div>
        <button type="button" className="ui-button ui-button--secondary" onClick={() => requestPresentationChange('result')}>Ver resultado</button>
      </aside>
    ) : null;
  }

  return (
    <div className="ui-error-state" role="alert">
      <strong>{confirmedLabel}</strong>
      {sessionId && <p>Sesión: {String(sessionId)}</p>}
      <p>{failureKind === 'offline'
        ? 'No hay conexión para cargar el comprobante. El resultado financiero permanece sin cambios; vuelve a intentarlo cuando haya conexión.'
        : failureKind === 'chunk'
          ? `No se pudo descargar el módulo del comprobante. Puede ser un problema temporal o una versión anterior; ${unresolvedResultMessage} Puedes volver a intentar la carga.`
          : `El módulo del comprobante encontró un error al iniciar. ${unresolvedResultMessage} Puedes volver a intentar la carga.`}</p>
      {backup && (
        <div aria-label="Estado del respaldo">
          <p>Copia local: {backupStatusLabels[backup.local?.status] || 'No disponible'}</p>
          <p>Google Drive: {backupStatusLabels[backup.drive?.status] || 'No disponible'}</p>
          {backup.message && <p>{backup.message}</p>}
        </div>
      )}
      {sync?.status && <p>Sincronización: {sync.label || 'Estado pendiente'} · {sync.message}</p>}
      {backup?.requiresAction && backup.canRecover && onRecoverBackup && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onRecoverBackup}>
          {backup.recoveryLabel || 'Revisar respaldos'}
        </button>
      )}
      {sync?.status === 'pending' && onSync && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onSync}>Actualizar estado de Caja</button>
      )}
      <button type="button" className="ui-button ui-button--primary" onClick={onRetry}>
        Reintentar cargar comprobante
      </button>
      {failureKind === 'chunk' && (
        <button type="button" className="ui-button ui-button--secondary" onClick={onCheckVersion} disabled={isCheckingVersion}>
          {isCheckingVersion ? 'Buscando versión vigente…' : 'Buscar versión vigente'}
        </button>
      )}
      {versionMessage && <p role="status" aria-live="polite">{versionMessage}</p>}
      {onClose && (
        <button
          type="button"
          className="ui-button ui-button--ghost"
          onClick={() => {
            requestPresentationChange('minimized');
            onClose({ keepVisible: requiresAction });
          }}
        >
          Cerrar
        </button>
      )}
    </div>
  );
};

class ReceiptLoadErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) return this.props.renderError(this.state.error);
    return this.props.children;
  }
}

const LazyCashCloseReceiptDialog = ({
  loadReceiptModule = loadCashCloseReceiptModule,
  checkCurrentAppVersion = checkForCurrentAppVersion,
  presentationMode = null,
  onPresentationChange = null,
  initiallyOpen = true,
  backup = null,
  ...dialogProps
}) => {
  const [attempt, setAttempt] = useState(0);
  const [versionMessage, setVersionMessage] = useState('');
  const [isCheckingVersion, setIsCheckingVersion] = useState(false);
  const versionCheckSequenceRef = useRef(0);
  const ReceiptDialog = useMemo(() => lazy(() => loadReceiptModule(attempt)), [attempt, loadReceiptModule]);

  useEffect(() => () => {
    versionCheckSequenceRef.current += 1;
  }, []);

  const retryLoad = () => {
    versionCheckSequenceRef.current += 1;
    setIsCheckingVersion(false);
    setVersionMessage('');
    setAttempt((current) => current + 1);
  };

  const checkVersion = async () => {
    const checkId = ++versionCheckSequenceRef.current;
    setIsCheckingVersion(true);
    setVersionMessage('');
    try {
      const result = await checkCurrentAppVersion();
      if (versionCheckSequenceRef.current !== checkId) return;
      if (result?.status === 'available' || result?.status === 'pending') {
        setVersionMessage('Hay una versión vigente disponible. Puedes aplicarla desde el aviso de actualización; las operaciones protegidas conservarán sus bloqueos.');
      } else if (result?.status === 'current') {
        setVersionMessage('No se encontró una versión nueva. Revisa la conexión e intenta cargar el comprobante otra vez.');
      } else if (result?.status === 'offline') {
        setVersionMessage('Conéctate a Internet para buscar una versión vigente.');
      } else {
        setVersionMessage(dialogProps.receipt?.hasUnresolvedFinancialEvidence
          ? 'No se pudo comprobar la versión. La evidencia del cierre sigue en revisión; puedes reintentar la carga.'
          : 'No se pudo comprobar la versión. El cierre sigue confirmado; puedes reintentar la carga.');
      }
    } catch {
      if (versionCheckSequenceRef.current === checkId) {
        setVersionMessage(dialogProps.receipt?.hasUnresolvedFinancialEvidence
          ? 'No se pudo comprobar la versión. La evidencia del cierre sigue en revisión; puedes reintentar la carga.'
          : 'No se pudo comprobar la versión. El cierre sigue confirmado; puedes reintentar la carga.');
      }
    } finally {
      if (versionCheckSequenceRef.current === checkId) setIsCheckingVersion(false);
    }
  };

  return (
    <ReceiptLoadErrorBoundary
      key={attempt}
      renderError={(error) => (
        <ReceiptUnavailable
          {...dialogProps}
          backup={backup}
          presentationMode={presentationMode}
          onPresentationChange={onPresentationChange}
          error={error}
          onRetry={retryLoad}
          onCheckVersion={checkVersion}
          isCheckingVersion={isCheckingVersion}
          versionMessage={versionMessage}
        />
      )}
    >
      <Suspense fallback={<div className="ui-loading-state" role="status">Cargando comprobante…</div>}>
        <ReceiptDialog
          {...dialogProps}
          backup={backup}
          initiallyOpen={initiallyOpen}
          presentationMode={presentationMode}
          onPresentationChange={onPresentationChange}
        />
      </Suspense>
    </ReceiptLoadErrorBoundary>
  );
};

export default LazyCashCloseReceiptDialog;
