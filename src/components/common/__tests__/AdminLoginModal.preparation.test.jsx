// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({
  handleAdminLogin: vi.fn(), resumeAdminSessionPreparation: vi.fn(),
  initializeApp: vi.fn(), adminLoginError: null,
  handleFreeDeviceTakeover: vi.fn(), logout: vi.fn(), returnToLicenseAccessChoice: vi.fn(),
  pendingAdminSessionResult: null,
  adminLoginMessage: null,
  actorAuthorityRecovery: null,
  adminLoginLicenseKey: 'QA-LICENSE', licenseDetails: { plan_code: 'free_trial', license_key: 'QA-LICENSE' }
}));
vi.mock('../../../store/useAppStore', () => {
  const useAppStore = (selector) => selector(state);
  useAppStore.getState = () => state;
  return { useAppStore };
});
vi.mock('../../../hooks/usePostDowngradeCashPending', () => ({ markFreeDeviceTakeoverCompleted: vi.fn() }));
const supportMocks = vi.hoisted(() => ({ copyTextToClipboard: vi.fn() }));
const diagnosisMocks = vi.hoisted(() => ({ readProtectedCheckoutDiagnosis: vi.fn() }));
vi.mock('../../../services/diagnostics/protectedCheckoutDiagnosis', () => diagnosisMocks);
vi.mock('../../../services/support/supportContact', async (importOriginal) => ({
  ...(await importOriginal()),
  copyTextToClipboard: supportMocks.copyTextToClipboard
}));
import AdminLoginModal from '../AdminLoginModal';

const fill = () => {
  fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'owner' } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'fixture-only' } });
};
beforeEach(() => {
  vi.clearAllMocks();
  state.initializeApp.mockReset();
  state.pendingAdminSessionResult = null;
  state.adminLoginMessage = null;
  state.adminLoginError = null;
  state.actorAuthorityRecovery = null;
  supportMocks.copyTextToClipboard.mockResolvedValue(true);
  diagnosisMocks.readProtectedCheckoutDiagnosis.mockReset();
  state.appStatus = 'admin_login_required';
  state.currentDeviceRole = 'admin';
  state.licenseDetails = { plan_code: 'free_trial', license_key: 'QA-LICENSE' };
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});
afterEach(cleanup);

