import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { compileProbe, spec } from './s42a-overlay.mjs';

const literal = (value) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
export async function testGateway({ query, auth, tenant, books, race }) {
  const candidate = readFileSync('supabase/migrations/' + spec.candidateFile, 'utf8');
  const statements = parseSqlStatements(candidate);
  const digest = createHash('sha256').update(JSON.stringify(statements)).digest('hex');
  const probe = compileProbe(readFileSync('scripts/supabase/s41-catalog-probe.sql', 'utf8'));
  // PR338 has a synthetic ledger. Check the actual authority and statement
  // fields independently, never treat this clone as a releasable history.
  const inspect = async (recorded, ok, mutation = '') => {
    const result = await query('begin;' + mutation + ';' + probe + 'rollback;');
    assert.deepEqual(result.split('|').slice(3), [ok, recorded], result);
  };
  await inspect('pending', 't');
  await inspect('pending', 'f', 'create table private.s42_origin(attempt uuid primary key)');
  const historical = await books();
  await query(candidate);
  await inspect('pending', 'f');
  await query(`insert into supabase_migrations.schema_migrations(version,name,statements)
    select '${spec.candidateVersion}','pos_direct_gateway_s42a',
    array(select jsonb_array_elements_text(${literal(statements)}::jsonb))`);
  await inspect(digest, 't');
  for (const mutation of [
    's42_origin drop constraint s42_origin_pkey',
    's42_business drop constraint s42_business_pkey',
    's42_business drop constraint s42_business_profile_id_key',
    's42_business drop constraint s42_business_review_id_key',
    's42_business drop constraint s42_business_license_id_fkey',
    's42_origin drop constraint s42_origin_attempt_fkey, add foreign key(attempt) references public.licenses(id)',
    's42_business drop constraint s42_business_profile_digest_check',
    's42_business drop constraint s42_business_approved_products_check',
    's42_origin alter column profile_id drop not null',
    's42_origin alter column review_id type text',
    's42_business alter column suspended set default false',
    's42_origin disable trigger all'
  ])
    await inspect(digest, 'f', 'alter table private.' + mutation);
  await inspect(digest, 'f', 'grant select on private.s42_origin to service_role');
  await inspect(
    digest,
    'f',
    'alter function public.pos_direct_v1(text,text,text,text,integer,text,jsonb) security invoker'
  );
  assert.equal(await books(), historical);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const statement of [
      'select * from private.s42_business',
      'select * from private.s42_origin',
      'select private.s42_cash(null,null,null)',
      'select private.s41_switch(null,true)',
      "select private.s41_command(null,null,null,null,'read',null,'{}')"
    ]) {
      await assert.rejects(query('set role ' + role + ';' + statement), /permission denied/);
    }
  }
  const call = (action, body = {}, principal = auth, version = 1, role = 'authenticated') =>
    `set role ${role};select public.pos_direct_v1(${principal},${version},'${action}',${literal(body)}::jsonb)`;
  const rpc = async (...args) => JSON.parse(await query(call(...args)));
  const denied = async (...args) =>
    assert.deepEqual(await rpc(...args), { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
  const gate = (value) => `select private.s41_switch('${tenant}',${value})`;
  const capability = async (mode) => assert.equal((await rpc('capability')).mode, mode);
  const prepare = () => ({
    nonce: randomUUID(),
    order_id: randomUUID(),
    request: {
      cash_session_id: 'loy-cash-a',
      sale: {
        subtotal: 100,
        total: 100,
        amount_paid: 100,
        balance_due: 0,
        change_amount: 0,
        payment_method: 'cash',
        currency: 'MXN',
        metadata: { cloudInventoryEffects: true }
      },
      items: [
        {
          product_id: 'loy-tender-product',
          product_name: 'Synthetic tender product',
          quantity: 1,
          unit_price: 100,
          line_subtotal: 100,
          line_total: 100
        }
      ],
      payments: [{ method: 'cash', amount: 100, received_amount: 100, change_amount: 0 }]
    }
  });
  await capability('NOT_ENROLLED');
  await denied('prepare', prepare());
  await denied('capability', {}, auth.replace('license-a', 'license-b'));
  await denied('capability', {}, auth.replace('admin-session', 'expired'));
  await assert.rejects(query(call('capability', {}, auth, 1, 'service_role')), /permission denied/);
  await query(gate(true));
  await denied('capability');
  await denied('prepare', prepare());
  await query(`insert into private.s42_business(license_id,profile_id,profile_digest,review_id,valid_until,suspended,approved_products)
    select b.license_id,b.id,sha256(convert_to(jsonb_build_array(b.id,b.license_id,b.business_name,b.business_type,b.user_id)::text,'UTF8')),
      gen_random_uuid(),clock_timestamp()+interval '1 hour',false,jsonb_build_object(p.id,private.s42_sku_digest(p))
    from public.business_profiles b join public.pos_products p using(license_id)
    where b.license_id='${tenant}' and p.id='loy-tender-product'`);
  await capability('ENABLED');
  // Distinguish FIN01 batch semantics from the stricter, dark pilot allowlist.
  for (const [config, uses] of [
    [{ enabled: true, selectionStrategy: 'fifo' }, true],
    [{ enabled: false }, false],
    [{}, false],
    [{ enabled: false, mode: 'fefo' }, true]
  ]) {
    assert.equal(
      await query(`begin;
      update pos_products set batch_management=${literal(config)}::jsonb where license_id='${tenant}' and id='loy-tender-product';
      select private.product_uses_batches(p),private.s42_cash(p.license_id,
        jsonb_build_object(p.id,private.s42_sku_digest(p)),${literal(prepare().request)}::jsonb)
        from pos_products p where license_id='${tenant}' and id='loy-tender-product';
      rollback`),
      uses ? 't|f' : 'f|f'
    );
  }
  assert.equal((await rpc('capability', {}, auth, 0)).mode, 'UPDATE_REQUIRED');
  assert.equal((await rpc('capability', {}, auth, 1, 'anon')).mode, 'ENABLED');
  for (const change of [
    (p) => {
      p.nonce = null;
    },
    (p) => {
      p.order_id = 'sal_legacy';
    },
    (p) => {
      p.request.sale.id = randomUUID();
    },
    (p) => {
      p.request.customer_id = 'other';
    },
    (p) => {
      p.request.sale.payment_method = 'credit';
    },
    (p) => {
      p.request.sale.total = 10;
    },
    (p) => {
      p.request.cash_session_id = 'wrong';
    },
    (p) => {
      p.request.items[0].unit_price = 50;
    },
    (p) => {
      p.request.payments.push(p.request.payments[0]);
    },
    ...['card', 'transfer', 'loyalty_wallet', 'mixed'].map((method) => (p) => {
      p.request.payments[0].method = method;
    }),
    ...['restaurant_settlement', 'ecommerce_order_id', 'layaway_id', 'children', 'reward', 'acquirer'].map(
      (field) => (p) => {
        p.request[field] = 'foreign';
      }
    )
  ]) {
    const p = prepare();
    change(p);
    await denied('prepare', p);
  }
  assert.equal(await query('select count(*) from private.s41_attempt'), '0');
  const start = prepare();
  await query(call('prepare', start)); // deliberately discard the committed response
  const first = await rpc('read', { nonce: start.nonce });
  assert.equal(first.prepared, true, JSON.stringify(first));
  assert.deepEqual(await rpc('prepare', start), first);
  assert.deepEqual(await rpc('prepare', { ...start, nonce: randomUUID() }), first);
  const act = (identity, confirm) => ({ identity, confirm });
  const id = first.identity;
  for (const key of Object.keys(id)) {
    const wrong = { ...id, [key]: key === 'generation' ? 2 : randomUUID() };
    await denied('execute', act(wrong, 'execute'));
    await denied('close', act(wrong, 'close'));
  }
  await denied('execute', act(id, 'close'));
  await denied('read', { nonce: id.nonce, attempt: randomUUID() });
  const unchanged = await books();
  const close = call('close', act(id, 'close'));
  const execute = call('execute', act(id, 'execute'));
  assert.equal((await race(close, execute)).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.equal((await race(close, close)).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.equal(await books(), unchanged);
  const next = { ...start, previous: id, nonce: randomUUID(), confirm: 'prepare_successor' };
  const successor = await race(
    call('prepare_successor', next),
    call('prepare_successor', { ...next, nonce: randomUUID() })
  );
  assert.equal(successor.identity.generation, 2);
  assert.equal(successor.identity.root, id.root);
  assert.equal(successor.identity.predecessor, id.attempt);
  assert.equal(successor.identity.nonce, next.nonce);
  assert.equal(await books(), unchanged);
  const current = successor.identity;
  const balance = () =>
    query(`select stock,(select sum(current_value) from pos_folio_sequences)
    from pos_products where license_id='${tenant}' and id='loy-tender-product'`).then((s) => s.split('|').map(Number));
  const [stock, folio] = await balance();
  const positive = await race(call('execute', act(current, 'execute')), call('close', act(current, 'close')));
  assert.equal(positive.outcome, 'EXECUTED', JSON.stringify(positive));
  assert.equal(positive.receipt.sale.id, current.alias);
  assert.deepEqual(await balance(), [stock - 1, folio + 1]);
  const committed = await books();
  assert.deepEqual(await rpc('execute', act(current, 'execute')), positive);
  assert.deepEqual(await rpc('read', { identity: current }), positive);
  assert.equal((await rpc('execute', act(id, 'execute'))).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.equal(await books(), committed);
  console.log('S4.2-A real gateway, negative veto, successor and positive receipt verified');
  const financial = await query(`select
    (select count(*) from pos_financial_operations where idempotency_key='${current.k}' and status='completed'),
    (select count(*) from pos_sales where id='${current.alias}' and total=100 and cloud_folio is not null),
    (select count(*) from pos_sale_items where sale_id='${current.alias}' and quantity=1),
    (select count(*) from pos_sale_payments where sale_id='${current.alias}' and method='cash' and amount=100),
    (select count(*) from pos_cash_movements where sale_id='${current.alias}' and amount=100),
    (select count(*) from pos_inventory_movements where sale_id='${current.alias}' and previous_stock-new_stock=1),
    (select count(*) from pos_customer_ledger where sale_id='${current.alias}')`);
  assert.equal(financial, '1|1|1|1|1|1|0');
  // Lose all local references. Only the server page feeds these independent reads.
  const recover = async (principal) => {
    const results = [];
    let after;
    do {
      const page = await rpc('discover', after ? { after } : {}, principal);
      for (const identity of page.attempts) results.push(await rpc('read', { identity }, principal));
      after = page.after;
    } while (after);
    return results;
  };
  await denied('discover', {}, auth.replace('license-a', 'license-b'));
  await denied('discover', {}, auth.replace('device-a', 'device-b'));
  const recovered = await recover(auth);
  assert.equal(recovered.length, 2);
  assert.deepEqual((await rpc('pending')).pending, []);
  assert.deepEqual(
    recovered.find((x) => x.outcome === 'EXECUTED'),
    positive
  );
  const veto = recovered.find((x) => x.outcome === 'DEFINITIVELY_NOT_EXECUTED');
  assert.deepEqual(veto.identity, id);
  assert.ok(!veto.receipt);
  assert.equal(veto.items[0].product_id, 'loy-tender-product');
  assert.equal(veto.total, 100);
  assert.equal(await books(), committed);
  await denied('discover', { after: null });
  await denied('discover', { actor: 'other' });
  for (const action of ['execute', 'close']) {
    const { identity } = await rpc('prepare', prepare());
    await query(call(action, act(identity, action))); // discard committed ACK
  }
  const snapshot = await books();
  const lost = await recover(auth);
  assert.equal(lost.length, 4);
  assert.equal(lost.filter((x) => x.outcome === 'DEFINITIVELY_NOT_EXECUTED' && !x.receipt).length, 2);
  const sales = lost.filter((x) => x.outcome === 'EXECUTED');
  assert.equal(sales.length, 2);
  for (const sale of sales) {
    assert.deepEqual(
      sale.receipt,
      JSON.parse(
        await query(`select response_payload from pos_financial_operations
      where idempotency_key='${sale.identity.k}' and status='completed'`)
      )
    );
  }
  assert.equal(await books(), snapshot);
  const { exerciseOverlap, overlap } = await import('./s42a-overlap.mjs');
  await exerciseOverlap({ query, auth, tenant, prepare, call, rpc, books });
  await query(`update license_devices set is_active=true,security_token='lab-device-token-b'
    where device_fingerprint='lab-device-b';
    update license_staff_sessions set revoked_at=null where id='00000000-0000-0000-0000-0000000000c1'`);
  const staff = "'lab-license-a','lab-device-b','lab-device-token-b','lab-staff-session'";
  assert.equal(await query('select private.validate_pos_sync_context(' + staff + ")->>'actor_type'"), 'staff');
  await denied('read', { identity: current }, staff);
  assert.deepEqual(await recover(staff), []);
  const pending = (await rpc('prepare', prepare())).identity;
  assert.ok(pending);
  await denied('prepare_successor', {
    ...prepare(),
    order_id: pending.order_id,
    previous: pending,
    confirm: 'prepare_successor'
  });
  await denied('close', act(pending, 'close'), staff);
  await denied('execute', act(pending, 'execute'), staff);
  assert.deepEqual((await rpc('pending', {}, staff)).pending, []);
  await query("update license_staff_users set permissions='{}' where id='00000000-0000-0000-0000-0000000000ab'");
  await denied('pending', {}, staff);
  await query(`update pos_products set requires_prescription=true where id='loy-tender-product'`);
  await denied('prepare', prepare());
  await denied('execute', act(pending, 'execute'));
  await query("update pos_products set requires_prescription=false where id='loy-tender-product'");
  const protectedBooks = await books();
  const batch = Array.from({ length: 20 }, () => call('prepare', prepare())).join(';');
  await query(batch);
  const page = await rpc('pending');
  assert.equal(page.pending.length, 20);
  const more = await rpc('pending', { after: page.after });
  assert.equal(more.pending.length, 1);
  const discovery = await rpc('discover');
  const rest = await rpc('discover', { after: discovery.after });
  assert.equal(discovery.attempts.length, 20);
  assert.equal(rest.after, null);
  assert.equal(new Set([...discovery.attempts, ...rest.attempts].map((x) => x.attempt)).size, 29);
  assert.equal(more.after, null);
  assert.equal(new Set([...page.pending, ...more.pending].map((row) => row.attempt)).size, 21);
  await denied('pending', { limit: 500 });
  assert.equal(await books(), protectedBooks);

  const raceResult = await race(gate(false), call('execute', act(pending, 'execute')));
  assert.equal(raceResult.mode, 'UNAVAILABLE');
  await capability('RECOVERY_ONLY');
  await denied('prepare', prepare());
  await denied('execute', act(pending, 'execute'));
  assert.deepEqual(await rpc('read', { identity: current }), positive);
  assert.equal((await rpc('close', act(pending, 'close'))).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  await denied('prepare_successor', {
    ...prepare(),
    order_id: pending.order_id,
    previous: pending,
    confirm: 'prepare_successor'
  });
  assert.equal(await books(), protectedBooks);
  await query(gate(true));
  const stale = more.pending[0].attempt === pending.attempt ? page.pending[0] : more.pending[0];
  const suspend = 'update private.s42_business set suspended=true';
  assert.equal((await race(suspend, call('prepare', prepare()))).mode, 'UNAVAILABLE');
  await capability('RECOVERY_ONLY');
  await query(`update private.s42_business set suspended=false;
    insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
      select gen_random_uuid(),license_id,admin_user_id,device_id,extensions.crypt('s42-renewed',extensions.gen_salt('bf')),
        clock_timestamp()+interval '1 day',clock_timestamp() from license_admin_sessions
        where extensions.crypt('lab-admin-session',session_token_hash)=session_token_hash limit 1`);
  const renewed = auth.replace('lab-admin-session', 's42-renewed');
  await denied('execute', act(stale, 'execute'), renewed);
  const contract = {
    contract_version: 2,
    capabilities: [
      'historical_credit_preservation_v1',
      'customer_projection_safe_apply_v1',
      'financial_operation_result_v1',
      'loyalty_wallet_v1'
    ]
  };
  const cashState = JSON.parse(
    await query(`select jsonb_build_object(
    'cash_session_id',id,'closing_counted_amount',expected_cash_total,'next_shift_fund',0,
    'expected_version',server_version) from pos_cash_sessions where id='loy-cash-a'`)
  );
  const cashCloseJson = JSON.stringify(cashState).replaceAll("'", "''");
  const cashCloseContract = JSON.stringify(contract).replaceAll("'", "''");
  const cashCloseHash = `private.financial_operation_hash('cash.close',
    private.canonical_financial_request_v1('cash.close','${cashCloseJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`;
  const [flight, closed] = await overlap(
    query,
    call('prepare', prepare(), renewed),
    `select public.pos_execute_financial_operation_v2(${auth},'r1-recovery-cash-close',
    ${cashCloseHash},'cash.close','${cashCloseJson}'::jsonb,'${cashCloseContract}'::jsonb)#>>'{payload,success}'`
  );
  assert.equal(flight.prepared, true);
  assert.equal(closed, true);
  const scan = await rpc('discover', {}, renewed);
  assert.equal(scan.attempts.length, 20);
  assert.deepEqual(await rpc('read', { identity: current }, renewed), positive);
  await denied('execute', act(flight.identity, 'execute'), renewed);
  assert.equal(await query("select status from pos_cash_sessions where id='loy-cash-a'"), 'closed');

  await capability('RECOVERY_ONLY');
  await denied('execute', act(stale, 'execute'));
  assert.deepEqual((await rpc('read', { identity: stale }, renewed)).identity, stale);
  assert.equal((await rpc('close', act(stale, 'close'), renewed)).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  const opening = { opening: { opening_amount: 0, opening_origin: 'manual' } };
  const openingJson = JSON.stringify(opening).replaceAll("'", "''");
  const openingHash = await query(`select private.financial_operation_hash('cash.open',
    private.canonical_financial_request_v1('cash.open','${openingJson}'::jsonb),
    'admin:00000000-0000-0000-0000-0000000000aa',null,'lab-station-a')`);
  const openingReceipt = JSON.parse(
    await query(`select public.pos_execute_financial_operation_v2(${renewed},
    'r11-recovery-open-new-turn','${openingHash}','cash.open','${openingJson}'::jsonb,'${cashCloseContract}'::jsonb)`)
  );
  assert.equal(openingReceipt.payload.success, true, JSON.stringify(openingReceipt));
  const successorShift = openingReceipt.payload.cash_session.id;

  const replacement = prepare();
  replacement.request.cash_session_id = successorShift;
  const preparedAgain = await rpc(
    'prepare_successor',
    { ...replacement, order_id: stale.order_id, previous: stale, confirm: 'prepare_successor' },
    renewed
  );
  assert.equal(preparedAgain.prepared, true);
  assert.equal(preparedAgain.shift, successorShift);
  assert.equal(preparedAgain.identity.predecessor, stale.attempt);
  await denied('execute', act(stale, 'execute'), renewed);
  await query("update public.business_profiles set business_name='another business'");
  await denied('pending');
  await denied('discover');
  await denied('read', { identity: current });
  console.log('S4.2-A scope, pagination, suspension, session renewal and closed shift verified');
}
