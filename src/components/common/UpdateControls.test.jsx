// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import UpdateControls from './UpdateControls';
import { requestAdminServiceWorkerUpdateCheck, resetAdminServiceWorkerUpdateMonitorForTests } from '../../pwa/adminServiceWorkerUpdateMonitor';
import { resetAdminServiceWorkerForTests } from '../../pwa/adminServiceWorker';
import { useAppStore } from '../../store/useAppStore';
import { APP_BUILD_ID } from '../../config/appVersion';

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
    expect(await screen.findByText(/Hay una versión en espera, pero no pudimos identificarla/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buscar actualizaciones' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Actualizar ahora' })).not.toBeInTheDocument();
  });
});
