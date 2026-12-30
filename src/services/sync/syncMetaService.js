import './syncDexieBootstrap';
import { db } from '../db/dexie';
import { ensureLocalDatabaseReady } from '../db/databaseRuntime';
import {
  isDatabaseRecoveryPending,
  isStructuralDatabaseError,
  reportStructuralDatabaseErrorOnce
} from '../db/databaseRecoveryState';
import Logger from '../Logger';
import { isLocalTenantAccessError } from '../tenant/localTenantGuard';
import { POS_SYNC_STORES, SYNC_META_KEYS, SYNC_STATUS } from './syncConstants';

const nowIso = () => new Date().toISOString();
const scopedKey = (key, licenseKey = null) => licenseKey ? `${licenseKey}:${key}` : key;
let recoveryPauseLogged = false;

const recoveryPaused = () => {
  if (!isDatabaseRecoveryPending()) return false;
  if (!recoveryPauseLogged) {
    recoveryPauseLogged = true;
    Logger.warn('[PosSync/Meta] Metadata pausada durante la recuperación local.');
  }
  return true;
};

const ensureOpen = async () => {
  if (recoveryPaused()) return false;
  await ensureLocalDatabaseReady();
  return db.isOpen();
};

const handleError = (error, operation) => {
  if (isLocalTenantAccessError(error)) throw error;
  if (isStructuralDatabaseError(error)) {
    reportStructuralDatabaseErrorOnce(error, `pos-sync-meta:${operation}`);
    return false;
  }
  Logger.warn(`[PosSync/Meta] No se pudo ${operation} metadata:`, error);
  return false;
};

