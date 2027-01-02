import Dexie from 'dexie';
import { db } from '../../../src/services/db/dexie.js';
import { Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController.js';
import { getActiveTenantDatabase, getActiveTenantRuntime } from '../../../src/services/db/tenantRuntimeRouter.js';
import {
  assertLocalTenantAccess,
  initializeLocalTenantGuard
} from '../../../src/services/tenant/localTenantGuard.js';
import {
  archiveSupplierList,
  cancelSupplierImport,
  correctStagedSupplierBarcode,
  createSupplier,
  finishSupplierImportStaging,
  getSupplierImportJobs,
  publishSupplierList,
  querySupplierOffersByBarcode as byCode,
  searchSupplierOffersByName as byName,
  stageSupplierImportBatch,
  startSupplierImport
} from '../../../src/services/suppliers/supplierCatalogRepository.js';
import {
  captureSupplierCatalogHandle,
  readSupplierCatalogAccess
} from '../../../src/services/suppliers/supplierCatalogPolicy.js';
import { useAppStore } from '../../../src/store/useAppStore.js';
import { addBusinessCalendarDays, getBusinessDateKey } from '../../../src/utils/businessTime.js';
import { assessSupplierOffer, compareSupplierBarcodeOffers } from '../../../src/services/suppliers/supplierOfferComparison.js';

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

const stageR2Candidate = async ({ handle, supplierId, label, prices = ['10.00', '20.00'], unknownBarcode = false }) => {
  const today = getBusinessDateKey(new Date(), timeZone);
  const validTo = getBusinessDateKey(addBusinessCalendarDays(today, 14, timeZone), timeZone);
  const started = await startSupplierImport(handle, { supplierId,
    analysis: { format: 'csv', fileName: `${label}.csv`, fileBytes: 256, rowCount: 3,
      fileHash: `${label}-${crypto.randomUUID()}` },
    mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 }, headerRow: 1,
    sheetName: 'CSV', currency: 'MXN', validFrom: today, validTo, validityConfirmed: true });
  const rows = prices.map((amount, index) => ({ rowNumber: index + 2, sourceRow: index + 2,
    barcode: unknownBarcode && index === 0 ? '' : `0000000000${index + 1}`,
    barcodeState: unknownBarcode && index === 0 ? 'unknown' : 'valid',
    description: `R2 ${label} producto ${index + 1}`, normalizedName: `r2 ${label} producto ${index + 1}`,
    presentation: 'caja con 20 tabletas', listPrice: { state: 'valid', amount, raw: amount },
    finalPrice: { state: 'zero', amount: '0', raw: '0' }, currency: 'MXN', promotion: '',
    promotionValidityState: 'not_applicable', quality: unknownBarcode && index === 0 ? 'incomplete' : 'valid',
    issues: unknownBarcode && index === 0 ? ['barcode_not_plain_digits'] : [] }));
  await stageSupplierImportBatch(handle, { jobId: started.job.id, leaseOwner: started.leaseOwner,
    offset: 0, nextOffset: 3, totalRows: 3, rows,
    summary: { total: 2, valid: unknownBarcode ? 1 : 2, incomplete: unknownBarcode ? 1 : 0,
      invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 }, conflictBarcodes: [] });
  return { started };
};

const makeR2Candidate = async ({ handle, supplierId, label, prices = ['10.00', '20.00'] }) => {
  const staged = await stageR2Candidate({ handle, supplierId, label, prices });
  return { ...staged, ready: await finishSupplierImportStaging(handle, {
    jobId: staged.started.job.id, leaseOwner: staged.started.leaseOwner
  }) };
};

