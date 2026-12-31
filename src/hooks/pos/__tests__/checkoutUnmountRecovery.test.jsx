// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, renderHook, waitFor } from '@testing-library/react';
import Dexie from 'dexie';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { grantTestActor, tenantState } from '../../../services/auth/__tests__/actorAccessTestHarness';

const recoveryHarness = vi.hoisted(() => ({ calls: [], implementation: null, mode: null, projection: null }));

vi.mock('../../../services/db/dexie', async () => {
  const { default: Dexie } = await import('dexie');
  const db = new Dexie('checkout-unmount-recovery');
  db.version(1).stores({ intents: 'id,operationType', sales: 'id,status', menu: 'id', product_batches: 'id,productId',
    transaction_log: 'id', movimientos_caja: 'id,saleId', inventory_events: 'id,[saleId+productId]', sequences: 'id', company: 'id' });
  return { db, STORES: { FINANCIAL_INTENTS: 'intents', SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches',
    TRANSACTION_LOG: 'transaction_log', MOVIMIENTOS_CAJA: 'movimientos_caja', INVENTORY_EVENTS: 'inventory_events', SEQUENCES: 'sequences', COMPANY: 'company' } };
});
vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({
  licenseDetails: { valid: true }, enableMultipleOrders: true
}) } }));
vi.mock('../../../store/usePosCatalogStore', () => ({ usePosCatalogStore: { getState: () => ({ items: [] }) } }));
vi.mock('../../../services/ecommerce/ecommerceOrderService', () => ({ releaseEcommerceOrderPosDraft: vi.fn() }));
vi.mock('../../../services/utils', () => ({ generateID: prefix => prefix + '_' + crypto.randomUUID(),
  safeLocalStorageSet: vi.fn(), roundCurrency: value => Math.round(value * 100) / 100,
  showMessageModal: vi.fn(), showConfirmModal: vi.fn() }));
vi.mock('../../../services/sync/syncConstants', async importOriginal => ({ ...await importOriginal(),
  isCloudSalesCashierEnabled: () => false, isCloudSalesCreditEnabled: () => false,
  isRestaurantOrdersCloudEnabled: () => false }));
vi.mock('../../../services/cash/cashActor', async importOriginal => {
  const original = await importOriginal();
  return { ...original, getCashMode: (...args) => recoveryHarness.mode || original.getCashMode(...args) };
});
vi.mock('../../../services/financial/financialProjectionRegistry', async importOriginal => {
  const original = await importOriginal();
  return { ...original, applyFinancialProjection: (...args) => recoveryHarness.projection
    ? recoveryHarness.projection(...args) : original.applyFinancialProjection(...args) };
});
vi.mock('../../../services/financial/financialIntentRecoveryCoordinator', async importOriginal => {
  const original = await importOriginal();
  return { ...original, recoverFinancialIntentCoordinated: options => {
    recoveryHarness.calls.push(options);
    return recoveryHarness.implementation
      ? recoveryHarness.implementation(options)
      : Promise.resolve({ outcome: 'receipt_processing' });
  } };
});

import { webcrypto } from 'node:crypto';
import { countCommercialOrders, checkoutAttemptFields, hasBoundDispatchedDirectReview, ownsDurableCheckout } from '../../../services/financial/checkoutAttemptRecovery';
import { hasCommittedCheckoutReceipt } from '../../../services/auth/committedCheckoutLockReconciliation';
import { financialRequestHashV1 } from '../../../services/financial/financialCanonicalV1';
import { salesRepository } from '../../../services/db/sales';
import { db, STORES } from '../../../services/db/dexie';
import { useActiveOrders } from '../useActiveOrders';
import { usePosCheckout } from '../usePosCheckout';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { runTrackedActorOperationWithHandle, getActorCheckoutOwnerships, registerActorOperationalActiveOrders, installActorOperationalHandoffGuards,
  configureActorOperationalPersistence, refreshPersistedActorCheckoutOwnership, forgetPrepaymentCheckout
} from '../../../services/auth/actorOperationalHandoff';

const order = { id: 'order-a', items: [{ id: 'p', quantity: 1, price: 20 }], total: 20,
  isSaved: true, createdAt: '2026-08-30T00:00:00.000Z' };
const mount = (verifySessionIntegrity = async () => true, { hasLabFields = false, initialActiveModal = null,
  activeOrderId = order.id, refreshOutOfStock = vi.fn(), abrirCaja, asegurarCajaAbierta } = {}) => {
  const modal = { activeModal: initialActiveModal, openModal: vi.fn(), closeModal: vi.fn() };
  return { modal, ...renderHook(() => usePosCheckout({
    pos: { activeOrderId, order: order.items, verifySessionIntegrity, abrirCaja, asegurarCajaAbierta },
    posSearch: { menuVisual: [{ id: 'p', price: 20, cost: 8, stock: 10, trackStock: false,
      ...(hasLabFields ? { requiresPrescription: true } : {}) }], refreshOutOfStock }, modal,
    mobileCart: { closeCart: vi.fn() }, prescription: { setTempPrescriptionData: vi.fn(), setPrescriptionItems: vi.fn() },
    features: { hasLabFields }, fetchActiveTablesCount: vi.fn()
  })) };
};
const suspendNextSalesRead = orderId => {
  let releaseRead;
  let markReadStarted;
  let suspended = false;
  const started = new Promise(resolve => { markReadStarted = resolve; });
  const originalTable = db.table.bind(db);
  const tableSpy = vi.spyOn(db, 'table').mockImplementation(name => {
    const table = originalTable(name);
    if (name !== 'sales') return table;
    return new Proxy(table, {
      get(target, property) {
        if (property === 'get') return id => {
          if (id === orderId && !suspended) {
            suspended = true;
            return new Promise(resolve => { releaseRead = resolve; markReadStarted(); });
          }
          return target.get(id);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  });
  return {
    started,
    release: value => releaseRead(value),
    restore: () => tableSpy.mockRestore()
  };
};
const suspendNextCheckoutLockCommit = (orderId) => {
  let releaseCommit;
  let markCommitStarted;
  const started = new Promise(resolve => { markCommitStarted = resolve; });
  const gate = new Promise(resolve => { releaseCommit = resolve; });
  const originalTransaction = db.transaction.bind(db);
  let suspended = false;
  let attemptId = null;
  const transactionSpy = vi.spyOn(db, 'transaction').mockImplementation((...args) => {
    const callback = args.at(-1);
    const scope = args.slice(1, -1).flat();
    if (!suspended && scope.some(table => table?.name === 'sales') && typeof callback === 'function') {
      const wrapped = async (...callbackArgs) => {
        const result = await callback(...callbackArgs);
        const current = await db.table('sales').get(orderId);
        if (current?.checkoutAttemptId && current?.isLockedForCheckout === true) {
          suspended = true;
          attemptId = current.checkoutAttemptId;
          markCommitStarted();
          await Dexie.waitFor(gate);
        }
        return result;
      };
      return originalTransaction(...args.slice(0, -1), wrapped);
    }
    return originalTransaction(...args);
  });
  return {
    started,
    getAttemptId: () => attemptId,
    release: () => releaseCommit(),
    restore: () => transactionSpy.mockRestore()
  };
};
beforeEach(async () => {
  await db.intents.clear();
  await db.transaction_log.clear();
  await db.inventory_events.clear();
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
    STORES });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  recoveryHarness.calls = [];
  recoveryHarness.implementation = null;
  recoveryHarness.mode = null;
  recoveryHarness.projection = null;
});
afterAll(async () => { await db.delete(); });

it('automatically releases a restored checkout lock when no financial intent or execution evidence exists', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id, isCurrentOrderLocked: false });
  const first = mount();
  await act(async () => {
    expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true });
  });
  const locked = await db.table('sales').get(order.id);
  expect(locked).toMatchObject({ isLockedForCheckout: true, checkoutRecoveryVersion: 1 });
  first.unmount();

  useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null, isCurrentOrderLocked: false });
  await useActiveOrders.getState().loadOrdersFromDB();
  const second = mount();
  await act(async () => {
    await expect(second.result.current.recoverInterruptedCheckouts({ reason: 'pos-restore' }))
      .resolves.toMatchObject({ scanned: 1, recoveredEditable: 1, confirmed: 0 });
  });

  const recovered = await db.table('sales').get(order.id);
  expect(recovered).toMatchObject({ status: 'open', isLockedForCheckout: false, items: directOrder.items, total: directOrder.total });
  expect(recovered.checkoutAttemptId).toBeNull();
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  expect(await db.menu.get('p')).toMatchObject({ stock: 10 });
  second.unmount();
});

it('returns the confirmed result when Verify converges and clears the completed order', async () => {
  const actor = actorRuntimeController.capture('pos');
  const attemptId = 'attempt-local-committed';
  const committed = {
    ...order,
    status: 'closed',
    isLockedForCheckout: true,
    checkoutActorKey: actor.actorKey,
    checkoutActorGeneration: actor.generation,
    checkoutAttemptId: attemptId,
    localCheckoutAttemptId: attemptId,
    localCommitBinding: {
      actorKey: actor.actorKey, sessionId: actor.sessionId,
      deviceRef: actor.deviceRef, tenant: actor.tenant
    }
  };
  await db.sales.put(committed);
  await db.transaction_log.put({ id: 'log-local-committed', saleId: order.id, type: 'SALE', status: 'COMPLETED' });
  useActiveOrders.setState({ activeOrders: new Map([[order.id, committed]]), currentOrderId: order.id,
    isCurrentOrderLocked: true });

  const hook = mount();
  let result;
  await act(async () => { result = await hook.result.current.handleInitiateCheckout(); });

  expect(result).toMatchObject({ success: true, code: 'CHECKOUT_RECOVERED_COMMITTED', orderId: order.id,
    viewConverged: true });
  const after = useActiveOrders.getState();
  const nextOrder = after.activeOrders.get(after.currentOrderId);
  expect(nextOrder.items).toEqual([]);
  expect(nextOrder.isLockedForCheckout).not.toBe(true);
  expect(nextOrder.checkoutAttemptId).toBeFalsy();
  expect((await db.sales.get(order.id)).isLockedForCheckout).toBe(false);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(1);
  hook.unmount();
});

it('does not reopen a cached payment when an unbound financial intent refers to the locked sale', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.sales.put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const first = mount();
  await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const locked = await db.sales.get(directOrder.id);
  first.unmount();

  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, locked]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: true });
  await db.intents.put({
    id: 'unbound-financial-intent', operationType: 'sale.cashier',
    idempotencyKey: `sales.cloud_commit:${directOrder.id}:device-qa`,
    requestPayload: { sale: { local_sale_id: directOrder.id } },
    status: 'PENDING_RECEIPT', originActorKey: actorRuntimeController.capture('pos').actorKey
  });

  const restored = mount();
  let result;
  await act(async () => { result = await restored.result.current.handleInitiateCheckout(); });

  expect(result).toMatchObject({ success: false, code: 'CHECKOUT_EVIDENCE_MISMATCH' });
  expect(restored.modal.openModal).not.toHaveBeenCalled();
  expect((await db.sales.get(directOrder.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
  expect((await db.sales.get(directOrder.id)).isLockedForCheckout).toBe(true);
  expect(await db.intents.count()).toBe(1);
  restored.unmount();
});

it('defers passive recovery while a checkout modal is active and resumes after it closes', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const first = mount();
  await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  first.unmount();

  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, await db.table('sales').get(directOrder.id)]]),
    currentOrderId: directOrder.id, isCurrentOrderLocked: true });
  const second = mount(undefined, { initialActiveModal: 'payment' });
  await act(async () => {
    await expect(second.result.current.recoverInterruptedCheckouts({ reason: 'online-during-payment' }))
      .resolves.toMatchObject({ scanned: 1, recoveredEditable: 0, skipped: 1 });
  });
  expect((await db.table('sales').get(directOrder.id)).isLockedForCheckout).toBe(true);

  second.modal.activeModal = null;
  second.rerender();
  await waitFor(async () => expect((await db.table('sales').get(directOrder.id)).isLockedForCheckout).toBe(false));
  expect((await db.table('sales').get(directOrder.id)).items[0]).toMatchObject(directOrder.items[0]);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  second.unmount();
});

