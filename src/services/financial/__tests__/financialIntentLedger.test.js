import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => {
  const rows = new Map();
  const envelope = (endpoint, args, payload) => ({
    contract_version: 2,
    tenant_id: 'tenant-a',
    endpoint,
    family: endpoint === 'pos_record_customer_payment_v2' ? 'customer_credit' : 'financial_operations',
    ...(endpoint === 'pos_record_customer_payment_v2' ? { customer_id: args.p_customer_id } : {
      customer_projection_scope: 'OPERATION_RESULT'
    }),
    payload,
    customer_projections: [],
    operation: {
      idempotency_key: args.p_idempotency_key,
      ...(args.p_request_hash ? { request_hash: args.p_request_hash } : {})
    }
  });
  const table = {
    async add(row) {
      if ([...rows.values()].some((candidate) => candidate.idempotencyKey === row.idempotencyKey)) {
        const error = new Error('ConstraintError');
        error.name = 'ConstraintError';
        throw error;
      }
      rows.set(row.id, structuredClone(row));
    },
    async get(id) { return rows.has(id) ? structuredClone(rows.get(id)) : undefined; },
    async update(id, changes) { rows.set(id, { ...rows.get(id), ...structuredClone(changes) }); },
    where(index) { return {
      anyOf: (...values) => ({ toArray: async () => [...rows.values()].filter((row) => values.includes(row[index])).map((row) => structuredClone(row)) }),
      equals: (value) => ({
        toArray: async () => [...rows.values()].filter((row) => row[index] === value).map((row) => structuredClone(row)),
        first: async () => structuredClone([...rows.values()].find((row) => row[index] === value))
      })
    }; }
  };
  const makeHandle = (actorKey = 'admin:actor-a') => {
    let current = true;
    return {
      actorKey,
      actorType: actorKey.split(':')[0],
      actorId: actorKey.split(':')[1],
      sessionId: 'session-a',
      generation: 1,
      deviceRef: 'device-a',
      tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
      assertCurrent() {
        if (!current) {
          const error = new Error('ACTOR_CONTEXT_STALE');
          error.code = 'ACTOR_CONTEXT_STALE';
          throw error;
        }
      },
      makeStale() { current = false; }
    };
  };
  return {
    rows,
    table,
    db: {
      table: name => name === 'sales' ? { get: async () => undefined } : table,
      transaction: async (...args) => args.at(-1)()
    },
    handle: null,
    makeHandle,
    execute: async () => ({ success: true, receipt: 'server-result' }),
    executeError: null,
    discoveryError: null,
    protocol: 2,
    stationState: async () => ({ cash_station: { id: 'station-a' } }),
    receipt: async () => ({ status: 'NOT_FOUND' }),
    rpcCalls: [],
    envelope
  };
});

vi.mock('../../db/dexie', () => ({
  STORES: { FINANCIAL_INTENTS: 'financial_intents', SALES: 'sales' },
  db: runtime.db
}));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => runtime.handle }
}));
vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: async () => ({
    licenseKey: 'fixture-license-secret',
    deviceFingerprint: 'fixture-device',
    securityToken: 'fixture-security-secret',
    staffSessionToken: 'fixture-staff-secret'
  })
}));
vi.mock('../../supabase', () => ({
  supabaseClient: {
    rpc: async (name, args) => {
      runtime.rpcCalls.push({ name, args });
      if (name === 'pos_get_cash_station_state') return { data: await runtime.stationState(args), error: null };
      if (name === 'pos_fin01_sync_contract_v1' && runtime.discoveryError) {
        return { data: null, error: runtime.discoveryError };
      }
      if (name === 'pos_fin01_sync_contract_v1') return { data: runtime.protocol === 1 ? {
        contract_version: 2, tenant_id: 'tenant-a', server_status: 'UPDATE_REQUIRED',
        active_protocol: 1, reason: 'QA_PILOT_NOT_ENABLED'
      } : {
        contract_version: 2,
        tenant_id: 'tenant-a',
        server_status: 'SUPPORTED',
        endpoint_families: ['financial_operations', 'customer_credit'],
        endpoints: ['pos_execute_financial_operation_v2', 'pos_get_financial_operation_receipt_v2', 'pos_record_customer_payment_v2'],
        capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'financial_operation_result_v1']
      }, error: null };
      if (name === 'pos_execute_financial_operation_v2' || name === 'pos_execute_financial_operation_v1') {
        if (runtime.executeError) return { data: null, error: runtime.executeError };
        return { data: runtime.protocol === 1 ? await runtime.execute(args) : runtime.envelope(name, args, await runtime.execute(args)), error: null };
      }
      if (name === 'pos_record_customer_payment_v2') {
        if (runtime.executeError) return { data: null, error: runtime.executeError };
        return { data: runtime.envelope(name, args, await runtime.execute(args)), error: null };
      }
      if (name === 'pos_get_financial_operation_receipt') return { data: await runtime.receipt(args), error: null };
      if (name === 'pos_get_financial_operation_receipt_v2') return { data: runtime.envelope(name, args, await runtime.receipt(args)), error: null };
      throw new Error(`Unexpected RPC ${name}`);
    }
  }
}));

