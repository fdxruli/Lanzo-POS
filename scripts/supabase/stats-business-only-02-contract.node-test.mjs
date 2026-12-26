import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const migration = (await readFile(
  `${root}/supabase/migrations/20261226110000_stats_business_insights_02.sql`,
  'utf8'
)).replace(/\r\n/gu, '\n');

test('business insights RPC is additive, transactional, and returns aggregates only', () => {
  assert.match(migration, /^-- STATS-BUSINESS-ONLY-02:[\s\S]*?begin;[\s\S]*commit;\s*$/u);
  assert.match(migration, /create or replace function public\.pos_get_sales_final_business_insights\(/u);
  assert.match(migration, /create or replace function public\.pos_get_sales_final_business_insights_unlimited\(/u);
  assert.doesNotMatch(migration, /\b(?:insert|update|delete|truncate)\s+public\.(?:pos_sales|pos_sale_items|pos_sale_payments|pos_customers)\b/iu);
  assert.doesNotMatch(migration, /'rows'\s*,\s*jsonb_agg|jsonb_build_object\([^;]*'sales'\s*,/isu);
});

test('the RPC validates license, feature, actor scope, business time, equal adjacent periods, and rate limit', () => {
  for (const contract of [
    'private.validate_pos_sync_context',
    'private.assert_cloud_sales_reports_final_enabled',
    'private.sales_final_scope_staff_filter',
    'private.pos_cad_business_timezone',
    "p_rpc_name := 'pos_get_sales_final_business_insights'",
    'p_scope := \'POS_READ_HEAVY\'',
    "p_code := 'REPORT_RATE_LIMITED'",
    "raise exception 'REPORT_COMPARISON_RANGE_MISMATCH'",
    "raise exception 'REPORT_RANGE_NOT_ALIGNED_TO_BUSINESS_DAYS'"
  ]) assert.ok(migration.includes(contract), contract);
  assert.match(migration, /s\.license_id = v_license_id[\s\S]*?s\.source_mode = 'cloud_committed'[\s\S]*?s\.status = 'closed'[\s\S]*?s\.cancelled_at is null/u);
  assert.match(migration, /v_scope not in \('mine', 'self'\) or v_own_staff is not null or s\.device_id = v_context_device_id/u);
});

test('product net attribution uses historical line snapshots and stable largest-remainder cents', () => {
  assert.match(migration, /i\.line_total[\s\S]*?i\.discount_amount/u);
  assert.match(migration, /sale_discount_pool_cents::numeric \* line_total_cents \/ sale_line_total_cents/u);
  assert.match(migration, /order by share_remainder desc, sale_item_id asc/u);
  assert.match(migration, /'complete_for_quantity'[\s\S]*?'complete_for_revenue'/u);
  assert.match(migration, /'products_by_quantity'[\s\S]*?'products_by_revenue'/u);
  assert.match(migration, /count\(\*\) filter \(where s\.total is null or s\.total < 0\)::integer as unknown_amount_sales/u);
  assert.match(migration, /'unknown_amount_sales', unknown_amount_sales/u);
  assert.match(migration, /limit 5/u);
  assert.match(migration, /when sale_discount_pool_cents is null or exact_share_cents is null then null/u);
});

test('customer ranking uses exact same-license directory identity and exposes incomplete coverage', () => {
  assert.match(migration, /where c\.license_id = v_license_id and c\.deleted_at is null/u);
  assert.match(migration, /identity_count = 1 and customer_name is not null and not is_walk_in/u);
  for (const key of ["'customer_coverage'", "'unknown_customer_sales'", "'ambiguous_customer_sales'", "'unknown_amount_sales'"]) {
    assert.ok(migration.includes(key), key);
  }
  assert.match(migration, /'top_customers'/u);
  assert.match(migration, /order by net_sales_total desc, customer_id limit 5/u);
});

test('only the rate-limited wrapper is executable by application roles', () => {
  assert.match(migration, /revoke all on function public\.pos_get_sales_final_business_insights_unlimited\([\s\S]*?\) from public, anon, authenticated, service_role;/u);
  assert.match(migration, /grant execute on function public\.pos_get_sales_final_business_insights\([\s\S]*?\) to anon, authenticated, service_role;/u);
});
