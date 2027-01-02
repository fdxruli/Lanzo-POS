import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const outputPath = process.env.SUPPLIER_QA_OUTPUT
  || path.resolve('docs/reports/SUPPLIER-CATALOG-02-VISUAL.json');
const screenshotDirectory = process.env.SUPPLIER_QA_SCREENSHOT_DIR
  || path.resolve('docs/reports/SUPPLIER-CATALOG-02-SCREENSHOTS');
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-pr2-visual-'));
const externalRequests = [];
const pageErrors = [];
const screenshots = [];
await mkdir(screenshotDirectory, { recursive: true });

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
      externalRequests.push({ url: `${url.origin}${url.pathname}`, type: route.request().resourceType() });
      return route.abort();
    }
    return route.continue();
  });
  const page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });
  const fixture = await page.evaluate(() => window.__supplierR12QA.seedPr2ComparisonFixture());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });

  const input = page.getByLabel('Código de barras o descripción');
  await input.fill(fixture.barcode);
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  try {
    await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor({ timeout: 15_000 });
  } catch {
    const state = await page.evaluate(() => ({ text: document.body.innerText, errors: [...document.querySelectorAll('[role="alert"]')].map((node) => node.innerText) }));
    throw new Error(`PR2_COMPARISON_FIXTURE_NOT_RENDERED:${JSON.stringify({ fixture, state, pageErrors })}`);
  }
  await page.getByText('Lista vencida', { exact: true }).waitFor();
  await page.getByText(/Ahorra .*1\.00.* frente a la oferta vigente más alta/u).waitFor();

  const firstPass = await page.evaluate(() => ({
    offerCards: document.querySelectorAll('.supplier-offer-card').length,
    recommendation: document.querySelector('.supplier-comparison__winner strong')?.textContent || null,
    viewport: innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    cards: [...document.querySelectorAll('.supplier-offer-card')].map((card) => card.innerText.split('\n').slice(0, 4))
  }));
  if (firstPass.offerCards !== 3 || firstPass.documentWidth > firstPass.viewport + 1 || firstPass.bodyWidth > firstPass.viewport + 1) {
    throw new Error(`PR2_MOBILE_COMPARISON_LAYOUT_FAILED:${JSON.stringify(firstPass)}`);
  }

  await page.locator('.supplier-offer-card.is-recommended').getByText('Archivo y datos de origen').click();
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
    await page.setViewportSize({ width: 390, height: 844 });
    const mobilePath = path.join(screenshotDirectory, `supplier-catalog-pr2-mobile-${theme}.png`);
    await page.screenshot({ path: mobilePath, fullPage: true });
    screenshots.push(mobilePath);

    await page.setViewportSize({ width: 1440, height: 1000 });
    const desktopPath = path.join(screenshotDirectory, `supplier-catalog-pr2-desktop-${theme}.png`);
    await page.screenshot({ path: desktopPath, fullPage: true });
    screenshots.push(desktopPath);
  }

  await page.setViewportSize({ width: 320, height: 800 });
  await input.focus();
  const focusAndNarrow = await page.evaluate(() => ({
    viewport: innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    activeLabel: document.activeElement?.getAttribute('aria-label') || document.activeElement?.labels?.[0]?.innerText || null,
    fieldBorder: getComputedStyle(document.querySelector('.supplier-offer-search__field')).borderColor,
    searchTargetHeight: document.querySelector('.supplier-offer-search__submit').getBoundingClientRect().height,
    filterTargetHeight: document.querySelector('.supplier-offer-filters select').getBoundingClientRect().height
  }));

  const report = {
    browser: await page.evaluate(() => navigator.userAgent),
    fixture,
    firstPass,
    focusAndNarrow,
    screenshots,
    externalRequests,
    pageErrors
  };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  if (focusAndNarrow.documentWidth > 321 || focusAndNarrow.bodyWidth > 321
    || focusAndNarrow.searchTargetHeight < 44 || focusAndNarrow.filterTargetHeight < 44
    || externalRequests.length || pageErrors.length) {
    throw new Error(`PR2_VISUAL_ACCEPTANCE_FAILED:${JSON.stringify(report)}`);
  }
  process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
} finally {
  await context.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
