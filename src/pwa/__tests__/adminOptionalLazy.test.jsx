// @vitest-environment jsdom
import { grantTestActor } from '../../services/auth/__tests__/actorAccessTestHarness';
import React, { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import CommercialAIAgentsRoute from '../../components/ai/CommercialAIAgentsRoute';
import {
  closeGlobalShellTools,
  consumeGlobalShellToolRequest,
  createGlobalShellToolContext,
  getGlobalShellToolsSnapshot,
  GLOBAL_SHELL_TOOLS,
  requestGlobalShellTool,
  setGlobalShellAssistantAvailability,
  subscribeGlobalShellTools
} from '../../components/common/globalShellTools';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  recover: vi.fn(),
  warn: vi.fn(),
  app: null,
  actorSnapshot: null,
}));

vi.mock('../adminLazyRouteRecovery', () => ({
  prepareAdminLazyRoute: mocks.prepare,
  recoverAdminLazyRoute: mocks.recover,
}));

vi.mock('../../services/Logger', () => ({
  default: { warn: mocks.warn },
}));

vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(mocks.app),
}));

vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({
  useActorRuntimeSnapshot: () => mocks.actorSnapshot,
}));

import { createOptionalAdminLazy } from '../adminOptionalLazy';

const makeBotModule = () => ({
  default: () => <div data-testid="assistant">AssistantBot</div>,
});

class GlobalErrorBoundary extends React.Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return <div data-testid="global-error">{this.state.error.message}</div>;
    }

    return this.props.children;
  }
}

function TestLayout({ AssistantBot, showAssistantBot = true }) {
  return (
    <div data-testid="layout-shell">
      <Outlet />
      {showAssistantBot && (
        <Suspense fallback={null}>
          <AssistantBot />
        </Suspense>
      )}
    </div>
  );
}

function RequestAwareAssistant() {
  const shellTools = React.useSyncExternalStore(
    subscribeGlobalShellTools,
    getGlobalShellToolsSnapshot,
    getGlobalShellToolsSnapshot
  );
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    const request = shellTools.request;
    if (request?.tool !== GLOBAL_SHELL_TOOLS.assistant) return;
    setOpen(true);
    consumeGlobalShellToolRequest(request.id, GLOBAL_SHELL_TOOLS.assistant);
  }, [shellTools.request]);
  return open ? <section role="region" aria-label="Lanzó Bot">AssistantBot</section> : null;
}

function renderLayout({
  importer,
  online = true,
  showAssistantBot = true,
  onAvailabilityChange,
  route = <main data-testid="main-route">POS route</main>,
  initialPath = '/',
}) {
  vi.stubGlobal('navigator', { onLine: online });
  const AssistantBot = createOptionalAdminLazy(importer, {
    surfaceName: 'AssistantBot',
    onAvailabilityChange
  });

  return render(
    <GlobalErrorBoundary>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route
            element={(
              <TestLayout
                AssistantBot={AssistantBot}
                showAssistantBot={showAssistantBot}
              />
            )}
          >
            <Route path="*" element={route} />
          </Route>
        </Routes>
      </MemoryRouter>
    </GlobalErrorBoundary>
  );
}

