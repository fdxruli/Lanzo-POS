import { createRoot } from 'react-dom/client';
import CreditAllocationRefund from '../../../../src/components/dashboard/CreditAllocationRefund';
import { useAppStore } from '../../../../src/store/useAppStore';
import { db, STORES } from '../../../../src/services/db/dexie';
import { openTenantRuntime, getActiveTenantRuntime } from '../../../../src/services/db/tenantRuntimeRouter';
import { resolveActiveTenantIdentity } from '../../../../src/services/tenant/localTenantGuard';
import { localTenantAccessController } from '../../../../src/services/tenant/localTenantPolicy';
import { actorRuntimeController } from '../../../../src/services/auth/actorRuntimeController';
import { getCashMode } from '../../../../src/services/cash/cashActor';
import { supabaseClient } from '../../../../src/services/supabase';
import { salesCloudRepository } from '../../../../src/services/salesCloud/salesCloudRepository';
import { __qaPrepareFinancialIntent, __qaPersistPreparedFinancialIntent } from '../../../../src/services/financial/financialIntentLedger';

const licenseKey = 'lab-license-a';
const deviceRef = 'lab-device-a';
const actorA = '00000000-0000-0000-0000-0000000000aa';
const actorB = '00000000-0000-0000-0000-0000000000bb';
const features = { cloud_pos_sync: true, cloud_cash_sync: true, cloud_customer_credit_sync: true };
const root = createRoot(document.getElementById('qa-refunds'));
let activeHandle = null;
let cancelCount = 0;
const rpcFailures = [];

const renderRefunds = () => {
  const actor = actorRuntimeController.getState();
  document.getElementById('qa-actor').textContent = `${actor.actorKey || 'locked'} / ${actor.sessionId || 'no-session'}`;
  root.render(<>
    {[
      'browser-refund-sale',
      'browser-handoff-sale',
      'browser-prepared-sale'
    ].map((saleId) => <div key={saleId} data-qa-sale={saleId}>
      <CreditAllocationRefund
        saleId={saleId}
        actorHandle={activeHandle}
        onCancelled={() => { cancelCount += 1; }}
      />
    </div>)}
  </>);
};

const rpcBuilder = (name, args = {}) => {
  let signal = null;
  const request = Promise.resolve().then(async () => {
    const actor = actorRuntimeController.getState();
    const response = await fetch('/qa-rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({ name, args, actorKey: actor.actorKey, actorGeneration: actor.generation })
    });
    const payload = await response.json();
    if (payload?.error) rpcFailures.push({
      name,
      saleId: args.p_sale_id || args.p_request?.sale_id || null,
      operationType: args.p_operation_type || null,
      idempotencyKey: args.p_idempotency_key || null,
      code: payload.error.code || null,
      status: payload.error.status || response.status || null,
      message: payload.error.message || 'RPC error',
      actorKey: actorRuntimeController.getState().actorKey
    });
    return payload;
  }).catch((error) => {
    rpcFailures.push({
      name,
      saleId: args.p_sale_id || args.p_request?.sale_id || null,
      operationType: args.p_operation_type || null,
      idempotencyKey: args.p_idempotency_key || null,
      message: error?.message || String(error),
      actorKey: actorRuntimeController.getState().actorKey
    });
    throw error;
  });
  const builder = {
    abortSignal(value) { signal = value; return builder; },
    then(resolve, reject) { return request.then(resolve, reject); },
    catch(reject) { return request.catch(reject); },
    finally(callback) { return request.finally(callback); }
  };
  return builder;
};

const switchActor = (actorId, sessionId) => {
  actorRuntimeController.lock('qa_actor_handoff');
  actorRuntimeController.beginAuthentication({ actorType: 'admin', deviceRef });
  actorRuntimeController.grant({
    actorType: 'admin', actorId, sessionId, permissions: ['*'],
    tenantOpaqueId: getActiveTenantRuntime().opaqueId,
    deviceRef,
    authorizationExpiresAt: new Date(Date.now() + 600_000).toISOString()
  });
  activeHandle = actorRuntimeController.capture('refunds');
  useAppStore.setState({
    currentDeviceRole: 'admin',
    currentAdminUser: { id: actorId, display_name: actorId === actorA ? 'Synthetic admin A' : 'Synthetic admin B' },
    licenseDetails: { license_key: licenseKey, valid: true, plan_code: 'pro', admin_user: { id: actorId }, features }
  });
  // Respect the tenant-safe app store's login boundary: restore the matching
  // actor first, then expose the ready app state in a separate accepted patch.
  useAppStore.setState({ appStatus: 'ready' });
  renderRefunds();
  return { actorKey: activeHandle.actorKey, actorId: activeHandle.actorId, generation: activeHandle.generation };
};

