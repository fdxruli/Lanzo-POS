import { syncOutboxService } from './syncOutboxService';

export const CLOUD_SYNC_CONTRACT_VERSION = 2;
export const CLOUD_SYNC_CONTRACT_RPC = 'pos_fin01_sync_contract_v1';
export const CLOUD_SNAPSHOT_CONTRACT_VERSION = 1;
export const CLOUD_SNAPSHOT_CONTRACT_RPC = 'pos_snapshot_sync_contract_v1';
export const CLOUD_FINANCIAL_RESULT_CAPABILITY = 'financial_operation_result_v1';
export const CLOUD_SNAPSHOT_KEYSET_CAPABILITY = 'snapshot_keyset_reference_v1';
export const CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY = 'pharmacy_active_ingredient_catalog_v1';
export const CLOUD_PHARMACY_LABORATORY_CAPABILITY = 'pharmacy_laboratory_catalog_v1';
export const CLOUD_LOYALTY_WALLET_CAPABILITY = 'loyalty_wallet_v1';
export const CLOUD_SYNC_CAPABILITIES = Object.freeze([
  'historical_credit_preservation_v1',
  'customer_projection_safe_apply_v1'
]);

const SNAPSHOT_ENDPOINTS = Object.freeze({
  pos_pull_product_catalog_snapshot_v2: 'product_catalog',
  pos_pull_customers_snapshot_v3: 'customer_directory',
  pos_pull_customer_credit_snapshot_v3: 'customer_credit',
  pos_pull_sales_snapshot_v2: 'sales',
  pos_pull_cash_snapshot_v2: 'cash_register'
});
const OPTIONAL_SNAPSHOT_ENDPOINTS = Object.freeze({
  pos_pull_product_catalog_snapshot_v3: {
    family: 'product_catalog',
    capability: CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY
  },
  pos_pull_product_catalog_snapshot_v4: {
    family: 'product_catalog',
    capability: CLOUD_PHARMACY_LABORATORY_CAPABILITY
  }
});
const SNAPSHOT_CAPABILITY_TTL_MS = 60_000;
const snapshotCapabilityCache = new Map();

const PROJECTION_STATES = new Set([
  'KNOWN_ZERO',
  'KNOWN_POSITIVE',
  'HISTORICAL_PENDING',
  'CONFLICT',
  'NOT_INCLUDED'
]);

const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const hasText = (value) => typeof value === 'string' && value.trim() !== '';

const moneyToCents = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  const match = text.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] || '').padEnd(2, '0') || 0);
  if (!Number.isSafeInteger(cents)) return null;
  return match[1] === '-' ? -cents : cents;
};

const requireValidMoney = (value, code, { allowNegative = false } = {}) => {
  const cents = moneyToCents(value);
  if (cents === null || (!allowNegative && cents < 0)) throw new Error(code);
  return cents;
};

const validatePayloadCollections = (payload, { layawayPayment = false } = {}) => {
  for (const key of ['customers', 'ledger_entries', 'cash_movements', 'movements', 'cash_sessions']) {
    if (payload[key] !== undefined && !Array.isArray(payload[key])) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PAYLOAD_COLLECTION');
    }
  }
  const assertUniqueIds = (rows, code) => {
    const ids = rows.map((row) => {
      if (!isRecord(row) || !hasText(row.id)) throw new Error(code);
      return row.id;
    });
    if (new Set(ids).size !== ids.length) throw new Error(code);
  };

  const ledgers = payload.ledger_entries || [];
  assertUniqueIds(ledgers, 'CLOUD_SYNC_PROTOCOL_INVALID_LEDGER');
  for (const ledger of ledgers) {
    if (!hasText(ledger.customer_id || ledger.customerId)
      || !hasText(ledger.type)
      || !hasText(ledger.created_at || ledger.createdAt)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_LEDGER');
    }
    // Ledger deltas are signed: a real PAYMENT decreases the debt. Balances
    // and the resulting debt projection remain nonnegative below.
    requireValidMoney(ledger.amount, 'CLOUD_SYNC_PROTOCOL_INVALID_LEDGER', { allowNegative: true });
    requireValidMoney(ledger.balance_after ?? ledger.balanceAfter, 'CLOUD_SYNC_PROTOCOL_INVALID_LEDGER');
    const debtCents = ledger.debt_cents_after ?? ledger.debtCentsAfter;
    if (!Number.isSafeInteger(debtCents) || debtCents < 0 || debtCents > 2147483647) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_LEDGER');
    }
  }

  const sessions = payload.cash_sessions || [];
  assertUniqueIds(sessions, 'CLOUD_SYNC_PROTOCOL_INVALID_CASH_SESSION');
  for (const session of sessions) {
    const stationId = session.cash_station_id || session.cashStationId
      || session.metadata?.cash_station_id || session.metadata?.cashStationId;
    if (!hasText(session.status || session.estado)
      || !hasText(session.actor_key || session.actorKey || session.staff_user_id || session.staffUserId)
      || !hasText(stationId)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CASH_SESSION');
    }
    for (const key of ['opening_amount', 'opening_counted_amount', 'opening_suggested_amount', 'opening_difference', 'closing_counted_amount', 'next_shift_fund', 'cash_sales_total', 'loyalty_wallet_sales_total', 'customer_payments_total', 'cash_entries_total', 'cash_exits_total', 'expected_cash_total', 'cash_difference']) {
      if (session[key] !== undefined && session[key] !== null) {
        requireValidMoney(session[key], 'CLOUD_SYNC_PROTOCOL_INVALID_CASH_SESSION', { allowNegative: key.endsWith('difference') });
      }
    }
  }

  const movements = payload.cash_movements || payload.movements || [];
  assertUniqueIds(movements, 'CLOUD_SYNC_PROTOCOL_INVALID_CASH_MOVEMENT');
  for (const movement of movements) {
    // Layaway receipts deliberately redact actor, station and session fields.
    if (layawayPayment) {
      if (!hasText(movement.type) || movement.reference_type !== 'layaway'
        || movement.reference_id !== payload.layaway?.id || !hasText(movement.created_at)) {
        throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CASH_MOVEMENT');
      }
      requireValidMoney(movement.amount, 'CLOUD_SYNC_PROTOCOL_INVALID_CASH_MOVEMENT');
      continue;
    }
    const stationId = movement.cash_station_id || movement.cashStationId
      || movement.metadata?.cash_station_id || movement.metadata?.cashStationId;
    if (!hasText(movement.cash_session_id || movement.cashSessionId)
      || !hasText(movement.type || movement.tipo)
      || !hasText(movement.actor_key || movement.actorKey || movement.staff_user_id || movement.staffUserId)
      || !hasText(stationId)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CASH_MOVEMENT');
    }
    requireValidMoney(movement.amount ?? movement.monto, 'CLOUD_SYNC_PROTOCOL_INVALID_CASH_MOVEMENT');
  }
};

