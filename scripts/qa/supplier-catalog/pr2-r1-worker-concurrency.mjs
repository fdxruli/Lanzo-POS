import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const outputPath = path.resolve(process.env.SUPPLIER_QA_OUTPUT
  || 'docs/reports/SUPPLIER-CATALOG-02-R1-WORKER-CONCURRENCY.json');
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-pr2-r1-worker-'));
const externalRequests = [];
const pageErrors = [];
const records = [];
const barcode = '0001234567890';
const rowCounts = process.env.SUPPLIER_PR2_R1_ROWS
  ? process.env.SUPPLIER_PR2_R1_ROWS.split(',').map(Number).filter(Number.isInteger)
  : [1_967, 10_000, 20_000];
const cpuRates = process.env.SUPPLIER_PR2_R1_CPU_RATES
  ? process.env.SUPPLIER_PR2_R1_CPU_RATES.split(',').map(Number).filter(Number.isFinite)
  : [4, 6];
const interactionRepeats = process.env.SUPPLIER_PR2_R1_INTERACTION_REPEATS
  ? Math.max(1, Math.trunc(Number(process.env.SUPPLIER_PR2_R1_INTERACTION_REPEATS)) || 1) : 5;
const summarize = (values) => {
  const sorted = [...values].filter(Number.isFinite).sort((left, right) => left - right);
  return {
    count: sorted.length,
    medianMs: Number((sorted[Math.floor(sorted.length / 2)] || 0).toFixed(2)),
    p95Ms: Number((sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] || 0).toFixed(2)),
    maxMs: Number((sorted.at(-1) || 0).toFixed(2))
  };
};
const makeCsv = (count, scenario) => {
  const lines = ['Código de barras;Descripción;Presentación;Precio lista;Promoción;Periodo promocional;Precio final'];
  for (let index = 1; index <= count; index += 1) {
    const code = String(index).padStart(13, '0');
    lines.push(`${code};Producto concurrente ${scenario} ${String(index).padStart(5, '0')};caja con 20 tabletas;18.20;N/A;N/A;17.84`);
  }
  return lines.join('\r\n');
};

