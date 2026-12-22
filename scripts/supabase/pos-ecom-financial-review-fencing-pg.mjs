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
const sqlWithApp = async (app, statement) =>
  (await psql('-c', 'begin;set local application_name='+q(app)+';'+statement+';commit;')).stdout.trim();
const jsonWithApp = async (app, statement) =>
  JSON.parse((await sqlWithApp(app,statement)).split('\n').filter(Boolean).at(-1));
const extractFunctionDefinition = (source, prefix, label) => {
  const start = source.indexOf(prefix);
  assert.ok(start >= 0, label + ' source anchor drift');
  const tail = source.slice(start);
  const delimiter = tail.match(/\bas (\$\w*\$)/i);
  assert.ok(delimiter, label + ' function delimiter missing');
  const end = tail.indexOf(delimiter[1] + ';') + delimiter[1].length + 1;
  assert.ok(end > delimiter.index, label + ' function end missing');
  return tail.slice(0, end);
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
    'Successor generation admission requires a terminal no-dispatch proof, the same authenticated actor/device, and an unexpired original claim and inventory reservation. The current-client fence cannot stop a disconnected legacy PWA with a separate local database.',
    'A missing Shadow row is not evidence that no Local sale occurred; protected ecommerce Shadow writes are rejected and the immutable Local receipt/outbox requires operator reconciliation.',
    'Positive Cloud resolution is limited to inventory cashier and credit sales with their original reserved identity. No-inventory ecommerce dispatch is not admitted by this protocol.',
    'Unknown historical Local outcomes cannot be rolled into a Cloud successor; keep those orders protected and use operator review while independent sales continue.'
  ]
};
const record = (id, detail) => { evidence.cases[id] = detail; console.log(id + ' ' + JSON.stringify(detail)); };
const write = () => writeFile(join(out, 'pos-ecom-review.json'), JSON.stringify(evidence, null, 2));
const assertEndpoint = await sql("select host(inet_server_addr()) || '|' || current_database() || '|' || current_setting('server_version_num')");
assert.match(assertEndpoint, /^127\.0\.0\.1\|pos_ecom_recovery_fence\|17[0-9]{4}$/);

const migration = 'supabase/migrations/20261209220000_pos_ecom_financial_review_fencing_v1.sql';
const correctiveMigration = 'supabase/migrations/20261212131414_pos_ecom_reconciliation_guards_v1.sql';
const readyConversionMigration = 'supabase/migrations/20261220065400_pos_ecom_ready_conversion_p1.sql';
const cloudRecoveryMigration = 'supabase/migrations/20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql';
const baseline = 'supabase/tests/loy_residual_reservation_sale_test.sql';
const baselineSql = await readFile(baseline, 'utf8');
const seedAnchor = '  insert into private.pos_fin01_qa_pilots_v2';
const beginAnchor = '  result := public.ecommerce_begin_pos_conversion(';
const confirmAnchor = '  result := public.ecommerce_admin_confirm_pos_draft(';
const freshAnchor = '  claim_result := public.ecommerce_admin_claim_pos_draft(';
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
  const end = uniqueAnchor(baselineSql, mode === 'reserved' ? seedAnchor : mode === 'idle' ? beginAnchor : mode === 'fresh' ? freshAnchor : confirmAnchor);
  let seed = baselineSql.slice(0, end) + 'end;\n$test$;\ncommit;';
  // The disposable suite now has twelve distinct published products.
  // Preserve the product guard and only raise the synthetic license limit.
  seed = seed.replace('"ecommerce_max_published_products":10', '"ecommerce_max_published_products":32');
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
  if(mode==='fresh') assert.equal(f.token,'');
  else assert.match(f.token, /^[0-9a-f-]{36}$/);
  return f;
};
const expire = f => sql("update public.ecommerce_orders set pos_claimed_at=now()-interval '1 hour',pos_claim_expires_at=now()-interval '30 minutes' where id=" + q(f.id));
const expireFulfillmentHold = f => sql("update public.ecommerce_orders set fulfillment_hold_expires_at=now()-interval '1 second' where id=" + q(f.id));
const expireReservation = async f => {
  await expireFulfillmentHold(f);
  return Number(await sql('select private.ecommerce_expire_abandoned_stock_reservations()'));
};
const order = f => json('select to_jsonb(o)::text from public.ecommerce_orders o where id=' + q(f.id));
const fulfillmentVersion = async f => Number((await order(f)).fulfillment_version);
const originalOrder = async f => json("select (to_jsonb(o)-'pos_financial_review_generation'-'pos_financial_review'-'updated_at')::text from public.ecommerce_orders o where id=" + q(f.id));
const protectExpr = (f, auth = A, token = f.token) => rpc('ecommerce_protect_pos_financial_review_v1', auth, q(f.id), q(token));
const protect = (f, auth = A, token = f.token) => json('select ' + protectExpr(f, auth, token) + '::text');
const readReview = (f, auth = A) => call('ecommerce_get_pos_financial_review_v1', auth, q(f.id));
const claim = (f, auth = A) => call('ecommerce_admin_claim_pos_draft', auth, q(f.id), q('another-claim'));
const begin = f => call('ecommerce_begin_pos_conversion', A, q(f.id), q(f.token), q(f.draft), q(f.attempt), q(f.draft), q(f.key));
const cancel = f => call('ecommerce_cancel_pos_conversion', A, q(f.id), q(f.token), q(f.attempt), q(f.draft), q(f.key), q('synthetic-cancel'));
const release = f => call('ecommerce_admin_release_pos_draft', A, q(f.id), q(f.token), q('synthetic-release'));
const complete = (f, auth = A) => call('ecommerce_complete_pos_conversion', auth, q(f.id), q(f.token), q(f.draft), q(f.attempt), q(f.draft), q(f.key));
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
  return { execute, receipt, digest, key, payload, operationType: 'sale.cashier_inventory' };
};
const creditFinancial = (f, generation, customerId, amountPaid = 0, initialMethod = 'cash') => {
  const balanceDue = 10 - amountPaid;
  const requestValue = {
    cash_session_id: 'lab-cash-a', customer_id: customerId,
    sale: {
      id: f.draft, local_sale_id: f.draft, sales_channel: 'ecommerce',
      ecommerce_order_id: f.id, customer_id: customerId,
      subtotal: 10, total: 10, payment_method: amountPaid > 0 ? 'mixed_credit' : 'credit',
      amount_paid: amountPaid, balance_due: balanceDue, change_amount: 0,
      metadata: { ecommerceOrderId: f.id, ecommerceConversionKey: f.key }
    },
    items: [{ id: f.draft + '-line', product_id: f.product, batch_id: f.batch,
      ecommerce_order_item_id: f.item, product_name: 'Synthetic credit product', quantity: 1,
      unit_price: 10, line_subtotal: 10, line_total: 10 }],
    payments: amountPaid > 0 ? [{ id: f.draft + '-payment', method: initialMethod, amount: amountPaid,
      received_amount: amountPaid, change_amount: 0 }] : []
  };
  const payload = q(JSON.stringify(requestValue)) + '::jsonb';
  const key = f.key + ':' + generation;
  const digest = "private.financial_operation_hash('sale.credit',private.canonical_financial_request_v1('sale.credit'," + payload + ")," +
    q(actor) + ",'lab-cash-a','lab-station-a')";
  const execute = rpc('pos_execute_financial_operation_v2', A, q(key), digest, q('sale.credit'), payload, q(contract) + '::jsonb');
  const receipt = rpc('pos_get_financial_operation_receipt_v2', A, q(key), digest, q(contract) + '::jsonb');
  return { operationType: 'sale.credit', requestValue, payload, key, digest, execute, receipt };
};
const activeKey = (f,n=1)=>f.key+':'+uid(900+n);
const activeOp=(f,n=1)=>financial(f,false,2,activeKey(f,n));
const acquireExpr=(f,op,auth=A)=>rpc('ecommerce_acquire_pos_cloud_authority_v1',auth,q(f.id),q(op.key),op.digest,op.payload,q(op.operationType||'sale.cashier_inventory'));
const acquire=(f,op,auth=A)=>json('select '+acquireExpr(f,op,auth)+'::text');
const prepareExpr=(f,auth=A)=>rpc('ecommerce_prepare_pos_cloud_authority_v1',auth,q(f.id));
const prepare=(f,auth=A)=>json('select '+prepareExpr(f,auth)+'::text');
const readPreparationV2=(f,auth=A)=>call('ecommerce_get_pos_cloud_preparation_v2',auth,q(f.id));
const prepareV2Expr=(f,mode,generation=null,auth=A)=>rpc('ecommerce_prepare_pos_cloud_authority_v2',auth,
  q(f.id),q(mode),generation?q(generation):'NULL');
const prepareV2=(f,mode,generation=null,auth=A)=>json('select '+prepareV2Expr(f,mode,generation,auth)+'::text');
const executeCashFinancial = (operationType,key,request,cashSessionId=null) => {
  const payload=q(JSON.stringify(request))+'::jsonb';
  const digest="private.financial_operation_hash("+q(operationType)+",private.canonical_financial_request_v1("+
    q(operationType)+","+payload+"),"+q(actor)+","+(cashSessionId?q(cashSessionId):'NULL')+",'lab-station-a')";
  const expression=rpc('pos_execute_financial_operation_v2',A,q(key),digest,q(operationType),payload,q(contract)+'::jsonb');
  return json('select ('+expression+"->'payload')::text");
};
const executeActive=(f,gen,op,auth=A)=>rpc('ecommerce_execute_pos_cloud_authority_v1',auth,q(f.id),q(gen),q(op.key),op.digest,op.payload,q(contract)+'::jsonb',q(op.operationType||'sale.cashier_inventory'));
const closeExpr=(f,gen,op,auth=A)=>rpc('ecommerce_close_pos_cloud_authority_v1',auth,q(f.id),q(gen),q(op.key),op.digest);
const closeActive=(f,gen,op,auth=A)=>json('select '+closeExpr(f,gen,op,auth)+'::text');
const resolveCloudExpr = (f,generation,op,auth=A,hash=op.digest) =>
  rpc('ecommerce_resolve_pos_cloud_sale_v1',auth,q(f.id),q(f.token),q(generation),q(op.key),hash);
const resolveCloud = (f,generation,op,auth=A,hash=op.digest) =>
  json('select '+resolveCloudExpr(f,generation,op,auth,hash)+'::text');
const events = f => json("select jsonb_build_object(" +
  "'conversion',(select count(*) from public.ecommerce_order_events where license_id="+q(tenant)+" and order_id="+q(f.id)+" and event_type='order_converted_to_pos_sale'),"+
  "'productConsumed',(select count(*) from public.pos_sync_events where license_id="+q(tenant)+" and entity_id="+q(f.product)+" and metadata->>'transition'='consumed'),"+
  "'batchConsumed',(select count(*) from public.pos_sync_events where license_id="+q(tenant)+" and entity_id="+q(f.batch)+" and metadata->>'transition'='consumed'))::text");
const reconcileExpr = (f, auth = A) => rpc('ecommerce_reconcile_pos_financial_sale_v1', auth, q(f.id));
const reconcile = (f, auth = A) => json('select ' + reconcileExpr(f, auth) + '::text');
const financialSnapshot = async (f, auth = A) => {
  const authorization = await json('select private.ecommerce_pos_draft_authorize_v1(' +
    auth + ",'ecommerce_reconcile_pos_financial_sale_v1')::text");
  assert.equal(authorization.success, true, JSON.stringify(authorization));
  return json('select private.pos_ecom_order_financial_snapshot_v1(' +
    [q(f.id), q(tenant), q(JSON.stringify(authorization)) + '::jsonb'].join(',') + ')::text');
};
const updateFulfillment = (f, transition, version, key) => call(
  'ecommerce_admin_update_order_fulfillment', A, q(f.id), q(transition), String(version) + '::bigint', q(key), 'NULL'
);
const diagnoseFulfillmentFailure = async f => {
  const signature = 'public.ecommerce_admin_update_order_fulfillment(text,text,text,text,uuid,text,bigint,text,text)';
  const definition = await sql("select pg_get_functiondef('" + signature + "'::regprocedure)");
  const anchor = "return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');";
  assert.equal(definition.split(anchor).length, 2, 'Expected candidate fulfillment error mapping');
  const diagnosticDefinition = definition.replace(anchor,
    "return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',null," +
      "jsonb_build_object('diagnosticSqlstate',SQLSTATE,'diagnosticMessage',SQLERRM));");
  await sql(diagnosticDefinition);
  try {
    return await updateFulfillment(f, 'ready', await fulfillmentVersion(f), 'legacy-after-reconcile-diagnostic');
  } finally {
    await sql(definition);
  }
};
const fulfillmentRouteProbe = f => sql("begin;create temp table pos_ecom_fulfillment_probe_result(result text);" +
  "do $probe$ declare v_auth jsonb;v_order public.ecommerce_orders%rowtype;v_state text;v_message text;" +
  "v_actor_ref text;v_version bigint;begin begin " +
  "v_auth:=private.ecommerce_orders_authorize_v1('lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session','ecommerce_admin_update_order_fulfillment');" +
  "select o.* into v_order from public.ecommerce_orders o where o.id=" + q(f.id) + " for update;" +
  "v_actor_ref:=coalesce(nullif(v_auth->>'staff_user_id',''),nullif(v_auth->>'device_id',''));" +
  "v_version:=v_order.fulfillment_version+1;" +
  "update public.ecommerce_orders set fulfillment_status='ready',fulfillment_version=v_version," +
  "fulfillment_updated_at=now(),public_status_message=null,updated_at=now() where id=v_order.id returning * into v_order;" +
  "insert into private.ecommerce_order_fulfillment_events(order_id,portal_id,license_id,version,from_status,to_status,event_key,public_message,actor_type,actor_staff_id) values (" +
  "v_order.id,v_order.portal_id,v_order.license_id,v_version,'preparing','ready','legacy-after-reconcile',null,v_auth->>'actor_type',v_actor_ref);" +
  "insert into public.ecommerce_order_events(order_id,portal_id,license_id,event_type,actor_type,actor_ref,message,payload) values (" +
  "v_order.id,v_order.portal_id,v_order.license_id,'order_fulfillment_ready',v_auth->>'actor_type',v_actor_ref,'Pedido listo'," +
  "jsonb_strip_nulls(jsonb_build_object('fromStatus','preparing','toStatus','ready','version',v_version,'actorLabel',v_auth->>'actor_label','publicMessage',null,'financialStateUnchanged',true)));" +
  "perform private.broadcast_ecommerce_order_change_v1(v_order.license_id,v_order.id,v_order.status,'order_fulfillment_ready');" +
  "insert into pg_temp.pos_ecom_fulfillment_probe_result values('ok');" +
  "exception when others then get stacked diagnostics v_state=returned_sqlstate,v_message=message_text;" +
  "insert into pg_temp.pos_ecom_fulfillment_probe_result values(v_state||':'||v_message);end;end $probe$;" +
  "select result from pg_temp.pos_ecom_fulfillment_probe_result;rollback;");
const revalidateExpr = f => 'public.ecommerce_admin_revalidate_order_stock(' + [
  q('lab-license-a'), q('lab-device-a'), q('lab-device-token-a'), q(f.id), q('lab-admin-session')
].join(',') + ')';
const revalidate = f => json('select ' + revalidateExpr(f) + '::text');
const rejectedWriter = expression => "do $guard$ declare detail text; begin perform " + expression +
  "; raise exception 'EXPECTED_FENCING_REJECTION'; exception when sqlstate 'P0001' then " +
  "get stacked diagnostics detail=pg_exception_detail; " +
  "if sqlerrm <> 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' or detail is distinct from 'POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1' then raise; end if; end; $guard$;";
const rejectedShadowInsert = f => "do $guard$ declare detail text; begin " +
  "insert into public.pos_sales(id,license_id,local_sale_id,source_mode,sales_channel,ecommerce_order_id,idempotency_key,metadata) values (" +
  [q('ecom-review-shadow-blocked-' + f.label),q(tenant),q(f.draft),"'shadow'","'ecommerce'",q(f.id),q('ecom-review-shadow-key-' + f.label),
    q(JSON.stringify({ origin: 'ecommerce', ecommerceOrderId: f.id })) + '::jsonb'].join(',') +
  "); raise exception 'EXPECTED_FENCING_REJECTION'; exception when sqlstate 'P0001' then " +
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
  let winnerError;
  let contenderError;
  p1.catch(error => { winnerError=error; });
  let p2;
  try {
    await waitFor(a, "wait_event='PgSleep'");
    p2 = psql('-c', "begin;set local application_name=" + q(b) + ";" + second + ";commit;");
    p2.catch(error => { contenderError=error; });
    await waitFor(b, "wait_event_type='Lock'");
    const blocking = await json("select jsonb_build_object('blocked',count(*)=1,'winnerBlocksContender',coalesce(bool_and(a.pid=any(pg_blocking_pids(b.pid))),false))::text from pg_stat_activity a cross join pg_stat_activity b where a.application_name=" + q(a) + " and b.application_name=" + q(b));
    assert.deepEqual(blocking, { blocked: true, winnerBlocksContender: true });
    const results = await Promise.all([p1, p2]);
    return results.map(x => x.stdout.trim().split('\n').filter(Boolean).filter(x => x.startsWith('{')).map(JSON.parse));
  } catch (error) {
    // If a connection fails before reaching its barrier, preserve the real
    // PostgreSQL error instead of misdiagnosing it as a concurrency timeout.
    if(winnerError) throw winnerError;
    if(contenderError) throw contenderError;
    throw error;
  } finally {
    await Promise.allSettled([p1, ...(p2 ? [p2] : [])]);
  }
};

