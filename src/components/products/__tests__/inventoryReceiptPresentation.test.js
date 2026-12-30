import { describe, expect, it } from 'vitest';
import { getInventoryReceiptProvenanceLabel } from '../inventoryReceiptPresentation';

describe('inventory receipt provenance presentation', () => {
  it.each([
    [{ syncDisposition: 'local_only', synced: true }, 'Guardado local'],
    [{ syncDisposition: 'actor_bound', synced: false, operationId: 'op-1' }, 'Procedencia histórica indeterminada'],
    [{ syncDisposition: 'actor_bound', synced: false, planCode: 'free', originActor: { actorKey: 'admin' } },
      'Procedencia histórica indeterminada'],
    [{ syncDisposition: 'cloud_authoritative', synced: false }, 'Operación Cloud pendiente'],
    [{ syncDisposition: 'cloud_authoritative', synced: true }, 'Confirmada en Cloud'],
    [{ syncDisposition: 'cloud_authoritative', synced: true, localReconciliationPending: true },
      'Confirmada en Cloud · proyección local pendiente de conciliación'],
    [{ syncDisposition: 'actor_bound', synced: false, localProjectionStatus: 'reconciliation_pending' },
      'Proyección local pendiente de conciliación'],
    [{ syncDisposition: 'actor_bound', synced: false, rejectionCode: 'REJECTED' }, 'Rechazada'],
    [{ synced: false, planCode: 'free' }, 'Procedencia histórica indeterminada'],
    [{ syncDisposition: 'other_legacy_value', synced: true }, 'Procedencia histórica indeterminada']
  ])('classifies %j from recorded provenance', (item, label) => {
    expect(getInventoryReceiptProvenanceLabel(item)).toBe(label);
  });

  it('marks a record read from the Cloud receipt endpoint as confirmed Cloud', () => {
    expect(getInventoryReceiptProvenanceLabel({ operationId: 'remote-op' }, { cloud: true }))
      .toBe('Confirmada en Cloud');
  });
});
