import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const migration = (await read('supabase/migrations/20261230130000_loy_exclusions_catalog_01.sql')).replace(/\r\n/gu, '\n');
const loyaltyCore = await read('supabase/migrations/20261218010000_loy_foundation_01_wallet_core_v1.sql');
const laterLoyaltyMigrations = [
  await read('supabase/migrations/20261229120000_loy_monthly_budget_timezone_01.sql'),
  await read('supabase/migrations/20261230120000_loy_budget_timezone_pin_01.sql')
].join('\n');
const repository = await read('src/services/salesCloud/loyaltyWalletRepository.js');
const service = await read('src/services/salesCloud/loyaltyWalletExclusionCatalog.js');
const sqlFixture = await read('supabase/tests/loy_exclusions_catalog_01_postgres.sql');
const postgresRunner = await read('scripts/supabase/run-loy-foundation-01-postgres.mjs');
const docs = await read('docs/loyalty/EXCLUSIONS-CATALOG.md');

test('catalog migration is additive and does not touch financial or inventory records', () => {
  assert.match(migration, /^\s*(?:--[^\n]*\n)*begin;[\s\S]*commit;\s*$/iu);
  assert.match(migration, /create extension if not exists pg_trgm with schema extensions/u);
  assert.match(migration, /create index if not exists pos_products_loyalty_exclusion_search_gin_idx/u);
  assert.match(migration, /create index if not exists pos_products_loyalty_exclusion_order_idx/u);
  assert.match(migration, /create index if not exists pos_categories_loyalty_exclusion_search_gin_idx/u);
  assert.match(migration, /create index if not exists pos_categories_loyalty_exclusion_order_idx/u);
  assert.match(migration, /create index if not exists pos_laboratories_loyalty_exclusion_search_gin_idx/u);
  assert.match(migration, /create index if not exists pos_laboratories_loyalty_exclusion_order_idx/u);
  assert.doesNotMatch(migration, /\b(?:drop|truncate)\s+(?:table|function|column)\b/iu);
  assert.doesNotMatch(migration, /\b(?:insert|update|delete)\s+(?:into\s+)?(?:public\.(?:pos_sales|pos_sale_items|pos_sale_payments|pos_cash_movements|pos_inventory_movements)|private\.pos_loyalty_(?:entries|accounts|rights_lots|period_budgets))/iu);
  for (const field of ['excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids']) {
    assert.ok(loyaltyCore.includes(`'${field}'`));
    assert.ok(migration.includes(`'${field}'`));
  }
  assert.match(migration, /jsonb_array_length\(v_input->\(case v_idx when 1 then 'excluded_product_ids'[\s\S]*?> 500/u);
});

test('public catalog RPCs retain actor permission, tenant resolution, eligibility and closed table grants', () => {
  for (const rpcName of ['pos_loyalty_search_exclusion_catalog_v1', 'pos_loyalty_resolve_exclusions_v1']) {
    const start = migration.indexOf(`create function public.${rpcName}`);
    const end = migration.indexOf('$function$;', start) + '$function$;'.length;
    assert.ok(start >= 0 && end > start, `${rpcName} must have a complete function body`);
    const body = migration.slice(start, end);
    assert.match(body, /security definer\s+set search_path = ''/u);
    assert.match(body, /private\.validate_pos_sync_context\(\s*p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token\)/u);
    assert.match(body, /private\.assert_pos_permission\(v_context, 'settings_controls'\)/u);
    assert.match(body, /v_license_id := \(v_context->>'license_id'\)::uuid/u);
    assert.match(body, /private\.pos_loyalty_license_eligible_v1\(v_license_id\)/u);
    assert.doesNotMatch(body, /service_role\s*;/u);
    assert.match(migration, new RegExp(`revoke all on function public\\.${rpcName}[^;]*;\\s*grant execute on function public\\.${rpcName}[^;]*to anon, authenticated`, 'u'));
  }
  assert.doesNotMatch(migration, /grant\s+(?:select|all)\s+on\s+public\.(?:pos_products|pos_categories|pos_laboratories)/iu);
  assert.match(migration, /where p\.license_id = v_license_id/u);
  assert.match(migration, /where c\.license_id = v_license_id/u);
  assert.match(migration, /where l\.license_id = v_license_id/u);
});

test('search is normalized, indexed, deterministic and bounded with a keyset cursor', () => {
  assert.match(migration, /translate\(lower\(btrim\(coalesce\(p_value, ''\)\)\)/u);
  for (const field of ['p.name', 'p.barcode_key', 'p.sku_key', 'p.active_substance', 'p.presentation']) {
    assert.ok(migration.includes(field), `missing product search field ${field}`);
  }
  assert.match(migration, /char_length\(p_query\) > 120/u);
  assert.match(migration, /char_length\(v_query\) < 3/u);
  assert.match(migration, /p_page_size < 1 or p_page_size > 50/u);
  assert.match(migration, /limit p_page_size \+ 1/u);
  assert.match(migration, /order by sort_name collate "C", id collate "C"/u);
  assert.match(migration, /v_cursor_name collate "C", v_cursor_id collate "C"/u);
  assert.match(migration, /'next_cursor', case when v_has_more/u);
  assert.match(migration, /'scope', v_cursor_scope/u);
  assert.match(migration, /not \(p_cursor \? 'sort_name'\)/u);
  assert.match(migration, /not \(p_cursor \? 'id'\)/u);
  assert.match(migration, /jsonb_typeof\(p_cursor->'sort_name'\) is distinct from 'string'/u);
  assert.match(migration, /jsonb_typeof\(p_cursor->'id'\) is distinct from 'string'/u);
  assert.match(migration, /or not \(p_cursor \? 'scope'\)/u);
  assert.match(migration, /p_cursor->'scope' is distinct from v_cursor_scope/u);
  assert.match(migration, /octet_length\(p_category_id\) > 2048/u);
  assert.match(migration, /octet_length\(p_laboratory_id\) > 2048/u);
  assert.doesNotMatch(migration, /not \(p_cursor \? 'scope'\) and \(p_category_id/u);
  assert.match(migration, /where c\.license_id = v_license_id and c\.id = p_category_id/u);
  assert.match(migration, /where l\.license_id = v_license_id and l\.id = p_laboratory_id/u);
  assert.match(migration, /and \(p_category_id is null or p\.category_id = p_category_id\)[\s\S]*and \(p_laboratory_id is null or p\.laboratory_id = p_laboratory_id\)[\s\S]*and \(p_status is null or[\s\S]*?\), page as \([\s\S]*?limit p_page_size \+ 1/u);
  assert.match(service, /LOYALTY_EXCLUSION_PAGE_SIZE_DEFAULT = 25/u);
  assert.match(service, /LOYALTY_EXCLUSION_PAGE_SIZE_MAX = 50/u);
  assert.match(service, /source: 'cloud',[\s\S]*verified: true/u);
  assert.match(service, /p_cursor: normalizedRequestCursor/u);
  assert.match(service, /cursorReset,/u);
  assert.match(service, /LOYALTY_EXCLUSION_FILTER_ID_MAX_BYTES = 2048/u);
  assert.match(service, /new TextEncoder\(\)\.encode\(value\)\.byteLength/u);
  assert.match(service, /actorRuntimeController\.capture\('settings_controls'\)/u);
  assert.match(service, /if \(cursor\.scope === undefined\) \{\s*return null;/u);
});

test('resolution hides foreign and unknown names and keeps historical IDs intact', () => {
  assert.match(migration, /left join public\.pos_products p on p\.license_id = v_license_id and p\.id = entry\.value/u);
  assert.match(migration, /left join public\.pos_categories c on c\.license_id = v_license_id and c\.id = entry\.value/u);
  assert.match(migration, /left join public\.pos_laboratories l on l\.license_id = v_license_id and l\.id = entry\.value/u);
  assert.match(migration, /'status', case when p\.id is null then 'unknown'/u);
  assert.match(migration, /'name', case when p\.id is null then null else p\.name end/u);
  assert.doesNotMatch(migration, /and char_length\(entry\.value #>> '\{\}'\) <= 256/u);
  assert.match(migration, /'status', case when c\.id is null then 'unknown'/u);
  assert.match(migration, /'status', case when l\.id is null then 'unknown'/u);
  assert.match(service, /storedId,[\s\S]*canonicalId:/u);
  assert.match(service, /clientIds\.includes\(item\.storedId\) && isCatalogRecordReadyForCloud\(local\)/u);
  assert.match(service, /storedIndex,[\s\S]*canonicalIndex:/u);
  assert.match(service, /identitySource: 'verified_local_alias'/u);
  assert.match(service, /eligibleForNewExclusion: false/u);
  assert.match(migration, /private\.pos_loyalty_validate_exclusion_additions_v1\(v_license_id, v_previous_policy, v_input\)/u);
  assert.match(migration, /v_previous_policy := coalesce\(v_previous_policy, private\.pos_loyalty_default_pharmacy_policy_v1\(\)\)/u);
  assert.match(migration, /where p\.license_id = v_license_id and p\.program_id = v_program\.id\s+and p\.version = v_program\.current_policy_version/u);
  assert.match(migration, /for update/u);
  assert.match(migration, /for share/u);
  assert.match(migration, /LOYALTY_EXCLUSION_REFERENCE_INVALID/u);
  assert.match(migration, /LOYALTY_EXCLUSION_DUPLICATE/u);
});

test('the focused disposable PostgreSQL fixture and service tests cover the exposed contract', () => {
  for (const value of [
    '7501234567890', 'SKU-ACIDO', 'ACIDO acetilsalicilico', 'LOY-BULK-', '525',
    'loy-excl-product-other', 'loy-excl-cat-other', 'loy-excl-lab-other',
    'LOY-FILTER-CATEGORY-', 'LOY-FILTER-LAB-', 'loy-filter-category-z-011',
    'LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE', 'LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID',
    'LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID', 'archived',
    'LOY_EXCLUSION_UNSCOPED_CURSOR_ACCEPTED', 'LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID',
    'LOY_EXCLUSION_INCOMPLETE_CURSOR_ACCEPTED',
    'LOY_EXCLUSION_LONG_CURSOR_EMISSION_FAILED', 'LOY_EXCLUSION_LONG_CURSOR_CONTINUATION_FAILED',
    'LOY_EXCLUSION_LONG_FILTER_FIRST_PAGE_FAILED', 'LOY_EXCLUSION_LONG_FILTER_CURSOR_CONTINUATION_FAILED',
    'LOY_EXCLUSION_UNKNOWN_LONG_CATEGORY_FILTER_ACCEPTED', 'LOY_EXCLUSION_UNKNOWN_LONG_LAB_FILTER_ACCEPTED',
    'LOY_EXCLUSION_OVERSIZED_CATEGORY_FILTER_ACCEPTED', 'LOY_EXCLUSION_OVERSIZED_LAB_FILTER_ACCEPTED',
    'LOY_EXCLUSION_EMPTY_CATEGORY_FILTER_ACCEPTED', 'LOY_EXCLUSION_WHITESPACE_LAB_FILTER_ACCEPTED',
    'LOY_EXCLUSION_HISTORICAL_RESOLUTION_FAILED', 'loy-unknown-historical-long-',
    'LOYALTY_EXCLUSION_DUPLICATE', 'LOYALTY_POLICY_VERSION_CONFLICT'
  ]) {
    assert.ok(sqlFixture.includes(value), `missing PostgreSQL fixture case ${value}`);
  }
  assert.match(postgresRunner, /20261230130000_loy_exclusions_catalog_01\.sql/u);
  assert.match(postgresRunner, /loy_exclusions_catalog_01_postgres\.sql/u);
  assert.match(repository, /request\.abortSignal\(signal\)/u);
  assert.match(docs, /searchLoyaltyExclusionCatalog/u);
  assert.match(docs, /resolveLoyaltyExclusions/u);
  assert.match(docs, /selectable/u);
  assert.match(docs, /cursor legacy sin `scope`/u);
  assert.match(docs, /confirmación es nominal/u);
  assert.match(laterLoyaltyMigrations, /pos_loyalty_save_program_policy_v1/u);
});
