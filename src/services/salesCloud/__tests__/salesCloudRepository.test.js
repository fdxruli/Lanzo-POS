import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeNewFinancialIntent: vi.fn(),
  invalidateCloudCacheAfterSaleMutation: vi.fn(),
  rpc: vi.fn(),
  buildPosSyncAuthContext: vi.fn()
}));

vi.mock('../../financial/financialIntentLedger', () => ({
  executeNewFinancialIntent: mocks.executeNewFinancialIntent
}));

vi.mock('../../supabase', () => ({
  supabaseClient: { rpc: mocks.rpc }
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: mocks.buildPosSyncAuthContext
}));

vi.mock('../../sync/syncConstants', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isCloudSalesBaseSyncEnabled: vi.fn(() => true),
    isCloudSalesCancellationEnabled: vi.fn(() => true),
    isCloudSalesCashierEnabled: vi.fn(() => true),
    isCloudSalesCreditEnabled: vi.fn(() => true),
    isCloudSalesInventoryEnabled: vi.fn(() => true),
    isCloudLayawaysEnabled: vi.fn(() => true),
    SYNC_LIMITS: { ...actual.SYNC_LIMITS, DEFAULT_PULL_LIMIT: 100, MAX_PULL_LIMIT: 500 }
  };
});

vi.mock('../../cloud', () => ({
  CLOUD_REQUEST_COOLDOWN: { SNAPSHOT: 1, VERY_SHORT: 1 },
  CLOUD_REQUEST_TAGS: { SALES: 'sales' },
  CLOUD_REQUEST_TTL: { MEDIUM: 1, VERY_SHORT: 1 },
  buildBaseRpcContextFromArgs: vi.fn(() => ({})),
  buildRpcRequestKey: vi.fn(() => 'request-key'),
  cloudRequestManager: { request: vi.fn(({ fn }) => fn()) },
  cloudRequestTags: { license: vi.fn(() => 'license'), rpc: vi.fn(() => 'rpc') },
  invalidateCloudCacheAfterSaleMutation: mocks.invalidateCloudCacheAfterSaleMutation
}));

import { salesCloudRepository } from '../salesCloudRepository';
import {
  getLoyaltyFin01Compatibility,
  getLoyaltyCustomerSummary,
  getLoyaltyProgramPolicy,
  saveLoyaltyProgramPolicy,
  transitionLoyaltyProgram
} from '../loyaltyWalletRepository';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeNewFinancialIntent.mockResolvedValue({
    intentId: 'intent-1',
    response: { success: true, sale: { id: 'cloud-sale-1' }, layaway: { id: 'layaway-1' } },
    projection: { outcome: 'projection_applied', result: { localSale: { id: 'sale-1' } } }
  });
  mocks.buildPosSyncAuthContext.mockResolvedValue({
    licenseKey: 'license-1',
    deviceFingerprint: 'device-1',
    securityToken: 'security-1',
    staffSessionToken: 'staff-1'
  });
  mocks.rpc.mockResolvedValue({ data: { success: true }, error: null });
});

