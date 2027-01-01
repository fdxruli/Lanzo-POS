import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4179';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profile = await mkdtemp(join(tmpdir(), 'supplier-r121-two-tabs-'));
const browserContext = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox']
});
const pageErrors = [];
const observe = (page) => page.on('pageerror', (error) => pageErrors.push(error.message));
const openHarness = async (page) => {
  page.setDefaultTimeout(30_000);
  observe(page);
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`);
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true);
  assert.equal((await page.evaluate(() => window.__supplierR12QA.access())).allowed, true);
};

try {
  const pageA = await browserContext.newPage();
  await openHarness(pageA);
  const fixture = await pageA.evaluate(() => window.__supplierR12QA.seedR121InvalidationFixture());
  await pageA.reload();
  await pageA.waitForFunction(() => window.__supplierR12QA?.ready === true);
  await pageA.getByText('r121-sintetica.csv', { exact: true }).waitFor();
  await pageA.getByRole('button', { name: 'Consultar', exact: true }).click();
  try {
    await pageA.getByText(/11\.00\s+MXN/u).waitFor({ timeout: 8_000 });
  } catch {
    throw new Error(`R121_INITIAL_PRICE_NOT_VISIBLE:${JSON.stringify({
      url: pageA.url(), body: (await pageA.locator('body').innerText()).slice(-1800),
      html: (await pageA.content()).slice(0, 1000), pageErrors
    })}`);
  }

  const pageB = await browserContext.newPage();
  await openHarness(pageB);
  const archived = await pageB.evaluate((listId) => window.__supplierR12QA.archiveR121List(listId), fixture.listId);
  assert.equal(archived.status, 'archived');

  await pageA.locator('.supplier-catalog-offers').waitFor({ state: 'detached' });
  const durableQuery = await pageA.evaluate(() => window.__supplierR12QA.query('0000000000011', 'Control visible R1.12.1'));
  assert.equal(durableQuery.exactCount, 0, 'archived offer must not remain queryable in the durable read');
  assert.equal(durableQuery.nameCount, 0, 'archived offer must not remain queryable by name');
  assert.equal(pageErrors.length, 0, `browser page errors: ${pageErrors.join('; ')}`);
  process.stdout.write(`${JSON.stringify({
    result: 'PASS',
    tabs: 2,
    samePersistentProfile: true,
    synthetic: fixture,
    invalidation: 'BroadcastChannel + durable Dexie archive',
    visiblePriceRemoved: true,
    durableQuery,
    pageErrors
  }, null, 2)}\n`);
} finally {
  await browserContext.close();
  await rm(profile, { recursive: true, force: true });
}
