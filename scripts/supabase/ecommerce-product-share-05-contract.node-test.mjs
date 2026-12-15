import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const migrationPath = join(
  repoRoot,
  'supabase/migrations/20261215080700_ecom_product_share_05.sql',
);
const migration = readFileSync(migrationPath, 'utf8');
const priorShareMigration = readFileSync(
  join(repoRoot, 'supabase/migrations/20261214220000_ecom_product_share_01.sql'),
  'utf8',
);

function definition(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const start = migration.search(new RegExp(`create\\s+or\\s+replace\\s+function\\s+${escaped}\\s*\\(`, 'iu'));
  assert.ok(start >= 0, `missing function ${name}`);
  const marker = migration.indexOf('as $function$', start);
  const end = migration.indexOf('$function$;', marker + 'as $function$'.length);
  assert.ok(marker >= 0 && end > marker, `could not extract function ${name}`);
  return migration.slice(marker + 'as $function$'.length, end);
}

const shortRead = definition('public.ecommerce_get_public_product_by_share_code');

function projectionPatch(name) {
  const start = migration.indexOf(`do $${name}$`);
  const end = migration.indexOf(`$${name}$;`, start);
  assert.ok(start >= 0 && end > start, `missing projection patch ${name}`);
  return migration.slice(start, end);
}

function replacementBody(patch) {
  const match = patch.match(/v_replacement\s+text\s*:=\s*\$replacement\$([\s\S]*?)\$replacement\$/iu);
  assert.ok(match, 'missing SQL projection replacement body');
  return match[1];
}

test('assigns a persistent URL-safe alias with collision protection', () => {
  assert.match(migration, /add column share_code text not null default rtrim\([\s\S]*?gen_random_bytes\(10\)/iu);
  assert.match(migration, /extensions\.gen_random_bytes\(10\)/iu);
  assert.match(migration, /translate\(encode\(extensions\.gen_random_bytes\(10\), 'base64'\), '\/\+', '_-'\)/iu);
  assert.doesNotMatch(migration, /update\s+public\.ecommerce_published_products[\s\S]*?share_code/iu);
  assert.match(migration, /add column share_code text not null default[\s\S]*?\);/iu);
  assert.match(migration, /check \(share_code ~ '\^\[A-Za-z0-9_-\]\{14\}\$'\)/iu);
  assert.match(migration, /create unique index if not exists ux_ecommerce_published_products_share_code/iu);
});

test('resolves short links through current publication, PRO, and sanitary gates', () => {
  for (const gate of [
    'private.ecommerce_get_public_portal_by_slug(p_slug)',
    'private.ecommerce_product_sharing_enabled(v_portal.license_id) is not true',
    'pp.portal_id = v_portal.id',
    'pp.license_id = v_portal.license_id',
    'pp.deleted_at is null',
    'pp.is_published is true',
    "pp.business_capability_status in ('compatible', 'simple_override')",
    "pp.public_configuration_mode not in ('requires_review', 'hidden_incompatible')",
    'private.ecommerce_product_share_eligible(v_product) is not true',
  ]) assert.ok(shortRead.includes(gate), `short-link RPC omits ${gate}`);
  assert.match(shortRead, /where pp\.share_code = p_share_code[\s\S]*?and pp\.portal_id = v_portal\.id[\s\S]*?and pp\.license_id = v_portal\.license_id/iu);
  assert.match(shortRead, /'shareCode', v_product\.share_code/iu);
  assert.match(shortRead, /ECOMMERCE_PRODUCT_SHARE_UNAVAILABLE/iu);
});

test('projects aliases to the admin and eligible public catalog while keeping UUID reads compatible', () => {
  assert.match(migration, /ecommerce_get_public_product\(text, uuid\)[\s\S]*?'shareCode', v_product\.share_code/iu);
  assert.match(migration, /v_sharing_enabled[\s\S]*?and private\.ecommerce_product_share_eligible\(pp\) then pp\.share_code/iu);
  assert.ok(migration.includes("v_function oid := 'private.ecommerce_admin_product_jsonb(public.ecommerce_published_products)'::regprocedure;"));
  assert.ok(migration.includes("'shareCode', p_product.share_code"));
  assert.match(migration, /v_after\.proacl is distinct from v_before\.proacl/iu);
  assert.match(priorShareMigration, /private\.ecommerce_product_share_eligible\(v_product\)/iu);
});

test('adds shareCode after the 50-property admin builder without exceeding PostgreSQL argument limits', () => {
  const adminPatch = projectionPatch('share_admin_projection');
  const adminReplacement = replacementBody(adminPatch);
  assert.match(
    adminReplacement,
    /'sharePromotionRevision',\s+private\.ecommerce_product_share_promotion_revision\(p_product\)\s+\)\s*\|\|\s*pg_catalog\.jsonb_build_object\(\s*'shareCode',\s*p_product\.share_code\s*\)/iu,
  );
  assert.match(adminPatch, /v_after\.proowner is distinct from v_before\.proowner/iu);
  assert.match(adminPatch, /v_after\.proacl is distinct from v_before\.proacl/iu);
  assert.match(adminPatch, /v_after\.prosecdef is distinct from v_before\.prosecdef/iu);
  assert.match(adminPatch, /v_after\.proconfig is distinct from v_before\.proconfig/iu);

  const uuidReplacement = replacementBody(projectionPatch('share_uuid_projection'));
  const catalogReplacement = replacementBody(projectionPatch('share_catalog_projection'));
  const countPairs = (body) => (body.match(/^\s*'[^']+'\s*,/gmu) ?? []).length;
  assert.equal(countPairs(uuidReplacement), 3, 'UUID projection should add only three JSON properties');
  assert.equal(countPairs(catalogReplacement), 2, 'catalog projection should add only two JSON properties');
  assert.match(
    shortRead,
    /jsonb_build_object\(\s*'sharingAvailable', true,\s*'shareRevision',[\s\S]*?'shareCode', v_product\.share_code\s*\)/iu,
  );
  assert.match(
    priorShareMigration,
    /item\.value \|\| jsonb_build_object\(\s*'sharingAvailable',[\s\S]*?'shareRevision'/iu,
  );
  assert.match(shortRead, /private\.ecommerce_product_public_jsonb\([\s\S]*?\)\s*\|\|\s*(?:pg_catalog\.)?jsonb_build_object\(/iu);
});

test('exposes the alias RPC to public catalog readers and keeps it transactionally safe', () => {
  assert.match(migration, /^begin;/imu);
  assert.match(migration.trimEnd(), /commit;$/iu);
  assert.match(migration, /revoke all on function public\.ecommerce_get_public_product_by_share_code\(text, text\)[\s\S]*?from public, anon, authenticated/iu);
  assert.match(migration, /grant execute on function public\.ecommerce_get_public_product_by_share_code\(text, text\)[\s\S]*?to anon, authenticated, service_role/iu);
  assert.match(migration, /set local lock_timeout = '5s'/iu);
  assert.match(migration, /set local statement_timeout = '2min'/iu);
});
