// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasLayaway: false,
  onAbonar: vi.fn()
}));

vi.mock('../../../hooks/useFeatureConfig', () => ({
  useFeatureConfig: () => ({ hasLayaway: mocks.hasLayaway })
}));
vi.mock('../CustomerReminderActions', () => ({ default: () => null }));

import CustomerCard from '../CustomerCard';

describe('CustomerCard abono permission', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('passes the actual history button for keyboard and mouse activation', async () => {
    const user = userEvent.setup();
    const onViewHistory = vi.fn();
    const customer = { id: 'customer-1', name: 'Ana', debt: 0 };
    render(<CustomerCard customer={customer} onViewHistory={onViewHistory} />);
    const trigger = screen.getByRole('button', { name: /historial/i });
    trigger.focus();
    await user.keyboard('{Enter}');
    await user.click(trigger);
    expect(onViewHistory).toHaveBeenCalledTimes(2);
    expect(onViewHistory).toHaveBeenNthCalledWith(1, customer, trigger);
    expect(onViewHistory).toHaveBeenNthCalledWith(2, customer, trigger);
  });

  it('keeps the debt visible and disables Abonar with a clear explanation', () => {
    render(
      <CustomerCard
        customer={{ id: 'customer-1', name: 'Ana', debt: 25 }}
        canRegisterAbonos={false}
        onAbonar={mocks.onAbonar}
      />
    );

    const abonarButton = screen.getByRole('button', { name: 'Abonar' });
    expect(screen.getByText('$25.00')).toBeInTheDocument();
    expect(abonarButton).toBeDisabled();
    expect(screen.getByText('Sin autorización para registrar abonos.')).toBeInTheDocument();
    expect(abonarButton).toHaveAttribute('aria-describedby', 'customer-abono-permission-customer-1');

    fireEvent.click(abonarButton);
    expect(mocks.onAbonar).not.toHaveBeenCalled();
  });
});