it('defers a suspended recovery when another checkout opens and automatically resumes after it closes', async () => {
  const firstOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...firstOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[firstOrder.id, firstOrder]]), currentOrderId: firstOrder.id, isCurrentOrderLocked: false });
  const first = mount();
  await act(async () => { expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  first.unmount();

  const secondOrder = { ...order, id: 'order-b', isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...secondOrder, status: 'open' });
  const firstLocked = await db.table('sales').get(firstOrder.id);
  useActiveOrders.setState({ activeOrders: new Map([[firstOrder.id, firstLocked], [secondOrder.id, secondOrder]]),
    currentOrderId: secondOrder.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: secondOrder.id });

  let resolveRead;
  let delayedReadPending = true;
  const originalTable = db.table.bind(db);
  vi.spyOn(db, 'table').mockImplementation(name => {
    const table = originalTable(name);
    if (name !== 'sales') return table;
    return new Proxy(table, {
      get(target, property) {
        if (property === 'get') return id => {
          if (id === firstOrder.id && delayedReadPending) {
            delayedReadPending = false;
            return new Promise(resolve => { resolveRead = resolve; });
          }
          return target.get(id);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  });
  let suspendedRecovery;
  await act(async () => {
    suspendedRecovery = hook.result.current.recoverInterruptedCheckouts({ reason: 'active-checkout-race' });
    await Promise.resolve();
  });
  await waitFor(() => expect(resolveRead).toBeTypeOf('function'));

  await act(async () => {
    expect(await hook.result.current.handleInitiateCheckout({ expectedOrderId: secondOrder.id }))
      .toMatchObject({ success: true });
  });
  hook.modal.activeModal = 'payment';
  hook.rerender();
  const secondLocked = await db.table('sales').get(secondOrder.id);
  expect(secondLocked).toMatchObject({ isLockedForCheckout: true });
  const secondAttempt = secondLocked.checkoutAttemptId;
  expect(secondAttempt).toBeTruthy();

  resolveRead(firstLocked);

  await act(async () => { await suspendedRecovery; });
  expect((await db.table('sales').get(firstOrder.id)).isLockedForCheckout).toBe(true);
  expect((await db.table('sales').get(secondOrder.id))).toMatchObject({
    isLockedForCheckout: true,
    checkoutAttemptId: secondAttempt
  });
  expect(hook.modal.activeModal).toBe('payment');

  await act(async () => {
    await hook.result.current.handlePaymentModalClose({ expectedOrderId: secondOrder.id,
      expectedCheckoutAttemptId: secondAttempt, modalName: 'payment' });
  });
  hook.modal.activeModal = null;
  hook.rerender();
  await waitFor(async () => expect((await db.table('sales').get(firstOrder.id)).isLockedForCheckout).toBe(false));
  expect(await db.table('sales').get(secondOrder.id)).toBeUndefined();
  expect((await db.table('sales').get(firstOrder.id)).items).toMatchObject(firstOrder.items);
  expect((await db.table('sales').get(secondOrder.id))?.items || secondOrder.items).toMatchObject(secondOrder.items);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  hook.unmount();
});

it('defers manual checkout verification when another payment presentation opens during its Dexie read', async () => {
  const firstOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...firstOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[firstOrder.id, firstOrder]]), currentOrderId: firstOrder.id,
    isCurrentOrderLocked: false });
  const first = mount();
  await act(async () => {
    expect(await first.result.current.handleInitiateCheckout()).toMatchObject({ success: true });
  });
  const firstLocked = await db.table('sales').get(firstOrder.id);
  first.unmount();
  forgetPrepaymentCheckout(firstOrder.id, firstLocked.checkoutAttemptId);

  const secondOrder = { ...order, id: 'order-manual-b', isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...secondOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[firstOrder.id, firstLocked], [secondOrder.id, secondOrder]]),
    currentOrderId: firstOrder.id, isCurrentOrderLocked: true });
  const secondAttempt = 'attempt-manual-b';
  expect(await useActiveOrders.getState().lockOrderForCheckout(secondOrder.id, {
    checkoutAttemptId: secondAttempt
  })).toMatchObject({ success: true });
  const hook = mount();

  let resolveRead;
  let delayedReadPending = true;
  const originalTable = db.table.bind(db);
  vi.spyOn(db, 'table').mockImplementation(name => {
    const table = originalTable(name);
    if (name !== 'sales') return table;
    return new Proxy(table, {
      get(target, property) {
        if (property === 'get') return id => {
          if (id === firstOrder.id && delayedReadPending) {
            delayedReadPending = false;
            return new Promise(resolve => { resolveRead = resolve; });
          }
          return target.get(id);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  });

  let manualVerification;
  await act(async () => {
    manualVerification = hook.result.current.handleInitiateCheckout({ expectedOrderId: firstOrder.id });
    await Promise.resolve();
  });
  await waitFor(() => expect(resolveRead).toBeTypeOf('function'));

  useActiveOrders.setState({ currentOrderId: secondOrder.id, isCurrentOrderLocked: true });
  hook.modal.activeModal = 'payment';
  hook.rerender();
  const secondLocked = await db.table('sales').get(secondOrder.id);
  expect(secondLocked).toMatchObject({ isLockedForCheckout: true, checkoutAttemptId: secondAttempt });

  resolveRead(firstLocked);
  await act(async () => { await manualVerification; });
  expect((await db.table('sales').get(firstOrder.id)).isLockedForCheckout).toBe(true);
  expect((await db.table('sales').get(secondOrder.id))).toMatchObject({
    isLockedForCheckout: true,
    checkoutAttemptId: secondAttempt
  });
  expect(hook.modal.activeModal).toBe('payment');

  await act(async () => {
    await useActiveOrders.getState().unlockOrder(secondOrder.id, { expectedAttemptId: secondAttempt });
  });
  useActiveOrders.setState({ currentOrderId: firstOrder.id, isCurrentOrderLocked: true });
  hook.modal.activeModal = null;
  hook.rerender();
  await waitFor(async () => expect((await db.table('sales').get(firstOrder.id)).isLockedForCheckout).toBe(false));
  expect((await db.table('sales').get(firstOrder.id)).items).toMatchObject(firstOrder.items);
  expect(await db.table('sales').get(secondOrder.id)).toBeUndefined();
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  hook.unmount();
});

it('does not return a previous actor recovery result to the new authority context', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const locked = await db.table('sales').get(order.id);
  let releaseRead;
  vi.spyOn(db.table('sales'), 'get').mockImplementationOnce(() => new Promise(resolve => { releaseRead = resolve; }));

  let previousRun;
  await act(async () => {
    previousRun = hook.result.current.recoverInterruptedCheckouts({ reason: 'context-race-a' });
    await Promise.resolve();
  });
  await waitFor(() => expect(releaseRead).toBeTypeOf('function'));

  grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
  let currentRun;
  await act(async () => {
    currentRun = hook.result.current.recoverInterruptedCheckouts({ reason: 'context-race-b' });
    await Promise.resolve();
  });
  releaseRead(locked);

  await act(async () => {
    await expect(previousRun).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    await expect(currentRun).resolves.toMatchObject({ scanned: 0, recoveredEditable: 0, confirmed: 0 });
  });
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(true);
  hook.unmount();
});

it('discards a checkout action when the selected target changes B→C during a Dexie read', async () => {
  const orderB = { ...order, id: 'order-b', status: 'open', isSaved: false, checkoutDraft: true };
  const orderC = { ...order, id: 'order-c', status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.bulkPut([orderB, orderC]);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
    currentOrderId: orderB.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextSalesRead(orderB.id);
  let action;
  await act(async () => {
    action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
    await suspended.started;
  });
  await act(async () => {
    useActiveOrders.setState({ currentOrderId: orderC.id });
    suspended.release(orderB);
    await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  expect((await db.sales.get(orderB.id))?.isLockedForCheckout).not.toBe(true);
  expect(hook.modal.openModal).not.toHaveBeenCalled();
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  suspended.restore();
  hook.unmount();
});

it('releases B after its durable lock commits behind a B→C selection change', async () => {
  const orderB = { ...order, id: 'order-b', status: 'open', isSaved: false, checkoutDraft: true };
  const orderC = { ...order, id: 'order-c', status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.bulkPut([orderB, orderC]);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
    currentOrderId: orderB.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextCheckoutLockCommit(orderB.id);
  let action;
  try {
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
      await suspended.started;
    });
    await act(async () => {
      useActiveOrders.setState({ currentOrderId: orderC.id });
      suspended.release();
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });
    expect(suspended.getAttemptId()).toBeTruthy();

    const state = useActiveOrders.getState();
    expect(state.currentOrderId).toBe(orderC.id);
    expect(state.isCurrentOrderLocked).toBe(false);
    expect(state.activeOrders.get(orderC.id)).toEqual(orderC);
    expect(state.activeOrders.get(orderB.id)).toMatchObject({
      isLockedForCheckout: false, checkoutAttemptId: null,
      items: orderB.items, total: orderB.total
    });
    expect(state.activeOrders.get(orderB.id).customer).toEqual(orderB.customer);
    const durableB = await db.sales.get(orderB.id);
    expect(durableB?.isLockedForCheckout).not.toBe(true);
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);
    expect(hook.modal.openModal).not.toHaveBeenCalled();
  } finally {
    suspended.release();
    suspended.restore();
    hook.unmount();
  }
});

it('uses the captured generation to reject A→B→A after the original lock commit', async () => {
  const orderB = { ...order, id: 'order-b-cycle', status: 'open', isSaved: false, checkoutDraft: true };
  const orderC = { ...order, id: 'order-c-cycle', status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.bulkPut([orderB, orderC]);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
    currentOrderId: orderB.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextCheckoutLockCommit(orderB.id);
  let action;
  try {
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
      await suspended.started;
    });
    await act(async () => {
      useActiveOrders.setState({ currentOrderId: orderC.id });
      useActiveOrders.setState({ currentOrderId: orderB.id });
      suspended.release();
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });
    expect((await db.sales.get(orderB.id))?.isLockedForCheckout).not.toBe(true);
    expect(useActiveOrders.getState().activeOrders.get(orderB.id)).toMatchObject({
      isLockedForCheckout: false, checkoutAttemptId: null, items: orderB.items
    });
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);
  } finally {
    suspended.release();
    suspended.restore();
    hook.unmount();
  }
});

it.each(['actor', 'tenant'])('keeps a committed lock protected when %s changes during its commit', async change => {
  const orderB = { ...order, id: `order-b-${change}-commit`, status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.put(orderB);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB]]), currentOrderId: orderB.id,
    isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextCheckoutLockCommit(orderB.id);
  const originalTenant = tenantState.current;
  let action;
  try {
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
      await suspended.started;
    });
    if (change === 'actor') grantTestActor({ actorId: 'staff-after-commit', permissions: ['pos'] });
    else tenantState.current = { opaqueId: 'tenant-after-commit', databaseName: 'LanzoDB_after_commit', generation: 2 };
    suspended.release();
    await act(async () => {
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });

    const durable = await db.sales.get(orderB.id);
    expect(durable).toMatchObject({ isLockedForCheckout: true, checkoutAttemptId: suspended.getAttemptId() });
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);
  } finally {
    suspended.release();
    suspended.restore();
    hook.unmount();
    tenantState.current = originalTenant;
    grantTestActor({ actorId: 'staff-a', permissions: ['pos'] });
  }
});

it('preserves a replacement attempt and the durable lock when the obsolete release cannot prove ownership', async () => {
  const orderB = { ...order, id: 'order-b-replaced', status: 'open', isSaved: false, checkoutDraft: true };
  const orderC = { ...order, id: 'order-c-replaced', status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.bulkPut([orderB, orderC]);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
    currentOrderId: orderB.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextCheckoutLockCommit(orderB.id);
  let action;
  try {
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
      await suspended.started;
    });
    await act(async () => {
      useActiveOrders.setState(state => {
        const activeOrders = new Map(state.activeOrders);
        activeOrders.set(orderB.id, { ...orderB, checkoutAttemptId: 'newer-attempt', isLockedForCheckout: false });
        return { activeOrders, currentOrderId: orderC.id };
      });
      suspended.release();
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });
    expect(useActiveOrders.getState().activeOrders.get(orderB.id)).toMatchObject({
      checkoutAttemptId: 'newer-attempt', isLockedForCheckout: true, items: orderB.items
    });
    expect((await db.sales.get(orderB.id)).isLockedForCheckout).toBe(true);
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
  } finally {
    suspended.release();
    suspended.restore();
    hook.unmount();
  }
});

it('hands a failed obsolete-lock release to the existing automatic recovery pass', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const orderB = { ...order, id: 'order-b-release-retry', status: 'open', isSaved: false, checkoutDraft: true };
  const orderC = { ...order, id: 'order-c-release-retry', status: 'open', isSaved: false, checkoutDraft: true };
  await db.sales.bulkPut([orderB, orderC]);
  useActiveOrders.setState({ activeOrders: new Map([[orderB.id, orderB], [orderC.id, orderC]]),
    currentOrderId: orderB.id, isCurrentOrderLocked: false });
  const hook = mount(undefined, { activeOrderId: orderB.id });
  const suspended = suspendNextCheckoutLockCommit(orderB.id);
  const originalUnlock = useActiveOrders.getState().unlockOrder;
  const failedRelease = vi.fn(async () => ({ success: false, code: 'CHECKOUT_RECOVERY_PENDING' }));
  useActiveOrders.setState({ unlockOrder: failedRelease });
  let action;
  try {
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout({ expectedOrderId: orderB.id });
      await suspended.started;
    });
    await act(async () => {
      useActiveOrders.setState({ currentOrderId: orderC.id });
      suspended.release();
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });
    expect(failedRelease).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    vi.useRealTimers();
    await waitFor(async () => {
      expect((await db.sales.get(orderB.id))?.isLockedForCheckout).not.toBe(true);
      expect(useActiveOrders.getState().activeOrders.get(orderB.id)?.isLockedForCheckout).toBe(false);
    });
    expect(useActiveOrders.getState().currentOrderId).toBe(orderC.id);
    expect(useActiveOrders.getState().activeOrders.get(orderC.id)).toMatchObject({
      id: orderC.id, isLockedForCheckout: false, total: orderC.total,
      items: [expect.objectContaining({ id: 'p', quantity: 1, price: 20 })]
    });
    expect(useActiveOrders.getState().activeOrders.get(orderB.id)).toMatchObject({
      isLockedForCheckout: false, checkoutAttemptId: null, items: orderB.items
    });
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);
  } finally {
    vi.useRealTimers();
    suspended.release();
    suspended.restore();
    useActiveOrders.setState({ unlockOrder: originalUnlock });
    hook.unmount();
  }
});

