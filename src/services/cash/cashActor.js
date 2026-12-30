import { useAppStore } from '../../store/useAppStore';
import {
  getLicenseKeyFromDetails,
  isCloudCashSyncEnabled
} from '../sync/syncConstants';
import {
  FINANCIAL_DATA_AUTHORITY,
  resolveFinancialDataAuthority
} from '../auth/financialDataAuthority';

export const CASH_CLOUD_OFFLINE_MESSAGE = 'Caja cloud requiere conexión para proteger el dinero y evitar descuadres. Revisa tu conexión e intenta de nuevo.';

export const isBrowserOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

export const getStaffDisplayName = (staffUser = null) => (
  staffUser?.display_name ||
  staffUser?.displayName ||
  staffUser?.name ||
  staffUser?.username ||
  staffUser?.email ||
  'Staff'
);

export const getCashActorFromState = (state = useAppStore.getState()) => {
  const deviceRole = state?.currentDeviceRole || 'admin';
  const staffUser = state?.currentStaffUser || null;
  const adminUser = state?.currentAdminUser || state?.licenseDetails?.admin_user || null;
  const isStaff = deviceRole === 'staff';
  const name = isStaff ? getStaffDisplayName(staffUser) : getStaffDisplayName(adminUser || { display_name: 'Administrador' });

  return {
    deviceRole,
    isStaff,
    staffUser,
    staffUserId: staffUser?.id || null,
    adminUser,
    adminUserId: adminUser?.id || null,
    responsibleName: name,
    displayName: name,
    actorKey: isStaff
      ? (staffUser?.id ? `staff:${staffUser.id}` : null)
      : (adminUser?.id ? `admin:${adminUser.id}` : null),
    label: isStaff ? 'Staff' : 'Admin'
  };
};

export const getCashMode = () => {
  const state = useAppStore.getState();
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const authoritySnapshot = resolveFinancialDataAuthority({
    state,
    cloudEligible: Boolean(licenseKey && isCloudCashSyncEnabled(licenseDetails)),
    localDisabledCapabilities: ['cloud_sales_cashier', 'cloud_sales_credit', 'cloud_cash_sync'],
    capabilityNames: ['cloud_pos_sync', 'cloud_sales_sync_base', 'cloud_sales_cashier', 'cloud_sales_credit', 'cloud_cash_sync']
  });
  const authority = authoritySnapshot.dataAuthority;
  const cloudEnabled = authority === FINANCIAL_DATA_AUTHORITY.CLOUD;
  const online = isBrowserOnline();
  const actor = getCashActorFromState(state);

  return {
    appStatus: state?.appStatus,
    licenseDetails,
    licenseKey,
    authority,
    authorityReason: authoritySnapshot.reason,
    authoritySnapshot,
    cloudEnabled,
    online,
    readOnly: authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE || (cloudEnabled && !online),
    stateKnown: authority === FINANCIAL_DATA_AUTHORITY.LOCAL,
    financialStateKnown: false,
    networkUnavailable: cloudEnabled && !online,
    actor
  };
};
