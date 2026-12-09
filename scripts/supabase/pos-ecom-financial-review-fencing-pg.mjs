import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit disposable PostgreSQL acknowledgement required');
assert.equal(process.env.PGDATABASE, 'pos_ecom_recovery_fence');
assert.equal(process.env.PGHOST, '127.0.0.1');
assert.ok(process.env.PSQL_BIN);
assert.ok(process.env.POS_ECOM_REVIEW_EVIDENCE);
const out = resolve(process.env.POS_ECOM_REVIEW_EVIDENCE);
await mkdir(out, { recursive: true });
const args = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT || '5432', '-d', 'pos_ecom_recovery_fence', '-Atq'];
const psql = (...extra) => exec(process.env.PSQL_BIN, [...args, ...extra], { maxBuffer: 16 * 1024 * 1024 });
const sql = async statement => (await psql('-c', statement)).stdout.trim();
const q = value => value == null ? 'NULL' : "'" + String(value).replaceAll("'", "''") + "'";
const json = async statement => {
  const result = await sql(statement);
  return JSON.parse(result.split('\n').filter(Boolean).at(-1));
};
const A = "'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session'";
const B = "'lab-license-a','ecom-review-terminal-b','ecom-review-device-token-b','ecom-review-terminal-session-b'";
const foreign = "'lab-license-b','ecom-review-foreign-terminal','ecom-review-foreign-device-token','ecom-review-foreign-session'";
const actor = 'admin:00000000-0000-0000-0000-0000000000aa';
const tenant = '00000000-0000-0000-0000-000000000001';
const contract = '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}';
const rpc = (name, auth, ...parameters) => 'public.' + name + '(' + [auth, ...parameters].join(',') + ')';
const call = (name, auth, ...parameters) => json('select ' + rpc(name, auth, ...parameters) + '::text');
const reviewCode = 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED';
const assertRejected = result => assert.equal(result.success, false, JSON.stringify(result));
const reviewRejected = result => { assertRejected(result); assert.equal(result.code, reviewCode); };
const evidence = {
  candidate: process.env.CANDIDATE || null, database: process.env.PGDATABASE,
  status: 'FAIL', cases: {}, limitations: [
    'No terminal release, new dispatch generation or Local writer exclusion implemented.',
    'Protection vs dispatch races are not terminal close races.',
    'Protected finalization is deliberately denied; positive finalization of a protected sale remains BLOCKED.',
    'Receipt test covers a pre-protection FIN01 operation, not a superseded dispatch generation.'
  ]
};
const record = (id, detail) => { evidence.cases[id] = detail; console.log(id + ' ' + JSON.stringify(detail)); };
const write = () => writeFile(join(out, 'pos-ecom-review.json'), JSON.stringify(evidence, null, 2));
const assertEndpoint = await sql("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(assertEndpoint, /^127\.0\.0\.1\|pos_ecom_recovery_fence\|17[0-9]{4}$/);

const migration = 'supabase/migrations/20261209220000_pos_ecom_financial_review_fencing_v1.sql';
const baseline = 'supabase/tests/loy_residual_reservation_sale_test.sql';
const baselineSql = await readFile(baseline, 'utf8');
const seedAnchor = '  insert into private.pos_fin01_qa_pilots_v2';
const beginAnchor = '  result := public.ecommerce_begin_pos_conversion(';
const confirmAnchor = '  result := public.ecommerce_admin_confirm_pos_draft(';
const uniqueAnchor = (source, anchor) => {
  assert.equal(source.split(anchor).length, 2, 'Fixture source anchor drift: ' + anchor);
  return source.indexOf(anchor);
};
const uid = value => 'ef030000-0000-4000-8000-' + String(value).padStart(12, '0');
const fixture = (n, label) => ({
  id: uid(n * 10 + 3), item: uid(n * 10 + 4),
  portal: uid(1), publication: uid(n * 10 + 2),
  product: 'ecom-review-' + label + '-product', batch: 'ecom-review-' + label + '-lot',
  label, draft: 'ecom-' + uid(n * 10 + 3), attempt: 'ecom-review-' + label + '-attempt',
  key: 'ecommerce:' + uid(n * 10 + 3)
});
const setup = async (f, mode) => {
  // Reuse the exact real acceptance fixture's inventory, accept, claim and
  // preparation setup. Only its synthetic identifiers and stop point change.
  const end = uniqueAnchor(baselineSql, mode === 'reserved' ? seedAnchor : mode === 'idle' ? beginAnchor : confirmAnchor);
  let seed = baselineSql.slice(0, end) + 'end;\n$test$;\ncommit;';
  for (const [old, replacement] of [
    ['ef000000-0000-4000-8000-000000000001', f.portal],
    ['ef000000-0000-4000-8000-000000000002', f.publication],
    ['ef000000-0000-4000-8000-000000000003', f.id],
    ['ef000000-0000-4000-8000-000000000004', f.item],
    ['fixture-reserved-sale', 'ecom-review-fixture'],
    ['reserved-financial-product', f.product],
    ['reserved financial product', f.product],
    ['reserved-financial-lot', f.batch],
    ['reserved-fixture-draft', f.draft],
    ['reserved-fixture-attempt', f.attempt],
    ['reserved-claim', 'ecom-review-' + f.label + '-claim']
  ]) seed = seed.replaceAll(old, replacement);
  // Lanzo allows only one active portal per license. All scenarios share
  // that exact synthetic portal; the order, publication and lot stay unique.
  const portalInsert = "values (portal,tenant,'ecom-review-fixture','Synthetic','draft');";
  seed = seed.replace(portalInsert, portalInsert.slice(0,-1) + ' on conflict (id) do nothing;');
  assert.ok(seed.includes("on conflict (id) do nothing;"), 'Shared fixture portal anchor drift');
  await sql(seed);
  f.token = await sql('select pos_claim_token::text from public.ecommerce_orders where id=' + q(f.id));
  assert.match(f.token, /^[0-9a-f-]{36}$/);
  return f;
};
const expire = f => sql("update public.ecommerce_orders set pos_claimed_at=now()-interval '1 hour',pos_claim_expires_at=now()-interval '30 minutes' where id=" + q(f.id));
const order = f => json('select to_jsonb(o)::text from public.ecommerce_orders o where id=' + q(f.id));
const originalOrder = async f => json("select (to_jsonb(o)-'pos_financial_review_generation'-'pos_financial_review'-'updated_at')::text from public.ecommerce_orders o where id=" + q(f.id));
const protectExpr = (f, auth = A, token = f.token) => rpc('ecommerce_protect_pos_financial_review_v1', auth, q(f.id), q(token));
const protect = (f, auth = A, token = f.token) => json('select ' + protectExpr(f, auth, token) + '::text');
const claim = (f, auth = A) => call('ecommerce_admin_claim_pos_draft', auth, q(f.id), q('another-claim'));
const begin = f => call('ecommerce_begin_pos_conversion', A, q(f.id), q(f.token), q(f.draft), q(f.attempt), q(f.draft), q(f.key));
const cancel = f => call('ecommerce_cancel_pos_conversion', A, q(f.id), q(f.token), q(f.attempt), q(f.draft), q(f.key), q('synthetic-cancel'));
const release = f => call('ecommerce_admin_release_pos_draft', A, q(f.id), q(f.token), q('synthetic-release'));
const complete = f => call('ecommerce_complete_pos_conversion', A, q(f.id), q(f.token), q(f.draft), q(f.attempt), q(f.draft), q(f.key));
const counts = f => json("select jsonb_build_object(" +
  "'sales',(select count(*) from public.pos_sales where license_id=" + q(tenant) + ")," +
  "'payments',(select count(*) from public.pos_sale_payments where license_id=" + q(tenant) + ")," +
  "'cash',(select count(*) from public.pos_cash_movements where license_id=" + q(tenant) + ")," +
  "'inventory',(select count(*) from public.pos_inventory_movements where license_id=" + q(tenant) + ")," +
  "'fin01',(select count(*) from public.pos_financial_operations where license_id=" + q(tenant) + ")," +
  "'folios',(select coalesce(jsonb_agg(to_jsonb(x) order by sequence_name),'[]') from public.pos_folio_sequences x where license_id=" + q(tenant) + ")," +
  "'stock',(select jsonb_build_object('stock',stock,'committed',committed_stock) from public.pos_products where license_id=" + q(tenant) + " and id=" + q(f.product) + ")," +
  "'batch',(select jsonb_build_object('stock',stock,'committed',committed_stock) from public.pos_product_batches where license_id=" + q(tenant) + " and id=" + q(f.batch) + ")," +
  "'reservations',(select coalesce(jsonb_agg(to_jsonb(x) order by id),'[]') from public.ecommerce_order_inventory_reservations x where order_id=" + q(f.id) + "))::text");
const request = (f, disguises = false) => ({
  cash_session_id: 'lab-cash-a',
  sale: {
    id: f.draft, local_sale_id: f.draft,
    ...(disguises ? { sales_channel: 'local' } : {
      sales_channel: 'ecommerce', ecommerce_order_id: f.id,
      metadata: { ecommerceOrderId: f.id, ecommerceConversionKey: f.key }
    }),
    subtotal: 10, total: 10, payment_method: 'cash', amount_paid: 10, balance_due: 0, change_amount: 0
  },
  items: [{
    id: f.draft + '-line', product_id: f.product, batch_id: f.batch,
    ...(disguises ? {} : { ecommerce_order_item_id: f.item }),
    product_name: 'Synthetic product', quantity: 1, unit_price: 10, line_subtotal: 10, line_total: 10
  }],
  payments: [{ id: f.draft + '-payment', method: 'cash', amount: 10, received_amount: 10, change_amount: 0 }]
});
const financial = (f, disguise = false, version = 2, key = f.key) => {
  const payload = q(JSON.stringify(request(f, disguise))) + '::jsonb';
  const digest = "private.financial_operation_hash('sale.cashier_inventory',private.canonical_financial_request_v1('sale.cashier_inventory'," + payload + ")," + q(actor) + ",'lab-cash-a','lab-station-a')";
  const base = [q(key), digest, "'sale.cashier_inventory'", payload];
  const execute = rpc('pos_execute_financial_operation_v' + version, A, ...base, ...(version === 2 ? [q(contract) + '::jsonb'] : []));
  const receipt = rpc('pos_get_financial_operation_receipt_v2', A, q(key), digest, q(contract) + '::jsonb');
  return { execute, receipt };
};
const rejectedWriter = expression => "do $guard$ declare detail text; begin perform " + expression +
  "; raise exception 'EXPECTED_FENCING_REJECTION'; exception when sqlstate 'P0001' then " +
  "get stacked diagnostics detail=pg_exception_detail; " +
  "if sqlerrm <> 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' or detail is distinct from 'POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1' then raise; end if; end; $guard$;";
const hold = (app, action) => "begin; set local application_name=" + q(app) + ";" + action + ";select pg_sleep(6);commit;";
const waitFor = async (app, state) => {
  for (let n = 0; n < 70; n++) {
    if (await sql("select count(*) from pg_stat_activity where application_name=" + q(app) + " and " + state) === '1') return;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw new Error('No actual overlapping PostgreSQL connection: ' + app);
};
const race = async (label, first, second) => {
  const a = 'ecom-review-' + label + '-winner';
  const b = 'ecom-review-' + label + '-contender';
  const p1 = psql('-c', hold(a, first));
  // Attach handlers immediately so an unexpected SQL error is captured.
  p1.catch(() => {});
  let p2;
  try {
    await waitFor(a, "wait_event='PgSleep'");
    p2 = psql('-c', "begin;set local application_name=" + q(b) + ";" + second + ";commit;");
    p2.catch(() => {});
    await waitFor(b, "wait_event_type='Lock'");
    const blocking = await json("select jsonb_build_object('blocked',count(*)=1,'winnerBlocksContender',coalesce(bool_and(a.pid=any(pg_blocking_pids(b.pid))),false))::text from pg_stat_activity a cross join pg_stat_activity b where a.application_name=" + q(a) + " and b.application_name=" + q(b));
    assert.deepEqual(blocking, { blocked: true, winnerBlocksContender: true });
    const results = await Promise.all([p1, p2]);
    return results.map(x => x.stdout.trim().split('\n').filter(Boolean).filter(x => x.startsWith('{')).map(JSON.parse));
  } finally {
    await Promise.allSettled([p1, ...(p2 ? [p2] : [])]);
  }
};

try {
  // Apply the candidate file itself, not a test copy or reconstructed helper.
  await psql('-f', migration);
  // The unprotected legacy real reservation/checkout/finalization test must
  // remain valid under the candidate. It rolls back its pilot and effects.
  const legacy = await psql('-f', baseline);
  assert.match(legacy.stderr, /PASS: authoritative checkout/);
  record('legacy-positive-finalization', { status: 'PASS', scope: 'unprotected legacy path only' });

  const capabilities = await call('ecommerce_pos_financial_review_capabilities_v1', A);
  // Feature is seeded by the real setup below; verify authorized capabilities
  // after that rather than requiring an unconfigured license to gain access.
  const idle = await setup(fixture(1, 'idle'), 'idle');
  await expire(idle);
  const cap = await call('ecommerce_pos_financial_review_capabilities_v1', A);
  assert.deepEqual(cap, {
    success: true, contractVersion: 1, historicalReviewProtection: true,
    protectedCloudR2bDispatchDenied: true, cloudNewDispatchAuthorized: false,
    localWriterExclusion: false, terminalResolution: false, commercialContinuationEnabled: false
  });
  evidence.capabilities = cap;
  evidence.preSetupCapabilityAuthorized = capabilities.success === true;
  // Real public role grants and private helper denial.
  const perms = await json("select jsonb_build_object(" +
    "'anonProtect',has_function_privilege('anon','public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)','EXECUTE')," +
    "'anonCapabilities',has_function_privilege('anon','public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)','EXECUTE')," +
    "'anonHelper',has_function_privilege('anon','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb)','EXECUTE')," +
    "'authenticatedHelper',has_function_privilege('authenticated','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb)','EXECUTE')," +
    "'serviceHelper',has_function_privilege('service_role','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb)','EXECUTE')," +
    "'rls',(select relrowsecurity from pg_class where oid='public.ecommerce_orders'::regclass)," +
    "'anonOrderSelect',has_table_privilege('anon','public.ecommerce_orders','SELECT')," +
    "'safePaths',(select count(*)=2 from pg_proc where oid in ('public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)'::regprocedure,'public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)'::regprocedure) and prosecdef and proconfig @> array['search_path=' || chr(34) || chr(34)]))::text");
  assert.deepEqual(perms, { anonProtect: true, anonCapabilities: true, anonHelper: false, authenticatedHelper: false, serviceHelper: false, rls: true, anonOrderSelect: false, safePaths: true });
  evidence.permissions = perms;

  const idleBefore = await originalOrder(idle);
  const idleEffects = await counts(idle);
  const protectedIdle = await json("set role anon;select " + protectExpr(idle) + "::text;reset role;");
  assert.equal(protectedIdle.success, true);
  assert.equal(protectedIdle.changed, true);
  assert.match(protectedIdle.generation, /^[0-9a-f-]{36}$/);
  assert.equal(protectedIdle.dispatchAuthorized, false);
  assert.deepEqual(await originalOrder(idle), idleBefore);
  assert.deepEqual(await counts(idle), idleEffects);
  const storedIdle = await order(idle);
  assert.equal(storedIdle.pos_financial_review_generation, protectedIdle.generation);
  assert.equal(storedIdle.pos_financial_review.originalConversionAttemptId, null);
  assert.equal(storedIdle.pos_financial_review.financialIdentityVerified, false);
  const same = await protect(idle);
  assert.equal(same.generation, protectedIdle.generation);
  assert.equal(same.idempotent, true);
  record('SQL-01', { status: 'PASS', generation: protectedIdle.generation, effects: idleEffects, historicalAttemptPreserved: true });
  reviewRejected(await claim(idle));
  reviewRejected(await begin(idle));
  reviewRejected(await call('ecommerce_admin_confirm_pos_draft', A, q(idle.id), q(idle.token), q(idle.draft)));
  record('SQL-02', { status: 'PASS', expiredClaim: true, legacyClaimAndBeginDenied: true });
  reviewRejected(await release(idle));
  record('SQL-03', { status: 'PASS', legacyReleaseDenied: true });
  reviewRejected(await cancel(idle));
  // A direct lifecycle mutation must also fail, not merely the named RPCs.
  await assert.rejects(sql('update public.ecommerce_orders set pos_financial_review_generation=null,pos_financial_review=null where id=' + q(idle.id)), /ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED/);
  assert.deepEqual(await originalOrder(idle), idleBefore);
  assert.deepEqual(await counts(idle), idleEffects);
  record('SQL-12', { status: 'PASS', scope: 'remote hold only', mode: 'unknown', dispatchAuthorized: false, noTerminalResolution: true });

  const reserved = await setup(fixture(2, 'reserved'), 'reserved');
  const reservedBefore = await originalOrder(reserved);
  const reservedEffects = await counts(reserved);
  const protectedReserved = await protect(reserved);
  assert.equal(protectedReserved.success, true);
  reviewRejected(await cancel(reserved));
  reviewRejected(await complete(reserved));
  assert.deepEqual(await originalOrder(reserved), reservedBefore);
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('SQL-04', { status: 'PASS', idleAndReservedLegacyCancelDenied: true });
  record('SQL-09', { status: 'PASS', protectedWithoutSaleDenied: true });
  // A legacy v1 caller must reach the same R2B fence before financial effects.
  await sql(rejectedWriter(financial(reserved, false, 1).execute));
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('legacy-v1', { status: 'PASS', exactGuardError: true, noFinancialEffects: true });

  // Use real, freshly authenticated admin terminals in the disposable clone.
  // The older staff fixture was not authorized for the ecommerce RPC; an
  // authentication failure is not evidence that the order fence was reached.
  const foreignTenant = '00000000-0000-0000-0000-000000000002';
  const deviceA = '00000000-0000-0000-0000-00000000000a';
  const originalAdmin = '00000000-0000-0000-0000-0000000000aa';
  await sql("update public.licenses set features=features || '{\"ecommerce_order_inbox\":true}'::jsonb where id=" + q(foreignTenant) + ";" +
    "insert into public.license_devices(id,license_id,device_fingerprint,security_token,is_active,device_mode,device_role) values " +
    "(" + [q(uid(81)),q(tenant),q('ecom-review-terminal-b'),q('ecom-review-device-token-b'),"true","'admin_only'","'admin'"].join(',') + ")," +
    "(" + [q(uid(83)),q(foreignTenant),q('ecom-review-foreign-terminal'),q('ecom-review-foreign-device-token'),"true","'admin_only'","'admin'"].join(',') + ");" +
    "insert into public.license_admin_users(id,license_id,username,display_name,password_hash,is_owner,is_active) values (" + q(uid(84)) + "," + q(foreignTenant) + ",'ecom-review-foreign','Synthetic foreign owner',extensions.crypt('fixture-only',extensions.gen_salt('bf')),true,true);" +
    "insert into public.license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at) values " +
    "(" + [q(uid(82)),q(tenant),q(originalAdmin),q(uid(81)),"extensions.crypt('ecom-review-terminal-session-b',extensions.gen_salt('bf'))","now()+interval '1 day'"].join(',') + ")," +
    "(" + [q(uid(85)),q(foreignTenant),q(uid(84)),q(uid(83)),"extensions.crypt('ecom-review-foreign-session',extensions.gen_salt('bf'))","now()+interval '1 day'"].join(',') + ");");
  const verifyAuth = async (auth, expectedTenant, expectedDevice, expectedActor) => {
    const verified = await json("select jsonb_build_object('license',a->>'license_id','device',a->>'device_id','actor',a->>'actor_key')::text from private.validate_pos_sync_context(" + auth + ") a");
    assert.deepEqual(verified, {license:expectedTenant,device:expectedDevice,actor:expectedActor});
    assert.equal((await call('ecommerce_pos_financial_review_capabilities_v1',auth)).success,true,'Terminal must reach the authorized ecommerce boundary');
  };
  await verifyAuth(B,tenant,uid(81),actor);
  await verifyAuth(foreign,foreignTenant,uid(83),'admin:'+uid(84));
  assert.equal((await protect(reserved, B)).code, 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID');
  assert.equal((await protect(reserved, foreign)).code, 'ECOMMERCE_ORDER_NOT_FOUND');
  assert.equal((await protect(reserved, A, uid(99))).code, 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID');
  // Effective admin authentication requires exactly one active owner. Rotate
  // owners only in this disposable test, to verify a different actor on the
  // original device with the same claim type and token. Restore before races.
  const otherActor = "'lab-license-a','lab-device-a','lab-device-token-a','ecom-review-other-session'";
  await sql("begin;update public.license_admin_users set is_owner=false where id="+q(originalAdmin)+";" +
    "insert into public.license_admin_users(id,license_id,username,display_name,password_hash,is_owner,is_active) values ("+q(uid(91))+","+q(tenant)+",'ecom-review-other','Synthetic successor owner',extensions.crypt('fixture-only',extensions.gen_salt('bf')),true,true);" +
    "insert into public.license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at) values ("+q(uid(92))+","+q(tenant)+","+q(uid(91))+","+q(deviceA)+",extensions.crypt('ecom-review-other-session',extensions.gen_salt('bf')),now()+interval '1 day');commit;");
  try {
    await verifyAuth(otherActor,tenant,deviceA,'admin:'+uid(91));
    reviewRejected(await protect(reserved,otherActor));
  } finally {
    await sql("begin;update public.license_admin_users set is_owner=false where id="+q(uid(91))+";update public.license_admin_users set is_owner=true where id="+q(originalAdmin)+";commit;");
  }
  await verifyAuth(A,tenant,deviceA,actor);
  assert.deepEqual(await originalOrder(reserved), reservedBefore);
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('SQL-11', { status: 'PASS', authenticatedActorsVerified: true, wrongActor: true, wrongDevice: true, wrongTenant: true, wrongToken: true, actorCase: 'same-device successor owner in disposable fixture' });

  const two = await setup(fixture(3, 'two-terminals'), 'claimed');
  await expire(two);
  const twoBefore = await originalOrder(two);
  const twoEffects = await counts(two);
  const [winner, contender] = await race('two-terminals',
    'select ' + protectExpr(two) + '::text',
    'select ' + rpc('ecommerce_admin_claim_pos_draft', B, q(two.id), q('foreign-expired-claim')) + '::text');
  assert.equal(winner[0].success, true);
  reviewRejected(contender[0]);
  assert.equal((await order(two)).pos_financial_review_generation, winner[0].generation);
  assert.deepEqual(await originalOrder(two), twoBefore);
  assert.deepEqual(await counts(two), twoEffects);
  record('SQL-05', { status: 'PASS', scope: 'protection vs legacy claim', actualConcurrentConnections: true, incompatibleClaimDenied: true, generation: winner[0].generation });

  // Existing direct-sale regression, using a fresh synthetic identity.
  const ordinary = await readFile('supabase/tests/fixtures/pr338-real-financial/ordinary-sale.sql', 'utf8');
  const ordinaryResult = await sql(ordinary.replace(/^\\set ON_ERROR_STOP on\s*/m, '').replaceAll('lab-ordinary', 'ecom-review-ordinary').replaceAll('synthetic ordinary product', 'ecom review ordinary product').replaceAll('Synthetic ordinary product', 'Ecom review ordinary product'));
  assert.match(ordinaryResult, /PASS_ORDINARY_SALE_AND_REPLAY/);
  record('SQL-13', { status: 'PASS', actualV1DirectSaleAndReplay: true });

  const holdWins = await setup(fixture(4, 'hold-wins'), 'reserved');
  const dispatchWins = await setup(fixture(5, 'dispatch-wins'), 'reserved');
  await sql("insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at) values (" + q(tenant) + ",pg_current_xact_id(),2,now())");
  const holdBefore = await counts(holdWins);
  const [holdResult] = await race('hold-first', 'select ' + protectExpr(holdWins) + '::text', rejectedWriter(financial(holdWins).execute));
  assert.equal(holdResult[0].success, true);
  assert.deepEqual(await counts(holdWins), holdBefore);
  // Contradictory local channel + different FIN01 key must not bypass the fence.
  await sql(rejectedWriter(financial(holdWins, true, 2, 'ecom-review-disguised-key').execute));
  assert.deepEqual(await counts(holdWins), holdBefore);
  record('SQL-06', { status: 'PARTIAL', actualConcurrentConnections: true, scope: 'protection wins, not terminal close', noFinancialEffects: true, disguisedLocalDenied: true });

  const before = await counts(dispatchWins);
  const op = financial(dispatchWins);
  const [dispatchResult, protectionResult] = await race('dispatch-first', 'select (' + op.execute + "->'payload')::text", 'select ' + protectExpr(dispatchWins) + '::text');
  const receipt = dispatchResult[0];
  assert.equal(receipt.success, true, JSON.stringify(receipt));
  assert.equal(protectionResult[0].success, true);
  const after = await counts(dispatchWins);
  for (const field of ['sales', 'payments', 'cash', 'inventory', 'fin01']) assert.equal(after[field], before[field] + 1, field);
  assert.equal(after.stock.stock, before.stock.stock - 1);
  assert.equal(after.batch.stock, before.batch.stock - 1);
  assert.equal(after.stock.committed, before.stock.committed - 1);
  assert.equal(after.batch.committed, before.batch.committed - 1);
  assert.equal((await order(dispatchWins)).pos_financial_review_generation, protectionResult[0].generation);
  const linkedSale = await json("select jsonb_build_object('id',id,'folio',folio,'total',total,'ecommerceOrderId',ecommerce_order_id,'status',status)::text from public.pos_sales where license_id=" + q(tenant) + " and id=" + q(dispatchWins.draft));
  assert.equal(linkedSale.ecommerceOrderId, dispatchWins.id);
  assert.equal(linkedSale.total, 10);
  assert.ok(linkedSale.folio);
  const recovered = await json('select (' + op.receipt + " #> '{payload,result}')::text");
  assert.deepEqual(recovered, receipt);
  assert.deepEqual(await json('select (' + op.execute + "->'payload')::text"), receipt);
  assert.deepEqual(await counts(dispatchWins), after);
  reviewRejected(await complete(dispatchWins));
  reviewRejected(await cancel(dispatchWins));
  assert.deepEqual(await counts(dispatchWins), after);
  record('SQL-07', { status: 'PARTIAL', scope: 'dispatch wins against protection, not terminal close', actualConcurrentConnections: true, linkedSale, before, after });
  record('SQL-08', { status: 'PARTIAL', scope: 'pre-protection receipt and identical FIN01 replay', originalReceiptPreserved: true, noNewEffects: true });
  record('SQL-10', { status: 'BLOCKED', reason: 'Protected positive finalization requires a terminal protocol; legacy path passed.' });
  record('SQL-14', { status: 'NOT_RUN', reason: 'Dedicated FAR/FEFO workflow remains required; this clone is the real LOY writer fixture, not the complete FAR overlay.' });
  evidence.status = 'PASS';
} catch (error) {
  evidence.error = String(error.stack || error);
  evidence.stderr = error.stderr || null;
  throw error;
} finally {
  await write();
}
