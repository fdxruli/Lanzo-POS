import { Component, createRef } from 'react';

const actionableSelector = [
  'a[href]:not([hidden]):not([aria-disabled="true"]):not([tabindex="-1"])',
  'button:not([disabled]):not([hidden]):not([aria-disabled="true"]):not([tabindex="-1"])'
].join(', ');

/**
 * Snapshot focus before React removes either set of navigation controls.
 * Only restore focus owned by this surface, never focus from the page/drawer.
 */
export default class MobileBottomNavigation extends Component {
  navRef = createRef();

  getSnapshotBeforeUpdate(prevProps) {
    if (prevProps.isCollapsed === this.props.isCollapsed) return null;
    const focused = document.activeElement;
    return this.navRef.current?.contains(focused) ? focused : null;
  }

  componentDidUpdate(_prevProps, _prevState, previouslyFocused) {
    if (!previouslyFocused) return;
    const nav = this.navRef.current;
    if (!nav) return;
    const focused = document.activeElement;
    // Another surface may have taken focus during the same commit.
    if (focused && focused !== previouslyFocused &&
        focused !== document.body && focused !== document.documentElement) return;

    // Both visual states stay mounted; never restore focus into an inert group.
    const actions = [...nav.querySelectorAll(actionableSelector)].filter((action) => (
      !action.closest('[inert], [aria-hidden="true"], [hidden]')
    ));
    const next = actions.find(action => action.matches('[aria-current="page"], .active'))
      || actions[0]
      || nav;
    next.focus({ preventScroll: true });
  }

  render() {
    const { isCollapsed, children } = this.props;
    return (
      <nav
        ref={this.navRef}
        className={`mobile-bottom-nav${isCollapsed ? ' mobile-bottom-nav--collapsed' : ''}`}
        aria-label="Navegación principal"
        tabIndex={-1}
      >
        {children}
      </nav>
    );
  }
}
