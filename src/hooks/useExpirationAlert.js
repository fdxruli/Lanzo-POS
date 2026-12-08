import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { getExpiringProductsReport } from '../services/inventoryAnalysis';
import { registerExpirationWaste, registerPartialExpirationWaste } from '../services/wasteService';
import {
  getCloudExpiringBatchesReport,
  registerCloudExpirationWaste
} from '../services/products/productExpirationWasteCloudRepository';
import { productLocalRepository } from '../services/products/productLocalRepository';
import { pullCatalogChanges } from '../services/products/productSyncHandler';
import { notifyProductsChanged } from '../services/products/productEvents';
import {
  getLicenseKeyFromDetails,
  isCloudProductsSyncEnabled
} from '../services/sync/syncConstants';
import { generateID } from '../services/utils';
import { useAppStore } from '../store/useAppStore';
import { productRepository } from '../services/products/productRepository';
import { PRODUCT_SYNC_STATUS } from '../services/products/productConstants';
import { isBatchArchived } from '../services/products/batchStatus';
import { hasBatchChangedSinceSnapshot } from '../services/products/batchEditSnapshot';
import { captureProductInventoryMutation, assertProductInventoryMutationCurrent } from '../services/auth/productInventoryAuthority';
import { normalizeCloudExpirationReport } from '../services/expirationReport';
import {
  buildExpirationDateCorrection,
  buildExpirationDateCorrectionPatch
} from '../services/expirationDateCorrection';
import { extractCalendarDate } from '../utils/dateUtils';
import { resolveBusinessTimeZone } from '../utils/businessTime';
import Logger from '../services/Logger';
import { normalizeBusinessType } from '../utils/businessType';
import { getTenantStorageItem, setTenantStorageItem } from '../services/tenant/tenantScopedStorage';

const STORAGE_KEY = 'ignored_expirations_ttl';
const IGNORE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 horas

const CLOUD_WASTE_MESSAGES = Object.freeze({
  BATCH_ID_REQUIRED: 'Selecciona un lote para registrar merma.',
  CLOUD_BATCH_NOT_AVAILABLE: 'Este lote ya no está disponible en la nube. Actualiza el catálogo.',
  PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE: 'Este producto aún no está sincronizado en la nube.',
  NO_AVAILABLE_BATCH_STOCK: 'Este lote no tiene stock disponible para mandar a merma.',
  WASTE_QUANTITY_EXCEEDS_AVAILABLE: 'La cantidad supera el stock disponible del lote.',
  INVALID_WASTE_QUANTITY: 'Ingresa una cantidad válida para registrar merma.',
  IDEMPOTENCY_PROCESSING: 'La merma ya está en proceso. Espera unos segundos.',
  PERMISSION_DENIED: 'No tienes permiso para registrar merma. Pide acceso a productos/inventario.',
  NO_PERMISSION: 'No tienes permiso para registrar merma. Pide acceso a productos/inventario.',
  POS_PERMISSION_DENIED: 'No tienes permiso para registrar merma. Pide acceso a productos/inventario.',
  CLOUD_REQUEST_BACKOFF_ACTIVE: 'La nube está ocupada o recuperándose. Intenta de nuevo en unos segundos.',
  RATE_LIMITED: 'Hay demasiadas solicitudes en este momento. Intenta de nuevo en unos segundos.',
  POS_SYNC_AUTH_CONTEXT_INCOMPLETE: 'No se pudo validar este dispositivo. Vuelve a iniciar sesión o actualiza la licencia.',
  SUPABASE_NOT_CONFIGURED: 'La nube no está disponible en este momento.'
});

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

const toSafeNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const getCurrentStock = (item = {}) => toSafeNumber(
  item.currentStock ?? item.availableStock ?? item.stock,
  0
);

const getErrorCode = (errorOrResponse = {}) => (
  errorOrResponse?.code ||
  errorOrResponse?.error_code ||
  errorOrResponse?.errorCode ||
  errorOrResponse?.details?.code ||
  errorOrResponse?.response?.code ||
  errorOrResponse?.response?.error_code ||
  errorOrResponse?.response?.errorCode ||
  errorOrResponse?.payload?.code ||
  errorOrResponse?.payload?.error_code ||
  errorOrResponse?.payload?.errorCode ||
  errorOrResponse?.cause?.code ||
  errorOrResponse?.cause?.error_code ||
  errorOrResponse?.cause?.errorCode ||
  null
);

