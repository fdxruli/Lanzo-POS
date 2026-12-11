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
import {
  consumeGlobalShellToolRequest,
  createGlobalShellToolContext,
  focusGlobalShellLauncher,
  focusGlobalShellSurface,
  getGlobalShellToolsSnapshot,
  GLOBAL_SHELL_TOOLS,
  subscribeGlobalShellTools
} from './globalShellTools';

const formatTrace = () => JSON.stringify(readTenantRuntimeTrace(), null, 2);
const focusRefOnNextFrame = (ref) => focusGlobalShellSurface(() => ref.current);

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
  const shellToolContext = createGlobalShellToolContext(actor, '', '');
  const shellTools = useSyncExternalStore(
    subscribeGlobalShellTools,
    getGlobalShellToolsSnapshot,
    getGlobalShellToolsSnapshot
  );
  const closeRevision = useRef(shellTools.closeRevision);
  const active = useSyncExternalStore(
    subscribeTenantRuntimeTrace, isTenantRuntimeTraceActive, () => false
  );
  const canStartCapture = canStartTenantRuntimeTrace(actor);

  useEffect(() => {
    if (closeRevision.current !== shellTools.closeRevision) {
      closeRevision.current = shellTools.closeRevision;
      setOpen(false);
    }

    const request = shellTools.request;
    if (!request) return;
    if (request.actorScopeKey !== shellToolContext.actorScopeKey) {
      return;
    }

    if (request.tool === GLOBAL_SHELL_TOOLS.diagnostics) {
      if (open) focusRefOnNextFrame(summaryRef);
      else setOpen(true);
      consumeGlobalShellToolRequest(request.id, GLOBAL_SHELL_TOOLS.diagnostics);
    } else if (request.tool === GLOBAL_SHELL_TOOLS.assistant) {
      setOpen(false);
    }
  }, [shellTools.request, shellTools.closeRevision, shellToolContext.actorScopeKey, open]);

  useEffect(() => {
    if (open) focusRefOnNextFrame(summaryRef);
  }, [open]);

  const start = () => {
    if (canStartTenantRuntimeTrace(actorRuntimeController.getState())) startTenantRuntimeTrace();
  };

  const stopCapture = () => {
    stopTenantRuntimeTrace();
    focusRefOnNextFrame(summaryRef);
  };

  const close = () => {
    setOpen(false);
    focusGlobalShellLauncher(GLOBAL_SHELL_TOOLS.diagnostics);
  };

  const handlePanelKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  if (!active && !canStartCapture) return null;

  return (
    <details
      id="tenant-runtime-trace-panel"
      className={`tenant-runtime-trace${active ? ' is-active' : ''}`}
      open={open}
      onKeyDown={handlePanelKeyDown}
      onClick={(event) => {
        if (!summaryRef.current?.contains(event.target)) return;
        event.preventDefault();
        if (open) close();
        else setOpen(true);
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
