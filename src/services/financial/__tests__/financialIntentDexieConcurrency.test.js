import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => {
  const state = {
    database: null,
    handle: null,
    execute: vi.fn(),
    bind: vi.fn(),
    receipt: vi.fn(),
    rpcCalls: [],
    onDiscovery: null
  };

  state.db = {
    table: (name) => state.database.table(name),
    transaction: (...args) => state.database.transaction(...args)
  };
  return state;
});

vi.mock('../../db/dexie', () => ({
  STORES: { TRANSACTION_LOG: 'transaction_log', FINANCIAL_INTENTS: 'financial_intents', SALES: 'sales' },
  db: runtime.db
}));

vi.mock('../../auth/actorRuntimeController', async importOriginal => ({
  ...await importOriginal(),
  actorRuntimeController: { capture: () => runtime.handle, getState: () => ({ status: 'granted', ...runtime.handle }), subscribe: () => () => {} }
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: async () => ({
    licenseKey: 'fixture-license',
    deviceFingerprint: 'device-a',
    securityToken: 'fixture-security-token',
    staffSessionToken: 'fixture-staff-session'
  })
}));

vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({
  licenseDetails: { license_key: 'fixture-license', features: {
    cloud_pos_sync: true, cloud_sales_sync_base: true, cloud_cash_sync: true, cloud_sales_cashier: true
  } }
}) } }));

vi.mock('../../supabase', () => ({
  getStableDeviceId: async () => 'device-a',
  supabaseClient: {
    async rpc(name, args) {
      runtime.rpcCalls.push({ name, args: structuredClone(args) });
      const envelope = (payload) => ({
        contract_version: 2,
        tenant_id: 'tenant-a',
        endpoint: name,
        family: 'financial_operations',
    customer_projection_scope: 'OPERATION_RESULT',
        payload,
        customer_projections: [],
        operation: { idempotency_key: args.p_idempotency_key, request_hash: args.p_request_hash }
      });
      if (name === 'pos_fin01_sync_contract_v1') { runtime.onDiscovery?.(); return { data: {
        contract_version: 2,
        tenant_id: 'tenant-a',
        server_status: 'SUPPORTED',
        endpoint_families: ['financial_operations'],
        endpoints: ['pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2'],
        capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'financial_operation_result_v1']
      }, error: null }; }
      if (name === 'pos_get_cash_station_state') {
        return {
          data: {
            cash_station: { id: 'station-a' },
            station_open_cash_session: { id: 'session-a' }
          },
          error: null
        };
      }
      if (name === 'pos_get_financial_operation_receipt_v2') {
        try {
          return { data: envelope(await runtime.receipt(args)), error: null };
        } catch (error) {
          return { data: null, error };
        }
      }
      if (name === 'ecommerce_acquire_pos_cloud_authority_v1') {
        return runtime.bind(args);
      }
      if (name === 'ecommerce_execute_pos_cloud_authority_v1') {
        try {
          return { data: { ...envelope(await runtime.execute(args)), endpoint: 'pos_execute_financial_operation_v2',
            operation: { idempotency_key: args.p_financial_key, request_hash: args.p_request_hash } }, error: null };
        } catch (error) { return { data: null, error }; }
      }
      if (name === 'pos_execute_financial_operation_v2') {
        try {
          return { data: envelope(await runtime.execute(args)), error: null };
        } catch (error) {
          return { data: null, error };
        }
      }
      throw new Error(`Unexpected RPC ${name}`);
    }
  }
}));

import { createActorRuntimeController } from '../../auth/actorRuntimeController';
import { classifyCheckoutLease, checkoutIntentsForOrder, isParkedCloudEcommerceReview, isQuiescentDirectCheckoutReview, countCommercialOrders } from '../checkoutAttemptRecovery';
import { parkCloudEcommerceReview } from '../cloudEcommerceReviewParking';
import { recoverFinancialIntent } from '../financialIntentRecovery';
import { configureActorOperationalPersistence, refreshPersistedActorCheckoutOwnership, getPendingActorOperations, assertActorSessionCanClose } from '../../auth/actorOperationalHandoff';
import {
  bindPreparedCloudEcommerceFinancialIntent,
  FINANCIAL_INTENT_STATUS,
  FINANCIAL_PROJECTION_STATUS,
  claimFinancialIntentRecovery,
  createFinancialIntent,
  createOrGetCustomerPaymentIntent,
  executeNewFinancialIntent,
  executeFinancialIntent,
  executeNewCloudEcommerceFinancialIntent,
  executePreparedFinancialIntentForRecovery,
  executeBlockedFinancialIntentForRecovery,
  getFinancialIntent,
  inspectCheckoutFinancialReceipt,
  releaseUnsentCheckoutFinancialIntent,
  releaseFinancialIntentRecoveryClaim,
  updateFinancialIntentForRecovery
} from '../financialIntentLedger';

const SALE_OPERATION = 'sale.cashier_inventory';
const names = [];

const makeHandle = () => ({
  actorKey: 'admin:actor-a',
  actorType: 'admin',
  actorId: 'actor-a',
  sessionId: 'session-a',
  generation: 1,
  deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
  assertCurrent: vi.fn()
});

const saleRequest = () => ({
  sale: {
    id: 'sale-race-1',
    sales_channel: 'local',
    total: '10',
    sold_at: '2026-08-29T12:34:56.000Z',
    created_at: '2026-08-29T12:34:56.000Z'
  },
  items: [{
    product_id: 'product-a',
    product_name: 'Producto A',
    quantity: '1',
    unit_price: '10',
    line_total: '10'
  }],
  payments: [{ method: 'cash', amount: '10' }],
  cash_session_id: 'session-a',
  customer_id: null
});

const executeCalls = () => runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v2');

const createIntent = (idempotencyKey = 'race-k') => createFinancialIntent({
  operationType: SALE_OPERATION,
  request: saleRequest(),
  licenseKey: 'fixture-license',
  idempotencyKey,
  cashSessionId: 'session-a',
  actorHandle: runtime.handle,
  projectionRequired: false
});

const createCompletedProjectionRepair = async ({
  idempotencyKey = 'completed-projection-k',
  ecommerce = true,
  recoveryLeaseId = null,
  recoveryLeaseUntil = null
} = {}) => {
  const request = saleRequest();
  if (ecommerce) {
    request.sale = {
      ...request.sale,
      metadata: { ecommerceConversionKey: 'ecommerce:synthetic-order' }
    };
  }
  const intent = await createFinancialIntent({
    operationType: SALE_OPERATION,
    request,
    licenseKey: 'fixture-license',
    idempotencyKey,
    cashSessionId: 'session-a',
    actorHandle: runtime.handle,
    projectionRequired: true
  });
  await runtime.database.table('financial_intents').update(intent.id, {
    status: FINANCIAL_INTENT_STATUS.COMPLETED,
    dispatchAttemptCount: 1,
    responsePayload: { success: true, sale: { id: 'cloud-sale-race-1', folio: 'F-ORIGINAL' } },
    completedAt: new Date().toISOString(),
    projectionStatus: FINANCIAL_PROJECTION_STATUS.FAILED,
    recoveryLeaseId,
    recoveryLeaseUntil
  });
  return getFinancialIntent(intent.id);
};

beforeEach(async () => {
  const name = `lanzo-financial-concurrency-${crypto.randomUUID()}`;
  names.push(name);
  const database = new Dexie(name);
  database.version(1).stores({ transaction_log: 'id', financial_intents: 'id, &idempotencyKey, operationType', sales: 'id, status' });
  await database.open();
  runtime.database = database;
  runtime.handle = makeHandle();
  runtime.execute.mockReset();
  runtime.bind.mockReset();
  runtime.receipt.mockReset();
  runtime.rpcCalls.splice(0);
  runtime.onDiscovery = null;
  runtime.receipt.mockResolvedValue({ status: 'NOT_FOUND' });
  runtime.execute.mockResolvedValue({ success: true, sale: { id: 'cloud-sale-race-1' } });
});

const createLinkedUnsentCheckout = async (idempotencyKey = 'sales.cloud_commit.inventory:checkout-order-a:device-a') => {
  const orderId = 'checkout-order-a';
  const attemptId = 'checkout-attempt-a';
  const intent = await createFinancialIntent({
    operationType: SALE_OPERATION,
    request: {
      ...saleRequest(),
      sale: { ...saleRequest().sale, id: orderId, local_sale_id: orderId }
    },
    licenseKey: 'fixture-license',
    idempotencyKey,
    cashSessionId: 'session-a',
    actorHandle: runtime.handle,
    projectionRequired: false
  });
  await runtime.database.table('sales').add({
    id: orderId,
    status: 'open',
    checkoutDraft: true,
    isLockedForCheckout: true,
    checkoutRecoveryVersion: 1,
    checkoutAttemptId: attemptId,
    checkoutActorKey: runtime.handle.actorKey,
    checkoutDeviceRef: runtime.handle.deviceRef,
    checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
    checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
    checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey,
    items: [{ id: 'product-a', quantity: 1 }]
  });
  return { intent, orderId, attemptId };
};

afterEach(async () => {
  if (runtime.database?.isOpen()) runtime.database.close();
  runtime.database = null;
  await Promise.all(names.splice(0).map((name) => Dexie.delete(name)));
});