const parseJson = (value, code) => {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error(code);
    }
  }
  return value;
};

const makeUpdateRequiredError = (family, cause = null) => {
  const error = new Error('CLOUD_CLIENT_UPDATE_REQUIRED');
  error.name = 'CloudSyncProtocolError';
  error.code = 'CLOUD_CLIENT_UPDATE_REQUIRED';
  error.family = family;
  error.recoverable = true;
  error.retryable = false;
  if (cause) error.cause = cause;
  return error;
};

const isUnavailableRpcError = (error, rpcName) => {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error?.details || '').toLowerCase();
  return ['PGRST202', 'PGRST204', '42883'].includes(code)
    || (message.includes('schema cache') && message.includes(String(rpcName).toLowerCase()))
    || (message.includes('function')
      && message.includes(String(rpcName).toLowerCase())
      && (message.includes('does not exist') || message.includes('not found')));
};

const reportUpdateRequired = (family) => {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const EventConstructor = window.CustomEvent || globalThis.CustomEvent;
  if (typeof EventConstructor !== 'function') return;
  window.dispatchEvent(new EventConstructor('lanzo:cloud-protocol-update-required', {
    detail: { family, code: 'CLOUD_CLIENT_UPDATE_REQUIRED' }
  }));
};

const reportCompatible = (family, contractVersion = CLOUD_SYNC_CONTRACT_VERSION) => {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const EventConstructor = window.CustomEvent || globalThis.CustomEvent;
  if (typeof EventConstructor !== 'function') return;
  window.dispatchEvent(new EventConstructor('lanzo:cloud-protocol-compatible', {
    detail: { family, contractVersion }
  }));
};

const parseProjection = (projection) => {
  if (!isRecord(projection)) throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  const customerId = projection.customer_id ?? projection.customerId;
  const state = projection.status;
  const debtCents = Object.prototype.hasOwnProperty.call(projection, 'debt_cents')
    ? projection.debt_cents
    : projection.debtCents;
  const source = projection.source;
  const version = projection.projection_version ?? projection.projectionVersion;

  if (typeof customerId !== 'string' || customerId.trim() === '' || !PROJECTION_STATES.has(state)) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }
  if (typeof source !== 'string' || source.trim() === '') {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }

  if (state === 'KNOWN_POSITIVE'
    && (!Number.isSafeInteger(debtCents) || debtCents < 1 || debtCents > 2147483647)) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }
  if (state === 'KNOWN_ZERO' && debtCents !== 0) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }
  if (['HISTORICAL_PENDING', 'CONFLICT', 'NOT_INCLUDED'].includes(state) && debtCents !== null) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
  }

  return {
    customerId,
    status: state,
    debtCents,
    source,
    projectionVersion: version
  };
};

