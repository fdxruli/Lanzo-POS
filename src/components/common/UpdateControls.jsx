import './UpdateControls.css';
import { useEffect, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  getAdminUpdateCheckState,
  requestAdminServiceWorkerUpdateCheck,
  subscribeAdminUpdateCheck,
} from '../../pwa/adminServiceWorkerUpdateMonitor';

const messages = {
  checking: 'Buscando actualizaciones…',
  current: 'El documento y el Service Worker instalado coinciden con la publicación.',
  available: 'Nueva actualización disponible.',
  waiting: 'Hay una versión en espera.',
  'waiting-unverified': 'Hay una versión en espera, pero no se pudo confirmar su identidad. No se activó. Vuelve a comprobarla.',
  installing: 'El navegador está instalando una versión. Espera y vuelve a comprobar.',
  unverified: 'No pudimos confirmar la identidad del controlador. La comprobación no autoriza una actualización. Puedes volver a intentarlo.',
  'controller-different': 'El controlador informa otra versión. Comprueba de nuevo antes de actualizar.',
  uncontrolled: 'El documento coincide, pero esta ventana no tiene un Service Worker controlador. Vuelve a comprobar cuando la instalación termine.',
  'activation-pending': 'La instalación está activada, pero todavía no controla esta ventana. Vuelve a comprobar en unos segundos.',
  offline: 'No hay conexión para comprobar.',
  error: 'No pudimos comprobar las actualizaciones.',
  pending: 'Actualización pendiente de completar.',
  throttled: 'La comprobación reciente sigue vigente. Usa Buscar actualizaciones para volver a consultar.',
};

function getCheckMessage(check) {
  if (check.status === 'available' && check.documentStatus === 'outdated'
    && check.workerStatus === 'current') {
    return 'La publicación es más nueva, pero el Service Worker actual sigue controlando esta ventana. Vuelve a comprobar cuando la instalación haya preparado la nueva versión.';
  }
  if (check.status === 'unverified') {
    return check.documentStatus === 'outdated'
      ? 'La publicación es más nueva que este documento y no pudimos identificar el controlador. Comprueba de nuevo antes de actualizar.'
      : 'El documento coincide con la publicación, pero no pudimos identificar el controlador. Puedes volver a comprobarlo.';
  }
  if (check.status === 'uncontrolled') {
    return check.documentStatus === 'outdated'
      ? 'Hay una publicación nueva y esta ventana aún no tiene un Service Worker controlador.'
      : messages.uncontrolled;
  }
  if (check.status === 'activation-pending') {
    return check.documentStatus === 'outdated'
      ? 'La publicación es más nueva, pero la activación del Service Worker sigue pendiente.'
      : messages['activation-pending'];
  }
  if (check.status === 'pending' && check.documentStatus === 'outdated') {
    return 'La actualización está pendiente de aplicarse y este documento aún no coincide con la publicación.';
  }
  if (check.status === 'waiting-unverified') {
    return check.documentStatus === 'outdated'
      ? 'La publicación cambió y hay una versión en espera cuya identidad no se pudo confirmar. No se activó.'
      : messages['waiting-unverified'];
  }
  if (check.status === 'waiting') return check.waitingBuildId
    ? messages.waiting : messages['waiting-unverified'];
  if (check.status === 'current' && check.documentStatus === 'outdated') {
    return 'El documento no coincide con la publicación. Comprueba de nuevo antes de actualizar.';
  }
  return messages[check.status] || 'No se pudo determinar el estado de la actualización.';
}

export default function UpdateControls({ showApply = false } = {}) {
  const check = useSyncExternalStore(subscribeAdminUpdateCheck, getAdminUpdateCheckState);
  const available = useAppStore(state => state.updateAvailable);
  const updating = useAppStore(state => state.isUpdating);
  const updateId = useAppStore(state => state.updateId);
  const error = useAppStore(state => state.updateError);
  const runUpdate = useAppStore(state => state.runUpdate);
  const setUpdateAvailable = useAppStore(state => state.setUpdateAvailable);
  const checking = check.status === 'checking';
  const hasVerifiedDeferred = Boolean(updateId) && check.controllerBuildId === updateId;
  useEffect(() => {
    if (['current', 'unverified', 'waiting-unverified', 'controller-different', 'uncontrolled', 'activation-pending', 'installing'].includes(check.status)) {
      setUpdateAvailable(false);
    }
  }, [check.status, setUpdateAvailable]);
  return (
    <div className="update-controls">
      <button type="button" className="ui-button ui-button--secondary"
        disabled={checking || updating}
        onClick={() => {
          useAppStore.setState({ updateError: null });
          requestAdminServiceWorkerUpdateCheck({ force: true });
        }}>
        <RefreshCw size={16} aria-hidden="true" /> Buscar actualizaciones
      </button>
      <p aria-live="polite">
        {error || (check.status === 'current' && check.workerStatus === 'unsupported'
          ? 'El documento coincide con la publicación. Este navegador no ofrece un Service Worker para verificar la instalación.'
          : check.status === 'pending' && check.workerStatus === 'different'
            ? 'El controlador informa otra versión. La recarga sigue pendiente de una comprobación segura.'
            : getCheckMessage(check))}
      </p>
      {showApply && available && (
        (check.status === 'available' && check.workerStatus === 'unsupported')
        || (check.status === 'uncontrolled' && check.documentStatus === 'outdated')
        || (check.status === 'waiting' && check.waitingBuildId && check.workerIdentityVerified)
        || (check.status === 'pending' && (hasVerifiedDeferred || check.workerIdentityVerified))
      ) && (
        <button type="button" className="ui-button ui-button--primary" disabled={updating} onClick={runUpdate}>
          {updating ? 'Completando actualización…' : 'Actualizar ahora'}
        </button>
      )}
      {check.publishedBuild && check.status !== 'checking' && (
        <small>Publicación consultada: {new Date(check.checkedAt).toLocaleString()}<br />
          Publicada en este sitio: {check.publishedBuild.version} · {check.publishedBuild.commit}
        </small>
      )}
      {check.documentVerified && (
        <small>
          La versión que se abrió mostró una interfaz. {check.installationVerified
            ? 'El controlador coincide con ese documento.'
            : 'La instalación todavía no está verificada por el controlador.'}
        </small>
      )}
    </div>
  );
}
