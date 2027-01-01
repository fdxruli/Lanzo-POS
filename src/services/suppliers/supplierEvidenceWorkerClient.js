import { createSupplierImportWorker } from './supplierImportWorkerClient';

const hashWorkerError = (code) => Object.assign(new Error(code), { code });

/** Hash bounded offer evidence on the isolated supplier Worker thread. */
export const createSupplierEvidenceWorkerClient = ({
  workerFactory = createSupplierImportWorker,
  timeoutMs = 30_000
} = {}) => {
  const worker = workerFactory();
  let closed = false;
  let sequence = 0;
  let resolveReady;
  let rejectReady;
  let readyTimer;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});

  const terminate = (code = 'SUPPLIER_EVIDENCE_WORKER_TERMINATED') => {
    if (closed) return;
    closed = true;
    clearTimeout(readyTimer);
    worker.removeEventListener('message', onMessage);
    worker.removeEventListener('error', onError);
    worker.removeEventListener('messageerror', onError);
    worker.terminate();
    rejectReady?.(hashWorkerError(code));
    resolveReady = null;
    rejectReady = null;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(hashWorkerError(code));
    }
    pending.clear();
  };

  const onError = () => terminate('SUPPLIER_EVIDENCE_WORKER_FAILED');
  const onMessage = ({ data }) => {
    if (data?.type === 'READY' && !closed) {
      clearTimeout(readyTimer);
      resolveReady?.(true);
      resolveReady = null;
      rejectReady = null;
      return;
    }
    const request = pending.get(data?.requestId);
    if (!request || data?.jobId !== request.jobId) return;
    if (data.type !== 'RESULT' && data.type !== 'ERROR') {
      terminate('SUPPLIER_EVIDENCE_WORKER_INVALID_MESSAGE');
      return;
    }
    pending.delete(data.requestId);
    clearTimeout(request.timer);
    if (data.type === 'ERROR') request.reject(hashWorkerError(data.payload?.code || 'SUPPLIER_EVIDENCE_WORKER_FAILED'));
    else if (typeof data.payload?.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.payload.digest)) {
      request.reject(hashWorkerError('SUPPLIER_EVIDENCE_WORKER_INVALID_MESSAGE'));
    } else request.resolve(data.payload.digest);
  };

  worker.addEventListener('message', onMessage);
  worker.addEventListener('error', onError);
  worker.addEventListener('messageerror', onError);
  readyTimer = setTimeout(() => terminate('SUPPLIER_EVIDENCE_WORKER_TIMEOUT'), timeoutMs);

  return Object.freeze({
    async hashBatch({ jobId, records }) {
      await ready;
      if (closed || typeof jobId !== 'string' || !jobId || !Array.isArray(records)
        || records.length < 1 || records.length > 250) {
        throw hashWorkerError(closed ? 'SUPPLIER_EVIDENCE_WORKER_UNAVAILABLE' : 'SUPPLIER_EVIDENCE_BATCH_INVALID');
      }
      const requestId = `supplier-evidence:${++sequence}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => terminate('SUPPLIER_EVIDENCE_WORKER_TIMEOUT'), timeoutMs);
        pending.set(requestId, { jobId, resolve, reject, timer });
        try { worker.postMessage({ type: 'HASH_EVIDENCE_BATCH', requestId, jobId, records }); }
        catch {
          pending.delete(requestId);
          clearTimeout(timer);
          reject(hashWorkerError('SUPPLIER_EVIDENCE_WORKER_MESSAGE_FAILED'));
          terminate('SUPPLIER_EVIDENCE_WORKER_MESSAGE_FAILED');
        }
      });
    },
    terminate: () => terminate()
  });
};
