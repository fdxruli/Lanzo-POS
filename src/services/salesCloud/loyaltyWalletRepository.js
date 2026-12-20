import { supabaseClient } from '../supabase';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import { actorRuntimeController } from '../auth/actorRuntimeController';

const assertSupabase = () => {
  if (!supabaseClient) throw new Error('SUPABASE_NOT_CONFIGURED');
};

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
  return typeof data === 'string' ? JSON.parse(data) : data || {};
};

export const getLoyaltyProgramPolicy = ({ licenseKey, actorHandle = null } = {}) => runLoyaltyRpc({
  rpcName: 'pos_loyalty_get_program_policy_v1', licenseKey, actorHandle,
  permission: 'settings_controls'
});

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
