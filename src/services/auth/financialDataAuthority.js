import { actorRuntimeController } from './actorRuntimeController';
import { getTenantRuntimeReadiness } from '../db/tenantRuntimeRouter';
import {
  getLicenseKeyFromDetails,
  getPlanFeaturesFromLicenseDetails
} from '../sync/syncConstants';
import {
  FATAL_REASONS,
  LICENSE_PLAN_BLOCK_REASONS
} from '../../store/slices/license/licenseConstants';

export const FINANCIAL_DATA_AUTHORITY = Object.freeze({
  LOCAL: 'local',
  CLOUD: 'cloud',
  UNAVAILABLE: 'unavailable'
});

const normalize = (value) => String(value ?? '').trim().toLowerCase();
const fatalLicenseStates = new Set(FATAL_REASONS.map(normalize));
const blockedLicensePlanStates = new Set(LICENSE_PLAN_BLOCK_REASONS.map(normalize));
const parseTime = (value) => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const getPlanCode = (details = {}) => normalize(
  details?.plan_code
  || details?.plan?.code
  || details?.plan
  || details?.subscription_plan
  || details?.product_code
  || details?.details?.plan_code
);

const isExplicitFreePlan = (planCode) => Boolean(
  planCode
  && !planCode.includes('pro')
  && !planCode.includes('basic')
  && (planCode.includes('free') || planCode.includes('trial'))
);

const isExplicitlyDisabled = (features, feature) => (
  features?.[feature] === false || features?.[feature] === 'false'
);

const isEffectiveLicense = (state, details) => {
  if (!details || details.valid !== true || normalize(state?.appStatus) !== 'ready') return false;
  const lifecycleValidation = details.effective_lifecycle_validation || {};
  const statusEvidence = [
    state?.licenseStatus,
    state?.licenseValidation?.reason,
    state?.licenseValidation?.code,
    details.status,
    details.reason,
    details.code,
    details.lifecycle_state,
    lifecycleValidation.status,
    lifecycleValidation.reason,
    lifecycleValidation.code,
    lifecycleValidation.lifecycle_state
  ].map(normalize);
  if (statusEvidence.some((status) => fatalLicenseStates.has(status)
    || blockedLicensePlanStates.has(status)
    || status === 'administratively_blocked')) return false;
  const expiresAtRaw = details.expires_at;
  const expiresAt = parseTime(expiresAtRaw);
  if (expiresAtRaw && !expiresAt) return false;
  if (expiresAt && expiresAt <= Date.now()) {
    const graceEnds = parseTime(
      details.grace_period_ends
      || details.gracePeriodEnds
      || state?.gracePeriodEnds
    );
    if (!graceEnds || graceEnds <= Date.now()) return false;
  }
  return true;
};

const getTenantScope = () => {
  const readiness = getTenantRuntimeReadiness();
  if (!readiness?.ready) return null;
  const runtime = readiness.runtime || actorRuntimeController.getState()?.tenant || null;
  if (!runtime?.opaqueId || !runtime?.databaseName || !Number.isFinite(runtime?.generation)) return null;
  return Object.freeze({
    opaqueId: runtime.opaqueId,
    databaseName: runtime.databaseName,
    generation: runtime.generation
  });
};

/**
 * Resolve financial data authority from effective license evidence. A plan
 * label, missing capability, feature flag, or network state alone never
 * grants Local authority.
 */
export const resolveFinancialDataAuthority = ({
  state = {},
  cloudEligible = false,
  localDisabledCapabilities = ['cloud_sales_cashier', 'cloud_sales_credit', 'cloud_cash_sync'],
  capabilityNames = localDisabledCapabilities
} = {}) => {
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const planCode = getPlanCode(licenseDetails);
  const features = getPlanFeaturesFromLicenseDetails(licenseDetails);
  const tenant = getTenantScope();
  const capabilitySnapshot = Object.freeze(Object.fromEntries(
    [...new Set(capabilityNames)].map((feature) => [
      feature,
      features?.[feature] === true || features?.[feature] === 'true'
        ? true
        : features?.[feature] === false || features?.[feature] === 'false'
          ? false
          : null
    ])
  ));

  const scope = Object.freeze({
    licenseKey: licenseKey || null,
    planCode: planCode || null,
    tenant,
    capabilities: capabilitySnapshot
  });

  if (!licenseKey || !isEffectiveLicense(state, licenseDetails) || !tenant) {
    return Object.freeze({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
      reason: !licenseKey
        ? 'license_identity_missing'
        : !isEffectiveLicense(state, licenseDetails)
          ? 'license_or_application_not_ready'
          : 'tenant_not_ready',
      scope
    });
  }

  if (cloudEligible === true) {
    return Object.freeze({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.CLOUD,
      reason: null,
      scope
    });
  }

  if (isExplicitFreePlan(planCode)
    && localDisabledCapabilities.length > 0
    && localDisabledCapabilities.every((feature) => isExplicitlyDisabled(features, feature))) {
    return Object.freeze({
      dataAuthority: FINANCIAL_DATA_AUTHORITY.LOCAL,
      reason: null,
      scope
    });
  }

  return Object.freeze({
    dataAuthority: FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
    reason: 'financial_data_authority_unverified',
    scope
  });
};

export const isSameFinancialAuthorityScope = (captured, current) => Boolean(
  captured
  && current
  && captured.dataAuthority === current.dataAuthority
  && captured.scope?.licenseKey === current.scope?.licenseKey
  && captured.scope?.planCode === current.scope?.planCode
  && captured.scope?.tenant?.opaqueId === current.scope?.tenant?.opaqueId
  && captured.scope?.tenant?.databaseName === current.scope?.tenant?.databaseName
  && captured.scope?.tenant?.generation === current.scope?.tenant?.generation
  && JSON.stringify(captured.scope?.capabilities || {}) === JSON.stringify(current.scope?.capabilities || {})
);

export const assertFinancialAuthorityScopeCurrent = (captured, current, code = 'FINANCIAL_AUTHORITY_CONTEXT_STALE') => {
  if (!isSameFinancialAuthorityScope(captured, current)) {
    throw Object.assign(new Error('La autoridad financiera cambió durante la operación.'), {
      code,
      capturedAuthority: captured?.dataAuthority || FINANCIAL_DATA_AUTHORITY.UNAVAILABLE,
      currentAuthority: current?.dataAuthority || FINANCIAL_DATA_AUTHORITY.UNAVAILABLE
    });
  }
  if (current.dataAuthority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
    throw Object.assign(new Error('No se pudo acreditar la autoridad financiera actual.'), {
      code,
      currentAuthority: current.dataAuthority,
      reason: current.reason || null
    });
  }
  return current;
};
