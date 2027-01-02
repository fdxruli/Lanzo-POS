import { describe, expect, it } from 'vitest';
import { mapCancellationResponseToLocalPatch } from '../salesCloudCancellationMapper';

describe('salesCloudCancellationMapper', () => {
  it('preserves applied inventory authority and marks conflicting sale/cancellation statuses', () => {
    expect(mapCancellationResponseToLocalPatch({
      sale: { status: 'cancelled', inventory_reversal_status: 'applied' }
    }).inventoryReversalStatus).toBe('applied');

    expect(mapCancellationResponseToLocalPatch({
      sale: { status: 'cancelled', inventory_reversal_status: 'not_required' },
      cancellation: { inventory_reversal_status: 'applied' }
    }).inventoryReversalStatus).toBe('conflicting_aliases');
  });
});
