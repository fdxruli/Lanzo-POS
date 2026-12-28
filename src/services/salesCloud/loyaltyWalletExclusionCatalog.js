import { callLoyaltySettingsRpc } from './loyaltyWalletRepository';
import { db, STORES } from '../db/dexie';
import { getActiveTenantRuntime } from '../db/tenantRuntimeRouter';
import {
  ACTOR_RUNTIME_ERROR_CODES,
  ActorRuntimeError,
  actorRuntimeController,
  isActorRuntimeError
} from '../auth/actorRuntimeController';
import { PRODUCT_SYNC_STATUS, isCatalogRecordReadyForCloud } from '../products/productConstants';

export const LOYALTY_EXCLUSION_ENTITY_TYPES = Object.freeze(['product', 'category', 'laboratory']);
export const LOYALTY_EXCLUSION_PAGE_SIZE_DEFAULT = 25;
export const LOYALTY_EXCLUSION_PAGE_SIZE_MAX = 50;
export const LOYALTY_EXCLUSION_IDS_MAX = 500;
export const LOYALTY_EXCLUSION_FILTER_ID_MAX_BYTES = 2048;

const POLICY_FIELDS = Object.freeze({
  product: 'excluded_product_ids',
  category: 'excluded_category_ids',
  laboratory: 'excluded_laboratory_ids'
});
const CATALOG_STATES = new Set(['active', 'inactive', 'archived']);
const RESOLUTION_STATES = new Set([
  ...CATALOG_STATES, 'unknown', 'pending_sync', 'sync_conflict', 'local_only'
]);
const SERVER_ERROR_CODES = Object.freeze([
  'POS_PERMISSION_DENIED',
  'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED',
  'LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID',
  'LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID',
  'LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE',
  'LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT',
  'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID',
  'LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID',
  'LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID',
  'LOYALTY_EXCLUSION_REFERENCE_INVALID',
  'LOYALTY_EXCLUSION_DUPLICATE',
  'LOYALTY_POLICY_VERSION_CONFLICT'
]);

const createCatalogError = (code, message = code) => Object.assign(new Error(message), { code });
const isAbortError = (error, signal) => signal?.aborted || error?.name === 'AbortError'
  || isActorRuntimeError(error) || error?.message?.includes('ACTOR_CONTEXT_STALE');

const assertEntityType = (entityType) => {
  if (!LOYALTY_EXCLUSION_ENTITY_TYPES.includes(entityType)) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Tipo de entidad no admitido.');
  }
};

const assertLicenseKey = (licenseKey) => {
  if (typeof licenseKey !== 'string' || !licenseKey.trim()) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Falta el contexto de licencia POS.');
  }
};

const assertSignalCurrent = (signal) => {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  throw createCatalogError('AbortError', 'La consulta fue cancelada.');
};

const assertActorHandleCurrent = (actorHandle) => {
  try {
    return actorHandle.assertCurrent('settings_controls');
  } catch (error) {
    if (error?.code === ACTOR_RUNTIME_ERROR_CODES.TENANT_MISMATCH) {
      throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
        reason: 'actor_tenant_changed',
        cause: error
      });
    }
    throw error;
  }
};

const callExclusionRpc = async (args, unavailableCode) => {
  try {
    return await callLoyaltySettingsRpc(args);
  } catch (error) {
    assertSignalCurrent(args.signal);
    assertActorHandleCurrent(args.actorHandle);
    if (isAbortError(error, args.signal) || isActorRuntimeError(error)) throw error;
    const message = String(error?.message || '');
    const domainCode = SERVER_ERROR_CODES.find((code) => message.includes(code));
    if (domainCode) throw createCatalogError(domainCode, domainCode);
    if (error?.code === 'P0001') throw error;
    throw Object.assign(createCatalogError(unavailableCode, unavailableCode), { cause: error });
  }
};

const toSqlCursorScope = (scope) => ({
  entity_type: scope.entityType,
  query: scope.query,
  category_id: scope.categoryId,
  laboratory_id: scope.laboratoryId,
  status: scope.status
});