it('rejects actor and tenant changes while the captured checkout target is waiting on Dexie', async () => {
  for (const change of ['actor', 'tenant']) {
    await db.sales.update(order.id, { isLockedForCheckout: false, checkoutAttemptId: null,
      checkoutActorKey: undefined, checkoutActorGeneration: undefined, checkoutRecoveryVersion: undefined });
    useActiveOrders.setState({ activeOrders: new Map([[order.id, { ...order, isLockedForCheckout: false }]]),
      currentOrderId: order.id, isCurrentOrderLocked: false });
    const hook = mount();
    const durableBeforeWait = await db.sales.get(order.id);
    const suspended = suspendNextSalesRead(order.id);
    let action;
    await act(async () => {
      action = hook.result.current.handleInitiateCheckout();
      await suspended.started;
    });
    const originalTenant = tenantState.current;
    if (change === 'actor') grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
    else tenantState.current = { opaqueId: 'tenant-b', databaseName: 'LanzoDB_t_tenant-b', generation: 2 };
    await act(async () => {
      suspended.release(durableBeforeWait);
      await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
    });
    expect((await db.sales.get(order.id)).isLockedForCheckout).toBe(false);
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect(await db.intents.count()).toBe(0);
    suspended.restore();
    hook.unmount();
    tenantState.current = originalTenant;
    grantTestActor({ actorId: 'staff-a', permissions: ['pos'] });
  }
});

it.each(['actor-change', 'selected-order-change'])(
  'keeps Cobrar bound to its captured authority and order while a recovery mutation is pending (%s)', async change => {
    const firstDraft = { ...order, isSaved: false, checkoutDraft: true, status: 'open' };
    await db.sales.put(firstDraft);
    useActiveOrders.setState({ activeOrders: new Map([[order.id, firstDraft]]),
      currentOrderId: order.id, isCurrentOrderLocked: false });
    const hook = mount();
    await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
    const lockedA = await db.sales.get(order.id);
    let finishProjection;
    let markProjectionStarted;
    const projectionStarted = new Promise(resolve => { markProjectionStarted = resolve; });
    const originalLoad = useActiveOrders.getState().loadOrdersFromDB;
    useActiveOrders.setState({ loadOrdersFromDB: vi.fn(() => new Promise(resolve => {
      finishProjection = resolve;
      markProjectionStarted();
    })) });

    const orderB = { ...order, id: 'order-b', isSaved: false, checkoutDraft: true, status: 'open' };
    const orderC = { ...order, id: 'order-c', isSaved: false, checkoutDraft: true, status: 'open' };
    if (change === 'selected-order-change') {
      await db.sales.bulkPut([orderB, orderC]);
      useActiveOrders.setState({ activeOrders: new Map([[order.id, lockedA], [orderB.id, orderB], [orderC.id, orderC]]),
        currentOrderId: orderB.id, isCurrentOrderLocked: false });
    }
    let recovery;
    await act(async () => {
      recovery = hook.result.current.recoverInterruptedCheckouts({ reason: 'held-release-projection' });
      await projectionStarted;
    });

    const originalActor = actorRuntimeController.capture('pos');
    let checkoutAction;
    await act(async () => {
      checkoutAction = hook.result.current.handleInitiateCheckout();
      await Promise.resolve();
    });
    if (change === 'actor-change') grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
    else useActiveOrders.setState({ currentOrderId: orderC.id });

    try {
      finishProjection();
      await act(async () => {
        if (change === 'actor-change') {
          await expect(recovery).rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
        } else {
          await recovery;
        }
        await expect(checkoutAction).resolves.toMatchObject({
          success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE'
        });
      });
      expect((await db.sales.get(order.id)).isLockedForCheckout).toBe(false);
      expect((await db.sales.get(order.id)).checkoutAttemptId).toBeNull();
      for (const targetId of [orderB.id, orderC.id]) {
        const durable = await db.sales.get(targetId);
        if (change === 'selected-order-change') {
          expect(durable).toMatchObject({ status: 'open' });
          expect(durable.isLockedForCheckout).not.toBe(true);
        }
        else expect(durable).toBeUndefined();
        expect(useActiveOrders.getState().activeOrders.get(targetId)?.isLockedForCheckout).not.toBe(true);
      }
      expect(hook.modal.openModal).toHaveBeenCalledTimes(1);
      expect(await db.intents.count()).toBe(0);
      expect(await db.transaction_log.count()).toBe(0);
      expect(await db.inventory_events.count()).toBe(0);
    } finally {
      useActiveOrders.setState({ loadOrdersFromDB: originalLoad });
      hook.unmount();
      if (change === 'actor-change') grantTestActor({ actorId: originalActor.actorId, permissions: ['pos'] });
    }
  }
);

it('rejects an A→B→A checkout selection race without creating a lock or modal', async () => {
  const hook = mount();
  const suspended = suspendNextSalesRead(order.id);
  let action;
  await act(async () => {
    action = hook.result.current.handleInitiateCheckout();
    await suspended.started;
  });
  await act(async () => {
    useActiveOrders.setState({ currentOrderId: 'order-b' });
    useActiveOrders.setState({ currentOrderId: order.id });
    suspended.release(order);
    await expect(action).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  expect((await db.sales.get(order.id))?.isLockedForCheckout).not.toBe(true);
  expect(hook.modal.openModal).not.toHaveBeenCalled();
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  suspended.restore();
  hook.unmount();
});

it('keeps one owner when two rapid checkout actions race the first Dexie read', async () => {
  const durableBeforeWait = await db.sales.get(order.id);
  const hook = mount();
  const suspended = suspendNextSalesRead(order.id);
  let firstAction;
  await act(async () => {
    firstAction = hook.result.current.handleInitiateCheckout();
    await suspended.started;
  });
  let secondResult;
  await act(async () => { secondResult = await hook.result.current.handleInitiateCheckout(); });
  expect(secondResult).toMatchObject({ success: true });
  await act(async () => {
    suspended.release(durableBeforeWait);
    await expect(firstAction).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  const current = await db.sales.get(order.id);
  expect(current).toMatchObject({ isLockedForCheckout: true });
  expect(current.checkoutAttemptId).toBeTruthy();
  expect(hook.modal.openModal).toHaveBeenCalledTimes(1);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  suspended.restore();
  hook.unmount();
});

it('stops a payment preflight after an A→B→A selection race before FIN01 dispatch', async () => {
  let resolveIntegrity;
  const verifyIntegrity = vi.fn(() => new Promise(resolve => { resolveIntegrity = resolve; }));
  const hook = mount(verifyIntegrity);
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const locked = await db.sales.get(order.id);
  hook.modal.activeModal = 'payment';
  hook.rerender();
  const owner = hook.result.current.getPaymentModalOwner();
  let submission;
  await act(async () => {
    submission = hook.result.current.handleProcessOrder({ paymentMethod: 'tarjeta', amountPaid: 20 }, false, null, owner);
    await waitFor(() => expect(verifyIntegrity).toHaveBeenCalledTimes(1));
  });
  await act(async () => {
    useActiveOrders.setState({ currentOrderId: 'order-b' });
    useActiveOrders.setState({ currentOrderId: order.id });
    resolveIntegrity(true);
    await expect(submission).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  expect((await db.sales.get(order.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
  expect((await db.sales.get(order.id)).isLockedForCheckout).toBe(true);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  expect(hook.modal.openModal).toHaveBeenCalledTimes(1);
  hook.unmount();
});

it('does not advance QuickCaja to payment after its opening resolves in another context', async () => {
  let resolveOpening;
  const openCash = vi.fn(() => new Promise(resolve => { resolveOpening = resolve; }));
  const hook = mount(undefined, { abrirCaja: openCash });
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const locked = await db.sales.get(order.id);
  hook.modal.activeModal = 'quickCaja';
  hook.rerender();
  const owner = hook.result.current.getCheckoutModalOwner();
  let opening;
  await act(async () => {
    opening = hook.result.current.handleQuickCajaSubmit({ openingAmount: 0 }, owner);
    await waitFor(() => expect(openCash).toHaveBeenCalledTimes(1));
  });
  await act(async () => {
    useActiveOrders.setState({ currentOrderId: 'order-b' });
    resolveOpening(true);
    await expect(opening).resolves.toMatchObject({ success: false, ignored: true, cashOpened: true,
      code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  expect(hook.modal.openModal).toHaveBeenCalledTimes(1);
  expect((await db.sales.get(order.id)).checkoutAttemptId).toBe(locked.checkoutAttemptId);
  expect((await db.sales.get(order.id)).isLockedForCheckout).toBe(true);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  hook.unmount();
});

it.each(['automatic', 'manual'])(
  'defers %s financial projection while Payment B is active and resumes it once after close', async recoveryMode => {
  vi.stubGlobal('crypto', webcrypto);
  const actor = actorRuntimeController.capture('pos');
  const firstDraft = { ...order, isSaved: false, checkoutDraft: true, status: 'open' };
  await db.sales.put(firstDraft);
  useActiveOrders.setState({ activeOrders: new Map([[order.id, firstDraft]]), currentOrderId: order.id,
    isCurrentOrderLocked: false });
  const ownerHook = mount();
  await act(async () => { expect(await ownerHook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const lockedA = await db.sales.get(order.id);
  ownerHook.unmount();

  const requestPayload = { sale: { local_sale_id: order.id }, items: [], payments: [] };
  const binding = { operationType: 'sale.cashier', cashSessionId: 'cash-a', cashStationId: 'station-a' };
  const evidence = await financialRequestHashV1({ ...binding, request: requestPayload, actorKey: actor.actorKey });
  const dispatchAt = new Date().toISOString();
  const intent = {
    ...binding, ...evidence, id: 'intent-projection-a', idempotencyKey: 'key-projection-a', ledgerVersion: 1,
    requestContractVersion: 1, requestPayload, status: 'PENDING_RECEIPT', lastReceiptStatus: 'PROCESSING',
    dispatchAttemptCount: 1, recoveryAttemptCount: 0, firstDispatchAt: dispatchAt, lastDispatchAt: dispatchAt,
    projectionStatus: 'PENDING', responsePayload: null, completedAt: null,
    originActorKey: actor.actorKey, originActorType: actor.actorType,
    originActorId: actor.actorId, originActorSessionId: actor.sessionId, originActorGeneration: actor.generation,
    originTenantOpaqueId: actor.tenant.opaqueId, originTenantDatabaseName: actor.tenant.databaseName,
    originTenantGeneration: actor.tenant.generation, originDeviceRef: actor.deviceRef
  };
  await db.sales.update(order.id, { checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey, checkoutDirectReviewHashV1: intent.requestHash });
  await db.intents.put(intent);

  const secondDraft = { ...order, id: 'order-b', isSaved: false, checkoutDraft: true, status: 'open' };
  await db.sales.put(secondDraft);
  useActiveOrders.setState({ activeOrders: new Map([[order.id, lockedA], [secondDraft.id, secondDraft]]),
    currentOrderId: recoveryMode === 'automatic' ? secondDraft.id : order.id, isCurrentOrderLocked: false });

  recoveryHarness.calls = [];
  recoveryHarness.mode = { cloudEnabled: true, licenseKey: 'test-license' };
  let resolveFirstRecovery;
  const project = vi.fn(async ({ intent: current }) => {
    await db.intents.update(current.id, { projectionStatus: 'APPLIED', projectionErrorCode: null });
    return { success: true, intentId: current.id };
  });
  recoveryHarness.projection = project;
  recoveryHarness.implementation = options => {
    if (recoveryHarness.calls.length === 1) return new Promise(resolve => { resolveFirstRecovery = resolve; });
    return (async () => {
      const current = await db.intents.get(options.intentId);
      await options.project({ intent: current, actorHandle: options.actorHandle });
      return { outcome: 'projection_applied' };
    })();
  };
  const coordinated = recoveryHarness.calls;

  const hook = mount();
  let firstRecovery;
  await act(async () => {
    firstRecovery = recoveryMode === 'automatic'
      ? hook.result.current.recoverInterruptedCheckouts({ reason: 'projection-test' })
      : hook.result.current.handleInitiateCheckout();
    await Promise.resolve();
  });
  await waitFor(() => expect(coordinated).toHaveLength(1), { timeout: 2000 });
  if (recoveryMode === 'manual') {
    expect(hook.result.current.handleInitiateCheckout()).toBe(firstRecovery);
    expect(hook.result.current.checking?.attemptId).toBe(lockedA.checkoutAttemptId);
    expect((await db.sales.get(order.id)).checkoutParkedAttemptId).toBe(lockedA.checkoutAttemptId);
    expect((await db.intents.get(intent.id)).dispatchAttemptCount).toBe(1);
    expect(hook.modal.openModal).not.toHaveBeenCalled();
  }
  const receipt = { sale: { id: 'remote-sale-a', folio: 'F-REMOTE-A' } };
  await db.intents.update(intent.id, { status: 'COMPLETED', lastReceiptStatus: 'COMPLETED',
    responsePayload: receipt, projectionStatus: 'PENDING' });
  if (recoveryMode === 'manual') useActiveOrders.setState({ currentOrderId: secondDraft.id });
  await act(async () => {
    expect(await hook.result.current.handleInitiateCheckout({ expectedOrderId: secondDraft.id }))
      .toMatchObject({ success: true });
  });
  hook.modal.activeModal = 'payment';
  hook.rerender();
  const firstAttempt = await db.intents.get(intent.id);
  await expect(coordinated[0].project({ intent: firstAttempt, actorHandle: coordinated[0].actorHandle }))
    .rejects.toMatchObject({ code: 'CHECKOUT_RECOVERY_DEFERRED' });
  expect(project).not.toHaveBeenCalled();
  resolveFirstRecovery({ outcome: 'receipt_confirmed' });
  await act(async () => {
    if (recoveryMode === 'automatic') await firstRecovery;
    else await expect(firstRecovery).resolves.toMatchObject({ success: false, ignored: true, code: 'CHECKOUT_ACTION_OBSOLETE' });
  });
  await waitFor(async () => expect((await db.intents.get(intent.id)).responsePayload).toEqual(receipt));
  expect((await db.intents.get(intent.id)).projectionStatus).toBe('PENDING');
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);

  const paymentOwner = hook.result.current.getPaymentModalOwner();
  await act(async () => { expect(await hook.result.current.handlePaymentModalClose(paymentOwner)).toMatchObject({ success: true, closed: true }); });
  hook.modal.activeModal = null;
  hook.rerender();
  await waitFor(() => expect(project).toHaveBeenCalledTimes(1));
  expect((await db.intents.get(intent.id)).responsePayload).toEqual(receipt);
  expect((await db.intents.get(intent.id)).projectionStatus).toBe('APPLIED');
  expect(coordinated).toHaveLength(2);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  hook.unmount();
  }
);

it('reconciles an already durable release into the latest in-memory cart without reloading or dispatching', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const durableBefore = await db.table('sales').get(order.id);
  const originalLoadOrders = useActiveOrders.getState().loadOrdersFromDB;
  const failLoadOrders = vi.fn(async () => { throw new Error('SYNTHETIC_RELOAD_INTERRUPTION'); });
  useActiveOrders.setState({ loadOrdersFromDB: failLoadOrders });

  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'release-commit-before-ui' }))
      .resolves.toMatchObject({ scanned: 1, protected: 1 });
  });
  const durableAfter = await db.table('sales').get(order.id);
  expect(durableAfter).toMatchObject({ status: 'open', isLockedForCheckout: false, items: directOrder.items });
  expect(durableAfter.checkoutAttemptId).toBeNull();
  expect(durableBefore.checkoutAttemptId).toBeTruthy();
  expect(useActiveOrders.getState().activeOrders.get(order.id).isLockedForCheckout).toBe(true);

  const latest = useActiveOrders.getState().activeOrders.get(order.id);
  useActiveOrders.setState({ activeOrders: new Map([[order.id, { ...latest, items: [{ id: 'p', quantity: 2, price: 20, batch: 'LOT-NEW' }],
    customer: { id: 'customer-latest' }, discount: { type: 'amount', value: 3 }, total: 37 }]]),
    currentOrderId: order.id, isCurrentOrderLocked: true });
  await act(async () => {
    const summary = await hook.result.current.recoverInterruptedCheckouts({ reason: 'retry-release-projection' });
    await expect(Promise.resolve(summary))
      .resolves.toMatchObject({ scanned: 1, recoveredEditable: 1, protected: 0 });
  });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toMatchObject({
    isLockedForCheckout: false, items: [{ id: 'p', quantity: 2, price: 20, batch: 'LOT-NEW' }],
    total: 37, customer: { id: 'customer-latest' }, discount: { type: 'amount', value: 3 }
  });
  expect(failLoadOrders).toHaveBeenCalledTimes(1);

  const newAttemptId = 'later-financial-attempt';
  const currentActor = actorRuntimeController.capture('pos');
  const releasedDurable = await db.table('sales').get(order.id);
  const newAttempt = checkoutAttemptFields(releasedDurable, newAttemptId, currentActor, new Date().toISOString());
  await db.table('sales').update(order.id, { ...newAttempt, isLockedForCheckout: true,
    checkoutFinancialIntentId: 'intent-from-later-attempt', checkoutFinancialIdempotencyKey: 'later-key' });
  const currentOrder = useActiveOrders.getState().activeOrders.get(order.id);
  useActiveOrders.setState({ activeOrders: new Map([[order.id, { ...currentOrder, ...newAttempt, isLockedForCheckout: true,
    checkoutFinancialIntentId: 'intent-from-later-attempt', checkoutFinancialIdempotencyKey: 'later-key' }]]),
    currentOrderId: order.id, isCurrentOrderLocked: true });
  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'later-attempt-must-stay-protected' }))
      .resolves.toMatchObject({ scanned: 1, recoveredEditable: 0, protected: 1 });
  });
  expect((await db.table('sales').get(order.id)).checkoutAttemptId).toBe(newAttemptId);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toMatchObject({
    checkoutAttemptId: newAttemptId, isLockedForCheckout: true,
    checkoutFinancialIntentId: 'intent-from-later-attempt'
  });
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  useActiveOrders.setState({ loadOrdersFromDB: originalLoadOrders });
  hook.unmount();
});

it('automatically retries a durable release whose first local projection failed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.sales.put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const originalLoad = useActiveOrders.getState().loadOrdersFromDB;
  let loadCalls = 0;
  useActiveOrders.setState({ loadOrdersFromDB: async (...args) => {
    loadCalls += 1;
    if (loadCalls === 1) throw new Error('SYNTHETIC_PROJECTION_FAILURE');
    return originalLoad(...args);
  } });

  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'durable-release-projection-failure' }))
      .resolves.toMatchObject({ scanned: 1, protected: 1, recoveredEditable: 0 });
  });
  const durableReleased = await db.sales.get(directOrder.id);
  expect(durableReleased).toMatchObject({ isLockedForCheckout: false, checkoutAttemptId: null });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  vi.useRealTimers();
  await waitFor(() => expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(false));
  expect((await db.sales.get(directOrder.id)).isLockedForCheckout).toBe(false);
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id)).toMatchObject({
    items: directOrder.items, total: directOrder.total, checkoutAttemptId: null
  });
  expect(loadCalls).toBe(1);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  expect(await db.menu.get('p')).toMatchObject({ stock: 10 });
  useActiveOrders.setState({ loadOrdersFromDB: originalLoad });
  hook.unmount();
});

