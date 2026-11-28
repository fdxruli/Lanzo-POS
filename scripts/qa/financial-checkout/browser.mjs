import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const output = resolve(process.env.FINANCIAL_QA_OUTPUT || '/tmp/lanzo-financial-browser');
const dist = join(output, 'site');
await mkdir(output, { recursive: true });
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.CANDIDATE) assert.equal(sha, process.env.CANDIDATE);
const localResponseFault = {
  name: 'financial-qa-local-response-fault',
  enforce: 'pre',
  transform(source, id) {
    if (!id.endsWith('/src/services/salesService.js')) return;
    const start = '    return processSaleCore(params, {';
    assert.ok(source.includes(start), 'Local sale dependency boundary changed');
    return source.replace(start + '\n        loadData,', start + `
        loadData: (table, id) => {
            if (table === STORES.SALES && id && globalThis.qaLostLocalResponse === id) {
                delete globalThis.qaLostLocalResponse;
                throw new Error('QA receipt read unavailable');
            }
            return loadData(table, id);
        },`).replace('        queryByIndex,\n        executeSaleTransactionSafe,\n        loadMultipleData,', `        queryByIndex,
        executeSaleTransactionSafe: async (...args) => {
            const result = await executeSaleTransactionSafe(...args);
            if (result.success && globalThis.qaArmLocalResponseLoss) {
                delete globalThis.qaArmLocalResponseLoss;
                globalThis.qaLostLocalResponse = params.activeOrderId;
                throw new Error('QA Local response lost after commit');
            }
            return result;
        },
        loadMultipleData,`);
  }
};
await build({
  configFile: false, plugins: [localResponseFault, react()], root: resolve('scripts/qa/financial-checkout'), envFile: false,
  define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:9'),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('synthetic-local-key') },
  resolve: { alias: { '@': resolve('src') } },
  build: { outDir: dist, emptyOutDir: true }, logLevel: 'error'
});
const assets = (await readdir(dist, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile()).map(entry => '/' + join(entry.parentPath, entry.name).slice(dist.length + 1));
const worker = `
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open('qa-offline');
  await cache.addAll(${JSON.stringify(['/', ...assets])});
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (new URL(event.request.url).origin === self.location.origin)
    event.respondWith(caches.match(event.request).then(response => response || fetch(event.request)));
});
`;
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  if (path === '/qa-worker.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(worker);
    return;
  }
  const asset = path === '/' ? '/index.html' : path;
  if (!assets.includes(asset)) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'content-type': contentTypes[extname(asset)] || 'application/octet-stream' });
  response.end(await readFile(join(dist, asset)));
});
await new Promise(resolveListening => server.listen(0, '127.0.0.1', resolveListening));
const origin = 'http://127.0.0.1:' + server.address().port;
const evidence = { sha, scope: 'QA entry, production Local services and order store, QA service worker', profiles: {} };
const recovery = { sha, scope: "Production Local transaction, receipt and hydration helpers, without checkout UI", profiles: {} };
const visual = { sha, scope: "Production OrderSummary, PaymentModal, usePosCheckout and Local sale services", status: "NOT RUN" };
const localVisual = { sha, status: "NOT RUN" };
let browser;
try {
  const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
  browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM });
  for (const [profile, viewport] of Object.entries({ desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } })) {
    const context = await browser.newContext({ viewport, isMobile: profile === 'mobile', hasTouch: profile === 'mobile' });
    await context.route(url => url.origin !== origin, route => route.abort());
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    const observed = evidence.profiles[profile] = { sales: [] };
    const ready = async () => {
      await page.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
      const failure = await page.evaluate(() => globalThis.financialQAError);
      assert.equal(failure, undefined);
    };
    const snapshot = () => page.evaluate(() => globalThis.financialQA.snapshot());
    try {
      await page.goto(origin);
      await ready();
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      observed.before = await snapshot();
      assert.equal(observed.before.stock, 10);
      assert.equal(observed.before.theoreticalCash, 1000);
      await context.setOffline(true);
      for (const quantity of [2, 3, 1]) {
        await page.evaluate(quantity => globalThis.financialQA.sell(quantity), quantity);
        observed.sales.push(await snapshot());
      }
      const after = observed.sales.at(-1);
      assert.equal(after.online, false);
      assert.equal(after.sales.length, 3);
      assert.ok(after.sales.every(sale => sale.folio));
      assert.equal(new Set(after.sales.map(sale => sale.folio)).size, 3);
      assert.equal(after.sales.reduce((total, sale) => total + sale.total, 0), 600);
      for (const [field, value] of Object.entries({ stock: 4, cash: 600, theoreticalCash: 1600 })) assert.equal(after[field], value);
      await page.reload();
      await ready();
      observed.reloaded = await snapshot();
      assert.deepEqual(observed.reloaded, after);
      await context.setOffline(false);
      observed.reconnected = await snapshot();
      assert.deepEqual(observed.reconnected, { ...after, online: true });
      observed.status = 'PASS';
      await context.setOffline(true);
      await page.evaluate(() => globalThis.financialQA.enableShadow());
      const uncertain = await page.evaluate(() => globalThis.financialQA.sell(1, { loseCommitResponse: true }));
      const recoveryProfile = recovery.profiles[profile] = { uncertain };
      recoveryProfile.shadowAfterCommit = await page.evaluate(id => globalThis.financialQA.shadowState(id), uncertain.id);
      assert.deepEqual(recoveryProfile.shadowAfterCommit, { recoverable: true, outbox: [] });
      assert.equal(uncertain.code, 'LOCAL_COMMIT_UNCERTAIN');
      assert.equal(uncertain.protectedInStore, true);
      recoveryProfile.afterCommit = await snapshot();
      assert.equal(recoveryProfile.afterCommit.stock, 3);
      assert.equal(recoveryProfile.afterCommit.cash, 700);
      await page.reload();
      await ready();
      recoveryProfile.shadowAfterReload = await page.evaluate(id => globalThis.financialQA.shadowState(id), uncertain.id);
      assert.deepEqual(recoveryProfile.shadowAfterReload, recoveryProfile.shadowAfterCommit);
      const verify = () => page.evaluate(attempt => globalThis.financialQA.verifyLocal(attempt), uncertain);
      recoveryProfile.receipt = await verify();
      assert.equal(recoveryProfile.receipt.completedLogs, 1);
      assert.equal(recoveryProfile.receipt.folio, recoveryProfile.afterCommit.sales.find(row => row.id === uncertain.id)?.folio);
      assert.deepEqual(await verify(), recoveryProfile.receipt);
      await page.evaluate(() => globalThis.financialQA.enableShadow());
      recoveryProfile.next = await page.evaluate(() => globalThis.financialQA.sell(1));
      await page.waitForFunction(async id => (await globalThis.financialQA.shadowState(id)).outbox.length === 1,
        recoveryProfile.next.id);
      recoveryProfile.ordinaryShadow = await page.evaluate(id => globalThis.financialQA.shadowState(id), recoveryProfile.next.id);
      assert.match(recoveryProfile.ordinaryShadow.outbox[0].idempotencyKey, /^sales\.shadow_upsert:/);
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(id => globalThis.financialQA.shadowState(id), recoveryProfile.next.id),
        recoveryProfile.ordinaryShadow);
      recoveryProfile.final = await snapshot();
      assert.notEqual(recoveryProfile.next.id, uncertain.id);
      assert.equal(recoveryProfile.final.sales.length, 5);
      assert.equal(recoveryProfile.final.stock, 2);
      assert.equal(recoveryProfile.final.cash, 800);
      assert.equal(recoveryProfile.final.theoreticalCash, 1800);
      recoveryProfile.status = 'PASS';
    } catch (error) {
      const failure = recovery.profiles[profile] || observed;
      failure.status = 'FAIL';
      failure.error = String(error.stack || error);
      await page.screenshot({ path: join(output, profile + '.png') }).catch(() => {});
      await context.tracing.stop({ path: join(output, profile + '-trace.zip') });
      throw error;
    } finally {
      await context.close();
    }
  }
  const context = await browser.newContext();
  await context.route(url => url.origin !== origin, route => route.abort());
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  try {
    await page.goto(origin + '/?visual');
    await page.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
    assert.equal(await page.evaluate(() => globalThis.financialQAError), undefined);
    await page.getByRole('button', { name: 'Agregar producto QA' }).click();
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await page.getByRole('button', { name: 'Confirmar Pago' }).click();
    await page.waitForFunction(() => document.querySelector('output[aria-label="Resultado QA"]')?.textContent === 'SALE_CONFIRMED');
    visual.persisted = await page.evaluate(() => globalThis.financialQA.snapshot());
    assert.equal(visual.persisted.sales.length, 1);
    assert.equal(visual.persisted.stock, 9);
    assert.equal(visual.persisted.cash, 100);
    assert.equal(visual.persisted.theoreticalCash, 1100);
    visual.status = 'PASS';
    await page.screenshot({ path: join(output, 'checkout-react.png') });
    localVisual.status = 'FAIL';
    await page.getByRole('button', { name: 'Agregar producto QA' }).click();
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await page.evaluate(() => { globalThis.qaArmLocalResponseLoss = true; });
    await page.getByRole('button', { name: 'Confirmar Pago' }).click();
    await page.getByText('LOCAL_COMMIT_UNCERTAIN', { exact: true }).waitFor();
    localVisual.uncertain = await page.evaluate(() => globalThis.financialQA.snapshot());
    assert.equal(localVisual.uncertain.sales.length, 2);
    localVisual.protectedSale = localVisual.uncertain.sales.find(row => row.id !== visual.persisted.sales[0].id);
    const verification = page.getByRole('button', { name: 'Verificar estado del cobro' });
    await verification.waitFor();
    await page.screenshot({ path: join(output, 'local-visual-pending.png') });
    await verification.click();
    await page.getByText('CHECKOUT_RECOVERED_COMMITTED', { exact: true }).waitFor();
    localVisual.recovered = await page.evaluate(() => globalThis.financialQA.snapshot());
    assert.deepEqual(localVisual.recovered, localVisual.uncertain);
    await page.getByRole('button', { name: 'Agregar producto QA' }).click();
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await page.getByRole('button', { name: 'Confirmar Pago' }).click();
    await page.getByText('SALE_CONFIRMED', { exact: true }).waitFor();
    localVisual.final = await page.evaluate(() => globalThis.financialQA.snapshot());
    assert.equal(localVisual.final.sales.length, 3);
    assert.equal(new Set(localVisual.final.sales.map(row => row.folio)).size, 3);
    assert.equal(localVisual.final.stock, 7);
    assert.equal(localVisual.final.cash, 300);
    assert.equal(localVisual.final.theoreticalCash, 1300);
    localVisual.receipts = await page.evaluate(id => globalThis.financialQA.saleReceipts(id), localVisual.protectedSale.id);
    assert.deepEqual(localVisual.receipts, [{ type: 'SALE', status: 'COMPLETED' }]);
    localVisual.status = 'PASS';
    await page.screenshot({ path: join(output, 'local-visual-recovery.png') });
  } catch (error) {
    const failed = visual.status === 'PASS' ? localVisual : visual;
    failed.status = 'FAIL';
    failed.error = String(error.stack || error);
    await page.screenshot({ path: join(output, 'checkout-react-failure.png') }).catch(() => {});
    await context.tracing.stop({ path: join(output, 'checkout-react-trace.zip') });
    throw error;
  } finally {
    await context.close();
  }
} finally {
  await writeFile(join(output, 'offline-browser-evidence.json'), JSON.stringify(evidence, null, 2));
  await writeFile(join(output, 'local-uncertain-checkout-evidence.json'), JSON.stringify(recovery, null, 2));
  await writeFile(join(output, 'checkout-react-fixture-evidence.json'), JSON.stringify(visual, null, 2));
  await writeFile(join(output, 'local-visual-recovery-evidence.json'), JSON.stringify(localVisual, null, 2));
  await browser?.close();
  server.close();
}
