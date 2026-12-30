import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';

assert.ok(process.argv.includes('--isolated-fixture'), 'Explicit isolated fixture acknowledgement required');
assert.equal(process.env.PGHOST, '127.0.0.1', 'Only loopback PostgreSQL is permitted');
assert.equal(process.env.PGDATABASE, 'pr338_integrated_fixture', 'Use the dedicated disposable database');
assert.ok(process.env.PGPORT && process.env.PSQL_BIN && process.env.PR338_LAB_EVIDENCE_DIR, 'PGPORT, PSQL_BIN and PR338_LAB_EVIDENCE_DIR are required');
const root = process.cwd();
const fixture = resolve(root, 'supabase/tests/fixtures/pr338-real-financial');
const evidence = resolve(process.env.PR338_LAB_EVIDENCE_DIR);
await mkdir(evidence, { recursive: true });
const exec = promisify(execFile);
const base = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT, '-d', 'pr338_integrated_fixture'];
const psql = process.env.PSQL_BIN;
const env = process.env;
const sleep = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
async function query(sql) {
  const r = await exec(psql, [...base, '-A', '-t', '-c', sql], { env, windowsHide: true, maxBuffer: 5_000_000 });
  return r.stdout.trim();
}
async function runFile(path, label) {
  try {
    const r = await exec(psql, [...base, '-f', path], { env, windowsHide: true, maxBuffer: 10_000_000 });
    await writeFile(join(evidence, label + '.log'), r.stdout + '\n' + r.stderr);
    return r.stdout;
  } catch (e) {
    await writeFile(join(evidence, label + '.log'), (e.stdout || '') + '\n' + (e.stderr || ''));
    throw new Error(label + ' failed: ' + (e.stderr || e.message));
  }
}
async function runSql(sql, label) {
  const file = join(evidence, label + '.sql');
  await writeFile(file, '\\set ON_ERROR_STOP on\n' + sql);
  return runFile(file, label);
}
const endpoint = await query("SELECT host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(endpoint, /^127\.0\.0\.1\|pr338_integrated_fixture\|17[0-9]{4}$/);
assert.equal(await query("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','private','auth') AND c.relkind IN ('r','p')"), '0', 'Database must be empty');
await writeFile(join(evidence, 'endpoint.txt'), endpoint + '\n');
await runFile(join(fixture,'01-schema.sql'),'01-schema.sql');
const functionSources = JSON.parse(await readFile(join(fixture,'02-function-sources.json'),'utf8'));
const generatedFunctions = join(evidence,'02-functions.sql');
await writeFile(generatedFunctions, '\\set ON_ERROR_STOP on\nSET check_function_bodies = off;\n' + functionSources.map(source=>source+';').join('\n'));
await runFile(generatedFunctions,'02-functions.sql');
for (const file of ['03-trigger-dependencies.sql','04-constraints-indexes-triggers.sql','05-policies.sql','06-function-acl.sql']) {
  await runFile(join(fixture, file), file);
}
const expectedHashes = JSON.parse(await readFile(join(fixture,'function-hashes.json'),'utf8'));
const functionNames = [...new Set(expectedHashes.map(row=>row.proname))];
const namesSql = functionNames.map(name=>"'" + name.replaceAll("'","''") + "'").join(',');
const hashRows = JSON.parse(await query("SELECT coalesce(json_agg(json_build_object('nspname',n.nspname,'proname',p.proname,'args',pg_get_function_identity_arguments(p.oid),'md5',md5(replace(pg_get_functiondef(p.oid),chr(13),'')),'sha256',encode(extensions.digest(replace(pg_get_functiondef(p.oid),chr(13),''),'sha256'),'hex')) ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),'[]'::json)::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.proname IN ("+namesSql+")"));
assert.deepEqual(hashRows, expectedHashes, 'Actual SQL function definitions must match the catalog snapshot');
await writeFile(join(evidence,'function-hashes-verified.json'), JSON.stringify(hashRows,null,2));
await runFile(resolve(root, 'supabase/migrations/20261026214837_restaurant_sale_dispatcher_guard_3d14.sql'), 'migration-3d14');
await runFile(join(fixture, 'seed-attempt-2.sql'), 'seed-actors');
const beforeAcl = await query("SELECT has_function_privilege('anon','public.pos_create_cloud_sale_cashier_inventory_legacy_r2b(text,text,text,text,jsonb,jsonb,jsonb,text,text)','execute')::text || '|' || has_function_privilege('anon','public.pos_execute_financial_operation_v1(text,text,text,text,text,text,text,jsonb)','execute')::text");
assert.equal(beforeAcl, 'false|true');

function request(n, mode) {
  const id = 'lab-race-' + n, product = id + '-product';
  if (mode === 'normal') return {
    cash_session_id:'lab-cash-a',
    sale:{id,subtotal:20,total:20,payment_method:'cash',amount_paid:20,balance_due:0,change_amount:0},
    items:[{id:id+'-line',product_id:product,product_name:'Synthetic race '+n,quantity:2,unit_price:10,line_subtotal:20,line_total:20}],
    payments:[{id:id+'-payment',method:'cash',amount:20,received_amount:20,change_amount:0}],
    restaurant_settlement:{parent_order_id:id,parent_order_version:'2026-10-01T00:00:00Z'}
  };
  return {
    parent_order_id:id,parent_order_version:'2026-10-01T00:00:00Z',split_group_id:id+'-group',cash_session_id:'lab-cash-b',
    children:[1,2].map(i=>({
      label:'person-'+i,
      sale:{id:id+'-child-'+i,subtotal:10,total:10,payment_method:'cash',amount_paid:10,balance_due:0,change_amount:0,metadata:{cloudInventoryEffects:true}},
      items:[{id:id+'-item-'+i,product_id:product,product_name:'Synthetic race '+n,quantity:1,unit_price:10,line_subtotal:10,line_total:10}],
      payments:[{id:id+'-pay-'+i,method:'cash',amount:10,received_amount:10,change_amount:0}]
    }))
  };
}
async function seed(n) {
  const id='lab-race-'+n, license='00000000-0000-0000-0000-000000000001';
  await runSql("BEGIN;\nINSERT INTO public.pos_products (id,license_id,name,name_key,price,cost,stock,track_stock) VALUES ('"+id+"-product','"+license+"','Synthetic race "+n+"','synthetic race "+n+"',10,4,20,true);\n"+
  "INSERT INTO public.pos_restaurant_orders (id,license_id,local_order_id,table_label,status,fulfillment_status,subtotal,total,updated_at) VALUES ('"+id+"-row','"+license+"','"+id+"','Lab race "+n+"','ready','ready',20,20,'2026-10-01T00:00:00Z');\n"+
  "INSERT INTO public.pos_restaurant_order_items (id,license_id,restaurant_order_id,local_line_id,product_id,product_name,quantity,unit_price,line_total) VALUES ('"+id+"-orderitem','"+license+"','"+id+"-row','"+id+"-line','"+id+"-product','Synthetic race "+n+"',2,10,20);\nCOMMIT;\n", 'seed-'+n);
}
function raceSql(n, mode, hold, barrier, role) {
  const j=JSON.stringify(request(n,mode)), normal=mode==='normal';
  const op=normal?'sale.cashier_inventory':'sale.split';
  const actor=normal?'admin:00000000-0000-0000-0000-0000000000aa':'staff:00000000-0000-0000-0000-0000000000ab';
  const session=normal?'lab-cash-a':'lab-cash-b', station=normal?'lab-station-a':'lab-station-b';
  const device=normal?'lab-device-a':'lab-device-b',token=normal?'lab-device-token-a':'lab-device-token-b',sessionToken=normal?'lab-admin-session':'lab-staff-session';
  return "\\set ON_ERROR_STOP on\nSET application_name='pr338race"+n+mode+"';\nBEGIN;\n"+
    (barrier?'SELECT pg_advisory_xact_lock_shared(338003);\n':'')+
    "SELECT private.financial_operation_hash('"+op+"',private.canonical_financial_request_v1('"+op+"','"+j+"'::jsonb),'"+actor+"','"+session+"','"+station+"') AS hash \\gset\n"+
    (role?'SET LOCAL ROLE anon;\n':'')+
    "SELECT public.pos_execute_financial_operation_v1('lab-license-a','"+device+"','"+token+"','"+sessionToken+"','lab-race-"+n+"-"+mode+"',:'hash','"+op+"','"+j+"'::jsonb)->>'success' AS success;\n"+
    (hold?'SELECT pg_sleep(12);\n':'')+"COMMIT;\n";
}
function start(file) {
  const child=spawn(psql,[...base,'-f',file],{env,windowsHide:true});
  let out='',err='';
  child.stdout.on('data',x=>{out+=x}); child.stderr.on('data',x=>{err+=x});
  return new Promise(resolveDone=>child.on('close',code=>resolveDone({code,out,err})));
}
async function waitFor(sql, expected, limit=35) {
  for(let i=0;i<limit;i++){await sleep(250);if(await query(sql)===expected)return true}
  return false;
}
async function finalState(n) {
  return query("SELECT (SELECT stock FROM public.pos_products WHERE id='lab-race-"+n+"-product')||'|'||(SELECT count(*) FROM public.pos_sales WHERE id LIKE 'lab-race-"+n+"%')||'|'||(SELECT count(*) FROM public.pos_sale_payments WHERE sale_id LIKE 'lab-race-"+n+"%')||'|'||(SELECT count(*) FROM public.pos_cash_movements WHERE sale_id LIKE 'lab-race-"+n+"%')||'|'||(SELECT count(*) FROM public.pos_inventory_movements WHERE product_id='lab-race-"+n+"-product')||'|'||(SELECT payment_status||'|'||status||'|'||(checkout_closed_at IS NOT NULL)::text FROM public.pos_restaurant_orders WHERE id='lab-race-"+n+"-row')");
}
async function controlled(n, winner) {
  await seed(n);
  const loser=winner==='normal'?'split':'normal', wf=join(evidence,'race-'+n+'-'+winner+'.sql'), lf=join(evidence,'race-'+n+'-'+loser+'.sql');
  await writeFile(wf,raceSql(n,winner,true,false,false));await writeFile(lf,raceSql(n,loser,false,false,false));
  const wp=start(wf);
  assert.ok(await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name='pr338race"+n+winner+"' AND wait_event='PgSleep'",'1'), 'Winner never held transaction');
  const lp=start(lf);
  assert.ok(await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name='pr338race"+n+loser+"' AND wait_event_type='Lock' AND wait_event='advisory'",'1'), 'Loser did not overlap');
  const [w,l]=await Promise.all([wp,lp]);
  assert.equal(w.code,0,w.err);assert.match(w.out,/\btrue\b/);assert.notEqual(l.code,0);assert.match(l.err,/RESTAURANT_ORDER_(ALREADY_PAID|NOT_ACTIVE)/);
  const state=await finalState(n),expected=winner==='normal'?'18|1|1|1|1|paid|delivered|true':'18|2|2|2|2|paid|delivered|true';
  assert.equal(state,expected);
  await writeFile(join(evidence,'race-'+n+'.json'),JSON.stringify({winner,overlap:'Lock:advisory',w,l,state},null,2));
}
await controlled(24,'normal');
await controlled(22,'split');
await seed(25);
const nf=join(evidence,'race-25-normal.sql'),sf=join(evidence,'race-25-split.sql'),bf=join(evidence,'race-25-barrier.sql');
await writeFile(nf,raceSql(25,'normal',false,true,false));await writeFile(sf,raceSql(25,'split',false,true,false));
await writeFile(bf,"SET application_name='pr338barrier25'; SELECT pg_advisory_lock(338003); SELECT pg_sleep(12); SELECT pg_advisory_unlock(338003);");
const barrier=start(bf);
assert.ok(await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name='pr338barrier25' AND wait_event='PgSleep'",'1'));
const normal=start(nf),split=start(sf);
assert.ok(await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name IN ('pr338race25normal','pr338race25split') AND wait_event_type='Lock' AND wait_event='advisory'",'2'), 'Both calls did not reach the barrier');
const [nr,sr,br]=await Promise.all([normal,split,barrier]);
assert.equal(br.code,0);assert.equal([nr.code,sr.code].filter(x=>x===0).length,1);assert.match((nr.code===0?nr:sr).out,/\btrue\b/);
const failed=nr.code===0?sr:nr;assert.match(failed.err,/RESTAURANT_ORDER_(ALREADY_PAID|NOT_ACTIVE)/);
const simultaneous=await finalState(25);assert.equal(simultaneous,nr.code===0?'18|1|1|1|1|paid|delivered|true':'18|2|2|2|2|paid|delivered|true');
await writeFile(join(evidence,'race-25.json'),JSON.stringify({barrier:true,nr,sr,simultaneous},null,2));
await runFile(join(fixture,'race-24-replay.sql'),'replay-and-second-identity');
await runFile(join(fixture,'legacy-real-replay.sql'),'legacy-real-replay');
await runFile(join(fixture,'split-replay.sql'),'split-replay');
await seed(14);await runFile(join(fixture,'candidate-subtxn.sql'),'subtransaction');
await seed(26);
const limiterBefore = Number(await query("SELECT coalesce(sum(request_count),0) FROM public.pos_rpc_rate_limits WHERE license_key='lab-license-a' AND device_fingerprint='lab-device-a' AND rpc_name='pos_create_cloud_sale_cashier'"));
await writeFile(join(evidence,'api-admin.sql'),raceSql(26,'normal',false,false,true));assert.match(await runFile(join(evidence,'api-admin.sql'),'api-admin'),/\btrue\b/);assert.equal(await finalState(26),'18|1|1|1|1|paid|delivered|true');
const limiterAfter = Number(await query("SELECT coalesce(sum(request_count),0) FROM public.pos_rpc_rate_limits WHERE license_key='lab-license-a' AND device_fingerprint='lab-device-a' AND rpc_name='pos_create_cloud_sale_cashier'"));
assert.equal(limiterAfter, limiterBefore + 1, 'Nested cashier rate limit must be preserved');
await seed(29);await runFile(join(fixture,'rate-limit-block.sql'),'rate-limit-block');
await seed(27);await writeFile(join(evidence,'api-staff.sql'),raceSql(27,'split',false,false,true));assert.match(await runFile(join(evidence,'api-staff.sql'),'api-staff'),/\btrue\b/);assert.equal(await finalState(27),'18|2|2|2|2|paid|delivered|true');
await runFile(join(fixture,'seed-negative-actors.sql'),'seed-negative-actors');
await runFile(join(fixture,'c11-negative.sql'),'c11-negative');
await runFile(join(fixture,'guard-negative.sql'),'guard-negative');
await runFile(join(fixture,'cashier-service.sql'),'cashier-service');
await runFile(join(fixture,'batch-sale.sql'),'batch-sale');
await runFile(join(fixture,'ordinary-sale.sql'),'ordinary-sale');
await runFile(join(fixture,'orphan-guard.sql'),'orphan-guard');
for(const n of [11,12,13]) {
  await seed(n);
  await runFile(join(fixture,'payment-'+n+'.sql'),'payment-'+n);
  await runFile(join(fixture,'payment-'+n+'.sql'),'payment-'+n+'-replay');
}
await runSql("DO $$ BEGIN "+
"IF (SELECT count(*) FROM public.pos_sale_payments WHERE sale_id='lab-race-11' AND method='cash' AND amount=20 AND received_amount=25 AND change_amount=5)<>1 OR (SELECT count(*) FROM public.pos_cash_movements WHERE sale_id='lab-race-11' AND amount=20 AND cash_station_id='lab-station-a')<>1 THEN RAISE EXCEPTION 'cash/change mismatch'; END IF; "+
"IF (SELECT count(*) FROM public.pos_sale_payments WHERE sale_id='lab-race-12' AND method='card' AND amount=20)<>1 OR (SELECT count(*) FROM public.pos_cash_movements WHERE sale_id='lab-race-12')<>0 THEN RAISE EXCEPTION 'card mismatch'; END IF; "+
"IF (SELECT count(*) FROM public.pos_sale_payments WHERE sale_id='lab-race-13')<>2 OR (SELECT count(*) FROM public.pos_cash_movements WHERE sale_id='lab-race-13' AND amount=8 AND cash_station_id='lab-station-a')<>1 THEN RAISE EXCEPTION 'mixed mismatch'; END IF; END $$;\n",'payment-assertions');
await runFile(join(fixture,'credit-full-replay.sql'),'credit-full');
await runFile(join(fixture,'customer-payment.sql'),'customer-payment');
await runFile(join(fixture,'credit-initial-3.sql'),'credit-initial');
await runFile(join(fixture,'credit-initial-3-replay.sql'),'credit-initial-replay');
await runFile(join(fixture,'initial-receipt-assert.sql'),'initial-receipt-assert');
assert.equal(await query("SELECT debt||'|'||(SELECT stock FROM public.pos_products WHERE id='lab-credit-product-3')||'|'||(SELECT count(*) FROM public.pos_customer_ledger WHERE customer_id='lab-customer-3')||'|'||(SELECT count(*) FROM public.pos_cash_movements WHERE sale_id='lab-credit-3') FROM public.pos_customers WHERE id='lab-customer-3'"),'15.00|18|2|1');
await runFile(join(fixture,'cancel-credit-3.sql'),'cancel-credit');
await runFile(join(fixture,'cancel-credit-3.sql'),'cancel-credit-replay');
await runFile(join(fixture,'cancel-replay-assert.sql'),'cancel-replay-assert');
assert.equal(await query("SELECT debt||'|'||(SELECT stock FROM public.pos_products WHERE id='lab-credit-product-3')||'|'||(SELECT count(*) FROM public.pos_customer_ledger WHERE customer_id='lab-customer-3')||'|'||(SELECT count(*) FROM public.pos_sale_cancellations WHERE sale_id='lab-credit-3') FROM public.pos_customers WHERE id='lab-customer-3'"),'0.00|20|4|1');
await runSql("DO $$ DECLARE r jsonb; BEGIN r:=public.pos_cancel_cloud_sale('lab-license-a','lab-device-b','lab-device-token-b','lab-staff-session','lab-race-24','Synthetic denied','lab-denied-cancel-24'); IF r->>'code'<>'POS_PERMISSION_DENIED:refunds' THEN RAISE EXCEPTION 'wrong denial: %',r; END IF; IF (SELECT status FROM public.pos_sales WHERE id='lab-race-24')<>'closed' OR (SELECT stock FROM public.pos_products WHERE id='lab-race-24-product')<>18 THEN RAISE EXCEPTION 'denied cancellation effects'; END IF; END $$;\n",'denied-cancellation');
// Load the unmodified runtime statements from the shipped protocol migration.
// The fixture uses a catalog snapshot and therefore cannot replay its historical deployment ledger guard.
const protocolMigration = await readFile(resolve(root, 'supabase/migrations/20261023033028_fin01_cloud_sync_protocol_v2_r1.sql'), 'utf8');
const runtimeStatements = (start, end) => {
  const from = protocolMigration.indexOf(start);
  const to = protocolMigration.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, 'FIN01 v2 fixture source anchors must exist');
  return protocolMigration.slice(from, to);
};
await runSql('SET check_function_bodies = off;\n' +
  runtimeStatements('create table private.pos_fin01_qa_pilots_v2', 'create or replace function public.pos_fin01_sync_contract_v1(') +
  runtimeStatements('do $dispatcher$', 'alter function private.pos_fin01_validate_sync_contract_v2'), 'fin01-v2-fixture-runtime');
await runFile(resolve(root, 'supabase/migrations/20261129143225_loy_00_2_cloud_cashier_customer_identity.sql'), 'loy-cashier-identity-migration');
const identityResult = await runFile(resolve(root, 'supabase/tests/loy_00_2_cloud_cashier_customer_identity_test.sql'), 'loy-fin01-v2-identity');
const rejection = identityResult.split('\n').find(line => line.trim().startsWith('{'));
assert.ok(rejection, 'FIN01 v2 must emit the PostgreSQL rejection');
await writeFile(join(evidence, 'loy-v2-rejection.json'), JSON.stringify(JSON.parse(rejection)));
if (process.argv.includes('--loy-fix-prod')) {
  const bridge = await readFile(resolve(root, 'supabase/migrations/20261102065554_restaurant_cloud_transition_bridge_v1.sql'), 'utf8');
  const credit = await readFile(resolve(root, 'supabase/migrations/20261108051235_lanzo_staff_credit_sales_permission_stage_5a.sql'), 'utf8');
  const candidate = await readFile(resolve(root, 'supabase/migrations/20261202220000_loy_fix_prod_checkout_discount.sql'), 'utf8');
  const slice = (source, start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, 'Missing LOY-FIX-PROD fixture source boundary');
    return source.slice(from, to);
  };
  const authorizer = functionSources.find(source =>
    source.startsWith('CREATE OR REPLACE FUNCTION private.r2b_authorize_sale_financial_request_v1(')
  );
  assert.ok(authorizer);
  const bridgeAdmission = "perform private.enter_restaurant_financial_transition_write_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,jsonb_build_object('sale',p_sale));";
  const productionAuthorizer = authorizer.replace('\nbegin\n', `\nbegin\n  ${bridgeAdmission}\n`);
  await runSql('SET check_function_bodies = off;\n'
    + slice(bridge, 'create table private.restaurant_cloud_contract_state', 'create table private.restaurant_admin_activation')
    + slice(bridge, 'create function private.enter_restaurant_financial_transition_write_v1', 'create function private.pr352_r6_outer_begin_position_v1')
    + productionAuthorizer + ';\n'
    + slice(credit, 'create or replace function private.assert_pos_credit_sale_permission', 'do $financial_authorizer$')
    + slice(credit, 'do $financial_authorizer$', 'commit;')
    + slice(protocolMigration, 'create or replace function private.pos_fin01_create_credit_rate_limited_v2', 'do $dispatcher$')
    + slice(candidate, 'do $migration$', 'do $history$'), 'loy-fix-prod-checkout-migration');

  const mapperBundle = join(evidence, 'loy-fix-prod-mapper.mjs');
  const { build } = await import('esbuild');
  await build({
    entryPoints: [resolve(root, 'scripts/qa/financial-checkout/loy-fix-prod-mapper.mjs')],
    bundle: true, format: 'esm', platform: 'node', outfile: mapperBundle
  });
  const { stdout } = await exec(process.execPath, [mapperBundle]);
  const mappedPayloads = JSON.stringify(JSON.parse(stdout));
  assert.ok(!mappedPayloads.includes('$payload$'));
  const writerTest = await readFile(resolve(root, 'supabase/tests/loy_fix_prod_checkout_writer_test.sql'), 'utf8');
  const writerResult = await runSql(writerTest.replace('@@MAPPED_CHECKOUTS@@', () => mappedPayloads), 'loy-fix-prod-checkout-writer');
  assert.match(writerResult, /ROLLBACK/);
}
if (process.argv.includes('--loy-credit-refund')) {
  const historical = await readFile(resolve(root, 'supabase/migrations/20261022135915_fin01_historical_credit_owner_authorization.sql'), 'utf8');
  await runSql(historical.slice(historical.indexOf('create table private.pos_historical_credit_authorizations'), historical.indexOf('create function private.canonical_historical_credit_manifest_v1')), 'loy-refund-historical-tables');
  const paymentPermission = await readFile(resolve(root, 'supabase/migrations/20261108074334_lanzo_staff_customer_payments_permission_stage_5b.sql'), 'utf8');
  const start = paymentPermission.indexOf('create or replace function private.assert_customer_payment_permission');
  await runSql(paymentPermission.slice(start, paymentPermission.indexOf('alter function private.assert_customer_payment_permission', start)), 'loy-refund-payment-permission');
  await runSql(runtimeStatements('create or replace function public.pos_record_customer_payment_v2(', 'create or replace function private.pos_fin01_create_credit_rate_limited_v2('), 'loy-refund-payment-v2');
  await runFile(resolve(root, 'supabase/tests/fixtures/loy-credit-reversal/effective-writers.sql'), 'loy-refund-effective-writers');
  await runFile(resolve(root, 'supabase/migrations/20261203055210_loy_credit_allocation_reversal_v1.sql'), 'loy-refund-migration');
  if (process.argv.includes('--loy-fix-r2')) {
    const legacyDispatcher = await readFile(resolve(root, 'supabase/migrations/20261113185604_p0_layaway_cancel_requires_refunds.sql'), 'utf8');
    const dispatcherStart = legacyDispatcher.indexOf('CREATE OR REPLACE FUNCTION public.pos_execute_financial_operation_v1(');
    const dispatcherEnd = legacyDispatcher.indexOf('\nCREATE OR REPLACE FUNCTION ', dispatcherStart);
    assert.ok(dispatcherStart >= 0 && dispatcherEnd > dispatcherStart,
      'R2 must seed the exact effective production v1 dispatcher source');
    await runSql('SET check_function_bodies = off;\n' + legacyDispatcher.slice(dispatcherStart, dispatcherEnd),
      'loy-fix-r2-effective-v1-dispatcher-fixture');
    await runFile(resolve(root, 'supabase/migrations/20261203213000_loy_fix_r2_financial_legacy_compat.sql'), 'loy-fix-r2-financial-legacy-migration');
  }
  await runFile(resolve(root, 'supabase/tests/loy_credit_allocation_reversal_test.sql'), 'loy-credit-refund');
}
if (process.argv.includes('--loy-reservation-conversion')) {
  const migrations = resolve(root, 'supabase/migrations');
  const first = await readFile(join(migrations, '20260910030440_ecommerce_phase3_stock_reservations.sql'), 'utf8');
  const model = await readFile(join(migrations, '20260715190958_ecom_products_model_1.sql'), 'utf8');
  const foundation = await readFile(join(migrations, '20260710023642_ecom_db_1_portal_foundation.sql'), 'utf8');
  const orderEvents = foundation.indexOf('create table if not exists public.ecommerce_order_events');
  const tracking = await readFile(join(migrations, '20260712235439_ecom_orders_2_tracking_schema.sql'), 'utf8');
  const wholesale = await readFile(join(migrations, '20260725081822_ecom_business_capabilities_wholesale_1.sql'), 'utf8');
  const tiers = wholesale.indexOf('create table if not exists public.ecommerce_published_wholesale_tiers');
  const variants = model.indexOf('create table if not exists public.ecommerce_published_product_variants');
  const holds = await readFile(join(migrations, '20260910075733_ecommerce_phase3_fulfillment_reservation_hold_r1.sql'), 'utf8');
  const conversion = await readFile(join(migrations, '20260713061218_ecom_orders_2_3_pos_preparation_fulfillment_sync.sql'), 'utf8');
  const orderStatus = await readFile(join(migrations, '20260713002329_ecom_orders_2_conversion_independence_hardening.sql'), 'utf8');
  const lifecycle = await readFile(join(migrations, '20260829024753_ecom_order_lifecycle_stabilization_v1.sql'), 'utf8');
  const errors = await readFile(join(migrations, '20260713011641_ecom_orders_2_1_terminal_fulfillment_policy.sql'), 'utf8');
  const notifications = await readFile(join(migrations, '20260710174725_ecom_rpc_2_order_management.sql'), 'utf8');
  const draft = await readFile(join(migrations, '20260711024125_ecom_pos_1_prepare_order_draft.sql'), 'utf8');
  const singleAuthorization = await readFile(join(migrations, '20260713024130_ecom_orders_2_2_pos_single_authorization.sql'), 'utf8');
  const fulfillmentState = await readFile(join(migrations, '20260713003008_ecom_orders_2_converted_fulfillment_visibility.sql'), 'utf8');
  const publicContracts = await readFile(join(migrations, '20260710023743_ecom_rpc_1_public_contracts.sql'), 'utf8');
  const conversionState = await readFile(join(migrations, '20260712032334_ecom_pos_3_conversion_state_rpc.sql'), 'utf8');
  const cancelConversion = await readFile(join(migrations, '20260712032421_ecom_pos_3_cancel_conversion_rpc.sql'), 'utf8');
  const draftRelease = await readFile(join(migrations, '20260712032510_ecom_pos_3_admin_release_fail_closed.sql'), 'utf8');
  const definition = (source, name, schema = 'private') => {
    let start = source.indexOf('create or replace function ' + schema + '.' + name + '(');
    if (start < 0) start = source.indexOf('create function ' + schema + '.' + name + '(');
    assert.ok(start >= 0, name);
    const body = source.slice(start);
    const delimiter = body.match(/\bas (\$\w*\$)/i)[1];
    return body.slice(0, body.indexOf(delimiter + ';') + delimiter.length + 1);
  };
  const fulfillmentSchemaStart = holds.indexOf('alter table public.ecommerce_orders\n  add column if not exists stock_reservation_phase');
  const fulfillmentSchemaEnd = holds.indexOf('create or replace function private.ecommerce_fulfillment_hold_minutes(', fulfillmentSchemaStart);
  assert.ok(fulfillmentSchemaStart >= 0 && fulfillmentSchemaEnd > fulfillmentSchemaStart,
    'Fulfillment reservation schema source anchors must exist');
  await runSql([
    'begin;',
    foundation.slice(orderEvents, foundation.indexOf('\n);', orderEvents) + 3),
    ...['tracking_keys','tracking_tokens','fulfillment_events'].map(name => {
      const index = tracking.indexOf('create table if not exists private.ecommerce_order_' + name);
      return tracking.slice(index, tracking.indexOf('\n);', index) + 3);
    }),
    wholesale.slice(tiers, wholesale.indexOf('\n);', tiers) + 3),
    model.slice(variants, model.indexOf('\n);', variants) + 3),
    first.slice(first.indexOf('create table if not exists public.ecommerce_order_inventory_reservations'),
      first.indexOf('\n);', first.indexOf('create table if not exists public.ecommerce_order_inventory_reservation_events')) + 3),
    holds.slice(fulfillmentSchemaStart, fulfillmentSchemaEnd),
    ...['ecommerce_reservation_feature_enabled', 'ecommerce_record_reservation_event'].map(name => definition(first,name)),
    ...['ecommerce_normalize_whatsapp_phone', 'ecommerce_url_encode_text', 'ecommerce_build_whatsapp_url'].map(name => definition(publicContracts,name)),
    definition(notifications,'ecommerce_orders_authorize_v1'),
    definition(lifecycle,'ecommerce_orders_error_v1'),
    definition(draft,'ecommerce_order_event_public_payload_v1'),
    definition(notifications,'broadcast_ecommerce_order_change_v1'),
    definition(draft,'ecommerce_pos_draft_authorize_v1'),
    definition(errors,'ecommerce_order_fulfillment_terminal_v1'),
    definition(fulfillmentState,'ecommerce_initialize_order_fulfillment_v1'),
    definition(fulfillmentState,'ecommerce_record_initial_fulfillment_v1'),
    definition(orderStatus,'ecommerce_order_public_status_v1'),
    definition(lifecycle,'ecommerce_order_payment_registered_v1'),
    definition(lifecycle,'ecommerce_fulfillment_public_json_v1'),
    definition(lifecycle,'ecommerce_admin_get_order','public'),
    definition(conversionState,'ecommerce_pos_sale_lookup_v2'),
    definition(holds,'ecommerce_fulfillment_hold_minutes'),
    ...['ecommerce_reserve_order_item_stock', 'ecommerce_hold_order_reservations_for_fulfillment',
      'ecommerce_revalidate_order_stock_for_fulfillment', 'ecommerce_finalize_order_stock_reservations',
      'ecommerce_require_fulfillment_reservation_trigger'].map(name => definition(holds,name)),
    definition(holds,'ecommerce_expire_abandoned_stock_reservations'),
    definition(holds,'ecommerce_order_pos_snapshot_v1'),
    definition(conversion,'ecommerce_ensure_pos_preparing_fulfillment_v1'),
    definition(singleAuthorization,'ecommerce_admin_claim_pos_draft_authorized_v1'),
    ...['ecommerce_admin_confirm_pos_draft_authorized_v1', 'ecommerce_begin_pos_conversion_authorized_v1',
      'ecommerce_complete_pos_conversion_authorized_v1'].map(name => definition(conversion,name)),
    definition(holds,'ecommerce_admin_accept_order','public'),
    ...['ecommerce_admin_claim_pos_draft', 'ecommerce_admin_confirm_pos_draft',
      'ecommerce_begin_pos_conversion', 'ecommerce_complete_pos_conversion'].map(name => definition(singleAuthorization,name,'public')),
    definition(conversionState,'ecommerce_get_pos_conversion_state','public'),
    definition(cancelConversion,'ecommerce_cancel_pos_conversion','public'),
    definition(draftRelease,'ecommerce_admin_release_pos_draft','public'),
    'drop trigger if exists ecommerce_orders_initialize_fulfillment on public.ecommerce_orders;',
    'create trigger ecommerce_orders_initialize_fulfillment before insert or update of status on public.ecommerce_orders for each row execute function private.ecommerce_initialize_order_fulfillment_v1();',
    'drop trigger if exists ecommerce_orders_record_initial_fulfillment on public.ecommerce_orders;',
    'create trigger ecommerce_orders_record_initial_fulfillment after update of status on public.ecommerce_orders for each row execute function private.ecommerce_record_initial_fulfillment_v1();',
    'drop trigger if exists ecommerce_orders_require_fulfillment_reservation on public.ecommerce_orders;',
    'create trigger ecommerce_orders_require_fulfillment_reservation before update of status, fulfillment_status, pos_conversion_status, converted_sale_id on public.ecommerce_orders for each row execute function private.ecommerce_require_fulfillment_reservation_trigger();',
    'commit;'
  ].join('\n'), 'loy-reservation-conversion-base');
  await runFile(join(migrations, '20261203041351_loy_fix_residual_ecommerce_reservation_sync.sql'), 'loy-reservation-sync-migration');
  const cashStations = await readFile(join(migrations, '20260829140000_cash_multi_admin_stations.sql'), 'utf8');
  const cashStationStart = cashStations.indexOf('create or replace function public.pos_get_cash_station_state(');
  const cashStationGrant = cashStations.indexOf('grant execute on function public.pos_get_cash_station_state(', cashStationStart);
  assert.ok(cashStationStart >= 0 && cashStationGrant > cashStationStart, 'Cash station RPC source anchors must exist');
  const cashStationEnd = cashStations.indexOf(';', cashStationGrant) + 1;
  assert.ok(cashStationEnd > cashStationGrant, 'Cash station RPC grant source must be complete');
  await runSql(cashStations.slice(cashStationStart, cashStationEnd), 'loy-r3-cash-station-reader');
  const saleReader = await readFile(join(migrations, '20260625112333_fase6a_ventas_cloud_base.sql'), 'utf8');
  await runSql(definition(saleReader, 'pos_get_sale', 'public'), 'loy-r3-sale-reader');
  const cashProjection = await readFile(join(migrations, '20260831213345_cash_current_session_read_projection_r1.sql'), 'utf8');
  await runSql(definition(cashProjection, 'project_pos_cash_session_totals'), 'loy-r3-cash-session-projection');
  const cashSessionReader = await readFile(join(migrations, '20260908075954_cash_station_labels_read_r1.sql'), 'utf8');
  await runSql([
    definition(cashSessionReader, 'pos_cash_session_to_labeled_jsonb'),
    definition(cashSessionReader, 'pos_get_current_cash_session', 'public')
  ].join('\n'), 'loy-r3-cash-session-reader');
  const fin01Discovery = await readFile(join(migrations, '20261125001528_pos_snapshot_contract_discovery_v1.sql'), 'utf8');
  const discoveryStart = fin01Discovery.indexOf('create or replace function public.pos_fin01_sync_contract_v1(');
  const discoveryEnd = fin01Discovery.indexOf('-- Snapshot read capability', discoveryStart);
  assert.ok(discoveryStart >= 0 && discoveryEnd > discoveryStart, 'FIN01 discovery RPC source anchors must exist');
  await runSql(fin01Discovery.slice(discoveryStart, discoveryEnd), 'loy-r3-fin01-discovery-reader');
  await runSql(definition(fin01Discovery, 'pos_snapshot_sync_contract_v1', 'public'), 'loy-r3-snapshot-discovery-reader');
  await runFile(resolve(root, 'supabase/tests/loy_residual_reservation_sale_test.sql'), 'loy-reservation-sale');
}
if (process.argv.includes('--pos-ecom-review-fence')) {
  assert.ok(process.argv.includes('--loy-reservation-conversion'), 'Review fence requires the real ecommerce lifecycle fixture');
  // Clone after real definitions and rolled-back assertions, before the
  // separate refund concurrency seed commits a protocol-2 pilot and effects.
  // The original fixture remains unchanged for all existing scenarios.
  const clone = await exec(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1',
    '-p', process.env.PGPORT, '-d', 'postgres', '-c',
    'create database pos_ecom_recovery_fence template pr338_integrated_fixture'],
    { env, windowsHide: true, maxBuffer: 5_000_000 });
  await writeFile(join(evidence, 'pos-ecom-review-clone.log'), clone.stdout + '\n' + clone.stderr);
}
if (process.argv.includes('--loy-credit-refund')) {
  // The preceding tests roll back. Seed the same isolated data for two real connections.
  const refundFixture = await readFile(resolve(root, 'supabase/tests/loy_credit_allocation_reversal_test.sql'), 'utf8');
  const seedEnd = refundFixture.indexOf("  begin\n    perform pg_temp.loy_fin01('customer.allocation_refund','refund-test-closed'");
  const helperStart = refundFixture.indexOf('create function pg_temp.loy_fin01');
  const helperEnd = refundFixture.indexOf('do $test$');
  assert.ok(seedEnd > helperEnd && helperEnd > helperStart && helperStart > 0);
  await runSql(refundFixture.slice(0, seedEnd) + 'end;\n$test$;\ncommit;', 'loy-refund-concurrency-seed');
  const helper = refundFixture.slice(helperStart, helperEnd);
  const refundRequest = (saleId) => `jsonb_build_object('sale_id','${saleId}', 'payment_id',
    (select id from pos_customer_ledger where idempotency_key='refund-test-payment'),
    'reason','Concurrent test','cash_session_id','refund-cash')`;
  const refundCall = (key, saleId) => `select pg_temp.loy_fin01('customer.allocation_refund','${key}',${refundRequest(saleId)});`;
  const overlap = async (label, winner, competitor, rejection = null) => {
    const winnerFile = join(evidence, label + '-winner.sql');
    const otherFile = join(evidence, label + '-competitor.sql');
    const app = (role) => `loy-${label}-${role}`;
    const sql = (role, action, hold) => [
      'begin;', `set application_name='${app(role)}';`, helper, action, hold ? 'select pg_sleep(6);' : '', 'commit;'
    ].join('\n');
    await writeFile(winnerFile, sql('winner', winner, true));
    await writeFile(otherFile, sql('competitor', competitor, false));
    const first = start(winnerFile);
    assert.ok(await waitFor(`select count(*) from pg_stat_activity where application_name='${app('winner')}' and wait_event='PgSleep'`, '1'), label + ' did not hold the writer lock');
    const second = start(otherFile);
    assert.ok(await waitFor(`select count(*) from pg_stat_activity where application_name='${app('competitor')}' and wait_event_type='Lock'`, '1'), label + ' did not overlap');
    const [committed, candidate] = await Promise.all([first, second]);
    assert.equal(committed.code, 0, committed.err);
    if (rejection) {
      assert.notEqual(candidate.code, 0);
      assert.match(candidate.err, rejection);
    } else {
      assert.equal(candidate.code, 0, candidate.err);
    }
    await writeFile(join(evidence, label + '.json'), JSON.stringify({ committed, candidate }, null, 2));
  };
  await overlap('allocation-replay', refundCall('race-allocation','refund-sale'), refundCall('race-allocation','refund-sale'));
  assert.equal(await query("select count(*) from pos_customer_ledger where sale_id='refund-sale' and reference_type='credit_allocation_refund_v1'"), '1');
  assert.equal(await query("select expected_cash_total from pos_cash_sessions where id='refund-cash'"), '70');
  const incoming = `select public.pos_record_customer_payment_v2('lab-license-a','lab-device-a','lab-device-token-a',
    'lab-admin-session','refund-customer',5,'tarjeta',null,'Concurrent payment',
    '[{"sale_id":"refund-sale","amount_applied":5}]','race-new-abono',
    '{"contract_version":2,"capabilities":["historical_credit_preservation_v1","customer_projection_safe_apply_v1","financial_operation_result_v1"]}');`;
  await overlap('payment-vs-cancel', incoming,
    `select pg_temp.loy_fin01('sale.credit_cancel_refunded','race-cancel',
      '{"sale_id":"refund-sale","reason":"Concurrent cancellation","cash_session_id":"refund-cash"}');`,
    /SALE_HAS_SUBSEQUENT_CUSTOMER_PAYMENTS/);
  assert.equal(await query("select status from pos_sales where id='refund-sale'"), 'closed');
  assert.equal(await query("select count(*) from pos_financial_operations where idempotency_key='race-cancel'"), '0');
  await overlap('close-vs-refund',
    `select pg_temp.loy_fin01('cash.close','race-close-till',jsonb_build_object(
      'cash_session_id','refund-cash','closing_counted_amount',70,'next_shift_fund',0,
      'expected_version',(select server_version from pos_cash_sessions where id='refund-cash')));`,
    refundCall('race-closed','refund-sister'), /CREDIT_REFUND_CASH_NOT_AUTHORIZED/);
  assert.equal(await query("select status from pos_cash_sessions where id='refund-cash'"), 'closed');
  assert.equal(await query("select count(*) from pos_customer_ledger where sale_id='refund-sister' and reference_type='credit_allocation_refund_v1'"), '0');
}
await writeFile(join(evidence,'result.json'),JSON.stringify({endpoint,normal:'18|1|1|1|1|paid|delivered|true',split:'18|2|2|2|2|paid|delivered|true',simultaneous,partial_credit:'20-5=15; reversed to 0',status:'PASS_FOR_EXECUTED_CASES'},null,2));
process.stdout.write('PR338 real financial lab: executed assertions passed; see evidence directory.\n');