describe('financial intent real Dexie fencing', () => {
  it.each([
    { sales_channel: 'ecommerce' },
    { sales_channel: 'local', metadata: { ecommerceConversionKey: 'EC-original' } },
    { sales_channel: 'local', ecommerce_order_id: 'remote-order' },
    { sales_channel: undefined }
  ])('keeps a prepared ecommerce or unclassified intent receipt-only (%j)', async (markers) => {
    const request = saleRequest();
    request.sale = { ...request.sale, ...markers };
    const intent = await createFinancialIntent({
      operationType: SALE_OPERATION, request, licenseKey: 'fixture-license',
      idempotencyKey: 'checkout-review-k', cashSessionId: 'session-a',
      actorHandle: runtime.handle, projectionRequired: false
    });
    const options = { intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle };
    await expect(recoverFinancialIntent(options)).resolves.toMatchObject({
      outcome: 'checkout_dispatch_review_required'
    });
    expect(runtime.receipt).toHaveBeenCalledTimes(1);
    await expect(executePreparedFinancialIntentForRecovery(options))
      .rejects.toThrow('FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED');
    expect(executeCalls()).toHaveLength(0);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PREPARED, dispatchAttemptCount: 0,
      firstDispatchAt: null, lastDispatchAt: null,
      idempotencyKey: intent.idempotencyKey, requestHash: intent.requestHash
    });
    runtime.receipt.mockResolvedValue({ status: 'COMPLETED', result: { success: true, sale: { id: 'existing-sale' } } });
    await recoverFinancialIntent(options);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED, idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash, dispatchAttemptCount: 0
    });
    expect(executeCalls()).toHaveLength(0);
  });

  it.each(['origin', 'snapshot', 'remote-attempt', 'binding-conflict', 'actor-conflict', 'device-conflict'])(
    'rejects local payload contradicted by durable SALES (%s)', async marker => {
      const { intent, orderId } = await createLinkedUnsentCheckout();
      const sales = runtime.database.table('sales');
      const contradictory = {
        origin: { origin: 'ecommerce' },
        snapshot: { ecommerceCheckoutSnapshot: { ecommerceOrderId: 'remote-order' } },
        'remote-attempt': { ecommerceRemoteConversionAttemptId: 'original-attempt' },
        'binding-conflict': { checkoutFinancialIntentId: 'another-intent' },
        'actor-conflict': { checkoutActorKey: 'admin:other' },
        'device-conflict': { checkoutDeviceRef: 'other-device' }
      }[marker];
      await sales.update(orderId, contradictory);
      const before = await getFinancialIntent(intent.id);
      const options = { intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle };
      await expect(recoverFinancialIntent(options)).resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
      await expect(executePreparedFinancialIntentForRecovery(options))
        .rejects.toThrow('FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED');
      expect(executeCalls()).toHaveLength(0);
      expect(await getFinancialIntent(intent.id)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.PREPARED, dispatchAttemptCount: 0,
        firstDispatchAt: null, requestPayload: before.requestPayload, requestHash: before.requestHash
      });
    }
  );

  it('checks SALES again after a NOT_FOUND receipt instead of trusting the earlier payload', async () => {
    const { intent, orderId } = await createLinkedUnsentCheckout();
    runtime.receipt.mockImplementationOnce(async () => {
      await runtime.database.table('sales').update(orderId, { ecommerceOrderId: 'late-durable-ecommerce' });
      return { status: 'NOT_FOUND' };
    });
    await expect(recoverFinancialIntent({ intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle }))
      .resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
    expect(executeCalls()).toHaveLength(0);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PREPARED, dispatchAttemptCount: 0
    });
  });

  it('requires explicit execution even with exact historical missing-channel binding', async () => {
    const request = saleRequest();
    delete request.sale.sales_channel;
    request.sale.local_sale_id = request.sale.id;
    const intent = await createFinancialIntent({
      operationType: SALE_OPERATION, request, licenseKey: 'fixture-license',
      idempotencyKey: 'historical-direct', cashSessionId: 'session-a',
      actorHandle: runtime.handle, projectionRequired: false
    });
    const options = { intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle };
    const sales = runtime.database.table('sales');
    await sales.add({
      id: request.sale.id, status: 'open', checkoutDraft: true, isLockedForCheckout: true,
      checkoutRecoveryVersion: 1, checkoutAttemptId: 'historical-attempt',
      checkoutActorKey: runtime.handle.actorKey, checkoutDeviceRef: runtime.handle.deviceRef,
      checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
      checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
      checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: 'wrong-key'
    });
    await expect(recoverFinancialIntent(options)).resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
    expect(executeCalls()).toHaveLength(0);
    await sales.update(request.sale.id, { checkoutFinancialIdempotencyKey: intent.idempotencyKey });
    await expect(recoverFinancialIntent(options)).resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
    expect(executeCalls()).toHaveLength(0);
    await executeFinancialIntent({ ...options, intent });
    expect(executeCalls()).toHaveLength(1);
    expect(executeCalls()[0].args.p_request).toEqual(request);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED, dispatchAttemptCount: 1, requestHash: intent.requestHash
    });
  });

  it('inspects BLOCKED receipts without claiming, mutating, projecting or dispatching', async () => {
    const { intent, orderId } = await createLinkedUnsentCheckout();
    await runtime.database.table('sales').update(orderId, { origin: 'ecommerce', ecommerceOrderId: 'remote-order' });
    await runtime.database.table('financial_intents').update(intent.id, {
      status: FINANCIAL_INTENT_STATUS.BLOCKED, dispatchAttemptCount: 1
    });
    const before = await getFinancialIntent(intent.id);
    const options = { intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle };
    await expect(recoverFinancialIntent(options)).resolves.toMatchObject({ outcome: 'terminal_skipped' });
    expect(runtime.receipt).not.toHaveBeenCalled();
    for (const receipt of [{ status: 'NOT_FOUND' }, { status: 'COMPLETED', result: { success: true, sale: { id: 'original-sale' } } }]) {
      runtime.receipt.mockResolvedValueOnce(receipt);
      await expect(inspectCheckoutFinancialReceipt(options)).resolves.toMatchObject({
        intentId: intent.id, idempotencyKey: intent.idempotencyKey, requestHash: intent.requestHash, receipt
      });
      expect(await getFinancialIntent(intent.id)).toEqual(before);
    }
    for (const handle of [
      { ...runtime.handle, actorKey: 'admin:other' },
      { ...runtime.handle, deviceRef: 'other-device' },
      { ...runtime.handle, tenant: { ...runtime.handle.tenant, opaqueId: 'other-tenant' } }
    ]) {
      await expect(inspectCheckoutFinancialReceipt({ ...options, actorHandle: handle })).rejects.toThrow(/FINANCIAL_RECOVERY_(ORIGIN|DEVICE)_MISMATCH/);
    }
    expect(runtime.receipt).toHaveBeenCalledTimes(2);
    expect(executeCalls()).toHaveLength(0);
    expect(await getFinancialIntent(intent.id)).toEqual(before);
    // Another session of the original actor can inspect but cannot turn a
    // negative receipt into an ecommerce recovery dispatch.
    const replacement = { ...runtime.handle, sessionId: 'new-session', generation: 2 };
    runtime.receipt.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    await expect(inspectCheckoutFinancialReceipt({ ...options, actorHandle: replacement }))
      .resolves.toMatchObject({ receipt: { status: 'NOT_FOUND' } });
    expect(await getFinancialIntent(intent.id)).toEqual(before);
    expect(executeCalls()).toHaveLength(0);
  });

  it('denies generic initial dispatch for a durable Cloud preparation even with a contradictory local payload', async () => {
    const request = saleRequest();
    await runtime.database.table('sales').add({ id: request.sale.id, status: 'open',
      origin: 'ecommerce', ecommerceCloudAuthorityGeneration: 'generation-a',
      ecommerceCloudAuthorityState: 'cloud_preparing' });
    await expect(executeNewFinancialIntent({
      operationType: SALE_OPERATION, request, licenseKey: 'fixture-license',
      idempotencyKey: 'cloud-preparation-generic', cashSessionId: 'session-a',
      actorHandle: runtime.handle, projectionRequired: false
    })).rejects.toMatchObject({ code: 'FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED' });
    expect(executeCalls()).toHaveLength(0);
    const row = await runtime.database.table('financial_intents').where('idempotencyKey').equals('cloud-preparation-generic').first();
    expect(row).toMatchObject({ status: 'PREPARED', dispatchAttemptCount: 0 });
    expect(await runtime.database.table('sales').get(request.sale.id)).toMatchObject({
      ecommerceCloudAuthorityGeneration: 'generation-a', ecommerceCloudAuthorityState: 'cloud_preparing'
    });
  });

  it('keeps the initial ecommerce allocation path distinct from recovery', async () => {
    const request = saleRequest();
    request.sale = { ...request.sale, sales_channel: 'ecommerce', ecommerce_order_id: 'remote-order' };
    const result = await executeNewFinancialIntent({
      operationType: SALE_OPERATION, request, licenseKey: 'fixture-license',
      idempotencyKey: 'new-ecommerce-k', cashSessionId: 'session-a',
      actorHandle: runtime.handle, projectionRequired: false
    });
    expect(executeCalls()).toHaveLength(1);
    expect(executeCalls()[0].args.p_request).toEqual(request);
    expect(await getFinancialIntent(result.intentId)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED, dispatchAttemptCount: 1,
      idempotencyKey: 'new-ecommerce-k'
    });
  });

  it('atomically releases only a precisely linked checkout whose intent never dispatched', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout();

    await expect(releaseUnsentCheckoutFinancialIntent({
      intentId: intent.id,
      orderId,
      attemptId,
      actorHandle: runtime.handle
    })).resolves.toEqual({ outcome: 'released' });

    expect(await runtime.database.table('sales').get(orderId)).toMatchObject({
      isLockedForCheckout: false,
      checkoutAttemptId: null,
      checkoutFinancialIntentId: null
    });
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.ABORTED,
      dispatchAttemptCount: 0,
      lastReceiptStatus: 'NOT_DISPATCHED',
      lastProtocolCode: 'CHECKOUT_ABORTED_BEFORE_DISPATCH',
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    await expect(executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license',
      actorHandle: runtime.handle
    })).rejects.toThrow('FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE');
    expect(runtime.rpcCalls.some(({ name }) => name === 'pos_execute_financial_operation_v2')).toBe(false);
  });

  it.each([
    ['P0001', 'customer_rollback'],
    ['NETWORK_ERROR', null],
    ['P0001', 'discount_rollback'],
    ['P0001', 'loyalty_eligibility_rollback'],
    ['P0001', null]
  ])('verifies exact server rollback evidence (%s, %s)', async (code, reason) => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout();
    const discountRejection = code === 'P0001' && reason !== 'customer_rollback';
    const rejection = reason === 'loyalty_eligibility_rollback'
      ? process.env.LOY_WALLET_SQL_REJECTION
        ? JSON.parse(readFileSync(process.env.LOY_WALLET_SQL_REJECTION, 'utf8'))
        : {
        code,
        message: 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED',
        details: 'LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1'
      }
      : discountRejection
      ? { code, message: 'DISCOUNT_REASON_REQUIRED', details: reason ? 'LOY_CHECKOUT_DISCOUNT_PRE_EFFECT_ROLLBACK_V1' : null }
      : process.env.LOY_FIN01_SQL_REJECTION
      ? JSON.parse(readFileSync(process.env.LOY_FIN01_SQL_REJECTION, 'utf8'))
      : { code: 'P0001', message: 'CASHIER_CUSTOMER_UNAVAILABLE', details: 'LOY_CASHIER_CUSTOMER_PRE_EFFECT_ROLLBACK_V1' };
    runtime.execute.mockRejectedValueOnce(code === 'P0001' ? rejection : { ...rejection, code });
    await expect(executeFinancialIntent({
      intent, licenseKey: 'fixture-license', actorHandle: runtime.handle
    })).rejects.toMatchObject({ code });

    const release = await releaseUnsentCheckoutFinancialIntent({
      intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle
    });
    const storedOrder = await runtime.database.table('sales').get(orderId);
    const storedIntent = await getFinancialIntent(intent.id);
    const activeIntents = await checkoutIntentsForOrder(runtime.database.table('financial_intents'), orderId, storedOrder, runtime.handle);
    if (reason) {
      expect(release).toEqual({ outcome: 'released', reason });
      expect(storedOrder.isLockedForCheckout).toBe(false);
      expect(storedIntent).toMatchObject({ status: 'ABORTED', lastReceiptStatus: 'SERVER_ROLLBACK', idempotencyKey: intent.idempotencyKey });
      expect(activeIntents).toEqual([]);
    } else {
      expect(release).toEqual({ outcome: 'pending', reason: 'execution_not_excluded' });
      expect(storedOrder.isLockedForCheckout).toBe(true);
      expect(activeIntents.map((row) => row.id)).toEqual([intent.id]);
    }
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
  });

  it('keeps the checkout protected when the eligibility rejection lacks its exact PostgreSQL detail', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('checkout-loyalty-unverified-k');
    runtime.execute.mockRejectedValueOnce({
      code: 'P0001',
      message: 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED',
      details: 'wrong-or-missing-detail'
    });
    await expect(executeFinancialIntent({
      intent, licenseKey: 'fixture-license', actorHandle: runtime.handle
    })).rejects.toMatchObject({ code: 'P0001' });

    await expect(releaseUnsentCheckoutFinancialIntent({
      intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle
    })).resolves.toEqual({ outcome: 'pending', reason: 'execution_not_excluded' });
    expect(await runtime.database.table('sales').get(orderId)).toMatchObject({ isLockedForCheckout: true });
    expect(await getFinancialIntent(intent.id)).toMatchObject({ status: 'BLOCKED', dispatchAttemptCount: 1 });
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
  });

  it('keeps a dispatched or ambiguous linked checkout protected', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('checkout-attempted-k');
    const claim = await claimFinancialIntentRecovery({ intentId: intent.id, actorHandle: runtime.handle });
    await updateFinancialIntentForRecovery(intent.id, {
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      firstDispatchAt: new Date().toISOString(),
      lastDispatchAt: new Date().toISOString()
    }, runtime.handle, { recoveryLeaseId: claim.recoveryLeaseId });
    await releaseFinancialIntentRecoveryClaim({ intentId: intent.id, leaseId: claim.recoveryLeaseId, actorHandle: runtime.handle });

    await expect(releaseUnsentCheckoutFinancialIntent({
      intentId: intent.id,
      orderId,
      attemptId,
      actorHandle: runtime.handle
    })).resolves.toEqual({ outcome: 'pending', reason: 'execution_not_excluded' });
    expect(await runtime.database.table('sales').get(orderId)).toMatchObject({ isLockedForCheckout: true });
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1
    });
  });

  it('keeps legacy prepared evidence with missing dispatch markers protected', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('checkout-legacy-k');
    const intents = runtime.database.table('financial_intents');
    const legacy = await intents.get(intent.id);
    delete legacy.dispatchAttemptCount;
    delete legacy.firstDispatchAt;
    delete legacy.lastDispatchAt;
    await intents.put(legacy);

    await expect(releaseUnsentCheckoutFinancialIntent({
      intentId: intent.id,
      orderId,
      attemptId,
      actorHandle: runtime.handle
    })).resolves.toEqual({ outcome: 'pending', reason: 'execution_not_excluded' });
    expect(await runtime.database.table('sales').get(orderId)).toMatchObject({ isLockedForCheckout: true });
    expect((await getFinancialIntent(intent.id)).status).toBe(FINANCIAL_INTENT_STATUS.PREPARED);
  });

  it('serializes release against first dispatch so only one outcome can win', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('checkout-race-k');
    const [release, dispatch] = await Promise.allSettled([
      releaseUnsentCheckoutFinancialIntent({ intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle }),
      executeFinancialIntent({ intent, licenseKey: 'fixture-license', actorHandle: runtime.handle })
    ]);
    const durable = await getFinancialIntent(intent.id);
    const order = await runtime.database.table('sales').get(orderId);

    if (release.status === 'fulfilled' && release.value.outcome === 'released') {
      expect(dispatch.status).toBe('rejected');
      expect(durable.status).toBe(FINANCIAL_INTENT_STATUS.ABORTED);
      expect(order.isLockedForCheckout).toBe(false);
      expect(runtime.rpcCalls.some(({ name }) => name === 'pos_execute_financial_operation_v2')).toBe(false);
    } else {
      expect(release).toMatchObject({ status: 'fulfilled', value: { outcome: 'pending' } });
      expect(dispatch.status).toBe('fulfilled');
      expect(durable.dispatchAttemptCount).toBe(1);
      expect(order.isLockedForCheckout).toBe(true);
      expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    }
  });

  it('allocates one pending customer-payment identity across concurrent IndexedDB callers', async () => {
    const request = {
      customer_id: 'customer-1', amount: '10.00', payment_method: 'efectivo',
      cash_session_id: 'session-a', note: 'Abono', allocations: []
    };
    const options = {
      request,
      licenseKey: 'fixture-license',
      cashSessionId: 'session-a',
      actorHandle: runtime.handle
    };

    const results = await Promise.all([
      createOrGetCustomerPaymentIntent(options),
      createOrGetCustomerPaymentIntent(options)
    ]);

    expect(results[0].intent.id).toBe(results[1].intent.id);
    expect(results[0].intent.idempotencyKey).toBe(results[1].intent.idempotencyKey);
    expect(results.map((result) => result.reused).sort()).toEqual([false, true]);
    const rows = await runtime.database.table('financial_intents').toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operationType: 'customer.payment',
      status: FINANCIAL_INTENT_STATUS.PREPARED,
      requestPayload: request,
      cashSessionId: 'session-a',
      cashStationId: 'station-a'
    });
    expect(runtime.rpcCalls.some(({ name }) => name === 'pos_record_customer_payment_v2')).toBe(false);
  });

  it('rejects an expired owner write and preserves a replacement lease', async () => {
    const intent = await createIntent('lease-expiry-k');
    const base = Date.now();
    const first = await claimFinancialIntentRecovery({
      intentId: intent.id,
      actorHandle: runtime.handle,
      leaseMs: 1000,
      currentTime: base
    });

    await expect(updateFinancialIntentForRecovery(
      intent.id,
      { lastRecoveryCode: 'STALE_OWNER_WRITE' },
      runtime.handle,
      { recoveryLeaseId: first.recoveryLeaseId, currentTime: base + 2000 }
    )).rejects.toThrow('FINANCIAL_RECOVERY_LEASE_EXPIRED');

    const replacement = await claimFinancialIntentRecovery({
      intentId: intent.id,
      actorHandle: runtime.handle,
      leaseMs: 5000,
      currentTime: base + 2000
    });

    await expect(releaseFinancialIntentRecoveryClaim({
      intentId: intent.id,
      leaseId: first.recoveryLeaseId,
      actorHandle: runtime.handle
    })).rejects.toThrow('FINANCIAL_RECOVERY_LEASE_LOST');

    await expect(updateFinancialIntentForRecovery(
      intent.id,
      { lastRecoveryCode: 'STALE_AFTER_REPLACEMENT' },
      runtime.handle,
      { recoveryLeaseId: first.recoveryLeaseId, currentTime: base + 2001 }
    )).rejects.toThrow('FINANCIAL_RECOVERY_LEASE_LOST');

    await updateFinancialIntentForRecovery(
      intent.id,
      { lastRecoveryCode: 'REPLACEMENT_OWNER_WRITE' },
      runtime.handle,
      { recoveryLeaseId: replacement.recoveryLeaseId, currentTime: base + 2001 }
    );
    await releaseFinancialIntentRecoveryClaim({
      intentId: intent.id,
      leaseId: replacement.recoveryLeaseId,
      actorHandle: runtime.handle
    });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      lastRecoveryCode: 'REPLACEMENT_OWNER_WRITE',
      recoveryLeaseId: null,
      recoveryLeaseUntil: null
    });
  });

  it('does not replace, release, or project through a malformed ecommerce repair lease in automatic recovery', async () => {
    const intent = await createCompletedProjectionRepair({
      idempotencyKey: 'automatic-ecommerce-malformed-lease-k',
      recoveryLeaseId: 'malformed-ecommerce-lease',
      recoveryLeaseUntil: 'not-an-iso-date'
    });
    const before = await getFinancialIntent(intent.id);
    const rpcCallsBeforeRecovery = runtime.rpcCalls.length;
    const project = vi.fn(async () => ({ wroteProjection: true }));

    await expect(recoverFinancialIntent({
      intentId: intent.id,
      licenseKey: 'fixture-license',
      actorHandle: runtime.handle,
      project
    })).resolves.toMatchObject({ outcome: 'lease_held' });

    expect(project).not.toHaveBeenCalled();
    expect(runtime.rpcCalls).toHaveLength(rpcCallsBeforeRecovery);
    const after = await getFinancialIntent(intent.id);
    expect(after).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.FAILED,
      recoveryLeaseId: before.recoveryLeaseId,
      recoveryLeaseUntil: before.recoveryLeaseUntil
    });
    expect(after.recoveryAttemptCount).toBe(before.recoveryAttemptCount);
  });

  it('allows an authority-checked expired ecommerce repair lease to be claimed and recovered', async () => {
    const intent = await createCompletedProjectionRepair({
      idempotencyKey: 'automatic-ecommerce-expired-lease-k',
      recoveryLeaseId: 'expired-ecommerce-lease',
      recoveryLeaseUntil: new Date(Date.now() - 1000).toISOString()
    });
    const project = vi.fn(async () => ({ wroteProjection: true }));

    await expect(recoverFinancialIntent({
      intentId: intent.id,
      licenseKey: 'fixture-license',
      actorHandle: runtime.handle,
      project
    })).resolves.toMatchObject({ outcome: 'projection_applied' });

    expect(project).toHaveBeenCalledOnce();
    expect(project.mock.calls[0][0].recoveryLeaseId).toMatch(/^financial:v1:/);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
      recoveryLeaseId: null,
      recoveryLeaseUntil: null,
      recoveryAttemptCount: 1
    });
  });

  it('preserves malformed ownership on direct sale projection repair', async () => {
    const intent = await createCompletedProjectionRepair({
      idempotencyKey: 'automatic-direct-sale-malformed-lease-k',
      ecommerce: false,
      recoveryLeaseId: 'legacy-direct-sale-lease',
      recoveryLeaseUntil: 'not-an-iso-date'
    });
    const project = vi.fn(async () => ({ wroteProjection: true }));

    await expect(recoverFinancialIntent({
      intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle, project
    })).resolves.toMatchObject({ outcome: 'lease_held' });
    expect(project).not.toHaveBeenCalled();
    expect(await getFinancialIntent(intent.id)).toEqual(intent);
  });

  it('fences the initial allocator against a duplicate before either can execute', async () => {
    let releaseExecute;
    let markExecuteStarted;
    const executeStarted = new Promise((resolve) => { markExecuteStarted = resolve; });
    const executeGate = new Promise((resolve) => { releaseExecute = resolve; });
    runtime.execute.mockImplementation(async () => {
      markExecuteStarted();
      await executeGate;
      return { success: true, sale: { id: 'cloud-sale-race-1' } };
    });

    const options = {
      operationType: SALE_OPERATION,
      request: saleRequest(),
      licenseKey: 'fixture-license',
      idempotencyKey: 'initial-race-k',
      cashSessionId: 'session-a',
      actorHandle: runtime.handle,
      projectionRequired: false
    };

    const firstPromise = executeNewFinancialIntent(options);
    await executeStarted;

    const duplicatePromise = executeNewFinancialIntent(options);
    await expect(duplicatePromise).rejects.toMatchObject({ code: 'FINANCIAL_RECOVERY_LEASE_HELD' });

    releaseExecute();
    await expect(firstPromise).resolves.toMatchObject({ response: { success: true } });

    const rows = await runtime.database.table('financial_intents').toArray();
    expect(rows).toHaveLength(1);
    expect(executeCalls()).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      idempotencyKey: 'initial-race-k',
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      dispatchAttemptCount: 1,
      recoveryLeaseId: null
    });
  });

  it('serializes concurrent explicit retries of an existing blocked intent', async () => {
    let releaseExecute;
    let markExecuteStarted;
    const executeStarted = new Promise((resolve) => { markExecuteStarted = resolve; });
    const executeGate = new Promise((resolve) => { releaseExecute = resolve; });
    runtime.execute.mockImplementation(async () => {
      markExecuteStarted();
      await executeGate;
      return { success: true, sale: { id: 'cloud-sale-retry-race-1' } };
    });

    const intent = await createIntent('blocked-retry-race-k');
    await runtime.database.table('financial_intents').update(intent.id, {
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });

    const options = {
      operationType: SALE_OPERATION,
      request: saleRequest(),
      licenseKey: 'fixture-license',
      idempotencyKey: 'blocked-retry-race-k',
      cashSessionId: 'session-a',
      actorHandle: runtime.handle,
      projectionRequired: false
    };

    const firstPromise = executeNewFinancialIntent(options);
    await executeStarted;

    const secondPromise = executeNewFinancialIntent(options);
    await expect(secondPromise).rejects.toMatchObject({ code: 'FINANCIAL_RECOVERY_LEASE_HELD' });

    releaseExecute();
    await expect(firstPromise).resolves.toMatchObject({ response: { success: true } });

    expect(executeCalls()).toHaveLength(1);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      dispatchAttemptCount: 2,
      recoveryLeaseId: null
    });
  });
});


