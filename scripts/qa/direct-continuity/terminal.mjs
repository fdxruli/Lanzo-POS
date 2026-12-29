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
  const preFinancialInterrupt = process.env.DIRECT_PRE_FIN01_INTERRUPT === 'true';
  const testPrice = automaticRecovery || automaticInterrupt || preFinancialInterrupt ? 100 : 10;
  assert.ok([automaticRecovery, automaticInterrupt, preFinancialInterrupt].filter(Boolean).length <= 1);
  assert.ok(!(automaticRecovery || automaticInterrupt) || recovery);
  assert.ok(recovery || process.env.DIRECT_INTERRUPT !== 'true');
  let verifying = false;
  const calls = [];
  let version = 'A';
  const gates = new Map();
  const arm = (key) => {
    const gate = Promise.withResolvers();
    gates.set(key, gate);
    return gate;
  };
  const hold = async (key) => {
    const gate = gates.get(key);
    if (gate) {
      gates.delete(key);
      gate.held = true;
      await gate.promise;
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
      await hold('projection');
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
        let cmd;
        if (name === 'staff_login_on_device')
          cmd = `select public.staff_login_on_device_unlimited(${q(a.p_license_key)},${q(a.p_device_fingerprint)},${q(a.p_device_name)},${q(JSON.stringify(a.p_device_info))}::jsonb,${q(a.p_username)},${q(a.p_password)})`;
        else if (['verify_staff_session', 'staff_logout_session'].includes(name))
          cmd = `select public.${name}(${q(a.p_license_key)},${q(a.p_device_fingerprint)},${q(a.p_staff_session_token)})`;
        else cmd = rpcSql(name, a);
        const data = JSON.parse(sql(cmd));
        call.success = data.success;
        if (recovery && (stage === 'writer' || (stage === 'receipt' && !verifying && !automaticRecovery && !automaticInterrupt)))
          return res
            .writeHead(502)
            .end(JSON.stringify({ error: { code: 'ECONNRESET', message: 'Failed to fetch' } }));
        await hold(stage);
        return res.end(JSON.stringify({ data }));
      } catch (e) {
        const message = e.stderr?.toString().match(/ERROR:\s*([^\n]+)/)?.[1] || 'UNSUPPORTED';
        call.error = e.code;
        await hold(stage);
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
  const page = await ctx.newPage();
  let navigations = 0;
  page.on('load', () => navigations++);
  const auth = [];
  page.setDefaultTimeout(20000);
  const state = (id) => page.evaluate((id) => window.qa.state(id), id);
  const login = async (who) => {
    await page.fill('#staff-username', cashierNames[who]);
    await page.fill('#staff-password', pass);
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await page.waitForSelector('#pos-product-search');
    assert.equal(await page.evaluate(() => qa.verify()), true);
    const a = await state();
    assert.equal(a.status, 'ready');
    assert.equal(
      a.actor,
      sql(`select 'staff:'||id from license_staff_users where username=${q(cashierNames[who])}`),
    );
    auth.push({
      actor: a.actor,
      staffLogin: true,
      sessionVerified: true,
      build: await page.evaluate(() => qa.build),
    });
    await page.screenshot({ path: join(output, 'authenticated-' + auth.length + '.png') });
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
      (await page.locator('.order-tab-name').filter({ hasText: 'Cobro pendiente' }).count()) > 0;
    const record = {
      tag,
      id,
      navigations,
      update: await page.locator('.update-controls p').innerText(),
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
  const button = (name) => page.getByRole('button', { name, exact: true });
  const fill = async () => {
    if ((await state()).parked || !(await page.locator('#pos-product-search').isEnabled())) {
      await button('Crear nueva orden').click();
      await page.locator('.order-tab-form button[type=submit]').click();
    }
    await page.fill('#pos-product-search', 'LOY R3 cancel product');
    await page.getByRole('button', { name: new RegExp(`LOY R3 cancel product precio ${testPrice}`, 'i') }).click();
    await wait(async () => (await state()).slots === 1, 'cart');
    return (await state()).current;
  };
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
    assert.equal(r.effects.cashAmount, 10);
    assert.ok(r.effects.folio);
    assert.equal(r.dispatches, 1);
    await button('Ahora no').click();
  };
  const update = page.locator('.update-controls').getByRole('button', { name: 'Actualizar ahora' });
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
    await wait(async () => (await workerBuild(page, 'waiting'))?.endsWith(':B'), 'worker B');
    await update.waitFor();
  };
  const blocked = async (tag, id) => {
    const beforeLoad = navigations;
    await update.click();
    await wait(
      async () => /cobro|operación|guardando/.test(await page.locator('.update-controls p').innerText()),
      'defer',
    );
    const r = await snap(tag, id);
    assert.ok(r.build.endsWith(':A'));
    assert.ok(r.waiting.endsWith(':B'));
    assert.equal(navigations, beforeLoad);
    await dismiss();
  };
  try {
    if (automaticRecovery || automaticInterrupt || preFinancialInterrupt) {
      sql(`update public.pos_products set price=100 where license_id=${tenant} and id=${product}`);
    }
    await page.goto(origin);
    const actor = await login('a');
    await wait(async () => !!(await workerBuild(page, 'active')), 'controller');
    assert.equal(await page.evaluate(async () => (await qa.open()).success), true);
    const rejectedId = await fill(),
      rejectionMessage = 'IDEMPOTENCY_CONFLICT';
    const before = await snap('start', rejectedId);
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
      const automaticReceiptGate = automaticInterrupt ? arm('receipt') : null;
      await pay();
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
        await wait(() => page.getByRole('status').filter({ hasText: 'La venta quedó confirmada y su pedido se actualizó' }).count().then(count => count === 1),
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
        await wait(async () => {
          const s = await state(rejectedId);
          return s.intent?.status === 'COMPLETED' && s.intent?.projectionStatus === 'APPLIED'
            && !s.pending.length;
        }, 'passive receipt and projection recovery');
        const recovered = await snap('automatic-recovery', rejectedId);
        await wait(() => page.getByRole('status').filter({ hasText: 'La venta quedó confirmada y su pedido se actualizó' }).count().then(count => count === 1),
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
      verifying = true;
      await button('Verificar estado del cobro').click();
      const guard = async (gate, label) => {
        await wait(() => gate.held, label);
        if (label === 'U2-receipt') await check();
        const r = await state(rejectedId);
        assert.ok(r.pending.includes('checkout.verify') && r.pending.includes('financialIntent.recover'));
        assert.ok(r.intent.recoveryLeaseId && Date.parse(r.intent.recoveryLeaseUntil) > Date.now());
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
    await update.click();
    await page.waitForFunction(() => window.qa?.build.endsWith(':B'));
    assert.equal(await login('a'), actor);
    const restored = await snap('U3', rejectedId);
    assert.deepEqual(restored.effects, before.effects);
    assert.equal(restored.local.attempt, parked.local.attempt);
    assert.ok(restored.navigations > parked.navigations && restored.local.locked && restored.local.reviewVisible);
    assert.ok(restored.build.endsWith(':B'));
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
        await page.locator('.order-tab-name').filter({ hasText: 'Cobro pendiente' }).count(),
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
    assert.equal(lost.local.slots, 1);
    assert.ok(lost.local.owned);
    assert.deepEqual((await state(rejectedId)).intent, original);
    await button('Cerrar sesión Staff').click();
    await button('Sí, cerrar sesión').click();
    await page.getByText(/Hay un cobro o cierre de venta/).waitFor();
    await snap('missing-marker-blocked', rejectedId);
    assert.equal((await state()).actor, actor);
    console.log('PASS A-B-A');
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await writeFile(join(output, 'trace.json'), JSON.stringify({ auth, evidence, rpc: calls }, null, 2));
    console.log((await page.locator('body').innerText()).slice(-550));
    await browser.close();
    server.close();
  }
}
