// Real Chromium integration of the production update monitor and coordinator.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const vite = await createServer({
  configFile: resolve(root, 'vite.config.js'),
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true, entries: ['scripts/qa/pwa-updates/worker-identity.html'] },
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
await vite.listen();
const address = vite.httpServer.address();
const origin = `http://127.0.0.1:${address.port}`;
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT;
const { chromium } = playwrightPath
  ? await import(pathToFileURL(resolve(playwrightPath)).href)
  : createRequire(import.meta.url)('playwright-core');
const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  args: ['--no-sandbox'],
});

try {
  async function run(controller, waiting) {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(`${origin}/scripts/qa/pwa-updates/worker-identity.html?controller=${controller}&waiting=${waiting}`);
    await page.waitForFunction(() => window.qaResult, null, { timeout: 10_000 });
    const result = await page.evaluate(() => window.qaResult);
    assert.deepEqual(pageErrors, [], `browser errors for ${controller}/${waiting}`);
    await page.close();
    console.log(`${controller}/${waiting}`, JSON.stringify({
      status: result.check.status,
      workerStatus: result.check.workerStatus,
      waitingBuildId: result.check.waitingBuildId,
      controllerBuildId: result.check.controllerBuildId,
      workerIdentityVerified: result.check.workerIdentityVerified,
      skipWaitingCount: result.skipWaitingCount,
      activation: result.activation,
      activationError: result.activationError,
      boot: result.boot,
      reloadCount: result.reloadCount,
    }));
    return result;
  }

  if (process.env.PWA_IDENTITY_EXPECT_RED === '1') {
    const baseline = await run('known', 'unknown');
    assert.ok(['waiting', 'pending'].includes(baseline.check.status), 'BASE should misclassify waiting B via controller A');
    assert.equal(baseline.check.workerIdentityVerified, true, 'BASE should reproduce controller A accrediting B');
    assert.ok(baseline.skipWaitingCount > 0, 'BASE should reproduce unauthorized SKIP_WAITING');
    assert.ok(baseline.reloadCount > 0, 'BASE should reproduce the false reload receipt');
    assert.deepEqual(baseline.boot.map(([stage, build]) => [stage, build]), [
      ['requested', null], ['activated', null], ['reload', null],
    ]);
    console.log('RED reproduced: controller A identity authorized unknown waiting B and caused a reload.');
    process.exitCode = 0;
  } else {
  const controllerKnownWaitingUnknown = await run('known', 'unknown');
  assert.equal(controllerKnownWaitingUnknown.check.status, 'waiting-unverified');
  assert.equal(controllerKnownWaitingUnknown.check.controllerBuildId, controllerKnownWaitingUnknown.buildA);
  assert.equal(controllerKnownWaitingUnknown.check.waitingBuildId, null);
  assert.equal(controllerKnownWaitingUnknown.check.workerIdentityVerified, false);
  assert.equal(controllerKnownWaitingUnknown.skipWaitingCount, 0);
  assert.equal(controllerKnownWaitingUnknown.reloadCount, 0);
  assert.deepEqual(controllerKnownWaitingUnknown.boot, []);

  const controllerUnknownWaitingKnown = await run('unknown', 'known');
  assert.equal(controllerUnknownWaitingKnown.check.status, 'waiting');
  assert.equal(controllerUnknownWaitingKnown.check.waitingBuildId, controllerUnknownWaitingKnown.worker.waitingId);
  assert.equal(controllerUnknownWaitingKnown.check.waitingBuildId, controllerUnknownWaitingKnown.buildB);
  assert.equal(controllerUnknownWaitingKnown.skipWaitingCount, 1);
  assert.equal(controllerUnknownWaitingKnown.activation, true);
  assert.deepEqual(controllerUnknownWaitingKnown.boot.map(([stage, build]) => [stage, build]), [
    ['requested', controllerUnknownWaitingKnown.check.waitingBuildId],
    ['activated', controllerUnknownWaitingKnown.check.waitingBuildId],
    ['reload', controllerUnknownWaitingKnown.check.waitingBuildId],
  ]);
  assert.equal(controllerUnknownWaitingKnown.reloadCount, 1);

  const bothKnown = await run('known', 'known');
  assert.equal(bothKnown.check.waitingBuildId, bothKnown.buildB);
  assert.equal(bothKnown.check.controllerBuildId, bothKnown.buildA);
  assert.equal(bothKnown.skipWaitingCount, 1);
  assert.equal(bothKnown.activation, true);

  const bothUnknown = await run('unknown', 'unknown');
  assert.equal(bothUnknown.check.status, 'waiting-unverified');
  assert.equal(bothUnknown.check.waitingBuildId, null);
  assert.equal(bothUnknown.check.controllerBuildId, null);
  assert.equal(bothUnknown.skipWaitingCount, 0);
  assert.equal(bothUnknown.reloadCount, 0);
  }
} finally {
  await browser.close();
  await vite.close();
}
