import { describe, expect, it } from 'vitest';
import { kitchenAuthority, isLocalPreparationOrder } from './kitchenAccess';
import { isRestaurantOrdersCloudEnabled } from '../sync/syncConstants';

const free = { valid: true, plan_code: 'free_trial', features: {} };
const pro = { valid: true, plan_code: 'pro_monthly', license_key: 'test', features: { cloud_pos_sync: true, cloud_sales_sync_base: true, restaurant_orders_cloud: true } };

describe('kitchen authority', () => {
  it('keeps local and cloud separate, including loss of context', () => {
    expect(kitchenAuthority(['restaurant'], free)).toBe('local');
    expect(kitchenAuthority(['food_service'], pro)).toBe('cloud');
    expect(kitchenAuthority(['abarrotes'], free)).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { ...pro, features: {} })).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { ...free, valid: false })).toBe('unavailable');
  });
  it.each([[true, true], ['true', true], [false, false], ['false', false], [null, false], [undefined, false]])('requires explicit restaurant entitlement %s', (value, expected) => {
    expect(isRestaurantOrdersCloudEnabled({ features: { ...pro.features, restaurant_orders_cloud: value } })).toBe(expected);
  });
  it('accepts only explicitly local preparation records', () => {
    expect(isLocalPreparationOrder({ kitchenOrigin: 'local', fulfillmentStatus: 'pending' })).toBe(true);
    expect(isLocalPreparationOrder({ fulfillmentStatus: 'pending' })).toBe(false);
    expect(isLocalPreparationOrder({ orderType: 'table', fulfillmentStatus: 'pending' })).toBe(false);
    expect(isLocalPreparationOrder({ kitchenOrigin: 'local', fulfillmentStatus: 'pending', restaurantOrderId: 'cloud' })).toBe(false);
    expect(isLocalPreparationOrder({ kitchenOrigin: 'local', fulfillmentStatus: 'pending', salesChannel: 'ecommerce' })).toBe(false);
  });
});
