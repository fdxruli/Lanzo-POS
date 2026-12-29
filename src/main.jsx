import React from 'react';
import ReactDOM from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import AdminStartupRecoveryScreen from './components/common/AdminStartupRecoveryScreen';
import SingleInstanceGate from './components/common/SingleInstanceGate';
import { isPublicStorePath } from './router/isPublicStorePath';
import { preparePublicStoreDocument } from './router/preparePublicStoreDocument';
import { installAdminPwaDocument } from './pwa/adminPwaDocument';
import { startAdminInstallPromptCapture } from './pwa/adminInstallPrompt';
import { startAdminServiceWorker } from './pwa/adminServiceWorker';
import { startAdminServiceWorkerUpdateMonitor } from './pwa/adminServiceWorkerUpdateMonitor';
import {
  isRecoverableAdminStartupError,
  recoverAdminStartup,
} from './pwa/adminStartupRecovery';
import { updateExistingAdminWorkerOnPublicRoute } from './pwa/publicRouteWorkerUpdate';
import { createRecoveryContextGuard } from './services/diagnostics/recoveryContext';
import './index.css';
import './styles/design-tokens.css';
import './styles/buttons.css';
import './styles/ui-modal.css';
import './styles/ui-card.css';
import './styles/ui-alert.css';
import './styles/ui-badge.css';
import './styles/ui-shell.css';
import './styles/ui-tabs.css';

const rootElement = document.getElementById('root');
let startupRecoveryRoot = null;

async function renderPublicStore() {
  const { publicStoreRoutes } = await import('./router/publicStoreRoutes');
  const router = createBrowserRouter(publicStoreRoutes);
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <RouterProvider router={router} />
    </React.StrictMode>
  );
}

function renderStartupRecoveryScreen({ mode, onRetry, result }) {
  if (!startupRecoveryRoot) startupRecoveryRoot = ReactDOM.createRoot(rootElement);
  startupRecoveryRoot.render(
    <React.StrictMode>
      <AdminStartupRecoveryScreen mode={mode} onRetry={onRetry} result={result} />
    </React.StrictMode>
  );
}

async function renderPosApplication() {
  // databaseRuntime debe cargarse primero para registrar v24/v30 y parchear
  // db.open() antes de cualquier import del App o de stores de negocio.
  const [
    databaseRuntime,
    { default: PosApplicationBootstrap }
  ] = await Promise.all([
    import('./services/db/databaseRuntime'),
    import('./components/common/PosApplicationBootstrap')
  ]);

  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <SingleInstanceGate>
        <PosApplicationBootstrap databaseRuntime={databaseRuntime} />
      </SingleInstanceGate>
    </React.StrictMode>
  );
}

async function handlePosStartupFailure(error) {
  console.error('No se pudo iniciar Lanzo POS.', error);
  const isContextCurrent = createRecoveryContextGuard();
  const recoverableVersionError = isRecoverableAdminStartupError(error);

  const retryRecovery = async () => {
    renderStartupRecoveryScreen({ mode: 'recovering' });
    try {
      const recovery = await recoverAdminStartup({ error, force: true, isContextCurrent });
      if (recovery?.status === 'reloading') return;
      renderStartupRecoveryScreen({ mode: 'updateError', result: recovery?.status, onRetry: retryRecovery });
    } catch (recoveryError) {
      console.error('No se pudo recuperar la versión instalada de Lanzo POS.', recoveryError);
      renderStartupRecoveryScreen({ mode: 'updateError', onRetry: retryRecovery });
    }
  };

  if (!recoverableVersionError) {
    renderStartupRecoveryScreen({ mode: 'startupError', onRetry: retryRecovery });
    return;
  }

  renderStartupRecoveryScreen({ mode: 'recovering' });
  try {
    const recovery = await recoverAdminStartup({ error, isContextCurrent });
    if (recovery?.status === 'reloading') return;
    return renderStartupRecoveryScreen({ mode: 'updateError', result: recovery?.status, onRetry: retryRecovery });
  } catch (recoveryError) {
    console.error('Falló la recuperación automática de Lanzo POS.', recoveryError);
  }

  renderStartupRecoveryScreen({ mode: 'updateError', onRetry: retryRecovery });
}

if (isPublicStorePath(window.location.pathname)) {
  preparePublicStoreDocument();
  updateExistingAdminWorkerOnPublicRoute();
  renderPublicStore().catch((error) => {
    console.error('No se pudo cargar la tienda pública.', error);
    rootElement.textContent = '';
    const message = document.createElement('main');
    message.setAttribute('role', 'alert');
    message.textContent = 'No se pudo cargar la tienda. Verifica tu conexión e inténtalo de nuevo.';
    rootElement.append(message);
  });
} else {
  if (!import.meta.env.DEV) {
    installAdminPwaDocument();
  }
  window.lanzoBoot?.('entry');
  startAdminInstallPromptCapture();
  if (!import.meta.env.DEV) {
    startAdminServiceWorker().then(() => startAdminServiceWorkerUpdateMonitor());
  }
  renderPosApplication().catch(handlePosStartupFailure);
}
