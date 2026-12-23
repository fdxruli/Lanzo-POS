import { describe, expect, it } from 'vitest';
import {
  calculateLoyaltyWalletEligibility,
  getLoyaltyCartFingerprint
} from '../loyaltyWalletEligibility';

const policy = {
  redemption_enabled: true,
  maximum_redemption_percent: 20,
  excluded_product_ids: [],
  excluded_category_ids: [],
  excluded_laboratory_ids: []
};
const summary = (overrides = {}) => ({
  success: true,
  available: true,
  program_status: 'active',
  can_redeem: true,
  policy_version: 4,
  spendable_balance: '100.00',
  minimum_available_balance: '10.00',
  policy,
  ...overrides
});
const line = (productId, amount, fields = {}) => ({
  id: productId,
  productId,
  categoryId: 'otc',
  catalogCategoryId: 'otc',
  requiresPrescription: false,
  prescriptionType: 'otc',
  cost: 1,
  price: amount,
  quantity: 1,
  ...fields
});
const order = (...items) => ({ id: 'sale-eligibility-test', items, saleDiscount: null });

describe('loyalty wallet checkout eligibility', () => {
  it('blocks a cart line without an accredited category before a wallet dispatch', () => {
    const result = calculateLoyaltyWalletEligibility({
      order: order(line('uncategorized-otc', 100, { categoryId: null, catalogCategoryId: null })),
      summary: summary()
    });

    expect(result).toMatchObject({
      allowed: false,
      maximumCents: 0,
      reasonCode: 'category_unverified'
    });
    expect(result.message).toMatch(/sin categoría acreditada/);
  });

  it('caps a mixed cart using only eligible net lines and the allocated sale discount', () => {
    const mixed = order(
      line('eligible-low-margin-otc', 60, { cost: 59.99 }),
      line('prescription-item', 40, { requiresPrescription: true, prescriptionType: 'prescription' })
    );
    mixed.saleDiscount = { type: 'amount', value: 10, amount: 10, scope: 'sale', reason: 'campaign' };

    const result = calculateLoyaltyWalletEligibility({ order: mixed, summary: summary() });

    expect(result).toMatchObject({
      allowed: true,
      eligibleSubtotalCents: 5400,
      maximumCents: 1080,
      eligibleLineCount: 1
    });
  });

  it('applies policy exclusions to the line set without disabling other eligible products', () => {
    const excludedPolicy = {
      ...policy,
      excluded_product_ids: ['excluded-otc']
    };
    const result = calculateLoyaltyWalletEligibility({
      order: order(
        line('valid-otc', 15, { cost: 14.99 }),
        line('excluded-otc', 85, { cost: null })
      ),
      summary: summary({ policy: excludedPolicy })
    });

    expect(result).toMatchObject({ allowed: true, eligibleSubtotalCents: 1500, maximumCents: 300 });
  });

  it('does not require a minimum margin for redemption eligibility', () => {
    const result = calculateLoyaltyWalletEligibility({
      order: order(line('thin-margin-otc', 100, { cost: 99.99 })),
      summary: summary()
    });

    expect(result).toMatchObject({ allowed: true, eligibleSubtotalCents: 10000, maximumCents: 2000 });
  });

  it('blocks only the wallet when cost evidence or the complete policy is missing', () => {
    const noCost = calculateLoyaltyWalletEligibility({
      order: order(line('unknown-cost-otc', 100, { cost: null })),
      summary: summary()
    });
    const noPolicy = calculateLoyaltyWalletEligibility({
      order: order(line('valid-otc', 100)),
      summary: summary({ policy: undefined })
    });

    expect(noCost).toMatchObject({ allowed: false, reasonCode: 'historical_cost_unverified' });
    expect(noPolicy).toMatchObject({ allowed: false, reasonCode: 'policy_unverified' });
    expect(noPolicy.message).toMatch(/Efectivo, tarjeta y transferencia siguen disponibles/);
  });

  it('does not accept cost fields that the checkout mapper will not send as cost evidence', () => {
    const nestedCost = calculateLoyaltyWalletEligibility({
      order: order(line('nested-cost-otc', 100, { cost: undefined, product: { id: 'nested-cost-otc', categoryId: 'otc', requiresPrescription: false, prescriptionType: 'otc', cost: 1 } })),
      summary: summary()
    });
    const snakeCaseOnly = calculateLoyaltyWalletEligibility({
      order: order(line('snake-cost-otc', 100, { cost: undefined, unit_cost: 1 })),
      summary: summary()
    });

    expect(nestedCost).toMatchObject({ allowed: false, reasonCode: 'historical_cost_unverified' });
    expect(snakeCaseOnly).toMatchObject({ allowed: false, reasonCode: 'historical_cost_unverified' });
  });

  it('blocks wallet eligibility when a configured laboratory exclusion cannot be evaluated', () => {
    const result = calculateLoyaltyWalletEligibility({
      order: order(line('unknown-lab-otc', 100, { laboratoryId: null, laboratory_id: null })),
      summary: summary({ policy: { ...policy, excluded_laboratory_ids: ['restricted-lab'] } })
    });

    expect(result).toMatchObject({ allowed: false, reasonCode: 'laboratory_unverified' });
    expect(result.message).toMatch(/monedero queda deshabilitado/);
  });

  it('fingerprints cart, cost, category, prescription, discount and customer-sale identity inputs', () => {
    const initial = order(line('fingerprint-product', 100));
    const changed = order(line('fingerprint-product', 100, { categoryId: 'other' }));
    const changedCustomer = { ...initial, customerId: 'customer-b' };
    const changedProductPrescription = order(line('fingerprint-product', 100, {
      product: { requiresPrescription: true, prescriptionType: 'prescription' }
    }));

    expect(getLoyaltyCartFingerprint(initial)).not.toBe(getLoyaltyCartFingerprint(changed));
    expect(getLoyaltyCartFingerprint(initial)).not.toBe(getLoyaltyCartFingerprint(changedCustomer));
    expect(getLoyaltyCartFingerprint(initial)).not.toBe(getLoyaltyCartFingerprint(changedProductPrescription));
  });
});
