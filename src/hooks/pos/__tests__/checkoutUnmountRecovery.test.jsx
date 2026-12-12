// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, renderHook } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { grantTestActor } from '../../../services/auth/__tests__/actorAccessTestHarness';

vi.mock('../../../services/db/dexie', async () => {
  const { default: Dexie } = await import('dexie');
  const db = new Dexie('checkout-unmount-recovery');
  db.version(1).stores({ sales: 'id,status', menu: 'id', product_batches: 'id,productId',
    transaction_log: 'id', inventory_events: 'id,[saleId+productId]', sequences: 'id', company: 'id' });
  return { db, STORES: { SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches',
    TRANSACTION_LOG: 'transaction_log', INVENTORY_EVENTS: 'inventory_events', SEQUENCES: 'sequences', COMPANY: 'company' } };
});
vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({
  licenseDetails: { valid: true }, enableMultipleOrders: true
}) } }));
vi.mock('../../../store/usePosCatalogStore', () => ({ usePosCatalogStore: { getState: () => ({ items: [] }) } }));
vi.mock('../../../services/ecommerce/ecommerceOrderService', () => ({ releaseEcommerceOrderPosDraft: vi.fn() }));
vi.mock('../../../services/utils', () => ({ generateID: () => crypto.randomUUID(),
  safeLocalStorageSet: vi.fn(), roundCurrency: value => Math.round(value * 100) / 100,
  showMessageModal: vi.fn(), showConfirmModal: vi.fn() }));
vi.mock('../../../services/sync/syncConstants', async importOriginal => ({ ...await importOriginal(),
  isCloudSalesCashierEnabled: () => false, isCloudSalesCreditEnabled: () => false,
  isRestaurantOrdersCloudEnabled: () => false }));

import { db } from '../../../services/db/dexie';
import { useActiveOrders } from '../useActiveOrders';
import { usePosCheckout } from '../usePosCheckout';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { getActorCheckoutOwnerships, registerActorOperationalActiveOrders, installActorOperationalHandoffGuards,
  configureActorOperationalPersistence, refreshPersistedActorCheckoutOwnership, forgetPrepaymentCheckout
} from '../../../services/auth/actorOperationalHandoff';

const order = { id: 'order-a', items: [{ id: 'p', quantity: 1, price: 20 }], total: 20,
  isSaved: true, createdAt: '2026-08-30T00:00:00.000Z' };