describe('Staff POS cloud boundary', () => {
  beforeEach(() => { runtime.handle.actorType = 'staff'; runtime.handle.actorKey = 'staff:actor-a'; });
  const options = () => ({ operationType: SALE_OPERATION, request: saleRequest(),
    licenseKey: 'fixture-license', idempotencyKey: 'staff-pos-k', cashSessionId: 'session-a',
    actorHandle: runtime.handle, projectionRequired: false });
  const denyPos = () => runtime.handle.assertCurrent.mockImplementation(permission => {
    if (permission === 'pos') throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' });
  });

  it('checks POS again after protocol discovery and before the mutation RPC', async () => {
    runtime.onDiscovery = denyPos;
    await expect(executeNewFinancialIntent(options())).rejects.toThrow();
    expect(executeCalls()).toHaveLength(0);
  });

  it('recognizes a confirmed sale after a permission-only revocation', async () => {
    runtime.execute.mockImplementation(async () => { denyPos(); return { success: true, sale: { id: 'confirmed-sale' } }; });
    const result = await executeNewFinancialIntent(options());
    expect(result.response.success).toBe(true);
    expect((await getFinancialIntent(result.intentId)).status).toBe('COMPLETED');
    expect(executeCalls()).toHaveLength(1);
  });

  it('does not dispatch a PREPARED checkout from a replacement session', async () => {
    const row = await createFinancialIntent(options());
    const replacement = { ...runtime.handle, sessionId: 'replacement', generation: 2 };
    await expect(recoverFinancialIntent({ intentId: row.id, licenseKey: 'fixture-license', actorHandle: replacement })).resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
    expect(executeCalls()).toHaveLength(0);
  });

  it('does not allocate or send a new sale without POS', async () => {
    denyPos();
    await expect(executeNewFinancialIntent(options())).rejects.toMatchObject({ code: 'ACTOR_PERMISSION_DENIED' });
    expect(executeCalls()).toHaveLength(0);
    expect(await runtime.database.table('financial_intents').count()).toBe(0);
  });

  it('keeps a validated confirmation receipt-only when the session changes during its response', async () => {
    runtime.execute.mockImplementation(async () => {
      runtime.handle.assertCurrent.mockImplementation(() => {
        throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
      });
      return { success: true, sale: { id: 'confirmed-sale' } };
    });
    const failure = await executeNewFinancialIntent(options()).catch(error => error);
    expect(failure).toMatchObject({
      message: 'ACTOR_CONTEXT_STALE',
      isFinancialOperationAmbiguous: true,
      financialStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      financialResponseValidated: true
    });
    expect(executeCalls()).toHaveLength(1);
    const row = await runtime.database.table('financial_intents').get(failure.financialIntentId);
    expect(row.idempotencyKey).toBe('staff-pos-k');
    expect(row.dispatchAttemptCount).toBe(1);
    // No stale-session completion or projection is allowed; receipt recovery owns it.
    expect(row.status).toBe(FINANCIAL_INTENT_STATUS.DISPATCHING);
    // Simulate expiration of the old lease, then authenticate the same actor
    // in another session for receipt-only recovery. Immutable origin survives.
    await runtime.database.table('financial_intents').update(row.id, { recoveryLeaseUntil: new Date(Date.now() - 1000).toISOString() });
    const replacement = { ...runtime.handle, sessionId: 'replacement', generation: 2, assertCurrent: vi.fn() };
    runtime.receipt.mockResolvedValue({ status: 'COMPLETED', result: { success: true, sale: { id: 'confirmed-sale' } } });
    await recoverFinancialIntent({ intentId: row.id, licenseKey: 'fixture-license', actorHandle: replacement, project: null });
    expect((await getFinancialIntent(row.id)).status).toBe('COMPLETED');
    expect((await getFinancialIntent(row.id)).originActorSessionId).toBe(row.originActorSessionId);
    expect(executeCalls()).toHaveLength(1);
  });

  it('reconciles a lost response after POS revocation without redispatching', async () => {
    runtime.execute.mockImplementation(async () => { denyPos(); throw new Error('Failed to fetch'); });
    await expect(executeNewFinancialIntent(options())).rejects.toMatchObject({ isFinancialOperationAmbiguous: true });
    const [row] = await runtime.database.table('financial_intents').toArray();
    expect(row.status).toBe('PENDING_RECEIPT');
    await recoverFinancialIntent({ intentId: row.id, licenseKey: 'fixture-license', actorHandle: runtime.handle });
    expect(executeCalls()).toHaveLength(1);
    runtime.receipt.mockResolvedValue({ status: 'COMPLETED', result: { success: true, sale: { id: 'confirmed-sale' } } });
    await recoverFinancialIntent({ intentId: row.id, licenseKey: 'fixture-license', actorHandle: runtime.handle });
    expect((await getFinancialIntent(row.id)).status).toBe('COMPLETED');
    expect(executeCalls()).toHaveLength(1);
    await expect(executeNewFinancialIntent({ ...options(), idempotencyKey: 'another-k' }))
      .rejects.toMatchObject({ code: 'ACTOR_PERMISSION_DENIED' });
    expect(executeCalls()).toHaveLength(1);
  });

  it.each(['actor', 'tenant', 'device'])('does not recover another %s origin', async changed => {
    runtime.execute.mockRejectedValue(new Error('Failed to fetch'));
    await expect(executeNewFinancialIntent(options())).rejects.toMatchObject({ isFinancialOperationAmbiguous: true });
    const [row] = await runtime.database.table('financial_intents').toArray();
    const foreign = makeHandle();
    if (changed === 'actor') { foreign.actorKey = 'staff:other'; foreign.actorId = 'other'; }
    if (changed === 'tenant') foreign.tenant = { ...foreign.tenant, opaqueId: 'other', databaseName: 'other' };
    if (changed === 'device') foreign.deviceRef = 'other';
    await expect(recoverFinancialIntent({ intentId: row.id, licenseKey: 'fixture-license', actorHandle: foreign })).rejects.toThrow();
    expect(executeCalls()).toHaveLength(1);
  });
});