export const syncMetaService = {
  // Opt-in diagnostic read: absence is not a storage failure. Keep getMeta's
  // fallback semantics unchanged for existing synchronization consumers.
  async readMetaResult(key, { licenseKey = null } = {}) {
    if (recoveryPaused()) return { status: 'error' };
    try {
      if (!await ensureOpen() || recoveryPaused()) return { status: 'error' };
      recoveryPauseLogged = false;
      const record = await db.table(POS_SYNC_STORES.META).get(scopedKey(key, licenseKey));
      if (recoveryPaused()) return { status: 'error' };
      return record === undefined || record === null
        ? { status: 'missing' }
        : { status: 'found', value: record.value };
    } catch (error) {
      handleError(error, 'leer');
      return { status: 'error' };
    }
  },

  async getMeta(key, fallbackValue = null, { licenseKey = null } = {}) {
    if (recoveryPaused()) return fallbackValue;
    try {
      if (!await ensureOpen()) return fallbackValue;
      recoveryPauseLogged = false;
      const record = await db.table(POS_SYNC_STORES.META).get(scopedKey(key, licenseKey));
      return record?.value ?? fallbackValue;
    } catch (error) {
      handleError(error, 'leer');
      return fallbackValue;
    }
  },

  async setMeta(key, value, { licenseKey = null } = {}) {
    if (recoveryPaused()) return false;
    try {
      if (!await ensureOpen()) return false;
      recoveryPauseLogged = false;
      await db.table(POS_SYNC_STORES.META).put({
        key: scopedKey(key, licenseKey),
        value,
        updatedAt: nowIso()
      });
      return true;
    } catch (error) {
      return handleError(error, 'guardar');
    }
  },

  async advanceMeta(key, value, { licenseKey = null } = {}) {
    const nextValue = Number(value);
    if (!Number.isFinite(nextValue) || nextValue < 0 || recoveryPaused()) return null;
    try {
      if (!await ensureOpen()) return null;
      recoveryPauseLogged = false;
      const table = db.table(POS_SYNC_STORES.META);
      const recordKey = scopedKey(key, licenseKey);
      return await db.transaction('rw', table, async () => {
        const record = await table.get(recordKey);
        const currentValue = Number(record?.value);
        const safeCurrentValue = Number.isFinite(currentValue) && currentValue >= 0 ? currentValue : 0;
        const advancedValue = Math.max(safeCurrentValue, nextValue);
        if (advancedValue > safeCurrentValue || !record) {
          await table.put({ key: recordKey, value: advancedValue, updatedAt: nowIso() });
        }
        return advancedValue;
      });
    } catch (error) {
      handleError(error, 'avanzar');
      return null;
    }
  },

  async getLastChangeSeq(licenseKey = null) {
    const value = await this.getMeta(SYNC_META_KEYS.LAST_CHANGE_SEQ, 0, { licenseKey });
    const numericValue = Number(value);
    return Number.isFinite(numericValue) && numericValue >= 0 ? numericValue : 0;
  },

  async setLastChangeSeq(changeSeq, licenseKey = null) {
    const numericValue = Number(changeSeq);
    return this.setMeta(SYNC_META_KEYS.LAST_CHANGE_SEQ, Number.isFinite(numericValue) && numericValue >= 0 ? numericValue : 0, { licenseKey });
  },

  advanceLastChangeSeq(changeSeq, licenseKey = null) {
    const numericValue = Number(changeSeq);
    return this.advanceMeta(
      SYNC_META_KEYS.LAST_CHANGE_SEQ,
      Number.isFinite(numericValue) && numericValue >= 0 ? numericValue : 0,
      { licenseKey }
    );
  },

  async getDeferredReadPending(licenseKey = null) {
    return (await this.getMeta(SYNC_META_KEYS.DEFERRED_READ_PENDING, false, { licenseKey })) === true;
  },

  setDeferredReadPending(pending, licenseKey = null) {
    return this.setMeta(SYNC_META_KEYS.DEFERRED_READ_PENDING, Boolean(pending), { licenseKey });
  },

  async getDeferredPullRetryAfterAt(licenseKey = null) {
    const value = Number(await this.getMeta(SYNC_META_KEYS.DEFERRED_PULL_RETRY_AFTER_AT, 0, { licenseKey }));
    return Number.isFinite(value) && value > 0 ? value : 0;
  },

  setDeferredPullRetryAfterAt(timestamp, licenseKey = null) {
    const numericValue = Number(timestamp);
    return this.setMeta(
      SYNC_META_KEYS.DEFERRED_PULL_RETRY_AFTER_AT,
      Number.isFinite(numericValue) && numericValue > 0 ? numericValue : 0,
      { licenseKey }
    );
  },

  async getDeferredHandlerReads(licenseKey = null) {
    const value = await this.getMeta(SYNC_META_KEYS.DEFERRED_HANDLER_READS, [], { licenseKey });
    return Array.isArray(value)
      ? [...new Set(value.filter((entityType) => typeof entityType === 'string' && entityType.trim()))]
      : [];
  },

  setDeferredHandlerReads(entityTypes = [], licenseKey = null) {
    const normalized = Array.isArray(entityTypes)
      ? [...new Set(entityTypes.filter((entityType) => typeof entityType === 'string' && entityType.trim()))]
      : [];
    return this.setMeta(SYNC_META_KEYS.DEFERRED_HANDLER_READS, normalized, { licenseKey });
  },

  getSyncEnabled(licenseKey = null) {
    return this.getMeta(SYNC_META_KEYS.SYNC_ENABLED, false, { licenseKey });
  },

  setSyncEnabled(enabled, licenseKey = null) {
    return this.setMeta(SYNC_META_KEYS.SYNC_ENABLED, Boolean(enabled), { licenseKey });
  },

  setRealtimeStatus(status = SYNC_STATUS.DISABLED, licenseKey = null) {
    return this.setMeta(SYNC_META_KEYS.REALTIME_STATUS, status, { licenseKey });
  },

  setLastPullAt(licenseKey = null, value = nowIso()) {
    return this.setMeta(SYNC_META_KEYS.LAST_PULL_AT, value, { licenseKey });
  },

  setLastFullPullAt(licenseKey = null, value = nowIso()) {
    return this.setMeta(SYNC_META_KEYS.LAST_FULL_PULL_AT, value, { licenseKey });
  },

  setLastPullError(error, licenseKey = null) {
    return this.setMeta(SYNC_META_KEYS.LAST_PULL_ERROR, error ? { message: error?.message || String(error), at: nowIso() } : null, { licenseKey });
  }
};

export default syncMetaService;
