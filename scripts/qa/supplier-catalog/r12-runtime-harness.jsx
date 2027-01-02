import { db } from '../../../src/services/db/dexie.js';
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController.js';
import { getActiveTenantRuntime } from '../../../src/services/db/tenantRuntimeRouter.js';
import {
  assertLocalTenantAccess,
  initializeLocalTenantGuard
} from '../../../src/services/tenant/localTenantGuard.js';
import {
  archiveSupplierList,
  getSupplierImportJobs,
  querySupplierOffersByBarcode as byCode,
  searchSupplierOffersByName as byName
} from '../../../src/services/suppliers/supplierCatalogRepository.js';
import {
  captureSupplierCatalogHandle,
  readSupplierCatalogAccess
} from '../../../src/services/suppliers/supplierCatalogPolicy.js';
import { useAppStore } from '../../../src/store/useAppStore.js';

// The read-only experiment is restricted to the QA entry and synthetic fixtures.
const readPilot = import.meta.env.VITE_QA_SUPPLIER_READER === '1' && location.pathname.endsWith('r12-runtime-harness.html')
  ? await import('./r18-reader.js') : null;
const querySupplierOffersByBarcode = readPilot?.byCode ?? byCode;
const searchSupplierOffersByName = readPilot?.byName ?? byName;

const licenseKey = 'SUPPLIER-CATALOG-R12-CHROMIUM-SYNTHETIC';
const actorId = 'supplier-r12-admin';
const deviceRef = 'supplier-r12-device';
const timeZone = 'America/Mexico_City';

const setLicenseState = (planCode = 'pro_monthly', role = 'admin') => {
  useAppStore.setState({
    currentAdminUser: role === 'admin' ? { id: actorId } : useAppStore.getState().currentAdminUser,
    currentStaffUser: role === 'staff' ? { id: 'supplier-r12-staff' } : null
  });
  useAppStore.setState({
    appStatus: 'ready',
    licenseStatus: 'active',
    gracePeriodEnds: null,
    currentDeviceRole: role,
    currentAdminUser: role === 'admin' ? { id: actorId } : null,
    currentStaffUser: role === 'staff' ? { id: 'supplier-r12-staff' } : null,
    licenseDetails: {
      valid: true,
      license_key: licenseKey,
      license_id: 'supplier-catalog-r12-synthetic-license',
      plan_code: planCode,
      status: 'active',
      expires_at: '2035-12-31T23:59:59.000Z'
    },
    companyProfile: { ...(useAppStore.getState().companyProfile || {}), timezone: timeZone }
  });
};

const grant = (role = 'admin') => {
  actorRuntimeController.lock('supplier_r12_qa_actor_switch');
  actorRuntimeController.beginAuthentication({ actorType: role, deviceRef });
  actorRuntimeController.grant({
    actorType: role,
    actorId: role === 'admin' ? actorId : 'supplier-r12-staff',
    sessionId: `supplier-r12-${role}-session`,
    deviceRef,
    permissions: role === 'staff' ? ['pos.read', 'products.read', 'inventory.read'] : [],
    authorizationExpiresAt: role === 'admin' ? '2035-12-31T23:59:59.000Z' : null
  });
  setLicenseState('pro_monthly', role);
};

await initializeLocalTenantGuard('supplier-r12-browser-acceptance');
await assertLocalTenantAccess({ license_key: licenseKey }, { reason: 'supplier_r12_synthetic_authorized_admin' });
grant('admin');

// On app routes only provision the actor. The production router owns the DOM and lazy import.
if (location.pathname.endsWith('r12-runtime-harness.html')) {
  const root = createRoot(document.getElementById('supplier-qa-root'));
  const moduleLoadStartedAt = window.__supplierR12ModuleLoadStartedAt ?? performance.now();
  const preexistingLinks = new Set(Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
    .map((link) => link.href));
  const { default: SupplierCatalogPage } = await import('../../../src/pages/SupplierCatalogPage.jsx');
  const moduleLoadCompletedAt = performance.now();
  const moduleAssetUrls = Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
    .map((link) => link.href).filter((href) => !preexistingLinks.has(href));
  const render = () => root.render(<SupplierCatalogPage moduleLoadStartedAt={moduleLoadStartedAt}
    moduleLoadCompletedAt={moduleLoadCompletedAt} moduleAssetUrls={moduleAssetUrls} />);
  render();
}