const findCustomerRecords = (payload) => {
  for (const collectionName of ['results', 'changes']) {
    if (Array.isArray(payload[collectionName])
      && payload[collectionName].some((row) => !isRecord(row))) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PAYLOAD_ROW');
    }
  }

  const records = new Set();
  const pending = [{ value: payload, customerField: false, depth: 0 }];
  const visited = new Set();

  while (pending.length > 0) {
    const current = pending.pop();
    const value = current.value;
    if (!isRecord(value) && !Array.isArray(value)) {
      if (current.customerField && value !== null && value !== undefined) {
        throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CUSTOMER');
      }
      continue;
    }
    if (visited.has(value)) continue;
    visited.add(value);

    if (current.customerField && !Array.isArray(value)) {
      if (!isRecord(value) || typeof value.id !== 'string' || value.id.trim() === '') {
        throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CUSTOMER');
      }
      records.add(value);
    } else if (isRecord(value)
      && typeof value.id === 'string'
      && value.id.trim() !== ''
      && hasText(value.name)
      && (Object.prototype.hasOwnProperty.call(value, 'credit_limit')
        || Object.prototype.hasOwnProperty.call(value, 'creditLimit'))) {
      records.add(value);
    }

    if (current.depth >= 32) continue;
    const children = Array.isArray(value)
      ? value.map((child) => ({ value: child, customerField: current.customerField, depth: current.depth + 1 }))
      : Object.entries(value).map(([key, child]) => ({
        value: child,
        customerField: key === 'customer' || (key === 'customers' && Array.isArray(child)),
        depth: current.depth + 1
      }));
    pending.push(...children);
  }

  return [...records.values()];
};

const validateCustomerRecord = (customer) => {
  const creditLimit = customer.credit_limit ?? customer.creditLimit;
  if (!hasText(customer.name)
    || !hasText(customer.created_at || customer.createdAt)
    || !hasText(customer.updated_at || customer.updatedAt)
    || !Number.isSafeInteger(customer.server_version ?? customer.serverVersion)
    || (customer.server_version ?? customer.serverVersion) < 1
    || moneyToCents(creditLimit) === null
    || moneyToCents(creditLimit) < 0) {
    throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_CUSTOMER');
  }
};

// A persisted operation result is evidence of past effects, not a fresh debt
// snapshot. Keep its amounts intact and prevent its customer rows from being
// applied as current projections. Authorized credit pulls own that state.
const tagOperationResult = (originalPayload, projections) => {
  if (projections.length !== 0) throw new Error('CLOUD_SYNC_PROTOCOL_OPERATION_RESULT_PROJECTION');
  const payload = JSON.parse(JSON.stringify(originalPayload));
  for (const customer of findCustomerRecords(payload)) {
    validateCustomerRecord(customer);
    const cents = customer.debt_cents ?? customer.debtCents;
    const hasCents = cents !== null && cents !== undefined;
    if (hasCents && (!Number.isSafeInteger(cents) || cents < 0 || cents > 2147483647)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
    }
    const amount = customer.debt === null || customer.debt === undefined
      ? null : requireValidMoney(customer.debt, 'CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION');
    if (amount !== null && hasCents && amount !== cents) {
      throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_VALUE_MISMATCH');
    }
    customer.financialProjectionStatus = 'NOT_INCLUDED';
    customer.financial_projection = {
      status: 'NOT_INCLUDED', debt_cents: null, scope: 'OPERATION_RESULT',
      source: 'persisted_financial_operation_result',
      projection_version: customer.server_version ?? customer.serverVersion
    };
  }
  return payload;
};

const attachProjections = (payload, projections) => {
  const customers = findCustomerRecords(payload);
  const ids = new Set(customers.map((customer) => customer.id));
  const byId = new Map();

  for (const rawProjection of projections) {
    const projection = parseProjection(rawProjection);
    if (!ids.has(projection.customerId) || byId.has(projection.customerId)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_PROJECTION_IDENTITY');
    }
    byId.set(projection.customerId, projection);
  }
  for (const customer of customers) {
    validateCustomerRecord(customer);
    const projection = byId.get(customer.id);
    if (!projection) throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_MISSING');
    const currentCents = Object.prototype.hasOwnProperty.call(customer, 'debt_cents')
      ? customer.debt_cents
      : customer.debtCents;
    if (['KNOWN_ZERO', 'KNOWN_POSITIVE'].includes(projection.status)) {
      if (currentCents !== undefined && currentCents !== null
        && (!Number.isSafeInteger(Number(currentCents)) || Number(currentCents) !== projection.debtCents)) {
        throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_VALUE_MISMATCH');
      }
      if (customer.debt !== undefined && customer.debt !== null
        && (!Number.isFinite(Number(customer.debt))
          || Math.round(Number(customer.debt) * 100) !== projection.debtCents)) {
        throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_VALUE_MISMATCH');
      }
      customer.debt_cents = projection.debtCents;
      customer.debt = projection.debtCents / 100;
    } else {
      delete customer.debt_cents;
      delete customer.debtCents;
      delete customer.debt;
    }
    customer.financialProjectionStatus = projection.status;
    customer.financial_projection = {
      status: projection.status,
      debt_cents: projection.debtCents,
      source: projection.source,
      projection_version: projection.projectionVersion
    };
  }

  return payload;
};

