import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// Hold the shift before either RPC starts. Both sessions must be inside
// their RPC at the same time, not blocked behind a completed transaction.
export async function overlap(
  query,
  first,
  second
) {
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
      select id from public.pos_cash_sessions where id='loy-cash-a' for update; select 'ready';\n`);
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

export async function exerciseOverlap({ query, auth, tenant, productId, secondProductId, prepare, call, rpc, books }) {
  const secondAuth = auth.replace('lab-admin-session', 'r1-other-session');
  await query(`insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
    select gen_random_uuid(),license_id,admin_user_id,device_id,extensions.crypt('r1-other-session',extensions.gen_salt('bf')),
    clock_timestamp()+interval '1 day',clock_timestamp() from license_admin_sessions
    where extensions.crypt('lab-admin-session',session_token_hash)=session_token_hash limit 1`);
  for (const distinct of [false, true]) {
    const a = prepare(),
      b = prepare();
    if (distinct)
      Object.assign(b.request.items[0], {
        product_id: secondProductId,
        product_name: 'Unidad piloto ordinaria 2'
      });
    const before = await books();
    const prepared = await overlap(
      query,
      call('prepare', a),
      call('prepare', b, secondAuth)
    );
    assert.equal(await books(), before);
    assert.ok(prepared.every((x) => x.prepared));
    const balance = async () =>
      JSON.parse(
        await query(`select jsonb_build_array(
      (select sum(current_value) from pos_folio_sequences),
      (select stock from pos_products where id='${productId}'),
      (select stock from pos_products where id='${secondProductId}'),
      (select count(*) from pos_sales),(select count(*) from pos_sale_payments),
      (select count(*) from pos_inventory_movements),(select count(*) from pos_cash_movements),
      (select sum(amount) from pos_cash_movements where type='venta'),
      (select count(*) from pos_customer_ledger),(select count(*) from private.pos_loyalty_entries))`)
      );
    const base = await balance();
    const exec = (x, credentials) => call('execute', { identity: x.identity, confirm: 'execute' }, credentials);
    const committed = await overlap(
      query,
      exec(prepared[0], auth),
      exec(prepared[1], secondAuth)
    );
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

export async function replenishDuringCheckoutAndCapability({ query, productId, receipt, checkout, capability }) {
  const { PSQL_BIN, PGPORT, PGHOST } = process.env;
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
  const before = Number(await query('select deadlocks from pg_stat_database where datname=current_database()'));
  const statements = [
    // The fixture holds the shift in the receipt transaction to keep the
    // checkout and capability queued while the product is unavailable.
    ['s42_restock', `begin;do $$ begin perform 1 from public.pos_cash_sessions
      where id='loy-cash-a' for update;end $$;${receipt};commit`],
    ['s42_checkout', checkout],
    ['s42_capability_timeout', "set statement_timeout='1500ms';" + capability]
  ];
  const names = statements.map(([name]) => "'" + name + "'").join(',');
  const waits = async () =>
    JSON.parse(
      await query(`select coalesce(json_agg(array[w.application_name,b.application_name]),'[]')
    from pg_stat_activity w join pg_stat_activity b on b.pid=any(pg_blocking_pids(w.pid))
    where w.datname=current_database() and w.application_name in (${names})`)
    );
  const start = (name, statement) =>
    query(`set application_name='${name}';set deadlock_timeout='4s';${statement}`).then(JSON.parse);
  const jobs = [];
  const blockerTrace = [];
  let capabilityStarted;
  try {
    holder.stdin.write(`begin;set application_name='s42_product_writer';select id from public.pos_products
      where license_id=(select id from public.licenses where license_key='lab-license-a')
        and id='${productId}' for update;select 'ready';\n`);
    for (let i = 0; i < 200 && !output.includes('ready'); i++) await delay(25);
    assert.match(output, /ready/);
    for (const [index, [name, statement]] of statements.entries()) {
      if (index === 2) capabilityStarted = Date.now();
      const job = start(name, statement);
      jobs.push(job);
      job.catch(() => {});
      let edges;
      for (let i = 0; i < 40; i++) {
        edges = await waits();
        if (edges.some(([waiter]) => waiter === name)) break;
        await delay(25);
      }
      assert.ok(
        edges.some(([waiter]) => waiter === name),
        `${name} did not wait behind the guarded operation`
      );
      blockerTrace.push({ operation: name, edges });
      if (index === 1) assert.ok(edges.some(([waiter, blocker]) => waiter === name && blocker === 's42_restock'));
      if (index === 2) assert.ok(edges.some(([waiter, blocker]) => waiter === name && blocker === 's42_checkout'));
    }
    const capabilityError = await jobs[2].then(
      () => null,
      (error) => error
    );
    const capabilityWaitMs = Date.now() - capabilityStarted;
    assert.match(
      [capabilityError?.message, capabilityError?.stderr].filter(Boolean).join('\n'),
      /statement timeout|canceling statement/i,
      'capability timeout must surface as an error'
    );
    assert.ok(capabilityWaitMs >= 500 && capabilityWaitMs < 5000);
    holder.stdin.end('commit;\n');
    assert.equal(await done, 0);
    const [received, checkoutResult] = await Promise.all(jobs.slice(0, 2));
    const after = Number(await query('select deadlocks from pg_stat_database where datname=current_database()'));
    console.log('s42 FIFO receipt, checkout and capability waits ' + JSON.stringify({
      blockerTrace,
      capabilityWaitMs,
      deadlocks: after - before
    }));
    assert.equal(after, before);
    for (const { edges } of blockerTrace) {
      const graph = new Map();
      for (const [waiter, blocker] of edges) graph.set(waiter, [...(graph.get(waiter) ?? []), blocker]);
      const visiting = new Set(), visited = new Set();
      const visit = (node) => {
        if (visiting.has(node)) return true;
        if (visited.has(node)) return false;
        visiting.add(node);
        for (const next of graph.get(node) ?? []) if (visit(next)) return true;
        visiting.delete(node);
        visited.add(node);
        return false;
      };
      assert.ok(![...graph.keys()].some(visit), 'blocking graph must be acyclic');
    }
    return { received, checkoutResult, capabilityTimedOut: true, capabilityWaitMs, blockerTrace };
  } finally {
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await Promise.allSettled(jobs);
  }
}
