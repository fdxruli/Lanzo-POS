import { describe, expect, it } from 'vitest';
import { laboratorySnapshotForReport, snapshotSaleItemsWithLaboratory } from '../laboratorySaleSnapshot';

describe('laboratory sale snapshots', () => {
  it('captures canonical identity and name for new sale lines without mutating source items', () => {
    const sourceItem = { parentId: 'product-1', name: 'Medicamento', quantity: 2 };
    const result = snapshotSaleItemsWithLaboratory([sourceItem], new Map([
      ['product-1', { id: 'product-1', laboratoryId: 'lab-canonical', laboratory: 'Texto antiguo' }]
    ]), [{ id: 'lab-canonical', name: 'Laboratorio actual', clientIds: ['lab-local'] }]);

    expect(sourceItem).not.toHaveProperty('laboratoryIdSnapshot');
    expect(result[0]).toMatchObject({
      laboratoryIdSnapshot: 'lab-canonical',
      laboratoryNameSnapshot: 'Laboratorio actual',
      laboratorySnapshotSource: 'canonical_catalog'
    });
  });

  it('labels legacy text and missing identity without inventing a canonical reference', () => {
    const result = snapshotSaleItemsWithLaboratory([
      { id: 'legacy', laboratory: 'Lab. Anterior' },
      { id: 'unknown' }
    ]);

    expect(result[0]).toMatchObject({
      laboratoryIdSnapshot: null,
      laboratoryNameSnapshot: 'Lab. Anterior',
      laboratorySnapshotSource: 'legacy_text'
    });
    expect(result[1]).toMatchObject({
      laboratoryIdSnapshot: null,
      laboratoryNameSnapshot: null,
      laboratorySnapshotSource: 'unknown'
    });
    expect(laboratorySnapshotForReport({ laboratory_id_snapshot: null })).toMatchObject({
      id: null, name: null, source: 'unknown'
    });
  });
});
