// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFeatureConfig } from './useFeatureConfig';

const store = vi.hoisted(() => ({
  companyProfile: { business_type: ['farmacia', 'abarrotes'] },
  licenseDetails: { valid: false }
}));

vi.mock('../store/useAppStore', () => ({
  useAppStore: (selector) => selector(store)
}));

beforeEach(() => {
  store.companyProfile = { business_type: ['farmacia', 'abarrotes'] };
  store.licenseDetails = { valid: false };
});

afterEach(() => cleanup());

describe('useFeatureConfig contextual capabilities', () => {
  it('resolves capabilities for one active rubro without unioning business capabilities', () => {
    const { result } = renderHook(() => useFeatureConfig());

    expect(result.current.activeRubros).toEqual(['farmacia', 'abarrotes']);
    expect(result.current.hasBulk).toBe(true);
    expect(result.current.getFeaturesForRubro('farmacia')).toMatchObject({
      hasBulk: false,
      hasExpiry: true,
      hasMinMax: false,
      hasLabFields: false,
      isLabFieldsLocked: true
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
    store.licenseDetails = { valid: true };
    const { result } = renderHook(() => useFeatureConfig('apparel'));

    expect(result.current.activeRubros).toEqual(['apparel']);
    expect(result.current.hasVariants).toBe(true);
    expect(result.current.getFeaturesForRubro('farmacia').hasBulk).toBe(false);
    expect(result.current.getFeaturesForRubro('apparel')).toMatchObject({
      hasVariants: true,
      hasSKU: true,
      isVariantsLocked: false
    });
  });
});
