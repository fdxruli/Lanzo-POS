import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantRuntime = vi.hoisted(() => ({
  readiness: { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a', generation: 3 } }
}));

vi.mock('../db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: () => tenantRuntime.readiness
}));

import { evaluatePharmacyLoyaltyAccess } from './pharmacyLoyaltyAccess';

const cloudLicense = (overrides = {}) => ({
  license_key: 'license-a',
  valid: true,
  plan_code: 'pro_monthly',
  features: {
    cloud_pos_sync: true,
    cloud_sales_sync_base: true,
    cloud_cash_sync: true,
    cloud_sales_cashier: true
  },
  ...overrides
});

const pharmacyProfile = { business_type: ['farmacia'] };
const settingsAccess = (canManage = true) => ({
  isAuthorizedActor: true,
  canAccessSection: vi.fn((section) => section === 'controls' && canManage)
});

const evaluate = ({
  licenseDetails = cloudLicense(),
  companyProfile = pharmacyProfile,
  appStatus = 'ready',
  licenseStatus = 'active',
  licenseValidation = null,
  gracePeriodEnds = null,
  access = settingsAccess()
} = {}) => evaluatePharmacyLoyaltyAccess({
  licenseDetails,
  companyProfile,
  appStatus,
  licenseStatus,
  licenseValidation,
  gracePeriodEnds,
  settingsAccess: access
});

describe('Farmacia Pro Cloud Fidelización access', () => {
  beforeEach(() => {
    tenantRuntime.readiness = {
      ready: true,
      runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a', generation: 3 }
    };
  });

  it('allows an authorized actor with the existing settings_controls permission', () => {
    expect(evaluate()).toMatchObject({ isEligible: true, canManage: true, canEnter: true });
  });

  it.each([
    ['Free plan', cloudLicense({ plan_code: 'free' }), pharmacyProfile, 'ready'],
    ['Local capabilities', cloudLicense({ features: { cloud_pos_sync: false } }), pharmacyProfile, 'ready'],
    ['non-pharmacy business', cloudLicense(), { business_type: ['abarrotes'] }, 'ready'],
    ['invalid license', cloudLicense({ valid: false }), pharmacyProfile, 'ready'],
    ['blocked license', cloudLicense({ status: 'revoked' }), pharmacyProfile, 'ready'],
    ['revoked store license status', cloudLicense(), pharmacyProfile, 'ready', 'revoked'],
    ['unready app session', cloudLicense(), pharmacyProfile, 'loading']
  ])('denies %s', (_label, licenseDetails, companyProfile, appStatus, licenseStatus = 'active') => {
    expect(evaluate({ licenseDetails, companyProfile, appStatus, licenseStatus }).canEnter).toBe(false);
  });

  it('does not let customers access substitute for settings_controls', () => {
    const access = settingsAccess(false);
    expect(evaluate({ access })).toMatchObject({
      isEligible: true,
      canManage: false,
      canEnter: false,
      reason: 'settings_controls_required'
    });
    expect(access.canAccessSection).toHaveBeenCalledWith('controls');
  });

  it('denies access when the tenant session is not ready', () => {
    tenantRuntime.readiness = { ready: false, runtime: null };
    expect(evaluate().canEnter).toBe(false);
  });
});