const safeIntent = (row) => ({
  id: row.id,
  idempotencyKey: row.idempotencyKey,
  operationType: row.operationType,
  requestHash: row.requestHash,
  canonicalRequest: row.canonicalRequest,
  saleId: row.requestPayload?.sale_id || null,
  paymentId: row.requestPayload?.payment_id || null,
  cashSessionId: row.cashSessionId,
  cashStationId: row.cashStationId,
  recoveryLeaseUntil: row.recoveryLeaseUntil || null,
  originActorKey: row.originActorKey,
  originActorId: row.originActorId,
  originDeviceRef: row.originDeviceRef,
  status: row.status,
  projectionStatus: row.projectionStatus,
  dispatchAttemptCount: row.dispatchAttemptCount,
  lastReceiptStatus: row.lastReceiptStatus || null,
  responsePayload: row.responsePayload || null
});

const readEvidence = async () => {
  const rows = await db.table(STORES.FINANCIAL_INTENTS).toArray();
  const relevant = rows.filter((row) => String(row.requestPayload?.sale_id || '').startsWith('browser-')
    || ['browser-refund-sale', 'browser-handoff-sale', 'browser-prepared-sale'].includes(row.requestPayload?.sale_id));
  const answer = {
    actor: actorRuntimeController.getState(),
    cancelCount,
    intents: relevant.map(safeIntent),
    activeComponents: [...document.querySelectorAll('[data-qa-sale]')].map((node) => ({
      saleId: node.dataset.qaSale,
      visible: Boolean(node.querySelector('section.sale-cancellation-refunds')),
      text: node.textContent
    }))
  };
  document.getElementById('qa-evidence').textContent = JSON.stringify(answer, null, 2);
  return answer;
};

const prepareRefund = async ({ saleId, paymentId, reason, cashSessionId }) => {
  activeHandle.assertCurrent('refunds');
  const operationType = 'customer.allocation_refund';
  const request = { sale_id: saleId, payment_id: paymentId, reason, cash_session_id: cashSessionId };
  const idempotencyKey = JSON.stringify([operationType, saleId, paymentId]);
  const { intent } = await __qaPrepareFinancialIntent({
    operationType, request, licenseKey, idempotencyKey, cashSessionId,
    actorHandle: activeHandle, projectionRequired: true
  });
  activeHandle.assertCurrent('refunds');
  await __qaPersistPreparedFinancialIntent(intent, null, activeHandle);
  activeHandle.assertCurrent('refunds');
  return safeIntent(intent);
};

const tryExecuteRefund = async ({ saleId, paymentId, reason, cashSessionId }) => {
  try {
    return await salesCloudRepository.executeCreditAllocationChange({
      licenseKey, saleId, paymentId, reason, cashSessionId, actorHandle: activeHandle
    });
  } catch (error) {
    return { error: error?.code || error?.message || String(error) };
  }
};

const boot = async () => {
  if (location.hostname !== '127.0.0.1') throw new Error('Loopback browser required');
  localStorage.setItem('lanzo_device_id', deviceRef);
  const identity = await resolveActiveTenantIdentity(licenseKey);
  localTenantAccessController.enable('credit_refund_browser_qa');
  localTenantAccessController.grant(identity, 'credit_refund_browser_qa');
  await openTenantRuntime(identity);
  useAppStore.setState({
    appStatus: 'ready',
    enableMultipleOrders: false,
    currentDeviceRole: 'admin',
    currentAdminUser: { id: actorA, display_name: 'Synthetic admin A' },
    licenseDetails: { license_key: licenseKey, valid: true, plan_code: 'pro', admin_user: { id: actorA }, features }
  });
  await db.table(STORES.SYNC_CACHE).bulkPut([
    { key: 'device_security_token', value: 'lab-device-token-a' },
    { key: 'admin_session_token', value: 'lab-admin-session' },
    { key: 'admin_session_id', value: 'lab-admin-session' }
  ]);
  supabaseClient.rpc = rpcBuilder;
  const { installFinancialIntentRecoveryCoordinator, recoverCurrentFinancialIntents } = await import('../../../../src/services/financial/financialIntentRecoveryCoordinator');
  installFinancialIntentRecoveryCoordinator();
  switchActor(actorA, 'lab-admin-session');

  globalThis.creditRefundQA = {
    switchToA: () => switchActor(actorA, 'lab-admin-session'),
    switchToB: () => switchActor(actorB, 'qa-session-b'),
    prepareRefund,
    tryExecuteRefund,
    recover: () => recoverCurrentFinancialIntents({ reason: 'credit_refund_browser_qa' }),
    getCashAuthority: () => {
      const mode = getCashMode();
      return {
        appStatus: useAppStore.getState().appStatus,
        authority: mode.authority,
        authorityReason: mode.authorityReason,
        cloudEnabled: mode.cloudEnabled,
        hasLicense: Boolean(mode.licenseKey),
        tenantReady: Boolean(mode.authoritySnapshot?.scope?.tenant)
      };
    },
    readEvidence,
    getRpcFailures: () => [...rpcFailures],
    getActor: () => actorRuntimeController.getState(),
    getCancelCount: () => cancelCount,
    shutdown() { root.unmount(); }
  };
  await readEvidence();
};

boot().catch((error) => {
  globalThis.creditRefundQAError = String(error?.stack || error);
  document.getElementById('qa-evidence').textContent = globalThis.creditRefundQAError;
});
