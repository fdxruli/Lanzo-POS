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
const bridgeErrors = [];
let bridgeClosing = false;
const quote = (value) => value == null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'::text`;
const jsonb = (value) => value == null ? 'NULL' : `${quote(JSON.stringify(value))}::jsonb`;
const textArray = (values) => `ARRAY[${(values || []).map((value) => quote(value)).join(',')}]::text[]`;
const pgQuery = (sql) => execFileSync(psqlBin, ['-d', dbName, '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
  encoding: 'utf8',
  maxBuffer: 4 * 1024 * 1024
}).trim();
const psqlJson = (sql) => JSON.parse(pgQuery(sql));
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
const effectivePolicy = psqlJson(`select jsonb_build_object(
  'businessName',(select business_name from public.business_profiles where license_id='00000000-0000-0000-0000-000000000001'),
  'protocol',(select protocol from private.pos_fin01_qa_pilots_v2 where license_id='00000000-0000-0000-0000-000000000001'),
  'activatedAt',(select activated_at from private.pos_fin01_qa_pilots_v2 where license_id='00000000-0000-0000-0000-000000000001'),
  'activeV2PilotCount',(select count(*) from private.pos_fin01_qa_pilots_v2 where license_id='00000000-0000-0000-0000-000000000001' and protocol=2 and activated_at is not null))::text`);