it('keeps a late confirmation ambiguous through the real cashier, repository, protocol and ledger', async () => {
  vi.stubEnv('VITE_ENABLE_CLOUD_CASHIER_SALES', 'true');
  runtime.handle.actorType = 'staff'; runtime.handle.actorKey = 'staff:actor-a';
  const { salesCloudCashierService } = await import('../../salesCloud/salesCloudCashierService');
  runtime.execute.mockImplementation(async () => {
    runtime.handle.assertCurrent.mockImplementation(() => { throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' }); });
    return { success: true, sale: { id: 'confirmed-sale' } };
  });
  try {
    const sale = { id: 'sale-race-1', timestamp: '2026-08-29T12:34:56.000Z', total: '10', subtotal: '10',
      status: 'closed', items: [{ id: 'product-a', name: 'Producto', quantity: 1, price: 10, cost: 4 }],
      paymentMethod: 'cash', abono: '10', saldoPendiente: '0' };
    const failure = await salesCloudCashierService.processCloudCashierSale({ sale, processedItems: sale.items,
      paymentData: { paymentMethod: 'cash', amountPaid: 10, cashSessionId: 'session-a' }, total: '10' })
      .catch(error => error);
    expect(failure).toMatchObject({
      isFinancialOperationAmbiguous: true,
      financialStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      financialResponseValidated: true
    });
    expect(executeCalls()).toHaveLength(1);
    expect((await getFinancialIntent(failure.financialIntentId)).status).toBe('DISPATCHING');
  } finally { vi.unstubAllEnvs(); }
});


it('recognizes Cloud confirmation when a real same-session refresh removes POS', async () => {
  const tenant = runtime.handle.tenant;
  const authority = createActorRuntimeController({ getTenantAuthority: () => tenant });
  authority.beginAuthentication({ actorType: 'staff' });
  authority.grant({ actorType: 'staff', actorId: 'actor-a', sessionId: 'session-a', deviceRef: 'device-a', permissions: ['pos'] });
  runtime.handle = authority.capture();
  runtime.execute.mockImplementation(async () => {
    authority.refreshStaffPermissions({ captured: runtime.handle, actorId: 'actor-a', permissions: [] });
    return { success: true, sale: { id: 'confirmed-sale' } };
  });
  const options = { operationType: SALE_OPERATION, request: saleRequest(), licenseKey: 'fixture-license',
    idempotencyKey: 'same-session-refresh', cashSessionId: 'session-a', actorHandle: runtime.handle, projectionRequired: false };
  const result = await executeNewFinancialIntent(options);
  expect(result.response.success).toBe(true);
  expect((await getFinancialIntent(result.intentId)).status).toBe('COMPLETED');
  await expect(executeNewFinancialIntent({ ...options, idempotencyKey: 'new-operation' }))
    .rejects.toMatchObject({ code: 'ACTOR_PERMISSION_DENIED' });
  expect(executeCalls()).toHaveLength(1);
});

describe('protected Cloud ecommerce allocation', () => {
  const setup = async (operationType = SALE_OPERATION) => {
    const ecommerceOrderId = '5a4e815d-380f-4fda-bd53-dc63403a4270';
    const generation = '9afd2bf5-677f-4c7a-836a-077fb671ca95';
    const orderId = 'ecom-' + ecommerceOrderId, attemptId = 'local-attempt', conversionAttemptId = 'remote-attempt';
    const handle = runtime.handle;
    const conversionKey = 'ecommerce:' + ecommerceOrderId;
    const idempotencyKey = conversionKey + ':' + generation;
    const request = saleRequest();
    request.sale = { ...request.sale, id: orderId, local_sale_id: orderId, sales_channel: 'ecommerce',
      ecommerce_order_id: ecommerceOrderId,
      ...(operationType === 'sale.credit' ? { customer_id: 'checkout-credit-customer', payment_method: 'credit',
        amount_paid: '0', balance_due: '10' } : {}),
      metadata: { ecommerceConversionKey: conversionKey, cloudInventoryEffects: true } };
    if (operationType === 'sale.credit') {
      request.customer_id = 'checkout-credit-customer';
      request.payments = [];
    }
    await runtime.database.table('sales').add({
      id: orderId, status: 'open', origin: 'ecommerce', checkoutDraft: true, isLockedForCheckout: true,
      ecommerceOrderId, ecommerceLicenseIdentity: 'context-a', ecommerceClaimToken: 'token-a',
      ecommerceCloudAuthorityGeneration: generation, ecommerceCloudAuthorityState: 'cloud_preparing',
      ecommerceCloudAuthorityDeviceRef: 'server-device', ecommerceCloudLocalDeviceRef: handle.deviceRef,
      ecommerceCloudTenantOpaqueId: handle.tenant.opaqueId, ecommerceCloudTenantDatabaseName: handle.tenant.databaseName,
      ecommerceConversionAttemptId: conversionAttemptId, ecommerceConversionActorIdentity: handle.actorKey,
      ecommerceCanonicalCheckoutAttemptId: attemptId, ecommerceCheckoutLockAttemptId: conversionAttemptId,
      ecommerceCheckoutLockActorIdentity: handle.actorKey, ecommerceConversionStatus: 'processing_sale',
      ecommercePaymentConfirmedAt: new Date().toISOString(), checkoutCloudAuthorityVersion: 1,
      checkoutAttemptId: attemptId, checkoutActorKey: handle.actorKey, checkoutActorGeneration: handle.generation,
      checkoutDeviceRef: handle.deviceRef, checkoutTenantOpaqueId: handle.tenant.opaqueId,
      checkoutTenantDatabaseName: handle.tenant.databaseName,
      ecommerceCheckoutSnapshot: { ecommerceOrderId, ecommerceConversionKey: conversionKey,
        ecommerceActorIdentity: handle.actorKey, ecommerceLicenseIdentity: 'context-a' }
    });
    runtime.bind.mockImplementation(async args => {
      const row = await runtime.database.table('financial_intents').where('idempotencyKey').equals(idempotencyKey).first();
      const sale = await runtime.database.table('sales').get(orderId);
      expect(row).toMatchObject({ status: 'PREPARED', dispatchAttemptCount: 0, requestPayload: request });
      expect(row.recoveryLeaseId).toBeTruthy();
      expect(sale.checkoutFinancialIntentId).toBe(row.id);
      expect(args.p_request_hash).toBe(row.requestHash);
      expect(args.p_request).toEqual(row.requestPayload);
      expect(args.p_operation_type).toBe(operationType);
      return { data: { success: true, generation, attemptId: conversionAttemptId,
        claimToken: 'token-a', financialKey: idempotencyKey }, error: null };
    });
    runtime.execute.mockResolvedValue({ success: true, sale: { id: orderId } });
    return { operationType, request, licenseKey: 'fixture-license', idempotencyKey,
      cashSessionId: 'session-a', actorHandle: handle, projectionRequired: false,
      checkoutBinding: { orderId, attemptId } };
  };
  const dedicatedCalls = () => runtime.rpcCalls.filter(({name}) => name === 'ecommerce_execute_pos_cloud_authority_v1');
  it('atomically binds SALES + FIN01 before RPC and admits only one dedicated dispatch', async () => {
    const options = await setup();
    const results = await Promise.allSettled([executeNewCloudEcommerceFinancialIntent(options),
      executeNewCloudEcommerceFinancialIntent(options)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(runtime.bind).toHaveBeenCalledTimes(1);
    expect(dedicatedCalls()).toHaveLength(1);
    expect(executeCalls()).toHaveLength(0);
    const row = await runtime.database.table('financial_intents').where('idempotencyKey').equals(options.idempotencyKey).first();
    expect(row).toMatchObject({ status: 'COMPLETED', dispatchAttemptCount: 1 });
    expect(dedicatedCalls()[0].args.p_request_hash).toBe(row.requestHash);
    expect(dedicatedCalls()[0].args.p_request).toEqual(row.requestPayload);
    expect(await runtime.database.table('sales').get(options.checkoutBinding.orderId)).toMatchObject({
      ecommerceCloudAuthorityState: 'cloud_active', checkoutFinancialIntentId: row.id,
      ecommerceCloudBoundRequestHash: row.requestHash
    });
  });
  it('binds and dispatches credit ecommerce with the same sale.credit identity', async () => {
    const options = await setup('sale.credit');
    const result = await executeNewCloudEcommerceFinancialIntent(options);
    expect(result.response.success).toBe(true);
    expect(runtime.bind).toHaveBeenCalledOnce();
    expect(runtime.bind.mock.calls[0][0]).toMatchObject({
      p_operation_type: 'sale.credit',
      p_request: expect.objectContaining({ customer_id: 'checkout-credit-customer',
        sale: expect.objectContaining({ payment_method: 'credit', amount_paid: '0', balance_due: '10' }) })
    });
    const row = await runtime.database.table('financial_intents').where('idempotencyKey').equals(options.idempotencyKey).first();
    expect(row).toMatchObject({ operationType: 'sale.credit', status: 'COMPLETED' });
    expect(dedicatedCalls()).toHaveLength(1);
    expect(dedicatedCalls()[0].args.p_operation_type).toBe('sale.credit');
    expect(dedicatedCalls()[0].args.p_request_hash).toBe(row.requestHash);
    expect(dedicatedCalls()[0].args.p_request).toEqual(row.requestPayload);
    expect(executeCalls()).toHaveLength(0);
  });
  it('parks only an owner-verified uncertain Cloud attempt, without mutating FIN01 or admitting another dispatch', async () => {
    const options = await setup();
    runtime.execute.mockRejectedValueOnce(new Error('Failed to fetch'));
    await expect(executeNewCloudEcommerceFinancialIntent(options)).rejects.toBeTruthy();
    const sales = runtime.database.table('sales');
    const intents = runtime.database.table('financial_intents');
    const row = await intents.where('idempotencyKey').equals(options.idempotencyKey).first();
    const order = await sales.get(options.checkoutBinding.orderId);
    expect(row).toMatchObject({ status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, recoveryLeaseId: null });
    const remote = { success: true, cloudAuthorityState: 'cloud_active', cloudAuthorityGeneration: order.ecommerceCloudAuthorityGeneration,
      orderId: order.ecommerceOrderId, draftId: order.id, reservedSaleId: order.id,
      conversionAttemptId: order.ecommerceConversionAttemptId, conversionKey: order.ecommerceCheckoutSnapshot.ecommerceConversionKey,
      financialKey: row.idempotencyKey, requestHash: row.requestHash };
    const args = { db: runtime.database, stores: { SALES: 'sales', FINANCIAL_INTENTS: 'financial_intents' },
      orderId: order.id, attemptId: order.checkoutAttemptId, actorHandle: options.actorHandle, remote, assertIdle: () => true };
    expect(await parkCloudEcommerceReview({ ...args, remote: { ...remote, requestHash: 'wrong' } })).toMatchObject({ success: false });
    expect(await parkCloudEcommerceReview({ ...args, assertIdle: () => false })).toMatchObject({ success: false, code: 'CHECKOUT_PROCESSING' });
    expect(await parkCloudEcommerceReview({ ...args, actorHandle: { ...options.actorHandle, actorKey: 'admin:other' } })).toMatchObject({ success: false });
    expect(await parkCloudEcommerceReview({ ...args, inspectOnly: true })).toMatchObject({ success: true });
    expect((await sales.get(order.id)).checkoutEcommerceReview).toBeUndefined();
    expect(await parkCloudEcommerceReview(args)).toMatchObject({ success: true });
    expect(await intents.get(row.id)).toEqual(row);
    runtime.database.close(); await runtime.database.open();
    const parked = await sales.get(order.id);
    expect(isParkedCloudEcommerceReview(parked)).toBe(true);
    expect(parked).toMatchObject({ isLockedForCheckout: true, checkoutAttemptId: order.checkoutAttemptId,
      checkoutFinancialIntentId: row.id, checkoutFinancialIdempotencyKey: row.idempotencyKey });
    expect(countCommercialOrders(new Map([[order.id, parked], ['new-order', { id: 'new-order' }]]))).toBe(1);
    expect(isParkedCloudEcommerceReview({ ...parked, checkoutAttemptId: 'different' })).toBe(false);
    expect(await recoverFinancialIntent({ intentId: row.id, licenseKey: options.licenseKey, actorHandle: options.actorHandle }))
      .toMatchObject({ outcome: 'receipt_not_found_no_resend' });
    expect(dedicatedCalls()).toHaveLength(1);
    expect(executeCalls()).toHaveLength(0);
  });
  it('preserves the prepared identity when the binding response is lost; recovery is receipt-only', async () => {
    const options = await setup();
    runtime.bind.mockRejectedValueOnce(new Error('response lost'));
    await expect(executeNewCloudEcommerceFinancialIntent(options)).rejects.toThrow('response lost');
    const row = await runtime.database.table('financial_intents').where('idempotencyKey').equals(options.idempotencyKey).first();
    expect(row).toMatchObject({ status: 'PREPARED', dispatchAttemptCount: 0 });
    await expect(recoverFinancialIntent({ intentId: row.id, licenseKey: options.licenseKey,
      actorHandle: options.actorHandle })).resolves.toMatchObject({ outcome: 'checkout_dispatch_review_required' });
    expect(dedicatedCalls()).toHaveLength(0);
    expect(executeCalls()).toHaveLength(0);
    expect(await getFinancialIntent(row.id)).toMatchObject({ requestHash: row.requestHash, requestPayload: row.requestPayload,
      status: 'PREPARED', dispatchAttemptCount: 0 });
  });
  it('rebinds and explicitly resumes the same prepared Cloud intent after a lost binding response', async () => {
    const options = await setup('sale.credit');
    const originalBind = runtime.bind.getMockImplementation();
    runtime.bind.mockImplementationOnce(async args => {
      await originalBind(args); // The server accepted the binding; its response is lost.
      throw new Error('response lost after Cloud binding');
    });
    await expect(executeNewCloudEcommerceFinancialIntent(options))
      .rejects.toThrow('response lost after Cloud binding');

    const row = await runtime.database.table('financial_intents')
      .where('idempotencyKey').equals(options.idempotencyKey).first();
    expect(row).toMatchObject({ status: 'PREPARED', dispatchAttemptCount: 0 });
    await runtime.database.table('sales').update(options.checkoutBinding.orderId, {
      ecommerceConversionStatus: 'error'
    });
    runtime.receipt.mockResolvedValue({ status: 'NOT_FOUND' });

    const authority = await bindPreparedCloudEcommerceFinancialIntent({
      intentId: row.id,
      orderId: options.checkoutBinding.orderId,
      licenseKey: options.licenseKey,
      actorHandle: options.actorHandle
    });
    expect(authority).toEqual({
      orderId: options.checkoutBinding.orderId,
      remoteOrderId: '5a4e815d-380f-4fda-bd53-dc63403a4270',
      generation: '9afd2bf5-677f-4c7a-836a-077fb671ca95'
    });
    const binds = runtime.rpcCalls.filter(({ name }) => name === 'ecommerce_acquire_pos_cloud_authority_v1');
    expect(binds).toHaveLength(2);
    expect(binds[1].args.p_financial_key).toBe(row.idempotencyKey);
    expect(binds[1].args.p_request_hash).toBe(row.requestHash);
    expect(binds[1].args.p_request).toEqual(row.requestPayload);
    expect(await runtime.database.table('sales').get(options.checkoutBinding.orderId)).toMatchObject({
      ecommerceCloudAuthorityState: 'cloud_active',
      ecommerceCloudBoundRequestHash: row.requestHash
    });

    const result = await recoverFinancialIntent({
      intentId: row.id,
      licenseKey: options.licenseKey,
      actorHandle: options.actorHandle,
      cloudAuthority: authority
    });
    expect(result).toMatchObject({ outcome: 'first_dispatch' });
    expect(dedicatedCalls()).toHaveLength(1);
    expect(executeCalls()).toHaveLength(0);
    expect(dedicatedCalls()[0].args.p_financial_key).toBe(row.idempotencyKey);
    expect(dedicatedCalls()[0].args.p_request_hash).toBe(row.requestHash);
    expect(dedicatedCalls()[0].args.p_request).toEqual(row.requestPayload);
    expect(await getFinancialIntent(row.id)).toMatchObject({
      status: 'COMPLETED', dispatchAttemptCount: 1, idempotencyKey: row.idempotencyKey,
      requestHash: row.requestHash, requestPayload: row.requestPayload
    });
  });
});

// R0: connect the hook's injected conflict to the real ledger classifier.
it('R0 a real FIN01 dispatch conflict persists protected identity and cannot be cancelled as rollback', async () => {
  const {intent,orderId,attemptId}=await createLinkedUnsentCheckout('r0-conflict-k');
  runtime.execute.mockRejectedValueOnce({code:'P0001',message:'IDEMPOTENCY_CONFLICT',details:null});
  await expect(executeFinancialIntent({intent,licenseKey:'fixture-license',actorHandle:runtime.handle}))
    .rejects.toMatchObject({code:'P0001'});
  const persisted=await getFinancialIntent(intent.id);
  expect(persisted).toMatchObject({status:'CONFLICT',lastReceiptStatus:'CONFLICT',lastProtocolCode:'IDEMPOTENCY_CONFLICT',dispatchAttemptCount:1,
    idempotencyKey:intent.idempotencyKey,requestHash:intent.requestHash});
  const row=await runtime.database.table('sales').get(orderId);
  await expect(releaseUnsentCheckoutFinancialIntent({intentId:intent.id,orderId,attemptId,actorHandle:runtime.handle})).resolves.toMatchObject({outcome:'pending'});
  expect(await runtime.database.table('sales').get(orderId)).toEqual(row);
  expect((await getFinancialIntent(intent.id)).dispatchAttemptCount).toBe(1);
  expect(executeCalls()).toHaveLength(1);
  console.info('R0 LEDGER OBSERVED',JSON.stringify({status:persisted.status,receipt:persisted.lastReceiptStatus,dispatch:1,locked:row.isLockedForCheckout}));
});

it('R1 a commercially parked review cannot redispatch even under a new explicit recovery lease',async()=>{
  const {intent,orderId,attemptId}=await createLinkedUnsentCheckout('r1-blocked-no-redispatch');
  runtime.execute.mockRejectedValueOnce({code:'P0001',message:'Generic rejected cashier transaction',details:null});
  await expect(executeFinancialIntent({intent,licenseKey:'fixture-license',actorHandle:runtime.handle})).rejects.toMatchObject({code:'P0001'});
  const blocked=await getFinancialIntent(intent.id);
  expect(blocked).toMatchObject({status:'BLOCKED',dispatchAttemptCount:1});
  await runtime.database.table('sales').update(orderId,{checkoutContinuityVersion:1,checkoutParkedAttemptId:attemptId,checkoutDirectReviewHashV1:blocked.requestHash});
  const claim=await claimFinancialIntentRecovery({intentId:intent.id,actorHandle:runtime.handle});
  try {
    await expect(executeBlockedFinancialIntentForRecovery({intentId:intent.id,licenseKey:'fixture-license',actorHandle:runtime.handle,recoveryLeaseId:claim.recoveryLeaseId}))
      .rejects.toMatchObject({code:'FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED'});
    expect(executeCalls()).toHaveLength(1);
    expect(await getFinancialIntent(intent.id)).toMatchObject({status:'BLOCKED',dispatchAttemptCount:1,requestHash:blocked.requestHash});
    expect(await runtime.database.table('sales').get(orderId)).toMatchObject({isLockedForCheckout:true,checkoutParkedAttemptId:attemptId});
  }finally{await releaseFinancialIntentRecoveryClaim({intentId:intent.id,leaseId:claim.recoveryLeaseId,actorHandle:runtime.handle});}
});

it('R1.1 tracks a delayed receipt until recovery finishes and leaves the attempted sale protected', async () => {
  const intent = await createIntent('r11-delayed');
  await runtime.database.table('financial_intents').update(intent.id, { status: 'PENDING_RECEIPT', dispatchAttemptCount: 1 });
  let arrive, finish;
  const entered = new Promise(resolve => { arrive = resolve; });
  runtime.receipt.mockImplementation(() => { arrive(); return new Promise(resolve => { finish = resolve; }); });
  const recovery = recoverFinancialIntent({ intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle });
  await entered;
  try {
    expect(getPendingActorOperations()).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'financialIntent.recover' })]));
    expect(() => assertActorSessionCanClose({ tenant: runtime.handle.tenant, actorKey: runtime.handle.actorKey })).toThrow('ACTOR_HANDOFF_PENDING_OPERATIONS');
  } finally {
    finish({ status: 'NOT_FOUND' });
    await recovery;
  }
  expect(getPendingActorOperations()).toHaveLength(0);
  expect(await getFinancialIntent(intent.id)).toMatchObject({ status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, recoveryLeaseId: null });
  expect(executeCalls()).toHaveLength(0);
});

