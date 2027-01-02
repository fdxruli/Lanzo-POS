import supplierImportWorkerUrl from '../../workers/supplierImport.worker.js?worker&url';
import { SUPPLIER_IMPORT_LIMITS } from './supplierImportRules';

export const SUPPLIER_WORKER_TIMEOUT_MS = 60_000;
const workerError = (code) => Object.assign(new Error(code), { code });

export const getSupplierImportWorkerUrl = () => supplierImportWorkerUrl;

export const createSupplierImportWorker = () => new Worker(
  supplierImportWorkerUrl,
  { type: 'module', name: 'lanzo-supplier-import' }
);

const readFileBuffer = (file, onProgress, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(workerError('SUPPLIER_IMPORT_CANCELLED')); return; }
  let settled = false;
  let reader = null;
  const settle = (error, value) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', abort);
    if (error) reject(error); else resolve(value);
  };
  const abort = () => {
    try { reader?.abort(); } catch { /* already settled */ }
    settle(workerError('SUPPLIER_IMPORT_CANCELLED'));
  };
  if (typeof FileReader === 'undefined') {
    if (typeof file?.arrayBuffer !== 'function') { settle(workerError('SUPPLIER_FILE_READ_FAILED')); return; }
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => file.arrayBuffer())
      .then((value) => settle(null, value), () => settle(workerError('SUPPLIER_FILE_READ_FAILED')));
    return;
  }
  reader = new FileReader();
  signal?.addEventListener('abort', abort, { once: true });
  reader.onprogress = (event) => {
    if (event.lengthComputable) onProgress?.({ phase: 'reading', loaded: event.loaded, total: event.total,
      progress: Math.round((event.loaded / Math.max(1, event.total)) * 100) });
  };
  reader.onerror = () => settle(workerError('SUPPLIER_FILE_READ_FAILED'));
  reader.onabort = () => settle(workerError('SUPPLIER_IMPORT_CANCELLED'));
  reader.onload = () => settle(null, reader.result);
  reader.readAsArrayBuffer(file);
});

