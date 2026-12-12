// src/hooks/useFeatureConfig.js
import { useMemo } from 'react';
import { useAppStore } from '../store/useAppStore';
import { normalizeBusinessType, normalizeBusinessTypes } from '../utils/businessType';
import { getPlanFeaturesFromLicenseDetails, isFeatureEnabled } from '../services/sync/syncConstants';
import { resolveCommercialTier } from '../services/license/commercialTier';

/**
 * CONFIGURACIÓN CENTRAL DE REGLAS DE NEGOCIO
 */
const RUBRO_FEATURES = {
  // --- GRUPOS NUEVOS ---
  'food_service': ['recipes', 'modifiers', 'waste', 'kds', 'tables', 'expiry', 'lots', 'preparation_stations'], // Restaurante: estaciones dinámicas solo PRO; FREE usa Cocina fija
  'apparel': ['variants', 'sku', 'suppliers', 'layaway'], // Ropa: JAMÁS es a granel
  'hardware': ['lots', 'sku', 'suppliers', 'minmax', 'wholesale', 'bulk', 'expiry'], // Ferretería: Clavos/Cables sí pueden ser granel

  // --- RUBROS ORIGINALES ---
  'abarrotes': ['bulk', 'wholesale', 'suppliers', 'minmax', 'expiry', 'lots'], // Abarrotes: Sí usa granel (jamón, frijol)
  'farmacia': ['lots', 'expiry', 'lab_fields', 'suppliers'], // Farmacia: REMOVIDO 'bulk'. Medicamentos son unitarios.
  'verduleria/fruteria': ['bulk', 'expiry', 'waste', 'daily_pricing', 'lots'], // Frutería: 100% Granel
  'otro': ['bulk', 'expiry', 'lots', 'suppliers']
};

const EMPTY_ARRAY = [];

// The seven other formerly tier-gated local features have no verified server
// entitlement contract. Preserve their local availability by business type.
const buildFeatureFlags = (rubros, licenseDetails) => {
  const enabledFeatures = new Set();
  const lockedFeatures = new Set();
  const commercialFeatures = getPlanFeaturesFromLicenseDetails(licenseDetails);

  rubros.forEach((rubro) => {
    const featuresForRubro = RUBRO_FEATURES[rubro];
    if (!featuresForRubro) return;

    featuresForRubro.forEach((feature) => {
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
    const companyRubros = normalizeBusinessTypes(businessTypes);

    const normalizedSpecificRubro = specificRubro
      ? normalizeBusinessType(specificRubro, null)
      : null;
    const typesToEvaluate = specificRubro
      ? (companyRubros.includes(normalizedSpecificRubro) ? [normalizedSpecificRubro] : [])
      : companyRubros;
    const getFeaturesForRubro = (rubro) => {
      const normalizedRubro = normalizeBusinessType(rubro, null);
      const rubros = normalizedRubro && companyRubros.includes(normalizedRubro)
        ? [normalizedRubro]
        : [];
      return buildFeatureFlags(rubros, licenseDetails);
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
