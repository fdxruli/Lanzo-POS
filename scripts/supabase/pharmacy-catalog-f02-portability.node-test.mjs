import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRestoredLaboratories, laboratoryCsvRow, productWithLaboratoryCsv } from '../../src/services/backup/laboratoryPortability.js';

test('legacy restore links active and deleted products without changing original names', () => {
  const result = prepareRestoredLaboratories({
    products: [{ id: 'p1', laboratory: 'LAB. Pisa' }, { id: 'p2', laboratorio: 'PISA' }],
    deletedProducts: [{ id: 'p3', laboratory: 'Laboratorios Pisa' }],
    sourceDatabaseName: 'source', targetDatabaseName: 'target', idFactory: () => 'lab-new'
  });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].businessKey, 'target');
  assert.equal(result.products[0].laboratory, 'LAB. Pisa');
  assert.equal(result.products[1].laboratorio, 'PISA');
  assert.equal(result.products[0].laboratoryId, 'lab-new');
  assert.equal(result.products[1].laboratoryId, 'lab-new');
  assert.equal(result.deletedProducts[0].laboratoryId, 'lab-new');
});

test('same-tenant restore preserves canonical identities and archived references', () => {
  const result = prepareRestoredLaboratories({
    rows: [{ id: 'lab', businessKey: 'source', name: 'Pisa', nameKey: 'pisa', isActive: false, clientIds: ['local'] }],
    products: [{ id: 'p', laboratoryId: 'local', laboratory: 'Original' }],
    sourceDatabaseName: 'source', targetDatabaseName: 'target'
  });
  assert.equal(result.rows[0].businessKey, 'target');
  assert.equal(result.rows[0].isActive, false);
  assert.equal(result.products[0].laboratoryId, 'lab');
  assert.equal(result.products[0].laboratory, 'Original');
  assert.equal(result.created, 0);
});

test('restore rejects missing references instead of inventing an association', () => {
  assert.throws(() => prepareRestoredLaboratories({
    products: [{ id: 'p', laboratoryId: 'missing', laboratory: 'Pisa' }],
    targetDatabaseName: 'target'
  }), /BACKUP_LABORATORY_REFERENCE_MISSING/);
});

test('CSV preserves current name and does not expose catalog tenant keys', () => {
  const row = { id: 'lab', name: 'Nuevo', nameKey: 'nuevo', businessKey: 'private', pendingOperationId: 'private' };
  assert.equal(productWithLaboratoryCsv({ id: 'p', laboratoryId: 'lab', laboratory: 'Anterior' }, [row]).laboratory, 'Nuevo');
  assert.equal(productWithLaboratoryCsv({ id: 'p', laboratorio: 'Legacy' }).laboratory, 'Legacy');
  assert.equal(laboratoryCsvRow(row).businessKey, undefined);
  assert.equal(laboratoryCsvRow(row).pendingOperationId, undefined);
});
