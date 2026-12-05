import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const closeoutMigration = await readFile(new URL('../../supabase/migrations/20261204120000_pharmacy_catalog_f02_cloud_export_ecommerce_closeout.sql', import.meta.url), 'utf8');
const portabilityService = await readFile(new URL('../../src/services/backup/portableDataTransfer.js', import.meta.url), 'utf8');
const catalogSyncService = await readFile(new URL('../../src/services/ecommerce/ecommerceCatalogSyncService.js', import.meta.url), 'utf8');
const catalogSyncBase = await readFile(new URL('../../src/services/ecommerce/ecommerceCatalogSyncServiceBase.js', import.meta.url), 'utf8');

test('Cloud sale export remains category-gated, paginated, and fail-closed', () => {
  assert.match(portabilityService, /selectedTableNames\.includes\('sales'\)/u);
  assert.match(portabilityService, /repository = salesCloudRepository/u);
  assert.match(portabilityService, /repository\.pullSalesSnapshot/u);
  assert.match(portabilityService, /validateSaleRecoveryPage/u);
  assert.match(portabilityService, /snapshotReferenceChangeSeq/u);
  assert.match(portabilityService, /DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED/u);
  assert.match(portabilityService, /recordsByTable\.sales\s*=\s*merged\.sales/u);
  assert.match(portabilityService, /recordsByTable\.deleted_sales\s*=\s*merged\.deletedSales/u);
  assert.match(portabilityService, /cloudDeletedSales = includeDeletedSales/u);
  assert.match(portabilityService, /deduplicatedDeletedArchives/u);
  assert.match(portabilityService, /status:\s*'partial'/u);
  assert.doesNotMatch(portabilityService, /db\.table\(STORES\.SALES\)\.bulkPut/u);
});

test('catalog revisions do not synthesize order by adding independent revisions', () => {
  assert.match(catalogSyncBase, /const normalizePharmacySourceRevision/u);
  assert.match(catalogSyncBase, /productRevision: normalizeCanonicalRecordRevision\(product\)/u);
  assert.match(catalogSyncBase, /laboratoryRevision: laboratory \? normalizeCanonicalRecordRevision\(laboratory\) : null/u);
  assert.match(catalogSyncBase, /pharmacyBusiness\s*\? normalizeCanonicalRecordRevision\(sourceRevisionProduct\)/u);
  assert.doesNotMatch(catalogSyncBase, /normalizedTotal|reduce\(\(sum/u);
  assert.match(catalogSyncBase, /const MAX_AUTOMATIC_RETRIES = RETRY_BACKOFF_MS\.length/u);
  assert.match(catalogSyncBase, /retryAttempt >= MAX_AUTOMATIC_RETRIES/u);
  assert.match(catalogSyncBase, /String\(reason\)\.startsWith\('retry-backoff'\)/u);
});

test('closeout keeps normal commerce fields and gates pharmacy writes on live Cloud source', () => {
  assert.doesNotMatch(catalogSyncBase, /pharmacyDetailsOnly/u);
  assert.match(catalogSyncBase, /sourceAvailable: statusToSourceAvailability\(evaluation\.status\)/u);
  assert.match(catalogSyncBase, /stockSnapshot: hasConfirmedStock \? Math\.max/u);
  assert.match(catalogSyncBase, /configuration,\s*configurationSourceRevision/u);
  assert.match(closeoutMigration, /ecommerce_f02_pharmacy_projection_is_current_v1/u);
  assert.match(closeoutMigration, /ecommerce_f02_product_revision_is_current_v1/u);
  assert.match(closeoutMigration, /p_projection->>'publishedProductId' is distinct from v_published\.id::text/u);
  assert.match(closeoutMigration, /p_projection->>'localProductRef' is distinct from v_published\.local_product_ref::text/u);
  assert.match(closeoutMigration, /p_projection->'pharmacySourceRevision' is distinct from v_expected_pharmacy_revision/u);
  assert.match(closeoutMigration, /v_details->>'laboratory' is distinct from v_laboratory\.name/u);
  assert.match(closeoutMigration, /p\.deleted_at is null/u);
  assert.match(closeoutMigration, /current_setting\(''lanzo\.ecommerce_f02_current_product_revisions''/u);
  assert.match(closeoutMigration, /jsonb_object_agg\(pp\.id::text, original\.value->''pharmacySourceRevision''->>''productRevision''\)/u);
  assert.match(closeoutMigration, /source_revision_kind in \(''version'',''timestamp''\)/u);
  assert.doesNotMatch(closeoutMigration, /ECOMMERCE_PHARMACY_PROJECTION_STALE/u);
  assert.match(closeoutMigration, /then continue; end if;/u);
  assert.match(closeoutMigration, /v_result_item->>''status'' in \(''updated'',''idempotent''\)/u);
  assert.match(closeoutMigration, /if private\.ecommerce_f02_pharmacy_projection_is_current_v1\(/u);
});

test('closeout strips pharmacy fields from each legacy v2 projection and tenant-scopes v3', () => {
  assert.ok(closeoutMigration.includes("v_anchor := '''wholesaleWarnings'']';"));
  assert.ok(closeoutMigration.includes("'''wholesaleWarnings'',''pharmacyDetails'',''pharmacyDetailsOnly'',''pharmacySourceRevision'']'"));
  assert.match(closeoutMigration, /private\.ecommerce_admin_authorize_v2/u);
  assert.match(closeoutMigration, /current_product\.license_id = v_license_id/u);
  assert.match(closeoutMigration, /license_id=v_license_id and public_configuration_mode/u);
  assert.match(closeoutMigration, /pp\.license_id = v_license_id/u);
});

test('public cache signature routes through the pharmacy-aware public projection', () => {
  assert.match(closeoutMigration, /ecommerce_product_public_jsonb\(public\.ecommerce_published_products,boolean\)/u);
  assert.match(closeoutMigration, /''pharmacy'', p_product\.pharmacy_details/u);
  assert.match(closeoutMigration, /ecommerce_product_public_signature\(public\.ecommerce_published_products\)/u);
  assert.match(closeoutMigration, /private\.ecommerce_product_public_jsonb\('/u);
  assert.doesNotMatch(closeoutMigration, /update\s+public\.ecommerce_published_products\s+set/iu);
  assert.doesNotMatch(closeoutMigration, /create\s+table|drop\s+table|delete\s+from|truncate/iu);
});
