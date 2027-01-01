import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const projectRoot = process.cwd();
const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4177';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const outputPath = process.env.SUPPLIER_QA_OUTPUT
  || path.join(os.tmpdir(), 'supplier-catalog-r11-chromium.json');
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const assets = await readdir(path.join(projectRoot, 'dist', 'assets'));
const pageAsset = assets.find((name) => /^SupplierCatalogPage-[A-Za-z0-9_-]+\.js$/.test(name));
if (!pageAsset) throw new Error('SUPPLIER_PAGE_ASSET_MISSING');
const styleAsset = assets.find((name) => /^SupplierCatalogPage-[A-Za-z0-9_-]+\.css$/.test(name));
if (!styleAsset) throw new Error('SUPPLIER_STYLE_ASSET_MISSING');
const pageSource = await readFile(path.join(projectRoot, 'dist', 'assets', pageAsset), 'utf8');
const workerMatches = [...new Set([...pageSource.matchAll(/supplierImport\.worker-[A-Za-z0-9_-]+\.js/g)]
  .map((match) => match[0]))];
if (workerMatches.length !== 1) throw new Error(`SUPPLIER_WORKER_URL_AMBIGUOUS:${workerMatches.length}`);
const pageUrl = `${origin}/assets/${pageAsset}`;
const styleUrl = `${origin}/assets/${styleAsset}`;
const workerUrl = `${origin}/assets/${workerMatches[0]}`;
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-r11-'));
const externalRequests = [];
const pageErrors = [];

const makeCsv = (count) => {
  const rows = ['Código;Descripción;Precio lista;Promoción;Periodo;Precio final'];
  for (let index = 1; index <= count; index += 1) {
    rows.push(`${String(index).padStart(13, '0')};Producto sintético ${index};18.20;N/A;N/A;17.84`);
  }
  return rows.join('\r\n');
};

const allowLocalOriginOnly = (context) => context.route('**/*', (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) {
    externalRequests.push(url.origin);
    return route.abort();
  }
  return route.continue();
});

