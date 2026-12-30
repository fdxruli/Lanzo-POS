import { db, STORES } from '../db/dexie';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import {
  checkoutDispatchSaleIds,
  checkoutReleaseConflict,
  hasSingleCheckoutDispatch,
  bindCheckoutFinancialIntent,
  bindCloudEcommerceFinancialIntent,
  matchesCloudEcommerceIntent,
  clearedCheckoutAttempt,
  isCheckoutSaleIntent,
  classifyCheckoutLease,
  ownsDurableCheckout
} from './checkoutAttemptRecovery';
import { requiresCheckoutDispatchReview } from './checkoutFinancialDispatchPolicy';
import { isCashierRollbackCode, readCashierRollbackCode, readCreditRefundRollbackCode } from './checkoutRollbackEvidence';
import { supabaseClient } from '../supabase';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import { callCloudSyncRpc, executeCloudEcommerceAuthorityRpc, CLOUD_LOYALTY_WALLET_CAPABILITY } from '../sync/cloudSyncProtocolV2';
import { localAllocationsToCloud } from '../customerCredit/customerCreditMapper';
import {
  canonicalFinancialRequestV1,
  canonicalJsonV1,
  financialRequestHashV1
} from './financialCanonicalV1';
import { retryExistingFinancialIntentExplicitly } from './financialIntentRecovery';
import {
  runCheckoutProjectionWithAdmission,
  CHECKOUT_PROJECTION_DEFERRED_PREFIX
} from './checkoutProjectionAdmission';
import {
  getFinancialTimeoutMs,
  withFinancialTimeout
} from './financialTimeout';

export const FINANCIAL_INTENT_STATUS = Object.freeze({
  PREPARED: 'PREPARED',
  DISPATCHING: 'DISPATCHING',
  PENDING_RECEIPT: 'PENDING_RECEIPT',
  COMPLETED: 'COMPLETED',
  CONFLICT: 'CONFLICT',
  BLOCKED: 'BLOCKED',
  ABORTED: 'ABORTED'
});

const { PREPARED, DISPATCHING, PENDING_RECEIPT, COMPLETED, CONFLICT, BLOCKED, ABORTED } = FINANCIAL_INTENT_STATUS;

export const FINANCIAL_PROJECTION_STATUS = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  PENDING: 'PENDING',
  APPLIED: 'APPLIED',
  FAILED: 'FAILED'
});

const checkoutDispatchReviewError = () => {
  const code = 'FINANCIAL_CHECKOUT_DISPATCH_REVIEW_REQUIRED';
  return Object.assign(new Error(code), { code, localCheckoutDispatchGuard: true });
};

const INTENT_NOT_FOUND = 'FINANCIAL_INTENT_NOT_FOUND';
const CHECKOUT_FINANCIAL_BINDING_STALE = 'CHECKOUT_FINANCIAL_BINDING_STALE';
const REQUEST_HASH_INVALID = 'FINANCIAL_REQUEST_HASH_INVALID';
const LEASE_LOST = 'FINANCIAL_RECOVERY_LEASE_LOST';
const LEASE_HELD = 'FINANCIAL_RECOVERY_LEASE_HELD';
const LEASE_EXPIRED = 'FINANCIAL_RECOVERY_LEASE_EXPIRED';
const LEASE_REQUIRED = 'FINANCIAL_RECOVERY_LEASE_REQUIRED';
const DEVICE_UNRESOLVED = 'FINANCIAL_RECOVERY_DEVICE_UNRESOLVED';
const DEVICE_MISMATCH = 'FINANCIAL_RECOVERY_DEVICE_MISMATCH';
const OPERATION_ORIGIN_MISMATCH = 'FINANCIAL_OPERATION_ORIGIN_MISMATCH';
const INCONSISTENT_PREPARED_STATE = 'FINANCIAL_RECOVERY_INCONSISTENT_PREPARED_STATE';
const BLOCKED_STATE_INVALID = 'FINANCIAL_RECOVERY_BLOCKED_STATE_INVALID';
const RECEIPT_PENDING_RECOVERY = 'FINANCIAL_RECOVERY_RECEIPT_PENDING';
const CUSTOMER_PAYMENT_REPLAY_REQUIRED = 'CUSTOMER_PAYMENT_SAME_KEY_REPLAY_REQUIRED';

const IMMUTABLE_FIELDS = new Set([
  'id', 'ledgerVersion', 'operationType', 'idempotencyKey', 'requestHash', 'requestContractVersion',
  'requestPayload', 'canonicalRequest', 'originActorKey', 'originActorType', 'originActorId',
  'originActorSessionId', 'originActorGeneration', 'originTenantOpaqueId', 'originTenantDatabaseName',
  'originTenantGeneration', 'originDeviceRef', 'cashSessionId', 'cashStationId', 'createdAt'
]);
const SECRET_FIELD = new Set(['licensekey', 'securitytoken', 'previoussecuritytoken', 'staffsessiontoken', 'adminsessionsecret', 'admintoken', 'adminsessiontoken', 'password', 'passwordhash', 'supabasetoken', 'serviceroletoken', 'jwt', 'authorization', 'accesstoken', 'refreshtoken']);
const now = () => new Date().toISOString();
const parseRpcPayload = (data) => typeof data === 'string' ? JSON.parse(data) : (data || {});
const hasWalletTender = (request = {}) => {
  const methodOf = (row) => String(row?.method || row?.payment_method || row?.paymentMethod || '').trim().toLowerCase();
  return methodOf(request?.sale) === 'loyalty_wallet'
    || (Array.isArray(request?.payments) && request.payments.some((row) => methodOf(row) === 'loyalty_wallet'));
};