const matchesSqlCursorScope = (candidate, scope) => Boolean(candidate && typeof candidate === 'object'
  && !Array.isArray(candidate)
  && candidate.entity_type === scope.entityType
  && candidate.query === scope.query
  && candidate.category_id === scope.categoryId
  && candidate.laboratory_id === scope.laboratoryId
  && candidate.status === scope.status);

const normalizeCursor = (cursor, scope) => {
  if (cursor === null || cursor === undefined) return null;
  if (typeof cursor !== 'object' || Array.isArray(cursor)
      || typeof cursor.sortName !== 'string' || !cursor.sortName
      || typeof cursor.id !== 'string' || !cursor.id) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Cursor de catálogo inválido.');
  }
  // Cursor positions are only meaningful when the caller can prove their full
  // search scope. Legacy unscoped cursors restart at the first page.
  if (cursor.scope === undefined) {
    return null;
  }
  if (!cursor.scope || typeof cursor.scope !== 'object' || Array.isArray(cursor.scope)
      || typeof cursor.scope.entityType !== 'string' || typeof cursor.scope.query !== 'string'
      || !(cursor.scope.categoryId === null || typeof cursor.scope.categoryId === 'string')
      || !(cursor.scope.laboratoryId === null || typeof cursor.scope.laboratoryId === 'string')
      || !(cursor.scope.status === null || typeof cursor.scope.status === 'string')) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Alcance de cursor inválido.');
  }
  const matchesScope = cursor.scope.entityType === scope.entityType
    && cursor.scope.query === scope.query
    && cursor.scope.categoryId === scope.categoryId
    && cursor.scope.laboratoryId === scope.laboratoryId
    && cursor.scope.status === scope.status;
  if (!matchesScope) return null;
  return { sort_name: cursor.sortName, id: cursor.id, scope: toSqlCursorScope(scope) };
};

const normalizeCatalogFilterId = (value, fieldName) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !value || value.trim() !== value
      || value.length > LOYALTY_EXCLUSION_FILTER_ID_MAX_BYTES
      || new TextEncoder().encode(value).byteLength > LOYALTY_EXCLUSION_FILTER_ID_MAX_BYTES) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', `Filtro ${fieldName} inválido.`);
  }
  return value;
};

const toCatalogItem = (entityType, item) => {
  if (!item || typeof item.id !== 'string' || !item.id
      || typeof item.name !== 'string' || !item.name || !CATALOG_STATES.has(item.status)) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_RESPONSE_INVALID');
  }
  const selectable = item.status === 'active' && item.selectable === true;
  const base = { id: item.id, name: item.name, status: item.status, selectable };
  if (entityType === 'laboratory') {
    return {
      ...base,
      matchedAlias: typeof item.matched_alias === 'string' && item.matched_alias ? item.matched_alias : null
    };
  }
  if (entityType !== 'product') return base;
  const relation = (value) => (value && typeof value.id === 'string' && typeof value.name === 'string'
    ? { id: value.id, name: value.name, status: CATALOG_STATES.has(value.status) ? value.status : 'unknown' }
    : null);
  return {
    ...base,
    barcode: typeof item.barcode === 'string' && item.barcode ? item.barcode : null,
    sku: typeof item.sku === 'string' && item.sku ? item.sku : null,
    matchedAlias: typeof item.matched_alias === 'string' && item.matched_alias ? item.matched_alias : null,
    activeSubstance: typeof item.active_substance === 'string' && item.active_substance ? item.active_substance : null,
    presentation: typeof item.presentation === 'string' && item.presentation ? item.presentation : null,
    category: relation(item.category),
    laboratory: relation(item.laboratory)
  };
};

/**
 * Search the authorized Cloud catalog using keyset pagination.
 * The returned IDs are canonical IDs from the server catalog. Empty query
 * returns a bounded alphabetical page and never triggers an implicit full load.
 */
