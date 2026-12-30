import { describe, expect, it } from 'vitest';
import { buildPublicPharmacyDetails, normalizePublicPharmacyDetails } from '../ecommercePublicPharmacyDetails';

describe('public pharmacy product details', () => {
  it('projects only recorded pharmacy details and resolves the canonical laboratory name', () => {
    const details = buildPublicPharmacyDetails({
      laboratoryId: 'lab-local-id',
      laboratory: 'Nombre legacy',
      activeSubstance: 'Paracetamol',
      concentration: '500 mg',
      metadata: { pharmacy: {
        dosageForm: 'Tableta',
        commercialPresentation: { version: 1, packageType: 'box', contentAmount: 20, contentUnit: 'tableta' }
      } },
      cost: 10,
      licenseId: 'private-license'
    }, {
      laboratoryRecord: { id: 'lab-cloud-id', clientIds: ['lab-local-id'], name: 'Laboratorio canónico' },
      businessTypes: ['farmacia']
    });

    expect(details).toEqual({
      laboratory: 'Laboratorio canónico',
      activeSubstance: 'Paracetamol',
      concentration: '500 mg',
      dosageForm: 'Tableta',
      presentation: 'Caja con 20 tabletas'
    });
    expect(details).not.toHaveProperty('laboratoryId');
    expect(details).not.toHaveProperty('licenseId');
    expect(details).not.toHaveProperty('cost');
  });

  it('does not publish pharmacy fields for other business categories or unknown fields', () => {
    expect(buildPublicPharmacyDetails({ activeSubstance: 'Ingrediente' }, { businessTypes: ['restaurante'] }))
      .toBeNull();
    expect(normalizePublicPharmacyDetails({ laboratory: 'Lab', internalId: 'x', cost: 5 }))
      .toEqual({ laboratory: 'Lab' });
  });
});
