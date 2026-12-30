/* @vitest-environment jsdom */

import 'fake-indexeddb/auto';

import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  appState: { licenseDetails: {} },
  actorState: { actorType: 'admin', actorId: 'admin-1', actorKey: 'admin:admin-1', permissions: ['*'], deviceRef: 'device-1' },
  actorHandle: null,
  actorListeners: new Set(),
  repository: {
    negotiateSnapshotProtocol: vi.fn(),
    pullSalesSnapshot: vi.fn()
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => harness.appState }
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    capture: vi.fn(() => harness.actorHandle),
    getState: () => harness.actorState,
    subscribe: vi.fn((listener) => {
      harness.actorListeners.add(listener);
      return () => harness.actorListeners.delete(listener);
    })
  }
}));

vi.mock('../../salesCloud/salesCloudRepository', () => ({
  salesCloudRepository: harness.repository
}));

import {
  PORTABLE_DATA_FORMAT,
  PORTABLE_DATA_VERSION,
  createPortableDataBundle,
  downloadPortableDataPackage
} from '../portableDataTransfer';
import { closeTenantRuntime, openTenantRuntime } from '../../db/tenantRuntimeRouter';
import { STORES } from '../../db/dexie';
import { localTenantAccessController } from '../../tenant/localTenantPolicy';

const CLOUD_LICENSE = {
  license_key: 'F02-CLOUD-QA',
  features: { cloud_pos_sync: true, cloud_sales_sync_base: true }
};

const snapshotPage = ({
  sales = [],
  items = [],
  payments = [],
  reference = 58,
  visibility = 'authorized',
  hasMore = false,
  cursor = null,
  limit = 500
} = {}) => ({
  success: true,
  snapshot_contract: 'keyset_reference_v1',
  snapshot_contract_version: 1,
  snapshot_reference_change_seq: reference,
  safe_change_seq: reference,
  sync_deferred: false,
  scope: { date_from: null, date_to: null, visibility },
  limit,
  has_more: hasMore,
  snapshot_complete: !hasMore,
  next_page_cursor: hasMore ? cursor : null,
  sales,
  items,
  payments
});

const cloudSale = (overrides = {}) => ({
  id: 'cloud-sale-57',
  local_sale_id: 'local-sale-57',
  folio: 'FM-01-000057',
  status: 'closed',
  source_mode: 'cloud_committed',
  server_version: 1,
  sold_at: '2026-11-20T12:00:00.000Z',
  subtotal: '10.00',
  discount_total: '0.00',
  total: '10.00',
  amount_paid: '10.00',
  balance_due: '0.00',
  payment_method: 'cash',
  license_id: 'tenant-secret-uuid',
  device_id: 'device-secret',
  staff_user_id: 'staff-secret',
  actor_key: 'staff:secret',
  actor_name: 'Actor Secret',
  local_payload: { session_token: 'secret-token' },
  metadata: { authorization: 'secret-auth' },
  ...overrides
});

const cloudItem = (overrides = {}) => ({
  id: 'cloud-line-57',
  sale_id: 'cloud-sale-57',
  product_id: 'muse-postfar-med-iv-a',
  product_name: 'MUSE-POSTFAR MED IV A',
  quantity: 1,
  unit_price: '10.00',
  line_total: '10.00',
  discount_amount: '0.00',
  laboratory_id_snapshot: 'lab_mx87wuh2_a9076cda',
  laboratory_name_snapshot: 'Laboratorio MUSE QA F02 Biomep',
  laboratory_snapshot_source: 'canonical_catalog',
  ...overrides
});