describe('optional admin lazy surfaces', () => {
  beforeEach(() => {
    closeGlobalShellTools();
    setGlobalShellAssistantAvailability('available');
    mocks.prepare.mockReset().mockResolvedValue(undefined);
    mocks.recover.mockReset().mockResolvedValue({ status: 'preserved' });
    mocks.warn.mockReset();
    mocks.app = {
      licenseDetails: { valid: true, plan_code: 'free', features: { ai_agents: false } },
      companyProfile: { name: 'Local test business' },
    };
    mocks.app.currentDeviceRole = 'admin';
    mocks.app.currentAdminUser = { id: 'admin-local-test' };
    mocks.actorSnapshot = grantTestActor({ actorType: 'admin', actorId: 'admin-local-test' });
  });

  afterEach(() => {
    cleanup();
    closeGlobalShellTools();
    setGlobalShellAssistantAvailability('available');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('OFFLINE-LAZY-01 loads AssistantBot normally when online', async () => {
    renderLayout({ importer: vi.fn().mockResolvedValue(makeBotModule()) });

    expect(await screen.findByTestId('assistant')).toBeInTheDocument();
    expect(screen.getByTestId('main-route')).toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
  });

  it('retains one opening request while the optional module is suspended, then consumes it after resolution', async () => {
    let resolveImport;
    const importer = vi.fn(() => new Promise((resolve) => { resolveImport = resolve; }));
    const actor = mocks.actorSnapshot;
    const context = createGlobalShellToolContext(actor, '/', '');

    renderLayout({
      importer,
      onAvailabilityChange: setGlobalShellAssistantAvailability
    });
    expect(await screen.findByTestId('main-route')).toBeInTheDocument();
    await waitFor(() => expect(importer).toHaveBeenCalledOnce());
    expect(getGlobalShellToolsSnapshot().assistantAvailability).toBe('loading');

    act(() => requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context));
    expect(getGlobalShellToolsSnapshot().request).toMatchObject({
      tool: GLOBAL_SHELL_TOOLS.assistant,
      ...context
    });

    await act(async () => resolveImport({ default: RequestAwareAssistant }));

    expect(await screen.findByRole('region', { name: 'Lanzó Bot' })).toBeVisible();
    expect(getGlobalShellToolsSnapshot().request).toBeNull();
    expect(getGlobalShellToolsSnapshot().assistantAvailability).toBe('available');
  });

  it('reports an unavailable optional module and clears the pending request without reloading the app', async () => {
    const context = createGlobalShellToolContext(mocks.actorSnapshot, '/', '');
    const availability = vi.fn(setGlobalShellAssistantAvailability);
    act(() => requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context));

    renderLayout({
      importer: vi.fn().mockRejectedValue(new Error('Unable to preload CSS for /assets/AssistantBot-test.css')),
      online: false,
      onAvailabilityChange: availability
    });

    await waitFor(() => expect(getGlobalShellToolsSnapshot().assistantAvailability).toBe('unavailable'));
    expect(getGlobalShellToolsSnapshot().request).toBeNull();
    expect(getGlobalShellToolsSnapshot().feedback).toMatchObject({
      kind: 'unavailable',
      ...context
    });
    expect(availability).toHaveBeenCalledWith('loading');
    expect(availability).toHaveBeenCalledWith('unavailable');
    expect(screen.getByTestId('main-route')).toBeInTheDocument();
  });

  it('OFFLINE-LAZY-02 skips a missing AssistantBot CSS asset offline and keeps the route mounted', async () => {
    const error = new Error('Unable to preload CSS for /assets/AssistantBot-test.css');
    const importer = vi.fn().mockRejectedValue(error);
    const licenseDetails = mocks.app.licenseDetails;
    const actorSnapshot = mocks.actorSnapshot;

    renderLayout({ importer, online: false });

    expect(await screen.findByTestId('main-route')).toBeInTheDocument();
    await waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      '[AssistantBot] No disponible temporalmente sin conexión; Lanzo continúa en modo Local.'
    );
    expect(mocks.app.licenseDetails).toBe(licenseDetails);
    expect(mocks.actorSnapshot).toBe(actorSnapshot);
  });

  it('OFFLINE-LAZY-03 omits a module that failed to fetch while offline', async () => {
    renderLayout({
      importer: vi.fn().mockRejectedValue(
        new TypeError('Failed to fetch dynamically imported module: /assets/AssistantBot.js')
      ),
      online: false,
    });

    expect(await screen.findByTestId('main-route')).toBeInTheDocument();
    await waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('OFFLINE-LAZY-04 omits a ChunkLoadError while offline', async () => {
    renderLayout({
      importer: vi.fn().mockRejectedValue(
        Object.assign(new Error('Loading chunk AssistantBot failed'), { name: 'ChunkLoadError' })
      ),
      online: false,
    });

    expect(await screen.findByTestId('main-route')).toBeInTheDocument();
    await waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('OFFLINE-LAZY-05 keeps an optional asset failure out of the app-wide boundary', async () => {
    const error = new TypeError('Failed to fetch dynamically imported module: /assets/AssistantBot-old.js');
    mocks.recover.mockResolvedValue({ status: 'preserved' });

    renderLayout({ importer: vi.fn().mockRejectedValue(error), online: true });

    expect(await screen.findByTestId('main-route')).toBeInTheDocument();
    await waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(mocks.recover).toHaveBeenCalledWith({ error });
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
  });

  it('OFFLINE-LAZY-06 lets an unrelated offline programming error reach the global boundary', async () => {
    const error = new TypeError('unexpected code bug');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    renderLayout({ importer: vi.fn().mockRejectedValue(error), online: false });

    expect(await screen.findByTestId('global-error')).toHaveTextContent(error.message);
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('OFFLINE-LAZY-07 does not import an optional surface when it is disabled', async () => {
    const importer = vi.fn().mockResolvedValue(makeBotModule());

    renderLayout({ importer, showAssistantBot: false });

    expect(screen.getByTestId('main-route')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
    expect(importer).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('OFFLINE-LAZY-09 keeps the Free Agentes IA showcase visible when AssistantBot fails offline', async () => {
    renderLayout({
      importer: vi.fn().mockRejectedValue(
        new Error('Unable to preload CSS for /assets/AssistantBot-test.css')
      ),
      online: false,
      route: <CommercialAIAgentsRoute />,
      initialPath: '/agentes-ia',
    });

    expect(await screen.findByRole('heading', { name: 'Agentes IA de Lanzo' })).toBeInTheDocument();
    expect(screen.getByText('Disponible con Lanzo Nube')).toBeInTheDocument();
    expect(screen.getByTestId('layout-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('OFFLINE-LAZY-10 does not change local identity or route state after an offline asset failure', async () => {
    const appSnapshot = { ...mocks.app };
    const licenseSnapshot = mocks.app.licenseDetails;
    const companySnapshot = mocks.app.companyProfile;
    const actorSnapshot = mocks.actorSnapshot;

    renderLayout({
      importer: vi.fn().mockRejectedValue(
        new Error('Unable to preload CSS for /assets/AssistantBot-test.css')
      ),
      online: false,
    });

    await waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(screen.getByTestId('main-route')).toBeInTheDocument();
    expect(screen.queryByTestId('global-error')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.app).toEqual(appSnapshot);
    expect(mocks.app.licenseDetails).toBe(licenseSnapshot);
    expect(mocks.app.companyProfile).toBe(companySnapshot);
    expect(mocks.actorSnapshot).toBe(actorSnapshot);
  });
});