it('R1.1 clears an expired lease only for its unchanged owner', async () => {
  const intent = await createIntent('r11-expired-release');
  const claim = await claimFinancialIntentRecovery({ intentId: intent.id, actorHandle: runtime.handle, currentTime: Date.now() - 5000, leaseMs: 1000 });
  await releaseFinancialIntentRecoveryClaim({ intentId: intent.id, leaseId: claim.recoveryLeaseId, actorHandle: runtime.handle });
  expect(await getFinancialIntent(intent.id)).toMatchObject({ recoveryLeaseId: null, recoveryLeaseUntil: null, status: 'PREPARED', dispatchAttemptCount: 0 });
});

it('R1.1 keeps projection repair active until projection settles', async () => {
  const intent = await createIntent('r11-projection');
  await runtime.database.table('financial_intents').update(intent.id, {
    status: 'COMPLETED', projectionStatus: 'PENDING', responsePayload: { success: true, sale: { id: 'cloud-a' } }
  });
  let arrive, finish;
  const entered = new Promise(resolve => { arrive = resolve; });
  const project = () => { arrive(); return new Promise(resolve => { finish = resolve; }); };
  const recovery = recoverFinancialIntent({ intentId: intent.id, actorHandle: runtime.handle, project });
  await entered;
  try {
    expect(getPendingActorOperations()).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'financialIntent.recover' })]));
    expect((await getFinancialIntent(intent.id)).projectionStatus).toBe('PENDING');
  } finally { finish({}); await recovery; }
  expect(getPendingActorOperations()).toHaveLength(0);
  expect(await getFinancialIntent(intent.id)).toMatchObject({ projectionStatus: 'APPLIED', recoveryLeaseId: null });
  expect(executeCalls()).toHaveLength(0);
});