it('bounds persistent durable-release view retries and lets Verify repair once storage recovers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.sales.put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const originalLoad = useActiveOrders.getState().loadOrdersFromDB;
  const originalReconcile = useActiveOrders.getState().reconcileReleasedCheckoutInMemory;
  useActiveOrders.setState({
    loadOrdersFromDB: vi.fn(async () => { throw new Error('SYNTHETIC_VIEW_RELOAD_FAILURE'); }),
    reconcileReleasedCheckoutInMemory: vi.fn(async () => { throw new Error('SYNTHETIC_VIEW_RECONCILE_FAILURE'); })
  });

  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'persistent-durable-release-view-failure' }))
      .resolves.toMatchObject({ scanned: 1, protected: 1, recoveredEditable: 0 });
  });
  expect(await db.sales.get(directOrder.id)).toMatchObject({ isLockedForCheckout: false, checkoutAttemptId: null });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);
  expect(vi.getTimerCount()).toBe(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setImmediate(resolve));
  });
  expect(vi.getTimerCount()).toBe(1);
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setImmediate(resolve));
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);

  useActiveOrders.setState({
    loadOrdersFromDB: originalLoad,
    reconcileReleasedCheckoutInMemory: originalReconcile
  });
  await act(async () => {
    await expect(hook.result.current.handleInitiateCheckout({ expectedOrderId: directOrder.id }))
      .resolves.toMatchObject({ success: true, code: 'CHECKOUT_RECOVERED_UNSENT', viewConverged: true });
  });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id)).toMatchObject({
    isLockedForCheckout: false, checkoutAttemptId: null, items: directOrder.items, total: directOrder.total
  });
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  useActiveOrders.setState({ loadOrdersFromDB: originalLoad,
    reconcileReleasedCheckoutInMemory: originalReconcile });
  hook.unmount();
});

it('manual checkout verification reconciles a durable release without FIN01 or a new attempt', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.sales.put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const notices = [];
  const record = e => notices.push(e.detail);
  window.addEventListener('lanzo:checkout-recovery-result', record);
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const originalLoad = useActiveOrders.getState().loadOrdersFromDB;
  useActiveOrders.setState({ loadOrdersFromDB: async () => { throw new Error('SYNTHETIC_PROJECTION_FAILURE'); } });
  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'manual-release-projection-failure' }))
      .resolves.toMatchObject({ scanned: 1, protected: 1, recoveredEditable: 0 });
  });
  const protectedNotice = notices.at(-1);
  expect(protectedNotice.state).toBe('protected');
  const released = await db.sales.get(directOrder.id);
  expect(released).toMatchObject({ isLockedForCheckout: false, checkoutAttemptId: null });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);

  await act(async () => {
    await expect(hook.result.current.handleInitiateCheckout({ expectedOrderId: directOrder.id }))
      .resolves.toMatchObject({ success: true, code: 'CHECKOUT_RECOVERED_UNSENT', viewConverged: true });
  });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id)).toMatchObject({
    isLockedForCheckout: false, checkoutAttemptId: null, items: directOrder.items, total: directOrder.total
  });
  window.removeEventListener('lanzo:checkout-recovery-result', record);
  expect(notices.at(-1)).toMatchObject({ state: 'recovered', orderId: directOrder.id,
    checkoutAttemptId: protectedNotice.checkoutAttemptId, contextIdentity: protectedNotice.contextIdentity });
  expect(notices.at(-1).message).toMatch(/pago externo/);
  expect(await db.sales.count()).toBe(1);
  expect((await db.sales.get(directOrder.id)).items[0]).toMatchObject(directOrder.items[0]);
  expect(await db.intents.count()).toBe(0);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  useActiveOrders.setState({ loadOrdersFromDB: originalLoad });
  hook.unmount();
});

it('preserves an accredited discount rollback reason when Verify repairs the released order view', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const directOrder = { ...order, isSaved: false, checkoutDraft: true, status: 'open' };
  await db.sales.put(directOrder);
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]),
    currentOrderId: directOrder.id, isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const actor = actorRuntimeController.capture('pos');
  const payload = { sale: { local_sale_id: directOrder.id }, items: [], payments: [] };
  const binding = { operationType: 'sale.cashier', cashSessionId: 'cash-a', cashStationId: 'station-a' };
  const evidence = await financialRequestHashV1({ ...binding, request: payload, actorKey: actor.actorKey });
  const dispatchedAt = new Date().toISOString();
  const intent = {
    ...binding, ...evidence, id: 'intent-discount-rollback',
    idempotencyKey: `sales.cloud_commit:${directOrder.id}:device-qa`,
    ledgerVersion: 1, requestContractVersion: 1, requestPayload: payload, status: 'BLOCKED',
    lastReceiptStatus: 'SERVER_ROLLBACK', lastProtocolCode: 'DISCOUNT_REASON_REQUIRED',
    responsePayload: null, completedAt: null,
    dispatchAttemptCount: 1, recoveryAttemptCount: 0, firstDispatchAt: dispatchedAt, lastDispatchAt: dispatchedAt,
    projectionStatus: 'PENDING', originActorKey: actor.actorKey, originActorType: actor.actorType,
    originActorId: actor.actorId, originActorSessionId: actor.sessionId, originActorGeneration: actor.generation,
    originTenantOpaqueId: actor.tenant.opaqueId, originTenantDatabaseName: actor.tenant.databaseName,
    originTenantGeneration: actor.tenant.generation, originDeviceRef: actor.deviceRef
  };
  const locked = await db.sales.get(directOrder.id);
  await db.sales.update(directOrder.id, { checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey });
  await db.intents.put(intent);
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, { ...locked,
    checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: intent.idempotencyKey }]]),
    currentOrderId: directOrder.id, isCurrentOrderLocked: true });

  const originalLoad = useActiveOrders.getState().loadOrdersFromDB;
  const failedLoad = vi.fn(async () => { throw new Error('SYNTHETIC_PROJECTION_FAILURE'); });
  useActiveOrders.setState({ loadOrdersFromDB: failedLoad });
  let rollbackSummary;
  await act(async () => {
    rollbackSummary = await hook.result.current.recoverInterruptedCheckouts({ reason: 'rollback-release-view-failure' });
    expect(rollbackSummary).toMatchObject({ scanned: 1, protected: 1 });
  });
  expect(await db.sales.get(directOrder.id)).toMatchObject({ isLockedForCheckout: false, checkoutAttemptId: null });
  expect((await db.intents.get(intent.id)).status).toBe('ABORTED');
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id).isLockedForCheckout).toBe(true);

  useActiveOrders.setState({ loadOrdersFromDB: originalLoad });
  await act(async () => {
    await expect(hook.result.current.handleInitiateCheckout({ expectedOrderId: directOrder.id }))
      .resolves.toMatchObject({ success: true, code: 'CHECKOUT_RECOVERED_DISCOUNT_REJECTED', viewConverged: true });
  });
  expect(useActiveOrders.getState().activeOrders.get(directOrder.id)).toMatchObject({
    isLockedForCheckout: false, checkoutAttemptId: null, items: directOrder.items, total: directOrder.total
  });
  expect(await db.intents.count()).toBe(1);
  expect(await db.intents.get(intent.id)).toMatchObject({ status: 'ABORTED', lastProtocolCode: 'DISCOUNT_REASON_REQUIRED' });
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  hook.unmount();
});

