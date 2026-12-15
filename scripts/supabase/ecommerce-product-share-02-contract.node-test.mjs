import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const migrationPath = join(
  repoRoot,
  'supabase/migrations/20261215040000_ecom_product_share_02.sql'
);
const migration = readFileSync(migrationPath, 'utf8');
const originalMigration = readFileSync(
  join(repoRoot, 'supabase/migrations/20261214220000_ecom_product_share_01.sql'),
  'utf8'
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

const eligibility = definition('private.ecommerce_product_share_eligible');
const promotionState = definition('private.ecommerce_product_share_promotion_state');
const classification = definition('private.ecommerce_product_share_pharmacy_classification_state');
const fingerprint = definition('private.ecommerce_product_share_promotion_fingerprint');
const reviewRpc = definition('public.ecommerce_admin_set_product_share_promotion_eligibility');
const sourceTrigger = definition('private.ecommerce_product_share_source_change_revision');
const publicationTrigger = definition('private.ecommerce_product_share_publication_change_revision');
const revisionProjection = definition('private.ecommerce_product_share_promotion_revision');

test('preserves general PRO eligibility and applies a per-product pharmacy gate', () => {
  assert.match(eligibility, /ecommerce_product_sharing_enabled\s*\(p_product\.license_id\)/iu);
  assert.match(eligibility, /'farmacia'\s*=\s*any\s*\(v_business_types\)/iu);
  assert.match(eligibility, /ecommerce_product_share_promotion_state\s*\(p_product\)\s*=\s*'approved'/iu);
  assert.doesNotMatch(eligibility, /'farmacia'\s*=\s*any\s*\(v_business_types\)[\s\S]{0,120}?return\s+false/iu);
  for (const existingGate of [
    'p_product.is_published is not true',
    'p_product.manual_available is not true',
    'ecommerce_product_share_within_catalog_limit(p_product) is not true'
  ]) assert.ok(eligibility.includes(existingGate), `missing existing gate ${existingGate}`);
});

test('requires a current active source linked by exact ID and license', () => {
  assert.match(promotionState, /p_product\.source_type\s+is distinct from\s+'local_snapshot'/iu);
  assert.match(promotionState, /source\.id\s*=\s*p_product\.local_product_ref/iu);
  assert.match(promotionState, /source\.license_id\s*=\s*p_product\.license_id/iu);
  assert.match(promotionState, /v_source\.deleted_at\s+is not null or v_source\.is_active is not true/iu);
  assert.match(promotionState, /v_source_count\s+<>\s+1/iu);
  assert.match(promotionState, /portal\.id\s*=\s*p_product\.portal_id[\s\S]*?portal\.license_id\s*=\s*p_product\.license_id/iu);
});

test('blocks prescription, controlled, antibiotic, pending, unknown, and contradictory classifications', () => {
  assert.match(classification, /v_status\s+is distinct from\s+'confirmed'[\s\S]*?classification_pending/iu);
  assert.match(classification, /v_fraction in \('I', 'II', 'III', 'IV'\)[\s\S]*?prescription_restricted/iu);
  assert.match(classification, /v_fraction not in \('V', 'VI'\)[\s\S]*?classification_unknown/iu);
  assert.match(classification, /v_antibiotic\s*=\s*'true'/iu);
  assert.match(classification, /p_source\.requires_prescription\s+is distinct from\s+false/iu);
  assert.match(classification, /p_source\.prescription_type\s+is distinct from\s+'otc'/iu);
  assert.match(classification, /v_fraction is not null or v_antibiotic = 'true'[\s\S]*?classification_contradictory/iu);
});

test('binds each owner attestation to the current public listing and sanitary source', () => {
  for (const field of [
    'p_product.id', 'p_product.portal_id', 'p_product.license_id', 'p_product.local_product_ref',
    'p_product.public_name', 'p_product.public_description', 'p_product.category_name',
    'p_product.price', 'p_product.currency', 'p_product.image_url', 'p_product.options', 'p_source.metadata -> \'pharmacy\'',
    'p_source.prescription_type', 'p_source.requires_prescription'
  ]) assert.ok(fingerprint.includes(field), `fingerprint omits ${field}`);
  assert.match(promotionState, /v_saved_fingerprint\s+is distinct from\s+private\.ecommerce_product_share_promotion_fingerprint\s*\(p_product, v_source\)/iu);
  assert.match(migration, /reviewed_by_device_id uuid null/iu);
  assert.doesNotMatch(migration.match(/create table if not exists private\.ecommerce_product_share_promotion_reviews\s*\(([\s\S]*?)\);/iu)?.[1] || '', /metadata|prescription|fraction|pharmacy/iu);
});

test('keeps the public admin review mutation administrator-only and explicit', () => {
  assert.match(reviewRpc, /ecommerce_admin_authorize_v2\s*\([\s\S]*?ecommerce_admin_set_product_share_promotion_eligibility/iu);
  assert.match(reviewRpc, /device_role'\s+is distinct from\s+'admin'/iu);
  assert.match(reviewRpc, /p_confirm_public_advertising\s+is not true/iu);
  assert.match(reviewRpc, /ecommerce_product_sharing_enabled\s*\(v_license_id\)/iu);
  assert.match(reviewRpc, /for share;[\s\S]*?ecommerce_product_share_pharmacy_classification_state\s*\(v_source\)[\s\S]*?distinct from 'candidate'/iu);
  assert.match(migration, /revoke all on table private\.ecommerce_product_share_promotion_reviews[\s\S]*?from public, anon, authenticated, service_role/iu);
  assert.match(migration, /revoke all on function public\.ecommerce_admin_set_product_share_promotion_eligibility\([\s\S]*?from public, anon, authenticated/iu);
  assert.match(migration, /grant execute on function public\.ecommerce_admin_set_product_share_promotion_eligibility\([\s\S]*?to anon, authenticated, service_role/iu);
});

test('persists review invalidation on relevant source and published-content changes', () => {
  assert.match(sourceTrigger, /old\.metadata -> 'pharmacy' is not distinct from new\.metadata -> 'pharmacy'/iu);
  assert.match(sourceTrigger, /review_revision\s*=\s*excluded\.review_revision[\s\S]*?is_approved\s*=\s*false[\s\S]*?promotion_fingerprint\s*=\s*null/iu);
  assert.match(sourceTrigger, /'farmacia' = any\(private\.ecommerce_normalized_business_types\(published\.license_id\)\)/iu);
  assert.match(publicationTrigger, /old\.public_description is distinct from new\.public_description/iu);
  assert.match(publicationTrigger, /old\.local_product_ref is distinct from new\.local_product_ref/iu);
  assert.match(publicationTrigger, /old\.options is distinct from new\.options/iu);
  assert.doesNotMatch(publicationTrigger, /stock_snapshot|old\.updated_at|new\.updated_at|last_synced_at/iu);
  assert.match(sourceTrigger, /set catalog_revision = portal\.catalog_revision \+ 1/iu);
  assert.match(reviewRpc, /set catalog_revision = portal\.catalog_revision \+ 1/iu);
  assert.match(migration, /after update of id, license_id, is_active, deleted_at, metadata, prescription_type, requires_prescription\s+or delete on public\.pos_products/iu);
});

test('uses a current opaque revision for approval and lets revocation work without one', () => {
  assert.match(migration, /p_expected_promotion_revision text default null/iu);
  assert.match(reviewRpc, /published\.id = p_published_product_id[\s\S]*?for update/iu);
  assert.match(reviewRpc, /for share;[\s\S]*?p_expected_promotion_revision is distinct from v_current_revision/iu);
  assert.match(reviewRpc, /ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE/iu);
  assert.match(reviewRpc, /if p_eligible is false then[\s\S]*?review_revision,[\s\S]*?gen_random_uuid\(\)::text/iu);
  assert.match(revisionProjection, /'r:' \|\| v_review_revision \|\| ':' \|\| v_fingerprint/iu);
  assert.match(revisionProjection, /'fp:' \|\| private\.ecommerce_product_share_promotion_fingerprint/iu);
  assert.match(reviewRpc, /'r:' \|\| v_saved_revision \|\| ':' \|\| v_fingerprint/iu);
  assert.match(migration, /'sharePromotionRevision',[\s\S]*?private\.ecommerce_product_share_promotion_revision\(p_product\)/iu);
  assert.doesNotMatch(migration, /private\.ecommerce_product_public_jsonb[\s\S]{0,300}sharePromotionRevision/iu);
});

test('keeps the PostgreSQL 17 projection-anchor check executable and metadata-safe', () => {
  assert.doesNotMatch(migration, /pg_catalog\.strrpos\s*\(/iu);
  assert.match(migration, /pg_catalog\.cardinality\(pg_catalog\.string_to_array\(v_definition, v_anchor\)\) <> 2/iu);
  assert.match(migration, /v_after\.proacl is distinct from v_before\.proacl/iu);
  assert.match(migration, /v_after\.provolatile is distinct from v_before\.provolatile/iu);
  assert.match(migration, /v_after\.proconfig is distinct from v_before\.proconfig/iu);
  assert.match(migration, /ECOMMERCE_PRODUCT_SHARE_ADMIN_PROJECTION_ATTRIBUTES_CHANGED/iu);
});

test('keeps one Supabase policy across admin, public catalog, and individual product RPCs', () => {
  assert.match(originalMigration, /private\.ecommerce_product_share_eligible\s*\(pp\)/iu);
  assert.match(originalMigration, /private\.ecommerce_product_share_eligible\s*\(v_product\)/iu);
  assert.match(migration, /'sharingAvailable',[\s\S]*?private\.ecommerce_product_share_eligible\(p_product\)[\s\S]*?'sharePromotionState'/iu);
  assert.match(originalMigration, /'sharingAvailable',[\s\S]*?private\.ecommerce_product_share_eligible\(p_product\)/iu);
  assert.doesNotMatch(migration, /private\.ecommerce_product_public_jsonb\s*\([^)]*\)[\s\S]{0,200}sharePromotionState/iu);
  assert.match(migration, /'sharePromotionState',[\s\S]*?private\.ecommerce_product_share_promotion_state\(p_product\)/iu);
});

test('is incremental and does not rewrite the applied migration or real product data', () => {
  assert.match(migration, /^(?:--[^\n]*\n|\s)*begin;/iu);
  assert.match(migration.trimEnd(), /commit;$/iu);
  assert.doesNotMatch(migration, /(?:insert|update|delete|truncate)\s+public\.(?:licenses|pos_products)\b/iu);
  assert.doesNotMatch(migration, /alter\s+table\s+public\.pos_products\s+add/iu);
  assert.match(migration, /create table if not exists private\.ecommerce_product_share_promotion_reviews/iu);
});