try {
  // Rebuild the deployed financial dependency lineage in this disposable
  // clone before the ecommerce candidate. The generic PR338 snapshot omits
  // the two live report RPC definitions that FAR-001 fingerprints, so load
  // the read-only production snapshot used by the existing FAR regression.
  await psql('-f', 'supabase/tests/fixtures/pharmacy-stage3-current-financial/far001-report-rpcs.sql');
  await psql('-f', 'supabase/migrations/20261119010000_far_001_pharmacy_financial_reports.sql');

  // FAR-COST consumes the exact CAD calendar helpers deployed immediately
  // before it. Load only that established dependency slice in this fixture.
  const timezoneColumn = 'alter table public.business_profiles add column if not exists timezone text;';
  const timezoneMigration = await readFile('supabase/migrations/20261112192000_apparel_layaway_timezone_and_payment_deadline.sql', 'utf8');
  assert.equal(timezoneMigration.split(timezoneColumn).length - 1, 1, 'CAD timezone migration anchor drift');
  await sql(timezoneColumn);
  const cadMigration = await readFile('supabase/migrations/20261207232757_20261207120000_cad_reliability_01.sql', 'utf8');
  const cadStart = 'create or replace function private.pos_cad_business_timezone(';
  const cadEnd = 'do $verify_shelf_life_helpers$';
  assert.equal(cadMigration.split(cadStart).length - 1, 1, 'CAD calendar helper source drift');
  assert.equal(cadMigration.split(cadEnd).length - 1, 1, 'CAD helper verification boundary drift');
  assert.ok(cadMigration.indexOf(cadStart) < cadMigration.indexOf(cadEnd), 'CAD calendar helper source order drift');
  await sql(cadMigration.slice(cadMigration.indexOf(cadStart), cadMigration.indexOf(cadEnd)));
  await psql('-f', 'supabase/migrations/20261208234500_far_cost_authority_01.sql');

  // Apply the candidate file itself, not a test copy or reconstructed helper.
  await psql('-f', migration);
  // The disposable PR338 snapshot restores lab-cash-a as a closed session.
  // It also carries a v2 QA pilot row. Remove that synthetic enrollment before
  // the legacy positive-sale fixture: this legacy regression seeds its own
  // pilot inside a rolled-back transaction, and the fixture needs its original
  // open cash session. All v2 cash close/open acceptance below still uses the
  // real FIN01 RPCs. This reset is confined to the loopback disposable clone.
  await sql("delete from private.pos_fin01_qa_pilots_v2 where license_id=" + q(tenant));
  await sql("update public.pos_cash_sessions set status='open',closed_at=null,expected_cash_total=0 " +
    "where id='lab-cash-a' and license_id="+q(tenant)+" and cash_station_id='lab-station-a' " +
    "and actor_key="+q(actor)+" and device_id='00000000-0000-0000-0000-00000000000a'");
  assert.equal(await sql("select status from public.pos_cash_sessions where id='lab-cash-a' and license_id="+
    q(tenant)+" and cash_station_id='lab-station-a'"),'open','Disposable legacy-sale session must be open before its isolated fixture');
  // The unprotected legacy real reservation/checkout/finalization test must
  // remain valid under the candidate. It rolls back its pilot and effects.
  const legacy = await psql('-f', baseline);
  assert.match(legacy.stderr, /PASS: authoritative checkout/);
  record('legacy-positive-finalization', { status: 'PASS', scope: 'unprotected legacy path only' });

  // Seed the exact installed dependencies omitted by the combined fixture
  // before cloning the browser database, so both candidates share the same
  // source fingerprints without copying synthetic sales or reservations.
  const fulfillmentHoldSource = await readFile(
    'supabase/migrations/20260910075733_ecommerce_phase3_fulfillment_reservation_hold_r1.sql', 'utf8');
  await sql(extractFunctionDefinition(fulfillmentHoldSource,
    'create or replace function public.ecommerce_admin_revalidate_order_stock(', 'Public stock-revalidation'));
  assert.equal(await sql("select md5(prosrc) from pg_proc where oid='public.ecommerce_admin_revalidate_order_stock(text,text,text,uuid,text)'::regprocedure"),
    '6006a327a1d9abdc67388b1e4d208e8b', 'Public revalidation source must match the installed production definition');

  const inboxSource = await readFile(
    'supabase/migrations/20260910082620_ecommerce_phase3_reservation_admin_summary_r1.sql', 'utf8');
  await sql(extractFunctionDefinition(inboxSource,
    'create or replace function public.ecommerce_admin_list_orders(', 'Admin inbox list'));
  assert.equal(await sql("select md5(prosrc) from pg_proc where oid='public.ecommerce_admin_list_orders(text,text,text,text,text,integer,integer)'::regprocedure"),
    '4ad9f533fbb0f501d76786a3b3551582', 'Admin inbox source must match the installed production definition');

  const fulfillmentSource = await readFile(
    'supabase/migrations/20260829024753_ecom_order_lifecycle_stabilization_v1.sql', 'utf8');
  await sql(extractFunctionDefinition(fulfillmentSource,
    'create or replace function public.ecommerce_admin_update_order_fulfillment(', 'Order fulfillment transition'));
  assert.equal(await sql("select md5(prosrc) from pg_proc where oid='public.ecommerce_admin_update_order_fulfillment(text,text,text,text,uuid,text,bigint,text,text)'::regprocedure"),
    '0cdf004598d2be174a6f014dfc1b230f', 'Fulfillment RPC source must match the installed definition');

  const fulfillmentStateMachine = await readFile(
    'supabase/migrations/20260713000133_ecom_orders_2_fulfillment_state_machine.sql', 'utf8');
  await sql(extractFunctionDefinition(fulfillmentStateMachine,
    'create or replace function private.ecommerce_fulfillment_transition_allowed_v1(', 'Fulfillment transition state machine'));
  await sql('revoke all on function private.ecommerce_fulfillment_transition_allowed_v1(text,text,text) from public,anon,authenticated,service_role;' +
    'alter function private.ecommerce_fulfillment_transition_allowed_v1(text,text,text) owner to postgres;');
  assert.equal(await sql("select md5(prosrc) from pg_proc where oid='private.ecommerce_fulfillment_transition_allowed_v1(text,text,text)'::regprocedure"),
    '574d287f60f8bfb98befe06cf17c9e73', 'Fulfillment transition helper must match the installed production definition');

  if (process.env.POS_ECOM_CREATE_BROWSER_CLONE === 'true') {
    assert.equal(await sql("select count(*) from pg_database where datname='pos_ecom_cloud_browser'"), '0',
      'The isolated browser fixture must not replace an existing database');
    await exec(process.env.PSQL_BIN, [
      '-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', process.env.PGPORT || '5432',
      '-d', 'postgres', '-c', 'create database pos_ecom_cloud_browser template pos_ecom_recovery_fence'
    ], { maxBuffer: 1024 * 1024 });
  }

  // Reproduce the legacy positive-sale state before installing the corrective
  // candidate: FIN01 completed once, the original claim and reservation then
  // expired, and the order still lacks a modern protection generation.
  const legacyPaid = await setup(fixture(21, 'legacy-positive-reconcile'), 'reserved');
  assert.equal((await order(legacyPaid)).fulfillment_status, 'preparing');
  // This pilot is confined to the disposable PostgreSQL clone and exists only
  // long enough to create the synthetic, already-committed v2 FIN01 receipt.
  // Remove it immediately so the rest of the fixture starts with enrollment
  // disabled, as production does.
  await sql("insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at) values (" +
    q(tenant) + ",pg_current_xact_id(),2,now())");
  assert.equal(await sql("select protocol::text||'|'||(activated_at is not null)::text from private.pos_fin01_qa_pilots_v2 where license_id=" + q(tenant)), '2|true');
  const legacyOp = financial(legacyPaid);
  const legacyReceipt = await json('select (' + legacyOp.execute + "->'payload')::text");
  assert.equal(legacyReceipt.success, true, JSON.stringify(legacyReceipt));
  await sql("delete from private.pos_fin01_qa_pilots_v2 where license_id=" + q(tenant));
  await expire(legacyPaid);
  assert.equal(await expireReservation(legacyPaid), 1);
  const legacyPaidOrder = await order(legacyPaid);
  assert.equal(legacyPaidOrder.status, 'accepted');
  assert.equal(legacyPaidOrder.pos_conversion_status, 'reserved');
  assert.equal(legacyPaidOrder.converted_sale_id, null);
  assert.equal(legacyPaidOrder.pos_financial_review_generation, null);
  assert.equal(legacyPaidOrder.stock_reservation_status, 'expired');
  const legacyPaidEffects = await counts(legacyPaid);
  assert.equal(legacyPaidEffects.reservations.length, 1);
  assert.equal(legacyPaidEffects.reservations[0].status, 'expired');

  // A second completed generationless sale reaches ready before its original
  // hold expires. Seed it before the candidate guard so the fixture reproduces
  // the real expiration lifecycle rather than extending a hold in recovery.
  const expiredReady = await setup(fixture(27,'ready-expired-reconcile'),'idle');
  const expiredReadyAdvance = await updateFulfillment(
    expiredReady,'ready',await fulfillmentVersion(expiredReady),'ready-before-expiry');
  assert.equal(expiredReadyAdvance.success,true,JSON.stringify(expiredReadyAdvance));
  assert.equal((await order(expiredReady)).fulfillment_status,'ready');
  const expiredReadyBegin = await begin(expiredReady);
  assert.equal(expiredReadyBegin.success,true,JSON.stringify(expiredReadyBegin));
  const expiredReadyBeforeSale = await counts(expiredReady);
  await sql("insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at) values ("+
    q(tenant)+",pg_current_xact_id(),2,now())");
  const expiredReadyOperation = financial(expiredReady);
  const expiredReadyReceipt = await json('select ('+expiredReadyOperation.execute+"->'payload')::text");
  assert.equal(expiredReadyReceipt.success,true,JSON.stringify(expiredReadyReceipt));
  await sql('delete from private.pos_fin01_qa_pilots_v2 where license_id='+q(tenant));
  const expiredReadyAfterSale = await counts(expiredReady);
  await expire(expiredReady);
  assert.equal(await expireReservation(expiredReady),1);
  const expiredReadyOrder = await order(expiredReady);
  assert.equal(expiredReadyOrder.fulfillment_status,'ready');
  assert.equal(expiredReadyOrder.stock_reservation_status,'expired');
  assert.equal(expiredReadyOrder.pos_conversion_status,'reserved');
  assert.equal(expiredReadyOrder.converted_sale_id,null);

  // These overdue holds remain reserved until after the real corrective guards
  // are installed. The later cron call must expire the ordinary hold, skip an
  // uncertain conversion, and leave a completed FIN01 sale for reconciliation.
  const guardedNormalExpiry = await setup(fixture(30,'guarded-normal-expiry'),'idle');
  await expireFulfillmentHold(guardedNormalExpiry);
  const guardedUnknownExpiry = await setup(fixture(31,'guarded-unknown-expiry'),'idle');
  assert.equal((await begin(guardedUnknownExpiry)).success,true);
  await expireFulfillmentHold(guardedUnknownExpiry);
  const guardedPaidExpiry = await setup(fixture(32,'guarded-paid-expiry'),'idle');
  const guardedPaidReady = await updateFulfillment(
    guardedPaidExpiry,'ready',await fulfillmentVersion(guardedPaidExpiry),'ready-before-expiry');
  assert.equal(guardedPaidReady.success,true,JSON.stringify(guardedPaidReady));
  assert.equal((await begin(guardedPaidExpiry)).success,true);
  await sql("insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at) values ("+
    q(tenant)+",pg_current_xact_id(),2,now())");
  const guardedPaidOperation = financial(guardedPaidExpiry);
  const guardedPaidReceipt = await json('select ('+guardedPaidOperation.execute+"->'payload')::text");
  assert.equal(guardedPaidReceipt.success,true,JSON.stringify(guardedPaidReceipt));
  await sql('delete from private.pos_fin01_qa_pilots_v2 where license_id='+q(tenant));
  await expireFulfillmentHold(guardedPaidExpiry);
  for(const f of [guardedNormalExpiry,guardedUnknownExpiry,guardedPaidExpiry]) {
    const overdue=await order(f);
    assert.ok(Date.parse(overdue.fulfillment_hold_expires_at)<=Date.now());
    assert.equal(overdue.stock_reservation_status,'reserved');
  }
  assert.equal((await order(guardedUnknownExpiry)).pos_conversion_status,'reserved');
  assert.equal((await order(guardedPaidExpiry)).pos_conversion_status,'reserved');

  await psql('-f', correctiveMigration);
  if (process.env.POS_ECOM_CREATE_BROWSER_CLONE === 'true') {
    await exec(process.env.PSQL_BIN, [
      '-d', 'pos_ecom_cloud_browser', '-X', '-v', 'ON_ERROR_STOP=1', '-f', correctiveMigration
    ], { maxBuffer: 1024 * 1024 });
    record('candidate-browser-clone', {
      status: 'PASS', database: 'pos_ecom_cloud_browser', migration: correctiveMigration,
      correctiveMigrationInstalled: true, productionEnrollmentDisabled: true
    });
  }
  await psql('-f', readyConversionMigration);
  if (process.env.POS_ECOM_CREATE_BROWSER_CLONE === 'true') {
    await exec(process.env.PSQL_BIN, [
      '-d', 'pos_ecom_cloud_browser', '-X', '-v', 'ON_ERROR_STOP=1', '-f', readyConversionMigration
    ], { maxBuffer: 1024 * 1024 });
  }
  await psql('-f', cloudRecoveryMigration);
  if (process.env.POS_ECOM_CREATE_BROWSER_CLONE === 'true') {
    await exec(process.env.PSQL_BIN, [
      '-d', 'pos_ecom_cloud_browser', '-X', '-v', 'ON_ERROR_STOP=1', '-f', cloudRecoveryMigration
    ], { maxBuffer: 1024 * 1024 });
  }
  record('cloud-preparation-recovery-contract-installed', {
    status: 'PASS', migration: cloudRecoveryMigration, browserCloneInstalled: process.env.POS_ECOM_CREATE_BROWSER_CLONE === 'true',
    additiveLegacyV1Retained: true, productionEnrollmentDisabled: true
  });
  assert.equal(await sql("select position('pos_ecom_order_has_financial_conflict_v1' in prosrc)>0 from pg_proc where oid='public.ecommerce_admin_update_order_fulfillment(text,text,text,text,uuid,text,bigint,text,text)'::regprocedure"),
    't', 'Fulfillment must translate an incompatible financial-state rejection');
  record('corrective-migration-installed-in-fixture', {
    status: 'PASS', migration: correctiveMigration,
    readyConversionMigration,
    saleCreatedBeforeCandidate: true, claimExpired: true, reservationExpired: true,
    generationlessLegacyOrder: true
  });

  // Exercise automatic expiration after both real reconciliation guards and
  // the candidate exceptions are installed. The ordinary overdue hold expires;
  // the uncertain conversion and the completed FIN01 sale stay reserved.
  const guardedNormalBeforeExpiry = await counts(guardedNormalExpiry);
  const guardedUnknownBeforeExpiry = await counts(guardedUnknownExpiry);
  const guardedPaidBeforeExpiry = await counts(guardedPaidExpiry);
  assert.equal(Number(await sql('select private.ecommerce_expire_abandoned_stock_reservations()')),1);
  const guardedNormalAfterExpiry = await counts(guardedNormalExpiry);
  assert.equal((await order(guardedNormalExpiry)).stock_reservation_status,'expired');
  assert.ok(guardedNormalAfterExpiry.reservations.length>0);
  assert.ok(guardedNormalAfterExpiry.reservations.every(r=>r.status==='expired'));
  assert.equal(guardedNormalAfterExpiry.stock.stock,guardedNormalBeforeExpiry.stock.stock);
  assert.equal(guardedNormalAfterExpiry.batch.stock,guardedNormalBeforeExpiry.batch.stock);
  assert.equal(guardedNormalAfterExpiry.stock.committed,guardedNormalBeforeExpiry.stock.committed-1);
  assert.equal(guardedNormalAfterExpiry.batch.committed,guardedNormalBeforeExpiry.batch.committed-1);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) {
    assert.deepEqual(guardedNormalAfterExpiry[field],guardedNormalBeforeExpiry[field],
      field+' must not change during normal reservation expiry');
  }

  const guardedUnknownAfterExpiry = await counts(guardedUnknownExpiry);
  assert.equal((await order(guardedUnknownExpiry)).stock_reservation_status,'reserved');
  assert.equal((await order(guardedUnknownExpiry)).pos_conversion_status,'reserved');
  assert.deepEqual(guardedUnknownAfterExpiry,guardedUnknownBeforeExpiry,
    'An uncertain conversion must remain protected during the expiration sweep');
  assert.equal((await reconcile(guardedUnknownExpiry,B)).success,false,
    'Reconciliation without a completed FIN01 sale must be rejected');
  const guardedUnknownProof = await json("select jsonb_build_object("+
    "'operations',(select count(*) from public.pos_financial_operations where license_id="+q(tenant)+
      " and (idempotency_key="+q(guardedUnknownExpiry.key)+" or canonical_request #>> '{sale,id}'="+q(guardedUnknownExpiry.draft)+")),"+
    "'sales',(select count(*) from public.pos_sales where license_id="+q(tenant)+
      " and (id="+q(guardedUnknownExpiry.draft)+" or local_sale_id="+q(guardedUnknownExpiry.draft)+" or ecommerce_order_id="+q(guardedUnknownExpiry.id)+")))::text");
  assert.deepEqual(guardedUnknownProof,{operations:0,sales:0});
  assert.deepEqual(await counts(guardedUnknownExpiry),guardedUnknownBeforeExpiry);

  const guardedPaidAfterExpiry = await counts(guardedPaidExpiry);
  const guardedPaidOverdueOrder = await order(guardedPaidExpiry);
  assert.equal(guardedPaidOverdueOrder.stock_reservation_status,'reserved');
  assert.equal(guardedPaidOverdueOrder.stock_reservation_phase,'fulfillment');
  assert.ok(Date.parse(guardedPaidOverdueOrder.fulfillment_hold_expires_at)<=Date.now());
  assert.deepEqual(guardedPaidAfterExpiry,guardedPaidBeforeExpiry,
    'The completed-sale reservation must be skipped by automatic expiry');
  assert.equal((await reconcile(guardedPaidExpiry,foreign)).success,false);
  const guardedPaidWrongLicense = await counts(guardedPaidExpiry);
  assert.deepEqual(guardedPaidWrongLicense,guardedPaidAfterExpiry);

  // Hold the exact completed FIN01 row while reconciliation and the cron
  // overlap on separate connections. The cron must skip the protected order,
  // then reconciliation proceeds after the operation lock is released.
  const guardedPaidOperationId = await sql("select id::text from public.pos_financial_operations where license_id="+
    q(tenant)+" and idempotency_key="+q(guardedPaidExpiry.key));
  assert.match(guardedPaidOperationId,/^[0-9a-f-]{36}$/);
  const holderApp='ecom-review-late-op-lock';
  const holder=psql('-c',hold(holderApp,"select id from public.pos_financial_operations where license_id="+
    q(tenant)+" and id="+q(guardedPaidOperationId)+" for update"));
  let holderError;
  holder.catch(error=>{holderError=error;});
  await waitFor(holderApp,"wait_event='PgSleep'");
  const expiryRaceApp='ecom-review-late-expiry';
  const reconcileRaceApp='ecom-review-late-reconcile';
  const expiryRace=sqlWithApp(expiryRaceApp,'select private.ecommerce_expire_abandoned_stock_reservations()');
  const reconcileRace=jsonWithApp(reconcileRaceApp,'select '+reconcileExpr(guardedPaidExpiry,A)+'::text');
  let expiryRaceError;
  let reconcileRaceError;
  let reconcileRaceSettled=false;
  let reconcileRaceValue;
  reconcileRace.then(value=>{reconcileRaceSettled=true;reconcileRaceValue=value;},error=>{
    reconcileRaceSettled=true;reconcileRaceError=error;
  });
  expiryRace.catch(error=>{expiryRaceError=error;});
  let guardedPaidResolution;
  try {
    assert.equal(Number(await expiryRace),0,
      'The concurrent expiry worker must skip the protected completed sale');
    await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(reconcileRaceSettled,false,
      'Reconciliation must wait for the held completed FIN01 row lock: '+
        JSON.stringify(reconcileRaceValue??reconcileRaceError));
    guardedPaidResolution=await reconcileRace;
    assert.equal(guardedPaidResolution.success,true,JSON.stringify(guardedPaidResolution));
    assert.equal(guardedPaidResolution.changed,true,JSON.stringify(guardedPaidResolution));
    assert.equal(guardedPaidResolution.convertedSaleId,guardedPaidExpiry.draft);
  } catch(error) {
    if(holderError) throw holderError;
    if(expiryRaceError) throw expiryRaceError;
    if(reconcileRaceError) throw reconcileRaceError;
    throw error;
  } finally {
    await Promise.allSettled([holder,expiryRace,reconcileRace]);
  }

  const guardedPaidAfterReconcile=await counts(guardedPaidExpiry);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) {
    assert.deepEqual(guardedPaidAfterReconcile[field],guardedPaidAfterExpiry[field],
      field+' must not change during overdue-hold reconciliation');
  }
  assert.equal(guardedPaidAfterReconcile.stock.stock,guardedPaidAfterExpiry.stock.stock);
  assert.equal(guardedPaidAfterReconcile.batch.stock,guardedPaidAfterExpiry.batch.stock);
  assert.equal(guardedPaidAfterReconcile.stock.committed,guardedPaidAfterExpiry.stock.committed-1);
  assert.equal(guardedPaidAfterReconcile.batch.committed,guardedPaidAfterExpiry.batch.committed-1);
  assert.equal((await order(guardedPaidExpiry)).stock_reservation_status,'consumed');
  assert.equal((await order(guardedPaidExpiry)).fulfillment_hold_expires_at,null);
  assert.ok(guardedPaidAfterReconcile.reservations.length>0);
  assert.ok(guardedPaidAfterReconcile.reservations.every(r=>r.status==='consumed'));
  assert.deepEqual(await events(guardedPaidExpiry),{conversion:1,productConsumed:1,batchConsumed:1});
  const guardedPaidReplay=await reconcile(guardedPaidExpiry,A);
  assert.equal(guardedPaidReplay.success,true,JSON.stringify(guardedPaidReplay));
  assert.equal(guardedPaidReplay.idempotent,true,JSON.stringify(guardedPaidReplay));
  assert.deepEqual(await counts(guardedPaidExpiry),guardedPaidAfterReconcile);
  record('guarded-expiry-and-late-paid-reconciliation',{status:'PASS',
    normalExpiredAfterGuards:true,uncertainConversionRemainsReserved:true,
    noSaleOrFin01UnprovedReconciliationRejected:true,paidReservedHoldSkippedByCron:true,
    concurrentExpiryAndReconcileNoDeadlock:true,completedFin01SaleReconciled:true,
    physicalStockPreserved:true,committedStockResolvedOnce:true,financialEffectsUnchanged:true,
    idempotentReplay:true,wrongLicenseRejected:true});

  const capabilities = await call('ecommerce_pos_financial_review_capabilities_v1', A);
  // Feature is seeded by the real setup below; verify authorized capabilities
  // after that rather than requiring an unconfigured license to gain access.
  const idle = await setup(fixture(1, 'idle'), 'idle');
  await expire(idle);
  const cap = await call('ecommerce_pos_financial_review_capabilities_v1', A);
  assert.deepEqual(cap, {
    success: true, contractVersion: 1, historicalReviewProtection: true,
    protectedCloudR2bDispatchDenied: true, cloudNewDispatchAuthorized: false,
    localWriterExclusion: false, terminalResolution: true, cloudPositiveResolution: true,
    cloudPositiveResolutionOperations: ['sale.cashier_inventory','sale.credit'],
    cloudPositiveResolutionRequiresReservedPreparing: true, cloudActiveProtocolInstalled:true, cloudPreparationProtocolInstalled:true,
    cloudActiveProtocolEnrolled:false,cloudSuccessorGeneration:true,
    cloudSuccessorRequiresTerminalNoDispatchProof:true,cloudSuccessorRequiresSameActorAndDevice:true,
    cloudSuccessorRequiresLiveClaimAndReservation:true,commercialContinuationEnabled: false
  });
  evidence.capabilities = cap;
  evidence.preSetupCapabilityAuthorized = capabilities.success === true;
  // Real public role grants and private helper denial.
  const perms = await json("select jsonb_build_object(" +
    "'anonProtect',has_function_privilege('anon','public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)','EXECUTE')," +
    "'anonCapabilities',has_function_privilege('anon','public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)','EXECUTE')," +
    "'anonReviewRead',has_function_privilege('anon','public.ecommerce_get_pos_financial_review_v1(text,text,text,text,uuid)','EXECUTE')," +
    "'anonHelper',has_function_privilege('anon','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb,text,uuid,text)','EXECUTE')," +
    "'authenticatedHelper',has_function_privilege('authenticated','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb,text,uuid,text)','EXECUTE')," +
    "'serviceHelper',has_function_privilege('service_role','private.pos_ecom_assert_no_protected_sale_v1(uuid,text,text,text,text,jsonb,text,uuid,text)','EXECUTE')," +
    "'rls',(select relrowsecurity from pg_class where oid='public.ecommerce_orders'::regclass)," +
    "'anonOrderSelect',has_table_privilege('anon','public.ecommerce_orders','SELECT')," +
    "'safePaths',(select count(*)=3 from pg_proc where oid in ('public.ecommerce_protect_pos_financial_review_v1(text,text,text,text,uuid,uuid)'::regprocedure,'public.ecommerce_get_pos_financial_review_v1(text,text,text,text,uuid)'::regprocedure,'public.ecommerce_pos_financial_review_capabilities_v1(text,text,text,text)'::regprocedure) and prosecdef and proconfig @> array['search_path=' || chr(34) || chr(34)]))::text");
  assert.deepEqual(perms, { anonProtect: true, anonCapabilities: true, anonReviewRead: true, anonHelper: false, authenticatedHelper: false, serviceHelper: false, rls: true, anonOrderSelect: false, safePaths: true });
  evidence.permissions = perms;
  const resolutionPerms=await json("select jsonb_build_object("+
    "'anonRpc',has_function_privilege('anon','public.ecommerce_resolve_pos_cloud_sale_v1(text,text,text,text,uuid,uuid,uuid,text,text)','EXECUTE'),"+
    "'authenticatedRpc',has_function_privilege('authenticated','public.ecommerce_resolve_pos_cloud_sale_v1(text,text,text,text,uuid,uuid,uuid,text,text)','EXECUTE'),"+
    "'anonProof',has_function_privilege('anon','private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)','EXECUTE'),"+
    "'authenticatedProof',has_function_privilege('authenticated','private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)','EXECUTE'),"+
    "'serviceProof',has_function_privilege('service_role','private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)','EXECUTE'),"+
    "'anonCompletionGate',has_function_privilege('anon','private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)','EXECUTE'),"+
    "'authenticatedCompletionGate',has_function_privilege('authenticated','private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)','EXECUTE'),"+
    "'serviceCompletionGate',has_function_privilege('service_role','private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)','EXECUTE'),"+
    "'proofSafePath',(select prosecdef and proowner='postgres'::regrole and proconfig @> array['search_path='||chr(34)||chr(34)] from pg_proc where oid='private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)'::regprocedure),"+
    "'completionGateSafePath',(select prosecdef and proowner='postgres'::regrole and proconfig @> array['search_path='||chr(34)||chr(34)] from pg_proc where oid='private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)'::regprocedure),"+
    "'safePath',(select prosecdef and proconfig @> array['search_path='||chr(34)||chr(34)] from pg_proc where oid='public.ecommerce_resolve_pos_cloud_sale_v1(text,text,text,text,uuid,uuid,uuid,text,text)'::regprocedure))::text");
  assert.deepEqual(resolutionPerms,{anonRpc:true,authenticatedRpc:true,anonProof:false,authenticatedProof:false,serviceProof:false,
    anonCompletionGate:false,authenticatedCompletionGate:false,serviceCompletionGate:false,
    proofSafePath:true,completionGateSafePath:true,safePath:true});
  evidence.resolutionPermissions=resolutionPerms;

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

  const unclaimed = await setup(fixture(15, 'unclaimed-history'), 'fresh');
  assert.equal((await order(unclaimed)).pos_draft_status, 'none');
  const unclaimedBefore = await originalOrder(unclaimed);
  const unclaimedEffects = await counts(unclaimed);
  const protectedUnclaimed = await protect(unclaimed, A, null);
  assert.equal(protectedUnclaimed.success, true, JSON.stringify(protectedUnclaimed));
  const unclaimedAfterProtection = await originalOrder(unclaimed);
  assert.equal(unclaimedAfterProtection.pos_cloud_pristine, false,
    'protecting an unclaimed order must revoke its future fresh-Cloud admission eligibility');
  assert.deepEqual({ ...unclaimedAfterProtection, pos_cloud_pristine: unclaimedBefore.pos_cloud_pristine }, unclaimedBefore,
    'historical protection preserves every original order field apart from its derived sticky-pristine flag');
  assert.deepEqual(await counts(unclaimed), unclaimedEffects);
  record('unclaimed-historical-review', { status: 'PASS', statusNone: true, noFinancialEffects: true, freshCloudEligibilityRevoked: true });

  // An already released historical claim has no original claim token left on
  // the server. An authenticated administrator may still protect the accepted
  // order as unknown; the protection must not create or change financial effects.
  const released = await setup(fixture(13, 'released-history'), 'claimed');
  const releaseResult = await release(released);
  assert.equal(releaseResult.success, true, JSON.stringify(releaseResult));
  const releasedBefore = await originalOrder(released);
  const releasedEffects = await counts(released);
  const protectedReleased = await protect(released, A, null);
  assert.equal(protectedReleased.success, true, JSON.stringify(protectedReleased));
  assert.equal(protectedReleased.financialMode, 'unknown');
  assert.equal(protectedReleased.dispatchAuthorized, false);
  assert.deepEqual(await originalOrder(released), releasedBefore);
  assert.deepEqual(await counts(released), releasedEffects);
  record('released-historical-protection', { status: 'PASS', adminProtectionWithoutOldClaim: true, unknownFinancialMode: true, noAdditionalEffects: true });

  const reserved = await setup(fixture(2, 'reserved'), 'reserved');
  const reservedBefore = await originalOrder(reserved);
  const reservedEffects = await counts(reserved);
  const protectedReserved = await protect(reserved);
  assert.equal(protectedReserved.success, true);
  reviewRejected(await cancel(reserved));
  reviewRejected(await complete(reserved));
  reviewRejected(await resolveCloud(reserved,protectedReserved.generation,financial(reserved)));
  assert.deepEqual(await originalOrder(reserved), reservedBefore);
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('SQL-04', { status: 'PASS', idleAndReservedLegacyCancelDenied: true });
  record('SQL-09', { status: 'PASS', protectedWithoutSaleDenied: true });
  // A legacy v1 caller must reach the same R2B fence before financial effects.
  await sql(rejectedWriter(financial(reserved, false, 1).execute));
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('legacy-v1', { status: 'PASS', exactGuardError: true, noFinancialEffects: true });
  await sql(rejectedShadowInsert(reserved));
  assert.equal(await sql("select count(*) from public.pos_sales where license_id="+q(tenant)+" and id="+q('ecom-review-shadow-blocked-'+reserved.label)), '0');
  assert.deepEqual(await counts(reserved), reservedEffects);
  record('protected-shadow-replication', { status: 'PASS', localEvidenceRemainsAuthoritative: true,
    serverShadowWriteDenied: true, noFinancialOrInventoryEffects: true });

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

  // The live-reservation path must accept ready only after the same exact
  // generationless FIN01 proof is complete. A ready order without a sale is
  // still rejected; no payment or inventory side effect is created here.
  const readyPaid = await setup(fixture(25,'ready-positive-completion'),'idle');
  assert.equal((await order(readyPaid)).fulfillment_status,'preparing');
  const movedToReady = await updateFulfillment(readyPaid,'ready',await fulfillmentVersion(readyPaid),'ready-before-fin01');
  assert.equal(movedToReady.success,true,JSON.stringify(movedToReady));
  const readyBegin = await begin(readyPaid);
  assert.equal(readyBegin.success,true,JSON.stringify(readyBegin));
  const readyWithoutSaleOrder = await order(readyPaid);
  assert.equal(readyWithoutSaleOrder.fulfillment_status,'ready');
  assert.equal(readyWithoutSaleOrder.stock_reservation_status,'reserved');
  assert.equal(readyWithoutSaleOrder.stock_reservation_phase,'fulfillment');
  assert.ok(Date.parse(readyWithoutSaleOrder.fulfillment_hold_expires_at)>Date.now());
  const readyWithoutSaleEffects = await counts(readyPaid);
  const readyNoSaleCounts = await json("select jsonb_build_object("+
    "'sales',(select count(*) from public.pos_sales where license_id="+q(tenant)+" and ecommerce_order_id="+q(readyPaid.id)+"),"+
    "'payments',(select count(*) from public.pos_sale_payments where license_id="+q(tenant)+" and sale_id="+q(readyPaid.draft)+"),"+
    "'operations',(select count(*) from public.pos_financial_operations where license_id="+q(tenant)+" and idempotency_key="+q(readyPaid.key)+"))::text");
  assert.deepEqual(readyNoSaleCounts,{sales:0,payments:0,operations:0});
  assert.equal(await sql('select private.pos_ecom_existing_sale_proof_v1(o) is null from public.ecommerce_orders o where id='+q(readyPaid.id)),'t');
  assertRejected(await complete(readyPaid));
  assertRejected(await complete(readyPaid,B));
  assertRejected(await complete(readyPaid,foreign));
  assert.deepEqual(await order(readyPaid),readyWithoutSaleOrder);
  assert.deepEqual(await counts(readyPaid),readyWithoutSaleEffects);

  // A second live order is used as a foreign-order proof target. It has the
  // same synthetic license and preparation flow but no matching sale identity.
  const readyOtherOrder = await setup(fixture(26,'ready-other-order'),'reserved');
  const readyBeforeSale = await counts(readyPaid);
  await sql("insert into private.pos_fin01_qa_pilots_v2(license_id,creation_xid,protocol,activated_at) values ("+
    q(tenant)+",pg_current_xact_id(),2,now())");
  const readyOperation = financial(readyPaid);
  const readyReceipt = await json('select ('+readyOperation.execute+"->'payload')::text");
  assert.equal(readyReceipt.success,true,JSON.stringify(readyReceipt));
  await sql('delete from private.pos_fin01_qa_pilots_v2 where license_id='+q(tenant));
  const readyAfterSale = await counts(readyPaid);
  for(const field of ['sales','payments','cash','inventory','fin01']) assert.equal(readyAfterSale[field],readyBeforeSale[field]+1,field);
  assert.equal(readyAfterSale.stock.stock,readyBeforeSale.stock.stock-1);
  assert.equal(readyAfterSale.batch.stock,readyBeforeSale.batch.stock-1);
  assert.equal(readyAfterSale.stock.committed,readyBeforeSale.stock.committed);
  assert.equal(readyAfterSale.batch.committed,readyBeforeSale.batch.committed);

  const readyProofChecks = await json(`with auth_context as (
      select private.ecommerce_pos_draft_authorize_v1(
        'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session',
        'ecommerce_complete_pos_conversion') as auth
    ), order_context as (
      select o,auth_context.auth as auth from public.ecommerce_orders o cross join auth_context
       where o.id=${q(readyPaid.id)}
    )
    select jsonb_build_object(
      'readyProof',private.pos_ecom_review_cloud_proof_v1(o,${q(readyOperation.key)},${readyOperation.digest}) is not null,
      'readyCompletionGate',private.pos_ecom_legacy_sale_completion_allowed_v1(
        o,auth,(o).pos_claim_token,(o).pos_draft_id,(o).pos_conversion_attempt_id,
        (o).pos_conversion_sale_id,(o).pos_conversion_key),
      'otherOrderRejected',(select private.pos_ecom_review_cloud_proof_v1(
        other,${q(readyOperation.key)},${readyOperation.digest}) is null
        from public.ecommerce_orders other where other.id=${q(readyOtherOrder.id)}),
      'otherActorRejected',not private.pos_ecom_legacy_sale_completion_allowed_v1(
        o,auth||jsonb_build_object('actor_key','admin:00000000-0000-0000-0000-000000000099'),
        (o).pos_claim_token,(o).pos_draft_id,(o).pos_conversion_attempt_id,
        (o).pos_conversion_sale_id,(o).pos_conversion_key),
      'otherDeviceRejected',not private.pos_ecom_legacy_sale_completion_allowed_v1(
        o,auth||jsonb_build_object('device_id',${q(uid(81))}),
        (o).pos_claim_token,(o).pos_draft_id,(o).pos_conversion_attempt_id,
        (o).pos_conversion_sale_id,(o).pos_conversion_key),
      'otherLicenseRejected',not private.pos_ecom_legacy_sale_completion_allowed_v1(
        o,auth||jsonb_build_object('license_id',${q(foreignTenant)}),
        (o).pos_claim_token,(o).pos_draft_id,(o).pos_conversion_attempt_id,
        (o).pos_conversion_sale_id,(o).pos_conversion_key),
      'wrongKeyRejected',private.pos_ecom_review_cloud_proof_v1(o,${q(readyOperation.key+':wrong')},${readyOperation.digest}) is null,
      'wrongHashRejected',private.pos_ecom_review_cloud_proof_v1(o,${q(readyOperation.key)},'wrong-fin01-hash') is null,
      'terminalCompletedRejected',private.pos_ecom_review_cloud_proof_v1(
        jsonb_populate_record(o,to_jsonb(o)||jsonb_build_object('fulfillment_status','completed')),
        ${q(readyOperation.key)},${readyOperation.digest}) is null,
      'terminalCancelledRejected',private.pos_ecom_review_cloud_proof_v1(
        jsonb_populate_record(o,to_jsonb(o)||jsonb_build_object('fulfillment_status','cancelled')),
        ${q(readyOperation.key)},${readyOperation.digest}) is null,
      'nullFulfillmentRejected',private.pos_ecom_review_cloud_proof_v1(
        jsonb_populate_record(o,to_jsonb(o)||jsonb_build_object('fulfillment_status',null)),
        ${q(readyOperation.key)},${readyOperation.digest}) is null
    )::text from order_context`);
  assert.deepEqual(readyProofChecks,{
    readyProof:true,readyCompletionGate:true,otherOrderRejected:true,
    otherActorRejected:true,otherDeviceRejected:true,otherLicenseRejected:true,
    wrongKeyRejected:true,wrongHashRejected:true,terminalCompletedRejected:true,
    terminalCancelledRejected:true,nullFulfillmentRejected:true
  });
  const missingPaymentProof = await sql(`begin;
    delete from public.pos_sale_payments where license_id=${q(tenant)} and sale_id=${q(readyPaid.draft)};
    select private.pos_ecom_review_cloud_proof_v1(o,${q(readyOperation.key)},${readyOperation.digest}) is null
      from public.ecommerce_orders o where o.id=${q(readyPaid.id)};
    rollback;`);
  assert.equal(missingPaymentProof,'t','A completed operation without its complete sale payment rows must not prove conversion');
  assertRejected(await complete(readyPaid,B));
  assertRejected(await complete(readyPaid,foreign));
  assert.deepEqual(await counts(readyPaid),readyAfterSale);

  const completedReady = await complete(readyPaid);
  assert.equal(completedReady.success,true,JSON.stringify(completedReady));
  assert.equal(completedReady.changed,true,JSON.stringify(completedReady));
  assert.equal(completedReady.convertedSaleId,readyPaid.draft);
  const readyAfterCompletion = await counts(readyPaid);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) {
    assert.deepEqual(readyAfterCompletion[field],readyAfterSale[field],field+' must not change during ready conversion');
  }
  assert.equal(readyAfterCompletion.stock.stock,readyAfterSale.stock.stock);
  assert.equal(readyAfterCompletion.batch.stock,readyAfterSale.batch.stock);
  assert.equal(readyAfterCompletion.stock.committed,readyAfterSale.stock.committed-1);
  assert.equal(readyAfterCompletion.batch.committed,readyAfterSale.batch.committed-1);
  assert.ok(readyAfterCompletion.reservations.length>0);
  assert.ok(readyAfterCompletion.reservations.every(reservation=>reservation.status==='consumed'));
  assert.equal((await order(readyPaid)).fulfillment_status,'ready');
  assert.deepEqual(await events(readyPaid),{conversion:1,productConsumed:1,batchConsumed:1});
  const readyReplay = await complete(readyPaid);
  assert.equal(readyReplay.success,true,JSON.stringify(readyReplay));
  assert.equal(readyReplay.changed,false,JSON.stringify(readyReplay));
  assert.equal(readyReplay.idempotent,true,JSON.stringify(readyReplay));
  assert.deepEqual(await counts(readyPaid),readyAfterCompletion);
  record('ready-live-reservation-positive-completion',{status:'PASS',
    noSaleOrPaymentRejected:true,exactFin01ProofRequired:true,identityKeyHashAndTerminalFences:readyProofChecks,
    reservationConsumedOnce:true,physicalStockPreserved:true,committedStockReleasedOnce:true,
    idempotentReplay:true,originalFulfillmentPreserved:true});

  // Expired ready holds may only be reconciled from the existing completed
  // sale. Reconciliation preserves the expired reservation and every FIN01,
  // payment, cash and physical-inventory effect.
  // This helper also snapshots tenant-wide ledgers, so take the comparison
  // after the intervening fixtures have finished creating their own sales.
  const expiredReadyBeforeReconcile = await counts(expiredReady);
  reviewRejected(await complete(expiredReady));
  assert.deepEqual(await counts(expiredReady),expiredReadyBeforeReconcile);
  const expiredReadyResolution = await reconcile(expiredReady,B);
  assert.equal(expiredReadyResolution.success,true,JSON.stringify(expiredReadyResolution));
  assert.equal(expiredReadyResolution.changed,true,JSON.stringify(expiredReadyResolution));
  assert.equal(expiredReadyResolution.inventoryDisposition,'sale_effects_applied_reservation_expired');
  const expiredReadyAfterReconcile = await counts(expiredReady);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) {
    assert.deepEqual(expiredReadyAfterReconcile[field],expiredReadyBeforeReconcile[field],field+' must not change during expired reconciliation');
  }
  assert.equal(expiredReadyAfterReconcile.stock.stock,expiredReadyAfterSale.stock.stock);
  assert.equal(expiredReadyAfterReconcile.batch.stock,expiredReadyAfterSale.batch.stock);
  assert.deepEqual(expiredReadyAfterReconcile.reservations,expiredReadyBeforeReconcile.reservations);
  assert.equal((await order(expiredReady)).stock_reservation_status,'expired');
  const expiredReadyReplay = await reconcile(expiredReady,B);
  assert.equal(expiredReadyReplay.success,true,JSON.stringify(expiredReadyReplay));
  assert.equal(expiredReadyReplay.idempotent,true,JSON.stringify(expiredReadyReplay));
  assert.equal((await reconcile(expiredReady,foreign)).success,false);
  assert.deepEqual(await counts(expiredReady),expiredReadyAfterReconcile);
  assert.equal(await sql("select count(*) from public.ecommerce_order_events where order_id="+q(expiredReady.id)+" and event_type='order_converted_to_pos_sale'"),'1');
  assert.deepEqual(await events(expiredReady),{conversion:1,productConsumed:0,batchConsumed:0});
  record('ready-expired-hold-authorized-reconciliation',{status:'PASS',
    reservationExpiredBeforeReconcile:true,normalCompletionRejected:true,adminCrossDeviceReconcile:true,
    expiredReservationPreserved:true,holdNotExtendedOrRecreated:true,physicalStockPreserved:true,
    oneSaleAndOneFinancialEffectSet:true,idempotentReplay:true,unauthorizedLicenseRejected:true,
    initialSaleCounts:expiredReadyBeforeSale,postSaleCounts:expiredReadyAfterSale});

  const legacySnapshot = await financialSnapshot(legacyPaid,A);
  assert.equal(legacySnapshot.financialState,'sale_confirmed_pending_reconciliation');
  assert.equal(legacySnapshot.claimState,'expired');
  assert.equal(legacySnapshot.reservationState,'expired');
  assert.equal(legacySnapshot.saleId,legacyPaid.draft);
  assert.ok(legacySnapshot.saleFolio);
  assert.equal(legacySnapshot.salePaymentStatus,'paid');
  assert.equal(legacySnapshot.reconciliationAuthorized,true);
  assert.equal(JSON.stringify(legacySnapshot).includes('requestHash'),false);
  assert.equal(JSON.stringify(legacySnapshot).includes('financialKey'),false);

  const legacyBefore = await counts(legacyPaid);
  reviewRejected(await complete(legacyPaid));
  reviewRejected(await protect(legacyPaid,A,null));
  reviewRejected(await claim(legacyPaid));
  const revalidationDenied = await revalidate(legacyPaid);
  reviewRejected(revalidationDenied);
  const prepareDenied = await call('ecommerce_admin_confirm_pos_draft',A,q(legacyPaid.id),q(legacyPaid.token),q(legacyPaid.draft));
  reviewRejected(prepareDenied);
  const releaseDenied = await release(legacyPaid);
  reviewRejected(releaseDenied);
  const fulfillmentDenied = await updateFulfillment(legacyPaid,'ready',await fulfillmentVersion(legacyPaid),'legacy-before-reconcile');
  reviewRejected(fulfillmentDenied);
  assert.deepEqual(await counts(legacyPaid),legacyBefore);
  assert.deepEqual(await order(legacyPaid),legacyPaidOrder);

  const [legacyResolutionRace,legacyRevalidationRace] = await race(
    'legacy-positive-resolve-vs-revalidate',
    'select '+reconcileExpr(legacyPaid,B)+'::text',
    'select '+revalidateExpr(legacyPaid)+'::text'
  );
  assert.equal(legacyResolutionRace[0].success,true,JSON.stringify(legacyResolutionRace[0]));
  assert.equal(legacyResolutionRace[0].changed,true);
  assert.equal(legacyRevalidationRace[0].success,false,JSON.stringify(legacyRevalidationRace[0]));
  assert.deepEqual(await counts(legacyPaid),legacyBefore);
  const audit = await json("select jsonb_build_object('kind',resolver_kind,'originalDevice',original_device_id,'resolverDevice',resolver_device_id,'generation',review_generation,'proof',proof_kind)::text from private.pos_ecom_sale_reconciliation_audit_v1 where license_id="+q(tenant)+" and order_id="+q(legacyPaid.id));
  assert.deepEqual(audit,{kind:'admin_cross_device',originalDevice:deviceA,resolverDevice:uid(81),generation:null,proof:'legacy_generationless'});
  const resolvedOrder = await order(legacyPaid);
  assert.equal(resolvedOrder.status,'converted_to_sale');
  assert.equal(resolvedOrder.pos_conversion_status,'completed');
  assert.equal(resolvedOrder.converted_sale_id,legacyPaid.draft);
  assert.equal(resolvedOrder.stock_reservation_status,'expired');
  assert.deepEqual((await counts(legacyPaid)).reservations,legacyPaidEffects.reservations);
  const originalFolio = (await json("select jsonb_build_object('id',id,'folio',folio,'status',status)::text from public.pos_sales where license_id="+q(tenant)+" and id="+q(legacyPaid.draft))).folio;
  assert.equal(legacyResolutionRace[0].saleFolio,originalFolio);
  const idempotentLegacyReplay = await reconcile(legacyPaid,B);
  assert.equal(idempotentLegacyReplay.success,true,JSON.stringify(idempotentLegacyReplay));
  assert.equal(idempotentLegacyReplay.idempotent,true);
  assert.equal((await reconcile(legacyPaid,foreign)).success,false);
  assert.deepEqual(await counts(legacyPaid),legacyBefore);
  assert.deepEqual((await order(legacyPaid)).pos_financial_review_generation,null);
  assert.equal(await fulfillmentRouteProbe(legacyPaid),'ok','Post-reconciliation fulfillment transition must complete without side effects');
  const fulfillmentAfterReconcile = await updateFulfillment(legacyPaid,'ready',await fulfillmentVersion(legacyPaid),'legacy-after-reconcile');
  if (!fulfillmentAfterReconcile.success) {
    const diagnostic = await diagnoseFulfillmentFailure(legacyPaid);
    assert.fail('Post-reconciliation fulfillment RPC failed: ' + JSON.stringify(diagnostic));
  }
  assert.equal(fulfillmentAfterReconcile.success,true,JSON.stringify(fulfillmentAfterReconcile));
  const afterFulfillment = await counts(legacyPaid);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) assert.deepEqual(afterFulfillment[field],legacyBefore[field],field);
  assert.deepEqual(afterFulfillment.reservations,legacyPaidEffects.reservations);
  record('REC-07-legacy-positive-reconciliation',{status:'PASS',sale:legacyPaid.draft,folio:originalFolio,
    originalReceiptPreserved:true,adminCrossDeviceAuthorized:true,originalDeviceRetained:true,
    claimAndReservationRemainExpired:true,zeroNewFinancialOrInventoryEffects:true,
    rejectedActions:['protection','claim','preparation','release','revalidation','legacy-finalization','fulfillment-before-reconciliation'],
    actualConcurrentResolutionVsRevalidation:true,idempotentReplay:true,postSaleFulfillmentContinues:true});
  const protectVsRevalidate = await setup(fixture(23,'protect-vs-revalidate'),'idle');
  await expire(protectVsRevalidate);
  assert.equal(await expireReservation(protectVsRevalidate),1);
  const protectRaceEffects = await counts(protectVsRevalidate);
  const [protectRaceWinner,protectRaceContender] = await race(
    'protection-vs-revalidation',
    'select '+protectExpr(protectVsRevalidate,A,null)+'::text',
    'select '+revalidateExpr(protectVsRevalidate)+'::text'
  );
  assert.equal(protectRaceWinner[0].success,true,JSON.stringify(protectRaceWinner[0]));
  assert.equal(protectRaceContender[0].success,false,JSON.stringify(protectRaceContender[0]));
  assert.equal(protectRaceContender[0].code,reviewCode);
  assert.equal((await order(protectVsRevalidate)).stock_reservation_status,'expired');
  assert.deepEqual(await counts(protectVsRevalidate),protectRaceEffects);
  record('REC-08-protection-vs-revalidation-race',{status:'PASS',actualConcurrentConnections:true,
    protectionWon:true,revalidationRejected:true,reservationHistoryUnchanged:true,noFinancialEffects:true});

  const normalRevalidation = await setup(fixture(22,'normal-revalidation'),'fresh');
  assert.equal(await expireReservation(normalRevalidation),1);
  const normalBefore = await counts(normalRevalidation);
  const normalRevalidated = await revalidate(normalRevalidation);
  assert.equal(normalRevalidated.success,true,JSON.stringify(normalRevalidated));
  assert.equal((await order(normalRevalidation)).stock_reservation_status,'reserved');
  const normalAfter = await counts(normalRevalidation);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) assert.deepEqual(normalAfter[field],normalBefore[field],field);
  record('REC-08-normal-order-remains-revalidatable',{status:'PASS',expiredReservationRevalidated:true,noFinancialEffects:true});

  const shadowAfterExpiry = await setup(fixture(24,'shadow-after-expiry'),'idle');
  assert.equal(await expireReservation(shadowAfterExpiry),1);
  await sql('update public.ecommerce_orders set pos_conversion_sale_id='+q(shadowAfterExpiry.draft)+
    ',pos_conversion_key='+q(shadowAfterExpiry.key)+' where id='+q(shadowAfterExpiry.id));
  await sql('insert into public.pos_sales(id,license_id,local_sale_id,source_mode,sales_channel,ecommerce_order_id,idempotency_key,status,metadata) values ('+
    [q(shadowAfterExpiry.draft),q(tenant),q(shadowAfterExpiry.draft),"'shadow'","'ecommerce'",q(shadowAfterExpiry.id),
      q('ecom-review-shadow-'+shadowAfterExpiry.label),"'closed'",
      q(JSON.stringify({origin:'ecommerce',ecommerceOrderId:shadowAfterExpiry.id,ecommerceConversionKey:shadowAfterExpiry.key}))+'::jsonb'].join(',')+
    ')');
  const shadowEffectsBeforeFulfillment = await counts(shadowAfterExpiry);
  const shadowFulfillment = await updateFulfillment(shadowAfterExpiry,'ready',await fulfillmentVersion(shadowAfterExpiry),'shadow-after-expiry-fulfillment');
  assert.equal(shadowFulfillment.success,true,JSON.stringify(shadowFulfillment));
  const shadowAfter = await order(shadowAfterExpiry);
  assert.equal(shadowAfter.fulfillment_status,'ready');
  assert.equal(shadowAfter.stock_reservation_status,'expired');
  const shadowEffectsAfterFulfillment = await counts(shadowAfterExpiry);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) {
    assert.deepEqual(shadowEffectsAfterFulfillment[field],shadowEffectsBeforeFulfillment[field],field);
  }
  assert.deepEqual(shadowEffectsAfterFulfillment.reservations,shadowEffectsBeforeFulfillment.reservations);
  record('REC-08-shadow-fulfillment-after-expiry',{status:'PASS',existingShadowSaleRetained:true,
    expiredReservationNotRecreated:true,fulfillmentProgressed:true,noCloudFinancialOrInventoryEffects:true});

  const readByOtherAdminDevice = await readReview(idle, B);
  assert.deepEqual(readByOtherAdminDevice, {
    success: true, orderId: idle.id, protected: true, generation: protectedIdle.generation,
    state: 'review_protected', financialMode: 'unknown',
    protectedAt: storedIdle.pos_financial_review.protectedAt,
    protectedByActorKey: storedIdle.pos_financial_review.protectedByActorKey,
    protectedByDeviceRef: storedIdle.pos_financial_review.protectedByDeviceRef,
    originalConversionAttemptId: null, originalConversionSaleId: null,
    originalConversionKey: null, originalDraftId: idle.draft,
    dispatchAuthorized: false, terminalResolutionAuthorized: false,
    commercialContinuationEnabled: false
  });
  record('protected-review-read-from-another-admin-device', { status: 'PASS', sameTenant: true, noMutation: true });
  const reservedAuthProbe = await setup(fixture(16, 'reserved-auth-probe'), 'reserved');
  const reservedAuthProbeBefore = await originalOrder(reservedAuthProbe);
  const reservedAuthProbeEffects = await counts(reservedAuthProbe);
  assert.equal((await protect(reservedAuthProbe, B)).code, 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID');
  assert.equal((await protect(reservedAuthProbe, foreign)).code, 'ECOMMERCE_ORDER_NOT_FOUND');
  assert.equal((await protect(reservedAuthProbe, A, uid(99))).code, 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID');
  assert.deepEqual(await originalOrder(reservedAuthProbe), reservedAuthProbeBefore);
  assert.deepEqual(await counts(reservedAuthProbe), reservedAuthProbeEffects);
  record('live-reserved-review-authorization-fence', { status: 'PASS', wrongDevice: true, wrongTenant: true, wrongToken: true, noMutation: true });
  const expiredCrossDevice = await setup(fixture(14, 'expired-cross-device'), 'idle');
  await expire(expiredCrossDevice);
  const expiredHoldOrderBefore = await originalOrder(expiredCrossDevice);
  const expiredHoldEffectsBefore = await counts(expiredCrossDevice);
  const protectedExpired = await protect(expiredCrossDevice, B, null);
  assert.equal(protectedExpired.success, true, JSON.stringify(protectedExpired));
  assert.equal(protectedExpired.dispatchAuthorized, false);
  assert.deepEqual(await originalOrder(expiredCrossDevice), expiredHoldOrderBefore);
  assert.deepEqual(await counts(expiredCrossDevice), expiredHoldEffectsBefore);
  assert.equal((await readReview(expiredCrossDevice, A)).generation, protectedExpired.generation);
  record('expired-claim-cross-device-admin-hold', { status: 'PASS', noNewClaim: true, noFinancialEffects: true });
  await verifyAuth(foreign,foreignTenant,uid(83),'admin:'+uid(84));
  const effectsBeforeRediscovery = await counts(reserved);
  const rediscoveredReserved = await protect(reserved, B);
  assert.equal(rediscoveredReserved.success, true, JSON.stringify(rediscoveredReserved));
  assert.equal(rediscoveredReserved.changed, false);
  assert.equal(rediscoveredReserved.idempotent, true);
  assert.equal(rediscoveredReserved.generation, protectedReserved.generation);
  assert.deepEqual(await originalOrder(reserved), reservedBefore);
  assert.deepEqual(await counts(reserved), effectsBeforeRediscovery);
  record('protected-review-idempotent-cross-device-read', { status: 'PASS', sameGeneration: true, noMutation: true });
  // Effective admin authentication requires exactly one active owner. A new
  // authorized owner on the original device may rediscover an existing hold,
  // but must not replace its generation or financial provenance.
  const otherActor = "'lab-license-a','lab-device-a','lab-device-token-a','ecom-review-other-session'";
  await sql("begin;update public.license_admin_users set is_owner=false where id="+q(originalAdmin)+";" +
    "insert into public.license_admin_users(id,license_id,username,display_name,password_hash,is_owner,is_active) values ("+q(uid(91))+","+q(tenant)+",'ecom-review-other','Synthetic successor owner',extensions.crypt('fixture-only',extensions.gen_salt('bf')),true,true);" +
    "insert into public.license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at) values ("+q(uid(92))+","+q(tenant)+","+q(uid(91))+","+q(deviceA)+",extensions.crypt('ecom-review-other-session',extensions.gen_salt('bf')),now()+interval '1 day');commit;");
  const effectsBeforeSuccessorRediscovery = await counts(reserved);
  try {
    await verifyAuth(otherActor,tenant,deviceA,'admin:'+uid(91));
    const rediscoveredByNewAdmin = await protect(reserved,otherActor);
    assert.equal(rediscoveredByNewAdmin.success, true, JSON.stringify(rediscoveredByNewAdmin));
    assert.equal(rediscoveredByNewAdmin.changed, false);
    assert.equal(rediscoveredByNewAdmin.idempotent, true);
    assert.equal(rediscoveredByNewAdmin.generation, protectedReserved.generation);
    assert.equal(rediscoveredByNewAdmin.protectedByActorKey, protectedReserved.protectedByActorKey);
  } finally {
    await sql("begin;update public.license_admin_users set is_owner=false where id="+q(uid(91))+";update public.license_admin_users set is_owner=true where id="+q(originalAdmin)+";commit;");
  }
  await verifyAuth(A,tenant,deviceA,actor);
  assert.deepEqual(await originalOrder(reserved), reservedBefore);
  assert.deepEqual(await counts(reserved), effectsBeforeSuccessorRediscovery);
  record('SQL-11', { status: 'PASS', authenticatedActorsVerified: true, wrongDevice: true, wrongTenant: true, wrongToken: true,
    actorCase: 'authorized successor admin re-discovered the existing hold without changing its generation or owner' });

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
  const independent = await json("select jsonb_build_object(" +
    "'sale',(select count(*) from public.pos_sales where license_id=" + q(tenant) + " and id='ecom-review-ordinary-1')," +
    "'payments',(select count(*) from public.pos_sale_payments where license_id=" + q(tenant) + " and sale_id='ecom-review-ordinary-1')," +
    "'cash',(select count(*) from public.pos_cash_movements where license_id=" + q(tenant) + " and sale_id='ecom-review-ordinary-1')," +
    "'inventory',(select count(*) from public.pos_inventory_movements where license_id=" + q(tenant) + " and sale_id='ecom-review-ordinary-1')," +
    "'financialIntent',(select count(*) from public.pos_financial_operations where license_id=" + q(tenant) + " and idempotency_key='ecom-review-ordinary-key')," +
    "'folio',(select folio from public.pos_sales where license_id=" + q(tenant) + " and id='ecom-review-ordinary-1')," +
    "'stock',(select stock from public.pos_products where license_id=" + q(tenant) + " and id='ecom-review-ordinary-product'))::text");
  assert.deepEqual(independent, { sale: 1, payments: 1, cash: 1, inventory: 1, financialIntent: 1, folio: independent.folio, stock: 18 });
  assert.ok(independent.folio);
  const stillProtected = await order(released);
  assert.equal(stillProtected.pos_financial_review_generation, protectedReleased.generation);
  assert.equal(stillProtected.pos_financial_review.financialMode, 'unknown');
  assert.equal(stillProtected.pos_financial_review.state, 'review_protected');
  assert.deepEqual((await counts(released)).reservations, releasedEffects.reservations);
  record('independent-sale-with-protected-history', { status: 'PASS', saleEffectsPersistedOnce: true, folioAssigned: true, historicalReviewUnchanged: true, reservationsUnchanged: true, independent });

  const holdWins = await setup(fixture(4, 'hold-wins'), 'reserved');
  const dispatchWins = await setup(fixture(5, 'dispatch-wins'), 'reserved');
  await sql("insert into public.pos_customers(id,license_id,name,credit_limit) values "+
    "('ecom-review-credit-successor-customer',"+q(tenant)+",'Synthetic successor credit customer',100),"+
    "('ecom-review-credit-full-customer',"+q(tenant)+",'Synthetic full credit customer',100),"+
    "('ecom-review-credit-mixed-customer',"+q(tenant)+",'Synthetic mixed credit customer',100),"+
    "('ecom-review-credit-card-customer',"+q(tenant)+",'Synthetic credit card customer',100)");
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
  reviewRejected(protectionResult[0]);
  const after = await counts(dispatchWins);
  for (const field of ['sales', 'payments', 'cash', 'inventory', 'fin01']) assert.equal(after[field], before[field] + 1, field);
  assert.equal(after.stock.stock, before.stock.stock - 1);
  assert.equal(after.batch.stock, before.batch.stock - 1);
  // FIN01 commits physical stock; only ecommerce completion consumes the hold.
  assert.equal(after.stock.committed,before.stock.committed);
  assert.equal(after.batch.committed,before.batch.committed);
  assert.deepEqual(after.reservations,before.reservations);
  assert.equal(after.folios.length,before.folios.length);
  assert.equal(after.folios.find(x=>x.sequence_name==='sale').current_value,
    before.folios.find(x=>x.sequence_name==='sale').current_value+1);
  assert.deepEqual(await events(dispatchWins),{conversion:0,productConsumed:0,batchConsumed:0});
  const unresolvedOrder = await order(dispatchWins);
  assert.equal(unresolvedOrder.fulfillment_status,'preparing');
  assert.equal(unresolvedOrder.pos_financial_review_generation, null,
    'A newly created review generation must not wrap an already completed legacy sale');
  assert.equal(unresolvedOrder.pos_conversion_status, 'reserved');
  assert.equal(unresolvedOrder.converted_sale_id, null);
  const linkedSale = await json("select jsonb_build_object('id',id,'folio',folio,'total',total,'ecommerceOrderId',ecommerce_order_id,'status',status)::text from public.pos_sales where license_id=" + q(tenant) + " and id=" + q(dispatchWins.draft));
  assert.equal(linkedSale.ecommerceOrderId, dispatchWins.id);
  assert.equal(linkedSale.total, 10);
  assert.ok(linkedSale.folio);
  const recovered = await json('select (' + op.receipt + " #> '{payload,result}')::text");
  assert.deepEqual(recovered, receipt);
  assert.deepEqual(await json('select (' + op.execute + "->'payload')::text"), receipt);
  assert.deepEqual(await counts(dispatchWins), after);
  // The exact original device may finish the ecommerce link after its own
  // matching FIN01 sale won the race. This is positive completion of the one
  // existing sale, not a new dispatch; a successor device cannot inherit
  // that authority from the persisted claim.
  reviewRejected(await complete(dispatchWins, B));
  assert.deepEqual(await counts(dispatchWins), after);
  const completedExistingSale = await complete(dispatchWins);
  assert.equal(completedExistingSale.success, true, JSON.stringify(completedExistingSale));
  assert.equal(completedExistingSale.changed, true, JSON.stringify(completedExistingSale));
  assert.equal(completedExistingSale.convertedSaleId, dispatchWins.draft);
  const afterCompletion = await counts(dispatchWins);
  for (const field of ['sales', 'payments', 'cash', 'inventory', 'fin01', 'folios']) {
    assert.deepEqual(afterCompletion[field], after[field], field + ' must not change during positive completion');
  }
  assert.equal(afterCompletion.stock.stock, after.stock.stock, 'positive completion cannot move physical product stock again');
  assert.equal(afterCompletion.batch.stock, after.batch.stock, 'positive completion cannot move physical batch stock again');
  assert.equal(afterCompletion.stock.committed, after.stock.committed - 1, 'the original product reservation is released exactly once');
  assert.equal(afterCompletion.batch.committed, after.batch.committed - 1, 'the original batch reservation is released exactly once');
  assert.ok(afterCompletion.reservations.length > 0);
  assert.ok(afterCompletion.reservations.every(reservation => reservation.status === 'consumed'));
  assert.deepEqual(await events(dispatchWins), { conversion: 1, productConsumed: 1, batchConsumed: 1 });
  const completionReplay = await complete(dispatchWins);
  assert.equal(completionReplay.success, true, JSON.stringify(completionReplay));
  assert.equal(completionReplay.changed, false, JSON.stringify(completionReplay));
  assert.equal(completionReplay.idempotent, true, JSON.stringify(completionReplay));
  assert.deepEqual(await counts(dispatchWins), afterCompletion);
  reviewRejected(await cancel(dispatchWins));
  assert.deepEqual(await counts(dispatchWins), afterCompletion);
  reviewRejected(await claim(dispatchWins));

  // The completed legacy sale is not wrapped in a new protection generation.
  // The generationless, expired-reservation positive path is exercised above
  // using the exact REC-07 history; this race proves the protection boundary.
  assert.deepEqual(await json('select ('+op.receipt+" #> '{payload,result}')::text"),receipt);
  assert.deepEqual(await json('select ('+op.execute+"->'payload')::text"),receipt);
  await sql(rejectedWriter(financial(dispatchWins,true,2,'ecom-review-terminal-alternate-key').execute));
  reviewRejected(await cancel(dispatchWins));
  reviewRejected(await claim(dispatchWins));
  assert.deepEqual(await counts(dispatchWins),afterCompletion);
  assert.deepEqual(await events(dispatchWins),{conversion:1,productConsumed:1,batchConsumed:1});
  record('REC-08-dispatch-wins-protection-is-denied',{status:'PASS',actualConcurrentConnections:true,
    preparingLiveReservationPositiveCompletion:true,newReviewGenerationDenied:true,
    originalDeviceCompletion:true,successorDeviceDenied:true,
    originalSaleAndFolioPreserved:true,idempotentCompletionAndReceiptReplay:true,zeroAdditionalFinancialOrInventoryEffects:true});
  record('SQL-08',{status:'PASS',scope:'pre-reconciliation receipt and FIN01 replay',originalReceiptPreserved:true,noNewEffects:true});

  // Reproduce the second real incident shape on a disposable order: accepted
  // and prepared, claim and fulfillment hold both expired, conversion still
  // idle, the old local attempt fails before FIN01, and its outcome remains
  // unknown. Never run this against a historical production order.
  const expiredIdle=await setup(fixture(17,'expired-idle-history'),'idle');
  await expire(expiredIdle);
  await sql("update public.ecommerce_orders set fulfillment_hold_expires_at=now()-interval '1 second' where id="+q(expiredIdle.id));
  assert.equal(Number(await sql('select private.ecommerce_expire_abandoned_stock_reservations()')),1);
  const expiredIdleOrder=await order(expiredIdle);
  assert.equal(expiredIdleOrder.status,'accepted');
  assert.equal(expiredIdleOrder.pos_draft_status,'prepared');
  assert.equal(expiredIdleOrder.pos_conversion_status,'idle');
  assert.equal(expiredIdleOrder.stock_reservation_status,'expired');
  assert.ok(expiredIdleOrder.pos_claim_expires_at && Date.parse(expiredIdleOrder.pos_claim_expires_at)<=Date.now());
  const expiredIdleBefore=await counts(expiredIdle);
  assert.equal(expiredIdleBefore.stock.committed,0);
  assert.equal(expiredIdleBefore.batch.committed,0);
  assert.ok(expiredIdleBefore.reservations.length>0);
  assert.ok(expiredIdleBefore.reservations.every(r=>r.status==='expired'));
  const incompleteAttempt=await begin(expiredIdle);
  assert.equal(incompleteAttempt.success,false,JSON.stringify(incompleteAttempt));
  const noFinance=await json("select jsonb_build_object("+
    "'operations',(select count(*) from public.pos_financial_operations where license_id="+q(tenant)+" and (canonical_request #>> '{sale,id}'="+q(expiredIdle.draft)+" or idempotency_key="+q(expiredIdle.key)+")),"+
    "'sales',(select count(*) from public.pos_sales where license_id="+q(tenant)+" and (id="+q(expiredIdle.draft)+" or local_sale_id="+q(expiredIdle.draft)+" or ecommerce_order_id="+q(expiredIdle.id)+")))::text");
  assert.deepEqual(noFinance,{operations:0,sales:0});
  const protectedIdleHistory=await protect(expiredIdle,A,null);
  assert.equal(protectedIdleHistory.success,true,JSON.stringify(protectedIdleHistory));
  assert.equal(protectedIdleHistory.financialMode,'unknown');
  assert.equal(protectedIdleHistory.originalConversionAttemptId,null);
  assert.deepEqual(await counts(expiredIdle),expiredIdleBefore);
  const restoredReview=await readReview(expiredIdle);
  assert.equal(restoredReview.protected,true);
  assert.equal(restoredReview.generation,protectedIdleHistory.generation);
  assert.equal(restoredReview.originalConversionAttemptId,null);
  const beforeIndependent=await counts(expiredIdle);
  const ordinaryV2=ordinary
    .replaceAll('public.pos_execute_financial_operation_v1(', 'public.pos_execute_financial_operation_v2(')
    .replaceAll('::jsonb);', '::jsonb,'+q(contract)+'::jsonb);');
  assert.equal((ordinaryV2.match(/public\.pos_execute_financial_operation_v2\(/g)||[]).length,2);
  const independentReplay=await sql(ordinaryV2.replace(/^\\set ON_ERROR_STOP on\s*/m, '')
    .replaceAll('lab-ordinary','ecom-review-expired-history-independent')
    .replaceAll('synthetic ordinary product','ecom review expired history independent product')
    .replaceAll('Synthetic ordinary product','Ecom review expired history independent product'));
  assert.match(independentReplay,/PASS_ORDINARY_SALE_AND_REPLAY/);
  const afterIndependent=await counts(expiredIdle);
  assert.deepEqual(afterIndependent.stock,beforeIndependent.stock);
  assert.deepEqual(afterIndependent.batch,beforeIndependent.batch);
  assert.deepEqual(afterIndependent.reservations,beforeIndependent.reservations);
  assert.equal((await order(expiredIdle)).pos_financial_review_generation,protectedIdleHistory.generation);
  record('expired-claim-and-reservation-idle-incident',{status:'PASS',
    lifecycle:'private.ecommerce_expire_abandoned_stock_reservations',claimExpired:true,reservationExpired:true,
    conversionIdle:true,localAttemptIncomplete:true,noFin01OrSale:true,financialMode:'unknown',
    originalAttemptNotFabricated:true,reservationPreserved:true,independentSaleReplay:true,
    noEffectsOnProtectedOrder:true});

  // A new protocol must be explicitly enabled by the server, never by
  // client mode/version. No production enrollment exists in the migration.
  const freshClosed=await setup(fixture(7,'active-close-first'),'fresh');
  const freshPaid=await setup(fixture(8,'active-dispatch-first'),'fresh');
  const freshRace=await setup(fixture(9,'active-acquire-race'),'fresh');
  const oldAttempt=await setup(fixture(10,'legacy-pristine-denial'),'claimed');
  const earlyClosed=await setup(fixture(11,'early-close'),'fresh');
  const earlyPaid=await setup(fixture(12,'early-paid'),'fresh');
  assert.equal((await order(freshClosed)).pos_cloud_pristine,true);
  assert.equal((await acquire(freshClosed,activeOp(freshClosed))).code,'ECOMMERCE_POS_CLOUD_AUTHORITY_DISABLED');
  await sql("insert into private.pos_ecom_cloud_authority_enrollment_v1(license_id) values ("+q(tenant)+")");
  assert.equal((await call('ecommerce_pos_financial_review_capabilities_v1',A)).cloudActiveProtocolEnrolled,true);
  const initialClosedGeneration=await prepare(freshClosed);
  assert.equal(initialClosedGeneration.success,true,JSON.stringify(initialClosedGeneration));
  const opClosed=creditFinancial(freshClosed,initialClosedGeneration.generation,'ecom-review-credit-successor-customer');
  const activePerms=await json("select jsonb_build_object("+
    "'anonEnrollment',has_table_privilege('anon','private.pos_ecom_cloud_authority_enrollment_v1','INSERT'),"+
    "'anonContext',has_table_privilege('anon','private.pos_ecom_cloud_dispatch_context_v1','INSERT'),"+
    "'authContext',has_table_privilege('authenticated','private.pos_ecom_cloud_dispatch_context_v1','INSERT'),"+
    "'anonCloseProof',has_function_privilege('anon','private.pos_ecom_cloud_negative_proof_v1(public.ecommerce_orders)','EXECUTE'),"+
    "'anonAcquire',has_function_privilege('anon','public.ecommerce_acquire_pos_cloud_authority_v1(text,text,text,text,uuid,text,text,jsonb,text)','EXECUTE'))::text");
  assert.deepEqual(activePerms,{anonEnrollment:false,anonContext:false,authContext:false,anonCloseProof:false,anonAcquire:true});
  evidence.activePermissions=activePerms;
  assert.equal((await order(oldAttempt)).pos_cloud_pristine,false);
  reviewRejected(await acquire(oldAttempt,activeOp(oldAttempt)));
  reviewRejected(await closeActive(idle,protectedIdle.generation,activeOp(idle)));
  const beforeAcquire=await counts(freshRace);
  const opRace=activeOp(freshRace), alternateRace=activeOp(freshRace,2);
  const [generationWinner,generationContender]=await race('active-acquire',
    'select '+acquireExpr(freshRace,opRace)+'::text',
    'select '+acquireExpr(freshRace,alternateRace)+'::text');
  assert.equal(generationWinner[0].success,true,JSON.stringify(generationWinner[0]));
  reviewRejected(generationContender[0]);
  assert.equal((await order(freshRace)).pos_financial_review_generation,generationWinner[0].generation);
  assert.deepEqual(await counts(freshRace),beforeAcquire);
  record('SQL-05',{status:'PASS',scope:'actual competing Cloud authority keys and historical protection/claim',actualConcurrentConnections:true,noEffects:true});

  const acquireBefore=await counts(freshClosed);
  const genClosed=await acquire(freshClosed,opClosed);
  assert.equal(genClosed.success,true,JSON.stringify(genClosed));
  assert.equal((await acquire(freshClosed,opClosed)).generation,genClosed.generation);
  const activeOrder=await order(freshClosed);
  assert.equal(activeOrder.pos_cloud_pristine,false);
  assert.equal(activeOrder.pos_financial_review.state,'cloud_active');
  assert.equal(activeOrder.pos_financial_review.financialMode,'cloud');
  assert.equal(activeOrder.pos_financial_review.financialKey,opClosed.key);
  assert.equal(activeOrder.pos_financial_review.originalConversionAttemptId,genClosed.attemptId);
  assert.equal(activeOrder.pos_financial_review.requestHash,await sql('select '+opClosed.digest));
  freshClosed.token=genClosed.claimToken;freshClosed.attempt=genClosed.attemptId;
  const activeCloudOrderSnapshot=await json("select public.ecommerce_admin_get_order('lab-license-a','lab-device-a','lab-device-token-a',"+q(freshClosed.id)+",'lab-admin-session')::text");
  assert.equal(activeCloudOrderSnapshot.success,true,JSON.stringify(activeCloudOrderSnapshot));
  assert.equal(activeCloudOrderSnapshot.order.posDraft.isClaimedByCurrentActor,false);
  assert.equal(activeCloudOrderSnapshot.order.posDraft.claimToken,undefined);
  reviewRejected(await claim(freshClosed));
  reviewRejected(await begin(freshClosed));
  reviewRejected(await cancel(freshClosed));
  reviewRejected(await release(freshClosed));
  reviewRejected(await acquire(freshClosed,activeOp(freshClosed,2)));
  reviewRejected(await json('select '+executeActive(freshClosed,genClosed.generation,
    {...opClosed,operationType:'sale.cashier_inventory'})+'::text'));
  const rejectActive=async (gen,op,auth=A)=>reviewRejected(await json('select '+executeActive(freshClosed,gen,op,auth)+'::text'));
  await rejectActive(uid(999),opClosed);
  await rejectActive(genClosed.generation,{...opClosed,key:activeKey(freshClosed,2)});
  await rejectActive(genClosed.generation,{...opClosed,digest:q('sha256:'+'0'.repeat(64))});
  await rejectActive(genClosed.generation,{...opClosed,payload:q(JSON.stringify({...request(freshClosed),unboundMetadata:true}))+'::jsonb'});
  await rejectActive(genClosed.generation,opClosed,B);
  assert.equal((await json('select '+executeActive(freshClosed,genClosed.generation,opClosed,foreign)+'::text')).code,'ECOMMERCE_ORDER_NOT_FOUND');
  await sql(rejectedWriter(opClosed.execute)); // direct public FIN01 v2, no wrapper admission
  const forgedRequest=request(freshClosed,true);
  forgedRequest.sale.id='ecom-review-alternate-sale-id';
  forgedRequest.sale.local_sale_id=forgedRequest.sale.id;
  forgedRequest.sale.metadata={cloudAuthorityGeneration:genClosed.generation};
  const forgedPayload=q(JSON.stringify(forgedRequest))+'::jsonb';
  const forgedHash="private.financial_operation_hash('sale.cashier_inventory',private.canonical_financial_request_v1('sale.cashier_inventory',"+forgedPayload+"),"+q(actor)+",'lab-cash-a','lab-station-a')";
  await sql(rejectedWriter(rpc('pos_execute_financial_operation_v2',A,q('ecom-review-forged-generation'),forgedHash,"'sale.cashier_inventory'",forgedPayload,q(contract)+'::jsonb')));
  assert.deepEqual(await counts(freshClosed),acquireBefore);
  const [negativeClose]=await race('active-close-first',
    'select '+closeExpr(freshClosed,genClosed.generation,opClosed)+'::text',
    rejectedWriter(executeActive(freshClosed,genClosed.generation,opClosed)));
  assert.equal(negativeClose[0].success,true,JSON.stringify(negativeClose[0]));
  const negativeOrder=await order(freshClosed);
  assert.equal(negativeOrder.pos_financial_review.state,'cloud_closed_without_dispatch');
  assert.equal(negativeOrder.pos_financial_review_generation,genClosed.generation);
  assert.equal(negativeOrder.pos_financial_review.terminalResolution.financialKey,opClosed.key);
  assert.equal(negativeOrder.pos_financial_review.terminalResolution.kind,'cloud_closed_without_dispatch');
  assert.equal(negativeOrder.pos_financial_review.terminalResolution.operationType,'sale.credit');
  assert.equal((await closeActive(freshClosed,genClosed.generation,opClosed)).idempotent,true);
  await sql(rejectedWriter(executeActive(freshClosed,genClosed.generation,opClosed)));
  reviewRejected(await acquire(freshClosed,activeOp(freshClosed,3)));
  assert.deepEqual(await counts(freshClosed),acquireBefore);
  assert.deepEqual(await events(freshClosed),{conversion:0,productConsumed:0,batchConsumed:0});
  record('SQL-06',{status:'PASS',scope:'enrolled fresh Cloud negative close before FIN01 exists',actualConcurrentConnections:true,lateDispatchDenied:true,noFinancialEffects:true,terminalGenerationRetained:true});

  const successorDiagnostic=await json("select jsonb_build_object("+
    "'eligible',private.pos_ecom_cloud_successor_eligible_v1(o),"+
    "'state',o.pos_financial_review->>'state',"+
    "'terminalKind',o.pos_financial_review #>> '{terminalResolution,kind}',"+
    "'terminalGenerationMatches',o.pos_financial_review #>> '{terminalResolution,generation}'=o.pos_financial_review_generation::text,"+
    "'terminalAttemptMatches',o.pos_financial_review #>> '{terminalResolution,attemptId}'=o.pos_conversion_attempt_id,"+
    "'terminalIdentityMatches',o.pos_financial_review #>> '{terminalResolution,financialKey}'=o.pos_financial_review->>'financialKey' and o.pos_financial_review #>> '{terminalResolution,requestHash}'=o.pos_financial_review->>'requestHash' and o.pos_financial_review #>> '{terminalResolution,saleId}'=o.pos_conversion_sale_id,"+
    "'terminalHashShape',coalesce(o.pos_financial_review->>'requestHash' ~ '^sha256:[0-9a-f]{64}$',false),"+
    "'digestShape',coalesce(o.pos_financial_review->>'requestDigest' ~ '^[0-9a-f]{64}$',false),"+
    "'conversionIdentity',o.pos_conversion_sale_id=o.pos_draft_id and o.pos_conversion_key='ecommerce:'||o.id::text and o.pos_financial_review->>'originalConversionAttemptId'=o.pos_conversion_attempt_id and o.pos_financial_review->>'originalConversionSaleId'=o.pos_conversion_sale_id and o.pos_financial_review->>'originalConversionKey'=o.pos_conversion_key,"+
    "'stageReady',o.status='accepted' and o.fulfillment_status='preparing' and o.pos_draft_status='prepared' and o.pos_conversion_status='reserved' and o.converted_sale_id is null,"+
    "'actorDeviceMatches',o.pos_claim_actor_ref=o.pos_financial_review->>'protectedByDeviceRef' and o.pos_conversion_actor_ref=o.pos_claim_actor_ref,"+
    "'claimLive',o.pos_claim_token is not null and o.pos_claim_expires_at>now(),"+
    "'reservationLive',o.stock_reservation_status='reserved' and o.stock_reservation_phase='fulfillment' and o.fulfillment_hold_expires_at>now() and exists(select 1 from public.ecommerce_order_inventory_reservations r where r.license_id=o.license_id and r.order_id=o.id and r.status='reserved') and not exists(select 1 from public.ecommerce_order_inventory_reservations r where r.license_id=o.license_id and r.order_id=o.id and r.status is distinct from 'reserved'),"+
    "'financialEffectsAbsent',not exists(select 1 from public.pos_financial_operations f where f.license_id=o.license_id and (f.idempotency_key=o.pos_financial_review->>'financialKey' or f.canonical_request #>> '{sale,id}'=o.pos_conversion_sale_id)),"+
    "'saleAndIdempotencyAbsent',not exists(select 1 from public.pos_idempotency_keys k where k.license_id=o.license_id and k.idempotency_key in (o.pos_conversion_key,o.pos_financial_review->>'financialKey')) and not exists(select 1 from public.pos_sales s where s.license_id=o.license_id and (s.id=o.pos_conversion_sale_id or s.local_sale_id=o.pos_conversion_sale_id or s.ecommerce_order_id=o.id))"+
    ")::text from public.ecommerce_orders o where o.license_id="+q(tenant)+" and o.id="+q(freshClosed.id));
  const successorPrepareExpr=f=>rpc('ecommerce_prepare_pos_cloud_authority_v1',A,q(f.id));
  const [successorRace]=await race('successor-vs-late-callback',
    'select '+successorPrepareExpr(freshClosed)+'::text',
    rejectedWriter(opClosed.execute));
  const successor=successorRace[0];
  assert.equal(successor.success,true,JSON.stringify({successor,successorDiagnostic}));
  assert.equal(successor.idempotent,false);
  assert.notEqual(successor.generation,genClosed.generation);
  assert.notEqual(successor.attemptId,genClosed.attemptId);
  assert.equal(successor.claimToken,genClosed.claimToken);
  assert.equal(successor.predecessorGeneration,genClosed.generation);
  assert.equal(successor.predecessorAttemptId,genClosed.attemptId);
  assert.equal(successor.predecessorFinancialKey,opClosed.key);
  assert.equal(successor.predecessorRequestHash,await sql('select '+opClosed.digest));
  assert.equal(successor.predecessorOperationType,'sale.credit');
  assert.equal(successor.predecessorTerminalResolution.kind,'cloud_closed_without_dispatch');
  const archived=await json("select jsonb_build_object('generation',generation,'state',state,'attemptId',attempt_id,'saleId',sale_id,'conversionKey',conversion_key,'financialKey',financial_key,'requestHash',request_hash,'requestDigest',request_digest,'operationType',operation_type,'terminalResolution',terminal_resolution)::text from private.pos_ecom_cloud_authority_history_v1 where license_id="+q(tenant)+" and order_id="+q(freshClosed.id));
  assert.deepEqual(archived,{generation:genClosed.generation,state:'cloud_closed_without_dispatch',attemptId:genClosed.attemptId,
    saleId:freshClosed.draft,conversionKey:freshClosed.key,financialKey:opClosed.key,
    requestHash:await sql('select '+opClosed.digest),requestDigest:negativeOrder.pos_financial_review.requestDigest,
    operationType:'sale.credit',
    terminalResolution:negativeOrder.pos_financial_review.terminalResolution});
  const successorOrder=await order(freshClosed);
  assert.equal(successorOrder.pos_financial_review_generation,successor.generation);
  assert.equal(successorOrder.pos_financial_review.state,'cloud_preparing');
  assert.equal(successorOrder.pos_conversion_attempt_id,successor.attemptId);
  assert.equal(successorOrder.pos_conversion_sale_id,freshClosed.draft);
  assert.equal(successorOrder.pos_financial_review.successorOfGeneration,genClosed.generation);
  assert.deepEqual(await counts(freshClosed),acquireBefore);
  const currentAuthority=await call('ecommerce_get_pos_cloud_authority_v1',A,q(freshClosed.id),q(successor.generation),q(successor.claimToken));
  assert.equal(currentAuthority.previousGenerations.length,1);
  assert.equal(currentAuthority.previousGenerations[0].generation,genClosed.generation);
  assert.equal(currentAuthority.previousGenerations[0].operationType,'sale.credit');
  reviewRejected(await json('select '+executeActive(freshClosed,genClosed.generation,opClosed)+'::text'));
  reviewRejected(await acquire(freshClosed,opClosed));
  assert.equal((await json('select '+successorPrepareExpr(freshClosed)+'::text')).generation,successor.generation);
  const successorOp=financial(freshClosed,false,2,freshClosed.key+':'+successor.generation);
  const successorBound=await acquire(freshClosed,successorOp);
  assert.equal(successorBound.success,true,JSON.stringify(successorBound));
  assert.equal(successorBound.generation,successor.generation);
  assert.equal(successorBound.attemptId,successor.attemptId);
  const successorBeforeSale=await counts(freshClosed);
  const successorReceipt=await json('select ('+executeActive(freshClosed,successor.generation,successorOp)+"->'payload')::text");
  assert.equal(successorReceipt.success,true,JSON.stringify(successorReceipt));
  assert.equal((await resolveCloud(freshClosed,successor.generation,successorOp)).success,true);
  const successorAfterSale=await counts(freshClosed);
  for(const field of ['sales','payments','cash','inventory','fin01']) assert.equal(successorAfterSale[field],successorBeforeSale[field]+1,field);
  assert.equal(successorAfterSale.stock.stock,successorBeforeSale.stock.stock-1);
  assert.deepEqual(await events(freshClosed),{conversion:1,productConsumed:1,batchConsumed:1});
  assert.equal((await order(freshClosed)).pos_financial_review.state,'cloud_sale_confirmed');
  assert.equal(await sql('select count(*) from private.pos_ecom_cloud_authority_history_v1 where order_id='+q(freshClosed.id)),'1');
  record('cloud-generation-successor',{status:'PASS',actualConcurrentConnections:true,previousGenerationArchived:true,
    originalKHPreserved:true,lateCallbackDenied:true,sameClaimAndReservation:true,successorSaleAppliedOnce:true,
    receiptAndTerminalProofPreserved:true});

  const creditFull=await setup(fixture(18,'active-credit-full'),'fresh');
  const creditMixed=await setup(fixture(19,'active-credit-mixed'),'fresh');
  const creditCard=await setup(fixture(20,'active-credit-card'),'fresh');
  const verifyCreditSale=async (f,customerId,amountPaid,kind,initialMethod='cash')=>{
    const prepared=await prepare(f);
    assert.equal(prepared.success,true,JSON.stringify(prepared));
    const op=creditFinancial(f,prepared.generation,customerId,amountPaid,initialMethod);
    const bound=await acquire(f,op);
    assert.equal(bound.success,true,JSON.stringify(bound));
    assert.equal(bound.generation,prepared.generation);
    f.token=bound.claimToken;
    f.attempt=bound.attemptId;
    const before=await counts(f);
    const response=await json('select ('+executeActive(f,prepared.generation,op)+"->'payload')::text");
    assert.equal(response.success,true,JSON.stringify(response));
    assert.equal(response.sale.credit_effect_status,'applied');
    assert.equal(response.sale.inventory_effect_status,'applied');
    const terminal=await resolveCloud(f,prepared.generation,op);
    assert.equal(terminal.success,true,JSON.stringify(terminal));
    assert.equal(terminal.state,'cloud_sale_confirmed');
    const replay=await json('select ('+op.receipt+" #> '{payload,result}')::text");
    assert.deepEqual(replay,response,'receipt recovery must return the original credit sale');
    assert.equal((await resolveCloud(f,prepared.generation,op)).idempotent,true);
    const after=await counts(f);
    assert.equal(after.sales,before.sales+1);
    const paymentCount=amountPaid>0?1:0;
    const cashCount=amountPaid>0&&initialMethod==='cash'?1:0;
    assert.equal(after.payments,before.payments+paymentCount);
    assert.equal(after.cash,before.cash+cashCount);
    assert.equal(after.inventory,before.inventory+1);
    assert.equal(after.fin01,before.fin01+1);
    assert.equal(after.stock.stock,before.stock.stock-1);
    assert.equal(after.batch.stock,before.batch.stock-1);
    const durable=await json("select jsonb_build_object("+
      "'saleCount',(select count(*) from public.pos_sales where license_id="+q(tenant)+" and ecommerce_order_id="+q(f.id)+"),"+
      "'sale',(select jsonb_build_object('customerId',s.customer_id,'paymentStatus',s.payment_status,'paid',s.amount_paid,'balance',s.balance_due,"+
        "'inventory',s.inventory_effect_status,'credit',s.credit_effect_status,'chargeId',s.credit_ledger_charge_id,'paymentId',s.credit_ledger_payment_id) from public.pos_sales s where s.license_id="+q(tenant)+" and s.id="+q(f.draft)+"),"+
      "'chargeCount',(select count(*) from public.pos_customer_ledger where license_id="+q(tenant)+" and sale_id="+q(f.draft)+" and type='CHARGE' and deleted_at is null),"+
      "'paymentLedgerCount',(select count(*) from public.pos_customer_ledger where license_id="+q(tenant)+" and sale_id="+q(f.draft)+" and type='PAYMENT' and deleted_at is null),"+
      "'cashMovementCount',(select count(*) from public.pos_cash_movements where license_id="+q(tenant)+" and sale_id="+q(f.draft)+" and source='sale_credit_payment'),"+
      "'operationCount',(select count(*) from public.pos_financial_operations where license_id="+q(tenant)+" and idempotency_key="+q(op.key)+" and status='completed'))::text");
    assert.equal(durable.saleCount,1);
    assert.equal(durable.sale.customerId,customerId);
    assert.equal(durable.sale.paymentStatus,amountPaid>0?'partial':'credit_pending');
    assert.equal(durable.sale.paid,amountPaid);
    assert.equal(durable.sale.balance,10-amountPaid);
    assert.equal(durable.sale.inventory,'applied');
    assert.equal(durable.sale.credit,'applied');
    assert.equal(durable.chargeCount,1);
    assert.equal(durable.paymentLedgerCount,paymentCount);
    assert.equal(durable.cashMovementCount,cashCount);
    assert.equal(durable.operationCount,1);
    const restored=await order(f);
    assert.equal(restored.pos_financial_review.state,'cloud_sale_confirmed');
    assert.equal(restored.pos_financial_review.terminalResolution.operationType,'sale.credit');
    assert.ok(restored.pos_financial_review.terminalResolution.creditLedgerChargeId);
    if(amountPaid>0) assert.ok(restored.pos_financial_review.terminalResolution.creditLedgerPaymentId);
    else assert.equal(restored.pos_financial_review.terminalResolution.creditLedgerPaymentId,null);
    record('cloud-credit-'+kind,{status:'PASS',operationType:'sale.credit',customerBound:true,
      amountPaid,balanceDue:10-amountPaid,chargeAndOptionalPaymentAppliedOnce:true,
      inventoryAppliedOnce:true,receiptRecoveredWithoutDispatch:true,terminalProofBoundToOperationType:true,
      durable:durable.sale});
  };
  await verifyCreditSale(creditFull,'ecom-review-credit-full-customer',0,'full');
  await verifyCreditSale(creditMixed,'ecom-review-credit-mixed-customer',5,'mixed-cash');
  await verifyCreditSale(creditCard,'ecom-review-credit-card-customer',5,'mixed-card','card');

  const paidBefore=await counts(freshPaid),opPaid=activeOp(freshPaid);
  const genPaid=await acquire(freshPaid,opPaid);
  assert.equal(genPaid.success,true,JSON.stringify(genPaid));
  freshPaid.token=genPaid.claimToken;freshPaid.attempt=genPaid.attemptId;
  const [paidWinner,closeContender]=await race('active-dispatch-first',
    'select ('+executeActive(freshPaid,genPaid.generation,opPaid)+"->'payload')::text",
    'select '+closeExpr(freshPaid,genPaid.generation,opPaid)+'::text');
  const activeReceipt=paidWinner[0];
  assert.equal(activeReceipt.success,true,JSON.stringify(activeReceipt));
  assertRejected(closeContender[0]);
  assert.equal(closeContender[0].code,'ECOMMERCE_POS_CLOUD_RESULT_REVIEW_REQUIRED');
  const paidAfter=await counts(freshPaid);
  for(const field of ['sales','payments','cash','inventory','fin01']) assert.equal(paidAfter[field],paidBefore[field]+1,field);
  assert.equal(paidAfter.stock.stock,paidBefore.stock.stock-1);
  assert.equal(paidAfter.batch.stock,paidBefore.batch.stock-1);
  assert.equal(paidAfter.stock.committed,paidBefore.stock.committed);
  assert.equal(paidAfter.batch.committed,paidBefore.batch.committed);
  assert.deepEqual(paidAfter.reservations,paidBefore.reservations);
  assert.equal(paidAfter.folios.find(x=>x.sequence_name==='sale').current_value,paidBefore.folios.find(x=>x.sequence_name==='sale').current_value+1);
  const paidResolved=await resolveCloud(freshPaid,genPaid.generation,opPaid);
  assert.equal(paidResolved.success,true,JSON.stringify(paidResolved));
  assert.equal((await order(freshPaid)).pos_financial_review.state,'cloud_sale_confirmed');
  const paidTerminal=await counts(freshPaid);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) assert.deepEqual(paidTerminal[field],paidAfter[field],field);
  assert.equal(paidTerminal.stock.stock,paidAfter.stock.stock);
  assert.equal(paidTerminal.batch.stock,paidAfter.batch.stock);
  assert.equal(paidTerminal.stock.committed,paidBefore.stock.committed-1);
  assert.equal(paidTerminal.batch.committed,paidBefore.batch.committed-1);
  assert.ok(paidTerminal.reservations.every(x=>x.status==='consumed'));
  assert.deepEqual(await events(freshPaid),{conversion:1,productConsumed:1,batchConsumed:1});
  assert.deepEqual(await json('select ('+opPaid.receipt+" #> '{payload,result}')::text"),activeReceipt);
  assert.deepEqual(await json('select ('+executeActive(freshPaid,genPaid.generation,opPaid)+"->'payload')::text"),activeReceipt);
  assert.deepEqual(await json('select ('+opPaid.execute+"->'payload')::text"),activeReceipt);
  await sql(rejectedWriter(financial(freshPaid,true,2,activeKey(freshPaid,9)).execute));
  assert.deepEqual(await counts(freshPaid),paidTerminal);
  assert.equal(await sql('select count(*) from private.pos_ecom_cloud_dispatch_context_v1'),'0');
  record('SQL-07',{status:'PASS',scope:'enrolled fresh Cloud dispatch wins negative close then positive resolution',actualConcurrentConnections:true,before:paidBefore,after:paidAfter,terminal:paidTerminal,receiptPreserved:true});
  reviewRejected(await call('ecommerce_prepare_pos_cloud_authority_v1',A,q(freshPaid.id)));
  assert.equal(await sql('select count(*) from private.pos_ecom_cloud_authority_history_v1 where order_id='+q(freshPaid.id)),'0');
  record('SQL-08',{status:'PASS',scope:'receipt after active generation terminal positive resolution; confirmed sales cannot have successors',noNewEffects:true});
  record('cloud-active-first-dispatch',{status:'PASS',immutableKH:true,wrongGenerationDenied:true,rawRequestChangeDenied:true,legacyDenied:true,disabledByDefault:true,noContextLeak:true});
  const closePreparationExpr=(f,generation)=>rpc('ecommerce_close_pos_cloud_preparation_v1',A,q(f.id),q(generation));
  const readDetail=f=>json("select public.ecommerce_admin_get_order('lab-license-a','lab-device-a','lab-device-token-a',"+q(f.id)+",'lab-admin-session')::text");
  assert.equal((await readDetail(earlyClosed)).order.cloudPreparationRequired,true);
  assert.equal((await claim(earlyClosed)).code,'ECOMMERCE_POS_CLOUD_PREPARATION_REQUIRED');
  const earlyBefore=await counts(earlyClosed);
  const early=await prepare(earlyClosed);
  assert.equal(early.success,true,JSON.stringify(early));
  assert.equal(early.state,'cloud_preparing');
  const reread=await prepare(earlyClosed);
  assert.equal(reread.idempotent,true);
  for(const field of ['generation','attemptId','claimToken','actorKey','deviceRef']) assert.equal(reread[field],early[field],field);
  reviewRejected(await prepare(earlyClosed,B));
  const beforeForeign=await order(earlyClosed);
  assert.equal((await prepare(earlyClosed,foreign)).code,'ECOMMERCE_POS_CLOUD_AUTHORITY_DISABLED');
  // This disposable foreign license must reach the tenant-filtered order lookup,
  // not merely the enrollment or Cloud inventory feature gate.
  await sql("update public.licenses set features=(select features from public.licenses where id="+q(tenant)+") where id="+q(foreignTenant));
  await sql("insert into private.pos_ecom_cloud_authority_enrollment_v1(license_id) values ("+q(foreignTenant)+")");
  await verifyAuth(foreign,foreignTenant,uid(83),'admin:'+uid(84));
  assert.equal((await call('ecommerce_pos_financial_review_capabilities_v1',foreign)).cloudActiveProtocolEnrolled,true);
  assert.equal((await prepare(earlyClosed,foreign)).code,'ECOMMERCE_ORDER_NOT_FOUND');
  assert.deepEqual(await order(earlyClosed),beforeForeign);
  assert.deepEqual(await counts(earlyClosed),earlyBefore);
  const earlyState=await order(earlyClosed);
  assert.equal(earlyState.pos_financial_review.financialKey,null);
  assert.equal(earlyState.pos_financial_review.requestHash,null);
  assert.equal(earlyState.pos_financial_review.requestDigest,null);
  assert.equal(earlyState.pos_financial_review.state,'cloud_preparing');
  assert.equal(earlyState.pos_conversion_attempt_id,early.attemptId);
  const oldDetail=await readDetail(earlyClosed);
  assert.equal(oldDetail.order.posDraft.claimToken,undefined);
  assert.equal(oldDetail.order.posDraft.isClaimedByCurrentActor,false);
  const earlyOp=financial(earlyClosed,false,2,earlyClosed.key+':'+early.generation);
  await sql(rejectedWriter(earlyOp.execute));
  reviewRejected(await json('select '+executeActive(earlyClosed,early.generation,earlyOp)+'::text'));
  const [earlyCloseWinner,lateBinding]=await race('early-close-before-binding',
    'select '+closePreparationExpr(earlyClosed,early.generation)+'::text',
    'select '+acquireExpr(earlyClosed,earlyOp)+'::text');
  assert.equal(earlyCloseWinner[0].success,true,JSON.stringify(earlyCloseWinner[0]));
  reviewRejected(lateBinding[0]);
  assert.equal((await order(earlyClosed)).pos_financial_review.state,'cloud_closed_before_binding');
  assert.equal((await json('select '+closePreparationExpr(earlyClosed,early.generation)+'::text')).idempotent,true);
  await sql(rejectedWriter(earlyOp.execute));
  assert.deepEqual(await counts(earlyClosed),earlyBefore);
  const firstSuccessor=await prepare(earlyClosed);
  assert.equal(firstSuccessor.success,true,JSON.stringify(firstSuccessor));
  assert.notEqual(firstSuccessor.generation,early.generation);
  assert.notEqual(firstSuccessor.attemptId,early.attemptId);
  assert.equal(firstSuccessor.claimToken,early.claimToken);
  assert.equal(firstSuccessor.predecessorGeneration,early.generation);
  assert.equal(firstSuccessor.predecessorTerminalResolution.kind,'cloud_closed_before_binding');
  const firstSuccessorHistory=await json("select jsonb_build_object('generation',generation,'state',state,'attemptId',attempt_id,'financialKey',financial_key,'requestHash',request_hash,'requestDigest',request_digest)::text from private.pos_ecom_cloud_authority_history_v1 where order_id="+q(earlyClosed.id));
  assert.deepEqual(firstSuccessorHistory,{generation:early.generation,state:'cloud_closed_before_binding',attemptId:early.attemptId,financialKey:null,requestHash:null,requestDigest:null});
  const firstSuccessorAuthority=await call('ecommerce_get_pos_cloud_authority_v1',A,q(earlyClosed.id),q(firstSuccessor.generation),q(firstSuccessor.claimToken));
  assert.equal(firstSuccessorAuthority.previousGenerations.length,1);
  const closeSuccessor=await json('select '+closePreparationExpr(earlyClosed,firstSuccessor.generation)+'::text');
  assert.equal(closeSuccessor.success,true,JSON.stringify(closeSuccessor));
  assert.equal((await order(earlyClosed)).pos_financial_review.state,'cloud_closed_before_binding');
  await sql("update public.ecommerce_orders set fulfillment_hold_expires_at=now()-interval '1 second' where id="+q(earlyClosed.id));
  assert.equal(Number(await sql('select private.ecommerce_expire_abandoned_stock_reservations()')),1);
  const afterExpiry=await order(earlyClosed);
  assert.equal(afterExpiry.stock_reservation_status,'expired');
  const historyCountBeforeExpiryRetry=await sql('select count(*) from private.pos_ecom_cloud_authority_history_v1 where order_id='+q(earlyClosed.id));
  reviewRejected(await prepare(earlyClosed));
  assert.equal((await order(earlyClosed)).pos_financial_review_generation,firstSuccessor.generation);
  assert.equal(await sql('select count(*) from private.pos_ecom_cloud_authority_history_v1 where order_id='+q(earlyClosed.id)),historyCountBeforeExpiryRetry);
  await assert.rejects(sql('update private.pos_ecom_cloud_authority_history_v1 set state=state where order_id='+q(earlyClosed.id)),/POS_ECOM_CLOUD_AUTHORITY_HISTORY_IMMUTABLE/);
  record('cloud-preparation-close-and-successor',{status:'PASS',actualConcurrentConnections:true,noKHAtAcquisition:true,lostResponseReplay:true,legacyClaimDenied:true,earlyDispatchDenied:true,lateBindingDenied:true,successorGenerationCreated:true,previousGenerationArchived:true,claimIdentityRetained:true,expiredReservationDeniesNextSuccessor:true,historyImmutable:true,noFinancialEffects:true});

  const prepareBefore=await counts(earlyPaid);
  const prepared=await prepare(earlyPaid);
  assert.equal(prepared.success,true,JSON.stringify(prepared));
  earlyPaid.token=prepared.claimToken;earlyPaid.attempt=prepared.attemptId;
  const bindOp=financial(earlyPaid,false,2,earlyPaid.key+':'+prepared.generation);
  reviewRejected(await acquire(earlyPaid,activeOp(earlyPaid,4)));
  const bound=await acquire(earlyPaid,bindOp);
  assert.equal(bound.success,true,JSON.stringify(bound));
  assert.equal(bound.generation,prepared.generation);
  assert.equal(bound.attemptId,prepared.attemptId);
  assert.equal(bound.claimToken,prepared.claimToken);
  const boundAgain=await acquire(earlyPaid,bindOp);
  assert.equal(boundAgain.idempotent,true);
  assert.equal(boundAgain.generation,bound.generation);
  const boundState=await order(earlyPaid);
  assert.equal(boundState.pos_financial_review.state,'cloud_active');
  assert.equal(boundState.pos_financial_review.financialKey,bindOp.key);
  assert.equal(boundState.pos_financial_review.requestHash,await sql('select '+bindOp.digest));
  assert.deepEqual(await counts(earlyPaid),prepareBefore);
  const preparedReceipt=await json('select ('+executeActive(earlyPaid,prepared.generation,bindOp)+"->'payload')::text");
  assert.equal(preparedReceipt.success,true,JSON.stringify(preparedReceipt));
  const prepareAfter=await counts(earlyPaid);
  for(const field of ['sales','payments','cash','inventory','fin01']) assert.equal(prepareAfter[field],prepareBefore[field]+1,field);
  assert.equal(prepareAfter.stock.stock,prepareBefore.stock.stock-1);
  assert.equal(prepareAfter.batch.stock,prepareBefore.batch.stock-1);
  assert.equal(prepareAfter.stock.committed,prepareBefore.stock.committed);
  assert.equal((await resolveCloud(earlyPaid,prepared.generation,bindOp)).success,true);
  const prepareTerminal=await counts(earlyPaid);
  for(const field of ['sales','payments','cash','inventory','fin01','folios']) assert.deepEqual(prepareTerminal[field],prepareAfter[field],field);
  assert.equal(prepareTerminal.stock.stock,prepareAfter.stock.stock);
  assert.equal(prepareTerminal.batch.stock,prepareAfter.batch.stock);
  assert.equal(prepareTerminal.stock.committed,prepareBefore.stock.committed-1);
  assert.equal(prepareTerminal.batch.committed,prepareBefore.batch.committed-1);
  assert.ok(prepareTerminal.reservations.every(r=>r.status==='consumed'));
  assert.deepEqual(await events(earlyPaid),{conversion:1,productConsumed:1,batchConsumed:1});
  assert.deepEqual(await json('select ('+bindOp.receipt+" #> '{payload,result}')::text"),preparedReceipt);
  record('cloud-preparation-bind-dispatch',{status:'PASS',scope:'real SQL sequence only; frontend first-dispatch integration pending',generation:prepared.generation,immutableKH:true,bindingReplay:true,positiveResolution:true,receiptPreserved:true});
  // SQL-14: exercise a real FIN01 sale after the deployed FAR/CAD dependencies
  // and ecommerce candidate were applied in chronological order to this same
  // disposable PostgreSQL fixture. A separate ecommerce order stays protected.
  await sql("insert into public.business_profiles(license_id,business_name,business_type) values (" +
    q(tenant) + ",'Synthetic FAR review shop',array['abarrotes'::public.business_category]) " +
    'on conflict (license_id) do update set business_type=excluded.business_type');
  const farProduct = 'ecom-review-far-fefo-product';
  const nearBatch = 'ecom-review-far-near-expiry-lot';
  const laterBatch = 'ecom-review-far-later-expiry-lot';
  const farSaleId = 'ecom-review-far-fefo-sale';
  const farSaleKey = 'ecom-review-far-fefo-sale-key';
  await sql("insert into public.pos_products(id,license_id,name,name_key,price,cost,stock,committed_stock,track_stock,is_active,batch_management,expiration_mode,requires_prescription,prescription_type,metadata) values (" +
    [q(farProduct),q(tenant),q('Synthetic FAR FEFO product'),q('synthetic far fefo product'),'10','0','4','0','true','true',"'true'::jsonb",q('STRICT'),'false',q('otc'),"'{\"pharmacy\":{\"kind\":\"medicine\",\"status\":\"confirmed\",\"fraction\":\"VI\"}}'::jsonb"].join(',') + ')');
  await sql("insert into public.pos_product_batches(id,license_id,product_id,stock,committed_stock,cost,price,expiry_date,track_stock,is_active) values " +
    "(" + [q(nearBatch),q(tenant),q(farProduct),'2','0','6','10',"now()+interval '30 days'",'true','true'].join(',') + ")," +
    "(" + [q(laterBatch),q(tenant),q(farProduct),'2','0','9','10',"now()+interval '60 days'",'true','true'].join(',') + ')');
  // Seed synthetic legacy lot cost snapshots before switching this isolated
  // tenant to pharmacy mode; the candidate invalidates new stock-ins after
  // FAR authority is active.
  await sql("update public.business_profiles set business_type=array['farmacia'::public.business_category] where license_id=" + q(tenant));
  const farOrderBefore = await order(released);
  assert.equal(farOrderBefore.pos_financial_review?.state, 'review_protected');
  const farReservationBefore = await sql("select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]'::jsonb)::text " +
    'from public.ecommerce_order_inventory_reservations r where r.order_id=' + q(released.id));
  const farOrderEventsBefore = await json("select jsonb_build_object(" +
    "'events',(select count(*) from public.ecommerce_order_events where order_id=" + q(released.id) + '),' +
    "'reservationEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id=" + q(released.id) + '))::text');
  const fefoItems = [{ id: farSaleId + '-line', product_id: farProduct,
    product_name: 'Synthetic FAR FEFO product', quantity: 1, unit_price: 10, line_subtotal: 10, line_total: 10 }];
  const resolvedFefo = await json("select private.resolve_sale_inventory_allocations_direct_rest_inv5(" +
    q(tenant) + '::uuid,' + q(JSON.stringify(fefoItems)) + '::jsonb,' + q(farSaleId) + ')::text');
  assert.equal(resolvedFefo.success, true, JSON.stringify(resolvedFefo));
  assert.equal(resolvedFefo.allocations.length, 1);
  assert.equal(resolvedFefo.allocations[0].batch_id, nearBatch, 'FEFO selects the earliest unexpired lot');
  assert.equal(resolvedFefo.allocations[0].unit_cost, 6, 'FAR uses the selected lot cost authority');
  const farFixture = { ...fixture(9, 'far-fefo'), product: farProduct, batch: null,
    draft: farSaleId, attempt: farSaleId + '-attempt', key: farSaleKey };
  const farOperation = financial(farFixture, true, 2, farSaleKey);
  const farReceipt = async () => json('select (' + farOperation.execute + "->'payload')::text");
  const farFirst = await farReceipt();
  assert.equal(farFirst.success, true, JSON.stringify(farFirst));
  const farReplay = await farReceipt();
  assert.equal(farReplay.success, true, JSON.stringify(farReplay));
  const farPersisted = await json("select jsonb_build_object(" +
    "'sales',(select count(*) from public.pos_sales where license_id=" + q(tenant) + ' and id=' + q(farSaleId) + '),' +
    "'payments',(select count(*) from public.pos_sale_payments where license_id=" + q(tenant) + ' and sale_id=' + q(farSaleId) + '),' +
    "'cash',(select count(*) from public.pos_cash_movements where license_id=" + q(tenant) + ' and sale_id=' + q(farSaleId) + '),' +
    "'fin01',(select count(*) from public.pos_financial_operations where license_id=" + q(tenant) + ' and idempotency_key=' + q(farSaleKey) + '),' +
    "'folio',(select folio from public.pos_sales where license_id=" + q(tenant) + ' and id=' + q(farSaleId) + '),' +
    "'item',(select jsonb_build_object('unitCost',unit_cost,'batchId',batch_id,'effectStatus',inventory_effect_status,'costAuthority',metadata->'farCostLineAuthorityV1') from public.pos_sale_items where license_id=" + q(tenant) + ' and sale_id=' + q(farSaleId) + '),' +
    "'movement',(select jsonb_build_object('count',count(*),'batchId',min(batch_id),'quantity',sum(quantity),'unitCost',min(unit_cost),'totalCost',sum(total_cost),'costAuthority',(array_agg(metadata->'farCostAuthorityV1'))[1]) from public.pos_inventory_movements where license_id=" + q(tenant) + ' and sale_id=' + q(farSaleId) + " and movement_type='sale_out')," +
    "'product',(select jsonb_build_object('stock',stock,'committed',committed_stock) from public.pos_products where license_id=" + q(tenant) + ' and id=' + q(farProduct) + '),' +
    "'nearBatch',(select jsonb_build_object('stock',stock,'committed',committed_stock) from public.pos_product_batches where license_id=" + q(tenant) + ' and id=' + q(nearBatch) + '),' +
    "'laterBatch',(select jsonb_build_object('stock',stock,'committed',committed_stock) from public.pos_product_batches where license_id=" + q(tenant) + ' and id=' + q(laterBatch) + '))::text');
  assert.equal(farPersisted.sales, 1);
  assert.equal(farPersisted.payments, 1);
  assert.equal(farPersisted.cash, 1);
  assert.equal(farPersisted.fin01, 1);
  assert.ok(farPersisted.folio);
  assert.equal(farPersisted.item.batchId, nearBatch);
  assert.equal(farPersisted.item.unitCost, 6);
  assert.equal(farPersisted.item.costAuthority.inventoryCostTotal, 6);
  assert.equal(farPersisted.movement.count, 1);
  assert.equal(farPersisted.movement.batchId, nearBatch);
  assert.equal(farPersisted.movement.quantity, 1);
  assert.equal(farPersisted.movement.unitCost, 6);
  assert.equal(farPersisted.movement.totalCost, 6);
  assert.deepEqual(farPersisted.product, { stock: 3, committed: 0 });
  assert.deepEqual(farPersisted.nearBatch, { stock: 1, committed: 0 });
  assert.deepEqual(farPersisted.laterBatch, { stock: 2, committed: 0 });
  assert.deepEqual(await order(released), farOrderBefore, 'independent FIN01 sale leaves the protected ecommerce order untouched');
  assert.equal(await sql("select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]'::jsonb)::text " +
    'from public.ecommerce_order_inventory_reservations r where r.order_id=' + q(released.id)), farReservationBefore,
    'independent FEFO sale neither consumes nor recreates the protected order reservation');
  assert.deepEqual(await json("select jsonb_build_object(" +
    "'events',(select count(*) from public.ecommerce_order_events where order_id=" + q(released.id) + '),' +
    "'reservationEvents',(select count(*) from public.ecommerce_order_inventory_reservation_events where order_id=" + q(released.id) + '))::text'),
    farOrderEventsBefore, 'independent sale emits no lifecycle or reservation event for the protected order');
  record('SQL-14', { status: 'PASS', scope: 'same disposable PostgreSQL clone with FAR report, CAD calendar helpers, FAR cost authority, ecommerce fencing, FIN01, FEFO lots, expiry, stock and a protected reservation', migrations: ['20261119010000_far_001_pharmacy_financial_reports.sql', '20261207232757_20261207120000_cad_reliability_01.sql (exact calendar helper slice)', '20261208234500_far_cost_authority_01.sql', '20261209220000_pos_ecom_financial_review_fencing_v1.sql'], idempotentReplay: true, saleEffectsPersistedOnce: true, committedStockPreserved: true, protectedReviewAndReservationUnchanged: true, fefo: resolvedFefo.allocations[0], sale: farPersisted });
  // The additive v2 contract recovers a committed preparation after the
  // transport response is lost, and fences any successor against the exact
  // generation that the operator observed before opening Caja.
  const recoveryV2Order=await setup(fixture(34,'cloud-preparation-v2-recovery'),'fresh');
  const recoveryV2Before=await counts(recoveryV2Order);
  assert.equal((await readPreparationV2(recoveryV2Order)).decision,'initial');
  const committedButUnobserved=await prepareV2(recoveryV2Order,'initial');
  assert.equal(committedButUnobserved.success,true,JSON.stringify(committedButUnobserved));
  assert.equal((await order(recoveryV2Order)).pos_financial_review_generation,committedButUnobserved.generation);
  const recoveryV2AfterCommit=await counts(recoveryV2Order);
  const recoveryV2Identity=await readPreparationV2(recoveryV2Order);
  assert.equal(recoveryV2Identity.decision,'recover_same_attempt');
  for(const field of ['generation','attemptId','claimToken','actorKey','deviceRef','draftId','reservedSaleId','conversionKey']) {
    assert.equal(recoveryV2Identity[field],committedButUnobserved[field] ??
      (field==='reservedSaleId'?recoveryV2Order.draft:field==='conversionKey'?recoveryV2Order.key:undefined),field);
  }
  reviewRejected(await readPreparationV2(recoveryV2Order,B));
  await sql("begin;update public.license_admin_users set is_owner=false where id="+q(originalAdmin)+";"+
    "update public.license_admin_users set is_owner=true where id="+q(uid(91))+";commit;");
  let otherOperatorRecovery;
  try {
    await verifyAuth(otherActor,tenant,deviceA,'admin:'+uid(91));
    otherOperatorRecovery=await readPreparationV2(recoveryV2Order,otherActor);
    assert.equal(otherOperatorRecovery.success,false,JSON.stringify(otherOperatorRecovery));
    assert.equal(otherOperatorRecovery.code,'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',JSON.stringify(otherOperatorRecovery));
  } finally {
    await sql("begin;update public.license_admin_users set is_owner=false where id="+q(uid(91))+";"+
      "update public.license_admin_users set is_owner=true where id="+q(originalAdmin)+";commit;");
  }
  assert.equal((await readPreparationV2(recoveryV2Order,foreign)).code,'ECOMMERCE_ORDER_NOT_FOUND');
  const generalRecoverySnapshot=await json("select public.ecommerce_admin_get_order('lab-license-a','lab-device-a','lab-device-token-a',"+
    q(recoveryV2Order.id)+",'lab-admin-session')::text");
  assert.equal(generalRecoverySnapshot.order.posDraft.claimToken,undefined);
  assert.deepEqual(await counts(recoveryV2Order),recoveryV2AfterCommit);

  const recoveryV2Closed=await call('ecommerce_close_pos_cloud_preparation_v1',A,q(recoveryV2Order.id),q(committedButUnobserved.generation));
  assert.equal(recoveryV2Closed.success,true,JSON.stringify(recoveryV2Closed));
  const observedTerminal=await readPreparationV2(recoveryV2Order);
  assert.equal(observedTerminal.decision,'successor');
  assert.equal(observedTerminal.generation,committedButUnobserved.generation);
  assert.equal(observedTerminal.claimToken,undefined);
  const cashState=await json("select jsonb_build_object('version',server_version,'expectedCash',expected_cash_total)::text from public.pos_cash_sessions where id='lab-cash-a' and status='open'");
  const cashVersion=Number(cashState.version);
  assert.ok(cashVersion>0);
  const cashClose=await executeCashFinancial('cash.close','ecom-review-cash-close-v2',{
    cash_session_id:'lab-cash-a',closing_counted_amount:Number(cashState.expectedCash),next_shift_fund:0,expected_version:cashVersion
  },'lab-cash-a');
  assert.equal(cashClose.success,true,JSON.stringify(cashClose));
  assert.equal(Number(cashClose.cash_session.cash_difference),0);
  assert.equal(await sql("select status from public.pos_cash_sessions where id='lab-cash-a'"),'closed');
  const beforeClosedCajaMutation=await counts(recoveryV2Order);
  const closedCajaSuccessor=await prepareV2(recoveryV2Order,'successor',observedTerminal.generation);
  assert.equal(closedCajaSuccessor.success,false,JSON.stringify(closedCajaSuccessor));
  assert.equal(closedCajaSuccessor.code,'ECOMMERCE_POS_CASH_REQUIRED');
  assert.equal((await order(recoveryV2Order)).pos_financial_review_generation,observedTerminal.generation);
  assert.deepEqual(await counts(recoveryV2Order),beforeClosedCajaMutation);
  const cashOpen=await executeCashFinancial('cash.open','ecom-review-cash-open-v2',{
    opening_amount:0,opening_counted_amount:0,opening_origin:'manual'
  });
  assert.equal(cashOpen.success,true,JSON.stringify(cashOpen));
  assert.equal(await sql("select count(*) from public.pos_cash_sessions where status='open' and cash_station_id='lab-station-a'"),'1');
  const beforeOpenCajaMutation=await counts(recoveryV2Order);

  const [casFirst,casSecond]=await race('cloud-preparation-v2-successor-cas',
    'select '+prepareV2Expr(recoveryV2Order,'successor',observedTerminal.generation)+'::text',
    'select '+prepareV2Expr(recoveryV2Order,'successor',observedTerminal.generation)+'::text');
  const casOutcomes=[casFirst[0],casSecond[0]];
  const casWinners=casOutcomes.filter(result=>result.success===true);
  const casLosers=casOutcomes.filter(result=>result.success===false);
  assert.equal(casWinners.length,1,JSON.stringify(casOutcomes));
  assert.equal(casLosers.length,1,JSON.stringify(casOutcomes));
  assert.equal(casLosers[0].code,'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
  assert.notEqual(casWinners[0].generation,observedTerminal.generation);
  assert.equal((await order(recoveryV2Order)).pos_financial_review_generation,casWinners[0].generation);
  assert.equal(await sql('select count(*) from private.pos_ecom_cloud_authority_history_v1 where order_id='+q(recoveryV2Order.id)),'1');
  const sameAttemptAfterLostSuccessor=await readPreparationV2(recoveryV2Order);
  assert.equal(sameAttemptAfterLostSuccessor.decision,'recover_same_attempt');
  assert.equal(sameAttemptAfterLostSuccessor.generation,casWinners[0].generation);
  assert.equal(sameAttemptAfterLostSuccessor.attemptId,casWinners[0].attemptId);
  assert.equal(sameAttemptAfterLostSuccessor.claimToken,casWinners[0].claimToken);
  assert.equal(sameAttemptAfterLostSuccessor.predecessorGeneration,observedTerminal.generation);
  assert.deepEqual(await counts(recoveryV2Order),beforeOpenCajaMutation);
  const indeterminateBefore=await counts(oldAttempt);
  assert.equal((await readPreparationV2(oldAttempt)).decision,'blocked');
  reviewRejected(await prepareV2(oldAttempt,'initial'));
  assert.deepEqual(await counts(oldAttempt),indeterminateBefore);
  record('cloud-preparation-v2-recovery-and-successor-cas',{status:'PASS',
    serverCommittedThenResponseDiscarded:true,sameActorDeviceReadReturnedExactAttempt:true,
    otherOperatorDenied:true,otherDeviceDenied:true,otherBusinessDenied:true,
    generalInboxTokenHidden:true,closedCajaDenied:true,cajaClosedAndReopenedViaFinancialV2:true,
    openCajaSuccessorCreatedOnce:true,staleExpectedGenerationRejected:true,
    successorResponseCanBeRecovered:true,indeterminateOrderBlocked:true,
    reservationsAndFinancialEffectsUnchanged:true,actualConcurrentConnections:true});

  evidence.status = 'PASS';
} catch (error) {
  evidence.error = String(error.stack || error);
  evidence.stderr = error.stderr || null;
  throw error;
} finally {
  await write();
}
