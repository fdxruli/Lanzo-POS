import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const migration = (await readFile(
  `${repositoryRoot}/supabase/migrations/20261201110000_loy_00_3_sale_discount_reporting_allocation.sql`,
  'utf8'
)).replace(/\r\n/gu, '\n');

test('LOY-00.3 reporting change is transactional and guarded by the inspected production definition', () => {
  const transaction = migration.replace(/^(?:--[^\n]*\n)+/u, '').trim();
  assert.match(transaction, /^begin;[\s\S]*commit;$/iu);
  assert.match(migration, /3e290fc83b732eb81ce6ed0d406a5f32/u);
  assert.match(migration, /LOY003_DEFINITION_DRIFT/u);
  assert.match(migration, /LOY003_PATCH_NOOP/u);
  assert.doesNotMatch(migration, /\b(?:insert|update|delete|truncate)\s+public\.(?:pos_sales|pos_sale_items|pos_cash_movements|pos_inventory_movements)\b/iu);
});

test('sale discounts are allocated from all sale items before the filtered item report CTE, in stable cent order', () => {
  const allocation = migration.match(/\$after\$  \), sale_discount_base as \(([\s\S]*?)\), item_costs as \(\$after\$/u)?.[1] || '';
  assert.match(migration, /\$before\$  \), item_costs as \(\$before\$/u);
  assert.match(allocation, /join net_sales s on s\.license_id = i\.license_id and s\.id = i\.sale_id/u);
  assert.doesNotMatch(allocation, /p_product_id|p_category_id/u);
  assert.match(migration, /sum\(round\(coalesce\(i\.discount_amount, 0\) \* 100\)::bigint\)[\s\S]*?partition by i\.license_id, i\.sale_id/u);
  assert.match(migration, /row_number\(\) over \([\s\S]*?order by share_remainder desc, sale_item_id asc/u);
  assert.match(migration, /sale_discount_pool_cents::numeric \* line_total_cents \/ sale_line_total_cents/u);
});

test('the RPC keeps recorded line_total and adds attributable line amount without inventing unknown history', () => {
  assert.match(migration, /'line_total', line_total[\s\S]*?'sale_discount_allocated'[\s\S]*?'attributed_line_total'[\s\S]*?'discount_allocation_status'/u);
  assert.match(migration, /when sale_discount_pool_cents is null or exact_share_cents is null then null/u);
  assert.match(migration, /when discount_allocation_status = 'unknown' then null/u);
  assert.match(migration, /cost_source = 'missing' or discount_allocation_status = 'unknown'/u);
});