const sanitizeCloudWasteError = (errorOrResponse = {}) => {
  const code = getErrorCode(errorOrResponse);
  const normalizedCode = typeof code === 'string' ? code.trim().toUpperCase() : code;
  if (normalizedCode && CLOUD_WASTE_MESSAGES[normalizedCode]) return CLOUD_WASTE_MESSAGES[normalizedCode];

  const rawMessage = String(
    errorOrResponse?.message ||
    errorOrResponse?.error ||
    errorOrResponse?.response?.message ||
    errorOrResponse?.payload?.message ||
    errorOrResponse?.cause?.message ||
    ''
  );
  const normalized = rawMessage.toLowerCase();

  if (normalized.includes('permission') || normalized.includes('permiso') || normalized.includes('denied')) {
    return CLOUD_WASTE_MESSAGES.PERMISSION_DENIED;
  }

  if (
    normalized.includes('rate limit') ||
    normalized.includes('too many requests') ||
    normalized.includes('demasiadas solicitudes')
  ) {
    return CLOUD_WASTE_MESSAGES.RATE_LIMITED;
  }

  if (normalized.includes('backoff')) {
    return CLOUD_WASTE_MESSAGES.CLOUD_REQUEST_BACKOFF_ACTIVE;
  }

  if (
    normalized.includes('failed to fetch') ||
    normalized.includes('network') ||
    normalized.includes('timeout') ||
    normalized.includes('offline') ||
    normalized.includes('internet')
  ) {
    return 'No hay conexión estable para registrar la merma en la nube. Intenta de nuevo cuando tengas internet.';
  }

  if (normalized.includes('rpc') || normalized.includes('supabase') || normalized.includes('postgres')) {
    return 'No se pudo registrar la merma en la nube. Intenta de nuevo en unos segundos.';
  }

  return rawMessage || 'No se pudo registrar la merma en la nube. Intenta de nuevo.';
};

/**
 * Hook personalizado para manejar la logica de alertas de caducidad
 * con persistencia en localStorage y registro de mermas.
 */
