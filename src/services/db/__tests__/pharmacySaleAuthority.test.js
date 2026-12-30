import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, STORES } from '../dexie';
import { salesRepository } from '../sales';
import { useAppStore } from '../../../store/useAppStore';
import { openTestTenantRuntime, closeTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';

beforeEach(async () => {
  useAppStore.setState({ licenseDetails: { valid: true, plan_code: 'free_trial' } });
  await openTestTenantRuntime();
  await db.table(STORES.MENU).bulkPut([
    { id: 'medicine', name: 'Medicine', stock: 10, committedStock: 0, isActive: true, trackStock: true, requiresPrescription: true },
    { id: 'bread', name: 'Bread', stock: 10, committedStock: 0, isActive: true, trackStock: true }
  ]);
});
afterEach(async () => { await closeTestTenantRuntime(); useAppStore.setState({ licenseDetails: null }); });

describe('transactional pharmacy authority', () => {
  it('rejects a mixed sale without Rx from persisted catalog and rolls back stock', async () => {
    const sale = { id: 'mixed-rx', timestamp: new Date().toISOString(), status: 'closed', paymentMethod: 'tarjeta', total: 2,
      items: [{ id: 'bread', quantity: 1, price: 1 }, { id: 'medicine', quantity: 1, price: 1 }] };
    await expect(salesRepository.executeSaleTransaction(sale, [])).rejects.toThrow('PHARMACY_PRESCRIPTION_REQUIRED');
    expect(await db.table(STORES.SALES).get(sale.id)).toBeUndefined();
    expect((await db.table(STORES.MENU).get('bread')).stock).toBe(10);
    expect((await db.table(STORES.MENU).get('medicine')).stock).toBe(10);
  });
});
