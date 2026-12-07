// src/hooks/useFeatureConfig.js
import { useMemo } from 'react';
import { useAppStore } from '../store/useAppStore';
import { normalizeBusinessType, normalizeBusinessTypes } from '../utils/businessType';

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

const FEATURE_TIERS = {
  'recipes': 'pro',
  'modifiers': 'pro',
  'variants': 'pro',
  'wholesale': 'pro',
  'suppliers': 'pro',
  'lab_fields': 'pro',
  'daily_pricing': 'pro',
  'preparation_stations': 'pro'
};

const EMPTY_ARRAY = [];

const buildFeatureFlags = (rubros, licenseTier) => {
  const enabledFeatures = new Set();
  const lockedFeatures = new Set();

  rubros.forEach((rubro) => {
    const featuresForRubro = RUBRO_FEATURES[rubro];
    if (!featuresForRubro) return;

    featuresForRubro.forEach((feature) => {
      const requiredTier = FEATURE_TIERS[feature] || 'free';
      if (requiredTier === 'free' || (requiredTier === 'pro' && licenseTier === 'pro')) {
        enabledFeatures.add(feature);
      } else if (requiredTier === 'pro') {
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
    const licenseTier = (licenseDetails && licenseDetails.valid) ? 'pro' : 'free';
    const getFeaturesForRubro = (rubro) => {
      const normalizedRubro = normalizeBusinessType(rubro, null);
      const rubros = normalizedRubro && companyRubros.includes(normalizedRubro)
        ? [normalizedRubro]
        : [];
      return buildFeatureFlags(rubros, licenseTier);
    };

    return {
      activeRubros: typesToEvaluate,
      ...buildFeatureFlags(typesToEvaluate, licenseTier),
      getFeaturesForRubro,
    };
  }, [businessTypes, licenseDetails, specificRubro]);

  return config;
}