assert.equal(effectivePolicy.protocol, 1);
assert.equal(effectivePolicy.activatedAt, null);
assert.equal(effectivePolicy.activeV2PilotCount, 0);
const rpcSql = (name, args) => {
  const auth = [quote(args.p_license_key), quote(args.p_device_fingerprint), quote(args.p_security_token), quote(args.p_staff_session_token)];
  switch (name) {
    case 'pos_preview_credit_allocation_refund_v1':
      return `select public.${name}(${[...auth, quote(args.p_sale_id)].join(',')})::text`;
    case 'pos_get_cash_station_state':
      return `select public.${name}(${auth.join(',')})::text`;
    case 'pos_fin01_sync_contract_v1':
      return `select public.${name}(${[...auth, String(args.p_requested_contract ?? 2), textArray(args.p_capabilities)].join(',')})::text`;
    case 'pos_execute_financial_operation_v1':
      return `select public.${name}(${[...auth, quote(args.p_idempotency_key), quote(args.p_request_hash), quote(args.p_operation_type), jsonb(args.p_request)].join(',')})::text`;
    case 'pos_get_financial_operation_receipt':
      return `select public.${name}(${[...auth, quote(args.p_idempotency_key), quote(args.p_request_hash)].join(',')})::text`;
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
    requestHash: args.p_request_hash || null,
    requestedContract: args.p_requested_contract ?? null,
    capabilities: args.p_capabilities || null,
    request: args.p_request || null,
    cashSessionId: args.p_request?.cash_session_id ?? null
  };
};
const writeJson = (response, status, value) => {
  // Avoid reusing an idle loopback socket across held responses and reloads.
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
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
    if (name === 'pos_fin01_sync_contract_v1') call.discovery = payload.data;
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
const hashEvidence = (dispatch, intent) => psqlJson(`select jsonb_build_object(
  'operationId',o.id,
  'idempotencyKey',o.idempotency_key,
  'internalIdempotencyKey',o.legacy_idempotency_key,
  'operationType',o.operation_type,
  'serverActorKey',o.verified_actor_key,
  'clientActorKey',${quote(dispatch.actorKey)},
  'intentActorKey',${quote(intent.originActorKey)},
  'serverCashSessionId',o.verified_cash_session_id,
  'clientCashSessionId',${quote(dispatch.cashSessionId)},
  'intentCashSessionId',${quote(intent.cashSessionId)},
  'serverCashStationId',o.verified_cash_station_id,
  'intentCashStationId',${quote(intent.cashStationId)},
  'serverRequestHash',o.request_hash,
  'clientRequestHash',${quote(dispatch.requestHash)},
  'intentRequestHash',${quote(intent.requestHash)},
  'serverCanonicalRequest',o.canonical_request,
  'clientCanonicalRequest',${jsonb(intent.canonicalRequest)},
  'transmittedRequest',${jsonb(dispatch.request)},
  'serverCanonicalFromPayload',private.canonical_financial_request_v1(o.operation_type,${jsonb(dispatch.request)}),
  'canonicalMatchesClient',o.canonical_request=${jsonb(intent.canonicalRequest)},
  'canonicalMatchesPayload',o.canonical_request=private.canonical_financial_request_v1(o.operation_type,${jsonb(dispatch.request)}),
  'reconstructedRequestHash',private.financial_operation_hash(o.operation_type,o.canonical_request,
    o.verified_actor_key,o.verified_cash_session_id,o.verified_cash_station_id),
  'hashMatchesClient',o.request_hash=${quote(dispatch.requestHash)},
  'hashMatchesIntent',o.request_hash=${quote(intent.requestHash)},
  'hashMatchesServerReconstruction',o.request_hash=private.financial_operation_hash(o.operation_type,o.canonical_request,
    o.verified_actor_key,o.verified_cash_session_id,o.verified_cash_station_id),
  'actorMatchesClient',o.verified_actor_key=${quote(dispatch.actorKey)},
  'actorMatchesIntent',o.verified_actor_key=${quote(intent.originActorKey)},
  'cashSessionMatchesClient',o.verified_cash_session_id is not distinct from ${quote(dispatch.cashSessionId)},
  'cashSessionMatchesIntent',o.verified_cash_session_id is not distinct from ${quote(intent.cashSessionId)},
  'stationMatchesIntent',o.verified_cash_station_id is not distinct from ${quote(intent.cashStationId)},
  'operationIdentityMatches',o.operation_type=${quote(dispatch.operationType)}
    and o.idempotency_key=${quote(dispatch.idempotencyKey)},
  'oneOperationForKey',(select count(*)=1 from public.pos_financial_operations same_key
    where same_key.license_id=o.license_id and same_key.idempotency_key=o.idempotency_key)
)::text from public.pos_financial_operations o where o.idempotency_key=${quote(dispatch.idempotencyKey)}`);
const assertHashEvidence = (dispatch, intent) => {
  const actual = hashEvidence(dispatch, intent);
  for (const key of [
    'canonicalMatchesClient', 'canonicalMatchesPayload', 'hashMatchesClient', 'hashMatchesIntent',
    'hashMatchesServerReconstruction', 'actorMatchesClient', 'actorMatchesIntent',
    'cashSessionMatchesClient', 'cashSessionMatchesIntent', 'stationMatchesIntent',
    'operationIdentityMatches', 'oneOperationForKey'
  ]) assert.equal(actual[key], true, `${key}: ${JSON.stringify(actual)}`);
  return actual;
};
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
    const body = route.request().postDataJSON();
    try {
      // Never replay a financial POST in the bridge. Only the client may
      // recover the original intent using its durable key and receipt.
      const response = await route.fetch({ maxRetries: 0 });
      if (response.status() === 502) {
        await route.abort('failed');
        return;
      }
      await route.fulfill({ response });
    } catch (error) {
      // A closing page/context may reject an outstanding route. Preserve
      // evidence for active failures instead of crashing the runner before
      // the scenario can capture the original assertion and database state.
      if (!bridgeClosing && !page.isClosed()) {
        bridgeErrors.push({ rpc: safeCall(body.name, body.args || {}, body.actorKey), error: String(error) });
      }
      await route.abort('failed').catch(abortError => {
        if (!bridgeClosing && !page.isClosed()) {
          bridgeErrors.push({ rpc: safeCall(body.name, body.args || {}, body.actorKey), error: String(abortError) });
        }
      });
    }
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
  const fillAllocationReasonAndClick = async (saleId, paymentId, reason, label) => {
    const panel = page.locator(`[data-qa-sale="${saleId}"]`);
    await panel.getByLabel(/Motivo de devolución o cancelación de crédito/).fill(reason);
    const allocation = panel.locator('li').filter({ hasText: `Abono ${paymentId}` });
    await allocation.getByRole('button', { name: label }).click();
  };
  const assertEffectiveLegacyNegotiation = async () => {
    const calls = (await control({ action: 'calls' })).calls;
    const discovery = calls.find((call) => call.name === 'pos_fin01_sync_contract_v1' && call.discovery);
    assert.ok(discovery, 'The actual authenticated FIN01 discovery call must be captured');
    assert.equal(discovery.requestedContract, 2);
    assert.deepEqual(discovery.capabilities, [
      'historical_credit_preservation_v1',
      'customer_projection_safe_apply_v1',
      'financial_operation_result_v1'
    ]);
    assert.deepEqual(discovery.discovery, {
      contract_version: 2,
      server_status: 'UPDATE_REQUIRED',
      tenant_id: '00000000-0000-0000-0000-000000000001',
      active_protocol: 1,
      reason: 'QA_PILOT_NOT_ENABLED'
    });
    return discovery.discovery;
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
  assert.equal(stalePreviewCalls.calls.filter((call) => call.name === 'pos_execute_financial_operation_v1').length, 0);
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
  const currentCashAuthority = psqlJson(`select jsonb_build_object('id',id,'status',status,'actorKey',actor_key,
    'cashStationId',cash_station_id,'expectedCash',expected_cash_total)::text
    from public.pos_cash_sessions where id='browser-refund-cash-rollover'`);
  assert.deepEqual(currentCashAuthority, {
    id: 'browser-refund-cash-rollover', status: 'open',
    actorKey: 'admin:00000000-0000-0000-0000-0000000000aa',
    cashStationId: 'lab-station-a', expectedCash: 100
  });
  const closedBrowserCash = psqlJson(`select jsonb_build_object('value',to_jsonb(s)::text)::text from public.pos_cash_sessions s where id='browser-refund-cash'`);
  assert.ok(closedBrowserCash.value.includes('"status": "closed"'));
  await fillReasonAndClick('browser-refund-sale', 'QA allocation refund after cash rollover', 'Confirmar devolución de $30.00');
  await page.getByRole('alert').filter({ hasText: 'CASH_SESSION_STATION_MISMATCH' }).waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('[data-qa-sale="browser-refund-sale"]')?.textContent.includes('browser-refund-cash-rollover'));
  const afterRollover = await page.locator('[data-qa-sale="browser-refund-sale"]').innerText();
  assert.ok(afterRollover.includes('browser-refund-cash-rollover'));
  const staleCashCalls = await control({ action: 'calls' });
  assert.equal(staleCashCalls.calls.filter((call) => call.name === 'pos_execute_financial_operation_v1').length, 0);
  evidence.steps.push({ name: 'stale cash session confirmation rejected before dispatch', status: 'PASS', text: afterRollover, currentCashAuthority, closedBrowserCash: closedBrowserCash.value });

  const refundReason = 'QA allocation refund after cash rollover';
  await control({ action: 'armHold', name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale', mode: 'drop' });
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'drop' });
  await fillReasonAndClick('browser-refund-sale', refundReason, 'Confirmar devolución de $30.00');
  const refundDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund' });
  const refundIntentAtDispatch = (await read()).intents.find((intent) => intent.idempotencyKey === refundDispatch.idempotencyKey);
  const refundHashEvidence = assertHashEvidence(refundDispatch, refundIntentAtDispatch);
  const legacyNegotiation = await assertEffectiveLegacyNegotiation();
  evidence.steps.push({ name: 'refund dispatch reached PostgreSQL', dispatch: {
    name: refundDispatch.name, actorKey: refundDispatch.actorKey, saleId: refundDispatch.saleId,
    operationType: refundDispatch.operationType, idempotencyKey: refundDispatch.idempotencyKey,
    requestHash: refundDispatch.requestHash, request: refundDispatch.request,
    cashSessionId: refundDispatch.cashSessionId
  }, legacyNegotiation, hash: refundHashEvidence });
  const refundCommitted = psqlJson(`select jsonb_build_object(
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-refund-sale' and canonical_request->>'reason'='QA allocation refund after cash rollover'),
    'stock',(select stock from public.pos_products where id='browser-refund-product'),
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'))::text`);
  assert.equal(refundCommitted.operation_count, 1);
  assert.equal(refundCommitted.refund_count, 1);
  assert.equal(refundCommitted.stock, 18);
  assert.equal(refundCommitted.cash, 70);
  await control({ action: 'release', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'drop' });
  await waitForHeld({ name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale' });
  await control({ action: 'release', name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale', mode: 'drop' });
  await waitPage((expectedKey) => {
    const failures = globalThis.creditRefundQA?.getRpcFailures() || [];
    return failures.some((item) => item.name === 'pos_execute_financial_operation_v1'
      && item.idempotencyKey === expectedKey)
      && failures.some((item) => item.name === 'pos_get_financial_operation_receipt'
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
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt', idempotencyKey: pendingRefundIntent.idempotencyKey }, 2);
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
  evidence.steps.push({ name: 'lost allocation refund response and receipt recovery', status: 'PASS', committed: refundCommitted, recovered: refundIntent });

  const distributedRefundReason = 'QA refund of distributed sixty peso allocation';
  const distributedPayment = psqlJson(`select jsonb_build_object('id', id)::text
    from public.pos_customer_ledger
    where license_id='00000000-0000-0000-0000-000000000001'
      and idempotency_key='browser-refund-distributed-payment'
      and type='PAYMENT' and deleted_at is null`);
  assert.ok(distributedPayment.id, 'The seeded distributed payment must resolve by its idempotency key');
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await fillAllocationReasonAndClick('browser-refund-sale', distributedPayment.id, distributedRefundReason, 'Confirmar devolución de $60.00');
  const distributedDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund' });
  const distributedIntent = (await read()).intents.find((intent) => intent.idempotencyKey === distributedDispatch.idempotencyKey);
  const distributedHashEvidence = assertHashEvidence(distributedDispatch, distributedIntent);
  const distributedCommitted = psqlJson(`select jsonb_build_object(
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-refund-sale' and canonical_request->>'reason'='QA refund of distributed sixty peso allocation'),
    'target_refund_sum',(select sum(amount) from public.pos_customer_ledger where sale_id='browser-refund-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'sibling_allocation',(select (a->>'amount_applied')::numeric from public.pos_customer_ledger l cross join lateral jsonb_array_elements(l.allocation_payload) a where l.idempotency_key='browser-refund-distributed-payment' and a->>'sale_id'='browser-refund-sister'),
    'sibling_refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sister' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'sibling_balance',(private.pos_sale_to_jsonb((select s from public.pos_sales s where id='browser-refund-sister'))->>'current_balance_due')::numeric,
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'))::text`);
  assert.equal(distributedCommitted.operation_count, 1);
  assert.equal(distributedCommitted.target_refund_sum, 90);
  assert.equal(distributedCommitted.sibling_allocation, 30);
  assert.equal(distributedCommitted.sibling_refund_count, 0);
  assert.equal(distributedCommitted.sibling_balance, 150);
  assert.equal(distributedCommitted.cash, 10);
  await control({ action: 'release', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await waitPage(async (expectedKey) => {
    const state = await globalThis.creditRefundQA.readEvidence();
    const row = state.intents.find((intent) => intent.idempotencyKey === expectedKey);
    return row?.status === 'COMPLETED' && row?.projectionStatus === 'APPLIED' && row?.lastReceiptStatus === 'COMPLETED';
  }, 15_000, distributedDispatch.idempotencyKey);
  const afterDistributedRefund = await read();
  const distributedRefundIntent = afterDistributedRefund.intents.find((intent) => intent.idempotencyKey === distributedDispatch.idempotencyKey);
  assert.equal(distributedRefundIntent.dispatchAttemptCount, 1);
  await page.locator('[data-qa-sale="browser-refund-sale"]')
    .getByText(new RegExp(`Recibo .* · Abono ${distributedRefundIntent.paymentId} · \\$60\\.00`)).waitFor();
  evidence.steps.push({ name: 'distributed sixty peso allocation refunded without touching sibling', status: 'PASS', committed: distributedCommitted, recovered: distributedRefundIntent, hash: distributedHashEvidence });

  const electronicAllocation = psqlJson(`select jsonb_build_object(
    'id',id,'amount',abs(amount),'method',payment_method,'cash_session_id',cash_session_id)::text
    from public.pos_customer_ledger where idempotency_key='browser-refund-electronic-payment'
      and type='PAYMENT' and deleted_at is null`);
  assert.equal(electronicAllocation.amount, 20);
  assert.equal(electronicAllocation.method, 'tarjeta');
  assert.equal(electronicAllocation.cash_session_id, null);
  const electronicBefore = psqlJson(`select jsonb_build_object(
    'saleDebt',(private.pos_sale_to_jsonb((select s from public.pos_sales s where id='browser-refund-sale'))->>'current_balance_due')::numeric,
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'))::text`);
  const electronicRefundReason = 'QA electronic twenty peso allocation refund';
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await fillAllocationReasonAndClick('browser-refund-sale', electronicAllocation.id, electronicRefundReason, 'Confirmar devolución de $20.00');
  const electronicDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund' });
  const electronicIntent = (await read()).intents.find((intent) => intent.idempotencyKey === electronicDispatch.idempotencyKey);
  const electronicHashEvidence = assertHashEvidence(electronicDispatch, electronicIntent);
  assert.equal(electronicDispatch.cashSessionId, null, 'An electronic allocation refund must not carry a physical cash session');
  const electronicCommitted = psqlJson(`select jsonb_build_object(
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund'
      and canonical_request->>'sale_id'='browser-refund-sale' and canonical_request->>'reason'=${quote(electronicRefundReason)}),
    'refund_count',(select count(*) from public.pos_customer_ledger r where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'refund_amount',(select amount from public.pos_customer_ledger r where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'refund_method',(select payment_method from public.pos_customer_ledger r where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'refund_cash_session',(select cash_session_id from public.pos_customer_ledger r where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'refund_cash_movement',(select cash_movement_id from public.pos_customer_ledger r where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'physical_refund_movements',(select count(*) from public.pos_cash_movements m join public.pos_customer_ledger r
      on r.license_id=m.license_id and r.id=m.customer_ledger_id where r.sale_id='browser-refund-sale'
      and r.reference_type='credit_allocation_refund_v1' and r.type='CANCEL_PAYMENT'
      and r.reference_id=${quote(electronicAllocation.id)}),
    'saleDebt',(private.pos_sale_to_jsonb((select s from public.pos_sales s where id='browser-refund-sale'))->>'current_balance_due')::numeric,
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'))::text`);
  assert.equal(electronicCommitted.operation_count, 1);
  assert.equal(electronicCommitted.refund_count, 1);
  assert.equal(electronicCommitted.refund_amount, 20);
  assert.equal(electronicCommitted.refund_method, 'tarjeta');
  assert.equal(electronicCommitted.refund_cash_session, null);
  assert.equal(electronicCommitted.refund_cash_movement, null);
  assert.equal(electronicCommitted.physical_refund_movements, 0);
  assert.equal(electronicCommitted.saleDebt, electronicBefore.saleDebt + 20);
  assert.equal(electronicCommitted.cash, electronicBefore.cash);
  await control({ action: 'release', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await waitPage(async (expectedKey) => {
    const state = await globalThis.creditRefundQA.readEvidence();
    const row = state.intents.find((intent) => intent.idempotencyKey === expectedKey);
    return row?.status === 'COMPLETED' && row?.projectionStatus === 'APPLIED' && row?.lastReceiptStatus === 'COMPLETED';
  }, 15_000, electronicDispatch.idempotencyKey);
  const afterElectronicRefund = await read();
  const electronicRefundIntent = afterElectronicRefund.intents.find((intent) => intent.idempotencyKey === electronicDispatch.idempotencyKey);
  assert.equal(electronicRefundIntent.dispatchAttemptCount, 1);
  assert.equal(electronicRefundIntent.lastReceiptStatus, 'COMPLETED');
  await page.locator('[data-qa-sale="browser-refund-sale"]')
    .getByText(new RegExp(`Recibo .* · Abono ${electronicRefundIntent.paymentId} · \\$20\\.00`)).waitFor();
  await page.locator('[data-qa-sale="browser-refund-sale"] button').filter({ hasText: 'Confirmar cancelación de crédito' }).waitFor();
  evidence.steps.push({ name: 'electronic twenty peso allocation refund preserves method and produces no cash movement', status: 'PASS', committed: electronicCommitted, recovered: electronicRefundIntent, hash: electronicHashEvidence });

  const cancelReason = 'QA cancel after recovered allocation refund';
  await control({ action: 'armHold', name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale', mode: 'drop' });
  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded', mode: 'drop' });
  await fillReasonAndClick('browser-refund-sale', cancelReason, 'Confirmar cancelación de crédito y devolver $20.00');
  const cancelDispatch = await waitForHeld({ name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded' });
  const cancelIntentAtDispatch = (await read()).intents.find((intent) => intent.idempotencyKey === cancelDispatch.idempotencyKey);
  const cancelHashEvidence = assertHashEvidence(cancelDispatch, cancelIntentAtDispatch);
  assert.equal(cancelDispatch.cashSessionId, null, 'The electronic cancellation refund must have no physical cash session');
  const cancelCommitted = psqlJson(`select jsonb_build_object(
    'stock',(select stock from public.pos_products where id='browser-refund-product'),
    'cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'cancel_receipts',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and metadata->>'credit_cancel_refund_version'='1' and type='CANCEL_PAYMENT'),
    'status',(select status from public.pos_sales where id='browser-refund-sale'))::text`);
  assert.equal(cancelCommitted.stock, 19);
  assert.equal(cancelCommitted.cash, 10);
  assert.equal(cancelCommitted.cancel_receipts, 1);
  assert.equal(cancelCommitted.status, 'cancelled');
  await control({ action: 'release', name: 'pos_execute_financial_operation_v1', saleId: 'browser-refund-sale', operationType: 'sale.credit_cancel_refunded', mode: 'drop' });
  await waitForHeld({ name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale' });
  await control({ action: 'release', name: 'pos_get_financial_operation_receipt', saleId: 'browser-refund-sale', mode: 'drop' });
  await waitPage((expectedKey) => {
    const failures = globalThis.creditRefundQA?.getRpcFailures() || [];
    return failures.some((item) => item.name === 'pos_execute_financial_operation_v1'
      && item.idempotencyKey === expectedKey)
      && failures.some((item) => item.name === 'pos_get_financial_operation_receipt'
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
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt', idempotencyKey: pendingCancelIntent.idempotencyKey }, 2);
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
  evidence.steps.push({ name: 'lost electronic cancel response recovered with versioned cancellation', status: 'PASS', committed: cancelCommitted, recovered: cancelIntent, component: cancelComponent, hash: cancelHashEvidence });

  await control({ action: 'armHold', name: 'pos_execute_financial_operation_v1', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await fillReasonAndClick('browser-handoff-sale', 'QA actor handoff refund', 'Confirmar devolución de $5.00');
  await waitForHeld({ name: 'pos_execute_financial_operation_v1', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund' });
  const handoffCommitted = psqlJson(`select jsonb_build_object(
    'stock',(select stock from public.pos_products where id='browser-handoff-product'),
    'refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-handoff-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'operation_count',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-handoff-sale'))::text`);
  assert.equal(handoffCommitted.refund_count, 1);
  await api('switchToB');
  await control({ action: 'release', name: 'pos_execute_financial_operation_v1', saleId: 'browser-handoff-sale', operationType: 'customer.allocation_refund', mode: 'deliver' });
  await page.waitForTimeout(350);
  const whileB = await read();
  const handoffIntentB = whileB.intents.find((intent) => intent.operationType === 'customer.allocation_refund' && intent.saleId === 'browser-handoff-sale');
  assert.ok(['DISPATCHING', 'PENDING_RECEIPT'].includes(handoffIntentB.status));
  assert.notEqual(handoffIntentB.projectionStatus, 'APPLIED');
  const bRecovery = await api('recover');
  assert.deepEqual(bRecovery.results, [], `Actor B must not recover Actor A's intent: ${JSON.stringify({
    recovery: bRecovery,
    cashAuthority: await api('getCashAuthority')
  })}`);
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
  await waitForRpcCount({ name: 'pos_get_financial_operation_receipt', idempotencyKey: handoffIntentB.idempotencyKey }, 1);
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
  const targetDispatches = allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v1' && call.saleId === 'browser-refund-sale');
  assert.equal(targetDispatches.length, 4);
  assert.equal(targetDispatches.filter((call) => call.operationType === 'customer.allocation_refund').length, 3);
  assert.equal(targetDispatches.filter((call) => call.operationType === 'sale.credit_cancel_refunded').length, 1);
  assert.equal(targetDispatches.filter((call) => call.idempotencyKey === electronicDispatch.idempotencyKey).length, 1);
  assert.equal(new Set(targetDispatches.map((call) => call.idempotencyKey)).size, 4);
  assert.equal(allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v1' && call.saleId === 'browser-handoff-sale').length, 1);
  assert.equal(allCalls.filter((call) => call.name === 'pos_execute_financial_operation_v1' && call.saleId === 'browser-prepared-sale').length, 0);
  assert.equal(allCalls.filter((call) => /pos_execute_financial_operation_v2|pos_get_financial_operation_receipt_v2/.test(call.name)).length, 0);
  const finalDatabase = psqlJson(`select jsonb_build_object(
    'target_status',(select status from public.pos_sales where id='browser-refund-sale'),
    'target_stock',(select stock from public.pos_products where id='browser-refund-product'),
    'sibling_status',(select status from public.pos_sales where id='browser-refund-sister'),
    'sibling_balance',(private.pos_sale_to_jsonb((select s from public.pos_sales s where id='browser-refund-sister'))->>'current_balance_due')::numeric,
    'sibling_distributed_allocation',(select a->>'amount_applied' from public.pos_customer_ledger l cross join lateral jsonb_array_elements(l.allocation_payload) a where l.idempotency_key='browser-refund-distributed-payment' and a->>'sale_id'='browser-refund-sister'),
    'sibling_refund_count',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sister' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'target_allocation_refunds',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and reference_type='credit_allocation_refund_v1' and type='CANCEL_PAYMENT'),
    'target_cancel_payments',(select count(*) from public.pos_customer_ledger where sale_id='browser-refund-sale' and metadata->>'credit_cancel_refund_version'='1' and type='CANCEL_PAYMENT'),
    'old_cash',(select to_jsonb(s) from public.pos_cash_sessions s where id='lab-cash-a'),
    'closed_browser_cash',(select to_jsonb(s)::text from public.pos_cash_sessions s where id='browser-refund-cash'),
    'current_cash',(select expected_cash_total from public.pos_cash_sessions where id='browser-refund-cash-rollover'),
    'handoff_stock',(select stock from public.pos_products where id='browser-handoff-product'),
    'target_financial_operations',(select count(*) from public.pos_financial_operations where operation_type in ('customer.allocation_refund','sale.credit_cancel_refunded') and canonical_request->>'sale_id'='browser-refund-sale' and status='completed'),
    'handoff_financial_operations',(select count(*) from public.pos_financial_operations where operation_type='customer.allocation_refund' and canonical_request->>'sale_id'='browser-handoff-sale' and status='completed'))::text`);
  assert.equal(finalDatabase.target_status, 'cancelled');
  assert.equal(finalDatabase.target_stock, 19);
  assert.equal(finalDatabase.sibling_status, 'closed');
  assert.equal(finalDatabase.sibling_balance, 150);
  assert.equal(Number(finalDatabase.sibling_distributed_allocation), 30);
  assert.equal(finalDatabase.sibling_refund_count, 0);
  assert.equal(finalDatabase.target_allocation_refunds, 3);
  assert.equal(finalDatabase.target_cancel_payments, 1);
  assert.deepEqual(finalDatabase.old_cash, historicalCashBefore);
  assert.deepEqual(finalDatabase.closed_browser_cash, closedBrowserCash.value);
  assert.equal(finalDatabase.current_cash, 5);
  assert.equal(finalDatabase.handoff_stock, 9);
  assert.equal(finalDatabase.target_financial_operations, 4);
  assert.equal(finalDatabase.handoff_financial_operations, 1);
  evidence.steps.push({ name: 'late response fenced across actor handoff', status: 'PASS', committed: handoffCommitted, underB: handoffIntentB, bAdoption: forbiddenAdoption, recoveredByA: handoffIntentA });
  evidence.browserTransportFailures = browserNetworkEvents
    .filter((event) => event.kind === 'requestfailed')
    .map(({ error, rpc }) => ({ error, rpc }));
  // Drain active handlers while the server is still listening. Unexpected
  // active bridge errors remain a hard failure, not a tolerated retry.
  await page.unrouteAll({ behavior: 'wait' });
  evidence.bridgeErrors = bridgeErrors;
  assert.deepEqual(bridgeErrors, []);
  evidence.database = finalDatabase;
  evidence.effectivePolicy = effectivePolicy;
  evidence.calls = allCalls;
  evidence.status = 'PASS';
  await writeFile(join(output, 'credit-refund-browser-evidence.json'), JSON.stringify(evidence, null, 2));
  bridgeClosing = true;
  await context.close();
} catch (error) {
  evidence.status = 'FAIL';
  evidence.bridgeErrors = bridgeErrors;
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
  bridgeClosing = true;
  await browser?.close();
  server.close();
}
