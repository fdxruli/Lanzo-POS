import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const { PSQL_BIN, PGHOST, PGDATABASE, PGPORT } = process.env;
assert.equal(PGHOST,'127.0.0.1');
assert.equal(PGDATABASE,'s41_fixture');
assert.ok(process.argv.includes('--isolated-fixture'));
const args = ['-X','-qAt','-v','ON_ERROR_STOP=1','-h',PGHOST,'-p',PGPORT,'-d',PGDATABASE];
const run = async (...extra) => (await promisify(execFile)(PSQL_BIN,[...args,...extra],{timeout:30000})).stdout.trim();
const sql = statement => run('-c',statement);
assert.equal(await sql('show server_version_num').then(x=>x.slice(0,2)),'17');
// S4.0 Shadow reconstruction. The historical migrations check their own exact definitions.
import { readFileSync,readdirSync } from 'node:fs';
const q=sql;
const read=f=>readFileSync(f,'utf8'), M='supabase/migrations/',migration=n=>read(M+readdirSync(M).find(f=>f.startsWith(n)))
const extractFunction = (source, name) => {
  const start = source.toLowerCase().indexOf(`create or replace function ${name}(`);
  assert.ok(start >= 0, name);
  const body = source.slice(start);
  const delimiter = body.match(/\bas\s+(\$[a-z_]*\$)/i)[1];
  const closing = body.indexOf(delimiter, body.indexOf(delimiter) + delimiter.length);
  assert.ok(closing > 0, name);
  return body.slice(0, closing + delimiter.length) + ';';
};
const sales = migration('20260625112333');
for (const name of ['private.normalize_pos_sale_status','private.validate_pos_sale_shadow_payload','public.pos_upsert_sale_shadow']) {
  await q(extractFunction(sales, name).replace('function public.pos_upsert_sale_shadow(', 'function public.pos_upsert_sale_shadow_unlimited('));
}
const rateLimit=migration('20260706053527');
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
  grant execute on function public.pos_upsert_sale_shadow${signature} to anon,authenticated,service_role;`);
await q(extractFunction(migration('202611060251'),'private.pos_sale_to_jsonb'));
for(const prefix of ['20261201145040','20261202120000']){
  await run('-f',M+readdirSync(M).find(name=>name.startsWith(prefix)));
}
for (const path of [
  'tests/fixtures/loy-foundation-01/00-schema-compat.sql',
  'migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql',
  'migrations/20261223050000_loy_checkout_eligibility_01.sql',
  'tests/fixtures/loy-foundation-01/01-seed.sql'
]) await run('-f','supabase/'+path);
const tenant='00000000-0000-0000-0000-000000000001';
const auth="'lab-license-a','lab-device-a','lab-device-token-a','lab-admin-session'";
const body={"operation":"sale.cashier_inventory","request":{"cash_session_id":"loy-cash-a","customer_id":"loy-wallet-tenders","sale":{"customer_id":"loy-wallet-tenders","subtotal":100,"total":100,"payment_method":"cash","amount_paid":100,"balance_due":0,"change_amount":0,"currency":"MXN","metadata":{"cloudInventoryEffects":true}},"items":[{"product_id":"loy-tender-product","product_name":"Synthetic loyalty product","category_id":"loy-category","quantity":1,"unit_price":100,"line_subtotal":100,"line_total":100}],"payments":[{"method":"cash","amount":100,"received_amount":100,"change_amount":0}]}};
const call=(cmd,id,payload={})=>"select private.s41_command("+auth+",'"+cmd+"','"+id+"','"+JSON.stringify(payload)+"')";
const invoke=async (...params)=>JSON.parse(await sql(call(...params)));
const identity=({attempt,k,h})=>({attempt,k,h,confirmed:true});
const prepare=async (id=randomUUID(),data=body)=>{
  const result=await invoke('prepare',id,data);
  assert.equal(result.prepared,true);
  assert.deepEqual(await invoke('prepare',id,data),result);
  return [id,identity(result)];
};
const tables=['pos_sales','pos_sale_items','pos_sale_payments','pos_financial_operations','pos_folio_sequences',
  'pos_idempotency_keys','pos_cash_sessions','pos_cash_movements','pos_products','pos_product_batches',
  'pos_inventory_movements','pos_customer_ledger','pos_customers','private.pos_loyalty_accounts',
  'private.pos_loyalty_entries','private.pos_loyalty_period_budgets','private.pos_loyalty_rights_lots'];
const books=()=>sql(tables.map(t=>"select '"+t+"',md5(string_agg(to_jsonb(x)::text,'' order by to_jsonb(x)::text)) from "+t+" x").join(' union all '));
const gate=enabled=>sql("select private.s41_switch('"+tenant+"',"+enabled+")");
await sql("alter role service_role bypassrls; grant insert,update,delete,truncate,trigger on all tables in schema public to service_role");
await run('-1','-f','supabase/migrations/20270101013000_pos_direct_authority_s41.sql');
assert.deepEqual(await invoke('prepare',randomUUID(),body),{outcome:'UNRESOLVED'});
await gate(true);
// Distinct sales must continue to settle. Exercise the real policy and stock writer.
for (const method of ['card','mixed','credit','fund','wallet']) {
  if(method==='fund'){
    assert.equal(await sql("select sum(amount) from private.pos_loyalty_entries where event_type='earn'"),'5.000000');
    assert.equal(await sql(`select public.pos_loyalty_save_program_policy_v1(${auth},1,'{"monthly_budget":1000,"minimum_available_balance":10,"issuance_enabled":true,"redemption_enabled":true}')->>'success'`),'true');
  }
  const data=structuredClone(body);
  const {sale,items,payments}=data.request;
  const pay=(method,amount)=>({method,amount,received_amount:amount,change_amount:0});
  if(method==='card'){sale.payment_method='card';payments[0]=pay('card',100);}
  if(method==='mixed'||method==='wallet'){
    sale.payment_method='mixed';
    payments[0]=pay(method==='mixed'?'card':'loyalty_wallet',1);
    payments.push(pay('cash',99));
  }
  if(method==='fund'){
    items[0].product_id='loy-wallet-product';
    sale.total=sale.subtotal=sale.amount_paid=items[0].unit_price=items[0].line_total=items[0].line_subtotal=1000;
    payments[0]=pay('cash',1000);
  }
  if(method==='credit'){
    data.operation='sale.credit';
    sale.payment_method='credit';
    sale.amount_paid=0;sale.balance_due=100;payments.length=0;
    data.request.customer_id=sale.customer_id='refund-customer';
  }
  const [n,proof]=await prepare(randomUUID(),data);
  const result=await invoke('execute',n,proof);
  assert.equal(result.outcome,'EXECUTED');
  assert.equal(result.receipt.sale.id,'s41:'+proof.attempt);
  const snapshot=await books();
  assert.deepEqual(await invoke('execute',n,proof),result);
  assert.equal(await books(),snapshot);
  console.log('settled',method);
}

// Hold the actual writer open after its final statement. Observe the waiter
// through pg_blocking_pids before allowing COMMIT or ROLLBACK.
async function race(first,second,end='commit'){
  const owner=spawn(PSQL_BIN,args,{timeout:30000});
  let output='';
  owner.stdout.on('data',chunk=>{output+=chunk;});
  owner.stderr.pipe(process.stderr);
  const done=new Promise(resolve=>owner.on('close',resolve));
  try {
    owner.stdin.write("begin; set application_name='s41_owner'; "+first+"; select 'barrier';\n");
    for(let i=0;i<150&&!output.includes('barrier');i++) await wait(40);
    assert.match(output,/barrier/);
    const waiter=sql("set application_name='s41_waiter'; "+second);
    waiter.catch(()=>{});
    let lock;
    for(let i=0;i<100&&!lock;i++){
      lock=await sql("select a.pid,b.pid,a.wait_event from pg_stat_activity a join pg_stat_activity b on b.pid=any(pg_blocking_pids(a.pid)) where a.application_name='s41_waiter' and b.application_name='s41_owner'");
      if(!lock) await wait(25);
    }
    assert.ok(lock,'missing PostgreSQL blocker');
    console.log(end,lock);
    owner.stdin.end(end+';\n');
    assert.equal(await done,0);
    return JSON.parse(await waiter);
  } finally { if(!owner.stdin.writableEnded)owner.stdin.end('rollback;\n'); }
}
const negative='DEFINITIVELY_NOT_EXECUTED';
for(const [first,second,end,expected] of [
  ['execute','close','commit','EXECUTED'],['close','execute','commit',negative],
  ['execute','close','rollback',negative],['close','close','commit',negative]
]){
  const [id,key]=await prepare();
  const before=await books();
  assert.equal((await invoke('read',id)).outcome,'UNRESOLVED');
  assert.equal((await invoke('close',id,{...key,h:'bad'})).outcome,'UNRESOLVED');
  const result=await race(call(first,id,key),call(second,id,key),end);
  assert.equal(result.outcome,expected);
  assert.deepEqual(await invoke('read',id),result);
  const after=await books();
  for(const cmd of ['close','execute'])assert.deepEqual(await invoke(cmd,id,key),result);
  assert.equal(await books(),after);
  if(expected===negative)assert.equal(before,after);
  else {
    assert.deepEqual(result.receipt,JSON.parse(await sql("select response_payload from pos_financial_operations where idempotency_key='"+key.k+"'")));
    assert.equal(await sql("select count(*) from pos_sale_payments where sale_id='s41:"+key.attempt+"' and amount=100"),'1');
  }
  console.log(first,second,end,expected);
}
const [id,key]=await prepare();
await invoke('close',id,key);
const next={...body,predecessor:key.attempt,confirmed:true};
assert.deepEqual(await race(call('prepare',randomUUID(),next),call('prepare',randomUUID(),next)),{outcome:'UNRESOLVED'});
assert.equal(await sql("select count(*) from private.s41_attempt where predecessor='"+key.attempt+"'"),'1');
await assert.rejects(sql('begin isolation level repeatable read; '+call('execute',id,key)),/S41_INVALID_COMMAND/);
for(const role of ['anon','authenticated','service_role']){
  for(const attack of ['delete from private.s41_attempt','truncate private.s41_cohort',
    'insert into private.s41_witness default values',call('execute',id,key)]){
    await assert.rejects(sql('set role '+role+'; '+attack),/permission denied/);
  }
}
await gate(false);
// Re-submit the exact server-issued payload through old APIs, including
// aliases, stripped identifiers and a fake session witness.
const saved=JSON.parse(await sql("select request from private.s41_attempt where nonce='"+id+"'"));
const json=value=>"'"+JSON.stringify(value)+"'::jsonb";
const original=[saved.sale,saved.items,saved.payments].map(json).join(',');
const contract={contract_version:2,capabilities:['historical_credit_preservation_v1','customer_projection_safe_apply_v1','financial_operation_result_v1','loyalty_wallet_v1']};
const frozen=await books();
for(const role of ['anon','authenticated','service_role']){
  const reject=async (fn,params)=>{
    const statement="set role "+role+"; set s41.witness='true'; select public."+fn+"("+auth+","+params+")";
    await assert.rejects(sql(statement),/S41_PROVENANCE_REQUIRED/);
  };
  for(const suffix of role==='service_role'?['','_legacy_r2b','_unlimited']:['']){
    for(const mode of ['cashier','cashier_inventory','credit']){
      await reject('pos_create_cloud_sale_'+mode+suffix,original+",'loy-cash-a',"+(mode==='credit'?"'refund-customer',":"")+"'alternate'");
    }
    if(suffix!=='_legacy_r2b')await reject('pos_upsert_sale_shadow'+suffix,original+",'shadow'");
  }
  if(role!=='service_role')await reject('pos_replicate_local_sale_v2',json(contract)+","+json({version:2,kind:'sale',sale:saved.sale}));
  const external="'"+key.k+"','"+key.h+"','sale.cashier_inventory',"+json(saved);
  await reject('pos_execute_financial_operation_v1',external);
  await reject('pos_execute_financial_operation_v2',external+','+json(contract));
  await reject('pos_create_cloud_sale_cashier_inventory',"'{}','[]','[]','loy-cash-a','unrelated-k'");
  for(const attack of ['insert into pos_sales default values','delete from pos_financial_operations',
    "update pos_sales set local_sale_id='stripped'",'truncate pos_sale_items cascade',
    'update pos_products set stock=0','delete from pos_folio_sequences']){
    await assert.rejects(sql('set role '+role+'; '+attack),/permission denied/);
  }
}
assert.equal(await books(),frozen);
console.log('legacy / Shadow / FIN and service DML blocked');
assert.equal((await invoke('execute',id,key)).outcome,negative);
assert.equal(await sql('select count(*) from private.s41_witness'),'0');
console.log('S41 isolated assertions passed');
