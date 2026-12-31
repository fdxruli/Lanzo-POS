// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createSupplierImportWorkerClient, getSupplierImportWorkerUrl, prepareSupplierImportWorker } from '../supplierImportWorkerClient';

class FakeWorker {
  constructor({ answerRequests = true, emitReady = true } = {}) {
    this.listeners = new Map();
    this.answerRequests = answerRequests;
    this.messages = [];
    this.transfers = [];
    this.terminated = false;
    if (emitReady) queueMicrotask(() => this.dispatch({ type: 'READY' }));
  }

  addEventListener(type, listener) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((candidate) => candidate !== listener));
  }

  dispatch(data) {
    for (const listener of this.listeners.get(data.type === 'READY' ? 'message' : 'message') || []) {
      listener({ data });
    }
  }

  fail() {
    for (const listener of this.listeners.get('error') || []) listener({ message: 'worker startup failed' });
  }

  postMessage(message, transfer) {
    this.messages.push(message);
    this.transfers.push(transfer);
    if (!this.answerRequests) return;
    queueMicrotask(() => {
      this.dispatch({ type: 'RESULT', jobId: message.jobId, requestId: message.requestId,
        payload: { format: 'csv', rowCount: 2 } });
    });
  }

  terminate() { this.terminated = true; }
}

describe('supplier import worker client', () => {
  it('uses one emitted Worker URL for construction and offline verification', () => {
    expect(getSupplierImportWorkerUrl()).toMatch(/supplierImport\.worker.*\.js/);
  });

  it('transfers the file buffer and accepts only the matching job/request response', async () => {
    let worker;
    const client = createSupplierImportWorkerClient({ workerFactory: () => {
      worker = new FakeWorker();
      const dispatch = worker.dispatch.bind(worker);
      worker.dispatch = (data) => {
        if (data.type === 'RESULT') dispatch({ ...data, jobId: 'stale-job' });
        dispatch(data);
      };
      return worker;
    } });
    const result = await client.analyze({ name: 'precios.csv', size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
    expect(result).toMatchObject({ format: 'csv', rowCount: 2 });
    expect(worker.messages[0].type).toBe('ANALYZE');
    expect(worker.transfers[0][0]).toBeInstanceOf(ArrayBuffer);
    client.terminate();
    expect(worker.terminated).toBe(true);
  });

  it('cancels pending work and terminates the worker without a main-thread fallback', async () => {
    let worker;
    const client = createSupplierImportWorkerClient({ workerFactory: () => {
      worker = new FakeWorker({ answerRequests: false });
      return worker;
    } });
    const pending = client.analyze({ name: 'precios.csv', size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
    await new Promise((resolve) => setTimeout(resolve, 0));
    client.cancel();
    await expect(pending).rejects.toMatchObject({ code: 'SUPPLIER_IMPORT_CANCELLED' });
    expect(worker.terminated).toBe(true);
  });

  it('prepares the worker resource and always terminates the probe worker', async () => {
    let worker;
    await expect(prepareSupplierImportWorker({ workerFactory: () => {
      worker = new FakeWorker();
      return worker;
    } })).resolves.toBe(true);
    expect(worker.terminated).toBe(true);
  });

  it('times out a worker that never sends READY and terminates it', async () => {
    let worker;
    const client = createSupplierImportWorkerClient({ startupTimeoutMs: 15, workerFactory: () => {
      worker = new FakeWorker({ emitReady: false });
      return worker;
    } });
    const outcome = await Promise.race([
      client.analyze({ name: 'precios.csv', size: 4,
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer })
        .then(() => 'resolved', (error) => error.code),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 80))
    ]);
    expect(outcome).toBe('SUPPLIER_WORKER_TIMEOUT');
    expect(worker.terminated).toBe(true);
    client.cancel();
  });

  it('settles file reading immediately when cancellation stops the worker', async () => {
    let worker;
    const client = createSupplierImportWorkerClient({ workerFactory: () => {
      worker = new FakeWorker();
      return worker;
    } });
    const pending = client.analyze({ name: 'precios.csv', size: 4, arrayBuffer: () => new Promise(() => {}) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    client.cancel();
    const outcome = await Promise.race([
      pending.then(() => 'resolved', (error) => error.code),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 80))
    ]);
    expect(outcome).toBe('SUPPLIER_IMPORT_CANCELLED');
    expect(worker.terminated).toBe(true);
  });

  it('settles startup errors and lets a fresh worker retry without accepting a late READY', async () => {
    let first;
    const broken = createSupplierImportWorkerClient({ startupTimeoutMs: 40, workerFactory: () => {
      first = new FakeWorker({ emitReady: false });
      return first;
    } });
    const failed = broken.analyze({ name: 'precios.csv', size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.fail();
    await expect(failed).rejects.toMatchObject({ code: 'SUPPLIER_WORKER_FAILED' });
    first.dispatch({ type: 'READY' });
    expect(first.terminated).toBe(true);

    let retry;
    const recovered = createSupplierImportWorkerClient({ startupTimeoutMs: 40, workerFactory: () => {
      retry = new FakeWorker();
      return retry;
    } });
    await expect(recovered.analyze({ name: 'precios.csv', size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer })).resolves.toMatchObject({ format: 'csv' });
    recovered.terminate();
    expect(retry.terminated).toBe(true);
  });
});
