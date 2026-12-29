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
  installing: 'El navegador está instalando una versión. Espera y vuelve a comprobar.',
  unverified: 'El documento coincide con la publicación, pero no pudimos identificar el controlador. Puedes volver a comprobarlo.',
  'controller-different': 'El controlador informa otra versión. Comprueba de nuevo antes de actualizar.',
  uncontrolled: 'El documento coincide, pero esta ventana no tiene un Service Worker controlador. Vuelve a comprobar cuando la instalación termine.',
  'activation-pending': 'La instalación está activada, pero todavía no controla esta ventana. Vuelve a comprobar en unos segundos.',
  offline: 'No hay conexión para comprobar.',
  error: 'No pudimos comprobar las actualizaciones.',
  pending: 'Actualización pendiente de completar.',
  throttled: 'La comprobación reciente sigue vigente. Usa Buscar actualizaciones para volver a consultar.',
};

export default function UpdateControls({ showApply = false } = {}) {
  const check = useSyncExternalStore(subscribeAdminUpdateCheck, getAdminUpdateCheckState);
  const available = useAppStore(state => state.updateAvailable);
  const updating = useAppStore(state => state.isUpdating);
  const error = useAppStore(state => state.updateError);
  const runUpdate = useAppStore(state => state.runUpdate);
  const setUpdateAvailable = useAppStore(state => state.setUpdateAvailable);
  const checking = check.status === 'checking';
  useEffect(() => {
    if (['current', 'unverified', 'controller-different', 'uncontrolled', 'activation-pending', 'installing'].includes(check.status)) {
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
          : check.status === 'waiting' && !check.workerIdentityVerified
            ? 'Hay una versión en espera, pero no pudimos identificarla. No se activó. Vuelve a comprobar su versión.'
            : check.status === 'waiting'
              ? 'Hay una versión identificada en espera. Puedes activarla cuando sea seguro.'
              : check.status === 'pending' && check.workerStatus === 'different'
                ? 'El controlador cambió a otra versión. La recarga sigue pendiente de una comprobación segura.'
                : messages[check.status])}
      </p>
      {showApply && available && (
        (check.status === 'available' && (check.workerStatus === 'current' || check.workerStatus === 'unsupported'))
        || (['waiting', 'pending'].includes(check.status) && check.workerIdentityVerified)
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
