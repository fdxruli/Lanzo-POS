/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginCatalogImportOperationAfterConfirmation,
  getCatalogImportOperation,
  reserveCatalogImportConfirmation
} from '../backup/catalogImportOperation';
import { getAdminUpdateDraftBlockReason } from '../../pwa/adminUpdateSafety';
import { useMessageStore } from '../../store/useMessageStore';
import { showConfirmModal } from '../utils';

describe('showConfirmModal import dismissal handling', () => {
  afterEach(() => {
    useMessageStore.getState().hide();
  });

  it('resolves a normal cancel once', async () => {
    const onCancel = vi.fn();
    const pending = showConfirmModal('Importar', { resolveOnDismiss: true, onCancel });
    const current = useMessageStore.getState();
    current.hide();
    current.options.onCancel?.();

    await expect(pending).resolves.toBe(false);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['is replaced by another message', () => useMessageStore.getState().show('Otro mensaje')],
    ['is closed externally', () => useMessageStore.getState().hide()]
  ])('resolves false when the pending confirmation %s', async (_name, dismiss) => {
    const onCancel = vi.fn();
    const pending = showConfirmModal('Importar', { resolveOnDismiss: true, onCancel });

    dismiss();

    await expect(pending).resolves.toBe(false);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('resolves an invalidated confirmation and closes only its own prompt', async () => {
    const onCancel = vi.fn();
    const controller = new AbortController();
    const pending = showConfirmModal('Importar', {
      resolveOnDismiss: true,
      signal: controller.signal,
      onCancel
    });

    controller.abort();

    await expect(pending).resolves.toBe(false);
    expect(useMessageStore.getState().isOpen).toBe(false);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['canceled normally', (state) => { state.hide(); state.options.onCancel?.(); }],
    ['replaced by another message', () => useMessageStore.getState().show('Otro mensaje')],
    ['closed externally', () => useMessageStore.getState().hide()]
  ])('releases the pending import reservation when its confirmation is %s', async (_name, dismiss) => {
    const controller = new AbortController();
    const assertAuthorized = vi.fn();
    const pending = beginCatalogImportOperationAfterConfirmation({
      productCount: 2,
      assertAuthorized,
      confirm: () => showConfirmModal('Importar', {
        resolveOnDismiss: true,
        signal: controller.signal
      })
    });

    expect(getCatalogImportOperation()).toBeNull();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    dismiss(useMessageStore.getState());

    await expect(pending).resolves.toBeNull();
    expect(assertAuthorized).not.toHaveBeenCalled();
    expect(getCatalogImportOperation()).toBeNull();
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    const nextReservation = reserveCatalogImportConfirmation();
    expect(nextReservation).toBeTruthy();
    nextReservation.release();
  });

  it('keeps the existing confirmation contract for unrelated consumers', async () => {
    const confirmed = showConfirmModal('Acción existente');
    useMessageStore.getState().onConfirm();
    useMessageStore.getState().hide();
    await expect(confirmed).resolves.toBe(true);

    const canceled = showConfirmModal('Otra acción');
    useMessageStore.getState().options.onCancel();
    await expect(canceled).resolves.toBe(false);
  });
});
