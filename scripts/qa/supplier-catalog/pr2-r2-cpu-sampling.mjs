import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const outputPath = path.resolve(process.env.SUPPLIER_R2_CPU_SAMPLING_OUTPUT
  || 'docs/reports/SUPPLIER-CATALOG-02-R2-CPU-SAMPLING.json');
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-r2-cpu-'));
const cpuRates = (process.env.SUPPLIER_PR2_R2_CPU_RATES || '4,6').split(',').map(Number).filter(Number.isFinite);
const rows = Number(process.env.SUPPLIER_PR2_R2_ROWS || 1_967);
const profiles = [];
const externalRequests = [];
const pageErrors = [];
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
  const fixture = await page.evaluate((size) => window.__supplierR12QA.seedPr2PerformanceFixture(size), rows);
  const input = page.getByLabel('Código de barras o descripción');

  for (const cpuRate of cpuRates) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    await input.fill('producto semanal');
    await input.press('Enter');
    await page.getByRole('heading', { name: 'Coincidencias por descripción' }).waitFor();

    const actions = [
      { name: 'description-submit', run: async () => {
        await input.fill('producto semanal');
        await input.press('Enter');
        await page.getByRole('heading', { name: 'Coincidencias por descripción' }).waitFor();
      } },
      { name: 'pagination-next', run: async () => {
        await page.getByRole('button', { name: 'Siguiente', exact: true }).click();
        await page.getByText('Página 2 · hay más', { exact: true }).waitFor();
      } }
    ];
    for (const action of actions) {
      const profiler = await context.newCDPSession(page);
      await profiler.send('Profiler.enable');
      await profiler.send('Profiler.setSamplingInterval', { interval: 500 });
      await profiler.send('Profiler.start');
      await action.run();
      const { profile } = await profiler.send('Profiler.stop');
      const nodeById = new Map(profile.nodes.map((node) => [node.id, node]));
      const sampleCounts = new Map();
      (profile.samples || []).forEach((nodeId, index) => {
        const node = nodeById.get(nodeId);
        const frame = node?.callFrame;
        const key = `${frame?.url || ''}:${frame?.lineNumber ?? 0}:${frame?.columnNumber ?? 0}:${frame?.functionName || '(anonymous)'}`;
        const duration = profile.timeDeltas?.[index] || 0;
        const previous = sampleCounts.get(key) || { sampleCount: 0, sampleMicros: 0 };
        previous.sampleCount += 1;
        previous.sampleMicros += duration;
        sampleCounts.set(key, previous);
      });
      profiles.push({ cpuThrottleRate: cpuRate, rowsPerSupplier: rows, action: action.name,
        sampleIntervalMicros: 500, samples: profile.samples?.length || 0,
        topSelfFrames: [...sampleCounts.entries()].map(([frame, value]) => ({ frame, ...value }))
          .sort((left, right) => right.sampleMicros - left.sampleMicros).slice(0, 40),
        rawProfile: profile });
      await profiler.detach();
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await cdp.detach();
  }

  const report = { browser: await page.evaluate(() => navigator.userAgent), rowsPerSupplier: rows,
    totalPublishedOffers: fixture.totalOffers, methodology: 'CDP V8 Profiler sampling interval 500 microseconds around isolated UI actions; raw CPUProfile retained.',
    profiles, externalRequests, pageErrors };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, samples: profiles.map(({ cpuThrottleRate, action, samples, topSelfFrames }) => ({
    cpuThrottleRate, action, samples, topSelfFrames: topSelfFrames.slice(0, 12)
  })), externalRequests, pageErrors }, null, 2)}\n`);
  if (externalRequests.length || pageErrors.length) throw new Error('SUPPLIER_R2_CPU_PROFILE_RUNTIME_FAILED');
} finally {
  await context.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
