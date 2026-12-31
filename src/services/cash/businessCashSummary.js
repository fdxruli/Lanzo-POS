import { Money } from '../../utils/moneyMath';
import { getBusinessInstantStatus } from '../../utils/businessTime';
import { resolveExpectedCashAmount } from '../cajaProjection';
import { areCashStationsEquivalent, isCanonicalCashStation, isLocalStationKey } from './cashStation';

const OPEN_STATUSES = new Set(['open', 'abierta']);
const CLOSED_STATUSES = new Set(['closed', 'cerrada']);
const CANCELLED_STATUSES = new Set(['cancelled', 'canceled', 'cancelada', 'cancelado']);
const HOUR_MS = 60 * 60 * 1000;
export const CASH_SESSION_AGE_THRESHOLDS_HOURS = Object.freeze({
  warning: 12,
  important: 24,
  review: 72
});

export const canShowBusinessCashSummary = ({
  isCloudCash = false,
  isReadOnly = false,
  cashActor = null,
  adminOpenSessions = null
} = {}) => Boolean(
  isCloudCash &&
  !isReadOnly &&
  !cashActor?.isStaff &&
  Array.isArray(adminOpenSessions)
);

const normalizedSessionStatus = (value) => {
  const status = String(value ?? '').trim().toLowerCase();
  if (OPEN_STATUSES.has(status)) return 'open';
  if (CLOSED_STATUSES.has(status)) return 'closed';
  if (CANCELLED_STATUSES.has(status)) return 'cancelled';
  return status || null;
};

const sessionStatusEvidence = (session = {}) => {
  const values = ['status', 'estado']
    .map((key) => session?.[key])
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(normalizedSessionStatus);
  if (values.length === 0) return { status: null, valid: false, conflict: false };
  const status = values[0];
  const conflict = values.some((value) => value !== status);
  return {
    status,
    valid: !conflict && (status === 'open' || status === 'closed' || status === 'cancelled'),
    conflict
  };
};

const amountOf = (session, cloudKey, localKey) => (
  session?.[cloudKey] ?? session?.[localKey] ?? 0
);

const firstSafeLabel = (...values) => values.find((value) => (
  typeof value === 'string' && value.trim()
))?.trim() || null;

/**
 * Only server-provided human-readable names are suitable for an operational
 * report. UUIDs, fingerprints, actor keys and local cache keys are never
 * rendered as station labels.
 */
export const getCashSessionStationLabel = (session = {}) => (
  firstSafeLabel(
    session.station_name,
    session.stationName,
    session.device_name,
    session.deviceName,
    session.openedByDeviceName,
    session.opened_by_device_name,
    session.openingDeviceName,
    session.opening_device_name,
    session.metadata?.station_name,
    session.metadata?.stationName,
    session.metadata?.device_name,
    session.metadata?.deviceName,
    session.metadata?.opened_by_device_name,
    session.metadata?.openedByDeviceName,
    session.metadata?.opening_device_name,
    session.metadata?.openingDeviceName
  ) || (
    [session.cashStationId, session.cash_station_id, session.localStationKey, session.local_station_key,
      session.metadata?.cashStationId, session.metadata?.cash_station_id]
      .some((identity) => isCanonicalCashStation(identity) || isLocalStationKey(identity))
      ? 'Estación identificada · sin nombre personalizado'
      : 'Estación no verificada'
  )
);

export const isOpenBusinessCashSession = (session = {}) => {
  const status = sessionStatusEvidence(session);
  return Boolean(session)
    && status.status === 'open'
    && status.valid
    && !session.deleted_at
    && !session.deletedAt
    && session.is_deleted !== true
    && session.isDeleted !== true;
};

export const isStaffCashSession = (session = {}) => (
  String(session.device_role ?? session.deviceRole ?? '').toLowerCase() === 'staff' ||
  Boolean(session.staff_user_id ?? session.staffUserId) ||
  String(session.actor_key ?? session.actorKey ?? '').startsWith('staff:')
);

