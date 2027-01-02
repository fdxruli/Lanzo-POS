import { stat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const diagnostic = process.env.SUPPLIER_MODE !== 'light';
const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const outputPath = process.env.SUPPLIER_QA_OUTPUT
  || path.resolve('docs/reports/SUPPLIER-CATALOG-01-R12-REACT.json');
const screenshotDirectory = process.env.SUPPLIER_QA_SCREENSHOT_DIR
  || path.resolve('docs/reports/SUPPLIER-CATALOG-01-R12-SCREENSHOTS');
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-r12-react-'));
const externalRequests = [];
const pageErrors = [];
const screenshots = [];
const scenarios = [];
await mkdir(screenshotDirectory, { recursive: true });

const makeCsv = (count, scenario) => {
  const rows = ['Código de barras;Descripción;Presentación;Precio lista;Promoción;Periodo promocional;Precio final'];
  for (let index = 1; index <= count; index += 1) {
    const barcode = String(index).padStart(13, '0');
    rows.push(`${barcode};Producto R12 ${String(index).padStart(5, '0')} escenario ${scenario};pieza;18.20;N/A;N/A;17.84`);
  }
  return rows.join('\r\n');
};

const p95 = (samples) => {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] || 0;
};

let context;
const scenarioLimit = Math.min(6, Math.max(1, Number(process.env.SUPPLIER_QA_SCENARIO_LIMIT) || 6));
const requestedRows = process.env.SUPPLIER_QA_ROWS
  ? process.env.SUPPLIER_QA_ROWS.split(',').map((value) => Number(value.trim())).filter(Number.isInteger)
  : [1_967, 10_000, 20_000];