it('does not requeue its own tagged recovery completion, but resumes after an external checkout writer', async () => {
  const seedLockedDraft = async () => {
    const directOrder = { ...order, isSaved: false, checkoutDraft: true, status: 'open' };
    await db.sales.put(directOrder);
    useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
      isCurrentOrderLocked: false });
    const ownerHook = mount();
    await act(async () => { expect(await ownerHook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
    const locked = await db.sales.get(directOrder.id);
    ownerHook.unmount();
    useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, locked]]), currentOrderId: directOrder.id,
      isCurrentOrderLocked: true });
    return { directOrder, locked };
  };

  let ownHook;
  let externalHook;
  try {
    const own = await seedLockedDraft();
    const actor = actorRuntimeController.capture('pos');
    let finishOwn;
    const ownWriter = runTrackedActorOperationWithHandle(actor, 'financialIntent.recover',
      () => new Promise(resolve => { finishOwn = resolve; }), null,
      { activitySource: 'pos-checkout-recovery', intentId: 'intent-owned-by-hook' });
    ownHook = mount();
    await act(async () => {
      finishOwn({ outcome: 'receipt_processing' });
      await ownWriter;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((await db.sales.get(own.directOrder.id)).isLockedForCheckout).toBe(true);
    expect(useActiveOrders.getState().activeOrders.get(own.directOrder.id).isLockedForCheckout).toBe(true);
    await act(async () => {
      await expect(ownHook.result.current.recoverInterruptedCheckouts({ reason: 'manual-after-own-recovery' }))
        .resolves.toMatchObject({ recoveredEditable: 1, protected: 0 });
    });
    ownHook.unmount();
    ownHook = null;

    const external = await seedLockedDraft();
    const externalActor = actorRuntimeController.capture('pos');
    let finishExternal;
    const externalWriter = runTrackedActorOperationWithHandle(externalActor, 'sales.processSale',
      () => new Promise(resolve => { finishExternal = resolve; }));
    externalHook = mount();
    await act(async () => {
      finishExternal({ success: true });
      await externalWriter;
    });
    await waitFor(async () => {
      expect(await db.sales.get(external.directOrder.id)).toMatchObject({
        isLockedForCheckout: false, checkoutAttemptId: null
      });
      expect(useActiveOrders.getState().activeOrders.get(external.directOrder.id)).toMatchObject({
        isLockedForCheckout: false, checkoutAttemptId: null
      });
    });
    expect(await db.intents.count()).toBe(0);
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);
  } finally {
    ownHook?.unmount();
    externalHook?.unmount();
  }
});

it.each(['receipt_processing', 'receipt_not_found_no_resend', 'receipt_unavailable'])(
  'lets a persistent %s recovery settle with bounded retries and resumes only for an external writer', async outcome => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('crypto', webcrypto);
    const directOrder = { ...order, isSaved: false, checkoutDraft: true, status: 'open' };
    const actor = actorRuntimeController.capture('pos');
    const attemptId = `attempt-${outcome}`;
    const locked = { ...directOrder, isLockedForCheckout: true,
      ...checkoutAttemptFields(directOrder, attemptId, actor, new Date().toISOString()) };
    await db.sales.put(locked);
    useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, locked]]),
      currentOrderId: directOrder.id, isCurrentOrderLocked: false });
    const hook = mount();
    const payload = { sale: { local_sale_id: directOrder.id }, items: [], payments: [] };
    const binding = { operationType: 'sale.cashier', cashSessionId: 'cash-a', cashStationId: 'station-a' };
    const evidence = await financialRequestHashV1({ ...binding, request: payload, actorKey: actor.actorKey });
    const intent = {
      ...binding, ...evidence, id: `intent-${outcome}`,
      idempotencyKey: `sales.cloud_commit:${directOrder.id}:device-qa`, ledgerVersion: 1,
      requestContractVersion: 1, requestPayload: payload, status: 'PENDING_RECEIPT',
      lastReceiptStatus: outcome === 'receipt_not_found_no_resend' ? 'NOT_FOUND' : 'PROCESSING',
      dispatchAttemptCount: 1, recoveryAttemptCount: 0, projectionStatus: 'PENDING',
      originActorKey: actor.actorKey, originActorType: actor.actorType, originActorId: actor.actorId,
      originActorSessionId: actor.sessionId, originActorGeneration: actor.generation,
      originTenantOpaqueId: actor.tenant.opaqueId, originTenantDatabaseName: actor.tenant.databaseName,
      originTenantGeneration: actor.tenant.generation, originDeviceRef: actor.deviceRef
    };
    await db.sales.update(directOrder.id, { checkoutFinancialIntentId: intent.id,
      checkoutFinancialIdempotencyKey: intent.idempotencyKey, checkoutDirectReviewHashV1: intent.requestHash });
    await db.intents.put(intent);
    useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, { ...locked,
      checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: intent.idempotencyKey,
      checkoutDirectReviewHashV1: intent.requestHash }]]), currentOrderId: directOrder.id, isCurrentOrderLocked: true });

    recoveryHarness.calls = [];
    recoveryHarness.mode = { cloudEnabled: true, licenseKey: 'test-license' };
    recoveryHarness.implementation = options => runTrackedActorOperationWithHandle(
      options.actorHandle,
      'financialIntent.recover',
      async () => ({ outcome }),
      null,
      { activitySource: 'pos-checkout-recovery', intentId: options.intentId }
    );

    await act(async () => {
      await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'persistent-receipt-state' }))
        .resolves.toMatchObject({ scanned: 1, protected: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(recoveryHarness.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      for (let index = 0; index < 20; index += 1) await new Promise(resolve => setImmediate(resolve));
    });
    expect(recoveryHarness.calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      for (let index = 0; index < 20; index += 1) await new Promise(resolve => setImmediate(resolve));
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(await db.sales.get(directOrder.id)).toMatchObject({
      isLockedForCheckout: true, checkoutAttemptId: locked.checkoutAttemptId,
      checkoutFinancialIntentId: intent.id
    });
    expect(await db.intents.get(intent.id)).toMatchObject({
      status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, lastReceiptStatus: intent.lastReceiptStatus
    });
    expect(await db.transaction_log.count()).toBe(0);
    expect(await db.inventory_events.count()).toBe(0);

    const externalWriter = runTrackedActorOperationWithHandle(actor, 'sales.processSale',
      async () => ({ success: true }));
    await externalWriter;
    await act(async () => {
      for (let index = 0; index < 20; index += 1) await new Promise(resolve => setImmediate(resolve));
    });
    expect(recoveryHarness.calls.length).toBeGreaterThan(3);
    expect((await db.sales.get(directOrder.id)).isLockedForCheckout).toBe(true);
    expect((await db.intents.get(intent.id)).dispatchAttemptCount).toBe(1);
    hook.unmount();
  }
);

it('does not apply a durable-release UI token after the actor changes', async () => {
  const directOrder = { ...order, isSaved: false, checkoutDraft: true };
  await db.table('sales').put({ ...directOrder, status: 'open' });
  useActiveOrders.setState({ activeOrders: new Map([[directOrder.id, directOrder]]), currentOrderId: directOrder.id,
    isCurrentOrderLocked: false });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const originalLoadOrders = useActiveOrders.getState().loadOrdersFromDB;
  const failLoadOrders = vi.fn(async () => { throw new Error('SYNTHETIC_RELOAD_INTERRUPTION'); });
  useActiveOrders.setState({ loadOrdersFromDB: failLoadOrders });
  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'release-before-context-switch' }))
      .resolves.toMatchObject({ scanned: 1, protected: 1 });
  });
  const releaseAttemptId = useActiveOrders.getState().activeOrders.get(order.id).checkoutAttemptId;

  grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
  await act(async () => {
    await expect(hook.result.current.recoverInterruptedCheckouts({ reason: 'release-after-context-switch' }))
      .resolves.toMatchObject({ scanned: 0, recoveredEditable: 0 });
  });
  expect((await db.table('sales').get(order.id)).isLockedForCheckout).toBe(false);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toMatchObject({
    checkoutAttemptId: releaseAttemptId, isLockedForCheckout: true
  });
  expect(failLoadOrders).toHaveBeenCalledTimes(1);
  useActiveOrders.setState({ loadOrdersFromDB: originalLoadOrders });
  hook.unmount();
});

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

