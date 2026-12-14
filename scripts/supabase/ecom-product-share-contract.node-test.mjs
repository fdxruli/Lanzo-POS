import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const migration = await readFile(
  path.join(root, 'supabase/migrations/20261214220000_ecom_product_share_01.sql'),
  'utf8',
);
const snapshots = await readFile(
  path.join(root, 'supabase/migrations/20260916083608_license_expired_material_downgrade_r1.sql'),
  'utf8',
);

test('feature PRO uses entitlement canónico, override PRO y kill switch de servidor', () => {
  assert.ok(migration.includes('\nbegin;'));
  assert.match(migration.trimEnd(), /commit;$/u);
  assert.match(migration, /create table if not exists private\.ecommerce_feature_controls/u);
  assert.match(migration, /values \('ecommerce_product_sharing', true\)\s+on conflict \(feature_key\) do nothing/u);
  assert.match(migration, /revoke all on table private\.ecommerce_feature_controls from public, anon, authenticated, service_role/u);
  assert.match(migration, /controls\.enabled is true/u);
  assert.match(migration, /entitlement\.is_entitled is true/u);
  assert.match(migration, /entitlement\.plan_code = 'pro_monthly'/u);
  assert.match(migration, /entitlement\.effective_features ->> 'ecommerce_product_sharing' = 'true'/u);
  assert.match(migration, /code = 'pro_monthly'/u);
  assert.match(migration, /code in \('free_trial', 'pro_monthly'\)/u);
  assert.match(snapshots, /jsonb_object_keys\(coalesce\(candidate\.features, '\{\}'::jsonb\)\)/u);
  assert.match(snapshots, /v_existing_features - v_plan_feature_keys/u);
  assert.match(snapshots, /new\.features := v_base_features \|\| v_plan_features/u);
});

test('RPC individual verifica portal, tenant, publicación, compatibilidad y límites', () => {
  const start = migration.indexOf('create or replace function public.ecommerce_get_public_product(');
  const end = migration.indexOf('$function$;', start) + '$function$;'.length;
  const rpc = migration.slice(start, end);
  assert.ok(start >= 0 && end > start, 'RPC declaration is present');
  assert.match(rpc, /private\.ecommerce_get_public_portal_by_slug\(p_slug\)/u);
  assert.match(rpc, /private\.ecommerce_product_sharing_enabled\(v_portal\.license_id\) is not true/u);
  assert.match(rpc, /where pp\.id = p_product_id/u);
  assert.match(rpc, /pp\.portal_id = v_portal\.id/u);
  assert.match(rpc, /pp\.license_id = v_portal\.license_id/u);
  assert.match(rpc, /pp\.deleted_at is null/u);
  assert.match(rpc, /pp\.is_published is true/u);
  assert.match(rpc, /if v_product\.id is not null and v_product_limit >= 0 then/u);
  assert.match(rpc, /and \(pp\.display_order, pp\.public_name, pp\.id\)/u);
  assert.match(rpc, /private\.ecommerce_product_share_eligible\(v_product\)/u);
  assert.match(rpc, /private\.ecommerce_product_public_jsonb\(/u);
  assert.doesNotMatch(rpc, /stock_snapshot\s*<=\s*0/u, 'out of stock products remain consultable');
  assert.match(rpc, /ECOMMERCE_PRODUCT_SHARE_TEMPORARILY_UNAVAILABLE/u);
});

test('elegibilidad falla cerrada y no intenta clasificar farmacia mediante texto libre', () => {
  const start = migration.indexOf('create or replace function private.ecommerce_product_share_eligible(');
  const end = migration.indexOf('$function$;', start) + '$function$;'.length;
  const eligibility = migration.slice(start, end);
  assert.match(eligibility, /p_product\.is_published is not true/u);
  assert.match(eligibility, /p_product\.manual_available is not true/u);
  assert.match(eligibility, /coalesce\(p_product\.business_capability_status, ''\) not in/u);
  assert.match(eligibility, /coalesce\(p_product\.public_configuration_mode, ''\) in/u);
  assert.match(eligibility, /p_product\.availability_source = 'unverified'/u);
  assert.match(eligibility, /private\.ecommerce_normalized_business_types\(p_product\.license_id\)/u);
  assert.match(eligibility, /'farmacia' = any\(v_business_types\)/u);
  assert.doesNotMatch(eligibility, /public_name|public_description|category_name/u);
});

test('contratos públicos y administrativos preservan proyecciones y sesión de personal', () => {
  assert.match(migration, /create or replace function public\.ecommerce_get_catalog_with_sharing\(/u);
  assert.match(migration, /public\.ecommerce_get_catalog\(p_slug, p_limit, p_offset, p_catalog_revision\)/u);
  assert.match(migration, /create or replace function public\.ecommerce_admin_get_portal\([\s\S]*p_staff_session_token text/u);
  assert.match(migration, /private\.ecommerce_admin_authorize_v2\([\s\S]*p_staff_session_token := p_staff_session_token/u);
  assert.match(migration, /'productSharing', private\.ecommerce_product_sharing_enabled\(v_license_id\)/u);
  assert.match(migration, /'sharingAvailable',[\s\S]*private\.ecommerce_product_share_eligible\(p_product\)/u);
  for (const property of [
    'manualAvailable', 'sourceAvailable', 'syncConfig', 'syncStatus',
    'configurationType', 'businessCapabilityStatus', 'publicConfigurationMode',
    'wholesaleTiers', 'variantCount', 'optionGroupCount', 'optionCount', 'hasManualFields',
  ]) {
    assert.match(migration, new RegExp(`'${property}'`, 'u'), `admin product payload preserves ${property}`);
  }
  assert.match(migration, /revoke all on function public\.ecommerce_get_public_product\(text, uuid\)[\s\S]*grant execute on function public\.ecommerce_get_public_product\(text, uuid\)/u);
  assert.doesNotMatch(migration, /create\s+table\s+(?:public\.)?ecommerce_shared_products/u);
});
