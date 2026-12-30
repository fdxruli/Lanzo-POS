// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { createContext, useContext } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPolicy: vi.fn(), getCompatibility: vi.fn(), savePolicy: vi.fn(), transitionProgram: vi.fn(), resolveExclusions: vi.fn(), searchExclusions: vi.fn()
}));

vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({
  getLoyaltyProgramPolicy: (...args) => mocks.getPolicy(...args),
  getLoyaltyFin01Compatibility: (...args) => mocks.getCompatibility(...args),
  saveLoyaltyProgramPolicy: (...args) => mocks.savePolicy(...args),
  transitionLoyaltyProgram: (...args) => mocks.transitionProgram(...args)
}));

vi.mock('../../../services/salesCloud/loyaltyWalletExclusionCatalog', () => ({
  resolveLoyaltyExclusions: (...args) => mocks.resolveExclusions(...args),
  searchLoyaltyExclusionCatalog: (...args) => mocks.searchExclusions(...args)
}));

import MessageModal from '../../common/MessageModal';
import { getAdminUpdateDraftBlockReason } from '../../../pwa/adminUpdateSafety';
import PharmacyWalletSettings from '../PharmacyWalletSettings';

const completePolicy = (overrides = {}) => ({
  reference_reward_rate_percent: 2,
  margin_tiers: [
    { minimum_margin_percent: 15, reward_rate_percent: 1 },
    { minimum_margin_percent: 25, reward_rate_percent: 2 },
    { minimum_margin_percent: 40, reward_rate_percent: 3 }
  ],
  expiry_days: 180,
  minimum_available_balance: 10,
  maximum_redemption_percent: 20,
  monthly_budget: 0,
  maximum_reward_per_sale: 500,
  issuance_enabled: false,
  redemption_enabled: false,
  excluded_product_ids: [],
  excluded_category_ids: [],
  excluded_laboratory_ids: [],
  ...overrides
});

const confirmedSave = (overrides = {}, version = 3, status = 'draft') => ({
  success: true,
  program_status: status,
  policy_version: version,
  policy: completePolicy(overrides)
});

const settingsHandle = ({
  actorKey = 'staff:actor-a',
  sessionId = 'session-a',
  generation = 7,
  permissions = ['settings_controls'],
  authorizationExpiresAt = null,
  tenant = { opaqueId: 'tenant-a', databaseName: 'tenant_a', generation: 3 }
} = {}) => ({
  actorKey,
  sessionId,
  generation,
  permissions,
  authorizationExpiresAt,
  tenant,
  assertCurrent: vi.fn()
});