it.each([
  ['BLOCKED', null], ['CONFLICT', null],
  ...['live', 'invalid', 'foreign', 'tenant', 'device', 'hash', 'missing', 'legacy', 'replacement', 'during-write',
    'sales.processSale', 'financialIntent.recover', 'checkout.verify'].map(control => ['CONFLICT', control])
])('R1.4 verifies a rehydrated %s (%s)', async (status, control) => {
  vi.stubGlobal('crypto', webcrypto);
  const actor = actorRuntimeController.capture('pos');
  const draft = { ...order, status: 'open', isSaved: false, checkoutDraft: true, isLockedForCheckout: true };
  const requestPayload = { sale: { local_sale_id: order.id }, items: [], payments: [] };
  const binding = { operationType: 'sale.cashier', cashSessionId: 'cash-a', cashStationId: 'station-a' };
  const evidence = await financialRequestHashV1({ ...binding, request: requestPayload, actorKey: actor.actorKey });
  const intent = {
    ...binding, ...evidence, requestPayload, id: 'intent', idempotencyKey: 'key', ledgerVersion: 1,
    requestContractVersion: 1, status, lastReceiptStatus: status, dispatchAttemptCount: 1,
    firstDispatchAt: '2026-01-01T00:00:00.000Z', lastDispatchAt: '2026-01-01T00:00:00.000Z',
    originActorKey: actor.actorKey, originActorType: actor.actorType, originActorId: actor.actorId,
    originActorSessionId: actor.sessionId, originActorGeneration: actor.generation,
    originTenantOpaqueId: actor.tenant.opaqueId, originTenantDatabaseName: actor.tenant.databaseName,
    originDeviceRef: actor.deviceRef, recoveryLeaseId: 'residual',
    recoveryLeaseUntil: new Date(Date.now() - 1000).toISOString()
  };
  if (control === 'live') intent.recoveryLeaseUntil = new Date(Date.now() + 60000).toISOString();
  if (control === 'invalid') intent.recoveryLeaseUntil = '0';
  if (control === 'foreign') intent.originActorKey = 'staff:other';
  if (control === 'tenant') intent.originTenantOpaqueId = 'other';
  if (control === 'device') intent.originDeviceRef = 'other';
  if (control === 'hash') intent.requestHash = 'sha256:' + '0'.repeat(64);
  if (control === 'missing') intent.dispatchAttemptCount = 0;
  const row = { ...draft, ...checkoutAttemptFields(draft, 'original', actor, intent.firstDispatchAt),
    checkoutFinancialIntentId: intent.id, checkoutFinancialIdempotencyKey: intent.idempotencyKey };
  if (control === 'legacy') row.checkoutContinuityVersion = null;
  await db.sales.put(row);
  await db.intents.put(intent);
  configureActorOperationalPersistence({ db, stores: STORES });
  const reload = async () => {
    useActiveOrders.setState({ activeOrders: new Map(), currentOrderId: null });
    await useActiveOrders.getState().loadOrdersFromDB();
    await refreshPersistedActorCheckoutOwnership({ tenant: actor.tenant });
  };
  await reload();
  expect(getActorCheckoutOwnerships().map(o => o.orderId)).toContain(order.id);
  const slots = () => countCommercialOrders(useActiveOrders.getState().activeOrders);
  expect(slots()).toBe(1);
  const hook = mount();
  const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
  const gate = Promise.withResolvers();
  let writer, result;
  const race = control === 'replacement' || control?.includes('.');
  const startDuringWrite = changes => {
    if (changes.checkoutParkedAttemptId) {
      writer = runTrackedActorOperationWithHandle(actor, 'sales.processSale', () => gate.promise);
    }
  };
  if (control === 'during-write') db.sales.hook('updating', startDuringWrite);
  if (race) {
    vi.spyOn(webcrypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      if (control === 'replacement') {
        intent.recoveryLeaseId = 'another-expired-owner';
        await db.intents.put(intent);
      } else {
        writer = runTrackedActorOperationWithHandle(actor, control, () => gate.promise);
      }
      return digest(...args);
    });
  }
  try {
    await act(async () => { result = await hook.result.current.handleInitiateCheckout({ expectedOrderId: order.id }); });
    if (race) expect(webcrypto.subtle.digest).toHaveBeenCalled();
  } finally {
    db.sales.hook('updating').unsubscribe(startDuringWrite);
    gate.resolve();
    await writer;
    hook.unmount();
  }
  await reload();
  expect(await db.intents.toArray()).toEqual([intent]);
  expect(await db.transaction_log.count()).toBe(0);
  expect(await db.inventory_events.count()).toBe(0);
  expect(await db.menu.get('p')).toMatchObject({ stock: 10 });
  expect(slots()).toBe(control ? 1 : 0);
  if (control === 'during-write') expect(writer).toBeDefined();
  if (control) {
    expect(result.commerciallyParked).not.toBe(true);
    if (['sales.processSale', 'financialIntent.recover', 'during-write'].includes(control)) {
      await waitFor(async () => expect(await db.sales.get(order.id)).toMatchObject({
        checkoutParkedAttemptId: 'original', checkoutDirectReviewHashV1: intent.requestHash
      }));
      expect(slots()).toBe(0);
      expect(await db.intents.get(intent.id)).toEqual(intent);
    } else {
      expect(await db.sales.toArray()).toEqual([row]);
    }
    return;
  }
  expect(result).toMatchObject({ commerciallyParked: true, financialStatus: status });
  expect(await db.sales.toArray()).toEqual([{ ...row, checkoutParkedAttemptId: 'original', checkoutDirectReviewHashV1: intent.requestHash }]);
  expect(getActorCheckoutOwnerships().map(o => o.orderId)).not.toContain(order.id);

  const id = useActiveOrders.getState().currentOrderId;
  expect(id).toMatch(/^sal_/);
  const parked = await db.sales.get(order.id);
  await db.menu.update('p', { trackStock: true });
  await salesRepository.executeSaleTransaction({
    id, items: [{ id: 'p', quantity: 1, price: 20 }], total: 20,
    paymentMethod: 'tarjeta', payments: [{ method: 'tarjeta', amount: 20 }]
  }, [], { assertAuthorized: () => actor.assertCurrent('pos') });
  expect(await db.sales.where('status').equals('closed').toArray()).toMatchObject([
    { id, total: 20, payments: [{ method: 'tarjeta', amount: 20 }] }
  ]);
  expect(await db.transaction_log.toArray()).toMatchObject([
    { saleId: id, status: 'COMPLETED', type: 'SALE', amount: 20 }
  ]);
  expect(await db.inventory_events.toArray()).toMatchObject([{ saleId: id, delta: -1 }]);
  expect(await db.menu.get('p')).toMatchObject({ stock: 9 });
  expect(await db.sales.get(order.id)).toEqual(parked);
  expect(await db.intents.toArray()).toEqual([intent]);
});

it.each(['case22', 'orphan', 'alias', 'clean'])('R2 D01 modal cleanup %s', async kind => {
  const draft = { ...order, isSaved: false, checkoutDraft: true };
  useActiveOrders.setState({ activeOrders: new Map([[order.id, draft]]) });
  await db.sales.put({ ...draft, status: 'open' });
  const hook = mount();
  await act(async () => { expect(await hook.result.current.handleInitiateCheckout()).toMatchObject({ success: true }); });
  const locked = await db.sales.get(order.id);
  expect(locked.checkoutRecoveryVersion).toBe(1);
  if (kind === 'case22') await db.transaction_log.add({ id: 'commit', saleId: order.id, type: 'SALE', status: 'COMPLETED' });
  if (kind === 'orphan') await db.intents.add({ id: 'partial', requestPayload: { sale: { local_sale_id: order.id } } });
  if (kind === 'alias') await db.intents.add({ id: 'alternate', operationType: 'sale.cashier', canonicalRequest: { sale: { localSaleId: order.id } } });
  await act(async () => { await hook.result.current.handlePaymentModalClose(); });
  const state = useActiveOrders.getState();
  const current = state.activeOrders.get(state.currentOrderId);
  if (kind === 'clean') {
    expect(state.currentOrderId).not.toBe(order.id);
    expect(await db.sales.get(order.id)).toBeUndefined();
    await expect(salesRepository.executeSaleTransaction({
      ...draft, status: 'closed', timestamp: new Date().toISOString(), paymentMethod: 'tarjeta',
      localCheckoutAttemptId: locked.checkoutAttemptId, checkoutAttemptId: locked.checkoutAttemptId,
      checkoutActorKey: locked.checkoutActorKey, localCommitBinding: { actorKey: locked.checkoutActorKey }
    }, [])).rejects.toMatchObject({ details: { originalError: 'LOCAL_CHECKOUT_ATTEMPT_MISMATCH' } });
  } else expect(state.currentOrderId).toBe(order.id);
  expect(current.isLockedForCheckout).toBe(kind !== 'clean');
  expect(current.items).toEqual(draft.items);
  if (kind !== 'clean') expect(await db.sales.get(order.id)).toEqual(locked);
  expect(await db.transaction_log.count()).toBe(kind === 'case22' ? 1 : 0);
  expect(await db.inventory_events.count()).toBe(0);
  expect((await db.menu.get('p')).stock).toBe(10);
  hook.unmount();
  forgetPrepaymentCheckout(order.id, locked.checkoutAttemptId);
});

const createAppliedVisualReconciliation = async ({ related = null } = {}) => {
  const actor = actorRuntimeController.capture('pos');
  const attemptId = 'attempt-d08';
  const now = new Date().toISOString();
  const requestPayload = { sale: { local_sale_id: order.id }, items: [], payments: [] };
  const financialProof = await financialRequestHashV1({ operationType: 'sale.cashier', request: requestPayload,
    actorKey: actor.actorKey });
  const linkedIntent = {
    ...financialProof,
    id: 'intent-d08', operationType: 'sale.cashier',
    idempotencyKey: `sales.cloud_commit:${order.id}:device-a`,
    ledgerVersion: 1, requestContractVersion: 1,
    requestPayload,
    status: 'COMPLETED', lastReceiptStatus: 'COMPLETED', projectionStatus: 'APPLIED',
    responsePayload: { sale: { id: 'cloud-sale-d08' }, inventory_effects: [{ id: 'inventory-effect-d08' }] },
    firstDispatchAt: now, lastDispatchAt: now, dispatchAttemptCount: 1,
    originActorKey: actor.actorKey, originActorId: actor.actorId, originActorType: actor.actorType,
    originActorGeneration: actor.generation, originActorSessionId: actor.sessionId,
    originDeviceRef: actor.deviceRef, originTenantOpaqueId: actor.tenant.opaqueId,
    originTenantDatabaseName: actor.tenant.databaseName
  };
  const draft = { ...order, status: 'open', isSaved: false, checkoutDraft: true, isLockedForCheckout: true };
  const parked = {
    ...draft, ...checkoutAttemptFields(draft, attemptId, actor, now),
    checkoutFinancialIntentId: linkedIntent.id,
    checkoutFinancialIdempotencyKey: linkedIntent.idempotencyKey,
    checkoutParkedAttemptId: attemptId,
    checkoutDirectReviewHashV1: linkedIntent.requestHash
  };
  const committedSale = {
    ...order, status: 'closed', isLockedForCheckout: true, checkoutAttemptId: attemptId,
    sourceMode: 'cloud_committed', cloudSalesSyncStatus: 'synced', cloudSaleId: 'cloud-sale-d08',
    items: [{ id: 'line-d08', productId: 'product-d08', product_id: 'product-d08', variantId: 'variant-d08', batchId: 'batch-d08',
      quantity: 1, price: 20, discountAmount: 0, taxAmount: 0, lineSubtotal: 20, lineTotal: 20, line_total: 20,
      batchesUsed: [{ batchId: 'batch-d08', quantity: 1 }], inventoryReservation: { id: 'reservation-d08' } }],
    paymentMethod: 'efectivo', payments: [{ amount: 20, method: 'cash', cashMovementId: 'cash-d08' }],
    inventoryEffectStatus: 'applied'
  };
  const log = { id: 'log-d08', saleId: order.id, type: 'CLOUD_SALE', status: 'COMPLETED',
    sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-d08' };
  const cashMovement = { id: 'cash-d08', saleId: order.id, amount: 20, type: 'sale' };
  const independentCart = { ...order, id: 'cart-d08-b', isSaved: false };
  await db.sales.put(committedSale);
  await db.intents.put(linkedIntent);
  await db.transaction_log.put(log);
  await db.table(STORES.MOVIMIENTOS_CAJA).put(cashMovement);
  if (related) await db.intents.put(related);
  useActiveOrders.setState({ activeOrders: new Map([[order.id, parked], [independentCart.id, independentCart]]),
    currentOrderId: independentCart.id });

  const reconcile = () => useActiveOrders.getState().reconcileParkedCloudCheckout({
    orderId: order.id, intentId: linkedIntent.id, actorHandle: actor, checkoutAttemptId: attemptId
  });
  return { actor, attemptId, linkedIntent, committedSale, log, cashMovement, parked, independentCart, reconcile };
};

const isFinalAppliedReconciliation = args => {
  const tables = args.slice(1, -1).flat();
  return args[0] === 'rw' && [STORES.SALES, STORES.TRANSACTION_LOG, STORES.FINANCIAL_INTENTS]
    .every(name => tables.some(table => table?.name === name));
};

const appliedReconciliationStoreSnapshot = async () => {
  const names = [STORES.SALES, STORES.TRANSACTION_LOG, STORES.FINANCIAL_INTENTS,
    STORES.MOVIMIENTOS_CAJA, STORES.INVENTORY_EVENTS];
  const rows = await Promise.all(names.map(name => db.table(name).toArray()));
  return Object.fromEntries(names.map((name, index) => [name, rows[index]]));
};

it.each([
  ['pending linked attempt', { id: 'related-pending', status: 'PENDING_RECEIPT',
    requestPayload: { sale: { local_sale_id: order.id } } }],
  ['root saleId alias', { id: 'related-root-sale-id', saleId: order.id }],
  ['root orderId alias', { id: 'related-root-order-id', orderId: order.id }],
  ['root localSaleId alias', { id: 'related-root-local-sale-id', localSaleId: order.id }],
  ['root local_sale_id alias', { id: 'related-root-local-sale-id-snake', local_sale_id: order.id }],
  ['incomplete alias without operation type', { id: 'related-alias', status: 'PENDING_RECEIPT',
    canonicalRequest: { sale: { localSaleId: order.id } } }],
  ['incomplete checkout binding', { id: 'related-binding', status: 'BLOCKED', checkoutBinding: { orderId: order.id } }],
  ['invalid historical abort', { id: 'related-invalid-abort', operationType: 'sale.cashier',
    idempotencyKey: `sales.cloud_commit:${order.id}:device-a`, status: 'ABORTED',
    requestPayload: { sale: { local_sale_id: order.id } }, lastRecoveryCode: 'FINANCIAL_CHECKOUT_RELEASED_UNSENT',
    lastProtocolCode: 'CHECKOUT_ABORTED_BEFORE_DISPATCH', lastReceiptStatus: 'NOT_DISPATCHED' }]
])('D08 protects APPLIED reconciliation when a second %s references the order', async (_label, related) => {
  const fixture = await createAppliedVisualReconciliation({ related });
  expect(ownsDurableCheckout(fixture.parked, fixture.attemptId, fixture.actor)).toBe(true);
  expect(hasBoundDispatchedDirectReview(fixture.parked, fixture.linkedIntent)).toBe(true);
  expect(hasCommittedCheckoutReceipt({ ...fixture.committedSale, isLockedForCheckout: true }, [fixture.log])).toBe(true);
  const beforeIntentRows = await db.intents.toArray();
  const result = await fixture.reconcile();
  expect(result).toMatchObject({ outcome: 'related_conflict' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(useActiveOrders.getState().activeOrders.get(fixture.independentCart.id)).toEqual(fixture.independentCart);
  expect(await db.intents.toArray()).toEqual(beforeIntentRows);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.get('log-d08')).toEqual(fixture.log);
  expect(await db.inventory_events.count()).toBe(0);
});

it.each(['attemptId', 'checkout_attempt_id', 'localCheckoutAttemptId', 'binding', 'operation'])(
  'D08.5 protects against a pending intent linked by %s', async alias => {
    const reference = alias === 'binding' ? { checkoutBinding: { checkoutAttemptId: 'attempt-d08' } }
      : alias === 'operation' ? { financialIntentId: 'intent-d08' } : { [alias]: 'attempt-d08' };
    const fixture = await createAppliedVisualReconciliation({ related: {
      id: 'pending', status: 'PENDING_RECEIPT', ...reference
    } });
    const before = await appliedReconciliationStoreSnapshot();
    await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'related_conflict' });
    expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
    expect(await appliedReconciliationStoreSnapshot()).toEqual(before);
  });

