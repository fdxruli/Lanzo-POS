import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4181';
const projectRoot = process.cwd();
const assetsDirectory = path.join(projectRoot, 'dist-r12-qa', 'assets');
const outputPath = process.env.SUPPLIER_QA_OFFLINE_OUTPUT
  || path.resolve('docs/reports/SUPPLIER-CATALOG-01-R12-OFFLINE.json');
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const assets = await readdir(assetsDirectory);
const exactAsset = (prefix, extension) => {
  const found = assets.filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(extension));
  if (found.length !== 1) throw new Error(`R12_OFFLINE_ASSET_MISSING:${prefix}:${found.length}`);
  return `/assets/${found[0]}`;
};
const builtHarnessHtml = await readFile(path.join(projectRoot, 'dist-r12-qa',
  'scripts/qa/supplier-catalog/r12-runtime-harness.html'), 'utf8');
const harnessStyles = [...builtHarnessHtml.matchAll(/href="([^"]+\.css)"/g)].map((match) => match[1]);
if (!harnessStyles.length) throw new Error('R12_OFFLINE_HARNESS_STYLES_MISSING');
const assetsForOffline = {
  harnessScript: exactAsset('r12-runtime-harness', '.js'),
  harnessStyles,
  moduleScript: exactAsset('SupplierCatalogPage', '.js'),
  moduleStyle: exactAsset('SupplierCatalogPage', '.css'),
  worker: `/assets/${assets.find((name) => /^supplierImport\.worker-[A-Za-z0-9_-]+\.js$/.test(name)) || ''}`
};
if (!assetsForOffline.worker.endsWith('.js')) throw new Error('R12_OFFLINE_WORKER_MISSING');
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-r12-offline-'));
let cleanProfileDirectory = null;
const externalRequests = [];
const pageErrors = [];
let context;
const collectExternal = (pageContext) => pageContext.on('request', (request) => {
  const url = new URL(request.url());
  if (url.origin !== origin) externalRequests.push(url.origin);
});
const makeCsv = (suffix) => [
  'Código de barras;Descripción;Precio lista;Precio final',
  `0000000000001;Producto offline ${suffix};18.20;17.84`,
  `0000000000002;Producto offline ${suffix} dos;20.00;19.00`
].join('\r\n');
const importAndPublish = async (page, supplierName, suffix) => {
  const management = page.locator('#supplier-management');
  if (!await management.evaluate((element) => element.open)) await management.locator('summary').click();
  await page.locator('#supplier-management select').first().selectOption('');
  await page.getByLabel('Nombre del proveedor').fill(supplierName);
  await page.locator('input[type="file"]').setInputFiles({
    name: `r12-offline-${suffix}.csv`, mimeType: 'text/csv', buffer: Buffer.from(makeCsv(suffix))
  });
  await page.getByText(/CSV validado:/).waitFor({ timeout: 60_000 });
  await page.getByLabel('Vigencia desde').fill('2026-12-21');
  await page.getByLabel('Vigencia hasta (inclusive)').fill('2027-12-31');
  await page.getByRole('button', { name: 'Validar y preparar lista' }).click();
  await page.getByRole('heading', { name: 'Revisión antes de publicar' }).waitFor({ timeout: 60_000 });
  const validCount = Number(await page.locator('.supplier-catalog-counts dd').nth(0).innerText());
  if (validCount !== 2) throw new Error(`R12_OFFLINE_VALID_COUNT:${validCount}`);
  await page.getByText('Actualizando…', { exact: true }).waitFor({ state: 'hidden', timeout: 60_000 });
  await page.getByLabel(/Revisé el mapeo/).check();
  try {
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.includes('Publicar versión local'));
      return Boolean(button && !button.disabled);
    }, null, { timeout: 60_000 });
  } catch {
    throw new Error(`R12_OFFLINE_PUBLICATION_NOT_ENABLED:${JSON.stringify(await page.evaluate(() => ({
      checkbox: document.querySelector('.supplier-catalog-check input')?.checked,
      overlap: document.querySelector('.supplier-catalog-overlap-choice')?.innerText || null,
      body: document.body.innerText.slice(-1200)
    })))}`);
  }
  await page.getByRole('button', { name: 'Publicar versión local' }).click();
  const success = page.getByRole('status').filter({ hasText: /Versión .* publicada localmente/ });
  const failure = page.getByRole('alert');
  const outcome = await Promise.race([
    success.waitFor({ timeout: 60_000 }).then(() => 'published'),
    failure.waitFor({ timeout: 60_000 }).then(() => 'error')
  ]);
  if (outcome !== 'published') throw new Error(`R12_OFFLINE_PUBLICATION:${await failure.innerText()}`);
  const query = await page.evaluate(() => window.__supplierR12QA.query('0000000000001', 'Producto offline'));
  if (query.exactCount !== 1 || query.nameCount !== 1) throw new Error(`R12_OFFLINE_ONLINE_QUERY:${JSON.stringify(query)}`);
  return { validCount, query };
};
const mountHarness = async (page, expected = 'Proveedores') => {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async ({ entry, styles }) => {
    if (!document.getElementById('supplier-qa-root')) {
      const root = document.createElement('div');
      root.id = 'supplier-qa-root';
      document.body.append(root);
    }
    await Promise.all(styles.map((style) => new Promise((resolve, reject) => {
      if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => new URL(link.href).pathname === style)) {
        resolve(true); return;
      }
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = style;
      link.onload = resolve; link.onerror = () => reject(new Error('R12_HARNESS_STYLE_UNAVAILABLE'));
      document.head.append(link);
    })));
    await import(entry);
  }, { entry: assetsForOffline.harnessScript,
    styles: assetsForOffline.harnessStyles });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: expected, exact: true }).waitFor({ timeout: 15000 }).catch(async error => {
    throw new Error(String(error) + await page.evaluate(() => JSON.stringify({
      path: location.pathname, access: window.__supplierR12QA.access().allowed, view: document.body.innerText.slice(0, 300)
    })));
  });
};

