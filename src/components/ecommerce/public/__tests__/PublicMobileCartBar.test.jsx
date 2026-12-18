// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PublicMobileCartBar } from '../PublicCartDrawer';

describe('PublicMobileCartBar', () => {
  it('shows one unit counter and the existing subtotal, with one actionable button', () => {
    const onOpen = vi.fn();
    const { container, rerender } = render(<PublicMobileCartBar totalUnits={3} subtotal={57} currency="MXN" onOpen={onOpen} />);
    const button = screen.getByRole('button', { name: 'Ver carrito, 3 unidades, subtotal $57.00' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(container.querySelectorAll('.public-cart-bar__badge')).toHaveLength(1);
    expect(container.querySelector('.public-cart-bar__badge').textContent).toBe('3');
    expect(screen.getByText('Subtotal')).toBeTruthy();
    expect(screen.getByText('$57.00')).toBeTruthy();
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
    rerender(<PublicMobileCartBar totalUnits={0} subtotal={0} currency="MXN" onOpen={onOpen} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
