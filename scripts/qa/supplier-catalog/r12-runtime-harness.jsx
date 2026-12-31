import React from 'react';
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import { actorRuntimeController } from '../../../src/services/auth/actorRuntimeController.js';
import { getActiveTenantRuntime } from '../../../src/services/db/tenantRuntimeRouter.js';
import {
  assertLocalTenantAccess,
  initializeLocalTenantGuard
} from '../../../src/services/tenant/localTenantGuard.js';
import {
  getSupplierImportJobs,
  querySupplierOffersByBarcode,
  searchSupplierOffersByName
} from '../../../src/services/suppliers/supplierCatalogRepository.js';
import {
  captureSupplierCatalogHandle,
  readSupplierCatalogAccess
} from '../../../src/services/suppliers/supplierCatalogPolicy.js';
import { useAppStore } from '../../../src/store/useAppStore.js';
import { collectSupplierModuleAssets } from '../../../src/pwa/supplierOfflineResources.js';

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

const root = createRoot(document.getElementById('supplier-qa-root'));
const moduleLoadStartedAt = window.__supplierR12ModuleLoadStartedAt ?? performance.now();
const preexistingLinks = new Set(Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
  .map((link) => link.href));
const { default: SupplierCatalogPage, SUPPLIER_CATALOG_MODULE_URL } = await import('../../../src/pages/SupplierCatalogPage.jsx');
const moduleLoadCompletedAt = performance.now();
const moduleAssetUrls = Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
  .map((link) => link.href).filter((href) => !preexistingLinks.has(href));
const render = () => root.render(<SupplierCatalogPage moduleLoadStartedAt={moduleLoadStartedAt}
  moduleLoadCompletedAt={moduleLoadCompletedAt} moduleAssetUrls={moduleAssetUrls} />);
render();

window.__supplierR12QA = Object.freeze({
  ready: true,
  offlineAssets: () => collectSupplierModuleAssets({
    moduleUrl: SUPPLIER_CATALOG_MODULE_URL, preloadedAssetUrls: moduleAssetUrls,
    startedAt: moduleLoadStartedAt, resourceEntries: performance.getEntriesByType('resource')
  }),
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