const sessionKey = (session, index) => String(session?.id || session?.cash_session_id || `unidentified-${index}`);
const presentAliasValues = (session, keys) => keys
  .map((key) => session?.[key])
  .filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
  .map((value) => String(value).trim());
const aliasesAgree = (session, keys, equivalent = (left, right) => left === right) => {
  const values = presentAliasValues(session, keys);
  return values.every((value) => equivalent(values[0], value));
};
const canonicalSessionId = (session) => {
  const id = presentAliasValues(session, ['id', 'cash_session_id']);
  return id.length > 0 && id.every((value) => value === id[0]) && id[0] ? id[0] : null;
};
const sessionStationAliases = (session = {}) => [
  session.cash_station_id,
  session.cashStationId,
  session.resolved_cash_station_id,
  session.resolvedCashStationId,
  session.cash_station?.id,
  session.cashStation?.id,
  session.metadata?.cash_station_id,
  session.metadata?.cashStationId,
  session.metadata?.resolved_cash_station_id,
  session.metadata?.resolvedCashStationId,
  session.metadata?.cash_station?.id,
  session.metadata?.cashStation?.id
].filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
  .map((value) => String(value).trim());
const sessionActorKey = (session = {}) => (
  session.actor_key ?? session.actorKey ?? session.staff_user_id ?? session.staffUserId ?? null
);
const sessionStationId = (session = {}) => sessionStationAliases(session)[0] ?? null;
const stationAliasesAgree = (session = {}) => {
  const stations = sessionStationAliases(session);
  return stations.length > 0
    && stations.every((station) => isCanonicalCashStation(station)
      && areCashStationsEquivalent(stations[0], station));
};
const hasExplicitIdentityConflict = (session = {}) => {
  const status = presentAliasValues(session, ['status', 'estado']).map(normalizedSessionStatus);
  const actor = presentAliasValues(session, ['actor_key', 'actorKey']);
  const station = sessionStationAliases(session);
  const license = presentAliasValues(session, ['license_id', 'licenseId']);
  const role = presentAliasValues(session, ['device_role', 'deviceRole']).map((value) => value.toLowerCase());
  const explicitActorKey = session.actor_key ?? session.actorKey ?? null;
  const staffIds = presentAliasValues(session, ['staff_user_id', 'staffUserId']);
  const closingActors = presentAliasValues(session, ['closed_by_actor_key', 'closedByActorKey']);
  const staffRoleContradiction = role.some((value) => ['staff', 'admin', 'owner'].includes(value))
    && explicitActorKey
    && role.some((value) => value === 'staff') !== String(explicitActorKey).startsWith('staff:');
  const actorStaffIdContradiction = String(explicitActorKey || '').startsWith('staff:')
    && staffIds.some((staffId) => staffId !== String(explicitActorKey).slice('staff:'.length));
  return !aliasesAgree(session, ['id', 'cash_session_id'])
    || !aliasesAgree(session, ['status', 'estado'], (left, right) => normalizedSessionStatus(left) === normalizedSessionStatus(right))
    || !aliasesAgree(session, ['actor_key', 'actorKey'])
    || !aliasesAgree(session, ['closed_by_actor_key', 'closedByActorKey'])
    || (station.length > 0 && !stationAliasesAgree(session))
    || !aliasesAgree(session, ['license_id', 'licenseId'])
    || !aliasesAgree(session, ['device_role', 'deviceRole'], (left, right) => left.toLowerCase() === right.toLowerCase())
    || status.length > 1 && status.some((value) => value !== status[0])
    || actor.length > 1 && actor.some((value) => value !== actor[0])
    || station.length > 1 && station.some((value) => !areCashStationsEquivalent(station[0], value))
    || license.length > 1 && license.some((value) => value !== license[0])
    || staffIds.length > 1 && staffIds.some((value) => value !== staffIds[0])
    || closingActors.length > 1 && closingActors.some((value) => value !== closingActors[0])
    || staffRoleContradiction
    || actorStaffIdContradiction;
};

