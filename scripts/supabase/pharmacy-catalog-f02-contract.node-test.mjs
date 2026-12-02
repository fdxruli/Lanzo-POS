import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { normalizeLaboratoryNameKey } from '../../src/services/pharmacy/laboratoryCatalog.js';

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
