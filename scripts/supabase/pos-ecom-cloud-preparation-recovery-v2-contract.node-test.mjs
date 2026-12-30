import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationPath = 'supabase/migrations/20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql';
const source = await readFile(migrationPath, 'utf8');
const legacySource = await readFile(
  'supabase/migrations/20261209220000_pos_ecom_financial_review_fencing_v1.sql', 'utf8'
);

const functionBody = (name) => {
  const start = source.indexOf(`create function public.${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const tail = source.slice(start);
  const end = tail.indexOf('$function$;');
  assert.ok(end >= 0, `unterminated ${name}`);
  return tail.slice(0, end + '$function$;'.length);
};

test('adds v2 RPCs and leaves the v1 contract available for older clients', () => {
  assert.match(source, /create function public\.ecommerce_get_pos_cloud_preparation_v2\(/);
  assert.match(source, /create function public\.ecommerce_prepare_pos_cloud_authority_v2\(/);
  assert.doesNotMatch(source, /create or replace function public\.ecommerce_prepare_pos_cloud_authority_v1\(/);
  assert.match(legacySource, /create function public\.ecommerce_prepare_pos_cloud_authority_v1\(/);
  assert.match(legacySource, /create function public\.ecommerce_get_pos_cloud_authority_v1\(/);
});

test('recovery reads are scoped to authenticated business, actor and device and expose one attempt token only', () => {
  const body = functionBody('ecommerce_get_pos_cloud_preparation_v2');
  for (const fragment of [
    'private.ecommerce_pos_draft_authorize_v1',
    'private.validate_pos_sync_context',
    'private.resolve_cash_actor_key',
    "'protectedByActorKey' is distinct from v_actor",
    "'protectedByDeviceRef' is distinct from v_device::text",
    "'decision','recover_same_attempt'",
    "'claimToken',v_order.pos_claim_token"
  ]) assert.ok(body.includes(fragment), `recovery authority check missing: ${fragment}`);
  assert.equal((body.match(/'claimToken'/g) || []).length, 1, 'only exact same-attempt recovery returns a token');
  assert.match(body, /v_same_attempt:=v_state='cloud_preparing'/);
  assert.match(body, /v_order\.pos_claim_expires_at>now\(\)/);
  assert.match(body, /v_order\.fulfillment_hold_expires_at>now\(\)/);
  assert.match(body, /ecommerce_order_inventory_reservations/);
});

test('successor preparation checks Caja and expected terminal generation under the order lock', () => {
  const body = functionBody('ecommerce_prepare_pos_cloud_authority_v2');
  const lockPosition = body.indexOf('where o.license_id=v_license and o.id=p_order_id for update');
  const generationCheckPosition = body.indexOf('v_order.pos_financial_review_generation is distinct from p_expected_generation');
  const delegatePosition = body.indexOf('return public.ecommerce_prepare_pos_cloud_authority_v1(');
  assert.ok(lockPosition >= 0 && generationCheckPosition > lockPosition && delegatePosition > generationCheckPosition);
  assert.match(body, /private\.pos_ecom_cloud_successor_eligible_v1\(v_order\)/);
  assert.match(body, /private\.resolve_financial_cash_station_v1\(v_license,v_device\)/);
  assert.match(body, /c\.status='open' and c\.deleted_at is null/);
  assert.match(body, /c\.cash_station_id=v_station and c\.actor_key=v_actor/);
  assert.ok(body.indexOf("'ECOMMERCE_POS_CASH_REQUIRED'") < delegatePosition);
  assert.match(body, /p_mode='initial'/);
  assert.match(body, /p_mode='successor'/);
});

test('v2 RPCs have explicit client grants without public default execution', () => {
  assert.match(source, /revoke all on function public\.ecommerce_get_pos_cloud_preparation_v2\(text,text,text,text,uuid\)[\s\S]*?from public,anon,authenticated,service_role/);
  assert.match(source, /grant execute on function public\.ecommerce_get_pos_cloud_preparation_v2\(text,text,text,text,uuid\)[\s\S]*?to anon,authenticated,service_role/);
  assert.match(source, /revoke all on function public\.ecommerce_prepare_pos_cloud_authority_v2\(text,text,text,text,uuid,text,uuid\)[\s\S]*?from public,anon,authenticated,service_role/);
  assert.match(source, /grant execute on function public\.ecommerce_prepare_pos_cloud_authority_v2\(text,text,text,text,uuid,text,uuid\)[\s\S]*?to anon,authenticated,service_role/);
});
