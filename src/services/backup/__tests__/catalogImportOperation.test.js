/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginCatalogImportOperation,
  getCatalogImportOperation,
  subscribeCatalogImportOperation
} from '../catalogImportOperation';
import { getAdminUpdateDraftBlockReason } from '../../../pwa/adminUpdateSafety';

describe('catalog import operation protection', () => {
  let operation;
  let unsubscribe;

  afterEach(() => {
    operation?.release();
    operation = null;
    unsubscribe?.();
    unsubscribe = null;
  });

  it('acquires synchronously, blocks re-entry, warns on unload, and releases PWA protection', () => {
    const listener = vi.fn();
    unsubscribe = subscribeCatalogImportOperation(listener);
    operation = beginCatalogImportOperation({ productCount: 12 });

    expect(operation).toBeTruthy();
    expect(beginCatalogImportOperation()).toBeNull();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'confirming', productCount: 12 });
    expect(getAdminUpdateDraftBlockReason()).toContain('Importación de catálogo');
    expect(listener).toHaveBeenCalledTimes(1);

    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    operation.update({ phase: 'importing', productCount: 12 });
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'importing', productCount: 12 });
    operation.release();
    operation.release();

    expect(getCatalogImportOperation()).toBeNull();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);
    const afterRelease = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterRelease);
    expect(afterRelease.defaultPrevented).toBe(false);
  });

  it('releases a pre-import confirmation that the user cancels', () => {
    operation = beginCatalogImportOperation();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'confirming' });
    operation.release();
    expect(getCatalogImportOperation()).toBeNull();
    const nextOperation = beginCatalogImportOperation();
    expect(nextOperation).toBeTruthy();
    nextOperation.release();
  });
});