export const validateCloudSyncV2Envelope = (rawEnvelope, {
  expectedTenantId,
  expectedEndpoint,
  expectedFamily,
  expectedCustomerId = null,
  expectedBatchId = null,
  expectedIdempotencyKey = null,
  expectedRequestHash = null,
  requireCursor = false,
  expectedOffset = null,
  expectedChangeSeq = null
} = {}) => {
  const envelope = parseJson(rawEnvelope, 'CLOUD_SYNC_PROTOCOL_INVALID_JSON');
  if (!isRecord(envelope)) throw new Error('CLOUD_SYNC_PROTOCOL_INVALID_ENVELOPE');
  if (envelope.contract_version !== CLOUD_SYNC_CONTRACT_VERSION) {
    throw makeUpdateRequiredError(expectedFamily || 'unknown');
  }
  if (envelope.endpoint !== expectedEndpoint || envelope.family !== expectedFamily) {
    throw new Error('CLOUD_SYNC_PROTOCOL_ENDPOINT_MISMATCH');
  }
  if (typeof expectedTenantId !== 'string' || envelope.tenant_id !== expectedTenantId) {
    throw new Error('CLOUD_SYNC_PROTOCOL_TENANT_MISMATCH');
  }
  if (!isRecord(envelope.payload)) throw new Error('CLOUD_SYNC_PROTOCOL_PAYLOAD_MISSING');
  if (!Array.isArray(envelope.customer_projections)) {
    throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_MISSING');
  }

  const operationResult = expectedFamily === 'financial_operations';
  const layawayPayment = operationResult && envelope.operation?.operation_type === 'layaway.payment';
  validatePayloadCollections(envelope.payload, { layawayPayment });
  if (layawayPayment && envelope.payload.status === 'COMPLETED') {
    if (!isRecord(envelope.payload.result)) throw new Error('CLOUD_SYNC_PROTOCOL_PAYLOAD_MISSING');
    validatePayloadCollections(envelope.payload.result, { layawayPayment });
  }
  if (operationResult && envelope.customer_projection_scope !== 'OPERATION_RESULT') {
    throw makeUpdateRequiredError(expectedFamily);
  }
  if (!operationResult && envelope.customer_projection_scope !== undefined
    && envelope.customer_projection_scope !== 'CURRENT') {
    throw new Error('CLOUD_SYNC_PROTOCOL_PROJECTION_SCOPE_MISMATCH');
  }
  const payload = operationResult
    ? tagOperationResult(envelope.payload, envelope.customer_projections)
    : attachProjections(envelope.payload, envelope.customer_projections);
  // Additive read flags may be carried by the v2 payload or by the envelope.
  // Keep them on the normalized result so entity handlers can report deferred
  // work to the POS orchestrator without changing legacy responses.
  if (envelope.sync_deferred === true) payload.sync_deferred = true;
  if (envelope.retryable === true && payload.retryable === undefined) payload.retryable = true;
  if (envelope.cursor) {
    const cursor = envelope.cursor;
    const responseSeq = payload.latest_change_seq ?? payload.latestChangeSeq;
    const responseHasMore = payload.has_more ?? payload.hasMore;
    if (cursor.change_seq !== undefined && responseSeq !== undefined
      && Number(responseSeq) !== cursor.change_seq) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISMATCH');
    }
    if (responseHasMore !== undefined && Boolean(responseHasMore) !== cursor.has_more) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISMATCH');
    }
    if (cursor.change_seq !== undefined) payload.latest_change_seq = cursor.change_seq;
    if (cursor.offset !== undefined) payload.offset = cursor.offset;
    payload.has_more = cursor.has_more;
    payload.hasMore = cursor.has_more;
  }
  if (expectedCustomerId) {
    const responseIds = findCustomerRecords(payload).map((customer) => customer.id);
    const declaredId = envelope.customer_id ?? envelope.operation?.customer_id ?? null;
    if ((declaredId && declaredId !== expectedCustomerId)
      || responseIds.some((customerId) => customerId !== expectedCustomerId)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CUSTOMER_MISMATCH');
    }
  }

  if (expectedBatchId && envelope.operation?.batch_id !== expectedBatchId) {
    throw new Error('CLOUD_SYNC_PROTOCOL_OPERATION_MISMATCH');
  }

  if (expectedIdempotencyKey || expectedRequestHash) {
    const identity = envelope.operation;
    if (!isRecord(identity)
      || (expectedIdempotencyKey && identity.idempotency_key !== expectedIdempotencyKey)
      || (expectedRequestHash && identity.request_hash !== expectedRequestHash)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_OPERATION_MISMATCH');
    }
  }

  if (requireCursor) {
    const cursor = envelope.cursor;
    if (!isRecord(cursor) || typeof cursor.has_more !== 'boolean') {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISSING');
    }
    const cursorValue = cursor.change_seq ?? cursor.offset ?? null;
    if (cursorValue === null || !Number.isSafeInteger(cursorValue) || cursorValue < 0) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_INVALID');
    }
    if (expectedOffset !== null && cursor.offset !== expectedOffset) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISMATCH');
    }
    if (expectedChangeSeq !== null && cursor.change_seq < expectedChangeSeq) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISMATCH');
    }
    if (cursor.offset !== undefined) {
      if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0
        || (cursor.next_offset !== undefined
          && (!Number.isSafeInteger(cursor.next_offset) || cursor.next_offset < cursor.offset))
        || (cursor.has_more && cursor.next_offset !== undefined && cursor.next_offset <= cursor.offset)) {
        throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_INVALID');
      }
      if (expectedOffset !== null && cursor.has_more && cursor.next_offset === undefined) {
        throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_INVALID');
      }
      const pageRows = Array.isArray(payload.customers)
        ? payload.customers
        : (Array.isArray(payload.results) ? payload.results : null);
      if (pageRows && cursor.next_offset !== undefined
        && cursor.next_offset !== cursor.offset + pageRows.length) {
        throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_MISMATCH');
      }
    }
    if (cursor.change_seq !== undefined && (!Number.isSafeInteger(cursor.change_seq) || cursor.change_seq < 0
      || (cursor.has_more && expectedChangeSeq !== null && cursor.change_seq <= expectedChangeSeq))) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_INVALID');
    }
    if (cursor.next_cursor !== undefined && cursor.next_cursor !== null
      && (typeof cursor.next_cursor !== 'string' || cursor.next_cursor.length === 0)) {
      throw new Error('CLOUD_SYNC_PROTOCOL_CURSOR_INVALID');
    }
  }

  return {
    ...payload,
    cloudSyncEnvelope: {
      contractVersion: envelope.contract_version,
      tenantId: envelope.tenant_id,
      endpoint: envelope.endpoint,
      family: envelope.family,
      customerProjectionScope: operationResult ? 'OPERATION_RESULT' : 'CURRENT',
      cursor: envelope.cursor || null,
      operation: envelope.operation || null,
      customerProjections: envelope.customer_projections.map(parseProjection)
    }
  };
};

