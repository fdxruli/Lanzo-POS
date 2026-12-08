// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cloud: { upsertCustomer: vi.fn(), deleteCustomer: vi.fn(), migrateLocalCustomers: vi.fn(), pullCustomerSnapshot: vi.fn(), pullCustomerChanges: vi.fn(), negotiateSnapshotProtocol: vi.fn() },
  creditCloud: { pullCreditChanges: vi.fn(), migrateLocalCredit: vi.fn() },
  orchestrator: { registerEntitySyncHandler: vi.fn(), pullIncremental: vi.fn() },
  actorPermission: { allowed: true, actorType: 'admin' },
  denyImmediateLease: false
}));

vi.mock('../customerCloudRepository', () => ({ customerCloudRepository: mocks.cloud }));
vi.mock('../../customerCredit/customerCreditCloudRepository', () => ({ customerCreditCloudRepository: mocks.creditCloud }));
vi.mock('../../sync/posSyncOrchestrator', () => ({ posSyncOrchestrator: mocks.orchestrator }));
vi.mock('../../sync/actorPermission', () => ({ hasCurrentActorPermission: () => mocks.actorPermission.allowed }));
vi.mock('../../auth/actorRuntimeController', async (importOriginal) => {
  const actual = await importOriginal();
  const { getActiveTenantRuntime } = await import('../../db/tenantRuntimeRouter');
  return { ...actual, actorRuntimeController: actual.createActorRuntimeController({
    getTenantAuthority: () => getActiveTenantRuntime()
  }) };
});
vi.mock('../../tenant/localTenantGuard', () => ({
  assertLocalTenantSyncAccess: vi.fn(async () => ({ status: 'pass' })),
  runWithLocalTenantSyncLease: async (_source, options, operation) => {
    if (mocks.denyImmediateLease && options.reason === 'customer_immediate_dispatch') {
      throw new Error('Tenant context changed before claim');
    }
    return operation();
  },
  isLocalTenantAccessError: (error) => String(error?.code || '').startsWith('LOCAL_TENANT_')
}));
vi.mock('../../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: ({ onDismiss }) => onDismiss
}));

