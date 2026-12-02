import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { normalizeLaboratoryNameKey, matchesLaboratoryIdentity, canRewriteLaboratoryDependency } from '../../src/services/pharmacy/laboratoryCatalog.js';

const fixtures = [
  [
    "  LAB.   Pisa  ",
    "pisa"
  ],
  [
    "Laboratorio PISA",
    "pisa"
  ],
  [
    "Laboratorios Biomep",
    "biomep"
  ],
  [
    "Lab Loeffler",
    "loeffler"
  ],
  [
    "Laboratorios",
    "laboratorios"
  ],
  [
    "Lab.",
    "lab."
  ],
  [
    "Laboratorial Pisa",
    "laboratorial pisa"
  ],
  [
    "Lab.Pisa",
    "lab.pisa"
  ],
  [
    " LAB.\t  ÁÑ ",
    "áñ"
  ],
  [
    "Lab. A-B",
    "a-b"
  ],
  [
    "Lab. A B",
    "a b"
  ],
  [
    "﻿  ",
    ""
  ],
  [
    null,
    ""
  ]
];
test('F02 normalizes only equivalent complete laboratory prefixes, whitespace and case', () => {
  for (const [value, expected] of fixtures) assert.equal(normalizeLaboratoryNameKey(value), expected);
  assert.notEqual(normalizeLaboratoryNameKey('Pisa A'), normalizeLaboratoryNameKey('Pisa B'));
});

const migration = await readFile(new URL('../../supabase/migrations/20261202172800_pharmacy_catalog_f02_laboratories.sql', import.meta.url), 'utf8');
test('F02 migration is additive and guards tenant identity and original product data', () => {
  assert.match(migration, /unique \(license_id, name_key\)/u);
  assert.match(migration, /foreign key \(license_id, laboratory_id\)/u);
  assert.match(migration, /references public\.pos_laboratories \(license_id, id\)/u);
  assert.match(migration, /enable row level security/u);
  assert.match(migration, /revoke all on public\.pos_laboratories from public, anon, authenticated, service_role/u);
  assert.match(migration, /PHARMACY_F02_BACKFILL_CONCILIATION_FAILED/u);
  assert.match(migration, /PHARMACY_LABORATORY_ARCHIVED/u);
  assert.doesNotMatch(migration, /disable trigger|drop column|drop table/i);
});

test('F02 introduces explicit laboratory mutations and opt-in snapshot/delta without dropping F01 endpoints', () => {
  assert.match(migration, /private\.assert_product_actor_authority\(v_context\)/u);
  assert.match(migration, /pos_upsert_laboratory_v1/u);
  assert.match(migration, /PHARMACY_LABORATORY_NAME_CONFLICT/u);
  assert.match(migration, /pos_pull_product_catalog_snapshot_v4/u);
  assert.match(migration, /pos_pull_product_catalog_changes_v2/u);
  assert.match(migration, /pharmacy_laboratory_catalog_v1/u);
  assert.match(migration, /private\.pos_sync_safe_frontier_v1\(v_license_id\)/u);
  assert.match(migration, /p_product \? 'laboratory_id'/u);
  assert.doesNotMatch(migration, /drop function[^;]*pos_pull_product_catalog_snapshot_v[23]/iu);
});

test('F02 filters by canonical identity across renames and alias resolution', () => {
  const lab = { id: 'lab-1', name: 'Nuevo nombre', clientIds: ['local-1'] };
  assert.equal(matchesLaboratoryIdentity({ laboratoryId: 'lab-1', laboratory: 'Nombre anterior' }, 'lab-1', lab), true);
  assert.equal(matchesLaboratoryIdentity({ laboratoryId: 'lab-2', laboratory: 'Nuevo nombre' }, 'lab-1', lab), false);
  assert.equal(matchesLaboratoryIdentity({ laboratoryId: 'local-1' }, 'lab-1', lab), true);
  assert.equal(matchesLaboratoryIdentity({ laboratory_id: 'lab-1' }, 'local-1', lab), true);
  assert.equal(matchesLaboratoryIdentity({ laboratory: 'LAB. Nuevo nombre' }, 'lab-1', lab), true);
  assert.equal(matchesLaboratoryIdentity({ laboratory: 'Nombre anterior' }, 'lab-1', lab), false);
  assert.equal(matchesLaboratoryIdentity({ laboratory: 'Nuevo nombre' }, 'lab-1', null), false);
});

test('F02 only rewrites never-claimed laboratory dependencies', () => {
  const row = { status: 'pending', attempts: 0 };
  assert.equal(canRewriteLaboratoryDependency(row), true);
  assert.equal(canRewriteLaboratoryDependency({ ...row, claimedAt: '2026-12-02T00:00:00Z' }), false);
  assert.equal(canRewriteLaboratoryDependency({ ...row, claimToken: 'claim' }), false);
  assert.equal(canRewriteLaboratoryDependency({ ...row, attempts: 1 }), false);
  assert.equal(canRewriteLaboratoryDependency({ ...row, status: 'processing' }), false);
  assert.equal(canRewriteLaboratoryDependency({ ...row, status: 'failed' }), false);
  assert.equal(canRewriteLaboratoryDependency({ ...row, attempts: undefined }), false);
});
