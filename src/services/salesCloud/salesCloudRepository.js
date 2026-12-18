import { supabaseClient } from '../supabase';
import {
  CLOUD_REQUEST_COOLDOWN,
  CLOUD_REQUEST_TAGS,
  CLOUD_REQUEST_TTL,
  buildBaseRpcContextFromArgs,
  buildRpcRequestKey,
  cloudRequestManager,
  cloudRequestTags,
  invalidateCloudCacheAfterSaleMutation
} from '../cloud';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import {
  isCloudSalesBaseSyncEnabled,
  isCloudSalesCancellationEnabled,
  isCloudSalesCashierEnabled,
  isCloudSalesCreditEnabled,
  isCloudSalesInventoryEnabled,
  isCloudLayawaysEnabled,
  SYNC_LIMITS
} from '../sync/syncConstants';
import { applyFinancialProjection } from '../financial/financialProjectionRegistry';
import { isCreditRefundRollbackCode } from '../financial/checkoutRollbackEvidence';
import { recoverFinancialIntent } from '../financial/financialIntentRecovery';
import { executeNewFinancialIntent, executeNewCloudEcommerceFinancialIntent, FINANCIAL_INTENT_STATUS, getFinancialIntent, getFinancialIntentByIdempotencyKey } from '../financial/financialIntentLedger';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { CLOUD_SYNC_CAPABILITIES, callCloudSnapshotRpc, negotiateCloudSnapshotContract, requireCloudSnapshotContract } from '../sync/cloudSyncProtocolV2';

const parseRpcPayload = (data) => {
  if (typeof data === 'string') return JSON.parse(data);
  return data || {};
};

const assertSupabase = () => {
  if (!supabaseClient) {
    throw new Error('SUPABASE_NOT_CONFIGURED');
  }
};

const normalizeLimit = (limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT) => Math.min(
  Math.max(Number(limit) || SYNC_LIMITS.DEFAULT_PULL_LIMIT, 1),
  SYNC_LIMITS.MAX_PULL_LIMIT
);

const buildBaseRpcArgs = async (licenseKey) => {
  const context = await buildPosSyncAuthContext({ licenseKey });
  const authTokenKey = 'security' + 'Token';

  if (!context.licenseKey || !context.deviceFingerprint || !context[authTokenKey]) {
    throw new Error('POS_SYNC_AUTH_CONTEXT_INCOMPLETE');
  }

  return {
    p_license_key: context.licenseKey,
    p_device_fingerprint: context.deviceFingerprint,
    [`p_${'security'}_token`]: context[authTokenKey],
    p_staff_session_token: context.staffSessionToken || null
  };
};

const invalidateAfterSaleSuccess = (licenseKey, response) => {
  if (response?.success !== false) {
    invalidateCloudCacheAfterSaleMutation(licenseKey);
  }
  return response;
};

const runLoyaltyRpc = async ({ rpcName, licenseKey, params = {}, actorHandle = null, permission = null }) => {
  assertSupabase();
  const handle = actorHandle || actorRuntimeController.capture(permission);
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  const baseArgs = await buildBaseRpcArgs(licenseKey);
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  const { data, error } = await supabaseClient.rpc(rpcName, { ...baseArgs, ...params });
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  if (error) throw error;
  return parseRpcPayload(data);
};

const cachedSalesRpc = ({
  rpcName,
  licenseKey,
  baseArgs,
  params = {},
  ttlMs = CLOUD_REQUEST_TTL.MEDIUM,
  cooldownMs = CLOUD_REQUEST_COOLDOWN.SNAPSHOT,
  force = false,
  fn
}) => cloudRequestManager.request({
  rpcName,
  key: buildRpcRequestKey(rpcName, {
    ...buildBaseRpcContextFromArgs(licenseKey, baseArgs),
    params
  }),
  ttlMs,
  cooldownMs,
  force,
  tags: [
    CLOUD_REQUEST_TAGS.SALES,
    cloudRequestTags.license(licenseKey),
    cloudRequestTags.rpc(rpcName)
  ],
  fn
});

