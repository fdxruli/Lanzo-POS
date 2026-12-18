// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const state = vi.hoisted(() => ({
  app: null,
  settingsAccess: null,
  loyaltyAccess: null
}));

vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(state.app)
}));

vi.mock('../../services/auth/useSettingsAccess', () => ({
  useSettingsAccess: () => state.settingsAccess,
  useSettingsActionGuard: () => vi.fn(() => ({ assertCurrent: vi.fn() }))
}));

vi.mock('../../services/auth/pharmacyLoyaltyAccess', () => ({
  evaluatePharmacyLoyaltyAccess: ({ settingsAccess }) => {
    const canManage = state.settingsAccess.isAuthorizedActor
      && settingsAccess.canAccessSection('controls');
    return {
      ...state.loyaltyAccess,
      canManage,
      canEnter: state.loyaltyAccess.isEligible && canManage
    };
  }
}));

vi.mock('../../components/common/NoPermission', () => ({
  default: () => <section role="alert">Acceso denegado</section>
}));

vi.mock('../../components/settings/PharmacyWalletSettings', () => ({
  default: ({ licenseKey, contextKey }) => (
    <section data-testid="wallet-panel" data-license-key={licenseKey} data-context-key={contextKey}>
      Monedero de farmacia
    </section>
  )
}));

import PharmacyLoyaltyPage from '../PharmacyLoyaltyPage';

const renderDirectRoute = () => render(
  <MemoryRouter initialEntries={['/fidelizacion']}>
    <Routes>
      <Route path="/fidelizacion" element={<PharmacyLoyaltyPage />} />
    </Routes>
  </MemoryRouter>
);

afterEach(cleanup);

beforeEach(() => {
  state.app = {
    appStatus: 'ready',
    licenseDetails: { license_key: 'license-current', valid: true, plan_code: 'pro_monthly' },
    companyProfile: { business_type: ['farmacia'] }
  };
  state.settingsAccess = {
    isAuthorizedActor: true,
    canAccessSection: vi.fn((section) => section === 'controls'),
    actorKey: 'staff:staff-a',
    generation: 4,
    runtimeSnapshot: {
      tenant: { opaqueId: 'tenant-a', databaseName: 'tenant-a', generation: 2 }
    }
  };
  state.loyaltyAccess = { isEligible: true, canManage: true, canEnter: true };
});

describe('PharmacyLoyaltyPage direct route protection', () => {
  it('shows Fidelización and reuses the existing pharmacy wallet with the current license context', async () => {
    renderDirectRoute();

    expect(screen.getByRole('heading', { name: 'Fidelización' })).toBeInTheDocument();
    const wallet = await screen.findByTestId('wallet-panel');
    expect(wallet).toHaveAttribute('data-license-key', 'license-current');
    expect(wallet.getAttribute('data-context-key')).toContain('staff:staff-a');
  });

  it('denies direct URL access when the actor lacks settings_controls', () => {
    state.settingsAccess.canAccessSection = vi.fn(() => false);
    renderDirectRoute();

    expect(screen.getByRole('alert')).toHaveTextContent('Acceso denegado');
    expect(screen.queryByTestId('wallet-panel')).not.toBeInTheDocument();
  });

  it('denies direct URL access when the session is blocked or revoked', () => {
    state.settingsAccess.isAuthorizedActor = false;
    renderDirectRoute();

    expect(screen.getByRole('alert')).toHaveTextContent('Acceso denegado');
    expect(screen.queryByTestId('wallet-panel')).not.toBeInTheDocument();
  });

  it('shows an informative state and no wallet data when the current license is ineligible', () => {
    state.loyaltyAccess = { isEligible: false, canManage: true, canEnter: false };
    renderDirectRoute();

    expect(screen.getByRole('heading', { name: 'Monedero de farmacia no disponible' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Farmacia Pro Cloud vigente');
    expect(screen.queryByTestId('wallet-panel')).not.toBeInTheDocument();
  });
});
