import { describe, expect, it } from 'vitest';
import { FAR_COST_REQUEST, FAR_COST_AUTHORITY, makePharmacyCostRequest, resolvePharmacyReceiptCost, readPharmacyLotCost, derivePharmacyLotAuthority, projectCloudPharmacyCostAuthority } from '../pharmacyCostAuthority';

describe('pharmacy receipt cost authority', () => {
  const receipt = (unitCost, request, supplier = 'Proveedor QA') => resolvePharmacyReceiptCost({
    unitCost, supplier, metadata: request === undefined ? {} : { [FAR_COST_REQUEST]: request }
  });
  it('keeps omitted and legacy zero costs unknown', () => {
    expect(receipt(null)).toEqual({ state: 'unknown', unitCost: null });
    expect(receipt(0)).toEqual({ state: 'unknown', unitCost: null });
    expect(receipt(8, makePharmacyCostRequest(8))).toEqual({ state: 'positive', unitCost: 8 });
  });
  it('requires zero amount, reason, supplier and a documentary reference', () => {
    const request = makePharmacyCostRequest('0', { reason: 'Bonificación', documentReference: 'REM-1' });
    expect(receipt(0, request)).toMatchObject({ state: 'zero_confirmed', unitCost: 0 });
    expect(() => receipt(null, request)).toThrow('PHARMACY_COST_EVIDENCE_INVALID');
    expect(() => receipt(1, request)).toThrow('PHARMACY_COST_EVIDENCE_INVALID');
    expect(() => receipt(0, request, '')).toThrow('PHARMACY_COST_EVIDENCE_INVALID');
    expect(() => receipt(0, makePharmacyCostRequest(0))).toThrow('PHARMACY_COST_EVIDENCE_INVALID');
  });
  it('does not infer cost from operational valuation when authority is unknown', () => {
    const batch = { cost: 10, stock: 3, metadata: { [FAR_COST_AUTHORITY]: { state: 'unknown', unitCost: null } } };
    expect(readPharmacyLotCost(batch)).toBeNull();
    expect(readPharmacyLotCost({ cost: 0, costSource: 'receipt' })).toBeNull();
    expect(readPharmacyLotCost({ cost: 10 })).toBe(10);
    expect(derivePharmacyLotAuthority(batch, receipt(10)).state).toBe('unknown');
    expect(derivePharmacyLotAuthority({ ...batch, stock: 0 }, receipt(10)).state).toBe('unknown');
    expect(derivePharmacyLotAuthority(null, receipt(10))).toMatchObject({ state: 'positive', hasAcquisitionHistory: true });
    expect(derivePharmacyLotAuthority({ stock: 0, metadata: { [FAR_COST_AUTHORITY]: { state: 'unknown', unitCost: null, hasAcquisitionHistory: false } } }, receipt(10)).state).toBe('positive');
  });
  it('keeps homogeneous confirmed zero and rejects inconsistent valuation', () => {
    const zero = receipt(0, makePharmacyCostRequest(0, { reason: 'Bonificación', documentReference: 'REM-2' }));
    const batch = { cost: 0, stock: 4, metadata: { [FAR_COST_AUTHORITY]: zero } };
    expect(readPharmacyLotCost(batch)).toBe(0);
    expect(readPharmacyLotCost({ ...batch, cost: 1 })).toBeNull();
    expect(derivePharmacyLotAuthority(batch, zero)).toMatchObject(zero);
    expect(derivePharmacyLotAuthority(batch, receipt(8)).state).toBe('unknown');
  });
});

describe('committed Cloud cost projection', () => {
  const draft = { inventoryCostTotal: 99, costCapturedAtSale: true, batchesUsed: [{ batchId: 'draft' }], cost: 99 };
  it('uses exact server zero, positive and unknown rather than draft values', () => {
    for (const cost of [0, 40, null]) {
      const batchesUsed = [{ batchId: 'server', quantity: 2, cost, costSource: cost === 0 ? 'far_cost_zero_confirmed' : 'lot_at_sale' }];
      const total = cost === null ? null : cost * 2;
      const row = { unit_cost: cost, metadata: { farCostLineAuthorityV1: { inventoryCostTotal: total, batchesUsed } } };
      expect(projectCloudPharmacyCostAuthority(row, draft)).toMatchObject({
        inventoryCostTotal: total, cost, batchesUsed, costCapturedAtSale: cost !== null
      });
    }
  });
  it('clears the unverified draft but preserves a sparse confirmed patch and non-pharmacy rows', () => {
    expect(projectCloudPharmacyCostAuthority({ unit_cost: null }, draft)).toMatchObject({ inventoryCostTotal: null, costCapturedAtSale: false, cost: null });
    expect(projectCloudPharmacyCostAuthority({}, draft, true)).toEqual({});
    expect(projectCloudPharmacyCostAuthority({ unit_cost: 5 }, { cost: 9 })).toEqual({});
  });
});
