import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';

// Reuse the canonical station from the synthetic fixture for the shared device.
// This seed runs before pilot enrollment on a new disposable clone only.
export function prepareTerminal(psql) {
  assert.match(psql(['-c', 'show server_version']), /^17\./);
  psql([
    '-c',
    ` update public.pos_cash_sessions set status='closed',closed_at=now() where device_id='00000000-0000-0000-0000-00000000000b' and status='open';
 update public.pos_cash_station_bindings set status='retired' where device_id='00000000-0000-0000-0000-00000000000b' and status='active';
 update public.pos_cash_station_bindings set device_id='00000000-0000-0000-0000-00000000000b' where cash_station_id='cash_station_device_00000000-0000-4000-8000-0000000000a1';
`,
  ]);
}

export async function run({ psql, rpcSql, sqlQuote: q, output }) {
  const sql = (s) => psql(['-c', s]);
  const pass = randomUUID();
  const cashierNames = { a: 'cashiera-' + randomUUID().slice(0, 8), b: 'cashierb-' + randomUUID().slice(0, 8) };
  const migration = (path) => readFile('supabase/migrations/' + path + '.sql', 'utf8');
  const install = async (path, name) => {
    const src = await migration(path);
    const start = src.search(new RegExp('create or replace function ' + name + '\\(', 'i'));
    assert.ok(start >= 0, name);
    const fn = src.slice(start).match(/^[\s\S]*?as (\$\w*\$)[\s\S]*?\1;/i);
    assert.ok(fn, name);
    sql(name.endsWith('unlimited') ? fn[0].replace(/\s+/g, ' ') : fn[0]);
  };
  await install('20260616201029_private_license_broadcast_realtime', 'private.generate_license_realtime_topic');
  await install('20260818164207_shared_terminal_device_actor_auth', 'public.staff_login_on_device_unlimited');
  await install('20260617060812_phase1_device_roles_and_staff_users', 'public.staff_logout_session');
  await install('20260629164304_fase_6h_7_4_peak_pro_performance', 'public.verify_staff_session');
  sql(await migration('20260818234329_shared_terminal_staff_occupancy_fix'));
  sql(
    `create schema realtime; create function realtime.send(jsonb,text,text,boolean) returns void language sql as $$ select pg_notify('r15', $1::text) $$`,
  );
  sql(`create table public.license_usage_logs (license_id uuid,device_fingerprint text,action text,metadata jsonb);
 update public.licenses set max_devices=5, features=features||'{"staff_roles":true}' where license_key='lab-license-a';
 update public.plans set code='pro_monthly' where code='qa_real_lab';
 update public.license_devices set device_mode='shared' where device_fingerprint='lab-device-b';
 insert into public.license_staff_users(license_id,username,display_name,password_hash,permissions)
 select id,u,u,extensions.crypt(${q(pass)},extensions.gen_salt('bf')), '{"pos":true,"cash_register":true,"products":true}'::jsonb
 from public.licenses cross join unnest(array[${q(cashierNames.a)},${q(cashierNames.b)}]) u where license_key='lab-license-a';`);
  const recovery = process.env.DIRECT_RECOVERY === 'true';
  const automaticRecovery = process.env.DIRECT_AUTOMATIC === 'true';
  const automaticInterrupt = process.env.DIRECT_AUTOMATIC_INTERRUPT === 'true';
  const rollbackResponseLost = process.env.DIRECT_ROLLBACK_RESPONSE_LOST === 'true';
  const multiWindow = process.env.DIRECT_MULTI_WINDOW === 'true';
  const preFinancialInterrupt = process.env.DIRECT_PRE_FIN01_INTERRUPT === 'true';
  const testPrice = automaticRecovery || automaticInterrupt || rollbackResponseLost || preFinancialInterrupt ? 100 : 10;
  assert.ok([automaticRecovery, automaticInterrupt, rollbackResponseLost, preFinancialInterrupt].filter(Boolean).length <= 1);
  assert.ok(!(automaticRecovery || automaticInterrupt) || recovery);
  assert.ok(!rollbackResponseLost || recovery, 'the rollback response-loss case requires recovery mode');
  assert.ok(!multiWindow || automaticRecovery, 'The two-window case requires passive recovery');
  assert.ok(recovery || process.env.DIRECT_INTERRUPT !== 'true');
  let verifying = false;
  const calls = [];
  const admissionEvents = [];
  let version = 'A';
  const gates = new Map();
  const arm = (key, { repeat = false } = {}) => {
    const gate = Promise.withResolvers();
    gate.repeat = repeat;
    gates.set(key, gate);
    return gate;
  };
  const hold = async (key) => {
    const gate = gates.get(key);
    if (gate) {
      if (!gate.repeat) gates.delete(key);
      gate.held = true;
      await gate.promise;
      if (gate.repeat && gates.get(key) === gate) gates.delete(key);
    }
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (
      req.headers.host !== server.address().address + ':' + server.address().port ||
      (req.method === 'POST' && req.headers.origin !== origin)
    )
      return res.writeHead(403).end();
    if (url.pathname === '/projection') {
      admissionEvents.push({ stage: 'project', at: Date.now() });
      await hold('projection');
      return res.end('ok');
    }
    if (url.pathname === '/admission') {
      admissionEvents.push({ stage: url.searchParams.get('stage'), found: url.searchParams.get('found') === '1',
        orderId: url.searchParams.get('order') || null, at: Date.now() });
      return res.end('ok');
    }
    if (req.method === 'POST' && url.pathname === '/qa-rpc') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { name, args: a } = JSON.parse(body);
      const call = { name, sale: a.p_request?.sale?.local_sale_id };
      const stage = call.sale
        ? 'writer'
        : name.startsWith('pos_get_financial_operation_receipt')
          ? 'receipt'
          : name === 'pos_get_cash_station_state' ? 'preIntent' : null;
      calls.push(call);
      try {
        // This fixture has the financial tables but no catalog delta RPC.
        // Mirror the PostgreSQL quantities through the catalog transport only.
        if (automaticRecovery && !multiWindow && name === 'pos_pull_product_catalog_changes') {
          const sale = calls.find(entry => entry.sale)?.sale;
          const snapshot = effects(sale || 'none', 'none');
          call.catalogStock = snapshot.stock;
          call.committed = snapshot.committed;
          return res.end(JSON.stringify({ data: { success: true, has_more: false,
            latest_change_seq: 2, products: [{ id: 'loy-r3-product-cancel', name: 'LOY R3 cancel product',
              stock: snapshot.stock, committed_stock: snapshot.committed, track_stock: true, price: testPrice,
              cost: 2, is_active: true, status: 'active', server_version: 2,
              license_id: '00000000-0000-0000-0000-000000000001', name_key: 'loy r3 cancel product',
              category_id: null, description: null, barcode: null, barcode_key: '', sku: null, sku_key: '',
              image_ref: null, image_url: null, location: null, min_stock: null, max_stock: null,
              product_type: 'sellable', sale_type: 'unit', bulk_data: null, conversion_factor: null,
              batch_management: null, recipe: null, modifiers: [], wholesale_tiers: null, prescription_type: null,
              active_substance: null, laboratory: null, laboratory_id: null, requires_prescription: false,
              presentation: null, expiration_mode: 'NONE', shelf_life_value: null, shelf_life_unit: null,
              low_stock_alert_status: null, active_stock_status: 1, deleted_at: null, metadata: {},
              created_at: '2026-12-01T00:00:00.000Z', updated_at: new Date().toISOString() }] } }));
        }
        let cmd;
        if (name === 'staff_login_on_device')
          cmd = `select public.staff_login_on_device_unlimited(${q(a.p_license_key)},${q(a.p_device_fingerprint)},${q(a.p_device_name)},${q(JSON.stringify(a.p_device_info))}::jsonb,${q(a.p_username)},${q(a.p_password)})`;
        else if (['verify_staff_session', 'staff_logout_session'].includes(name))
          cmd = `select public.${name}(${q(a.p_license_key)},${q(a.p_device_fingerprint)},${q(a.p_staff_session_token)})`;
        else cmd = rpcSql(name, a);
        const data = JSON.parse(sql(cmd));
        call.success = data.success;
        if (automaticRecovery && !multiWindow && name === 'pos_snapshot_sync_contract_v1'
            && data.reason === 'SNAPSHOT_ENDPOINT_SET_INCOMPLETE') {
          // Only the catalog transport is simulated. Preserve the real tenant and auth check.
          call.simulatedCatalogDiscovery = true;
          return res.end(JSON.stringify({ data: {
            contract_version: data.contract_version, contract_kind: data.contract_kind, tenant_id: data.tenant_id,
            server_status: 'SUPPORTED',
            capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1', 'snapshot_keyset_reference_v1'],
            endpoint_families: ['customer_directory', 'customer_credit', 'product_catalog', 'sales', 'cash_register'],
            endpoints: ['pos_pull_product_catalog_snapshot_v2', 'pos_pull_customers_snapshot_v3',
              'pos_pull_customer_credit_snapshot_v3', 'pos_pull_sales_snapshot_v2', 'pos_pull_cash_snapshot_v2']
          } }));
        }
        if (recovery && (stage === 'writer' || (stage === 'receipt' && !verifying
            && (!automaticRecovery || !multiWindow) && !automaticInterrupt && !rollbackResponseLost))) {
          call.responseSent = true;
          return res
            .writeHead(502)
            .end(JSON.stringify({ error: { code: 'ECONNRESET', message: 'Failed to fetch' } }));
        }
        await hold(stage);
        call.responseSent = true;
        return res.end(JSON.stringify({ data }));
      } catch (e) {
        const message = e.stderr?.toString().match(/ERROR:\s*([^\n]+)/)?.[1] || 'UNSUPPORTED';
        call.error = e.code;
        if (rollbackResponseLost && stage === 'writer') {
          call.responseSent = true;
          return res
            .writeHead(502)
            .end(JSON.stringify({ error: { code: 'ECONNRESET', message: 'Failed to fetch' } }));
        }
        await hold(stage);
        call.responseSent = true;
        return res.end(JSON.stringify({ error: { message, code: e.code || 'P0001', details: null } }));
      }
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname;
    if (!/^\/?(?:assets\/[\w.-]+|index\.html|sw\.js|build-info\.json)$/.test(file))
      return res.writeHead(404).end();
    try {
      const data = await readFile(join(output, version, file));
      res
        .writeHead(200, {
          'content-type':
            { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' }[
              extname(file)
            ] || 'application/octet-stream',
          'cache-control': 'no-store',
        })
        .end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(process.env.FINANCIAL_QA_PLAYWRIGHT);
  const browser = await chromium.launch({
    ...(process.env.FINANCIAL_QA_CHROMIUM ? { executablePath: process.env.FINANCIAL_QA_CHROMIUM } : {}),
    args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
  await ctx.route(
    (url) => url.origin !== origin,
    (route) => route.abort(),
  );
  let page = await ctx.newPage();
  const observeFinancialBrowserErrors = (target, label) => {
    target.on('console', message => {
      const value = message.text();
      if (/Checkout recovery|FINANCIAL|projection|Projection|TransactionInactive|Stock confirmado|catalog/i.test(value)) {
        console.log(`browser ${label} ${message.type()}: ${value.slice(0, 240)}`);
      }
    });
    target.on('pageerror', error => {
      console.log(`browser ${label} pageerror: ${error?.name || 'Error'} ${String(error?.message || '').slice(0, 180)}`);
    });
  };
  observeFinancialBrowserErrors(page, 'A');
  let navigations = 0;
  page.on('load', () => navigations++);
  const auth = [];
  page.setDefaultTimeout(20000);
  const state = (id) => page.evaluate((id) => window.qa.state(id), id);
  const stateOn = (target, id) => target.evaluate((id) => window.qa.state(id), id);
  const login = async (who, target = page) => {
    await target.waitForFunction(() => Boolean(window.qa), null, { timeout: 20000 });
    if (!(await target.locator('#pos-product-search').count())) {
      await target.fill('#staff-username', cashierNames[who]);
      await target.fill('#staff-password', pass);
      await target.getByRole('button', { name: 'Entrar', exact: true }).click();
    }
    await target.waitForSelector('#pos-product-search');
    assert.equal(await target.evaluate(() => qa.verify()), true);
    const a = await stateOn(target);
    assert.equal(a.status, 'ready');
    assert.equal(
      a.actor,
      sql(`select 'staff:'||id from license_staff_users where username=${q(cashierNames[who])}`),
    );
    auth.push({
      actor: a.actor,
      staffLogin: true,
      sessionVerified: true,
      build: await target.evaluate(() => qa.build),
    });
    if (target === page) await target.screenshot({ path: join(output, 'authenticated-' + auth.length + '.png') });
    return a.actor;
  };
  const workerBuild = (page, kind) =>
    page.evaluate(async (kind) => {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const worker = kind === 'waiting' ? registration?.waiting : navigator.serviceWorker.controller;
      if (!worker) return null;
      return new Promise((resolveBuild) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolveBuild(null), 5000);
        channel.port1.onmessage = (event) => {
          clearTimeout(timer);
          resolveBuild(event.data?.buildId || null);
        };
        worker.postMessage({ type: 'ADMIN_BUILD_INFO' }, [channel.port2]);
      });
    }, kind);
  const hasBuildVersion = (buildId, buildVersion) => (
    typeof buildId === 'string'
    && buildId.endsWith(buildVersion === 'A' ? ':2026-12-30T00:00:00.000Z' : ':2026-12-30T00:00:01.000Z')
  );
  const tenant = "'00000000-0000-0000-0000-000000000001'";
  const product = "'loy-r3-product-cancel'";
  const effects = (saleId, key) =>
    JSON.parse(
      psql([
        '-c',
        `select jsonb_build_object(
    'sales',(select count(*) from public.pos_sales where license_id=${tenant} and id=${q(saleId)}),
    'payments',(select count(*) from public.pos_sale_payments where license_id=${tenant} and sale_id=${q(saleId)}),
    'cash',(select count(*) from public.pos_cash_movements where license_id=${tenant} and sale_id=${q(saleId)}),
    'cashAmount',(select coalesce(sum(amount),0) from public.pos_cash_movements where license_id=${tenant} and sale_id=${q(saleId)}),
    'inventory',(select count(*) from public.pos_inventory_movements where license_id=${tenant} and sale_id=${q(saleId)}),
    'receipts',(select count(*) from public.pos_financial_operations where license_id=${tenant}
      and (idempotency_key=${q(key)} or canonical_request #>> '{sale,id}'=${q(saleId)})),
    'folio',(select folio from public.pos_sales where license_id=${tenant} and id=${q(saleId)}),
    'stock',(select stock from public.pos_products where license_id=${tenant} and id=${product}),
    'committed',(select committed_stock from public.pos_products where license_id=${tenant} and id=${product}))::text`,
      ]),
    );

  const evidence = [];
  const wait = async (fn, tag) => {
    for (let n = 0; n < 200; n++) {
      if (await fn()) return;
      await page.waitForTimeout(125);
    }
    throw Error(tag);
  };
  const snap = async (tag, id) => {
    const { intent, ...local } = await state(id);
    const reviewVisible =
      (await page.locator('.order-tab-name').filter({ hasText: 'En revisión' }).count()) > 0;
    const record = {
      tag,
      id,
      navigations,
      update: await page.locator('.update-controls p').innerText().catch(() => null),
      local: { ...local, reviewVisible },
      build: await workerBuild(page, 'active'),
      waiting: await workerBuild(page, 'waiting'),
      effects: effects(id, intent?.idempotencyKey),
      dispatches: calls.filter((c) => c.sale === id).length,
      ledger:
        intent &&
        Object.fromEntries(
          [
            'id',
            'requestHash',
            'idempotencyKey',
            'dispatchAttemptCount',
            'status',
            'lastReceiptStatus',
            'projectionStatus',
            'projectionErrorCode',
            'originActorKey',
            'recoveryLeaseUntil',
          ].map((k) => [k, intent[k]]),
        ),
    };
    console.log(tag, JSON.stringify(record));
    evidence.push(record);
    await page.screenshot({ path: join(output, tag + '.png') });
    return record;
  };
  const buttonFor = (target, name) => target.getByRole('button', { name, exact: true });
  const button = (name) => buttonFor(page, name);
  const fillOn = async (target) => {
    if ((await stateOn(target)).parked || !(await target.locator('#pos-product-search').isEnabled())) {
      await buttonFor(target, 'Crear nueva orden').click();
      await target.locator('.order-tab-form button[type=submit]').click();
    }
    await target.fill('#pos-product-search', 'LOY R3 cancel product');
    await target.getByRole('button', { name: new RegExp(`LOY R3 cancel product precio ${testPrice}`, 'i') }).click();
    await wait(async () => (await stateOn(target)).slots === 1, 'cart');
    return (await stateOn(target)).current;
  };
  const fill = () => fillOn(page);
  const pay = async () => {
    await button('Cobrar').click();
    await page.getByRole('button', { name: /^Exacto/ }).click();
    await button('Confirmar Pago').click();
  };
  const sale = async (tag) => {
    const id = await fill();
    const before = await snap(tag + '-before', id);
    await pay();
    await button('Ahora no').waitFor();
    const r = await snap(tag, id);
    for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts'])
      assert.equal(r.effects[field], 1, field);
    assert.equal(r.ledger.status, 'COMPLETED');
    assert.equal(r.ledger.projectionStatus, 'APPLIED');
    assert.equal(r.effects.stock, before.effects.stock - 1);
    assert.equal(r.effects.cashAmount, testPrice);
    assert.ok(r.effects.folio);
    assert.equal(r.dispatches, 1);
    await button('Ahora no').click();
  };
  let update = page.locator('.update-controls').getByRole('button', { name: 'Actualizar ahora' });
  const dismiss = async () => {
    for (const n of ['Aceptar', 'Entendido', 'Cerrar', 'Posponer actualización'])
      if (await button(n).first().isVisible())
        await button(n)
          .first()
          .click({ timeout: 1000 })
          .catch(() => {});
  };
  const check = async () => {
    version = 'B';
    await button('Buscar actualizaciones').click();
    await wait(async () => hasBuildVersion(await workerBuild(page, 'waiting'), 'B'), 'worker B');
    await update.waitFor();
  };
  const applyCheckedUpdate = async (label) => {
    const documentIsB = () => page.evaluate(() => window.qa?.build?.endsWith(':2026-12-30T00:00:01.000Z'));
    await wait(() => update.isEnabled(), `${label}: verified update is enabled`);
    await update.click();
    const needsFreshCheck = await page.waitForFunction(() => {
      const build = window.qa?.build || '';
      const message = document.querySelector('.update-controls p')?.textContent || '';
      return build.endsWith(':2026-12-30T00:00:01.000Z')
        || /El controlador cambió|Vuelve a comprobar la actualización/i.test(message);
    }, { timeout: 30000 }).then((handle) => handle.jsonValue());
    if (!needsFreshCheck) throw new Error(`${label}: update did not reach a verifiable state`);
    if (!(await documentIsB())) {
      const status = await page.locator('.update-controls p').innerText().catch(() => '');
      if (/El controlador cambió|Vuelve a comprobar la actualización/i.test(status)) {
        await dismiss();
        await button('Buscar actualizaciones').click();
        await wait(async () => {
          const active = await workerBuild(page, 'active');
          return hasBuildVersion(active, 'B')
            || (hasBuildVersion(await workerBuild(page, 'waiting'), 'B') && await update.isEnabled());
        }, `${label}: fresh controller identity is checked`);
        if (!hasBuildVersion(await workerBuild(page, 'active'), 'B')) await update.click();
      }
      await wait(async () => hasBuildVersion(await workerBuild(page, 'active'), 'B'), `${label}: worker B activates`);
      if (!(await documentIsB())) await page.reload({ waitUntil: 'domcontentloaded' });
    }
    await page.waitForFunction(() => window.qa?.build?.endsWith(':2026-12-30T00:00:01.000Z'));
    assert.ok(hasBuildVersion(await workerBuild(page, 'active'), 'B'), `${label}: active worker is B`);
  };
  const blocked = async (tag, id) => {
    const beforeLoad = navigations;
    await update.click();
    await wait(
      async () => /cobro|operación|guardando/.test(await page.locator('.update-controls p').innerText()),
      'defer',
    );
    const r = await snap(tag, id);
    assert.ok(hasBuildVersion(r.build, 'A'));
    assert.ok(hasBuildVersion(r.waiting, 'B'));
    assert.equal(navigations, beforeLoad);
    await dismiss();
  };
  try {
    if (automaticRecovery || automaticInterrupt || rollbackResponseLost || preFinancialInterrupt) {
      sql(`update public.pos_products set price=100 where license_id=${tenant} and id=${product}`);
    }
    await page.goto(origin);
    const actor = await login('a');
    await wait(async () => !!(await workerBuild(page, 'active')), 'controller');
    assert.equal(await page.evaluate(async () => (await qa.open()).success), true);
    const rejectedId = await fill(),
      rejectionMessage = 'IDEMPOTENCY_CONFLICT';
    const before = await snap('start', rejectedId);
    if (rollbackResponseLost) {
      psql([
        '-c',
        `create function private.qa_direct_rollback_lost() returns trigger language plpgsql as $qa$
        begin raise exception 'QA_ROLLBACK_RESPONSE_LOST' using errcode='P0001'; end; $qa$;
        create trigger qa_direct_rollback_lost before insert on public.pos_sales for each row
        when (new.license_id=${tenant} and (new.id=${q(rejectedId)} or new.local_sale_id=${q(rejectedId)}))
        execute function private.qa_direct_rollback_lost();`,
      ]);
    }
    if (preFinancialInterrupt) {
      const preIntentGate = arm('preIntent');
      await pay();
      await wait(() => preIntentGate.held, 'confirmed checkout paused before FIN01 creation');
      const interrupted = await state(rejectedId);
      assert.equal(interrupted.intent, undefined);
      assert.equal(interrupted.locked, true);
      await snap('pre-fin01-interrupt', rejectedId);
      await page.reload({ waitUntil: 'domcontentloaded' });
      preIntentGate.resolve();
      await login('a');
      await wait(async () => {
        const s = await state(rejectedId);
        return !s.locked && !s.intent && s.inMemory;
      }, 'automatically restored no-intent draft');
      const restored = await snap('pre-fin01-restored', rejectedId);
      assert.equal(restored.effects.sales, 0);
      assert.equal(restored.effects.payments, 0);
      assert.equal(restored.effects.cash, 0);
      assert.equal(restored.effects.inventory, 0);
      assert.equal(restored.effects.receipts, 0);
      assert.equal(restored.effects.stock, before.effects.stock);
      assert.equal(restored.dispatches, 0);
      assert.equal(restored.ledger, undefined);
      console.log('PASS pre-FIN01 automatic restore');
      return;
    }
    if (recovery) {
      const automaticReceiptGate = rollbackResponseLost
        ? arm('receipt', { repeat: true })
        : automaticInterrupt
        ? arm('receipt')
        : automaticRecovery && multiWindow ? arm('receipt', { repeat: true }) : null;
      await pay();
      if (rollbackResponseLost) {
        await wait(() => automaticReceiptGate.held, 'receipt lookup held after a rollback response is lost');
        const held = await snap('rollback-response-lost-receipt-held', rejectedId);
        assert.equal(held.ledger.status, 'PENDING_RECEIPT');
        assert.equal(held.ledger.dispatchAttemptCount, 1);
        assert.equal(held.ledger.projectionStatus, 'PENDING');
        assert.ok(held.local.locked, 'the checkout remains protected while the receipt lookup is unresolved');
        for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts']) assert.equal(held.effects[field], 0, field);
        assert.equal(held.effects.stock, before.effects.stock);
        assert.equal(held.dispatches, 1);

        automaticReceiptGate.resolve();
        await wait(async () => {
          const current = await state(rejectedId);
          return current.intent?.status === 'PENDING_RECEIPT'
            && current.intent?.lastReceiptStatus === 'NOT_FOUND';
        }, 'a negative receipt lookup remains non-authoritative after the rollback response loss');
        const stillProtected = await snap('rollback-response-lost-not-found', rejectedId);
        assert.equal(stillProtected.ledger.status, 'PENDING_RECEIPT');
        assert.equal(stillProtected.ledger.dispatchAttemptCount, 1);
        assert.equal(stillProtected.local.locked, true);
        assert.equal(stillProtected.dispatches, 1);
        for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts']) assert.equal(stillProtected.effects[field], 0, field);
        assert.equal(stillProtected.effects.stock, before.effects.stock);

        await page.reload({ waitUntil: 'domcontentloaded' });
        await login('a');
        await wait(async () => {
          const current = await state(rejectedId);
          return current.intent?.status === 'PENDING_RECEIPT' && current.locked === true;
        }, 'reload preserves the unresolved rollback review');
        const afterReload = await snap('rollback-response-lost-after-reload', rejectedId);
        assert.equal(afterReload.ledger.dispatchAttemptCount, 1);
        assert.equal(afterReload.dispatches, 1);
        assert.equal(afterReload.effects.sales, 0);
        assert.equal(afterReload.effects.payments, 0);
        assert.equal(afterReload.effects.cash, 0);
        assert.equal(afterReload.effects.inventory, 0);
        assert.equal(afterReload.effects.receipts, 0);
        assert.equal(afterReload.effects.stock, before.effects.stock);
        console.log('PASS rollback response loss remains protected');
        return;
      }
      if (automaticRecovery && multiWindow) {
        await wait(() => automaticReceiptGate.held, 'passive coordinator holds the original receipt read');
        const activeRecovery = await state(rejectedId);
        assert.equal(activeRecovery.intent.status, 'PENDING_RECEIPT');
        assert.ok(activeRecovery.intent.recoveryLeaseId);
        await check();
        await blocked('two-window-recovery-active', rejectedId);

        const receiptReadsBeforeManualCheck = calls.filter((call) => call.name.startsWith('pos_get_financial_operation_receipt')).length;
        assert.equal(receiptReadsBeforeManualCheck, 1);
        verifying = true;
        await button('Verificar estado del cobro').click();
        assert.equal(calls.filter((call) => call.name.startsWith('pos_get_financial_operation_receipt')).length,
          receiptReadsBeforeManualCheck, 'Manual verification joins the active coordinator lease');

        const secondPage = await ctx.newPage();
        observeFinancialBrowserErrors(secondPage, 'B');
        secondPage.setDefaultTimeout(20000);
        await secondPage.goto(origin);
        assert.equal(await login('a', secondPage), actor);
        assert.equal(await page.evaluate(() => qa.verify()), false,
          'the second window rotates the single active shared-device staff session');
        const secondUpdatePromptClose = buttonFor(secondPage, 'Posponer actualización');
        if (await secondUpdatePromptClose.isVisible()) await secondUpdatePromptClose.click();
        const secondOrderId = await fillOn(secondPage);
        await buttonFor(secondPage, 'Cobrar').click();
        await secondPage.getByRole('button', { name: /^Exacto/ }).click();
        await buttonFor(secondPage, 'Confirmar Pago').waitFor();
        const secondOrder = await stateOn(secondPage, secondOrderId);
        console.log('two-window active B lock classification', secondOrder.checkoutContext);
        assert.equal(secondOrder.locked, true);
        assert.equal(secondOrder.intent, undefined);

        // The new staff session supersedes A's session. Close the stale tab so
        // its background verifier cannot invalidate B while B owns the modal.
        // The durable A intent and checkout marker remain in shared IndexedDB.
        await page.close();
        page = secondPage;
        update = page.locator('.update-controls').getByRole('button', { name: 'Actualizar ahora' });

        const receiptReadsOnRelease = calls.filter((call) => call.name.startsWith('pos_get_financial_operation_receipt')).length;
        const projectionGate = arm('projection');
        const admissionBoundary = Date.now();
        admissionEvents.push({ stage: 'barrier-armed', at: admissionBoundary });
        await secondPage.evaluate(() => localStorage.removeItem('__qaProjectionAdmission'));
        automaticReceiptGate.resolve();
        if (automaticReceiptGate.repeat && gates.get('receipt') === automaticReceiptGate) gates.delete('receipt');
        await wait(async () => {
          const receiptReads = calls.filter((call) => call.name.startsWith('pos_get_financial_operation_receipt'));
          return receiptReads.length >= receiptReadsOnRelease && receiptReads.every((call) => call.responseSent === true);
        }, 'the held receipt response returns after the second window takes authority');
        assert.equal(await buttonFor(secondPage, 'Confirmar Pago').isVisible(), true);
        const projectionAdmittedDuringPresentation = Boolean(projectionGate.held);
        const whileBPresented = await stateOn(secondPage, rejectedId);
        const effectsWhileBPresented = effects(rejectedId, whileBPresented.intent?.idempotencyKey);
        console.log('two-window projection admitted while other payment remained open:', projectionAdmittedDuringPresentation);
        console.log('two-window A durable state while B payment remains open', {
          admissionEvents,
          locked: whileBPresented.locked,
          checkoutContext: whileBPresented.checkoutContext,
          databaseName: whileBPresented.databaseName,
          openRows: whileBPresented.openRows,
          status: whileBPresented.intent?.status,
          projectionStatus: whileBPresented.intent?.projectionStatus,
          projectionErrorCode: whileBPresented.intent?.projectionErrorCode,
          localSaleId: whileBPresented.intent?.requestPayload?.sale?.local_sale_id,
          operationType: whileBPresented.intent?.operationType,
          admissionTrace: whileBPresented.admissionTrace,
          lastReceiptStatus: whileBPresented.intent?.lastReceiptStatus
        });
        assert.equal(projectionAdmittedDuringPresentation, false,
          'A pending recovery projection must not be admitted while another window presents payment');
        assert.notEqual(whileBPresented.intent?.projectionStatus, 'APPLIED');
        assert.equal(effectsWhileBPresented.sales, 1);
        assert.equal(calls.filter((call) => call.sale === rejectedId).length, 1);
        assert.ok(whileBPresented.locked || whileBPresented.checkoutContext?.parked,
          'A must retain its lock or durable parked protection while B presents payment');
        assert.ok(['PENDING_RECEIPT', 'COMPLETED'].includes(whileBPresented.intent?.status),
          'a lost dispatch response remains uncertain until this actor can reconcile its receipt');
        assert.equal(whileBPresented.intent?.projectionStatus, 'PENDING');
        assert.ok(whileBPresented.openRows.some(row => row.id === secondOrderId && row.locked),
          'the second window has a durable active checkout lock while A remains protected');
        assert.equal(admissionEvents.some(event => event.stage === 'project' && event.at >= admissionBoundary), false,
          'projection must not pass admission while B is presenting payment');
        const scansWhileBPresented = admissionEvents.filter(event => event.stage === 'scan' && event.at >= admissionBoundary);
        assert.ok(scansWhileBPresented.every(event => event.found),
          'every admission scan after B owns its durable lock must defer A');
        if (projectionGate.held) {
          projectionGate.resolve();
          await wait(async () => {
            const current = await stateOn(secondPage, rejectedId);
            return current.intent?.status === 'COMPLETED' && current.intent?.projectionStatus === 'APPLIED';
          }, 'projection completes after its deterministic barrier is released');
        }
        await buttonFor(secondPage, 'Cancelar').click();
        await secondPage.locator('#payment-modal').waitFor({ state: 'detached' });
        await wait(async () => secondPage.locator('#pos-product-search').isEnabled(), 'second-window payment closes with its draft editable');
        const checkoutClosedBoundary = Date.now();
        const bAfterCancel = await stateOn(secondPage, secondOrderId);
        console.log('two-window B checkout after cancel', bAfterCancel.checkoutContext);
        assert.notEqual(bAfterCancel.checkoutContext?.locked, true);
        const aAfterCancel = await stateOn(secondPage, rejectedId);
        const aAfterCancelSummary = {
          locked: aAfterCancel.locked,
          parked: aAfterCancel.parked,
          recoveryEvents: aAfterCancel.recoveryEvents,
          pendingDetails: aAfterCancel.pendingDetails,
          intent: aAfterCancel.intent && {
            status: aAfterCancel.intent.status,
            projectionStatus: aAfterCancel.intent.projectionStatus,
            recoveryLeaseId: aAfterCancel.intent.recoveryLeaseId,
            recoveryLeaseUntil: aAfterCancel.intent.recoveryLeaseUntil
          }
        };
        console.log('two-window A recovery state after B closes', JSON.stringify(aAfterCancelSummary));
        evidence.push({ tag: 'two-window-after-cancel', local: aAfterCancelSummary });
        const leaseUntil = Date.parse(aAfterCancel.intent?.recoveryLeaseUntil || '');
        const leaseRemaining = leaseUntil - Date.now();
        if (Number.isFinite(leaseRemaining) && leaseRemaining > 0) {
          await secondPage.waitForTimeout(leaseRemaining + 150);
        }
        await wait(() => admissionEvents.some(event => event.stage === 'scan' && event.at >= checkoutClosedBoundary),
          'the authorized actor retries after the recorded lease expires');
        const latestScan = [...admissionEvents].reverse().find(event => event.stage === 'scan' && event.at >= checkoutClosedBoundary);
        assert.equal(latestScan?.found, false,
          'after B closes, the current order scan contains no competing checkout lock');
        await wait(async () => {
          const current = await stateOn(secondPage, rejectedId);
          return projectionGate.held
            || (current.intent?.status === 'COMPLETED' && current.intent?.projectionStatus === 'APPLIED');
        }, 'A recovery reaches projection admission or has already converged after B closes');
        if (projectionGate.held) {
          console.log('two-window A reached post-admission projection barrier after B closed');
          await blocked('two-window-projection-active', rejectedId);
          projectionGate.resolve();
        }
        await wait(async () => {
          const current = await stateOn(secondPage, rejectedId);
          return current.intent?.status === 'COMPLETED' && current.intent?.projectionStatus === 'APPLIED';
        }, 'the authorized second window finishes A projection after closing its payment presentation');
        const recoveredInSecondWindow = await stateOn(secondPage, rejectedId);
        console.log('two-window A post-projection result', {
          status: recoveredInSecondWindow.intent?.status,
          projectionStatus: recoveredInSecondWindow.intent?.projectionStatus,
          projectionErrorCode: recoveredInSecondWindow.intent?.projectionErrorCode,
          saleStatus: recoveredInSecondWindow.checkoutContext?.durableStatus
        });
        assert.equal(recoveredInSecondWindow.intent?.projectionStatus, 'APPLIED');
        assert.equal(effects(rejectedId, recoveredInSecondWindow.intent.idempotencyKey).sales, 1);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await login('a');
        await wait(async () => {
          const current = await state(rejectedId);
          return current.intent?.status === 'COMPLETED' && current.intent?.projectionStatus === 'APPLIED';
        }, 'recovery resumes after the second window closes payment and the original actor revalidates');
        const recovered = await snap('two-window-recovered', rejectedId);
        assert.equal(recovered.effects.sales, 1);
        assert.equal(recovered.dispatches, 1);

        await wait(async () => update.isEnabled(), 'update control after two-window recovery becomes idle');
        const activationNavigation = page
          .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 })
          .then(() => true)
          .catch(() => false);
        await update.click();
        const updateWithOpenCart = page.getByText('Actualizar con carritos abiertos', { exact: true });
        if (await updateWithOpenCart.isVisible().catch(() => false)) {
          await page.getByRole('button', { name: 'Actualizar ahora', exact: true }).last().click();
        }
        const activatedWithNavigation = await activationNavigation;
        if (!activatedWithNavigation) {
          await wait(async () => hasBuildVersion(await workerBuild(page, 'active'), 'B'), 'waiting worker activates after two-window recovery');
          await page.reload({ waitUntil: 'domcontentloaded' });
        }
        await page.waitForFunction(() => window.qa?.build?.endsWith(':2026-12-30T00:00:01.000Z'));
        assert.ok(hasBuildVersion(await workerBuild(page, 'active'), 'B'));
        await login('a');
        const afterUpdate = await snap('two-window-recovered-after-update', rejectedId);
        assert.equal(afterUpdate.ledger.status, 'COMPLETED');
        assert.equal(afterUpdate.ledger.projectionStatus, 'APPLIED');
        assert.equal(afterUpdate.dispatches, 1);
        assert.deepEqual(afterUpdate.effects, recovered.effects);
        const independentSaleId = (await state()).current;
        assert.ok(independentSaleId && independentSaleId !== rejectedId,
          'the independent B draft remains available after A recovery and PWA activation');
        const independentBefore = await snap('two-window-independent-sale-before', independentSaleId);
        await pay();
        await button('Ahora no').waitFor();
        const independentSale = await snap('two-window-independent-sale', independentSaleId);
        for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts'])
          assert.equal(independentSale.effects[field], 1, field);
        assert.equal(independentSale.ledger.status, 'COMPLETED');
        assert.equal(independentSale.ledger.projectionStatus, 'APPLIED');
        assert.equal(independentSale.effects.stock, independentBefore.effects.stock - 1);
        assert.equal(independentSale.effects.cashAmount, testPrice);
        assert.ok(independentSale.effects.folio);
        assert.equal(independentSale.dispatches, 1);
        await button('Ahora no').click();
        console.log('PASS two-window recovery');
        return;
      }
      if (automaticInterrupt) {
        await wait(() => automaticReceiptGate.held, 'automatic receipt probe held');
        const leased = await state(rejectedId);
        assert.equal(leased.intent.status, 'PENDING_RECEIPT');
        assert.ok(leased.intent.recoveryLeaseId);
        await snap('automatic-interrupt-before-reload', rejectedId);
        await page.reload({ waitUntil: 'domcontentloaded' });
        automaticReceiptGate.resolve();
        await login('a');
        const activeLease = await state(rejectedId);
        assert.ok(activeLease.locked && activeLease.intent.status === 'PENDING_RECEIPT');
        const remaining = Date.parse(leased.intent.recoveryLeaseUntil) - Date.now();
        assert.ok(remaining > 0 && remaining <= 30000);
        await page.waitForTimeout(remaining + 150);
        await wait(async () => {
          const s = await state(rejectedId);
          return s.intent?.status === 'COMPLETED' && s.intent?.projectionStatus === 'APPLIED'
            && !s.pending.length;
        }, 'automatic recovery after interrupted receipt read');
        const recovered = await snap('automatic-interrupt-recovered', rejectedId);
        await wait(() => page.getByRole('status').filter({ hasText: 'Venta confirmada ·' }).count().then(count => count === 1),
          'confirmed status replaces the protected notice after automatic projection');
        for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts'])
          assert.equal(recovered.effects[field], 1, field);
        assert.equal(recovered.effects.stock, before.effects.stock - 1);
        assert.equal(recovered.effects.cashAmount, 100);
        assert.ok(recovered.effects.folio);
        assert.equal(recovered.dispatches, 1);
        console.log('PASS automatic interruption');
        return;
      }
      if (automaticRecovery) {
        // FIN01 can resolve the lost write inline. Keep its receipt unavailable
        // until the POS actually exposes the protected review under test.
        await wait(async () => {
          const current = await state(rejectedId);
          return current.parked && current.locked && current.intent?.status === 'PENDING_RECEIPT';
        }, 'protected before reconnect');
        const original = await snap('before-reconnect', rejectedId);
        verifying = true;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await wait(async () => {
          const s = await state(rejectedId);
          return s.intent?.status === 'COMPLETED' && s.intent?.projectionStatus === 'APPLIED'
            && !s.pending.length;
        }, 'passive receipt and projection recovery');
        const recovered = await snap('automatic-recovery', rejectedId);
        await wait(() => page.getByRole('status').filter({ hasText: 'Venta confirmada ·' }).count().then(count => count === 1),
          'confirmed status replaces the protected notice after automatic projection');
        for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts'])
          assert.equal(recovered.effects[field], 1, field);
        assert.equal(recovered.effects.stock, before.effects.stock - 1);
        assert.equal(recovered.effects.cashAmount, 100);
        assert.ok(recovered.effects.folio);
        assert.equal(recovered.ledger.status, 'COMPLETED');
        assert.equal(recovered.ledger.projectionStatus, 'APPLIED');
        assert.equal(recovered.dispatches, 1);
        assert.ok(calls.some(call => call.name.startsWith('pos_get_financial_operation_receipt')));
        assert.deepEqual(recovered.effects, original.effects);
        for (const field of ['id', 'requestHash', 'idempotencyKey', 'originActorKey', 'dispatchAttemptCount'])
          assert.equal(recovered.ledger[field], original.ledger[field]);
        assert.equal(recovered.navigations, original.navigations);
        assert.equal(recovered.local.inMemory, false);
        assert.equal(await page.getByRole('link', { name: /historial y comprobantes/i }).count(), 0);
        recovered.restricted = await page.evaluate(id => qa.checkRestrictedReceipt(id), rejectedId);
        assert.equal(recovered.restricted.status, 'not_authorized');
        assert.equal(recovered.restricted.hasModel, false);
        assert.equal(recovered.restricted.payments, 1);
        const response = (await state(rejectedId)).intent.responsePayload.sale;
        recovered.receipt = { id: response.id, posFolio: response.pos_folio, folio: response.folio };
        assert.equal(recovered.restricted.cloudSaleId, response.id);
        assert.equal(recovered.restricted.folio, response.pos_folio);
        assert.equal(recovered.effects.folio, response.folio);
        assert.ok((await page.getByRole('status').filter({ hasText: 'Venta confirmada ·' }).innerText()).includes(response.pos_folio));
        await page.fill('#pos-product-search', 'LOY R3 cancel product');
        await page.getByRole('button', { name: /LOY R3 cancel product precio/i }).waitFor();
        const available = recovered.effects.stock - recovered.effects.committed;
        await page.getByText(new RegExp(available + ' disponibles')).first().waitFor();
        await page.screenshot({ path: join(output, 'inventory.png') });
        await page.getByRole('link', { name: 'Caja', exact: true }).click();
        await page.getByText(/100[.,]00/).first().waitFor();
        await page.screenshot({ path: join(output, 'caja.png') });
        console.log('PASS automatic recovery');
        return;
      }
      await wait(async () => {
        const r = await state(rejectedId);
        return r.parked && !r.pending.length;
      }, 'postcommit interrupted');
      await dismiss();
      const pending = await snap('uncertain', rejectedId);
      for (const field of ['sales', 'payments', 'cash', 'inventory', 'receipts'])
        assert.equal(pending.effects[field], 1, field);
      assert.equal(pending.effects.stock, before.effects.stock - 1);
      assert.equal(pending.effects.cashAmount, 10);
      assert.ok(pending.effects.folio);
      assert.equal(pending.dispatches, 1);
      assert.equal(pending.ledger.status, 'PENDING_RECEIPT');
      if (process.env.DIRECT_INTERRUPT === 'true') {
        const holdReceipt = arm('receipt');
        verifying = true;
        await button('Verificar estado del cobro').click();
        await wait(() => holdReceipt.held, 'interrupted verification');
        const leased = await state(rejectedId);
        assert.ok(leased.intent.recoveryLeaseId);
        await page.evaluate((id) => qa.removeMarker(id), rejectedId);
        await snap('interrupt', rejectedId);
        await page.reload({ waitUntil: 'domcontentloaded' });
        holdReceipt.resolve();
        await login('a');
        const live = await snap('live', rejectedId);
        assert.ok(live.local.owned && live.local.slots === 1);
        assert.deepEqual((await state(rejectedId)).intent, leased.intent);
        const remaining = Date.parse(leased.intent.recoveryLeaseUntil) - Date.now();
        assert.ok(remaining > 0 && remaining <= 30000);
        await page.waitForTimeout(remaining + 100);
        await button('Verificar estado del cobro').click();
        await wait(async () => {
          const s = await state(rejectedId);
          return s.parked && !s.pending.length && !s.owned;
        }, 'expired');
        const expired = await snap('expired', rejectedId);
        assert.deepEqual((await state(rejectedId)).intent, leased.intent);
        assert.equal(expired.local.slots, 0);
        assert.equal(expired.dispatches, 1);
        assert.deepEqual(expired.effects, pending.effects);
        console.log('PASS interruption');
        return;
      }
      const receipt = arm('receipt'),
        projection = arm('projection');
      await check();
      verifying = true;
      await button('Verificar estado del cobro').click();
      const guard = async (gate, label) => {
        await wait(() => gate.held, label);
        const r = await state(rejectedId);
        assert.ok(r.pending.includes('checkout.verify') && r.pending.includes('financialIntent.recover'));
        assert.ok(r.intent.recoveryLeaseId && Date.parse(r.intent.recoveryLeaseUntil) > Date.now());
        if (label === 'U2-receipt') {
          assert.equal(r.intent.status, 'PENDING_RECEIPT');
          assert.deepEqual(effects(rejectedId, r.intent.idempotencyKey), pending.effects);
          gate.resolve();
          return;
        }
        await button('Cerrar sesión Staff').click();
        await button('Sí, cerrar sesión').click();
        await page
          .getByText(/antes de cerrar sesión/)
          .first()
          .waitFor();
        const guarded = await snap(label + '-logout', rejectedId);
        assert.equal(guarded.ledger.status, label === 'U2-receipt' ? 'PENDING_RECEIPT' : 'COMPLETED');
        assert.equal(guarded.ledger.projectionStatus, 'PENDING');
        assert.deepEqual(guarded.effects, pending.effects);
        await dismiss();
        await blocked(label, rejectedId);
        assert.equal((await state()).actor, actor);
        assert.equal(calls.filter((c) => c.name === 'staff_logout_session').length, 0);
        gate.resolve();
      };
      await guard(receipt, 'U2-receipt');
      await guard(projection, 'U2-projection');
      await wait(async () => {
        const r = await state(rejectedId);
        return r.intent.projectionStatus === 'APPLIED' && !r.pending.length;
      }, 'projection');
      const end = await snap('applied', rejectedId);
      assert.deepEqual(end.effects, pending.effects);
      assert.equal(end.dispatches, 1);
      for (const key of ['requestHash', 'id', 'idempotencyKey', 'dispatchAttemptCount', 'originActorKey'])
        assert.equal(end.ledger[key], pending.ledger[key]);
      assert.equal(end.ledger.recoveryLeaseUntil, null);
      await wait(async () => update.isEnabled(), 'update control after recovery becomes idle');
      const activationNavigation = page
        .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 })
        .then(() => true)
        .catch(() => false);
      await update.click();
      const activatedWithNavigation = await activationNavigation;
      if (!activatedWithNavigation) {
        await wait(async () => hasBuildVersion(await workerBuild(page, 'active'), 'B'), 'waiting worker activates after recovery becomes idle');
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
      await page.waitForFunction(() => window.qa?.build?.endsWith(':2026-12-30T00:00:01.000Z'));
      assert.ok(hasBuildVersion(await workerBuild(page, 'active'), 'B'));
      await login('a');
      const afterUpdate = await snap('applied-after-update', rejectedId);
      assert.equal(afterUpdate.ledger.status, 'COMPLETED');
      assert.equal(afterUpdate.ledger.projectionStatus, 'APPLIED');
      assert.equal(afterUpdate.dispatches, 1);
      assert.deepEqual(afterUpdate.effects, end.effects);
      assert.equal(afterUpdate.local.locked, false);
      await sale('after-recovery-update-sale');
      console.log('PASS recovery');
      return;
    }
    psql([
      '-c',
      `create function private.qa_direct_blocked_733() returns trigger language plpgsql as $qa$
      begin raise exception '${rejectionMessage}' using errcode='P0001'; end; $qa$;
      create trigger qa_direct_blocked_733 before insert on public.pos_sales for each row
      when (new.license_id=${tenant} and (new.id=${q(rejectedId)} or new.local_sale_id=${q(rejectedId)}))
      execute function private.qa_direct_blocked_733();`,
    ]);

    const writer = arm('writer');
    await pay();
    await wait(() => writer.held, 'dispatch');
    await check();
    await blocked('U1', rejectedId);
    writer.resolve();
    await wait(async () => {
      const r = await state(rejectedId);
      return r.parked && !r.owned && !r.pending.length;
    }, 'parking');
    const parked = await snap('parked', rejectedId);
    assert.equal(parked.local.slots, 0);
    assert.deepEqual(parked.effects, before.effects);
    assert.ok(parked.local.locked && parked.local.parked);
    assert.equal(parked.ledger.status, 'CONFLICT');
    assert.equal(parked.dispatches, 1);
    const original = (await state(rejectedId)).intent;
    await dismiss();
    await applyCheckedUpdate('A-B-A recovery update');
    assert.equal(await login('a'), actor);
    const restored = await snap('U3', rejectedId);
    assert.deepEqual(restored.effects, before.effects);
    assert.equal(restored.local.attempt, parked.local.attempt);
    assert.ok(restored.navigations > parked.navigations && restored.local.locked && restored.local.reviewVisible);
    assert.ok(hasBuildVersion(restored.build, 'B'));
    assert.deepEqual((await state(rejectedId)).intent, original);
    await sale('saleA');
    const logout = async () => {
      const close = await page.evaluate(() => qa.close('10'));
      console.log('close', close);
      assert.ok(close[0]);
      await button('Cerrar sesión Staff').click();
      await button('Sí, cerrar sesión').click();
      await page.locator('#staff-username').waitFor();
      await wait(async () => !(await page.locator('#staff-username').isDisabled()), 'logout');
    };
    const review = async (tag, visible) => {
      const s = await snap(tag, rejectedId);
      assert.equal(s.local.reviewVisible, visible);
      assert.equal(s.local.slots, 0);
      assert.deepEqual((await state(rejectedId)).intent, original);
      assert.equal(s.dispatches, 1);
      assert.equal(
        await page.evaluate((id) => qa.authority(id), rejectedId),
        visible ? true : 'FINANCIAL_RECOVERY_ORIGIN_MISMATCH',
      );
      assert.equal(
        await page.locator('.order-tab-name').filter({ hasText: 'En revisión' }).count(),
        visible ? 1 : 0,
      );
    };
    await logout();
    const b = await login('b');
    assert.notEqual(b, actor);
    await review('operatorB', false);
    await page.getByRole('link', { name: 'Caja', exact: true }).click();
    await page.waitForURL('**/caja');
    await page.locator('#pos-product-search').waitFor({ state: 'detached' });
    await page.getByRole('link', { name: 'POS', exact: true }).click();
    await page.waitForSelector('#pos-product-search');
    await review('B-navigation', false);
    await page.reload();
    assert.equal(await login('b'), b);
    await review('B-reload', false);
    assert.equal(await page.evaluate(async () => (await qa.open()).success), true);
    await sale('saleB');
    await logout();
    assert.equal(await login('a'), actor);
    await review('returnA', true);
    assert.equal(calls.filter((c) => c.name === 'staff_logout_session' && c.success).length, 2);
    const sales = evidence.filter((r) => ['saleA', 'saleB'].includes(r.tag));
    assert.equal(new Set(sales.map((r) => r.effects.folio)).size, 2);
    assert.equal(new Set(sales.map((r) => r.ledger.idempotencyKey)).size, 2);
    assert.deepEqual(effects(rejectedId, original.idempotencyKey), {
      ...before.effects,
      stock: before.effects.stock - 2,
    });
    await page.evaluate((id) => qa.removeMarker(id), rejectedId);
    await page.reload();
    await login('a');
    const lost = await snap('missing-marker', rejectedId);
    assert.equal(lost.local.slots, 0);
    assert.equal(lost.local.owned, false);
    assert.ok(lost.local.reviewVisible && lost.local.locked && lost.local.parked);
    assert.equal(lost.local.attempt, parked.local.attempt);
    assert.deepEqual((await state(rejectedId)).intent, original);
    await button('Cerrar sesión Staff').click();
    await button('Sí, cerrar sesión').click();
    await page.locator('#staff-username').waitFor();
    await wait(async () => !(await page.locator('#staff-username').isDisabled()), 'final logout form idle');
    await wait(() => calls.filter((c) => c.name === 'staff_logout_session' && c.success).length === 3,
      'final authenticated logout settles');
    assert.equal(calls.filter((c) => c.name === 'staff_logout_session' && c.success).length, 3);
    await login('a');
    const protectedAfterLogout = await state(rejectedId);
    assert.ok(protectedAfterLogout.locked && protectedAfterLogout.parked);
    assert.deepEqual(protectedAfterLogout.intent, original);
    console.log('PASS A-B-A');
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await writeFile(join(output, 'trace.json'), JSON.stringify({ auth, evidence, rpc: calls, admissionEvents }, null, 2));
    console.log((await page.locator('body').innerText()).slice(-550));
    await browser.close();
    server.close();
  }
}
