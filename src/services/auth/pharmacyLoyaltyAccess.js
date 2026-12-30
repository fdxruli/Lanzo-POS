import {
  FINANCIAL_DATA_AUTHORITY,
  resolveFinancialDataAuthority
} from './financialDataAuthority';
import {
  getLicenseKeyFromDetails,
  isCloudSalesCashierEnabled
} from '../sync/syncConstants';

const getBusinessTypes = (companyProfile = {}) => (
  Array.isArray(companyProfile?.business_type)
    ? companyProfile.business_type
    : [companyProfile?.business_type].filter(Boolean)
);

export const evaluatePharmacyLoyaltyAccess = ({
  licenseDetails = null,
  companyProfile = null,
  appStatus = null,
  licenseStatus = null,
  licenseValidation = null,
  gracePeriodEnds = null,
  settingsAccess = null
} = {}) => {
  const planCode = String(
    licenseDetails?.plan_code || licenseDetails?.plan?.code || ''
  ).trim().toLowerCase();
  const isPharmacyBusiness = getBusinessTypes(companyProfile)
    .some((businessType) => String(businessType).trim().toLowerCase() === 'farmacia');
  const hasCloudSalesCapabilities = isCloudSalesCashierEnabled(licenseDetails || {});
  const commercialRequirementsMet = Boolean(
    planCode === 'pro_monthly'
    && isPharmacyBusiness
    && hasCloudSalesCapabilities
    && getLicenseKeyFromDetails(licenseDetails || {})
  );
  const authority = resolveFinancialDataAuthority({
    state: { appStatus, licenseStatus, licenseValidation, gracePeriodEnds, licenseDetails },
    cloudEligible: commercialRequirementsMet,
    capabilityNames: [
      'cloud_pos_sync',
      'cloud_sales_sync_base',
      'cloud_cash_sync',
      'cloud_sales_cashier'
    ]
  });
  const isEligible = commercialRequirementsMet
    && authority.dataAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD;
  const canManage = settingsAccess?.isAuthorizedActor === true
    && settingsAccess.canAccessSection?.('controls') === true;

  return Object.freeze({
    isEligible,
    canManage,
    canEnter: isEligible && canManage,
    reason: !commercialRequirementsMet
      ? 'commercial_eligibility_required'
      : !isEligible
        ? authority.reason || 'license_or_tenant_unavailable'
        : !canManage
          ? 'settings_controls_required'
          : null
  });
};

export default evaluatePharmacyLoyaltyAccess;
