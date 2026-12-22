// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPolicy: vi.fn(), getCompatibility: vi.fn(), savePolicy: vi.fn(), transitionProgram: vi.fn()
}));

vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({
  getLoyaltyProgramPolicy: (...args) => mocks.getPolicy(...args),
  getLoyaltyFin01Compatibility: (...args) => mocks.getCompatibility(...args),
  saveLoyaltyProgramPolicy: (...args) => mocks.savePolicy(...args),
  transitionLoyaltyProgram: (...args) => mocks.transitionProgram(...args)
}));

import PharmacyWalletSettings from '../PharmacyWalletSettings';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  mocks.getCompatibility.mockResolvedValue({
    effective: true, activeProtocol: 2, serverStatus: 'SUPPORTED',
    capabilityAdvertised: true, endpointsAvailable: true
  });
});

describe('PharmacyWalletSettings', () => {
  it('saves a new policy version while keeping the program in draft', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 2, program_id: null,
      account_count: 0, spendable_balance_total: 0, deficit_balance_total: 0,
      monthly_budget_used: 0, monthly_budget_limit: 0,
      policy: {
        reference_reward_rate_percent: 2,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ],
        expiry_days: 180, minimum_available_balance: 10, maximum_redemption_percent: 20,
        monthly_budget: 0, maximum_reward_per_sale: 500, issuance_enabled: true,
        redemption_enabled: true, excluded_product_ids: [], excluded_category_ids: [], excluded_laboratory_ids: []
      }
    });
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: { monthly_budget: 250 } });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);
    expect(await screen.findByText('Borrador')).toBeInTheDocument();
    const activate = screen.getByRole('button', { name: 'Activar monedero' });
    expect(activate).toBeDisabled();
    expect(activate).toHaveAttribute('aria-describedby', 'pharmacy-wallet-activation-readiness');
    expect(screen.getByRole('status')).toHaveTextContent('La acumulación requiere un presupuesto mensual mayor que cero.');
    expect(screen.getByLabelText('Saldo mínimo disponible para usar ($)')).toHaveValue(10);
    const monthlyBudget = screen.getByRole('spinbutton', { name: /Presupuesto mensual/ });
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'license-1', expectedVersion: 2,
      policy: expect.objectContaining({ monthly_budget: 250 })
    })));
    expect(await screen.findByText(/versión 3\. El estado del programa sigue siendo draft/)).toBeInTheDocument();
  });

  it.each([
    ['150', 'rangeOverflow'],
    ['-1', 'rangeUnderflow']
  ])('shows accessible feedback and blocks saving a reference rate of %s', async (value, constraint) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const rate = await screen.findByRole('spinbutton', { name: 'Tasa de referencia (%)' });
    await user.clear(rate);
    await user.type(rate, value);

    expect(rate.validity[constraint]).toBe(true);
    expect(rate).toHaveAttribute('aria-invalid', 'true');
    expect(rate).toHaveAttribute('aria-describedby', 'pharmacy-wallet-reference-reward-rate-percent-error');
    expect(screen.getByRole('alert')).toHaveTextContent('Tasa de referencia: usa un porcentaje de 0 a 100');
    const save = screen.getByRole('button', { name: 'Guardar política' });
    expect(save).toBeDisabled();
    await user.click(save);

    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
    expect(screen.getByText('Borrador')).toBeInTheDocument();
  });

  it.each([
    ['Vigencia de saldo (días)', '3651', 'La vigencia debe ser un número entero entre 1 y 3650 días.'],
    ['Presupuesto mensual ($)', '1000000000000', 'Presupuesto mensual: usa un importe de 0 a 999,999,999,999'],
    ['Saldo mínimo disponible para usar ($)', '1000000000000', 'Saldo mínimo: usa un importe de 0 a 999,999,999,999'],
    ['Recompensa máxima por venta ($)', '1000000000000', 'Recompensa máxima por venta: usa un importe de 0 a 999,999,999,999']
  ])('validates server limits for %s before save', async (label, value, expectedError) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const field = await screen.findByRole('spinbutton', { name: new RegExp(label.replace(/[()$]/g, '\\$&')) });
    await user.clear(field);
    await user.type(field, value);

    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(expectedError);
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('accepts server-supported percentage precision and retains valid input beside another field error', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const rate = await screen.findByRole('spinbutton', { name: 'Tasa de referencia (%)' });
    await user.clear(rate);
    await user.type(rate, '1.2345');
    expect(rate).toHaveValue(1.2345);
    expect(rate).not.toHaveAttribute('aria-invalid', 'true');

    const budget = screen.getByRole('spinbutton', { name: /Presupuesto mensual/ });
    await user.clear(budget);
    await user.type(budget, '1000000000000');

    expect(rate).toHaveValue(1.2345);
    expect(budget).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it('blocks saving margin thresholds that are not strictly increasing', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const thresholds = await screen.findAllByRole('spinbutton', { name: 'Margen mínimo (%)' });
    await user.clear(thresholds[1]);
    await user.type(thresholds[1], '15');

    expect(thresholds[1]).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('El margen mínimo debe ser mayor que el del tramo anterior.');
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('explains that an initial draft needs a saved policy before activation', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 0,
      policy: { issuance_enabled: false, redemption_enabled: false }
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const activate = await screen.findByRole('button', { name: 'Activar monedero' });
    expect(activate).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Guarda una política versionada antes de activar el monedero.');
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it('keeps activation unavailable when wallet functions exist but this license still selects FIN01 v1', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'suspended',
      policy_version: 4,
      monthly_budget_used: 0,
      policy: {
        issuance_enabled: true, redemption_enabled: true,
        monthly_budget: 250, maximum_reward_per_sale: 500, expiry_days: 180,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ],
        maximum_redemption_percent: 20
      }
    });
    mocks.getCompatibility.mockResolvedValue({
      effective: false, activeProtocol: 1, serverStatus: 'UPDATE_REQUIRED',
      reason: 'QA_PILOT_NOT_ENABLED', capabilityAdvertised: false, endpointsAvailable: false
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByText('Suspendido')).toBeInTheDocument();
    expect(screen.getByText('Disponible')).toBeInTheDocument();
    expect(screen.getByText('No')).toBeInTheDocument();
    expect(screen.getByText('FIN01 v1')).toBeInTheDocument();
    const resume = screen.getByRole('button', { name: 'Reanudar monedero' });
    expect(resume).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('la ruta efectiva sigue en FIN01 v1');
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it('fails closed when FIN01 compatibility could not be verified', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 1,
      policy: { issuance_enabled: true, monthly_budget: 250, maximum_reward_per_sale: 250,
        expiry_days: 180, margin_tiers: [{ reward_rate_percent: 1 }, { reward_rate_percent: 2 }, { reward_rate_percent: 3 }] }
    });
    mocks.getCompatibility.mockRejectedValue(new Error('FIN01 discovery unavailable'));

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByRole('button', { name: 'Activar monedero' })).toBeDisabled();
    expect(screen.getByText('No verificada')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No se pudo verificar la compatibilidad FIN01');
  });

  it('requires a persisted policy and typed confirmation before an explicit activation', async () => {
    const user = userEvent.setup();
    const actorHandle = { assertCurrent: vi.fn() };
    const captureSettingsAction = vi.fn(() => actorHandle);
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'wallet-transition-key') });
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'draft',
      policy_version: 4,
      policy: {
        reference_reward_rate_percent: 2,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ],
        expiry_days: 180,
        minimum_available_balance: 10,
        maximum_redemption_percent: 20,
        monthly_budget: 250,
        maximum_reward_per_sale: 500,
        issuance_enabled: true,
        redemption_enabled: false,
        excluded_product_ids: [],
        excluded_category_ids: [],
        excluded_laboratory_ids: []
      }
    });
    mocks.transitionProgram.mockResolvedValue({
      success: true, transition: 'activate', program_status: 'active', policy_version: 4
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);
    const activate = await screen.findByRole('button', { name: 'Activar monedero' });
    expect(activate).toBeEnabled();
    await user.click(activate);

    const dialog = await screen.findByRole('dialog', { name: 'Activar monedero' });
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
    const confirmation = within(dialog).getByLabelText(/Escribe ACTIVAR MONEDERO/);
    await user.type(confirmation, 'ACTIVAR MONEDERO');
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar cambio' }));

    await waitFor(() => expect(mocks.transitionProgram).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'license-1',
      transition: 'activate',
      expectedStatus: 'draft',
      expectedPolicyVersion: 4,
      idempotencyKey: 'wallet-transition-key',
      confirmation: 'ACTIVATE PHARMACY WALLET',
      actorHandle
    })));
    expect(await screen.findByText('Activo')).toBeInTheDocument();
  });

  it('shows a safe unavailable state when the server says the program is not available', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: false, code: 'LOYALTY_PROGRAM_UNAVAILABLE' });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByRole('status')).toHaveTextContent('no está disponible para esta licencia');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('shows a retryable network error without exposing a default policy form', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({
        success: true,
        program_status: 'draft',
        policy_version: 0,
        policy: {
          reference_reward_rate_percent: 4,
          margin_tiers: [],
          expiry_days: 90,
          minimum_available_balance: 5,
          maximum_redemption_percent: 10,
          monthly_budget: 0,
          maximum_reward_per_sale: 100,
          issuance_enabled: true,
          redemption_enabled: true,
          excluded_product_ids: [],
          excluded_category_ids: [],
          excluded_laboratory_ids: []
        }
      });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Verifica tu conexión');
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reintentar consulta' }));

    expect(await screen.findByText('Borrador')).toBeInTheDocument();
    expect(screen.getByLabelText('Saldo mínimo disponible para usar ($)')).toHaveValue(5);
  });

  it('clears the previous license data while a new license context loads', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    const firstPolicy = {
      success: true,
      program_status: 'draft',
      policy_version: 7,
      account_count: 3,
      spendable_balance_total: 40,
      deficit_balance_total: 0,
      monthly_budget_used: 10,
      monthly_budget_limit: 100,
      policy: { minimum_available_balance: 10 }
    };
    mocks.getPolicy.mockResolvedValueOnce(firstPolicy).mockReturnValueOnce(new Promise(() => {}));
    const view = render(
      <PharmacyWalletSettings
        licenseKey="license-1"
        contextKey="tenant-a:license-1"
        captureSettingsAction={captureSettingsAction}
      />
    );
    expect(await screen.findByText('Versión 7')).toBeInTheDocument();

    view.rerender(
      <PharmacyWalletSettings
        licenseKey="license-2"
        contextKey="tenant-b:license-2"
        captureSettingsAction={captureSettingsAction}
      />
    );

    expect(screen.getByRole('status')).toHaveTextContent(/Verificando el contexto|Consultando configuración cloud/);
    expect(screen.queryByText('Versión 7')).not.toBeInTheDocument();
    expect(screen.queryByText(/3 cuentas/)).not.toBeInTheDocument();
  });
});