const normalizeContract = (rawContract, { family, rpcName, requestedCapabilities }) => {
  const contract = parseJson(rawContract, 'CLOUD_SYNC_PROTOCOL_INVALID_DISCOVERY');
  if (!isRecord(contract)) throw makeUpdateRequiredError(family);
  if (contract.success === false) {
    throw makeUpdateRequiredError(family);
  }
  if (contract.contract_version !== CLOUD_SYNC_CONTRACT_VERSION
    || contract.server_status !== 'SUPPORTED'
    || typeof contract.tenant_id !== 'string'
    || contract.tenant_id.trim() === '') {
    throw makeUpdateRequiredError(family);
  }

  if (contract.mode === 'RECOVERY_ONLY') {
    if (contract.active_protocol !== 1 || family !== 'financial_operations'
      || rpcName !== 'pos_get_financial_operation_receipt_v2') throw makeUpdateRequiredError(family);
  } else if (contract.mode !== undefined
    || (contract.active_protocol !== undefined && contract.active_protocol !== 2)) {
    throw makeUpdateRequiredError(family);
  }

  const serverCapabilities = Array.isArray(contract.capabilities) ? contract.capabilities : [];
  if (requestedCapabilities.some((capability) => !serverCapabilities.includes(capability))) {
    throw makeUpdateRequiredError(family);
  }
  const families = Array.isArray(contract.endpoint_families) ? contract.endpoint_families : [];
  if (!families.includes(family)) throw makeUpdateRequiredError(family);
  const endpoints = Array.isArray(contract.endpoints) ? contract.endpoints : [];
  if (!endpoints.includes(rpcName)) throw makeUpdateRequiredError(family);

  return contract;
};

