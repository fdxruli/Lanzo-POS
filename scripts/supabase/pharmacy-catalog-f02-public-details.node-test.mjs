import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const vite = await createServer({
  configFile: false,
  root: repoRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent'
});
test.after(async () => vite.close());

const { normalizePublicPharmacyDetails } = await vite.ssrLoadModule(
  '/src/services/ecommerce/ecommercePublicPharmacyDetails.js'
);

test('public pharmacy details are optional for existing contracts', () => {
  for (const value of [undefined, null, [], {}, 'Pisa']) assert.equal(normalizePublicPharmacyDetails(value), null);
});

test('public details expose only explicit bounded display fields', () => {
  const value = { laboratory: ' Pisa ', activeSubstance: 'Paracetamol', concentration: '500 mg',
    dosageForm: 'Tableta', presentation: 'Caja', laboratoryId: 'private', licenseId: 'private',
    supplier: 'private', metadata: { sensitive: true }, stock: 100, sanitaryRegistration: 'private' };
  assert.deepEqual(normalizePublicPharmacyDetails(value), { laboratory: 'Pisa', activeSubstance: 'Paracetamol',
    concentration: '500 mg', dosageForm: 'Tableta', presentation: 'Caja' });
});

test('invalid values do not become fabricated descriptions', () => {
  assert.deepEqual(normalizePublicPharmacyDetails({ laboratory: 'P'.repeat(200), dosageForm: { value: 'Tableta' },
    presentation: ' ', concentration: 500 }), { laboratory: 'P'.repeat(160) });
});