it.each([
  'intent', 'sale', 'late intent', 'late sale', 'partial sale', 'partial intent',
  'conflicting sale', 'conflicting intent', 'binding', 'original', 'unrelated'
])('D08.9 requires exclusive Cloud identity: %s', async kind => {
  const fixture = await createAppliedVisualReconciliation();
  const cloudId = fixture.committedSale.cloudSaleId;
  // Local and Cloud IDs occupy different namespaces.
  const other = kind === 'unrelated' ? order.id : 'another-cloud';
  const insert = async () => {
    const sale = { id: 'another-order', cloudSaleId: other };
    const intent = { id: 'another-intent', orderId: sale.id, responsePayload: { sale: { id: other } } };
    switch (kind) {
      case 'original': return;
      case 'unrelated':
        await db.sales.add(sale);
        await db.intents.add(intent);
        return db.transaction_log.add({ ...fixture.log, id: 'another-log', saleId: sale.id, cloudSaleId: other });
      case 'partial sale': return db.sales.add({ id: sale.id, cloud_sale_id: cloudId });
      case 'partial intent': return db.intents.add({ id: intent.id, responseSaleId: cloudId });
      case 'binding': return db.intents.add({ ...intent, checkoutBinding: { cloudSaleId: cloudId } });
      case 'conflicting sale': return db.sales.add({ ...sale, responseSaleId: cloudId });
      case 'conflicting intent': return db.intents.add({ ...intent, cloud_sale_id: cloudId });
      case 'sale':
      case 'late sale': return db.sales.add({ ...sale, cloudSaleId: cloudId });
      default: return db.intents.add({ ...intent, responsePayload: { sale: { id: cloudId } } });
    }
  };
  let before;
  if (kind.startsWith('late')) {
    const transact = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      if (!before && args[0] === 'rw' && isFinalAppliedReconciliation(args)) {
        await insert();
        before = await appliedReconciliationStoreSnapshot();
      }
      return transact(...args);
    });
  } else {
    await insert();
    before = await appliedReconciliationStoreSnapshot();
  }
  const valid = kind === 'original' || kind === 'unrelated';
  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: valid ? 'converged' : 'related_conflict' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(valid ? undefined : fixture.parked);
  expect(useActiveOrders.getState().activeOrders.get(fixture.independentCart.id)).toEqual(fixture.independentCart);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(before);
  expect((await db.intents.get(fixture.linkedIntent.id)).dispatchAttemptCount).toBe(1);
});

it.each([
  ['Cloud', { cloudSaleId: 'cloud-sale-d08' }],
  ['deterministic', { id: `txn_cloud_sale_${order.id}` }],
  ['attempt', { checkout_attempt_id: 'attempt-d08' }],
  ['FIN01', { financialIntentId: 'intent-d08' }],
  ['binding', { checkoutBinding: { localCheckoutAttemptId: 'attempt-d08' }, status: undefined }],
  ['key', { idempotency_key: `sales.cloud_commit:${order.id}:device-a` }],
  ['late', { cloud_sale_id: 'cloud-sale-d08' }],
  ['single', null],
  ['unrelated', {}]
])('D08.8 checks projection log relation by %s', async (kind, patch) => {
  const fixture = await createAppliedVisualReconciliation();
  const insert = () => db.transaction_log.add({
    ...fixture.log, id: 'second', saleId: 'another-order', cloudSaleId: 'another-cloud', ...patch
  });
  let before;
  if (kind === 'late') {
    const transact = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      if (!before && args[0] === 'rw' && isFinalAppliedReconciliation(args)) {
        await insert();
        before = await appliedReconciliationStoreSnapshot();
      }
      return transact(...args);
    });
  } else {
    if (patch) await insert();
    before = await appliedReconciliationStoreSnapshot();
  }
  const valid = kind === 'single' || kind === 'unrelated';
  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: valid ? 'converged' : 'mismatch' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(valid ? undefined : fixture.parked);
  expect(useActiveOrders.getState().activeOrders.get(fixture.independentCart.id)).toEqual(fixture.independentCart);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(before);
  expect((await db.intents.get(fixture.linkedIntent.id)).dispatchAttemptCount).toBe(1);
});

it.each(['initial', 'late', 'folio', 'creditLedgerChargeId'])('D08.6 rejects conflicting log %s', async kind => {
  const fixture = await createAppliedVisualReconciliation();
  const change = () => db.transaction_log.update(fixture.log.id, {
    [kind === 'initial' || kind === 'late' ? 'sale_id' : kind]: 'other'
  });
  let before;
  if (kind === 'initial') {
    await change();
    before = await appliedReconciliationStoreSnapshot();
  } else {
    const transact = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      if (!before && args[0] === 'rw' && isFinalAppliedReconciliation(args)) {
        await change();
        before = await appliedReconciliationStoreSnapshot();
      }
      return transact(...args);
    });
  }
  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(before);
});

it.each(['saleId', 'sale_id'])('D08.4 rejects a contradictory original intent root %s', async alias => {
  const fixture = await createAppliedVisualReconciliation();
  const contradictoryIntent = { ...fixture.linkedIntent, [alias]: 'different-local-sale' };
  await db.intents.put(contradictoryIntent);
  const durableBefore = await appliedReconciliationStoreSnapshot();

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
  expect((await db.intents.get(fixture.linkedIntent.id)).responsePayload.sale.id).toBe('cloud-sale-d08');
});

it('D08.4 catches an original intent root alias changed before final reconciliation', async () => {
  const fixture = await createAppliedVisualReconciliation();
  await db.intents.update(fixture.linkedIntent.id, { sale_id: order.id });
  const transact = db.transaction.bind(db);
  let changed = false;
  let durableBeforeFinalReconciliation;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.intents.update(fixture.linkedIntent.id, { sale_id: 'different-local-sale' });
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(changed).toBe(true);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
});

it('D08.4 accepts matching local sale aliases while preserving the Cloud receipt identity', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const matchingIntent = { ...fixture.linkedIntent, saleId: order.id, sale_id: order.id };
  await db.intents.put(matchingIntent);
  await db.transaction_log.update(fixture.log.id, { sale_id: order.id });
  const durableBefore = await appliedReconciliationStoreSnapshot();

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'converged' });
  expect(useActiveOrders.getState().activeOrders.has(order.id)).toBe(false);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
  expect((await db.intents.get(fixture.linkedIntent.id)).responsePayload.sale.id).toBe('cloud-sale-d08');
});

it.each([true, false])('D08 catches a related intent inserted late (alias %s)', async alias => {
  const related = { id: 'related-arrived-late', status: 'PENDING_RECEIPT',
    ...(alias ? { attemptId: 'attempt-d08' } : { requestPayload: { sale: { localSaleId: order.id } } }) };
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let inserted = false;
  let durableBeforeFinalReconciliation;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    const result = await transact(...args);
    const scope = args.slice(1, -1).flat();
    const initialEvidenceRead = args[0] === 'r' && [STORES.SALES, STORES.TRANSACTION_LOG, STORES.FINANCIAL_INTENTS]
      .every(name => scope.some(table => table?.name === name));
    if (!inserted && initialEvidenceRead) {
      inserted = true;
      await db.intents.put(related);
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return result;
  });
  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'related_conflict' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await db.intents.get(related.id)).toEqual(related);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.get('log-d08')).toEqual(fixture.log);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
});

it('D08 preserves the parked cart when the final related-intent read fails', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  const durableBefore = await appliedReconciliationStoreSnapshot();
  vi.spyOn(db, 'transaction').mockImplementation((...args) => {
    if (isFinalAppliedReconciliation(args)) {
      return Promise.reject(new Error('local intent table unavailable'));
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'unreadable' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await db.intents.get(fixture.linkedIntent.id)).toEqual(fixture.linkedIntent);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.get('log-d08')).toEqual(fixture.log);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
});

it.each(['actor', 'tenant', 'attempt'])('D08.1 rechecks %s during the final reconciliation', async kind => {
  const originalTenant = tenantState.current;
  const fixture = await createAppliedVisualReconciliation();
  const durableBefore = await appliedReconciliationStoreSnapshot();
  let changed = false;
  let changedOrder;
  let saleReads = 0;
  const salesTable = db.table(STORES.SALES);
  const readSale = salesTable.get.bind(salesTable);
  vi.spyOn(salesTable, 'get').mockImplementation(async (...args) => {
    const sale = await readSale(...args);
    if (args[0] === order.id) {
      saleReads += 1;
      if (!changed && saleReads === 2) {
        changed = true;
      if (kind === 'actor') {
        actorRuntimeController.refreshStaffPermissions({
          captured: fixture.actor, actorId: fixture.actor.actorId, permissions: []
        });
      } else if (kind === 'tenant') {
        tenantState.current = { opaqueId: 'tenant-after-final-read', databaseName: 'LanzoDB_after_final_read', generation: 2 };
      } else {
        changedOrder = { ...fixture.parked, checkoutParkedAttemptId: 'replacement-attempt' };
        useActiveOrders.setState({ activeOrders: new Map([[order.id, changedOrder], [fixture.independentCart.id, fixture.independentCart]]) });
      }
      }
    }
    return sale;
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'stale' });
  expect(changed).toBe(true);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(changedOrder || fixture.parked);
  expect(await db.intents.get(fixture.linkedIntent.id)).toEqual(fixture.linkedIntent);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.get('log-d08')).toEqual(fixture.log);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
  tenantState.current = originalTenant;
});

it('D08.1 retains protection when the durable sale identity changes before final proof', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let durableBeforeFinalReconciliation;
  let changed = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.table(STORES.SALES).update(order.id, { cloudSaleId: 'different-cloud-sale' });
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect((await db.sales.get(order.id)).cloudSaleId).toBe('different-cloud-sale');
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
});

it('D08.1 retains protection when the confirmed log is removed before final proof', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let durableBeforeFinalReconciliation;
  let changed = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.table(STORES.TRANSACTION_LOG).delete('log-d08');
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'unreadable' });
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await db.table(STORES.TRANSACTION_LOG).get('log-d08')).toBeUndefined();
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
});

it('D08.1 ignores a nonfinancial sale metadata update before final proof', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let changed = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.table(STORES.SALES).update(order.id, { updatedAt: '2031-01-01T00:00:00.000Z', saldoPendiente: '12', assignedPaymentsTotal: '8' });
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'converged' });
  expect(useActiveOrders.getState().activeOrders.has(order.id)).toBe(false);
  expect((await db.sales.get(order.id)).updatedAt).toBe('2031-01-01T00:00:00.000Z');
});

it.each([
  ['paymentMethod', () => ({ paymentMethod: 'tarjeta' })],
  ...['paymentStatus', 'abono', 'originalBalanceDue', 'customerId', 'soldAt', 'salesChannel', 'committedAt', 'cashReversalStatus'].map(key => [key, () => ({ [key]: 'changed' })]),
  ['projected product identity', sale => ({ items: [{ ...sale.items[0], product_id: 'different-product' }] })],
  ['quantity', sale => ({ items: [{ ...sale.items[0], quantity: 2 }] })],
  ['lot assignment', sale => ({ items: [{ ...sale.items[0], batchId: 'different-batch' }] })],
  ['projected line amount', sale => ({ items: [{ ...sale.items[0], line_total: 19 }] })],
  ['payment', sale => ({ payments: [{ ...sale.payments[0], amount: 19 }] })],
  ['inventory effect status', () => ({ inventoryEffectStatus: 'pending' })],
  ['inventory assignment reference', sale => ({ items: [{ ...sale.items[0], inventoryReservation: { id: 'different-reservation' } }] })]
])('D08.3 retains protection when %s changes between proof reads', async (_label, mutate) => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let durableBeforeFinalReconciliation;
  let changed = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && args[0] === 'rw' && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.table(STORES.SALES).update(order.id, mutate(fixture.committedSale));
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(changed).toBe(true);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
  expect(await db.intents.toArray()).toEqual([fixture.linkedIntent]);
  expect(await db.transaction_log.toArray()).toEqual([fixture.log]);
  expect(await db.table(STORES.MOVIMIENTOS_CAJA).toArray()).toEqual([fixture.cashMovement]);
  expect(await db.inventory_events.count()).toBe(0);
});