export const searchLoyaltyExclusionCatalog = async ({
  licenseKey,
  entityType,
  query = '',
  cursor = null,
  pageSize = LOYALTY_EXCLUSION_PAGE_SIZE_DEFAULT,
  categoryId = null,
  laboratoryId = null,
  status = null,
  actorHandle = null,
  signal = null
} = {}) => {
  assertLicenseKey(licenseKey);
  assertEntityType(entityType);
  const stableActorHandle = actorHandle ?? actorRuntimeController.capture('settings_controls');
  if (typeof query !== 'string' || query.length > 120 || !Number.isInteger(pageSize)
      || pageSize < 1 || pageSize > LOYALTY_EXCLUSION_PAGE_SIZE_MAX) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Parámetros de búsqueda inválidos.');
  }
  const normalizedQuery = query.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').trim();
  if (normalizedQuery && normalizedQuery.length < 3) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT', 'La búsqueda necesita al menos tres caracteres.');
  }
  const normalizedCategoryId = normalizeCatalogFilterId(categoryId, 'categoryId');
  const normalizedLaboratoryId = normalizeCatalogFilterId(laboratoryId, 'laboratoryId');
  if (status !== null && status !== undefined && !CATALOG_STATES.has(status)) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID', 'Filtro de estado inválido.');
  }
  if (entityType !== 'product' && (normalizedCategoryId !== null || normalizedLaboratoryId !== null)) {
    throw createCatalogError('LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID',
      'Los filtros de categoría y laboratorio solo aplican a productos.');
  }
  const searchScope = {
    entityType,
    query,
    categoryId: normalizedCategoryId,
    laboratoryId: normalizedLaboratoryId,
    status: status ?? null
  };
  const normalizedRequestCursor = normalizeCursor(cursor, searchScope);
  const cursorReset = cursor !== null && cursor !== undefined && normalizedRequestCursor === null;
  assertSignalCurrent(signal);
  assertActorHandleCurrent(stableActorHandle);

  try {
    const response = await callExclusionRpc({
      rpcName: 'pos_loyalty_search_exclusion_catalog_v1',
      licenseKey,
      actorHandle: stableActorHandle,
      signal,
      params: {
        p_entity_type: entityType,
        p_query: query,
        p_page_size: pageSize,
        p_cursor: normalizedRequestCursor,
        p_category_id: normalizedCategoryId,
        p_laboratory_id: normalizedLaboratoryId,
        p_status: status ?? null
      }
    }, 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE');
    assertResolutionContextCurrent(signal, stableActorHandle);
    if (response?.success !== true || response?.entity_type !== entityType
        || !Array.isArray(response.items) || response.items.length > pageSize
        || (response.next_cursor !== null && response.next_cursor !== undefined
          && (typeof response.next_cursor?.sort_name !== 'string' || !response.next_cursor.sort_name
            || typeof response.next_cursor?.id !== 'string' || !response.next_cursor.id
            || !matchesSqlCursorScope(response.next_cursor?.scope, searchScope)))
        || (response.has_more === true && !response.next_cursor)) {
      throw createCatalogError(response?.code || 'LOYALTY_EXCLUSION_CATALOG_RESPONSE_INVALID');
    }
    const result = {
      source: 'cloud',
      verified: true,
      entityType,
      query,
      pageSize,
      filters: {
        categoryId: normalizedCategoryId,
        laboratoryId: normalizedLaboratoryId,
        status: status ?? null
      },
      cursorReset,
      items: response.items.map((item) => toCatalogItem(entityType, item)),
      hasMore: response.has_more === true,
      nextCursor: response.next_cursor
        ? { sortName: response.next_cursor.sort_name, id: response.next_cursor.id, scope: searchScope }
        : null
    };
    assertResolutionContextCurrent(signal, stableActorHandle);
    return result;
  } catch (error) {
    if (isAbortError(error, signal) || isActorRuntimeError(error)) throw error;
    if (error?.code === 'LOYALTY_EXCLUSION_CATALOG_RESPONSE_INVALID'
        || SERVER_ERROR_CODES.includes(error?.code) || error?.code === 'P0001') throw error;
    throw Object.assign(error instanceof Error ? error : new Error('LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE'), {
      code: error?.code || 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE'
    });
  }
};

