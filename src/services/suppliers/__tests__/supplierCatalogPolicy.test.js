import { describe, expect, it } from 'vitest';
import { evaluateSupplierCatalogAccess, SUPPLIER_ACCESS_CODES } from '../supplierCatalogPolicy';

const adminRuntime = (overrides = {}) => ({
  status: 'granted', actorType: 'admin', actorId: 'owner-1', actorKey: 'admin:owner-1',
  sessionId: 'session-1', deviceRef: 'device-1', generation: 4,
  tenant: { opaqueId: 'tenant-1', databaseName: 'LanzoDB_t_t_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', generation: 2 },
  ...overrides
});
const state = (overrides = {}) => ({
  currentDeviceRole: 'admin', currentAdminUser: { id: 'owner-1' }, appStatus: 'ready',
  licenseStatus: 'active', gracePeriodEnds: null,
  licenseDetails: { license_key: 'license-1', valid: true, is_entitled: true, plan_code: 'pro_monthly', status: 'active' },
  ...overrides
});

describe('supplier catalog authority', () => {
  it('requires a current administrator and active Pro license', () => {
    expect(evaluateSupplierCatalogAccess({ state: state(), runtimeSnapshot: adminRuntime(), runtimeCurrent: true })).toMatchObject({ allowed: true, actorKey: 'admin:owner-1' });
    expect(evaluateSupplierCatalogAccess({ state: state({ licenseDetails: { ...state().licenseDetails, plan_code: 'free_trial' } }), runtimeSnapshot: adminRuntime(), runtimeCurrent: true })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.LICENSE_REQUIRED });
    expect(evaluateSupplierCatalogAccess({ state: state({ licenseDetails: { ...state().licenseDetails, valid: false } }), runtimeSnapshot: adminRuntime(), runtimeCurrent: true })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.LICENSE_REQUIRED });
    expect(evaluateSupplierCatalogAccess({ state: state({ licenseStatus: 'expired', licenseDetails: { ...state().licenseDetails, valid: false } }), runtimeSnapshot: adminRuntime(), runtimeCurrent: true })).toMatchObject({ allowed: false });
  });

  it('rejects Staff, stale tenant snapshots, and sessions without device identity', () => {
    expect(evaluateSupplierCatalogAccess({ state: state({ currentDeviceRole: 'staff' }), runtimeSnapshot: adminRuntime({ actorType: 'staff' }), runtimeCurrent: true })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.ADMIN_REQUIRED });
    expect(evaluateSupplierCatalogAccess({ state: state(), runtimeSnapshot: adminRuntime(), runtimeCurrent: false })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.ACTOR_REQUIRED });
    expect(evaluateSupplierCatalogAccess({ state: state(), runtimeSnapshot: adminRuntime({ deviceRef: null }), runtimeCurrent: true })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.ACTOR_REQUIRED });
    expect(evaluateSupplierCatalogAccess({ state: state({ currentAdminUser: { id: 'owner-b' } }), runtimeSnapshot: adminRuntime(), runtimeCurrent: true })).toMatchObject({ allowed: false, code: SUPPLIER_ACCESS_CODES.CONTEXT_STALE });
  });

  it('accepts offline grace only while the existing license rules still permit local transactions', () => {
    const grace = state({ licenseStatus: 'grace_period', gracePeriodEnds: '2027-01-10T00:00:00.000Z',
      licenseDetails: { ...state().licenseDetails, is_in_grace: true, grace_period_ends: '2027-01-10T00:00:00.000Z' } });
    expect(evaluateSupplierCatalogAccess({ state: grace, runtimeSnapshot: adminRuntime(), runtimeCurrent: true,
      now: new Date('2027-01-05T00:00:00.000Z') })).toMatchObject({ allowed: true, lifecycle: 'grace_period' });
  });
});