import {
  FINANCIAL_INTENT_STATUS,
  claimFinancialIntentRecovery,
  createFinancialIntent,
  createOrGetCustomerPaymentIntent,
  executeCustomerPaymentIntent,
  executeFinancialIntent,
  executePreparedFinancialIntentForRecovery,
  getFinancialIntent,
  getPendingCustomerPaymentIntent,
  getFinancialIntentReceiptForRecovery,
  listCashIdentityAdoptionRecoveries,
  markFinancialIntentProjectionApplied,
  markFinancialIntentProjectionFailed,
  releaseFinancialIntentRecoveryClaim,
  reserveCashIdentityAdoptionIntent,
  updateFinancialIntentForRecovery
} from '../financialIntentLedger';

const createOpenIntent = (options = {}) => createFinancialIntent({
  operationType: 'cash.open',
  request: { opening_amount: '100', opening_origin: 'manual' },
  licenseKey: 'fixture-license-secret',
  idempotencyKey: 'fixture-k',
  actorHandle: runtime.handle,
  ...options
});

describe('financial intent ledger', () => {
  beforeEach(() => {
    runtime.rows.clear();
    runtime.rpcCalls.splice(0);
    runtime.handle = runtime.makeHandle();
    runtime.execute = async () => ({ success: true, receipt: 'server-result' });
    runtime.executeError = null;
    runtime.discoveryError = null;
    runtime.protocol = 2;
    runtime.stationState = async () => ({ cash_station: { id: 'station-a' } });
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });
  });

  it('persists immutable intent evidence before any financial execution RPC', async () => {
    const intent = await createOpenIntent();
    expect(runtime.rpcCalls.map((call) => call.name)).toEqual(['pos_get_cash_station_state']);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      idempotencyKey: 'fixture-k',
      status: FINANCIAL_INTENT_STATUS.PREPARED,
      originActorKey: 'admin:actor-a',
      originDeviceRef: 'device-a'
    });

    await executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
    expect(runtime.rpcCalls.map((call) => call.name)).toEqual([
      'pos_get_cash_station_state',
      'pos_fin01_sync_contract_v1',
      'pos_execute_financial_operation_v2'
    ]);
  });

  it('reuses a durable legacy adoption key after reload and blocks changed authority', async () => {
    const original = await reserveCashIdentityAdoptionIntent({
      cashSessionId: 'legacy-cash-a',
      expectedVersion: 7,
      cashStationId: 'station-a',
      actorHandle: runtime.handle
    });
    expect(original).toMatchObject({ reused: false, intent: {
      operationType: 'cash.identity_adopt',
      status: FINANCIAL_INTENT_STATUS.PREPARED,
      cashSessionId: 'legacy-cash-a',
      cashStationId: 'station-a',
      requestPayload: { cash_session_id: 'legacy-cash-a', expected_version: '7' }
    } });
    const initialClaim = await claimFinancialIntentRecovery({ intentId: original.intent.id, actorHandle: runtime.handle });
    await updateFinancialIntentForRecovery(original.intent.id, {
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1
    }, runtime.handle, {
      recoveryLeaseId: initialClaim.recoveryLeaseId,
      expectedStatus: FINANCIAL_INTENT_STATUS.PREPARED
    });
    await releaseFinancialIntentRecoveryClaim({
      intentId: original.intent.id,
      leaseId: initialClaim.recoveryLeaseId,
      actorHandle: runtime.handle
    });

    const reloadedActor = runtime.makeHandle();
    reloadedActor.sessionId = 'session-after-reload';
    reloadedActor.generation = 2;
    const recovered = await reserveCashIdentityAdoptionIntent({
      cashSessionId: 'legacy-cash-a',
      expectedVersion: null,
      cashStationId: 'station-a',
      actorHandle: reloadedActor
    });
    expect(recovered).toMatchObject({ reused: true, intent: {
      id: original.intent.id,
      idempotencyKey: original.intent.idempotencyKey,
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      requestPayload: { expected_version: '7' }
    } });
    await expect(listCashIdentityAdoptionRecoveries({ cashStationId: 'station-a', actorHandle: reloadedActor }))
      .resolves.toEqual([{ cashSessionId: 'legacy-cash-a', canRecover: true, projectionPending: false }]);

    const changedActor = runtime.makeHandle('admin:actor-b');
    const blocked = await reserveCashIdentityAdoptionIntent({
      cashSessionId: 'legacy-cash-a', expectedVersion: 8, cashStationId: 'station-a', actorHandle: changedActor
    });
    expect(blocked).toEqual({ blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_AUTHORITY_MISMATCH' });
    await expect(listCashIdentityAdoptionRecoveries({ cashStationId: 'station-a', actorHandle: changedActor }))
      .resolves.toEqual([{ cashSessionId: 'legacy-cash-a', canRecover: false, projectionPending: false }]);
  });

  it('blocks legacy adoption recovery from a different station on the same device identity', async () => {
    const original = await reserveCashIdentityAdoptionIntent({
      cashSessionId: 'legacy-cash-station', expectedVersion: 3, cashStationId: 'station-a', actorHandle: runtime.handle
    });
    const changedStation = await reserveCashIdentityAdoptionIntent({
      cashSessionId: 'legacy-cash-station', expectedVersion: 4, cashStationId: 'station-b', actorHandle: runtime.handle
    });
    expect(original.intent.idempotencyKey).toBeTruthy();
    expect(changedStation).toEqual({ blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_AUTHORITY_MISMATCH' });
    await expect(listCashIdentityAdoptionRecoveries({ cashStationId: 'station-b', actorHandle: runtime.handle }))
      .resolves.toEqual([{ cashSessionId: 'legacy-cash-station', canRecover: false, projectionPending: false }]);
  });

  it('persists a customer payment first and recovers a lost response with the same key and payload', async () => {
    runtime.stationState = async () => ({
      cash_station: { id: 'station-a' },
      station_open_cash_session: { id: 'cash-a' }
    });
    const request = {
      customer_id: 'customer-1',
      amount: '100.00',
      payment_method: 'efectivo',
      cash_session_id: 'cash-a',
      note: 'Abono de cliente',
      allocations: [{ saleId: 'sale-1', amountApplied: '60.00' }]
    };
    const prepared = await createOrGetCustomerPaymentIntent({
      request,
      licenseKey: 'fixture-license-secret',
      cashSessionId: 'cash-a',
      actorHandle: runtime.handle
    });
    expect(prepared).toMatchObject({ reused: false, requestMatches: true, intent: { status: 'PREPARED' } });
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_record_customer_payment_v2')).toHaveLength(0);

    const committed = {
      success: true,
      new_debt: '400.00',
      ledger_entry: { id: 'ledger-payment-1', amount: '-100.00' },
      cash_movement: { id: 'cash-movement-1', amount: '100.00' }
    };
    const dispatched = [];
    let lostFirstResponse = true;
    runtime.execute = async (args) => {
      dispatched.push(structuredClone(args));
      if (lostFirstResponse) {
        lostFirstResponse = false;
        throw new TypeError('Failed to fetch');
      }
      return structuredClone(committed);
    };

    let firstError;
    try {
      await executeCustomerPaymentIntent({
        intentId: prepared.intent.id,
        licenseKey: 'fixture-license-secret',
        actorHandle: runtime.handle
      });
    } catch (error) { firstError = error; }
    expect(firstError).toMatchObject({
      isFinancialOperationAmbiguous: true,
      financialStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT
    });
    expect(await getFinancialIntent(prepared.intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      idempotencyKey: prepared.intent.idempotencyKey,
      dispatchAttemptCount: 1
    });
    const reloadedActor = runtime.makeHandle();
    reloadedActor.sessionId = 'session-after-reload';
    reloadedActor.generation = 2;
    expect(await getPendingCustomerPaymentIntent({
      customerId: 'customer-1', request, actorHandle: reloadedActor
    })).toMatchObject({
      intentId: prepared.intent.id,
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      amount: '100.00',
      canRecover: true,
      requestMatches: true
    });

    const changed = await createOrGetCustomerPaymentIntent({
      request: { ...request, amount: '99.00' },
      licenseKey: 'fixture-license-secret',
      cashSessionId: 'cash-a',
      actorHandle: runtime.handle
    });
    expect(changed).toMatchObject({ reused: true, requestMatches: false, intent: { id: prepared.intent.id } });
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_get_cash_station_state')).toHaveLength(1);

    const recovered = await executeCustomerPaymentIntent({
      intentId: prepared.intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: reloadedActor
    });
    expect(recovered.response).toMatchObject(committed);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0].p_idempotency_key).toBe(dispatched[1].p_idempotency_key);
    for (const key of ['p_customer_id', 'p_amount', 'p_payment_method', 'p_cash_session_id', 'p_note', 'p_allocations']) {
      expect(dispatched[0][key]).toEqual(dispatched[1][key]);
    }
    expect(dispatched[0].p_allocations).toEqual([{ sale_id: 'sale-1', amount_applied: '60.00' }]);
    expect(await getFinancialIntent(prepared.intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      dispatchAttemptCount: 2,
      responsePayload: committed
    });
  });

  it('does not let another actor or tenant recover a pending customer payment', async () => {
    runtime.stationState = async () => ({
      cash_station: { id: 'station-a' },
      station_open_cash_session: { id: 'cash-a' }
    });
    const prepared = await createOrGetCustomerPaymentIntent({
      request: {
        customer_id: 'customer-1', amount: '10.00', payment_method: 'efectivo',
        cash_session_id: 'cash-a', note: 'Abono', allocations: []
      },
      licenseKey: 'fixture-license-secret',
      cashSessionId: 'cash-a',
      actorHandle: runtime.handle
    });
    await runtime.table.update(prepared.intent.id, { status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT, dispatchAttemptCount: 1 });
    const otherActor = runtime.makeHandle('admin:actor-b');
    await expect(executeCustomerPaymentIntent({
      intentId: prepared.intent.id, licenseKey: 'fixture-license-secret', actorHandle: otherActor
    })).rejects.toThrow('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
    const otherTenant = runtime.makeHandle();
    otherTenant.tenant = { ...otherTenant.tenant, opaqueId: 'tenant-b' };
    await expect(executeCustomerPaymentIntent({
      intentId: prepared.intent.id, licenseKey: 'fixture-license-secret', actorHandle: otherTenant
    })).rejects.toThrow('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_record_customer_payment_v2')).toHaveLength(0);
  });

  it('treats a failure before the payment RPC as a confirmed no-write and permits a fresh attempt', async () => {
    runtime.stationState = async () => ({
      cash_station: { id: 'station-a' },
      station_open_cash_session: { id: 'cash-a' }
    });
    const options = {
      request: {
        customer_id: 'customer-1', amount: '10.00', payment_method: 'efectivo',
        cash_session_id: 'cash-a', note: 'Abono', allocations: []
      },
      licenseKey: 'fixture-license-secret',
      cashSessionId: 'cash-a',
      actorHandle: runtime.handle
    };
    const prepared = await createOrGetCustomerPaymentIntent(options);
    runtime.discoveryError = new TypeError('Failed to fetch');

    await expect(executeCustomerPaymentIntent({
      intentId: prepared.intent.id,
      licenseKey: options.licenseKey,
      actorHandle: runtime.handle
    })).rejects.toThrow('Failed to fetch');
    expect(await getFinancialIntent(prepared.intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_record_customer_payment_v2')).toHaveLength(0);

    runtime.discoveryError = null;
    const next = await createOrGetCustomerPaymentIntent(options);
    expect(next.reused).toBe(false);
    expect(next.intent.id).not.toBe(prepared.intent.id);
  });

  it('recovers the original credit receipt repeatedly without redispatch or changing its K/H/result', async () => {
    runtime.stationState = async () => ({ cash_station: { id: 'station-a' }, station_open_cash_session: { id: 'cash-a' } });
    const intent = await createOpenIntent({ operationType: 'sale.credit', cashSessionId: 'cash-a', request: {
      cash_session_id: 'cash-a', customer_id: 'customer-1',
      sale: { id: 'sale-1', sales_channel: 'local', total: '10', subtotal: '10', amount_paid: '0', balance_due: '10', payment_method: 'credit' },
      items: [{ product_id: 'product-1', quantity: '1', unit_price: '10', line_total: '10' }], payments: []
    } });
    const original = { success: true, sale: { id: 'sale-1' }, customer: {
      id: 'customer-1', name: 'Original', credit_limit: 100, debt: 10, debt_cents: 1000,
      server_version: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z'
    } };
    runtime.execute = async () => { throw new TypeError('Failed to fetch'); };
    runtime.receipt = async () => ({ status: 'COMPLETED', result: structuredClone(original) });
    const recovered = await executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
    expect(recovered).toMatchObject({ receiptRecovered: true, response: { customer: { debt: 10, debt_cents: 1000 } } });
    const completed = await getFinancialIntent(intent.id);
    for (let i = 0; i < 2; i += 1) {
      const receipt = await getFinancialIntentReceiptForRecovery({ intent: completed, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
      expect(receipt.result.customer).toMatchObject({ debt: 10, debt_cents: 1000,
        financial_projection: { scope: 'OPERATION_RESULT', status: 'NOT_INCLUDED' } });
    }
    expect(runtime.rows.size).toBe(1);
    expect(await getFinancialIntent(intent.id)).toMatchObject({ idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash, dispatchAttemptCount: 1, status: FINANCIAL_INTENT_STATUS.COMPLETED });
    expect(runtime.rpcCalls.filter(call => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter(call => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(3);
    expect(original.customer.debt).toBe(10);
  });

  it('uses the target station for a remote Admin close while keeping normal closes strict', async () => {
    runtime.stationState = async () => ({
      cash_station: { id: 'station-a' },
      station_open_cash_session: { id: 'cash-admin-a' }
    });

    const remoteIntent = await createOpenIntent({
      operationType: 'cash.admin_close',
      cashSessionId: 'cash-staff-b',
      targetCashStationId: 'station-b',
      request: {
        cash_session_id: 'cash-staff-b',
        closing_mode: 'admin_unverified',
        counted_amount: null,
        next_shift_fund: null,
        reason_code: 'device_lost',
        comments: 'Revisión administrativa.',
        expected_version: 3
      }
    });

    expect(remoteIntent.cashStationId).toBe('station-b');
    await expect(createOpenIntent({
      operationType: 'cash.close',
      cashSessionId: 'cash-staff-b',
      idempotencyKey: 'normal-close-k',
      request: { cash_session_id: 'cash-staff-b', expected_version: 3 }
    })).rejects.toThrow('CASH_SESSION_STATION_MISMATCH');
  });

  it('times out before persistence without creating an ambiguous intent', async () => {
    runtime.stationState = () => new Promise(() => {});

    await expect(createOpenIntent({
      idempotencyKey: 'preflight-timeout-k',
      timeouts: { STATION_RESOLUTION_MS: 5, PREFLIGHT_MS: 20 }
    })).rejects.toMatchObject({
      code: 'CASH_STATION_RESOLUTION_TIMEOUT',
      isFinancialTimeout: true
    });

    expect(runtime.rows.size).toBe(0);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(0);
  });

  it('never stores auth material and rejects secret-bearing request payloads', async () => {
    const intent = await createOpenIntent();
    const serialized = JSON.stringify(await getFinancialIntent(intent.id));
    expect(serialized).not.toContain('fixture-license-secret');
    expect(serialized).not.toContain('fixture-security-secret');
    expect(serialized).not.toContain('fixture-staff-secret');
    await expect(createOpenIntent({ idempotencyKey: 'secret-k', request: { opening_amount: '1', security_token: 'forbidden' } }))
      .rejects.toThrow('FINANCIAL_INTENT_SECRET_FIELD_FORBIDDEN');
  });

  it('rejects access and refresh token fields recursively before persistence or RPC', async () => {
    for (const field of ['access_token', 'accessToken', 'refresh_token', 'refreshToken']) {
      const idempotencyKey = `secret-${field}`;
      const rowsBefore = runtime.rows.size;
      const rpcCallsBefore = runtime.rpcCalls.length;

      await expect(createOpenIntent({
        idempotencyKey,
        request: {
          opening_amount: '1',
          metadata: { auth: { [field]: 'obviously-fake-token' } }
        }
      })).rejects.toThrow('FINANCIAL_INTENT_SECRET_FIELD_FORBIDDEN');

      expect(runtime.rows.size).toBe(rowsBefore);
      expect(runtime.rpcCalls).toHaveLength(rpcCallsBefore);
      expect([...runtime.rows.values()].some((row) => row.idempotencyKey === idempotencyKey)).toBe(false);
    }
  });

  it('enforces one tenant-local owner for a supplied external idempotency key', async () => {
    await createOpenIntent();
    await expect(createOpenIntent()).rejects.toThrow('FINANCIAL_IDEMPOTENCY_KEY_ALREADY_OWNED');
    expect(runtime.rows.size).toBe(1);
  });

  it('keeps K, H, request and origin immutable across status and projection writes', async () => {
    const intent = await createOpenIntent();
    intent.requestPayload.opening_amount = '999';
    await executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
    await markFinancialIntentProjectionApplied({ intentId: intent.id, actorHandle: runtime.handle });
    const completed = await getFinancialIntent(intent.id);
    expect(completed).toMatchObject({
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash,
      requestPayload: { opening_amount: '100', opening_origin: 'manual' },
      originActorKey: intent.originActorKey,
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: 'APPLIED'
    });
    expect(runtime.rpcCalls.find((call) => call.name === 'pos_execute_financial_operation_v2')?.args.p_request.opening_amount).toBe('100');
    await expect(markFinancialIntentProjectionFailed({ intentId: intent.id, actorHandle: runtime.makeHandle('admin:actor-b') }))
      .rejects.toThrow('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
  });

  it.each(['VERSION_CONFLICT', 'CASH_TOTALS_CHANGED'])('preserves the full cash.admin_close %s review response as terminal evidence', async (code) => {
    const intent = await createOpenIntent({
      operationType: 'cash.admin_close',
      request: { cash_session_id: 'cash-session-1', expected_version: 7, close_mode: 'admin_audited' },
      targetCashStationId: 'station-b'
    });
    const reviewResponse = {
      success: false,
      code,
      message: 'La caja cambió y requiere revisión administrativa.',
      cash_session: {
        id: 'cash-session-1',
        actor_key: 'staff:historical-owner',
        status: 'open',
        server_version: 8,
        closing_counted_amount: null
      },
      current_totals: { expected_cash: '75.00' },
      result: { review_context: 'must-not-replace-the-envelope' }
    };
    runtime.execute = async () => reviewResponse;

    const execution = await executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });

    expect(execution.response).toMatchObject(reviewResponse);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'COMPLETED',
      responsePayload: reviewResponse,
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it('preserves an admin review response at the PREPARED zero-attempt recovery dispatch edge', async () => {
    const intent = await createOpenIntent({
      operationType: 'cash.admin_close',
      request: { cash_session_id: 'cash-session-1', expected_version: 7, close_mode: 'admin_audited' },
      targetCashStationId: 'station-b'
    });
    const reviewResponse = {
      success: false,
      code: 'CASH_TOTALS_CHANGED',
      message: 'Los totales cambiaron.',
      cash_session: { id: 'cash-session-1', status: 'open', server_version: 8 },
      current_totals: { expected_cash: '75.00' }
    };
    runtime.execute = async () => reviewResponse;

    const execution = await executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle
    });

    expect(execution.response).toMatchObject(reviewResponse);
    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'COMPLETED',
      responsePayload: reviewResponse,
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
  });

  it.each([
    ['cash.close', 'VERSION_CONFLICT'],
    ['cash.admin_close', 'UNEXPECTED_ADMIN_CLOSE_REJECTION']
  ])('does not grant the admin review exception to %s / %s', async (operationType, code) => {
    const intent = await createOpenIntent({
      operationType,
      request: { cash_session_id: 'cash-session-1' },
      ...(operationType === 'cash.admin_close' ? { targetCashStationId: 'station-b' } : {})
    });
    runtime.execute = async () => ({
      success: false,
      code,
      message: 'Deterministic server rejection',
      cash_session: { id: 'cash-session-1', status: 'open' }
    });

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toMatchObject({ code });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1,
      responsePayload: null
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it('does not grant the admin review exception to another operation at the recovery dispatch edge', async () => {
    const intent = await createOpenIntent({ operationType: 'cash.close', request: { cash_session_id: 'cash-session-1' } });
    runtime.execute = async () => ({
      success: false,
      code: 'CASH_TOTALS_CHANGED',
      message: 'Deterministic close rejection',
      cash_session: { id: 'cash-session-1', status: 'open' }
    });

    await expect(executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle
    })).rejects.toMatchObject({ code: 'CASH_TOTALS_CHANGED' });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1,
      responsePayload: null
    });
  });

  it('keeps an ambiguous dispatch pending, then records the authoritative completed receipt without resending', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw new TypeError('Failed to fetch'); };
    runtime.receipt = async () => ({ status: 'COMPLETED', result: { success: true, receipt: 'authoritative' } });
    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .resolves.toMatchObject({
        receiptRecovered: true,
        response: { success: true, receipt: 'authoritative' }
      });
    const row = await getFinancialIntent(intent.id);
    expect(row).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      responsePayload: { success: true, receipt: 'authoritative' },
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(row.receiptDiscrepancy).toBeUndefined();
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
  });

  it('preserves a confirmed receipt and flags a later contradictory receipt observation', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => ({ success: true, receipt: 'original-authoritative' });
    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .resolves.toMatchObject({ response: { success: true, receipt: 'original-authoritative' } });
    const completed = await getFinancialIntent(intent.id);
    const claim = await claimFinancialIntentRecovery({ intentId: intent.id, actorHandle: runtime.handle });
    await updateFinancialIntentForRecovery(intent.id, { lastReceiptStatus: 'NOT_FOUND' }, runtime.handle, {
      recoveryLeaseId: claim.recoveryLeaseId, expectedIntent: claim, expectedStatus: FINANCIAL_INTENT_STATUS.COMPLETED
    });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      lastReceiptStatus: completed.lastReceiptStatus,
      responsePayload: completed.responsePayload,
      receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
    });
  });

  it('keeps an explicit network failure receipt-first and pending after NOT_FOUND without resending', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw new TypeError('Failed to fetch'); };
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toThrow('Failed to fetch');

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'NOT_FOUND',
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it('marks a persisted dispatch timeout as pending and keeps the same idempotency evidence', async () => {
    const intent = await createOpenIntent({ idempotencyKey: 'dispatch-timeout-k' });
    runtime.execute = async () => new Promise(() => {});
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });

    await expect(executeFinancialIntent({
      intent,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle,
      timeouts: { DISPATCH_MS: 5, RECEIPT_MS: 5 }
    })).rejects.toMatchObject({
      isFinancialOperationAmbiguous: true,
      financialRecoveryCode: 'FINANCIAL_RECOVERY_RECEIPT_PENDING',
      financialIdempotencyKey: 'dispatch-timeout-k'
    });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      lastReceiptStatus: 'NOT_FOUND',
      idempotencyKey: 'dispatch-timeout-k',
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it('keeps the durable intent pending when the receipt query itself times out', async () => {
    const intent = await createOpenIntent({ idempotencyKey: 'receipt-timeout-k' });
    runtime.execute = async () => { throw Object.assign(new Error('gateway timeout'), { status: 504 }); };
    runtime.receipt = async () => new Promise(() => {});

    await expect(executeFinancialIntent({
      intent,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle,
      timeouts: { RECEIPT_MS: 5 }
    })).rejects.toMatchObject({
      isFinancialOperationAmbiguous: true,
      receiptErrorCode: 'FINANCIAL_RECEIPT_TIMEOUT'
    });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      lastReceiptStatus: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      idempotencyKey: 'receipt-timeout-k'
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it('fails closed on a structured PostgreSQL 42703 response without querying a receipt', async () => {
    const intent = await createOpenIntent();
    runtime.executeError = {
      code: '42703',
      message: 'column cash_sessions.closed_by_actor_key does not exist',
      details: null,
      hint: 'Perhaps you meant cash_sessions.closed_by_admin_user_id'
    };

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toMatchObject({ code: '42703' });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1,
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it.each([
    ['message', 'IDEMPOTENCY_CONFLICT', FINANCIAL_INTENT_STATUS.CONFLICT],
    ['details', 'FINANCIAL_REQUEST_HASH_INVALID', FINANCIAL_INTENT_STATUS.BLOCKED],
    ['hint', 'FINANCIAL_OPERATION_ORIGIN_MISMATCH', FINANCIAL_INTENT_STATUS.BLOCKED],
    ['causeCode', 'FINANCIAL_REQUEST_HASH_INVALID', FINANCIAL_INTENT_STATUS.BLOCKED],
    ['causeMessage', 'IDEMPOTENCY_CONFLICT', FINANCIAL_INTENT_STATUS.CONFLICT]
  ])('finds known protocol code %s inside a realistic P0001 envelope before SQLSTATE classification', async (field, code, expectedStatus) => {
    const intent = await createOpenIntent();
    const postgrestError = {
      code: 'P0001',
      message: 'cash operation rejected',
      details: 'The server rejected this request',
      hint: null
    };
    if (field === 'message' || field === 'details' || field === 'hint') postgrestError[field] = code;
    if (field === 'causeCode') postgrestError.cause = { code, message: 'wrapped database rejection' };
    if (field === 'causeMessage') postgrestError.cause = { code: 'WRAPPED_ERROR', message: code };
    runtime.executeError = postgrestError;

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toBe(postgrestError);

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: expectedStatus,
      dispatchAttemptCount: 1,
      lastProtocolCode: code
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it.each([
    ['P0001', { code: 'P0001', message: 'cash close implementation failed', details: 'raised by PL/pgSQL', hint: null }],
    ['PGRST202', { code: 'PGRST202', message: 'Could not find the function in the schema cache', details: null, hint: null, status: 404 }],
    ['PGRST003', { code: 'PGRST003', message: 'Timed out waiting for a database connection', details: null, hint: null, status: 504 }]
  ])('fails closed on deterministic structured database error %s', async (label, postgrestError) => {
    const intent = await createOpenIntent();
    expect(postgrestError.code).toBe(label);
    runtime.executeError = postgrestError;

    const expectedError = label === 'PGRST202'
      ? { code: 'CLOUD_CLIENT_UPDATE_REQUIRED', family: 'financial_operations' }
      : postgrestError;
    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toMatchObject(expectedError);

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it('gives a deterministic HTTP 4xx response priority over transport-like text', async () => {
    const intent = await createOpenIntent();
    const clientError = { status: 400, message: 'Failed to fetch the requested deterministic resource' };
    runtime.executeError = clientError;

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toBe(clientError);

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it.each(['ECONNRESET', 'EPIPE'])('treats cause transport code %s as ambiguous without mistaking five-character codes for SQLSTATE', async (transportCode) => {
    const intent = await createOpenIntent();
    const transportError = Object.assign(new Error('wrapped fetch transport failure'), {
      cause: { code: transportCode, message: 'connection reset while awaiting the response' }
    });
    runtime.execute = async () => { throw transportError; };
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toBe(transportError);

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'NOT_FOUND'
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it.each([502, 503, 504])('keeps HTTP %s gateway ambiguity receipt-first after exactly one execute attempt', async (status) => {
    const intent = await createOpenIntent();
    const gatewayError = Object.assign(new Error(`HTTP ${status} upstream gateway failure`), {
      status,
      isDeterministicServerResponse: true
    });
    runtime.execute = async () => { throw gatewayError; };
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toBe(gatewayError);

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'NOT_FOUND',
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it('lets an explicit gateway status outrank the deterministic success:false response marker', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => ({
      success: false,
      status: 503,
      message: 'Upstream service unavailable before an authoritative response'
    });
    runtime.receipt = async () => ({ status: 'NOT_FOUND' });

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toMatchObject({ status: 503, isDeterministicServerResponse: true });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      lastReceiptStatus: 'NOT_FOUND'
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(1);
  });

  it('fails closed on a generic deterministic application exception', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw new Error('Unexpected deterministic application failure'); };

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toThrow('Unexpected deterministic application failure');

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it('does not treat a locally aborted business operation as transport ambiguity', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw new Error('Business operation aborted by validation'); };

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toThrow('Business operation aborted by validation');

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it.each([
    ['IDEMPOTENCY_CONFLICT', FINANCIAL_INTENT_STATUS.CONFLICT],
    ['FINANCIAL_REQUEST_HASH_INVALID', FINANCIAL_INTENT_STATUS.BLOCKED],
    ['FINANCIAL_OPERATION_ORIGIN_MISMATCH', FINANCIAL_INTENT_STATUS.BLOCKED]
  ])('preserves %s dispatch semantics as %s', async (code, expectedStatus) => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw Object.assign(new Error(code), { code }); };

    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle }))
      .rejects.toMatchObject({ code });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: expectedStatus,
      dispatchAttemptCount: 1,
      lastProtocolCode: code
    });
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
  });

  it('also fails closed on structured errors at the PREPARED zero-attempt recovery dispatch edge', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => {
      throw Object.assign(new Error('column cash_sessions.closed_by_actor_key does not exist'), {
        code: '42703',
        details: null,
        hint: null
      });
    };

    await expect(executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle
    })).rejects.toMatchObject({ code: '42703' });

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.BLOCKED,
      dispatchAttemptCount: 1,
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
  });

  it('keeps genuine transport ambiguity pending at the recovery dispatch edge and cannot dispatch it again', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => { throw new TypeError('Network request failed'); };

    await expect(executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle
    })).rejects.toThrow('Network request failed');

    expect(await getFinancialIntent(intent.id)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.PENDING_RECEIPT,
      dispatchAttemptCount: 1,
      idempotencyKey: intent.idempotencyKey,
      requestHash: intent.requestHash
    });
    await expect(executePreparedFinancialIntentForRecovery({
      intentId: intent.id,
      licenseKey: 'fixture-license-secret',
      actorHandle: runtime.handle
    })).rejects.toThrow('FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE');
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2')).toHaveLength(1);
  });

  it('does not use a stale actor to query a receipt or mutate the old intent', async () => {
    const intent = await createOpenIntent();
    runtime.execute = async () => {
      runtime.handle.makeStale();
      throw new TypeError('network timeout');
    };
    await expect(executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle })).rejects.toThrow('ACTOR_CONTEXT_STALE');
    expect(runtime.rpcCalls.filter((call) => call.name === 'pos_get_financial_operation_receipt_v2')).toHaveLength(0);
    expect((await getFinancialIntent(intent.id)).status).toBe(FINANCIAL_INTENT_STATUS.DISPATCHING);
  });
  it.each(['COMPLETED', 'NOT_FOUND'])('preserves v1 receipt recovery for an ambiguous dispatch: %s', async (receiptStatus) => {
    runtime.protocol = 1;
    const intent = await createOpenIntent();
    const original = { success: true, receipt: 'original-result' };
    runtime.execute = async () => { throw new TypeError('Failed to fetch'); };
    runtime.receipt = async () => ({ status: receiptStatus, result: receiptStatus === 'COMPLETED' ? original : undefined });
    const execution = executeFinancialIntent({ intent, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
    if (receiptStatus === 'COMPLETED') await expect(execution).resolves.toMatchObject({ response: original, receiptRecovered: true });
    else await expect(execution).rejects.toMatchObject({ isFinancialOperationAmbiguous: true });
    const persisted = await getFinancialIntent(intent.id);
    expect(persisted).toMatchObject({ idempotencyKey: intent.idempotencyKey, requestHash: intent.requestHash,
      dispatchAttemptCount: 1, status: receiptStatus === 'COMPLETED' ? FINANCIAL_INTENT_STATUS.COMPLETED : FINANCIAL_INTENT_STATUS.PENDING_RECEIPT });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const receipt = await getFinancialIntentReceiptForRecovery({ intent: persisted, licenseKey: 'fixture-license-secret', actorHandle: runtime.handle });
      expect(receipt.status).toBe(receiptStatus);
      if (receiptStatus === 'COMPLETED') expect(receipt.result).toEqual(original);
    }
    const financialCalls = runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v1'
      || name === 'pos_get_financial_operation_receipt');
    expect(financialCalls.map(({ name }) => name)).toEqual(['pos_execute_financial_operation_v1',
      'pos_get_financial_operation_receipt', 'pos_get_financial_operation_receipt', 'pos_get_financial_operation_receipt']);
    for (const { args } of financialCalls) expect(args).toMatchObject({ p_idempotency_key: intent.idempotencyKey,
      p_request_hash: intent.requestHash, p_license_key: 'fixture-license-secret', p_device_fingerprint: 'fixture-device',
      p_staff_session_token: 'fixture-staff-secret' });
    await expect(executePreparedFinancialIntentForRecovery({ intentId: intent.id,
      licenseKey: 'fixture-license-secret', actorHandle: runtime.handle })).rejects.toThrow('FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE');
    expect(runtime.rpcCalls.filter(({ name }) => name === 'pos_execute_financial_operation_v1')).toHaveLength(1);
    expect(runtime.rpcCalls.some(({ name }) => name.endsWith('_v2'))).toBe(false);
  });

});
