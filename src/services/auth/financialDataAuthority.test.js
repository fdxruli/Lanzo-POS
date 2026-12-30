import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantRuntime = vi.hoisted(() => ({
  readiness: { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a', generation: 3 } }
}));

vi.mock('../db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: () => tenantRuntime.readiness
}));

import {
  FINANCIAL_DATA_AUTHORITY,
  assertFinancialAuthorityScopeCurrent,
  isSameFinancialAuthorityScope,
  resolveFinancialDataAuthority
} from './financialDataAuthority';

const makeState = (overrides = {}) => ({
  appStatus: 'ready',
  licenseDetails: {
    license_key: 'license-a',
    valid: true,
    plan_code: 'free_trial',
    features: {
      cloud_pos_sync: false,
      cloud_sales_cashier: false,
      cloud_sales_credit: false,
      cloud_cash_sync: false
    }
  },
  ...overrides
});

describe('resolveFinancialDataAuthority', () => {
  beforeEach(() => {
    tenantRuntime.readiness = {
      ready: true,
      runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a', generation: 3 }
    };
  });

  it('grants Local only to an effective Free license with explicit disabled Cloud capabilities', () => {
    expect(resolveFinancialDataAuthority({ state: makeState() })).toMatchObject({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.LOCAL,
      scope: {
        licenseKey: 'license-a',
        planCode: 'free_trial',
        capabilities: {
          cloud_sales_cashier: false,
          cloud_sales_credit: false,
          cloud_cash_sync: false
        }
      }
    });
  });

  it.each([
    ['missing capability', makeState({
      licenseDetails: {
        license_key: 'license-a', valid: true, plan_code: 'free_trial',
        features: { cloud_sales_cashier: false, cloud_sales_credit: false }
      }
    })],
    ['unknown plan', makeState({
      licenseDetails: { license_key: 'license-a', valid: true, plan_code: 'custom', features: { cloud_pos_sync: false, cloud_cash_sync: false } }
    })],
    ['invalid license', makeState({
      licenseDetails: { license_key: 'license-a', valid: false, plan_code: 'free_trial', features: { cloud_pos_sync: false, cloud_cash_sync: false } }
    })],
    ['suspended license status', makeState({
      licenseStatus: 'LICENSE_SUSPENDED'
    })],
    ['license plan block', makeState({
      licenseStatus: 'PLAN_DOWNGRADE_DEVICE_LIMIT'
    })],
    ['administratively blocked lifecycle', makeState({
      licenseDetails: {
        ...makeState().licenseDetails,
        effective_lifecycle_validation: { lifecycle_state: 'administratively_blocked' }
      }
    })],
    ['expired license', makeState({
      licenseDetails: {
        license_key: 'license-a', valid: true, expires_at: '2020-01-01T00:00:00.000Z', plan_code: 'free_trial',
        features: { cloud_sales_cashier: false, cloud_sales_credit: false, cloud_cash_sync: false }
      }
    })]
  ])('leaves %s without financial authority', (_label, state) => {
    expect(resolveFinancialDataAuthority({ state })).toMatchObject({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE
    });
  });

  it('grants Cloud only when the caller establishes an effective Cloud capability', () => {
    const state = makeState({
      licenseDetails: {
        license_key: 'license-a', valid: true, plan_code: 'pro_monthly',
        features: { cloud_pos_sync: true, cloud_cash_sync: true }
      }
    });

    expect(resolveFinancialDataAuthority({ state, cloudEligible: true })).toMatchObject({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.CLOUD
    });
  });

  it('preserves the explicitly authorized Free Shadow sync contract without granting Cloud cashier authority', () => {
    const state = makeState({
      licenseDetails: {
        ...makeState().licenseDetails,
        features: {
          cloud_pos_sync: true,
          cloud_sales_sync_base: true,
          cloud_sales_cashier: false,
          cloud_sales_credit: false,
          cloud_cash_sync: false
        }
      }
    });

    expect(resolveFinancialDataAuthority({ state })).toMatchObject({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.LOCAL
    });
  });

  it('requires the active tenant runtime and treats tenant generation changes as stale', () => {
    const captured = resolveFinancialDataAuthority({ state: makeState() });
    tenantRuntime.readiness = { ready: false, runtime: null };

    expect(resolveFinancialDataAuthority({ state: makeState() }).dataAuthority)
      .toBe(FINANCIAL_DATA_AUTHORITY.UNAVAILABLE);
    expect(isSameFinancialAuthorityScope(captured, resolveFinancialDataAuthority({
      state: makeState(),
      cloudEligible: false
    }))).toBe(false);
    expect(() => assertFinancialAuthorityScopeCurrent(
      captured,
      resolveFinancialDataAuthority({ state: makeState() }),
      'TEST_AUTHORITY_STALE'
    )).toThrow('La autoridad financiera cambió durante la operación.');
  });
});