const callNegotiatedRpc = async ({
  client,
  rpcName,
  authArgs,
  params = {},
  family = 'customer_directory',
  expectedCustomerId = null,
  expectedBatchId = null,
  expectedIdempotencyKey = null,
  expectedRequestHash = null,
  requireCursor = false,
  expectedOffset = null,
  expectedChangeSeq = null,
  actorHandle = null,
  beforeFinancialDispatch = null,
  onValidatedFinancialResponse = null,
  optionalCapabilities = [],
  requireOptionalCapabilities = []
}, allowLegacy = false) => {
  if (!client?.rpc || typeof rpcName !== 'string' || !isRecord(authArgs)) {
    throw new Error('CLOUD_SYNC_PROTOCOL_CLIENT_INVALID');
  }
  const ecommerceAuthorityDispatch = family === 'financial_operations' && rpcName === 'ecommerce_execute_pos_cloud_authority_v1';
  // This wrapper returns the existing FIN01 v2 envelope, not a second
  // financial protocol. Its only negotiated writer is the v2 endpoint.
  const financialEndpoint = ecommerceAuthorityDispatch ? 'pos_execute_financial_operation_v2' : rpcName;
  const financialDispatch = family === 'financial_operations' && financialEndpoint === 'pos_execute_financial_operation_v2';
  const customerPaymentDispatch = family === 'customer_credit' && rpcName === 'pos_record_customer_payment_v2';
  const fencedFinancialDispatch = financialDispatch || customerPaymentDispatch;
  const noteResponse = financialDispatch ? onValidatedFinancialResponse : null;
  // Bind discovery and dispatch to this captured license, without protocol caching.
  authArgs = { ...authArgs };
  if (!hasText(authArgs.p_license_key)) throw new Error('POS_SYNC_AUTH_CONTEXT_INCOMPLETE');
  actorHandle?.assertCurrent?.();
  const requestedCapabilities = family === 'financial_operations'
    ? [...CLOUD_SYNC_CAPABILITIES, CLOUD_FINANCIAL_RESULT_CAPABILITY]
    : CLOUD_SYNC_CAPABILITIES;
  const optionalCapabilityList = [...new Set(optionalCapabilities.filter(hasText))];
  const requiredOptionalCapabilityList = [...new Set(requireOptionalCapabilities.filter(hasText))];
  const discoveryCapabilities = [...new Set([...requestedCapabilities, ...optionalCapabilityList])];
  const { data: discoveryData, error: discoveryError } = await client.rpc(CLOUD_SYNC_CONTRACT_RPC, {
    ...authArgs,
    p_requested_contract: CLOUD_SYNC_CONTRACT_VERSION,
    p_capabilities: discoveryCapabilities
  });
  actorHandle?.assertCurrent?.();
  if (discoveryError) {
    if (isUnavailableRpcError(discoveryError, CLOUD_SYNC_CONTRACT_RPC)
      || isCloudClientUpdateRequired(discoveryError)) {
      reportUpdateRequired(family);
      throw makeUpdateRequiredError(family, discoveryError);
    }
    throw discoveryError;
  }

  let contract;
  try {
    const discovery = parseJson(discoveryData, 'CLOUD_SYNC_PROTOCOL_INVALID_DISCOVERY');
    // This exact authenticated server response is the v1 selection contract.
    // Errors, stopped pilots and partial/contradictory responses never admit v1.
    const legacy = allowLegacy && Object.hasOwn(LEGACY_RPC_NAMES, rpcName)
      && isRecord(discovery) && discovery.contract_version === 2
      && discovery.server_status === 'UPDATE_REQUIRED'
      && discovery.reason === 'QA_PILOT_NOT_ENABLED' && discovery.active_protocol === 1
      && hasText(discovery.tenant_id) && discovery.mode === undefined
      && discovery.success !== false;
    if (legacy) {
      if (requiredOptionalCapabilityList.length) {
        throw Object.assign(new Error('CLOUD_SYNC_OPTIONAL_CAPABILITY_REQUIRED'), {
          code: 'CLOUD_SYNC_OPTIONAL_CAPABILITY_REQUIRED'
        });
      }
      if (fencedFinancialDispatch) {
        await beforeFinancialDispatch?.();
        actorHandle?.assertCurrent?.();
      }
      const { data, error } = await client.rpc(LEGACY_RPC_NAMES[rpcName], { ...params, ...authArgs });
      if (!noteResponse) actorHandle?.assertCurrent?.();
      if (error) throw error;
      const payload = parseJson(data, 'CLOUD_SYNC_PROTOCOL_INVALID_JSON') || {};
      noteResponse?.(payload);
      actorHandle?.assertCurrent?.();
      await resumeCompatibleFamily(family, authArgs.p_license_key, actorHandle, 1);
      return payload;
    }
    contract = normalizeContract(discovery, { family, rpcName: financialEndpoint, requestedCapabilities });
  } catch (error) {
    if (isCloudClientUpdateRequired(error)) reportUpdateRequired(family);
    throw error;
  }
  actorHandle?.assertCurrent?.();
  const serverCapabilities = Array.isArray(contract.capabilities) ? contract.capabilities : [];
  if (requiredOptionalCapabilityList.some((capability) => !serverCapabilities.includes(capability))) {
    throw Object.assign(new Error('CLOUD_SYNC_OPTIONAL_CAPABILITY_REQUIRED'), {
      code: 'CLOUD_SYNC_OPTIONAL_CAPABILITY_REQUIRED'
    });
  }
  const syncContract = {
    contract_version: CLOUD_SYNC_CONTRACT_VERSION,
    capabilities: [...requestedCapabilities, ...optionalCapabilityList.filter((capability) => serverCapabilities.includes(capability))]
  };
  if (fencedFinancialDispatch) {
    await beforeFinancialDispatch?.();
    actorHandle?.assertCurrent?.();
  }
  const { data, error } = await client.rpc(rpcName, {
    ...params,
    ...authArgs,
    p_sync_contract: syncContract
  });
  if (!noteResponse) actorHandle?.assertCurrent?.();
  if (error) {
    if (isUnavailableRpcError(error, rpcName) || isCloudClientUpdateRequired(error)) {
      reportUpdateRequired(family);
      throw makeUpdateRequiredError(family, error);
    }
    throw error;
  }

  try {
    const validated = validateCloudSyncV2Envelope(data, {
      expectedTenantId: contract.tenant_id,
      expectedEndpoint: financialEndpoint,
      expectedFamily: family,
      expectedCustomerId,
      expectedBatchId,
      expectedIdempotencyKey,
      expectedRequestHash,
      requireCursor,
      expectedOffset,
      expectedChangeSeq
    });
    noteResponse?.(validated);
    actorHandle?.assertCurrent?.();
    await resumeCompatibleFamily(family, authArgs.p_license_key, actorHandle, 2);
    return validated;
  } catch (errorValidation) {
    if (errorValidation?.code === 'CLOUD_CLIENT_UPDATE_REQUIRED') reportUpdateRequired(family);
    throw errorValidation;
  }
};

