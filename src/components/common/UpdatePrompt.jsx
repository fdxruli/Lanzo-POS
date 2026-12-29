import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  activateAdminServiceWorkerUpdate,
  getAdminServiceWorkerState,
  reloadAdminWebUpdate,
  subscribeAdminServiceWorker,
} from '../../pwa/adminServiceWorker';
import { requestAdminServiceWorkerUpdateCheck } from '../../pwa/adminServiceWorkerUpdateMonitor';
import './UpdatePrompt.css';

const UpdatePrompt = ({ isSuppressed = false } = {}) => {
  const [waitingUnverified, setWaitingUnverified] = useState(false);
  const [identityCheck, setIdentityCheck] = useState(null);
  const showUpdateModal = useAppStore((state) => state.showUpdateModal);
  const updateError = useAppStore((state) => state.updateError);
  const isUpdating = useAppStore((state) => state.isUpdating);
  const updateId = useAppStore((state) => state.updateId);
  const setUpdateAvailable = useAppStore((state) => state.setUpdateAvailable);
  const setTriggerUpdate = useAppStore((state) => state.setTriggerUpdate);
  const closeUpdateModal = useAppStore((state) => state.closeUpdateModal);
  const runUpdate = useAppStore((state) => state.runUpdate);

  useEffect(() => {
    setTriggerUpdate((expectedBuildId) => {
      const state = getAdminServiceWorkerState();
      return state.waiting || state.reloadDeferred
        ? activateAdminServiceWorkerUpdate(expectedBuildId)
        : reloadAdminWebUpdate(expectedBuildId);
    });

    return () => {
      setTriggerUpdate(null);
    };
  }, [setTriggerUpdate]);

  useEffect(() => {
    const applyWorkerState = (workerState) => {
      const deferredAuthorized = workerState.reloadDeferred && Boolean(workerState.updateId);
      const needsIdentityCheck = !deferredAuthorized && ((workerState.waiting && !workerState.waitingId)
        || (workerState.reloadDeferred && !workerState.updateId));
      const waitingAuthorized = workerState.waiting && Boolean(workerState.waitingId);
      const documentOnlyAuthorized = !workerState.waiting && !workerState.reloadDeferred
        && Boolean(workerState.updateId) && !navigator.serviceWorker?.controller;
      if (needsIdentityCheck) {
        setWaitingUnverified(true);
        setUpdateAvailable(false);
      } else if (waitingAuthorized || deferredAuthorized || documentOnlyAuthorized) {
        setWaitingUnverified(false);
        setIdentityCheck(null);
        setUpdateAvailable(true, deferredAuthorized ? workerState.updateId : workerState.waitingId || workerState.updateId);
      } else if (workerState.registered || workerState.updateId) {
        setWaitingUnverified(false);
        setUpdateAvailable(false);
      }

      if (workerState.error) console.error('No se pudo inicializar la actualización PWA.');
    };

    applyWorkerState(getAdminServiceWorkerState());
    return subscribeAdminServiceWorker(applyWorkerState);
  }, [setUpdateAvailable]);

  if (isSuppressed) return null;

  if (waitingUnverified) {
    const resultMessage = identityCheck?.status === 'checking'
      ? 'Comprobando qué versión está en espera…'
      : identityCheck?.status === 'offline'
        ? 'No hay conexión para identificar la versión. No se activó; vuelve a comprobar cuando recuperes internet.'
        : identityCheck?.status === 'error'
          ? 'No pudimos identificar la versión en espera. No se activó; puedes reintentar más tarde.'
          : identityCheck
            ? 'La comprobación terminó, pero la versión sigue sin identificarse. No se activó; vuelve a comprobar más tarde o consulta a soporte.'
            : 'Hay una versión del Service Worker en espera, pero no pudimos identificarla. No se activó. Comprueba su versión antes de actualizar.';
    return (
      <section className="ui-card ui-card--compact update-prompt" aria-label="Comprobación de actualización" aria-live="polite">
        <p className="update-prompt__message">{resultMessage}</p>
        <button type="button" className="ui-button ui-button--secondary ui-button--block update-prompt__action"
          disabled={identityCheck?.status === 'checking'}
          onClick={async () => {
            setIdentityCheck({ status: 'checking' });
            const result = await requestAdminServiceWorkerUpdateCheck({ force: true });
            setIdentityCheck(result);
          }}>
          <RefreshCw size={16} aria-hidden="true" /> {identityCheck?.status === 'checking' ? 'Comprobando…' : 'Comprobar versión'}
        </button>
      </section>
    );
  }

  if (!showUpdateModal) return null;

  return (
    <section className="ui-card ui-card--compact update-prompt" aria-label="Actualización de LANZO POS" aria-live="polite">
      <div className="update-prompt__header">
        <h4 className="update-prompt__title">
          Nueva actualización disponible
        </h4>
        <button
          type="button"
          className="ui-icon-button ui-icon-button--sm ui-button--ghost update-prompt__close"
          onClick={closeUpdateModal}
          aria-label="Posponer actualización"
        >
          <X size={18} />
        </button>
      </div>
      <p className="update-prompt__message">
        {updateError || 'Puedes seguir trabajando y actualizar cuando termines tu operación. La actualización seguirá disponible en el menú.'}
      </p>

      <button
        type="button"
        className="ui-button ui-button--primary ui-button--block update-prompt__action"
        onClick={runUpdate}
        disabled={isUpdating || !updateId}
      >
        <RefreshCw size={16} />
        {isUpdating ? 'Actualizando...' : 'Actualizar ahora'}
      </button>
      <button type="button" className="ui-button ui-button--ghost" onClick={closeUpdateModal}>Más tarde</button>
    </section>
  );
};

export default UpdatePrompt;