it('D08.3 retains protection when the receipt inventory effect reference changes', async () => {
  const fixture = await createAppliedVisualReconciliation();
  const transact = db.transaction.bind(db);
  let durableBeforeFinalReconciliation;
  let changed = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (!changed && args[0] === 'rw' && isFinalAppliedReconciliation(args)) {
      changed = true;
      await db.table(STORES.FINANCIAL_INTENTS).update(fixture.linkedIntent.id, {
        responsePayload: { ...fixture.linkedIntent.responsePayload,
          inventory_effects: [{ id: 'different-inventory-effect' }] }
      });
      durableBeforeFinalReconciliation = await appliedReconciliationStoreSnapshot();
    }
    return transact(...args);
  });

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'mismatch' });
  expect(changed).toBe(true);
  expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBeforeFinalReconciliation);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.toArray()).toEqual([fixture.log]);
  expect(await db.table(STORES.MOVIMIENTOS_CAJA).toArray()).toEqual([fixture.cashMovement]);
  expect(await db.inventory_events.count()).toBe(0);
});

it.each([false, true])('D08 checks historical abort aliases (contradictory %s) and ignores another order', async conflict => {
  const actor = actorRuntimeController.capture('pos');
  const abortRequest = { sale: { local_sale_id: order.id }, items: [], payments: [] };
  const abortProof = await financialRequestHashV1({ operationType: 'sale.cashier', request: abortRequest,
    actorKey: actor.actorKey });
  const verifiedAbort = {
    attemptId: 'previous', checkoutAttemptId: conflict ? 'different' : 'previous',
    ...abortProof, id: 'verified-abort', operationType: 'sale.cashier',
    idempotencyKey: `sales.cloud_commit:${order.id}:device-a`,
    ledgerVersion: 1, requestContractVersion: 1, status: 'ABORTED', projectionStatus: 'NOT_REQUIRED',
    originActorKey: actor.actorKey, originActorId: actor.actorId, originActorType: actor.actorType,
    originActorGeneration: actor.generation, originActorSessionId: actor.sessionId,
    originDeviceRef: actor.deviceRef, originTenantOpaqueId: actor.tenant.opaqueId,
    originTenantDatabaseName: actor.tenant.databaseName,
    requestPayload: abortRequest, responsePayload: null, completedAt: null,
    dispatchAttemptCount: 0, firstDispatchAt: null, lastDispatchAt: null,
    lastRecoveryCode: 'FINANCIAL_CHECKOUT_RELEASED_UNSENT',
    lastProtocolCode: 'CHECKOUT_ABORTED_BEFORE_DISPATCH', lastReceiptStatus: 'NOT_DISPATCHED'
  };
  const otherOrderIntent = { id: 'other-order-intent', status: 'PENDING_RECEIPT',
    requestPayload: { sale: { local_sale_id: 'order-other' } } };
  const fixture = await createAppliedVisualReconciliation({ related: verifiedAbort });
  await db.intents.put(otherOrderIntent);
  const durableBefore = await appliedReconciliationStoreSnapshot();
  if (conflict) {
    await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'related_conflict' });
    expect(useActiveOrders.getState().activeOrders.get(order.id)).toEqual(fixture.parked);
    expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
    return;
  }

  await expect(fixture.reconcile()).resolves.toMatchObject({ outcome: 'converged' });
  expect(useActiveOrders.getState().activeOrders.has(order.id)).toBe(false);
  expect(useActiveOrders.getState().activeOrders.get(fixture.independentCart.id)).toEqual(fixture.independentCart);
  expect(await db.intents.get(verifiedAbort.id)).toEqual(verifiedAbort);
  expect(await db.intents.get(otherOrderIntent.id)).toEqual(otherOrderIntent);
  expect(await db.sales.get(order.id)).toEqual(fixture.committedSale);
  expect(await db.transaction_log.get('log-d08')).toEqual(fixture.log);
  expect(await appliedReconciliationStoreSnapshot()).toEqual(durableBefore);
});

it.each(['matching', 'matching inventory', 'unparked', 'auto', 'auto unparked', 'mismatch', 'read failure', 'refresh failure',
  'missing log', 'key', 'actor', 'hash', 'hash race', 'attempt race', 'slow', 'revoked', 'tenant', 'alias', 'actor race', 'tenant race', 'canonical', 'historical', 'missing attempt',
  'related-root-manual', 'related-root-auto'])(
  'S3 reconciles APPLIED locally with %s and never re-enters FIN01', async scenario => {
    const actor = actorRuntimeController.capture('pos');
    const originalTenant = tenantState.current;
    const changeTenant = () => { tenantState.current = { opaqueId: 'other', databaseName: 'other', generation: 2 }; };
    const draft = { ...order, isSaved: false, checkoutDraft: true, status: 'open', isLockedForCheckout: true };
    const now = new Date().toISOString();
    const requestPayload = { sale: { local_sale_id: order.id }, items: [], payments: [] };
    const proof = await financialRequestHashV1({ operationType: 'sale.cashier', request: requestPayload, actorKey: actor.actorKey });
    const parked = { ...draft, ...checkoutAttemptFields(draft, 'original', actor, now),
      checkoutParkedAttemptId: scenario.includes('unparked') ? null : 'original',
      checkoutDirectReviewHashV1: scenario.includes('unparked') ? null : proof.requestHash, checkoutFinancialIntentId: 'intent', checkoutFinancialIdempotencyKey: 'key' };
    const intent = { ...proof, originActorId: actor.actorId, originActorType: actor.actorType, id: 'intent', operationType: 'sale.cashier', idempotencyKey: 'key', ledgerVersion: 1,
      requestContractVersion: 1, status: 'COMPLETED', lastReceiptStatus: 'COMPLETED', projectionStatus: 'APPLIED',
      requestPayload, responsePayload: { sale: { id: 'cloud' } },
      firstDispatchAt: now, lastDispatchAt: now, dispatchAttemptCount: 1,
      originActorKey: actor.actorKey, originActorGeneration: actor.generation, originActorSessionId: actor.sessionId,
      originDeviceRef: actor.deviceRef, originTenantOpaqueId: actor.tenant.opaqueId,
      originTenantDatabaseName: actor.tenant.databaseName };
    if (scenario === 'canonical') intent.requestPayload.sale.total = 99;
    if (scenario === 'historical') {
      intent.originActorGeneration = parked.checkoutActorGeneration = actor.generation - 1;
      intent.originActorSessionId = 'old-session';
    }
    const sale = { ...order, status: 'closed', sourceMode: 'cloud_committed', cloudSalesSyncStatus: 'synced',
      cloudSaleId: scenario === 'mismatch' ? 'other' : 'cloud', payments: [{amount: 20}] };
    if (scenario === 'matching inventory') Object.assign(sale, {
      inventoryEffectStatus: 'applied', items: [{ id: 'line-proven', productId: 'product-proven', quantity: 1, price: 20 }]
    });
    if (scenario !== 'missing attempt') sale.checkoutAttemptId = 'original';
    const field = { key: 'checkoutFinancialIdempotencyKey', actor: 'checkoutActorKey',
      hash: 'checkoutDirectReviewHashV1', alias: 'localCheckoutAttemptId' }[scenario];
    if (field) sale[field] = 'other';
    await db.sales.put(sale);
    await db.intents.put(intent);
    const relatedRootIntent = scenario.startsWith('related-root')
      ? { id: 'related-root-intent', saleId: order.id, status: 'PENDING_RECEIPT' } : null;
    if (relatedRootIntent) await db.intents.put(relatedRootIntent);
    if (scenario !== 'missing log') await db.transaction_log.put({ id: 'log', saleId: order.id, status: 'COMPLETED',
      type: 'CLOUD_SALE', sourceMode: 'cloud_committed', cloudSaleId: sale.cloudSaleId });
    const other = { ...order, id: 'independent', isSaved: false,
      items: scenario.startsWith('auto') ? order.items : [] };
    useActiveOrders.setState({ activeOrders: new Map([[other.id, other], [order.id, parked]]), currentOrderId: order.id });
    const remove = vi.fn(useActiveOrders.getState().removeOrder);
    useActiveOrders.setState({ removeOrder: remove });
    const messages = [];
    const listen = e => messages.push(e.detail);
    window.addEventListener('lanzo:checkout-recovery-result', listen);
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const refreshOutOfStock = vi.fn(async () => {
      if (['slow', 'revoked', 'tenant'].includes(scenario)) await barrier;
      if (['refresh failure', 'revoked', 'tenant'].includes(scenario)) throw new Error('inventory unavailable');
    });
    const hook = mount(undefined, { refreshOutOfStock });
    let recoveredInventoryRefresh;
    if (scenario === 'matching inventory') {
      const cashier = await import('../../../services/salesCloud/salesCloudCashierService');
      recoveredInventoryRefresh = vi.spyOn(cashier, 'refreshRecoveredCloudInventory').mockResolvedValue(true);
    }
    if (scenario === 'read failure') vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('storage'));
    if (scenario.endsWith('race')) {
      const read = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementationOnce(async (...args) => {
        const proof = await read(...args);
        if (scenario === 'actor race') grantTestActor({ actorId: 'staff-b', permissions: ['pos'] });
        else if (scenario === 'tenant race') changeTenant();
        if (scenario === 'actor race' || scenario === 'tenant race') return proof;
        const changed = { ...parked, [scenario === 'hash race' ? 'checkoutDirectReviewHashV1' : 'checkoutAttemptId']: 'replacement' };
        useActiveOrders.setState({ activeOrders: new Map([[other.id, other], [order.id, changed]]) });
        return proof;
      });
    }
    let result;
    await act(async () => {
      if (scenario.startsWith('auto') || scenario === 'related-root-auto') {
        result = (await hook.result.current.recoverInterruptedCheckouts({ reason: 'restore' })).results.at(-1);
      } else {
        const task = hook.result.current.handleInitiateCheckout();
        if (['slow', 'revoked', 'tenant'].includes(scenario)) {
          await vi.waitFor(() => expect(refreshOutOfStock).toHaveBeenCalled());
          const confirmed = messages.at(-1)?.state;
          if (scenario === 'revoked') actorRuntimeController.refreshStaffPermissions({
            captured: actor, actorId: actor.actorId, permissions: [] });
          if (scenario === 'tenant') changeTenant();
          release();
          expect(confirmed).toBe('confirmed');
        }
        result = await task;
      }
    });
    tenantState.current = originalTenant;
    window.removeEventListener('lanzo:checkout-recovery-result', listen);
    expect(useActiveOrders.getState().activeOrders.get(other.id)).toEqual(other);
    if (['actor race', 'tenant race'].includes(scenario)) expect(messages).toHaveLength(0);
    if (['revoked', 'tenant'].includes(scenario)) expect(messages).toHaveLength(1);
    const success = ['matching', 'matching inventory', 'refresh failure', 'auto', 'auto unparked', 'unparked', 'slow', 'revoked', 'tenant', 'historical'].includes(scenario);
    if (!['revoked', 'tenant'].includes(scenario) && !scenario.endsWith('race') && !scenario.startsWith('related-root')) expect(result.code).toBe(success ? 'CHECKOUT_RECOVERED_COMMITTED' : field || ['mismatch', 'canonical'].includes(scenario)
      ? 'CHECKOUT_PROJECTION_RECONCILIATION_REQUIRED' : 'CHECKOUT_VIEW_PENDING');
    if (success) expect(messages[0].message).toContain('Venta confirmada · Folio no disponible');
    if (scenario === 'matching inventory') {
      await vi.waitFor(() => expect(recoveredInventoryRefresh).toHaveBeenCalledTimes(1));
      expect(recoveredInventoryRefresh.mock.calls[0][0]).toEqual(['product-proven']);
      expect(recoveredInventoryRefresh.mock.calls[0][1]).toMatchObject({
        actorKey: actor.actorKey, deviceRef: actor.deviceRef, tenant: actor.tenant
      });
      expect(refreshOutOfStock).toHaveBeenCalledTimes(1);
      recoveredInventoryRefresh.mockRestore();
    }
    if (scenario === 'refresh failure') expect(messages.at(-1).message).toContain('inventario pendiente');
    if (!field && !['revoked', 'tenant', 'mismatch', 'canonical'].includes(scenario) && !scenario.endsWith('race')) expect(result.message).not.toContain('no coinciden');
    // A real actor handoff hides the original operator's parked reviews.
    // The old verification must never call removeOrder on behalf of the new session.
    expect(remove).toHaveBeenCalledTimes(success ? 1 : 0);
    if (scenario !== 'actor race') expect(useActiveOrders.getState().activeOrders.has(order.id)).toBe(!success);
    useActiveOrders.setState({ removeOrder: remove.getMockImplementation() });
    expect(recoveryHarness.calls).toHaveLength(0);
    expect(hook.modal.openModal).not.toHaveBeenCalled();
    expect((await db.intents.toArray()).map(row => row.id).sort()).toEqual(relatedRootIntent
      ? ['intent', 'related-root-intent'].sort() : ['intent']);
    if (relatedRootIntent) expect(result?.success).not.toBe(true);
    expect(await db.sales.get(order.id)).toEqual(sale);
    expect(await db.transaction_log.count()).toBe(scenario === 'missing log' ? 0 : 1);
    expect(await db.inventory_events.count()).toBe(0);
    expect((await db.menu.get('p')).stock).toBe(10);
    hook.unmount();
  }
);
