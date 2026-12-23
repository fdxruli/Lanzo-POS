import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

// Real PaymentModal, ActorRuntime, POS order store and FIN01 ledger in Chromium.
// The fixture's RPC transport is synthetic; the separate PostgreSQL runner
// verifies the corresponding economic operations against actual SQL.
const output = resolve(process.env.FINANCIAL_QA_OUTPUT || '/tmp/lanzo-wallet-browser');
assert.ok(process.env.FINANCIAL_QA_PLAYWRIGHT, 'Supply isolated Playwright installation');
await mkdir(output, { recursive: true });
const dist = join(output, 'site');
await build({
  configFile: false, plugins: [react()], root: resolve('scripts/qa/financial-checkout'), envFile: false,
  define: {
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:9'),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('synthetic-local-key'),
    'import.meta.env.VITE_ENABLE_CLOUD_CASHIER_SALES': JSON.stringify('true')
  },
  resolve: { alias: { '@': resolve('src') } },
  build: { outDir: dist, emptyOutDir: true }, logLevel: 'error'
});
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  if (path === '/qa-worker.js') {
    return response.writeHead(200, { 'content-type': 'text/javascript' }).end(
      "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));"
    );
  }
  const asset = resolve(dist, '.' + (path === '/' ? '/index.html' : path));
  if (!asset.startsWith(dist + '/')) return response.writeHead(404).end();
  try {
    const file = await readFile(asset);
    response.writeHead(200, { 'content-type': types[extname(asset)] || 'application/octet-stream' }).end(file);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolveListening => server.listen(0, '127.0.0.1', resolveListening));
const origin = 'http://127.0.0.1:' + server.address().port;
const evidence = { transport: 'synthetic RPC, real browser frontend', status: 'FAIL' };
let browser;
try {
  const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
  browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM });
  const newWalletPage = async (failWalletChunk = false) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route(url => url.origin !== origin, route => route.abort());
    if (failWalletChunk) await context.route(/loyaltyWalletEligibility-[^/]+\.js$/, route => route.abort());
    const page = await context.newPage();
    await page.goto(origin + '/?scenario=wallet');
    await page.waitForFunction(() => globalThis.financialQA || globalThis.financialQAError);
    assert.equal(await page.evaluate(() => globalThis.financialQAError), undefined);
    return { context, page };
  };
  const selectWallet = async page => {
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    await page.getByLabel('Asignar a Cliente (Opcional):').fill('Cliente QA');
    await page.getByText('Cliente QA (5550000000)', { exact: true }).click();
    await page.getByRole('button', { name: 'Mixto' }).click();
  };
  const unavailable = await newWalletPage(true);
  await unavailable.page.getByRole('button', { name: 'Agregar elegible QA' }).click();
  await selectWallet(unavailable.page);
  await unavailable.page.getByText(/No se pudo cargar el monedero/).waitFor();
  assert.equal(await unavailable.page.getByLabel('Monto a canjear del monedero').count(), 0);
  assert.equal(await unavailable.page.getByLabel('Efectivo aplicado').isEnabled(), true);
  assert.equal((await unavailable.page.evaluate(() => globalThis.financialQA.cloudEvidence())).transport.dispatches.length, 0);
  evidence.walletChunkFailure = 'wallet disabled; external tender available; no dispatch';
  await unavailable.context.close();
  const { page } = await newWalletPage();
  const snapshot = () => page.evaluate(() => globalThis.financialQA.cloudEvidence());
  await page.getByRole('button', { name: 'Agregar producto QA' }).click();
  await selectWallet(page);
  await page.getByText(/sin categoría acreditada/).waitFor();
  assert.equal(await page.getByLabel('Monto a canjear del monedero').count(), 0);
  assert.equal((await snapshot()).transport.dispatches.length, 0);
  await page.screenshot({ path: join(output, 'uncategorized.png') });
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await page.getByRole('button', { name: 'Agregar elegible QA' }).click();
  await selectWallet(page);
  const tender = page.getByLabel('Monto a canjear del monedero');
  await tender.waitFor();
  await page.getByText(/líneas elegibles: \$3 MXN/).waitFor();
  await tender.fill('4');
  await page.getByLabel('Efectivo aplicado').fill('96');
  assert.equal(await page.getByRole('button', { name: 'Confirmar Pago' }).isDisabled(), true);
  assert.equal((await snapshot()).transport.dispatches.length, 0);
  await tender.fill('3');
  await page.getByLabel('Efectivo aplicado').fill('97');
  await page.screenshot({ path: join(output, 'mixed-valid.png') });
  await page.getByRole('button', { name: 'Confirmar Pago' }).click();
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    result = await snapshot();
    if (result.transport.dispatches.length > 0 && result.sales.length === 1) break;
    await page.waitForTimeout(100);
  }
  if (result.transport.dispatches.length !== 1 || result.sales.length !== 1) {
    evidence.failureUi = await page.locator('body').innerText();
    evidence.rpcNames = result.transport.calls.map(call => call.name);
  }
  assert.equal(result.transport.dispatches.length, 1, 'Expected exactly one financial dispatch');
  assert.equal(result.sales.length, 1, 'Expected one confirmed checkout projection');
  const paymentAmounts = Object.fromEntries(result.transport.dispatches[0].request.payments.map(row => [row.method, Number(row.amount)]));
  assert.deepEqual(paymentAmounts, { cash: 97, loyalty_wallet: 3 });
  evidence.status = 'PASS';
  evidence.dispatchedPayments = paymentAmounts;
  evidence.dispatches = 1;
  evidence.projectedSales = result.sales.length;
} catch (error) {
  evidence.error = String(error.stack || error);
  throw error;
} finally {
  await writeFile(join(output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  await browser?.close();
  server.close();
}
