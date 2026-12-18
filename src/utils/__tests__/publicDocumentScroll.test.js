// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { lockPublicDocumentScroll, unlockPublicDocumentScroll, resetPublicDocumentScroll } from '../publicDocumentScroll';

describe('public document scroll lock', () => {
  afterEach(() => resetPublicDocumentScroll());
  it('locks both scrolling roots and retains the lock until the last owner closes', () => {
    const originalPosition = document.body.style.position;
    const originalOverflow = document.documentElement.style.overflow;
    lockPublicDocumentScroll('detail');
    lockPublicDocumentScroll('cart');
    expect(document.body.style.position).toBe('fixed');
    expect(document.documentElement.style.overflow).toBe('hidden');
    unlockPublicDocumentScroll('detail');
    expect(document.body.style.position).toBe('fixed');
    unlockPublicDocumentScroll('cart');
    expect(document.body.style.position).toBe(originalPosition);
    expect(document.documentElement.style.overflow).toBe(originalOverflow);
  });
});
