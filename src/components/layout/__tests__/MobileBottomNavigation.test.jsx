// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import MobileBottomNavigation from '../MobileBottomNavigation';

afterEach(cleanup);

function NavigationFixture({ collapsed, blocked = false, hiddenActive = false }) {
  return (
    <>
      <MobileBottomNavigation isCollapsed={collapsed}>
        {collapsed ? (
          <button type="button">Expandir</button>
        ) : (
          <>
            <a href="/caja" aria-disabled={blocked} tabIndex={blocked ? -1 : 0}>Caja</a>
            <a href="/productos" aria-current="page" hidden={hiddenActive}
              aria-disabled={blocked} tabIndex={blocked ? -1 : 0}>Productos</a>
            <button type="button" disabled={blocked}>Menú</button>
          </>
        )}
      </MobileBottomNavigation>
      <input aria-label="Carrito" />
    </>
  );
}

describe('MobileBottomNavigation focus snapshot', () => {
  it('transfers focus to the compact trigger and back to the current route', () => {
    const { rerender } = render(<NavigationFixture collapsed={false} />);
    screen.getByRole('link', { name: 'Caja' }).focus();
    rerender(<NavigationFixture collapsed />);
    expect(screen.getByRole('button', { name: 'Expandir' })).toHaveFocus();
    rerender(<NavigationFixture collapsed={false} />);
    expect(screen.getByRole('link', { name: 'Productos' })).toHaveFocus();
  });

  it('leaves external focus untouched across both transitions', () => {
    const { rerender } = render(<NavigationFixture collapsed={false} />);
    const cart = screen.getByRole('textbox', { name: 'Carrito' });
    cart.focus();
    rerender(<NavigationFixture collapsed />);
    expect(cart).toHaveFocus();
    rerender(<NavigationFixture collapsed={false} />);
    expect(cart).toHaveFocus();
  });

  it('does not focus a hidden active route', () => {
    const { rerender } = render(<NavigationFixture collapsed hiddenActive />);
    screen.getByRole('button', { name: 'Expandir' }).focus();
    rerender(<NavigationFixture collapsed={false} hiddenActive />);
    expect(screen.getByRole('link', { name: 'Caja' })).toHaveFocus();
  });

  it('preserves focus on the navigation landmark if all actions are blocked', () => {
    const { rerender } = render(<NavigationFixture collapsed blocked />);
    screen.getByRole('button', { name: 'Expandir' }).focus();
    rerender(<NavigationFixture collapsed={false} blocked />);
    const nav = screen.getByRole('navigation', { name: 'Navegación principal' });
    expect(nav).toHaveFocus();
    expect(within(nav).getByRole('button', { name: 'Menú' })).toBeDisabled();
  });
});
