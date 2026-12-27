// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  it.each([
    ['draft', 'America/Merida', 'America/Merida', 'Zona de referencia para la activación', false],
    ['active', 'America/Merida', 'Asia/Tokyo', 'El presupuesto mensual se renueva a las 00:00 de', true],
    ['suspended', 'America/Merida', 'Asia/Tokyo', 'El presupuesto mensual se renueva a las 00:00 de', true],
    ['closed', 'America/Merida', 'America/Merida', 'Zona horaria histórica', false],
    ['active', undefined, 'Asia/Tokyo', null, false]
  ])('shows server calendar evidence for %s (%s)', async (status, zone, business, label, warning) => {
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: status, policy_version: 1,
      budget_timezone: zone, business_timezone: business, policy: {} });
    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={() => ({ assertCurrent: vi.fn() })} />);
    await screen.findByLabelText('Resumen del programa');
    if (label) expect(screen.getByText(new RegExp(label))).toHaveTextContent(zone);
    else expect(screen.queryByText(/se renueva|Asia\/Tokyo/)).toBeNull();
    expect(Boolean(screen.queryByText(/Cambiar la zona del negocio/))).toBe(warning);
    expect(screen.queryByLabelText(/zona horaria/i)).toBeNull();
  });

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
    expect(screen.getByText('Tasa de referencia: usa un porcentaje de 0 a 100 con hasta 4 decimales.')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Tasa de referencia (%)' })).toBe(rate);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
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
    expect(screen.getByText((content) => content.includes(expectedError))).toBeInTheDocument();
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

    await user.clear(budget);
    await user.type(budget, '0');
    const save = screen.getByRole('button', { name: 'Guardar política' });
    expect(save).toBeEnabled();
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: {} });
    await user.click(save);
    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({ reference_reward_rate_percent: 1.2345 })
    })));
  });

  it.each([
    [1, '15'],
    [2, '24']
  ])('blocks saving duplicate or non-ascending margin thresholds in tier %s', async (tierIndex, value) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const thresholds = await screen.findAllByRole('spinbutton', { name: /Margen mínimo del tramo/ });
    expect(screen.getByRole('spinbutton', { name: 'Margen mínimo del tramo 1 (%)' })).toBe(thresholds[0]);
    expect(screen.getByRole('spinbutton', { name: 'Margen mínimo del tramo 2 (%)' })).toBe(thresholds[1]);
    expect(screen.getByRole('spinbutton', { name: 'Margen mínimo del tramo 3 (%)' })).toBe(thresholds[2]);
    await user.clear(thresholds[tierIndex]);
    await user.type(thresholds[tierIndex], value);

    expect(thresholds[tierIndex]).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('El margen mínimo debe ser mayor que el del tramo anterior.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('normalizes supported decimal text before serializing the policy payload', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const referenceRate = await screen.findByRole('spinbutton', { name: 'Tasa de referencia (%)' });
    const expiryDays = screen.getByRole('spinbutton', { name: 'Vigencia de saldo (días)' });
    const minimumBalance = screen.getByRole('spinbutton', { name: 'Saldo mínimo disponible para usar ($)' });
    const monthlyBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    const maximumReward = screen.getByRole('spinbutton', { name: 'Recompensa máxima por venta ($)' });

    await user.clear(referenceRate);
    await user.type(referenceRate, '.5');
    await user.clear(expiryDays);
    await user.type(expiryDays, '0001');
    await user.clear(minimumBalance);
    await user.type(minimumBalance, '0001');
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '00.50');
    await user.clear(maximumReward);
    await user.type(maximumReward, '0001');

    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        reference_reward_rate_percent: 0.5,
        expiry_days: 1,
        minimum_available_balance: 1,
        monthly_budget: 0.5,
        maximum_reward_per_sale: 1
      })
    })));
  });

  it.each(['', 'NaN', 'Infinity'])('rejects an empty or non-finite percentage value: %s', async (value) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const referenceRate = await screen.findByRole('spinbutton', { name: 'Tasa de referencia (%)' });
    await user.clear(referenceRate);
    if (value) await user.type(referenceRate, value);

    expect(referenceRate).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('rejects money values with more than two decimal places before they can be rounded', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '1.234');

    expect(budget).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Presupuesto mensual: usa un importe de 0 a 999,999,999,999 con hasta 2 decimales.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
  });

  it('keeps loaded exclusion IDs editable and preserves every list in the save payload', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'draft',
      policy_version: 2,
      policy: {
        excluded_product_ids: ['server-med'],
        excluded_category_ids: ['category-001'],
        excluded_laboratory_ids: ['laboratory-001']
      }
    });
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const products = await screen.findByRole('textbox', { name: 'Productos excluidos' });
    const categories = screen.getByRole('textbox', { name: 'Categorías excluidas' });
    const laboratories = screen.getByRole('textbox', { name: 'Laboratorios excluidos' });
    expect(products).toHaveValue('server-med');
    expect(categories).toHaveValue('category-001');
    expect(laboratories).toHaveValue('laboratory-001');

    await user.clear(products);
    await user.type(products, 'med-001');
    expect(products).toHaveValue('med-001');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        excluded_product_ids: ['med-001'],
        excluded_category_ids: ['category-001'],
        excluded_laboratory_ids: ['laboratory-001']
      })
    })));
    expect(await screen.findByRole('textbox', { name: 'Productos excluidos' })).toHaveValue('med-001');
  });

  it('admits exactly 500 exclusions, rejects 501, and enables saving after correction', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const products = await screen.findByRole('textbox', { name: 'Productos excluidos' });
    const exclusionText = (count) => Array.from({ length: count }, (_, index) => `med-${String(index + 1).padStart(3, '0')}`).join('\n');
    const save = screen.getByRole('button', { name: 'Guardar política' });
    fireEvent.change(products, { target: { value: exclusionText(501) } });

    expect(products).toHaveAttribute('aria-invalid', 'true');
    expect(products).toHaveAttribute('aria-describedby', 'pharmacy-wallet-excluded-product-ids-hint pharmacy-wallet-excluded-product-ids-error');
    expect(screen.getByText('Las exclusiones de productos admiten un máximo de 500 elementos.')).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.submit(save.closest('form'));
    expect(mocks.savePolicy).not.toHaveBeenCalled();

    fireEvent.change(products, { target: { value: exclusionText(500) } });
    expect(products).not.toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeEnabled();
    fireEvent.submit(save.closest('form'));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledTimes(1));
    expect(mocks.savePolicy.mock.calls[0][0].policy.excluded_product_ids).toHaveLength(500);
    expect(mocks.savePolicy.mock.calls[0][0].policy.excluded_product_ids[0]).toBe('med-001');
    expect(mocks.savePolicy.mock.calls[0][0].policy.excluded_product_ids[499]).toBe('med-500');
  });

  it('allows a user to clear an exclusion list and sends an empty array', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 2,
      policy: { excluded_product_ids: ['med-001'] }
    });
    mocks.savePolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 3, policy: {} });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const products = await screen.findByRole('textbox', { name: 'Productos excluidos' });
    await user.clear(products);
    expect(products).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({ excluded_product_ids: [] })
    })));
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

  it('treats a P0001 pharmacy eligibility loss as unavailable during a policy read', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED',
      details: 'Sensitive SQL detail must not be displayed',
      hint: 'Internal server hint must not be displayed'
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByRole('status')).toHaveTextContent('ya no cumple los requisitos de Farmacia Pro Cloud');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Sensitive SQL|Internal server hint/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
  });

  it('treats a P0001 pharmacy eligibility loss as unavailable during compatibility discovery', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });
    mocks.getCompatibility.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED',
      details: 'Restricted entitlement detail',
      hint: 'Internal compatibility hint'
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    expect(await screen.findByRole('status')).toHaveTextContent('ya no cumple los requisitos de Farmacia Pro Cloud');
    expect(screen.queryByText(/Restricted entitlement|Internal compatibility hint/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
  });

  it('reads the specific P0001 message and preserves draft and persisted policy state after save rejection', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'draft',
      policy_version: 7,
      monthly_budget_limit: 100,
      policy: { monthly_budget: 100 }
    });
    mocks.savePolicy.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_POLICY_VERSION_CONFLICT',
      details: 'Internal SQL statement: update loyalty_policy_versions',
      hint: 'Refresh transaction snapshot'
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

    const monthlyBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('La configuración cambió en otra sesión. Recarga antes de guardar.');
    expect(screen.getByText('Borrador')).toBeInTheDocument();
    expect(monthlyBudget).toHaveValue(250);
    expect(screen.getByText(/Presupuesto del mes/)).toHaveTextContent('$0.00 / $100.00');
    expect(screen.queryByText(/Internal SQL statement|Refresh transaction snapshot/)).not.toBeInTheDocument();
  });

  it.each([
    ['LOYALTY_POLICY_NUMBER_INVALID', 'Revisa los campos numéricos'],
    ['LOYALTY_POLICY_VALUE_OUT_OF_RANGE', 'fuera de los límites permitidos'],
    ['LOYALTY_POLICY_TIER_INVALID', 'estrictamente ascendentes'],
    ['LOYALTY_POLICY_EXCLUSIONS_INVALID', 'cada una admite hasta 500 elementos']
  ])('maps the P0001 domain cause %s to a safe explanation', async (domainMessage, expectedMessage) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: {} });
    mocks.savePolicy.mockRejectedValue({
      code: 'P0001', message: domainMessage, details: 'database detail', hint: 'sql hint'
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);
    await user.click(await screen.findByRole('button', { name: 'Guardar política' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedMessage);
    expect(screen.queryByText(/database detail|sql hint/)).not.toBeInTheDocument();
  });

  it('maps P0001 version conflicts during lifecycle transitions without changing program state', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'wallet-transition-conflict') });
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'draft',
      policy_version: 4,
      monthly_budget_used: 0,
      policy: {
        issuance_enabled: true,
        redemption_enabled: false,
        monthly_budget: 250,
        maximum_reward_per_sale: 500,
        expiry_days: 180,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ]
      }
    });
    mocks.transitionProgram.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_POLICY_VERSION_CONFLICT',
      details: 'Conflicting persistence record',
      hint: 'SQL-specific hint'
    });

    render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);
    await user.click(await screen.findByRole('button', { name: 'Activar monedero' }));
    const dialog = await screen.findByRole('dialog', { name: 'Activar monedero' });
    await user.type(within(dialog).getByLabelText(/Escribe ACTIVAR MONEDERO/), 'ACTIVAR MONEDERO');
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar cambio' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('La configuración cambió en otra sesión. Recarga antes de guardar.');
    expect(screen.getByText('Borrador')).toBeInTheDocument();
    expect(screen.queryByText(/Conflicting persistence record|SQL-specific hint/)).not.toBeInTheDocument();
    expect(mocks.transitionProgram).toHaveBeenCalledWith(expect.objectContaining({ transition: 'activate' }));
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

  it.each(['draft', 'active', 'suspended'])(
    'shows the permanent non-editable credit exclusion note in %s state and saves policy without extra fields',
    async (programStatus) => {
      const user = userEvent.setup();
      const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
      mocks.getPolicy.mockResolvedValue({
        success: true,
        program_status: programStatus,
        policy_version: 2,
        account_count: 0,
        spendable_balance_total: 0,
        deficit_balance_total: 0,
        monthly_budget_used: 0,
        monthly_budget_limit: 200,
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
          monthly_budget: 200,
          maximum_reward_per_sale: 500,
          issuance_enabled: true,
          redemption_enabled: true,
          excluded_product_ids: [],
          excluded_category_ids: [],
          excluded_laboratory_ids: []
        }
      });
      mocks.savePolicy.mockResolvedValue({ success: true, program_status: programStatus, policy_version: 3, policy: {} });

      render(<PharmacyWalletSettings licenseKey="license-1" captureSettingsAction={captureSettingsAction} />);

      const note = await screen.findByText('Las compras a crédito y sus abonos no generan saldo en el monedero.');
      const noteContainer = note.closest('[role="note"]');
      expect(noteContainer).toBeInTheDocument();
      expect(within(noteContainer).getByText('Ventas fiadas')).toBeInTheDocument();
      expect(noteContainer).toHaveClass('ui-alert--info');
      expect(within(noteContainer).queryByRole('checkbox')).not.toBeInTheDocument();
      expect(within(noteContainer).queryByRole('switch')).not.toBeInTheDocument();
      expect(screen.getAllByRole('checkbox')).toHaveLength(2);

      await user.click(screen.getByRole('button', { name: 'Guardar política' }));
      await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledTimes(1));
      const savedPayload = mocks.savePolicy.mock.calls[0][0].policy;
      expect(Object.keys(savedPayload).sort()).toEqual([
        'excluded_category_ids',
        'excluded_laboratory_ids',
        'excluded_product_ids',
        'expiry_days',
        'issuance_enabled',
        'margin_tiers',
        'maximum_redemption_percent',
        'maximum_reward_per_sale',
        'minimum_available_balance',
        'monthly_budget',
        'redemption_enabled',
        'reference_reward_rate_percent'
      ]);
    }
  );
});
