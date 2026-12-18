// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getPolicy: vi.fn(), savePolicy: vi.fn() }));

vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({
  getLoyaltyProgramPolicy: (...args) => mocks.getPolicy(...args),
  saveLoyaltyProgramPolicy: (...args) => mocks.savePolicy(...args)
}));

import PharmacyWalletSettings from '../PharmacyWalletSettings';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
    expect(screen.queryByRole('button', { name: /activar/i })).not.toBeInTheDocument();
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
});
