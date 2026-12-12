// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFeatureConfig } from './useFeatureConfig';

const store = vi.hoisted(() => ({
  companyProfile: { business_type: ['farmacia', 'abarrotes'] },
  licenseDetails: { valid: true, plan_code: 'free_trial', features: {} }
}));

vi.mock('../store/useAppStore', () => ({
  useAppStore: (selector) => selector(store)
}));

beforeEach(() => {
  store.companyProfile = { business_type: ['farmacia', 'abarrotes'] };
  store.licenseDetails = { valid: true, plan_code: 'free_trial', features: {} };
});

afterEach(() => cleanup());

describe('useFeatureConfig contextual capabilities', () => {
  it('resolves capabilities for one active rubro without unioning business capabilities', () => {
    const { result } = renderHook(() => useFeatureConfig());

    expect(result.current.activeRubros).toEqual(['farmacia', 'abarrotes']);
    expect(result.current.commercialTier).toBe('free');
    expect(result.current.hasBulk).toBe(true);
    expect(result.current.getFeaturesForRubro('farmacia')).toMatchObject({
      hasBulk: false,
      hasExpiry: true,
      hasMinMax: false,
      hasLabFields: true,
      isLabFieldsLocked: false
    });
    expect(result.current.getFeaturesForRubro('abarrotes')).toMatchObject({
      hasBulk: true,
      hasMinMax: true,
      hasLabFields: false
    });
    expect(result.current.getFeaturesForRubro('apparel').hasVariants).toBe(false);
  });

  it('keeps specific-rubro calls on the existing license configuration', () => {
    store.companyProfile = { business_type: ['farmacia', 'apparel'] };
    store.licenseDetails = { valid: true, plan_code: 'pro_monthly', features: {} };
    const { result } = renderHook(() => useFeatureConfig('apparel'));

    expect(result.current.activeRubros).toEqual(['apparel']);
    expect(result.current.commercialTier).toBe('pro');
    expect(result.current.hasVariants).toBe(true);
    expect(result.current.getFeaturesForRubro('farmacia').hasBulk).toBe(false);
    expect(result.current.getFeaturesForRubro('apparel')).toMatchObject({
      hasVariants: true,
      hasSKU: true,
      isVariantsLocked: false
    });
  });

  it('requires the explicit preparation stations capability independently of plan', () => {
    store.companyProfile = { business_type: ['food_service'] };
    store.licenseDetails = { valid: true, plan_code: 'pro_monthly', features: { preparation_stations: false } };
    const { result, rerender } = renderHook(() => useFeatureConfig());
    expect(result.current).toMatchObject({ hasKDS: true, hasPreparationStations: false });
    store.licenseDetails = { valid: true, plan_code: 'free_trial', features: { preparation_stations: true } };
    rerender();
    expect(result.current.hasPreparationStations).toBe(true);
    store.licenseDetails = { valid: false, plan_code: 'pro_monthly', features: { preparation_stations: true } };
    rerender();
    expect(result.current.hasPreparationStations).toBe(false);
  });
});