try {
  context = await chromium.launchPersistentContext(profileDirectory, {
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 390, height: 844 }
  });
  await collectExternal(context);
  let page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('requestfailed', (request) => pageErrors.push(`requestfailed:${request.url()}:${request.failure()?.errorText || 'unknown'}`));
  await page.goto(`${origin}/proveedores`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js', { type: 'module' });
    await navigator.serviceWorker.ready;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 30_000 });
  try { await mountHarness(page); }
  catch (error) { throw new Error(`R12_OFFLINE_HARNESS_MOUNT:${String(error)}:${JSON.stringify(pageErrors)}`); }
  const preparedLabel = page.getByRole('button', { name: /Preparar \/ verificar uso offline/ });
  await preparedLabel.click();
  const prepared = page.getByRole('status').filter({ hasText: /Proveedores y su Worker están listos/ });
  const preparationError = page.getByRole('alert');
  const preparedOutcome = await Promise.race([
    prepared.waitFor({ timeout: 60_000 }).then(() => 'ready'),
    preparationError.waitFor({ timeout: 60_000 }).then(() => 'error')
  ]);
  if (preparedOutcome !== 'ready') {
    const diagnostics = await page.evaluate(async () => ({
      resources: performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.includes('/assets/')),
      resourceTimes: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/assets/')).map((entry) => ({ name: new URL(entry.name).pathname, startTime: entry.startTime })).slice(-15),
      moduleLinks: [...document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]')].map((link) => new URL(link.href).pathname),
      cacheNames: await caches.keys(),
      staticKeys: await (await caches.open('lanzo-admin-static-v1')).keys().then((requests) => requests.map((request) => new URL(request.url).pathname))
    }));
    throw new Error(`R12_OFFLINE_PREPARATION:${await preparationError.innerText()}:${JSON.stringify(diagnostics)}`);
  }
  const cachedEvidence = await page.evaluate(async ({ scripts, styles, moduleStyle, worker }) => {
    const staticCache = await caches.open('lanzo-admin-static-v1');
    const cacheNames = await caches.keys();
    const existsInAnyCache = async (url) => {
      for (const cacheName of cacheNames) {
        if (await (await caches.open(cacheName)).match(url, { ignoreVary: true })) return true;
      }
      return false;
    };
    const staticResults = await [...scripts, moduleStyle, worker].map(async (url) => ({
      url, cache: 'lanzo-admin-static-v1', cached: Boolean(await staticCache.match(url, { ignoreVary: true }))
    }));
    const startupStyleResults = await Promise.all(styles.map(async (url) => ({
      url, cache: 'any-required-runtime-cache', cached: await existsInAnyCache(url)
    })));
    const results = await Promise.all(staticResults);
    return { controller: Boolean(navigator.serviceWorker.controller), results: [...results, ...startupStyleResults],
      ready: [...results, ...startupStyleResults].every((result) => result.cached) };
  }, { scripts: [assetsForOffline.harnessScript, assetsForOffline.moduleScript],
    styles: assetsForOffline.harnessStyles, moduleStyle: assetsForOffline.moduleStyle, worker: assetsForOffline.worker });
  if (!cachedEvidence.ready) throw new Error(`R12_OFFLINE_CACHE_INCOMPLETE:${JSON.stringify(cachedEvidence)}`);
  const online = await importAndPublish(page, 'Proveedor R12 online', 'online');
  await page.goto('about:blank');
  await context.close();
  context = await chromium.launchPersistentContext(profileDirectory, {
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 390, height: 844 }
  });
  await collectExternal(context);
  await context.setOffline(true);
  page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('requestfailed', (request) => pageErrors.push(`requestfailed:${request.url()}:${request.failure()?.errorText || 'unknown'}`));
  await page.goto(`${origin}/proveedores`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 30_000 });
  try { await mountHarness(page); }
  catch (error) { throw new Error(`R12_OFFLINE_HARNESS_MOUNT:${String(error)}:${JSON.stringify(pageErrors)}`); }
  const offlineAuthority = await page.evaluate(() => window.__supplierR12QA.authority());
  if (offlineAuthority.status !== 'granted' || offlineAuthority.actorType !== 'admin') {
    throw new Error(`R12_OFFLINE_ADMIN_RUNTIME:${JSON.stringify(offlineAuthority)}`);
  }
  const retained = await page.evaluate(() => window.__supplierR12QA.query('0000000000001', 'Producto offline'));
  if (retained.exactCount !== 1 || retained.nameCount !== 1) {
    throw new Error(`R12_OFFLINE_DURABLE_QUERY:${JSON.stringify(retained)}`);
  }
  const offline = await importAndPublish(page, 'Proveedor R12 offline', 'offline');
  await context.close();
  context = null;
  cleanProfileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-r12-clean-'));
  context = await chromium.launchPersistentContext(cleanProfileDirectory, {
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    serviceWorkers: 'allow',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 390, height: 844 }
  });
  await collectExternal(context);
  page = context.pages()[0] || await context.newPage();
  const cleanPageErrors = [];
  const cleanRequestFailures = [];
  page.on('pageerror', (error) => cleanPageErrors.push(String(error)));
  page.on('requestfailed', (request) => cleanRequestFailures.push(`requestfailed:${request.url()}:${request.failure()?.errorText || 'unknown'}`));
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js', { type: 'module' });
    await navigator.serviceWorker.ready;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 30_000 });
  // Warm only the synthetic identity fixture and its static dependencies.
  await page.evaluate(async (urls) => {
    for (const url of urls) {
      const link = document.createElement('link');
      link.rel = url.endsWith('.css') ? 'stylesheet' : 'modulepreload';
      link.href = url;
      await new Promise((resolve, reject) => {
        link.onload = resolve;
        link.onerror = reject;
        document.head.append(link);
      });
    }
  }, harnessStyles);
  await page.evaluate(async (entry) => {
    history.replaceState(null, '', '/');
    await import(entry);
  }, assetsForOffline.harnessScript);
  const unpreparedBeforeOffline = await page.evaluate(async () => {
    const names = await caches.keys();
    const cached = (await Promise.all(names.map(async (name) => (await caches.open(name)).keys()))).flat();
    return {
      controller: Boolean(navigator.serviceWorker.controller),
      supplierAssetsCached: cached.some((request) => /SupplierCatalogPage|supplierImport\.worker/.test(request.url)),
      requiredCacheNames: names
    };
  });
  await context.setOffline(true);
  await page.goto(`${origin}/proveedores`, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
  await mountHarness(page, 'Proveedores no preparado');
  if (!await page.evaluate(() => window.__supplierR12QA.access().allowed)) throw new Error('Unauthorized');
  const cleanProfileOffline = await page.evaluate(() => ({
    pathname: location.pathname,
    title: document.title,
    bodyText: document.body.innerText.slice(0, 1_000),
    offlineLicenseExplanation: document.body.innerText.includes('Sin conexión a internet'),
    supplierUnavailableGate: document.body.innerText.includes('Proveedores no preparado'),
    pageWidth: document.documentElement.scrollWidth,
    viewportWidth: innerWidth
  }));
  const offlineSurfaces = {};
  for (const [path, selector] of [['/caja', '.caja-page'], ['/', '.pos-page-layout']]) {
    await page.evaluate(pathname => {
      history.pushState(null, '', pathname);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    await page.locator(selector).first().waitFor({ timeout: 15000 });
    offlineSurfaces[path] = await page.evaluate(() => window.__supplierR12QA.access().allowed);
  }
  const report = { offlineSurfaces, cachedEvidence, online, offline, retainedAfterRestart: retained,
    cleanProfileOffline: { beforeOffline: unpreparedBeforeOffline, result: cleanProfileOffline,
      pageErrors: cleanPageErrors, requestFailures: cleanRequestFailures },
    externalRequests: [...new Set(externalRequests)], pageErrors };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
} finally {
  await context?.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
  if (cleanProfileDirectory) await rm(cleanProfileDirectory, { recursive: true, force: true });
}
