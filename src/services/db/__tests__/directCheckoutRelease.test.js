import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { db, STORES } from '../dexie';
import { salesRepository } from '../sales';
import { useAppStore } from '../../../store/useAppStore';
import { openTestTenantRuntime, closeTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';
import { checkoutAttemptFields, releaseCheckoutWithoutIntent } from '../../financial/checkoutAttemptRecovery';

const actor = { actorKey: 'admin:a', generation: 1, deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', databaseName: 'tenant-a-db' }, assertCurrent() {} };
const orderId = 'order-a';
const attemptId = 'attempt-a';
const items = [{ id: 'bread', quantity: 1, price: 1 }];
const release = () => releaseCheckoutWithoutIntent({ db, stores: STORES, orderId, attemptId, actorHandle: actor });
const commit = () => salesRepository.executeSaleTransaction({
  id: orderId, timestamp: new Date().toISOString(), status: 'closed', paymentMethod: 'tarjeta', total: 1, items,
  localCheckoutAttemptId: attemptId, checkoutAttemptId: attemptId, checkoutActorKey: actor.actorKey,
  localCommitBinding: { actorKey: actor.actorKey }
}, []);

beforeEach(async () => {
  useAppStore.setState({ licenseDetails: { valid: true, plan_code: 'free_trial' } });
  await openTestTenantRuntime();
  await db.table(STORES.MENU).put({ id: 'bread', name: 'Bread', stock: 10, committedStock: 0, isActive: true, trackStock: true });
  await db.table(STORES.SALES).put({
    id: orderId, items, status: 'open', checkoutDraft: true, isLockedForCheckout: true,
    ...checkoutAttemptFields({ isSaved: false }, attemptId, actor, new Date().toISOString())
  });
});
afterEach(async () => { await closeTestTenantRuntime(); useAppStore.setState({ licenseDetails: null }); });

it('rejects a late Local writer after release without touching inventory or logs', async () => {
  expect((await release()).outcome).toBe('released');
  await expect(commit()).rejects.toMatchObject({ details: { originalError: 'LOCAL_CHECKOUT_ATTEMPT_MISMATCH' } });
  expect(await db.table(STORES.TRANSACTION_LOG).count()).toBe(0);
  expect((await db.table(STORES.MENU).get('bread')).stock).toBe(10);
});

it('preserves the original Local receipt if commit wins before release', async () => {
  await commit();
  const sale = await db.table(STORES.SALES).get(orderId);
  expect(sale.status).toBe('closed');
  expect((await release()).outcome).toBe('unresolved');
  expect(await db.table(STORES.SALES).get(orderId)).toEqual(sale);
  expect(await db.table(STORES.TRANSACTION_LOG).count()).toBe(1);
});
