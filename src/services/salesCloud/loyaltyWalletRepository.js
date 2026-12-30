import { supabaseClient } from '../supabase';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import { actorRuntimeController } from '../auth/actorRuntimeController';

const assertSupabase = () => {
  if (!supabaseClient) throw new Error('SUPABASE_NOT_CONFIGURED');
};

const FIN01_REQUIRED_LOYALTY_CAPABILITIES = Object.freeze([
  'historical_credit_preservation_v1',
  'customer_projection_safe_apply_v1',
  'financial_operation_result_v1',
  'loyalty_wallet_v1'
]);
const FIN01_REQUIRED_LOYALTY_ENDPOINTS = Object.freeze([
  'pos_execute_financial_operation_v2',
  'pos_get_financial_operation_receipt_v2'
]);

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

const runLoyaltyRpc = async ({ rpcName, licenseKey, params = {}, actorHandle = null, permission = null, signal = null }) => {
  assertSupabase();
  const handle = actorHandle || actorRuntimeController.capture(permission);
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  const baseArgs = await buildBaseRpcArgs(licenseKey);
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  let request = supabaseClient.rpc(rpcName, { ...baseArgs, ...params });
  if (signal && typeof request?.abortSignal === 'function') request = request.abortSignal(signal);
  const { data, error } = await request;
  if (permission) handle.assertCurrent(permission);
  else handle.assertCurrent();
  if (error) throw error;
  return typeof data === 'string' ? JSON.parse(data) : data || {};
};

export const callLoyaltySettingsRpc = (args = {}) => runLoyaltyRpc({
  ...args,
  permission: 'settings_controls'
});

export const getLoyaltyProgramPolicy = ({ licenseKey, actorHandle = null } = {}) => runLoyaltyRpc({
  rpcName: 'pos_loyalty_get_program_policy_v1', licenseKey, actorHandle,
  permission: 'settings_controls'
});

export const getLoyaltyFin01Compatibility = async ({ licenseKey, actorHandle = null } = {}) => {
  const contract = await runLoyaltyRpc({
    rpcName: 'pos_fin01_sync_contract_v1', licenseKey, actorHandle,
    permission: 'settings_controls',
    params: {
      p_requested_contract: 2,
      p_capabilities: FIN01_REQUIRED_LOYALTY_CAPABILITIES
    }
  });
  const capabilities = Array.isArray(contract?.capabilities) ? contract.capabilities : [];
  const endpoints = Array.isArray(contract?.endpoints) ? contract.endpoints : [];
  const endpointFamilies = Array.isArray(contract?.endpoint_families) ? contract.endpoint_families : [];
  const capabilityAdvertised = capabilities.includes('loyalty_wallet_v1');
  const endpointsAvailable = FIN01_REQUIRED_LOYALTY_ENDPOINTS.every(endpoint => endpoints.includes(endpoint));
  const effective = contract?.contract_version === 2
    && contract?.server_status === 'SUPPORTED'
    && contract?.active_protocol === 2
    && contract?.mode === undefined
    && typeof contract?.tenant_id === 'string'
    && contract.tenant_id.trim() !== ''
    && endpointFamilies.includes('financial_operations')
    && FIN01_REQUIRED_LOYALTY_CAPABILITIES.every(capability => capabilities.includes(capability))
    && endpointsAvailable;

  return {
    effective,
    activeProtocol: Number.isInteger(contract?.active_protocol) ? contract.active_protocol : null,
    serverStatus: contract?.server_status || 'UNKNOWN',
    mode: contract?.mode || null,
    reason: contract?.reason || null,
    capabilityAdvertised,
    endpointsAvailable,
    tenantId: contract?.tenant_id || null
  };
};

export const saveLoyaltyProgramPolicy = ({ licenseKey, expectedVersion = 0, policy, actorHandle = null } = {}) => runLoyaltyRpc({
  rpcName: 'pos_loyalty_save_program_policy_v1', licenseKey, actorHandle,
  permission: 'settings_controls',
  params: { p_expected_version: expectedVersion, p_policy: policy || {} }
});

export const transitionLoyaltyProgram = ({
  licenseKey,
  transition,
  expectedStatus,
  expectedPolicyVersion,
  idempotencyKey,
  confirmation = null,
  actorHandle = null
} = {}) => runLoyaltyRpc({
  rpcName: 'pos_loyalty_transition_program_v1', licenseKey, actorHandle,
  permission: 'settings_controls',
  params: {
    p_transition: transition,
    p_expected_status: expectedStatus,
    p_expected_policy_version: expectedPolicyVersion,
    p_idempotency_key: idempotencyKey,
    p_confirmation: confirmation
  }
});

export const getLoyaltyCustomerSummary = ({ licenseKey, customerId, actorHandle = null } = {}) => runLoyaltyRpc({
  rpcName: 'pos_loyalty_customer_summary_v1', licenseKey, actorHandle,
  params: { p_customer_id: customerId || null }
});
