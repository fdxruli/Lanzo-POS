import { assertLocalTransactionAllowed } from '../../store/slices/license/licenseGuards';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { resolveEffectiveLicenseLifecycle } from '../../utils/licenseStatusPresentation';
import { resolveCommercialTier } from '../license/commercialTier';
import { useAppStore } from '../../store/useAppStore';

export const SUPPLIER_ACCESS_CODES = Object.freeze({
  ACTOR_REQUIRED: 'SUPPLIER_ACTOR_REQUIRED',
  ADMIN_REQUIRED: 'SUPPLIER_ADMIN_REQUIRED',
  LICENSE_REQUIRED: 'SUPPLIER_PRO_REQUIRED',
  LICENSE_STATE_UNVERIFIED: 'SUPPLIER_LICENSE_STATE_UNVERIFIED',
  CONTEXT_STALE: 'SUPPLIER_CONTEXT_STALE'
});

const actorIdOf = (actor) => {
  const id = actor?.id ?? actor?.admin_user_id ?? actor?.user_id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return typeof id === 'string' && id.trim() ? id.trim() : null;
};

const deny = (code, message) => Object.freeze({ allowed: false, code, message });

/**
 * Evaluates current application authority. A plan label or UI prop is never
 * sufficient: lifecycle, effective validity and the bound admin identity must
 * agree with the runtime actor snapshot.
 */
export const evaluateSupplierCatalogAccess = ({
  state = {},
  runtimeSnapshot = null,
  runtimeCurrent = false,
  now = Date.now()
} = {}) => {
  if (!runtimeCurrent || runtimeSnapshot?.status !== 'granted'
    || !runtimeSnapshot?.tenant?.opaqueId || !runtimeSnapshot?.tenant?.databaseName
    || !Number.isFinite(runtimeSnapshot?.tenant?.generation)
    || !runtimeSnapshot?.sessionId || !runtimeSnapshot?.deviceRef) {
    return deny(SUPPLIER_ACCESS_CODES.ACTOR_REQUIRED, 'Verifica una sesión autorizada para continuar.');
  }
  if (runtimeSnapshot.actorType !== 'admin' || state.currentDeviceRole !== 'admin') {
    return deny(SUPPLIER_ACCESS_CODES.ADMIN_REQUIRED, 'Esta fundación de Proveedores requiere una sesión de administración.');
  }
  if (!runtimeSnapshot.actorId || actorIdOf(state.currentAdminUser) !== String(runtimeSnapshot.actorId)) {
    return deny(SUPPLIER_ACCESS_CODES.CONTEXT_STALE, 'La identidad de administración cambió. Verifica tu sesión antes de continuar.');
  }

  const license = state.licenseDetails;
  if (license?.valid !== true || !license?.license_key || resolveCommercialTier(license) !== 'pro') {
    return deny(SUPPLIER_ACCESS_CODES.LICENSE_REQUIRED, 'Las listas de proveedores requieren una licencia Pro vigente.');
  }

  const lifecycle = resolveEffectiveLicenseLifecycle(license, {
    licenseStatus: state.licenseStatus,
    now
  });
  const localPermission = assertLocalTransactionAllowed(license, {
    appStatus: state.appStatus,
    licenseStatus: state.licenseStatus,
    gracePeriodEnds: state.gracePeriodEnds,
    currentDeviceRole: state.currentDeviceRole,
    currentAdminUser: state.currentAdminUser
  });
  if (!localPermission.ok || !['active', 'grace_period'].includes(lifecycle)) {
    return deny(SUPPLIER_ACCESS_CODES.LICENSE_STATE_UNVERIFIED, 'La licencia Pro no tiene autoridad local vigente para este módulo.');
  }

  return Object.freeze({
    allowed: true,
    lifecycle,
    actorKey: runtimeSnapshot.actorKey,
    sessionId: runtimeSnapshot.sessionId,
    deviceRef: runtimeSnapshot.deviceRef,
    tenant: runtimeSnapshot.tenant
  });
};

export const readSupplierCatalogAccess = ({
  getState = () => useAppStore.getState(),
  runtime = actorRuntimeController,
  now = Date.now()
} = {}) => {
  const runtimeSnapshot = runtime.getState();
  let runtimeCurrent = false;
  try {
    runtime.assertCurrent(runtimeSnapshot);
    runtimeCurrent = true;
  } catch {
    runtimeCurrent = false;
  }
  return evaluateSupplierCatalogAccess({ state: getState(), runtimeSnapshot, runtimeCurrent, now });
};

/** Capture one session/tenant/device generation for a supplier operation. */
export const captureSupplierCatalogHandle = ({
  getState = () => useAppStore.getState(),
  runtime = actorRuntimeController
} = {}) => {
  const actorHandle = runtime.capture();
  const assertCurrent = () => {
    let snapshot;
    try {
      snapshot = actorHandle.assertCurrent();
    } catch (cause) {
      const error = new Error('La sesión o el negocio local cambió durante la operación.');
      error.code = SUPPLIER_ACCESS_CODES.CONTEXT_STALE;
      error.cause = cause;
      throw error;
    }
    const access = evaluateSupplierCatalogAccess({
      state: getState(), runtimeSnapshot: snapshot, runtimeCurrent: true
    });
    if (!access.allowed) {
      const error = new Error(access.message);
      error.code = access.code;
      throw error;
    }
    return snapshot;
  };
  assertCurrent();
  return Object.freeze({ actorHandle, assertCurrent, context: actorHandle.tenant });
};