describe('salesCloudRepository projection callback transport', () => {
  it.each([
    ['createCloudCashierSale', 'sale.cashier'],
    ['createCloudCashierInventorySale', 'sale.cashier_inventory'],
    ['createCloudCreditSale', 'sale.credit']
  ])('passes the lease-owned projection callback for %s', async (method, operationType) => {
    const project = vi.fn();
    const result = await salesCloudRepository[method]({
      licenseKey: 'license-1',
      sale: { id: 'sale-1' },
      items: [],
      payments: [],
      cashSessionId: 'session-1',
      customerId: 'customer-1',
      restaurantSettlement: {
        parent_order_id: 'sale-1',
        parent_order_version: '2026-01-02T03:04:05.123456Z',
        contract_version: 1
      },
      idempotencyKey: 'sale-key',
      actorHandle: { actorKey: 'actor-1' },
      project
    });

    expect(mocks.executeNewFinancialIntent).toHaveBeenCalledWith(expect.objectContaining({
      operationType,
      project,
      request: expect.objectContaining({
        customer_id: 'customer-1',
        restaurant_settlement: {
          parent_order_id: 'sale-1',
          parent_order_version: '2026-01-02T03:04:05.123456Z',
          contract_version: 1
        }
      })
    }));
    expect(result).toMatchObject({
      financialIntentId: 'intent-1',
      projection: { outcome: 'projection_applied' },
      success: true
    });
  });

  it.each([
    ['createCloudLayaway', 'layaway.create'],
    ['addCloudLayawayPayment', 'layaway.payment'],
    ['cancelCloudLayaway', 'layaway.cancel']
  ])('sends %s through the shared financial intent ledger', async (method, operationType) => {
    const project = vi.fn();
    const args = method === 'createCloudLayaway'
      ? {
        licenseKey: 'license-1',
        layaway: { id: 'layaway-1', total_amount: '100', items: [] },
        initialPayment: { id: 'payment-1', amount: 25, method: 'cash' },
        cashSessionId: 'session-1',
        idempotencyKey: 'layaway-key',
        actorHandle: { actorKey: 'actor-1' },
        project
      }
      : method === 'addCloudLayawayPayment'
        ? {
          licenseKey: 'license-1',
          layawayId: 'layaway-1',
          payment: { id: 'payment-2', amount: 300.25, method: 'cash' },
          cashSessionId: 'session-1',
          idempotencyKey: 'layaway-payment-key',
          actorHandle: { actorKey: 'actor-1' },
          project
        }
        : {
          licenseKey: 'license-1',
          layawayId: 'layaway-1',
          reason: 'Cliente',
          retainMoney: false,
          refundId: 'refund-1',
          cashSessionId: 'session-1',
          idempotencyKey: 'layaway-cancel-key',
          actorHandle: { actorKey: 'actor-1' },
          project
        };

    const result = await salesCloudRepository[method](args);

    expect(mocks.executeNewFinancialIntent).toHaveBeenCalledWith(expect.objectContaining({
      operationType,
      licenseKey: 'license-1',
      cashSessionId: 'session-1',
      idempotencyKey: args.idempotencyKey,
      actorHandle: args.actorHandle,
      project,
      request: expect.not.objectContaining({ cash_station_id: expect.anything() })
    }));
    if (method === 'addCloudLayawayPayment') {
      expect(mocks.executeNewFinancialIntent).toHaveBeenCalledWith(expect.objectContaining({
        request: expect.objectContaining({
          layaway_id: 'layaway-1',
          payment: expect.objectContaining({ id: 'payment-2', amount: 300.25 }),
          cash_session_id: 'session-1'
        })
      }));
    }
    expect(result).toMatchObject({
      financialIntentId: 'intent-1',
      success: true,
      projection: { outcome: 'projection_applied' }
    });
  });

  it('reads a layaway through the authenticated cache-managed RPC', async () => {
    const result = await salesCloudRepository.getLayaway({
      licenseKey: 'license-1',
      layawayId: 'layaway-1',
      force: true
    });

    expect(mocks.rpc).toHaveBeenCalledWith('pos_get_layaway', expect.objectContaining({
      p_license_key: 'license-1',
      p_device_fingerprint: 'device-1',
      p_security_token: 'security-1',
      p_staff_session_token: 'staff-1',
      p_layaway_id: 'layaway-1'
    }));
    expect(result).toEqual({ success: true });
  });

  it('reads and saves loyalty policy and customer balance through authenticated RPCs', async () => {
    const actorHandle = { assertCurrent: vi.fn() };
    await getLoyaltyProgramPolicy({ licenseKey: 'license-1', actorHandle });
    expect(mocks.rpc).toHaveBeenCalledWith('pos_loyalty_get_program_policy_v1', expect.objectContaining({
      p_license_key: 'license-1'
    }));

    await getLoyaltyCustomerSummary({
      licenseKey: 'license-1', customerId: 'customer-1', actorHandle
    });
    expect(mocks.rpc).toHaveBeenCalledWith('pos_loyalty_customer_summary_v1', expect.objectContaining({
      p_license_key: 'license-1', p_customer_id: 'customer-1'
    }));

    await saveLoyaltyProgramPolicy({
      licenseKey: 'license-1', expectedVersion: 3, policy: { expiry_days: 180 }, actorHandle
    });
    expect(mocks.rpc).toHaveBeenCalledWith('pos_loyalty_save_program_policy_v1', expect.objectContaining({
      p_license_key: 'license-1', p_expected_version: 3, p_policy: { expiry_days: 180 }
    }));

    await transitionLoyaltyProgram({
      licenseKey: 'license-1', transition: 'activate', expectedStatus: 'draft',
      expectedPolicyVersion: 4, idempotencyKey: 'lifecycle-key',
      confirmation: 'ACTIVATE PHARMACY WALLET', actorHandle
    });
    expect(mocks.rpc).toHaveBeenCalledWith('pos_loyalty_transition_program_v1', expect.objectContaining({
      p_license_key: 'license-1',
      p_transition: 'activate',
      p_expected_status: 'draft',
      p_expected_policy_version: 4,
      p_idempotency_key: 'lifecycle-key',
      p_confirmation: 'ACTIVATE PHARMACY WALLET'
    }));
    expect(actorHandle.assertCurrent).toHaveBeenCalled();
  });
});

describe('loyalty FIN01 compatibility discovery', () => {
  it('requires the effective v2 protocol, wallet capability, financial family and both recovery endpoints', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: {
      contract_version: 2,
      server_status: 'SUPPORTED',
      tenant_id: 'tenant-1',
      active_protocol: 2,
      capabilities: [
        'historical_credit_preservation_v1', 'customer_projection_safe_apply_v1',
        'financial_operation_result_v1', 'loyalty_wallet_v1'
      ],
      endpoint_families: ['financial_operations'],
      endpoints: ['pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2']
    }, error: null });
    const actorHandle = { assertCurrent: vi.fn() };

    const result = await getLoyaltyFin01Compatibility({ licenseKey: 'license-1', actorHandle });

    expect(result).toMatchObject({
      effective: true, activeProtocol: 2, capabilityAdvertised: true, endpointsAvailable: true
    });
    expect(mocks.rpc).toHaveBeenCalledWith('pos_fin01_sync_contract_v1', expect.objectContaining({
      p_license_key: 'license-1',
      p_requested_contract: 2,
      p_capabilities: expect.arrayContaining(['financial_operation_result_v1', 'loyalty_wallet_v1'])
    }));
    expect(actorHandle.assertCurrent).toHaveBeenCalledWith('settings_controls');
  });

  it('does not treat an advertised capability or installed server functions as an enabled license protocol', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: {
      contract_version: 2,
      server_status: 'SUPPORTED',
      tenant_id: 'tenant-1',
      active_protocol: 1,
      mode: 'RECOVERY_ONLY',
      capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1',
        'financial_operation_result_v1', 'loyalty_wallet_v1'],
      endpoint_families: ['financial_operations'],
      endpoints: ['pos_get_financial_operation_receipt_v2']
    }, error: null });
    const actorHandle = { assertCurrent: vi.fn() };

    const result = await getLoyaltyFin01Compatibility({ licenseKey: 'license-1', actorHandle });

    expect(result).toMatchObject({
      effective: false, activeProtocol: 1, capabilityAdvertised: true, endpointsAvailable: false,
      mode: 'RECOVERY_ONLY'
    });
  });
});
