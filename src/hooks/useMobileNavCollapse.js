import { useCallback, useEffect, useRef, useState } from 'react';

const MOBILE_QUERY = '(max-width: 1023px)';
const IGNORED_SCROLL_AREAS = [
  '.mobile-drawer',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '.modal',
  '.ui-modal',
  '[data-mobile-nav-ignore-scroll]'
].join(', ');

const isMobile = () => (
  typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_QUERY).matches
    : window.innerWidth < 1024
);

/**
 * Detects user-initiated scroll in nested page scrollers, including
 * .pos-menu-scroll. Does not read/alter catalog scroll position.
 */
export default function useMobileNavCollapse(pathname) {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const collapsedRef = useRef(false);
  const lastInputAt = useRef(0);
  const positions = useRef(new WeakMap());
  const movement = useRef(null);

  const expand = useCallback(() => {
    collapsedRef.current = false;
    movement.current = null;
    setIsCollapsed(false);
  }, []);

  useEffect(() => {
    expand();
    positions.current = new WeakMap();
    lastInputAt.current = 0;
  }, [pathname, expand]);

  useEffect(() => {
    const noteInput = (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.app-layout') ||
          target.closest(IGNORED_SCROLL_AREAS)) return;
      lastInputAt.current = Date.now();
    };

    const noteKeyboardInput = (event) => {
      if (event.target instanceof Element && event.target.closest('.mobile-bottom-nav')) {
        // Keyboard interaction with navigation is not a page-scroll gesture.
        movement.current = null;
        lastInputAt.current = 0;
        return;
      }
      if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) {
        noteInput(event);
      }
    };

    const handleScroll = (event) => {
      if (!isMobile() || document.body.classList.contains('mobile-menu-open')) return;
      const target = event.target === document ? document.scrollingElement : event.target;
      if (!(target instanceof Element) || !target.closest('.app-layout') ||
          target.closest(IGNORED_SCROLL_AREAS)) return;
      if (target.scrollHeight - target.clientHeight < 32) return;

      const top = target.scrollTop;
      const previous = positions.current.get(target);
      positions.current.set(target, top);

      // Ignore restored/programmatic positions and newly discovered scrollers.
      if (previous === undefined || Date.now() - lastInputAt.current > 1000) {
        movement.current = null;
        return;
      }

      const delta = top - previous;
      if (Math.abs(delta) < 2) return;
      if (top <= 12 && delta < 0) {
        expand();
        return;
      }
      const direction = delta > 0 ? 'down' : 'up';
      if (direction === 'down' && top < 48) return;
      if (direction === 'down' && !collapsedRef.current &&
          document.activeElement?.closest('.mobile-bottom-nav') &&
          document.activeElement.matches(':focus-visible')) {
        // Do not remove the controls while a keyboard user is working in them.
        // Keep the scroll baseline current without accumulating deferred movement.
        movement.current = null;
        return;
      }

      const previousMovement = movement.current;
      const distance = previousMovement?.target === target && previousMovement.direction === direction
        ? previousMovement.distance + Math.abs(delta)
        : Math.abs(delta);
      movement.current = { target, direction, distance };
      if (direction === 'down' && !collapsedRef.current && distance >= 52) {
        collapsedRef.current = true;
        movement.current = null;
        setIsCollapsed(true);
      } else if (direction === 'up' && collapsedRef.current && distance >= 24) {
        expand();
      }
    };

    document.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    document.addEventListener('touchstart', noteInput, { capture: true, passive: true });
    document.addEventListener('wheel', noteInput, { capture: true, passive: true });
    document.addEventListener('keydown', noteKeyboardInput, true);
    return () => {
      document.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('touchstart', noteInput, true);
      document.removeEventListener('wheel', noteInput, true);
      document.removeEventListener('keydown', noteKeyboardInput, true);
    };
  }, [expand]);

  return { isCollapsed, expand };
}
