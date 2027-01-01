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
const pollPageForState = async (page, probe, arg, label, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    latest = await page.evaluate(probe, arg);
    if (latest?.done) return latest;
    await new Promise(resolvePoll => setTimeout(resolvePoll, 50));
  }
  throw new Error(`${label}: condición no alcanzada; última muestra ${JSON.stringify(latest)}`);
};
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.CANDIDATE) assert.equal(sha, process.env.CANDIDATE);
const localResponseFault = {
  name: 'financial-qa-local-response-fault',
  enforce: 'pre',
  transform(source, id) {
    if (id.endsWith('/src/hooks/pos/usePosCheckout.js')) {
      const passive = "const recoverInterruptedCheckouts = useCallback(async ({ reason = 'restore' } = {}) => {";
      const park = "const currentFailure = mode === 'current';";
      const parked = 'return { order: { ...current.order, ...marker }, status: current.intent.status };';
      for (const marker of [passive, park, parked]) assert.ok(source.includes(marker));
      return source.replace(passive, passive + ' if (globalThis.qaManualOnly) return;')
        .replace(park, park + ' if (globalThis.qaManualOnly && currentFailure) return false;')
        .replace(parked, 'if (globalThis.qaManualOnly) globalThis.qaParked = checkoutAttemptId; ' + parked);
    }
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
const financialProjectionFaultTrace = {
  name: 'financial-qa-projection-fault-trace',
  enforce: 'pre',
  transform(source, id) {
    if (!id.endsWith('/src/services/financial/financialIntentLedger.js')) return;
    const marker = '    } catch (error) {\n      // A lease loss/expiry is a hard fence:';
    assert.ok(source.includes(marker), 'Financial projection catch boundary changed');
    return source.replace(marker, `    } catch (error) {
      globalThis.qaProjectionStageErrors ||= [];
      globalThis.qaProjectionStageErrors.push({ name: String(error?.name || 'Error').slice(0, 40),
        code: String(error?.code || '').slice(0, 80), message: String(error?.message || '').slice(0, 180) });
      // A lease loss/expiry is a hard fence:`);
  }
};
await build({
  configFile: false, worker: { format: 'es' }, plugins: [localResponseFault, financialProjectionFaultTrace, react()], root: resolve('scripts/qa/financial-checkout'), envFile: false,
  define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:9'),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('synthetic-local-key'),
    'import.meta.env.VITE_ENABLE_CLOUD_CASHIER_SALES': JSON.stringify('true') },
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
const cloudVisual = { sha, level: 'L3', status: 'NOT RUN', transport: 'Simulated FIN01 RPC only; checkout, hook, store, ledger, IndexedDB coordinator and projection are real.' };
const shadowRetry = { sha, level: 'L2 + simulated remote transport', status: 'NOT RUN', transport: 'Simulated pos_replicate_local_sale_v2 only; local sales, Outbox, IndexedDB and coordinator are real.' };
const scenarioFailures = [];
let browser;
try {
  const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
  browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM });
  await (await import('./guided-recovery.mjs')).runGuidedRecovery({ browser, origin, output });
  if (process.env.GUIDED_ONLY !== 'true') {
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
      const committedShadow = recoveryProfile.shadowAfterCommit;
      assert.equal(committedShadow.recoverable, true);
      assert.equal(committedShadow.outbox.length, 1);
      assert.ok(committedShadow.localReceiptId);
      const [message] = committedShadow.outbox;
      assert.equal(message.status, 'pending');
      assert.equal(message.origin, 'admin:qa');
      assert.equal(message.payload.sale.id, uncertain.id);
      assert.equal(message.payload.sale.metadata.localReceiptId, committedShadow.localReceiptId);
      assert.equal(message.payload.sale.metadata.replicationContractVersion, 2);
      assert.equal(message.id, message.idempotencyKey);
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
      assert.deepEqual(await page.evaluate(id => globalThis.financialQA.shadowState(id), uncertain.id),
        recoveryProfile.shadowAfterCommit);
      await page.evaluate(() => globalThis.financialQA.enableShadow());
      recoveryProfile.next = await page.evaluate(() => globalThis.financialQA.sell(1));
      await pollPageForState(page, async id => {
        const state = await globalThis.financialQA.shadowState(id);
        return { done: state.outbox.length === 1, outboxLength: state.outbox.length };
      }, recoveryProfile.next.id, 'ordinary Shadow outbox');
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

  const cloudContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await cloudContext.route(url => url.origin !== origin, route => route.abort());
  await cloudContext.tracing.start({ screenshots: true, snapshots: true });
  const cloudPage = await cloudContext.newPage();
  try {
    await cloudPage.goto(origin + '/?scenario=cloud');
    await cloudPage.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
    assert.equal(await cloudPage.evaluate(() => globalThis.financialQAError), undefined);
    await cloudPage.getByRole('button', { name: 'Agregar producto QA' }).click();
    await cloudPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    cloudVisual.orderAReady = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    cloudVisual.preflight = await cloudPage.evaluate(() => globalThis.financialQA.cloudDecision());
    await cloudPage.evaluate(() => globalThis.financialQA.armCloudResponseLoss());
    await cloudPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await cloudPage.getByText('CLOUD_COMMIT_UNCERTAIN', { exact: true }).waitFor({ timeout: 10000 });
    cloudVisual.afterUncertainA = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    const orderA = cloudVisual.afterUncertainA.activeOrders.find(order => order.checkoutParkedAttemptId);
    const intentA = cloudVisual.afterUncertainA.intents.find(intent => intent.saleId === orderA?.id);
    assert.ok(orderA?.checkoutAttemptId, 'A must retain its checkout attempt identity');
    assert.equal(orderA.checkoutParkedAttemptId, orderA.checkoutAttemptId);
    assert.equal(orderA.isLockedForCheckout, true);
    assert.equal(intentA?.status, 'PENDING_RECEIPT');
    assert.equal(intentA?.dispatchAttemptCount, 1);
    assert.equal(cloudVisual.afterUncertainA.transport.dispatches.length, 1);
    await cloudContext.setOffline(true);
    await cloudPage.screenshot({ path: join(output, 'cloud-a-pending.png') });

    await cloudPage.getByRole('button', { name: 'Crear pedido B QA' }).click();
    await cloudPage.getByText('ORDER_B_READY', { exact: true }).waitFor();
    await cloudPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await cloudPage.getByRole('button', { name: 'Confirmar Pago' }).waitFor({ state: 'visible', timeout: 10000 });
    await pollPageForState(cloudPage, async () => {
      const state = await globalThis.financialQA.cloudEvidence();
      const order = state.activeOrders.find(row => row.id === state.currentOrderId);
      return {
        done: state.checkoutUi?.paymentModalVisible === true
          && Boolean(order?.checkoutAttemptId) && order.isLockedForCheckout === true,
        paymentModalVisible: state.checkoutUi?.paymentModalVisible === true,
        currentOrderLocked: order?.isLockedForCheckout === true
      };
    }, undefined, 'B durable checkout lock');
    const businessSnapshot = state => ({
      id: state.id,
      items: state.items,
      customer: state.customer,
      customerId: state.customerId,
      saleDiscount: state.saleDiscount,
      discountTotal: state.discountTotal,
      total: state.total,
      checkoutAttemptId: state.checkoutAttemptId,
      isLockedForCheckout: state.isLockedForCheckout
    });
    cloudVisual.beforeRecoveryBState = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    const orderB = cloudVisual.beforeRecoveryBState.activeOrders.find(order => order.id === cloudVisual.beforeRecoveryBState.currentOrderId);
    assert.ok(orderB && orderB.id !== orderA.id);
    assert.equal(orderB.customerId, 'qa-customer');
    assert.equal(orderB.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0), 2);
    assert.equal(Number(orderB.discountTotal), 20);
    assert.equal(Number(orderB.total), 180);
    assert.ok(orderB.checkoutAttemptId);
    assert.equal(cloudVisual.beforeRecoveryBState.checkoutUi?.paymentModalVisible, true);
    cloudVisual.beforeRecoveryB = businessSnapshot(orderB);
    await cloudPage.screenshot({ path: join(output, 'cloud-b-payment-before-a-recovery.png') });

    await cloudPage.evaluate(() => globalThis.financialQA.restoreFinancialReceipt());
    await cloudContext.setOffline(false);
    cloudVisual.coordinatorRecovery = await cloudPage.evaluate(() => globalThis.financialQA.recoverCloudWithCoordinator());
    cloudVisual.afterRecoveryBState = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    const afterB = cloudVisual.afterRecoveryBState.activeOrders.find(order => order.id === orderB.id);
    assert.deepEqual(businessSnapshot(afterB), cloudVisual.beforeRecoveryB);
    assert.equal(cloudVisual.afterRecoveryBState.currentOrderId, orderB.id);
    assert.equal(cloudVisual.afterRecoveryBState.checkoutUi?.paymentModalVisible, true);
    assert.equal(cloudVisual.afterRecoveryBState.sales.length, 0,
      'the recovered receipt must not project into the POS while B still owns the payment UI');
    const recoveredAWhileBPresented = cloudVisual.afterRecoveryBState.intents.find(intent => intent.saleId === orderA.id);
    assert.equal(recoveredAWhileBPresented?.status, 'COMPLETED',
      'the positive receipt remains durable in FIN01 while its commercial projection is deferred');
    assert.equal(recoveredAWhileBPresented?.projectionStatus, 'PENDING');
    await cloudPage.screenshot({ path: join(output, 'cloud-b-payment-after-a-recovery.png') });

    cloudVisual.repeatedRecovery = await cloudPage.evaluate(() => globalThis.financialQA.recoverCloudWithCoordinator());
    cloudVisual.afterRepeatedRecovery = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    assert.equal(cloudVisual.afterRepeatedRecovery.transport.dispatches.length, 1);
    assert.deepEqual(businessSnapshot(cloudVisual.afterRepeatedRecovery.activeOrders.find(order => order.id === orderB.id)), cloudVisual.beforeRecoveryB);
    assert.equal(cloudVisual.afterRepeatedRecovery.sales.length, 0,
      'a repeated recovery cannot project while the incompatible checkout remains active');
    assert.equal(cloudVisual.afterRepeatedRecovery.intents.find(intent => intent.saleId === orderA.id)?.projectionStatus, 'PENDING');
    await cloudPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await cloudPage.getByText('SALE_CONFIRMED', { exact: true }).waitFor();
    cloudVisual.recoveredAAfterB = await pollPageForState(cloudPage, async saleId => {
      const state = await globalThis.financialQA.cloudEvidence();
      const intent = state.intents.find(row => row.saleId === saleId);
      return {
        done: state.sales.some(sale => sale.id === saleId) && intent?.projectionStatus === 'APPLIED',
        saleId,
        sales: state.sales.map(sale => sale.id),
        status: intent?.status || null,
        projectionStatus: intent?.projectionStatus || null,
        projectionErrorCode: intent?.projectionErrorCode || null,
        projectionStageErrors: state.projectionStageErrors,
        projectionFailures: state.projectionFailures,
        paymentModalVisible: state.checkoutUi?.paymentModalVisible === true
      };
    }, orderA.id, 'A projection after B checkout');
    cloudVisual.final = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    assert.equal(cloudVisual.final.sales.length, 2);
    assert.equal(cloudVisual.final.transport.dispatches.length, 2);
    assert.equal(new Set(cloudVisual.final.transport.dispatches.map(dispatch => dispatch.idempotencyKey)).size, 2);
    assert.equal(new Set(cloudVisual.final.sales.map(sale => sale.id)).size, 2);
    assert.equal(new Set(cloudVisual.final.sales.map(sale => sale.posFolio || sale.folio || sale.cloudFolio)).size, 2);
    assert.ok(cloudVisual.final.transport.dispatches.every(dispatch => dispatch.request.items.length > 0 && dispatch.request.payments.length > 0));
    await cloudPage.getByRole('button', { name: 'Agregar producto QA' }).click();
    await cloudPage.evaluate(() => globalThis.financialQA.setQaDiscount(true));
    await cloudPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await cloudPage.evaluate(() => globalThis.financialQA.armDiscountRejection());
    await cloudPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await cloudPage.getByLabel('Resultado QA').filter({ hasText: /^DISCOUNT_REASON_REQUIRED$/ }).waitFor({ timeout: 10000 });
    cloudVisual.discountRejected = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    const rejected = cloudVisual.discountRejected.intents.find(intent => intent.status === 'ABORTED'
      && intent.lastProtocolCode === 'DISCOUNT_REASON_REQUIRED');
    assert.ok(rejected, 'a credited discount rollback remains ABORTED with its original reason');
    assert.equal(rejected.lastReceiptStatus, 'SERVER_ROLLBACK');
    assert.equal(rejected.dispatchAttemptCount, 1);
    assert.equal(cloudVisual.discountRejected.sales.length, 2);
    assert.equal(cloudVisual.discountRejected.transport.dispatches.length, 3);

    await cloudPage.reload();
    await cloudPage.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
    assert.equal(await cloudPage.evaluate(() => globalThis.financialQAError), undefined);
    await cloudPage.evaluate(id => globalThis.financialQA.loadProtectedOrder(id), rejected.saleId);
    cloudVisual.discountReleased = await cloudPage.evaluate(async ({ saleId, intentId }) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const state = await globalThis.financialQA.cloudEvidence();
        const order = state.activeOrders.find(candidate => candidate.id === saleId);
        const intent = state.intents.find(candidate => candidate.id === intentId);
        if (order?.isLockedForCheckout === false && order.checkoutAttemptId === null && intent?.status === 'ABORTED') return state;
        await new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
      }
      throw new Error('The rejected checkout did not converge to a released editable order');
    }, { saleId: rejected.saleId, intentId: rejected.id });
    const releasedDiscountOrder = cloudVisual.discountReleased.activeOrders.find(order => order.id === rejected.saleId);
    assert.ok(releasedDiscountOrder, 'the rejected checkout order remains available after reload');
    assert.equal(releasedDiscountOrder.isLockedForCheckout, false);
    assert.equal(releasedDiscountOrder.checkoutAttemptId, null);
    assert.equal(releasedDiscountOrder.total, 90);
    assert.equal(releasedDiscountOrder.saleDiscount?.amount, 10);
    assert.equal(cloudVisual.discountReleased.intents.find(intent => intent.id === rejected.id).status, 'ABORTED');
    assert.equal(cloudVisual.discountReleased.transport.dispatches.length, 0);
    assert.equal(cloudVisual.discountReleased.sales.length, 2);

    await cloudPage.evaluate(() => globalThis.financialQA.setQaDiscount(false));
    await cloudPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await cloudPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await cloudPage.getByText('SALE_CONFIRMED', { exact: true }).waitFor();
    cloudVisual.discountConfirmed = await cloudPage.evaluate(() => globalThis.financialQA.cloudEvidence());
    assert.equal(cloudVisual.discountConfirmed.sales.length, 3);
    assert.equal(cloudVisual.discountConfirmed.transport.dispatches.length, 1);
    assert.notEqual(cloudVisual.discountConfirmed.transport.dispatches[0].idempotencyKey, rejected.idempotencyKey);
    cloudVisual.status = 'PASS';
    await cloudPage.screenshot({ path: join(output, 'cloud-visual-recovery-complete.png') });
  } catch (error) {
    cloudVisual.status = 'FAIL';
    cloudVisual.error = String(error.stack || error);
    cloudVisual.failureState = await cloudPage.evaluate(async () => ({
      output: document.querySelector('output[aria-label="Resultado QA"]')?.textContent || null,
      evidence: await globalThis.financialQA?.cloudEvidence?.(),
      decision: await globalThis.financialQA?.cloudDecision?.()
    })).catch(() => null);
    scenarioFailures.push('FIN01 visual: ' + String(error.message || error));
    await cloudPage.screenshot({ path: join(output, 'cloud-visual-recovery-failure.png') }).catch(() => {});
    await cloudContext.tracing.stop({ path: join(output, 'cloud-visual-recovery-trace.zip') }).catch(() => {});
  } finally {
    await cloudContext.close();
  }

  const shadowContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await shadowContext.route(url => url.origin !== origin, route => route.abort());
  await shadowContext.tracing.start({ screenshots: true, snapshots: true });
  const shadowPage = await shadowContext.newPage();
  try {
    await shadowPage.goto(origin + '/?scenario=shadow');
    await shadowPage.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
    assert.equal(await shadowPage.evaluate(() => globalThis.financialQAError), undefined);
    await shadowContext.setOffline(true);
    await shadowPage.getByRole('button', { name: 'Agregar producto QA' }).click();
    await shadowPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await shadowPage.evaluate(() => { globalThis.qaArmLocalResponseLoss = true; });
    await shadowPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await shadowPage.getByText('LOCAL_COMMIT_UNCERTAIN', { exact: true }).waitFor();
    shadowRetry.saleAAfterLostResponse = await shadowPage.evaluate(async () => {
      const snapshot = await globalThis.financialQA.snapshot();
      const sale = snapshot.sales.at(-1);
      return { sale, details: await globalThis.financialQA.shadowDetails(sale.id) };
    });
    assert.equal(shadowRetry.saleAAfterLostResponse.details.sale.cloudSalesSyncStatus, 'pending');
    assert.equal(shadowRetry.saleAAfterLostResponse.details.outbox.length, 1);
    assert.equal(shadowRetry.saleAAfterLostResponse.details.outbox[0].status, 'pending');
    assert.ok(shadowRetry.saleAAfterLostResponse.details.outbox[0].payload.sale.metadata.localReceiptId);
    await shadowPage.getByRole('button', { name: 'Verificar estado del cobro' }).click();
    await shadowPage.getByText('CHECKOUT_RECOVERED_COMMITTED', { exact: true }).waitFor();
    shadowRetry.saleAAfterVisualRecovery = await shadowPage.evaluate(async id => ({
      snapshot: await globalThis.financialQA.snapshot(), details: await globalThis.financialQA.shadowDetails(id)
    }), shadowRetry.saleAAfterLostResponse.sale.id);
    assert.equal(shadowRetry.saleAAfterVisualRecovery.details.sale.id, shadowRetry.saleAAfterLostResponse.sale.id);
    assert.equal(shadowRetry.saleAAfterVisualRecovery.details.outbox.length, 1);
    assert.equal(shadowRetry.saleAAfterVisualRecovery.details.outbox[0].status, 'pending');
    assert.equal(shadowRetry.saleAAfterVisualRecovery.details.outbox[0].originActorKey, 'admin:qa');
    assert.deepEqual(shadowRetry.saleAAfterVisualRecovery.details.outbox, shadowRetry.saleAAfterLostResponse.details.outbox);

    await shadowPage.getByRole('button', { name: 'Agregar producto QA' }).click();
    await shadowPage.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await shadowPage.getByRole('button', { name: 'Confirmar Pago' }).click();
    await shadowPage.getByText('SALE_CONFIRMED', { exact: true }).waitFor();
    shadowRetry.saleBBeforeReconnect = await shadowPage.evaluate(async () => {
      const snapshot = await globalThis.financialQA.snapshot();
      const sale = snapshot.sales.at(-1);
      return { sale, details: await globalThis.financialQA.shadowDetails(sale.id), snapshot };
    });
    assert.notEqual(shadowRetry.saleBBeforeReconnect.sale.id, shadowRetry.saleAAfterLostResponse.sale.id);
    assert.equal(shadowRetry.saleBBeforeReconnect.details.sale.cloudSalesSyncStatus, 'pending');
    assert.equal(shadowRetry.saleBBeforeReconnect.details.outbox.length, 1);
    assert.equal(shadowRetry.saleBBeforeReconnect.details.outbox[0].status, 'pending');
    assert.equal(shadowRetry.saleBBeforeReconnect.details.outbox[0].originActorKey, 'admin:qa');
    shadowRetry.localBeforeReconnect = shadowRetry.saleBBeforeReconnect.snapshot;
    await shadowPage.screenshot({ path: join(output, 'shadow-pending-before-reconnect.png') });

    await shadowContext.setOffline(false);
    shadowRetry.directPendingRetry = await shadowPage.evaluate(() => globalThis.financialQA.retryPendingShadowSales());
    // The immediate post-commit path and the explicit retry can contend for
    // the same durable claim on reconnect. The return counter belongs only
    // to the caller; require both actual first attempts and durable backoffs.
    const shadowSaleIds = [shadowRetry.saleAAfterLostResponse.sale.id, shadowRetry.saleBBeforeReconnect.sale.id];
    await pollPageForState(shadowPage, async ids => {
      const states = await Promise.all(ids.map(id => globalThis.financialQA.shadowDetails(id)));
      const done = states.every(state => state.sale?.cloudSalesSyncStatus === 'pending'
        && state.outbox.length === 1 && state.outbox[0].status === 'pending'
        && state.outbox[0].attempts === 1 && state.outbox[0].nextRetryAt
        && state.transport.shadowAttempts[state.outbox[0].idempotencyKey] === 1);
      return { done, sales: states.length,
        attempts: states.map(state => state.outbox[0]?.attempts || 0) };
    }, shadowSaleIds, 'Shadow retries settled');
    [shadowRetry.afterDirectRetryA, shadowRetry.afterDirectRetryB] = await shadowPage.evaluate(ids =>
      Promise.all(ids.map(id => globalThis.financialQA.shadowDetails(id))), shadowSaleIds);
    assert.equal(shadowRetry.directPendingRetry.success, true);
    assert.equal(shadowRetry.directPendingRetry.synced, 0);
    assert.equal(shadowRetry.directPendingRetry.blocked, 0);
    assert.ok(shadowRetry.directPendingRetry.failed >= 0 && shadowRetry.directPendingRetry.failed <= 2);
    for (const [state, before] of [
      [shadowRetry.afterDirectRetryA, shadowRetry.saleAAfterLostResponse.details],
      [shadowRetry.afterDirectRetryB, shadowRetry.saleBBeforeReconnect.details]
    ]) {
      assert.equal(state.sale.cloudSalesSyncStatus, 'pending');
      assert.equal(state.outbox.length, 1);
      assert.equal(state.outbox[0].status, 'pending');
      assert.equal(state.outbox[0].attempts, 1);
      assert.ok(state.outbox[0].nextRetryAt);
      assert.equal(state.outbox[0].idempotencyKey, before.outbox[0].idempotencyKey);
      assert.deepEqual(state.outbox[0].payload, before.outbox[0].payload);
      assert.equal(state.transport.shadowAttempts[state.outbox[0].idempotencyKey], 1);
    }
    assert.equal(new Set(shadowRetry.afterDirectRetryA.transport.shadowRemoteKeys).size, 2);
    assert.equal(shadowRetry.afterDirectRetryA.outbox.length, 1);
    assert.equal(shadowRetry.afterDirectRetryA.outbox[0].actorOwnershipStatus, 'bound', 'Recovered A must retain its original durable actor before Outbox dispatch');
    assert.equal(shadowRetry.afterDirectRetryA.outbox[0].originActorKey, 'admin:qa');
    assert.equal(shadowRetry.afterDirectRetryB.outbox[0].originActorKey, 'admin:qa');
    shadowRetry.retryScheduleReleased = await shadowPage.evaluate(() => globalThis.financialQA.makeShadowRetriesDue());
    assert.equal(shadowRetry.retryScheduleReleased, 2);
    shadowRetry.secondPendingRetry = await shadowPage.evaluate(() => globalThis.financialQA.retryPendingShadowSales());
    assert.deepEqual(shadowRetry.secondPendingRetry, { success: true, synced: 2, failed: 0, blocked: 0 });
    shadowRetry.coordinatorStart = await shadowPage.evaluate(() => globalThis.financialQA.startShadowCoordinator());
    assert.equal(shadowRetry.coordinatorStart.started.started, true);
    shadowRetry.outboxProcessing = await shadowPage.evaluate(() => globalThis.financialQA.processShadowOutbox());
    shadowRetry.afterOutboxA = await shadowPage.evaluate(id => globalThis.financialQA.shadowDetails(id), shadowRetry.saleAAfterLostResponse.sale.id);
    shadowRetry.afterOutboxB = await shadowPage.evaluate(id => globalThis.financialQA.shadowDetails(id), shadowRetry.saleBBeforeReconnect.sale.id);
    assert.equal(shadowRetry.outboxProcessing.processed, 0);
    for (const state of [shadowRetry.afterOutboxA, shadowRetry.afterOutboxB]) {
      assert.equal(state.sale.cloudSalesSyncStatus, 'synced');
      assert.equal(state.outbox.length, 1);
      assert.equal(state.outbox[0].status, 'synced');
      assert.equal(state.outbox[0].actorOwnershipStatus, 'bound');
      assert.equal(state.outbox[0].originActorKey, 'admin:qa');
    }
    shadowRetry.reconnectedSnapshot = await shadowPage.evaluate(() => globalThis.financialQA.snapshot());
    assert.equal(shadowRetry.reconnectedSnapshot.sales.length, 2);
    assert.equal(shadowRetry.reconnectedSnapshot.stock, shadowRetry.localBeforeReconnect.stock);
    assert.equal(shadowRetry.reconnectedSnapshot.cash, shadowRetry.localBeforeReconnect.cash);
    assert.equal(shadowRetry.reconnectedSnapshot.theoreticalCash, shadowRetry.localBeforeReconnect.theoreticalCash);
    shadowRetry.transport = shadowRetry.afterOutboxA.transport;
    assert.equal(new Set(shadowRetry.transport.shadowRemoteKeys).size, 2);
    assert.ok(Object.values(shadowRetry.transport.shadowAttempts).every(attempts => attempts === 2));
    shadowRetry.repeatedReconnect = await shadowPage.evaluate(async () => {
      await globalThis.financialQA.processShadowOutbox();
      return globalThis.financialQA.shadowDetails((await globalThis.financialQA.snapshot()).sales[0].id);
    });
    shadowRetry.afterRepeatedReconnect = await shadowPage.evaluate(id => globalThis.financialQA.shadowDetails(id), shadowRetry.saleAAfterLostResponse.sale.id);
    assert.equal(shadowRetry.afterRepeatedReconnect.sale.cloudSalesSyncStatus, 'synced');
    assert.equal(shadowRetry.afterRepeatedReconnect.transport.shadowAttempts[shadowRetry.afterRepeatedReconnect.outbox[0].idempotencyKey], 2);
    shadowRetry.status = 'PASS';
    await shadowPage.screenshot({ path: join(output, 'shadow-retry-complete.png') });
  } catch (error) {
    shadowRetry.status = 'FAIL';
    shadowRetry.error = String(error.stack || error);
    scenarioFailures.push('Shadow retry: ' + String(error.message || error));
    await shadowPage.screenshot({ path: join(output, 'shadow-retry-failure.png') }).catch(() => {});
    await shadowContext.tracing.stop({ path: join(output, 'shadow-retry-trace.zip') }).catch(() => {});
  } finally {
    await shadowPage.evaluate(() => globalThis.financialQA?.stopShadowCoordinator?.()).catch(() => {});
    await shadowContext.close();
  }

  if (scenarioFailures.length) throw new AggregateError(scenarioFailures.map(message => new Error(message)), scenarioFailures.join('; '));
  }
} finally {
  await writeFile(join(output, 'offline-browser-evidence.json'), JSON.stringify(evidence, null, 2));
  await writeFile(join(output, 'local-uncertain-checkout-evidence.json'), JSON.stringify(recovery, null, 2));
  await writeFile(join(output, 'checkout-react-fixture-evidence.json'), JSON.stringify(visual, null, 2));
  await writeFile(join(output, 'local-visual-recovery-evidence.json'), JSON.stringify(localVisual, null, 2));
  await writeFile(join(output, 'fin01-visual-recovery-evidence.json'), JSON.stringify(cloudVisual, null, 2));
  await writeFile(join(output, 'shadow-retry-evidence.json'), JSON.stringify(shadowRetry, null, 2));
  await browser?.close();
  server.close();
}