const runScenario = async (context, page, rowCount, cpuRate) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
  try {
    return await page.evaluate(async ({ workerUrl: url, rowCount: count, csv, cpuRate: rate }) => {
      const memoryBefore = performance.memory?.usedJSHeapSize ?? null;
      const longTasks = [];
      const observer = typeof PerformanceObserver === 'function'
        ? new PerformanceObserver((list) => longTasks.push(...list.getEntries().map((entry) => entry.duration))) : null;
      try { observer?.observe({ type: 'longtask', buffered: true }); } catch { /* Chromium may omit longtask support. */ }
      const encodedAt = performance.now();
      const buffer = new TextEncoder().encode(csv).buffer;
      const fileReadMs = performance.now() - encodedAt;
      const databaseName = `supplier-catalog-r11-${count}-${Date.now()}`;
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('lists', { keyPath: 'id' });
          const offers = db.createObjectStore('offers', { keyPath: 'id' });
          offers.createIndex('barcode', 'barcode');
          offers.createIndex('normalizedName', 'normalizedName');
          offers.createIndex('[listId+rowNumber]', ['listId', 'rowNumber']);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const worker = new Worker(url, { type: 'module', name: 'supplier-r11-benchmark' });
      let sequence = 0;
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SUPPLIER_WORKER_READY_TIMEOUT')), 30_000);
        const onMessage = (event) => {
          if (event.data?.type !== 'READY') return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMessage);
          resolve(true);
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', () => { clearTimeout(timer); reject(new Error('SUPPLIER_WORKER_ERROR')); }, { once: true });
      });
      const send = (type, jobId, payload = {}, transfer = []) => new Promise((resolve, reject) => {
        const requestId = `supplier-r11:${++sequence}`;
        const timer = setTimeout(() => reject(new Error('SUPPLIER_WORKER_REQUEST_TIMEOUT')), 60_000);
        const onMessage = (event) => {
          if (event.data?.requestId !== requestId || event.data?.jobId !== jobId) return;
          if (event.data.type === 'PROGRESS') return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMessage);
          if (event.data.type === 'ERROR') reject(new Error(event.data.payload?.code || 'SUPPLIER_WORKER_FAILED'));
          else if (event.data.type === 'RESULT') resolve(event.data.payload);
        };
        worker.addEventListener('message', onMessage);
        worker.postMessage({ type, requestId, jobId, ...payload }, transfer);
      });
      await ready;
      const jobId = `supplier-r11-${count}`;
      const analysisStarted = performance.now();
      const analysis = await send('ANALYZE', jobId, { fileName: `supplier-${count}.csv`, arrayBuffer: buffer }, [buffer]);
      const analysisMs = performance.now() - analysisStarted;
      let offset = 0;
      let batchNumber = 0;
      let normalizationMs = 0;
      let stagingWriteMs = 0;
      let lastSummary = null;
      let firstOffer = null;
      const listId = `synthetic-published-${count}`;
      await new Promise((resolve, reject) => {
        const tx = database.transaction('lists', 'readwrite');
        tx.objectStore('lists').put({ id: listId, status: 'published' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      while (offset < analysis.rowCount) {
        const normalizedAt = performance.now();
        const batch = await send('BATCH', jobId, { offset, count: 200, headerRow: analysis.guessedHeaderRow,
          sheetName: 'CSV', mapping: { barcode: 0, description: 1, listPrice: 2,
            promotion: 3, promotionPeriod: 4, finalPrice: 5 }, options: { currency: 'MXN' } });
        normalizationMs += performance.now() - normalizedAt;
        if (!firstOffer && batch.rows.length) firstOffer = batch.rows[0];
        const stagingAt = performance.now();
        await new Promise((resolve, reject) => {
          const tx = database.transaction('offers', 'readwrite');
          const store = tx.objectStore('offers');
          for (const offer of batch.rows) {
            store.put({ ...offer, id: `${listId}:${offer.rowNumber}`, listId });
          }
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('SUPPLIER_BENCHMARK_WRITE_ABORTED'));
        });
        stagingWriteMs += performance.now() - stagingAt;
        offset = batch.nextOffset;
        batchNumber += 1;
        lastSummary = batch.summary;
      }
      const timeQueries = async (kind, countToMeasure = 35) => {
        const durations = [];
        for (let index = 0; index < countToMeasure; index += 1) {
          const started = performance.now();
          await new Promise((resolve, reject) => {
            const tx = database.transaction(['offers', 'lists'], 'readonly');
            const store = tx.objectStore('offers');
            const request = kind === 'barcode'
              ? store.index('barcode').get(String(count).padStart(13, '0'))
              : store.index('normalizedName').getAll(IDBKeyRange.bound(firstOffer.normalizedName,
                `${firstOffer.normalizedName}\uffff`), 50);
            request.onsuccess = () => {
              const rows = kind === 'barcode' ? [request.result].filter(Boolean) : request.result;
              const listRequest = tx.objectStore('lists').get(listId);
              listRequest.onsuccess = () => resolve(rows.length && listRequest.result?.status === 'published');
              listRequest.onerror = () => reject(listRequest.error);
            };
            request.onerror = () => reject(request.error);
          });
          durations.push(performance.now() - started);
        }
        durations.sort((left, right) => left - right);
        return durations[Math.ceil(durations.length * 0.95) - 1];
      };
      const firstQueryStarted = performance.now();
      await new Promise((resolve, reject) => {
        const tx = database.transaction('offers', 'readonly');
        const request = tx.objectStore('offers').index('barcode').get('0000000000001');
        request.onsuccess = resolve;
        request.onerror = () => reject(request.error);
      });
      const firstQueryMs = performance.now() - firstQueryStarted;
      const publicationAuditStarted = performance.now();
      const auditedRows = await new Promise((resolve, reject) => {
        const tx = database.transaction('offers', 'readonly');
        const request = tx.objectStore('offers').index('[listId+rowNumber]')
          .openCursor(IDBKeyRange.bound([listId, 0], [listId, Number.MAX_SAFE_INTEGER]));
        let total = 0;
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(total); return; }
          total += 1;
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
        tx.onerror = () => reject(tx.error);
      });
      const publicationAuditMs = performance.now() - publicationAuditStarted;
      const p95BarcodeMs = await timeQueries('barcode');
      const p95NameMs = await timeQueries('name');
      observer?.disconnect();
      const memoryAfter = performance.memory?.usedJSHeapSize ?? null;
      worker.terminate();
      database.close();
      return { rowCount: count, physicalRows: analysis.rowCount, databaseName, listId,
        fileBytes: new Blob([csv]).size,
        fileReadMs, analysisMs, normalizationMs, stagingWriteMs, publicationAuditMs, firstQueryMs,
        p95BarcodeMs, p95NameMs, validRows: lastSummary?.valid ?? 0, incompleteRows: lastSummary?.incomplete ?? 0,
        invalidRows: lastSummary?.invalid ?? 0, auditedRows, batchNumber,
        heapDeltaBytes: memoryBefore !== null && memoryAfter !== null ? memoryAfter - memoryBefore : null,
        longTaskMaxMs: longTasks.length ? Math.max(...longTasks) : 0, cpuRate: rate };
    }, { workerUrl, rowCount, csv: makeCsv(rowCount), cpuRate });
  } finally {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
    await cdp.detach();
  }
};

