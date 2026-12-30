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
const priorAdminPortal = await readFile(
  path.join(root, 'supabase/migrations/20260912071043_ecommerce_admin_delivery_pickup_settings_contract_r1.sql'),
  'utf8',
);

const functionBlock = (source, signature) => {
  const start = source.indexOf(signature);
  const end = source.indexOf('$function$;', start) + '$function$;'.length;
  assert.ok(start >= 0 && end > start, `function is present: ${signature}`);
  return source.slice(start, end);
};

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
  const rpc = functionBlock(migration, 'create or replace function public.ecommerce_get_public_product(');
  assert.match(rpc, /private\.ecommerce_get_public_portal_by_slug\(p_slug\)/u);
  assert.match(rpc, /private\.ecommerce_product_sharing_enabled\(v_portal\.license_id\) is not true/u);
  assert.match(rpc, /where pp\.id = p_product_id/u);
  assert.match(rpc, /pp\.portal_id = v_portal\.id/u);
  assert.match(rpc, /pp\.license_id = v_portal\.license_id/u);
  assert.match(rpc, /pp\.deleted_at is null/u);
  assert.match(rpc, /pp\.is_published is true/u);
  assert.match(rpc, /pp\.business_capability_status in \('compatible', 'simple_override'\)/u);
  assert.match(rpc, /pp\.public_configuration_mode not in \('requires_review', 'hidden_incompatible'\)/u);
  assert.match(rpc, /private\.ecommerce_product_share_eligible\(v_product\)/u);
  assert.match(rpc, /private\.ecommerce_product_public_jsonb\(/u);
  assert.match(rpc, /'shareRevision', private\.ecommerce_product_share_revision\(v_product\)/u);
  assert.doesNotMatch(rpc, /stock_snapshot\s*<=\s*0/u, 'out of stock products remain consultable');
  assert.match(rpc, /ECOMMERCE_PRODUCT_SHARE_TEMPORARILY_UNAVAILABLE/u);
});

test('elegibilidad falla cerrada y no intenta clasificar farmacia mediante texto libre', () => {
  const eligibility = functionBlock(migration, 'create or replace function private.ecommerce_product_share_eligible(');
  assert.match(eligibility, /p_product\.is_published is not true/u);
  assert.match(eligibility, /p_product\.manual_available is not true/u);
  assert.match(eligibility, /coalesce\(p_product\.business_capability_status, ''\) not in/u);
  assert.match(eligibility, /p_product\.public_configuration_mode in \('requires_review', 'hidden_incompatible'\)/u);
  assert.match(eligibility, /p_product\.availability_source = 'unverified'/u);
  assert.match(eligibility, /private\.ecommerce_normalized_business_types\(p_product\.license_id\)/u);
  assert.match(eligibility, /'farmacia' = any\(v_business_types\)/u);
  assert.doesNotMatch(eligibility, /public_name|public_description|category_name/u);
  assert.match(eligibility, /private\.ecommerce_product_share_within_catalog_limit\(p_product\) is not true/u);
});

test('el rango para límite finito usa el mismo catálogo aunque haya incompatibles anteriores', () => {
  const rank = functionBlock(migration, 'create or replace function private.ecommerce_product_share_within_catalog_limit(');
  assert.match(rank, /pp\.portal_id = p_product\.portal_id/u);
  assert.match(rank, /pp\.license_id = p_product\.license_id/u);
  assert.match(rank, /pp\.deleted_at is null/u);
  assert.match(rank, /pp\.is_published is true/u);
  assert.match(rank, /pp\.business_capability_status in \('compatible', 'simple_override'\)/u);
  assert.match(rank, /pp\.public_configuration_mode not in \('requires_review', 'hidden_incompatible'\)/u);
  assert.match(rank, /\(pp\.display_order, pp\.public_name, pp\.id\)\s*<=\s*\(p_product\.display_order, p_product\.public_name, p_product\.id\)/u);
  assert.match(rank, /v_product_limit < 0 or v_public_rank <= v_product_limit/u);
  assert.doesNotMatch(rank, /pp\.is_available|pp\.manual_available/u, 'availability does not remove products from the public catalog rank');

  const rows = [
    { order: 1, name: 'A', id: '1', status: 'hidden_incompatible', mode: 'compatible' },
    { order: 2, name: 'B', id: '2', status: 'compatible', mode: 'requires_review' },
    { order: 3, name: 'C', id: '3', status: 'compatible', mode: 'compatible' },
    { order: 4, name: 'D', id: '4', status: 'simple_override', mode: 'simple_override', available: false },
  ];
  const publicRows = rows.filter((row) => (
    ['compatible', 'simple_override'].includes(row.status)
    && !['requires_review', 'hidden_incompatible'].includes(row.mode)
  ));
  const compare = (left, right) => left.order - right.order
    || left.name.localeCompare(right.name)
    || left.id.localeCompare(right.id);
  const target = publicRows.find((row) => row.id === '4');
  const targetRank = publicRows.filter((row) => compare(row, target) <= 0).length;
  const productLimit = 2;
  assert.equal(targetRank, 2);
  assert.equal(targetRank <= productLimit, true);
  assert.equal(publicRows.some((row) => row.available === false), true, 'out-of-stock products remain rankable');
});