export const salesCloudRepository = {
  async getLoyaltyProgramPolicy({ licenseKey, actorHandle = null } = {}) {
    return runLoyaltyRpc({
      rpcName: 'pos_loyalty_get_program_policy_v1', licenseKey, actorHandle,
      permission: 'settings_controls'
    });
  },

  async saveLoyaltyProgramPolicy({ licenseKey, expectedVersion = 0, policy, actorHandle = null } = {}) {
    return runLoyaltyRpc({
      rpcName: 'pos_loyalty_save_program_policy_v1', licenseKey, actorHandle,
      permission: 'settings_controls',
      params: { p_expected_version: expectedVersion, p_policy: policy || {} }
    });
  },

  async getLoyaltyCustomerSummary({ licenseKey, customerId, actorHandle = null } = {}) {
    return runLoyaltyRpc({
      rpcName: 'pos_loyalty_customer_summary_v1', licenseKey, actorHandle,
      params: { p_customer_id: customerId || null }
    });
  },

  async negotiateSnapshotProtocol({ licenseKey, actorHandle = null, force = false } = {}) {
    assertSupabase();
    const authArgs = await buildBaseRpcArgs(licenseKey);
    actorHandle?.assertCurrent?.();
    const result = await negotiateCloudSnapshotContract({ client: supabaseClient, authArgs, actorHandle, force });
    actorHandle?.assertCurrent?.();
    return result;
  },
  isCloudSalesBaseEnabled(licenseDetails = {}) {
    return isCloudSalesBaseSyncEnabled(licenseDetails);
  },

  isCloudSalesCashierEnabled(licenseDetails = {}) {
    return isCloudSalesCashierEnabled(licenseDetails);
  },

  isCloudSalesCreditEnabled(licenseDetails = {}) {
    return isCloudSalesCreditEnabled(licenseDetails);
  },

  isCloudSalesInventoryEnabled(licenseDetails = {}) {
    return isCloudSalesInventoryEnabled(licenseDetails);
  },

  isCloudSalesCancellationEnabled(licenseDetails = {}) {
    return isCloudSalesCancellationEnabled(licenseDetails);
  },

  isCloudLayawaysEnabled(licenseDetails = {}) {
    return isCloudLayawaysEnabled(licenseDetails);
  },

  // IMPORTANTE: estas RPCs son transaccionales/críticas y NO deben pasar por CloudRequestManager.
  async upsertSaleShadow({ licenseKey, sale, items = [], payments = [], idempotencyKey, actorHandle = null }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);

    actorHandle?.assertCurrent();
    const { data, error } = await supabaseClient.rpc('pos_upsert_sale_shadow', {
      ...baseArgs,
      p_sale: sale || {},
      p_items: Array.isArray(items) ? items : [],
      p_payments: Array.isArray(payments) ? payments : [],
      p_idempotency_key: idempotencyKey || null
    });

    if (error) throw error;
    return invalidateAfterSaleSuccess(licenseKey, parseRpcPayload(data));
  },

  async replicateLocalSale({ licenseKey, event, actorHandle }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const permission = event.kind === 'sale' ? 'pos' : 'refunds';
    actorHandle.assertCurrent(permission);
    const { data, error } = await supabaseClient.rpc('pos_replicate_local_sale_v2', {
      ...baseArgs,
      p_sync_contract: { contract_version: 2, capabilities: CLOUD_SYNC_CAPABILITIES },
      p_event: event
    });
    actorHandle.assertCurrent(permission);
    if (error) throw error;
    const response = parseRpcPayload(data);
    return event.kind === 'inspect' ? response : invalidateAfterSaleSuccess(licenseKey, response);
  },

  async createCloudCashierSale({ licenseKey, sale, items = [], payments = [], cashSessionId = null, customerId = null, restaurantSettlement = null, idempotencyKey = null, actorHandle = null, project = null, checkoutBinding = null }) {
    const resolvedCustomerId = customerId || sale?.customer_id || sale?.customerId || null;
    const result = await executeNewFinancialIntent({ operationType: 'sale.cashier', request: { sale: sale || {}, items: Array.isArray(items) ? items : [], payments: Array.isArray(payments) ? payments : [], cash_session_id: cashSessionId, customer_id: resolvedCustomerId, ...(restaurantSettlement ? { restaurant_settlement: restaurantSettlement } : {}) }, licenseKey, idempotencyKey, cashSessionId, actorHandle, project, ...(checkoutBinding ? { checkoutBinding } : {}) });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async assertDirectPartialInventoryContract() {
    assertSupabase();
    // No request is sent to the financial dispatcher before this gate passes.
    let data;
    let error;
    try {
      ({ data, error } = await supabaseClient.rpc('pos_direct_partial_inventory_contract_v1'));
    } catch (failure) {
      error = failure;
    }
    if (error || data?.version !== 'direct_recipe_v1' || data?.enabled !== true) {
      const unavailable = new Error('El servidor aún no tiene instalado el contrato de ventas con faltantes. No se cobró ni se descontó inventario.');
      unavailable.code = 'DIRECT_PARTIAL_CLOUD_CONTRACT_UNAVAILABLE';
      throw unavailable;
    }
    return true;
  },

  async createCloudCashierInventorySale({ licenseKey, sale, items = [], payments = [], cashSessionId = null, customerId = null, restaurantSettlement = null, idempotencyKey = null, actorHandle = null, project = null, checkoutBinding = null }) {
    const resolvedCustomerId = customerId || sale?.customer_id || sale?.customerId || null;
    const result = await executeNewFinancialIntent({ operationType: 'sale.cashier_inventory', request: { sale: sale || {}, items: Array.isArray(items) ? items : [], payments: Array.isArray(payments) ? payments : [], cash_session_id: cashSessionId, customer_id: resolvedCustomerId, ...(restaurantSettlement ? { restaurant_settlement: restaurantSettlement } : {}) }, licenseKey, idempotencyKey, cashSessionId, actorHandle, project, ...(checkoutBinding ? { checkoutBinding } : {}) });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async createProtectedCloudEcommerceSale({ licenseKey, sale, items = [], payments = [], cashSessionId = null,
    restaurantSettlement = null, idempotencyKey, actorHandle, project, checkoutBinding,
    operationType = 'sale.cashier_inventory', customerId = null }) {
    if (restaurantSettlement || !checkoutBinding
      || !['sale.cashier_inventory', 'sale.credit'].includes(operationType)
      || (operationType === 'sale.credit' && !customerId)) {
      throw new Error('ECOMMERCE_CLOUD_CHECKOUT_AUTHORITY_REQUIRED');
    }
    const result = await executeNewCloudEcommerceFinancialIntent({
      operationType,
      request: { sale, items, payments, cash_session_id: cashSessionId,
        customer_id: operationType === 'sale.credit' ? customerId : null },
      licenseKey, idempotencyKey, cashSessionId, actorHandle, project, checkoutBinding
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async createCloudCreditSale({ licenseKey, sale, items = [], payments = [], cashSessionId = null, customerId = null, restaurantSettlement = null, idempotencyKey = null, actorHandle = null, project = null, checkoutBinding = null }) {
    const result = await executeNewFinancialIntent({ operationType: 'sale.credit', request: { sale: sale || {}, items: Array.isArray(items) ? items : [], payments: Array.isArray(payments) ? payments : [], cash_session_id: cashSessionId, customer_id: customerId || sale?.customer_id || sale?.customerId || null, ...(restaurantSettlement ? { restaurant_settlement: restaurantSettlement } : {}) }, licenseKey, idempotencyKey, cashSessionId, actorHandle, project, ...(checkoutBinding ? { checkoutBinding } : {}) });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async createCloudSplitTableSale({
    licenseKey,
    split = {},
    cashSessionId = null,
    idempotencyKey = null,
    actorHandle = null,
    project = null,
    beforeFinancialDispatch = null
  }) {
    const request = {
      ...(split || {}),
      cash_session_id: cashSessionId || split?.cash_session_id || split?.cashSessionId || null
    };
    const result = await executeNewFinancialIntent({
      operationType: 'sale.split',
      request,
      licenseKey,
      idempotencyKey,
      cashSessionId: request.cash_session_id,
      actorHandle,
      project,
      ...(beforeFinancialDispatch ? { beforeFinancialDispatch } : {})
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async createCloudLayawayCompletion({ licenseKey, request = {}, idempotencyKey = null, actorHandle = null, project = null }) {
    const result = await executeNewFinancialIntent({
      operationType: 'sale.layaway_complete',
      request: request || {},
      licenseKey,
      idempotencyKey,
      cashSessionId: null,
      actorHandle,
      project
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async createCloudLayaway({
    licenseKey,
    layaway = {},
    initialPayment = null,
    cashSessionId = null,
    idempotencyKey = null,
    actorHandle = null,
    project = null
  }) {
    const payment = initialPayment && typeof initialPayment === 'object' ? initialPayment : null;
    const resolvedCashSessionId = cashSessionId
      || payment?.cash_session_id
      || payment?.cashSessionId
      || payment?.cajaId
      || null;
    const request = {
      layaway: layaway || {},
      initial_payment: payment,
      cash_session_id: resolvedCashSessionId
    };
    const result = await executeNewFinancialIntent({
      operationType: 'layaway.create',
      request,
      licenseKey,
      idempotencyKey,
      cashSessionId: resolvedCashSessionId,
      actorHandle,
      project
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async addCloudLayawayPayment({
    licenseKey,
    layawayId,
    payment = {},
    cashSessionId = null,
    idempotencyKey = null,
    actorHandle = null,
    project = null
  }) {
    const resolvedCashSessionId = cashSessionId
      || payment?.cash_session_id
      || payment?.cashSessionId
      || payment?.cajaId
      || null;
    const request = {
      layaway_id: layawayId,
      payment: payment || {},
      cash_session_id: resolvedCashSessionId
    };
    const result = await executeNewFinancialIntent({
      operationType: 'layaway.payment',
      request,
      licenseKey,
      idempotencyKey,
      cashSessionId: resolvedCashSessionId,
      actorHandle,
      project
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async cancelCloudLayaway({
    licenseKey,
    layawayId,
    reason = null,
    retainMoney = false,
    refundId = null,
    cashSessionId = null,
    idempotencyKey = null,
    actorHandle = null,
    project = null
  }) {
    const request = {
      layaway_id: layawayId,
      reason,
      retain_money: Boolean(retainMoney),
      refund_id: refundId,
      cash_session_id: cashSessionId
    };
    const result = await executeNewFinancialIntent({
      operationType: 'layaway.cancel',
      request,
      licenseKey,
      idempotencyKey,
      cashSessionId,
      actorHandle,
      project
    });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId, projection: result.projection || null };
  },

  async previewCreditAllocationRefund({ licenseKey, saleId, actorHandle }) {
    const auth = await buildBaseRpcArgs(licenseKey);
    actorHandle.assertCurrent('refunds');
    const { data, error } = await supabaseClient.rpc('pos_preview_credit_allocation_refund_v1', {
      ...auth, p_sale_id: saleId
    });
    actorHandle.assertCurrent('refunds');
    if (error) throw error;
    return parseRpcPayload(data);
  },

  async executeCreditAllocationChange({ licenseKey, saleId, paymentId, reason, cashSessionId, actorHandle }) {
    actorHandle.assertCurrent('refunds');
    const operationType = paymentId ? 'customer.allocation_refund' : 'sale.credit_cancel_refunded';
    const identity = [operationType, saleId, paymentId || null];
    let idempotencyKey = JSON.stringify(identity);
    const request = { sale_id: saleId, payment_id: paymentId || null, reason, cash_session_id: cashSessionId };
    let previous = await getFinancialIntentByIdempotencyKey({ idempotencyKey, actorHandle });
    while (previous?.operationType === operationType && previous.status === FINANCIAL_INTENT_STATUS.BLOCKED
      && previous.lastReceiptStatus === 'SERVER_ROLLBACK' && isCreditRefundRollbackCode(previous.lastProtocolCode)) {
      // A closed or depleted drawer can be corrected. A lost receipt cannot.
      idempotencyKey = JSON.stringify([...identity, previous.id]);
      previous = await getFinancialIntentByIdempotencyKey({ idempotencyKey, actorHandle });
    }
    actorHandle.assertCurrent('refunds');
    if (previous) {
      const recovered = await recoverFinancialIntent({
        intentId: previous.id, licenseKey, actorHandle, confirmedCreditRefundRequest: request
      });
      const durableIntent = await getFinancialIntent(previous.id);
      actorHandle.assertCurrent('refunds');
      const response = durableIntent?.responsePayload;
      return { ...recovered, response: response ? invalidateAfterSaleSuccess(licenseKey, response) : undefined };
    }
    const result = await executeNewFinancialIntent({
      operationType, idempotencyKey, cashSessionId, licenseKey, actorHandle,
      request, project: applyFinancialProjection
    });
    return { ...result, response: invalidateAfterSaleSuccess(licenseKey, result.response) };
  },

  async previewCloudSaleCancellation({ licenseKey, saleId, reason = null }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const { data, error } = await supabaseClient.rpc('pos_preview_cloud_sale_cancellation', {
      ...baseArgs,
      p_sale_id: saleId,
      p_reason: reason || null
    });
    if (error) throw error;
    return parseRpcPayload(data);
  },

  async cancelCloudSale({ licenseKey, saleId, reason, idempotencyKey = null, actorHandle = null }) {
    const result = await executeNewFinancialIntent({ operationType: 'sale.cancel', request: { sale_id: saleId, reason }, licenseKey, idempotencyKey, actorHandle });
    return { ...invalidateAfterSaleSuccess(licenseKey, result.response), financialIntentId: result.intentId };
  },

  async validateCloudSaleIntegrity({ licenseKey, saleId }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const { data, error } = await supabaseClient.rpc('pos_validate_cloud_sale_integrity', {
      ...baseArgs,
      p_sale_id: saleId
    });
    if (error) throw error;
    return parseRpcPayload(data);
  },

  async getSale({ licenseKey, saleId, force = false, actorHandle = null }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const params = { p_sale_id: saleId };
    if (actorHandle) {
      // Recovery must not reuse a cached projection from another actor/generation.
      actorHandle.assertCurrent('pos');
      const { data, error } = await supabaseClient.rpc('pos_get_sale', { ...baseArgs, ...params });
      actorHandle.assertCurrent('pos');
      if (error) throw error;
      return parseRpcPayload(data);
    }
    return cachedSalesRpc({
      rpcName: 'pos_get_sale',
      licenseKey,
      baseArgs,
      params,
      ttlMs: CLOUD_REQUEST_TTL.VERY_SHORT,
      cooldownMs: CLOUD_REQUEST_COOLDOWN.VERY_SHORT,
      force,
      fn: async () => {
        const { data, error } = await supabaseClient.rpc('pos_get_sale', { ...baseArgs, ...params });
        if (error) throw error;
        return parseRpcPayload(data);
      }
    });
  },

  async getLayaway({ licenseKey, layawayId, force = false }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const params = { p_layaway_id: layawayId };
    return cachedSalesRpc({
      rpcName: 'pos_get_layaway',
      licenseKey,
      baseArgs,
      params,
      ttlMs: CLOUD_REQUEST_TTL.VERY_SHORT,
      cooldownMs: CLOUD_REQUEST_COOLDOWN.VERY_SHORT,
      force,
      fn: async () => {
        const { data, error } = await supabaseClient.rpc('pos_get_layaway', { ...baseArgs, ...params });
        if (error) throw error;
        return parseRpcPayload(data);
      }
    });
  },

  async pullSalesSnapshot({
    licenseKey, limit = 500, dateFrom = null, dateTo = null,
    snapshotProtocol = null, snapshotReferenceChangeSeq = null, pageCursor = null,
    actorHandle = null, force = false
  }) {
    assertSupabase();
    const handle = actorHandle || actorRuntimeController.capture('pos');
    handle.assertCurrent('pos');
    const protocol = requireCloudSnapshotContract(snapshotProtocol
      || await this.negotiateSnapshotProtocol({ licenseKey, actorHandle: handle, force }));
    handle.assertCurrent('pos');
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    handle.assertCurrent('pos');
    const response = await callCloudSnapshotRpc({
      client: supabaseClient, rpcName: 'pos_pull_sales_snapshot_v2', family: 'sales',
      authArgs: baseArgs,
      params: {
        p_limit: Math.min(normalizeLimit(limit), 500),
        p_snapshot_reference_change_seq: snapshotReferenceChangeSeq,
        p_page_cursor: pageCursor,
        p_date_from: dateFrom || null, p_date_to: dateTo || null
      },
      snapshotContract: protocol, actorHandle: handle
    });
    handle.assertCurrent('pos');
    return response;
  },

  async pullSalesChanges({ licenseKey, sinceChangeSeq = 0, limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT }) {
    assertSupabase();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    const { data, error } = await supabaseClient.rpc('pos_pull_sales_changes', {
      ...baseArgs,
      p_since_change_seq: Math.max(Number(sinceChangeSeq) || 0, 0),
      p_limit: normalizeLimit(limit)
    });
    if (error) throw error;
    return parseRpcPayload(data);
  },

  async pullLayawayChanges({
    licenseKey,
    sinceChangeSeq = 0,
    limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT,
    actorHandle = null
  }) {
    assertSupabase();
    actorHandle?.assertCurrent?.('pos');
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    actorHandle?.assertCurrent?.('pos');
    const { data, error } = await supabaseClient.rpc('pos_pull_layaway_changes', {
      ...baseArgs,
      p_since_change_seq: Math.max(Number(sinceChangeSeq) || 0, 0),
      // pos_pull_layaway_changes caps its effective page size at 499.
      p_limit: Math.min(normalizeLimit(limit), SYNC_LIMITS.MAX_PULL_LIMIT - 1)
    });
    actorHandle?.assertCurrent?.('pos');
    if (error) throw error;
    return parseRpcPayload(data);
  }
};

export default salesCloudRepository;