const validateIdsByType = (idsByType = {}) => {
  if (!idsByType || typeof idsByType !== 'object' || Array.isArray(idsByType)) {
    throw createCatalogError('LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID');
  }
  const normalized = {};
  for (const entityType of LOYALTY_EXCLUSION_ENTITY_TYPES) {
    const ids = idsByType[entityType] ?? [];
    if (!Array.isArray(ids) || ids.length > LOYALTY_EXCLUSION_IDS_MAX
        || ids.some((id) => typeof id !== 'string' || !id.trim())) {
      throw createCatalogError('LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID', 'Las referencias deben ser IDs de texto y no exceder 500 por tipo.');
    }
    normalized[entityType] = ids;
  }
  return normalized;
};

const localUnverifiedState = (record) => {
  if (!record) return 'unknown';
  if (record.syncStatus === PRODUCT_SYNC_STATUS.CONFLICT || record.conflictReason) return 'sync_conflict';
  if (record.pendingOperationId || record.deletionPending || record.syncStatus === PRODUCT_SYNC_STATUS.PENDING) return 'pending_sync';
  if (record.syncStatus === PRODUCT_SYNC_STATUS.ERROR) return 'sync_conflict';
  if (record.syncStatus === PRODUCT_SYNC_STATUS.LOCAL) return 'local_only';
  return 'unknown';
};

const assertResolutionContextCurrent = (signal, actorHandle) => {
  assertSignalCurrent(signal);
  assertActorHandleCurrent(actorHandle);
};

const sameTenantRuntime = (left, right) => Boolean(left && right
  && left.opaqueId === right.opaqueId
  && left.databaseName === right.databaseName
  && left.generation === right.generation);

const captureLocalTenantAuthority = (actorHandle, signal) => {
  assertResolutionContextCurrent(signal, actorHandle);
  const actor = assertActorHandleCurrent(actorHandle);
  const localRuntime = getActiveTenantRuntime();
  if (!sameTenantRuntime(actor?.tenant, localRuntime)) {
    throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
      reason: 'local_tenant_runtime_changed'
    });
  }
  return Object.freeze({ ...localRuntime });
};

const assertLocalTenantAuthorityCurrent = (actorHandle, localRuntime, signal) => {
  assertResolutionContextCurrent(signal, actorHandle);
  const actor = assertActorHandleCurrent(actorHandle);
  if (!sameTenantRuntime(actor?.tenant, localRuntime)
      || !sameTenantRuntime(getActiveTenantRuntime(), localRuntime)) {
    throw new ActorRuntimeError(ACTOR_RUNTIME_ERROR_CODES.CONTEXT_STALE, {
      reason: 'local_tenant_runtime_changed'
    });
  }
};