describe('Admin preparation recovery UI', () => {
  it('restores the known Local plan notice once and ignores unclassified store text', () => {
    state.adminLoginMessage = 'Tu plan cambió a Lanzo Local. Inicia sesión como propietario para usar este dispositivo.';
    const { unmount } = render(<AdminLoginModal />);

    expect(screen.getByRole('status')).toHaveTextContent(state.adminLoginMessage);
    expect(screen.getAllByText(state.adminLoginMessage)).toHaveLength(1);
    unmount();

    state.adminLoginMessage = 'ADMIN_SESSION_INVALID token=private-server-detail';
    render(<AdminLoginModal />);
    expect(screen.queryByText(/ADMIN_SESSION_INVALID|token=private-server-detail/)).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('uses classified administrator recovery guidance without repeating raw store text', () => {
    state.actorAuthorityRecovery = {
      actorType: 'admin',
      message: 'Tu sesión cambió o necesita volver a validarse. Inicia sesión nuevamente para continuar.'
    };
    state.adminLoginMessage = 'ACTOR_SESSION_INVALID token=private-server-detail';
    render(<AdminLoginModal />);

    expect(screen.getByRole('status')).toHaveTextContent(/Tu sesión cambió o necesita volver a validarse/);
    expect(screen.getAllByText(/Tu sesión cambió o necesita volver a validarse/)).toHaveLength(1);
    expect(screen.queryByText(/ACTOR_SESSION_INVALID|token=private-server-detail/)).not.toBeInTheDocument();
  });

  it.each([
    ['ACTOR_RUNTIME_RESTORE_FAILED', /La sesión se verificó, pero no pudimos restablecer una autoridad operativa segura/, 'Reintentar recuperación'],
    ['ADMIN_OFFLINE_EVIDENCE_PENDING', /necesitamos conexión para confirmar la evidencia guardada/, 'Reintentar recuperación']
  ])('explains the safe recovery action for %s', (code, message, actionLabel) => {
    state.adminLoginError = { code, verificationStatus: 'verified', message: 'INTERNAL_TOKEN=secret' };
    state.adminLoginMessage = 'INTERNAL_TOKEN=secret';
    render(<AdminLoginModal />);

    expect(screen.getByRole('heading', { name: 'Recupera tu sesión' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: actionLabel })).toBeEnabled();
    expect(screen.queryByText(/INTERNAL_TOKEN=secret/)).not.toBeInTheDocument();
  });

  it('shows a whitelisted checkout ownership reason and copies safe evidence from Android recovery', async () => {
    state.adminLoginError = {
      code: 'ACTOR_RUNTIME_RESTORE_FAILED',
      reasonCode: 'ACTOR_HANDOFF_CHECKOUT_OWNED',
      verificationStatus: 'verified',
      message: 'private-message=TOKEN_DO_NOT_COPY'
    };
    state.adminLoginMessage = 'actor=secret_owner token=DO_NOT_COPY';
    render(<AdminLoginModal />);

    expect(screen.getByText('ACTOR_HANDOFF_CHECKOUT_OWNED')).toBeInTheDocument();
    expect(screen.getByText(/Hay cobros protegidos de otra sesión/i)).toBeInTheDocument();
    expect(screen.queryByText(/secret_owner|TOKEN_DO_NOT_COPY|private-message/)).not.toBeInTheDocument();
    expect(state.initializeApp).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Copiar diagnóstico' }));
    await waitFor(() => expect(supportMocks.copyTextToClipboard).toHaveBeenCalledTimes(1));
    const report = supportMocks.copyTextToClipboard.mock.calls[0][0];
    expect(report).toContain('ACTOR_HANDOFF_CHECKOUT_OWNED');
    expect(report).toContain('ACTOR_RUNTIME_RESTORE_FAILED');
    expect(report).toContain('Verificación: verified');
    expect(report).not.toMatch(/secret_owner|TOKEN_DO_NOT_COPY|private-message|QA-LICENSE/);
    expect(await screen.findByText('Diagnóstico copiado')).toBeInTheDocument();
  });

  it('inspects two checkout locks without retrying, leaking identities or altering the session', async () => {
    state.licenseDetails = {
      plan_code: 'pro', license_key: 'QA-LICENSE', admin_user: { id: 'secret-admin' }
    };
    state.adminLoginError = {
      code: 'ACTOR_RUNTIME_RESTORE_FAILED',
      reasonCode: 'ACTOR_HANDOFF_CHECKOUT_OWNED',
      verificationStatus: 'verified'
    };
    diagnosisMocks.readProtectedCheckoutDiagnosis.mockResolvedValue({
      status: 'ready', total: 2, truncated: false, activeOperationCount: 0,
      runtimeCheckoutOwnershipCount: 1, protectedReviewCount: 1,
      pendingReviewProtectionCount: 0, financialRecoveryCount: 0,
      entries: [
        { owner: 'staff', localStatus: 'open', checkoutState: 'durable_review', attemptMarked: true, financialOutcome: 'unverified' },
        { owner: 'no_owner_proof', localStatus: 'unknown', attemptMarked: false, financialOutcome: 'unverified' }
      ]
    });
    render(<AdminLoginModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Inspeccionar bloqueos locales' }));
    expect(await screen.findByRole('status', { name: 'Resultado de la inspección local' }))
      .toHaveTextContent(/Bloqueos guardados: 2.*Operaciones activas: 0.*Revisiones financieras apartadas: 1/);
    expect(screen.getByText(/Registro 1:/).closest('p')).toHaveTextContent(/Staff.*Abierto.*Revisión financiera apartada.*Intento registrado: Sí/);
    expect(screen.getByText(/Registro 2:/).closest('p')).toHaveTextContent(/Sin propietario verificable.*No determinado/);
    expect(diagnosisMocks.readProtectedCheckoutDiagnosis).toHaveBeenCalledWith({
      verifiedAdminActor: { id: 'secret-admin' }
    });
    expect(state.initializeApp).not.toHaveBeenCalled();
    expect(state.handleAdminLogin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Copiar diagnóstico' }));
    await waitFor(() => expect(supportMocks.copyTextToClipboard).toHaveBeenCalledTimes(1));
    const report = supportMocks.copyTextToClipboard.mock.calls[0][0];
    expect(report).toContain('Bloqueos locales: 2');
    expect(report).toContain('Operaciones activas: 0');
    expect(report).toContain('Revisiones financieras apartadas: 1');
    expect(report).toContain('Propiedades de checkout en memoria: 1');
    expect(report).toContain('propietario=Staff');
    expect(report).toContain('resultado financiero=no verificable');
    expect(report).not.toMatch(/secret-admin|QA-LICENSE|checkoutAttemptId|customerId|deviceId/);
  });

  it('does not inspect when verification or actor context is not current', async () => {
    state.adminLoginError = {
      code: 'ACTOR_RUNTIME_RESTORE_FAILED',
      reasonCode: 'ACTOR_HANDOFF_CHECKOUT_OWNED',
      verificationStatus: 'invalid_response'
    };
    render(<AdminLoginModal />);
    expect(screen.queryByRole('button', { name: 'Inspeccionar bloqueos locales' })).not.toBeInTheDocument();
    expect(diagnosisMocks.readProtectedCheckoutDiagnosis).not.toHaveBeenCalled();
  });

  it('does not expose a stale inspection result after the Admin context changes', async () => {
    state.licenseDetails = { license_key: 'QA-LICENSE', admin_user: { id: 'admin' } };
    state.adminLoginError = { code: 'ACTOR_RUNTIME_RESTORE_FAILED',
      reasonCode: 'ACTOR_HANDOFF_CHECKOUT_OWNED', verificationStatus: 'verified' };
    diagnosisMocks.readProtectedCheckoutDiagnosis.mockImplementation(async () => {
      state.currentDeviceRole = 'staff';
      return { status: 'ready', total: 1, entries: [
        { owner: 'staff', localStatus: 'open', attemptMarked: false }
      ] };
    });
    render(<AdminLoginModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Inspeccionar bloqueos locales' }));
    expect(await screen.findByText(/VERIFICATION_NOT_CURRENT/)).toBeInTheDocument();
    expect(screen.queryByText(/Bloqueos guardados: 1/)).not.toBeInTheDocument();
  });

  it('redacts unknown reason text instead of copying raw identifiers', async () => {
    state.adminLoginError = {
      code: 'ACTOR_RUNTIME_RESTORE_FAILED',
      reasonCode: 'ACTOR_token=secret-metadata',
      verificationStatus: 'opaque-secret-verification',
      message: 'private incident'
    };
    render(<AdminLoginModal />);
    expect(screen.getByText('NO_CLASIFICADO')).toBeInTheDocument();
    expect(screen.queryByText(/secret-metadata/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copiar diagnóstico' }));
    await waitFor(() => expect(supportMocks.copyTextToClipboard).toHaveBeenCalledTimes(1));
    const report = supportMocks.copyTextToClipboard.mock.calls[0][0];
    expect(report).toContain('Motivo: NO_CLASIFICADO');
    expect(report).toContain('Verificación: NO_CLASIFICADO');
    expect(report).not.toMatch(/secret-metadata|private incident|QA-LICENSE/);
  });

  it('does not show a technical diagnostic on normal login', () => {
    render(<AdminLoginModal />);
    expect(screen.queryByText('Diagnóstico de acceso')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copiar diagnóstico' })).not.toBeInTheDocument();
  });

  it('reports clipboard failure without changing session or retrying', async () => {
    state.adminLoginError = { code: 'ACTOR_RUNTIME_RESTORE_FAILED' };
    supportMocks.copyTextToClipboard.mockResolvedValue(false);
    render(<AdminLoginModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Copiar diagnóstico' }));
    expect(await screen.findByText(/No se pudo copiar/)).toBeInTheDocument();
    expect(state.initializeApp).not.toHaveBeenCalled();
    expect(state.resumeAdminSessionPreparation).not.toHaveBeenCalled();
  });

  it.each([
    ['restauración exitosa', { status: 'ready' }, null],
    ['fallo de transporte persistente', { status: 'admin_login_required' }, {
      code: 'SESSION_VERIFICATION_INCONCLUSIVE', message: 'No se pudo verificar la sesión.'
    }],
    ['denegación autoritativa', { status: 'admin_login_required' }, null],
    ['estado de recuperación', { status: 'local_database_recovery_required' }, {
      code: 'SESSION_VERIFICATION_INCONCLUSIVE', message: 'La verificación quedó pendiente.'
    }],
    ['error de Actor Runtime', { status: 'admin_login_required' }, {
      code: 'ACTOR_RUNTIME_RESTORE_FAILED', message: 'No se pudo restaurar la autoridad segura.'
    }]
  ])('uses the bootstrap status contract for %s without a false error alert', async (_case, result, nextError) => {
    state.adminLoginError = {
      code: 'SESSION_VERIFICATION_INCONCLUSIVE', message: 'No se pudo verificar la sesión.'
    };
    state.initializeApp.mockImplementation(async () => {
      state.adminLoginError = nextError;
      state.adminLoginMessage = nextError?.message || null;
      state.pendingAdminSessionResult = null;
      return result;
    });
    render(<AdminLoginModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación' }));

    await waitFor(() => expect(state.initializeApp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(state.resumeAdminSessionPreparation).not.toHaveBeenCalled();
  });

  it('allows offline verification retry and leaves the 24-hour proof decision to bootstrap', async () => {
    state.adminLoginError = {
      code: 'SESSION_VERIFICATION_INCONCLUSIVE', message: 'No se pudo verificar la sesión.'
    };
    state.initializeApp.mockResolvedValue({ status: 'admin_login_required' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(<AdminLoginModal />);

    const retry = screen.getByRole('button', { name: 'Reintentar verificación' });
    expect(retry).toBeEnabled();
    expect(screen.getAllByRole('status').some((status) => (
      /solo restaurará la sesión si la evidencia local vigente lo permite/i.test(status.textContent)
    ))).toBe(true);
    fireEvent.click(retry);

    await waitFor(() => expect(state.initializeApp).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows safe copy when initializeApp reports an actual failed bootstrap', async () => {
    state.adminLoginError = { code: 'SESSION_VERIFICATION_INCONCLUSIVE' };
    state.initializeApp.mockResolvedValue({ status: 'failed', error: 'Failed to fetch' });
    render(<AdminLoginModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/No se pudo confirmar el resultado de la acción/i);
    expect(screen.queryByText(/failed to fetch/i)).not.toBeInTheDocument();
  });

  it('allows offline verification retry while recovery guidance is available', () => {
    state.adminLoginError = { code: 'SESSION_VERIFICATION_INCONCLUSIVE' };
    state.pendingAdminSessionResult = { result: { success: true } };
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(<AdminLoginModal />);

    expect(screen.getByRole('button', { name: 'Reintentar verificación' })).toBeEnabled();
  });

  it('offers an accessible focused preparation retry without asking for credentials again', async () => {
    state.adminLoginMessage = 'Tu sesión está verificada. Reintenta la carga para continuar.';
    state.handleAdminLogin.mockImplementation(async () => {
      state.pendingAdminSessionResult = { result: { success: true } };
      return { success: false, remoteAuthenticated: true, recoveryRequired: true };
    });
    render(<AdminLoginModal />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    const retry = await screen.findByRole('button', { name: 'Reintentar carga' });
    expect(retry).toBeEnabled();
    await waitFor(() => expect(retry).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent(/tu sesión está verificada.*no pudimos terminar de preparar lanzo/i);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Contraseña')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
  });

  it('keeps one recovery notice when a preparation retry fails for the same recoverable reason', async () => {
    state.pendingAdminSessionResult = { result: { success: true } };
    state.resumeAdminSessionPreparation.mockResolvedValue({
      success: false, recoveryRequired: true, code: 'ADMIN_PROFILE_LOAD_PENDING'
    });
    render(<AdminLoginModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar carga' }));

    expect(await screen.findByRole('button', { name: 'Reintentar carga' })).toBeEnabled();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(/continuar sin iniciar sesión nuevamente/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(state.resumeAdminSessionPreparation).toHaveBeenCalledTimes(1);
  });

  it('clears recovery notices after preparation succeeds without submitting credentials again', async () => {
    state.pendingAdminSessionResult = { result: { success: true } };
    state.resumeAdminSessionPreparation.mockImplementation(async () => {
      state.pendingAdminSessionResult = null;
      return { success: true };
    });
    render(<AdminLoginModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar carga' }));

    expect(await screen.findByLabelText('Usuario')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(state.resumeAdminSessionPreparation).toHaveBeenCalledTimes(1);
    expect(state.handleAdminLogin).not.toHaveBeenCalled();
  });

  it('keeps a distinct local database error visible alongside recovery guidance', async () => {
    state.pendingAdminSessionResult = { result: { success: true } };
    state.resumeAdminSessionPreparation.mockResolvedValue({ success: false, code: 'DB_BLOCKED' });
    render(<AdminLoginModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar carga' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/base local está abierta en otra pestaña/i);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('prevents duplicate submissions while the same remote request is pending', async () => {
    let finish;
    state.handleAdminLogin.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { container } = render(<AdminLoginModal />);
    fill();
    const form = container.querySelector('form');
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(state.handleAdminLogin).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Verificando...' })).toBeDisabled();
    await act(async () => finish({ success: false, code: 'INVALID_CREDENTIALS' }));
  });

  it('retries once, announces recovery, and returns focus to login after rejected authority', async () => {
    state.pendingAdminSessionResult = { result: { success: true } };
    let finish;
    state.resumeAdminSessionPreparation.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<AdminLoginModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar carga' }));
    expect(screen.getByRole('status')).toHaveTextContent(/recuperando tu sesión de forma segura/i);
    expect(screen.getByRole('button', { name: 'Recuperando sesión...' })).toBeDisabled();
    await act(async () => {
      state.pendingAdminSessionResult = null;
      finish({ success: false, code: 'ACTOR_CONTEXT_STALE' });
    });
    await waitFor(() => expect(screen.getByLabelText('Usuario')).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent(/no pudimos recuperar tu sesión de forma segura/i);
    expect(screen.queryByText(/ACTOR_CONTEXT_STALE/)).not.toBeInTheDocument();
    expect(state.resumeAdminSessionPreparation).toHaveBeenCalledTimes(1);
    expect(state.handleAdminLogin).not.toHaveBeenCalled();
  });

  it('permits the guarded preparation retry offline', () => {
    state.pendingAdminSessionResult = { result: { success: true } };
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(<AdminLoginModal />);
    expect(screen.getByRole('button', { name: 'Reintentar carga' })).toBeEnabled();
  });

  it.each([
    [{ code: 'ADMIN_LOGIN_ERROR', message: 'Failed to fetch' }, /No se pudo confirmar el resultado de la acción/i],
    [{ code: 'ACTOR_HANDOFF_REQUIRED' }, /no pudimos recuperar tu sesión de forma segura/i]
  ])('shows safe specific copy for %s', async (result, message) => {
    state.handleAdminLogin.mockResolvedValue({ success: false, ...result });
    render(<AdminLoginModal />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(/ActorRuntimeError|ACTOR_HANDOFF_REQUIRED/)).not.toBeInTheDocument();
  });
});