describe('portableDataTransfer Cloud sales export', () => {
  let activeDatabaseNames = [];
  let objectUrl;
  let clickSpy;
  let setTimeoutSpy;

  const activateBusiness = async () => {
    const alias = `license-id:portable-cloud-${crypto.randomUUID()}`;
    const identity = { primary: alias, aliases: [alias] };
    localTenantAccessController.grant(identity, 'portable-cloud-test');
    const runtime = await openTenantRuntime(identity);
    activeDatabaseNames.push(runtime.database.name);
    return runtime.database;
  };

  const setCloudAccess = (visibility = 'authorized') => {
    harness.appState = { licenseDetails: CLOUD_LICENSE };
    harness.actorState = visibility === 'actor'
      ? { actorType: 'staff', actorId: 'staff-7', actorKey: 'staff:staff-7', permissions: ['pos'], deviceRef: 'device-7' }
      : { actorType: 'admin', actorId: 'admin-1', actorKey: 'admin:admin-1', permissions: ['*'], deviceRef: 'device-1' };
    harness.actorHandle = {
      ...harness.actorState,
      assertCurrent: vi.fn()
    };
    harness.repository.negotiateSnapshotProtocol.mockResolvedValue({ supported: true, contractVersion: 1 });
  };

  beforeEach(() => {
    setCloudAccess();
    harness.repository.negotiateSnapshotProtocol.mockReset();
    harness.repository.negotiateSnapshotProtocol.mockResolvedValue({ supported: true, contractVersion: 1 });
    harness.repository.pullSalesSnapshot.mockReset();
    harness.actorHandle.assertCurrent.mockReset();
    harness.actorHandle.assertCurrent.mockImplementation(() => undefined);
    objectUrl = null;
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn((blob) => {
        objectUrl = blob;
        return 'blob:portable-test';
      }),
      revokeObjectURL: vi.fn()
    });
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 1);
  });

  afterEach(async () => {
    clickSpy?.mockRestore();
    setTimeoutSpy?.mockRestore();
    vi.unstubAllGlobals();
    closeTenantRuntime();
    localTenantAccessController.reset();
    for (const name of activeDatabaseNames) await Dexie.delete(name);
    activeDatabaseNames = [];
  });

  it('downloads the real JSON export with official Cloud sales when Dexie sales is empty', async () => {
    const database = await activateBusiness();
    expect(await database.table(STORES.SALES).count()).toBe(0);
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale()],
      items: [cloudItem()],
      payments: [{ id: 'payment-57', sale_id: 'cloud-sale-57', method: 'cash', amount: '10.00' }]
    }));

    const result = await downloadPortableDataPackage({
      tableNames: ['menu', 'sales', 'deleted_sales']
    });

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(result.tableCounts).toMatchObject({ sales: 1, deleted_sales: 0 });
    expect(result.coverage.sales).toMatchObject({
      status: 'complete', visibility: 'authorized', pages: 1, cloudSales: 1,
      snapshotReferenceChangeSeq: 58
    });
    const bundle = JSON.parse(await objectUrl.text());
    expect(bundle.format).toBe(PORTABLE_DATA_FORMAT);
    expect(bundle.version).toBe(PORTABLE_DATA_VERSION);
    expect(bundle.data.tables.sales).toHaveLength(1);
    expect(bundle.data.tables.sales[0]).toMatchObject({
      id: 'cloud-sale-57', folio: 'FM-01-000057', total: '10.00',
      discount_total: '0.00', status: 'closed',
      items: [expect.objectContaining({
        id: 'cloud-line-57', unit_price: '10.00', line_total: '10.00',
        laboratory_id_snapshot: 'lab_mx87wuh2_a9076cda',
        laboratory_name_snapshot: 'Laboratorio MUSE QA F02 Biomep',
        laboratory_snapshot_source: 'canonical_catalog',
        laboratoryIdSnapshot: 'lab_mx87wuh2_a9076cda',
        laboratoryNameSnapshot: 'Laboratorio MUSE QA F02 Biomep',
        laboratorySnapshotSource: 'canonical_catalog'
      })],
      payments: [{ id: 'payment-57', sale_id: 'cloud-sale-57', method: 'cash', amount: '10.00' }]
    });
    expect(JSON.stringify(bundle.data.tables.sales[0])).not.toMatch(
      /tenant-secret-uuid|device-secret|staff-secret|staff:secret|Actor Secret|secret-token|secret-auth/
    );
    expect(bundle.data.tables.deleted_sales).toEqual([]);
    expect(harness.repository.pullSalesSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'F02-CLOUD-QA', limit: 500,
      snapshotReferenceChangeSeq: null, pageCursor: null,
      actorHandle: harness.actorHandle, force: true
    }));
  });

  it('preserves null and unknown historical laboratory snapshots from Cloud in both naming formats', async () => {
    await activateBusiness();
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale()],
      items: [cloudItem({
        id: 'cloud-line-unknown-lab',
        laboratory_id_snapshot: null,
        laboratory_name_snapshot: null,
        laboratory_snapshot_source: 'unknown'
      })],
      payments: [{ id: 'payment-57', sale_id: 'cloud-sale-57', method: 'cash', amount: '10.00' }]
    }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales'] });
    const [item] = bundle.data.tables.sales[0].items;

    expect(item).toMatchObject({
      laboratory_id_snapshot: null,
      laboratory_name_snapshot: null,
      laboratory_snapshot_source: 'unknown',
      laboratoryIdSnapshot: null,
      laboratoryNameSnapshot: null,
      laboratorySnapshotSource: 'unknown'
    });
  });

  it('uses Cloud authority for a local duplicate and keeps distinct authorized local sales once', async () => {
    const database = await activateBusiness();
    await database.table(STORES.SALES).bulkPut([
      { id: 'local-sale-57', cloudSaleId: 'cloud-sale-57', total: '999.00', items: [{ id: 'stale-line' }] },
      { id: 'local-pending-sale', cashOriginActorKey: 'admin:admin-1', total: '5.00', items: [{ id: 'local-line' }] }
    ]);
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale()], items: [cloudItem()],
      payments: [{ id: 'payment-57', sale_id: 'cloud-sale-57', method: 'cash', amount: '10.00' }]
    }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales'] });

    expect(bundle.tableCounts.sales).toBe(2);
    const cloudRows = bundle.data.tables.sales.filter((sale) => sale.id === 'cloud-sale-57');
    expect(cloudRows).toHaveLength(1);
    expect(cloudRows[0].total).toBe('10.00');
    expect(cloudRows[0].items).toHaveLength(1);
    expect(cloudRows[0].items[0].id).toBe('cloud-line-57');
    expect(cloudRows[0].payments).toHaveLength(1);
    expect(bundle.data.tables.sales).toContainEqual(expect.objectContaining({ id: 'local-pending-sale' }));
    expect(bundle.coverage.sales).toMatchObject({ localOnlySales: 1, deduplicatedLocalSales: 1 });
  });

  it('completes all keyset pages against the same Cloud snapshot reference', async () => {
    await activateBusiness();
    const firstSales = Array.from({ length: 500 }, (_, index) => ({ id: `cloud-sale-${index}` }));
    harness.repository.pullSalesSnapshot
      .mockResolvedValueOnce(snapshotPage({
        sales: firstSales, reference: 91, hasMore: true, cursor: { after: 'cloud-sale-499' }
      }))
      .mockResolvedValueOnce(snapshotPage({
        sales: [{ id: 'cloud-sale-500' }], reference: 91
      }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales'] });

    expect(harness.repository.pullSalesSnapshot).toHaveBeenCalledTimes(2);
    expect(harness.repository.pullSalesSnapshot.mock.calls[1][0]).toMatchObject({
      snapshotReferenceChangeSeq: 91,
      pageCursor: { after: 'cloud-sale-499' }
    });
    expect(bundle.tableCounts.sales).toBe(501);
    expect(bundle.coverage.sales).toMatchObject({ status: 'complete', pages: 2, cloudSales: 501 });
  });

  it('keeps cancelled Cloud sales separate from deleted local sales and never invents missing snapshots', async () => {
    const database = await activateBusiness();
    await database.table(STORES.DELETED_SALES).put({
      id: 'deleted-local-sale', deletedAt: '2026-11-21T12:00:00.000Z', items: []
    });
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale({ id: 'cancelled-cloud-sale', local_sale_id: 'cancelled-local-sale', status: 'cancelled', cancelled_at: '2026-11-20T12:01:00.000Z' })],
      items: [cloudItem({ id: 'line-without-snapshot', sale_id: 'cancelled-cloud-sale', laboratory_id_snapshot: undefined,
        laboratory_name_snapshot: undefined, laboratory_snapshot_source: undefined })]
    }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales', 'deleted_sales'] });

    expect(bundle.data.tables.sales).toHaveLength(1);
    expect(bundle.data.tables.sales[0]).toMatchObject({ status: 'cancelled' });
    expect(bundle.data.tables.sales[0].items[0].laboratoryIdSnapshot).toBeUndefined();
    expect(bundle.data.tables.sales[0].items[0].laboratoryNameSnapshot).toBeUndefined();
    expect(bundle.data.tables.deleted_sales).toEqual([expect.objectContaining({ id: 'deleted-local-sale' })]);
  });

  it('keeps Cloud cancellation in sales and deduplicates its local cancelled archive', async () => {
    const database = await activateBusiness();
    await database.table(STORES.SALES).put({
      id: 'local-sale-57', cloudSaleId: 'cloud-sale-57', status: 'cancelled', total: '10.00'
    });
    await database.table(STORES.DELETED_SALES).put({
      id: 'local-sale-57', cloudSaleId: 'cloud-sale-57', status: 'cancelled',
      deletedAt: '2026-11-21T12:00:00.000Z', total: '10.00'
    });
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale({ status: 'cancelled', cancelled_at: '2026-11-20T12:01:00.000Z' })],
      items: [cloudItem()], payments: []
    }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales', 'deleted_sales'] });

    expect(bundle.data.tables.sales).toHaveLength(1);
    expect(bundle.data.tables.sales[0]).toMatchObject({ id: 'cloud-sale-57', status: 'cancelled' });
    expect(bundle.data.tables.deleted_sales).toEqual([]);
    expect(bundle.coverage.sales).toMatchObject({
      status: 'complete', deduplicatedDeletedArchives: 1, cloudSales: 1
    });
  });

  it('keeps explicitly deleted Cloud sales in the deleted-sales category', async () => {
    await activateBusiness();
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({
      sales: [cloudSale({ id: 'deleted-cloud-sale', status: 'closed', deleted_at: '2026-11-22T12:00:00.000Z' })],
      items: [cloudItem({ sale_id: 'deleted-cloud-sale' })]
    }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales', 'deleted_sales'] });

    expect(bundle.data.tables.sales).toEqual([]);
    expect(bundle.data.tables.deleted_sales).toMatchObject([{
      id: 'deleted-cloud-sale', status: 'closed', deleted_at: '2026-11-22T12:00:00.000Z',
      items: [expect.objectContaining({ id: 'cloud-line-57' })]
    }]);
    expect(bundle.coverage.sales).toMatchObject({ cloudSales: 0, cloudDeletedSales: 1 });
  });

  it('does not query Cloud sales for a Products-only selection', async () => {
    await activateBusiness();

    const bundle = await createPortableDataBundle({ tableNames: ['menu', 'deleted_menu'] });

    expect(harness.repository.negotiateSnapshotProtocol).not.toHaveBeenCalled();
    expect(harness.repository.pullSalesSnapshot).not.toHaveBeenCalled();
    expect(bundle.data.tables).not.toHaveProperty('sales');
    expect(bundle.coverage.sales.status).toBe('not_selected');
  });

  it('does not download an empty export when Cloud recovery fails or is incomplete', async () => {
    await activateBusiness();
    harness.repository.pullSalesSnapshot.mockRejectedValue(new Error('NETWORK_ERROR'));

    await expect(downloadPortableDataPackage({ tableNames: ['sales'] })).rejects.toMatchObject({
      code: 'DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED',
      coverage: { status: 'error', complete: false }
    });
    expect(clickSpy).not.toHaveBeenCalled();
    expect(objectUrl).toBeNull();

    harness.repository.pullSalesSnapshot.mockResolvedValue({ success: true, sales: [], items: [], payments: [] });
    await expect(createPortableDataBundle({ tableNames: ['sales'] })).rejects.toMatchObject({
      code: 'DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED'
    });
  });

  it('aborts if the actor or tenant changes while Cloud pages are being read', async () => {
    await activateBusiness();
    harness.repository.pullSalesSnapshot.mockImplementationOnce(async () => {
      harness.actorHandle.assertCurrent.mockImplementation(() => {
        throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
      });
      return snapshotPage({ sales: [cloudSale()] });
    });

    await expect(createPortableDataBundle({ tableNames: ['sales'] })).rejects.toMatchObject({
      code: 'DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED'
    });

    harness.actorHandle.assertCurrent.mockImplementation(() => undefined);
    harness.repository.pullSalesSnapshot.mockImplementationOnce(async () => {
      closeTenantRuntime();
      localTenantAccessController.reset();
      await activateBusiness();
      return snapshotPage({ sales: [cloudSale()] });
    });
    await expect(createPortableDataBundle({ tableNames: ['sales'] })).rejects.toMatchObject({
      code: 'DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED'
    });
  });

  it('keeps Local/Free exports local and marks disabled Cloud sales access as partial', async () => {
    const database = await activateBusiness();
    await database.table(STORES.SALES).put({ id: 'local-sale', total: '12.00', items: [] });
    harness.appState = { licenseDetails: { license_key: 'LOCAL-FREE', features: {} } };

    const localBundle = await createPortableDataBundle({ tableNames: ['sales'] });
    expect(localBundle.data.tables.sales).toEqual([expect.objectContaining({ id: 'local-sale' })]);
    expect(localBundle.coverage.sales).toMatchObject({ status: 'complete', source: 'local' });
    expect(harness.repository.pullSalesSnapshot).not.toHaveBeenCalled();

    harness.appState = {
      licenseDetails: { license_key: 'CLOUD-WITHOUT-SALES', features: { cloud_pos_sync: true } }
    };
    const partialBundle = await createPortableDataBundle({ tableNames: ['sales'] });
    expect(partialBundle.coverage.sales).toMatchObject({
      status: 'partial', complete: false, reason: 'cloud_sales_read_not_authorized'
    });
    expect(harness.repository.pullSalesSnapshot).not.toHaveBeenCalled();
  });

  it('excludes local-only sales owned by another actor even when reports read is authorized', async () => {
    const database = await activateBusiness();
    await database.table(STORES.SALES).put({
      id: 'other-actor-sale', cashOriginActorKey: 'staff:other', total: '12.00'
    });
    setCloudAccess('actor');
    harness.actorState.permissions = ['pos', 'reports'];
    harness.actorHandle.permissions = ['pos', 'reports'];
    harness.repository.pullSalesSnapshot.mockResolvedValue(snapshotPage({ visibility: 'authorized' }));

    const bundle = await createPortableDataBundle({ tableNames: ['sales'] });

    expect(bundle.data.tables.sales).toEqual([]);
    expect(bundle.coverage.sales).toMatchObject({
      status: 'partial', visibility: 'authorized', excludedLocalSales: 1
    });
  });
});