const WalletPropsContext = createContext({});
const WalletRoute = () => {
  const props = useContext(WalletPropsContext);
  return <><PharmacyWalletSettings {...props} /><MessageModal /></>;
};
const renderWallet = (props = {}) => {
  const router = createMemoryRouter([
    { path: '/', element: <WalletRoute /> },
    { path: '/next', element: <div>Otra sección</div> }
  ]);
  const withProps = (nextProps) => <WalletPropsContext.Provider value={nextProps}><RouterProvider router={router} /></WalletPropsContext.Provider>;
  const view = render(withProps(props));
  return { ...view, router, rerenderWallet: (nextProps) => view.rerender(withProps(nextProps)) };
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  mocks.searchExclusions.mockImplementation(async ({ entityType, query }) => ({
    source: 'cloud', verified: true, entityType, query, pageSize: 25,
    filters: { categoryId: null, laboratoryId: null, status: null },
    cursorReset: false, hasMore: false, nextCursor: null,
    items: query ? [{ id: 'cloud-product-1', name: 'Producto encontrado', status: 'active', selectable: true }] : []
  }));
  mocks.resolveExclusions.mockImplementation(async ({ idsByType }) => ({
    source: 'cloud', verified: true,
    itemsByType: Object.fromEntries(Object.entries(idsByType).map(([type, ids]) => [type, ids.map((storedId) => ({
      storedId, canonicalId: storedId, name: `Nombre ${storedId}`, status: 'active', identitySource: 'cloud'
    }))]))
  }));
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
      budget_timezone: zone, business_timezone: business, policy: completePolicy() });
    renderWallet({ licenseKey: "license-1", captureSettingsAction: () => ({ assertCurrent: vi.fn() })  });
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
      policy: completePolicy({
        reference_reward_rate_percent: 2,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ],
        expiry_days: 180, minimum_available_balance: 10, maximum_redemption_percent: 20,
        monthly_budget: 0, maximum_reward_per_sale: 500, issuance_enabled: true,
        redemption_enabled: true, excluded_product_ids: [], excluded_category_ids: [], excluded_laboratory_ids: []
      })
    });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ ...completePolicy(), monthly_budget: 250 }));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });
    expect(await screen.findByText('Borrador')).toBeInTheDocument();
    const activate = screen.getByRole('button', { name: 'Activar monedero' });
    expect(activate).toBeDisabled();
    expect(activate).toHaveAttribute('aria-describedby', 'pharmacy-wallet-activation-readiness');
    expect(screen.getByText(/La acumulación requiere un presupuesto mensual mayor que cero/)).toBeInTheDocument();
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

  it('keeps lifecycle actions separate from a dirty policy until the versioned save is confirmed', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 4, monthly_budget_used: 0,
      policy: completePolicy({ issuance_enabled: true, monthly_budget: 250 })
    });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ issuance_enabled: true, monthly_budget: 300 }, 5));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });
    const activate = await screen.findByRole('button', { name: 'Activar monedero' });
    expect(activate).toBeEnabled();
    const budget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '300');
    expect(await screen.findByText(/todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(activate).toBeDisabled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    expect(await screen.findByText(/Política guardada en la versión 5/)).toBeInTheDocument();
    expect(screen.queryByText(/todavía no están guardados en Cloud/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Activar monedero' })).toBeEnabled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it.each([
    ['150', 'rangeOverflow'],
    ['-1', 'rangeUnderflow']
  ])('shows accessible feedback and blocks saving a reference rate of %s', async (value, constraint) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.savePolicy.mockResolvedValue(confirmedSave());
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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.savePolicy.mockResolvedValue(confirmedSave());

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
      policy: completePolicy({
        excluded_product_ids: ['server-med'],
        excluded_category_ids: ['category-001'],
        excluded_laboratory_ids: ['laboratory-001']
      })
    });
    mocks.savePolicy.mockResolvedValue(confirmedSave({
      excluded_product_ids: ['server-med'],
      excluded_category_ids: ['category-001'],
      excluded_laboratory_ids: ['laboratory-001']
    }));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findByText('server-med')).toBeInTheDocument();
    expect(screen.getByText('category-001')).toBeInTheDocument();
    expect(screen.getByText('laboratory-001')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Productos excluidos' })).not.toBeInTheDocument();
    const monthlyBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        excluded_product_ids: ['server-med'],
        excluded_category_ids: ['category-001'],
        excluded_laboratory_ids: ['laboratory-001']
      })
    })));
  });

  it('preserves exactly 500 historical occurrences in the versioned payload', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    const productIds = Array.from({ length: 500 }, (_, index) => `med-${String(index + 1).padStart(3, '0')}`);
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2,
      policy: completePolicy({ excluded_product_ids: productIds }) });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ excluded_product_ids: productIds }));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 500/500');
    const save = screen.getByRole('button', { name: 'Guardar política' });
    expect(save).toBeEnabled();
    fireEvent.submit(save.closest('form'));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledTimes(1));
    expect(mocks.savePolicy.mock.calls[0][0].policy.excluded_product_ids).toEqual(productIds);
  });

  it('lets the operator remove one stored occurrence explicitly before save', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 2,
      policy: completePolicy({ excluded_product_ids: ['med-001', 'med-001'] })
    });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ excluded_product_ids: ['med-001'] }));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findAllByRole('button', { name: /Retirar ocurrencia \d+ de producto/ })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /Retirar ocurrencia 1 de producto/ }));
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 1/500');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({ excluded_product_ids: ['med-001'] })
    })));
  });

  it('explains that an initial draft needs a saved policy before activation', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 0,
      policy: completePolicy({ issuance_enabled: false, redemption_enabled: false })
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
      policy: completePolicy({
        issuance_enabled: true, redemption_enabled: true,
        monthly_budget: 250, maximum_reward_per_sale: 500, expiry_days: 180,
        margin_tiers: [
          { minimum_margin_percent: 15, reward_rate_percent: 1 },
          { minimum_margin_percent: 25, reward_rate_percent: 2 },
          { minimum_margin_percent: 40, reward_rate_percent: 3 }
        ],
        maximum_redemption_percent: 20
      })
    });
    mocks.getCompatibility.mockResolvedValue({
      effective: false, activeProtocol: 1, serverStatus: 'UPDATE_REQUIRED',
      reason: 'QA_PILOT_NOT_ENABLED', capabilityAdvertised: false, endpointsAvailable: false
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
      policy: completePolicy({ issuance_enabled: true, monthly_budget: 250, maximum_reward_per_sale: 250,
        expiry_days: 180, margin_tiers: [{ minimum_margin_percent: 15, reward_rate_percent: 1 }, { minimum_margin_percent: 25, reward_rate_percent: 2 }, { minimum_margin_percent: 40, reward_rate_percent: 3 }] })
    });
    mocks.getCompatibility.mockRejectedValue(new Error('FIN01 discovery unavailable'));

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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
      policy: completePolicy({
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
      })
    });
    mocks.transitionProgram.mockResolvedValue({
      success: true, transition: 'activate', program_status: 'active', policy_version: 4
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });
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

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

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

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findByRole('status')).toHaveTextContent('ya no cumple los requisitos de Farmacia Pro Cloud');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Sensitive SQL|Internal server hint/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
  });

  it('treats a P0001 pharmacy eligibility loss as unavailable during compatibility discovery', async () => {
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.getCompatibility.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED',
      details: 'Restricted entitlement detail',
      hint: 'Internal compatibility hint'
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findByRole('status')).toHaveTextContent('ya no cumple los requisitos de Farmacia Pro Cloud');
    expect(screen.queryByText(/Restricted entitlement|Internal compatibility hint/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
  });

  it('preserves a conflicted draft until the operator explicitly reloads the current policy', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValueOnce({
      success: true,
      program_status: 'draft',
      policy_version: 7,
      monthly_budget_limit: 100,
      policy: completePolicy({ monthly_budget: 100 })
    }).mockResolvedValueOnce({
      success: true,
      program_status: 'draft',
      policy_version: 8,
      monthly_budget_limit: 400,
      policy: completePolicy({ monthly_budget: 400 })
    });
    mocks.savePolicy.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_POLICY_VERSION_CONFLICT',
      details: 'Internal SQL statement: update loyalty_policy_versions',
      hint: 'Refresh transaction snapshot'
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    const monthlyBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('La configuración cambió en otra sesión. Recarga antes de guardar.');
    expect(screen.getByText('Borrador')).toBeInTheDocument();
    expect(monthlyBudget).toHaveValue(250);
    expect(screen.getByText(/Presupuesto del mes/)).toHaveTextContent('$0.00 / $100.00');
    expect(screen.queryByText(/Internal SQL statement|Refresh transaction snapshot/)).not.toBeInTheDocument();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Recargar política actual y descartar este borrador' }));
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(400));
    expect(screen.getByText('Versión 8')).toBeInTheDocument();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(2);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
  });

  it('preserves a pending draft and locks editing after another administrator closes the program', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({
      success: true,
      program_status: 'active',
      policy_version: 7,
      policy: completePolicy({ monthly_budget: 100, excluded_product_ids: ['historical-product-id'] })
    });
    mocks.savePolicy.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_PROGRAM_CLOSED',
      details: 'Sensitive PostgreSQL statement details',
      hint: 'Internal database hint'
    });

    const { router } = renderWallet({ licenseKey: 'license-1', captureSettingsAction });

    const monthlyBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Otro administrador cerró el programa. El borrador se conserva para revisión y ya no puede guardarse.'
    );
    expect(screen.getByText('Cerrado')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'El borrador tiene cambios sin guardar. El programa está cerrado: los cambios se conservan para revisión, pero no pueden guardarse.'
    );
    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    expect(monthlyBudget).toHaveValue(250);
    expect(monthlyBudget).toBeDisabled();
    expect(screen.getByText('historical-product-id', { selector: 'code' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Recargar política actual y descartar este borrador' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Sensitive PostgreSQL statement details|Internal database hint/)).not.toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    await act(async () => { await router.navigate('/next'); });
    expect(router.state.location.pathname).toBe('/');
    expect(await screen.findByText('¿Salir de la configuración del monedero?')).toBeInTheDocument();
    expect(screen.getByText(
      'El programa está cerrado. El borrador se conserva para revisión, pero no puede guardarse. Salir descartará el borrador.'
    )).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(router.state.location.pathname).toBe('/');
    expect(monthlyBudget).toHaveValue(250);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Consultar catálogo' }));
    const dialog = screen.getByRole('dialog', { name: 'Administrar exclusiones' });
    expect(within(dialog).getByText(/El programa está cerrado/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Retirar ocurrencia/ })).not.toBeInTheDocument();

    fireEvent.submit(screen.getByRole('button', { name: 'Guardar política' }).closest('form'));
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['clic en Buscar', async (user, search) => user.click(within(search.closest('[role="dialog"]')).getByRole('button', { name: 'Buscar' }))],
    ['Enter', async (user, search) => user.type(search, '{Enter}')]
  ])('la búsqueda por %s conserva el borrador y no guarda la política', async (_method, submitSearch) => {
    const user = userEvent.setup();
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'active', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    renderWallet({ licenseKey: 'license-1', captureSettingsAction: () => ({ assertCurrent: vi.fn() }) });
    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog', { name: 'Administrar exclusiones' });
    const search = within(dialog).getByRole('searchbox', { name: 'Buscar productos' });
    await user.type(search, 'amoxicilina');
    await submitSearch(user, search);

    expect(await within(dialog).findByText('Producto encontrado')).toBeInTheDocument();
    expect(mocks.searchExclusions).toHaveBeenCalledWith(expect.objectContaining({ query: 'amoxicilina' }));
    expect(mocks.savePolicy).toHaveBeenCalledTimes(0);
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    expect(budget).toHaveValue(150);
    expect(screen.getByText(/Hay cambios en el borrador que todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(screen.queryByText(/Política guardada en la versión/)).not.toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
  });

  it('a submit de búsqueda propagado desde el portal no guarda, pero el submit directo del formulario principal sí', async () => {
    const user = userEvent.setup();
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'active', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ monthly_budget: 150 }, 8, 'active'));
    renderWallet({ licenseKey: 'license-1', captureSettingsAction: () => ({ assertCurrent: vi.fn() }) });
    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    const exclusionsTrigger = screen.getByRole('button', { name: 'Administrar exclusiones' });
    await user.click(exclusionsTrigger);
    const dialog = await screen.findByRole('dialog', { name: 'Administrar exclusiones' });
    const search = within(dialog).getByRole('searchbox', { name: 'Buscar productos' });
    await user.type(search, 'amoxicilina');
    const searchForm = search.closest('form');
    fireEvent.submit(searchForm);

    expect(await within(dialog).findByText('Producto encontrado')).toBeInTheDocument();
    expect(mocks.savePolicy).toHaveBeenCalledTimes(0);
    expect(budget).toHaveValue(150);
    expect(screen.getByText('Versión 7')).toBeInTheDocument();

    fireEvent.submit(budget.closest('form'));
    await waitFor(() => expect(mocks.savePolicy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Versión 8')).toBeInTheDocument());
    expect(budget).toHaveValue(150);
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
  });

  it('revoca la configuración ante POS_PERMISSION_DENIED aunque el actor local siga vigente y descarta respuestas tardías', async () => {
    const user = userEvent.setup();
    const assertCurrent = vi.fn();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent }));
    let resolvePendingSearch;
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'active', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    mocks.searchExclusions.mockImplementationOnce(() => new Promise((resolve) => { resolvePendingSearch = resolve; }));
    mocks.savePolicy.mockRejectedValue(Object.assign(new Error('POS_PERMISSION_DENIED:settings_controls'), {
      code: 'POS_PERMISSION_DENIED:settings_controls'
    }));
    renderWallet({ licenseKey: 'license-1', captureSettingsAction });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    const exclusionsTrigger = screen.getByRole('button', { name: 'Administrar exclusiones' });
    await user.click(exclusionsTrigger);
    await waitFor(() => expect(resolvePendingSearch).toBeTypeOf('function'));
    const policyForm = budget.closest('form');
    fireEvent.submit(policyForm);

    expect(await screen.findByRole('alert')).toHaveTextContent(/ya no tiene permiso para controlar esta configuración/i);
    expect(screen.queryByText('POS_PERMISSION_DENIED:settings_controls')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Administrar exclusiones' })).not.toBeInTheDocument();
    expect(assertCurrent).toHaveBeenCalled();
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);

    fireEvent.submit(policyForm);
    await user.click(exclusionsTrigger);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.searchExclusions).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePendingSearch({
        source: 'cloud', verified: true, entityType: 'product', query: '', pageSize: 25,
        filters: { categoryId: null, laboratoryId: null, status: null }, cursorReset: false,
        hasMore: false, nextCursor: null,
        items: [{ id: 'late-product', name: 'Resultado tardío no autorizado', status: 'active', selectable: true }]
      });
    });
    expect(screen.queryByText('Resultado tardío no autorizado')).not.toBeInTheDocument();
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['LOYALTY_POLICY_NUMBER_INVALID', 'Revisa los campos numéricos'],
    ['LOYALTY_POLICY_VALUE_OUT_OF_RANGE', 'fuera de los límites permitidos'],
    ['LOYALTY_POLICY_TIER_INVALID', 'estrictamente ascendentes'],
    ['LOYALTY_POLICY_EXCLUSIONS_INVALID', 'cada una admite hasta 500 elementos']
  ])('maps the P0001 domain cause %s to a safe explanation', async (domainMessage, expectedMessage) => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.savePolicy.mockRejectedValue({
      code: 'P0001', message: domainMessage, details: 'database detail', hint: 'sql hint'
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });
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
      policy: completePolicy({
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
      })
    });
    mocks.transitionProgram.mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_POLICY_VERSION_CONFLICT',
      details: 'Conflicting persistence record',
      hint: 'SQL-specific hint'
    });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });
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
      policy: completePolicy({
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
      })
      });

    renderWallet({ licenseKey: "license-1", captureSettingsAction: captureSettingsAction  });

    expect(await screen.findByRole('alert')).toHaveTextContent('Verifica tu conexión');
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reintentar consulta' }));

    expect(await screen.findByText('Borrador')).toBeInTheDocument();
    expect(screen.getByLabelText('Saldo mínimo disponible para usar ($)')).toHaveValue(5);
  });

  it('clears previous license data and releases its PWA guard when a new context loads', async () => {
    const user = userEvent.setup();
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
      policy: completePolicy({ minimum_available_balance: 10 })
    };
    mocks.getPolicy.mockResolvedValueOnce(firstPolicy).mockReturnValueOnce(new Promise(() => {}));
    const view = renderWallet({ licenseKey: 'license-1', contextKey: 'tenant-a:license-1', captureSettingsAction });
    expect(await screen.findByText('Versión 7')).toBeInTheDocument();
    const previousBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(previousBudget);
    await user.type(previousBudget, '250');
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    view.rerenderWallet({ licenseKey: 'license-2', contextKey: 'tenant-b:license-2', captureSettingsAction });

    await waitFor(() => expect(getAdminUpdateDraftBlockReason()).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent(/Verificando el contexto|Consultando configuración cloud/);
    expect(screen.queryByText('Versión 7')).not.toBeInTheDocument();
    expect(screen.queryByText(/3 cuentas/)).not.toBeInTheDocument();
  });

  it('does not let a late save confirmation from tenant A replace tenant B policy', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    let confirmOldSave;
    mocks.getPolicy.mockResolvedValueOnce({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    }).mockResolvedValueOnce({
      success: true, program_status: 'draft', policy_version: 9,
      policy: completePolicy({ monthly_budget: 400 })
    });
    mocks.savePolicy.mockImplementation(() => new Promise((resolve) => { confirmOldSave = resolve; }));

    const view = renderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });
    const oldBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(oldBudget);
    await user.type(oldBudget, '250');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(confirmOldSave).toBeTypeOf('function'));

    view.rerenderWallet({ licenseKey: 'license-b', contextKey: 'tenant-b:license-b', captureSettingsAction });
    expect(screen.getByRole('status')).toHaveTextContent(/Verificando el contexto|Consultando configuración cloud/);
    await screen.findByText('Versión 9');

    confirmOldSave(confirmedSave({ monthly_budget: 250 }, 8));
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(400));
    expect(screen.getByText('Versión 9')).toBeInTheDocument();
    expect(screen.queryByText('Versión 8')).not.toBeInTheDocument();
    expect(screen.queryByText(/Política guardada en la versión 8/)).not.toBeInTheDocument();
  });

  it('preserves a dirty draft when the capture callback refreshes with the same effective authority', async () => {
    const user = userEvent.setup();
    const handle = settingsHandle({ authorizationExpiresAt: '2026-12-30T10:00:00.000Z' });
    const captureSettingsAction = vi.fn(() => handle);
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    const view = renderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction
    });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    const refreshedHandle = settingsHandle({ authorizationExpiresAt: '2027-01-06T10:00:00.000Z' });
    const refreshedCapture = vi.fn(() => refreshedHandle);
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: refreshedCapture
    });

    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(screen.getByText(/Hay cambios en el borrador que todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(handle.assertCurrent).toHaveBeenCalled();
    expect(refreshedHandle.assertCurrent).toHaveBeenCalled();
  });

  it('keeps a pending save alive across same-authority revalidation and accepts its Cloud confirmation', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => settingsHandle());
    let confirmSave;
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    mocks.savePolicy.mockImplementation(() => new Promise((resolve) => { confirmSave = resolve; }));
    const view = renderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction
    });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(confirmSave).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    const refreshedCapture = vi.fn(() => settingsHandle());
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: refreshedCapture
    });

    expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);

    await act(async () => confirmSave(confirmedSave({ monthly_budget: 150 }, 8)));

    expect(screen.getByText('Versión 8')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(screen.getByText(/Política guardada en la versión 8/)).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
  });

  it('preserves a dirty draft when replacement capture fails but the previous authority remains current', async () => {
    const user = userEvent.setup();
    const previousHandle = settingsHandle();
    const initialCapture = vi.fn(() => previousHandle);
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    const view = renderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: initialCapture
    });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    const transientCapture = vi.fn(() => { throw new Error('temporary actor bridge failure'); });
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: transientCapture
    });

    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(screen.getByText(/Hay cambios en el borrador que todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(previousHandle.assertCurrent).toHaveBeenCalledWith('settings_controls');
    expect(transientCapture).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/temporary actor bridge failure/)).not.toBeInTheDocument();
  });

  it('keeps a pending save through transient replacement capture failure and accepts its confirmation once', async () => {
    const user = userEvent.setup();
    const previousHandle = settingsHandle();
    const initialCapture = vi.fn(() => previousHandle);
    let confirmSave;
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    mocks.savePolicy.mockImplementation(() => new Promise((resolve) => { confirmSave = resolve; }));
    const view = renderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: initialCapture
    });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(confirmSave).toBeTypeOf('function'));

    const transientCapture = vi.fn(() => { throw new Error('temporary actor bridge failure'); });
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: transientCapture
    });
    expect(screen.getByRole('button', { name: 'Guardando…' })).toBeDisabled();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);

    await act(async () => confirmSave(confirmedSave({ monthly_budget: 150 }, 8)));

    expect(screen.getByText('Versión 8')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(screen.getByText(/Política guardada en la versión 8/)).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(previousHandle.assertCurrent).toHaveBeenCalledWith('settings_controls');
  });

  it('invalidates real authority revocation during replacement capture and ignores the old save response', async () => {
    const user = userEvent.setup();
    const permissionError = Object.assign(new Error('internal PostgreSQL detail'), {
      code: 'POS_PERMISSION_DENIED:settings_controls'
    });
    let revoked = false;
    const previousHandle = settingsHandle();
    previousHandle.assertCurrent.mockImplementation(() => {
      if (revoked) throw permissionError;
    });
    const initialCapture = vi.fn(() => previousHandle);
    let confirmSave;
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    mocks.savePolicy.mockImplementation(() => new Promise((resolve) => { confirmSave = resolve; }));
    const view = renderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: initialCapture
    });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(confirmSave).toBeTypeOf('function'));
    const assertionCountBeforeRevalidation = previousHandle.assertCurrent.mock.calls.length;
    revoked = true;
    const transientCapture = vi.fn(() => { throw new Error('temporary actor bridge failure'); });
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey: 'tenant-a:license-a:actor-a:g7', captureSettingsAction: transientCapture
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/ya no tiene permiso/i);
    expect(screen.queryByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Administrar exclusiones' })).not.toBeInTheDocument();
    await act(async () => confirmSave(confirmedSave({ monthly_budget: 150 }, 8)));
    expect(screen.queryByText('Versión 8')).not.toBeInTheDocument();
    expect(screen.queryByText(/internal PostgreSQL detail/)).not.toBeInTheDocument();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
    expect(transientCapture).toHaveBeenCalledTimes(1);
    expect(previousHandle.assertCurrent).toHaveBeenCalledTimes(assertionCountBeforeRevalidation + 1);
  });

  it('invalidates a pending save when effective actor authority changes even if the context key is reused', async () => {
    const user = userEvent.setup();
    let confirmOldSave;
    mocks.getPolicy.mockResolvedValueOnce({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    }).mockResolvedValueOnce({
      success: true, program_status: 'draft', policy_version: 10,
      policy: completePolicy({ monthly_budget: 400 })
    });
    mocks.savePolicy.mockImplementationOnce(() => new Promise((resolve) => { confirmOldSave = resolve; }));
    const firstCapture = vi.fn(() => settingsHandle());
    const contextKey = 'tenant-a:license-a:stable-context';
    const view = renderWallet({ licenseKey: 'license-a', contextKey, captureSettingsAction: firstCapture });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(confirmOldSave).toBeTypeOf('function'));

    const newAuthority = settingsHandle({ actorKey: 'staff:actor-b', sessionId: 'session-b', generation: 8 });
    view.rerenderWallet({
      licenseKey: 'license-a', contextKey, captureSettingsAction: vi.fn(() => newAuthority)
    });
    expect(await screen.findByText('Versión 10')).toBeInTheDocument();
    const newBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(newBudget);
    await user.type(newBudget, '450');

    await act(async () => confirmOldSave(confirmedSave({ monthly_budget: 150 }, 8)));

    expect(screen.getByText('Versión 10')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(450);
    expect(screen.getByText(/Hay cambios en el borrador que todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(2);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
  });

  it('ignores a successful save from the first A session after an A→B→A context cycle', async () => {
    const user = userEvent.setup();
    let resolveFirstASave;
    let readsForA = 0;
    mocks.getPolicy.mockImplementation(({ licenseKey }) => {
      if (licenseKey === 'license-a') {
        readsForA += 1;
        const version = readsForA === 1 ? 7 : 10;
        const monthlyBudget = readsForA === 1 ? 100 : 400;
        return Promise.resolve({
          success: true, program_status: 'draft', policy_version: version,
          policy: completePolicy({ monthly_budget: monthlyBudget })
        });
      }
      return Promise.resolve({
        success: true, program_status: 'draft', policy_version: 9,
        policy: completePolicy({ monthly_budget: 300 })
      });
    });
    mocks.savePolicy.mockImplementationOnce(() => new Promise((resolve) => { resolveFirstASave = resolve; }));
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    const view = renderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });

    const firstBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    expect(screen.getByText('Versión 7')).toBeInTheDocument();
    await user.clear(firstBudget);
    await user.type(firstBudget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(resolveFirstASave).toBeTypeOf('function'));

    view.rerenderWallet({ licenseKey: 'license-b', contextKey: 'tenant-b:license-b', captureSettingsAction });
    expect(await screen.findByText('Versión 9')).toBeInTheDocument();
    view.rerenderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });
    expect(await screen.findByText('Versión 10')).toBeInTheDocument();

    const currentBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(currentBudget);
    await user.type(currentBudget, '450');
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    await act(async () => {
      resolveFirstASave(confirmedSave({ monthly_budget: 150 }, 8));
    });

    expect(screen.getByText('Versión 10')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(450);
    expect(screen.getByText(/Hay cambios en el borrador que todavía no están guardados en Cloud/)).toBeInTheDocument();
    expect(screen.queryByText(/Política guardada en la versión 8/)).not.toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(3);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it('ignores an authority rejection from the first A session after returning to A', async () => {
    const user = userEvent.setup();
    let rejectFirstASave;
    let readsForA = 0;
    mocks.getPolicy.mockImplementation(({ licenseKey }) => {
      if (licenseKey === 'license-a') {
        readsForA += 1;
        return Promise.resolve({
          success: true, program_status: 'draft', policy_version: readsForA === 1 ? 7 : 10,
          policy: completePolicy({ monthly_budget: readsForA === 1 ? 100 : 400 })
        });
      }
      return Promise.resolve({
        success: true, program_status: 'draft', policy_version: 9,
        policy: completePolicy({ monthly_budget: 300 })
      });
    });
    mocks.savePolicy.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirstASave = reject; }));
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    const view = renderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });

    const firstBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(firstBudget);
    await user.type(firstBudget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(rejectFirstASave).toBeTypeOf('function'));

    view.rerenderWallet({ licenseKey: 'license-b', contextKey: 'tenant-b:license-b', captureSettingsAction });
    expect(await screen.findByText('Versión 9')).toBeInTheDocument();
    view.rerenderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });
    expect(await screen.findByText('Versión 10')).toBeInTheDocument();
    const currentBudget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(currentBudget);
    await user.type(currentBudget, '450');

    await act(async () => {
      rejectFirstASave(Object.assign(new Error('POS_PERMISSION_DENIED:settings_controls'), {
        code: 'POS_PERMISSION_DENIED:settings_controls'
      }));
    });

    expect(screen.getByText('Versión 10')).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(450);
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Administrar exclusiones' })).toBeEnabled();
    expect(screen.queryByText(/ya no tiene permiso/i)).not.toBeInTheDocument();
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(3);
    expect(mocks.savePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it.each([
    ['guardar', 'captureSettingsAction'],
    ['guardar', 'assertCurrent'],
    ['suspender', 'captureSettingsAction'],
    ['suspender', 'assertCurrent']
  ])('invalida la configuración ante revocación en %s durante %s antes de RPC', async (operationType, failureStage) => {
    const user = userEvent.setup();
    const permissionError = Object.assign(new Error('POS_PERMISSION_DENIED:settings_controls'), {
      code: 'POS_PERMISSION_DENIED:settings_controls'
    });
    let actionCaptureCalls = 0;
    const assertCurrent = vi.fn(() => {
      if (failureStage === 'assertCurrent' && actionCaptureCalls === 2) throw permissionError;
    });
    const captureSettingsAction = vi.fn(() => {
      actionCaptureCalls += 1;
      if (failureStage === 'captureSettingsAction' && actionCaptureCalls === 2) throw permissionError;
      return { assertCurrent };
    });
    const status = operationType === 'suspender' ? 'active' : 'draft';
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: status, policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    renderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });
    await screen.findByText('Versión 7');

    if (operationType === 'guardar') {
      const budget = screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
      await user.clear(budget);
      await user.type(budget, '150');
      await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    } else {
      await user.click(screen.getByRole('button', { name: 'Suspender emisiones' }));
    }

    expect(await screen.findByRole('alert')).toHaveTextContent(/El actor ya no tiene permiso para controlar esta configuración/);
    expect(screen.queryByText(/POS_PERMISSION_DENIED:settings_controls/)).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar política' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Administrar exclusiones' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Suspender emisiones' })).not.toBeInTheDocument();
    expect(captureSettingsAction).toHaveBeenCalledTimes(2);
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
    expect(mocks.getPolicy).toHaveBeenCalledTimes(1);
  });

  it('keeps a non-authority capture failure recoverable without invalidating wallet controls', async () => {
    const user = userEvent.setup();
    let captureCalls = 0;
    const captureSettingsAction = vi.fn(() => {
      captureCalls += 1;
      if (captureCalls === 2) throw new Error('temporary actor bridge failure');
      return { assertCurrent: vi.fn() };
    });
    mocks.getPolicy.mockResolvedValue({
      success: true, program_status: 'draft', policy_version: 7,
      policy: completePolicy({ monthly_budget: 100 })
    });
    renderWallet({ licenseKey: 'license-a', contextKey: 'tenant-a:license-a', captureSettingsAction });
    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/La sesión o el permiso de configuración cambió/);
    expect(screen.getByRole('spinbutton', { name: 'Presupuesto mensual ($)' })).toHaveValue(150);
    expect(screen.getByRole('button', { name: 'Guardar política' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Administrar exclusiones' })).toBeEnabled();
    expect(screen.queryByText(/temporary actor bridge failure/)).not.toBeInTheDocument();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    expect(mocks.transitionProgram).not.toHaveBeenCalled();
  });

  it('guards dirty navigation and PWA updates, keeps cancelled edits, and releases after confirmed save', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.savePolicy.mockResolvedValue(confirmedSave({ monthly_budget: 300 }, 3));
    const { router } = renderWallet({ licenseKey: 'license-1', captureSettingsAction });

    const monthlyBudget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    await user.clear(monthlyBudget);
    await user.type(monthlyBudget, '300');
    await waitFor(() => expect(getAdminUpdateDraftBlockReason()).toContain('Guarda o descarta'));
    const unload = new Event('beforeunload', { cancelable: true });
    fireEvent(window, unload);
    expect(unload.defaultPrevented).toBe(true);

    await act(async () => { await router.navigate('/next'); });
    expect(router.state.location.pathname).toBe('/');
    expect(await screen.findByText('¿Salir de la configuración del monedero?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(router.state.location.pathname).toBe('/');
    expect(monthlyBudget).toHaveValue(300);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    expect(await screen.findByText(/Política guardada en la versión 3/)).toBeInTheDocument();
    await waitFor(() => expect(getAdminUpdateDraftBlockReason()).toBeNull());
  });

  it('keeps the navigation and PWA guard after network failure and OCC conflict', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.savePolicy.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce({ code: 'P0001', message: 'LOYALTY_POLICY_VERSION_CONFLICT' });
    renderWallet({ licenseKey: 'license-1', captureSettingsAction });

    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '300');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Verifica tu conexión/);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/cambió en otra sesión/);
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
    expect(budget).toHaveValue(300);
  });


  it('keeps navigation and PWA updates blocked while the Cloud save is pending', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    mocks.savePolicy.mockReturnValue(new Promise(() => {}));
    renderWallet({ licenseKey: 'license-1', captureSettingsAction });
    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '300');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    const saveForm = screen.getByRole('button', { name: 'Guardando…' }).closest('form');
    await waitFor(() => expect(saveForm).toHaveAttribute('aria-busy', 'true'));
    expect(getAdminUpdateDraftBlockReason()).not.toBeNull();
  });

  it('allows an explicit discard to leave without persisting the wallet draft', async () => {
    const user = userEvent.setup();
    const captureSettingsAction = vi.fn(() => ({ assertCurrent: vi.fn() }));
    mocks.getPolicy.mockResolvedValue({ success: true, program_status: 'draft', policy_version: 2, policy: completePolicy() });
    const { router } = renderWallet({ licenseKey: 'license-1', captureSettingsAction });
    const budget = await screen.findByRole('spinbutton', { name: 'Presupuesto mensual ($)' });
    await user.clear(budget);
    await user.type(budget, '300');
    await act(async () => { await router.navigate('/next'); });
    await user.click(await screen.findByRole('button', { name: 'Descartar y salir' }));
    expect(await screen.findByText('Otra sección')).toBeInTheDocument();
    expect(mocks.savePolicy).not.toHaveBeenCalled();
    await waitFor(() => expect(getAdminUpdateDraftBlockReason()).toBeNull());
  });

});