const readLocalResolutionEvidence = async (idsByType, licenseKey, actorHandle, signal) => {
  const unknownIds = Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => [entityType, new Set()]));
  for (const entityType of LOYALTY_EXCLUSION_ENTITY_TYPES) {
    for (const item of idsByType[entityType]) {
      if (item.status === 'unknown') unknownIds[entityType].add(item.storedId);
    }
  }
  if (!LOYALTY_EXCLUSION_ENTITY_TYPES.some((entityType) => unknownIds[entityType].size)) return {};
  const localRuntime = captureLocalTenantAuthority(actorHandle, signal);
  const assertLocalContext = () => assertLocalTenantAuthorityCurrent(actorHandle, localRuntime, signal);
  if (!db.isOpen()) {
    await db.open();
    assertLocalContext();
  }
  const [productRows, categoryRows, laboratoryRows] = await Promise.all([
    unknownIds.product.size ? db.table(STORES.MENU).bulkGet([...unknownIds.product]) : [],
    unknownIds.category.size ? db.table(STORES.CATEGORIES).bulkGet([...unknownIds.category]) : [],
    unknownIds.laboratory.size ? db.table(STORES.LABORATORIES).bulkGet([...unknownIds.laboratory]) : []
  ]);
  assertLocalContext();
  const allowedBusinessKeys = new Set([licenseKey, localRuntime.databaseName, localRuntime.opaqueId]);
  const belongsToCurrentLocalTenant = (record) => {
    if (!record) return false;
    if (!Object.prototype.hasOwnProperty.call(record, 'businessKey') || record.businessKey === null
        || record.businessKey === undefined || record.businessKey === '') return true;
    return typeof record.businessKey === 'string' && allowedBusinessKeys.has(record.businessKey);
  };
  const records = {
    product: new Map([...unknownIds.product].map((id, index) => [id, belongsToCurrentLocalTenant(productRows[index]) ? productRows[index] : null])),
    category: new Map([...unknownIds.category].map((id, index) => [id, belongsToCurrentLocalTenant(categoryRows[index]) ? categoryRows[index] : null])),
    laboratory: new Map([...unknownIds.laboratory].map((id, index) => [id, belongsToCurrentLocalTenant(laboratoryRows[index]) ? laboratoryRows[index] : null]))
  };

  // Laboratory synchronization records an explicit clientIds alias when Cloud
  // accepts a Local identity. Read that small catalog once; never infer aliases
  // from a similar name.
  if ([...unknownIds.laboratory].some((id) => !records.laboratory.get(id))) {
    const localLaboratories = await db.table(STORES.LABORATORIES).toArray();
    assertLocalContext();
    for (const id of unknownIds.laboratory) {
      if (records.laboratory.get(id)) continue;
      const canonical = localLaboratories.find((row) => belongsToCurrentLocalTenant(row)
        && Array.isArray(row.clientIds) && row.clientIds.includes(id));
      if (canonical) records.laboratory.set(id, canonical);
    }
  }
  return records;
};

const toResolvedItem = (storedId, item, overrides = {}) => {
  const status = RESOLUTION_STATES.has(item?.status) ? item.status : 'unknown';
  return {
    storedId,
    canonicalId: typeof item?.canonical_id === 'string' ? item.canonical_id : null,
    name: typeof item?.name === 'string' ? item.name : null,
    status,
    eligibleForNewExclusion: item?.selectable === true && status === 'active',
    identitySource: item?.identity_source || (status === 'active' || status === 'inactive' || status === 'archived' ? 'cloud' : 'unverified'),
    reason: item?.reason || (status === 'unknown' ? 'cloud_identity_not_found' : null),
    ...overrides
  };
};

const normalizeResolutionResponse = (response, idsByType) => {
  if (response?.success !== true || !response.items_by_type || typeof response.items_by_type !== 'object') {
    throw createCatalogError(response?.code || 'LOYALTY_EXCLUSION_RESOLUTION_RESPONSE_INVALID');
  }
  return Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => {
    const rows = response.items_by_type[POLICY_FIELDS[entityType]];
    if (!Array.isArray(rows) || rows.length !== idsByType[entityType].length) {
      throw createCatalogError('LOYALTY_EXCLUSION_RESOLUTION_RESPONSE_INVALID');
    }
    return [entityType, rows.map((item, index) => {
      if (item?.id !== idsByType[entityType][index]
          || (!CATALOG_STATES.has(item?.status) && item?.status !== 'unknown')
          || (item.status === 'unknown'
            && (item.canonical_id !== null || item.name !== null || item.selectable === true))
          || (CATALOG_STATES.has(item.status)
            && (item.canonical_id !== item.id || typeof item.name !== 'string'))) {
        throw createCatalogError('LOYALTY_EXCLUSION_RESOLUTION_RESPONSE_INVALID');
      }
      return toResolvedItem(item.id, item);
    })];
  }));
};

/**
 * Resolve stored exclusions without rewriting them. Cloud is authoritative;
 * Local reads only label pending/conflicted IDs and verify explicit sync aliases.
 */
