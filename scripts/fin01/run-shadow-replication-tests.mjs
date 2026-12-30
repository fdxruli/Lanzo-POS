import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { queryLoopbackPostgres } from './loopback-postgres-client.mjs';

assert.ok(process.argv.includes('--isolated-fixture'), 'Use a new disposable loopback database');
const database = 'fin01_cert_shadow';
const q = sql => queryLoopbackPostgres(sql, database);
const read = path => readFileSync(path, 'utf8');
const migration = prefix => {
  const file = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', `supabase/migrations/${prefix}*.sql`], { encoding: 'utf8' }).trim();
  assert.ok(file && !file.includes('\n'), prefix);
  return read(file);
};
const extractFunction = (source, name) => {
  const start = source.toLowerCase().indexOf(`create or replace function ${name}(`);
  assert.ok(start >= 0, name);
  const body = source.slice(start);
  const delimiter = body.match(/\bas\s+(\$[a-z_]*\$)/i)[1];
  const closing = body.indexOf(delimiter, body.indexOf(delimiter) + delimiter.length);
  assert.ok(closing > 0, name);
  return body.slice(0, closing + delimiter.length) + ';';
};

assert.equal(await q("select count(*) from pg_class where relnamespace = 'public'::regnamespace"), '0');
for (const name of ['isolated-schema.sql', 'extra-functions.sql', 'isolated-cancel-payment.sql']) {
  await q(execFileSync('unzip', ['-p', 'docs/reports/fin01-r22/raw-evidence.zip', name], { encoding: 'utf8' }));
}
await q(migration('20261022135915'));
const receipt = migration('20260820165842');
await q(receipt.slice(receipt.indexOf('create table if not exists public.pos_financial_operations'), receipt.indexOf('-- Portable V1 JSON bytes')));
const v2 = migration('20261023033028');
await q(v2.slice(v2.indexOf('-- R5 is deliberately'), v2.indexOf('create or replace function public.pos_fin01_sync_contract_v1(')));

const sales = migration('20260625112333');
for (const name of ['private.normalize_pos_sale_status','private.validate_pos_sale_shadow_payload','public.pos_upsert_sale_shadow']) {
  await q(extractFunction(sales, name).replace('function public.pos_upsert_sale_shadow(', 'function public.pos_upsert_sale_shadow_unlimited('));
}
// Canonical SEC.2 wrapper template, instantiated for the legacy Shadow signature.
const rateLimit = migration('20260706053527');
await q(extractFunction(rateLimit, 'public.enforce_pos_rpc_rate_limit_v2'));
await q(extractFunction(rateLimit, 'public.build_pos_rpc_rate_limited_response'));
const wrapperTemplate = rateLimit.slice(rateLimit.indexOf('      DECLARE\n        v_rate_limit jsonb;'),
  rateLimit.indexOf('      END;', rateLimit.indexOf('      DECLARE\n        v_rate_limit jsonb;')) + '      END;'.length);
assert.ok(wrapperTemplate.length > 300);
const legacy = extractFunction(sales, 'public.pos_upsert_sale_shadow');
const wrapperArguments = [
  null, null, 'jsonb', '$1', '$2', '$4', "'pos_upsert_sale_shadow'", "'POS_WRITE'",
  '60', '600', '300', "'RPC_RATE_LIMITED'", "'{}'::jsonb",
  'pos_upsert_sale_shadow_unlimited', '$1, $2, $3, $4, $5, $6, $7, $8'
];
const wrapper = wrapperTemplate.replace(/%(\d+)\$[sLI]/g, (_, index) => wrapperArguments[Number(index) - 1]);
await q(legacy.slice(0, legacy.indexOf('as $$')) + 'as $function$\n' + wrapper + '\n      $function$;');
const signature = '(text,text,text,text,jsonb,jsonb,jsonb,text)';
await q(`revoke all on function public.pos_upsert_sale_shadow_unlimited${signature} from public,anon,authenticated;
  grant execute on function public.pos_upsert_sale_shadow_unlimited${signature} to service_role;
  revoke all on function public.pos_upsert_sale_shadow${signature} from public;
  grant execute on function public.pos_upsert_sale_shadow${signature} to anon,authenticated;`);

