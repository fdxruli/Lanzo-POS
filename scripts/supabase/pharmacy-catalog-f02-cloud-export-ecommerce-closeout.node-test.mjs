import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const closeoutMigration = await readFile(new URL('../../supabase/migrations/20261204120000_pharmacy_catalog_f02_cloud_export_ecommerce_closeout.sql', import.meta.url), 'utf8');
const strictV2Migration = await readFile(new URL('../../supabase/migrations/20260715222335_ecom_products_model_1_1_revision_idempotency.sql', import.meta.url), 'utf8');
const portabilityService = await readFile(new URL('../../src/services/backup/portableDataTransfer.js', import.meta.url), 'utf8');
const catalogSyncService = await readFile(new URL('../../src/services/ecommerce/ecommerceCatalogSyncServiceBase.js', import.meta.url), 'utf8');

test('Cloud sale export is category-gated, complete-snapshot based, paginated and fail-closed', () => {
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

test('catalog service versions product and dependency revisions together and bounds automatic retries', () => {
  assert.match(catalogSyncService, /const MAX_AUTOMATIC_RETRIES = RETRY_BACKOFF_MS\.length/u);
  assert.match(catalogSyncService, /retryAttempt >= MAX_AUTOMATIC_RETRIES/u);
  assert.match(catalogSyncService, /String\(reason\)\.startsWith\('retry-backoff'\)/u);
  assert.match(catalogSyncService, /return `version:\$\{normalizedTotal\}`/u);
  assert.match(catalogSyncService, /ECOMMERCE_CATALOG_LABORATORY_NOT_CONFIRMED/u);
});

test('closeout strips pharmacyDetails before the strict v2 validator and writes only accepted rows', () => {
  assert.match(strictV2Migration, /item\s*-\s*array\[[\s\S]*?<>\s*'\{\}'::jsonb/u);
  assert.ok(closeoutMigration.includes("v_anchor := '''wholesaleWarnings'']';"));
  assert.ok(closeoutMigration.includes("'''wholesaleWarnings'',''pharmacyDetails'',''pharmacyDetailsOnly'']'"));
  assert.match(closeoutMigration, /PHARMACY_F02_PHARMACY_ONLY_CONTEXT_INVALID/u);
  assert.match(closeoutMigration, /jsonb_typeof\(v_projection->''pharmacyDetails''\) is distinct from ''object''/u);
  assert.match(closeoutMigration, /PHARMACY_F02_PHARMACY_ONLY_COMMERCIAL_ANCHOR_INVALID/u);
  assert.match(closeoutMigration, /not coalesce\(\(v_projection->>''pharmacyDetailsOnly''\)::boolean,false\)/u);
  assert.match(closeoutMigration, /accepted_result->>''status'' in \(''updated'',''idempotent''\)/u);
  assert.match(closeoutMigration, /and not \(accepted_result \? ''code''\)/u);
  assert.match(closeoutMigration, /PHARMACY_F02_ACCEPTED_PROJECTION_ANCHOR_INVALID/u);
});

test('pharmacy details participate in public cache revision without public scope expansion', () => {
  assert.match(closeoutMigration, /ecommerce_product_public_signature\(public\.ecommerce_published_products\)/u);
  assert.match(closeoutMigration, /''pharmacy'', p_product\.pharmacy_details/u);
  assert.match(closeoutMigration, /PHARMACY_F02_PUBLIC_SIGNATURE_ANCHOR_INVALID/u);
  assert.doesNotMatch(closeoutMigration, /update\s+public\.ecommerce_published_products\s+set/iu);
  assert.doesNotMatch(closeoutMigration, /create\s+table|drop\s+table|delete\s+from|truncate/iu);
});