const mount = (verifySessionIntegrity = async () => true, { hasLabFields = false } = {}) => {
  const modal = { openModal: vi.fn(), closeModal: vi.fn() };
  return { modal, ...renderHook(() => usePosCheckout({
    pos: { activeOrderId: order.id, order: order.items, verifySessionIntegrity },
    posSearch: { menuVisual: [{ id: 'p', price: 20, cost: 8, stock: 10, trackStock: false,
      ...(hasLabFields ? { requiresPrescription: true } : {}) }], refreshOutOfStock: vi.fn() }, modal,
    mobileCart: { closeCart: vi.fn() }, prescription: { setTempPrescriptionData: vi.fn(), setPrescriptionItems: vi.fn() },
    features: { hasLabFields }, fetchActiveTablesCount: vi.fn()
  })) };
};
beforeEach(async () => {
  await db.table('sales').clear();
  await db.table('menu').put({ id: 'p', name: 'Producto', price: 20, cost: 8, stock: 10, trackStock: false });
  await db.table('sales').put({ ...order, status: 'open' });
  grantTestActor({ permissions: ['pos'] });
  useActiveOrders.setState({ activeOrders: new Map([[order.id, { ...order }]]),
    currentOrderId: order.id, pendingInventoryResolutions: new Map(), isCurrentOrderLocked: false });
  configureActorOperationalPersistence({ db, salesStore: 'sales' });
  await refreshPersistedActorCheckoutOwnership({ tenant: actorRuntimeController.getState().tenant });
  await installActorOperationalHandoffGuards();
  registerActorOperationalActiveOrders({ useActiveOrders, db,
    STORES: { SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches' } });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await db.delete(); });

it('recovers only cancellation of the same prepayment attempt after POS unmount', async () => {
  await db.table('menu').update('p', { requiresPrescription: true });
  const first = mount(undefined, { hasLabFields: true });
  await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  expect(first.modal.openModal).toHaveBeenCalledWith('prescription');
  const locked = await db.table('sales').get(order.id);
  expect(locked.isLockedForCheckout).toBe(true);
  expect(locked.checkoutAttemptId).toBeTruthy();
  first.unmount();
  expect(getActorCheckoutOwnerships()[0].actorKey).toBe('staff:staff-a');
  const second = mount(undefined, { hasLabFields: true });
  // Simulate a permission-only revocation, preserving the real session binding.
  // No production permission-refresh implementation is introduced in this scope.
  const binding = actorRuntimeController.capture();
  actorRuntimeController.refreshStaffPermissions({ captured: binding, actorId: binding.actorId, permissions: [] });
  await act(async () => {
    expect(await second.result.current.handleInitiateCheckout()).toMatchObject({ success: false, code: 'ACTOR_PERMISSION_DENIED' });
    expect(await second.result.current.handleProcessOrder({ paymentMethod: 'card' })).toMatchObject({ success: false, code: 'ACTOR_PERMISSION_DENIED' });
    expect(await second.result.current.handlePaymentModalClose()).toMatchObject({ success: false, code: 'ACTOR_PERMISSION_DENIED' });
  });
  expect((await db.table('sales').get(order.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
  // A valid verification would restore POS on this same binding. Its delivery
  // is simulated here; granting/revalidating Staff is explicitly out of scope.
  actorRuntimeController.refreshStaffPermissions({ captured: binding, actorId: binding.actorId, permissions: ['pos'] });
  await act(async () => {
    expect(await second.result.current.handleInitiateCheckout()).toMatchObject({ code: 'CHECKOUT_RECOVERY_CANCEL_REQUIRED' });
    expect(await second.result.current.handleProcessOrder({ paymentMethod: 'card' })).toMatchObject({ success: false });
  });
  expect(second.modal.openModal).toHaveBeenCalledWith('payment');
  expect((await db.table('sales').get(order.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
  await act(async () => { expect(await second.result.current.handlePaymentModalClose({
    expectedOrderId: order.id, expectedCheckoutAttemptId: locked.checkoutAttemptId, modalName: 'payment'
  })).toMatchObject({ success: true, closed: true }); });
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(false);
  expect(await db.table('menu').get('p')).toMatchObject({ stock: 10 });
  expect(await db.table('sales').count()).toBe(1);
  expect((await db.table('sales').get(order.id)).status).toBe('open');
  await act(async () => { expect(await second.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  expect(second.modal.openModal).toHaveBeenLastCalledWith('prescription');
  expect((await db.table('sales').get(order.id)).items).toEqual(order.items);
  expect(await db.table('menu').get('p')).toMatchObject({ stock: 10 });
  second.unmount();
});


it.each(['other-actor', 'other-session', 'other-attempt', 'other-persisted-owner'])(
  'does not release the prepayment lock for %s', async change => {
    const first = mount();
    await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
    const locked = await db.table('sales').get(order.id);
    first.unmount();
    if (change === 'other-actor') grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
    if (change === 'other-session') grantTestActor({ sessionId: 'replacement-session', permissions: ['pos'] });
    if (change === 'other-persisted-owner') await db.table('sales').update(order.id, { checkoutActorKey: 'staff:staff-b' });
    const second = mount();
    await act(async () => {
      await second.result.current.handlePaymentModalClose({ expectedOrderId: order.id,
        expectedCheckoutAttemptId: change === 'other-attempt' ? 'foreign-attempt' : locked.checkoutAttemptId });
    });
    expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
    expect((await db.table('sales').get(order.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
    expect((await db.table('sales').get(order.id)).status).toBe('open');
    expect(await db.table('sales').count()).toBe(1);
    expect((await db.table('menu').get('p')).stock).toBe(10);
    second.unmount();
  }
);


it('does not let an already recovered cancellation release an attempt after prepayment ends', async () => {
  const first = mount();
  await act(async () => { await first.result.current.handleInitiateCheckout(); });
  const locked = await db.table('sales').get(order.id);
  first.unmount();
  const second = mount();
  await act(async () => { expect(await second.result.current.handleInitiateCheckout())
    .toMatchObject({ code: 'CHECKOUT_RECOVERY_CANCEL_REQUIRED' }); });
  // Same phase transition used synchronously on entry to handleProcessOrder.
  forgetPrepaymentCheckout(order.id, locked.checkoutAttemptId);
  await act(async () => { expect(await second.result.current.handlePaymentModalClose())
    .toMatchObject({ success: false, released: false }); });
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
  expect((await db.table('sales').get(order.id)).status).toBe('open');
  second.unmount();
});


it.each(['preflight', 'transaction'])('recovers cancellation after live POS revocation during %s and unmount', async moment => {
  const first = mount(async () => { if (moment === 'preflight') revoke(); return true; });
  await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const attempt = (await db.table('sales').get(order.id)).checkoutAttemptId;
  const binding = actorRuntimeController.capture();
  const revoke = () => { actorRuntimeController.refreshStaffPermissions({ captured: binding, actorId: binding.actorId, permissions: [] }); };
  const hook = () => { if (moment === 'transaction') revoke(); };
  db.table('sales').hook('updating', hook);
  try {
    await act(async () => { expect((await first.result.current.handleProcessOrder({ paymentMethod: 'tarjeta', amountPaid: 20 })).success).toBe(false); });
  } finally { db.table('sales').hook('updating').unsubscribe(hook); }
  first.unmount();
  expect((await db.table('sales').get(order.id)).status).toBe('open');
  expect((await db.table('sales').get(order.id)).checkoutAttemptId).toBe(attempt);
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
  actorRuntimeController.refreshStaffPermissions({ captured: binding, actorId: binding.actorId, permissions: ['pos'] });
  const second = mount();
  await act(async () => { expect(await second.result.current.handleInitiateCheckout()).toMatchObject({ code: 'CHECKOUT_RECOVERY_CANCEL_REQUIRED' }); });
  await act(async () => { expect(await second.result.current.handlePaymentModalClose()).toMatchObject({ success: true }); });
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(false);
  expect(await db.table('transaction_log').count()).toBe(0);
  expect((await db.table('menu').get('p')).stock).toBe(10);
  second.unmount();
});