export const isCloudClientUpdateRequired = (error) => error?.code === 'CLOUD_CLIENT_UPDATE_REQUIRED'
  || /\bCLOUD_CLIENT_UPDATE_REQUIRED\b/.test(String(error?.message || ''));

const snapshotCapabilityCacheKey = (authArgs) => JSON.stringify([
  authArgs.p_license_key,
  authArgs.p_device_fingerprint,
  authArgs.p_staff_session_token || null
]);

const unsupportedSnapshotContract = (reason, tenantId = null) => ({
  supported: false,
  reason,
  tenantId,
  contractVersion: 1
});

export const requireCloudSnapshotContract = (snapshotContract) => {
  if (snapshotContract?.supported === true) return snapshotContract;
  const error = new Error('CLOUD_SNAPSHOT_CONTRACT_UNAVAILABLE');
  error.code = 'CLOUD_SNAPSHOT_CONTRACT_UNAVAILABLE';
  error.retryable = false;
  error.snapshotContractReason = snapshotContract?.reason || 'snapshot_negotiation_unavailable';
  throw error;
};

/**
 * Negotiate the additive keyset snapshot family once for a tenant/device
 * context. The result is only a capability hint; each page RPC still
 * authenticates and authorizes its own request.
 */
export const negotiateCloudSnapshotContract = async ({
  client,
  authArgs,
  actorHandle = null,
  force = false
} = {}) => {
  if (!client?.rpc || !isRecord(authArgs) || !hasText(authArgs.p_license_key)
    || !hasText(authArgs.p_device_fingerprint) || !hasText(authArgs.p_security_token)) {
    throw new Error('CLOUD_SYNC_PROTOCOL_CLIENT_INVALID');
  }

  const cacheKey = snapshotCapabilityCacheKey(authArgs);
  const cached = snapshotCapabilityCache.get(cacheKey);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.value;

  actorHandle?.assertCurrent?.();
  const requestedCapabilities = [...CLOUD_SYNC_CAPABILITIES, CLOUD_SNAPSHOT_KEYSET_CAPABILITY];
  const { data, error } = await client.rpc(CLOUD_SNAPSHOT_CONTRACT_RPC, {
    ...authArgs,
    p_requested_contract: CLOUD_SNAPSHOT_CONTRACT_VERSION
  });
  actorHandle?.assertCurrent?.();

  let result;
  if (error) {
    if (isUnavailableRpcError(error, CLOUD_SNAPSHOT_CONTRACT_RPC)) {
      result = unsupportedSnapshotContract('contract_discovery_unavailable');
    } else if (isCloudClientUpdateRequired(error)) {
      reportUpdateRequired('snapshot');
      throw makeUpdateRequiredError('snapshot', error);
    } else {
      throw error;
    }
  } else {
    const contract = parseJson(data, 'CLOUD_SYNC_PROTOCOL_INVALID_DISCOVERY');
    if (!isRecord(contract)) throw makeUpdateRequiredError('snapshot');
    if (contract.contract_version !== CLOUD_SNAPSHOT_CONTRACT_VERSION
      || contract.contract_kind !== 'SNAPSHOT_READ_ONLY'
      || !hasText(contract.tenant_id)) {
      throw makeUpdateRequiredError('snapshot');
    } else if (contract.server_status !== 'SUPPORTED') {
      throw makeUpdateRequiredError('snapshot');
    } else {
      const endpoints = Array.isArray(contract.endpoints) ? contract.endpoints : [];
      const families = Array.isArray(contract.endpoint_families) ? contract.endpoint_families : [];
      const hasAllEndpoints = Object.entries(SNAPSHOT_ENDPOINTS).every(([endpoint, family]) => (
        endpoints.includes(endpoint) && families.includes(family)
      ));
      const capabilities = Array.isArray(contract.capabilities) ? contract.capabilities : [];
      if (requestedCapabilities.some((capability) => !capabilities.includes(capability)) || !hasAllEndpoints) {
        reportUpdateRequired('snapshot');
        throw makeUpdateRequiredError('snapshot');
      }
      result = {
        supported: true,
        reason: null,
        tenantId: contract.tenant_id,
        contractVersion: CLOUD_SNAPSHOT_CONTRACT_VERSION,
        capabilities: capabilities.filter((capability) => {
          const optionalEndpoint = Object.values(OPTIONAL_SNAPSHOT_ENDPOINTS)
            .find((candidate) => candidate.capability === capability);
          return !optionalEndpoint || endpoints.some((endpoint) => (
            OPTIONAL_SNAPSHOT_ENDPOINTS[endpoint]?.capability === capability
              && families.includes(optionalEndpoint.family)
          ));
        }),
        endpoints: [...endpoints],
        endpointFamilies: [...families],
        syncContract: {
          contract_version: CLOUD_SYNC_CONTRACT_VERSION,
          capabilities: requestedCapabilities
        }
      };
    }
  }

  if (snapshotCapabilityCache.size > 100) snapshotCapabilityCache.clear();
  snapshotCapabilityCache.set(cacheKey, { value: result, expiresAt: Date.now() + SNAPSHOT_CAPABILITY_TTL_MS });
  return result;
};

