import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SPEC } from './loy-fix-r2-overlay.mjs';
import { SPEC as HISTORICAL } from './loy-release-614-overlay.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const migrationName = '20261203213000_loy_fix_r2_financial_legacy_compat.sql';
const f02MigrationName = '20261203195717_pharmacy_catalog_f02_labs.sql';

test('pins the reconciled live version-set baseline and preserves the applied F02 SQL bytes', () => {
  assert.equal(SPEC.count, 380);
  assert.equal(SPEC.last, '20261203195717');
  assert.equal(SPEC.versionHash, 'bddef9a6ca86eab8b5e9ed6bee392ae7ba4c586a52f83e6b5ec18dba6f35b624');
  assert.deepEqual(SPEC.remoteOnly, HISTORICAL.remoteOnly);
  assert.ok(!SPEC.remoteOnly.some(row => row.version === '20261203195717'));
  assert.equal(sha256(fs.readFileSync(path.join(repoRoot, 'supabase/migrations', f02MigrationName))),
    '79a00aa50abd6fd7d0e0646cbda299c4276902ada38f202947a026c263f53f76');
  assert.deepEqual(Object.keys(SPEC.candidates), [migrationName]);
  assert.equal(sha256(fs.readFileSync(path.join(repoRoot, 'supabase/migrations', migrationName))), SPEC.candidates[migrationName]);
});

test('registers only the R2 overlay release path and its focused baseline check', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/supabase-production-migrations.yml'), 'utf8');
  assert.match(workflow, /loy_fix_r2/);
  assert.match(workflow, /loy-fix-r2-overlay\.mjs/);
  assert.match(workflow, /loy-fix-r2-overlay\.node-test\.mjs/);
});
