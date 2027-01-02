import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseSqlStatements } from './ecom-free-local-720-overlay.mjs';
import { compileProbe, spec } from './s42a-overlay.mjs';

const literal = (value) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
export async function testGateway({ query, queryDatabase, auth, tenant, books, race }) {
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
  const costDrift = 'alter function private.apply_sale_inventory_effects(uuid,text,jsonb,uuid,uuid,text,text,text) reset search_path';
  await inspect('pending', 't');
  await inspect('pending','f',costDrift);
  await inspect('pending', 'f', 'create table private.s42_origin(attempt uuid primary key)');
  const historical = await books();
  await query(candidate);
  await inspect('pending', 'f');
  await query(`insert into supabase_migrations.schema_migrations(version,name,statements)
    select '${spec.candidateVersion}','pos_direct_gateway_s42a',
    array(select jsonb_array_elements_text(${literal(statements)}::jsonb))`);
  await inspect(digest, 't');
  await inspect(digest,'f',costDrift);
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
  const act = (identity, confirm) => ({ identity, confirm });
  const denied = async (...args) =>
    assert.deepEqual(await rpc(...args), { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
  const gate = (value) => `select private.s41_switch('${tenant}',${value})`;
  const capability = async (mode) => assert.equal((await rpc('capability')).mode, mode);

  // The PR338 snapshot used by the PostgreSQL acceptance harness omits the
  // ordinary catalogue RPCs. Recreate only their canonical SQL definitions
  // from the shipped migrations in this disposable clone, preserving the
  // deployed wrappers, security-definer boundary, and minimal grants.
  const migration = (prefix) =>
    readFileSync(
      'supabase/migrations/' +
        readdirSync('supabase/migrations').find((name) => name.startsWith(prefix)),
      'utf8'
    );
  const extractFunction = (source, name) => {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startMatch = new RegExp(
      `create(?:\\s+or\\s+replace)?\\s+function\\s+${escapedName}\\s*\\(`,
      'i'
    ).exec(source);
    assert.ok(startMatch, name);
    const start = startMatch.index;
    const body = source.slice(start);
    const delimiter = body.match(/\bas\s+(\$[a-z_]*\$)/i)?.[1];
    assert.ok(delimiter, name + ' function delimiter');
    const closing = body.indexOf(delimiter, body.indexOf(delimiter) + delimiter.length);
    assert.ok(closing > 0, name + ' function body');
    return body.slice(0, closing + delimiter.length) + ';';
  };
  const loadFunction = async (prefix, name, transform = (definition) => definition) =>
    query(transform(extractFunction(migration(prefix), name)));
  for (const name of [
    'private.normalize_pos_product_name_key',
    'private.normalize_pos_barcode_key',
    'private.normalize_pos_sku_key',
    'private.has_pos_permission',
    'private.assert_pos_products_write_permission',
    'private.pos_product_batch_to_jsonb',
    'private.recalculate_pos_product_projection'
  ])
    await loadFunction('20260624013300', name);
  await loadFunction('20261203195717', 'private.pos_product_to_jsonb');
  const catalogCore = extractFunction(
    migration('20260624013300'),
    'public.pos_upsert_product'
  ).replace(
    /create or replace function public\.pos_upsert_product\(/i,
    'create or replace function public.pos_upsert_product_legacy_r2d('
  );
  await query(catalogCore);
  // Installed rate-limit wrappers, captured via pg_get_functiondef for the isolated fixture.
  await query(`CREATE OR REPLACE FUNCTION public.pos_upsert_product_batch_legacy_r2d(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_batch jsonb DEFAULT '{}'::jsonb, p_expected_version integer DEFAULT NULL::integer, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
      DECLARE
        v_rate_limit jsonb;
      BEGIN
        v_rate_limit := public.enforce_pos_rpc_rate_limit_v2(
          p_license_key := $1,
          p_device_fingerprint := $2,
          p_staff_session_token := $4,
          p_rpc_name := 'pos_upsert_product_batch',
          p_scope := 'POS_WRITE',
          p_max_attempts := 120,
          p_window_seconds := 600,
          p_block_seconds := 300,
          p_code := 'RPC_RATE_LIMITED',
          p_metadata := '{}'::jsonb
        );

        IF COALESCE((v_rate_limit->>'allowed')::boolean, false) IS FALSE THEN
          RETURN public.build_pos_rpc_rate_limited_response(v_rate_limit)::jsonb;
        END IF;

        RETURN public.pos_upsert_product_batch_unlimited($1, $2, $3, $4, $5, $6, $7)::jsonb;
      END;
      $function$
;
CREATE OR REPLACE FUNCTION public.pos_delete_product_batch_legacy_r2d(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_batch_id text DEFAULT NULL::text, p_expected_version integer DEFAULT NULL::integer, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
      DECLARE
        v_rate_limit jsonb;
      BEGIN
        v_rate_limit := public.enforce_pos_rpc_rate_limit_v2(
          p_license_key := $1,
          p_device_fingerprint := $2,
          p_staff_session_token := $4,
          p_rpc_name := 'pos_delete_product_batch',
          p_scope := 'POS_WRITE',
          p_max_attempts := 120,
          p_window_seconds := 600,
          p_block_seconds := 300,
          p_code := 'RPC_RATE_LIMITED',
          p_metadata := '{}'::jsonb
        );

        IF COALESCE((v_rate_limit->>'allowed')::boolean, false) IS FALSE THEN
          RETURN public.build_pos_rpc_rate_limited_response(v_rate_limit)::jsonb;
        END IF;

        RETURN public.pos_delete_product_batch_unlimited($1, $2, $3, $4, $5, $6, $7)::jsonb;
      END;
      $function$
;`);
  await loadFunction('20260826010000', 'public.pos_delete_product_batch_unlimited');
  await query(`revoke all on function public.pos_delete_product_batch_unlimited(text,text,text,text,text,integer,text),
    public.pos_delete_product_batch_legacy_r2d(text,text,text,text,text,integer,text)
    from public,anon,authenticated,service_role`);
  for (const name of [
    'private.has_product_inventory_permission',
    'private.validate_product_inventory_actor',
    'private.assert_product_actor_authority',
    'private.assert_inventory_actor_authority'
  ])
    await loadFunction('20260826010000', name);
  await loadFunction('20260916072854', 'public.validate_pos_rpc_rate_limit_context');
  for (const name of [
    'private.pharmacy_stage2_business',
    'private.pharmacy_stage2_protected_product',
    'private.pharmacy_stage2_guard_product_upsert',
    'private.pharmacy_stage2_guard_batch_upsert',
    'private.pharmacy_stage2_validate_receipt'
  ])
    await loadFunction('20261111230000', name);
  await loadFunction('20261111230000', 'public.pos_upsert_product');
  await loadFunction('20261111230000', 'public.pos_upsert_product_batch');
  await loadFunction('20261111230000', 'public.pos_upsert_product_batch_unlimited');
  await loadFunction('20261118043658', 'public.pos_add_inventory_entry');
  await loadFunction('20261207232757', 'private.is_pos_batch_expired_for_sale');
  for (const name of [
    'private.far_001_requires_inventory_authority',
    'private.far_001_guard_pharmacy_classification_stock',
    'private.far_001_require_pharmacy_sale_inventory',
    'private.far_001_require_pharmacy_batch_increase',
    'private.far_001_guard_pharmacy_batch_identity'
  ])
    await loadFunction('20261118043658', name);
  const receiptMigration = migration('20261118043658');
  const receiptTriggers = Array.from(
    receiptMigration.matchAll(/create (?:constraint )?trigger trg_far_001_[\s\S]*?;/giu),
    ([definition]) => definition
  );
  assert.equal(receiptTriggers.length, 4, 'FAR-001 inventory trigger source drift');
  for (const definition of receiptTriggers) await query(definition);
  await query(migration('20261226164442'));
  await query(migration('20261226170721'));
  await query(migration('20261227120000'));
  await query(`
    revoke all on function private.has_product_inventory_permission(jsonb,text) from public,anon,authenticated,service_role;
    revoke all on function private.validate_product_inventory_actor(text,text,text,text) from public,anon,authenticated,service_role;
    revoke all on function private.assert_product_actor_authority(jsonb) from public,anon,authenticated,service_role;
    revoke all on function private.assert_inventory_actor_authority(jsonb) from public,anon,authenticated,service_role;
    revoke all on function private.pharmacy_stage2_business(uuid) from public,anon,authenticated,service_role;
    revoke all on function private.pharmacy_stage2_protected_product(uuid,text,jsonb) from public,anon,authenticated,service_role;
    revoke all on function private.pharmacy_stage2_guard_product_upsert(jsonb,jsonb,jsonb) from public,anon,authenticated,service_role;
    revoke all on function private.pharmacy_stage2_guard_batch_upsert(jsonb,jsonb) from public,anon,authenticated,service_role;
    revoke all on function private.pharmacy_stage2_validate_receipt(uuid,public.pos_products,public.pos_product_batches,jsonb,text,text,timestamptz,timestamptz) from public,anon,authenticated,service_role;
    revoke all on function private.pos_requires_commercial_variant(public.pos_products,boolean) from public,anon,authenticated,service_role;
    revoke all on function private.recalculate_pos_product_projection(uuid,text) from public,anon,authenticated,service_role;
    revoke all on function public.pos_upsert_product_legacy_r2d(text,text,text,text,jsonb,jsonb,integer,text) from public,anon,authenticated,service_role;
    revoke all on function public.pos_upsert_product(text,text,text,text,jsonb,jsonb,integer,text) from public,anon,authenticated,service_role;
    grant execute on function public.pos_upsert_product(text,text,text,text,jsonb,jsonb,integer,text) to anon,authenticated,service_role;
    revoke all on function public.pos_upsert_product_batch_legacy_r2d(text,text,text,text,jsonb,integer,text) from public,anon,authenticated,service_role;
    revoke all on function public.pos_upsert_product_batch(text,text,text,text,jsonb,integer,text) from public,anon,authenticated,service_role;
    grant execute on function public.pos_upsert_product_batch(text,text,text,text,jsonb,integer,text) to anon,authenticated,service_role;
    revoke all on function public.pos_add_inventory_entry(text,text,text,text,text,text,numeric,text,numeric,text,numeric,text,text,timestamptz,timestamptz,text,jsonb,text) from public,anon,authenticated,service_role;
    grant execute on function public.pos_add_inventory_entry(text,text,text,text,text,text,numeric,text,numeric,text,numeric,text,text,timestamptz,timestamptz,text,jsonb,text) to anon,authenticated,service_role;
  `);
  const pilotPath = process.env.S42A_PRODUCT_PAYLOAD_PATH;
  assert.ok(pilotPath, 'ordinary product form payload is required by the PostgreSQL vertical');
  const { products: productPayloads } = JSON.parse(readFileSync(pilotPath, 'utf8'));
  const [
    { product: pilotProduct, initialBatches },
    { product: secondPilotProduct, initialBatches: secondInitialBatches }
  ] = productPayloads;
  const writerAuth = "'lab-license-a'::text,'lab-device-a'::text,'lab-device-token-a'::text,'lab-admin-session'::text";
  assert.equal(pilotProduct.id, 's42a-ordinary-pilot-unit');
  assert.equal(secondPilotProduct.id, 's42a-ordinary-pilot-unit-2');
  assert.deepEqual(initialBatches, []);
  assert.deepEqual(secondInitialBatches, []);
  const created = JSON.parse(
    await query(`set role authenticated; select public.pos_upsert_product(
    ${writerAuth},${literal(pilotProduct)}::jsonb,${literal(initialBatches)}::jsonb,null::integer,'s42a-pilot-product-create'::text)`)
  );
  assert.equal(created.success, true, JSON.stringify(created));
  assert.deepEqual(created.batches, []);
  const secondCreated = JSON.parse(
    await query(`set role authenticated; select public.pos_upsert_product(
    ${writerAuth},${literal(secondPilotProduct)}::jsonb,${literal(secondInitialBatches)}::jsonb,null::integer,'s42a-pilot-product-2-create'::text)`)
  );
  assert.equal(secondCreated.success, true, JSON.stringify(secondCreated));
  assert.deepEqual(secondCreated.batches, []);
  const productId = pilotProduct.id;
  const secondProductId = secondPilotProduct.id;
  const productState = JSON.parse(
    await query(`select jsonb_build_object('stock',p.stock,'committed',p.committed_stock,
    'tracking',p.track_stock,'active',p.is_active,'expiration',p.expiration_mode,'batch_management',p.batch_management,
    'bulk_data',p.bulk_data,'conversion_factor',p.conversion_factor,'recipe',p.recipe,'modifiers',p.modifiers,
    'wholesale',p.wholesale_tiers,'requires_prescription',p.requires_prescription,'prescription_type',p.prescription_type,
    'metadata',p.metadata) from pos_products p where p.license_id='${tenant}' and p.id='${productId}'`)
  );
  assert.equal(productState.stock, 0);
  assert.equal(productState.tracking, true);
  assert.equal(productState.expiration, 'NONE');
  assert.deepEqual(productState.batch_management, { enabled: true, selectionStrategy: 'fifo' });
  assert.deepEqual(productState.bulk_data, { sale: { unit: 'pza' } });
  assert.deepEqual(productState.conversion_factor, { enabled: false, purchaseUnit: '', factor: '' });
  assert.deepEqual(productState.recipe, []);
  assert.deepEqual(productState.modifiers, []);
  assert.deepEqual(productState.wholesale, []);
  assert.equal(productState.requires_prescription, null);
  assert.equal(productState.prescription_type, null);
  assert.equal(productState.metadata.rubro_context, 'abarrotes');
  assert.equal(
    await query(`select count(*) from pos_product_batches where license_id='${tenant}' and product_id='${productId}'`),
    '0'
  );
  const occurredA = await query("select (clock_timestamp()-interval '2 hours')::text");
  const occurredB = await query("select (clock_timestamp()-interval '1 hour')::text");
  const receiveSql = (
    targetProductId,
    quantity,
    key,
    occurredAt = 'null',
    unitCost = 20,
    batchId = null
  ) => `set role authenticated;select public.pos_add_inventory_entry(
    ${writerAuth},'${targetProductId}'::text,${batchId === null ? 'null' : "'"+batchId+"'"}::text,${quantity}::numeric,'pza'::text,${quantity}::numeric,'pza'::text,${unitCost}::numeric,null::text,null::text,null::timestamptz,${occurredAt},
    'restock'::text,'{}'::jsonb,'${key}'::text)`;
  const receivedA = JSON.parse(
    await query(receiveSql(productId, 3, 's42a-pilot-receipt-a', literal(occurredA) + '::timestamptz'))
  );
  assert.equal(receivedA.success, true, JSON.stringify(receivedA));
  assert.equal(receivedA.batch.stock, 3);
  assert.equal(receivedA.batch.expiry_date, null);
  const receivedReplay = JSON.parse(
    await query(receiveSql(productId, 3, 's42a-pilot-receipt-a', literal(occurredA) + '::timestamptz'))
  );
  assert.equal(receivedReplay.inventory_movement.id, receivedA.inventory_movement.id);
  assert.equal(
    await query(`select stock::text from pos_products where license_id='${tenant}' and id='${productId}'`),
    '3'
  );
  const receivedB = JSON.parse(
    await query(receiveSql(productId, 2, 's42a-pilot-receipt-b', literal(occurredB) + '::timestamptz'))
  );
  assert.equal(receivedB.success, true, JSON.stringify(receivedB));
  const secondReceived = JSON.parse(
    await query(receiveSql(secondProductId, 3, 's42a-pilot-receipt-2-a', literal(occurredA) + '::timestamptz'))
  );
  assert.equal(secondReceived.success, true, JSON.stringify(secondReceived));
  const receiveState = JSON.parse(
    await query(`select jsonb_build_object('stock',p.stock,'batch_stock',
    (select sum(b.stock) from pos_product_batches b where b.license_id=p.license_id and b.product_id=p.id),
    'batches',(select jsonb_agg(jsonb_build_object('id',b.id,'stock',b.stock,'created_at',b.created_at,
      'expiry_date',b.expiry_date,'source',b.metadata->>'source') order by b.created_at,b.id)
      from pos_product_batches b where b.license_id=p.license_id and b.product_id=p.id),
    'manual_in',(select count(*) from pos_inventory_movements m where m.license_id=p.license_id
      and m.product_id=p.id and m.movement_type='manual_in' and m.source='inventory_entry'))
    from pos_products p where p.license_id='${tenant}' and p.id='${productId}'`)
  );
  assert.equal(receiveState.stock, 5);
  assert.equal(receiveState.batch_stock, 5);
  assert.equal(receiveState.manual_in, 2);
  assert.deepEqual(
    receiveState.batches.map((b) => b.id),
    [receivedA.batch.id, receivedB.batch.id]
  );
  assert.ok(receiveState.batches.every((b) => b.expiry_date === null && b.source === 'inventory_entry'));
  const prepare = (quantity = 1, targetProductId = productId, productName = pilotProduct.name) => ({
    nonce: randomUUID(),
    order_id: randomUUID(),
    request: {
      cash_session_id: 'loy-cash-a',
      sale: {
        subtotal: 100 * quantity,
        total: 100 * quantity,
        amount_paid: 100 * quantity,
        balance_due: 0,
        change_amount: 0,
        payment_method: 'cash',
        currency: 'MXN',
        metadata: { cloudInventoryEffects: true }
      },
      items: [
        {
          product_id: targetProductId,
          product_name: productName,
          quantity,
          unit_price: 100,
          line_subtotal: 100 * quantity,
          line_total: 100 * quantity
        }
      ],
      payments: [{ method: 'cash', amount: 100 * quantity, received_amount: 100 * quantity, change_amount: 0 }]
    }
  });
  const withD04Database = async (database, run) => {
    await queryDatabase('postgres', `drop database if exists ${database} with (force)`);
    await queryDatabase('postgres', `create database ${database} template s42a_fixture`);
    const d04Query = (statement) => queryDatabase(database, statement);
    try {
      return await run(d04Query);
    } finally {
      await queryDatabase('postgres', `drop database if exists ${database} with (force)`);
    }
  };
  const d04Rpc = (d04Query, action, body) =>
    d04Query(`set role authenticated;select public.pos_direct_v1(${auth},1,'${action}',${literal(body)}::jsonb)`)
      .then(JSON.parse);
  const d04Cancel = async (d04Query, saleId, key) => {
    const request = { sale_id: saleId, reason: `D04 synthetic cancellation ${saleId}` };
    const contract = { contract_version: 2, capabilities: [
      'historical_credit_preservation_v1','customer_projection_safe_apply_v1',
      'financial_operation_result_v1','loyalty_wallet_v1'
    ] };
    const requestJson = literal(request);
    const hash = await d04Query(`select private.financial_operation_hash('sale.cancel',
      private.canonical_financial_request_v1('sale.cancel',${requestJson}::jsonb),
      'admin:00000000-0000-0000-0000-0000000000aa',null,null)`);
    return JSON.parse(await d04Query(`set role authenticated;select public.pos_execute_financial_operation_v2(
      ${writerAuth},'${key}','${hash}','sale.cancel',${requestJson}::jsonb,${literal(contract)}::jsonb)->'payload'`));
  };
  const d04Counters = (d04Query) =>
    d04Query(`select jsonb_build_array(
      (select count(*) from pos_sales where license_id='${tenant}'),
      (select count(*) from pos_sale_payments where license_id='${tenant}'),
      (select count(*) from pos_cash_movements where license_id='${tenant}'),
      (select count(*) from pos_inventory_movements where license_id='${tenant}'),
      (select coalesce(sum(current_value),0) from pos_folio_sequences where license_id='${tenant}'))`)
      .then(JSON.parse);
  const d04Cash = (d04Query, targetProduct, request) =>
    d04Query(`select private.s42_cash(p.license_id,b.approved_products,${literal(request)}::jsonb)
      from pos_products p join private.s42_business b on b.license_id=p.license_id
      where p.license_id='${tenant}' and p.id='${targetProduct}'`);
  const d04UpsertBatch = async (d04Query, targetProduct, batchId, fields, key) => {
    const batch = JSON.parse(await d04Query(`select private.pos_product_batch_to_jsonb(b)
      from pos_product_batches b where b.license_id='${tenant}' and b.product_id='${targetProduct}' and b.id='${batchId}'`));
    // JSON null is not SQL NULL here; omitting the optional field preserves
    // the physical column and isolates stock or commitment changes.
    batch.attributes = undefined;
    Object.assign(batch, fields);
    const result = JSON.parse(await d04Query(`set role authenticated;select public.pos_upsert_product_batch(
      ${writerAuth},${literal(batch)}::jsonb,null::integer,'${key}')`));
    assert.equal(result.success, true, JSON.stringify(result));
    return result;
  };
  const loadArchiveRpc = async (d04Query) => {
    await d04Query(extractFunction(migration('20260826010000'), 'public.pos_delete_product_batch'));
    await d04Query(`revoke all on function public.pos_delete_product_batch_legacy_r2d(
      text,text,text,text,text,integer,text) from public,anon,authenticated,service_role;
      revoke all on function public.pos_delete_product_batch(text,text,text,text,text,integer,text) from public;
      grant execute on function public.pos_delete_product_batch(text,text,text,text,text,integer,text)
        to anon,authenticated,service_role`);
  };

  await capability('NOT_ENROLLED');
  await denied('prepare', prepare());
  await denied('capability', {}, auth.replace('license-a', 'license-b'));
  await denied('capability', {}, auth.replace('admin-session', 'expired'));
  await assert.rejects(query(call('capability', {}, auth, 1, 'service_role')), /permission denied/);
  for (const offline of [false,true]) await withD04Database('s42a_d04_cancel', async (d04Query) => {
    await d04Query(`select private.s41_switch('${tenant}',true);
      insert into private.s42_business(license_id,profile_id,profile_digest,review_id,valid_until,suspended,approved_products)
      select b.license_id,b.id,sha256(convert_to(jsonb_build_array(b.id,b.license_id,b.business_name,b.business_type,b.user_id)::text,'UTF8')),
        gen_random_uuid(),clock_timestamp()+interval '1 hour',false,(select jsonb_object_agg(p.id,private.s42_sku_digest(p))
          from public.pos_products p where p.license_id=b.license_id and p.id in ('${productId}','${secondProductId}'))
      from public.business_profiles b where b.license_id='${tenant}'`);
    assert.equal(await d04Cash(d04Query, productId, prepare().request), 't');
    assert.equal((await d04Rpc(d04Query, 'capability', {})).mode, 'ENABLED');
    const first = await d04Rpc(d04Query, 'prepare', prepare());
    assert.equal(first.prepared, true, JSON.stringify(first));
    const firstReceipt = await d04Rpc(d04Query, 'execute', act(first.identity, 'execute'));
    assert.equal(firstReceipt.outcome, 'EXECUTED', JSON.stringify(firstReceipt));
    const pending = await d04Rpc(d04Query, 'prepare', prepare());
    assert.equal(pending.prepared, true, JSON.stringify(pending));
    if (offline) await d04Query(`update private.s42_business set suspended=true;
      update license_devices set is_active=device_fingerprint='lab-device-b' where license_id='${tenant}';
      update license_devices set device_mode='shared',security_token='lab-device-token-b' where device_fingerprint='lab-device-b';
      insert into license_admin_sessions(id,license_id,admin_user_id,device_id,session_token_hash,expires_at,last_used_at)
      select gen_random_uuid(),s.license_id,s.admin_user_id,d.id,extensions.crypt('other-admin',extensions.gen_salt('bf')),
        now()+interval '1 day',now() from license_admin_sessions s join license_devices d on d.license_id=s.license_id
        where d.device_fingerprint='lab-device-b' and extensions.crypt('lab-admin-session',s.session_token_hash)=s.session_token_hash limit 1`);
    const operator = offline ? sql => d04Query(sql.replaceAll('device-a','device-b').replaceAll('token-a','token-b')
      .replaceAll('lab-admin-session','other-admin')) : d04Query;
    const beforeReturn = await d04Counters(d04Query);
    const cancelAfter = () => d04Cancel(operator, first.identity.alias, 's42a-d05-cancel');
    const cancelled = await cancelAfter();
    assert.equal(cancelled.success, true, JSON.stringify(cancelled));
    assert.deepEqual(await cancelAfter(), cancelled);
    assert.deepEqual(await d04Counters(d04Query), beforeReturn.map((value, index) => value + (index === 2 || index === 3 ? 1 : 0)));
    assert.equal(await d04Query(`select count(*) from pos_inventory_movements
      where license_id='${tenant}' and sale_id='${first.identity.alias}'
        and movement_type='return_in' and source='sale_cancellation'`), '1');
    if (offline) await d04Query("update license_devices set is_active=true where device_fingerprint='lab-device-a'");
    assert.equal((await d04Rpc(d04Query,'read',{identity:pending.identity})).prepared,true);
    assert.deepEqual(await d04Rpc(d04Query, 'read', { identity: first.identity }), firstReceipt);
    assert.equal(await d04Cash(d04Query, productId, prepare().request), 't');
  });
  for (const qty of [1,4]) await withD04Database('s42a_fifo_ordinary', async q => {
    await q(extractFunction(migration('20261108201400'),'private.resolve_sale_inventory_allocations'));
    await q(migration('20261201110000'));
    await q(`update public.plans set features=features || '{"cloud_reports_sync":true,"cloud_sales_reports_final":true}'::jsonb`);
    await q(`update business_profiles set business_type='{abarrotes}' where license_id='${tenant}'`);
    const sku = {...pilotProduct,id:'ordinary-fifo',name:'FIFO ordinario',name_key:'fifo ordinario'};
    assert.equal(JSON.parse(await q(`set role authenticated;select public.pos_upsert_product(
      ${writerAuth},${literal(sku)}::jsonb,'[]'::jsonb,null::integer,'fifo-create')`)).success,true);
    const receive = (qty,cost,key,time) => q(receiveSql(sku.id,qty,key,literal(time)+'::timestamptz',cost)).then(JSON.parse);
    const a = await receive(3,20,'fifo-a',occurredA);
    const b = await receive(3,35,'fifo-b',occurredB);
    assert.ok(a.success && b.success);
    const order = qty => prepare(qty,sku.id,sku.name);
    const req = order(1).request;
    req.sale.id='ordinary-control';
    req.items[0].id='ordinary-control-line';
    req.items[0].unit_cost=999;
    req.payments[0].id='ordinary-control-payment';
    const contract = {contract_version:2,capabilities:['historical_credit_preservation_v1',
      'customer_projection_safe_apply_v1','financial_operation_result_v1','loyalty_wallet_v1']};
    const hash = await q(`select private.financial_operation_hash('sale.cashier_inventory',
      private.canonical_financial_request_v1('sale.cashier_inventory',${literal(req)}::jsonb),
      'admin:00000000-0000-0000-0000-0000000000aa','loy-cash-a','lab-station-a')`);
    const control = await q(`begin;set role authenticated;select public.pos_execute_financial_operation_v2(
      ${writerAuth},'ordinary-control-key','${hash}','sale.cashier_inventory',${literal(req)}::jsonb,
      ${literal(contract)}::jsonb)->'payload'; rollback`).then(JSON.parse);
    // Non-enrolled FIN01 control is rolled back. Preserve the existing
    // behavior while demonstrating that the browser cannot set cost.
    assert.equal(control.success,true);
    assert.equal(control.items[0].unit_cost,0);
    assert.equal(await q(`select count(*) from pg_proc where
      (proname,md5(prosrc)) in (('resolve_sale_inventory_allocations','141746463e7492d1a14f9a9879a83cdc'),
      ('pos_get_sales_profit_report_unlimited','70a0b87d331285b86bf75d3a199cccf8'))`),'2');
    await q(`select private.s41_switch('${tenant}',true);
      insert into private.s42_business(license_id,profile_id,profile_digest,review_id,valid_until,suspended,approved_products)
      select b.license_id,b.id,sha256(convert_to(jsonb_build_array(b.id,b.license_id,b.business_name,b.business_type,b.user_id)::text,'UTF8')),
        gen_random_uuid(),clock_timestamp()+interval '1 hour',false,jsonb_build_object(p.id,private.s42_sku_digest(p))
      from business_profiles b join pos_products p using(license_id) where b.license_id='${tenant}' and p.id='${sku.id}'`);
    const tampered = order(qty);
    tampered.request.items[0].unit_cost=999;
    assert.equal((await d04Rpc(q,'prepare',tampered)).mode,'UNAVAILABLE');
    const {identity} = await d04Rpc(q,'prepare',order(qty));
    const sale = await d04Rpc(q,'execute',act(identity,'execute'));
    assert.equal(sale.outcome,'EXECUTED');
    const total = qty===1 ? 20 : 95;
    assert.equal(sale.receipt.items[0].unit_cost,total/qty);
    const report = await q(`set role authenticated;select public.pos_get_sales_profit_report(
      ${writerAuth},now()-interval '1 day',now()+interval '1 hour','mine',null,'${sku.id}')`).then(JSON.parse);
    const line = report.rows.find(r=>r.sale_id===identity.alias);
    assert.equal(line.cogs,total);
    assert.equal(line.unit_cost,total/qty);
    assert.equal(line.movement_cost,total);
    assert.equal(line.gross_profit,qty*100-total);
    assert.equal(line.cost_source,'inventory_movement');
    const movements = () => q(`select jsonb_agg(jsonb_build_array(m.movement_type,m.batch_id,m.quantity,
      m.unit_cost,m.total_cost,i.unit_cost) order by m.movement_type desc,m.batch_id)
      from pos_inventory_movements m join pos_sale_items i on i.license_id=m.license_id and i.id=m.sale_item_id
      where m.license_id='${tenant}' and m.sale_id='${identity.alias}'`).then(JSON.parse);
    const expected = [['sale_out',a.batch.id,Math.min(qty,3),20,20*Math.min(qty,3),total/qty]];
    if(qty===4) expected.push(['sale_out',b.batch.id,1,35,35,total/qty]);
    assert.deepEqual(await movements(),expected);
    assert.deepEqual(await d04Rpc(q,'read',{identity}),sale);
    const cancel = () => d04Cancel(q,identity.alias,'fifo-ordinary-cancel');
    const reversed = await cancel();
    assert.equal(reversed.success,true);
    const final = await d04Counters(q);
    assert.deepEqual(await cancel(),reversed);
    assert.deepEqual(await d04Rpc(q,'read',{identity}),sale);
    assert.deepEqual(await d04Rpc(q,'execute',act(identity,'execute')),sale);
    assert.deepEqual(await d04Counters(q),final);
    console.log('S42 ordinary FIFO reconciled', {qty,total});
    assert.deepEqual(await movements(),expected.concat(expected.map(([, ...rest])=>['return_in',...rest])));
  });
  await query(gate(true));
  await denied('capability');
  await denied('prepare', prepare());
  await query(`insert into private.s42_business(license_id,profile_id,profile_digest,review_id,valid_until,suspended,approved_products)
    select b.license_id,b.id,sha256(convert_to(jsonb_build_array(b.id,b.license_id,b.business_name,b.business_type,b.user_id)::text,'UTF8')),
      gen_random_uuid(),clock_timestamp()+interval '1 hour',false,(select jsonb_object_agg(p.id,private.s42_sku_digest(p))
        from public.pos_products p where p.license_id=b.license_id and p.id in ('${productId}','${secondProductId}'))
    from public.business_profiles b where b.license_id='${tenant}'`);
  for (const id of [productId, secondProductId])
    assert.equal(
      await query(
        `select private.s42_sku_digest(p)=b.approved_products->>p.id from pos_products p join private.s42_business b using(license_id) where p.id='${id}'`
      ),
      't'
    );
  await capability('ENABLED');
  assert.equal(
    await query(
      `select private.s42_sku_digest(p)=b.approved_products->>p.id from pos_products p join private.s42_business b using(license_id) where p.id='${productId}'`
    ),
    't'
  );
  const editCost = (q, batch, cost, key) =>
    d04UpsertBatch(q, productId, batch.id, { cost }, 's42a-d06-' + key);
  const costSnapshot = q => q(`select jsonb_build_array(p.cost,
    private.s42_sku_digest(p)=b.approved_products->>p.id,
    (select array_agg(cost order by created_at,id) from pos_product_batches where product_id=p.id),
    (select count(*) from pos_inventory_movements where product_id=p.id))
    from pos_products p join private.s42_business b using(license_id) where p.id='${productId}'`).then(JSON.parse);
  const restockA = (q, cost, key) =>
    q(receiveSql(productId,1,key,'null',cost,receivedA.batch.id)).then(JSON.parse);
  const unavailable = {mode:'UNAVAILABLE',outcome:'UNRESOLVED'};
  await withD04Database('s42a_d06', async q => {
    const {identity} = await d04Rpc(q,'prepare',prepare());
    const before = await d04Counters(q);
    const reject = async () => {
      assert.deepEqual(await d04Rpc(q,'prepare',prepare()),unavailable);
      assert.deepEqual(await d04Rpc(q,'execute',act(identity,'execute')),unavailable);
      assert.equal((await d04Rpc(q,'read',{identity})).prepared,true);
    };
    await editCost(q,receivedA.batch,10,'a');
    await reject();
    await editCost(q,receivedB.batch,35,'b');
    assert.deepEqual(await costSnapshot(q),[20,true,[10,35],2]);
    await reject();
    assert.deepEqual(await d04Counters(q),before);
    assert.equal((await restockA(q,'null','d06-fallback')).success,true);
    assert.equal(await q(`select unit_cost is null and total_cost is null from pos_inventory_movements where batch_id='${receivedA.batch.id}'
      and idempotency_key='d06-fallback'`),'t');
    // Even a refreshed product digest cannot authorize conflicting acquisitions.
    await q(`update private.s42_business b set approved_products=jsonb_build_object(p.id,private.s42_sku_digest(p))
      from pos_products p where p.license_id=b.license_id and p.id='${productId}'`);
    await reject();
    assert.equal((await d04Rpc(q,'close',act(identity,'close'))).outcome,'DEFINITIVELY_NOT_EXECUTED');
  });
  await withD04Database('s42a_d06_valid', async q => {
    assert.equal((await restockA(q,20,'d06-valid')).success,true);
    assert.deepEqual(await costSnapshot(q),[20,true,[20,20],3]);
    const {identity} = await d04Rpc(q,'prepare',prepare());
    const sold = await d04Rpc(q,'execute',act(identity,'execute'));
    assert.equal(sold.outcome,'EXECUTED');
    const costs = () => q(`select jsonb_agg(jsonb_build_array(m.movement_type,i.unit_cost,m.unit_cost,m.total_cost,m.quantity)
      order by m.movement_type) from pos_sale_items i join pos_inventory_movements m
      on m.license_id=i.license_id and m.sale_id=i.sale_id and m.sale_item_id=i.id
      where i.license_id='${tenant}' and i.sale_id='${identity.alias}'`).then(JSON.parse);
    assert.deepEqual(await costs(),[['sale_out',20,20,20,1]]);
    assert.deepEqual(await d04Rpc(q,'execute',act(identity,'execute')),sold);
    await editCost(q,receivedA.batch,10,'post-sale');
    const cancel = () => d04Cancel(q,identity.alias,'d06-cancel');
    const result = await cancel();
    assert.equal(result.success,true);
    assert.deepEqual(await cancel(),result);
    assert.deepEqual(await costs(),[['return_in',20,20,20,1],['sale_out',20,20,20,1]]);
    assert.deepEqual(await d04Rpc(q,'read',{identity}),sold);
    assert.deepEqual(await d04Rpc(q,'prepare',prepare()),unavailable);
  });
  await withD04Database('s42a_d06_mixed', async q => {
    assert.equal((await restockA(q,30,'d06-mixed')).success,true);
    assert.equal(await q(`select private.s42_batch_stock_evidence('${tenant}','${productId}',
      '${receivedA.batch.id}',4,30)`),'f');
  });
  // A conventional receipt can copy an edited batch cost when input is absent.
  await withD04Database('s42a_d06_ordinary', async q => {
    await q(`update business_profiles set business_type='{abarrotes}' where license_id='${tenant}'`);
    await editCost(q,receivedA.batch,10,'ordinary');
    assert.equal((await restockA(q,'null','d06-ordinary')).success,true);
    assert.equal(await q(`select unit_cost=10 and total_cost=10 from pos_inventory_movements
      where batch_id='${receivedA.batch.id}' and idempotency_key='d06-ordinary'`),'t');
    assert.equal(await q(`select private.s42_batch_stock_evidence('${tenant}','${productId}',
      '${receivedA.batch.id}',4,10)`),'f');
  });
  const d04PrePrepareRequest = prepare();
  await withD04Database('s42a_d04_pre', async (d04Query) => {
    const before = await d04Counters(d04Query);
    const updated = await d04UpsertBatch(d04Query, productId, receivedA.batch.id,
      { stock: receivedA.batch.stock + 1 }, 's42a-d04-pre-upsert');
    assert.equal(updated.product.stock, 6);
    assert.equal(await d04Cash(d04Query, productId, d04PrePrepareRequest.request), 'f');
    const blocked = await d04Rpc(d04Query, 'prepare', d04PrePrepareRequest);
    assert.deepEqual(blocked, { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
    assert.equal(await d04Query(`select count(*) from private.s41_attempt where order_id='${d04PrePrepareRequest.order_id}'`), '0');
    assert.deepEqual(await d04Counters(d04Query), before);
  });

  // A mutation after durable PREPARE vetoes dispatch, while READ and CLOSE
  // remain available so an operator can resolve the old identity safely.
  await withD04Database('s42a_d04_execute', async (d04Query) => {
    const financialBefore = await d04Counters(d04Query);
    const prepared = await d04Rpc(d04Query, 'prepare', prepare());
    assert.equal(prepared.prepared, true, JSON.stringify(prepared));
    await d04UpsertBatch(d04Query, productId, receivedA.batch.id,
      { stock: receivedA.batch.stock + 1 }, 's42a-d04-exec-upsert');
    const identity = prepared.identity;
    assert.equal(await d04Cash(d04Query, productId, prepare().request), 'f');
    assert.deepEqual(await d04Rpc(d04Query, 'execute', act(identity, 'execute')),
      { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
    const read = await d04Rpc(d04Query, 'read', { identity });
    assert.equal(read.prepared, true, JSON.stringify(read));
    assert.equal(read.outcome, 'UNRESOLVED');
    const closed = await d04Rpc(d04Query, 'close', act(identity, 'close'));
    assert.equal(closed.outcome, 'DEFINITIVELY_NOT_EXECUTED', JSON.stringify(closed));
    assert.deepEqual(await d04Rpc(d04Query, 'close', act(identity, 'close')), closed);
    assert.equal(await d04Query(`select decision from private.s41_attempt where id='${identity.attempt}'`),
      'DEFINITIVELY_NOT_EXECUTED');
    assert.deepEqual(await d04Counters(d04Query), financialBefore);
  });

  // A full cash sale spanning two FIFO lots writes one sale item and two
  // linked movement records; exact replay and cancellation do not duplicate
  // the financial or stock effects.
  await withD04Database('s42a_d04_fifo', async (d04Query) => {
    const secondLot = JSON.parse(await d04Query(receiveSql(secondProductId, 2,
      's42a-d04-fifo-receipt-b', 'null', 20)));
    assert.equal(secondLot.success, true, JSON.stringify(secondLot));
    const request = prepare(4, secondProductId, secondPilotProduct.name);
    assert.equal(await d04Cash(d04Query, secondProductId, request.request), 't');
    const prepared = await d04Rpc(d04Query, 'prepare', request);
    assert.equal(prepared.prepared, true, JSON.stringify(prepared));
    const beforeSale = await d04Counters(d04Query);
    const executed = await d04Rpc(d04Query, 'execute', act(prepared.identity, 'execute'));
    assert.equal(executed.outcome, 'EXECUTED', JSON.stringify(executed));
    assert.deepEqual(await d04Rpc(d04Query, 'execute', act(prepared.identity, 'execute')), executed);
    assert.deepEqual(await d04Rpc(d04Query, 'read', { identity: prepared.identity }), executed);
    const afterSale = await d04Counters(d04Query);
    assert.deepEqual(afterSale.map((value, index) => value - beforeSale[index]), [1, 1, 1, 2, 1]);
    const allocations = JSON.parse(await d04Query(`select jsonb_agg(jsonb_build_object(
      'batch_id',m.batch_id,'quantity',m.quantity) order by b.created_at,b.id)
      from pos_inventory_movements m join pos_product_batches b
        on b.license_id=m.license_id and b.id=m.batch_id
      where m.license_id='${tenant}' and m.sale_id='${prepared.identity.alias}'
        and m.movement_type='sale_out' and m.source='sale'`));
    assert.deepEqual(allocations, [
      { batch_id: secondReceived.batch.id, quantity: 3 },
      { batch_id: secondLot.batch.id, quantity: 1 }
    ]);
    assert.equal(await d04Query(`select count(*)=2 and sum(m.total_cost)=80
      and bool_and((m.unit_cost=20 and m.total_cost=m.quantity*20 and i.unit_cost=20) is true)
      from pos_inventory_movements m join pos_sale_items i on i.license_id=m.license_id and i.id=m.sale_item_id
      where m.license_id='${tenant}' and m.sale_id='${prepared.identity.alias}' and m.movement_type='sale_out'`),'t');
    const originalReceipt = JSON.parse(await d04Query(`select response_payload from pos_financial_operations
      where license_id='${tenant}' and idempotency_key='${prepared.identity.k}' and status='completed'`));
    assert.deepEqual(executed.receipt, originalReceipt);
    assert.equal(await d04Cash(d04Query, secondProductId, request.request), 't');
    const cancelled = await d04Cancel(d04Query, prepared.identity.alias, 's42a-d04-fifo-cancel');
    assert.equal(cancelled.success, true, JSON.stringify(cancelled));
    const afterCancel = await d04Counters(d04Query);
    assert.deepEqual(afterCancel, afterSale.map((value, index) => value + (index === 2 ? 1 : index === 3 ? 2 : 0)));
    assert.equal(await d04Query(`select (b.approved_products->>p.id)=private.s42_sku_digest(p)
      from pos_products p join private.s42_business b on b.license_id=p.license_id
      where p.license_id='${tenant}' and p.id='${secondProductId}'`), 't');
    assert.equal(await d04Cash(d04Query, secondProductId, request.request), 't');
    assert.deepEqual(await d04Cancel(d04Query, prepared.identity.alias, 's42a-d04-fifo-cancel'), cancelled);
    assert.deepEqual(await d04Counters(d04Query), afterCancel);
    assert.equal(await d04Cash(d04Query, secondProductId, request.request), 't');
    // Missing reversal evidence must not disappear from bool_and as SQL NULL.
    await d04Query(`create table private.d05_copy as table public.pos_inventory_movements;
      do $$ begin execute replace(pg_get_functiondef('private.s42_batch_stock_evidence(uuid,text,text,numeric,numeric)'::regprocedure),
        'public.pos_inventory_movements','private.d05_copy'); end $$;
      alter table private.d05_copy alter column unit_cost type numeric, alter column total_cost type numeric`);
    for (const invalid of ['unit_cost=null','total_cost=null','total_cost=1',
      "unit_cost='NaN',total_cost='NaN'","total_cost='Infinity'","unit_cost='-Infinity'"]) {
      assert.equal(await d04Query(`begin;update private.d05_copy set ${invalid}
        where batch_id='${secondLot.batch.id}' and movement_type='manual_in';
        select private.s42_batch_stock_evidence('${tenant}','${secondProductId}','${secondLot.batch.id}',2,20);
        rollback`),'f',invalid);
    }
    await d04Query(`update private.d05_copy set metadata=metadata-'reversal'
      where license_id='${tenant}' and sale_id='${prepared.identity.alias}' and movement_type='return_in'`);
    assert.equal(await d04Cash(d04Query, secondProductId, request.request), 'f');
  });

  // Hold the real writer after its batch update. A separate row-lock witness
  // proves the writer owns the lot while EXECUTE must return without queuing.
  for (const cancel of [false,true]) await withD04Database('s42a_d05_overlap', async (q) => {
    await loadArchiveRpc(q);
    assert.equal(await q(`select count(*) from pg_proc where pronamespace='public'::regnamespace
      and (oid::regprocedure::text,md5(prosrc)) in (
        ('pos_delete_product_batch(text,text,text,text,text,integer,text)','28c2000ecd49b55f018aa068f1661c41'),
        ('pos_upsert_product_batch_legacy_r2d(text,text,text,text,jsonb,integer,text)','2688fc43c148ee41f3a5195f3dbd279b'),
        ('pos_delete_product_batch_legacy_r2d(text,text,text,text,text,integer,text)','004398355038528e340535c226e4c15a'),
        ('pos_delete_product_batch_unlimited(text,text,text,text,text,integer,text)','c5d63ab31801e2151927649ec7067ee2'),
        ('pos_upsert_product_batch(text,text,text,text,jsonb,integer,text)','689498e2fbe90493fa37faf7fa4f0b93'),
        ('pos_upsert_product_batch_unlimited(text,text,text,text,jsonb,integer,text)','62b0e25674517ab8f0d1e48ae6d3b506')
      )`),'6');
    let sale;
    if (cancel) {
      sale = (await d04Rpc(q,'prepare',prepare())).identity;
      assert.equal((await d04Rpc(q,'execute',act(sale,'execute'))).outcome,'EXECUTED');
    }
    const {identity} = await d04Rpc(q,'prepare',prepare());
    const before = await d04Counters(q);
    const deadlocks = () => q('select deadlocks from pg_stat_database where datname=current_database()');
    const initial = await deadlocks();
    await q(`create function private.pause_writer() returns trigger language plpgsql as $$
      begin perform pg_sleep(4); return new; end $$;
      create trigger pause_writer after update on pos_product_batches for each row execute function private.pause_writer()`);
    const writer = sql => q("set application_name='d05_writer';set statement_timeout='12s';"+sql);
    const mutation = (cancel ? d04Cancel(writer,sale.alias,'d05-overlap-cancel')
      : writer(`set role authenticated;select public.pos_delete_product_batch(
        ${writerAuth},'${receivedA.batch.id}',null,'d05-overlap-archive')`).then(JSON.parse)).catch(error=>({error}));
    const paused = () => q(`select exists(select from pg_stat_activity where datname=current_database()
      and application_name='d05_writer' and wait_event='PgSleep' and cardinality(pg_blocking_pids(pid))=0)`);
    for(let i=0;i<40 && await paused()!=='t';i++) await delay(50);
    assert.equal(await paused(),'t');
    const witness = q(`set application_name='d05_witness';select id from pos_product_batches
      where license_id='${tenant}' and product_id='${productId}' for update`);
    let blocked;
    for(let i=0;i<20;i++) {
      blocked = await q(`select exists(select from pg_stat_activity w join pg_stat_activity b
        on b.pid=any(pg_blocking_pids(w.pid)) where w.datname=current_database()
        and w.application_name='d05_witness' and b.application_name='d05_writer')`);
      if(blocked==='t') break;
      await delay(40);
    }
    assert.equal(blocked,'t');
    const execute = () => d04Rpc(q,'execute',act(identity,'execute'));
    const dispatch = d04Rpc(sql => q("set application_name='d05_execute';"+sql),
      'execute',act(identity,'execute'));
    assert.deepEqual(await dispatch,{mode:'UNAVAILABLE',outcome:'UNRESOLVED'});
    assert.equal(await paused(),'t');
    const [result] = await Promise.all([mutation,witness]);
    assert.equal(result.success,true,JSON.stringify(result));
    assert.equal(await deadlocks(),initial);
    if (!cancel) assert.deepEqual(await execute(),{mode:'UNAVAILABLE',outcome:'UNRESOLVED'});
    assert.equal((await d04Rpc(q,'read',{identity})).prepared,true);
    assert.equal((await d04Rpc(q,'close',act(identity,'close'))).outcome,'DEFINITIVELY_NOT_EXECUTED');
    assert.deepEqual(await d04Counters(q),before.map((v,i)=>v+Number(cancel && (i===2||i===3))));
  });

  // A weighted-cost change participates in the approved SKU digest. It blocks
  // a new or old EXECUTE, but does not prevent reading or negatively closing
  // a prepared identity; operators must review the new digest explicitly.
  await withD04Database('s42a_d04_cost', async (d04Query) => {
    const request = prepare();
    const prepared = await d04Rpc(d04Query, 'prepare', request);
    assert.equal(prepared.prepared, true, JSON.stringify(prepared));
    const before = JSON.parse(await d04Query(`select jsonb_build_object('cost',p.cost,
      'digest',private.s42_sku_digest(p),'approved',b.approved_products->>p.id)
      from pos_products p join private.s42_business b on b.license_id=p.license_id
      where p.license_id='${tenant}' and p.id='${productId}'`));
    const costReceipt = JSON.parse(await d04Query(receiveSql(productId, 1,
      's42a-d04-cost-change', 'null', 40)));
    assert.equal(costReceipt.success, true, JSON.stringify(costReceipt));
    const after = JSON.parse(await d04Query(`select jsonb_build_object('cost',p.cost,
      'digest',private.s42_sku_digest(p),'approved',b.approved_products->>p.id)
      from pos_products p join private.s42_business b on b.license_id=p.license_id
      where p.license_id='${tenant}' and p.id='${productId}'`));
    assert.notEqual(after.cost, before.cost);
    assert.notEqual(after.digest, before.digest);
    assert.notEqual(after.digest, after.approved);
    assert.equal((await d04Rpc(d04Query, 'capability', {})).mode, 'ENABLED');
    assert.deepEqual(await d04Rpc(d04Query, 'execute', act(prepared.identity, 'execute')),
      { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
    const read = await d04Rpc(d04Query, 'read', { identity: prepared.identity });
    assert.equal(read.prepared, true);
    const closed = await d04Rpc(d04Query, 'close', act(prepared.identity, 'close'));
    assert.equal(closed.outcome, 'DEFINITIVELY_NOT_EXECUTED');
    assert.deepEqual(await d04Rpc(d04Query, 'prepare', prepare()),
      { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
    // Independent lots can carry different costs after explicit product review.
    await d04Query(`update private.s42_business b set review_id=gen_random_uuid(),
      approved_products=jsonb_build_object(p.id,private.s42_sku_digest(p))
      from pos_products p where p.license_id=b.license_id and p.id='${productId}'`);
    const fresh = await d04Rpc(d04Query,'prepare',prepare(6));
    const sale = await d04Rpc(d04Query,'execute',act(fresh.identity,'execute'));
    assert.equal(sale.outcome,'EXECUTED');
    assert.equal(await d04Query(`select count(*)=3 and sum(m.quantity)=6 and sum(m.total_cost)=140
      and bool_and((i.unit_cost=round(140::numeric/6,4)) is true)
      from pos_inventory_movements m join pos_sale_items i on i.license_id=m.license_id and i.id=m.sale_item_id
      where m.license_id='${tenant}' and m.sale_id='${fresh.identity.alias}' and m.movement_type='sale_out'`),'t');
    assert.deepEqual(await d04Rpc(d04Query,'read',{identity:fresh.identity}),sale);
  });

  // Downward stock edits and reservations are also outside the pilot contract.
  for (const [database, fields] of [
    ['s42a_d04_down', { stock: receivedA.batch.stock - 1 }],
    ['s42a_d04_committed', { committed_stock: 1 }]
  ]) {
    const request = prepare();
    await withD04Database(database, async (d04Query) => {
      await d04UpsertBatch(d04Query, productId, receivedA.batch.id, fields, `${database}-upsert`);
      assert.equal(await d04Cash(d04Query, productId, request.request), 'f');
      assert.deepEqual(await d04Rpc(d04Query, 'prepare', request),
        { mode: 'UNAVAILABLE', outcome: 'UNRESOLVED' });
      assert.equal(await d04Query(`select count(*) from private.s41_attempt where order_id='${request.order_id}'`), '0');
    });
  }
  console.log('D04 GREEN: movement-backed stock, FIFO replay/returns, D05 archive/cancel overlap and cost re-review verified');
  const pilotPrepare = () => prepare();
  const pilotBalance = async () =>
    JSON.parse(
      await query(`select jsonb_build_array(
    (select coalesce(sum(current_value),0) from pos_folio_sequences where license_id='${tenant}'),
    (select count(*) from pos_sales),(select count(*) from pos_sale_payments),(select count(*) from pos_cash_movements),
    (select count(*) from pos_inventory_movements),(select stock from pos_products where id='${productId}'),
    (select jsonb_agg(jsonb_build_array(id,stock) order by created_at,id) from pos_product_batches
      where license_id='${tenant}' and product_id='${productId}'))`)
    );
  const negativeBefore = await pilotBalance();
  const negativePrepared = await rpc('prepare', pilotPrepare());
  assert.equal(negativePrepared.prepared, true, JSON.stringify(negativePrepared));
  const negative = await rpc('close', act(negativePrepared.identity, 'close'));
  assert.equal(negative.outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.equal((await rpc('execute', act(negativePrepared.identity, 'execute'))).outcome, 'DEFINITIVELY_NOT_EXECUTED');
  assert.deepEqual(await pilotBalance(), negativeBefore);
  const { exerciseOverlap, overlap, replenishDuringCheckoutAndCapability } = await import('./s42a-overlap.mjs');
  const concurrentAttempt = await rpc('prepare', pilotPrepare());
  assert.equal(concurrentAttempt.prepared, true, JSON.stringify(concurrentAttempt));
  const beforePilotSale = await pilotBalance();
  const racing = await replenishDuringCheckoutAndCapability({
    query,
    productId,
    receipt: receiveSql(productId, 4, 's42a-pilot-receipt-c'),
    checkout: call('execute', act(concurrentAttempt.identity, 'execute')),
    capability: call('capability')
  });
  assert.equal(racing.received.success, true, JSON.stringify(racing.received));
  assert.equal(racing.checkoutResult.outcome, 'EXECUTED', JSON.stringify(racing.checkoutResult));
  assert.equal(racing.capabilityTimedOut, true);
  await capability('ENABLED');
  const paid = racing.checkoutResult;
  assert.equal(paid.receipt.sale.id, concurrentAttempt.identity.alias);
  const originalReceipt = JSON.parse(
    await query(`select response_payload from pos_financial_operations
    where idempotency_key='${concurrentAttempt.identity.k}' and status='completed'`)
  );
  assert.deepEqual(paid.receipt, originalReceipt);
  assert.deepEqual(await rpc('execute', act(concurrentAttempt.identity, 'execute')), paid);
  assert.deepEqual(await rpc('read', { identity: concurrentAttempt.identity }), paid);
  const discoveredPilot = await rpc('discover');
  assert.ok(discoveredPilot.attempts.some((x) => x.attempt === concurrentAttempt.identity.attempt));
  const afterPilotSale = await pilotBalance();
  assert.equal(afterPilotSale[0], beforePilotSale[0] + 1);
  assert.equal(afterPilotSale[1], negativeBefore[1] + 1);
  assert.equal(afterPilotSale[2], negativeBefore[2] + 1);
  assert.equal(afterPilotSale[3], negativeBefore[3] + 1);
  assert.equal(afterPilotSale[4], negativeBefore[4] + 2);
  assert.equal(afterPilotSale[5], 8);
  assert.equal(afterPilotSale[6].reduce((sum, [, stock]) => sum + stock, 0), afterPilotSale[5]);
  const inventorySale = JSON.parse(
    await query(`select jsonb_build_object('batch',m.batch_id,'quantity',m.quantity,
    'movement_type',m.movement_type,'previous',m.previous_batch_stock,'next',m.new_batch_stock)
    from pos_inventory_movements m where m.license_id='${tenant}' and m.sale_id='${concurrentAttempt.identity.alias}'`)
  );
  assert.deepEqual(inventorySale, {
    batch: receivedA.batch.id,
    quantity: 1,
    movement_type: 'sale_out',
    previous: 3,
    next: 2
  });
  const paidRow = JSON.parse(
    await query(`select jsonb_build_object('sale_id',s.id,'folio',s.cloud_folio,
    'total',s.total,'payments',(select count(*) from pos_sale_payments p where p.sale_id=s.id and p.amount=100 and p.method='cash'),
    'cash',(select count(*) from pos_cash_movements c where c.sale_id=s.id and c.type='venta' and c.amount=100))
    from pos_sales s where s.id='${concurrentAttempt.identity.alias}'`)
  );
  assert.deepEqual(paidRow, {
    sale_id: concurrentAttempt.identity.alias,
    folio: paid.receipt.sale.cloud_folio,
    total: 100,
    payments: 1,
    cash: 1
  });
  assert.deepEqual(await pilotBalance(), afterPilotSale);
  // Distinguish FIN01 batch semantics from the stricter, dark pilot allowlist.
  for (const [config, uses] of [
    [{ enabled: true, selectionStrategy: 'fifo' }, true],
    [{ enabled: false }, false],
    [{}, false],
    [{ enabled: false, mode: 'fefo' }, true]
  ]) {
    assert.equal(
      await query(`begin;
      update pos_products set batch_management=${literal(config)}::jsonb where license_id='${tenant}' and id='${productId}';
      select private.product_uses_batches(p),private.s42_cash(p.license_id,
        jsonb_build_object(p.id,private.s42_sku_digest(p)),${literal(prepare().request)}::jsonb)
        from pos_products p where license_id='${tenant}' and id='${productId}';
      rollback`),
      uses ? (config.enabled ? 't|t' : 't|f') : 'f|f'
    );
  }
  const incompatibleProductMutations = [
    `update pos_products set requires_prescription=false where license_id='${tenant}' and id='${productId}'`,
    `update pos_products set prescription_type='otc' where license_id='${tenant}' and id='${productId}'`,
    `update pos_products set metadata=jsonb_set(metadata,'{rubro_context}','"farmacia"'::jsonb) where license_id='${tenant}' and id='${productId}'`,
    `update pos_products set recipe='[{"product_id":"ingredient"}]'::jsonb where license_id='${tenant}' and id='${productId}'`,
    `update pos_product_batches set attributes='{"variant":"M"}'::jsonb where license_id='${tenant}' and id='${receivedA.batch.id}'`,
    `update pos_product_batches set expiry_date=clock_timestamp()+interval '1 year' where license_id='${tenant}' and id='${receivedA.batch.id}'`
  ];
  for (const mutation of incompatibleProductMutations) {
    assert.equal(
      await query(`begin;${mutation};select private.s42_cash(p.license_id,
        jsonb_build_object(p.id,private.s42_sku_digest(p)),${literal(prepare().request)}::jsonb)
        from pos_products p where p.license_id='${tenant}' and p.id='${productId}';rollback`),
      'f',
      `incompatible product representation must be rejected: ${mutation}`
    );
  }
  assert.equal((await rpc('capability', {}, auth, 0)).mode, 'UPDATE_REQUIRED');
  assert.equal((await rpc('capability', {}, auth, 1, 'anon')).mode, 'ENABLED');
  const attemptsBeforeInvalid = await query('select count(*) from private.s41_attempt');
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
  assert.equal(await query('select count(*) from private.s41_attempt'), attemptsBeforeInvalid);
  const start = prepare();
  await query(call('prepare', start)); // deliberately discard the committed response
  const first = await rpc('read', { nonce: start.nonce });
  assert.equal(first.prepared, true, JSON.stringify(first));
  assert.deepEqual(await rpc('prepare', start), first);
  assert.deepEqual(await rpc('prepare', { ...start, nonce: randomUUID() }), first);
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
    from pos_products where license_id='${tenant}' and id='${productId}'`).then((s) => s.split('|').map(Number));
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
  assert.equal(recovered.length, 4);
  assert.deepEqual((await rpc('pending')).pending, []);
  assert.deepEqual(
    recovered.find((x) => x.identity.attempt === current.attempt),
    positive
  );
  const veto = recovered.find((x) => x.identity.attempt === id.attempt);
  assert.deepEqual(veto.identity, id);
  assert.ok(!veto.receipt);
  assert.equal(veto.items[0].product_id, productId);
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
  assert.equal(lost.length, 6);
  assert.equal(lost.filter((x) => x.outcome === 'DEFINITIVELY_NOT_EXECUTED' && !x.receipt).length, 3);
  const sales = lost.filter((x) => x.outcome === 'EXECUTED');
  assert.equal(sales.length, 3);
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
  await exerciseOverlap({ query, auth, tenant, productId, secondProductId, prepare, call, rpc, books });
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
  await assert.rejects(
    query(`update pos_products set requires_prescription=true where id='${productId}'`),
    /PHARMACY_INVENTORY_REVIEW_REQUIRED/
  );
  assert.equal(
    await query(`select coalesce(requires_prescription::text,'null') from pos_products where id='${productId}'`),
    'null'
  );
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
  assert.equal(new Set([...discovery.attempts, ...rest.attempts].map((x) => x.attempt)).size, 31);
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