const hasIdentityContradiction = (left = {}, right = {}) => (
  hasExplicitIdentityConflict(left)
  || hasExplicitIdentityConflict(right)
  || (canonicalSessionId(left) && canonicalSessionId(right)
    && canonicalSessionId(left) !== canonicalSessionId(right))
  || (sessionActorKey(left) && sessionActorKey(right) && sessionActorKey(left) !== sessionActorKey(right))
  || ((left.closed_by_actor_key ?? left.closedByActorKey)
    && (right.closed_by_actor_key ?? right.closedByActorKey)
    && (left.closed_by_actor_key ?? left.closedByActorKey) !== (right.closed_by_actor_key ?? right.closedByActorKey))
  || (sessionStationId(left) && sessionStationId(right)
    && sessionStationId(left) !== sessionStationId(right)
    && !areCashStationsEquivalent(sessionStationId(left), sessionStationId(right)))
  || ((left.license_id ?? left.licenseId) && (right.license_id ?? right.licenseId)
    && (left.license_id ?? left.licenseId) !== (right.license_id ?? right.licenseId))
);

const integrityIdentity = (session = {}) => {
  const id = canonicalSessionId(session);
  const actorKey = sessionActorKey(session);
  const stationId = sessionStationId(session);
  const licenseId = session.license_id ?? session.licenseId ?? null;
  const statusEvidence = sessionStatusEvidence(session);
  const status = statusEvidence.status;
  const expectedCash = resolveExpectedCashAmount(session);
  const deleted = Boolean(session.deleted_at || session.deletedAt || session.is_deleted === true || session.isDeleted === true);
  const identityValid = Boolean(id && actorKey && stationId && stationAliasesAgree(session)
    && status === 'open' && statusEvidence.valid && !deleted && !hasExplicitIdentityConflict(session));
  return {
    valid: identityValid && expectedCash.status === 'available',
    identityValid,
    id,
    actorKey: actorKey ? String(actorKey) : null,
    stationId: stationId ? String(stationId) : null,
    licenseId: licenseId ? String(licenseId) : null,
    status,
    expectedCash
  };
};

export const isReliableBusinessCashSessionIdentity = (session, licenseId = null) => {
  const identity = integrityIdentity(session);
  return identity.identityValid
    && (!licenseId || !identity.licenseId || identity.licenseId === String(licenseId));
};

const sessionVersionEvidence = (session = {}) => {
  const values = ['server_version', 'serverVersion']
    .map((key) => session?.[key])
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '');
  if (values.length === 0) return { status: 'absent', version: null };
  const versions = values.map((value) => {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const version = Number(String(value).trim());
    return Number.isSafeInteger(version) && version >= 0 ? version : null;
  });
  if (versions.some((version) => version === null)) return { status: 'invalid', version: null };
  if (versions.some((version) => version !== versions[0])) return { status: 'conflicting', version: null };
  return { status: 'valid', version: versions[0] };
};

const versionEvidenceKey = (session) => {
  const evidence = sessionVersionEvidence(session);
  return evidence.status === 'valid' ? `valid:${evidence.version}` : evidence.status;
};

const hasUnusableVersionEvidence = (session) => {
  const status = sessionVersionEvidence(session).status;
  return status === 'invalid' || status === 'conflicting';
};

