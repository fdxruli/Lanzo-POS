// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ licenseDetails: {}, companyProfile: {}, allowed: true, cloud: false }));
vi.mock('../store/useAppStore', () => ({ useAppStore: selector => selector(state) }));
vi.mock('../services/auth/useActorAccess', () => ({ useActorAccess: () => ({ canAccessPermission: () => state.allowed }) }));
vi.mock('../hooks/restaurant/useKitchenOrdersCloud', () => ({ default: () => ({ isCloudKdsEnabled: state.cloud }) }));
vi.mock('../components/restaurant/LocalKitchenMonitor', () => ({ default: () => <div>Local monitor</div> }));
vi.mock('../components/restaurant/CloudKitchenMonitorRest8Container', () => ({ default: () => <div>Cloud monitor</div> }));
vi.mock('../components/common/NoPermission', () => ({ default: () => <div>Access denied</div> }));
import OrderPage from './OrderPage';
afterEach(cleanup);

describe('direct kitchen route', () => {
  it('allows a Free restaurant and rejects other businesses and actors', () => {
    state.licenseDetails = { valid: true, plan_code: 'free_trial' };
    state.companyProfile = { business_type: ['food_service'] };
    state.allowed = true;
    const view = render(<OrderPage />);
    expect(screen.getByText('Local monitor')).toBeTruthy();
    state.companyProfile = { business_type: ['abarrotes'] };
    view.rerender(<OrderPage />);
    expect(screen.getByText('Access denied')).toBeTruthy();
    state.companyProfile = { business_type: ['food_service'] };
    state.allowed = false;
    view.rerender(<OrderPage />);
    expect(screen.getByText('Access denied')).toBeTruthy();
  });
  it('does not fall back to local when Cloud context is lost', () => {
    state.allowed = true;
    state.companyProfile = { business_type: ['food_service'] };
    state.licenseDetails = { valid: true, plan_code: 'pro_monthly', license_key: 'abc', features: { cloud_pos_sync: true, cloud_sales_sync_base: true, restaurant_orders_cloud: true } };
    state.cloud = true;
    const view = render(<OrderPage />);
    expect(screen.getByText('Cloud monitor')).toBeTruthy();
    state.cloud = false;
    view.rerender(<OrderPage />);
    expect(screen.queryByText('Local monitor')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });
});