it('R1.1 interruption releases activity and the lease without redispatch', async () => {
  const intent = await createIntent('r11-interrupted');
  await runtime.database.table('financial_intents').update(intent.id, { status: 'PENDING_RECEIPT', dispatchAttemptCount: 1 });
  runtime.receipt.mockRejectedValue(new Error('offline'));
  await expect(recoverFinancialIntent({ intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle }))
    .resolves.toMatchObject({ outcome: 'receipt_unavailable' });
  expect(getPendingActorOperations()).toHaveLength(0);
  expect(await getFinancialIntent(intent.id)).toMatchObject({ status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, recoveryLeaseId: null });
  expect(executeCalls()).toHaveLength(0);
});

it('R1.1 remains active past lease expiry and rejects a late receipt without redispatch', async () => {
  const intent = await createIntent('r11-late-receipt');
  await runtime.database.table('financial_intents').update(intent.id, { status: 'PENDING_RECEIPT', dispatchAttemptCount: 1 });
  let arrive, finish;
  const entered = new Promise(resolve => { arrive = resolve; });
  runtime.receipt.mockImplementation(() => { arrive(); return new Promise(resolve => { finish = resolve; }); });
  const recovery = recoverFinancialIntent({ intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle });
  await entered;
  await runtime.database.table('financial_intents').update(intent.id, { recoveryLeaseUntil: '2020-01-01T00:00:00.000Z' });
  try {
    expect(getPendingActorOperations()).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'financialIntent.recover' })]));
    expect(() => assertActorSessionCanClose({ tenant: runtime.handle.tenant, actorKey: runtime.handle.actorKey })).toThrow('ACTOR_HANDOFF_PENDING_OPERATIONS');
  } finally { finish({ status: 'COMPLETED', result: { success: true, sale: { id: 'cloud-a' } } }); }
  await expect(recovery).rejects.toThrow('FINANCIAL_RECOVERY_LEASE_EXPIRED');
  expect(getPendingActorOperations()).toHaveLength(0);
  expect(await getFinancialIntent(intent.id)).toMatchObject({ status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, recoveryLeaseId: null });
  expect(executeCalls()).toHaveLength(0);
});