window.__supplierR12QA = Object.freeze({
  ready: true,
  access: () => readSupplierCatalogAccess(),
  storeState: () => {
    const state = useAppStore.getState();
    return { currentDeviceRole: state.currentDeviceRole, currentAdminUser: state.currentAdminUser,
      licenseStatus: state.licenseStatus, planCode: state.licenseDetails?.plan_code };
  },
  authority: () => ({
    status: actorRuntimeController.getState().status,
    actorType: actorRuntimeController.getState().actorType,
    actorKey: actorRuntimeController.getState().actorKey,
    generation: actorRuntimeController.getState().generation,
    tenant: getActiveTenantRuntime()
  }),
  setFree: () => setLicenseState('free_trial', 'admin'),
  grantStaff: () => grant('staff'),
  grantAdmin: () => grant('admin'),
  seedR121InvalidationFixture: async () => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    const handle = captureSupplierCatalogHandle();
    const suppliers = db.table('suppliers');
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    const supplierId = 'supplier-r121-concurrency';
    const listId = 'list-r121-concurrency';
    await db.transaction('rw', suppliers, lists, offers, async () => {
      handle.assertCurrent();
      await offers.where('listId').equals(listId).delete();
      await lists.delete(listId);
      await suppliers.put({ id: supplierId, name: 'Proveedor R1.12.1 sintético',
        nameKey: 'proveedor r1 12 1 sintetico', status: 'active', createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString() });
      await lists.put({ id: listId, supplierId, version: 1, filename: 'r121-sintetica.csv', format: 'csv',
        status: 'published', importedAt: new Date().toISOString(), publishedAt: new Date().toISOString(),
        validFrom: '2024-01-01', validTo: '2035-12-31', validityConfirmed: true,
        businessTimeZone: timeZone, currency: 'MXN', availabilityBasis: 'structural', offerCount: 1,
        counts: { total: 1, valid: 1, incomplete: 0, invalid: 0, duplicates: 0, conflicts: 0 } });
      await offers.put({ id: `${listId}:2`, listId, importJobId: 'r121-synthetic', rowNumber: 2, sourceRow: 2,
        barcode: '0000000000011', barcodeState: 'valid', description: 'Control visible R1.12.1',
        normalizedName: 'control visible r1 12 1', presentation: null,
        listPrice: { state: 'valid', amount: '12.00' }, finalPrice: { state: 'valid', amount: '11.00' },
        currency: 'MXN', promotion: 'N/A', promotionPeriod: null, promotionValidityState: 'not_applicable',
        quality: 'valid', conflictState: 'none', issues: [], usable: true });
      handle.assertCurrent();
    });
    return { supplierId, listId };
  },
  archiveR121List: async (listId) => archiveSupplierList(captureSupplierCatalogHandle(), listId),
  // Only present in the synthetic QA entry. Fixtures never run on application routes.
  seedHidden: async (from, size) => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    const handle = captureSupplierCatalogHandle();
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    if (!from) await lists.bulkAdd(['published', 'staging', 'archived'].map(status => ({ id: status, status })));
    for (let offset = from; offset < size; offset += 200) {
      handle.assertCurrent();
      await offers.bulkAdd(Array.from({ length: Math.min(200, size - offset) }, (_, n) => {
        const i = n + offset;
        const listId = i % 2 ? 'staging' : 'archived';
        return { id: listId + ':' + i, rowNumber: i + 1, listId, barcode: '0007', normalizedName: 'control ' + i };
      }));
    }
    handle.assertCurrent();
  },
  seedSearch: async () => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    const handle = captureSupplierCatalogHandle();
    const suppliers = db.table('suppliers');
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    await db.transaction('rw', suppliers, lists, offers, async () => {
      handle.assertCurrent();
      for (const [i, status] of ['archived', 'published', 'staging', 'published', 'published'].entries()) {
        const id = 'fixture-' + i;
        const supplierId = 'provider-' + i;
        await suppliers.put({ id: supplierId, name: supplierId, status: 'active', nameKey: supplierId });
        await lists.put({ id, status, supplierId, availabilityBasis: 'structural', currency: 'MXN' });
        await offers.bulkPut(Array.from({ length: 20 }, (_, n) => ({
          id: id + ':' + n, listId: id, rowNumber: n + 2, barcode: '000890' + n,
          description: 'Café prueba ' + n + ' fin', normalizedName: 'cafe prueba ' + n + ' fin',
          currency: 'MXN', finalPrice: { state: 'valid', amount: String(10 + i) + '.84' }
        })));
      }
      handle.assertCurrent();
    });
  },
  cancellationState: async () => {
    const handle = captureSupplierCatalogHandle();
    const jobs = await getSupplierImportJobs(handle);
    const states = [];
    for (const job of jobs) {
      const list = await db.table('supplier_price_lists').get(job.listId);
      const rows = await db.table('supplier_price_offers').where('listId').equals(job.listId).count();
      states.push({ job: job.status, list: list?.status || null, rows, id: job.listId });
    }
    handle.assertCurrent();
    return states;
  },
  // Verify one independent snapshot per request. A continuation can cross
  // activation, so restart it if the first provider changed generations.
  generationQuery: async (n, kind) => {
    const handle = captureSupplierCatalogHandle();
    const pageSize = typeof kind === 'number' ? kind : 0;
    const name = 'Café semanal';
    const code = String(n).padStart(13, '0');
    const term = pageSize ? name : kind === 'code' ? code : name + ' ' + code.slice(-4);
    const lookup = kind === 'code' ? querySupplierOffersByBarcode : searchSupplierOffersByName;
    const check = (rows, offset) => {
      const versions = new Set();
      if (rows.length !== (pageSize || 3)) throw Error('INCOMPLETE_PAGE');
      for (const [i, { offer, list }] of rows.entries()) {
        const rank = offset + i;
        const expected = pageSize ? Math.floor(rank / 3) + 1 : n;
        const version = Number(list.filename[0]);
        if (list.status !== 'published' || offer.barcode !== String(expected).padStart(13, '0')
          || ![1, 2, 3, 4].includes(version) || offer.finalPrice.amount !== (10 + version) + '.84') {
          throw Error('MIXED_OFFER');
        }
        if (version === 1 || version === 4) versions.add(version);
      }
      if (versions.size !== 1) throw Error('MIXED_GENERATIONS');
      return [...versions][0];
    };
    const start = performance.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = await lookup(handle, term, { pageSize: pageSize || 10 });
      const split = performance.now();
      const version = check(first.rows, 0);
      const second = pageSize && await lookup(handle, term, { pageSize, after: first.nextCursor });
      const end = performance.now();
      if (second) {
        const other = new Set(second.rows.map(r => Number(r.list.filename[0])));
        if (!other.has(version)) continue;
        check(second.rows, pageSize);
      }
      const joined = first.rows.concat(second ? second.rows : []);
      for (let i = 0; i + 2 < joined.length; i += 3) {
        const group = joined.slice(i, i + 3);
        if (new Set(group.map(r => r.list.supplierId)).size !== 3
          || group[0].offer.id >= group[1].offer.id || group[1].offer.id >= group[2].offer.id) {
          throw Error('INVALID_GROUP');
        }
      }
      handle.assertCurrent();
      return { kind, version, start, end, ms: end-start, first: split-start, next: end-split, attempt };
    }
    throw Error('UNSTABLE_GENERATION');
  },
  weeklyQuery: async (n, pageSize = 0) => {
    const handle = captureSupplierCatalogHandle();
    const code = String(n).padStart(13, '0');
    const name = 'Café semanal ' + String(n).padStart(4, '0');
    const result = {};
    for (const [key, lookup, term] of [
      ['barcode', querySupplierOffersByBarcode, code],
      ['name', searchSupplierOffersByName, pageSize ? 'Café semanal' : name]
    ]) {
      if (pageSize && key === 'barcode') continue;
      const start = performance.now();
      const first = await lookup(handle, term, { pageSize: pageSize || 10 });
      const split = performance.now();
      const second = pageSize && await lookup(handle, term, { pageSize, after: first.nextCursor });
      const end = performance.now();
      result[key + 'Ms'] = end - start;
      if (pageSize) {
        result.firstMs = split - start;
        result.nextMs = end - split;
      }
      const rows = first.rows.concat(second ? second.rows : []);
      if (rows.length !== (pageSize ? pageSize * 2 : 3)
        || new Set(rows.map(row => row.list.supplierId)).size !== 3
        || new Set(rows.map(row => row.offer.id)).size !== rows.length
        || rows.some(({ offer, list }, i) => {
          const expected = pageSize ? Math.floor(i / 3) + 1 : n;
          return list.status !== 'published' || offer.barcode !== String(expected).padStart(13, '0')
            || offer.finalPrice.amount !== ['11.84','12.84','13.84'][Number(list.filename[0]) - 1]
            || (i > 0 && i % 3 && rows[i - 1].offer.id >= offer.id);
        })) throw Error('WEEKLY_RESULT_INVALID_' + key);
    }
    handle.assertCurrent();
    return result;
  },
  multiQuery: async (n, kind) => {
    const handle = captureSupplierCatalogHandle();
    const result = {};
    for (const [key, lookup, term] of [
      ['barcode', querySupplierOffersByBarcode, '000890' + n],
      ['name', searchSupplierOffersByName, 'CAFÉ prueba ' + n + ' fin']
    ]) {
      const start = performance.now();
      const options = { pageSize: kind === 'paged' ? 2 : 10 };
      const first = await lookup(handle, kind === 'miss' ? term + '999' : term, options);
      const split = performance.now();
      const second = first.hasNextPage && await lookup(handle, term, { ...options, after: first.nextCursor });
      const end = performance.now();
      result[key + 'Ms'] = end - start;
      if (second) {
        result[key + 'FirstMs'] = split - start;
        result[key + 'NextMs'] = end - split;
      }
      const rows = first.rows.concat(second ? second.rows : []);
      const expected = kind === 'miss' ? [] : [1, 3, 4];
      if (first.hasNextPage !== (kind === 'paged') || second?.hasNextPage
        || rows.length !== expected.length || rows.some(({ offer, list }, i) =>
          list.supplierId !== 'provider-' + expected[i] || list.status !== 'published'
          || offer.barcode !== '000890' + n || offer.finalPrice.amount !== (10 + expected[i]) + '.84')) {
        throw Error('SUPPLIER_SEARCH_MISMATCH_' + key + '_' + kind);
      }
    }
    handle.assertCurrent();
    return result;
  },
  query: async (barcode, name) => {
    const handle = captureSupplierCatalogHandle();
    const barcodeStarted = performance.now();
    const exact = await querySupplierOffersByBarcode(handle, barcode, { pageSize: 1 });
    const barcodeMs = performance.now() - barcodeStarted;
    const nameStarted = performance.now();
    const named = await searchSupplierOffersByName(handle, name, { pageSize: 1 });
    const nameMs = performance.now() - nameStarted;
    handle.assertCurrent();
    return { barcodeMs, nameMs, exactCount: exact.rows.length, nameCount: named.rows.length };
  },
  debugJobs: async () => {
    const handle = captureSupplierCatalogHandle();
    const jobs = await getSupplierImportJobs(handle);
    handle.assertCurrent();
    return { now: Date.now(), authority: actorRuntimeController.getState(), jobs: jobs.map((job) => ({
      id: job.id, status: job.status, leaseOwner: job.leaseOwner, leaseExpiresAt: job.leaseExpiresAt,
      actorGeneration: job.actorGeneration, actorKey: job.actorKey, actorSessionId: job.actorSessionId,
      actorDeviceRef: job.actorDeviceRef, tenantOpaqueId: job.tenantOpaqueId, cancelRequested: job.cancelRequested
    })) };
  }
});
