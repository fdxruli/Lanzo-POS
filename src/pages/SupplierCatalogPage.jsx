import { useImperativeHandle, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { useActorRuntimeSnapshot } from '../services/auth/useActorRuntimeSnapshot';
import { readSupplierCatalogAccess, captureSupplierCatalogHandle } from '../services/suppliers/supplierCatalogPolicy';
import { createSupplierImportWorkerClient, getSupplierImportWorkerUrl, prepareSupplierImportWorker } from '../services/suppliers/supplierImportWorkerClient';
import {
  archiveSupplierList, cancelSupplierImport, cleanupStagedSupplierImport, createSupplier, getSupplierById,
  finishSupplierImportStaging, getSupplierImportJobs, getSupplierListPage, getSupplierOfferPage, getSupplierHistoricalOfferPage, getSupplierPublishedListSummary,
  getSupplierPublicationReview, getSupplierReadyImport, getStagedSupplierOfferPage, correctStagedSupplierBarcode,
  listSuppliers, publishSupplierList, recoverStaleSupplierImports, renewSupplierImportLease, setSupplierStatus,
  stageSupplierImportBatch, startSupplierImport, subscribeSupplierCatalogChanges
} from '../services/suppliers/supplierCatalogRepository';
import {
  getSupplierListValidityStatus, SUPPLIER_IMPORT_LIMITS,
  validateCalendarDateKey
} from '../services/suppliers/supplierImportRules';
import { SUPPLIER_MAPPING_FIELDS as MAPPING_FIELDS, suggestSupplierMapping as suggestMapping } from '../services/suppliers/supplierImportMapping';
import { addBusinessCalendarDays, getBusinessDateKey, isValidTimeZone } from '../utils/businessTime';
import { protectedSurface } from '../pwa/bootSurface';
import { collectSupplierModuleAssets, inspectSupplierOfflineResources } from '../pwa/supplierOfflineResources';
import SupplierOfferExplorer from '../components/suppliers/SupplierOfferExplorer';
import './SupplierCatalogPage.css';

export const SUPPLIER_CATALOG_MODULE_URL = import.meta.url;

const FIELD_LABELS = Object.freeze({
  barcode: 'Código de barras',
  description: 'Descripción',
  presentation: 'Presentación / unidad',
  listPrice: 'Precio de lista',
  finalPrice: 'Precio final del proveedor',
  currency: 'Moneda en filas',
  promotion: 'Promoción / condiciones',
  promotionPeriod: 'Periodo promocional (texto fuente)',
  promotionValidFrom: 'Inicio de promoción',
  promotionValidTo: 'Fin de promoción'
});
const INITIAL_MAPPING = Object.freeze(Object.fromEntries(MAPPING_FIELDS.map((field) => [field, null])));
const PHASE_LABELS = Object.freeze({
  reading: 'Leyendo archivo', analyzing: 'Analizando estructura', validation: 'Validando archivo',
  preparing: 'Normalizando filas', staging: 'Guardando preparación local', publishing: 'Publicando lista'
});
const ERROR_MESSAGES = Object.freeze({
  SUPPLIER_FILE_TOO_LARGE: 'El archivo supera el límite inicial de 10 MiB.',
  SUPPLIER_FORMAT_UNSUPPORTED: 'Formato no compatible. En esta fase se aceptan Excel .xlsx y CSV UTF-8; PDF y Excel .xls no se interpretan como CSV.',
  SUPPLIER_FILE_CORRUPT: 'El archivo está dañado o no tiene una estructura reconocible.',
  SUPPLIER_FILE_LIMIT_EXCEEDED: 'El archivo supera los límites de hojas, filas, celdas, columnas o expansión ZIP. No se truncó.',
  SUPPLIER_CSV_ENCODING_INVALID: 'El CSV debe estar codificado en UTF-8.',
  SUPPLIER_CSV_QUOTE_INVALID: 'El CSV tiene comillas sin cerrar.',
  SUPPLIER_WORKER_UNAVAILABLE: 'Este navegador no pudo iniciar el worker. El análisis pesado no se ejecutó en la interfaz.',
  SUPPLIER_WORKER_FAILED: 'El worker falló. Cancela o vuelve a intentar con el archivo original.',
  SUPPLIER_IMPORT_CANCELLED: 'La importación se canceló.',
  SUPPLIER_IMPORT_ALREADY_ACTIVE: 'Ya hay una importación activa en este negocio. Termínala o limpia una preparación abandonada antes de iniciar otra.',
  SUPPLIER_OFFLINE_RESOURCES_INCOMPLETE: 'No se pudo verificar la caché opcional. Revisa la conexión y prepara los recursos otra vez.',
  SUPPLIER_PUBLICATION_EVIDENCE_CHANGED: 'La evidencia cambió después de la revisión. Actualiza la revisión y confirma otra vez.',
  SUPPLIER_IMPORT_COUNTS_INVALID: 'La preparación local cambió o está incompleta. No se publicó; vuelve a validar el archivo.',
  SUPPLIER_STORAGE_SPACE_LOW: 'No hay espacio local suficiente. Libera espacio manualmente antes de importar.',
  SUPPLIER_OVERLAP_DECISION_REQUIRED: 'Elige mantener las listas separadas o sustituir una lista solapada.',
  SUPPLIER_FUTURE_LIST_CANNOT_REPLACE_CURRENT: 'Una lista futura no puede archivar la lista vigente antes de su fecha de inicio.',
  SUPPLIER_PUBLICATION_CONFIRMATION_REQUIRED: 'Confirma la publicación para continuar.',
  SUPPLIER_CONTEXT_STALE: 'El negocio o la autoridad cambió. La información anterior se descartó.'
});

const mapError = (error) => {
  if (error?.name === 'QuotaExceededError' || error?.code === 22 || error?.code === 'QuotaExceededError') {
    return ERROR_MESSAGES.SUPPLIER_STORAGE_SPACE_LOW;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false
    && ['SUPPLIER_WORKER_UNAVAILABLE', 'SUPPLIER_WORKER_FAILED'].includes(error?.code)) {
    return 'El Worker de Proveedores no está disponible en la caché de este dispositivo. Conéctate para preparar los recursos opcionales y vuelve a intentar.';
  }
  return ERROR_MESSAGES[error?.code] || error?.message || 'No se pudo completar la operación local.';
};
const safeFilename = (value) => Array.from(String(value || ''), (character) => {
  const code = character.codePointAt(0);
  return character === '/' || character === '\\' || code < 32 || code === 127 ? '_' : character;
}).join('').slice(0, 120);
const columnLabel = (index) => {
  let value = index + 1;
  let label = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
};
const headerValuesFor = (analysis, rowNumber) => analysis?.headerCandidates?.find((row) => row.rowNumber === Number(rowNumber))?.values || [];
const moneyLabel = (money) => {
  if (!money) return 'Sin dato';
  if (money.state === 'zero') return `${money.amount} (cero explícito)`;
  return money.amount === null ? (money.state === 'unknown' ? 'Desconocido' : money.state === 'invalid' ? 'Inválido' : 'Ausente') : money.amount;
};
const formatBytes = (bytes) => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;

function AccessBlocked({ message }) {
  return (
    <main className="ui-page supplier-catalog-page" aria-labelledby="supplier-blocked-title">
      <section ref={protectedSurface} className="ui-card supplier-catalog-blocked" role="alert">
        <h1 id="supplier-blocked-title">Acceso a Proveedores bloqueado</h1>
        <p>{message}</p>
      </section>
    </main>
  );
}

function SupplierListHistory({ lists, timeZone, today, onOpen, onArchive, supplierActive = true }) {
  if (!lists.length) return <p className="supplier-catalog-empty">Todavía no hay listas importadas para este proveedor.</p>;
  return (
    <div className="supplier-catalog-list-wrap">
      <table className="supplier-catalog-list-table">
        <thead><tr><th>Lista</th><th>Estado</th><th>Filas</th><th>Vigencia</th><th>Importada</th><th>Acciones</th></tr></thead>
        <tbody>{lists.map((list) => {
          const status = getSupplierListValidityStatus(list, today, timeZone);
          const labels = { current: 'Vigente', future: 'Futura', expired: 'Vencida', unconfirmed: 'Sin vigencia confirmada', archived: 'Archivada', incomplete: 'Incompleta' };
          return <tr key={list.id}>
            <td><strong>Versión {list.version}</strong><small>{list.filename}</small></td>
            <td><span className={`supplier-catalog-status supplier-catalog-status--${status}`}>{labels[status]}</span></td>
            <td>{list.counts?.total ?? list.offerCount ?? 0}<small>{list.counts ? `${list.counts.valid} válidas · ${list.counts.incomplete} incompletas · ${list.counts.invalid} inválidas · ${list.counts.duplicateRows} duplicadas · ${list.counts.conflictCodes} conflictos` : ''}</small></td>
            <td>{list.validFrom || list.validTo ? `${list.validFrom || '—'} a ${list.validTo || '—'}` : 'No confirmada'}</td>
            <td>{new Date(list.importedAt).toLocaleString('es-MX')}</td>
            <td className="supplier-catalog-row-actions">
              {['published', 'archived'].includes(list.status) && <button type="button" className="btn btn-secondary" onClick={() => onOpen(list)}>
                {list.status === 'archived' || !supplierActive ? 'Consultar historial' : 'Consultar'}
              </button>}
              {list.status === 'published' && <button type="button" className="btn btn-ghost" onClick={() => onArchive(list)}>Archivar</button>}
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  );
}

function SupplierProgress({ controller }) {
  const [progress, setProgress] = useState({ phase: '', progress: 0, processedRows: 0 });
  useImperativeHandle(controller, () => setProgress, []);
  return progress.phase && <div className="supplier-catalog-progress" role="status" aria-live="polite">
          <div><span>{PHASE_LABELS[progress.phase] || progress.phase}</span><span>{progress.progress || 0}%</span></div>
          <progress max="100" value={progress.progress || 0} aria-label="Progreso de importación" />
          {progress.processedRows > 0 && <small>{progress.processedRows} filas guardadas en preparación local.</small>}
        </div>;
}

export default function SupplierCatalogPage({ moduleLoadStartedAt = 0, moduleAssetUrls = null } = {}) {
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const currentDeviceRole = useAppStore((state) => state.currentDeviceRole);
  const currentAdminUser = useAppStore((state) => state.currentAdminUser);
  const companyProfile = useAppStore((state) => state.companyProfile);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const appStatus = useAppStore((state) => state.appStatus);
  const runtimeSnapshot = useActorRuntimeSnapshot();
  const access = readSupplierCatalogAccess();
  const businessTimeZone = companyProfile?.timezone || '';
  const [today, setToday] = useState(null);
  useEffect(() => {
    if (!isValidTimeZone(businessTimeZone)) { setToday(null); return undefined; }
    let timer;
    const update = () => {
      clearTimeout(timer);
      const now = new Date();
      setToday(getBusinessDateKey(now, businessTimeZone));
      const midnight = addBusinessCalendarDays(now, 1, businessTimeZone);
      if (midnight > now) timer = setTimeout(update, midnight - now + 1);
    };
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pageshow', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pageshow', update);
    };
  }, [businessTimeZone]);

  const [suppliers, setSuppliers] = useState([]);
  const [supplierDataAccessKey, setSupplierDataAccessKey] = useState('');
  const [publishedListsSummary, setPublishedListsSummary] = useState([]);
  const [activeSupplierPage, setActiveSupplierPage] = useState(0);
  const [activeSupplierHasMore, setActiveSupplierHasMore] = useState(false);
  const [supplierPageLoading, setSupplierPageLoading] = useState(false);
  const [historySuppliers, setHistorySuppliers] = useState([]);
  const [historySupplierStatus, setHistorySupplierStatus] = useState('active');
  const [historySupplierPage, setHistorySupplierPage] = useState(0);
  const [historySupplierHasMore, setHistorySupplierHasMore] = useState(false);
  const [selectedSupplierRecord, setSelectedSupplierRecord] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [selectedSupplierId, setSelectedSupplierId] = useState('');
  const [lists, setLists] = useState([]);
  const [listPage, setListPage] = useState(0);
  const [listsHasMore, setListsHasMore] = useState(false);
  const [listsLoading, setListsLoading] = useState(false);
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const [newSupplierName, setNewSupplierName] = useState('');
  const [file, setFile] = useState(null);
  const [analysis, setAnalysis] = useState(null);
  const [sheetName, setSheetName] = useState('');
  const [headerRow, setHeaderRow] = useState(1);
  const [headerRowDraft, setHeaderRowDraft] = useState(1);
  const [mapping, setMapping] = useState({ ...INITIAL_MAPPING });
  const [currency, setCurrency] = useState('MXN');
  const [validFrom, setValidFrom] = useState('');
  const [validTo, setValidTo] = useState('');
  const [noValidity, setNoValidity] = useState(false);
  const [preview, setPreview] = useState([]);
  const [previewPage, setPreviewPage] = useState(0);
  const progressRef = useRef(null);
  const setProgress = (value) => progressRef.current?.(value);
  const [importing, setImporting] = useState(false);
  const [operationBusy, setOperationBusy] = useState(false);
  const operationLockRef = useRef(false);
  const operationBusyRef = useRef(false);
  const publishedJobIdRef = useRef(null);
  const [prepared, setPrepared] = useState(null);
  const [stagedRows, setStagedRows] = useState([]);
  const [stagedPage, setStagedPage] = useState(0);
  const [barcodeDrafts, setBarcodeDrafts] = useState({});
  const [barcodeEvidenceDrafts, setBarcodeEvidenceDrafts] = useState({});
  const [publicationReview, setPublicationReview] = useState(null);
  const [overlapChoice, setOverlapChoice] = useState('');
  const [confirmPublication, setConfirmPublication] = useState(false);
  const [queryList, setQueryList] = useState(null);
  const [offerPage, setOfferPage] = useState(0);
  const [offerRows, setOfferRows] = useState([]);
  const [offerHasMore, setOfferHasMore] = useState(false);
  const [offerLoading, setOfferLoading] = useState(false);
  const [offerError, setOfferError] = useState('');
  const [queryAccessKey, setQueryAccessKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [preparingOffline, setPreparingOffline] = useState(false);
  const [offlinePrepared, setOfflinePrepared] = useState(false);
  const [offlineCheckMessage, setOfflineCheckMessage] = useState('');
  const [dragging, setDragging] = useState(false);

  const withOperationLock = async (operation) => {
    if (operationLockRef.current) return false;
    operationLockRef.current = true;
    operationBusyRef.current = true;
    setOperationBusy(true);
    try { return await operation(); }
    finally {
      operationLockRef.current = false;
      operationBusyRef.current = false;
      setOperationBusy(false);
    }
  };
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const workerRef = useRef(null);
  const publicationRef = useRef(null);
  const readGeneration = useRef(0);
  const selectionGeneration = useRef(0);
  const offerRequestGeneration = useRef(0);
  const offerRequestRef = useRef(null);
  const selectedSupplierIdRef = useRef('');
  const activeSupplierPageRef = useRef(0);
  const selectedSupplierRecordRef = useRef(null);
  const queryListRef = useRef(null);
  const offerPageRef = useRef(0);
  const listRequestGeneration = useRef(0);
  const listCursors = useRef([null]);
  const selectedAccessKeyRef = useRef('');
  const revalidateOfferQueryRef = useRef(null);
  const previewGeneration = useRef(0);
  const fileInputRef = useRef(null);

  const headerValues = headerValuesFor(analysis, headerRow);
  const accessKey = access.allowed
    ? `${access.actorKey}:${access.sessionId}:${access.deviceRef}:${access.tenant.opaqueId}:${access.tenant.generation}:${runtimeSnapshot?.generation}:${licenseDetails?.license_key}:${licenseDetails?.valid}:${licenseStatus}:${currentDeviceRole}:${currentAdminUser?.id || currentAdminUser?.admin_user_id || ''}:${gracePeriodEnds || ''}:${appStatus}:${businessTimeZone}`
    : `blocked:${access.code}`;
  selectedAccessKeyRef.current = accessKey;
  selectedSupplierIdRef.current = selectedSupplierId;
  activeSupplierPageRef.current = activeSupplierPage;
  queryListRef.current = queryList;
  offerPageRef.current = offerPage;
  selectedSupplierRecordRef.current = selectedSupplierRecord;
  const selectedSupplier = selectedSupplierRecord?.id === selectedSupplierId
    ? selectedSupplierRecord
    : suppliers.find((supplier) => supplier.id === selectedSupplierId)
      || historySuppliers.find((supplier) => supplier.id === selectedSupplierId) || null;

  const closeOfferQuery = useCallback(() => {
    offerRequestGeneration.current += 1;
    offerRequestRef.current = null;
    queryListRef.current = null;
    setQueryList(null);
    setQueryAccessKey('');
    setOfferRows([]);
    setOfferPage(0);
    setOfferHasMore(false);
    setOfferLoading(false);
    setOfferError('');
  }, []);

  const selectSupplier = useCallback((supplierId, supplierRecord = null) => {
    const nextId = supplierId || '';
    const changed = nextId !== selectedSupplierIdRef.current;
    selectionGeneration.current += 1;
    readGeneration.current += 1;
    setLoading(false);
    if (changed) {
      closeOfferQuery();
      listRequestGeneration.current += 1;
      listCursors.current = [null];
      setLists([]);
      setListPage(0);
      setListsHasMore(false);
      setListsLoading(Boolean(nextId));
    }
    const record = supplierRecord?.id === nextId ? supplierRecord : null;
    selectedSupplierIdRef.current = nextId;
    selectedSupplierRecordRef.current = record;
    setSelectedSupplierRecord(record);
    setSelectedSupplierId(nextId);
    if (changed) setError('');
  }, [closeOfferQuery]);

  const refresh = useCallback(async (supplierId = '', { skipReadyJobId = null } = {}) => {
    if (!access.allowed) return;
    const token = ++readGeneration.current;
    const authorizedKeyAtStart = selectedAccessKeyRef.current;
    const selectedIdAtStart = selectedSupplierIdRef.current;
    const selectionAtStart = selectionGeneration.current;
    const pageAtStart = activeSupplierPageRef.current;
    const isCurrent = () => token === readGeneration.current
      && selectionAtStart === selectionGeneration.current
      && selectedIdAtStart === selectedSupplierIdRef.current
      && pageAtStart === activeSupplierPageRef.current
      && authorizedKeyAtStart === selectedAccessKeyRef.current;
    setLoading(true);
    try {
      const handle = captureSupplierCatalogHandle();
      await recoverStaleSupplierImports(handle);
      handle.assertCurrent();
      if (!isCurrent()) return;
      const [supplierPageRows, nextJobs, selectedRecord, publishedSummary] = await Promise.all([
        listSuppliers(handle, { status: 'active', offset: pageAtStart * 30, limit: 31 }),
        getSupplierImportJobs(handle),
        supplierId ? getSupplierById(handle, supplierId) : Promise.resolve(null),
        getSupplierPublishedListSummary(handle)
      ]);
      handle.assertCurrent();
      if (!isCurrent()) return;
      setPublishedListsSummary(publishedSummary);
      setSupplierDataAccessKey(authorizedKeyAtStart);
      if (!supplierPageRows.length && pageAtStart > 0) {
        setSuppliers([]);
        setActiveSupplierHasMore(false);
        setActiveSupplierPage((page) => Math.max(0, page - 1));
      } else {
        setSuppliers(supplierPageRows.slice(0, 30));
        setActiveSupplierHasMore(supplierPageRows.length > 30);
      }
      let recoveredReadySupplier = null;
      const readyJob = nextJobs.find((job) => job.status === 'ready');
      if (readyJob && readyJob.id !== skipReadyJobId) {
        const ready = await getSupplierReadyImport(handle, readyJob.id);
        handle.assertCurrent();
        if (!isCurrent()) return;
        const readyList = ready?.list;
        if (readyList) {
          const [review, staged, readySupplier] = await Promise.all([
            getSupplierPublicationReview(handle, readyList.id),
            getStagedSupplierOfferPage(handle, readyList.id, { page: 0, pageSize: 10 }),
            getSupplierById(handle, ready.job.supplierId)
          ]);
          handle.assertCurrent();
          if (!isCurrent()) return;
          setPrepared({ jobId: ready.job.id, leaseOwner: ready.job.leaseOwner, list: readyList, job: ready.job });
          setPublicationReview(review);
          setConfirmPublication(false);
          setOverlapChoice('');
          setStagedRows(staged.rows);
          setStagedPage(0);
          recoveredReadySupplier = readySupplier;
          setMessage('Se recuperó una preparación local completa. Revisa y confirma su publicación.');
        }
      }
      if (!isCurrent()) return;
      setJobs(nextJobs);
      if (recoveredReadySupplier) {
        selectSupplier(readyJob.supplierId, recoveredReadySupplier);
      } else if (supplierId && selectedRecord) {
        selectSupplier(supplierId, selectedRecord);
        if (selectedRecord.status === 'archived') {
          setHistorySupplierStatus('archived');
          setHistorySupplierPage(0);
        }
      } else if (!supplierId && !selectedSupplierIdRef.current && supplierPageRows.length) {
        const firstSupplier = supplierPageRows.find((item) => item.status === 'active');
        if (firstSupplier) selectSupplier(firstSupplier.id, firstSupplier);
      }
      if (supplierId) setListRefreshKey((current) => current + 1);
    } catch (caught) {
      if (isCurrent()) setError(mapError(caught));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [access.allowed, selectSupplier]);

  const changeActiveSupplierPage = (nextPage) => {
    readGeneration.current += 1;
    setLoading(false);
    setActiveSupplierPage(nextPage);
  };

  const loadSupplierListPage = useCallback(async (supplierId, page, cursor) => {
    if (!access.allowed || !supplierId) {
      setLists([]); setListsHasMore(false); setListsLoading(false); return;
    }
    const token = ++listRequestGeneration.current;
    const authorizedKey = selectedAccessKeyRef.current;
    setListsLoading(true);
    try {
      const handle = captureSupplierCatalogHandle();
      const result = await getSupplierListPage(handle, supplierId, { cursor, limit: 20 });
      handle.assertCurrent();
      if (token !== listRequestGeneration.current || selectedSupplierIdRef.current !== supplierId
        || selectedAccessKeyRef.current !== authorizedKey) return;
      listCursors.current[page + 1] = result.nextCursor;
      setLists(result.lists);
      setListsHasMore(result.hasMore);
      setListPage(page);
    } catch (caught) {
      if (token === listRequestGeneration.current && selectedSupplierIdRef.current === supplierId
        && selectedAccessKeyRef.current === authorizedKey) setError(mapError(caught));
    } finally {
      if (token === listRequestGeneration.current) setListsLoading(false);
    }
  }, [access.allowed]);

  useEffect(() => {
    if (!access.allowed) return undefined;
    let active = true;
    setSupplierPageLoading(true);
    setSuppliers([]);
    setPublishedListsSummary([]);
    setHistorySuppliers([]);
    setActiveSupplierHasMore(false);
    setHistorySupplierHasMore(false);
    const loadPage = async () => {
      try {
        const handle = captureSupplierCatalogHandle();
        const [activeRows, historyRows] = await Promise.all([
          listSuppliers(handle, { status: 'active', offset: activeSupplierPage * 30, limit: 31 }),
          listSuppliers(handle, { status: historySupplierStatus, offset: historySupplierPage * 30, limit: 31 })
        ]);
        handle.assertCurrent();
        if (!active) return;
        if (!activeRows.length && activeSupplierPage > 0) {
          setActiveSupplierPage((page) => Math.max(0, page - 1));
          return;
        }
        if (!historyRows.length && historySupplierPage > 0) {
          setHistorySupplierPage((page) => Math.max(0, page - 1));
          return;
        }
        setSuppliers(activeRows.slice(0, 30));
        setSupplierDataAccessKey(accessKey);
        setActiveSupplierHasMore(activeRows.length > 30);
        setHistorySuppliers(historyRows.slice(0, 30));
        setHistorySupplierHasMore(historyRows.length > 30);
        const selected = [...activeRows, ...historyRows].find((supplier) => supplier.id === selectedSupplierIdRef.current);
        if (selected) {
          selectedSupplierRecordRef.current = selected;
          setSelectedSupplierRecord(selected);
        }
      } catch (caught) {
        if (active) setError(mapError(caught));
      } finally {
        if (active) setSupplierPageLoading(false);
      }
    };
    void loadPage();
    return () => { active = false; };
  }, [access.allowed, accessKey, activeSupplierPage, historySupplierPage, historySupplierStatus]);

  useEffect(() => {
    if (!access.allowed) return undefined;
    listCursors.current = [null];
    setListPage(0);
    void loadSupplierListPage(selectedSupplierId, 0, null);
    return undefined;
  }, [access.allowed, selectedSupplierId, listRefreshKey, loadSupplierListPage]);

  useEffect(() => {
    publicationRef.current?.abort();
    readGeneration.current += 1;
    offerRequestGeneration.current += 1;
    listRequestGeneration.current += 1;
    selectedSupplierIdRef.current = '';
    selectedSupplierRecordRef.current = null;
    listCursors.current = [null];
    previewGeneration.current += 1;
    workerRef.current?.cancel();
    workerRef.current = null;
    setSuppliers([]);
    setSupplierDataAccessKey('');
    setPublishedListsSummary([]);
    setHistorySuppliers([]);
    setJobs([]);
    setLists([]);
    setSelectedSupplierId('');
    setSelectedSupplierRecord(null);
    setActiveSupplierPage(0);
    if (!access.allowed) setSupplierPageLoading(false);
    setHistorySupplierPage(0);
    setListPage(0);
    setListsHasMore(false);
    setListsLoading(false);
    setImporting(false);
    setFile(null);
    setAnalysis(null);
    setPrepared(null);
    setStagedRows([]);
    setStagedPage(0);
    setBarcodeDrafts({});
    setBarcodeEvidenceDrafts({});
    setPublicationReview(null);
    closeOfferQuery();
    setError('');
    setMessage('');
    if (access.allowed) void refresh('');
  }, [accessKey, access.allowed, closeOfferQuery, refresh]);

  useEffect(() => () => {
    publicationRef.current?.abort();
    readGeneration.current += 1;
    offerRequestGeneration.current += 1;
    listRequestGeneration.current += 1;
    workerRef.current?.terminate();
  }, []);

  useEffect(() => {
    if (!access.allowed || !prepared?.jobId || !prepared?.leaseOwner) return undefined;
    let active = true;
    let pending = false;
    const renew = async () => {
      if (!active || pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const handle = captureSupplierCatalogHandle();
        await renewSupplierImportLease(handle, { jobId: prepared.jobId, leaseOwner: prepared.leaseOwner });
        handle.assertCurrent();
      } catch (caught) {
        if (active && !operationBusyRef.current && publishedJobIdRef.current !== prepared.jobId) {
          setPrepared(null);
          setPublicationReview(null);
          setConfirmPublication(false);
          setError(mapError(caught));
        }
      } finally {
        pending = false;
      }
    };
    const timer = window.setInterval(() => { void renew(); }, 15_000);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') void renew(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [access.allowed, prepared?.jobId, prepared?.leaseOwner]);

  useEffect(() => {
    let active = true;
    const inspect = async () => {
      const assetUrls = collectSupplierModuleAssets({ moduleUrl: SUPPLIER_CATALOG_MODULE_URL,
        preloadedAssetUrls: moduleAssetUrls,
        startedAt: moduleLoadStartedAt,
        resourceEntries: globalThis.performance?.getEntriesByType?.('resource') || [] });
      const result = await inspectSupplierOfflineResources({ assetUrls, workerUrl: getSupplierImportWorkerUrl() });
      if (!active) return;
      setOfflinePrepared(result.ready);
      const workerMissing = result.missing.includes(getSupplierImportWorkerUrl());
      setOfflineCheckMessage(result.ready
        ? 'Página, dependencias, estilos y Worker están presentes en la caché local.'
        : navigator.onLine === false && workerMissing
          ? 'La página está disponible, pero falta el Worker de importación en caché. Conéctate para prepararlo antes de importar offline.'
          : navigator.onLine === false
            ? 'Proveedores no está preparado completamente en este dispositivo. Conéctate para preparar y verificar sus recursos opcionales.'
            : 'La disponibilidad se confirma con la caché real del dispositivo; prepara o verifica sus recursos opcionales antes de trabajar offline.');
    };
    void inspect();
    const onControllerChange = () => { void inspect(); };
    const onConnectionChange = () => { void inspect(); };
    navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);
    window.addEventListener('online', onConnectionChange);
    window.addEventListener('offline', onConnectionChange);
    return () => {
      active = false;
      navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
      window.removeEventListener('online', onConnectionChange);
      window.removeEventListener('offline', onConnectionChange);
    };
  }, [moduleLoadStartedAt, moduleAssetUrls]);

  const updatePreview = useCallback(async (client, page, selectedSheet = sheetName) => {
    if (!client || client.isClosed) return;
    const token = ++previewGeneration.current;
    try {
      const handle = captureSupplierCatalogHandle();
      const result = await client.previewRows({ offset: page * 20, count: 20, sheetName: selectedSheet });
      handle.assertCurrent();
      if (token !== previewGeneration.current) return;
      setPreview(result.rows);
      setPreviewPage(page);
    } catch (caught) {
      if (token === previewGeneration.current) setError(mapError(caught));
    }
  }, [sheetName]);

  const chooseFile = async (nextFile) => {
    workerRef.current?.terminate();
    workerRef.current = null;
    previewGeneration.current += 1;
    setError('');
    setMessage('');
    setAnalysis(null);
    setPrepared(null);
    setPublicationReview(null);
    setFile(nextFile || null);
    setPreview([]);
    if (!nextFile) return;
    if (nextFile.size > SUPPLIER_IMPORT_LIMITS.maxFileBytes) {
      setError(ERROR_MESSAGES.SUPPLIER_FILE_TOO_LARGE);
      return;
    }
    let handle;
    let client;
    try {
      handle = captureSupplierCatalogHandle();
      client = createSupplierImportWorkerClient({ onProgress: (value) => {
        if (value.phase !== 'preparing') setProgress((current) => ({ ...current, ...value }));
      } });
      workerRef.current?.terminate();
      workerRef.current = client;
      setProgress({ phase: 'reading', progress: 0, processedRows: 0 });
      const nextAnalysis = await client.analyze(nextFile);
      handle.assertCurrent();
      setAnalysis(nextAnalysis);
      const firstSheet = nextAnalysis.sheets?.[0] || 'CSV';
      setSheetName(firstSheet);
      setHeaderRow(nextAnalysis.guessedHeaderRow || 1);
      setHeaderRowDraft(nextAnalysis.guessedHeaderRow || 1);
      setMapping(suggestMapping(headerValuesFor(nextAnalysis, nextAnalysis.guessedHeaderRow || 1)));
      await updatePreview(client, 0, firstSheet);
      handle.assertCurrent();
      setMessage(`${nextAnalysis.format.toUpperCase()} validado: ${nextAnalysis.rowCount} filas físicas, ${nextAnalysis.sheets.length} hoja(s), ${formatBytes(nextAnalysis.fileBytes)}.`);
    } catch (caught) {
      client?.terminate();
      if (workerRef.current === client) workerRef.current = null;
      setError(mapError(caught));
    }
  };

  const onSheetChange = async (nextSheet) => {
    setSheetName(nextSheet);
    setError('');
    const client = workerRef.current;
    if (!client) return;
    try {
      const handle = captureSupplierCatalogHandle();
      const result = await client.inspectSheet(nextSheet);
      handle.assertCurrent();
      const nextHeaderRow = result.guessedHeaderRow || 1;
      setHeaderRow(nextHeaderRow);
      setHeaderRowDraft(nextHeaderRow);
      setMapping(suggestMapping(headerValuesFor(result, nextHeaderRow)));
      setAnalysis((current) => ({ ...current, ...result }));
      await updatePreview(client, 0, nextSheet);
    } catch (caught) { setError(mapError(caught)); }
  };

  const onHeaderRowChange = async () => {
    const row = Number(headerRowDraft);
    if (!Number.isInteger(row) || row < 1 || row > analysis.rowCount) { setError('El número de fila de encabezados está fuera del archivo.'); return; }
    const client = workerRef.current;
    if (!client) return;
    try {
      const handle = captureSupplierCatalogHandle();
      const result = await client.inspectHeaderRow({ rowNumber: row, sheetName });
      handle.assertCurrent();
      setHeaderRow(row);
      setAnalysis((current) => ({ ...current, headerCandidates: [
        ...(current.headerCandidates || []).filter((candidate) => candidate.rowNumber !== row), result
      ] }));
      setMapping(suggestMapping(result.values));
      setError('');
    } catch (caught) { setError(mapError(caught)); }
  };

  const startImport = async () => {
    setError(''); setMessage('');
    if (prepared) { setError('Publica o descarta la preparación actual antes de iniciar otra importación.'); return; }
    setPublicationReview(null); setPrepared(null);
    setStagedRows([]); setBarcodeDrafts({}); setBarcodeEvidenceDrafts({});
    if (!analysis || !workerRef.current) { setError('Selecciona y analiza un archivo primero.'); return; }
    if (!selectedSupplierId && !newSupplierName.trim()) { setError('Selecciona o registra un proveedor.'); return; }
    if (!Number.isInteger(mapping.barcode) || !Number.isInteger(mapping.description)) {
      setError('Confirma las columnas de código de barras y descripción.'); return;
    }
    if (Number.isInteger(mapping.listPrice) && mapping.listPrice === mapping.finalPrice) {
      setError('Precio de lista y precio final deben provenir de columnas distintas. Revisa el mapeo.'); return;
    }
    if (noValidity && (validFrom || validTo)) { setError('Quita las fechas o confirma una vigencia para la lista.'); return; }
    if (!validFrom && !validTo && !noValidity) { setError('Confirma fechas o marca que la lista no tiene una vigencia indicada.'); return; }
    if ((validFrom && !validateCalendarDateKey(validFrom)) || (validTo && !validateCalendarDateKey(validTo))
      || (validFrom && validTo && validFrom > validTo)) { setError('Revisa el rango de vigencia. La fecha final debe ser igual o posterior a la inicial.'); return; }
    let supplierId = selectedSupplierId;
    const client = workerRef.current;
    let leaseOwner = null;
    let jobId = null;
    let handle;
    try {
      setImporting(true);
      handle = captureSupplierCatalogHandle();
      if (!supplierId) {
        const created = await createSupplier(handle, newSupplierName);
        supplierId = created.id;
        selectSupplier(supplierId, created);
        setNewSupplierName('');
      }
      handle.assertCurrent();
      const template = {
        signature: JSON.stringify({ columns: analysis.columnCount, headers: headerValuesFor(analysis, headerRow) }),
        format: analysis.format
      };
      const started = await startSupplierImport(handle, {
        supplierId, analysis, mapping, headerRow, sheetName, currency,
        validFrom: validFrom || null, validTo: validTo || null,
        validityConfirmed: Boolean(validFrom || validTo), importTemplate: template
      });
      if (started.duplicate) {
        setMessage(`La misma lista ya existe como versión ${started.existingList.version}; no se duplicaron sus filas.`);
        client.terminate(); workerRef.current = null;
        await refresh(supplierId);
        return;
      }
      jobId = started.job.id;
      leaseOwner = started.leaseOwner;
      setProgress({ phase: 'preparing', progress: 0, processedRows: 0 });
      let offset = 0;
      let lastProgress = -Infinity;
      while (offset < analysis.rowCount) {
        handle.assertCurrent();
        if (!client || client.isClosed) throw Object.assign(new Error('SUPPLIER_WORKER_FAILED'), { code: 'SUPPLIER_WORKER_FAILED' });
        const batch = await client.requestBatch({
          offset, count: SUPPLIER_IMPORT_LIMITS.batchSize, mapping, durableProgress: true,
          options: { currency, listValidFrom: validFrom || null, listValidTo: validTo || null }, headerRow, sheetName
        });
        // End the worker delivery task before starting a write. Never yield
        // inside a transaction or start another batch after cancellation.
        if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
        handle.assertCurrent();
        if (workerRef.current !== client || client.isClosed) {
          throw Object.assign(new Error('SUPPLIER_IMPORT_CANCELLED'), { code: 'SUPPLIER_IMPORT_CANCELLED' });
        }
        const saved = await stageSupplierImportBatch(handle, {
          jobId, leaseOwner, rows: batch.rows, offset, nextOffset: batch.nextOffset, totalRows: analysis.rowCount,
          summary: batch.summary, conflictBarcodes: batch.conflictBarcodes
        });
        if (performance.now() - lastProgress >= 150 || batch.nextOffset === analysis.rowCount) {
          lastProgress = performance.now();
          setProgress({ phase: 'staging', progress: saved.progress, processedRows: saved.processedRows });
        }
        if (batch.nextOffset <= offset) throw Object.assign(new Error('SUPPLIER_WORKER_INVALID_MESSAGE'), { code: 'SUPPLIER_WORKER_INVALID_MESSAGE' });
        offset = batch.nextOffset;
      }
      handle.assertCurrent();
      // Abort the current transaction as soon as the import is cancelled or unmounted.
      const active = { ...handle, assertCurrent: () => {
        if (workerRef.current !== client || client.isClosed) {
          throw Object.assign(new Error('SUPPLIER_IMPORT_CANCELLED'), { code: 'SUPPLIER_IMPORT_CANCELLED' });
        }
        return handle.assertCurrent();
      } };
      const result = await finishSupplierImportStaging(active, { jobId, leaseOwner });

      const staged = await getStagedSupplierOfferPage(handle, result.list.id, { page: 0, pageSize: 10 });
      setStagedRows(staged.rows);
      setStagedPage(0);
      setProgress({ phase: 'staging', progress: 100, processedRows: result.list.counts.total });
      const review = result.review;
      active.assertCurrent();
      setPrepared({ jobId, leaseOwner, list: result.list, job: result.job });
      handle.assertCurrent();
      setPublicationReview(review);
      setOverlapChoice('');
      setConfirmPublication(false);
      setMessage('La preparación local terminó. Revisa los conteos, la vigencia y cualquier solapamiento antes de publicar.');
      await refresh(supplierId, { skipReadyJobId: jobId });
    } catch (caught) {
      if (caught?.code === 'SUPPLIER_IMPORT_CANCELLED') setMessage(ERROR_MESSAGES.SUPPLIER_IMPORT_CANCELLED);
      else setError(mapError(caught));
      if (handle && jobId && !['SUPPLIER_CONTEXT_STALE', 'SUPPLIER_ACTOR_REQUIRED', 'SUPPLIER_ADMIN_REQUIRED', 'SUPPLIER_PRO_REQUIRED'].includes(caught?.code)) {
        try { await cancelSupplierImport(handle, { jobId, leaseOwner }); } catch { /* stale authority leaves staging rows inaccessible */ }
      }
    } finally {
      setImporting(false);
      client?.terminate();
      if (workerRef.current === client) workerRef.current = null;
    }
  };

  const cancelImport = async () => withOperationLock(async () => {
    const client = workerRef.current;
    const staged = prepared;
    client?.cancel();
    workerRef.current = null;
    if (staged) {
      try {
        const handle = captureSupplierCatalogHandle();
        await cancelSupplierImport(handle, { jobId: staged.jobId, leaseOwner: staged.leaseOwner });
      } catch { /* the visible worker is stopped even when authority is gone */ }
    }
    setImporting(false);
    setPrepared(null);
    setStagedRows([]);
    setBarcodeDrafts({});
    setBarcodeEvidenceDrafts({});
    setPublicationReview(null);
    setMessage(ERROR_MESSAGES.SUPPLIER_IMPORT_CANCELLED);
  });

  const publish = async () => withOperationLock(async () => {
    if (!prepared || !publicationReview || !confirmPublication) return;
    setError(''); setMessage('');
    setProgress({ phase: 'publishing', progress: 0, processedRows: prepared.list.counts.total });
    const controller = new AbortController();
    publicationRef.current = controller;
    try {
      const handle = captureSupplierCatalogHandle();
      const choice = publicationReview.overlapping.length ? overlapChoice : 'none';
      const publishing = { ...handle, assertCurrent: () => {
        if (controller.signal.aborted) throw Object.assign(new Error('SUPPLIER_IMPORT_CANCELLED'),
          { code: 'SUPPLIER_IMPORT_CANCELLED' });
        return handle.assertCurrent();
      } };
      const published = await publishSupplierList(publishing, {
        listId: prepared.list.id,
        jobId: prepared.jobId,
        leaseOwner: prepared.leaseOwner,
        keepSeparate: choice === 'separate',
        replaceListId: choice.startsWith('replace:') ? choice.slice('replace:'.length) : null,
        confirmation: true,
        confirmationEvidenceDigest: publicationReview.evidenceDigest
      });
      handle.assertCurrent();
      publishedJobIdRef.current = prepared.jobId;
      setPrepared(null); setPublicationReview(null); setConfirmPublication(false);
      setProgress({ phase: 'publishing', progress: 100, processedRows: published.offerCount });
      setMessage(`Versión ${published.version} publicada localmente.`);
      await refresh(published.supplierId);
    } catch (caught) { setError(mapError(caught)); }
    finally { publicationRef.current = null; }
  });

  const updateStagedPage = async (page) => {
    if (!prepared || page < 0) return;
    try {
      const handle = captureSupplierCatalogHandle();
      const result = await getStagedSupplierOfferPage(handle, prepared.list.id, { page, pageSize: 10 });
      handle.assertCurrent();
      setStagedRows(result.rows);
      setStagedPage(page);
    } catch (caught) { setError(mapError(caught)); }
  };

  const saveBarcodeCorrection = async (offer) => withOperationLock(async () => {
    const corrected = barcodeDrafts[offer.id] ?? offer.barcode ?? '';
    try {
      const handle = captureSupplierCatalogHandle();
      await correctStagedSupplierBarcode(handle, {
        listId: prepared.list.id, offerId: offer.id, barcode: corrected,
        evidence: barcodeEvidenceDrafts[offer.id] || '', leaseOwner: prepared.leaseOwner
      });
      const recalculated = await finishSupplierImportStaging(handle, { jobId: prepared.jobId, leaseOwner: prepared.leaseOwner });
      const staged = await getStagedSupplierOfferPage(handle, prepared.list.id, { page: stagedPage, pageSize: 10 });
      const review = recalculated.review;
      handle.assertCurrent();
      setPrepared((current) => current ? { ...current, list: recalculated.list, job: recalculated.job } : current);
      setPublicationReview(review);
      setConfirmPublication(false);
      setOverlapChoice('');
      setStagedRows(staged.rows);
      setBarcodeDrafts((current) => { const next = { ...current }; delete next[offer.id]; return next; });
      setBarcodeEvidenceDrafts((current) => { const next = { ...current }; delete next[offer.id]; return next; });
      setMessage(`Se guardó el código corregido en la fila ${offer.sourceRow}. Revisa de nuevo los conteos antes de publicar.`);
    } catch (caught) { setError(mapError(caught)); }
  });

  const cleanupJob = async (job) => withOperationLock(async () => {
    try {
      const handle = captureSupplierCatalogHandle();
      const cleaned = await cleanupStagedSupplierImport(handle, job.id);
      if (!cleaned && job.status === 'ready') {
        setMessage('Esta preparación aún conserva un lease de revisión activo en otra sesión; no se eliminó.');
      }
      await refresh(selectedSupplierId);
    } catch (caught) { setError(mapError(caught)); }
  });

  const runOfferPageQuery = useCallback(async (listId, supplierId, page, { keepList = false, history = false } = {}) => {
    const token = ++offerRequestGeneration.current;
    const authorizedKey = selectedAccessKeyRef.current;
    const request = { token, listId, supplierId, page, authorizedKey, history };
    offerRequestRef.current = request;
    if (!keepList) {
      queryListRef.current = null;
      setQueryList(null);
      setQueryAccessKey('');
      setOfferHasMore(false);
    }
    offerPageRef.current = page;
    setOfferPage(page);
    setOfferRows([]);
    setOfferLoading(true);
    setOfferError('');
    const current = () => offerRequestRef.current === request
      && token === offerRequestGeneration.current
      && selectedSupplierIdRef.current === supplierId
      && selectedAccessKeyRef.current === authorizedKey;
    try {
      const handle = captureSupplierCatalogHandle();
      const readPage = history ? getSupplierHistoricalOfferPage : getSupplierOfferPage;
      const result = await readPage(handle, listId, { supplierId, page, pageSize: 10 });
      handle.assertCurrent();
      if (!current()) return;
      if (!result.list || result.list.id !== listId || result.list.supplierId !== supplierId
        || (result.list.status !== 'published' && !(history && result.list.status === 'archived'))) {
        closeOfferQuery();
        setOfferError('La lista dejó de estar publicada o ya no pertenece al proveedor seleccionado.');
        return;
      }
      queryListRef.current = result.list;
      setQueryList(result.list);
      setQueryAccessKey(authorizedKey);
      setOfferRows(result.rows);
      setOfferPage(page);
      setOfferHasMore(Boolean(result.hasMore));
    } catch (caught) {
      if (current()) {
        closeOfferQuery();
        setOfferError(mapError(caught));
      }
    } finally {
      if (current()) setOfferLoading(false);
    }
  }, [closeOfferQuery]);

  const openList = (list) => {
    const supplierId = selectedSupplierIdRef.current;
    if (!supplierId || list.supplierId !== supplierId) {
      closeOfferQuery();
      setOfferError('Selecciona el proveedor propietario de esta lista antes de consultarla.');
      return;
    }
    setError('');
    const history = list.status === 'archived' || selectedSupplierRecordRef.current?.status === 'archived';
    void runOfferPageQuery(list.id, supplierId, 0, { history });
  };

  const changeOfferPage = (page) => {
    const current = queryListRef.current;
    if (!current || page < 0 || current.supplierId !== selectedSupplierIdRef.current) return;
    if (page > offerPageRef.current && !offerHasMore) return;
    void runOfferPageQuery(current.id, current.supplierId, page, { keepList: true, history: offerRequestRef.current?.history === true });
  };

  const revalidateOpenOfferQuery = useCallback(() => {
    const request = offerRequestRef.current;
    if (!request) return;
    if (request.supplierId !== selectedSupplierIdRef.current || request.authorizedKey !== selectedAccessKeyRef.current) {
      closeOfferQuery();
      return;
    }
    closeOfferQuery();
    void runOfferPageQuery(request.listId, request.supplierId, request.page, { keepList: true, history: request.history });
  }, [closeOfferQuery, runOfferPageQuery]);
  revalidateOfferQueryRef.current = revalidateOpenOfferQuery;
  const visibleQueryList = queryList && queryAccessKey === accessKey
    && queryList.supplierId === selectedSupplierId ? queryList : null;
  const queryValidity = visibleQueryList
    ? getSupplierListValidityStatus(visibleQueryList, today, businessTimeZone) : '';
  const queryValidityLabel = ({ current: 'Vigente', future: 'Futura', expired: 'Vencida',
    unconfirmed: 'Sin vigencia confirmada', archived: 'Archivada', incomplete: 'Incompleta' })[queryValidity] || '';

  useEffect(() => {
    if (!access.allowed) return undefined;
    let handle;
    try { handle = captureSupplierCatalogHandle(); } catch { return undefined; }
    return subscribeSupplierCatalogChanges(handle, (change) => {
      const supplierId = selectedSupplierIdRef.current;
      if (supplierId && change.supplierId === supplierId) {
        const offerRequest = offerRequestRef.current;
        const affectsOpenQuery = offerRequest?.supplierId === supplierId
          && (change.changeType === 'supplier-status'
            || (change.changeType === 'list-archived' && change.listId === offerRequest.listId)
            || (change.changeType === 'list-published'
              && (change.listId === offerRequest.listId || change.replacedListId === offerRequest.listId)));
        if (affectsOpenQuery) revalidateOfferQueryRef.current?.();
      }
      void refresh(supplierId);
    });
  }, [access.allowed, accessKey, refresh]);

  useEffect(() => {
    if (!access.allowed) return undefined;
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      const supplierId = selectedSupplierIdRef.current;
      if (!supplierId) return;
      if (offerRequestRef.current?.supplierId === supplierId) revalidateOfferQueryRef.current?.();
      void refresh(supplierId);
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('focus', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('focus', resume);
    };
  }, [access.allowed, accessKey, refresh]);

  const onArchive = async (list) => {
    if (!window.confirm(`¿Archivar la versión ${list.version} de esta lista?`)) return;
    try {
      const handle = captureSupplierCatalogHandle();
      await archiveSupplierList(handle, list.id);
      handle.assertCurrent();
      const currentSupplierId = selectedSupplierIdRef.current;
      if (currentSupplierId === list.supplierId) {
        setMessage(`La versión ${list.version} quedó archivada.`);
      }
      await refresh(currentSupplierId);
    } catch (caught) {
      if (selectedSupplierIdRef.current === list.supplierId) setError(mapError(caught));
    }
  };

  const archiveSelectedSupplier = async (supplierRecord) => {
    if (!supplierRecord) return;
    const archivedSupplierId = supplierRecord.id;
    if (!window.confirm(`¿Archivar al proveedor ${supplierRecord.name}?`)) return;
    try {
      const updated = await setSupplierStatus(captureSupplierCatalogHandle(), archivedSupplierId, 'archived');
      const currentSupplierId = selectedSupplierIdRef.current;
      if (currentSupplierId === updated.id) {
        closeOfferQuery();
        selectedSupplierRecordRef.current = updated;
        setSelectedSupplierRecord(updated);
        setHistorySupplierStatus('archived');
        setHistorySupplierPage(0);
      }
      await refresh(currentSupplierId);
    } catch (caught) {
      if (selectedSupplierIdRef.current === archivedSupplierId) setError(mapError(caught));
    }
  };

  const prepareOffline = async () => {
    setPreparingOffline(true); setError(''); setMessage('');
    try {
      await prepareSupplierImportWorker();
      const assetUrls = collectSupplierModuleAssets({ moduleUrl: SUPPLIER_CATALOG_MODULE_URL,
        preloadedAssetUrls: moduleAssetUrls,
        startedAt: moduleLoadStartedAt,
        resourceEntries: globalThis.performance?.getEntriesByType?.('resource') || [] });
      const result = await inspectSupplierOfflineResources({ assetUrls, workerUrl: getSupplierImportWorkerUrl() });
      setOfflinePrepared(result.ready);
      if (!result.ready) {
        throw Object.assign(new Error('SUPPLIER_OFFLINE_RESOURCES_INCOMPLETE'), { code: 'SUPPLIER_OFFLINE_RESOURCES_INCOMPLETE' });
      }
      setOfflineCheckMessage('Página, dependencias, estilos y Worker confirmados en Cache Storage.');
      setMessage('Proveedores y su Worker están listos en la caché local para futuras sesiones offline.');
    } catch (caught) { setError(mapError(caught)); }
    finally { setPreparingOffline(false); }
  };

  const updateMapping = (field, value) => setMapping((current) => ({ ...current, [field]: value === '' ? null : Number(value) }));
  const selectedHeaderSignature = useMemo(() => JSON.stringify({ columns: analysis?.columnCount, headers: headerValues }), [analysis?.columnCount, headerValues]);
  const templateChanged = Boolean(selectedSupplier?.importTemplate?.signature
    && selectedSupplier.importTemplate.signature !== selectedHeaderSignature);

  const columnOptions = useMemo(() => analysis && (
    Array.from({ length: analysis.columnCount }, (_, index) => <option key={index} value={index}>Columna {columnLabel(index)}: {String(headerValues[index] || `Campo ${columnLabel(index)}`).slice(0, 70)}</option>)
  ), [analysis, headerValues]);

  const previewTable = useMemo(() => analysis && (
    <table className="supplier-catalog-preview-table"><thead><tr><th>Fila</th>{Array.from({ length: analysis.columnCount }, (_, index) => <th key={index}>{columnLabel(index)}</th>)}</tr></thead>
      <tbody>{preview.map((row) => <tr key={row.rowNumber}><th scope="row">{row.rowNumber}</th>{row.cells.map((cell, index) => <td key={index}>{cell.value}</td>)}</tr>)}</tbody>
    </table>
  ), [analysis, preview]);

  const openSupplierManagement = useCallback(() => {
    const section = document.getElementById('supplier-management');
    if (section) { section.open = true; section.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }, []);

  if (!access.allowed) return <AccessBlocked message={access.message} />;

  return (
    <main ref={protectedSurface} className="ui-page supplier-catalog-page" aria-labelledby="supplier-catalog-title">
      <header className="ui-page__header supplier-catalog-header">
        <div><h1 className="ui-page__title" id="supplier-catalog-title">Proveedores</h1><p>Listas comerciales de compra almacenadas localmente.</p></div>
        <button type="button" className="btn btn-secondary" onClick={prepareOffline} disabled={preparingOffline}>
          {preparingOffline ? 'Verificando recursos…' : offlinePrepared ? 'Recursos listos offline' : 'Preparar / verificar uso offline'}
        </button>
      </header>

      <p className="supplier-catalog-offline-note" role="status">{offlineCheckMessage || 'Comprobando disponibilidad de página, dependencias, estilos y Worker en la caché local.'}</p>

      {(error || message) && <div className={`supplier-catalog-message ${error ? 'supplier-catalog-message--error' : ''}`} role={error ? 'alert' : 'status'}>{error || message}</div>}

      <SupplierOfferExplorer access={access} accessKey={accessKey} today={today} timeZone={businessTimeZone}
        suppliers={supplierDataAccessKey === accessKey ? suppliers : []}
        publishedLists={supplierDataAccessKey === accessKey ? publishedListsSummary : []}
        onManage={openSupplierManagement} />

      <details id="supplier-management" className="supplier-catalog-management">
        <summary><span><strong>Administrar proveedores e importaciones</strong><small>Importar listas, revisar versiones, archivar y recuperar cargas</small></span><span className="supplier-catalog-management-chevron" aria-hidden="true">⌄</span></summary>
      <section className="ui-card supplier-catalog-import" aria-labelledby="supplier-import-title">
        <div className="supplier-catalog-section-heading"><div><h2 id="supplier-import-title">Importar lista</h2><p>El archivo se analiza en un worker local. No se sube ni se guarda el binario original.</p></div></div>
        <div className="supplier-catalog-form-grid">
          <label className="supplier-catalog-field">Proveedor
            <select className="form-input" value={selectedSupplierId} onChange={(event) => selectSupplier(event.target.value,
              [...suppliers, ...historySuppliers].find((supplier) => supplier.id === event.target.value) || selectedSupplier)} disabled={importing || operationBusy || Boolean(prepared)}>
              <option value="">Registrar proveedor nuevo…</option>
              {suppliers.filter((supplier) => supplier.status === 'active').map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}
              {selectedSupplier?.status === 'active' && !suppliers.some((supplier) => supplier.id === selectedSupplier.id)
                && <option value={selectedSupplier.id}>{selectedSupplier.name}</option>}
              {selectedSupplier?.status === 'archived' && !suppliers.some((supplier) => supplier.id === selectedSupplier.id)
                && <option value={selectedSupplier.id} disabled>{selectedSupplier.name} · archivado</option>}
            </select>
          </label>
          <div className="supplier-catalog-pager" role="group" aria-label="Páginas de proveedores activos">
            <button type="button" className="btn btn-secondary" aria-label="Proveedores activos anteriores" disabled={activeSupplierPage === 0 || supplierPageLoading || importing || operationBusy || Boolean(prepared)}
              onClick={() => changeActiveSupplierPage(Math.max(0, activeSupplierPageRef.current - 1))}>Anterior</button>
            <span>Proveedores activos · página {activeSupplierPage + 1}</span>
            <button type="button" className="btn btn-secondary" aria-label="Más proveedores activos" disabled={!activeSupplierHasMore || supplierPageLoading || importing || operationBusy || Boolean(prepared)}
              onClick={() => changeActiveSupplierPage(activeSupplierPageRef.current + 1)}>Siguiente</button>
          </div>
          {!selectedSupplierId && <label className="supplier-catalog-field">Nombre del proveedor
            <input className="form-input" value={newSupplierName} maxLength={120} onChange={(event) => setNewSupplierName(event.target.value)} disabled={importing} />
          </label>}
          <div className="supplier-catalog-field supplier-catalog-field--file">
            <span>Archivo .xlsx o .csv</span>
            <button type="button" className={`supplier-catalog-dropzone ${dragging ? 'is-dragging' : ''}`} onClick={() => fileInputRef.current?.click()}
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => { event.preventDefault(); setDragging(false); void chooseFile(event.dataTransfer.files?.[0]); }}
              disabled={importing || Boolean(prepared)}>
              <span aria-hidden="true">⇧</span>{file ? `${safeFilename(file.name)} · ${formatBytes(file.size)}` : 'Arrastra o selecciona un archivo'}
            </button>
            <input ref={fileInputRef} className="supplier-catalog-visually-hidden" type="file" accept=".xlsx,.csv" onChange={(event) => void chooseFile(event.target.files?.[0])} disabled={importing || Boolean(prepared)} />
          </div>
        </div>

        {analysis && <>
          <div className="supplier-catalog-file-meta" aria-live="polite">
            <span>{analysis.format.toUpperCase()} · {analysis.rowCount} filas físicas · {analysis.columnCount} columnas</span>
            {analysis.delimiter && <span>Separador {analysis.delimiter === ';' ? 'punto y coma' : 'coma'}</span>}
          </div>
          {analysis.sheets.length > 1 && <label className="supplier-catalog-field supplier-catalog-sheet">Hoja
            <select className="form-input" value={sheetName} onChange={(event) => void onSheetChange(event.target.value)} disabled={importing}>
              {analysis.sheets.map((sheet) => <option key={sheet} value={sheet}>{sheet}</option>)}
            </select>
          </label>}
          <div className="supplier-catalog-form-grid supplier-catalog-form-grid--mapping">
            <label className="supplier-catalog-field">Fila de encabezados
              <span className="supplier-catalog-header-row-control"><input className="form-input" type="number" min="1" max={analysis.rowCount} value={headerRowDraft} onChange={(event) => setHeaderRowDraft(event.target.value)} disabled={importing} /><button type="button" className="btn btn-secondary" onClick={() => void onHeaderRowChange()} disabled={importing}>Usar fila</button></span>
              <small>Detectada: fila {analysis.guessedHeaderRow}. Revisa la vista previa.</small>
            </label>
            {MAPPING_FIELDS.map((field) => <label className="supplier-catalog-field" key={field}>{FIELD_LABELS[field]}
              <select className="form-input" value={mapping[field] ?? ''} onChange={(event) => updateMapping(field, event.target.value)} disabled={importing}>
                <option value="">Sin columna</option>
                {columnOptions}
              </select>
            </label>)}
          </div>
          {templateChanged && <p className="supplier-catalog-inline-warning" role="status">La estructura de este archivo cambió respecto a la plantilla local. Revisa todas las columnas antes de continuar.</p>}

          <div className="supplier-catalog-form-grid supplier-catalog-form-grid--confirm">
            <label className="supplier-catalog-field">Moneda de esta lista
              <select className="form-input" value={currency} onChange={(event) => setCurrency(event.target.value)} disabled={importing}>
                <option value="MXN">MXN — peso mexicano</option><option value="USD">USD — dólar estadounidense</option><option value="CAD">CAD — dólar canadiense</option><option value="EUR">EUR — euro</option>
              </select>
            </label>
            <label className="supplier-catalog-field">Vigencia desde
              <input className="form-input" type="date" value={validFrom} onChange={(event) => setValidFrom(event.target.value)} disabled={importing || noValidity} />
            </label>
            <label className="supplier-catalog-field">Vigencia hasta (inclusive)
              <input className="form-input" type="date" value={validTo} onChange={(event) => setValidTo(event.target.value)} disabled={importing || noValidity} />
            </label>
            <label className="supplier-catalog-check"><input type="checkbox" checked={noValidity} onChange={(event) => { setNoValidity(event.target.checked); if (event.target.checked) { setValidFrom(''); setValidTo(''); } }} disabled={importing} /> Confirmo que el proveedor no indicó una vigencia general utilizable.</label>
          </div>
          {!isValidTimeZone(businessTimeZone) && <p className="supplier-catalog-inline-warning">El negocio no tiene una zona horaria IANA confirmada. Las fechas importadas quedarán sin estado comercial hasta confirmar la zona del negocio.</p>}

          <div className="supplier-catalog-preview-heading"><h3>Vista previa</h3><span>Filas {previewPage * 20 + 1}–{Math.min((previewPage + 1) * 20, analysis.rowCount)} de {analysis.rowCount}</span></div>
          <div className="supplier-catalog-preview-wrap">
            {previewTable}
          </div>
          <div className="supplier-catalog-pager">
            <button type="button" className="btn btn-secondary" disabled={previewPage === 0 || importing} onClick={() => void updatePreview(workerRef.current, Math.max(0, previewPage - 1))}>Anterior</button>
            <button type="button" className="btn btn-secondary" disabled={(previewPage + 1) * 20 >= analysis.rowCount || importing} onClick={() => void updatePreview(workerRef.current, previewPage + 1)}>Siguiente</button>
          </div>
        </>}

        <SupplierProgress controller={progressRef} />
        <div className="supplier-catalog-actions">
          <button type="button" className="btn btn-primary" disabled={importing || Boolean(prepared) || !analysis
            || (selectedSupplierId ? selectedSupplier?.status !== 'active' : !newSupplierName.trim())} onClick={() => void startImport()}>
            {importing ? 'Preparando lista…' : 'Validar y preparar lista'}
          </button>
          {importing && <button type="button" className="btn btn-secondary" disabled={operationBusy} onClick={() => void cancelImport()}>Cancelar importación</button>}
        </div>
      </section>

      {prepared && publicationReview && <section className="ui-card supplier-catalog-review" aria-labelledby="supplier-review-title">
        <h2 id="supplier-review-title">Revisión antes de publicar</h2>
        <p>{prepared.list.filename} · {prepared.list.sourceRowCount ?? prepared.list.rowCount} filas físicas · {prepared.list.format.toUpperCase()}</p>
        <dl className="supplier-catalog-counts">
          <div><dt>Válidas</dt><dd>{prepared.list.counts.valid}</dd></div><div><dt>Incompletas</dt><dd>{prepared.list.counts.incomplete}</dd></div>
          <div><dt>Inválidas</dt><dd>{prepared.list.counts.invalid}</dd></div><div><dt>Filas repetidas</dt><dd>{prepared.list.counts.duplicateRows}</dd></div>
          <div><dt>Códigos conflictivos</dt><dd>{prepared.list.counts.conflictCodes}</dd></div><div><dt>Filas no oferta</dt><dd>{prepared.list.counts.ignored}</dd></div>
        </dl>
        <p>Vigencia de lista: {prepared.list.validityConfirmed ? `${prepared.list.validFrom || '—'} a ${prepared.list.validTo || '—'} (fecha final inclusiva)` : 'sin vigencia confirmada'} · Zona del negocio: {businessTimeZone || 'sin confirmar'}.</p>
        {prepared.list.counts.conflictCodes > 0 && <p className="supplier-catalog-inline-warning" role="status">Los códigos con precios o presentaciones incompatibles se conservan con evidencia y no se resolverán automáticamente.</p>}
        {prepared.list.counts.incomplete > 0 && <p className="supplier-catalog-inline-warning" role="status">Revisa las filas incompletas. Los códigos numéricos de Excel no se reconstruyen; puedes escribir una corrección con evidencia antes de publicar.</p>}
        {stagedRows.length > 0 && <>
          <div className="supplier-catalog-preview-heading"><h3>Filas preparadas</h3><span>Página {stagedPage + 1} · máximo 10 filas visibles</span></div>
          <div className="supplier-catalog-preview-wrap"><table className="supplier-catalog-preview-table"><thead><tr><th>Fila</th><th>Código de barras</th><th>Descripción</th><th>Precio final</th><th>Calidad y evidencia</th></tr></thead>
            <tbody>{stagedRows.map((offer) => <tr key={offer.id}><th scope="row">{offer.sourceRow}</th><td>
              {offer.barcodeState === 'unknown' ? <div className="supplier-catalog-barcode-correction">
                <input className="form-input" inputMode="numeric" aria-label={`Código verificado fila ${offer.sourceRow}`} value={barcodeDrafts[offer.id] || ''} onChange={(event) => setBarcodeDrafts((current) => ({ ...current, [offer.id]: event.target.value }))} />
                <input className="form-input" aria-label={`Evidencia del código fila ${offer.sourceRow}`} placeholder="Verificación (empaque, factura…)" maxLength={300} value={barcodeEvidenceDrafts[offer.id] || ''} onChange={(event) => setBarcodeEvidenceDrafts((current) => ({ ...current, [offer.id]: event.target.value }))} />
                <button type="button" className="btn btn-secondary" disabled={operationBusy} onClick={() => void saveBarcodeCorrection(offer)}>Guardar código verificado</button>
              </div> : offer.barcode || '—'}
            </td><td>{offer.description || '—'}</td><td>{moneyLabel(offer.finalPrice)} {offer.currency}</td><td>{offer.quality}<small>{offer.issues?.join(', ') || 'Sin alertas de campo'}</small>{offer.promotionPeriod && <small>Periodo fuente: {offer.promotionPeriod}</small>}</td></tr>)}</tbody>
          </table></div>
          <div className="supplier-catalog-pager"><button type="button" className="btn btn-secondary" disabled={stagedPage === 0} onClick={() => void updateStagedPage(stagedPage - 1)}>Anterior</button><button type="button" className="btn btn-secondary" disabled={(stagedPage + 1) * 10 >= prepared.list.counts.total} onClick={() => void updateStagedPage(stagedPage + 1)}>Siguiente</button></div>
        </>}
        {!prepared.list.usable && <p role="status">Sin ofertas utilizables. Puedes conservar esta lista por separado.</p>}
        {publicationReview.overlapping.length > 0 && <fieldset className="supplier-catalog-overlap-choice"><legend>Se solapa con otra versión del proveedor. Elige una decisión explícita.</legend>
          <label><input type="radio" name="overlap" value="separate" checked={overlapChoice === 'separate'} onChange={() => setOverlapChoice('separate')} /> Mantener ambas listas separadas, sin afirmar precedencia.</label>
          {publicationReview.overlapping.map((candidate) => <label key={candidate.id}><input type="radio" name="overlap" disabled={!prepared.list.usable} value={`replace:${candidate.id}`} checked={overlapChoice === `replace:${candidate.id}`} onChange={() => setOverlapChoice(`replace:${candidate.id}`)} /> Sustituir y archivar versión {candidate.version} ({candidate.validFrom || '—'} a {candidate.validTo || '—'}).</label>)}
        </fieldset>}
        <label className="supplier-catalog-check"><input type="checkbox" checked={confirmPublication} disabled={operationBusy} onChange={(event) => setConfirmPublication(event.target.checked)} /> Revisé el mapeo, los conteos, la moneda y la vigencia. Confirmo publicar esta versión local.</label>
        <div className="supplier-catalog-actions"><button type="button" className="btn btn-primary" disabled={operationBusy || !confirmPublication || (publicationReview.overlapping.length > 0 && !overlapChoice)} onClick={() => void publish()}>Publicar versión local</button>
          {operationBusy && publicationRef.current && <button type="button" className="btn btn-secondary"
            onClick={() => publicationRef.current?.abort()}>Cancelar publicación</button>}
          <button type="button" className="btn btn-secondary" disabled={operationBusy} onClick={() => void cancelImport()}>Descartar preparación</button></div>
      </section>}

      {jobs.filter((job) => ['interrupted', 'failed', 'cancelling'].includes(job.status)
        || (job.status === 'ready' && !prepared)).length > 0 && <section className="ui-card supplier-catalog-recovery" aria-labelledby="supplier-recovery-title">
        <h2 id="supplier-recovery-title">Preparaciones interrumpidas</h2>
        <p>Las filas de otra sesión o contexto no son consultables. Puedes retirar explícitamente una preparación que no se pudo recuperar.</p>
        {jobs.filter((job) => ['interrupted', 'failed', 'cancelling'].includes(job.status)
          || (job.status === 'ready' && !prepared)).map((job) => <div className="supplier-catalog-job" key={job.id}>
          <span>{job.status} · {job.processedRows || 0}/{job.totalRows || 0} filas</span>
          <button type="button" className="btn btn-secondary" disabled={operationBusy} onClick={() => void cleanupJob(job)}>Limpiar preparación</button>
        </div>)}
      </section>}

      <section className="ui-card supplier-catalog-history" aria-labelledby="supplier-history-title">
        <div className="supplier-catalog-section-heading"><div><h2 id="supplier-history-title">Listas por proveedor</h2><p>Historial básico de versiones locales.</p></div></div>
        <div className="supplier-catalog-history-controls">
          <label className="supplier-catalog-field">Mostrar proveedores
            <select className="form-input" value={historySupplierStatus} onChange={(event) => { setHistorySupplierStatus(event.target.value); setHistorySupplierPage(0); }} disabled={importing || Boolean(prepared)}>
              <option value="active">Activos</option><option value="archived">Archivados</option>
            </select>
          </label>
          <label className="supplier-catalog-field">Proveedor
              <select className="form-input" value={selectedSupplierId} onChange={(event) => selectSupplier(event.target.value,
                historySuppliers.find((supplier) => supplier.id === event.target.value) || selectedSupplier)} disabled={Boolean(prepared) || importing || operationBusy}>
              <option value="">Selecciona un proveedor</option>
              {selectedSupplier && !historySuppliers.some((supplier) => supplier.id === selectedSupplier.id)
                && <option value={selectedSupplier.id}>{selectedSupplier.name}{selectedSupplier.status === 'archived' ? ' · archivado' : ''} · fuera de esta página</option>}
              {historySuppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}{supplier.status === 'archived' ? ' · archivado' : ''}</option>)}
            </select>
          </label>
          <div className="supplier-catalog-pager" role="group" aria-label={`Páginas de proveedores ${historySupplierStatus === 'active' ? 'activos' : 'archivados'}`}>
            <button type="button" className="btn btn-secondary" aria-label="Proveedores de historial anteriores" disabled={historySupplierPage === 0 || supplierPageLoading || importing || Boolean(prepared)}
              onClick={() => setHistorySupplierPage((page) => Math.max(0, page - 1))}>Anterior</button>
            <span>Página de proveedores {historySupplierPage + 1}</span>
            <button type="button" className="btn btn-secondary" aria-label="Más proveedores de historial" disabled={!historySupplierHasMore || supplierPageLoading || importing || Boolean(prepared)}
              onClick={() => setHistorySupplierPage((page) => page + 1)}>Siguiente</button>
          </div>
          {supplierPageLoading ? <p role="status">Cargando proveedores…</p>
            : historySuppliers.length === 0 && <p className="supplier-catalog-empty" role="status">
              No hay proveedores {historySupplierStatus === 'active' ? 'activos' : 'archivados'} en esta página.
            </p>}
          {selectedSupplier?.status === 'active' && <button type="button" className="btn btn-ghost" disabled={importing || operationBusy} onClick={() => void archiveSelectedSupplier(selectedSupplier)}>Archivar proveedor</button>}
          {loading && <span role="status">Actualizando…</span>}
        </div>
        {listsLoading ? <p role="status">Cargando versiones del proveedor…</p> : selectedSupplier && <SupplierListHistory lists={lists} timeZone={businessTimeZone} today={today} onOpen={openList} onArchive={onArchive} supplierActive={selectedSupplier.status === 'active'} />}
        {selectedSupplier && !listsLoading && <div className="supplier-catalog-pager" role="group" aria-label="Páginas del historial de listas">
          <button type="button" className="btn btn-secondary" aria-label="Versiones anteriores" disabled={listPage === 0 || listsLoading} onClick={() => void loadSupplierListPage(selectedSupplier.id, listPage - 1, listCursors.current[listPage] || null)}>Anterior</button>
          <span>Versiones · página {listPage + 1}</span>
          <button type="button" className="btn btn-secondary" aria-label="Más versiones" disabled={!listsHasMore || listsLoading} onClick={() => void loadSupplierListPage(selectedSupplier.id, listPage + 1, listCursors.current[listPage + 1] || null)}>Siguiente</button>
        </div>}
      </section>

      {offerError && <p className="supplier-catalog-message supplier-catalog-message--error" role="alert">{offerError}</p>}
      {offerLoading && !visibleQueryList && <div className="supplier-catalog-message" role="status">Abriendo lista publicada…
        <button type="button" className="btn btn-ghost" onClick={closeOfferQuery}>Cerrar consulta</button></div>}
      {visibleQueryList && <section className="ui-card supplier-catalog-offers" aria-labelledby="supplier-offers-title">
        <div className="supplier-catalog-section-heading"><div><h2 id="supplier-offers-title">{selectedSupplier?.name} · Versión {visibleQueryList.version}</h2>
          <p>{selectedSupplier?.status === 'archived' || visibleQueryList.status === 'archived' ? 'Vista histórica · no participa en la comparación actual · ' : ''}
            {safeFilename(visibleQueryList.filename)} · {queryValidityLabel} · {visibleQueryList.validFrom || visibleQueryList.validTo
            ? `${visibleQueryList.validFrom || '—'} a ${visibleQueryList.validTo || '—'}` : 'Vigencia no confirmada'} · proveedor y versión locales.</p></div>
          <button type="button" className="btn btn-ghost" onClick={closeOfferQuery}>Cerrar</button></div>
        {offerLoading && <p role="status">Cargando página {offerPage + 1}…</p>}
        {!offerLoading && !offerRows.length && <p className="supplier-catalog-empty" role="status">Esta página no contiene ofertas publicadas.</p>}
        {offerRows.length > 0 && <div className="supplier-catalog-preview-wrap"><table className="supplier-catalog-preview-table"><thead><tr><th>Fila</th><th>Código de barras</th><th>Descripción</th><th>Presentación</th><th>Lista</th><th>Final</th><th>Promoción</th><th>Calidad</th></tr></thead>
          <tbody>{offerRows.map((offer) => <tr key={offer.id}><th scope="row">{offer.sourceRow}</th><td>{offer.barcode || '—'}{offer.barcodeState === 'unknown' && <small>Revisión de código</small>}</td><td>{offer.description || '—'}</td><td>{offer.presentation || '—'}</td><td>{moneyLabel(offer.listPrice)} {offer.currency}</td><td>{moneyLabel(offer.finalPrice)} {offer.currency}</td><td>{offer.promotion || '—'}{offer.promotion && <small>{offer.promotionValidFrom || 'Vigencia desconocida'} · {offer.promotionValidTo || '—'}</small>}</td><td>{offer.quality}{offer.issues?.length ? <small>{offer.issues.join(', ')}</small> : null}</td></tr>)}</tbody>
        </table></div>}
        <div className="supplier-catalog-pager"><button type="button" className="btn btn-secondary" aria-label="Página anterior de ofertas" disabled={offerPage === 0} onClick={() => void changeOfferPage(offerPage - 1)}>Anterior</button>
          <span>Página {offerPage + 1}</span><button type="button" className="btn btn-secondary" aria-label="Página siguiente de ofertas" disabled={!offerHasMore} onClick={() => void changeOfferPage(offerPage + 1)}>Siguiente</button></div>
      </section>}

      </details>

      <p className="supplier-catalog-device-notice">Las listas se almacenan únicamente en este dispositivo. No se sincronizan con otros equipos. Si eliminas los datos locales, tendrás que importar nuevamente tus archivos.</p>
    </main>
  );
}