import QuickAddCustomerModal from '../../../components/common/QuickAddCustomerModal';
import CustomerForm from '../../../components/customers/CustomerForm';
import { useAppStore } from '../../../store/useAppStore';
import { db, STORES } from '../../db/dexie';
import { generalRepository } from '../../db/general';
import { openTenantRuntime } from '../../db/tenantRuntimeRouter';
import { POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../../sync/syncConstants';
import { syncOutboxService } from '../../sync/syncOutboxService';
import { openTestTenantRuntime, closeTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';
import { customerLocalRepository } from '../customerLocalRepository';
import { localCustomerToLegacyMigrationPayload } from '../customerMapper';
import { customerMigrationService } from '../customerMigrationService';
import { customerRepository } from '../customerRepository';
import { customerSyncHandler } from '../customerSyncHandler';
import { customerCreditSyncHandler } from '../../customerCredit/customerCreditSyncHandler';
import { customerCreditLocalRepository } from '../../customerCredit/customerCreditLocalRepository';
import { customerCreditMigrationService } from '../../customerCredit/customerCreditMigrationService';
import { syncMetaService } from '../../sync/syncMetaService';
import { durableSnapshotService, buildSnapshotContextId } from '../../sync/durableSnapshotService';
import { actorRuntimeController } from '../../auth/actorRuntimeController';
import { CUSTOMER_DEBT_SORT_INDEX } from '../../db/customerDebtIndex';

const TEST_LICENSE_KEY = 'license-key-sha256:test-tenant-runtime-a';
const TEST_TENANT_IDENTITY = Object.freeze({
  aliases: [TEST_LICENSE_KEY],
  primary: TEST_LICENSE_KEY,
  authority: 'license_key_sha256'
});
const CLOUD_LICENSE = {
  license_key: TEST_LICENSE_KEY,
  features: { cloud_pos_sync: true }
};

const remoteCustomer = (id, overrides = {}) => ({
  id,
  name: 'Cliente Cloud',
  phone: '5551234567',
  phone_key: '5551234567',
  address: '',
  debt: 0,
  debt_cents: 0,
  credit_limit: 0,
  created_at: '2026-10-01T10:00:00.000Z',
  updated_at: '2026-10-01T10:00:00.000Z',
  server_version: 1,
  metadata: {},
  ...overrides
});

const pendingDirectoryCustomer = (id, name) => ({
  id,
  name,
  phone: '5551112200',
  phoneKey: '5551112200',
  address: '',
  debt: 0,
  debtCents: 0,
  creditLimit: 80,
  serverVersion: null,
  syncStatus: 'pending',
  pendingOperationId: id
});

const customerUpsertOperation = (id, name) => ({
  id,
  idempotencyKey: id,
  licenseKey: TEST_LICENSE_KEY,
  entityType: SYNC_ENTITY_TYPES.CUSTOMER,
  entityId: id,
  operation: SYNC_OPERATIONS.UPSERT,
  metadata: { creditLimitContext: 'quick_add', minimumCreditLimit: 80 },
  payload: {
    customer: { id, name, phone: '5551112200', phone_key: '5551112200', credit_limit: 80 },
    expectedVersion: null
  }
});

const setCloudMode = () => useAppStore.setState({ licenseDetails: CLOUD_LICENSE });
const setFreeMode = () => useAppStore.setState({ licenseDetails: null });
// The RPCs are mocked, but v2's actor guards stay real. Give these directory
// fixtures a current session instead of allowing a handler to run while locked.
const grantCustomerFixtureActor = () => {
  actorRuntimeController.lock('customer_fixture_reset');
  actorRuntimeController.beginAuthentication({ actorType: 'admin', deviceRef: 'customer-fixture-device' });
  actorRuntimeController.grant({ actorType: 'admin', actorId: 'customer-fixture-admin',
    sessionId: 'customer-fixture-session', deviceRef: 'customer-fixture-device', permissions: ['customers'],
    authorizationExpiresAt: new Date(Date.now() + 3600000).toISOString() });
};
// These fixtures represent known Cloud projections, rather than unclassified
// Local history. Keep their financial checkpoint when seeding IndexedDB.
const knownCloudProjection = (customer) => customer.serverVersion > 0 ? {
  ...customer, financialSource: 'cloud',
  lastCloudDebtCents: customer.debtCents ?? Math.round(Number(customer.debt || 0) * 100)
} : customer;

describe('customer directory visibility', () => {
  beforeEach(() => {
    setCloudMode();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-05T08:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('lists the same new zero-debt, zero-limit Cloud customer found by Fiado despite a future update', async () => {
    const cloud = remoteCustomer('qa-v2-zero', {
      name: 'CLIENTE QA V2 001',
      created_at: '2026-11-05T06:54:20.000Z',
      updated_at: '2026-11-05T08:20:29.000Z'
    });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true, customer: cloud });
    expect(await customerRepository.saveCustomer({
      id: cloud.id, name: cloud.name, phone: cloud.phone, creditLimit: 0
    })).toMatchObject({ success: true });

    const search = await customerRepository.searchCustomers(cloud.name);
    expect(search).toHaveLength(1);
    expect(search[0]).toMatchObject({ id: cloud.id, debt: 0, debtCents: 0, creditLimit: 0 });
    expect((await customerRepository.listCustomersPage()).data).toEqual(search);

    await closeTestTenantRuntime();
    await openTenantRuntime(TEST_TENANT_IDENTITY);
    grantCustomerFixtureActor();
    await customerLocalRepository.applyCloudCustomer(cloud);
    await customerLocalRepository.applyCloudCustomer(cloud);
    expect((await customerRepository.listCustomersPage()).data.map(row => row.id)).toEqual([cloud.id]);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(await db.table(STORES.SALES).count()).toBe(0);
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(0);
  });

  it('keeps active customers visible even when server creation and update are both ahead of the browser', async () => {
    await customerLocalRepository.applyCloudCustomer(remoteCustomer('future-created', {
      created_at: '2026-11-05T08:20:29.000Z', updated_at: '2026-11-05T08:20:29.000Z'
    }));
    expect(await customerRepository.searchCustomers('Cliente Cloud')).toHaveLength(1);
    expect((await customerRepository.listCustomersPage()).data.map(row => row.id)).toEqual(['future-created']);
  });

  it('does not drop an existing customer on later pages after a server timestamp update', async () => {
    await customerLocalRepository.applyCloudCustomer(remoteCustomer('page-first', { phone: '5551110001', phone_key: '5551110001', debt: 20, debt_cents: 2000 }));
    await customerLocalRepository.applyCloudCustomer(remoteCustomer('page-second', { phone: '5551110002', phone_key: '5551110002', debt: 10, debt_cents: 1000 }));
    const first = await customerRepository.listCustomersPage({ limit: 1 });
    expect(first.data.map(row => row.id)).toEqual(['page-first']);
    await customerLocalRepository.applyCloudCustomer(remoteCustomer('page-second', {
      phone: '5551110002', phone_key: '5551110002', debt: 10, debt_cents: 1000,
      updated_at: '2026-11-05T08:20:29.000Z', server_version: 2
    }));
    const second = await customerRepository.listCustomersPage({ limit: 1, offset: first.nextOffset, snapshotAt: first.snapshotAt });
    expect(second.data.map(row => row.id)).toEqual(['page-second']);
    expect(second.hasMore).toBe(false);
    expect(second.nextOffset).toBeNull();
  });

  it('includes rows omitted by the compound index without changing unknown debt or missing fields', async () => {
    await db.table(STORES.CUSTOMERS).bulkPut([
      { id: 'unknown-debt', name: 'Desconocido', debt: null, createdAt: '2026-10-01T10:00:00.000Z', financialProjectionStatus: 'NOT_INCLUDED' },
      { id: 'missing-created', name: 'Sin fecha', debt: 15 },
      { id: 'missing-cents', name: 'Sin centavos', debt: 5, createdAt: '2026-10-01T10:00:00.000Z' }
    ]);
    // Seed the incomplete persisted shapes explicitly: operational write hooks
    // normally derive cents when debt itself is written.
    await db.table(STORES.CUSTOMERS).update('unknown-debt', { debtCents: null });
    await db.table(STORES.CUSTOMERS).update('missing-cents', { debtCents: undefined });
    const before = await db.table(STORES.CUSTOMERS).toArray();
    expect(await db.table(STORES.CUSTOMERS).orderBy(CUSTOMER_DEBT_SORT_INDEX).count()).toBe(0);
    expect(await customerRepository.searchCustomers()).toHaveLength(3);
    const page = await customerRepository.listCustomersPage();
    expect(new Set(page.data.map(row => row.id))).toEqual(new Set(before.map(row => row.id)));
    expect(page.data.map(row => row.id)).toEqual(['missing-created', 'missing-cents', 'unknown-debt']);
    expect(page.data.find(row => row.id === 'unknown-debt')).toMatchObject({ debt: null, debtCents: null, financialProjectionStatus: 'NOT_INCLUDED' });
    expect(await db.table(STORES.CUSTOMERS).toArray()).toEqual(before);
  });

  it.each([false, true])('orders positive debts and ties across pages without duplicates (incomplete index: %s)', async (incomplete) => {
    const rows = [
      { id: 'zero', debt: 0, createdAt: '2026-10-01T10:00:00.000Z' },
      { id: 'low', debt: 5, createdAt: '2026-10-01T10:00:00.000Z' },
      { id: 'high-old', debt: 20, createdAt: '2026-09-01T10:00:00.000Z' },
      { id: 'high-a', debt: 20, createdAt: '2026-10-01T10:00:00.000Z' },
      { id: 'high-z', debt: 20, createdAt: '2026-10-01T10:00:00.000Z' }
    ];
    await db.table(STORES.CUSTOMERS).bulkPut(rows);
    if (incomplete) {
      await db.table(STORES.CUSTOMERS).put({ id: 'unknown', name: 'Unknown', debt: null });
      await db.table(STORES.CUSTOMERS).update('unknown', { debtCents: null });
    }
    const before = await db.table(STORES.CUSTOMERS).toArray();
    const ids = [];
    let offset = 0;
    let snapshotAt = null;
    for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
      const page = await customerRepository.listCustomersPage({ limit: 2, offset, snapshotAt });
      ids.push(...page.data.map(row => row.id));
      snapshotAt = page.snapshotAt;
      if (!page.hasMore) { expect(page.nextOffset).toBeNull(); break; }
      offset = page.nextOffset;
    }
    expect(ids).toEqual(['high-z', 'high-a', 'high-old', 'low', 'zero', ...(incomplete ? ['unknown'] : [])]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await db.table(STORES.CUSTOMERS).toArray()).toEqual(before);
  });

  it('excludes inactive customers and both deletion markers just like Fiado search', async () => {
    await db.table(STORES.CUSTOMERS).bulkPut([
      { id: 'active', isActive: true },
      { id: 'inactive', isActive: false },
      { id: 'deleted-at', isActive: true, deletedAt: '2026-10-01T10:00:00.000Z' },
      { id: 'deleted-timestamp', isActive: true, deletedTimestamp: '2026-10-01T10:00:00.000Z' }
    ].map(row => ({ ...row, debt: 0, createdAt: '2026-10-01T10:00:00.000Z' })));
    const search = await customerRepository.searchCustomers();
    expect(search.map(row => row.id)).toEqual(['active']);
    expect((await customerRepository.listCustomersPage()).data).toEqual(search);
  });

  it('keeps list and search scoped to each license even for the same customer ID', async () => {
    const identityA = { primary: 'license-id:directory-a', aliases: ['license-id:directory-a'], authority: 'license_id' };
    const identityB = { primary: 'license-id:directory-b', aliases: ['license-id:directory-b'], authority: 'license_id' };
    for (const [identity, name] of [[identityA, 'Negocio A'], [identityB, 'Negocio B']]) {
      await closeTestTenantRuntime();
      await openTenantRuntime(identity);
      await db.table('local_tenant_binding').put({ key: 'primary', tenantIdentity: identity.primary, tenantAliases: identity.aliases, bindingVersion: 1 });
      await db.table(STORES.CUSTOMERS).put({ id: 'shared-id', name, debt: 0, createdAt: '2026-10-01T10:00:00.000Z' });
    }
    for (const [identity, name] of [[identityA, 'Negocio A'], [identityB, 'Negocio B']]) {
      await closeTestTenantRuntime();
      await openTenantRuntime(identity);
      const page = await customerRepository.listCustomersPage();
      expect(page.data).toHaveLength(1);
      expect(page.data[0]).toMatchObject({ id: 'shared-id', name });
      expect(await customerRepository.searchCustomers(name)).toEqual(page.data);
      expect(await customerRepository.searchCustomers(name === 'Negocio A' ? 'Negocio B' : 'Negocio A')).toHaveLength(0);
    }
  });
});

beforeEach(async () => {
  await openTestTenantRuntime();
  setFreeMode();
  grantCustomerFixtureActor();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  mocks.cloud.upsertCustomer.mockReset();
  mocks.cloud.deleteCustomer.mockReset();
  mocks.cloud.migrateLocalCustomers.mockReset();
  mocks.cloud.pullCustomerSnapshot.mockReset();
  mocks.cloud.pullCustomerChanges.mockReset();
  mocks.cloud.negotiateSnapshotProtocol.mockReset();
  mocks.creditCloud.pullCreditChanges.mockReset();
  mocks.creditCloud.migrateLocalCredit.mockReset();
  mocks.orchestrator.registerEntitySyncHandler.mockClear();
  mocks.orchestrator.pullIncremental.mockReset().mockResolvedValue(undefined);
  mocks.denyImmediateLease = false;
  mocks.actorPermission.allowed = true;
  mocks.actorPermission.actorType = 'admin';
});

afterEach(async () => {
  cleanup();
  setFreeMode();
  actorRuntimeController.lock('customer_fixture_closed');
  await closeTestTenantRuntime();
  vi.clearAllMocks();
});

describe('customerRepository IndexedDB integration', () => {
  it('allows independent customer writes despite unrelated historical phone conflicts', async () => {
    const historical = [
      { id: 'historic-phone-a', name: 'Histórico A', phone: '+52 (55) 1234-5678', debt: 0, creditLimit: 0 },
      { id: 'historic-phone-b', name: 'Histórico B', phone: '525512345678', debt: 0, creditLimit: 0 }
    ];
    const independent = {
      id: 'independent-customer', name: 'Cliente libre', phone: '5559990101',
      debt: 0, creditLimit: 0, isActive: true
    };
    await db.table(STORES.CUSTOMERS).bulkPut([...historical, independent]);

    await expect(generalRepository.save(STORES.CUSTOMERS, {
      id: 'new-independent', name: 'Nuevo independiente', phone: '5559990102',
      debt: 0, creditLimit: 0, isActive: true
    })).resolves.toMatchObject({ success: true });
    await expect(generalRepository.save(STORES.CUSTOMERS, {
      ...independent, name: 'Cliente libre editado'
    })).resolves.toMatchObject({ success: true });
    await expect(generalRepository.save(STORES.CUSTOMERS, {
      id: 'occupied-phone', name: 'Teléfono ocupado', phone: '52 55 1234 5678',
      debt: 0, creditLimit: 0, isActive: true
    })).rejects.toMatchObject({
      name: 'DatabaseError', code: 'CONSTRAINT_VIOLATION', details: { field: 'phone' }
    });

    expect(await db.table(STORES.CUSTOMERS).get('new-independent')).toMatchObject({ phoneKey: '5559990102' });
    expect(await db.table(STORES.CUSTOMERS).get(independent.id)).toMatchObject({ name: 'Cliente libre editado' });
    expect(await db.table(STORES.CUSTOMERS).get('occupied-phone')).toBeUndefined();
  });

  it('rejects a third local customer using a quarantined historical phone', async () => {
    setFreeMode();
    const phone = '5559990103';
    await db.table(STORES.CUSTOMERS).bulkPut([
      {
        id: 'quarantined-owner-a', name: 'Conflicto A', phone, debt: 0, debtCents: 0,
        creditLimit: 0, isActive: true, syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE'
      },
      {
        id: 'quarantined-owner-b', name: 'Conflicto B', phone: '555-999-0103', debt: 0, debtCents: 0,
        creditLimit: 0, isActive: true, syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE'
      }
    ]);

    const independent = await customerRepository.saveCustomer({
      name: 'Cliente independiente', phone: '5559990104', creditLimit: 0
    });
    const duplicate = await customerRepository.saveCustomer({
      name: 'Tercer cliente', phone: '555-999-0103', creditLimit: 0
    });

    expect(independent.success).toBe(true);
    expect(duplicate).toMatchObject({
      success: false,
      code: 'DUPLICATE_PHONE',
      fieldErrors: { phone: expect.any(String) }
    });
    expect((await customerRepository.searchCustomers('Tercer cliente'))).toHaveLength(0);
    expect(await db.table(STORES.CUSTOMERS).get('quarantined-owner-a')).not.toHaveProperty('phoneKey');
    expect(await db.table(STORES.CUSTOMERS).get('quarantined-owner-b')).not.toHaveProperty('phoneKey');
  });

  it('keeps bulk directory writes atomic, unique and financially read-only', async () => {
    const existing = {
      id: 'bulk-existing-customer', name: 'Crédito preservado', phone: '5554440010', phoneKey: '5554440010',
      debt: 120, debtCents: 12000, creditLimit: 200, isActive: true, serverVersion: 4, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(existing);
    await db.table(STORES.CUSTOMERS).update(existing.id, { debtCents: 12001 });

    await expect(generalRepository.saveBulk(STORES.CUSTOMERS, [
      { ...existing, name: 'Crédito editado', debt: 0, debtCents: 0 },
      { id: 'bulk-new-customer', name: 'Nuevo lote', phone: '5554440011', debt: 0, creditLimit: 0 }
    ])).resolves.toMatchObject({ success: true });

    expect(await db.table(STORES.CUSTOMERS).get(existing.id)).toMatchObject({
      name: 'Crédito editado', debt: 120, debtCents: 12001, serverVersion: 4, syncStatus: 'synced'
    });
    expect(await db.table(STORES.CUSTOMERS).get('bulk-new-customer')).toMatchObject({ phoneKey: '5554440011' });

    await expect(generalRepository.saveBulk(STORES.CUSTOMERS, [
      { id: 'bulk-atomic-first', name: 'Primero', phone: '5554440020', debt: 0, creditLimit: 0 },
      { id: 'bulk-atomic-second', name: 'Segundo', phone: '555-444-0020', debt: 0, creditLimit: 0 }
    ])).rejects.toMatchObject({ name: 'DatabaseError' });
    expect(await db.table(STORES.CUSTOMERS).get('bulk-atomic-first')).toBeUndefined();
    expect(await db.table(STORES.CUSTOMERS).get('bulk-atomic-second')).toBeUndefined();
  });

  it('allows only one concurrent local owner for a normalized phone', async () => {
    const results = await Promise.allSettled([
      generalRepository.save(STORES.CUSTOMERS, {
        id: 'concurrent-owner-a', name: 'Concurrente A', phone: '5553330066', debt: 0, creditLimit: 0
      }),
      generalRepository.save(STORES.CUSTOMERS, {
        id: 'concurrent-owner-b', name: 'Concurrente B', phone: '555-333-0066', debt: 0, creditLimit: 0
      })
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await db.table(STORES.CUSTOMERS).where('phoneKey').equals('5553330066').count()).toBe(1);
  });

  it('releases a deactivated customer phone key before another active customer claims it', async () => {
    const inactive = {
      id: 'inactive-phone-owner', name: 'Cliente inactivo', phone: '5553330077',
      phoneKey: '5553330077', debt: 0, creditLimit: 0, isActive: false
    };
    await db.table(STORES.CUSTOMERS).put(inactive);

    await expect(generalRepository.save(STORES.CUSTOMERS, {
      id: 'active-phone-owner', name: 'Cliente activo', phone: '555-333-0077', debt: 0, creditLimit: 0
    })).resolves.toMatchObject({ success: true });
    expect(await db.table(STORES.CUSTOMERS).get(inactive.id)).not.toHaveProperty('phoneKey');
    expect(await db.table(STORES.CUSTOMERS).get('active-phone-owner')).toMatchObject({ phoneKey: '5553330077' });
  });

  it('releases an inactive phone index owner during an atomic bulk write', async () => {
    await db.table(STORES.CUSTOMERS).put({
      id: 'bulk-inactive-phone-owner', name: 'Cliente archivado', phone: '5553330078',
      phoneKey: '5553330078', debt: 0, debtCents: 0, creditLimit: 0, isActive: false
    });

    const result = await generalRepository.saveBulk(STORES.CUSTOMERS, [
      { id: 'bulk-active-phone-owner', name: 'Cliente activo', phone: '555-333-0078', debt: 0, creditLimit: 0 }
    ]);

    expect(result).toMatchObject({ success: true });
    expect(await db.table(STORES.CUSTOMERS).get('bulk-inactive-phone-owner')).not.toHaveProperty('phoneKey');
    expect(await db.table(STORES.CUSTOMERS).get('bulk-active-phone-owner')).toMatchObject({ phoneKey: '5553330078' });
  });

  it('applies an active Cloud customer after releasing a deleted local phone index key', async () => {
    await db.table(STORES.CUSTOMERS).put({
      id: 'deleted-local-phone-owner', name: 'Cliente eliminado', phone: '5553330076',
      phoneKey: '5553330076', debt: 0, debtCents: 0, creditLimit: 0,
      isActive: false, deletedAt: '2026-01-01T00:00:00.000Z'
    });

    const applied = await customerLocalRepository.applyCloudCustomer(remoteCustomer('cloud-phone-owner', {
      phone: '5553330076', phone_key: '5553330076', server_version: 1
    }));

    expect(applied).toMatchObject({ id: 'cloud-phone-owner', phoneKey: '5553330076' });
    expect(await db.table(STORES.CUSTOMERS).get('deleted-local-phone-owner')).not.toHaveProperty('phoneKey');
  });

  it('keeps DUPLICATE_PHONE records quarantined through generic single and bulk saves', async () => {
    const quarantined = (id, phone) => ({
      id, name: 'Cliente aislado', phone, debt: 0, debtCents: 0, creditLimit: 0,
      syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE',
      conflictCloudSnapshot: { id: `${id}-cloud`, phone }
    });
    const single = quarantined('quarantined-single', '5553330079');
    const bulk = quarantined('quarantined-bulk', '5553330080');
    await db.table(STORES.CUSTOMERS).bulkPut([single, bulk]);

    await expect(generalRepository.save(STORES.CUSTOMERS, {
      ...single, name: 'Cliente aislado editado'
    })).resolves.toMatchObject({ success: true });
    const bulkResult = await generalRepository.saveBulk(STORES.CUSTOMERS, [
      { ...bulk, name: 'Cliente aislado en lote' }
    ]);

    expect(bulkResult).toMatchObject({ success: true });
    expect(await db.table(STORES.CUSTOMERS).get(single.id)).toMatchObject({
      name: 'Cliente aislado editado', conflictReason: 'DUPLICATE_PHONE'
    });
    expect(await db.table(STORES.CUSTOMERS).get(single.id)).not.toHaveProperty('phoneKey');
    expect(await db.table(STORES.CUSTOMERS).get(bulk.id)).toMatchObject({
      name: 'Cliente aislado en lote', conflictReason: 'DUPLICATE_PHONE'
    });
    expect(await db.table(STORES.CUSTOMERS).get(bulk.id)).not.toHaveProperty('phoneKey');
  });

  it('isolates historical local duplicates while migrating independent customers and resolves one by stable ID', async () => {
    setCloudMode();
    const first = {
      id: 'migration-duplicate-a', name: 'Cliente duplicado A', phone: '+52 (55) 1234-5680',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    const second = {
      id: 'migration-duplicate-b', name: 'Cliente duplicado B', phone: '525512345680',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    const independent = {
      id: 'migration-independent', name: 'Cliente independiente', phone: '5553330088',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    await db.table(STORES.CUSTOMERS).bulkPut([first, second, independent]);

    const cloudIndependent = remoteCustomer(independent.id, {
      name: independent.name, phone: independent.phone, phone_key: independent.phone,
      credit_limit: independent.creditLimit, server_version: 1
    });
    mocks.cloud.negotiateSnapshotProtocol.mockResolvedValue({ supported: true, tenantId: 'migration-tenant' });
    mocks.cloud.migrateLocalCustomers.mockResolvedValue({
      success: true,
      results: [{ success: true, customer: cloudIndependent }]
    });
    mocks.cloud.pullCustomerSnapshot.mockResolvedValue({
      success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
      snapshot_reference_change_seq: 0, safe_change_seq: 0, sync_deferred: false, limit: 500,
      customers: [cloudIndependent], has_more: false, snapshot_complete: true, next_page_cursor: null
    });

    const migration = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(migration).toMatchObject({ success: true, migrated: 1, unresolvedPhoneConflictIds: [first.id, second.id] });
    expect(mocks.cloud.migrateLocalCustomers).toHaveBeenCalledOnce();
    expect(mocks.cloud.migrateLocalCustomers.mock.calls[0][0].customers.map((customer) => customer.id))
      .toEqual([independent.id]);
    for (const id of [first.id, second.id]) {
      expect(await customerRepository.getCustomerById(id)).toMatchObject({
        id, syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE', debt: 0, debtCents: 0
      });
      expect(await customerRepository.getCustomerById(id)).not.toHaveProperty('phoneKey');
      expect(await db.table(POS_SYNC_STORES.CONFLICTS).get(`customer-phone-conflict:${id}`)).toMatchObject({
        entityId: id, conflictType: 'DUPLICATE_PHONE', status: 'pending',
        metadata: { localMigration: true, resolution: 'correct_contact_then_upsert' }
      });
    }
    expect((await customerRepository.searchCustomers('Cliente duplicado')).map((customer) => customer.id).sort())
      .toEqual([first.id, second.id].sort());

    const opened = await customerRepository.getCustomerById(first.id);
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(first.id, {
        name: first.name, phone: '5553330089', phone_key: '5553330089',
        debt: 0, debt_cents: 0, credit_limit: first.creditLimit, server_version: 1
      })
    });
    const repaired = await customerRepository.saveCustomer({
      id: first.id, name: first.name, phone: '5553330089', address: '', creditLimit: first.creditLimit
    }, { existingCustomer: opened });

    expect(repaired).toMatchObject({ success: true, data: { id: first.id, phone: '5553330089', serverVersion: 1 } });
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0]).toMatchObject({ expectedVersion: 0 });
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer.id).toBe(first.id);
    expect(await customerRepository.getCustomerById(first.id)).toMatchObject({
      id: first.id, syncStatus: 'synced', conflictReason: null, phoneKey: '5553330089'
    });
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).get(`customer-phone-conflict:${first.id}`))
      .toMatchObject({ status: 'resolved' });
    expect(await customerRepository.getCustomerById(second.id)).toMatchObject({
      id: second.id, syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE'
    });
  });

  it('keeps a row-level migration phone conflict durable while applying successful rows from the same batch', async () => {
    setCloudMode();
    const accepted = {
      id: 'migration-row-accepted', name: 'Cliente aceptado', phone: '5553330090',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    const rejected = {
      id: 'migration-row-rejected', name: 'Cliente en conflicto', phone: '5553330091',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    await db.table(STORES.CUSTOMERS).bulkPut([accepted, rejected]);
    const cloudAccepted = remoteCustomer(accepted.id, {
      name: accepted.name, phone: accepted.phone, phone_key: accepted.phone,
      credit_limit: accepted.creditLimit, server_version: 1
    });
    mocks.cloud.negotiateSnapshotProtocol.mockResolvedValue({ supported: true, tenantId: 'migration-row-tenant' });
    mocks.cloud.migrateLocalCustomers.mockResolvedValue({
      success: false,
      results: [
        { success: true, customer: cloudAccepted },
        { success: false, code: 'DUPLICATE_PHONE', customer_id: rejected.id }
      ]
    });
    mocks.cloud.pullCustomerSnapshot.mockResolvedValue({
      success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
      snapshot_reference_change_seq: 2, safe_change_seq: 2, sync_deferred: false, limit: 500,
      customers: [cloudAccepted], has_more: false, snapshot_complete: true, next_page_cursor: null
    });

    const migration = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(migration).toMatchObject({ success: true, migrated: 1, unresolvedPhoneConflictIds: [rejected.id] });
    expect(await customerRepository.getCustomerById(accepted.id)).toMatchObject({
      id: accepted.id, syncStatus: 'synced', serverVersion: 1
    });
    expect(await customerRepository.getCustomerById(rejected.id)).toMatchObject({
      id: rejected.id, syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE'
    });
    expect(await customerRepository.getCustomerById(rejected.id)).not.toHaveProperty('phoneKey');
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).get(`customer-phone-conflict:${rejected.id}`)).toMatchObject({
      status: 'pending', conflictType: 'DUPLICATE_PHONE', serverPayload: null,
      metadata: { source: 'customerMigrationService.cloud_phone_conflict', localMigration: true }
    });
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey: TEST_LICENSE_KEY })).toBe(true);
  });

  it('rejects a migration RPC result whose customer ID does not match the submitted canonical identity', async () => {
    setCloudMode();
    const local = {
      id: 'migration-canonical-id', name: 'Cliente canónico', phone: '5553330092',
      debt: 0, debtCents: 0, creditLimit: 50, isActive: true, syncStatus: 'local'
    };
    await db.table(STORES.CUSTOMERS).put(local);
    mocks.cloud.migrateLocalCustomers.mockResolvedValue({
      success: true,
      results: [{ success: true, customer: remoteCustomer('different-cloud-id', {
        phone: '5553330093', phone_key: '5553330093'
      }) }]
    });

    const migration = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(migration).toMatchObject({ success: false, blocked: true });
    expect(await customerRepository.getCustomerById(local.id)).toMatchObject({
      id: local.id, phone: local.phone, syncStatus: 'local'
    });
    expect(await customerRepository.getCustomerById(local.id)).not.toHaveProperty('serverVersion');
    expect(await db.table(STORES.CUSTOMERS).get('different-cloud-id')).toBeUndefined();
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey: TEST_LICENSE_KEY })).toBe(false);
    const conflicts = await db.table(POS_SYNC_STORES.CONFLICTS).toArray();
    expect(conflicts.filter((conflict) => conflict.conflictType === 'CUSTOMER_MIGRATION_RPC_FAILED')).toHaveLength(1);
  });

  it('recovers an omitted version-conflict projection using a complete V3 identity read, without recreating a customer', async () => {
    setCloudMode();
    const id = 'v3-conflict-read';
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(id, { name: 'Base', server_version: 5 }));
    const existing = await customerRepository.getCustomerById(id);
    const current = remoteCustomer(id, { name: 'Base', address: 'Cloud', server_version: 6 });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: false, code: 'VERSION_CONFLICT' })
      .mockResolvedValueOnce({ success: true, customer: { ...current, name: 'Edited', server_version: 7 } });
    mocks.cloud.negotiateSnapshotProtocol.mockResolvedValue({ supported: true });
    mocks.cloud.pullCustomerSnapshot.mockResolvedValue({
      success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
      snapshot_reference_change_seq: 9, safe_change_seq: 9, sync_deferred: false, limit: 500,
      customers: [current], has_more: false, snapshot_complete: true, next_page_cursor: null
    });
    const result = await customerRepository.saveCustomer({ ...existing, name: 'Edited' }, { existingCustomer: existing });
    expect(result).toMatchObject({ success: true });
    expect(mocks.cloud.upsertCustomer.mock.calls.map(([args]) => [args.customer.id, args.expectedVersion]))
      .toEqual([[id, 5], [id, 6]]);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
  });

  it('keeps the original queued identity after an incomplete V3 conflict read', async () => {
    setCloudMode();
    const id = 'v3-conflict-incomplete';
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(id, { name: 'Base', server_version: 5 }));
    const existing = await customerRepository.getCustomerById(id);
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: false, code: 'VERSION_CONFLICT' });
    mocks.cloud.negotiateSnapshotProtocol.mockResolvedValue({ supported: true });
    mocks.cloud.pullCustomerSnapshot.mockResolvedValue({
      success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
      snapshot_reference_change_seq: 9, safe_change_seq: 9, sync_deferred: true, limit: 500,
      customers: [], has_more: false, snapshot_complete: true, next_page_cursor: null
    });
    const result = await customerRepository.saveCustomer({ ...existing, name: 'Edited' }, { existingCustomer: existing });
    expect(result).toMatchObject({ success: true, pending: true });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledOnce();
    const [{ idempotencyKey }] = mocks.cloud.upsertCustomer.mock.calls[0];
    expect(await customerRepository.getCustomerById(id)).toMatchObject({ id, name: 'Edited', pendingOperationId: idempotencyKey });
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([
      { idempotencyKey, entityId: id, status: 'pending', payload: { expectedVersion: 5 } }
    ]);
  });

  it('applies V2 keyset pages, retains one reference, then recovers the delta into Dexie', async () => {
    setCloudMode();
    const protocol = { supported: true, tenantId: 'tenant-customer-snapshot' };
    const first = remoteCustomer('snapshot-customer-a', {
      phone: '5551234561', phone_key: '5551234561', server_version: 1
    });
    const second = remoteCustomer('snapshot-customer-b', {
      phone: '5551234562', phone_key: '5551234562', server_version: 1
    });
    const changedSecond = remoteCustomer(second.id, { name: 'Actualizado durante la carga', server_version: 2 });
    mocks.cloud.negotiateSnapshotProtocol.mockResolvedValue(protocol);
    mocks.cloud.pullCustomerSnapshot
      .mockResolvedValueOnce({
        success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
        snapshot_reference_change_seq: 37, safe_change_seq: 37,
        customers: [first], has_more: true, snapshot_complete: false,
        next_page_cursor: { position_rank: 1, position_id: first.id }
      })
      .mockResolvedValueOnce({
        success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
        snapshot_reference_change_seq: 37, safe_change_seq: 38,
        customers: [second], has_more: false, snapshot_complete: true, next_page_cursor: null
      });
    mocks.cloud.pullCustomerChanges.mockResolvedValue({
      success: true, customers: [changedSecond], latest_change_seq: 38, has_more: false, sync_deferred: false
    });

    const started = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(started).toMatchObject({ success: true, consistent: true, recoveryPending: true,
      snapshotReferenceChangeSeq: 37 });
    expect(mocks.cloud.pullCustomerSnapshot.mock.calls.map(([args]) => [
      args.snapshotReferenceChangeSeq, args.pageCursor
    ])).toEqual([
      [null, null],
      [37, { position_rank: 1, position_id: first.id }]
    ]);
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(37);
    expect(await customerRepository.getCustomerById(first.id)).toMatchObject({ name: first.name });

    const actorHandle = actorRuntimeController.capture('customers');
    const contextId = buildSnapshotContextId({
      licenseKey: TEST_LICENSE_KEY,
      streamKey: 'customers',
      scope: { includeDeleted: true, customerId: null },
      actorHandle
    });
    expect(await durableSnapshotService.getState({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'customers', contextId
    })).toMatchObject({ status: 'recovery_pending', referenceChangeSeq: 37, pages: 2 });
    expect(await customerMigrationService.getCloudDirectoryStatus(TEST_LICENSE_KEY)).toBe('incomplete');

    const onUpdate = vi.fn();
    window.addEventListener('lanzo:customers-sync-updated', onUpdate);
    try {
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer' }], {
        licenseKey: TEST_LICENSE_KEY
      })).resolves.toMatchObject({ applied: 1, latestChangeSeq: 38, syncDeferred: false });
      // One notification for the applied row, another for the durable transition.
      expect(onUpdate).toHaveBeenCalledTimes(2);
      expect(await customerMigrationService.getCloudDirectoryStatus(TEST_LICENSE_KEY)).toBe('confirmed');
    } finally {
      window.removeEventListener('lanzo:customers-sync-updated', onUpdate);
    }
    expect(mocks.cloud.pullCustomerChanges).toHaveBeenCalledWith(expect.objectContaining({ sinceChangeSeq: 37 }));
    expect(await customerRepository.getCustomerById(second.id)).toMatchObject({
      name: changedSecond.name, serverVersion: 2
    });
    expect(await durableSnapshotService.getState({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'customers', contextId
    })).toMatchObject({ status: 'complete', referenceChangeSeq: 37, lastRecoveryChangeSeq: 38 });
  });

  it('keeps the customer cursor pending on a failed batch and retries from that cursor', async () => {
    setCloudMode();
    const original = remoteCustomer('retry-phone');
    await customerLocalRepository.applyCloudCustomer(original);
    await syncMetaService.setMeta('customers_last_change_seq', 4, { licenseKey: TEST_LICENSE_KEY });
    const changed = remoteCustomer(original.id, { phone: '5557654321', phone_key: '5557654321', server_version: 2 });
    mocks.cloud.pullCustomerChanges.mockResolvedValue({ success: true, customers: [changed], latest_change_seq: 7 });
    const failure = new Error('LOCAL_APPLY_FAILED');
    const apply = vi.spyOn(customerLocalRepository, 'applyCloudCustomerInCurrentTransaction')
      .mockRejectedValueOnce(failure);
    const onUpdate = vi.fn();
    window.addEventListener('lanzo:customers-sync-updated', onUpdate);
    try {
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer' }], { licenseKey: TEST_LICENSE_KEY })).rejects.toBe(failure);
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(4);
      expect(onUpdate).not.toHaveBeenCalled();
      expect(await db.table(STORES.CUSTOMERS).get(original.id)).toMatchObject({ phone: original.phone, serverVersion: 1 });

      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer' }], { licenseKey: TEST_LICENSE_KEY }))
        .resolves.toMatchObject({ applied: 1, latestChangeSeq: 7 });
      expect(mocks.cloud.pullCustomerChanges.mock.calls.map(([request]) => request.sinceChangeSeq)).toEqual([4, 4]);
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(7);
      expect(await db.table(STORES.CUSTOMERS).get(original.id)).toMatchObject({ phone: changed.phone, serverVersion: 2 });
    } finally {
      apply.mockRestore();
      window.removeEventListener('lanzo:customers-sync-updated', onUpdate);
    }
  });

  it('keeps a customer ACK at seq 42 from skipping remote seq 41 on the next pull', async () => {
    setCloudMode();
    const ownId = 'customer-own-seq-42';
    const own = pendingDirectoryCustomer(ownId, 'Cliente propio');
    await db.table(STORES.CUSTOMERS).put(own);
    await syncMetaService.setMeta('customers_last_change_seq', 40, { licenseKey: TEST_LICENSE_KEY });
    const ownCloud = remoteCustomer(ownId, {
      name: own.name,
      phone: own.phone,
      phone_key: own.phoneKey,
      credit_limit: own.creditLimit,
      server_version: 1
    });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true, customer: ownCloud, change_seq: 42 });

    await expect(customerSyncHandler.pushOperation(customerUpsertOperation(ownId, own.name)))
      .resolves.toMatchObject({ success: true, change_seq: 42 });
    expect(await customerLocalRepository.getCustomerById(ownId)).toMatchObject({ name: own.name, syncStatus: 'synced', serverVersion: 1 });
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);

    const remote41 = remoteCustomer('customer-remote-seq-41', {
      name: 'Cambio remoto anterior', phone: '5558887700', phone_key: '5558887700', server_version: 1
    });
    mocks.cloud.pullCustomerChanges.mockResolvedValueOnce({
      success: true, customers: [remote41, ownCloud], latest_change_seq: 42, has_more: false
    });
    await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 42 }], { licenseKey: TEST_LICENSE_KEY }))
      .resolves.toMatchObject({ applied: 2, latestChangeSeq: 42 });

    expect(mocks.cloud.pullCustomerChanges.mock.calls[0][0].sinceChangeSeq).toBe(40);
    expect(await customerLocalRepository.getCustomerById(remote41.id)).toMatchObject({ name: 'Cambio remoto anterior', serverVersion: 1 });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(2);
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(42);
  });

  it('keeps pending local customer fields intact when a remote pull overlaps them', async () => {
    setCloudMode();
    const pending = pendingDirectoryCustomer('customer-pending-local', 'Edición local pendiente');
    pending.serverVersion = 1;
    await db.table(STORES.CUSTOMERS).put(pending);
    await syncMetaService.setMeta('customers_last_change_seq', 40, { licenseKey: TEST_LICENSE_KEY });
    mocks.cloud.pullCustomerChanges.mockResolvedValueOnce({
      success: true,
      customers: [remoteCustomer(pending.id, { name: 'Versión remota', server_version: 2 })],
      latest_change_seq: 41,
      has_more: false
    });

    await customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 41 }], { licenseKey: TEST_LICENSE_KEY });

    expect(await customerLocalRepository.getCustomerById(pending.id)).toMatchObject({
      name: 'Edición local pendiente', syncStatus: 'pending', pendingOperationId: pending.id,
      latestCloudSnapshot: { name: 'Versión remota', serverVersion: 2 }
    });
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);
  });

  it('preserves a newer pulled customer when the matching write ACK arrives late', async () => {
    setCloudMode();
    const pending = pendingDirectoryCustomer('customer-late-own-ack', 'Edición pendiente');
    await db.table(STORES.CUSTOMERS).put(pending);
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(pending.id, {
      name: 'Versión posterior', server_version: 3
    }));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(pending.id, { name: 'Versión confirmada', server_version: 2 })
    });

    await customerSyncHandler.pushOperation(customerUpsertOperation(pending.id, pending.name));
    expect(await customerLocalRepository.getCustomerById(pending.id)).toMatchObject({
      name: 'Versión posterior', serverVersion: 3, syncStatus: 'synced', pendingOperationId: null
    });
  });

  it.each([null, { id: 'different-customer' }])('keeps a queued customer pending when its ACK is missing or unrelated', async (customer) => {
    setCloudMode();
    const pending = pendingDirectoryCustomer('customer-unconfirmed-ack', 'Edición pendiente');
    await db.table(STORES.CUSTOMERS).put(pending);
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true, customer });

    await expect(customerSyncHandler.pushOperation(customerUpsertOperation(pending.id, pending.name)))
      .rejects.toMatchObject({ code: 'CUSTOMER_MUTATION_ACK_UNCONFIRMED', retryable: true });
    expect(await customerLocalRepository.getCustomerById(pending.id)).toMatchObject({
      syncStatus: 'pending', pendingOperationId: pending.id
    });
  });

  it('rolls back a pending Local customer if the corresponding outbox insert fails', async () => {
    setCloudMode();
    const outbox = db.table(POS_SYNC_STORES.OUTBOX);
    const failOutboxWrite = () => { throw new Error('outbox write failed'); };
    outbox.hook('creating', failOutboxWrite);
    try {
      await expect(customerRepository.saveCustomer({ name: 'Cliente pendiente', phone: '5552223333', creditLimit: 0 }))
        .rejects.toThrow('outbox write failed');
      expect(await db.table(STORES.CUSTOMERS).count()).toBe(0);
      expect(await outbox.count()).toBe(0);
      expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
    } finally {
      outbox.hook('creating').unsubscribe(failOutboxWrite);
    }
  });

  it('rejects a late customer ACK after the actor session changes without touching either license cursor', async () => {
    setCloudMode();
    await syncMetaService.setMeta('customers_last_change_seq', 40, { licenseKey: TEST_LICENSE_KEY });
    const otherLicense = 'license-key-sha256:other-business';
    await syncMetaService.setMeta('customers_last_change_seq', 90, { licenseKey: otherLicense });
    let resolveCloud;
    mocks.cloud.upsertCustomer.mockImplementationOnce(() => new Promise((resolve) => { resolveCloud = resolve; }));
    const operation = customerUpsertOperation('customer-actor-fenced', 'Cliente tardío');
    const push = customerSyncHandler.pushOperation(operation);
    await waitFor(() => expect(resolveCloud).toBeTypeOf('function'));

    actorRuntimeController.lock('customer_session_changed');
    resolveCloud({
      success: true,
      customer: remoteCustomer(operation.entityId, { name: 'Cliente tardío', server_version: 1 }),
      change_seq: 41
    });
    await expect(push).rejects.toMatchObject({ code: expect.stringMatching(/^ACTOR_/) });

    expect(await customerLocalRepository.getCustomerById(operation.entityId)).toBeUndefined();
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: otherLicense })).toBe(90);
  });

  it('preserves Local financial history and its conflict atomically inside a customer batch', async () => {
    setCloudMode();
    const local = { id: 'batch-history', name: 'Historia Local', phone: '5553334497', debt: 22, debtCents: 2200, creditLimit: 100, syncStatus: 'local', financialSource: 'local' };
    const movement = { id: 'batch-history-entry', customerId: local.id, type: 'INITIAL_BALANCE', amount: '22', balanceAfter: '22' };
    await db.table(STORES.CUSTOMERS).put(local);
    await db.table(STORES.CUSTOMER_LEDGER).put(movement);
    const before = await db.table(STORES.CUSTOMERS).get(local.id);
    const incoming = remoteCustomer(local.id, { phone: '5559998888', phone_key: '5559998888', server_version: 2 });
    const applyOriginal = customerLocalRepository.applyCloudCustomerInCurrentTransaction.bind(customerLocalRepository);
    const apply = vi.spyOn(customerLocalRepository, 'applyCloudCustomerInCurrentTransaction').mockImplementation(async (row, options) => {
      if (row.id === 'fail-after-history') throw new Error('BATCH_ROLLBACK');
      return applyOriginal(row, options);
    });
    try {
      await expect(customerLocalRepository.applyCloudCustomers([incoming, remoteCustomer('fail-after-history')])).rejects.toThrow('BATCH_ROLLBACK');
      expect(await db.table(STORES.CUSTOMERS).get(local.id)).toEqual(before);
      expect(await db.table(STORES.SYNC_CACHE).count()).toBe(0);
      expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(0);
      expect(await db.table(STORES.CUSTOMER_LEDGER).toArray()).toEqual([movement]);
    } finally {
      apply.mockRestore();
    }
    const [protectedCustomer] = await customerLocalRepository.applyCloudCustomers([incoming]);
    expect(protectedCustomer).toMatchObject({ debt: 22, debtCents: 2200, creditLimit: 100, syncStatus: 'conflict', conflictReason: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED' });
    expect((await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${local.id}`)).value)
      .toMatchObject({ originalCustomer: before, originalLedgerEntries: [movement] });
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(1);
    await customerLocalRepository.applyCloudCustomers([incoming]);
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(1);
    expect(await db.table(STORES.CUSTOMER_LEDGER).toArray()).toEqual([movement]);
  });

  it('notifies committed customer pages even when a later page fails and retries at the individual cursor', async () => {
    setCloudMode();
    mocks.cloud.pullCustomerChanges
      .mockResolvedValueOnce({ success: true, customers: [remoteCustomer('committed-page')], latest_change_seq: 7, has_more: true })
      .mockRejectedValueOnce(new Error('NEXT_PAGE_FAILED'))
      .mockResolvedValueOnce({ success: true, customers: [], latest_change_seq: 7 });
    const onUpdate = vi.fn();
    window.addEventListener('lanzo:customers-sync-updated', onUpdate);
    try {
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer' }], { licenseKey: TEST_LICENSE_KEY })).rejects.toThrow('NEXT_PAGE_FAILED');
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(7);
      expect(onUpdate).toHaveBeenCalledTimes(1);
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer' }], { licenseKey: TEST_LICENSE_KEY })).resolves.toMatchObject({ applied: 0 });
      expect(mocks.cloud.pullCustomerChanges.mock.calls.map(([request]) => request.sinceChangeSeq)).toEqual([0, 7, 7]);
      expect(onUpdate).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('lanzo:customers-sync-updated', onUpdate);
    }
  });

  it('applies an incremental customer batch through the real handler and notifies after commit', async () => {
    setCloudMode();
    const original = remoteCustomer('incremental-phone');
    await customerLocalRepository.applyCloudCustomer(original);
    const changed = remoteCustomer(original.id, { phone: '5557654321', phone_key: '5557654321', server_version: 2 });
    mocks.cloud.pullCustomerChanges.mockResolvedValueOnce({
      success: true, customers: [changed], latest_change_seq: 7, has_more: false
    });
    const observed = [];
    const onUpdate = () => observed.push(db.table(STORES.CUSTOMERS).get(original.id));
    window.addEventListener('lanzo:customers-sync-updated', onUpdate);
    try {
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 7 }], {
        licenseKey: TEST_LICENSE_KEY
      })).resolves.toMatchObject({ applied: 1, latestChangeSeq: 7 });
      expect(await db.table(STORES.CUSTOMERS).get(original.id)).toMatchObject({ phone: changed.phone, serverVersion: 2 });
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(7);
      expect(await Promise.all(observed)).toMatchObject([{ phone: changed.phone, serverVersion: 2 }]);
    } finally {
      window.removeEventListener('lanzo:customers-sync-updated', onUpdate);
    }
  });

  it('isolates normalized phone collisions from legacy local identities and advances only committed customer pages', async () => {
    setCloudMode();
    const legacy = {
      id: 'legacy-phone-owner', name: 'Historial Local', phone: '+52 (55) 1234-5678', address: '',
      debt: 37, debtCents: 3700, creditLimit: 90, serverVersion: null, syncStatus: 'local',
      isActive: true
    };
    await db.table(STORES.CUSTOMERS).put(legacy);
    const ledgerEntry = {
      id: 'legacy-phone-ledger', customerId: legacy.id, amount: 12,
      type: 'payment', date: '2026-10-01T10:00:00.000Z'
    };
    await db.table(STORES.CUSTOMER_LEDGER).put(ledgerEntry);
    await syncMetaService.setMeta('customers_last_change_seq', 40, { licenseKey: TEST_LICENSE_KEY });

    const cloudCollision = remoteCustomer('cloud-phone-other-id', {
      name: 'Identidad Cloud distinta', phone: '525512345678', phone_key: '525512345678',
      debt: 0, debt_cents: 0, server_version: 1
    });
    mocks.cloud.pullCustomerChanges.mockResolvedValue({
      success: true, customers: [cloudCollision], latest_change_seq: 41, has_more: false
    });

    await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 41 }], {
      licenseKey: TEST_LICENSE_KEY
    })).resolves.toMatchObject({ applied: 1, latestChangeSeq: 41 });

    const retainedLegacy = await db.table(STORES.CUSTOMERS).get(legacy.id);
    const isolatedCloud = await db.table(STORES.CUSTOMERS).get(cloudCollision.id);
    expect(retainedLegacy).toMatchObject({
      id: legacy.id, phone: legacy.phone, debt: 37, debtCents: 3700, syncStatus: 'local'
    });
    expect(retainedLegacy).not.toHaveProperty('phoneKey');
    expect(isolatedCloud).toMatchObject({
      id: cloudCollision.id, phone: cloudCollision.phone, debt: 0, debtCents: 0,
      syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE', serverVersion: 1
    });
    expect(isolatedCloud).not.toHaveProperty('phoneKey');
    expect(await db.table(STORES.CUSTOMER_LEDGER).get(ledgerEntry.id)).toEqual(ledgerEntry);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(2);
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);
    expect(db.table(STORES.CUSTOMERS).schema.idxByName.phoneKey.unique).toBe(true);

    const collisionConflictId = `customer-phone-conflict:${cloudCollision.id}`;
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).get(collisionConflictId)).toMatchObject({
      entityType: SYNC_ENTITY_TYPES.CUSTOMER,
      entityId: cloudCollision.id,
      conflictType: 'DUPLICATE_PHONE',
      metadata: { collisionEntityId: legacy.id, normalizedPhoneMatch: true }
    });

    // Both page replay and batched migration application remain idempotent.
    mocks.cloud.pullCustomerChanges.mockResolvedValueOnce({
      success: true, customers: [cloudCollision], latest_change_seq: 41, has_more: false
    });
    await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 41 }], {
      licenseKey: TEST_LICENSE_KEY
    })).resolves.toMatchObject({ applied: 1, latestChangeSeq: 41 });
    await expect(customerLocalRepository.applyCloudCustomers([cloudCollision])).resolves.toHaveLength(1);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(2);
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).where('entityId').equals(cloudCollision.id).count()).toBe(1);
    expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);

    const nextCloudRow = remoteCustomer('cursor-after-phone-collision', {
      phone: '5557654399', phone_key: '5557654399', server_version: 1
    });
    mocks.cloud.pullCustomerChanges.mockResolvedValue({
      success: true, customers: [nextCloudRow], latest_change_seq: 42, has_more: false
    });
    const apply = vi.spyOn(customerLocalRepository, 'applyCloudCustomerInCurrentTransaction')
      .mockRejectedValueOnce(new Error('SYNTHETIC_LOCAL_APPLY_FAILURE'));
    try {
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 42 }], {
        licenseKey: TEST_LICENSE_KEY
      })).rejects.toThrow('SYNTHETIC_LOCAL_APPLY_FAILURE');
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);
      expect(await db.table(STORES.CUSTOMERS).get(nextCloudRow.id)).toBeUndefined();
      await expect(customerSyncHandler.onEvents([{ entity_type: 'customer', change_seq: 42 }], {
        licenseKey: TEST_LICENSE_KEY
      })).resolves.toMatchObject({ applied: 1, latestChangeSeq: 42 });
      expect(await syncMetaService.getMeta('customers_last_change_seq', 0, { licenseKey: TEST_LICENSE_KEY })).toBe(42);
      expect(await db.table(STORES.CUSTOMERS).get(nextCloudRow.id)).toMatchObject({
        id: nextCloudRow.id, syncStatus: 'synced', serverVersion: 1
      });
    } finally {
      apply.mockRestore();
    }
  });

  it('HDG preserves $22 and its Local movements after a rejected migration, Cloud zero, delayed ack and restart', async () => {
    setCloudMode();
    const local = {
      id: 'guard-local-history', name: 'Historia Local', phone: '5553334497', address: '',
      debt: 22, debtCents: 2200, creditLimit: 100, serverVersion: null, syncStatus: 'local'
    };
    const movement = {
      id: 'guard-local-movement', customerId: local.id, type: 'INITIAL_BALANCE',
      amount: '22', balanceAfter: '22', timestamp: '2025-01-01T00:00:00.000Z'
    };
    await db.table(STORES.CUSTOMERS).put(local);
    await db.table(STORES.CUSTOMER_LEDGER).put(movement);
    mocks.cloud.migrateLocalCustomers.mockRejectedValue({ code: 'P0001', message: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED' });
    await customerSyncHandler.onStart({ licenseKey: TEST_LICENSE_KEY, reason: 'route_demand' });
    const cloud = remoteCustomer(local.id, { phone: local.phone, debt: 0, debt_cents: 0, credit_limit: 100 });
    await customerLocalRepository.applyCloudCustomer(cloud);
    expect(await customerRepository.getCustomerById(local.id)).toMatchObject({
      debt: 22, debtCents: 2200, syncStatus: 'conflict', conflictReason: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED'
    });
    await customerLocalRepository.applyCloudCustomer({ ...cloud, server_version: 2 }, {
      source: 'mutation_ack', operationId: 'customer_repository_direct_ack'
    });
    await customerLocalRepository.applyCloudCustomer({ ...cloud, server_version: 3 }, { source: 'credit_projection' });
    await customerCreditLocalRepository.applyCloudLedgers([{
      id: movement.id, customer_id: local.id, type: 'INITIAL_BALANCE', amount: '0', server_version: 3
    }]);
    expect(await db.table(STORES.CUSTOMER_LEDGER).get(movement.id)).toEqual(movement);
    const snapshotBefore = await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${local.id}`);
    expect(snapshotBefore.value).toMatchObject({
      version: 1, customerId: local.id, amountCents: 2200, status: 'PENDING_AUTHORIZATION',
      originalCustomer: { debt: 22 }, originalLedgerEntries: [movement]
    });
    await closeTestTenantRuntime();
    await openTenantRuntime(TEST_TENANT_IDENTITY);
    grantCustomerFixtureActor();
    await customerLocalRepository.applyCloudCustomer({ ...cloud, server_version: 4 });
    await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(await customerCreditMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY }))
      .toMatchObject({ success: false, blocked: true, inserted: 0 });
    expect(await customerRepository.getCustomerById(local.id)).toMatchObject({ debt: 22, debtCents: 2200, syncStatus: 'conflict' });
    expect(await db.table(STORES.CUSTOMER_LEDGER).toArray()).toEqual([movement]);
    expect(await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${local.id}`)).toEqual(snapshotBefore);
    expect(mocks.cloud.migrateLocalCustomers).not.toHaveBeenCalled();
    expect(mocks.creditCloud.migrateLocalCredit).not.toHaveBeenCalled();
    expect(await syncMetaService.getMeta('customers_cloud_migrated', false, { licenseKey: TEST_LICENSE_KEY })).toBe(false);
    expect(await syncMetaService.getMeta('customer_credit_migrated_at', null, { licenseKey: TEST_LICENSE_KEY })).toBeNull();
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).filter((row) => row.conflictType === 'HISTORICAL_DEBT_PRESERVATION_REQUIRED').count()).toBe(1);
    const staleSave = await customerLocalRepository.saveCustomerLocal({ ...local, debt: 0, debtCents: 0 }, { syncStatus: 'pending' });
    expect(staleSave).toMatchObject({ success: false, code: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED' });
    expect(await customerRepository.getCustomerById(local.id)).toMatchObject({ debt: 22, debtCents: 2200, syncStatus: 'conflict' });
  });

  it('HDG lets normal Cloud customers create, pull, edit and replay without duplicate rows or history conflicts', async () => {
    setCloudMode();
    const cloud = remoteCustomer('guard-normal-cloud', { name: 'Normal Cloud', phone: '5553334496', credit_limit: 100 });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true, customer: cloud });
    const created = await customerRepository.saveCustomer({ id: cloud.id, name: cloud.name, phone: cloud.phone, creditLimit: 100 });
    expect(created.success).toBe(true);
    const projection = { ...cloud, debt: 30.25, debt_cents: 3025, server_version: 2 };
    const ledger = { id: 'guard-normal-cloud-ledger', customer_id: cloud.id, type: 'CARGO', amount: '30.25', balance_after: '30.25', server_version: 1 };
    mocks.creditCloud.pullCreditChanges.mockResolvedValue({
      success: true, customers: [projection], ledger_entries: [ledger], latest_change_seq: 44, has_more: false
    });
    await customerCreditSyncHandler.onEvents([], { licenseKey: TEST_LICENSE_KEY });
    await customerCreditSyncHandler.onEvents([], { licenseKey: TEST_LICENSE_KEY });
    const current = await customerRepository.getCustomerById(cloud.id);
    expect(current).toMatchObject({ debt: 30.25, debtCents: 3025, financialSource: 'cloud', syncStatus: 'synced' });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true, customer: { ...projection, name: 'Editado', server_version: 3 } });
    expect((await customerRepository.saveCustomer({ ...current, name: 'Editado' }, { existingCustomer: current })).success).toBe(true);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(1);
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(0);
    expect(await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${cloud.id}`)).toBeUndefined();
    expect(await db.table(STORES.MOVIMIENTOS_CAJA).count()).toBe(0);
  });

  it('HDG protects Local movements before a ledger-first response even when the current balance is zero', async () => {
    const local = { id: 'guard-zero-history', name: 'Historia saldada', phone: '5553334495', debt: 0, debtCents: 0, creditLimit: 100 };
    const entries = [
      { id: 'local-charge', customerId: local.id, type: 'CARGO', amount: '22' },
      { id: 'local-payment', customerId: local.id, type: 'ABONO', amount: '-22' }
    ];
    await db.table(STORES.CUSTOMERS).put(local);
    await db.table(STORES.CUSTOMER_LEDGER).bulkPut(entries);
    expect(await customerCreditLocalRepository.applyCloudLedger({
      id: entries[0].id, customer_id: local.id, type: 'CARGO', amount: '0', server_version: 1
    })).toBeNull();
    expect(await db.table(STORES.CUSTOMER_LEDGER).toArray()).toEqual(entries);
    expect(await customerRepository.getCustomerById(local.id)).toMatchObject({ debt: 0, syncStatus: 'conflict' });
    expect((await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${local.id}`)).value)
      .toMatchObject({ amountCents: 0, status: 'CONFLICT_LOCAL_ACTIVITY', originalLedgerEntries: entries });
  });

  it('HDG keeps preservation and conflicts isolated when two tenants use the same customer ID', async () => {
    const id = 'guard-shared-id';
    // Use valid identities and ownership records for cross-tenant discovery;
    // the shared single-tenant harness deliberately uses a placeholder hash.
    const identityA = { primary: 'license-id:guard-tenant-a', aliases: ['license-id:guard-tenant-a'], authority: 'license_id' };
    await closeTestTenantRuntime();
    await openTenantRuntime(identityA);
    await db.table('local_tenant_binding').put({
      key: 'primary', tenantIdentity: identityA.primary,
      tenantAliases: [...identityA.aliases], bindingVersion: 1
    });
    await db.table(STORES.CUSTOMERS).put({ id, name: 'Negocio A', phone: '5553334494', debt: 22, debtCents: 2200, creditLimit: 100 });
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(id));
    const original = await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${id}`);
    await closeTestTenantRuntime();
    const identityB = { primary: 'license-id:guard-tenant-b', aliases: ['license-id:guard-tenant-b'], authority: 'license_id' };
    await openTenantRuntime(identityB);
    for (const table of db.tables) await table.clear();
    await db.table('local_tenant_binding').put({
      key: 'primary', tenantIdentity: identityB.primary,
      tenantAliases: [...identityB.aliases], bindingVersion: 1
    });
    useAppStore.setState({ licenseDetails: { ...CLOUD_LICENSE, license_key: identityB.primary } });
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(id, { name: 'Negocio B' }));
    expect(await customerRepository.getCustomerById(id)).toMatchObject({ name: 'Negocio B', debt: 0, syncStatus: 'synced' });
    expect(await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${id}`)).toBeUndefined();
    expect(await db.table(POS_SYNC_STORES.CONFLICTS).count()).toBe(0);
    await closeTestTenantRuntime();
    await openTenantRuntime(identityA);
    useAppStore.setState({ licenseDetails: { ...CLOUD_LICENSE, license_key: identityA.primary } });
    expect(await customerRepository.getCustomerById(id)).toMatchObject({ name: 'Negocio A', debt: 22, syncStatus: 'conflict' });
    expect(await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${id}`)).toEqual(original);
  });

  it('refreshes $22 to the $30.25 credit projection during a pending directory edit without losing its draft or OCC base', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = {
      id: 'pending-credit-projection', name: 'Base', phone: '5553334499', address: '',
      debt: 22, debtCents: 2200, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    await customerRepository.saveCustomer({ ...existing, name: 'Borrador local' }, { existingCustomer: existing });
    const pending = await customerLocalRepository.getCustomerById(existing.id);
    const operations = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    expect(operations).toHaveLength(1);
    expect(operations[0].payload.customer).not.toHaveProperty('debt');
    expect(operations[0].payload.customer).not.toHaveProperty('debt_cents');
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    mocks.creditCloud.pullCreditChanges.mockResolvedValueOnce({
      success: true, latest_change_seq: 42, has_more: false,
      customers: [remoteCustomer(existing.id, {
        name: existing.name, phone: existing.phone, credit_limit: 100,
        debt: 30.25, debt_cents: 3025, server_version: 6
      })]
    });
    await customerCreditSyncHandler.onEvents([], { licenseKey: TEST_LICENSE_KEY });
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Borrador local', debt: 30.25, debtCents: 3025, creditLimit: 100,
      serverVersion: 5, syncStatus: 'pending', pendingOperationId: pending.pendingOperationId
    });
    // A delayed financial snapshot cannot roll the projection back to $22.
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(existing.id, {
      phone: existing.phone, debt: 22, debt_cents: 2200, server_version: 5
    }));
    mocks.creditCloud.pullCreditChanges.mockResolvedValueOnce({
      success: true, latest_change_seq: 42, has_more: false,
      customers: [remoteCustomer(existing.id, {
        phone: existing.phone, debt: 22, debt_cents: 2200, server_version: 5
      })]
    });
    await customerCreditSyncHandler.onEvents([], { licenseKey: TEST_LICENSE_KEY });
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(existing.id, {
      name: 'Borrador local', phone: existing.phone, credit_limit: 100,
      debt: 22, debt_cents: 2200, server_version: 7
    }), { source: 'mutation_ack', operationId: pending.pendingOperationId });
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Borrador local', debt: 30.25, debtCents: 3025, creditLimit: 100,
      serverVersion: 7, syncStatus: 'synced'
    });
    expect(await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY })).toHaveLength(1);
    expect(await db.table(STORES.CUSTOMER_LEDGER).count()).toBe(0);
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('keeps a refreshed credit projection when an in-flight directory edit becomes a conflict', async () => {
    const existing = {
      id: 'credit-conflict', name: 'Borrador', phone: '5553334498', address: '',
      debt: 30.25, debtCents: 3025, creditLimit: 100, serverVersion: 5, syncStatus: 'pending'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    await customerLocalRepository.markConflict({ ...existing, debt: 22, debtCents: 2200 }, 'VERSION_CONFLICT', {
      serverCustomer: remoteCustomer(existing.id, { debt: 30.25, debt_cents: 3025, server_version: 6 })
    });
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Borrador', debt: 30.25, debtCents: 3025, syncStatus: 'conflict'
    });
  });

  it('SV-01/SV-02 saves and recovers a FREE customer without Cloud or server version', async () => {
    const result = await customerRepository.saveCustomer({
      id: 'free-record',
      name: 'Cliente FREE', phone: '55-1234', address: 'Centro', creditLimit: 0
    });

    expect(result).toMatchObject({ success: true });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(0);

    await closeTestTenantRuntime();
    await openTenantRuntime(TEST_TENANT_IDENTITY);
    const recovered = await customerRepository.getCustomerById('free-record');
    expect(recovered).toMatchObject({
      id: 'free-record', name: 'Cliente FREE', phone: '55-1234',
      phoneKey: '551234', syncStatus: 'local', serverVersion: null
    });
    expect(await customerRepository.searchCustomers('Cliente FREE')).toHaveLength(1);
    expect(await customerRepository.searchCustomers('55-12')).toHaveLength(1);
  });

  it('SV-02 saves a FREE customer through the Customers form and real IndexedDB repository', async () => {
    const user = userEvent.setup();
    render(<CustomerForm
      onSave={(customer) => customerRepository.saveCustomer(customer)}
      onCancel={vi.fn()}
    />);
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Cliente de sección');
    await user.type(screen.getByLabelText('Teléfono *'), '5551010101');
    await user.click(screen.getByRole('button', { name: 'Guardar Cliente' }));

    await waitFor(async () => expect(await db.table(STORES.CUSTOMERS).count()).toBe(1));
    expect(await customerRepository.searchCustomers('5551010101')).toHaveLength(1);
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('SV-03 persists a FREE Fiado quick-add through the real form and repository', async () => {
    const user = userEvent.setup();
    const onCustomerSaved = vi.fn();
    render(<QuickAddCustomerModal
      show
      creditMode
      minimumCreditLimit={80}
      onClose={vi.fn()}
      onCustomerSaved={onCustomerSaved}
    />);
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Cliente Fiado FREE');
    await user.type(screen.getByLabelText('Teléfono *'), '+52 55 9876 5432');
    await user.type(screen.getByLabelText('Límite de crédito *'), '100');
    await user.click(screen.getByRole('button', { name: 'Guardar Cliente' }));

    await waitFor(() => expect(onCustomerSaved).toHaveBeenCalledTimes(1));
    const saved = await db.table(STORES.CUSTOMERS).get(onCustomerSaved.mock.calls[0][0].id);
    expect(saved).toMatchObject({
      name: 'Cliente Fiado FREE', phone: '+52 55 9876 5432', phoneKey: '525598765432',
      syncStatus: 'local', serverVersion: null, creditLimit: 100, debt: 0
    });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('keeps QuickAdd cent amounts and its pending-balance minimum without applying the Clientes $50 step', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: true,
      customer: remoteCustomer('quick-cents', { credit_limit: 80.25 })
    });
    const result = await customerRepository.saveCustomer({
      id: 'quick-cents', name: 'Fiado con centavos', phone: '5551110000', creditLimit: 80.25
    }, { creditLimitContext: 'quick_add', minimumCreditLimit: 80 });

    expect(result.success).toBe(true);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer.credit_limit).toBe(80.25);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(await customerLocalRepository.getCustomerById('quick-cents')).toMatchObject({ creditLimit: 80.25, debt: 0 });

    const rejected = await customerRepository.saveCustomer({
      name: 'Fiado bajo mínimo', phone: '5551110001', creditLimit: 79.99
    }, { creditLimitContext: 'quick_add', minimumCreditLimit: 80 });
    expect(rejected).toMatchObject({ success: false, code: 'INVALID_CUSTOMER_CREDIT_LIMIT' });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
  });

  it('SV-05 creates a PRO customer online with the positive server version returned by Cloud', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: true,
      customer: remoteCustomer('pro-new', {
        name: 'Cliente PRO', phone: '5559090909', phone_key: '5559090909', server_version: 1
      }),
      server_version: 1,
      change_seq: 16
    });

    const result = await customerRepository.saveCustomer({
      id: 'pro-new', name: 'Cliente PRO', phone: '5559090909', creditLimit: 0,
      debt: 99, debtCents: 9900
    });

    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: null }));
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt_cents');
    expect(result.data).toMatchObject({ id: 'pro-new', serverVersion: 1, syncStatus: 'synced' });
    expect(result.data).toMatchObject({ debt: 0, debtCents: 0 });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
  });

  it('PH-05 keeps the normalized duplicate phone message and does not add another customer', async () => {
    await customerRepository.saveCustomer({
      name: 'Cliente existente', phone: '+52 (55) 1234-5678', creditLimit: 0
    });
    const user = userEvent.setup();
    const onCustomerSaved = vi.fn();
    render(<QuickAddCustomerModal show onClose={vi.fn()} onCustomerSaved={onCustomerSaved} />);
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Cliente duplicado');
    await user.type(screen.getByLabelText('Teléfono *'), '525512345678');
    await user.click(screen.getByRole('button', { name: 'Guardar Cliente' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('El telefono ya esta registrado para otro cliente.');
    expect(onCustomerSaved).not.toHaveBeenCalled();
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('SV-04 edits a FREE historical customer without changing identity, debt, credit, or sync history', async () => {
    const legacy = {
      id: 'legacy-free', name: 'Cliente antiguo', phone: '5551112222', phoneKey: '5551112222',
      address: '', debt: 42.5, debtCents: 4250, creditLimit: 250,
      createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-02T00:00:00.000Z'
    };
    await db.table(STORES.CUSTOMERS).put(legacy);
    const existing = await customerLocalRepository.getCustomerById(legacy.id);

    const result = await customerRepository.saveCustomer({
      name: 'Cliente actualizado', phone: legacy.phone, address: legacy.address,
      creditLimit: legacy.creditLimit
    }, { existingCustomer: existing });

    expect(result.success).toBe(true);
    expect(await customerLocalRepository.getCustomerById(legacy.id)).toMatchObject({
      id: legacy.id, name: 'Cliente actualizado', debt: 42.5, debtCents: 4250,
      creditLimit: 250, serverVersion: null, syncStatus: 'local'
    });
  });

  it('preserves a FREE decimal limit across name and phone edits, reload, and rejects forged references', async () => {
    const existing = { id: 'decimal-free', name: 'Antes', phone: '5551112222', address: '', debt: 42.5, debtCents: 4250, creditLimit: 80.25 };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    let result = await customerRepository.saveCustomer({ name: 'Nuevo', phone: existing.phone, address: '', creditLimit: 80.25 }, { existingCustomer: existing });
    expect(result.success).toBe(true);
    let saved = await customerLocalRepository.getCustomerById(existing.id);
    result = await customerRepository.saveCustomer({ name: 'Nuevo', phone: '5551113333', address: 'Centro', creditLimit: 80.25 }, { existingCustomer: saved });
    expect(result.success).toBe(true);
    saved = await customerLocalRepository.getCustomerById(existing.id);
    expect(saved).toMatchObject({ creditLimit: 80.25, debt: 42.5, debtCents: 4250, phone: '5551113333', address: 'Centro' });
    expect((await customerRepository.saveCustomer({ ...saved, creditLimit: 80.26 }, { existingCustomer: { ...saved, creditLimit: 80.26 } })).success).toBe(false);
    expect((await customerRepository.saveCustomer({ ...saved, creditLimit: -1 }, { existingCustomer: saved })).success).toBe(false);
    expect((await customerRepository.saveCustomer({ ...saved, creditLimit: 100 }, { existingCustomer: saved })).success).toBe(true);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({ creditLimit: 100, debt: 42.5, debtCents: 4250 });
  });

  it('reconciles a PRO name edit against a concurrent address with a decimal limit', async () => {
    setCloudMode();
    const existing = { id: 'decimal-online', name: 'Base', phone: '5553334406', address: 'Antes', debt: 22, debtCents: 2200, creditLimit: 80.25, serverVersion: 5, syncStatus: 'synced' };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer
      .mockResolvedValueOnce({ success: false, code: 'VERSION_CONFLICT', customer: remoteCustomer(existing.id, { name: 'Base', phone: existing.phone, address: 'Cloud', credit_limit: 80.25, server_version: 6 }) })
      .mockResolvedValueOnce({ success: true, customer: remoteCustomer(existing.id, { name: 'Local', phone: existing.phone, address: 'Cloud', credit_limit: 80.25, server_version: 7 }) });
    const result = await customerRepository.saveCustomer({ ...existing, name: 'Local' }, { existingCustomer: existing });
    expect(result.success).toBe(true);
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(2);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0]).toMatchObject({ expectedVersion: 6, customer: { name: 'Local', address: 'Cloud', credit_limit: 80.25 } });
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({ creditLimit: 80.25, debt: 22, debtCents: 2200, serverVersion: 7 });
  });

  it('asks for review if a newer local snapshot changed the open decimal limit', async () => {
    setCloudMode();
    const opened = { id: 'decimal-refresh', name: 'Base', phone: '5553334406', address: '', debt: 22, debtCents: 2200, creditLimit: 80.25, serverVersion: 5, syncStatus: 'synced' };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection({ ...opened, creditLimit: 100, serverVersion: 6 }));
    const result = await customerRepository.saveCustomer({ ...opened, name: 'Local' }, { existingCustomer: opened });
    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT', currentCustomer: { creditLimit: 100 } });
    expect(result.fieldConflicts).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'creditLimit', proposedValue: 80.25, currentValue: 100 })]));
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('requires review when both devices change a decimal credit limit', async () => {
    setCloudMode();
    const existing = { id: 'decimal-conflict', name: 'Base', phone: '5553334406', address: '', debt: 22, debtCents: 2200, creditLimit: 80.25, serverVersion: 5, syncStatus: 'synced' };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: false, code: 'VERSION_CONFLICT', customer: remoteCustomer(existing.id, { name: 'Base', phone: existing.phone, credit_limit: 150, server_version: 6 }) });
    const result = await customerRepository.saveCustomer({ ...existing, creditLimit: 100 }, { existingCustomer: existing });
    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT' });
    expect(result.fieldConflicts).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'creditLimit', baseValue: 80.25, proposedValue: 100, currentValue: 150 })]));
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({ debt: 22, debtCents: 2200 });
  });

  it('blocks a changed decimal outbox value despite a valid baseline', async () => {
    setCloudMode();
    const result = await customerSyncHandler.pushOperation({ id: 'bad-decimal', idempotencyKey: 'bad-decimal', licenseKey: TEST_LICENSE_KEY, operation: SYNC_OPERATIONS.UPSERT, entityId: 'bad-decimal', metadata: { creditLimitContext: 'directory' }, payload: { expectedVersion: 5, baseCustomer: { id: 'bad-decimal', credit_limit: 80.25 }, customer: { id: 'bad-decimal', name: 'Base', phone: '5553334406', credit_limit: 80.26 } } });
    expect(result).toMatchObject({ conflict: { code: 'INVALID_CUSTOMER_CREDIT_LIMIT' } });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('preserves a decimal limit when the customer form edits a name', async () => {
    const existing = { id: 'decimal-form', name: 'Antes', phone: '5551112222', address: '', debt: 10, debtCents: 1000, creditLimit: 80.25 };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    const user = userEvent.setup();
    const onSave = vi.fn((data) => customerRepository.saveCustomer(data, { existingCustomer: existing }));
    render(<CustomerForm customerToEdit={existing} onSave={onSave} onCancel={() => {}} />);
    const name = screen.getByLabelText(/nombre/i);
    await user.clear(name);
    await user.type(name, 'Después');
    await user.click(screen.getByRole('button', { name: /guardar cliente/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await waitFor(async () => expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({ name: 'Después', creditLimit: 80.25, debtCents: 1000 }));
  });

  it('queues and synchronizes a preserved decimal limit exactly once', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = { id: 'decimal-offline', name: 'Base', phone: '5553334406', address: '', debt: 22, debtCents: 2200, creditLimit: 80.25, serverVersion: 5, syncStatus: 'synced' };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    expect(await customerRepository.saveCustomer({ ...existing, name: 'Local' }, { existingCustomer: existing })).toMatchObject({ success: true, pending: true });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.baseCustomer.credit_limit).toBe(80.25);
    mocks.cloud.upsertCustomer.mockResolvedValue({ success: true, customer: remoteCustomer(existing.id, { name: 'Local', credit_limit: 80.25, server_version: 6 }) });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    await syncOutboxService.markProcessing(queued[0].id, { licenseKey: TEST_LICENSE_KEY });
    const response = await customerSyncHandler.pushOperation(queued[0]);
    await syncOutboxService.markSynced(queued[0].id, response, { licenseKey: TEST_LICENSE_KEY });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({ creditLimit: 80.25, debt: 22, debtCents: 2200, serverVersion: 6 });
  });

  it('SV-05 applies a positive Cloud version and preserves expectedVersion on PRO edit', async () => {
    setCloudMode();
    await db.table(STORES.CUSTOMERS).put({
      ...remoteCustomer('cloud-edit', { name: 'Antes', debt: 25, debt_cents: 2500, credit_limit: 200, server_version: 5 }),
      phoneKey: '5551234567', debt: 25, debtCents: 2500, creditLimit: 200,
      serverVersion: 5, syncStatus: 'synced', financialSource: 'cloud', lastCloudDebtCents: 2500
    });
    const existing = await customerLocalRepository.getCustomerById('cloud-edit');
    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: true,
      customer: remoteCustomer('cloud-edit', {
        name: 'Después', debt: 25, debt_cents: 2500,
        credit_limit: 200, server_version: 6
      }),
      server_version: 6,
      change_seq: 17
    });

    const result = await customerRepository.saveCustomer({
      name: 'Después', phone: existing.phone, address: '', creditLimit: 200
    }, { existingCustomer: existing });

    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 5 }));
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt_cents');
    expect(result.data).toMatchObject({
      id: 'cloud-edit', serverVersion: 6, syncStatus: 'synced',
      debt: 25, debtCents: 2500, creditLimit: 200
    });
    expect(await customerLocalRepository.getCustomerById('cloud-edit')).toMatchObject({
      id: 'cloud-edit', serverVersion: 6, debt: 25, debtCents: 2500, creditLimit: 200
    });
  });

  it('keeps PRO version conflicts visible and retains the local row', async () => {
    setCloudMode();
    const existing = {
      id: 'conflicted-customer', name: 'Antes', phone: '5553334444', phoneKey: '5553334444',
      debt: 15, debtCents: 1500, creditLimit: 100, serverVersion: 5,
      syncStatus: 'synced', createdAt: '2026-10-01T00:00:00.000Z'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: false,
      code: 'VERSION_CONFLICT',
      message: 'El cliente fue modificado en otro dispositivo.',
      customer: remoteCustomer(existing.id, { server_version: 6, debt: 15, debt_cents: 1500, credit_limit: 100 })
    });

    const result = await customerRepository.saveCustomer({
      name: 'Edición local', phone: existing.phone, creditLimit: existing.creditLimit
    }, { existingCustomer: existing });

    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 5 }));
    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT' });
    expect(result.fieldConflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'name', currentValue: 'Cliente Cloud', proposedValue: 'Edición local' })
    ]));
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      id: existing.id, syncStatus: 'conflict', debt: 15, debtCents: 1500, creditLimit: 100
    });
  });

  it('three-way merges a stale same-device edit after Cloud advanced and confirms once with a new key', async () => {
    setCloudMode();
    const existing = {
      id: 'stale-device-edit', name: 'Base', phone: '5553334400', phoneKey: '5553334400',
      address: 'Dirección base', debt: 22, debtCents: 2200, creditLimit: 100,
      serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, {
          name: 'Base', address: 'Dirección Cloud', debt: 22, debt_cents: 2200,
          credit_limit: 100, server_version: 6
        })
      })
      .mockImplementationOnce(async ({ idempotencyKey, customer }) => {
        const [row] = await db.table(POS_SYNC_STORES.OUTBOX).toArray();
        expect(row).toMatchObject({ idempotencyKey, status: 'processing',
          payload: { customer, expectedVersion: 6 },
          metadata: { previousAttempt: { code: 'VERSION_CONFLICT',
            idempotencyKey: mocks.cloud.upsertCustomer.mock.calls[0][0].idempotencyKey } }
        });
        return {
          success: true,
          customer: remoteCustomer(existing.id, {
            name: 'Nombre local', address: 'Dirección Cloud', debt: 22, debt_cents: 2200,
            credit_limit: 100, server_version: 7
          })
        };
      });

    const result = await customerRepository.saveCustomer({
      name: 'Nombre local', phone: existing.phone, address: existing.address, creditLimit: 100
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: true, data: { serverVersion: 7, syncStatus: 'synced' } });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(2);
    expect(mocks.cloud.upsertCustomer.mock.calls.map(([call]) => call.expectedVersion)).toEqual([5, 6]);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0].idempotencyKey)
      .not.toBe(mocks.cloud.upsertCustomer.mock.calls[0][0].idempotencyKey);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0].customer).toMatchObject({
      name: 'Nombre local', address: 'Dirección Cloud'
    });
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0].customer).not.toHaveProperty('debt');
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0].customer).not.toHaveProperty('debt_cents');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      id: existing.id, name: 'Nombre local', debt: 22, debtCents: 2200, serverVersion: 7
    });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
  });

  it('uses a newer local serverVersion when only the version changed before the open form was saved', async () => {
    setCloudMode();
    const opened = {
      id: 'same-device-version-only', name: 'Base', phone: '5553334408', address: 'Dirección',
      debt: 0, debtCents: 0, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(opened));
    await customerLocalRepository.applyCloudCustomer(remoteCustomer(opened.id, {
      name: opened.name, phone: opened.phone, address: opened.address, credit_limit: 100, server_version: 6
    }));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(opened.id, { name: 'Edición', phone: opened.phone, address: opened.address, credit_limit: 100, server_version: 7 })
    });

    const result = await customerRepository.saveCustomer({
      name: 'Edición', phone: opened.phone, address: opened.address, creditLimit: 100
    }, { existingCustomer: opened });

    expect(result).toMatchObject({ success: true, data: { serverVersion: 7 } });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].expectedVersion).toBe(6);
  });

  it('returns a field-level conflict for overlapping edits and preserves both values plus exact debt', async () => {
    setCloudMode();
    const existing = {
      id: 'overlap-edit', name: 'Base', phone: '5553334401', phoneKey: '5553334401',
      address: '', debt: 22.5, debtCents: 2250, creditLimit: 100,
      serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: false, code: 'VERSION_CONFLICT',
      customer: remoteCustomer(existing.id, {
        name: 'Nombre Cloud', debt: 99, debt_cents: 9900, credit_limit: 100, server_version: 6
      })
    });

    const result = await customerRepository.saveCustomer({
      name: 'Nombre local', phone: existing.phone, address: '', creditLimit: 100
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT' });
    expect(result.message).not.toMatch(/otro dispositivo/i);
    expect(result.fieldConflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'name', currentValue: 'Nombre Cloud', proposedValue: 'Nombre local' })
    ]));
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Nombre local', debt: 22.5, debtCents: 2250, syncStatus: 'conflict'
    });
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      conflictCloudSnapshot: { name: 'Nombre Cloud', serverVersion: 6, debt: 99, debtCents: 9900 },
      debt: 22.5,
      debtCents: 2250
    });
  });

  it('applies a deliberate conflict resolution with a fresh Cloud base and keeps local debt projection', async () => {
    setCloudMode();
    const baseline = remoteCustomer('resolved-edit', {
      name: 'Nombre Cloud', phone: '5553334410', address: '', debt: 99,
      debt_cents: 9900, credit_limit: 100, server_version: 6
    });
    const existing = {
      id: baseline.id, name: 'Nombre local', phone: baseline.phone, address: '',
      debt: 22.5, debtCents: 2250, creditLimit: 100, serverVersion: 6,
      syncStatus: 'conflict', conflictReason: 'VERSION_CONFLICT',
      conflictCloudSnapshot: { ...baseline, debt: 99, debtCents: 9900, creditLimit: 100, serverVersion: 6 },
      conflictBaseSnapshot: { ...baseline, name: 'Base', serverVersion: 5 }
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(existing.id, {
        name: 'Nombre local', phone: existing.phone, debt: 99, debt_cents: 9900,
        credit_limit: 100, server_version: 7
      })
    });

    const result = await customerRepository.saveCustomer({
      name: 'Nombre local', phone: existing.phone, address: '', creditLimit: 100
    }, { existingCustomer: existing.conflictCloudSnapshot, resolutionAcknowledged: true });

    expect(result).toMatchObject({ success: true, data: { serverVersion: 7, syncStatus: 'synced' } });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 6 }));
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Nombre local', debt: 22.5, debtCents: 2250, serverVersion: 7, syncStatus: 'synced'
    });
  });

  it('keeps a pending local draft when a Cloud snapshot arrives before the outbox is sent', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = {
      id: 'realtime-pending-edit', name: 'Base', phone: '5553334411', address: 'Base address',
      debt: 12, debtCents: 1200, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    await customerRepository.saveCustomer({
      name: 'Local draft', phone: existing.phone, address: existing.address, creditLimit: 100
    }, { existingCustomer: existing });

    const applied = await customerLocalRepository.applyCloudCustomer(remoteCustomer(existing.id, {
      name: 'Base', phone: existing.phone, address: 'Cloud address', credit_limit: 100,
      debt: 88, debt_cents: 8800, server_version: 6
    }));

    expect(applied).toMatchObject({
      name: 'Local draft', address: 'Base address', serverVersion: 5,
      syncStatus: 'pending', debt: 12, debtCents: 1200,
      latestCloudSnapshot: { name: 'Base', address: 'Cloud address', serverVersion: 6, debt: 88, debtCents: 8800 }
    });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
    expect(await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY })).toHaveLength(1);
  });

  it('requires explicit review when both Cloud and local changed the credit limit', async () => {
    setCloudMode();
    const existing = {
      id: 'credit-limit-overlap', name: 'Cliente', phone: '5553334402', address: '',
      debt: 80, debtCents: 8000, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: false, code: 'VERSION_CONFLICT',
      customer: remoteCustomer(existing.id, {
        name: 'Cliente', debt: 80, debt_cents: 8000, credit_limit: 200, server_version: 6
      })
    });

    const result = await customerRepository.saveCustomer({
      name: existing.name, phone: existing.phone, address: '', creditLimit: 150
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT' });
    expect(result.fieldConflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'creditLimit', currentValue: 200, proposedValue: 150 })
    ]));
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      creditLimit: 150, debt: 80, debtCents: 8000, syncStatus: 'conflict'
    });
  });

  it('stops after one safe reattempt when Cloud changes again during the retry', async () => {
    setCloudMode();
    const existing = {
      id: 'second-collision', name: 'Base', phone: '5553334403', address: 'Base address',
      debt: 10, debtCents: 1000, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, { name: 'Base', address: 'Cloud one', server_version: 6 })
      })
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, { name: 'Base', address: 'Cloud two', server_version: 7 })
      });

    const result = await customerRepository.saveCustomer({
      name: 'Local name', phone: existing.phone, address: existing.address, creditLimit: 100
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_FIELDS_CONFLICT' });
    expect(result.fieldConflicts.length).toBeGreaterThan(0);
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(2);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Local name', syncStatus: 'conflict'
    });
  });

  it('blocks a deleted Cloud customer instead of recreating it', async () => {
    setCloudMode();
    const existing = {
      id: 'deleted-edit', name: 'Cliente', phone: '5553334404', address: '',
      debt: 0, debtCents: 0, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: false, code: 'CUSTOMER_DELETED',
      customer: remoteCustomer(existing.id, { deleted_at: '2026-10-28T10:00:00.000Z', server_version: 6 })
    });

    const result = await customerRepository.saveCustomer({
      name: 'Edición', phone: existing.phone, address: '', creditLimit: 100
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_DELETED' });
    expect(result.message).toBe('Este cliente ya fue eliminado y no puede editarse.');
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      syncStatus: 'conflict', conflictReason: 'CUSTOMER_DELETED', isActive: false
    });
  });

  it('returns an inline duplicate-phone error without attributing it to another device', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: false, code: 'DUPLICATE_PHONE',
      message: 'El telefono ya esta registrado para otro cliente.'
    });
    const result = await customerRepository.saveCustomer({
      name: 'Duplicado', phone: '5553334409', creditLimit: 0
    });

    expect(result).toMatchObject({ success: false, code: 'DUPLICATE_PHONE' });
    expect(result.fieldErrors.phone).toMatch(/tel[eé]fono/i);
    expect(result.message).not.toMatch(/otro dispositivo/i);
    const [proposal] = await db.table(STORES.CUSTOMERS).toArray();
    expect(proposal).toMatchObject({ name: 'Duplicado', syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE' });
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([
      { entityId: proposal.id, status: 'conflict', payload: { customer: { name: 'Duplicado' } } }
    ]);
  });

  it('lets the owner correct a phone after an outbox duplicate without reusing the failed Cloud mutation', async () => {
    setCloudMode();
    const conflicted = {
      id: 'duplicate-outbox-phone', name: 'Cliente', phone: '5553334412', address: '',
      debt: 14, debtCents: 1400, creditLimit: 100, serverVersion: 5,
      syncStatus: 'conflict', conflictReason: 'DUPLICATE_PHONE'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(conflicted));
    await db.table(STORES.CUSTOMERS).update(conflicted.id, { debtCents: 1401 });
    const rejected = await customerRepository.saveCustomer({
      name: conflicted.name, phone: conflicted.phone, address: '', creditLimit: 100
    }, { existingCustomer: conflicted });
    expect(rejected).toMatchObject({ code: 'DUPLICATE_PHONE', fieldErrors: { phone: expect.any(String) } });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();

    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(conflicted.id, {
        name: conflicted.name, phone: '5553334413', phone_key: '5553334413', debt: 90,
        debt_cents: 9000, credit_limit: 100, server_version: 6
      })
    });
    const corrected = await customerRepository.saveCustomer({
      name: conflicted.name, phone: '5553334413', address: '', creditLimit: 100
    }, { existingCustomer: conflicted });

    expect(corrected).toMatchObject({ success: true, data: { phone: '5553334413', serverVersion: 6 } });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].expectedVersion).toBe(5);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(await customerLocalRepository.getCustomerById(conflicted.id)).toMatchObject({
      phone: '5553334413', phoneKey: '5553334413', debt: 14, debtCents: 1401,
      syncStatus: 'synced', conflictReason: null
    });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
  });

  it('allows Staff with the effective customers permission and rejects Staff without it', async () => {
    setCloudMode();
    mocks.actorPermission.actorType = 'staff';
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer('authorized-staff', { name: 'Staff autorizado', phone: '5553334414', server_version: 1 })
    });
    const allowed = await customerRepository.saveCustomer({
      id: 'authorized-staff', name: 'Staff autorizado', phone: '5553334414', creditLimit: 0
    });
    expect(allowed).toMatchObject({ success: true });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);

    mocks.actorPermission.allowed = false;
    const result = await customerRepository.saveCustomer({
      name: 'No autorizado', phone: '5553334415', creditLimit: 0
    });

    expect(result).toMatchObject({ success: false, code: 'CUSTOMER_PERMISSION_REQUIRED' });
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(1);
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    mocks.actorPermission.allowed = true;
    mocks.actorPermission.actorType = 'admin';
  });

  it('reuses the same rebased outbox key after an uncertain network response without duplicating the row', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = {
      id: 'offline-rebase', name: 'Base', phone: '5553334406', address: 'Base address',
      debt: 22, debtCents: 2200, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    const queuedSave = await customerRepository.saveCustomer({
      name: 'Local name', phone: existing.phone, address: existing.address, creditLimit: 100
    }, { existingCustomer: existing });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    expect(queuedSave.pending).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.baseCustomer).not.toHaveProperty('debt');

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    mocks.cloud.upsertCustomer
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, { name: 'Base', address: 'Cloud address', server_version: 6, debt: 22, debt_cents: 2200 })
      })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await syncOutboxService.markProcessing(queued[0].id, { licenseKey: TEST_LICENSE_KEY });
    await expect(customerSyncHandler.pushOperation(queued[0])).rejects.toThrow('Failed to fetch');
    await syncOutboxService.markFailed(queued[0].id, new TypeError('Failed to fetch'), { licenseKey: TEST_LICENSE_KEY });

    const retry = await syncOutboxService.getOperation(queued[0].id, { licenseKey: TEST_LICENSE_KEY });
    expect(retry.id).toBe(queued[0].id);
    expect(retry.status).toBe('pending');
    expect(retry.idempotencyKey).toBe(mocks.cloud.upsertCustomer.mock.calls[1][0].idempotencyKey);
    expect(retry.idempotencyKey).not.toBe(mocks.cloud.upsertCustomer.mock.calls[0][0].idempotencyKey);
    expect(retry.payload.expectedVersion).toBe(6);
    expect(retry.payload.customer).not.toHaveProperty('debt');
    expect(retry.payload.customer).not.toHaveProperty('debt_cents');

    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true,
      customer: remoteCustomer(existing.id, {
        name: 'Local name', address: 'Cloud address', debt: 22, debt_cents: 2200,
        credit_limit: 100, server_version: 7
      })
    });
    await syncOutboxService.markProcessing(retry.id, { licenseKey: TEST_LICENSE_KEY });
    const confirmed = await customerSyncHandler.pushOperation(retry);
    await syncOutboxService.markSynced(retry.id, confirmed, { licenseKey: TEST_LICENSE_KEY });

    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(3);
    expect(mocks.cloud.upsertCustomer.mock.calls[2][0].idempotencyKey)
      .toBe(mocks.cloud.upsertCustomer.mock.calls[1][0].idempotencyKey);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(1);
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      name: 'Local name', address: 'Cloud address', debt: 22, debtCents: 2200,
      serverVersion: 7, syncStatus: 'synced'
    });
  });

  it('turns a second offline collision into one visible outbox conflict with no third write', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = {
      id: 'offline-second-collision', name: 'Base', phone: '5553334407', address: 'Base address',
      debt: 5, debtCents: 500, creditLimit: 100, serverVersion: 5, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    await customerRepository.saveCustomer({
      name: 'Local name', phone: existing.phone, address: existing.address, creditLimit: 100
    }, { existingCustomer: existing });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    mocks.cloud.upsertCustomer
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, { name: 'Base', address: 'Cloud one', server_version: 6 })
      })
      .mockResolvedValueOnce({
        success: false, code: 'VERSION_CONFLICT',
        customer: remoteCustomer(existing.id, { name: 'Base', address: 'Cloud two', server_version: 7 })
      });

    await syncOutboxService.markProcessing(queued[0].id, { licenseKey: TEST_LICENSE_KEY });
    const result = await customerSyncHandler.pushOperation(queued[0]);
    await syncOutboxService.markConflict(queued[0].id, result.conflict, { licenseKey: TEST_LICENSE_KEY });

    expect(result.conflict.code).toBe('CUSTOMER_RETRY_LIMIT_REACHED');
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(2);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(1);
    expect((await db.table(POS_SYNC_STORES.OUTBOX).get(queued[0].id)).status).toBe('conflict');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      syncStatus: 'conflict', conflictReason: 'CUSTOMER_RETRY_LIMIT_REACHED', name: 'Local name'
    });
  });

  it('retains the original credit limit and historical debt when Cloud rejects an edit', async () => {
    setCloudMode();
    const existing = {
      id: 'rejected-limit-edit', name: 'Antes', phone: '5553334444', phoneKey: '5553334444',
      debt: 80, debtCents: 8000, creditLimit: 100, serverVersion: 5,
      syncStatus: 'synced', createdAt: '2026-10-01T00:00:00.000Z'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));
    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: false,
      code: 'CREDIT_LIMIT_REJECTED',
      message: 'El cambio no fue aceptado.'
    });

    const result = await customerRepository.saveCustomer({
      name: 'Después', phone: existing.phone, address: '', creditLimit: 50
    }, { existingCustomer: existing });

    expect(result).toMatchObject({ success: false, code: 'CREDIT_LIMIT_REJECTED' });
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).toMatchObject({ credit_limit: 50 });
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt');
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].customer).not.toHaveProperty('debt_cents');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      id: existing.id, creditLimit: 100, debt: 80, debtCents: 8000, serverVersion: 5, syncStatus: 'conflict', financialSource: 'cloud', lastCloudDebtCents: 8000
    });
  });

  it.each(['create', 'edit', 'archive'])('persists an online %s and wins the shared claim before dispatch', async (operation) => {
    setCloudMode();
    const existing = { id: 'durable-online', name: 'Inicial', phone: '5552223333', creditLimit: 0, serverVersion: 4 };
    if (operation !== 'create') await db.table(STORES.CUSTOMERS).put({ ...existing, syncStatus: 'synced' });
    const remote = operation === 'archive' ? mocks.cloud.deleteCustomer : mocks.cloud.upsertCustomer;
    remote.mockImplementationOnce(async ({ customer, customerId, idempotencyKey, expectedVersion }) => {
      const id = customerId || customer.id;
      const row = await db.table(POS_SYNC_STORES.OUTBOX).get(idempotencyKey);
      expect(row).toMatchObject({ status: 'processing', entityId: id, idempotencyKey,
        actorSensitivity: 'actor_bound', payload: { customer: customer || { id }, expectedVersion } });
      expect(row.claimToken).toBeTruthy();
      expect(await customerLocalRepository.getCustomerById(id)).toMatchObject({ syncStatus: 'pending', pendingOperationId: row.id });
      await expect(syncOutboxService.claimPendingOperation(row, { licenseKey: TEST_LICENSE_KEY, isCurrent: () => true }))
        .resolves.toBeNull();
      return { success: true, customer: remoteCustomer(id, { name: 'Confirmado', server_version: 5,
        ...(operation === 'archive' ? { deleted_at: new Date().toISOString() } : {}) }) };
    });
    const result = operation === 'archive'
      ? await customerRepository.deleteCustomer(existing.id)
      : await customerRepository.saveCustomer({ ...existing, name: 'Propuesta' },
        operation === 'edit' ? { existingCustomer: existing } : {});
    expect(result).toMatchObject({ success: true, data: { syncStatus: 'synced' } });
    expect(remote).toHaveBeenCalledOnce();
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([{ status: 'synced' }]);
  });

  it('keeps a saved online mutation pending when the tenant lease closes before claim', async () => {
    setCloudMode();
    mocks.denyImmediateLease = true;
    const result = await customerRepository.saveCustomer({ name: 'Antes del claim', phone: '5552223333', creditLimit: 0 });
    expect(result).toMatchObject({ success: true, pending: true, data: { syncStatus: 'pending' } });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([
      { status: 'pending', entityId: result.data.id, idempotencyKey: result.data.pendingOperationId }
    ]);
  });

  it('reclaims an expired online claim without applying its late ACK or changing the key', async () => {
    setCloudMode();
    let finish;
    let firstArgs;
    mocks.cloud.upsertCustomer.mockImplementationOnce(args => {
      firstArgs = args;
      return new Promise(resolve => { finish = resolve; });
    });
    const original = customerRepository.saveCustomer({ name: 'Pendiente', phone: '5552223333', creditLimit: 0 });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const table = db.table(POS_SYNC_STORES.OUTBOX);
    await table.update(firstArgs.idempotencyKey, { updatedAt: '2000-01-01T00:00:00Z' });
    await syncOutboxService.resetStuckProcessing(1, { licenseKey: TEST_LICENSE_KEY });
    const pending = await table.get(firstArgs.idempotencyKey);
    const claim = await syncOutboxService.claimPendingOperation(pending, { licenseKey: TEST_LICENSE_KEY, isCurrent: () => true });
    expect(claim.payload.customer).toEqual(firstArgs.customer);
    finish({ success: true, customer: remoteCustomer(firstArgs.customer.id, { name: 'ACK viejo', server_version: 2 }) });
    expect(await original).toMatchObject({ pending: true });
    expect(await table.get(pending.id)).toMatchObject({ status: 'processing', claimToken: claim.claimToken });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({ success: true,
      customer: remoteCustomer(firstArgs.customer.id, { name: 'Confirmado', server_version: 2 }) });
    await customerSyncHandler.pushOperation(claim);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0]).toMatchObject({ customer: firstArgs.customer, idempotencyKey: firstArgs.idempotencyKey });
    expect(await customerLocalRepository.getCustomerById(firstArgs.customer.id)).toMatchObject({ name: 'Confirmado', syncStatus: 'synced' });
  });

  it('SV-06/SV-07 queues a PRO offline customer without version zero and reapplies recovery idempotently', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const created = await customerRepository.saveCustomer({
      name: 'Cliente offline', phone: '5552223333', creditLimit: 0
    });

    expect(created).toMatchObject({ success: true, pending: true, data: { serverVersion: null, syncStatus: 'pending' } });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      entityId: created.data.id,
      payload: { expectedVersion: null, customer: { id: created.data.id } }
    });
    expect(queued[0].payload.customer.server_version).toBeUndefined();
    expect(queued[0].metadata.creditLimitContext).toBe('directory');
    expect(queued[0].payload.customer).not.toHaveProperty('debt');
    expect(queued[0].payload.customer).not.toHaveProperty('debt_cents');
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    const recoveredResponse = {
      success: true,
      customer: remoteCustomer(created.data.id, {
        name: 'Cliente offline', phone: '5552223333', phone_key: '5552223333', server_version: 1
      }),
      server_version: 1,
      change_seq: 18
    };
    mocks.cloud.upsertCustomer.mockResolvedValue(recoveredResponse);

    await customerSyncHandler.pushOperation(queued[0]);
    await customerSyncHandler.pushOperation(queued[0]);
    const saved = await customerLocalRepository.getCustomerById(created.data.id);
    expect(saved).toMatchObject({ id: created.data.id, serverVersion: 1, syncStatus: 'synced' });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(mocks.cloud.upsertCustomer).toHaveBeenCalledTimes(2);
    expect(mocks.cloud.upsertCustomer.mock.calls[0][0].idempotencyKey)
      .toBe(mocks.cloud.upsertCustomer.mock.calls[1][0].idempotencyKey);
  });

  it('keeps the known positive version and expectedVersion on a PRO offline edit', async () => {
    setCloudMode();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const existing = {
      id: 'offline-edit', name: 'Antes', phone: '5551011121', phoneKey: '5551011121',
      address: '', debt: 19, debtCents: 1900, creditLimit: 100,
      serverVersion: 4, syncStatus: 'synced'
    };
    await db.table(STORES.CUSTOMERS).put(knownCloudProjection(existing));

    const result = await customerRepository.saveCustomer({
      name: 'Después', phone: existing.phone, creditLimit: existing.creditLimit
    }, { existingCustomer: existing });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });

    expect(result).toMatchObject({ success: true, pending: true, data: { serverVersion: 4, syncStatus: 'pending' } });
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.expectedVersion).toBe(4);
    expect(queued[0].metadata.creditLimitContext).toBe('directory');
    expect(await customerLocalRepository.getCustomerById(existing.id)).toMatchObject({
      id: existing.id, name: 'Después', serverVersion: 4,
      debt: 19, debtCents: 1900, creditLimit: 100
    });
    expect(queued[0].payload.customer).not.toHaveProperty('debt');
    expect(queued[0].payload.customer).not.toHaveProperty('debt_cents');
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('queues and recovers a PRO save after a temporary online network error', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const pending = await customerRepository.saveCustomer({
      name: 'Cliente red temporal', phone: '5557778888', creditLimit: 0
    });
    expect(pending).toMatchObject({
      success: true, pending: true, data: { syncStatus: 'pending', serverVersion: null }
    });
    const queued = await syncOutboxService.getPendingOperations({ licenseKey: TEST_LICENSE_KEY });
    expect(queued).toHaveLength(1);

    mocks.cloud.upsertCustomer.mockResolvedValue({
      success: true,
      customer: remoteCustomer(pending.data.id, {
        name: 'Cliente red temporal', phone: '5557778888',
        phone_key: '5557778888', server_version: 1
      }),
      server_version: 1,
      change_seq: 19
    });
    const claim = await syncOutboxService.claimPendingOperation(queued[0], {
      licenseKey: TEST_LICENSE_KEY, isCurrent: () => true
    });
    await customerSyncHandler.pushOperation(claim);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0]).toMatchObject({
      idempotencyKey: mocks.cloud.upsertCustomer.mock.calls[0][0].idempotencyKey,
      customer: mocks.cloud.upsertCustomer.mock.calls[0][0].customer
    });

    expect(await customerLocalRepository.getCustomerById(pending.data.id)).toMatchObject({
      id: pending.data.id, syncStatus: 'synced', serverVersion: 1
    });
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(1);
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0].customer.id).toBe(pending.data.id);
  });

  it('lets the originating operator resume an exhausted online mutation with the same identity', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockRejectedValueOnce(new TypeError('Lost response after commit'));
    const { data } = await customerRepository.saveCustomer({ name: 'Conservar', phone: '5557778888', creditLimit: 0 });
    const [initial] = mocks.cloud.upsertCustomer.mock.calls[0];
    await syncOutboxService.markFailed(initial.idempotencyKey, new Error('Retry budget exhausted'), {
      licenseKey: TEST_LICENSE_KEY, retry: false
    });
    mocks.cloud.upsertCustomer.mockResolvedValueOnce({
      success: true, customer: remoteCustomer(data.id, { name: 'Conservar', server_version: 1 })
    });

    await expect(customerRepository.retryCustomerMutation(data.id)).resolves.toMatchObject({
      success: true, data: { id: data.id, syncStatus: 'synced' }
    });
    expect(mocks.cloud.upsertCustomer.mock.calls[1][0]).toMatchObject({
      idempotencyKey: initial.idempotencyKey, expectedVersion: initial.expectedVersion, customer: initial.customer
    });
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([{ id: initial.idempotencyKey, status: 'synced' }]);
  });

  it('SV-09 reads historical records without sync metadata and cleans version zero only on a controlled save', async () => {
    const historic = {
      id: 'historic-zero', name: 'Histórico', phone: '5554445555', phoneKey: '5554445555',
      address: '', debt: 17, debtCents: 1700, creditLimit: 100, serverVersion: 0
    };
    await db.table(STORES.CUSTOMERS).put(historic);
    expect((await customerLocalRepository.getCustomerById(historic.id)).serverVersion).toBe(0);

    setFreeMode();
    const result = await customerRepository.saveCustomer({
      name: 'Histórico editado', phone: historic.phone, creditLimit: historic.creditLimit
    }, { existingCustomer: historic });

    expect(result.success).toBe(true);
    expect(await customerLocalRepository.getCustomerById(historic.id)).toMatchObject({
      id: historic.id, serverVersion: null, debt: 17, debtCents: 1700, creditLimit: 100
    });
  });

  it('PH-07 keeps historical Cloud customers without a phone readable and applicable', async () => {
    const historical = remoteCustomer('historic-no-phone', {
      name: 'Cliente sin teléfono histórico', phone: '', phone_key: null,
      debt: 30, debt_cents: 3000, credit_limit: 75, server_version: 2
    });

    const applied = await customerLocalRepository.applyCloudCustomer(historical);
    expect(applied).toMatchObject({
      id: 'historic-no-phone', phone: '', serverVersion: 2,
      debt: 30, debtCents: 3000, creditLimit: 75, syncStatus: 'synced'
    });
    expect(await customerRepository.getCustomerById('historic-no-phone')).toMatchObject({
      phone: '', serverVersion: 2, debt: 30, creditLimit: 75
    });
  });

  it('blocks the legacy migration before any RPC and preserves its exact source for future FIN-01', async () => {
    const legacy = { id: 'legacy-import', name: 'Cliente importado', phone: '', address: '', debt: 22, debtCents: 2200, creditLimit: 90, createdAt: '2025-01-01T00:00:00.000Z' };
    await db.table(STORES.CUSTOMERS).put(legacy);
    const result = await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(result).toMatchObject({ success: false, blocked: true, code: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED' });
    const preserved = await db.table(STORES.SYNC_CACHE).get('historical-credit:v1:customer:legacy-import');
    expect(preserved.value).toMatchObject({ version: 1, sourceCustomerId: legacy.id, customerId: legacy.id, amountCents: 2200, originalCustomer: legacy, status: 'PENDING_AUTHORIZATION' });
    expect(preserved.value.sourceId).toEqual(expect.any(String));
    expect(await customerRepository.getCustomerById(legacy.id)).toMatchObject({ debt: 22, debtCents: 2200, syncStatus: 'conflict' });
    await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY });
    expect(mocks.cloud.migrateLocalCustomers).not.toHaveBeenCalled();
    expect(await db.table(STORES.SYNC_CACHE).get('historical-credit:v1:customer:legacy-import')).toEqual(preserved);
  });
  it('blocks inconsistent historical debt before the migration RPC and preserves the local value', async () => {
    const inconsistent = {
      id: 'inconsistent-legacy', name: 'Saldo inconsistente', phone: '5551002000',
      debt: 22, debtCents: 2201, creditLimit: 100
    };
    const readLegacyRows = vi.spyOn(customerLocalRepository, 'getAllActiveCustomers').mockResolvedValue([inconsistent]);
    try {
      expect(() => localCustomerToLegacyMigrationPayload(inconsistent)).toThrow('INCONSISTENT_LEGACY_CUSTOMER_DEBT');
      await db.table(STORES.CUSTOMERS).put({ ...inconsistent });
      // Creation hooks normalize cents. Model an older inconsistent record
      // through a cents-only update, which leaves its original debt untouched.
      await db.table(STORES.CUSTOMERS).update(inconsistent.id, { debtCents: 2201 });
      expect(await customerMigrationService.runInitialMigrationIfNeeded({ licenseKey: TEST_LICENSE_KEY }))
        .toMatchObject({ success: false, blocked: true, code: 'HISTORICAL_DEBT_PRESERVATION_REQUIRED' });
      expect(await customerRepository.getCustomerById(inconsistent.id)).toMatchObject({ debt: 22, debtCents: 2201, syncStatus: 'conflict' });
      expect(mocks.cloud.migrateLocalCustomers).not.toHaveBeenCalled();
      expect(inconsistent).toMatchObject({ debt: 22, debtCents: 2201 });
      expect((await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${inconsistent.id}`)).value)
        .toMatchObject({ status: 'CONFLICT_LOCAL_ACTIVITY', originalCustomer: { debt: 22, debtCents: 2201 } });
    } finally {
      readLegacyRows.mockRestore();
    }
  });

  it('rejects invalid directory limits at the repository boundary before Cloud, local storage, or outbox writes', async () => {
    setCloudMode();
    for (const creditLimit of [-50, null, 'texto', '50texto', '50.001', '50.25', Infinity, NaN, '999999999999999999999999']) {
      const result = await customerRepository.saveCustomer({
        id: `invalid-${String(creditLimit)}`, name: 'Límite inválido', phone: '5557770000', creditLimit
      });
      expect(result).toMatchObject({ success: false, code: 'INVALID_CUSTOMER_CREDIT_LIMIT' });
    }

    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
    expect(await db.table(STORES.CUSTOMERS).count()).toBe(0);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(0);
  });

  it('blocks a stale invalid outbox limit before the synchronization RPC', async () => {
    setCloudMode();
    const result = await customerSyncHandler.pushOperation({
      id: 'invalid-limit-operation',
      idempotencyKey: 'invalid-limit-operation',
      licenseKey: TEST_LICENSE_KEY,
      operation: SYNC_OPERATIONS.UPSERT,
      entityId: 'invalid-outbox-limit',
      metadata: { creditLimitContext: 'directory' },
      payload: {
        expectedVersion: null,
        customer: {
          id: 'invalid-outbox-limit', name: 'Límite antiguo', phone: '5551112222',
          phone_key: '5551112222', credit_limit: -50
        }
      }
    });

    expect(result).toMatchObject({ conflict: { code: 'INVALID_CUSTOMER_CREDIT_LIMIT' } });
    expect(mocks.cloud.upsertCustomer).not.toHaveBeenCalled();
  });

  it('SV-10 rejects invalid remote server versions before applying Cloud data', async () => {
    setCloudMode();
    mocks.cloud.upsertCustomer.mockImplementationOnce(async ({ customer }) => ({
      success: true,
      customer: remoteCustomer(customer.id, { server_version: 0 })
    }));

    const result = await customerRepository.saveCustomer({
      name: 'Cliente inválido', phone: '5556667777', creditLimit: 0
    });
    expect(result).toMatchObject({
      success: true,
      pending: true
    });
    expect(await db.table(STORES.CUSTOMERS).toArray()).toMatchObject([{ syncStatus: 'pending', serverVersion: null }]);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).toArray()).toMatchObject([{ status: 'pending' }]);
  });
});
