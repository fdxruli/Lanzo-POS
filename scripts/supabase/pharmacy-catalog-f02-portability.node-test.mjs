import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRestoredLaboratories, laboratoryCsvRow, productWithLaboratoryCsv, planLaboratoryImports, applyImportedLaboratory } from '../../src/services/backup/laboratoryPortability.js';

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

test('transfer remaps source laboratory IDs by destination identity, without carrying authority', async () => {
  const result = await planLaboratoryImports({
    sourceRows: [{ id: 'origin', name: 'LAB. Pisa', nameKey: 'pisa', businessKey: 'source', serverVersion: 5 }],
    existingRows: [{ id: 'dest', name: 'Pisa', nameKey: 'pisa', businessKey: 'destination', isActive: true }],
    products: [{ key: 'p', source: { laboratoryId: 'origin', laboratory: 'Nombre previo' } }],
    businessKey: 'destination', idFactory: async key => 'new-' + key
  });
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.creates.length, 0);
  assert.deepEqual(result.assignments.get('p'), { laboratoryId: 'dest', laboratory: 'Pisa' });
});

test('CSV creates one destination-scoped identity for equivalent names', async () => {
  const result = await planLaboratoryImports({
    products: [{ key: 'p1', source: { laboratory: 'Laboratorio Pisa' } }, { key: 'p2', source: { laboratory: 'PISA' } }],
    businessKey: 'dest', idFactory: async key => 'dest-' + key
  });
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.creates.length, 1);
  assert.equal(result.creates[0].businessKey, 'dest');
  assert.equal(result.creates[0].syncStatus, 'local');
  assert.equal(result.assignments.get('p1').laboratoryId, result.assignments.get('p2').laboratoryId);
  assert.equal(applyImportedLaboratory({ id: 'p', laboratory_id: 'old' }, result.assignments.get('p1')).laboratory_id, 'dest-pisa');
});

test('transfer and CSV fail closed on unknown source IDs and archived destination', async () => {
  const result = await planLaboratoryImports({
    products: [{ key: 'p1', source: { laboratoryId: 'unknown', laboratory: 'Pisa' } },
      { key: 'p2', source: { csvLaboratoryId: true } }, { key: 'p3', source: { laboratory: 'Pisa' } }],
    existingRows: [{ id: 'dest', name: 'Pisa', isActive: false }],
    businessKey: 'dest', idFactory: async key => 'dest-' + key
  });
  assert.deepEqual(result.conflicts.map(row => row.code), [
    'SOURCE_LABORATORY_REFERENCE_MISSING', 'CSV_LABORATORY_NAME_REQUIRED', 'DESTINATION_LABORATORY_ARCHIVED'
  ]);
  assert.equal(result.assignments.size, 0);
});
