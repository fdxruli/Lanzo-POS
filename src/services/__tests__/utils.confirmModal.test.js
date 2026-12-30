/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import MessageModal from '../../components/common/MessageModal';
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

describe('opt-in safe confirmation keyboard behavior', () => {
  afterEach(() => {
    cleanup();
    useMessageStore.getState().hide();
  });

  const open = () => {
    let pending;
    act(() => {
      pending = showConfirmModal('Sus existencias se conservan.', {
        title: '¿Desactivar «Venda QA»?',
        initialFocus: 'cancel', cancelOnEscape: true, resolveOnDismiss: true,
        confirmButtonText: 'Desactivar', cancelButtonText: 'Cancelar'
      });
    });
    return pending;
  };

  it.each(['Escape', 'Enter'])('starts on Cancelar and safely cancels with %s', async (key) => {
    const user = userEvent.setup();
    render(createElement(MessageModal));
    const pending = open();
    const cancel = screen.getByRole('button', { name: 'Cancelar' });
    expect(screen.getByRole('alertdialog', { name: '¿Desactivar «Venda QA»?' })).toBeTruthy();
    expect(document.activeElement).toBe(cancel);
    await user.keyboard(`{${key}}`);
    await expect(pending).resolves.toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('allows explicit confirmation, keeps keyboard focus in the dialog and settles only once', async () => {
    const user = userEvent.setup();
    render(createElement(MessageModal));
    const pending = open();
    const confirm = screen.getByRole('button', { name: 'Desactivar' });
    await user.tab();
    expect(document.activeElement).toBe(confirm);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancelar' }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(confirm);
    await user.keyboard('{Enter}');
    await expect(pending).resolves.toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