export const useExpirationAlert = () => {
  const companyProfile = useAppStore((state) => state.companyProfile);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const canAccess = useAppStore((state) => state.canAccess);
  const licenseKey = useMemo(() => getLicenseKeyFromDetails(licenseDetails), [licenseDetails]);
  const cloudProductsEnabled = useMemo(
    () => Boolean(licenseKey && isCloudProductsSyncEnabled(licenseDetails)),
    [licenseDetails, licenseKey]
  );

  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editingItem, setEditingItem] = useState(null);
  const [newDate, setNewDate] = useState('');
  const [processingId, setProcessingId] = useState(null);
  const [ignoredCount, setIgnoredCount] = useState(0);
  const [reportState, setReportState] = useState({ source: 'loading', verified: false, stale: false, message: null, totalCount: 0 });
  const [dateSaving, setDateSaving] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [dateSaveError, setDateSaveError] = useState(null);
  const [dateSaveNotice, setDateSaveNotice] = useState(null);
  const requestSequence = useRef(0);
  const dateSaveLock = useRef(false);
  const editOpenSequence = useRef(0);
  const lastValidReport = useRef(null);
  const businessTimeZone = resolveBusinessTimeZone(
    companyProfile?.timezone || companyProfile?.businessTimezone || companyProfile?.business_timezone
  );
  const businessKey = `${licenseKey || companyProfile?.id || companyProfile?.business_id || 'local'}:${companyProfile?.id || companyProfile?.business_id || ''}`;

  // Leer ignored IDs desde localStorage
  const getIgnoredIds = useCallback(() => {
    try {
      const stored = getTenantStorageItem(STORAGE_KEY);
      if (!stored) return new Map();

      const parsed = JSON.parse(stored);
      const now = Date.now();
      const validMap = new Map();

      // Filtrar solo los que no han expirado (24h)
      for (const [id, timestamp] of Object.entries(parsed)) {
        if (now - timestamp < IGNORE_DURATION_MS) {
          validMap.set(id, timestamp);
        }
      }

      // Guardar solo los validos (limpieza automatica)
      const validObject = Object.fromEntries(validMap);
      setTenantStorageItem(STORAGE_KEY, JSON.stringify(validObject));

      return validMap;
    } catch (error) {
      Logger.error('Error leyendo ignored_expirations_ttl:', error);
      return new Map();
    }
  }, []);

  const loadExpirationAlerts = useCallback(async ({ forceCloud = false } = {}) => {
    if (cloudProductsEnabled && licenseKey && isOnline()) {
      try {
        const response = await getCloudExpiringBatchesReport({
          licenseKey,
          daysAhead: 45,
          includeInactive: false,
          force: forceCloud
        });
        const data = normalizeCloudExpirationReport(response);
        const origin = response?.cloudRequestMeta?.origin;
        const fromCache = origin === 'cache';
        return {
          data,
          source: fromCache ? 'cloud_stale' : 'cloud',
          verified: !fromCache,
          stale: fromCache,
          message: fromCache ? 'Mostrando la última consulta guardada. Actualiza para verificar el inventario en Nube.' : null
        };
      } catch (error) {
        Logger.warn('[ExpirationAlert] Reporte cloud de caducidad no disponible; se consultará la copia local:', error);
      }
    }

    const data = await getExpiringProductsReport({
      daysThreshold: 45,
      throwOnError: true,
      businessTimeZone
    });
    return {
      data,
      source: cloudProductsEnabled ? 'local_unverified' : 'local',
      verified: !cloudProductsEnabled,
      stale: cloudProductsEnabled,
      message: cloudProductsEnabled
        ? 'Mostrando información local. No se pudo verificar el inventario en Nube.'
        : null
    };
  }, [businessTimeZone, cloudProductsEnabled, licenseKey]);

  // Refresh alerts (declarado antes que handleRestoreAll para evitar TDZ)
  const refreshAlerts = useCallback(async (options = {}) => {
    const sequence = ++requestSequence.current;
    const requestedBusinessKey = businessKey;
    setLoading(true);
    try {
      const result = await loadExpirationAlerts(options);
      if (sequence !== requestSequence.current) return;
      const data = result.data;
      if (!Array.isArray(data)) throw new Error('EXPIRATION_REPORT_INVALID_DATA');

      // Filtrar los ignorados temporalmente
      const ignoredIds = getIgnoredIds();
      const hiddenAlerts = data.filter((item) => [item.id, item.alertId, item.batchId]
        .filter(Boolean).some((id) => ignoredIds.has(id)));
      setIgnoredCount(hiddenAlerts.length);
      const visibleData = data.filter((item) => ![item.id, item.alertId, item.batchId]
        .filter(Boolean).some((id) => ignoredIds.has(id)));

      setAlerts(visibleData);
      setReportState({
        source: result.source,
        verified: result.verified,
        stale: result.stale,
        message: result.message,
        totalCount: data.length
      });
      lastValidReport.current = { businessKey: requestedBusinessKey, data, source: result.source };
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      Logger.error('Error cargando reporte de caducidad:', error);
      const previous = lastValidReport.current;
      if (previous?.businessKey === requestedBusinessKey) {
        const ignoredIds = getIgnoredIds();
        const isIgnored = (item) => [item.id, item.alertId, item.batchId]
          .filter(Boolean).some((id) => ignoredIds.has(id));
        const visiblePrevious = previous.data.filter((item) => !isIgnored(item));
        setAlerts((current) => {
          const visibleCurrent = current.filter((item) => !isIgnored(item));
          return visibleCurrent.length ? visibleCurrent : visiblePrevious;
        });
        setIgnoredCount(previous.data.length - visiblePrevious.length);
      } else {
        setAlerts([]);
      }
      setReportState({
        source: 'error',
        verified: false,
        stale: Boolean(previous?.businessKey === requestedBusinessKey),
        message: 'No pudimos consultar las alertas de caducidad. Intenta actualizar nuevamente.',
        totalCount: previous?.businessKey === requestedBusinessKey ? previous.data.length : 0
      });
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [businessKey, getIgnoredIds, loadExpirationAlerts]);

  // Ignorar una alerta por 24 horas
  const handleIgnore = useCallback((id) => {
    try {
      const currentIgnored = getIgnoredIds();
      currentIgnored.set(id, Date.now());

      const ignoredObject = Object.fromEntries(currentIgnored);
      setTenantStorageItem(STORAGE_KEY, JSON.stringify(ignoredObject));
      setIgnoredCount(currentIgnored.size);

      // Actualizar estado local para UI reactiva
      setAlerts((prev) => prev.filter((alert) => alert.id !== id));
    } catch (error) {
      Logger.error('Error ignorando alerta:', error);
    }
  }, [getIgnoredIds]);

  // Restaurar todas las alertas ignoradas
  const handleRestoreAll = useCallback(() => {
    try {
      // Expiration suppression is tenant-scoped; legacy unscoped data stays untouched.
      setTenantStorageItem(STORAGE_KEY, JSON.stringify({}));
      setIgnoredCount(0);
      // Recargar alertas
      refreshAlerts();
    } catch (error) {
      Logger.error('Error restaurando alertas:', error);
    }
  }, [refreshAlerts]);

  useEffect(() => {
    requestSequence.current += 1;
    lastValidReport.current = null;
    setAlerts([]);
    setIgnoredCount(0);
    setReportState({ source: 'loading', verified: false, stale: false, message: null, totalCount: 0 });
    setLoading(true);
    const timer = setTimeout(() => {
      refreshAlerts();
    }, 0);

    return () => {
      clearTimeout(timer);
      requestSequence.current += 1;
    };
  }, [businessKey, refreshAlerts]);

  const syncCatalogAfterCloudWaste = useCallback(async (response, batchId) => {
    try {
      await productLocalRepository.applyCloudCatalog(response || {});
    } catch (error) {
      Logger.warn('[ExpirationAlert] No se pudo aplicar respuesta cloud de merma localmente:', error);
    }

    try {
      await pullCatalogChanges(licenseKey);
    } catch (error) {
      Logger.warn('[ExpirationAlert] Pull incremental de catalogo tras merma cloud fallo:', error);
    }

    notifyProductsChanged({
      source: 'useExpirationAlert.cloudExpirationWaste',
      batchId
    });
  }, [licenseKey]);

  // Mover a merma (registro contable sin eliminar)
  const handleMoveToWaste = useCallback(async (item, isPartial = false, partialQuantity = null) => {
    if (item.type !== 'Lote' || item.canMoveToWaste === false) {
      return { success: false, error: 'Solo los lotes pueden moverse a merma desde este panel.' };
    }

    if (processingId === item.id) {
      return { success: false, error: 'La merma ya está en proceso. Espera unos segundos.' };
    }

    const currentStock = getCurrentStock(item);
    const quantity = isPartial ? Number(partialQuantity) : null;

    if (isPartial && (!Number.isFinite(quantity) || quantity <= 0)) {
      return { success: false, error: 'Ingresa una cantidad válida para registrar merma.' };
    }

    if (isPartial && quantity > currentStock) {
      return { success: false, error: 'La cantidad supera el stock disponible del lote.' };
    }

    if (cloudProductsEnabled) {
      if (!licenseKey) {
        return { success: false, error: 'No se pudo validar la licencia cloud para registrar merma.' };
      }

      if (!isOnline()) {
        return {
          success: false,
          error: 'No hay conexión para registrar la merma en la nube. No se guardó nada local para evitar inconsistencias.'
        };
      }

      if (typeof canAccess === 'function' && canAccess('inventory') !== true) {
        return { success: false, error: CLOUD_WASTE_MESSAGES.PERMISSION_DENIED };
      }
    }

    setProcessingId(item.id);
    try {
      const product = alerts.find((a) => a.productId === item.productId);
      let result;

      if (cloudProductsEnabled) {
        const idempotencyKey = `expiration_waste:${item.batchId}:${isPartial ? quantity : 'all'}:${generateID('idem')}`;
        result = await registerCloudExpirationWaste({
          licenseKey,
          batch: item,
          batchId: item.batchId,
          quantity: isPartial ? quantity : null,
          reason: isPartial ? 'caducidad_parcial' : 'caducidad',
          notes: isPartial
            ? 'Merma parcial desde alerta de caducidad'
            : 'Merma total desde alerta de caducidad',
          idempotencyKey
        });

        if (result?.success === false || result?.ok === false) {
          return { success: false, error: sanitizeCloudWasteError(result), response: result };
        }

        await syncCatalogAfterCloudWaste(result, item.batchId);
        await refreshAlerts({ forceCloud: true });

        return {
          ...result,
          success: true,
          message: 'Merma registrada correctamente en la nube.'
        };
      }

      if (isPartial && quantity) {
        result = await registerPartialExpirationWaste(
          { ...item, id: item.batchId || item.id, batchId: item.batchId, stock: currentStock },
          product,
          quantity,
          'Merma parcial desde alerta de caducidad'
        );
      } else {
        result = await registerExpirationWaste(
          { ...item, id: item.batchId || item.id, batchId: item.batchId },
          product,
          'Merma total desde alerta de caducidad'
        );
      }

      if (result.success) {
        await refreshAlerts();
      }

      return result;
    } catch (error) {
      Logger.error('Error moviendo a merma:', error);
      return {
        success: false,
        error: cloudProductsEnabled ? sanitizeCloudWasteError(error) : (error.message || 'Error al mover a merma')
      };
    } finally {
      setProcessingId(null);
    }
  }, [
    alerts,
    canAccess,
    cloudProductsEnabled,
    licenseKey,
    processingId,
    refreshAlerts,
    syncCatalogAfterCloudWaste
  ]);

  const openEditModal = useCallback(async (item) => {
    if (item.type !== 'Lote' || !item.batchId) return;
    const openSequence = ++editOpenSequence.current;
    setDateSaveError(null);
    setDateSaveNotice(null);
    setEditLoading(true);
    setEditingItem({ ...item, loadingSnapshot: true });
    setNewDate(extractCalendarDate(item.expiryDate) || '');
    try {
      if (typeof canAccess === 'function' && canAccess('inventory') !== true) {
        throw new Error('No tienes permiso para corregir fechas de inventario.');
      }
      const actorHandle = captureProductInventoryMutation({ inventory: true });
      assertProductInventoryMutationCurrent(actorHandle, { inventory: true });
      const [snapshot, productSnapshot] = await Promise.all([
        productLocalRepository.getBatchSnapshotById(item.batchId),
        productLocalRepository.getProductSnapshotById(item.productId)
      ]);
      if (openSequence !== editOpenSequence.current) return;
      assertProductInventoryMutationCurrent(actorHandle, { inventory: true });
      if (!snapshot || !productSnapshot || productSnapshot.id !== item.productId
          || productSnapshot.isActive === false || productSnapshot.deletedAt || productSnapshot.deleted_at
          || snapshot.id !== item.batchId || snapshot.productId !== item.productId
          || isBatchArchived(snapshot) || snapshot.isActive === false
          || snapshot.status === 'archived' || snapshot.deletedAt || snapshot.deleted_at) {
        throw new Error('El lote ya no está disponible. Actualiza el inventario antes de corregir la fecha.');
      }
      const hasCompleteSnapshot = [snapshot.stock, snapshot.committedStock, snapshot.cost, snapshot.price]
        .every((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
        && typeof snapshot.trackStock === 'boolean'
        && typeof snapshot.isActive === 'boolean'
        && typeof snapshot.status === 'string';
      if (!hasCompleteSnapshot) {
        throw new Error('No se pudo verificar el lote completo en este dispositivo. Sincroniza el catálogo e intenta de nuevo.');
      }

      const expectedVersion = Number(item.serverVersion);
      if (cloudProductsEnabled && (!Number.isInteger(expectedVersion) || expectedVersion < 1
          || Number(snapshot.serverVersion) !== expectedVersion
          || snapshot.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED
          || !snapshot.lastSyncedAt || snapshot.pendingOperationId
          || snapshot.conflictReason || snapshot.deletionPending)) {
        throw new Error('El lote local está desactualizado o pendiente de sincronizar. Actualiza el catálogo y vuelve a abrir la corrección.');
      }

      const strictMissingDate = (item.expirationMode === 'STRICT' || snapshot.expirationMode === 'STRICT')
        && !snapshot.expiryDate;
      const independentTarget = ['VIDA_UTIL_ESTIMADA', 'REVISION_MERMA'].includes(
        String(item.alertType || snapshot.alertType || '').toUpperCase()
      );
      const inputDate = strictMissingDate
        ? ''
        : extractCalendarDate(independentTarget ? snapshot.alertTargetDate : (snapshot.expiryDate || snapshot.alertTargetDate)) || '';
      setEditingItem({
        ...item,
        batchId: snapshot.id,
        batchSnapshot: snapshot,
        expectedVersion: cloudProductsEnabled ? expectedVersion : null,
        actorHandle,
        strictMissingDate,
        independentTarget
      });
      setNewDate(inputDate);
    } catch (error) {
      if (openSequence !== editOpenSequence.current) return;
      setDateSaveError(error?.message || 'No se pudo abrir la corrección del lote.');
      setEditingItem({ ...item, loadingSnapshot: false, snapshotUnavailable: true });
      Logger.warn('[ExpirationAlert] No se pudo validar el lote antes de corregir fecha:', error);
    } finally {
      if (openSequence === editOpenSequence.current) setEditLoading(false);
    }
  }, [canAccess, cloudProductsEnabled]);

  const handleSaveDate = useCallback(async () => {
    if (!editingItem || dateSaveLock.current) return { success: false, error: 'El guardado ya está en proceso.' };
    dateSaveLock.current = true;
    setDateSaving(true);
    setDateSaveError(null);
    setDateSaveNotice(null);

    try {
      if (!newDate) throw new Error('Captura una fecha válida para continuar.');
      const original = editingItem.batchSnapshot;
      assertProductInventoryMutationCurrent(editingItem.actorHandle, { inventory: true });
      if (!original || original.id !== editingItem.batchId || original.productId !== editingItem.productId
          || isBatchArchived(original)) {
        throw new Error('El lote ya no está disponible. Actualiza el inventario y vuelve a abrir la corrección.');
      }

      const [currentBatch, currentProduct] = await Promise.all([
        productLocalRepository.getBatchSnapshotById(original.id),
        productLocalRepository.getProductSnapshotById(original.productId)
      ]);
      assertProductInventoryMutationCurrent(editingItem.actorHandle, { inventory: true });
      if (!currentProduct || currentProduct.id !== original.productId
          || currentProduct.isActive === false || currentProduct.deletedAt || currentProduct.deleted_at) {
        throw new Error('El producto de este lote ya no está disponible. Actualiza el catálogo antes de continuar.');
      }
      if (!currentBatch || isBatchArchived(currentBatch)
          || hasBatchChangedSinceSnapshot(original, currentBatch)) {
        throw new Error('Este lote cambió desde que abriste la corrección. Actualiza el inventario y vuelve a revisar la fecha.');
      }
      if (cloudProductsEnabled && (currentBatch.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED
          || !currentBatch.lastSyncedAt || currentBatch.pendingOperationId
          || currentBatch.conflictReason || currentBatch.deletionPending
          || Number(currentBatch.serverVersion) !== editingItem.expectedVersion)) {
        throw new Error('El lote local está desactualizado o pendiente de sincronizar. Actualiza el catálogo y vuelve a abrir la corrección.');
      }

      const nextBatch = buildExpirationDateCorrection({
        batch: original,
        calendarDate: newDate,
        strictMissingDate: editingItem.strictMissingDate,
        independentTarget: editingItem.independentTarget
      });
      const datePatch = buildExpirationDateCorrectionPatch(original, nextBatch);
      const dateFingerprint = Object.entries(datePatch).sort(([left], [right]) => left.localeCompare(right))
        .map(([field, value]) => `${field}=${extractCalendarDate(value)}`).join(',');
      const idempotencyKey = `expiration_date:${original.id}:${editingItem.expectedVersion || 'local'}:${dateFingerprint}`;
      const result = await productRepository.saveExpirationDateCorrection({
        batchSnapshot: original,
        datePatch,
        expectedVersion: editingItem.expectedVersion,
        actorHandle: editingItem.actorHandle,
        idempotencyKey
      });
      assertProductInventoryMutationCurrent(editingItem.actorHandle, { inventory: true });

      if (result?.success !== true) {
        const code = String(result?.code || '').toUpperCase();
        const message = code === 'VERSION_CONFLICT'
          ? 'Otro dispositivo modificó este lote. Actualiza el catálogo y revisa la fecha antes de guardar.'
          : (result?.message || 'No se pudo guardar la fecha. La captura sigue disponible para reintentar.');
        if (cloudProductsEnabled && code === 'BATCH_SYNC_CONFIRMATION_MISSING') {
          setDateSaveNotice({ type: 'indeterminate', message: 'Confirmación no disponible. Actualiza las alertas antes de volver a guardar.' });
        }
        throw new Error(message);
      }

      if (cloudProductsEnabled && !result.pending) {
        const savedBatch = result.response?.batch;
        const confirmedVersion = Number(result.response?.server_version ?? savedBatch?.server_version);
        if (savedBatch?.id !== original.id
            || (savedBatch?.product_id || savedBatch?.productId) !== original.productId
            || !Number.isInteger(confirmedVersion)
            || confirmedVersion <= editingItem.expectedVersion) {
          setDateSaveNotice({ type: 'indeterminate', message: 'Confirmación no disponible. El guardado puede tardar en reflejarse; actualiza antes de reintentar.' });
          throw new Error('Nube no devolvió una confirmación completa del lote. Conservamos la fecha capturada.');
        }
      }

      const notice = cloudProductsEnabled
        ? (result.pending
          ? { type: 'pending', message: 'Guardado localmente, pendiente de sincronizar.' }
          : { type: 'confirmed', message: 'Confirmado en Nube.' })
        : { type: 'local', message: 'Guardado en este dispositivo.' };
      setDateSaveNotice(notice);
      setEditingItem(null);
      setNewDate('');
      await refreshAlerts({ forceCloud: cloudProductsEnabled && !result.pending });
      return { ...result, success: true, saveStatus: notice.type };
    } catch (error) {
      Logger.error('Error actualizando fecha:', error);
      setDateSaveError(error?.message || 'No se pudo guardar la fecha.');
      return { success: false, error: error?.message || 'No se pudo guardar la fecha.' };
    } finally {
      dateSaveLock.current = false;
      setDateSaving(false);
    }
  }, [cloudProductsEnabled, editingItem, newDate, refreshAlerts]);

  const cancelEdit = useCallback(() => {
    editOpenSequence.current += 1;
    setEditingItem(null);
    setNewDate('');
    setDateSaveError(null);
    setEditLoading(false);
  }, []);

  // Informacion contextual por rubro
  const businessContext = useMemo(() => {
    const rawType = companyProfile?.business_type;
    const type = normalizeBusinessType(rawType);

    const isPharmacy = type === 'farmacia';
    const isFood = type === 'food_service' || type === 'verduleria/fruteria';
    const isGrocery = type === 'abarrotes';

    return {
      isPharmacy,
      isFood,
      isGrocery,
      type
    };
  }, [companyProfile]);

  // Strategy tip por rubro
  const strategyTip = useMemo(() => {
    const { isPharmacy, isFood, isGrocery } = businessContext;

    if (isPharmacy) {
      return {
        icon: 'pill',
        title: 'Protocolo Farmacéutico',
        text: 'Revisa políticas de devolución y separa antibióticos caducados (SINGREM).'
      };
    }
    if (isFood) {
      return {
        icon: 'chef-hat',
        title: 'Estrategia "Cero Desperdicio"',
        text: 'Prioriza estos ingredientes en "Especiales del Día" o procésalos hoy.'
      };
    }
    if (isGrocery) {
      return {
        icon: 'tag',
        title: 'Liquidación',
        text: 'Arma packs de ahorro o 2x1. Mejor recuperar algo hoy que perder todo mañana.'
      };
    }
    return {
      icon: 'lightbulb',
      title: 'Sugerencia',
      text: 'Etiqueta con "Últimas Piezas". Verifica cambios con proveedor.'
    };
  }, [businessContext]);

  return {
    // Estado
    alerts,
    loading,
    editingItem,
    newDate,
    processingId,
    ignoredCount,
    reportState,
    dateSaving,
    dateSaveError,
    dateSaveNotice,
    editLoading,
    
    // Contexto
    businessContext,
    strategyTip,
    cloudProductsEnabled,
    businessTimeZone,
    
    // Acciones
    refreshAlerts,
    handleIgnore,
    handleRestoreAll,
    handleMoveToWaste,
    openEditModal,
    handleSaveDate,
    cancelEdit,
    setNewDate
  };
};
