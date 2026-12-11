import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Activity } from 'lucide-react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { canStartTenantRuntimeTrace } from '../../services/diagnostics/tenantRuntimeTraceAccess';
import {
  isTenantRuntimeTraceActive,
  readTenantRuntimeTrace,
  startTenantRuntimeTrace,
  stopTenantRuntimeTrace,
  subscribeTenantRuntimeTrace
} from '../../services/diagnostics/tenantRuntimeTrace';
import { copyTextToClipboard } from '../../services/support/supportContact';
import { GLOBAL_SHELL_TOOL_REQUEST, GLOBAL_SHELL_TOOLS } from './globalShellTools';

const formatTrace = () => JSON.stringify(readTenantRuntimeTrace(), null, 2);

function ActiveTraceControls({ onStop }) {
  const [consultation, setConsultation] = useState(0);
  const [copyStatus, setCopyStatus] = useState('');

  const copy = async () => {
    const copied = await copyTextToClipboard(formatTrace());
    setCopyStatus(copied ? 'Traza copiada.' : 'Selecciona el texto de la traza para copiarlo.');
    setConsultation((value) => value + 1);
  };

  return (
    <>
      <p>Captura activa. Copia la traza antes de recargar o detenerla.</p>
      <div className="app-boot-recovery__actions">
        <button type="button" className="ui-button" onClick={() => setConsultation((value) => value + 1)}>
          Consultar traza
        </button>
        <button type="button" className="ui-button" onClick={copy}>Copiar traza</button>
        <button type="button" className="ui-button" onClick={onStop}>Detener captura</button>
      </div>
      {consultation > 0 && (
        <textarea aria-label="Traza de conexión" readOnly rows={6} value={formatTrace()} />
      )}
      {copyStatus && <p role="status">{copyStatus}</p>}
    </>
  );
}

export default function TenantRuntimeTracePanel() {
  const actor = useActorRuntimeSnapshot();
  const [open, setOpen] = useState(false);
  const summaryRef = useRef(null);
  const launcherRef = useRef(null);
  const active = useSyncExternalStore(
    subscribeTenantRuntimeTrace, isTenantRuntimeTraceActive, () => false
  );
  const canStartCapture = canStartTenantRuntimeTrace(actor);

  useEffect(() => {
    const handleToolRequest = (event) => {
      if (event.detail?.tool === GLOBAL_SHELL_TOOLS.diagnostics) {
        launcherRef.current = event.detail.trigger || null;
        setOpen(true);
      } else if (event.detail?.tool === GLOBAL_SHELL_TOOLS.assistant) {
        setOpen(false);
      }
    };
    window.addEventListener(GLOBAL_SHELL_TOOL_REQUEST, handleToolRequest);
    return () => window.removeEventListener(GLOBAL_SHELL_TOOL_REQUEST, handleToolRequest);
  }, []);

  useEffect(() => {
    if (open) requestAnimationFrame(() => summaryRef.current?.focus());
  }, [open]);

  const start = () => {
    if (canStartTenantRuntimeTrace(actorRuntimeController.getState())) startTenantRuntimeTrace();
  };

  const restoreLauncherFocus = () => {
    requestAnimationFrame(() => {
      const launcher = launcherRef.current;
      const launcherIsAvailable = launcher?.isConnected
        && !launcher.disabled
        && !launcher.closest('[inert]')
        && !launcher.closest('[aria-hidden="true"]')
        && getComputedStyle(launcher).display !== 'none'
        && getComputedStyle(launcher).visibility !== 'hidden';
      if (launcherIsAvailable) {
        launcher.focus();
        return;
      }
      document.querySelector('.mobile-bottom-nav [aria-controls="mobile-main-menu"]')?.focus();
    });
  };

  const stopCapture = () => {
    stopTenantRuntimeTrace();
    restoreLauncherFocus();
  };

  useEffect(() => {
    if (!open) return undefined;
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      restoreLauncherFocus();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);

  if (!active && !canStartCapture) return null;

  return (
    <details
      className={`tenant-runtime-trace${active ? ' is-active' : ''}`}
      open={open}
      onClick={(event) => {
        if (!summaryRef.current?.contains(event.target)) return;
        event.preventDefault();
        setOpen((current) => !current);
      }}
    >
      <summary
        ref={summaryRef}
        aria-label={active ? 'Diagnóstico de conexión. Captura activa.' : 'Diagnóstico de conexión'}
        title={active ? 'Diagnóstico de conexión · Captura activa' : 'Diagnóstico de conexión'}
      >
        <Activity size={17} aria-hidden="true" />
        <span className="tenant-runtime-trace__summary-text">{active ? 'Capturando' : 'Diagnóstico'}</span>
      </summary>
      {active ? <ActiveTraceControls onStop={stopCapture} /> : (
        <>
          <p>La captura dura hasta 10 minutos.</p>
          <button type="button" className="ui-button" onClick={start}>Iniciar captura</button>
        </>
      )}
    </details>
  );
}
