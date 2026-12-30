// @vitest-environment jsdom
import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import useMobileNavCollapse from '../useMobileNavCollapse';

describe('mobile navigation collapse', () => {
  let scroller;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    const layout = document.createElement('div');
    layout.className = 'app-layout';
    scroller = document.createElement('div');
    scroller.className = 'pos-menu-scroll';
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 350 }
    });
    layout.appendChild(scroller);
    document.body.appendChild(layout);
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const scroll = (el, top) => {
    el.scrollTop = top;
    fireEvent.scroll(el);
  };

  it('collapses on downward catalog scrolling and expands on upward scrolling', () => {
    const { result } = renderHook(() => useMobileNavCollapse('/'));
    act(() => scroll(scroller, 0));
    fireEvent.touchStart(scroller);
    act(() => scroll(scroller, 70));
    expect(result.current.isCollapsed).toBe(true);
    act(() => scroll(scroller, 40));
    expect(result.current.isCollapsed).toBe(false);
  });

  it('keeps the expanded navigation while a keyboard-focused tab is in use', () => {
    const nav = document.createElement('nav');
    nav.className = 'mobile-bottom-nav';
    const link = document.createElement('a');
    link.href = '/productos';
    nav.appendChild(link);
    scroller.parentElement.appendChild(nav);
    const { result } = renderHook(() => useMobileNavCollapse('/'));
    act(() => scroll(scroller, 0));
    link.focus();
    expect(link.matches(':focus-visible')).toBe(true);
    fireEvent.keyDown(link, { key: ' ' });
    act(() => scroll(scroller, 70));
    expect(result.current.isCollapsed).toBe(false);
    fireEvent.wheel(scroller);
    act(() => scroll(scroller, 150));
    expect(result.current.isCollapsed).toBe(false);
    expect(document.activeElement).toBe(link);
    link.blur();
    fireEvent.wheel(scroller);
    act(() => scroll(scroller, 180));
    expect(result.current.isCollapsed).toBe(false);
    act(() => scroll(scroller, 210));
    expect(result.current.isCollapsed).toBe(true);
  });

  it('ignores programmatic restoration without user input', () => {
    const { result } = renderHook(() => useMobileNavCollapse('/'));
    act(() => scroll(scroller, 0));
    act(() => scroll(scroller, 180));
    expect(result.current.isCollapsed).toBe(false);
  });

  it('keeps scroll inside dialogs from changing navigation state', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const inner = document.createElement('div');
    Object.defineProperties(inner, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 300 }
    });
    dialog.appendChild(inner);
    scroller.parentElement.appendChild(dialog);
    const { result } = renderHook(() => useMobileNavCollapse('/'));
    act(() => scroll(inner, 0));
    fireEvent.touchStart(inner);
    act(() => scroll(inner, 120));
    expect(result.current.isCollapsed).toBe(false);
  });

  it('expands on route changes and on explicit action', () => {
    const { result, rerender } = renderHook(({ route }) => useMobileNavCollapse(route), {
      initialProps: { route: '/' }
    });
    act(() => scroll(scroller, 0));
    fireEvent.wheel(scroller);
    act(() => scroll(scroller, 100));
    expect(result.current.isCollapsed).toBe(true);
    act(() => result.current.expand());
    expect(result.current.isCollapsed).toBe(false);
    fireEvent.wheel(scroller);
    act(() => scroll(scroller, 200));
    expect(result.current.isCollapsed).toBe(true);
    rerender({ route: '/productos' });
    expect(result.current.isCollapsed).toBe(false);
  });
});