await q(extractFunction(migration('20260727220529'), 'private.pos_sale_try_uuid'));
// These are the effective non-FIN01 triggers on pos_sales. Their DDL is
// taken from the corresponding repo migrations, with no production data.
for (const [prefix, functionName, triggerName] of [
  ['20260831235548', 'private.assign_pos_sale_operational_folio_v1', 'trg_pos_sales_assign_operational_folio'],
  ['20260727220529', 'private.pos_sales_normalize_ecommerce_traceability', 'trg_pos_sales_normalize_ecommerce_traceability']
]) {
  const source = migration(prefix);
  await q(extractFunction(source, functionName));
  const start = source.indexOf(`create trigger ${triggerName}`);
  await q(`drop trigger if exists ${triggerName} on public.pos_sales;
` + source.slice(start, source.indexOf(';', start) + 1));
}
await q(extractFunction(migration('20261106025114'), 'private.pos_sale_to_jsonb'));

const aTenant = '10000000-0000-0000-0000-000000000001';
const bTenant = '10000000-0000-0000-0000-000000000002';
const aActor = 'admin:30000000-0000-0000-0000-000000000001';
const otherActor = 'staff:50000000-0000-0000-0000-000000000001';
const syncContract = { contract_version: 2, capabilities: ['historical_credit_preservation_v1', 'customer_projection_safe_apply_v1'] };
const json = object => `'${JSON.stringify(object).replaceAll("'", "''")}'::jsonb`;
const a = "'fixture-a','device-a','synthetic-device','owner-session-a'";
const canceller = "'fixture-a','device-a','synthetic-device','staff-session'";
const b = "'fixture-b','device-c','synthetic-device','other-owner'";
const staff = "'fixture-a','device-a','synthetic-device','staff-session'";
const seed = read('scripts/fin01/seed.sql')
  .replace('insert into public.license_devices', `select private.pos_fin01_set_clean_qa_protocol_v2('${aTenant}',2,1,'Synthetic Shadow fixture');\ninsert into public.license_devices`)
  .replace('select private.resolve_cash_station_for_device', `select private.pos_fin01_enter_pilot_v2(${json(syncContract)},${a});\nselect private.resolve_cash_station_for_device`)
  .replace('commit;', `select private.pos_fin01_leave_pilot_v2('${aTenant}');commit;`);
await q(seed);
await q(migration('20261201145040'));
await q(migration('20261202120000'));

