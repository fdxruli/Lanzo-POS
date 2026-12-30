// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const recoveryRuntime = vi.hoisted(() => ({
  markTakeoverCompleted: vi.fn(),
  redeem: vi.fn()
}));

vi.mock('../../../services/auth/adminRecoveryService', async (original) => ({
  ...await original(), redeemPasswordRecovery: recoveryRuntime.redeem
}));

const storeState = vi.hoisted(() => ({
  handleAdminLogin: vi.fn(),
  handleFreeDeviceTakeover: vi.fn(),
  logout: vi.fn(),
  returnToLicenseAccessChoice: vi.fn(),
  adminLoginMessage: null,
  adminLoginLicenseKey: 'LANZO-TAKEOVER-TEST',
  licenseDetails: {
    license_key: 'LANZO-TAKEOVER-TEST',
    product_name: 'Lanzo Local',
    plan_code: 'free_trial',
    max_devices: 1
  }
}));

vi.mock('../../../store/useAppStore', () => {
  const useAppStore = (selector) => selector(storeState);
  useAppStore.getState = () => storeState;
  return { useAppStore };
});

vi.mock('../../../hooks/usePostDowngradeCashPending', () => ({
  markFreeDeviceTakeoverCompleted: recoveryRuntime.markTakeoverCompleted
}));

import AdminLoginModal from '../AdminLoginModal';

const submitCredentials = () => {
  fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'owner' } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
};

beforeEach(() => {
  storeState.handleAdminLogin.mockReset();
  storeState.handleFreeDeviceTakeover.mockReset();
  storeState.logout.mockReset();
  storeState.returnToLicenseAccessChoice.mockReset();
  recoveryRuntime.markTakeoverCompleted.mockReset();
  recoveryRuntime.redeem.mockReset();
  storeState.adminLoginMessage = null;
  storeState.currentDeviceRole = null;
  storeState.currentAdminUser = null;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
});

afterEach(() => {
  cleanup();
});