it('R1.1 expired residual claims are quiescent only for a strictly bound review', async () => {
  const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('r11-quiescent');
  await runtime.database.table('financial_intents').update(intent.id, {
    status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, firstDispatchAt: '2026-01-01T00:00:00Z', lastDispatchAt: '2026-01-01T00:00:00Z',
    recoveryLeaseId: 'abandoned', recoveryLeaseUntil: '2026-01-01T00:00:00.000Z'
  });
  await runtime.database.table('sales').update(orderId, {
    checkoutActorGeneration: runtime.handle.generation, checkoutContinuityVersion: 1,
    checkoutParkedAttemptId: attemptId, checkoutDirectReviewHashV1: intent.requestHash
  });
  const order = await runtime.database.table('sales').get(orderId);
  const row = await getFinancialIntent(intent.id);
  expect(isQuiescentDirectCheckoutReview(order, row, runtime.handle.tenant)).toBe(true);
  for (const [recoveryLeaseId, recoveryLeaseUntil] of [[null, null], [undefined, undefined], [null, undefined], [undefined, null]]) {
    expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseId, recoveryLeaseUntil }, runtime.handle.tenant)).toBe(true);
  }
  for (const [recoveryLeaseId, recoveryLeaseUntil] of [
    ['lease', '0'], ['lease', '01/02/2000'], ['lease', '2001-02-29T00:00:00.000Z'],
    ['lease', '2000-01-01T00:00:00Z'], [false, false], [0, 0], ['', ''], [null, false], [0, null], [false, null], [null, 0], [null, ''], ['', null], ['lease', '   '], [{}, null]]) {
    expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseId, recoveryLeaseUntil }, runtime.handle.tenant)).toBe(false);
  }
  expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseUntil: new Date(Date.now() + 60000).toISOString() }, runtime.handle.tenant)).toBe(false);
  expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseUntil: 'invalid' }, runtime.handle.tenant)).toBe(false);
  expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseUntil: 0 }, runtime.handle.tenant)).toBe(false);
  expect(isQuiescentDirectCheckoutReview(order, { ...row, recoveryLeaseId: null }, runtime.handle.tenant)).toBe(false);
  expect(isQuiescentDirectCheckoutReview(order, { ...row, requestHash: 'different' }, runtime.handle.tenant)).toBe(false);
  expect(countCommercialOrders(new Map([[orderId, order], ['new-sale', { id: 'new-sale', items: [{ id: 'x' }] }]]))).toBe(1);
  expect(row).toMatchObject({ status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, idempotencyKey: intent.idempotencyKey });
});

it('R1.4 requires a canonical expiry and a valid clock', () => {
  const lease = { recoveryLeaseId: 'claim', recoveryLeaseUntil: new Date(1000).toISOString() };
  expect(classifyCheckoutLease({})).toBe('ABSENT');
  expect(classifyCheckoutLease(lease, 999)).toBe('ACTIVE');
  expect(classifyCheckoutLease(lease, 1000)).toBe('EXPIRED');
  expect(classifyCheckoutLease(lease, 1001)).toBe('EXPIRED');
  for (const now of [NaN, Infinity, null, '1001', 1e20]) {
    expect(classifyCheckoutLease(lease, now)).toBe('INVALID');
  }
  for (const value of [undefined, null, ' ', '', false, 0, {}]) {
    expect(classifyCheckoutLease({ ...lease, recoveryLeaseId: value })).toBe('INVALID');
    expect(classifyCheckoutLease({ ...lease, recoveryLeaseUntil: value })).toBe('INVALID');
  }
});