/** Dispatch a page only after the endpoint and snapshot capability were advertised. */
export const callCloudSnapshotRpc = async ({
  client,
  rpcName,
  family,
  authArgs,
  params = {},
  snapshotContract,
  usesV2Envelope = false,
  actorHandle = null
} = {}) => {
  const optionalEndpoint = OPTIONAL_SNAPSHOT_ENDPOINTS[rpcName];
  const endpointWasNegotiated = snapshotContract?.endpoints?.includes(rpcName)
    && (!optionalEndpoint || snapshotContract.capabilities?.includes(optionalEndpoint.capability));
  if (!client?.rpc || !isRecord(authArgs) || !snapshotContract?.supported
    || !endpointWasNegotiated
    || !snapshotContract.endpointFamilies?.includes(family)) {
    throw new Error('CLOUD_SNAPSHOT_CONTRACT_NOT_NEGOTIATED');
  }
  actorHandle?.assertCurrent?.();
  const rpcArgs = {
    ...params,
    ...authArgs,
    ...(usesV2Envelope ? { p_sync_contract: snapshotContract.syncContract } : {})
  };
  const { data, error } = await client.rpc(rpcName, rpcArgs);
  actorHandle?.assertCurrent?.();
  if (error) {
    if (isUnavailableRpcError(error, rpcName) || isCloudClientUpdateRequired(error)) {
      reportUpdateRequired(family);
      throw makeUpdateRequiredError(family, error);
    }
    throw error;
  }

  const rawPayload = parseJson(data, 'CLOUD_SYNC_PROTOCOL_INVALID_JSON');
  if (!usesV2Envelope) {
    if (!isRecord(rawPayload)) throw new Error('CLOUD_SNAPSHOT_RESPONSE_INVALID');
    actorHandle?.assertCurrent?.();
    return rawPayload;
  }

  const validated = validateCloudSyncV2Envelope(rawPayload, {
    expectedTenantId: snapshotContract.tenantId,
    expectedEndpoint: rpcName,
    expectedFamily: family
  });
  actorHandle?.assertCurrent?.();
  return validated;
};

// Explicit counterparts preserve the deployed v1 signatures (most have no suffix).
const LEGACY_RPC_NAMES = Object.freeze({
  pos_upsert_customer_v2: 'pos_upsert_customer',
  pos_delete_customer_v2: 'pos_delete_customer',
  pos_migrate_local_customers_v2: 'pos_migrate_local_customers',
  pos_pull_customers_snapshot_v2: 'pos_pull_customers_snapshot',
  pos_pull_customer_changes_v2: 'pos_pull_customer_changes',
  pos_get_customer_credit_summary_v2: 'pos_get_customer_credit_summary',
  pos_pull_customer_credit_snapshot_v2: 'pos_pull_customer_credit_snapshot',
  pos_pull_customer_credit_changes_v2: 'pos_pull_customer_credit_changes',
  pos_record_customer_payment_v2: 'pos_record_customer_payment',
  pos_execute_financial_operation_v2: 'pos_execute_financial_operation_v1',
  pos_get_financial_operation_receipt_v2: 'pos_get_financial_operation_receipt'
});

const resumeCompatibleFamily = async (family, licenseKey, actorHandle, contractVersion) => {
  let resumed = true;
  try {
    await syncOutboxService.resumeUpdateRequired(family, { licenseKey });
  } catch {
    // Preserve paused rows if local maintenance is unavailable.
    resumed = false;
  }
  actorHandle?.assertCurrent?.();
  if (resumed) reportCompatible(family, contractVersion);
};

export const callCloudSyncV2Rpc = (options) => callNegotiatedRpc(options);
export const callCloudSyncRpc = (options) => callNegotiatedRpc(options, true);


// A fixed writer with no legacy map and no fallback. The authenticated
// wrapper itself enforces enrollment and exact generation/K/H/digest.
export const executeCloudEcommerceAuthorityRpc = ({ client, authArgs, orderId, generation, intent,
  actorHandle, beforeFinancialDispatch, onValidatedFinancialResponse }) => callNegotiatedRpc({
  client, authArgs, rpcName: 'ecommerce_execute_pos_cloud_authority_v1',
  family: 'financial_operations',
  params: { p_order_id: orderId, p_generation: generation, p_financial_key: intent.idempotencyKey,
    p_request_hash: intent.requestHash, p_request: intent.requestPayload,
    p_operation_type: intent.operationType },
  expectedIdempotencyKey: intent.idempotencyKey, expectedRequestHash: intent.requestHash,
  actorHandle, beforeFinancialDispatch, onValidatedFinancialResponse
}, false);
