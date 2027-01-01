import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// Hold the catalogue before either RPC starts. Both sessions must be inside
// their RPC at the same time, not blocked behind a completed transaction.
export async function overlap(query, first, second) {
  const { PSQL_BIN, PGPORT, PGHOST } = process.env;
  assert.equal(PGHOST, '127.0.0.1');
  const holder = spawn(
    PSQL_BIN,
    ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', PGHOST, '-p', PGPORT, '-d', 's42a_fixture'],
    { timeout: 45000 }
  );
  const done = new Promise((resolve) => holder.on('close', resolve));
  let output = '';
  holder.stdout.on('data', (chunk) => {
    output += chunk;
  });
  holder.stderr.pipe(process.stderr);
  const waits = async () =>
    JSON.parse(
      await query(`select coalesce(json_agg(array[w.application_name,b.application_name]),'[]')
    from pg_stat_activity w join pg_stat_activity b on b.pid=any(pg_blocking_pids(w.pid))
    where w.datname=current_database() and w.application_name in ('s42_one','s42_two')`)
    );
  const start = (name, sql) =>
    query("set application_name='" + name + "'; set deadlock_timeout='4s'; " + sql).then(JSON.parse);
  const before = Number(await query('select deadlocks from pg_stat_database where datname=current_database()'));
  const jobs = [];
  try {
    holder.stdin.write(`begin; set application_name='s42_writer';
      select id from public.pos_products where id in ('loy-budget-product-1','loy-tender-product')
        order by id for update; select 'ready';\n`);
    for (let i = 0; i < 200 && !output.includes('ready'); i++) await delay(25);
    assert.match(output, /ready/);
    for (const [name, statement] of [
      ['s42_one', first],
      ['s42_two', second]
    ]) {
      const job = start(name, statement);
      jobs.push(job);
      job.catch(() => {});
      let edges;
      for (let i = 0; i < 40; i++) {
        edges = await waits();
        if (edges.some(([w]) => w === name)) break;
        await delay(30);
      }
      assert.ok(
        edges.some(([w]) => w === name),
        name + ' did not overlap'
      );
      if (jobs.length === 2) {
        console.log('s42 barrier', edges);
        assert.ok(edges.some(([w, b]) => w === 's42_two' && b === 's42_one'));
        assert.ok(edges.some(([w, b]) => w === 's42_one' && b === 's42_writer'));
      }
    }
    holder.stdin.end('commit;\n');
    assert.equal(await done, 0);
    const graph = await waits();
    const results = await Promise.all(jobs);
    const after = Number(await query('select deadlocks from pg_stat_database where datname=current_database()'));
    console.log(
      's42 after release',
      graph,
      'deadlocks',
      after - before,
      results.map((r) => r.outcome ?? r)
    );
    assert.equal(after, before);
    assert.ok(!graph.some(([w, b]) => graph.some(([u, v]) => u === b && v === w)));
    return results;
  } finally {
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await Promise.allSettled(jobs);
  }
}

export async function exerciseOverlap({ query, auth, tenant, prepare, call, rpc, books }) {
  const secondAuth = auth.replace('lab-admin-session', 'r1-other-session');
  await query(`insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
    select gen_random_uuid(),license_id,admin_user_id,device_id,extensions.crypt('r1-other-session',extensions.gen_salt('bf')),
    clock_timestamp()+interval '1 day',clock_timestamp() from license_admin_sessions
    where extensions.crypt('lab-admin-session',session_token_hash)=session_token_hash limit 1;
    update private.s42_business set approved_products=approved_products||(
      select jsonb_build_object(p.id,private.s42_sku_digest(p)) from pos_products p
      where p.id='loy-budget-product-1' and p.license_id='${tenant}')`);
  for (const distinct of [false, true]) {
    const a = prepare(),
      b = prepare();
    if (distinct)
      Object.assign(b.request.items[0], {
        product_id: 'loy-budget-product-1',
        product_name: 'Synthetic budget product 1'
      });
    const before = await books();
    const prepared = await overlap(query, call('prepare', a), call('prepare', b, secondAuth));
    assert.equal(await books(), before);
    assert.ok(prepared.every((x) => x.prepared));
    const balance = async () =>
      JSON.parse(
        await query(`select jsonb_build_array(
      (select sum(current_value) from pos_folio_sequences),
      (select stock from pos_products where id='loy-tender-product'),
      (select stock from pos_products where id='loy-budget-product-1'),
      (select count(*) from pos_sales),(select count(*) from pos_sale_payments),
      (select count(*) from pos_inventory_movements),(select count(*) from pos_cash_movements),
      (select sum(amount) from pos_cash_movements where type='venta'),
      (select count(*) from pos_customer_ledger),(select count(*) from private.pos_loyalty_entries))`)
      );
    const base = await balance();
    const exec = (x, credentials) => call('execute', { identity: x.identity, confirm: 'execute' }, credentials);
    const committed = await overlap(query, exec(prepared[0], auth), exec(prepared[1], secondAuth));
    assert.deepEqual(
      (await balance()).map((x, i) => x - base[i]),
      [2, distinct ? -1 : -2, distinct ? -1 : 0, 2, 2, 2, 2, 200, 0, 0]
    );
    assert.notEqual(committed[0].receipt.sale.cloud_folio, committed[1].receipt.sale.cloud_folio);
    for (const [i, result] of committed.entries()) {
      assert.equal(result.outcome, 'EXECUTED');
      assert.equal(result.receipt.sale.id, prepared[i].identity.alias);
      assert.deepEqual(await rpc('read', { identity: prepared[i].identity }), result);
    }
  }
}