const stableSnapshotValue = (value, seen = new WeakSet()) => {
  if (value === null) return 'null';
  if (typeof value !== 'object') {
    if (typeof value === 'bigint') return `${value}n`;
    return JSON.stringify(value) ?? `${typeof value}:${String(value)}`;
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  const result = Array.isArray(value)
    ? `[${value.map((entry) => stableSnapshotValue(entry, seen)).join(',')}]`
    : `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableSnapshotValue(value[key], seen)}`
    )).join(',')}}`;
  seen.delete(value);
  return result;
};

const chooseDeterministicSnapshot = (snapshots) => snapshots
  .map((snapshot) => ({ snapshot, key: stableSnapshotValue(snapshot) }))
  .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))[0]?.snapshot ?? null;

const expectedCashEvidenceKey = (session) => {
  const expectedCash = resolveExpectedCashAmount(session);
  return expectedCash.status === 'available'
    ? `available:${Money.toExactString(expectedCash.amount)}`
    : `${expectedCash.status}:${expectedCash.reason || ''}`;
};

/** Resolve every snapshot of one canonical session together, before version precedence can discard evidence. */
const resolveCashSessionSnapshotGroup = (snapshots = [], {
  cashAuthority = 'cloud',
  resolveClosedReceiptEvidence = null
} = {}) => {
  const rows = snapshots.filter(Boolean);
  if (rows.length === 0) return null;

  const deterministicFallback = chooseDeterministicSnapshot(rows);
  let identityConflict = rows.some((session) => (
    Boolean(session?.cashIdentityConflict) || hasExplicitIdentityConflict(session)
  ));
  const versionConflict = rows.some((session) => (
    Boolean(session?.cashVersionConflict) || hasUnusableVersionEvidence(session)
  ));
  const preexistingConflict = rows.some((session) => session?.cashSnapshotConflict);
  const anyClosedSnapshot = rows.some((session) => sessionStatusEvidence(session).status === 'closed');
  const invalidStatusEvidence = rows.some((session) => !sessionStatusEvidence(session).valid);

  for (let left = 0; left < rows.length; left += 1) {
    for (let right = left + 1; right < rows.length; right += 1) {
      if (hasIdentityContradiction(rows[left], rows[right])) identityConflict = true;
    }
  }

  if (identityConflict || versionConflict || preexistingConflict) {
    const receiptEvidence = anyClosedSnapshot ? {
      status: 'conflicting',
      conflictFields: [
        ...(identityConflict ? ['identity'] : []),
        ...(versionConflict ? ['serverVersion'] : []),
        ...(preexistingConflict ? ['snapshot'] : [])
      ],
      incompleteFields: []
    } : null;
    return conflictingCashSnapshot(deterministicFallback, { identityConflict, versionConflict, receiptEvidence });
  }
  if (anyClosedSnapshot && invalidStatusEvidence) {
    return conflictingCashSnapshot(deterministicFallback, {
      clearExpected: false,
      receiptEvidence: { status: 'incomplete', conflictFields: [], incompleteFields: ['status'] }
    });
  }

  const versions = rows.map(sessionVersionEvidence);
  const allVersionsComparable = versions.every((evidence) => evidence.status === 'valid');
  const maximumVersion = allVersionsComparable
    ? versions.reduce((maximum, evidence) => Math.max(maximum, evidence.version), Number.NEGATIVE_INFINITY)
    : null;
  const candidates = allVersionsComparable
    ? rows.filter((_session, index) => versions[index].version === maximumVersion)
    : rows;
  const candidateStatuses = candidates.map((session) => sessionStatusEvidence(session).status);
  if (new Set(candidateStatuses).size > 1) {
    return conflictingCashSnapshot(deterministicFallback, {
      identityConflict: true,
      receiptEvidence: candidateStatuses.includes('closed') ? {
        status: 'conflicting', conflictFields: ['status'], incompleteFields: []
      } : null
    });
  }

  const amountEvidence = new Set(candidates.map(expectedCashEvidenceKey));
  if (amountEvidence.size !== 1) {
    return conflictingCashSnapshot(deterministicFallback, {
      receiptEvidence: candidateStatuses[0] === 'closed' ? {
        status: 'conflicting', conflictFields: ['expected'], incompleteFields: []
      } : null
    });
  }

  const receiptEvidence = candidateStatuses[0] === 'closed'
    ? resolveClosedReceiptEvidence?.(candidates, cashAuthority)
      || { status: 'incomplete', conflictFields: [], incompleteFields: ['receipt'] }
    : null;
  if (receiptEvidence?.status) {
    return conflictingCashSnapshot(deterministicFallback, { receiptEvidence, clearExpected: false });
  }

  if (allVersionsComparable) return chooseDeterministicSnapshot(candidates);
  const versionedCandidates = rows.filter((_session, index) => versions[index].status === 'valid');
  if (versionedCandidates.length === 0) return chooseDeterministicSnapshot(candidates);
  const highestVersion = versionedCandidates.reduce((maximum, session) => (
    Math.max(maximum, sessionVersionEvidence(session).version)
  ), Number.NEGATIVE_INFINITY);
  return chooseDeterministicSnapshot(versionedCandidates.filter((session) => (
    sessionVersionEvidence(session).version === highestVersion
  )));
};

export const chooseCashSessionSnapshots = (snapshots = [], options = {}) => (
  resolveCashSessionSnapshotGroup(Array.isArray(snapshots) ? snapshots : [], options)
);

const hasConsistentCashStationEvidence = ({
  stationEvidence,
  snapshotsById,
  resolvedById,
  currentCashSession,
  currentSessionId,
  actorKey,
  licenseId
}) => {
  if (!stationEvidence
    || stationEvidence.stationStatusConflict === true
    || !isCanonicalCashStation(stationEvidence.cashStationId)) return false;

  const status = stationEvidence.financialStatus;
  const stationId = stationEvidence.cashStationId;
  const stationSession = stationEvidence.stationOpenCashSession || null;

  if (status === 'NO_SESSION') {
    if (stationSession) return false;
    if ([...snapshotsById.values()].some((snapshots) => snapshots.some((snapshot) => (
      areCashStationsEquivalent(sessionStationId(snapshot), stationId)
    )))) return false;
    return !(currentSessionId && areCashStationsEquivalent(sessionStationId(currentCashSession), stationId));
  }

  if (status !== 'OWN_SESSION_OPEN' && status !== 'HANDOFF_REQUIRED') return false;
  if (!stationSession || !actorKey) return false;

  const stationIdentity = integrityIdentity(stationSession);
  if (!stationIdentity.valid
    || hasUnusableVersionEvidence(stationSession)
    || !areCashStationsEquivalent(stationIdentity.stationId, stationId)
    || (licenseId && stationIdentity.licenseId && stationIdentity.licenseId !== String(licenseId))
    || (status === 'OWN_SESSION_OPEN' && stationIdentity.actorKey !== String(actorKey))
    || (status === 'HANDOFF_REQUIRED' && stationIdentity.actorKey === String(actorKey))) return false;

  const snapshots = snapshotsById.get(stationIdentity.id);
  const resolved = resolvedById.get(stationIdentity.id);
  if (!snapshots || !resolved) return false;
  const resolvedIdentity = integrityIdentity(resolved);
  if (!resolvedIdentity.valid
    || hasIdentityContradiction(stationSession, resolved)
    || !areCashStationsEquivalent(resolvedIdentity.stationId, stationId)) return false;

  const stationExpectedCash = resolveExpectedCashAmount(stationSession);
  const resolvedExpectedCash = resolveExpectedCashAmount(resolved);
  return stationExpectedCash.status === 'available'
    && resolvedExpectedCash.status === 'available'
    && Money.toExactString(stationExpectedCash.amount) === Money.toExactString(resolvedExpectedCash.amount);
};

/** Validate the original administrative rows before the repository projection can hide a row. */
export const hasCompleteBusinessCashCoverage = (
  rawSessions,
  projectedSessions,
  currentCashSession = null,
  licenseId = null,
  stationEvidence = null
) => {
  if (!Array.isArray(rawSessions) || !Array.isArray(projectedSessions)) return false;
  if (rawSessions.length !== projectedSessions.length) return false;
  const rawIdentities = [];
  const rawSnapshotsById = new Map();
  for (const session of rawSessions) {
    const identity = integrityIdentity(session);
    if (!identity.identityValid || hasUnusableVersionEvidence(session)
      || (licenseId && identity.licenseId && identity.licenseId !== String(licenseId))) return false;
    const group = rawSnapshotsById.get(identity.id) || [];
    group.push(session);
    rawSnapshotsById.set(identity.id, group);
    const amountEvidence = identity.expectedCash.status === 'available'
      ? Money.toExactString(identity.expectedCash.amount)
      : '';
    rawIdentities.push(`${identity.id}\u001f${identity.actorKey}\u001f${identity.stationId}\u001f${identity.licenseId || ''}\u001f${versionEvidenceKey(session)}\u001f${identity.expectedCash.status}\u001f${amountEvidence}`);
  }
  const projectedIdentities = [];
  for (const session of projectedSessions) {
    const identity = integrityIdentity(session);
    if (!identity.identityValid || hasUnusableVersionEvidence(session)
      || (licenseId && identity.licenseId && identity.licenseId !== String(licenseId))) return false;
    const amountEvidence = identity.expectedCash.status === 'available'
      ? Money.toExactString(identity.expectedCash.amount)
      : '';
    projectedIdentities.push(`${identity.id}\u001f${identity.actorKey}\u001f${identity.stationId}\u001f${identity.licenseId || ''}\u001f${versionEvidenceKey(session)}\u001f${identity.expectedCash.status}\u001f${amountEvidence}`);
  }
  const counts = new Map();
  for (const signature of rawIdentities) counts.set(signature, (counts.get(signature) || 0) + 1);
  for (const signature of projectedIdentities) {
    const count = counts.get(signature) || 0;
    if (!count) return false;
    counts.set(signature, count - 1);
  }
  if ([...counts.values()].some((count) => count !== 0)) return false;
  if (currentCashSession) {
    if (hasExplicitIdentityConflict(currentCashSession) || hasUnusableVersionEvidence(currentCashSession)) return false;
    const currentStatus = sessionStatusEvidence(currentCashSession);
    if (!currentStatus.valid) return false;
    if (currentStatus.status === 'closed') {
      const currentId = canonicalSessionId(currentCashSession);
      const listedSnapshots = currentId ? rawSnapshotsById.get(currentId) : null;
      if (listedSnapshots?.some(isOpenBusinessCashSession)) return false;
    }
  }
  let currentSessionId = null;
  if (isOpenBusinessCashSession(currentCashSession)) {
    const current = integrityIdentity(currentCashSession);
    const listedSnapshots = rawSnapshotsById.get(current.id);
    if (!current.identityValid || !listedSnapshots
      || (licenseId && current.licenseId && current.licenseId !== String(licenseId))) return false;
    currentSessionId = current.id;
  }
  const resolvedById = new Map();
  for (const [id, group] of rawSnapshotsById.entries()) {
    const snapshots = currentSessionId === id ? [...group, currentCashSession] : group;
    const resolved = resolveCashSessionSnapshotGroup(snapshots);
    if (resolveExpectedCashAmount(resolved).status !== 'available') return false;
    resolvedById.set(id, resolved);
  }
  return hasConsistentCashStationEvidence({
    stationEvidence,
    snapshotsById: rawSnapshotsById,
    resolvedById,
    currentCashSession,
    currentSessionId,
    actorKey: stationEvidence?.actorKey,
    licenseId
  });
};

const conflictingCashSnapshot = (session, {
  identityConflict = false,
  versionConflict = false,
  receiptEvidence = null,
  clearExpected = true
} = {}) => ({
  ...session,
  ...(clearExpected ? {
    expected_cash_total: null,
    total_teorico_cloud: null,
    expectedCashStatus: 'conflicting'
  } : {}),
  cashSnapshotConflict: true,
  cashVersionConflict: versionConflict || Boolean(session?.cashVersionConflict),
  cashIdentityConflict: identityConflict || Boolean(session?.cashIdentityConflict),
  ...(receiptEvidence?.status ? {
    cashCloseReceiptEvidenceStatus: receiptEvidence.status,
    cashCloseReceiptUnresolved: true,
    cashCloseReceiptConflictFields: receiptEvidence.conflictFields || [],
    cashCloseReceiptIncompleteFields: receiptEvidence.incompleteFields || []
  } : {})
});

export const chooseCashSessionSnapshot = (current, incoming) => {
  const currentMissing = current === null || current === undefined;
  const incomingMissing = incoming === null || incoming === undefined;
  if (currentMissing && incomingMissing) return current ?? incoming;
  if (currentMissing || incomingMissing) {
    return conflictingCashSnapshot(current || incoming);
  }
  return chooseCashSessionSnapshots([current, incoming]);
};

// The current-session RPC includes the active actor in admin_open_sessions. This
// normalizer intentionally deduplicates it by ID before calculating any amount.
export const getUniqueOpenBusinessCashSessions = (openSessions = [], currentCashSession = null) => {
  const sessions = Array.isArray(openSessions) ? openSessions : [];
  const byId = new Map();

  sessions.forEach((session, index) => {
    if (!isOpenBusinessCashSession(session)) return;
    const key = sessionKey(session, index);
    const group = byId.get(key) || [];
    group.push(session);
    byId.set(key, group);
  });

  if (isOpenBusinessCashSession(currentCashSession)) {
    const currentKey = sessionKey(currentCashSession, 'current');
    const group = byId.get(currentKey) || [];
    group.push(currentCashSession);
    byId.set(currentKey, group);
  }

  return [...byId.values()].map(resolveCashSessionSnapshotGroup);
};

const addAmount = (summary, field, value) => {
  if (summary[field] === null) return;
  try {
    summary[field] = Money.toExactString(Money.add(summary[field], value));
  } catch {
    // A malformed breakdown cannot invalidate an independently confirmed balance.
    summary[field] = null;
  }
};

export const buildBusinessCashSummary = (openSessions, currentCashSession = null) => {
  const sessions = getUniqueOpenBusinessCashSessions(openSessions, currentCashSession);
  const incomplete = !Array.isArray(openSessions) || openSessions.some((row) => !row
    || hasExplicitIdentityConflict(row)
    || (row && !sessionStatusEvidence(row).valid)
    || (row && hasUnusableVersionEvidence(row))
    || Boolean(row?.deleted_at || row?.deletedAt || row?.is_deleted === true || row?.isDeleted === true))
    || (currentCashSession && (
      hasExplicitIdentityConflict(currentCashSession)
      || hasUnusableVersionEvidence(currentCashSession)
      || !sessionStatusEvidence(currentCashSession).valid
    ))
    || sessions.some((row) => {
      const id = row.id ?? row.cash_session_id;
      return typeof id !== 'string' || !id.trim() || id.trim() !== id
        || (row.cash_session_id !== undefined && row.cash_session_id !== null && row.cash_session_id !== id);
    });
  const currentId = currentCashSession?.id || currentCashSession?.cash_session_id || null;
  let expectedCashTotal = Money.init(0);
  let expectedCashUnavailableCount = 0;
  let expectedCashConflictCount = 0;
  const groupTotals = {
    currentActor: { total: Money.init(0), unavailable: false },
    otherAdmin: { total: Money.init(0), unavailable: false },
    staff: { total: Money.init(0), unavailable: false }
  };
  const summary = {
    openCount: sessions.length,
    expectedCashTotal: '0',
    expectedCashStatus: 'confirmed',
    expectedCashUnavailableCount: 0,
    expectedCashConflictCount: 0,
    openingTotal: '0',
    cashSalesTotal: '0',
    customerPaymentsTotal: '0',
    entriesTotal: '0',
    exitsTotal: '0',
    currentActorTotal: '0',
    otherAdminTotal: '0',
    otherAdminCount: 0,
    staffTotal: '0',
    sessions
  };

  sessions.forEach((session) => {
    const expectedCash = resolveExpectedCashAmount(session);
    const group = currentId && String(session.id || session.cash_session_id) === String(currentId)
      ? groupTotals.currentActor
      : isStaffCashSession(session)
        ? groupTotals.staff
        : groupTotals.otherAdmin;
    if (expectedCash.status === 'available') {
      expectedCashTotal = Money.add(expectedCashTotal, expectedCash.amount);
      group.total = Money.add(group.total, expectedCash.amount);
    } else {
      expectedCashUnavailableCount += 1;
      if (expectedCash.status === 'conflicting') expectedCashConflictCount += 1;
      group.unavailable = true;
    }
    addAmount(summary, 'openingTotal', amountOf(session, 'opening_amount', 'monto_inicial'));
    addAmount(summary, 'cashSalesTotal', amountOf(session, 'cash_sales_total', 'ventas_efectivo'));
    addAmount(summary, 'customerPaymentsTotal', amountOf(session, 'customer_payments_total', 'abonos_fiado'));
    addAmount(summary, 'entriesTotal', amountOf(session, 'cash_entries_total', 'entradas_efectivo'));
    addAmount(summary, 'exitsTotal', amountOf(session, 'cash_exits_total', 'salidas_efectivo'));

    if (group === groupTotals.otherAdmin && !session.cashIdentityConflict) {
      summary.otherAdminCount += 1;
    }
  });

  summary.expectedCashTotal = incomplete || expectedCashUnavailableCount > 0
    ? null
    : Money.toExactString(expectedCashTotal);
  summary.expectedCashStatus = expectedCashConflictCount > 0
    ? 'conflicting'
    : incomplete || expectedCashUnavailableCount > 0
      ? 'unavailable'
      : 'confirmed';
  summary.expectedCashUnavailableCount = expectedCashUnavailableCount;
  summary.expectedCashConflictCount = expectedCashConflictCount;
  summary.currentActorTotal = groupTotals.currentActor.unavailable
    ? null
    : Money.toExactString(groupTotals.currentActor.total);
  summary.otherAdminTotal = groupTotals.otherAdmin.unavailable
    ? null
    : Money.toExactString(groupTotals.otherAdmin.total);
  summary.staffTotal = groupTotals.staff.unavailable
    ? null
    : Money.toExactString(groupTotals.staff.total);

  return summary;
};

export const getCashSessionAge = (openedAt, now = Date.now()) => {
  const instantStatus = getBusinessInstantStatus(openedAt, now);
  if (instantStatus === 'missing') {
    return { level: 'unknown', label: 'Fecha de apertura no disponible', detail: 'No se recibió la fecha y hora de apertura.' };
  }
  if (instantStatus === 'invalid') {
    return { level: 'unknown', label: 'Fecha de apertura inválida', detail: 'La fecha y hora recibidas no se pueden interpretar.' };
  }
  if (instantStatus === 'future') {
    return { level: 'unknown', label: 'Fecha de apertura inconsistente', detail: 'La fecha de apertura está en el futuro.' };
  }

  const openedTime = openedAt instanceof Date ? openedAt.getTime() : new Date(openedAt).getTime();
  if (!Number.isFinite(openedTime)) {
    return { level: 'unknown', label: 'Fecha de apertura inválida', detail: 'La fecha y hora recibidas no se pueden interpretar.' };
  }

  const elapsedMs = now - openedTime;
  const minutes = Math.floor(elapsedMs / 60000);
  const hours = Math.floor(elapsedMs / HOUR_MS);
  const days = Math.floor(hours / 24);
  const label = minutes < 1
    ? 'Recién abierta'
    : minutes < 60
      ? `Abierta hace ${minutes} min`
      : days > 0
        ? `Abierta hace ${days} ${days === 1 ? 'día' : 'días'}`
        : `Abierta hace ${hours} h`;

  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.review) {
    return {
      level: 'review',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace 3 días o más',
      detail: 'Te recomendamos revisar este turno y realizar el corte cuando corresponda.'
    };
  }
  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.important) {
    return {
      level: 'important',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace más de 24 horas',
      detail: 'Este recordatorio se debe al tiempo que lleva abierto el turno. Por sí solo no indica un descuadre. Revisa tu corte cuando corresponda.'
    };
  }
  if (hours >= CASH_SESSION_AGE_THRESHOLDS_HOURS.warning) {
    return {
      level: 'warning',
      label,
      durationLabel: label,
      message: 'Turno abierto desde hace más de 12 horas',
      detail: 'Turno abierto desde hace más de 12 horas.'
    };
  }
  return { level: 'normal', label, durationLabel: label, message: label, detail: label };
};