let context;
try {
  context = await chromium.launchPersistentContext(profileDirectory, {
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 390, height: 844 }
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      externalRequests.push(`${url.origin}${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = context.pages()[0] || await context.newPage();
  // Hook before the application loads. Dexie captures native transaction
  // methods while opening its database, so installing this after page.goto
  // misses real transaction lifetimes.
  await page.addInitScript(() => {
    if (window.__supplierR1IdbTransactionsPatched) return;
    const originalTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const transaction = originalTransaction.apply(this, args);
      if (Array.from(transaction.objectStoreNames).includes('supplier_price_offers')) {
        const record = { mode: transaction.mode, stores: Array.from(transaction.objectStoreNames),
          startedAt: performance.now(), phase: window.__supplierR1Phase || 'idle' };
        const finish = (status) => window.__supplierR1IdbTransactions?.push({ ...record, status,
          durationMs: performance.now() - record.startedAt });
        transaction.addEventListener('complete', () => finish('complete'), { once: true });
        transaction.addEventListener('abort', () => finish('abort'), { once: true });
      }
      return transaction;
    };
    window.__supplierR1IdbTransactionsPatched = true;
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });
  await page.evaluate(() => window.__supplierR12QA.seedPr2ComparisonFixture());

  await page.evaluate(() => {
    window.__supplierR1LongTasks = [];
    window.__supplierR1FrameGaps = [];
    window.__supplierR1IdbTransactions = [];
    window.__supplierR1IdbRequests = [];
    window.__supplierR1WorkerMessages = [];
    window.__supplierR1ProfilerSamples = [];
    window.__supplierR1Observer = new PerformanceObserver((list) => {
      window.__supplierR1LongTasks.push(...list.getEntries().map((entry) => ({
        startTime: entry.startTime, duration: entry.duration, phase: window.__supplierR1Phase || 'idle'
      })));
    });
    window.__supplierR1Observer.observe({ type: 'longtask', buffered: true });
    if (!window.__supplierR1IdbRequestsPatched) {
      for (const method of ['get', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor', 'put', 'add', 'delete', 'clear']) {
        const original = IDBObjectStore.prototype[method];
        if (typeof original !== 'function') continue;
        IDBObjectStore.prototype[method] = function (...args) {
          const startedAt = performance.now();
          const storeName = this.name;
          const request = original.apply(this, args);
          if (storeName?.startsWith('supplier_') && request?.addEventListener) {
            const record = { storeName, method, phase: window.__supplierR1Phase || 'idle', startedAt };
            const finish = (status) => window.__supplierR1IdbRequests.push({ ...record, status,
              durationMs: performance.now() - startedAt });
            request.addEventListener('success', () => finish('success'), { once: true });
            request.addEventListener('error', () => finish('error'), { once: true });
          }
          return request;
        };
      }
      for (const method of ['get', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor']) {
        const original = IDBIndex.prototype[method];
        if (typeof original !== 'function') continue;
        IDBIndex.prototype[method] = function (...args) {
          const startedAt = performance.now();
          const storeName = this.objectStore?.name;
          const request = original.apply(this, args);
          if (storeName?.startsWith('supplier_') && request?.addEventListener) {
            const record = { storeName, method: `index.${method}`, phase: window.__supplierR1Phase || 'idle', startedAt };
            const finish = (status) => window.__supplierR1IdbRequests.push({ ...record, status,
              durationMs: performance.now() - startedAt });
            request.addEventListener('success', () => finish('success'), { once: true });
            request.addEventListener('error', () => finish('error'), { once: true });
          }
          return request;
        };
      }
      window.__supplierR1IdbRequestsPatched = true;
    }
    const originalPostMessage = Worker.prototype.postMessage;
    const pending = new WeakMap();
    const workerIndexes = new WeakMap();
    const workerMessageListeners = new WeakSet();
    let workerIndex = 0;
    Worker.prototype.postMessage = function (message, ...rest) {
      let index = workerIndexes.get(this);
      if (index === undefined) { index = workerIndex++; workerIndexes.set(this, index); }
      const startedAt = performance.now();
      if (message?.requestId) {
        const table = pending.get(this) || new Map();
        table.set(message.requestId, { requestType: message.type, startedAt, phase: window.__supplierR1Phase || 'idle' });
        pending.set(this, table);
        if (!workerMessageListeners.has(this)) {
          const worker = this;
          worker.addEventListener('message', (event) => {
            const response = event.data;
            const responseTable = pending.get(worker);
            const request = response?.requestId ? responseTable?.get(response.requestId) : null;
            if (!request || response.type === 'PROGRESS') return;
            responseTable.delete(response.requestId);
            const timing = {};
            for (const key of ['analysisMs', 'parseMs', 'validationMs', 'stagingMs', 'publicationMs', 'hashingMs', 'serializationMs']) {
              if (Number.isFinite(response.payload?.[key])) timing[key] = response.payload[key];
            }
            window.__supplierR1WorkerMessages.push({ workerIndex: workerIndexes.get(worker), requestType: request.requestType,
              responseType: response.type, phase: request.phase,
              roundTripMs: performance.now() - request.startedAt, timing });
          });
          workerMessageListeners.add(worker);
        }
      }
      return originalPostMessage.call(this, message, ...rest);
    };
    let previousFrame = performance.now();
    const frame = (now) => {
      const gapMs = now - previousFrame;
      if (gapMs > 100) window.__supplierR1FrameGaps.push({ gapMs, phase: window.__supplierR1Phase || 'idle' });
      previousFrame = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

  const queryUi = async (phase) => {
    const input = page.getByLabel('Código de barras o descripción');
    await input.fill('');
    await page.waitForFunction(() => !document.querySelector('.supplier-comparison, .supplier-name-results'));
    await page.evaluate((name) => {
      window.__supplierR1Phase = name;
      window.__supplierR1Interaction = { label: name, startedAt: performance.now(), active: true,
        inputStartedAt: null, submittedAt: null, resultCommitAt: null, reactActualDurationMs: null };
      const root = document.querySelector('.supplier-offer-explorer');
      const observer = new MutationObserver(() => {
        const current = window.__supplierR1Interaction;
        if (!current?.active || current.resultCommitAt !== null
          || !document.querySelector('.supplier-comparison__winner')) return;
        current.resultCommitAt = performance.now();
        observer.disconnect();
      });
      if (root) observer.observe(root, { childList: true, characterData: true, subtree: true });
      if (!window.__supplierR1SearchInputListenerInstalled) {
        document.addEventListener('input', (event) => {
          const current = window.__supplierR1Interaction;
          if (current?.active && event.target?.id === 'supplier-offer-query' && current.inputStartedAt === null) {
            current.inputStartedAt = performance.now();
          }
        }, true);
        window.__supplierR1SearchInputListenerInstalled = true;
      }
      if (!window.__supplierR1SearchSubmitListenerInstalled) {
        document.addEventListener('submit', (event) => {
          const current = window.__supplierR1Interaction;
          if (!current?.active || !event.target?.classList?.contains('supplier-offer-search')) return;
          current.submittedAt = performance.now();
        }, true);
        window.__supplierR1SearchSubmitListenerInstalled = true;
      }
    }, phase);
    await input.fill(barcode);
    await input.press('Enter');
    await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor({ timeout: 30_000 });
    const outcome = await page.evaluate(async () => {
      const current = window.__supplierR1Interaction;
      if (current.resultCommitAt === null) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (current.resultCommitAt === null) current.resultCommitAt = performance.now();
      }
      const responseStartedAt = current.submittedAt ?? current.inputStartedAt;
      return { ...current, elapsedToResultCommitMs: responseStartedAt === null ? null
        : current.resultCommitAt - responseStartedAt };
    });
    const cards = await page.locator('.supplier-offer-card').count();
    if (cards !== 3 || outcome.elapsedToResultCommitMs === null) {
      throw new Error(`PR2_R1_CONCURRENT_QUERY_INVALID:${phase}:${JSON.stringify({ cards, outcome })}`);
    }
    await page.evaluate(() => {
      if (window.__supplierR1Interaction) window.__supplierR1Interaction.active = false;
      window.__supplierR1Phase = 'idle';
    });
    return { ...outcome, offerCards: cards };
  };
  const queryUiSeries = async (phase) => {
    const samples = [];
    for (let index = 0; index < interactionRepeats; index += 1) {
      samples.push(await queryUi(`${phase}-${index + 1}`));
    }
    return samples;
  };

  for (const rowCount of rowCounts) {
    const fixture = await page.evaluate((size) => window.__supplierR12QA.seedPr2PerformanceFixture(size), rowCount);
    for (const cpuRate of cpuRates) {
      const scenario = `cpu${cpuRate}-${rowCount}`;
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      const heapBeforeBytes = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
      await page.evaluate(() => {
        window.__supplierR1LongTasks.length = 0;
        window.__supplierR1FrameGaps.length = 0;
        window.__supplierR1IdbTransactions.length = 0;
        window.__supplierR1IdbRequests.length = 0;
        window.__supplierR1WorkerMessages.length = 0;
        window.__supplierR1ProfilerSamples.length = 0;
      });

      const repositorySamples = [];
      for (let index = 0; index < 5; index += 1) {
        await page.evaluate(() => { window.__supplierR1Phase = 'repository-benchmark'; });
        repositorySamples.push(await page.evaluate(() => window.__supplierR12QA.benchmarkPr2Queries()));
      }
      await page.evaluate(() => { window.__supplierR1Phase = 'idle'; });

      const filePath = path.join(profileDirectory, `supplier-${scenario}.csv`);
      await writeFile(filePath, makeCsv(rowCount, scenario));
      const management = page.locator('#supplier-management');
      if (!await management.evaluate((element) => element.open)) {
        await management.locator('summary').click();
      }
      const supplierSelect = page.locator('#supplier-management select').first();
      await supplierSelect.selectOption('');
      await page.getByLabel('Nombre del proveedor').fill(`R1 ${scenario}`);
      const filePromise = page.locator('input[type="file"]').setInputFiles(filePath);
      const analysisQueryPromise = queryUiSeries('worker-file-analysis-concurrent-ui-query');
      await filePromise;
      await page.getByText(/CSV validado:/).waitFor({ timeout: 180_000 });
      const analysisQuery = await analysisQueryPromise;
      await page.getByLabel('Vigencia desde').fill('2026-12-21');
      await page.getByLabel('Vigencia hasta (inclusive)').fill('2027-12-31');

      await page.evaluate(() => { window.__supplierR1Phase = 'worker-staging'; });
      await page.getByRole('button', { name: 'Validar y preparar lista' }).click();
      const stagingQueryPromise = queryUiSeries('worker-staging-concurrent-ui-query');
      const reviewHeading = page.getByRole('heading', { name: 'Revisión antes de publicar' });
      await reviewHeading.or(page.getByRole('alert')).first().waitFor({ timeout: 240_000 });
      if (!await reviewHeading.isVisible()) throw new Error(`PR2_R1_WORKER_STAGING:${await page.getByRole('alert').first().innerText()}`);
      const stagingQuery = await stagingQueryPromise;
      await page.getByLabel(/Revisé el mapeo/).check();

      await page.evaluate(() => { window.__supplierR1Phase = 'worker-publication'; });
      await page.getByRole('button', { name: 'Publicar versión local' }).click();
      const publicationQueryPromise = queryUiSeries('worker-publication-concurrent-ui-query');
      const publicationStatus = page.getByRole('status').filter({ hasText: /Versión .* publicada localmente/ });
      const publicationError = page.getByRole('alert');
      const publicationOutcome = await Promise.race([
        publicationStatus.waitFor({ timeout: 240_000 }).then(() => 'published'),
        publicationError.waitFor({ timeout: 240_000 }).then(() => 'error')
      ]);
      if (publicationOutcome !== 'published') throw new Error(`PR2_R1_WORKER_PUBLICATION:${await publicationError.innerText()}`);
      const publicationQuery = await publicationQueryPromise;

      const memoryAfterBytes = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
      const measured = await page.evaluate(() => ({
        longTasks: [...window.__supplierR1LongTasks],
        frameGapsOver100Ms: [...window.__supplierR1FrameGaps],
        idbTransactions: [...window.__supplierR1IdbTransactions],
        idbRequests: [...window.__supplierR1IdbRequests],
        workerMessages: [...window.__supplierR1WorkerMessages],
        reactProfilerSamples: [...window.__supplierR1ProfilerSamples]
      }));
      const durationSeries = (key) => summarize(repositorySamples.map((item) => item[key]));
      const activeIdb = measured.idbTransactions.filter((item) => item.phase !== 'idle');
      records.push({
        scenario,
        rowCountPerPublishedSupplier: rowCount,
        seededPublishedOffers: fixture.totalOffers,
        cpuThrottleRate: cpuRate,
        heapBeforeBytes,
        heapAfterBytes: memoryAfterBytes,
        repository: {
          exactSearch: durationSeries('exactMs'),
          comparisonProcessing: durationSeries('comparisonMs'),
          descriptionFirstPage: durationSeries('nameFirstMs'),
          offerAssessment: durationSeries('assessmentMs'),
          descriptionContinuation: durationSeries('nameNextMs'),
          rawSamples: repositorySamples
        },
        concurrentUiQueries: { duringFileAnalysis: analysisQuery, duringStaging: stagingQuery, duringPublication: publicationQuery },
        indexedDbTransactionCount: measured.idbTransactions.length,
        activeIndexedDbTransactionCount: activeIdb.length,
        indexedDbTransactions: measured.idbTransactions,
        indexedDbRequestCount: measured.idbRequests.length,
        indexedDbRequests: measured.idbRequests,
        workerMessages: measured.workerMessages,
        longTaskCount: measured.longTasks.length,
        longTaskMaxMs: Number(Math.max(0, ...measured.longTasks.map((item) => item.duration)).toFixed(2)),
        longTasks: measured.longTasks,
        frameGapCountOver100Ms: measured.frameGapsOver100Ms.length,
        frameGapMaxMs: Number(Math.max(0, ...measured.frameGapsOver100Ms.map((item) => item.gapMs)).toFixed(2)),
        frameGapsOver100Ms: measured.frameGapsOver100Ms,
        reactProfilerSamples: measured.reactProfilerSamples
      });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await cdp.detach();
    }
  }

  const report = {
    browser: await page.evaluate(() => navigator.userAgent),
    methodology: 'Three published synthetic supplier lists are seeded at each size; a real CSV import Worker analyzes, stages, and atomically publishes a fourth supplier while the interface performs an exact-barcode query in each phase. Repository/IDB timings, Worker round trips, React Profiler, long tasks, frame gaps, and heap are recorded separately.',
    scenarios: records,
    externalRequests,
    pageErrors,
    physicalAndroidAvailable: false
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, summary: records.map((item) => ({
    scenario: item.scenario,
    repository: { exactSearch: item.repository.exactSearch, comparisonProcessing: item.repository.comparisonProcessing,
      descriptionContinuation: item.repository.descriptionContinuation },
    concurrentUiQueries: Object.fromEntries(Object.entries(item.concurrentUiQueries).map(([key, values]) => [key,
      summarize(values.map((value) => value.elapsedToResultCommitMs))])),
    longTaskMaxMs: item.longTaskMaxMs,
    frameGapMaxMs: item.frameGapMaxMs
  })), externalRequests, pageErrors }, null, 2)}\n`);
  if (externalRequests.length || pageErrors.length) throw new Error(`PR2_R1_WORKER_RUNTIME_FAILED:${JSON.stringify({ externalRequests, pageErrors })}`);
} finally {
  await context?.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
