// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import UpdateControls from './UpdateControls';
import { requestAdminServiceWorkerUpdateCheck, resetAdminServiceWorkerUpdateMonitorForTests } from '../../pwa/adminServiceWorkerUpdateMonitor';
import { getAdminServiceWorkerState, refreshAdminServiceWorkerBuild, resetAdminServiceWorkerForTests, startAdminServiceWorker } from '../../pwa/adminServiceWorker';
import { useAppStore } from '../../store/useAppStore';
import { APP_BUILD_ID } from '../../config/appVersion';
import { MessageChannel } from 'node:worker_threads';

describe('manual update control', () => {
  beforeEach(() => {
    useAppStore.setState({ updateAvailable: false, isUpdating: false, updateError: null });
  });
  afterEach(() => {
    cleanup(); resetAdminServiceWorkerUpdateMonitorForTests(); resetAdminServiceWorkerForTests(); vi.unstubAllGlobals();
  });
  it('is available without a pending update and shows real network success', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      app: 'lanzo-pos', buildId: APP_BUILD_ID, version: '4.0.0', commit: 'qa', builtAt: '2026-11-06T00:00:00Z',
    }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    render(<UpdateControls />);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Buscar actualizaciones' }));
    expect(screen.getByText('Buscando actualizaciones…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeDisabled();
    await waitFor(() => expect(screen.getByText(/El documento coincide con la publicación/)).toBeInTheDocument());
    expect(screen.queryByText(/instalación está actualizada/i)).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('shows a failure without claiming the app is current', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    render(<UpdateControls />);
    fireEvent.click(screen.getByRole('button', { name: 'Buscar actualizaciones' }));
    await waitFor(() => expect(screen.getByText('No pudimos comprobar las actualizaciones.')).toBeInTheDocument());
    expect(screen.queryByText('Tu aplicación está actualizada.')).not.toBeInTheDocument();
  });

  it('shows an unidentified controller, clears stale update actions, and leaves retry available', async () => {
    const serviceWorker = {
      controller: { state: 'activated' },
      getRegistration: vi.fn().mockResolvedValue({
        active: { state: 'activated' }, installing: null, waiting: null,
        update: vi.fn().mockResolvedValue(undefined),
      }),
    };
    const fetchTarget = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      app: 'lanzo-pos', buildId: APP_BUILD_ID, version: '4.0.0',
      commit: APP_BUILD_ID.split(':')[0], builtAt: '2026-12-29T05:00:00.000Z',
    }), { headers: { 'content-type': 'application/json' } }));
    await requestAdminServiceWorkerUpdateCheck({
      navigatorTarget: { serviceWorker, onLine: true }, fetchTarget,
      runningBuildId: APP_BUILD_ID, force: true,
    });

    useAppStore.setState({ updateAvailable: true, updateError: null });
    render(<UpdateControls showApply />);
    expect(await screen.findByText(/no pudimos identificar el controlador/i)).toBeInTheDocument();
    await waitFor(() => expect(useAppStore.getState().updateAvailable).toBe(false));
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Actualizar ahora' })).not.toBeInTheDocument();
  });

  it('shows an unidentified waiting worker as pending and withholds activation', async () => {
    const serviceWorker = { controller: null };
    const registration = {
      active: null, installing: null,
      waiting: { state: 'installed' },
      update: vi.fn().mockResolvedValue(undefined),
    };
    serviceWorker.getRegistration = vi.fn().mockResolvedValue(registration);
    const fetchTarget = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      app: 'lanzo-pos', buildId: APP_BUILD_ID, version: '4.0.0',
      commit: APP_BUILD_ID.split(':')[0], builtAt: '2026-12-29T05:00:00.000Z',
    }), { headers: { 'content-type': 'application/json' } }));
    await requestAdminServiceWorkerUpdateCheck({
      navigatorTarget: { serviceWorker, onLine: true }, fetchTarget,
      runningBuildId: APP_BUILD_ID, force: true,
    });
    useAppStore.setState({ updateAvailable: true, updateError: null });
    render(<UpdateControls showApply />);
    expect(await screen.findByText(/Hay una versión en espera, pero no se pudo confirmar su identidad/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Actualizar ahora' })).not.toBeInTheDocument();
  });

  it('does not say the document matches when the publication is newer and the controller is unknown', async () => {
    const newer = 'b'.repeat(40) + ':2026-12-29T06:00:00.000Z';
    const serviceWorker = {
      controller: { state: 'activated' },
      getRegistration: vi.fn().mockResolvedValue({
        active: { state: 'activated' }, installing: null, waiting: null,
        update: vi.fn().mockResolvedValue(undefined),
      }),
    };
    const fetchTarget = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      app: 'lanzo-pos', buildId: newer, version: '4.0.0',
      commit: newer.slice(0, 40), builtAt: newer.slice(41),
    }), { headers: { 'content-type': 'application/json' } }));
    await requestAdminServiceWorkerUpdateCheck({
      navigatorTarget: { serviceWorker, onLine: true }, fetchTarget,
      runningBuildId: APP_BUILD_ID, force: true,
    });
    render(<UpdateControls showApply />);
    const message = await screen.findByText(/publicación es más nueva.*no pudimos identificar el controlador/i);
    expect(message).toBeInTheDocument();
    expect(message).not.toHaveTextContent(/documento coincide con la publicación/i);
    expect(screen.queryByRole('button', { name: 'Actualizar ahora' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeEnabled();
  });

  it('does not offer reload while the old controller is still current and no waiting worker exists', async () => {
    const published = 'b'.repeat(40) + ':2026-12-29T06:00:00.000Z';
    const controller = {
      state: 'activated',
      postMessage: vi.fn((message, ports) => {
        if (message.type === 'ADMIN_BUILD_INFO') ports[0].postMessage({ buildId: APP_BUILD_ID });
      }),
    };
    const registration = new EventTarget();
    Object.assign(registration, { active: controller, installing: null, waiting: null, update: vi.fn().mockResolvedValue(undefined) });
    const serviceWorker = new EventTarget();
    Object.assign(serviceWorker, { controller, register: vi.fn().mockResolvedValue(registration) });
    const navigatorTarget = { serviceWorker, onLine: true };
    const windowTarget = {
      MessageChannel,
      setTimeout: window.setTimeout.bind(window),
      clearTimeout: window.clearTimeout.bind(window),
      location: { reload: vi.fn() },
    };
    await startAdminServiceWorker({ navigatorTarget, windowTarget });
    const result = await requestAdminServiceWorkerUpdateCheck({
      navigatorTarget,
      runningBuildId: APP_BUILD_ID,
      force: true,
      fetchTarget: async () => new Response(JSON.stringify({
        app: 'lanzo-pos', buildId: published, commit: published.slice(0, 40),
        version: '4.0.0', builtAt: published.slice(41),
      }), { headers: { 'content-type': 'application/json' } }),
    });
    expect(result).toMatchObject({ status: 'available', documentStatus: 'outdated', workerStatus: 'current' });

    useAppStore.setState({ updateAvailable: true, updateError: null });
    render(<UpdateControls showApply />);
    expect(screen.getByText(/Service Worker actual sigue controlando esta ventana/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Actualizar ahora' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeEnabled();
  });

  it('keeps deferred controller B actionable while waiting C is also present', async () => {
    const buildB = 'b'.repeat(40) + ':2026-12-29T06:00:00.000Z';
    const buildC = 'c'.repeat(40) + ':2026-12-29T07:00:00.000Z';
    const worker = (buildId, state = 'activated') => ({
      state,
      postMessage: vi.fn((message, ports) => {
        if (message.type === 'ADMIN_BUILD_INFO') ports[0].postMessage({ buildId });
      }),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    const controllerA = worker(APP_BUILD_ID);
    const controllerB = worker(buildB);
    const waitingC = worker(buildC, 'installed');
    const registration = new EventTarget();
    Object.assign(registration, { active: controllerA, installing: null, waiting: null, update: vi.fn().mockResolvedValue(undefined) });
    const serviceWorker = new EventTarget();
    Object.assign(serviceWorker, { controller: controllerA, register: vi.fn().mockResolvedValue(registration) });
    const navigatorTarget = { serviceWorker, onLine: true };
    const windowTarget = {
      MessageChannel, setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
      location: { reload: vi.fn() },
    };
    await startAdminServiceWorker({ navigatorTarget, windowTarget });
    await refreshAdminServiceWorkerBuild({ runningBuildId: APP_BUILD_ID });
    serviceWorker.controller = controllerB;
    registration.active = controllerB;
    serviceWorker.dispatchEvent(new Event('controllerchange'));
    await expect(refreshAdminServiceWorkerBuild({ runningBuildId: APP_BUILD_ID })).resolves.toBe(buildB);
    registration.waiting = waitingC;
    await expect(refreshAdminServiceWorkerBuild({ runningBuildId: APP_BUILD_ID })).resolves.toBe(buildC);
    expect(getAdminServiceWorkerState()).toMatchObject({ reloadDeferred: true, controllerId: buildB, waitingId: buildC, updateId: buildB });

    const result = await requestAdminServiceWorkerUpdateCheck({
      navigatorTarget, runningBuildId: APP_BUILD_ID, force: true,
      fetchTarget: async () => new Response(JSON.stringify({
        app: 'lanzo-pos', buildId: buildC, commit: buildC.slice(0, 40),
        version: '4.0.0', builtAt: buildC.slice(41),
      }), { headers: { 'content-type': 'application/json' } }),
    });
    expect(result).toMatchObject({ status: 'pending', controllerBuildId: buildB, waitingBuildId: buildC });
    useAppStore.setState({ updateAvailable: true, updateId: buildB, updateError: null });
    render(<UpdateControls showApply />);
    expect(screen.getByRole('button', { name: 'Actualizar ahora' })).toBeEnabled();
    expect(screen.getByText(/actualización está pendiente.*documento aún no coincide/i)).toBeInTheDocument();
  });
});
