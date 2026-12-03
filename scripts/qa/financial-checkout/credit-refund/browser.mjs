import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const output = resolve(process.env.CREDIT_REFUND_QA_OUTPUT || '/tmp/lanzo-credit-refund-browser');
const dist = join(output, 'site');
const dbName = process.env.PGDATABASE || 'pr338_integrated_fixture';
const psqlBin = process.env.PSQL_BIN;
assert.ok(psqlBin, 'PSQL_BIN must point to the disposable PostgreSQL wrapper');
await mkdir(output, { recursive: true });
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (process.env.CANDIDATE) assert.equal(sha, process.env.CANDIDATE);

const exposeIntentPreparer = {
  name: 'credit-refund-qa-expose-intent-preparation',
  enforce: 'post',
  transform(source, id) {
    if (!id.split('?')[0].endsWith('/src/services/financial/financialIntentLedger.js')) return;
    assert.match(source, /const prepareFinancialIntent = async/);
    assert.match(source, /const persistPreparedFinancialIntent = async/);
    return `${source}\nexport { prepareFinancialIntent as __qaPrepareFinancialIntent, persistPreparedFinancialIntent as __qaPersistPreparedFinancialIntent };\n`;
  }
};

await build({
  configFile: false,
  plugins: [react(), exposeIntentPreparer],
  root: resolve('scripts/qa/financial-checkout/credit-refund'),
  envFile: false,
  define: {
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:9'),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('synthetic-loopback-key')
  },
  resolve: { alias: { '@': resolve('src') } },
  build: { outDir: dist, emptyOutDir: true },
  logLevel: 'error'
});
const assets = (await readdir(dist, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => '/' + join(entry.parentPath, entry.name).slice(dist.length + 1));
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const rpcCalls = [];
const responseHolds = [];
const heldResponses = [];
const responseEvents = [];
const quote = (value) => value == null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'::text`;
const jsonb = (value) => value == null ? 'NULL' : `${quote(JSON.stringify(value))}::jsonb`;
const textArray = (values) => `ARRAY[${(values || []).map((value) => quote(value)).join(',')}]::text[]`;
const pgQuery = (sql) => execFileSync(psqlBin, ['-d', dbName, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
  encoding: 'utf8',
  maxBuffer: 4 * 1024 * 1024
}).trim();
const cashStationMigration = await readFile(resolve('supabase/migrations/20260829140000_cash_multi_admin_stations.sql'), 'utf8');
const cashStationStart = cashStationMigration.indexOf('create or replace function public.pos_get_cash_station_state(');
const cashStationGrant = cashStationMigration.indexOf('grant execute on function public.pos_get_cash_station_state(', cashStationStart);
assert.ok(cashStationStart >= 0 && cashStationGrant > cashStationStart, 'Cash station RPC source anchors must exist');
const cashStationGrantEnd = cashStationMigration.indexOf(';', cashStationGrant) + 1;
assert.ok(cashStationGrantEnd > cashStationGrant, 'Cash station RPC grant source must be complete');
// The real-financial lab constructs the FIN01 effective-writer fixture rather
// than replaying every historical migration. Install this unchanged, read-only
// production RPC source into the disposable database so the browser can use
// the same cash-station preflight as production.
pgQuery(cashStationMigration.slice(cashStationStart, cashStationGrantEnd));
const fin01ContractMigration = await readFile(resolve('supabase/migrations/20261125001528_pos_snapshot_contract_discovery_v1.sql'), 'utf8');
const fin01ContractStart = fin01ContractMigration.indexOf('create or replace function public.pos_fin01_sync_contract_v1(');
const snapshotBoundary = fin01ContractMigration.indexOf('-- Snapshot read capability', fin01ContractStart);
assert.ok(fin01ContractStart >= 0 && snapshotBoundary > fin01ContractStart, 'FIN01 contract source anchors must exist');
// The real-financial lab creates its write dispatcher from the protocol
// migration but does not replay the separately versioned discovery RPC.
pgQuery(fin01ContractMigration.slice(fin01ContractStart, snapshotBoundary));
const historicalCashBefore = JSON.parse(pgQuery("select to_jsonb(s)::text from public.pos_cash_sessions s where id='lab-cash-a'"));
const seedPath = resolve('scripts/qa/financial-checkout/credit-refund/seed.sql');
execFileSync(psqlBin, ['-d', dbName, '-X', '-v', 'ON_ERROR_STOP=1', '-f', seedPath], {
  encoding: 'utf8',
  stdio: ['ignore', 'inherit', 'inherit']
});
const rpcSql = (name, args) => {
  const auth = [quote(args.p_license_key), quote(args.p_device_fingerprint), quote(args.p_security_token), quote(args.p_staff_session_token)];
  switch (name) {
    case 'pos_preview_credit_allocation_refund_v1':
      return `select public.${name}(${[...auth, quote(args.p_sale_id)].join(',')})::text`;
    case 'pos_get_cash_station_state':
      return `select public.${name}(${auth.join(',')})::text`;
    case 'pos_fin01_sync_contract_v1':
      return `select public.${name}(${[...auth, String(args.p_requested_contract ?? 2), textArray(args.p_capabilities)].join(',')})::text`;
    case 'pos_execute_financial_operation_v2':
      return `select public.${name}(${[...auth, quote(args.p_idempotency_key), quote(args.p_request_hash), quote(args.p_operation_type), jsonb(args.p_request), jsonb(args.p_sync_contract)].join(',')})::text`;
    case 'pos_get_financial_operation_receipt_v2':
      return `select public.${name}(${[...auth, quote(args.p_idempotency_key), quote(args.p_request_hash), jsonb(args.p_sync_contract)].join(',')})::text`;
    default:
      throw Object.assign(new Error(`QA_RPC_NOT_ALLOWLISTED:${name}`), { code: 'QA_RPC_NOT_ALLOWLISTED' });
  }
};
const rpcResponse = (name, args) => {
  const value = pgQuery(rpcSql(name, args));
  if (!value) throw new Error(`QA_RPC_EMPTY_RESULT:${name}`);
  return { data: JSON.parse(value), error: null };
};
const safeCall = (name, args, actorKey) => {
  let keyedSaleId = null;
  try { keyedSaleId = JSON.parse(args.p_idempotency_key || 'null')?.[1] || null; } catch { /* Ignore non-JSON keys. */ }
  return {
    name,
    actorKey,
    saleId: args.p_sale_id || args.p_request?.sale_id || keyedSaleId,
    operationType: args.p_operation_type || null,
    idempotencyKey: args.p_idempotency_key || null,
    requestHash: args.p_request_hash || null
  };
};
const writeJson = (response, status, value) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
};
const bodyJson = async (request) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
};
const waitHeld = async (request, response) => {
  const name = request.url.searchParams.get('name');
  const saleId = request.url.searchParams.get('saleId');
  const operationType = request.url.searchParams.get('operationType');
  const record = heldResponses.find((item) => !item.released
    && (!name || item.call.name === name)
    && (!saleId || item.call.saleId === saleId)
    && (!operationType || item.call.operationType === operationType));
  if (record) return writeJson(response, 200, { held: true, call: record.call });
  return writeJson(response, 200, { held: false });
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'POST' && url.pathname === '/qa-control') {
    const body = await bodyJson(request);
    if (body.action === 'armHold') {
      responseHolds.push({ name: body.name, saleId: body.saleId || null, operationType: body.operationType || null, mode: body.mode || 'drop' });
      return writeJson(response, 200, { armed: true });
    }
    if (body.action === 'release') {
      const held = heldResponses.find((item) => !item.released
        && (!body.saleId || item.call.saleId === body.saleId)
        && (!body.name || item.call.name === body.name)
        && (!body.operationType || item.call.operationType === body.operationType));
      if (!held) return writeJson(response, 404, { error: 'QA_HELD_RESPONSE_NOT_FOUND' });
      held.released = true;
      if ((body.mode || held.mode) === 'deliver') writeJson(held.response, 200, held.payload);
      else {
        // Inject a gateway-style transport failure only after PostgreSQL
        // committed. This preserves the client's ambiguous-receipt path
        // without Chromium replaying the POST after a pre-header reset.
        writeJson(held.response, 502, { data: null, error: {
          code: 'ECONNRESET', message: 'socket hang up after server commit', status: 502
        } });
      }
      return writeJson(response, 200, { released: true, mode: body.mode || held.mode });
    }
    if (body.action === 'calls') return writeJson(response, 200, {
      calls: rpcCalls,
      held: heldResponses.map((item) => ({ ...item.call, released: item.released, mode: item.mode }))
    });
    return writeJson(response, 400, { error: 'QA_CONTROL_ACTION_INVALID' });
  }
  if (request.method === 'GET' && url.pathname === '/qa-held') return waitHeld({ url }, response);
  if (request.method === 'POST' && url.pathname === '/qa-rpc') {
    const body = await bodyJson(request);
    const { name, args = {}, actorKey } = body;
    const call = safeCall(name, args, actorKey);
    rpcCalls.push(call);
    if (actorKey !== 'admin:00000000-0000-0000-0000-0000000000aa') {
      return writeJson(response, 200, { data: null, error: { code: 'QA_ACTOR_CREDENTIAL_MISMATCH', message: 'Fixture credentials are bound to the original synthetic actor.' } });
    }
    let payload;
    try {
      payload = rpcResponse(name, args);
    } catch (error) {
      const message = String(error?.stderr || error?.message || error);
      const detail = message.match(/DETAIL:\s*(.+)/)?.[1]?.trim() || null;
      const sqlMessage = message.match(/ERROR:\s*(.+)/)?.[1]?.trim() || message;
      return writeJson(response, 200, { data: null, error: { code: error?.code || 'P0001', message: sqlMessage, details: detail } });
    }
    const holdIndex = responseHolds.findIndex((hold) => hold.name === name
      && (!hold.saleId || hold.saleId === call.saleId)
      && (!hold.operationType || hold.operationType === call.operationType));
    if (holdIndex >= 0) {
      const [hold] = responseHolds.splice(holdIndex, 1);
      const held = { call, payload, response, socket: response.socket, mode: hold.mode, released: false };
      response.on('close', () => responseEvents.push({ kind: 'response_close', name, saleId: call.saleId }));
      response.on('error', (error) => responseEvents.push({ kind: 'response_error', name, saleId: call.saleId, message: error.message }));
      heldResponses.push(held);
      return;
    }
    return writeJson(response, 200, payload);
  }
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!assets.includes(file)) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': contentTypes[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  response.end(await readFile(join(dist, file)));
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const origin = `http://127.0.0.1:${server.address().port}`;
const control = async (body) => {
  const response = await fetch(`${origin}/qa-control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const payload = await response.json();
  assert.ok(response.ok, JSON.stringify(payload));
  return payload;
};
const waitForHeld = async (filters) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { held } = await control({ action: 'calls' });
    const match = held.find((item) => !item.released
      && (!filters.name || item.name === filters.name)
      && (!filters.saleId || item.saleId === filters.saleId)
      && (!filters.operationType || item.operationType === filters.operationType));
    if (match) return match;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`QA_RESPONSE_HOLD_TIMEOUT:${JSON.stringify(filters)}`);
};
const waitForRpcCount = async (filters, minimum, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { calls } = await control({ action: 'calls' });
    const matches = calls.filter((call) => (!filters.name || call.name === filters.name)
      && (!filters.idempotencyKey || call.idempotencyKey === filters.idempotencyKey));
    if (matches.length >= minimum) return matches;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`QA_RPC_COUNT_TIMEOUT:${JSON.stringify(filters)}:${minimum}`);
};
const waitForBrowserRequestFailure = async (idempotencyKey, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const failed = browserNetworkEvents.some((event) => event.kind === 'requestfailed'
      && event.rpc?.idempotencyKey === idempotencyKey);
    if (failed) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`QA_BROWSER_TRANSPORT_FAILURE_NOT_OBSERVED:${idempotencyKey}`);
};
const psqlJson = (sql) => JSON.parse(pgQuery(sql));
const evidence = { candidate: sha, transport: 'Production RPC wrappers and PostgreSQL writers over loopback; after commit, Playwright aborts the bridge response before the browser receives it.', status: 'NOT RUN', steps: [] };
let browser;
let browserNetworkEvents = [];
try {
  const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
  browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await context.route((url) => url.origin !== origin, (route) => route.abort());
  const page = await context.newPage();
  await page.route('**/qa-rpc', async (route) => {
    const response = await route.fetch();
    if (response.status() === 502) {
      await route.abort('failed');
      return;
    }
    await route.fulfill({ response });
  });
  page.on('requestfailed', (request) => {
    const body = request.url().endsWith('/qa-rpc') ? request.postDataJSON() : null;
    browserNetworkEvents.push({ kind: 'requestfailed', error: request.failure()?.errorText,
      rpc: body ? safeCall(body.name, body.args || {}, body.actorKey) : null });
  });
  page.on('response', (response) => {
    if (response.url().endsWith('/qa-rpc')) {
      const body = response.request().postDataJSON();
      browserNetworkEvents.push({ kind: 'response', status: response.status(),
        rpc: safeCall(body.name, body.args || {}, body.actorKey) });
    }
  });
  await control({ action: 'armHold', name: 'pos_preview_credit_allocation_refund_v1', saleId: 'browser-handoff-sale', mode: 'deliver' });
  await page.goto(origin);
  await page.waitForFunction(() => globalThis.creditRefundQA || globalThis.creditRefundQAError);
  assert.equal(await page.evaluate(() => globalThis.creditRefundQAError), undefined);
  const read = () => page.evaluate(() => globalThis.creditRefundQA.readEvidence());
  const api = (method, args) => page.evaluate(({ method, args }) => globalThis.creditRefundQA[method](args), { method, args });
  const waitPage = async (predicate, timeoutMs = 10_000, predicateArg = undefined) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await page.evaluate(predicate, predicateArg)) return true;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
    throw new Error('QA_BROWSER_PREDICATE_TIMEOUT');
  };
  const fillReasonAndClick = async (saleId, reason, label) => {
    const panel = page.locator(`[data-qa-sale="${saleId}"]`);
    await panel.getByLabel(/Motivo de devolución o cancelación de crédito/).fill(reason);
    await panel.getByRole('button', { name: label }).click();
  };
  await page.locator('[data-qa-sale="browser-refund-sale"] h3').waitFor();
  await page.locator('[data-qa-sale="browser-prepared-sale"] h3').waitFor();
  await waitForHeld({ name: 'pos_preview_credit_allocation_refund_v1', saleId: 'browser-handoff-sale' });

  const prepared = await api('prepareRefund', {
    saleId: 'browser-prepared-sale', paymentId: 'browser-prepared-payment',
    reason: 'QA cross actor prepared confirmation', cashSessionId: 'browser-refund-cash'
  });
  assert.equal(prepared.status, 'PREPARED');
  const actorB = await api('switchToB');
  assert.equal(actorB.actorId, '00000000-0000-0000-0000-0000000000bb');
  const adoption = await api('tryExecuteRefund', {
    saleId: 'browser-prepared-sale', paymentId: 'browser-prepared-payment',
    reason: 'QA cross actor prepared confirmation', cashSessionId: 'browser-refund-cash'
  });
  assert.equal(adoption.error, 'FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
  const stalePreviewCalls = await control({ action: 'calls' });
  assert.equal(stalePreviewCalls.calls.filter((call) => call.name === 'pos_execute_financial_operation_v2').length, 0);
  await control({ action: 'release', name: 'pos_preview_credit_allocation_refund_v1', saleId: 'browser-handoff-sale', mode: 'deliver' });
  await page.waitForTimeout(250);
  const stalePreview = await read();
  assert.equal(stalePreview.activeComponents.find((entry) => entry.saleId === 'browser-handoff-sale').visible, false);
  evidence.steps.push({ name: 'stale preview and prepared owner', status: 'PASS', prepared, adoption, stalePreview });

  await api('switchToA');
  await page.locator('[data-qa-sale="browser-refund-sale"] button').first().waitFor();
  await page.waitForFunction(() => document.querySelector('[data-qa-sale="browser-refund-sale"]')?.textContent.includes('browser-refund-cash'));
  pgQuery(`begin;
    insert into private.pos_fin01_admissions_v2 values (pg_current_xact_id(),'00000000-0000-0000-0000-000000000001',1);
    update public.pos_cash_sessions set status='closed', closed_at=now() where id='browser-refund-cash' and status='open';
    insert into public.pos_cash_sessions(id,license_id,device_id,actor_key,status,cash_station_id,responsible_name,device_role,opening_amount,expected_cash_total)
      values ('browser-refund-cash-rollover','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000000a','admin:00000000-0000-0000-0000-0000000000aa','open','lab-station-a','Synthetic admin','admin',100,100);
    delete from private.pos_fin01_admissions_v2 where transaction_id=pg_current_xact_id() and license_id='00000000-0000-0000-0000-000000000001';
    commit;`);
  await fillReasonAndClick('browser-refund-sale', 'QA allocation refund after cash rollover', 'Confirmar devolución de $30.00');
  await page.getByRole('alert').filter({ hasText: 'CASH_SESSION_STATION_MISMATCH' }).waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('[data-qa-sale="browser-refund-sale"]')?.textContent.includes('browser-refund-cash-rollover'));
  const afterRollover = await page.locator('[data-qa-sale="browser-refund-sale"]').innerText();
  assert.ok(afterRollover.includes('browser-refund-cash-rollover'));
  evidence.steps.push({ name: 'stale cash session confirmation rejected before dispatch', status: 'PASS', text: afterRollover });

  const refundReason = 'QA allocation refund after cash rollover';
  await control({ action: 'armHold', name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale', mode: 'drop' });
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'drop' });
  await fillReasonAndClick('browser-refund-sale', refundReason, 'Confirmar devolución de $30.00');
  const refundDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund' });
  evidence.steps.push({ name: 'refund dispatch reached PostgreSQL', dispatch: {
    name: refundDispatch.name, actorKey: refundDispatch.actorKey, saleId: refundDispatch.saleId,
    operationType: refundDispatch.operationType, idempotencyKey: refundDispatch.idempotencyKey,
    requestHash: refundDispatch.requestHash
  } });
  const refundCommitted = psqlJson(`select jsonb_build_object(
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-refund-sale' and canonical_request->>'reason'='QA allocation refund after cash rollover'),
    'stock',(select stock from public.pos_products where id='browser-refund-product'),
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'))::text`);
  assert.equal(refundCommitted.operation_count, 1);
  assert.equal(refundCommitted.refund_count, 1);
  assert.equal(refundCommitted.stock, 18);
  assert.equal(refundCommitted.cash, 70);
  await control({ action: 'release', name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'drop' });
  await waitForHeld({ name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale' });
  await control({ action: 'release', name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale', mode: 'drop' });
  await waitPage((expectedKey) => {
    const failures = globalThis.creditRefundQA?.getRpcFailures() || [];
    return failures.some((item) => item.name === 'pos_execute_financial_operation_v2'
      && item.idempotencyKey === expectedKey)
      && failures.some((item) => item.name === 'pos_get_financial_operation_receipt_v2'
        && item.idempotencyKey === expectedKey);
  }, 10_000, refundDispatch.idempotencyKey);
  await waitForBrowserRequestFailure(refundDispatch.idempotencyKey);
  const lostRefundState = await read();
  const pendingRefundIntent = lostRefundState.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-refund-sale');
  assert.equal(pendingRefundIntent.status, 'PENDING_RECEIPT');
  assert.notEqual(pendingRefundIntent.projectionStatus, 'APPLIED');
  assert.equal(pendingRefundIntent.dispatchAttemptCount, 1);
  evidence.steps.push({ name: 'browser observed lost allocation response', failures: await page.evaluate(() => globalThis.creditRefundQA.getRpcFailures()) });
  await page.reload();
  await page.waitForFunction(() => globalThis.creditRefundQA || globalThis.creditRefundQAError);
  assert.equal(await page.evaluate(() => globalThis.creditRefundQAError), undefined);
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt_v2', idempotencyKey: pendingRefundIntent.idempotencyKey }, 2);
  await waitPage(async () => {
    const state = await globalThis.creditRefundQA.readEvidence();
    const row = state.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-refund-sale');
    return row?.status === 'COMPLETED' && row?.projectionStatus === 'APPLIED' && row?.lastReceiptStatus === 'COMPLETED';
  }, 15_000);
  const afterRefundRecovery = await read();
  const refundIntent = afterRefundRecovery.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-refund-sale');
  assert.equal(refundIntent.dispatchAttemptCount, 1);
  assert.equal(refundIntent.lastReceiptStatus, 'COMPLETED');
  await page.locator('[data-qa-sale="browser-refund-sale"]')
    .getByText(new RegExp(`Recibo .* · Abono ${refundIntent.paymentId} · \\$30\\.00`)).waitFor();
  await page.locator('[data-qa-sale="browser-refund-sale"] button').filter({ hasText: 'Confirmar cancelación de crédito' }).waitFor();
  evidence.steps.push({ name: 'lost allocation refund response and receipt recovery', status: 'PASS', committed: refundCommitted, recovered: refundIntent });

  const cancelReason = 'QA cancel after recovered allocation refund';
  await control({ action: 'armHold', name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale', mode: 'drop' });
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded', mode: 'drop' });
  await fillReasonAndClick('browser-refund-sale', cancelReason, 'Confirmar cancelación de crédito y devolver $20.00');
  const cancelDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded' });
  const cancelCommitted = psqlJson(`select jsonb_build_object(
    'stock',(select stock from public.pos_products where id='browser-refund-product'),
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'cancel_receipts',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and metadata->>'credit_cancel_refund_version'='1' and type='CANCEL_PAYMENT'),
    'status',(select status from public.pos_sales where id='browser-refund-sale'))::text`);
  assert.equal(cancelCommitted.stock, 19);
  assert.equal(cancelCommitted.cash, 50);
  assert.equal(cancelCommitted.cancel_receipts, 1);
  assert.equal(cancelCommitted.status, 'cancelled');
  await control({ action: 'release', name: 'pos_execute_financial_operation_v2', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded', mode: 'drop' });
  await waitForHeld({ name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale' });
  await control({ action: 'release', name: 'pos_get_financial_operation_receipt_v2', saleId: 'browser-refund-sale', mode: 'drop' });
  await waitPage((expectedKey) => {
    const failures = globalThis.creditRefundQA?.getRpcFailures() || [];
    return failures.some((item) => item.name === 'pos_execute_financial_operation_v2'
      && item.idempotencyKey === expectedKey)
      && failures.some((item) => item.name === 'pos_get_financial_operation_receipt_v2'
        && item.idempotencyKey === expectedKey);
  }, 10_000, cancelDispatch.idempotencyKey);
  await waitForBrowserRequestFailure(cancelDispatch.idempotencyKey);
  const lostCancelState = await read();
  const pendingCancelIntent = lostCancelState.intents.find((intent) => intent.operationType === 'sale.credit_cancel_refunded' && intent.saleId === 'browser-refund-sale');
  assert.equal(pendingCancelIntent.status, 'PENDING_RECEIPT');
  assert.notEqual(pendingCancelIntent.projectionStatus, 'APPLIED');
  assert.equal(pendingCancelIntent.dispatchAttemptCount, 1);
  evidence.steps.push({ name: 'browser observed lost cancel response', failures: await page.evaluate(() => globalThis.creditRefundQA.getRpcFailures()) });
  await page.reload();
  await page.waitForFunction(() => globalThis.creditRefundQA || globalThis.creditRefundQAError);
  assert.equal(await page.evaluate(() => globalThis.creditRefundQAError), undefined);
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt_v2', idempotencyKey: pendingCancelIntent.idempotencyKey }, 2);
  await waitPage(async () => {
    const state = await globalThis.creditRefundQA.readEvidence();
    const row = state.intents.find((intent) => intent.operationType === 'sale.credit_cancel_refunded' && intent.saleId === 'browser-refund-sale');
    return row?.status === 'COMPLETED' && row?.projectionStatus === 'APPLIED' && row?.lastReceiptStatus === 'COMPLETED';
  }, 15_000);
  const afterCancelRecovery = await read();
  const cancelIntent = afterCancelRecovery.intents.find((intent) => intent.operationType === 'sale.credit_cancel_refunded' && intent.saleId === 'browser-refund-sale');
  assert.equal(cancelIntent.dispatchAttemptCount, 1);
  assert.equal(cancelIntent.lastReceiptStatus, 'COMPLETED');
  const cancelComponent = afterCancelRecovery.activeComponents.find((entry) => entry.saleId === 'browser-refund-sale');
  assert.equal(cancelComponent.visible, false);
  evidence.steps.push({ name: 'lost cancel response recovered despite unavailable sale preview', status: 'PASS', committed: cancelCommitted, recovered: cancelIntent, component: cancelComponent });

  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v2', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await fillReasonAndClick('browser-handoff-sale', 'QA actor handoff refund', 'Confirmar devolución de $5.00');
  await waitForHeld({ name: 'pos_execute_financial_operation_v2', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund' });
  const handoffCommitted = psqlJson(`select jsonb_build_object(
    'stock',(select stock from public.pos_products where id='browser-handoff-product'),
    'refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-handoff-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-handoff-sale'))::text`);
  assert.equal(handoffCommitted.refund_count, 1);
  await api('switchToB');
  await control({ action: 'release', name: 'pos_execute_financial_operation_v2', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await page.waitForTimeout(350);
  const whileB = await read();
  const handoffIntentB = whileB.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-handoff-sale');
  assert.ok(['DISPATCHING', 'PENDING_RECEIPT'].includes(handoffIntentB.status));
  assert.notEqual(handoffIntentB.projectionStatus, 'APPLIED');
  const bRecovery = await api('recover');
  assert.deepEqual(bRecovery.results, []);
  const forbiddenAdoption = await api('tryExecuteRefund', {
    saleId: 'browser-handoff-sale', paymentId: JSON.parse(handoffIntentB.idempotencyKey)[2],
    reason: 'QA actor handoff refund', cashSessionId: 'browser-refund-cash-rollover'
  });
  assert.equal(forbiddenAdoption.error, 'FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
  await api('switchToA');
  const staleDispatchLeaseUntil = new Date(handoffIntentB.recoveryLeaseUntil).getTime();
  await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.max(0, staleDispatchLeaseUntil - Date.now() + 100)));
  const recoveryByA = await api('recover');
  assert.ok(recoveryByA.results.some((item) => item.intentId === handoffIntentB.id));
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt_v2', idempotencyKey: handoffIntentB.idempotencyKey }, 1);
  await waitPage(async () => {
    const state = await globalThis.creditRefundQA.readEvidence();
    const row = state.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-handoff-sale');
    return row?.status === 'COMPLETED' && row?.projectionStatus === 'APPLIED' && row?.lastReceiptStatus === 'COMPLETED';
  }, 15_000);
  const afterHandoffRecovery = await read();
  const handoffIntentA = afterHandoffRecovery.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-handoff-sale');
  assert.equal(handoffIntentA.originActorKey, 'admin:00000000-0000-0000-0000-0000000000aa');
  assert.equal(handoffIntentA.dispatchAttemptCount, 1);
  const allCalls = (await control({ action: 'calls' })).calls;
  assert.equal(allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2' && call.saleId === 'browser-refund-sale').length, 2);
  assert.equal(allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2' && call.saleId === 'browser-handoff-sale').length, 1);
  assert.equal(allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v2' && call.saleId === 'browser-prepared-sale').length, 0);
  const finalDatabase = psqlJson(`select jsonb_build_object(
    'target_status',(select status from public.pos_sales where id='browser-refund-sale'),
    'target_stock',(select stock from public.pos_products where id='browser-refund-product'),
    'sibling_status',(select status from public.pos_sales where id='browser-refund-sister'),
    'sibling_balance',(private.pos_sale_to_jsonb((select s from public.pos_sales s where id='browser-refund-sister'))->>'current_balance_due')::numeric,
    'target_allocation_refunds',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'target_cancel_payments',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and metadata->>'credit_cancel_refund_version'='1' and type='CANCEL_PAYMENT'),
    'old_cash',(select to_jsonb(s) from public.pos_cash_sessions s where id='lab-cash-a'),
    'current_cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'handoff_stock',(select stock from public.pos_products where id='browser-handoff-product'),
    'target_financial_operations',(select count(*) from public.pos_financial_operations where operation_type in ('customer.allocation_refund','sale.credit_cancel_refunded') and canonical_request->>'sale_id'='browser-refund-sale' and status='completed'),
    'handoff_financial_operations',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-handoff-sale' and status='completed'))::text`);
  assert.equal(finalDatabase.target_status, 'cancelled');
  assert.equal(finalDatabase.target_stock, 19);
  assert.equal(finalDatabase.sibling_status, 'closed');
  assert.equal(finalDatabase.sibling_balance, 60);
  assert.equal(finalDatabase.target_allocation_refunds, 1);
  assert.equal(finalDatabase.target_cancel_payments, 1);
  assert.deepEqual(finalDatabase.old_cash, historicalCashBefore);
  assert.equal(finalDatabase.current_cash, 45);
  assert.equal(finalDatabase.handoff_stock, 9);
  assert.equal(finalDatabase.target_financial_operations, 2);
  assert.equal(finalDatabase.handoff_financial_operations, 1);
  evidence.steps.push({ name: 'late response fenced across actor handoff', status: 'PASS', committed: handoffCommitted, underB: handoffIntentB, bAdoption: forbiddenAdoption, recoveredByA: handoffIntentA });
  evidence.browserTransportFailures = browserNetworkEvents
    .filter((event) => event.kind === 'requestfailed')
    .map(({ error, rpc }) => ({ error, rpc }));
  evidence.database = finalDatabase;
  evidence.calls = allCalls;
  evidence.status = 'PASS';
  await writeFile(join(output, 'credit-refund-browser-evidence.json'), JSON.stringify(evidence, null, 2));
  await context.close();
} catch (error) {
  evidence.status = 'FAIL';
  evidence.error = String(error?.stack || error);
  evidence.calls = rpcCalls;
  evidence.held = heldResponses.map((item) => ({ ...item.call, released: item.released, mode: item.mode }));
  evidence.responseEvents = responseEvents;
  evidence.browserNetworkEvents = browserNetworkEvents;
  try {
    evidence.browserState = await browser?.contexts()[0]?.pages()[0]?.evaluate(async () => {
      const state = await globalThis.creditRefundQA?.readEvidence();
      return {
        rpcFailures: globalThis.creditRefundQA?.getRpcFailures() || [],
        intents: (state?.intents || []).map(({ operationType, saleId, status, projectionStatus,
          dispatchAttemptCount, lastReceiptStatus }) => ({ operationType, saleId, status,
          projectionStatus, dispatchAttemptCount, lastReceiptStatus })),
        targetText: document.querySelector('[data-qa-sale="browser-refund-sale"]')?.textContent || null
      };
    });
  } catch (captureError) {
    evidence.browserStateCaptureError = String(captureError);
  }
  await writeFile(join(output, 'credit-refund-browser-evidence.json'), JSON.stringify(evidence, null, 2));
  throw error;
} finally {
  await browser?.close();
  server.close();
}