it.each([false, true])('retains protected BLOCKED evidence across reopen without owning checkout (modern=%s)', async modern => {
  const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('protected-k');
  const db = runtime.database;
  const sales = db.table('sales');
  const intents = db.table('financial_intents');
  const tenant = runtime.handle.tenant;
  configureActorOperationalPersistence({ db, salesStore: 'sales' });
  const refresh = () => refreshPersistedActorCheckoutOwnership({ tenant });
  await intents.update(intent.id, {
    status: 'BLOCKED', lastReceiptStatus: 'BLOCKED', dispatchAttemptCount: 1,
    firstDispatchAt: '2026-01-01T00:00:00Z', lastDispatchAt: '2026-01-01T00:00:00Z'
  });
  await sales.update(orderId, { checkoutActorGeneration: runtime.handle.generation });
  expect(await refresh()).toHaveLength(1);
  await sales.update(orderId, { checkoutParkedAttemptId: attemptId,
    ...(modern ? { checkoutContinuityVersion: 1, checkoutDirectReviewHashV1: intent.requestHash } : {}) });
  const order = await sales.get(orderId);
  const row = await intents.get(intent.id);
  db.close();
  await db.open();
  expect(countCommercialOrders(new Map([[orderId, order]]))).toBe(0);
  expect(await refresh()).toHaveLength(0);
  const expectedReviews = [{ id: orderId, attempt: attemptId, intent: intent.id }];
  await expect(refreshPersistedActorCheckoutOwnership({ tenant, expectedReviews })).resolves.toEqual([]);
  const stale = [{ ...expectedReviews[0], attempt: 'another-attempt' }];
  await expect(refreshPersistedActorCheckoutOwnership({ tenant, expectedReviews: stale }))
    .rejects.toThrow('CHECKOUT_REVIEW_UNVERIFIED');
  const unavailable = vi.spyOn(intents, 'get').mockRejectedValueOnce(new Error('unavailable'));
  await expect(refreshPersistedActorCheckoutOwnership({ tenant, expectedReviews }))
    .rejects.toThrow('CHECKOUT_REVIEW_UNVERIFIED');
  unavailable.mockRestore();
  expect(await sales.get(orderId)).toEqual(order);
  expect(await intents.get(intent.id)).toEqual(row);
  expect(executeCalls()).toHaveLength(0);
  for (const change of [
    { originDeviceRef: 'other' }, { cashSessionId: 'other' }, { canonicalRequest: {} },
    { requestHash: 'sha256:' + '0'.repeat(64) }, { recoveryLeaseId: 'partial' },
    { recoveryLeaseId: 'live', recoveryLeaseUntil: new Date(Date.now() + 60000).toISOString() }
  ]) {
    await intents.put({ ...row, ...change });
    expect(await refresh()).toHaveLength(1);
  }
  await intents.put(row);
  await intents.add({ ...row, id: 'duplicate', idempotencyKey: 'duplicate-k' });
  expect(await refresh()).toHaveLength(1);
  await intents.delete('duplicate');
  await sales.update(orderId, { checkoutContinuityVersion: 1, checkoutDirectReviewHashV1: null });
  expect(await refresh()).toHaveLength(1);
  await sales.put(order);
  expect(await refresh()).toHaveLength(0);
});

describe('S1 direct checkout integrity', () => {
  it('S1 probe 1 never dispatches a bound PREPARED sale on passive NOT_FOUND', async () => {
    const { intent } = await createLinkedUnsentCheckout();
    const options = { intentId: intent.id, actorHandle: runtime.handle, licenseKey: 'fixture-license' };
    await recoverFinancialIntent(options);
    expect(executeCalls()).toHaveLength(0);
    await expect(executePreparedFinancialIntentForRecovery(options)).rejects.toThrow('FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED');
    expect(executeCalls()).toHaveLength(0);
  });

  it('S1 probe 2 preserves a confirmed operation on NOT_FOUND', async () => {
    const intent = await createCompletedProjectionRepair({ ecommerce: false });
    const { refreshFinancialIntentReceipt } = await import('../financialReceiptReconciliation');
    await refreshFinancialIntentReceipt({ intentId: intent.id, licenseKey: 'fixture-license', actorHandle: runtime.handle });
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: 'COMPLETED', responsePayload: intent.responsePayload, completedAt: intent.completedAt, projectionStatus: 'FAILED'
    });
    expect(executeCalls()).toHaveLength(0);
  });

  it('S1 case 13 retains the malformed lease and linked cart', async () => {
    const { intent, orderId, attemptId } = await createLinkedUnsentCheckout();
    await runtime.database.financial_intents.update(intent.id, { recoveryLeaseId: 'owner', recoveryLeaseUntil: 'malformed' });
    const before = await getFinancialIntent(intent.id);
    const result = await releaseUnsentCheckoutFinancialIntent({ intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle });
    expect(result.outcome).toBe('pending');
    expect(await getFinancialIntent(intent.id)).toEqual(before);
    expect((await runtime.database.sales.get(orderId)).isLockedForCheckout).toBe(true);
  });
});

describe('S1 receipt and authority fences', () => {
  const refresh = async intent => (await import('../financialReceiptReconciliation')).refreshFinancialIntentReceipt({
    intentId: intent.id, actorHandle: runtime.handle, licenseKey: 'fixture-license'
  });

  it.each(['PROCESSING', 'CONFLICT', 'malformed', 'different', 'same', 'timeout'])('preserves APPLIED on %s', async kind => {
    const intent = await createCompletedProjectionRepair({ ecommerce: false });
    await runtime.database.financial_intents.update(intent.id, { projectionStatus: 'APPLIED' });
    if (kind === 'timeout') runtime.receipt.mockRejectedValueOnce(new Error('timeout'));
    else runtime.receipt.mockResolvedValueOnce(['same', 'different'].includes(kind)
      ? { status: 'COMPLETED', result: kind === 'same' ? intent.responsePayload : { success: true, sale: { id: 'other' } } }
      : kind === 'malformed' ? {} : { status: kind });
    const result = await refresh(intent);
    const row = await getFinancialIntent(intent.id);
    expect(row).toMatchObject({ status: 'COMPLETED', projectionStatus: 'APPLIED', responsePayload: intent.responsePayload,
      completedAt: intent.completedAt, idempotencyKey: intent.idempotencyKey, requestHash: intent.requestHash });
    if (kind === 'same') expect(result.outcome).toBe('receipt_completed');
    if (kind === 'different') expect(row.receiptDiscrepancy).toBe('FINANCIAL_RECEIPT_MISMATCH');
    expect(executeCalls()).toHaveLength(0);
  });

  it.each(['lease', 'actor', 'identity'])('rejects a late response after a change of %s', async kind => {
    const intent = await createCompletedProjectionRepair({ ecommerce: false });
    runtime.receipt.mockImplementationOnce(async () => {
      expect((await refresh(intent)).outcome).toBe('lease_held');
      if (kind === 'actor') runtime.handle.assertCurrent.mockImplementation(() => { throw new Error('revoked'); });
      else await runtime.database.financial_intents.update(intent.id, kind === 'lease'
        ? { recoveryLeaseId: 'replacement' } : { requestHash: 'changed' });
      return { status: 'CONFLICT' };
    });
    await expect(refresh(intent)).rejects.toThrow(/LEASE_LOST|IDENTITY_CHANGED|revoked/);
    const row = await runtime.database.financial_intents.get(intent.id);
    expect(row.receiptDiscrepancy).toBeUndefined();
    expect(row.responsePayload).toEqual(intent.responsePayload);
    if (kind === 'lease') expect(row.recoveryLeaseId).toBe('replacement');
    expect(runtime.receipt).toHaveBeenCalledTimes(1);
  });

  it.each([null, false, NaN, Infinity, '123'])('rejects invalid claim clock %j', async currentTime => {
    const { intent } = await createLinkedUnsentCheckout();
    await expect(claimFinancialIntentRecovery({ intentId: intent.id, actorHandle: runtime.handle, currentTime }))
      .rejects.toThrow('FINANCIAL_RECOVERY_LEASE_HELD');
  });
});

it('S1 checks lease replacement after discovery before sending', async () => {
  await expect(executeNewFinancialIntent({
    operationType: SALE_OPERATION, request: saleRequest(), licenseKey: 'fixture-license',
    idempotencyKey: 'delayed', cashSessionId: 'session-a', actorHandle: runtime.handle,
    beforeFinancialDispatch: ({ intent }) => runtime.database.financial_intents.update(intent.id, {
      recoveryLeaseId: 'replacement'
    })
  })).rejects.toThrow();
  expect(executeCalls()).toHaveLength(0);
  expect((await runtime.database.financial_intents.toArray())[0]).toMatchObject({
    status: 'DISPATCHING', dispatchAttemptCount: 1, recoveryLeaseId: 'replacement'
  });
});

it('S1 accepts a proven historical abort but blocks tampered evidence', async () => {
  const { releaseCheckoutWithoutIntent } = await import('../checkoutAttemptRecovery');
  const { intent, orderId, attemptId } = await createLinkedUnsentCheckout();
  const order = await runtime.database.sales.get(orderId);
  await releaseUnsentCheckoutFinancialIntent({ intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle });
  const later = { ...order, checkoutAttemptId: 'later', checkoutFinancialIntentId: null, checkoutFinancialIdempotencyKey: null };
  const release = () => releaseCheckoutWithoutIntent({ db: runtime.database, orderId, attemptId: 'later',
    actorHandle: runtime.handle, stores: { SALES: 'sales', TRANSACTION_LOG: 'transaction_log', FINANCIAL_INTENTS: 'financial_intents' } });
  await runtime.database.sales.put(later);
  expect((await release()).outcome).toBe('released');
  await runtime.database.sales.put(later);
  await runtime.database.financial_intents.update(intent.id, { requestHash: 'sha256:' + '0'.repeat(64) });
  expect((await release()).outcome).toBe('pending');
  expect(await runtime.database.sales.get(orderId)).toEqual(later);
});

it.each([
  ['checkout-order-a:stable-device', 'released'],
  ['checkout-order-a:stable-device:attempt:checkout-attempt-a', 'released'],
  ['checkout-order-a:stable-device:attempt:other', 'pending'],
  ['other:stable-device', 'pending']
])('S1 validates the device-qualified sale key %s', async (suffix, outcome) => {
  const { intent, orderId, attemptId } = await createLinkedUnsentCheckout('sales.cloud_commit.inventory:' + suffix);
  const result = await releaseUnsentCheckoutFinancialIntent({ intentId: intent.id, orderId, attemptId, actorHandle: runtime.handle });
  expect(result.outcome).toBe(outcome);
  expect(executeCalls()).toHaveLength(0);
});