const assertNoSecretPayload = (value, path = '') => {
  if (Array.isArray(value)) return value.forEach((item, index) => assertNoSecretPayload(item, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return;
  Object.entries(value).forEach(([key, item]) => {
    if (SECRET_FIELD.has(String(key).replace(/[^a-z]/gi, '').toLowerCase())) throw new Error(`FINANCIAL_INTENT_SECRET_FIELD_FORBIDDEN:${path}${key}`);
    assertNoSecretPayload(item, `${path}${key}.`);
  });
};

const secureKey = () => {
  if (!globalThis.crypto?.getRandomValues) throw new Error('FINANCIAL_SECURE_RANDOM_UNAVAILABLE');
  const bytes = new Uint8Array(20);
  globalThis.crypto.getRandomValues(bytes);
  return `financial:v1:${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
};

const DEFAULT_RECOVERY_LEASE_MS = 30_000;
const boundedLeaseMs = (leaseMs = DEFAULT_RECOVERY_LEASE_MS) => (
  Math.min(Math.max(Number(leaseMs) || DEFAULT_RECOVERY_LEASE_MS, 1_000), 120_000)
);

const createRecoveryLease = ({ leaseMs = DEFAULT_RECOVERY_LEASE_MS, currentTime = Date.now() } = {}) => {
  const leaseUntil = new Date(currentTime + boundedLeaseMs(leaseMs)).toISOString();
  return Object.freeze({
    leaseId: secureKey(),
    leaseUntil,
    currentTime
  });
};

const TRANSPORT_ERROR_CODES = new Set([
  'ABORT_ERR',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECANCELED',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ETIME',
  'ETIMEDOUT',
  'ERR_ABORTED',
  'ERR_NETWORK',
  'ERR_NETWORK_CHANGED',
  'ERR_CANCELED',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_TIMED_OUT',
  'FETCH_ERROR',
  'NETWORK_ERR',
  'NETWORK_ERROR',
  'NETWORK_UNAVAILABLE',
  'TIMEOUT_ERR',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET'
]);
const AMBIGUOUS_HTTP_STATUSES = new Set([502, 503, 504]);
const CASH_ADMIN_CLOSE_REVIEW_CODES = new Set(['VERSION_CONFLICT', 'CASH_TOTALS_CHANGED']);
const CLOUD_CHECKOUT_SALE_TYPES = new Set(['sale.cashier', 'sale.cashier_inventory', 'sale.credit']);
const EXPLICIT_SALE_RETRY_OPERATION_TYPES = new Set([
  'sale.cashier', 'sale.cashier_inventory', 'sale.credit', 'sale.split', 'sale.layaway_complete',
  'layaway.create', 'layaway.payment', 'layaway.cancel'
]);
const PROTOCOL_CODE_PATTERN = /(?:CLOUD_CLIENT_UPDATE_REQUIRED|IDEMPOTENCY_CONFLICT|IDEMPOTENCY_PROCESSING|FINANCIAL_REQUEST_HASH_INVALID|FINANCIAL_OPERATION_ORIGIN_MISMATCH|FINANCIAL_[A-Z_]+|CASH_[A-Z_]+)/i;
const TRANSPORT_MESSAGE_PATTERN = /(?:\bfailed to fetch\b|\bfetch failed\b|^load failed$|\bnetworkerror\b|\bnetwork (?:request )?(?:failed|failure|error|unavailable|offline|interrupted)\b|\b(?:network|request|connection|transport|fetch) (?:timed out|timeout|was aborted|aborted|was interrupted|interrupted)\b|\boperation (?:timed out|timeout)\b|\btimeout(?: of \S+)? (?:exceeded|expired)\b|^timeout$|\boffline\b|\bconnection (?:reset|aborted|interrupted|closed unexpectedly)\b|\bsocket hang up\b)/i;

const safeRead = (value, key) => {
  try {
    return value !== null && (typeof value === 'object' || typeof value === 'function')
      ? value[key]
      : undefined;
  } catch {
    return undefined;
  }
};

const safeText = (value) => {
  if (value === null || value === undefined) return '';
  try {
    return String(value).trim();
  } catch {
    return '';
  }
};

const validHttpStatus = (value) => {
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
};

const extractDispatchErrorEvidence = (error) => {
  const cause = safeRead(error, 'cause');
  const response = safeRead(error, 'response');
  const directCode = safeText(safeRead(error, 'code')).toUpperCase();
  const causeCode = safeText(safeRead(cause, 'code')).toUpperCase();
  const texts = [
    typeof error === 'string' || typeof error === 'number' ? error : null,
    directCode,
    safeRead(error, 'message'),
    safeRead(error, 'details'),
    safeRead(error, 'hint'),
    causeCode,
    safeRead(cause, 'message')
  ].map(safeText).filter(Boolean);
  const status = [
    safeRead(error, 'status'),
    safeRead(error, 'statusCode'),
    safeRead(response, 'status'),
    /^\d{3}$/.test(directCode) ? directCode : null
  ].map(validHttpStatus).find((candidate) => candidate !== null) || null;
  return {
    codes: [directCode, causeCode].filter(Boolean),
    name: safeText(safeRead(error, 'name')),
    texts,
    status,
    deterministicServerResponse: safeRead(error, 'isDeterministicServerResponse') === true
  };
};

const protocolCode = (evidence) => {
  for (const text of evidence.texts) {
    const match = text.match(PROTOCOL_CODE_PATTERN);
    if (match) return match[0].toUpperCase();
  }
  return null;
};

const isDeterministicDatabaseCode = (code) => (
  /^PGRST[0-9A-Z]{3}$/.test(code)
  || (/^[0-9A-Z]{5}$/.test(code) && !TRANSPORT_ERROR_CODES.has(code))
);

const hasTransportEvidence = (evidence) => (
  evidence.codes.some((code) => TRANSPORT_ERROR_CODES.has(code))
  || /^(?:AbortError|NetworkError|TimeoutError)$/i.test(evidence.name)
  || evidence.texts.some((text) => TRANSPORT_MESSAGE_PATTERN.test(text))
);

const classifyDispatchFailure = (error) => {
  const evidence = extractDispatchErrorEvidence(error);
  const code = protocolCode(evidence);
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return { code, status: CONFLICT };
  }
  if (code === 'IDEMPOTENCY_PROCESSING') {
    return { code, status: PENDING_RECEIPT };
  }
  if (code) return { code, status: BLOCKED };
  if (evidence.codes.some(isDeterministicDatabaseCode)) {
    return { code: null, status: BLOCKED };
  }
  if (evidence.status >= 400 && evidence.status <= 499) {
    return { code: null, status: BLOCKED };
  }
  if (AMBIGUOUS_HTTP_STATUSES.has(evidence.status)) {
    return { code: null, status: PENDING_RECEIPT };
  }
  if (evidence.deterministicServerResponse) {
    return { code: null, status: BLOCKED };
  }
  if (hasTransportEvidence(evidence)) return { code: null, status: PENDING_RECEIPT };
  return { code: null, status: BLOCKED };
};

const classifyCustomerPaymentFailure = (error, sent) => {
  if (!sent) return { code: null, status: BLOCKED };
  const evidence = extractDispatchErrorEvidence(error);
  const code = protocolCode(evidence);
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return { code, status: CONFLICT };
  }
  if (code === 'IDEMPOTENCY_PROCESSING') {
    return { code, status: PENDING_RECEIPT };
  }
  if (code || evidence.deterministicServerResponse
    || evidence.codes.some(isDeterministicDatabaseCode)
    || (evidence.status >= 400 && evidence.status <= 499)) {
    return { code, status: BLOCKED };
  }
  // Once the customer-payment RPC has been invoked, a malformed or missing
  // response is also ambiguous. Only an explicit server rejection is final.
  return { code: null, status: PENDING_RECEIPT };
};

const isCashAdminCloseReviewResponse = (operationType, result) => (
  operationType === 'cash.admin_close'
  && result?.success === false
  && CASH_ADMIN_CLOSE_REVIEW_CODES.has(String(result?.code || '').trim().toUpperCase())
);

const rejectedFinancialResponseError = (result) => {
  const rejected = new Error(result?.code || result?.message || 'FINANCIAL_OPERATION_REJECTED');
  rejected.code = result?.code || null;
  rejected.details = result?.details ?? null;
  rejected.hint = result?.hint ?? null;
  if (result?.cause) rejected.cause = result.cause;
  const status = validHttpStatus(result?.status ?? result?.statusCode ?? result?.status_code);
  if (status !== null) rejected.status = status;
  rejected.isDeterministicServerResponse = true;
  return rejected;
};

const assertSupabase = () => {
  if (!supabaseClient) throw new Error('SUPABASE_NOT_CONFIGURED');
};

const buildAuth = async (licenseKey) => {
  const context = await buildPosSyncAuthContext({ licenseKey });
  if (!context.licenseKey || !context.deviceFingerprint || !context.securityToken) throw new Error('POS_SYNC_AUTH_CONTEXT_INCOMPLETE');
  return {
    p_license_key: context.licenseKey,
    p_device_fingerprint: context.deviceFingerprint,
    p_security_token: context.securityToken,
    p_staff_session_token: context.staffSessionToken || null
  };
};

const normalizeDeviceRef = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized || null;
};

const hasCapturedOrigin = (row, handle) => (
  row?.originActorKey === handle.actorKey
  && row?.originActorSessionId === handle.sessionId
  && row?.originActorGeneration === handle.generation
  && row?.originTenantOpaqueId === handle.tenant.opaqueId
  && row?.originTenantDatabaseName === handle.tenant.databaseName
  && row?.originTenantGeneration === handle.tenant.generation
  && normalizeDeviceRef(row?.originDeviceRef) !== null
  && normalizeDeviceRef(row?.originDeviceRef) === normalizeDeviceRef(handle.deviceRef)
);

const sameNullableIdentity = (left, right) => (
  (left === null || left === undefined) && (right === null || right === undefined)
  || (left !== null && left !== undefined && right !== null && right !== undefined && left === right)
);

const sameCanonicalValue = (left, right) => canonicalJsonV1(left) === canonicalJsonV1(right);

const matchesIdentity = (row, expected) => [...IMMUTABLE_FIELDS].every(key => sameCanonicalValue(row[key], expected[key]));

const financialIntentOwnershipError = () => {
  const error = new Error('FINANCIAL_IDEMPOTENCY_KEY_ALREADY_OWNED');
  error.code = 'FINANCIAL_IDEMPOTENCY_KEY_ALREADY_OWNED';
  error.isFinancialIntentOwnershipError = true;
  return error;
};

const isProjectionOnlyIntent = (row) => (
  row?.status === COMPLETED
  && [FINANCIAL_PROJECTION_STATUS.PENDING, FINANCIAL_PROJECTION_STATUS.FAILED].includes(row.projectionStatus)
);

const isProjectionOnlyMutation = (row, changes = {}) => (
  isProjectionOnlyIntent(row)
  && Object.keys(changes || {}).every((key) => ['projectionStatus', 'projectionErrorCode', 'lastRecoveryCode'].includes(key))
);

const leaseExpired = (row, currentTime = Date.now()) => {
  if (isCheckoutSaleIntent(row)) return classifyCheckoutLease(row, currentTime) !== 'ACTIVE';
  const leaseUntil = Date.parse(row?.recoveryLeaseUntil || '');
  const nowTime = Number(currentTime);
  return !Number.isFinite(leaseUntil) || !Number.isFinite(nowTime) || leaseUntil <= nowTime;
};

const effectiveCurrentTime = (currentTime) => {
  if (currentTime === undefined) return Date.now();
  return currentTime;
};

const assertFinancialIntentDeviceAuthority = (row, handle, { allowLegacyNullDevice = false } = {}) => {
  const durableDeviceRef = normalizeDeviceRef(row?.originDeviceRef);
  const currentDeviceRef = normalizeDeviceRef(handle?.deviceRef);

  if (!durableDeviceRef) {
    if (allowLegacyNullDevice) return true;
    throw new Error(DEVICE_UNRESOLVED);
  }
  if (!currentDeviceRef) throw new Error(DEVICE_UNRESOLVED);
  if (durableDeviceRef !== currentDeviceRef) throw new Error(DEVICE_MISMATCH);
  return true;
};

const assertFinancialIntentExecutionAuthority = (row, handle) => {
  assertFinancialIntentDeviceAuthority(row, handle);
  if (!hasCapturedOrigin(row, handle)) throw new Error(OPERATION_ORIGIN_MISMATCH);
  return true;
};

// Recovery deliberately has a narrower authority rule than normal execution.
// A new login for the *same* actor has a new session/generation, but must never
// be allowed to adopt another actor's durable financial evidence.
export const assertFinancialIntentRecoveryAuthority = (row, handle, { allowLegacyNullDevice = false } = {}) => {
  handle?.assertCurrent?.();
  if (
    !row
    || row.originActorKey !== handle?.actorKey
    || row.originActorType !== handle?.actorType
    || row.originActorId !== handle?.actorId
    || row.originTenantOpaqueId !== handle?.tenant?.opaqueId
    || row.originTenantDatabaseName !== handle?.tenant?.databaseName
  ) throw new Error('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
  assertFinancialIntentDeviceAuthority(row, handle, { allowLegacyNullDevice });
  return true;
};

/**
 * Validate that a newly calculated checkout is allowed to adopt an existing
 * durable owner. Session/generation fields are deliberately excluded here:
 * the recovery authority permits a later session of the same actor to recover
 * the original evidence. The request, tenant, device and cash identity are
 * still exact gates.
 */
export const assertFinancialIntentRetryEquivalence = (existingIntent, retryIntent, handle) => {
  assertFinancialIntentRecoveryAuthority(existingIntent, handle);

  if (!retryIntent || existingIntent?.idempotencyKey !== retryIntent.idempotencyKey) {
    throw new Error(REQUEST_HASH_INVALID);
  }

  if (
    existingIntent.operationType !== retryIntent.operationType
    || existingIntent.requestContractVersion !== retryIntent.requestContractVersion
    || existingIntent.requestHash !== retryIntent.requestHash
    || !sameCanonicalValue(existingIntent.canonicalRequest, retryIntent.canonicalRequest)
  ) {
    throw new Error(REQUEST_HASH_INVALID);
  }

  let durableCanonicalRequest;
  let retryCanonicalRequest;
  try {
    durableCanonicalRequest = canonicalFinancialRequestV1(existingIntent.operationType, existingIntent.requestPayload);
    retryCanonicalRequest = canonicalFinancialRequestV1(retryIntent.operationType, retryIntent.requestPayload);
  } catch {
    throw new Error(REQUEST_HASH_INVALID);
  }
  if (
    !sameCanonicalValue(existingIntent.canonicalRequest, durableCanonicalRequest)
    || !sameCanonicalValue(retryIntent.canonicalRequest, retryCanonicalRequest)
  ) {
    throw new Error(REQUEST_HASH_INVALID);
  }

  const exactOriginFields = [
    'originActorKey',
    'originActorType',
    'originActorId',
    'originTenantOpaqueId',
    'originTenantDatabaseName',
    'cashSessionId',
    'cashStationId'
  ];
  if (exactOriginFields.some((field) => !sameNullableIdentity(existingIntent?.[field], retryIntent?.[field]))) {
    throw new Error(OPERATION_ORIGIN_MISMATCH);
  }

  if (!normalizeDeviceRef(existingIntent.originDeviceRef) || !normalizeDeviceRef(retryIntent.originDeviceRef)) {
    throw new Error(DEVICE_UNRESOLVED);
  }
  if (!sameNullableIdentity(existingIntent.originDeviceRef, retryIntent.originDeviceRef)) {
    throw new Error(DEVICE_MISMATCH);
  }
  if (!sameNullableIdentity(existingIntent.originDeviceRef, handle?.deviceRef)) {
    throw new Error(DEVICE_MISMATCH);
  }

  return true;
};

/**
 * Cross-boot recovery mutation boundary. Every recovery write is a fenced
 * compare-and-swap inside one Dexie transaction. A lease id is mandatory:
 * neither an expired owner nor a stale owner can overwrite a newer owner.
 */
const updateFinancialIntentForRecoveryInternal = async (
  intentId,
  changes,
  handle,
  { recoveryLeaseId = null, currentTime, expectedStatus = null, expectedIntent = null, checkoutBinding = null } = {},
  guardCheckoutDispatch = false,
  initialCheckoutDispatch = false,
  cloudAuthority = null
) => {
  const keys = Object.keys(changes || {});
  if (keys.some((key) => IMMUTABLE_FIELDS.has(key))) throw new Error('FINANCIAL_INTENT_IMMUTABILITY_VIOLATION');
  if (!recoveryLeaseId) throw new Error(LEASE_REQUIRED);
  handle?.assertCurrent?.();
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const sales = guardCheckoutDispatch || initialCheckoutDispatch || cloudAuthority ? db.table(STORES.SALES) : null;
  return db.transaction('rw', ...(sales ? [table, sales] : [table]), async () => {
    handle?.assertCurrent?.();
    const row = await table.get(intentId);
    if (!row) throw new Error(INTENT_NOT_FOUND);
    assertFinancialIntentRecoveryAuthority(row, handle, {
      allowLegacyNullDevice: isProjectionOnlyMutation(row, changes)
    });
    if (row.recoveryLeaseId !== recoveryLeaseId) {
      throw new Error(LEASE_LOST);
    }
    if (leaseExpired(row, effectiveCurrentTime(currentTime))) {
      throw new Error(LEASE_EXPIRED);
    }
    if (expectedIntent && !matchesIdentity(row, expectedIntent)) {
      throw new Error('FINANCIAL_RECOVERY_IDENTITY_CHANGED');
    }
    // A later observation cannot supersede a committed receipt. Keep only
    // one bounded discrepancy code, never the untrusted second payload.
    if (row.status === COMPLETED
        && keys.some(key => ['status', 'responsePayload', 'completedAt', 'lastReceiptStatus'].includes(key))) {
      const equivalent = changes.status === COMPLETED
        && Boolean(row.responsePayload) && sameCanonicalValue(row.responsePayload, changes.responsePayload);
      if (!equivalent) {
        handle.assertCurrent();
        await table.update(intentId, { receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' });
        handle.assertCurrent();
      }
      return { preserved: true, equivalent };
    }
    if (row.projectionStatus === FINANCIAL_PROJECTION_STATUS.APPLIED
        && Object.hasOwn(changes, 'projectionStatus') && changes.projectionStatus !== row.projectionStatus) {
      throw new Error('FINANCIAL_RECOVERY_STATE_CHANGED');
    }
    if (expectedStatus && row.status !== expectedStatus) {
      throw new Error('FINANCIAL_RECOVERY_STATE_CHANGED');
    }
    if (cloudAuthority) {
      const order = await sales.get(cloudAuthority.orderId);
      if (!matchesCloudEcommerceIntent(order, row, handle)
        || order.ecommerceCloudAuthorityGeneration !== cloudAuthority.generation
        || order.ecommerceCloudAuthorityState !== 'cloud_active'
        || order.ecommerceCloudBoundRequestHash !== row.requestHash
        || order.checkoutFinancialIntentId !== row.id
        || order.checkoutFinancialIdempotencyKey !== row.idempotencyKey
        || expectedStatus !== PREPARED
        || Number(row.dispatchAttemptCount || 0) !== 0) {
        throw checkoutDispatchReviewError();
      }
      assertFinancialIntentExecutionAuthority(row, handle);
      if (leaseExpired(row, effectiveCurrentTime(currentTime))) throw new Error(LEASE_EXPIRED);
    } else if (initialCheckoutDispatch) {
      const orders = await Promise.all(checkoutDispatchSaleIds(row).map(id => sales.get(id)));
      const bound = orders.find(order => order?.id === checkoutBinding?.orderId);
      if ((checkoutBinding && (!ownsDurableCheckout(bound, checkoutBinding.attemptId, handle)
          || bound.checkoutFinancialIntentId !== row.id || bound.checkoutFinancialIdempotencyKey !== row.idempotencyKey))
          || orders.some(order => order?.ecommerceCloudAuthorityGeneration)
          || row.requestPayload?.sale?.metadata?.cloudAuthorityGeneration) {
        throw checkoutDispatchReviewError();
      }
    }
    if (guardCheckoutDispatch) {
      // Read all exact sale identities and transition to DISPATCHING within
      // the same transaction. Do not rely on a pre-receipt or UI snapshot.
      const orders = await Promise.all(checkoutDispatchSaleIds(row).map(id => sales.get(id)));
      if (requiresCheckoutDispatchReview(row, orders)) {
        throw checkoutDispatchReviewError();
      }
      // Preserve the existing same-session execution rule for direct sales.
      // A recovered ecommerce receipt, in contrast, did not require it.
      handle.assertCurrent('pos');
      assertFinancialIntentExecutionAuthority(row, handle);
      if (leaseExpired(row, effectiveCurrentTime(currentTime))) {
        throw new Error(LEASE_EXPIRED);
      }
    }
    // Recheck immediately before the write: an async receipt must never land
    // under a later actor/tenant runtime.
    handle?.assertCurrent?.();
    const updated = await table.update(intentId, { ...changes, updatedAt: now() });
    if (updated === 0) throw new Error(INTENT_NOT_FOUND);
    handle?.assertCurrent?.();
  });
};

export const updateFinancialIntentForRecovery = (intentId, changes, handle, options) =>
  updateFinancialIntentForRecoveryInternal(intentId, changes, handle, options);

export const claimFinancialIntentRecovery = async ({ intentId, actorHandle, leaseMs = 30_000, currentTime, strictCheckoutLease = false } = {}) => {
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const safeLeaseMs = Math.min(Math.max(Number(leaseMs) || 30_000, 1_000), 120_000);
  const leaseId = secureKey();
  let claimed = null;
  await db.transaction('rw', table, async () => {
    actorHandle?.assertCurrent?.();
    const row = await table.get(intentId);
    if (!row) throw new Error(INTENT_NOT_FOUND);
    if (row.status === ABORTED) {
      throw new Error('FINANCIAL_INTENT_TERMINAL');
    }
    assertFinancialIntentRecoveryAuthority(row, actorHandle, {
      allowLegacyNullDevice: isProjectionOnlyIntent(row)
    });
    const claimTime = effectiveCurrentTime(currentTime);
    if ((strictCheckoutLease || isCheckoutSaleIntent(row)) && !['ABSENT', 'EXPIRED'].includes(classifyCheckoutLease(row, claimTime))) {
      const error = new Error(LEASE_HELD);
      error.code = error.message;
      throw error;
    }
    if (row.recoveryLeaseId && !leaseExpired(row, claimTime)) {
      const error = new Error(LEASE_HELD);
      error.code = LEASE_HELD;
      throw error;
    }
    actorHandle?.assertCurrent?.();
    const leaseUntil = new Date(claimTime + safeLeaseMs).toISOString();
    const claimedRows = await table.update(intentId, {
      recoveryLeaseId: leaseId,
      recoveryLeaseUntil: leaseUntil,
      recoveryAttemptCount: Number(row.recoveryAttemptCount || 0) + 1,
      lastRecoveryAt: new Date(claimTime).toISOString(),
      lastRecoveryCode: null,
      updatedAt: now()
    });
    if (claimedRows === 0) throw new Error(INTENT_NOT_FOUND);
    claimed = { ...row, recoveryLeaseId: leaseId, recoveryLeaseUntil: leaseUntil };
  });
  return Object.freeze(claimed);
};

export const releaseFinancialIntentRecoveryClaim = async ({ intentId, leaseId, actorHandle, code = null } = {}) => {
  const table = db.table(STORES.FINANCIAL_INTENTS);
  await db.transaction('rw', table, async () => {
    actorHandle?.assertCurrent?.();
    const row = await table.get(intentId);
    if (!row) return;
    assertFinancialIntentRecoveryAuthority(row, actorHandle, {
      // Clearing a lease is safe for a legacy completed projection even after
      // the projection status has been marked APPLIED. Financial redispatch
      // still requires a durable device below every other mutation boundary.
      allowLegacyNullDevice: isProjectionOnlyIntent(row)
        || (row.status === COMPLETED && !normalizeDeviceRef(row.originDeviceRef))
    });
    if (!leaseId || row.recoveryLeaseId !== leaseId
        || (isCheckoutSaleIntent(row) && classifyCheckoutLease(row) === 'INVALID')) {
      throw new Error(LEASE_LOST);
    }
    // Clearing the exact claim is safe even after expiry. The transaction and
    // identity check above prevent an old owner from clearing a replacement.
    actorHandle?.assertCurrent?.();
    const released = await table.update(intentId, {
      recoveryLeaseId: null,
      recoveryLeaseUntil: null,
      lastRecoveryCode: code || row.lastRecoveryCode || null,
      updatedAt: now()
    });
    if (released === 0) throw new Error(INTENT_NOT_FOUND);
  });
};

export const hasCashierCheckoutRollback = (intent) => (
  intent?.status === BLOCKED
    && ['sale.cashier', 'sale.cashier_inventory'].includes(intent.operationType)
    && isCashierRollbackCode(intent.lastProtocolCode)
    && intent.lastReceiptStatus === 'SERVER_ROLLBACK'
    && hasSingleCheckoutDispatch(intent)
    && !intent.responsePayload
);

/**
 * Atomically releases a checkout only when its bound FIN01 intent proves
 * either zero dispatches or an explicit rollback before sale effects. The intent is
 * retained as terminal evidence; timeout or receipt absence is not sufficient.
 */
export const releaseUnsentCheckoutFinancialIntent = async ({
  intentId,
  orderId,
  attemptId,
  actorHandle = null
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent('pos');
  if (!intentId || !orderId || !attemptId) return { outcome: 'unresolved' };

  let claim;
  try {
    claim = await claimFinancialIntentRecovery({ intentId, actorHandle: handle });
  } catch (error) {
    if (error?.code === LEASE_HELD || error?.message === LEASE_HELD) {
      return { outcome: 'pending', reason: 'lease_held' };
    }
    throw error;
  }

  const sales = db.table(STORES.SALES);
  const intents = db.table(STORES.FINANCIAL_INTENTS);
  try {
    // WebCrypto cannot keep a Dexie transaction alive. Compare the immutable
    // input again below, under the same lock as the abort and cart update.
    const proof = await financialRequestHashV1({
      operationType: claim.operationType, request: claim.requestPayload, actorKey: claim.originActorKey,
      cashSessionId: claim.cashSessionId, cashStationId: claim.cashStationId
    });
    const logs = db.table(STORES.TRANSACTION_LOG);
    return await db.transaction('rw', sales, intents, logs, async () => {
      handle.assertCurrent('pos');
      const [order, intent] = await Promise.all([sales.get(orderId), intents.get(intentId)]);
      if (!order || !intent || !ownsDurableCheckout(order, attemptId, handle)
          || order.checkoutFinancialIntentId !== intent.id
          || order.checkoutFinancialIdempotencyKey !== intent.idempotencyKey) {
        return { outcome: 'unresolved' };
      }

      assertFinancialIntentRecoveryAuthority(intent, handle);
      if (!isCheckoutSaleIntent(intent)
          || intent.requestPayload?.sale?.local_sale_id !== orderId) {
        return { outcome: 'unresolved' };
      }

      if (!matchesIdentity(intent, claim) || proof.requestHash !== intent.requestHash
          || !sameCanonicalValue(proof.canonicalRequest, intent.canonicalRequest)) {
        return { outcome: 'pending', reason: 'identity_mismatch' };
      }
      const conflict = await checkoutReleaseConflict({ sales, intents, logs, order, bound: intent });
      if (conflict) return { outcome: 'pending', reason: conflict };

      const hasNeverDispatched = intent.status === PREPARED
        && [null, 'NOT_FOUND'].includes(intent.lastReceiptStatus)
        && Object.hasOwn(intent, 'dispatchAttemptCount')
        && intent.dispatchAttemptCount === 0
        && Object.hasOwn(intent, 'firstDispatchAt')
        && intent.firstDispatchAt === null
        && Object.hasOwn(intent, 'lastDispatchAt')
        && intent.lastDispatchAt === null;
      const serverRolledBack = hasCashierCheckoutRollback(intent);
      if ((!hasNeverDispatched && !serverRolledBack)
          || intent.recoveryLeaseId !== claim.recoveryLeaseId
          || leaseExpired(intent, Date.now())) {
        return { outcome: 'pending', reason: 'execution_not_excluded' };
      }

      handle.assertCurrent('pos');
      const updatedIntent = await intents.update(intentId, {
        status: ABORTED,
        recoveryLeaseId: null,
        recoveryLeaseUntil: null,
        lastReceiptStatus: serverRolledBack ? 'SERVER_ROLLBACK' : 'NOT_DISPATCHED',
        lastProtocolCode: serverRolledBack ? intent.lastProtocolCode : 'CHECKOUT_ABORTED_BEFORE_DISPATCH',
        lastRecoveryCode: serverRolledBack ? 'FINANCIAL_CHECKOUT_RELEASED_REJECTED' : 'FINANCIAL_CHECKOUT_RELEASED_UNSENT',
        updatedAt: now()
      });
      if (updatedIntent === 0) throw new Error(INTENT_NOT_FOUND);
      await sales.update(orderId, clearedCheckoutAttempt);
      handle.assertCurrent('pos');
      if (!serverRolledBack) return { outcome: 'released' };
      const reason = intent.lastProtocolCode === 'DISCOUNT_REASON_REQUIRED'
        ? 'discount_rollback'
        : intent.lastProtocolCode === 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED'
          ? 'loyalty_eligibility_rollback'
          : 'customer_rollback';
      return { outcome: 'released', reason };
    });
  } finally {
    try {
      await releaseFinancialIntentRecoveryClaim({
        intentId,
        leaseId: claim.recoveryLeaseId,
        actorHandle: handle
      });
    } catch {
      // A terminal abort clears its lease in the same transaction.
    }
  }
};

const projectionStatusNeedsWork = (intent) => (
  intent?.status === COMPLETED
  && [FINANCIAL_PROJECTION_STATUS.PENDING, FINANCIAL_PROJECTION_STATUS.FAILED].includes(intent.projectionStatus)
);

const isRecoveryLeaseFailure = (error) => [
  LEASE_HELD,
  LEASE_LOST,
  LEASE_EXPIRED
].includes(error?.code || error?.message);

const assertSuppliedProjectionLease = async ({ intentId, actorHandle, recoveryLeaseId, currentTime }) => {
  const row = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!row) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(row, actorHandle, {
    allowLegacyNullDevice: projectionStatusNeedsWork(row)
  });
  if (row.recoveryLeaseId !== recoveryLeaseId) {
    const error = new Error(
      row.recoveryLeaseId && !leaseExpired(row, effectiveCurrentTime(currentTime))
        ? LEASE_HELD
        : LEASE_LOST
    );
    error.code = error.message;
    throw error;
  }
  if (leaseExpired(row, effectiveCurrentTime(currentTime))) {
    const error = new Error(LEASE_EXPIRED);
    error.code = error.message;
    throw error;
  }
  return row;
};

const createProjectionLeaseProof = ({ intent, actorHandle, recoveryLeaseId }) => {
  const orderId = intent?.requestPayload?.sale?.local_sale_id
    || intent?.canonicalRequest?.sale?.local_sale_id
    || null;
  const proof = {
    intentId: intent.id,
    leaseId: recoveryLeaseId,
    orderId,
    requestHash: intent.requestHash,
    idempotencyKey: intent.idempotencyKey,
    operationType: intent.operationType,
    response: canonicalJsonV1(intent.responsePayload),
    assertIntentCurrent: row => {
      actorHandle.assertCurrent?.('pos');
      if (!row) throw new Error(LEASE_LOST);
      assertFinancialIntentRecoveryAuthority(row, actorHandle, {
        allowLegacyNullDevice: projectionStatusNeedsWork(row)
      });
      const sameEvidence = row.id === intent.id
        && row.status === COMPLETED
        && [FINANCIAL_PROJECTION_STATUS.PENDING, FINANCIAL_PROJECTION_STATUS.FAILED].includes(row.projectionStatus)
        && row.requestHash === intent.requestHash
        && row.idempotencyKey === intent.idempotencyKey
        && row.operationType === intent.operationType
        && canonicalJsonV1(row.requestPayload) === canonicalJsonV1(intent.requestPayload)
        && canonicalJsonV1(row.canonicalRequest) === canonicalJsonV1(intent.canonicalRequest)
        && canonicalJsonV1(row.responsePayload) === proof.response;
      if (!sameEvidence || row.recoveryLeaseId !== recoveryLeaseId) {
        const error = new Error(row.recoveryLeaseId && row.recoveryLeaseId !== recoveryLeaseId
          ? LEASE_HELD : LEASE_LOST);
        error.code = error.message;
        throw error;
      }
      if (classifyCheckoutLease(row) !== 'ACTIVE') {
        const code = classifyCheckoutLease(row) === 'EXPIRED' ? LEASE_EXPIRED : LEASE_LOST;
        const error = new Error(code);
        error.code = error.message;
        throw error;
      }
      actorHandle.assertCurrent?.('pos');
      return true;
    }
  };
  return proof;
};

/**
 * Shared durable ownership boundary for every completed financial response
 * that still needs local projection. Synchronous checkout and background
 * repair both enter here; the lease remains held through the handler and the
 * fenced lifecycle write.
 */
export const runFinancialProjectionUnderLease = async ({
  intentId,
  actorHandle = null,
  recoveryLeaseId = null,
  project,
  leaseMs,
  currentTime,
  strictCheckoutLease = false
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent?.();
  let intent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!intent) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(intent, handle, {
    allowLegacyNullDevice: projectionStatusNeedsWork(intent)
  });
  if (intent.status !== COMPLETED) {
    throw new Error('FINANCIAL_PROJECTION_REQUIRES_COMPLETED');
  }
  if (!projectionStatusNeedsWork(intent)) {
    return { intentId, outcome: 'projection_not_required' };
  }
  if (typeof project !== 'function') {
    return { intentId, outcome: 'projection_deferred' };
  }

  let claim = null;
  let ownedLeaseId = recoveryLeaseId;
  if (ownedLeaseId) {
    await assertSuppliedProjectionLease({
      intentId,
      actorHandle: handle,
      recoveryLeaseId: ownedLeaseId,
      currentTime
    });
  } else {
    claim = await claimFinancialIntentRecovery({
      intentId,
      actorHandle: handle,
      leaseMs,
      currentTime,
      strictCheckoutLease
    });
    ownedLeaseId = claim.recoveryLeaseId;
  }

  try {
    intent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
    if (!intent) throw new Error(INTENT_NOT_FOUND);
    assertFinancialIntentRecoveryAuthority(intent, handle, {
      allowLegacyNullDevice: projectionStatusNeedsWork(intent)
    });
    if (intent.status !== COMPLETED) {
      throw new Error('FINANCIAL_PROJECTION_REQUIRES_COMPLETED');
    }
    if (!projectionStatusNeedsWork(intent)) {
      return { intentId, outcome: 'projection_not_required' };
    }

    // The row can be replaced after claim acquisition and before this second
    // read. Revalidate the executor's immutable lease before handing control to
    // a projector; never let the reread supply a replacement owner's identity.
    await assertSuppliedProjectionLease({
      intentId,
      actorHandle: handle,
      recoveryLeaseId: ownedLeaseId,
      currentTime: Date.now()
    });

    try {
      handle.assertCurrent?.();
      const projectionLease = isCheckoutSaleIntent(intent)
        ? createProjectionLeaseProof({ intent, actorHandle: handle, recoveryLeaseId: ownedLeaseId })
        : null;
      const result = await runCheckoutProjectionWithAdmission({
        intent,
        actorHandle: handle,
        projectionLease,
        project: projectionArgs => {
          const admittedProjectionLease = projectionArgs?.projectionLease || null;
          return project({
            intent,
            actorHandle: handle,
            recoveryLeaseId: ownedLeaseId,
            ...(admittedProjectionLease ? { projectionLease: admittedProjectionLease } : {})
          });
        }
      });
      handle.assertCurrent?.();
      await updateFinancialIntentForRecovery(intentId, {
        projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
        projectionErrorCode: null,
        lastRecoveryCode: 'FINANCIAL_RECOVERY_PROJECTION_APPLIED'
      }, handle, {
        recoveryLeaseId: ownedLeaseId,
        currentTime: Date.now(),
        expectedIntent: intent,
        expectedStatus: COMPLETED
      });
      return { intentId, outcome: 'projection_applied', result };
    } catch (error) {
      // A lease loss/expiry is a hard fence: the stale owner must not turn
      // another owner's projection into FAILED or otherwise write the row.
      if (isRecoveryLeaseFailure(error)) throw error;
      if (String(error?.code || '') === 'CHECKOUT_RECOVERY_DEFERRED'
          || String(error?.code || '').startsWith(CHECKOUT_PROJECTION_DEFERRED_PREFIX)) {
        return { intentId, outcome: 'projection_deferred', reason: error.code };
      }
      // A changed actor/session/tenant is an admission failure, not a failed
      // financial projection. Keep COMPLETED receipts pending for the current
      // authority to reconcile; a resumed projector is idempotent.
      if (String(error?.code || '').startsWith('ACTOR_')) {
        return { intentId, outcome: 'projection_deferred', reason: 'FINANCIAL_PROJECTION_AUTHORITY_CHANGED' };
      }
      await updateFinancialIntentForRecovery(intentId, {
        projectionStatus: FINANCIAL_PROJECTION_STATUS.FAILED,
        projectionErrorCode: error?.code || 'FINANCIAL_RECOVERY_LOCAL_PROJECTION_FAILED',
        lastRecoveryCode: error?.code || 'FINANCIAL_RECOVERY_LOCAL_PROJECTION_FAILED'
      }, handle, {
        recoveryLeaseId: ownedLeaseId,
        currentTime: Date.now(),
        expectedIntent: intent,
        expectedStatus: COMPLETED
      });
      return { intentId, outcome: 'projection_failed', error };
    }
  } finally {
    if (claim) {
      try {
        await releaseFinancialIntentRecoveryClaim({
          intentId,
          leaseId: claim.recoveryLeaseId,
          actorHandle: handle
        });
      } catch {
        // A stale owner cannot clear a newer lease.
      }
    }
  }
};

const updateProjectionStatusUnderLease = async ({
  intentId,
  actorHandle,
  recoveryLeaseId = null,
  changes
}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  let claim = null;
  let ownedLeaseId = recoveryLeaseId;
  if (ownedLeaseId) {
    await assertSuppliedProjectionLease({
      intentId,
      actorHandle: handle,
      recoveryLeaseId: ownedLeaseId
    });
  } else {
    claim = await claimFinancialIntentRecovery({ intentId, actorHandle: handle });
    ownedLeaseId = claim.recoveryLeaseId;
  }
  try {
    await updateFinancialIntentForRecovery(intentId, changes, handle, {
      recoveryLeaseId: ownedLeaseId,
      expectedStatus: COMPLETED
    });
  } finally {
    if (claim) {
      try {
        await releaseFinancialIntentRecoveryClaim({
          intentId,
          leaseId: claim.recoveryLeaseId,
          actorHandle: handle
        });
      } catch {
        // A stale owner cannot clear a newer lease.
      }
    }
  }
};

const resolveStation = async ({
  auth,
  cashSessionId,
  operationType,
  targetCashStationId = null,
  timeouts = null,
  executionScope = null
}) => {
  if (operationType === 'sale.cancel') return null;
  const { data, error } = await withFinancialTimeout(
    () => supabaseClient.rpc('pos_get_cash_station_state', auth),
    {
      timeoutMs: getFinancialTimeoutMs(timeouts, 'STATION_RESOLUTION_MS'),
      code: 'CASH_STATION_RESOLUTION_TIMEOUT',
      message: 'No se pudo resolver la estación financiera a tiempo.',
      phase: 'station_resolution',
      executionScope
    }
  );
  if (error) throw error;
  const payload = parseRpcPayload(data);
  const stationId = payload?.cash_station?.id || payload?.cashStation?.id || null;
  if (!stationId) throw new Error('CASH_STATION_UNRESOLVED');
  if (operationType === 'cash.admin_close') {
    const targetStationId = String(targetCashStationId || '').trim();
    if (!targetStationId) throw new Error('CASH_SESSION_STATION_UNRESOLVED');
    // An administrative close keeps the authenticated Admin station as origin
    // context, but hashes the target session's station. The server re-resolves
    // that session and remains authoritative for the final write.
    return targetStationId;
  }
  if (cashSessionId) {
    const open = payload?.station_open_cash_session || payload?.stationOpenCashSession || null;
    if (!open?.id || String(open.id) !== String(cashSessionId)) throw new Error('CASH_SESSION_STATION_MISMATCH');
  }
  return stationId;
};

const receiptForCurrentOrigin = async ({ intent, licenseKey, handle, timeouts = null, executionScope = null }) => withFinancialTimeout(
  async () => {
  handle.assertCurrent();
  const auth = await buildAuth(licenseKey);
  handle.assertCurrent();
  const response = await callCloudSyncRpc({
    client: supabaseClient,
    rpcName: 'pos_get_financial_operation_receipt_v2',
    authArgs: auth,
    params: { p_idempotency_key: intent.idempotencyKey, p_request_hash: intent.requestHash },
    family: 'financial_operations',
    expectedIdempotencyKey: intent.idempotencyKey,
    expectedRequestHash: intent.requestHash,
    actorHandle: handle
  });
  return response;
  },
  {
    timeoutMs: getFinancialTimeoutMs(timeouts, 'RECEIPT_MS'),
    code: 'FINANCIAL_RECEIPT_TIMEOUT',
    message: 'No se pudo verificar el recibo financiero a tiempo.',
    phase: 'receipt',
    executionScope
  }
);

export const getFinancialIntentReceiptForRecovery = async ({ intent, licenseKey, actorHandle = null, timeouts = null, executionScope = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  assertFinancialIntentRecoveryAuthority(intent, handle);
  const row = await db.table(STORES.FINANCIAL_INTENTS).get(intent.id);
  if (!row) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(row, handle);
  if (!matchesIdentity(row, intent)) throw new Error('FINANCIAL_RECOVERY_IDENTITY_CHANGED');
  return receiptForCurrentOrigin({ intent: row, licenseKey, handle, timeouts, executionScope });
};

// Explicit inspection, including BLOCKED and retained terminal checkout rows.
// No recovery lease, state transition, projection, retry or financial writer
// is invoked. The caller must separately resolve any returned evidence.
export const inspectCheckoutFinancialReceipt = async ({ intentId, licenseKey, actorHandle = null, timeouts = null, executionScope = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent('pos');
  const row = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!row) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(row, handle);
  if (!isCheckoutSaleIntent(row)) throw new Error('FINANCIAL_CHECKOUT_INSPECTION_UNSUPPORTED');
  const receipt = await getFinancialIntentReceiptForRecovery({ intent: row, licenseKey, actorHandle: handle, timeouts, executionScope });
  handle.assertCurrent('pos');
  return { intentId: row.id, idempotencyKey: row.idempotencyKey, requestHash: row.requestHash, receipt };
};

const initialIntent = ({ operationType, request, idempotencyKey, requestHash, canonicalRequest, handle, cashSessionId, cashStationId, projectionStatus }) => ({
  id: secureKey(), ledgerVersion: 1, operationType, idempotencyKey, requestHash, requestContractVersion: 1,
  requestPayload: request, canonicalRequest,
  originActorKey: handle.actorKey, originActorType: handle.actorType, originActorId: handle.actorId,
  originActorSessionId: handle.sessionId, originActorGeneration: handle.generation,
  originTenantOpaqueId: handle.tenant.opaqueId, originTenantDatabaseName: handle.tenant.databaseName,
  originTenantGeneration: handle.tenant.generation, originDeviceRef: normalizeDeviceRef(handle.deviceRef),
  cashSessionId: cashSessionId || null, cashStationId: cashStationId || null,
  status: PREPARED, dispatchAttemptCount: 0, firstDispatchAt: null, lastDispatchAt: null,
  lastReceiptStatus: null, lastProtocolCode: null, responsePayload: null,
  projectionStatus, projectionErrorCode: null, createdAt: now(), updatedAt: now(), completedAt: null,
  ...(operationType === 'layaway.payment' ? { layawayPaymentAcknowledgedAt: null } : {})
});

const needsLayawayPaymentReview = (row) => {
  if (row.status === BLOCKED) return false;
  if (row.status !== COMPLETED) return true;
  return row.layawayPaymentAcknowledgedAt === null || projectionStatusNeedsWork(row);
};

const isLayawayPaymentUncertain = (error) => {
  const evidence = extractDispatchErrorEvidence(error);
  if (protocolCode(evidence) === 'IDEMPOTENCY_CONFLICT') return false;
  return evidence.texts.some((value) => /IDEMPOTENCY_PROCESSING|LAYAWAY_PAYMENT_ALREADY_EXISTS/i.test(value))
    || hasTransportEvidence(evidence)
    || (!evidence.deterministicServerResponse && !evidence.codes.some(isDeterministicDatabaseCode));
};

const layawayPaymentIntents = (table) => table.where('operationType').equals('layaway.payment')
  .filter(needsLayawayPaymentReview);

export const listLayawayPaymentIntents = async ({ actorHandle, customerId, layawayIds }) => {
  actorHandle.assertCurrent();
  const rows = await layawayPaymentIntents(db.table(STORES.FINANCIAL_INTENTS)).filter((row) => (
    row.originTenantOpaqueId === actorHandle.tenant.opaqueId
    && row.originTenantDatabaseName === actorHandle.tenant.databaseName
    && ((customerId && row.requestPayload.payment?.customerId === customerId)
      || layawayIds.includes(row.requestPayload.layaway_id))
  )).toArray();
  actorHandle.assertCurrent();
  return rows.map((row) => {
    try {
      assertFinancialIntentRecoveryAuthority(row, actorHandle);
      return row;
    } catch (error) {
      actorHandle.assertCurrent();
      if (!String(error?.message).startsWith('FINANCIAL_RECOVERY_')) throw error;
      return { requestPayload: { layaway_id: row.requestPayload.layaway_id } };
    }
  });
};

export const acknowledgeLayawayPayment = async ({ intentId, actorHandle }) => {
  const table = db.table(STORES.FINANCIAL_INTENTS);
  return db.transaction('rw', table, async () => {
    const row = await table.get(intentId);
    assertFinancialIntentRecoveryAuthority(row, actorHandle);
    if (row.operationType !== 'layaway.payment' || row.status !== COMPLETED) {
      throw new Error('FINANCIAL_LAYAWAY_PAYMENT_NOT_CONFIRMED');
    }
    if (projectionStatusNeedsWork(row)) return false;
    await table.update(intentId, { layawayPaymentAcknowledgedAt: now() });
    return true;
  });
};

const prepareFinancialIntent = async ({
  operationType,
  request,
  licenseKey,
  idempotencyKey = null,
  cashSessionId = null,
  targetCashStationId = null,
  actorHandle = null,
  projectionRequired = true,
  timeouts = null,
  executionScope = null
}) => {
  assertSupabase();
  const immutableRequest = JSON.parse(JSON.stringify(request));
  assertNoSecretPayload(immutableRequest);
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent(CLOUD_CHECKOUT_SALE_TYPES.has(operationType) ? 'pos' : null);
  if (!normalizeDeviceRef(handle.deviceRef)) throw new Error('FINANCIAL_ORIGIN_DEVICE_REQUIRED');
  const auth = await buildAuth(licenseKey);
  handle.assertCurrent(CLOUD_CHECKOUT_SALE_TYPES.has(operationType) ? 'pos' : null);
  const stationId = await resolveStation({
    auth,
    cashSessionId,
    operationType,
    targetCashStationId,
    timeouts,
    executionScope
  });
  handle.assertCurrent(CLOUD_CHECKOUT_SALE_TYPES.has(operationType) ? 'pos' : null);
  const { canonicalRequest, requestHash } = await financialRequestHashV1({ operationType, request: immutableRequest, actorKey: handle.actorKey, cashSessionId, cashStationId: stationId });
  const intent = initialIntent({ operationType, request: immutableRequest, idempotencyKey: idempotencyKey || secureKey(), requestHash, canonicalRequest, handle, cashSessionId, cashStationId: stationId, projectionStatus: projectionRequired ? FINANCIAL_PROJECTION_STATUS.PENDING : FINANCIAL_PROJECTION_STATUS.NOT_REQUIRED });
  handle.assertCurrent(CLOUD_CHECKOUT_SALE_TYPES.has(operationType) ? 'pos' : null);
  return { intent, handle };
};

const persistPreparedFinancialIntent = async (intent, checkoutBinding = null, actorHandle = null, bind = bindCheckoutFinancialIntent) => {
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const sales = checkoutBinding ? db.table(STORES.SALES) : null;
  const logs = sales && bind === bindCheckoutFinancialIntent ? db.table(STORES.TRANSACTION_LOG) : null;
  try {
    await db.transaction('rw', ...[table, sales, logs].filter(Boolean), async () => {
      if (logs) {
        actorHandle.assertCurrent('pos');
        const order = await sales.get(checkoutBinding.orderId);
        const prior = checkoutBinding.predecessor;
        const current = prior && await table.get(prior.id);
        if ((prior && (!current || !matchesIdentity(current, prior)))
            || !ownsDurableCheckout(order, checkoutBinding.attemptId, actorHandle)
            || await checkoutReleaseConflict({ sales, intents: table, logs, order,
              successor: intent, predecessor: checkoutBinding.predecessor })) {
          throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
        }
      }
      if (checkoutBinding) await bind({ sales, intent, binding: checkoutBinding, actorHandle });
      if (intent.operationType === 'layaway.payment') {
        const unresolved = await layawayPaymentIntents(table).filter((row) => (
          row.requestPayload.layaway_id === intent.requestPayload.layaway_id
        )).first();
        if (unresolved) throw new Error('FINANCIAL_LAYAWAY_PAYMENT_REVIEW_REQUIRED');
      }
      await table.add(intent);
      if (logs) actorHandle.assertCurrent('pos');
    });
  } catch (error) {
    if (error?.name === 'ConstraintError') throw financialIntentOwnershipError();
    throw error;
  }
};

export const createFinancialIntent = async (options) => {
  const { intent } = await withFinancialTimeout(
    () => prepareFinancialIntent(options),
    {
      timeoutMs: getFinancialTimeoutMs(options?.timeouts, 'PREFLIGHT_MS'),
      code: 'FINANCIAL_PREFLIGHT_TIMEOUT',
      message: 'La verificación financiera previa tardó demasiado; la operación no fue enviada.',
      phase: 'preflight',
      executionScope: options?.executionScope
    }
  );
  await persistPreparedFinancialIntent(intent);
  return Object.freeze(intent);
};

const CASH_IDENTITY_ADOPTION_OPERATION_TYPE = 'cash.identity_adopt';

const isCashIdentityAdoptionBlocking = (intent) => (
  intent?.operationType === CASH_IDENTITY_ADOPTION_OPERATION_TYPE
  && intent.status !== ABORTED
);

const cashIdentityAdoptionOriginMatches = (intent, handle, cashStationId) => (
  intent?.originActorKey === handle?.actorKey
  && intent?.originActorType === handle?.actorType
  && intent?.originActorId === handle?.actorId
  && intent?.originTenantOpaqueId === handle?.tenant?.opaqueId
  && intent?.originTenantDatabaseName === handle?.tenant?.databaseName
  && normalizeDeviceRef(intent?.originDeviceRef) !== null
  && normalizeDeviceRef(intent?.originDeviceRef) === normalizeDeviceRef(handle?.deviceRef)
  && sameNullableIdentity(intent?.cashStationId, cashStationId)
);

/**
 * Reserve the existing durable financial-intent row for one legacy cash
 * adoption. The transaction makes two clicks converge on the same intent and
 * keeps the exact idempotency key, request version, and origin for reload
 * recovery. A matching session owned by another authority is returned only as
 * a generic block; its receipt and idempotency key are never exposed.
 */
export const reserveCashIdentityAdoptionIntent = async ({
  cashSessionId,
  expectedVersion = null,
  cashStationId,
  actorHandle = null
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture('cash_register');
  handle.assertCurrent('cash_register');
  const normalizedCashSessionId = String(cashSessionId ?? '').trim() || null;
  const normalizedCashStationId = String(cashStationId ?? '').trim() || null;
  const expectedVersionNumber = Number(expectedVersion);
  const normalizedExpectedVersion = expectedVersion === null || expectedVersion === undefined
    ? null
    : (Number.isSafeInteger(expectedVersionNumber) && expectedVersionNumber >= 1
      ? String(expectedVersionNumber)
      : null);
  if (!normalizedCashSessionId || !normalizedCashStationId
    || (expectedVersion !== null && expectedVersion !== undefined && !normalizedExpectedVersion)) {
    throw new Error('CASH_LEGACY_ADOPTION_REQUEST_INVALID');
  }
  if (!normalizeDeviceRef(handle.deviceRef)) throw new Error('FINANCIAL_ORIGIN_DEVICE_REQUIRED');
  if (!handle.tenant?.opaqueId || !handle.tenant?.databaseName) throw new Error('FINANCIAL_ORIGIN_TENANT_REQUIRED');

  const table = db.table(STORES.FINANCIAL_INTENTS);
  const request = normalizedExpectedVersion === null
    ? null
    : { cash_session_id: normalizedCashSessionId, expected_version: normalizedExpectedVersion };
  let candidate = null;
  if (request) {
    assertNoSecretPayload(request);
    const { canonicalRequest, requestHash } = await financialRequestHashV1({
      operationType: CASH_IDENTITY_ADOPTION_OPERATION_TYPE,
      request,
      actorKey: handle.actorKey,
      cashSessionId: normalizedCashSessionId,
      cashStationId: normalizedCashStationId
    });
    candidate = initialIntent({
      operationType: CASH_IDENTITY_ADOPTION_OPERATION_TYPE,
      request,
      idempotencyKey: secureKey(),
      requestHash,
      canonicalRequest,
      handle,
      cashSessionId: normalizedCashSessionId,
      cashStationId: normalizedCashStationId,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING
    });
  }

  let reservation = null;
  await db.transaction('rw', table, async () => {
    handle.assertCurrent('cash_register');
    const rows = await table.where('operationType').equals(CASH_IDENTITY_ADOPTION_OPERATION_TYPE).toArray();
    const scopedRows = rows.filter((row) => (
      row.cashSessionId === normalizedCashSessionId
      && row.originTenantOpaqueId === handle.tenant.opaqueId
      && row.originTenantDatabaseName === handle.tenant.databaseName
      && isCashIdentityAdoptionBlocking(row)
    )).sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));

    if (scopedRows.length > 1) {
      reservation = { blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_AMBIGUOUS' };
      return;
    }
    if (scopedRows.length === 1) {
      const existing = scopedRows[0];
      if (!cashIdentityAdoptionOriginMatches(existing, handle, normalizedCashStationId)) {
        reservation = { blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_AUTHORITY_MISMATCH' };
        return;
      }
      reservation = { intent: existing, reused: true };
      return;
    }
    if (!candidate) {
      reservation = { blocked: true, code: 'CASH_LEGACY_ADOPTION_RECOVERY_NOT_FOUND' };
      return;
    }
    handle.assertCurrent('cash_register');
    await table.add(candidate);
    reservation = { intent: candidate, reused: false };
  });
  handle.assertCurrent('cash_register');
  return reservation;
};

/** Return only safe pending-state metadata for Caja's recovery affordance. */
export const listCashIdentityAdoptionRecoveries = async ({
  cashStationId = null,
  actorHandle = null
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture('cash_register');
  handle.assertCurrent('cash_register');
  if (!handle.tenant?.opaqueId || !handle.tenant?.databaseName) return [];
  const rows = await db.table(STORES.FINANCIAL_INTENTS)
    .where('operationType').equals(CASH_IDENTITY_ADOPTION_OPERATION_TYPE).toArray();
  handle.assertCurrent('cash_register');
  const scopedRows = rows.filter((row) => (
    row.originTenantOpaqueId === handle.tenant.opaqueId
    && row.originTenantDatabaseName === handle.tenant.databaseName
    && isCashIdentityAdoptionBlocking(row)
    && !(row.status === COMPLETED
      && [FINANCIAL_PROJECTION_STATUS.APPLIED, FINANCIAL_PROJECTION_STATUS.NOT_REQUIRED].includes(row.projectionStatus))
  ));
  const counts = new Map();
  scopedRows.forEach((row) => counts.set(row.cashSessionId, (counts.get(row.cashSessionId) || 0) + 1));
  return scopedRows.map((row) => {
    const canRecover = counts.get(row.cashSessionId) === 1
      && cashIdentityAdoptionOriginMatches(row, handle, cashStationId);
    return {
      cashSessionId: row.cashSessionId,
      canRecover,
      projectionPending: canRecover && row.status === COMPLETED
    };
  });
};

const CUSTOMER_PAYMENT_OPERATION_TYPE = 'customer.payment';
const CUSTOMER_PAYMENT_UNRESOLVED_STATUSES = Object.freeze([
  PREPARED,
  DISPATCHING,
  PENDING_RECEIPT,
  CONFLICT
]);

const isCustomerPaymentFor = (row, customerId, handle) => (
  row.operationType === CUSTOMER_PAYMENT_OPERATION_TYPE
  && row.requestPayload?.customer_id === customerId
  && row.originTenantOpaqueId === handle.tenant.opaqueId
  && row.originTenantDatabaseName === handle.tenant.databaseName
  && CUSTOMER_PAYMENT_UNRESOLVED_STATUSES.includes(row.status)
);

const exactCustomerPaymentRequest = (left, right) => (
  left?.requestHash === right?.requestHash
  && canonicalJsonV1(left?.canonicalRequest) === canonicalJsonV1(right?.canonicalRequest)
  && canonicalJsonV1(left?.requestPayload) === canonicalJsonV1(right?.requestPayload)
  && left?.cashSessionId === right?.cashSessionId
  && left?.cashStationId === right?.cashStationId
);

const customerPaymentRequestMatches = (intent, request) => {
  try {
    return canonicalJsonV1(intent.requestPayload) === canonicalJsonV1(request)
      && canonicalJsonV1(intent.canonicalRequest)
        === canonicalJsonV1(canonicalFinancialRequestV1(CUSTOMER_PAYMENT_OPERATION_TYPE, request));
  } catch {
    return false;
  }
};

/** Reuses tenant-scoped financial intent storage for the customer-credit RPC. */
export const createOrGetCustomerPaymentIntent = async ({
  request,
  licenseKey,
  cashSessionId = null,
  actorHandle = null,
  timeouts = null,
  executionScope = null
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture('customers');
  handle.assertCurrent('customer_payments');
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const currentPending = (await table.where('operationType').equals(CUSTOMER_PAYMENT_OPERATION_TYPE).toArray())
    .filter((row) => isCustomerPaymentFor(row, request.customer_id, handle))
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))[0];
  if (currentPending) {
    try {
      assertFinancialIntentRecoveryAuthority(currentPending, handle);
    } catch {
      const error = new Error('CUSTOMER_PAYMENT_RECOVERY_OWNER_REQUIRED');
      error.code = error.message;
      throw error;
    }
    return Object.freeze({
      intent: currentPending,
      reused: true,
      requestMatches: customerPaymentRequestMatches(currentPending, request)
    });
  }
  const { intent } = await withFinancialTimeout(
    () => prepareFinancialIntent({
      operationType: CUSTOMER_PAYMENT_OPERATION_TYPE,
      request,
      licenseKey,
      cashSessionId,
      actorHandle: handle,
      projectionRequired: false,
      timeouts,
      executionScope
    }),
    {
      timeoutMs: getFinancialTimeoutMs(timeouts, 'PREFLIGHT_MS'),
      code: 'FINANCIAL_PREFLIGHT_TIMEOUT',
      message: 'La verificación previa del abono tardó demasiado; la operación no fue enviada.',
      phase: 'preflight',
      executionScope
    }
  );
  handle.assertCurrent('customer_payments');

  const result = await db.transaction('rw', table, async () => {
    handle.assertCurrent('customer_payments');
    const pending = (await table.where('operationType').equals(CUSTOMER_PAYMENT_OPERATION_TYPE).toArray())
      .filter((row) => isCustomerPaymentFor(row, request.customer_id, handle))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    const existing = pending[0];
    if (existing) {
      try {
        assertFinancialIntentRecoveryAuthority(existing, handle);
      } catch {
        const error = new Error('CUSTOMER_PAYMENT_RECOVERY_OWNER_REQUIRED');
        error.code = error.message;
        throw error;
      }
      return {
        intent: existing,
        reused: true,
        requestMatches: exactCustomerPaymentRequest(existing, intent)
      };
    }
    await table.add(intent);
    return { intent, reused: false, requestMatches: true };
  });
  handle.assertCurrent('customer_payments');
  return Object.freeze(result);
};

export const getFinancialIntentByIdempotencyKey = async ({ idempotencyKey, actorHandle = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  if (!idempotencyKey) return null;
  const intent = await db.table(STORES.FINANCIAL_INTENTS)
    .where('idempotencyKey')
    .equals(idempotencyKey)
    .first();
  handle.assertCurrent();
  return intent || null;
};

export const getPendingCustomerPaymentIntent = async ({ customerId, request = null, actorHandle = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture('customers');
  handle.assertCurrent('customer_payments');
  const rows = await db.table(STORES.FINANCIAL_INTENTS)
    .where('operationType').equals(CUSTOMER_PAYMENT_OPERATION_TYPE).toArray();
  handle.assertCurrent('customer_payments');
  const intent = rows
    .filter((row) => isCustomerPaymentFor(row, customerId, handle))
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))[0];
  if (!intent) return null;
  try {
    assertFinancialIntentRecoveryAuthority(intent, handle);
  } catch {
    return { blocked: true, canRecover: false };
  }
  return {
    intentId: intent.id,
    status: intent.status,
    amount: intent.requestPayload.amount,
    paymentMethod: intent.requestPayload.payment_method,
    cashSessionId: intent.cashSessionId,
    canRecover: intent.status !== CONFLICT,
    code: intent.lastProtocolCode || null,
    ...(request ? { requestMatches: customerPaymentRequestMatches(intent, request) } : {})
  };
};

/** Replay the immutable customer-payment payload through its original RPC. */
export const executeCustomerPaymentIntent = async ({
  intentId,
  licenseKey,
  actorHandle = null,
  leaseMs,
  timeouts = null,
  executionScope = null
} = {}) => {
  const handle = actorHandle || actorRuntimeController.capture('customers');
  handle.assertCurrent('customer_payments');
  let intent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!intent) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(intent, handle);
  if (intent.operationType !== CUSTOMER_PAYMENT_OPERATION_TYPE) {
    throw new Error('CUSTOMER_PAYMENT_INTENT_TYPE_INVALID');
  }
  if (intent.status === COMPLETED) {
    return { intentId, response: intent.responsePayload, alreadyCompleted: true };
  }
  if (intent.status === CONFLICT) {
    throw Object.assign(new Error('CUSTOMER_PAYMENT_RECOVERY_REVIEW_REQUIRED'), {
      code: 'CUSTOMER_PAYMENT_RECOVERY_REVIEW_REQUIRED',
      financialStatus: CONFLICT,
      financialIntentId: intentId
    });
  }
  if (![
    PREPARED,
    DISPATCHING,
    PENDING_RECEIPT
  ].includes(intent.status)) {
    throw new Error('CUSTOMER_PAYMENT_INTENT_STATE_INVALID');
  }
  const { canonicalRequest, requestHash } = await financialRequestHashV1({
    operationType: intent.operationType,
    request: intent.requestPayload,
    actorKey: intent.originActorKey,
    cashSessionId: intent.cashSessionId,
    cashStationId: intent.cashStationId
  });
  if (requestHash !== intent.requestHash
    || canonicalJsonV1(canonicalRequest) !== canonicalJsonV1(intent.canonicalRequest)) {
    throw new Error(REQUEST_HASH_INVALID);
  }
  handle.assertCurrent('customer_payments');

  const claim = await claimFinancialIntentRecovery({ intentId, actorHandle: handle, leaseMs });
  try {
    intent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
    assertFinancialIntentRecoveryAuthority(intent, handle);
    if (intent.status === COMPLETED) {
      return { intentId, response: intent.responsePayload, alreadyCompleted: true };
    }
    if (![
      PREPARED,
      DISPATCHING,
      PENDING_RECEIPT
    ].includes(intent.status)) {
      throw new Error('CUSTOMER_PAYMENT_INTENT_STATE_INVALID');
    }
    return await executeDurableFinancialIntentForRecovery({
      intentId,
      licenseKey,
      actorHandle: handle,
      expectedStatus: intent.status,
      recoveryLeaseId: claim.recoveryLeaseId,
      lastRecoveryCode: intent.status === PREPARED
        ? 'CUSTOMER_PAYMENT_FIRST_DISPATCH'
        : 'CUSTOMER_PAYMENT_SAME_KEY_RECOVERY',
      resolveAmbiguousReceipt: false,
      timeouts,
      executionScope
    });
  } finally {
    try {
      await releaseFinancialIntentRecoveryClaim({
        intentId,
        leaseId: claim.recoveryLeaseId,
        actorHandle: handle
      });
    } catch {
      // A stale actor or expired lease cannot clear a newer owner.
    }
  }
};

export const isExplicitSaleFinancialRetry = (operationType) => EXPLICIT_SALE_RETRY_OPERATION_TYPES.has(operationType);

/*
 * The low-level allocator remains strict. Only the higher-level explicit sale
 * retry path below is allowed to look up an existing owner after this write.
 */
const executeNewFinancialIntentInternal = async (options, cloudCheckout = false) => {
  const prepared = await withFinancialTimeout(
    () => prepareFinancialIntent(options),
    {
      timeoutMs: getFinancialTimeoutMs(options?.timeouts, 'PREFLIGHT_MS'),
      code: 'FINANCIAL_PREFLIGHT_TIMEOUT',
      message: 'La verificación financiera previa tardó demasiado; la operación no fue enviada.',
      phase: 'preflight',
      executionScope: options?.executionScope
    }
  );
  const initialLease = createRecoveryLease({ leaseMs: options?.leaseMs });
  const leasedIntent = {
    ...prepared.intent,
    recoveryLeaseId: initialLease.leaseId,
    recoveryLeaseUntil: initialLease.leaseUntil,
    recoveryAttemptCount: 1,
    lastRecoveryAt: new Date(initialLease.currentTime).toISOString(),
    lastRecoveryCode: 'FINANCIAL_RECOVERY_INITIAL_CLAIM'
  };

  try {
    // The initial owner is written together with the intent. A duplicate
    // allocator can therefore observe an active lease immediately after the
    // unique-K winner exists; it cannot race the first dispatch.
    if (cloudCheckout && (!options.checkoutBinding?.orderId || !options.checkoutBinding?.attemptId)) {
      throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
    }
    await persistPreparedFinancialIntent(leasedIntent, options.checkoutBinding, prepared.handle,
      cloudCheckout ? bindCloudEcommerceFinancialIntent : bindCheckoutFinancialIntent);
  } catch (error) {
    if (
      options?.checkoutBinding
      || !error?.isFinancialIntentOwnershipError
      || !options?.idempotencyKey
      || !isExplicitSaleFinancialRetry(prepared.intent.operationType)
    ) throw error;

    const existingIntent = await getFinancialIntentByIdempotencyKey({
      idempotencyKey: prepared.intent.idempotencyKey,
      actorHandle: prepared.handle
    });
    if (!existingIntent) throw error;

    const retry = await retryExistingFinancialIntentExplicitly({
      intentId: existingIntent.id,
      candidateIntent: prepared.intent,
      licenseKey: options.licenseKey,
      actorHandle: prepared.handle,
      project: options?.project,
      leaseMs: options.leaseMs,
      executionScope: options?.executionScope
    });
    return {
      intent: retry.intent,
      intentId: retry.intentId,
      response: retry.response,
      projection: retry.projection
    };
  }

  try {
    const cloudAuthority = cloudCheckout ? await bindRemoteCloudEcommerceAuthority({
      intentId: prepared.intent.id, orderId: options.checkoutBinding.orderId,
      leaseId: initialLease.leaseId, handle: prepared.handle, licenseKey: options.licenseKey,
      timeouts: options.timeouts, executionScope: options.executionScope
    }) : null;
    return {
      intent: prepared.intent,
      ...(await executeDurableFinancialIntentForRecovery({
        intentId: prepared.intent.id,
        licenseKey: options.licenseKey,
        actorHandle: prepared.handle,
        expectedStatus: PREPARED,
        recoveryLeaseId: initialLease.leaseId,
        lastRecoveryCode: 'FINANCIAL_RECOVERY_INITIAL_DISPATCH',
        initialAllocation: true,
        checkoutBinding: options.checkoutBinding,
        cloudAuthority,
        resolveAmbiguousReceipt: true,
        project: options?.project,
        beforeFinancialDispatch: options?.beforeFinancialDispatch,
        timeouts: options?.timeouts,
        executionScope: options?.executionScope
      }))
    };
  } finally {
    try {
      await releaseFinancialIntentRecoveryClaim({
        intentId: prepared.intent.id,
        leaseId: initialLease.leaseId,
        actorHandle: prepared.handle
      });
    } catch {
      // A stale actor or expired lease cannot clear a newer owner.
    }
  }
};

// No caller-controlled flag on the generic allocator can enable this path.
export const executeNewFinancialIntent = options => executeNewFinancialIntentInternal(options);
export const executeNewCloudEcommerceFinancialIntent = options => executeNewFinancialIntentInternal(options, true);

// Bind only the already-persisted payload and lease. If the response is lost,
// leave PREPARED and its original K/H in place; never send a sale from here.
const bindRemoteCloudEcommerceAuthority = async ({ intentId, orderId, leaseId, handle, licenseKey, timeouts, executionScope }) => {
  const sales = db.table(STORES.SALES), intents = db.table(STORES.FINANCIAL_INTENTS);
  const readOwned = async () => {
    handle.assertCurrent('pos');
    const order = await sales.get(orderId), intent = await intents.get(intentId);
    handle.assertCurrent('pos');
    if (!matchesCloudEcommerceIntent(order, intent, handle)
      || order.checkoutFinancialIntentId !== intentId
      || order.checkoutFinancialIdempotencyKey !== intent.idempotencyKey
      || intent.recoveryLeaseId !== leaseId || leaseExpired(intent, effectiveCurrentTime())
      || intent.status !== PREPARED || Number(intent.dispatchAttemptCount || 0) !== 0) {
      throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
    }
    return { order, intent };
  };
  const { order, intent } = await db.transaction('r', sales, intents, readOwned);
  const auth = await buildAuth(licenseKey);
  handle.assertCurrent('pos');
  const result = await withFinancialTimeout(async () => {
    handle.assertCurrent('pos');
    const { data, error } = await supabaseClient.rpc('ecommerce_acquire_pos_cloud_authority_v1', {
      ...auth, p_order_id: order.ecommerceOrderId,
      p_financial_key: intent.idempotencyKey, p_request_hash: intent.requestHash,
      p_request: intent.requestPayload, p_operation_type: intent.operationType
    });
    if (error) throw error;
    return typeof data === 'string' ? JSON.parse(data) : data;
  }, { timeoutMs: getFinancialTimeoutMs(timeouts, 'PREFLIGHT_MS'), code: 'ECOMMERCE_CLOUD_BINDING_PENDING',
    message: 'La vinculación financiera está pendiente; no se inició otro cobro.', phase: 'preflight', executionScope });
  handle.assertCurrent('pos');
  if (result?.success !== true || result.generation !== order.ecommerceCloudAuthorityGeneration
    || result.attemptId !== order.ecommerceConversionAttemptId || result.claimToken !== order.ecommerceClaimToken
    || result.financialKey !== intent.idempotencyKey) throw Object.assign(new Error('ECOMMERCE_CLOUD_BINDING_PENDING'), {
      code: 'ECOMMERCE_CLOUD_BINDING_PENDING'
    });
  await db.transaction('rw', sales, intents, async () => {
    const current = await readOwned();
    if (current.order.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
      || current.intent.requestHash !== intent.requestHash) throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
    await sales.update(orderId, { ecommerceCloudAuthorityState: 'cloud_active',
      ecommerceCloudBoundRequestHash: intent.requestHash });
    handle.assertCurrent('pos');
  });
  return { orderId, remoteOrderId: order.ecommerceOrderId, generation: order.ecommerceCloudAuthorityGeneration };
};

// A lost binding response leaves the immutable intent PREPARED. An explicit
// recovery may replay that same K/H binding under its recovery lease; it does
// not create a new intent or dispatch the sale.
export const bindPreparedCloudEcommerceFinancialIntent = async ({
  intentId, orderId, licenseKey, actorHandle = null, leaseMs, timeouts = null, executionScope = null
} = {}) => {
  if (!intentId || !orderId) throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
  const handle = actorHandle || actorRuntimeController.capture('pos');
  handle.assertCurrent('pos');
  const claim = await claimFinancialIntentRecovery({ intentId, actorHandle: handle, leaseMs });
  try {
    const intents = db.table(STORES.FINANCIAL_INTENTS);
    const sales = db.table(STORES.SALES);
    const { intent, order } = await db.transaction('r', intents, sales, async () => ({
      intent: await intents.get(intentId),
      order: await sales.get(orderId)
    }));
    handle.assertCurrent('pos');
    if (!matchesCloudEcommerceIntent(order, intent, handle)
      || intent.status !== PREPARED
      || Number(intent.dispatchAttemptCount || 0) !== 0
      || intent.recoveryLeaseId !== claim.recoveryLeaseId
      || leaseExpired(intent, effectiveCurrentTime())
      || (order.ecommerceCloudAuthorityState !== 'cloud_preparing'
        && order.ecommerceCloudAuthorityState !== 'cloud_active')) {
      throw new Error(CHECKOUT_FINANCIAL_BINDING_STALE);
    }
    return await bindRemoteCloudEcommerceAuthority({
      intentId, orderId, leaseId: claim.recoveryLeaseId, handle, licenseKey, timeouts, executionScope
    });
  } finally {
    try {
      await releaseFinancialIntentRecoveryClaim({
        intentId, leaseId: claim.recoveryLeaseId, actorHandle: handle
      });
    } catch {
      // A lost owner or expired lease cannot clear a newer recovery claim.
    }
  }
};

export const executeFinancialIntent = async ({ intent, licenseKey, actorHandle = null, timeouts = null, executionScope = null }) => {
  if (!intent?.id || !intent?.idempotencyKey || !intent?.requestHash) throw new Error('FINANCIAL_INTENT_INVALID');
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const durableIntent = await db.table(STORES.FINANCIAL_INTENTS).get(intent.id);
  if (!durableIntent) throw new Error(INTENT_NOT_FOUND);
  if (
    durableIntent.idempotencyKey !== intent.idempotencyKey
    || durableIntent.requestHash !== intent.requestHash
    || durableIntent.operationType !== intent.operationType
    || !hasCapturedOrigin(durableIntent, handle)
  ) {
    throw new Error(OPERATION_ORIGIN_MISMATCH);
  }
  assertFinancialIntentExecutionAuthority(durableIntent, handle);

  const claim = await claimFinancialIntentRecovery({
    intentId: durableIntent.id,
    actorHandle: handle
  });
  try {
    return await executeDurableFinancialIntentForRecovery({
      intentId: durableIntent.id,
      retryCandidate: intent,
      licenseKey,
      actorHandle: handle,
      expectedStatus: PREPARED,
      recoveryLeaseId: claim.recoveryLeaseId,
      lastRecoveryCode: 'FINANCIAL_RECOVERY_FIRST_DISPATCH',
      resolveAmbiguousReceipt: true,
      timeouts,
      executionScope
    });
  } finally {
    try {
      await releaseFinancialIntentRecoveryClaim({
        intentId: durableIntent.id,
        leaseId: claim.recoveryLeaseId,
        actorHandle: handle
      });
    } catch {
      // A stale actor or expired lease cannot clear a newer owner.
    }
  }
};

const executeDurableFinancialIntentForRecovery = async ({
  intentId,
  licenseKey,
  actorHandle,
  expectedStatus,
  recoveryLeaseId = null,
  lastRecoveryCode,
  initialAllocation = false,
  retryCandidate = null,
  checkoutBinding = null,
  cloudAuthority = null,
  resolveAmbiguousReceipt = false,
  project = null,
  beforeFinancialDispatch = null,
  timeouts = null,
  executionScope = null
}) => {
  if (!recoveryLeaseId) throw new Error(LEASE_REQUIRED);
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const durableIntent = await table.get(intentId);
  if (!durableIntent) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(durableIntent, handle);
  assertFinancialIntentDeviceAuthority(durableIntent, handle);
  if (expectedStatus && durableIntent.status !== expectedStatus) {
    throw new Error(
      expectedStatus === PREPARED
        ? INCONSISTENT_PREPARED_STATE
        : BLOCKED_STATE_INVALID
    );
  }
  if (
    expectedStatus === PREPARED
    && Number(durableIntent.dispatchAttemptCount || 0) !== 0
  ) {
    throw new Error(INCONSISTENT_PREPARED_STATE);
  }
  if (
    expectedStatus === BLOCKED
    && Number(durableIntent.dispatchAttemptCount || 0) < 1
  ) {
    throw new Error(BLOCKED_STATE_INVALID);
  }
  if (durableIntent.recoveryLeaseId !== recoveryLeaseId) {
    throw new Error(LEASE_LOST);
  }

  // Only the private initial allocator may preserve the existing initial
  // checkout path. Every other checkout dispatch checks SALES under the
  // transition transaction below. This is not remote generation authority.
  const guardCheckoutDispatch = !initialAllocation && !cloudAuthority && isCheckoutSaleIntent(durableIntent);

  if (guardCheckoutDispatch) {
    if (!retryCandidate) {
      throw checkoutDispatchReviewError();
    }
    assertFinancialIntentRetryEquivalence(durableIntent, retryCandidate, handle);
  }
  const checkoutSale = CLOUD_CHECKOUT_SALE_TYPES.has(durableIntent.operationType);
  const layawayPayment = durableIntent.operationType === 'layaway.payment';
  const customerPayment = durableIntent.operationType === CUSTOMER_PAYMENT_OPERATION_TYPE;
  const creditRefund = ['customer.allocation_refund', 'sale.credit_cancel_refunded'].includes(durableIntent.operationType);
  if (checkoutSale && !guardCheckoutDispatch) {
    handle.assertCurrent('pos');
    assertFinancialIntentExecutionAuthority(durableIntent, handle);
  }
  if (customerPayment) handle.assertCurrent('customer_payments');
  let validatedResponse = null;
  let sent = false;
  // Every result of this dispatch uses the original owner and immutable identity.
  const persistDispatchResult = (fromStatus, changes) => updateFinancialIntentForRecovery(
    intentId, changes, handle, { recoveryLeaseId, expectedIntent: durableIntent, expectedStatus: fromStatus }
  );
  const markAmbiguous = (error, details = {}) => Object.assign(error, {
    isFinancialOperationAmbiguous: true,
    financialStatus: PENDING_RECEIPT,
    financialIntentId: intentId,
    financialIdempotencyKey: durableIntent.idempotencyKey,
    ...details
  });
  const completedReceiptChanges = responsePayload => ({
    status: COMPLETED,
    lastReceiptStatus: 'COMPLETED',
    lastProtocolCode: null,
    responsePayload,
    completedAt: now()
  });
  const dispatchAttemptCount = Number(durableIntent.dispatchAttemptCount || 0) + 1;
  await updateFinancialIntentForRecoveryInternal(intentId, {
    status: DISPATCHING,
    dispatchAttemptCount,
    firstDispatchAt: durableIntent.firstDispatchAt || now(),
    lastDispatchAt: now(),
    lastRecoveryCode
  }, handle, { recoveryLeaseId, expectedStatus, expectedIntent: durableIntent, checkoutBinding }, guardCheckoutDispatch,
  initialAllocation && isCheckoutSaleIntent(durableIntent), cloudAuthority);
  let result;
  try {
    result = await withFinancialTimeout(
      async () => {
        const auth = await buildAuth(licenseKey);
        handle.assertCurrent();
        if (customerPayment) {
          handle.assertCurrent('customer_payments');
          const payment = durableIntent.requestPayload;
          return callCloudSyncRpc({
            client: supabaseClient,
            rpcName: 'pos_record_customer_payment_v2',
            authArgs: auth,
            params: {
              p_customer_id: payment.customer_id,
              p_amount: payment.amount,
              p_payment_method: payment.payment_method,
              p_cash_session_id: payment.cash_session_id,
              p_note: payment.note,
              p_allocations: localAllocationsToCloud(payment.allocations || []),
              p_idempotency_key: durableIntent.idempotencyKey
            },
            family: 'customer_credit',
            expectedCustomerId: payment.customer_id,
            expectedIdempotencyKey: durableIntent.idempotencyKey,
            actorHandle: handle,
            beforeFinancialDispatch: async () => {
              await beforeFinancialDispatch?.({ intent: durableIntent });
              handle.assertCurrent('customer_payments');
              sent = true;
            }
          });
        }
        if (cloudAuthority) {
          return executeCloudEcommerceAuthorityRpc({
            client: supabaseClient, authArgs: auth,
            orderId: cloudAuthority.remoteOrderId, generation: cloudAuthority.generation,
            intent: durableIntent, actorHandle: handle,
            beforeFinancialDispatch: async () => {
              await beforeFinancialDispatch?.({ intent: durableIntent });
              handle.assertCurrent('pos');
              sent = true;
            },
            onValidatedFinancialResponse: response => { if (response?.success === true) validatedResponse = response; }
          });
        }
        return callCloudSyncRpc({
          client: supabaseClient,
          rpcName: 'pos_execute_financial_operation_v2',
          authArgs: auth,
          params: {
            p_idempotency_key: durableIntent.idempotencyKey,
            p_request_hash: durableIntent.requestHash,
            p_operation_type: durableIntent.operationType,
            p_request: durableIntent.requestPayload
          },
          family: 'financial_operations',
          expectedIdempotencyKey: durableIntent.idempotencyKey,
          expectedRequestHash: durableIntent.requestHash,
          actorHandle: handle,
          ...( ['sale.cashier', 'sale.cashier_inventory'].includes(durableIntent.operationType) ? {
            optionalCapabilities: [CLOUD_LOYALTY_WALLET_CAPABILITY],
            ...(hasWalletTender(durableIntent.requestPayload) ? {
              requireOptionalCapabilities: [CLOUD_LOYALTY_WALLET_CAPABILITY]
            } : {})
          } : {}),
          ...((checkoutSale || layawayPayment || creditRefund || beforeFinancialDispatch) ? {
            beforeFinancialDispatch: async () => {
              await beforeFinancialDispatch?.({ intent: durableIntent });
              // Negotiation may outlive both the timeout and our claim.
              if (isCheckoutSaleIntent(durableIntent)) {
                const current = await table.get(intentId);
                if (current?.status !== DISPATCHING
                    || current.recoveryLeaseId !== recoveryLeaseId || leaseExpired(current)
                    || !matchesIdentity(current, durableIntent)) {
                  throw new Error(LEASE_LOST);
                }
              }
              handle.assertCurrent(checkoutSale ? 'pos' : creditRefund ? 'refunds' : null);
              sent = true;
            },
            ...(checkoutSale ? {
              onValidatedFinancialResponse: response => { if (response?.success === true) validatedResponse = response; }
            } : {})
          } : {})
        });
      },
      {
        timeoutMs: getFinancialTimeoutMs(timeouts, 'DISPATCH_MS'),
        code: 'FINANCIAL_DISPATCH_TIMEOUT',
        message: 'El servidor no confirmó la operación financiera a tiempo.',
        phase: 'dispatch',
        ambiguous: true,
        executionScope
      }
    );
    if (result?.success === false && !isCashAdminCloseReviewResponse(durableIntent.operationType, result)) {
      throw rejectedFinancialResponseError(result);
    }
    if (customerPayment && result?.success !== true) {
      const error = new Error('CUSTOMER_PAYMENT_RESPONSE_UNCONFIRMED');
      error.isFinancialOperationAmbiguous = true;
      throw error;
    }
  } catch (error) {
    // A validated server result is evidence, not a grant to the replacement
    // session. Keep the durable dispatch for receipt recovery; do not project.
    const surfacedError = error && (typeof error === 'object' || typeof error === 'function')
      ? error
      : new Error(String(error));
    if (validatedResponse) {
      markAmbiguous(surfacedError, {
        financialRecoveryCode: RECEIPT_PENDING_RECOVERY,
        financialResponseValidated: true
      });
      throw surfacedError;
    }
    const uncertainLayawayPayment = layawayPayment && sent && isLayawayPaymentUncertain(error);
    const customerPaymentFailure = customerPayment
      ? classifyCustomerPaymentFailure(error, sent)
      : null;
    const { code, status } = customerPaymentFailure
      || (error?.isFinancialOperationAmbiguous === true || uncertainLayawayPayment
        ? { code: null, status: PENDING_RECEIPT }
        : classifyDispatchFailure(error));
    // Only exact PostgreSQL rejections can certify rollback of a first dispatch.
    const rollbackCode = sent && !error?.isFinancialOperationAmbiguous
      && expectedStatus === PREPARED && dispatchAttemptCount === 1
      && (creditRefund ? readCreditRefundRollbackCode(error)
        : ['sale.cashier', 'sale.cashier_inventory'].includes(durableIntent.operationType)
          && readCashierRollbackCode(error));
    try {
      await persistDispatchResult(DISPATCHING, {
        status,
        lastReceiptStatus: rollbackCode ? 'SERVER_ROLLBACK' : status,
        lastProtocolCode: rollbackCode || code
      });
    } catch (persistenceError) {
      if ((!checkoutSale && !layawayPayment && !customerPayment && !creditRefund) || !sent) throw persistenceError;
      // The old context cannot persist into a replacement session/tenant.
      // DISPATCHING remains durable and receipt-required, never redispatched.
      throw markAmbiguous(surfacedError);
    }

    if (resolveAmbiguousReceipt && status === PENDING_RECEIPT) {
      let receipt = null;
      let receiptError = null;
      let receiptCompleted = false;
      let recoveredProjection = null;
      try {
        receipt = await receiptForCurrentOrigin({
          intent: durableIntent,
          licenseKey,
          handle,
          timeouts,
          executionScope
        });
        if (receipt?.status === 'COMPLETED') {
          await persistDispatchResult(PENDING_RECEIPT, completedReceiptChanges(receipt?.result || receipt));
          receiptCompleted = true;
          recoveredProjection = typeof project === 'function'
            ? await runFinancialProjectionUnderLease({
              intentId,
              actorHandle: handle,
              recoveryLeaseId,
              project
            })
            : null;
        } else if (receipt?.status === 'CONFLICT') {
          await persistDispatchResult(PENDING_RECEIPT, {
            status: CONFLICT,
            lastReceiptStatus: 'CONFLICT',
            lastProtocolCode: 'IDEMPOTENCY_CONFLICT'
          });
        } else {
          await persistDispatchResult(PENDING_RECEIPT, {
            lastReceiptStatus: receipt?.status || PENDING_RECEIPT
          });
        }
      } catch (errorReadingReceipt) {
        receiptError = errorReadingReceipt;
      }

      if (receipt?.status === 'COMPLETED' && receiptCompleted) {
        return {
          intentId,
          response: receipt?.result || receipt,
          projection: recoveredProjection,
          receiptRecovered: true
        };
      }
      if (receipt?.status === 'CONFLICT') {
        surfacedError.code = 'IDEMPOTENCY_CONFLICT';
        surfacedError.financialStatus = CONFLICT;
      } else {
        // Preserve the original error identity while making the durable
        // ambiguity explicit to UI callers. The same idempotency key remains
        // attached to the intent and no automatic redispatch is allowed.
        markAmbiguous(surfacedError, {
          financialRecoveryCode: RECEIPT_PENDING_RECOVERY,
          receiptStatus: receipt?.status || null,
          receiptErrorCode: receiptError?.code || null
        });
      }
    }
    if (customerPayment && status === PENDING_RECEIPT) {
      markAmbiguous(surfacedError, { financialRecoveryCode: CUSTOMER_PAYMENT_REPLAY_REQUIRED });
    } else if (customerPayment && status === CONFLICT) {
      surfacedError.code = code || 'IDEMPOTENCY_CONFLICT';
      surfacedError.financialStatus = CONFLICT;
      surfacedError.financialIntentId = intentId;
    }
    throw surfacedError;
  }

  try {
    await persistDispatchResult(DISPATCHING, completedReceiptChanges(result));
  } catch (error) {
    if (!checkoutSale && !customerPayment) throw error;
    const surfacedError = error && (typeof error === 'object' || typeof error === 'function')
      ? error
      : new Error(String(error));
    markAmbiguous(surfacedError, {
      financialRecoveryCode: RECEIPT_PENDING_RECOVERY,
      financialResponseValidated: result?.success === true
    });
    throw surfacedError;
  }

  let projection = null;
  if (typeof project === 'function') {
    try {
      projection = await runFinancialProjectionUnderLease({
        intentId,
        actorHandle: handle,
        recoveryLeaseId,
        project
      })
    } catch (error) {
      if (!checkoutSale && !customerPayment) throw error;
      if (customerPayment) handle.assertCurrent('customer_payments');
      projection = { intentId, outcome: 'projection_deferred' };
    }
  }
  return { intentId, response: result, projection };
};

/**
 * The first-dispatch recovery path is intentionally restricted to an
 * immutable PREPARED row that has never crossed the durable dispatch boundary.
 */
export const executePreparedFinancialIntentForRecovery = async ({ retryCandidate = null, intentId, licenseKey, actorHandle = null, recoveryLeaseId = null, leaseMs, timeouts = null, executionScope = null, cloudAuthority = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const durableIntent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!durableIntent) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(durableIntent, handle);
  if (durableIntent.status !== PREPARED || Number(durableIntent.dispatchAttemptCount || 0) !== 0) {
    throw new Error(INCONSISTENT_PREPARED_STATE);
  }
  let claim = null;
  if (!recoveryLeaseId) {
    claim = await claimFinancialIntentRecovery({ intentId, actorHandle: handle, leaseMs });
    recoveryLeaseId = claim.recoveryLeaseId;
  }

  try {
    return await executeDurableFinancialIntentForRecovery({
      intentId,
      licenseKey,
      actorHandle: handle,
      expectedStatus: PREPARED,
      recoveryLeaseId,
      retryCandidate,
      lastRecoveryCode: 'FINANCIAL_RECOVERY_FIRST_DISPATCH',
      cloudAuthority,
      resolveAmbiguousReceipt: true,
      timeouts,
      executionScope
    });
  } finally {
    if (claim) {
      try {
        await releaseFinancialIntentRecoveryClaim({ intentId, leaseId: claim.recoveryLeaseId, actorHandle: handle });
      } catch {
        // A stale actor or expired lease cannot clear a newer owner.
      }
    }
  }
};

/**
 * Controlled redispatch for an explicitly retried sale. The caller must have
 * already validated the immutable retry evidence, acquired the recovery lease
 * and obtained an authoritative NOT_FOUND receipt.
 */
export const executeBlockedFinancialIntentForRecovery = async ({ retryCandidate = null, intentId, licenseKey, actorHandle = null, recoveryLeaseId = null, timeouts = null, executionScope = null } = {}) => {
  if (!recoveryLeaseId) throw new Error(LEASE_REQUIRED);
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const durableIntent = await db.table(STORES.FINANCIAL_INTENTS).get(intentId);
  if (!durableIntent) throw new Error(INTENT_NOT_FOUND);
  assertFinancialIntentRecoveryAuthority(durableIntent, handle);
  if (durableIntent.status !== BLOCKED || Number(durableIntent.dispatchAttemptCount || 0) < 1) {
    throw new Error(BLOCKED_STATE_INVALID);
  }
  if (durableIntent.recoveryLeaseId !== recoveryLeaseId) throw new Error(LEASE_LOST);
  return executeDurableFinancialIntentForRecovery({
    intentId,
    licenseKey,
    actorHandle: handle,
    expectedStatus: BLOCKED,
    recoveryLeaseId,
    retryCandidate,
    lastRecoveryCode: 'FINANCIAL_RECOVERY_BLOCKED_REDISPATCH',
    resolveAmbiguousReceipt: true,
    timeouts,
    executionScope
  });
};

export const markFinancialIntentProjectionApplied = async ({ intentId, actorHandle = null, recoveryLeaseId = null }) => updateProjectionStatusUnderLease({
  intentId,
  actorHandle: actorHandle || actorRuntimeController.capture(),
  recoveryLeaseId,
  changes: { projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED, projectionErrorCode: null }
});
export const markFinancialIntentProjectionFailed = async ({ intentId, errorCode = 'LOCAL_PROJECTION_FAILED', actorHandle = null, recoveryLeaseId = null }) => updateProjectionStatusUnderLease({
  intentId,
  actorHandle: actorHandle || actorRuntimeController.capture(),
  recoveryLeaseId,
  changes: { projectionStatus: FINANCIAL_PROJECTION_STATUS.FAILED, projectionErrorCode: errorCode }
});
export const listUnresolvedFinancialIntents = async () => db.table(STORES.FINANCIAL_INTENTS).where('status').anyOf(PREPARED, DISPATCHING, PENDING_RECEIPT, BLOCKED).toArray();
export const getFinancialIntent = async (intentId) => db.table(STORES.FINANCIAL_INTENTS).get(intentId);

export const listFinancialIntentsForRecovery = async ({ actorHandle = null, limit = 25, afterIntentId = null } = {}) => {
  const handle = actorHandle || actorRuntimeController.capture();
  handle.assertCurrent();
  const table = db.table(STORES.FINANCIAL_INTENTS);
  const maximum = Math.min(Math.max(Number(limit) || 25, 1), 50);
  const primaryCandidates = [];
  const wrappedCandidates = [];
  const cursor = afterIntentId === null || afterIntentId === undefined ? null : String(afterIntentId);
  const authorityMismatchCodes = new Set([
    'FINANCIAL_RECOVERY_ORIGIN_MISMATCH',
    DEVICE_UNRESOLVED,
    DEVICE_MISMATCH
  ]);
  const isProjectionRepair = row => row?.status === COMPLETED
    && [FINANCIAL_PROJECTION_STATUS.PENDING, FINANCIAL_PROJECTION_STATUS.FAILED].includes(row.projectionStatus);
  const insertBounded = (items, row) => {
    if (items.length < maximum) items.push(row);
  };

  // Authority is checked before a candidate consumes the work quota. The
  // stable primary-key cursor rotates bounded batches so leases and failures
  // before claim cannot monopolize every coordinator pass. A legacy null
  // device is accepted only for the existing passive projection-repair case.
  await db.transaction('r', table, async () => {
    let visited = 0;
    await table.where('originActorKey').equals(handle.actorKey).each(row => {
      if ((visited++ % 64) === 0) handle.assertCurrent();
      const eligible = [PREPARED, DISPATCHING, PENDING_RECEIPT, COMPLETED].includes(row.status)
        && (row.status !== COMPLETED || isProjectionRepair(row));
      if (!eligible) return;
      try {
        assertFinancialIntentRecoveryAuthority(row, handle, {
          allowLegacyNullDevice: isProjectionRepair(row)
        });
      } catch (error) {
        // Context changes are never candidate-level failures. Malformed or
        // incompatible durable origins are safely left for their authority.
        handle.assertCurrent();
        if (authorityMismatchCodes.has(String(error?.code || error?.message || ''))) return;
        throw error;
      }
      const target = cursor === null || String(row.id) > cursor ? primaryCandidates : wrappedCandidates;
      insertBounded(target, row);
    });
    handle.assertCurrent();
  });
  handle.assertCurrent();
  const selected = primaryCandidates.length >= maximum || cursor === null
    ? primaryCandidates
    : [...primaryCandidates, ...wrappedCandidates.slice(0, maximum - primaryCandidates.length)];
  const nextCursor = primaryCandidates.length
    ? primaryCandidates.at(-1)?.id
    : selected.at(-1)?.id;
  Object.defineProperty(selected, 'nextCursor', { value: nextCursor || null, enumerable: false });
  return selected;
};

export const financialIntentLedgerInternals = Object.freeze({ canonicalFinancialRequestV1, assertNoSecretPayload, secureKey, resolveStation, hasCapturedOrigin });
