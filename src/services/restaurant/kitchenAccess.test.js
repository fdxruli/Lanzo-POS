import { describe, expect, it } from 'vitest';
import { kitchenAuthority, isLocalPreparationOrder, classifyKitchenOrder, canDispatchCloudKitchen, isUnclaimedKitchenDraft } from './kitchenAccess';
import { isRestaurantOrdersCloudEnabled } from '../sync/syncConstants';

const free = { valid: true, plan_code: 'free_trial', features: {} };
const pro = { valid: true, plan_code: 'pro_monthly', license_key: 'test', features: { cloud_pos_sync: true, cloud_sales_sync_base: true, restaurant_orders_cloud: true } };
// Persisted shape emitted by processSaleCore on BASE for a direct restaurant sale.
const historicalCounterSale = {
  id: 'sal-2026', timestamp: '2026-10-01T14:20:00.000Z', salesChannel: 'local',
  ecommerceOrderId: null, ecommerceOrderCode: null,
  items: [{ id: 'dish-1', name: 'Sopa', quantity: 2, price: 35, cost: 12, stockDeducted: 2 }],
  subtotal: '70', discount: '0', discountTotal: '0', total: '70', customerId: null,
  paymentMethod: 'efectivo', payments: [{ method: 'cash', amount: '70' }],
  receivedAmount: '70', changeAmount: '0', abono: '70', saldoPendiente: '0',
  status: 'closed', fulfillmentStatus: 'pending', postEffectsCompleted: true, syncStatus: 'PENDING',
  metadata: { discount: null, discountTotal: '0', lineDiscountTotal: '0', subtotalAfterLineDiscounts: '70', discountScope: null }
};

describe('kitchen authority', () => {
  it('keeps local and cloud separate, including loss of context', () => {
    expect(kitchenAuthority(['restaurant'], free)).toBe('local');
    expect(kitchenAuthority(['food_service'], pro)).toBe('cloud');
    expect(kitchenAuthority(['abarrotes'], free)).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { ...pro, features: {} })).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { ...free, valid: false })).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { ...free, features: { cloud_pos_sync: true } })).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { valid: true, plan_code: 'basic_monthly' })).toBe('unavailable');
    expect(kitchenAuthority(['food_service'], { valid: true, plan_code: 'free' })).toBe('local');
  });
  it('distinguishes historical evidence, uncertain dispatch and conflicts', () => {
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', fulfillmentStatus: 'open' })).toBe('local');
    expect(classifyKitchenOrder({ restaurantCloudHydrated: true, fulfillmentStatus: 'pending' })).toBe('cloud');
    expect(classifyKitchenOrder({ kitchenDispatch: { authority: 'cloud', state: 'intent' }, fulfillmentStatus: 'pending' })).toBe('review');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', restaurantOrderId: 'remote', fulfillmentStatus: 'pending' })).toBe('review');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', orderType: 'table', cloudOrderId: 'remote', fulfillmentStatus: 'pending' })).toBe('review');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', cloudRestaurantTerminalUpdatedAt: '2026-10-01', fulfillmentStatus: 'pending' })).toBe('review');
    expect(classifyKitchenOrder({ orderType: 'table', fulfillmentStatus: 'pending' })).toBe('review');
    expect(classifyKitchenOrder({ orderType: 'table', fulfillmentStatus: 'open' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ fulfillmentStatus: 'pending' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', salesChannel: 'ecommerce', fulfillmentStatus: 'pending' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', ecommerceCloudAuthorityGeneration: 1, fulfillmentStatus: 'pending' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ kitchenDispatch: { authority: 'cloud', state: 'intent' } })).toBe('review');
    expect(classifyKitchenOrder({ kitchenOrigin: 'local', fulfillmentStatus: 'invalid' })).toBe('review');
    expect(canDispatchCloudKitchen({ kitchenOrigin: 'local', kitchenDispatch: { authority: 'cloud', state: 'intent' }, fulfillmentStatus: 'pending' })).toBe(false);
    expect(canDispatchCloudKitchen({ kitchenDispatch: { authority: 'cloud', state: 'intent' }, fulfillmentStatus: 'pending' })).toBe(true);
    expect(canDispatchCloudKitchen({ kitchenDispatch: { authority: 'cloud', state: 'intent' } })).toBe(false);
    expect(canDispatchCloudKitchen({ restaurantOrderId: 'remote', kitchenDispatch: { authority: 'local', state: 'confirmed' }, fulfillmentStatus: 'pending' })).toBe(false);
    expect(isUnclaimedKitchenDraft({ checkoutDraft: true, restaurantOrderId: 'remote' })).toBe(false);
    expect(isUnclaimedKitchenDraft({ checkoutDraft: true, kitchenOrigin: 'local' })).toBe(false);
    expect(isUnclaimedKitchenDraft({ checkoutDraft: true })).toBe(true);
  });
  it('shows BASE direct restaurant sales only for protected review, including after sync', () => {
    expect(classifyKitchenOrder(historicalCounterSale)).toBe('review');
    expect(classifyKitchenOrder({ ...historicalCounterSale, syncStatus: 'SYNCED' })).toBe('review');
    expect(isLocalPreparationOrder(historicalCounterSale)).toBe(false);
    expect(classifyKitchenOrder({ ...historicalCounterSale, fulfillmentStatus: 'completed' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ ...historicalCounterSale, salesChannel: 'ecommerce', ecommerceOrderId: 'ecom-1' })).toBe('not_kitchen');
    expect(classifyKitchenOrder({ ...historicalCounterSale, restaurantOrderId: 'remote' })).toBe('cloud');
    expect(classifyKitchenOrder({ ...historicalCounterSale, kitchenOrigin: 'local', restaurantOrderId: 'remote' })).toBe('review');
    expect(classifyKitchenOrder({ ...historicalCounterSale, paymentMethod: undefined })).toBe('not_kitchen');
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
