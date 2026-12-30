import { describe, expect, it } from 'vitest';
import { checkCompleteProductPayload, productPayloadForRecoveryComparison } from '../productRecoveryIdentity';
import { productToCloudPayload } from '../productMapper';

const completeCloudProduct = (local, requiresPrescription = null) => {
  const payload = productToCloudPayload(local);
  return {
    ...payload,
    license_id: 'tenant-recovery',
    laboratory_id: null,
    requires_prescription: requiresPrescription,
    server_version: 5,
    deleted_at: null
  };
};

describe('individual product recovery payload comparison', () => {
  it('compares omitted Local nullable fields against Cloud NULL without writing them', () => {
    const local = {
      id: 'legacy-apparel', name: 'Playera', rubroContext: 'apparel',
      price: 20, cost: 10, stock: 0, trackStock: true, isActive: true
    };
    const cloud = completeCloudProduct(local);

    expect(productPayloadForRecoveryComparison(local).laboratory_id).toBe(null);
    expect(productPayloadForRecoveryComparison(local).requires_prescription).toBeUndefined();
    expect(checkCompleteProductPayload(local, cloud)).toBe(true);
  });

  it('preserves an unclassified legacy Pharmacy NULL as unknown', () => {
    const local = {
      id: 'unclassified-medicine', name: 'Medicamento pendiente', rubroContext: 'farmacia',
      price: 20, cost: 10, stock: 0, trackStock: true, isActive: true
    };
    const baseCloud = completeCloudProduct(local);
    const cloud = { ...baseCloud, metadata: { ...baseCloud.metadata, rubro_context: 'farmacia' } };

    expect(productPayloadForRecoveryComparison(local).requires_prescription).toBeUndefined();
    expect(checkCompleteProductPayload(local, cloud)).toBe(true);
  });

  it('does not infer a prescription flag when product rubro is missing', () => {
    const local = {
      id: 'unclassified-legacy', name: 'Producto heredado',
      price: 20, cost: 10, stock: 0, trackStock: true, isActive: true
    };
    const cloud = completeCloudProduct(local);

    expect(productPayloadForRecoveryComparison(local).requires_prescription).toBeUndefined();
    expect(checkCompleteProductPayload(local, cloud)).toBe(true);
  });

  it('does not equate explicit Cloud false with a missing Local pharmacy flag', () => {
    const local = {
      id: 'legacy-apparel', name: 'Playera', rubroContext: 'apparel',
      price: 20, cost: 10, stock: 0, trackStock: true, isActive: true
    };

    expect(checkCompleteProductPayload(local, completeCloudProduct(local, false))).toBe(false);
  });
});