const requestedCpuRates = process.env.SUPPLIER_QA_CPU_RATES
  ? process.env.SUPPLIER_QA_CPU_RATES.split(',').map((value) => Number(value.trim())).filter(Number.isFinite)
  : [4, 6];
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
      externalRequests.push(url.origin);
      return route.abort();
    }
    return route.continue();
  });
  const page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });

  const authority = await page.evaluate(() => window.__supplierR12QA.authority());
  if (authority.status !== 'granted' || authority.actorType !== 'admin' || !authority.tenant?.databaseName) {
    throw new Error('R12_SYNTHETIC_ADMIN_RUNTIME_NOT_GRANTED');
  }

  await page.evaluate(() => window.__supplierR12QA.setFree());
  await page.getByRole('heading', { name: 'Acceso a Proveedores bloqueado' }).waitFor();
  const freeDenied = true;
  await page.evaluate(() => window.__supplierR12QA.grantAdmin());
  await page.waitForTimeout(100);
  const restored = await page.evaluate(() => ({ access: window.__supplierR12QA.access(), authority: window.__supplierR12QA.authority(), state: window.__supplierR12QA.storeState() }));
  if (!restored.access?.allowed) throw new Error(`R12_ADMIN_RESTORE_DENIED:${JSON.stringify(restored)}`);
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor();
  const management = page.locator('#supplier-management');
  if (!await management.evaluate((element) => element.open)) await management.locator('summary').click();

  const viewportChecks = [];
  for (const width of [320, 360, 390, 1024, 1280]) {
    for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.evaluate((selectedTheme) => document.documentElement.setAttribute('data-theme', selectedTheme), theme);
      await page.waitForTimeout(50);
      const check = await page.evaluate(() => ({
        width: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        focusOutlineWidth: getComputedStyle(document.activeElement).outlineWidth
      }));
      viewportChecks.push({ ...check, theme, noPageOverflow: check.documentWidth <= width + 1 && check.bodyWidth <= width + 1 });
      if ([320, 360, 390, 1024, 1280].includes(width)) {
        const fileName = `supplier-catalog-r12-${width}-${theme}.png`;
        const destination = path.join(screenshotDirectory, fileName);
        await page.screenshot({ path: destination, fullPage: true });
        screenshots.push(destination);
      }
    }
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.keyboard.press('Tab');
  const keyboardFocus = await page.evaluate(() => ({
    tag: document.activeElement?.tagName || null,
    label: document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim().slice(0, 80) || null,
    outlineWidth: getComputedStyle(document.activeElement).outlineWidth,
    outlineStyle: getComputedStyle(document.activeElement).outlineStyle
  }));
  const observerReady = await page.evaluate(() => {
    window.__r12LongTasks = [];
    window.__r12Phase = 'layout';
    window.__r12PhaseMarkers = [];
    window.__r12FrameGaps = [];
    try {
      window.__r12Observer?.disconnect();
      window.__r12Observer = new PerformanceObserver((list) => {
        window.__r12LongTasks.push(...list.getEntries().map((entry) => ({
          duration: entry.duration,
          startTime: entry.startTime,
          phase: window.__r12Phase,
          attribution: (entry.attribution || []).map((item) => ({
            name: item.name, containerName: item.containerName, containerType: item.containerType,
            containerSrc: item.containerSrc
          }))
        })));
      });
      window.__r12Observer.observe({ type: 'longtask', buffered: true });
      let previous = performance.now();
      const frame = (now) => {
        const gap = now - previous;
        if (gap > 100) window.__r12FrameGaps.push(gap);
        previous = now;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      return true;
    } catch { return false; }
  });

  if (diagnostic) await page.evaluate(() => {
    const add = (key, duration) => {
      const times = window.supplierTimes;
      if (times) times[key] = (times[key] || 0) + duration;
    };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      const start = performance.now();
      const done = ({ data }) => {
        if (data.requestId !== message.requestId || data.type === 'PROGRESS') return;
        this.removeEventListener('message', done);
        add(message.type, performance.now() - start);
        if (message.type === 'HASH_EVIDENCE_BATCH' && data.payload?.hashingMs !== undefined) {
          add('workerSerialization', data.payload.serializationMs);
          add('workerHash', data.payload.hashingMs);
        }
      };
      this.addEventListener('message', done);
      post.call(this, message, ...args);
      add('postMessage', performance.now() - start);
    };
    const read = FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer = function (...args) {
      const start = performance.now();
      this.addEventListener('loadend', () => add('fileRead', performance.now() - start), { once: true });
      return read.apply(this, args);
    };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (key === -Infinity && window.supplierCounters) window.supplierCounters.waitForReads++;
      return get.call(this, key);
    };
    const seen = new WeakSet();
    for (const method of ['add', 'getAll']) {
      const run = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) {
        if (this.name === 'supplier_price_offers' && !seen.has(this.transaction)) {
          const start = performance.now();
          seen.add(this.transaction);
          if (method === 'add' && window.supplierCounters) window.supplierCounters.insertTransactions++;
          this.transaction.addEventListener('complete', () => add(method + 'Transaction', performance.now() - start));
        }
        const started = performance.now();
        const result = run.apply(this, args);
        if (this.name === 'supplier_price_offers') add(method + 'Dispatch', performance.now() - started);
        return result;
      };
    }
    const readIndex = IDBIndex.prototype.getAll;
    IDBIndex.prototype.getAll = function (...args) {
      const started = performance.now();
      const request = readIndex.apply(this, args);
      if (this.objectStore.name === 'supplier_price_offers') {
        request.addEventListener('success', () => {
          const delivered = performance.now();
          add('indexReadWall', delivered - started);
          // Force the first access here, before Dexie consumes the cached result.
          void request.result;
          add('indexResultAccess', performance.now() - delivered);
        });
      }
      return request;
    };
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (tx.objectStoreNames.contains('supplier_price_offers')) {
        const start = performance.now();
        tx.addEventListener('complete', () => add(tx.mode + tx.objectStoreNames.length + window.__r12Phase, performance.now() - start));
      }
      return tx;
    };
    new PerformanceObserver(list => {
      for (const frame of list.getEntries()) {
        if (frame.duration >= 100 && window.supplierFrames) {
          window.supplierFrames.push({
            at: frame.startTime, ms: frame.duration, phase: window.__r12Phase,
            renderMs: frame.renderStart ? frame.startTime + frame.duration - frame.renderStart : 0,
            scripts: frame.scripts.map(s => ({
              at: s.startTime, ms: s.duration, invoker: s.invoker, source: s.sourceURL.split('/').pop(),
              fn: s.sourceFunctionName, position: s.sourceCharPosition
            })).sort((a,b) => b.ms - a.ms).slice(0, 4)
          });
        }
        if (frame.renderStart) add('slowFrameRender', frame.startTime + frame.duration - frame.renderStart);
        for (const script of frame.scripts) add(script.sourceURL.split('/').pop() || script.invoker, script.duration);
      }
    }).observe({ type: 'long-animation-frame' });
  });
  let scenarioIndex = 0;
  for (const cpuRate of requestedCpuRates) {
    for (const rowCount of requestedRows) {
      scenarioIndex += 1;
      if (scenarioIndex > scenarioLimit) break;
      const scenarioName = `r${scenarioIndex}-cpu${cpuRate}-${rowCount}`;
      process.stdout.write(`R12 React acceptance: ${scenarioName} start\n`);
      const csv = makeCsv(rowCount, scenarioName);
      const format = process.env.SUPPLIER_XLSX ? 'xlsx' : 'csv';
      const filePath = path.join(profileDirectory, scenarioName + '.' + format);
      if (format === 'xlsx') {
        const XLSX = await import('xlsx');
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(csv.split('\r\n').map(line => line.split(';'))), 'Lista');
        await writeFile(filePath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true }));
      } else await writeFile(filePath, csv);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      try {
        if (!await page.evaluate(() => window.__supplierR12QA.access()?.allowed)) {
          throw new Error(`R12_AUTHORITY_LOST_BEFORE_IMPORT:${JSON.stringify(await page.evaluate(() => ({ access: window.__supplierR12QA.access(), body: document.body.innerText.slice(0, 400) })))}`);
        }
        const idle = await page.evaluate(async () => {
          window.__r12Phase = 'idle';
          window.__r12LongTasks.length = window.__r12FrameGaps.length = 0;
          window.supplierFrames = [];
          const start = performance.now();
          await new Promise(resolve => setTimeout(resolve, 5000));
          return { duration: performance.now() - start, tasks: window.__r12LongTasks.splice(0),
            gaps: window.__r12FrameGaps.splice(0), frames: window.supplierFrames.splice(0) };
        });
        const supplierSelect = page.locator('#supplier-management select').first();
        await supplierSelect.selectOption('');
        await page.getByLabel('Nombre del proveedor').fill(`Proveedor ${scenarioName}`);
        await page.evaluate((phase) => { window.__r12Phase = phase; window.__r12PhaseMarkers.push({ phase, at: performance.now() }); }, 'analysis');
        await page.evaluate(() => {
          window.__r12PhaseMarkers = window.__r12PhaseMarkers.slice(-1);
          window.supplierFrames = [];
          window.supplierCounters = { insertTransactions: 0, waitForReads: 0 };
          window.supplierTimes = {};
          window.__r12LongTasks.length = window.__r12FrameGaps.length = 0;
        });
        const analysisStartedAt = Date.now();
        await page.locator('input[type="file"]').setInputFiles(filePath);
        await page.getByText(/(CSV|XLSX) validado:/).waitFor({ timeout: 60_000 });
        const analysisMs = Date.now() - analysisStartedAt;
        process.stdout.write(`R12 React acceptance: ${scenarioName} analyzed in ${analysisMs} ms\n`);
        await page.getByLabel('Vigencia desde').fill('2026-12-21');
        await page.getByLabel('Vigencia hasta (inclusive)').fill('2027-12-31');
        await page.evaluate((phase) => { window.__r12Phase = phase; window.__r12PhaseMarkers.push({ phase, at: performance.now() }); }, 'staging-review');
        if (diagnostic) await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
        const taskTime = async () => (await cdp.send('Performance.getMetrics')).metrics
          .find(metric => metric.name === 'TaskDuration').value * 1000;
        const beforePreparation = diagnostic ? await taskTime() : null;
        const prepareStartedAt = Date.now();
        await page.getByRole('button', { name: 'Validar y preparar lista' }).click();
        const reviewHeading = page.getByRole('heading', { name: 'Revisión antes de publicar' });
        await reviewHeading.or(page.getByRole('alert')).first().waitFor({ timeout: 180_000 });
        if (!await reviewHeading.isVisible()) throw new Error(await page.getByRole('alert').first().innerText());
        const reviewAndStagingMs = Date.now() - prepareStartedAt;
        const preparationThreadMs = diagnostic ? await taskTime() - beforePreparation : null;
        process.stdout.write(`R12 React acceptance: ${scenarioName} staged and reviewed in ${reviewAndStagingMs} ms\n`);
        const validCount = Number(await page.locator('.supplier-catalog-counts dd').nth(0).innerText());
        if (validCount !== rowCount) throw new Error(`R12_VALID_COUNT_MISMATCH:${rowCount}:${validCount}`);
        await page.evaluate((phase) => { window.__r12Phase = phase; window.__r12PhaseMarkers.push({ phase, at: performance.now() }); }, 'publication');
        if (diagnostic && process.env.SUPPLIER_PROFILE) await cdp.send('Profiler.enable');
        if (diagnostic && process.env.SUPPLIER_PROFILE) await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
        if (diagnostic && process.env.SUPPLIER_PROFILE) await cdp.send('Profiler.start');
        const publishStartedAt = Date.now();
        await page.getByLabel(/Revisé el mapeo/).check();
        await page.getByRole('button', { name: 'Publicar versión local' }).click();
        const publicationStatus = page.getByRole('status').filter({ hasText: /Versión .* publicada localmente/ });
        const publicationError = page.getByRole('alert');
        const publicationOutcome = await Promise.race([
          publicationStatus.waitFor({ timeout: 180_000 }).then(() => 'published'),
          publicationError.waitFor({ timeout: 180_000 }).then(() => 'error')
        ]);
        if (publicationOutcome !== 'published') {
          const debug = await page.evaluate(() => window.__supplierR12QA.debugJobs()).catch((error) => ({ debugError: String(error) }));
          throw new Error(`R12_PUBLICATION_REJECTED:${await publicationError.innerText()}:${JSON.stringify(debug)}`);
        }
        const publishMs = Date.now() - publishStartedAt;
        const publicationProfile = diagnostic && process.env.SUPPLIER_PROFILE ? await cdp.send('Profiler.stop') : { profile: { nodes: [], samples: [] } };
        const sampledMicros = new Map();
        for (let index = 0; index < (publicationProfile.profile.samples || []).length; index += 1) {
          const nodeId = publicationProfile.profile.samples[index];
          sampledMicros.set(nodeId, (sampledMicros.get(nodeId) || 0) + (publicationProfile.profile.timeDeltas?.[index] || 500));
        }
        const profileNodes = new Map(publicationProfile.profile.nodes.map((node) => [node.id, node]));
        const topProfile = [...sampledMicros.entries()].map(([nodeId, timeMicros]) => {
          const node = profileNodes.get(nodeId);
          return { function: node?.callFrame?.functionName || '(anonymous)', url: node?.callFrame?.url || '',
            line: node?.callFrame?.lineNumber ?? null, timeMs: timeMicros / 1000 };
        }).sort((left, right) => right.timeMs - left.timeMs).slice(0, 20);
        process.stdout.write(`R12 React acceptance: ${scenarioName} published in ${publishMs} ms\n`);
        await page.evaluate(() => window.__supplierR12QA.seedSearch());
        await page.evaluate((phase) => { window.__r12Phase = phase; window.__r12PhaseMarkers.push({ phase, at: performance.now() }); }, 'hot-query');
        const exactSamples = [];
        const nameSamples = [];
        const samples = { imported: [], exact: [], miss: [], paged: [] };
        for (let repeat = 0; repeat < 20; repeat++) {
          const barcode = String(rowCount - repeat).padStart(13, '0');
          const imported = await page.evaluate(({ barcode, name }) => window.__supplierR12QA.query(barcode, name), {
            barcode, name: `Producto R12 ${barcode.slice(-5)} escenario ${scenarioName}`
          });
          if (imported.exactCount !== 1 || imported.nameCount !== 1) throw Error('R16_IMPORT_MISS');
          samples.imported.push(imported);
          for (const kind of ['exact', 'miss', 'paged']) {
            samples[kind].push(await page.evaluate(([n, k]) => window.__supplierR12QA.multiQuery(n, k), [repeat, kind]));
          }
        }
        const searchP95 = {};
        for (const [kind, batch] of Object.entries(samples)) {
          const code = batch.map(s => s.barcodeMs);
          const name = batch.map(s => s.nameMs);
          exactSamples.push(...code);
          nameSamples.push(...name);
          searchP95[kind] = { barcode: p95(code), normalizedName: p95(name) };
        }
        const pageP95 = Object.fromEntries(Object.keys(samples.paged[0]).map(key =>
          [key, p95(samples.paged.map(row => row[key]))]));
        const { longTasks, phaseMarkers } = await page.evaluate(() => ({
          longTasks: window.__r12LongTasks.splice(0), phaseMarkers: [...window.__r12PhaseMarkers]
        }));
        const frameGaps = await page.evaluate(() => window.__r12FrameGaps.splice(0));
        scenarios.push({
          cpuRate,
          rowCount,
          mode: diagnostic ? 'diagnostic' : 'light',
          idle,
          frames: diagnostic ? await page.evaluate(() => window.supplierFrames.splice(0)) : undefined,
          preparationThreadMs,
          counters: diagnostic ? await page.evaluate(() => window.supplierCounters) : null,
          timingsMs: await page.evaluate(() => window.supplierTimes),
          heapAfterBytes: await page.evaluate(() => performance.memory.usedJSHeapSize),
          format, fileBytes: (await stat(filePath)).size,
          analysisMs,
          stagingAndReviewMs: reviewAndStagingMs,
          publicationMs: publishMs,
          publicationProfileTop: topProfile,
          searchP95, pageP95, samples,
          hotQueryP95Ms: { barcode: p95(exactSamples), normalizedName: p95(nameSamples) },
          longTaskCount: longTasks.length,
          longTaskMaxMs: longTasks.length ? Math.max(...longTasks.map((entry) => entry.duration)) : 0,
          longTasks: longTasks.slice().sort((left, right) => right.duration - left.duration).slice(0, 20),
          phaseMarkers,
          frameGapCountOver100Ms: frameGaps.length,
          frameGapMaxMs: frameGaps.length ? Math.max(...frameGaps) : 0
        });
        await writeFile(outputPath, JSON.stringify({ scenarios }, null, 2));
      } finally {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
        await cdp.detach();
      }
    }
    if (scenarioIndex >= scenarioLimit) break;
  }

  await page.locator('#supplier-management select').first().selectOption('');
  await page.getByLabel('Nombre del proveedor').fill('Cancelar');
  const cancelFile = path.join(profileDirectory, 'cancel.csv');
  await writeFile(cancelFile, makeCsv(1967, 'cancel'));
  await page.locator('input[type="file"]').setInputFiles(cancelFile);
  await page.getByText(/CSV validado:/).waitFor();
  await page.getByLabel('Vigencia desde').fill('2026-12-21');
  await page.getByLabel('Vigencia hasta (inclusive)').fill('2027-12-31');
  await page.getByRole('button', { name: 'Validar y preparar lista' }).click();
  await page.getByText(/filas guardadas en preparación local/).waitFor();
  const cancelStart = Date.now();
  await page.getByRole('button', { name: 'Cancelar importación' }).click();
  await page.getByRole('button', { name: 'Cancelar importación' }).waitFor({ state: 'hidden' });
  const cancelMs = Date.now() - cancelStart;
  await page.evaluate(() => window.__supplierR12QA.grantStaff());
  await page.getByRole('heading', { name: 'Acceso a Proveedores bloqueado' }).waitFor();
  const staffDenied = true;

  const report = {
    browser: await page.evaluate(() => navigator.userAgent),
    authority: { actorType: authority.actorType, actorKey: authority.actorKey, tenantDatabaseName: authority.tenant.databaseName },
    negativeAuthorization: { freeDenied, staffDenied },
    viewportChecks,
    keyboardFocus,
    observerReady, cancelMs,
    scenarios,
    screenshots,
    externalRequests: [...new Set(externalRequests)],
    pageErrors
  };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
} finally {
  await context?.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
