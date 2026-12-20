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
        <div className="bottom-nav-expanded-actions" inert={collapsed} aria-hidden={collapsed}>
            <a href="/caja" aria-disabled={blocked} tabIndex={blocked ? -1 : 0}>Caja</a>
            <a href="/productos" aria-current="page" hidden={hiddenActive}
              aria-disabled={blocked} tabIndex={blocked ? -1 : 0}>Productos</a>
            <button type="button" disabled={blocked}>Menú</button>
        </div>
        <button type="button" className="bottom-nav-compact-trigger" inert={!collapsed}
          aria-hidden={!collapsed} tabIndex={collapsed ? 0 : -1}>Expandir</button>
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

describe('persistent navigation content', () => {
  it('keeps the hidden state inert through both transitions', () => {
    const { rerender } = render(<NavigationFixture collapsed={false} />);
    const nav = screen.getByRole('navigation', { name: 'Navegación principal' });
    const expanded = nav.querySelector('.bottom-nav-expanded-actions');
    const compact = nav.querySelector('.bottom-nav-compact-trigger');
    expect(compact).toHaveAttribute('inert');
    rerender(<NavigationFixture collapsed />);
    expect(expanded).toHaveAttribute('inert');
    expect(expanded).toHaveAttribute('aria-hidden', 'true');
    expect(compact).not.toHaveAttribute('inert');
    expect(compact).toHaveAttribute('tabindex', '0');
    expect(within(nav).queryByRole('link', { name: 'Caja' })).not.toBeInTheDocument();
  });

  it('moves focus from the inert compact button to the active route on expand', () => {
    const { rerender } = render(<NavigationFixture collapsed />);
    screen.getByRole('button', { name: 'Expandir' }).focus();
    rerender(<NavigationFixture collapsed={false} />);
    expect(screen.getByRole('link', { name: 'Productos' })).toHaveFocus();
    expect(document.querySelector('.bottom-nav-compact-trigger')).toHaveAttribute('inert');
  });
});
