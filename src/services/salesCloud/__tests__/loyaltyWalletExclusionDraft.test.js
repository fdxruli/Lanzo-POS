import { describe, expect, it } from 'vitest';
import {
  addVerifiedCloudExclusion,
  copyStoredExclusionIds,
  removeExclusionOccurrence,
  validateStoredExclusionIds
} from '../loyaltyWalletExclusionDraft';

describe('loyalty wallet exclusion draft integrity', () => {
  it('copies exact stored IDs without trimming, sorting, shortening, alias replacement, or deduplication', () => {
    const longId = `legacy:${'a'.repeat(1400)}`;
    const policy = {
      excluded_product_ids: [' product ', longId, 'same', 'same'],
      excluded_category_ids: ['category-long-id'],
      excluded_laboratory_ids: ['laboratory-alias']
    };

    const copied = copyStoredExclusionIds(policy, { strict: true });

    expect(copied).toEqual({
      excluded_product_ids: [' product ', longId, 'same', 'same'],
      excluded_category_ids: ['category-long-id'],
      excluded_laboratory_ids: ['laboratory-alias']
    });
    expect(copied.excluded_product_ids).not.toBe(policy.excluded_product_ids);
  });

  it('removes only one historical duplicate occurrence and preserves remaining order', () => {
    const ids = ['first', 'duplicate', 'middle', 'duplicate', 'last'];

    expect(removeExclusionOccurrence(ids, 1)).toEqual(['first', 'middle', 'duplicate', 'last']);
    expect(removeExclusionOccurrence(ids, 3)).toEqual(['first', 'duplicate', 'middle', 'last']);
    expect(ids).toEqual(['first', 'duplicate', 'middle', 'duplicate', 'last']);
  });

  it('requires a verified active Cloud item and rejects duplicate or 501st additions', () => {
    const cloudItem = { id: 'canonical-cloud-id', status: 'active', selectable: true };
    const selected = Array.from({ length: 499 }, (_, index) => `stored-${index}`);

    expect(addVerifiedCloudExclusion([], cloudItem, { verified: false })).toMatchObject({ ok: false, code: 'unverified' });
    expect(addVerifiedCloudExclusion([], { ...cloudItem, selectable: false }, { verified: true }))
      .toMatchObject({ ok: false, code: 'not_selectable' });
    expect(addVerifiedCloudExclusion([], { ...cloudItem, status: 'archived' }, { verified: true }))
      .toMatchObject({ ok: false, code: 'not_selectable' });
    expect(addVerifiedCloudExclusion([...selected, cloudItem.id], cloudItem, { verified: true }))
      .toMatchObject({ ok: false, code: 'duplicate' });
    expect(addVerifiedCloudExclusion([...selected, 'stored-500'], cloudItem, { verified: true }))
      .toMatchObject({ ok: false, code: 'limit' });
    expect(addVerifiedCloudExclusion(selected, cloudItem, { verified: true }))
      .toEqual({ ok: true, ids: [...selected, cloudItem.id] });
  });

  it('counts historical duplicates toward the exact 500 entry limit', () => {
    const valid = Array(500).fill('legacy-duplicate');
    const results = validateStoredExclusionIds({ product: valid, category: [], laboratory: [] });
    const invalid = validateStoredExclusionIds({ product: [...valid, 'new'], category: [], laboratory: [] });

    expect(results.product).toMatchObject({ valid: true, count: 500 });
    expect(invalid.product).toMatchObject({ valid: false, code: 'limit' });
  });

  it('rejects a malformed confirmed response instead of silently creating empty history', () => {
    expect(() => copyStoredExclusionIds({ excluded_product_ids: ['id'] }, { strict: true }))
      .toThrow('LOYALTY_POLICY_EXCLUSIONS_RESPONSE_INVALID');
  });
});