describe('AdminLoginModal local database recovery', () => {
  it('opens credential recovery without a username and returns the recovered username to login', async () => {
    recoveryRuntime.redeem.mockResolvedValue({ success: true, username: 'original-owner' });
    render(<AdminLoginModal />);
    fireEvent.click(screen.getByRole('button', { name: '¿Olvidaste tus datos de acceso?' }));
    expect(screen.getByRole('heading', { name: 'Recuperar acceso' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Usuario')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Código recibido de soporte'), { target: { value: 'received-code' } });
    fireEvent.change(screen.getByLabelText('Nueva contraseña'), { target: { value: 'Newpass123' } });
    fireEvent.change(screen.getByLabelText('Confirmar nueva contraseña'), { target: { value: 'Newpass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar nueva contraseña' }));
    expect(await screen.findByText('original-owner')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Volver al inicio de sesión' }));
    expect(screen.getByLabelText('Usuario')).toHaveValue('original-owner');
    expect(screen.getByLabelText('Contraseña')).toHaveValue('');
    expect(storeState.handleAdminLogin).not.toHaveBeenCalled();
    expect(storeState.logout).not.toHaveBeenCalled();
  });

  it('registers account recovery as a recovery surface and restores the login signal on return', async () => {
    const surfaces = [];
    const original = window.lanzoSurface;
    window.lanzoSurface = (node, kind) => {
      if (!node) return undefined;
      const release = vi.fn();
      surfaces.push({ node, kind, release });
      return release;
    };
    recoveryRuntime.redeem.mockResolvedValue({ success: false, code: 'RECOVERY_CODE_INVALID' });
    let view;
    try {
      view = render(<AdminLoginModal />);
      expect(surfaces.some(({ kind }) => kind === 'auth')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '¿Olvidaste tus datos de acceso?' }));
      expect(await screen.findByRole('heading', { name: 'Recuperar acceso' })).toBeInTheDocument();
      const accountSurface = surfaces.findLast(({ kind }) => kind === 'recovery');
      expect(accountSurface?.node).toContainElement(screen.getByLabelText('Código recibido de soporte'));

      fireEvent.change(screen.getByLabelText('Código recibido de soporte'), { target: { value: 'received-code' } });
      fireEvent.change(screen.getByLabelText('Nueva contraseña'), { target: { value: 'Newpass123' } });
      fireEvent.change(screen.getByLabelText('Confirmar nueva contraseña'), { target: { value: 'Newpass123' } });
      fireEvent.click(screen.getByRole('button', { name: 'Guardar nueva contraseña' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Código incorrecto');
      expect(accountSurface.release).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Volver al inicio de sesión' }));
      expect(await screen.findByLabelText('Usuario')).toBeInTheDocument();
      expect(accountSurface.release).toHaveBeenCalledOnce();
      expect(surfaces.findLast(({ kind }) => kind === 'auth')?.node).toContainElement(screen.getByLabelText('Usuario'));
    } finally {
      view?.unmount();
      if (original === undefined) delete window.lanzoSurface;
      else window.lanzoSurface = original;
    }
  });

  it('releases Verificando when UpgradeError rejects', async () => {
    const error = new Error('Not yet support for changing primary key');
    error.name = 'UpgradeError';
    storeState.handleAdminLogin.mockRejectedValueOnce(error);

    render(<AdminLoginModal />);
    submitCredentials();

    expect(await screen.findByText(/esquema local requiere actualización/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled());
    expect(recoveryRuntime.markTakeoverCompleted).not.toHaveBeenCalled();
  });

  it('classifies DatabaseClosedError caused by UpgradeError', async () => {
    const inner = new Error('Not yet support for changing primary key');
    inner.name = 'UpgradeError';
    const error = new Error('DatabaseClosedError: UpgradeError Not yet support for changing primary key');
    error.name = 'DatabaseClosedError';
    error.inner = inner;
    storeState.handleAdminLogin.mockRejectedValueOnce(error);

    render(<AdminLoginModal />);
    submitCredentials();

    expect(await screen.findByText(/esquema local requiere actualización/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled();
  });

  it('shows a retryable message for DatabaseOpenTimeoutError', async () => {
    const error = new Error('IndexedDB no terminó de abrirse');
    error.name = 'DatabaseOpenTimeoutError';
    storeState.handleAdminLogin.mockRejectedValueOnce(error);

    render(<AdminLoginModal />);
    submitCredentials();

    expect(await screen.findByText(/tardó demasiado/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled();
  });

  it('handles invalid credentials without an uncaught rejection', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'INVALID_ADMIN_CREDENTIALS',
      message: 'invalid'
    });

    render(<AdminLoginModal />);
    submitCredentials();

    expect(await screen.findByText(/usuario o contraseña incorrectos/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled();
  });

  it('shows explicit Lanzo Local takeover confirmation after valid owner credentials', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true,
      details: { plan_code: 'free_trial', max_devices: 1 }
    });

    render(<AdminLoginModal />);
    submitCredentials();

    expect(await screen.findByRole('heading', { name: 'Tu plan cambió a Lanzo Local' })).toBeInTheDocument();
    expect(screen.getByText(/otro dispositivo registrado como activo/i)).toBeInTheDocument();
    expect(screen.getByText(/se cerrarán las sesiones activas en los demás dispositivos/i)).toBeInTheDocument();
    expect(screen.getByText(/revisa las ventas antes de continuar operando/i)).toBeInTheDocument();
    const takeoverButton = screen.getByRole('button', { name: 'Usar este dispositivo' });
    expect(takeoverButton).toBeEnabled();
    await waitFor(() => expect(takeoverButton).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeEnabled();
    expect(screen.queryByText(/límite de dispositivos alcanzado/i)).not.toBeInTheDocument();
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();
  });

  it('focuses takeover confirmation once it becomes enabled after reconnecting', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });

    render(<AdminLoginModal />);
    submitCredentials();

    // An offline event arrives before the pending login response settles.
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));

    const takeoverButton = await screen.findByRole('button', { name: 'Usar este dispositivo' }, { timeout: 1000 });
    expect(takeoverButton).toBeDisabled();
    fireEvent.click(takeoverButton);
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    fireEvent(window, new Event('online'));

    await waitFor(() => expect(takeoverButton).toBeEnabled(), { timeout: 1000 });
    await waitFor(() => expect(takeoverButton).toHaveFocus());
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();
    expect(recoveryRuntime.markTakeoverCompleted).not.toHaveBeenCalled();
  });

  it('preserves user focus on Cancel when connectivity returns', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });

    render(<AdminLoginModal />);
    submitCredentials();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));

    const takeoverButton = await screen.findByRole('button', { name: 'Usar este dispositivo' }, { timeout: 1000 });
    expect(takeoverButton).toBeDisabled();

    const cancelButton = screen.getByRole('button', { name: 'Cancelar' });
    cancelButton.focus();
    expect(cancelButton).toHaveFocus();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    fireEvent(window, new Event('online'));

    await waitFor(() => expect(takeoverButton).toBeEnabled(), { timeout: 1000 });
    expect(cancelButton).toHaveFocus();
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();
  });

  it('does not restore takeover focus after cancellation and reconnect', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });

    render(<AdminLoginModal />);
    submitCredentials();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));

    const cancelButton = await screen.findByRole('button', { name: 'Cancelar' }, { timeout: 1000 });
    fireEvent.click(cancelButton);
    expect(screen.queryByRole('button', { name: 'Usar este dispositivo' })).not.toBeInTheDocument();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    fireEvent(window, new Event('online'));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Entrar' })).toBeDisabled(), { timeout: 1000 });
    await waitFor(() => expect(screen.getByLabelText('Usuario')).toHaveFocus(), { timeout: 1000 });
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();
  });

  it('confirms takeover only after the owner presses Usar este dispositivo', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });
    storeState.handleFreeDeviceTakeover.mockImplementationOnce(async () => {
      storeState.currentDeviceRole = 'admin';
      storeState.currentAdminUser = {
        id: 'owner-id',
        username: 'owner',
        is_owner: true
      };
      return { success: true };
    });

    render(<AdminLoginModal />);
    submitCredentials();

    const takeoverButton = await screen.findByRole('button', { name: 'Usar este dispositivo' });
    fireEvent.click(takeoverButton);

    await waitFor(() => expect(storeState.handleFreeDeviceTakeover).toHaveBeenCalledWith({
      username: 'owner',
      password: 'secret'
    }));
    expect(storeState.handleFreeDeviceTakeover).toHaveBeenCalledTimes(1);
    expect(recoveryRuntime.markTakeoverCompleted).toHaveBeenCalledTimes(1);
    expect(recoveryRuntime.markTakeoverCompleted).toHaveBeenCalledWith({
      licenseKey: 'LANZO-TAKEOVER-TEST',
      adminUser: {
        id: 'owner-id',
        username: 'owner',
        is_owner: true
      }
    });
  });

  it('cancels takeover locally without displacing any device', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });

    render(<AdminLoginModal />);
    submitCredentials();

    fireEvent.click(await screen.findByRole('button', { name: 'Cancelar' }));

    expect(await screen.findByRole('button', { name: 'Entrar' })).toBeDisabled();
    expect(screen.getByLabelText('Contraseña')).toHaveValue('');
    await waitFor(() => expect(screen.getByLabelText('Usuario')).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Usar este dispositivo' })).not.toBeInTheDocument();
    expect(storeState.handleFreeDeviceTakeover).not.toHaveBeenCalled();
    expect(recoveryRuntime.markTakeoverCompleted).not.toHaveBeenCalled();
  });

  it('also releases loading after a successful result', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({ success: true });

    render(<AdminLoginModal />);
    submitCredentials();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Entrar' })).toBeEnabled());
  });

  it('does not show raw Postgres or RPC errors when takeover fails', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });
    storeState.handleFreeDeviceTakeover.mockResolvedValueOnce({
      success: false,
      code: 'P0001',
      message: 'POST_DOWNGRADE_CASH_OWNER_REQUIRED from private.function at SQL line 42'
    });

    render(<AdminLoginModal />);
    submitCredentials();
    fireEvent.click(await screen.findByRole('button', { name: 'Usar este dispositivo' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'No se pudo confirmar el resultado de la acción. Revisa las operaciones locales pendientes antes de volver a intentarla.'
    );
    expect(screen.queryByText(/POST_DOWNGRADE_CASH_OWNER_REQUIRED|SQL line 42|P0001/)).not.toBeInTheDocument();
  });

  it('does not emit takeover completion when owner bootstrap state is missing', async () => {
    storeState.handleAdminLogin.mockResolvedValueOnce({
      success: false,
      code: 'FREE_DEVICE_TAKEOVER_REQUIRED',
      takeoverRequired: true
    });
    storeState.handleFreeDeviceTakeover.mockResolvedValueOnce({ success: true });

    render(<AdminLoginModal />);
    submitCredentials();
    fireEvent.click(await screen.findByRole('button', { name: 'Usar este dispositivo' }));

    await waitFor(() => expect(storeState.handleFreeDeviceTakeover).toHaveBeenCalledTimes(1));
    expect(recoveryRuntime.markTakeoverCompleted).not.toHaveBeenCalled();
  });
});