const installR2OfferCommitBarrier = () => {
  let reached;
  let release;
  const barrierReached = new Promise((resolve) => { reached = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const targetDb = getActiveTenantDatabase();
  const original = targetDb.transaction;
  const bound = original.bind(targetDb);
  let intercepted = false;
  let followingTransactionsEntered = 0;
  targetDb.transaction = (mode, scopes, ...rest) => {
    const stores = scopes.map((scope) => typeof scope === 'string' ? scope : scope.name);
    if (intercepted && mode === 'rw' && stores.includes('supplier_price_offers') && typeof rest[0] === 'function') {
      const [scope, ...tail] = rest;
      return bound(mode, scopes, async function (...args) {
        const value = await scope.apply(this, args);
        followingTransactionsEntered += 1;
        return value;
      }, ...tail);
    }
    if (intercepted || mode !== 'rw' || !stores.includes('supplier_price_offers') || typeof rest[0] !== 'function') {
      return bound(mode, scopes, ...rest);
    }
    intercepted = true;
    const [scope, ...tail] = rest;
    return bound(mode, scopes, async function (...args) {
      const value = await scope.apply(this, args);
      const transaction = this?.idbtrans || Dexie.currentTransaction?.idbtrans;
      if (!transaction) throw new Error('R2_NATIVE_TRANSACTION_NOT_AVAILABLE');
      let keepingAlive = true;
      const keepAlive = () => {
        if (!keepingAlive) return;
        try {
          const request = transaction.objectStore('supplier_price_offers').count();
          request.onsuccess = keepAlive;
          request.onerror = keepAlive;
        } catch { /* transaction completion is observed by the caller */ }
      };
      keepAlive();
      reached({ mode, stores, insideTransaction: true });
      await hold;
      keepingAlive = false;
      return value;
    }, ...tail);
  };
  return { barrierReached, release, followingTransactionsEntered: () => followingTransactionsEntered,
    restore: () => { targetDb.transaction = original; } };
};

const runR2AtomicOfferCommitRace = async ({ phase, mutation }) => {
  if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
  const handle = captureSupplierCatalogHandle();
  const token = `${phase}-${mutation}-${crypto.randomUUID()}`;
  const supplier = await createSupplier(handle, `R2 concurrencia ${token}`);
  let candidate;
  let previous = null;
  if (phase === 'publish' || phase === 'ready') {
    previous = await makeR2Candidate({ handle, supplierId: supplier.id, label: `r2-prev-${token}`, prices: ['11.00', '21.00'] });
    await publishSupplierList(handle, { listId: previous.ready.list.id, jobId: previous.started.job.id,
      leaseOwner: previous.started.leaseOwner, confirmation: true,
      confirmationEvidenceDigest: previous.ready.review.evidenceDigest });
  }
  if (phase === 'publish') {
    candidate = await makeR2Candidate({ handle, supplierId: supplier.id, label: `r2-next-${token}`, prices: ['9.00', '19.00'] });
  } else {
    candidate = await stageR2Candidate({ handle, supplierId: supplier.id, label: `r2-ready-${token}` });
  }
  const barrier = installR2OfferCommitBarrier();
  const operation = phase === 'publish'
    ? publishSupplierList(handle, { listId: candidate.ready.list.id, jobId: candidate.started.job.id,
      leaseOwner: candidate.started.leaseOwner, replaceListId: previous.ready.list.id,
      confirmation: true, confirmationEvidenceDigest: candidate.ready.review.evidenceDigest })
    : finishSupplierImportStaging(handle, { jobId: candidate.started.job.id, leaseOwner: candidate.started.leaseOwner });
  let other;
  try {
    const boundary = await Promise.race([barrier.barrierReached, operation.then(() => {
      throw new Error('R2_OFFER_COMMIT_BARRIER_NOT_REACHED');
    })]);
    other = new Dexie(db.name);
    await other.open();
    const offers = other.table('supplier_price_offers');
    const lists = other.table('supplier_price_lists');
    const jobs = other.table('supplier_import_jobs');
    let beforeMutationOffer = null;
    let mutationApplied = false;
    const writing = other.transaction('rw', [lists, jobs, offers], async () => {
      const liveJob = await jobs.get(candidate.started.job.id);
      const liveList = await lists.get(candidate.ready?.list.id || candidate.started.list.id);
      beforeMutationOffer = await offers.get(`${candidate.ready?.list.id || candidate.started.list.id}:2`);
      const row = beforeMutationOffer;
      const mutationIsStillAllowed = phase === 'ready'
        ? liveJob?.status === 'staging' && liveList?.status === 'staging'
        : liveJob?.status === 'ready' && liveList?.status === 'staging';
      if (!mutationIsStillAllowed) return;
      mutationApplied = true;
      if (mutation === 'price') {
        await offers.update(row.id, { listPrice: { ...row.listPrice, amount: '0.01', raw: '0.01' } });
      } else {
        await offers.delete(row.id);
        await offers.add({ ...row, id: `${row.id}:replacement`,
          listPrice: { ...row.listPrice, amount: '0.01', raw: '0.01' } });
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const writerWasBlockedBeforeCommit = beforeMutationOffer === null;
    barrier.release();
    const committed = await operation;
    await writing;
    const beforeMutation = {
      job: await jobs.get(candidate.started.job.id),
      list: await lists.get(candidate.ready?.list.id || candidate.started.list.id),
      previous: previous ? await lists.get(previous.ready.list.id) : null,
      offer: beforeMutationOffer
    };
    let publishAfterReady = null;
    if (phase === 'ready' && mutationApplied) {
      try {
        await publishSupplierList(handle, { listId: candidate.started.list.id, jobId: candidate.started.job.id,
          leaseOwner: candidate.started.leaseOwner, replaceListId: previous.ready.list.id,
          confirmation: true, confirmationEvidenceDigest: committed.review.evidenceDigest });
        publishAfterReady = { status: 'published', error: null };
      } catch (error) {
        publishAfterReady = { status: 'rejected', error: error?.code || error?.message || 'unknown' };
      }
    }
    const final = {
      job: await jobs.get(candidate.started.job.id),
      list: await lists.get(candidate.ready?.list.id || candidate.started.list.id),
      previous: previous ? await lists.get(previous.ready.list.id) : null,
      count: await offers.where('listId').equals(candidate.ready?.list.id || candidate.started.list.id).count(),
      priceAmount: (await offers.where('[listId+rowNumber]').equals([
        candidate.ready?.list.id || candidate.started.list.id, 2
      ]).first())?.listPrice?.amount || null
    };
    if (phase === 'ready') await cancelSupplierImport(handle, {
      jobId: candidate.started.job.id, leaseOwner: candidate.started.leaseOwner
    });
    return {
      phase, mutation, boundary, writerWasBlockedBeforeCommit,
      beforeMutation: {
        jobStatus: beforeMutation.job.status, listStatus: beforeMutation.list.status,
        previousStatus: beforeMutation.previous?.status || null, priceAmount: beforeMutation.offer.listPrice.amount
      },
      mutationApplied, publishAfterReady,
      committed: { id: committed.list?.id || committed.id, status: committed.list?.status || committed.status,
        jobStatus: committed.job?.status || null },
      final: { jobStatus: final.job.status, listStatus: final.list.status,
        previousStatus: final.previous?.status || null, count: final.count, priceAmount: final.priceAmount }
    };
  } finally {
    barrier.release();
    barrier.restore();
    other?.close();
  }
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
  const profileRender = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
    window.__supplierR1ProfilerSamples ||= [];
    window.__supplierR1ProfilerSamples.push({ id, phase, actualDuration, baseDuration, startTime, commitTime });
    if (window.__supplierR1Interaction?.active
      && document.querySelector('.supplier-comparison, .supplier-name-results')) {
      window.__supplierR1Interaction.resultCommitAt = commitTime;
      window.__supplierR1Interaction.reactActualDurationMs = actualDuration;
    }
  };
  const render = () => root.render(<Profiler id="supplier-catalog" onRender={profileRender}>
    <SupplierCatalogPage moduleLoadStartedAt={moduleLoadStartedAt}
      moduleLoadCompletedAt={moduleLoadCompletedAt} moduleAssetUrls={moduleAssetUrls} />
  </Profiler>);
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
  runR2AtomicOfferCommitRace: ({ phase, mutation }) => runR2AtomicOfferCommitRace({ phase, mutation }),
  runR2ConcurrentCorrection: async () => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    const handle = captureSupplierCatalogHandle();
    const supplier = await createSupplier(handle, `R2 corrección concurrente ${crypto.randomUUID()}`);
    const staged = await stageR2Candidate({ handle, supplierId: supplier.id, label: `r2-correction-${crypto.randomUUID()}`,
      unknownBarcode: true });
    const barrier = installR2OfferCommitBarrier();
    const finishing = finishSupplierImportStaging(handle, { jobId: staged.started.job.id,
      leaseOwner: staged.started.leaseOwner });
    try {
      const boundary = await barrier.barrierReached;
      const correction = correctStagedSupplierBarcode(handle, { listId: staged.started.list.id,
        offerId: `${staged.started.list.id}:2`, barcode: '000000000099', evidence: 'verificado en empaque original',
        leaseOwner: staged.started.leaseOwner });
      await new Promise((resolve) => setTimeout(resolve, 40));
      const correctionBlockedBeforeCommit = barrier.followingTransactionsEntered() === 0;
      barrier.release();
      const firstReady = await finishing;
      const corrected = await correction;
      const statusAfterCorrection = (await db.table('supplier_import_jobs').get(staged.started.job.id))?.status;
      const finalized = await finishSupplierImportStaging(handle, { jobId: staged.started.job.id,
        leaseOwner: staged.started.leaseOwner });
      return { boundary, correctionBlockedBeforeCommit,
        firstReadyStatus: firstReady.job.status, correction: { barcode: corrected.barcode, barcodeState: corrected.barcodeState },
        statusAfterCorrection,
        finalStatus: finalized.job.status, evidenceDigestChanged: finalized.job.preparedEvidenceDigest !== firstReady.job.preparedEvidenceDigest };
    } finally {
      barrier.release();
      barrier.restore();
    }
  },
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
  seedPr2ComparisonFixture: async () => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    const handle = captureSupplierCatalogHandle();
    const suppliers = db.table('suppliers');
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    const fixtures = [
      { id: 'pr2-supplier-farmalive', name: 'Farmalive', listId: 'pr2-list-farmalive', amount: '17.84', days: -1 },
      { id: 'pr2-supplier-centro', name: 'Distribuidor Centro', listId: 'pr2-list-centro', amount: '19.00', days: 5 },
      { id: 'pr2-supplier-norte', name: 'Mayoreo Norte', listId: 'pr2-list-norte', amount: '20.00', days: 14 }
    ];
    const today = getBusinessDateKey(new Date(), timeZone);
    const dayKey = (offset) => getBusinessDateKey(addBusinessCalendarDays(today, offset, timeZone), timeZone);
    const validFrom = dayKey(-30);
    await db.transaction('rw', suppliers, lists, offers, async () => {
      handle.assertCurrent();
      for (const fixture of fixtures) {
        await offers.where('listId').equals(fixture.listId).delete();
        await lists.delete(fixture.listId);
        await suppliers.put({ id: fixture.id, name: fixture.name, nameKey: fixture.name.toLowerCase(), status: 'active',
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        await lists.put({ id: fixture.listId, supplierId: fixture.id, version: 1, filename: `${fixture.name}.xlsx`,
          format: 'xlsx', status: 'published', importedAt: new Date().toISOString(), publishedAt: new Date().toISOString(),
          validFrom, validTo: dayKey(fixture.days), validityConfirmed: true,
          businessTimeZone: timeZone, currency: 'MXN', availabilityBasis: 'structural', offerCount: 1,
          counts: { total: 1, valid: 1, incomplete: 0, invalid: 0, duplicates: 0, conflicts: 0 } });
        await offers.put({ id: `${fixture.listId}:2`, listId: fixture.listId, importJobId: 'pr2-visual-fixture',
          rowNumber: 2, sourceRow: 2, barcode: '0001234567890', barcodeState: 'valid',
          description: 'Paracetamol 500 mg', normalizedName: 'paracetamol 500 mg',
          presentation: 'Caja con 20 tabletas', listPrice: { state: 'valid', amount: fixture.amount },
          finalPrice: { state: 'valid', amount: fixture.amount }, currency: 'MXN', promotion: '',
          promotionPeriod: '', promotionValidityState: 'not_applicable', quality: 'valid', conflictState: 'none',
          issues: [], usable: true });
      }
      handle.assertCurrent();
    });
    return { barcode: '0001234567890', today, offers: fixtures.map(({ name, amount, days }) => ({ name, amount, validTo: dayKey(days) })) };
  },
  seedPr2PerformanceFixture: async (rowCount) => {
    if (!location.pathname.endsWith('r12-runtime-harness.html')) throw Error('QA_ROUTE_REQUIRED');
    if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > 20_000) throw Error('PR2_FIXTURE_SIZE_INVALID');
    const handle = captureSupplierCatalogHandle();
    const suppliers = db.table('suppliers');
    const lists = db.table('supplier_price_lists');
    const offers = db.table('supplier_price_offers');
    const fixtureSuppliers = [
      { id: 'pr2-perf-farmalive', name: 'Farmalive', listId: 'pr2-perf-list-farmalive', amount: '17.84', days: -1 },
      { id: 'pr2-perf-centro', name: 'Distribuidor Centro', listId: 'pr2-perf-list-centro', amount: '19.00', days: 20 },
      { id: 'pr2-perf-norte', name: 'Mayoreo Norte', listId: 'pr2-perf-list-norte', amount: '20.00', days: 30 }
    ];
    const today = getBusinessDateKey(new Date(), timeZone);
    const dayKey = (offset) => getBusinessDateKey(addBusinessCalendarDays(today, offset, timeZone), timeZone);
    const validFrom = dayKey(-30);
    await db.transaction('rw', suppliers, lists, offers, async () => {
      handle.assertCurrent();
      for (const fixture of fixtureSuppliers) {
        await offers.where('listId').equals(fixture.listId).delete();
        await lists.delete(fixture.listId);
        await suppliers.put({ id: fixture.id, name: fixture.name, nameKey: fixture.name.toLowerCase(), status: 'active',
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        await lists.put({ id: fixture.listId, supplierId: fixture.id, version: 1, filename: `${fixture.name}.csv`,
          format: 'csv', status: 'published', importedAt: new Date().toISOString(), publishedAt: new Date().toISOString(),
          validFrom, validTo: dayKey(fixture.days), validityConfirmed: true,
          businessTimeZone: timeZone, currency: 'MXN', availabilityBasis: 'structural', offerCount: rowCount,
          counts: { total: rowCount, valid: rowCount, incomplete: 0, invalid: 0, duplicates: 0, conflicts: 0 } });
        for (let offset = 0; offset < rowCount; offset += 500) {
          const batch = Array.from({ length: Math.min(500, rowCount - offset) }, (_, batchIndex) => {
            const index = offset + batchIndex;
            const barcode = index === 0 ? '0000000000001' : String(index + 1).padStart(13, '0');
            const description = index === 0 ? 'Paracetamol 500 mg' : `Producto semanal ${String(index + 1).padStart(5, '0')}`;
            const amount = index === 0 ? fixture.amount : String(35 + fixtureSuppliers.indexOf(fixture)) + '.00';
            return { id: `${fixture.listId}:${index + 2}`, listId: fixture.listId, importJobId: 'pr2-performance-fixture',
              rowNumber: index + 2, sourceRow: index + 2, barcode, barcodeState: 'valid', description,
              normalizedName: description.toLowerCase(), presentation: 'Caja con 20 tabletas',
              listPrice: { state: 'valid', amount }, finalPrice: { state: 'valid', amount }, currency: 'MXN',
              promotion: '', promotionPeriod: '', promotionValidityState: 'not_applicable', quality: 'valid',
              conflictState: 'none', issues: [], usable: true };
          });
          await offers.bulkPut(batch);
        }
      }
      handle.assertCurrent();
    });
    return { rowCount, totalOffers: rowCount * fixtureSuppliers.length, barcode: '0000000000001', today,
      timeZone, suppliers: fixtureSuppliers.map(({ id, name, listId, amount }) => ({ id, name, listId, amount })) };
  },
  benchmarkPr2Queries: async () => {
    const handle = captureSupplierCatalogHandle();
    const barcode = '0000000000001';
    const previousPhase = window.__supplierR1Phase;
    try {
      window.__supplierR1Phase = 'repository-exact-barcode';
      const exactStart = performance.now();
      const exact = await querySupplierOffersByBarcode(handle, barcode, { pageSize: 100 });
      const exactMs = performance.now() - exactStart;
      window.__supplierR1Phase = 'comparison-processing';
      const compareStart = performance.now();
      const comparison = compareSupplierBarcodeOffers({ rows: exact.rows, barcode, today: getBusinessDateKey(new Date(), timeZone),
        timeZone, complete: !exact.hasNextPage });
      const comparisonMs = performance.now() - compareStart;
      window.__supplierR1Phase = 'repository-description-first-page';
      const nameStart = performance.now();
      const namePage = await searchSupplierOffersByName(handle, 'producto semanal', { pageSize: 10 });
      const nameFirstMs = performance.now() - nameStart;
      window.__supplierR1Phase = 'offer-assessment-processing';
      const assessmentStart = performance.now();
      const assessedNameRows = namePage.rows.map((row) => ({ ...row,
        assessment: assessSupplierOffer({ offer: row.offer, list: row.list, today: getBusinessDateKey(new Date(), timeZone), timeZone }) }));
      const assessmentMs = performance.now() - assessmentStart;
      window.__supplierR1Phase = 'repository-description-continuation';
      const nextStart = performance.now();
      const nameNext = namePage.hasNextPage ? await searchSupplierOffersByName(handle, 'producto semanal',
        { pageSize: 10, page: 1, after: namePage.nextCursor }) : null;
      const nameNextMs = performance.now() - nextStart;
      handle.assertCurrent();
      return { exactMs, comparisonMs, nameFirstMs, assessmentMs, nameNextMs, exactCount: exact.rows.length,
        currentCount: comparison.groups[0]?.currentCount || 0, bestSupplier: comparison.groups[0]?.bestOffers[0]?.supplier?.name || null,
        nameFirstCount: namePage.rows.length, assessedNameCount: assessedNameRows.length, nameHasNextPage: namePage.hasNextPage,
        nameNextCount: nameNext?.rows.length || 0 };
    } finally {
      window.__supplierR1Phase = previousPhase || 'idle';
    }
  },
  writePr2StagingRows: async (rowCount) => {
    if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > 20_000) throw Error('PR2_UPDATE_SIZE_INVALID');
    const handle = captureSupplierCatalogHandle();
    const offers = db.table('supplier_price_offers');
    const listId = 'pr2-update-staging';
    await db.table('supplier_price_lists').put({ id: listId, supplierId: 'pr2-perf-centro', status: 'staging' });
    await offers.where('listId').equals(listId).delete();
    const startedAt = performance.now();
    for (let offset = 0; offset < rowCount; offset += 200) {
      handle.assertCurrent();
      const batch = Array.from({ length: Math.min(200, rowCount - offset) }, (_, batchIndex) => {
        const index = offset + batchIndex;
        const amount = String(40 + index % 20) + '.00';
        return { id: `${listId}:${index + 2}`, listId, rowNumber: index + 2,
          barcode: String(100_000 + index).padStart(13, '0'), normalizedName: `actualizacion staging ${index}`,
          description: `Actualización staging ${index}`, presentation: 'Unidad', currency: 'MXN',
          finalPrice: { state: 'valid', amount }, listPrice: { state: 'valid', amount }, quality: 'valid' };
      });
      await offers.bulkPut(batch);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    handle.assertCurrent();
    return { rowCount, durationMs: performance.now() - startedAt };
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
