/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginCatalogImportOperation,
  getCatalogImportOperation,
  reserveCatalogImportConfirmation,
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

  it('reserves confirmation without import blockers, then protects through the definitive operation result', () => {
    const reservation = reserveCatalogImportConfirmation();
    expect(reservation).toBeTruthy();
    expect(reserveCatalogImportConfirmation()).toBeNull();
    expect(beginCatalogImportOperation()).toBeNull();
    expect(getCatalogImportOperation()).toBeNull();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    const whileConfirming = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(whileConfirming);
    expect(whileConfirming.defaultPrevented).toBe(false);

    operation = reservation.start({ productCount: 3 });
    expect(operation).toBeTruthy();
    expect(reservation.start()).toBeNull();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'confirming', productCount: 3 });
    expect(getAdminUpdateDraftBlockReason()).toContain('Importación de catálogo');
    const duringWrite = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(duringWrite);
    expect(duringWrite.defaultPrevented).toBe(true);

    operation.update({ phase: 'importing', productCount: 3 });
    reservation.release();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'importing', productCount: 3 });
    operation.release();
    operation = null;
    expect(getCatalogImportOperation()).toBeNull();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
  });

  it('releases a canceled confirmation reservation so a later import can proceed', () => {
    const reservation = reserveCatalogImportConfirmation();
    reservation.release();
    reservation.release();
    expect(getCatalogImportOperation()).toBeNull();
    const nextReservation = reserveCatalogImportConfirmation();
    expect(nextReservation).toBeTruthy();
    nextReservation.release();
  });
});