let context;
try {
  context = await chromium.launchPersistentContext(profileDirectory, { headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow', args: ['--no-sandbox', '--disable-dev-shm-usage'], viewport: { width: 1280, height: 900 } });
  await allowLocalOriginOnly(context);
  const page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(750);
  let serviceWorker = await page.evaluate(async () => {
    try {
      const registration = await navigator.serviceWorker.ready;
      return { active: registration.active?.state || null, controller: Boolean(navigator.serviceWorker.controller) };
    } catch (error) { return { error: String(error) }; }
  });
  if (!serviceWorker.controller) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15_000 });
  }
  serviceWorker = await page.evaluate(async () => {
    try {
      const registration = await navigator.serviceWorker.ready;
      return { active: registration.active?.state || null, controller: Boolean(navigator.serviceWorker.controller) };
    } catch (error) { return { error: String(error) }; }
  });
  const loadedModule = await page.evaluate(async ({ pageUrl: url, styleUrl: cssUrl }) => {
    const module = await import(url);
    await new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = cssUrl;
      link.onload = resolve;
      link.onerror = () => reject(new Error('SUPPLIER_STYLE_LOAD_FAILED'));
      document.head.append(link);
    });
    return { url: module.SUPPLIER_CATALOG_MODULE_URL, componentLoaded: typeof module.default === 'function' };
  }, { pageUrl, styleUrl });
  const moduleResources = await page.evaluate(() => performance.getEntriesByType('resource')
    .map((entry) => entry.name).filter((name) => /SupplierCatalogPage-.*\.(?:js|css)$/.test(new URL(name).pathname)));
  const scenarios = [];
  for (const cpuRate of [4, 6]) {
    for (const rowCount of [1_967, 10_000, 20_000]) {
      scenarios.push(await runScenario(context, page, rowCount, cpuRate));
    }
  }
  const onlineCache = await page.evaluate(async ({ pageUrl: requiredPage, styleUrl: requiredStyle, workerUrl: requiredWorker, resources }) => {
    const cache = await caches.open('lanzo-admin-static-v1');
    const urls = [...new Set([requiredPage, requiredStyle, ...resources, requiredWorker])];
    const results = [];
    for (const url of urls) results.push({ path: new URL(url).pathname,
      cached: Boolean(await cache.match(url, { ignoreVary: true })) });
    return { results, ready: results.length > 0 && results.every((item) => item.cached) };
  }, { pageUrl, styleUrl, workerUrl, resources: moduleResources });
  if (!onlineCache.ready) throw new Error(`SUPPLIER_OPTIONAL_CACHE_INCOMPLETE:${JSON.stringify(onlineCache)}`);
  await context.close();

  context = await chromium.launchPersistentContext(profileDirectory, { headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow', args: ['--no-sandbox', '--disable-dev-shm-usage'], viewport: { width: 390, height: 844 } });
  await allowLocalOriginOnly(context);
  await context.setOffline(true);
  const offlinePage = context.pages()[0] || await context.newPage();
  offlinePage.on('pageerror', (error) => pageErrors.push(String(error)));
  await offlinePage.goto(origin, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  const offlineImport = await offlinePage.evaluate(async ({ pageUrl: url, styleUrl: cssUrl,
    databaseName, listId }) => {
    const module = await import(url);
    await new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = cssUrl;
      link.onload = resolve;
      link.onerror = () => reject(new Error('OFFLINE_SUPPLIER_STYLE_FAILED'));
      document.head.append(link);
    });
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const durableList = await new Promise((resolve, reject) => {
      const tx = database.transaction(['lists', 'offers'], 'readonly');
      const listRequest = tx.objectStore('lists').get(listId);
      const offerRequest = tx.objectStore('offers').index('barcode').get('0000000000001');
      tx.oncomplete = () => resolve({ list: listRequest.result, offer: offerRequest.result });
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('OFFLINE_DURABLE_QUERY_ABORTED'));
    });
    database.close();
    return { moduleUrl: module.SUPPLIER_CATALOG_MODULE_URL, componentLoaded: typeof module.default === 'function',
      durableListQuery: { listPublished: durableList.list?.status === 'published',
        offerBarcode: durableList.offer?.barcode || null, finalPrice: durableList.offer?.finalPrice?.amount || null } };
  }, { pageUrl, styleUrl, databaseName: scenarios[0].databaseName, listId: scenarios[0].listId });
  const offlineWorker = await offlinePage.evaluate(async (url) => {
    const worker = new Worker(url, { type: 'module' });
    let requestSequence = 0;
    const send = (type, jobId, payload, transfer = []) => new Promise((resolve, reject) => {
      const requestId = `supplier-r11-offline:${++requestSequence}`;
      const timer = setTimeout(() => reject(new Error('OFFLINE_WORKER_REQUEST_TIMEOUT')), 20_000);
      const onMessage = (event) => {
        const data = event.data;
        if (data?.jobId !== jobId || data.requestId !== requestId || data.type === 'PROGRESS') return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'ERROR') reject(new Error(data.payload?.code || 'OFFLINE_WORKER_FAILED'));
        else if (data.type === 'RESULT') resolve(data.payload);
      };
      worker.addEventListener('message', onMessage);
      worker.postMessage({ type, requestId, jobId, ...payload }, transfer);
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('OFFLINE_WORKER_READY_TIMEOUT')), 20_000);
        const onMessage = (event) => {
          if (event.data?.type !== 'READY') return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMessage);
          resolve(true);
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', () => { clearTimeout(timer); reject(new Error('OFFLINE_WORKER_FAILED')); }, { once: true });
      });
      const csv = 'Código;Descripción;Precio lista;Promoción;Periodo;Precio final\n'
        + '7509546039152;CREMA DENT COLGATE MFP 22 ML;18.20;N/A;N/A;17.84';
      const buffer = new TextEncoder().encode(csv).buffer;
      const jobId = 'supplier-r11-offline-farmalive';
      const analysis = await send('ANALYZE', jobId, { fileName: 'farmalive-synthetic.csv', arrayBuffer: buffer }, [buffer]);
      const batch = await send('BATCH', jobId, { offset: 0, count: 100, headerRow: analysis.guessedHeaderRow,
        sheetName: 'CSV', mapping: { barcode: 0, description: 1, listPrice: 2, promotion: 3,
          promotionPeriod: 4, finalPrice: 5 }, options: { currency: 'MXN' } });
      const offer = batch.rows[0];
      if (batch.summary.valid !== 1 || offer?.quality !== 'valid' || offer?.barcode !== '7509546039152'
        || offer?.finalPrice?.amount !== '17.84' || offer?.promotionValidityState !== 'not_applicable') {
        throw new Error('OFFLINE_FARMALIVE_CLASSIFICATION_FAILED');
      }
      return { ready: true, format: analysis.format, validRows: batch.summary.valid,
        barcode: offer?.barcode || null, finalPrice: offer?.finalPrice?.amount || null,
        promotionValidityState: offer?.promotionValidityState || null };
    } finally { worker.terminate(); }
  }, workerUrl);
  const report = { browser: await offlinePage.evaluate(() => navigator.userAgent), serviceWorker,
    loadedModule, onlineCache, offlineImport, offlineWorker, scenarios, externalRequests: [...new Set(externalRequests)], pageErrors };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
} finally {
  await context?.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