test('el contrato administrativo conserva todas las claves y valores previos, añadiendo solo productSharing', () => {
  const prior = functionBlock(priorAdminPortal, 'create or replace function public.ecommerce_admin_get_portal(');
  const current = functionBlock(migration, 'create or replace function public.ecommerce_admin_get_portal(');
  const keys = (source) => Array.from(source.matchAll(/'([A-Za-z][A-Za-z0-9]*)'\s*,/gu), (match) => match[1]).sort();
  const previousKeys = keys(prior);
  const currentKeys = keys(current);
  assert.deepEqual(currentKeys.filter((key) => !previousKeys.includes(key)), ['productSharing']);
  assert.deepEqual(previousKeys.filter((key) => !currentKeys.includes(key)), []);
  assert.match(current, /'businessHours', coalesce\(\(v_features ->> 'ecommerce_business_hours'\)::boolean, true\)/u);
  assert.match(current, /'deliveryPickupSettings',[\s\S]*v_features ->> 'ecommerce_delivery_pickup_settings',[\s\S]*'basic'/u);
  assert.match(current, /'timezone', case/u);
  assert.ok(current.includes("'America/Mexico_City'"));
  assert.ok(current.includes('else v_portal.timezone'));
  assert.match(current, /'businessHoursEnabled', coalesce\(v_portal\.business_hours_enabled, false\)/u);
  assert.match(current, /'ordersPaused', coalesce\(v_portal\.orders_paused, false\)/u);
  assert.match(current, /'ordersPausedUntil', v_portal\.orders_paused_until/u);
  assert.match(current, /'ordersPauseReason', v_portal\.orders_pause_reason/u);
  assert.match(current, /'hours',[\s\S]*private\.ecommerce_portal_hours_jsonb\(v_portal\.id\)/u);
  assert.match(current, /'availability',[\s\S]*private\.ecommerce_evaluate_portal_availability\(v_portal, clock_timestamp\(\)\)/u);
  assert.match(migration, /revoke all on function public\.ecommerce_admin_get_portal\(text, text, text, text\)[\s\S]*grant execute on function public\.ecommerce_admin_get_portal\(text, text, text, text\)\s+to anon, authenticated, service_role/u);
});

test('funciones existentes conservan volatilidad y ACL; helpers quedan cerrados a los clientes públicos', () => {
  const portal = functionBlock(migration, 'create or replace function public.ecommerce_get_portal_by_slug_v2(');
  const adminProduct = functionBlock(migration, 'create or replace function private.ecommerce_admin_product_jsonb(');
  assert.doesNotMatch(portal, /language plpgsql\s+stable/u, 'portal payload remains VOLATILE because it evaluates clock time');
  assert.match(migration, /revoke all on function public\.ecommerce_get_portal_by_slug_v2\(text\)[\s\S]*grant execute on function public\.ecommerce_get_portal_by_slug_v2\(text\)\s+to anon, authenticated, service_role/u);
  assert.match(adminProduct, /language sql\s+stable\s+security definer/u);
  assert.match(migration, /revoke all on function private\.ecommerce_admin_product_jsonb\(public\.ecommerce_published_products\)[\s\S]*grant execute on function private\.ecommerce_admin_product_jsonb\(public\.ecommerce_published_products\)\s+to service_role/u);
  assert.match(migration, /revoke all on function private\.ecommerce_product_share_within_catalog_limit\(public\.ecommerce_published_products\)[\s\S]*grant execute on function private\.ecommerce_product_share_within_catalog_limit\(public\.ecommerce_published_products\)\s+to service_role/u);
  assert.match(migration, /revoke all on function private\.ecommerce_product_share_revision\(public\.ecommerce_published_products\)[\s\S]*grant execute on function private\.ecommerce_product_share_revision\(public\.ecommerce_published_products\)\s+to service_role/u);
});

test('contratos públicos y administrativos preservan proyecciones y sesión de personal', () => {
  assert.match(migration, /create or replace function public\.ecommerce_get_catalog_with_sharing\(/u);
  assert.match(migration, /public\.ecommerce_get_catalog\(p_slug, p_limit, p_offset, p_catalog_revision\)/u);
  assert.match(migration, /create or replace function public\.ecommerce_admin_get_portal\([\s\S]*p_staff_session_token text/u);
  assert.match(migration, /private\.ecommerce_admin_authorize_v2\([\s\S]*p_staff_session_token := p_staff_session_token/u);
  assert.match(migration, /'productSharing', private\.ecommerce_product_sharing_enabled\(v_license_id\)/u);
  assert.match(migration, /'sharingAvailable',[\s\S]*private\.ecommerce_product_share_eligible\(p_product\)/u);
  assert.match(migration, /'shareRevision', private\.ecommerce_product_share_revision\(p_product\)/u);
  assert.match(migration, /'shareRevision', case[\s\S]*private\.ecommerce_product_share_revision\(pp\)/u);
  assert.match(migration, /portal\.name,[\s\S]*portal\.logo_url,[\s\S]*portal\.theme ->> 'primaryColor',[\s\S]*portal\.theme ->> 'secondaryColor',[\s\S]*portal\.theme ->> 'cornerStyle'/u);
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