export const createSupplierImportWorkerClient = ({
  workerFactory = createSupplierImportWorker,
  onProgress = null,
  timeoutMs = SUPPLIER_WORKER_TIMEOUT_MS,
  startupTimeoutMs = timeoutMs
} = {}) => {
  let worker;
  let closed = false;
  let jobId = null;
  let sequence = 0;
  let readyResolve;
  let readyReject;
  let startupTimer = null;
  let readController = null;
  let stopCode = 'SUPPLIER_WORKER_CANCELLED';
  const pending = new Map();
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  ready.catch(() => {});

  const stop = (code = 'SUPPLIER_WORKER_CANCELLED') => {
    if (closed) return;
    closed = true;
    stopCode = code;
    clearTimeout(startupTimer);
    startupTimer = null;
    readController?.abort();
    readController = null;
    worker?.removeEventListener('message', onMessage);
    worker?.removeEventListener('error', onError);
    worker?.removeEventListener('messageerror', onError);
    worker?.terminate();
    readyReject?.(workerError(code));
    for (const request of [...pending.values()]) request.finish(workerError(code));
    pending.clear();
  };

  const onError = () => stop('SUPPLIER_WORKER_FAILED');
  const onMessage = ({ data }) => {
    if (data?.type === 'READY' && !closed) {
      clearTimeout(startupTimer);
      startupTimer = null;
      readyResolve(true); readyResolve = null; readyReject = null; return;
    }
    if (!data || data.jobId !== jobId) return;
    const request = pending.get(data.requestId);
    if (!request) return;
    if (data.type === 'PROGRESS') { request.onProgress?.(data.payload); onProgress?.(data.payload); return; }
    if (!['RESULT', 'ERROR'].includes(data.type)) { stop('SUPPLIER_WORKER_INVALID_MESSAGE'); return; }
    if (data.type === 'ERROR') request.finish(workerError(data.payload?.code || 'SUPPLIER_WORKER_FAILED'));
    else request.finish(null, data.payload);
  };

  try {
    worker = workerFactory();
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onError);
    startupTimer = setTimeout(() => stop('SUPPLIER_WORKER_TIMEOUT'), startupTimeoutMs);
  } catch {
    closed = true;
    stopCode = 'SUPPLIER_WORKER_UNAVAILABLE';
    readyReject(workerError('SUPPLIER_WORKER_UNAVAILABLE'));
  }

  const send = async (type, payload = {}, transfer = [], requestOptions = {}) => {
    await ready;
    if (closed || !jobId) throw workerError('SUPPLIER_WORKER_UNAVAILABLE');
    const requestId = `${jobId}:${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop('SUPPLIER_WORKER_TIMEOUT'), timeoutMs);
      const request = {
        onProgress: requestOptions.onProgress,
        finish(error, value) {
          if (!pending.has(requestId)) return;
          pending.delete(requestId);
          clearTimeout(timer);
          if (error) reject(error); else resolve(value);
        }
      };
      pending.set(requestId, request);
      try {
        worker.postMessage({ type, requestId, jobId, ...payload }, transfer);
      } catch {
        request.finish(workerError('SUPPLIER_WORKER_MESSAGE_FAILED'));
        stop('SUPPLIER_WORKER_MESSAGE_FAILED');
      }
    });
  };

  return Object.freeze({
    async analyze(file, { signal } = {}) {
      if (!file || !Number.isFinite(file.size) || file.size < 1) throw workerError('SUPPLIER_FILE_INVALID');
      if (file.size > SUPPLIER_IMPORT_LIMITS.maxFileBytes) throw workerError('SUPPLIER_FILE_TOO_LARGE');
      const extension = String(file.name || '').split('.').pop().toLowerCase();
      if (!['xlsx', 'csv'].includes(extension)) throw workerError('SUPPLIER_FORMAT_UNSUPPORTED');
      jobId = globalThis.crypto?.randomUUID?.() || `supplier-job-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (signal?.aborted) { stop('SUPPLIER_IMPORT_CANCELLED'); throw workerError('SUPPLIER_IMPORT_CANCELLED'); }
      const controller = new AbortController();
      readController = controller;
      const cancelFromSignal = () => stop('SUPPLIER_IMPORT_CANCELLED');
      signal?.addEventListener('abort', cancelFromSignal, { once: true });
      let buffer;
      try { buffer = await readFileBuffer(file, onProgress, controller.signal); }
      catch (error) { throw workerError(closed ? stopCode : error?.code || 'SUPPLIER_FILE_READ_FAILED'); }
      finally {
        signal?.removeEventListener('abort', cancelFromSignal);
        if (readController === controller) readController = null;
      }
      if (closed || signal?.aborted) throw workerError('SUPPLIER_IMPORT_CANCELLED');
      return send('ANALYZE', { fileName: file.name, arrayBuffer: buffer }, [buffer]);
    },
    requestBatch({ offset, count = SUPPLIER_IMPORT_LIMITS.batchSize, mapping, options, headerRow, sheetName, durableProgress = false, onProgress: progress }) {
      return send('BATCH', { offset, count, mapping, options, headerRow, sheetName, durableProgress }, [], { onProgress: progress });
    },
    inspectSheet(sheetName) { return send('INSPECT_SHEET', { sheetName }); },
    inspectHeaderRow({ rowNumber, sheetName } = {}) { return send('INSPECT_HEADER', { rowNumber, sheetName }); },
    previewRows({ offset = 0, count = 25, sheetName } = {}) {
      return send('PREVIEW', { offset, count: Math.min(50, Math.max(1, count)), sheetName });
    },
    cancel() { stop('SUPPLIER_IMPORT_CANCELLED'); },
    terminate() { stop('SUPPLIER_WORKER_TERMINATED'); },
    get isClosed() { return closed; },
    get jobId() { return jobId; }
  });
};

export const prepareSupplierImportWorker = async ({ workerFactory = createSupplierImportWorker } = {}) => {
  const worker = workerFactory();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(workerError('SUPPLIER_WORKER_TIMEOUT')), SUPPLIER_WORKER_TIMEOUT_MS);
      const clean = () => clearTimeout(timer);
      worker.addEventListener('message', ({ data }) => {
        if (data?.type !== 'READY') return;
        clean();
        resolve(true);
      }, { once: false });
      worker.addEventListener('error', () => { clean(); reject(workerError('SUPPLIER_WORKER_FAILED')); }, { once: true });
    });
    return true;
  } finally { worker.terminate(); }
};