const saleEvent = (id, device = 'device-a', actor = aActor) => ({
  version: 2, kind: 'sale', sale_id: id, event_key: `sales.shadow_upsert:${id}:${device}`,
  sale: { id, local_sale_id: id, status: 'closed', origin_actor_key: actor, source_mode: 'shadow',
    effects_status: 'local_applied', total: 150, amount_paid: 150, payment_method: 'cash',
    metadata: { origin: 'local_device', originDeviceRef: device, localReceiptId: `synthetic-${id}`, replicationContractVersion: 2 } },
  items: [{ id: `${id}:item:1`, product_id: 'product', quantity: 1, unit_price: 150, line_total: 150 }],
  payments: [{ id: `${id}:payment:1`, method: 'cash', amount: 150 }]
});
const sale = saleEvent('synthetic-shadow-v2');
const legacySale = saleEvent('synthetic-shadow-v1', 'device-c', 'admin:30000000-0000-0000-0000-000000000003');
delete legacySale.sale.metadata.replicationContractVersion;
delete legacySale.sale.metadata.localReceiptId;
legacySale.sale.status = 'completed';
const replicate = async (event, auth = a, contract = syncContract) => JSON.parse(await q(
  `set role anon; select public.pos_replicate_local_sale_v2(${auth},${json(contract)},${json(event)});`
));
const legacyCall = async (event, auth) => JSON.parse(await q(
  `set role anon; select public.pos_upsert_sale_shadow(${auth},${json(event.sale)},${json(event.items)},${json(event.payments)},'${event.event_key}');`
));
const check = async (name, run) => { await run(); console.log(`PASS ${name}`); };
const effectiveFinancialState = () => q(`select jsonb_build_object(
  'cash', (select jsonb_agg(to_jsonb(t) order by id) from public.pos_cash_movements t),
  'stock', (select jsonb_agg(to_jsonb(t) order by id) from public.pos_products t),
  'inventory', (select jsonb_agg(to_jsonb(t) order by id) from public.pos_inventory_movements t),
  'credit', (select jsonb_agg(to_jsonb(t) order by id) from public.pos_customer_ledger t),
  'sessions', (select jsonb_agg(to_jsonb(t) order by id) from public.pos_cash_sessions t),
  'operations', (select count(*) from public.pos_financial_operations),
  'cloudCancellations', (select count(*) from public.pos_sale_cancellations)
)`);
const before = await effectiveFinancialState();
const inspect = {
  version: 2, kind: 'inspect', sale_id: sale.sale_id, original_key: sale.event_key,
  sale: sale.sale, items: sale.items, payments: sale.payments
};
const cancel = {
  version: 2, kind: 'cancel', sale_id: sale.sale_id, event_key: `sales.shadow_cancel:${sale.sale_id}`,
  original_key: sale.event_key, original_hash: 'pending',
  actor_key: otherActor, device_ref: 'device-a',
  receipt: { id: `cancel:${sale.sale_id}`, reason: 'Synthetic', cancelled_at: '2026-12-01T12:00:00Z',
    refunds: [{ method: 'cash', amount: '150.00' }], disposition: [{ lineId: 'line-1', action: 'restock', quantity: 1 }] }
};

await check('SH-01 legacy protocol v1 and original ACK', async () => {
  const result = await legacyCall(legacySale, b);
  assert.equal(result.sale.source_mode, 'shadow');
  assert.equal(result.sale.status, 'closed');
  assert.deepEqual(await legacyCall(legacySale, b), result);
  const proof = await replicate({
    version: 2, kind: 'inspect', sale_id: legacySale.sale_id, original_key: legacySale.event_key,
    sale: legacySale.sale, items: legacySale.items, payments: legacySale.payments
  }, b);
  assert.match(proof.original_hash, /^[a-f0-9]{32}$/);
});
await check('SH-03/19 wrong contract, tenant, actor, mode and ACL', async () => {
  await assert.rejects(() => replicate(sale, a, { contract_version: 1 }), /CLOUD_SYNC_CONTRACT_INVALID/);
  await assert.rejects(() => replicate(sale, b), /SHADOW_SALE_PAYLOAD_INVALID/);
  await assert.rejects(() => replicate(sale, staff), /SHADOW_SALE_PAYLOAD_INVALID/);
  await assert.rejects(() => legacyCall(sale, a), /CLOUD_CLIENT_UPDATE_REQUIRED/);
  await assert.rejects(() => replicate({ ...sale, sale: { ...sale.sale, source_mode: 'cloud_committed' } }), /SHADOW_SALE_PAYLOAD_INVALID/);
  await assert.rejects(() => replicate({ ...sale, items: [sale.items[0], sale.items[0]] }), /SHADOW_SALE_PAYLOAD_INVALID/);
  await assert.rejects(() => q(`set role anon; select public.pos_upsert_sale_shadow_unlimited(${a},'{}','[]','[]','other');`), /permission denied/);
});
await assert.rejects(() => replicate(inspect, staff), /PERMISSION|FORBIDDEN/i);
await q(`update public.license_staff_users set permissions = permissions || '{"refunds":true}'::jsonb
  where id = '50000000-0000-0000-0000-000000000001';`);