export const resolveLoyaltyExclusions = async ({
  licenseKey,
  idsByType = {},
  actorHandle = null,
  signal = null
} = {}) => {
  assertLicenseKey(licenseKey);
  const stableActorHandle = actorHandle ?? actorRuntimeController.capture('settings_controls');
  const normalizedIds = validateIdsByType(idsByType);
  assertSignalCurrent(signal);
  assertActorHandleCurrent(stableActorHandle);
  const request = Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => [
    POLICY_FIELDS[entityType], normalizedIds[entityType]
  ]));
  const response = await callExclusionRpc({
    rpcName: 'pos_loyalty_resolve_exclusions_v1',
    licenseKey,
    actorHandle: stableActorHandle,
    signal,
    params: { p_exclusions: request }
  }, 'LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE');
  assertResolutionContextCurrent(signal, stableActorHandle);
  const itemsByType = normalizeResolutionResponse(response, normalizedIds);

  let localEvidence = {};
  try {
    localEvidence = await readLocalResolutionEvidence(itemsByType, licenseKey, stableActorHandle, signal);
  } catch (error) {
    // Re-check authority even when Dexie rejects. A stale table handle or a
    // tenant switch must not be downgraded to unavailable Local evidence.
    assertResolutionContextCurrent(signal, stableActorHandle);
    if (isAbortError(error, signal) || isActorRuntimeError(error)) throw error;
  }
  // Local reads are best effort, but a cancellation or actor switch that
  // happens as the promise settles must never produce a stale resolution.
  assertResolutionContextCurrent(signal, stableActorHandle);
  const aliases = [];
  const aliasPositionByType = Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => [entityType, 0]));
  for (const entityType of LOYALTY_EXCLUSION_ENTITY_TYPES) {
    for (const [storedIndex, item] of itemsByType[entityType].entries()) {
      if (item.status !== 'unknown') continue;
      const local = localEvidence[entityType]?.get(item.storedId) || null;
      if (local?.id && local.id !== item.storedId && Array.isArray(local.clientIds)
          && local.clientIds.includes(item.storedId) && isCatalogRecordReadyForCloud(local)) {
        aliases.push({
          entityType,
          storedIndex,
          storedId: item.storedId,
          canonicalId: local.id,
          canonicalIndex: aliasPositionByType[entityType]++
        });
        continue;
      }
      item.status = localUnverifiedState(local);
      item.reason = item.status === 'unknown' ? 'cloud_identity_not_found' : item.status;
    }
  }

  if (aliases.length) {
    const canonicalIds = Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => [entityType, []]));
    for (const alias of aliases) canonicalIds[alias.entityType].push(alias.canonicalId);
    const canonicalResponse = await callExclusionRpc({
      rpcName: 'pos_loyalty_resolve_exclusions_v1',
      licenseKey,
      actorHandle: stableActorHandle,
      signal,
      params: {
        p_exclusions: Object.fromEntries(LOYALTY_EXCLUSION_ENTITY_TYPES.map((entityType) => [
          POLICY_FIELDS[entityType], canonicalIds[entityType]
        ]))
      }
    }, 'LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE');
    assertResolutionContextCurrent(signal, stableActorHandle);
    const resolvedCanonicals = normalizeResolutionResponse(canonicalResponse, canonicalIds);
    for (const alias of aliases) {
      const canonical = resolvedCanonicals[alias.entityType][alias.canonicalIndex];
      const original = itemsByType[alias.entityType][alias.storedIndex];
      if (!original || canonical.status === 'unknown') continue;
      Object.assign(original, {
        canonicalId: canonical.canonicalId,
        name: canonical.name,
        status: canonical.status,
        eligibleForNewExclusion: false,
        identitySource: 'verified_local_alias',
        reason: null
      });
    }
  }

  assertResolutionContextCurrent(signal, stableActorHandle);
  return { source: 'cloud', verified: true, itemsByType };
};
