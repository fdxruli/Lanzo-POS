import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController.js';
import { supplierNameKey } from '../../../src/services/suppliers/supplierImportRules.js';

// One opaque nonce per captured authority. No actor identifiers cross the worker boundary.
let activeReader;
const workerQuery = (index) => async (handle, query, options) => {
  const context = handle.assertCurrent();
  const { actorKey, sessionId, deviceRef, generation, tenant } = context;
  const dbName = tenant.databaseName;
  const binding = JSON.stringify([
    actorKey,
    sessionId,
    deviceRef,
    generation,
    tenant.opaqueId,
    tenant.generation,
    dbName
  ]);
  if (!activeReader || activeReader.binding !== binding) {
    activeReader?.close();
    const worker = new Worker(new URL('./r18-read.worker.js', import.meta.url), { type: 'module' });
    const pending = new Map();
    const token = crypto.randomUUID();
    const close = () => {
      unsubscribe();
      worker.terminate();
      for (const item of pending.values()) item.reject(Error('STALE'));
      pending.clear();
      if (activeReader?.worker === worker) activeReader = null;
    };
    const unsubscribe = actorRuntimeController.subscribe(close);
    activeReader = { binding, token, worker, pending, close };
    worker.onerror = worker.onmessageerror = close;
    worker.onmessage = ({ data }) => {
      const item = pending.get(data.requestId);
      if (!item || token !== data.token) return;
      pending.delete(data.requestId);
      try {
        item.handle.assertCurrent();
        if (data.error) throw Error('READ');
        item.resolve(data.result);
      } catch (e) {
        item.reject(e);
        close();
      }
    };
  }
  const requestId = crypto.randomUUID();
  const term = index === 'barcode' ? query : supplierNameKey(query);
  const result = await new Promise((resolve, reject) => {
    const { worker, pending, token } = activeReader;
    pending.set(requestId, { handle, resolve, reject });
    worker.postMessage({ dbName, token, index, term, options, requestId });
  });
  handle.assertCurrent();
  if (result.trace && window.readTrace)
    window.readTrace.push({ ...result.trace, received: performance.timeOrigin + performance.now() });
  return result;
};
export const byCode = workerQuery('barcode');
export const byName = workerQuery('normalizedName');