await check('SH-12 missing causal predecessor is retryable and leaves no receipt', async () => {
  assert.equal((await replicate(cancel, canceller)).code, 'SHADOW_DEPENDENCY_PENDING');
});
let receiptAck;
await check('SH-02/04/05/06 v2 original receipt, concurrent replay and lost response', async () => {
  const results = await Promise.all([replicate(sale), replicate(sale)]);
  receiptAck = results[0];
  assert.equal(receiptAck.sale.status, 'closed');
  assert.equal(receiptAck.sale.source_mode, 'shadow');
  assert.deepEqual(results[1], receiptAck);
  assert.equal(await effectiveFinancialState(), before);
  await assert.rejects(() => replicate({ ...sale, payments: [{ ...sale.payments[0], amount: 160 }] }), /IDEMPOTENCY_CONFLICT/);
  assert.equal((await replicate(inspect, b)).code, 'SHADOW_DEPENDENCY_PENDING');
  const original = await replicate(inspect, canceller);
  assert.match(original.original_hash, /^[a-f0-9]{64}$/);
  cancel.original_hash = original.original_hash;
});
await check('SH-08/10/11 separate cancelling actor, retry and hash conflict', async () => {
  await assert.rejects(() => replicate(cancel, a), /SHADOW_CANCELLATION_INVALID/);
  await assert.rejects(() => replicate({ ...cancel, receipt: {
    ...cancel.receipt, refunds: [{ method: 'cash', amount: '150.01' }]
  } }, canceller), /SHADOW_REFUND_INVALID/);
  const results = await Promise.all([replicate(cancel, canceller), replicate(cancel, canceller)]);
  assert.equal(results[0].sale.status, 'cancelled');
  assert.deepEqual(results[0], results[1]);
  await assert.rejects(() => replicate({ ...cancel, receipt: { ...cancel.receipt, reason: 'Different' } }, canceller), /IDEMPOTENCY_CONFLICT/);
});
await check('SH-13/21 late original ACK never changes terminal projection or economic tables', async () => {
  assert.deepEqual(await replicate(sale), receiptAck);
  await assert.rejects(() => replicate({ ...sale, sale: { ...sale.sale, total: 1 } }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(() => legacyCall({ ...legacySale, event_key: 'other-key' }, b), /SHADOW_SALE_IDENTITY_CONFLICT/);
  assert.equal(await q(`select status, server_version from public.pos_sales where id = '${sale.sale_id}' and license_id = '${aTenant}';`), 'cancelled|2');
  assert.equal(await q(`select count(*) from public.pos_sales where source_mode='shadow' and status='closed' and license_id='${bTenant}';`), '1');
  assert.equal(await q(`select count(*) from public.pos_sale_audit_events where event_type='sale.shadow_cancelled';`), '1');
  assert.equal(await q('select count(*) from private.pos_fin01_admissions_v2;'), '0');
  assert.equal(await effectiveFinancialState(), before);
});
await check('SH-22 Shadow collection evidence, split allocations and exact replay', async () => {
  const creditSale = id => {
    const event = saleEvent(id);
    return { ...event, sale: {
      ...event.sale, customer_id: 'synthetic-customer', payment_method: 'fiado',
      amount_paid: 20, balance_due: 130
    }, payments: [{ ...event.payments[0], amount: 20 }] };
  };
  const compensation = (original, amount, paymentId = 'synthetic-abono') => ({
    ...cancel, version: 3, sale_id: original.sale_id,
    event_key: `sales.shadow_cancel:${original.sale_id}`, original_key: original.event_key,
    receipt: { ...cancel.receipt, id: `cancel:${original.sale_id}`,
      refunds: [{ method: 'cash', amount: '20' }, { method: 'card', amount }],
      collections: [{ assignment_id: `${paymentId}:${original.sale_id}`, payment_id: paymentId,
        sale_id: original.sale_id, customer_id: 'synthetic-customer', method: 'card',
        amount, payment_total: '130', cash_session_id: null, cash_movement_id: null }]
    }
  });
  const submitOriginal = async (original, event) => {
    const originalAck = await replicate(original);
    const proof = await replicate({
      ...inspect, sale_id: original.sale_id, original_key: original.event_key,
      sale: original.sale, items: original.items, payments: original.payments
    }, canceller);
    assert.equal(proof.collection_evidence_version, 1);
    event.original_hash = proof.original_hash;
    return originalAck;
  };
  const first = creditSale('synthetic-shadow-credit-first');
  const firstCancellation = compensation(first, '90');
  assert.equal((await replicate(firstCancellation, canceller)).code, 'SHADOW_DEPENDENCY_PENDING');
  const firstAck = await submitOriginal(first, firstCancellation);
  const collection = firstCancellation.receipt.collections[0];
  for (const collections of [
    [], [collection, collection], [{ ...collection, customer_id: 'wrong' }],
    [{ ...collection, sale_id: 'wrong' }], [{ ...collection, amount: '90.001' }],
    [{ ...collection, payment_total: '80' }], [{ ...collection, assignment_id: 'wrong' }]
  ]) {
    await assert.rejects(() => replicate({
      ...firstCancellation, receipt: { ...firstCancellation.receipt, collections }
    }, canceller), /SHADOW_COLLECTION_INVALID|SHADOW_REFUND_INVALID/);
  }
  await assert.rejects(() => replicate(firstCancellation, a), /SHADOW_CANCELLATION_INVALID/);
  await assert.rejects(() => replicate({ ...firstCancellation, device_ref: 'different' }, canceller), /SHADOW_CANCELLATION_INVALID/);
  await assert.rejects(() => replicate({
    ...firstCancellation, receipt: { ...firstCancellation.receipt, refunds: [{ method: 'transfer', amount: '1' }] }
  }, canceller), /SHADOW_REFUND_INVALID/);
  const acknowledgements = await Promise.all([replicate(firstCancellation, canceller), replicate(firstCancellation, canceller)]);
  assert.deepEqual(acknowledgements[0], acknowledgements[1]);
  assert.equal(acknowledgements[0].sale.status, 'cancelled');
  assert.equal(Number(acknowledgements[0].sale.amount_paid), 20);
  assert.deepEqual(await replicate(first), firstAck);
  await assert.rejects(() => replicate({
    ...firstCancellation, receipt: { ...firstCancellation.receipt, reason: 'Different' }
  }, canceller), /IDEMPOTENCY_CONFLICT/);

  const second = creditSale('synthetic-shadow-credit-second');
  const excessive = compensation(second, '41');
  await submitOriginal(second, excessive);
  await assert.rejects(() => replicate(excessive, canceller), /SHADOW_COLLECTION_INVALID/);
  const remainder = { ...compensation(second, '40'), original_hash: excessive.original_hash };
  assert.equal((await replicate(remainder, canceller)).sale.status, 'cancelled');

  const settled = creditSale('synthetic-shadow-credit-settled');
  const full = compensation(settled, '130', 'second-abono');
  const settledCollection = full.receipt.collections[0];
  full.receipt.collections = [
    { ...settledCollection, amount: '70', payment_total: '70' },
    { ...settledCollection, amount: '60', payment_total: '60', payment_id: 'third-abono',
      assignment_id: `third-abono:${settled.sale_id}` }
  ];
  await submitOriginal(settled, full);
  assert.equal((await replicate(full, canceller)).sale.status, 'cancelled');
  assert.equal(await q('select count(*) from private.pos_shadow_collection_allocations;'), '4');
  assert.equal(await q("select count(*) from public.pos_sale_audit_events where event_type='sale.shadow_cancelled';"), '4');
  assert.equal(await effectiveFinancialState(), before);
});
await check('SH-18 stopped v2 pilot keeps original receipts and refuses a new event', async () => {
  await q(`select private.pos_fin01_set_clean_qa_protocol_v2('${aTenant}',1,2,'Synthetic recovery-only');`);
  assert.deepEqual(await replicate(sale), receiptAck);
  assert.equal((await replicate(cancel, canceller)).sale.status, 'cancelled');
  await assert.rejects(() => replicate(saleEvent('synthetic-stopped-pilot')), /CLOUD_CLIENT_UPDATE_REQUIRED/);
  assert.equal(await effectiveFinancialState(), before);
});
console.log(await q('show server_version'));
