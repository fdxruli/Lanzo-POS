// src/hooks/useFeatureConfig.js
import { useMemo } from 'react';
import { useAppStore } from '../store/useAppStore';
import { getPlanFeaturesFromLicenseDetails, isFeatureEnabled } from '../services/sync/syncConstants';
import { resolveCommercialTier } from '../services/license/commercialTier';
import { getProductRubroCapabilities, resolveProductDomainRubro, resolveProductDomainRubros } from '../services/products/productDomainPolicy';

/**
 * CONFIGURACIÓN CENTRAL DE REGLAS DE NEGOCIO
 */
const EMPTY_ARRAY = [];

// The seven other formerly tier-gated local features have no verified server
// entitlement contract. Preserve their local availability by business type.
const buildFeatureFlags = (rubros, licenseDetails) => {
  const enabledFeatures = new Set();
  const lockedFeatures = new Set();
  const commercialFeatures = getPlanFeaturesFromLicenseDetails(licenseDetails);

  rubros.forEach((rubro) => {
    getProductRubroCapabilities(rubro).forEach((feature) => {
      if (feature !== 'preparation_stations' ||
          (licenseDetails?.valid === true && isFeatureEnabled(commercialFeatures, feature))) {
        enabledFeatures.add(feature);
      } else {
        lockedFeatures.add(feature);
      }
    });
  });

  const hasBulk = enabledFeatures.has('bulk');
  return {
    hasBulk,
    forceUnitMode: !hasBulk,
    hasExpiry: enabledFeatures.has('expiry'),
    hasMinMax: enabledFeatures.has('minmax'),
    hasWaste: enabledFeatures.has('waste'),
    hasLots: enabledFeatures.has('lots'),
    hasSKU: enabledFeatures.has('sku'),
    hasSuppliers: enabledFeatures.has('suppliers'),
    hasLabFields: enabledFeatures.has('lab_fields'),
    hasVariants: enabledFeatures.has('variants'),
    hasRecipes: enabledFeatures.has('recipes'),
    hasModifiers: enabledFeatures.has('modifiers'),
    hasKDS: enabledFeatures.has('kds'),
    hasTables: enabledFeatures.has('tables'),
    hasWholesale: enabledFeatures.has('wholesale'),
    hasDailyPricing: enabledFeatures.has('daily_pricing'),
    hasLayaway: enabledFeatures.has('layaway'),
    hasPreparationStations: enabledFeatures.has('preparation_stations'),
    isRecipesLocked: lockedFeatures.has('recipes'),
    isModifiersLocked: lockedFeatures.has('modifiers'),
    isVariantsLocked: lockedFeatures.has('variants'),
    isWholesaleLocked: lockedFeatures.has('wholesale'),
    isSuppliersLocked: lockedFeatures.has('suppliers'),
    isLabFieldsLocked: lockedFeatures.has('lab_fields'),
    isDailyPricingLocked: lockedFeatures.has('daily_pricing'),
    isPreparationStationsLocked: lockedFeatures.has('preparation_stations')
  };
};

export function useFeatureConfig(specificRubro = null) {
  const rawBusinessTypes = useAppStore((state) => state.companyProfile?.business_type);
  
  const businessTypes = rawBusinessTypes || EMPTY_ARRAY; 
  const licenseDetails = useAppStore((state) => state.licenseDetails);

  const config = useMemo(() => {
    const companyRubros = [...new Set(resolveProductDomainRubros(businessTypes))];
    const specificResolution = specificRubro ? resolveProductDomainRubro(specificRubro) : null;
    const normalizedSpecificRubro = specificResolution?.value || null;
    const typesToEvaluate = specificRubro
      ? (normalizedSpecificRubro ? [normalizedSpecificRubro] : [])
      : companyRubros;
    const getFeaturesForRubro = (rubro) => {
      const resolution = resolveProductDomainRubro(rubro);
      return buildFeatureFlags(resolution.value ? [resolution.value] : [], licenseDetails);
    };

    return {
      activeRubros: typesToEvaluate,
      commercialTier: resolveCommercialTier(licenseDetails),
      ...buildFeatureFlags(typesToEvaluate, licenseDetails),
      getFeaturesForRubro,
    };
  }, [businessTypes, licenseDetails, specificRubro]);

  return config;
}
