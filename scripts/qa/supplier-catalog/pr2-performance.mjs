import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const outputPath = process.env.SUPPLIER_QA_OUTPUT
  || path.resolve('docs/reports/SUPPLIER-CATALOG-02-PERFORMANCE.json');
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-pr2-performance-'));
const externalRequests = [];
const pageErrors = [];
await mkdir(path.dirname(outputPath), { recursive: true });

const p95 = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] || 0;
};
const summarize = (samples, key) => ({
  medianMs: Number([...samples.map((sample) => sample[key])].sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(2)),
  p95Ms: Number(p95(samples.map((sample) => sample[key])).toFixed(2)),
  maxMs: Number(Math.max(...samples.map((sample) => sample[key])).toFixed(2))
});

const context = await chromium.launchPersistentContext(profileDirectory, {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  serviceWorkers: 'allow',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  viewport: { width: 390, height: 844 }
});

try {
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      externalRequests.push(`${url.origin}${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });

  await page.evaluate(() => {
    window.__pr2LongTasks = [];
    window.__pr2FrameGaps = [];
    window.__pr2Observer?.disconnect();
    window.__pr2Observer = new PerformanceObserver((list) => {
      window.__pr2LongTasks.push(...list.getEntries().map((entry) => ({ startTime: entry.startTime, duration: entry.duration })));
    });
    window.__pr2Observer.observe({ type: 'longtask', buffered: true });
    let previous = performance.now();
    const frame = (now) => {
      const gap = now - previous;
      if (gap > 100) window.__pr2FrameGaps.push(gap);
      previous = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

  const sizes = process.env.SUPPLIER_PR2_ROWS
    ? process.env.SUPPLIER_PR2_ROWS.split(',').map(Number).filter(Number.isInteger)
    : [1_967, 10_000, 20_000];
  const cpuRates = process.env.SUPPLIER_PR2_CPU_RATES
    ? process.env.SUPPLIER_PR2_CPU_RATES.split(',').map(Number).filter(Number.isFinite)
    : [1, 4, 6];
  const samplesPerPoint = Math.max(5, Math.min(40, Number(process.env.SUPPLIER_PR2_SAMPLES) || 25));
  const records = [];
  let duringUpdate = null;

  for (const rowCount of sizes) {
    const fixture = await page.evaluate((size) => window.__supplierR12QA.seedPr2PerformanceFixture(size), rowCount);
    const storage = await page.evaluate(async () => ({
      heapUsedBytes: performance.memory?.usedJSHeapSize ?? null,
      storage: await navigator.storage?.estimate?.() ?? null
    }));
    for (const cpuRate of cpuRates) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      const samples = [];
      for (let index = 0; index < samplesPerPoint; index += 1) {
        samples.push(await page.evaluate(() => window.__supplierR12QA.benchmarkPr2Queries()));
      }
      const exactCountOk = samples.every((sample) => sample.exactCount === 3 && sample.currentCount === 2
        && sample.bestSupplier === 'Distribuidor Centro' && sample.nameFirstCount === 30
        && sample.nameHasNextPage === true && sample.nameNextCount === 30);
      if (!exactCountOk) throw new Error(`PR2_SYNTHETIC_RESULTS_INVALID:${rowCount}:${cpuRate}`);

      const input = page.getByLabel('Código de barras o descripción');
      const uiStarted = await page.evaluate(() => performance.now());
      await input.fill(fixture.barcode);
      await page.getByRole('button', { name: 'Buscar', exact: true }).click();
      await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor({ timeout: 30_000 });
      const exactUiMs = await page.evaluate((started) => performance.now() - started, uiStarted);
      const exactCards = await page.locator('.supplier-offer-card').count();
      if (exactCards !== 3) throw new Error(`PR2_EXACT_DOM_UNBOUNDED:${rowCount}:${exactCards}`);

      const nameStarted = await page.evaluate(() => performance.now());
      await input.fill('producto semanal');
      await page.getByRole('button', { name: 'Buscar', exact: true }).click();
      await page.getByRole('heading', { name: 'Coincidencias por descripción' }).waitFor({ timeout: 30_000 });
      const nameUiMs = await page.evaluate((started) => performance.now() - started, nameStarted);
      const nameCards = await page.locator('.supplier-offer-card').count();
      if (nameCards !== 30) throw new Error(`PR2_NAME_DOM_UNBOUNDED:${rowCount}:${nameCards}`);

      const pageRecord = {
        rowCountPerSupplier: rowCount,
        totalPublishedOffers: fixture.totalOffers,
        cpuThrottleRate: cpuRate,
        samplesPerPoint,
        exactSearch: summarize(samples, 'exactMs'),
        comparison: summarize(samples, 'comparisonMs'),
        descriptionFirstPage: summarize(samples, 'nameFirstMs'),
        descriptionContinuation: summarize(samples, 'nameNextMs'),
        exactUiSearchMs: Number(exactUiMs.toFixed(2)),
        descriptionUiSearchMs: Number(nameUiMs.toFixed(2)),
        exactRenderedCards: exactCards,
        descriptionRenderedCards: nameCards,
        searchResults: {
          exactOffers: samples.at(-1).exactCount,
          currentOffers: samples.at(-1).currentCount,
          recommendedSupplier: samples.at(-1).bestSupplier,
          descriptionPageSize: samples.at(-1).nameFirstCount,
          hasNextPage: samples.at(-1).nameHasNextPage,
          nextPageSize: samples.at(-1).nameNextCount
        },
        heapAndStorage: storage
      };
      records.push(pageRecord);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await cdp.detach();
    }

    if (rowCount === Math.max(...sizes)) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
      await page.evaluate(() => { window.__pr2LongTasks = []; window.__pr2FrameGaps = []; });
      const startedAt = await page.evaluate(() => performance.now());
      const writer = page.evaluate(() => window.__supplierR12QA.writePr2StagingRows(20_000));
      const concurrentQuery = page.evaluate(() => window.__supplierR12QA.benchmarkPr2Queries());
      const uiStartedAt = await page.evaluate(() => performance.now());
      const input = page.getByLabel('Código de barras o descripción');
      const uiSearch = (async () => {
        await input.fill(fixture.barcode);
        await page.getByRole('button', { name: 'Buscar', exact: true }).click();
        await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor({ timeout: 30_000 });
        return page.evaluate((started) => performance.now() - started, uiStartedAt);
      })();
      const [update, query, uiSearchMs] = await Promise.all([writer, concurrentQuery, uiSearch]);
      const elapsedMs = await page.evaluate((started) => performance.now() - started, startedAt);
      const uiMetrics = await page.evaluate(() => ({
        longTasks: [...window.__pr2LongTasks], frameGaps: [...window.__pr2FrameGaps],
        heapUsedBytes: performance.memory?.usedJSHeapSize ?? null,
        domOfferCards: document.querySelectorAll('.supplier-offer-card').length
      }));
      duringUpdate = { update, query, uiSearchMs: Number(uiSearchMs.toFixed(2)),
        elapsedMs: Number(elapsedMs.toFixed(2)), ...uiMetrics };
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await cdp.detach();
    }
  }

  const report = {
    browser: await page.evaluate(() => navigator.userAgent),
    fixtureModel: 'Three active suppliers, one published list each; one exact matching product per provider plus unique description rows.',
    samplesPerPoint,
    records,
    duringStagingWriteAtSixTimesCpu: duringUpdate,
    longTaskMaxMs: await page.evaluate(() => Math.max(0, ...window.__pr2LongTasks.map((entry) => entry.duration))),
    frameGapMaxMs: await page.evaluate(() => Math.max(0, ...window.__pr2FrameGaps)),
    externalRequests,
    pageErrors,
    physicalAndroidAvailable: false
  };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
  if (externalRequests.length || pageErrors.length) throw new Error(`PR2_BENCHMARK_RUNTIME_FAILED:${JSON.stringify(report)}`);
} finally {
  await context.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
